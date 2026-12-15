/**
 * 照片请求意图检测。
 *
 * v1.10.38 起：regex 是 fast path（命中即返回 strong），不命中再用 LLM 二分类
 * 兜底。终结"每个新口语 → 加 regex → 发版"循环。
 */

import { extractStructuredInfo } from './ai.mjs';
import { log } from './logger.mjs';
import { getPoseById, listExpressions } from './pose_outfit_library.mjs';

function normalizeText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[，。！？!?、,.~～…"'“”‘’：:；;（）()【】[\]{}<>《》]/g, '');
}

const STRONG_PATTERNS = [
  { re: /发(?:张|个|一张)?照片/, reason: '要求发送照片' },
  { re: /发(?:张|个|一张)?自拍/, reason: '要求发送自拍' },
  { re: /自拍(?:看看|看一下|给我|一张)?/, reason: '要求自拍' },
  { re: /拍(?:一张|张)(?:给我|看看|看一下)?/, reason: '要求拍一张' },
  { re: /让我看(?:看|一下)你/, reason: '要求看你' },
  { re: /想看(?:看|一下)?你/, reason: '表达想看你' },
  { re: /看(?:看|一下)你在干嘛/, reason: '要求看当前状态' },
  { re: /你在干嘛给我看看/, reason: '要求看当前状态' },
  { re: /给我看(?:一下|下|看)?你/, reason: '要求看你' },
  { re: /爆照/, reason: '要求爆照' },
  { re: /发图(?:看看|看一下)?/, reason: '要求发图' },
  { re: /来(?:张|个)图/, reason: '要求发图' },
  { re: /再(?:发|来)(?:张|一张|个)/, reason: '要求再发一张' },
  { re: /再拍(?:张|一张|个)/, reason: '要求再拍一张' },
  { re: /照片再发(?:张|一张)?/, reason: '要求再发照片' },
  { re: /秀(?:一下|下)?(?:你|自己)/, reason: '要求秀一下' },
  // v1.10.35: "再给我看看 / 再看一张 / 再来一张看看" 类隐式 follow-up
  // 用户上一条已收到 photo，自然延续上下文要再来一张。原 STRONG L23 要求
  // 结尾必带"你"，但口语对话很少完整说"你"。
  { re: /再(?:给我)?看(?:看|一下|一张)/, reason: '要求再看一张' },
  { re: /再来一张/, reason: '要求再来一张' },
  { re: /多发(?:张|一张|几张|两张)/, reason: '要求多发几张' },
  { re: /换(?:个角度|个姿势)?(?:拍|再拍|发)/, reason: '要求换姿势再拍' },
  // 也补 "给我看看" 不带"你"的常见口语写法
  { re: /^(?:再)?给我看(?:看|一下|一张)?[嘛吧呀啊呢]?$/, reason: '要求再看一张（短口语）' },
  // v1.10.37: "看看你 / 看一下你 / 看你..." 无前缀的看你请求
  // （原 STRONG 都要求 "再/给我/让我/想" 等前缀，遗漏了赤裸 "看你"）
  { re: /^看(?:看|一下|一眼|一张)?你/, reason: '要求看你（无前缀短口语）' },
  { re: /看(?:看|一下)你(?:呀|嘛|呢|啊|吧|呗|好不|长什么|漂不|美不|帅不)/, reason: '要求看你（含语气词或追问）' },
  // "你长什么样" / "你什么样子" 类问外貌
  { re: /你长什么(?:样|模样)/, reason: '问外貌' },
  { re: /你(?:是)?什么样(?:子)?/, reason: '问外貌' },
];

const WEAK_PATTERNS = [
  { re: /^(你)?在干嘛(呢|呀|啊)?$/, reason: '询问当前状态' },
  { re: /睡了吗/, reason: '夜间关心' },
  { re: /到家了吗/, reason: '到家关心' },
  { re: /今天好累/, reason: '情绪分享' },
  { re: /想你了/, reason: '想念表达' },
];

const UNSAFE_PHOTO_RE = /(裸|露点|色情|黄片|做爱|性爱|床照|内衣|胸|屁股|性|血腥|自残|杀人|未成年|萝莉|正太)/;

export function detectPhotoIntent(text) {
  const normalized = normalizeText(text);
  if (!normalized) return { type: 'none', reason: '' };

  for (const rule of STRONG_PATTERNS) {
    if (rule.re.test(normalized)) {
      return { type: 'strong_photo_request', reason: rule.reason };
    }
  }

  for (const rule of WEAK_PATTERNS) {
    if (rule.re.test(normalized)) {
      return { type: 'weak_photo_context', reason: rule.reason };
    }
  }

  return { type: 'none', reason: '' };
}

export function hasUnsafePhotoContent(text) {
  return UNSAFE_PHOTO_RE.test(normalizeText(text));
}

/**
 * v1.10.38: regex fast path + LLM 兜底的智能版本。
 * - regex 命中 strong → 直接返回 strong（0 LLM 调用）
 * - regex 不命中 → 调 extractStructuredInfo 让 LLM 判 yes/no（最多 +1 次轻 LLM 调用）
 * - LLM 抛错 → 退回 regex 结果（保守不打扰主流程）
 *
 * @param {string} text
 * @param {Array<{role?:string, direction?:string, content?:string}>} recentMessages 可选最近对话
 * @returns {Promise<{type: 'strong_photo_request'|'weak_photo_context'|'none', reason: string}>}
 */
/**
 * v1.19.5 (issue #237 #1): 检测**她的回复**是否在"答应发图"。
 *
 * 背景：用户说"我看看（你的作业）"不含索图触发词 → photo intent 没启动，但对话模型
 * 顺着人设答应了"那你看吧，别笑我字丑就行"——口头答应了，发图链路根本不知道，
 * 用户等一小时啥也没有。"嘴上答应"和"真的去拍"是两套系统，这里把它们焊上：
 * 出口检测到她答应 → 调用方确定性入队发图。
 *
 * 两档置信防误报：
 * - 强答应：句子里有"拍/照/图/相"实义词（"这就拍""等下拍给你""发你一张照片"）→ 直接算
 * - 弱答应："你看吧 / 给你看"类没有拍照动词 → 还要求用户这条消息确实在要看什么
 *   （"我看看 / 让我看下 / 给我瞅瞅"），双边都对上才算
 * - 否定排除：她说"不拍 / 拍不了 / 怎么拍"不算答应
 *
 * 纯 regex 零 LLM，可被 smoke 确定性回归。
 */
const PROMISE_NEGATE_RE = /(不|别|没法|没办法|不能|不想|懒得|怎么|咋)\s*(拍|发|给你看)|拍不了|发不了/;
const PROMISE_STRONG_RE = /(这就|马上|现在|立刻|等(?:我|下|一下)?|稍等|回头|一会儿?)[^，。!！?？;；]{0,8}(拍|照片?|图|相)|拍(?:一?[张个])?(?:给你|发你)|拍(?:好|完)?了?(?:就)?发(?:给)?你|发(?:给)?你[^，。!！?？;；]{0,4}(照片?|图|一?张)|给你拍/;
const PROMISE_WEAK_RE = /(?:那)?你看吧|给你看看?(?!电影|视频|新闻)|让你看看?|看吧[^，。]{0,6}别笑|你自己看/;
const USER_WANT_LOOK_RE = /(?:我|让我|给我)\s*(?:看看|看一?下|看一眼|瞅瞅|瞧瞧)|想看|发(?:我|给我)|拍(?:给我|一张)/;

export function detectPhotoPromise(assistantText, userText = '') {
  const a = String(assistantText || '');
  if (!a) return { promised: false, reason: '' };
  if (PROMISE_NEGATE_RE.test(a)) return { promised: false, reason: '否定语境' };
  if (PROMISE_STRONG_RE.test(a)) return { promised: true, reason: '强答应（含拍照动词）' };
  if (PROMISE_WEAK_RE.test(a) && USER_WANT_LOOK_RE.test(String(userText || ''))) {
    return { promised: true, reason: '弱答应 + 用户在要看' };
  }
  return { promised: false, reason: '' };
}

export async function detectPhotoIntentSmart(text, recentMessages = []) {
  const r = detectPhotoIntent(text);
  if (r.type === 'strong_photo_request') return r;

  // 不命中 strong（regex 漏识别 / weak / none）→ LLM 兜底
  try {
    const yes = await classifyPhotoIntentWithLLM(text, recentMessages);
    if (yes) {
      log('info', `[photo_intent] LLM 兜底命中 text="${String(text).slice(0, 40)}"`);
      return { type: 'strong_photo_request', reason: 'LLM 判定为请求照片' };
    }
  } catch (e) {
    log('warn', `[photo_intent] LLM 兜底失败: ${e.message}`);
  }
  return r; // 退回 regex 结果（weak 或 none）
}

async function classifyPhotoIntentWithLLM(text, recentMessages) {
  const recent = (Array.isArray(recentMessages) ? recentMessages : [])
    .slice(-6)
    .map(m => `${m.direction === 'in' || m.role === 'user' ? '他' : 'AI'}: ${String(m.content || '').slice(0, 80)}`)
    .filter(Boolean)
    .join('\n');

  const system = '你是一个简单的二分类器。只输出 yes 或 no（小写），不要任何解释或额外文字。';
  const userPrompt = `判断他（对方）最新一条消息是否在请求看 AI 女友（虚拟陪伴对象）的照片 / 自拍 / 外貌。

最近对话上下文：
${recent || '(无)'}

他的最新消息: "${String(text).slice(0, 200)}"

判断标准：
- yes：他在请求看照片 / 自拍 / 当前样子 / 外貌 / 换个姿势再拍 / 再来一张 / 长什么样
- no：普通对话、问候、情绪表达、问其它话题

只回 yes 或 no（小写）。`;

  const reply = await extractStructuredInfo(system, userPrompt, { maxTokens: 5, temperature: 0 });
  return /\byes\b/i.test(String(reply || '').trim());
}

// 相册操作必须在普通索图判断之前处理，避免把重发误当作一次新拍摄。
const PHOTO_CONTEXT = /照片|自拍|合影|[图圖]片|[发發][图圖]|拍(?:一?[张張]|照|好|完|[给給]你)|[这這那]一?[张張]/;
const ALBUM_POSES = [
  [/靠[墙牆]/, 'lean_wall', 'leaning against a wall'],
  [/插兜|插袋/, 'pocket_cool', 'one hand in a pocket'],
  [/窗[边邊]|托腮/, 'window_chin', 'seated by a window, chin resting on one hand'],
  [/回眸|回[头頭]/, 'look_back', 'looking back over one shoulder'],
  [/比耶|[对對][镜鏡]/, 'mirror_peace', 'mirror selfie with a peace sign'],
  [/坐[着著下姿]|坐在/, 'sitting_cafe', 'seated'],
  [/站[着著立姿]|站在|立姿/, 'pocket_cool', 'standing'],
];
const ALBUM_EXPRESSIONS = [
  [/眨眼|wink/, /眨眼|wink/i, 'a playful wink'],
  [/大笑|露[齿齒]笑/, /大笑|露齿笑|laugh/i, 'a big laughing smile'],
  [/微笑|笑一?下|笑[着著]|甜笑/, /微笑|甜笑|smile/i, 'a soft smile'],
  [/酷一?[点點]|[严嚴][肃肅]|不笑/, /严肃|serious/i, 'a calm serious expression'],
];

/** Only use a catalog expression ID when the corresponding reference is installed. */
export function detectPhotoAlbumActionSmart(userText, recentMessages = [], { hasPhotoContext = false } = {}) {
  const text = normalizeText(userText);
  if (!text || /表情包|[视視][频頻]|文件|文[档檔]|快[递遞]|[链鏈]接|[验驗][证證][码碼]|[电電]影|[红紅]包|[邮郵]件|[语語]音/.test(text)) return null;
  const photoId = String(userText).match(/(?:photo_?id|照片(?:\s*id|[编編][号號])?)\s*[:：#=]?\s*([a-z0-9_-]+)/i)?.[1] || null;
  const requestId = String(userText).match(/(?:request_?id|[请請]求(?:\s*id|[编編][号號])?)\s*[:：#=]?\s*([a-z0-9_-]+)/i)?.[1] || null;
  // “拍一张”本身不是旧照片的上下文。姿势偏好也可以属于首次拍摄。
  const priorPhoto = photoId || requestId || hasPhotoContext
    || (Array.isArray(recentMessages) && recentMessages.slice(-6).some(m => PHOTO_CONTEXT.test(normalizeText(m?.content))));
  const contextual = priorPhoto || PHOTO_CONTEXT.test(text);
  const pose = ALBUM_POSES.find(([pattern]) => pattern.test(text));
  const expression = ALBUM_EXPRESSIONS.find(([pattern]) => pattern.test(text));
  let type;
  const cancelById = (photoId || requestId) && /取消/.test(text);
  const cancelPhoto = /(?:不用|不要|[别別]|取消)(?:再|重|重新)?(?:拍|[发發]|照片|自拍)(?=$|了|啦|吧|啊|哦|[给給]我|照片|自拍|照|[图圖]|[这這那]一?[张張]|[请請]求|photo|request)/.test(text);
  if (cancelById || (contextual && cancelPhoto)) {
    type = 'photo_cancel';
  } else if (/重(?:新)?拍|[换換](?:一?[个個])?(?:姿[势勢]|角度|表情)/.test(text)
    || ((pose || expression) && (/再拍/.test(text) || (priorPhoto && /拍一?[张張]|拍照/.test(text))))) {
    type = 'photo_retake';
  } else if (contextual && /重(?:新)?[发發]|再(?:[给給]我)?[发發](?!一?[张張]|[个個])|[没沒]收到|[没沒]看到[图圖照]|那[张張][发發][给給]?我/.test(text)) {
    type = 'photo_resend';
  } else if (/拍(?:好|完)(?:了?[没沒吗嗎]|[没沒]有)|(?:照片|自拍|合影|[图圖])呢/.test(text)
    || (contextual && /[还還][没沒]好|好了[吗嗎没沒]|[发發]了[吗嗎没沒]|[发發]出[去来來]了[吗嗎没沒]/.test(text))) {
    type = 'photo_status_query';
  } else {
    return null;
  }
  const entry = expression && listExpressions().find(e => expression[1].test(e.label + ' ' + e.expressionPrompt));
  return {
    type, photoId, requestId, poseId: pose?.[1] || null, poseHint: pose?.[2] || null,
    expressionId: entry?.id || null, expressionHint: expression?.[2] || null,
  };
}

// “站着那张”指一类姿势，重拍用的默认姿势 ID 不应限制重发匹配。
export function matchesAlbumPose(photo, action) {
  if (!action.poseId || photo.pose_id === action.poseId) return true;
  if (!['standing', 'seated'].includes(action.poseHint)) return false;
  const pose = getPoseById(photo.pose_id);
  const hint = [pose?.label, pose?.descZh, pose?.posePrompt, pose?.framingPrompt, photo.prompt_summary].join(' ');
  if (action.poseHint === 'seated') return /坐[在姿着著]|seated|sitting/i.test(hint);
  return ['lean_wall', 'mirror_peace', 'look_back', 'side_bag'].includes(photo.pose_id)
    || /站[在姿立着著]|立姿|standing/i.test(hint);
}
