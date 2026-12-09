/**
 * Isolated test environment bootstrap for property-based test suites.
 * MUST be imported as the very first import in every *.prop.mjs and run_all.mjs
 * so DB_PATH and LOG_DIR are configured before src/db.mjs or src/logger.mjs loads.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

if (!process.env.PBT_ALLOW_REAL_DB) {
  process.env.DB_PATH = process.env.PBT_DB_PATH || ':memory:';
}
if (!process.env.LOG_LEVEL) {
  process.env.LOG_LEVEL = process.env.PBT_LOG_LEVEL || 'error';
}

const tempLogDir = mkdtempSync(path.join(tmpdir(), 'xiyu-pbt-logs-'));
if (!process.env.LOG_DIR) {
  process.env.LOG_DIR = tempLogDir;
}

process.on('exit', () => {
  try {
    rmSync(tempLogDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of temp log directory on exit.
  }
});

let seq = 0;

export function nextTestSeq() {
  seq += 1;
  return seq;
}

/**
 * Creates a fresh account + companion pair in the isolated :memory: SQLite DB.
 */
export function createFixtureCompanion(dbModule, overrides = {}) {
  const n = nextTestSeq();
  const account = dbModule.createUserAccount({
    username: `pbt_user_${n}`,
    email: `pbt_${n}@example.invalid`,
    passwordHash: 'pbt_hash',
  });
  const companion = dbModule.createCompanionForAccount(account.id, {
    name: `小晴${n}`,
    age: 22,
    memory_enabled: 1,
    proactive_enabled: 1,
    attachment_style: 'secure',
    ...overrides,
  });
  if (overrides.safe_mode) {
    dbModule.patchCompanion(companion.id, { safe_mode: Number(overrides.safe_mode) ? 1 : 0 });
    return { account, companion: dbModule.getCompanionById(companion.id) };
  }
  return { account, companion };
}

/**
 * Brace-balanced extractor for testing unexported pure helpers without fragile comment anchors.
 */
export function extractBraceBlock(absOrRelPath, signatureRegex) {
  const src = readFileSync(absOrRelPath, 'utf8');
  const match = signatureRegex.exec(src);
  if (!match) {
    throw new Error(`Could not locate ${signatureRegex} in ${absOrRelPath}`);
  }
  const start = match.index;
  let parenDepth = 0;
  let startedBody = false;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inRegex = false;
  let inCharClass = false;
  let inLineComment = false;
  let inBlockComment = false;
  const templateStack = [];
  let prevSigCh = '';
  let prevWord = '';
  let curWord = '';
  const regexPrefixWords = new Set([
    'return', 'throw', 'case', 'typeof', 'void', 'delete',
    'in', 'instanceof', 'of', 'await', 'yield', 'new', 'else', 'do',
  ]);
  const isIdentChar = (c) => /[A-Za-z0-9_$]/.test(c);

  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        prevSigCh = '\n';
        curWord = '';
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inRegex) {
      if (ch === '\\') i++;
      else if (ch === '[') inCharClass = true;
      else if (ch === ']') inCharClass = false;
      else if (ch === '/' && !inCharClass) {
        inRegex = false;
        prevSigCh = '/';
        prevWord = '';
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') i++;
      else if (ch === "'") {
        inSingle = false;
        prevSigCh = "'";
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') i++;
      else if (ch === '"') {
        inDouble = false;
        prevSigCh = '"';
      }
      continue;
    }
    if (inTemplate) {
      if (ch === '\\') {
        i++;
      } else if (ch === '$' && next === '{') {
        templateStack.push(depth);
        depth++;
        inTemplate = false;
        i++;
        prevSigCh = '{';
        curWord = '';
      } else if (ch === '`') {
        inTemplate = false;
        prevSigCh = '`';
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      if (curWord) { prevWord = curWord; curWord = ''; }
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      if (curWord) { prevWord = curWord; curWord = ''; }
      i++;
      continue;
    }
    if (ch === '/') {
      const canBeRegex = !prevSigCh
        || '([{:;,=!&|?~^+-*<>%\n'.includes(prevSigCh)
        || regexPrefixWords.has(curWord || prevWord);
      if (canBeRegex) {
        inRegex = true;
        inCharClass = false;
        curWord = '';
        continue;
      }
    }
    if (ch === "'") { inSingle = true; curWord = ''; continue; }
    if (ch === '"') { inDouble = true; curWord = ''; continue; }
    if (ch === '`') { inTemplate = true; curWord = ''; continue; }

    if (isIdentChar(ch)) {
      curWord += ch;
      prevSigCh = ch;
    } else if (!/\s/.test(ch)) {
      if (curWord) { prevWord = curWord; curWord = ''; }
      else prevWord = '';
      prevSigCh = ch;
    } else if (curWord) {
      prevWord = curWord;
      curWord = '';
    }

    if (!startedBody) {
      if (ch === '(') parenDepth++;
      else if (ch === ')' && parenDepth > 0) parenDepth--;
      else if (ch === '{' && parenDepth === 0) {
        startedBody = true;
        depth = 1;
      }
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (templateStack.length > 0 && depth === templateStack[templateStack.length - 1]) {
        templateStack.pop();
        inTemplate = true;
        continue;
      }
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for ${signatureRegex}`);
}
