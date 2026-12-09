/**
 * text_similarity.mjs — 文本相似度工具（v1.5.2）
 *
 * 用于检测主动消息 / 回复多段之间的重复：
 *   - normalizeForSim: 标准化（去 || / 去 emoji / 去空格 / 转小写）
 *   - ngramSet:       生成 N-gram set
 *   - jaccard:        两个 set 的 Jaccard 相似度
 *   - findCollision:  与一组历史文本比，返回相似度最高一条
 *   - dedupSegments:  对一组段过滤掉与前面段相似度 ≥ threshold 的
 *
 * 拆出来是为了避免 bot.mjs ↔ proactive.mjs 互相 import，复用同一套阈值。
 *
 * Copyright (c) 2026 溪语 AI Contributors. MIT License.
 */

const RE_PIPE = /\|\||｜｜/g;
const RE_BRACKET = /\[[^\]]*\]/g;
const RE_EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu;
const RE_SPACE = /\s+/g;

const MAX_NORM_CACHE = 4096;
const NORM_CACHE = new Map();

const MAX_GRAM_CACHE = 4096;
const BIGRAM_CACHE = new Map();
const TRIGRAM_CACHE = new Map();

let lcsScratch = new Uint16Array(256);
let bigramScratch = new Int32Array(256);
let trigramScratch = new Float64Array(256);

function hasPotentialEmoji(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 0xd800 && c <= 0xdbff) || (c >= 0x2600 && c <= 0x27bf)) return true;
  }
  return false;
}

export function normalizeForSim(s) {
  const raw = String(s);
  if (raw.length <= 1024) {
    const cached = NORM_CACHE.get(raw);
    if (cached !== undefined) return cached;
  }
  let out = raw;
  if (out.includes('|') || out.includes('｜')) out = out.replace(RE_PIPE, ' ');
  if (out.includes('[')) out = out.replace(RE_BRACKET, '');
  if (hasPotentialEmoji(out)) out = out.replace(RE_EMOJI, '');
  out = out.replace(RE_SPACE, '').toLowerCase();
  if (raw.length <= 1024) {
    if (NORM_CACHE.size >= MAX_NORM_CACHE) {
      NORM_CACHE.delete(NORM_CACHE.keys().next().value);
    }
    NORM_CACHE.set(raw, out);
  }
  return out;
}

export function ngramSet(s, n = 3) {
  const set = new Set();
  if (!s || s.length < n) return set;
  for (let i = 0; i <= s.length - n; i++) set.add(s.slice(i, i + n));
  return set;
}

export function jaccard(a, b) {
  if (!a?.size || !b?.size) return 0;
  let small = a, large = b;
  if (a.size > b.size) { small = b; large = a; }
  let inter = 0;
  for (const x of small) if (large.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

// Sorted, deduplicated exact integer representation of character n-grams:
// - n=2 fits losslessly in 32-bit Int32Array
// - n=3 fits losslessly in 48-bit safe integer Float64Array
function getSortedNgrams(s, n) {
  const len = s ? s.length : 0;
  if (len < n) return null;
  const cache = n === 2 ? BIGRAM_CACHE : TRIGRAM_CACHE;
  if (len <= 1024) {
    const cached = cache.get(s);
    if (cached !== undefined) return cached;
  }
  const count = len - n + 1;
  let result;
  if (n === 2) {
    if (count > bigramScratch.length) bigramScratch = new Int32Array(Math.max(count, bigramScratch.length * 2));
    const buf = bigramScratch;
    for (let i = 0; i < count; i++) {
      buf[i] = (s.charCodeAt(i) << 16) | s.charCodeAt(i + 1);
    }
    const sub = buf.subarray(0, count);
    sub.sort();
    let unique = 1;
    for (let i = 1; i < count; i++) {
      if (sub[i] !== sub[unique - 1]) sub[unique++] = sub[i];
    }
    result = new Int32Array(sub.subarray(0, unique));
  } else {
    if (count > trigramScratch.length) trigramScratch = new Float64Array(Math.max(count, trigramScratch.length * 2));
    const buf = trigramScratch;
    for (let i = 0; i < count; i++) {
      buf[i] = s.charCodeAt(i) * 4294967296 + (((s.charCodeAt(i + 1) << 16) | s.charCodeAt(i + 2)) >>> 0);
    }
    const sub = buf.subarray(0, count);
    sub.sort();
    let unique = 1;
    for (let i = 1; i < count; i++) {
      if (sub[i] !== sub[unique - 1]) sub[unique++] = sub[i];
    }
    result = new Float64Array(sub.subarray(0, unique));
  }
  if (len <= 1024) {
    if (cache.size >= MAX_GRAM_CACHE) {
      cache.delete(cache.keys().next().value);
    }
    cache.set(s, result);
  }
  return result;
}

function sortedInterCount(a, b, minNeeded = 0) {
  const la = a.length, lb = b.length;
  if (!la || !lb) return 0;
  if (minNeeded > 0 && (la < minNeeded || lb < minNeeded)) return -1;
  let i = 0, j = 0, inter = 0;
  while (i < la && j < lb) {
    const va = a[i], vb = b[j];
    if (va === vb) {
      inter++;
      i++;
      j++;
    } else if (va < vb) {
      i++;
      if (minNeeded > 0 && inter + Math.min(la - i, lb - j) < minNeeded) return -1;
    } else {
      j++;
      if (minNeeded > 0 && inter + Math.min(la - i, lb - j) < minNeeded) return -1;
    }
  }
  return inter;
}

/**
 * 找一条 reply 在 recentTexts 里相似度最高的撞车（≥ threshold）
 * @returns {{ text: string, sim: number } | null}
 */
export function findCollision(reply, recentTexts, threshold = 0.55) {
  if (!reply || !recentTexts?.length) return null;
  const a = normalizeForSim(reply);
  if (a.length < 6) return null;
  const aGrams = getSortedNgrams(a, 3);
  if (!aGrams || !aGrams.length) return null;
  const la = aGrams.length;
  let best = null;
  let minTarget = threshold;
  for (let i = 0; i < recentTexts.length; i++) {
    const t = recentTexts[i];
    const b = normalizeForSim(t);
    if (b.length < 6) continue;
    const bGrams = getSortedNgrams(b, 3);
    if (!bGrams || !bGrams.length) continue;
    const lb = bGrams.length;
    const minNeeded = minTarget > 0 ? Math.ceil((minTarget * (la + lb)) / (1 + minTarget) - 1e-12) : 0;
    const inter = sortedInterCount(aGrams, bGrams, minNeeded);
    if (inter <= 0) continue;
    const union = la + lb - inter;
    const sim = union === 0 ? 0 : inter / union;
    if (sim >= threshold && (!best || sim > best.sim)) {
      best = { text: t, sim };
      minTarget = sim;
    }
  }
  return best;
}

function hasCommonChar(a, b) {
  if (a.length > b.length) { const tmp = a; a = b; b = tmp; }
  for (let i = 0; i < a.length; i++) {
    if (b.indexOf(a[i]) !== -1) return true;
  }
  return false;
}

/**
 * 最长公共子串（在归一化后的字符串上）长度。O(M*N) 但段长一般 <100 字，可接受。
 * 用作 Jaccard 之外的"强语义信号"——中文 LLM 改个说法时关键短语往往原样保留。
 *   例："刚和室友给多肉换了盆" 和 "刚才跟室友一起给多肉重新装了一下盆"
 *        最长公共子串 = "室友" + "多肉" 之间会断；但 "刚醒没多久" 这类高频片段易抓到。
 */
export function longestCommonSubstring(a, b) {
  if (!a || !b) return 0;
  let m = a.length, n = b.length;
  if (!m || !n) return 0;
  if (a === b) return m;
  if (m < n) {
    const tmp = a; a = b; b = tmp;
    const tl = m; m = n; n = tl;
  }
  if (n + 1 > lcsScratch.length) {
    lcsScratch = new Uint16Array(Math.max(n + 1, lcsScratch.length * 2));
  }
  const dp = lcsScratch;
  dp.fill(0, 0, n + 1);
  let best = 0;
  for (let i = 1; i <= m; i++) {
    const ca = a.charCodeAt(i - 1);
    for (let j = n; j >= 1; j--) {
      if (ca === b.charCodeAt(j - 1)) {
        const v = dp[j - 1] + 1;
        dp[j] = v;
        if (v > best) best = v;
      } else {
        dp[j] = 0;
      }
    }
  }
  return best;
}

function compareNormalizedSimilarity(na, nb, jaccardTh, lcsTh, bigram) {
  if (na.length < 4 || nb.length < 4) return { hit: false, reason: 'too-short' };
  const n = bigram ? 2 : 3;
  let sim, lcs;
  if (na === nb) {
    sim = 1;
    lcs = na.length;
  } else {
    const gA = getSortedNgrams(na, n);
    const gB = getSortedNgrams(nb, n);
    const inter = (gA && gB) ? sortedInterCount(gA, gB, 0) : 0;
    const union = (gA ? gA.length : 0) + (gB ? gB.length : 0) - inter;
    sim = union === 0 ? 0 : inter / union;
    // Two strings share a common substring of length >= 2 iff they share >= 1 bigram.
    if (bigram && inter === 0) {
      lcs = hasCommonChar(na, nb) ? 1 : 0;
    } else {
      lcs = longestCommonSubstring(na, nb);
    }
  }
  if (sim >= jaccardTh) return { hit: true, reason: 'jaccard', sim, lcs };
  if (lcs >= lcsTh) return { hit: true, reason: 'lcs', sim, lcs };
  return { hit: false, sim, lcs };
}

/**
 * 综合判定两段中文文本是否"语义重复"
 *   - bigram Jaccard ≥ jaccardTh，或
 *   - 最长公共子串 ≥ lcsTh 字符（短句强信号）
 *
 * 中文 trigram Jaccard 在 LLM 改写场景区分度太低；bigram + LCS 组合更可靠。
 */
export function isSemanticallySimilar(a, b, { jaccardTh = 0.25, lcsTh = 4, bigram = true } = {}) {
  const na = normalizeForSim(a);
  const nb = normalizeForSim(b);
  return compareNormalizedSimilarity(na, nb, jaccardTh, lcsTh, bigram);
}

/**
 * 段内去重：对一组分段消息，从前往后扫，把与前面已保留段语义重复的剪掉。
 * 修复"LLM 一次生成的多段 || 内部出现语义重复"的 bug
 *   例：['早上好呀～刚醒没多久', '早呀～我刚醒没多久还在赖床'] → 只保留第一段
 *
 * 阈值用 isSemanticallySimilar 的组合：bigram Jaccard ≥ 0.30 或公共子串 ≥ 5 字。
 *
 * @returns {{ kept: string[], dropped: Array<{idx:number, text:string, similar_to:string, sim:number, lcs:number, reason:string}> }}
 */
export function dedupSegments(segments, options = {}) {
  const opts = typeof options === 'number'
    ? { jaccardTh: options, lcsTh: 4 }   // 向后兼容：第二参数曾是 threshold
    : { jaccardTh: 0.25, lcsTh: 4, ...options };
  if (!Array.isArray(segments) || segments.length <= 1) {
    return { kept: segments || [], dropped: [] };
  }
  const jaccardTh = opts.jaccardTh;
  const lcsTh = opts.lcsTh;
  const bigram = opts.bigram !== undefined ? opts.bigram : true;
  const kept = [];
  const keptNorm = [];
  const dropped = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = String(segments[i] || '').trim();
    if (!seg) continue;
    const nSeg = normalizeForSim(seg);
    let bestHit = null;
    for (let j = 0; j < kept.length; j++) {
      const r = compareNormalizedSimilarity(nSeg, keptNorm[j], jaccardTh, lcsTh, bigram);
      if (r.hit && (!bestHit || (r.sim || 0) > (bestHit.sim || 0))) {
        bestHit = { idx: j, ...r };
      }
    }
    if (bestHit) {
      dropped.push({ idx: i, text: seg, similar_to: kept[bestHit.idx], sim: bestHit.sim, lcs: bestHit.lcs, reason: bestHit.reason });
    } else {
      kept.push(seg);
      keptNorm.push(nSeg);
    }
  }
  return { kept, dropped };
}
