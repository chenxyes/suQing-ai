/**
 * 伴侣照片自识模块（双层防失忆机制）：
 *   1. Layer 1：确定性感知指纹（SHA-256 + 128-bit dhash/vhash + 4x4 sRGB 色彩签名）
 *      对微信二次压缩、缩放与竖屏北裁切零 LLM 成本秒级认出，同时懒回填历史存量图。
 *   2. Layer 2：多图视觉身份核验（[本人定妆参考照, 入站图] 对比，单图模型自动降级左右拼接图）
 *      兜底极度裁剪、截屏、加滤镜或未入库的人像照，严格抗误报。
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { recognizeImage } from './ai.mjs';
import {
  findPhotoFingerprintsBySha256,
  getAppSetting,
  getWardrobeItem,
  listAlbumCandidates,
  listLegacyUnclassifiedFingerprints,
  listPhotoFingerprints,
  listPhotoFingerprintSources,
  listPhotoFingerprintSyncMeta,
  listPhotoLogs,
  updatePhotoFingerprintClassification,
  upsertPhotoFingerprint,
  upsertPhotoFingerprintSource,
} from './db.mjs';
import { log } from './logger.mjs';
import { readAssetBuffer } from './storage.mjs';
import { getVisualIdentity, selectReferenceImage, VISUAL_IDENTITY_ROOT } from './visual_identity.mjs';

const CURRENT_CLASSIFICATION_VERSION = 2;

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const PERSON_SIGNAL_RE = /女孩|女生|女子|姑娘|少女|女人|女性|美女|小姐姐|人像|自拍|镜前|对镜|脸|五官|头发|刘海|长发|短发|马尾|丸子头|双眼|微笑|穿搭|连衣裙|半身裙|上衣|外套|毛衣|卫衣|衬衫|裙子|侧脸|正脸|半身|全身|woman|girl|female|selfie|portrait|face|person/i;
const NO_PERSON_SIGNAL_RE = /(?:画面(?:里|中)?(?:没有人物|无人|没人)|无人|没有人物|无人物|纯风景|纯景物|空镜)/;
const NO_FACE_SHOT_MODES = new Set(['SCENERY', 'ACTIVITY_POV']);
const NO_FACE_CATEGORIES = new Set(['sky', 'food', 'trophy', 'thought_of_you', 'activity_pov']);

const POPCOUNT_NIBBLE = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

const ASPECT_TARGET_HALF = {
  '3:4': [540, 720],
  '4:3': [720, 540],
  '1:1': [540, 540],
};

function envFlag(name, fallback = true) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(String(raw).toLowerCase());
}

export function isPhotoIdentityRecognitionEnabled() {
  return envFlag('PHOTO_IDENTITY_RECOGNITION_ENABLED', true);
}

function mimeFromFilePath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/png';
}

function popcountHex(hex) {
  let count = 0;
  const s = String(hex || '');
  for (let i = 0; i < s.length; i++) {
    const v = parseInt(s[i], 16);
    if (Number.isFinite(v)) count += POPCOUNT_NIBBLE[v];
  }
  return count;
}

function hammingHex64(a, b) {
  if (!a || !b || a.length !== b.length) return 64;
  let dist = 0;
  for (let i = 0; i < a.length; i++) {
    const va = parseInt(a[i], 16);
    const vb = parseInt(b[i], 16);
    if (!Number.isFinite(va) || !Number.isFinite(vb)) return 64;
    dist += POPCOUNT_NIBBLE[va ^ vb];
  }
  return dist;
}

function colorHexMad(a, b) {
  if (!a || !b || a.length !== b.length || a.length % 2 !== 0) return 255;
  const bytes = a.length / 2;
  let total = 0;
  for (let i = 0; i < a.length; i += 2) {
    const va = parseInt(a.slice(i, i + 2), 16);
    const vb = parseInt(b.slice(i, i + 2), 16);
    if (!Number.isFinite(va) || !Number.isFinite(vb)) return 255;
    total += Math.abs(va - vb);
  }
  return total / bytes;
}

function bitsToHex64(bits) {
  let out = '';
  for (let i = 0; i < 64; i += 4) {
    const nibble = (bits[i] << 3) | (bits[i + 1] << 2) | (bits[i + 2] << 1) | bits[i + 3];
    out += nibble.toString(16);
  }
  return out;
}

export async function computeImageFingerprint(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) return null;
  try {
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const meta = await sharp(buffer).metadata();
    const swapped = meta?.orientation >= 5 && meta?.orientation <= 8;
    const width = swapped ? (meta.height || null) : (meta.width || null);
    const height = swapped ? (meta.width || null) : (meta.height || null);

    const [dRaw, vRaw, cRaw] = await Promise.all([
      sharp(buffer).rotate().resize(9, 8, { fit: 'fill' }).greyscale().raw().toBuffer(),
      sharp(buffer).rotate().resize(8, 9, { fit: 'fill' }).greyscale().raw().toBuffer(),
      sharp(buffer).rotate().resize(4, 4, { fit: 'fill' }).removeAlpha().toColourspace('srgb').raw().toBuffer(),
    ]);

    if (dRaw.length !== 72 || vRaw.length !== 72 || cRaw.length !== 48) return null;

    const dBits = new Array(64);
    let idx = 0;
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        dBits[idx++] = dRaw[y * 9 + x] > dRaw[y * 9 + x + 1] ? 1 : 0;
      }
    }

    const vBits = new Array(64);
    idx = 0;
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        vBits[idx++] = vRaw[y * 8 + x] > vRaw[(y + 1) * 8 + x] ? 1 : 0;
      }
    }

    const dhash = bitsToHex64(dBits);
    const vhash = bitsToHex64(vBits);
    const colorSig = cRaw.toString('hex');

    let minGray = 255;
    let maxGray = 0;
    for (let i = 0; i < dRaw.length; i++) {
      if (dRaw[i] < minGray) minGray = dRaw[i];
      if (dRaw[i] > maxGray) maxGray = dRaw[i];
    }
    const setBits = popcountHex(dhash) + popcountHex(vhash);
    const lowEntropy = (maxGray - minGray) < 12 || setBits <= 4 || setBits >= 124;

    return { sha256, dhash, vhash, colorSig, width, height, lowEntropy };
  } catch {
    return null;
  }
}

export function compareFingerprints(a, b) {
  const miss = { matched: false, exact: false, hamming: 128, colorMad: 255, score: 999 };
  if (!a || !b) return miss;
  if (a.sha256 && b.sha256 && a.sha256 === b.sha256) {
    return { matched: true, exact: true, hamming: 0, colorMad: 0, score: 0 };
  }
  const lowA = Boolean(a.lowEntropy ?? a.low_entropy);
  const lowB = Boolean(b.lowEntropy ?? b.low_entropy);
  if (lowA || lowB) return miss;

  const wA = Number(a.width);
  const hA = Number(a.height);
  const wB = Number(b.width);
  const hB = Number(b.height);
  if (wA > 0 && hA > 0 && wB > 0 && hB > 0) {
    const arA = wA / hA;
    const arB = wB / hB;
    if (Math.max(arA / arB, arB / arA) > 1.28) return miss;
  }

  const hamming = hammingHex64(a.dhash, b.dhash) + hammingHex64(a.vhash, b.vhash);
  const colorMad = colorHexMad(a.colorSig ?? a.color_sig, b.colorSig ?? b.color_sig);
  const matched = (hamming <= 14 && colorMad <= 18) || (hamming <= 8 && colorMad <= 24);
  return { matched, exact: false, hamming, colorMad, score: hamming + colorMad * 0.5 };
}

export async function indexCompanionPhotoBuffer(companionId, buffer, meta = {}) {
  if (!isPhotoIdentityRecognitionEnabled()) return null;
  if (!companionId || !Buffer.isBuffer(buffer) || buffer.length < 16) return null;
  try {
    const fp = await computeImageFingerprint(buffer);
    if (!fp) return null;
    let outfitSummary = meta.outfitSummary || resolveOutfitSummary(companionId, meta.itemIdsJson) || null;
    if (!outfitSummary && meta.photoId) {
      const prev = listPhotoFingerprints(companionId, { limit: 100 }).find(r => r.photo_id === meta.photoId && r.outfit_summary);
      if (prev) outfitSummary = prev.outfit_summary;
    }
    const clsVer = Number(meta.classificationVersion) || CURRENT_CLASSIFICATION_VERSION;
    const resolvedPath = meta.filePath ? path.resolve(meta.filePath) : null;
    const row = upsertPhotoFingerprint({
      companionId,
      photoId: meta.photoId || null,
      sourceKind: meta.sourceKind || 'generated_legacy',
      variant: meta.variant || 'original',
      filePath: resolvedPath,
      sha256: fp.sha256,
      dhash: fp.dhash,
      vhash: fp.vhash,
      colorSig: fp.colorSig,
      width: fp.width,
      height: fp.height,
      lowEntropy: fp.lowEntropy,
      subjectMode: meta.subjectMode || 'self',
      activity: meta.activity || null,
      caption: meta.caption || null,
      outfitSummary,
      classificationVersion: clsVer,
      createdAt: meta.createdAt || Date.now(),
    });
    if (row && resolvedPath) {
      const st = (meta.fileMtimeMs != null && meta.fileSize != null) ? null : safeFileStat(resolvedPath);
      upsertPhotoFingerprintSource({
        companionId,
        filePath: resolvedPath,
        variant: row.variant || meta.variant || 'original',
        fingerprintId: row.id,
        sha256: row.sha256,
        sourceKind: meta.sourceKind || row.source_kind,
        fileMtimeMs: meta.fileMtimeMs ?? st?.mtimeMs ?? null,
        fileSize: meta.fileSize ?? st?.size ?? null,
        classificationVersion: clsVer,
      });
    }
    return row;
  } catch (e) {
    log('warn', `[PhotoIdentity] index buffer failed companion=${companionId}: ${e.message}`);
    return null;
  }
}

async function indexAspectCropForBuffer(companionId, raw, resolved, origWidth, origHeight, meta = {}) {
  if (!origWidth || !origHeight) return null;
  const [tw, th] = ASPECT_TARGET_HALF[meta.aspect] || ASPECT_TARGET_HALF['3:4'];
  const origAr = origWidth / origHeight;
  const targetAr = tw / th;
  if (Math.abs(origAr - targetAr) / targetAr <= 0.03) return null;
  const cropped = await sharp(raw)
    .rotate()
    .resize(tw, th, { fit: 'cover', position: 'north' })
    .jpeg({ quality: 92 })
    .toBuffer();
  return indexCompanionPhotoBuffer(companionId, cropped, {
    ...meta,
    filePath: resolved,
    variant: 'north_crop',
  });
}

export async function indexCompanionPhotoFile(companionId, filePath, meta = {}) {
  if (!isPhotoIdentityRecognitionEnabled()) return null;
  if (!companionId || !filePath || !existsSync(filePath)) return null;
  try {
    const resolved = path.resolve(filePath);
    const st = safeFileStat(resolved);
    const raw = await readFile(resolved);
    const enrichedMeta = {
      ...meta,
      filePath: resolved,
      fileMtimeMs: meta.fileMtimeMs ?? st?.mtimeMs ?? null,
      fileSize: meta.fileSize ?? st?.size ?? null,
    };
    let primary = null;
    if (!meta.skipOriginal) {
      primary = await indexCompanionPhotoBuffer(companionId, raw, {
        ...enrichedMeta,
        variant: meta.variant || 'original',
      });
    }
    if (meta.alsoIndexAspectCrop && !meta.skipCrop) {
      const origFp = primary || await computeImageFingerprint(raw);
      await indexAspectCropForBuffer(companionId, raw, resolved, origFp?.width, origFp?.height, enrichedMeta);
    }
    return primary;
  } catch (e) {
    log('warn', `[PhotoIdentity] index file failed companion=${companionId}: ${e.message}`);
    return null;
  }
}

async function indexFileWithReuseCheck(companionId, filePath, meta = {}) {
  if (!isPhotoIdentityRecognitionEnabled() || !companionId || !filePath || !existsSync(filePath)) {
    return { row: null, reusedExisting: false };
  }
  try {
    const resolved = path.resolve(filePath);
    const variant = meta.variant || 'original';
    const st = safeFileStat(resolved);
    const raw = await readFile(resolved);
    const clsVer = Number(meta.classificationVersion) || CURRENT_CLASSIFICATION_VERSION;
    const sha256 = createHash('sha256').update(raw).digest('hex');
    const existingFp = findPhotoFingerprintsBySha256(companionId, sha256).find(r => r.variant === variant);

    if (existingFp) {
      let fpRow = existingFp;
      const desiredKind = meta.sourceKind || existingFp.source_kind;
      const needsEnrich = (meta.photoId && !existingFp.photo_id)
        || (existingFp.source_kind === 'generated_legacy' && (
          (existingFp.classification_version || 1) < clsVer
          || (desiredKind && desiredKind !== 'generated_legacy')
        ));
      if (needsEnrich) {
        fpRow = upsertPhotoFingerprint({
          companionId,
          photoId: meta.photoId || existingFp.photo_id || null,
          sourceKind: desiredKind || 'generated_legacy',
          variant,
          filePath: existingFp.file_path || resolved,
          sha256: existingFp.sha256,
          dhash: existingFp.dhash,
          vhash: existingFp.vhash,
          colorSig: existingFp.color_sig,
          width: existingFp.width,
          height: existingFp.height,
          lowEntropy: Boolean(existingFp.low_entropy),
          subjectMode: meta.subjectMode || existingFp.subject_mode || 'self',
          activity: meta.activity || existingFp.activity || null,
          caption: meta.caption || existingFp.caption || null,
          outfitSummary: meta.outfitSummary || resolveOutfitSummary(companionId, meta.itemIdsJson) || existingFp.outfit_summary || null,
          classificationVersion: clsVer,
          createdAt: meta.createdAt || existingFp.created_at || Date.now(),
        }) || existingFp;
      }
      upsertPhotoFingerprintSource({
        companionId,
        filePath: resolved,
        variant,
        fingerprintId: fpRow.id,
        sha256: fpRow.sha256,
        sourceKind: desiredKind || fpRow.source_kind,
        fileMtimeMs: meta.fileMtimeMs ?? st?.mtimeMs ?? null,
        fileSize: meta.fileSize ?? st?.size ?? null,
        classificationVersion: clsVer,
      });
      if (meta.alsoIndexAspectCrop && !meta.skipCrop) {
        await indexAspectCropForBuffer(companionId, raw, resolved, fpRow.width, fpRow.height, {
          ...meta,
          fileMtimeMs: meta.fileMtimeMs ?? st?.mtimeMs ?? null,
          fileSize: meta.fileSize ?? st?.size ?? null,
          classificationVersion: clsVer,
        });
      }
      return { row: fpRow, reusedExisting: true };
    }

    const primary = await indexCompanionPhotoFile(companionId, resolved, {
      ...meta,
      fileMtimeMs: st?.mtimeMs ?? null,
      fileSize: st?.size ?? null,
      classificationVersion: clsVer,
    });
    return { row: primary, reusedExisting: false };
  } catch (e) {
    log('warn', `[PhotoIdentity] index with reuse failed companion=${companionId}: ${e.message}`);
    return { row: null, reusedExisting: false };
  }
}

function resolveOutfitSummary(companionId, itemIdsJson) {
  if (!itemIdsJson) return null;
  try {
    const ids = typeof itemIdsJson === 'string' ? JSON.parse(itemIdsJson) : itemIdsJson;
    if (!Array.isArray(ids) || !ids.length) return null;
    const names = [];
    for (const id of ids.slice(0, 6)) {
      const item = getWardrobeItem(companionId, id);
      if (!item?.name) continue;
      names.push([item.color, item.name].filter(Boolean).join(''));
    }
    return names.length ? names.join('、').slice(0, 120) : null;
  } catch {
    return null;
  }
}

function inferAlbumSubjectMode(row) {
  if (!row) return 'self';
  if (row.kind === 'scenery') return 'scenery';
  if (row.kind === 'date_photo') {
    const base = path.basename(String(row.file_path || ''));
    if (/^couple_/i.test(base)) return 'couple';
    if (/^(?:date|cyber)_/i.test(base)) return 'self';
    const text = `${row.activity || ''} ${row.prompt_summary || ''}`;
    if (/双人|同框|合影|合照|couple/i.test(text)) return 'couple';
  }
  return 'self';
}

function listDirFilesSafe(dir) {
  if (!dir || !existsSync(dir)) return [];
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function safeFileStat(filePath) {
  try {
    const st = statSync(filePath);
    return {
      mtimeMs: Number.isFinite(st.mtimeMs) ? Math.round(st.mtimeMs) : null,
      size: Number.isFinite(st.size) ? st.size : null,
    };
  } catch {
    return null;
  }
}

function fileMtimeMs(filePath) {
  return safeFileStat(filePath)?.mtimeMs ?? Date.now();
}

function aspectMatchesTarget(dims, aspect) {
  if (!dims?.width || !dims?.height) return true;
  const [tw, th] = ASPECT_TARGET_HALF[aspect] || ASPECT_TARGET_HALF['3:4'];
  const origAr = dims.width / dims.height;
  const targetAr = tw / th;
  return Math.abs(origAr - targetAr) / targetAr <= 0.03;
}

function resolveLocalAvatarPath(avatarUrl) {
  if (typeof avatarUrl !== 'string' || !avatarUrl.startsWith('/avatars/')) return null;
  const cleanRel = avatarUrl.split('?')[0].replace(/^\/+/, '');
  if (!cleanRel || cleanRel.includes('..')) return null;
  const candidates = [];
  if (cleanRel.startsWith('avatars/preset/') && process.env.AVATAR_PRESET_DIR) {
    const basePreset = path.basename(cleanRel);
    candidates.push({ root: path.resolve(process.env.AVATAR_PRESET_DIR), target: path.resolve(process.env.AVATAR_PRESET_DIR, basePreset) });
  }
  if (process.env.AVATAR_DIR) {
    const sub = cleanRel.replace(/^avatars\//, '');
    candidates.push({ root: path.resolve(process.env.AVATAR_DIR), target: path.resolve(process.env.AVATAR_DIR, sub) });
  }
  const publicAvatars = path.resolve(process.cwd(), 'public', 'avatars');
  candidates.push({ root: publicAvatars, target: path.resolve(process.cwd(), 'public', cleanRel) });
  for (const { root, target } of candidates) {
    if (target.startsWith(root + path.sep) && existsSync(target)) return target;
  }
  return null;
}

function parseGeneratedTimestamp(filePath) {
  const base = path.basename(String(filePath || ''));
  const m = base.match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-/);
  if (!m) return null;
  const ts = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
  return Number.isFinite(ts) ? ts : null;
}

function buildPhotoLogLookup(photoLogs) {
  const byFile = new Map();
  const dated = [];
  for (const row of Array.isArray(photoLogs) ? photoLogs : []) {
    if (row?.file) {
      const base = path.basename(String(row.file));
      if (!byFile.has(base)) byFile.set(base, row);
    }
    const ts = row?.created_at ? Date.parse(row.created_at) : NaN;
    if (Number.isFinite(ts)) dated.push({ row, ts });
  }
  return { byFile, dated };
}

function findPhotoLogForLegacyFile(filePath, mtimeMs, lookup) {
  const base = path.basename(String(filePath || ''));
  if (lookup.byFile.has(base)) return lookup.byFile.get(base);
  const targetTs = parseGeneratedTimestamp(filePath) ?? mtimeMs;
  if (!Number.isFinite(targetTs)) return null;
  let best = null;
  let bestDiff = 15_001;
  for (const entry of lookup.dated) {
    const diff = Math.abs(entry.ts - targetTs);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = entry.row;
    }
  }
  return best;
}

function classifyLegacyLogRow(logRow) {
  if (!logRow) return { sourceKind: 'generated_legacy', subjectMode: 'legacy_photo' };
  const shotMode = String(logRow.shot_mode || '').toUpperCase();
  const category = String(logRow.category || '').toLowerCase();
  if (NO_FACE_SHOT_MODES.has(shotMode) || NO_FACE_CATEGORIES.has(category)) {
    return { sourceKind: 'scenery', subjectMode: 'scenery' };
  }
  if (shotMode || category === 'selfie') {
    return { sourceKind: 'selfie', subjectMode: 'self' };
  }
  return { sourceKind: 'generated_legacy', subjectMode: 'legacy_photo' };
}

export async function syncCompanionPhotoFingerprints(companion, { maxNew = 80 } = {}) {
  if (!isPhotoIdentityRecognitionEnabled()) return 0;
  const companionId = companion?.id;
  if (!companionId) return 0;
  try {
    const logLookup = buildPhotoLogLookup(listPhotoLogs(companionId, { limit: 1000 }));

    // 0. 自动纠正旧版本（v1）写入的错误 generated_legacy 分类（零图像解码开销）
    const legacyUnclassified = listLegacyUnclassifiedFingerprints(companionId, CURRENT_CLASSIFICATION_VERSION);
    for (const row of legacyUnclassified) {
      const abs = row.file_path ? path.resolve(row.file_path) : null;
      const st = abs ? safeFileStat(abs) : null;
      const mtime = st?.mtimeMs ?? row.created_at;
      const cls = classifyLegacyLogRow(findPhotoLogForLegacyFile(abs || '', mtime, logLookup));
      updatePhotoFingerprintClassification(row.id, {
        sourceKind: cls.sourceKind,
        subjectMode: cls.subjectMode,
        classificationVersion: CURRENT_CLASSIFICATION_VERSION,
      });
      if (abs && st) {
        upsertPhotoFingerprintSource({
          companionId,
          filePath: abs,
          variant: row.variant || 'original',
          fingerprintId: row.id,
          sha256: row.sha256,
          sourceKind: cls.sourceKind,
          fileMtimeMs: st.mtimeMs,
          fileSize: st.size,
          classificationVersion: CURRENT_CLASSIFICATION_VERSION,
        });
      }
    }

    const sourceRows = listPhotoFingerprintSources(companionId);
    const existing = listPhotoFingerprintSyncMeta(companionId);
    const sourceByKey = new Map();
    const seenPhotoVar = new Set();
    const origDimsByPath = new Map();
    const origDimsByPhotoId = new Map();
    const wechatDonePaths = new Set();
    const wechatDonePhotoIds = new Set();

    for (const row of sourceRows) {
      if (!row.file_path) continue;
      const abs = path.resolve(row.file_path);
      sourceByKey.set(`${abs}::${row.variant}`, row);
      if (row.variant === 'original' && row.width > 0 && row.height > 0) {
        origDimsByPath.set(abs, { width: row.width, height: row.height });
      }
      if (row.variant === 'wechat_derivative') wechatDonePaths.add(abs);
    }

    for (const row of existing) {
      const absPath = row.file_path ? path.resolve(row.file_path) : null;
      if (row.photo_id) seenPhotoVar.add(`${row.photo_id}::${row.variant}`);
      if (row.variant === 'original' && row.width > 0 && row.height > 0) {
        const dims = { width: row.width, height: row.height };
        if (absPath && !origDimsByPath.has(absPath)) origDimsByPath.set(absPath, dims);
        if (row.photo_id) origDimsByPhotoId.set(row.photo_id, dims);
      }
      if (row.variant === 'wechat_derivative') {
        if (absPath) wechatDonePaths.add(absPath);
        if (row.photo_id) wechatDonePhotoIds.add(row.photo_id);
      }
    }

    let added = 0;
    let aliasLinked = 0;
    const maxAliases = Math.max(1000, maxNew * 10);
    const budgetReached = () => added >= maxNew || aliasLinked >= maxAliases;

    const indexIfMissing = async (filePath, meta) => {
      if (budgetReached() || !filePath || !existsSync(filePath)) return;
      const abs = path.resolve(filePath);
      const variant = meta.variant || 'original';
      const st = safeFileStat(abs);
      const srcEntry = sourceByKey.get(`${abs}::${variant}`);
      const srcFresh = Boolean(
        srcEntry
        && (srcEntry.classification_version || 1) >= CURRENT_CLASSIFICATION_VERSION
        && (srcEntry.file_mtime_ms == null || st == null || (srcEntry.file_mtime_ms === st.mtimeMs && srcEntry.file_size === st.size)),
      );
      const origDone = srcFresh || (meta.photoId ? seenPhotoVar.has(`${meta.photoId}::${variant}`) : false);
      const storedDims = (meta.photoId && origDimsByPhotoId.get(meta.photoId)) || origDimsByPath.get(abs) || null;
      const cropSrc = sourceByKey.get(`${abs}::north_crop`);
      const cropDone = !meta.alsoIndexAspectCrop
        || Boolean(cropSrc && (cropSrc.classification_version || 1) >= CURRENT_CLASSIFICATION_VERSION)
        || (meta.photoId ? seenPhotoVar.has(`${meta.photoId}::north_crop`) : false)
        || wechatDonePaths.has(abs)
        || (meta.photoId ? wechatDonePhotoIds.has(meta.photoId) : false)
        || (origDone && aspectMatchesTarget(storedDims, meta.aspect || '3:4'));
      if (origDone && cropDone) return;

      const res = await indexFileWithReuseCheck(companionId, abs, {
        ...meta,
        skipOriginal: origDone,
        skipCrop: cropDone,
        classificationVersion: CURRENT_CLASSIFICATION_VERSION,
      });
      if (res?.row) {
        sourceByKey.set(`${abs}::${variant}`, {
          file_path: abs,
          variant,
          classification_version: CURRENT_CLASSIFICATION_VERSION,
          file_mtime_ms: st?.mtimeMs ?? null,
          file_size: st?.size ?? null,
        });
        if (meta.photoId) seenPhotoVar.add(`${meta.photoId}::${variant}`);
        if (meta.alsoIndexAspectCrop) {
          sourceByKey.set(`${abs}::north_crop`, {
            file_path: abs,
            variant: 'north_crop',
            classification_version: CURRENT_CLASSIFICATION_VERSION,
            file_mtime_ms: st?.mtimeMs ?? null,
            file_size: st?.size ?? null,
          });
          if (meta.photoId) seenPhotoVar.add(`${meta.photoId}::north_crop`);
        }
        if (res.reusedExisting) aliasLinked++;
        else added++;
      }
    };

    // 1. Locked visual identity reference images
    const identity = getVisualIdentity(companionId);
    const compDir = path.join(VISUAL_IDENTITY_ROOT, String(companionId));
    for (const rel of identity?.referenceImages || []) {
      if (budgetReached()) break;
      const full = path.isAbsolute(rel) ? rel : path.join(compDir, rel);
      await indexIfMissing(full, {
        sourceKind: 'reference',
        subjectMode: 'reference',
        activity: '角色参考定妆照',
        createdAt: fileMtimeMs(full),
      });
    }

    // 2. Ready rows in companion_photo_album
    const albumRows = listAlbumCandidates({ companionId, includeSuperseded: true, limit: 150 })
      .filter(r => ['ready', 'degraded_ready'].includes(r.generation_status) && r.file_path);
    for (const row of albumRows) {
      if (budgetReached()) break;
      await indexIfMissing(row.file_path, {
        photoId: row.id,
        sourceKind: row.kind,
        variant: 'original',
        subjectMode: inferAlbumSubjectMode(row),
        activity: row.activity || null,
        caption: row.caption || null,
        outfitSummary: resolveOutfitSummary(companionId, row.item_ids_json),
        createdAt: row.ready_at || row.created_at,
        alsoIndexAspectCrop: ['selfie', 'scenery'].includes(row.kind),
        aspect: row.aspect || '3:4',
      });
    }

    // 3. Legacy directories (strictly skip wardrobe/item_* and dates/env_*)
    const scenePrefix = `scene_${companionId}_`;
    const sceneDirs = [...new Set([
      path.resolve(process.cwd(), 'public/avatars/scenes'),
      path.resolve(process.env.XIYU_DATA_DIR || path.join(process.cwd(), 'data'), 'companion_visuals', 'scenes'),
    ])];
    for (const sdir of sceneDirs) {
      for (const fname of listDirFilesSafe(sdir)) {
        if (budgetReached()) break;
        if (!fname.startsWith(scenePrefix) || !IMAGE_EXT_RE.test(fname)) continue;
        const full = path.join(sdir, fname);
        const mtime = fileMtimeMs(full);
        const cls = classifyLegacyLogRow(findPhotoLogForLegacyFile(full, mtime, logLookup));
        await indexIfMissing(full, {
          sourceKind: cls.sourceKind,
          subjectMode: cls.subjectMode,
          createdAt: mtime,
        });
      }
    }

    for (const fname of listDirFilesSafe(path.join(compDir, 'generated'))) {
      if (budgetReached()) break;
      if (!IMAGE_EXT_RE.test(fname)) continue;
      const full = path.join(compDir, 'generated', fname);
      const mtime = fileMtimeMs(full);
      const cls = classifyLegacyLogRow(findPhotoLogForLegacyFile(full, mtime, logLookup));
      await indexIfMissing(full, {
        sourceKind: cls.sourceKind,
        subjectMode: cls.subjectMode,
        createdAt: mtime,
      });
    }
    for (const fname of listDirFilesSafe(path.join(compDir, 'wardrobe'))) {
      if (budgetReached()) break;
      if (!/^(?:tryon_|outfit_).*\.(png|jpe?g|webp)$/i.test(fname)) continue;
      const full = path.join(compDir, 'wardrobe', fname);
      await indexIfMissing(full, {
        sourceKind: 'wardrobe_tryon',
        subjectMode: 'self',
        createdAt: fileMtimeMs(full),
      });
    }
    const dateDirs = [...new Set([
      path.resolve(compDir, 'dates'),
      path.resolve(process.env.XIYU_DATA_DIR || path.join(process.cwd(), 'data'), 'companion_visuals', String(companionId), 'dates'),
    ])];
    for (const ddir of dateDirs) {
      for (const fname of listDirFilesSafe(ddir)) {
        if (budgetReached()) break;
        if (!/^(?:couple_|cyber_|date_).*\.(png|jpe?g|webp)$/i.test(fname)) continue;
        const full = path.join(ddir, fname);
        await indexIfMissing(full, {
          sourceKind: 'date_photo',
          subjectMode: /^couple_/i.test(fname) ? 'couple' : 'self',
          createdAt: fileMtimeMs(full),
        });
      }
    }

    // 4. Local companion avatar_url under public/avatars/
    if (!budgetReached()) {
      const fullAvatar = resolveLocalAvatarPath(companion?.avatar_url);
      if (fullAvatar) {
        await indexIfMissing(fullAvatar, {
          sourceKind: 'avatar',
          subjectMode: 'reference',
          activity: '头像',
          createdAt: fileMtimeMs(fullAvatar),
        });
      }
    }

    return added;
  } catch (e) {
    log('warn', `[PhotoIdentity] sync failed companion=${companionId}: ${e.message}`);
    return 0;
  }
}

function metaWeight(row) {
  return (row.photo_id ? 4 : 0)
    + (row.activity ? 2 : 0)
    + (row.outfit_summary ? 2 : 0)
    + (row.caption ? 1 : 0)
    + (row.source_kind && row.source_kind !== 'generated_legacy' ? 1 : 0);
}

function pickHigherPriorityRow(a, b) {
  if (!a) return b;
  if (!b) return a;
  const wA = metaWeight(a);
  const wB = metaWeight(b);
  if (wA !== wB) return wA > wB ? a : b;
  return (a.created_at || 0) >= (b.created_at || 0) ? a : b;
}

function formatMatchResult(row, cmp) {
  return {
    matched: true,
    exact: cmp.exact,
    score: cmp.score,
    hamming: cmp.hamming,
    colorMad: cmp.colorMad,
    photoId: row.photo_id || null,
    sourceKind: row.source_kind,
    variant: row.variant,
    subjectMode: row.subject_mode || 'self',
    activity: row.activity || null,
    caption: row.caption || null,
    outfitSummary: row.outfit_summary || null,
  };
}

export async function matchCompanionPhotoFingerprint(companion, imageBuffer, { skipSync = false } = {}) {
  if (!isPhotoIdentityRecognitionEnabled()) return null;
  if (!companion?.id || !Buffer.isBuffer(imageBuffer) || imageBuffer.length < 16) return null;
  try {
    if (!skipSync) await syncCompanionPhotoFingerprints(companion);
    const inboundFp = await computeImageFingerprint(imageBuffer);
    if (!inboundFp) return null;

    // 1. 全库精确 SHA-256 查询，不受感知扫描条数上限影响
    const exactRows = findPhotoFingerprintsBySha256(companion.id, inboundFp.sha256);
    if (exactRows.length > 0) {
      let bestRow = exactRows[0];
      for (let i = 1; i < exactRows.length; i++) {
        bestRow = pickHigherPriorityRow(bestRow, exactRows[i]);
      }
      return formatMatchResult(bestRow, { exact: true, score: 0, hamming: 0, colorMad: 0 });
    }

    // 2. 感知指纹扫描（支持微信压缩/缩放/北裁切回传）
    const scanLimit = Math.max(600, Number(process.env.PHOTO_FINGERPRINT_SCAN_LIMIT) || 2500);
    const candidates = listPhotoFingerprints(companion.id, { limit: scanLimit });
    let best = null;
    for (const row of candidates) {
      const cmp = compareFingerprints(inboundFp, row);
      if (!cmp.matched) continue;
      if (!best || cmp.score < best.score) {
        best = { ...cmp, row };
      } else if (cmp.score === best.score && pickHigherPriorityRow(row, best.row) === row) {
        best = { ...cmp, row };
      }
    }
    if (!best) return null;
    return formatMatchResult(best.row, best);
  } catch (e) {
    log('warn', `[PhotoIdentity] fingerprint match failed companion=${companion?.id}: ${e.message}`);
    return null;
  }
}

export function hasPersonInVisionDescription(text) {
  return PERSON_SIGNAL_RE.test(String(text || ''));
}

export async function loadCompanionReferenceBuffer(companion) {
  const companionId = companion?.id;
  if (!companionId) return null;

  try {
    const refPath = selectReferenceImage(companionId);
    if (refPath && existsSync(refPath)) {
      const buffer = await readFile(refPath);
      if (buffer.length > 0) return { buffer, mimeType: mimeFromFilePath(refPath), source: 'reference' };
    }
  } catch { /* fall through */ }

  try {
    const r2Ref = getAppSetting(`visual_ref_r2_ref:${companionId}`);
    if (r2Ref) {
      const asset = await readAssetBuffer(r2Ref);
      if (asset?.buffer?.length > 0) {
        return { buffer: asset.buffer, mimeType: asset.contentType || 'image/png', source: 'reference_r2' };
      }
    }
  } catch { /* fall through */ }

  try {
    const recent = listAlbumCandidates({ companionId, includeSuperseded: true, limit: 30 })
      .find(r => ['ready', 'degraded_ready'].includes(r.generation_status)
        && (['selfie', 'wardrobe_tryon', 'today_ootd', 'delivery_unbox'].includes(r.kind)
          || (r.kind === 'date_photo' && !/^couple_/i.test(path.basename(String(r.file_path || '')))))
        && r.file_path && existsSync(r.file_path));
    if (recent) {
      const buffer = await readFile(recent.file_path);
      if (buffer.length > 0) return { buffer, mimeType: mimeFromFilePath(recent.file_path), source: 'album_fallback' };
    }
  } catch { /* fall through */ }

  try {
    const avatarPath = resolveLocalAvatarPath(companion?.avatar_url);
    if (avatarPath) {
      const buffer = await readFile(avatarPath);
      if (buffer.length > 0) return { buffer, mimeType: mimeFromFilePath(avatarPath), source: 'avatar_fallback' };
    }
  } catch { /* fail-open */ }

  return null;
}

const MULTI_IMAGE_VERIFY_PROMPT = [
  '你将看到两张图片：第 1 张是人物设定参考照（可能是单人照或多视角设定图），第 2 张是对方发来的待核验图片。',
  '请严格判断第 2 张图片中出现的人物是否是第 1 张图里的同一位本人（仅在五官、脸型、气质与发型高度一致时才判定为 true；网图、电商模特、路人、明星、完全不同的人或无明确人脸一律判定为 false）。',
  '只输出一个 JSON 对象，不要 markdown 代码块或额外解释：',
  '{"has_human_face":true/false,"same_person":true/false,"confidence":"high|medium|low","reason":"不超过25字的中文理由"}',
].join('\n');

const SIDE_BY_SIDE_VERIFY_PROMPT = [
  '这是一张左右拼接对比图：左半边是人物设定参考照（可能是多视角设定图），右半边是对方发来的待核验图片。',
  '请严格判断右半边图片中的人物是否与左半边参考照属于同一位本人（仅在五官、脸型、气质与发型高度一致时才判定为 true；网图、电商模特、路人、明星或无明确人脸一律判定为 false）。',
  '只输出一个 JSON 对象，不要 markdown 代码块或额外解释：',
  '{"has_human_face":true/false,"same_person":true/false,"confidence":"high|medium|low","reason":"不超过25字的中文理由"}',
].join('\n');

async function prepareCompareBuffer(buf, mimeType, { isReference = false } = {}) {
  try {
    const meta = await sharp(buf).metadata();
    const swapped = meta?.orientation >= 5 && meta?.orientation <= 8;
    const w = swapped ? (meta.height || 0) : (meta.width || 0);
    const h = swapped ? (meta.width || 0) : (meta.height || 0);
    const maxDim = isReference && w > h * 1.15 ? 1024 : 768;
    const out = await sharp(buf)
      .rotate()
      .resize({ width: maxDim, height: maxDim, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 82 })
      .toBuffer();
    return { buffer: out, mimeType: 'image/jpeg' };
  } catch {
    return { buffer: buf, mimeType: mimeType || 'image/jpeg' };
  }
}

async function buildSideBySideComposite(refBuf, inboundBuf) {
  const [left, right] = await Promise.all([
    sharp(refBuf).rotate().resize({ width: 768, height: 512, fit: 'inside', withoutEnlargement: true }).toBuffer({ resolveWithObject: true }),
    sharp(inboundBuf).rotate().resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true }).toBuffer({ resolveWithObject: true }),
  ]);
  const gap = 16;
  const width = left.info.width + gap + right.info.width;
  const height = Math.max(left.info.height, right.info.height);
  return await sharp({
    create: { width, height, channels: 3, background: { r: 255, g: 255, b: 255 } },
  })
    .composite([
      { input: left.data, left: 0, top: 0 },
      { input: right.data, left: left.info.width + gap, top: 0 },
    ])
    .jpeg({ quality: 84 })
    .toBuffer();
}

function parseVerifyJson(rawText) {
  const cleaned = String(rawText || '').trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (typeof parsed.has_human_face !== 'boolean' || typeof parsed.same_person !== 'boolean') return null;
    return parsed;
  } catch {
    return null;
  }
}

function isTimeoutError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return Boolean(err?.isTimeout) || /timeout|timed out|abort/.test(msg);
}

function evaluateVerifyDecision(parsed) {
  if (!parsed) return null;
  const conf = String(parsed.confidence || '').toLowerCase();
  const matched = parsed.has_human_face === true && parsed.same_person === true && conf === 'high';
  return {
    matched,
    method: 'vision_reference',
    subjectMode: 'self',
    confidence: conf || 'low',
    reason: String(parsed.reason || '').slice(0, 120),
  };
}

export async function verifyCompanionIdentityWithVision({
  companion,
  imageBuffer,
  mimeType = 'image/jpeg',
  recognize = recognizeImage,
  refLoader = loadCompanionReferenceBuffer,
} = {}) {
  if (!isPhotoIdentityRecognitionEnabled()) return null;
  if (!companion?.id || !Buffer.isBuffer(imageBuffer) || imageBuffer.length < 16) return null;
  const ref = await refLoader(companion);
  if (!ref?.buffer?.length) return null;

  const refPrep = await prepareCompareBuffer(ref.buffer, ref.mimeType, { isReference: true });
  const inbPrep = await prepareCompareBuffer(imageBuffer, mimeType, { isReference: false });

  try {
    const raw = await recognize(refPrep.buffer, refPrep.mimeType, {
      extraImages: [{ buffer: inbPrep.buffer, mimeType: inbPrep.mimeType }],
      prompt: MULTI_IMAGE_VERIFY_PROMPT,
      temperature: 0,
      maxTokens: 260,
      timeoutMs: 25_000,
      throwOnError: true,
    });
    const parsed = parseVerifyJson(raw);
    if (parsed) return evaluateVerifyDecision(parsed);
  } catch (err) {
    if (isTimeoutError(err)) {
      log('warn', `[PhotoIdentity] Layer 2 timeout companion=${companion.id}: ${err.message}`);
      return null;
    }
    log('info', `[PhotoIdentity] multi-image verify failed (${err.message}), trying side-by-side fallback`);
  }

  try {
    const composite = await buildSideBySideComposite(refPrep.buffer, inbPrep.buffer);
    const rawFallback = await recognize(composite, 'image/jpeg', {
      prompt: SIDE_BY_SIDE_VERIFY_PROMPT,
      temperature: 0,
      maxTokens: 260,
      timeoutMs: 25_000,
      throwOnError: true,
    });
    const parsedFallback = parseVerifyJson(rawFallback);
    return parsedFallback ? evaluateVerifyDecision(parsedFallback) : null;
  } catch (err) {
    log('warn', `[PhotoIdentity] side-by-side fallback failed companion=${companion.id}: ${err.message}`);
    return null;
  }
}

function buildSelfAwareVisionPrompt(fpMatch) {
  if (fpMatch?.subjectMode === 'legacy_photo') {
    return '这张图出自她自己的历史图库，可能是她自己的自拍或穿搭照，也可能是她随手拍的无人物风景、食物或桌面照片。请如实、简洁地用中文转述画面（不超过 180 字）：如果画面里有人物，请以“她本人”而不是陌生女孩的视角描述她的穿搭、表情与场景；如果画面里无人（纯风景、天空、食物或物品），请明确写出“无人”并如实描述画面内容，绝不编造人物。';
  }
  if (fpMatch?.subjectMode === 'scenery') {
    return '这张图是她自己之前拍过发给对方的照片。请用中文简洁转述画面里的风景、物件、光线与氛围（不超过 180 字），直接用 2-3 句自然描述，不要分点。';
  }
  if (fpMatch?.subjectMode === 'couple') {
    return '这张图是她和他之前一起拍的双人合影。请用中文简洁转述画面里两人的互动姿势、衣着、表情与背景氛围（不超过 180 字），直接用 2-3 句自然描述，不要分点。';
  }
  return '这张图里的人就是她本人（她自己拍的照片或参考照）。请以“她本人”而不是陌生女孩的视角，用中文简洁转述她在这张照片里的穿搭、表情、姿势、场景与光线氛围（不超过 180 字），直接用 2-3 句自然描述，不要分点。';
}

function sanitizeTagText(value) {
  return String(value || '')
    .replace(/\[/g, '「')
    .replace(/\]/g, '」')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatKnownMetaBits(identity) {
  const bits = [];
  if (identity?.activity) bits.push(`拍摄背景：${sanitizeTagText(identity.activity)}`);
  if (identity?.outfitSummary) bits.push(`穿搭：${sanitizeTagText(identity.outfitSummary)}`);
  return bits.length ? `，${bits.join('；')}` : '';
}

function formatCompanionUserTag(identity) {
  const desc = sanitizeTagText(identity.visionDescription || identity.activity || '');
  const metaBits = formatKnownMetaBits(identity);
  if (identity.subjectMode === 'scenery') {
    return `[他发回了一张你之前拍过的照片（确认出自你的相册${metaBits}）${desc ? `，画面内容：${desc}` : ''}]`;
  }
  if (identity.subjectMode === 'couple') {
    return `[他发了一张你和他的合照（系统核验确认为你们之前的合影${metaBits}）${desc ? `，画面内容：${desc}` : ''}]`;
  }
  if (identity.subjectMode === 'reference') {
    return `[他发了一张你本人的参考照/头像（系统核验确认为你本人）${desc ? `，画面内容：${desc}` : ''}]`;
  }
  if (identity.method === 'vision_reference') {
    return `[他发了一张你的照片（系统经本人参考照比对确认为你本人；若下文识别文本写成第三方外貌描述，实为不同角度/光线下的你自己）${desc ? `，画面内容：${desc}` : ''}]`;
  }
  return `[他发了一张你的照片（系统核验确认为你本人之前拍的照片${metaBits}）${desc ? `，画面内容：${desc}` : ''}]`;
}

export async function recognizeInboundImageForCompanion({
  companion,
  imageBuffer,
  mimeType = 'image/jpeg',
  recognize = recognizeImage,
  deps = {},
} = {}) {
  const safeRecognize = async (buf, mime, opts) => {
    try {
      const out = await recognize(buf, mime, opts);
      return out && out !== '[图片识别失败]' ? sanitizeTagText(out) : '';
    } catch {
      return '';
    }
  };

  if (!isPhotoIdentityRecognitionEnabled() || !companion?.id) {
    const visionDesc = await safeRecognize(imageBuffer, mimeType);
    return {
      userTag: visionDesc ? `[他发了一张图片，内容：${visionDesc}]` : '[他发了一张图片]',
      visionDescription: visionDesc,
      identity: { isCompanionPhoto: false, matched: false, visionDescription: visionDesc || null },
    };
  }

  const fpMatch = await (deps.matchFingerprint || matchCompanionPhotoFingerprint)(companion, imageBuffer);
  if (fpMatch) {
    const visionDesc = await safeRecognize(imageBuffer, mimeType, {
      prompt: buildSelfAwareVisionPrompt(fpMatch),
    });
    let effectiveMode = fpMatch.subjectMode || 'self';
    if (effectiveMode === 'legacy_photo') {
      const hasPerson = Boolean(visionDesc)
        && hasPersonInVisionDescription(visionDesc)
        && !NO_PERSON_SIGNAL_RE.test(visionDesc);
      effectiveMode = hasPerson ? 'self' : 'scenery';
    }
    const identity = {
      isCompanionPhoto: true,
      matched: true,
      method: fpMatch.exact ? 'fingerprint_exact' : 'fingerprint_perceptual',
      photoId: fpMatch.photoId || null,
      sourceKind: fpMatch.sourceKind,
      subjectMode: effectiveMode,
      activity: fpMatch.activity || null,
      caption: fpMatch.caption || null,
      outfitSummary: fpMatch.outfitSummary || null,
      visionDescription: visionDesc || null,
    };
    return {
      userTag: formatCompanionUserTag(identity),
      visionDescription: visionDesc,
      identity,
    };
  }

  const visionDesc = await safeRecognize(imageBuffer, mimeType);
  if (visionDesc && hasPersonInVisionDescription(visionDesc)) {
    const verifyFn = deps.verifyWithVision || verifyCompanionIdentityWithVision;
    const verifyRes = await verifyFn({
      companion,
      imageBuffer,
      mimeType,
      recognize,
      ...(deps.refLoader ? { refLoader: deps.refLoader } : {}),
    });
    if (verifyRes?.matched) {
      const identity = {
        isCompanionPhoto: true,
        matched: true,
        method: verifyRes.method || 'vision_reference',
        photoId: null,
        sourceKind: 'reference_match',
        subjectMode: verifyRes.subjectMode || 'self',
        activity: null,
        caption: null,
        outfitSummary: null,
        visionDescription: visionDesc,
        reason: verifyRes.reason || '',
      };
      return {
        userTag: formatCompanionUserTag(identity),
        visionDescription: visionDesc,
        identity,
      };
    }
  }

  return {
    userTag: visionDesc ? `[他发了一张图片，内容：${visionDesc}]` : '[他发了一张图片]',
    visionDescription: visionDesc,
    identity: { isCompanionPhoto: false, matched: false, visionDescription: visionDesc || null },
  };
}

export function stripCompanionPhotoTags(text) {
  return String(text || '')
    .replace(/\[他发(?:回了一张|了一张你的照片|了一张你本人的|了一张你和他的合照)[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripInboundImageTags(text) {
  return String(text || '')
    .replace(/\[他发(?:了一张图片|回了一张[^\]\n]*|了一张你的照片[^\]\n]*|了一张你本人的[^\]\n]*|了一张你和他的合照[^\]\n]*)[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const CN_DIGIT = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const NUM_TOKEN_PATTERN = '(?:\\d+|[一二两三四五六七八九]?十[一二三四五六七八九]?|[零一二两三四五六七八九])';
const TARGET_REF_GLOBAL_RE = new RegExp(
  `(?:倒数第\\s*(${NUM_TOKEN_PATTERN})\\s*张|第\\s*(${NUM_TOKEN_PATTERN})\\s*张|图\\s*(${NUM_TOKEN_PATTERN})|(最后一张|最新那张|最新一张)|(前面那张|前一张|上一张))`,
  'g',
);
const BEFORE_EXCLUDE_RE = /(?:不要保存|不用保存|别保存|别发|不用存|别用|不要用?|不用|不是|别选|别存|除了|排除|跳过|去掉|不算)\s*$/;
const AFTER_EXCLUDE_RE = /^\s*(?:都)?(?:别保存|不要保存|不用保存|别存|不用存|别选|不用|不要|别用|不算|不对|不行|不要了|不是我的|不是本人|不是我|是你的|是你(?:自己|本人)?的|跳过|忽略|不是(?:$|[，,。！？!?；;\s]))/;

function parseOrdinalIndex(raw) {
  const s = String(raw || '').trim();
  if (!s) return NaN;
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.includes('十')) {
    const [tensPart, onesPart] = s.split('十');
    if (s.split('十').length !== 2) return NaN;
    const tens = tensPart === '' ? 1 : CN_DIGIT[tensPart];
    const ones = onesPart === '' ? 0 : CN_DIGIT[onesPart];
    if (tens == null || ones == null) return NaN;
    return tens * 10 + ones;
  }
  return CN_DIGIT[s] ?? NaN;
}

/**
 * 合并连发/二次合并队列中的入站图片（满足结合律的偏移合并）：
 * 先各自保留或初始化批次内 1-based originalIndex 与总数，再整体按 baseTotal 顺移，
 * 彻底避免前置截断后重新按剩余数组长度编号导致后续指代错位。
 */
export function mergeInboundImageBursts(
  existingImages = [],
  incomingImages = [],
  { maxKeep = 4, previousTotal = null, incomingTotal = null } = {},
) {
  const existing = Array.isArray(existingImages) ? existingImages : [];
  const incoming = Array.isArray(incomingImages) ? incomingImages : [];
  const normalizedExisting = existing.map((img, i) => ({
    ...img,
    originalIndex: (Number.isInteger(img?.originalIndex) && img.originalIndex >= 1) ? img.originalIndex : (i + 1),
  }));
  const baseTotal = Math.max(
    Number(previousTotal) || 0,
    ...normalizedExisting.map(img => img.originalIndex),
    normalizedExisting.length,
  );
  const normalizedIncoming = incoming.map((img, i) => ({
    ...img,
    originalIndex: (Number.isInteger(img?.originalIndex) && img.originalIndex >= 1) ? img.originalIndex : (i + 1),
  }));
  const batchIncomingTotal = incoming.length === 0
    ? Math.max(Number(incomingTotal) || 0, 0)
    : Math.max(
        Number(incomingTotal) || 0,
        ...normalizedIncoming.map(img => img.originalIndex),
        normalizedIncoming.length,
      );
  const shiftedIncoming = normalizedIncoming.map(img => ({
    ...img,
    originalIndex: baseTotal + img.originalIndex,
  }));
  const combined = [...normalizedExisting, ...shiftedIncoming];
  const totalCount = baseTotal + batchIncomingTotal;
  const kept = maxKeep > 0 ? combined.slice(-maxKeep) : combined;
  return {
    inboundImages: kept,
    totalCount,
    truncatedCount: Math.max(0, totalCount - kept.length),
  };
}

function isDownloadFailedImage(img) {
  return Boolean(!img || img.downloadFailed || img?.identity?.downloadFailed || !img.buffer);
}

/**
 * 保留入站图片稳定原始序号进行子句级指代消歧与目标解析。
 * 涉及状态变更/落盘时，仅 status === 'selected' 允许消费目标图片。
 */
export function resolveTargetInboundImage(inboundImages, plainUserText = '', { totalCount = null } = {}) {
  if (!Array.isArray(inboundImages) || !inboundImages.length) {
    return {
      status: 'empty',
      target: null,
      index: -1,
      requestedIndex: null,
      blockedByCompanionPhoto: false,
      companionIdentity: null,
    };
  }
  const entries = inboundImages.map((img, i) => ({
    origIdx: (Number.isInteger(img?.originalIndex) && img.originalIndex >= 1) ? img.originalIndex : (i + 1),
    img,
  }));
  const byIndex = new Map(entries.map(e => [e.origIdx, e.img]));
  const effectiveTotal = Math.max(Number(totalCount) || 0, ...entries.map(e => e.origIdx), inboundImages.length);
  const latestEntry = entries[entries.length - 1];

  const positiveSet = new Set();
  const excludedSet = new Set();
  for (const rawClause of String(plainUserText || '').split(/[，,。！？!?；;\n]+/)) {
    const clause = rawClause.trim();
    if (!clause) continue;
    for (const m of clause.matchAll(TARGET_REF_GLOBAL_RE)) {
      let idx = NaN;
      if (m[1]) {
        const rev = parseOrdinalIndex(m[1]);
        idx = (Number.isInteger(rev) && rev >= 1) ? (effectiveTotal - rev + 1) : 0;
      } else if (m[2] || m[3]) {
        idx = parseOrdinalIndex(m[2] || m[3]);
      } else if (m[4]) {
        idx = effectiveTotal;
      } else if (m[5]) {
        idx = effectiveTotal >= 2 ? (effectiveTotal - 1) : 0;
      }
      if (!Number.isInteger(idx)) continue;

      const before = clause.slice(0, m.index);
      const after = clause.slice(m.index + m[0].length);
      if (BEFORE_EXCLUDE_RE.test(before) || AFTER_EXCLUDE_RE.test(after)) {
        excludedSet.add(idx);
      } else {
        positiveSet.add(idx);
      }
    }
  }

  for (const idx of positiveSet) {
    if (excludedSet.has(idx)) {
      return {
        status: 'ambiguous',
        target: null,
        index: -1,
        requestedIndex: null,
        blockedByCompanionPhoto: false,
        companionIdentity: null,
      };
    }
  }

  if (positiveSet.size > 1) {
    return {
      status: 'ambiguous',
      target: null,
      index: -1,
      requestedIndex: null,
      blockedByCompanionPhoto: false,
      companionIdentity: null,
    };
  }

  if (positiveSet.size === 1) {
    const requestedIndex = [...positiveSet][0];
    if (requestedIndex < 1 || requestedIndex > effectiveTotal) {
      return {
        status: 'out_of_range',
        target: null,
        index: -1,
        requestedIndex,
        blockedByCompanionPhoto: false,
        companionIdentity: null,
      };
    }
    if (!byIndex.has(requestedIndex)) {
      return {
        status: 'truncated',
        target: null,
        index: -1,
        requestedIndex,
        blockedByCompanionPhoto: false,
        companionIdentity: null,
      };
    }
    const chosen = byIndex.get(requestedIndex);
    if (chosen?.identity?.isCompanionPhoto) {
      return {
        status: 'blocked_companion',
        target: null,
        index: requestedIndex,
        requestedIndex,
        blockedByCompanionPhoto: true,
        companionIdentity: chosen.identity,
      };
    }
    if (isDownloadFailedImage(chosen)) {
      return {
        status: 'download_failed',
        target: null,
        index: requestedIndex,
        requestedIndex,
        blockedByCompanionPhoto: false,
        companionIdentity: null,
      };
    }
    return {
      status: 'selected',
      target: chosen || null,
      index: requestedIndex,
      requestedIndex,
      blockedByCompanionPhoto: false,
      companionIdentity: null,
    };
  }

  if (excludedSet.size > 0) {
    const validExcluded = [...excludedSet].filter(k => k >= 1 && k <= effectiveTotal);
    const totalNonExcluded = effectiveTotal - validExcluded.length;
    const remaining = entries.filter(e => !excludedSet.has(e.origIdx));
    if (totalNonExcluded !== 1 || remaining.length !== 1) {
      return {
        status: 'ambiguous',
        target: null,
        index: -1,
        requestedIndex: null,
        blockedByCompanionPhoto: false,
        companionIdentity: null,
      };
    }
    const only = remaining[0];
    if (only.img?.identity?.isCompanionPhoto) {
      return {
        status: 'blocked_companion',
        target: null,
        index: only.origIdx,
        requestedIndex: null,
        blockedByCompanionPhoto: true,
        companionIdentity: only.img.identity,
      };
    }
    if (isDownloadFailedImage(only.img)) {
      return {
        status: 'download_failed',
        target: null,
        index: only.origIdx,
        requestedIndex: null,
        blockedByCompanionPhoto: false,
        companionIdentity: null,
      };
    }
    return {
      status: 'selected',
      target: only.img || null,
      index: only.origIdx,
      requestedIndex: null,
      blockedByCompanionPhoto: false,
      companionIdentity: null,
    };
  }

  if (latestEntry.img?.identity?.isCompanionPhoto) {
    return {
      status: 'blocked_companion',
      target: null,
      index: latestEntry.origIdx,
      requestedIndex: null,
      blockedByCompanionPhoto: true,
      companionIdentity: latestEntry.img.identity,
    };
  }
  if (isDownloadFailedImage(latestEntry.img)) {
    return {
      status: 'download_failed',
      target: null,
      index: latestEntry.origIdx,
      requestedIndex: null,
      blockedByCompanionPhoto: false,
      companionIdentity: null,
    };
  }
  return {
    status: 'selected',
    target: latestEntry.img || null,
    index: latestEntry.origIdx,
    requestedIndex: null,
    blockedByCompanionPhoto: false,
    companionIdentity: null,
  };
}

function describeSubjectMode(mode) {
  if (mode === 'scenery') return '你之前拍过发给他的风景/日常照片';
  if (mode === 'couple') return '你和他的双人合照';
  if (mode === 'reference') return '你本人的照片/头像';
  return '你本人（你自己的自拍或穿搭照）';
}

export function extractInboundPhotoIdentity(inboundImages, { totalCount = null } = {}) {
  if (!Array.isArray(inboundImages) || !inboundImages.length) return null;
  const companionIndices = [];
  const externalIndices = [];
  const items = [];
  const companionItems = [];
  for (let i = 0; i < inboundImages.length; i++) {
    const img = inboundImages[i];
    const origIdx = (Number.isInteger(img?.originalIndex) && img.originalIndex >= 1) ? img.originalIndex : (i + 1);
    const id = img?.identity;
    if (id?.isCompanionPhoto) {
      const entry = {
        index: origIdx,
        isCompanionPhoto: true,
        method: id.method || 'fingerprint_perceptual',
        sourceKind: id.sourceKind || 'selfie',
        subjectMode: id.subjectMode || 'self',
        ...(id.photoId ? { photoId: id.photoId } : {}),
        ...(id.activity ? { activity: id.activity } : {}),
        ...(id.outfitSummary ? { outfitSummary: id.outfitSummary } : {}),
        ...(id.caption ? { caption: id.caption } : {}),
      };
      companionIndices.push(origIdx);
      items.push(entry);
      companionItems.push(entry);
    } else {
      externalIndices.push(origIdx);
      items.push({
        index: origIdx,
        isCompanionPhoto: false,
        ...(isDownloadFailedImage(img) ? { downloadFailed: true } : {}),
      });
    }
  }
  if (!companionItems.length) return null;
  const uniqueModes = [...new Set(companionItems.map(it => it.subjectMode))];
  const heterogeneous = uniqueModes.length > 1;
  const single = companionItems.length === 1 ? companionItems[0] : null;
  const totalImages = Math.max(Number(totalCount) || 0, ...items.map(it => it.index), inboundImages.length);
  return {
    isCompanionPhoto: true,
    method: single ? single.method : companionItems[0].method,
    sourceKind: heterogeneous ? 'mixed' : companionItems[0].sourceKind,
    subjectMode: heterogeneous ? 'mixed' : companionItems[0].subjectMode,
    totalImages,
    companionCount: companionIndices.length,
    externalCount: externalIndices.length,
    companionIndices,
    externalIndices,
    mixed: externalIndices.length > 0 || totalImages > companionIndices.length,
    heterogeneous,
    items,
    companionItems,
    ...(single?.photoId ? { photoId: single.photoId } : {}),
    ...(single?.activity ? { activity: single.activity } : {}),
    ...(single?.outfitSummary ? { outfitSummary: single.outfitSummary } : {}),
    ...(single?.caption ? { caption: single.caption } : {}),
  };
}

export function buildInboundPhotoIdentityHint(identity) {
  if (!identity?.isCompanionPhoto) return '';
  const items = Array.isArray(identity.items) ? identity.items : null;
  const lines = [];

  if (!items || items.length <= 1) {
    const modeDesc = describeSubjectMode(identity.subjectMode);
    const lead = identity.subjectMode === 'scenery'
      ? `【系统已核实：对方发来的这张图片是${modeDesc}】`
      : identity.subjectMode === 'couple'
        ? `【系统已核实：对方发来的这张图片是${modeDesc}】`
        : identity.subjectMode === 'reference'
          ? `【系统已核实：对方发来的这张图片就是${modeDesc}】`
          : `【系统已核实：对方发来的这张图片就是${modeDesc}】`;
    lines.push(lead);
    const meta = [];
    if (identity.activity) meta.push(`拍摄场景：${identity.activity}`);
    if (identity.outfitSummary) meta.push(`当时穿搭：${identity.outfitSummary}`);
    if (identity.caption) meta.push(`原配文参考：${identity.caption}`);
    if (meta.length) lines.push(`照片背景档案：${meta.join('；')}。`);
  } else {
    lines.push(
      `【系统已核实：本轮对方一共发来 ${identity.totalImages} 张图片，其中第 ${identity.companionIndices.join('、')} 张属于你，请严格按图片序号分别识别】`,
    );
    lines.push('逐张身份明细：');
    for (const it of items) {
      if (it.isCompanionPhoto) {
        const metaParts = [];
        if (it.activity) metaParts.push(`拍摄场景：${it.activity}`);
        if (it.outfitSummary) metaParts.push(`当时穿搭：${it.outfitSummary}`);
        if (it.caption) metaParts.push(`原配文参考：${it.caption}`);
        lines.push(`- 第 ${it.index} 张：${describeSubjectMode(it.subjectMode)}${metaParts.length ? `（${metaParts.join('；')}）` : ''}`);
      } else if (it.downloadFailed) {
        lines.push(`- 第 ${it.index} 张：图片下载失败（未能看到画面，绝对不要把第 ${it.index} 张认作你自己）`);
      } else {
        lines.push(`- 第 ${it.index} 张：普通外部图片（不属于你，绝对不要把第 ${it.index} 张里的人或风景认作你自己）`);
      }
    }
  }

  lines.push(
    '回复要求：',
    '- 第一反应自然认出属于你的照片（或你之前拍的照片/你们的合照），顺着对方发来这张照片的语气接话（如想起当时在干嘛、吐槽角度或配文、小骄傲/小害羞等）。',
    '- 严禁把确认属于你的照片里的人当成陌生女孩或第三人（绝不能问“这是谁”“哪个小姐姐”“你新拍的女生吗”）。',
    '- 严禁提及“系统核验”“参考照”“指纹”“视觉比对”等任何技术字眼。',
  );
  return lines.join('\n');
}
