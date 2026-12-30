import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import { Linter } from 'eslint';

const root = fileURLToPath(new URL('../src/', import.meta.url));
const linter = new Linter();
const forbidden = /\.\s*get(?:Hours|Minutes|FullYear|Month|Date)\s*\(\s*\)|\blocalDateString\b/g;

function scan(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) {
      scan(file);
      continue;
    }
    if (!file.endsWith('.mjs') || file === join(root, 'utils/time.mjs')) continue;
    const source = readFileSync(file, 'utf8');
    const errors = linter.verify(source, {}, { filename: 'module.mjs', allowInlineConfig: false });
    if (errors.some(e => e.fatal)) throw new Error(file + ': ' + errors[0].message);
    const code = linter.getSourceCode().getText();
    let start = 0;
    let stripped = '';
    for (const { range: [from, to] } of linter.getSourceCode().getAllComments()) {
      stripped += code.slice(start, from) + code.slice(from, to).replace(/[^\n]/g, ' ');
      start = to;
    }
    stripped += code.slice(start);
    for (const hit of stripped.matchAll(forbidden)) {
      console.error(relative(process.cwd(), file), stripped.slice(0, hit.index).split('\n').length, hit[0]);
      process.exitCode = 1;
    }
  }
}
scan(root);
