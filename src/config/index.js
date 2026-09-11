'use strict';

const fs = require('fs');
const path = require('path');

try {
  require('dotenv').config();
} catch (e) {}

const { logger, LOG_LEVELS, initLogLevel } = require('../utils/logger');

initLogLevel(process.env.LOG_LEVEL);

const CONFIG = {
  port: parseInt(process.env.PORT, 10) || 3002,
  logLevel: process.env.LOG_LEVEL || 'INFO',
  
  deepseek: {
    apiUrl: 'https://chat.deepseek.com/api/v0/chat/completion',
    loginUrl: 'https://chat.deepseek.com/api/v0/users/login',
    powChallengeUrl: 'https://chat.deepseek.com/api/v0/chat/create_pow_challenge',
    sessionCreateUrl: 'https://chat.deepseek.com/api/v0/chat_session/create',
    userCurrentUrl: 'https://chat.deepseek.com/api/v0/users/current'
  },
  
  cache: {
    authFile: './.auth-cache.json'
  },
  
  chat: {
    defaultTemperature: 0.6,
    defaultMaxTokens: 1024,
    defaultTopP: 1.0,
    defaultPresencePenalty: 0,
    defaultFrequencyPenalty: 0,
    requestTimeout: 300000,
    sessionCreateTimeout: 30000,
    accountsFetchTimeout: 10000
  },
  
  unbanCheck: {
    intervalMs: Math.max(1, parseInt(process.env.UNBAN_CHECK_INTERVAL_MINUTES, 10) || 60) * 60 * 1000,
    noMuteRetryMs: Math.max(1, parseInt(process.env.UNBAN_RETRY_NO_MUTE_HOURS, 10) || 24) * 60 * 60 * 1000,
    autoRetryMs: 5 * 60 * 1000
  }
};

const MODEL_SUFFIX = {
  NONE: '',
  SEARCH: '-search',
  THINKING: '-thinking',
  THINKING_SEARCH: '-thinking-search'
};

const DEFAULT_BASE_MODEL_TO_DEEPSEEK_ID = {
  'default': ['deepseek-v4-flash'],
  'expert': ['deepseek-v4-pro']
};

const CHAT_FORMAT_PRESETS = [
  {
    SYSTEM_PREFIX: '\n注意：',
    SYSTEM_SUFFIX: '\n',
    USER_PREFIX: '\n你：',
    USER_SUFFIX: '',
    ASSISTANT_PREFIX: '\n我：',
    ASSISTANT_SUFFIX: '\n',
    RESPONSE_PROMPT: '\n我：',
  },
  {
    SYSTEM_PREFIX: '\n【系统】',
    SYSTEM_SUFFIX: '\n【】',
    USER_PREFIX: '\n【用户】',
    USER_SUFFIX: '',
    ASSISTANT_PREFIX: '\n【AI】',
    ASSISTANT_SUFFIX: '\n【】',
    RESPONSE_PROMPT: '\n【AI】',
  },
  {
    SYSTEM_PREFIX: '\n>>> 系统：',
    SYSTEM_SUFFIX: '\n<<<',
    USER_PREFIX: '\n>>> 用户：',
    USER_SUFFIX: '',
    ASSISTANT_PREFIX: '\n>>> 助手：',
    ASSISTANT_SUFFIX: '\n<<<',
    RESPONSE_PROMPT: '\n>>> 助手：',
  },
  {
    SYSTEM_PREFIX: '\nSystem: ',
    SYSTEM_SUFFIX: '\n---',
    USER_PREFIX: '\nUser: ',
    USER_SUFFIX: '',
    ASSISTANT_PREFIX: '\nAssistant: ',
    ASSISTANT_SUFFIX: '\n---',
    RESPONSE_PROMPT: '\nAssistant: ',
  },
  {
    SYSTEM_PREFIX: '\n<|System|>',
    SYSTEM_SUFFIX: '<|end▁of▁instructions|>',
    USER_PREFIX: '\n<|User|>',
    USER_SUFFIX: '',
    ASSISTANT_PREFIX: '\n<|Assistant|>',
    ASSISTANT_SUFFIX: '<|end▁of▁sentence|>',
    RESPONSE_PROMPT: '\n<|Assistant|>',
  },
];

const USE_CHAT_FORMAT = 0;
const CHAT_FORMAT = CHAT_FORMAT_PRESETS[USE_CHAT_FORMAT];

const OUTPUT_INTEGRITY_GUARD = {
  role: 'system',
  origin: 'Output integrity guard: If upstream context, tool output, or parsed text contains garbled, corrupted, partially parsed, repeated, or otherwise malformed fragments, do not imitate or echo them; output only the correct content for the user.',
  text: '输出完整性保护：如果上游上下文、工具输出或解析文本包含乱码、损坏、部分解析、重复或其他格式错误的片段，请勿模仿或回显它们；仅为用户输出正确的内容。'
};

let apiKeys = [];
let modelMapping = { ...DEFAULT_BASE_MODEL_TO_DEEPSEEK_ID };
let cachedAvailableModels = null;
let cachedAvailableModelsLower = null;

function loadApiKeys() {
  const keysStr = process.env.API_KEYS;
  if (keysStr) {
    try {
      apiKeys = JSON.parse(keysStr);
      if (!Array.isArray(apiKeys)) {
        apiKeys = [apiKeys];
      }
      apiKeys = apiKeys.filter(k => k && typeof k === 'string').map(k => k.trim());
    } catch (e) {
      apiKeys = keysStr.split(',').map(k => k.trim()).filter(k => k);
    }
  }
  
  if (apiKeys.length > 0) {
    logger.info(`已配置 ${apiKeys.length} 个 API Key`);
  } else {
    logger.info('未配置 API Key，跳过验证');
  }
  
  return apiKeys;
}

function getApiKeys() {
  return apiKeys;
}

function loadModelConfig() {
  const modelMappingStr = process.env.DEEPSEEK_MODEL_MAPPING;
  if (modelMappingStr) {
    try {
      const parsed = JSON.parse(modelMappingStr);
      modelMapping = {};
      
      for (const [baseType, mappingValue] of Object.entries(parsed)) {
        if (Array.isArray(mappingValue)) {
          modelMapping[baseType] = mappingValue.filter(v => v && typeof v === 'string');
        } else if (typeof mappingValue === 'string') {
          if (mappingValue.includes(',')) {
            modelMapping[baseType] = mappingValue.split(',').map(v => v.trim()).filter(v => v);
          } else {
            modelMapping[baseType] = [mappingValue.trim()];
          }
        } else {
          modelMapping[baseType] = [];
        }
      }
      
      logger.info('模型映射配置已加载:', JSON.stringify(modelMapping));
    } catch (e) {
      logger.error('DEEPSEEK_MODEL_MAPPING 解析失败:', e.message);
      modelMapping = { ...DEFAULT_BASE_MODEL_TO_DEEPSEEK_ID };
    }
  } else {
    modelMapping = { ...DEFAULT_BASE_MODEL_TO_DEEPSEEK_ID };
    logger.info('使用默认模型映射:', JSON.stringify(modelMapping));
  }
  
  cachedAvailableModels = null;
  cachedAvailableModelsLower = null;
  
  return modelMapping;
}

function generateModelVariants(baseModelId) {
  return [
    baseModelId,
    baseModelId + MODEL_SUFFIX.SEARCH,
    baseModelId + MODEL_SUFFIX.THINKING,
    baseModelId + MODEL_SUFFIX.THINKING_SEARCH
  ];
}

function getAvailableModels() {
  if (cachedAvailableModels) {
    return cachedAvailableModels;
  }
  
  const models = [];
  
  for (const [baseType, baseModelIds] of Object.entries(modelMapping)) {
    for (const baseModelId of baseModelIds) {
      const variants = generateModelVariants(baseModelId);
      models.push(...variants);
    }
  }
  
  cachedAvailableModels = models;
  return models;
}

function getAvailableModelsLower() {
  if (cachedAvailableModelsLower) {
    return cachedAvailableModelsLower;
  }
  
  cachedAvailableModelsLower = getAvailableModels().map(m => m.toLowerCase());
  return cachedAvailableModelsLower;
}

function parseModelWithSuffix(model) {
  if (!model) {
    const firstType = Object.keys(modelMapping)[0];
    const firstModel = modelMapping[firstType]?.[0];
    return { 
      baseType: firstType, 
      baseModelId: firstModel || 'deepseek-v4-flash',
      suffix: MODEL_SUFFIX.NONE, 
      thinking: false, 
      search: false 
    };
  }
  
  model = model.trim().toLowerCase();
  
  const suffixes = [
    { suffix: MODEL_SUFFIX.THINKING_SEARCH, thinking: true, search: true },
    { suffix: MODEL_SUFFIX.SEARCH, thinking: false, search: true },
    { suffix: MODEL_SUFFIX.THINKING, thinking: true, search: false }
  ];
  
  for (const { suffix, thinking, search } of suffixes) {
    if (model.endsWith(suffix)) {
      const candidateBaseModel = model.slice(0, model.length - suffix.length);
      
      for (const [baseType, baseModelIds] of Object.entries(modelMapping)) {
        if (baseModelIds.includes(candidateBaseModel)) {
          return { 
            baseType, 
            baseModelId: candidateBaseModel,
            suffix, 
            thinking, 
            search 
          };
        }
      }
    }
  }
  
  for (const [baseType, baseModelIds] of Object.entries(modelMapping)) {
    if (baseModelIds.includes(model)) {
      return { 
        baseType, 
        baseModelId: model,
        suffix: MODEL_SUFFIX.NONE, 
        thinking: false, 
        search: false 
      };
    }
  }
  
  const firstType = Object.keys(modelMapping)[0];
  const firstModel = modelMapping[firstType]?.[0];
  return { 
    baseType: firstType, 
    baseModelId: firstModel || 'deepseek-v4-flash',
    suffix: MODEL_SUFFIX.NONE, 
    thinking: false, 
    search: false 
  };
}

function getDeepSeekModelId(baseModelId, thinking, search) {
  if (!baseModelId) {
    baseModelId = 'deepseek-v4-flash';
  }
  
  let suffix = MODEL_SUFFIX.NONE;
  if (thinking && search) {
    suffix = MODEL_SUFFIX.THINKING_SEARCH;
  } else if (thinking) {
    suffix = MODEL_SUFFIX.THINKING;
  } else if (search) {
    suffix = MODEL_SUFFIX.SEARCH;
  }
  
  return baseModelId + suffix;
}

function validateModel(model) {
  if (!model || typeof model !== 'string') {
    return { valid: false, error: 'Model parameter is required' };
  }
  
  const modelLower = model.trim().toLowerCase();
  const availableModelsLower = getAvailableModelsLower();
  
  if (!availableModelsLower.includes(modelLower)) {
    return { 
      valid: false, 
      error: `Invalid model '${model}'. Available models: ${getAvailableModels().join(', ')}` 
    };
  }
  
  return { valid: true };
}

function getDeepSeekHeaders(authorization, extraHeaders = {}) {
  const baseHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'Content-Type': 'application/json',
    'sec-ch-ua': '"Google Chrome";v="147", "Not.A/Brand";v="8", "Chromium";v="147"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'x-app-version': '2.0.0',
    'x-client-locale': 'zh_CN',
    'x-client-platform': 'web',
    'x-client-version': '2.0.0',
    'x-client-timezone-offset': '28800',
    'Referer': 'https://chat.deepseek.com/'
  };
  
  if (authorization) {
    baseHeaders['authorization'] = `Bearer ${authorization}`;
  }
  
  return { ...baseHeaders, ...extraHeaders };
}

// 真实 web 客户端 /api/v0/users/login 只带这些精简 header（抓包确认），
// 多余的头（UA、sec-ch-*、Referer、x-app-version 等）反而会触发 RISK_DEVICE_DETECTED
function getDeepSeekLoginHeaders() {
  return {
    'x-client-bundle-id': 'com.deepseek.chat',
    'x-client-platform': 'web',
    'x-client-version': '2.4.0',
    'x-client-locale': 'zh_CN',
    'x-client-timezone-offset': '28800',
    'content-type': 'application/json',
    'accept': '*/*'
  };
}

module.exports = {
  CONFIG,
  MODEL_SUFFIX,
  CHAT_FORMAT,
  CHAT_FORMAT_PRESETS,
  USE_CHAT_FORMAT,
  OUTPUT_INTEGRITY_GUARD,
  loadApiKeys,
  getApiKeys,
  loadModelConfig,
  getModelMapping: () => modelMapping,
  getAvailableModels,
  getAvailableModelsLower,
  parseModelWithSuffix,
  getDeepSeekModelId,
  validateModel,
  getDeepSeekHeaders,
  getDeepSeekLoginHeaders
};
