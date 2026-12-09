/**
 * Zero-dependency deterministic seeded Property-Based Testing (PBT) engine.
 *
 * Features:
 * - Mulberry32 deterministic PRNG + FNV-1a seed derivation for exact replay
 * - Composable Rose-Tree generators (integers, edge/finite floats, booleans,
 *   ASCII/CJK/emoji/control/surrogate strings, DST/midnight/leap/UTC+8 dates,
 *   arrays, tuples, records, oneOf/frequency, map/filter/chain, stateful actions)
 * - Delta/bisection shrinking for integers, floats, strings, arrays, records, actions
 * - Suite runner tracking bugClassId, propertyCount, trialsExecuted, shrunk counterexamples
 */

import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

export const DEFAULT_SEED = 0x5EED2026;

export function parseSeed(raw, fallback = DEFAULT_SEED) {
  if (raw === undefined || raw === null || raw === '') return fallback >>> 0;
  const num = Number(raw);
  if (Number.isFinite(num)) return num >>> 0;
  return hashString(String(raw), fallback);
}

export function hashString(str, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function deriveSeed(baseSeed, label) {
  return hashString(String(label), (baseSeed >>> 0) ^ 0x9e3779b9);
}

/**
 * Mulberry32 deterministic 32-bit PRNG.
 */
export function createRng(seed = DEFAULT_SEED) {
  let state = seed >>> 0;

  const nextUint32 = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };

  const nextFloat = () => nextUint32() / 4294967296;

  const nextInt = (min, max) => {
    const lo = Math.ceil(min);
    const hi = Math.floor(max);
    if (lo > hi) throw new RangeError(`Invalid int range [${min}, ${max}]`);
    const span = hi - lo + 1;
    if (span <= 0x100000000) {
      // Rejection sampling avoids modulo bias across the full 32-bit span.
      const limit = Math.floor(0x100000000 / span) * span;
      let r = nextUint32();
      while (r >= limit) r = nextUint32();
      return lo + (r % span);
    }
    return lo + Math.floor(nextFloat() * span);
  };

  const nextBool = (probTrue = 0.5) => nextFloat() < probTrue;

  const pick = (items) => {
    if (!items.length) throw new RangeError('Cannot pick from empty array');
    return items[nextInt(0, items.length - 1)];
  };

  const fork = () => createRng(nextUint32());

  return {
    seed: seed >>> 0,
    nextUint32,
    nextFloat,
    nextInt,
    nextBool,
    pick,
    fork,
  };
}

// ── Rose Tree primitives ─────────────────────────────────────────────────────

function* emptyChildren() {}

export function makeTree(value, children = emptyChildren) {
  return { value, children };
}

export function mapTree(tree, fn) {
  return makeTree(fn(tree.value), function* () {
    for (const child of tree.children()) {
      yield mapTree(child, fn);
    }
  });
}

export function filterTree(tree, pred) {
  return makeTree(tree.value, function* () {
    for (const child of tree.children()) {
      if (pred(child.value)) {
        yield filterTree(child, pred);
      }
    }
  });
}

export function bindTree(outerTree, innerFactory) {
  const innerTree = innerFactory(outerTree.value);
  return makeTree(innerTree.value, function* () {
    for (const outerChild of outerTree.children()) {
      yield bindTree(outerChild, innerFactory);
    }
    for (const innerChild of innerTree.children()) {
      yield innerChild;
    }
  });
}

// ── Shrinking primitives ─────────────────────────────────────────────────────

function* shrinkIntValues(value, min, max) {
  const target = min > 0 ? min : (max < 0 ? max : 0);
  if (value === target) return;

  const seen = new Set([value]);
  const emit = (v) => {
    if (v < min || v > max || seen.has(v)) return null;
    seen.add(v);
    return v;
  };

  const t = emit(target);
  if (t !== null) yield t;

  let diff = value - target;
  while (diff !== 0) {
    const step = diff > 0 ? Math.ceil(diff / 2) : Math.floor(diff / 2);
    const cand = emit(value - step);
    if (cand !== null) yield cand;
    if (Math.abs(diff) <= 1) break;
    diff = diff - step;
  }

  const oneCloser = value > target ? value - 1 : value + 1;
  const c1 = emit(oneCloser);
  if (c1 !== null) yield c1;
}

function intTree(value, min, max) {
  return makeTree(value, function* () {
    for (const next of shrinkIntValues(value, min, max)) {
      yield intTree(next, min, max);
    }
  });
}

function* shrinkFloatValues(value) {
  if (Object.is(value, 0)) return;
  const seen = [value];
  const same = (a, b) => Object.is(a, b);
  const add = (cand) => {
    if (seen.some(v => same(v, cand))) return null;
    seen.push(cand);
    return cand;
  };

  if (Number.isNaN(value) || Object.is(value, -0)) {
    const z = add(0);
    if (z !== null) yield z;
    return;
  }
  if (!Number.isFinite(value)) {
    for (const c of [0, value > 0 ? 1e6 : -1e6, value > 0 ? 1 : -1]) {
      const v = add(c);
      if (v !== null) yield v;
    }
    return;
  }

  for (const cand of [0, Math.trunc(value), value / 2, Number(value.toFixed(2))]) {
    if (Number.isFinite(cand)) {
      const v = add(cand);
      if (v !== null) yield v;
    }
  }
}

function floatTree(value, min = -Infinity, max = Infinity) {
  return makeTree(value, function* () {
    for (const next of shrinkFloatValues(value)) {
      if (Number.isNaN(next) || (next >= min && next <= max)) {
        yield floatTree(next, min, max);
      }
    }
  });
}

/**
 * Delta-shrinks an array of items/trees by removing chunks (halves -> quarters -> singles),
 * preserving `minLength`.
 */
function* deltaShrinkSlices(items, minLength = 0) {
  const n = items.length;
  if (n <= minLength) return;

  if (minLength === 0) yield [];
  else if (n > minLength) yield items.slice(0, minLength);

  let chunk = Math.max(1, Math.floor(n / 2));
  const emittedLengths = new Set([minLength]);

  while (chunk >= 1) {
    for (let start = 0; start < n; start += chunk) {
      const end = Math.min(n, start + chunk);
      const next = items.slice(0, start).concat(items.slice(end));
      if (next.length >= minLength && next.length < n) {
        if (chunk === 1 || !emittedLengths.has(next.length) || start === 0 || end === n) {
          emittedLengths.add(next.length);
          yield next;
        }
      }
    }
    if (chunk === 1) break;
    chunk = Math.floor(chunk / 2);
  }
}

function arrayTree(elemTrees, minLength = 0) {
  const value = elemTrees.map(t => t.value);
  return makeTree(value, function* () {
    for (const slice of deltaShrinkSlices(elemTrees, minLength)) {
      yield arrayTree(slice, minLength);
    }
    for (let i = 0; i < elemTrees.length; i++) {
      for (const childTree of elemTrees[i].children()) {
        const next = elemTrees.slice();
        next[i] = childTree;
        yield arrayTree(next, minLength);
      }
    }
  });
}

function shrinkChar(ch) {
  const code = ch.codePointAt(0);
  if (ch === 'a' || code === 97) return [];
  if (ch === ' ') return ['a'];
  if (code < 32 || code === 127 || (code >= 0xD800 && code <= 0xDFFF)) return ['a', ' '];
  if (code > 127) return ['a'];
  if (code >= 65 && code <= 90) return [ch.toLowerCase(), 'a'];
  return ['a'];
}

function stringFromUnits(units) {
  return units.join('');
}

function stringTree(str, minLength = 0) {
  // Array.from preserves code points AND isolates unpaired UTF-16 surrogates as length-1 units.
  const units = Array.from(str);
  return makeTree(str, function* () {
    for (const slice of deltaShrinkSlices(units, minLength)) {
      const next = stringFromUnits(slice);
      if (next.length >= minLength && next !== str) {
        yield stringTree(next, minLength);
      }
    }
    for (let i = 0; i < units.length; i++) {
      for (const replacement of shrinkChar(units[i])) {
        const nextUnits = units.slice();
        nextUnits[i] = replacement;
        const next = stringFromUnits(nextUnits);
        if (next.length >= minLength && next !== str) {
          yield stringTree(next, minLength);
        }
      }
    }
  });
}

// ── Generator wrapper & combinators ──────────────────────────────────────────

export function makeGenerator(sampleFn) {
  const generator = {
    sample: sampleFn,

    map(fn) {
      return makeGenerator((rng, size) => mapTree(sampleFn(rng, size), fn));
    },

    filter(pred, maxAttempts = 64) {
      return makeGenerator((rng, size) => {
        for (let i = 0; i < maxAttempts; i++) {
          const t = sampleFn(rng, size);
          if (pred(t.value)) return filterTree(t, pred);
        }
        throw new Error(`Generator.filter exceeded ${maxAttempts} attempts`);
      });
    },

    chain(fn) {
      return makeGenerator((rng, size) => {
        const outer = sampleFn(rng, size);
        const subSeed = rng.nextUint32();
        return bindTree(outer, (outerVal) => {
          const innerGen = fn(outerVal);
          return innerGen.sample(createRng(subSeed), size);
        });
      });
    },

    flatMap(fn) {
      return this.chain(fn);
    },
  };
  return generator;
}

// ── Built-in Generators ──────────────────────────────────────────────────────

const ASCII_PRINTABLE =
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,!?-_:/@#$%&*()[]{}<>"\'\\`~+=|;\n\t';
const CONTROL_CHARS = ['\x00', '\x01', '\x07', '\x08', '\t', '\n', '\r', '\x1b', '\x7f'];
const SURROGATE_CHARS = ['\uD800', '\uDBFF', '\uDC00', '\uDFFF'];
const CJK_SAMPLE =
  '今天心情天气你好苏晴晚安早安加班咖啡奶茶拍照发烧感冒生理期肚子痛医生医院朋友同学老师用户喜欢讨厌生气道歉没有';
const EMOJI_SAMPLE = ['😊', '😂', '😭', '🥺', '😡', '🫶', '✨', '🌙', '☀️', '🌧️', '☕', '📷', '👨\u200D👩\u200D👧\u200D👦'];

const EDGE_TIMESTAMPS_MS = [
  0,
  -1,
  // Shanghai UTC+8 midnight boundaries (16:00 UTC = 00:00 CST+8)
  Date.UTC(2026, 0, 1, 15, 59, 59, 999),
  Date.UTC(2026, 0, 1, 16, 0, 0, 0),
  Date.UTC(2026, 5, 15, 15, 59, 59, 0),
  Date.UTC(2026, 5, 15, 16, 0, 0, 0),
  Date.UTC(2026, 5, 15, 23, 59, 59, 999),
  // Year boundaries UTC and UTC+8
  Date.UTC(2025, 11, 31, 15, 59, 59, 999),
  Date.UTC(2025, 11, 31, 16, 0, 0, 0),
  Date.UTC(2025, 11, 31, 23, 59, 59, 999),
  Date.UTC(2026, 0, 1, 0, 0, 0, 0),
  // Leap year boundaries (2024 leap, 2025 non-leap, 2000 leap, 1900 non-leap)
  Date.UTC(2024, 1, 28, 16, 0, 0),
  Date.UTC(2024, 1, 29, 12, 0, 0),
  Date.UTC(2024, 2, 1, 0, 0, 0),
  Date.UTC(2025, 1, 28, 23, 59, 59),
  Date.UTC(2025, 2, 1, 0, 0, 0),
  Date.UTC(2000, 1, 29, 12, 0, 0),
  // US & EU DST transition dates
  Date.UTC(2026, 2, 8, 6, 59, 59),
  Date.UTC(2026, 2, 8, 7, 0, 0),
  Date.UTC(2026, 2, 29, 0, 59, 59),
  Date.UTC(2026, 2, 29, 1, 0, 0),
  Date.UTC(2026, 9, 25, 0, 59, 59),
  Date.UTC(2026, 10, 1, 5, 59, 59),
  Date.UTC(2026, 10, 1, 6, 0, 0),
  // Late evening / early morning Shanghai hours (00:00..23:59 CST)
  Date.UTC(2026, 5, 10, 19, 30, 0), // 03:30 CST
  Date.UTC(2026, 5, 10, 22, 0, 0),  // 06:00 CST
  Date.UTC(2026, 5, 11, 4, 0, 0),   // 12:00 CST
  Date.UTC(2026, 5, 11, 10, 30, 0), // 18:30 CST
  Date.UTC(2026, 5, 11, 15, 0, 0),  // 23:00 CST
];

export const gen = {
  constant(value) {
    return makeGenerator(() => makeTree(value));
  },

  boolean(probTrue = 0.5) {
    return makeGenerator((rng) => {
      const val = rng.nextBool(probTrue);
      return makeTree(val, function* () {
        if (val) yield makeTree(false);
      });
    });
  },

  int(min = -1000, max = 1000) {
    return makeGenerator((rng) => {
      // Bias slightly toward boundary values (min, max, 0, -1, 1)
      const r = rng.nextFloat();
      let val;
      if (r < 0.08) val = min;
      else if (r < 0.16) val = max;
      else if (r < 0.22 && min <= 0 && max >= 0) val = 0;
      else val = rng.nextInt(min, max);
      return intTree(val, min, max);
    });
  },

  float(options = {}) {
    const {
      min = -1e6,
      max = 1e6,
      includeSpecial = true,
      includeNegZero = true,
      edgeProbability = 0.2,
    } = options;

    return makeGenerator((rng) => {
      const edgeValues = [];
      if (min <= 0 && max >= 0) {
        edgeValues.push(0);
        if (includeNegZero) edgeValues.push(-0);
      }
      if (Number.isFinite(min)) edgeValues.push(min);
      if (Number.isFinite(max)) edgeValues.push(max);
      for (const cand of [1e-12, -1e-12, Number.EPSILON, -Number.EPSILON, 0.5, -0.5, 1, -1, 1e12, -1e12]) {
        if (cand >= min && cand <= max) edgeValues.push(cand);
      }
      if (includeSpecial) {
        edgeValues.push(NaN, Infinity, -Infinity);
      }

      if (edgeValues.length > 0 && rng.nextFloat() < edgeProbability) {
        return floatTree(rng.pick(edgeValues), includeSpecial ? -Infinity : min, includeSpecial ? Infinity : max);
      }

      const lo = Number.isFinite(min) ? min : -1e6;
      const hi = Number.isFinite(max) ? max : 1e6;
      const val = lo + rng.nextFloat() * (hi - lo);
      return floatTree(val, lo, hi);
    });
  },

  finiteFloat(min = -1000, max = 1000) {
    return this.float({ min, max, includeSpecial: false, includeNegZero: true });
  },

  oneOf(...gens) {
    const list = gens.length === 1 && Array.isArray(gens[0]) ? gens[0] : gens;
    if (!list.length) throw new RangeError('oneOf requires at least one generator');
    return makeGenerator((rng, size) => {
      const idx = rng.nextInt(0, list.length - 1);
      return list[idx].sample(rng, size);
    });
  },

  elements(items) {
    if (!items.length) throw new RangeError('elements requires non-empty array');
    return makeGenerator((rng) => {
      const idx = rng.nextInt(0, items.length - 1);
      return makeTree(items[idx], function* () {
        if (idx > 0) yield makeTree(items[0]);
      });
    });
  },

  frequency(...weighted) {
    const entries = weighted.length === 1 && Array.isArray(weighted[0]) ? weighted[0] : weighted;
    let total = 0;
    for (const [w] of entries) {
      if (w > 0) total += w;
    }
    if (total <= 0) throw new RangeError('frequency total weight must be > 0');
    return makeGenerator((rng, size) => {
      let target = rng.nextFloat() * total;
      for (const [w, g] of entries) {
        if (w <= 0) continue;
        target -= w;
        if (target <= 0) return g.sample(rng, size);
      }
      return entries[entries.length - 1][1].sample(rng, size);
    });
  },

  char(charset = 'mixed') {
    return makeGenerator((rng) => {
      let ch;
      if (charset === 'ascii') {
        ch = ASCII_PRINTABLE[rng.nextInt(0, ASCII_PRINTABLE.length - 1)];
      } else if (charset === 'cjk') {
        ch = CJK_SAMPLE[rng.nextInt(0, CJK_SAMPLE.length - 1)];
      } else if (charset === 'emoji') {
        ch = rng.pick(EMOJI_SAMPLE);
      } else if (charset === 'control') {
        ch = rng.pick(CONTROL_CHARS);
      } else if (charset === 'surrogate') {
        ch = rng.pick(SURROGATE_CHARS);
      } else {
        const r = rng.nextFloat();
        if (r < 0.45) ch = ASCII_PRINTABLE[rng.nextInt(0, ASCII_PRINTABLE.length - 1)];
        else if (r < 0.8) ch = CJK_SAMPLE[rng.nextInt(0, CJK_SAMPLE.length - 1)];
        else if (r < 0.9) ch = rng.pick(EMOJI_SAMPLE);
        else if (r < 0.96) ch = rng.pick(CONTROL_CHARS);
        else ch = rng.pick(SURROGATE_CHARS);
      }
      return makeTree(ch, function* () {
        for (const s of shrinkChar(ch)) yield makeTree(s);
      });
    });
  },

  string(options = {}) {
    const {
      minLength = 0,
      maxLength = 64,
      charset = 'mixed',
    } = options;
    const charGen = this.char(charset);
    return makeGenerator((rng, size) => {
      const cappedMax = Math.max(minLength, Math.min(maxLength, minLength + Math.max(8, size)));
      const len = rng.nextFloat() < 0.08
        ? minLength
        : rng.nextInt(minLength, cappedMax);
      let out = '';
      for (let i = 0; i < len; i++) {
        out += charGen.sample(rng, size).value;
      }
      return stringTree(out, minLength);
    });
  },

  asciiString(minLength = 0, maxLength = 48) {
    return this.string({ minLength, maxLength, charset: 'ascii' });
  },

  cjkString(minLength = 0, maxLength = 48) {
    return this.string({ minLength, maxLength, charset: 'cjk' });
  },

  adversarialString(minLength = 0, maxLength = 80) {
    return this.string({ minLength, maxLength, charset: 'mixed' });
  },

  timestamp(options = {}) {
    const {
      minMs = Date.UTC(2020, 0, 1),
      maxMs = Date.UTC(2030, 11, 31),
      includeEdges = true,
      edgeProbability = 0.25,
    } = options;
    return makeGenerator((rng) => {
      const validEdges = includeEdges
        ? EDGE_TIMESTAMPS_MS.filter(ms => ms >= minMs && ms <= maxMs)
        : [];
      let ms;
      if (validEdges.length > 0 && rng.nextFloat() < edgeProbability) {
        ms = rng.pick(validEdges);
      } else {
        ms = minMs + Math.floor(rng.nextFloat() * (maxMs - minMs + 1));
      }
      const target = Math.max(minMs, Math.min(maxMs, Date.UTC(2026, 0, 1, 0, 0, 0)));
      return makeTree(ms, function* () {
        if (ms !== target) yield makeTree(target);
      });
    });
  },

  date(options = {}) {
    return this.timestamp(options).map(ms => new Date(ms));
  },

  array(elemGen, options = {}) {
    const { minLength = 0, maxLength = 24 } = options;
    return makeGenerator((rng, size) => {
      const cappedMax = Math.max(minLength, Math.min(maxLength, minLength + Math.max(4, size)));
      const len = rng.nextFloat() < 0.08
        ? minLength
        : rng.nextInt(minLength, cappedMax);
      const trees = [];
      for (let i = 0; i < len; i++) {
        trees.push(elemGen.sample(rng, size));
      }
      return arrayTree(trees, minLength);
    });
  },

  tuple(...gens) {
    return makeGenerator((rng, size) => {
      const trees = gens.map(g => g.sample(rng, size));
      const build = (currentTrees) => makeTree(
        currentTrees.map(t => t.value),
        function* () {
          for (let i = 0; i < currentTrees.length; i++) {
            for (const child of currentTrees[i].children()) {
              const next = currentTrees.slice();
              next[i] = child;
              yield build(next);
            }
          }
        },
      );
      return build(trees);
    });
  },

  record(shape) {
    const keys = Object.keys(shape);
    return makeGenerator((rng, size) => {
      const fieldTrees = {};
      for (const k of keys) {
        fieldTrees[k] = shape[k].sample(rng, size);
      }
      const build = (current) => {
        const obj = {};
        for (const k of keys) obj[k] = current[k].value;
        return makeTree(obj, function* () {
          for (const k of keys) {
            for (const child of current[k].children()) {
              yield build({ ...current, [k]: child });
            }
          }
        });
      };
      return build(fieldTrees);
    });
  },

  nullable(innerGen, nullProb = 0.15) {
    return makeGenerator((rng, size) => {
      if (rng.nextFloat() < nullProb) {
        return makeTree(null);
      }
      const t = innerGen.sample(rng, size);
      return makeTree(t.value, function* () {
        yield makeTree(null);
        yield* t.children();
      });
    });
  },

  optional(innerGen, undefProb = 0.15) {
    return makeGenerator((rng, size) => {
      if (rng.nextFloat() < undefProb) {
        return makeTree(undefined);
      }
      const t = innerGen.sample(rng, size);
      return makeTree(t.value, function* () {
        yield makeTree(undefined);
        yield* t.children();
      });
    });
  },

  /**
   * Generates stateful action sequences from command factories.
   * Each spec in actionSpecs is { type, genPayload? } or (rng, size) => Tree.
   */
  actionSequence(actionSpecs, options = {}) {
    const { minLength = 1, maxLength = 30 } = options;
    const itemGen = makeGenerator((rng, size) => {
      const spec = rng.pick(actionSpecs);
      if (typeof spec === 'function') return spec(rng, size);
      if (!spec.payload) {
        return makeTree({ type: spec.type });
      }
      return spec.payload.map(payload => ({ type: spec.type, ...payload })).sample(rng, size);
    });
    return this.array(itemGen, { minLength, maxLength });
  },
};

// ── Value Formatting & Equality ──────────────────────────────────────────────

export function formatValue(val, depth = 0) {
  if (val === null) return 'null';
  if (val === undefined) return 'undefined';
  if (typeof val === 'number') {
    if (Object.is(val, -0)) return '-0';
    if (Number.isNaN(val)) return 'NaN';
    return String(val);
  }
  if (typeof val === 'boolean' || typeof val === 'bigint') return String(val);
  if (typeof val === 'string') {
    const escaped = JSON.stringify(val)
      .replace(/[\uD800-\uDFFF]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
    return escaped.length > 220 ? `${escaped.slice(0, 220)}...(len=${val.length})` : escaped;
  }
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? 'Invalid Date' : `Date(${val.toISOString()})`;
  }
  if (depth >= 4) return Array.isArray(val) ? `[Array(${val.length})]` : '[Object]';
  if (Array.isArray(val)) {
    const parts = val.slice(0, 12).map(v => formatValue(v, depth + 1));
    if (val.length > 12) parts.push(`...(+${val.length - 12})`);
    return `[${parts.join(', ')}]`;
  }
  if (ArrayBuffer.isView(val)) {
    const arr = Array.from(val.slice(0, 10));
    return `${val.constructor.name}[${arr.join(', ')}${val.length > 10 ? ', ...' : ''}]`;
  }
  if (typeof val === 'object') {
    const entries = Object.entries(val).slice(0, 16)
      .map(([k, v]) => `${k}: ${formatValue(v, depth + 1)}`);
    const extra = Object.keys(val).length > 16 ? `, ...(+${Object.keys(val).length - 16})` : '';
    return `{ ${entries.join(', ')}${extra} }`;
  }
  return String(val);
}

// ── Shrinking Driver ─────────────────────────────────────────────────────────

async function shrinkTree(initialTree, predicate, maxShrinks = 400) {
  let current = initialTree;
  let steps = 0;
  let lastError = null;

  const testCandidate = async (candidateVal) => {
    try {
      const ok = await predicate(candidateVal);
      if (ok === false) {
        return { failed: true, error: 'Predicate returned false' };
      }
      return { failed: false, error: null };
    } catch (err) {
      return { failed: true, error: err?.stack || err?.message || String(err) };
    }
  };

  while (steps < maxShrinks) {
    let advanced = false;
    for (const child of current.children()) {
      if (steps >= maxShrinks) break;
      steps++;
      const res = await testCandidate(child.value);
      if (res.failed) {
        current = child;
        lastError = res.error;
        advanced = true;
        break;
      }
    }
    if (!advanced) break;
  }

  return {
    minimal: current.value,
    shrinkSteps: steps,
    error: lastError,
  };
}

// ── Property Execution & Runner ──────────────────────────────────────────────

export function getGlobalSeed() {
  return parseSeed(process.env.PBT_SEED, DEFAULT_SEED);
}

export function getGlobalTrials(defaultTrials = 150) {
  const envVal = Number(process.env.PBT_TRIALS);
  if (Number.isInteger(envVal) && envVal >= 100) return envVal;
  return Math.max(100, defaultTrials);
}

/**
 * Execute a single property test across `trials` deterministic generated samples.
 *
 * Signature supports:
 *   forAll(name, options, generator, predicate)
 *   forAll(name, generator, predicate)
 */
export async function forAll(name, optionsOrGen, genOrPred, maybePred) {
  let options = {};
  let generator;
  let predicate;

  if (typeof maybePred === 'function') {
    options = optionsOrGen || {};
    generator = genOrPred;
    predicate = maybePred;
  } else {
    generator = optionsOrGen;
    predicate = genOrPred;
  }

  const bugClassId = options.bugClassId || 'UNCLASSIFIED';
  const trials = Math.max(100, Number(options.trials) || getGlobalTrials(150));
  const maxShrinks = Number.isFinite(options.maxShrinks) ? options.maxShrinks : 400;
  const baseSeed = getGlobalSeed();
  const seed = options.seed !== undefined
    ? (options.seed >>> 0)
    : deriveSeed(baseSeed, `${bugClassId}::${name}`);

  const rng = createRng(seed);
  const t0 = performance.now();

  for (let i = 0; i < trials; i++) {
    const size = Math.min(100, Math.floor((i * 100) / trials) + 1);
    const tree = generator.sample(rng, size);
    let failed = false;
    let errorMsg = null;

    try {
      const ok = await predicate(tree.value, i);
      if (ok === false) {
        failed = true;
        errorMsg = 'Predicate returned false';
      }
    } catch (err) {
      failed = true;
      errorMsg = err?.stack || err?.message || String(err);
    }

    if (failed) {
      const shrunk = await shrinkTree(tree, (v) => predicate(v, i), maxShrinks);
      const durationMs = Number((performance.now() - t0).toFixed(2));
      return {
        passed: false,
        bugClassId,
        name,
        seed,
        baseSeed,
        trialIndex: i,
        trialsRequested: trials,
        trialsExecuted: i + 1,
        originalCounterexample: tree.value,
        shrunkCounterexample: shrunk.minimal,
        shrinkSteps: shrunk.shrinkSteps,
        error: shrunk.error || errorMsg,
        durationMs,
      };
    }
  }

  const durationMs = Number((performance.now() - t0).toFixed(2));
  return {
    passed: true,
    bugClassId,
    name,
    seed,
    baseSeed,
    trialsRequested: trials,
    trialsExecuted: trials,
    durationMs,
  };
}

/**
 * Create a suite collector that executes properties and aggregates bug-class metrics.
 */
export function createSuite(suiteName) {
  const properties = [];

  return {
    suiteName,

    add(name, optionsOrGen, genOrPred, maybePred) {
      properties.push({ name, optionsOrGen, genOrPred, maybePred });
    },

    async run(onResult) {
      const results = [];
      for (const entry of properties) {
        const res = await forAll(entry.name, entry.optionsOrGen, entry.genOrPred, entry.maybePred);
        results.push(res);
        if (onResult) onResult(res);
      }
      return summarizeResults(suiteName, results);
    },
  };
}

export function summarizeResults(label, results) {
  const bugClasses = new Map();
  let totalTrials = 0;
  let passedCount = 0;
  let failedCount = 0;
  let totalDurationMs = 0;

  for (const r of results) {
    totalTrials += r.trialsExecuted;
    totalDurationMs += r.durationMs;
    if (r.passed) passedCount++;
    else failedCount++;

    const entry = bugClasses.get(r.bugClassId) || {
      bugClassId: r.bugClassId,
      properties: 0,
      passed: 0,
      failed: 0,
      trials: 0,
    };
    entry.properties++;
    if (r.passed) entry.passed++;
    else entry.failed++;
    entry.trials += r.trialsExecuted;
    bugClasses.set(r.bugClassId, entry);
  }

  return {
    label,
    passed: failedCount === 0,
    propertyCount: results.length,
    passedCount,
    failedCount,
    trialsExecuted: totalTrials,
    bugClassCount: bugClasses.size,
    bugClasses: Array.from(bugClasses.values()),
    failures: results.filter(r => !r.passed),
    results,
    durationMs: Number(totalDurationMs.toFixed(2)),
  };
}

export function formatFailure(failure) {
  return [
    `FAIL [${failure.bugClassId}] ${failure.name}`,
    `  seed=${failure.seed} (PBT_SEED=${failure.baseSeed}) trial=${failure.trialIndex + 1}/${failure.trialsRequested} shrinkSteps=${failure.shrinkSteps}`,
    `  counterexample (shrunk): ${formatValue(failure.shrunkCounterexample)}`,
    `  counterexample (initial): ${formatValue(failure.originalCounterexample)}`,
    `  error: ${failure.error}`,
  ].join('\n');
}

export async function runStandaloneSuite(suite, metaUrl) {
  const isEntry = metaUrl && process.argv[1] && pathToFileURL(process.argv[1]).href === metaUrl;
  if (!isEntry) return null;

  const summary = await suite.run((res) => {
    if (!res.passed) {
      console.error(formatFailure(res));
    }
  });

  console.log(
    `[PBT:${summary.label}] properties=${summary.passedCount}/${summary.propertyCount} ` +
    `bugClasses=${summary.bugClassCount} trials=${summary.trialsExecuted} ` +
    `duration=${summary.durationMs}ms seed=${getGlobalSeed()}`,
  );

  if (!summary.passed) {
    process.exitCode = 1;
  }
  return summary;
}
