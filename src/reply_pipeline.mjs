/** The shared V1 generation/review boundary. It never sends or saves turns. */
import { generateReply, resolveReplySearchContext } from './ai.mjs';
import { activityAt } from './activity_time.mjs';
import { listReplyEvents } from './event_memory.mjs';
import { CHAT_FALLBACK, isChatFallback } from './chat_response.mjs';
import { isBehaviorEnabled } from './behavior_runtime.mjs';
import { buildReplyContext } from './reply_context.mjs';
import { buildReplyPersona, buildGroundedReplyPrompt } from './reply_prompt.mjs';
import { reviewGroundedReply } from './reply_review.mjs';
import { getLiveWeather, getCachedLiveWeather, formatWeatherChatFact } from './utils/weather.mjs';

export function usesGroundedReplies(companion, safetyLevel = 'none') {
  return isBehaviorEnabled() && !!companion && !Number(companion.safe_mode) && safetyLevel === 'none';
}

export async function generateGroundedReply(options, { generate = generateReply, review = reviewGroundedReply, search = resolveReplySearchContext, getWeather = null } = {}) {
  const { companion, userText, history = [], memories = [], userProfile = null, events = null,
    behaviorPlan = null, arcState = 'normal', accountId = null, probe = false, channel = 'web',
    personaFacts = [], preferences = null, dailySchedule = null, shapingHint = '', wardrobeHint = '',
    presenceHint = '', dateModeHint = '', dateSession = null, photoState = null,
    mode = 'reply', followup = null, relationshipEvent = null, safetyLevel = 'none', now = new Date() } = options;
  if (!usesGroundedReplies(companion, safetyLevel)) return { reply: CHAT_FALLBACK, review: { status: 'ineligible', reasons: [] } };
  const recallEnabled = !!Number(companion.memory_enabled);
  let eventRecords = recallEnabled ? events : [];
  if (eventRecords == null) {
    try { eventRecords = listReplyEvents(companion.id); }
    catch { eventRecords = []; }
  }
  const context = buildReplyContext({ userText, history, now, memories: recallEnabled ? memories : [],
    userProfile: recallEnabled ? userProfile : null, events: eventRecords, companionId: companion.id, userId: companion.user_id });
  if (context.unknown.some(item => item.id === 'current')) return { reply: CHAT_FALLBACK, review: { status: 'invalid_context', reasons: [] } };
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
    ...(photoState ? { photoState } : {}),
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
  const prompt = buildGroundedReplyPrompt(companion, { context, behaviorPlan, persona, mode, followup, wardrobeHint, presenceHint, dateModeHint, weatherHint });
  const currentInput = mode === 'followup' ? '执行本轮已授权的跟进任务。当前没有新来信。' : context.current.text;
  const draft = await generate(prompt, context.history.map(turn => ({ role: turn.role, content: turn.text, ...(turn.at ? { created_at: turn.at } : {}) })), currentInput, {
    temperature: companion.temperature, max_tokens: companion.max_tokens, top_p: companion.top_p,
  }, { accountId, companionId: companion.id, probe, purpose: 'reply', searchContext });
  if (isChatFallback(draft)) return { reply: draft, review: { status: 'generation_failed', reasons: [] } };
  const reviewed = await review({ draft, context, companion, behaviorPlan, persona, accountId, probe,
    mode: process.env.BEHAVIOR_REVIEW_MODE === 'all' ? 'all' : 'adaptive' });
  return { reply: reviewed.reply, review: { status: reviewed.status, reasons: reviewed.reasons } };
}
