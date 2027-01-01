#!/usr/bin/env node
/**
 * 从 Cloudflare R2 公开目录 JSON 一键导入全量 PoseWear 资产（服装 + 姿势 + 3D 表情）到本地 SQLite（零生图费、零重复上传）。
 *
 * 默认导入 PoseWear 全量三大目录：
 *   - catalog/posewear_costumes.json    -> custom_outfit_presets
 *   - catalog/posewear_poses.json       -> custom_pose_library
 *   - catalog/posewear_expressions.json -> custom_expression_library
 *
 * 旧版单品词库（fashionstylist, polyvore）已从默认列表移除，如需恢复旧单品可通过 --source fashionstylist,polyvore 或 --source all 显式指定。
 *
 * 用法：
 *   node scripts/import_r2_wardrobe_catalog.mjs
 *   node scripts/import_r2_wardrobe_catalog.mjs --dry-run
 *   node scripts/import_r2_wardrobe_catalog.mjs --source posewear_costumes,posewear_poses
 *   node scripts/import_r2_wardrobe_catalog.mjs --source all
 *   node scripts/import_r2_wardrobe_catalog.mjs --base-url https://assets.charlexys.com --timeout-ms 15000
 */
import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { getDb, inferWardrobeTaxonomy } from '../src/db.mjs';
import { getR2Config, isR2Configured, r2GetObject } from '../src/storage.mjs';
import { normalizeWardrobeSlot } from '../src/wardrobe.mjs';

export const CATALOG_DESCRIPTORS = Object.freeze({
  posewear_costumes: {
    name: 'posewear_costumes',
    kind: 'preset',
    label: 'PoseWear 全量服装穿搭',
    key: 'catalog/posewear_costumes.json',
  },
  posewear_poses: {
    name: 'posewear_poses',
    kind: 'pose',
    label: 'PoseWear 全量姿势参考',
    key: 'catalog/posewear_poses.json',
  },
  posewear_expressions: {
    name: 'posewear_expressions',
    kind: 'expression',
    label: 'PoseWear 3D 素模表情',
    key: 'catalog/posewear_expressions.json',
  },
  fashionstylist: {
    name: 'fashionstylist',
    kind: 'preset',
    label: 'FashionStylist 单品（旧版可选）',
    key: 'catalog/fashionstylist_presets.json',
  },
  polyvore: {
    name: 'polyvore',
    kind: 'preset',
    label: 'Polyvore 春夏单品（旧版可选）',
    key: 'catalog/polyvore_spring_summer_presets.json',
  },
});

const SOURCE_ALIASES = Object.freeze({
  posewear: 'posewear_costumes',
});

const DEFAULT_SOURCES = ['posewear_costumes', 'posewear_poses', 'posewear_expressions'];
const ALL_SOURCES = ['posewear_costumes', 'posewear_poses', 'posewear_expressions', 'fashionstylist', 'polyvore'];

const SLOT_CATEGORY_LABELS = Object.freeze({
  full_outfit: '整套穿搭',
  outerwear: '外套',
  top: '上衣',
  bottom: '下装',
  dress: '连衣裙',
  shoes: '鞋袜',
  bag: '包包',
  accessory: '配饰',
});

export function parseArgs(argv = []) {
  const opts = {
    sources: [...DEFAULT_SOURCES],
    includePosewear: false,
    baseUrl: '',
    dryRun: false,
    timeoutMs: 25_000,
    grantCompanionId: null,
    grantOnly: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '').trim();
    if (!arg) continue;
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--include-posewear') {
      opts.includePosewear = true;
    } else if (arg === '--grant-only') {
      opts.grantOnly = true;
    } else if (arg.startsWith('--grant-companion=')) {
      const cid = Number(arg.slice('--grant-companion='.length));
      if (!Number.isInteger(cid) || cid <= 0) {
        throw new Error('无效的 --grant-companion 参数：需为正整数');
      }
      opts.grantCompanionId = cid;
    } else if (arg === '--grant-companion' && argv[i + 1]) {
      const cid = Number(argv[++i]);
      if (!Number.isInteger(cid) || cid <= 0) {
        throw new Error('无效的 --grant-companion 参数：需为正整数');
      }
      opts.grantCompanionId = cid;
    } else if (arg === '--source' && argv[i + 1]) {
      const raw = String(argv[++i]).trim().toLowerCase();
      if (raw === 'all') {
        opts.sources = [...ALL_SOURCES];
      } else {
        const list = raw
          .split(',')
          .map(s => SOURCE_ALIASES[s.trim()] || s.trim())
          .filter(Boolean);
        if (!list.length) {
          throw new Error('无效的 --source 参数：不能为空');
        }
        for (const s of list) {
          if (!CATALOG_DESCRIPTORS[s]) {
            throw new Error(`未知目录源 "${s}"，可选值：${ALL_SOURCES.join(', ')}, all`);
          }
        }
        opts.sources = [...new Set(list)];
      }
    } else if (arg === '--base-url' && argv[i + 1]) {
      opts.baseUrl = String(argv[++i]).trim().replace(/\/+$/, '');
    } else if (arg === '--timeout-ms' && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (!Number.isFinite(parsed) || parsed < 500) {
        throw new Error('无效的 --timeout-ms 参数：需为 >= 500 的数字');
      }
      opts.timeoutMs = Math.floor(parsed);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  if (opts.grantOnly && !opts.grantCompanionId) {
    throw new Error('--grant-only 需配合 --grant-companion <id> 使用');
  }
  if (opts.includePosewear && !opts.sources.includes('posewear_costumes')) {
    opts.sources.push('posewear_costumes');
  }
  return opts;
}

function parseCatalogPayload(payload, catalogKey) {
  const list = Array.isArray(payload)
    ? payload
    : (payload && Array.isArray(payload.items) ? payload.items : null);
  if (!list) {
    throw new Error(`目录 ${catalogKey} JSON 格式异常：期望数组或包含 items 数组`);
  }
  return list;
}

async function retryWithBackoff(fn, { attempts = 3, baseDelayMs = 600 } = {}) {
  let lastErr = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts) {
        await new Promise(resolve => setTimeout(resolve, baseDelayMs * i));
      }
    }
  }
  throw lastErr;
}

export async function fetchCatalogJson(catalogKey, { baseUrl = '', timeoutMs = 25_000 } = {}) {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  const cleanKey = String(catalogKey || '').replace(/^\/+/, '');
  let httpError = null;

  if (cleanBase) {
    const url = `${cleanBase}/${cleanKey}`;
    try {
      const items = await retryWithBackoff(async () => {
        const resp = await fetch(url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        const data = await resp.json();
        return parseCatalogPayload(data, cleanKey);
      });
      return {
        items,
        transport: 'http',
      };
    } catch (err) {
      httpError = err;
    }
  }

  if (isR2Configured()) {
    try {
      const items = await retryWithBackoff(async () => {
        const { buffer } = await r2GetObject(cleanKey);
        const data = JSON.parse(buffer.toString('utf8'));
        return parseCatalogPayload(data, cleanKey);
      });
      return {
        items,
        transport: 'r2_s3',
      };
    } catch (r2Err) {
      if (httpError) {
        throw new Error(`拉取 ${cleanKey} 失败（HTTP: ${httpError.message}；R2 S3: ${r2Err.message}）`, { cause: r2Err });
      }
      throw new Error(`通过 R2 S3 拉取 ${cleanKey} 失败：${r2Err.message}`, { cause: r2Err });
    }
  }

  if (httpError) {
    throw new Error(`拉取 ${cleanKey} 失败：${httpError.message}（且未配置 R2 S3 凭据用于兜底）`);
  }
  throw new Error(`无法拉取 ${cleanKey}：请配置 R2_PUBLIC_URL（或传 --base-url），或配置 R2 S3 凭据`);
}

function normalizeStyleTags(rawTags) {
  if (Array.isArray(rawTags)) {
    const cleaned = rawTags.map(t => String(t || '').trim()).filter(Boolean).slice(0, 6);
    return JSON.stringify(cleaned);
  }
  if (typeof rawTags === 'string') {
    const trimmed = rawTags.trim();
    if (!trimmed) return '[]';
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const cleaned = parsed.map(t => String(t || '').trim()).filter(Boolean).slice(0, 6);
        return JSON.stringify(cleaned);
      }
    } catch {
      return '[]';
    }
  }
  return '[]';
}

function resolveCatalogPublicUrl(raw, imageRef, baseUrl = '') {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  const explicitPublicUrl = String(raw.public_url ?? raw.publicUrl ?? '').trim();
  let publicUrl = explicitPublicUrl || null;
  if (!publicUrl && cleanBase && /^r2:\/*/i.test(imageRef)) {
    const key = imageRef.replace(/^r2:\/*/i, '').replace(/^\/+/, '');
    if (key) publicUrl = `${cleanBase}/${key}`;
  }
  return publicUrl;
}

export function normalizeCatalogPresetRow(raw, { sourceName = '', baseUrl = '' } = {}) {
  if (!raw || typeof raw !== 'object') return null;

  const id = String(raw.id || '').trim();
  const name = String(raw.name || '').trim().slice(0, 48);
  const visualPrompt = String(raw.visual_prompt ?? raw.visualPrompt ?? '').trim().slice(0, 400);
  const imageRef = String(raw.image_ref ?? raw.imageRef ?? '').trim();

  if (!id || !name || !visualPrompt || !imageRef) {
    return null;
  }

  const isPosewearCostume = sourceName === 'posewear' || sourceName === 'posewear_costumes' || /^pw_cos_/i.test(id);
  const rawCategory = String(raw.category || '').trim();
  const descZh = String(raw.desc_zh ?? raw.descZh ?? '').trim().slice(0, 120);

  const slot = isPosewearCostume
    ? 'full_outfit'
    : normalizeWardrobeSlot(raw.slot, rawCategory, name);
  const category = isPosewearCostume
    ? SLOT_CATEGORY_LABELS.full_outfit
    : (rawCategory || SLOT_CATEGORY_LABELS[slot] || slot).slice(0, 16);

  const color = String(raw.color || '').trim().slice(0, 20);
  const material = String(raw.material || '').trim().slice(0, 20);
  const styleTags = normalizeStyleTags(raw.style_tags ?? raw.styleTags);
  const swatch = String(raw.swatch || '#F5D8E6').trim().slice(0, 16) || '#F5D8E6';
  const publicUrl = resolveCatalogPublicUrl(raw, imageRef, baseUrl);
  const rawMode = String(raw.extracted_mode ?? raw.extractedMode ?? 'raw').trim().toLowerCase();
  const extractedMode = rawMode === 'flatlay' ? 'flatlay' : 'raw';

  return {
    id,
    slot,
    category,
    name,
    color,
    material,
    style_tags: styleTags,
    desc_zh: descZh,
    visual_prompt: visualPrompt,
    swatch,
    image_ref: imageRef,
    public_url: publicUrl,
    extracted_mode: extractedMode,
  };
}

export function normalizeCatalogPoseRow(raw, { baseUrl = '' } = {}) {
  if (!raw || typeof raw !== 'object') return null;

  const id = String(raw.id || '').trim();
  const label = String(raw.label || '').trim().slice(0, 24);
  const posePrompt = String(raw.pose_prompt ?? raw.posePrompt ?? '').trim().slice(0, 400);
  const imageRef = String(raw.image_ref ?? raw.imageRef ?? '').trim();

  if (!id || !label || !posePrompt || !imageRef) {
    return null;
  }

  const kind = raw.kind === 'couple' ? 'couple' : 'solo';
  const tag = String(raw.tag || '收藏参考').trim().slice(0, 16);
  const framingLabel = String(raw.framing_label ?? raw.framingLabel ?? '实图姿势').trim().slice(0, 16);
  const descZh = String(raw.desc_zh ?? raw.descZh ?? '').trim().slice(0, 120);
  const shotMode = String(raw.shot_mode ?? raw.shotMode ?? 'MIRROR_SELFIE').trim().slice(0, 32);
  const expressionPrompt = String(raw.expression_prompt ?? raw.expressionPrompt ?? '').trim().slice(0, 200);
  const publicUrl = resolveCatalogPublicUrl(raw, imageRef, baseUrl);

  return {
    id,
    kind,
    label,
    tag,
    framing_label: framingLabel,
    desc_zh: descZh,
    shot_mode: shotMode,
    pose_prompt: posePrompt,
    expression_prompt: expressionPrompt,
    image_ref: imageRef,
    public_url: publicUrl,
  };
}

export function normalizeCatalogExpressionRow(raw, { baseUrl = '' } = {}) {
  if (!raw || typeof raw !== 'object') return null;

  const id = String(raw.id || '').trim();
  const label = String(raw.label || '').trim().slice(0, 24);
  const expressionPrompt = String(raw.expression_prompt ?? raw.expressionPrompt ?? '').trim().slice(0, 320);
  const imageRef = String(raw.image_ref ?? raw.imageRef ?? '').trim();

  if (!id || !label || !expressionPrompt || !imageRef) {
    return null;
  }

  const emotion = String(raw.emotion || '开心').trim().slice(0, 16);
  const emotionEn = String(raw.emotion_en ?? raw.emotionEn ?? '').trim().slice(0, 24);
  const intensity = String(raw.intensity || '').trim().slice(0, 16);
  const intensityEn = String(raw.intensity_en ?? raw.intensityEn ?? '').trim().slice(0, 24);
  const descZh = String(raw.desc_zh ?? raw.descZh ?? '').trim().slice(0, 140);
  const blendshapeCode = String(raw.blendshape_code ?? raw.blendshapeCode ?? '').trim().slice(0, 240);
  const publicUrl = resolveCatalogPublicUrl(raw, imageRef, baseUrl);

  return {
    id,
    emotion,
    emotion_en: emotionEn,
    intensity,
    intensity_en: intensityEn,
    label,
    desc_zh: descZh,
    expression_prompt: expressionPrompt,
    image_ref: imageRef,
    public_url: publicUrl,
    blendshape_code: blendshapeCode,
  };
}

export async function importR2WardrobeCatalogs(options = {}) {
  const sources = Array.isArray(options.sources) && options.sources.length
    ? options.sources
    : [...DEFAULT_SOURCES];
  const r2Cfg = getR2Config();
  const baseUrl = String(options.baseUrl || r2Cfg.publicUrl || '').trim().replace(/\/+$/, '');
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Math.max(500, Math.floor(Number(options.timeoutMs))) : 25_000;
  const dryRun = Boolean(options.dryRun);

  const normalizedPresets = [];
  const normalizedPoses = [];
  const normalizedExpressions = [];
  const sourceStats = [];
  let skippedInvalid = 0;

  for (const rawSourceName of sources) {
    const sourceName = SOURCE_ALIASES[rawSourceName] || rawSourceName;
    const desc = CATALOG_DESCRIPTORS[sourceName];
    if (!desc) {
      throw new Error(`未知目录源：${rawSourceName}`);
    }
    const { items, transport } = await fetchCatalogJson(desc.key, { baseUrl, timeoutMs });
    let validCount = 0;
    let invalidCount = 0;
    for (const raw of items) {
      const row = desc.kind === 'pose'
        ? normalizeCatalogPoseRow(raw, { baseUrl })
        : desc.kind === 'expression'
          ? normalizeCatalogExpressionRow(raw, { baseUrl })
          : normalizeCatalogPresetRow(raw, { sourceName, baseUrl });
      if (!row) {
        invalidCount++;
        skippedInvalid++;
        continue;
      }
      validCount++;
      if (desc.kind === 'pose') normalizedPoses.push(row);
      else if (desc.kind === 'expression') normalizedExpressions.push(row);
      else normalizedPresets.push(row);
    }
    sourceStats.push({
      source: sourceName,
      kind: desc.kind,
      label: desc.label,
      key: desc.key,
      transport,
      fetched: items.length,
      valid: validCount,
      invalid: invalidCount,
    });
  }

  const dedupById = (arr) => {
    const map = new Map();
    for (const row of arr) map.set(row.id, row);
    return [...map.values()];
  };

  const presetRows = dedupById(normalizedPresets);
  const poseRows = dedupById(normalizedPoses);
  const expressionRows = dedupById(normalizedExpressions);

  const bySlot = {};
  const posesByKind = {};
  const expressionsByEmotion = {};
  let missingPublicUrl = 0;
  for (const row of presetRows) {
    bySlot[row.slot] = (bySlot[row.slot] || 0) + 1;
    if (!row.public_url) missingPublicUrl++;
  }
  for (const row of poseRows) {
    posesByKind[row.kind] = (posesByKind[row.kind] || 0) + 1;
    if (!row.public_url) missingPublicUrl++;
  }
  for (const row of expressionRows) {
    expressionsByEmotion[row.emotion] = (expressionsByEmotion[row.emotion] || 0) + 1;
    if (!row.public_url) missingPublicUrl++;
  }

  let writtenPresets = 0;
  let writtenPoses = 0;
  let writtenExpressions = 0;
  if (!dryRun && (presetRows.length || poseRows.length || expressionRows.length)) {
    const db = getDb();
    const stmtPreset = db.prepare(`
      INSERT INTO custom_outfit_presets
        (id, slot, category, name, color, material, style_tags, desc_zh, visual_prompt, swatch, image_ref, public_url, extracted_mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        slot = excluded.slot,
        category = excluded.category,
        name = excluded.name,
        color = excluded.color,
        material = excluded.material,
        style_tags = excluded.style_tags,
        desc_zh = excluded.desc_zh,
        visual_prompt = excluded.visual_prompt,
        swatch = excluded.swatch,
        image_ref = excluded.image_ref,
        public_url = COALESCE(excluded.public_url, custom_outfit_presets.public_url),
        extracted_mode = excluded.extracted_mode
    `);
    const stmtPose = db.prepare(`
      INSERT INTO custom_pose_library
        (id, kind, label, tag, framing_label, desc_zh, shot_mode, pose_prompt, expression_prompt, image_ref, public_url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        label = excluded.label,
        tag = excluded.tag,
        framing_label = excluded.framing_label,
        desc_zh = excluded.desc_zh,
        shot_mode = excluded.shot_mode,
        pose_prompt = excluded.pose_prompt,
        expression_prompt = excluded.expression_prompt,
        image_ref = excluded.image_ref,
        public_url = COALESCE(excluded.public_url, custom_pose_library.public_url)
    `);
    const stmtExpression = db.prepare(`
      INSERT INTO custom_expression_library
        (id, emotion, emotion_en, intensity, intensity_en, label, desc_zh, expression_prompt, image_ref, public_url, blendshape_code)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        emotion = excluded.emotion,
        emotion_en = excluded.emotion_en,
        intensity = excluded.intensity,
        intensity_en = excluded.intensity_en,
        label = excluded.label,
        desc_zh = excluded.desc_zh,
        expression_prompt = excluded.expression_prompt,
        image_ref = excluded.image_ref,
        public_url = COALESCE(excluded.public_url, custom_expression_library.public_url),
        blendshape_code = excluded.blendshape_code
    `);

    db.transaction(() => {
      for (const r of presetRows) {
        stmtPreset.run(
          r.id,
          r.slot,
          r.category,
          r.name,
          r.color,
          r.material,
          r.style_tags,
          r.desc_zh,
          r.visual_prompt,
          r.swatch,
          r.image_ref,
          r.public_url,
          r.extracted_mode,
        );
        writtenPresets++;
      }
      for (const r of poseRows) {
        stmtPose.run(
          r.id,
          r.kind,
          r.label,
          r.tag,
          r.framing_label,
          r.desc_zh,
          r.shot_mode,
          r.pose_prompt,
          r.expression_prompt,
          r.image_ref,
          r.public_url,
        );
        writtenPoses++;
      }
      for (const r of expressionRows) {
        stmtExpression.run(
          r.id,
          r.emotion,
          r.emotion_en,
          r.intensity,
          r.intensity_en,
          r.label,
          r.desc_zh,
          r.expression_prompt,
          r.image_ref,
          r.public_url,
          r.blendshape_code,
        );
        writtenExpressions++;
      }
    })();
  }

  const totalValid = presetRows.length + poseRows.length + expressionRows.length;
  const written = writtenPresets + writtenPoses + writtenExpressions;

  return {
    dryRun,
    baseUrl: baseUrl || null,
    sources: sourceStats,
    totalValid,
    written,
    writtenPresets,
    writtenPoses,
    writtenExpressions,
    skippedInvalid,
    missingPublicUrl,
    bySlot,
    posesByKind,
    expressionsByEmotion,
  };
}

export function grantPosewearPresetsToCompanion(companionId, { dryRun = false } = {}) {
  const cid = Number(companionId);
  if (!Number.isInteger(cid) || cid <= 0) {
    throw new Error(`无效的伴侣 ID: ${companionId}`);
  }
  const db = getDb();
  const companion = db.prepare('SELECT id, name FROM companions WHERE id = ?').get(cid);
  if (!companion) {
    throw new Error(`伴侣不存在: companion_id=${cid}`);
  }

  const presets = db.prepare("SELECT * FROM custom_outfit_presets WHERE id LIKE 'pw_cos_%' ORDER BY rowid ASC").all();
  const existingRows = db.prepare(`
    SELECT id, preset_id, source_image_path, source_public_url
    FROM companion_wardrobe
    WHERE companion_id = ? AND preset_id IS NOT NULL AND preset_id != '' AND status != 'archived'
    ORDER BY id ASC
  `).all(cid);
  const existingByPreset = new Map();
  for (const row of existingRows) {
    const pid = String(row.preset_id || '').trim();
    if (!pid) continue;
    if (!existingByPreset.has(pid)) existingByPreset.set(pid, []);
    existingByPreset.get(pid).push(row);
  }

  const toInsert = presets.filter(p => !existingByPreset.has(p.id));
  const skippedExisting = presets.length - toInsert.length;
  const toBackfill = [];
  for (const p of presets) {
    const rows = existingByPreset.get(p.id);
    if (!rows?.length) continue;
    const safeUrl = p.public_url ? String(p.public_url).trim().slice(0, 500) : '';
    if (!safeUrl) continue;
    for (const row of rows) {
      const hasLocal = Boolean(row.source_image_path && String(row.source_image_path).trim());
      const hasPub = Boolean(row.source_public_url && String(row.source_public_url).trim());
      if (!hasLocal && !hasPub) {
        toBackfill.push({ id: row.id, publicUrl: safeUrl });
      }
    }
  }

  if (!dryRun && (toInsert.length || toBackfill.length)) {
    const insertStmt = db.prepare(`
      INSERT INTO companion_wardrobe
        (companion_id, slot, category, name, color, material, style_tags, visual_prompt,
         source_image_path, tryon_image_path, source_public_url, tryon_public_url,
         preset_id, season_group, occasion, is_full_outfit, is_inner_visible,
         gifted_by, gifted_note, status, wear_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?, ?, ?, 0, 'self', '', 'owned', 0)
    `);
    const updateUrlStmt = db.prepare(`
      UPDATE companion_wardrobe
      SET source_public_url = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `);
    db.transaction(() => {
      for (const b of toBackfill) {
        updateUrlStmt.run(b.publicUrl, b.id);
      }
      for (const p of toInsert) {
        const safeName = String(p.name || '整套穿搭').trim().slice(0, 80);
        const safeColor = String(p.color || '').trim().slice(0, 30);
        const safeMaterial = String(p.material || '').trim().slice(0, 40);
        const safeVisual = String(p.visual_prompt || safeName).trim().slice(0, 500);
        const safeUrl = p.public_url ? String(p.public_url).trim().slice(0, 500) : null;
        const tax = inferWardrobeTaxonomy({
          slot: 'full_outfit',
          category: '整套穿搭',
          name: safeName,
          color: safeColor,
          material: safeMaterial,
          styleTags: p.style_tags,
          visualPrompt: safeVisual,
          presetId: p.id,
        });
        insertStmt.run(
          cid,
          'full_outfit',
          '整套穿搭',
          safeName,
          safeColor,
          safeMaterial,
          p.style_tags || '[]',
          safeVisual,
          safeUrl,
          p.id,
          tax.seasonGroup,
          tax.occasion,
          tax.isFullOutfit ? 1 : 1,
        );
      }
    })();
  }

  return {
    companionId: cid,
    companionName: companion.name || '',
    totalPresets: presets.length,
    inserted: dryRun ? 0 : toInsert.length,
    pendingInsert: toInsert.length,
    backfilledUrls: dryRun ? 0 : toBackfill.length,
    pendingBackfillUrls: toBackfill.length,
    skippedExisting,
    dryRun,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.grantOnly) {
    const summary = await importR2WardrobeCatalogs(opts);

    for (const s of summary.sources) {
      console.log(`📥 [${s.source}] ${s.key} (${s.transport}) -> 读取 ${s.fetched} 条，有效 ${s.valid} 条${s.invalid ? `，跳过无效 ${s.invalid} 条` : ''}`);
    }
    if (Object.keys(summary.bySlot).length) console.log('📊 服装槽位分布:', summary.bySlot);
    if (Object.keys(summary.posesByKind).length) console.log('📊 姿势类型分布:', summary.posesByKind);
    if (Object.keys(summary.expressionsByEmotion).length) console.log('📊 表情情绪分布:', summary.expressionsByEmotion);
    if (summary.missingPublicUrl > 0) {
      console.log(`⚠️ 缺少 public_url 的条目: ${summary.missingPublicUrl} 条`);
    }
    if (summary.dryRun) {
      console.log(`🧪 dry-run 完成：共校验 ${summary.totalValid} 条资产，未写入 SQLite`);
    } else {
      console.log(`✓ 已幂等写入本地 SQLite：服装预设 ${summary.writtenPresets} 件，姿势 ${summary.writtenPoses} 款，表情 ${summary.writtenExpressions} 款（合计 ${summary.written} 条）`);
    }
  }

  if (opts.grantCompanionId) {
    const grantSummary = grantPosewearPresetsToCompanion(opts.grantCompanionId, { dryRun: opts.dryRun });
    if (opts.dryRun) {
      console.log(`🧪 [dry-run] 伴侣 #${grantSummary.companionId}（${grantSummary.companionName || '默认'}）待入柜 ${grantSummary.pendingInsert} 套，待回填公网地址 ${grantSummary.pendingBackfillUrls} 套，已存在跳过 ${grantSummary.skippedExisting} 套（共 ${grantSummary.totalPresets} 套）`);
    } else {
      console.log(`✓ 已幂等入柜至伴侣 #${grantSummary.companionId}（${grantSummary.companionName || '默认'}）：新增 ${grantSummary.inserted} 套${grantSummary.backfilledUrls ? `，回填缺失公网地址 ${grantSummary.backfilledUrls} 套` : ''}，跳过已有 ${grantSummary.skippedExisting} 套（PoseWear 服装共 ${grantSummary.totalPresets} 套）`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('❌ 从 R2 目录导入失败:', err?.message || err);
    process.exit(1);
  });
}
