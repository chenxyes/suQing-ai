/**
 * 零外部依赖 HTTP 响应压缩（gzip）与静态资源分级缓存头
 *
 * 使用 Node 内置 node:zlib，把跨国传输的 1MB+ JSON/JS/CSS 压至 ~5%~12%。
 */
import path from 'node:path';
import zlib from 'node:zlib';

const COMPRESSIBLE_RE = /^(?:text\/|application\/(?:json|javascript|x-javascript|xml|wasm)|image\/svg\+xml)/i;

function appendVaryAcceptEncoding(res) {
  const prev = String(res.getHeader('vary') || '').trim();
  if (!prev) {
    res.setHeader('Vary', 'Accept-Encoding');
    return;
  }
  if (!/\baccept-encoding\b/i.test(prev)) {
    res.setHeader('Vary', `${prev}, Accept-Encoding`);
  }
}

function isCompressibleResponse(req, res) {
  if (!req || req.method === 'HEAD') return false;
  if (req.headers?.range) return false;
  const code = res.statusCode || 200;
  if (code < 200 || code >= 300 || code === 204 || code === 205 || code === 206) return false;
  if (res.getHeader('content-encoding')) return false;
  const ct = String(res.getHeader('content-type') || '').trim();
  if (!ct || /text\/event-stream/i.test(ct)) return false;
  return COMPRESSIBLE_RE.test(ct);
}

function clientAcceptsGzip(req) {
  return /\bgzip\b/i.test(String(req?.headers?.['accept-encoding'] || ''));
}

/**
 * 为静态资源设置分级 Cache-Control：
 *   - .html：no-cache，确保发版后入口页面立即刷新
 *   - /vendor/* 或带 ?v= 查询参数的脚本/样式：7 天强缓存
 *   - 其他未带版本号的静态文件：5 分钟短缓存
 */
export function applyStaticCacheHeaders(res, filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.html' || ext === '.htm') {
    res.setHeader('Cache-Control', 'no-cache');
    return;
  }
  const normalized = String(filePath || '');
  const isVendor = normalized.includes(`${path.sep}vendor${path.sep}`);
  if (isVendor) {
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    return;
  }
  const rawUrl = String(res?.req?.originalUrl || res?.req?.url || '');
  if (/[?&]v=[^&]+/.test(rawUrl)) {
    res.setHeader('Cache-Control', 'public, max-age=604800');
    return;
  }
  res.setHeader('Cache-Control', 'public, max-age=300');
}

/**
 * 创建基于 node:zlib 的 Express gzip 压缩中间件。
 */
export function createGzipMiddleware({ threshold = 1024, level = 6 } = {}) {
  return function gzipMiddleware(req, res, next) {
    if (req.method === 'HEAD') return next();

    const origWrite = res.write;
    const origEnd = res.end;
    const origWriteHead = res.writeHead;

    let decided = false;
    let shouldCompress = false;
    let gzipStream = null;
    let bufferedEndPending = false;
    let downstreamPaused = false;

    const cleanup = () => {
      res.write = origWrite;
      res.end = origEnd;
      res.writeHead = origWriteHead;
    };

    const canCompressNow = (lenHint = null) => {
      if (!isCompressibleResponse(req, res)) return false;
      appendVaryAcceptEncoding(res);
      if (!clientAcceptsGzip(req)) return false;
      if (lenHint !== null && lenHint < threshold) return false;
      return true;
    };

    const ensureGzipStream = () => {
      if (gzipStream) return gzipStream;
      gzipStream = zlib.createGzip({ level });
      gzipStream.on('data', (chunk) => {
        if (!res.writableEnded && !res.destroyed) {
          const ok = origWrite.call(res, chunk);
          if (!ok && gzipStream) {
            downstreamPaused = true;
            gzipStream.pause();
          }
        }
      });
      res.on('drain', () => {
        if (downstreamPaused && gzipStream) {
          downstreamPaused = false;
          gzipStream.resume();
        }
      });
      gzipStream.on('drain', () => {
        if (!downstreamPaused && !res.writableEnded && !res.destroyed) {
          res.emit('drain');
        }
      });
      gzipStream.on('end', () => {
        cleanup();
        if (!res.writableEnded && !res.destroyed) {
          origEnd.call(res);
        }
      });
      gzipStream.on('error', () => {
        cleanup();
        if (!res.writableEnded && !res.destroyed) {
          origEnd.call(res);
        }
      });
      res.once('close', () => {
        if (gzipStream) {
          try { gzipStream.destroy(); } catch {}
          gzipStream = null;
        }
      });
      return gzipStream;
    };

    res.writeHead = function patchedWriteHead(statusCode, reasonPhrase, headersObj) {
      let headers = headersObj;
      let reason = reasonPhrase;
      if (reason && typeof reason === 'object') {
        headers = reason;
        reason = undefined;
      }
      res.statusCode = statusCode;
      if (headers && typeof headers === 'object') {
        for (const [k, v] of Object.entries(headers)) {
          if (v !== undefined) res.setHeader(k, v);
        }
      }
      if (!decided) {
        const clHeader = res.getHeader('content-length');
        const clNum = clHeader !== undefined ? Number(clHeader) : null;
        decided = true;
        shouldCompress = canCompressNow(Number.isFinite(clNum) ? clNum : null);
        if (shouldCompress) {
          res.setHeader('Content-Encoding', 'gzip');
          res.removeHeader('Content-Length');
        }
      }
      return reason !== undefined
        ? origWriteHead.call(res, statusCode, reason)
        : origWriteHead.call(res, statusCode);
    };

    res.write = function patchedWrite(chunk, encoding, cb) {
      if (bufferedEndPending) return true;
      if (!decided) {
        const clHeader = res.getHeader('content-length');
        const clNum = clHeader !== undefined ? Number(clHeader) : null;
        decided = true;
        shouldCompress = canCompressNow(Number.isFinite(clNum) ? clNum : null);
        if (shouldCompress) {
          res.setHeader('Content-Encoding', 'gzip');
          res.removeHeader('Content-Length');
        }
      }
      if (!shouldCompress) {
        cleanup();
        return origWrite.call(res, chunk, encoding, cb);
      }
      const stream = ensureGzipStream();
      return stream.write(chunk, encoding, cb);
    };

    res.end = function patchedEnd(chunk, encoding, cb) {
      let endCb = cb;
      let enc = encoding;
      if (typeof enc === 'function') {
        endCb = enc;
        enc = undefined;
      }

      if (gzipStream || (decided && shouldCompress)) {
        const stream = ensureGzipStream();
        if (chunk != null && chunk.length !== 0) {
          stream.write(chunk, enc);
        }
        if (typeof endCb === 'function') {
          res.once('finish', endCb);
        }
        stream.end();
        return res;
      }

      if (chunk != null && !decided && !res.headersSent) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof enc === 'string' ? enc : 'utf8');
        decided = true;
        shouldCompress = canCompressNow(buf.length);
        if (!shouldCompress) {
          cleanup();
          return origEnd.call(res, buf, endCb);
        }
        bufferedEndPending = true;
        res.setHeader('Content-Encoding', 'gzip');
        res.removeHeader('Content-Length');
        zlib.gzip(buf, { level }, (err, compressed) => {
          if (res.writableEnded || res.destroyed) {
            if (typeof endCb === 'function') endCb();
            return;
          }
          cleanup();
          if (err || !compressed) {
            res.removeHeader('Content-Encoding');
            origEnd.call(res, buf, endCb);
            return;
          }
          if (!res.headersSent) {
            res.setHeader('Content-Length', String(compressed.length));
          }
          origEnd.call(res, compressed, endCb);
        });
        return res;
      }

      cleanup();
      return origEnd.call(res, chunk, enc, endCb);
    };

    return next();
  };
}
