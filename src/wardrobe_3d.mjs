/**
 * 数字衣橱 3D / 360° 环拍资产服务（Veo 图生视频 + Flow MP4 直传 + .glb 真 3D 模型存储与清理）
 *
 * Route 1：基于试穿照 / 商品图调用 Google Gemini Veo Image-to-Video API 生成 360° 缓慢环拍短视频，
 *          或直接上传 Google Flow 等工具导出的 MP4/WebM 环拍视频，前端支持鼠标/手指横向拖拽实时转动。
 * Route 2：接收或批量同步 Google Colab / Hunyuan3D / TRELLIS 产出的标准 glTF 2.0 (.glb) 3D 模型，
 *          本地落盘并自动镜像上传 Cloudflare R2 CDN，前端灯箱支持 360° 自由拖拽旋转、滚轮缩放与自动展示。
 */
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { getAppSetting, updateWardrobeItem } from './db.mjs';
import { log } from './logger.mjs';
import { mirrorBufferToR2Quietly, r2DeleteObject } from './storage.mjs';
import { wardrobeDirFor } from './wardrobe.mjs';

export const MAX_3D_ASSET_BYTES = 40 * 1024 * 1024;
export const DEFAULT_VEO_MODEL = 'veo-3.1-generate-preview';
export const DEFAULT_VEO_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

export const veoInflightItems = new Set();

function readSetting(key) {
  try {
    const dbVal = getAppSetting(key);
    if (dbVal !== undefined && dbVal !== null && String(dbVal).trim() !== '') {
      return String(dbVal).trim();
    }
  } catch { /* db may not be ready during isolated unit tests */ }
  return String(process.env[key] || '').trim();
}

export function getVeoConfig() {
  const apiKey = readSetting('VEO_API_KEY') || readSetting('GEMINI_API_KEY');
  const model = readSetting('VEO_MODEL') || DEFAULT_VEO_MODEL;
  const baseUrl = (readSetting('VEO_BASE_URL') || DEFAULT_VEO_BASE_URL).replace(/\/+$/, '');
  return {
    configured: Boolean(apiKey),
    apiKey,
    model,
    baseUrl,
  };
}

/**
 * 魔数校验 MP4 (ftyp box) 或 WebM (EBML header)，限制 ≤25MB。
 */
export function validateVideoBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 1024) {
    return { ok: false, error: '视频文件过小或无效（需 ≥ 1KB 的 MP4/WebM）' };
  }
  if (buf.length > MAX_3D_ASSET_BYTES) {
    return { ok: false, error: '视频文件超过 25MB 上限，请压缩后再上传' };
  }
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    return { ok: true, ext: 'mp4', mime: 'video/mp4' };
  }
  if (buf[0] === 0x1A && buf[1] === 0x45 && buf[2] === 0xDF && buf[3] === 0xA3) {
    return { ok: true, ext: 'webm', mime: 'video/webm' };
  }
  return { ok: false, error: '仅支持有效 MP4 或 WebM 视频文件（≤40MB）' };
}

/**
 * 魔数校验标准二进制 glTF 2.0 (.glb)：头部为 `glTF` + version=2，限制 ≤40MB。
 */
export function validateGlbBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 64) {
    return { ok: false, error: '3D 模型文件过小或无效（需为标准 .glb）' };
  }
  if (buf.length > MAX_3D_ASSET_BYTES) {
    return { ok: false, error: '3D 模型文件超过 40MB 上限，请适当减面或压缩贴图后上传' };
  }
  if (buf.subarray(0, 4).toString('ascii') === 'glTF' && buf.readUInt32LE(4) === 2) {
    return { ok: true, ext: 'glb', mime: 'model/gltf-binary' };
  }
  return { ok: false, error: '仅支持标准二进制 glTF 2.0 (.glb) 3D 模型文件（≤40MB）' };
}

/**
 * 校验标准 antimatter15 3D Gaussian Splatting (.splat) 文件：
 * 每个高斯点 32 字节（pos float32×3, scale float32×3, rgba uint8×4, rot uint8×4），总字节数须为 32 的整数倍。
 */
export function validateSplatBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 320) {
    return { ok: false, error: '3DGS (.splat) 文件过小或无效（至少包含 10 个高斯点）' };
  }
  if (buf.length > MAX_3D_ASSET_BYTES) {
    return { ok: false, error: '3DGS (.splat) 文件超过 40MB 上限，请调小 MAX_SPLATS 后重新导出' };
  }
  if (buf.length % 32 !== 0) {
    return { ok: false, error: '仅支持标准 32 字节步长 3DGS (.splat) 文件' };
  }
  const splatCount = buf.length / 32;
  const samples = Math.min(64, splatCount);
  for (let s = 0; s < samples; s++) {
    const idx = Math.floor((s * splatCount) / samples);
    const off = idx * 32;
    const x = buf.readFloatLE(off);
    const y = buf.readFloatLE(off + 4);
    const z = buf.readFloatLE(off + 8);
    const sx = buf.readFloatLE(off + 12);
    const sy = buf.readFloatLE(off + 16);
    const sz = buf.readFloatLE(off + 20);
    if (
      !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)
      || !Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz)
      || Math.abs(x) > 1e5 || Math.abs(y) > 1e5 || Math.abs(z) > 1e5
      || sx < 0 || sy < 0 || sz < 0 || sx > 1e5 || sy > 1e5 || sz > 1e5
    ) {
      return { ok: false, error: '3DGS (.splat) 顶点坐标或尺度数据损坏' };
    }
  }
  return { ok: true, ext: 'splat', mime: 'application/octet-stream', splatCount };
}

/**
 * 统一校验衣橱 3D 模型（支持 3DGS `.splat` 与 glTF 2.0 `.glb`）。
 */
export function validate3dModelBuffer(buf, filenameHint = '') {
  if (!Buffer.isBuffer(buf) || buf.length < 64) {
    return { ok: false, error: '3D 模型文件过小或无效' };
  }
  if (buf.length > MAX_3D_ASSET_BYTES) {
    return { ok: false, error: '3D 模型文件超过 40MB 上限，请适当减面或压缩后上传' };
  }
  if (buf.subarray(0, 4).toString('ascii') === 'glTF' && buf.readUInt32LE(4) === 2) {
    return { ok: true, ext: 'glb', mime: 'model/gltf-binary' };
  }
  const lower = String(filenameHint || '').trim().toLowerCase();
  if (lower.endsWith('.glb')) {
    return validateGlbBuffer(buf);
  }
  const splat = validateSplatBuffer(buf);
  if (splat.ok) return splat;
  if (lower.endsWith('.splat')) return splat;
  return { ok: false, error: '仅支持标准 3DGS (.splat) 或 glTF 2.0 (.glb) 3D 模型文件（≤40MB）' };
}

export function buildTurntablePrompt(item = {}, companion = {}) {
  const itemDesc = String(item.visual_prompt || item.name || 'stylish fashion outfit')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 280);
  const who = companion?.name ? `${companion.name}, ` : '';
  return [
    'Smooth slow continuous 360-degree fashion lookbook turntable studio orbit shot.',
    `Keep the exact subject (${who}same face, hair, body proportions, and full outfit: ${itemDesc}) consistent across all angles from front to side to back and returning cleanly toward the front.`,
    'Clean softly lit fashion showcase backdrop, steady camera distance, natural fabric drape and realistic lighting, crisp focus, no text, no watermarks, no sudden cuts.',
  ].join(' ');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function matchesNoProxy(hostname, port, noProxyRaw) {
  if (!noProxyRaw) return false;
  const host = String(hostname || '').toLowerCase();
  const hostPort = port ? `${host}:${port}` : host;
  for (const rawEntry of String(noProxyRaw).split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    if (entry === host || entry === hostPort) return true;
    const bare = entry.startsWith('.') ? entry.slice(1) : entry;
    if (bare && (host === bare || host.endsWith('.' + bare))) return true;
  }
  return false;
}

/**
 * 解析目标 URL 适用的 HTTP/HTTPS 代理地址（兼容 NO_PROXY）。
 */
export function getProxyUrlFor(targetUrl, env = process.env) {
  let u;
  try {
    u = new URL(targetUrl);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const noProxy = env.NO_PROXY || env.no_proxy || '';
  if (matchesNoProxy(u.hostname, u.port, noProxy)) return null;
  const candidate = u.protocol === 'https:'
    ? (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || '')
    : (env.HTTP_PROXY || env.http_proxy || '');
  const trimmed = String(candidate || '').trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  return trimmed;
}

function sendViaHttpProxy(targetUrl, proxyUrl, init = {}) {
  const target = new URL(targetUrl);
  const proxy = new URL(proxyUrl);
  const proxyClient = proxy.protocol === 'https:' ? https : http;
  const method = String(init.method || 'GET').toUpperCase();
  const reqHeaders = {};
  if (init.headers) {
    const entries = typeof init.headers.entries === 'function'
      ? init.headers.entries()
      : Object.entries(init.headers);
    for (const [k, v] of entries) {
      if (v !== undefined && v !== null) reqHeaders[String(k)] = String(v);
    }
  }
  const bodyBuf = init.body === undefined || init.body === null
    ? null
    : (Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body)));
  if (bodyBuf && !Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-length')) {
    reqHeaders['Content-Length'] = String(bodyBuf.length);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let connectReq = null;
    let innerReq = null;
    let tunnelSocket = null;
    const signal = init.signal || null;

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { connectReq?.destroy(); } catch {}
      try { innerReq?.destroy(); } catch {}
      try { tunnelSocket?.destroy(); } catch {}
      reject(err);
    };
    const onAbort = () => {
      const reason = signal?.reason instanceof Error ? signal.reason : new Error('请求已取消或超时');
      fail(reason);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const handleInnerResponse = (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();
        const hdrs = new Headers();
        for (const [k, v] of Object.entries(res.headers || {})) {
          if (Array.isArray(v)) {
            for (const item of v) hdrs.append(k, String(item));
          } else if (v !== undefined) {
            hdrs.set(k, String(v));
          }
        }
        const status = Number(res.statusCode) || 500;
        const noBody = status === 204 || status === 304 || method === 'HEAD';
        const payload = noBody ? null : Buffer.concat(chunks);
        resolve(new Response(payload, { status, headers: hdrs }));
      });
      res.on('error', fail);
    };

    if (target.protocol === 'http:') {
      const proxyAuth = proxy.username
        ? 'Basic ' + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password || '')}`).toString('base64')
        : '';
      if (proxyAuth) reqHeaders['Proxy-Authorization'] = proxyAuth;
      innerReq = proxyClient.request({
        host: proxy.hostname,
        port: Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80),
        method,
        path: target.toString(),
        headers: { Host: target.host, ...reqHeaders },
      }, handleInnerResponse);
      innerReq.on('error', fail);
      if (bodyBuf) innerReq.write(bodyBuf);
      innerReq.end();
      return;
    }

    const targetPort = Number(target.port) || 443;
    const authority = `${target.hostname}:${targetPort}`;
    const connectHeaders = { Host: authority };
    if (proxy.username) {
      connectHeaders['Proxy-Authorization'] = 'Basic ' + Buffer.from(
        `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password || '')}`,
      ).toString('base64');
    }
    connectReq = proxyClient.request({
      host: proxy.hostname,
      port: Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: authority,
      headers: connectHeaders,
    });
    connectReq.on('connect', (res, socket) => {
      tunnelSocket = socket;
      if (res.statusCode !== 200) {
        fail(new Error(`代理隧道 CONNECT 失败 HTTP ${res.statusCode}`));
        return;
      }
      socket.on('error', fail);
      innerReq = https.request({
        socket,
        servername: target.hostname,
        hostname: target.hostname,
        port: targetPort,
        method,
        path: target.pathname + target.search,
        headers: { Host: target.host, ...reqHeaders },
      }, handleInnerResponse);
      innerReq.on('error', fail);
      if (bodyBuf) innerReq.write(bodyBuf);
      innerReq.end();
    });
    connectReq.on('error', fail);
    connectReq.end();
  });
}

/**
 * 兼容 HTTPS_PROXY / HTTP_PROXY 的 fetch 包装（Node 20 原生 undici fetch 默认不读取代理环境变量）。
 */
export async function proxyAwareFetch(url, init = {}, maxRedirects = 5) {
  const proxyUrl = getProxyUrlFor(url);
  if (!proxyUrl) {
    return fetch(url, init);
  }
  const resp = await sendViaHttpProxy(url, proxyUrl, init);
  if (
    init.redirect !== 'manual'
    && maxRedirects > 0
    && [301, 302, 303, 307, 308].includes(resp.status)
  ) {
    const loc = resp.headers.get('location');
    if (loc) {
      const nextUrl = new URL(loc, url).toString();
      const prevHost = new URL(url).hostname.toLowerCase();
      const nextHost = new URL(nextUrl).hostname.toLowerCase();
      const keepApiKey = nextHost === prevHost || nextHost === 'googleapis.com' || nextHost.endsWith('.googleapis.com');
      const nextHeaders = new Headers(init.headers || {});
      if (!keepApiKey) nextHeaders.delete('x-goog-api-key');
      const keepMethod = resp.status === 307 || resp.status === 308;
      return proxyAwareFetch(nextUrl, {
        ...init,
        method: keepMethod ? (init.method || 'GET') : 'GET',
        body: keepMethod ? init.body : undefined,
        headers: nextHeaders,
      }, maxRedirects - 1);
    }
  }
  return resp;
}

function extractVideoResult(op) {
  const gvr = op?.response?.generateVideoResponse || op?.response || {};
  const sample = gvr?.generatedSamples?.[0] || gvr?.videos?.[0] || null;
  const video = sample?.video || sample || null;
  const uri = typeof video?.uri === 'string' && video.uri ? video.uri : '';
  const b64 = typeof video?.bytesBase64Encoded === 'string' && video.bytesBase64Encoded
    ? video.bytesBase64Encoded
    : '';
  return { uri, b64 };
}

/**
 * 调用 Google Gemini API Veo predictLongRunning 图生视频并轮询下载结果。
 * 支持注入 fetchImpl / config / sleepFn 以便完整离线单元测试。
 */
export async function generateVeoTurntableVideo(imageBuffer, mime = 'image/jpeg', prompt, opts = {}) {
  const cfg = opts.config || getVeoConfig();
  if (!cfg.configured) {
    throw new Error('尚未配置 Gemini / Veo API Key（请在模型配置填写 GEMINI_API_KEY 或 VEO_API_KEY，也可直接免费上传 Google Flow 导出的 360° MP4 视频）');
  }
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length < 64) {
    throw new Error('参考图片无效，无法生成 360° 环拍');
  }

  const fetchImpl = opts.fetchImpl || proxyAwareFetch;
  const sleepFn = opts.sleepFn || sleep;
  const aspectRatio = opts.aspectRatio || '9:16';
  const durationSeconds = Number(opts.durationSeconds) || 6;
  const resolution = opts.resolution || '720p';
  const pollIntervalMs = Math.max(10, Number(opts.pollIntervalMs ?? 5000));
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs ?? 240_000));

  const startUrl = `${cfg.baseUrl}/models/${encodeURIComponent(cfg.model)}:predictLongRunning`;
  const startResp = await fetchImpl(startUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': cfg.apiKey,
    },
    body: JSON.stringify({
      instances: [{
        prompt: String(prompt || '').trim() || buildTurntablePrompt(),
        image: {
          bytesBase64Encoded: imageBuffer.toString('base64'),
          mimeType: String(mime || 'image/jpeg').split(';')[0].trim(),
        },
      }],
      parameters: {
        sampleCount: 1,
        aspectRatio,
        durationSeconds,
        resolution,
      },
    }),
    signal: AbortSignal.timeout(45_000),
  });

  if (!startResp.ok) {
    const errText = await startResp.text().catch(() => '');
    if (startResp.status === 404 && /not found|NOT_FOUND/i.test(errText)) {
      throw new Error(`当前配置的 Gemini API Key 未开通 Veo 视频模型（${cfg.model} 返回 404）。请改用已开通 Veo 的 AI Studio 付费 Key（AIza...），或先用 Google Flow 免费生成 360° 视频后点击「上传 Flow 360° MP4」导入展示。`);
    }
    throw new Error(`Veo 启动任务失败 HTTP ${startResp.status}: ${errText.slice(0, 200)}`);
  }

  let op = await startResp.json().catch(() => null);
  if (!op || (!op.name && !op.done)) {
    throw new Error('Veo 未返回有效任务句柄');
  }

  const deadline = Date.now() + timeoutMs;
  while (!op.done) {
    if (Date.now() >= deadline) {
      throw new Error('Veo 360° 视频渲染超时，请稍后重试或改用 Flow 导出 MP4 上传');
    }
    await sleepFn(pollIntervalMs);
    const opName = String(op.name || '').replace(/^\/+/, '');
    const pollUrl = `${cfg.baseUrl}/${opName}`;
    const pollResp = await fetchImpl(pollUrl, {
      method: 'GET',
      headers: { 'x-goog-api-key': cfg.apiKey },
      signal: AbortSignal.timeout(30_000),
    });
    if (!pollResp.ok) {
      const errText = await pollResp.text().catch(() => '');
      throw new Error(`Veo 轮询任务失败 HTTP ${pollResp.status}: ${errText.slice(0, 180)}`);
    }
    op = await pollResp.json();
  }

  if (op.error) {
    const msg = op.error.message || JSON.stringify(op.error);
    throw new Error(`Veo 生成失败: ${String(msg).slice(0, 200)}`);
  }

  const { uri, b64 } = extractVideoResult(op);
  let videoBuf;
  if (b64) {
    videoBuf = Buffer.from(b64, 'base64');
  } else if (uri) {
    const dlResp = await fetchImpl(uri, {
      method: 'GET',
      headers: { 'x-goog-api-key': cfg.apiKey },
      redirect: 'follow',
      signal: AbortSignal.timeout(90_000),
    });
    if (!dlResp.ok) {
      throw new Error(`Veo 下载成品视频失败 HTTP ${dlResp.status}`);
    }
    videoBuf = Buffer.from(await dlResp.arrayBuffer());
  } else {
    throw new Error('Veo 完成响应中未包含成品视频地址（可能触发安全过滤，可尝试上传 Flow 视频）');
  }

  const checked = validateVideoBuffer(videoBuf);
  if (!checked.ok) {
    throw new Error(`Veo 返回的视频格式校验未通过: ${checked.error}`);
  }
  return {
    buffer: videoBuf,
    ext: checked.ext,
    mime: checked.mime,
    model: cfg.model,
  };
}

function tryUnlinkLocal(localPath) {
  const p = String(localPath || '').trim();
  if (!p || p.startsWith('r2://') || /^https?:\/\//i.test(p)) return;
  try {
    if (existsSync(p)) unlinkSync(p);
  } catch { /* ignore cleanup failure */ }
}

function tryDeleteOldR2(companionId, oldLocalPath) {
  const p = String(oldLocalPath || '').trim();
  if (!p) return;
  const base = path.basename(p);
  if (!base || base === '.' || base === '..') return;
  r2DeleteObject(`companions/${companionId}/wardrobe/${base}`).catch(() => {});
}

async function persistWardrobe3dBinary(companionId, item, {
  buffer,
  ext,
  mime,
  prefix,
  pathField,
  urlField,
  prevPath,
  visualRoot,
}) {
  const itemId = typeof item === 'object' ? item.id : Number(item);
  const dir = wardrobeDirFor(companionId, visualRoot);
  const fileName = `${prefix}_${itemId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
  const fullPath = path.join(dir, fileName);
  writeFileSync(fullPath, buffer);

  const r2Key = `companions/${companionId}/wardrobe/${fileName}`;
  const mirrored = await mirrorBufferToR2Quietly(r2Key, buffer, mime);
  const publicUrl = mirrored?.publicUrl || null;

  const updated = updateWardrobeItem(companionId, itemId, {
    [pathField]: fullPath,
    [urlField]: publicUrl,
  });

  if (prevPath && prevPath !== fullPath) {
    tryUnlinkLocal(prevPath);
    tryDeleteOldR2(companionId, prevPath);
  }
  log('info', `[Wardrobe3D] ${prefix} saved companion=${companionId} item=${itemId} ext=${ext} bytes=${buffer.length} r2=${Boolean(publicUrl)}`);
  return {
    item: updated,
    localPath: fullPath,
    publicUrl,
    ext,
    mime,
  };
}

export async function saveWardrobeTurntableVideo(companionId, item, buffer, { visualRoot } = {}) {
  const prevPath = typeof item === 'object' ? item.turntable_video_path : null;
  const checked = validateVideoBuffer(buffer);
  if (!checked.ok) throw new Error(checked.error);
  return persistWardrobe3dBinary(companionId, item, {
    buffer,
    ext: checked.ext,
    mime: checked.mime,
    prefix: 'turntable',
    pathField: 'turntableVideoPath',
    urlField: 'turntablePublicUrl',
    prevPath,
    visualRoot,
  });
}

export async function saveWardrobe3dModel(companionId, item, buffer, { visualRoot, filename = '' } = {}) {
  const prevPath = typeof item === 'object' ? item.model_3d_path : null;
  const checked = validate3dModelBuffer(buffer, filename);
  if (!checked.ok) throw new Error(checked.error);
  return persistWardrobe3dBinary(companionId, item, {
    buffer,
    ext: checked.ext,
    mime: checked.mime,
    prefix: 'model',
    pathField: 'model3dPath',
    urlField: 'model3dPublicUrl',
    prevPath,
    visualRoot,
  });
}

export async function clearWardrobe3dAsset(companionId, item, kind) {
  if (!item) return null;
  if (kind === 'turntable') {
    const oldPath = item.turntable_video_path;
    const updated = updateWardrobeItem(companionId, item.id, {
      turntableVideoPath: null,
      turntablePublicUrl: null,
    });
    if (oldPath) {
      tryUnlinkLocal(oldPath);
      tryDeleteOldR2(companionId, oldPath);
    }
    return updated;
  }
  if (kind === 'model3d') {
    const oldPath = item.model_3d_path;
    const updated = updateWardrobeItem(companionId, item.id, {
      model3dPath: null,
      model3dPublicUrl: null,
    });
    if (oldPath) {
      tryUnlinkLocal(oldPath);
      tryDeleteOldR2(companionId, oldPath);
    }
    return updated;
  }
  return item;
}

export function cleanupItem3dAssetsQuietly(companionId, item) {
  if (!companionId || !item) return;
  for (const p of [item.turntable_video_path, item.model_3d_path]) {
    if (!p) continue;
    tryUnlinkLocal(p);
    tryDeleteOldR2(companionId, p);
  }
}
