#!/usr/bin/env node
/**
 * 将 PoseWear 姿势图、服装图、3D 素模表情参考图与完整提示词目录同步至自有 Cloudflare R2（suqing-assets），
 * 并幂等导入本地 SQLite 的 custom_pose_library、custom_outfit_presets 与 custom_expression_library 表。
 *
 * 默认全量模式（跳过已在 R2 目录中的图片，仅增量下载缺失素材）：
 *   - 姿势：全部 288 款（全身标准 73 + 上半身 25 + 全身性感 80 + 上半身性感 55 + 双人互动 55）
 *   - 服装：全部 1407 套（春季 215 + 夏季 254 + 秋季 244 + 冬季 253 + 派对礼服 48 + 泳装 54 + 性感 140 + 内衣 199）
 *   - 表情：全部 95 款 3D 素模表情
 *
 * 用法：
 *   node scripts/sync_posewear_r2.mjs                       # 默认：全量同步（已上传图片自动跳过，刷新目录 JSON 与 SQLite）
 *   node scripts/sync_posewear_r2.mjs --sfw-only            # 仅同步 SFW 日常分类（98 姿势 + 1014 穿搭 + 95 表情）
 *   node scripts/sync_posewear_r2.mjs --force               # 忽略 R2 已有目录缓存，强制重新拉取并覆盖上传全部图片
 *   node scripts/sync_posewear_r2.mjs --expressions-only    # 仅同步 PoseWear 95 款表情参考图与目录
 *   node scripts/sync_posewear_r2.mjs --costumes 120        # 仅同步 120 款穿搭实图（各分类均衡采样）
 *   node scripts/sync_posewear_r2.mjs --skip-db             # 只传 R2，不写入本地 SQLite
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getDb } from '../src/db.mjs';
import { r2GetObject, r2PutObject, getR2Config, isR2Configured } from '../src/storage.mjs';
import { SOLO_POSES, COUPLE_POSES, OUTFIT_PRESETS, sanitizeExpressionPrompt } from '../src/pose_outfit_library.mjs';

const PUBLISHED_SITE = 'https://posewear.pages.dev/';
const SAFE_POSE_LINES = new Set(['全身·标准', '上半身']);
const SAFE_COSTUME_CATS = ['春季', '夏季', '秋季', '冬季', '派对礼服'];
const CONCURRENCY = 4; // 遵守原作者低并发要求

export function parseArgs(argv = []) {
  const opts = {
    poses: 'all',
    costumes: 'all',
    expressions: 'all',
    skipDb: false,
    sfwOnly: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--skip-db') opts.skipDb = true;
    else if (a === '--sfw-only') opts.sfwOnly = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--expressions-only') {
      opts.poses = '0';
      opts.costumes = '0';
      opts.expressions = 'all';
    } else if (a === '--poses' && argv[i + 1] !== undefined) opts.poses = argv[++i];
    else if (a === '--costumes' && argv[i + 1] !== undefined) opts.costumes = argv[++i];
    else if (a === '--expressions' && argv[i + 1] !== undefined) opts.expressions = argv[++i];
  }
  return opts;
}

export function filterPoses(poses = [], { sfwOnly = false } = {}) {
  return poses.filter(p => !p.n && !p.nsfw && (!sfwOnly || (!p.a && SAFE_POSE_LINES.has(p.line))));
}

export function filterCostumes(costumes = [], { sfwOnly = false } = {}) {
  return costumes.filter(c => !c.n && !c.nsfw && (!sfwOnly || (!c.a && SAFE_COSTUME_CATS.includes(c.cat))));
}

export function filterExpressions(expressions = [], { sfwOnly = false } = {}) {
  return expressions.filter(e => !e.n && !e.nsfw && (!sfwOnly || !e.a));
}

function selectByLimit(items, limitSpec, fallbackCount = 288) {
  const spec = String(limitSpec ?? 'all').trim().toLowerCase();
  if (spec === '0' || spec === 'none' || spec === 'false') return [];
  if (spec === 'all') return items;
  const n = Number(spec);
  if (Number.isFinite(n) && n > 0) return items.slice(0, Math.floor(n));
  return items.slice(0, fallbackCount);
}

async function fetchText(url, retries = 3) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (SuQing-AI R2 Asset Sync)' },
        signal: AbortSignal.timeout(25_000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
      return await r.text();
    } catch (e) {
      lastErr = e;
      if (i < retries - 1) await new Promise(res => setTimeout(res, 600 * (i + 1)));
    }
  }
  throw lastErr;
}

async function fetchBuffer(url, retries = 3) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (SuQing-AI R2 Asset Sync)' },
        signal: AbortSignal.timeout(30_000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 100) throw new Error('empty image');
      return buf;
    } catch (e) {
      lastErr = e;
      if (i < retries - 1) await new Promise(res => setTimeout(res, 600 * (i + 1)));
    }
  }
  throw lastErr;
}

async function loadPosewearCatalogs() {
  const home = new URL(PUBLISHED_SITE);
  const html = await fetchText(home.href);
  const appMatch = html.match(/<script\b[^>]*\bsrc=["']((?:\/assets\/app\.[a-f0-9]+|\/?app)\.js)["']/);
  if (!appMatch) throw new Error('未找到目录脚本入口');
  const script = await fetchText(new URL(appMatch[1], home).href);

  const files = new Map();
  for (const m of script.matchAll(/["']((?:\/assets\/)?([a-z]+)(?:\.([a-f0-9]+))?\.json)["']/g)) {
    files.set(m[2], { url: new URL(m[1], home).href, digest: m[3] });
  }
  const canonical = html.match(/<link\b[^>]*rel="canonical"[^>]*href="([^"]+)"/);
  const site = new URL(canonical?.[1] || home, home).href;
  const assetMatch = script.match(/\bconst AH=['"]([^'"]*)['"]/);
  const assetHost = new URL(assetMatch?.[1] || site, site).href;

  async function readJson(name) {
    const entry = files.get(name);
    if (!entry) throw new Error(`缺少目录 ${name}`);
    const text = await fetchText(entry.url);
    if (entry.digest) {
      const hash = createHash('sha256').update(text).digest('hex').slice(0, entry.digest.length);
      if (hash !== entry.digest) throw new Error(`目录校验不匹配: ${name}`);
    }
    const payload = JSON.parse(text);
    return Array.isArray(payload) ? payload : payload.items;
  }

  const poses = await readJson('poses');
  const costumes = await readJson('costumes');
  const expressions = await readJson('expressions');
  return { site, assetHost, poses, costumes, expressions };
}

function guessSlotFromCostume(item) {
  return { slot: 'full_outfit', category: '整套穿搭', sourceTag: String(item?.cat || '').trim() };
}

function guessSwatchFromCostume(item) {
  const text = `${item.ti || ''} ${item.en || ''}`.toLowerCase();
  if (/black|黑/.test(text)) return '#26272D';
  if (/white|ivory|cream|白|奶/.test(text)) return '#F7F4EE';
  if (/pink|rose|粉|玫/.test(text)) return '#F5B8D0';
  if (/red|burgundy|wine|红|酒红/.test(text)) return '#C6455A';
  if (/navy|藏青|深蓝/.test(text)) return '#2A3B5C';
  if (/blue|denim|蓝|牛仔/.test(text)) return '#8AAED6';
  if (/beige|camel|brown|khaki|驼|米|棕|卡其/.test(text)) return '#C9A27B';
  if (/green|olive|mint|绿/.test(text)) return '#7FA88A';
  if (/purple|lavender|紫/.test(text)) return '#B49AD8';
  if (/yellow|mustard|黄/.test(text)) return '#E8C972';
  if (/gray|grey|灰/.test(text)) return '#9CA3AF';
  return '#F4D8E6';
}

function sampleBalanced(items, limit) {
  const spec = String(limit ?? 'all').trim().toLowerCase();
  if (spec === '0' || spec === 'none' || spec === 'false') return [];
  if (spec === 'all') return items;
  const parsed = Number(limit);
  const maxN = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : items.length;
  if (items.length <= maxN) return items;
  const groups = new Map();
  for (const it of items) {
    const k = it.cat || 'other';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  const keys = [...groups.keys()];
  const perGroup = Math.max(1, Math.ceil(maxN / keys.length));
  const picked = [];
  for (const k of keys) {
    const arr = groups.get(k);
    const step = Math.max(1, Math.floor(arr.length / perGroup));
    for (let i = 0; i < arr.length && picked.length < maxN; i += step) {
      picked.push(arr[i]);
      if (picked.filter(x => (x.cat || 'other') === k).length >= perGroup) break;
    }
  }
  return picked.slice(0, maxN);
}

async function runPool(items, concurrency, workerFn) {
  let idx = 0;
  const results = new Array(items.length);
  async function runner() {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await workerFn(items[current], current);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runner));
  return results;
}

export function buildExistingAssetMap(items = [], publicBaseUrl = '') {
  const cleanBase = String(publicBaseUrl || '').trim().replace(/\/+$/, '');
  const map = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const ref = String(item.imageRef ?? item.image_ref ?? '').trim();
    if (!/^r2:\/*/i.test(ref)) continue;
    const key = ref.replace(/^r2:\/*/i, '').replace(/^\/+/, '');
    if (!key) continue;
    const explicitUrl = String(item.publicUrl ?? item.public_url ?? '').trim();
    const publicUrl = explicitUrl || (cleanBase ? `${cleanBase}/${key}` : null);
    map.set(key, {
      key,
      storageRef: `r2://${key}`,
      publicUrl,
    });
  }
  return map;
}

async function putR2WithRetry(key, buffer, contentType, r2Cfg, retries = 3) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      return await r2PutObject(key, buffer, contentType, r2Cfg);
    } catch (e) {
      lastErr = e;
      if (i < retries - 1) await new Promise(res => setTimeout(res, 1500 * (i + 1)));
    }
  }
  throw lastErr;
}

async function loadExistingR2CatalogMap(catalogKey, r2Cfg, force = false) {
  if (force) return new Map();
  for (let i = 0; i < 2; i++) {
    try {
      const { buffer } = await r2GetObject(catalogKey, r2Cfg);
      const payload = JSON.parse(buffer.toString('utf8'));
      const items = Array.isArray(payload) ? payload : (Array.isArray(payload?.items) ? payload.items : []);
      return buildExistingAssetMap(items, r2Cfg.publicUrl);
    } catch {
      if (i === 0) await new Promise(res => setTimeout(res, 1000));
    }
  }
  return new Map();
}

export function buildPoseRecord(p, front, uploaded) {
  const isCouple = p.line === '双人互动';
  const isUpper = p.line === '上半身';
  const framingLabel = isCouple
    ? '双人互动'
    : isUpper
      ? '上半身'
      : p.line === '全身·性感'
        ? '全身性感'
        : '全身标准';
  const defaultLineEn = isCouple ? 'two people, couple' : (isUpper ? 'upper body, solo' : 'full body, solo');
  return {
    id: `pw_pose_${p.id}`,
    kind: isCouple ? 'couple' : 'solo',
    label: String(p.zh || p.id).slice(0, 24),
    tag: String(p.cat || '标准姿势').slice(0, 16),
    framingLabel,
    descZh: `${p.line} · ${p.cat}：${p.zh}`.slice(0, 120),
    shotMode: isUpper ? 'CLOSE_SELFIE' : 'FULL_BODY_MIRROR',
    posePrompt: `${p.lineEn || defaultLineEn}, ${p.en || ''}, ${front?.en || 'front view'}`.replace(/,\s*,/g, ',').trim().slice(0, 400),
    expressionPrompt: '',
    imageRef: uploaded.storageRef,
    publicUrl: uploaded.publicUrl,
  };
}

export function buildCostumeRecord(c, uploaded) {
  const { slot, category } = guessSlotFromCostume(c);
  return {
    id: `pw_cos_${c.id}`,
    slot,
    category,
    name: String(c.ti || c.id).slice(0, 48),
    color: String(c.cat || '').slice(0, 20),
    material: '',
    styleTags: [c.cat, category].filter(Boolean),
    descZh: String(c.zh || c.ti || '').slice(0, 120),
    visualPrompt: String(c.en || c.kw || c.ti || 'casual fashion outfit').slice(0, 400),
    swatch: guessSwatchFromCostume(c),
    imageRef: uploaded.storageRef,
    publicUrl: uploaded.publicUrl,
    extractedMode: 'raw',
  };
}

export function buildExpressionRecord(e, uploaded) {
  const rawEn = String(e.en || e.ti || 'natural expressive face').trim();
  const cleanedEn = sanitizeExpressionPrompt(rawEn) || rawEn;
  return {
    id: `pw_expr_${e.id}`,
    emotion: String(e.emo || e.cat || '开心').slice(0, 16),
    emotionEn: String(e.emoEn || '').slice(0, 24),
    intensity: String(e.int || '').slice(0, 16),
    intensityEn: String(e.intEn || '').slice(0, 24),
    label: String(e.ti || e.id).slice(0, 24),
    descZh: String(e.zh || e.ti || '').slice(0, 140),
    expressionPrompt: cleanedEn.slice(0, 320),
    imageRef: uploaded.storageRef,
    publicUrl: uploaded.publicUrl,
    blendshapeCode: String(e.code || '').slice(0, 240),
  };
}

async function main() {
  if (!isR2Configured()) {
    console.error('❌ 未配置 Cloudflare R2（请先在 .env 设置 R2_ENDPOINT / R2_BUCKET / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY）');
    process.exit(1);
  }
  const opts = parseArgs(process.argv.slice(2));
  const r2Cfg = getR2Config();
  console.log(`☁️  目标 R2 桶: ${r2Cfg.bucket} (${r2Cfg.publicUrl || r2Cfg.endpoint}) | mode=${opts.sfwOnly ? 'sfw-only' : 'full'} | force=${opts.force}`);

  // 1. 先把本项目内置的姿势 + 服装 + 提示词也归档一份到 R2
  const builtinManifest = {
    source: 'suqing-ai-builtin',
    updated_at: new Date().toISOString(),
    soloPoses: SOLO_POSES,
    couplePoses: COUPLE_POSES,
    outfitPresets: OUTFIT_PRESETS,
  };
  await r2PutObject(
    'catalog/suqing_builtin.json',
    Buffer.from(JSON.stringify(builtinManifest, null, 2), 'utf8'),
    'application/json; charset=utf-8',
    r2Cfg,
  );
  console.log('✓ 已上传本项目内置目录: catalog/suqing_builtin.json');

  // 2. 拉取 posewear 公开目录并按参数筛选
  console.log('📥 正在读取 posewear 公开目录元数据…');
  const { site, assetHost, poses, costumes, expressions } = await loadPosewearCatalogs();
  const filteredPoses = filterPoses(poses, { sfwOnly: opts.sfwOnly });
  const filteredCostumes = filterCostumes(costumes, { sfwOnly: opts.sfwOnly });
  const filteredExpressions = filterExpressions(expressions, { sfwOnly: opts.sfwOnly });

  const posesToSync = selectByLimit(filteredPoses, opts.poses, filteredPoses.length);
  const costumesToSync = sampleBalanced(filteredCostumes, opts.costumes);
  const exprSpec = String(opts.expressions ?? 'all').trim().toLowerCase();
  const expressionsToSync = exprSpec === 'all'
    ? filteredExpressions
    : sampleBalanced(filteredExpressions, opts.expressions);
  console.log(`📊 筛选后素材：姿势 ${posesToSync.length}/${filteredPoses.length} 款，服装 ${costumesToSync.length}/${filteredCostumes.length} 套，3D 表情 ${expressionsToSync.length}/${filteredExpressions.length} 款`);

  const [existingPoseMap, existingCostumeMap, existingExprMap] = await Promise.all([
    posesToSync.length ? loadExistingR2CatalogMap('catalog/posewear_poses.json', r2Cfg, opts.force) : Promise.resolve(new Map()),
    costumesToSync.length ? loadExistingR2CatalogMap('catalog/posewear_costumes.json', r2Cfg, opts.force) : Promise.resolve(new Map()),
    expressionsToSync.length ? loadExistingR2CatalogMap('catalog/posewear_expressions.json', r2Cfg, opts.force) : Promise.resolve(new Map()),
  ]);

  // 3. 同步姿势参考图到 R2
  let poseUploaded = 0;
  let poseSkipped = 0;
  let poseFail = 0;
  const poseFailedIds = [];
  const poseRecords = posesToSync.length
    ? await runPool(posesToSync, CONCURRENCY, async (p, i) => {
        const front = (p.angles || []).find(a => a.zh === '正面') || (p.angles || [])[0];
        if (!front) return null;
        const srcUrl = front.i ? new URL(front.i, site).href : new URL(front.t, assetHost).href;
        const key = `presets/posewear/poses/${p.id}.webp`;
        try {
          const cached = existingPoseMap.get(key);
          let uploaded;
          if (cached) {
            uploaded = cached;
            poseSkipped++;
          } else {
            const buf = await fetchBuffer(srcUrl);
            uploaded = await r2PutObject(key, buf, 'image/webp', r2Cfg);
            poseUploaded++;
          }
          const done = poseUploaded + poseSkipped;
          if (done % 25 === 0 || i === posesToSync.length - 1) {
            process.stdout.write(`\r  姿势图进度: 新传 ${poseUploaded} / 复用 ${poseSkipped} / 共 ${posesToSync.length} (失败 ${poseFail})`);
          }
          return buildPoseRecord(p, front, uploaded);
        } catch {
          poseFail++;
          poseFailedIds.push(p.id);
          return null;
        }
      })
    : [];
  if (posesToSync.length) {
    console.log(`\n✓ 姿势参考图同步完成: 新传 ${poseUploaded}，复用跳过 ${poseSkipped}，失败 ${poseFail}`);
    if (poseFailedIds.length) console.warn('  失败姿势 ID:', poseFailedIds.join(', '));
  }

  // 4. 同步穿搭实图到 R2
  let cosUploaded = 0;
  let cosSkipped = 0;
  let cosFail = 0;
  const cosFailedIds = [];
  const costumeRecords = costumesToSync.length
    ? await runPool(costumesToSync, CONCURRENCY, async (c, i) => {
        const srcUrl = c.m ? new URL(c.m, site).href : new URL(c.t, assetHost).href;
        const key = `presets/posewear/costumes/${c.id}.webp`;
        try {
          const cached = existingCostumeMap.get(key);
          let uploaded;
          if (cached) {
            uploaded = cached;
            cosSkipped++;
          } else {
            const buf = await fetchBuffer(srcUrl);
            uploaded = await r2PutObject(key, buf, 'image/webp', r2Cfg);
            cosUploaded++;
          }
          const done = cosUploaded + cosSkipped;
          if (done % 50 === 0 || i === costumesToSync.length - 1) {
            process.stdout.write(`\r  服装图进度: 新传 ${cosUploaded} / 复用 ${cosSkipped} / 共 ${costumesToSync.length} (失败 ${cosFail})`);
          }
          return buildCostumeRecord(c, uploaded);
        } catch {
          cosFail++;
          cosFailedIds.push(c.id);
          return null;
        }
      })
    : [];
  if (costumesToSync.length) {
    console.log(`\n✓ 服装参考图同步完成: 新传 ${cosUploaded}，复用跳过 ${cosSkipped}，失败 ${cosFail}`);
    if (cosFailedIds.length) console.warn('  失败服装 ID:', cosFailedIds.join(', '));
  }

  // 4.5 同步 PoseWear 3D 素模表情参考图到 R2
  let exprUploaded = 0;
  let exprSkipped = 0;
  let exprFail = 0;
  const exprFailedIds = [];
  const expressionRecords = expressionsToSync.length
    ? await runPool(expressionsToSync, CONCURRENCY, async (e, i) => {
        const front = (e.angles || []).find(a => a.zh === '正面') || (e.angles || [])[0];
        if (!front) return null;
        const srcUrl = front.i ? new URL(front.i, site).href : new URL(front.t, assetHost).href;
        const key = `presets/posewear/expressions/${e.id}.webp`;
        try {
          const cached = existingExprMap.get(key);
          let uploaded;
          if (cached) {
            uploaded = cached;
            exprSkipped++;
          } else {
            const buf = await fetchBuffer(srcUrl);
            uploaded = await r2PutObject(key, buf, 'image/webp', r2Cfg);
            exprUploaded++;
          }
          const done = exprUploaded + exprSkipped;
          if (done % 25 === 0 || i === expressionsToSync.length - 1) {
            process.stdout.write(`\r  表情图进度: 新传 ${exprUploaded} / 复用 ${exprSkipped} / 共 ${expressionsToSync.length} (失败 ${exprFail})`);
          }
          return buildExpressionRecord(e, uploaded);
        } catch {
          exprFail++;
          exprFailedIds.push(e.id);
          return null;
        }
      })
    : [];
  if (expressionsToSync.length) {
    console.log(`\n✓ 3D 表情参考图同步完成: 新传 ${exprUploaded}，复用跳过 ${exprSkipped}，失败 ${exprFail}`);
    if (exprFailedIds.length) console.warn('  失败表情 ID:', exprFailedIds.join(', '));
  }

  const validPoses = poseRecords.filter(Boolean);
  const validCostumes = costumeRecords.filter(Boolean);
  const validExpressions = expressionRecords.filter(Boolean);

  // 5. 将目录 JSON 上传 R2
  if (validPoses.length) {
    await putR2WithRetry(
      'catalog/posewear_poses.json',
      Buffer.from(JSON.stringify({ updated_at: new Date().toISOString(), count: validPoses.length, items: validPoses }, null, 2), 'utf8'),
      'application/json; charset=utf-8',
      r2Cfg,
    );
  }
  if (validCostumes.length) {
    await putR2WithRetry(
      'catalog/posewear_costumes.json',
      Buffer.from(JSON.stringify({ updated_at: new Date().toISOString(), count: validCostumes.length, items: validCostumes }, null, 2), 'utf8'),
      'application/json; charset=utf-8',
      r2Cfg,
    );
    await putR2WithRetry(
      'catalog/posewear_costumes_all_prompts.json',
      Buffer.from(JSON.stringify({
        updated_at: new Date().toISOString(),
        count: filteredCostumes.length,
        items: filteredCostumes.map(c => ({ id: c.id, cat: c.cat, title: c.ti, zh: c.zh, en: c.en, kw: c.kw })),
      }, null, 2), 'utf8'),
      'application/json; charset=utf-8',
      r2Cfg,
    );
  }
  if (validExpressions.length) {
    await putR2WithRetry(
      'catalog/posewear_expressions.json',
      Buffer.from(JSON.stringify({ updated_at: new Date().toISOString(), count: validExpressions.length, items: validExpressions }, null, 2), 'utf8'),
      'application/json; charset=utf-8',
      r2Cfg,
    );
  }
  console.log('✓ 已更新 R2 提示词目录 JSON');

  // 6. 幂等写入本地 SQLite（让 Dashboard 展示柜 & 姿势库 & 表情库立即可见所有实图！）
  if (!opts.skipDb) {
    const db = getDb();
    const upsertPose = db.prepare(`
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
        public_url = excluded.public_url
    `);
    const upsertCostume = db.prepare(`
      INSERT INTO custom_outfit_presets
        (id, slot, category, name, color, material, style_tags, desc_zh, visual_prompt, swatch, image_ref, public_url, extracted_mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        slot = excluded.slot,
        category = excluded.category,
        name = excluded.name,
        color = excluded.color,
        style_tags = excluded.style_tags,
        desc_zh = excluded.desc_zh,
        visual_prompt = excluded.visual_prompt,
        swatch = excluded.swatch,
        image_ref = excluded.image_ref,
        public_url = excluded.public_url,
        extracted_mode = excluded.extracted_mode
    `);
    const upsertExpression = db.prepare(`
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
        public_url = excluded.public_url,
        blendshape_code = excluded.blendshape_code
    `);

    db.transaction(() => {
      for (const p of validPoses) {
        upsertPose.run(p.id, p.kind, p.label, p.tag, p.framingLabel, p.descZh, p.shotMode, p.posePrompt, p.expressionPrompt, p.imageRef, p.publicUrl);
      }
      for (const c of validCostumes) {
        upsertCostume.run(c.id, c.slot, c.category, c.name, c.color, c.material, JSON.stringify(c.styleTags), c.descZh, c.visualPrompt, c.swatch, c.imageRef, c.publicUrl, c.extractedMode);
      }
      for (const e of validExpressions) {
        upsertExpression.run(e.id, e.emotion, e.emotionEn, e.intensity, e.intensityEn, e.label, e.descZh, e.expressionPrompt, e.imageRef, e.publicUrl, e.blendshapeCode);
      }
    })();
    console.log(`✓ 已幂等导入本地 SQLite：${validPoses.length} 款实图姿势 + ${validCostumes.length} 套实图穿搭 + ${validExpressions.length} 款 3D 表情`);
  }

  console.log('🎉 全部同步完成！示例 CDN 链接：');
  if (validPoses[0]?.publicUrl) console.log('  姿势示例:', validPoses[0].publicUrl);
  if (validCostumes[0]?.publicUrl) console.log('  服装示例:', validCostumes[0].publicUrl);
  if (validExpressions[0]?.publicUrl) console.log('  表情示例:', validExpressions[0].publicUrl);
  if (r2Cfg.publicUrl && validPoses.length) console.log('  姿势目录:', `${r2Cfg.publicUrl}/catalog/posewear_poses.json`);
  if (r2Cfg.publicUrl && validCostumes.length) console.log('  服装目录:', `${r2Cfg.publicUrl}/catalog/posewear_costumes.json`);
  if (r2Cfg.publicUrl && validExpressions.length) console.log('  表情目录:', `${r2Cfg.publicUrl}/catalog/posewear_expressions.json`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('❌ 同步失败:', err);
    process.exit(1);
  });
}
