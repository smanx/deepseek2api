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
  parseToolCallsFromResponse,
  buildToolCallInstruction,
  processMessagesWithToolCalls
} = require('../utils/tool-calls');
const {
  normalizeAnthropicMessages,
  convertAnthropicToOpenAI,
  buildAnthropicResponse,
  buildAnthropicStreamEvent,
  extractAnthropicToolMeta,
  buildAnthropicToolPrompt
} = require('../utils/anthropic-conv');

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
    return res.status(401).json({
      type: 'error',
      error: {
        type: 'authentication_error',
        message: 'Missing API key. Please provide X-API-Key header.'
      }
    });
  }

  if (!apiKeys.includes(apiKey)) {
    logger.warn(`无效的 Anthropic API Key 尝试: ${apiKey.slice(0, 8)}...`);
    return res.status(401).json({
      type: 'error',
      error: {
        type: 'authentication_error',
        message: 'Invalid API key'
      }
    });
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
    top_k,
    stop_sequences,
    tools,
    thinking,
    metadata
  } = req.body;

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'Missing required field: messages'
      }
    });
  }

  if (!model) {
    return res.status(400).json({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'Missing required field: model'
      }
    });
  }

  const modelValidation = validateModel(model);
  if (!modelValidation.valid) {
    return res.status(400).json({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: modelValidation.error
      }
    });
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
    return res.status(401).json({
      type: 'error',
      error: {
        type: 'authentication_error',
        message: error || 'Authentication failed'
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
      type: 'error',
      error: {
        type: 'api_error',
        message: 'Failed to create chat session'
      }
    });
  }
  logger.debug(`创建新会话: ${chatSessionId}`);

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

  logger.debug('获取POW...');
  const powResponse = await authService.getPowChallengeAndSolve(authData.authorization);

  const headers = getDeepSeekHeaders(authData.authorization, {
    'x-ds-pow-response': powResponse || ''
  });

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
        normalizedMessages,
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
      normalizedMessages,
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
    displayModelId, 
    thinkingEnabled, 
    customTools, 
    authData,
    anthropicVersion,
    model,
    normalizedMessages,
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
            
            const retryResult = await deepSeekService.makeAnthropicStreamRequest(
              requestBody, 
              newHeaders, 
              res, 
              model, 
              thinkingEnabled, 
              customTools,
              prompt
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
      const retryResult = await deepSeekService.makeAnthropicStreamRequest(
        requestBody, 
        headers, 
        res, 
        model, 
        thinkingEnabled, 
        customTools,
        prompt
      );
      if (retryResult.hasError && !retryResult.headersSent) {
        res.writeHead(400, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no'
        });
        const errorEvent = buildAnthropicStreamEvent('error', {
          type: 'error',
          error: {
            type: 'api_error',
            message: 'POW验证失败'
          }
        });
        res.write(errorEvent);
        res.end();
      }
    }
  }
}

async function handleAnthropicNonStreamRequest(req, res, options) {
  const { 
    requestBody, 
    headers, 
    displayModelId, 
    thinkingEnabled, 
    customTools, 
    authData,
    anthropicVersion,
    model,
    normalizedMessages,
    prompt
  } = options;
  
  let { reasoningContent: rc, responseContent: cc, startTime, rawData } = await deepSeekService.makeRequest(requestBody, headers);
  logger.debug('========== Anthropic 原始响应 ==========');
  logger.debug('响应长度:', rawData?.length || 0);
  logger.debug('原始数据:', rawData);
  logger.debug('思考内容:', rc);
  logger.debug('回答内容:', cc);
  logger.debug('========================================');

  if (rawData?.includes('INVALID_POW_RESPONSE')) {
    logger.warn('POW无效，重新获取...');
    const newPowResponse = await authService.getPowChallengeAndSolve(authData.authorization);
    if (newPowResponse) {
      headers['x-ds-pow-response'] = newPowResponse;
      try {
        const retry = await deepSeekService.makeRequest(requestBody, headers);
        if (!retry.rawData?.includes('INVALID_POW_RESPONSE')) {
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
  if (rawData?.includes('INVALID_POW_RESPONSE') || rawData?.includes('error') || fullContent === '') {
    logger.warn('API返回错误或内容为空，返回错误信息');
    const errorMessage = rawData?.includes('INVALID_POW_RESPONSE') ? 'POW验证失败' : 'DeepSeek API返回错误';
    res.status(400).json({
      type: 'error',
      error: {
        type: 'api_error',
        message: errorMessage
      }
    });
    return;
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

  if (typeof error.response?.data === 'string' && error.response.data.includes('INVALID_POW_RESPONSE')) {
    errorMessage = 'POW验证失败';
    errorType = 'invalid_request_error';
    statusCode = 400;
  } else if (errorMessage.includes('Rate Limit')) {
    errorMessage = 'Rate limit reached.';
    errorType = 'rate_limit_error';
    statusCode = 429;
  }

  res.status(statusCode).json({
    type: 'error',
    error: {
      type: errorType,
      message: errorMessage
    }
  });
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
    return res.status(400).json({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'Missing required field: messages'
      }
    });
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