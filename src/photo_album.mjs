import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import {
  createAlbumPhotoJob, supersedeActiveAlbumJobsAndCreate, getActiveGeneratingAlbumJob,
  markAlbumPhotoReady, markAlbumPhotoFailed, markInterruptedAlbumJobsUnknown, getAlbumPhotoById,
  getActiveWechatBinding, createPhotoDelivery, updatePhotoDeliveryStatus, markHerPromiseDelivered,
  hasAcceptedDelivery, insertPhotoLog, saveMessage, markPhotoSent,
} from './db.mjs';
import { deleteAsset, readAssetBuffer } from './storage.mjs';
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
