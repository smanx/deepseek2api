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
  normalizeAnthropicMessages,
  convertAnthropicToOpenAI,
  buildAnthropicResponse,
  buildAnthropicStreamEvent
} = require('../utils/anthropic-conv');
const {
  ValidationError,
  AuthorizationError,
  AuthenticationError,
  ServerError,
  PowValidationError,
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

function authenticateAnthropicApiKey(req, res, next) {
  const apiKeys = getApiKeys();
  
  if (apiKeys.length === 0) {
    return next();
  }

  const authHeader = req.headers['x-api-key'] || '';
  const bearerHeader = req.headers['authorization'] || '';
  const apiKey = authHeader.trim() || 
    (bearerHeader.startsWith('Bearer ') ? bearerHeader.slice(7).trim() : '');

  if (!apiKey) {
    return sendErrorResponse(res, new AuthorizationError('Missing API key. Please provide X-API-Key header.'), 'anthropic');
  }

  if (!apiKeys.includes(apiKey)) {
    logger.warn(`无效的 Anthropic API Key 尝试: ${apiKey.slice(0, 8)}...`);
    return sendErrorResponse(res, new AuthorizationError(), 'anthropic');
  }

  next();
}

async function handleAnthropicMessages(req, res) {
  const anthropicVersion = req.headers['anthropic-version'] || '2023-06-01';
  
  const { 
    model, 
    messages, 
    max_tokens, 
    system, 
    stream, 
    temperature, 
    top_p,
    stop_sequences,
    tools,
    thinking
  } = req.body;

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return sendErrorResponse(res, new ValidationError('Missing required field: messages'), 'anthropic');
  }

  if (!model) {
    return sendErrorResponse(res, new ValidationError('Missing required field: model'), 'anthropic');
  }

  const modelValidation = validateModel(model);
  if (!modelValidation.valid) {
    return sendErrorResponse(res, new ValidationError(modelValidation.error), 'anthropic');
  }

  const { baseModelId, baseType, thinking: thinkingFromSuffix, search: searchFromSuffix } = parseModelWithSuffix(model);
  
  let thinkingEnabled = thinkingFromSuffix;
  if (thinking && typeof thinking === 'object') {
    thinkingEnabled = thinking.type === 'enabled';
  }
  
  let searchEnabled = searchFromSuffix;
  
  let customTools = [];
  if (tools && Array.isArray(tools)) {
    customTools = tools.filter(tool => 
      tool && tool.type !== 'web_search' && tool.type !== 'web_search_preview'
    );
  }

  const modelType = baseType;
  const displayModelId = getDeepSeekModelId(baseModelId, thinkingEnabled, searchEnabled);

  const { authData, error } = await authService.ensureAuth();
  if (!authData?.authorization) {
    return sendErrorResponse(res, new AuthenticationError(error || 'Authentication failed'), 'anthropic');
  }

  await setAccountHeaders(res, authData);

  let chatSessionId, headers;
  try {
    const prepared = await prepareRequest(authData);
    chatSessionId = prepared.chatSessionId;
    headers = prepared.headers;
  } catch (err) {
    return sendErrorResponse(res, err, 'anthropic');
  }

  const normalizedMessages = normalizeAnthropicMessages(messages, system);
  const openAIMessages = convertAnthropicToOpenAI(normalizedMessages, customTools);
  const prompt = deepSeekService.processMessages(openAIMessages, customTools);

  const requestBody = deepSeekService.buildRequestBody({
    chatSessionId,
    prompt,
    modelType,
    thinkingEnabled,
    searchEnabled,
    temperature,
    maxTokens: max_tokens || 8192,
    extraParams: { top_p, stop: stop_sequences }
  });

  logger.debug('Anthropic请求参数:', JSON.stringify(requestBody, null, 2));

  try {
    if (stream) {
      await handleAnthropicStreamRequest(req, res, {
        requestBody,
        headers,
        displayModelId,
        thinkingEnabled,
        customTools,
        authData,
        anthropicVersion,
        model,
        prompt
      });
      return;
    }

    await handleAnthropicNonStreamRequest(req, res, {
      requestBody,
      headers,
      displayModelId,
      thinkingEnabled,
      customTools,
      authData,
      anthropicVersion,
      model,
      prompt
    });
  } catch (error) {
    handleAnthropicRequestError(res, error);
  }
}

async function handleAnthropicStreamRequest(req, res, options) {
  const { 
    requestBody, 
    headers, 
    thinkingEnabled, 
    customTools, 
    authData,
    model,
    prompt
  } = options;
  
  let result;
  try {
    result = await deepSeekService.makeAnthropicStreamRequest(
      requestBody, 
      headers, 
      res, 
      model, 
      thinkingEnabled, 
      customTools,
      prompt
    );
  } catch (streamError) {
    logger.debug('========== [Anthropic流式] 请求被拒绝或发生错误 ==========');
    logger.debug('错误类型:', streamError.name || 'Unknown');
    logger.debug('错误信息:', streamError.message);
    logger.debug('========================================================');
    return;
  }
  
  if (shouldRetryRequest(result)) {
    const retryResult = await handleAnthropicStreamRetry(req, res, result, options);
    if (retryResult.success) {
      return;
    }
    
    if (retryResult.powRetrySuccess) {
      const finalResult = await deepSeekService.makeAnthropicStreamRequest(
        requestBody, 
        headers, 
        res, 
        model, 
        thinkingEnabled, 
        customTools,
        prompt
      );
      if (shouldRetryRequest(finalResult)) {
        handleStreamErrorEnd(res, 'anthropic');
      }
    }
  }
}

async function handleAnthropicStreamRetry(req, res, result, options) {
  const { 
    requestBody, 
    headers, 
    thinkingEnabled, 
    customTools, 
    authData,
    model,
    prompt
  } = options;
  
  if (!isPowError(result.rawData) && !isApiError(result.rawData)) {
    const isBanned = await checkAndUpdateBannedStatus(authData, result.rawData);
    
    if (isBanned) {
      const newAccount = await retryWithNewAccount(authData, requestBody, res);
      
      if (newAccount) {
        const retryResult = await deepSeekService.makeAnthropicStreamRequest(
          requestBody, 
          newAccount.headers, 
          res, 
          model, 
          thinkingEnabled, 
          customTools,
          prompt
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

async function handleAnthropicNonStreamRequest(req, res, options) {
  const { 
    requestBody, 
    headers, 
    thinkingEnabled, 
    customTools, 
    authData,
    model,
    prompt
  } = options;
  
  let { reasoningContent: rc, responseContent: cc, startTime, rawData } = await deepSeekService.makeRequest(requestBody, headers);
  logger.debug('========== Anthropic 原始响应 ==========');
  logger.debug('响应长度:', rawData?.length || 0);
  logger.debug('原始数据:', rawData);
  logger.debug('思考内容:', rc);
  logger.debug('回答内容:', cc);
  logger.debug('========================================');

  if (isPowError(rawData)) {
    const powRetrySuccess = await retryPowValidation(authData, headers);
    if (powRetrySuccess) {
      try {
        const retry = await deepSeekService.makeRequest(requestBody, headers);
        if (!isPowError(retry.rawData)) {
          rc = retry.reasoningContent;
          cc = retry.responseContent;
          rawData = retry.rawData;
        }
      } catch (retryError) {
        logger.error('重试请求失败:', retryError.message);
      }
    }
  }

  const fullContent = cc || rc;
  
  if (isPowError(rawData) || isApiError(rawData) || isEmptyContent(fullContent)) {
    logger.warn('API返回错误或内容为空，返回错误信息');
    const errorMessage = isPowError(rawData) ? 'POW验证失败' : 'DeepSeek API返回错误';
    return sendErrorResponse(res, new PowValidationError(errorMessage), 'anthropic');
  }

  let toolCalls = null;
  if (isToolCallEnabled() && customTools && customTools.length > 0) {
    const parsed = parseToolCallsFromResponse(cc, customTools);
    if (parsed && parsed.calls && parsed.calls.length > 0) {
      toolCalls = parsed.calls;
      for (const tc of toolCalls) {
        logger.debug(`解析到工具调用: ${tc.name}`);
      }
    }
  }

  const anthropicResponse = buildAnthropicResponse({
    model,
    content: cc || '',
    reasoningContent: thinkingEnabled ? rc : null,
    toolCalls,
    startTime,
    prompt,
    fullContent
  });
  
  logger.debug('========== [Anthropic非流式] 发送给客户端的最终数据 ==========');
  logger.debug('响应数据:', JSON.stringify(anthropicResponse, null, 2));
  logger.debug('=============================================================');
  
  res.json(anthropicResponse);
}

function handleAnthropicRequestError(res, error) {
  let errorMessage = error.message || 'Internal server error';
  let statusCode = 500;
  let errorType = 'api_error';

  if (error instanceof PowValidationError) {
    errorMessage = error.message;
    errorType = error.type;
    statusCode = error.statusCode;
  } else if (error.message?.includes('Rate Limit')) {
    errorMessage = 'Rate limit reached.';
    errorType = 'rate_limit_error';
    statusCode = 429;
  }

  sendErrorResponse(res, {
    message: errorMessage,
    type: errorType,
    statusCode
  }, 'anthropic');
}

function handleAnthropicModels(req, res) {
  const { getAvailableModels } = require('../config');
  const models = getAvailableModels();
  
  const anthropicModels = models.map(m => ({
    id: m,
    type: 'model',
    display_name: m
  }));
  
  res.json({
    data: anthropicModels,
    has_more: false
  });
}

function handleAnthropicCountTokens(req, res) {
  const { messages, system, model } = req.body;
  
  if (!messages || !Array.isArray(messages)) {
    return sendErrorResponse(res, new ValidationError('Missing required field: messages'), 'anthropic');
  }
  
  const normalizedMessages = normalizeAnthropicMessages(messages, system);
  const totalContent = normalizedMessages.map(m => {
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content.filter(c => c && c.type === 'text').map(c => c.text || '').join('');
    }
    return '';
  }).join('');
  
  const inputTokens = Math.ceil(totalContent.length / 4);
  
  res.json({
    input_tokens: inputTokens
  });
}

module.exports = {
  authenticateAnthropicApiKey,
  handleAnthropicMessages,
  handleAnthropicModels,
  handleAnthropicCountTokens
};