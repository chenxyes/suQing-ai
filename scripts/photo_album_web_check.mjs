/** 本地 HTTP 验收 Web 试穿与约会合影入口。保留认证、持久化和实际衣橱流程，只替换外部模型。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import express from 'express';
import sharp from 'sharp';

const root = mkdtempSync(join(tmpdir(), 'album-web-'));
Object.assign(process.env, {
  DB_PATH: join(root, 'test.db'), LOG_DIR: join(root, 'logs'), LOG_LEVEL: 'error',
  AUTH_SECRET: 'album-test-secret-'.repeat(4), AUTH_MODE: 'local', HOSTED_MODE: 'false',
  WEATHER_LIVE_ENABLED: '0', PHOTO_VISUAL_IDENTITY_DIR: join(root, 'visuals'),
  PHOTO_VISUAL_IDENTITY_ENABLED: '0', R2_ENDPOINT: '', IMAGE_PROVIDER: 'openrouter',
  OPENROUTER_API_KEY: 'fixture', IMAGE_BEAUTIFY_ENABLED: 'false',
});
let db, server;
try {
  const dao = await import('../src/db.mjs');
  db = dao.getDb();
  db.exec(`
    INSERT INTO users (id, wechat_user_id) VALUES (1, 'web-test');
    INSERT INTO companions (id, user_id, bot_id) VALUES (1, 1, 'bot');
    INSERT INTO wechat_accounts (bot_id, bot_token, wechat_user_id, companion_id) VALUES ('bot', 'token', 'web-test', 1);
  `);
  const png = await sharp({ create: { width: 160, height: 200, channels: 3, background: '#bc9' } }).png().toBuffer();
  const sourceImagePath = join(root, 'shirt.png');
  writeFileSync(sourceImagePath, png);
  const shirt = dao.createWardrobeItem({ companionId: 1, name: '针织衫', slot: 'top', sourceImagePath, status: 'wearing' });
  const request = globalThis.fetch;
  let generations = 0;
  mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).startsWith('data:image/')) return request(url);
    if (url !== 'https://openrouter.ai/api/v1/chat/completions' || !JSON.parse(options.body).modalities?.includes('image')) {
      throw new Error('offline');
    }
    generations++;
    return Response.json({ choices: [{ message: { images: ['data:image/png;base64,' + png.toString('base64')] } }] });
  });
  const listen = express.application.listen;
  mock.method(express.application, 'listen', function () {
    server = listen.call(this, 0, '127.0.0.1');
    return server;
  });
  const { signToken } = await import('../src/auth.mjs');
  const { startApiServer } = await import('../src/api.mjs');
  startApiServer();
  await once(server, 'listening');
  async function post(route, body, section = 'wardrobe') {
    const res = await request(`http://127.0.0.1:${server.address().port}/api/companions/1/${section}/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + signToken({ id: 1 }) },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    assert.equal(res.status, 200, JSON.stringify(json));
    return json.data;
  }

  const photos = () => db.prepare('SELECT * FROM companion_photo_album ORDER BY rowid').all();
  await post('stylist-pick', { allow_presets: false, auto_tryon: false });
  assert.equal(photos().length, 0);
  for (const [route, body, kind] of [
    [shirt.id + '/tryon', { compose_with_wearing: false }, 'wardrobe_tryon'],
    ['outfit-tryon', { item_ids: [shirt.id] }, 'wardrobe_tryon'],
    ['stylist-pick', { allow_presets: false }, 'today_ootd'],
  ]) {
    const result = await post(route, body);
    assert.ok(result.tryon_image_url || result.image_url, JSON.stringify(result));
    const row = photos().at(-1);
    assert.equal(row?.generation_status, 'ready', route);
    assert.equal(row.kind, kind);
    assert.equal(row.source_channel, 'web');
    assert.equal(row.auto_send, 0);
    assert.equal(row.recipient_id, '');
    assert.equal(row.bot_id, '');
    assert.equal(row.combo_key, String(shirt.id));
    assert.equal(row.file_path, dao.getWardrobeItem(1, shirt.id).tryon_image_path);
    assert.deepEqual(readFileSync(row.file_path), png);
  }
  const { startDateSession } = await import('../src/date_mode.mjs');
  startDateSession(1, { activityType: 'shopping' });
  await post('photo', {}, 'date-mode');
  await post('cyber-photo', { image: 'data:image/png;base64,' + png.toString('base64') }, 'date-mode');
  for (const row of photos().slice(3)) {
    assert.equal(row.kind, 'date_photo');
    assert.equal(row.source_channel, 'web');
    assert.equal(row.auto_send, 0);
    assert.deepEqual(readFileSync(row.file_path), png);
  }
  assert.equal(generations, 5);
  assert.equal(photos().length, 5);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companion_photo_log').get().n, 5);
  assert.equal(new Set(photos().map(p => p.file_path)).size, 5);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companion_photo_deliveries').get().n, 0);
  console.log('photo_album_web_check: five Web routes persisted independent originals without WeChat delivery');
} finally {
  mock.restoreAll();
  if (server) await new Promise(resolve => server.close(resolve));
  db?.close();
  rmSync(root, { recursive: true, force: true });
}
