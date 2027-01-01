/** The shared V1 generation/review boundary. It never sends or saves turns. */
import { generateReply, generateReplyWithTools, resolveReplySearchContext } from './ai.mjs';
import { activityAt } from './activity_time.mjs';
import { listReplyEvents } from './event_memory.mjs';
import { CHAT_FALLBACK, isChatFallback } from './chat_response.mjs';
import { isBehaviorEnabled } from './behavior_runtime.mjs';
import { buildReplyContext } from './reply_context.mjs';
import { buildReplyPersona, buildGroundedReplyPrompt } from './reply_prompt.mjs';
import { reviewGroundedReply, findRevisedDuplicate } from './reply_review.mjs';
import { log } from './logger.mjs';
import { getLiveWeather, getCachedLiveWeather, formatWeatherChatFact } from './utils/weather.mjs';

export function usesGroundedReplies(companion, safetyLevel = 'none') {
  return isBehaviorEnabled() && !!companion && !Number(companion.safe_mode) && safetyLevel === 'none';
}

export async function generateGroundedReply(options, { generate = generateReply, review = reviewGroundedReply, search = resolveReplySearchContext, getWeather = null } = {}) {
  const { companion, userText, history = [], memories = [], userProfile = null, events = null,
    behaviorPlan = null, arcState = 'normal', accountId = null, probe = false, channel = 'web',
    personaFacts = [], preferences = null, dailySchedule = null, shapingHint = '', wardrobeHint = '',
    presenceHint = '', dateModeHint = '', worksHint = '', emotionHint = '', arcDirective = '',
    shapingConfirmHint = '', realityFacts = '',
    dateSession = null, photoState = null, albumTools = null,
    inboundPhotoIdentity = null, mode = 'reply', followup = null, relationshipEvent = null, safetyLevel = 'none', now = new Date() } = options;
  const toolState = { toolOutcomes: [], toolsUnsupported: false };
  if (!usesGroundedReplies(companion, safetyLevel)) return { ...toolState, reply: CHAT_FALLBACK, review: { status: 'ineligible', reasons: [] } };
  const recallEnabled = !!Number(companion.memory_enabled);
  let eventRecords = recallEnabled ? events : [];
  if (eventRecords == null) {
    try { eventRecords = listReplyEvents(companion.id); }
    catch { eventRecords = []; }
  }
  const context = buildReplyContext({ userText, history, now, memories: recallEnabled ? memories : [],
    userProfile: recallEnabled ? userProfile : null, events: eventRecords, companionId: companion.id, userId: companion.user_id });
  if (context.unknown.some(item => item.id === 'current')) return { ...toolState, reply: CHAT_FALLBACK, review: { status: 'invalid_context', reasons: [] } };
  if (mode === 'followup') context.task = { kind: 'followup', topic: followup?.topic || '', dueAt: followup?.dueAt || null, status: 'claimed' };
  const dateState = dateSession && dateSession.status === 'active'
    ? {
      id: dateSession.id,
      title: dateSession.title,
      scene: dateSession.scene,
      activityType: dateSession.activity_type || 'custom',
      outfit: Array.isArray(dateSession.outfit_snapshot)
        ? dateSession.outfit_snapshot.map(it => [it.color, it.name].filter(Boolean).join('')).filter(Boolean).slice(0, 4)
        : [],
    }
    : null;
  context.state = { activity: activityAt(companion, dailySchedule, now, userText), timeZone: 'Asia/Shanghai',
    mood: companion.current_mood || '平静', arcState, relationshipEvent, channel,
    ...(dateState ? { dateSession: dateState } : {}),
    ...(albumTools?.albumState ? { albumState: albumTools.albumState } : {}),
    ...(photoState ? { photoState } : {}),
    ...(inboundPhotoIdentity ? { inboundPhotoIdentity } : {}),
    shaping: String(shapingHint || '').slice(0, 1600) };
  let liveWeather = null;
  try {
    liveWeather = options.weather !== undefined
      ? options.weather
      : (getWeather
        ? await getWeather()
        : (generate === generateReply ? await getLiveWeather({ now }) : getCachedLiveWeather(now)));
  } catch { /* fail-open */ }
  if (liveWeather) {
    context.state.weather = {
      city: liveWeather.city,
      condition: liveWeather.conditionZh,
      tempC: liveWeather.tempC,
      apparentTempC: liveWeather.apparentTempC,
      tempMinC: liveWeather.tempMinC,
      tempMaxC: liveWeather.tempMaxC,
      thermalLabel: liveWeather.thermalLabel,
      isRainy: Boolean(liveWeather.isRainy),
      isSnowy: Boolean(liveWeather.isSnowy),
    };
  }
  const weatherHint = formatWeatherChatFact(liveWeather);
  const searchContext = mode === 'followup' ? '' : await search(context.current.text);
  if (searchContext) context.webSearch = searchContext;
  const persona = buildReplyPersona(companion, { personaFacts, preferences });
  const makePrompt = (albumPromptBlock = '') => buildGroundedReplyPrompt(companion, {
    context, behaviorPlan, persona, mode, followup, wardrobeHint, presenceHint, dateModeHint,
    worksHint, emotionHint, arcDirective, shapingConfirmHint, realityFacts,
    albumPromptBlock, weatherHint, inboundPhotoIdentity,
  });
  const prompt = makePrompt(albumTools?.albumPromptBlock);
  const currentInput = mode === 'followup' ? '执行本轮已授权的跟进任务。当前没有新来信。' : context.current.text;
  const historyMessages = context.history.map(turn => ({ role: turn.role, content: turn.text, ...(turn.at ? { created_at: turn.at } : {}) }));
  const genParams = { temperature: companion.temperature, max_tokens: companion.max_tokens, top_p: companion.top_p };
  const genMeta = { accountId, companionId: companion.id, probe, purpose: 'reply', searchContext };
  let draft;
  if (albumTools?.tools?.length && generate === generateReply) {
    const result = await generateReplyWithTools(prompt, historyMessages, currentInput, genParams, {
      ...genMeta, tools: albumTools.tools, executeTool: albumTools.executeTool,
    });
    toolState.toolOutcomes = result.toolOutcomes;
    toolState.toolsUnsupported = result.toolsUnsupported;
    if (result.toolsUnsupported) return { ...toolState, reply: null, review: { status: 'tools_unsupported', reasons: [] } };
    const outcome = result.toolOutcomes.at(-1);
    if (outcome) context.state.photoState = { ...photoState, albumToolOutcome: outcome.status, albumResult: outcome.toolResult };
    draft = result.reply;
  } else {
    draft = await generate(prompt, historyMessages, currentInput, genParams, genMeta);
  }
  if (isChatFallback(draft)) return { ...toolState, reply: draft, review: { status: 'generation_failed', reasons: [] } };
  const reviewMode = process.env.BEHAVIOR_REVIEW_MODE === 'all' ? 'all' : 'adaptive';
  const reviewed = await review({ draft, context, companion, behaviorPlan, persona, accountId, probe, mode: reviewMode });
  if (reviewed.status === 'revised') {
    const dup = findRevisedDuplicate(reviewed.reply, context);
    if (dup) {
      log('warn', `[ReplyReview] revised_duplicate_detected companion=${companion.id ?? 'none'} reason=${dup.reason} sim=${Number(dup.sim || 0).toFixed(2)} lcs=${dup.lcs || 0} reviewReasons=${(reviewed.reasons || []).join(',')}`);
      const reasonsText = (reviewed.reasons || []).join('、') || 'unsupported_fact';
      const retryPrompt = `${makePrompt()}\n\n【防复读重生成要求】\n上一稿审查修订（原因：${reasonsText}）后与近期已发回复重复：「${dup.matchedText.slice(0, 120)}」。请重新生成一句完全不同的简短自然回复：直接回应对方当前来信，严禁复述或改写上一句，也不得编造未发生的新地点或具体事件。`;
      const retryDraft = await generate(retryPrompt, historyMessages, currentInput, genParams, genMeta);
      if (!isChatFallback(retryDraft)) {
        const retryReviewed = await review({ draft: retryDraft, context, companion, behaviorPlan, persona, accountId, probe, mode: reviewMode });
        return { ...toolState, reply: retryReviewed.reply, review: { status: retryReviewed.status, reasons: retryReviewed.reasons } };
      }
    }
  }
  return { ...toolState, reply: reviewed.reply, review: { status: reviewed.status, reasons: reviewed.reasons } };
}
