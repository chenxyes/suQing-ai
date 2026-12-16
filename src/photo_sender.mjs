import { isChatFallback } from './chat_response.mjs';
/**
 * 共享照片发送 helper：生成场景图 -> 下载转码 -> iLink CDN 上传 -> 微信图片消息发送。
 */

import path from 'node:path';
import { accessSync, constants as fsConstants, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import sharp from 'sharp';
import { generateImage, generateReply } from './ai.mjs';
import { getActiveImageProvider } from './providers/image.mjs';
import { tryAchievement } from './achievements.mjs';
import {
  getDailySchedule,
  markPhotoSent,
  saveConversationTurn,
  saveMessage,
  shanghaiDateKey,
  insertPhotoLog,
  listWardrobeItems,
} from './db.mjs';
import { sendMessageItem } from './ilink.mjs';
import { log } from './logger.mjs';
import { uploadFile } from './media.mjs';
import { sanitizePhotoPrompt } from './photo_planner.mjs';
import {
  buildIdentityPrompt,
  ensureVisualIdentity,
  saveGeneratedPhoto, VISUAL_IDENTITY_ROOT,
} from './visual_identity.mjs';
import {
  getMaxImageRefs,
  getExpressionById,
  pickExpressionForMood,
  sanitizeExpressionPrompt,
} from './pose_outfit_library.mjs';
import { runAlbumPhotoJob, normalizeOutfitSnapshot } from './photo_album.mjs';
import { indexCompanionPhotoBuffer } from './photo_identity.mjs';
import { readAssetBuffer, mirrorBufferToR2Quietly } from './storage.mjs';

const PHOTO_DIR = path.resolve(process.cwd(), 'public/avatars/scenes');
const FALLBACK_PHOTO_DIR = path.resolve(
  process.env.XIYU_DATA_DIR || path.join(process.cwd(), 'data'),
  'companion_visuals',
  'scenes',
);

export function resolveWritablePhotoDir(primaryDir = PHOTO_DIR, fallbackDir = FALLBACK_PHOTO_DIR) {
  for (const dir of [primaryDir, fallbackDir]) {
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      accessSync(dir, fsConstants.W_OK);
      if (dir !== primaryDir) {
        log('warn', `[Photo] 主目录不可写(${primaryDir})，已降级到可写目录 ${dir}`);
      }
      return dir;
    } catch { /* try next candidate */ }
  }
  // 让上游抛出原生文件系统错误
  if (!existsSync(primaryDir)) mkdirSync(primaryDir, { recursive: true });
  return primaryDir;
}
const REQUEST_CAPTIONS = [
  '喏，刚拍的，别笑我',
  '在写东西呢，看到你消息就顺手拍了一张',
  '刚刚随手拍的，只给你看一眼',
  '给你看一下，别嫌我乱糟糟的',
];
const PROACTIVE_CAPTIONS = [
  '刚坐下来休息，突然想给你看看',
  '今天这里光线还挺好，想给你发一张',
  '在写东西呢，忽然想到你',
  '刚刚看到这个，就想发给你',
];

function envFlag(name, fallback = true) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(String(raw).toLowerCase());
}

function requestCooldownMs() {
  const minutes = Number(process.env.PHOTO_REQUEST_COOLDOWN_MINUTES || 10);
  return Math.max(1, Number.isFinite(minutes) ? minutes : 10) * 60_000;
}

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function currentMinute() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date()).filter(x => x.type !== 'literal').map(x => [x.type, x.value]));
  return Number(parts.hour) * 60 + Number(parts.minute);
}

function timeSlotFromMinute(minute) {
  if (minute < 11 * 60) return 'morning';
  if (minute < 14 * 60) return 'noon';
  if (minute < 17 * 60) return 'afternoon';
  if (minute < 19 * 60) return 'golden hour';
  if (minute < 22 * 60) return 'evening';
  return 'night';
}

export function derivePhotoContext(companion) {
  const todayKey = shanghaiDateKey();
  const sched = companion?.id ? getDailySchedule(companion.id, todayKey) : null;
  const minute = currentMinute();
  let activity = companion?.current_scene || '在写东西';
  let mood = '';

  if (sched?.items?.length) {
    for (const it of sched.items) {
      const m = String(it.time || '').match(/^(\d{1,2}):(\d{2})/);
      if (!m) continue;
      const itMin = Number(m[1]) * 60 + Number(m[2]);
      if (itMin <= minute) activity = it.activity;
    }
    if (sched.mood_segments) {
      mood = minute < 12 * 60 ? sched.mood_segments.morning
        : minute < 18 * 60 ? sched.mood_segments.afternoon
        : sched.mood_segments.evening;
    }
  }

  return { activity, mood, timeSlot: timeSlotFromMinute(minute) };
}

export function pickPhotoCaption({ source = 'request', activity = '' } = {}) {
  const text = source === 'proactive' ? pick(PROACTIVE_CAPTIONS) : pick(REQUEST_CAPTIONS);
  return text.replace(/\s+/g, ' ').trim().slice(0, 30) || (activity ? `刚拍的，${activity}` : '刚拍的，给你看一眼');
}

function sanitizeCaption(text, source, activity) {
  const fallback = pickPhotoCaption({ source, activity });
  const cleaned = String(text || '')
    .replace(/[\[【].*?[\]】]/g, '')
    .replace(/\|\|/g, '')
    .replace(/当前情绪状态[^，。！？]*/g, '')
    .replace(/作为AI|作为 AI|生成了?一张图片|图片URL|图片地址/gi, '')
    .trim();
  return (cleaned || fallback).slice(0, 30);
}

async function generateNaturalCaption(companion, { activity, source }) {
  const examples = source === 'proactive'
    ? '刚坐下来休息，突然想给你看看 / 今天这里光线还挺好 / 在写东西呢，忽然想到你'
    : '喏，刚拍的，别笑我 / 在写东西呢，顺手拍了一张 / 只给你看一眼';
  try {
    const name = companion?.name || '她';
    const prompt = `你是${name}，正在微信里给喜欢的人发一张刚拍的日常照片。只输出一句10-30字的自然配文。
要求：像真实聊天；不要解释系统逻辑；不要说AI、生成图片、当前情绪状态；不要输出图片占位符。
当前场景：${activity || '在写东西'}
例子：${examples}`;
    const text = await generateReply(prompt, [], '给这张照片配一句话', {
      max_tokens: 60,
      temperature: 0.9,
      top_p: 0.9,
    });
    if (isChatFallback(text)) return pickPhotoCaption({ source, activity });
    return sanitizeCaption(text, source, activity);
  } catch (e) {
    log('warn', `[Photo] caption 生成失败: ${e.message}`);
    return pickPhotoCaption({ source, activity });
  }
}

// v1.21.2 PR-D：照片比例修复（'谁家好人自拍 1:1'）。复现实测（gemini via 302 chat 模态）：
// 文本比例声明完全无效（t2i/i2i 都仍出 1:1）；唯一原生有效手段是 i2i 参考图本身的比例
// （3:4 画布 ref → 输出 864x1184）。故三管齐下：原生 size 参数（zhipu/qwen/doubao/openai
// 支持）+ i2i 参考贴 3:4 画布（锁脸不锁方）+ 落地转码按目标比例裁切兜底（t2i 唯一可靠手段）。
const ASPECT_SIZE = { '3:4': '768x1024', '4:3': '1024x768', '1:1': '1024x1024' };
// 微信出图高清目标尺寸（保留精确 3:4 / 4:3 / 1:1 比例，像素量较旧版 768x1024 翻倍，避免微信端发糊）
const CONVERT_TARGET_SIZE = { '3:4': [1080, 1440], '4:3': [1440, 1080], '1:1': [1080, 1080] };
function normalizeAspect(a) { return ASPECT_SIZE[a] ? a : '3:4'; }
function aspectPromptHint(aspect) {
  return aspect === '4:3'
    ? 'landscape orientation photo, 4:3 aspect ratio, wider than tall'
    : 'vertical portrait orientation photo, 3:4 aspect ratio, taller than wide, shot on a phone held upright';
}

const MAX_PHOTO_BYTES = 8 * 1024 * 1024;

async function writeConvertedPhoto(url, companionId, aspect = '3:4', { preserveFullFrame = false } = {}) {
  const targetDir = resolveWritablePhotoDir();
  const ts = Date.now();
  // 使用微信原生高清 JPEG（quality=92），避免 WebP 在微信端被二次强压导致发糊
  const outName = `scene_${companionId}_${ts}.jpg`;
  const outPath = path.join(targetDir, outName);
  const tmpPath = outPath + '.tmp';
  // 普通自拍用高清 1080x1440 / 1440x1080 精确最小覆盖裁切；
  // 衣橱全身试穿图与约会双人合影（preserveFullFrame=true）严禁裁剪，仅等比高清输出完整保留全身构图。
  const [tw, th] = CONVERT_TARGET_SIZE[aspect] || CONVERT_TARGET_SIZE['3:4'];

  try {
    let buf;
    if (typeof url === 'string' && !/^https?:|^data:/i.test(url) && existsSync(url)) {
      buf = await readFile(url);
    } else {
      const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error('download HTTP ' + r.status);
      const contentLength = Number(r.headers.get('content-length') || 0);
      if (contentLength > MAX_PHOTO_BYTES) throw new Error(`图片过大 ${contentLength}B`);
      buf = Buffer.from(await r.arrayBuffer());
    }
    if (buf.length > MAX_PHOTO_BYTES) throw new Error(`图片过大 ${buf.length}B`);
    writeFileSync(tmpPath, buf);
    const convertArgs = preserveFullFrame
      ? [tmpPath, '-auto-orient', '-resize', '1200x1800>', '-strip', '-quality', '92', outPath]
      : [
          tmpPath, '-auto-orient',
          '-resize', `${tw}x${th}^`,
          '-gravity', 'north',                       // north：竖裁保住头部
          '-crop', `${tw}x${th}+0+0`, '+repage',
          '-strip', '-quality', '92', outPath,
        ];
    await new Promise((resolve, reject) => {
      const proc = spawn('convert', convertArgs);
      proc.on('close', code => code === 0 ? resolve() : reject(new Error('convert code=' + code)));
      proc.on('error', reject);
    });
    return { outName, outPath };
  } finally {
    try { unlinkSync(tmpPath); } catch {}
  }
}

// 测试钩子（photo_aspect_smoke 专用）：转码卡口是比例防回归的核心断言点
export async function __testWriteConvertedPhoto(url, companionId, aspect, opts) {
  return writeConvertedPhoto(url, companionId, aspect, opts);
}

function cooldownState(companion) {
  const last = companion?.last_photo_at;
  if (!last) return { cooling: false, remainingMs: 0 };
  const ts = new Date(String(last).replace(' ', 'T') + (String(last).includes('Z') ? '' : 'Z')).getTime();
  if (!Number.isFinite(ts)) return { cooling: false, remainingMs: 0 };
  const remainingMs = requestCooldownMs() - (Date.now() - ts);
  return { cooling: remainingMs > 0, remainingMs: Math.max(0, remainingMs) };
}

// v1.19.0: 真人手机照质感层 —— 逼出"真照片"而非"AI 塑料图"。
// 研究 + 60 张实测结论：① 人像≠风景，给风景写 "skin texture" 是错的，必须分层；
// ② 反塑料靠 raw/unretouched/film grain + 具体的小瑕疵(毛孔/碎发/轻微不对称)，
//    并避开 8k/ultra/flawless/perfect skin 这类"越写越假"的反效果词(在 planner 里禁)。
// 这是所有生图(planner 决策图 + 程序兜底图)进入 generateImage 前的统一质感尾巴。
export const REALISM_CORE = Object.freeze([
  'shot on a modern flagship smartphone, crisp high-resolution natural candid photo, sharp focus',
  'clean fine detail, true-to-life natural colors, balanced natural exposure',
  'realistic natural lighting with soft natural shadows',
  'natural optical depth of field with sharp subject and realistic background',
  'authentic candid everyday moment',
  'safe adult everyday content',
  'modest everyday content',
]);
// 主角是人时叠加：毛孔/碎发/轻微不对称——"不完美"才是真。
// v1.20.1: 按 2026-06-10 A/B 实验（用户反馈"照片太假"，gemini-2.5-flash-image
// 18 张对照）升级——旧词表压不住模型的"瓷面 AI 脸"默认；新词表三处关键：
// ①首句构图锚定（防 realism 词把场景/自拍构图带偏，第一轮实验实测会跑偏）
// ②"清晰可见毛孔/肤色不均/小瑕疵/黑眼圈/T 区油光"比"细腻毛孔"压得住磨皮
// ③尾句点名反 AI 理想脸（negative 句式，sanitize 的剥离机制只用于安全检查、原文保留）
export const REALISM_PERSON = Object.freeze([
  'strictly keep the exact composition, framing and setting described above, apply only the photographic realism below',
  'unretouched real skin with clearly visible pores and slightly uneven skin tone',
  'one or two tiny natural blemishes, faint under-eye shadows, slight natural shine on the T-zone',
  'a few stray flyaway hairs, subtle natural facial asymmetry',
  'soft realistic highlights on the skin, sharp natural focus on the eyes',
  'fresh natural complexion with light or no makeup',
  'looks like a real unfiltered phone photo posted on social media, not an idealized AI-generated face, no beauty filter, no airbrushing',
]);
// 主体是景时叠加：分层纵深 + 大气 + 自然色（绝不写 skin/face）。
export const REALISM_SCENERY = Object.freeze([
  'wide natural phone-camera perspective, layered depth from foreground to far background',
  'soft atmospheric depth, realistic dynamic range, true-to-life natural color palette',
]);

// 从 scene 文本判断主体是「人」还是「景」。多数照片主角是她，故默认人物；
// 仅在明确的风景标记(POV/looking out/skyline...)且无人物标记时判风景。
// 误判风险=回到旧的一刀切，不会比 v1.18.0 更差。
export function isSceneryScene(scene) {
  const s = String(scene || '').toLowerCase();
  // 人物主体的强信号（含 ENV_SELFIE：它带 selfie/woman/reaching toward camera）。
  // 注意：用 "her face" 而非裸 "face"，否则风景里 "glow on faces"(路人) 会误判成人物。
  const person = /\bselfie\b|self-portrait|environmental selfie|\bwoman\b|\bgirl\b|chest[- ]?up|waist[- ]?up|\bportrait\b|young woman|her face|reaching toward (the )?camera/;
  if (person.test(s)) return false;
  // 其余只要有风景信号就判景。
  const scenery = /scenery[- ]?pov|first[- ]?person pov|\bpov\b|looking out|fills the frame|skyline|landscape|\bthe view\b|sunset over|night market|street scene|city lights/;
  return scenery.test(s);
}

// v1.22.x（接线第六案，2026-06-14）：无脸机位的**权威**集合。上游 decideShotMode / 品类采样
// 已定死机位并落库（food/trophy/thought/activity_pov→ACTIVITY_POV，sky→SCENERY）；出图边界必须
// 直接消费这个权威信号，而不是去文本嗅探 LLM 写的 imagePrompt（嗅探判错=食物 POV 被当人像→
// 挂裁脸参考→出脸，prod 06-13 实案）。
export const NO_FACE_SHOTMODES = Object.freeze(new Set(['ACTIVITY_POV', 'SCENERY']));

/**
 * 这张照片是否「无脸」（POV 拍景/物，不拍她的脸）。
 * 权威优先：有 shotMode 就**信它**（确定性，杜绝 LLM 漂移/嗅探误判）；
 * 仅当 shotMode 缺失（如旧 user-request 老路 / buildScenePrompt 兜底）才退回文本嗅探。
 */
export function isNoFaceShot({ shotMode = '', scenePrompt = '' } = {}) {
  if (shotMode) return NO_FACE_SHOTMODES.has(shotMode);
  return isSceneryScene(scenePrompt);
}

// sceneryShot 可由调用方（已按权威 shotMode 算好）显式传入，避免再次文本嗅探漂移；
// 不传时退回文本嗅探（probe 脚本等旧调用方）。
export function realismTailFor(scene, sceneryShot = undefined) {
  const noFace = typeof sceneryShot === 'boolean' ? sceneryShot : isSceneryScene(scene);
  return noFace
    ? [...REALISM_CORE, ...REALISM_SCENERY]
    : [...REALISM_CORE, ...REALISM_PERSON];
}

// v1.19.0: i2i 参考图「裁脸」——把锁定参考图裁成只剩头/脸的方形再喂给 i2i。
// 实测：参考图带背景+身体时，gemini i2i 在「同光照」(如白天)场景会偷懒沿用参考图的
// 背景甚至全身构图，文字压不住；裁成只剩脸后，i2i 没有背景/身体可抄，场景与构图只能
// 按文字重建（脸仍锁得住）。参考图是系统生成的近景人像，脸在上-中部，故取居中偏上方形。
// 可 PHOTO_I2I_FACE_CROP=0 关闭；比例/位置可调。
export async function cropReferenceToFace(buf, aspect = '3:4') {
  if (String(process.env.PHOTO_I2I_FACE_CROP ?? '1').toLowerCase() === '0') return buf;
  try {
    const ratio = Number(process.env.PHOTO_I2I_FACE_CROP_RATIO) || 0.62;
    const topOff = Number.isFinite(Number(process.env.PHOTO_I2I_FACE_CROP_TOP)) ? Number(process.env.PHOTO_I2I_FACE_CROP_TOP) : 0.06;
    const img = sharp(buf);
    const { width: W, height: H } = await img.metadata();
    if (!W || !H) return buf;
    // 横版多视图设定图（如左正面/中侧面/右背面三视图）：绝不做居中裁切，否则会切掉正面脸！
    if (W > H * 1.15) return buf;
    const side = Math.max(64, Math.round(Math.min(W, H) * Math.min(0.95, Math.max(0.3, ratio))));
    const left = Math.max(0, Math.round((W - side) / 2));
    const top = Math.max(0, Math.round(H * Math.min(0.4, Math.max(0, topOff))));
    // v1.21.2: 参考图裁成目标比例窗而非正方形——gemini i2i 输出跟随参考图比例
    // （实测：方形 ref→1024x1024，3:4 ref→864x1184，文本声明无效）。锁脸不锁方：
    // 竖窗 = 脸的方形区往下延伸带肩颈（高 = side*4/3），引导竖构图且脸仍在上部锁住。
    const [aw, ah] = (normalizeAspect(aspect)).split(':').map(Number);
    const winW = Math.min(side, W - left);
    const winH = Math.min(Math.round(winW * ah / aw), H - top);
    const cut = await sharp(buf).extract({ left, top, width: winW, height: winH }).png().toBuffer();
    // 原图高度不够竖窗时补底边画布（米白，gemini 会按场景重绘，比例信号保留）
    const wantH = Math.round(winW * ah / aw);
    if (winH < wantH) {
      return await sharp(cut).extend({ bottom: wantH - winH, background: { r: 242, g: 238, b: 232 } }).png().toBuffer();
    }
    return cut;
  } catch {
    return buf; // 裁剪失败就用原图，不阻断发图
  }
}

function buildScenePrompt({ activity, timeSlot, mood }) {
  const activityText = String(activity || 'quiet daily moment').replace(/[^\p{L}\p{N}\s,.-]/gu, ' ').replace(/\s+/g, ' ').trim();
  const moodText = String(mood || '').replace(/[^\p{L}\p{N}\s,.-]/gu, ' ').replace(/\s+/g, ' ').trim();
  // 场景层只描述「在做什么 + 光线 + 氛围」，质感统一由 buildFinalImagePrompt 的 realismTailFor 兜底。
  return [
    `realistic casual phone snapshot of an adult woman during ${activityText || 'an ordinary daily moment'}`,
    `${timeSlot || 'afternoon'} natural lighting`,
    moodText ? `subtle ${moodText} atmosphere` : 'ordinary-life atmosphere',
  ].join(', ');
}

// v1.19.5 (issue #237 #3): 生图模型（gpt-image / gemini-flash-image 系）偶发输出
// 三连格/六宫格 photo-strip 拼图——此前全链没有任何反拼图约束。固定追加在 sanitize
// **之后**（sanitizePhotoPrompt 的 900 字截断会吃掉尾部，不能拼在它之前）。
export const ANTI_COLLAGE_PROMPT = 'STRICTLY a single photo in one single frame — NOT a collage, no photo grid, no side-by-side panels, no photo strip, no multi-panel layout, no repeated copies of the same person';

export function buildFinalImagePrompt({ identityPrompt, scenePrompt, providerCapabilities, referenceImagePath, shotMode = '', wardrobeBindings = [], expressionBinding = null }) {
  // v1.19.2: SCENERY/ACTIVITY-POV 无人脸 —— 不写人物 identity，也不写"keep the same face"
  // 的 referenceNote（否则 i2i 会硬把脸塞进无脸的桌面/风景 POV，如电脑前的工作 POV 变成人脸 candid）。
  // v1.22.x（接线第六案）：无脸判定走**权威 shotMode**（有就信它），shotMode 缺失才退回文本嗅探。
  const sceneryShot = isNoFaceShot({ shotMode, scenePrompt });
  const hasWardrobeRefs = !sceneryShot && Array.isArray(wardrobeBindings) && wardrobeBindings.length > 0;
  const hasExprRef = !sceneryShot && Boolean(expressionBinding?.imageIndex);
  const wardrobeBindingText = hasWardrobeRefs
    ? `GARMENT REFERENCES: ${wardrobeBindings.map(b => `Image ${b.imageIndex} = "${b.desc || 'exact garment'}" (transfer ONLY this exact garment onto the woman from Image 1; ignore any background or mannequin)`).join('; ')}`
    : '';
  const exprBindingText = hasExprRef
    ? `EXPRESSION REF ONLY (Image ${expressionBinding.imageIndex}): mirror ONLY mouth/eye/brow muscle expression (${expressionBinding.prompt || 'matching facial expression'}) onto Image 1's face without copying 3D clay style, and do NOT freeze Image 1's neutral stare`
    : '';
  const referenceNote = sceneryShot
    ? 'first-person POV photo of the scene/objects in front of her — do NOT show her face, do NOT make it a selfie; the objects/scenery fill the frame, at most one hand or sleeve at the edge'
    : (referenceImagePath && providerCapabilities?.referenceImage
      ? (hasWardrobeRefs || hasExprRef
        ? `use Image 1 for FACE IDENTITY AND HAIRSTYLE (strictly preserve her exact face shape, eyes, nose, lips, bangs, hairstyle, hair color and natural bare-faced complexion matching Image 1; ignore multi-view sheet layout if present); ${[wardrobeBindingText, exprBindingText].filter(Boolean).join('; ')}; ignore Image 1 background/pose and build scene, lighting, time of day and pose from text${hasWardrobeRefs ? ' while wearing the bound garment reference image(s)' : ''}. Frame as a close waist-up phone shot unless text says scenery/POV`
        : 'use the provided reference image (Image 1) for FACE IDENTITY AND HAIRSTYLE (strictly preserve her exact face shape, eyes, nose, lips, bangs, hairstyle, hair color and natural bare-faced complexion matching Image 1; if Image 1 is a multi-view character sheet, ignore the sheet layout and text labels); completely IGNORE and REPLACE the reference image background, location, lighting, time of day and body pose — build the entire scene, background, lighting, time of day and outfit strictly from this text prompt. The photo time of day and setting MUST match the text (e.g. if the text says night, it must look like night), never the reference. Frame as a close waist-up phone shot unless the text says it is a scenery/POV shot')
      : (hasWardrobeRefs
        ? `keep the same adult person identity using the stable description; ${wardrobeBindingText}`
        : 'keep the same adult person identity using the stable description'));
  // 去重：planner 写的 imagePrompt 常已含部分质感词，拼接前剔掉重复，
  // 避免顶到 900 字上限把独有的质感词（skin texture / grain / DoF）截掉。
  const sceneLower = String(scenePrompt || '').toLowerCase();
  const tail = realismTailFor(scenePrompt, sceneryShot).filter((t) => {
    const key = t.split(',')[0].trim().toLowerCase();
    return key && !sceneLower.includes(key);
  });
  const prompt = [
    sceneryShot ? '' : identityPrompt,   // 无脸 POV 不写人物外貌描述
    scenePrompt,
    referenceNote,
    ...tail,
  ].filter(Boolean).join(', ');
  const sanitized = sanitizePhotoPrompt(prompt);
  // 反拼图追加在截断之后，保证负面约束永远存活
  return sanitized ? `${sanitized}, ${ANTI_COLLAGE_PROMPT}` : sanitized;
}

// v1.10.53: 由扩展名推 data URL 的 mime（ref 图 saveReferenceImage 保留原扩展名）
function refMimeFromPath(p) {
  const ext = String(p).toLowerCase().match(/\.(png|jpe?g|webp|gif)$/)?.[1];
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return 'image/png';
}

export async function sendCompanionPhoto(options = {}) {
  const { albumJob, companion, imagePrompt, shotMode, aspect, recordTurn } = options;
  if (!albumJob) return generateAndSend(options);
  const scenery = isNoFaceShot({ shotMode, scenePrompt: imagePrompt });
  const snapshot = normalizeOutfitSnapshot(scenery ? [] : listWardrobeItems(companion.id, { status: 'wearing', limit: 24 }));
  const { photo, result, delivery } = await runAlbumPhotoJob({
    promptSummary: imagePrompt?.slice(0, 600), kind: scenery ? 'scenery' : 'selfie', shotMode, aspect, ...albumJob,
    itemIds: snapshot.itemIds, comboKey: snapshot.comboKey,
    generate: ({ photo }) => generateAndSend({ ...options, albumId: photo.id, wearingItems: snapshot.items }),
  });
  if (delivery?.ok) {
    try {
      if (recordTurn) saveConversationTurn(companion.id, 'assistant', '发了一张照片：' + photo.activity + '。' + photo.caption, '场景分享');
      tryAchievement(companion.id, 'first_scene_photo');
    } catch (e) { log('warn', '[Photo] delivery history: ' + e.message); }
  }
  return { ...result, ok: !!delivery?.ok, code: delivery?.code || 'silent', photo, delivery };
}

async function generateAndSend({
  albumId, wearingItems,
  companion,
  user = null,
  context,
  contextToken = null,
  activity = '',
  caption = '',
  imagePrompt = '',
  trigger = '',
  source = 'request',
  emotionState = null,
  visualIdentity = null,
  referenceImagePath = null,
  maintainIdentity = envFlag('PHOTO_MAINTAIN_IDENTITY', true),
  force = false,
  generateCaption = false,
  recordTurn = false,
  aspect = '3:4',           // v1.21.2: planner 按机位路由（aspectForShot）
  shotMode = '',            // 落库/digest 比例分布用
  category = '',            // v1.21.6 PR-A: proactive 加权采样命中的品类 id（user 索图为空），落库观察配比
  extraReferenceImagePaths = [], // 数字衣橱试穿：附带商品原图等额外参考图
  expressionId = null,           // PoseWear 3D 素模表情参考 ID（可选，默认在有脸机位按当前心情抽选）
  preGeneratedImagePath = null,  // 已由衣橱/约会高保真多图引擎生成好的本地图片路径（直接转码发微信）
} = {}) {
  aspect = normalizeAspect(aspect);
  if (!envFlag('PHOTO_SEND_ENABLED', true)) {
    return { ok: false, code: 'disabled', error: '照片发送未启用' };
  }
  const toUserId = user?.wechat_user_id || user?.wechatUserId || companion?.wechat_user_id || '';
  if (!companion?.id || !toUserId || !context?.token) {
    return { ok: false, code: 'missing_context', error: '照片发送上下文不完整' };
  }

  if (source === 'request' && !force) {
    const cooldown = cooldownState(companion);
    if (cooldown.cooling) {
      return { ok: false, code: 'cooldown', remainingMs: cooldown.remainingMs };
    }
  }

  const derived = derivePhotoContext(companion);
  const finalActivity = activity || derived.activity;
  const finalCaption = generateCaption
    ? await generateNaturalCaption(companion, { activity: finalActivity, source })
    : sanitizeCaption(caption || pickPhotoCaption({ source, activity: finalActivity }), source, finalActivity);

  let visual = {
    identity: visualIdentity,
    referenceImagePath,
    capabilities: null,
  };
  if (maintainIdentity && envFlag('PHOTO_VISUAL_IDENTITY_ENABLED', true)) {
    try {
      visual = await ensureVisualIdentity({
        companion,
        emotionState,
        context: { scene: finalActivity, source, trigger },
      });
    } catch (e) {
      log('warn', `[Photo] visual identity unavailable companion=${companion.id}: ${e.message}`);
    }
  }

  let generated, chosenExpression = null;
  if (preGeneratedImagePath && existsSync(preGeneratedImagePath)) {
    generated = { url: preGeneratedImagePath, prompt: 'pre-generated-high-fidelity' };
  } else {
  try {
    let rawScene = imagePrompt || buildScenePrompt({ activity: finalActivity, timeSlot: derived.timeSlot, mood: derived.mood });
    const autoWardrobeEntries = [];
    const maxRefs = getMaxImageRefs();
    // 日常自拍/主动发图（有脸机位且未手动传额外参考图）自动联动数字衣橱今日在穿单品，保证脸+穿搭双一致
    const noFacePreview = isNoFaceShot({ shotMode, scenePrompt: rawScene });
    if (!noFacePreview && (!Array.isArray(extraReferenceImagePaths) || !extraReferenceImagePaths.length)) {
      try {
        const wearing = wearingItems || listWardrobeItems(companion.id, { status: 'wearing', limit: 24 }) || [];
        if (wearing.length) {
          const outfitDesc = wearing.map(it => it.visual_prompt || `${it.color || ''} ${it.name}`.trim()).filter(Boolean).join(', ');
          if (outfitDesc && !rawScene.toLowerCase().includes(outfitDesc.slice(0, 24).toLowerCase())) {
            rawScene = `${rawScene}, wearing her current outfit: ${outfitDesc}`;
          }
          for (const it of wearing) {
            if (it.source_image_path && existsSync(it.source_image_path) && autoWardrobeEntries.length < Math.max(1, maxRefs - 2)) {
              autoWardrobeEntries.push({
                path: it.source_image_path,
                desc: String(it.visual_prompt || `${it.color || ''} ${it.name || ''}`.trim() || 'worn garment').trim(),
              });
            }
          }
        }
      } catch { /* fail-open: 测试环境未建衣橱表时不阻断发图 */ }
    }
    const scenePrompt = sanitizePhotoPrompt(rawScene);
    if (!scenePrompt) {
      return { ok: false, code: 'invalid_prompt', error: '照片 prompt 不合规', caption: finalCaption, activity: finalActivity };
    }
    const isCustomProvider = getActiveImageProvider().id === 'custom';
    const hasLockedFaceRef = !isNoFaceShot({ shotMode, scenePrompt })
      && Boolean(visual?.capabilities?.referenceImage && visual?.referenceImagePath && existsSync(visual.referenceImagePath));
    // custom 多图编辑已有真实人物定妆图时，不再注入通用娃娃脸文案覆盖本人真实五官
    const identityPrompt = maintainIdentity && !(isCustomProvider && hasLockedFaceRef)
      ? buildIdentityPrompt(visual?.identity)
      : '';

    const referenceImages = [];
    let faceRefLoaded = false;
    if (hasLockedFaceRef) {
      try {
        const rawRef = await readFile(visual.referenceImagePath);
        // custom /images/edits 传完整未裁切参考图（兼容三视图/全身定妆照），避免盲裁切毁脸
        const refBuf = isCustomProvider ? rawRef : await cropReferenceToFace(rawRef, aspect);
        const mime = refBuf === rawRef ? refMimeFromPath(visual.referenceImagePath) : 'image/png';
        referenceImages.push(`data:${mime};base64,${refBuf.toString('base64')}`);
        faceRefLoaded = true;
        log('debug', `[Photo] i2i 人物参考图已载入 companion=${companion.id} raw=${rawRef.length} used=${refBuf.length}`);
      } catch (e) {
        log('warn', `[Photo] 读取人物参考图失败 companion=${companion.id}: ${e.message}`);
      }
    }

    let exprAsset = null;
    if (faceRefLoaded && isCustomProvider && !isNoFaceShot({ shotMode, scenePrompt })) {
      try {
        chosenExpression = expressionId
          ? getExpressionById(expressionId)
          : pickExpressionForMood(companion?.current_mood, companion?.id || 'anon');
        if (chosenExpression?.imageRef) {
          exprAsset = await readAssetBuffer(chosenExpression.imageRef);
        }
      } catch (e) {
        log('warn', `[Photo] 读取表情参考图失败 companion=${companion.id}: ${e.message}`);
      }
    }

    const reservedForExpr = exprAsset?.buffer?.length ? 1 : 0;
    const maxWardrobeRefs = Math.max(0, maxRefs - referenceImages.length - reservedForExpr);
    const mergedExtraEntries = (Array.isArray(extraReferenceImagePaths) && extraReferenceImagePaths.length)
      ? extraReferenceImagePaths.map(p => ({ path: p, desc: 'exact worn garment' }))
      : autoWardrobeEntries;
    const wardrobeBindings = [];
    if (mergedExtraEntries.length && (visual?.capabilities?.referenceImage || isCustomProvider) && maxWardrobeRefs > 0) {
      for (const entry of mergedExtraEntries.slice(0, maxWardrobeRefs)) {
        if (!entry?.path || !existsSync(entry.path)) continue;
        try {
          const extraBuf = await readFile(entry.path);
          const mime = refMimeFromPath(entry.path);
          referenceImages.push(`data:${mime};base64,${extraBuf.toString('base64')}`);
          wardrobeBindings.push({ imageIndex: referenceImages.length, desc: entry.desc });
          log('debug', `[Photo] 附带单品参考图已载入 companion=${companion.id} bytes=${extraBuf.length}`);
        } catch (e) {
          log('warn', `[Photo] 读取附带参考图失败 companion=${companion.id}: ${e.message}`);
        }
      }
    }

    let expressionBinding = null;
    if (exprAsset?.buffer?.length && referenceImages.length < maxRefs) {
      referenceImages.push(`data:${exprAsset.contentType || 'image/webp'};base64,${exprAsset.buffer.toString('base64')}`);
      expressionBinding = {
        imageIndex: referenceImages.length,
        prompt: sanitizeExpressionPrompt(chosenExpression?.expressionPrompt || ''),
      };
    }

    const finalPrompt = buildFinalImagePrompt({
      identityPrompt,
      scenePrompt,
      providerCapabilities: visual?.capabilities,
      referenceImagePath: faceRefLoaded ? visual?.referenceImagePath : null,
      shotMode,   // 接线第六案：把权威机位喂进出图边界，无脸判定不再靠文本嗅探
      wardrobeBindings,
      expressionBinding,
    });
    if (!finalPrompt) {
      return { ok: false, code: 'invalid_prompt', error: '照片 prompt 不合规', caption: finalCaption, activity: finalActivity };
    }
    const referenceImage = referenceImages.length > 1 ? referenceImages : (referenceImages[0] || null);
    const sizedPrompt = `${finalPrompt}, ${aspectPromptHint(aspect)}`;
    // custom (如 gpt-image-2) 竖图只认 1024x1536 / 1536x1024 / 1024x1024，避免 768x1024 触发 /images/edits 400 降级丢参考图
    const reqSize = isCustomProvider
      ? (aspect === '4:3' ? '1536x1024' : aspect === '1:1' ? '1024x1024' : '1024x1536')
      : ASPECT_SIZE[aspect];
    log('info', `[Photo] 准备生图 companion=${companion.id} source=${source} shot=${shotMode || 'auto'} refs=${referenceImages.length} faceRef=${faceRefLoaded} wardrobeRefs=${wardrobeBindings.length} expr=${chosenExpression?.id || 'none'}`);
    generated = {
      url: await generateImage(sizedPrompt, { size: reqSize, referenceImage, inputFidelity: 'high', skipBeautify: true }),
      prompt: sizedPrompt,
    };
  } catch (e) {
    log('warn', `[Photo] 生成照片失败 companion=${companion.id}: ${e.message}`);
    return { ok: false, code: 'generate_failed', error: e.message, caption: finalCaption, activity: finalActivity };
  }
  }

  if (albumId) {
    const response = await fetch(generated.url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok || Number(response.headers.get('content-length')) > MAX_PHOTO_BYTES) throw new Error('invalid_photo_download');
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > MAX_PHOTO_BYTES) throw new Error('photo_too_large');
    const { format } = await sharp(data).metadata();
    const fileName = 'album_' + albumId + '.' + format;
    const dir = path.join(VISUAL_IDENTITY_ROOT, String(companion.id), 'album');
    await mkdir(dir, { recursive: true });
    const filePath = path.join(dir, fileName);
    await writeFile(filePath, data, { flag: 'wx' });
    const mirror = await mirrorBufferToR2Quietly('companions/' + companion.id + '/album/' + fileName, data, 'image/' + format);
    return { fileName, filePath, r2Key: mirror?.key, publicUrl: mirror?.publicUrl,
      caption: finalCaption, activity: finalActivity, expressionId: chosenExpression?.id, category, shotMode, aspect, trigger, source };
  }

  let converted;
  try {
    const preserveFullFrame = Boolean(preGeneratedImagePath && existsSync(preGeneratedImagePath));
    converted = await writeConvertedPhoto(generated.url, companion.id, aspect, { preserveFullFrame });
    // v1.21.2: 尺寸落库（比例防回归数据源；arc-digest 出分布）
    try {
      const meta = await sharp(converted.outPath).metadata();
      insertPhotoLog(companion.id, { file: converted.outName, shotMode, aspect, width: meta.width, height: meta.height, category });
    } catch { /* 流水失败不阻塞发图 */ }
    try { saveGeneratedPhoto(companion.id, converted.outPath); } catch (e) {
      log('warn', `[Photo] save generated photo skipped companion=${companion.id}: ${e.message}`);
    }
  } catch (e) {
    log('warn', `[Photo] 下载/转码失败 companion=${companion.id}: ${e.message}`);
    return { ok: false, code: 'convert_failed', error: e.message, caption: finalCaption, activity: finalActivity };
  }

  let item;
  try {
    const data = await readFile(converted.outPath);
    try {
      const noFace = isNoFaceShot({ shotMode, scenePrompt: imagePrompt });
      await indexCompanionPhotoBuffer(companion.id, data, {
        sourceKind: noFace ? 'scenery' : 'selfie',
        variant: 'wechat_derivative',
        filePath: converted.outPath,
        subjectMode: noFace ? 'scenery' : 'self',
        activity: finalActivity || null,
        caption: finalCaption || null,
      });
    } catch (e) { log('warn', `[Photo] fingerprint index skipped companion=${companion.id}: ${e.message}`); }
    const uploaded = await uploadFile({ data, fileName: converted.outName, toUserId, ctx: context, mediaType: 'image' });
    item = uploaded.item;
  } catch (e) {
    log('warn', `[Photo] uploadFile 失败 companion=${companion.id}: ${e.message}`);
    return { ok: false, code: 'upload_failed', error: e.message, caption: finalCaption, activity: finalActivity };
  }

  try {
    const sent = await sendMessageItem(context, toUserId, item, contextToken, source === 'proactive' ? { _allowQueue: false } : {});
    if (!sent) {
      return { ok: false, code: 'send_failed', error: 'sendMessageItem returned false', caption: finalCaption, activity: finalActivity };
    }
    try { saveMessage({
      msgId: `photo_${source}_${companion.id}_${Date.now()}`,
      fromUser: context.botId || 'bot',
      toUser: toUserId,
      msgType: 'image',
      content: `照片：${finalActivity}`,
      direction: 'out',
    }); } catch (e) { log('warn', `[Photo] sent photo history failed: ${e.message}`); }
    try { markPhotoSent(companion.id, `${finalActivity} / ${finalCaption}`); }
    catch (e) { log('warn', `[Photo] sent photo state failed: ${e.message}`); }
    if (recordTurn) {
      try { saveConversationTurn(companion.id, 'assistant', `发了一张照片：${finalActivity}。${finalCaption}`, '场景分享'); }
      catch (e) { log('warn', `[Photo] sent photo turn failed: ${e.message}`); }
    }
    try { tryAchievement(companion.id, 'first_scene_photo'); } catch {}
    log('info', `[Photo] 已发送 companion=${companion.id} source=${source} activity="${finalActivity}"`);
    return {
      ok: true,
      caption: finalCaption,
      activity: finalActivity,
      prompt: generated.prompt || '',
      trigger,
      fileName: converted.outName,
      filePath: converted.outPath,
      source,
    };
  } catch (e) {
    log('warn', `[Photo] 发送失败 companion=${companion.id}: ${e.message}`);
    return { ok: false, code: 'send_failed', error: e.message, caption: finalCaption, activity: finalActivity };
  }
}
