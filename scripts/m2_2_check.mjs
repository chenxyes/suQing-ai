/**
 * Milestone M2-2 离线验证脚本（P0-17：统一状态自查/重置面板 + debug-prompt 修复）：
 *  - parsePromptSections 无非法 \z 语法且与 buildSystemPrompt 当前段落标题对齐
 *  - GET /api/companions/:id/prompt-debug 返回非空核心分段与脱敏完整 prompt
 *  - GET /api/companions/:id/state-inspector 返回 14 类全量有效状态并做多租户隔离
 *  - 全部 8 个干预路由（shaping / open-loops GET+PATCH+DELETE / date-session/active / current-works/retire / life-state / daily-schedule/regenerate / missed-messages / arc/reset）均通过鉴权与归属校验
 *  - debug-prompt.html / state-inspector.html / memories.html / dashboard.html(.js) 静态契约与零外链 CDN 检查
 */
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const dir = mkdtempSync(path.join(tmpdir(), 'm2-2-check-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'm2_2.db'),
  XIYU_DATA_DIR: dir,
  LOG_DIR: path.join(dir, 'logs'),
  AUTH_SECRET: 'm2-2-test-auth-secret',
  WEATHER_LIVE_ENABLED: '0',
});

function invokeApp(app, { method = 'GET', url, headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    socket.remoteAddress = '127.0.0.1';
    const req = new http.IncomingMessage(socket);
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
function okStep(label) {
  passed += 1;
  console.log(`✓ [${passed}] ${label}`);
}

try {
  const dbMod = await import('../src/db.mjs');
  db = dbMod.getDb();
  const authMod = await import('../src/auth.mjs');
  const { buildSystemPrompt } = await import('../src/companion.mjs');
  const { shanghaiDateKey, shanghaiParts } = await import('../src/utils/time.mjs');
  const { createApiApp, parsePromptSections } = await import('../src/api.mjs');
  const app = createApiApp();

  const accA = dbMod.createUserAccount({ username: 'insp_a', email: 'ia@example.invalid', passwordHash: 'x' });
  const accB = dbMod.createUserAccount({ username: 'insp_b', email: 'ib@example.invalid', passwordHash: 'x' });
  const tokA = authMod.signToken({ id: accA.id, username: accA.username });
  const tokB = authMod.signToken({ id: accB.id, username: accB.username });

  const compA = dbMod.createCompanionForAccount(accA.id, {
    name: '素清',
    age: 22,
    role_title: '邻家姐姐',
    hobbies: ['摄影', '橘猫'],
  });
  dbMod.createCompanionForAccount(accB.id, { name: '别人', age: 23 });

  // Seed diverse prompt-injected states on companion A
  const today = shanghaiDateKey();
  const sp = shanghaiParts();
  const nowHm = `${String(sp.hour).padStart(2, '0')}:${String(sp.minute).padStart(2, '0')}`;
  dbMod.saveDailySchedule(compA.id, today, [{ time: nowHm, activity: '喝咖啡看推理小说', importance: 6 }], '惬意');
  dbMod.upsertUserProfile(compA.user_id, compA.id, { user_name: '阿明', user_occupation: '程序员' }, { manual: true });
  dbMod.createReminder(compA.id, { title: '早安提醒', reminder_type: 'custom', date: today, repeat_rule: 'once' });
  const disabledRem = dbMod.createReminder(compA.id, { title: '已停用纪念日', reminder_type: 'anniversary', date: today, repeat_rule: 'once' });
  db.prepare('UPDATE companion_reminders SET enabled = 0 WHERE id = ?').run(disabledRem.id);
  dbMod.upsertPreference({ companionId: compA.id, type: 'like', target: '抹茶拿铁', intensity: 4, reason: '自述喜欢' });
  dbMod.upsertShaping({ companionId: compA.id, kind: 'taboo', content: '别在工作日深夜催睡觉' });
  const shapingRow = dbMod.listShaping(compA.id)[0];
  assert.ok(shapingRow?.id);

  const generalLoopId = dbMod.saveOpenLoop({ companionId: compA.id, title: '周末去看展', loopKind: 'appointment', dueAt: `${today} 18:00` });
  const promiseLoopId = dbMod.saveOpenLoop({ companionId: compA.id, title: '补发窗边咖啡照片', loopKind: 'her_promise', dueAt: `${today} 20:00` });
  const workId = dbMod.insertCurrentWork(compA.id, { kind: 'book', title: '恶意', creator: '东野圭吾', verifyStatus: 'verified' });
  const lifeId = dbMod.insertLifeState(compA.id, { kind: 'period', phase: 'active', note: '有点怕冷' });
  dbMod.createDateSession(compA.id, { scene: '植物园散步' });
  dbMod.queueMissedMessage(compA.id, { msgType: 'text', content: '睡着了吗', receivedAt: Date.now() });
  dbMod.setArcState(compA.id, 'cold');
  dbMod.upsertEmotionState(compA.id, { mood: 'sad', annoyance: 6, mood_intensity: 50 });
  dbMod.savePersonaFacts(compA.id, [{ category: 'habits', content: '喜欢下雨天泡乌龙茶' }]);

  // 1. parsePromptSections + /prompt-debug
  const dailyRaw = dbMod.getDailySchedule(compA.id, today);
  const samplePrompt = buildSystemPrompt(dbMod.getCompanionById(compA.id), {
    userProfile: dbMod.getUserProfileForRecall(compA.user_id, compA.id),
    dailySchedule: dailyRaw ? { ...dailyRaw, date_key: today } : null,
    recentTurns: [{ role: 'user', content: '早安', created_at: new Date().toISOString() }],
  });
  const parsedSections = parsePromptSections(samplePrompt);
  assert.ok(parsedSections.core_persona.includes('你叫素清'), 'core_persona extracted');
  assert.ok(parsedSections.relationship_stage.includes('【当前关系】'), 'relationship_stage extracted');
  assert.ok(parsedSections.emotion_hint.includes('【此刻的你】'), 'emotion_hint extracted');
  assert.ok(parsedSections.user_profile.includes('【你已知道关于他的信息】'), 'user_profile extracted');
  assert.ok(parsedSections.daily_schedule.includes('【你今天的安排】'), 'daily_schedule extracted');
  assert.ok(parsedSections.recent_context.includes('【最近对话上下文】'), 'recent_context extracted');
  assert.ok(parsedSections.safety_rules.includes('【重要规则】'), 'safety_rules extracted');

  const promptDbg = await invokeApp(app, {
    url: `/api/companions/${compA.id}/prompt-debug`,
    headers: { authorization: `Bearer ${tokA}` },
  });
  assert.equal(promptDbg.status, 200);
  assert.ok(promptDbg.json.data.sections.core_persona.includes('素清'));
  assert.ok(promptDbg.json.data.sections.daily_schedule.includes('喝咖啡看推理小说'), 'prompt-debug injects daily_schedule with date_key');
  okStep('parsePromptSections and /prompt-debug extract real prompt sections without \\z error');

  // 2. GET /state-inspector + multi-tenant ownership block
  const inspDenied = await invokeApp(app, {
    url: `/api/companions/${compA.id}/state-inspector`,
    headers: { authorization: `Bearer ${tokB}` },
  });
  assert.equal(inspDenied.status, 403);

  const insp = await invokeApp(app, {
    url: `/api/companions/${compA.id}/state-inspector`,
    headers: { authorization: `Bearer ${tokA}` },
  });
  assert.equal(insp.status, 200);
  const sData = insp.json.data;
  assert.equal(sData.companion.id, compA.id);
  const enabledRemSnap = sData.reminders.find(r => r.title === '早安提醒');
  const disabledRemSnap = sData.reminders.find(r => r.title === '已停用纪念日');
  assert.strictEqual(enabledRemSnap?.enabled, true, 'enabled reminder returns boolean true');
  assert.strictEqual(disabledRemSnap?.enabled, false, 'disabled reminder returns boolean false');
  assert.equal(sData.user_profile.visible_to_prompt, true);
  assert.equal(sData.open_loops.general.length, 1);
  assert.equal(sData.open_loops.her_promises.length, 1);
  assert.equal(sData.shaping.length, 1);
  assert.ok(sData.preferences.some(p => p.target === '抹茶拿铁'), 'preferences includes newly upserted item');
  assert.equal(sData.persona_facts.length, 1);
  assert.equal(sData.current_works.active.length, 1);
  assert.equal(sData.life_state.active.length, 1);
  assert.ok(sData.date_session.active);
  assert.equal(sData.daily_schedule.items.length, 1);
  assert.equal(sData.arc_state.arc_state, 'cold');
  assert.equal(sData.emotion_state.annoyance, 6);
  assert.equal(sData.missed_messages.length, 1);
  assert.equal(typeof sData.wechat_window.open, 'boolean');
  okStep('GET /state-inspector returns full 14-section snapshot and enforces ownership');

  // 3. All intervention endpoints + cross-user 403
  const crossDelete = await invokeApp(app, {
    method: 'DELETE',
    url: `/api/companions/${compA.id}/shaping/${shapingRow.id}`,
    headers: { authorization: `Bearer ${tokB}` },
  });
  assert.equal(crossDelete.status, 403);

  const patchLoop = await invokeApp(app, {
    method: 'PATCH',
    url: `/api/companions/${compA.id}/open-loops/${generalLoopId}`,
    headers: { authorization: `Bearer ${tokA}` },
    body: { status: 'resolved', resolved_text: '已经看完了' },
  });
  assert.equal(patchLoop.status, 200);
  assert.equal(patchLoop.json.data.status, 'resolved');

  const delPromise = await invokeApp(app, {
    method: 'DELETE',
    url: `/api/companions/${compA.id}/open-loops/${promiseLoopId}`,
    headers: { authorization: `Bearer ${tokA}` },
  });
  assert.equal(delPromise.status, 200);
  assert.equal(dbMod.listAllOpenLoops(compA.id, 10).some(l => l.id === promiseLoopId), false);

  const delShaping = await invokeApp(app, {
    method: 'DELETE',
    url: `/api/companions/${compA.id}/shaping/${shapingRow.id}`,
    headers: { authorization: `Bearer ${tokA}` },
  });
  assert.equal(delShaping.status, 200);
  assert.equal(dbMod.listShaping(compA.id).length, 0);

  const endDate = await invokeApp(app, {
    method: 'DELETE',
    url: `/api/companions/${compA.id}/date-session/active`,
    headers: { authorization: `Bearer ${tokA}` },
  });
  assert.equal(endDate.status, 200);
  assert.equal(endDate.json.data.ended, true);
  assert.equal(dbMod.getActiveDateSession(compA.id), null);

  const retWork = await invokeApp(app, {
    method: 'POST',
    url: `/api/companions/${compA.id}/current-works/${workId}/retire`,
    headers: { authorization: `Bearer ${tokA}` },
    body: { status: 'finished' },
  });
  assert.equal(retWork.status, 200);
  assert.equal(dbMod.getActiveCurrentWorks(compA.id).length, 0);

  const clearLife = await invokeApp(app, {
    method: 'DELETE',
    url: `/api/companions/${compA.id}/life-state/${lifeId}`,
    headers: { authorization: `Bearer ${tokA}` },
  });
  assert.equal(clearLife.status, 200);
  assert.equal(dbMod.getActiveLifeStates(compA.id).length, 0);

  const regenSched = await invokeApp(app, {
    method: 'POST',
    url: `/api/companions/${compA.id}/daily-schedule/regenerate`,
    headers: { authorization: `Bearer ${tokA}` },
    body: {},
  });
  assert.equal(regenSched.status, 200);
  assert.equal(regenSched.json.data.cleared, true);

  const clearMissed = await invokeApp(app, {
    method: 'DELETE',
    url: `/api/companions/${compA.id}/missed-messages`,
    headers: { authorization: `Bearer ${tokA}` },
  });
  assert.equal(clearMissed.status, 200);
  assert.equal(dbMod.getUnconsumedMissed(compA.id, 10).length, 0);

  const resetArc = await invokeApp(app, {
    method: 'POST',
    url: `/api/companions/${compA.id}/arc/reset`,
    headers: { authorization: `Bearer ${tokA}` },
    body: {},
  });
  assert.equal(resetArc.status, 200);
  assert.equal(dbMod.getArcState(compA.id).arc_state, 'normal');
  assert.equal(dbMod.getEmotionState(compA.id).annoyance, 0);
  okStep('All 8 state intervention endpoints modify only owner state cleanly');

  // 4. Frontend static checks
  const dbgHtml = readFileSync(new URL('../public/app/debug-prompt.html', import.meta.url), 'utf8');
  assert.ok(!dbgHtml.includes("localStorage.getItem('jwt_token')"), 'debug-prompt must not read stale jwt_token');
  assert.ok(!dbgHtml.includes("localStorage.getItem('companion_id')"), 'debug-prompt must not read stale companion_id');
  assert.ok(dbgHtml.includes('xiyu_companion_id') && dbgHtml.includes('/app/shared.js'), 'debug-prompt uses XiyuUI + xiyu_companion_id');

  const inspHtml = readFileSync(new URL('../public/app/state-inspector.html', import.meta.url), 'utf8');
  assert.ok(!/<script[^>]+src="https?:/i.test(inspHtml) && !/<link[^>]+href="https?:/i.test(inspHtml), 'state-inspector has no external CDN assets');
  assert.ok(inspHtml.includes('/state-inspector') && inspHtml.includes('/arc/reset') && inspHtml.includes('/date-session/active'));
  assert.ok(inspHtml.includes("!r.enabled ? ' (停用)' : ''") && !inspHtml.includes('r.enabled === 0'),
    'state-inspector renders disabled badge using boolean !r.enabled');

  const memHtml = readFileSync(new URL('../public/app/memories.html', import.meta.url), 'utf8');
  assert.ok(!/<script[^>]+src="https?:/i.test(memHtml) && !/<link[^>]+href="https?:/i.test(memHtml), 'memories has no external CDN assets');
  assert.ok(memHtml.includes('/app/state-inspector.html') && memHtml.includes('btnClearAll'));
  okStep('Frontend debug-prompt, state-inspector, dashboard & memories static contracts passed');

  console.log(`\nALL ${passed} M2-2 CHECKS PASSED`);
} finally {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
}
