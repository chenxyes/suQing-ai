import { DEFAULT_BASE_URL } from './ilink.mjs';

function shortBot(botId) { return botId.slice(0, 12); }

function sleep(ms, signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

export function createBotPool({
  getUpdates, notifyStart, getPollBuf, upsertPollBuf, deactivateBindingIfNoCompanion,
  handleMessage, log, retryMs = 5000, heartbeatMs = 300_000, pollIdleMs = 200,
}) {
  const pool = new Map();
  let shuttingDown = false;

  function ctxKey(botId) { return String(botId || '').trim(); }

  function registerBotAccount(account) {
    const botId = ctxKey(account.botId);
    if (!botId) {
      log('warn', '[Pool] registerBotAccount missing botId, skip');
      return false;
    }
    if (shuttingDown) return false;
    const ctx = {
      token: account.token,
      botId,
      baseUrl: (account.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, ''),
      userId: account.userId || null,
      accountId: account.accountId || null,
    };
    const existing = pool.get(botId);
    if (existing?.running) {
      const prev = existing.ctx;
      if (String(prev.token || '') === String(ctx.token || '') && prev.baseUrl === ctx.baseUrl
          && prev.userId === ctx.userId && prev.accountId === ctx.accountId) {
        log('info', '[Pool] bot=' + shortBot(botId) + ' already running, skip register');
        return false;
      }
      existing.running = false;
      existing.controller.abort();
    }
    const entry = { ctx, running: false, expired: false, lastHeartbeat: 0, controller: new AbortController() };
    pool.set(botId, entry);
    log('info', `[Pool] bot=${shortBot(botId)} ${existing ? 're-registered' : 'added'}`);
    runLoop(botId, entry).catch(err => log('error', `[Pool] runLoop crash bot=${shortBot(botId)}: ${err.message}`));
    return true;
  }

  function unregisterBotAccount(botId) {
    const key = ctxKey(botId);
    const entry = pool.get(key);
    if (!entry) return false;
    entry.running = false;
    entry.expired = true;
    entry.controller.abort();
    pool.delete(key);
    log('info', `[Pool] bot=${shortBot(key)} removed`);
    return true;
  }

  function listBotPool() {
    const out = [];
    for (const [botId, entry] of pool.entries()) {
      out.push({
        botId,
        running: entry.running,
        expired: entry.expired,
        lastHeartbeat: entry.lastHeartbeat || null,
        userId: entry.ctx.userId,
        accountId: entry.ctx.accountId,
      });
    }
    return out;
  }

  async function runLoop(botId, entry) {
    const { signal } = entry.controller;
    const isActive = () => entry.running && !shuttingDown && pool.get(botId) === entry && !signal.aborted;
    entry.running = true;
    log('info', `[Pool] runLoop start bot=${shortBot(botId)}`);

    try {
      // 启动时 notifyStart 一次
      const ok = await notifyStart(entry.ctx);
      if (!ok) {
        log('warn', `[Pool] notifyStart failed bot=${shortBot(botId)}, will retry on next getUpdates`);
      }
      entry.lastHeartbeat = Date.now();

      let errorCount = 0;
      while (isActive()) {
        try {
          // 周期性心跳
          if (Date.now() - entry.lastHeartbeat > heartbeatMs) {
            await notifyStart(entry.ctx, { logSuccessLevel: 'debug' });
            if (!isActive()) break;
            entry.lastHeartbeat = Date.now();
          }

          const buf = getPollBuf(botId) ?? '';
          const res = await getUpdates(entry.ctx, buf, signal);
          if (res?.aborted || !isActive()) break;
          const { msgs, nextBuf, ok: updatesOk, error, sessionExpired } = res;

          if (error || sessionExpired) {
            if (sessionExpired) {
              let deactivated = false;
              try { deactivated = deactivateBindingIfNoCompanion(botId); }
              catch (e) { log('warn', `[Pool] bot=${shortBot(botId)} 停用空绑定失败: ${e.message}`); }
              if (deactivated) {
                log('info', `[Pool] bot=${shortBot(botId)} 会话过期且解析不出角色 → 已停用该死绑定（不再空轮询）`);
              } else {
                log('error', `[Pool] bot=${shortBot(botId)} session expired (errcode -14), stopping this loop. Re-bind via web QR.`);
              }
              entry.expired = true;
              entry.running = false;
              break;
            }
            errorCount++;
            log('warn', `[Pool] bot=${shortBot(botId)} getUpdates failed #${errorCount}, retry in ${retryMs}ms`);
            await sleep(retryMs, signal);
            continue;
          }
          errorCount = 0;

          if (!isActive()) break;
          if (updatesOk && nextBuf !== undefined) {
            try { upsertPollBuf(botId, nextBuf); }
            catch (err) { log('error', `[Pool] bot=${shortBot(botId)} 保存 poll_state 失败: ${err.message}`); }
          }

          for (const msg of msgs) {
            if (!isActive()) break;
            await handleMessage(msg, entry.ctx).catch(err =>
              log('error', `[Pool] bot=${shortBot(botId)} handleMessage 异常: ${err.message}`)
            );
          }

          await sleep(pollIdleMs, signal);

        } catch (err) {
          if (!isActive()) break;
          errorCount++;
          log('error', `[Pool] bot=${shortBot(botId)} 未捕获异常 #${errorCount}: ${err.message}`);
          await sleep(retryMs, signal);
        }
      }
    } finally {
      entry.running = false;
    }
    log('info', `[Pool] runLoop end bot=${shortBot(botId)}`);
  }

  function shutdownAll() {
    shuttingDown = true;
    for (const entry of pool.values()) {
      entry.running = false;
      entry.controller.abort();
    }
  }

  return { registerBotAccount, unregisterBotAccount, listBotPool, shutdownAll,
    getEntryForTest: botId => pool.get(ctxKey(botId)) };
}
