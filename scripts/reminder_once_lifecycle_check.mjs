import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import {
  shanghaiDateKey, shanghaiParts, addDaysShanghai, addCalendarYearShanghai,
  isValidCalendarYmd, parseDbTimestampMs,
} from '../src/utils/time.mjs';

const dir = mkdtempSync(join(tmpdir(), 'reminder-check-'));
process.env.DB_PATH = join(dir, 'fixture.db');
const db = await import('../src/db.mjs');
const sql = db.getDb();
after(() => {
  sql.close();
  rmSync(dir, { recursive: true, force: true });
});

const today = shanghaiDateKey();
const tomorrow = addDaysShanghai(today, 1);
const yesterday = addDaysShanghai(today, -1);
const companion = () => sql.prepare("INSERT INTO companions(bot_id) VALUES ('fixture')").run().lastInsertRowid;
const create = (id, fields = {}) => db.createReminder(id, {
  title: 'fixture', date: today, reminder_type: 'custom', ...fields,
});
const unanswered = id => sql.prepare('SELECT proactive_unanswered AS n FROM companions WHERE id = ?').get(id).n;

test('Shanghai midnight, leap years and timestamp formats', () => {
  const ms = Date.parse('2024-02-28T16:00:00Z');
  for (const raw of [ms, '2024-02-28 16:00:00', '2024-02-28T16:00:00Z', '2024-02-29T00:00:00+08:00', '2024-02-29T00:00:00+0800']) {
    assert.equal(parseDbTimestampMs(raw), ms);
  }
  for (const raw of [null, {}, Infinity, 'bad']) assert.ok(Number.isNaN(parseDbTimestampMs(raw)));
  assert.equal(shanghaiParts(ms).hour, 0);
  assert.equal(shanghaiDateKey(ms), '2024-02-29');
  assert.equal(addDaysShanghai('2024-02-28', 2), '2024-03-01');
  assert.equal(addCalendarYearShanghai('2023-03-01'), '2024-03-01');
  assert.equal(addCalendarYearShanghai('2024-02-29'), '2025-02-28');
  assert.ok(isValidCalendarYmd('2000-02-29'));
  for (const date of ['1900-02-29', '2026-00-01', '2026-13-01', '2026-1-01', '2026-02-31', '2025-02-29']) {
    assert.equal(isValidCalendarYmd(date), false);
    assert.throws(() => create(1, { date }), { code: 'VALIDATION' });
  }
  assert.throws(() => create(1, { source_kind: 'other' }), { code: 'VALIDATION' });
});

test('trim padded dates before calendar validation on create and update', () => {
  const id = companion();
  const row = create(id, { date: ' 2026-12-30 ' });
  assert.equal(row.date, '2026-12-30');
  assert.equal(db.updateReminder(id, row.id, { date: ' 2026-12-31 ' }).date, '2026-12-31');
  assert.throws(() => create(id, { date: ' 2026-02-31 ' }), { code: 'VALIDATION' });
});

test('milestones use Shanghai creation date, skip past dates and tag system rows', () => {
  const id = companion();
  db.ensureRelationshipReminders({ id, created_at: '2095-02-28 16:00:00' });
  assert.deepEqual(db.getReminders(id).map(r => [r.date, r.source_kind]), [
    ['2095-06-09', 'system_milestone'], ['2096-03-01', 'system_milestone'],
  ]);
  const older = companion();
  const created = addDaysShanghai(today, -101);
  db.ensureRelationshipReminders({ id: older, created_at: created + 'T00:00:00+08:00' });
  assert.deepEqual(db.getReminders(older).map(r => r.date), [addCalendarYearShanghai(created)]);
});

test('once confirmation disables, rejects duplicates and preserves title-only trigger history', () => {
  const id = companion();
  const row = create(id);
  assert.equal(row.source_kind, 'user');
  assert.equal(db.getDueReminders(id).length, 1);
  assert.equal(db.markRemindersTriggered(id, [row]), 1);
  const done = db.getReminderById(id, row.id);
  assert.equal(done.enabled, false);
  assert.equal(done.version, 2);
  assert.equal(db.getDueReminders(id).length, 0);
  assert.equal(db.getDueReminders(id, tomorrow).length, 0);
  assert.equal(db.markRemindersTriggered(id, [row, row.id]), 0);
  const edit = db.updateReminder(id, row.id, { title: 'changed' });
  assert.equal(edit.version, 3);
  assert.ok(edit.last_triggered_at);
  assert.equal(edit.last_triggered_at, done.last_triggered_at);
  const moved = db.updateReminder(id, row.id, { date: tomorrow, enabled: true });
  assert.equal(moved.last_triggered_at, null);
  assert.deepEqual(db.getDueReminders(id, tomorrow), [moved]);
  assert.equal(db.markRemindersTriggered(id, [moved.id, moved.id], tomorrow), 1);
  assert.equal(db.updateReminder(id, row.id, { enabled: true }).last_triggered_at, null);
});

test('immediate edit and date races reject stale confirmations', () => {
  const id = companion();
  const row = create(id);
  const edited = db.updateReminder(id, row.id, { title: 'new' });
  assert.equal(edited.version, row.version + 1);
  assert.equal(db.markRemindersTriggered(id, [row, { ...edited, date: tomorrow }]), 0);
  assert.deepEqual(db.getDueReminders(id), [edited]);
  const moved = db.updateReminder(id, row.id, { date: tomorrow, last_triggered_at: yesterday });
  assert.equal(moved.last_triggered_at, yesterday);
  assert.equal(db.getDueReminders(id, tomorrow).length, 0);
  assert.equal(db.markRemindersTriggered(id, [edited]), 0);
});

test('yearly start, leap-day fallback and duplicate confirmation', () => {
  const id = companion();
  create(id, { repeat_rule: 'yearly', date: '2030-12-29' });
  const leap = create(id, { repeat_rule: 'yearly', date: '2024-02-29' });
  const due = date => db.getDueReminders(id, date).length;
  assert.equal(due('2026-12-29'), 0);
  assert.equal(due('2025-02-28'), 1);
  assert.equal(db.markRemindersTriggered(id, [leap, leap.id], '2025-02-28'), 1);
  assert.equal(due('2025-02-28'), 0);
  assert.equal(due('2028-02-28'), 0);
  assert.equal(due('2028-02-29'), 1);
});

const source = readFileSync(new URL('../src/proactive.mjs', import.meta.url), 'utf8');
function section(start, end) {
  const i = source.indexOf(start);
  const j = source.indexOf(end, i);
  assert.ok(i >= 0 && j > i);
  return source.slice(i, j);
}

test('one dispatch, per-version backoff, no throttle penalty and partial confirmation', async () => {
  const id = companion();
  const second = create(id);
  const first = create(id);
  const attempts = [];
  let nowMs = 1_000;
  const outcomes = ['throttled', 'inflight', 'failed', 'partial', 'failed', 'sent'];
  const run = vm.runInNewContext(section('const _reminderBackoffUntil', 'async function tick(') + 'dispatchDueReminder', {
    Date: { now: () => nowMs },
    getDueReminders: db.getDueReminders, markRemindersTriggered: db.markRemindersTriggered,
    sendProactiveMessageGuarded(c, kind, account, opts) {
      assert.equal(kind, 'reminder');
      assert.equal(opts.reminders.length, 1);
      attempts.push(opts.reminders[0].id);
      return outcomes.shift();
    },
  });
  for (let i = 0; i < 4; i++) await run({ id }, {}, today);
  assert.deepEqual(attempts, [first.id, first.id, first.id, second.id]);
  assert.deepEqual(db.getDueReminders(id), [first]);
  nowMs += 15 * 60_000 - 1;
  await run({ id }, {}, today);
  assert.equal(attempts.length, 4);
  nowMs++;
  await run({ id }, {}, today);
  assert.equal(attempts[4], first.id, 'direct dispatch retries exactly at expiry without tick cleanup');
  db.updateReminder(id, first.id, { title: 'new version' });
  await run({ id }, {}, today);
  assert.equal(db.getDueReminders(id).length, 0);
});

test('sender isolates time context and only normal delivery increments unanswered', async () => {
  const id = companion();
  const c = { id, wechat_user_id: 'fixture' };
  const reminders = [create(id)];
  const stop = new Error('stop before generation');
  let seen;
  const { sendProactiveMessage, deliverProactiveText } = vm.runInNewContext(
    section('async function sendProactiveMessage(', '\nexport async function') + '\n({ sendProactiveMessage, deliverProactiveText })', {
      recallContextToken: () => 'fixture', getUserProfileForRecall: () => ({}),
      buildTimeContext(_profile, rows) { seen = rows; throw stop; },
      scrubFabricatedIllness: x => x, scrubPeriodDisclosure: x => x, reviewPressureTail: x => x,
      classifyIntent: () => 'other', topicKey: () => '', recentIntentEvents: () => [], trailingAckStreak: () => 0,
      isIntentCooled: () => ({ cooled: false }), splitReplySegments: x => [x],
      dedupSegments: kept => ({ kept, dropped: [] }), parseStickerMarkers: text => ({ text, stickers: [] }),
      sendTextMessage: async () => true, saveMessage() {}, saveConversationTurn() {}, log() {},
      bumpProactiveUnanswered: db.bumpProactiveUnanswered,
    });
  for (const kind of ['reminder', 'lastcall', 'normal']) {
    await assert.rejects(sendProactiveMessage(c, kind, { bot_token: 'fixture' }, { reminders }), e => e === stop);
    assert.deepEqual([...seen], kind === 'reminder' ? reminders : []);
    const result = await deliverProactiveText(c, {}, { kind, reply: 'hello', history: [], recentTurns: [] });
    assert.equal(result.status, 'sent');
    assert.equal(unanswered(id), kind === 'normal' ? 1 : 0);
  }
});

test('legacy migration recovers rescheduled personal once rows exactly once', async t => {
  const id = companion();
  db.bumpProactiveUnanswered(id);
  const milestone = { reminder_type: 'anniversary', title: '认识 100 天 💕' };
  const expired = create(id, { ...milestone, date: yesterday });
  const triggered = create(id, { ...milestone, title: '在一起一周年 🎉', last_triggered_at: today });
  const future = create(id, { date: tomorrow, last_triggered_at: yesterday });
  const movedToday = create(id, { last_triggered_at: yesterday });
  // Shanghai 00:30, 07:30, 07:59, 08:00 and 23:30 paired with legacy UTC clocks.
  const hybrid = ['16:30:00', '23:30:00', '23:59:00', '00:00:00', '15:30:00']
    .map(time => create(id, { last_triggered_at: yesterday + ' ' + time }));
  const rescheduled = [movedToday, future, ...hybrid,
    create(id, { date: tomorrow, last_triggered_at: '2025-12-31 23:59:00' }),
    create(id, { date: tomorrow, last_triggered_at: '2025-12-31T16:30:00Z' }),
  ];
  const midnight = create(id, { last_triggered_at: yesterday + 'T16:30:00Z' });
  const ambiguous = [
    create(id, { last_triggered_at: today + 'T07:30:00' }),
    create(id, { last_triggered_at: 'invalid' }),
    create(id, { date: tomorrow, last_triggered_at: tomorrow }),
    create(id, { ...milestone, date: tomorrow, last_triggered_at: yesterday }),
    create(id, { date: tomorrow, last_triggered_at: 'invalid' }),
  ];
  const custom = create(id, { date: tomorrow });
  const overdue = create(id, { date: yesterday });
  sql.exec('ALTER TABLE companion_reminders DROP COLUMN version; ALTER TABLE companion_reminders DROP COLUMN source_kind');
  const warnings = [];
  t.mock.method(console, 'warn', msg => warnings.push(msg));
  for (const pass of [1, 2]) {
    warnings.length = 0;
    const migrated = await import('../src/db.mjs?migration=' + pass);
    const row = r => migrated.getReminderById(id, r.id);
    try {
      for (const r of [expired, triggered]) {
        assert.equal(row(r).source_kind, 'system_milestone');
        assert.equal(row(r).enabled, false);
      }
      for (const r of [custom, future, overdue]) assert.equal(row(r).enabled, true);
      const due = day => migrated.getDueReminders(id, day).map(r => r.id);
      assert.equal(row(midnight).enabled, false);
      assert.equal(row(midnight).last_triggered_at, midnight.last_triggered_at);
      for (const day of [today, tomorrow]) {
        assert.deepEqual(due(day).sort(), [...rescheduled, custom].filter(r => r.date === day).map(r => r.id).sort());
      }
      for (const r of ambiguous) {
        assert.equal(row(r).enabled, true);
        assert.equal(row(r).last_triggered_at, r.last_triggered_at);
        assert.ok(warnings.some(msg => msg.startsWith('[Reminder] future once requires manual review id=' + r.id + ' ')));
      }
      for (const r of rescheduled) {
        const recovered = row(r);
        assert.equal(recovered.enabled, true);
        assert.equal(recovered.last_triggered_at, null);
        assert.equal(recovered.version, 2);
        if (pass === 2) {
          assert.equal(migrated.markRemindersTriggered(id, [{ ...recovered, version: 1 }], r.date), 0);
          assert.equal(migrated.markRemindersTriggered(id, [recovered], r.date), 1);
          assert.match(row(r).last_triggered_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/);
          assert.ok(row(r).last_triggered_at.startsWith(r.date));
          assert.equal(row(r).enabled, false);
          assert.ok(!due(r.date).includes(r.id));
          assert.equal(migrated.markRemindersTriggered(id, [recovered], r.date), 0);
        }
      }
      assert.equal(unanswered(id), 1);
    } finally {
      migrated.getDb().close();
    }
  }
});
