'use strict';

const KV_CACHE_KEY = 'deepseek2api:auth-cache';
const AUTH_FILE = './.auth-cache.json';

let _kv = null;

function _isKvAvailable() {
  return !!(process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN);
}

function _requireKv() {
  if (process.env.VERCEL && !_isKvAvailable()) {
    throw new Error(
      '[cache-store] Vercel 环境检测到 KV 未配置。' +
      '请在 Vercel Dashboard 创建并链接 KV Store，' +
      '确保环境变量 KV_REST_API_URL 和 KV_REST_API_TOKEN 已注入。'
    );
  }
}

async function _getKv() {
  if (!_kv) {
    _kv = require('@vercel/kv');
  }
  return _kv;
}

async function loadCache() {
  _requireKv();

  if (_isKvAvailable()) {
    const { kv } = await _getKv();
    const raw = await kv.get(KV_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    }
    return [];
  }

  try {
    const fs = require('fs');
    if (fs.existsSync(AUTH_FILE)) {
      const data = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
      return Array.isArray(data) ? data : [];
    }
  } catch (e) {
    console.error('[cache-store] File load failed:', e.message);
  }
  return [];
}

async function saveCache(data) {
  _requireKv();

  if (_isKvAvailable()) {
    const { kv } = await _getKv();
    await kv.set(KV_CACHE_KEY, JSON.stringify(data));
    return;
  }

  try {
    const fs = require('fs');
    fs.writeFileSync(AUTH_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error('[cache-store] File save failed:', e.message);
  }
}

module.exports = { loadCache, saveCache };
