/**
 * 衣橱 3D 旋转展示回归测试（Option 3：Veo 360° 环拍 + Flow MP4 直传 + .glb 真 3D 模型 + Colab Pro Notebook）
 *
 * 运行：node scripts/wardrobe_3d_check.mjs
 */
process.env.DB_PATH = '/tmp/wardrobe_3d_check.db';
process.env.LOG_DIR = '/tmp/wardrobe_3d_logs';
process.env.LOG_LEVEL = 'error';
const VISUAL_TEST_ROOT = '/tmp/wardrobe_3d_visuals';
process.env.PHOTO_VISUAL_IDENTITY_DIR = VISUAL_TEST_ROOT;

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

for (const suf of ['', '-wal', '-shm']) {
  try { unlinkSync(process.env.DB_PATH + suf); } catch {}
}

rmSync(VISUAL_TEST_ROOT, { recursive: true, force: true });
mkdirSync(VISUAL_TEST_ROOT, { recursive: true });

const {
  getDb,
  createCompanion,
  createWardrobeItem,
  getWardrobeItem,
  updateWardrobeItem,
} = await import('../src/db.mjs');
const { mimeFromFilename } = await import('../src/storage.mjs');
const {
  buildTurntablePrompt,
  cleanupItem3dAssetsQuietly,
  clearWardrobe3dAsset,
  generateVeoTurntableVideo,
  getProxyUrlFor,
  getVeoConfig,
  MAX_3D_ASSET_BYTES,
  saveWardrobe3dModel,
  saveWardrobeTurntableVideo,
  validate3dModelBuffer,
  validateGlbBuffer,
  validateSplatBuffer,
  validateVideoBuffer,
} = await import('../src/wardrobe_3d.mjs');

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.error(`  ✗ ${name}: ${e.message}`);
  }
}

function makeFakeMp4(size = 2048) {
  const buf = Buffer.alloc(size, 0x11);
  buf.writeUInt32BE(24, 0);
  buf.write('ftypisom', 4, 'ascii');
  return buf;
}

function makeFakeWebm(size = 2048) {
  const buf = Buffer.alloc(size, 0x22);
  buf[0] = 0x1A;
  buf[1] = 0x45;
  buf[2] = 0xDF;
  buf[3] = 0xA3;
  return buf;
}

function makeFakeGlb(version = 2, size = 128) {
  const buf = Buffer.alloc(size, 0);
  buf.write('glTF', 0, 'ascii');
  buf.writeUInt32LE(version, 4);
  buf.writeUInt32LE(size, 8);
  return buf;
}

function makeFakeSplat(splatCount = 16) {
  const buf = Buffer.alloc(splatCount * 32, 0);
  for (let i = 0; i < splatCount; i++) {
    const off = i * 32;
    buf.writeFloatLE((i - splatCount / 2) * 0.05, off);
    buf.writeFloatLE(0.1, off + 4);
    buf.writeFloatLE(0.2, off + 8);
    buf.writeFloatLE(0.02, off + 12);
    buf.writeFloatLE(0.02, off + 16);
    buf.writeFloatLE(0.02, off + 20);
    buf[off + 24] = 220;
    buf[off + 25] = 180;
    buf[off + 26] = 190;
    buf[off + 27] = 240;
    buf[off + 28] = 255;
    buf[off + 29] = 128;
    buf[off + 30] = 128;
    buf[off + 31] = 128;
  }
  return buf;
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
getDb();
const comp = createCompanion('wx_wardrobe_3d', 'bot_w3d', {
  name: '苏晴',
  gender: 'female',
  personality: '温柔活泼',
});

await test('storage mimeFromFilename supports mp4, webm, glb, splat', () => {
  assert.equal(mimeFromFilename('turntable.mp4'), 'video/mp4');
  assert.equal(mimeFromFilename('clip.WEBM'), 'video/webm');
  assert.equal(mimeFromFilename('dress_mesh.glb'), 'model/gltf-binary');
  assert.equal(mimeFromFilename('suqing_portrait.splat'), 'application/octet-stream');
  assert.equal(mimeFromFilename('photo.png'), 'image/png');
});

await test('validateVideoBuffer accepts MP4/WebM and rejects invalid or oversized', () => {
  assert.deepEqual(validateVideoBuffer(makeFakeMp4()), { ok: true, ext: 'mp4', mime: 'video/mp4' });
  assert.deepEqual(validateVideoBuffer(makeFakeWebm()), { ok: true, ext: 'webm', mime: 'video/webm' });
  assert.equal(validateVideoBuffer(Buffer.alloc(2048, 0xff)).ok, false);
  assert.equal(validateVideoBuffer(Buffer.alloc(100, 0x00)).ok, false);
  const tooBig = Buffer.allocUnsafe(MAX_3D_ASSET_BYTES + 16);
  tooBig.write('ftyp', 4, 'ascii');
  assert.equal(validateVideoBuffer(tooBig).ok, false);
});

await test('validateGlbBuffer accepts glTF v2 and rejects v1/random bytes', () => {
  assert.deepEqual(validateGlbBuffer(makeFakeGlb(2)), { ok: true, ext: 'glb', mime: 'model/gltf-binary' });
  assert.equal(validateGlbBuffer(makeFakeGlb(1)).ok, false);
  assert.equal(validateGlbBuffer(Buffer.alloc(128, 0x33)).ok, false);
  assert.equal(validateGlbBuffer(makeFakeGlb(2, 16)).ok, false);
});

await test('validateSplatBuffer & validate3dModelBuffer validate 32-byte .splat and reject invalid inputs', () => {
  const goodSplat = makeFakeSplat(16);
  const res = validateSplatBuffer(goodSplat);
  assert.equal(res.ok, true);
  assert.equal(res.ext, 'splat');
  assert.equal(res.splatCount, 16);
  assert.equal(validate3dModelBuffer(goodSplat, 'look.splat').ext, 'splat');
  assert.equal(validate3dModelBuffer(makeFakeGlb(2), 'dress.glb').ext, 'glb');

  // 非 32 倍数或小文件报错
  assert.equal(validateSplatBuffer(Buffer.alloc(321, 0)).ok, false);
  assert.equal(validateSplatBuffer(Buffer.alloc(160, 0)).ok, false);

  // NaN / 负缩放应拒绝
  const badNan = makeFakeSplat(16);
  badNan.writeFloatLE(Number.NaN, 0);
  assert.equal(validateSplatBuffer(badNan).ok, false);

  const badNegScale = makeFakeSplat(16);
  badNegScale.writeFloatLE(-0.1, 12);
  assert.equal(validateSplatBuffer(badNegScale).ok, false);
});

await test('companion_wardrobe 3D columns persist & allow explicit null clear', () => {
  const item = createWardrobeItem({
    companionId: comp.id,
    slot: 'bottom_or_dress',
    category: '连衣裙',
    name: '酒红丝绒短裙',
    visualPrompt: 'burgundy velvet mini dress',
    turntableVideoPath: '/tmp/t.mp4',
    turntablePublicUrl: 'https://assets.example.com/t.mp4',
    model3dPath: '/tmp/m.glb',
    model3dPublicUrl: 'https://assets.example.com/m.glb',
    status: 'wearing',
  });
  assert.equal(item.turntable_video_path, '/tmp/t.mp4');
  assert.equal(item.turntable_public_url, 'https://assets.example.com/t.mp4');
  assert.equal(item.model_3d_path, '/tmp/m.glb');
  assert.equal(item.model_3d_public_url, 'https://assets.example.com/m.glb');

  const cleared = updateWardrobeItem(comp.id, item.id, {
    turntableVideoPath: null,
    turntablePublicUrl: null,
    model3dPath: null,
    model3dPublicUrl: null,
  });
  assert.equal(cleared.turntable_video_path, null);
  assert.equal(cleared.turntable_public_url, null);
  assert.equal(cleared.model_3d_path, null);
  assert.equal(cleared.model_3d_public_url, null);
});

await test('generateVeoTurntableVideo executes predictLongRunning -> poll -> download', async () => {
  const calls = [];
  let pollCount = 0;
  const fakeMp4 = makeFakeMp4(4096);

  const mockFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method, key: init.headers?.['x-goog-api-key'] });
    if (String(url).includes(':predictLongRunning')) {
      const body = JSON.parse(init.body);
      assert.ok(body.instances?.[0]?.image?.bytesBase64Encoded);
      assert.equal(body.parameters?.aspectRatio, '9:16');
      return new Response(JSON.stringify({ name: 'models/veo-3.1-generate-preview/operations/op-123' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (String(url).includes('/operations/op-123')) {
      pollCount++;
      if (pollCount < 2) {
        return new Response(JSON.stringify({ name: 'models/veo-3.1-generate-preview/operations/op-123', done: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        name: 'models/veo-3.1-generate-preview/operations/op-123',
        done: true,
        response: {
          generateVideoResponse: {
            generatedSamples: [{ video: { uri: 'https://generativelanguage.googleapis.com/download/op-123.mp4' } }],
          },
        },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (String(url).includes('/download/op-123.mp4')) {
      return new Response(fakeMp4, { status: 200, headers: { 'content-type': 'video/mp4' } });
    }
    throw new Error(`unexpected URL: ${url}`);
  };

  const out = await generateVeoTurntableVideo(
    Buffer.alloc(256, 0xaa),
    'image/jpeg',
    buildTurntablePrompt({ name: '奶油针织开衫' }, comp),
    {
      config: {
        configured: true,
        apiKey: 'fake-key-for-unit-test',
        model: 'veo-3.1-generate-preview',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      },
      fetchImpl: mockFetch,
      sleepFn: async () => {},
      pollIntervalMs: 1,
    },
  );
  assert.equal(out.ext, 'mp4');
  assert.equal(out.mime, 'video/mp4');
  assert.equal(out.buffer.length, 4096);
  assert.equal(pollCount, 2);
  assert.equal(calls.every(c => c.key === 'fake-key-for-unit-test'), true);
});

await test('generateVeoTurntableVideo rejects cleanly when unconfigured', async () => {
  await assert.rejects(
    () => generateVeoTurntableVideo(Buffer.alloc(256, 0xaa), 'image/jpeg', 'test', {
      config: { configured: false, apiKey: '', model: 'veo', baseUrl: 'https://example.com' },
    }),
    /尚未配置 Gemini \/ Veo API Key/,
  );
  const envSnapshot = getVeoConfig();
  assert.equal(typeof envSnapshot.model, 'string');
});

await test('getProxyUrlFor resolves HTTPS_PROXY / HTTP_PROXY and honors NO_PROXY', () => {
  const env = {
    HTTPS_PROXY: 'http://127.0.0.1:7897',
    HTTP_PROXY: 'http://127.0.0.1:7897',
    NO_PROXY: 'localhost,127.0.0.1,.internal.local',
  };
  assert.equal(getProxyUrlFor('https://generativelanguage.googleapis.com/v1beta/models', env), 'http://127.0.0.1:7897');
  assert.equal(getProxyUrlFor('http://127.0.0.1:3000/api/health', env), null);
  assert.equal(getProxyUrlFor('https://api.internal.local/test', env), null);
});

await test('generateVeoTurntableVideo surfaces helpful hint on 404 model not found', async () => {
  await assert.rejects(
    () => generateVeoTurntableVideo(Buffer.alloc(256, 0xaa), 'image/jpeg', 'test', {
      config: {
        configured: true,
        apiKey: 'fake-key-for-unit-test',
        model: 'veo-3.1-generate-preview',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      },
      fetchImpl: async () => new Response(JSON.stringify({
        error: { code: 404, message: 'Model is not found', status: 'NOT_FOUND' },
      }), { status: 404, headers: { 'content-type': 'application/json' } }),
    }),
    /未开通 Veo 视频模型/,
  );
});

await test('saveWardrobeTurntableVideo / saveWardrobe3dModel / clear / cleanup manage files cleanly', async () => {
  const item = createWardrobeItem({
    companionId: comp.id,
    slot: 'top',
    category: '上衣',
    name: '学院风百褶套装',
    visualPrompt: 'preppy pleated set',
  });

  const savedV1 = await saveWardrobeTurntableVideo(comp.id, item, makeFakeMp4(3000), { visualRoot: VISUAL_TEST_ROOT });
  assert.equal(existsSync(savedV1.localPath), true);
  assert.equal(getWardrobeItem(comp.id, item.id).turntable_video_path, savedV1.localPath);

  // 替换视频应删除旧文件
  const savedV2 = await saveWardrobeTurntableVideo(comp.id, savedV1.item, makeFakeWebm(3000), { visualRoot: VISUAL_TEST_ROOT });
  assert.equal(existsSync(savedV1.localPath), false);
  assert.equal(existsSync(savedV2.localPath), true);

  const savedM = await saveWardrobe3dModel(comp.id, savedV2.item, makeFakeGlb(2, 256), { visualRoot: VISUAL_TEST_ROOT });
  assert.equal(existsSync(savedM.localPath), true);
  assert.ok(savedM.localPath.endsWith('.glb'));
  assert.equal(getWardrobeItem(comp.id, item.id).model_3d_path, savedM.localPath);

  // 用 .splat 替换 .glb 应保存为 .splat 并删除旧 .glb
  const savedSplat = await saveWardrobe3dModel(comp.id, savedM.item, makeFakeSplat(16), {
    visualRoot: VISUAL_TEST_ROOT,
    filename: 'hanfu.splat',
  });
  assert.equal(existsSync(savedM.localPath), false);
  assert.equal(existsSync(savedSplat.localPath), true);
  assert.ok(savedSplat.localPath.endsWith('.splat'));
  assert.equal(getWardrobeItem(comp.id, item.id).model_3d_path, savedSplat.localPath);

  const afterClearV = await clearWardrobe3dAsset(comp.id, savedSplat.item, 'turntable');
  assert.equal(existsSync(savedV2.localPath), false);
  assert.equal(afterClearV.turntable_video_path, null);
  assert.equal(existsSync(savedSplat.localPath), true);

  cleanupItem3dAssetsQuietly(comp.id, afterClearV);
  assert.equal(existsSync(savedSplat.localPath), false);
});

await test('colab_wardrobe_3dgs.ipynb & splat-viewer.js implement Route B (Flow video -> 3DGS .splat)', () => {
  const nb = JSON.parse(readFileSync(path.join(ROOT, 'scripts', 'colab_wardrobe_3dgs.ipynb'), 'utf8'));
  assert.equal(nb.nbformat, 4);
  assert.ok(Array.isArray(nb.cells) && nb.cells.length >= 4);
  const cellText = idx => (Array.isArray(nb.cells[idx]?.source) ? nb.cells[idx].source.join('') : String(nb.cells[idx]?.source || ''));
  const doc = cellText(0);
  const setup = cellText(1);
  const prep = cellText(2);
  const train = cellText(3);

  assert.match(doc, /Flow/);
  assert.match(setup, /ffmpeg\s+colmap/);
  assert.match(setup, /gsplat/);
  assert.match(prep, /MODE\s*=\s*'offline_upload'/);
  assert.match(prep, /turntable_ring/);
  assert.match(prep, /rembg_remove/);
  assert.match(train, /DefaultStrategy/);
  assert.match(train, /rasterization\(/);
  assert.match(train, /\.splat/);
  assert.match(train, /files\.download\(/);

  const splatViewerPath = path.join(ROOT, 'public', 'app', 'splat-viewer.js');
  assert.equal(existsSync(splatViewerPath), true);
  assert.match(readFileSync(splatViewerPath, 'utf8'), /export function mountSplatViewer/);
});

await test('colab_wardrobe_3d.ipynb covers offline mode, Py3.13/CUDA13 pins, non-isolated builds, and 3D post-processors', () => {
  const nb = JSON.parse(readFileSync(path.join(ROOT, 'scripts', 'colab_wardrobe_3d.ipynb'), 'utf8'));
  assert.equal(nb.nbformat, 4);
  assert.ok(Array.isArray(nb.cells) && nb.cells.length >= 4);

  const cellText = idx => (Array.isArray(nb.cells[idx]?.source) ? nb.cells[idx].source.join('') : String(nb.cells[idx]?.source || ''));
  const docCell = cellText(0);
  const setupCell = cellText(1);
  const loadCell = cellText(2);
  const runCell = cellText(3);

  // Markdown 指引：平铺图建议 + Flow 动图建议 + Restart session 提醒
  assert.match(docCell, /透明底|平铺图/);
  assert.match(docCell, /Flow/);
  assert.match(docCell, /重新启动会话|Restart session/);

  // Cell 1：防覆盖核心包过滤、版本锁定、非隔离编译与重启提醒
  assert.match(setupCell, /pybind11\s+ninja/);
  assert.match(setupCell, /grep -viE '\^\(torch\|torchvision\|torchaudio\|transformers\|diffusers\|huggingface\[-_\]hub\)'/);
  assert.match(setupCell, /transformers>=4\.46\.3,<4\.54\.0/);
  assert.match(setupCell, /huggingface_hub<1\.0/);
  assert.match(setupCell, /diffusers==0\.32\.2/);
  assert.match(setupCell, /--no-build-isolation/);
  assert.match(setupCell, /setup\.py build_ext --inplace/);
  assert.match(setupCell, /Restart session|重新启动会话/);

  // Cell 2：默认纯离线模式 + 可选在线模式 + 严格导入顺序 + 全局模型缓存
  assert.match(loadCell, /MODE\s*=\s*'offline_upload'/);
  assert.match(loadCell, /online_api/);
  assert.match(loadCell, /AUTO_REMOVE_BG\s*=\s*True/);
  assert.match(loadCell, /MAX_FACE_NUM\s*=\s*40000/);
  const torchIdx = loadCell.indexOf('import torch');
  const crIdx = loadCell.indexOf('import custom_rasterizer');
  assert.ok(torchIdx >= 0 && crIdx > torchIdx, 'import torch must precede import custom_rasterizer');
  assert.match(loadCell, /SHAPE_PIPE/);
  assert.match(loadCell, /PAINT_PIPE/);
  assert.match(loadCell, /FloaterRemover/);
  assert.match(loadCell, /DegenerateFaceRemover/);
  assert.match(loadCell, /FaceReducer/);
  assert.match(loadCell, /BackgroundRemover/);

  // Cell 3：去背兜底、网格清理减面、离线 upload/download 且在线模式才校 URL
  assert.match(runCell, /alpha_min\s*==\s*255/);
  assert.match(runCell, /BG_REMOVER\(/);
  assert.match(runCell, /FloaterRemover\(\)/);
  assert.match(runCell, /DegenerateFaceRemover\(\)/);
  assert.match(runCell, /FaceReducer\(\)\(mesh,\s*max_facenum=MAX_FACE_NUM\)/);
  assert.match(runCell, /files\.upload\(\)/);
  assert.match(runCell, /files\.download\(/);

  const mvPath = path.join(ROOT, 'public', 'vendor', 'model-viewer.min.js');
  assert.equal(existsSync(mvPath), true);
  assert.ok(readFileSync(mvPath).length > 100_000);
});

await test('dashboard.js refreshHeroStage prevents old Flow video from sticking after outfit switch', () => {
  const dashJs = readFileSync(path.join(ROOT, 'public', 'app', 'dashboard.js'), 'utf8');
  const dashHtml = readFileSync(path.join(ROOT, 'public', 'app', 'dashboard.html'), 'utf8');
  const start = dashJs.indexOf('async function refreshHeroStage()');
  const end = dashJs.indexOf('window.__refreshHeroStage = refreshHeroStage;', start);
  assert.ok(start >= 0 && end > start, 'refreshHeroStage block should exist in dashboard.js');
  const fnBody = dashJs.slice(start, end);

  assert.equal(
    /wearing\.find\(it\s*=>\s*\(it\.turntable_public_url\s*\|\|\s*it\.turntable_video_path\)/.test(fnBody),
    false,
    'must not let an older slot turntable video hijack heroItem',
  );
  assert.match(dashJs, /let heroRefreshSeq\s*=\s*0;/);
  assert.match(fnBody, /const seq\s*=\s*\+\+heroRefreshSeq;/);
  assert.match(fnBody, /!wearing\.length\s*\?\s*\(items\.find\(hasTryon\)\s*\|\|\s*null\)\s*:\s*null/);
  assert.match(fnBody, /heroItem\.status\s*===\s*'wearing'/);
  assert.match(fnBody, /Number\(heroItem\.id\)\s*===\s*Number\(primaryWearing\.id\)/);
  assert.match(fnBody, /stopHeroVideo\s*=\s*\(\)\s*=>/);
  assert.match(fnBody, /videoEl\.onloadeddata\s*=\s*null;/);
  assert.match(fnBody, /videoEl\.onerror\s*=\s*null;/);
  assert.match(fnBody, /videoEl\.removeAttribute\('src'\);/);
  assert.match(fnBody, /videoEl\.load\(\);/);
  assert.match(dashHtml, /dashboard\.js\?v=5[4-9]/);
});

rmSync(VISUAL_TEST_ROOT, { recursive: true, force: true });
for (const suf of ['', '-wal', '-shm']) {
  try { unlinkSync(process.env.DB_PATH + suf); } catch {}
}

console.log(`\nwardrobe_3d_check: pass=${pass}, fail=${fail}`);
if (fail > 0) process.exit(1);
