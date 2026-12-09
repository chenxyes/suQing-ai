/**
 * Shared test harness utilities for offline CI and smoke scripts.
 */
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(new URL('../..', import.meta.url).pathname);

/**
 * Create an isolated temp directory and configure DB_PATH / LOG_DIR / LOG_LEVEL before importing src/db.mjs.
 */
export function createTempEnv(prefix = 'suqing-test-', extraEnv = {}) {
  const tmpDir = mkdtempSync(path.join(tmpdir(), prefix));
  process.env.DB_PATH = path.join(tmpDir, 'test.db');
  process.env.LOG_DIR = path.join(tmpDir, 'logs');
  process.env.LOG_LEVEL = 'error';
  for (const [k, v] of Object.entries(extraEnv)) {
    process.env[k] = v;
  }
  const cleanup = () => { rmSync(tmpDir, { recursive: true, force: true }); };
  return { tmpDir, dbPath: process.env.DB_PATH, cleanup };
}

/**
 * Create a temp DB environment, import src/db.mjs, and optionally seed a user/companion row.
 */
export async function setupTempDb(prefix = 'suqing-test-', {
  extraEnv = {},
  foreignKeys = false,
  user = null,
  companion = null,
} = {}) {
  const env = createTempEnv(prefix, extraEnv);
  const database = await import('../../src/db.mjs');
  const db = database.getDb();
  if (!foreignKeys) db.pragma('foreign_keys = OFF');
  if (user) {
    const uid = user.id ?? 1;
    const wx = user.wechat_user_id ?? `wxu_${uid}`;
    db.prepare('INSERT INTO users (id, wechat_user_id) VALUES (?, ?)').run(uid, wx);
  }
  let seededCompanion = null;
  if (companion) {
    const cid = companion.id ?? 1;
    const uid = companion.user_id ?? user?.id ?? 1;
    const botId = companion.bot_id ?? 'bot1';
    const name = companion.name ?? '苏晴';
    const cols = ['id', 'user_id', 'bot_id', 'name', ...Object.keys(companion).filter(k => !['id', 'user_id', 'bot_id', 'name'].includes(k))];
    const vals = [cid, uid, botId, name, ...cols.slice(4).map(k => companion[k])];
    db.prepare(`INSERT INTO companions (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...vals);
    seededCompanion = database.getCompanionById(cid);
  }
  return {
    ...env,
    database,
    db,
    companion: seededCompanion,
    cleanup() {
      try { db.close(); } catch {}
      env.cleanup();
    },
  };
}

/**
 * Load an ES module under vm.SourceTextModule with synthetic dependency stubs.
 */
export async function loadVmModule(relPath, stubs = {}, globals = {}) {
  const absPath = path.resolve(ROOT, relPath);
  const context = vm.createContext({
    console, Date, Math, Set, Map, Number, String, Array, Object, JSON, RegExp, Error, Promise, URL,
    setTimeout, clearTimeout, Buffer, process,
    ...globals,
  });
  const source = readFileSync(absPath, 'utf8');
  const mod = new vm.SourceTextModule(source, { context, identifier: absPath });
  await mod.link(async (spec) => {
    const stub = typeof stubs === 'function' ? stubs(spec) : stubs[spec];
    if (stub) {
      return new vm.SyntheticModule(Object.keys(stub), function () {
        for (const [k, v] of Object.entries(stub)) this.setExport(k, v);
      }, { context });
    }
    const target = spec.startsWith('.') ? path.resolve(path.dirname(absPath), spec) : spec;
    const realMod = await import(target);
    return new vm.SyntheticModule(Object.keys(realMod), function () {
      for (const [k, v] of Object.entries(realMod)) this.setExport(k, v);
    }, { context });
  });
  await mod.evaluate();
  return mod.namespace;
}

/**
 * Start an ephemeral HTTP server on 127.0.0.1 with JSON body parsing.
 */
export async function startMockHttpServer(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      req.rawBody = Buffer.concat(chunks).toString('utf8');
      try { req.jsonBody = req.rawBody ? JSON.parse(req.rawBody) : null; } catch { req.jsonBody = null; }
      try {
        await handler(req, res);
      } catch (e) {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e?.message || String(e) }));
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

/**
 * Minimal counter-based assertion helper for check/smoke scripts.
 */
export function createCheckRunner(label) {
  let pass = 0;
  let fail = 0;
  const ok = (cond, name) => {
    if (cond) { pass++; return true; }
    fail++;
    console.error(`  ✗ ${name}`);
    return false;
  };
  const check = (name, cond) => ok(cond, name);
  const finish = (cleanupFn) => {
    console.log(`\n${label}: ${pass} passed, ${fail} failed`);
    if (cleanupFn) try { cleanupFn(); } catch {}
    process.exit(fail ? 1 : 0);
  };
  return { ok, check, finish, counts: () => ({ pass, fail }) };
}
