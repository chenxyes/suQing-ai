/**
 * 表情包管理器
 *
 * 读取 assets/stickers/manifest.json，按 tag/emotion 查图。
 * 启动时一次加载，文件变更需要 systemctl restart 才会重读。
  *
 * Copyright (c) 2026 溪语 AI Contributors. MIT License.
 */

import { readFileSync, existsSync, mkdirSync, copyFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './logger.mjs';

const LEGACY_STICKERS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'assets',
  'stickers',
);

/**
 * 解析可写表情包目录：
 *  1. 显式 STICKERS_DIR 环境变量优先；
 *  2. 容器环境设置了 XIYU_DATA_DIR 时落盘到 ${XIYU_DATA_DIR}/stickers（持久化卷，避免 /app 只读 EACCES 与重建丢失）；
 *  3. 本地开发默认沿用 assets/stickers。
 */
export function resolveStickersDir() {
  if (process.env.STICKERS_DIR && String(process.env.STICKERS_DIR).trim()) {
    return path.resolve(String(process.env.STICKERS_DIR).trim());
  }
  if (process.env.XIYU_DATA_DIR && String(process.env.XIYU_DATA_DIR).trim()) {
    return path.join(path.resolve(String(process.env.XIYU_DATA_DIR).trim()), 'stickers');
  }
  return LEGACY_STICKERS_DIR;
}

/**
 * 若启用了 XIYU_DATA_DIR/stickers 但尚未初始化 manifest.json，
 * 自动从内置只读 assets/stickers 拷贝存量表情包到持久化数据目录（幂等 fail-open）。
 */
export function seedLegacyStickersIfNeeded() {
  const targetDir = resolveStickersDir();
  if (targetDir === LEGACY_STICKERS_DIR) return targetDir;
  const targetManifest = path.join(targetDir, 'manifest.json');
  const legacyManifest = path.join(LEGACY_STICKERS_DIR, 'manifest.json');
  if (existsSync(targetManifest) || !existsSync(legacyManifest)) return targetDir;
  try {
    mkdirSync(targetDir, { recursive: true });
    for (const entry of readdirSync(LEGACY_STICKERS_DIR, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const src = path.join(LEGACY_STICKERS_DIR, entry.name);
      const dst = path.join(targetDir, entry.name);
      if (!existsSync(dst)) copyFileSync(src, dst);
    }
    log('info', `[Stickers] seeded legacy stickers into ${targetDir}`);
  } catch (e) {
    log('warn', `[Stickers] seed legacy stickers failed: ${e.message}`);
  }
  return targetDir;
}

let cache = null;

function loadManifest() {
  const stickersDir = seedLegacyStickersIfNeeded();
  const manifestPath = path.join(stickersDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    log('info', '[Stickers] Sticker manifest not found, sticker replies disabled.');
    return { stickers: [], byTag: new Map(), stickersDir };
  }
  try {
    const raw = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    const list = Array.isArray(raw.stickers) ? raw.stickers : [];
    let disabledCount = 0;
    const filtered = list.filter(s => {
      if (!s?.file) return false;
      // v1.10.25: 支持 disabled:true 跳过不合人设的 sticker（如儿童形象 BQB
      // 被 16 岁高中生人设 [STICKER:shy] 选中显然别扭）。manifest 里给整组
      // 加 "disabled": true 即可全跳。
      if (s.disabled === true) { disabledCount++; return false; }
      const full = path.join(stickersDir, s.file);
      const ok = existsSync(full);
      if (!ok) log('warn', `[Stickers] missing file: ${s.file}`);
      return ok;
    });
    const byTag = new Map();
    for (const s of filtered) {
      const tags = [
        ...(Array.isArray(s.tags) ? s.tags : []),
        s.emotion,
      ].filter(Boolean).map(t => String(t).toLowerCase());
      for (const tag of tags) {
        if (!byTag.has(tag)) byTag.set(tag, []);
        byTag.get(tag).push(s);
      }
    }
    log('info', `[Stickers] loaded count=${filtered.length} tags=${byTag.size} disabled=${disabledCount} dir=${stickersDir}`);
    return { stickers: filtered, byTag, stickersDir };
  } catch (err) {
    log('warn', `[Stickers] manifest 解析失败: ${err.message}`);
    return { stickers: [], byTag: new Map(), stickersDir };
  }
}

function getCache() {
  if (!cache) cache = loadManifest();
  return cache;
}

export function reloadStickers() {
  cache = loadManifest();
  return cache;
}

export function hasStickers() {
  return getCache().stickers.length > 0;
}

export function listAvailableTags(maxTags = 30) {
  const { byTag } = getCache();
  return [...byTag.keys()].slice(0, maxTags);
}

/**
 * 按 tag 挑一张。多个匹配时随机选。找不到返回 null。
 */
export function pickSticker(tag) {
  if (!tag) return null;
  const { byTag, stickersDir } = getCache();
  const key = String(tag).toLowerCase().trim();
  let pool = byTag.get(key) || [];
  // 退一步：模糊匹配（tag 包含关系）
  if (pool.length === 0) {
    for (const [k, list] of byTag.entries()) {
      if (k.includes(key) || key.includes(k)) {
        pool = pool.concat(list);
      }
    }
  }
  if (pool.length === 0) return null;
  const picked = pool[Math.floor(Math.random() * pool.length)];
  return {
    id: picked.id,
    file: picked.file,
    fullPath: path.join(stickersDir || resolveStickersDir(), picked.file),
    publicUrl: picked.public_url || null,
    tags: picked.tags || [],
    emotion: picked.emotion || null,
    description: picked.description || null,
  };
}

/**
 * 从 AI 回复里抽取 [STICKER:tag] 标记。
 * 返回 { text: 剥离后的纯文本, stickers: [{tag, picked}] }
 * 同时支持中文中括号【STICKER:xx】。
 */
const STICKER_RE = /[\[【]STICKER:\s*([\w\-\u4e00-\u9fa5]+)\s*[\]】]/gi;

export function parseStickerMarkers(reply) {
  if (typeof reply !== 'string' || !reply) return { text: reply || '', stickers: [], missingTags: [] };
  const stickers = [];
  const missingTags = [];
  const text = reply.replace(STICKER_RE, (_, tag) => {
    const cleanTag = String(tag || '').trim().toLowerCase();
    const picked = pickSticker(cleanTag);
    if (picked) {
      stickers.push({ tag: cleanTag, picked });
    } else if (cleanTag && !missingTags.includes(cleanTag)) {
      missingTags.push(cleanTag);
    }
    return '';
  }).replace(/\s+/g, ' ').trim();
  return { text, stickers, missingTags };
}

/**
 * 给 system prompt 用：告诉 AI 当前可用的 tag 集合。
 */
export function buildStickerPromptHint(enabled) {
  if (!enabled || !hasStickers()) return '';
  const tags = listAvailableTags(40);
  if (tags.length === 0) return '';
  // v1.9.2: 例子里加反讽/吐槽类，让 AI 知道这些 meme 反应也是可选的
  // （否则容易只在 happy/cute/cat 之间选，错过陪伴语境最有杀伤力的反讽场景）
  return `
【可用表情包】
- 在合适的场景可以用 [STICKER:tag] 表情标记
- 正面例子：[STICKER:happy]、[STICKER:love]、[STICKER:shy]
- 反讽吐槽：[STICKER:mock]、[STICKER:dismissive]、[STICKER:eyeroll]、[STICKER:whatever]、[STICKER:speechless]
  · 用在他得意忘形 / 说傻话 / 自恋 / 吹牛 / 找事时（"你又觉得你配了"这类反应）
- 场景：[STICKER:night]、[STICKER:morning]、[STICKER:hug]、[STICKER:ping]
- 可用 tag：${tags.join('、')}
- 心情合适时**大方用**——开心 / 害羞 / 撒娇 / 吐槽他 / 晚安早安 / 想他 这些场景都很贴，平均每 2-3 条带一个，情绪有起伏时更要用，让聊天更有表情、更像真人
- 一条消息最多一个表情，放开头或结尾；真没合适情绪时才不用（但别太吝啬）
- **表情包不是照片**——说"拍了/发你看"这类话时，要么系统真的在发照片，要么别这么说；想给他看你看到的东西时，用文字描述画面就行`;
}
