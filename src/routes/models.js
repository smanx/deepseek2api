'use strict';

const { getAvailableModels, parseModelWithSuffix } = require('../config');
const { authenticateApiKey } = require('./chat');

function handleModels(req, res) {
  const models = [];
  const availableModels = getAvailableModels();
  
  for (const modelId of availableModels) {
    const { baseModelId, baseType, thinking, search } = parseModelWithSuffix(modelId);
    
    const baseName = baseModelId.replace(/^deepseek-v4-/, '').replace(/-/g, ' ');
    let features = [];
    if (thinking && search) {
      features = ['thinking', 'search'];
    } else if (thinking) {
      features = ['thinking'];
    } else if (search) {
      features = ['search'];
    }
    
    let description = `DeepSeek ${baseName}`;
    if (features.length > 0) {
      description += ` (${features.join(' + ')})`;
    }
    
    models.push({
      id: modelId,
      object: 'model',
      created: 1677610602,
      owned_by: 'deepseek',
      description: description,
      base_type: baseType,
      base_model_id: baseModelId,
      thinking: thinking,
      search: search
    });
  }
  
  res.json({
    object: 'list',
    data: models
  });
}

function handleHealth(req, res) {
  const { authService, maskEmail } = require('../services/auth');
  res.json(getAccountHealthData(authService, false, maskEmail));
}

function handleHealthDetail(req, res) {
  const { authService, maskEmail } = require('../services/auth');
  res.json(getAccountHealthData(authService, true, maskEmail));
}

function getAccountHealthData(authService, includeDetails, maskEmail) {
  const accounts = authService.getAccounts();
  const authCache = authService.authCache || [];
  
  const validAuths = authCache.filter(a => a.authorization && !a.failed);
  const failedAuths = authCache.filter(a => a.failed);

  const loginFailedAccounts = failedAuths.filter(a => a.failure_type === 'login_failed');
  const bannedAccounts = failedAuths.filter(a => a.isBanned === true);
  // Token 过期/失效：failed 但非 login_failed 且非 banned（failure_type=token_invalid）
  const expiredAccounts = failedAuths.filter(a => !a.isBanned && a.failure_type === 'token_invalid');

  const result = {
    status: 'ok',
    accounts: {
      total: accounts.length,
      available: validAuths.length,
      login_failed: loginFailedAccounts.length,
      banned: bannedAccounts.length,
      expired: expiredAccounts.length
    }
  };
  
  if (includeDetails) {
    const accountDetails = accounts.map(acc => {
      const cached = authService.getAuthByEmail(acc.email);
      let status;
      if (!cached) {
        status = 'unknown';
      } else if (cached.failed) {
        if (cached.isBanned) {
          status = 'banned';
        } else if (cached.failure_type === 'token_invalid') {
          status = 'expired';
        } else {
          status = 'login_failed';
        }
      } else {
        status = 'available';
      }
      
      let mute_until_beijing = null;
      if (cached?.mute_until) {
        const muteUntilMs = Number(cached.mute_until) * 1000;
        if (!isNaN(muteUntilMs) && muteUntilMs > 0) {
          const date = new Date(muteUntilMs);
          mute_until_beijing = date.toLocaleString('zh-CN', {
            timeZone: 'Asia/Shanghai',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false
          }).replace(/\//g, '-');
        }
      }
      
      return {
        email: maskEmail(acc.email),
        status: status,
        isBanned: cached?.isBanned || false,
        mute_until: cached?.mute_until || null,
        mute_until_beijing: mute_until_beijing,
        error: cached?.error || null
      };
    });
    
    result.accounts.details = accountDetails;
  }
  
  return result;
}

module.exports = {
  handleModels,
  handleHealth,
  handleHealthDetail
};
