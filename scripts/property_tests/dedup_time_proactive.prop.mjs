import './test_env.mjs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createSuite, gen, runStandaloneSuite } from './pbt.mjs';
import { createFixtureCompanion, extractBraceBlock, nextTestSeq } from './test_env.mjs';
import * as dbm from '../../src/db.mjs';
import {
  shanghaiMessageTime,
  dayPeriod,
  inActivityWindow,
  activityAt,
} from '../../src/activity_time.mjs';
import {
  applySceneUpdate,
  resetScenesForNewDay,
  canAcceptConfession,
} from '../../src/memory.mjs';
import {
  STRIP_WINDOW_MS,
  FALLBACK_DEDUP_WINDOW_SEC,
  stripCurrentTurnFromHistory,
  isProtocolDuplicate,
} from '../../src/inbound_dedup.mjs';
import {
  DEFAULT_DEDUP_DAYS,
  memMaterialId,
  filterRecentlyUsed,
  extractMaterialRefs,
} from '../../src/proactive_material.mjs';
import {
  normalizeForSim,
  ngramSet,
  jaccard,
  longestCommonSubstring,
  isSemanticallySimilar,
  dedupSegments,
} from '../../src/text_similarity.mjs';
import {
  INTENTS,
  INTENT_COOLDOWN_H,
  classifyIntent,
  isAck,
  recentIntentEvents,
  trailingAckStreak,
  isIntentCooled,
  pickMicroAck,
} from '../../src/intent_dedup.mjs';
import {
  goodnightBelongDateKey,
  shouldDemoteMorning,
  buildMorningMissedHint,
  findProactiveCollision,
} from '../../src/proactive.mjs';
import {
  isSleepingNow,
  maybeSleepBlock,
  upsertSleepSchedule,
} from '../../src/sleep.mjs';
import { buildLongTermDigest } from '../../src/plan_tasks.mjs';

const suite = createSuite('dedup_time_proactive');

const proactivePath = fileURLToPath(new URL('../../src/proactive.mjs', import.meta.url));
const getDatePartsSrc = extractBraceBlock(proactivePath, /function getDateParts\s*\(/);
const currentMinuteSrc = extractBraceBlock(proactivePath, /function currentMinute\s*\(/);
const hasMinGapSrc = extractBraceBlock(proactivePath, /function hasMinGap\s*\(/);
const buildDailyItemsSrc = extractBraceBlock(proactivePath, /function buildDailyItems\s*\(/);
const gapWeightedMinuteSrc = extractBraceBlock(proactivePath, /function gapWeightedMinute\s*\(/);
const pickRandomMinutesSrc = extractBraceBlock(proactivePath, /function pickRandomMinutes\s*\(/);
const proactiveHelpers = vm.runInNewContext(
  `const TZ = 'Asia/Shanghai'; const LAST_MINUTE = 23 * 60 + 55; const GOODNIGHT_MINUTE = 22 * 60 + 30; const MIN_GAP_MINUTES = 45;
const GAP_WINDOWS = [[7*60,9*60],[11*60+30,13*60+30],[15*60,16*60+30],[18*60,19*60+30],[20*60+30,22*60+30],[22*60+30,23*60+30]];
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; }
${getDatePartsSrc}\n${currentMinuteSrc}\n${hasMinGapSrc}\n${gapWeightedMinuteSrc}\n${pickRandomMinutesSrc}\n${buildDailyItemsSrc}
({ getDateParts, currentMinute, hasMinGap, buildDailyItems, LAST_MINUTE })`,
);

// Isolated burst-coalesce harness using production enqueueOrRunTurn / beginPreprocess / endPreprocess / flushBurst
const botPath = fileURLToPath(new URL('../../src/bot.mjs', import.meta.url));
const botCoalesceSrc = [
  extractBraceBlock(botPath, /export function enqueueOrRunTurn\s*\(/).replace(/^export\s+/, ''),
  extractBraceBlock(botPath, /function beginPreprocess\s*\(/),
  extractBraceBlock(botPath, /function endPreprocess\s*\(/),
  extractBraceBlock(botPath, /function flushBurst\s*\(/),
].join('\n');

function createBurstHarness({ windowMs = 20, maxWaitMs = 200 } = {}) {
  const pendingBursts = new Map();
  const inflightUsers = new Set();
  const inflightPreprocess = new Map();
  const timers = [];
  const flushed = [];
  let nowMs = 1_000_000;
  const ctx = {
    COALESCE_ENABLED: true,
    COALESCE_WINDOW_MS: windowMs,
    COALESCE_MAX_WAIT_MS: maxWaitMs,
    pendingBursts,
    inflightUsers,
    inflightPreprocess,
    Map,
    Date: { now: () => nowMs },
    Math,
    log: () => {},
    clearTimeout: (id) => {
      const idx = timers.findIndex(t => t.id === id);
      if (idx !== -1) timers.splice(idx, 1);
    },
    setTimeout: (fn, delay) => {
      const id = timers.length + 1;
      timers.push({ id, fn, at: nowMs + delay });
      return id;
    },
    _turnRunner: async (t) => { flushed.push(t); },
  };
  const api = vm.runInNewContext(
    `${botCoalesceSrc}\n({ enqueueOrRunTurn, beginPreprocess, endPreprocess, flushBurst })`,
    ctx,
  );
  return {
    ...api,
    flushed,
    pendingBursts,
    inflightPreprocess,
    advance(ms) {
      nowMs += ms;
      while (true) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > nowMs) break;
        timers.shift();
        next.fn();
      }
    },
  };
}

// ── BC-01: Intl Midnight Hour-24 Wrap & Host-TZ Drift ────────────────────────

suite.add(
  'BC-01.1 shanghaiMessageTime formats SQLite UTC & ISO timestamps in Asia/Shanghai 00..23 without 24:xx wrap and rejects invalid inputs',
  { bugClassId: 'BC-01', trials: 180 },
  gen.record({
    tsMs: gen.timestamp(),
    asSql: gen.boolean(),
    bad: gen.elements([null, undefined, 123, '', 'not-a-date', '2026-13-45 25:61:00']),
  }),
  ({ tsMs, asSql, bad }) => {
    const d = new Date(tsMs);
    const iso = d.toISOString();
    const input = asSql ? iso.replace('T', ' ').slice(0, 19) : iso;
    const formatted = shanghaiMessageTime(input);
    if (typeof formatted !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(formatted)) return false;

    const hour = Number(formatted.slice(11, 13));
    if (hour < 0 || hour > 23) return false;

    // Cross-check against explicit UTC+8 shift (China Standard Time has no DST)
    const sh = new Date(d.getTime() + 8 * 3600_000);
    const expectedPrefix = sh.toISOString().slice(0, 10);
    const expectedHH = String(sh.getUTCHours()).padStart(2, '0');
    const expectedMM = String(sh.getUTCMinutes()).padStart(2, '0');
    if (formatted !== `${expectedPrefix} ${expectedHH}:${expectedMM}`) return false;

    const parts = proactiveHelpers.getDateParts(d);
    if (parts.hour < 0 || parts.hour > 23) return false;
    const min = proactiveHelpers.currentMinute(d);
    if (min < 0 || min >= 1440) return false;

    return shanghaiMessageTime(bad) === null;
  },
);

suite.add(
  'BC-01.2 inActivityWindow & dayPeriod partition Shanghai day consistently',
  { bugClassId: 'BC-01', trials: 150 },
  gen.record({
    nowMs: gen.timestamp(),
    deltaMin: gen.int(-1500, 120),
    schedOffsetMin: gen.nullable(gen.int(-300, 60)),
  }),
  ({ nowMs, deltaMin, schedOffsetMin }) => {
    const now = new Date(nowMs);
    const rec = new Date(nowMs + deltaMin * 60_000);
    const localTime = shanghaiMessageTime(now.toISOString());
    const recTime = shanghaiMessageTime(rec.toISOString());
    const period = dayPeriod(Number(localTime.slice(11, 13)));

    let scheduled = null;
    if (schedOffsetMin != null) {
      const sDate = new Date(nowMs + schedOffsetMin * 60_000);
      const sFmt = shanghaiMessageTime(sDate.toISOString());
      if (sFmt.slice(0, 10) === localTime.slice(0, 10)) {
        scheduled = { time: sFmt.slice(11), activity: '测试活动' };
      }
    }

    const got = inActivityWindow(recTime, { localTime, period, scheduled });
    const recPeriod = dayPeriod(Number(recTime.slice(11, 13)));
    const expected = recTime <= localTime
      && recTime.slice(0, 10) === localTime.slice(0, 10)
      && recPeriod === period
      && (!scheduled || recTime.slice(11) >= scheduled.time);

    return got === expected;
  },
);

// ── BC-02: Stale Scene Persistence vs Same-Day Transition & Reset ────────────

suite.add(
  'BC-02.1 activityAt clears expired scene to null, preserves same-day lastScene, gates dayPlan by plan query, and resets failed extraction',
  { bugClassId: 'BC-02', trials: 160 },
  gen.record({
    scene: gen.elements(['日常', '咖啡馆', '图书馆', '']),
    hoursAgo: gen.int(-2, 48),
    asksPlan: gen.boolean(),
  }),
  ({ scene, hoursAgo, asksPlan }) => {
    const now = new Date(Date.UTC(2026, 5, 15, 10, 0, 0)); // 18:00 CST
    const recorded = new Date(now.getTime() - hoursAgo * 3600_000);
    const comp = { current_scene: scene, scene_recorded_at: recorded.toISOString() };
    const localTime = shanghaiMessageTime(now.toISOString());
    const dayKey = localTime.slice(0, 10);
    const schedule = {
      date_key: dayKey,
      items: [{ time: '09:00', activity: '看书' }, { time: '18:00', activity: '吃晚饭' }],
    };
    const userText = asksPlan ? '你今天有什么安排呀' : '哈哈真不错';
    const act = activityAt(comp, schedule, now, userText);

    const recFmt = shanghaiMessageTime(recorded.toISOString());
    const validNonDaily = Boolean(scene && scene !== '日常');
    const fresh = inActivityWindow(recFmt, { localTime, period: act.period, scheduled: act.scheduled });

    if (!fresh && act.scene !== null) return false;
    if (fresh && validNonDaily && (!act.scene || act.scene.text !== scene)) return false;

    const expectLast = !fresh && validNonDaily && recFmt <= localTime && recFmt.slice(0, 10) === dayKey;
    if (expectLast && (!act.lastScene || act.lastScene.text !== scene)) return false;
    if (!expectLast && act.lastScene !== undefined) return false;

    if (asksPlan && !Array.isArray(act.dayPlan)) return false;
    if (!asksPlan && act.dayPlan !== undefined) return false;

    // DB failed-extraction & new-day reset
    const { companion } = createFixtureCompanion(dbm, { current_scene: '咖啡馆' });
    applySceneUpdate(companion.id, null, { extractionFailed: true, observedAt: new Date(Date.now() + 60_000).toISOString() });
    if (dbm.getCompanionById(companion.id).current_scene !== '日常') return false;

    dbm.patchCompanion(companion.id, { current_scene: '美术馆' });
    resetScenesForNewDay();
    return dbm.getCompanionById(companion.id).current_scene === '日常';
  },
);

// ── BC-16: Inbound History Echo Stripping, Protocol Dedup & Burst Merge ──────

suite.add(
  'BC-16.1 stripCurrentTurnFromHistory is pure, bounded by parts multiset/window, stops at out/old rows; isProtocolDuplicate & claimMessage',
  { bugClassId: 'BC-16', trials: 180 },
  gen.record({
    parts: gen.array(gen.elements(['你好', '在吗', '吃饭了吗']), { minLength: 1, maxLength: 3 }),
    hasOutBarrier: gen.boolean(),
    tailAgeSec: gen.elements([5, 120, 900]),
    wxCand: gen.elements([null, '', '1700000100', '1700000200']),
    wxInc: gen.elements([null, '', '1700000100', '1700000300']),
    candAgeSec: gen.elements([10, FALLBACK_DEDUP_WINDOW_SEC, FALLBACK_DEDUP_WINDOW_SEC + 5]),
  }),
  ({ parts, hasOutBarrier, tailAgeSec, wxCand, wxInc, candAgeSec }) => {
    const nowMs = Date.UTC(2026, 5, 15, 12, 0, 0);
    const oldTs = new Date(nowMs - 3600_000).toISOString().replace('T', ' ').slice(0, 19);
    const tailTs = new Date(nowMs - tailAgeSec * 1000).toISOString().replace('T', ' ').slice(0, 19);

    const history = [
      { direction: 'in', content: parts[0], created_at: oldTs },
      ...(hasOutBarrier ? [{ direction: 'out', content: '我在呀', created_at: tailTs }] : []),
      ...parts.map(p => ({ direction: 'in', content: p, created_at: tailTs })),
    ];
    const snap = JSON.stringify(history);
    const stripped = stripCurrentTurnFromHistory(history, parts, { nowMs, windowMs: STRIP_WINDOW_MS });
    if (JSON.stringify(history) !== snap) return false; // purity

    // Old identical phrase before barrier/window must NEVER be removed.
    if (stripped.length < 1 || stripped[0].content !== parts[0] || stripped[0].created_at !== oldTs) return false;
    if (tailAgeSec * 1000 <= STRIP_WINDOW_MS) {
      if (stripped.length !== (hasOutBarrier ? 2 : 1)) return false;
    } else {
      if (stripped.length !== history.length) return false;
    }

    const cand = { wx_create_time: wxCand, created_at: new Date(nowMs - candAgeSec * 1000).toISOString().replace('T', ' ').slice(0, 19) };
    const inc = { wxCreateTime: wxInc };
    const dup = isProtocolDuplicate(cand, inc, { nowMs });
    const hasC = wxCand != null && wxCand !== '';
    const hasI = wxInc != null && wxInc !== '';
    const expectDup = (hasC && hasI)
      ? String(wxCand) === String(wxInc)
      : (!hasC && !hasI) && candAgeSec <= FALLBACK_DEDUP_WINDOW_SEC;
    if (dup !== expectDup) return false;

    const msgId = `pbt_claim_${nextTestSeq()}`;
    return dbm.claimMessage(msgId) === true && dbm.claimMessage(msgId) === false;
  },
);

suite.add(
  'BC-16.2 enqueueOrRunTurn/flushBurst preserves parts & images and holds flush while inflightPreprocess > 0',
  { bugClassId: 'BC-16', trials: 120 },
  gen.record({
    texts: gen.array(gen.cjkString(2, 12), { minLength: 1, maxLength: 4 }),
    imgCount: gen.int(0, 3),
    holdPreprocess: gen.boolean(),
  }),
  ({ texts, imgCount, holdPreprocess }) => {
    const h = createBurstHarness({ windowMs: 20, maxWaitMs: 200 });
    const user = 'u_burst';
    if (holdPreprocess) h.beginPreprocess(user);

    texts.forEach((t, idx) => {
      h.enqueueOrRunTurn({
        fromUser: user,
        userText: t,
        inboundImages: idx === texts.length - 1 && imgCount > 0
          ? Array.from({ length: imgCount }, (_, k) => ({ id: k }))
          : [],
      });
    });

    h.advance(30);
    if (holdPreprocess) {
      if (h.flushed.length !== 0) return false; // must defer while preprocess active
      h.endPreprocess(user);
      h.advance(2050);
    }

    if (h.flushed.length !== 1) return false;
    const out = h.flushed[0];
    const expectedImages = Math.min(2, imgCount);
    return out.userParts.length === texts.length
      && out.userParts.every((p, i) => p === texts[i])
      && out.inboundImages.length === expectedImages;
  },
);

// ── BC-17: Proactive 14-Day Material Cooldown, Digest Gate & Semantic Dedup ──

suite.add(
  'BC-17.1 filterRecentlyUsed, extractMaterialRefs, isSemanticallySimilar, dedupSegments, findProactiveCollision & buildLongTermDigest',
  { bugClassId: 'BC-17', trials: 150 },
  gen.record({
    anchor: gen.elements(['小汤圆', '法斗多肉', '抹茶拿铁', '西湖断桥']),
    genericOnly: gen.boolean(),
    segCount: gen.int(1, 5),
    excludeDigest: gen.boolean(),
  }),
  async ({ anchor, genericOnly, segCount, excludeDigest }) => {
    if (DEFAULT_DEDUP_DAYS !== 14) return false;

    const mems = [
      { id: 10, content: `橘猫叫${anchor}，特别粘人` },
      { id: 20, content: '昨天周末出去吃饭了' },
    ];
    const usedIds = new Set([memMaterialId(10)]);
    const filtered = filterRecentlyUsed(mems, usedIds);
    if (filtered.length !== 1 || filtered[0].id !== 20 || mems.length !== 2) return false;

    const reply = genericOnly ? '今天周末出门吃饭去了' : `刚才想到你家的${anchor}真可爱`;
    const cands = mems.map(m => ({ id: memMaterialId(m.id), content: m.content }));
    const refs = extractMaterialRefs(reply, cands);
    if (!genericOnly && !refs.includes('mem:10')) return false;
    if (genericOnly && refs.includes('mem:10')) return false;

    const sim = isSemanticallySimilar('刚和室友给多肉换了盆', '刚才和室友给多肉换了盆呀');
    if (typeof sim.hit !== 'boolean' || sim.sim < 0 || sim.sim > 1 || sim.lcs < 0) return false;
    if (longestCommonSubstring('abcdef', 'zcdeq') !== 3) return false;
    if (jaccard(ngramSet(normalizeForSim('早安呀'), 2), ngramSet(normalizeForSim('早安呀'), 2)) !== 1) return false;

    const segments = Array.from({ length: segCount }, (_, i) => i === 0 ? '今天下午去图书馆看书了' : '今天下午去图书馆看书了呀');
    const deduped = dedupSegments(segments);
    if (deduped.kept.length !== 1 || deduped.kept[0] !== segments[0]) return false;

    const collision = findProactiveCollision('今天下午去图书馆看书了呀', ['今天下午去图书馆看书了']);
    if (!collision) return false;

    // Digest cooldown gate check
    const { account, companion } = createFixtureCompanion(dbm);
    const sumId = dbm.saveMemory({
      companionId: companion.id,
      userId: account.id,
      memoryType: 'daily_summary',
      content: `2026-06-14 日记忆：聊起${anchor}`,
    });
    const excl = excludeDigest ? new Set([memMaterialId(sumId)]) : null;
    const digest = await buildLongTermDigest(companion.id, account.id, { excludeUsedIds: excl });
    if (excludeDigest && digest.includes(anchor)) return false;
    if (!excludeDigest && !digest.includes(anchor)) return false;
    return true;
  },
);

// ── BC-18: Morning Demotion, Cross-Midnight Goodnight & Intent Ack-Crop ──────

suite.add(
  'BC-18.1 goodnightBelongDateKey, shouldDemoteMorning, buildMorningMissedHint & intent_dedup ack/cooldown gates',
  { bugClassId: 'BC-18', trials: 180 },
  gen.record({
    shHour: gen.int(0, 23),
    shMin: gen.int(0, 59),
    sentToday: gen.boolean(),
    replyShHour: gen.int(0, 23),
    replySameDay: gen.boolean(),
    questionMark: gen.boolean(),
    ackText: gen.elements(['好', '知道了', '嗯嗯', '收到啦']),
    badTs: gen.elements([0, -100, null, 'bad', NaN]),
  }),
  ({ shHour, shMin, sentToday, replyShHour, replySameDay, questionMark, ackText, badTs }) => {
    // Construct Shanghai date 2026-06-15 shHour:shMin -> UTC = Date.UTC(2026,5,15,shHour,shMin) - 8h
    const shMs = Date.UTC(2026, 5, 15, shHour, shMin, 0) - 8 * 3600_000;
    const now = new Date(shMs);
    const gnKey = goodnightBelongDateKey(now);
    const expectedGnKey = shHour < 5 ? '2026-06-14' : '2026-06-15';
    if (gnKey !== expectedGnKey) return false;

    const todayKey = '2026-06-15';
    const replyDayOffset = replySameDay ? 0 : -1;
    const replyMs = Date.UTC(2026, 5, 15 + replyDayOffset, replyShHour, 10, 0) - 8 * 3600_000;
    const lastUserReplyAt = new Date(replyMs).toISOString();

    const demoteRes = shouldDemoteMorning({
      goodmorningSentForDate: sentToday ? todayKey : '2026-06-14',
      todayKey,
      lastUserReplyAt,
    });
    const expectDemote = sentToday || (replySameDay && replyShHour >= 5);
    if (demoteRes.demote !== expectDemote) return false;

    if (INTENT_COOLDOWN_H.morning >= 24 || INTENT_COOLDOWN_H.goodnight >= 24) return false;
    if (!INTENTS.includes(classifyIntent('记得带伞呀'))) return false;

    const userMsg = questionMark ? `${ackText}？` : ackText;
    if (questionMark && isAck(userMsg) !== false) return false;
    if (!questionMark && isAck(userMsg) !== true) return false;

    const events = recentIntentEvents([{ role: 'assistant', content: '记得带齐东西哦', ts: shMs - 60_000 }], shMs, 24);
    const streak = trailingAckStreak([
      { role: 'user', content: '嗯' },
      { role: 'user', content: '好' },
    ]);
    if (streak !== 2) return false;
    const cooled = isIntentCooled({ intent: 'remind', events, nowMs: shMs, ackStreak: streak });
    if (!cooled.cooled) return false;
    if (!pickMicroAck('remind', [])) return false;

    const hint = buildMorningMissedHint([
      { received_at: badTs, content: '坏时间戳消息' },
      { received_at: shMs, content: '早安呀' },
    ]);
    if (hint.includes('Invalid Date') || hint.includes('坏时间戳消息') || !hint.includes('早安呀')) return false;
    return true;
  },
);

// ── BC-19: Proactive Min-Gap, Confession Window & Sleep Grace Window ─────────

suite.add(
  'BC-19.1 hasMinGap validates sorted intervals; canAcceptConfession & maybeSleepBlock grace window + missed queue',
  { bugClassId: 'BC-19', trials: 150 },
  gen.record({
    mins: gen.array(gen.int(420, 1400), { minLength: 0, maxLength: 6 }),
    gap: gen.int(15, 60),
    sinceBedMin: gen.int(-15, 60),
    isPlea: gen.boolean(),
    affection: gen.int(0, 100),
    daysMet: gen.int(0, 15),
  }),
  ({ mins, gap, sinceBedMin, isPlea, affection, daysMet }) => {
    const sorted = [...mins].sort((a, b) => a - b);
    let expectMinGap = true;
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i] - sorted[i - 1] < gap) expectMinGap = false;
    }
    if (sorted.length > 0 && proactiveHelpers.LAST_MINUTE - sorted[sorted.length - 1] < gap) {
      expectMinGap = false;
    }
    if (proactiveHelpers.hasMinGap(sorted, gap) !== expectMinGap) return false;

    const { companion: rawComp } = createFixtureCompanion(dbm, { affection_level: affection });
    const createdIso = new Date(Date.now() - daysMet * 86400_000 - 10_000).toISOString();
    dbm.patchCompanion(rawComp.id, { created_at: createdIso });
    const companion = dbm.getCompanionById(rawComp.id);
    const canConfess = canAcceptConfession(companion);
    if (canConfess !== (affection >= 55 && daysMet >= 5)) return false;

    // Sleep grace window check: 0 <= sinceBedMin < 30 && isPlea -> extend 20m & unblocked
    const todayKey = dbm.shanghaiDateKey(new Date());
    const bedAt = Date.now() - sinceBedMin * 60_000;
    const wakeAt = bedAt + 8 * 3600_000;
    upsertSleepSchedule(companion.id, {
      enabled: 1,
      today_date: todayKey,
      today_bed_at: bedAt,
      today_wake_at: wakeAt,
      is_sleeping: 0,
    });
    const now = bedAt + sinceBedMin * 60_000;
    const content = isPlea ? '再陪我聊一会嘛' : '好的晚安';
    const res = maybeSleepBlock({ companionId: companion.id, msgType: 'text', content, receivedAt: now });

    if (sinceBedMin < 0) {
      return res.blocked === false && isSleepingNow(companion.id, now) === false;
    }
    if (sinceBedMin < 30 && isPlea) {
      if (res.blocked !== false || res.reason !== 'plea_to_stay') return false;
      const updated = dbm.getSleepRow(companion.id);
      return updated.today_bed_at === now + 20 * 60_000;
    }
    if (res.blocked !== true) return false;
    return dbm.getUnconsumedMissed(companion.id).length >= 1;
  },
);

suite.add(
  'BC-19.2 buildDailyItems produces sorted schedule respecting goodnight window & boundaries',
  { bugClassId: 'BC-19', trials: 130 },
  gen.record({
    count: gen.int(0, 6),
    startMin: gen.int(420, 600),
    endMin: gen.int(1200, 1435),
    goodnightMin: gen.int(1260, 1410),
  }),
  ({ count, startMin, endMin, goodnightMin }) => {
    const items = proactiveHelpers.buildDailyItems(count, startMin, endMin, goodnightMin);
    for (let i = 1; i < items.length; i++) {
      if (items[i].minute < items[i - 1].minute) return false;
    }
    const hasGoodnight = items.some(it => it.kind === 'goodnight');
    const expectGoodnight = endMin >= goodnightMin && goodnightMin >= startMin;
    if (hasGoodnight !== expectGoodnight) return false;
    return items.every(it => it.sent === false && it.minute >= startMin && it.minute <= endMin);
  },
);

await runStandaloneSuite(suite, import.meta.url);
export default suite;
