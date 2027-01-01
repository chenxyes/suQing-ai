import { usesGroundedReplies, generateGroundedReply } from './reply_pipeline.mjs';
/**
 * 浏览器 playground —— 不经过 iLink / 微信，直接在网页里跟 companion 聊天。
 *
 * 目标：让未拿到腾讯 iLink/ClawBot 准入的用户也能完整体验 AI 人设、
 *      长期记忆、关系阶段、情绪/好感度演进。
 *
 * 与 bot.mjs 主管线的差异：
 *   - 不发微信、不跑 sendTyping、不拆段分发；直接整段 JSON 返回
 *   - 不处理图片/语音/媒体（playground 只接受文本）
 *   - 仍然写 companion_conversation_turns 让记忆系统正常工作
 *   - postProcess 仍然异步执行（好感度 + 心情 + 记忆提取 + 画像更新）
 *
 * Copyright (c) 2026 溪语 AI Contributors. MIT License.
 */

import { availabilityWindowForReply, preserveAvailabilityWindow, reviewPressureTail } from './pressure_tail.mjs';
import { log } from './logger.mjs';
import { generateReply, embedTextWithDescriptor } from './ai.mjs';
import {
  recognizeInboundImageForCompanion,
  extractInboundPhotoIdentity,
  buildInboundPhotoIdentityHint,
} from './photo_identity.mjs';
import { isChatFallback } from './chat_response.mjs';
import {
  recallMemoriesHybrid, touchRecalledMemories, getUserProfileForRecall, getConversationContext,
  getDailySchedule, getRecentSchedules, getPersonaFacts, shanghaiDateKey,
  saveConversationTurn, getCompanionById,
  markUserConfessed, clearProactiveUnanswered, getActiveCurrentWorks, getActiveLifeStates,
  getCompanionPreferencesForPrompt, listShaping, upsertShaping,
  recordSafetyEvent,
} from './db.mjs';
import { buildSystemPrompt } from './companion.mjs';
import { buildLongTermDigest } from './plan_tasks.mjs';
import { buildWardrobePromptBlock, handleInboundWardrobeTurn } from './wardrobe.mjs';
import {
  buildPresenceModeHint,
  buildDateSessionPromptBlock,
  handleInboundDateTurn,
  getFreshActiveDateSession,
} from './date_mode.mjs';
import {
  canAcceptConfession, syncUpdateCompanionState, detectIntimacyOvereach,
  detectUserConfession, consumePendingCelebration, extractAndSaveMemories,
  extractAndUpdateUserProfile,
} from './memory.mjs';
import { safeOutboundReply, detectSafetyRisk, scrubPhotoImpersonation } from './moderation.mjs';
import { buildStickerPromptHint, hasStickers, parseStickerMarkers } from './stickers.mjs';
import {
  getEmotionStateWithDefaults, updateEmotionFromUserMessage,
  updateEmotionFromAssistantReply, buildEmotionPromptHint, getMissingLevel,
} from './emotion_state.mjs';
import { generateInnerMonologue, buildInnerOsHint } from './inner_os.mjs';
import { randomUUID } from 'node:crypto';
import { isBehaviorEnabled, prepareBehaviorContext, buildBehaviorPlanningHint, resolveBehaviorPlan } from './behavior_runtime.mjs';
import { readBehaviorState, observeBehaviorInput, recordBehaviorDelivery } from './behavior_tasks.mjs';
import { getArcExpressionContext, runArcSignalTick } from './relationship_arc_runtime.mjs';
import { recordUserReplied } from './proactive_engine.mjs';
import { buildOpenLoopsHint } from './open_loops.mjs';
import { buildWorksPromptHint } from './current_works.mjs';
import { buildRealityFacts, isNightShanghai } from './utils/reality_facts.mjs';
import { getActivePeriodContext, isPeriodHeavyWindow, isPmsActive } from './life_state.mjs';
import { scrubPersonaLeak, scrubFabricatedIllness, scrubPeriodDisclosure } from './moderation.mjs';
import { applyPersonaGuard } from './persona_guard.mjs';
import { detectTeaching, buildShapingConfirmHint, buildShapingPromptHint } from './shaping.mjs';
import { applyCrisisOverride, userRaisedMemoryTopic } from './relationship_arc.mjs';
import { detectCrisisLevel, buildCrisisReply, scrubConflictRedline } from './moderation.mjs';
import { updateEventsFromTurn } from './event_memory.mjs';

/**
 * @param {object} companion 由调用方查好的 companion 行
 * @param {string} userText 用户输入（文本）
 * @returns {Promise<{reply:string, segments:string[], state:{mood, affection_level, relationship_stage}}>}
 */
// probe（探针模式）：跑通整条对话链路（含 #310 的 inner-OS double-pass）但**零持久化**——
// 不写 conversation turns / memory / emotion / profile / safety / open loops / postProcess。
// 供 scripts/playground_probe.mjs 每日合成探针用（对外通道心跳），配合合成 companion id<0 双保险。
export async function playgroundChat(companion, userText, { probe = false, inboundImages = [], imagePurpose = 'auto' } = {}) {
  const inputStartedAt = Date.now();
  if (!companion) throw new Error('companion 不存在');
  const rawText = String(userText || '').trim();
  if (!rawText && (!Array.isArray(inboundImages) || !inboundImages.length)) throw new Error('userText 不能为空');
  if (rawText.length > 2000) throw new Error('userText 过长（>2000）');

  let text = rawText;
  if (!probe && Array.isArray(inboundImages) && inboundImages.length > 0 && !/\[他发(?:了一张图片|回了一张|了一张你的照片|了一张你本人的|了一张你和他的合照)/.test(text)) {
    const img = inboundImages[inboundImages.length - 1];
    let recognized = null;
    try {
      recognized = await recognizeInboundImageForCompanion({
        companion,
        imageBuffer: img.buffer,
        mimeType: img.mime || 'image/jpeg',
      });
    } catch { /* fail-open */ }
    if (recognized?.identity) img.identity = recognized.identity;
    const imgTag = recognized?.userTag || '[他发了一张图片]';
    text = text ? `${imgTag}\n${text}` : imgTag;
  }
  const inboundPhotoIdentity = extractInboundPhotoIdentity(inboundImages);

  // Cancellation must take effect even when sleep blocks a reply.
  if (isBehaviorEnabled()) {
    try { observeBehaviorInput(companion.id, text, { probe, safetyLevel: detectSafetyRisk(text).level }); }
    catch (e) { log('warn', '[Behavior] early input observation failed: ' + e.message); }
  }

  // v1.10.6: 睡眠拦截（与微信端 bot.mjs 一致）。睡着了网页也不回复，前端显示"睡眠中"。
  // maybeSleepBlock 内含挽留延后逻辑：用户说"再陪陪我/别睡"等会延后入睡继续聊。
  if (!probe) {   // 探针跳过睡眠门：maybeSleepBlock 会初始化/写 sleep schedule，且探针不应被"睡着"早退
    try {
      const { maybeSleepBlock } = await import('./sleep.mjs');
      const gate = maybeSleepBlock({ companionId: companion.id, msgType: 'text', content: text });
      if (gate.blocked) {
        return { sleeping: true, reply: null, segments: [], state: null };
      }
    } catch (e) {
      log('warn', `[Playground] sleep gate error: ${e.message}`);
    }
  }

  // ── v1.20 安全收尾 (Issue #3)：未成年人检测（与 bot.mjs 同款；锁定是粘性的）──
  if (!Number(companion.safe_mode) && !probe) {
    try {
      const { detectMinorSmart, activateSafeMode } = await import('./minor_guard.mjs');
      const recentTurnsForMinor = getConversationContext(companion.id, 8)
        .map(t => ({ role: t.role, content: t.content }));
      const minor = await detectMinorSmart(text, recentTurnsForMinor);
      if (minor.level === 'strong') {
        activateSafeMode(companion.id, minor.reason);
        companion.safe_mode = 1;   // 本轮即时生效
      }
    } catch (e) {
      log('warn', `[MinorGuard] playground detect failed companion=${companion.id}: ${e.message}`);
    }
  }

  if (!probe) {
    try { clearProactiveUnanswered(companion.id); } catch {}
  }

  // ── v1.9.0 #1 + v1.9.1: 安全风险检测 + 温度收紧 ──────────────────────────
  let userMsgSafetyLevel = 'none';
  try {
    const risk = detectSafetyRisk(text);
    userMsgSafetyLevel = risk.level;
    if (risk.level !== 'none' && !probe) {
      recordSafetyEvent({
        companionId: companion.id,
        userId: companion.user_id,
        level: risk.level,
        signals: risk.signals,
        sourceText: text,
      });
      log('warn', `[Safety] level=${risk.level} companion=${companion.id} signals=${risk.signals.join(',')}`);
    }
  } catch (e) {
    log('warn', `[Safety] detect failed companion=${companion.id}: ${e.message}`);
  }

  if (isBehaviorEnabled()) {
    try { observeBehaviorInput(companion.id, text, { probe, safetyLevel: userMsgSafetyLevel }); }
    catch (e) { log('warn', '[Behavior] input observation failed: ' + e.message); }
  }

  // ── 召回长期记忆 ───────────────────────────────────────────────────────────
  let memories = [];
  const recentTurns = getConversationContext(companion.id, 10);
  // 旧版正常轮在已送达危机资源后恢复对话；新风险仍按近期信号累积判断。
  const behaviorOn = isBehaviorEnabled();
  const recentRiskTurns = !behaviorOn && userMsgSafetyLevel === 'none'
    ? recentTurns.slice(recentTurns.findLastIndex(t => t.role === 'assistant' && t.content === buildCrisisReply()) + 1)
    : recentTurns;
  const crisisLevel = detectCrisisLevel(text, recentRiskTurns.filter(t => t.role === 'user').slice(-3).map(t => t.content || ''));
  const behaviorSafety = crisisLevel !== 'none' ? crisisLevel : userMsgSafetyLevel;
  const grounded = usesGroundedReplies(companion, behaviorSafety);
  const availability = companion.no_pressure && behaviorSafety === 'none' && availabilityWindowForReply(text);
  let queryEmbedding = null;
  if (companion.memory_enabled && crisisLevel !== 'high') {
    try { queryEmbedding = await embedTextWithDescriptor(text); }
    catch (e) { log('warn', '[Memory] query embedding unavailable'); }
    memories = recallMemoriesHybrid(companion.id, companion.user_id, text, { queryEmbedding, limit: 7, evidenceOnly: grounded });
  }

  const userProfile = getUserProfileForRecall(companion.user_id, companion.id);
  const todayKey = shanghaiDateKey();
  const dailyRaw = getDailySchedule(companion.id, todayKey);
  const dailySchedule = dailyRaw ? { ...dailyRaw, date_key: todayKey } : null;
  const personaFacts = getPersonaFacts(companion.id);
  // v1.5.2 PR E: 跟 bot.mjs 路径对齐 — 每条用户消息都重算 7 维情绪并喂回 prompt。
  // 之前 playground 完全跳过 emotion_state，导致：
  //   1. 浏览器对话时她情绪不演化
  //   2. dashboard 看到的 7 维状态因 playground 对话停滞
  //   3. playground 回复缺"她想念档"口吻
  let emotionState = getEmotionStateWithDefaults(companion.id);
  if (!probe) emotionState = updateEmotionFromUserMessage(companion.id, emotionState, text, { companion });
  // history：playground 没有 wechat 历史，用 recent conversation turns 拼一份
  const history = recentTurns.slice(-10);

  let arcCtx = behaviorOn ? getArcExpressionContext(companion) : { arcState: 'normal', active: false, directive: '' };
  let behaviorContext = null;
  if (behaviorOn) {
    try {
      observeBehaviorInput(companion.id, text, { probe, safetyLevel: behaviorSafety });
      behaviorContext = prepareBehaviorContext({ companion, userText: text, history,
        previous: readBehaviorState(companion.id), arcState: arcCtx.arcState,
        safetyLevel: behaviorSafety, channel: 'web' });
    } catch (e) { log('warn', '[Behavior] preparation failed: ' + e.message); }
  }
  // v1.8.0 #6: Inner OS 双重思考 —— 生成内心独白后注入 system prompt
  // 失败/跳过都不阻塞主流程
  const innerRes = crisisLevel === 'high' ? null : await generateInnerMonologue({
    companion,
    userText: text,
    history,
    context: { accountId: null, probe, behaviorEnabled: behaviorOn, behaviorPlanningHint: buildBehaviorPlanningHint(behaviorContext) },  // playground 走 web 通道，没有 wechat account
  }).catch(() => null);
  let periodCtx = null;
  try { periodCtx = getActivePeriodContext(companion); } catch {}
  if (behaviorOn && !probe) arcCtx = runArcSignalTick(companion, { userText: text, inner: innerRes?.struct || null, periodContext: periodCtx });
  arcCtx = applyCrisisOverride(arcCtx, crisisLevel);
  const behaviorPlan = resolveBehaviorPlan(behaviorContext, innerRes?.behavior, { arcState: arcCtx.arcState, safetyLevel: behaviorSafety });

  if (grounded && ['hurt', 'cold', 'withdrawing'].includes(arcCtx.arcState)) {
    memories = memories.filter(row => (!row.sensitive_flag && row.memory_layer !== 'emotion') || userRaisedMemoryTopic(text, row.content));
  }
  const preferences = getCompanionPreferencesForPrompt(companion.id);
  const celebration = probe ? null : consumePendingCelebration(companion.id);
  const stageNow = companion.relationship_stage || '陌生人';
  let confession = null;
  if (!probe && !Number(companion.safe_mode) && behaviorSafety === 'none' && !behaviorPlan && !arcCtx.active
      && !companion.user_confessed_at && detectUserConfession(text)) {
    if (stageNow === '恋人' || stageNow === '深爱') confession = 'established';
    else confession = canAcceptConfession(companion) ? 'accepted' : 'deferred';
  }
  const acceptConfession = confession === 'accepted';
  const relationshipEvent = celebration || confession
    ? { from: celebration?.from, to: celebration?.to, confession } : null;
  const _taught = !probe ? detectTeaching(text) : [];
  for (const item of _taught) upsertShaping({ companionId: companion.id, ...item, rawMsg: text });
  const shapingConfirmHint = _taught.length ? buildShapingConfirmHint(_taught) : '';
  const shapingHint = buildShapingPromptHint(listShaping(companion.id), { expressionOnly: grounded });

  let wardrobeNote = '';
  let wardrobeOutcome = null;
  if (!probe && imagePurpose !== 'date_bg' && imagePurpose !== 'couple_photo') {
    try {
      const effectiveText = imagePurpose === 'gift' && !/送|试穿|买|换上/.test(text)
        ? `${text}\n送你这个试试看`
        : text;
      wardrobeOutcome = await handleInboundWardrobeTurn({
        companion,
        userText: effectiveText,
        inboundImages,
        recentMessages: recentTurns.slice(-6),
      });
      if (wardrobeOutcome?.contextNote) wardrobeNote = wardrobeOutcome.contextNote;
    } catch (e) { log('warn', `[Wardrobe] web turn hook failed: ${e.message}`); }
  }
  let wardrobeHintBase = '';
  try { wardrobeHintBase = buildWardrobePromptBlock(companion.id); } catch { /* fail-open */ }
  const wardrobeHint = [wardrobeHintBase, wardrobeNote].filter(Boolean).join('\n');

  let dateOutcome = null;
  if (!probe) {
    try {
      dateOutcome = await handleInboundDateTurn({
        companion,
        userText: text,
        inboundImages,
        wardrobeHandled: !!wardrobeOutcome?.item,
      });
      if (dateOutcome?.activeSession) companion.current_scene = dateOutcome.activeSession.scene;
      else if (dateOutcome?.settledResult?.settled) companion.current_scene = '日常';
    } catch (e) { log('warn', `[DateMode] web turn hook failed: ${e.message}`); }
  } else {
    try {
      const activeSession = getFreshActiveDateSession(companion.id);
      if (activeSession) dateOutcome = { activeSession, contextNote: '' };
    } catch { /* fail-open */ }
  }
  let presenceHint = '';
  try { presenceHint = buildPresenceModeHint(companion); } catch { /* fail-open */ }
  let dateModeHint = '';
  try {
    dateModeHint = [
      buildDateSessionPromptBlock(dateOutcome?.activeSession || null),
      dateOutcome?.contextNote || '',
    ].filter(Boolean).join('\n');
  } catch { /* fail-open */ }

  async function buildLegacyWebPrompt() {
    const recentSchedules = getRecentSchedules(companion.id, todayKey, 3);
    const longTermDigest = await buildLongTermDigest(companion.id, companion.user_id, { isPro: true });
    const stickerHint = buildStickerPromptHint(!!companion.sticker_reply_enabled && hasStickers());
    const missingLevel = getMissingLevel(emotionState, companion.last_user_reply_at);
    let worksHint = '', openLoopsHint = '';
    try { worksHint = buildWorksPromptHint(getActiveCurrentWorks(companion.id)); } catch {}
    try { openLoopsHint = buildOpenLoopsHint(companion.id); } catch {}
    const emotionHint = Number(companion.safe_mode) ? '' : buildEmotionPromptHint(emotionState, {
      missingLevel, bodyLowEnergy: isPeriodHeavyWindow(periodCtx), pmsActive: isPmsActive(periodCtx),
      arcActive: behaviorOn && (arcCtx.active || !!behaviorPlan),
    });
    let systemPrompt = buildSystemPrompt(companion, {
      memories, userProfile, recentTurns, longTermDigest,
      promptMode: 'reply', userText: text, dailySchedule, recentSchedules, personaFacts, preferences,
      shapingHint, worksHint, openLoopsHint, wardrobeHint, presenceHint, dateModeHint, behaviorPlan,
    }) + stickerHint + emotionHint + shapingConfirmHint;
    if (availability) systemPrompt += '\n他给了大致有空的时段，接话时保留这个范围，等他确认具体时间。';

    // 关系刚升级
    if (celebration) {
      systemPrompt += `\n\n【★ 重要：关系刚刚升级】\n刚刚你对他的好感度上升到了新的阶段：${celebration.from} → ${celebration.to}。\n这条回复要自然体现这种变化（比如更亲密的称呼、"突然觉得跟你聊得越来越来电"），但**不要直接说"我们升级关系了"**。`;
    }

    // 用户亲密词越界
    const intimacyOver = detectIntimacyOvereach(text);
    if (intimacyOver.has && (stageNow === '陌生人' || stageNow === '朋友')) {
      systemPrompt += `\n\n【★ 他用了过早的亲密词】当前 ${stageNow} 阶段；要害羞但不冷漠地委婉回避，留"以后熟了再说"钩子；多条 || 分段。`;
    }

    if (acceptConfession) systemPrompt += '\n\n【★★ 他向你告白】必须接住。不能拒绝，不能转移话题。多条 || 分段。';
    if (confession === 'deferred') systemPrompt += '\n认真回应他的心意，但先不答应交往，慢慢了解彼此。';
    if (confession === 'established') systemPrompt += '\n你们已经在一起了，自然回应他的爱意。';
    if (innerRes?.thought) systemPrompt += buildInnerOsHint(innerRes.thought, { behaviorPlan });
    if (behaviorOn && !behaviorPlan) systemPrompt += arcCtx.directive || '';
    if (inboundPhotoIdentity) systemPrompt += `\n\n${buildInboundPhotoIdentityHint(inboundPhotoIdentity)}`;
    return systemPrompt;
  }

  const _lastPhotoTs = companion?.last_photo_at
    ? new Date(String(companion.last_photo_at).replace(' ', 'T') + (String(companion.last_photo_at).includes('Z') ? '' : 'Z')).getTime()
    : NaN;
  const _recentlySentInTurns = (recentTurns || []).slice(-4).some(t =>
    t?.role === 'assistant' && /\[已发送(?:今日穿搭)?照片\]|发了一张照片：|\[试穿照：|\[已(?:一起)?拍好并看过了/.test(String(t.content || '')),
  );
  const photoState = (wardrobeOutcome?.shouldSendTryonPhoto || dateOutcome?.triggerCyberPhoto || dateOutcome?.triggerDatePhoto || (Number.isFinite(_lastPhotoTs) && (Date.now() - _lastPhotoTs) < 5 * 60_000) || _recentlySentInTurns)
    ? {
        autoPhotoPending: Boolean(wardrobeOutcome?.shouldSendTryonPhoto || dateOutcome?.triggerCyberPhoto || dateOutcome?.triggerDatePhoto),
        recentlySentPhoto: (Number.isFinite(_lastPhotoTs) && (Date.now() - _lastPhotoTs) < 5 * 60_000) || _recentlySentInTurns,
      }
    : null;

  let groundedWorksHint = '';
  let groundedEmotionHint = '';
  let groundedArcDirective = '';
  let groundedRealityFacts = '';
  if (grounded) {
    try { groundedWorksHint = buildWorksPromptHint(getActiveCurrentWorks(companion.id)); } catch {}
    try {
      const missingLevelG = getMissingLevel(emotionState, companion.last_user_reply_at);
      groundedEmotionHint = Number(companion.safe_mode) ? '' : buildEmotionPromptHint(emotionState, {
        missingLevel: missingLevelG,
        bodyLowEnergy: isPeriodHeavyWindow(periodCtx),
        pmsActive: isPmsActive(periodCtx),
        arcActive: behaviorOn && (arcCtx.active || !!behaviorPlan),
      });
    } catch {}
    groundedArcDirective = behaviorOn && !behaviorPlan && arcCtx.directive ? arcCtx.directive : '';
    try { groundedRealityFacts = buildRealityFacts(new Date(), { includeNightSky: isNightShanghai() }); } catch {}
  }

  const systemPrompt = grounded || crisisLevel === 'high' ? null : await buildLegacyWebPrompt();
  async function genReplyOnce() {
    if (grounded) {
      const result = await generateGroundedReply({
        companion, userText: text, history,
        memories, userProfile, behaviorPlan, arcState: arcCtx.arcState, probe, channel: 'web',
        personaFacts, preferences, dailySchedule,
        shapingHint: [shapingConfirmHint, shapingHint].filter(Boolean).join("\n"),
        wardrobeHint, presenceHint, dateModeHint,
        worksHint: groundedWorksHint, emotionHint: groundedEmotionHint, arcDirective: groundedArcDirective,
        shapingConfirmHint, realityFacts: groundedRealityFacts,
        dateSession: dateOutcome?.activeSession || null, relationshipEvent, photoState, inboundPhotoIdentity,
      });
      return result.reply;
    }
    return generateReply(systemPrompt, history, text, {
      temperature: companion.temperature,
      max_tokens: companion.max_tokens,
      top_p: companion.top_p,
      safetyLevel: userMsgSafetyLevel,  // v1.9.1: high/medium 时收紧温度
    }, { companionId: companion.id, probe });
  }
  let reply;
  try {
    if (!probe) touchRecalledMemories(companion.id, companion.user_id, memories.map(row => row.id));
    reply = crisisLevel === 'high' ? buildCrisisReply() : await genReplyOnce();
  } catch (err) {
    log('error', `[Playground] generateReply 失败 companion=${companion.id}: ${err.message}`);
    throw err;
  }
  if (isChatFallback(reply)) {
    if (!probe) { try { recordUserReplied(companion.id); } catch {} }
    return fallbackResponse();
  }
  if (!probe) { try { recordUserReplied(companion.id); } catch {} }
  function fallbackResponse() {
    if (!probe) saveConversationTurn(companion.id, 'user', text, companion.chat_mode_active);
    return {
      reply, segments: [{ text: reply, stickers: [] }],
      state: { mood: companion.current_mood, affection_level: companion.affection_level, relationship_stage: companion.relationship_stage },
    };
  }
  function applyOutboundGuards(reply) {
    reply = safeOutboundReply(reply);
    reply = scrubPersonaLeak(reply, companion.name);
    reply = scrubConflictRedline(reply, arcCtx.arcState, probe ? null : companion.id);
    reply = scrubPhotoImpersonation(reply, companion.id, { allowOwnPhotoRecall: Boolean(inboundPhotoIdentity) });
    let activeLifeStates;
    try { activeLifeStates = getActiveLifeStates(companion.id); } catch {}
    reply = scrubFabricatedIllness(reply, companion.id, { activeLifeStates });
    return scrubPeriodDisclosure(reply, { affectionLevel: companion.affection_level });
  }
  reply = applyOutboundGuards(reply);
  const guarded = await applyPersonaGuard(reply, { companion, userMsg: text },
    crisisLevel === 'high' ? null : genReplyOnce);
  if (guarded.guarded) {
    reply = guarded.reply;
    if (isChatFallback(reply)) return fallbackResponse();
    reply = applyOutboundGuards(reply);
  }

  reply = await reviewPressureTail(reply, { enabled: crisisLevel !== 'high' && !grounded && companion.no_pressure, userText: text, safetyLevel: userMsgSafetyLevel });
  reply = preserveAvailabilityWindow(reply, availability);

  if (!probe && (acceptConfession || confession === 'established')) {
    try { markUserConfessed(companion.id); } catch {}
    if (!companion.user_confessed_at) companion.user_confessed_at = new Date().toISOString();
    // 保留原阶段，交给同步更新统一处理恋人起始时间和里程碑。
    if (acceptConfession) companion.affection_level = Math.max(companion.affection_level || 0, 55);
  }

  // v1.5.2 PR E: assistant reply 后也走情绪更新（mood drift / energy 恢复等），跟 bot.mjs 对齐
  try {
    if (!probe) updateEmotionFromAssistantReply(companion.id, emotionState, reply, { companion });
  } catch { /* 情绪更新失败不影响主链路 */ }

  // 拆段（与 bot.mjs 同款 || 拆分），并把 [STICKER:xxx] 标记原样保留在 segments 里
  const segments = String(reply).split(/\s*(?:\|\||｜｜)\s*/g).map(s => s.trim()).filter(Boolean);
  // 把 sticker marker 解析成 { type:'sticker', file_url } 让前端直接显示
  const richSegments = segments.map(seg => {
    const { text: t, stickers } = parseStickerMarkers(seg);
    return {
      text: t || null,
      stickers: stickers.map(s => ({
        tag: s.picked?.emotion || (s.picked?.tags && s.picked.tags[0]) || s.picked?.id || 'sticker',
        url: s.picked?.fileUrl || s.picked?.url || null,  // 可能没有 URL；前端 fallback 显示文字标签
      })),
    };
  });

  // 写入对话历史，让长期记忆系统能继续工作（探针模式零持久化，整段跳过）
  if (!probe) {
    const memoryTurnIds = [];
    let userTurn;
    try {
      userTurn = saveConversationTurn(companion.id, 'user', text, companion.chat_mode_active);
      const assistantTurn = saveConversationTurn(companion.id, 'assistant', reply, companion.chat_mode_active);
      memoryTurnIds.push(...[userTurn?.id,assistantTurn?.id].filter(Boolean));
      if (behaviorPlan) recordBehaviorDelivery({ companionId: companion.id, turnKey: randomUUID(), inputStartedAt, plan: behaviorPlan,
        userText: text, deliveredText: reply, channel: 'web' });
    } catch (e) {
      log('warn', `[Playground] saveConversationTurn 失败: ${e.message}`);
    }

    // 后处理（异步，不阻塞响应）：好感度、心情和记忆提取
    (async () => {
      try {
        const fields = syncUpdateCompanionState(companion, text, reply);
        if (acceptConfession) Object.assign(companion, fields);
        if (companion.memory_enabled) {
          try { await extractAndSaveMemories(companion.id, companion.user_id, text, reply, { turnIds: memoryTurnIds }); }
          catch (e) { log('warn', '[Memory] extract failed: ' + e.message); }
          if (userTurn) {
            try { await updateEventsFromTurn(companion, userTurn.id, { queryEmbedding }); }
            catch (e) { log('warn', '[OpenLoop] update failed: ' + e.message); }
          }
          try { await extractAndUpdateUserProfile(companion.id, companion.user_id, text, { turnIds: memoryTurnIds }); }
          catch (e) { log('warn', '[UserProfile] extract failed: ' + e.message); }
        }
      } catch (e) {
        log('warn', `[Playground] postProcess 失败: ${e.message}`);
      }
    })();
  }

  // 返回最新 companion 状态给前端实时显示
  const after = getCompanionById(companion.id) || companion;

  return {
    reply,
    segments: richSegments,
    state: {
      mood: after.current_mood,
      affection_level: after.affection_level,
      relationship_stage: after.relationship_stage,
      scene: after.current_scene || '日常',
    },
    dateSession: dateOutcome?.activeSession || null,
    settledDate: dateOutcome?.settledResult?.settled ? {
      summary: dateOutcome.settledResult.summary,
      resolvedLoops: dateOutcome.settledResult.resolvedLoops || [],
    } : null,
    wardrobeAction: wardrobeOutcome?.item ? {
      intent: wardrobeOutcome.intent,
      item: wardrobeOutcome.item,
      poseId: wardrobeOutcome.poseId || null,
      expressionId: wardrobeOutcome.expressionId || null,
      preferFullBody: wardrobeOutcome.intent === 'today_ootd_photo' || wardrobeOutcome.intent === 'autonomous_style',
      shouldSendTryonPhoto: !!wardrobeOutcome.shouldSendTryonPhoto,
    } : null,
    shouldTriggerCyberPhoto: Boolean(dateOutcome?.triggerCyberPhoto || imagePurpose === 'couple_photo' || imagePurpose === 'date_bg'),
    shouldTriggerDatePhoto: Boolean(dateOutcome?.triggerDatePhoto),
  };
}
