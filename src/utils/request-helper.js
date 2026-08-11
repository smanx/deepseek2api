'use strict';

const { logger } = require('./logger');
const { authService, maskEmail } = require('../services/auth');
const { getDeepSeekHeaders } = require('../config');
const {
  PowValidationError,
  ServerError,
  isPowError,
  isApiError,
  isEmptyContent
} = require('./errors');

async function setAccountHeaders(res, authData) {
  const stats = authService.getAccountStats();
  const accountIndex = authService.getAccountIndex(authData.email);
  res.setHeader('X-Account-Total', stats.total);
  res.setHeader('X-Account-Success', stats.successCount);
  res.setHeader('X-Account-Index', accountIndex >= 0 ? accountIndex : -1);
  res.setHeader('X-Account-Id', maskEmail(authData.email));
}

async function checkAndUpdateBannedStatus(authData, rawData) {
  if (isPowError(rawData) || isApiError(rawData)) {
    return false;
  }
  
  const bannedCheck = await authService.checkAccountBanned(
    authData.authorization, 
    authData.email
  );
  
  if (bannedCheck.banned) {
    const authDataToUpdate = authService.getAuthByEmail(authData.email);
    if (authDataToUpdate) {
      authDataToUpdate.failed = true;
      authDataToUpdate.error = '账号已被封禁';
      authDataToUpdate.failure_type = 'banned';
      authDataToUpdate.isBanned = true;
      authDataToUpdate.mute_until = bannedCheck.muteUntil;
      await authService.updateAuthCache(authDataToUpdate);
    }
    logger.warn(`账号 ${maskEmail(authData.email)} 已被封禁`);
    return true;
  }
  
  return false;
}

async function retryWithNewAccount(authData, requestBody, res) {
  logger.warn(`尝试使用其他账号重试请求...`);
  
  const { authData: newAuthData } = await authService.ensureAuth();
  if (!newAuthData?.authorization || newAuthData.email === authData.email) {
    return null;
  }
  
  const newChatSessionId = await authService.createChatSession(
    newAuthData.authorization, 
    newAuthData.email
  );
  
  if (!newChatSessionId) {
    return null;
  }
  
  requestBody.chat_session_id = newChatSessionId;
  
  const newPowResponse = await authService.getPowChallengeAndSolve(
    newAuthData.authorization
  );
  
  const newHeaders = getDeepSeekHeaders(newAuthData.authorization, {
    'x-ds-pow-response': newPowResponse || ''
  });
  
  await setAccountHeaders(res, newAuthData);
  
  return {
    authData: newAuthData,
    headers: newHeaders,
    chatSessionId: newChatSessionId
  };
}

async function retryPowValidation(authData, headers) {
  logger.warn('POW无效，重新获取...');
  
  const newPowResponse = await authService.getPowChallengeAndSolve(
    authData.authorization
  );
  
  if (newPowResponse) {
    headers['x-ds-pow-response'] = newPowResponse;
    return true;
  }
  
  return false;
}

async function prepareRequest(authData) {
  const chatSessionId = await authService.createChatSession(
    authData.authorization, 
    authData.email
  );
  
  if (!chatSessionId) {
    throw new ServerError('Failed to create chat session', 'session_creation_failed');
  }
  
  logger.debug(`创建新会话: ${chatSessionId}`);
  
  const powResponse = await authService.getPowChallengeAndSolve(
    authData.authorization
  );
  
  const headers = getDeepSeekHeaders(authData.authorization, {
    'x-ds-pow-response': powResponse || ''
  });
  
  return {
    chatSessionId,
    headers,
    powResponse
  };
}

function shouldRetryRequest(result) {
  return result.hasError && !result.headersSent;
}

function handleStreamErrorEnd(res, format = 'openai') {
  const headers = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*'
  };
  
  if (format === 'anthropic') {
    headers['X-Accel-Buffering'] = 'no';
  }
  
  res.writeHead(400, headers);
  
  if (format === 'anthropic') {
    res.write(`event: error\ndata: ${JSON.stringify({
      type: 'error',
      error: { type: 'api_error', message: 'POW验证失败' }
    })}\n\n`);
  } else {
    res.write(`data: ${JSON.stringify({
      error: { message: 'POW验证失败' }
    })}\n\n`);
  }
  
  res.write('data: [DONE]\n\n');
  res.end();
}

module.exports = {
  setAccountHeaders,
  checkAndUpdateBannedStatus,
  retryWithNewAccount,
  retryPowValidation,
  prepareRequest,
  shouldRetryRequest,
  handleStreamErrorEnd,
  isPowError,
  isApiError,
  isEmptyContent
};