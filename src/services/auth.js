'use strict';

const crypto = require('crypto');
const { logger } = require('../utils/logger');
const { CONFIG, getDeepSeekHeaders, getDeepSeekLoginHeaders } = require('../config');
const cacheStore = require('./cache-store');

// 登录频率闸门：与测试脚本一致，避免对同一 IP 突发连环登录（启动批量 + 请求重试）
// 形成"自动化撞库"特征而触发 DeepSeek 设备风控（RISK_DEVICE_DETECTED）。
// 可通过环境变量 LOGIN_MIN_INTERVAL_MS 覆盖，默认 5000ms。
const LOGIN_MIN_INTERVAL_MS = Number(process.env.LOGIN_MIN_INTERVAL_MS) || 5000;

class AuthService {
  constructor() {
    this.accounts = [];
    this.authCache = [];
    this.powWasm = null;
    this.loginLocks = new Map();
    this.lastAutoUnbanCheckAt = 0;
  }
  
  setPowWasm(powWasmModule) {
    this.powWasm = powWasmModule;
  }
  
  async loadAccounts() {
    let accountsStr = process.env.DEEPSEEK_ACCOUNTS;
    
    if (!accountsStr) {
      const accountsUrl = process.env.DEEPSEEK_ACCOUNTS_URL;
      if (accountsUrl) {
        try {
          logger.info(`从远程获取账号配置: ${accountsUrl}`);
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), CONFIG.chat.accountsFetchTimeout);
          const response = await fetch(accountsUrl, { signal: controller.signal });
          clearTimeout(timeoutId);
          if (response.ok) {
            const data = await response.json();
            if (data) {
              accountsStr = typeof data === 'string' ? data : JSON.stringify(data);
              logger.info('远程账号配置获取成功');
            }
          }
        } catch (error) {
          logger.error(`远程获取账号配置失败: ${error.message}`);
        }
      }
    }
    
    if (accountsStr) {
      try {
        this.accounts = JSON.parse(accountsStr);
      } catch (e) {
        const pairs = accountsStr.split(/[,\n]/);
        this.accounts = pairs.map(p => {
          const [email, password] = p.split('|');
          const trimmedEmail = email?.trim();
          const trimmedPassword = password?.trim() || trimmedEmail;
          return { email: trimmedEmail, password: trimmedPassword };
        }).filter(acc => acc.email);
      }
    }

    this.accounts = this.accounts.map(acc => ({
      email: acc.email,
      password: acc.password || acc.email
    }));

    // 兼容 Token 注入：支持 DEEPSEEK_TOKENS 环境变量，用浏览器 userToken 直接作为
    // authorization，免去密码登录。与现有账号配置完全兼容，可单独使用或与账号叠加。
    const tokenAccounts = this.parseTokenAccounts();
    for (const tac of tokenAccounts) {
      const exist = this.accounts.find(a => a.email === tac.email);
      if (exist) {
        // 同名账号已存在：补齐 token，标记为 Token 注入账号
        exist.token = tac.token;
        exist.isTokenAccount = true;
      } else {
        this.accounts.push({ email: tac.email, token: tac.token, isTokenAccount: true });
      }
    }

    logger.info(`加载了 ${this.accounts.length} 个账号（含 Token 注入 ${tokenAccounts.length} 个）`);
    return this.accounts.length > 0;
  }

  // 解析 DEEPSEEK_TOKENS：JSON 数组 [{"email":"..","token":".."}] 或以逗号分隔的 email|token 列表
  parseTokenAccounts() {
    const str = process.env.DEEPSEEK_TOKENS;
    if (!str) return [];
    let list = [];
    try {
      const parsed = JSON.parse(str);
      list = Array.isArray(parsed) ? parsed : [parsed];
    } catch (e) {
      // 逗号或换行符分隔的 email|token 列表，与 DEEPSEEK_ACCOUNTS 的解析方式一致
      list = str.split(/[,\n]/);
    }
    const out = [];
    list.forEach(item => {
      let email = null, token = null;
      if (typeof item === 'string') {
        const [em, tk] = item.split('|');
        email = em?.trim();
        token = tk?.trim() || em?.trim();
      } else if (item && typeof item === 'object') {
        email = item.email?.trim();
        token = (item.token || item.userToken || item.authorization || '').trim();
      }
      if (!token) return;
      // token 去掉可能的 "Bearer " 前缀，缓存里统一存裸 token
      token = token.replace(/^Bearer\s+/i, '');
      if (!email) email = `token-${out.length}@injected`;
      out.push({ email, token });
    });
    logger.info(`解析到 ${out.length} 个 Token 注入账号`);
    return out;
  }
  
  async loadAuthCache() {
    this.authCache = await cacheStore.loadCache();
  }
  
  async saveAuthCache() {
    await cacheStore.saveCache(this.authCache);
  }
  
  getAuthByEmail(email) {
    return this.authCache.find(a => a.email === email);
  }
  
  async updateAuthCache(authData) {
    const index = this.authCache.findIndex(a => a.email === authData.email);
    if (index >= 0) {
      this.authCache[index] = { ...this.authCache[index], ...authData };
    } else {
      this.authCache.push(authData);
    }
    await this.saveAuthCache();
  }
  
  getAccounts() {
    return this.accounts;
  }
  
  getAvailableAccounts() {
    const available = this.accounts.filter(acc => {
      const cached = this.getAuthByEmail(acc.email);
      const isAvailable = !cached || (cached.failed !== true && cached.isBanned !== true);
      if (!isAvailable) {
        logger.debug(`账号 ${maskEmail(acc.email)} 已被排除 (failed: ${cached?.failed}, isBanned: ${cached?.isBanned})`);
      }
      return isAvailable;
    });
    logger.debug(`可用账号数量: ${available.length}/${this.accounts.length}`);
    return available;
  }
  
  getAccountStats() {
    const total = this.accounts.length;
    const successCount = this.accounts.filter(acc => {
      const cached = this.getAuthByEmail(acc.email);
      return cached?.authorization && !cached?.failed && !cached?.isBanned;
    }).length;
    return { total, successCount };
  }
  
  getAccountIndex(email) {
    return this.accounts.findIndex(a => a.email === email);
  }
  
  generateDeviceId() {
    // 与真实 web 客户端一致：浏览器登录 body 中的 device_id 是 ~87 位 base64 + '=='（实抓确认，
    // 形如 BXjn/OM/80xFJ986UhLvcIFRW/NeljbP46xYb9topf8xRFO1oThFaQWp80ZHnVXu9LwTOIhueJARq9VT0PzC2tg==）。
    // 注意不是 UUID；之前改成 UUID 是错误方向，已纠正回来。
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let result = '';
    for (let i = 0; i < 87; i++) {
      result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result + '==';
  }
  
  async checkAccountBanned(authorization, email) {
    try {
      const response = await fetch(CONFIG.deepseek.userCurrentUrl, {
        method: 'GET',
        headers: getDeepSeekHeaders(authorization)
      });

      if (!response.ok) {
        const errMsg = `HTTP ${response.status}`;
        logger.warn(`检查账号 ${maskEmail(email)} 状态失败: ${errMsg}`);
        return { banned: false, error: errMsg };
      }

      const data = await response.json();
      const isMuted = data?.data?.biz_data?.chat?.is_muted === 1;
      const muteUntil = data?.data?.biz_data?.chat?.mute_until;
      
      if (isMuted) {
        logger.warn(`账号 ${maskEmail(email)} 已被封禁 (is_muted: 1, mute_until: ${muteUntil})`);
        return { banned: true, muteUntil };
      }
      
      return { banned: false };
    } catch (error) {
      logger.error(`检查账号 ${maskEmail(email)} 状态失败:`, error.message);
      return { banned: false, error: error.message };
    }
  }
  
  async login(email, password) {
    try {
      // 登录频率闸门：两次登录尝试之间至少间隔 LOGIN_MIN_INTERVAL_MS，
      // 把启动批量/请求重试的连环登录打散为与测试脚本一致的"单发探测"，降低设备风控命中
      const now = Date.now();
      const waitMs = LOGIN_MIN_INTERVAL_MS - (now - (this._lastLoginAttemptAt || 0));
      if (waitMs > 0) {
        await new Promise(resolve => setTimeout(resolve, waitMs));
      }
      this._lastLoginAttemptAt = Date.now();

      // 复用该账号已保存的 device_id（浏览器登录用的正是稳定持久化的设备身份），
      // 首次登录随机生成并由调用方存回缓存；后续登录复用，避免"每次换新设备"被判为陌生设备
      const cached = this.getAuthByEmail(email);
      const deviceId = cached?.device_id || this.generateDeviceId();

      logger.info(`正在登录 ${maskEmail(email)}...`);

      const response = await fetch(CONFIG.deepseek.loginUrl, {
        method: 'POST',
        // 使用与真实 web 登录完全一致的精简 header，避免触发风控
        headers: getDeepSeekLoginHeaders(),
        body: JSON.stringify({
          email: email,
          mobile: '',
          password: password,
          area_code: '',
          device_id: deviceId,
          os: 'web'
        })
      });

      const data = await response.json();

      let token = null;
      if (data?.data?.biz_data?.user?.token) {
        token = data.data.biz_data.user.token;
      } else if (data?.data?.biz_data?.token) {
        token = data.data.biz_data.token;
      }

      if (token) {
        const bannedCheck = await this.checkAccountBanned(token, email);
        if (bannedCheck.banned) {
          return {
            success: false,
            email: email,
            error: '账号已被封禁',
            isBanned: true,
            mute_until: bannedCheck.muteUntil,
            authorization: token,
            device_id: deviceId
          };
        }

        return {
          success: true,
          authorization: token,
          device_id: deviceId,
          email: email
        };
      }
      
      const errorMsg = data?.msg || data?.data?.biz_msg  || data?.message || '未知错误';
      return {
        success: false,
        email: email,
        device_id: deviceId,
        error: errorMsg,
        isBanned: false,
        mute_until: null
      };
    } catch (error) {
      const errorMsg = error.message;
      logger.error(`登录 ${maskEmail(email)} 失败:`, errorMsg);
      return {
        success: false,
        email: email,
        device_id: deviceId,
        error: errorMsg,
        isBanned: false,
        mute_until: null
      };
    }
  }
  
  async createPowChallenge(authToken) {
    try {
      const response = await fetch(CONFIG.deepseek.powChallengeUrl, {
        method: 'POST',
        headers: getDeepSeekHeaders(authToken),
        body: JSON.stringify({
          target_path: '/api/v0/chat/completion'
        })
      });

      const data = await response.json();
      if (data?.data?.biz_data?.challenge) {
        return data.data.biz_data.challenge;
      }
      return null;
    } catch (error) {
      logger.error('POW Challenge Error:', error.message);
      return null;
    }
  }
  
  async getPowChallengeAndSolve(authorization) {
    const challenge = await this.createPowChallenge(authorization);

    if (!challenge) {
      logger.warn('POW挑战创建失败');
      return null;
    }

    logger.debug('Challenge:', JSON.stringify(challenge));
    
    if (!this.powWasm) {
      logger.error('POW WASM 模块未初始化');
      return null;
    }
    
    const powResponse = await this.powWasm.getPowResponse(challenge);

    if (powResponse) {
      logger.debug('POW获取成功');
      return powResponse;
    }

    return null;
  }
  
  async ensureAuth(email = null) {
    if (this.accounts.length === 0) {
      logger.warn('没有配置账号');
      return { authData: null, error: '未配置 DeepSeek 账号，请设置环境变量 DEEPSEEK_ACCOUNTS' };
    }

    if (email) {
      const account = this.accounts.find(a => a.email === email);
      if (account) {
        const cached = this.getAuthByEmail(email);
        if (cached?.authorization && cached.failed !== true && cached.isBanned !== true) {
          logger.debug(`使用指定账号缓存认证: ${maskEmail(email)}`);
          return { authData: cached, error: null };
        }
        return await this.loginAndCache(account);
      }
    }

    // 部分账号被封场景：存在已到复查时间的封禁账号时先触发一轮恢复（5 分钟防抖），
    // 避免健康账号长期可用导致封禁账号即使已解封也永不复查
    if (this.hasDueBannedAccounts()) {
      await this.maybeAutoRecoverBanned();
    }

    const validCachedAccounts = this.accounts.filter(acc => {
      const cached = this.getAuthByEmail(acc.email);
      const isValid = cached?.authorization && cached.failed !== true && cached.isBanned !== true;
      logger.debug(`账号 ${maskEmail(acc.email)}: authorization=${!!cached?.authorization}, failed=${cached?.failed}, isBanned=${cached?.isBanned}, isValid=${isValid}`);
      return isValid;
    });

    logger.debug(`有效缓存账号数量: ${validCachedAccounts.length}`);

    if (validCachedAccounts.length > 0) {
      const randomAccount = validCachedAccounts[Math.floor(Math.random() * validCachedAccounts.length)];
      const cached = this.getAuthByEmail(randomAccount.email);
      logger.info(`随机使用缓存认证: ${maskEmail(cached.email)}`);
      return { authData: cached, error: null };
    }

    let availableAccounts = this.getAvailableAccounts();
    if (availableAccounts.length === 0) {
      // 无可用账号时兜底再触发一次（防抖内会直接跳过，Vercel Serverless 无定时器，这是最后恢复路径）
      await this.maybeAutoRecoverBanned();
      availableAccounts = this.getAvailableAccounts();
    }

    if (availableAccounts.length === 0) {
      const failedAccounts = this.authCache.filter(a => a.failed);
      const errorDetails = failedAccounts.map(a => `${maskEmail(a.email)}: ${a.error}`).join('; ');
      logger.warn('所有账号都已失效，请检查账号配置');
      return { 
        authData: null, 
        error: `所有 DeepSeek 账号都已失效 (${errorDetails})` 
      };
    }
    
    const account = availableAccounts[Math.floor(Math.random() * availableAccounts.length)];
    logger.info(`选择账号尝试登录: ${maskEmail(account.email)}`);
    return await this.loginAndCache(account);
  }
  
  async loginAndCache(account) {
    const key = account.email;

    if (this.loginLocks.has(key)) {
      logger.info(`账号 ${maskEmail(key)} 登录进行中，复用进行中的登录请求`);
      return await this.loginLocks.get(key);
    }

    const loginPromise = this._executeLogin(account);
    this.loginLocks.set(key, loginPromise);

    try {
      return await loginPromise;
    } finally {
      this.loginLocks.delete(key);
    }
  }

  async _executeLogin(account) {
    // Token 注入账号：不走密码登录，直接按注入的 token 校验并返回
    if (account.isTokenAccount) {
      if (!account.token) {
        logger.warn(`Token 账号 ${maskEmail(account.email)} 缺少 token`);
        return { authData: null, error: `Token 账号 ${account.email} 缺少 token` };
      }
      return await this._processTokenAccount(account);
    }

    logger.info(`使用账号: ${maskEmail(account.email)}`);

    const result = await this.login(account.email, account.password);
    
    if (result.success) {
      const authData = {
        email: account.email,
        authorization: result.authorization,
        device_id: result.device_id,
        timestamp: Date.now(),
        failed: false,
        error: null,
        failure_type: null,
        isBanned: false,
        mute_until: null
      };
      await this.updateAuthCache(authData);
      logger.info(`账号 ${maskEmail(account.email)} 登录成功!`);
      return { authData, error: null };
    } else {
      const authData = {
        email: account.email,
        authorization: result.authorization || null,
        device_id: result.device_id || null,
        timestamp: Date.now(),
        failed: true,
        error: result.error,
        failure_type: result.isBanned ? 'banned' : 'login_failed',
        isBanned: result.isBanned || false,
        mute_until: result.mute_until || null
      };
      await this.updateAuthCache(authData);
      logger.warn(`账号 ${maskEmail(account.email)} 登录失败: ${result.error}`);
      
      const otherAvailable = this.getAvailableAccounts();
      if (otherAvailable.length > 0) {
        logger.info(`尝试使用其他账号...`);
        return this.ensureAuth();
      }
      
      return { 
        authData: null, 
        error: `账号 ${account.email} 登录失败: ${result.error}` 
      };
    }
  }

  // 处理 Token 注入账号：有 token 即为已登录，仅校验封禁/失效状态并写回缓存。
  // 失效（HTTP 401/403 或业务 code!=0，如 40003 invalid token）标记 failure_type=token_invalid，
  // 封禁标记 isBanned，均会从可用队列剔除；下次调用该账号时会重新校验。
  async _processTokenAccount(account) {
    const token = account.token;
    const email = account.email;

    let muted = false;
    let muteUntil = null;
    let invalid = false;
    let errMsg = null;

    try {
      const response = await fetch(CONFIG.deepseek.userCurrentUrl, {
        headers: getDeepSeekHeaders(token)
      });
      const text = await response.text();
      let data = null;
      try { data = JSON.parse(text); } catch (e) { /* ignore */ }
      const bodyCode = data && typeof data.code !== 'undefined' ? data.code : null;

      if (!response.ok) {
        invalid = response.status === 401 || response.status === 403;
        errMsg = `HTTP ${response.status}`;
      } else if (bodyCode !== null && bodyCode !== 0) {
        // 业务层错误：token 无效/过期（如 40003 invalid token）
        invalid = true;
        errMsg = (data && data.msg) || `业务错误 code=${bodyCode}`;
      } else {
        const biz = data?.data?.biz_data;
        const chat = biz?.chat || {};
        muted = chat.is_muted === 1;
        muteUntil = chat.mute_until ? Number(chat.mute_until) || null : null;
      }
    } catch (error) {
      errMsg = error.message; // 网络类错误：不误判为失效
    }

    if (muted) {
      const authData = {
        email,
        authorization: token,
        device_id: null,
        timestamp: Date.now(),
        failed: true,
        error: '账号已被封禁',
        failure_type: 'banned',
        isBanned: true,
        mute_until: muteUntil,
        isTokenAccount: true
      };
      await this.updateAuthCache(authData);
      logger.warn(`Token 账号 ${maskEmail(email)} 已被封禁 (mute_until: ${muteUntil || '-'})`);
      return { authData, error: '账号已被封禁' };
    }

    if (invalid || errMsg) {
      const authData = {
        email,
        authorization: token,
        device_id: null,
        timestamp: Date.now(),
        failed: invalid, // 只有明确失效才判失败；网络类错误不误判
        error: invalid ? (errMsg || 'Token 已失效或无权访问') : errMsg,
        failure_type: invalid ? 'token_invalid' : 'validation_error',
        isBanned: false,
        mute_until: null,
        isTokenAccount: true
      };
      await this.updateAuthCache(authData);
      if (invalid) {
        logger.warn(`Token 账号 ${maskEmail(email)} 校验失败: ${errMsg || 'Token 已失效或无权访问'}`);
      } else {
        logger.warn(`Token 账号 ${maskEmail(email)} 校验异常: ${errMsg}`);
      }
      return { authData, error: authData.error };
    }

    const authData = {
      email,
      authorization: token,
      device_id: null,
      timestamp: Date.now(),
      failed: false,
      error: null,
      failure_type: null,
      isBanned: false,
      mute_until: null,
      isTokenAccount: true
    };
    await this.updateAuthCache(authData);
    logger.info(`Token 账号 ${maskEmail(email)} ✓ (已注入，无需密码登录)`);
    return { authData, error: null };
  }
  
  async createChatSession(authorization, email) {
    try {
      logger.debug(`创建会话请求... (账号: ${maskEmail(email)})`);
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), CONFIG.chat.sessionCreateTimeout);
      
      const response = await fetch(CONFIG.deepseek.sessionCreateUrl, {
        method: 'POST',
        headers: getDeepSeekHeaders(authorization),
        body: JSON.stringify({ agent: 'chat' }),
        signal: controller.signal
      });
      
      clearTimeout(timeoutId);
      
      const data = await response.json();
      logger.debug('创建会话响应:', JSON.stringify(data, null, 2));
      
      let sessionId = null;
      if (data?.code === 0) {
        sessionId = data?.data?.biz_data?.chat_session?.id;
        if (!sessionId) {
          sessionId = data?.data?.biz_data?.id;
        }
      }
      
      if (sessionId) {
        logger.info(`会话创建成功: ${sessionId} (账号: ${maskEmail(email)})`);
        return sessionId;
      }
      logger.warn(`会话创建失败: 响应格式不正确 (账号: ${maskEmail(email)})`);
      return null;
    } catch (error) {
      logger.error(`创建会话失败 (账号: ${maskEmail(email)}):`, error.message);
      return null;
    }
  }
  
  hasDueBannedAccounts() {
    const now = Date.now();
    return this.authCache.some(a => {
      if (!a.isBanned) {
        return false;
      }
      const nextRetryMs = Number(a.next_unban_retry_at) || 0;
      if (now < nextRetryMs) {
        return false;
      }
      const muteUntilMs = a.mute_until ? Number(a.mute_until) * 1000 : NaN;
      if (!isNaN(muteUntilMs) && muteUntilMs > 0 && now < muteUntilMs) {
        return false;
      }
      return true;
    });
  }

  // 轻量状态刷新：Vercel 冷启动跳过 initialize()，导致封禁/失效账号的标记从未写回缓存，
  // /health 误报。此方法只用缓存中的 token 查询 /users/current 封禁状态并写回缓存，
  // 不做密码登录，保持 Vercel"延迟登录"设计。并行查询以控制冷启动耗时。
  async refreshAccountStatuses() {
    const tasks = this.accounts.map(async acc => {
      try {
        const cached = this.getAuthByEmail(acc.email);
        if (!cached?.authorization) return; // 无缓存凭据：Vercel 下由首次请求按需处理

        // Token 注入账号复用完整校验（含失效标记），密码账号只复查封禁状态
        if (acc.isTokenAccount) {
          await this._processTokenAccount(acc);
          return;
        }

        const bannedCheck = await this.checkAccountBanned(cached.authorization, acc.email);
        if (bannedCheck.banned) {
          await this.updateAuthCache({
            ...cached,
            failed: true,
            error: '账号已被封禁',
            failure_type: 'banned',
            isBanned: true,
            mute_until: bannedCheck.muteUntil || null,
            timestamp: Date.now()
          });
          logger.warn(`账号 ${maskEmail(acc.email)} 已被标记为封禁 (mute_until: ${bannedCheck.muteUntil || '-'})`);
        } else if (bannedCheck.error && /^HTTP 40[13]$/.test(bannedCheck.error)) {
          // 缓存身份已失效（401/403），避免继续使用
          await this.updateAuthCache({
            ...cached,
            failed: true,
            error: '缓存身份已失效或无权访问',
            failure_type: 'token_invalid',
            isBanned: false,
            timestamp: Date.now()
          });
          logger.warn(`账号 ${maskEmail(acc.email)} 缓存身份已失效`);
        }
      } catch (error) {
        logger.warn(`刷新账号 ${maskEmail(acc.email)} 状态失败: ${error.message}`);
      }
    });
    await Promise.all(tasks);
  }

  async maybeAutoRecoverBanned() {
    const hasBanned = this.authCache.some(a => a.isBanned);
    if (!hasBanned) {
      return;
    }

    const now = Date.now();
    if (now - this.lastAutoUnbanCheckAt < CONFIG.unbanCheck.autoRetryMs) {
      logger.debug('距离上次自动解封检查不足防抖间隔，跳过');
      return;
    }
    this.lastAutoUnbanCheckAt = now;

    logger.info('存在待复查的封禁账号，触发解封检查...');
    await this.checkUnbanAccounts();
  }

  async checkUnbanAccounts() {
    logger.info('开始检查账号状态...');

    for (const acc of this.accounts) {
      try {
        const cached = this.getAuthByEmail(acc.email);

        if (cached?.isBanned) {
          const now = Date.now();
          let canTryNow = false;

          // next_unban_retry_at 作为统一的重试闸门（被动触发模式下防止频繁尝试登录）
          const nextRetryMs = Number(cached.next_unban_retry_at) || 0;
          if (now < nextRetryMs) {
            const remainingMin = Math.ceil((nextRetryMs - now) / 1000 / 60);
            logger.debug(`账号 ${maskEmail(acc.email)} ${remainingMin} 分钟后重试`);
            continue;
          }

          const muteUntilMs = cached.mute_until ? Number(cached.mute_until) * 1000 : NaN;
          if (!isNaN(muteUntilMs) && muteUntilMs > 0) {
            if (now >= muteUntilMs) {
              canTryNow = true;
            } else {
              const remaining = Math.ceil((muteUntilMs - now) / 1000 / 60 / 60);
              logger.info(`账号 ${maskEmail(acc.email)} 还需 ${remaining} 小时解封`);
            }
          } else {
            // 无有效解封时间：不再视为永久封禁，按退避时间周期性重试
            canTryNow = true;
          }

          if (!canTryNow) continue;

          logger.info(`账号 ${maskEmail(acc.email)} 可能已解封，开始验证...`);

          let verified = false;
          let stillBanned = false;
          let newMuteUntil = null;
          let checkError = null;
          let refreshedAuth = null;

          if (cached.authorization) {
            // 用缓存令牌直接查询封禁状态即可，无需重新登录
            const bannedCheck = await this.checkAccountBanned(cached.authorization, acc.email);
            if (bannedCheck.error) {
              checkError = bannedCheck.error;
            } else if (bannedCheck.banned) {
              stillBanned = true;
              newMuteUntil = bannedCheck.muteUntil || null;
            } else {
              verified = true;
            }
          } else {
            // 无缓存令牌，只能重新登录验证
            const result = await this.login(acc.email, acc.password);
            if (result.success) {
              verified = true;
              refreshedAuth = { authorization: result.authorization, device_id: result.device_id };
            } else if (result.isBanned) {
              // 登录接口返回了最新封禁状态（含新的 mute_until）
              stillBanned = true;
              newMuteUntil = result.mute_until || null;
              refreshedAuth = { authorization: result.authorization || cached.authorization, device_id: result.device_id || cached.device_id };
            } else {
              checkError = result.error;
            }
          }

          if (verified) {
            const authData = {
              ...cached,
              ...(refreshedAuth || {}),
              timestamp: Date.now(),
              failed: false,
              error: null,
              failure_type: null,
              isBanned: false,
              mute_until: null,
              next_unban_retry_at: null
            };
            await this.updateAuthCache(authData);
            logger.info(`账号 ${maskEmail(acc.email)} 已确认解封，恢复可用！`);
          } else if (stillBanned) {
            // 写回最新封禁状态；若无 mute_until，设置重试时间避免每轮都验证
            const authData = {
              ...cached,
              ...(refreshedAuth || {}),
              timestamp: Date.now(),
              failed: true,
              error: '账号已被封禁',
              failure_type: 'banned',
              isBanned: true,
              mute_until: newMuteUntil,
              next_unban_retry_at: newMuteUntil ? null : Date.now() + CONFIG.unbanCheck.noMuteRetryMs
            };
            await this.updateAuthCache(authData);
            logger.warn(`账号 ${maskEmail(acc.email)} 仍处于封禁状态 (mute_until: ${newMuteUntil})`);
          } else {
            // 验证本身失败（网络错误/令牌失效等）：保持原状并安排下次重试
            const retryDelay = (!isNaN(muteUntilMs) && muteUntilMs > 0)
              ? CONFIG.unbanCheck.intervalMs
              : CONFIG.unbanCheck.noMuteRetryMs;
            const authData = {
              ...cached,
              timestamp: Date.now(),
              error: checkError,
              next_unban_retry_at: Date.now() + retryDelay
            };
            await this.updateAuthCache(authData);
            logger.warn(`账号 ${maskEmail(acc.email)} 解封验证失败 (${checkError})，已安排稍后重试`);
          }
        } else if (cached?.failed && cached?.error === 'TOO_MANY_REQUESTS') {
          logger.info(`账号 ${maskEmail(acc.email)} 之前请求过多，尝试重新登录...`);

          const result = await this.login(acc.email, acc.password);

          if (result.success) {
            const authData = {
              email: acc.email,
              authorization: result.authorization,
              device_id: result.device_id,
              timestamp: Date.now(),
              failed: false,
              error: null,
              failure_type: null,
              isBanned: false,
              mute_until: null,
              next_unban_retry_at: null
            };
            await this.updateAuthCache(authData);
            logger.info(`账号 ${maskEmail(acc.email)} 已成功重新登录！`);
          } else {
            logger.warn(`账号 ${maskEmail(acc.email)} 尝试重新登录失败: ${result.error}`);
            const authData = {
              ...cached,
              timestamp: Date.now(),
              error: result.error,
              failure_type: result.isBanned ? 'banned' : 'login_failed',
              isBanned: result.isBanned || false,
              mute_until: result.mute_until || null
            };
            await this.updateAuthCache(authData);
          }
        } else if (cached?.authorization && !cached?.failed) {
          logger.debug(`检查正常账号 ${maskEmail(acc.email)} 状态...`);
          const bannedCheck = await this.checkAccountBanned(cached.authorization, acc.email);
          if (bannedCheck.banned) {
            const authData = {
              ...cached,
              timestamp: Date.now(),
              failed: true,
              error: '账号已被封禁',
              failure_type: 'banned',
              isBanned: true,
              mute_until: bannedCheck.muteUntil
            };
            await this.updateAuthCache(authData);
            logger.warn(`检测到账号 ${maskEmail(acc.email)} 新被封禁！`);
          }
        }
      } catch (accError) {
        logger.error(`检查账号 ${maskEmail(acc.email)} 时出错:`, accError.message);
      }
    }

    logger.info('账号检查完成');
  }
  
  async cleanupStaleCache() {
    const configuredEmails = new Set(this.accounts.map(a => a.email));
    const originalCacheSize = this.authCache.length;
    this.authCache = this.authCache.filter(cached => {
      if (configuredEmails.has(cached.email)) {
        return true;
      }
      logger.info(`删除不存在的账号缓存: ${maskEmail(cached.email)}`);
      return false;
    });
    
    if (this.authCache.length < originalCacheSize) {
      await this.saveAuthCache();
      logger.info(`清理了 ${originalCacheSize - this.authCache.length} 个不存在的账号缓存`);
    }
  }
  
  async initialize() {
    await this.loadAccounts();
    await this.loadAuthCache();
    await this.cleanupStaleCache();
    
    if (this.accounts.length === 0) {
      logger.warn('未配置账号，请设置环境变量 DEEPSEEK_ACCOUNTS');
      logger.warn('服务将启动，但请求会返回认证错误');
      return { success: false, availableCount: 0 };
    }
    
    logger.info(`配置了 ${this.accounts.length} 个账号，正在检查缓存...`);

    for (const acc of this.accounts) {
      const cached = this.getAuthByEmail(acc.email);

      // Token 注入账号：有 token 即视为已登录，仅校验状态；失效/封禁会被标记并从可用队列剔除
      if (acc.isTokenAccount) {
        await this._processTokenAccount(acc);
        continue;
      }

      if (!cached?.authorization || cached?.failed) {
        logger.info(`验证账号: ${maskEmail(acc.email)}`);
        const result = await this.login(acc.email, acc.password);
        
        if (result.success) {
          const authData = {
            email: acc.email,
            authorization: result.authorization,
            device_id: result.device_id,
            timestamp: Date.now(),
            failed: false,
            error: null,
            failure_type: null,
            isBanned: false,
            mute_until: null
          };
          await this.updateAuthCache(authData);
          logger.info(`账号 ${maskEmail(acc.email)} 验证成功!`);
        } else {
          const authData = {
            email: acc.email,
            authorization: result.authorization || null,
            device_id: result.device_id || null,
            timestamp: Date.now(),
            failed: true,
            error: result.error,
            failure_type: result.isBanned ? 'banned' : 'login_failed',
            isBanned: result.isBanned || false,
            mute_until: result.mute_until || null
          };
          await this.updateAuthCache(authData);
          logger.warn(`账号 ${maskEmail(acc.email)} 验证失败: ${result.error}`);
        }
      } else if (cached?.authorization && !cached?.isBanned) {
        logger.info(`账号 ${maskEmail(acc.email)} 使用缓存，无需重新验证`);
      } else if (cached?.authorization && cached?.isBanned) {
        logger.info(`检查封禁账号 ${maskEmail(acc.email)} 是否已解封...`);
        const bannedCheck = await this.checkAccountBanned(cached.authorization, acc.email);
        if (bannedCheck.banned === false && !bannedCheck.error) {
          const authData = {
            email: acc.email,
            authorization: cached.authorization,
            device_id: cached.device_id,
            timestamp: Date.now(),
            failed: false,
            error: null,
            failure_type: null,
            isBanned: false,
            mute_until: null,
            next_unban_retry_at: null
          };
          await this.updateAuthCache(authData);
          logger.info(`账号 ${maskEmail(acc.email)} 已解封，标记为正常`);
        } else if (bannedCheck.banned) {
          logger.warn(`账号 ${maskEmail(acc.email)} 仍然被封禁`);
        } else {
          logger.warn(`检查账号 ${maskEmail(acc.email)} 解封状态失败 (${bannedCheck.error})，保持封禁标记`);
        }
      }
    }

    logger.info('账号状态:');
    let successCount = 0;
    this.accounts.forEach((a, i) => {
      const cached = this.getAuthByEmail(a.email);
      if (cached?.failed) {
        logger.info(`  ${i + 1}. ${maskEmail(a.email)} - ❌ 失败: ${cached.error}`);
      } else if (cached?.authorization) {
        logger.info(`  ${i + 1}. ${maskEmail(a.email)} - ✓ 正常`);
        successCount++;
      } else {
        logger.info(`  ${i + 1}. ${maskEmail(a.email)} - ? 未验证`);
      }
    });

    if (successCount === 0) {
      logger.warn('所有账号认证失败，请求时将尝试重新认证');
    } else {
      logger.info(`共 ${successCount}/${this.accounts.length} 个账号可用`);
    }
    
    return { success: true, availableCount: successCount };
  }
}

function maskEmail(email) {
  if (!email || typeof email !== 'string') {
    return email;
  }
  
  const atIndex = email.indexOf('@');
  if (atIndex === -1) {
    return email;
  }
  
  let localPart = email.substring(0, atIndex);
  const domainPart = email.substring(atIndex + 1);
  
  let maskedLocal;
  if (localPart.length <= 2) {
    maskedLocal = localPart.charAt(0) + '***';
  } else {
    maskedLocal = localPart.substring(0, 2) + '***';
  }
  
  let maskedDomain;
  const dotIndex = domainPart.indexOf('.');
  if (dotIndex === -1) {
    maskedDomain = domainPart.charAt(0) + '***';
  } else {
    const domainName = domainPart.substring(0, dotIndex);
    const tld = domainPart.substring(dotIndex);
    
    if (domainName.length <= 2) {
      maskedDomain = domainName.charAt(0) + '***' + tld;
    } else {
      maskedDomain = domainName.substring(0, 2) + '***' + tld;
    }
  }
  
  return maskedLocal + '@' + maskedDomain;
}

const authService = new AuthService();

module.exports = {
  AuthService,
  authService,
  maskEmail
};
