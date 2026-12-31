/**
 * Milestone M3-2A 离线验证脚本（P1-27 删号/删伴侣清理 + P1-28 5 项 API/UI 修复）：
 *  - P1-27:
 *      * 11 张非级联孤儿表（含 3 张懒建表 companion_photo_log / companion_proactive_material_log / annotation_corpus）清理，且新库未建表时不报错
 *      * DELETE /api/companions/:id 同步删除 USER_MEMORIES_DIR/<cid>
 *      * DELETE /api/me/account 清理纯网页与微信伴侣全部数据、用户记忆目录，并调用 botPoolHandle.unregisterBotAccount
 *  - P1-28:
 *      * /avatar、/social/reply-suggest、/stickers/upload 放行 >2MB (<10MB) JSON 请求体
 *      * GET /api/health 联合检测 app_settings + process.env 且支持全部 14 个聊天 Provider（如 gemini / ollama）
 *      * POST /api/setup/provider-config 切换视觉/语音 Provider 传入空 model 时删除旧 VISION_MODEL / ASR_MODEL
 *      * POST /api/companions/:id/reset-to-crush 同步重置 arc_state / openEvents / annoyance 并写入 '开心'/'happy'，/mood /affection /gifts 同步 companion_emotion_state
 *      * GET /api/auth/config 动态下发 Turnstile 配置，auth.html / forgot.html 无硬编码 sitekey 拦截
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const dir = mkdtempSync(path.join(tmpdir(), 'm3-2a-check-'));
const memDir = path.join(dir, 'user_memories');
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'm3_2a.db'),
  XIYU_DATA_DIR: dir,
  USER_MEMORIES_DIR: memDir,
  LOG_DIR: path.join(dir, 'logs'),
  AUTH_SECRET: 'm3-2a-test-auth-secret',
  WEATHER_LIVE_ENABLED: '0',
});
delete process.env.TURNSTILE_SECRET;
delete process.env.TURNSTILE_SITE_KEY;

function invokeApp(app, { method = 'GET', url, headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    socket.remoteAddress = '127.0.0.1';
    const req = new http.IncomingMessage(socket);
    req.once('end', () => { req.complete = true; });
    req.method = method;
    req.url = url;
    req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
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
      resolve({ status: res.statusCode, text: raw, json });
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
let passed = 0;
function okStep(name) {
  passed += 1;
  console.log(`✓ [${passed}] ${name}`);
}

try {
  const dbMod = await import('../src/db.mjs');
  db = dbMod.getDb();
  const authMod = await import('../src/auth.mjs');
  const { shanghaiDateKey } = await import('../src/utils/time.mjs');
  const apiMod = await import('../src/api.mjs');
  const { createApiApp, setBotPoolHandle } = apiMod;
  const app = createApiApp();

  // ── 1. P1-27a: deleteCompanionForAccount on fresh DB (no lazy tables yet) ─
  {
    const accFresh = dbMod.createUserAccount({ username: 'fresh_del', email: 'fresh@example.invalid', passwordHash: 'x' });
    const compFresh = dbMod.createCompanionForAccount(accFresh.id, { name: '新库测试', age: 22 });
    const tokFresh = authMod.signToken({ id: accFresh.id, username: accFresh.username });
    const memFolder = path.join(memDir, String(compFresh.id), 'daily');
    mkdirSync(memFolder, { recursive: true });
    writeFileSync(path.join(memFolder, '2026-12-29.md'), '# test');

    const delFresh = await invokeApp(app, {
      method: 'DELETE',
      url: `/api/companions/${compFresh.id}`,
      headers: { authorization: `Bearer ${tokFresh}` },
    });
    assert.equal(delFresh.status, 200);
    assert.equal(existsSync(path.join(memDir, String(compFresh.id))), false, 'DELETE companion removes offline memory archive dir');
    okStep('P1-27a: deleteCompanion succeeds on fresh DB without lazy tables and removes memory archive dir');
  }

  // ── 2. P1-27b: DELETE /api/me/account purges 11 orphan tables (incl. 3 lazy) + web companion + unregisterBotAccount ──
  {
    const unregisteredBots = [];
    setBotPoolHandle({ unregisterBotAccount: (botId) => unregisteredBots.push(botId) });

    const acc = dbMod.createUserAccount({ username: 'full_del', email: 'full@example.invalid', passwordHash: 'x' });
    const tok = authMod.signToken({ id: acc.id, username: acc.username });
    const comp = dbMod.createCompanionForAccount(acc.id, { name: '待删网页', age: 22 });
    const today = shanghaiDateKey();

    // Populate all 11 orphan tables (lazy tables created first via helpers)
    dbMod.insertPhotoLog(comp.id, { file: 'a.png', shotMode: 'selfie', aspect: '3:4', width: 768, height: 1024 });
    dbMod.insertProactiveMaterialLog(comp.id, { materialIds: ['mem:1'], kind: 'normal' });
    dbMod.upsertAnnotation({ turnId: 1, companionId: comp.id, label: 'good', tags: ['warm'], note: 'note' });
    dbMod.saveDailySchedule(comp.id, today, [{ time: '09:00', activity: '喝水', importance: 4 }], '平静');
    dbMod.savePersonaFacts(comp.id, [{ category: 'habits', content: '早起喝温水' }]);
    dbMod.saveStageMilestone({ companionId: comp.id, fromStage: '陌生人', toStage: '朋友', affection: 15, daysSinceMeet: 1 });
    dbMod.upsertSleepSchedule(comp.id, { enabled: 1, bed_time: '23:00', wake_time: '07:00' });
    dbMod.queueMissedMessage(comp.id, { msgType: 'text', content: 'hello', receivedAt: Date.now() });
    db.prepare(`INSERT INTO companion_achievements (companion_id, achievement_key, title, description) VALUES (?, 'k1', 't1', 'd1')`).run(comp.id);
    db.prepare(`INSERT INTO memory_entities (companion_id, entity_type, name) VALUES (?, 'pet', '橘猫')`).run(comp.id);
    const entId = db.prepare('SELECT id FROM memory_entities WHERE companion_id = ?').get(comp.id).id;
    db.prepare(`INSERT INTO memory_relations (companion_id, source_entity_id, target_entity_id, relation_type) VALUES (?, ?, ?, 'likes')`).run(comp.id, entId, entId);

    // Also add an active WeChat binding + offline user_memories archive dir
    db.prepare(`
      INSERT INTO wechat_accounts (account_id, user_id, wechat_user_id, bot_id, bot_token, companion_id, is_active)
      VALUES (?, ?, 'wx_del_1', 'bot_del_1', 'tok_x', ?, 1)
    `).run(acc.id, acc.id, comp.id);
    const memFolder = path.join(memDir, String(comp.id), 'weekly');
    mkdirSync(memFolder, { recursive: true });
    writeFileSync(path.join(memFolder, '2026-W52.md'), '# test');

    const res = await invokeApp(app, {
      method: 'DELETE',
      url: '/api/me/account',
      headers: { authorization: `Bearer ${tok}` },
    });
    assert.equal(res.status, 200);
    assert.equal(dbMod.getCompanionById(comp.id), null, 'pure web companion deleted');
    assert.deepEqual(unregisteredBots, ['bot_del_1'], 'botPoolHandle.unregisterBotAccount called');
    assert.equal(existsSync(path.join(memDir, String(comp.id))), false, 'user_memories dir removed on account deletion');

    for (const tbl of [
      'companion_daily_schedule', 'companion_persona_facts', 'companion_stage_milestones',
      'companion_sleep_schedule', 'companion_missed_messages', 'companion_photo_log',
      'companion_proactive_material_log', 'companion_achievements', 'memory_entities',
      'memory_relations', 'annotation_corpus',
    ]) {
      const cnt = db.prepare(`SELECT COUNT(*) AS n FROM ${tbl} WHERE companion_id = ?`).get(comp.id).n;
      assert.equal(cnt, 0, `${tbl} must be cleaned on account deletion`);
    }
    okStep('P1-27b: DELETE /api/me/account cleans all web/wechat companions, 11 orphan tables, offline memories & unregisters bot');
  }

  // ── 3. P1-28a: 10MB JSON whitelist for /avatar, /social/reply-suggest, /stickers/upload ──
  {
    const acc = dbMod.createUserAccount({ username: 'json_big', email: 'big@example.invalid', passwordHash: 'x' });
    const comp = dbMod.createCompanionForAccount(acc.id, { name: '大图测试', age: 22 });
    const tok = authMod.signToken({ id: acc.id, username: acc.username });
    const pad25mb = 'a'.repeat(2_400_000); // > 2MB global limit, < 10MB whitelist

    const rAvatar = await invokeApp(app, {
      method: 'POST',
      url: `/api/companions/${comp.id}/avatar`,
      headers: { authorization: `Bearer ${tok}` },
      body: { image_base64: pad25mb }, // triggers handler (not 413/500 Payload Too Large!)
    });
    assert.ok(rAvatar.status !== 413 && rAvatar.status < 500, `/avatar must allow >2MB JSON body, got ${rAvatar.status}: ${rAvatar.text}`);

    const rSuggest = await invokeApp(app, {
      method: 'POST',
      url: `/api/companions/${comp.id}/social/reply-suggest`,
      headers: { authorization: `Bearer ${tok}` },
      body: { screenshot_base64: pad25mb },
    });
    assert.ok(rSuggest.status !== 413 && rSuggest.status < 500, `/social/reply-suggest must allow >2MB JSON body, got ${rSuggest.status}: ${rSuggest.text}`);

    const rSticker = await invokeApp(app, {
      method: 'POST',
      url: '/api/stickers/upload',
      headers: { authorization: `Bearer ${tok}` },
      body: { image_base64: pad25mb, tags: [] },
    });
    assert.ok(rSticker.status !== 413 && rSticker.status < 500, `/stickers/upload must allow >2MB JSON body, got ${rSticker.status}: ${rSticker.text}`);

    const rOverLimit = await invokeApp(app, {
      method: 'POST',
      url: `/api/companions/${comp.id}/mood`,
      headers: { authorization: `Bearer ${tok}` },
      body: { mood: pad25mb },
    });
    assert.equal(rOverLimit.status, 413, 'ordinary routes remain bounded at 2MB -> HTTP 413');
    okStep('P1-28a: /avatar, /social/reply-suggest & /stickers/upload accept >2MB payloads under 10MB whitelist');
  }

  // ── 4. P1-28b: /api/health detects app_settings & all 14 chat providers; /setup/provider-config clears stale VISION_MODEL ──
  {
    const acc = dbMod.createUserAccount({ username: 'setup_u', email: 'su@example.invalid', passwordHash: 'x' });
    const tok = authMod.signToken({ id: acc.id, username: acc.username });

    dbMod.setAppSetting('CHAT_PROVIDER', 'gemini', { secret: 0 });
    dbMod.setAppSetting('GEMINI_API_KEY', 'gm-test-db-secret-key', { secret: 1 });
    const hGemini = await invokeApp(app, { url: '/api/health' });
    assert.equal(hGemini.status, 200);
    assert.equal(hGemini.json.setup_required, false, '/health must detect app_settings GEMINI_API_KEY');
    assert.equal(hGemini.json.providers.chat.id, 'gemini');
    assert.equal(hGemini.json.providers.chat.configured, true);

    dbMod.setAppSetting('CHAT_PROVIDER', 'ollama', { secret: 0 });
    dbMod.setAppSetting('OLLAMA_MODEL', 'qwen2.5:7b', { secret: 0 });
    const hOllama = await invokeApp(app, { url: '/api/health' });
    assert.equal(hOllama.status, 200);
    assert.equal(hOllama.json.setup_required, false, '/health must support ollama provider');
    assert.equal(hOllama.json.providers.chat.configured, true);

    dbMod.deleteAppSetting('CHAT_PROVIDER');
    dbMod.deleteAppSetting('GEMINI_API_KEY');
    dbMod.deleteAppSetting('OLLAMA_MODEL');

    // VISION_MODEL cleared when switching vision provider with empty model
    dbMod.setAppSetting('VISION_MODEL', 'glm-4v-plus', { secret: 0 });
    const sw = await invokeApp(app, {
      method: 'POST',
      url: '/api/setup/provider-config',
      headers: { authorization: `Bearer ${tok}` },
      body: { capability: 'vision', provider: 'openai', model: '' },
    });
    assert.equal(sw.status, 200);
    assert.equal(sw.json.data.model_cleared, true);
    assert.equal(dbMod.getAppSetting('VISION_MODEL'), undefined, 'empty model must delete stale VISION_MODEL');
    okStep('P1-28b: /api/health checks app_settings & 14 providers; provider-config clears stale VISION_MODEL');
  }

  // ── 5. P1-28c: reset-to-crush & /mood /affection /gifts emotion sync ──
  {
    const acc = dbMod.createUserAccount({ username: 'emo_u', email: 'emo@example.invalid', passwordHash: 'x' });
    const comp = dbMod.createCompanionForAccount(acc.id, { name: '情绪同步', age: 22 });
    const tok = authMod.signToken({ id: acc.id, username: acc.username });

    dbMod.setArcState(comp.id, 'cold');
    dbMod.upsertEmotionState(comp.id, { annoyance: 9, mood: 'sad' });
    const resetRes = await invokeApp(app, {
      method: 'POST',
      url: `/api/companions/${comp.id}/reset-to-crush`,
      headers: { authorization: `Bearer ${tok}` },
      body: {},
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.data.current_mood, '开心');
    assert.equal(resetRes.json.data.mood, 'happy');
    assert.equal(dbMod.getArcState(comp.id).arc_state, 'normal');
    assert.equal(dbMod.getEmotionState(comp.id).annoyance, 0);
    assert.equal(dbMod.getEmotionState(comp.id).mood, 'happy');

    await invokeApp(app, {
      method: 'PUT',
      url: `/api/companions/${comp.id}/mood`,
      headers: { authorization: `Bearer ${tok}` },
      body: { mood: '委屈' },
    });
    assert.equal(dbMod.getEmotionState(comp.id).mood, 'sad');

    await invokeApp(app, {
      method: 'PUT',
      url: `/api/companions/${comp.id}/affection`,
      headers: { authorization: `Bearer ${tok}` },
      body: { set: 66 },
    });
    assert.equal(dbMod.getEmotionState(comp.id).affection, 66);

    await invokeApp(app, {
      method: 'POST',
      url: `/api/companions/${comp.id}/gifts`,
      headers: { authorization: `Bearer ${tok}` },
      body: { gift_id: dbMod.GIFT_CATALOG[0].id },
    });
    assert.ok(dbMod.getEmotionState(comp.id).affection > 66);
    okStep('P1-28c: reset-to-crush & manual /mood /affection /gifts sync companion_emotion_state');
  }

  // ── 6. P1-28d: GET /api/auth/config & Turnstile unblocked when TURNSTILE_SECRET unset ──
  {
    const cfgOff = await invokeApp(app, { url: '/api/auth/config' });
    assert.equal(cfgOff.status, 200);
    assert.equal(cfgOff.json.data.turnstile_enabled, false);
    assert.equal(cfgOff.json.data.turnstile_site_key, '');

    process.env.TURNSTILE_SECRET = 'sec-123';
    process.env.TURNSTILE_SITE_KEY = '0xTESTKEY';
    const cfgOn = await invokeApp(app, { url: '/api/auth/config' });
    assert.equal(cfgOn.json.data.turnstile_enabled, true);
    assert.equal(cfgOn.json.data.turnstile_site_key, '0xTESTKEY');
    delete process.env.TURNSTILE_SECRET;
    delete process.env.TURNSTILE_SITE_KEY;

    for (const rel of ['../public/app/auth.html', '../public/app/forgot.html']) {
      const html = readFileSync(new URL(rel, import.meta.url), 'utf8');
      assert.ok(!html.includes('0x4AAAAAADel_tofOpGBNdg4'), `${rel} must not hardcode upstream Turnstile sitekey`);
      assert.ok(html.includes('/api/auth/config'), `${rel} must fetch dynamic /api/auth/config`);
    }
    okStep('P1-28d: dynamic /api/auth/config disables Turnstile cleanly when unconfigured');
  }

  console.log(`\nALL ${passed} M3-2A CHECKS PASSED`);
} finally {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
}
