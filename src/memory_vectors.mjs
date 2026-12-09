import { createHash } from 'node:crypto';

const RE_PROVIDER = /^[a-z0-9_-]{1,64}$/i;
const RE_CTL = /[\x00-\x1f\x7f]/;
const RE_HEX64 = /^[a-f0-9]{64}$/;

const MAX_HASH_CACHE = 4096;
const HASH_CACHE = new Map();

const MAX_META_CACHE = 2048;
const META_CACHE = new Map();

const STORED_BY_BUF = new WeakMap();
const FAST_BY_ARRAY = new WeakMap();

const MAX_JSON_VEC_CACHE = 512;
const JSON_VEC_CACHE = new Map();

export const hashMemoryContent = (text) => {
  const s = String(text);
  if (s.length <= 4096) {
    const cached = HASH_CACHE.get(s);
    if (cached !== undefined) return cached;
    const h = createHash('sha256').update(s).digest('hex');
    if (HASH_CACHE.size >= MAX_HASH_CACHE) {
      HASH_CACHE.delete(HASH_CACHE.keys().next().value);
    }
    HASH_CACHE.set(s, h);
    return h;
  }
  return createHash('sha256').update(s).digest('hex');
};

export function validEmbeddingDescriptor(value) {
  return !!value && value.version === 1
    && typeof value.provider === 'string' && RE_PROVIDER.test(value.provider)
    && typeof value.model === 'string' && !!value.model.trim() && value.model.length <= 256
    && !RE_CTL.test(value.model)
    && Number.isSafeInteger(value.dimension) && value.dimension > 0 && value.dimension <= 65536
    && typeof value.endpointId === 'string' && RE_HEX64.test(value.endpointId);
}

export function sameSpaceFast(a, b) {
  return !!a && !!b
    && a.version === b.version
    && a.provider === b.provider
    && a.model === b.model
    && a.dimension === b.dimension
    && a.endpointId === b.endpointId;
}

export function sameEmbeddingSpace(a, b) {
  return validEmbeddingDescriptor(a) && validEmbeddingDescriptor(b) && sameSpaceFast(a, b);
}

export function validMemoryVector(result, content) {
  if (!result || !validEmbeddingDescriptor(result.descriptor) || !Array.isArray(result.vector)
    || result.vector.length !== result.descriptor.dimension || !RE_HEX64.test(result.contentHash || '')) return false;
  if (content !== undefined && result.contentHash !== hashMemoryContent(content)) return false;
  const vec = result.vector;
  let norm = 0;
  for (let i = 0; i < vec.length; i++) {
    const value = vec[i];
    const packed = Math.fround(value);
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isFinite(packed)) return false;
    norm += packed * packed;
  }
  return Number.isFinite(norm) && norm > 0;
}

function parseMeta(rawMeta) {
  if (!rawMeta) return null;
  if (typeof rawMeta === 'string') {
    const cached = META_CACHE.get(rawMeta);
    if (cached !== undefined) return cached;
    let parsed = null;
    try {
      const obj = JSON.parse(rawMeta);
      if (obj && validEmbeddingDescriptor(obj.descriptor) && RE_HEX64.test(obj.contentHash || '')) {
        parsed = obj;
      }
    } catch {
      parsed = null;
    }
    if (META_CACHE.size >= MAX_META_CACHE) {
      META_CACHE.delete(META_CACHE.keys().next().value);
    }
    META_CACHE.set(rawMeta, parsed);
    return parsed;
  }
  if (typeof rawMeta === 'object' && validEmbeddingDescriptor(rawMeta.descriptor) && RE_HEX64.test(rawMeta.contentHash || '')) {
    return rawMeta;
  }
  return null;
}

function decodeBinaryFloat32(bytes, expectedDim) {
  if (!bytes || typeof bytes.byteLength !== 'number' || bytes.byteLength % 4 !== 0) return null;
  const dim = bytes.byteLength >>> 2;
  if (dim !== expectedDim || dim === 0) return null;
  let f32;
  if (bytes.byteOffset % 4 === 0) {
    f32 = new Float32Array(bytes.buffer, bytes.byteOffset, dim);
  } else {
    f32 = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  }
  let normSq = 0;
  for (let i = 0; i < dim; i++) {
    const v = f32[i];
    if (!Number.isFinite(v)) return null;
    normSq += v * v;
  }
  if (!Number.isFinite(normSq) || normSq <= 0) return null;
  return { f32, invNorm: 1 / Math.sqrt(normSq) };
}

function decodeJsonFloat32(jsonStr, expectedDim) {
  if (typeof jsonStr !== 'string' || jsonStr.length < 3 || jsonStr[0] !== '[') return null;
  const cached = JSON_VEC_CACHE.get(jsonStr);
  if (cached !== undefined) {
    return cached && cached.f32.length === expectedDim ? cached : null;
  }
  let parsed = null;
  try {
    const arr = JSON.parse(jsonStr);
    if (Array.isArray(arr) && arr.length > 0 && arr.length <= 65536) {
      const f32 = new Float32Array(arr.length);
      let normSq = 0;
      let ok = true;
      for (let i = 0; i < arr.length; i++) {
        const val = arr[i];
        const packed = Math.fround(val);
        if (typeof val !== 'number' || !Number.isFinite(val) || !Number.isFinite(packed)) {
          ok = false;
          break;
        }
        f32[i] = packed;
        normSq += packed * packed;
      }
      if (ok && Number.isFinite(normSq) && normSq > 0) {
        parsed = { f32, invNorm: 1 / Math.sqrt(normSq) };
      }
    }
  } catch {
    parsed = null;
  }
  if (JSON_VEC_CACHE.size >= MAX_JSON_VEC_CACHE) {
    JSON_VEC_CACHE.delete(JSON_VEC_CACHE.keys().next().value);
  }
  JSON_VEC_CACHE.set(jsonStr, parsed);
  return parsed && parsed.f32.length === expectedDim ? parsed : null;
}

function resolveStoredRecord(row) {
  if (!row || !row.embedding || !row.embedding_meta) return null;
  const emb = row.embedding;
  const metaRaw = row.embedding_meta;
  const content = row.content;

  if (typeof emb === 'object') {
    const cached = STORED_BY_BUF.get(emb);
    if (cached && cached.metaRaw === metaRaw && cached.content === content) {
      return cached;
    }
  }

  const meta = parseMeta(metaRaw);
  if (!meta) return null;
  if (content !== undefined && meta.contentHash !== hashMemoryContent(content)) return null;

  const decoded = typeof emb === 'string'
    ? decodeJsonFloat32(emb, meta.descriptor.dimension)
    : decodeBinaryFloat32(emb, meta.descriptor.dimension);
  if (!decoded) return null;

  const entry = {
    metaRaw,
    content,
    meta,
    fast: {
      descriptor: meta.descriptor,
      contentHash: meta.contentHash,
      f32: decoded.f32,
      invNorm: decoded.invNorm,
    },
    result: null,
  };

  if (typeof emb === 'object') {
    STORED_BY_BUF.set(emb, entry);
  }
  return entry;
}

/**
 * Fast internal representation of a stored memory vector (Float32Array + precomputed inverse L2 norm).
 * Avoids JS Array boxing while preserving identical validation and hash checks.
 */
export function storedMemoryVectorFast(row) {
  const rec = resolveStoredRecord(row);
  return rec ? rec.fast : null;
}

export function storedMemoryVector(row) {
  try {
    const rec = resolveStoredRecord(row);
    if (!rec) return null;
    if (!rec.result) {
      const vector = Array.from(rec.fast.f32);
      FAST_BY_ARRAY.set(vector, rec.fast);
      rec.result = { ...rec.meta, vector };
    }
    return rec.result;
  } catch {
    return null;
  }
}

/**
 * Validate and pre-pack a query embedding bundle once per query for fast cosine similarity.
 */
export function prepareQueryVector(result, content) {
  if (!result || !validEmbeddingDescriptor(result.descriptor)) return null;
  const vec = result.vector;
  const isTyped = vec instanceof Float32Array;
  if ((!Array.isArray(vec) && !isTyped) || vec.length !== result.descriptor.dimension
    || !RE_HEX64.test(result.contentHash || '')) return null;
  if (content !== undefined && result.contentHash !== hashMemoryContent(content)) return null;

  const len = vec.length;
  const f32 = isTyped ? vec : new Float32Array(len);
  let normSq = 0;
  for (let i = 0; i < len; i++) {
    const value = vec[i];
    const packed = isTyped ? value : Math.fround(value);
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isFinite(packed)) return null;
    if (!isTyped) f32[i] = packed;
    normSq += packed * packed;
  }
  if (!Number.isFinite(normSq) || normSq <= 0) return null;
  return {
    descriptor: result.descriptor,
    contentHash: result.contentHash,
    f32,
    invNorm: 1 / Math.sqrt(normSq),
  };
}

function dotUnrolled(a, b) {
  const n = a.length;
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
  let i = 0;
  const limit = n - 3;
  for (; i < limit; i += 4) {
    s0 += a[i] * b[i];
    s1 += a[i + 1] * b[i + 1];
    s2 += a[i + 2] * b[i + 2];
    s3 += a[i + 3] * b[i + 3];
  }
  let dot = s0 + s1 + s2 + s3;
  for (; i < n; i++) dot += a[i] * b[i];
  return dot;
}

export function cosinePrepared(aFast, bFast) {
  if (!aFast || !bFast || aFast.f32.length !== bFast.f32.length || !aFast.f32.length) return null;
  const res = dotUnrolled(aFast.f32, bFast.f32) * (aFast.invNorm * bFast.invNorm);
  return Number.isFinite(res) ? Math.max(-1, Math.min(1, res)) : null;
}

export function memoryCosine(a, b) {
  const n = a.length;
  if (n !== b.length || !n) return null;
  const fa = FAST_BY_ARRAY.get(a);
  const fb = FAST_BY_ARRAY.get(b);
  if (fa && fb) {
    const res = dotUnrolled(fa.f32, fb.f32) * (fa.invNorm * fb.invNorm);
    return Number.isFinite(res) ? Math.max(-1, Math.min(1, res)) : null;
  }
  let d0 = 0, d1 = 0, d2 = 0, d3 = 0;
  let aa0 = 0, aa1 = 0, aa2 = 0, aa3 = 0;
  let bb0 = 0, bb1 = 0, bb2 = 0, bb3 = 0;
  let i = 0;
  const limit = n - 3;
  for (; i < limit; i += 4) {
    const a0 = a[i], a1 = a[i + 1], a2 = a[i + 2], a3 = a[i + 3];
    const b0 = b[i], b1 = b[i + 1], b2 = b[i + 2], b3 = b[i + 3];
    d0 += a0 * b0; d1 += a1 * b1; d2 += a2 * b2; d3 += a3 * b3;
    aa0 += a0 * a0; aa1 += a1 * a1; aa2 += a2 * a2; aa3 += a3 * a3;
    bb0 += b0 * b0; bb1 += b1 * b1; bb2 += b2 * b2; bb3 += b3 * b3;
  }
  let dot = d0 + d1 + d2 + d3;
  let aa = aa0 + aa1 + aa2 + aa3;
  let bb = bb0 + bb1 + bb2 + bb3;
  for (; i < n; i++) {
    const av = a[i], bv = b[i];
    dot += av * bv;
    aa += av * av;
    bb += bv * bv;
  }
  const result = dot / Math.sqrt(aa * bb);
  return Number.isFinite(result) ? Math.max(-1, Math.min(1, result)) : null;
}
