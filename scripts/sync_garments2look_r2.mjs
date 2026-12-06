#!/usr/bin/env node
/**
 * 方案 A：同步开源单品服装库（Garments2Look / 零鉴权 HuggingFace 开源女装数据集）到 R2 / 本地存储并导入 SQLite 预设表。
 *
 * 用法：
 *   # 1. Garments2Look 模式（推荐，高清白底单品；支持 --local-dir 或 HF_TOKEN / MODELSCOPE_TOKEN）
 *   node scripts/sync_garments2look_r2.mjs --local-dir ./Garments2Look --limit 65
 *   node scripts/sync_garments2look_r2.mjs --source garments2look --limit 65 --dry-run
 *
 *   # 2. 零鉴权开源兜底模式（无需任何 Token，直接拉取 HF 公开女装数据集）
 *   node scripts/sync_garments2look_r2.mjs --source open --limit 65
 *   node scripts/sync_garments2look_r2.mjs --source open --limit 14 --dry-run
 *
 *   # 3. Marqo/polyvore 春夏单品实图模式（免鉴权，支持 --manifest 传入菜单清单，自动去白底转透明 PNG）
 *   node scripts/sync_garments2look_r2.mjs --source polyvore --manifest ss_71_manifest.json --limit 71
 *
 * 可选参数：
 *   --source garments2look|open|polyvore  数据源（默认 garments2look）
 *   --local-dir <dir>                     本地 Garments2Look 数据集根目录
 *   --manifest <file>                     指定清单 JSON（polyvore 模式使用）
 *   --ids <id1,id2>                       只同步指定 item_ID
 *   --exclude <id1,id2>                   排除指定 item_ID
 *   --limit <N>                           总同步数量（默认 65，按 7 个单品槽位均衡分配）
 *   --dry-run                             仅拉取并预览筛选与槽位分布，不写存储和 SQLite
 *   --skip-db                             只上传图片，不写入本地 SQLite
 */
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { getDb } from '../src/db.mjs';
import { storeAssetBuffer, getStorageStatus, r2PutObject, getR2Config, isR2Configured } from '../src/storage.mjs';
import { removeWhiteBackgroundToTransparentPng } from '../src/garment_extractor.mjs';

const SINGLE_SLOTS = ['outerwear', 'top', 'bottom', 'dress', 'shoes', 'bag', 'accessory'];
const CONCURRENCY = 4;

function parseArgs(argv) {
  const opts = {
    source: 'garments2look',
    localDir: '',
    manifest: '',
    ids: [],
    exclude: new Set(),
    limit: 65,
    dryRun: false,
    skipDb: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--skip-db') opts.skipDb = true;
    else if (a === '--source' && argv[i + 1] !== undefined) opts.source = String(argv[++i]).trim().toLowerCase();
    else if (a === '--local-dir' && argv[i + 1] !== undefined) opts.localDir = String(argv[++i]).trim();
    else if (a === '--manifest' && argv[i + 1] !== undefined) opts.manifest = path.resolve(String(argv[++i]).trim());
    else if (a === '--ids' && argv[i + 1] !== undefined) {
      opts.ids = String(argv[++i]).split(',').map(s => s.trim()).filter(Boolean);
    } else if (a === '--exclude' && argv[i + 1] !== undefined) {
      for (const ex of String(argv[++i]).split(',').map(s => s.trim()).filter(Boolean)) opts.exclude.add(ex);
    } else if (a === '--limit' && argv[i + 1] !== undefined) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) opts.limit = Math.floor(n);
    }
  }
  return opts;
}

function mapRawTypeToSlot(rawType = '', title = '') {
  const t = `${rawType || ''} ${title || ''}`.toLowerCase();
  if (/costume|outfit set|two-piece|co-ord/.test(t)) return null;
  if (/\b(dress|gown|jumpsuit|romper|sundress|maxi dress|mini dress|midi dress|shirt dress)\b/.test(t)) {
    return { slot: 'dress', category: '连衣裙' };
  }
  if (/\b(coat|jacket|blazer|cardigan|trench|parka|puffer|outerwear|hoodie zip|windbreaker|cape|vest)\b/.test(t)) {
    return { slot: 'outerwear', category: '外套' };
  }
  if (/\b(skirt|pants|jeans|trousers|shorts|leggings|culottes|denim|bottoms?)\b/.test(t)) {
    const cat = /skirt/.test(t) ? '半身裙' : '裤子';
    return { slot: 'bottom', category: cat };
  }
  if (/\b(shoes?|sneakers?|boots?|heels?|sandals?|loafers?|flats?|slippers?|pumps?|mules?|footwear|socks?|stockings?)\b/.test(t)) {
    return { slot: 'shoes', category: /socks?|stockings?/.test(t) ? '袜子' : '鞋子' };
  }
  if (/\b(bag|handbag|tote|backpack|clutch|purse|crossbody|shoulder bag|satchel)\b/.test(t)) {
    return { slot: 'bag', category: '包包' };
  }
  if (/\b(hat|cap|beanie|beret|scarf|sunglasses|glasses|earrings?|necklace|bracelet|ring|watch|belt|hairpin|headband|accessory|accessories|jewellery|jewelry)\b/.test(t)) {
    return { slot: 'accessory', category: '配饰' };
  }
  if (/\b(top|tops|shirt|blouse|t-shirt|tee|sweater|knit|knitwear|pullover|hoodie|sweatshirt|camisole|tank|polo|turtleneck|upper)\b/.test(t)) {
    return { slot: 'top', category: '上衣' };
  }
  return null;
}

function guessColorZhAndSwatch(text = '') {
  const s = String(text || '').toLowerCase();
  if (/\b(black|charcoal)\b/.test(s)) return { color: '黑色', swatch: '#26272D' };
  if (/\b(white|ivory|cream|off[- ]white|ecru)\b/.test(s)) return { color: '奶白色', swatch: '#F7F4EE' };
  if (/\b(pink|rose|blush|magenta|peach)\b/.test(s)) return { color: '粉色', swatch: '#F5B8D0' };
  if (/\b(red|burgundy|wine|crimson|maroon|coral)\b/.test(s)) return { color: '酒红', swatch: '#C6455A' };
  if (/\b(navy)\b/.test(s)) return { color: '藏青', swatch: '#2A3B5C' };
  if (/\b(blue|denim|cobalt|teal|turquoise)\b/.test(s)) return { color: '蓝色', swatch: '#8AAED6' };
  if (/\b(beige|camel|brown|khaki|tan|taupe|coffee|oatmeal)\b/.test(s)) return { color: '卡其驼', swatch: '#C9A27B' };
  if (/\b(green|olive|mint|emerald|sage)\b/.test(s)) return { color: '绿色', swatch: '#7FA88A' };
  if (/\b(purple|lavender|lilac|violet)\b/.test(s)) return { color: '紫色', swatch: '#B49AD8' };
  if (/\b(yellow|mustard|gold|amber)\b/.test(s)) return { color: '黄色', swatch: '#E8C972' };
  if (/\b(grey|gray|silver)\b/.test(s)) return { color: '灰色', swatch: '#9CA3AF' };
  return { color: '', swatch: '#F5D8E6' };
}

function selectBalancedBySlot(candidates, totalLimit) {
  const bySlot = new Map(SINGLE_SLOTS.map(s => [s, []]));
  for (const item of candidates) {
    if (bySlot.has(item.slot)) bySlot.get(item.slot).push(item);
  }
  const picked = [];
  const usedIds = new Set();
  const baseQuota = Math.max(1, Math.floor(totalLimit / SINGLE_SLOTS.length));

  // 第一轮：各槽位均衡抽取
  for (const slot of SINGLE_SLOTS) {
    const pool = bySlot.get(slot) || [];
    for (let i = 0; i < pool.length && i < baseQuota && picked.length < totalLimit; i++) {
      if (usedIds.has(pool[i].id)) continue;
      picked.push(pool[i]);
      usedIds.add(pool[i].id);
    }
  }
  // 第二轮：未满 totalLimit 时轮询补齐
  let added = true;
  const cursors = new Map(SINGLE_SLOTS.map(s => [s, baseQuota]));
  while (picked.length < totalLimit && added) {
    added = false;
    for (const slot of SINGLE_SLOTS) {
      if (picked.length >= totalLimit) break;
      const pool = bySlot.get(slot) || [];
      let idx = cursors.get(slot) || 0;
      while (idx < pool.length && usedIds.has(pool[idx].id)) idx++;
      cursors.set(slot, idx + 1);
      if (idx < pool.length) {
        picked.push(pool[idx]);
        usedIds.add(pool[idx].id);
        added = true;
      }
    }
  }
  return picked;
}

async function computeDominantHex(buffer, fallback = '#F5D8E6') {
  try {
    const { data, info } = await sharp(buffer)
      .resize(16, 16, { fit: 'cover' })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    let rSum = 0; let gSum = 0; let bSum = 0; let cnt = 0;
    for (let i = 0; i < info.width * info.height; i++) {
      const r = data[i * 3]; const g = data[i * 3 + 1]; const b = data[i * 3 + 2];
      // 跳过纯白影棚背景像素
      if (r >= 242 && g >= 242 && b >= 242) continue;
      rSum += r; gSum += g; bSum += b; cnt++;
    }
    if (!cnt) return fallback;
    const hex = [rSum, gSum, bSum]
      .map(v => Math.max(0, Math.min(255, Math.round(v / cnt))).toString(16).padStart(2, '0'))
      .join('');
    return `#${hex.toUpperCase()}`;
  } catch {
    return fallback;
  }
}

async function normalizeToWebp(buffer) {
  const normalized = await sharp(buffer)
    .resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 90 })
    .toBuffer();
  return normalized;
}

async function fetchJson(url, headers = {}) {
  const resp = await fetch(url, { headers, signal: AbortSignal.timeout(45_000) });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`HTTP ${resp.status} for ${url}: ${errText.slice(0, 120)}`);
  }
  return resp.json();
}

async function downloadFileTo(url, destPath, headers = {}) {
  const resp = await fetch(url, { headers, signal: AbortSignal.timeout(180_000) });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} downloading ${url}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  mkdirSync(path.dirname(destPath), { recursive: true });
  writeFileSync(destPath, buf);
  return destPath;
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => next()));
  return results;
}

function summarizeSlots(items) {
  const counts = {};
  for (const s of SINGLE_SLOTS) counts[s] = 0;
  for (const it of items) counts[it.slot] = (counts[it.slot] || 0) + 1;
  return counts;
}

// ─── 数据源 1：Garments2Look（本地目录 / HF_TOKEN / MODELSCOPE_TOKEN）──────────
function buildGarments2LookDownloadMeta() {
  const hfToken = String(process.env.HF_TOKEN || '').trim();
  const msToken = String(process.env.MODELSCOPE_TOKEN || '').trim();
  if (hfToken) {
    return {
      provider: 'huggingface',
      headers: { Authorization: `Bearer ${hfToken}` },
      urlFor: rel => `https://huggingface.co/datasets/ArtmeScienceLab/Garments2Look/resolve/main/${rel}`,
    };
  }
  if (msToken) {
    return {
      provider: 'modelscope',
      headers: { Authorization: `Bearer ${msToken}` },
      urlFor: rel => `https://www.modelscope.cn/datasets/JunyaoHu/Garments2Look/resolve/master/${rel}`,
    };
  }
  return null;
}

async function prepareGarments2LookCandidates(opts) {
  const cacheDir = opts.localDir
    ? path.resolve(opts.localDir)
    : path.resolve(process.cwd(), 'data', 'cache', 'garments2look');
  const dlMeta = buildGarments2LookDownloadMeta();

  if (!opts.localDir && !dlMeta) {
    throw new Error([
      'Garments2Look 数据集需要授权下载（HuggingFace Gated / ModelScope 鉴权）。可选任一方式：',
      '  1) 设置环境变量 HF_TOKEN=...（先在 huggingface.co/datasets/ArtmeScienceLab/Garments2Look 点同意协议）或 MODELSCOPE_TOKEN=...',
      '  2) 手动下载 polyvore_image_v1.0_2512.json 与 polyvore/images-00000.tar.gz 到本地目录后传 --local-dir <目录>',
      '  3) 直接使用免鉴权开源替代：node scripts/sync_garments2look_r2.mjs --source open --limit ' + opts.limit,
    ].join('\n'));
  }

  // 优先读取 polyvore_image_v1.0_2512.json（如本地仅有 mytheresa_image_v1.0_2512.json 亦兼容）
  let subset = 'polyvore';
  let imageJsonPath = path.join(cacheDir, 'polyvore_image_v1.0_2512.json');
  let tarPath = path.join(cacheDir, 'polyvore', 'images-00000.tar.gz');

  if (opts.localDir && !existsSync(imageJsonPath) && existsSync(path.join(cacheDir, 'mytheresa_image_v1.0_2512.json'))) {
    subset = 'mytheresa';
    imageJsonPath = path.join(cacheDir, 'mytheresa_image_v1.0_2512.json');
    tarPath = path.join(cacheDir, 'mytheresa', 'images-00000.tar.gz');
  }

  if (!existsSync(imageJsonPath)) {
    if (!dlMeta) throw new Error(`缺少 ${imageJsonPath}`);
    console.log(`📥 正在从 ${dlMeta.provider} 下载 ${subset}_image_v1.0_2512.json ...`);
    await downloadFileTo(dlMeta.urlFor(`${subset}_image_v1.0_2512.json`), imageJsonPath, dlMeta.headers);
  }

  if (!opts.dryRun && !existsSync(tarPath) && !existsSync(path.join(cacheDir, subset, 'images'))) {
    if (!dlMeta) throw new Error(`缺少 ${tarPath} 或已解压目录 ${path.join(cacheDir, subset, 'images')}`);
    console.log(`📦 正在从 ${dlMeta.provider} 下载 ${subset}/images-00000.tar.gz（仅拉取首个单品分片）...`);
    await downloadFileTo(dlMeta.urlFor(`${subset}/images-00000.tar.gz`), tarPath, dlMeta.headers);
  }

  const imageData = JSON.parse(readFileSync(imageJsonPath, 'utf8'));
  const hasExtractedDir = existsSync(path.join(cacheDir, subset, 'images'));
  let memberById = null;

  if (!hasExtractedDir && existsSync(tarPath)) {
    console.log('🔍 正在扫描压缩包内单品文件索引...');
    const listOut = execFileSync('tar', ['-tzf', tarPath], { maxBuffer: 64 * 1024 * 1024 }).toString('utf8');
    const tarMembers = listOut.split(/\r?\n/).filter(p => /\.(jpg|jpeg|png|webp)$/i.test(p));
    memberById = new Map();
    for (const m of tarMembers) {
      if (/\/men\/|\/boys?\/|\/kids?\//i.test(m)) continue;
      const base = path.basename(m).replace(/\.(jpg|jpeg|png|webp)$/i, '');
      const parentId = path.basename(path.dirname(m));
      if (!memberById.has(base)) memberById.set(base, m);
      if (subset === 'mytheresa' && !memberById.has(parentId)) memberById.set(parentId, m);
    }
  }

  const candidates = [];
  for (const [garmentId, info] of Object.entries(imageData)) {
    if (!info || typeof info !== 'object') continue;
    const rawGender = String(info.gender || '').toLowerCase();
    if (rawGender && !/women|female|unisex/.test(rawGender)) continue;
    const rawType = String(info.type || info.category || '').trim();
    const rawTitle = String(info.title || info.name || info.description || '').trim();
    const mapped = mapRawTypeToSlot(rawType, rawTitle);
    if (!mapped) continue;

    let localFile = null;
    let tarMember = null;
    if (hasExtractedDir) {
      const genderCandidates = ['women', 'unisex', 'unknown'];
      if (subset === 'polyvore') {
        for (const g of genderCandidates) {
          const p = path.join(cacheDir, 'polyvore', 'images', g, rawType, `${garmentId}.jpg`);
          if (existsSync(p)) { localFile = p; break; }
        }
      } else {
        const fullArr = info?.images?.product?.full || [];
        if (fullArr[0]) {
          const p = path.join(cacheDir, 'mytheresa', 'images', garmentId, fullArr[0]);
          if (existsSync(p)) localFile = p;
        }
      }
      if (!localFile) continue;
    } else if (memberById) {
      tarMember = memberById.get(garmentId) || null;
      if (!tarMember) continue;
    }

    const descEn = rawTitle || `${rawType} garment`;
    const colorGuess = guessColorZhAndSwatch(descEn);
    candidates.push({
      id: `g2l_${garmentId}`,
      rawId: garmentId,
      slot: mapped.slot,
      category: mapped.category,
      name: `[${mapped.category}] ${descEn}`.slice(0, 46),
      color: colorGuess.color,
      material: '',
      styleTags: ['单品', mapped.category, 'Garments2Look'],
      descZh: `${mapped.category}单品 · ${descEn}`.slice(0, 110),
      visualPrompt: `clean isolated ${rawType || mapped.slot}, ${descEn}, e-commerce studio white background, no person`.slice(0, 380),
      swatch: colorGuess.swatch,
      localFile,
      tarMember,
      tarPath,
    });
  }

  const selected = selectBalancedBySlot(candidates, opts.limit);
  if (!opts.dryRun && !hasExtractedDir && selected.some(s => s.tarMember)) {
    const tmpExtract = mkdtempSync(path.join(tmpdir(), 'g2l-extract-'));
    const membersToExtract = selected.map(s => s.tarMember).filter(Boolean);
    console.log(`📤 正在按需解压选中的 ${membersToExtract.length} 张单品图...`);
    execFileSync('tar', ['-xzf', tarPath, '-C', tmpExtract, ...membersToExtract], { maxBuffer: 16 * 1024 * 1024 });
    for (const s of selected) {
      if (s.tarMember) s.localFile = path.join(tmpExtract, s.tarMember);
    }
    selected._cleanupDir = tmpExtract;
  }
  return selected;
}

// ─── 数据源 2：免鉴权开源 HuggingFace 女装单品数据集 ──────────────────────────
function mapOpenArticleToSlot(articleType = '', subCategory = '') {
  const a = `${articleType || ''} ${subCategory || ''}`.toLowerCase();
  if (/dresses?|jumpsuit/.test(a)) return { slot: 'dress', category: '连衣裙' };
  if (/jackets?|coats?|blazers?|sweaters?|cardigan|shrug/.test(a)) return { slot: 'outerwear', category: '外套' };
  if (/skirts?|jeans|trousers|pants|shorts|capris|leggings|track pants/.test(a)) {
    return { slot: 'bottom', category: /skirt/.test(a) ? '半身裙' : '裤子' };
  }
  if (/shoes|heels|flats|sandals|flip flops|sneakers|boots|casual shoes|sports shoes|socks/.test(a)) {
    return { slot: 'shoes', category: /socks/.test(a) ? '袜子' : '鞋子' };
  }
  if (/handbags?|bags?|clutches|backpacks?|wallets?|duffel/.test(a)) {
    return { slot: 'bag', category: '包包' };
  }
  if (/sunglasses|watches|belts?|earrings?|necklace|bracelet|ring|scarves|caps|hats|jewellery|hair/.test(a)) {
    return { slot: 'accessory', category: '配饰' };
  }
  if (/tops?|shirts?|tshirts?|tunics?|kurtas?|sweatshirts?|camisoles?/.test(a)) {
    return { slot: 'top', category: '上衣' };
  }
  return null;
}

async function prepareOpenDatasetCandidates(opts) {
  console.log('📥 正在从免鉴权 HuggingFace Datasets Server 拉取单品元数据...');
  const candidates = [];

  // 1) 从 SaffalPoosh/VITON-HD-test 采样高分辨率纯白底上衣（384x512）
  const vitonData = await fetchJson(
    'https://datasets-server.huggingface.co/rows?dataset=SaffalPoosh%2FVITON-HD-test&config=default&split=train&offset=0&length=40',
  );
  for (const entry of (vitonData.rows || [])) {
    const r = entry.row || {};
    const imgUrl = r.cloth?.src;
    if (!imgUrl) continue;
    candidates.push({
      id: `open_viton_${entry.row_idx}`,
      slot: 'top',
      category: '上衣',
      name: `白底精选上衣 #${entry.row_idx + 1}`,
      color: '',
      material: '',
      styleTags: ['单品', '上衣', 'VITON-HD'],
      descZh: '纯白底高清女装上衣单品实图（适合叠穿与单部位换装）',
      visualPrompt: 'clean isolated women upper-body top garment on pure white studio background, no person',
      swatch: '#F5D8E6',
      imageUrl: imgUrl,
    });
  }

  // 2) 从 ashraq/fashion-product-images-small 采样 Women 跨 7 槽位单品（过滤掉 top 以优先保留更高清的 VITON 上衣，缺口再用其补齐）
  for (const offset of [0, 100, 200, 300, 400]) {
    const fpData = await fetchJson(
      `https://datasets-server.huggingface.co/rows?dataset=ashraq%2Ffashion-product-images-small&config=default&split=train&offset=${offset}&length=100`,
    );
    for (const entry of (fpData.rows || [])) {
      const r = entry.row || {};
      if (!/^women$/i.test(String(r.gender || '').trim())) continue;
      const mapped = mapOpenArticleToSlot(r.articleType, r.subCategory);
      if (!mapped || !r.image?.src) continue;
      const title = String(r.productDisplayName || r.articleType || 'Women garment').trim();
      if (/\b(kids?|baby|toddler|infant|girl'?s)\b/i.test(title)) continue;
      const baseColour = String(r.baseColour || '').trim();
      const colorInfo = guessColorZhAndSwatch(`${baseColour} ${title}`);
      candidates.push({
        id: `open_fpi_${r.id || entry.row_idx}`,
        slot: mapped.slot,
        category: mapped.category,
        name: `[${mapped.category}] ${title}`.slice(0, 46),
        color: colorInfo.color || baseColour.slice(0, 16),
        material: '',
        styleTags: ['单品', mapped.category, r.season || '四季'].filter(Boolean).slice(0, 4),
        descZh: `${mapped.category}单品 · ${title}`.slice(0, 110),
        visualPrompt: `clean isolated ${baseColour} ${r.articleType || mapped.slot}, ${title}, e-commerce studio white background, no person`.slice(0, 380),
        swatch: colorInfo.swatch,
        imageUrl: r.image.src,
      });
    }
  }

  return selectBalancedBySlot(candidates, opts.limit);
}

// ─── 数据源 3：Marqo/polyvore 免鉴权白底单品（春夏补充主力）──────────────────
const POLYVORE_SLOT_CAT_ZH = {
  outerwear: '轻薄外套',
  top: '春夏上衣',
  bottom: '裙裤下装',
  dress: '连衣裙',
  shoes: '鞋履',
  bag: '包包',
  accessory: '配饰',
};

function mapPolyvoreItemToSlot(cat = '', text = '') {
  const mapped = mapRawTypeToSlot(cat, text);
  if (mapped) return mapped;
  const c = String(cat || '').toLowerCase();
  if (/cardigan|blazer|jacket/.test(c)) return { slot: 'outerwear', category: '外套' };
  if (/blouse|t-shirt|tank|top/.test(c)) return { slot: 'top', category: '上衣' };
  if (/skirt|short|pant|jean/.test(c)) return { slot: 'bottom', category: /skirt/.test(c) ? '半身裙' : '短裤' };
  if (/dress/.test(c)) return { slot: 'dress', category: '连衣裙' };
  if (/sandal|flat|sneaker|shoe/.test(c)) return { slot: 'shoes', category: '鞋子' };
  if (/bag|tote|clutch/.test(c)) return { slot: 'bag', category: '包包' };
  if (/sunglass|hat|earring|necklace|hair|scarf/.test(c)) return { slot: 'accessory', category: '配饰' };
  return null;
}

async function fetchPolyvoreImageWithRefresh(item) {
  if (item.imageUrl) {
    try {
      const r = await fetch(item.imageUrl, { signal: AbortSignal.timeout(30_000) });
      if (r.ok) return Buffer.from(await r.arrayBuffer());
    } catch { /* fall through to refresh url */ }
  }
  if (Number.isFinite(item.rowIdx)) {
    const meta = await fetchJson(
      `https://datasets-server.huggingface.co/rows?dataset=Marqo%2Fpolyvore&config=default&split=data&offset=${item.rowIdx}&length=1`,
    );
    const freshUrl = meta?.rows?.[0]?.row?.image?.src;
    if (freshUrl) {
      const r2 = await fetch(freshUrl, { signal: AbortSignal.timeout(30_000) });
      if (!r2.ok) throw new Error(`HTTP ${r2.status} on refreshed polyvore image`);
      return Buffer.from(await r2.arrayBuffer());
    }
  }
  throw new Error('unable to fetch polyvore image');
}

async function hasTransparentCorners(pngBuf) {
  try {
    const { data, info } = await sharp(pngBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const { width, height } = info;
    const corners = [0, width - 1, (height - 1) * width, (height - 1) * width + width - 1];
    let transparent = 0;
    for (const idx of corners) {
      if (data[idx * 4 + 3] < 32) transparent++;
    }
    return transparent >= 2;
  } catch {
    return false;
  }
}

async function preparePolyvoreCandidates(opts) {
  let rawEntries = [];
  if (opts.manifest) {
    const payload = JSON.parse(readFileSync(opts.manifest, 'utf8'));
    if (Array.isArray(payload)) {
      rawEntries = payload;
    } else if (payload && typeof payload === 'object') {
      for (const [slotKey, arr] of Object.entries(payload)) {
        if (!Array.isArray(arr)) continue;
        for (const it of arr) rawEntries.push({ ...it, slot: it.slot || slotKey });
      }
    }
  } else {
    console.log('📥 正在从 HuggingFace Datasets Server 拉取 Marqo/polyvore 单品...');
    for (let offset = 0; offset < 1200; offset += 100) {
      const data = await fetchJson(
        `https://datasets-server.huggingface.co/rows?dataset=Marqo%2Fpolyvore&config=default&split=data&offset=${offset}&length=100`,
      );
      for (const entry of (data.rows || [])) {
        if (entry.row) rawEntries.push({ rowIdx: entry.row_idx, ...entry.row });
      }
    }
  }

  const candidates = [];
  for (const r of rawEntries) {
    const itemId = String(r.item_ID || r.id || '').replace(/^pv_/, '').trim();
    if (!itemId) continue;
    if (opts.ids.length && !opts.ids.includes(itemId)) continue;
    if (opts.exclude.has(itemId)) continue;

    const text = String(r.text || r.visualPrompt || '').trim();
    const mapped = r.slot && SINGLE_SLOTS.includes(r.slot)
      ? { slot: r.slot, category: r.categoryZh || POLYVORE_SLOT_CAT_ZH[r.slot] || '单品' }
      : mapPolyvoreItemToSlot(r.category, text);
    if (!mapped) continue;

    const colorInfo = guessColorZhAndSwatch(text);
    const displayName = String(r.nameZh || r.name || `[${mapped.category}] ${text}`).trim().slice(0, 46);
    candidates.push({
      id: `pv_${itemId}`,
      rawId: itemId,
      rowIdx: r.rowIdx ?? r.idx,
      slot: mapped.slot,
      category: mapped.category,
      name: displayName,
      color: colorInfo.color || '',
      material: '',
      styleTags: ['单品', '春夏', mapped.category, r.category].filter(Boolean).slice(0, 5),
      descZh: String(r.descZh || `${mapped.category} · ${text}`).slice(0, 110),
      visualPrompt: `clean isolated ${text}, ${r.category || mapped.slot}, e-commerce studio white background, no person`.slice(0, 380),
      swatch: colorInfo.swatch,
      imageUrl: r.src || r.imageUrl || r.image?.src || '',
    });
  }

  if (opts.manifest && !opts.ids.length) {
    return candidates.slice(0, opts.limit);
  }
  return selectBalancedBySlot(candidates, opts.limit);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  console.log(`👗 方案 A 单品同步启动 source=${opts.source} limit=${opts.limit} dryRun=${opts.dryRun}`);

  const selected = opts.source === 'open'
    ? await prepareOpenDatasetCandidates(opts)
    : opts.source === 'polyvore'
      ? await preparePolyvoreCandidates(opts)
      : await prepareGarments2LookCandidates(opts);

  const slotCounts = summarizeSlots(selected);
  console.log(`✓ 已筛选出 ${selected.length} 件单品，槽位分布:`, slotCounts);

  if (opts.dryRun) {
    console.log('\n📋 [Dry Run 预览前 10 件]：');
    for (const item of selected.slice(0, 10)) {
      console.log(`  - ${item.id} [${item.slot}/${item.category}] ${item.name} | swatch=${item.swatch}`);
    }
    return;
  }

  if (!selected.length) {
    console.log('⚠️ 未找到可导入的单品，提前结束。');
    return;
  }

  const storageStatus = getStorageStatus();
  console.log(`💾 存储模式: ${storageStatus.driver}${storageStatus.bucket ? ` (${storageStatus.bucket})` : ''}`);

  let okCount = 0;
  let failCount = 0;
  const isPolyvore = opts.source === 'polyvore';
  const imported = (await runPool(selected, CONCURRENCY, async (item, idx) => {
    try {
      let rawBuf;
      if (item.localFile) {
        rawBuf = readFileSync(item.localFile);
      } else if (isPolyvore) {
        rawBuf = await fetchPolyvoreImageWithRefresh(item);
      } else if (item.imageUrl) {
        const resp = await fetch(item.imageUrl, { signal: AbortSignal.timeout(30_000) });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        rawBuf = Buffer.from(await resp.arrayBuffer());
      } else {
        throw new Error('missing image source');
      }

      let finalBuf;
      let contentType;
      let ext;
      let extractedMode = 'raw';
      if (isPolyvore) {
        finalBuf = await removeWhiteBackgroundToTransparentPng(rawBuf);
        contentType = 'image/png';
        ext = 'png';
        extractedMode = (await hasTransparentCorners(finalBuf)) ? 'flatlay' : 'raw';
      } else {
        finalBuf = await normalizeToWebp(rawBuf);
        contentType = 'image/webp';
        ext = 'webp';
      }
      const swatch = await computeDominantHex(finalBuf, item.swatch);
      const subdir = opts.source === 'open' ? 'open_garments' : isPolyvore ? 'polyvore_ss' : 'garments2look';
      const key = `presets/${subdir}/${item.slot}/${item.id}.${ext}`;
      const stored = await storeAssetBuffer(key, finalBuf, { contentType });
      okCount++;
      if (okCount % 10 === 0 || idx === selected.length - 1) {
        process.stdout.write(`\r  上传处理进度: ${okCount}/${selected.length} (失败 ${failCount})`);
      }
      return {
        ...item,
        swatch,
        imageRef: stored.imageRef,
        publicUrl: stored.publicUrl,
        extractedMode,
      };
    } catch {
      failCount++;
      return null;
    }
  })).filter(Boolean);
  console.log(`\n✓ 图片上传完成: 成功 ${okCount}，失败 ${failCount}`);

  if (selected._cleanupDir) {
    rmSync(selected._cleanupDir, { recursive: true, force: true });
  }

  if (!opts.skipDb && imported.length) {
    const db = getDb();
    const upsertPreset = db.prepare(`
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
        public_url = excluded.public_url,
        extracted_mode = excluded.extracted_mode
    `);
    db.transaction(() => {
      for (const it of imported) {
        upsertPreset.run(
          it.id,
          it.slot,
          it.category,
          it.name,
          it.color || '',
          it.material || '',
          JSON.stringify(it.styleTags || []),
          it.descZh || '',
          it.visualPrompt,
          it.swatch || '#F5D8E6',
          it.imageRef,
          it.publicUrl || null,
          it.extractedMode || 'raw',
        );
      }
    })();
    console.log(`✓ 已幂等写入本地 SQLite custom_outfit_presets 表: ${imported.length} 件单品`);
  }

  if (isPolyvore && isR2Configured() && imported.length) {
    try {
      const r2Cfg = getR2Config();
      const catalogRows = !opts.skipDb
        ? getDb().prepare("SELECT * FROM custom_outfit_presets WHERE id LIKE 'pv_%' ORDER BY rowid ASC").all()
        : imported;
      await r2PutObject(
        'catalog/polyvore_spring_summer_presets.json',
        Buffer.from(JSON.stringify({ updated_at: new Date().toISOString(), count: catalogRows.length, items: catalogRows }, null, 2), 'utf8'),
        'application/json; charset=utf-8',
        r2Cfg,
      );
      console.log(`✓ 已更新 R2 春夏目录: catalog/polyvore_spring_summer_presets.json (${catalogRows.length} 件)`);
    } catch (e) {
      console.warn(`⚠️ 上传 R2 春夏目录失败（不影响单品入库）: ${e?.message || e}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('❌ 同步失败:\n' + (err?.message || err));
    process.exit(1);
  });
}
