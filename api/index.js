const express = require('express');
const cors = require('cors');

try { require('dotenv').config(); } catch (e) {}

const { logger } = require('../src/utils/logger');
const { CONFIG, loadApiKeys, loadModelConfig, getAvailableModels } = require('../src/config');
const { authService } = require('../src/services/auth');
const { authenticateApiKey, handleChatCompletions } = require('../src/routes/chat');
const { handleModels, handleHealth, handleHealthDetail } = require('../src/routes/models');
const { 
  authenticateAnthropicApiKey, 
  handleAnthropicMessages, 
  handleAnthropicModels,
  handleAnthropicCountTokens 
} = require('../src/routes/anthropic');
const { errorHandler, notFoundHandler, requestLogger } = require('../src/middleware/error');
const { initToolCallMode } = require('../src/utils/tool-calls');
const { loadPowWasm } = require('../src/pow_wasm');

let initPromise = null;

async function initialize() {
  loadModelConfig();
  loadApiKeys();
  initToolCallMode(process.env.TOOL_CALL_MODE);
  logger.info('可用模型:', getAvailableModels());
  logger.info('运行环境: Vercel Serverless');

  await authService.loadAccounts();

  await authService.loadAuthCache();
  await authService.cleanupStaleCache();

  try {
    await loadPowWasm();
    authService.setPowWasm(require('../src/pow_wasm'));
    logger.info('WASM模块加载成功');
  } catch (error) {
    logger.error('WASM模块加载失败:', error);
  }

  if (authService.getAccounts().length === 0) {
    logger.warn('未配置账号，请设置环境变量 DEEPSEEK_ACCOUNTS');
  } else if (!process.env.VERCEL) {
    await authService.initialize();
  } else {
    // Vercel 模式：账号延迟登录，但启动时轻量刷新封禁/失效状态，保证 /health 准确
    await authService.refreshAccountStatuses();
  }
}

function initMiddleware(req, res, next) {
  if (!initPromise) {
    initPromise = initialize();
  }
  initPromise.then(() => next()).catch(next);
}

const app = express();

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(requestLogger);
app.use(initMiddleware);

app.post('/v1/chat/completions', authenticateApiKey, handleChatCompletions);
app.get('/v1/models', authenticateApiKey, handleModels);
app.get('/health', handleHealth);
app.get('/health/detail', handleHealthDetail);

app.post('/v1/messages', authenticateAnthropicApiKey, handleAnthropicMessages);
app.post('/anthropic/v1/messages', authenticateAnthropicApiKey, handleAnthropicMessages);
app.post('/messages', authenticateAnthropicApiKey, handleAnthropicMessages);
app.get('/anthropic/v1/models', authenticateAnthropicApiKey, handleAnthropicModels);
app.post('/v1/messages/count_tokens', authenticateAnthropicApiKey, handleAnthropicCountTokens);
app.post('/anthropic/v1/messages/count_tokens', authenticateAnthropicApiKey, handleAnthropicCountTokens);
app.post('/messages/count_tokens', authenticateAnthropicApiKey, handleAnthropicCountTokens);

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
