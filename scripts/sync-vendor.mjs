#!/usr/bin/env node
/**
 * Sync pinned frontend vendor bundles from node_modules into public/vendor/.
 * Keeps runtime Docker image (npm ci --omit=dev) independent of devDependencies
 * and eliminates runtime unpkg/CDN unpinned fetches.
 */
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dstDir = path.join(ROOT, 'public/vendor');
mkdirSync(dstDir, { recursive: true });

const assets = [
  {
    pkgName: 'lucide',
    srcRel: 'node_modules/lucide/dist/umd/lucide.min.js',
    dstName: 'lucide.min.js',
  },
  {
    pkgName: '@google/model-viewer',
    srcRel: 'node_modules/@google/model-viewer/dist/model-viewer.min.js',
    dstName: 'model-viewer.min.js',
  },
];

for (const item of assets) {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'node_modules', item.pkgName, 'package.json'), 'utf8'));
  const src = path.join(ROOT, item.srcRel);
  const dst = path.join(dstDir, item.dstName);
  copyFileSync(src, dst);
  console.log(`[sync-vendor] copied ${item.pkgName}@${pkg.version} -> public/vendor/${item.dstName}`);
}
