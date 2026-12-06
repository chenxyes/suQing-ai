/**
 * 衣橱主理人自主搭配引擎（SuQing Wardrobe Stylist Autonomy）
 *
 * 衣橱属于苏晴本人——她不仅能响应你的送礼换装，还能作为主理人自己决定：
 *   1. 穿什么衣服 / 怎么叠穿（结合当前季节、今日日程、心情、场合与久未穿的宝贝）
 *   2. 摆什么姿势（从单人姿势库里挑选最契合当天穿搭与情绪的姿势）
 *   3. 说出她的第一人称「今日搭配小心思」并写入主理人穿搭笔记
 *
 * 严格零禁用称谓（绝不出现“用户”字眼）。
 */
import {
  listWardrobeItems,
  createWardrobeItem,
  wearWardrobeItem,
  findWardrobeItemByPreset,
  getAppSetting,
  setAppSetting,
  getDailySchedule,
  shanghaiDateKey,
  getAllActiveCompanions,
} from './db.mjs';
import { extractStructuredInfo } from './ai.mjs';
import {
  listPoses,
  listOutfitPresets,
  getPoseById,
  getOutfitPresetById,
  listPhotogenicExpressionsForMood,
  getExpressionById,
  pickExpressionForMood,
} from './pose_outfit_library.mjs';
import { isFullOutfitItem, saveWardrobeProductImage, normalizeWardrobeSlot } from './wardrobe.mjs';
import { readAssetBuffer } from './storage.mjs';
import { log } from './logger.mjs';

const STYLIST_NOTE_KEY = (companionId) => `wardrobe_stylist_note:${companionId}`;

export function getWardrobeStylistNote(companionId) {
  if (!companionId) return null;
  try {
    const raw = getAppSetting(STYLIST_NOTE_KEY(companionId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function saveWardrobeStylistNote(companionId, payload) {
  if (!companionId || !payload) return null;
  const record = {
    note: String(payload.note || '').trim().slice(0, 140),
    poseId: payload.poseId || null,
    poseLabel: String(payload.poseLabel || '').trim().slice(0, 24),
    expressionId: payload.expressionId || null,
    expressionLabel: String(payload.expressionLabel || '').trim().slice(0, 24),
    itemIds: Array.isArray(payload.itemIds) ? payload.itemIds : [],
    itemNames: Array.isArray(payload.itemNames) ? payload.itemNames.slice(0, 6) : [],
    occasion: String(payload.occasion || '').trim().slice(0, 40),
    decidedAt: payload.decidedAt || new Date().toISOString(),
  };
  setAppSetting(STYLIST_NOTE_KEY(companionId), JSON.stringify(record));
  return record;
}

/**
 * 识别对话中“把穿搭/姿势决定权交给苏晴自己”的自然意图（微信 + 网页共享）。
 */
export function detectAutonomousStyleRequest(text = '') {
  const s = String(text || '').trim();
  if (!s || s.length > 120) return null;
  const hit = /(今天穿什么|穿什么|怎么搭|换[身套件].{0,6}(?:衣服|穿搭)).{0,8}(你自己决定|你决定|你看着办|你随便挑|你自己挑|你自己搭|按你心情|由你决定)/u.test(s)
    || /(你自己|你来|按你心情|随便).{0,6}(挑|选|搭|搭配|换).{0,8}(衣服|穿搭|造型|OOTD|ootd|裙子|外套)/u.test(s)
    || /衣橱主理人|今天想穿什么自己换|换一身你喜欢的/u.test(s);
  if (!hit) return null;
  return {
    kind: 'autonomous_style',
    wantPhoto: /拍|看看|自拍|照片|上身|发我|给我看|晒/u.test(s),
    occasion: s.slice(0, 40),
  };
}

const OOTD_SUBJECT_RE = /(?:今日|今天|今儿|现在|身上|这身|这一套).{0,6}(?:穿[了的着啥什么]|穿搭|打扮|造型|衣服|套装|裙子|战袍)|今日穿搭|今天的穿搭|今天穿搭|这身穿搭|全身穿搭|ootd|OOTD/u;
const OOTD_SHOW_RE = /看看|瞅瞅|瞧瞧|给我看|发(?:我|给|一?张|来|过来)?|拍(?:一?张|个|给)?|自拍|照片|上身|晒|展示|来一?张|欣赏/u;
const OOTD_FOLLOWUP_SHOW_RE = /想看(?:看|一下)?|看看|瞅瞅|瞧瞧|给我看|发(?:我|给|来|过来|一?张|个)|拍(?:一?张|个|张)|自拍|照片|上身|晒|展示|来一?张/u;
const NON_OOTD_SUBJECT_RE = /(?:晚霞|夕阳|日落|风景|景色|天空|月亮|星空|夜景|作业|功课|卷子|笔记|代码|饭|菜|早饭|午饭|晚饭|奶茶|猫|狗|宠物|窗外|外面)/u;
const WARDROBE_SOFT_CUE_RE = /穿|穿搭|衣服|裙子?|外套|裤子?|鞋|包|搭配|造型|打扮|OOTD|ootd|一身|套装|战袍|换身/u;
const WARDROBE_CONTEXT_RE = /今日穿搭|今天穿|穿搭|搭配|换了|这身|那套|夹克|外套|上衣|衬衫|毛衣|卫衣|大衣|裙子|短裙|长裤|裤子|牛仔裤|OOTD|ootd|试穿|穿了/u;

function formatRecentTurnsForWardrobe(recentMessages, currentText = '') {
  if (!Array.isArray(recentMessages) || !recentMessages.length) return [];
  const trimmed = [...recentMessages];
  if (trimmed.length) {
    const lastContent = String(trimmed[trimmed.length - 1]?.content ?? trimmed[trimmed.length - 1]?.text ?? '').trim();
    if (lastContent && lastContent === String(currentText || '').trim()) {
      trimmed.pop();
    }
  }
  return trimmed.slice(-4).map((m) => ({
    speaker: (m?.direction === 'in' || m?.role === 'user') ? '他' : '她',
    text: String(m?.content ?? m?.text ?? '').trim().slice(0, 120),
  })).filter(m => m.text);
}

/**
 * 识别对话中“想看她今日穿搭照片”的自然口令（柔性语义双线索，兼容任意语序和语气词）。
 */
export function detectTodayOotdPhotoRequest(text = '') {
  const s = String(text || '').trim();
  if (!s || s.length > 140) return null;
  if (OOTD_SUBJECT_RE.test(s) && OOTD_SHOW_RE.test(s)) {
    return { kind: 'today_ootd_photo' };
  }
  if (/(?:看看|拍|发|晒|展示).{0,6}(?:穿搭|OOTD|ootd)/u.test(s)) {
    return { kind: 'today_ootd_photo' };
  }
  return null;
}

/**
 * 柔性快判 + 轻量 LLM 兜底的穿搭/主理人意图分类器（仅在含软关键词或紧接穿搭话题要看图时触发，普通闲聊零额外成本）。
 */
export async function classifyWardrobeTalkIntentSmart(text = '', deps = {}) {
  const s = String(text || '').trim();
  if (!s || s.length > 160) return null;

  const autoFast = detectAutonomousStyleRequest(s);
  if (autoFast) return autoFast;

  const ootdFast = detectTodayOotdPhotoRequest(s);
  if (ootdFast) return ootdFast;

  const recentTurns = formatRecentTurnsForWardrobe(deps.recentMessages, s);
  const hasRecentWardrobeContext = recentTurns.some(t => WARDROBE_CONTEXT_RE.test(t.text));
  if (hasRecentWardrobeContext && OOTD_FOLLOWUP_SHOW_RE.test(s) && !NON_OOTD_SUBJECT_RE.test(s)) {
    log('info', `[WardrobeStylist] 多轮上下文命中 today_ootd_photo text="${s.slice(0, 40)}"`);
    return { kind: 'today_ootd_photo', viaContext: true };
  }

  if (!WARDROBE_SOFT_CUE_RE.test(s) && !(hasRecentWardrobeContext && OOTD_SHOW_RE.test(s))) return null;
  if (deps.allowLlm === false) return null;

  const callStructured = deps.extractJson
    ? (sys, user, opts) => deps.extractJson(`${sys}\n\n${user}`, opts)
    : (sys, user, opts) => extractStructuredInfo(sys, user, opts);
  try {
    const recentBlock = recentTurns.length
      ? `最近几句对话：\n${recentTurns.map(t => `${t.speaker}: ${t.text}`).join('\n')}`
      : '最近几句对话：(无)';
    const systemPrompt = '你是虚拟伴侣穿搭意图分类器。只输出严格 JSON，不要额外解释或代码块。';
    const prompt = [
      '判断下面这句发给虚拟伴侣的话是否属于以下衣橱穿搭拍照意图之一：',
      '1. "today_ootd_photo"：对方明确表达想看她今天/现在穿了什么的照片、自拍、上身照或穿搭展示（例如“你今天穿了什么啊，给我看看呗”“展示一下你今天的战袍”“今天打扮成啥样了发来看看”，或者上一轮在聊今天穿搭，这一轮接着说“发张照片看看”“给我瞅瞅”）。注意：如果对方只是单纯问“你今天穿了什么”“今天穿啥呀”，没有表达“想看/拍/发照片/展示”的意愿，必须返回 "none"。',
      '2. "autonomous_style"：把今天穿什么/怎么搭的决定权交给她自己挑选（如果同时想看照片则 want_photo=true）。',
      '3. "none"：只是普通询问穿了什么、聊衣服、评价穿搭或无关闲聊，并没有要求看今日穿搭照也没有让她自己挑衣服。',
      recentBlock,
      `他的最新消息：「${s}」`,
      '只返回严格 JSON：{"kind":"today_ootd_photo|autonomous_style|none","want_photo":false}',
    ].join('\n');
    const raw = await Promise.race([
      callStructured(systemPrompt, prompt, { maxTokens: 80, temperature: 0 }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000)),
    ]);
    const parsed = parseStylistJson(typeof raw === 'string' ? raw : JSON.stringify(raw || ''));
    if (parsed?.kind === 'today_ootd_photo') {
      log('info', `[WardrobeStylist] LLM 意图兜底命中 today_ootd_photo text="${s.slice(0, 40)}"`);
      return { kind: 'today_ootd_photo', viaLlm: true };
    }
    if (parsed?.kind === 'autonomous_style') {
      log('info', `[WardrobeStylist] LLM 意图兜底命中 autonomous_style wantPhoto=${Boolean(parsed.want_photo)} text="${s.slice(0, 40)}"`);
      return { kind: 'autonomous_style', wantPhoto: Boolean(parsed.want_photo), occasion: s.slice(0, 40), viaLlm: true };
    }
  } catch { /* fail-open */ }
  return null;
}

/**
 * 判断姿势是否适合展示完整全身/大半身穿搭（过滤掉上半身特写与 CLOSE_SELFIE，避免今日穿搭被拍成大头照）。
 */
export function isFullBodyFriendlyPose(pose) {
  if (!pose) return false;
  if (pose.shotMode === 'CLOSE_SELFIE') return false;
  const framing = String(pose.framingLabel || '');
  if (/上半身|特写|大头|近景/.test(framing)) return false;
  const id = String(pose.id || '').toLowerCase();
  if (id.includes('upper') || id.includes('closeup') || id.includes('selfie_face')) return false;
  const prompt = String(pose.posePrompt || '').toLowerCase();
  if (/^\s*(?:upper body|close-?up|portrait|headshot)\b/.test(prompt) && !/full[- ]body|head[- ]to[- ]toe|standing/.test(prompt)) {
    return false;
  }
  return true;
}

const HIGH_DISTORTION_POSE_RE = /躺卧|仰卧|俯卧|侧卧|后仰|跪立|单膝跪|鸭子坐|蹲姿|踮脚蹲|前倾|扭身|双腿悬空|半躺|挺胸后仰/;
const HIGH_DISTORTION_POSE_EN_RE = /\b(?:lying|prone|backbend|arching|kneeling|w-sitting|squatting|legs lifted|reclining|bending forward|hips pushed back)\b/i;

/**
 * 判断姿势是否适合日常自然全身/半身 OOTD 自主拍照（过滤仰卧/俯卧/后仰/鸭子坐/深蹲/剧烈扭转等高畸变风险姿势，保留手选自由）。
 */
export function isNaturalOotdPose(pose) {
  if (!isFullBodyFriendlyPose(pose)) return false;
  const labelText = `${pose.label || ''} ${pose.tag || ''} ${pose.descZh || ''}`;
  if (HIGH_DISTORTION_POSE_RE.test(labelText)) return false;
  if (HIGH_DISTORTION_POSE_EN_RE.test(String(pose.posePrompt || ''))) return false;
  return true;
}

function pickBalancedNaturalPoses(allPoses = [], limit = 24) {
  const natural = allPoses.filter(isNaturalOotdPose);
  const fullBody = allPoses.filter(isFullBodyFriendlyPose);
  const pool = natural.length >= 4 ? natural : (fullBody.length >= 4 ? fullBody : allPoses);
  const shuffle = (arr) => [...arr].sort(() => Math.random() - 0.5);
  const builtIn = shuffle(pool.filter(p => !p.isCustom));
  const standing = shuffle(pool.filter(p => p.isCustom && /站姿/.test(`${p.tag || ''} ${p.label || ''}`)));
  const sitting = shuffle(pool.filter(p => p.isCustom && !/站姿/.test(`${p.tag || ''} ${p.label || ''}`)));
  const seen = new Set();
  const merged = [];
  for (const bucket of [builtIn.slice(0, 6), standing.slice(0, 10), sitting.slice(0, 8), pool]) {
    for (const p of bucket) {
      if (!p?.id || seen.has(p.id)) continue;
      seen.add(p.id);
      merged.push(p);
      if (merged.length >= limit) return merged;
    }
  }
  return merged;
}

function currentSeasonZh(now = new Date()) {
  const month = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', month: 'numeric' }).format(now));
  if (month >= 3 && month <= 5) return '春季';
  if (month >= 6 && month <= 8) return '夏季';
  if (month >= 9 && month <= 11) return '秋季';
  return '冬季';
}

function pickFallbackOutfitAndPose({ wardrobeItems, presets, poses, expressions = [], companionId = 'anon', season, mood }) {
  // 优先从衣橱已有且当前没在穿的单品中挑一套新鲜组合；若衣橱单品 < 2 件则从应季灵感库挑一套新衣服
  const ownedPool = wardrobeItems.filter(it => it.status === 'owned');
  let chosenWardrobeIds = [];
  let chosenPresetId = null;

  if (ownedPool.length >= 2) {
    // 优先选不同槽位且最少穿过的 1-2 件叠穿（若是整套穿搭则单选它；连衣裙不与上衣/下装混搭）
    const sorted = [...ownedPool].sort((a, b) => (Number(a.wear_count || 0) - Number(b.wear_count || 0)));
    const first = sorted[0];
    if (isFullOutfitItem(first)) {
      chosenWardrobeIds = [first.id];
    } else {
      chosenWardrobeIds = [first.id];
      const firstSlot = normalizeWardrobeSlot(first.slot, first.category, first.name);
      const second = sorted.find((x) => {
        if (x.id === first.id || isFullOutfitItem(x)) return false;
        const xSlot = normalizeWardrobeSlot(x.slot, x.category, x.name);
        if (xSlot === firstSlot) return false;
        if (firstSlot === 'dress' && (xSlot === 'top' || xSlot === 'bottom')) return false;
        if ((firstSlot === 'top' || firstSlot === 'bottom') && xSlot === 'dress') return false;
        return true;
      });
      if (second) chosenWardrobeIds.push(second.id);
    }
  } else if (presets.length > 0) {
    const seasonal = presets.filter(p => p.color === season || (p.styleTags || []).includes(season));
    const pool = seasonal.length ? seasonal : presets;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    chosenPresetId = pick.id;
  } else if (wardrobeItems.length > 0) {
    chosenWardrobeIds = [wardrobeItems[0].id];
  }

  const chosenPose = poses.length ? poses[Math.floor(Math.random() * poses.length)] : null;
  const pickedExpr = pickExpressionForMood(mood, companionId, { poseHint: chosenPose?.expressionPrompt || '' })
    || (expressions.length ? expressions[Math.floor(Math.random() * expressions.length)] : null);
  const moodWord = mood || '轻松';
  const note = chosenPresetId
    ? `今天是${season}，心情${moodWord}，我想试试衣橱灵感库里这身新搭配，再摆个「${chosenPose?.label || '自然'}」姿势拍给你看～`
    : `今天想换个新鲜感觉，自己从衣橱里挑了这身搭配，配上「${chosenPose?.label || '自然'}」姿势应该挺出片的！`;

  return { chosenWardrobeIds, chosenPresetId, poseId: chosenPose?.id || null, expressionId: pickedExpr?.id || null, note };
}

function pickBalancedPresetPool(allPresets = [], season = '', limit = 20) {
  const isSeasonal = p => p.color === season || (p.styleTags || []).includes(season);
  const seasonal = allPresets.filter(isSeasonal);
  const rest = allPresets.filter(p => !isSeasonal(p));
  const ordered = [...seasonal, ...rest];
  const slotCaps = {
    top: 3, outerwear: 3, bottom: 3, dress: 3, shoes: 2, bag: 2, accessory: 2, full_outfit: 4,
  };
  const slotCounts = new Map();
  const picked = [];
  const pickedIds = new Set();
  for (const p of ordered) {
    const cap = slotCaps[p.slot] ?? 2;
    const cnt = slotCounts.get(p.slot) || 0;
    if (cnt >= cap) continue;
    picked.push(p);
    pickedIds.add(p.id);
    slotCounts.set(p.slot, cnt + 1);
    if (picked.length >= limit) return picked;
  }
  for (const p of ordered) {
    if (pickedIds.has(p.id)) continue;
    picked.push(p);
    pickedIds.add(p.id);
    if (picked.length >= limit) break;
  }
  return picked;
}
function parseStylistJson(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try { return JSON.parse(cleaned); } catch { /* ignore */ }
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (m) {
    try { return JSON.parse(m[0]); } catch { /* ignore */ }
  }
  return null;
}

/**
 * 由苏晴作为衣橱主理人自主决策今天的穿搭组合、拍照姿势与搭配笔记，并立即换上生效。
 */
export async function decideSuQingOutfitAndPose(companion, {
  occasion = '',
  allowPresets = true,
  now = new Date(),
} = {}, deps = {}) {
  if (!companion?.id) throw new Error('missing companion');
  const season = currentSeasonZh(now);
  const mood = String(companion.current_mood || '开心').trim();
  const wardrobeItems = listWardrobeItems(companion.id, { status: ['wearing', 'owned'], limit: 40 }) || [];
  const allPresets = allowPresets ? listOutfitPresets() : [];
  const allPoses = listPoses({ kind: 'solo' });

  // 采样候选控制上下文体积；姿势优先筛选自然日常站姿/坐姿全身构图，避开躺卧/后仰/鸭子坐/剧烈扭转等高畸变姿势
  const presetPool = pickBalancedPresetPool(allPresets, season, 20);
  const posePool = pickBalancedNaturalPoses(allPoses, 24);
  const exprPool = listPhotogenicExpressionsForMood(mood, 16);

  let todayScheduleText = '';
  try {
    const sched = getDailySchedule(companion.id, shanghaiDateKey(now));
    if (Array.isArray(sched?.items) && sched.items.length) {
      todayScheduleText = sched.items.slice(0, 4).map(it => `${it.time || ''} ${it.activity || ''}`.trim()).join('；');
    }
  } catch { /* non-blocking */ }

  let decision = null;
  const callStructured = deps.extractJson
    ? (sys, user, opts) => deps.extractJson(`${sys}\n\n${user}`, opts)
    : (sys, user, opts) => extractStructuredInfo(sys, user, opts);
  if (wardrobeItems.length > 0 || presetPool.length > 0) {
    const closetSummary = wardrobeItems.slice(0, 20).map(it =>
      `id:${it.id} [${it.slot}/${it.status}/穿${it.wear_count || 0}次${it.gifted_by === 'user' ? '/他送的' : ''}] ${it.name}${it.color ? `(${it.color})` : ''}`,
    ).join('\n');
    const presetSummary = presetPool.map(p =>
      `preset:${p.id} [${p.slot}/${p.color || p.category}] ${p.name}`,
    ).join('\n');
    const poseSummary = posePool.map(p =>
      `pose:${p.id} [${p.framingLabel || p.tag}] ${p.label}`,
    ).join('\n');
    const exprSummary = exprPool.map(e =>
      `expr:${e.id} [${e.emotion}${e.intensity ? `/${e.intensity}` : ''}] ${e.label}`,
    ).join('\n');

    const stylistSystemPrompt = '你是衣橱主理人穿搭决策助手。只输出严格 JSON，不要额外解释或代码块。';
    const prompt = [
      `你是${companion.name || '苏晴'}，现在是你自己衣橱的主理人。请结合当前季节（${season}）、你现在的心情（${mood}）${todayScheduleText ? `、今日安排（${todayScheduleText}）` : ''}${occasion ? `、对方提到的场景需求（${occasion}）` : ''}，自主决定今天要穿哪一套衣服（可从已有衣橱挑 1-3 件不同槽位叠穿，也可以直接从灵感库挑一套新衣服），并选一个最搭的拍照姿势${exprPool.length ? '与面部表情' : ''}！`,
      '原则：尽量换一身和当前在穿不同的新鲜造型；如果有他送过但好久没穿的宝贝可以优先宠幸。',
      closetSummary ? `【你已有衣橱】\n${closetSummary}` : '【你已有衣橱】暂时空着，请直接从灵感库选一套。',
      presetSummary ? `【服装灵感库】\n${presetSummary}` : '',
      poseSummary ? `【姿势库】\n${poseSummary}` : '',
      exprSummary ? `【表情库】\n${exprSummary}` : '',
      '只返回严格 JSON：',
      '{"source":"wardrobe|preset","wardrobe_ids":[数字ID],"preset_id":"预设ID或空字符串","pose_id":"姿势ID","expression_id":"表情ID或空字符串","stylist_note":"用第一人称自然口吻写20-55字今日搭配小心思（像发朋友圈或跟对象撒娇分享穿搭）"}',
    ].filter(Boolean).join('\n\n');

    try {
      const raw = await callStructured(stylistSystemPrompt, prompt, { maxTokens: 320, temperature: 0.7 });
      const parsed = parseStylistJson(typeof raw === 'string' ? raw : JSON.stringify(raw || ''));
      if (parsed && typeof parsed === 'object') {
        const validIds = Array.isArray(parsed.wardrobe_ids)
          ? parsed.wardrobe_ids.map(Number).filter(id => wardrobeItems.some(w => w.id === id))
          : [];
        const validPreset = typeof parsed.preset_id === 'string' && presetPool.some(p => p.id === parsed.preset_id)
          ? parsed.preset_id
          : null;
        const validPose = typeof parsed.pose_id === 'string' && getPoseById(parsed.pose_id)
          ? parsed.pose_id
          : null;
        const validExpr = typeof parsed.expression_id === 'string' && getExpressionById(parsed.expression_id)
          ? parsed.expression_id
          : null;
        if (validIds.length > 0 || validPreset) {
          decision = {
            chosenWardrobeIds: parsed.source === 'preset' && validPreset ? [] : validIds,
            chosenPresetId: (parsed.source === 'preset' || !validIds.length) ? validPreset : null,
            poseId: validPose || posePool[0]?.id || null,
            expressionId: validExpr || null,
            note: String(parsed.stylist_note || '').trim().slice(0, 120),
          };
        }
      }
    } catch (e) {
      log('warn', `[WardrobeStylist] LLM 自主搭配降级本地策略 companion=${companion.id}: ${e.message}`);
    }
  }

  if (!decision) {
    decision = pickFallbackOutfitAndPose({
      wardrobeItems,
      presets: presetPool,
      poses: posePool,
      expressions: exprPool,
      companionId: companion.id,
      season,
      mood,
    });
  }

  // 执行换装落地（确保旧在穿衣服干净脱下，换上苏晴自己选好的造型）
  let appliedItems = [];
  if (decision.chosenPresetId) {
    const preset = getOutfitPresetById(decision.chosenPresetId);
    if (preset) {
      const existing = findWardrobeItemByPreset(companion.id, preset);
      if (existing) {
        const worn = wearWardrobeItem(companion.id, existing.id, { replaceAllWearing: true });
        if (worn) appliedItems = [worn];
      } else {
        let sourceImagePath = null;
        if (preset.imageRef) {
          try {
            const asset = await readAssetBuffer(preset.imageRef);
            if (asset?.buffer?.length) {
              sourceImagePath = saveWardrobeProductImage(companion.id, asset.buffer, asset.contentType || 'image/jpeg');
            }
          } catch { /* non-blocking */ }
        }
        const created = createWardrobeItem({
          companionId: companion.id,
          slot: preset.slot,
          category: preset.category,
          name: preset.name,
          color: preset.color,
          material: preset.material,
          styleTags: preset.styleTags,
          visualPrompt: preset.visualPrompt,
          sourceImagePath,
          sourcePublicUrl: preset.publicUrl || null,
          presetId: preset.id,
          giftedBy: 'self',
          giftedNote: `${companion.name || '苏晴'}自己挑的今日穿搭`,
          status: 'wearing',
          replaceAllWearing: true,
        });
        appliedItems = [created];
      }
    }
  } else if (decision.chosenWardrobeIds.length > 0) {
    const bySlot = new Map();
    for (const wid of decision.chosenWardrobeIds) {
      const found = wardrobeItems.find(w => w.id === wid);
      if (found) bySlot.set(normalizeWardrobeSlot(found.slot, found.category, found.name), found);
    }
    const rawPicked = [...bySlot.values()];
    const fullPick = rawPicked.find(isFullOutfitItem);
    let picked;
    if (fullPick) {
      picked = [fullPick];
    } else if (bySlot.has('dress')) {
      picked = rawPicked.filter((it) => {
        const s = normalizeWardrobeSlot(it.slot, it.category, it.name);
        return s !== 'top' && s !== 'bottom';
      }).slice(0, 3);
    } else {
      picked = rawPicked.slice(0, 3);
    }
    for (let i = 0; i < picked.length; i++) {
      const worn = wearWardrobeItem(companion.id, picked[i].id, {
        replaceAllWearing: i === 0, // 第一件先脱下旧穿搭，后续件叠加在上面
      });
      if (worn) appliedItems.push(worn);
    }
  }

  const chosenPose = decision.poseId ? getPoseById(decision.poseId) : (posePool[0] || null);
  const chosenExpression = (decision.expressionId ? getExpressionById(decision.expressionId) : null)
    || pickExpressionForMood(mood, companion.id, { poseHint: chosenPose?.expressionPrompt || '' });
  const finalNote = decision.note
    || `今天选了「${appliedItems.map(i => i.name).join(' + ') || '今日穿搭'}」，搭个「${chosenPose?.label || '自然'}」姿势刚刚好～`;

  const stylistRecord = saveWardrobeStylistNote(companion.id, {
    note: finalNote,
    poseId: chosenPose?.id || null,
    poseLabel: chosenPose?.label || '',
    expressionId: chosenExpression?.id || null,
    expressionLabel: chosenExpression?.label || '',
    itemIds: appliedItems.map(i => i.id),
    itemNames: appliedItems.map(i => i.name),
    occasion,
    decidedAt: now.toISOString(),
  });

  log('info', `[WardrobeStylist] autonomous pick companion=${companion.id} items=[${appliedItems.map(i => i.id).join(',')}] pose=${chosenPose?.id || 'auto'} expr=${chosenExpression?.id || 'auto'}`);
  return {
    items: appliedItems,
    pose: chosenPose,
    expression: chosenExpression,
    stylistNote: stylistRecord,
  };
}

/**
 * 每日晨间自主换装定时任务（由 plan_tasks.mjs 每天 07:30 触发，零生图成本）：
 * 苏晴早上起床后自己看今天日程和季节挑好今天要穿的衣服。
 */
export async function runDailyMorningOotdTick(now = new Date(), deps = {}) {
  const companions = getAllActiveCompanions();
  let styled = 0;
  for (const c of companions) {
    try {
      const existing = listWardrobeItems(c.id, { status: ['wearing', 'owned'], limit: 5 });
      if (!existing.length) continue; // 还没有建立衣橱的角色不打扰
      await decideSuQingOutfitAndPose(c, { occasion: '今日晨间日常穿搭', allowPresets: false, now }, deps);
      styled++;
    } catch (e) {
      log('warn', `[WardrobeStylist] 晨间自主换装跳过 companion=${c.id}: ${e.message}`);
    }
  }
  if (styled > 0) log('info', `[WardrobeStylist] 每日晨间自主穿搭完成 styled=${styled}`);
  return { styled };
}
