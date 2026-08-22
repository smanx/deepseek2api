'use strict';

const crypto = require('crypto');
const { logger } = require('../utils/logger');
const { CONFIG, getDeepSeekHeaders } = require('../config');
const cacheStore = require('./cache-store');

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

    logger.info(`加载了 ${this.accounts.length} 个账号`);
    return this.accounts.length > 0;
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
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let result = '';
    for (let i = 0; i < 32; i++) {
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
      const deviceId = this.generateDeviceId();

      logger.info(`正在登录 ${maskEmail(email)}...`);

      const response = await fetch(CONFIG.deepseek.loginUrl, {
        method: 'POST',
        headers: getDeepSeekHeaders(),
        body: JSON.stringify({
          email: email,
          mobile: '',
          password: password,
          area_code: '',
          device_id: deviceId,
          os: 'android'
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
