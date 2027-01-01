/**
 * 苏晴 Phase 2 网页相册验收测试（全离线：临时 SQLite + Express + Sharp + Mock R2 HTTP）。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mock } from 'node:test';
import vm from 'node:vm';
import express from 'express';
import sharp from 'sharp';

const root = mkdtempSync(join(tmpdir(), 'album-phase2-'));
const visualsDir = join(root, 'visuals');

Object.assign(process.env, {
  DB_PATH: join(root, 'test.db'),
  LOG_DIR: join(root, 'logs'),
  LOG_LEVEL: 'error',
  AUTH_SECRET: 'album-phase2-secret-'.repeat(4),
  AUTH_MODE: 'local',
  HOSTED_MODE: 'false',
  WEATHER_LIVE_ENABLED: '0',
  PHOTO_VISUAL_IDENTITY_DIR: visualsDir,
  PHOTO_VISUAL_IDENTITY_ENABLED: '0',
  R2_ENDPOINT: 'https://r2.mock.local',
  R2_BUCKET: 'suqing-assets-mock',
  R2_ACCESS_KEY_ID: 'mock-ak',
  R2_SECRET_ACCESS_KEY: 'mock-sk',
  R2_PUBLIC_URL: 'https://cdn.mock.local',
});

let db, server;

try {
  const dao = await import('../src/db.mjs');
  db = dao.getDb();

  db.exec(`
    INSERT INTO users (id, wechat_user_id) VALUES (1, 'wx-u1'), (2, 'wx-u2');
    INSERT INTO user_accounts (id, username, email, password_hash)
      VALUES (1, 'owner1', 'owner1@test.local', 'hash1'), (2, 'owner2', 'owner2@test.local', 'hash2');
    INSERT INTO companions (id, user_id, bot_id, name, owner_account_id)
      VALUES (1, 1, 'bot1', '苏晴', 1), (2, 2, 'bot2', '别人', 2);
    INSERT INTO wechat_accounts (bot_id, bot_token, wechat_user_id, companion_id, account_id, is_active)
      VALUES ('bot1', 'tok1', 'wx-u1', 1, 1, 1), ('bot2', 'tok2', 'wx-u2', 2, 2, 1);
  `);

  const comp1Dir = join(visualsDir, '1');
  const albumDir = join(comp1Dir, 'album');
  const wardDir = join(comp1Dir, 'wardrobe');
  const dateDir = join(comp1Dir, 'dates');
  const genDir = join(comp1Dir, 'generated');
  for (const d of [albumDir, wardDir, dateDir, genDir]) mkdirSync(d, { recursive: true });

  const pngPortrait = await sharp({ create: { width: 120, height: 160, channels: 3, background: '#f5b8d1' } }).png().toBuffer();
  const pngLand = await sharp({ create: { width: 200, height: 150, channels: 3, background: '#9bd3f5' } }).png().toBuffer();
  const jpgPortrait = await sharp({ create: { width: 140, height: 180, channels: 3, background: '#d4f5b8' } }).jpeg().toBuffer();

  // Mock R2 S3 endpoints while letting local Express HTTP requests pass through.
  const r2Store = new Map();
  const deletedR2Keys = [];
  const rawFetch = globalThis.fetch;

  mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const sUrl = String(url);
    if (sUrl.startsWith('https://r2.mock.local/suqing-assets-mock/')) {
      const parsed = new URL(sUrl);
      const prefix = '/suqing-assets-mock/';
      const key = decodeURIComponent(parsed.pathname.slice(prefix.length));
      const method = String(options.method || 'GET').toUpperCase();
      if (method === 'PUT') {
        const bodyBuf = Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body || '');
        const ct = options.headers?.['content-type'] || 'application/octet-stream';
        r2Store.set(key, { buffer: bodyBuf, contentType: ct });
        return new Response('', { status: 200 });
      }
      if (method === 'GET') {
        const hit = r2Store.get(key);
        if (!hit) return new Response('Not Found', { status: 404 });
        return new Response(hit.buffer, { status: 200, headers: { 'content-type': hit.contentType } });
      }
      if (method === 'DELETE') {
        deletedR2Keys.push(key);
        r2Store.delete(key);
        return new Response(null, { status: 204 });
      }
    }
    return rawFetch(url, options);
  });

  const listen = express.application.listen;
  mock.method(express.application, 'listen', function () {
    server = listen.call(this, 0, '127.0.0.1');
    return server;
  });

  const { signToken } = await import('../src/auth.mjs');
  const { startApiServer } = await import('../src/api.mjs');
  const { buildAlbumToolContext } = await import('../src/photo_album_tools.mjs');
  const {
    deleteAlbumPhotoWithAssets,
    deleteAlbumPhotosBatchWithAssets,
    importLegacyGeneratedPhotos,
    scanLegacyGeneratedPhotos,
  } = await import('../src/photo_album.mjs');
  startApiServer();
  await once(server, 'listening');

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tok1 = signToken({ id: 1 });
  const tok2 = signToken({ id: 2 });

  async function api(path, { method = 'GET', token = tok1, body } = {}) {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['content-type'] = 'application/json';
    return rawFetch(baseUrl + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  // Seed files & DB fixtures across categories
  const selfiePath = join(albumDir, 'selfie_1.png');
  const sceneryPath = join(albumDir, 'scenery_1.png');
  const ootdPath = join(wardDir, 'outfit_1.png');
  const datePath = join(dateDir, 'couple_1.png');
  const srcShirtPath = join(wardDir, 'shirt_src.png');
  const tryon1Path = join(wardDir, 'tryon_1.png');
  const outsidePath = join(root, 'outside-secret.png');

  writeFileSync(selfiePath, pngPortrait);
  writeFileSync(sceneryPath, pngLand);
  writeFileSync(ootdPath, pngPortrait);
  writeFileSync(datePath, pngLand);
  writeFileSync(srcShirtPath, pngPortrait);
  writeFileSync(tryon1Path, pngPortrait);
  writeFileSync(outsidePath, pngPortrait);

  r2Store.set('companions/1/album/selfie_1.png', { buffer: pngPortrait, contentType: 'image/png' });
  r2Store.set('companions/1/wardrobe/tryon_1.png', { buffer: pngPortrait, contentType: 'image/png' });

  const wardItem = dao.createWardrobeItem({
    companionId: 1,
    name: '白色针织开衫',
    slot: 'top',
    sourceImagePath: srcShirtPath,
    status: 'wearing',
  });
  db.prepare('UPDATE companion_wardrobe SET tryon_image_path = ?, tryon_public_url = ? WHERE id = ?')
    .run(tryon1Path, 'https://cdn.mock.local/companions/1/wardrobe/tryon_1.png', wardItem.id);

  const now = Date.now();
  const makeReadyPhoto = ({
    id, kind, sourceChannel = 'wechat', filePath, r2Key = null, publicUrl = null,
    poseId = null, aspect = '3:4', width = 120, height = 160, createdAt, activity = '',
  }) => {
    const job = dao.createAlbumPhotoJob({
      id,
      companionId: 1,
      recipientId: sourceChannel === 'web' ? '' : 'wx-u1',
      botId: sourceChannel === 'web' ? '' : 'bot1',
      sourceChannel,
      requestId: 'req_' + id,
      autoSend: sourceChannel === 'web' ? 0 : 1,
      kind,
      poseId,
      aspect,
      activity,
      createdAt,
    });
    return dao.markAlbumPhotoReady(job.id, {
      filePath,
      r2Key,
      publicUrl,
      width,
      height,
      degraded: false,
    });
  };

  makeReadyPhoto({
    id: 'p_selfie', kind: 'selfie', filePath: selfiePath,
    r2Key: 'companions/1/album/selfie_1.png',
    publicUrl: 'https://cdn.mock.local/companions/1/album/selfie_1.png',
    poseId: 'mirror_selfie', createdAt: now - 10_000, activity: '对镜自拍',
  });
  const delRow = dao.createPhotoDelivery({ photoId: 'p_selfie', reason: 'initial' });
  dao.updatePhotoDeliveryStatus(delRow.id, { status: 'accepted' });

  makeReadyPhoto({
    id: 'p_scenery', kind: 'scenery', filePath: sceneryPath, aspect: '4:3', width: 200, height: 150,
    createdAt: now - 20_000, activity: '西湖晚霞',
  });
  makeReadyPhoto({
    id: 'p_ootd', kind: 'today_ootd', sourceChannel: 'web', filePath: ootdPath,
    createdAt: now - 30_000, activity: '今日穿搭',
  });
  makeReadyPhoto({
    id: 'p_tryon', kind: 'wardrobe_tryon', sourceChannel: 'web', filePath: tryon1Path,
    r2Key: 'companions/1/wardrobe/tryon_1.png',
    publicUrl: 'https://cdn.mock.local/companions/1/wardrobe/tryon_1.png',
    createdAt: now - 40_000, activity: '白色针织开衫试穿',
  });
  makeReadyPhoto({
    id: 'p_date', kind: 'date_photo', sourceChannel: 'web', filePath: datePath, aspect: '4:3',
    width: 200, height: 150, createdAt: now - 50_000, activity: '咖啡店合影',
  });

  // 1 row gen_failed (must NOT appear in web album)
  const failedJob = dao.createAlbumPhotoJob({
    id: 'p_failed', companionId: 1, recipientId: 'wx-u1', botId: 'bot1',
    kind: 'selfie', createdAt: now - 5_000,
  });
  dao.markAlbumPhotoFailed(failedJob.id, { errorMessage: 'provider_error' });

  // 1 row with unsafe path outside visual root (must block file read & local unlink)
  makeReadyPhoto({
    id: 'p_unsafe', kind: 'selfie', filePath: outsidePath,
    createdAt: now - 60_000, activity: 'unsafe',
  });

  // 2 legacy generated files
  const leg1 = join(genDir, '20261205-143022-abcd.png');
  const leg2 = join(genDir, '20261206-091500-efgh.jpg');
  writeFileSync(leg1, pngLand);
  writeFileSync(leg2, jpgPortrait);
  dao.insertPhotoLog(1, { file: '20261205-143022-abcd.png', shotMode: 'SCENERY', aspect: '4:3', width: 200, height: 150, category: 'sky' });

  // 1. Auth & cross-account isolation
  assert.equal((await api('/api/companions/1/album', { token: '' })).status, 401);
  assert.equal((await api('/api/companions/1/album', { token: tok2 })).status, 403);
  assert.equal((await api('/api/companions/1/album/p_selfie', { method: 'DELETE', token: tok2 })).status, 403);
  assert.equal((await api('/api/companions/1/album/import-legacy', { method: 'POST', token: tok2 })).status, 403);

  // Unsafe path blocked on image GET & delete reports skipped_unsafe + cleanup_partial=true without unlinking file
  assert.equal((await api('/api/companions/1/album/p_unsafe/image')).status, 404);
  const delUnsafe = await api('/api/companions/1/album/p_unsafe', { method: 'DELETE' });
  assert.equal(delUnsafe.status, 200);
  const delUnsafeJson = (await delUnsafe.json()).data;
  assert.equal(delUnsafeJson.deleted_local, false);
  assert.equal(delUnsafeJson.local_status, 'skipped_unsafe');
  assert.equal(delUnsafeJson.cleanup_partial, true);
  assert.equal(existsSync(outsidePath), true);

  // 2. Listing, categories, counts, pagination, delivered_count, legacy_status
  const listRes = await api('/api/companions/1/album?category=all&limit=2&offset=0');
  assert.equal(listRes.status, 200);
  const listJson = (await listRes.json()).data;
  assert.equal(listJson.total, 5);
  assert.equal(listJson.has_more, true);
  assert.equal(listJson.items.length, 2);
  assert.deepEqual(listJson.counts, { all: 5, selfie: 1, wardrobe: 2, scenery: 1, date: 1, legacy: 0 });
  assert.deepEqual(listJson.legacy_status, { total_files: 2, unimported_count: 2, missing_r2_count: 2 });
  assert.equal(listJson.items[0].id, 'p_selfie');
  assert.equal(listJson.items[0].delivered_count, 1);

  const pageLast = await (await api('/api/companions/1/album?category=all&limit=2&offset=4')).json();
  assert.equal(pageLast.data.items.length, 1);
  assert.equal(pageLast.data.has_more, false);

  const wardList = await (await api('/api/companions/1/album?category=wardrobe')).json();
  assert.equal(wardList.data.items.length, 2);
  assert.ok(wardList.data.items.every(it => it.category === 'wardrobe'));

  // 3. Image stream, download disposition, and R2 fallback when local file is absent
  const dlRes = await api('/api/companions/1/album/p_selfie/image?download=1');
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get('content-disposition') || '', /^attachment; filename="suqing_\d{4}-\d{2}-\d{2}_p_selfie\.png"$/);
  assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), pngPortrait);

  unlinkSync(selfiePath);
  const r2FallbackRes = await api('/api/companions/1/album/p_selfie/image');
  assert.equal(r2FallbackRes.status, 200);
  assert.deepEqual(Buffer.from(await r2FallbackRes.arrayBuffer()), pngPortrait);

  // 4. Import legacy generated photos + R2 backfill + idempotency + WeChat isolation
  const impRes = await api('/api/companions/1/album/import-legacy', { method: 'POST' });
  assert.equal(impRes.status, 200);
  const impData = (await impRes.json()).data;
  assert.deepEqual(impData, {
    scanned: 2, imported: 2, backfilled: 0, skipped: 0, failed: 0, r2_uploaded: 2,
  });
  assert.ok(r2Store.has('companions/1/album/legacy_20261205-143022-abcd.png'));
  assert.ok(r2Store.has('companions/1/album/legacy_20261206-091500-efgh.jpg'));

  const legacyList = await (await api('/api/companions/1/album?category=legacy')).json();
  assert.equal(legacyList.data.items.length, 2);
  assert.equal(legacyList.data.counts.all, 7);
  assert.deepEqual(legacyList.data.legacy_status, { total_files: 2, unimported_count: 0, missing_r2_count: 0 });
  const sceneryLeg = legacyList.data.items.find(it => it.kind === 'scenery');
  assert.ok(sceneryLeg, 'SCENERY photo_log should classify legacy photo as scenery');
  assert.equal(sceneryLeg.created_at, Date.parse('2026-12-05T14:30:22+08:00'));

  // WeChat tool context for wx-u1 must not include web/legacy rows
  const wxCtx = buildAlbumToolContext({
    companion: { id: 1 },
    scope: { companionId: 1, recipientId: 'wx-u1', botId: 'bot1' },
  });
  assert.equal(wxCtx.recentPhotos.some(p => p.id === sceneryLeg.id), false);

  // Second import must be idempotent
  const impAgain = await (await api('/api/companions/1/album/import-legacy', { method: 'POST' })).json();
  assert.deepEqual(impAgain.data, {
    scanned: 2, imported: 0, backfilled: 0, skipped: 2, failed: 0, r2_uploaded: 0,
  });

  // 5. Delete single wardrobe_tryon photo: DB + local + R2 + clear wardrobe tryon while preserving source_image_path
  dao.upsertPhotoFingerprint({
    companionId: 1, photoId: 'p_tryon', sourceKind: 'wardrobe_tryon', variant: 'original',
    filePath: tryon1Path, sha256: 'tryon_sha', dhash: '0'.repeat(16), vhash: '0'.repeat(16), colorSig: '0'.repeat(32),
  });
  const delTryonRes = await api('/api/companions/1/album/p_tryon', { method: 'DELETE' });
  assert.equal(delTryonRes.status, 200);
  const delTryonJson = (await delTryonRes.json()).data;
  assert.equal(delTryonJson.deleted, true);
  assert.equal(delTryonJson.deleted_local, true);
  assert.equal(delTryonJson.deleted_r2, true);
  assert.equal(existsSync(tryon1Path), false);
  assert.equal(existsSync(srcShirtPath), true);
  assert.ok(deletedR2Keys.includes('companions/1/wardrobe/tryon_1.png'));
  assert.equal(dao.getAlbumPhotoById('p_tryon'), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companion_photo_fingerprints WHERE photo_id = ?').get('p_tryon').n, 0);
  const updatedWard = dao.getWardrobeItem(1, wardItem.id);
  assert.equal(updatedWard.tryon_image_path, null);
  assert.equal(updatedWard.tryon_public_url, null);
  assert.equal(updatedWard.source_image_path, srcShirtPath);

  // Shared source_image_path protection: album pointing to shirt_src.png must NOT unlink shirt_src.png
  makeReadyPhoto({
    id: 'p_shared_src', kind: 'wardrobe_tryon', sourceChannel: 'web', filePath: srcShirtPath,
    createdAt: now - 70_000,
  });
  const delShared = await (await api('/api/companions/1/album/p_shared_src', { method: 'DELETE' })).json();
  assert.equal(delShared.data.deleted, true);
  assert.equal(delShared.data.deleted_local, false);
  assert.equal(delShared.data.local_status, 'preserved_shared');
  assert.equal(delShared.data.cleanup_partial, false);
  assert.equal(existsSync(srcShirtPath), true);

  // 6. Batch delete legacy photos (DB + local + R2)
  const legIds = legacyList.data.items.map(it => it.id);
  const batchRes = await api('/api/companions/1/album/batch-delete', {
    method: 'POST',
    body: { photo_ids: legIds },
  });
  assert.equal(batchRes.status, 200);
  const batchData = (await batchRes.json()).data;
  assert.equal(batchData.deleted_count, 2);
  assert.equal(batchData.cleanup_partial, false);
  assert.equal(existsSync(leg1), false);
  assert.equal(existsSync(leg2), false);
  assert.equal(r2Store.has('companions/1/album/legacy_20261205-143022-abcd.png'), false);
  assert.equal(r2Store.has('companions/1/album/legacy_20261206-091500-efgh.jpg'), false);

  // ─── Regression Counterexamples (P1-01, P1-02, P2-01, P2-02, P2-03) ────────

  // P1-01a: Local cleanup failure reports cleanupPartial=true AND tombstone prevents re-import
  const failLegName = '20261207-100000-faildel.png';
  const failLegPath = join(genDir, failLegName);
  writeFileSync(failLegPath, pngPortrait);
  const impFailPrep = await importLegacyGeneratedPhotos(1, { uploadToR2: false });
  assert.equal(impFailPrep.imported, 1);
  const failLegRow = dao.findAlbumPhotoByLegacyKey(1, `legacy:${failLegName}`, failLegPath);
  assert.ok(failLegRow);
  const delFailOut = await deleteAlbumPhotoWithAssets(1, failLegRow.id, {
    deleteAsset: async () => { throw new Error('EACCES mock'); },
  });
  assert.equal(delFailOut.deleted, true);
  assert.equal(delFailOut.deletedLocal, false);
  assert.equal(delFailOut.localStatus, 'failed');
  assert.equal(delFailOut.cleanupPartial, true);
  assert.equal(existsSync(failLegPath), true);
  assert.equal(scanLegacyGeneratedPhotos(1).unimportedCount, 0);
  const impAfterFailDel = await importLegacyGeneratedPhotos(1, { uploadToR2: true });
  assert.equal(impAfterFailDel.imported, 0);
  assert.equal(dao.findAlbumPhotoByLegacyKey(1, `legacy:${failLegName}`, failLegPath), null);
  unlinkSync(failLegPath);

  // P1-01b: R2 delete retries once on transient failure, and reports failure when both fail
  const r2RetryPath = join(albumDir, 'r2_retry.png');
  writeFileSync(r2RetryPath, pngPortrait);
  makeReadyPhoto({
    id: 'p_r2_retry', kind: 'selfie', filePath: r2RetryPath,
    r2Key: 'companions/1/album/r2_retry.png', createdAt: now - 80_000,
  });
  let r2Attempts = 0;
  const delRetryOut = await deleteAlbumPhotoWithAssets(1, 'p_r2_retry', {
    deleteAsset: async ref => {
      if (ref.startsWith('r2://')) {
        r2Attempts++;
        if (r2Attempts === 1) throw new Error('transient R2 error');
      }
      return true;
    },
  });
  assert.equal(r2Attempts, 2);
  assert.equal(delRetryOut.deletedR2, true);
  assert.equal(delRetryOut.r2Status, 'deleted');
  assert.equal(delRetryOut.cleanupPartial, false);

  makeReadyPhoto({
    id: 'p_r2_fail', kind: 'selfie', filePath: r2RetryPath,
    r2Key: 'companions/1/album/r2_fail.png', createdAt: now - 81_000,
  });
  let r2FailAttempts = 0;
  const delR2FailOut = await deleteAlbumPhotoWithAssets(1, 'p_r2_fail', {
    deleteAsset: async ref => {
      if (ref.startsWith('r2://')) {
        r2FailAttempts++;
        return false;
      }
      return true;
    },
  });
  assert.equal(r2FailAttempts, 2);
  assert.equal(delR2FailOut.deletedR2, false);
  assert.equal(delR2FailOut.r2Status, 'failed');
  assert.equal(delR2FailOut.cleanupPartial, true);

  // P1-01c: When R2 is unconfigured, deleting rows with r2_key marks skipped_unconfigured + cleanupPartial=true
  makeReadyPhoto({
    id: 'p_r2_unconf_1', kind: 'selfie', filePath: r2RetryPath,
    r2Key: 'companions/1/album/r2_unconf_1.png', createdAt: now - 82_000,
  });
  makeReadyPhoto({
    id: 'p_r2_unconf_2', kind: 'selfie', filePath: r2RetryPath,
    r2Key: 'companions/1/album/r2_unconf_2.png', createdAt: now - 83_000,
  });
  const delUnconfSingle = await deleteAlbumPhotoWithAssets(1, 'p_r2_unconf_1', {
    isR2Configured: () => false,
    deleteAsset: async () => true,
  });
  assert.equal(delUnconfSingle.deleted, true);
  assert.equal(delUnconfSingle.deletedR2, false);
  assert.equal(delUnconfSingle.r2Status, 'skipped_unconfigured');
  assert.equal(delUnconfSingle.cleanupPartial, true);

  const delUnconfBatch = await deleteAlbumPhotosBatchWithAssets(1, ['p_r2_unconf_2'], {
    isR2Configured: () => false,
    deleteAsset: async () => true,
  });
  assert.equal(delUnconfBatch.deletedCount, 1);
  assert.equal(delUnconfBatch.failedR2Count, 1);
  assert.equal(delUnconfBatch.cleanupPartial, true);

  // P1-02: Deleting an un-mirrored legacy photo while R2 backfill upload is in-flight must NOT resurrect it
  const raceLegName = '20261208-111111-race.png';
  const raceLegPath = join(genDir, raceLegName);
  writeFileSync(raceLegPath, pngPortrait);
  const impRacePrep = await importLegacyGeneratedPhotos(1, { uploadToR2: false });
  assert.equal(impRacePrep.imported, 1);
  const raceRow = dao.findAlbumPhotoByLegacyKey(1, `legacy:${raceLegName}`, raceLegPath);
  assert.ok(raceRow && !raceRow.r2_key);

  const orphanDeletedRefs = [];
  const impRaceRes = await importLegacyGeneratedPhotos(1, {
    uploadToR2: true,
    deps: {
      mirrorBufferToR2Quietly: async key => {
        await deleteAlbumPhotoWithAssets(1, raceRow.id);
        assert.equal(existsSync(raceLegPath), false);
        return { key, publicUrl: 'https://cdn.mock.local/' + key };
      },
      deleteAsset: async ref => {
        orphanDeletedRefs.push(ref);
        return true;
      },
    },
  });
  assert.equal(impRaceRes.imported, 0);
  assert.equal(impRaceRes.backfilled, 0);
  assert.equal(impRaceRes.r2Uploaded, 0);
  assert.equal(dao.findAlbumPhotoByLegacyKey(1, `legacy:${raceLegName}`, raceLegPath), null);
  assert.deepEqual(orphanDeletedRefs, [`r2://companions/1/album/legacy_${raceLegName}`]);
  const impRaceRepeat = await importLegacyGeneratedPhotos(1, { uploadToR2: true });
  assert.equal(impRaceRepeat.imported, 0);

  // P2-01 (backend): Batch delete over 100 distinct IDs explicitly rejects instead of silently truncating
  const over100Ids = Array.from({ length: 101 }, (_, idx) => `over_${idx}`);
  const overRes = await api('/api/companions/1/album/batch-delete', {
    method: 'POST',
    body: { photo_ids: over100Ids },
  });
  assert.equal(overRes.status, 400);
  await assert.rejects(
    () => deleteAlbumPhotosBatchWithAssets(1, Array.from({ length: 120 }, (_, idx) => `over_${idx}`)),
    err => err.code === 'BATCH_LIMIT_EXCEEDED' && err.statusCode === 400,
  );

  // 7. Frontend files, static HTTP serving, navigation links, zero-用户 check, and frontend VM regression tests
  const albumHtml = readFileSync(resolve('public/app/album.html'), 'utf8');
  const albumCss = readFileSync(resolve('public/app/album.css'), 'utf8');
  const albumJs = readFileSync(resolve('public/app/album.js'), 'utf8');
  const dashHtml = readFileSync(resolve('public/app/dashboard.html'), 'utf8');
  const wardHtml = readFileSync(resolve('public/app/wardrobe.html'), 'utf8');

  assert.ok(albumHtml.includes('/app/album.css') && albumHtml.includes('/app/album.js'));
  assert.ok(dashHtml.includes('/app/album.html'));
  assert.ok(wardHtml.includes('/app/album.html'));
  assert.equal(albumHtml.includes('用户'), false, 'album.html must not contain 用户');
  assert.equal(albumCss.includes('用户'), false, 'album.css must not contain 用户');
  assert.equal(albumJs.includes('用户'), false, 'album.js must not contain 用户');

  const syntaxCheck = spawnSync(process.execPath, ['--check', resolve('public/app/album.js')], { encoding: 'utf8' });
  assert.equal(syntaxCheck.status, 0, syntaxCheck.stderr || 'album.js syntax error');

  const pageResp = await rawFetch(baseUrl + '/app/album.html');
  assert.equal(pageResp.status, 200);
  assert.ok((await pageResp.text()).includes('她的相册'));

  // Lightweight VM DOM + fetch harness for public/app/album.js (covers P2-01, P2-02, P2-03)
  function createMockEl(tag = 'div', id = '') {
    const classes = new Set();
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      id,
      style: {},
      dataset: {},
      attributes: {},
      children: [],
      textContent: '',
      _innerHTML: '',
      disabled: false,
      src: '',
      href: '',
      download: '',
      tabIndex: 0,
      className: '',
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c); else classes.delete(c);
          return on;
        },
        contains: c => classes.has(c),
      },
      setAttribute: (k, v) => { el.attributes[k] = String(v); },
      getAttribute: k => el.attributes[k] ?? null,
      appendChild: child => { el.children.push(child); return child; },
      remove: () => {},
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatch: async (ev, evObj = {}) => {
        const list = listeners.get(ev) || [];
        for (const fn of list) {
          await fn({ target: el, stopPropagation: () => {}, preventDefault: () => {}, ...evObj });
        }
      },
      click: async () => el.dispatch('click'),
      querySelector: sel => {
        if (sel === '.album-select-check') {
          const stack = [...el.children];
          while (stack.length) {
            const cur = stack.shift();
            if (cur.className?.includes('album-select-check')) return cur;
            if (cur.children?.length) stack.push(...cur.children);
          }
        }
        return null;
      },
      querySelectorAll: sel => {
        const out = [];
        const walk = node => {
          for (const ch of node.children || []) {
            if (sel === 'article.album-tile' || sel === '.album-tile') {
              if (String(ch.className || '').split(/\s+/).includes('album-tile')) out.push(ch);
            }
            walk(ch);
          }
        };
        walk(el);
        return out;
      },
      get innerHTML() { return el._innerHTML; },
      set innerHTML(val) {
        el._innerHTML = String(val);
        if (val === '') el.children = [];
      },
    };
    return el;
  }

  async function bootAlbumUi(fetchImpl) {
    const byId = new Map();
    const getById = id => {
      if (!byId.has(id)) byId.set(id, createMockEl('div', id));
      return byId.get(id);
    };
    const catButtons = ['all', 'selfie', 'wardrobe', 'scenery', 'date', 'legacy'].map(cat => {
      const btn = createMockEl('button');
      btn.dataset.cat = cat;
      const badge = createMockEl('span');
      badge.dataset.badge = cat;
      btn.querySelector = () => badge;
      return btn;
    });
    const densityButtons = ['comfortable', 'compact'].map(d => {
      const btn = createMockEl('button');
      btn.dataset.density = d;
      return btn;
    });
    const docListeners = new Map();
    const store = new Map([
      ['xiyu_token', 'tok-ui'],
      ['xiyu_user', JSON.stringify({ id: 1, username: 'owner1' })],
      ['xiyu_companion_id', '1'],
    ]);
    const document = {
      body: createMockEl('body'),
      getElementById: getById,
      createElement: tag => createMockEl(tag),
      querySelectorAll: sel => {
        if (sel === '#album-category-bar [data-cat]') return catButtons;
        if (sel === '[data-density]') return densityButtons;
        return [];
      },
      addEventListener: (ev, fn) => {
        if (!docListeners.has(ev)) docListeners.set(ev, []);
        docListeners.get(ev).push(fn);
      },
    };
    const sandbox = {
      window: { innerWidth: 1280, addEventListener: () => {} },
      document,
      localStorage: {
        getItem: k => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: k => store.delete(k),
      },
      location: { search: '?companion_id=1', href: '' },
      URL: { createObjectURL: () => 'blob:mock-ui', revokeObjectURL: () => {} },
      URLSearchParams,
      Intl,
      AbortController,
      fetch: fetchImpl,
      setTimeout,
      clearTimeout,
      console,
    };
    vm.runInNewContext(albumJs, sandbox);
    for (const fn of docListeners.get('DOMContentLoaded') || []) await fn();
    const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };
    await flush();
    return { byId, getById, catButtons, flush };
  }

  // P2-02: Slow `all` request superseded by `date` category switch (no stale selfie overwrite)
  {
    const requests = [];
    const deferredAll = {};
    const p202All = new Promise((res, rej) => { deferredAll.resolve = res; deferredAll.reject = rej; });
    let allCall = 0;
    const ui = await bootAlbumUi(async (url, init = {}) => {
      const sUrl = String(url);
      requests.push(sUrl);
      if (sUrl.includes('category=all')) {
        allCall++;
        if (allCall === 1) {
          return { ok: true, status: 200, json: async () => ({ ok: true, data: { companion: { id: 1, name: '苏晴' }, items: [], total: 0, has_more: false, counts: { all: 2, selfie: 1, wardrobe: 0, scenery: 0, date: 1, legacy: 0 }, legacy_status: {} } }) };
        }
        if (init.signal) {
          init.signal.addEventListener('abort', () => deferredAll.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
        }
        return p202All;
      }
      if (sUrl.includes('category=date')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: {
              companion: { id: 1, name: '苏晴' },
              items: [{ id: 'date_only_1', kind: 'date_photo', category: 'date', created_at: now, source_channel: 'web', image_url: '/api/companions/1/album/date_only_1/image' }],
              total: 1,
              has_more: false,
              counts: { all: 2, selfie: 1, wardrobe: 0, scenery: 0, date: 1, legacy: 0 },
              legacy_status: {},
            },
          }),
        };
      }
      return { ok: true, status: 200, blob: async () => new Blob([pngPortrait], { type: 'image/png' }), headers: new Headers() };
    });

    // Trigger refresh on `all` (slow), then immediately switch to `date`
    const refreshPromise = ui.getById('btn-refresh').click();
    await ui.catButtons[4].click(); // 'date'
    deferredAll.resolve({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: {
          companion: { id: 1, name: '苏晴' },
          items: [{ id: 'stale_selfie', kind: 'selfie', category: 'selfie', created_at: now, source_channel: 'wechat', image_url: '/api/companions/1/album/stale_selfie/image' }],
          total: 2,
          has_more: false,
          counts: { all: 2, selfie: 1, wardrobe: 0, scenery: 0, date: 1, legacy: 0 },
          legacy_status: {},
        },
      }),
    });
    await refreshPromise;
    await ui.flush();

    assert.ok(requests.some(u => u.includes('category=date')), 'switching category must issue date request even while all is pending');
    assert.equal(ui.catButtons[4].classList.contains('active'), true);
    assert.equal(ui.catButtons[0].classList.contains('active'), false);
    const tiles = ui.getById('album-timeline').querySelectorAll('.album-tile');
    assert.deepEqual(tiles.map(t => t.dataset.photoId), ['date_only_1']);
  }

  // P2-02 extended: Switching to a failing category clears stale previous items immediately (no cross-category batch select)
  {
    let failSelfie = true;
    const ui = await bootAlbumUi(async url => {
      const sUrl = String(url);
      if (sUrl.includes('category=all')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: {
              companion: { id: 1, name: '苏晴' },
              items: [{ id: 'date_stale_1', kind: 'date_photo', category: 'date', created_at: now, source_channel: 'web', image_url: '/api/companions/1/album/date_stale_1/image' }],
              total: 1,
              has_more: false,
              counts: { all: 2, selfie: 1, wardrobe: 0, scenery: 0, date: 1, legacy: 0 },
              legacy_status: {},
            },
          }),
        };
      }
      if (sUrl.includes('category=selfie')) {
        if (failSelfie) {
          return { ok: false, status: 500, json: async () => ({ ok: false, error: 'selfie load error' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: {
              companion: { id: 1, name: '苏晴' },
              items: [{ id: 'selfie_ok_1', kind: 'selfie', category: 'selfie', created_at: now, source_channel: 'wechat', image_url: '/api/companions/1/album/selfie_ok_1/image' }],
              total: 1,
              has_more: false,
              counts: { all: 2, selfie: 1, wardrobe: 0, scenery: 0, date: 1, legacy: 0 },
              legacy_status: {},
            },
          }),
        };
      }
      return { ok: true, status: 200, blob: async () => new Blob([pngPortrait], { type: 'image/png' }), headers: new Headers() };
    });

    assert.deepEqual(ui.getById('album-timeline').querySelectorAll('.album-tile').map(t => t.dataset.photoId), ['date_stale_1']);
    await ui.catButtons[1].click(); // 'selfie' fails HTTP 500
    await ui.flush();
    assert.equal(ui.catButtons[1].classList.contains('active'), true);
    assert.deepEqual(ui.getById('album-timeline').querySelectorAll('.album-tile'), []);
    assert.equal(ui.getById('album-status-msg').classList.contains('is-error'), true);
    await ui.getById('btn-toggle-select').click();
    await ui.getById('btn-select-all').click();
    assert.equal(ui.getById('album-batch-count').textContent, '已选 0 张');

    failSelfie = false;
    await ui.getById('btn-refresh').click();
    await ui.flush();
    assert.deepEqual(ui.getById('album-timeline').querySelectorAll('.album-tile').map(t => t.dataset.photoId), ['selfie_ok_1']);
  }

  // P2-01 (frontend) & P2-03 (lightbox across page 2 deletion): 120 items loaded across 2 pages
  {
    let dbItems = Array.from({ length: 120 }, (_, i) => ({
      id: `p_${String(i).padStart(3, '0')}`,
      kind: 'selfie',
      category: 'selfie',
      source_channel: 'wechat',
      created_at: now - i * 1000,
      width: 120,
      height: 160,
      image_url: `/api/companions/1/album/p_${String(i).padStart(3, '0')}/image`,
      download_url: `/api/companions/1/album/p_${String(i).padStart(3, '0')}/image?download=1`,
    }));
    const batchChunks = [];
    let failSecondBatch = true;
    const downloadedUrls = [];

    const ui = await bootAlbumUi(async (url, init = {}) => {
      const sUrl = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      if (method === 'GET' && sUrl.includes('/album?')) {
        const u = new URL('http://local' + sUrl);
        const limit = Number(u.searchParams.get('limit')) || 60;
        const offset = Number(u.searchParams.get('offset')) || 0;
        const slice = dbItems.slice(offset, offset + limit);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: {
              companion: { id: 1, name: '苏晴' },
              items: slice,
              total: dbItems.length,
              has_more: offset + slice.length < dbItems.length,
              counts: { all: dbItems.length, selfie: dbItems.length, wardrobe: 0, scenery: 0, date: 0, legacy: 0 },
              legacy_status: {},
            },
          }),
        };
      }
      if (method === 'DELETE' && sUrl.includes('/album/')) {
        const targetId = decodeURIComponent(sUrl.split('/').pop());
        dbItems = dbItems.filter(it => it.id !== targetId);
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, data: { deleted: true, photo_id: targetId, deleted_local: true, deleted_r2: true, local_status: 'deleted', r2_status: 'deleted', cleanup_partial: false } }),
        };
      }
      if (method === 'POST' && sUrl.endsWith('/album/batch-delete')) {
        const body = JSON.parse(init.body || '{}');
        batchChunks.push(body.photo_ids);
        assert.ok(body.photo_ids.length <= 100, 'frontend batch chunk must never exceed 100');
        if (failSecondBatch && batchChunks.length === 2) {
          return { ok: false, status: 500, json: async () => ({ ok: false, error: 'simulated batch #2 error' }) };
        }
        const delSet = new Set(body.photo_ids);
        dbItems = dbItems.filter(it => !delSet.has(it.id));
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, data: { deleted_count: body.photo_ids.length, deleted_ids: body.photo_ids, failed_local_count: 0, failed_r2_count: 0, preserved_shared_count: 0, cleanup_partial: false } }),
        };
      }
      if (sUrl.includes('download=1')) {
        downloadedUrls.push(sUrl);
        return { ok: true, status: 200, blob: async () => new Blob([pngPortrait], { type: 'image/png' }), headers: new Headers({ 'Content-Disposition': 'attachment; filename="test.png"' }) };
      }
      return { ok: true, status: 200, blob: async () => new Blob([pngPortrait], { type: 'image/png' }), headers: new Headers() };
    });

    // Load page 2 so 120 items are loaded
    await ui.getById('btn-load-more').click();
    await ui.flush();
    assert.equal(ui.getById('album-timeline').querySelectorAll('.album-tile').length, 120);

    // P2-03: Open item at index 65 (p_065), delete it from lightbox -> refreshes 119 items, moves cleanly to p_066
    const tile65 = ui.getById('album-timeline').querySelectorAll('.album-tile').find(t => t.dataset.photoId === 'p_065');
    await tile65.click();
    assert.equal(ui.getById('album-lightbox').classList.contains('hidden'), false);
    await ui.getById('btn-lb-delete').click();
    await ui.getById('btn-confirm-ok').click();
    await ui.flush();
    assert.equal(ui.getById('album-timeline').querySelectorAll('.album-tile').length, 119);
    assert.equal(ui.getById('album-lightbox').classList.contains('hidden'), false);

    // Download from lightbox must target p_066 (never undefined!)
    await ui.getById('btn-lb-download').click();
    await ui.flush();
    assert.equal(downloadedUrls.at(-1), '/api/companions/1/album/p_066/image?download=1');

    // Delete last item p_119 from lightbox -> moves cleanly to p_118
    await ui.getById('btn-lb-close').click();
    const tileLast = ui.getById('album-timeline').querySelectorAll('.album-tile').find(t => t.dataset.photoId === 'p_119');
    await tileLast.click();
    await ui.getById('btn-lb-delete').click();
    await ui.getById('btn-confirm-ok').click();
    await ui.flush();
    await ui.getById('btn-lb-download').click();
    await ui.flush();
    assert.equal(downloadedUrls.at(-1), '/api/companions/1/album/p_118/image?download=1');
    await ui.getById('btn-lb-close').click();

    // P2-01 (frontend): Select all 118 remaining items, fail chunk #2 (18 items), verify chunk sizes [100, 18], 18 items kept selected for retry, then retry succeeds!
    await ui.getById('btn-toggle-select').click();
    await ui.getById('btn-select-all').click();
    await ui.getById('btn-batch-delete').click();
    await ui.getById('btn-confirm-ok').click();
    await ui.flush();
    assert.deepEqual(batchChunks.map(c => c.length), [100, 18]);
    assert.equal(dbItems.length, 18);
    assert.equal(ui.getById('album-batch-bar').classList.contains('hidden'), false);
    assert.equal(ui.getById('album-batch-count').textContent, '已选 18 张');
    assert.equal(ui.getById('album-status-msg').classList.contains('is-error'), true);

    failSecondBatch = false;
    await ui.getById('btn-batch-delete').click();
    await ui.getById('btn-confirm-ok').click();
    await ui.flush();
    assert.deepEqual(batchChunks.map(c => c.length), [100, 18, 18]);
    assert.equal(dbItems.length, 0);
    assert.equal(ui.getById('album-batch-bar').classList.contains('hidden'), true);
    assert.equal(ui.getById('album-status-msg').classList.contains('is-error'), false);
  }

  console.log('photo_album_phase2_check: ALL PASSED (API + R2 fallback + legacy import + cascading cleanup + P1/P2 counterexamples + Web UI)');
} finally {
  mock.restoreAll();
  if (server) await new Promise(resolveClose => server.close(resolveClose));
  db?.close();
  rmSync(root, { recursive: true, force: true });
}
