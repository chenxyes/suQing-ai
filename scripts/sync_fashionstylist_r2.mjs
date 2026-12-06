#!/usr/bin/env node
/**
 * 方案 B1：FashionStylist 中文淘宝/天猫女装单品词库 + AI 生成纯白/透明底平铺图。
 *
 * 默认安全模式（防止误批量烧图）：
 *   - 默认仅选 2 件（--limit 2），且为预览模式（输出到本地 data/preview_fashionstylist/，不写 R2/SQLite）
 *   - 确认效果满意后再显式传 --limit 35 --commit 正式入库
 *
 * 用法：
 *   node scripts/sync_fashionstylist_r2.mjs --limit 2 --dry-run
 *   node scripts/sync_fashionstylist_r2.mjs --limit 2 --preview-only --ids p2,p4
 *   node scripts/sync_fashionstylist_r2.mjs --limit 35 --commit
 */
import 'dotenv/config';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getDb } from '../src/db.mjs';
import { storeAssetBuffer, getStorageStatus, r2PutObject, getR2Config, isR2Configured } from '../src/storage.mjs';
import { generateStandaloneFlatlayImage } from '../src/garment_extractor.mjs';
import { getActiveImageProvider } from '../src/providers/image.mjs';

const RAW_BASE = 'https://raw.githubusercontent.com/recsys-benchmark/FashionStylist/main/Dataset/Female';
const SINGLE_SLOTS = ['outerwear', 'top', 'bottom', 'dress', 'shoes', 'bag', 'accessory'];

function parseArgs(argv) {
  const opts = {
    limit: 2,
    previewOnly: true,
    commit: false,
    dryRun: false,
    skipDb: false,
    force: false,
    concurrency: 3,
    ids: [],
    localDir: '',
    outDir: path.resolve(process.cwd(), 'data', 'preview_fashionstylist'),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--skip-db') opts.skipDb = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--preview-only') { opts.previewOnly = true; opts.commit = false; }
    else if (a === '--commit') { opts.commit = true; opts.previewOnly = false; }
    else if (a === '--concurrency' && argv[i + 1] !== undefined) {
      const c = Number(argv[++i]);
      if (Number.isFinite(c) && c >= 1) opts.concurrency = Math.min(5, Math.floor(c));
    } else if (a === '--local-dir' && argv[i + 1] !== undefined) opts.localDir = String(argv[++i]).trim();
    else if (a === '--out-dir' && argv[i + 1] !== undefined) opts.outDir = path.resolve(String(argv[++i]).trim());
    else if (a === '--ids' && argv[i + 1] !== undefined) {
      opts.ids = String(argv[++i]).split(',').map(s => s.trim()).filter(Boolean);
    } else if (a === '--limit' && argv[i + 1] !== undefined) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) opts.limit = Math.floor(n);
    }
  }
  if (opts.ids.length > 0 && !argv.includes('--limit')) {
    opts.limit = opts.ids.length;
  }
  return opts;
}

/**
 * 完整 RFC-4180 CSV 解析器：兼容 UTF-8 BOM、CRLF/LF 以及带引号和字段内逗号的文本。
 */
export function parseCsv(rawText) {
  const text = String(rawText || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(cell);
      if (row.some(c => c !== '')) rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      if (row.some(c => c !== '')) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    if (row.some(c => c !== '')) rows.push(row);
  }
  if (!rows.length) return [];
  const headers = rows[0].map(h => h.trim());
  return rows.slice(1).map((cols) => {
    const obj = {};
    for (let i = 0; i < headers.length; i++) {
      obj[headers[i]] = String(cols[i] ?? '').trim();
    }
    return obj;
  });
}

function mapCategoryToSlot(enCat = '', zhTitle = '') {
  const c = String(enCat || '').trim().toLowerCase();
  if (c === 'outerwear') return { slot: 'outerwear', categoryZh: '外套' };
  if (c === 'inner_top' || c === 'mid_layer_top') return { slot: 'top', categoryZh: '上衣' };
  if (c === 'onepiece') return { slot: 'dress', categoryZh: '连衣裙' };
  if (c === 'bottom') {
    return {
      slot: 'bottom',
      categoryZh: /裙/u.test(zhTitle) ? '半身裙' : '裤子',
    };
  }
  if (c === 'shoes') return { slot: 'shoes', categoryZh: /袜/u.test(zhTitle) ? '袜子' : '鞋子' };
  if (c === 'bag') return { slot: 'bag', categoryZh: '包包' };
  if (c === 'accessory') return { slot: 'accessory', categoryZh: '配饰' };
  return { slot: 'top', categoryZh: '上衣' };
}

function guessSwatchFromColor(zhColor = '', enColor = '') {
  const s = `${zhColor || ''} ${enColor || ''}`.toLowerCase();
  if (/黑|black|charcoal/.test(s)) return '#26272D';
  if (/白|奶|米|ivory|cream|white|off-white/.test(s)) return '#F7F4EE';
  if (/粉|玫|pink|rose/.test(s)) return '#F5B8D0';
  if (/红|酒红|brick|red|burgundy|wine/.test(s)) return '#C6455A';
  if (/藏青|深蓝|navy/.test(s)) return '#2A3B5C';
  if (/蓝|牛仔|blue|denim/.test(s)) return '#8AAED6';
  if (/驼|棕|卡其|咖|燕麦|beige|camel|brown|khaki|coffee/.test(s)) return '#C9A27B';
  if (/绿|薄荷|olive|green|mint/.test(s)) return '#7FA88A';
  if (/紫|香芋|purple|lavender/.test(s)) return '#B49AD8';
  if (/黄|鹅黄|yellow|mustard/.test(s)) return '#E8C972';
  if (/灰|gray|grey/.test(s)) return '#9CA3AF';
  return '#F5D8E6';
}

async function loadCsvFile(filename, localDir) {
  if (localDir) {
    const p = path.join(localDir, filename);
    if (existsSync(p)) return readFileSync(p, 'utf8');
  }
  const url = `${RAW_BASE}/${encodeURIComponent(filename)}`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!resp.ok) throw new Error(`拉取 ${filename} 失败: HTTP ${resp.status}`);
  return resp.text();
}

export async function loadFashionStylistFemaleCatalog(localDir = '') {
  const [zhCsv, enCsv, lookCsv] = await Promise.all([
    loadCsvFile('label(p1-2406).csv', localDir),
    loadCsvFile('label_en.csv', localDir),
    loadCsvFile('look(b1-500).csv', localDir),
  ]);
  const zhRows = parseCsv(zhCsv);
  const enRows = parseCsv(enCsv);
  const lookRows = parseCsv(lookCsv);

  const enById = new Map(enRows.map(r => [r.itemID, r]));
  const metaByItemId = new Map();
  for (const lk of lookRows) {
    const ids = String(lk.items || '').split(',').map(s => s.trim()).filter(Boolean);
    for (const id of ids) {
      if (!metaByItemId.has(id)) metaByItemId.set(id, { seasons: new Set(), occasions: new Set() });
      const entry = metaByItemId.get(id);
      if (lk.season) entry.seasons.add(lk.season);
      if (lk.occasion) {
        for (const occ of lk.occasion.split('/').map(s => s.trim()).filter(Boolean)) {
          entry.occasions.add(occ);
        }
      }
    }
  }

  const merged = [];
  for (const zh of zhRows) {
    const en = enById.get(zh.itemID);
    if (!zh.itemID || !en) continue;
    const { slot, categoryZh } = mapCategoryToSlot(en.category, zh.title);
    const lkMeta = metaByItemId.get(zh.itemID);
    const seasons = lkMeta ? [...lkMeta.seasons] : [];
    const occasions = lkMeta ? [...lkMeta.occasions] : [];
    const styleTags = [...new Set([categoryZh, ...seasons, ...occasions].filter(Boolean))].slice(0, 6);
    const descZh = [zh.outline, zh.pattern, zh.detail]
      .map(s => String(s || '').trim())
      .filter(s => s && !/^(?:无额外装饰|无装饰)$/u.test(s))
      .filter((v, i, a) => v !== zh.title && a.indexOf(v) === i)
      .join(' · ')
      .slice(0, 120) || String(zh.outline || zh.title || '').slice(0, 120);
    const nonBodySlot = slot === 'bag' || slot === 'shoes' || slot === 'accessory';
    const rawPromptParts = [
      en.title,
      en.color,
      en.materials,
      en.outline,
      en.pattern,
      en.detail,
    ].flatMap(part => String(part || '').split(',').map(s => s.trim()).filter(Boolean));
    const seenPromptParts = new Set();
    const dedupedPromptParts = [];
    for (const part of rawPromptParts) {
      const key = part.toLowerCase();
      if (key === 'no extra embellishment' || key === 'none') continue;
      if (nonBodySlot && /\bbodycon\b/.test(key)) continue;
      if (seenPromptParts.has(key)) continue;
      seenPromptParts.add(key);
      dedupedPromptParts.push(part);
    }
    const visualPrompt = dedupedPromptParts.join(', ').slice(0, 380);

    merged.push({
      id: `fs_${zh.itemID}`,
      itemId: zh.itemID,
      slot,
      category: categoryZh,
      name: String(zh.title || en.title || zh.itemID).slice(0, 48),
      color: String(zh.color || '').slice(0, 20),
      material: String(zh.materials || '').slice(0, 20),
      styleTags,
      descZh,
      visualPrompt,
      swatch: guessSwatchFromColor(zh.color, en.color),
      enCategory: en.category,
    });
  }
  return merged;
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

async function withRetries(fn, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1) {
        const delayMs = i === 0 ? 2000 : 5000;
        await new Promise(res => setTimeout(res, delayMs));
      }
    }
  }
  throw lastErr;
}

function selectItems(catalog, opts) {
  if (opts.ids.length) {
    const byRawId = new Map(catalog.map(c => [c.itemId, c]));
    const picked = [];
    for (const id of opts.ids) {
      const cleanId = id.replace(/^fs_/, '');
      const hit = byRawId.get(cleanId);
      if (hit) picked.push(hit);
    }
    return picked.slice(0, opts.limit);
  }
  // 跨 7 个单品槽位均衡抽样
  const bySlot = new Map(SINGLE_SLOTS.map(s => [s, []]));
  for (const item of catalog) {
    if (bySlot.has(item.slot)) bySlot.get(item.slot).push(item);
  }
  const picked = [];
  const cursors = new Map(SINGLE_SLOTS.map(s => [s, 0]));
  while (picked.length < opts.limit) {
    let progressed = false;
    for (const slot of SINGLE_SLOTS) {
      if (picked.length >= opts.limit) break;
      const arr = bySlot.get(slot) || [];
      const idx = cursors.get(slot) || 0;
      if (idx < arr.length) {
        picked.push(arr[idx]);
        cursors.set(slot, idx + 1);
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return picked;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const modeLabel = opts.dryRun ? 'dry-run' : (opts.commit ? 'commit' : 'preview-only');
  console.log(`🛍️ 方案 B1 (FashionStylist) 启动 mode=${modeLabel} limit=${opts.limit}`);

  const catalog = await loadFashionStylistFemaleCatalog(opts.localDir);
  const selected = selectItems(catalog, opts);
  console.log(`✓ 已载入女装词库 ${catalog.length} 条，本次选中 ${selected.length} 件：`);
  for (const item of selected) {
    console.log(`  - ${item.itemId} -> [${item.slot}/${item.category}] ${item.name} | 色卡=${item.swatch} | tags=${item.styleTags.join('/')}`);
  }

  if (opts.dryRun) {
    console.log('\n📝 [Dry Run 英文生图 Prompt 预览]：');
    for (const item of selected) {
      console.log(`  [${item.itemId}] ${item.visualPrompt}`);
    }
    return;
  }

  const imgProvider = getActiveImageProvider();
  if (!imgProvider.configured) {
    console.error('❌ 当前环境未配置可用生图模型（IMAGE_PROVIDER / IMAGE_API_KEY / IMAGE_BASE_URL 等），无法生成平铺预览图。');
    console.error('   请确认 .env 已配置后再运行：node scripts/sync_fashionstylist_r2.mjs --limit 2 --preview-only --ids p2,p4');
    process.exit(2);
  }

  if (opts.previewOnly) {
    mkdirSync(opts.outDir, { recursive: true });
    const manifest = [];
    for (const item of selected) {
      console.log(`🎨 正在生成平铺预览图 [${item.itemId}] ${item.name} (model=${process.env.GARMENT_EXTRACT_MODEL || imgProvider.model || 'default'})...`);
      const flat = await generateStandaloneFlatlayImage(item);
      const outPath = path.join(opts.outDir, `${item.itemId}.${flat.ext || 'png'}`);
      writeFileSync(outPath, flat.buffer);
      manifest.push({
        id: item.id,
        itemId: item.itemId,
        slot: item.slot,
        category: item.category,
        name: item.name,
        color: item.color,
        material: item.material,
        styleTags: item.styleTags,
        descZh: item.descZh,
        visualPrompt: item.visualPrompt,
        swatch: item.swatch,
        modelUsed: flat.modelUsed,
        transparent: flat.transparent,
        previewFile: outPath,
      });
      console.log(`  ✓ 已保存预览图: ${outPath} (transparent=${flat.transparent})`);
    }
    const manifestPath = path.join(opts.outDir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify({ generated_at: new Date().toISOString(), items: manifest }, null, 2), 'utf8');
    console.log(`🎉 预览完成（未写入 R2 / SQLite），清单已保存: ${manifestPath}`);
    return;
  }

  // --commit：正式生成并写入 R2/本地存储 + SQLite custom_outfit_presets
  const storageStatus = getStorageStatus();
  console.log(`💾 正式入库模式 storage=${storageStatus.driver}${storageStatus.bucket ? ` (${storageStatus.bucket})` : ''} concurrency=${opts.concurrency} force=${opts.force}`);
  const db = opts.skipDb ? null : getDb();
  const existingIds = new Set(
    db && !opts.force
      ? db.prepare("SELECT id FROM custom_outfit_presets WHERE id LIKE 'fs_%'").all().map(r => r.id)
      : [],
  );
  const todo = selected.filter(item => !existingIds.has(item.id));
  const skippedCount = selected.length - todo.length;
  if (skippedCount > 0) {
    console.log(`⏭️ 已跳过库内已存在的 ${skippedCount} 件，本次待生成 ${todo.length} 件`);
  }

  const upsertPreset = db
    ? db.prepare(`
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
    `)
    : null;

  let saved = 0;
  let failed = 0;
  const failures = [];
  const uploadedManifest = [];

  await runPool(todo, opts.concurrency, async (item) => {
    try {
      const { flat, stored } = await withRetries(async () => {
        const genOut = await generateStandaloneFlatlayImage(item);
        const key = `presets/fashionstylist/${item.slot}/${item.id}.${genOut.ext || 'png'}`;
        const st = await storeAssetBuffer(key, genOut.buffer, { contentType: genOut.contentType || 'image/png' });
        return { flat: genOut, stored: st };
      }, 3);

      if (upsertPreset) {
        upsertPreset.run(
          item.id,
          item.slot,
          item.category,
          item.name,
          item.color,
          item.material,
          JSON.stringify(item.styleTags),
          item.descZh,
          item.visualPrompt,
          item.swatch,
          stored.imageRef,
          stored.publicUrl || null,
          'flatlay',
        );
      }
      uploadedManifest.push({
        id: item.id,
        slot: item.slot,
        category: item.category,
        name: item.name,
        color: item.color,
        material: item.material,
        styleTags: item.styleTags,
        descZh: item.descZh,
        visualPrompt: item.visualPrompt,
        swatch: item.swatch,
        imageRef: stored.imageRef,
        publicUrl: stored.publicUrl || null,
        extractedMode: 'flatlay',
        transparent: flat.transparent,
      });
      saved++;
      console.log(`  ✓ [完成 ${saved + failed}/${todo.length}] ${item.id} (${item.slot}) ${item.name} -> ${stored.publicUrl || stored.imageRef}`);
    } catch (e) {
      failed++;
      failures.push({ id: item.itemId, name: item.name, error: e?.message || String(e) });
      console.warn(`  ⚠️ [失败 ${saved + failed}/${todo.length}] ${item.id} ${item.name}: ${e?.message || e}`);
    }
  });

  if (isR2Configured() && (saved > 0 || (db && existingIds.size > 0))) {
    try {
      const r2Cfg = getR2Config();
      const catalogRows = db
        ? db.prepare("SELECT * FROM custom_outfit_presets WHERE id LIKE 'fs_%' ORDER BY rowid ASC").all()
        : uploadedManifest;
      await r2PutObject(
        'catalog/fashionstylist_presets.json',
        Buffer.from(JSON.stringify({ updated_at: new Date().toISOString(), count: catalogRows.length, items: catalogRows }, null, 2), 'utf8'),
        'application/json; charset=utf-8',
        r2Cfg,
      );
      console.log(`✓ 已更新 R2 词库目录: catalog/fashionstylist_presets.json (${catalogRows.length} 件)`);
    } catch (e) {
      console.warn(`⚠️ 上传 R2 catalog JSON 失败（不影响单品入库）: ${e?.message || e}`);
    }
  }

  console.log(`🎉 方案 B1 批量入库结束: 新入库 ${saved} 件，跳过已存在 ${skippedCount} 件，失败 ${failed} 件`);
  if (failures.length) {
    console.log('❌ 失败明细:', failures);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('❌ 执行失败:', err?.message || err);
    process.exit(1);
  });
}
