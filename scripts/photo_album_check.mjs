/** 相册离线验收：真实 SQLite、Sharp、衣橱与投递流程，仅替换模型、时钟和外部网络。 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import sharp from 'sharp';

const root = mkdtempSync(join(tmpdir(), 'suqing-album-'));
Object.assign(process.env, {
  DB_PATH: join(root, 'album.db'), LOG_DIR: join(root, 'logs'), LOG_LEVEL: 'error',
  PHOTO_VISUAL_IDENTITY_DIR: join(root, 'visuals'), PHOTO_VISUAL_IDENTITY_ENABLED: '0',
  PHOTO_PROGRESS_NOTICE_MS: '50000', PHOTO_TRYON_HARD_TIMEOUT_MS: '300000',
  PHOTO_AUTO_SEND_WINDOW_MS: '600000', R2_ENDPOINT: '', WEATHER_LIVE_ENABLED: '0',
  IMAGE_PROVIDER: 'openrouter', IMAGE_MAX_REFS: '4',
});

let db;
try {
  const dao = await import('../src/db.mjs');
  const wardrobe = await import('../src/wardrobe.mjs');
  const { runAlbumPhotoJob, deliverAlbumPhoto, recoverPhotoAlbumOnStartup } = await import('../src/photo_album.mjs');
  db = dao.getDb();
  db.exec(`
    INSERT INTO users(id,wechat_user_id) VALUES (1,'wx');
    INSERT INTO companions(id,user_id,bot_id) VALUES (1,1,'bot');
    INSERT INTO wechat_accounts(bot_id, bot_token, wechat_user_id, companion_id) VALUES ('bot','test','wx',1);
  `);
  const png = await sharp({ create: { width: 160, height: 200, channels: 3, background: '#4983c2' } }).png().toBuffer();
  const dataUrl = 'data:image/png;base64,' + png.toString('base64');
  const scope = { companionId: 1, botId: 'bot', recipientId: 'wx' };
  const ctx = { botId: 'bot', token: 'fixture' };
  const uploads = [], messages = [];
  const deps = {
    async uploadFile(options) {
      uploads.push(options);
      return { item: { type: 2 } };
    },
    async sendMessageItemDetailed(_ctx, recipient, item, token, options) {
      messages.push({ recipient, item, token, options });
      return { ok: true, status: 'accepted', clientId: 'client-' + messages.length, httpStatus: 200 };
    },
  };
  const job = { ...scope, ctx, contextToken: 'token', kind: 'wardrobe_tryon', deps };
  const resend = (photoId, overrides) => deliverAlbumPhoto({
    photoId, ctx, contextToken: 'token', reason: 'manual_resend', deps: { ...deps, ...overrides },
  });
  const history = id => db.prepare('SELECT * FROM companion_photo_deliveries WHERE photo_id=? ORDER BY id').all(id);
  function original({ photo }) {
    const filePath = join(root, photo.id + '.png');
    writeFileSync(filePath, png, { flag: 'wx' });
    return { filePath, r2Key: 'photo/' + photo.id };
  }

  // 1–2. 实际推进定时器越过 90 秒，50 秒提示不影响后台任务；催图和并发调用均不重拍。
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let generated = 0, notices = 0;
  const slow = {
    ...job, requestId: 'slow', onProgress: () => { notices++; },
    async generate(args) {
      generated++;
      await new Promise(resolve => setTimeout(resolve, 105_000));
      return original(args);
    },
  };
  const first = runAlbumPhotoJob(slow);
  await Promise.resolve();
  mock.timers.tick(49_999);
  assert.equal(notices, 0);
  mock.timers.tick(1);
  assert.equal(notices, 1);
  const attached = [];
  for (let i = 0; i < 3; i++) {
    assert.equal(dao.getActiveGeneratingAlbumJob(scope).request_id, 'slow');
    attached.push(runAlbumPhotoJob(slow));
  }
  mock.timers.tick(54_999);
  assert.equal(messages.length, 0);
  assert.equal(generated, 1);
  mock.timers.tick(1);
  const { photo } = await first;
  mock.timers.reset();
  for (const task of attached) assert.equal((await task).photo.id, photo.id);
  assert.equal(photo.ready_at - photo.created_at, 105_000);
  assert.equal(photo.generation_status, 'ready');
  assert.equal(history(photo.id)[0].reason, 'auto_makeup');
  assert.equal(dao.hasAcceptedDelivery(photo.id), true);
  assert.equal(messages.length, 1);

  // 3. 五次重发不另存原图、不追加生成日志、禁止进入通用重试队列。
  const files = readdirSync(root);
  for (let i = 0; i < 5; i++) assert.ok((await resend(photo.id)).ok);
  assert.equal(generated, 1);
  assert.equal(history(photo.id).filter(row => row.reason === 'manual_resend' && row.status === 'accepted').length, 5);
  assert.equal(db.prepare('SELECT count(*) AS n FROM companion_photo_log').get().n, 1);
  assert.deepEqual(readdirSync(root), files);
  assert.deepEqual(readFileSync(photo.file_path), png);
  assert.equal((await sharp(uploads[0].data).metadata()).format, 'jpeg');
  assert.equal(messages.length, 6);
  assert.ok(messages.every(m => m.recipient === 'wx' && m.token === 'token' && m.options._allowQueue === false));

  // 4–5. 限流、CDN 异常绝不能被算作 accepted，失败后可继续重发。
  const retry = dao.createAlbumPhotoJob({ ...job, requestId: 'retry' });
  dao.markAlbumPhotoReady(retry.id, original({ photo: retry }));
  await resend(retry.id, {
    sendMessageItemDetailed: async () => ({ ok: false, status: 'rate_limited', httpStatus: 429, errcode: -2 }),
  });
  await resend(retry.id, { uploadFile: async () => { throw new Error('CDN unavailable'); } });
  assert.deepEqual(history(retry.id).map(row => row.status), ['rate_limited', 'failed']);
  assert.equal(history(retry.id)[0].http_status, 429);
  assert.equal(dao.hasAcceptedDelivery(retry.id), false);
  assert.deepEqual(readFileSync(dao.getAlbumPhotoById(retry.id).file_path), png);
  assert.ok((await resend(retry.id)).ok);

  // 6. 区分原图双端缺失、临时故障、成功从 R2 恢复。
  rmSync(photo.file_path);
  assert.equal((await resend(photo.id, { readAssetBuffer: async () => null })).code, 'asset_missing');
  const outage = await resend(photo.id, { readAssetBuffer: async () => { throw new Error('R2 unavailable'); } });
  assert.equal(outage.ok, false);
  assert.notEqual(outage.code, 'asset_missing');
  let readKey;
  assert.ok((await resend(photo.id, { readAssetBuffer: async key => { readKey = key; return { buffer: png }; } })).ok);
  assert.equal(readKey, 'r2://' + photo.r2_key);
  assert.deepEqual(readFileSync(photo.file_path), png);

  // 7–8. 真正走试穿路径，使新版先完成，检查旧版不得回写单品与组合封面。
  const companion = dao.getCompanionById(1);
  const items = ['top', 'bottom', 'shoes', 'bag', 'headwear'].map(slot => dao.createWardrobeItem({
    companionId: 1, name: slot, slot, sourceImagePath: photo.file_path,
  }));
  const render = ({ shouldUpdateCover, onTwoPass }, generateImage, outfit = [items[0]]) =>
    wardrobe.generateOutfitTryonImage(companion, outfit, { autoExpression: false, shouldUpdateCover, onTwoPass },
      { generateImage });
  const pair = { ...job, requestId: 'race' };
  let unblock;
  const pending = new Promise(resolve => { unblock = resolve; });
  const oldTask = runAlbumPhotoJob({ ...pair, poseId: 'old', generate: args => render(args, () => pending) });
  const old = dao.getActiveGeneratingAlbumJob(scope);
  assert.throws(() => dao.createAlbumPhotoJob(pair), { code: 'SQLITE_CONSTRAINT_UNIQUE' });
  assert.throws(() => dao.supersedeActiveAlbumJobsAndCreate({ ...pair, id: old.id }));
  assert.equal(dao.getActiveGeneratingAlbumJob(scope).id, old.id);
  const fresh = await runAlbumPhotoJob({ ...pair, retake: true, poseId: 'new', generate: args => render(args, () => dataUrl) });
  unblock(dataUrl);
  const stale = await oldTask;
  assert.equal(stale.photo.generation_status, 'ready');
  assert.equal(stale.photo.superseded_by, fresh.photo.id);
  assert.equal(stale.photo.auto_send, 0);
  assert.equal(history(old.id).length, 0);
  assert.equal(fresh.photo.revision, 2);
  assert.equal(dao.hasAcceptedDelivery(fresh.photo.id), true);
  assert.notEqual(stale.photo.file_path, fresh.photo.file_path);
  assert.equal(dao.getWardrobeItem(1, items[0].id).tryon_image_path, fresh.photo.file_path);
  assert.equal(wardrobe.getWardrobeComboRender(1, [items[0]]).file_path, fresh.photo.file_path);

  // 9. 重启只恢复状态，不重扣费，也不主动发出待投递照片。
  const interrupted = dao.createAlbumPhotoJob({ ...job, requestId: 'interrupted' });
  const ready = dao.createAlbumPhotoJob({ ...job, requestId: 'unsent' });
  dao.markAlbumPhotoReady(ready.id, original({ photo: ready }));
  const before = messages.length;
  recoverPhotoAlbumOnStartup();
  assert.equal(dao.getAlbumPhotoById(interrupted.id).generation_status, 'unknown');
  assert.equal(messages.length, before);
  assert.deepEqual(dao.listUndeliveredReadyAlbumPhotos(scope).map(row => row.id), [ready.id]);
  assert.ok((await resend(ready.id)).ok);

  // 10. 生成时解绑，或上传期间切换人设，均不可错发。
  const sentCount = messages.length;
  const switchJob = await runAlbumPhotoJob({ ...job, requestId: 'switch', generate(args) {
    db.exec('UPDATE wechat_accounts SET is_active=0');
    return original(args);
  } });
  assert.equal(history(switchJob.photo.id)[0].status, 'skipped_binding');
  db.exec('UPDATE wechat_accounts SET is_active=1');
  let binding = 1;
  await resend(ready.id, {
    getActiveWechatBinding: () => ({ companion_id: binding }),
    uploadFile: async () => { binding = 2; return { item: { type: 2 } }; },
  });
  assert.equal(history(ready.id).at(-1).status, 'skipped_binding');
  assert.equal(messages.length, sentCount);

  // 11. 超出单轮参考图预算，第二轮失败，第一轮成品仍可投递。
  const edits = [];
  const partial = await runAlbumPhotoJob({ ...job, requestId: 'two-pass', generate: args =>
    render(args, (_prompt, opts) => {
      edits.push(opts);
      if (edits.length === 2) throw new Error('pass two unavailable');
      return dataUrl;
    }, items) });
  assert.equal(edits.length, 2);
  assert.ok(edits.every(opts => opts.allowGenerationFallback === false));
  assert.equal(partial.photo.generation_status, 'degraded_ready');
  assert.equal(partial.photo.degraded_reason, 'two_pass_second_pass_failed');
  assert.deepEqual(readFileSync(partial.photo.file_path), png);
  assert.equal(dao.hasAcceptedDelivery(partial.photo.id), true);

  // 取消和超过自动补发窗口均静默入册。
  for (const requestId of ['cancel', 'expired']) {
    const task = runAlbumPhotoJob({
      ...job, requestId, createdAt: requestId === 'expired' ? Date.now() - 600_001 : Date.now(),
      generate: args => { assert.ok(!args.shouldUpdateCover()); return original(args); },
    });
    if (requestId === 'cancel') assert.equal(dao.cancelActiveAlbumAutoSend({ ...scope, requestId }), 1);
    const { photo: silent } = await task;
    assert.equal(silent.generation_status, 'ready');
    assert.equal(history(silent.id).length, 0);
  }
  assert.throws(() => dao.deleteCompanionForAccount(2, 1), { code: 'FORBIDDEN' });
  const deleted = dao.deleteCompanionForAccount(1, 1);
  assert.ok(deleted.albumAssets.includes(photo.file_path));
  assert.ok(deleted.albumAssets.includes('r2://' + photo.r2_key));
  assert.ok(deleted.cleaned.companion_photo_deliveries > 0);
  assert.equal(dao.getAlbumPhotoById(photo.id), null);
  console.log('photo album: scenarios 1–11, cancellation, expiry and deletion passed');
} finally {
  mock.timers.reset();
  db?.close();
  rmSync(root, { recursive: true, force: true });
}
