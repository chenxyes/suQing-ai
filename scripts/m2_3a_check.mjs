import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'm2-3a-'));
Object.assign(process.env, {
  DB_PATH: join(dir, 'offline.db'), XIYU_DATA_DIR: dir, WEATHER_LIVE_ENABLED: '0',
  PHOTO_SEND_ENABLED: '1', PHOTO_AI_DECISION_ENABLED: '1', PHOTO_REALISTIC_MODE: '1',
  IMAGE_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'fixture',
});
const db = await import('../src/db.mjs');
const sql = db.getDb();
after(() => {
  sql.close();
  rmSync(dir, { recursive: true, force: true });
});
const pro = await import('../src/proactive.mjs');
const { runSleepTick, buildLongTermDigest, buildScheduleCommitmentsHint } = await import('../src/plan_tasks.mjs');
const { buildOpenLoopsHint } = await import('../src/open_loops.mjs');
const { extractStructuredInfo } = await import('../src/ai.mjs');
const { openOneCapsule } = await import('../src/time_capsule.mjs');
const hour = 3600_000;
const day = 24 * hour;
const today = db.shanghaiDateKey();
const ctx = { botId: 'bot' };
sql.exec("INSERT INTO users(id,wechat_user_id) VALUES (1,'wx')");
function fixture() {
  const id = sql.prepare("INSERT INTO companions(user_id,bot_id) VALUES (1,'bot')").run().lastInsertRowid;
  return { id, user_id: 1, wechat_user_id: 'wx', bot_id: 'bot', proactive_daily_target: 0 };
}
const loop = id => sql.prepare('SELECT * FROM companion_open_loops WHERE id=?').get(id);
const queue = (id, receivedAt) => db.queueMissedMessage(id, { receivedAt, content: '睡着了吗' });

test('P1-1: cutoff is inclusive, cleanup is scoped, wake uses tick clock even when awake', () => {
  const { id } = fixture();
  const nowMs = Date.parse('2026-12-29T09:00:00+08:00');
  const cutoff = nowMs - day;
  queue(id, cutoff - 1);
  queue(id, cutoff);
  const other = fixture();
  queue(other.id, cutoff - 1);
  assert.equal(db.getUnconsumedMissed(id).length, 2);
  assert.deepEqual(db.getUnconsumedMissed(id, 20, { maxAgeMs: day, nowMs }).map(m => m.received_at), [cutoff]);
  assert.equal(db.markMissedConsumedOlderThan(id, cutoff), 1);
  assert.equal(db.getUnconsumedMissed(other.id).length, 1);
  const wake = { today_date: '2026-12-29', today_bed_at: nowMs - 8 * hour, today_wake_at: nowMs, is_sleeping: 0 };
  db.upsertSleepSchedule(id, wake);
  db.upsertSleepSchedule(other.id, { ...wake, goodmorning_sent_for_date: wake.today_date });
  queue(id, cutoff - 1);
  queue(other.id, nowMs);
  runSleepTick(new Date(nowMs));
  assert.deepEqual(db.getUnconsumedMissed(id).map(m => m.received_at), [cutoff]);
  assert.equal(db.getUnconsumedMissed(other.id).length, 0);
});

test('P1-1: both morning demotions drain before downstream safety gate', async () => {
  for (const sent of [true, false]) {
    const c = { ...fixture(), proactive_daily_target: null };
    if (sent) db.upsertSleepSchedule(c.id, { goodmorning_sent_for_date: today });
    else c.last_user_reply_at = today + 'T06:00:00+08:00';
    queue(c.id, Date.now());
    db.recordSafetyEvent({ companionId: c.id, level: 'high' });
    assert.equal(await pro.sendProactiveMessageGuarded(c, 'morning', {}), 'safety');
    assert.equal(db.getUnconsumedMissed(c.id).length, 0);
  }
});

test('P1-2: gates do not charge an attempt, failed album, planning and sending back off then expire', async () => {
  const c = fixture();
  sql.prepare("INSERT INTO wechat_accounts(bot_id, bot_token, wechat_user_id, companion_id) VALUES ('bot','test','wx',?)").run(c.id);
  const now = Date.now();
  const id = db.saveOpenLoop({ companionId: c.id, title: '补照片', loopKind: 'her_promise',
    dueAt: new Date(now).toISOString(), promisePayload: JSON.stringify({ request_id: 'owed' }) });
  const photo = db.createAlbumPhotoJob({ companionId: c.id, botId: 'bot', recipientId: 'wx', requestId: 'owed', kind: 'selfie' });
  db.markAlbumPhotoReady(photo.id, { filePath: join(dir, 'fixture.png') });
  let clock = now;
  let calls = 0;
  const deps = {
    now: () => clock, recallContextToken: () => 'token',
    deliverAlbumPhoto: async () => ({ ok: false, code: ++calls === 1 ? 'busy' : 'asset_missing' }),
    planPhotoMessage: async () => ({ shouldSendPhoto: calls === 3, reason: 'not_ready' }),
    sendCompanionPhoto: async () => ({ ok: false, code: 'failed_send' }),
  };
  const attempt = (fields, overrides) => pro.deliverPhotoPromiseMakeup({ ...c, ...fields }, ctx, loop(id), { ...deps, ...overrides });
  assert.equal((await attempt({ id: -1 })).reason, 'invalid_scope');
  assert.equal((await attempt({ silent_mode: 1 })).reason, 'silent_mode');
  db.upsertSleepSchedule(c.id, { is_sleeping: 1 });
  assert.equal((await attempt()).reason, 'sleeping');
  db.upsertSleepSchedule(c.id, { is_sleeping: 0 });
  for (const level of ['medium', 'high']) {
    db.recordSafetyEvent({ companionId: c.id, level });
    assert.equal((await attempt()).reason, 'safety');
    sql.prepare('DELETE FROM safety_events WHERE companion_id=?').run(c.id);
  }
  for (const arc of ['cold', 'withdrawing']) {
    db.setArcState(c.id, arc);
    assert.equal((await attempt()).reason, 'arc_skip');
  }
  db.setArcState(c.id, 'normal');
  assert.equal((await attempt({}, { recallContextToken: () => null })).reason, 'no_context_token');
  assert.equal(calls, 0);
  for (const [attempts, delay, error] of [[1, hour / 4, 'busy'], [2, hour, 'not_ready']]) {
    const nextRetryAt = clock + delay;
    assert.deepEqual(await attempt(), { expired: false, attempts, nextRetryAt });
    assert.equal(JSON.parse(loop(id).promise_payload).last_error, error);
    clock = nextRetryAt - 1;
    assert.equal((await attempt()).status, 'backoff');
    assert.equal(calls, attempts);
    clock++;
  }
  assert.deepEqual(await attempt(), { expired: true, attempts: 3 });
  assert.equal(loop(id).status, 'stale');
  assert.ok(loop(id).resolved_at);
  assert.equal(loop(id).resolved_text, 'expired:max_attempts:failed_send');
  assert.deepEqual(JSON.parse(loop(id).promise_payload), {
    request_id: 'owed', makeup_attempts: 3, next_retry_at: null, last_error: 'failed_send',
  });
  assert.equal(db.recordHerPromiseAttempt(id), null);
});

test('P1-2: strict 48h boundary, malformed payload, scheduled expiry and ordinary retention', async () => {
  const c = fixture();
  const due = Date.now() - 49 * hour;
  const create = (title, loopKind = 'her_promise') => db.saveOpenLoop({
    companionId: c.id, title, loopKind, dueAt: new Date(due).toISOString(), promisePayload: '{',
  });
  const id = create('到期');
  const check = nowMs => pro.deliverPhotoPromiseMakeup(c, ctx, loop(id), { nowMs, recallContextToken: () => null });
  assert.equal((await check(due + 48 * hour)).reason, 'no_context_token');
  assert.equal((await check(due + 48 * hour + 1)).status, 'expired');
  const cron = create('定时过期');
  const ordinary = create('普通约定', 'appointment');
  assert.equal(db.recordHerPromiseAttempt(cron).attempts, 1);
  assert.equal(db.markStaleOpenLoops(c.id), 1);
  for (const key of [id, cron]) {
    assert.equal(loop(key).status, 'stale');
    assert.equal(loop(key).resolved_text, 'expired:ttl_48h');
    assert.ok(loop(key).resolved_at);
  }
  assert.equal(loop(ordinary).status, 'open');
});

test('P1-3: single revocation, clear with and without turns, and post-clear commitments', () => {
  for (const hasTurns of [true, false]) {
    const { id } = fixture();
    const add = (title, sourceMessageId, loopKind = 'appointment') => db.saveOpenLoop({
      companionId: id, title, sourceMessageId, loopKind, dueAt: today + 'T00:00:00+08:00',
    });
    const check = (visible, hidden) => {
      for (const text of [db.listDueOpenLoops(id).map(l => l.title).join(','),
        buildOpenLoopsHint(id), buildScheduleCommitmentsHint(id, 1, today)]) {
        for (const title of visible) assert.ok(text.includes(title), title + ' missing from ' + text);
        for (const title of hidden) assert.ok(!text.includes(title), title + ' leaked in ' + text);
      }
    };
    add('照片承诺', null, 'her_promise');
    add('无来源约定', null);
    if (hasTurns) {
      const turn = db.saveConversationTurn(id, 'user', '一起爬山');
      add('已撤回爬山', String(turn.id));
      add('周末看展', String(db.saveConversationTurn(id, 'user', '看展').id), 'user_said');
      const memory = db.saveMemory({ companionId: id, userId: 1, memoryType: 'fact', content: '周末一起爬山' });
      sql.prepare('UPDATE companion_memories SET memory_evidence=? WHERE id=?').run(JSON.stringify([{ turn_id: turn.id }]), memory);
      db.deleteMemory(memory, id);
      assert.equal(db.listOpenLoops(id).length, 4);
      check(['无来源约定', '周末看展'], ['照片承诺', '已撤回爬山']);
    }
    db.clearMemories(id, 1);
    const hidden = ['无来源约定', '照片承诺', '已撤回爬山', '周末看展'];
    check([], hidden);
    const fresh = add('新的约定', 'external');
    sql.prepare('UPDATE companion_open_loops SET created_at=? WHERE id=?').run(new Date(Date.now() + 1000).toISOString(), fresh);
    if (hasTurns) add('新轮次', String(db.saveConversationTurn(id, 'user', '新的计划').id));
    check(hasTurns ? ['新轮次', '新的约定'] : ['新的约定'], hidden);
  }
});

test('P1-4: strict extraction and retryable capsule until a valid reaction', async () => {
  const complete = async () => { throw new Error('offline failure'); };
  assert.equal(await extractStructuredInfo('', '', { complete }), '{}');
  await assert.rejects(extractStructuredInfo('', '', { complete, throwOnError: true }), /offline failure/);
  const capsule = db.insertTimeCapsule({ userId: 1, companionId: fixture().id, body: '记得今天', unlockAt: 1 });
  for (const raw of [null, '{}', '[]', '「' + '短'.repeat(19) + '」']) {
    let strict;
    const result = await openOneCapsule(capsule, { extract: async (_, prompt, options) => {
      strict = options.throwOnError;
      return raw ?? complete();
    } });
    assert.equal(strict, true);
    assert.equal(result.status, 'error');
    if (raw) assert.equal(result.error, 'empty_or_short_reaction');
    assert.equal(db.getTimeCapsule(capsule.id).opened_at, null);
  }
  const reaction = '今天读到你写的这封信，我又想起了那天一起去海边的事情。';
  assert.equal((await openOneCapsule(capsule, { extract: async () => reaction })).status, 'opened');
  assert.equal(db.getTimeCapsule(capsule.id).her_reaction, reaction);
});

test('P1-5: silence, explicit actions at zero, same-day schedule changes and short custom windows', async () => {
  const c = fixture();
  const silent = { ...c, silent_mode: 1 };
  const unsolicited = ['normal', 'morning', 'goodnight', 'photo', 'recall', 'confession', 'lastcall'];
  const explicit = ['reminder', 'behavior_followup', 'her_promise'];
  for (const kind of [...unsolicited, ...explicit]) assert.equal(await pro.sendProactiveMessageGuarded(silent, kind, {}), 'silent_mode');
  assert.deepEqual(await pro.sendProactiveMessageGuarded(silent, 'behavior_followup', {}, { behaviorTask: {} }),
    { status: 'cancelled', reason: 'silent_mode' });
  assert.equal(await pro.dispatchWindowLastCall(silent, {}), 'silent_mode');
  assert.equal(await pro.dispatchWindowLastCall(c, {}), 'target_zero');
  for (const kind of unsolicited) assert.equal(await pro.sendProactiveMessageGuarded(c, kind, {}), 'target_zero');
  // A later safety gate proves explicit actions passed the quota gate without sending.
  db.recordSafetyEvent({ companionId: c.id, level: 'medium' });
  for (const kind of explicit) assert.equal(await pro.sendProactiveMessageGuarded(c, kind, {}), 'safety');
  db.upsertSleepSchedule(c.id, { enabled: 1, bed_time: '01:30', wake_time: '09:00',
    today_bed_at: Date.parse('2099-01-01T01:30:00+08:00'), today_wake_at: Date.parse('2099-01-01T09:00:00+08:00') });
  const schedule = (target, end = 1260) => pro.ensureTodaySchedule(c.id, today, 500, 540, end, { ...c, proactive_daily_target: target });
  const active = schedule(12);
  assert.equal(active.jitteredEnd, 1260);
  assert.ok(active.items.length && active.items.every(i => i.minute <= 1260));
  assert.equal(schedule(0).targetCount, 0);
  assert.deepEqual(schedule(0).items, []);
  assert.deepEqual(schedule(12, 520).items, []);
  pro.clearProactiveSchedulesForTest();
});

test('P1-6: echoed digest rows enter the ledger only on delivery and cool subsequent digests', async () => {
  const c = fixture();
  const reply = '还记得我们在成都草莓园一起采摘白色草莓的那个下午吗';
  for (const memoryType of ['monthly_summary', 'weekly_summary', 'daily_summary']) {
    db.saveMemory({ companionId: c.id, userId: 1, memoryType, content: today + ' ' + (memoryType === 'daily_summary' ? reply : '苏州园林夜游' + memoryType) });
  }
  let rows;
  const digest = options => buildLongTermDigest(c.id, 1, options);
  assert.ok((await digest({ onItems: items => { rows = items; } })).includes(reply));
  assert.equal(rows.length, 3);
  const matched = rows.find(row => row.content.includes(reply));
  const send = ok => pro.deliverProactiveText(c, ctx, {
    reply, kind: 'normal', history: [], recentTurns: [], digestSummaryRows: rows, recalledRaw: [{ id: matched.id, content: '' }],
  }, async () => ok);
  await send(false);
  assert.equal(db.getRecentlyUsedMaterialIds(c.id).size, 0);
  assert.equal((await send(true)).status, 'sent');
  const excludeUsedIds = db.getRecentlyUsedMaterialIds(c.id);
  assert.deepEqual([...excludeUsedIds], ['mem:' + matched.id]);
  const cooled = await digest({ excludeUsedIds, onItems: items => { rows = items; } });
  assert.equal(rows.length, 2);
  assert.ok(!cooled.includes(reply) && cooled.includes('苏州园林'));
});
