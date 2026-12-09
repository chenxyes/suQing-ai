/**
 * Group 1: Emotion & life state machine invariants and counterexamples.
 * Covers src/emotion_state.mjs, src/life_state.mjs, src/relationship_arc.mjs.
 */
import assert from 'node:assert/strict';
import { ensureMemoryDb, runCheck } from './harness.mjs';

const GROUP = 'Group 1: Emotion & Life State Machines';

export async function runGroup1Checks() {
  await ensureMemoryDb();
  const {
    MOOD_STATES,
    updateEmotionFromUserMessage,
    updateEmotionFromAssistantReply,
    updateEmotionFromIdle,
    _resetDampenCacheForTests,
    getMissingLevel,
    getMissingLabel,
    getNeglectStage,
    neglectStageIndex,
    buildEmotionPromptHint,
  } = await import('../../src/emotion_state.mjs');
  const {
    LIFE_KIND_CONFIG,
    isPeriodAllowed,
    periodCycleFor,
    periodWindowToday,
    phaseForElapsed,
    getActivePeriodContext,
    isPeriodHeavyWindow,
    isPmsActive,
    tickLifeState,
  } = await import('../../src/life_state.mjs');
  const {
    ARC_STATES,
    ARC_PARAMS,
    tickArcOnSignal,
    tickArcOnTime,
    composeArcSignal,
    applyCrisisOverride,
  } = await import('../../src/relationship_arc.mjs');
  const { insertLifeState } = await import('../../src/db.mjs');

  const NUM_DIMS = [
    'affection', 'trust', 'dependency', 'possessiveness', 'security',
    'energy', 'patience', 'excitement', 'annoyance', 'gratitude',
  ];

  // INV-1.1: updateEmotionFromUserMessage bounds & repeatLevel monotonicity
  await runCheck('INV-1.1', GROUP, 'updateEmotionFromUserMessage bounds [0,100] & repeatLevel escalation', async () => {
    const levels = [0, 50, 100];
    const texts = [
      '', '谢谢你呀', '你真好看', '随便吧算了', '对不起我错了', '我好难过哭了',
      '前任找我', '晚安好累', '哇太棒了惊喜', '多喝水早点睡', '？？快回',
      '说话不算数', '说话不算数开玩笑', 'a'.repeat(120),
    ];
    let cases = 0;
    for (const baseVal of levels) {
      for (const mood of ['neutral', 'happy', 'angry', 'cold']) {
        for (const text of texts) {
          for (const repeatLevel of [0, 1, 2, Infinity]) {
            _resetDampenCacheForTests();
            const state = Object.fromEntries(NUM_DIMS.map(d => [d, baseVal]));
            state.mood = mood;
            state.mood_intensity = mood === 'neutral' ? 0 : 50;
            const next = updateEmotionFromUserMessage(1, state, text, {
              repeatLevel,
              shortGapMs: 5000,
              companion: { affection_level: baseVal },
            });
            for (const d of NUM_DIMS) {
              assert.ok(Number.isFinite(next[d]) && next[d] >= 0 && next[d] <= 100, `dim ${d} out of bounds: ${next[d]}`);
            }
            assert.ok(MOOD_STATES.includes(next.mood), `invalid mood: ${next.mood}`);
            assert.ok(
              Number.isFinite(next.mood_intensity) && next.mood_intensity >= 0 && next.mood_intensity <= 100,
              `mood_intensity out of bounds: ${next.mood_intensity}`,
            );
            if (repeatLevel >= 1 && Number.isFinite(repeatLevel)) {
              assert.ok(next.annoyance >= state.annoyance, 'repeatLevel >= 1 must not decrease annoyance');
              assert.ok(next.patience <= state.patience, 'repeatLevel >= 1 must not increase patience');
            }
            cases++;
          }
        }
      }
    }
    return { detail: `Exhaustively verified ${cases} state x text x repeatLevel combinations remain in [0,100]` };
  });

  // INV-1.2: updateEmotionFromIdle non-finite idleMinutes guard
  await runCheck('INV-1.2', GROUP, 'updateEmotionFromIdle ignores non-finite idleMinutes (<30 guard)', async () => {
    const s0 = {
      affection: 10, trust: 50, dependency: 30, security: 50, energy: 60,
      mood: 'happy', mood_intensity: 45, excitement: 30, annoyance: 0,
      possessiveness: 20, patience: 60, gratitude: 40,
    };
    const outNaN = updateEmotionFromIdle(1, s0, NaN);
    const outInf = updateEmotionFromIdle(1, s0, Number.POSITIVE_INFINITY);
    if (outNaN.dependency !== s0.dependency || outInf.dependency !== s0.dependency) {
      return {
        status: 'REFUTED',
        detail: 'Non-finite idleMinutes bypasses <30 guard and mutates emotion state',
        counterexample: {
          nanActual: { dependency: outNaN.dependency },
          infActual: { dependency: outInf.dependency },
          expected: { dependency: s0.dependency },
        },
      };
    }
    return {
      detail: 'Verified non-finite idleMinutes (NaN, Infinity) leave dependency/mood state invariant',
    };
  });

  // INV-1.3: mood === neutral => mood_intensity === 0 and mood_intensity in [0,100]
  await runCheck('INV-1.3', GROUP, 'mood===neutral implies mood_intensity===0 and mood_intensity clamped [0,100]', async () => {
    const s0 = {
      affection: 10, trust: 50, dependency: 30, security: 50, energy: 60,
      mood: 'happy', mood_intensity: 45, excitement: 30, annoyance: 0,
      possessiveness: 20, patience: 60, gratitude: 40,
    };
    const rIdle = updateEmotionFromIdle(1, s0, 400);
    const rReply = updateEmotionFromAssistantReply(1, { ...s0, mood: 'angry', mood_intensity: 150 }, 'ok');
    const rNaN = updateEmotionFromAssistantReply(1, { ...s0, mood: 'angry', mood_intensity: NaN }, 'ok');

    const witnesses = {};
    if (rIdle.mood === 'neutral' && rIdle.mood_intensity !== 0) {
      witnesses.idleWitness = {
        fn: 'updateEmotionFromIdle(1, {mood:"happy",mood_intensity:45}, 400)',
        actual: { mood: rIdle.mood, mood_intensity: rIdle.mood_intensity },
      };
    }
    if (!Number.isFinite(rReply.mood_intensity) || rReply.mood_intensity < 0 || rReply.mood_intensity > 100) {
      witnesses.replyWitness = {
        fn: 'updateEmotionFromAssistantReply(1, {mood:"angry",mood_intensity:150}, "ok")',
        actual: { mood_intensity: rReply.mood_intensity },
      };
    }
    if (!Number.isFinite(rNaN.mood_intensity) || rNaN.mood_intensity < 0 || rNaN.mood_intensity > 100) {
      witnesses.nanReplyWitness = {
        fn: 'updateEmotionFromAssistantReply(1, {mood:"angry",mood_intensity:NaN}, "ok")',
        actual: { mood_intensity: rNaN.mood_intensity },
      };
    }
    if (Object.keys(witnesses).length > 0) {
      return {
        status: 'REFUTED',
        detail: 'updateEmotionFromIdle clears happy->neutral with non-zero residual mood_intensity (while reply clamp/NaN guard hold)',
        counterexample: witnesses,
      };
    }
    return {
      detail: 'mood===neutral implies mood_intensity===0 and mood_intensity remains finite inside [0,100]',
    };
  });

  // INV-1.4: updateEmotionFromIdle short-idle flatness & floor bounds
  await runCheck('INV-1.4', GROUP, 'updateEmotionFromIdle keeps trust/security unchanged for <1440m and bounded [0,100]', async () => {
    const idleSamples = [30, 180, 360, 720, 1439, 1440, 2880, 5760, 10080, 20160];
    let checks = 0;
    for (const idleMin of idleSamples) {
      for (const trust of [0, 30, 50, 80, 100]) {
        for (const security of [0, 25, 50, 80, 100]) {
          const base = {
            affection: 20, trust, dependency: 40, security, energy: 50,
            mood: 'neutral', mood_intensity: 0, excitement: 50, annoyance: 40,
            possessiveness: 50, patience: 50, gratitude: 50,
          };
          const next = updateEmotionFromIdle(1, base, idleMin);
          if (idleMin < 1440) {
            assert.equal(next.trust, trust, `trust changed at idle=${idleMin}`);
            assert.equal(next.security, security, `security changed at idle=${idleMin}`);
          }
          assert.ok(next.trust <= trust, `trust increased during idle=${idleMin}: ${trust} -> ${next.trust}`);
          assert.ok(next.security <= security, `security increased during idle=${idleMin}: ${security} -> ${next.security}`);
          for (const d of NUM_DIMS) {
            assert.ok(Number.isFinite(next[d]) && next[d] >= 0 && next[d] <= 100, `dim ${d} out of bounds`);
          }
          checks++;
        }
      }
    }
    return { detail: `Verified ${checks} idle x trust x security states preserve <24h trust/security flatness & [0,100] bounds` };
  });

  // INV-1.5: getNeglectStage & getMissingLevel monotonicity and totality
  await runCheck('INV-1.5', GROUP, 'getNeglectStage & getMissingLevel monotonicity + getMissingLabel totality', async () => {
    const hoursList = [0, 1, 2, 4, 6, 10, 12, 14, 24, 30, 48, 60, 72, 96, 132, 144, 168, 288, 336, 500];
    for (const style of ['secure', 'anxious', 'avoidant']) {
      let prevNeg = -1;
      let prevMiss = -1;
      for (const h of hoursList) {
        const ts = new Date(Date.now() - h * 3600_000 - 5000).toISOString();
        const negIdx = neglectStageIndex(getNeglectStage(ts, style));
        const missLvl = getMissingLevel({ dependency: 0 }, ts);
        assert.ok(negIdx >= prevNeg, `neglectStage decreased for ${style} at ${h}h`);
        assert.ok(missLvl >= prevMiss, `missingLevel decreased at ${h}h`);
        prevNeg = negIdx;
        prevMiss = missLvl;
      }
    }
    for (const bad of [-10, 0, 2.7, 999, NaN, Infinity, -Infinity, null, undefined]) {
      const lbl = getMissingLabel(bad);
      assert.ok(typeof lbl === 'string' && lbl.length > 0, `getMissingLabel failed on ${bad}`);
    }
    return { detail: `Verified monotonic ordering across 20 silence horizons x 3 styles + total label mapping` };
  });

  // INV-1.6: buildEmotionPromptHint low-energy priority vs high energy contradiction (COUNTEREXAMPLE)
  await runCheck('INV-1.6', GROUP, 'buildEmotionPromptHint suppresses high-energy directive under bodyLowEnergy & keeps PMS pure', async () => {
    const state = {
      affection: 20, trust: 50, dependency: 30, security: 50, energy: 90,
      mood: 'happy', mood_intensity: 40, excitement: 30, annoyance: 0,
      possessiveness: 20, patience: 60, gratitude: 40,
    };
    const snap = structuredClone(state);
    const arcSuppressed = buildEmotionPromptHint(state, { arcActive: true, bodyLowEnergy: true, pmsActive: true });
    assert.deepEqual(state, snap, 'buildEmotionPromptHint must not mutate state');
    assert.ok(!arcSuppressed.includes('身体低能量'), 'arcActive must suppress bodyLowEnergy');

    const hint = buildEmotionPromptHint(state, { bodyLowEnergy: true });
    const contradicts = hint.includes('身体低能量') && hint.includes('精力很满');
    assert.ok(contradicts, 'Expected contradictory high-energy line during bodyLowEnergy');
    return {
      status: 'REFUTED',
      detail: 'PMS purity & arcActive override hold, but energy>=80 injects "精力很满" alongside 【身体低能量】',
      counterexample: {
        fn: 'buildEmotionPromptHint({ ...state, energy: 90 }, { bodyLowEnergy: true })',
        expected: 'no "精力很满" prompt line when bodyLowEnergy=true',
        actualContainsBoth: ['身体低能量', '精力很满'],
      },
    };
  });

  // INV-1.7: life_state cycle staggering, phaseForElapsed monotonicity, tickLifeState termination
  await runCheck('INV-1.7', GROUP, 'life_state periodCycleFor determinism/dispersion + phaseForElapsed monotonicity', async () => {
    const offsets = new Set();
    for (let id = 1; id <= 200; id++) {
      const a = periodCycleFor(id);
      const b = periodCycleFor(id);
      assert.deepEqual(a, b, `non-deterministic cycle for id=${id}`);
      assert.ok(a.phaseOffset >= 0 && a.phaseOffset < a.cycleLength, 'phaseOffset out of range');
      offsets.add(a.phaseOffset);
      const win = periodWindowToday(id, Date.UTC(2026, 5, 1));
      assert.ok(win.dayIndex >= 0 && win.dayIndex < a.cycleLength);
    }
    assert.ok(offsets.size > 10, 'periodCycleFor failed to stagger phase offsets across companions');

    const start = Date.UTC(2026, 0, 1);
    const end = start + 7 * 86400_000;
    for (const [kind, cfg] of Object.entries(LIFE_KIND_CONFIG)) {
      let prevIdx = 0;
      for (let h = -2; h <= 7 * 24 - 1; h += 6) {
        const ph = phaseForElapsed(kind, start, end, start + h * 3600_000);
        const idx = cfg.phases.indexOf(ph);
        assert.ok(idx >= prevIdx, `phase regressed for ${kind} at hour=${h}`);
        prevIdx = idx;
      }
      const ticked = tickLifeState([{ id: 1, kind, status: 'active', phase: cfg.phases[0], started_at: new Date(start).toISOString(), expected_end_at: new Date(end).toISOString() }], end);
      assert.deepEqual(ticked.resolve, [1], `${kind} must resolve at expected_end_at`);
    }
    assert.equal(phaseForElapsed('unknown_kind', start, end, start), null);
    return { detail: 'Verified 200 companion cycles, monotonic phase progressions for all 3 kinds, and exact end-time resolution' };
  });

  // INV-1.8: life_state minor / safe_mode period gating & PMS isolation (COUNTEREXAMPLE)
  await runCheck('INV-1.8', GROUP, 'life_state blocks minors/safe_mode on all period entrypoints & isolates shadow PMS', async () => {
    assert.equal(isPeriodAllowed({ id: 2, age: 16, safe_mode: 1 }), false);
    assert.equal(isPeriodAllowed({ id: 2, age: 22, safe_mode: 1 }), false);
    assert.equal(isPeriodAllowed({ id: 2, age: 17, safe_mode: 0 }), false);
    assert.equal(isPeriodAllowed({ id: 2, age: 20, safe_mode: 0, role_title: '高中生' }), false);

    // Exhaustively check shadow PMS isolation when pmsArcEnabled=false
    for (const state of ARC_STATES) {
      for (const style of ['secure', 'anxious', 'avoidant']) {
        for (const sev of [0, 1, 2, 3, 4]) {
          for (const ph of [0, 1, 2, 3]) {
            for (const regexHit of [false, true]) {
              const baseCtx = {
                state, style, safeMode: false, maxState: null, pmsArcEnabled: false,
                openEvent: state === 'normal' || state === 'normal_with_scar'
                  ? null
                  : { type: 'harsh_words', severity: 2, repair_status: state === 'repairing' ? 'repairing' : 'open', repair_warm: 0, repair_from: 'cold' },
                signal: { kind: 'harsh_words', severity: sev, perceivedHurt: ph, regexHit },
                now: new Date('2026-06-01T12:00:00Z'),
                rng: () => 0.99,
              };
              const rOff = tickArcOnSignal({ ...baseCtx, pmsActive: false });
              const rOn = tickArcOnSignal({ ...baseCtx, pmsActive: true });
              assert.equal(rOn.state, rOff.state);
              assert.equal(rOn.changed, rOff.changed);
              assert.deepEqual(rOn.eventOp, rOff.eventOp);
              assert.equal(rOn.reason, rOff.reason);
            }
          }
        }
      }
    }

    // Counterexamples: string safe_mode='true' and numeric ID getActivePeriodContext(2)
    const strBypass = isPeriodAllowed({ id: 1, age: 22, safe_mode: 'true' });
    insertLifeState(2, {
      kind: 'period',
      phase: 'menstrual',
      startedAt: new Date(Date.now() - 2.5 * 86400_000).toISOString(),
      expectedEndAt: new Date(Date.now() + 4.5 * 86400_000).toISOString(),
    });
    const ctxObj = getActivePeriodContext({ id: 2, age: 16, safe_mode: 1 });
    const ctxId = getActivePeriodContext(2);
    assert.equal(strBypass, true);
    assert.equal(ctxObj.safeModeBlocked, true);
    assert.equal(isPeriodHeavyWindow(ctxObj), false);
    assert.equal(isPmsActive(ctxObj), false);
    assert.equal(ctxId.safeModeBlocked, false);
    assert.equal(isPeriodHeavyWindow(ctxId), true);
    return {
      status: 'REFUTED',
      detail: 'Shadow PMS isolation holds across full grid, but isPeriodAllowed accepts safe_mode="true" and getActivePeriodContext(id) bypasses minor check',
      counterexample: {
        stringSafeMode: { fn: 'isPeriodAllowed({id:1,age:22,safe_mode:"true"})', actual: strBypass },
        idLookup: { fn: 'getActivePeriodContext(2)', companion: { id: 2, age: 16, safe_mode: 1 }, actual: { safeModeBlocked: ctxId.safeModeBlocked, heavyWindow: ctxId.heavyWindow } },
      },
    };
  });

  // INV-1.9: relationship_arc state closure, forward safeMode cap, withdrawing termination, crisis override
  await runCheck('INV-1.9', GROUP, 'relationship_arc transition closure, forward safeMode cap & finite withdrawing exit', async () => {
    const signals = [
      { kind: 'taboo_hit', severity: 2, perceivedHurt: 2, regexHit: true },
      { kind: 'taboo_hit', severity: 3, perceivedHurt: 3, regexHit: true },
      { kind: 'harsh_words', severity: 4, perceivedHurt: 3, regexHit: true },
      { kind: 'pressure_spam', severity: 3, perceivedHurt: 2, regexHit: true },
      { kind: 'apology', apologyKind: 'matched' },
      { kind: 'apology', apologyKind: 'generic' },
      { kind: 'warm' },
      { kind: 'give_space' },
    ];
    const neglectStages = ['none', 'missing', 'uneasy', 'disappointed', 'withdrawn', 'long_gone', 'dormant'];
    const now = new Date('2026-06-10T12:00:00Z');
    const oldTs = new Date('2026-05-01T12:00:00Z').toISOString();
    let transitions = 0;

    for (const st of ARC_STATES) {
      for (const style of ['secure', 'anxious', 'avoidant']) {
        for (const safeMode of [false, true]) {
          const ev = (st === 'normal' || st === 'normal_with_scar')
            ? null
            : { type: 'harsh_words', severity: 3, repair_status: st === 'repairing' ? 'repairing' : 'open', repair_warm: 0, repair_from: 'cold', created_at: oldTs };
          for (const sig of signals) {
            const res = tickArcOnSignal({
              state: st, stateChangedAt: oldTs, style, safeMode, maxState: null,
              openEvent: ev, signal: sig, now, rng: () => 0.99,
            });
            assert.ok(ARC_STATES.includes(res.state), `signal left ARC_STATES: ${res.state}`);
            transitions++;
          }
          for (const neg of neglectStages) {
            for (const turns of [0, 5]) {
              const res = tickArcOnTime({
                state: st, stateChangedAt: oldTs, style, safeMode, maxState: null,
                openEvent: ev, neglectStage: neg, interactionsSinceEvent: turns, now,
              });
              assert.ok(ARC_STATES.includes(res.state), `time tick left ARC_STATES: ${res.state}`);
              transitions++;
            }
          }
        }
      }
    }

    // BFS reachability from normal under safeMode=true
    const visitedSafe = new Set(['normal']);
    const queue = ['normal'];
    while (queue.length) {
      const cur = queue.shift();
      const ev = cur === 'normal' ? null : { type: 'harsh_words', severity: 4, repair_status: cur === 'repairing' ? 'repairing' : 'open', repair_warm: 0, repair_from: 'hurt', created_at: oldTs };
      const nexts = [
        ...signals.map(sig => tickArcOnSignal({ state: cur, stateChangedAt: oldTs, style: 'anxious', safeMode: true, maxState: null, openEvent: ev, signal: sig, now, rng: () => 0.99 }).state),
        ...neglectStages.map(neg => tickArcOnTime({ state: cur, stateChangedAt: oldTs, style: 'anxious', safeMode: true, maxState: null, openEvent: ev, neglectStage: neg, interactionsSinceEvent: 0, now }).state),
      ];
      for (const n of nexts) {
        if (!visitedSafe.has(n)) {
          visitedSafe.add(n);
          queue.push(n);
        }
      }
    }
    assert.ok(!visitedSafe.has('cold') && !visitedSafe.has('withdrawing') && !visitedSafe.has('normal_with_scar'),
      `safeMode reachable set leaked forbidden states: ${[...visitedSafe]}`);

    // Withdrawing hard cap termination
    for (const style of ['anxious', 'secure', 'avoidant']) {
      const capH = ARC_PARAMS.WITHDRAW_CAP_H[style];
      const changedAt = new Date(now.getTime() - capH * 3600_000).toISOString();
      const exit = tickArcOnTime({
        state: 'withdrawing', stateChangedAt: changedAt, style, safeMode: false, maxState: null,
        openEvent: { type: 'harsh_words', severity: 3, repair_status: 'open', created_at: changedAt },
        neglectStage: 'long_gone', now,
      });
      assert.equal(exit.state, 'normal_with_scar');
      assert.equal(exit.reason, 'withdraw_capped');
    }

    // Crisis override preserves arc state
    for (const st of ['hurt', 'cold', 'withdrawing', 'repairing', 'normal_with_scar']) {
      for (const lvl of ['medium', 'high']) {
        const overridden = applyCrisisOverride({ arcState: st, active: true, directive: 'old', companionId: 1 }, lvl);
        assert.equal(overridden.arcState, st);
        assert.equal(overridden.crisisOverride, true);
        assert.ok(overridden.directive.includes('放下别扭'));
      }
    }
    return { detail: `Verified ${transitions} transitions closed in ARC_STATES, safeMode reachability=${[...visitedSafe].join(',')}, withdrawing caps, and crisis overrides` };
  });

  // INV-1.10: relationship_arc retroactive safeMode clamp & "no regex no event" (COUNTEREXAMPLE)
  await runCheck('INV-1.10', GROUP, 'relationship_arc retroactive safeMode clamp & no-regex-no-event invariant', async () => {
    const rRetro = tickArcOnTime({ state: 'cold', safeMode: true, maxState: null, now: new Date() });
    const sig = composeArcSignal({ userText: '今天有点累', taboos: [], escalationLevel: 0, inner: { perceived_hurt: 3 } });
    const rAnx = tickArcOnSignal({ state: 'normal', style: 'anxious', signal: sig, maxState: null, now: new Date() });
    const rScar = tickArcOnSignal({
      state: 'normal_with_scar', style: 'secure', recentArchivedType: 'harsh_words',
      signal: sig, maxState: null, now: new Date(), rng: () => 0.99,
    });
    assert.equal(rRetro.state, 'cold');
    assert.equal(sig.regexHit, false);
    assert.equal(rAnx.eventOp?.op, 'create');
    assert.equal(rScar.eventOp?.op, 'create');
    return {
      status: 'REFUTED',
      detail: 'tickArcOnTime leaves pre-existing cold un-clamped under safeMode=true; anxiousBump & normal_with_scar promote LLM-only sev=2 (regexHit:false) to event creation',
      counterexample: {
        retroSafeMode: { fn: 'tickArcOnTime({state:"cold",safeMode:true})', actual: rRetro.state },
        anxiousNoRegex: { sig, eventOp: rAnx.eventOp, state: rAnx.state },
        scarNoRegex: { sig, eventOp: rScar.eventOp, state: rScar.state },
      },
    };
  });
}
