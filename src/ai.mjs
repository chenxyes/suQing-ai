import { ensureStringArray } from './persona_guard.mjs';
import { shanghaiMessageTime } from './activity_time.mjs';
/**
 * AI 集成模块（业务层）
 *
 * 注意：本文件不再直接调用任何具体厂商 API。
 * 所有 chat/image/vision/asr/embedding 都委托给 `src/providers/` 下的抽象层，
 * 由用户在 .env 中通过 *_PROVIDER 环境变量切换实际后端。
 *
 * 支持的 provider 全集：
 *   chat:      deepseek / openai / anthropic / xai / zhipu / doubao / qwen / kimi / wenxin
 *   image:     zhipu / qwen / doubao / wenxin / openai
 *   vision:    zhipu / openai / qwen / doubao / anthropic
 *   asr:       gemini / openai / qwen / xunfei / tencent
 *   embedding: gemini / openai / zhipu / qwen
 *
 * Copyright (c) 2026 溪语 AI Contributors. MIT License.
 */

import { log } from './logger.mjs';
import { recordAiUsage, recordAiUsageEvent } from './db.mjs';
import { chatComplete } from './providers/chat.mjs';
import { CHAT_FALLBACK, isChatFallback, boundedNumber, chatFailureMetadata } from './chat_response.mjs';
import { recordReasoningTrace } from './reasoning_debug.mjs';
import { imageGenerate } from './providers/image.mjs';
import { visionRecognize } from './providers/vision.mjs';
import { asrRecognize } from './providers/asr.mjs';
import { embedText as _embedText } from './providers/embedding.mjs';
export { embedTextWithDescriptor } from './providers/embedding.mjs';
import { shouldSearch, webSearch, formatSearchContext } from './web_search.mjs';
import './plugins/builtins.mjs';
import { resolveMessageContext } from './plugins/registry.mjs';

// ─── v1.9.0 #2: Provider retry wrapper（单 provider 内退避，不做跨 provider fallback） ──
// 三类瞬时故障 → 重试：超时 / 429 / 5xx / 网络错
// 三类持久故障 → 立即抛：401 key 错误 / 403 权限 / 400 prompt 格式 / 404 模型不存在
const PROVIDER_RETRY_MAX = boundedNumber(process.env.PROVIDER_RETRY_MAX, 2, 0, 4);
// 退避基线（指数 3 倍）：默认 250ms → 750 → 2250。调高让重试更耐心，调低更激进。
const PROVIDER_RETRY_BASE_MS = boundedNumber(process.env.PROVIDER_RETRY_BASE_DELAY_MS, 250, 0, 5_000);

function isRetryableError(err) {
  if (!err) return false;
  if (typeof err.retryable === 'boolean') return err.retryable;
  // 1. SDK 上的 status 字段（OpenAI APIError 等）
  if (typeof err.status === 'number') {
    if (err.status === 429) return true;
    if (err.status >= 500 && err.status <= 599) return true;
    // 401/403/400/404 → 不 retry
    return false;
  }
  // 2. message 里包含明确 HTTP 状态
  const msg = String(err.message || err);
  if (/HTTP\s+(?:429|5\d{2})/i.test(msg)) return true;
  if (/HTTP\s+(?:400|401|403|404)/i.test(msg)) return false;
  // 3. 网络/超时类
  if (/timeout|timed out|abort|ECONNREFUSED|ETIMEDOUT|ECONNRESET|ENOTFOUND|ENETUNREACH|EAI_AGAIN|socket hang up|fetch failed|network/i.test(msg)) {
    return true;
  }
  // 4. 未知错误 → 保守起见**不** retry（避免无脑重复 prompt 格式错误这种持久故障）
  return false;
}

async function chatCompleteWithRetry(args, { label = 'chat' } = {}) {
  let currentArgs = args;
  let adaptiveBumps = 0;
  const MAX_ADAPTIVE_BUMPS = 2;
  let netAttempt = 0;
  const started = Date.now();
  while (true) {
    try {
      const result = await chatComplete(currentArgs);
      log('info', `[ai] chat_result ${JSON.stringify({ provider: result.provider, model: result.model, attempt: netAttempt + adaptiveBumps + 1, finish_reason: result.finish_reason, elapsed_ms: Date.now() - started })}`);
      return result;
    } catch (err) {
      if (err.code === 'tools_unsupported') throw err;
      log('warn', `[ai] chat_failure ${JSON.stringify({ provider: err.provider, model: err.model, attempt: netAttempt + adaptiveBumps + 1, elapsed_ms: Date.now() - started, ...chatFailureMetadata(err) })}`);
      const curFloor = Number(err.effectiveMaxTokens) || Number(currentArgs.max_tokens) || 0;
      if (currentArgs.role === 'aux' && err?.code === 'token_limit' && err.adaptiveMaxTokens > curFloor && adaptiveBumps < MAX_ADAPTIVE_BUMPS) {
        adaptiveBumps += 1;
        currentArgs = { ...currentArgs, max_tokens: err.adaptiveMaxTokens };
        log('info', `[ai] ${label} 自适应扩容重试 (${adaptiveBumps}/${MAX_ADAPTIVE_BUMPS}): max_tokens ${curFloor} → ${err.adaptiveMaxTokens}`);
        continue;
      }
      if (netAttempt >= PROVIDER_RETRY_MAX || !isRetryableError(err)) {
        throw err;
      }
      netAttempt += 1;
      const base = PROVIDER_RETRY_BASE_MS * Math.pow(3, netAttempt - 1);
      const jitter = base * (0.8 + Math.random() * 0.4);  // ±20%
      const delay = Math.round(jitter);
      log('warn', `[ai] ${label} retry ${netAttempt}/${PROVIDER_RETRY_MAX} after ${delay}ms: ${chatFailureMetadata(err).code}`);
      await new Promise(r => setTimeout(r, delay));
    }
  }
}

// ─── 图像生成 ─────────────────────────────────────────────────────────────

export async function generateImage(prompt, {
  size = '1024x1024',
  referenceImage = null,
  model = null,
  inputFidelity = null,
  background = null,
  skipBeautify = false,
  imageProfileId = null,
  allowGenerationFallback = true,
} = {}) {
  const _t0 = Date.now();
  try {
    const r = await imageGenerate(prompt, { size, referenceImage, model, inputFidelity, background, skipBeautify, imageProfileId, allowGenerationFallback });
    recordAiUsageEvent({ provider: process.env.IMAGE_PROVIDER, model: model || process.env.IMAGE_MODEL, capability: 'image', images: 1, latencyMs: Date.now() - _t0, status: 'ok' });
    return r;
  } catch (e) {
    recordAiUsageEvent({ provider: process.env.IMAGE_PROVIDER, model: model || process.env.IMAGE_MODEL, capability: 'image', images: 0, latencyMs: Date.now() - _t0, status: 'error' });
    throw e;
  }
}

/**
 * 根据 companion 属性自动构造头像 prompt，并发生成 N 张候选。
 */
export async function generateAvatarCandidates(companion, n = 4) {
  const c = companion;
  const personality = ensureStringArray(c.personality_tags).slice(0, 3).join(', ');

  const styleSeeds = [
    'Studio Ghibli soft animation style, warm pastel colors',
    'modern anime portrait style, vibrant colors, pixiv top quality',
    'Kyoto Animation style, gentle lighting, detailed eyes',
    'soft watercolor anime style, dreamy atmosphere',
  ];

  const ageDesc =
    c.age <= 18 ? 'cute teenage girl, school student'
      : c.age <= 25 ? 'young woman in her early twenties'
        : 'young woman';
  const hairDesc = `${c.hair_color || 'black'} ${c.hair_style || 'long'} hair`;
  const eyeDesc = c.eye_color ? `${c.eye_color} eyes` : 'expressive eyes';
  const clothDesc = c.clothing_style ? `wearing ${c.clothing_style} style outfit` : 'wearing casual clothing';

  const basePrompt = `Anime portrait of a ${ageDesc}, ${hairDesc}, ${eyeDesc}, ${clothDesc}, soft gentle smile, ${personality || 'gentle'} personality, half-body portrait facing forward, soft pink and pastel background, professional anime artwork, highly detailed face, no text, no signature, NO REAL HUMANS, illustration only`;

  const promises = [];
  for (let i = 0; i < n; i++) {
    const styled = `${basePrompt}, ${styleSeeds[i % styleSeeds.length]}`;
    promises.push(generateImage(styled).catch((e) => {
      log('warn', `[image] 候选 ${i + 1} 失败: ${e.message}`);
      return null;
    }));
  }
  const urls = (await Promise.all(promises)).filter(Boolean);
  return { prompt: basePrompt, urls };
}

/**
 * 把日常活动文本转写实摄影 prompt。
 */
export async function activityToPhotoPrompt(activity, { timeSlot = 'afternoon', mood = '' } = {}) {
  const sys = `你是手机摄影师，把一段日常活动文字转成一句适合 AI 生图的英文 prompt。
要求：
- 角色是手机随手拍 (smartphone snapshot, casual angle, slightly imperfect framing)
- 第一人称视角或场景特写，**不要正面人脸**，最多远景模糊背影
- 写实风格 (photorealistic, real-world photo, natural lighting)
- 反映时段（morning / afternoon / golden hour / evening / night）的光线氛围
- 突出"我此刻看到的东西"，比如桌面/窗外/路边/天空/食物特写
- 不要 anime / illustration / cartoon / fantasy / makeup tutorial / glamour 等词
- 30-50 词，单句

只输出英文 prompt，无引号无解释。`;
  const userMsg = `活动：${activity}\n时段：${timeSlot}\n${mood ? '心情：' + mood : ''}`;
  try {
    const { text } = await chatCompleteWithRetry({
      system: sys,
      messages: [{ role: 'user', content: userMsg }],
      temperature: 0.7,
      max_tokens: 200,
      role: 'aux',
    });
    return text.replace(/^["'`]+|["'`]+$/g, '');
  } catch (err) {
    log('warn', `[ai] activityToPhotoPrompt 失败: ${JSON.stringify(chatFailureMetadata(err))}`);
    return null;
  }
}

export async function generateScenePhoto({ activity, timeSlot, mood }) {
  let prompt = await activityToPhotoPrompt(activity, { timeSlot, mood });
  if (!prompt) {
    prompt = `A smartphone snapshot of a peaceful everyday scene, ${timeSlot} natural light, casual angle, no people visible, photorealistic, real-world photo, soft depth of field.`;
  }
  const finalPrompt = `${prompt}. Real photograph, smartphone candid, NOT anime, NOT illustration, NOT digital art.`;
  log('info', `[scene] prompt: ${finalPrompt.slice(0, 120)}`);
  const url = await generateImage(finalPrompt, { size: '1024x1024' });
  return { url, prompt: finalPrompt };
}

/**
 * 给一个 companion 生成完整的"人生背景"元认知。
 */
export async function generatePersonaFacts(companion) {
  const c = companion;
  const hobbies = ensureStringArray(c.hobbies).join('、');
  const personality = ensureStringArray(c.personality_tags).join('、');

  const sys = `你帮一个虚拟角色构造"她的完整人生与世界观"——像真实存在的人那样，她的过去是一个**有因果链**的整体，每个回忆有具体的人名、地点、感官细节，不是一堆孤立标签。

【输入人设】
- 姓名：${c.name || '溪语'}
- 年龄：${c.age || 22}
- 身份：${c.role_title || '邻家女孩'}
- 性格：${personality || '温柔'}
- 爱好：${hobbies || '看剧、听音乐'}
- 你们怎么认识的：${c.how_met || '未说明'}
- 他（对方）已填的她的额外人设：${c.persona_prompt || '无'}

【生成原则——拟人化的核心】
1. **因果链**：童年经历 → 塑造性格 → 形成价值观 → 决定她现在的爱好和怕的东西
2. **具体到名字**：朋友、邻居、老师、宠物都要起名字（如"高中闺蜜林小满"、"小时候邻居王奶奶"、"高三班主任陈老师"、"狸花猫旺财"）；不要写"我的朋友"、"我妈"这种泛指
3. **感官细节**：每条尽量带一个 sensory 元素 — 声音/气味/触感/视觉（"奶奶家厨房的酱油味"、"外婆毛衣袖口磨毛的触感"、"小学操场塑胶跑道夏天烫脚"）
4. **真实而非完美**：要有小挫折、小遗憾、小尴尬、小怯懦（"被同桌当众嘲笑过哭了半节课"）
5. **年龄强约束**：${c.age || 22}岁的人不会有"二十年的工作经验"
6. **不要复述输入字段**

【输出严格 JSON】每条 25-55 字（比以前略长，留空间给细节）。

{
  "childhood":          ["6 条 3-10 岁的回忆，要有具体地点 + 一个感官细节"],
  "school":             ["6 条小学到现在的学生时代经历，至少 1 个同学有名字"],
  "family":             ["5 条家庭情况，父母/兄弟姐妹/祖辈各自的样子，可有具体名字或称呼"],
  "neighbors":          ["3 条邻居/小区/常去店铺的人/事，要带名字（如店主、邻居孩子）"],
  "teachers":           ["3 条印象深的老师，正面和负面各有，带名字"],
  "friends":            ["4 个具体朋友，各自带名字和一句关系特征（如'初中死党林小满，喜欢一起翻篱笆偷青苹果'）"],
  "first_crush":        ["1-2 条第一次心动/暗恋经历，带细节，可以是单恋也可以未告白"],
  "pets":               ["0-2 个宠物，带名字和具体记忆"],
  "important_events":   ["5 件影响她价值观的事件，含日期/年份概念"],
  "values":             ["5 条价值观，每条都要写'来源于...事件/影响'"],
  "love_view":          ["4 条她对感情/恋爱的态度，带具体观察来源"],
  "fears":              ["4 个怕的东西，写为什么怕（事件来源）"],
  "food_taste":         ["3 条饮食偏好与背景（如'怕香菜因为小学吃过一次差点吐'）"],
  "music_taste":        ["3 条音乐/歌单偏好，带具体歌手或风格"],
  "place_attachment":   ["3 条对地方的情感（外婆家/老家/常去咖啡馆等）"],
  "habits":             ["8 个小习惯，至少 3 个带原因"],
  "secrets":            ["3 个小秘密，可以是无伤大雅的（藏过零食、偷看过日记）"],
  "linguistic_quirks":  ["4 个口头禅，写她在什么情境下会说"],
  "worldview":          ["4 条对'大问题'的态度：孤独/自由/死亡/金钱/成功 中挑 4 个，每条带个人化的看法"]
}

【绝对禁忌】
- 不要写"用户/对方/他/和他在一起"
- 不要写恋爱史（first_crush 限于过去的暗恋/初恋经历，不涉及当前对话对方）
- 不要让所有事件都是积极的——至少 3 条带遗憾/伤痛
- **不要写自己名字**：用"她"
- 名字用普通中文人名（林小满 / 陈老师 / 王奶奶 / 旺财），不要奇幻名字

严格只输出 JSON。`;

  try {
    const { text } = await chatCompleteWithRetry({
      system: sys,
      messages: [{ role: 'user', content: '生成她的人生背景 + 世界观 JSON' }],
      temperature: 0.8,
      max_tokens: 2400,
      top_p: 0.92,
      role: 'aux',
    });
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('No JSON in response');
    return JSON.parse(m[0]);
  } catch (err) {
    log('warn', `[ai] generatePersonaFacts 失败: ${JSON.stringify(chatFailureMetadata(err))}`);
    return null;
  }
}

// ─── Embedding ────────────────────────────────────────────────────────────
export async function embedText(text) {
  return await _embedText(text);
}

// ─── 对话回复 ─────────────────────────────────────────────────────────────

/**
 * v1.9.1: safety-aware 温度上限。
 * 高危/中危用户消息后，外层回复要更稳、更少发散。**只下不上** —
 * 如果 companion 本来 temperature 比 ceiling 还低（用户主动调过），保留原值。
 *   high   → min(base, 0.4)
 *   medium → min(base, 0.6)
 *   none/undefined → 不动
 */
export function resolveReplyTemperature(baseTemperature, safetyLevel) {
  if (safetyLevel === 'high')   return Math.min(baseTemperature, 0.4);
  if (safetyLevel === 'medium') return Math.min(baseTemperature, 0.6);
  return baseTemperature;
}

// v1.13.x 真人感#1：删掉括号/星号「动作神态旁白」——真人发微信不会旁白自己的动作。
// 角色扮演模式(prompt 含「进入角色扮演模式」)在调用处豁免，不进这里。
// P2-2: 仅清理明确含动作/神态/心理描写的括号，保留正常中文解释（如“两个口味（草莓和抹茶）”）。
export function stripActionNarration(text) {
  if (!text) return text;
  if (!text.includes('（') && !/\*[^*\n]/.test(text)) return text;
  const actionCueRe = /笑|轻笑|偷笑|捂嘴|脸红|低头|抬头|眨眼|歪头|托腮|揉眼|叹气|撇嘴|鼓腮|摇头|点头|挥手|伸懒腰|凑近|抱|蹭|戳|瞪|盯|放下|拿起|转身|打哈欠|翻了个身|顿了顿|沉默|小声|嘟囔|擦汗|摸头|拍拍|拉袖子|拽|躲|缩|弯眼|眯眼|抿嘴|咬唇|深呼吸|耸肩|摊手|比心|捂脸|遮脸|发呆|愣住|一愣|回过神|想[了先]|想.+听|偷看|瞟|翻白眼|眼睛一亮|轻声|悄悄|默默|轻轻|缓缓|一边.+一边|看.{0,4}手机/;
  const cleaned = text
    .replace(/（([^（）]{0,50})）/g, (full, inner) => (actionCueRe.test(inner.trim()) ? '' : full))
    .replace(/\*[^*\n]{1,50}\*/g, '');      // *斜体* 动作
  // 按气泡(||)重组，丢掉被洗空的气泡
  const segs = cleaned.split(/\s*(?:\|\||｜｜)\s*/).map(s => s.trim()).filter(Boolean);
  const out = segs.join('||').trim();
  if (out.length) return out;
  // 整条都是括号/星号旁白（如「（笑）」「（你发了一大段我先消化下）」）：
  // 去掉符号、保留里面的话，既不发空消息也不漏出旁白括号
  const unwrapped = text.replace(/[（）*]/g, '').replace(/\s*(?:\|\||｜｜)\s*/g, '||').replace(/^\|+|\|+$/g, '').trim();
  return unwrapped.length ? unwrapped : text;
}

// P2: 剥离模型模仿历史消息前缀吐出的 [北京时间 YYYY-MM-DD HH:MM] / 【北京时间 ...】水印
const LEADING_TIMESTAMP_RE = /^(?:[\[【]\s*北京时间\s*\d{4}-\d{2}-\d{2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?\s*[\]】]\s*)+/u;

function stripTimestampPrefix(text) {
  if (!text || typeof text !== 'string') return text;
  if (!text.includes('北京时间')) return text;
  const stripped = text
    .split(/(\s*(?:\|\||｜｜)\s*)/)
    .map((part, idx) => (idx % 2 === 0 ? part.replace(LEADING_TIMESTAMP_RE, '') : part))
    .join('')
    .trim();
  return stripped || text;
}

export async function resolveReplySearchContext(userMessage) {
  try {
    if (!shouldSearch(userMessage).search) return '';
    const result = await webSearch(userMessage, { maxResults: 5, timeoutMs: 6000 });
    if (result.ok && result.results.length) return formatSearchContext(userMessage, result.results) || '';
  } catch (error) {
    log('warn', `[ai] web_search 调用异常: ${error.message}`);
  }
  return '';
}

export async function generateReply(personaPrompt, history, userMessage, params = {}, ctx = {}) {
  const result = await runReply(personaPrompt, history, userMessage, params, ctx);
  return result.reply;
}

export async function generateReplyWithTools(personaPrompt, history, userMessage, params = {}, ctx = {}) {
  const { tools = [], toolChoice = 'auto', executeTool = null, maxToolRounds = 1 } = { ...params, ...ctx };
  return runReply(personaPrompt, history, userMessage, params, ctx, {
    tools: maxToolRounds >= 1 ? tools : [], toolChoice, executeTool,
  });
}

async function runReply(personaPrompt, history, userMessage, params, ctx, { tools, toolChoice, executeTool } = {}) {
  // v1.2.10: 兜底默认与 companions 表 DEFAULT 对齐 (0.8 / 3000 / 0.95)，
  // 让回复更有创意、空间更宽、用词更自然。caller 显式传值会优先。
  const { temperature: rawTemp = 0.8, max_tokens = 3000, top_p = 0.95, safetyLevel = null, role = 'primary' } = params;
  const temperature = resolveReplyTemperature(rawTemp, safetyLevel);
  if (safetyLevel && temperature !== rawTemp) {
    log('info', `[ai] safety-aware temp: ${rawTemp} → ${temperature} (risk=${safetyLevel})`);
  }
  const { accountId = null, companionId = null, purpose = 'reply', probe = false } = ctx;
  const _t0 = Date.now();

  const messages = [];
  for (const h of history) {
    if (!h.content || h.content === '[图片]' || h.content === '[语音]') continue;
    // history 条目有两种来源形状：wechat 链路 { direction:'in'|'out' }，
    // playground / 沙箱 { role:'user'|'assistant' }。优先 direction，回退 role，
    // 两者皆缺时保持旧行为判 assistant（避免把用户历史发言错当她自己说过的话）。
    const role = h.direction
      ? (h.direction === 'in' ? 'user' : 'assistant')
      : (h.role === 'user' ? 'user' : 'assistant');
    if (role === 'assistant' && isChatFallback(h.content)) continue;
    const cleanContent = stripTimestampPrefix(h.content);
    const at = shanghaiMessageTime(h.created_at);
    // 仅给 user 历史附带时间戳，避免 assistant 历史自带 [北京时间 ...] 触发模型 few-shot 模仿泄漏
    messages.push({ role, content: (role === 'user' && at) ? `[北京时间 ${at}] ${cleanContent}` : cleanContent });
  }
  messages.push({ role: 'user', content: userMessage });

  // ─── 可选：联网搜索 + Phase 2 HTTPS 链接解析插件（仅 primary 非 internal，对用户透明） ──
  // 搜失败 / 插件超时 / 未配置时静默继续，绝不阻断主对话。
  const search = (purpose === 'internal' || role !== 'primary')
    ? ''
    : (ctx.searchContext ?? await resolveReplySearchContext(userMessage));
  let effectiveSystem = search ? `${personaPrompt}\n\n${search}` : personaPrompt;
  if (role === 'primary' && purpose !== 'internal') {
    try {
      const resolvedBlock = await resolveMessageContext({ companionId, userText: userMessage });
      if (resolvedBlock) {
        effectiveSystem = `${effectiveSystem}\n\n${resolvedBlock}`;
        log('debug', `[ai] plugin resolver context injected companion=${companionId || '-'}`);
      }
    } catch (e) {
      log('warn', `[ai] plugin resolver 异常: ${e.message}`);
    }
  }

  log('debug', `[ai] chat messages=${messages.length} temp=${temperature}`);
  const result = { reply: CHAT_FALLBACK, toolCalls: [], toolOutcomes: [], toolsUnsupported: false };
  const request = { system: effectiveSystem, messages, temperature, max_tokens, top_p, role };
  // Count each provider call's actual tokens, but only one conversation turn.
  async function complete(isFollowup) {
    const started = isFollowup ? Date.now() : _t0;
    const response = await chatCompleteWithRetry({
      ...request, tools: isFollowup ? undefined : tools, toolChoice: isFollowup ? undefined : toolChoice,
    });
    const { text, reasoning, usage, provider, model } = response;
    let reply = text;
    // P2: 确定性剥离任何泄漏的 [北京时间 ...] 前缀（防历史污染或模型偶发模仿）
    if (purpose !== 'internal') reply = stripTimestampPrefix(reply);
    // v1.13.x 真人感#1：非角色扮演模式，删掉动作神态旁白（确定性兜底，prompt 之外再保一道）
    if (purpose !== 'internal' && !/进入角色扮演模式/.test(personaPrompt)) reply = stripActionNarration(reply);
    if (reasoning && companionId != null) {
      recordReasoningTrace({ companionId, provider, model, role, reasoning, replyPreview: reply });
    }
    log('info', `[ai] reply_length=${reply.length}`);
    if (!probe && accountId && usage) {
      try {
        recordAiUsage({
          accountId,
          promptTokens: usage.prompt_tokens || 0,
          completionTokens: usage.completion_tokens || 0,
          messages: isFollowup ? 0 : 1,
        });
      } catch (e) {
        log('warn', `[ai] recordAiUsage 失败: ${e.message}`);
      }
    }
    // P1-7 成本明细：chat 调用一律记一条（accountId 可空），含 token/延迟/状态/估算成本
    if (!probe) recordAiUsageEvent({
      accountId, companionId, provider, model, purpose,
      capability: 'chat', promptTokens: usage?.prompt_tokens || 0, completionTokens: usage?.completion_tokens || 0,
      latencyMs: Date.now() - started, status: isChatFallback(reply) ? 'fallback' : 'ok',
    });
    return { response, reply };
  }

  try {
    const { response, reply } = await complete(false);
    const calls = response.tool_calls || [];
    if (!calls.length) return { ...result, reply };

    const first = calls.find(call => !call.arguments._parseError && tools?.some(tool => tool.name === call.name));
    if (!first || calls.length > 1) log('warn', '[ai] ignored invalid or extra tool calls');
    if (!first || typeof executeTool !== 'function') return result;

    // One execution at most. Only replay the selected call, paired with its matching result.
    result.toolCalls.push(first);
    const outcome = await executeTool(first);
    result.toolOutcomes.push(outcome);
    result.reply = outcome.fallbackReply || CHAT_FALLBACK;
    messages.push(
      { role: 'assistant', content: response.text, tool_calls: [first] },
      { role: 'tool', tool_call_id: first.id, name: first.name, content: JSON.stringify(outcome.toolResult || {}) },
    );
    const followup = await complete(true);
    if (!isChatFallback(followup.reply)) result.reply = followup.reply;
  } catch (err) {
    if (err.code === 'tools_unsupported' && !result.toolCalls.length) {
      log('info', `[ai] chat tool fallback ${JSON.stringify(chatFailureMetadata(err))}`);
      return { ...result, reply: null, toolsUnsupported: true };
    }
    log('error', `[ai] chat 错误: ${JSON.stringify(chatFailureMetadata(err))}`);
    if (!probe) recordAiUsageEvent({
      accountId, companionId, provider: err.provider, model: err.model, purpose,
      capability: 'chat', latencyMs: Date.now() - _t0, status: 'error',
    });
  }
  return result;
}

export async function extractStructuredInfo(systemPrompt, userContent, ctx = {}) {
  const { accountId = null, maxTokens = 400, temperature = 0.1, role = 'aux' } = ctx;
  try {
    const { text, usage } = await (ctx.complete || chatCompleteWithRetry)({
      system: systemPrompt,
      messages: [{ role: 'user', content: userContent }],
      temperature,
      max_tokens: maxTokens,
      timeout_ms: ctx.timeout_ms,
      top_p: 0.9,
      role,
    });
    if (accountId && usage) {
      try {
        recordAiUsage({
          accountId,
          promptTokens: usage.prompt_tokens || 0,
          completionTokens: usage.completion_tokens || 0,
          messages: 0,
        });
      } catch {}
    }
    return text || '{}';
  } catch (err) {
    if (ctx?.throwOnError) throw err;
    log('warn', `[ai] extractStructuredInfo 失败: ${JSON.stringify(chatFailureMetadata(err))}`);
    return '{}';
  }
}

// ─── 图片识别 ─────────────────────────────────────────────────────────────
export async function recognizeImage(imageBuffer, mimeType = 'image/jpeg', opts = {}) {
  return await visionRecognize(imageBuffer, mimeType, opts);
}

// ─── 语音识别 ─────────────────────────────────────────────────────────────
export async function recognizeVoice(audioBuffer, mimeType = 'audio/ogg') {
  return await asrRecognize(audioBuffer, mimeType);
}

export { stripTimestampPrefix };
