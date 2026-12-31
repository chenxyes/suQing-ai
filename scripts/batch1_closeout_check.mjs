import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import express from 'express';
import { parseDbTimestampMs } from '../src/utils/time.mjs';

const temp = mkdtempSync(join(tmpdir(), 'batch1-'));
Object.assign(process.env, {
  DB_PATH: join(temp, 'test.sqlite'), LOG_DIR: join(temp, 'logs'),
  AUTH_SECRET: 'closeout-test-only-'.repeat(4), SINGLE_USER: 'false', HOSTED_MODE: 'false',
});
const { getDb, createUserAccount, persistContextToken, getPersistedContextTokenStatus: stored } = await import('../src/db.mjs');
const { rememberContextToken, getContextTokenWindowStatus: status } = await import('../src/ilink.mjs');
const db = getDb();
after(() => {
  db.close();
  rmSync(temp, { recursive: true, force: true });
});
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const secret = 'raw-token-must-stay-private';
const day = 86400000;

test('window metadata uses freshest timestamp and includes exact cutoff', t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const closed = { open: false, updatedAt: null, expiresAt: null };
  assert.deepEqual(stored('', 'u'), closed);
  assert.deepEqual(stored('b', 'u'), closed);
  assert.deepEqual(status('b', 'u'), { open: false, expiresAt: null });
  persistContextToken('b', 'u', secret);
  const update = db.prepare("UPDATE ilink_context_tokens SET updated_at=? WHERE bot_id='b'");
  const fresh = { open: true, expiresAt: new Date(now + day).toISOString() };
  assert.deepEqual(stored('b', 'u'), { ...fresh, updatedAt: now });
  assert.deepEqual(status('b', 'u'), fresh);
  update.run('bad');
  assert.deepEqual(stored('b', 'u'), closed);
  update.run(now - day);
  assert.equal(status('b', 'u').open, true);
  assert.equal(stored('b', 'u').open, true);
  update.run(now - day - 1);
  const expired = { open: false, expiresAt: new Date(now - 1).toISOString() };
  assert.deepEqual(status('b', 'u'), expired);
  assert.deepEqual(stored('b', 'u'), { ...expired, updatedAt: now - day - 1 });
  rememberContextToken('b', 'u', secret);
  update.run(now - day - 1);
  assert.deepEqual(status('b', 'u'), fresh);
  update.run(now + 1);
  assert.equal(status('b', 'u').expiresAt, new Date(now + day + 1).toISOString());
  db.transaction(() => {
    db.exec('ALTER TABLE ilink_context_tokens RENAME TO unavailable');
    try { assert.deepEqual(status('b', 'u'), fresh); }
    finally { db.exec('ALTER TABLE unavailable RENAME TO ilink_context_tokens'); }
  })();
});

test('owned status handler reports active binding and fallback without token', async t => {
  // Capture the registered Express handler without starting listeners or weather jobs.
  const factory = t.mock.method(express, 'Router');
  await import('../src/api.mjs');
  const route = factory.mock.calls.flatMap(call => call.result.stack)
    .find(layer => layer.route?.path === '/companions/:id/status').route;
  const handler = route.stack.at(-1).handle;
  const user = createUserAccount({ username: 'fixture', email: 'test@example.org', passwordHash: 'unused' });
  db.prepare("INSERT INTO users(id,wechat_user_id) VALUES (?, 'legacy')").run(user.id);
  const id = db.prepare("INSERT INTO companions(user_id,bot_id,name,proactive_unanswered) VALUES (?, 'old', '测试', 3)").run(user.id).lastInsertRowid;
  const request = () => handler({ params: { id }, authUser: user }, {
    status(code) { assert.equal(code, 200); return this; },
    json(body) { assert.ok(!JSON.stringify(body).includes(secret)); return body.data; },
  });
  assert.equal(request().wechat_window_open, false);
  assert.equal(request().wechat_window_expires_at, null);
  persistContextToken('old', 'legacy', secret);
  assert.equal(request().wechat_window_open, true);
  db.prepare("INSERT INTO wechat_accounts(account_id,companion_id,bot_id,bot_token,wechat_user_id) VALUES (?,?,'active',?,'wx')").run(user.id, id, secret);
  assert.equal(request().wechat_window_open, false);
  persistContextToken('active', 'wx', secret);
  const data = request();
  assert.equal(data.wechat_window_open, true);
  assert.equal(data.wechat_window_expires_at, stored('active', 'wx').expiresAt);
  assert.equal(data.proactive_unanswered, 3);
});

for (const [failure, success] of [['skipped', 'sent'], ['throw', 'partial']]) {
  test('lastcall cooldown: ' + failure + ' → ' + success, async t => {
    const source = read('../src/proactive.mjs');
    const parse = t.mock.fn(parseDbTimestampMs);
    const mark = t.mock.fn();
    const send = t.mock.fn(async () => success);
    send.mock.mockImplementationOnce(async () => {
      if (failure === 'throw') throw new Error('fixture');
      return failure;
    });
    const { dispatch, backoff } = vm.runInNewContext(
      source.slice(source.indexOf('const LASTCALL_MIN_H'), source.indexOf('export function startProactiveScheduler')).replace('export ', '') +
      source.slice(source.indexOf('const _lastcallBackoffUntil'), source.indexOf('async function dispatchDueReminder')) +
      '({dispatch: dispatchWindowLastCall, backoff: _lastcallBackoffUntil})',
      { parseDbTimestampMs: parse, sendProactiveMessageGuarded: send, markWindowLastCallSent: mark, log() {} });
    const c = { id: 7, last_user_reply_at: '2026-12-28 00:00:00' };
    const run = ms => dispatch(c, {}, new Date(Date.parse('2026-12-28T22:00:00Z') + ms));
    assert.equal(await run(-7200000), 'not_due');
    assert.equal(await run(0), failure === 'throw' ? 'failed' : failure);
    assert.equal(parse.mock.calls[0].arguments[0], c.last_user_reply_at);
    assert.equal(await run(1799999), 'backoff');
    assert.equal(send.mock.callCount(), 1);
    assert.equal(mark.mock.callCount(), 0);
    assert.equal(await run(1800000), success);
    assert.equal(mark.mock.callCount(), 1);
    assert.equal(backoff.has(c.id), false);
  });
}

test('lint and P0 run time hygiene', () => {
  const { scripts } = JSON.parse(read('../package.json'));
  assert.match(scripts.lint, /&& npm run check:time$/);
  assert.equal(scripts['check:time'], 'node scripts/check_time_hygiene.mjs');
  assert.match(read('./p0_regression_check.mjs'), /execFileSync\(process.execPath, .*check_time_hygiene\.mjs/);
  execFileSync(process.execPath, ['scripts/check_time_hygiene.mjs'], { cwd: new URL('../', import.meta.url) });
});
