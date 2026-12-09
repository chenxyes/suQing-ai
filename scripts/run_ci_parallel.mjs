#!/usr/bin/env node
/**
 * Parallel CI Runner — executes all CI checks defined in .github/workflows/ci.yml
 * using a bounded worker pool with isolated per-task DB_PATH / LOG_DIR temp dirs.
 *
 * Usage:
 *   node scripts/run_ci_parallel.mjs [--concurrency=8] [--sequential] [--compare] [--json] [--skip-lint]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CI_YML_PATH = path.join(ROOT, '.github/workflows/ci.yml');
const PKG_PATH = path.join(ROOT, 'package.json');

const argv = process.argv.slice(2);
const sequentialMode = argv.includes('--sequential');
const compareMode = argv.includes('--compare');
const jsonMode = argv.includes('--json');
const skipLint = argv.includes('--skip-lint');
const concArg = argv.find(a => a.startsWith('--concurrency='));
const DEFAULT_CONCURRENCY = Math.min(8, Math.max(2, os.cpus().length || 4));
const CONCURRENCY = Math.max(1, Number(concArg?.split('=')[1]) || DEFAULT_CONCURRENCY);

function collectMjsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectMjsFiles(full, out);
    } else if (ent.isFile() && ent.name.endsWith('.mjs')) {
      out.push(path.relative(ROOT, full));
    }
  }
  return out;
}

function splitAndCommands(cmdLine) {
  return cmdLine.split(/\s*&&\s*/).map(s => s.trim()).filter(Boolean);
}

function parseSingleCommand(cmdStr, pkgScripts) {
  const clean = cmdStr.replace(/\s+#.*$/, '').trim();
  if (!clean) return [];

  // Ignore CI setup commands
  if (/^(sudo\s+apt|npm\s+ci\b)/.test(clean)) return [];

  // Handle `find src scripts -name '*.mjs' -exec node --check {} \;`
  if (clean.includes('node --check')) {
    return [{ type: 'syntax-check', name: 'syntax: node --check (src + scripts)' }];
  }

  // Expand `npm run <name>`
  const npmMatch = clean.match(/^npm\s+run\s+([^\s]+)$/);
  if (npmMatch) {
    const scriptName = npmMatch[1];
    if (skipLint && scriptName === 'lint') return [];
    const scriptBody = pkgScripts[scriptName];
    if (!scriptBody) {
      throw new Error(`Unknown npm script referenced in ci.yml: ${scriptName}`);
    }
    const parts = splitAndCommands(scriptBody);
    return parts.flatMap((part) => parseSingleCommand(part, pkgScripts));
  }

  // Handle `eslint ...`
  if (clean.startsWith('eslint ')) {
    if (skipLint) return [];
    const parts = clean.split(/\s+/);
    return [{
      type: 'exec',
      name: clean,
      cmd: process.execPath,
      args: [path.join(ROOT, 'node_modules/eslint/bin/eslint.js'), ...parts.slice(1)],
      env: {},
    }];
  }

  // Handle `bash -n <script>`
  if (clean.startsWith('bash -n ')) {
    const parts = clean.split(/\s+/);
    return [{
      type: 'exec',
      name: clean,
      cmd: 'bash',
      args: parts.slice(1),
      env: {},
    }];
  }

  // Handle `[ENV=VAL ...] node [--flag ...] scripts/...`
  const tokens = clean.split(/\s+/);
  const env = {};
  let idx = 0;
  while (idx < tokens.length && /^[A-Z_][A-Z0-9_]*=/.test(tokens[idx])) {
    const eq = tokens[idx].indexOf('=');
    env[tokens[idx].slice(0, eq)] = tokens[idx].slice(eq + 1);
    idx++;
  }
  if (tokens[idx] === 'node') {
    const nodeArgs = tokens.slice(idx + 1);
    const envPrefix = Object.keys(env).length
      ? `${Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ')} `
      : '';
    return [{
      type: 'exec',
      name: `${envPrefix}node ${nodeArgs.join(' ')}`,
      cmd: process.execPath,
      args: nodeArgs,
      env,
    }];
  }

  return [];
}

export function loadCiTasks() {
  const ciText = fs.readFileSync(CI_YML_PATH, 'utf8');
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  const pkgScripts = pkg.scripts || {};
  const lines = ciText.split(/\r?\n/);

  const rawCommands = [];
  let inBlock = false;
  let blockIndent = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (inBlock) {
      const indent = line.search(/\S/);
      if (indent > blockIndent) {
        for (const part of splitAndCommands(trimmed)) {
          rawCommands.push(part);
        }
        continue;
      }
      inBlock = false;
    }

    const runBlockMatch = line.match(/^(\s*)(?:-\s+)?run:\s*\|\s*$/);
    if (runBlockMatch) {
      inBlock = true;
      blockIndent = runBlockMatch[1].length;
      continue;
    }

    const runInlineMatch = line.match(/^\s*(?:-\s+)?run:\s*(.+)$/);
    if (runInlineMatch) {
      for (const part of splitAndCommands(runInlineMatch[1].trim())) {
        rawCommands.push(part);
      }
    }
  }

  const tasks = [];
  for (const cmd of rawCommands) {
    for (const parsed of parseSingleCommand(cmd, pkgScripts)) {
      if (parsed.type === 'syntax-check') {
        const files = [
          ...collectMjsFiles(path.join(ROOT, 'src')),
          ...collectMjsFiles(path.join(ROOT, 'scripts')),
        ].sort();
        tasks.push({
          type: 'syntax-batch',
          name: `node --check (${files.length} .mjs files)`,
          files,
        });
      } else {
        tasks.push(parsed);
      }
    }
  }
  return tasks;
}

function spawnAsync(cmd, args, env) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', err => {
      resolve({ code: 1, stdout, stderr: `${stderr}\n${err.message}`.trim() });
    });
    child.on('close', code => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function runSyntaxBatch(files, concurrency) {
  const t0 = performance.now();
  let idx = 0;
  const failures = [];
  async function worker() {
    while (true) {
      const i = idx++;
      if (i >= files.length) break;
      const file = files[i];
      const res = await spawnAsync(process.execPath, ['--check', file], process.env);
      if (res.code !== 0) {
        failures.push({ file, stderr: res.stderr || res.stdout });
      }
    }
  }
  const n = Math.min(concurrency, files.length || 1);
  await Promise.all(Array.from({ length: n }, worker));
  const durationMs = performance.now() - t0;
  return {
    name: `node --check (${files.length} .mjs files)`,
    passed: failures.length === 0,
    code: failures.length === 0 ? 0 : 1,
    durationMs: Number(durationMs.toFixed(1)),
    output: failures.map(f => `${f.file}: ${f.stderr}`).join('\n'),
  };
}

async function runSingleTask(task, tmpRoot, concurrency) {
  if (task.type === 'syntax-batch') {
    return runSyntaxBatch(task.files, concurrency);
  }
  const taskTmp = fs.mkdtempSync(path.join(tmpRoot, 'ci-task-'));
  const t0 = performance.now();
  try {
    const env = {
      ...process.env,
      DB_PATH: task.env.DB_PATH || path.join(taskTmp, 'ci.db'),
      LOG_DIR: task.env.LOG_DIR || path.join(taskTmp, 'logs'),
      ...task.env,
    };
    const res = await spawnAsync(task.cmd, task.args, env);
    const durationMs = performance.now() - t0;
    return {
      name: task.name,
      passed: res.code === 0,
      code: res.code,
      durationMs: Number(durationMs.toFixed(1)),
      output: res.code === 0 ? '' : `${res.stderr}\n${res.stdout}`.trim(),
    };
  } finally {
    fs.rmSync(taskTmp, { recursive: true, force: true });
  }
}

const HEAVY_TASK_PRIORITY = new Map([
  ['node scripts/reply_review_check.mjs', 100],
  ['node scripts/phase4_assets_check.mjs', 95],
  ['node scripts/wardrobe_tryon_check.mjs', 90],
  ['eslint src scripts index.mjs', 85],
  ['node scripts/deploy_release_check.mjs', 80],
  ['node scripts/memory_synthetic_audit_check.mjs', 75],
  ['node scripts/persona_memory_transfer_check.mjs', 70],
  ['node scripts/persona_transfer_cli_review_check.mjs', 65],
  ['node scripts/behavior_playground_check.mjs', 60],
  ['node scripts/memory_vector_backfill_check.mjs', 55],
  ['node scripts/chat_response_check.mjs', 50],
  ['node scripts/photo_planner_prompt_smoke.mjs', 45],
  ['node scripts/custom_provider_check.mjs', 40],
]);

function taskPriority(task) {
  if (task.type === 'syntax-batch') return 42;
  return HEAVY_TASK_PRIORITY.get(task.name) || 0;
}

async function runSuite(tasks, concurrency) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'suqing-ci-pool-'));
  const results = new Array(tasks.length);
  const t0 = performance.now();

  try {
    if (concurrency <= 1) {
      for (let i = 0; i < tasks.length; i++) {
        results[i] = await runSingleTask(tasks[i], tmpRoot, 1);
      }
    } else {
      const order = tasks.map((_, idx) => idx).sort((a, b) => taskPriority(tasks[b]) - taskPriority(tasks[a]));
      let nextPos = 0;
      async function worker() {
        while (true) {
          const pos = nextPos++;
          if (pos >= order.length) break;
          const idx = order[pos];
          const task = tasks[idx];
          const subConc = task.type === 'syntax-batch' ? Math.max(2, Math.ceil(concurrency / 2)) : 1;
          results[idx] = await runSingleTask(task, tmpRoot, subConc);
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const wallMs = Number((performance.now() - t0).toFixed(1));
  const passed = results.filter(r => r.passed).length;
  const failed = results.length - passed;
  const sumTaskMs = Number(results.reduce((s, r) => s + r.durationMs, 0).toFixed(1));
  return {
    concurrency,
    total: results.length,
    passed,
    failed,
    wallMs,
    sumTaskMs,
    results,
  };
}

function printSummary(label, summary) {
  console.log(`\n=== ${label} (concurrency=${summary.concurrency}, tasks=${summary.total}) ===`);
  for (const r of summary.results) {
    const tag = r.passed ? 'PASS' : 'FAIL';
    console.log(`  [${tag}] ${String(r.durationMs).padStart(8)} ms  ${r.name}`);
    if (!r.passed && r.output) {
      const indented = r.output.split('\n').slice(0, 25).map(l => `         ${l}`).join('\n');
      console.log(indented);
    }
  }
  const top5 = [...summary.results].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5);
  console.log('\nTop 5 slowest tasks:');
  for (const r of top5) {
    console.log(`  ${String(r.durationMs).padStart(8)} ms  ${r.name}`);
  }
  console.log(
    `\nSummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed`
    + ` | wall=${(summary.wallMs / 1000).toFixed(2)}s (sum=${(summary.sumTaskMs / 1000).toFixed(2)}s)`,
  );
}

const mainUrl = pathToFileURL(path.resolve(process.argv[1] || '')).href;
if (import.meta.url === mainUrl) {
  const tasks = loadCiTasks();
  if (compareMode) {
    const seq = await runSuite(tasks, 1);
    const par = await runSuite(tasks, CONCURRENCY);
    const speedup = par.wallMs > 0 ? Number((seq.wallMs / par.wallMs).toFixed(2)) : 0;
    if (jsonMode) {
      console.log(JSON.stringify({ sequential: seq, parallel: par, speedup }, null, 2));
    } else {
      printSummary('Sequential CI', seq);
      printSummary('Parallel CI', par);
      console.log(`\nCI Parallel Speedup: ${speedup}x (${(seq.wallMs / 1000).toFixed(2)}s -> ${(par.wallMs / 1000).toFixed(2)}s)`);
    }
    process.exit(seq.failed || par.failed ? 1 : 0);
  } else {
    const conc = sequentialMode ? 1 : CONCURRENCY;
    const summary = await runSuite(tasks, conc);
    if (jsonMode) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      printSummary(sequentialMode ? 'Sequential CI' : 'Parallel CI', summary);
    }
    process.exit(summary.failed ? 1 : 0);
  }
}
