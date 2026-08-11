'use strict';

const express = require('express');
const cors = require('cors');

const { logger } = require('./utils/logger');
const { CONFIG, loadApiKeys, loadModelConfig, getAvailableModels } = require('./config');
const { authService } = require('./services/auth');
const { authenticateApiKey, handleChatCompletions } = require('./routes/chat');
const { handleModels, handleHealth, handleHealthDetail } = require('./routes/models');
const { 
  authenticateAnthropicApiKey, 
  handleAnthropicMessages, 
  handleAnthropicModels,
  handleAnthropicCountTokens 
} = require('./routes/anthropic');
const { errorHandler, notFoundHandler, requestLogger } = require('./middleware/error');
const { initToolCallMode } = require('./utils/tool-calls');
const { loadPowWasm } = require('./pow_wasm');

async function startServer() {
  loadModelConfig();
  loadApiKeys();
  initToolCallMode(process.env.TOOL_CALL_MODE);
  
  logger.info('可用模型:', getAvailableModels());
  
  await authService.loadAccounts();
  await authService.loadAuthCache();
  await authService.cleanupStaleCache();

  try {
    await loadPowWasm();
    authService.setPowWasm(require('./pow_wasm'));
    logger.info('WASM模块加载成功');
  } catch (error) {
    logger.error('WASM模块加载失败:', error);
  }

  if (authService.getAccounts().length === 0) {
    logger.warn('未配置账号，请设置环境变量 DEEPSEEK_ACCOUNTS');
    logger.warn('服务将启动，但请求会返回认证错误');
  } else {
    await authService.initialize();
  }

  const app = express();
  
  app.use(cors());
  app.use(express.json({ limit: '100mb' }));
  app.use(requestLogger);
  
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

  app.listen(CONFIG.port, () => {
    logger.info(`DeepSeek to OpenAI API server running on port ${CONFIG.port}`);
    logger.info(`OpenAI Chat: http://localhost:${CONFIG.port}/v1/chat/completions`);
    logger.info(`OpenAI Models: http://localhost:${CONFIG.port}/v1/models`);
    logger.info(`Anthropic Messages: http://localhost:${CONFIG.port}/v1/messages`);
    logger.info(`Anthropic Models: http://localhost:${CONFIG.port}/anthropic/v1/models`);
    logger.info(`Health: http://localhost:${CONFIG.port}/health`);
    
    startUnbanCheckTimer();
  });
}

function startUnbanCheckTimer() {
  authService.checkUnbanAccounts();
  
  setInterval(() => {
    authService.checkUnbanAccounts();
  }, CONFIG.unbanCheck.intervalMs);
  
  logger.info('定时任务已启动：每小时检查一次账号解封状态');
}

startServer().catch(err => {
  logger.error('服务器启动失败:', err);
  process.exit(1);
});
