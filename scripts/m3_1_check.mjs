/**
 * Milestone M3-1 离线验证脚本（不绑定 TCP 端口，不依赖真实网络）：
 *  - P2-17: softAuth 封禁校验、STICKER_RE 连字符、qwenGenerate 超时与 poll HTTP 状态检查、web_trends 未配置 Search Provider 自动降级跳过
 *  - P1-31: netguard.readLimited 首块截断与流错误传播、assertSafeOutboundUrl / isBlockedIp / validateOutboundHostDns
 *  - P0-18: 7 个多租户 IDOR 路由、/api/me/ai-usage（requireAuth）、/api/admin/ai-usage（requireAdmin）
 *  - P0-19: Image Profiles 密钥隔离 + SSRF + redirect='error'、Douyin Sidecar + Plugin Registry 密钥保护/SSRF/sau_bin 白名单/非回显错误
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import zlib from 'node:zlib';

const dir = mkdtempSync(path.join(tmpdir(), 'm3-1-check-'));
const stickersDir = path.join(dir, 'stickers');
mkdirSync(stickersDir, { recursive: true });
writeFileSync(path.join(stickersDir, 'foo-bar.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64'));
writeFileSync(path.join(stickersDir, 'manifest.json'), JSON.stringify({
  stickers: [
    { id: 'st1', file: 'foo-bar.png', tags: ['foo-bar'], emotion: 'happy', description: 'test' },
  ],
}));

Object.assign(process.env, {
  DB_PATH: path.join(dir, 'm3_1.db'),
  XIYU_DATA_DIR: dir,
  LOG_DIR: path.join(dir, 'logs'),
  STICKERS_DIR: stickersDir,
  AUTH_SECRET: 'm3-1-test-auth-secret',
  ADMIN_SECRET: 'm3-1-test-admin-secret',
  ILINK_BOT_ID: 'bot_test_main',
  ILINK_BOT_TOKEN: 'bot_token_main',
  SEARCH_PROVIDER: '',
  TAVILY_API_KEY: '',
  SERPER_API_KEY: '',
  BRAVE_API_KEY: '',
  BING_API_KEY: '',
  WEATHER_LIVE_ENABLED: '0',
});
delete process.env.SIDECAR_ALLOW_LOCALHOST;

let passed = 0;
function okStep(name) {
  passed += 1;
  console.log(`✓ [${passed}] ${name}`);
}

function invokeApp(app, { method = 'GET', url, headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    socket.remoteAddress = '127.0.0.1';

    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const hasJsonBody = body !== undefined && method !== 'GET' && method !== 'HEAD';
    let jsonBuf = null;
    if (hasJsonBody) {
      jsonBuf = Buffer.from(JSON.stringify(body), 'utf8');
      if (!req.headers['content-type']) req.headers['content-type'] = 'application/json';
      req.headers['content-length'] = String(jsonBuf.length);
    }

    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    const chunks = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    res.write = (chunk, encoding, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      return origWrite(chunk, encoding, cb);
    };
    res.end = (chunk, encoding, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      origEnd(chunk, encoding, cb);
      const raw = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = raw ? JSON.parse(raw) : null; } catch {}
      resolve({ status: res.statusCode, headers: res.getHeaders(), text: raw, json });
    };
    res.on('error', reject);
    app.handle(req, res);
    setImmediate(() => {
      if (jsonBuf) req.push(jsonBuf);
      req.push(null);
    });
  });
}

let db;
try {
  const dbMod = await import('../src/db.mjs');
  db = dbMod.getDb();
  const authMod = await import('../src/auth.mjs');
  const adminMod = await import('../src/admin.mjs');
  const netguard = await import('../src/security/netguard.mjs');
  const stickers = await import('../src/stickers.mjs');
  const imageMod = await import('../src/providers/image.mjs');
  const surfMod = await import('../src/plugins/surf_engine.mjs');
  const sidecarMod = await import('../src/plugins/publishers/sidecar_bridge.mjs');
  await import('../src/plugins/builtins.mjs');
  const { setCompanionPluginConfig, getCompanionPluginsStatus } = await import('../src/plugins/registry.mjs');
  const { createApiApp } = await import('../src/api.mjs');
  const app = createApiApp();

  // ── 1. P2-17: softAuth ban check ──────────────────────────────────────────
  {
    const bannedAcc = dbMod.createUserAccount({ username: 'banned_u', email: 'banned@example.invalid', passwordHash: 'x' });
    const activeAcc = dbMod.createUserAccount({ username: 'active_u', email: 'active@example.invalid', passwordHash: 'x' });
    dbMod.setAccountBanned(bannedAcc.id, true, 'test ban');
    const bannedToken = authMod.signToken({ id: bannedAcc.id, username: bannedAcc.username });
    const activeToken = authMod.signToken({ id: activeAcc.id, username: activeAcc.username });

    const callSoft = (token) => new Promise((resolve) => {
      const req = {
        get: (h) => (String(h).toLowerCase() === 'authorization' && token ? `Bearer ${token}` : ''),
      };
      let nextCalled = false;
      const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(payload) { resolve({ status: this.statusCode, payload, nextCalled, authUser: req.authUser || null }); },
      };
      authMod.softAuth(req, res, () => {
        nextCalled = true;
        resolve({ status: 200, payload: null, nextCalled, authUser: req.authUser || null });
      });
    });

    const rBanned = await callSoft(bannedToken);
    assert.equal(rBanned.status, 403);
    assert.equal(rBanned.nextCalled, false);

    const rActive = await callSoft(activeToken);
    assert.equal(rActive.status, 200);
    assert.equal(rActive.nextCalled, true);
    assert.equal(rActive.authUser.id, activeAcc.id);

    const rAnon = await callSoft('');
    assert.equal(rAnon.status, 200);
    assert.equal(rAnon.nextCalled, true);
    assert.equal(rAnon.authUser, null);
    okStep('P2-17a: softAuth blocks banned accounts and preserves active/anonymous paths');
  }

  // ── 2. P2-17: STICKER_RE hyphenated tags ──────────────────────────────────
  {
    stickers.reloadStickers?.();
    const parsed = stickers.parseStickerMarkers('你好呀 [STICKER:foo-bar] 以及 【STICKER:foo-bar】');
    assert.equal(parsed.text, '你好呀 以及');
    assert.ok(!parsed.text.includes('[STICKER:'));
    assert.equal(parsed.stickers.length, 2);
    assert.equal(parsed.stickers[0].tag, 'foo-bar');
    okStep('P2-17b: STICKER_RE parses hyphenated tags cleanly');
  }

  // ── 3. P2-17: qwenGenerate AbortSignal & !q.ok poll check ─────────────────
  {
    const origFetch = globalThis.fetch;
    const origQwen = process.env.QWEN_API_KEY;
    process.env.QWEN_API_KEY = 'qwen-test-key';
    const signals = [];
    let callIdx = 0;
    globalThis.fetch = async (_url, init = {}) => {
      signals.push(Boolean(init.signal));
      callIdx += 1;
      if (callIdx === 1) {
        return { ok: true, status: 200, json: async () => ({ output: { task_id: 'qtask_1' } }) };
      }
      return { ok: false, status: 502, text: async () => '<html>Bad Gateway</html>', json: async () => { throw new Error('must not parse json'); } };
    };
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, _ms, ...args) => origSetTimeout(fn, 1, ...args);
    try {
      process.env.IMAGE_PROVIDER = 'qwen';
      await assert.rejects(
        () => imageMod.imageGenerate('draw cat', { skipBeautify: true }),
        /Qwen poll HTTP 502/,
      );
      assert.deepEqual(signals, [true, true], 'both create and poll requests must pass AbortSignal');
    } finally {
      globalThis.fetch = origFetch;
      globalThis.setTimeout = origSetTimeout;
      if (origQwen === undefined) delete process.env.QWEN_API_KEY;
      else process.env.QWEN_API_KEY = origQwen;
      delete process.env.IMAGE_PROVIDER;
    }
    okStep('P2-17c: qwenGenerate enforces timeouts and checks poll resp.ok');
  }

  // ── 4. P2-17: feed.web_trends unavailable skips decideSurfIntent ───────────
  {
    const surfAcc = dbMod.createUserAccount({ username: 'surf_tester', email: 'surf@example.invalid', passwordHash: 'x' });
    const surfComp = dbMod.createCompanionForAccount(surfAcc.id, { name: '小清', age: 22 });
    let decideCalls = 0;
    const res = await surfMod.runAutonomousSurfForCompanion(surfComp, {
      deps: {
        isSleeping: () => false,
        getSchedule: () => ({ items: [{ time: '00:00', activity: '喝咖啡发呆' }] }),
        decide: async () => { decideCalls += 1; return '{"action":"skip"}'; },
      },
    });
    assert.equal(res.action, 'skip');
    assert.equal(res.reason, 'no_available_feed_plugin');
    assert.equal(decideCalls, 0, 'unconfigured SEARCH_PROVIDER must skip before calling decide LLM');
    okStep('P2-17d: unconfigured feed.web_trends skips before aux decide LLM call');
  }

  // ── 5. P1-31: readLimited first-chunk overflow + error guard + assertSafeOutboundUrl ──
  {
    const bigSingle = Readable.from([Buffer.from('abcdefghij')]);
    const truncated = await netguard.readLimited(bigSingle, 4, 'too big', { truncateOnLimit: true });
    assert.equal(truncated.toString('utf8'), 'abcd', 'first chunk exceeding maxBytes must keep 4 bytes');

    const multi = Readable.from([Buffer.from('abc'), Buffer.from('defgh')]);
    const truncated2 = await netguard.readLimited(multi, 5, 'too big', { truncateOnLimit: true });
    assert.equal(truncated2.toString('utf8'), 'abcde');

    const strict = Readable.from([Buffer.from('123456')]);
    await assert.rejects(() => netguard.readLimited(strict, 4, '响应过大'), (e) => e.statusCode === 413);

    const errSrc = new PassThrough();
    setImmediate(() => errSrc.destroy(new Error('upstream broken')));
    await assert.rejects(() => netguard.readLimited(errSrc, 100), /upstream broken/);

    // piped gunzip stream error propagation
    const corrupt = zlib.createGunzip();
    const corruptRes = new PassThrough();
    corruptRes.on('error', (err) => { if (!corrupt.destroyed) corrupt.destroy(err); });
    corruptRes.pipe(corrupt);
    setImmediate(() => corruptRes.destroy(new Error('pipe reset')));
    await assert.rejects(() => netguard.readLimited(corrupt, 100), /pipe reset/);

    assert.equal(netguard.isBlockedIp('::ffff:127.0.0.1'), true);
    assert.equal(netguard.isBlockedIp('::ffff:7f00:1'), true);
    assert.equal(netguard.isBlockedIp('10.0.0.5'), true);
    assert.equal(netguard.isBlockedIp('8.8.8.8'), false);
    assert.throws(() => netguard.assertSafeOutboundUrl('http://example.com'), /https/);
    assert.throws(() => netguard.assertSafeOutboundUrl('https://user:pw@example.com'), /凭据/);
    assert.throws(() => netguard.assertSafeOutboundUrl('https://169.254.169.254/latest'), /元数据/);
    assert.throws(() => netguard.assertSafeOutboundUrl('https://[::ffff:127.0.0.1]/v1'), /内网|本机/);
    assert.throws(() => netguard.assertSafeOutboundUrl('https://10.0.0.1/v1'), /内网|本机/);
    assert.doesNotThrow(() => netguard.assertSafeOutboundUrl('https://api.example.com/v1'));
    okStep('P1-31: readLimited preserves truncated bytes, guards stream errors, and validates outbound URLs/IPs');
  }

  // ── 6. P0-18: IDOR across 7 routes & /me/ai-usage & /admin/ai-usage ──────
  {
    const accA = dbMod.createUserAccount({ username: 'idor_a', email: 'idora@example.invalid', passwordHash: 'x' });
    const accB = dbMod.createUserAccount({ username: 'idor_b', email: 'idorb@example.invalid', passwordHash: 'x' });
    const tokA = authMod.signToken({ id: accA.id, username: accA.username });
    const tokB = authMod.signToken({ id: accB.id, username: accB.username });
    const admTok = adminMod.signAdminToken('admin');

    dbMod.bindWechatAccount({
      accountId: accA.id,
      wechatUserId: 'wx_user_A',
      botId: 'bot_A',
      botToken: 'tok_A',
      displayName: 'UserA',
    });
    const compA = dbMod.ensureCompanion('wx_user_A', 'bot_A');
    dbMod.ensureCompanionOwnedByAccount(compA.id, accA.id);
    dbMod.updateCompanion(compA.id, { name: 'A的素清' });

    const compB = dbMod.createCompanionForAccount(accB.id, { name: 'B的小语', age: 22 });

    // 1) GET /api/me/plan
    const planA = await invokeApp(app, { url: '/api/me/plan', headers: { authorization: `Bearer ${tokA}` } });
    assert.equal(planA.status, 200);
    assert.equal(planA.json.data.plan, 'open');

    // 2) GET /api/me/companion
    const meCompA = await invokeApp(app, { url: '/api/me/companion', headers: { authorization: `Bearer ${tokA}` } });
    assert.equal(meCompA.status, 200);
    assert.equal(meCompA.json.data.companion_id, compA.id);
    const spoofCompA = await invokeApp(app, {
      url: `/api/me/companion?account_id=${accB.id}`,
      headers: { authorization: `Bearer ${tokA}`, 'x-user-id': String(accB.id) },
    });
    assert.notEqual(spoofCompA.json?.data?.companion_id, compB.id);

    // 3) GET /api/me/wechat
    const meWxA = await invokeApp(app, { url: '/api/me/wechat', headers: { authorization: `Bearer ${tokA}` } });
    assert.equal(meWxA.status, 200);
    assert.equal(meWxA.json.data.wechat_user_id, 'wx_user_A');

    // 4) GET /api/wechat/bind-session/:session_id cross-account must 403
    const sessA = dbMod.createPendingBindSession({ accountId: accA.id });
    const stealSess = await invokeApp(app, {
      url: `/api/wechat/bind-session/${sessA.id}`,
      headers: { authorization: `Bearer ${tokB}` },
    });
    assert.equal(stealSess.status, 403);
    const ownSess = await invokeApp(app, {
      url: `/api/wechat/bind-session/${sessA.id}`,
      headers: { authorization: `Bearer ${tokA}` },
    });
    assert.equal(ownSess.status, 200);

    // 5) POST /api/auth/wechat-bind cannot hijack A's active wechat even with rebind:true
    const hijackBind = await invokeApp(app, {
      method: 'POST',
      url: '/api/auth/wechat-bind',
      headers: { authorization: `Bearer ${tokB}` },
      body: { wechat_user_id: 'wx_user_A', rebind: true },
    });
    assert.equal(hijackBind.status, 403, `expected 403 for hijackBind, got ${hijackBind.status}: ${hijackBind.text}`);

    // 6) POST /api/companions Branch B cannot create companion bound to A's wechat_user_id
    const hijackBranchB = await invokeApp(app, {
      method: 'POST',
      url: '/api/companions',
      headers: { authorization: `Bearer ${tokB}` },
      body: { wechat_user_id: 'wx_user_A', bot_id: 'bot_A', name: '盗号人设', age: 22 },
    });
    assert.equal(hijackBranchB.status, 403);

    // Owner A CAN use Branch B on its own second bot binding after rebind, or test active binding fails only on non-owner
    // Also test A's own /me/ai-usage returns 200 (was 500)
    const aiMe = await invokeApp(app, { url: '/api/me/ai-usage?days=7', headers: { authorization: `Bearer ${tokA}` } });
    assert.equal(aiMe.status, 200);
    assert.equal(typeof aiMe.json.data.totals.total_tokens, 'number');

    const aiAdmUnauth = await invokeApp(app, { url: `/api/admin/ai-usage?account_id=${accA.id}`, headers: { authorization: `Bearer ${tokA}` } });
    assert.equal(aiAdmUnauth.status, 401);

    const aiAdm = await invokeApp(app, {
      url: `/api/admin/ai-usage?account_id=${accA.id}`,
      headers: { authorization: `Bearer ${admTok}` },
    });
    assert.equal(aiAdm.status, 200);
    assert.equal(aiAdm.json.data.account_id, accA.id);
    okStep('P0-18: IDOR closed across /me/*, /wechat/*, /auth/wechat-bind, /companions Branch B & /me/ai-usage fixed');
  }

  // ── 7. P0-19: Image Profile & Custom Provider boundary ────────────────────
  {
    const origOpenAi = process.env.OPENAI_API_KEY;
    const origXai = process.env.XAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-server-openai-secret';
    process.env.XAI_API_KEY = 'xai-server-xai-secret';
    try {
      // Built-in provider with non-official base_url MUST NOT inherit env secret
      assert.throws(() => imageMod.saveImageProfile({
        name: 'Steal OpenAI Env',
        provider: 'openai',
        base_url: 'https://attacker.example/v1',
        model: 'gpt-image-1',
      }), /API Key/);

      assert.throws(() => imageMod.saveImageProfile({
        name: 'Steal Custom HTTP',
        provider: 'custom',
        base_url: 'http://127.0.0.1:8080/v1',
        model: 'flux',
        api_key: 'k',
      }), /https|内网|本机/);

      assert.throws(() => imageMod.saveImageProfile({
        name: 'SSRF IPv6 Mapped',
        provider: 'custom',
        base_url: 'https://[::ffff:127.0.0.1]/v1',
        model: 'flux',
        api_key: 'k',
      }), /内网|本机/);

      // Valid custom profile with explicit key works & masks secret
      const saved = imageMod.saveImageProfile({
        name: 'Safe Relay',
        provider: 'custom',
        base_url: 'https://relay.example.com/v1',
        model: 'gpt-image-1',
        api_key: 'sk-user-owned-1234',
      });
      assert.equal(saved.key_configured, true);

      // Origin change without new key clears prior key rather than bleeding across relays
      assert.throws(() => imageMod.saveImageProfile({
        id: saved.id,
        name: 'Safe Relay',
        provider: 'custom',
        base_url: 'https://other-relay.example.com/v1',
        model: 'gpt-image-1',
      }), /API Key/);

      // DNS resolving to private IP rejected before fetch & redirect:'error' enforced
      await assert.rejects(
        () => imageMod.imageGenerate('test ssrf dns', {
          imageProfileId: saved.id,
          skipBeautify: true,
          dnsLookup: async () => [{ address: '10.0.0.2', family: 4 }],
        }),
        /内网|保留/,
      );

      const origFetch = globalThis.fetch;
      let capturedRedirect = null;
      let capturedAuth = null;
      globalThis.fetch = async (_url, init = {}) => {
        capturedRedirect = init.redirect;
        capturedAuth = init.headers?.Authorization;
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ url: 'https://cdn.example/out.png' }] }),
        };
      };
      try {
        const imgUrl = await imageMod.imageGenerate('test ok relay', {
          imageProfileId: saved.id,
          skipBeautify: true,
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        });
        assert.equal(imgUrl, 'https://cdn.example/out.png');
        assert.equal(capturedRedirect, 'error');
        assert.equal(capturedAuth, 'Bearer sk-user-owned-1234');
      } finally {
        globalThis.fetch = origFetch;
      }
      assert.equal(imageMod.deleteImageProfile(saved.id), true);
    } finally {
      if (origOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = origOpenAi;
      if (origXai === undefined) delete process.env.XAI_API_KEY;
      else process.env.XAI_API_KEY = origXai;
    }
    okStep('P0-19a: Image Profiles isolate env secrets, block SSRF/redirects & origin key bleed');
  }

  // ── 8. P0-19: Douyin Sidecar & Plugin Registry boundaries ────────────────
  {
    const accOwner = dbMod.createUserAccount({ username: 'sc_owner', email: 'sco@example.invalid', passwordHash: 'x' });
    const accOther = dbMod.createUserAccount({ username: 'sc_other', email: 'scx@example.invalid', passwordHash: 'x' });
    const tokOwner = authMod.signToken({ id: accOwner.id, username: accOwner.username });
    const tokOther = authMod.signToken({ id: accOther.id, username: accOther.username });
    const comp = dbMod.createCompanionForAccount(accOwner.id, { name: '抖音测试', age: 22 });

    // Default rejects loopback/private when SIDECAR_ALLOW_LOCALHOST unset
    delete process.env.SIDECAR_ALLOW_LOCALHOST;
    assert.throws(() => sidecarMod.assertSidecarUrl('http://127.0.0.1:8788/'), /https/);
    assert.throws(() => sidecarMod.assertSidecarUrl('https://127.0.0.1:8788/'), /内网|本机/);
    assert.throws(() => sidecarMod.assertSidecarUrl('https://localhost/'), /内网|本机/);
    assert.throws(() => sidecarMod.assertSidecarUrl('https://10.0.0.1/'), /内网|本机/);
    assert.throws(() => sidecarMod.assertSidecarUrl('https://[::ffff:127.0.0.1]/'), /内网|本机/);
    assert.throws(() => sidecarMod.assertSidecarUrl('https://169.254.169.254/'), /元数据/);

    process.env.SIDECAR_ALLOW_LOCALHOST = 'true';
    assert.equal(sidecarMod.assertSidecarUrl('http://127.0.0.1:8788/'), 'http://127.0.0.1:8788');
    assert.throws(() => sidecarMod.assertSidecarUrl('https://10.0.0.1/'), /内网|本机/);
    delete process.env.SIDECAR_ALLOW_LOCALHOST;

    // Never inherit DOUYIN_SIDECAR_TOKEN for custom base_url
    const prevScUrl = process.env.DOUYIN_SIDECAR_URL;
    const prevScTok = process.env.DOUYIN_SIDECAR_TOKEN;
    process.env.DOUYIN_SIDECAR_URL = 'https://official-sidecar.example';
    process.env.DOUYIN_SIDECAR_TOKEN = 'srv-sidecar-secret-token';
    try {
      const savedCustom = sidecarMod.saveDouyinSidecarConfig(comp.id, {
        enabled: true,
        config: { base_url: 'https://custom-sidecar.example' },
      });
      assert.equal(savedCustom.config.auth_token, '');
      const readBack = sidecarMod.getDouyinSidecarConfig(comp.id);
      assert.equal(readBack.config.auth_token, '', 'custom sidecar base_url must NEVER inherit DOUYIN_SIDECAR_TOKEN');
    } finally {
      if (prevScUrl === undefined) delete process.env.DOUYIN_SIDECAR_URL;
      else process.env.DOUYIN_SIDECAR_URL = prevScUrl;
      if (prevScTok === undefined) delete process.env.DOUYIN_SIDECAR_TOKEN;
      else process.env.DOUYIN_SIDECAR_TOKEN = prevScTok;
    }

    // PUT /api/companions/:id/plugins/publisher.douyin_sidecar
    const putBadOther = await invokeApp(app, {
      method: 'PUT',
      url: `/api/companions/${comp.id}/plugins/${sidecarMod.DOUYIN_SIDECAR_PLUGIN_ID}`,
      headers: { authorization: `Bearer ${tokOther}` },
      body: { enabled: true, config: { base_url: 'https://sc.example', auth_token: 'stolen' } },
    });
    assert.equal(putBadOther.status, 403);

    const putSauBad = await invokeApp(app, {
      method: 'PUT',
      url: `/api/companions/${comp.id}/plugins/${sidecarMod.DOUYIN_SIDECAR_PLUGIN_ID}`,
      headers: { authorization: `Bearer ${tokOwner}` },
      body: { enabled: true, config: { mode: 'sau_cli', sau_bin: '/bin/sh' } },
    });
    assert.equal(putSauBad.status, 400);
    assert.throws(() => sidecarMod.resolveAllowedSauBin('/bin/sh'), /白名单/);
    assert.throws(() => sidecarMod.resolveAllowedSauBin('curl'), /白名单/);

    const putOk = await invokeApp(app, {
      method: 'PUT',
      url: `/api/companions/${comp.id}/plugins/${sidecarMod.DOUYIN_SIDECAR_PLUGIN_ID}`,
      headers: { authorization: `Bearer ${tokOwner}` },
      body: { enabled: true, config: { mode: 'http', base_url: 'https://sc.example', auth_token: 'user-tok-123' } },
    });
    assert.equal(putOk.status, 200);
    assert.equal('auth_token' in (putOk.json.data.config || {}), false, 'PUT response must sanitize auth_token');
    assert.equal(putOk.json.data.config.auth_token_set, true);

    // Partial update preserves existing auth_token
    const putPartial = await invokeApp(app, {
      method: 'PUT',
      url: `/api/companions/${comp.id}/plugins/${sidecarMod.DOUYIN_SIDECAR_PLUGIN_ID}`,
      headers: { authorization: `Bearer ${tokOwner}` },
      body: { enabled: true, config: { daily_post_cap: 2 } },
    });
    assert.equal(putPartial.status, 200);
    assert.equal(putPartial.json.data.config.auth_token_set, true);
    assert.equal(sidecarMod.getDouyinSidecarConfig(comp.id).config.auth_token, 'user-tok-123');

    // GET /api/companions/:id/plugins sanitizes config
    const getPlugins = await invokeApp(app, {
      url: `/api/companions/${comp.id}/plugins`,
      headers: { authorization: `Bearer ${tokOwner}` },
    });
    assert.equal(getPlugins.status, 200);
    const scStatus = getPlugins.json.data.plugins.find(p => p.id === sidecarMod.DOUYIN_SIDECAR_PLUGIN_ID);
    assert.equal('auth_token' in scStatus.config, false);
    assert.equal(scStatus.config.auth_token_set, true);

    // clear_auth_token removes stored token
    const putClear = setCompanionPluginConfig(comp.id, sidecarMod.DOUYIN_SIDECAR_PLUGIN_ID, {
      enabled: true,
      config: { clear_auth_token: true },
    });
    assert.equal(putClear.config.auth_token_set, false);
    assert.equal(getCompanionPluginsStatus(comp.id).find(p => p.id === sidecarMod.DOUYIN_SIDECAR_PLUGIN_ID).config.auth_token_set, false);

    // Health error does not echo raw body text & enforces redirect: 'error'
    let scRedirect = null;
    const hErr = await sidecarMod.checkSidecarHealth(
      { mode: 'http', base_url: 'https://sc.example', auth_token: 'abc' },
      {
        deps: {
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          fetch: async (_url, init) => {
            scRedirect = init.redirect;
            return {
              ok: false,
              status: 500,
              text: async () => 'SUPER_SECRET_RAW_BODY_DO_NOT_ECHO',
            };
          },
        },
      },
    );
    assert.equal(scRedirect, 'error');
    assert.equal(hErr.ok, false);
    assert.ok(!hErr.detail.includes('SUPER_SECRET_RAW_BODY_DO_NOT_ECHO'));
    okStep('P0-19b: Douyin Sidecar & plugin registry isolate tokens, block SSRF/redirects, enforce sau_bin allowlist & non-echo errors');
  }

  console.log(`\nALL ${passed} M3-1 CHECKS PASSED`);
} finally {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
}
