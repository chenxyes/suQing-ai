/**
 * Shared test harness for formal invariant proofs and counterexample witnesses.
 * Configures an isolated in-memory SQLite database before any src/ module import.
 */
import assert from 'node:assert/strict';

process.env.DB_PATH = ':memory:';
process.env.BEHAVIOR_ENABLED = 'true';
process.env.COALESCE_ENABLED = 'true';
process.env.COALESCE_WINDOW_MS = '25';
process.env.COALESCE_MAX_WAIT_MS = '80';

const results = [];
let seededDb = null;

export function assertCond(condition, message) {
  assert.ok(condition, message);
}

export async function ensureMemoryDb() {
  if (seededDb) return seededDb;
  const { getDb } = await import('../../src/db.mjs');
  const db = getDb();
  db.prepare(`INSERT OR IGNORE INTO users (id, wechat_user_id) VALUES (1, 'wx_inv_u1')`).run();
  db.prepare(
    `INSERT OR IGNORE INTO companions (id, user_id, bot_id, name, age, safe_mode) VALUES (1, 1, 'inv_bot1', '苏晴', 22, 0)`,
  ).run();
  db.prepare(
    `INSERT OR IGNORE INTO companions (id, user_id, bot_id, name, age, safe_mode) VALUES (2, 1, 'inv_bot2', '小晴', 16, 1)`,
  ).run();
  seededDb = db;
  return db;
}

export function recordProved(id, group, title, detail) {
  results.push({ id, group, status: 'PROVED', title, detail, counterexample: null });
}

export function recordRefuted(id, group, title, detail, counterexample) {
  results.push({ id, group, status: 'REFUTED', title, detail, counterexample });
}

export function recordError(id, group, title, error) {
  results.push({
    id,
    group,
    status: 'FAILED',
    title,
    detail: error?.stack || error?.message || String(error),
    counterexample: null,
  });
}

export async function runCheck(id, group, title, fn) {
  try {
    const out = await fn();
    if (out?.status === 'REFUTED') {
      recordRefuted(id, group, title, out.detail, out.counterexample);
    } else {
      recordProved(id, group, title, out?.detail || 'Verified');
    }
  } catch (err) {
    recordError(id, group, title, err);
  }
}

export function getResults() {
  return [...results];
}

export function formatAndSummarize() {
  let proved = 0;
  let refuted = 0;
  let failed = 0;
  for (const r of results) {
    if (r.status === 'PROVED') proved++;
    else if (r.status === 'REFUTED') refuted++;
    else failed++;
    const tag = r.status === 'PROVED'
      ? '[PROVED]'
      : r.status === 'REFUTED'
        ? '[REFUTED (COUNTEREXAMPLE)]'
        : '[FAILED]';
    console.log(`${tag} ${r.id} (${r.group}): ${r.title}`);
    console.log(`  detail: ${r.detail}`);
    if (r.counterexample) {
      console.log(`  witness: ${JSON.stringify(r.counterexample)}`);
    }
  }
  console.log(`\nSummary: total=${results.length} PROVED=${proved} REFUTED=${refuted} FAILED=${failed}`);
  return { total: results.length, proved, refuted, failed };
}
