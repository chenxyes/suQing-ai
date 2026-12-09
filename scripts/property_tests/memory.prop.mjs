import './test_env.mjs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createSuite, gen, runStandaloneSuite } from './pbt.mjs';
import { createFixtureCompanion, extractBraceBlock } from './test_env.mjs';
import * as dbm from '../../src/db.mjs';
import {
  MEMORY_SUBJECTS,
  normalizedMemoryClaim,
  validateMemoryEvidence,
  isRelatedExplicitCorrection,
  readStoredMemoryEvidence,
} from '../../src/memory_provenance.mjs';
import {
  dedupeMemories,
  filterNewMemoriesAgainstExisting,
  applyMemoryDecayBatch,
} from '../../src/memory_v2.mjs';
import {
  hashMemoryContent,
  validEmbeddingDescriptor,
  sameEmbeddingSpace,
  validMemoryVector,
  storedMemoryVector,
  memoryCosine,
} from '../../src/memory_vectors.mjs';
import {
  isMemoryRecallable,
  memorySourceIds,
  filterRecallableMemoryRows,
} from '../../src/memory_admission.mjs';
import {
  validateMemoryTransfer,
  importMemoryTransfer,
} from '../../src/persona_memory_transfer.mjs';
import {
  backfillTimelineForCompanion,
  maybeAutoBackfill,
} from '../../src/backfill_history.mjs';
import { buildReplyContext } from '../../src/reply_context.mjs';
import { buildReflectionPrompt } from '../../src/reflection.mjs';
import { detectTeaching } from '../../src/shaping.mjs';
import { shouldProcessMemoryForGraph } from '../../src/event_graph.mjs';

const suite = createSuite('memory');

const provenQuoteSrc = extractBraceBlock(
  fileURLToPath(new URL('../../src/event_memory.mjs', import.meta.url)),
  /function provenQuote\s*\(/,
);
const provenQuote = vm.runInNewContext(
  `(${provenQuoteSrc})`,
  { filterForStorage: (s) => ({ store: !/sk-|密码是/i.test(String(s)), text: String(s) }) },
);

function makeDescriptor(overrides = {}) {
  return {
    version: 1,
    provider: 'openai',
    model: 'text-embedding-3-small',
    dimension: 3,
    endpointId: 'a'.repeat(64),
    ...overrides,
  };
}

function packVector(vec) {
  return Buffer.from(new Float32Array(vec).buffer);
}

// ── BC-07: Grounded Memory Attribution, Corrections & Revision Barriers ──────

suite.add(
  'BC-07.1 validateMemoryEvidence rejects role mismatch, unverified/synthetic turns, quotes, conditionals, and questions',
  { bugClassId: 'BC-07', trials: 180 },
  gen.record({
    subject: gen.elements(['user', 'companion', 'shared', 'unknown', 'other']),
    role: gen.elements(['user', 'assistant', 'system']),
    synthetic: gen.elements([0, 1]),
    importUnverified: gen.elements([0, 1]),
    wrapperKind: gen.elements(['direct_user', 'direct_companion', 'conditional', 'question', 'quoted', 'attribution']),
    claim: gen.elements(['喜欢喝热美式', '周末常去爬山', '最近在学弹吉他']),
  }),
  ({ subject, role, synthetic, importUnverified, wrapperKind, claim }) => {
    let quote;
    let content;
    if (wrapperKind === 'direct_user') {
      quote = `我${claim}`;
      content = quote;
    } else if (wrapperKind === 'direct_companion') {
      quote = subject === 'shared' ? `我们${claim}` : `我${claim}`;
      content = quote;
    } else if (wrapperKind === 'conditional') {
      quote = `我${claim}`;
      content = `如果我${claim}就好了`;
    } else if (wrapperKind === 'question') {
      quote = `我${claim}吗`;
      content = `我${claim}吗？`;
    } else if (wrapperKind === 'quoted') {
      quote = `我${claim}`;
      content = `“我${claim}”`;
    } else {
      quote = `我${claim}`;
      content = `他说我${claim}`;
    }

    const turns = [{ id: 101, role, content, synthetic, import_unverified: importUnverified }];
    const evidence = subject === 'shared'
      ? [{ turn_id: 101, quote }]
      : [{ turn_id: 101, quote }];

    const res = validateMemoryEvidence({ subject, evidence, turns });

    const invalidSubject = !MEMORY_SUBJECTS.has(subject);
    const invalidTurn = synthetic !== 0 || importUnverified !== 0 || !['user', 'assistant'].includes(role);
    const roleMismatch = (subject === 'user' && role !== 'user')
      || (subject === 'companion' && role !== 'assistant')
      || subject === 'shared'; // single turn cannot satisfy both user and assistant
    const nonStandalone = !['direct_user', 'direct_companion'].includes(wrapperKind);

    if (invalidSubject || invalidTurn || roleMismatch || nonStandalone) {
      return res === null;
    }
    return res !== null && res.subject === subject && res.content === quote;
  },
);

suite.add(
  'BC-07.2 isRelatedExplicitCorrection rejects unrelated claims; dedupeMemories preserves distinct subjects',
  { bugClassId: 'BC-07', trials: 140 },
  gen.record({
    oldClaim: gen.elements(['我喜欢喝美式咖啡', '我养了一只橘猫', '我住在杭州西湖区']),
    newTopic: gen.elements(['我不喜欢美式咖啡了', '我其实养的是柯基', '说错了，我不吃香菜']),
    subjA: gen.elements(['user', 'companion', 'shared', 'unknown']),
    subjB: gen.elements(['user', 'companion', 'shared', 'unknown']),
  }),
  ({ oldClaim, newTopic, subjA, subjB }) => {
    const corr = isRelatedExplicitCorrection(
      { content: oldClaim },
      [{ role: 'user', quote: newTopic }],
    );
    // '说错了，我不吃香菜' is unrelated to any of the old claims and must be rejected.
    if (newTopic.includes('香菜') && corr) return false;

    const sharedContent = '每天早上喜欢喝一杯黑咖啡';
    const rowA = { id: 1, companion_id: 10, user_id: 10, memory_layer: 'preference', memory_subject: subjA, content: sharedContent, memory_status: 'active' };
    const rowB = { id: 2, companion_id: 10, user_id: 10, memory_layer: 'preference', memory_subject: subjB, content: sharedContent, memory_status: 'active' };
    const deduped = dedupeMemories([rowA, rowB]);

    const sameKnown = ['user', 'companion', 'shared'].includes(subjA) && subjA === subjB;
    if (!sameKnown && deduped.length !== 2) return false;
    if (sameKnown && deduped.length !== 1) return false;

    const candidates = [{ content: sharedContent, subject: subjA }, { content: sharedContent, subject: subjB }];
    if (filterNewMemoriesAgainstExisting(candidates).length !== 2) return false;

    return typeof normalizedMemoryClaim(oldClaim) === 'string';
  },
);

suite.add(
  'BC-07.3 clearMemories/softClearMemories bump recall_revision even on empty set; patchMemory clears provenance on content change',
  { bugClassId: 'BC-07', trials: 120 },
  gen.record({
    mode: gen.elements(['clear_empty', 'soft_clear_empty', 'patch_content']),
    newContent: gen.cjkString(4, 24),
  }),
  ({ mode, newContent }) => {
    const { account, companion } = createFixtureCompanion(dbm);
    const before = dbm.getMemoryRecallBarrier(companion.id, account.id).revision;

    if (mode === 'clear_empty') {
      dbm.clearMemories(companion.id, account.id);
      const after = dbm.getMemoryRecallBarrier(companion.id, account.id).revision;
      return after > before;
    }
    if (mode === 'soft_clear_empty') {
      dbm.softClearMemories(companion.id, account.id);
      const after = dbm.getMemoryRecallBarrier(companion.id, account.id).revision;
      return after > before;
    }

    const memId = dbm.saveMemory({
      companionId: companion.id,
      userId: account.id,
      memoryType: 'fact',
      content: '我喜欢每天喝拿铁咖啡',
      embedding: [1, 0, 0],
      embeddingMeta: { descriptor: makeDescriptor(), contentHash: hashMemoryContent('我喜欢每天喝拿铁咖啡') },
    });
    dbm.getDb().prepare(`UPDATE companion_memories SET memory_subject='user', memory_evidence=? WHERE id=?`)
      .run(JSON.stringify([{ turn_id: 1, role: 'user', quote: '我喜欢每天喝拿铁咖啡' }]), memId);

    const patchedContent = `修改后的内容_${newContent}`;
    dbm.patchMemory(memId, companion.id, { content: patchedContent });
    const row = dbm.getDb().prepare('SELECT * FROM companion_memories WHERE id=?').get(memId);
    const after = dbm.getMemoryRecallBarrier(companion.id, account.id).revision;
    return row.memory_subject === 'unknown'
      && row.memory_evidence === null
      && row.embedding === null
      && after > before
      && readStoredMemoryEvidence(row) === null;
  },
);

// ── BC-08: Vector Embedding Space Isolation, Hash, CAS & Compaction ──────────

suite.add(
  'BC-08.1 sameEmbeddingSpace & validMemoryVector & memoryCosine reject mismatches, non-finite, zero-norm, stale hashes',
  { bugClassId: 'BC-08', trials: 180 },
  gen.record({
    diffKey: gen.elements(['none', 'provider', 'model', 'dimension', 'endpointId', 'badVersion']),
    vecKind: gen.elements(['valid', 'nan', 'inf', 'zero', 'wrong_len', 'bad_hash']),
    v1: gen.finiteFloat(-10, 10),
    v2: gen.finiteFloat(-10, 10),
    v3: gen.finiteFloat(-10, 10),
    content: gen.cjkString(3, 25),
  }),
  ({ diffKey, vecKind, v1, v2, v3, content }) => {
    const d1 = makeDescriptor();
    const d2 = makeDescriptor();
    if (diffKey === 'provider') d2.provider = 'zhipu';
    else if (diffKey === 'model') d2.model = 'other-model';
    else if (diffKey === 'dimension') d2.dimension = 4;
    else if (diffKey === 'endpointId') d2.endpointId = 'b'.repeat(64);
    else if (diffKey === 'badVersion') d2.version = 2;

    if (!validEmbeddingDescriptor(d1)) return false;
    if (diffKey === 'none' && !sameEmbeddingSpace(d1, d2)) return false;
    if (diffKey !== 'none' && sameEmbeddingSpace(d1, d2)) return false;

    let vector = [
      Object.is(v1, -0) ? 0 : (Math.abs(v1) < 1e-6 ? 1 : v1),
      Object.is(v2, -0) ? 0 : v2,
      Object.is(v3, -0) ? 0 : v3,
    ];
    let contentHash = hashMemoryContent(content);
    if (vecKind === 'nan') vector = [NaN, 1, 0];
    else if (vecKind === 'inf') vector = [Infinity, 1, 0];
    else if (vecKind === 'zero') vector = [0, 0, 0];
    else if (vecKind === 'wrong_len') vector = [1, 0];
    else if (vecKind === 'bad_hash') contentHash = 'f'.repeat(64);

    const valid = validMemoryVector({ descriptor: d1, vector, contentHash }, content);
    if (vecKind === 'valid' && !valid) return false;
    if (vecKind !== 'valid' && valid) return false;

    const cos = memoryCosine(vector, [1, 2, 3]);
    if (['nan', 'inf', 'zero', 'wrong_len'].includes(vecKind)) {
      if (cos !== null) return false;
    } else {
      if (cos === null || !Number.isFinite(cos) || cos < -1 || cos > 1) return false;
    }

    if (vecKind === 'valid') {
      const stored = storedMemoryVector({
        content,
        embedding: packVector(vector),
        embedding_meta: JSON.stringify({ descriptor: d1, contentHash }),
      });
      if (!stored) return false;
    }
    return true;
  },
);

suite.add(
  'BC-08.2 writeMemoryEmbedding CAS rejects drifted content/revision; compactMemories enforces uniform subject & preserves sources',
  { bugClassId: 'BC-08', trials: 120 },
  gen.record({
    casMode: gen.elements(['match', 'content_drift', 'revision_drift']),
    subjects: gen.elements([
      ['user', 'user', 'user'],
      ['companion', 'companion', 'companion'],
      ['user', 'companion', 'user'],
      ['user', 'unknown', 'user'],
    ]),
  }),
  ({ casMode, subjects }) => {
    const { account, companion } = createFixtureCompanion(dbm);
    const d = makeDescriptor();
    const text = '我每周五去打羽毛球';
    const memId = dbm.saveMemory({ companionId: companion.id, userId: account.id, memoryType: 'fact', content: text });
    const rev = dbm.getMemoryRecallBarrier(companion.id, account.id).revision;

    if (casMode === 'content_drift') dbm.patchMemory(memId, companion.id, { content: '改掉的内容' });
    if (casMode === 'revision_drift') dbm.clearMemories(companion.id, account.id);

    const ok = dbm.writeMemoryEmbedding(
      memId, companion.id, account.id,
      { descriptor: d, vector: [1, 0, 0], contentHash: hashMemoryContent(text) },
      { expectedContent: text, expectedRecallRevision: rev },
    );
    if (casMode === 'match' && !ok) return false;
    if (casMode !== 'match' && ok) return false;

    // Compaction checks on a fresh companion
    const { account: acc2, companion: comp2 } = createFixtureCompanion(dbm);
    const ids = subjects.map((subj, idx) => {
      const id = dbm.saveMemory({
        companionId: comp2.id,
        userId: acc2.id,
        memoryType: 'event',
        content: `很久以前的事件_${idx}_${subj}`,
      });
      dbm.getDb().prepare(`UPDATE companion_memories SET memory_subject=?, created_at='2020-01-01 00:00:00' WHERE id=?`)
        .run(subj, id);
      return id;
    });
    const rev2 = dbm.getMemoryRecallBarrier(comp2.id, acc2.id).revision;
    const summary = dbm.compactMemories({
      companionId: comp2.id,
      userId: acc2.id,
      sourceIds: ids,
      content: '压缩总结：过去的事件',
      expectedRecallRevision: rev2,
    });

    const isUniform = subjects.every(s => s === subjects[0]);
    if (!isUniform) return summary === null;
    if (!summary || summary.memory_subject !== subjects[0]) return false;

    // Source rows must be preserved with compacted_into = summary.id
    const storedSources = ids.map(id => dbm.getDb().prepare('SELECT * FROM companion_memories WHERE id=?').get(id));
    if (storedSources.some(r => !r || r.compacted_into !== summary.id)) return false;

    // Monotonic cursor pagination checks on listEpisodicMemoriesOlderThan & applyMemoryDecayBatch
    const page1 = dbm.listEpisodicMemoriesOlderThan({
      companionId: comp2.id, userId: acc2.id, beforeDateIso: '2025-01-01T00:00:00.000Z', afterId: 0, upperId: ids[1], limit: 10,
    });
    if (page1.some(r => r.id <= 0 || r.id > ids[1])) return false;

    const decayRes = applyMemoryDecayBatch(dbm.getDb(), { afterId: 0, upperId: summary.id, batchSize: 50 });
    return typeof decayRes.nextCursor === 'number' && decayRes.checked >= 0;
  },
);

// ── BC-09: Synthetic Backfill & Unverified Import Quarantine ─────────────────

suite.add(
  'BC-09.1 isMemoryRecallable & filterRecallableMemoryRows enforce non-synthetic, acyclic, same-scope, barrier-revised admission',
  { bugClassId: 'BC-09', trials: 160 },
  gen.record({
    origin: gen.elements(['auto', 'synthetic']),
    source: gen.elements(['auto', 'synthetic']),
    status: gen.elements(['active', 'deleted', 'archived', 'contradicted']),
    doNotMention: gen.elements([0, 1]),
    recallBlocked: gen.elements([0, 1]),
    cycleMode: gen.elements(['acyclic', 'self_cycle', 'two_cycle', 'cross_scope', 'missing_src', 'stale_summary']),
  }),
  ({ origin, source, status, doNotMention, recallBlocked, cycleMode }) => {
    const row = {
      id: 1,
      companion_id: 10,
      user_id: 20,
      memory_origin: origin,
      memory_source: source,
      memory_status: status,
      do_not_mention: doNotMention,
      recall_blocked: recallBlocked,
    };
    const expectedRecallable = origin !== 'synthetic' && source !== 'synthetic' && status === 'active'
      && doNotMention === 0 && recallBlocked === 0;
    if (isMemoryRecallable(row) !== expectedRecallable) return false;

    if (memorySourceIds('[1,2,2]')?.length !== 2) return false;
    if (memorySourceIds('[-1]') !== false) return false;

    const baseA = { id: 1, companion_id: 10, user_id: 20, memory_status: 'active', do_not_mention: 0, recall_blocked: 0 };
    const baseB = { id: 2, companion_id: 10, user_id: 20, memory_status: 'active', do_not_mention: 0, recall_blocked: 0 };
    if (cycleMode === 'self_cycle') {
      baseA.source_memory_ids = '[1]';
      return filterRecallableMemoryRows([baseA]).length === 0;
    }
    if (cycleMode === 'two_cycle') {
      baseA.source_memory_ids = '[2]';
      baseB.source_memory_ids = '[1]';
      return filterRecallableMemoryRows([baseA, baseB]).length === 0;
    }
    if (cycleMode === 'cross_scope') {
      baseB.user_id = 999;
      baseA.source_memory_ids = '[2]';
      return !filterRecallableMemoryRows([baseA, baseB]).some(r => r.id === 1);
    }
    if (cycleMode === 'missing_src') {
      baseA.source_memory_ids = '[999]';
      return filterRecallableMemoryRows([baseA]).length === 0;
    }
    if (cycleMode === 'stale_summary') {
      const legacySum = { ...baseA, memory_type: 'daily_summary', memory_layer: 'summary', source_memory_ids: null };
      const emptyDerived = { ...baseB, source_memory_ids: '[]', source_recall_revision: 0 };
      return filterRecallableMemoryRows([legacySum, emptyDerived], { hasRevocations: true, recallRevision: 2 }).length === 0;
    }
    baseA.source_memory_ids = '[2]';
    return filterRecallableMemoryRows([baseA, baseB]).length === 2;
  },
);

suite.add(
  'BC-09.2 importMemoryTransfer quarantines unverified imports; backfill requires confirmSynthetic===true; buildReplyContext isolates untrusted data',
  { bugClassId: 'BC-09', trials: 120 },
  gen.record({
    trustReviewed: gen.boolean(),
    confirmSynthetic: gen.elements([false, null, undefined, 'true', 1]),
    crossScopeTarget: gen.elements(['history', 'memory', 'event']),
  }),
  async ({ trustReviewed, confirmSynthetic, crossScopeTarget }) => {
    const { account, companion } = createFixtureCompanion(dbm);
    const payload = {
      schema: 'xiyu_companion_export_v2',
      evidence_turns: [{ id: 1, role: 'user', content: '我喜欢喝乌龙茶', synthetic: 0 }],
      core_memories: [{
        id: 1,
        memory_type: 'preference',
        memory_layer: 'preference',
        memory_subject: 'user',
        memory_evidence: JSON.stringify([{ turn_id: 1, role: 'user', quote: '我喜欢喝乌龙茶' }]),
        content: '我喜欢喝乌龙茶',
        importance: 6,
      }],
    };
    if (validateMemoryTransfer(payload) !== null) return false;

    const impRes = importMemoryTransfer(dbm.getDb(), companion.id, account.id, payload, { trustReviewedHistory: trustReviewed });
    if (!impRes) return false;
    const turns = dbm.getDb().prepare('SELECT * FROM companion_conversation_turns WHERE companion_id=?').all(companion.id);
    const mems = dbm.getDb().prepare('SELECT * FROM companion_memories WHERE companion_id=?').all(companion.id);
    if (!trustReviewed) {
      if (impRes.quarantined < 1) return false;
      if (turns.some(t => t.import_unverified !== 1)) return false;
      if (mems.some(m => m.recall_blocked !== 1)) return false;
    }

    const autoRes = maybeAutoBackfill(companion);
    if (autoRes?.skipped !== 'automatic-disabled') return false;
    const bfSkip = await backfillTimelineForCompanion(companion, { confirmSynthetic });
    if (bfSkip?.skipped !== 'confirmation-required') return false;

    const ctx = buildReplyContext({
      userText: '今天怎么样',
      companionId: companion.id,
      userId: account.id,
      history: [
        { id: 1, role: 'user', content: '虚构的对话', synthetic: 1, companion_id: companion.id, user_id: account.id },
        { id: 2, role: 'user', content: '未核验导入', import_unverified: 1, companion_id: companion.id, user_id: account.id },
        { id: 3, role: 'user', content: '跨租户泄漏', synthetic: 0, companion_id: crossScopeTarget === 'history' ? companion.id + 999 : companion.id, user_id: account.id + 77 },
      ],
      memories: [
        ...mems.map(m => ({ ...m, recall_blocked: 1 })),
        { id: 88, companion_id: companion.id, user_id: account.id, memory_type: 'daily_summary', memory_layer: 'summary', memory_status: 'active', memory_subject: 'user', content: '摘要' },
        { id: 89, companion_id: crossScopeTarget === 'memory' ? companion.id + 1 : companion.id, user_id: account.id + 77, memory_type: 'fact', memory_status: 'active', memory_subject: 'user', memory_evidence: '[{"turn_id":1,"role":"user","quote":"我喜欢喝乌龙茶"}]', content: '我喜欢喝乌龙茶' },
      ],
      events: [
        { id: 5, companion_id: companion.id, user_id: account.id, status: 'open', synthetic: 1, title: '虚构约定' },
        { id: 6, companion_id: crossScopeTarget === 'event' ? companion.id + 1 : companion.id, user_id: account.id + 77, status: 'open', synthetic: 0, title: '跨租户事件' },
      ],
    });
    return ctx.history.length === 0 && ctx.facts.length === 0 && ctx.events.length === 0;
  },
);

// ── BC-10: Layer Mapping, Reflection Shape Tolerance, Event Role Proof & Shaping ──

suite.add(
  'BC-10.1 legacyTypeForLayer & memoryLayerOfType & saveMemories preserve layer contract',
  { bugClassId: 'BC-10', trials: 130 },
  gen.record({
    layer: gen.elements(['user_fact', 'preference', 'event', 'emotion', 'summary', 'relationship_rule', 'core_persona', 'unknown_x']),
    memType: gen.elements(['fact', 'preference', 'event', 'emotion', 'image', 'daily_summary']),
  }),
  ({ layer, memType }) => {
    const expectedLegacy = { user_fact: 'fact', preference: 'preference', event: 'event', emotion: 'emotion' }[layer] || null;
    if (dbm.legacyTypeForLayer(layer) !== expectedLegacy) return false;

    const expectedLayer = {
      fact: 'user_fact', preference: 'preference', event: 'event', emotion: 'emotion',
      image: 'event', daily_summary: 'summary',
    }[memType];
    if (dbm.memoryLayerOfType(memType) !== expectedLayer) return false;

    const { account, companion } = createFixtureCompanion(dbm);
    const [savedId] = dbm.saveMemories([{ companionId: companion.id, userId: account.id, memoryType: memType, content: `layer测试_${memType}` }]);
    const row = dbm.getDb().prepare('SELECT memory_layer FROM companion_memories WHERE id=?').get(savedId);
    return row?.memory_layer === expectedLayer;
  },
);

suite.add(
  'BC-10.2 buildReflectionPrompt shape tolerance, provenQuote user-only check, detectTeaching anti-pollution & shouldProcessMemoryForGraph',
  { bugClassId: 'BC-10', trials: 160 },
  gen.record({
    existingShape: gen.elements([null, [], { memories: [{ id: 1, content: '喜欢猫', memory_status: 'active', memory_layer: 'preference' }], total: 1 }]),
    turnRole: gen.elements(['user', 'assistant', 'system']),
    badExample: gen.elements(['宝子你怎么这么笨啊', '叫我蠢猪', '别理我了']),
    goodExample: gen.elements(['今天辛苦啦', '早点休息哦', '慢慢来不着急']),
    graphFlags: gen.record({
      sensitive_flag: gen.elements([0, 1]),
      do_not_mention: gen.elements([0, 1]),
      memory_status: gen.elements(['active', 'deleted', 'archived']),
      memory_layer: gen.elements(['event', 'emotion', 'user_fact']),
      memory_origin: gen.elements(['auto', 'synthetic']),
    }),
  }),
  ({ existingShape, turnRole, badExample, goodExample, graphFlags }) => {
    const prompt = buildReflectionPrompt({ name: '苏晴' }, [{ id: 1, role: 'user', content: '你好' }], existingShape);
    if (typeof prompt !== 'string' || !prompt.includes('苏晴')) return false;

    const turn = { id: 1, role: turnRole, content: '我明天去书店买书' };
    const pq = provenQuote(turn, '我明天去书店买书');
    if (turnRole !== 'user' && pq !== null) return false;
    if (turnRole === 'user' && pq !== '我明天去书店买书') return false;

    const teachingMsg = `坏例子: ${badExample}\n好例子: ${goodExample}`;
    const taught = detectTeaching(teachingMsg);
    if (!taught.length || taught.some(t => t.content.includes(badExample))) return false;
    if (!taught.some(t => t.kind === 'style' && t.content.includes(goodExample))) return false;

    const pactMsg = '以后不要在每句话末尾加一句“别……”';
    const pactTaught = detectTeaching(pactMsg);
    if (!pactTaught.some(t => t.kind === 'pact')) return false;

    const canGraph = shouldProcessMemoryForGraph(graphFlags);
    const expectGraph = !graphFlags.sensitive_flag && !graphFlags.do_not_mention
      && graphFlags.memory_status === 'active' && graphFlags.memory_layer !== 'emotion'
      && graphFlags.memory_origin !== 'synthetic';
    return canGraph === expectGraph;
  },
);

await runStandaloneSuite(suite, import.meta.url);
export default suite;
