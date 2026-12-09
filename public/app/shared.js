/**
 * 溪语 AI · 前端公共工具层 (window.XiyuUI)
 *
 * 提供跨页面复用的基础工具：
 *   - token 读取与 Bearer 请求头构造 (getToken / readToken / setToken / authHeaders)
 *   - 鉴权 fetch 与 401 跳转 (apiFetchJson)
 *   - HTML 转义 (escapeHtml / esc / escapeAttr)
 *   - 轻量 toast 提示 (showToast)
 *   - 图片读取/压缩与鉴权 Blob 加载 (readFileAsDataUrl / compressImageFile / fetchAuthedBlobUrl)
 *   - 360° 环拍拖拽控帧 (bindDragScrubVideo)
 *   - Lucide 图标安全渲染与 Service Worker 注册 (renderIcons / registerSW)
 *
 * Copyright (c) 2026 溪语 AI Contributors. MIT License.
 */
(function (global) {
  'use strict';

  function getToken() {
    try {
      return localStorage.getItem('xiyu_token') || localStorage.getItem('auth_token') || '';
    } catch {
      return '';
    }
  }

  function readToken(includeJwtFallback = true) {
    try {
      return localStorage.getItem('xiyu_token')
        || localStorage.getItem('auth_token')
        || (includeJwtFallback ? (localStorage.getItem('jwt_token') || sessionStorage.getItem('jwt_token') || '') : '');
    } catch {
      return '';
    }
  }

  function setToken(token) {
    try {
      if (token) {
        localStorage.setItem('xiyu_token', token);
      } else {
        localStorage.removeItem('xiyu_token');
        localStorage.removeItem('auth_token');
      }
    } catch {}
  }

  function authHeaders(extra, opts) {
    const o = opts || {};
    const h = Object.assign({ 'Content-Type': 'application/json' }, extra || {});
    const t = o.token != null
      ? o.token
      : (o.tokenKey ? (localStorage.getItem(o.tokenKey) || '') : readToken(o.includeJwtFallback !== false));
    if (t) h.Authorization = 'Bearer ' + t;
    return h;
  }

  async function apiFetchJson(url, opts) {
    const o = opts || {};
    const redirectUrl = o.redirectUrl === undefined ? '/app/auth.html' : o.redirectUrl;
    const tokenKey = o.tokenKey || null;
    const fetchOpts = Object.assign({}, o);
    delete fetchOpts.redirectUrl;
    delete fetchOpts.tokenKey;
    delete fetchOpts.token;
    fetchOpts.headers = authHeaders(o.headers, { token: o.token, tokenKey });
    if (fetchOpts.body && typeof fetchOpts.body === 'object' && !(fetchOpts.body instanceof FormData) && typeof fetchOpts.body !== 'string') {
      fetchOpts.body = JSON.stringify(fetchOpts.body);
    }
    const res = await fetch(url, fetchOpts);
    if (res.status === 401 && redirectUrl) {
      try { localStorage.removeItem(tokenKey || 'xiyu_token'); } catch {}
      location.href = redirectUrl;
      return null;
    }
    return res.json().catch(() => null);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function escapeAttr(value) {
    return escapeHtml(value).replace(/'/g, '&#039;');
  }

  function showToast(text, opts) {
    const o = opts || {};
    const el = document.getElementById(o.id || 'toast');
    if (!el) return;
    el.textContent = text;
    if (o.kind && o.classesByKind && o.classesByKind[o.kind]) {
      el.className = o.classesByKind[o.kind];
    }
    el.classList.remove('hidden');
    clearTimeout(el._xiyuToastTimer);
    el._xiyuToastTimer = setTimeout(() => el.classList.add('hidden'), o.duration || 2000);
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.onload = () => resolve(String(reader.result || ''));
      reader.readAsDataURL(file);
    });
  }

  function compressImageFile(file, maxEdge, quality) {
    const edge = maxEdge || 1280;
    const q = quality == null ? 0.88 : quality;
    return readFileAsDataUrl(file).then((raw) => new Promise((resolve) => {
      const img = new Image();
      img.onerror = () => resolve(raw);
      img.onload = () => {
        const scale = Math.min(1, edge / Math.max(img.width || 1, img.height || 1));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', q));
      };
      img.src = raw;
    }));
  }

  async function fetchAuthedBlobUrl(url, opts) {
    const o = opts || {};
    if (!url) return '';
    if (/^https?:\/\//i.test(url)) return url;
    const cache = o.cache || null;
    if (cache && cache.has(url)) return cache.get(url);
    const t = o.token != null ? o.token : getToken();
    try {
      const r = await fetch(url, { headers: t ? { Authorization: 'Bearer ' + t } : {} });
      if (r.status === 401 && o.redirectUrl) {
        try { localStorage.removeItem('xiyu_token'); } catch {}
        location.href = o.redirectUrl;
        return '';
      }
      if (!r.ok) return '';
      if (o.checkImageCt) {
        const ct = String(r.headers.get('content-type') || '').toLowerCase();
        if (ct && !ct.startsWith('image/') && !ct.includes('octet-stream')) return '';
      }
      const blob = await r.blob();
      if (blob.size < (o.minBytes == null ? 32 : o.minBytes)) return '';
      const objUrl = URL.createObjectURL(blob);
      if (cache) cache.set(url, objUrl);
      return objUrl;
    } catch {
      return '';
    }
  }

  function bindDragScrubVideo(containerEl, videoEl, opts) {
    const o = opts || {};
    const boundAttr = o.boundAttr || 'dragScrubBound';
    const activeAttr = o.activeAttr || 'dragScrubActive';
    const trackMoved = o.trackMoved !== false;
    if (!containerEl || !videoEl || containerEl.dataset[boundAttr] === '1') return;
    containerEl.dataset[boundAttr] = '1';
    let dragging = false;
    let startX = 0;
    let startTime = 0;
    let movedEnough = false;

    const finishDrag = (pointerId) => {
      if (!dragging) return;
      dragging = false;
      try {
        if (pointerId != null && containerEl.hasPointerCapture?.(pointerId)) {
          containerEl.releasePointerCapture(pointerId);
        }
      } catch {}
      if (trackMoved && movedEnough) {
        containerEl.dataset.wasDragged = '1';
        setTimeout(() => { delete containerEl.dataset.wasDragged; }, 90);
      }
      if (trackMoved && videoEl.dataset.manualPause !== '1') {
        videoEl.play().catch(() => {});
      }
    };

    containerEl.addEventListener('pointerdown', (ev) => {
      if (containerEl.dataset[activeAttr] !== '1') return;
      if (ev.button !== undefined && ev.button !== 0) return;
      if (ev.target && ev.target.closest && ev.target.closest('button')) return;
      dragging = true;
      movedEnough = false;
      startX = ev.clientX;
      startTime = Number(videoEl.currentTime) || 0;
      try { containerEl.setPointerCapture?.(ev.pointerId); } catch {}
    });

    containerEl.addEventListener('pointermove', (ev) => {
      if (!dragging) return;
      const dx = ev.clientX - startX;
      if (trackMoved && Math.abs(dx) > 6) movedEnough = true;
      if (trackMoved && !movedEnough) return;
      const dur = Number(videoEl.duration);
      if (!Number.isFinite(dur) || dur <= 0) return;
      if (!videoEl.paused) videoEl.pause();
      const spanPx = Math.max(200, (containerEl.clientWidth || 320) * 0.85);
      const next = (((startTime + (dx / spanPx) * dur) % dur) + dur) % dur;
      try { videoEl.currentTime = next; } catch {}
    });

    containerEl.addEventListener('pointerup', (ev) => finishDrag(ev.pointerId));
    containerEl.addEventListener('pointercancel', (ev) => finishDrag(ev.pointerId));
  }

  function renderIcons(root) {
    if (typeof global.lucide === 'undefined' || !global.lucide.createIcons) return;
    try {
      const opts = { attrs: { 'stroke-width': 1.8, 'aria-hidden': 'true' } };
      if (root) opts.root = root;
      global.lucide.createIcons(opts);
    } catch {}
  }

  function registerSW() {
    if ('serviceWorker' in navigator) {
      global.addEventListener('load', function () {
        navigator.serviceWorker.register('/sw.js').catch(function () {});
      });
    }
  }

  global.XiyuUI = {
    getToken,
    readToken,
    setToken,
    authHeaders,
    apiFetchJson,
    escapeHtml,
    esc: escapeHtml,
    escapeAttr,
    showToast,
    readFileAsDataUrl,
    compressImageFile,
    fetchAuthedBlobUrl,
    bindDragScrubVideo,
    renderIcons,
    registerSW,
  };
})(window);
