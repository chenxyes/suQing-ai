/* 苏晴 SuQing · 赛博试衣间主逻辑（19细分槽位 · 自动2-Pass · 多生图引擎 · 360°/3D舞台） */
(function () {
  'use strict';

  const SLOT_META = [
    // 左列：整套 + 头部 & 配饰（9）
    { key: 'full_outfit', side: 'left', emoji: '✨', label: '整套穿搭', short: '整套', cap: 1 },
    { key: 'headwear', side: 'left', emoji: '🎩', label: '帽子/头饰', short: '帽子', cap: 1 },
    { key: 'hair_acc', side: 'left', emoji: '🎀', label: '发卡/发饰', short: '发饰', cap: 3 },
    { key: 'eyewear', side: 'left', emoji: '🕶️', label: '眼镜/墨镜', short: '眼镜', cap: 1 },
    { key: 'earrings', side: 'left', emoji: '✨', label: '耳环/耳饰', short: '耳饰', cap: 1 },
    { key: 'neckwear', side: 'left', emoji: '🧣', label: '颈饰/围巾', short: '颈饰', cap: 2 },
    { key: 'hand_acc', side: 'left', emoji: '🧤', label: '手饰/手套', short: '手饰', cap: 3 },
    { key: 'bag', side: 'left', emoji: '👜', label: '包包', short: '包包', cap: 1 },
    { key: 'accessory', side: 'left', emoji: '🪅', label: '其他配饰', short: '配饰', cap: 3 },
    // 右列：上装3层 + 连衣裙 + 下装3层 + 足部3层（10）
    { key: 'outerwear', side: 'right', emoji: '🧥', label: '外套', short: '外套', cap: 1 },
    { key: 'top', side: 'right', emoji: '👚', label: '上衣', short: '上衣', cap: 1 },
    { key: 'inner_top', side: 'right', emoji: '🩱', label: '内衣/内搭', short: '内搭', cap: 1, inner: true },
    { key: 'dress', side: 'right', emoji: '👗', label: '连衣裙/礼服', short: '连衣裙', cap: 1 },
    { key: 'bottom', side: 'right', emoji: '👖', label: '下装/半身裙', short: '下装', cap: 1 },
    { key: 'safety_shorts', side: 'right', emoji: '🩳', label: '安全裤', short: '安全裤', cap: 1, inner: true },
    { key: 'inner_bottom', side: 'right', emoji: '🩲', label: '贴身底裤', short: '底裤', cap: 1, inner: true },
    { key: 'tights', side: 'right', emoji: '🦵', label: '丝袜/打底', short: '丝袜', cap: 1 },
    { key: 'socks', side: 'right', emoji: '🧦', label: '袜子/运动袜', short: '袜子', cap: 1 },
    { key: 'shoes', side: 'right', emoji: '👟', label: '鞋子/长靴', short: '鞋子', cap: 1 },
  ];
  const SLOT_BY_KEY = Object.fromEntries(SLOT_META.map(s => [s.key, s]));
  const INNER_SLOTS = new Set(['inner_top', 'inner_bottom', 'safety_shorts']);

  const SEASONS = [
    { key: 'all', label: '全部季节' },
    { key: 'spring', label: '🌸 春' },
    { key: 'summer', label: '☀️ 夏' },
    { key: 'autumn', label: '🍁 秋' },
    { key: 'winter', label: '❄️ 冬' },
    { key: 'all_season', label: '✨ 四季' },
  ];
  const SEASON_TEXT = {
    spring: '🌸 春', summer: '☀️ 夏', autumn: '🍁 秋', winter: '❄️ 冬', all_season: '✨ 四季',
  };
  const SEASON_ZH_TO_KEY = { 春季: 'spring', 夏季: 'summer', 秋季: 'autumn', 冬季: 'winter' };
  const OCCASIONS = [
    { key: 'all', label: '全部场合' },
    { key: 'daily', label: '🌤 日常' },
    { key: 'home', label: '🛋 居家' },
    { key: 'formal', label: '🥂 礼服' },
  ];
  const OCCASION_TEXT = { daily: '🌤 日常', home: '🛋 居家', formal: '🥂 礼服' };

  const $ = id => document.getElementById(id);
  const escHtml = s => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

  let token = localStorage.getItem('xiyu_token') || '';
  let user = JSON.parse(localStorage.getItem('xiyu_user') || 'null');
  let companionId = null;

  let cachedItems = [];
  let cachedSets = [];
  let cachedWeather = null;
  let cachedHeroCombo = null;
  let cachedRefPublicUrl = null;
  let imageProfiles = [];
  let catalogCache = null;

  let stageMode = '2d'; // '2d' | '360' | '3d'
  let panelTab = 'equip'; // 'equip' | 'sets' | 'presets'
  let activeSeason = 'all';
  let activeOccasion = 'all';
  let activeSlot = 'all';
  let onlyWearing = false;
  let equipSelectMode = false;
  const selectedEquipIds = new Set();
  let lastVisibleEquipIds = [];
  let activePresetSlot = 'all';
  const selectedPresetIds = new Set();
  let lastVisiblePresetIds = [];
  const cardModeMap = new Map();

  let selectedImageProfileId = 'default';
  let selectedPoseId = '';
  let selectedExprId = '';
  let addItemImageDataUrl = '';

  const imgBlobCache = new Map();
  const mediaBlobCache = new Map();
  let stageHeroBlobUrl = '';
  let stageVideoBlobUrl = '';
  let stageSplatCtrl = null;
  let splatViewerPromise = null;
  let modelViewerPromise = null;
  let stageRefreshSeq = 0;

  function setStatus(msg, isError = false) {
    const el = $('fitting-status-msg');
    if (!el) return;
    el.textContent = msg || '';
    el.className = 'text-[11.5px] font-medium min-h-[16px] ' + (isError ? 'text-red-500' : 'text-sakura-deep');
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

  async function fetchImgBlobUrl(url) {
    if (!url) return '';
    if (/^https?:\/\//i.test(url)) return url;
    if (imgBlobCache.has(url)) return imgBlobCache.get(url);
    try {
      const r = await apiFetch(url);
      if (!r.ok) return '';
      const blob = await r.blob();
      if (blob.size < 32) return '';
      const u = URL.createObjectURL(blob);
      imgBlobCache.set(url, u);
      return u;
    } catch {
      return '';
    }
  }

  async function fetchMediaArrayBuffer(proxyUrl, publicUrl = '') {
    if (publicUrl && /^https?:\/\//i.test(publicUrl)) {
      try {
        const direct = await fetch(publicUrl);
        if (direct.ok) return direct.arrayBuffer();
      } catch { /* fallback proxy */ }
    }
    const r = await apiFetch(proxyUrl);
    if (!r.ok) throw new Error('媒体加载失败 HTTP ' + r.status);
    return r.arrayBuffer();
  }

  async function fetchMediaBlobUrl(proxyUrl, publicUrl = '') {
    const key = publicUrl || proxyUrl;
    if (mediaBlobCache.has(key)) return mediaBlobCache.get(key);
    const r = await apiFetch(proxyUrl);
    if (!r.ok) throw new Error('媒体加载失败 HTTP ' + r.status);
    const u = URL.createObjectURL(await r.blob());
    mediaBlobCache.set(key, u);
    return u;
  }

  function itemImageUrl(it, kind = 'tryon') {
    if (!it || !companionId) return '';
    if (kind === 'turntable') {
      return (it.turntable_public_url && /^https?:\/\//i.test(it.turntable_public_url))
        ? it.turntable_public_url
        : '/api/companions/' + companionId + '/wardrobe/' + it.id + '/asset?kind=turntable&t=' + encodeURIComponent(it.updated_at || '');
    }
    if (kind === 'model3d') {
      return (it.model_3d_public_url && /^https?:\/\//i.test(it.model_3d_public_url))
        ? it.model_3d_public_url
        : '/api/companions/' + companionId + '/wardrobe/' + it.id + '/asset?kind=model3d&t=' + encodeURIComponent(it.updated_at || '');
    }
    const pub = kind === 'tryon' ? it.tryon_public_url : it.source_public_url;
    if (pub && /^https?:\/\//i.test(pub)) return pub;
    const hasLocal = kind === 'tryon' ? it.tryon_image_path : it.source_image_path;
    return hasLocal ? ('/api/companions/' + companionId + '/wardrobe/' + it.id + '/image?kind=' + kind) : '';
  }

  function isSplatItem(it) {
    const sig = String(it?.model_3d_public_url || it?.model_3d_path || '').toLowerCase();
    return /\.splat(?:$|\?)/i.test(sig);
  }

  function bindDragScrubVideo(containerEl, videoEl) {
    if (!containerEl || !videoEl || containerEl.dataset.scrubBound === '1') return;
    containerEl.dataset.scrubBound = '1';
    let dragging = false;
    let startX = 0;
    let startTime = 0;
    containerEl.addEventListener('pointerdown', (ev) => {
      if (containerEl.dataset.dragActive !== '1') return;
      if (ev.target && ev.target.closest('button')) return;
      dragging = true;
      startX = ev.clientX;
      startTime = Number(videoEl.currentTime) || 0;
      try { containerEl.setPointerCapture?.(ev.pointerId); } catch {}
    });
    containerEl.addEventListener('pointermove', (ev) => {
      if (!dragging) return;
      const dx = ev.clientX - startX;
      const dur = Number(videoEl.duration);
      if (!Number.isFinite(dur) || dur <= 0) return;
      if (!videoEl.paused) videoEl.pause();
      const span = Math.max(200, (containerEl.clientWidth || 300) * 0.85);
      const next = (((startTime + (dx / span) * dur) % dur) + dur) % dur;
      try { videoEl.currentTime = next; } catch {}
    });
    const end = (ev) => {
      if (!dragging) return;
      dragging = false;
      try { containerEl.releasePointerCapture?.(ev.pointerId); } catch {}
    };
    containerEl.addEventListener('pointerup', end);
    containerEl.addEventListener('pointercancel', end);
  }

  async function ensureSplatViewer() {
    if (!splatViewerPromise) {
      splatViewerPromise = import('/app/splat-viewer.js?v=1').catch(err => {
        splatViewerPromise = null;
        throw err;
      });
    }
    return splatViewerPromise;
  }

  async function ensureModelViewer() {
    if (window.customElements?.get('model-viewer')) return true;
    if (!modelViewerPromise) {
      modelViewerPromise = import('/vendor/model-viewer.min.js').catch(err => {
        modelViewerPromise = null;
        throw err;
      });
    }
    return modelViewerPromise;
  }

  async function ensureAuthAndCompanion() {
    if (!token) {
      try {
        const sr = await fetch('/api/setup/status');
        const sd = await sr.json().catch(() => ({}));
        if (sd?.data?.single_user) {
          const lr = await fetch('/api/auth/single-user-login', { method: 'POST' });
          const ld = await lr.json().catch(() => ({}));
          if (lr.ok && ld?.success && ld?.token) {
            token = ld.token;
            user = ld.user || { id: 1, username: 'owner' };
            localStorage.setItem('xiyu_token', token);
            localStorage.setItem('xiyu_user', JSON.stringify(user));
          }
        }
      } catch { /* ignore */ }
    }
    if (!token) {
      location.href = '/app/auth.html';
      return false;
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
      const name = cd.data.companion?.name || '苏晴';
      if ($('fitting-companion-name')) $('fitting-companion-name').textContent = name;
      return true;
    }
    companionId = localStorage.getItem('xiyu_companion_id');
    return Boolean(companionId);
  }

  function populateStaticSlotSelects() {
    const sel = $('add-item-slot');
    if (!sel) return;
    sel.innerHTML = SLOT_META.map(m => `<option value="${m.key}">${m.emoji} ${escHtml(m.label)}</option>`).join('');
    sel.value = 'top';
  }

  function renderHeaderIndicators() {
    const pill = $('fitting-weather-pill');
    if (pill) {
      if (cachedWeather?.tempC != null) {
        const rec = Array.isArray(cachedWeather.preferredSeasons) && cachedWeather.preferredSeasons.length
          ? ' · 建议' + cachedWeather.preferredSeasons[0]
          : '';
        pill.textContent = `🌤 ${cachedWeather.city || '杭州'} ${cachedWeather.conditionZh} ${cachedWeather.tempC}℃（${cachedWeather.thermalLabel || '舒适'}）${rec}`;
        pill.classList.remove('hidden');
      } else {
        pill.classList.add('hidden');
      }
    }
  }

  async function loadRefStatus() {
    if (!companionId) return;
    try {
      const r = await apiFetch('/api/companions/' + companionId + '/visual-identity/status');
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.ok && d.data) {
        $('fitting-ref-dot')?.classList.toggle('is-locked', !!d.data.locked);
        if ($('fitting-ref-status')) {
          $('fitting-ref-status').textContent = d.data.locked
            ? `已锁脸（${d.data.reference_count}张）`
            : '未上传参考图';
        }
      }
    } catch { /* ignore */ }
  }

  function renderEngineDropdowns() {
    const optionsHtml = imageProfiles.map(p =>
      `<option value="${escHtml(p.id)}"${p.id === selectedImageProfileId ? ' selected' : ''}>${escHtml(p.name)}${p.configured ? '' : '（未配置密钥）'}</option>`,
    ).join('') || '<option value="default">全局默认</option>';

    if ($('fitting-engine-select')) $('fitting-engine-select').innerHTML = optionsHtml;
    if ($('set-modal-engine')) $('set-modal-engine').innerHTML = optionsHtml;
  }

  function renderPoseAndExprSelects() {
    const poseSel = $('fitting-pose-select');
    if (poseSel && catalogCache?.soloPoses) {
      const cur = selectedPoseId;
      poseSel.innerHTML = '<option value="">随机自然</option>' + catalogCache.soloPoses.map(p =>
        `<option value="${escHtml(p.id)}"${p.id === cur ? ' selected' : ''}>${escHtml((p.emoji || '✨') + ' ' + p.label)}</option>`,
      ).join('');
    }
    const exprSel = $('fitting-expr-select');
    if (exprSel && catalogCache?.expressions) {
      const cur = selectedExprId;
      exprSel.innerHTML = '<option value="">按心情自动</option>' + catalogCache.expressions.map(e =>
        `<option value="${escHtml(e.id)}"${e.id === cur ? ' selected' : ''}>${escHtml((e.emotion || '😊') + ' · ' + e.label)}</option>`,
      ).join('');
    }
  }

  function computeVisibleWithImagesCount(wearing) {
    const slots = new Set(wearing.map(it => it.slot));
    const hasUpperOuter = slots.has('top') || slots.has('outerwear') || slots.has('dress') || slots.has('full_outfit');
    const hasLowerOuter = slots.has('bottom') || slots.has('dress') || slots.has('full_outfit');
    return wearing.filter(it => {
      if (INNER_SLOTS.has(it.slot) && !it.is_inner_visible) {
        if (it.slot === 'inner_top' && hasUpperOuter) return false;
        if ((it.slot === 'inner_bottom' || it.slot === 'safety_shorts') && hasLowerOuter) return false;
      }
      return Boolean(it.source_image_path);
    }).length;
  }

  function renderPaperDollRails() {
    const wearing = cachedItems.filter(it => it.status === 'wearing');
    const bySlot = new Map();
    for (const w of wearing) {
      if (!bySlot.has(w.slot)) bySlot.set(w.slot, []);
      bySlot.get(w.slot).push(w);
    }

    if ($('fitting-wearing-count-pill')) {
      $('fitting-wearing-count-pill').textContent = `已穿 ${wearing.length} 件`;
    }
    const visibleImgCount = computeVisibleWithImagesCount(wearing);
    $('fitting-twopass-pill')?.classList.toggle('hidden', visibleImgCount <= 5);

    const buildRail = (side, container) => {
      if (!container) return;
      container.innerHTML = '';
      for (const meta of SLOT_META) {
        if (meta.side !== side) continue;
        const equipped = bySlot.get(meta.key) || [];
        if (meta.optionalRail && !equipped.length && activeSlot !== meta.key) continue;

        const node = document.createElement('div');
        node.className = 'slot-node'
          + (equipped.length ? ' is-equipped' : '')
          + (activeSlot === meta.key ? ' is-selected' : '');
        node.title = meta.label + (meta.cap > 1 ? `（最多同时佩戴 ${meta.cap} 件）` : '');

        const capBadge = meta.cap > 1 ? `<span class="slot-node-cap">${equipped.length}/${meta.cap}</span>` : '';
        const chipsHtml = equipped.length
          ? equipped.map(it =>
            `<div class="slot-chip"><span class="truncate" title="${escHtml(it.name)}">${escHtml(it.name)}</span><button type="button" class="slot-chip-x" data-unwear-id="${it.id}" title="卸下">×</button></div>`,
          ).join('')
          : `<span class="slot-empty-label">${meta.inner ? '未穿打底' : '空槽位'}</span>`;

        node.innerHTML = `
          <div class="slot-node-head">
            <span class="truncate">${meta.emoji} ${escHtml(meta.short)}</span>
            ${capBadge}
          </div>
          <div class="slot-node-chips">${chipsHtml}</div>
        `;
        node.addEventListener('click', (ev) => {
          if (ev.target.closest('[data-unwear-id]')) return;
          activeSlot = meta.key;
          switchPanelTab('equip');
          renderRightPanel();
          renderPaperDollRails();
        });
        node.querySelectorAll('[data-unwear-id]').forEach(btn => {
          btn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            await toggleWearItem(Number(btn.dataset.unwearId), false);
          });
        });
        container.appendChild(node);
      }
    };

    buildRail('left', $('rail-left'));
    buildRail('right', $('rail-right'));
  }

  function clearStage3d() {
    if (stageSplatCtrl) {
      try { stageSplatCtrl.destroy(); } catch {}
      stageSplatCtrl = null;
    }
    if ($('stage-3d-slot')) $('stage-3d-slot').innerHTML = '';
  }

  function stopStageVideo() {
    const v = $('stage-360-video');
    if (!v) return;
    try { v.pause(); } catch {}
    v.removeAttribute('src');
    if (stageVideoBlobUrl) {
      try { URL.revokeObjectURL(stageVideoBlobUrl); } catch {}
      stageVideoBlobUrl = '';
    }
    try { v.load(); } catch {}
  }

  async function renderCenterStage() {
    const seq = ++stageRefreshSeq;
    const isStale = () => seq !== stageRefreshSeq;
    const wearing = cachedItems.filter(it => it.status === 'wearing');
    const heroItem = wearing.find(it => it.tryon_public_url || it.tryon_image_path)
      || (!wearing.length ? cachedItems.find(it => it.tryon_public_url || it.tryon_image_path) : null)
      || wearing[0]
      || null;

    if ($('stage-caption')) {
      $('stage-caption').textContent = wearing.length
        ? `当前穿搭：${wearing.map(i => i.name).join(' + ')}`
        : '还没有装备衣物，点右侧「穿上」开始搭配';
    }
    if ($('stage-active-chips')) {
      $('stage-active-chips').innerHTML = wearing.slice(0, 6).map(it =>
        `<span class="text-[9.5px] px-1.5 py-0.5 rounded-full bg-white/20 backdrop-blur border border-white/25">${escHtml((SLOT_BY_KEY[it.slot]?.emoji || '👗') + ' ' + it.name)}</span>`,
      ).join('');
    }
    const syncPill = $('stage-sync-pill');
    if (syncPill) {
      if (!wearing.length) {
        syncPill.classList.add('hidden');
      } else if (cachedHeroCombo?.matched) {
        syncPill.textContent = '✅ 全身已合拍';
        syncPill.className = 'stage-sync-pill is-synced';
      } else {
        syncPill.textContent = `⚠️ 待合拍（${wearing.length} 件）`;
        syncPill.className = 'stage-sync-pill is-pending';
      }
    }

    document.querySelectorAll('[data-stage-mode]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.stageMode === stageMode);
    });

    $('stage-2d-img')?.classList.toggle('hidden', stageMode !== '2d');
    $('stage-360-wrap')?.classList.toggle('hidden', stageMode !== '360');
    $('stage-3d-wrap')?.classList.toggle('hidden', stageMode !== '3d');

    if (stageMode !== '360') stopStageVideo();
    if (stageMode !== '3d') clearStage3d();

    if (stageMode === '2d') {
      const imgEl = $('stage-2d-img');
      let targetUrl = '';
      if (cachedHeroCombo?.matched && (cachedHeroCombo.public_url || cachedHeroCombo.image_url)) {
        targetUrl = (cachedHeroCombo.public_url && /^https?:\/\//i.test(cachedHeroCombo.public_url))
          ? cachedHeroCombo.public_url
          : (cachedHeroCombo.image_url + '?t=' + Date.now());
      } else if (heroItem && (heroItem.tryon_public_url || heroItem.tryon_image_path)) {
        targetUrl = itemImageUrl(heroItem, 'tryon');
      } else if (cachedRefPublicUrl && /^https?:\/\//i.test(cachedRefPublicUrl)) {
        targetUrl = cachedRefPublicUrl;
      } else {
        targetUrl = '/api/companions/' + companionId + '/visual-identity/reference-image?t=' + Date.now();
      }
      const resolved = await fetchImgBlobUrl(targetUrl);
      if (isStale()) return;
      if (resolved && imgEl) {
        if (stageHeroBlobUrl && stageHeroBlobUrl.startsWith('blob:') && stageHeroBlobUrl !== resolved) {
          try { URL.revokeObjectURL(stageHeroBlobUrl); } catch {}
        }
        stageHeroBlobUrl = resolved;
        imgEl.src = resolved;
      }
      return;
    }

    if (stageMode === '360') {
      const has360 = Boolean(heroItem && (heroItem.turntable_public_url || heroItem.turntable_video_path));
      $('stage-360-empty')?.classList.toggle('hidden', has360);
      $('stage-360-hud')?.classList.toggle('hidden', !has360);
      const videoEl = $('stage-360-video');
      if (!videoEl || !has360) {
        if (videoEl) videoEl.classList.add('hidden');
        return;
      }
      videoEl.classList.remove('hidden');
      const wrap = $('stage-360-wrap');
      if (wrap) {
        wrap.dataset.dragActive = '1';
        bindDragScrubVideo(wrap, videoEl);
      }
      const directUrl = (heroItem.turntable_public_url && /^https?:\/\//i.test(heroItem.turntable_public_url))
        ? heroItem.turntable_public_url
        : '';
      const proxyUrl = '/api/companions/' + companionId + '/wardrobe/' + heroItem.id + '/asset?kind=turntable&t=' + Date.now();
      try {
        videoEl.src = directUrl || await fetchMediaBlobUrl(proxyUrl);
        if (!isStale()) videoEl.play().catch(() => {});
      } catch (e) {
        setStatus(e.message, true);
      }
      return;
    }

    if (stageMode === '3d') {
      const has3d = Boolean(heroItem && (heroItem.model_3d_public_url || heroItem.model_3d_path));
      $('stage-3d-empty')?.classList.toggle('hidden', has3d);
      $('stage-3d-hud')?.classList.toggle('hidden', !has3d);
      clearStage3d();
      if (!has3d) return;
      const slot = $('stage-3d-slot');
      const directUrl = (heroItem.model_3d_public_url && /^https?:\/\//i.test(heroItem.model_3d_public_url))
        ? heroItem.model_3d_public_url
        : '';
      const proxyUrl = '/api/companions/' + companionId + '/wardrobe/' + heroItem.id + '/asset?kind=model3d&t=' + Date.now();
      try {
        if (isSplatItem(heroItem)) {
          const [{ mountSplatViewer }, buf] = await Promise.all([
            ensureSplatViewer(),
            fetchMediaArrayBuffer(proxyUrl, directUrl),
          ]);
          if (isStale()) return;
          const ctrl = mountSplatViewer(slot, buf, { autoRotate: true, flipY: false });
          stageSplatCtrl = ctrl;
          let spinning = true;
          $('btn-stage-3d-rotate').onclick = () => {
            spinning = !spinning;
            ctrl.setAutoRotate(spinning);
            $('btn-stage-3d-rotate').textContent = spinning ? '⟳ 自动转' : '⟳ 暂停中';
          };
          $('btn-stage-3d-flipy')?.classList.remove('hidden');
          $('btn-stage-3d-flipy').onclick = () => ctrl.toggleFlipY();
          $('btn-stage-3d-reset').onclick = () => ctrl.resetCamera();
        } else {
          await ensureModelViewer();
          const url = directUrl || await fetchMediaBlobUrl(proxyUrl);
          if (isStale()) return;
          const mv = document.createElement('model-viewer');
          mv.style.width = '100%';
          mv.style.height = '100%';
          mv.setAttribute('src', url);
          mv.setAttribute('camera-controls', '');
          mv.setAttribute('auto-rotate', '');
          mv.setAttribute('shadow-intensity', '0.8');
          slot.appendChild(mv);
          $('btn-stage-3d-flipy')?.classList.add('hidden');
          let spinning = true;
          $('btn-stage-3d-rotate').onclick = () => {
            spinning = !spinning;
            if (spinning) mv.setAttribute('auto-rotate', '');
            else mv.removeAttribute('auto-rotate');
            $('btn-stage-3d-rotate').textContent = spinning ? '⟳ 自动转' : '⟳ 暂停中';
          };
          $('btn-stage-3d-reset').onclick = () => { mv.cameraOrbit = 'auto auto auto'; };
        }
      } catch (e) {
        setStatus('3D 加载失败：' + e.message, true);
      }
    }
  }

  function renderSeasonAndOccasionBars() {
    const sBar = $('right-season-bar');
    if (sBar) {
      sBar.innerHTML = '';
      const recKeys = new Set((cachedWeather?.preferredSeasons || []).map(s => SEASON_ZH_TO_KEY[s]).filter(Boolean));
      const sourceList = panelTab === 'sets'
        ? cachedSets
        : panelTab === 'presets'
          ? (catalogCache?.outfitPresets || [])
          : cachedItems;
      for (const seg of SEASONS) {
        const count = seg.key === 'all'
          ? sourceList.length
          : sourceList.filter(x => ((x.season_group || x.seasonGroup || 'all_season') === seg.key)).length;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'fitting-seg-btn'
          + (activeSeason === seg.key ? ' active' : '')
          + (seg.key !== 'all' && count === 0 ? ' is-empty' : '')
          + (recKeys.has(seg.key) ? ' is-recommended' : '');
        btn.textContent = `${seg.label} ${count}`;
        btn.addEventListener('click', () => {
          activeSeason = seg.key;
          renderRightPanel();
        });
        sBar.appendChild(btn);
      }
    }

    const oBar = $('right-occasion-bar');
    if (oBar) {
      oBar.innerHTML = '';
      for (const occ of OCCASIONS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'fitting-seg-btn' + (activeOccasion === occ.key ? ' active' : '');
        btn.textContent = occ.label;
        btn.addEventListener('click', () => {
          activeOccasion = occ.key;
          renderRightPanel();
        });
        oBar.appendChild(btn);
      }
    }
  }

  function filterByTaxonomy(entry) {
    const sg = entry.season_group || entry.seasonGroup || 'all_season';
    const occ = entry.occasion || 'daily';
    if (activeSeason !== 'all' && sg !== activeSeason) return false;
    if (activeOccasion !== 'all' && occ !== activeOccasion) return false;
    return true;
  }

  function updateEquipToolbar() {
    const validIds = new Set(cachedItems.map(it => it.id));
    for (const id of Array.from(selectedEquipIds)) {
      if (!validIds.has(id)) selectedEquipIds.delete(id);
    }
    const count = selectedEquipIds.size;
    const toggleBtn = $('btn-equip-toggle-select');
    if (toggleBtn) {
      toggleBtn.classList.toggle('is-active', equipSelectMode);
      toggleBtn.textContent = equipSelectMode ? '✓ 退出多选' : '☑️ 多选';
    }
    if ($('fitting-equip-batch-count')) {
      $('fitting-equip-batch-count').textContent = equipSelectMode
        ? (count > 0 ? `已选 ${count} 件装备` : '点击卡片勾选要删除的单品')
        : '点选「多选」可批量管理或删除衣柜单品';
    }
    $('btn-equip-select-all')?.classList.toggle('hidden', !equipSelectMode);
    $('btn-equip-clear')?.classList.toggle('hidden', !equipSelectMode || count === 0);
    const delBtn = $('btn-equip-batch-delete');
    if (delBtn) {
      delBtn.classList.toggle('hidden', !equipSelectMode);
      delBtn.disabled = count === 0;
      delBtn.textContent = count > 0 ? `🗑 批量删除 (${count})` : '🗑 批量删除';
    }
  }

  function renderEquipPanel() {
    const pillsEl = $('right-slot-pills');
    const gridEl = $('right-item-grid');
    if (!pillsEl || !gridEl) return;

    const taxFiltered = cachedItems.filter(it => filterByTaxonomy(it) && (!onlyWearing || it.status === 'wearing'));
    pillsEl.innerHTML = '';
    const allPill = document.createElement('button');
    allPill.type = 'button';
    allPill.className = 'slot-filter-pill' + (activeSlot === 'all' ? ' active' : '');
    allPill.textContent = `全部部位 ${taxFiltered.length}`;
    allPill.addEventListener('click', () => {
      activeSlot = 'all';
      renderEquipPanel();
      renderPaperDollRails();
    });
    pillsEl.appendChild(allPill);

    for (const meta of SLOT_META) {
      const cnt = taxFiltered.filter(it => it.slot === meta.key).length;
      if (cnt === 0 && activeSlot !== meta.key) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'slot-filter-pill' + (activeSlot === meta.key ? ' active' : '');
      btn.textContent = `${meta.emoji} ${meta.short} ${cnt}`;
      btn.addEventListener('click', () => {
        activeSlot = meta.key;
        renderEquipPanel();
        renderPaperDollRails();
      });
      pillsEl.appendChild(btn);
    }

    const visible = activeSlot === 'all'
      ? taxFiltered
      : taxFiltered.filter(it => it.slot === activeSlot);
    lastVisibleEquipIds = visible.map(it => it.id);
    updateEquipToolbar();

    gridEl.innerHTML = '';
    if (!visible.length) {
      gridEl.innerHTML = '<div class="col-span-full text-center text-xs text-mute py-10">当前筛选下还没有单品，点左下方「＋ 添置单品」或去「✨ 服装灵感库」挑选吧～</div>';
      return;
    }

    for (const it of visible) {
      const isWearing = it.status === 'wearing';
      const isPicked = equipSelectMode && selectedEquipIds.has(it.id);
      const hasTryon = Boolean(it.tryon_public_url || it.tryon_image_path);
      const hasSource = Boolean(it.source_public_url || it.source_image_path);
      const mode = cardModeMap.get(it.id) || (hasTryon ? 'tryon' : 'source');
      const card = document.createElement('div');
      card.className = 'fitting-item-card' + (isWearing ? ' is-wearing' : '') + (isPicked ? ' is-selected' : '');
      const slotOptHtml = SLOT_META.map(m => `<option value="${m.key}"${it.slot === m.key ? ' selected' : ''}>${m.emoji} ${escHtml(m.short)}</option>`).join('');
      const seasonOptHtml = Object.entries(SEASON_TEXT).map(([k, l]) => `<option value="${k}"${(it.season_group || 'all_season') === k ? ' selected' : ''}>${l}</option>`).join('');
      const occOptHtml = Object.entries(OCCASION_TEXT).map(([k, l]) => `<option value="${k}"${(it.occasion || 'daily') === k ? ' selected' : ''}>${l}</option>`).join('');
      const innerToggleHtml = INNER_SLOTS.has(it.slot)
        ? `<label class="inline-flex items-center gap-1 text-[10px] text-mute cursor-pointer"><input type="checkbox" data-act="inner-vis"${it.is_inner_visible ? ' checked' : ''} /><span>外露参与生图</span></label>`
        : '';
      const pickDotHtml = equipSelectMode
        ? `<button type="button" data-act="pick-equip" class="preset-pick-dot" title="勾选单品">${isPicked ? '✓' : ''}</button>`
        : '';

      card.innerHTML = `
        <div class="fitting-item-stage" data-act="preview">
          ${pickDotHtml}
          <span class="fitting-item-pill ${isWearing ? 'is-wearing' : ''}">${isWearing ? '✨ 在穿' : '💎 珍藏'}</span>
          ${(hasTryon && hasSource) ? `<button type="button" data-act="swap-img" class="fitting-item-mode">${mode === 'tryon' ? '试穿照 ⇄' : '商品图 ⇄'}</button>` : ''}
          <img data-role="card-img" class="hidden" alt="${escHtml(it.name)}" />
          <div data-role="card-ph" class="text-2xl">${SLOT_BY_KEY[it.slot]?.emoji || '👗'}</div>
        </div>
        <div class="fitting-item-body">
          <div class="text-xs font-bold text-ink truncate" title="${escHtml(it.name)}">${escHtml(it.name)}</div>
          <div class="grid grid-cols-3 gap-1">
            <select data-act="slot" class="fitting-mini-select" title="调整槽位">${slotOptHtml}</select>
            <select data-act="season" class="fitting-mini-select" title="调整季节">${seasonOptHtml}</select>
            <select data-act="occasion" class="fitting-mini-select" title="调整场合">${occOptHtml}</select>
          </div>
          ${innerToggleHtml}
          <div class="flex items-center gap-1 mt-auto pt-1">
            <button type="button" data-act="wear-toggle" class="flex-1 ${isWearing ? 'fitting-ghost-btn' : 'fitting-primary-btn'} text-[11px] py-1 px-2">${isWearing ? '↩ 脱下' : '👗 穿上'}</button>
            <button type="button" data-act="solo-tryon" class="fitting-ghost-btn text-[11px] py-1 px-2" title="结合其他在穿部位用当前引擎拍试穿照">📸</button>
            <button type="button" data-act="del" class="fitting-ghost-btn text-[11px] py-1 px-2" title="删除">🗑</button>
          </div>
        </div>
      `;

      const imgEl = card.querySelector('[data-role="card-img"]');
      const phEl = card.querySelector('[data-role="card-ph"]');
      const u = itemImageUrl(it, mode);
      if (u && imgEl) {
        fetchImgBlobUrl(u).then(res => {
          if (!res) return;
          imgEl.onload = () => { imgEl.classList.remove('hidden'); phEl?.classList.add('hidden'); };
          imgEl.src = res;
        });
      }

      const toggleEquipPick = () => {
        if (selectedEquipIds.has(it.id)) selectedEquipIds.delete(it.id);
        else selectedEquipIds.add(it.id);
        renderEquipPanel();
      };
      card.querySelector('[data-act="pick-equip"]')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        toggleEquipPick();
      });
      card.querySelector('[data-act="swap-img"]')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        cardModeMap.set(it.id, mode === 'tryon' ? 'source' : 'tryon');
        renderEquipPanel();
      });
      card.querySelector('[data-act="preview"]')?.addEventListener('click', async () => {
        if (equipSelectMode) {
          toggleEquipPick();
          return;
        }
        const previewUrl = await fetchImgBlobUrl(itemImageUrl(it, mode) || itemImageUrl(it, hasTryon ? 'tryon' : 'source'));
        if (!previewUrl) return;
        $('media-modal-title').textContent = it.name;
        $('media-modal-img').src = previewUrl;
        $('fitting-media-modal')?.classList.remove('hidden');
      });
      card.querySelector('[data-act="slot"]')?.addEventListener('change', async (ev) => {
        await patchItem(it.id, { slot: ev.currentTarget.value }, '✓ 已调整槽位');
      });
      card.querySelector('[data-act="season"]')?.addEventListener('change', async (ev) => {
        await patchItem(it.id, { season_group: ev.currentTarget.value }, '✓ 已调整季节');
      });
      card.querySelector('[data-act="occasion"]')?.addEventListener('change', async (ev) => {
        await patchItem(it.id, { occasion: ev.currentTarget.value }, '✓ 已调整场合');
      });
      card.querySelector('[data-act="inner-vis"]')?.addEventListener('change', async (ev) => {
        await patchItem(it.id, { is_inner_visible: ev.currentTarget.checked }, '✓ 已更新内层外露状态');
      });
      card.querySelector('[data-act="wear-toggle"]')?.addEventListener('click', () => toggleWearItem(it.id, !isWearing));
      card.querySelector('[data-act="solo-tryon"]')?.addEventListener('click', () => triggerSingleTryon(it));
      card.querySelector('[data-act="del"]')?.addEventListener('click', () => deleteItem(it));

      gridEl.appendChild(card);
    }
  }

  function renderSetsPanel() {
    const gridEl = $('right-set-grid');
    if (!gridEl) return;
    const filtered = cachedSets.filter(filterByTaxonomy);
    gridEl.innerHTML = '';
    if (!filtered.length) {
      gridEl.innerHTML = '<div class="col-span-full text-center text-xs text-mute py-10">当前条件下还没有已保存套装，在左栏搭好衣服点「💾 保存为套装」即可～</div>';
      return;
    }

    for (const s of filtered) {
      const allWearing = s.items?.length > 0 && s.items.every(i => i.status === 'wearing');
      const card = document.createElement('div');
      card.className = 'fitting-item-card' + (allWearing ? ' is-wearing' : '');
      const prefEngine = s.preferred_image_profile_id
        ? imageProfiles.find(p => p.id === s.preferred_image_profile_id)
        : null;
      const engineBadge = prefEngine ? `🎨 ${prefEngine.name}` : '跟随所选引擎';
      const coverUrl = (s.cover_public_url && /^https?:\/\//i.test(s.cover_public_url))
        ? s.cover_public_url
        : (s.cover_image_path ? ('/api/companions/' + companionId + '/wardrobe/outfit-image/' + encodeURIComponent(s.cover_image_path.split('/').pop())) : '');

      card.innerHTML = `
        <div class="fitting-item-stage">
          <span class="fitting-item-pill ${allWearing ? 'is-wearing' : ''}">${allWearing ? '🧩 在穿套装' : '🧩 套装'}</span>
          <span class="fitting-item-mode">${escHtml((SEASON_TEXT[s.season_group] || '✨ 四季') + ' · ' + (OCCASION_TEXT[s.occasion] || '日常'))}</span>
          <img data-role="set-img" class="hidden" alt="${escHtml(s.name)}" />
          <div data-role="set-ph" class="text-2xl">🧩</div>
        </div>
        <div class="fitting-item-body">
          <div class="text-xs font-bold text-ink truncate" title="${escHtml(s.name)}">${escHtml(s.name)}</div>
          <div class="text-[10px] text-mute truncate">${escHtml(engineBadge)} · 共 ${(s.items || []).length} 件</div>
          <div class="flex flex-wrap gap-1">${(s.items || []).slice(0, 4).map(it => `<span class="text-[9.5px] px-1.5 py-0.5 rounded-full bg-sakura-soft/50 text-sakura-deep">${escHtml(it.name)}</span>`).join('')}</div>
          <div class="flex items-center gap-1 mt-auto pt-1">
            <button type="button" data-act="wear-set" class="flex-1 fitting-primary-btn text-[11px] py-1 px-2">${allWearing ? '✨ 在穿中' : '👗 穿整套'}</button>
            <button type="button" data-act="shoot-set" class="fitting-ghost-btn text-[11px] py-1 px-2" title="用该套装绑定引擎重拍全身大片">📸</button>
            <button type="button" data-act="del-set" class="fitting-ghost-btn text-[11px] py-1 px-2" title="删除套装卡片（保留单品）">🗑</button>
          </div>
        </div>
      `;

      if (coverUrl) {
        const imgEl = card.querySelector('[data-role="set-img"]');
        const phEl = card.querySelector('[data-role="set-ph"]');
        fetchImgBlobUrl(coverUrl).then(res => {
          if (!res) return;
          imgEl.onload = () => { imgEl.classList.remove('hidden'); phEl?.classList.add('hidden'); };
          imgEl.src = res;
        });
      }

      card.querySelector('[data-act="wear-set"]')?.addEventListener('click', async () => {
        setStatus(`正在一键换上套装「${s.name}」…`);
        const r = await apiFetch('/api/companions/' + companionId + '/wardrobe/sets/' + s.id, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'wear' }),
        });
        if (r.ok) {
          if (s.preferred_image_profile_id) selectedImageProfileId = s.preferred_image_profile_id;
          setStatus(`✓ 已整套换上「${s.name}」`);
          await loadWardrobe();
        }
      });

      card.querySelector('[data-act="shoot-set"]')?.addEventListener('click', async () => {
        const profId = s.preferred_image_profile_id || selectedImageProfileId;
        await apiFetch('/api/companions/' + companionId + '/wardrobe/sets/' + s.id, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'wear' }),
        });
        await triggerOutfitTryon(s.item_ids, profId, `套装「${s.name}」`);
      });

      card.querySelector('[data-act="del-set"]')?.addEventListener('click', async () => {
        const r = await apiFetch('/api/companions/' + companionId + '/wardrobe/sets/' + s.id, { method: 'DELETE' });
        if (r.ok) {
          setStatus(`已删除套装「${s.name}」（单品仍保留）`);
          await loadWardrobe();
        }
      });

      gridEl.appendChild(card);
    }
  }

  function updatePresetToolbar() {
    const validMap = new Map((catalogCache?.outfitPresets || []).map(p => [p.id, p]));
    for (const id of Array.from(selectedPresetIds)) {
      if (!validMap.has(id)) selectedPresetIds.delete(id);
    }
    const count = selectedPresetIds.size;
    const customCount = Array.from(selectedPresetIds).filter(id => validMap.get(id)?.isCustom).length;
    if ($('fitting-preset-batch-count')) {
      $('fitting-preset-batch-count').textContent = count > 0
        ? `已选 ${count} 件灵感单品`
        : '点选卡片左上角可多选批量入柜或删除';
    }
    $('btn-fitting-preset-clear')?.classList.toggle('hidden', count === 0);
    if ($('btn-fitting-preset-batch-owned')) $('btn-fitting-preset-batch-owned').disabled = count === 0;
    if ($('btn-fitting-preset-batch-set')) $('btn-fitting-preset-batch-set').disabled = count === 0;
    const batchDelBtn = $('btn-fitting-preset-batch-delete');
    if (batchDelBtn) {
      batchDelBtn.disabled = customCount === 0;
      batchDelBtn.textContent = customCount > 0 ? `🗑 批量删除 (${customCount})` : '🗑 批量删除';
    }
  }

  function renderPresetsPanel() {
    const barEl = $('fitting-preset-slot-bar');
    const gridEl = $('fitting-preset-grid');
    if (!barEl || !gridEl || !catalogCache?.outfitPresets) return;

    const taxFiltered = catalogCache.outfitPresets.filter(filterByTaxonomy);
    const tabs = [
      { key: 'all', label: `全部 ${taxFiltered.length}` },
      { key: 'full_outfit', label: `✨ 整套 ${taxFiltered.filter(p => p.slot === 'full_outfit').length}` },
      { key: 'outerwear', label: `🧥 外套 ${taxFiltered.filter(p => p.slot === 'outerwear').length}` },
      { key: 'top', label: `👚 上衣 ${taxFiltered.filter(p => p.slot === 'top').length}` },
      { key: 'bottom', label: `👖 下装 ${taxFiltered.filter(p => p.slot === 'bottom').length}` },
      { key: 'dress', label: `👗 连衣裙 ${taxFiltered.filter(p => p.slot === 'dress').length}` },
      { key: 'shoes', label: `👟 鞋袜 ${taxFiltered.filter(p => p.slot === 'shoes').length}` },
      { key: 'bag', label: `👜 包包 ${taxFiltered.filter(p => p.slot === 'bag').length}` },
      { key: 'accessory', label: `🎀 配饰 ${taxFiltered.filter(p => p.slot === 'accessory').length}` },
    ];
    barEl.innerHTML = '';
    for (const t of tabs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'slot-filter-pill' + (activePresetSlot === t.key ? ' active' : '');
      btn.textContent = t.label;
      btn.addEventListener('click', () => {
        activePresetSlot = t.key;
        renderPresetsPanel();
      });
      barEl.appendChild(btn);
    }

    const visible = activePresetSlot === 'all'
      ? taxFiltered
      : taxFiltered.filter(p => p.slot === activePresetSlot);
    lastVisiblePresetIds = visible.map(p => p.id);
    gridEl.innerHTML = '';
    if (!visible.length) {
      gridEl.innerHTML = '<div class="col-span-full text-center text-xs text-mute py-10">当前季节/场合下暂无灵感单品，换个筛选条件试试～</div>';
      updatePresetToolbar();
      return;
    }

    for (const p of visible) {
      const isPicked = selectedPresetIds.has(p.id);
      const card = document.createElement('div');
      card.className = 'fitting-item-card' + (isPicked ? ' is-selected' : '');
      const visual = p.previewUrl
        ? `<img data-role="p-img" class="hidden" alt="${escHtml(p.name)}" />`
        : `<span class="text-3xl">${escHtml(p.emoji || '👗')}</span>`;
      card.innerHTML = `
        <div class="fitting-item-stage">
          <button type="button" data-act="pick-preset" class="preset-pick-dot" title="勾选加入批量入柜">${isPicked ? '✓' : ''}</button>
          <span class="fitting-item-mode">${escHtml(SEASON_TEXT[p.seasonGroup || 'all_season'] || '✨ 四季')}</span>
          ${visual}
        </div>
        <div class="fitting-item-body">
          <div class="text-xs font-bold text-ink truncate" title="${escHtml(p.name)}">${escHtml(p.name)}</div>
          <div class="text-[10px] text-mute truncate">${escHtml((SLOT_BY_KEY[p.slot]?.short || p.category) + (p.color ? ' · ' + p.color : ''))}</div>
          <div class="flex items-center gap-1 mt-auto pt-1">
            <button type="button" data-act="preset-wear" class="flex-1 fitting-primary-btn text-[11px] py-1 px-2">👗 穿上</button>
            <button type="button" data-act="preset-own" class="fitting-ghost-btn text-[11px] py-1 px-2">💎 入柜</button>
            ${p.isCustom ? '<button type="button" data-act="preset-del" class="fitting-danger-btn text-[11px] py-1 px-2" title="永久删除预设与 R2 图片">🗑</button>' : ''}
          </div>
        </div>
      `;
      if (p.previewUrl) {
        const imgEl = card.querySelector('[data-role="p-img"]');
        fetchImgBlobUrl(p.previewUrl).then(res => {
          if (res && imgEl) { imgEl.src = res; imgEl.classList.remove('hidden'); }
        });
      }
      const togglePresetPick = () => {
        if (selectedPresetIds.has(p.id)) selectedPresetIds.delete(p.id);
        else selectedPresetIds.add(p.id);
        renderPresetsPanel();
      };
      card.querySelector('[data-act="pick-preset"]')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        togglePresetPick();
      });
      card.querySelector('.fitting-item-stage')?.addEventListener('click', () => {
        togglePresetPick();
      });
      const addSingle = async (status) => {
        setStatus(status === 'wearing' ? `正在换上「${p.name}」…` : `正在将「${p.name}」收入衣柜…`);
        const r = await apiFetch('/api/companions/' + companionId + '/wardrobe/preset', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preset_id: p.id, status }),
        });
        if (r.ok) {
          setStatus(`✓ 「${p.name}」已${status === 'wearing' ? '装备上身' : '收入衣柜'}`);
          await loadWardrobe();
        }
      };
      card.querySelector('[data-act="preset-wear"]')?.addEventListener('click', () => addSingle('wearing'));
      card.querySelector('[data-act="preset-own"]')?.addEventListener('click', () => addSingle('owned'));
      card.querySelector('[data-act="preset-del"]')?.addEventListener('click', async () => {
        if (!window.confirm(`确定永久删除灵感预设「${p.name}」？\n将同步删除数据库记录、R2 原图文件与目录清单，无法恢复。`)) return;
        setStatus(`正在永久删除「${p.name}」并同步 R2…`);
        const r = await apiFetch('/api/wardrobe/catalog/presets/' + encodeURIComponent(p.id), { method: 'DELETE' });
        const out = await r.json().catch(() => ({}));
        if (r.ok && out.ok) {
          selectedPresetIds.delete(p.id);
          await loadCatalog();
          renderRightPanel();
          setStatus(`✓ 已永久删除「${p.name}」并同步更新 R2 目录`);
        } else {
          setStatus('删除失败：' + (out.error || '未知错误'), true);
        }
      });
      gridEl.appendChild(card);
    }
    updatePresetToolbar();
  }

  function switchPanelTab(tab) {
    panelTab = tab;
    document.querySelectorAll('[data-panel-tab]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.panelTab === tab);
    });
    $('panel-equip')?.classList.toggle('hidden', tab !== 'equip');
    $('panel-sets')?.classList.toggle('hidden', tab !== 'sets');
    $('panel-presets')?.classList.toggle('hidden', tab !== 'presets');
    $('wrap-only-wearing')?.classList.toggle('hidden', tab !== 'equip');
    renderRightPanel();
  }

  function renderRightPanel() {
    if ($('tab-sets-label')) $('tab-sets-label').textContent = `🧩 我的套装 ${cachedSets.length}`;
    renderSeasonAndOccasionBars();
    if (panelTab === 'equip') renderEquipPanel();
    else if (panelTab === 'sets') renderSetsPanel();
    else renderPresetsPanel();
  }

  async function patchItem(itemId, body, okMsg = '') {
    const r = await apiFetch('/api/companions/' + companionId + '/wardrobe/' + itemId, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (r.ok) {
      if (okMsg) setStatus(okMsg);
      await loadWardrobe();
    } else {
      const d = await r.json().catch(() => ({}));
      setStatus(d.error || '更新失败', true);
    }
  }

  async function toggleWearItem(itemId, wear) {
    await patchItem(itemId, { action: wear ? 'wear' : 'unwear' }, wear ? '✓ 已装备到对应槽位' : '✓ 已脱下该单品');
  }

  async function deleteItem(it) {
    const r = await apiFetch('/api/companions/' + companionId + '/wardrobe/' + it.id, { method: 'DELETE' });
    if (r.ok) {
      setStatus(`已移出「${it.name}」`);
      await loadWardrobe();
    }
  }

  async function triggerSingleTryon(it) {
    setStatus(`正在使用所选引擎拍摄「${it.name}」叠穿照…`);
    try {
      const r = await apiFetch('/api/companions/' + companionId + '/wardrobe/' + it.id + '/tryon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pose_id: selectedPoseId || undefined,
          expression_id: selectedExprId || undefined,
          image_profile_id: selectedImageProfileId || undefined,
        }),
      });
      const out = await r.json().catch(() => ({}));
      if (!r.ok || !out.ok) throw new Error(out.error || '试穿失败');
      setStatus(`✓ 拍摄完成（${out.data?.pass_count === 2 ? '2-Pass 精装修饰完成' : '1-Pass'}）`);
      await loadWardrobe();
    } catch (e) {
      setStatus('拍摄失败：' + e.message, true);
    }
  }

  async function triggerOutfitTryon(explicitIds = null, profileOverride = null, label = '当前全身搭配') {
    const wearing = cachedItems.filter(it => it.status === 'wearing');
    const targetIds = Array.isArray(explicitIds) && explicitIds.length
      ? explicitIds
      : wearing.map(it => it.id);
    if (!targetIds.length) {
      setStatus('请先装备至少 1 件衣物再渲染全身照', true);
      return;
    }
    const visCount = computeVisibleWithImagesCount(wearing);
    const btn = $('btn-render-outfit');
    if (btn) { btn.disabled = true; btn.textContent = visCount > 5 ? '2-Pass 接力渲染中…' : '全身渲染中…'; }
    setStatus(
      visCount > 5
        ? `⚡ 检测到 ${visCount} 件带图单品，自动开启 2-Pass 分批渲染：Pass 1 主体定妆 → Pass 2 叠加配饰（约 60-120 秒）…`
        : `正在渲染${label}全身穿搭大片…`,
    );
    try {
      const r = await apiFetch('/api/companions/' + companionId + '/wardrobe/outfit-tryon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          item_ids: targetIds,
          pose_id: selectedPoseId || undefined,
          expression_id: selectedExprId || undefined,
          image_profile_id: (profileOverride || selectedImageProfileId) || undefined,
        }),
      });
      const out = await r.json().catch(() => ({}));
      if (!r.ok || !out.ok) throw new Error(out.error || out.message || ('HTTP ' + r.status));
      stageMode = '2d';
      setStatus(`✓ ${label}已生成并同步到中央舞台！（${out.data?.pass_count === 2 ? '已完成 2-Pass 分批叠加' : '1-Pass'} · ${out.data?.ref_count || 0} 张参考锚点）`);
      await loadWardrobe();
    } catch (e) {
      setStatus('渲染失败：' + e.message, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '✨ 渲染当前全身搭配'; }
    }
  }

  async function loadWardrobe() {
    if (!companionId) return;
    const r = await apiFetch('/api/companions/' + companionId + '/wardrobe?limit=150');
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok || !d.data) {
      setStatus(d.error || '加载衣橱失败', true);
      return;
    }
    cachedItems = d.data.items || [];
    cachedSets = d.data.outfit_sets || [];
    cachedWeather = d.data.current_weather || null;
    cachedHeroCombo = d.data.hero_combo_render || null;
    cachedRefPublicUrl = d.data.reference_public_url || null;
    if (Array.isArray(d.data.image_profiles) && d.data.image_profiles.length) {
      imageProfiles = d.data.image_profiles;
    }
    renderHeaderIndicators();
    renderEngineDropdowns();
    renderPaperDollRails();
    renderCenterStage();
    renderRightPanel();
  }

  async function refreshImageProfilesModal() {
    const r = await apiFetch('/api/image-profiles');
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.ok && d.data?.profiles) {
      imageProfiles = d.data.profiles;
      renderEngineDropdowns();
    }
    const listEl = $('engine-profile-list');
    if (!listEl) return;
    listEl.innerHTML = '';
    for (const p of imageProfiles) {
      const row = document.createElement('div');
      row.className = 'engine-row';
      row.innerHTML = `
        <div class="min-w-0 flex-1">
          <div class="text-xs font-bold text-ink truncate">${escHtml(p.name)} <span class="text-[10px] font-normal text-mute">(${escHtml(p.provider)} · ${escHtml(p.model)})</span></div>
          <div class="text-[10.5px] text-mute truncate">编辑模式：${escHtml(p.edit_mode)} · 密钥：${escHtml(p.masked_key || '未配置')}${p.style_hint ? ' · ' + escHtml(p.style_hint) : ''}</div>
        </div>
        <div class="flex items-center gap-1 shrink-0">
          ${!p.is_builtin ? `<button type="button" data-act="edit-ep" class="fitting-ghost-btn text-[10.5px] px-2 py-1">编辑</button>` : ''}
          ${!p.is_builtin ? `<button type="button" data-act="del-ep" class="fitting-ghost-btn text-[10.5px] px-2 py-1">删</button>` : ''}
        </div>
      `;
      row.querySelector('[data-act="edit-ep"]')?.addEventListener('click', () => {
        $('ep-id').value = p.id;
        $('ep-name').value = p.name;
        $('ep-provider').value = p.provider;
        $('ep-base-url').value = p.base_url || '';
        $('ep-model').value = p.model || '';
        $('ep-api-key').value = '';
        $('ep-edit-mode').value = p.edit_mode || 'multi';
        $('ep-style-hint').value = p.style_hint || '';
        if ($('ep-msg')) $('ep-msg').textContent = `正在编辑「${p.name}」`;
      });
      row.querySelector('[data-act="del-ep"]')?.addEventListener('click', async () => {
        const dr = await apiFetch('/api/image-profiles/' + encodeURIComponent(p.id), { method: 'DELETE' });
        if (dr.ok) {
          if (selectedImageProfileId === p.id) selectedImageProfileId = 'default';
          if ($('ep-msg')) $('ep-msg').textContent = `已删除「${p.name}」`;
          await refreshImageProfilesModal();
        }
      });
      listEl.appendChild(row);
    }
  }

  function wireStaticListeners() {
    document.querySelectorAll('[data-stage-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        stageMode = btn.dataset.stageMode || '2d';
        renderCenterStage();
      });
    });

    document.querySelectorAll('[data-panel-tab]').forEach(btn => {
      btn.addEventListener('click', () => switchPanelTab(btn.dataset.panelTab || 'equip'));
    });

    $('chk-only-wearing')?.addEventListener('change', (ev) => {
      onlyWearing = ev.currentTarget.checked;
      renderEquipPanel();
    });

    $('fitting-engine-select')?.addEventListener('change', (ev) => {
      selectedImageProfileId = ev.currentTarget.value || 'default';
    });
    $('fitting-pose-select')?.addEventListener('change', (ev) => { selectedPoseId = ev.currentTarget.value || ''; });
    $('fitting-expr-select')?.addEventListener('change', (ev) => { selectedExprId = ev.currentTarget.value || ''; });

    $('btn-render-outfit')?.addEventListener('click', () => triggerOutfitTryon());

    $('btn-fitting-suqing-pick')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      setStatus('👑 苏晴正在结合杭州天气与衣橱自己搭整套…');
      try {
        const r = await apiFetch('/api/companions/' + companionId + '/wardrobe/stylist-pick', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ auto_tryon: true, allow_presets: true }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d.ok) throw new Error(d.error || '搭配失败');
        setStatus(`👑 ${d.data?.stylist_note?.note || '苏晴已穿好她今天最喜欢的一套～'}`);
        await loadWardrobe();
      } catch (e) {
        setStatus('自主搭配失败：' + e.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    // Save Set Modal
    $('btn-open-save-set')?.addEventListener('click', () => {
      const wearing = cachedItems.filter(it => it.status === 'wearing');
      if (!wearing.length) {
        setStatus('请先装备至少 1 件衣物再保存为套装', true);
        return;
      }
      $('set-save-chips').innerHTML = wearing.map(i => `<span class="text-[10.5px] px-2 py-0.5 rounded-full bg-sakura-soft/60 text-sakura-deep">${escHtml(i.name)}</span>`).join('');
      $('set-modal-name').value = wearing.slice(0, 3).map(i => i.name).join(' + ').slice(0, 56);
      const spSeason = wearing.map(i => i.season_group).find(s => s && s !== 'all_season');
      $('set-modal-season').value = spSeason || 'all_season';
      $('set-modal-occasion').value = wearing.some(i => i.occasion === 'formal') ? 'formal' : wearing.some(i => i.occasion === 'home') ? 'home' : 'daily';
      $('set-modal-engine').value = selectedImageProfileId || 'default';
      $('set-save-modal')?.classList.remove('hidden');
    });

    $('btn-confirm-save-set')?.addEventListener('click', async () => {
      const wearing = cachedItems.filter(it => it.status === 'wearing');
      if (!wearing.length) return;
      const r = await apiFetch('/api/companions/' + companionId + '/wardrobe/sets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: $('set-modal-name').value.trim(),
          season_group: $('set-modal-season').value,
          occasion: $('set-modal-occasion').value,
          preferred_image_profile_id: $('set-modal-engine').value,
          item_ids: wearing.map(i => i.id),
          pose_id: selectedPoseId || undefined,
          expression_id: selectedExprId || undefined,
        }),
      });
      const out = await r.json().catch(() => ({}));
      if (r.ok && out.ok) {
        $('set-save-modal')?.classList.add('hidden');
        setStatus(`✓ 已保存套装「${out.data?.set?.name || ''}」并绑定生图引擎`);
        await loadWardrobe();
      } else {
        setStatus(out.error || '保存失败', true);
      }
    });

    // Add Item Modal
    $('btn-open-add-item')?.addEventListener('click', () => {
      addItemImageDataUrl = '';
      $('add-item-name').value = '';
      $('add-item-file').value = '';
      $('add-item-preview')?.classList.add('hidden');
      if (activeSlot !== 'all' && SLOT_BY_KEY[activeSlot]) $('add-item-slot').value = activeSlot;
      $('add-item-modal')?.classList.remove('hidden');
    });

    $('add-item-file')?.addEventListener('change', (ev) => {
      const f = ev.currentTarget.files?.[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        addItemImageDataUrl = String(reader.result || '');
        if (addItemImageDataUrl) {
          $('add-item-preview-img').src = addItemImageDataUrl;
          $('add-item-preview')?.classList.remove('hidden');
        }
      };
      reader.readAsDataURL(f);
    });

    $('btn-confirm-add-item')?.addEventListener('click', async () => {
      const name = $('add-item-name').value.trim();
      if (!name && !addItemImageDataUrl) {
        setStatus('请填写单品名称或上传单品图片', true);
        return;
      }
      const btn = $('btn-confirm-add-item');
      btn.disabled = true;
      try {
        const r = await apiFetch('/api/companions/' + companionId + '/wardrobe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: name || undefined,
            slot: $('add-item-slot').value,
            season_group: $('add-item-season').value,
            occasion: $('add-item-occasion').value,
            status: $('add-item-wear-now').checked ? 'wearing' : 'owned',
            image: addItemImageDataUrl || undefined,
          }),
        });
        const out = await r.json().catch(() => ({}));
        if (!r.ok || !out.ok) throw new Error(out.error || '添加失败');
        $('add-item-modal')?.classList.add('hidden');
        setStatus(`✓ 已添置「${out.data?.item?.name || name}」`);
        await loadWardrobe();
      } catch (e) {
        setStatus('添加失败：' + e.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    // Batch Equip (衣柜多选批量删除)
    $('btn-equip-toggle-select')?.addEventListener('click', () => {
      equipSelectMode = !equipSelectMode;
      if (!equipSelectMode) selectedEquipIds.clear();
      renderEquipPanel();
    });
    $('btn-equip-select-all')?.addEventListener('click', () => {
      for (const id of lastVisibleEquipIds) selectedEquipIds.add(id);
      renderEquipPanel();
    });
    $('btn-equip-clear')?.addEventListener('click', () => {
      selectedEquipIds.clear();
      renderEquipPanel();
    });
    $('btn-equip-batch-delete')?.addEventListener('click', async () => {
      const itemIds = Array.from(selectedEquipIds);
      if (!itemIds.length) return;
      if (!window.confirm(`确定从衣柜中删除选中的 ${itemIds.length} 件单品吗？`)) return;
      const btn = $('btn-equip-batch-delete');
      if (btn) { btn.disabled = true; btn.textContent = '删除中…'; }
      setStatus(`正在批量删除 ${itemIds.length} 件衣柜单品…`);
      try {
        const r = await apiFetch('/api/companions/' + companionId + '/wardrobe/batch-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ item_ids: itemIds }),
        });
        const out = await r.json().catch(() => ({}));
        if (!r.ok || !out.ok) throw new Error(out.error || '批量删除失败');
        selectedEquipIds.clear();
        equipSelectMode = false;
        await loadWardrobe();
        setStatus(`✓ 已从衣柜删除 ${out.data?.deleted_count || 0} 件单品`);
      } catch (e) {
        setStatus('批量删除失败：' + e.message, true);
        updateEquipToolbar();
      }
    });

    // Batch Presets
    $('btn-fitting-preset-select-all')?.addEventListener('click', () => {
      for (const id of lastVisiblePresetIds) selectedPresetIds.add(id);
      renderPresetsPanel();
    });
    $('btn-fitting-preset-clear')?.addEventListener('click', () => {
      selectedPresetIds.clear();
      renderPresetsPanel();
    });
    const runBatch = async (saveAsSet) => {
      if (!selectedPresetIds.size) return;
      const r = await apiFetch('/api/companions/' + companionId + '/wardrobe/presets/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preset_ids: Array.from(selectedPresetIds),
          status: saveAsSet ? 'wearing' : 'owned',
          save_as_set: saveAsSet,
          season_group: activeSeason !== 'all' ? activeSeason : undefined,
          preferred_image_profile_id: selectedImageProfileId || undefined,
        }),
      });
      const out = await r.json().catch(() => ({}));
      if (r.ok && out.ok) {
        selectedPresetIds.clear();
        setStatus(saveAsSet
          ? `✓ 已批量入柜并存为套装「${out.data?.set?.name || '灵感套装'}」`
          : `✓ 批量入柜成功（新增 ${out.data?.created_count || 0} 件）`);
        if (saveAsSet) switchPanelTab('sets');
        await loadWardrobe();
      }
    };
    $('btn-fitting-preset-batch-owned')?.addEventListener('click', () => runBatch(false));
    $('btn-fitting-preset-batch-set')?.addEventListener('click', () => runBatch(true));
    $('btn-fitting-preset-batch-delete')?.addEventListener('click', async () => {
      const presetById = new Map((catalogCache?.outfitPresets || []).map(p => [p.id, p]));
      const customIds = Array.from(selectedPresetIds).filter(id => presetById.get(id)?.isCustom);
      if (!customIds.length) {
        setStatus('代码内置预设不支持删除，请勾选自定义或导入的单品', true);
        return;
      }
      if (!window.confirm(`确定永久删除选中的 ${customIds.length} 件灵感预设？\n将同步删除数据库记录、R2 原图文件与目录 JSON，无法撤销。`)) return;
      const btn = $('btn-fitting-preset-batch-delete');
      if (btn) { btn.disabled = true; btn.textContent = '删除并同步 R2 中…'; }
      setStatus(`正在永久删除 ${customIds.length} 件预设并清理 R2 原图…`);
      try {
        const r = await apiFetch('/api/wardrobe/catalog/presets/batch-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preset_ids: customIds }),
        });
        const out = await r.json().catch(() => ({}));
        if (!r.ok || !out.ok) throw new Error(out.error || '批量删除失败');
        for (const id of customIds) selectedPresetIds.delete(id);
        await loadCatalog();
        renderRightPanel();
        setStatus(`✓ 已永久删除 ${out.data?.deleted_count || 0} 件预设（同步清理 R2 原图 ${out.data?.asset_deleted_count || 0} 张）`);
      } catch (e) {
        setStatus('批量删除失败：' + e.message, true);
        updatePresetToolbar();
      }
    });

    // Reference portrait upload
    $('input-fitting-ref-portrait')?.addEventListener('change', (ev) => {
      const f = ev.currentTarget.files?.[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const r = await apiFetch('/api/companions/' + companionId + '/visual-identity/upload-reference', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ image: String(reader.result || '') }),
        });
        if (r.ok) {
          setStatus('✓ 人物锁脸参考图已更新');
          await loadRefStatus();
          await loadWardrobe();
        }
      };
      reader.readAsDataURL(f);
    });

    // Stage 360° / 3D uploads for current hero item
    const bindAssetUpload = (btnId, inputId, fieldPath) => {
      $(btnId)?.addEventListener('click', () => $(inputId)?.click());
      $(inputId)?.addEventListener('change', async (ev) => {
        const f = ev.currentTarget.files?.[0];
        if (!f) return;
        const wearing = cachedItems.filter(it => it.status === 'wearing');
        const target = wearing[0];
        if (!target) {
          setStatus('请先穿上一件主单品再上传 360° / 3D 资产', true);
          return;
        }
        setStatus(`正在上传 ${f.name}…`);
        const buf = await f.arrayBuffer();
        const r = await apiFetch('/api/companions/' + companionId + '/wardrobe/' + target.id + '/' + fieldPath + '?filename=' + encodeURIComponent(f.name), {
          method: 'POST',
          headers: { 'Content-Type': f.type || 'application/octet-stream' },
          body: buf,
        });
        const out = await r.json().catch(() => ({}));
        if (r.ok && out.ok) {
          setStatus(`✓ 已挂载 ${f.name} 到「${target.name}」`);
          await loadWardrobe();
        } else {
          setStatus(out.error || '上传失败', true);
        }
      });
    };
    bindAssetUpload('btn-stage-upload-360', 'input-stage-upload-360', 'turntable-upload');
    bindAssetUpload('btn-stage-upload-3d', 'input-stage-upload-3d', 'model-3d');

    // Engine Profile Modal
    $('btn-open-engine-modal')?.addEventListener('click', async () => {
      if ($('ep-msg')) $('ep-msg').textContent = '';
      await refreshImageProfilesModal();
      $('image-profile-modal')?.classList.remove('hidden');
    });
    document.querySelectorAll('[data-tpl]').forEach(btn => {
      btn.addEventListener('click', () => {
        const tpl = btn.dataset.tpl;
        $('ep-id').value = '';
        $('ep-api-key').value = '';
        if (tpl === 'gpt') {
          $('ep-name').value = 'GPT Image 精准叠穿';
          $('ep-provider').value = 'custom';
          $('ep-model').value = 'gpt-image-2';
          $('ep-edit-mode').value = 'multi';
          $('ep-style-hint').value = 'accurate multi-layer garment transfer, crisp textile realism';
        } else if (tpl === 'grok') {
          $('ep-name').value = 'Grok 质感大片';
          $('ep-provider').value = 'xai';
          $('ep-base-url').value = 'https://api.x.ai/v1';
          $('ep-model').value = 'grok-2-image';
          $('ep-edit-mode').value = 'single';
          $('ep-style-hint').value = 'vivid cinematic editorial fashion mood lighting';
        } else {
          $('ep-name').value = 'Gemini 极速出图';
          $('ep-provider').value = 'custom';
          $('ep-model').value = 'gemini-2.5-flash-image';
          $('ep-edit-mode').value = 'multi';
          $('ep-style-hint').value = '';
        }
      });
    });
    $('btn-ep-reset')?.addEventListener('click', () => {
      $('engine-profile-form')?.reset();
      $('ep-id').value = '';
      if ($('ep-msg')) $('ep-msg').textContent = '';
    });
    $('engine-profile-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const payload = {
        id: $('ep-id').value.trim() || undefined,
        name: $('ep-name').value.trim(),
        provider: $('ep-provider').value,
        base_url: $('ep-base-url').value.trim(),
        model: $('ep-model').value.trim(),
        api_key: $('ep-api-key').value.trim(),
        edit_mode: $('ep-edit-mode').value,
        style_hint: $('ep-style-hint').value.trim(),
      };
      const r = await apiFetch('/api/image-profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const out = await r.json().catch(() => ({}));
      if (r.ok && out.ok) {
        if (out.data?.profile?.id) selectedImageProfileId = out.data.profile.id;
        $('engine-profile-form')?.reset();
        $('ep-id').value = '';
        if ($('ep-msg')) $('ep-msg').textContent = `✓ 已保存引擎「${out.data?.profile?.name || ''}」`;
        await refreshImageProfilesModal();
      } else if ($('ep-msg')) {
        $('ep-msg').textContent = '保存失败：' + (out.error || '请检查参数');
      }
    });

    // Close modals via button / backdrop / Escape
    document.querySelectorAll('[data-close-modal]').forEach(btn => {
      btn.addEventListener('click', () => $(btn.dataset.closeModal)?.classList.add('hidden'));
    });
    document.querySelectorAll('.fitting-modal').forEach(modal => {
      modal.addEventListener('click', (ev) => {
        if (ev.target === modal) modal.classList.add('hidden');
      });
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        document.querySelectorAll('.fitting-modal').forEach(m => m.classList.add('hidden'));
      }
    });
  }

  async function loadCatalog() {
    try {
      const r = await apiFetch('/api/wardrobe/catalog');
      const d = await r.json().catch(() => ({}));
      if (r.ok && d?.ok && d.data) {
        catalogCache = d.data;
        renderPoseAndExprSelects();
        if (panelTab === 'presets') renderPresetsPanel();
      }
    } catch { /* ignore */ }
  }

  async function init() {
    populateStaticSlotSelects();
    wireStaticListeners();
    const ok = await ensureAuthAndCompanion();
    $('fitting-loading')?.classList.add('hidden');
    if (!ok) {
      $('fitting-empty-companion')?.classList.remove('hidden');
      return;
    }
    $('fitting-workspace')?.classList.remove('hidden');
    await Promise.all([
      loadRefStatus(),
      loadCatalog(),
      loadWardrobe(),
    ]);
  }

  init();
})();
