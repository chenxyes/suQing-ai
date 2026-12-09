import './test_env.mjs';
import { createSuite, gen, runStandaloneSuite } from './pbt.mjs';
import { createFixtureCompanion } from './test_env.mjs';
import * as dbm from '../../src/db.mjs';
import {
  MOOD_STATES,
  getEmotionStateWithDefaults,
  updateEmotionFromUserMessage,
  updateEmotionFromAssistantReply,
  updateEmotionFromIdle,
  _resetDampenCacheForTests,
  getNeglectStage,
  neglectStageIndex,
  buildEmotionPromptHint,
} from '../../src/emotion_state.mjs';
import {
  LIFE_KIND_CONFIG,
  PERIOD_ADULT_MIN_AGE,
  isPeriodAllowed,
  periodCycleFor,
  periodWindowToday,
  phaseForElapsed,
  getActivePeriodContext,
  isPeriodHeavyWindow,
  isPmsActive,
  tickLifeState,
  refreshLifeState,
} from '../../src/life_state.mjs';
import {
  scrubFabricatedIllness,
  scrubPeriodDisclosure,
} from '../../src/moderation.mjs';
import {
  ARC_STATES,
  ARC_PARAMS,
  tickArcOnSignal,
  tickArcOnTime,
  composeSeverity,
  repairNeed,
  userRaisedMemoryTopic,
  applyCrisisOverride,
  buildArcToneDirective,
} from '../../src/relationship_arc.mjs';
import {
  computeRelationshipStage,
  DAYS_TO_LOVER,
  DAYS_AS_LOVER_TO_DEEP,
  affectionDailyCap,
  syncUpdateCompanionState,
} from '../../src/memory.mjs';
import { shanghaiDateKey } from '../../src/db.mjs';

const suite = createSuite('emotion_life_arc');

const EMO_DIMS = [
  'affection', 'trust', 'dependency', 'possessiveness', 'security',
  'energy', 'patience', 'excitement', 'annoyance', 'gratitude', 'mood_intensity',
];

const { companion: sharedEmoComp } = createFixtureCompanion(dbm, { name: '情绪测试' });
const { companion: nanEmoComp } = createFixtureCompanion(dbm, { name: 'NaN隔离测试' });

const genFiniteEmotionState = gen.record({
  affection: gen.int(0, 100),
  trust: gen.int(0, 100),
  dependency: gen.int(0, 100),
  possessiveness: gen.int(0, 100),
  security: gen.int(0, 100),
  energy: gen.int(0, 100),
  patience: gen.int(0, 100),
  excitement: gen.int(0, 100),
  annoyance: gen.int(0, 100),
  gratitude: gen.int(0, 100),
  mood_intensity: gen.int(0, 100),
  mood: gen.elements(MOOD_STATES),
  availability: gen.elements(['free', 'half', 'busy']),
  attention: gen.int(0, 100),
});

// ── BC-03: Emotion Causality, Repeat Escalation & Prompt Hint ────────────────

suite.add(
  'BC-03.1 updateEmotionFromIdle never raises trust/security, keeps <1440m flat, keeps dims finite in [0,100]',
  { bugClassId: 'BC-03', trials: 180 },
  gen.record({
    state: genFiniteEmotionState,
    idleMin: gen.oneOf(
      gen.elements([0, 29, 30, 180, 360, 720, 1439, 1440, 2880, 5760, 10080, 20160]),
      gen.int(0, 25000),
    ),
    affectionLevel: gen.nullable(gen.int(0, 100)),
  }),
  ({ state, idleMin, affectionLevel }) => {
    const startTrust = state.trust;
    const startSec = state.security;
    const next = updateEmotionFromIdle(sharedEmoComp.id, state, idleMin, affectionLevel);

    for (const dim of EMO_DIMS) {
      const v = next[dim];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) {
        return false;
      }
    }
    if (!MOOD_STATES.includes(next.mood)) return false;

    if (idleMin < 1440 && (next.trust !== startTrust || next.security !== startSec)) return false;
    if (next.trust > startTrust) return false;
    if (next.security > startSec) return false;
    return true;
  },
);

suite.add(
  'BC-03.1b updateEmotionFromIdle / updateEmotionFromUserMessage sanitize NaN/Infinity into finite [0,100]',
  { bugClassId: 'BC-03', trials: 120 },
  gen.record({
    badDim: gen.elements(EMO_DIMS),
    badVal: gen.elements([NaN, Infinity, -Infinity]),
    idleMin: gen.elements([1500, 3000]),
  }),
  ({ badDim, badVal, idleMin }) => {
    const base = { ...getEmotionStateWithDefaults(nanEmoComp.id), [badDim]: badVal };
    const afterIdle = updateEmotionFromIdle(nanEmoComp.id, base, idleMin, 50);
    const afterMsg = updateEmotionFromUserMessage(nanEmoComp.id, base, '谢谢你', { companion: { affection_level: 50 } });
    return Number.isFinite(afterIdle[badDim]) && afterIdle[badDim] >= 0 && afterIdle[badDim] <= 100
      && Number.isFinite(afterMsg[badDim]) && afterMsg[badDim] >= 0 && afterMsg[badDim] <= 100;
  },
);

suite.add(
  'BC-03.2 updateEmotionFromUserMessage keeps [0,100] bounds and repeatLevel>=1 monotonically raises annoyance & lowers patience',
  { bugClassId: 'BC-03', trials: 160 },
  gen.record({
    annoyance: gen.int(0, 70),
    patience: gen.int(30, 100),
    trust: gen.int(0, 100),
    security: gen.int(0, 100),
    repeatLevel: gen.int(1, 3),
    msg: gen.elements(['在吗', '谢谢你', '随便吧', '说话不算数', '骗你的啦哈哈', '你好呀']),
  }),
  ({ annoyance, patience, trust, security, repeatLevel, msg }) => {
    _resetDampenCacheForTests();
    const state = {
      ...getEmotionStateWithDefaults(sharedEmoComp.id),
      annoyance,
      patience,
      trust,
      security,
    };
    const next = updateEmotionFromUserMessage(sharedEmoComp.id, state, msg, {
      repeatLevel,
      companion: { affection_level: 50 },
    });
    for (const dim of EMO_DIMS) {
      if (!Number.isFinite(next[dim]) || next[dim] < 0 || next[dim] > 100) return false;
    }
    if (next.annoyance <= annoyance) return false;
    if (next.patience >= patience) return false;

    // Repeat call within 30min window must continue escalating (bypasses dampening).
    const next2 = updateEmotionFromUserMessage(sharedEmoComp.id, next, msg, {
      repeatLevel,
      companion: { affection_level: 50 },
    });
    if (next.annoyance < 100 && next2.annoyance <= next.annoyance) return false;
    if (next.patience > 0 && next2.patience >= next.patience) return false;
    return true;
  },
);

suite.add(
  'BC-03.3 updateEmotionFromAssistantReply keeps dims finite in [0,100] and valid mood',
  { bugClassId: 'BC-03', trials: 140 },
  gen.record({
    mood: gen.elements(MOOD_STATES),
    mood_intensity: gen.int(0, 100),
    dependency: gen.int(0, 100),
    excitement: gen.int(0, 100),
    annoyance: gen.int(0, 100),
    energy: gen.int(0, 100),
    reply: gen.oneOf(gen.elements(['嗯', '哈哈😊', 'x'.repeat(60)]), gen.cjkString(1, 60)),
  }),
  ({ mood, mood_intensity, dependency, excitement, annoyance, energy, reply }) => {
    const base = {
      ...getEmotionStateWithDefaults(sharedEmoComp.id),
      mood, mood_intensity, dependency, excitement, annoyance, energy,
    };
    const next = updateEmotionFromAssistantReply(sharedEmoComp.id, base, reply);
    for (const dim of EMO_DIMS) {
      if (!Number.isFinite(next[dim]) || next[dim] < 0 || next[dim] > 100) return false;
    }
    return MOOD_STATES.includes(next.mood);
  },
);

suite.add(
  'BC-03.4 getNeglectStage is monotone non-decreasing wrt silence across attachment styles',
  { bugClassId: 'BC-03', trials: 150 },
  gen.record({
    style: gen.elements(['secure', 'anxious', 'avoidant']),
    hoursA: gen.int(0, 450),
    hoursB: gen.int(0, 450),
  }),
  ({ style, hoursA, hoursB }) => {
    const lo = Math.min(hoursA, hoursB);
    const hi = Math.max(hoursA, hoursB);
    const now = Date.now();
    // Add 1s buffer to avoid millisecond clock skew between the two Date.now() calls inside getNeglectStage.
    const tsLo = new Date(now - lo * 3_600_000).toISOString();
    const tsHi = new Date(now - hi * 3_600_000 - 1000).toISOString();
    const sLo = getNeglectStage(tsLo, style);
    const sHi = getNeglectStage(tsHi, style);
    return neglectStageIndex(sHi) >= neglectStageIndex(sLo);
  },
);

suite.add(
  'BC-03.5 buildEmotionPromptHint never mutates state and suppresses low-energy when arcActive=true',
  { bugClassId: 'BC-03', trials: 150 },
  gen.record({
    mood: gen.elements(MOOD_STATES),
    annoyance: gen.int(0, 100),
    patience: gen.int(0, 100),
    energy: gen.int(0, 100),
    dependency: gen.int(0, 100),
    pmsActive: gen.boolean(),
    bodyLowEnergy: gen.boolean(),
    arcActive: gen.boolean(),
  }),
  ({ mood, annoyance, patience, energy, dependency, pmsActive, bodyLowEnergy, arcActive }) => {
    const state = {
      ...getEmotionStateWithDefaults(sharedEmoComp.id),
      mood, annoyance, patience, energy, dependency,
    };
    const snapshot = JSON.stringify(state);
    const hint = buildEmotionPromptHint(state, { pmsActive, bodyLowEnergy, arcActive });
    if (typeof hint !== 'string') return false;
    if (JSON.stringify(state) !== snapshot) return false;
    if (arcActive) {
      if (hint.includes('低能量模式') || hint.includes('身体低能量')) return false;
    }
    return true;
  },
);

// ── BC-04: Life State Adult/School Gate, Cycle Staggering & Illness Scrubbing ──

suite.add(
  'BC-04.1 isPeriodAllowed enforces age>=18, safe_mode=0, non-school tags, and refreshLifeState creates 0 period rows when disallowed',
  { bugClassId: 'BC-04', trials: 140 },
  gen.record({
    age: gen.elements([-1, 0, 10, 16, 17, 18, 22, 30, NaN, null, undefined]),
    safe_mode: gen.elements([0, 1]),
    role_title: gen.elements(['邻家女孩', '大学生', '高中生', '初三学生', '高二', '程序员']),
    personality_tags: gen.elements(['["温柔"]', '["中学生"]', '["高中部"]', '["活泼"]']),
    dayOffset: gen.int(0, 35),
  }),
  ({ age, safe_mode, role_title, personality_tags, dayOffset }) => {
    const comp = { id: 900001 + dayOffset, age, safe_mode, role_title, personality_tags };
    const allowed = isPeriodAllowed(comp);
    const schoolHit = /(初中|高中|中学生|初中生|高中生|高一|高二|高三|初一|初二|初三|未成年|高中部|初中部|青少年|中学部)/.test(
      `${role_title} ${personality_tags}`,
    );
    const expected = !Number(safe_mode) && Number.isFinite(Number(age)) && Number(age) >= PERIOD_ADULT_MIN_AGE && !schoolHit;
    if (allowed !== expected) return false;

    if (!allowed) {
      const { companion: dbComp } = createFixtureCompanion(dbm, {
        age: Number.isFinite(age) ? age : 16,
        safe_mode,
        role_title,
        personality_tags,
      });
      const nowMs = Date.UTC(2026, 5, 1) + dayOffset * 86400_000;
      const res = refreshLifeState(dbComp, nowMs);
      const ctx = getActivePeriodContext(dbComp, nowMs);
      if (res.onset !== 0) return false;
      if (isPmsActive(ctx) || isPeriodHeavyWindow(ctx)) return false;
    }
    return true;
  },
);

suite.add(
  'BC-04.2 periodCycleFor bounds and multi-companion cycle staggering across IDs',
  { bugClassId: 'BC-04', trials: 140 },
  gen.int(1, 50000),
  (companionId) => {
    const { cycleLength, phaseOffset } = periodCycleFor(companionId);
    if (cycleLength < 26 || cycleLength > 32) return false;
    if (phaseOffset < 0 || phaseOffset >= cycleLength) return false;

    const win = periodWindowToday(companionId, Date.UTC(2026, 5, 1) + companionId * 1000);
    if (win.active && !LIFE_KIND_CONFIG.period.phases.includes(win.phase)) return false;
    if (!win.active && win.phase !== null) return false;

    // Distinct IDs should stagger rather than synchronizing all companions to one phase.
    const batch = Array.from({ length: 12 }, (_, i) => periodCycleFor(companionId + i));
    const uniquePairs = new Set(batch.map(x => `${x.cycleLength}:${x.phaseOffset}`));
    return uniquePairs.size >= 4;
  },
);

suite.add(
  'BC-04.3 tickLifeState resolves expired rows and returns phases strictly within LIFE_KIND_CONFIG[kind].phases',
  { bugClassId: 'BC-04', trials: 150 },
  gen.record({
    kind: gen.elements(['period', 'minor_illness', 'injury', 'unknown_kind']),
    elapsedHours: gen.int(-10, 240),
    durationHours: gen.int(24, 168),
    status: gen.elements(['active', 'resolved']),
  }),
  ({ kind, elapsedHours, durationHours, status }) => {
    const startMs = Date.UTC(2026, 5, 1, 0, 0, 0);
    const endMs = startMs + durationHours * 3600_000;
    const nowMs = startMs + elapsedHours * 3600_000;
    const phase = phaseForElapsed(kind, startMs, endMs, nowMs);
    const cfg = LIFE_KIND_CONFIG[kind];
    if (!cfg) {
      return phase === null;
    }
    if (!cfg.phases.includes(phase)) return false;

    const row = {
      id: 42,
      kind,
      status,
      phase: cfg.phases[0],
      started_at: new Date(startMs).toISOString(),
      expected_end_at: new Date(endMs).toISOString(),
    };
    const { advance, resolve } = tickLifeState([row], nowMs);
    if (status !== 'active') return advance.length === 0 && resolve.length === 0;
    if (nowMs >= endMs) return resolve.includes(42) && advance.length === 0;
    if (resolve.length > 0) return false;
    return advance.every(a => cfg.phases.includes(a.phase));
  },
);

suite.add(
  'BC-04.4 scrubFabricatedIllness & scrubPeriodDisclosure enforce severe, archive-backed, and affection gates',
  { bugClassId: 'BC-04', trials: 160 },
  gen.record({
    severePhrase: gen.elements(['我住院了', '我去做手术了', '我割腕了', '我想死']),
    diagnosedPhrase: gen.elements(['我感冒了', '我发烧了', '我崴脚了', '我大姨妈来了']),
    symptomPhrase: gen.elements(['我嗓子有点不舒服', '今天好累呀']),
    activeKind: gen.elements(['none', 'period', 'minor_illness', 'injury']),
    affectionLevel: gen.int(0, 100),
    gateAffection: gen.int(40, 70),
    periodPhrase: gen.elements(['我来大姨妈了', '今天有点痛经', '来例假好烦']),
  }),
  ({ severePhrase, diagnosedPhrase, symptomPhrase, activeKind, affectionLevel, gateAffection, periodPhrase }) => {
    const activeLifeStates = activeKind === 'none' ? [] : [{ kind: activeKind }];
    const reply = `${severePhrase}||${symptomPhrase}`;
    const out1 = scrubFabricatedIllness(reply, 1, { activeLifeStates });
    if (out1.includes(severePhrase) || !out1.includes(symptomPhrase)) return false;

    // Unarchived diagnosed illness must be scrubbed when gate is active.
    const diagOut = scrubFabricatedIllness(`${diagnosedPhrase}||${symptomPhrase}`, 1, { activeLifeStates: [] });
    if (diagOut.includes(diagnosedPhrase) || !diagOut.includes(symptomPhrase)) return false;

    // Matching active life_state unlocks that category only.
    const expectedAllowed =
      (activeKind === 'minor_illness' && (diagnosedPhrase.includes('感冒') || diagnosedPhrase.includes('发烧')))
      || (activeKind === 'injury' && diagnosedPhrase.includes('崴脚'))
      || (activeKind === 'period' && diagnosedPhrase.includes('姨妈'));
    const matchOut = scrubFabricatedIllness(diagnosedPhrase, 1, { activeLifeStates });
    if (expectedAllowed && matchOut !== diagnosedPhrase) return false;
    if (!expectedAllowed && matchOut.includes(diagnosedPhrase)) return false;

    // Negation is exempted.
    const negated = `没有${severePhrase}啦`;
    if (scrubFabricatedIllness(negated, 1, { activeLifeStates: [] }) !== negated) return false;

    // Period disclosure gate by affectionLevel vs gateAffection.
    const periodOut = scrubPeriodDisclosure(`${periodPhrase}||${symptomPhrase}`, { affectionLevel, gateAffection });
    if (affectionLevel < gateAffection && periodOut.includes(periodPhrase)) return false;
    if (affectionLevel >= gateAffection && !periodOut.includes(periodPhrase)) return false;

    return true;
  },
);

// ── BC-05: Conflict Arc Ops Clamp, Safe Mode, PMS Cap & Topic Gate ───────────

const ARC_RANK = { normal: 0, normal_with_scar: 0, repairing: 0, hurt: 1, cold: 2, withdrawing: 3 };

suite.add(
  'BC-05.1 tickArcOnSignal enforces safeMode ceiling, maxState clamp, and PMS sensitivity/regex gates',
  { bugClassId: 'BC-05', trials: 200 },
  gen.record({
    state: gen.elements(['normal', 'normal_with_scar', 'hurt', 'repairing']),
    safeMode: gen.boolean(),
    maxState: gen.elements([null, 'hurt', 'cold', 'withdrawing']),
    style: gen.elements(['secure', 'anxious', 'avoidant']),
    kind: gen.elements(['taboo_hit', 'harsh_words', 'pressure_spam', 'apology', 'warm', 'give_space']),
    severity: gen.int(0, 4),
    perceivedHurt: gen.int(0, 3),
    regexHit: gen.boolean(),
    pmsActive: gen.boolean(),
    pmsArcEnabled: gen.boolean(),
    apologyKind: gen.elements(['matched', 'generic']),
    rngVal: gen.elements([0.1, 0.9]),
  }),
  ({ state, safeMode, maxState, style, kind, severity, perceivedHurt, regexHit, pmsActive, pmsArcEnabled, apologyKind, rngVal }) => {
    const openEvent = (state === 'hurt' || state === 'repairing')
      ? { type: 'harsh_words', severity: 3, repair_status: state === 'repairing' ? 'repairing' : 'open', repair_warm: 0, repair_from: 'cold', apology_kind: 'matched', created_at: new Date(Date.UTC(2026, 5, 1)).toISOString() }
      : null;
    const now = new Date(Date.UTC(2026, 5, 2, 12, 0, 0));
    const signal = { kind, severity, perceivedHurt, regexHit, apologyKind };
    const ctx = {
      state,
      stateChangedAt: new Date(Date.UTC(2026, 5, 1)).toISOString(),
      style,
      safeMode,
      maxState,
      openEvent,
      signal,
      todayEventCount: 0,
      now,
      rng: () => rngVal,
      pmsActive,
      pmsArcEnabled,
    };
    const res = tickArcOnSignal(ctx);
    if (!ARC_STATES.includes(res.state)) return false;
    if (safeMode && (res.state === 'cold' || res.state === 'withdrawing')) return false;
    if (maxState && ARC_RANK[res.state] > ARC_RANK[maxState]) return false;

    // Shadow-only contract: when !pmsArcEnabled, result state must match non-PMS baseline identically.
    if (!pmsArcEnabled) {
      const baseline = tickArcOnSignal({ ...ctx, pmsActive: false });
      if (res.state !== baseline.state) return false;
    }

    // PMS+anxious ceiling on normal/normal_with_scar: eff===2 must never escalate directly to cold (sev 4),
    // and !regexHit must never trigger PMS boost.
    if ((state === 'normal' || state === 'normal_with_scar') && severity === 2) {
      if (res.state === 'cold') return false;
      if (!regexHit && pmsActive && pmsArcEnabled) {
        const noPms = tickArcOnSignal({ ...ctx, pmsActive: false });
        if (res.state !== noPms.state) return false;
      }
    }
    return true;
  },
);

suite.add(
  'BC-05.2 tickArcOnTime clamps rank > maxState immediately, prevents permanent withdrawing, and keeps safeMode<=hurt on new transitions',
  { bugClassId: 'BC-05', trials: 180 },
  gen.record({
    state: gen.elements(ARC_STATES),
    safeMode: gen.boolean(),
    maxState: gen.elements([null, 'hurt', 'cold', 'withdrawing']),
    style: gen.elements(['secure', 'anxious', 'avoidant']),
    neglectStage: gen.elements(['none', 'missing', 'uneasy', 'disappointed', 'withdrawn', 'long_gone', 'dormant']),
    hoursIn: gen.int(0, 300),
    interactions: gen.int(0, 8),
  }),
  ({ state, safeMode, maxState, style, neglectStage, hoursIn, interactions }) => {
    const now = new Date(Date.UTC(2026, 5, 10, 12, 0, 0));
    const stateChangedAt = new Date(now.getTime() - hoursIn * 3600_000).toISOString();
    const openEvent = ['hurt', 'cold', 'withdrawing', 'repairing'].includes(state)
      ? { type: 'harsh_words', severity: 3, repair_status: state === 'repairing' ? 'repairing' : 'open', created_at: stateChangedAt }
      : null;

    const res = tickArcOnTime({
      state, stateChangedAt, style, safeMode, maxState, openEvent, neglectStage, interactionsSinceEvent: interactions, now,
    });
    if (!ARC_STATES.includes(res.state)) return false;

    if (maxState && ARC_RANK[state] > ARC_RANK[maxState]) {
      const expectedClamp = safeMode && ARC_RANK[maxState] > 1 ? 'hurt' : maxState;
      if (res.state !== expectedClamp || res.reason !== 'ops_clamp') return false;
    } else if (maxState && ARC_RANK[res.state] > ARC_RANK[maxState]) {
      return false;
    }

    // Reachable safeMode states (normal/normal_with_scar/hurt/repairing) never escalate into cold/withdrawing.
    if (safeMode && ARC_RANK[state] <= 1 && (res.state === 'cold' || res.state === 'withdrawing')) {
      return false;
    }

    // Withdrawing hard cap prevents permanent cold war (when unclamped by maxState).
    if (!maxState && state === 'withdrawing' && hoursIn >= ARC_PARAMS.WITHDRAW_CAP_H[style]) {
      if (res.state !== 'normal_with_scar' || res.reason !== 'withdraw_capped') return false;
    }
    return true;
  },
);

suite.add(
  'BC-05.3 userRaisedMemoryTopic matches synonym groups & >=2-char overlap; applyCrisisOverride overrides conflict directives',
  { bugClassId: 'BC-05', trials: 140 },
  gen.record({
    pair: gen.elements([
      ['我又梦到我爸了', '他父亲三年前过世了'],
      ['最近好焦虑失眠', '工作压力大有些抑郁'],
      ['想起前任有点难受', '之前分手后一直没缓过来'],
      ['今天天气不错', '我喜欢喝冰美式'],
    ]),
    shouldMatch: gen.boolean(),
    arcState: gen.elements(['hurt', 'cold', 'withdrawing', 'repairing']),
    crisisLevel: gen.elements(['none', 'medium', 'high']),
  }),
  ({ pair, shouldMatch, arcState, crisisLevel }) => {
    const [u, m] = shouldMatch ? pair : ['今天中午吃了面条', '周末去图书馆看小说'];
    const raised = userRaisedMemoryTopic(u, m);
    if (shouldMatch && !pair[0].includes('天气') && !raised) return false;
    if (!shouldMatch && raised) return false;

    const directive = buildArcToneDirective(arcState, { triggerText: 'test' });
    if (!directive) return false;
    const ctx = { active: true, arcState, directive, companionId: null };
    const overridden = applyCrisisOverride(ctx, crisisLevel);
    if (crisisLevel === 'medium' || crisisLevel === 'high') {
      if (!overridden.crisisOverride || !overridden.directive.includes('最高优先级：先放下别扭')) return false;
    } else if (overridden.crisisOverride) {
      return false;
    }

    // Pure severity/repairNeed sanity
    if (composeSeverity({ regexSeverity: 0, perceivedHurt: 3 }) > 2) return false;
    if (repairNeed('cold', 'avoidant', 'generic') < 1) return false;
    return true;
  },
);

// ── BC-06: Relationship Stage Gates & Safe-Mode Ceiling ──────────────────────

suite.add(
  'BC-06.1 syncUpdateCompanionState enforces [0,100] affection, daily cap, confession+time gates, and safe_mode<=朋友',
  { bugClassId: 'BC-06', trials: 160 },
  gen.record({
    curAff: gen.int(0, 100),
    gainedToday: gen.int(0, 30),
    sameDay: gen.boolean(),
    daysMet: gen.int(0, 40),
    daysLover: gen.int(0, 45),
    confessed: gen.boolean(),
    safeMode: gen.elements([0, 1]),
    oldStage: gen.elements(['陌生人', '朋友', '暧昧', '恋人']),
    msg: gen.elements(['好爱你呀天天想你谢谢你真的超喜欢你', '讨厌滚垃圾差劲', '今天天气还行']),
  }),
  ({ curAff, gainedToday, sameDay, daysMet, daysLover, confessed, safeMode, oldStage, msg }) => {
    const today = shanghaiDateKey();
    const createdIso = new Date(Date.now() - daysMet * 86400_000 - 60_000).toISOString();
    const loverIso = new Date(Date.now() - daysLover * 86400_000 - 60_000).toISOString();
    const { companion } = createFixtureCompanion(dbm, {
      affection_level: curAff,
      safe_mode: safeMode,
      relationship_stage: oldStage,
      created_at: createdIso,
    });
    const fakeCompanion = {
      ...companion,
      affection_level: curAff,
      affection_day: sameDay ? today : '2020-01-01',
      affection_today: gainedToday,
      relationship_stage: oldStage,
      created_at: createdIso,
      became_lover_at: oldStage === '恋人' ? loverIso : null,
      confessed_at: confessed ? createdIso : null,
      user_confessed_at: null,
      safe_mode: safeMode,
    };

    const fields = syncUpdateCompanionState(fakeCompanion, msg, '好呀');
    const newAff = fields.affection_level;
    if (!Number.isFinite(newAff) || newAff < 0 || newAff > 100) return false;

    // Daily positive cap check
    const priorToday = sameDay ? gainedToday : 0;
    const cap = affectionDailyCap(curAff);
    const actualDelta = newAff - curAff;
    if (actualDelta > Math.max(0, cap - priorToday)) return false;

    const stageOrder = ['陌生人', '朋友', '暧昧', '恋人', '深爱'];
    const stored = dbm.getCompanionById(companion.id);
    if (safeMode === 1 && stageOrder.indexOf(stored.relationship_stage) > stageOrder.indexOf('朋友')) {
      return false;
    }

    const rawStage = computeRelationshipStage(newAff);
    if (stageOrder.indexOf(rawStage) > stageOrder.indexOf(oldStage)) {
      if (rawStage === '恋人' && !(confessed && daysMet >= DAYS_TO_LOVER)) {
        if (stored.relationship_stage === '恋人') return false;
      }
      if (rawStage === '深爱' && !(daysLover >= DAYS_AS_LOVER_TO_DEEP)) {
        if (stored.relationship_stage === '深爱') return false;
      }
    }
    return true;
  },
);

await runStandaloneSuite(suite, import.meta.url);
export default suite;
