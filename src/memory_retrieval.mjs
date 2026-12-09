import { isMemoryRecallable, memorySourceIds } from './memory_admission.mjs';
import { readStoredMemoryEvidence } from './memory_provenance.mjs';
import {
  prepareQueryVector,
  storedMemoryVectorFast,
  sameSpaceFast,
  cosinePrepared,
} from './memory_vectors.mjs';

const RE_TZ_SUFFIX = /(?:Z|[+-]\d\d:?\d\d)$/i;
const RE_SUMMARY_TYPE = /_summary$/;
const RE_ASCII_WORDS = /[a-z0-9]{2,}/g;
const RE_CN_PHRASES = /什么|怎么|可以|一起|一下|请问|是不是|能不能/g;
const RE_CN_STOP = /[我你他她的了在是有个吗呢呀吧]/g;
const RE_HAN_RUNS = /[\p{Script=Han}]+/gu;

const MAX_UTC_CACHE = 4096;
const UTC_MS_CACHE = new Map();

const MAX_TOKEN_CACHE = 4096;
const TOKEN_CACHE = new Map();

function utcMillis(value, fallback) {
  if (!value) return fallback;
  const key = String(value);
  let parsed = UTC_MS_CACHE.get(key);
  if (parsed === undefined) {
    const text = key.includes(' ') ? key.replace(' ', 'T') : key;
    parsed = Date.parse(RE_TZ_SUFFIX.test(text) ? text : `${text}Z`);
    if (UTC_MS_CACHE.size >= MAX_UTC_CACHE) {
      UTC_MS_CACHE.delete(UTC_MS_CACHE.keys().next().value);
    }
    UTC_MS_CACHE.set(key, parsed);
  }
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function memoryDecayScore(row, now = new Date()) {
  if (!isMemoryRecallable(row)) return 0;
  if (row.pinned || row.locked) return 1;
  const time = Number(now);
  const created = utcMillis(row.created_at, time);
  const reference = Math.max(created, utcMillis(row.last_used_at, created));
  const days = Math.max(0, (time - reference) / 86400000);
  const weight = Number(row.memory_weight ?? 3);
  const halfLife = weight >= 4 ? 90 : weight <= 1 ? 14 : 45;
  return Math.exp(-days * Math.LN2 / halfLife);
}

function tokens(text) {
  const raw = String(text || '');
  if (raw.length <= 2048) {
    const cached = TOKEN_CACHE.get(raw);
    if (cached !== undefined) return cached;
  }
  const clean = raw.normalize('NFKC').toLowerCase();
  const words = new Set(clean.match(RE_ASCII_WORDS) || []);
  const chinese = clean.replace(RE_CN_PHRASES, '').replace(RE_CN_STOP, '');
  const hanRuns = chinese.match(RE_HAN_RUNS);
  if (hanRuns) {
    for (let r = 0; r < hanRuns.length; r++) {
      const chunk = hanRuns[r];
      for (let i = 0; i + 1 < chunk.length; i++) words.add(chunk.slice(i, i + 2));
    }
  }
  if (raw.length <= 2048) {
    if (TOKEN_CACHE.size >= MAX_TOKEN_CACHE) {
      TOKEN_CACHE.delete(TOKEN_CACHE.keys().next().value);
    }
    TOKEN_CACHE.set(raw, words);
  }
  return words;
}

function compareCandidate(a, b) {
  return (b.relevant - a.relevant) || (b.score - a.score) || (b.id - a.id);
}

// Keep top-K sorted descending (worst element at index arr.length - 1).
function pushTopK(arr, cap, item) {
  if (cap <= 0) return;
  const len = arr.length;
  if (len === cap) {
    const worst = arr[len - 1];
    if (compareCandidate(item, worst) >= 0) return;
  }
  let pos = len < cap ? len : len - 1;
  while (pos > 0 && compareCandidate(item, arr[pos - 1]) < 0) {
    arr[pos] = arr[pos - 1];
    pos--;
  }
  arr[pos] = item;
}

export function rankMemoryCandidates(rows, message, { queryEmbedding = null, limit = 7, now = new Date(), maxPinned = 2, evidenceOnly = false } = {}) {
  const count = Math.max(0, Math.min(200, Number(limit) || 0));
  if (count === 0 || !rows || rows.length === 0) return [];

  let eligible = null;
  let ids = null;
  if (evidenceOnly) {
    eligible = rows.filter(isMemoryRecallable);
  } else {
    // Only allocate the full Set of eligible IDs if at least one recallable row has compacted_into.
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r && r.compacted_into && isMemoryRecallable(r)) {
        ids = new Set();
        for (let j = 0; j < rows.length; j++) {
          if (isMemoryRecallable(rows[j])) ids.add(rows[j].id);
        }
        break;
      }
    }
  }

  const queryTokens = tokens(message);
  const queryTokenArr = queryTokens.size ? Array.from(queryTokens) : null;
  const qLen = queryTokenArr ? queryTokenArr.length : 0;
  const queryVec = prepareQueryVector(queryEmbedding, message);
  const time = Number(now);

  const topRel = [];
  const pinCap = Math.min(count, Math.max(0, maxPinned));
  const topPinnedFallback = [];
  const topUnpinnedFallback = [];

  const sourceRows = eligible || rows;
  for (let i = 0; i < sourceRows.length; i++) {
    const row = sourceRows[i];
    if (!eligible && !isMemoryRecallable(row)) continue;
    if (evidenceOnly) {
      if (row.memory_layer === 'summary' || RE_SUMMARY_TYPE.test(row.memory_type) || !readStoredMemoryEvidence(row)) continue;
    } else if (ids && row.compacted_into && ids.has(row.compacted_into)) {
      continue;
    }

    let lexical = 0;
    if (qLen > 0) {
      const own = tokens(row.content);
      let matched = 0;
      for (let t = 0; t < qLen; t++) {
        if (own.has(queryTokenArr[t])) matched++;
      }
      lexical = matched / qLen;
    }

    let similarity = null;
    if (queryVec) {
      const stored = storedMemoryVectorFast(row);
      if (stored && sameSpaceFast(stored.descriptor, queryVec.descriptor)) {
        similarity = cosinePrepared(stored, queryVec);
      }
    }

    const relevant = lexical > 0 || (similarity != null && similarity >= 0.25);

    // Fast skip: if topRel is already full, non-relevant rows can never win.
    if (!relevant && topRel.length >= count) continue;

    let decay;
    if (row.pinned || row.locked) {
      decay = 1;
    } else {
      const created = utcMillis(row.created_at, time);
      const reference = Math.max(created, utcMillis(row.last_used_at, created));
      const days = Math.max(0, (time - reference) / 86400000);
      const weight = Number(row.memory_weight ?? 3);
      const halfLife = weight >= 4 ? 90 : weight <= 1 ? 14 : 45;
      decay = Math.exp(-days * Math.LN2 / halfLife);
    }

    const imp = row.importance ?? 5;
    const wt = row.memory_weight ?? 3;
    const clampedImp = imp < 0 ? 0 : (imp > 10 ? 10 : imp);
    const clampedWt = wt < 0 ? 0 : (wt > 5 ? 5 : wt);
    const score = lexical * 1.5
      + (similarity > 0 ? similarity : 0) * 0.85
      + decay * 0.08
      + clampedImp * 0.004
      + clampedWt * 0.006
      + (row.pinned ? 0.015 : 0)
      + (row.locked ? 0.01 : 0);

    const item = { row, id: row.id, similarity, lexical, score, relevant: relevant ? 1 : 0 };
    if (relevant) {
      pushTopK(topRel, count, item);
    } else if (row.pinned) {
      pushTopK(topPinnedFallback, pinCap, item);
    } else {
      pushTopK(topUnpinnedFallback, count, item);
    }
  }

  const result = [];
  for (let i = 0; i < topRel.length && result.length < count; i++) {
    const it = topRel[i];
    result.push({ ...it.row, similarity: it.similarity, lexical_score: it.lexical, _recall_score: it.score, _relevant: true });
  }

  if (result.length < count && (topPinnedFallback.length || topUnpinnedFallback.length)) {
    const fallback = topPinnedFallback.concat(topUnpinnedFallback).sort(compareCandidate);
    for (let i = 0; i < fallback.length && result.length < count; i++) {
      const it = fallback[i];
      result.push({ ...it.row, similarity: it.similarity, lexical_score: it.lexical, _recall_score: it.score, _relevant: false });
    }
  }

  if (evidenceOnly) {
    const byId = new Map(eligible.map(row => [row.id, row]));
    for (const row of result) {
      // Limit selects what to say. Dependencies outside the limit can still prove eligibility.
      // Carry only admission fields from the scope-checked source graph, never their text.
      const visited = new Set();
      const pending = [...(memorySourceIds(row.source_memory_ids) || [])];
      row.recallSources = [];
      while (pending.length) {
        const key = pending.pop();
        if (visited.has(key)) continue;
        visited.add(key);
        const source = byId.get(key);
        if (!source) continue;
        const {
          id, companion_id, user_id, source_memory_ids, memory_status, recall_blocked,
          do_not_mention, memory_origin, memory_source,
        } = source;
        row.recallSources.push({
          id, companion_id, user_id, source_memory_ids, memory_status,
          recall_blocked, do_not_mention, memory_origin, memory_source,
        });
        pending.push(...(memorySourceIds(source_memory_ids) || []));
      }
    }
  }
  return result;
}
