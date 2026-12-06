#!/usr/bin/env node
/**
 * 从 Cloudflare R2 公开目录 JSON 一键导入精选穿搭/单品库到本地 SQLite（零生图费、零重复上传）。
 *
 * 默认导入方案 B1 秋冬单品（94 件 fs_*）+ 方案 A 春夏单品（71 件 pv_*），共 165 件。
 * 如需连带同步 PoseWear 整套穿搭（60 件 pw_cos_*），可追加 --include-posewear。
 *
 * 用法：
 *   node scripts/import_r2_wardrobe_catalog.mjs
 *   node scripts/import_r2_wardrobe_catalog.mjs --include-posewear
 *   node scripts/import_r2_wardrobe_catalog.mjs --source fashionstylist,polyvore --dry-run
 *   node scripts/import_r2_wardrobe_catalog.mjs --base-url https://assets.charlexys.com --timeout-ms 15000
 */
import 'dotenv/config';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getDb } from '../src/db.mjs';
import { getR2Config, isR2Configured, r2GetObject } from '../src/storage.mjs';
import { normalizeWardrobeSlot } from '../src/wardrobe.mjs';

export const CATALOG_DESCRIPTORS = Object.freeze({
  fashionstylist: {
    name: 'fashionstylist',
    label: 'FashionStylist 秋冬精选单品',
    key: 'catalog/fashionstylist_presets.json',
  },
  polyvore: {
    name: 'polyvore',
    label: 'Polyvore 春夏精选单品',
    key: 'catalog/polyvore_spring_summer_presets.json',
  },
  posewear: {
    name: 'posewear',
    label: 'PoseWear 整套穿搭',
    key: 'catalog/posewear_costumes.json',
  },
});

const DEFAULT_SOURCES = ['fashionstylist', 'polyvore'];
const ALL_SOURCES = ['fashionstylist', 'polyvore', 'posewear'];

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
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '').trim();
    if (!arg) continue;
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--include-posewear') {
      opts.includePosewear = true;
    } else if (arg === '--source' && argv[i + 1]) {
      const raw = String(argv[++i]).trim().toLowerCase();
      if (raw === 'all') {
        opts.sources = [...ALL_SOURCES];
      } else {
        const list = raw
          .split(',')
          .map(s => s.trim())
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

  if (opts.includePosewear && !opts.sources.includes('posewear')) {
    opts.sources.push('posewear');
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

export function normalizeCatalogPresetRow(raw, { sourceName = '', baseUrl = '' } = {}) {
  if (!raw || typeof raw !== 'object') return null;

  const id = String(raw.id || '').trim();
  const name = String(raw.name || '').trim().slice(0, 48);
  const visualPrompt = String(raw.visual_prompt ?? raw.visualPrompt ?? '').trim().slice(0, 400);
  const imageRef = String(raw.image_ref ?? raw.imageRef ?? '').trim();

  if (!id || !name || !visualPrompt || !imageRef) {
    return null;
  }

  const isPosewearCostume = sourceName === 'posewear' || /^pw_cos_/i.test(id);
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

  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  const explicitPublicUrl = String(raw.public_url ?? raw.publicUrl ?? '').trim();
  let publicUrl = explicitPublicUrl || null;
  if (!publicUrl && cleanBase && /^r2:\/*/i.test(imageRef)) {
    const key = imageRef.replace(/^r2:\/*/i, '').replace(/^\/+/, '');
    if (key) publicUrl = `${cleanBase}/${key}`;
  }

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

export async function importR2WardrobeCatalogs(options = {}) {
  const sources = Array.isArray(options.sources) && options.sources.length
    ? options.sources
    : [...DEFAULT_SOURCES];
  const r2Cfg = getR2Config();
  const baseUrl = String(options.baseUrl || r2Cfg.publicUrl || '').trim().replace(/\/+$/, '');
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Math.max(500, Math.floor(Number(options.timeoutMs))) : 25_000;
  const dryRun = Boolean(options.dryRun);

  const allNormalized = [];
  const sourceStats = [];
  let skippedInvalid = 0;

  for (const sourceName of sources) {
    const desc = CATALOG_DESCRIPTORS[sourceName];
    if (!desc) {
      throw new Error(`未知目录源：${sourceName}`);
    }
    const { items, transport } = await fetchCatalogJson(desc.key, { baseUrl, timeoutMs });
    let validCount = 0;
    let invalidCount = 0;
    for (const raw of items) {
      const row = normalizeCatalogPresetRow(raw, { sourceName, baseUrl });
      if (!row) {
        invalidCount++;
        skippedInvalid++;
        continue;
      }
      validCount++;
      allNormalized.push(row);
    }
    sourceStats.push({
      source: sourceName,
      label: desc.label,
      key: desc.key,
      transport,
      fetched: items.length,
      valid: validCount,
      invalid: invalidCount,
    });
  }

  // 同 ID 去重保留后者
  const dedupMap = new Map();
  for (const row of allNormalized) {
    dedupMap.set(row.id, row);
  }
  const rows = [...dedupMap.values()];

  const bySlot = {};
  let missingPublicUrl = 0;
  for (const row of rows) {
    bySlot[row.slot] = (bySlot[row.slot] || 0) + 1;
    if (!row.public_url) missingPublicUrl++;
  }

  let written = 0;
  if (!dryRun && rows.length) {
    const db = getDb();
    const stmt = db.prepare(`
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

    db.transaction(() => {
      for (const r of rows) {
        stmt.run(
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
        written++;
      }
    })();
  }

  return {
    dryRun,
    baseUrl: baseUrl || null,
    sources: sourceStats,
    totalValid: rows.length,
    written,
    skippedInvalid,
    missingPublicUrl,
    bySlot,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const summary = await importR2WardrobeCatalogs(opts);

  for (const s of summary.sources) {
    console.log(`📥 [${s.source}] ${s.key} (${s.transport}) -> 读取 ${s.fetched} 条，有效 ${s.valid} 条${s.invalid ? `，跳过无效 ${s.invalid} 条` : ''}`);
  }
  console.log('📊 槽位分布:', summary.bySlot);
  if (summary.missingPublicUrl > 0) {
    console.log(`⚠️ 缺少 public_url 的条目: ${summary.missingPublicUrl} 条`);
  }
  if (summary.dryRun) {
    console.log(`🧪 dry-run 完成：共校验 ${summary.totalValid} 件预设，未写入 SQLite`);
  } else {
    console.log(`✓ 已幂等写入 SQLite custom_outfit_presets 表：共 ${summary.written} 件预设`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('❌ 从 R2 目录导入失败:', err?.message || err);
    process.exit(1);
  });
}
