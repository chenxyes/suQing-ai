/**
 * 跨模块共享基础工具：宽松 JSON 提取、Data URL 图片解码、图片拉取与 MIME 推断。
 */

const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/**
 * 从可能含 markdown 围栏、前后解释文字或末尾被截断的文本中提取 JSON。
 * @param {string} raw
 * @param {{ objectOnly?: boolean, recoverItemsArray?: boolean }} [opts]
 */
export function parseLooseJson(raw, { objectOnly = false, recoverItemsArray = false } = {}) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  let parsed = null;
  if (!recoverItemsArray) {
    try { parsed = JSON.parse(cleaned); } catch {}
  }
  if (!parsed) {
    const start = cleaned.indexOf('{');
    if (start >= 0) {
      if (recoverItemsArray) {
        const tail = cleaned.slice(start);
        try { parsed = JSON.parse(tail); } catch {}
        if (!parsed) {
          const itemsKey = tail.indexOf('"items"');
          const lastItemEnd = tail.lastIndexOf('}');
          if (itemsKey >= 0 && lastItemEnd > itemsKey) {
            try { parsed = JSON.parse(`${tail.slice(0, lastItemEnd + 1)}]}`); } catch {}
          }
        }
      } else {
        const end = cleaned.lastIndexOf('}');
        if (end > start) {
          try { parsed = JSON.parse(cleaned.slice(start, end + 1)); } catch {}
        }
      }
    }
  }
  if (!parsed) return null;
  if (objectOnly && (typeof parsed !== 'object' || Array.isArray(parsed))) return null;
  return parsed;
}

/**
 * 解码 data:image/...;base64,... 字符串，返回 { buffer, mime, ext } 或 null。
 * @param {string} raw
 * @param {{ maxBytes?: number, minBytes?: number, allowedSubtypes?: string[] | null }} [opts]
 */
export function decodeDataUrlImage(raw, { maxBytes = Infinity, minBytes = 1, allowedSubtypes = null } = {}) {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^data:image\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) return null;
  const subtype = m[1].toLowerCase();
  if (allowedSubtypes && !allowedSubtypes.includes(subtype)) return null;
  const normSub = subtype === 'jpg' ? 'jpeg' : subtype;
  const mime = `image/${normSub}`;
  const buffer = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (buffer.length < minBytes || buffer.length > maxBytes) return null;
  const ext = MIME_TO_EXT[mime] || (subtype.includes('jpeg') || subtype.includes('jpg') ? 'jpg' : subtype.includes('webp') ? 'webp' : subtype.includes('gif') ? 'gif' : 'png');
  return { buffer, mime, ext };
}

/** 根据文件路径或扩展名返回图片 MIME 类型。 */
export function mimeFromImagePath(filePath = '', fallbackMime = 'image/png') {
  const ext = String(filePath || '').toLowerCase().match(/\.(png|jpe?g|webp|gif)$/)?.[1];
  if (ext === 'png') return 'image/png';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return fallbackMime;
}

/** 下载远程图片并返回 { buffer, mime, ext }，供生成结果转存/转 data URL 共用。 */
export async function fetchImageOutputBuffer(url, { timeoutMs = 45_000, errorPrefix = 'download image' } = {}) {
  const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!resp.ok) throw new Error(`${errorPrefix} HTTP ${resp.status}`);
  const rawCt = (resp.headers.get('content-type') || 'image/png').split(';')[0].trim().toLowerCase();
  const mime = rawCt.startsWith('image/') ? (rawCt === 'image/jpg' ? 'image/jpeg' : rawCt) : 'image/png';
  const ext = MIME_TO_EXT[mime] || (mime.includes('jpeg') ? 'jpg' : mime.includes('webp') ? 'webp' : 'png');
  const buffer = Buffer.from(await resp.arrayBuffer());
  return { buffer, mime, ext };
}
