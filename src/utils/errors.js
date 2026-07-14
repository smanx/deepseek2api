'use strict';

class AppError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'AppError';
    this.statusCode = options.statusCode || 500;
    this.code = options.code || 'internal_error';
    this.type = options.type || 'server_error';
    this.param = options.param || null;
    this.details = options.details || null;
  }

  toJSON() {
    return {
      message: this.message,
      type: this.type,
      code: this.code,
      param: this.param,
      details: this.details
    };
  }
}

class ValidationError extends AppError {
  constructor(message, param = null) {
    super(message, {
      statusCode: 400,
      code: 'invalid_request_error',
      type: 'invalid_request_error',
      param
    });
    this.name = 'ValidationError';
  }
}

class AuthenticationError extends AppError {
  constructor(message, code = 'auth_failed') {
    super(message, {
      statusCode: 401,
      code,
      type: 'authentication_error'
    });
    this.name = 'AuthenticationError';
  }
}

class AuthorizationError extends AppError {
  constructor(message = 'Invalid API key') {
    super(message, {
      statusCode: 401,
      code: 'invalid_api_key',
      type: 'invalid_request_error'
    });
    this.name = 'AuthorizationError';
  }
}

class NotFoundError extends AppError {
  constructor(message = 'Not Found') {
    super(message, {
      statusCode: 404,
      code: 'not_found',
      type: 'invalid_request_error'
    });
    this.name = 'NotFoundError';
  }
}

class RateLimitError extends AppError {
  constructor(message = 'Rate limit reached') {
    super(message, {
      statusCode: 429,
      code: 'rate_limit_exceeded',
      type: 'rate_limit_error'
    });
    this.name = 'RateLimitError';
  }
}

class ServerError extends AppError {
  constructor(message = 'Internal server error', code = 'server_error') {
    super(message, {
      statusCode: 500,
      code,
      type: 'server_error'
    });
    this.name = 'ServerError';
  }
}

class PowValidationError extends AppError {
  constructor(message = 'POW验证失败') {
    super(message, {
      statusCode: 400,
      code: 'invalid_pow_response',
      type: 'invalid_request_error'
    });
    this.name = 'PowValidationError';
  }
}

class SessionCreationError extends ServerError {
  constructor(message = 'Failed to create chat session') {
    super(message, 'session_creation_failed');
    this.name = 'SessionCreationError';
  }
}

function createOpenAIErrorResponse(error) {
  return {
    error: {
      message: error.message,
      type: error.type || 'server_error',
      param: error.param || null,
      code: error.code || 'internal_error'
    }
  };
}

function createAnthropicErrorResponse(error) {
  return {
    type: 'error',
    error: {
      type: error.type || 'api_error',
      message: error.message
    }
  };
}

function sendErrorResponse(res, error, format = 'openai') {
  const statusCode = error.statusCode || 500;
  const response = format === 'anthropic' 
    ? createAnthropicErrorResponse(error)
    : createOpenAIErrorResponse(error);
  res.status(statusCode).json(response);
}

function isPowError(rawData) {
  return rawData && (
    rawData.includes('INVALID_POW_RESPONSE') || 
    rawData.includes('"code":40301')
  );
}

function isApiError(rawData) {
  if (!rawData) return false;
  return rawData.includes('"type":"error"') || rawData.includes('"error":{');
}

function isEmptyContent(content) {
  return !content || content === '';
}

module.exports = {
  AppError,
  ValidationError,
  AuthenticationError,
  AuthorizationError,
  NotFoundError,
  RateLimitError,
  ServerError,
  PowValidationError,
  SessionCreationError,
  createOpenAIErrorResponse,
  createAnthropicErrorResponse,
  sendErrorResponse,
  isPowError,
  isApiError,
  isEmptyContent
};