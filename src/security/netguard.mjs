import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

function httpError(message, statusCode = 400) {
  const e = new Error(message);
  e.statusCode = statusCode;
  e.expose = true;
  return e;
}

function stripIpv6Brackets(host) {
  return String(host || '').replace(/^\[|\]$/g, '');
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts.reduce((acc, n) => ((acc << 8) | n) >>> 0, 0) >>> 0;
}

function ipv4InCidr(ip, base, bits) {
  const value = ipv4ToInt(ip);
  const baseValue = ipv4ToInt(base);
  if (value === null || baseValue === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) === (baseValue & mask);
}

function ipv4FromMappedIpv6(ip) {
  const lower = ip.toLowerCase();
  if (lower.startsWith('::ffff:')) {
    const tail = lower.slice(7);
    if (net.isIP(tail) === 4) return tail;
  }
  return null;
}

function expandIpv6(ip) {
  const [headRaw, tailRaw] = ip.toLowerCase().split('::');
  const parseSide = side => side ? side.split(':').filter(Boolean).map(part => parseInt(part, 16)) : [];
  const head = parseSide(headRaw);
  const tail = parseSide(tailRaw);
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || head.some(Number.isNaN) || tail.some(Number.isNaN)) return null;
  return [...head, ...Array(missing).fill(0), ...tail];
}

function ipv4FromIpv6MappedHex(ip) {
  const parts = expandIpv6(ip);
  if (!parts || parts.length !== 8) return null;
  const mappedPrefix = parts.slice(0, 5).every(n => n === 0) && parts[5] === 0xffff;
  if (!mappedPrefix) return null;
  return [
    parts[6] >> 8,
    parts[6] & 0xff,
    parts[7] >> 8,
    parts[7] & 0xff,
  ].join('.');
}

export function isBlockedIp(ip) {
  const clean = stripIpv6Brackets(ip).trim();
  const mapped = ipv4FromMappedIpv6(clean) || ipv4FromIpv6MappedHex(clean);
  if (mapped) return isBlockedIp(mapped);

  if (net.isIP(clean) === 4) {
    return [
      ['127.0.0.0', 8],
      ['10.0.0.0', 8],
      ['172.16.0.0', 12],
      ['192.168.0.0', 16],
      ['169.254.0.0', 16],
      ['100.64.0.0', 10],
      ['0.0.0.0', 8],
      ['224.0.0.0', 4],
      ['240.0.0.0', 4],
    ].some(([base, bits]) => ipv4InCidr(clean, base, bits));
  }

  if (net.isIP(clean) === 6) {
    const parts = expandIpv6(clean);
    if (parts && parts[0] === 0x0064 && parts[1] === 0xff9b) return true; // NAT64
    const lower = clean.toLowerCase();
    const first = parts ? parts[0] : parseInt(lower.split(':')[0] || '0', 16);
    return (parts ? parts.every(n => n === 0) : lower === '::')
      || (parts ? parts.slice(0, 7).every(n => n === 0) && parts[7] === 1 : lower === '::1')
      || (first & 0xfe00) === 0xfc00
      || (first & 0xffc0) === 0xfe80
      || (first & 0xff00) === 0xff00;
  }

  return true;
}

export function isLoopbackHost(hostname) {
  const host = stripIpv6Brackets(hostname).toLowerCase().trim();
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const mapped = ipv4FromMappedIpv6(host) || ipv4FromIpv6MappedHex(host);
  if (mapped) return ipv4InCidr(mapped, '127.0.0.0', 8);
  if (net.isIP(host) === 4) return ipv4InCidr(host, '127.0.0.0', 8);
  if (net.isIP(host) === 6) {
    const parts = expandIpv6(host);
    return Boolean(parts && parts.slice(0, 7).every(n => n === 0) && parts[7] === 1);
  }
  return false;
}

const METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
]);

export function assertSafeOutboundUrl(rawUrl, opts = {}) {
  const {
    allowHttp = false,
    allowLoopback = false,
    requireNoCredentials = true,
    httpsMsg = '仅允许 https 协议',
    credMsg = 'url 主机名无效或包含凭据',
    metadataMsg = '禁止访问云元数据地址',
    blockedMsg = '禁止访问本机或内网地址',
  } = opts;

  let url;
  try {
    url = new URL(String(rawUrl || '').trim());
  } catch {
    throw httpError('url 无效', 400);
  }

  const host = stripIpv6Brackets(url.hostname).toLowerCase();
  const loopback = isLoopbackHost(host);

  if (!host || (requireNoCredentials && (url.username || url.password))) {
    throw httpError(credMsg, 400);
  }
  if (METADATA_HOSTS.has(host)) {
    throw httpError(metadataMsg, 400);
  }

  const protocolAllowed = url.protocol === 'https:'
    || (allowHttp && url.protocol === 'http:')
    || (allowLoopback && loopback && url.protocol === 'http:');
  if (!protocolAllowed) {
    throw httpError(httpsMsg, 400);
  }

  if (allowLoopback && loopback) {
    return url;
  }

  if (
    loopback
    || host === 'localhost'
    || host.endsWith('.local')
    || host.endsWith('.localhost')
    || host.endsWith('.internal')
  ) {
    throw httpError(blockedMsg, 400);
  }

  const ipKind = net.isIP(host);
  if (ipKind && isBlockedIp(host)) {
    throw httpError(blockedMsg, 400);
  }

  return url;
}

export async function validateOutboundHostDns(rawUrl, opts = {}) {
  const url = assertSafeOutboundUrl(rawUrl, opts);
  const host = stripIpv6Brackets(url.hostname).toLowerCase();
  if (opts.allowLoopback && isLoopbackHost(host)) {
    return { url, address: null };
  }
  const address = await resolveAndValidateHost(host, opts.lookup);
  return { url, address };
}

export async function resolveAndValidateHost(hostname, lookupFn = null) {
  const host = stripIpv6Brackets(hostname).toLowerCase();
  if (!host || isLoopbackHost(host) || host.endsWith('.local') || host.endsWith('.internal')) {
    throw httpError('url host 不允许访问本机或内网地址', 400);
  }
  if (METADATA_HOSTS.has(host)) {
    throw httpError('url host 指向内网或保留云元数据地址，已拒绝下载', 400);
  }

  const literalKind = net.isIP(host);
  const resolveFn = lookupFn || ((h) => dns.lookup(h, { all: true, verbatim: true }));
  const addresses = literalKind ? [{ address: host, family: literalKind }] : await resolveFn(host);
  if (!addresses.length) throw httpError('url host 无法解析', 400);

  for (const item of addresses) {
    if (isBlockedIp(item.address)) {
      throw httpError('url 指向内网或保留地址，已拒绝下载', 400);
    }
  }
  return addresses[0];
}

export function assertHttpsUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw httpError('url 无效', 400);
  }
  if (url.protocol !== 'https:') {
    throw httpError('仅允许 https 协议', 400);
  }
  if (!url.hostname || url.username || url.password) {
    throw httpError('url 主机名无效或包含凭据', 400);
  }
  return url;
}

async function validateUrl(rawUrl, { httpsOnly = false } = {}) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw httpError('url 无效', 400);
  }
  if (httpsOnly) {
    if (url.protocol !== 'https:') {
      throw httpError('仅允许 https 协议', 400);
    }
    if (!url.hostname || url.username || url.password) {
      throw httpError('url 主机名无效或包含凭据', 400);
    }
  } else if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw httpError('url 仅支持 http/https', 400);
  }
  const address = await resolveAndValidateHost(url.hostname);
  url._netguardAddress = address;
  return url;
}

function requestValidatedUrl(url, timeoutMs, customHeaders = null) {
  return new Promise((resolve, reject) => {
    const address = url._netguardAddress;
    const client = url.protocol === 'https:' ? https : http;
    const hostname = stripIpv6Brackets(url.hostname);
    const req = client.request({
      protocol: url.protocol,
      hostname,
      servername: hostname,
      port: url.port || undefined,
      method: 'GET',
      path: `${url.pathname}${url.search}`,
      headers: {
        Host: url.host,
        'User-Agent': 'xiyu-avatar-fetch',
        Accept: 'image/*',
        ...(customHeaders || {}),
      },
      lookup: (_hostname, options, cb) => {
        if (typeof options === 'function') {
          options(null, address.address, address.family);
          return;
        }
        if (options && options.all) {
          cb(null, [{ address: address.address, family: address.family }]);
          return;
        }
        cb(null, address.address, address.family);
      },
      timeout: timeoutMs,
    }, resolve);
    req.on('timeout', () => req.destroy(httpError('下载超时', 504)));
    req.on('error', reject);
    req.end();
  });
}

export async function readLimited(response, maxBytes, label = '图片过大（>5MB）', { truncateOnLimit = false } = {}) {
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of response) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (total + buf.length > maxBytes) {
        if (truncateOnLimit) {
          const remain = maxBytes - total;
          if (remain > 0) {
            const slice = buf.subarray(0, remain);
            chunks.push(slice);
            total += slice.length;
          }
          if (typeof response.once === 'function') response.once('error', () => {});
          if (typeof response.destroy === 'function') response.destroy();
          break;
        }
        if (typeof response.once === 'function') response.once('error', () => {});
        if (typeof response.destroy === 'function') response.destroy();
        throw httpError(label, 413);
      }
      total += buf.length;
      chunks.push(buf);
    }
  } catch (err) {
    if (typeof response?.once === 'function') response.once('error', () => {});
    if (typeof response?.destroy === 'function' && !response.destroyed) response.destroy();
    throw err;
  }
  return Buffer.concat(chunks, total);
}

function pipeWithErrorGuard(response, decoder) {
  response.on('error', (err) => {
    if (!decoder.destroyed) decoder.destroy(err);
  });
  decoder.on('close', () => {
    if (!response.destroyed) response.destroy();
  });
  return response.pipe(decoder);
}

function decodeContentStream(response) {
  const enc = String(response.headers['content-encoding'] || '').toLowerCase().trim();
  if (enc === 'gzip' || enc === 'x-gzip') return pipeWithErrorGuard(response, zlib.createGunzip());
  if (enc === 'deflate') return pipeWithErrorGuard(response, zlib.createInflate());
  if (enc === 'br') return pipeWithErrorGuard(response, zlib.createBrotliDecompress());
  return response;
}

/**
 * 严格 HTTPS-Only + SSRF 防护文本抓取（供 Phase 2 插件使用）：
 *  - 初始 URL 与每一次重定向均强制 https://（拒绝 http:// 与任意其他协议）
 *  - DNS 解析并封禁内网/环回/保留地址，且通过 lookup 固定解析 IP 防 DNS rebinding
 *  - 自动解压 gzip/deflate/br，硬限超时（≤10s）与响应体大小（默认 ≤256KB）
 */
export async function fetchHttpsTextWithGuards(rawUrl, opts = {}) {
  const maxRedirects = opts.maxRedirects ?? 3;
  const maxBytes = opts.maxBytes ?? 256 * 1024;
  const truncateOnLimit = Boolean(opts.truncateOnLimit);
  const timeoutMs = Math.max(500, Math.min(Number(opts.timeoutMs) || 6_000, 10_000));
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    Accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.1',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    ...(opts.headers || {}),
  };

  let url = await validateUrl(rawUrl, { httpsOnly: true });
  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
    const response = await requestValidatedUrl(url, timeoutMs, headers);
    const status = response.statusCode || 0;

    if (status >= 300 && status < 400) {
      const location = response.headers.location;
      response.resume();
      if (!location) throw httpError('重定向缺少 Location', 502);
      if (redirectCount >= maxRedirects) throw httpError('重定向次数过多', 502);
      url = await validateUrl(new URL(location, url).toString(), { httpsOnly: true });
      continue;
    }

    if (status < 200 || status >= 300) {
      response.resume();
      throw httpError(`请求失败 HTTP ${status}`, 502);
    }

    const contentLength = Number(response.headers['content-length'] || 0);
    if (!truncateOnLimit && contentLength > maxBytes) {
      response.resume();
      throw httpError('响应体过大', 413);
    }

    const stream = decodeContentStream(response);
    // 吞掉 truncateOnLimit 主动 destroy 引发的管道早停错误
    if (truncateOnLimit && stream !== response) {
      stream.on('error', () => {});
    }
    const buffer = await readLimited(stream, maxBytes, '响应体过大', { truncateOnLimit });
    if (truncateOnLimit) response.destroy();
    return {
      text: buffer.toString('utf8'),
      contentType: String(response.headers['content-type'] || ''),
      status,
      finalUrl: url.toString(),
    };
  }

  throw httpError('重定向次数过多', 502);
}

export async function downloadImageWithGuards(rawUrl, opts = {}) {
  const maxRedirects = opts.maxRedirects ?? 3;
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  let url = await validateUrl(rawUrl);
  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
    const response = await requestValidatedUrl(url, timeoutMs);
    const status = response.statusCode || 0;

    if (status >= 300 && status < 400) {
      const location = response.headers.location;
      // 排空当前响应避免 socket 长时间占用
      response.resume();
      if (!location) throw httpError('下载重定向缺少 Location', 502);
      if (redirectCount >= maxRedirects) throw httpError('下载重定向次数过多', 502);
      url = await validateUrl(new URL(location, url).toString());
      continue;
    }

    if (status < 200 || status >= 300) {
      response.destroy();
      throw httpError(`下载失败 HTTP ${status}`, 502);
    }

    const contentLength = Number(response.headers['content-length'] || 0);
    if (contentLength > maxBytes) {
      response.destroy();
      throw httpError('图片过大（>5MB）', 413);
    }

    const contentType = response.headers['content-type'] || '';
    if (!contentType.toLowerCase().startsWith('image/')) {
      response.destroy();
      throw httpError('响应不是图片', 400);
    }

    const buffer = await readLimited(response, maxBytes);
    return { buffer, contentType, finalUrl: url.toString() };
  }

  throw httpError('下载重定向次数过多', 502);
}
