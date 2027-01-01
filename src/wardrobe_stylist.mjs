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
  listWardrobeOutfitSets,
  wearWardrobeOutfitSet,
  WARDROBE_SEASONS,
  WARDROBE_OCCASIONS,
  inferWardrobeTaxonomy,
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
import {
  getLiveWeather,
  getCachedLiveWeather,
  formatWeatherStylistLine,
  formatWeatherSummaryShort,
} from './utils/weather.mjs';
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
    setId: payload.setId || null,
    setName: payload.setName ? String(payload.setName).trim().slice(0, 60) : null,
    occasion: String(payload.occasion || '').trim().slice(0, 40),
    targetOccasion: WARDROBE_OCCASIONS.includes(payload.targetOccasion) ? payload.targetOccasion : 'daily',
    weather: payload.weather ? String(payload.weather).trim().slice(0, 80) : null,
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

/**
 * 判断姿势是否可进入苏晴自主拍照候选池：放开全部单人姿势（含全身性感、半身撩人等），仅排除双人合影姿势。
 */
export function isNaturalOotdPose(pose) {
  if (!pose) return false;
  if (pose.kind === 'couple') return false;
  const idLower = String(pose.id || '').toLowerCase();
  if (idLower.includes('pair60')) return false;
  return true;
}

function pickBalancedNaturalPoses(allPoses = [], limit = 24) {
  const pool = allPoses.filter(isNaturalOotdPose);
  const effectivePool = pool.length ? pool : allPoses;
  const shuffle = (arr) => [...arr].sort(() => Math.random() - 0.5);
  const isSexyPose = (p) => {
    const idLower = String(p?.id || '').toLowerCase();
    const txt = `${p?.label || ''} ${p?.tag || ''} ${p?.framingLabel || ''} ${p?.descZh || ''}`;
    return idLower.includes('full_sexy') || /性感|撩人|s形/i.test(txt);
  };
  const isUpperPose = (p) => {
    const idLower = String(p?.id || '').toLowerCase();
    const txt = `${p?.label || ''} ${p?.tag || ''} ${p?.framingLabel || ''}`;
    return idLower.includes('upper') || idLower.includes('closeup') || /半身|特写|自拍|挤胸|上身/.test(txt);
  };
  const builtIn = shuffle(effectivePool.filter(p => !p.isCustom));
  const fullSexy = shuffle(effectivePool.filter(p => p.isCustom && isSexyPose(p)));
  const upperAlluring = shuffle(effectivePool.filter(p => p.isCustom && !isSexyPose(p) && isUpperPose(p)));
  const standing = shuffle(effectivePool.filter(p => p.isCustom && !isSexyPose(p) && !isUpperPose(p) && /站姿/.test(`${p.tag || ''} ${p.label || ''}`)));
  const sitting = shuffle(effectivePool.filter(p => p.isCustom && !isSexyPose(p) && !isUpperPose(p) && !/站姿/.test(`${p.tag || ''} ${p.label || ''}`)));
  const seen = new Set();
  const merged = [];
  for (const bucket of [builtIn.slice(0, 4), fullSexy.slice(0, 6), upperAlluring.slice(0, 6), standing.slice(0, 5), sitting.slice(0, 3), shuffle(effectivePool)]) {
    for (const p of bucket) {
      if (!p?.id || seen.has(p.id)) continue;
      seen.add(p.id);
      merged.push(p);
      if (merged.length >= limit) return merged;
    }
  }
  return merged;
}

const WINTER_GARMENT_RE = /棉衣|毛绒|羊毛|呢子|毛呢|羊绒|羽绒|棉服|棉袄|冲锋衣|毛呢大衣|呢子大衣|双排扣大衣|羊绒大衣|毛绒大衣|长款大衣|皮草|加绒|摇粒绒|羊羔毛|保暖|厚毛衣|高领毛衣|雪地靴|围巾|毛线帽|针织帽|耳罩|保暖手套|毛线手套|皮手套|冬季|down jacket|puffer|parka|wool coat|fleece|shearling|snow boots|winter coat|winter/i;
const SUMMER_GARMENT_RE = /短袖|T恤|背心|吊带|抹胸|无袖|露脐|短裤|热裤|凉鞋|人字拖|拖鞋|防晒衣|雪纺|薄纱|真丝|短款连衣裙|迷你裙|露肩|一字肩|露背|夏季|t-shirt|\btee\b|tank top|camisole|sleeveless|crop top|shorts|sandals|summer dress|sundress|slip dress|chiffon|mini dress|summer/i;
const COOL_GARMENT_RE = /棒球服|风衣|大衣|外套|夹克|西装|皮衣|牛仔外套|针织开衫|开衫|卫衣|毛衣|针织衫|长靴|马丁靴|灯芯绒|丝绒|长裤|牛仔裤|秋冬|秋季|春季|varsity|bomber|trench|blazer|cardigan|hoodie|sweater|knitwear|corduroy|boots/i;
const ACCESSORY_WINTER_RE = /围巾|毛线帽|针织帽|耳罩|保暖手套|毛线手套|皮手套|scarf|beanie|winter gloves/i;
const LIGHT_OUTERWEAR_RE = /防晒衣|防晒|薄款|轻薄|雪纺|冰丝|蕾丝/i;
const BARE_STOCKINGS_RE = /丝袜/i;
const LINED_WINTER_RE = /加绒|保暖|发热|厚/i;
const PARTY_WEAR_RE = /派对礼服|晚礼服|舞会礼服|evening gown/i;
const PARTY_OCCASION_RE = /派对|晚宴|礼服|舞会|聚会|party|gala/i;
const SPECIAL_ROMANTIC_GARMENT_RE = /文胸|胸罩|内裤|性感|泳装|泳衣|比基尼|\blingerie\b|\bsexy\s+outfit\b|\bswimsuit\b|\bbikini\b/i;
const SPECIAL_TAG_OR_COLOR_RE = /^(?:内衣|性感|泳装)$/u;
const EXPLICIT_ROMANTIC_OCCASION_RE = /泳装|游泳|海边|沙滩|海滩|温泉|泳池|内衣|性感|情到深处|撒娇|暧昧|撩|想你|想看|私房|福利|亲亲|抱抱|睡前|swimsuit|bikini|beach|pool|lingerie|sexy|flirt/i;

function isIntimateOrSexyGarment(item) {
  if (!item || typeof item !== 'object') return false;
  const presetId = String(item.presetId ?? item.preset_id ?? (typeof item.id === 'string' ? item.id : '')).trim();
  if (/^pw_cos_(?:LNG|SXY|SWM)-/i.test(presetId)) return true;
  const color = String(item.color || '').trim();
  if (SPECIAL_TAG_OR_COLOR_RE.test(color)) return true;
  const rawTags = Array.isArray(item.styleTags)
    ? item.styleTags
    : Array.isArray(item.style_tags)
      ? item.style_tags
      : (() => { try { const p = JSON.parse(item.style_tags || '[]'); return Array.isArray(p) ? p : []; } catch { return []; } })();
  if (rawTags.some(t => SPECIAL_TAG_OR_COLOR_RE.test(String(t || '').trim()))) return true;
  const desc = [
    item.name,
    item.visualPrompt,
    item.visual_prompt,
    item.descZh,
    item.desc_zh,
    rawTags.join(' '),
  ].filter(Boolean).join(' ');
  return SPECIAL_ROMANTIC_GARMENT_RE.test(desc);
}

/**
 * 全部服装（含内衣/性感/泳装）已对苏晴开放自主选择，不再屏蔽任何品类。
 */
export function isAutoStylistExcludedGarment() {
  return false;
}

function garmentDescriptor(item) {
  if (!item || typeof item !== 'object') return '';
  const tags = Array.isArray(item.styleTags)
    ? item.styleTags.join(' ')
    : Array.isArray(item.style_tags)
      ? item.style_tags.join(' ')
      : String(item.style_tags || '');
  return [
    item.name,
    item.category,
    item.color,
    item.material,
    tags,
    item.visualPrompt,
    item.visual_prompt,
  ].filter(Boolean).join(' ');
}

export function classifyGarmentWarmth(item) {
  if (!item || typeof item !== 'object') return 'all';
  const slot = String(item.slot || '').trim().toLowerCase();
  const text = garmentDescriptor(item);
  if (slot === 'bag' || slot === 'eyewear' || slot === 'earrings' || slot === 'hair_acc' || slot === 'safety_shorts' || slot === 'inner_bottom') {
    return 'all';
  }
  if (slot === 'accessory' || slot === 'headwear' || slot === 'neckwear' || slot === 'hand_acc') {
    return ACCESSORY_WINTER_RE.test(text) ? 'winter' : 'all';
  }
  if (slot === 'tights') {
    return (LINED_WINTER_RE.test(text) || WINTER_GARMENT_RE.test(text)) ? 'winter' : 'summer';
  }
  if (slot === 'socks') {
    return (LINED_WINTER_RE.test(text) || /毛线|羊毛|羊绒|厚袜/.test(text)) ? 'winter' : 'all';
  }
  if (slot === 'inner_top') {
    return (LINED_WINTER_RE.test(text) || WINTER_GARMENT_RE.test(text)) ? 'winter' : 'all';
  }
  if (BARE_STOCKINGS_RE.test(text) && !LINED_WINTER_RE.test(text) && !WINTER_GARMENT_RE.test(text)) return 'summer';
  if (WINTER_GARMENT_RE.test(text)) return 'winter';
  if (SUMMER_GARMENT_RE.test(text) && slot !== 'outerwear' && !/外套|毛衣|针织|丝绒|毛绒|秋冬|冬季/.test(text)) return 'summer';
  if (SUMMER_GARMENT_RE.test(text) && LIGHT_OUTERWEAR_RE.test(text)) return 'summer';
  if (COOL_GARMENT_RE.test(text) || slot === 'outerwear') return 'cool';
  if (SUMMER_GARMENT_RE.test(text)) return 'summer';
  return 'all';
}

export function resolveTargetOccasion({ occasion = '', currentScene = '', now = new Date() } = {}) {
  const occ = String(occasion || '');
  const sc = String(currentScene || '');
  if (/派对|晚宴|礼服|舞会|庆典|跨年|正式场合|party|gala|formal/i.test(occ)) return 'formal';
  if (/居家|睡衣|睡前|宅家|家居服|在家窝|卧室|home|pajama|lounge/i.test(occ)) return 'home';
  let shHour = 12;
  try {
    shHour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', hour: 'numeric', hourCycle: 'h23' }).format(now)) % 24;
  } catch { /* ignore */ }
  const isAtHomeNight = (shHour >= 21 || shHour < 7) && /在家|家里|卧室|宿舍|客厅|床/.test(sc);
  const explicitGoingOut = /出门|逛街|散步|约会|上班|咖啡|公园|聚会|室外|户外/.test(occ);
  if (isAtHomeNight && !explicitGoingOut) return 'home';
  return 'daily';
}

export function isGarmentSuitableForWeather(item, { weather = null, season = '春季', occasion = '', targetOccasion = null } = {}) {
  const tier = weather?.thermalTier || (season === '冬季' ? 'cold' : season === '夏季' ? 'warm' : 'mild');
  const effectiveOccasion = targetOccasion || resolveTargetOccasion({ occasion });
  if (isIntimateOrSexyGarment(item)) {
    return true;
  }
  const itemOcc = WARDROBE_OCCASIONS.includes(item?.occasion) ? item.occasion : inferWardrobeTaxonomy(item).occasion;
  const warmth = classifyGarmentWarmth(item);
  const slot = String(item?.slot || '').trim().toLowerCase();
  const text = garmentDescriptor(item);

  if (effectiveOccasion === 'daily' && (itemOcc === 'formal' || itemOcc === 'home')) {
    return false;
  }
  if (effectiveOccasion === 'home') {
    if (itemOcc === 'formal') return false;
    if ((slot === 'outerwear' && warmth === 'winter') || /靴|高跟鞋|大衣|羽绒服|冲锋衣/i.test(text)) {
      return false;
    }
  }
  if (effectiveOccasion === 'formal') {
    if (tier === 'cold' && itemOcc === 'formal') {
      const sgFormal = WARDROBE_SEASONS.includes(item?.season_group) ? item.season_group : null;
      return sgFormal !== 'summer' && warmth !== 'summer';
    }
  } else if (PARTY_WEAR_RE.test(text)) {
    if (PARTY_OCCASION_RE.test(occasion || '')) return true;
    if (tier === 'cold' || tier === 'cool') return false;
  }

  const sg = WARDROBE_SEASONS.includes(item?.season_group) ? item.season_group : null;
  if (sg && sg !== 'all_season') {
    if ((tier === 'warm' || tier === 'mild') && sg === 'winter') return false;
    if ((tier === 'cold' || tier === 'cool') && sg === 'summer') return false;
  }

  if (tier === 'warm') {
    if (warmth === 'winter') return false;
    if (slot === 'outerwear' && warmth !== 'summer' && !LIGHT_OUTERWEAR_RE.test(text)) return false;
    return true;
  }
  if (tier === 'mild') return warmth !== 'winter';
  if (tier === 'cold' || tier === 'cool') return warmth !== 'summer';
  return true;
}

function isSetSuitableForWeather(setObj, { weather = null, season = '春季', occasion = '', targetOccasion = 'daily' } = {}) {
  if (!setObj || !Array.isArray(setObj.items) || !setObj.items.length) return false;
  const tier = weather?.thermalTier || (season === '冬季' ? 'cold' : season === '夏季' ? 'warm' : 'mild');
  const setOcc = WARDROBE_OCCASIONS.includes(setObj.occasion) ? setObj.occasion : 'daily';
  if (targetOccasion === 'daily' && (setOcc === 'formal' || setOcc === 'home')) return false;
  if (targetOccasion === 'home' && setOcc === 'formal') return false;
  const sg = WARDROBE_SEASONS.includes(setObj.season_group) ? setObj.season_group : 'all_season';
  if (sg !== 'all_season') {
    if ((tier === 'warm' || tier === 'mild') && sg === 'winter') return false;
    if ((tier === 'cold' || tier === 'cool') && sg === 'summer') return false;
  }
  return setObj.items.some(it => isGarmentSuitableForWeather(it, { weather, season, occasion, targetOccasion }));
}

function occasionRankForTarget(item, targetOccasion) {
  const itemOcc = WARDROBE_OCCASIONS.includes(item?.occasion) ? item.occasion : inferWardrobeTaxonomy(item).occasion;
  if (targetOccasion === 'home') return itemOcc === 'home' ? 0 : 1;
  if (targetOccasion === 'formal') return itemOcc === 'formal' ? 0 : 1;
  return itemOcc === 'daily' ? 0 : 1;
}

function warmthRankForTier(item, tier) {
  const w = classifyGarmentWarmth(item);
  if (tier === 'cold') return w === 'winter' ? 0 : w === 'cool' ? 1 : w === 'all' ? 2 : 3;
  if (tier === 'cool') return w === 'cool' ? 0 : (w === 'winter' || w === 'all') ? 1 : 3;
  if (tier === 'warm') return w === 'summer' ? 0 : w === 'all' ? 1 : w === 'cool' ? 2 : 3;
  return (w === 'cool' || w === 'all') ? 0 : w === 'summer' ? 1 : 3;
}

function isExtremeThermalMismatch(item, { weather = null, season = '春季' } = {}) {
  const tier = weather?.thermalTier || (season === '冬季' ? 'cold' : season === '夏季' ? 'warm' : 'mild');
  const warmth = classifyGarmentWarmth(item);
  return (tier === 'warm' && warmth === 'winter') || (tier === 'cold' && warmth === 'summer');
}

function currentSeasonZh(now = new Date()) {
  const month = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', month: 'numeric' }).format(now));
  if (month >= 3 && month <= 5) return '春季';
  if (month >= 6 && month <= 8) return '夏季';
  if (month >= 9 && month <= 11) return '秋季';
  return '冬季';
}

function presetMatchesPreferredSeasons(preset, preferredSeasons = []) {
  if (!preferredSeasons.length) return false;
  const tags = Array.isArray(preset?.styleTags) ? preset.styleTags : [];
  const expanded = new Set(preferredSeasons);
  if (expanded.has('冬季') || expanded.has('秋季')) expanded.add('秋冬');
  if (expanded.has('春季') || expanded.has('夏季')) expanded.add('春夏');
  return [...expanded].some(s => preset?.color === s || tags.includes(s));
}

function pickCandidateClosetSample(candidateWardrobe = [], { targetOccasion = 'daily', mood = '', occasion = '', limit = 24 } = {}) {
  const preferRomantic = EXPLICIT_ROMANTIC_OCCASION_RE.test(`${occasion} ${mood}`)
    || /害羞|撒娇|暧昧|温柔|撩/.test(mood)
    || targetOccasion === 'home';
  const intimateCap = preferRomantic ? 10 : 6;
  const regularItems = candidateWardrobe.filter(it => !isIntimateOrSexyGarment(it));
  const intimateItems = candidateWardrobe.filter(isIntimateOrSexyGarment);
  const shuffledIntimate = [...intimateItems].sort(() => Math.random() - 0.5).slice(0, intimateCap);
  const picked = [];
  const seen = new Set();

  if (preferRomantic) {
    for (const it of shuffledIntimate) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      picked.push(it);
    }
  }
  const regQuota = Math.max(8, limit - intimateCap);
  for (const it of regularItems) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    picked.push(it);
    if (picked.length >= regQuota + (preferRomantic ? shuffledIntimate.length : 0)) break;
  }
  if (!preferRomantic) {
    for (const it of shuffledIntimate) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      picked.push(it);
      if (picked.length >= limit) break;
    }
  }
  for (const it of candidateWardrobe) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    picked.push(it);
    if (picked.length >= limit) break;
  }
  return picked.slice(0, limit);
}

function pickFallbackOutfitAndPose({ wardrobeItems, presets, savedSets = [], poses, expressions = [], companionId = 'anon', season, weather = null, occasion = '', targetOccasion = 'daily', mood }) {
  // 优先从衣橱已有且当前没在穿、且贴合当前天气温区与场合的单品中挑一套新鲜组合；若遇暧昧/情到深处场景则自然纳入性感/内衣/泳装
  const tier = weather?.thermalTier || (season === '冬季' ? 'cold' : season === '夏季' ? 'warm' : 'mild');
  const preferRomantic = EXPLICIT_ROMANTIC_OCCASION_RE.test(`${occasion || ''} ${mood || ''}`);
  const ownedAll = wardrobeItems.filter(it => it.status === 'owned');
  const ownedSuitable = ownedAll.filter(it => isGarmentSuitableForWeather(it, { weather, season, occasion, targetOccasion }));
  const ownedPool = ownedSuitable.length ? ownedSuitable : ownedAll;
  const preferredSeasons = weather?.preferredSeasons?.length ? weather.preferredSeasons : [season];
  const suitablePresets = presets.filter(p => isGarmentSuitableForWeather(p, { weather, season, occasion, targetOccasion }));
  const winterMainPresets = suitablePresets.filter(p =>
    ['outerwear', 'top', 'bottom', 'dress', 'full_outfit'].includes(normalizeWardrobeSlot(p.slot, p.category, p.name))
    && !isIntimateOrSexyGarment(p)
    && (presetMatchesPreferredSeasons(p, ['冬季']) || classifyGarmentWarmth(p) === 'winter'),
  );
  const winterPresets = winterMainPresets.length
    ? winterMainPresets
    : suitablePresets.filter(p => !isIntimateOrSexyGarment(p) && (presetMatchesPreferredSeasons(p, ['冬季']) || classifyGarmentWarmth(p) === 'winter'));
  const lacksWinterCloset = targetOccasion !== 'home' && !preferRomantic && tier === 'cold' && !ownedPool.some(it => classifyGarmentWarmth(it) === 'winter') && winterPresets.length > 0;
  let chosenSetId = null;
  let chosenWardrobeIds = [];
  let chosenPresetId = null;

  const matchingSet = savedSets.find(s =>
    (targetOccasion === 'home' ? s.occasion === 'home' : (targetOccasion === 'formal' ? s.occasion === 'formal' : s.occasion === 'daily'))
    && s.items?.some(it => it.status !== 'wearing'),
  );

  if (matchingSet && ownedPool.length < 2 && !lacksWinterCloset) {
    chosenSetId = matchingSet.id;
  } else if (ownedPool.length >= 2 && !lacksWinterCloset) {
    // 非亲密/居家特指场景下优先按日常场合与温区排序，仍允许全部品类并存；若显式触及暧昧/性感诉求则优先展现性感私密款
    const sorted = [...ownedPool].sort((a, b) => {
      if (preferRomantic) {
        const drRomantic = (isIntimateOrSexyGarment(a) ? 0 : 1) - (isIntimateOrSexyGarment(b) ? 0 : 1);
        if (drRomantic !== 0) return drRomantic;
      }
      const dor = occasionRankForTarget(a, targetOccasion) - occasionRankForTarget(b, targetOccasion);
      if (dor !== 0) return dor;
      const dr = warmthRankForTier(a, tier) - warmthRankForTier(b, tier);
      if (dr !== 0) return dr;
      if (!preferRomantic && targetOccasion !== 'home') {
        const dIntimate = (isIntimateOrSexyGarment(a) ? 1 : 0) - (isIntimateOrSexyGarment(b) ? 1 : 0);
        if (dIntimate !== 0) return dIntimate;
      }
      return Number(a.wear_count || 0) - Number(b.wear_count || 0);
    });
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
    const seasonAndWarmth = suitablePresets.filter(p => presetMatchesPreferredSeasons(p, preferredSeasons));
    const pool = lacksWinterCloset
      ? winterPresets
      : (seasonAndWarmth.length ? seasonAndWarmth : (suitablePresets.length ? suitablePresets : presets));
    const pick = pool[Math.floor(Math.random() * pool.length)];
    chosenPresetId = pick.id;
  } else if (wardrobeItems.length > 0) {
    const fallbackSuitable = wardrobeItems
      .filter(it => isGarmentSuitableForWeather(it, { weather, season, occasion, targetOccasion }))
      .sort((a, b) => {
        const dor = occasionRankForTarget(a, targetOccasion) - occasionRankForTarget(b, targetOccasion);
        return dor !== 0 ? dor : (warmthRankForTier(a, tier) - warmthRankForTier(b, tier));
      });
    const pick = fallbackSuitable[0] || wardrobeItems[0];
    chosenWardrobeIds = [pick.id];
  }

  const chosenPose = poses.length ? poses[Math.floor(Math.random() * poses.length)] : null;
  const pickedExpr = pickExpressionForMood(mood, companionId, { poseHint: chosenPose?.expressionPrompt || '' })
    || (expressions.length ? expressions[Math.floor(Math.random() * expressions.length)] : null);
  const moodWord = mood || '轻松';
  const weatherLead = weather ? `${weather.city || '杭州'}今天${weather.conditionZh}${weather.tempC}℃` : `今天是${season}`;
  const note = chosenSetId
    ? `${weatherLead}，换回保存好的那套搭配，配上「${chosenPose?.label || '自然'}」姿势刚刚好～`
    : chosenPresetId
      ? `${weatherLead}，心情${moodWord}，我想试试衣橱灵感库里这身新搭配，再摆个「${chosenPose?.label || '自然'}」姿势拍给你看～`
      : `${weather ? `${weatherLead}，` : ''}${targetOccasion === 'home' ? '在家穿得舒舒服服最重要，' : ''}挑了这身搭配，配上「${chosenPose?.label || '自然'}」姿势应该挺出片的！`;

  return { chosenSetId, chosenWardrobeIds, chosenPresetId, poseId: chosenPose?.id || null, expressionId: pickedExpr?.id || null, note };
}

function pickBalancedPresetPool(seasonalPresets = [], fallbackPresets = [], limit = 24) {
  const ordered = [...seasonalPresets, ...fallbackPresets];
  const slotCaps = {
    top: 3, outerwear: 3, bottom: 3, dress: 3, shoes: 2, bag: 2, accessory: 2, full_outfit: 5,
  };
  const slotCounts = new Map();
  const picked = [];
  const pickedIds = new Set();
  const intimateSample = [...ordered.filter(isIntimateOrSexyGarment)].sort(() => Math.random() - 0.5).slice(0, 4);
  for (const p of intimateSample) {
    if (pickedIds.has(p.id)) continue;
    picked.push(p);
    pickedIds.add(p.id);
  }
  for (const p of ordered) {
    if (pickedIds.has(p.id)) continue;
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
  weather = undefined,
} = {}, deps = {}) {
  if (!companion?.id) throw new Error('missing companion');
  const season = currentSeasonZh(now);
  const mood = String(companion.current_mood || '开心').trim();
  const targetOccasion = resolveTargetOccasion({ occasion, currentScene: companion.current_scene || '', now });
  const liveWeather = weather !== undefined
    ? weather
    : (deps.getWeather
      ? await deps.getWeather()
      : (deps.extractJson ? getCachedLiveWeather(now) : await getLiveWeather({ now })));
  const wardrobeItems = listWardrobeItems(companion.id, { status: ['wearing', 'owned'], limit: 2000 }) || [];
  const savedSets = listWardrobeOutfitSets(companion.id, { limit: 40 }) || [];
  const allPresets = allowPresets ? listOutfitPresets() : [];
  const allPoses = listPoses({ kind: 'solo' });

  // 全部品类与全部单人姿势均对苏晴开放：常规外出仍优先应季穿搭，情到深处/暧昧/居家时刻可自由挑性感、内衣、泳装与撩人姿势
  const tier = liveWeather?.thermalTier || (season === '冬季' ? 'cold' : season === '夏季' ? 'warm' : 'mild');
  const preferRomantic = EXPLICIT_ROMANTIC_OCCASION_RE.test(`${occasion} ${mood}`);
  const suitableWardrobe = wardrobeItems.filter(it => isGarmentSuitableForWeather(it, { weather: liveWeather, season, occasion, targetOccasion }));
  const candidateWardrobe = [...(suitableWardrobe.length ? suitableWardrobe : wardrobeItems)].sort((a, b) => {
    if (preferRomantic) {
      const drRomantic = (isIntimateOrSexyGarment(a) ? 0 : 1) - (isIntimateOrSexyGarment(b) ? 0 : 1);
      if (drRomantic !== 0) return drRomantic;
    }
    const dor = occasionRankForTarget(a, targetOccasion) - occasionRankForTarget(b, targetOccasion);
    if (dor !== 0) return dor;
    const dr = warmthRankForTier(a, tier) - warmthRankForTier(b, tier);
    if (dr !== 0) return dr;
    if (!preferRomantic && targetOccasion !== 'home') {
      const dIntimate = (isIntimateOrSexyGarment(a) ? 1 : 0) - (isIntimateOrSexyGarment(b) ? 1 : 0);
      if (dIntimate !== 0) return dIntimate;
    }
    return 0;
  });
  const closetSample = pickCandidateClosetSample(candidateWardrobe, { targetOccasion, mood, occasion, limit: 24 });
  const suitableSets = savedSets
    .filter(s => isSetSuitableForWeather(s, { weather: liveWeather, season, occasion, targetOccasion }))
    .slice(0, 12);

  const preferredSeasons = liveWeather?.preferredSeasons?.length ? liveWeather.preferredSeasons : [season];
  const suitablePresets = allPresets.filter(p => isGarmentSuitableForWeather(p, { weather: liveWeather, season, occasion, targetOccasion }));
  const presetBasePool = suitablePresets.length ? suitablePresets : allPresets;
  const seasonalPresets = presetBasePool.filter(p => presetMatchesPreferredSeasons(p, preferredSeasons));
  const otherSuitablePresets = presetBasePool.filter(p => !seasonalPresets.includes(p));
  const presetPool = pickBalancedPresetPool(seasonalPresets, otherSuitablePresets, 24);
  const closetLacksWinter = targetOccasion !== 'home' && !preferRomantic && tier === 'cold' && presetPool.length > 0 && !suitableWardrobe.some(it => !isIntimateOrSexyGarment(it) && classifyGarmentWarmth(it) === 'winter');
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
  const weatherLine = formatWeatherStylistLine(liveWeather);
  if (candidateWardrobe.length > 0 || suitableSets.length > 0 || presetPool.length > 0) {
    const closetSummary = closetSample.map(it =>
      `id:${it.id} [${it.slot}/${it.season_group || 'all_season'}/${it.occasion || 'daily'}/${it.status}/穿${it.wear_count || 0}次${it.gifted_by === 'user' ? '/他送的' : ''}] ${it.name}${it.color ? `(${it.color})` : ''}`,
    ).join('\n');
    const setSummary = suitableSets.map(s =>
      `set:${s.id} [${s.season_group}/${s.occasion}/穿${s.wear_count || 0}次] ${s.name}（含：${s.items.map(i => i.name).join(' + ')}）`,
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

    const weatherClause = weatherLine
      ? `当前天气与体感（${weatherLine}）`
      : `当前季节（${season}）`;
    const occasionNote = targetOccasion === 'home'
      ? '本次场合为【居家/睡前放松】：优先选舒适居家服/睡衣、私密内衣或纯欲性感穿搭，绝不穿厚重羽绒服或长靴。'
      : targetOccasion === 'formal'
        ? '本次场合为【正式派对/晚宴】：优先挑礼服、性感裙装或精致套装。'
        : '本次场合为【日常恋爱互动】：外出场景优先贴合当前温度与天气的应季穿搭；若是想跟对象撒娇、暧昧、发微辣性感照片，也完全可以选性感裙装、泳装或内衣。';
    const stylistSystemPrompt = '你是衣橱主理人穿搭决策助手。只输出严格 JSON，不要额外解释或代码块。';
    const prompt = [
      `你是${companion.name || '苏晴'}，现在是你自己衣橱的主理人（恋爱陪伴对象视图）。请结合${weatherClause}、${occasionNote}、你现在的心情（${mood}）${todayScheduleText ? `、今日安排（${todayScheduleText}）` : ''}${occasion ? `、对方提到的场景需求（${occasion}）` : ''}，自主决定今天要穿哪一套衣服（可直接选【已保存套装方案】整套穿，或从已有衣橱挑 1-3 件不同槽位叠穿，也可以从灵感库挑一套新衣服），并选一个最搭的拍照姿势${exprPool.length ? '与面部表情' : ''}！`,
      '开放权限说明：整个衣橱与服装库（含日常四季、礼服、泳装、性感、内衣）以及全部单人姿势库（含全身性感、半身/近景撩人等全部单人姿势）都完全对你开放！如果是正常白天出门散步/上课/上班，按气温挑保暖或清爽的日常穿搭（冷天不穿轻薄夏T，热天不穿厚冬装）；但如果是晚间居家、亲密撒娇、情到深处想拍性感私房照给对象看，大胆选性感/内衣/泳装款和撩人姿势即可！有他送过且好久没穿的宝贝也可以优先宠幸。',
      closetLacksWinter ? '注意：当前衣橱里暂无冬季厚实保暖主件（羽绒服/棉衣/毛绒大衣），今天偏冷，请优先从【服装灵感库】挑选冬季保暖穿搭！' : '',
      setSummary ? `【已保存套装方案】\n${setSummary}` : '',
      closetSummary ? `【你已有衣橱】\n${closetSummary}` : '【你已有衣橱】暂时空着，请直接从灵感库选一套。',
      presetSummary ? `【服装灵感库】\n${presetSummary}` : '',
      poseSummary ? `【姿势库】\n${poseSummary}` : '',
      exprSummary ? `【表情库】\n${exprSummary}` : '',
      '只返回严格 JSON：',
      '{"source":"set|wardrobe|preset","set_id":数字ID或null,"wardrobe_ids":[数字ID],"preset_id":"预设ID或空字符串","pose_id":"姿势ID","expression_id":"表情ID或空字符串","stylist_note":"用第一人称自然口吻写20-55字今日搭配小心思（像发朋友圈或跟对象撒娇分享穿搭）"}',
    ].filter(Boolean).join('\n\n');

    try {
      const raw = await callStructured(stylistSystemPrompt, prompt, { maxTokens: 320, temperature: 0.7 });
      const parsed = parseStylistJson(typeof raw === 'string' ? raw : JSON.stringify(raw || ''));
      if (parsed && typeof parsed === 'object') {
        const parsedSetId = parsed.set_id != null && suitableSets.some(s => s.id === Number(parsed.set_id))
          ? Number(parsed.set_id)
          : null;
        const rawValidIds = Array.isArray(parsed.wardrobe_ids)
          ? parsed.wardrobe_ids.map(Number).filter(id => wardrobeItems.some(w => w.id === id))
          : [];
        const suitableValidIds = suitableWardrobe.length
          ? rawValidIds.filter(id => suitableWardrobe.some(w => w.id === id))
          : rawValidIds;
        const validIds = suitableValidIds.length > 0
          ? suitableValidIds
          : rawValidIds.filter(id => {
              const item = wardrobeItems.find(w => w.id === id);
              return item && !isExtremeThermalMismatch(item, { weather: liveWeather, season });
            });
        const validPreset = typeof parsed.preset_id === 'string' && presetPool.some(p => p.id === parsed.preset_id)
          ? parsed.preset_id
          : null;
        const validPose = typeof parsed.pose_id === 'string' && getPoseById(parsed.pose_id)
          ? parsed.pose_id
          : null;
        const validExpr = typeof parsed.expression_id === 'string' && getExpressionById(parsed.expression_id)
          ? parsed.expression_id
          : null;
        const useSet = Boolean(parsedSetId && (parsed.source === 'set' || (!validIds.length && !validPreset)));
        const usePreset = Boolean(!useSet && validPreset && (parsed.source === 'preset' || !validIds.length));
        const useWardrobe = Boolean(!useSet && !usePreset && validIds.length > 0);
        if (useSet || usePreset || useWardrobe) {
          decision = {
            chosenSetId: useSet ? parsedSetId : null,
            chosenWardrobeIds: useWardrobe ? validIds : [],
            chosenPresetId: usePreset ? validPreset : null,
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

  const applyDecision = async (candDecision) => {
    let items = [];
    let outfitSet = null;
    if (candDecision.chosenSetId) {
      const wornSetRes = wearWardrobeOutfitSet(companion.id, candDecision.chosenSetId);
      if (wornSetRes?.items?.length) {
        outfitSet = wornSetRes.set;
        items = wornSetRes.items;
      }
    } else if (candDecision.chosenPresetId) {
      const preset = getOutfitPresetById(candDecision.chosenPresetId);
      if (preset) {
        const existing = findWardrobeItemByPreset(companion.id, preset);
        if (existing) {
          const worn = wearWardrobeItem(companion.id, existing.id, { replaceAllWearing: true });
          if (worn) items = [worn];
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
          items = [created];
        }
      }
    } else if (candDecision.chosenWardrobeIds.length > 0) {
      const bySlot = new Map();
      for (const wid of candDecision.chosenWardrobeIds) {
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
        if (worn) items.push(worn);
      }
    }
    return { items, outfitSet };
  };

  if (!decision) {
    decision = pickFallbackOutfitAndPose({
      wardrobeItems: candidateWardrobe,
      presets: presetPool,
      savedSets: suitableSets,
      poses: posePool,
      expressions: exprPool,
      companionId: companion.id,
      season,
      weather: liveWeather,
      occasion,
      targetOccasion,
      mood,
    });
  }

  // 执行换装落地（确保旧在穿衣服干净脱下，换上苏晴自己选好的造型）
  let { items: appliedItems, outfitSet: appliedSet } = await applyDecision(decision);
  if (!appliedItems.length && (candidateWardrobe.length || presetPool.length || suitableSets.length)) {
    const fallbackDecision = pickFallbackOutfitAndPose({
      wardrobeItems: candidateWardrobe,
      presets: presetPool,
      savedSets: suitableSets,
      poses: posePool,
      expressions: exprPool,
      companionId: companion.id,
      season,
      weather: liveWeather,
      occasion,
      targetOccasion,
      mood,
    });
    const fbApplied = await applyDecision(fallbackDecision);
    if (fbApplied.items.length) {
      decision = {
        ...fallbackDecision,
        poseId: decision.poseId || fallbackDecision.poseId,
        expressionId: decision.expressionId || fallbackDecision.expressionId,
      };
      appliedItems = fbApplied.items;
      appliedSet = fbApplied.outfitSet;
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
    setId: appliedSet?.id || null,
    setName: appliedSet?.name || null,
    occasion,
    targetOccasion,
    weather: liveWeather ? formatWeatherSummaryShort(liveWeather) : null,
    decidedAt: now.toISOString(),
  });

  log('info', `[WardrobeStylist] autonomous pick companion=${companion.id} occ=${targetOccasion} items=[${appliedItems.map(i => i.id).join(',')}] set=${appliedSet?.id || 'none'} pose=${chosenPose?.id || 'auto'} expr=${chosenExpression?.id || 'auto'}`);
  return {
    items: appliedItems,
    outfitSet: appliedSet || null,
    pose: chosenPose,
    expression: chosenExpression,
    stylistNote: stylistRecord,
    targetOccasion,
    weather: liveWeather || null,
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
