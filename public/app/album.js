/* 溪语 AI · 她的相册前端交互逻辑（Mac Photos 时间轴瀑布流 / 分类 / 灯箱 / 下载 / 同步删除 / 早期旧照纳管） */
(function () {
  'use strict';

  const CATEGORY_LABELS = {
    all: '全部',
    selfie: '自拍',
    wardrobe: '穿搭试穿',
    scenery: '风景',
    date: '约会合影',
    legacy: '早期旧照',
  };

  const CHANNEL_LABELS = {
    wechat: '微信聊天拍摄',
    web: '网页端 / 相册纳管',
    delivery_tick: '主动日程投递',
    proactive: '主动分享',
  };

  const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const $ = id => document.getElementById(id);
  const escHtml = s => String(s ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));

  let token = localStorage.getItem('xiyu_token') || '';
  let user = JSON.parse(localStorage.getItem('xiyu_user') || 'null');
  let companionId = null;

  let activeCategory = 'all';
  let density = localStorage.getItem('xiyu_album_density') === 'compact' ? 'compact' : 'comfortable';
  let selectMode = false;
  let inspectorOpen = localStorage.getItem('xiyu_album_inspector') !== '0';

  let items = [];
  let counts = { all: 0, selfie: 0, wardrobe: 0, scenery: 0, date: 0, legacy: 0 };
  let total = 0;
  let hasMore = false;
  let legacyStatus = { total_files: 0, unimported_count: 0, missing_r2_count: 0 };
  let r2Configured = false;
  let loading = false;

  const PAGE_SIZE = 60;
  const BATCH_DELETE_CHUNK = 100;
  const selectedIds = new Set();
  const blobCache = new Map();
  let loadSeq = 0;
  let activeAbort = null;
  let lightboxIndex = -1;
  let lightboxPhotoId = null;
  let pendingConfirm = null;
  let resizeTimer = null;

  function setStatus(msg, isError = false) {
    const el = $('album-status-msg');
    if (!el) return;
    if (!msg) {
      el.textContent = '';
      el.classList.add('hidden');
      el.classList.remove('is-error');
      return;
    }
    el.textContent = msg;
    el.classList.remove('hidden');
    el.classList.toggle('is-error', Boolean(isError));
  }

  async function apiFetch(url, init = {}) {
    const headers = { ...(init.headers || {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) };
    const resp = await fetch(url, { ...init, headers });
    if (resp.status === 401) {
      localStorage.removeItem('xiyu_token');
      location.href = '/app/auth.html';
    }
    return resp;
  }

  async function resolveBlobUrl(url) {
    if (!url) return '';
    if (blobCache.has(url)) return blobCache.get(url);
    const pending = (async () => {
      try {
        const r = await apiFetch(url);
        if (!r.ok) return '';
        const blob = await r.blob();
        if (!blob || blob.size < 32) return '';
        return URL.createObjectURL(blob);
      } catch {
        return '';
      }
    })();
    blobCache.set(url, pending);
    const resolved = await pending;
    if (resolved) blobCache.set(url, resolved);
    else blobCache.delete(url);
    return resolved;
  }

  function revokeBlobForItem(item) {
    if (!item?.image_url) return;
    const cached = blobCache.get(item.image_url);
    if (typeof cached === 'string' && cached.startsWith('blob:')) {
      try { URL.revokeObjectURL(cached); } catch {}
    }
    blobCache.delete(item.image_url);
  }

  function revokeAllBlobs() {
    for (const val of blobCache.values()) {
      if (typeof val === 'string' && val.startsWith('blob:')) {
        try { URL.revokeObjectURL(val); } catch {}
      }
    }
    blobCache.clear();
  }

  function shanghaiDateParts(ms) {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).map(p => [p.type, p.value]));
    return {
      ymd: `${parts.year}-${parts.month}-${parts.day}`,
      year: Number(parts.year),
      month: Number(parts.month),
      day: Number(parts.day),
      hm: `${parts.hour}:${parts.minute}`,
      hms: `${parts.hour}:${parts.minute}:${parts.second}`,
    };
  }

  function formatDayHeading(ymd) {
    const nowYmd = shanghaiDateParts(Date.now()).ymd;
    const yestYmd = shanghaiDateParts(Date.now() - 86_400_000).ymd;
    const [y, m, d] = ymd.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const weekday = WEEKDAYS_ZH[dt.getUTCDay()];
    if (ymd === nowYmd) return `今天 · ${m}月${d}日`;
    if (ymd === yestYmd) return `昨天 · ${m}月${d}日`;
    const curYear = shanghaiDateParts(Date.now()).year;
    return y === curYear ? `${m}月${d}日 · ${weekday}` : `${y}年${m}月${d}日 · ${weekday}`;
  }

  function getColumnCount() {
    const w = window.innerWidth || 1200;
    if (w < 640) return 2;
    if (w < 960) return density === 'compact' ? 4 : 3;
    if (w < 1280) return density === 'compact' ? 5 : 4;
    return density === 'compact' ? 6 : 4;
  }

  function estimateTileWeight(item) {
    const w = Number(item.width) || 0;
    const h = Number(item.height) || 0;
    if (w > 0 && h > 0) return Math.min(Math.max(h / w, 0.55), 1.9) + 0.08;
    if (item.aspect === '4:3') return 0.83;
    if (item.aspect === '1:1') return 1.08;
    return 1.41;
  }

  function computeTileAspectCss(item) {
    const w = Number(item.width) || 0;
    const h = Number(item.height) || 0;
    if (w > 0 && h > 0) return `${w} / ${h}`;
    if (item.aspect === '4:3') return '4 / 3';
    if (item.aspect === '1:1') return '1 / 1';
    return '3 / 4';
  }

  function attachTileImage(imgEl, item) {
    const fallbackAuth = async () => {
      const blobUrl = await resolveBlobUrl(item.image_url);
      if (blobUrl) {
        imgEl.src = blobUrl;
        imgEl.classList.add('is-loaded');
      }
    };
    imgEl.addEventListener('load', () => {
      imgEl.classList.add('is-loaded');
    });
    imgEl.addEventListener('error', () => {
      if (imgEl.dataset.fallbackTried === '1') return;
      imgEl.dataset.fallbackTried = '1';
      fallbackAuth();
    });

    if (item.public_url && /^https?:\/\//i.test(item.public_url)) {
      imgEl.src = item.public_url;
    } else {
      imgEl.dataset.fallbackTried = '1';
      fallbackAuth();
    }
  }

  function renderHeader() {
    if ($('album-total-pill')) $('album-total-pill').textContent = `${counts.all || 0} 张`;
    const btnLegacy = $('btn-import-legacy');
    if (btnLegacy) {
      const unimported = Number(legacyStatus?.unimported_count) || 0;
      const missingR2 = Number(legacyStatus?.missing_r2_count) || 0;
      if (unimported > 0) {
        btnLegacy.textContent = `📥 纳管早期旧照 (${unimported})`;
        btnLegacy.classList.remove('hidden');
      } else if (r2Configured && missingR2 > 0) {
        btnLegacy.textContent = `☁️ 补传 R2 (${missingR2})`;
        btnLegacy.classList.remove('hidden');
      } else {
        btnLegacy.classList.add('hidden');
      }
    }

    document.querySelectorAll('#album-category-bar [data-cat]').forEach(btn => {
      const cat = btn.dataset.cat;
      const active = cat === activeCategory;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      const badge = btn.querySelector('[data-badge]');
      if (badge) badge.textContent = String(counts[cat] ?? 0);
    });

    document.querySelectorAll('[data-density]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.density === density);
    });

    const selectBtn = $('btn-toggle-select');
    if (selectBtn) {
      selectBtn.classList.toggle('is-active', selectMode);
      selectBtn.textContent = selectMode ? '✓ 多选中' : '☑️ 多选';
    }
  }

  function renderBatchBar() {
    const bar = $('album-batch-bar');
    if (!bar) return;
    bar.classList.toggle('hidden', !selectMode);
    if (!selectMode) return;
    const count = selectedIds.size;
    if ($('album-batch-count')) $('album-batch-count').textContent = `已选 ${count} 张`;
    const delBtn = $('btn-batch-delete');
    if (delBtn) delBtn.disabled = count === 0;
  }

  function buildTileElement(item, globalIndex) {
    const tile = document.createElement('article');
    tile.className = 'album-tile' + (selectedIds.has(item.id) ? ' is-selected' : '');
    tile.dataset.photoId = item.id;
    tile.tabIndex = 0;

    const media = document.createElement('div');
    media.className = 'album-tile-media';
    media.style.aspectRatio = computeTileAspectCss(item);

    const placeholder = document.createElement('div');
    placeholder.className = 'album-tile-placeholder';
    placeholder.textContent = '加载中…';
    media.appendChild(placeholder);

    const img = document.createElement('img');
    img.className = 'album-tile-img';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = item.caption || item.activity || (CATEGORY_LABELS[item.category] || '照片');
    attachTileImage(img, item);
    media.appendChild(img);

    const topBar = document.createElement('div');
    topBar.className = 'album-tile-top';
    const catBadge = document.createElement('span');
    catBadge.className = 'album-tile-badge';
    catBadge.textContent = CATEGORY_LABELS[item.category] || '照片';
    topBar.appendChild(catBadge);

    if (selectMode) {
      const chk = document.createElement('span');
      chk.className = 'album-select-check';
      chk.textContent = selectedIds.has(item.id) ? '✓' : '';
      topBar.appendChild(chk);
    } else {
      const flags = document.createElement('span');
      flags.className = 'album-tile-flags';
      if (item.has_r2) {
        const dot = document.createElement('span');
        dot.className = 'album-flag-dot';
        dot.title = '已同步备份到 Cloudflare R2';
        dot.textContent = '☁️';
        flags.appendChild(dot);
      }
      if (item.delivered_count > 0) {
        const dot = document.createElement('span');
        dot.className = 'album-flag-dot';
        dot.title = `已通过微信发送 ${item.delivered_count} 次`;
        dot.textContent = '💬';
        flags.appendChild(dot);
      }
      topBar.appendChild(flags);
    }
    media.appendChild(topBar);

    const overlay = document.createElement('div');
    overlay.className = 'album-tile-overlay';
    const meta = document.createElement('div');
    meta.className = 'album-tile-meta';
    const timeEl = document.createElement('div');
    timeEl.className = 'album-tile-time';
    timeEl.textContent = shanghaiDateParts(item.created_at).hm;
    const capEl = document.createElement('div');
    capEl.className = 'album-tile-caption';
    capEl.textContent = item.caption || item.activity || item.pose_label || CATEGORY_LABELS[item.category] || '';
    meta.appendChild(timeEl);
    meta.appendChild(capEl);

    const actions = document.createElement('div');
    actions.className = 'album-tile-actions';

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'album-tile-btn';
    dlBtn.title = '下载原图';
    dlBtn.setAttribute('aria-label', '下载原图');
    dlBtn.textContent = '⬇️';
    dlBtn.addEventListener('click', ev => {
      ev.stopPropagation();
      downloadPhoto(item);
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'album-tile-btn is-danger';
    delBtn.title = '删除照片';
    delBtn.setAttribute('aria-label', '删除照片');
    delBtn.textContent = '🗑️';
    delBtn.addEventListener('click', ev => {
      ev.stopPropagation();
      requestDeleteSingle(item);
    });

    actions.appendChild(dlBtn);
    actions.appendChild(delBtn);
    overlay.appendChild(meta);
    overlay.appendChild(actions);
    media.appendChild(overlay);
    tile.appendChild(media);

    const activate = () => {
      if (selectMode) {
        if (selectedIds.has(item.id)) selectedIds.delete(item.id);
        else selectedIds.add(item.id);
        tile.classList.toggle('is-selected', selectedIds.has(item.id));
        const chk = tile.querySelector('.album-select-check');
        if (chk) chk.textContent = selectedIds.has(item.id) ? '✓' : '';
        renderBatchBar();
      } else {
        openLightbox(globalIndex);
      }
    };

    tile.addEventListener('click', activate);
    tile.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        activate();
      }
    });

    return tile;
  }

  function renderTimeline() {
    const container = $('album-timeline');
    const emptyEl = $('album-empty');
    const loadMoreWrap = $('album-load-more-wrap');
    if (!container) return;

    container.innerHTML = '';
    if (!items.length) {
      if (emptyEl) {
        if (loading) {
          emptyEl.classList.add('hidden');
        } else {
          emptyEl.classList.remove('hidden');
          const unimported = Number(legacyStatus?.unimported_count) || 0;
          if ($('album-empty-icon')) $('album-empty-icon').textContent = activeCategory === 'legacy' ? '🎞️' : '📸';
          if ($('album-empty-title')) {
            $('album-empty-title').textContent = activeCategory === 'all' ? '相册里还没有照片' : `「${CATEGORY_LABELS[activeCategory]}」暂无照片`;
          }
          if ($('album-empty-sub')) {
            $('album-empty-sub').textContent = unimported > 0
              ? `检测到本地目录中还有 ${unimported} 张早期生成旧照尚未纳管，点击下方按钮可一键导入时间轴并同步备份到 Cloudflare R2。`
              : '在微信和她聊天要照片、去赛博试衣间换装或约会打卡，照片都会自动出现在这里。';
          }
          const actionsEl = $('album-empty-actions');
          if (actionsEl) {
            actionsEl.innerHTML = '';
            if (unimported > 0) {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'album-primary-btn';
              btn.textContent = `📥 一键纳管早期旧照 (${unimported} 张) 并补传 R2`;
              btn.addEventListener('click', triggerLegacyImport);
              actionsEl.appendChild(btn);
            }
            const wardLink = document.createElement('a');
            wardLink.href = '/app/wardrobe.html';
            wardLink.className = 'album-ghost-btn';
            wardLink.textContent = '🪞 去赛博试衣间拍一张';
            actionsEl.appendChild(wardLink);
          }
        }
      }
      if (loadMoreWrap) loadMoreWrap.classList.add('hidden');
      renderBatchBar();
      return;
    }

    if (emptyEl) emptyEl.classList.add('hidden');

    const groups = [];
    const groupMap = new Map();
    items.forEach((item, index) => {
      const ymd = shanghaiDateParts(item.created_at).ymd;
      let grp = groupMap.get(ymd);
      if (!grp) {
        grp = { ymd, entries: [] };
        groupMap.set(ymd, grp);
        groups.push(grp);
      }
      grp.entries.push({ item, index });
    });

    const colCount = getColumnCount();

    for (const grp of groups) {
      const section = document.createElement('section');
      section.className = 'album-day-section';

      const header = document.createElement('div');
      header.className = 'album-day-header';
      header.innerHTML = `<h2 class="album-day-title">${escHtml(formatDayHeading(grp.ymd))}</h2><span class="album-day-count">${grp.entries.length} 张</span>`;
      section.appendChild(header);

      const masonry = document.createElement('div');
      masonry.className = 'album-masonry' + (density === 'compact' ? ' is-compact' : '');
      const cols = [];
      const heights = [];
      for (let i = 0; i < colCount; i++) {
        const col = document.createElement('div');
        col.className = 'album-col';
        cols.push(col);
        heights.push(0);
        masonry.appendChild(col);
      }

      for (const entry of grp.entries) {
        let minIdx = 0;
        for (let i = 1; i < colCount; i++) {
          if (heights[i] < heights[minIdx]) minIdx = i;
        }
        cols[minIdx].appendChild(buildTileElement(entry.item, entry.index));
        heights[minIdx] += estimateTileWeight(entry.item);
      }

      section.appendChild(masonry);
      container.appendChild(section);
    }

    if (loadMoreWrap) {
      loadMoreWrap.classList.toggle('hidden', !hasMore);
      const btnMore = $('btn-load-more');
      if (btnMore) {
        const remaining = Math.max(0, total - items.length);
        btnMore.textContent = remaining > 0 ? `加载更多照片（还有 ${remaining} 张）` : '加载更多照片';
        btnMore.disabled = loading;
      }
    }

    renderBatchBar();
  }

  async function loadAlbum({
    append = false,
    minLimit = 0,
    preferredLightboxId = null,
    fallbackLightboxIndex = -1,
  } = {}) {
    if (!companionId) return;
    if (append && loading) return;

    const loadingEl = $('album-loading');
    const reqCat = activeCategory;

    if (append) {
      const seq = ++loadSeq;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      activeAbort = controller;
      loading = true;
      try {
        const params = new URLSearchParams({
          category: reqCat,
          limit: String(PAGE_SIZE),
          offset: String(items.length),
        });
        const r = await apiFetch(`/api/companions/${companionId}/album?${params}`, {
          signal: controller?.signal,
        });
        const d = await r.json().catch(() => ({}));
        if (seq !== loadSeq || reqCat !== activeCategory) return;
        if (!r.ok || !d?.ok) {
          setStatus(d?.error || '相册加载失败', true);
          return;
        }
        const data = d.data || {};
        if (data.companion?.name && $('album-companion-name')) {
          $('album-companion-name').textContent = data.companion.name;
        }
        counts = data.counts || counts;
        total = Number(data.total) || 0;
        hasMore = Boolean(data.has_more);
        legacyStatus = data.legacy_status || legacyStatus;
        r2Configured = Boolean(data.r2_configured);

        const newItems = Array.isArray(data.items) ? data.items : [];
        const seen = new Set(items.map(it => it.id));
        for (const it of newItems) if (!seen.has(it.id)) items.push(it);
        renderHeader();
        renderTimeline();
      } catch (e) {
        if (e?.name === 'AbortError' || seq !== loadSeq) return;
        setStatus('网络异常：' + (e.message || '加载失败'), true);
      } finally {
        if (seq === loadSeq) {
          loading = false;
          activeAbort = null;
          if (loadingEl) loadingEl.classList.add('hidden');
          const btnMore = $('btn-load-more');
          if (btnMore) btnMore.disabled = false;
        }
      }
      return;
    }

    if (activeAbort) {
      try { activeAbort.abort(); } catch {}
    }
    const seq = ++loadSeq;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeAbort = controller;
    loading = true;
    if (!items.length && loadingEl) loadingEl.classList.remove('hidden');

    try {
      const targetLimit = Math.max(PAGE_SIZE, minLimit);
      const collected = [];
      const seenIds = new Set();
      let offset = 0;
      let lastData = null;

      while (collected.length < targetLimit) {
        const remaining = targetLimit - collected.length;
        const chunkLimit = Math.min(120, Math.max(PAGE_SIZE, remaining));
        const params = new URLSearchParams({
          category: reqCat,
          limit: String(chunkLimit),
          offset: String(offset),
        });
        const r = await apiFetch(`/api/companions/${companionId}/album?${params}`, {
          signal: controller?.signal,
        });
        const d = await r.json().catch(() => ({}));
        if (seq !== loadSeq || reqCat !== activeCategory) return;
        if (!r.ok || !d?.ok) {
          setStatus(d?.error || '相册加载失败', true);
          return;
        }
        lastData = d.data || {};
        const pageItems = Array.isArray(lastData.items) ? lastData.items : [];
        for (const it of pageItems) {
          if (!seenIds.has(it.id)) {
            seenIds.add(it.id);
            collected.push(it);
          }
        }
        offset += pageItems.length;
        if (!lastData.has_more || !pageItems.length) break;
      }

      if (seq !== loadSeq || reqCat !== activeCategory) return;
      if (lastData?.companion?.name && $('album-companion-name')) {
        $('album-companion-name').textContent = lastData.companion.name;
      }
      counts = lastData?.counts || counts;
      total = Number(lastData?.total) || 0;
      hasMore = Boolean(lastData?.has_more);
      legacyStatus = lastData?.legacy_status || legacyStatus;
      r2Configured = Boolean(lastData?.r2_configured);
      items = collected;

      for (const id of [...selectedIds]) {
        if (!items.some(it => it.id === id)) selectedIds.delete(id);
      }
      if (lightboxIndex >= 0 || preferredLightboxId) {
        syncLightboxAfterUpdate(
          preferredLightboxId ?? lightboxPhotoId,
          fallbackLightboxIndex >= 0 ? fallbackLightboxIndex : lightboxIndex,
        );
      }
      renderHeader();
      renderTimeline();
    } catch (e) {
      if (e?.name === 'AbortError' || seq !== loadSeq) return;
      setStatus('网络异常：' + (e.message || '加载失败'), true);
    } finally {
      if (seq === loadSeq) {
        loading = false;
        activeAbort = null;
        if (loadingEl) loadingEl.classList.add('hidden');
        const btnMore = $('btn-load-more');
        if (btnMore) btnMore.disabled = false;
        if (!items.length) renderTimeline();
      }
    }
  }

  async function downloadPhoto(item) {
    if (!item) return;
    setStatus('正在获取原图下载…');
    try {
      const r = await apiFetch(item.download_url || (item.image_url + '?download=1'));
      if (!r.ok) {
        setStatus('下载失败：原图不可用', true);
        return;
      }
      const blob = await r.blob();
      const cd = r.headers.get('Content-Disposition') || '';
      const m = cd.match(/filename="([^"]+)"/i);
      const ymd = shanghaiDateParts(item.created_at).ymd;
      const fallbackExt = blob.type === 'image/jpeg' ? 'jpg' : blob.type === 'image/webp' ? 'webp' : 'png';
      const fileName = m ? m[1] : `suqing_${ymd}_${String(item.id).slice(0, 10)}.${fallbackExt}`;

      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objUrl), 2500);
      setStatus(`已开始下载原图：${fileName}`);
    } catch (e) {
      setStatus('下载失败：' + (e.message || '网络错误'), true);
    }
  }

  function renderLightbox() {
    const lb = $('album-lightbox');
    if (!lb) return;
    if (lightboxIndex < 0 || lightboxIndex >= items.length) {
      lb.classList.add('hidden');
      return;
    }
    const item = items[lightboxIndex];
    lb.classList.remove('hidden');

    const parts = shanghaiDateParts(item.created_at);
    if ($('lb-cat-pill')) $('lb-cat-pill').textContent = CATEGORY_LABELS[item.category] || '照片';
    if ($('lb-date-label')) $('lb-date-label').textContent = `${parts.ymd} ${parts.hm}`;
    if ($('lb-caption-label')) $('lb-caption-label').textContent = item.caption || item.activity || '';

    const imgEl = $('lb-img');
    if (imgEl) {
      imgEl.dataset.fallbackTried = '';
      if (item.public_url && /^https?:\/\//i.test(item.public_url)) {
        imgEl.onerror = async () => {
          if (imgEl.dataset.fallbackTried === '1') return;
          imgEl.dataset.fallbackTried = '1';
          const u = await resolveBlobUrl(item.image_url);
          if (u && items[lightboxIndex]?.id === item.id) imgEl.src = u;
        };
        imgEl.src = item.public_url;
      } else {
        imgEl.onerror = null;
        resolveBlobUrl(item.image_url).then(u => {
          if (u && items[lightboxIndex]?.id === item.id) imgEl.src = u;
        });
      }
    }

    if ($('btn-lb-prev')) $('btn-lb-prev').disabled = lightboxIndex <= 0;
    if ($('btn-lb-next')) $('btn-lb-next').disabled = lightboxIndex >= items.length - 1;

    const insp = $('lb-inspector');
    const infoBtn = $('btn-lb-info');
    if (insp) insp.classList.toggle('hidden', !inspectorOpen);
    if (infoBtn) {
      infoBtn.classList.toggle('is-active', inspectorOpen);
      infoBtn.setAttribute('aria-pressed', inspectorOpen ? 'true' : 'false');
    }

    const metaList = $('lb-meta-list');
    if (metaList) {
      const dims = item.width && item.height ? `${item.width} × ${item.height}` : '未知';
      const aspectText = item.aspect ? ` · ${item.aspect}` : '';
      const rows = [
        ['拍摄时间', `${parts.ymd} ${parts.hms} (CST)`],
        ['相册分类', CATEGORY_LABELS[item.category] || item.kind],
        ['分辨率 / 比例', `${dims}${aspectText}`],
        ['姿势 / 表情', [item.pose_label, item.expression_label].filter(Boolean).join(' · ') || '自然'],
        ['场景 / 配文', item.caption || item.activity || '无'],
        ['生成渠道', CHANNEL_LABELS[item.source_channel] || item.source_channel],
        ['云端备份', item.has_r2 ? '☁️ Cloudflare R2 + 本地原图' : '💾 仅本地磁盘'],
        ['微信投递', item.delivered_count > 0 ? `已送达 ${item.delivered_count} 次` : '仅本地留影'],
      ];
      metaList.innerHTML = rows.map(([k, v]) => `
        <div class="album-meta-row">
          <dt>${escHtml(k)}</dt>
          <dd>${escHtml(v)}</dd>
        </div>
      `).join('');
    }
  }

  function openLightbox(idx) {
    lightboxIndex = idx;
    lightboxPhotoId = items[idx]?.id || null;
    renderLightbox();
  }

  function closeLightbox() {
    lightboxIndex = -1;
    lightboxPhotoId = null;
    renderLightbox();
  }

  function syncLightboxAfterUpdate(preferredId, fallbackIdx = 0) {
    if (!items.length) {
      closeLightbox();
      return;
    }
    if (preferredId) {
      const idx = items.findIndex(it => it.id === preferredId);
      if (idx >= 0) {
        lightboxIndex = idx;
        lightboxPhotoId = items[idx].id;
        renderLightbox();
        return;
      }
    }
    if (fallbackIdx >= 0) {
      lightboxIndex = Math.min(Math.max(fallbackIdx, 0), items.length - 1);
      lightboxPhotoId = items[lightboxIndex]?.id || null;
      renderLightbox();
      return;
    }
    closeLightbox();
  }

  function openConfirm({ title, desc, onConfirm }) {
    pendingConfirm = onConfirm;
    if ($('confirm-title')) $('confirm-title').textContent = title;
    if ($('confirm-desc')) $('confirm-desc').textContent = desc;
    $('album-confirm-modal')?.classList.remove('hidden');
  }

  function closeConfirm() {
    pendingConfirm = null;
    $('album-confirm-modal')?.classList.add('hidden');
  }

  function requestDeleteSingle(item) {
    if (!item) return;
    openConfirm({
      title: '确认彻底删除这张照片？',
      desc: '删除后将同步移除数据库记录、本地原图文件与 Cloudflare R2 对象（若它关联了衣橱单品源图，源图会被保留），且不可撤销。',
      onConfirm: async () => {
        const r = await apiFetch(`/api/companions/${companionId}/album/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d?.ok) throw new Error(d?.error || '删除失败');

        const resData = d.data || {};
        const wasOpen = lightboxIndex >= 0;
        const oldIdx = lightboxIndex;
        const loadedBefore = items.length;
        const nextPreferredId = wasOpen
          ? (items[oldIdx + 1]?.id || items[oldIdx - 1]?.id || null)
          : null;

        revokeBlobForItem(item);
        selectedIds.delete(item.id);
        items = items.filter(it => it.id !== item.id);
        if (wasOpen) {
          syncLightboxAfterUpdate(nextPreferredId, oldIdx);
        }

        if (resData.cleanup_partial) {
          const reasonLabel = {
            failed: '清理失败',
            skipped_unconfigured: '未配置（未清理）',
            skipped_unsafe: '路径受限（未清理）',
          };
          const parts = [];
          if (reasonLabel[resData.local_status]) parts.push(`本地原图${reasonLabel[resData.local_status]}`);
          if (reasonLabel[resData.r2_status]) parts.push(`Cloudflare R2 对象${reasonLabel[resData.r2_status]}`);
          setStatus(`已从相册移除记录，但${parts.join('、') || '部分资产未完成清理'}。`, true);
        } else if (resData.local_status === 'preserved_shared' || resData.r2_status === 'preserved_shared') {
          setStatus('已从相册移除该照片（关联的衣橱源图已保留）。');
        } else {
          setStatus('已彻底删除该照片并同步清理关联资产。');
        }

        await loadAlbum({
          append: false,
          minLimit: Math.max(PAGE_SIZE, loadedBefore - 1),
          preferredLightboxId: wasOpen ? (lightboxPhotoId || nextPreferredId) : null,
          fallbackLightboxIndex: wasOpen ? oldIdx : -1,
        });
      },
    });
  }

  function requestDeleteBatch() {
    const ids = [...selectedIds];
    if (!ids.length) return;
    openConfirm({
      title: `确认彻底删除选中的 ${ids.length} 张照片？`,
      desc: '批量删除将同步清理数据库记录、本地原图文件与 Cloudflare R2 对象（超过 100 张将自动分批执行），且不可撤销。',
      onConfirm: async () => {
        const loadedBefore = items.length;
        const deletedSet = new Set();
        const unprocessedSet = new Set();
        let failedLocalTotal = 0;
        let failedR2Total = 0;
        let preservedSharedTotal = 0;
        let lastErr = '';

        for (let i = 0; i < ids.length; i += BATCH_DELETE_CHUNK) {
          const chunk = ids.slice(i, i + BATCH_DELETE_CHUNK);
          try {
            const r = await apiFetch(`/api/companions/${companionId}/album/batch-delete`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ photo_ids: chunk }),
            });
            const d = await r.json().catch(() => ({}));
            if (!r.ok || !d?.ok) {
              for (const id of chunk) unprocessedSet.add(id);
              lastErr = d?.error || `HTTP ${r.status}`;
              continue;
            }
            const resData = d.data || {};
            const chunkDeleted = Array.isArray(resData.deleted_ids) ? resData.deleted_ids : [];
            const chunkDeletedSet = new Set(chunkDeleted);
            for (const id of chunkDeleted) deletedSet.add(id);
            for (const id of chunk) {
              if (!chunkDeletedSet.has(id)) unprocessedSet.add(id);
            }
            failedLocalTotal += Number(resData.failed_local_count) || 0;
            failedR2Total += Number(resData.failed_r2_count) || 0;
            preservedSharedTotal += Number(resData.preserved_shared_count) || 0;
          } catch (e) {
            for (const id of chunk) unprocessedSet.add(id);
            lastErr = e.message || '网络异常';
          }
        }

        for (const it of items) if (deletedSet.has(it.id)) revokeBlobForItem(it);
        for (const id of deletedSet) selectedIds.delete(id);

        await loadAlbum({
          append: false,
          minLimit: Math.max(PAGE_SIZE, loadedBefore - deletedSet.size),
        });

        const remainingUnprocessed = [...unprocessedSet].filter(id => items.some(it => it.id === id));
        if (remainingUnprocessed.length > 0) {
          selectMode = true;
          selectedIds.clear();
          for (const id of remainingUnprocessed) selectedIds.add(id);
          renderHeader();
          renderTimeline();
          setStatus(
            `已删除 ${deletedSet.size} 张，另有 ${remainingUnprocessed.length} 张未处理${lastErr ? `（${lastErr}）` : ''}，已保留选中以便重试。`,
            true,
          );
          return;
        }

        selectMode = false;
        selectedIds.clear();
        renderHeader();
        renderTimeline();
        if (failedLocalTotal > 0 || failedR2Total > 0) {
          setStatus(
            `已删除 ${deletedSet.size} 张，但有 ${failedLocalTotal} 份本地原图、${failedR2Total} 个 Cloudflare R2 对象未完成清理。`,
            true,
          );
        } else if (preservedSharedTotal > 0) {
          setStatus(`已批量删除 ${deletedSet.size} 张照片（其中 ${preservedSharedTotal} 张关联的衣橱源图已保留）。`);
        } else {
          setStatus(`已批量删除 ${deletedSet.size} 张照片并同步清理关联资产。`);
        }
      },
    });
  }

  async function triggerLegacyImport() {
    if (!companionId) return;
    const btn = $('btn-import-legacy');
    if (btn) btn.disabled = true;
    setStatus('正在扫描早期旧照并同步补传至 Cloudflare R2，请稍候…');
    try {
      const r = await apiFetch(`/api/companions/${companionId}/album/import-legacy`, { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d?.ok) {
        setStatus(d?.error || '纳管失败', true);
        return;
      }
      const res = d.data || {};
      setStatus(`早期旧照同步完成：扫描 ${res.scanned || 0} 张，新纳管 ${res.imported || 0} 张，补传 R2 ${res.r2_uploaded || 0} 张，跳过 ${res.skipped || 0} 张。`);
      await loadAlbum();
    } catch (e) {
      setStatus('纳管失败：' + (e.message || '网络异常'), true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function resolveCompanion() {
    if (!token) {
      location.href = '/app/auth.html';
      return false;
    }
    const qp = new URLSearchParams(location.search);
    const paramCid = qp.get('companion_id');
    if (paramCid && /^\d+$/.test(paramCid)) {
      companionId = paramCid;
      return true;
    }
    if (!user) {
      const r = await apiFetch('/api/auth/me');
      const d = await r.json().catch(() => ({}));
      if (d?.ok && d.data?.user) {
        user = { id: d.data.user.id, username: d.data.user.display_name || d.data.user.username };
        localStorage.setItem('xiyu_user', JSON.stringify(user));
      }
    }
    const uidParam = user?.id ? ('?user_id=' + encodeURIComponent(user.id)) : '';
    const cr = await apiFetch('/api/me/companion' + uidParam);
    const cd = await cr.json().catch(() => ({}));
    if (cr.ok && cd?.ok && cd.data?.companion_id) {
      companionId = String(cd.data.companion_id);
      if (cd.data.companion?.name && $('album-companion-name')) {
        $('album-companion-name').textContent = cd.data.companion.name;
      }
      try { localStorage.setItem('xiyu_companion_id', companionId); } catch {}
      return true;
    }
    companionId = localStorage.getItem('xiyu_companion_id');
    return Boolean(companionId);
  }

  function bindEvents() {
    document.querySelectorAll('#album-category-bar [data-cat]').forEach(btn => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.cat;
        if (!next || next === activeCategory) return;
        activeCategory = next;
        items = [];
        total = 0;
        hasMore = false;
        selectedIds.clear();
        closeLightbox();
        setStatus('');
        renderHeader();
        renderTimeline();
        loadAlbum({ append: false });
      });
    });

    document.querySelectorAll('[data-density]').forEach(btn => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.density === 'compact' ? 'compact' : 'comfortable';
        if (next === density) return;
        density = next;
        try { localStorage.setItem('xiyu_album_density', density); } catch {}
        renderHeader();
        renderTimeline();
      });
    });

    $('btn-toggle-select')?.addEventListener('click', () => {
      selectMode = !selectMode;
      if (!selectMode) selectedIds.clear();
      renderHeader();
      renderTimeline();
    });

    $('btn-exit-select')?.addEventListener('click', () => {
      selectMode = false;
      selectedIds.clear();
      renderHeader();
      renderTimeline();
    });

    $('btn-select-all')?.addEventListener('click', () => {
      if (loading) return;
      for (const it of items) selectedIds.add(it.id);
      renderTimeline();
    });

    $('btn-clear-select')?.addEventListener('click', () => {
      selectedIds.clear();
      renderTimeline();
    });

    $('btn-batch-delete')?.addEventListener('click', requestDeleteBatch);
    $('btn-import-legacy')?.addEventListener('click', triggerLegacyImport);
    $('btn-refresh')?.addEventListener('click', () => { setStatus(''); loadAlbum(); });
    $('btn-load-more')?.addEventListener('click', () => loadAlbum({ append: true }));

    $('btn-lb-close')?.addEventListener('click', closeLightbox);
    $('btn-lb-prev')?.addEventListener('click', () => {
      if (lightboxIndex > 0) {
        lightboxIndex--;
        lightboxPhotoId = items[lightboxIndex]?.id || null;
        renderLightbox();
      }
    });
    $('btn-lb-next')?.addEventListener('click', () => {
      if (lightboxIndex < items.length - 1) {
        lightboxIndex++;
        lightboxPhotoId = items[lightboxIndex]?.id || null;
        renderLightbox();
      }
    });
    $('btn-lb-info')?.addEventListener('click', () => {
      inspectorOpen = !inspectorOpen;
      try { localStorage.setItem('xiyu_album_inspector', inspectorOpen ? '1' : '0'); } catch {}
      renderLightbox();
    });
    $('btn-lb-download')?.addEventListener('click', () => {
      const item = items[lightboxIndex];
      if (item) downloadPhoto(item);
    });
    $('btn-lb-delete')?.addEventListener('click', () => {
      const item = items[lightboxIndex];
      if (item) requestDeleteSingle(item);
    });

    $('btn-confirm-cancel')?.addEventListener('click', closeConfirm);
    $('btn-confirm-ok')?.addEventListener('click', async () => {
      if (!pendingConfirm) return;
      const fn = pendingConfirm;
      const okBtn = $('btn-confirm-ok');
      if (okBtn) okBtn.disabled = true;
      try {
        await fn();
        closeConfirm();
      } catch (e) {
        closeConfirm();
        setStatus(e.message || '删除操作失败', true);
      } finally {
        if (okBtn) okBtn.disabled = false;
      }
    });

    document.addEventListener('keydown', ev => {
      if (!$('album-confirm-modal')?.classList.contains('hidden')) {
        if (ev.key === 'Escape') closeConfirm();
        return;
      }
      if (lightboxIndex >= 0) {
        if (ev.key === 'Escape') closeLightbox();
        else if (ev.key === 'ArrowLeft' && lightboxIndex > 0) {
          lightboxIndex--;
          lightboxPhotoId = items[lightboxIndex]?.id || null;
          renderLightbox();
        } else if (ev.key === 'ArrowRight' && lightboxIndex < items.length - 1) {
          lightboxIndex++;
          lightboxPhotoId = items[lightboxIndex]?.id || null;
          renderLightbox();
        }
      }
    });

    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (items.length) renderTimeline();
      }, 140);
    });

    window.addEventListener('beforeunload', revokeAllBlobs);
  }

  async function init() {
    bindEvents();
    renderHeader();
    const okCompanion = await resolveCompanion();
    if (!okCompanion) {
      $('album-loading')?.classList.add('hidden');
      $('album-no-companion')?.classList.remove('hidden');
      return;
    }
    await loadAlbum();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
