/**
 * HTTP gzip 压缩、静态资源分级缓存头与 /api/wardrobe/catalog ETag/304 离线回归校验
 * 运行：node scripts/http_perf_check.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import express from 'express';

const tmpDir = mkdtempSync(join(tmpdir(), 'suqing-http-perf-'));
process.env.DB_PATH = join(tmpDir, 'test.db');
process.env.LOG_DIR = join(tmpDir, 'logs');
process.env.JWT_SECRET = 'test_http_perf_secret_0123456789';

let server = null;
let db = null;

function requestRaw(port, pathUrl, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathUrl,
      method: 'GET',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', ch => chunks.push(ch));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

try {
  const dbMod = await import('../src/db.mjs');
  const compMod = await import('../src/http_compression.mjs');
  const apiMod = await import('../src/api.mjs');

  db = dbMod.getDb();

  const app = express();
  app.use(compMod.createGzipMiddleware());
  app.use(express.static(join(process.cwd(), 'public'), { setHeaders: compMod.applyStaticCacheHeaders }));

  const bigJsonPayload = {
    ok: true,
    items: Array.from({ length: 120 }, (_, i) => ({
      id: i + 1,
      name: `PoseWear 测试服装-${i + 1}`,
      slot: 'full_outfit',
      desc: 'a repeatable long visual prompt string for gzip ratio testing in wardrobe payloads',
    })),
  };
  const bigJsonStr = JSON.stringify(bigJsonPayload);

  app.get('/api/test/big-json', (_req, res) => res.json(bigJsonPayload));
  app.get('/api/test/small-json', (_req, res) => res.json({ ok: true }));
  app.get('/api/test/binary', (_req, res) => {
    res.setHeader('Content-Type', 'image/png');
    res.send(Buffer.alloc(4096, 5));
  });
  app.get('/api/test/sse', (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data: {"ok":true,"msg":"' + 'x'.repeat(2048) + '"}\n\n');
  });
  app.get('/api/test/catalog', async (req, res) => {
    const cached = await apiMod.getCachedWardrobeCatalogResponse();
    res.setHeader('Cache-Control', 'private, max-age=60, must-revalidate');
    res.setHeader('ETag', cached.etag);
    res.setHeader('Vary', 'Accept-Encoding');
    const inm = String(req.headers['if-none-match'] || '').trim();
    if (inm === cached.etag) return res.status(304).end();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', String(cached.gzipBuf.length));
      return res.end(cached.gzipBuf);
    }
    res.setHeader('Content-Length', String(cached.jsonBuf.length));
    return res.end(cached.jsonBuf);
  });

  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  // 1) 大 JSON 响应自动 gzip 且压缩率显著
  const resBigGz = await requestRaw(port, '/api/test/big-json', { 'Accept-Encoding': 'gzip, deflate' });
  assert.equal(resBigGz.status, 200);
  assert.equal(resBigGz.headers['content-encoding'], 'gzip');
  assert.ok(String(resBigGz.headers.vary || '').toLowerCase().includes('accept-encoding'));
  assert.ok(resBigGz.body.length < Buffer.byteLength(bigJsonStr) * 0.25, 'gzip 体积应远小于原 JSON');
  assert.equal(gunzipSync(resBigGz.body).toString('utf8'), bigJsonStr);

  // 无 gzip 请求头时返回明文 JSON 且仍带 Vary
  const resBigPlain = await requestRaw(port, '/api/test/big-json', {});
  assert.equal(resBigPlain.status, 200);
  assert.equal(resBigPlain.headers['content-encoding'], undefined);
  assert.equal(resBigPlain.body.toString('utf8'), bigJsonStr);

  // 2) 小于 1KB / 二进制 PNG / SSE 不压缩
  const resSmall = await requestRaw(port, '/api/test/small-json', { 'Accept-Encoding': 'gzip' });
  assert.equal(resSmall.headers['content-encoding'], undefined);
  assert.deepEqual(JSON.parse(resSmall.body.toString('utf8')), { ok: true });

  const resBin = await requestRaw(port, '/api/test/binary', { 'Accept-Encoding': 'gzip' });
  assert.equal(resBin.headers['content-encoding'], undefined);
  assert.equal(resBin.body.length, 4096);

  const resSse = await requestRaw(port, '/api/test/sse', { 'Accept-Encoding': 'gzip' });
  assert.equal(resSse.headers['content-encoding'], undefined);

  // 3) express.static 流式 gzip + 分级 Cache-Control + Range 跳过压缩
  const resJs = await requestRaw(port, '/app/dashboard.js?v=54', { 'Accept-Encoding': 'gzip' });
  assert.equal(resJs.status, 200);
  assert.equal(resJs.headers['content-encoding'], 'gzip');
  assert.equal(resJs.headers['cache-control'], 'public, max-age=604800');
  const expectedJs = readFileSync(join(process.cwd(), 'public/app/dashboard.js'));
  assert.equal(Buffer.compare(gunzipSync(resJs.body), expectedJs), 0, '解压后的 dashboard.js 应逐字节一致');

  const resVendor = await requestRaw(port, '/vendor/lucide.min.js', { 'Accept-Encoding': 'gzip' });
  assert.equal(resVendor.status, 200);
  assert.equal(resVendor.headers['content-encoding'], 'gzip');
  assert.equal(resVendor.headers['cache-control'], 'public, max-age=604800, immutable');

  const resHtml = await requestRaw(port, '/app/wardrobe.html', { 'Accept-Encoding': 'gzip' });
  assert.equal(resHtml.status, 200);
  assert.equal(resHtml.headers['content-encoding'], 'gzip');
  assert.equal(resHtml.headers['cache-control'], 'no-cache');

  const resRange = await requestRaw(port, '/app/dashboard.js?v=54', { 'Accept-Encoding': 'gzip', Range: 'bytes=0-63' });
  assert.equal(resRange.status, 206);
  assert.equal(resRange.headers['content-encoding'], undefined, '206 Range 响应不得加 Content-Encoding: gzip');

  // 4) /api/wardrobe/catalog ETag + 304 + 数据库变更失效
  const cat1 = await requestRaw(port, '/api/test/catalog', { 'Accept-Encoding': 'gzip' });
  assert.equal(cat1.status, 200);
  assert.equal(cat1.headers['content-encoding'], 'gzip');
  assert.ok(String(cat1.headers.etag || '').startsWith('"cat-'));
  const parsedCat1 = JSON.parse(gunzipSync(cat1.body).toString('utf8'));
  assert.equal(parsedCat1.ok, true);
  assert.ok(Array.isArray(parsedCat1.data?.outfitPresets));

  const cat304 = await requestRaw(port, '/api/test/catalog', {
    'Accept-Encoding': 'gzip',
    'If-None-Match': cat1.headers.etag,
  });
  assert.equal(cat304.status, 304);
  assert.equal(cat304.body.length, 0);

  dbMod.createCustomOutfitPreset({
    id: 'pw_cos_PERF-9001',
    slot: 'full_outfit',
    category: '整套穿搭',
    name: '缓存失效测试装',
    visualPrompt: 'perf etag test dress',
    imageRef: 'r2://presets/posewear/costumes/PERF-9001.webp',
    publicUrl: 'https://assets.example.com/presets/posewear/costumes/PERF-9001.webp',
  });
  const catAfter = await requestRaw(port, '/api/test/catalog', {
    'Accept-Encoding': 'gzip',
    'If-None-Match': cat1.headers.etag,
  });
  assert.equal(catAfter.status, 200, '目录写入新预设后 ETag 应立即失效并返回 200');
  assert.notEqual(catAfter.headers.etag, cat1.headers.etag);

  console.log('✅ http_perf_check passed (gzip streaming/JSON, static tiered Cache-Control, Range/SSE exclusion & catalog ETag/304 all green)');
} finally {
  server?.closeAllConnections?.();
  server?.close();
  db?.close();
  rmSync(tmpDir, { recursive: true, force: true });
}
