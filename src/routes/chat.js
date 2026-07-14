'use strict';

const { logger } = require('../utils/logger');
const { 
  getApiKeys, 
  validateModel, 
  parseModelWithSuffix, 
  getDeepSeekModelId,
  getDeepSeekHeaders 
} = require('../config');
const { authService, maskEmail } = require('../services/auth');
const { deepSeekService, generateUUID } = require('../services/deepseek');
const { 
  isToolCallEnabled, 
  parseToolCallsFromResponse 
} = require('../utils/tool-calls');
const {
  AppError,
  ValidationError,
  AuthorizationError,
  AuthenticationError,
  ServerError,
  PowValidationError,
  SessionCreationError,
  sendErrorResponse,
  isPowError,
  isApiError,
  isEmptyContent
} = require('../utils/errors');
const {
  setAccountHeaders,
  checkAndUpdateBannedStatus,
  retryWithNewAccount,
  retryPowValidation,
  prepareRequest,
  shouldRetryRequest,
  handleStreamErrorEnd
} = require('../utils/request-helper');

function authenticateApiKey(req, res, next) {
  const apiKeys = getApiKeys();
  
  if (apiKeys.length === 0) {
    return next();
  }

  const authHeader = req.headers['authorization'] || '';
  const apiKey = authHeader.startsWith('Bearer ') 
    ? authHeader.slice(7).trim() 
    : req.headers['x-api-key']?.trim();

  if (!apiKey) {
    return sendErrorResponse(res, new AuthorizationError('Missing API key. Please provide Authorization: Bearer <key> or X-API-Key header.'), 'openai');
  }

  if (!apiKeys.includes(apiKey)) {
    logger.warn(`无效的 API Key 尝试: ${apiKey.slice(0, 8)}...`);
    return sendErrorResponse(res, new AuthorizationError(), 'openai');
  }

  next();
}

async function handleChatCompletions(req, res) {
  const { messages, model, stream, temperature, max_tokens, reasoning_effort, thinking, web_search_options, tools, ...extraParams } = req.body;

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return sendErrorResponse(res, new ValidationError('Missing messages', 'messages'), 'openai');
  }

  const modelValidation = validateModel(model);
  if (!modelValidation.valid) {
    return sendErrorResponse(res, new ValidationError(modelValidation.error, 'model'), 'openai');
  }

  const { baseModelId, baseType, thinking: thinkingFromSuffix, search: searchFromSuffix } = parseModelWithSuffix(model);
  
  let thinkingEnabled = thinkingFromSuffix;
  if (extraParams.thinking_enabled !== undefined) {
    thinkingEnabled = !!extraParams.thinking_enabled;
  }
  if (thinking && typeof thinking === 'object') {
    thinkingEnabled = thinking.type === 'enabled';
  }
  if (reasoning_effort) {
    thinkingEnabled = true;
  }
  
  const includeReasoning = thinkingEnabled;

  let searchEnabled = searchFromSuffix;
  if (extraParams.search_enabled !== undefined) {
    searchEnabled = !!extraParams.search_enabled;
  }
  if (web_search_options !== undefined) {
    searchEnabled = true;
  }
  
  let customTools = [];
  if (tools && Array.isArray(tools)) {
    const hasWebSearch = tools.some(tool => 
      tool && (tool.type === 'web_search' || tool.type === 'web_search_preview')
    );
    if (hasWebSearch) {
      searchEnabled = true;
    }
    customTools = tools.filter(tool => 
      tool && tool.type !== 'web_search' && tool.type !== 'web_search_preview'
    );
  }
  
  const modelType = baseType;
  const displayModelId = getDeepSeekModelId(baseModelId, thinkingEnabled, searchEnabled);

  const { authData, error } = await authService.ensureAuth();
  if (!authData?.authorization) {
    return sendErrorResponse(res, new AuthenticationError(error || 'Authentication failed'), 'openai');
  }

  await setAccountHeaders(res, authData);

  let chatSessionId, headers;
  try {
    const prepared = await prepareRequest(authData);
    chatSessionId = prepared.chatSessionId;
    headers = prepared.headers;
  } catch (err) {
    return sendErrorResponse(res, err, 'openai');
  }

  const prompt = deepSeekService.processMessages(messages, customTools);

  const requestBody = deepSeekService.buildRequestBody({
    chatSessionId,
    prompt,
    modelType,
    thinkingEnabled,
    searchEnabled,
    temperature,
    maxTokens: max_tokens,
    extraParams
  });

  logger.debug('DeepSeek请求参数:', JSON.stringify(requestBody, null, 2));

  try {
    if (stream) {
      await handleStreamRequest(req, res, {
        requestBody,
        headers,
        displayModelId,
        includeReasoning,
        customTools,
        authData,
        prompt
      });
      return;
    }

    await handleNonStreamRequest(req, res, {
      requestBody,
      headers,
      displayModelId,
      includeReasoning,
      customTools,
      authData,
      prompt
    });
  } catch (error) {
    handleRequestError(res, error);
  }
}

async function handleStreamRequest(req, res, options) {
  const { requestBody, headers, displayModelId, includeReasoning, customTools, authData } = options;
  
  let result;
  try {
    result = await deepSeekService.makeStreamRequest(
      requestBody, 
      headers, 
      res, 
      displayModelId, 
      includeReasoning, 
      customTools
    );
  } catch (streamError) {
    logger.debug('========== [流式] 请求被拒绝或发生错误 ==========');
    logger.debug('错误类型:', streamError.name || 'Unknown');
    logger.debug('错误信息:', streamError.message);
    logger.debug('==============================================');
    return;
  }
  
  if (shouldRetryRequest(result)) {
    const retryResult = await handleStreamRetry(req, res, result, options);
    if (retryResult.success) {
      return;
    }
    
    if (retryResult.powRetrySuccess) {
      const finalResult = await deepSeekService.makeStreamRequest(
        requestBody, 
        headers, 
        res, 
        displayModelId, 
        includeReasoning, 
        customTools
      );
      if (shouldRetryRequest(finalResult)) {
        handleStreamErrorEnd(res, 'openai');
      }
    }
  }
}

async function handleStreamRetry(req, res, result, options) {
  const { requestBody, headers, displayModelId, includeReasoning, customTools, authData } = options;
  
  if (!isPowError(result.rawData) && !isApiError(result.rawData)) {
    const isBanned = await checkAndUpdateBannedStatus(authData, result.rawData);
    
    if (isBanned) {
      const newAccount = await retryWithNewAccount(authData, requestBody, res);
      
      if (newAccount) {
        const retryResult = await deepSeekService.makeStreamRequest(
          requestBody, 
          newAccount.headers, 
          res, 
          displayModelId, 
          includeReasoning, 
          customTools
        );
        if (!shouldRetryRequest(retryResult) || retryResult.headersSent) {
          return { success: true };
        }
      }
    }
  }
  
  const powRetrySuccess = await retryPowValidation(authData, headers);
  return { success: false, powRetrySuccess };
}

async function handleNonStreamRequest(req, res, options) {
  const { requestBody, headers, displayModelId, includeReasoning, customTools, authData, prompt } = options;
  
  let { reasoningContent: rc, responseContent: cc, startTime, rawData } = await deepSeekService.makeRequest(requestBody, headers);
  logger.debug('========== DeepSeek 原始响应 ==========');
  logger.debug('响应长度:', rawData?.length || 0);
  logger.debug('原始数据:', rawData);
  logger.debug('思考内容:', rc);
  logger.debug('回答内容:', cc);
  logger.debug('======================================');

  if (isPowError(rawData)) {
    const powRetrySuccess = await retryPowValidation(authData, headers);
    if (powRetrySuccess) {
      try {
        const retry = await deepSeekService.makeRequest(requestBody, headers);
        logger.debug('========== 重试响应 ==========');
        logger.debug('响应长度:', retry.rawData?.length || 0);
        logger.debug('原始数据:', retry.rawData);
        logger.debug('===========================');
        if (!isPowError(retry.rawData)) {
          rc = retry.reasoningContent;
          cc = retry.responseContent;
          rawData = retry.rawData;
        } else {
          logger.warn('重试后POW仍然无效');
        }
      } catch (retryError) {
        logger.error('重试请求失败:', retryError.message);
      }
    }
  }

  const fullContent = cc || rc;
  
  if (isPowError(rawData) || isApiError(rawData) || isEmptyContent(fullContent)) {
    if (isEmptyContent(fullContent) && !isPowError(rawData) && !isApiError(rawData)) {
      const isBanned = await checkAndUpdateBannedStatus(authData, rawData);
      
      if (isBanned) {
        const newAccount = await retryWithNewAccount(authData, requestBody, res);
        
        if (newAccount) {
          const retry = await deepSeekService.makeRequest(requestBody, newAccount.headers);
          const newFullContent = retry.responseContent || retry.reasoningContent;
          if (!isEmptyContent(newFullContent)) {
            const openAIResponse = buildOpenAIResponse({
              content: retry.responseContent || '',
              reasoningContent: includeReasoning ? retry.reasoningContent : null,
              model: displayModelId,
              startTime: retry.startTime,
              prompt,
              fullContent: newFullContent,
              customTools
            });
            return res.json(openAIResponse);
          }
        }
      }
    }
    
    logger.warn('API返回错误或内容为空，返回错误信息');
    const errorMessage = isPowError(rawData) ? 'POW验证失败' : 'DeepSeek API返回错误';
    return sendErrorResponse(res, new PowValidationError(errorMessage), 'openai');
  }

  const openAIResponse = buildOpenAIResponse({
    content: cc || '',
    reasoningContent: includeReasoning ? rc : null,
    model: displayModelId,
    startTime,
    prompt,
    fullContent,
    customTools
  });
  
  logger.debug('========== [非流式] 发送给客户端的最终数据 ==========');
  logger.debug('响应数据:', JSON.stringify(openAIResponse, null, 2));
  logger.debug('====================================================');
  
  res.json(openAIResponse);
}

function buildOpenAIResponse(options) {
  const { content, reasoningContent, model, startTime, prompt, fullContent, customTools } = options;
  
  let finalContent = content || '';
  let toolCalls = null;
  
  if (isToolCallEnabled() && customTools && customTools.length > 0) {
    const parsed = parseToolCallsFromResponse(finalContent, customTools);
    if (parsed && parsed.length > 0) {
      toolCalls = parsed;
      for (const tc of toolCalls) {
        logger.debug(`解析到工具调用: ${tc.name}`);
      }
    }
  }
  
  const message = { role: 'assistant', content: finalContent };
  if (reasoningContent) {
    message.reasoning_content = reasoningContent;
  }
  
  const choices = [{
    index: 0,
    message: message,
    finish_reason: toolCalls ? 'tool_calls' : 'stop'
  }];
  
  if (toolCalls) {
    choices[0].message.content = '';
    const toolCallId = `call_${generateUUID().replace(/-/g, '')}`;
    choices[0].tool_calls = toolCalls.map((tc, idx) => ({
      index: idx,
      id: toolCallId.slice(0, -4) + String(idx).padStart(4, '0'),
      type: 'function',
      function: {
        name: tc.name,
        arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments)
      }
    }));
  }
  
  return {
    id: `chatcmpl-${generateUUID()}`,
    object: 'chat.completion',
    created: Math.floor(startTime / 1000),
    model: model,
    choices: choices,
    usage: {
      prompt_tokens: Math.ceil(prompt.length / 4),
      completion_tokens: Math.ceil(fullContent.length / 4),
      total_tokens: Math.ceil(prompt.length / 4) + Math.ceil(fullContent.length / 4)
    }
  };
}

function handleRequestError(res, error) {
  let errorMessage = error.message || 'Internal server error';
  let statusCode = 500;
  let errorCode = 'server_error';
  let errorType = 'server_error';

  if (error instanceof AppError) {
    errorMessage = error.message;
    errorType = error.type;
    errorCode = error.code;
    statusCode = error.statusCode;
  } else if (error.message?.includes('Rate Limit')) {
    errorMessage = 'Rate limit reached.';
    errorType = 'rate_limit_error';
    errorCode = 'rate_limit_exceeded';
    statusCode = 429;
  }

  sendErrorResponse(res, {
    message: errorMessage,
    type: errorType,
    code: errorCode,
    statusCode
  }, 'openai');
}

module.exports = {
  authenticateApiKey,
  handleChatCompletions
};