'use strict';

const LOG_LEVELS = { ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3 };

let currentLogLevel = LOG_LEVELS.INFO;

function initLogLevel(level) {
  if (typeof level === 'string') {
    currentLogLevel = LOG_LEVELS[level.toUpperCase()] ?? LOG_LEVELS.INFO;
  } else if (typeof level === 'number') {
    currentLogLevel = level;
  }
}

function getLogLevel() {
  return currentLogLevel;
}

const logger = {
  error: (...args) => currentLogLevel >= LOG_LEVELS.ERROR && console.error('[ERROR]', ...args),
  warn: (...args) => currentLogLevel >= LOG_LEVELS.WARN && console.warn('[WARN]', ...args),
  info: (...args) => currentLogLevel >= LOG_LEVELS.INFO && console.log('[INFO]', ...args),
  debug: (...args) => currentLogLevel >= LOG_LEVELS.DEBUG && console.log('[DEBUG]', ...args),
  log: (...args) => currentLogLevel >= LOG_LEVELS.INFO && console.log(...args)
};

module.exports = {
  logger,
  LOG_LEVELS,
  initLogLevel,
  getLogLevel
};
