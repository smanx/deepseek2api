'use strict';

const { logger } = require('../utils/logger');

function errorHandler(err, req, res, next) {
  logger.error('Unhandled error:', err);
  
  if (res.headersSent) {
    return next(err);
  }
  
  const statusCode = err.statusCode || err.status || 500;
  const errorCode = err.code || 'internal_error';
  const errorType = err.type || 'server_error';
  const message = err.message || 'Internal server error';
  
  res.status(statusCode).json({
    error: {
      message,
      type: errorType,
      param: err.param || null,
      code: errorCode
    }
  });
}

function notFoundHandler(req, res) {
  res.status(404).json({
    error: {
      message: `Not Found: ${req.method} ${req.path}`,
      type: 'invalid_request_error',
      code: 'not_found'
    }
  });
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

class AppError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.statusCode = options.statusCode || 500;
    this.code = options.code || 'internal_error';
    this.type = options.type || 'server_error';
    this.param = options.param || null;
  }
}

module.exports = {
  errorHandler,
  notFoundHandler,
  requestLogger,
  AppError
};
