/**
 * Run every command declared in .github/workflows/ci.yml locally before pushing.
 * Usage:
 *   npm run check:ci              # fail-fast on first failing step
 *   node scripts/run_ci_local.mjs --continue   # run all steps and list all failures
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const CI_FILE = resolve(ROOT, '.github/workflows/ci.yml');
const SKIP_PREFIXES = ['npm ci', 'sudo '];

/**
 * Extract shell commands from .github/workflows/ci.yml `run:` blocks in order.
 */
export function extractCiCommands(ymlSource) {
  const lines = ymlSource.split(/\r?\n/);
  const cmds = [];
  let i = 0;
  while (i < lines.length) {
    const match = /^(\s*)run:\s*(.*)$/.exec(lines[i]);
    if (!match) {
      i += 1;
      continue;
    }
    const baseIndent = match[1].length;
    const inlineVal = match[2].trim();
    if (inlineVal !== '|') {
      if (inlineVal && !SKIP_PREFIXES.some(p => inlineVal.startsWith(p))) {
        cmds.push(inlineVal);
      }
      i += 1;
      continue;
    }
    i += 1;
    while (i < lines.length) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('#')) {
        i += 1;
        continue;
      }
      const curIndent = lines[i].length - lines[i].trimStart().length;
      if (curIndent <= baseIndent) break;
      if (!SKIP_PREFIXES.some(p => trimmed.startsWith(p))) {
        cmds.push(trimmed);
      }
      i += 1;
    }
  }
  return cmds;
}

function main() {
  const args = new Set(process.argv.slice(2));
  const keepGoing = args.has('--continue');
  const yml = readFileSync(CI_FILE, 'utf8');
  const cmds = extractCiCommands(yml);
  const total = cmds.length;
  const failures = [];

  for (let idx = 0; idx < total; idx += 1) {
    const cmd = cmds[idx];
    const label = `[${idx + 1}/${total}] ${cmd}`;
    const res = spawnSync(cmd, {
      cwd: ROOT,
      shell: true,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
    if (res.status !== 0) {
      const outcome = res.signal ? `signal=${res.signal}` : `exit=${res.status}`;
      console.error(`FAIL ${label} (${outcome})`);
      const combined = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
      if (combined) {
        console.error(combined.split('\n').slice(-40).join('\n'));
      }
      failures.push({ index: idx + 1, cmd, outcome });
      if (!keepGoing) {
        process.exit(res.status || 1);
      }
    } else {
      console.log(`PASS ${label}`);
    }
  }

  console.log(`\nCI local gate: ${total - failures.length}/${total} passed, ${failures.length} failed.`);
  if (failures.length > 0) {
    for (const f of failures) {
      console.error(`  - [${f.index}] (${f.outcome}) ${f.cmd}`);
    }
    process.exit(1);
  }
}

main();
