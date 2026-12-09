/**
 * Group 4: Dedup, cooldown, scheduling, timezone, and burst-merge invariants.
 * Covers src/inbound_dedup.mjs, src/intent_dedup.mjs, src/proactive_material.mjs,
 * src/proactive_engine.mjs, src/activity_time.mjs, src/bot.mjs.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { ensureMemoryDb, runCheck } from './harness.mjs';

const GROUP = 'Group 4: Dedup, Cooldown & Scheduling';

export async function runGroup4Checks() {
  await ensureMemoryDb();
  const { stripCurrentTurnFromHistory, isProtocolDuplicate } = await import('../../src/inbound_dedup.mjs');
  const {
    INTENTS,
    INTENT_COOLDOWN_H,
    classifyIntent,
    topicKey,
    isAck,
    isIntentCooled,
  } = await import('../../src/intent_dedup.mjs');
  const { memMaterialId, filterRecentlyUsed, extractMaterialRefs } = await import(
    '../../src/proactive_material.mjs'
  );
  const { computeEmotionMultiplier, computeProactiveMotivation, shouldBackoffProactive } = await import(
    '../../src/proactive_engine.mjs'
  );
  const { shanghaiMessageTime, dayPeriod, inActivityWindow } = await import('../../src/activity_time.mjs');
  const { enqueueOrRunTurn, __setTurnRunnerForTest } = await import('../../src/bot.mjs');

  await runCheck(
    'INV-4.1',
    GROUP,
    'Inbound current-turn stripping idempotence, UTC parsing, and protocol dedup',
    () => {
      const nowMs = Date.parse('2026-12-09T02:05:00Z');
      // Protocol duplicate checks via wx_create_time primary key and short-window fallback
      assert.equal(
        isProtocolDuplicate(
          { wx_create_time: '1700000100', content: '早安', created_at: '2026-12-09 02:00:00' },
          { wxCreateTime: '1700000100', content: '早安' },
          { nowMs },
        ),
        true,
        'Identical wxCreateTime must be flagged as protocol duplicate',
      );
      assert.equal(
        isProtocolDuplicate(
          { wx_create_time: '1700000101', content: '晚安', created_at: '2026-12-09 02:04:50' },
          { wxCreateTime: '1700000102', content: '晚安' },
          { nowMs },
        ),
        false,
        'Distinct wxCreateTime must not be flagged as duplicate',
      );
      assert.equal(
        isProtocolDuplicate(
          { content: '你好', created_at: '2026-12-09 02:04:58' },
          { content: '你好' },
          { nowMs },
        ),
        true,
        'Missing wxCreateTime within fallback window flags duplicate',
      );

      // Counterexample 1: repeat invocation is NOT idempotent on duplicate trailing turns
      const sqliteTime = '2026-12-09 02:04:55';
      const dupHistory = [
        { role: 'user', direction: 'in', content: '你好', created_at: sqliteTime },
        { role: 'user', direction: 'in', content: '你好', created_at: sqliteTime },
      ];
      const pass1 = stripCurrentTurnFromHistory(dupHistory, ['你好'], { nowMs });
      const pass2 = stripCurrentTurnFromHistory(pass1, ['你好'], { nowMs });

      // Counterexample 2: ISO-8601 timestamp ending with 'Z' causes NaN age in stripCurrentTurnFromHistory
      const isoHistory = [
        { role: 'user', direction: 'in', content: '你好', created_at: '2026-12-09T02:04:55Z' },
      ];
      const passIso = stripCurrentTurnFromHistory(isoHistory, ['你好'], { nowMs });

      if (pass1.length !== pass2.length || passIso.length !== 0) {
        return {
          status: 'REFUTED',
          detail: 'stripCurrentTurnFromHistory fails idempotence on repeated turns and fails to strip ISO timestamps already ending in Z',
          counterexample: {
            nonIdempotentPassLengths: { input: dupHistory.length, pass1: pass1.length, pass2: pass2.length },
            isoZTimestampKeptCount: passIso.length,
          },
        };
      }
      return { detail: 'Inbound stripping is idempotent and handles ISO-8601 timestamps uniformly' };
    },
  );

  await runCheck(
    'INV-4.2',
    GROUP,
    'Intent cooldown monotonicity, ack-streak backoff, and material repetition filtering',
    () => {
      assert.ok(Array.isArray(INTENTS) || typeof INTENTS === 'object');
      const nowMs = Date.parse('2026-12-09T10:00:00Z');
      const intent = classifyIntent('记得喝水呀');
      const cooldownH = INTENT_COOLDOWN_H[intent] ?? 6;
      const cooldownMs = cooldownH * 3600 * 1000;

      const recentEvent = [{ intent, topic: topicKey('喝水'), ts: nowMs - Math.floor(cooldownMs * 0.5) }];
      const expiredEvent = [{ intent, topic: topicKey('喝水'), ts: nowMs - cooldownMs - 1000 }];

      const cooledRecent = isIntentCooled({
        intent,
        topic: topicKey('喝水'),
        events: recentEvent,
        nowMs,
        ackStreak: 0,
      });
      assert.equal(cooledRecent?.cooled, true, 'Intent inside cooldown window must be cooled');

      const cooledExpired = isIntentCooled({
        intent,
        topic: topicKey('喝水'),
        events: expiredEvent,
        nowMs,
        ackStreak: 0,
      });
      assert.equal(cooledExpired?.cooled, false, 'Intent past cooldown window with ackStreak=0 must no longer be cooled');

      const cooledAck = isIntentCooled({
        intent,
        topic: topicKey('喝水'),
        events: recentEvent,
        nowMs,
        ackStreak: 3,
      });
      assert.equal(cooledAck?.cooled, true, 'Higher ackStreak must preserve or extend cooldown');

      assert.equal(isAck('嗯嗯'), true);
      assert.equal(isAck('我今天去公园看到好多猫在晒太阳'), false);

      const mems = [
        { id: 11, content: '昨天买了一盆迷迭香' },
        { id: 12, content: '周末想去爬山看日出' },
      ];
      const used = new Set([memMaterialId(11)]);
      const remaining = filterRecentlyUsed(mems, used);
      assert.deepEqual(remaining.map((m) => m.id), [12]);

      const refs = extractMaterialRefs('昨天买了一盆迷迭香今天长高了', mems);
      assert.ok(Array.isArray(refs));

      return {
        detail: 'Intent cooldown is monotone in elapsed time and ackStreak; material filter excludes used IDs cleanly',
      };
    },
  );

  await runCheck(
    'INV-4.3',
    GROUP,
    'Proactive emotion-multiplier finiteness and timezone-invariant backoff timestamps',
    () => {
      const okMult = computeEmotionMultiplier({ mood: 'happy', mood_intensity: 60, dependency: 50, neglect_stage: 'none' });
      assert.ok(typeof okMult === 'number' && Number.isFinite(okMult) && okMult > 0);
      const okMotivation = computeProactiveMotivation({ id: 1, safe_mode: 0 }, {});
      assert.ok(typeof okMotivation === 'number' && Number.isFinite(okMotivation));

      // Counterexample 1: NaN dependency poisons multiplier and proactive motivation
      const nanMult = computeEmotionMultiplier({ mood: 'happy', mood_intensity: 60, dependency: NaN });

      const nanMotivationOut = execFileSync(
        process.execPath,
        [
          '-e',
          `
          process.env.DB_PATH = ':memory:';
          (async () => {
            const { getDb } = await import('./src/db.mjs');
            const { computeProactiveMotivation } = await import('./src/proactive_engine.mjs');
            const db = getDb();
            db.prepare("INSERT OR IGNORE INTO users (id, wechat_user_id) VALUES (1, 'u1')").run();
            db.prepare("INSERT OR IGNORE INTO companions (id, user_id, bot_id, name, age, safe_mode) VALUES (1, 1, 'b1', '苏晴', 22, 0)").run();
            db.prepare("INSERT OR REPLACE INTO companion_emotion_state (companion_id, mood, mood_intensity, affection, trust, dependency, updated_at) VALUES (1, 'neutral', 30, 50, 50, 'NaN', datetime('now'))").run();
            const m = computeProactiveMotivation({ id: 1, safe_mode: 0 }, {});
            console.log(JSON.stringify({ nanMotivation: Number.isNaN(m) ? 'NaN' : m }));
          })();
          `,
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, DB_PATH: ':memory:' },
          encoding: 'utf8',
        },
      );
      const { nanMotivation } = JSON.parse(nanMotivationOut.trim().split('\n').pop());

      // Counterexample 2: TZ=Asia/Shanghai parses SQLite UTC timestamp without Z as local time (+8h error)
      const fiveMinAgoUtc = new Date(Date.now() - 5 * 60_000).toISOString().slice(0, 19).replace('T', ' ');
      const utcBackoff = shouldBackoffProactive({
        id: 1,
        proactive_intensity: 'normal',
        attachment_style: 'secure',
        last_proactive_reply_at: fiveMinAgoUtc,
        last_user_reply_at: fiveMinAgoUtc,
        proactive_unanswered: 0,
      });
      const shanghaiProbe = execFileSync(
        process.execPath,
        [
          '-e',
          `
          process.env.DB_PATH = ':memory:';
          import('./src/proactive_engine.mjs').then(({ shouldBackoffProactive }) => {
            const ts = ${JSON.stringify(fiveMinAgoUtc)};
            const res = shouldBackoffProactive({
              id: 1,
              proactive_intensity: 'normal',
              attachment_style: 'secure',
              last_proactive_reply_at: ts,
              last_user_reply_at: ts,
              proactive_unanswered: 0,
            });
            console.log(JSON.stringify({ res }));
          });
          `,
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, TZ: 'Asia/Shanghai', DB_PATH: ':memory:' },
          encoding: 'utf8',
        },
      );
      const parsedShanghai = JSON.parse(shanghaiProbe.trim().split('\n').pop());
      void utcBackoff;

      if (Number.isNaN(nanMult) || nanMotivation === 'NaN' || parsedShanghai.res === false) {
        return {
          status: 'REFUTED',
          detail: 'NaN emotion dependency poisons computeEmotionMultiplier/computeProactiveMotivation and TZ=Asia/Shanghai breaks SQLite UTC backoff checks',
          counterexample: {
            nanMult: Number.isNaN(nanMult) ? 'NaN' : nanMult,
            nanMotivation,
            fiveMinAgoUtc,
            shanghaiBackoffOn5MinOldUtcString: parsedShanghai.res,
          },
        };
      }
      return { detail: 'Proactive motivation stays finite and backoff checks are timezone-invariant' };
    },
  );

  await runCheck(
    'INV-4.4',
    GROUP,
    'Shanghai timezone h23 formatting (00..23, never 24) and dayPeriod/window totality',
    () => {
      for (let h = 0; h < 24; h++) {
        const sqlUtc = `2026-12-08 ${String(h).padStart(2, '0')}:15:00`;
        const localTime = shanghaiMessageTime(sqlUtc);
        assert.ok(
          typeof localTime === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(localTime),
          `Must format YYYY-MM-DD HH:MM string, got ${localTime}`,
        );
        const hourNum = Number(localTime.slice(11, 13));
        assert.equal(localTime.slice(11, 13) === '24', false, `Shanghai h23 must never emit 24 (${localTime})`);
        assert.ok(hourNum >= 0 && hourNum <= 23, `Hour must lie in 0..23, got ${hourNum}`);

        const period = dayPeriod(h);
        assert.ok(typeof period === 'string' && period.length > 0, `dayPeriod(${h}) must be non-empty`);

        const inWin = inActivityWindow(localTime, {
          localTime,
          period,
          scheduled: { time: '00:00' },
        });
        assert.equal(typeof inWin, 'boolean');
      }

      const midnightShanghai = shanghaiMessageTime('2026-12-08 16:15:00');
      assert.equal(midnightShanghai, '2026-12-09 00:15');
      assert.equal(shanghaiMessageTime('2026-12-08T16:15:00Z'), '2026-12-09 00:15');

      return {
        detail: 'shanghaiMessageTime emits 00..23 (never 24) across all 24 UTC hours; dayPeriod and inActivityWindow are total',
      };
    },
  );

  await runCheck(
    'INV-4.5',
    GROUP,
    'Burst-merge (enqueueOrRunTurn) preserves all images and text across coalesced turns',
    async () => {
      const captured = [];
      let resolveRunner;
      const done = new Promise((resolve) => {
        resolveRunner = resolve;
      });
      __setTurnRunnerForTest(async (turn) => {
        captured.push(turn);
        resolveRunner();
      });
      try {
        const baseTurn = {
          fromUser: 'wx_inv_burst_user',
          botId: 'inv_bot1',
        };
        enqueueOrRunTurn({
          ...baseTurn,
          userText: '第一张图',
          text: '第一张图',
          inboundImage: { base64: 'AAA', mimeType: 'image/jpeg' },
        });
        enqueueOrRunTurn({
          ...baseTurn,
          userText: '第二张图',
          text: '第二张图',
          inboundImage: { base64: 'BBB', mimeType: 'image/png' },
        });

        await Promise.race([
          done,
          new Promise((_, reject) => setTimeout(() => reject(new Error('coalesce flush timeout')), 2000)),
        ]);

        assert.equal(captured.length, 1, `Burst turns should merge into 1 turn, got ${captured.length}`);
        const merged = captured[0];
        const allImages = merged.inboundImages || [];
        assert.equal(
          allImages.length,
          2,
          `Merged turn must preserve both images, got ${allImages.length}`,
        );
        const joined = `${merged.userText || ''} ${(merged.userParts || []).join(' ')}`;
        assert.ok(joined.includes('第一张图') && joined.includes('第二张图'), 'Merged turn must preserve both text parts');
      } finally {
        __setTurnRunnerForTest(null);
      }

      return {
        detail: 'Coalesced burst turns merge into a single runner invocation preserving both images and text',
      };
    },
  );
}
