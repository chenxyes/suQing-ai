import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'suqing-ilink-retry-'));
process.env.DB_PATH = join(tmpDir, 'test.db');
process.env.LOG_DIR = join(tmpDir, 'logs');
process.env.LOG_LEVEL = 'error';

process.env.ILINK_SEND_RATE_LIMIT = '1';
const { sendMessage, sendMessageItem, sendMessageItemDetailed, rememberContextToken, readLegacyCredentials } = await import('../src/ilink.mjs');

let handler = null;
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const bodyText = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try { body = bodyText ? JSON.parse(bodyText) : {}; } catch { /* ignore */ }
    handler(req, res, body);
  });
});

let db;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const retryOpts = { _retryDelaysMs: [10, 20] };

  // 1. sendMessage: 2 transient network drops -> 3rd attempt succeeds, same client_id across all 3
  {
    const clientIds = [];
    handler = (req, res, body) => {
      clientIds.push(body?.msg?.client_id);
      if (clientIds.length <= 2) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ret: 0, errcode: 0 }));
    };
    const ok = await sendMessage(
      { baseUrl, token: 'tok-1', botId: 'bot-retry-ok' },
      { to_user_id: 'wx-user-1', context_token: 'ctx-1' },
      'hello',
      retryOpts,
    );
    assert.equal(ok, true, 'sendMessage should succeed after 2 transient drops');
    assert.equal(clientIds.length, 3, 'sendMessage should perform 1 initial + 2 retries');
    assert.ok(clientIds[0] && clientIds.every(id => id === clientIds[0]), 'all retry attempts must reuse the same client_id');
  }

  // 2. sendMessage: 3 consecutive socket drops -> returns false after 3 total attempts, same client_id
  {
    const clientIds = [];
    handler = (req, res, body) => {
      clientIds.push(body?.msg?.client_id);
      req.socket.destroy();
    };
    const ok = await sendMessage(
      { baseUrl, token: 'tok-2', botId: 'bot-retry-fail' },
      { to_user_id: 'wx-user-2', context_token: 'ctx-2' },
      'hello fail',
      retryOpts,
    );
    assert.equal(ok, false, 'sendMessage should return false after exhausting retries');
    assert.equal(clientIds.length, 3, 'sendMessage should stop after 1 initial + 2 retries');
    assert.ok(clientIds[0] && clientIds.every(id => id === clientIds[0]), 'exhausted retries must reuse the same client_id');
  }

  // 3. sendMessage: HTTP 200 business error -> must NOT retry
  {
    const clientIds = [];
    handler = (req, res, body) => {
      clientIds.push(body?.msg?.client_id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ret: -1, errcode: 40001, errmsg: 'invalid' }));
    };
    const ok = await sendMessage(
      { baseUrl, token: 'tok-3', botId: 'bot-biz-err' },
      { to_user_id: 'wx-user-3', context_token: 'ctx-3' },
      'hello biz error',
      retryOpts,
    );
    assert.equal(ok, false, 'sendMessage should return false on business error');
    assert.equal(clientIds.length, 1, 'business error must not be retried');
  }

  // 4. sendMessageItem: 1 transient network drop -> 2nd attempt succeeds, same client_id
  {
    const clientIds = [];
    handler = (req, res, body) => {
      clientIds.push(body?.msg?.client_id);
      if (clientIds.length === 1) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ret: 0 }));
    };
    const ok = await sendMessageItem(
      { baseUrl, token: 'tok-4', botId: 'bot-item-retry' },
      'wx-user-4',
      { type: 2, image_item: { media: { url: 'https://example.com/a.jpg' } } },
      'ctx-4',
      retryOpts,
    );
    assert.equal(ok, true, 'sendMessageItem should succeed after transient network drop');
    assert.equal(clientIds.length, 2, 'sendMessageItem should retry once and succeed');
    assert.ok(clientIds[0] && clientIds[0] === clientIds[1], 'sendMessageItem retries must reuse the same client_id');
  }

  // The expired-token retry must reuse the client ID and consume a single quota slot.
  {
    const ctx = { baseUrl, token: 'tok-5', botId: 'bot-item-context' };
    const messages = [];
    rememberContextToken(ctx.botId, 'wx-user-5', 'current');
    handler = (req, res, body) => {
      messages.push(body.msg);
      res.end(JSON.stringify(body.msg.context_token === 'current'
        ? { ret: 0, errcode: 0 }
        : { ret: -1, errcode: 1, errmsg: 'context_token expired' }));
    };
    const send = () => sendMessageItemDetailed(ctx, 'wx-user-5', { type: 2 }, 'old', { _allowQueue: false });
    const result = await send();
    assert.deepEqual(messages.map(m => m.context_token), ['old', 'current']);
    assert.ok(result.clientId && messages.every(m => m.client_id === result.clientId));
    assert.deepEqual(result, { ok: true, status: 'accepted', clientId: result.clientId, httpStatus: 200, errcode: 0, error: null });
    assert.equal((await send()).status, 'rate_limited');
    assert.equal((await sendMessageItemDetailed(ctx, 'wx-user-5', { type: 2 }, 'current')).status, 'queued');
    assert.equal(await sendMessageItem(ctx, 'wx-user-5', { type: 2 }, 'current'), true);
    assert.equal(messages.length, 2);
  }

  for (const [httpStatus, status] of [[429, 'rate_limited'], [200, 'failed']]) {
    handler = (req, res) => {
      res.writeHead(httpStatus);
      res.end(JSON.stringify({ ret: -1, errcode: 1234, errmsg: 'denied' }));
    };
    const result = await sendMessageItemDetailed({ baseUrl, token: 'tok', botId: 'bot-' + status }, 'wx-user', { type: 2 }, 'valid');
    assert.equal(result.status, status);
    assert.equal(result.ok, false);
    assert.equal(result.httpStatus, httpStatus);
    assert.equal(result.errcode, 1234);
  }

  // 5. readLegacyCredentials: directory path returns null without throwing EISDIR; valid file parses cleanly
  {
    const credDir = join(tmpDir, 'cred-dir');
    mkdirSync(credDir, { recursive: true });
    assert.equal(readLegacyCredentials(credDir), null, 'directory credentials path must return null');

    const credFile = join(tmpDir, 'cred.json');
    writeFileSync(credFile, JSON.stringify({
      bot_token: 'legacy-tok',
      ilink_bot_id: 'legacy-bot',
      ilink_user_id: 'legacy-user',
      baseurl: 'https://ilinkai.weixin.qq.com/',
    }), 'utf8');
    const parsed = readLegacyCredentials(credFile);
    assert.deepEqual(parsed, {
      token: 'legacy-tok',
      botId: 'legacy-bot',
      userId: 'legacy-user',
      baseUrl: 'https://ilinkai.weixin.qq.com',
      savedAt: null,
    });
  }

  const database = await import('../src/db.mjs');
  db = database.getDb();
  console.log('ilink retry & credentials guard: all assertions passed');
} finally {
  db?.close();
  await new Promise(resolve => server.close(resolve));
  rmSync(tmpDir, { recursive: true, force: true });
}
