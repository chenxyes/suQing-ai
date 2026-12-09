/**
 * Group 3: Memory admission, provenance, vector isolation & layer mapping invariants.
 * Covers src/memory_admission.mjs, src/memory_provenance.mjs, src/memory_retrieval.mjs,
 * src/memory_vectors.mjs, src/memory_v2.mjs, src/db.mjs.
 */
import assert from 'node:assert/strict';
import { ensureMemoryDb, runCheck } from './harness.mjs';

const GROUP = 'Group 3: Memory, Provenance & Vectors';

const ENDPOINT_A = 'a'.repeat(64);
const ENDPOINT_B = 'b'.repeat(64);

function makeDescriptor(overrides = {}) {
  return {
    version: 1,
    provider: 'openai',
    model: 'text-embedding-3-small',
    dimension: 4,
    endpointId: ENDPOINT_A,
    ...overrides,
  };
}

export async function runGroup3Checks() {
  await ensureMemoryDb();
  const {
    isMemoryRecallable,
    memorySourceIds,
    filterRecallableMemoryRows,
  } = await import('../../src/memory_admission.mjs');
  const {
    MEMORY_SUBJECTS,
    validateMemoryEvidence,
    isRelatedExplicitCorrection,
    readStoredMemoryEvidence,
  } = await import('../../src/memory_provenance.mjs');
  const { rankMemoryCandidates } = await import('../../src/memory_retrieval.mjs');
  const {
    hashMemoryContent,
    validEmbeddingDescriptor,
    sameEmbeddingSpace,
    validMemoryVector,
    storedMemoryVector,
    memoryCosine,
  } = await import('../../src/memory_vectors.mjs');
  const { MEMORY_LAYERS, normalizeMemoryLayer } = await import('../../src/memory_v2.mjs');
  const { memoryLayerOfType, legacyTypeForLayer } = await import('../../src/db.mjs');

  await runCheck(
    'INV-3.1',
    GROUP,
    'Direct synthetic-origin isolation and recall-state admission gating',
    () => {
      const base = {
        id: 101,
        content: '用户喜欢喝乌龙茶',
        layer: 'preference',
        memory_origin: 'conversation',
        memory_source: 'dialogue',
        memory_status: 'active',
        do_not_mention: 0,
        recall_blocked: 0,
      };
      assert.equal(isMemoryRecallable(base), true, 'Clean active conversation row must be recallable');

      const blockedVariants = [
        { name: 'synthetic origin', row: { ...base, memory_origin: 'synthetic' } },
        { name: 'synthetic source', row: { ...base, memory_source: 'synthetic' } },
        { name: 'revoked status', row: { ...base, memory_status: 'revoked' } },
        { name: 'archived status', row: { ...base, memory_status: 'archived' } },
        { name: 'do_not_mention flag', row: { ...base, do_not_mention: 1 } },
        { name: 'recall_blocked flag', row: { ...base, recall_blocked: 1 } },
      ];
      for (const variant of blockedVariants) {
        assert.equal(
          isMemoryRecallable(variant.row),
          false,
          `Variant ${variant.name} must not be directly recallable`,
        );
      }

      const filtered = filterRecallableMemoryRows([
        base,
        ...blockedVariants.map((v, i) => ({ ...v.row, id: 200 + i })),
      ]);
      assert.deepEqual(
        filtered.map((r) => r.id),
        [101],
        'Direct filtering retains only the clean admitted conversation row',
      );
      assert.deepEqual(memorySourceIds('[1, 2, 3, 2]'), [1, 2, 3]);
      assert.equal(memorySourceIds('[1, 2, "3"]'), false);
      assert.equal(memorySourceIds('not-json'), false);
      assert.equal(memorySourceIds(null), null);

      return {
        detail: 'isMemoryRecallable and filterRecallableMemoryRows reject synthetic/rejected/revoked/tombstoned rows directly',
      };
    },
  );

  await runCheck(
    'INV-3.2',
    GROUP,
    'Transitive isolation of derived memories descending from synthetic-origin parents',
    () => {
      const syntheticParent = {
        id: 1,
        content: '合成历史测试记忆',
        layer: 'user_fact',
        memory_origin: 'synthetic',
        admission_status: 'admitted',
      };
      const derivedChild = {
        id: 2,
        content: '测试派生总结：喜欢猫',
        layer: 'summary',
        memory_origin: 'conversation',
        admission_status: 'admitted',
        source_memory_ids: '[1]',
      };
      const filtered = filterRecallableMemoryRows([syntheticParent, derivedChild]);
      const ranked = rankMemoryCandidates([syntheticParent, derivedChild], '测试');
      const leakedIds = ranked.map((r) => r.id);

      assert.deepEqual(filtered, [], 'filterRecallableMemoryRows transitively blocks child of synthetic parent');
      if (leakedIds.includes(2)) {
        return {
          status: 'REFUTED',
          detail: 'filterRecallableMemoryRows blocks derived child, but rankMemoryCandidates checks only single-row isMemoryRecallable and still recalls row 2 descending from synthetic parent 1',
          counterexample: {
            input: {
              rows: [
                { id: 1, memory_origin: 'synthetic' },
                { id: 2, memory_origin: 'conversation', source_memory_ids: '[1]' },
              ],
              query: '测试',
            },
            filteredIds: filtered.map((r) => r.id),
            rankedIds: leakedIds,
          },
        };
      }
      return { detail: 'Derived descendants of synthetic rows are transitively blocked in both admission and ranking' };
    },
  );

  await runCheck(
    'INV-3.3',
    GROUP,
    'Speaker-evidence provenance validation and explicit-correction attribution',
    () => {
      assert.deepEqual([...MEMORY_SUBJECTS].sort(), ['companion', 'shared', 'user']);

      const turns = [
        { id: 10, role: 'user', content: '我其实更喜欢喝美式咖啡' },
        { id: 11, role: 'assistant', content: '好呀，我记住你喜欢喝美式咖啡' },
      ];

      const valid = validateMemoryEvidence({
        subject: 'user',
        evidence: [{ turn_id: 10, role: 'user', quote: '我其实更喜欢喝美式咖啡' }],
        turns,
      });
      assert.ok(valid, 'Grounded user quote matching turn should validate');

      const invalidSubject = validateMemoryEvidence({
        subject: 'stranger',
        evidence: [{ turn_id: 10, role: 'user', quote: '我其实更喜欢喝美式咖啡' }],
        turns,
      });
      assert.equal(invalidSubject, null, 'Unknown subject must fail validation');

      const roleMismatch = validateMemoryEvidence({
        subject: 'user',
        evidence: [{ turn_id: 11, role: 'user', quote: '好呀，我记住你喜欢喝美式咖啡' }],
        turns,
      });
      assert.equal(roleMismatch, null, 'Mismatched turn role must fail validation');

      const forgedQuote = validateMemoryEvidence({
        subject: 'user',
        evidence: [{ turn_id: 10, role: 'user', quote: '我每天都去健身房' }],
        turns,
      });
      assert.equal(forgedQuote, null, 'Quote absent from referenced turn must fail validation');

      assert.equal(readStoredMemoryEvidence({ evidence_json: 'not-json' }), null);

      const correctionDetected = isRelatedExplicitCorrection(
        { content: '我喜欢猫' },
        [{ role: 'user', quote: '更正一下，我不再喜欢猫' }],
      );
      if (!correctionDetected) {
        return {
          status: 'REFUTED',
          detail: 'validateMemoryEvidence enforces subject/turn grounding, but isRelatedExplicitCorrection misses Chinese explicit correction phrasing',
          counterexample: {
            previous: { content: '我喜欢猫' },
            evidence: [{ role: 'user', quote: '更正一下，我不再喜欢猫' }],
            expected: true,
            actual: correctionDetected,
          },
        };
      }
      return { detail: 'Provenance grounding and explicit correction detection verified' };
    },
  );

  await runCheck(
    'INV-3.4',
    GROUP,
    'Embedding vector-space isolation, descriptor validity, content hash binding, and cosine bounds',
    () => {
      const d1 = makeDescriptor();
      const d2 = makeDescriptor();
      const dDiffModel = makeDescriptor({ model: 'text-embedding-3-large' });
      const dDiffEndpoint = makeDescriptor({ endpointId: ENDPOINT_B });
      const dDiffDim = makeDescriptor({ dimension: 8 });

      assert.equal(validEmbeddingDescriptor(d1), true);
      assert.equal(validEmbeddingDescriptor({ ...d1, version: 2 }), false);
      assert.equal(validEmbeddingDescriptor({ ...d1, endpointId: 'xyz' }), false);
      assert.equal(validEmbeddingDescriptor({ ...d1, model: 'bad\nmodel' }), false);
      assert.equal(validEmbeddingDescriptor({ ...d1, dimension: 0 }), false);

      assert.equal(sameEmbeddingSpace(d1, d2), true);
      assert.equal(sameEmbeddingSpace(d1, dDiffModel), false);
      assert.equal(sameEmbeddingSpace(d1, dDiffEndpoint), false);
      assert.equal(sameEmbeddingSpace(d1, dDiffDim), false);

      const text = '喜欢周末去公园散步';
      const contentHash = hashMemoryContent(text);
      const vec = [0.5, 0.5, 0.5, 0.5];
      const validVec = {
        descriptor: d1,
        contentHash,
        vector: vec,
      };
      assert.equal(validMemoryVector(validVec, text), true);
      assert.equal(validMemoryVector(validVec, '完全不同的内容'), false);
      assert.equal(
        validMemoryVector({ ...validVec, vector: [0.5, NaN, 0.5, 0.5] }, text),
        false,
      );

      const packedBytes = Buffer.from(new Float32Array(vec).buffer);
      const parsedStored = storedMemoryVector({
        content: text,
        embedding: packedBytes,
        embedding_meta: JSON.stringify({ descriptor: d1, contentHash }),
      });
      assert.ok(parsedStored && parsedStored.vector.length === 4);

      // Cross-space vectors must never be combined during retrieval ranking
      const crossSpaceRow = {
        id: 501,
        content: text,
        layer: 'preference',
        memory_origin: 'conversation',
        memory_status: 'active',
        do_not_mention: 0,
        recall_blocked: 0,
        embedding: packedBytes,
        embedding_meta: JSON.stringify({ descriptor: d1, contentHash }),
      };
      const queryMsg = '周末去公园';
      const sameSpaceRanked = rankMemoryCandidates([crossSpaceRow], queryMsg, {
        queryEmbedding: {
          descriptor: d1,
          contentHash: hashMemoryContent(queryMsg),
          vector: vec,
        },
      });
      assert.equal(sameSpaceRanked.length, 1);
      assert.ok(
        typeof sameSpaceRanked[0].similarity === 'number' && sameSpaceRanked[0].similarity > 0.99,
        'Matching embedding space and query contentHash must yield high cosine similarity',
      );
      const crossSpaceRanked = rankMemoryCandidates([crossSpaceRow], queryMsg, {
        queryEmbedding: {
          descriptor: dDiffEndpoint,
          contentHash: hashMemoryContent(queryMsg),
          vector: vec,
        },
      });
      assert.equal(
        crossSpaceRanked[0].similarity,
        null,
        'Cross-endpoint query vector must produce null similarity',
      );
      const staleHashRanked = rankMemoryCandidates([crossSpaceRow], queryMsg, {
        queryEmbedding: {
          descriptor: d1,
          contentHash: hashMemoryContent('另一个查询'),
          vector: vec,
        },
      });
      assert.equal(
        staleHashRanked[0].similarity,
        null,
        'Mismatched query contentHash must invalidate query vector',
      );

      assert.equal(
        memoryCosine([0, 0, 0, 0], [1, 0, 0, 0]),
        null,
        'Zero-norm vector must return null instead of NaN',
      );
      assert.equal(
        memoryCosine([1, 0], [1, 0, 0, 0]),
        null,
        'Dimension mismatch must return null',
      );
      const cos = memoryCosine([1, 2, 3, 4], [4, 3, 2, 1]);
      assert.ok(typeof cos === 'number' && Number.isFinite(cos) && cos >= -1 - 1e-12 && cos <= 1 + 1e-12);

      return {
        detail: 'Embedding descriptors, cross-space isolation, content-hash binding, and bounded finite cosine verified',
      };
    },
  );

  await runCheck(
    'INV-3.5',
    GROUP,
    'Layer normalization totality and legacy-type <-> V2 layer mapping properties',
    () => {
      const layerSet = new Set(MEMORY_LAYERS);
      assert.equal(MEMORY_LAYERS.length, 7);

      for (const layer of MEMORY_LAYERS) {
        assert.equal(normalizeMemoryLayer(layer), layer);
      }
      for (const odd of [undefined, null, '', 'unknown_layer', 42, {}]) {
        const normalized = normalizeMemoryLayer(odd);
        assert.ok(layerSet.has(normalized), `normalizeMemoryLayer(${String(odd)}) must return a valid layer`);
      }

      const legacyTypes = [
        'fact',
        'preference',
        'event',
        'emotion',
        'image',
        'daily_summary',
        'weekly_summary',
        'monthly_summary',
        'arbitrary_legacy',
        null,
      ];
      for (const t of legacyTypes) {
        const mapped = memoryLayerOfType(t);
        assert.ok(layerSet.has(mapped), `memoryLayerOfType(${String(t)}) must land in MEMORY_LAYERS`);
      }

      // Check deterministic partial round-trip for core types and null for v2-only layers
      assert.equal(legacyTypeForLayer(memoryLayerOfType('fact')), 'fact');
      assert.equal(legacyTypeForLayer(memoryLayerOfType('preference')), 'preference');
      assert.equal(legacyTypeForLayer(memoryLayerOfType('event')), 'event');
      assert.equal(legacyTypeForLayer(memoryLayerOfType('emotion')), 'emotion');
      assert.equal(legacyTypeForLayer('core_persona'), null);
      assert.equal(legacyTypeForLayer('relationship_rule'), null);
      assert.equal(legacyTypeForLayer('summary'), null);

      return {
        detail: 'All legacy types and arbitrary inputs map totally into 7-element MEMORY_LAYERS; core round-trips preserve identity',
      };
    },
  );
}
