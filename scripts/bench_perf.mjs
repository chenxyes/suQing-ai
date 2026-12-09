#!/usr/bin/env node
/**
 * Performance benchmark suite for SuQing-AI hot paths:
 *   - src/db.mjs (SQLite prepare churn, indexes, settings, companions, messages, decay)
 *   - src/memory_vectors.mjs / memory_retrieval.mjs / memory_v2.mjs (embeddings, cosine, ranking, dedup)
 *   - src/text_similarity.mjs / inbound_dedup.mjs / intent_dedup.mjs (normalization, n-grams, LCS, dedup)
 *
 * Uses an isolated temp directory for DB_PATH/LOG_DIR and cleans up on exit.
 * Usage:
 *   node scripts/bench_perf.mjs [--json] [--scale=1]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const args = new Set(process.argv.slice(2));
const jsonMode = args.has('--json');
const scaleArg = process.argv.find(a => a.startsWith('--scale='));
const SCALE = Math.max(0.25, Number(scaleArg?.split('=')[1]) || 1);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suqing-perf-bench-'));
process.env.DB_PATH = path.join(tmpDir, 'bench.db');
process.env.LOG_DIR = path.join(tmpDir, 'logs');

const dbMod = await import('../src/db.mjs');
const memVec = await import('../src/memory_vectors.mjs');
const memRet = await import('../src/memory_retrieval.mjs');
const memV2 = await import('../src/memory_v2.mjs');
const textSim = await import('../src/text_similarity.mjs');
const inboundDedup = await import('../src/inbound_dedup.mjs');
const intentDedup = await import('../src/intent_dedup.mjs');

function statsFromSamples(samplesMs, opsPerIter = 1) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const n = sorted.length;
  const sum = sorted.reduce((s, x) => s + x, 0);
  const medianMs = n % 2 ? sorted[(n - 1) >> 1] : (sorted[(n >> 1) - 1] + sorted[n >> 1]) / 2;
  const p95Idx = Math.min(n - 1, Math.max(0, Math.ceil(n * 0.95) - 1));
  const p95Ms = sorted[p95Idx];
  const meanMs = sum / n;
  const opsPerSec = sum > 0 ? (n * opsPerIter * 1000) / sum : Infinity;
  return {
    iters: n,
    opsPerIter,
    totalMs: Number(sum.toFixed(3)),
    medianMs: Number(medianMs.toFixed(4)),
    p95Ms: Number(p95Ms.toFixed(4)),
    meanMs: Number(meanMs.toFixed(4)),
    opsPerSec: Math.round(opsPerSec),
  };
}

function bench(name, { warmup = 2, iters = 20, opsPerIter = 1 }, fn) {
  for (let i = 0; i < warmup; i++) fn(i);
  const samples = new Array(iters);
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    fn(i);
    samples[i] = performance.now() - t0;
  }
  return { name, ...statsFromSamples(samples, opsPerIter) };
}

function makeVec(dim, seed) {
  const v = new Array(dim);
  let x = (seed + 1) >>> 0;
  for (let i = 0; i < dim; i++) {
    x = (1664525 * x + 1013904223) >>> 0;
    v[i] = ((x & 0xffff) / 32768) - 1;
  }
  return v;
}

function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

const results = [];
const db = dbMod.getDb();

try {
  // ─── Seed realistic DB state ───────────────────────────────────────────────
  const NOW_MS = Date.UTC(2026, 11, 9, 2, 0, 0);
  const DESCRIPTOR = {
    version: 1,
    provider: 'openai_compatible',
    model: 'text-embedding-3-small',
    dimension: 768,
    endpointId: 'a'.repeat(64),
  };

  db.exec('PRAGMA foreign_keys = OFF;');
  const userRow = dbMod.upsertUser('wx_bench_user_1', 'BenchUser');
  const companion = dbMod.createCompanion('wx_bench_user_1', 'bot_bench_1', {
    name: '苏晴',
    age: 21,
    hobbies: ['摄影', '手冲咖啡', '骑行', '看科幻电影', '养多肉'],
    dislikes: ['熬夜加班', '香菜'],
    personality_tags: ['温柔', '细腻', '爱吐槽', '有点粘人'],
    speech_styles: ['自然口语', '偶尔撒娇'],
    memory_priorities: ['我的喜好', '重要约定', '情绪变化'],
    forbidden_topics: ['前任'],
    chat_modes: ['日常聊天', '睡前陪聊'],
  });
  const CID = companion.id;
  const UID = userRow.id;

  // Seed app_settings (25 keys)
  for (let i = 0; i < 25; i++) {
    dbMod.setAppSetting(`BENCH_KEY_${i}`, `value_${i}_payload`);
  }

  // Ensure lazy migrations (wx_create_time) are initialized before bulk seed
  dbMod.saveMessage({
    msgId: 'seed_init',
    fromUser: 'wx_bench_user_1',
    toUser: 'bot_bench_1',
    msgType: 'text',
    content: 'init',
    direction: 'in',
    wxCreateTime: '1790000000',
  });

  // Seed wechat_messages (5000 rows across conversations, so table scans hurt!)
  const msgCount = Math.round(5000 * SCALE);
  const insertMsg = db.prepare(`
    INSERT INTO wechat_messages (msg_id, from_user, to_user, msg_type, content, direction, wx_create_time, created_at)
    VALUES (?, ?, ?, 'text', ?, ?, ?, ?)
  `);
  db.transaction(() => {
    for (let i = 0; i < msgCount; i++) {
      const other = i % 5 === 0 ? 'wx_bench_user_1' : `wx_noise_${i % 20}`;
      const isIn = i % 2 === 0;
      const from = isIn ? other : 'bot_bench_1';
      const to = isIn ? 'bot_bench_1' : other;
      const ts = new Date(NOW_MS - (msgCount - i) * 60_000).toISOString().slice(0, 19).replace('T', ' ');
      insertMsg.run(
        `msg_${i}`,
        from,
        to,
        `今天天气真不错呀，待会儿一起去买咖啡吗第${i}条消息`,
        isIn ? 'in' : 'out',
        String(Math.floor((NOW_MS - (msgCount - i) * 60_000) / 1000)),
        ts,
      );
    }
  })();

  // Seed companion_conversation_turns (600 turns)
  const turnCount = Math.round(600 * SCALE);
  const insertTurn = db.prepare(`
    INSERT INTO companion_conversation_turns (companion_id, role, content, topic, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    for (let i = 0; i < turnCount; i++) {
      const ts = new Date(NOW_MS - (turnCount - i) * 120_000).toISOString().slice(0, 19).replace('T', ' ');
      insertTurn.run(
        CID,
        i % 2 === 0 ? 'user' : 'assistant',
        i % 2 === 0 ? '周末想一起去西湖骑车吗' : '好呀，记得带防晒和温水哦',
        i % 5 === 0 ? '主动消息' : null,
        ts,
      );
    }
  })();

  // Seed safety events, emotion state, photo log, proactive material log
  dbMod.upsertEmotionState(CID, { affection: 62, trust: 70, mood: 'happy', energy: 80 });
  for (let i = 0; i < 30; i++) {
    dbMod.recordSafetyEvent({ companionId: CID, userId: UID, level: 'medium', signals: ['stress'], sourceText: '有点累' });
  }
  for (let i = 0; i < 200; i++) {
    dbMod.insertPhotoLog(CID, { file: `p_${i}.jpg`, shotMode: 'SELFIE', aspect: '3:4', width: 900, height: 1200, category: `cat_${i % 4}` });
  }
  for (let i = 0; i < 150; i++) {
    dbMod.insertProactiveMaterialLog(CID, { materialIds: [`mem:${i}`, `work:${i % 10}`], kind: 'checkin', scene: '午后' });
  }

  // Seed 500 memories with 768-dim Float32 embeddings
  const memCount = Math.round(500 * SCALE);
  const topics = [
    '周末喜欢去西湖边骑自行车吹风',
    '早上习惯喝一杯冰美式咖啡不加糖',
    '最近在看科幻电影和宇宙探索纪录片',
    '家里养了一只叫小汤圆的橘猫很粘人',
    '下雨天喜欢在窗边看书听轻音乐',
    '晚上十一点半前准备睡觉不熬夜',
    '最喜欢的食物是番茄牛腩面和草莓',
    '工作项目周五前需要做一次方案评审',
  ];
  const insertMem = db.prepare(`
    INSERT INTO companion_memories
      (companion_id, user_id, memory_type, memory_layer, memory_subject, memory_weight, content, importance, pinned, locked, embedding, embedding_meta, decay_score, created_at)
    VALUES (?, ?, 'fact', 'user_fact', 'user', ?, ?, ?, ?, 0, ?, ?, 1.0, ?)
  `);
  const memVectors = [];
  const rawMemoryRows = [];
  db.transaction(() => {
    for (let i = 0; i < memCount; i++) {
      const content = `${topics[i % topics.length]}，细节编号${i}，上次聊到很开心`;
      const vec = makeVec(768, i);
      const buf = Buffer.from(new Float32Array(vec).buffer);
      const meta = JSON.stringify({ descriptor: DESCRIPTOR, contentHash: sha256(content) });
      const created = new Date(NOW_MS - (i + 1) * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
      const info = insertMem.run(CID, UID, (i % 5) + 1, content, (i % 10) + 1, i < 5 ? 1 : 0, buf, meta, created);
      memVectors.push(vec);
      rawMemoryRows.push({
        id: Number(info.lastInsertRowid),
        companion_id: CID,
        user_id: UID,
        memory_type: 'fact',
        memory_layer: 'user_fact',
        memory_subject: 'user',
        memory_weight: (i % 5) + 1,
        content,
        importance: (i % 10) + 1,
        pinned: i < 5 ? 1 : 0,
        locked: 0,
        do_not_mention: 0,
        recall_blocked: 0,
        memory_status: 'active',
        embedding: buf,
        embedding_meta: meta,
        created_at: created,
        last_used_at: null,
        decay_score: 1.0,
      });
    }
  })();

  const queryText = '周末去西湖骑自行车还是喝咖啡';
  const queryEmbedding = {
    vector: makeVec(768, 0),
    descriptor: DESCRIPTOR,
    contentHash: sha256(queryText),
  };

  // ─── 1. src/db.mjs Benchmarks ──────────────────────────────────────────────
  results.push(bench('db.appSettingsRead (500 gets)', { warmup: 2, iters: 15, opsPerIter: 500 }, () => {
    for (let i = 0; i < 500; i++) {
      dbMod.getAppSetting(`BENCH_KEY_${i % 25}`);
    }
  }));

  results.push(bench('db.companionRead (200 gets)', { warmup: 2, iters: 15, opsPerIter: 200 }, () => {
    for (let i = 0; i < 200; i++) {
      dbMod.getCompanionById(CID);
      dbMod.getCompanion('wx_bench_user_1', 'bot_bench_1');
    }
  }));

  let msgSeq = 0;
  results.push(bench('db.wechatMessageHotPath (50 rounds)', { warmup: 2, iters: 12, opsPerIter: 50 }, () => {
    for (let i = 0; i < 50; i++) {
      const id = `bench_live_${msgSeq++}`;
      dbMod.saveMessage({
        msgId: id,
        fromUser: 'wx_bench_user_1',
        toUser: 'bot_bench_1',
        msgType: 'text',
        content: '周末骑自行车吗',
        direction: 'in',
        wxCreateTime: String(1790000000 + msgSeq),
      });
      dbMod.findRecentInboundCandidate('wx_bench_user_1', 'bot_bench_1', '周末骑自行车吗');
      dbMod.getRecentHistory('wx_bench_user_1', 'bot_bench_1', 20);
      dbMod.countInboundMessagesBetween('wx_bench_user_1', 'bot_bench_1', '2026-01-01 00:00:00', '2027-01-01 00:00:00');
    }
  }));

  results.push(bench('db.contextSafetyEmotion (200 calls)', { warmup: 2, iters: 15, opsPerIter: 200 }, () => {
    for (let i = 0; i < 200; i++) {
      dbMod.getConversationContext(CID, 15);
      dbMod.getRecentSafetyRisk(CID);
      dbMod.getEmotionState(CID);
    }
  }));

  results.push(bench('db.photoAndMaterialLog (100 ops)', { warmup: 2, iters: 15, opsPerIter: 100 }, () => {
    for (let i = 0; i < 100; i++) {
      dbMod.getCategorySendCounts(CID);
      dbMod.getRecentlyUsedMaterialIds(CID);
      dbMod.countRecentMaterialUse(CID, 'work:1');
    }
  }));

  const origLog = console.log;
  console.log = () => {};
  try {
    results.push(bench('db.applyMemoryDecayBatch (500 rows)', { warmup: 1, iters: 10, opsPerIter: memCount }, () => {
      // Reset decay_score=1.0 via raw update so each run exercises actual batch writes
      let afterId = 0;
      const futureNow = new Date(NOW_MS + 10 * 86400_000);
      while (true) {
        const res = memV2.applyMemoryDecayBatch(db, { batchSize: 200, afterId, now: futureNow });
        if (res.done) break;
        afterId = res.nextCursor;
      }
      db.prepare('UPDATE companion_memories SET decay_score = 1.0 WHERE companion_id = ?').run(CID);
    }));
  } finally {
    console.log = origLog;
  }

  // ─── 2. Memory Vector & Retrieval Benchmarks ───────────────────────────────
  results.push(bench('mem.storedMemoryVector (500x768d)', { warmup: 2, iters: 12, opsPerIter: memCount }, () => {
    for (let i = 0; i < rawMemoryRows.length; i++) {
      memVec.storedMemoryVector(rawMemoryRows[i]);
    }
  }));

  results.push(bench('mem.memoryCosine (10000x768d)', { warmup: 2, iters: 15, opsPerIter: 10000 }, () => {
    const q = queryEmbedding.vector;
    const len = memVectors.length;
    for (let i = 0; i < 10000; i++) {
      memVec.memoryCosine(memVectors[i % len], q);
    }
  }));

  results.push(bench('mem.rankMemoryCandidates (500 rows)', { warmup: 2, iters: 12, opsPerIter: 1 }, () => {
    memRet.rankMemoryCandidates(rawMemoryRows, queryText, { queryEmbedding, limit: 7, now: new Date(NOW_MS) });
  }));

  results.push(bench('mem.recallMemoriesHybridDb (500 rows)', { warmup: 2, iters: 10, opsPerIter: 1 }, () => {
    dbMod.recallMemoriesHybrid(CID, UID, queryText, { queryEmbedding, limit: 7, now: new Date(NOW_MS) });
  }));

  results.push(bench('mem.recallMemoriesSemanticDb (500 rows)', { warmup: 2, iters: 10, opsPerIter: 1 }, () => {
    dbMod.recallMemoriesSemantic(CID, UID, queryEmbedding, 7);
  }));

  results.push(bench('mem.rankMemoriesForRecall (500 rows)', { warmup: 2, iters: 15, opsPerIter: 1 }, () => {
    memV2.rankMemoriesForRecall(rawMemoryRows, queryText);
  }));

  const dupRows = rawMemoryRows.concat(rawMemoryRows.slice(0, 100));
  results.push(bench('mem.dedupeMemories (600 rows)', { warmup: 2, iters: 15, opsPerIter: 1 }, () => {
    memV2.dedupeMemories(dupRows);
  }));

  // ─── 3. Text Similarity & Dedup Benchmarks ─────────────────────────────────
  const sampleReply = '早上好呀[图片] || 刚醒没多久还在赖床🌞，待会一起去喝咖啡嘛？';
  const recentTexts = Array.from({ length: 50 }, (_, i) =>
    `昨天晚上和朋友去逛了江边吹风聊天第${i}条，回来路上买了热牛奶喝完早点休息啦`
  );
  const segs10 = [
    '早上好呀～刚醒没多久还在赖床',
    '早呀～我刚醒没多久还在床上躺着',
    '昨晚睡得怎么样呀，有没有做奇怪的梦',
    '今天天气好像有点凉，出门记得多穿一件外套哦',
    '我打算一会儿自己做杯热拿铁再整理书桌',
    '待会你要不要一起出去走走买点水果',
    '昨晚睡得还好吗，有没有做梦呢',
    '下午有空的话我可以拍张窗外的云给你看',
    '晚上想吃番茄牛腩面还是热腾腾的砂锅呀',
    '好啦不催你，你先忙完手头的事情再回我',
  ];

  results.push(bench('text.normalizeForSim (5000 calls)', { warmup: 2, iters: 15, opsPerIter: 5000 }, () => {
    for (let i = 0; i < 5000; i++) {
      textSim.normalizeForSim(sampleReply);
    }
  }));

  results.push(bench('text.findCollision (50 texts x 100)', { warmup: 2, iters: 15, opsPerIter: 100 }, () => {
    for (let i = 0; i < 100; i++) {
      textSim.findCollision(sampleReply, recentTexts, 0.55);
    }
  }));

  results.push(bench('text.isSemanticallySimilar (1000 pairs)', { warmup: 2, iters: 15, opsPerIter: 1000 }, () => {
    for (let i = 0; i < 1000; i++) {
      textSim.isSemanticallySimilar(segs10[i % 10], segs10[(i + 1) % 10]);
    }
  }));

  results.push(bench('text.dedupSegments (10 segs x 100)', { warmup: 2, iters: 15, opsPerIter: 100 }, () => {
    for (let i = 0; i < 100; i++) {
      textSim.dedupSegments(segs10);
    }
  }));

  const history20 = Array.from({ length: 20 }, (_, i) => ({
    direction: i >= 17 ? 'in' : (i % 2 === 0 ? 'in' : 'out'),
    content: i === 17 ? '第一句' : i === 18 ? '第二句' : i === 19 ? '第三句' : `历史消息${i}`,
    created_at: '2026-12-09 01:59:00',
  }));
  const parts3 = ['第一句', '第二句', '第三句'];
  const candProto = { wx_create_time: '1796781540', created_at: '2026-12-09 01:59:00' };
  const incProto = { wxCreateTime: '1796781540' };

  results.push(bench('dedup.inboundDedup (5000 ops)', { warmup: 2, iters: 15, opsPerIter: 5000 }, () => {
    for (let i = 0; i < 5000; i++) {
      inboundDedup.stripCurrentTurnFromHistory(history20, parts3, { nowMs: NOW_MS });
      inboundDedup.isProtocolDuplicate(candProto, incProto, { nowMs: NOW_MS });
    }
  }));

  const turns40 = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 === 0 ? 'assistant' : 'user',
    content: i % 2 === 0
      ? (i % 4 === 0 ? '记得带伞别淋雨，注意安全呀' : '今天吃晚饭了吗，别饿着自己')
      : (i >= 37 ? '好呀' : '嗯嗯在忙项目方案'),
    created_at: '2026-12-09 01:30:00',
  }));

  results.push(bench('dedup.intentDedup (500 pipelines)', { warmup: 2, iters: 15, opsPerIter: 500 }, () => {
    for (let i = 0; i < 500; i++) {
      const events = intentDedup.recentIntentEvents(turns40, NOW_MS, 24);
      const streak = intentDedup.trailingAckStreak(turns40);
      const intent = intentDedup.classifyIntent('记得早点休息别熬夜哦');
      const topic = intentDedup.topicKey('明天加班做方案记得带伞');
      intentDedup.isIntentCooled({ intent, topic, events, nowMs: NOW_MS, ackStreak: streak });
      intentDedup.buildIntentDedupHint(events, NOW_MS);
    }
  }));

  if (jsonMode) {
    console.log(JSON.stringify({ node: process.version, scale: SCALE, results }, null, 2));
  } else {
    console.log(`SuQing-AI Perf Benchmark (Node ${process.version}, scale=${SCALE})`);
    console.log('-'.repeat(92));
    console.log(
      'Benchmark'.padEnd(40),
      'Median(ms)'.padStart(12),
      'P95(ms)'.padStart(12),
      'Mean(ms)'.padStart(12),
      'Ops/sec'.padStart(12),
    );
    console.log('-'.repeat(92));
    for (const r of results) {
      console.log(
        r.name.padEnd(40),
        r.medianMs.toFixed(4).padStart(12),
        r.p95Ms.toFixed(4).padStart(12),
        r.meanMs.toFixed(4).padStart(12),
        String(r.opsPerSec).padStart(12),
      );
    }
  }
} finally {
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
