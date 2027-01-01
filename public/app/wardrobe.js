/* 溪语 AI · 赛博试衣间主逻辑（19细分槽位 · 一屏锁死 Studio 工作台 · 5~6列可视化图库） */
(function () {
  'use strict';

  const SLOT_META = [
    // 左列：整套 + 头部 & 配饰（9）
    { key: 'full_outfit', side: 'left', core: true, emoji: '✨', label: '整套穿搭', short: '整套', cap: 1 },
    { key: 'headwear', side: 'left', core: false, emoji: '🎩', label: '帽子/头饰', short: '帽子', cap: 1 },
    { key: 'hair_acc', side: 'left', core: false, emoji: '🎀', label: '发卡/发饰', short: '发饰', cap: 3 },
    { key: 'eyewear', side: 'left', core: false, emoji: '🕶️', label: '眼镜/墨镜', short: '眼镜', cap: 1 },
    { key: 'earrings', side: 'left', core: false, emoji: '✨', label: '耳环/耳饰', short: '耳饰', cap: 1 },
    { key: 'neckwear', side: 'left', core: false, emoji: '🧣', label: '颈饰/围巾', short: '颈饰', cap: 2 },
    { key: 'hand_acc', side: 'left', core: false, emoji: '🧤', label: '手饰/手套', short: '手饰', cap: 3 },
    { key: 'bag', side: 'left', core: true, emoji: '👜', label: '包包', short: '包包', cap: 1 },
    { key: 'accessory', side: 'left', core: true, emoji: '🪅', label: '其他配饰', short: '配饰', cap: 3 },
    // 右列：上装3层 + 连衣裙 + 下装3层 + 足部3层（10）
    { key: 'outerwear', side: 'right', core: true, emoji: '🧥', label: '外套', short: '外套', cap: 1 },
    { key: 'top', side: 'right', core: true, emoji: '👚', label: '上衣', short: '上衣', cap: 1 },
    { key: 'inner_top', side: 'right', core: false, emoji: '🩱', label: '内衣/内搭', short: '内搭', cap: 1, inner: true },
    { key: 'dress', side: 'right', core: true, emoji: '👗', label: '连衣裙/礼服', short: '连衣裙', cap: 1 },
    { key: 'bottom', side: 'right', core: true, emoji: '👖', label: '下装/半身裙', short: '下装', cap: 1 },
    { key: 'safety_shorts', side: 'right', core: false, emoji: '🩳', label: '安全裤', short: '安全裤', cap: 1, inner: true },
    { key: 'inner_bottom', side: 'right', core: false, emoji: '🩲', label: '贴身底裤', short: '底裤', cap: 1, inner: true },
    { key: 'tights', side: 'right', core: false, emoji: '🦵', label: '丝袜/打底', short: '丝袜', cap: 1 },
    { key: 'socks', side: 'right', core: false, emoji: '🧦', label: '袜子/运动袜', short: '袜子', cap: 1 },
    { key: 'shoes', side: 'right', core: true, emoji: '👟', label: '鞋子/长靴', short: '鞋子', cap: 1 },
  ];
  const SLOT_BY_KEY = Object.fromEntries(SLOT_META.map(s => [s.key, s]));
  const INNER_SLOTS = new Set(['inner_top', 'inner_bottom', 'safety_shorts']);
  const PAGE_SIZE = 48;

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
  const PW_CATEGORIES = [
    { key: 'all', label: '全部风格' },
    { key: 'daily_season', label: '🌤 日常四季' },
    { key: 'formal', label: '🥂 派对礼服' },
    { key: 'swim', label: '🏖️ 泳装' },
    { key: 'sexy', label: '✨ 性感' },
    { key: 'lingerie', label: '🎀 内衣' },
  ];
  const POSE_LINES = [
    { key: 'all', label: '全部姿势' },
    { key: '全身标准', label: '🧍 全身标准' },
    { key: '上半身', label: '🤳 上半身' },
    { key: '全身性感', label: '💃 全身性感' },
    { key: 'couple', label: '💕 双人互动' },
    { key: 'builtin', label: '🎨 内置精华' },
  ];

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
  let showAllSlots = false;
  let panelTab = 'equip'; // 'equip' | 'sets' | 'presets' | 'poses' | 'expressions'
  let searchQuery = '';
  let activeSeason = 'all';
  let activeOccasion = 'all';
  let activePwCat = 'all';
  let activeSlot = 'all';
  let onlyWearing = false;
  let equipSelectMode = false;
  const selectedEquipIds = new Set();
  let lastVisibleEquipIds = [];
  let activePresetSlot = 'all';
  const selectedPresetIds = new Set();
  let lastVisiblePresetIds = [];
  const cardModeMap = new Map();

  let activePoseLine = 'all';
  let activePoseTag = 'all';
  let activeExprEmotion = 'all';
  let equipPageLimit = PAGE_SIZE;
  let presetPageLimit = PAGE_SIZE;
  let posePageLimit = PAGE_SIZE;
  let exprPageLimit = PAGE_SIZE;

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
    el.className = 'text-[11px] font-medium min-h-[15px] leading-snug ' + (isError ? 'text-red-500' : 'text-sakura-deep');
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
    const hasLocalOrPreset = kind === 'tryon'
      ? Boolean(it.tryon_image_path)
      : Boolean(it.source_image_path || it.preset_id);
    return hasLocalOrPreset ? ('/api/companions/' + companionId + '/wardrobe/' + it.id + '/image?kind=' + kind) : '';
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
    const html = SLOT_META.map(m => `<option value="${m.key}">${m.emoji} ${escHtml(m.label)}</option>`).join('');
    if ($('add-item-slot')) {
      $('add-item-slot').innerHTML = html;
      $('add-item-slot').value = 'top';
    }
    if ($('item-edit-slot')) {
      $('item-edit-slot').innerHTML = html;
    }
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

  function getAllPoses() {
    if (!catalogCache) return [];
    const seen = new Set();
    const list = [];
    for (const p of [...(catalogCache.soloPoses || []), ...(catalogCache.couplePoses || [])]) {
      if (!p?.id || seen.has(p.id)) continue;
      seen.add(p.id);
      list.push(p);
    }
    return list;
  }

  function renderDockRecipeChips() {
    const poses = getAllPoses();
    const poseObj = poses.find(p => p.id === selectedPoseId) || null;
    const poseChip = $('dock-pose-chip');
    const poseThumb = $('dock-pose-thumb');
    const poseEmoji = $('dock-pose-emoji');
    const poseLabel = $('dock-pose-label');
    const poseClear = $('btn-clear-pose-chip');
    if (poseChip && poseLabel) {
      poseChip.classList.toggle('is-active', Boolean(poseObj));
      poseLabel.textContent = poseObj ? poseObj.label : '随机自然';
      poseClear?.classList.toggle('hidden', !poseObj);
      if (poseObj?.previewUrl && !poseObj.authRequired && /^https?:\/\//i.test(poseObj.previewUrl)) {
        if (poseThumb) { poseThumb.src = poseObj.previewUrl; poseThumb.classList.remove('hidden'); }
        poseEmoji?.classList.add('hidden');
      } else {
        poseThumb?.classList.add('hidden');
        if (poseEmoji) {
          poseEmoji.textContent = poseObj?.emoji || '🎲';
          poseEmoji.classList.remove('hidden');
        }
      }
    }

    const exprs = catalogCache?.expressions || [];
    const exprObj = exprs.find(e => e.id === selectedExprId) || null;
    const exprChip = $('dock-expr-chip');
    const exprThumb = $('dock-expr-thumb');
    const exprEmoji = $('dock-expr-emoji');
    const exprLabel = $('dock-expr-label');
    const exprClear = $('btn-clear-expr-chip');
    if (exprChip && exprLabel) {
      exprChip.classList.toggle('is-active', Boolean(exprObj));
      exprLabel.textContent = exprObj ? `${exprObj.emotion}·${exprObj.label}` : '按心情自动';
      exprClear?.classList.toggle('hidden', !exprObj);
      if (exprObj?.previewUrl && !exprObj.authRequired && /^https?:\/\//i.test(exprObj.previewUrl)) {
        if (exprThumb) { exprThumb.src = exprObj.previewUrl; exprThumb.classList.remove('hidden'); }
        exprEmoji?.classList.add('hidden');
      } else {
        exprThumb?.classList.add('hidden');
        if (exprEmoji) {
          exprEmoji.textContent = '😊';
          exprEmoji.classList.remove('hidden');
        }
      }
    }
  }

  function renderPoseAndExprSelects() {
    const poseSel = $('fitting-pose-select');
    const poses = getAllPoses();
    if (poseSel) {
      const cur = selectedPoseId;
      poseSel.innerHTML = '<option value="">随机自然</option>' + poses.map(p =>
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
    renderDockRecipeChips();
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
      return Boolean(it.source_public_url || it.source_image_path || it.preset_id);
    }).length;
  }

  function renderPaperDollRails() {
    const wearing = cachedItems.filter(it => it.status === 'wearing');
    const bySlot = new Map();
    for (const w of wearing) {
      if (!bySlot.has(w.slot)) bySlot.set(w.slot, []);
      bySlot.get(w.slot).push(w);
    }
    const totalBySlot = new Map();
    for (const it of cachedItems) {
      totalBySlot.set(it.slot, (totalBySlot.get(it.slot) || 0) + 1);
    }

    if ($('fitting-wearing-count-pill')) {
      $('fitting-wearing-count-pill').textContent = `已穿 ${wearing.length} 件`;
    }
    const visibleImgCount = computeVisibleWithImagesCount(wearing);
    $('fitting-twopass-pill')?.classList.toggle('hidden', visibleImgCount <= 5);
    const allSlotBtn = $('btn-slot-all');
    if (allSlotBtn) {
      allSlotBtn.classList.toggle('active', activeSlot === 'all');
      allSlotBtn.innerHTML = `<span>✨ 全部部位</span><span>${cachedItems.length}</span>`;
    }
    const slotToggleBtn = $('btn-toggle-all-slots');
    if (slotToggleBtn) {
      slotToggleBtn.classList.toggle('is-active', showAllSlots);
      slotToggleBtn.textContent = showAllSlots ? '🧩 收起空槽' : '🧩 19槽位';
    }

    const buildRail = (side, container) => {
      if (!container) return;
      container.innerHTML = '';
      for (const meta of SLOT_META) {
        if (meta.side !== side) continue;
        const equipped = bySlot.get(meta.key) || [];
        const totalCnt = totalBySlot.get(meta.key) || 0;
        if (!showAllSlots && !meta.core && !equipped.length && totalCnt === 0 && activeSlot !== meta.key) continue;

        const node = document.createElement('div');
        node.className = 'slot-node'
          + (equipped.length ? ' is-equipped' : '')
          + (activeSlot === meta.key ? ' is-selected' : '');
        node.title = meta.label + (meta.cap > 1 ? `（最多同时佩戴 ${meta.cap} 件）` : '');

        const badgeText = meta.cap > 1 ? `${equipped.length}/${meta.cap}` : (totalCnt > 0 ? String(totalCnt) : '');
        const capBadge = badgeText ? `<span class="slot-node-cap">${badgeText}</span>` : '';
        const chipsHtml = equipped.length
          ? equipped.map(it =>
            `<div class="slot-chip"><span class="truncate" title="${escHtml(it.name)}">${escHtml(it.name)}</span><button type="button" class="slot-chip-x" data-unwear-id="${it.id}" title="卸下">×</button></div>`,
          ).join('')
          : `<span class="slot-empty-label">${totalCnt > 0 ? '点击查看' : (meta.inner ? '未穿打底' : '空槽位')}</span>`;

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
          equipPageLimit = PAGE_SIZE;
          switchPanelTab('equip');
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
      $('stage-active-chips').innerHTML = wearing.slice(0, 5).map(it =>
        `<span class="text-[9.5px] px-1.5 py-0.5 rounded-full bg-white/20 backdrop-blur border border-white/25">${escHtml((SLOT_BY_KEY[it.slot]?.emoji || '👗') + ' ' + it.name)}</span>`,
      ).join('');
    }
    const syncPill = $('stage-sync-pill');
    if (syncPill) {
      if (!wearing.length) {
        syncPill.classList.add('hidden');
      } else if (cachedHeroCombo?.matched) {
        syncPill.textContent = '✅ 已合拍';
        syncPill.className = 'stage-sync-pill is-synced';
      } else {
        syncPill.textContent = `⚠️ 待合拍(${wearing.length})`;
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
      } else if (heroItem && (heroItem.source_public_url || heroItem.source_image_path)) {
        targetUrl = itemImageUrl(heroItem, 'source');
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

  function getPosewearSubCat(entry) {
    const pid = String(entry?.preset_id || entry?.id || '');
    const color = String(entry?.color || '').trim();
    if (/^pw_cos_SWM-/i.test(pid) || color === '泳装') return 'swim';
    if (/^pw_cos_SXY-/i.test(pid) || color === '性感') return 'sexy';
    if (/^pw_cos_LNG-/i.test(pid) || color === '内衣') return 'lingerie';
    if (/^pw_cos_PTY-/i.test(pid) || color === '派对礼服' || entry?.occasion === 'formal') return 'formal';
    return 'daily_season';
  }

  function matchesSearchText(entry, q) {
    if (!q) return true;
    const rawTags = Array.isArray(entry.styleTags)
      ? entry.styleTags
      : Array.isArray(entry.style_tags)
        ? entry.style_tags
        : [];
    const haystack = [
      entry.id,
      entry.preset_id,
      entry.name,
      entry.label,
      entry.category,
      entry.color,
      entry.tag,
      entry.framingLabel,
      entry.emotion,
      entry.descZh,
      ...rawTags,
    ].filter(Boolean).join(' ').toLowerCase();
    return haystack.includes(q);
  }

  function filterByTaxonomy(entry) {
    const sg = entry.season_group || entry.seasonGroup || 'all_season';
    const occ = entry.occasion || 'daily';
    if (activeSeason !== 'all' && sg !== activeSeason) return false;
    if (activeOccasion !== 'all' && occ !== activeOccasion) return false;
    if (activePwCat !== 'all' && getPosewearSubCat(entry) !== activePwCat) return false;
    if (searchQuery && !matchesSearchText(entry, searchQuery)) return false;
    return true;
  }

  function resetScrollAndPages() {
    equipPageLimit = PAGE_SIZE;
    presetPageLimit = PAGE_SIZE;
    posePageLimit = PAGE_SIZE;
    exprPageLimit = PAGE_SIZE;
    const scroller = $('fitting-right-scroll');
    if (scroller) scroller.scrollTop = 0;
  }

  function renderSeasonAndOccasionBars() {
    const sourceList = panelTab === 'sets'
      ? cachedSets
      : panelTab === 'presets'
        ? (catalogCache?.outfitPresets || [])
        : cachedItems;

    const sBar = $('right-season-bar');
    if (sBar) {
      sBar.innerHTML = '';
      const recKeys = new Set((cachedWeather?.preferredSeasons || []).map(s => SEASON_ZH_TO_KEY[s]).filter(Boolean));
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
          resetScrollAndPages();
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
          resetScrollAndPages();
          renderRightPanel();
        });
        oBar.appendChild(btn);
      }
    }

    const pwBar = $('right-pw-cat-bar');
    if (pwBar) {
      pwBar.innerHTML = '';
      for (const cat of PW_CATEGORIES) {
        const cnt = cat.key === 'all'
          ? sourceList.length
          : sourceList.filter(x => getPosewearSubCat(x) === cat.key).length;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'slot-filter-pill' + (activePwCat === cat.key ? ' active' : '');
        btn.textContent = `${cat.label} ${cnt}`;
        btn.addEventListener('click', () => {
          activePwCat = cat.key;
          resetScrollAndPages();
          renderRightPanel();
        });
        pwBar.appendChild(btn);
      }
    }
  }

  function renderLoadMore(wrapId, totalCount, shownCount, onMore) {
    const wrap = $(wrapId);
    if (!wrap) return;
    if (shownCount >= totalCount) {
      wrap.classList.add('hidden');
      wrap.innerHTML = '';
      return;
    }
    const left = totalCount - shownCount;
    wrap.classList.remove('hidden');
    wrap.innerHTML = `<button type="button" class="fitting-ghost-btn text-xs px-4 py-1.5">展开更多（还剩 ${left} 项 · 当前 ${shownCount}/${totalCount}）</button>`;
    wrap.querySelector('button')?.addEventListener('click', onMore);
  }

  function openItemEditModal(it) {
    if (!it) return;
    $('item-edit-id').value = String(it.id);
    if ($('item-edit-title')) $('item-edit-title').textContent = `⚙️ 调整「${it.name}」`;
    if ($('item-edit-slot')) $('item-edit-slot').value = it.slot;
    if ($('item-edit-season')) $('item-edit-season').value = it.season_group || 'all_season';
    if ($('item-edit-occasion')) $('item-edit-occasion').value = it.occasion || 'daily';
    const isInner = INNER_SLOTS.has(it.slot);
    $('item-edit-inner-wrap')?.classList.toggle('hidden', !isInner);
    if ($('item-edit-inner-vis')) $('item-edit-inner-vis').checked = Boolean(it.is_inner_visible);
    $('item-edit-modal')?.classList.remove('hidden');
  }

  function updateEquipToolbar() {
    const validIds = new Set(cachedItems.map(it => it.id));
    for (const id of Array.from(selectedEquipIds)) {
      if (!validIds.has(id)) selectedEquipIds.delete(id);
    }
    const count = selectedEquipIds.size;
    $('equip-batch-toolbar')?.classList.toggle('hidden', !equipSelectMode);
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
      resetScrollAndPages();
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
        resetScrollAndPages();
        renderEquipPanel();
        renderPaperDollRails();
      });
      pillsEl.appendChild(btn);
    }

    const visibleAll = activeSlot === 'all'
      ? taxFiltered
      : taxFiltered.filter(it => it.slot === activeSlot);
    const visible = visibleAll.slice(0, equipPageLimit);
    lastVisibleEquipIds = visible.map(it => it.id);
    updateEquipToolbar();

    gridEl.innerHTML = '';
    if (!visible.length) {
      gridEl.innerHTML = '<div class="col-span-full text-center text-xs text-mute py-10">当前筛选下还没有单品，点左下方「＋ 添单品」或切换筛选条件试试～</div>';
      renderLoadMore('equip-load-more-wrap', 0, 0, () => {});
      return;
    }

    for (const it of visible) {
      const isWearing = it.status === 'wearing';
      const isPicked = equipSelectMode && selectedEquipIds.has(it.id);
      const hasTryon = Boolean(it.tryon_public_url || it.tryon_image_path);
      const hasSource = Boolean(it.source_public_url || it.source_image_path || it.preset_id);
      const mode = cardModeMap.get(it.id) || (hasTryon ? 'tryon' : 'source');
      const rawUrl = itemImageUrl(it, mode);
      const isDirectHttp = Boolean(rawUrl && /^https?:\/\//i.test(rawUrl));

      const card = document.createElement('div');
      card.className = 'fitting-item-card' + (isWearing ? ' is-wearing' : '') + (isPicked ? ' is-selected' : '');
      const pickDotHtml = equipSelectMode
        ? `<button type="button" data-act="pick-equip" class="preset-pick-dot" title="勾选单品">${isPicked ? '✓' : ''}</button>`
        : '';

      const imgHtml = rawUrl
        ? (isDirectHttp
            ? `<img data-role="card-img" src="${escHtml(rawUrl)}" loading="lazy" decoding="async" alt="${escHtml(it.name)}" />`
            : `<img data-role="card-img" class="hidden" loading="lazy" decoding="async" alt="${escHtml(it.name)}" />`)
        : '';

      card.innerHTML = `
        <div class="fitting-item-stage" data-act="preview">
          ${pickDotHtml}
          <span class="fitting-item-pill ${isWearing ? 'is-wearing' : ''}">${isWearing ? '✨ 在穿' : (SLOT_BY_KEY[it.slot]?.short || '珍藏')}</span>
          ${(hasTryon && hasSource) ? `<button type="button" data-act="swap-img" class="fitting-item-mode">${mode === 'tryon' ? '试穿照⇄' : '商品图⇄'}</button>` : `<span class="fitting-item-mode">${escHtml(SEASON_TEXT[it.season_group || 'all_season'] || '✨ 四季')}</span>`}
          ${imgHtml}
          ${rawUrl ? '' : `<div data-role="card-ph" class="text-2xl">${SLOT_BY_KEY[it.slot]?.emoji || '👗'}</div>`}
          <button type="button" data-act="edit-attr" class="fitting-item-gear" title="调整槽位 / 季节 / 场合">⚙️</button>
        </div>
        <div class="fitting-item-body">
          <div class="text-[11px] font-bold text-ink truncate" title="${escHtml(it.name)}">${escHtml(it.name)}</div>
          <div class="flex items-center gap-1 mt-auto">
            <button type="button" data-act="wear-toggle" class="flex-1 ${isWearing ? 'fitting-ghost-btn' : 'fitting-primary-btn'} text-[10.5px] py-1 px-1.5">${isWearing ? '↩ 脱下' : '👗 穿上'}</button>
            <button type="button" data-act="solo-tryon" class="fitting-ghost-btn text-[10.5px] py-1 px-1.5" title="结合其他在穿部位拍试穿照">📸</button>
            <button type="button" data-act="del" class="fitting-ghost-btn text-[10.5px] py-1 px-1.5" title="删除">🗑</button>
          </div>
        </div>
      `;

      if (rawUrl && !isDirectHttp) {
        const imgEl = card.querySelector('[data-role="card-img"]');
        fetchImgBlobUrl(rawUrl).then(res => {
          if (res && imgEl) {
            imgEl.src = res;
            imgEl.classList.remove('hidden');
          }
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
      card.querySelector('[data-act="edit-attr"]')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openItemEditModal(it);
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
      card.querySelector('[data-act="wear-toggle"]')?.addEventListener('click', () => toggleWearItem(it.id, !isWearing));
      card.querySelector('[data-act="solo-tryon"]')?.addEventListener('click', () => triggerSingleTryon(it));
      card.querySelector('[data-act="del"]')?.addEventListener('click', () => deleteItem(it));

      gridEl.appendChild(card);
    }

    renderLoadMore('equip-load-more-wrap', visibleAll.length, visible.length, () => {
      equipPageLimit += PAGE_SIZE;
      renderEquipPanel();
    });
  }

  function renderSetsPanel() {
    const gridEl = $('right-set-grid');
    if (!gridEl) return;
    const filtered = cachedSets.filter(filterByTaxonomy);
    gridEl.innerHTML = '';
    if (!filtered.length) {
      gridEl.innerHTML = '<div class="col-span-full text-center text-xs text-mute py-10">当前条件下还没有已保存套装，在左栏搭好衣服点「💾 存套装」即可～</div>';
      return;
    }

    for (const s of filtered) {
      const allWearing = s.items?.length > 0 && s.items.every(i => i.status === 'wearing');
      const card = document.createElement('div');
      card.className = 'fitting-item-card' + (allWearing ? ' is-wearing' : '');
      const prefEngine = s.preferred_image_profile_id
        ? imageProfiles.find(p => p.id === s.preferred_image_profile_id)
        : null;
      const engineBadge = prefEngine ? `🎨 ${prefEngine.name}` : '默认引擎';
      const coverUrl = (s.cover_public_url && /^https?:\/\//i.test(s.cover_public_url))
        ? s.cover_public_url
        : (s.cover_image_path ? ('/api/companions/' + companionId + '/wardrobe/outfit-image/' + encodeURIComponent(s.cover_image_path.split('/').pop())) : '');

      card.innerHTML = `
        <div class="fitting-item-stage">
          <span class="fitting-item-pill ${allWearing ? 'is-wearing' : ''}">${allWearing ? '✨ 在穿' : '🧩 套装'}</span>
          <span class="fitting-item-mode">${escHtml(SEASON_TEXT[s.season_group || 'all_season'] || '✨ 四季')}</span>
          <img data-role="set-img" class="hidden" loading="lazy" alt="${escHtml(s.name)}" />
          <div data-role="set-ph" class="text-2xl">🧩</div>
        </div>
        <div class="fitting-item-body">
          <div class="text-[11px] font-bold text-ink truncate" title="${escHtml(s.name)}">${escHtml(s.name)}</div>
          <div class="text-[10px] text-mute truncate">${escHtml(engineBadge)} · ${(s.items || []).length} 件</div>
          <div class="flex items-center gap-1 mt-auto">
            <button type="button" data-act="wear-set" class="flex-1 fitting-primary-btn text-[10.5px] py-1 px-1.5">${allWearing ? '✨ 在穿' : '👗 穿整套'}</button>
            <button type="button" data-act="shoot-set" class="fitting-ghost-btn text-[10.5px] py-1 px-1.5" title="重拍全身大片">📸</button>
            <button type="button" data-act="del-set" class="fitting-ghost-btn text-[10.5px] py-1 px-1.5" title="删除套装">🗑</button>
          </div>
        </div>
      `;

      if (coverUrl) {
        const imgEl = card.querySelector('[data-role="set-img"]');
        const phEl = card.querySelector('[data-role="set-ph"]');
        fetchImgBlobUrl(coverUrl).then(res => {
          if (!res || !imgEl) return;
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
        resetScrollAndPages();
        renderPresetsPanel();
      });
      barEl.appendChild(btn);
    }

    const visibleAll = activePresetSlot === 'all'
      ? taxFiltered
      : taxFiltered.filter(p => p.slot === activePresetSlot);
    const visible = visibleAll.slice(0, presetPageLimit);
    lastVisiblePresetIds = visible.map(p => p.id);
    gridEl.innerHTML = '';
    if (!visible.length) {
      gridEl.innerHTML = '<div class="col-span-full text-center text-xs text-mute py-10">当前条件下暂无灵感单品，换个筛选条件试试～</div>';
      renderLoadMore('preset-load-more-wrap', 0, 0, () => {});
      updatePresetToolbar();
      return;
    }

    for (const p of visible) {
      const isPicked = selectedPresetIds.has(p.id);
      const card = document.createElement('div');
      card.className = 'fitting-item-card' + (isPicked ? ' is-selected' : '');
      const isDirectHttp = Boolean(p.previewUrl && !p.authRequired && /^https?:\/\//i.test(p.previewUrl));
      const visual = p.previewUrl
        ? (isDirectHttp
            ? `<img data-role="p-img" src="${escHtml(p.previewUrl)}" loading="lazy" decoding="async" alt="${escHtml(p.name)}" />`
            : `<img data-role="p-img" class="hidden" loading="lazy" decoding="async" alt="${escHtml(p.name)}" />`)
        : `<span class="text-3xl">${escHtml(p.emoji || '👗')}</span>`;
      card.innerHTML = `
        <div class="fitting-item-stage">
          <button type="button" data-act="pick-preset" class="preset-pick-dot" title="勾选加入批量入柜">${isPicked ? '✓' : ''}</button>
          <span class="fitting-item-mode">${escHtml(SEASON_TEXT[p.seasonGroup || 'all_season'] || '✨ 四季')}</span>
          ${visual}
        </div>
        <div class="fitting-item-body">
          <div class="text-[11px] font-bold text-ink truncate" title="${escHtml(p.name)}">${escHtml(p.name)}</div>
          <div class="text-[9.5px] text-mute truncate">${escHtml((SLOT_BY_KEY[p.slot]?.short || p.category) + (p.color ? ' · ' + p.color : ''))}</div>
          <div class="flex items-center gap-1 mt-auto">
            <button type="button" data-act="preset-wear" class="flex-1 fitting-primary-btn text-[10.5px] py-1 px-1.5">👗 穿上</button>
            <button type="button" data-act="preset-own" class="fitting-ghost-btn text-[10.5px] py-1 px-1.5" title="收入衣柜">💎</button>
            ${p.isCustom ? '<button type="button" data-act="preset-del" class="fitting-danger-btn text-[10.5px] py-1 px-1.5" title="永久删除预设与 R2 图片">🗑</button>' : ''}
          </div>
        </div>
      `;
      if (p.previewUrl && !isDirectHttp) {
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
    renderLoadMore('preset-load-more-wrap', visibleAll.length, visible.length, () => {
      presetPageLimit += PAGE_SIZE;
      renderPresetsPanel();
    });
    updatePresetToolbar();
  }

  function getPoseLineCategory(pose) {
    if (!pose) return '全身标准';
    if (pose.kind === 'couple' || pose.framingLabel === '双人互动') return 'couple';
    if (!pose.isCustom) return 'builtin';
    if (pose.framingLabel === '上半身') return '上半身';
    if (pose.framingLabel === '全身性感') return '全身性感';
    return '全身标准';
  }

  function renderPosesPanel() {
    const lineBar = $('fitting-pose-line-bar');
    const tagSel = $('fitting-pose-tag-select');
    const gridEl = $('fitting-pose-grid');
    if (!gridEl) return;

    const allPoses = getAllPoses();
    if (lineBar) {
      lineBar.innerHTML = '';
      for (const line of POSE_LINES) {
        const cnt = line.key === 'all'
          ? allPoses.length
          : allPoses.filter(p => getPoseLineCategory(p) === line.key).length;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'slot-filter-pill' + (activePoseLine === line.key ? ' active' : '');
        btn.textContent = `${line.label} ${cnt}`;
        btn.addEventListener('click', () => {
          activePoseLine = line.key;
          activePoseTag = 'all';
          resetScrollAndPages();
          renderPosesPanel();
        });
        lineBar.appendChild(btn);
      }
    }

    const lineFiltered = activePoseLine === 'all'
      ? allPoses
      : allPoses.filter(p => getPoseLineCategory(p) === activePoseLine);

    if (tagSel) {
      const tagCounts = new Map();
      for (const p of lineFiltered) {
        const t = String(p.tag || '').trim();
        if (t) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
      }
      const prev = activePoseTag;
      tagSel.innerHTML = `<option value="all">全部姿态 (${lineFiltered.length})</option>`
        + [...tagCounts.entries()].map(([t, c]) => `<option value="${escHtml(t)}"${t === prev ? ' selected' : ''}>${escHtml(t)} (${c})</option>`).join('');
      if (prev !== 'all' && !tagCounts.has(prev)) activePoseTag = 'all';
    }

    const visibleAll = lineFiltered.filter(p =>
      (activePoseTag === 'all' || p.tag === activePoseTag)
      && matchesSearchText(p, searchQuery),
    );
    const visible = visibleAll.slice(0, posePageLimit);

    gridEl.innerHTML = '';
    if (!visible.length) {
      gridEl.innerHTML = '<div class="col-span-full text-center text-xs text-mute py-10">当前筛选下没有匹配的姿势，试试切换分类或清空搜索～</div>';
      renderLoadMore('pose-load-more-wrap', 0, 0, () => {});
      return;
    }

    for (const p of visible) {
      const isActive = selectedPoseId === p.id;
      const isDirectHttp = Boolean(p.previewUrl && !p.authRequired && /^https?:\/\//i.test(p.previewUrl));
      const card = document.createElement('div');
      card.className = 'studio-pose-card' + (isActive ? ' is-active' : '');
      card.title = p.descZh || p.label;
      const mediaHtml = p.previewUrl
        ? (isDirectHttp
            ? `<img data-role="pose-img" src="${escHtml(p.previewUrl)}" loading="lazy" decoding="async" alt="${escHtml(p.label)}" />`
            : `<img data-role="pose-img" class="hidden" loading="lazy" decoding="async" alt="${escHtml(p.label)}" />`)
        : `<span class="text-3xl">${escHtml(p.emoji || '🤸')}</span>`;

      card.innerHTML = `
        <div class="studio-pose-stage">
          ${p.isCustom ? '<button type="button" data-act="del-pose" class="studio-pose-del" title="删除自定义姿势">×</button>' : ''}
          <span class="studio-pose-badge">${escHtml(p.framingLabel || p.tag || '')}</span>
          ${mediaHtml}
        </div>
        <div class="studio-pose-meta">
          <div class="studio-pose-title">${escHtml(p.label)}</div>
          <div class="studio-pose-sub">${escHtml(p.tag || p.kind || '')}</div>
        </div>
      `;

      if (p.previewUrl && !isDirectHttp) {
        const imgEl = card.querySelector('[data-role="pose-img"]');
        fetchImgBlobUrl(p.previewUrl).then(res => {
          if (res && imgEl) { imgEl.src = res; imgEl.classList.remove('hidden'); }
        });
      }

      card.querySelector('[data-act="del-pose"]')?.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        if (!window.confirm(`确定删除姿势「${p.label}」吗？`)) return;
        const r = await apiFetch('/api/wardrobe/catalog/poses/' + encodeURIComponent(p.id), { method: 'DELETE' });
        if (r.ok) {
          if (selectedPoseId === p.id) selectedPoseId = '';
          await loadCatalog();
          renderPosesPanel();
          setStatus(`已删除姿势「${p.label}」`);
        }
      });

      card.addEventListener('click', () => {
        selectedPoseId = selectedPoseId === p.id ? '' : p.id;
        renderPoseAndExprSelects();
        renderPosesPanel();
        setStatus(selectedPoseId ? `已选定姿势「${p.label}」` : '已切回：随机自然姿势');
      });

      gridEl.appendChild(card);
    }

    renderLoadMore('pose-load-more-wrap', visibleAll.length, visible.length, () => {
      posePageLimit += PAGE_SIZE;
      renderPosesPanel();
    });
  }

  function renderExpressionsPanel() {
    const emoBar = $('fitting-expr-emo-bar');
    const gridEl = $('fitting-expr-grid');
    if (!gridEl) return;

    const exprs = catalogCache?.expressions || [];
    if (emoBar) {
      const counts = new Map();
      for (const e of exprs) {
        const em = e.emotion || '开心';
        counts.set(em, (counts.get(em) || 0) + 1);
      }
      const tabs = [
        { key: 'all', label: `全部 ${exprs.length}` },
        ...[...counts.entries()].map(([em, c]) => ({ key: em, label: `${em} ${c}` })),
      ];
      emoBar.innerHTML = '';
      for (const t of tabs) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'slot-filter-pill' + (activeExprEmotion === t.key ? ' active' : '');
        btn.textContent = t.label;
        btn.addEventListener('click', () => {
          activeExprEmotion = t.key;
          resetScrollAndPages();
          renderExpressionsPanel();
        });
        emoBar.appendChild(btn);
      }
    }

    const visibleAll = exprs.filter(e =>
      (activeExprEmotion === 'all' || e.emotion === activeExprEmotion)
      && matchesSearchText(e, searchQuery),
    );
    const visible = visibleAll.slice(0, exprPageLimit);

    gridEl.innerHTML = '';
    if (!visible.length) {
      gridEl.innerHTML = '<div class="col-span-full text-center text-xs text-mute py-10">当前情绪筛选下暂无表情参考图～</div>';
      renderLoadMore('expr-load-more-wrap', 0, 0, () => {});
      return;
    }

    for (const e of visible) {
      const isActive = selectedExprId === e.id;
      const isDirectHttp = Boolean(e.previewUrl && !e.authRequired && /^https?:\/\//i.test(e.previewUrl));
      const card = document.createElement('div');
      card.className = 'studio-pose-card' + (isActive ? ' is-active' : '');
      card.title = e.descZh || e.label;
      const mediaHtml = e.previewUrl
        ? (isDirectHttp
            ? `<img data-role="expr-img" src="${escHtml(e.previewUrl)}" loading="lazy" decoding="async" alt="${escHtml(e.label)}" />`
            : `<img data-role="expr-img" class="hidden" loading="lazy" decoding="async" alt="${escHtml(e.label)}" />`)
        : '<span class="text-3xl">😊</span>';

      card.innerHTML = `
        <div class="studio-pose-stage">
          <button type="button" data-act="del-expr" class="studio-pose-del" title="删除表情参考">×</button>
          <span class="studio-pose-badge">${escHtml(e.emotion || '表情')}</span>
          ${mediaHtml}
        </div>
        <div class="studio-pose-meta">
          <div class="studio-pose-title">${escHtml(e.label)}</div>
          <div class="studio-pose-sub">${escHtml(e.intensity || e.emotion || '')}</div>
        </div>
      `;

      if (e.previewUrl && !isDirectHttp) {
        const imgEl = card.querySelector('[data-role="expr-img"]');
        fetchImgBlobUrl(e.previewUrl).then(res => {
          if (res && imgEl) { imgEl.src = res; imgEl.classList.remove('hidden'); }
        });
      }

      card.querySelector('[data-act="del-expr"]')?.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        if (!window.confirm(`确定删除表情参考「${e.label}」吗？`)) return;
        const r = await apiFetch('/api/wardrobe/catalog/expressions/' + encodeURIComponent(e.id), { method: 'DELETE' });
        if (r.ok) {
          if (selectedExprId === e.id) selectedExprId = '';
          await loadCatalog();
          renderExpressionsPanel();
          setStatus(`已删除表情「${e.label}」`);
        }
      });

      card.addEventListener('click', () => {
        selectedExprId = selectedExprId === e.id ? '' : e.id;
        renderPoseAndExprSelects();
        renderExpressionsPanel();
        setStatus(selectedExprId ? `已选定表情「${e.emotion} · ${e.label}」` : '已切回：按心情自动表情');
      });

      gridEl.appendChild(card);
    }

    renderLoadMore('expr-load-more-wrap', visibleAll.length, visible.length, () => {
      exprPageLimit += PAGE_SIZE;
      renderExpressionsPanel();
    });
  }

  function updateRightPanelHeading() {
    const headingEl = $('right-panel-heading');
    if (!headingEl) return;
    if (panelTab === 'equip') {
      const slotMeta = activeSlot !== 'all' ? SLOT_BY_KEY[activeSlot] : null;
      headingEl.textContent = slotMeta
        ? `${slotMeta.emoji} ${slotMeta.label}`
        : `👗 我的衣柜 (${cachedItems.length})`;
    } else if (panelTab === 'sets') {
      headingEl.textContent = `🧩 已保存套装 (${cachedSets.length})`;
    } else if (panelTab === 'presets') {
      const cnt = catalogCache?.outfitPresets?.length || 0;
      headingEl.textContent = `✨ 精选服装灵感库 (${cnt})`;
    } else if (panelTab === 'poses') {
      headingEl.textContent = `🤸 试穿姿势画廊 (${getAllPoses().length})`;
    } else {
      const cnt = catalogCache?.expressions?.length || 0;
      headingEl.textContent = `😊 试穿表情画廊 (${cnt})`;
    }
  }

  function switchPanelTab(tab) {
    panelTab = tab;
    document.querySelectorAll('[data-panel-tab]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.panelTab === tab);
    });
    $('dock-pose-chip')?.classList.toggle('is-panel-active', tab === 'poses');
    $('dock-expr-chip')?.classList.toggle('is-panel-active', tab === 'expressions');
    const isClothing = tab === 'equip' || tab === 'sets' || tab === 'presets';
    $('fitting-clothing-filters')?.classList.toggle('hidden', !isClothing);
    $('wrap-only-wearing')?.classList.toggle('hidden', tab !== 'equip');
    $('btn-equip-toggle-select')?.classList.toggle('hidden', tab !== 'equip');
    $('right-slot-sidebar')?.classList.toggle('hidden', tab !== 'equip');
    $('equip-head-tools')?.classList.toggle('hidden', tab !== 'equip');
    $('presets-head-tools')?.classList.toggle('hidden', tab !== 'presets');
    $('poses-head-tools')?.classList.toggle('hidden', tab !== 'poses');
    $('exprs-head-tools')?.classList.toggle('hidden', tab !== 'expressions');

    $('panel-equip')?.classList.toggle('hidden', tab !== 'equip');
    $('panel-sets')?.classList.toggle('hidden', tab !== 'sets');
    $('panel-presets')?.classList.toggle('hidden', tab !== 'presets');
    $('panel-poses')?.classList.toggle('hidden', tab !== 'poses');
    $('panel-expressions')?.classList.toggle('hidden', tab !== 'expressions');

    const scroller = $('fitting-right-scroll');
    if (scroller) scroller.scrollTop = 0;
    renderRightPanel();
  }

  function renderRightPanel() {
    if ($('tab-equip-label')) $('tab-equip-label').textContent = `👗 衣柜 ${cachedItems.length}`;
    if ($('tab-sets-label')) $('tab-sets-label').textContent = `🧩 套装 ${cachedSets.length}`;
    if ($('tab-presets-label') && catalogCache?.outfitPresets) {
      $('tab-presets-label').textContent = `✨ 灵感 ${catalogCache.outfitPresets.length}`;
    }
    if ($('tab-poses-label') && catalogCache) {
      $('tab-poses-label').textContent = `${getAllPoses().length}款`;
    }
    if ($('tab-exprs-label') && catalogCache?.expressions) {
      $('tab-exprs-label').textContent = `${catalogCache.expressions.length}款`;
    }

    updateRightPanelHeading();
    if (panelTab === 'equip' || panelTab === 'sets' || panelTab === 'presets') {
      renderSeasonAndOccasionBars();
    }
    if (panelTab === 'equip') renderEquipPanel();
    else if (panelTab === 'sets') renderSetsPanel();
    else if (panelTab === 'presets') renderPresetsPanel();
    else if (panelTab === 'poses') renderPosesPanel();
    else renderExpressionsPanel();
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
    if (btn) { btn.disabled = true; btn.textContent = visCount > 5 ? '2-Pass 渲染中…' : '全身渲染中…'; }
    setStatus(
      visCount > 5
        ? `⚡ 检测到 ${visCount} 件带图单品，自动开启 2-Pass 分批渲染（约 60-120 秒）…`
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
      setStatus(`✓ ${label}已生成并同步到中央舞台！（${out.data?.pass_count === 2 ? '已完成 2-Pass' : '1-Pass'} · ${out.data?.ref_count || 0} 张参考锚点）`);
      await loadWardrobe();
    } catch (e) {
      setStatus('渲染失败：' + e.message, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '✨ 渲染当前全身搭配'; }
    }
  }

  async function loadWardrobe() {
    if (!companionId) return;
    const r = await apiFetch('/api/companions/' + companionId + '/wardrobe?limit=2000');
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

    $('btn-slot-all')?.addEventListener('click', () => {
      activeSlot = 'all';
      resetScrollAndPages();
      switchPanelTab('equip');
      renderPaperDollRails();
    });
    $('btn-toggle-all-slots')?.addEventListener('click', () => {
      showAllSlots = !showAllSlots;
      renderPaperDollRails();
    });

    document.querySelectorAll('[data-panel-tab]').forEach(btn => {
      btn.addEventListener('click', () => switchPanelTab(btn.dataset.panelTab || 'equip'));
    });

    $('fitting-search-input')?.addEventListener('input', (ev) => {
      searchQuery = String(ev.currentTarget.value || '').trim().toLowerCase();
      $('btn-fitting-search-clear')?.classList.toggle('hidden', !searchQuery);
      resetScrollAndPages();
      renderRightPanel();
    });
    $('btn-fitting-search-clear')?.addEventListener('click', () => {
      searchQuery = '';
      if ($('fitting-search-input')) $('fitting-search-input').value = '';
      $('btn-fitting-search-clear')?.classList.add('hidden');
      resetScrollAndPages();
      renderRightPanel();
    });

    $('chk-only-wearing')?.addEventListener('change', (ev) => {
      onlyWearing = ev.currentTarget.checked;
      resetScrollAndPages();
      renderEquipPanel();
    });

    $('fitting-engine-select')?.addEventListener('change', (ev) => {
      selectedImageProfileId = ev.currentTarget.value || 'default';
    });
    $('fitting-pose-select')?.addEventListener('change', (ev) => {
      selectedPoseId = ev.currentTarget.value || '';
      renderDockRecipeChips();
    });
    $('fitting-expr-select')?.addEventListener('change', (ev) => {
      selectedExprId = ev.currentTarget.value || '';
      renderDockRecipeChips();
    });

    // Recipe chips in dock -> jump straight to visual Pose / Expression tabs
    $('dock-pose-chip')?.addEventListener('click', (ev) => {
      if (ev.target.closest('#btn-clear-pose-chip')) return;
      switchPanelTab('poses');
    });
    $('btn-clear-pose-chip')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      selectedPoseId = '';
      renderPoseAndExprSelects();
      if (panelTab === 'poses') renderPosesPanel();
    });
    $('dock-expr-chip')?.addEventListener('click', (ev) => {
      if (ev.target.closest('#btn-clear-expr-chip')) return;
      switchPanelTab('expressions');
    });
    $('btn-clear-expr-chip')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      selectedExprId = '';
      renderPoseAndExprSelects();
      if (panelTab === 'expressions') renderExpressionsPanel();
    });

    // Pose & Expression visual gallery controls
    $('fitting-pose-tag-select')?.addEventListener('change', (ev) => {
      activePoseTag = ev.currentTarget.value || 'all';
      resetScrollAndPages();
      renderPosesPanel();
    });
    $('btn-fitting-pose-auto')?.addEventListener('click', () => {
      selectedPoseId = '';
      renderPoseAndExprSelects();
      renderPosesPanel();
      setStatus('已切回：随机自然姿势');
    });
    $('btn-fitting-expr-auto')?.addEventListener('click', () => {
      selectedExprId = '';
      renderPoseAndExprSelects();
      renderExpressionsPanel();
      setStatus('已切回：按心情自动表情');
    });

    $('input-fitting-upload-pose')?.addEventListener('change', (ev) => {
      const f = ev.currentTarget.files?.[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = async () => {
        setStatus('正在识别并上传姿势参考图…');
        try {
          const r = await apiFetch('/api/wardrobe/catalog/poses', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind: 'solo', image: String(reader.result || '') }),
          });
          const out = await r.json().catch(() => ({}));
          if (!r.ok || !out.ok) throw new Error(out.error || '上传失败');
          if (out.data?.pose?.id) selectedPoseId = out.data.pose.id;
          await loadCatalog();
          renderPosesPanel();
          setStatus(`✓ 已收藏姿势「${out.data?.pose?.label || '自定义姿势'}」`);
        } catch (e) {
          setStatus('上传姿势失败：' + e.message, true);
        } finally {
          ev.currentTarget.value = '';
        }
      };
      reader.readAsDataURL(f);
    });

    $('input-fitting-upload-expr')?.addEventListener('change', (ev) => {
      const f = ev.currentTarget.files?.[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = async () => {
        setStatus('正在上传表情参考图…');
        try {
          const r = await apiFetch('/api/wardrobe/catalog/expressions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ image: String(reader.result || '') }),
          });
          const out = await r.json().catch(() => ({}));
          if (!r.ok || !out.ok) throw new Error(out.error || '上传失败');
          if (out.data?.expression?.id) selectedExprId = out.data.expression.id;
          await loadCatalog();
          renderExpressionsPanel();
          setStatus(`✓ 已收藏表情「${out.data?.expression?.label || '自定义表情'}」`);
        } catch (e) {
          setStatus('上传表情失败：' + e.message, true);
        } finally {
          ev.currentTarget.value = '';
        }
      };
      reader.readAsDataURL(f);
    });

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

    // Item attribute edit modal
    $('item-edit-slot')?.addEventListener('change', (ev) => {
      const isInner = INNER_SLOTS.has(ev.currentTarget.value);
      $('item-edit-inner-wrap')?.classList.toggle('hidden', !isInner);
    });
    $('btn-confirm-edit-item')?.addEventListener('click', async () => {
      const id = Number($('item-edit-id').value);
      if (!id) return;
      const body = {
        slot: $('item-edit-slot').value,
        season_group: $('item-edit-season').value,
        occasion: $('item-edit-occasion').value,
      };
      if (INNER_SLOTS.has(body.slot)) {
        body.is_inner_visible = Boolean($('item-edit-inner-vis')?.checked);
      }
      $('item-edit-modal')?.classList.add('hidden');
      await patchItem(id, body, '✓ 已更新单品属性');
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
        renderRightPanel();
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
