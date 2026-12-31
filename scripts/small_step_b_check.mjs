import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as time from '../src/utils/time.mjs';

const dir = mkdtempSync(join(tmpdir(), 'small-step-b-'));
process.env.DB_PATH = join(dir, 'fixture.db');
process.env.XIYU_DATA_DIR = dir;
process.env.LIFE_PERIOD_PMS_DAYS = '2';
process.env.TZ = 'America/Denver';
const db = await import('../src/db.mjs');
const sql = db.getDb();
after(() => {
  sql.close();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => sql.exec('DELETE FROM companion_sleep_schedule'));
const sleep = await import('../src/sleep.mjs');
const { runSleepTick } = await import('../src/plan_tasks.mjs');
const proactive = await import('../src/proactive.mjs');
const engine = await import('../src/proactive_engine.mjs');
const dates = await import('../src/date_mode.mjs');
const emotion = await import('../src/emotion_state.mjs');
const life = await import('../src/life_state.mjs');
const { eventDateKey } = await import('../src/event_memory.mjs');
const { buildReactionPrompt } = await import('../src/time_capsule.mjs');
const { verifyLetterSignature } = await import('../src/letter.mjs');
const { resolveAuthSecret } = await import('../src/auth.mjs');
const companion = () => sql.prepare("INSERT INTO companions(bot_id) VALUES ('fixture')").run().lastInsertRowid;
const at = (hm, day = '2026-12-29') => Date.parse(day + 'T' + hm + ':00+08:00');
const hour = 3600_000;

test('Shanghai clock, strict wall time, day number and proactive decisions', () => {
  assert.equal(time.shanghaiHour(at('00:30')), 0);
  assert.equal(time.shanghaiMinuteOfDay(at('23:59')), 1439);
  assert.equal(time.shanghaiTimestampForHHMM('00:30', '2026-12-29'), at('00:30'));
  assert.throws(() => time.shanghaiTimestampForHHMM('24:00', '2026-12-29'));
  assert.throws(() => time.shanghaiTimestampForHHMM('07:30', '2026-02-29'));
  assert.equal(time.shanghaiDayNumber('1969-12-31T16:00Z'), 0);
  const c = { id: companion(), last_proactive_reply_at: '2026-12-28 15:00:00' };
  assert.equal(engine.shouldBackoffProactive(c, { now: at('01:00') }), true);
  assert.equal(engine.computeTimeBaseScore(at('07:00')), 70);
  assert.equal(engine.selectProactiveTrigger(c, { now: at('22:00'), motivation: 1 }), 'goodnight');
  assert.equal(engine.debugMotivationFactors(c, { now: at('07:00') }).hour, 7);
});

test('00:30 send belongs to yesterday, 01:00 schedule keeps tonight', () => {
  const sent = proactive.goodnightBelongDateKey(at('00:30'));
  assert.equal(sent, '2026-12-28');
  assert.equal(time.goodnightBelongDateKey(at('04:59')), sent);
  assert.equal(time.goodnightBelongDateKey(at('05:00')), '2026-12-29');
  assert.notEqual(sent, time.shanghaiDateKey(at('01:00')));
  const code = readFileSync(new URL('../src/proactive.mjs', import.meta.url), 'utf8');
  assert.match(code, /goodnight_sent_for_date === goodnightBelongDateKey\(\)/);
  assert.match(code, /goodnight_sent_for_date === dateKey/);
});

test('overnight, post-midnight jitter, early bed and cache retention', t => {
  t.mock.method(Math, 'random', () => 0.5);
  for (const [bed, key] of [['22:00', '2026-12-28'], ['23:55', '2026-12-28'], ['00:30', '2026-12-29']]) {
    const id = companion();
    sleep.setUserSchedule(id, { bed_time: bed, wake_time: '07:30' });
    const row = sleep.getOrRefreshTodaySchedule(id, at('01:00'));
    assert.equal(row.today_date, key);
    assert.equal(row.today_wake_at, at('07:30'));
    assert.equal(sleep.isSleepingNow(id, at('02:00')), true);
    if (bed === '23:55') assert.equal(row.today_bed_at, at('00:10'));
  }
  const id = companion();
  sleep.setUserSchedule(id, { bed_time: '22:00' });
  const row = sleep.getOrRefreshTodaySchedule(id, at('23:00'));
  assert.equal(sleep.isSleepingNow(id, at('23:00')), true);
  assert.deepEqual(sleep.getOrRefreshTodaySchedule(id, at('01:00') + 24 * hour), row);
});

test('strict partial schedule edits and two-hour wake before tick', () => {
  const id = companion();
  for (const bed_time of ['24:00', '7:30', '07:60', '07:30', '22:00x', '']) {
    assert.throws(() => sleep.setUserSchedule(id, { bed_time }));
  }
  assert.throws(() => sleep.setUserSchedule(id, { wake_time: '00:30' }));
  assert.equal(sleep.setUserSchedule(id, { bed_time: ' 22:00 ' }).bed_time, '22:00');
  const now = at('01:00');
  assert.equal(sleep.wakeUpByCall(id, now).ok, true);
  assert.equal(sleep.isSleepingNow(id, now), false);
  assert.deepEqual(sleep.maybeSleepBlock({ companionId: id, receivedAt: now }), { blocked: false, reason: 'awake_override' });
  assert.match(db.getSleepRow(id).observed_samples_json, /01:00/);
  runSleepTick(new Date(now + hour));
  assert.equal(db.getSleepRow(id).is_sleeping, 0);
  assert.equal(sleep.isSleepingNow(id, now + 2 * hour), true);
  runSleepTick(new Date(now + 2 * hour));
  assert.equal(db.getSleepRow(id).is_sleeping, 1);
  assert.equal(sleep.wakeUpByCall(id, now + 2 * hour).woken_today, 2);
  assert.equal(sleep.setUserSchedule(id, { enabled: true }).awake_override_until, 0);
});

test('morning grace preserves missed messages until urgent dispatch settles', async () => {
  const id = companion();
  const wake = at('07:20');
  db.upsertSleepSchedule(id, {
    today_date: '2026-12-29', today_bed_at: at('00:30'), today_wake_at: wake,
    is_sleeping: 1, woken_today: 2, awake_override_until: at('03:30'),
  });
  db.queueMissedMessage(id, { content: 'test', receivedAt: at('03:31') });
  sleep.getSleepStatus(id, wake);
  runSleepTick(new Date(wake + 299999));
  assert.equal(db.getSleepRow(id).today_wake_at, wake);
  assert.equal(db.getSleepRow(id).is_sleeping, 1);
  assert.equal(db.getUnconsumedMissed(id).length, 1);
  runSleepTick(new Date(wake + 300000));
  const row = db.getSleepRow(id);
  assert.equal(row.today_date, '2026-12-30');
  assert.equal(row.is_sleeping, 0);
  assert.equal(row.woken_today, 0);
  assert.equal(row.awake_override_until, 0);
  assert.equal(db.getUnconsumedMissed(id).length, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(db.getUnconsumedMissed(id).length, 0);
});

test('already awake or morning sent rolls immediately', () => {
  for (const is_sleeping of [0, 1]) {
    const id = companion();
    db.upsertSleepSchedule(id, {
      today_date: '2026-12-28', today_wake_at: at('07:30'), bed_time: '22:00',
      is_sleeping, woken_today: 1, awake_override_until: at('08:00'),
      goodmorning_sent_for_date: is_sleeping ? '2026-12-29' : null,
    });
    if (is_sleeping) db.queueMissedMessage(id, { content: 'test', receivedAt: at('02:00') });
    runSleepTick(new Date(at('07:30')));
    assert.equal(db.getUnconsumedMissed(id).length, 0);
    const row = db.getSleepRow(id);
    assert.equal(row.is_sleeping + row.woken_today + row.awake_override_until, 0);
    assert.equal(row.today_date, '2026-12-29');
  }
});

test('legacy overnight morning date skips the settled night but keeps tonight', t => {
  t.mock.method(Math, 'random', () => 0.99);
  const id = companion();
  db.upsertSleepSchedule(id, {
    bed_time: '22:00', wake_time: '07:30', today_date: '2026-12-29',
    today_bed_at: at('22:00', '2026-12-28'), today_wake_at: at('07:20'),
    is_sleeping: 1, goodmorning_sent_for_date: '2026-12-29',
  });
  runSleepTick(new Date(at('07:25')));
  const row = db.getSleepRow(id);
  assert.equal(row.is_sleeping, 0);
  assert.equal(row.today_bed_at, at('22:45'));
  assert.equal(row.today_wake_at, at('07:40', '2026-12-30'));
});

test('date idle, absolute duration, Shanghai cutoff and natural ends', () => {
  const id = companion();
  for (const [hm, age, idle, expired] of [
    ['19:00', 9, 8, false], ['19:00', 9, 9, true], ['19:00', 12, 1, false],
    ['19:00', 13, 1, true], ['04:59', 6, 1, false], ['05:00', 6, 1, true],
  ]) {
    const now = new Date(at(hm));
    const session = db.createDateSession(id, { started_at: new Date(now - age * hour).toISOString() });
    sql.prepare('UPDATE companion_date_sessions SET updated_at = ? WHERE id = ?')
      .run(new Date(now - idle * hour).toISOString().slice(0, 19).replace('T', ' '), session.id);
    assert.equal(dates.getFreshActiveDateSession(id, { now }) === null, expired);
    if (expired) {
      assert.equal(sql.prepare('SELECT status FROM companion_date_sessions WHERE id = ?').get(session.id).status, 'abandoned');
      assert.equal(sql.prepare('SELECT current_scene FROM companions WHERE id = ?').get(id).current_scene, '日常');
    }
  }
  for (const text of '到家了 回去了 结束约会 先散了 各自回家 改天再逛 晚安 睡了 早安'.split(' ')) {
    assert.equal(dates.detectDateModeSignal(text, { hasActiveSession: true }).action, 'end');
  }
});

test('empty emotion upsert, media length, jealousy and night energy', () => {
  const id = companion();
  const initial = db.upsertEmotionState(id, {});
  assert.equal(initial.companion_id, id);
  assert.deepEqual(db.upsertEmotionState(id, null), initial);
  const prefix = '[他发了一张图片 前任' + '啊'.repeat(110) + '][他发了一段 3 秒语音][视频][照片][表情]';
  assert.equal(emotion.stripSystemMediaPrefixes(prefix + ' 她和他 '), '她和他');
  const update = text => emotion.updateEmotionFromUserMessage(companion(), initial, text, { now: at('00:30'), shortGapMs: 100 });
  const neutral = update(prefix + '她和他');
  assert.equal(neutral.possessiveness, initial.possessiveness);
  assert.ok(neutral.patience < initial.patience);
  assert.ok(neutral.energy < initial.energy);
  for (const phrase of ['别的女生', '别的男生', '前任', '新欢', '陪别人', '小姐姐']) {
    assert.ok(update(prefix + phrase).possessiveness > initial.possessiveness);
  }
});

test('photo descriptions and system hints cannot trigger jealousy', () => {
  const initial = db.upsertEmotionState(companion());
  for (const tag of ['你和他的合照', '你本人的参考照/头像', '你的照片']) {
    const photo = '[他发了一张' + tag + '，画面内容：前任 她]';
    assert.equal(emotion.stripSystemMediaPrefixes(photo), '');
    assert.equal(emotion.updateEmotionFromUserMessage(companion(), initial, photo).possessiveness, initial.possessiveness);
  }
  assert.equal(emotion.stripSystemMediaPrefixes('[系统提示：他发了一段语音，但内容为空]'), '');
});

test('voice preserves speech for gratitude, jealousy and message length', () => {
  const initial = db.upsertEmotionState(companion());
  for (const voice of [
    '[他发了一段 ? 秒语音（情绪：开心），内容：谢谢前任]',
    '[他发了一段 5 秒语音，内容：谢谢前任]',
    '[他发了一段 5 秒语音（情绪：开心，语气：平和），内容：谢谢前任]',
  ]) {
    assert.equal(emotion.stripSystemMediaPrefixes(voice), '谢谢前任');
    const result = emotion.updateEmotionFromUserMessage(companion(), initial, voice, { shortGapMs: 100 });
    assert.ok(result.gratitude > initial.gratitude);
    assert.ok(result.possessiveness > initial.possessiveness);
    assert.ok(result.patience < initial.patience);
  }
});

test('letter verification follows dynamic environment and data file', () => {
  delete process.env.AUTH_SECRET;
  const secret = 'a'.repeat(48);
  const folder = mkdtempSync(join(dir, 'auth-'));
  process.env.XIYU_DATA_DIR = folder;
  writeFileSync(join(folder, '.auth-secret'), secret);
  const key = createHmac('sha256', secret).update('xiyu-offline-letter-v1').digest();
  const signature = createHmac('sha256', key).update('1\nnow\nhello').digest('hex');
  const verify = () => verifyLetterSignature({ companionId: 1, issued: 'now', body: 'hello', signature });
  assert.equal(verify(), true);
  process.env.AUTH_SECRET = 'b'.repeat(32);
  assert.equal(verify(), false);
  delete process.env.AUTH_SECRET;
  assert.equal(resolveAuthSecret(), secret);
  writeFileSync(join(folder, '.auth-secret'), 'c'.repeat(32));
  assert.equal(verify(), false);
});

test('period follows Shanghai midnight, events and capsules accept UTC and offsets', () => {
  const midnight = at('00:00');
  const before = life.periodWindowToday(1, midnight - 1);
  assert.equal(life.periodWindowToday(1, midnight).dayIndex, (before.dayIndex + 1) % before.cycleLength);
  assert.equal(life.phaseForElapsed('period', midnight - 24 * hour - 1, null, midnight), 'menstrual');
  assert.equal(eventDateKey('bad'), null);
  for (const raw of ['2026-12-28 16:00:00', '2026-12-28T16:00:00Z', '2026-12-29T01:00:00+0900', midnight]) {
    assert.equal(eventDateKey(raw), '2026-12-29');
  }
  for (const created_at of [midnight / 1000, midnight, '2026-12-28 16:00:00']) {
    assert.match(buildReactionPrompt({}, { created_at }, {}), /2026-12-29/);
  }
});

test('Shanghai 03:40 locks the learned schedule', () => {
  const id = companion();
  const samples = Array.from({ length: 7 }, (_, i) => ({
    date: time.addDaysShanghai('2026-12-21', i), first_msg: '07:40', last_msg: '23:00',
  }));
  db.upsertSleepSchedule(id, {
    observed_samples_json: JSON.stringify(samples), goodnight_sent_for_date: '2026-12-28',
  });
  runSleepTick(new Date(at('03:39')));
  assert.equal(db.getSleepRow(id).learn_state, 'observing');
  runSleepTick(new Date(at('03:40')));
  assert.equal(db.getSleepRow(id).learn_state, 'locked');
});

test('runtime and compose configure Shanghai time and sticker storage', () => {
  const docker = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  assert.match(docker, /FROM .* AS runtime[\s\S]*TZ=Asia\/Shanghai/);
  assert.match(docker, /mkdir -p .*\/app\/assets\/stickers/);
  assert.match(docker, /chown -R xiyu:xiyu .*\/app\/assets\/stickers/);
  assert.match(compose, /- TZ=Asia\/Shanghai/);
  assert.ok(compose.includes('- ./assets/stickers:/app/assets/stickers'));
});

test('existing sleep rows migrate with no active override', async () => {
  const id = companion();
  db.upsertSleepSchedule(id, { bed_time: '22:15' });
  sql.exec('ALTER TABLE companion_sleep_schedule DROP COLUMN awake_override_until');
  const reopened = await import('../src/db.mjs?migration-check');
  try {
    const row = reopened.getSleepRow(id);
    assert.equal(row.bed_time, '22:15');
    assert.equal(row.awake_override_until, 0);
  } finally {
    reopened.getDb().close();
  }
});
