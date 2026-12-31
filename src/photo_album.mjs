import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import {
  createAlbumPhotoJob, supersedeActiveAlbumJobsAndCreate, getActiveGeneratingAlbumJob,
  markAlbumPhotoReady, markAlbumPhotoFailed, markInterruptedAlbumJobsUnknown, getAlbumPhotoById,
  getActiveWechatBinding, createPhotoDelivery, updatePhotoDeliveryStatus, markHerPromiseDelivered,
  hasAcceptedDelivery, insertPhotoLog, saveMessage, markPhotoSent,
  listAlbumFileAndR2Index, findAlbumPhotoByLegacyKey, upsertLegacyAlbumPhoto, deleteAlbumPhotoById,
  getDeletedLegacyPhotoNames, backfillLegacyAlbumPhotoR2, hasAnyAlbumPhotoByR2Key,
  listPhotoLogs,
} from './db.mjs';
import { deleteAsset, isR2Configured, mimeFromFilename, mirrorBufferToR2Quietly, readAssetBuffer } from './storage.mjs';
import { uploadFile } from './media.mjs';
import { sendMessageItemDetailed } from './ilink.mjs';
import { log } from './logger.mjs';
import { indexCompanionPhotoBuffer, indexCompanionPhotoFile } from './photo_identity.mjs';
export { normalizeOutfitSnapshot } from './wardrobe.mjs';

function albumSubjectMode(photo, result = null) {
  if (!photo) return 'self';
  if (photo.kind === 'scenery') return 'scenery';
  if (photo.kind === 'date_photo') {
    if (typeof result?.hasUserRef === 'boolean') return result.hasUserRef ? 'couple' : 'self';
    const base = path.basename(String(photo.file_path || ''));
    if (/^couple_/i.test(base)) return 'couple';
    if (/^(?:date|cyber)_/i.test(base)) return 'self';
    if (/双人|同框|合影|合照|couple/i.test(`${photo.activity || ''} ${photo.prompt_summary || ''}`)) return 'couple';
  }
  return 'self';
}

const inflightAlbumJobs = new Map();
const pendingDeliveries = new Map();
const withinWindow = photo => Date.now() - photo.created_at <= (Number(process.env.PHOTO_AUTO_SEND_WINDOW_MS) || 600_000);

function bindingMatches(photo, deps) {
  const binding = (deps.getActiveWechatBinding || getActiveWechatBinding)(photo.recipient_id, photo.bot_id);
  return Number(binding?.companion_id) === photo.companion_id;
}

async function originalBuffer(photo, deps) {
  try {
    const data = await readFile(photo.file_path);
    await sharp(data).metadata();
    return data;
  } catch (e) {
    if (e.code && e.code !== 'ENOENT') throw e;
  }
  if (!photo.r2_key) return null;
  let asset;
  try {
    asset = await (deps.readAssetBuffer || readAssetBuffer)('r2://' + photo.r2_key);
  } catch (e) {
    if (e.message === 'R2 GET HTTP 404') return null;
    throw e; // A transient storage error cannot authorize a new paid generation.
  }
  if (!asset?.buffer?.length) return null;
  await sharp(asset.buffer).metadata();
  await mkdir(path.dirname(photo.file_path), { recursive: true });
  await writeFile(photo.file_path, asset.buffer);
  return asset.buffer;
}

export function deliverAlbumPhoto(options) {
  const id = options.photoId;
  if (pendingDeliveries.has(id)) return pendingDeliveries.get(id);
  const task = deliver(options).finally(() => pendingDeliveries.delete(id));
  pendingDeliveries.set(id, task);
  return task;
}

async function deliver({ photoId, ctx, contextToken, triggerMessageId, reason = 'initial', category = null, deps = {} }) {
  const photo = getAlbumPhotoById(photoId);
  if (!photo || !['ready', 'degraded_ready'].includes(photo.generation_status)) return { ok: false, code: 'not_ready' };
  const row = createPhotoDelivery({ photoId, triggerMessageId, reason });
  function finish(status, code = status, info = {}) {
    updatePhotoDeliveryStatus(row.id, { ...info, status, lastError: info.error || (status === 'accepted' ? null : code) });
    return { ok: status === 'accepted', status, code };
  }
  function blocked() {
    const current = getAlbumPhotoById(photoId);
    if (!current || (reason !== 'manual_resend' && (current.is_superseded || !current.auto_send))
        || (['initial', 'auto_makeup'].includes(reason) && !withinWindow(current))) return 'skipped_superseded';
    if (/^(0|false|off|no)$/i.test(process.env.PHOTO_SEND_ENABLED || '')) return 'failed';
    if (!bindingMatches(current, deps) || (ctx?.botId && ctx.botId !== current.bot_id)) return 'skipped_binding';
    return null;
  }
  try {
    const skip = blocked();
    if (skip) return finish(skip);
    const original = await originalBuffer(photo, deps);
    if (!original) return finish('failed', 'asset_missing');
    // Keep the WeChat derivative in memory only. Never overwrite or re-log the original.
    const derivative = sharp(original).rotate();
    if (['selfie', 'scenery'].includes(photo.kind)) {
      const [width, height] = { '4:3': [1440, 1080], '1:1': [1080, 1080] }[photo.aspect] || [1080, 1440];
      derivative.resize(width, height, { fit: 'cover', position: 'north' });
    } else {
      derivative.resize(1800, 1800, { fit: 'inside', withoutEnlargement: true });
    }
    const data = await derivative.jpeg({ quality: 92 }).toBuffer();
    try {
      await indexCompanionPhotoBuffer(photo.companion_id, data, {
        photoId: photo.id,
        sourceKind: photo.kind,
        variant: 'wechat_derivative',
        filePath: photo.file_path,
        subjectMode: albumSubjectMode(photo),
        activity: photo.activity || null,
        caption: photo.caption || null,
        itemIdsJson: photo.item_ids_json || null,
        createdAt: photo.ready_at || photo.created_at,
      });
    } catch (e) { log('warn', '[Album] delivery fingerprint index: ' + e.message); }
    const { item } = await (deps.uploadFile || uploadFile)({
      data, fileName: photoId + '.jpg', toUserId: photo.recipient_id, ctx, mediaType: 'image',
    });
    const changed = blocked();
    if (changed) return finish(changed);
    const repeated = hasAcceptedDelivery(photoId);
    const sent = await (deps.sendMessageItemDetailed || sendMessageItemDetailed)(
      ctx, photo.recipient_id, item, contextToken, { _allowQueue: false },
    );
    if (sent.status !== 'accepted') return finish(sent.status === 'rate_limited' ? 'rate_limited' : 'failed', sent.status, sent);
    const result = finish('accepted', 'accepted', sent);
    try {
      const loopId = getAlbumPhotoById(photoId)?.promise_loop_id;
      if (loopId) markHerPromiseDelivered(loopId);
      if (!repeated) {
        markPhotoSent(photo.companion_id, [photo.activity, photo.caption].filter(Boolean).join(' / '));
        insertPhotoLog(photo.companion_id, {
          file: path.basename(photo.file_path || ''),
          width: photo.width,
          height: photo.height,
          category: category || null,
          shotMode: photo.shot_mode,
          aspect: photo.aspect,
        });
      }
      saveMessage({ msgId: 'album_' + row.id, fromUser: photo.bot_id, toUser: photo.recipient_id,
        msgType: 'image', content: (repeated ? '重发照片：' : '照片：') + (photo.activity || photo.kind), direction: 'out' });
    } catch (e) { log('warn', '[Album] delivery history: ' + e.message); }
    return result;
  } catch (e) {
    return finish('failed', 'delivery_failed', { error: e.message });
  }
}

export function recoverPhotoAlbumOnStartup() {
  return markInterruptedAlbumJobsUnknown();
}

export async function runAlbumPhotoJob(options) {
  const requestId = options.requestId || randomUUID();
  const job = { ...options, requestId };
  const key = JSON.stringify([job.companionId, job.botId, job.recipientId, requestId]);
  if (!job.retake && inflightAlbumJobs.has(key)) return inflightAlbumJobs.get(key);
  let photo;
  try {
    photo = job.retake ? supersedeActiveAlbumJobsAndCreate(job) : createAlbumPhotoJob(job);
  } catch (e) {
    if (e.code !== 'SQLITE_CONSTRAINT_UNIQUE') throw e;
    const active = getActiveGeneratingAlbumJob({ companionId: job.companionId, recipientId: job.recipientId, botId: job.botId, requestId });
    if (!active) throw e;
    return { photo: active, delivery: null };
  }
  const task = executeJob(photo, job);
  inflightAlbumJobs.set(key, task);
  try { return await task; }
  finally { if (inflightAlbumJobs.get(key) === task) inflightAlbumJobs.delete(key); }
}

async function executeJob(photo, { generate, onProgress, ctx, contextToken, deps = {}, reason }) {
  const started = Date.now();
  const hardTimeoutMs = Number(process.env.PHOTO_TRYON_HARD_TIMEOUT_MS) || 300_000;
  const shouldUpdateCover = () => {
    const current = getAlbumPhotoById(photo.id);
    return current?.generation_status === 'generating' && !current.is_superseded &&
      (current.source_channel === 'web' || (current.auto_send && withinWindow(current) && bindingMatches(current, deps)));
  };
  let hardTimer, progressTimer, noticed = false, expired = false;
  const deadline = new Promise((resolve, reject) => {
    function expire() {
      expired = true;
      reject(new Error('album_generation_timeout'));
    }
    hardTimer = setTimeout(expire, hardTimeoutMs);
    function onTwoPass() {
      if (expired) return;
      clearTimeout(hardTimer);
      hardTimer = setTimeout(expire, Math.max(1, Math.max(hardTimeoutMs, 360_000) - (Date.now() - started)));
    }
    if (onProgress) progressTimer = setTimeout(async () => {
      try {
        if (!shouldUpdateCover()) return;
        noticed = true;
        await onProgress(photo);
      } catch (e) { log('warn', '[Album] progress: ' + e.message); }
    }, Number(process.env.PHOTO_PROGRESS_NOTICE_MS) || 50_000);
    // Defer invocation until the in-process lock has been installed.
    Promise.resolve().then(() => generate({ photo, shouldUpdateCover, onTwoPass })).then(async output => {
      // 删除人设或硬超时后才返回的结果已没有可关联的生成任务。
      if (expired || !getAlbumPhotoById(photo.id)) {
        if (output?.filePath) await deleteAsset(output.filePath);
        if (output?.r2Key) await deleteAsset('r2://' + output.r2Key);
        reject(new Error('album_job_removed'));
        return;
      }
      resolve(output);
    }).catch(reject);
  });
  let result, ready;
  try {
    result = await deadline;
    if (!result?.filePath) throw new Error(result?.code || 'missing_original');
    const { width, height } = await sharp(result.filePath).metadata();
    ready = markAlbumPhotoReady(photo.id, { ...result, width, height });
    if (!ready) throw new Error('album_job_removed');
    try {
      const outfitSummary = Array.isArray(result?.items) && result.items.length
        ? result.items.map(it => [it.color, it.name].filter(Boolean).join('')).filter(Boolean).join('、').slice(0, 120)
        : null;
      await indexCompanionPhotoFile(ready.companion_id, ready.file_path, {
        photoId: ready.id,
        sourceKind: ready.kind,
        variant: 'original',
        subjectMode: albumSubjectMode(ready, result),
        activity: ready.activity || null,
        caption: ready.caption || null,
        outfitSummary,
        itemIdsJson: ready.item_ids_json || null,
        createdAt: ready.ready_at || ready.created_at,
        alsoIndexAspectCrop: ['selfie', 'scenery'].includes(ready.kind),
        aspect: ready.aspect || '3:4',
      });
    } catch (e) { log('warn', '[Album] fingerprint index: ' + e.message); }
  } catch (e) {
    markAlbumPhotoFailed(photo.id, { errorMessage: e.message });
    throw e;
  } finally {
    clearTimeout(progressTimer);
    clearTimeout(hardTimer);
  }
  if (ready.source_channel === 'web' && !ready.auto_send) {
    try {
      insertPhotoLog(photo.companion_id, {
        file: path.basename(result.filePath),
        width: ready.width,
        height: ready.height,
        category: result.category || null,
        shotMode: ready.shot_mode,
        aspect: ready.aspect,
      });
    } catch (e) { log('warn', '[Album] photo log: ' + e.message); }
  }
  const delivery = ready.auto_send && !ready.is_superseded && withinWindow(ready)
    ? await deliverAlbumPhoto({
        photoId: ready.id,
        ctx,
        contextToken,
        deps,
        reason: reason || (noticed ? 'auto_makeup' : 'initial'),
        category: result.category || null,
      })
    : null;
  return { photo: ready, result, delivery };
}

const LEGACY_IMAGE_EXT_RE = /\.(png|jpe?g|webp)$/i;
const LEGACY_NO_FACE_SHOT_MODES = new Set(['SCENERY', 'ACTIVITY_POV']);
const LEGACY_NO_FACE_CATEGORIES = new Set(['sky', 'food', 'trophy', 'thought_of_you', 'activity_pov']);

export function classifyAlbumCategory(row) {
  if (String(row?.request_id || '').startsWith('legacy:')) return 'legacy';
  if (['wardrobe_tryon', 'today_ootd', 'delivery_unbox'].includes(row?.kind)) return 'wardrobe';
  if (row?.kind === 'scenery') return 'scenery';
  if (row?.kind === 'date_photo') return 'date';
  return 'selfie';
}

export function resolveVisualRootsForCompanion(companionId) {
  const cid = String(companionId || '').trim();
  if (!/^\d+$/.test(cid)) return [];
  const roots = [
    path.resolve(process.env.PHOTO_VISUAL_IDENTITY_DIR || path.join(process.cwd(), 'data', 'companion_visuals'), cid),
    path.resolve(process.cwd(), 'data', 'companion_visuals', cid),
  ];
  if (process.env.XIYU_DATA_DIR) {
    roots.push(path.resolve(process.env.XIYU_DATA_DIR, 'companion_visuals', cid));
  }
  return [...new Set(roots)];
}

export function isSafeCompanionFilePath(companionId, filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const roots = resolveVisualRootsForCompanion(companionId);
  if (!roots.length) return false;
  const resolved = path.resolve(filePath);
  return roots.some(root => resolved.startsWith(root + path.sep));
}

export function resolveSafeAlbumFilePath(companionId, filePath) {
  if (!isSafeCompanionFilePath(companionId, filePath)) return null;
  const resolved = path.resolve(filePath);
  try {
    return statSync(resolved).isFile() ? resolved : null;
  } catch {
    return null;
  }
}

export async function readAlbumPhotoBuffer(photo, deps = {}) {
  if (!photo) return null;
  const safePath = resolveSafeAlbumFilePath(photo.companion_id, photo.file_path);
  if (safePath) {
    try {
      const buffer = await readFile(safePath);
      if (buffer?.length) {
        return {
          buffer,
          contentType: mimeFromFilename(safePath),
          fileName: path.basename(safePath),
        };
      }
    } catch (e) {
      if (e.code && e.code !== 'ENOENT') throw e;
    }
  }
  if (!photo.r2_key) return null;
  try {
    const asset = await (deps.readAssetBuffer || readAssetBuffer)('r2://' + photo.r2_key);
    if (!asset?.buffer?.length) return null;
    return {
      buffer: asset.buffer,
      contentType: asset.contentType || mimeFromFilename(photo.r2_key),
      fileName: path.basename(photo.r2_key),
    };
  } catch (e) {
    if (e.message === 'R2 GET HTTP 404') return null;
    throw e;
  }
}

export const ALBUM_BATCH_DELETE_MAX = 100;
const isIncompleteCleanupStatus = status => status === 'failed' || status === 'skipped_unconfigured' || status === 'skipped_unsafe';

export async function deleteAlbumPhotoWithAssets(companionId, photoId, deps = {}) {
  const result = (deps.deleteAlbumPhotoById || deleteAlbumPhotoById)(companionId, photoId);
  if (!result) return null;

  const delAsset = deps.deleteAsset || deleteAsset;
  const fileExistsFn = deps.existsSync || existsSync;
  const r2ConfiguredFn = deps.isR2Configured || isR2Configured;

  let deletedLocal = false;
  let localStatus = 'none';
  if (result.photo.file_path) {
    if (result.sharedLocal) {
      localStatus = 'preserved_shared';
    } else if (!result.localPathToDelete || !isSafeCompanionFilePath(companionId, result.localPathToDelete)) {
      localStatus = 'skipped_unsafe';
    } else if (!fileExistsFn(result.localPathToDelete)) {
      localStatus = 'not_found';
    } else {
      try {
        deletedLocal = Boolean(await delAsset(result.localPathToDelete));
        localStatus = deletedLocal ? 'deleted' : 'failed';
      } catch (e) {
        deletedLocal = false;
        localStatus = 'failed';
        log('warn', `[Album] local asset delete failed photo=${result.photo.id}: ${e.message}`);
      }
      if (localStatus === 'failed') {
        log('warn', `[Album] local asset delete returned false photo=${result.photo.id}`);
      }
    }
  }

  let deletedR2 = false;
  let r2Status = 'none';
  const cleanR2Key = String(result.r2KeyToDelete || '').replace(/^\/+/, '');
  if (result.photo.r2_key) {
    if (result.sharedR2) {
      r2Status = 'preserved_shared';
    } else if (!cleanR2Key || !cleanR2Key.startsWith(`companions/${companionId}/`)) {
      r2Status = 'skipped_unsafe';
    } else if (!r2ConfiguredFn()) {
      r2Status = 'skipped_unconfigured';
    } else {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          if (await delAsset('r2://' + cleanR2Key)) {
            deletedR2 = true;
            break;
          }
        } catch (e) {
          log('warn', `[Album] r2 delete attempt ${attempt}/2 failed photo=${result.photo.id}: ${e.message}`);
        }
      }
      r2Status = deletedR2 ? 'deleted' : 'failed';
    }
  }

  return {
    deleted: true,
    photoId: result.photo.id,
    deletedLocal,
    deletedR2,
    localStatus,
    r2Status,
    cleanupPartial: isIncompleteCleanupStatus(localStatus) || isIncompleteCleanupStatus(r2Status),
  };
}

export async function deleteAlbumPhotosBatchWithAssets(companionId, photoIds = [], deps = {}) {
  const uniqueIds = [...new Set((Array.isArray(photoIds) ? photoIds : [])
    .map(id => (typeof id === 'string' ? id.trim() : ''))
    .filter(Boolean))];
  if (uniqueIds.length > ALBUM_BATCH_DELETE_MAX) {
    throw Object.assign(new Error(`单次最多批量删除 ${ALBUM_BATCH_DELETE_MAX} 张照片`), {
      statusCode: 400,
      code: 'BATCH_LIMIT_EXCEEDED',
    });
  }

  const deletedIds = [];
  let failedLocalCount = 0;
  let failedR2Count = 0;
  let preservedSharedCount = 0;
  for (const photoId of uniqueIds) {
    const out = await deleteAlbumPhotoWithAssets(companionId, photoId, deps);
    if (!out?.deleted) continue;
    deletedIds.push(out.photoId);
    if (isIncompleteCleanupStatus(out.localStatus)) failedLocalCount++;
    if (isIncompleteCleanupStatus(out.r2Status)) failedR2Count++;
    if (out.localStatus === 'preserved_shared' || out.r2Status === 'preserved_shared') {
      preservedSharedCount++;
    }
  }
  return {
    deletedCount: deletedIds.length,
    deletedIds,
    failedLocalCount,
    failedR2Count,
    preservedSharedCount,
    cleanupPartial: failedLocalCount > 0 || failedR2Count > 0,
  };
}

export function parseLegacyFilenameTimestamp(fileName, fallbackMs = Date.now()) {
  const base = path.basename(String(fileName || ''));
  const m = base.match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/);
  if (!m) return fallbackMs;
  const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+08:00`);
  return Number.isFinite(ms) ? ms : fallbackMs;
}

export function scanLegacyGeneratedPhotos(companionId) {
  const roots = resolveVisualRootsForCompanion(companionId);
  const primaryRoot = roots[0];
  const generatedDir = primaryRoot ? path.join(primaryRoot, 'generated') : null;
  const deletedLegacy = getDeletedLegacyPhotoNames(companionId);
  const files = [];

  if (generatedDir) {
    let entries;
    try { entries = readdirSync(generatedDir); } catch { entries = []; }
    for (const fileName of entries) {
      if (!LEGACY_IMAGE_EXT_RE.test(fileName)) continue;
      if (deletedLegacy.has(fileName)) continue;
      const fullPath = path.join(generatedDir, fileName);
      let st;
      try { st = statSync(fullPath); } catch { st = null; }
      if (!st?.isFile()) continue;
      files.push({
        fileName,
        filePath: fullPath,
        createdAt: parseLegacyFilenameTimestamp(fileName, Math.trunc(st.mtimeMs || Date.now())),
        size: st.size,
      });
    }
  }

  files.sort((a, b) => a.createdAt - b.createdAt || a.fileName.localeCompare(b.fileName));
  const indexRows = listAlbumFileAndR2Index(companionId);
  const byRequestId = new Map();
  const byFilePath = new Map();
  for (const row of indexRows) {
    if (row.request_id) byRequestId.set(row.request_id, row);
    if (row.file_path) byFilePath.set(path.resolve(row.file_path), row);
  }

  let unimportedCount = 0;
  let missingR2Count = 0;
  for (const f of files) {
    const existing = byRequestId.get(`legacy:${f.fileName}`) || byFilePath.get(path.resolve(f.filePath));
    if (!existing) {
      unimportedCount++;
      missingR2Count++;
    } else if (!existing.r2_key) {
      missingR2Count++;
    }
  }

  return {
    dir: generatedDir,
    totalFiles: files.length,
    unimportedCount,
    missingR2Count,
    files,
  };
}

function buildLegacyLogMatcher(companionId) {
  const rows = listPhotoLogs(companionId, { limit: 1000 });
  const byFile = new Map();
  const dated = [];
  for (const row of rows) {
    if (row?.file) byFile.set(path.basename(String(row.file)), row);
    const ts = row?.created_at ? Date.parse(row.created_at) : NaN;
    if (Number.isFinite(ts)) dated.push({ row, ts });
  }
  return (fileName, createdAt) => {
    const base = path.basename(String(fileName || ''));
    if (byFile.has(base)) return byFile.get(base);
    let best = null;
    let bestDiff = 15_001;
    for (const entry of dated) {
      const diff = Math.abs(entry.ts - createdAt);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = entry.row;
      }
    }
    return best;
  };
}

export async function importLegacyGeneratedPhotos(companionId, { uploadToR2 = true, deps = {} } = {}) {
  const scan = scanLegacyGeneratedPhotos(companionId);
  const r2Enabled = Boolean(uploadToR2 && (deps.isR2Configured || isR2Configured)());
  const findLog = buildLegacyLogMatcher(companionId);
  const findExisting = deps.findAlbumPhotoByLegacyKey || findAlbumPhotoByLegacyKey;
  const mirrorFn = deps.mirrorBufferToR2Quietly || mirrorBufferToR2Quietly;
  const upsertFn = deps.upsertLegacyAlbumPhoto || upsertLegacyAlbumPhoto;
  const backfillFn = deps.backfillLegacyAlbumPhotoR2 || backfillLegacyAlbumPhotoR2;
  const hasR2RefFn = deps.hasAnyAlbumPhotoByR2Key || hasAnyAlbumPhotoByR2Key;
  const delAsset = deps.deleteAsset || deleteAsset;
  const getDeletedNamesFn = deps.getDeletedLegacyPhotoNames || getDeletedLegacyPhotoNames;
  const fileExistsFn = deps.existsSync || existsSync;

  async function cleanupOrphanUploadedR2(key) {
    if (!key) return;
    if (hasR2RefFn(companionId, key)) return;
    await delAsset('r2://' + key).catch(() => false);
  }

  let imported = 0;
  let backfilled = 0;
  let skipped = 0;
  let failed = 0;
  let r2Uploaded = 0;

  for (const file of scan.files) {
    if (getDeletedNamesFn(companionId).has(file.fileName)) {
      skipped++;
      continue;
    }

    const existing = findExisting(companionId, `legacy:${file.fileName}`, file.filePath);
    if (existing && (existing.r2_key || !r2Enabled)) {
      skipped++;
      continue;
    }

    try {
      const buffer = await readFile(file.filePath);
      const meta = await sharp(buffer).metadata();
      const swapped = meta?.orientation >= 5 && meta?.orientation <= 8;
      const width = swapped ? (meta.height || null) : (meta.width || null);
      const height = swapped ? (meta.width || null) : (meta.height || null);

      const logRow = findLog(file.fileName, file.createdAt);
      const shotMode = logRow?.shot_mode ? String(logRow.shot_mode) : null;
      const logCategory = logRow?.category ? String(logRow.category).toLowerCase() : '';
      const isScenery = LEGACY_NO_FACE_SHOT_MODES.has(String(shotMode || '').toUpperCase())
        || LEGACY_NO_FACE_CATEGORIES.has(logCategory);
      const kind = isScenery ? 'scenery' : 'selfie';
      let aspect = logRow?.aspect || null;
      if (!aspect && width && height) {
        aspect = width > height ? '4:3' : width === height ? '1:1' : '3:4';
      }

      let uploadedKey = null;
      let uploadedPublicUrl = null;
      if (r2Enabled) {
        const key = `companions/${companionId}/album/legacy_${file.fileName}`;
        const mirrored = await mirrorFn(key, buffer, mimeFromFilename(file.fileName));
        if (mirrored?.key) {
          uploadedKey = mirrored.key;
          uploadedPublicUrl = mirrored.publicUrl || null;
        }
      }

      if (existing) {
        if (!uploadedKey) {
          skipped++;
          continue;
        }
        const updated = backfillFn({
          companionId,
          photoId: existing.id,
          r2Key: uploadedKey,
          publicUrl: uploadedPublicUrl,
          width,
          height,
          aspect,
          shotMode,
        });
        if (updated) {
          backfilled++;
          r2Uploaded++;
        } else {
          await cleanupOrphanUploadedR2(uploadedKey);
          skipped++;
        }
        continue;
      }

      if (getDeletedNamesFn(companionId).has(file.fileName) || !fileExistsFn(file.filePath)) {
        await cleanupOrphanUploadedR2(uploadedKey);
        skipped++;
        continue;
      }

      const saved = upsertFn({
        companionId,
        fileName: file.fileName,
        filePath: file.filePath,
        kind,
        r2Key: uploadedKey,
        publicUrl: uploadedPublicUrl,
        width,
        height,
        aspect,
        shotMode,
        activity: isScenery ? '早期随拍风景' : '早期日常留影',
        createdAt: file.createdAt,
      });

      if (saved.status === 'imported') {
        imported++;
        if (uploadedKey) r2Uploaded++;
      } else if (saved.status === 'backfilled') {
        backfilled++;
        if (uploadedKey) r2Uploaded++;
      } else {
        if (uploadedKey && saved.photo?.r2_key !== uploadedKey) {
          await cleanupOrphanUploadedR2(uploadedKey);
        }
        skipped++;
      }
    } catch (e) {
      failed++;
      log('warn', `[Album] legacy import failed file=${file.fileName}: ${e.message}`);
    }
  }

  return {
    scanned: scan.totalFiles,
    imported,
    backfilled,
    skipped,
    failed,
    r2Uploaded,
  };
}
