'use strict';

const KV_CACHE_KEY = 'deepseek2api:auth-cache';
const AUTH_FILE = './.auth-cache.json';

let _kv = null;

function _isKvAvailable() {
  return !!(process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN);
}

async function _getKv() {
  if (!_kv) {
    _kv = require('@vercel/kv');
  }
  return _kv;
}

async function loadCache() {
  if (_isKvAvailable()) {
    try {
      const { kv } = await _getKv();
      const raw = await kv.get(KV_CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      }
    } catch (e) {
      console.error('[cache-store] KV load failed:', e.message);
    }
    return [];
  }

  try {
    const fs = require('fs');
    if (fs.existsSync(AUTH_FILE)) {
      const data = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
      return Array.isArray(data) ? data : [];
    }
  } catch (e) {}
  return [];
}

async function saveCache(data) {
  if (_isKvAvailable()) {
    try {
      const { kv } = await _getKv();
      await kv.set(KV_CACHE_KEY, JSON.stringify(data));
    } catch (e) {
      console.error('[cache-store] KV save failed:', e.message);
    }
    return;
  }

  if (process.env.VERCEL) return;
  try {
    const fs = require('fs');
    fs.writeFileSync(AUTH_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error('[cache-store] File save failed:', e.message);
  }
}

module.exports = { loadCache, saveCache };
