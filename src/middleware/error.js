'use strict';

const { logger } = require('../utils/logger');
const { 
  AppError, 
  createOpenAIErrorResponse, 
  createAnthropicErrorResponse 
} = require('../utils/errors');

function errorHandler(err, req, res, next) {
  logger.error('Unhandled error:', err);
  
  if (res.headersSent) {
    return next(err);
  }
  
  const statusCode = err.statusCode || err.status || 500;
  const errorCode = err.code || 'internal_error';
  const errorType = err.type || 'server_error';
  const message = err.message || 'Internal server error';
  
  const errorResponse = createOpenAIErrorResponse({
    message,
    type: errorType,
    code: errorCode,
    param: err.param || null
  });
  
  res.status(statusCode).json(errorResponse);
}

function notFoundHandler(req, res) {
  const errorResponse = createOpenAIErrorResponse({
    message: `Not Found: ${req.method} ${req.path}`,
    type: 'invalid_request_error',
    code: 'not_found'
  });
  res.status(404).json(errorResponse);
}

function requestLogger(req, res, next) {
  const start = Date.now();
  
  res.on('finish', () => {
    const duration = Date.now() - start;
    const logLevel = res.statusCode >= 400 ? 'warn' : 'info';
    logger[logLevel](`${req.method} ${req.path} ${res.statusCode} ${duration}ms`);
  });
  
  next();
}

function anthropicErrorHandler(err, req, res, next) {
  logger.error('Unhandled Anthropic error:', err);
  
  if (res.headersSent) {
    return next(err);
  }
  
  const statusCode = err.statusCode || err.status || 500;
  const errorType = err.type || 'api_error';
  const message = err.message || 'Internal server error';
  
  const errorResponse = createAnthropicErrorResponse({
    message,
    type: errorType
  });
  
  res.status(statusCode).json(errorResponse);
}

module.exports = {
  errorHandler,
  notFoundHandler,
  requestLogger,
  anthropicErrorHandler,
  AppError
};
