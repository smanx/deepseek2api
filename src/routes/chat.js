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
    return res.status(401).json({
      error: {
        message: 'Missing API key. Please provide Authorization: Bearer <key> or X-API-Key header.',
        type: 'invalid_request_error',
        code: 'missing_api_key'
      }
    });
  }

  if (!apiKeys.includes(apiKey)) {
    logger.warn(`无效的 API Key 尝试: ${apiKey.slice(0, 8)}...`);
    return res.status(401).json({
      error: {
        message: 'Invalid API key',
        type: 'invalid_request_error',
        code: 'invalid_api_key'
      }
    });
  }

  next();
}

async function handleChatCompletions(req, res) {
  const { messages, model, stream, temperature, max_tokens, reasoning_effort, thinking, web_search_options, tools, ...extraParams } = req.body;

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({
      error: {
        message: 'Missing messages',
        type: 'invalid_request_error',
        param: 'messages',
        code: 'missing_messages'
      }
    });
  }

  const modelValidation = validateModel(model);
  if (!modelValidation.valid) {
    return res.status(400).json({
      error: {
        message: modelValidation.error,
        type: 'invalid_request_error',
        param: 'model',
        code: 'invalid_model'
      }
    });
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
  
  if (tools && Array.isArray(tools)) {
    const hasWebSearch = tools.some(tool => 
      tool && (tool.type === 'web_search' || tool.type === 'web_search_preview')
    );
    if (hasWebSearch) {
      searchEnabled = true;
    }
  }
  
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
    return res.status(401).json({
      error: {
        message: error || 'Authentication failed',
        type: 'authentication_error',
        code: 'auth_failed'
      }
    });
  }

  const stats = authService.getAccountStats();
  const accountIndex = authService.getAccountIndex(authData.email);
  res.setHeader('X-Account-Total', stats.total);
  res.setHeader('X-Account-Success', stats.successCount);
  res.setHeader('X-Account-Index', accountIndex >= 0 ? accountIndex : -1);
  res.setHeader('X-Account-Id', maskEmail(authData.email));

  const chatSessionId = await authService.createChatSession(authData.authorization, authData.email);
  if (!chatSessionId) {
    return res.status(500).json({
      error: {
        message: 'Failed to create chat session',
        type: 'server_error',
        code: 'session_creation_failed'
      }
    });
  }
  logger.debug(`创建新会话: ${chatSessionId}`);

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

  logger.debug('获取POW...');
  const powResponse = await authService.getPowChallengeAndSolve(authData.authorization);

  const headers = getDeepSeekHeaders(authData.authorization, {
    'x-ds-pow-response': powResponse || ''
  });

  try {
    if (stream) {
      await handleStreamRequest(req, res, {
        requestBody,
        headers,
        displayModelId,
        includeReasoning,
        customTools,
        authData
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
  
  if (result.hasError && !result.headersSent) {
    if (result.rawData && !result.rawData.includes('INVALID_POW_RESPONSE') && !result.rawData.includes('error')) {
      logger.warn(`流式请求响应异常，检查账号 ${maskEmail(authData.email)} 是否被封...`);
      const bannedCheck = await authService.checkAccountBanned(authData.authorization, authData.email);
      if (bannedCheck.banned) {
        const authDataToUpdate = authService.getAuthByEmail(authData.email);
        if (authDataToUpdate) {
          authDataToUpdate.failed = true;
          authDataToUpdate.error = '账号已被封禁';
          authDataToUpdate.failure_type = 'banned';
          authDataToUpdate.isBanned = true;
          authDataToUpdate.mute_until = bannedCheck.muteUntil;
          authService.updateAuthCache(authDataToUpdate);
        }
        
        logger.warn(`账号 ${maskEmail(authData.email)} 已被封禁，尝试使用其他账号重试流式请求...`);
        const { authData: newAuthData } = await authService.ensureAuth();
        if (newAuthData?.authorization && newAuthData.email !== authData.email) {
          const newChatSessionId = await authService.createChatSession(newAuthData.authorization, newAuthData.email);
          if (newChatSessionId) {
            requestBody.chat_session_id = newChatSessionId;
            
            const newPowResponse = await authService.getPowChallengeAndSolve(newAuthData.authorization);
            
            const newHeaders = getDeepSeekHeaders(newAuthData.authorization, {
              'x-ds-pow-response': newPowResponse || ''
            });
            
            const newStats = authService.getAccountStats();
            const newAccountIndex = authService.getAccountIndex(newAuthData.email);
            res.setHeader('X-Account-Total', newStats.total);
            res.setHeader('X-Account-Success', newStats.successCount);
            res.setHeader('X-Account-Index', newAccountIndex >= 0 ? newAccountIndex : -1);
            res.setHeader('X-Account-Id', maskEmail(newAuthData.email));
            
            const retryResult = await deepSeekService.makeStreamRequest(
              requestBody, 
              newHeaders, 
              res, 
              displayModelId, 
              includeReasoning, 
              customTools
            );
            if (!retryResult.hasError || retryResult.headersSent) {
              return;
            }
          }
        }
      }
    }
    
    logger.warn('流式请求POW无效，重新获取...');
    const newPowResponse = await authService.getPowChallengeAndSolve(authData.authorization);
    if (newPowResponse) {
      headers['x-ds-pow-response'] = newPowResponse;
      const retryResult = await deepSeekService.makeStreamRequest(
        requestBody, 
        headers, 
        res, 
        displayModelId, 
        includeReasoning, 
        customTools
      );
      if (retryResult.hasError && !retryResult.headersSent) {
        res.writeHead(400, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'Access-Control-Allow-Origin': '*'
        });
        res.write(`data: ${JSON.stringify({ error: { message: 'POW验证失败' } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
    }
  }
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

  if (rawData?.includes('INVALID_POW_RESPONSE')) {
    logger.warn('POW无效，重新获取...');
    const newPowResponse = await authService.getPowChallengeAndSolve(authData.authorization);
    if (newPowResponse) {
      headers['x-ds-pow-response'] = newPowResponse;
      try {
        const retry = await deepSeekService.makeRequest(requestBody, headers);
        logger.debug('========== 重试响应 ==========');
        logger.debug('响应长度:', retry.rawData?.length || 0);
        logger.debug('原始数据:', retry.rawData);
        logger.debug('===========================');
        if (!retry.rawData?.includes('INVALID_POW_RESPONSE')) {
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
  if (rawData?.includes('INVALID_POW_RESPONSE') || rawData?.includes('error') || fullContent === '') {
    if (fullContent === '' && !rawData?.includes('INVALID_POW_RESPONSE') && !rawData?.includes('error')) {
      logger.warn(`API返回内容为空，检查账号 ${maskEmail(authData.email)} 是否被封...`);
      const bannedCheck = await authService.checkAccountBanned(authData.authorization, authData.email);
      if (bannedCheck.banned) {
        const authDataToUpdate = authService.getAuthByEmail(authData.email);
        if (authDataToUpdate) {
          authDataToUpdate.failed = true;
          authDataToUpdate.error = '账号已被封禁';
          authDataToUpdate.failure_type = 'banned';
          authDataToUpdate.isBanned = true;
          authDataToUpdate.mute_until = bannedCheck.muteUntil;
          authService.updateAuthCache(authDataToUpdate);
        }
        
        logger.warn(`账号 ${maskEmail(authData.email)} 已被封禁，尝试使用其他账号重试...`);
        const { authData: newAuthData } = await authService.ensureAuth();
        if (newAuthData?.authorization && newAuthData.email !== authData.email) {
          const newChatSessionId = await authService.createChatSession(newAuthData.authorization, newAuthData.email);
          if (newChatSessionId) {
            requestBody.chat_session_id = newChatSessionId;
            
            const newPowResponse = await authService.getPowChallengeAndSolve(newAuthData.authorization);
            
            const newHeaders = getDeepSeekHeaders(newAuthData.authorization, {
              'x-ds-pow-response': newPowResponse || ''
            });
            
            const newStats = authService.getAccountStats();
            const newAccountIndex = authService.getAccountIndex(newAuthData.email);
            res.setHeader('X-Account-Total', newStats.total);
            res.setHeader('X-Account-Success', newStats.successCount);
            res.setHeader('X-Account-Index', newAccountIndex >= 0 ? newAccountIndex : -1);
            res.setHeader('X-Account-Id', maskEmail(newAuthData.email));
            
            const retry = await deepSeekService.makeRequest(requestBody, newHeaders);
            const newFullContent = retry.responseContent || retry.reasoningContent;
            if (newFullContent) {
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
    }
    
    logger.warn('API返回错误或内容为空，返回错误信息');
    const errorMessage = rawData?.includes('INVALID_POW_RESPONSE') ? 'POW验证失败' : 'DeepSeek API返回错误';
    res.status(400).json({
      error: { message: errorMessage, type: 'invalid_request_error', param: null, code: 'api_error' }
    });
    return;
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

  if (typeof error.response?.data === 'string' && error.response.data.includes('INVALID_POW_RESPONSE')) {
    errorMessage = 'POW验证失败';
    errorType = 'invalid_request_error';
    errorCode = 'invalid_pow_response';
    statusCode = 400;
  } else if (errorMessage.includes('Rate Limit')) {
    errorMessage = 'Rate limit reached.';
    errorType = 'rate_limit_error';
    errorCode = 'rate_limit_exceeded';
    statusCode = 429;
  }

  res.status(statusCode).json({
    error: { message: errorMessage, type: errorType, param: null, code: errorCode }
  });
}

module.exports = {
  authenticateApiKey,
  handleChatCompletions
};
