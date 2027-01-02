/* 溪语 AI · 控制台主逻辑（从 dashboard.html 拆分） */
lucide.createIcons({ attrs: { 'stroke-width': 1.8, 'aria-hidden': 'true' } });

let user = JSON.parse(localStorage.getItem('xiyu_user') || 'null');
const token = localStorage.getItem('xiyu_token') || '';
// v1.10.28: companionId 升到 script 顶层全局，让 sleep/wake/reset handler 等
// 在 load() 外定义的函数能访问。原先在 load() 内 let，是 latent ReferenceError
// —— 之前 sleep-card 默认 hidden 没人点保存所以没暴露。
let companionId = null;
if (!token) { location.href = '/app/auth.html'; }
// 兼容老 setup wizard 漏存 xiyu_user 的场景：从 /api/auth/me 回填并等待就绪，避免抢先发出 ?user_id=0
let authReadyPromise = Promise.resolve(true);
if (token && !user) {
  user = { id: 0, username: '账号' };
  authReadyPromise = fetch('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } })
    .then(r => r.json())
    .then(d => {
      if (d.ok && d.data?.authenticated && d.data?.user) {
        const u = { id: d.data.user.id, username: d.data.user.display_name };
        localStorage.setItem('xiyu_user', JSON.stringify(u));
        user.id = u.id; user.username = u.username;
        const nameEl = document.getElementById('user-name');
        const greetEl = document.getElementById('greet-name');
        if (nameEl)  nameEl.textContent  = u.username;
        if (greetEl) greetEl.textContent = u.username;
        return true;
      } else {
        localStorage.removeItem('xiyu_token');
        location.href = '/app/auth.html';
        return false;
      }
    })
    .catch(() => true);
}

// 全局 fetch 包装：自动加 Authorization + 处理 401 → 跳登录
const _origFetch = window.fetch;
window.fetch = function(url, init = {}) {
  const isApi = typeof url === 'string' && url.startsWith('/api/');
  if (isApi) {
    init.headers = { ...(init.headers || {}), Authorization: `Bearer ${token}` };
  }
  return _origFetch(url, init).then(res => {
    if (isApi && res.status === 401) {
      localStorage.removeItem('xiyu_token');
      localStorage.removeItem('xiyu_user');
      location.href = '/app/auth.html';
    }
    return res;
  });
};

document.getElementById('user-name').textContent = user.username;
document.getElementById('greet-name').textContent = user.username;
const params = new URLSearchParams(location.search);
if (params.get('rebind') === 'true') {
  const toast = document.getElementById('toast');
  toast.textContent = '已切换到新微信';
  toast.classList.remove('hidden');
  history.replaceState(null, '', location.pathname);
}
document.getElementById('btn-logout').addEventListener('click', () => {
  localStorage.clear();
  location.href = '/app/auth.html';
});
// v1.5.1: SINGLE_USER 模式下隐藏"登出"按钮（登出后自动又会被登回，按钮无意义）
// v1.10.20: HOSTED_MODE 下隐藏"模型设置"入口 + provider 名 + "开源版"徽章（部署版不应暴露技术栈）
fetch('/api/setup/status').then(r => r.json()).then(d => {
  if (d?.data?.single_user) {
    const btn = document.getElementById('btn-logout');
    if (btn) btn.style.display = 'none';
  }
  if (d?.data?.hosted_mode) {
    const openBtn = document.getElementById('btn-open-model');
    if (openBtn) openBtn.remove();
    const drawer = document.getElementById('model-drawer');
    if (drawer) drawer.remove();
    const mask = document.getElementById('model-mask');
    if (mask) mask.remove();
    const modelTabBtn = document.querySelector('.dash-tab[data-dash-tab="models"]');
    if (modelTabBtn) modelTabBtn.remove();
    const modelTabPanel = document.getElementById('dash-tab-models');
    if (modelTabPanel) modelTabPanel.remove();
    const badge = document.getElementById('plan-badge');
    if (badge) badge.remove();
  }
}).catch(() => {});

// 主动消息：用户拖动滑块直接定每天目标条数（与 proactive.mjs ±20% 抖动一致）
function refreshProactiveQuota(target) {
  const quota = document.getElementById('proactive-quota');
  if (!quota) return;
  const t = Number.isFinite(target) ? target : 10;
  if (t === 0) { quota.textContent = '· 静默模式：不主动找你，只响应你的消息'; return; }
  const lo = Math.max(0, Math.floor(t * 0.8));
  const hi = Math.max(lo, Math.ceil(t * 1.2));
  quota.textContent = `· 每天约 ${lo}-${hi} 条 · 23:00 主动晚安`;
}
refreshProactiveQuota();

function getRecommendedChatMode(now = new Date()) {
  const hour = Number(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    hour12: false,
  }).format(now));

  if (hour >= 6 && hour < 9) return '早安问候';
  if (hour >= 9 && hour < 12) return '日常聊天';
  if (hour >= 12 && hour < 14) return '午间陪伴';
  if (hour >= 14 && hour < 18) return '日常聊天';
  if (hour >= 18 && hour < 21) return '晚间陪伴';
  if (hour >= 21 && hour < 23) return '睡前故事';
  return '深夜陪伴';
}

function clearCompanionCache() {
  for (const store of [localStorage, sessionStorage]) {
    store.removeItem('xiyu_companion_id');
    store.removeItem('xiyu_companion_summary');
    store.removeItem('xiyu_pending_companion');
    store.removeItem('xiyu_wechat_user_id');
  }
}

async function deleteCurrentCompanion() {
  const companionId = localStorage.getItem('xiyu_companion_id');
  const name = document.getElementById('c-name').textContent || '她';
  if (!companionId) {
    alert('缺少 companion_id，无法删除');
    return;
  }
  if (!confirm(`确定要删除${name}吗？删除后无法恢复，所有记忆也会清空。`)) return;

  const btn = document.getElementById('btn-delete-companion');
  btn.disabled = true;
  btn.textContent = '删除中...';
  try {
    const res = await fetch('/api/companions/' + encodeURIComponent(companionId) + '?user_id=' + encodeURIComponent(user.id), {
      method: 'DELETE',
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || !payload.ok) {
      throw new Error(payload.message || payload.error || '删除失败');
    }
    clearCompanionCache();
    location.href = '/app/create.html';
  } catch (e) {
    btn.disabled = false;
    btn.textContent = '删除她';
    alert(e.message || '删除失败');
  }
}

async function fetchWechatBinding() {
  try {
    const r = await fetch('/api/me/wechat?user_id=' + encodeURIComponent(user.id));
    const d = await r.json();
    if (r.ok && d.ok && d.data?.wechat_user_id) return d.data;
  } catch {}
  return null;
}

async function tryCreateCompanionFromDraft(binding) {
  const draft = JSON.parse(localStorage.getItem('xiyu_pending_companion') || 'null');
  if (!draft || !binding?.wechat_user_id) return null;
  try {
    const payload = { wechat_user_id: binding.wechat_user_id, ...draft };
    if (binding.bot_id) payload.bot_id = binding.bot_id;
    const cr = await fetch('/api/companions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const cd = await cr.json().catch(() => ({}));
    if (!cr.ok || !cd.ok || !cd.data?.id) {
      console.warn('兜底创建人设失败：', cd);
      return null;
    }
    localStorage.removeItem('xiyu_pending_companion');
    return cd.data.id;
  } catch (e) {
    console.warn('兜底创建人设异常：', e);
    return null;
  }
}

// v1.4.2: 全局能力探测，决定 TTS 按钮是否可见
let CAPS = { tts: false };
async function loadCapabilities() {
  try {
    const r = await fetch('/api/me/capabilities', { headers: { Authorization: 'Bearer ' + token } });
    const d = await r.json();
    if (d?.ok) CAPS = d.data || CAPS;
  } catch {}
}
function applyVoiceVisibility() {
  // TTS 没配 → 隐藏所有语音按钮，避免点了报错
  const ttsOk = !!CAPS.tts;
  const setHide = (el, hide) => { if (el) el.style.display = hide ? 'none' : ''; };
  setHide(document.getElementById('btn-thought-play'), !ttsOk);
  setHide(document.getElementById('btn-voice-preview'), !ttsOk);
  // 「网页语音体验」卡片整体在 TTS 未配时也隐藏（避免 toggle 没意义）
  const voiceCard = document.getElementById('btn-voice-preview')?.closest('.card');
  // 不隐藏整卡，但把 toggle 改成"未配置"提示
  const t = document.getElementById('t-voice');
  if (t && !ttsOk) { t.disabled = true; t.title = '请先去 setup 配置 TTS provider'; }
  const msg = document.getElementById('voice-preview-msg');
  if (msg && !ttsOk) msg.textContent = '未配置 TTS · 去 /app/setup.html 设置';
}

async function load() {
  // v1.10.28: companionId 已在 script 顶层声明，这里只赋值
  companionId = null;
  let c = null;

  const authReady = await authReadyPromise;
  if (!authReady || !localStorage.getItem('xiyu_token')) return;

  try {
    const meRes = await fetch('/api/me/companion');
    const mePayload = await meRes.json();
    if (!meRes.ok || !mePayload.ok) {
      throw new Error(mePayload.message || mePayload.error || 'companion 加载失败');
    }

    if (!mePayload.data) {
      // 有 binding 但缺 companion，且本地还有 draft，则兜底创建一次
      const wechatBinding = await fetchWechatBinding();
      if (wechatBinding) {
        const newId = await tryCreateCompanionFromDraft(wechatBinding);
        if (newId) {
          companionId = String(newId);
        }
      }
      if (!companionId) {
        clearCompanionCache();
      }
    } else {
      companionId = String(mePayload.data.companion_id);
      c = mePayload.data.companion;
      localStorage.setItem('xiyu_companion_id', companionId);
      localStorage.setItem('xiyu_companion_summary', JSON.stringify(c));
      if (mePayload.data.binding?.wechat_user_id) {
        localStorage.setItem('xiyu_wechat_user_id', mePayload.data.binding.wechat_user_id);
      }
    }
  } catch (e) {
    console.warn(e);
    companionId = localStorage.getItem('xiyu_companion_id');
  }

  document.getElementById('loading').classList.add('hidden');

  if (!companionId) {
    document.getElementById('no-companion').classList.remove('hidden');
    return;
  }

  if (!c) {
    const summaryRes = await fetch('/api/companions/' + companionId + '/summary');
    const summaryPayload = await summaryRes.json();
    if (!summaryRes.ok || !summaryPayload.ok) {
      localStorage.removeItem('xiyu_companion_id');
      localStorage.removeItem('xiyu_companion_summary');
      throw new Error(summaryPayload.error || 'companion 加载失败');
    }
    c = summaryPayload.data;
    localStorage.setItem('xiyu_companion_summary', JSON.stringify(c));
  }

  document.getElementById('has-companion').classList.remove('hidden');
  document.getElementById('c-name').textContent  = c.name || '溪语';
  document.getElementById('c-avatar').src = c.avatar_url || '/default-avatar.webp';
  document.getElementById('c-mood').textContent  = (c.mood || '平静');
  document.getElementById('c-meta').textContent  =
    `${c.age || 20} 岁 · ${c.role_title || c.persona || '邻家女孩'}`;
  const stageNames = ['陌生人','朋友','暧昧','恋人','深爱'];
  const curStage = c.relationship_stage || '陌生人';
  document.getElementById('c-stage').textContent = '💕 ' + curStage;

  const aff = c.affection ?? 0;
  document.getElementById('aff-val').textContent = aff;
  document.getElementById('aff-bar').style.width = aff + '%';
  // 5 段式
  const stageIdx = stageNames.indexOf(curStage);
  for (let i = 0; i < 5; i++) {
    const seg = document.getElementById('stage-seg-' + i);
    seg.classList.remove('on', 'cur');
    if (i < stageIdx) seg.classList.add('on');
    if (i === stageIdx) seg.classList.add('cur');
  }

  // c-scene 初始用 logo placeholder "—"，loadNowCard 会覆盖为当前活动
  // c-mode 已在 HTML 中渲染为"✨ 自适应"，无需改
  document.getElementById('c-mem').textContent   = (c.memory_count ?? 0) + ' 条';

  // greeting subtitle 个性化
  const sub = document.getElementById('greet-subtitle');
  if (sub) sub.textContent = `${c.name || '她'}今天的心情：${c.mood || '平静'} · 关系：${curStage}`;

  document.getElementById('btn-edit-companion').href =
    '/app/create.html?edit=true&id=' + encodeURIComponent(companionId);

  // 初始化 toggles
  const tProactive = document.getElementById('t-proactive');
  const tSticker = document.getElementById('t-sticker');
  const tMemory = document.getElementById('t-memory');
  const tVoice = document.getElementById('t-voice');
  const tSilent = document.getElementById('t-silent');
  const tFirstLove = document.getElementById('t-first-love');
  const silentOrb = document.getElementById('silent-orb');
  tProactive.checked = !!c.proactive_enabled;
  tSticker.checked = !!c.sticker_reply_enabled;
  tMemory.checked = c.memory_enabled !== false;   // 默认开
  tVoice.checked = !!c.voice_reply_enabled;        // v1.4.0 默认关
  if (tSilent) tSilent.checked = !!c.silent_mode;
  // v1.19.3 初恋默认开：undefined/null/1 都算开，与 buildSystemPrompt 一致
  if (tFirstLove) tFirstLove.checked = !(c.first_love === 0 || c.first_love === false);

  // v1.20 安全模式横幅 + 年龄声明解除（解除只走专用端点，不走通用 PATCH）
  (function initSafeMode(){
    const banner = document.getElementById('safe-mode-banner');
    const btn = document.getElementById('btn-age-attest');
    if (!banner || !btn) return;
    banner.style.display = (c.safe_mode === 1) ? '' : 'none';
    btn.addEventListener('click', async () => {
      const y = prompt('请输入你的出生年份（4 位数字）。\n虚假声明由声明者自行承担责任。');
      if (!y) return;
      const birthYear = parseInt(y, 10);
      if (!Number.isFinite(birthYear)) { alert('请输入有效年份'); return; }
      if (!confirm('我郑重声明：我已年满 18 周岁。')) return;
      try {
        const r = await fetch('/api/companions/' + companionId + '/age-attestation', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ birth_year: birthYear, confirm_adult: true }),
        });
        const d = await r.json();
        if (!r.ok || !d.ok) throw new Error(d.error || '声明失败');
        if (d.data.released) { showToast('安全模式已解除'); banner.style.display = 'none'; }
        else { alert('根据你填写的出生年份，安全模式将保持开启。'); }
      } catch (e) { alert(e.message); }
    });
  })();
  function paintSilentOrb(on) {
    if (silentOrb) silentOrb.style.display = on ? '' : 'none';
  }
  paintSilentOrb(!!c.silent_mode);

  async function patchCompanion(field, value) {
    try {
      const r = await fetch('/api/companions/' + companionId, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [field]: value ? 1 : 0 }),
      });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || '保存失败');
      showToast('已保存');
    } catch (e) {
      alert(e.message);
    }
  }

  tProactive.addEventListener('change', () => {
    // v1.13.x：用户想「关掉」时先给一个"调低频率"的下台阶，而不是一刀关掉整个功能
    if (!tProactive.checked) { showProactiveOffRamp(); return; }
    patchCompanion('proactive_enabled', true);
    syncSliderEnabled();
  });
  tSticker.addEventListener('change', () => patchCompanion('sticker_reply_enabled', tSticker.checked));
  tMemory.addEventListener('change', () => patchCompanion('memory_enabled', tMemory.checked));
  tVoice.addEventListener('change', () => patchCompanion('voice_reply_enabled', tVoice.checked));
  if (tFirstLove) {
    tFirstLove.addEventListener('change', async () => {
      await patchCompanion('first_love', tFirstLove.checked);
      showToast(tFirstLove.checked ? '已开启 · 你是她的初恋' : '已关闭 · 她谈过恋爱');
    });
  }
  if (tSilent) {
    tSilent.addEventListener('change', async () => {
      await patchCompanion('silent_mode', tSilent.checked);
      paintSilentOrb(tSilent.checked);
    });
  }
  if (silentOrb) {
    silentOrb.addEventListener('click', async () => {
      if (tSilent) tSilent.checked = false;
      await patchCompanion('silent_mode', false);
      paintSilentOrb(false);
      showToast && showToast('已退出沉默陪伴模式');
    });
  }

  // 语音试听：调 /tts-preview 拿 mp3 字节，浏览器 Audio 直接播
  const btnVoicePreview = document.getElementById('btn-voice-preview');
  const voicePreviewMsg = document.getElementById('voice-preview-msg');
  let voicePreviewAudio = null;
  btnVoicePreview.addEventListener('click', async () => {
    if (btnVoicePreview.disabled) return;
    btnVoicePreview.disabled = true;
    voicePreviewMsg.textContent = '合成中…';
    try {
      const r = await fetch(`/api/companions/${companionId}/tts-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '你好呀，我是' + (c.name || '溪语') + '，今天过得怎么样？' }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.error || ('HTTP ' + r.status));
      }
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      if (voicePreviewAudio) { voicePreviewAudio.pause(); URL.revokeObjectURL(voicePreviewAudio.src); }
      voicePreviewAudio = new Audio(url);
      voicePreviewAudio.onended = () => { voicePreviewMsg.textContent = '播放完毕'; };
      await voicePreviewAudio.play();
      voicePreviewMsg.textContent = '播放中…';
    } catch (e) {
      voicePreviewMsg.textContent = '失败：' + e.message;
    } finally {
      setTimeout(() => { btnVoicePreview.disabled = false; }, 800);
    }
  });

  // ─── 时光胶囊（v1.5）─────────────────────────────────────────────────
  const capsuleTitle = document.getElementById('capsule-title');
  const capsuleBody = document.getElementById('capsule-body');
  const capsuleUnlock = document.getElementById('capsule-unlock');
  const btnCapsuleCreate = document.getElementById('btn-capsule-create');
  const btnCapsuleRefresh = document.getElementById('btn-capsule-refresh');
  const capsuleMsg = document.getElementById('capsule-msg');
  const capsuleList = document.getElementById('capsule-list');
  function escapeHtmlSafe(s) {
    return String(s).replace(/[&<>"']/g, c => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }
  function formatCapsuleTime(sec) {
    if (!sec) return '';
    const d = new Date(sec * 1000);
    return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0')
      + ' ' + String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0');
  }
  function formatCountdown(unlockSec) {
    const nowSec = Math.floor(Date.now() / 1000);
    const diff = unlockSec - nowSec;
    if (diff <= 0) return '可解封';
    const days = Math.floor(diff / 86400);
    const hours = Math.floor((diff % 86400) / 3600);
    if (days >= 1) return `${days} 天 ${hours} 小时后`;
    const mins = Math.floor((diff % 3600) / 60);
    return `${hours} 小时 ${mins} 分钟后`;
  }
  async function refreshCapsules() {
    try {
      const tk = localStorage.getItem('jwt_token') || sessionStorage.getItem('jwt_token') || '';
      const r = await fetch(`/api/companions/${companionId}/time-capsules?status=all`, {
        headers: { Authorization: 'Bearer ' + tk },
      });
      const d = await r.json();
      if (!d.ok) { capsuleList.innerHTML = `<div class="text-mute">加载失败：${escapeHtmlSafe(d.error || d.message || '')}</div>`; return; }
      const items = d.data?.capsules || [];
      if (!items.length) { capsuleList.innerHTML = '<div class="text-mute">还没有胶囊。封一个吧 ↑</div>'; return; }
      capsuleList.innerHTML = items.map(cap => {
        const opened = !!cap.opened_at;
        const titleLine = cap.title ? `<div class="font-semibold mb-1">${escapeHtmlSafe(cap.title)}</div>` : '';
        const bodySnippet = cap.body.length > 80 ? escapeHtmlSafe(cap.body.slice(0, 80)) + '…' : escapeHtmlSafe(cap.body);
        if (opened) {
          const reactionHtml = cap.her_reaction
            ? `<div class="mt-2 p-2 rounded-lg bg-sakura-soft/60 text-ink/90 leading-relaxed">${escapeHtmlSafe(cap.her_reaction)}</div>`
            : `<div class="mt-2 text-mute italic">她还在写感想…</div>`;
          return `
            <div class="p-3 rounded-xl border border-line bg-white/60">
              ${titleLine}
              <div class="text-mute leading-relaxed whitespace-pre-wrap">${escapeHtmlSafe(cap.body)}</div>
              ${reactionHtml}
              <div class="mt-2 text-[11px] text-mute/70">封存：${formatCapsuleTime(cap.created_at)} · 解封：${formatCapsuleTime(cap.opened_at)}</div>
            </div>`;
        }
        const canOpenNow = cap.unlock_at <= Math.floor(Date.now() / 1000);
        return `
          <div class="p-3 rounded-xl border border-dashed border-line bg-white/40">
            ${titleLine}
            <div class="text-mute leading-relaxed">${bodySnippet}</div>
            <div class="mt-2 flex items-center justify-between gap-2 text-[11px]">
              <span class="text-sakura-deep font-semibold">${formatCountdown(cap.unlock_at)}（${formatCapsuleTime(cap.unlock_at)}）</span>
              <div class="flex gap-2">
                ${canOpenNow ? `<button data-cap-open="${cap.id}" class="text-sakura-deep hover:underline">让她现在打开</button>` : ''}
                <button data-cap-del="${cap.id}" class="text-mute hover:text-ink">删除</button>
              </div>
            </div>
          </div>`;
      }).join('');
      // bind delete
      capsuleList.querySelectorAll('[data-cap-del]').forEach(btn => {
        btn.addEventListener('click', async () => {
          if (!confirm('删除这个胶囊？（仅未开封的可删）')) return;
          const cid = btn.dataset.capDel;
          const r = await fetch(`/api/companions/${companionId}/time-capsules/${cid}`, {
            method: 'DELETE',
            headers: { Authorization: 'Bearer ' + (localStorage.getItem('jwt_token') || sessionStorage.getItem('jwt_token') || '') },
          });
          if (r.ok) refreshCapsules();
        });
      });
      // bind open-now
      capsuleList.querySelectorAll('[data-cap-open]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cid = btn.dataset.capOpen;
          btn.textContent = '生成中…'; btn.disabled = true;
          const r = await fetch(`/api/companions/${companionId}/time-capsules/${cid}/open-now`, {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + (localStorage.getItem('jwt_token') || sessionStorage.getItem('jwt_token') || '') },
          });
          if (r.ok) refreshCapsules(); else { btn.textContent = '让她现在打开'; btn.disabled = false; alert('解封失败'); }
        });
      });
    } catch (e) {
      capsuleList.innerHTML = `<div class="text-mute">加载失败：${escapeHtmlSafe(e.message)}</div>`;
    }
  }
  if (btnCapsuleRefresh) btnCapsuleRefresh.addEventListener('click', refreshCapsules);
  if (btnCapsuleCreate) {
    btnCapsuleCreate.addEventListener('click', async () => {
      const body = (capsuleBody?.value || '').trim();
      const title = (capsuleTitle?.value || '').trim() || null;
      const delta = Number(capsuleUnlock?.value);
      if (body.length < 5) { capsuleMsg.textContent = '内容太短（至少 5 字）'; return; }
      if (!Number.isFinite(delta) || delta < 60) { capsuleMsg.textContent = '解锁时间无效'; return; }
      btnCapsuleCreate.disabled = true;
      capsuleMsg.textContent = '封存中…';
      try {
        const unlockAt = Math.floor(Date.now() / 1000) + delta;
        const tk = localStorage.getItem('jwt_token') || sessionStorage.getItem('jwt_token') || '';
        const r = await fetch(`/api/companions/${companionId}/time-capsules`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tk },
          body: JSON.stringify({ body, title, unlock_at: unlockAt }),
        });
        const d = await r.json();
        if (!d.ok) { capsuleMsg.textContent = '失败：' + (d.error || d.message || ''); return; }
        capsuleMsg.textContent = '✓ 已封存';
        if (capsuleTitle) capsuleTitle.value = '';
        if (capsuleBody) capsuleBody.value = '';
        refreshCapsules();
      } catch (e) {
        capsuleMsg.textContent = '失败：' + e.message;
      } finally {
        setTimeout(() => { btnCapsuleCreate.disabled = false; }, 800);
      }
    });
  }
  // 初次加载
  if (capsuleList) refreshCapsules();

  // ─── 离线留言胶囊（v1.5）─────────────────────────────────────────────
  const btnLetter = document.getElementById('btn-letter-generate');
  const letterMsg = document.getElementById('letter-msg');
  const letterHintEl = document.getElementById('letter-hint');
  if (btnLetter) {
    btnLetter.addEventListener('click', async () => {
      if (btnLetter.disabled) return;
      btnLetter.disabled = true;
      letterMsg.textContent = '她在写…大约 5-10 秒';
      try {
        const hint = (letterHintEl?.value || '').trim();
        const tk = localStorage.getItem('jwt_token') || sessionStorage.getItem('jwt_token') || '';
        const r = await fetch(`/api/companions/${companionId}/offline-letter`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tk },
          body: JSON.stringify({ hint }),
        });
        if (!r.ok) {
          const j = await r.json().catch(() => ({}));
          throw new Error(j.error || ('HTTP ' + r.status));
        }
        const blob = await r.blob();
        // 文件名从响应头取，取不到就用默认
        const cd = r.headers.get('Content-Disposition') || '';
        const m = cd.match(/filename="([^"]+)"/);
        const filename = m ? m[1] : `xiyu-letter-${Date.now()}.txt`;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = filename;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        letterMsg.textContent = '✓ 已下载 ' + filename;
        if (letterHintEl) letterHintEl.value = '';
      } catch (e) {
        letterMsg.textContent = '失败：' + e.message;
      } finally {
        setTimeout(() => { btnLetter.disabled = false; }, 2000);
      }
    });
  }

  // 主动消息：用户拖动滑块直接调每天目标条数 (proactive_daily_target, 0-30)
  const slider = document.getElementById('proactive-target-slider');
  const valEl  = document.getElementById('proactive-target-val');
  const initTarget = (Number.isFinite(Number(c.proactive_daily_target)) ? Number(c.proactive_daily_target) : 4);
  function paintSliderFill(v) {
    slider.style.setProperty('--fill', ((v - slider.min) / (slider.max - slider.min) * 100) + '%');
  }
  function syncSliderEnabled() {
    slider.disabled = !tProactive.checked;
  }
  slider.value = String(initTarget);
  valEl.textContent = String(initTarget);
  paintSliderFill(initTarget);
  syncSliderEnabled();
  refreshProactiveQuota(initTarget);

  // 拖动时实时显示数字 + 染色；松开手才写后端（debounce 替代）
  let pendingSave = null;
  slider.addEventListener('input', () => {
    const v = Number(slider.value);
    valEl.textContent = String(v);
    paintSliderFill(v);
    refreshProactiveQuota(v);
  });
  slider.addEventListener('change', async () => {
    const v = Number(slider.value);
    if (pendingSave) clearTimeout(pendingSave);
    pendingSave = setTimeout(async () => {
      try {
        const r = await fetch('/api/companions/' + companionId, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ proactive_daily_target: v }),
        });
        const d = await r.json();
        if (!r.ok || !d.ok) throw new Error(d.error || '保存失败');
        showToast('已保存 · 每天 ' + v + ' 条');
      } catch (e) { alert(e.message); }
    }, 200);
  });

  // ── v1.13.x 主动消息「先调低再关」下台阶 ──
  const offModal   = document.getElementById('proactive-off-modal');
  const offLower   = document.getElementById('proactive-off-lower');
  const offDisable = document.getElementById('proactive-off-disable');
  const offCancel  = document.getElementById('proactive-off-cancel');
  const OFF_RAMP_TARGET = 2;   // "调低"落到每天 2 条
  function showProactiveOffRamp() {
    if (!offModal) {           // 兜底：没有弹窗就按原行为直接关
      patchCompanion('proactive_enabled', false);
      syncSliderEnabled();
      return;
    }
    offModal.classList.remove('hidden');
  }
  function hideProactiveOffRamp() { if (offModal) offModal.classList.add('hidden'); }
  // 取消 / 点遮罩 → 维持开启，什么都不改
  function cancelProactiveOffRamp() {
    tProactive.checked = true;
    syncSliderEnabled();
    hideProactiveOffRamp();
  }
  async function applyProactiveTarget(v) {
    slider.value = String(v);
    valEl.textContent = String(v);
    paintSliderFill(v);
    refreshProactiveQuota(v);
    const r = await fetch('/api/companions/' + companionId, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proactive_daily_target: v }),
    });
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || '保存失败');
  }
  if (offCancel)  offCancel.addEventListener('click', cancelProactiveOffRamp);
  if (offModal)   offModal.addEventListener('click', (e) => { if (e.target === offModal) cancelProactiveOffRamp(); });
  if (offLower)   offLower.addEventListener('click', async () => {
    hideProactiveOffRamp();
    tProactive.checked = true;          // 保持开启
    syncSliderEnabled();
    try { await applyProactiveTarget(OFF_RAMP_TARGET); showToast('已调低 · 每天 ' + OFF_RAMP_TARGET + ' 条'); }
    catch (e) { alert(e.message); }
  });
  if (offDisable) offDisable.addEventListener('click', () => {
    hideProactiveOffRamp();
    tProactive.checked = false;
    patchCompanion('proactive_enabled', false);
    syncSliderEnabled();
  });

  // 头像点击 → 弹换头像
  const cAvatarEl = document.getElementById('c-avatar');
  cAvatarEl.style.cursor = 'pointer';
  cAvatarEl.title = '点击更换头像';
  cAvatarEl.addEventListener('click', () => openAvatarModal(companionId));

  // 加载"我们的故事"时间轴
  loadTimeline(companionId, c);

  // M3 共建留痕卡片
  (function initShaping(){
    const card = document.getElementById('shaping-card');
    const body = document.getElementById('shaping-body');
    if (!card || !body) return;
    const LABEL = { nickname:'她这样叫你', style:'说话风格', pact:'你们的约定', taboo:'雷区', fact:'她记得你', lexicon:'专属梗' };
    const esc = s => String(s).replace(/[<>&]/g, c => ({ '<':'&lt;', '>':'&gt;', '&':'&amp;' }[c]));
    fetch('/api/companions/' + companionId + '/shaping').then(r => r.json()).then(d => {
      const sh = ((d && d.data) || d || {}).shaping || {};
      let html = '', total = 0;
      for (const k of ['nickname','style','pact','taboo','fact','lexicon']) {
        const items = sh[k] || [];
        if (!items.length) continue;
        total += items.length;
        html += '<div class="flex gap-2 text-[12px] leading-relaxed"><span class="text-mute font-medium shrink-0 w-[68px]">' + LABEL[k] + '</span><span class="font-bold text-sakura-deep flex-1">' + items.map(i => esc(i.content)).join('、') + '</span></div>';
      }
      if (!total) html = '<p class="text-[12px] text-mute leading-relaxed">还没有痕迹——在聊天里教教她吧:「以后叫我…」「说话皮一点」「我不吃香菜」「答应我…」，她会记住并照做。</p>';
      body.innerHTML = html;
      card.style.display = '';
    }).catch(() => {});
  })();

  // v1.14: 依恋风格选择器
  (function initAttach(){
    const DESC = {
      secure:   '安全型：受了委屈会直说"我有点难过"，不憋着也不闹。别扭来得慢、好得快，哄一句真心的就过去了。',
      anxious:  '焦虑型：心思重、在乎得快，一点冷落就胡思乱想。但她软得也快，你一句正经道歉就忍不住原谅你。',
      avoidant: '回避型：受伤不说，先把自己收起来装不在意。冷得久、解冻慢，和好后还会别扭一阵子才真正回暖。',
    };
    const opts = document.querySelectorAll('.attach-opt');
    const descEl = document.getElementById('attach-desc');
    if (!opts.length) return;
    let cur = (c.attachment_style || 'secure');
    function paint(v){
      opts.forEach(b => {
        const on = b.dataset.val === v;
        b.classList.toggle('bg-sakura', on);
        b.classList.toggle('text-white', on);
        b.classList.toggle('border-sakura', on);
        b.classList.toggle('text-mute', !on);
        b.classList.toggle('border-sakura-soft', !on);
      });
      if (descEl) descEl.textContent = DESC[v] || '';
    }
    paint(cur);
    opts.forEach(b => b.addEventListener('click', async () => {
      const v = b.dataset.val;
      if (v === cur) return;
      const prev = cur; cur = v; paint(v);
      try {
        const r = await fetch('/api/companions/' + companionId, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ attachment_style: v }),
        });
        const d = await r.json();
        if (!r.ok || !d.ok) throw new Error(d.error || '保存失败');
        showToast('已切换 · ' + b.textContent.trim());
      } catch (e) { cur = prev; paint(prev); alert(e.message); }
    }));
  })();

  // 加载"她现在"实时状态
  loadNowCard(companionId);

  // 加载情绪趋势 + AI 用量
  loadTrendSection(companionId);

  // v1.4.1: 加载今天她想你 + 想念度小条
  // v1.4.2: 先探测 TTS 能力，再加载（loadDailyThought 内部会按 CAPS 决定是否显示 🔊）
  await loadCapabilities();
  applyVoiceVisibility();
  loadDailyThought(companionId);

  // 加载 P2 成就 & 备份区
  loadP2Section(companionId);

  // v1.9.8: AI 用量卡片

  // reveal in
  document.querySelectorAll('.reveal').forEach((el, i) => {
    setTimeout(() => el.classList.add('in'), 80 * i);
  });
}

// ─── 她现在（实时状态 · 同一屏以 /today 为约会态单一事实源）──────────────────
let _nowCardReqSeq = 0;
let _thoughtReqSeq = 0;
let _thoughtTtsSeq = 0;
let _latestTodayDateSession = null;
let _cachedDailyThoughtPayload = null;
let _dateStatePendingRefresh = false;

function stopThoughtAudio() {
  _thoughtTtsSeq++;
  if (_thoughtAudio) {
    try { _thoughtAudio.pause(); } catch {}
    _thoughtAudio = null;
  }
  const btnPlay = document.getElementById('btn-thought-play');
  if (btnPlay) btnPlay.style.opacity = '';
}

function renderThoughtAndMissing(pendingMode = '') {
  const meterRow = document.getElementById('missing-meter-row');
  const meterBar = document.getElementById('missing-bar');
  const meterLabel = document.getElementById('missing-label');
  const card = document.getElementById('daily-thought-card');
  const titleEl = document.getElementById('daily-thought-title');
  const contentEl = document.getElementById('daily-thought-content');
  const emptyEl = document.getElementById('daily-thought-empty');
  const btnPlay = document.getElementById('btn-thought-play');
  if (!card || !contentEl || !emptyEl || !btnPlay) return;

  if (_dateStatePendingRefresh) {
    stopThoughtAudio();
    const isError = pendingMode === 'error';
    if (meterRow && meterBar && meterLabel) {
      meterRow.style.display = '';
      meterBar.style.width = '0%';
      meterLabel.textContent = isError ? '待刷新' : '同步中…';
    }
    card.style.display = '';
    if (titleEl) titleEl.textContent = isError ? '状态待刷新' : '状态同步中';
    contentEl.style.display = '';
    emptyEl.style.display = 'none';
    contentEl.textContent = isError
      ? '约会已结束或状态过期，状态同步失败，请点击约会面板「刷新」重试。'
      : '约会已结束，正在同步最新状态…';
    btnPlay.style.display = 'none';
    btnPlay.onclick = null;
    return;
  }

  if (_latestTodayDateSession) {
    stopThoughtAudio();
    if (meterRow && meterBar && meterLabel) {
      meterRow.style.display = '';
      meterBar.style.width = '100%';
      meterLabel.textContent = _latestTodayDateSession.missing_label || '正在身边 💕';
    }
    card.style.display = '';
    if (titleEl) titleEl.textContent = _latestTodayDateSession.thought_title || '正在约会中';
    contentEl.style.display = '';
    emptyEl.style.display = 'none';
    contentEl.textContent = _latestTodayDateSession.thought_content || '正在和你约会中，有什么想聊的直接喊我呀。';
    btnPlay.style.display = 'none';
    btnPlay.onclick = null;
    return;
  }

  if (titleEl) titleEl.textContent = '今天她想对你说';
  if (!_cachedDailyThoughtPayload) {
    if (meterRow) meterRow.style.display = 'none';
    card.style.display = 'none';
    btnPlay.style.display = 'none';
    btnPlay.onclick = null;
    return;
  }

  const { thought, missing } = _cachedDailyThoughtPayload;
  if (meterRow && meterBar && meterLabel) {
    if (missing && typeof missing.level === 'number') {
      meterRow.style.display = '';
      const pct = Math.round((missing.level / 4) * 100);
      meterBar.style.width = pct + '%';
      meterLabel.textContent = missing.label || '—';
    } else {
      meterRow.style.display = 'none';
    }
  }

  card.style.display = '';
  if (thought && thought.content) {
    contentEl.style.display = '';
    emptyEl.style.display = 'none';
    contentEl.textContent = thought.content;
    btnPlay.style.display = CAPS.tts ? '' : 'none';
    btnPlay.onclick = CAPS.tts ? () => playThoughtAsVoice(thought.content, btnPlay) : null;
    if (CAPS.tts && window.lucide && btnPlay.querySelector('i[data-lucide]')) {
      lucide.createIcons({ attrs: { 'stroke-width': 1.8, 'aria-hidden': 'true' } });
    }
  } else {
    contentEl.style.display = 'none';
    emptyEl.style.display = '';
    btnPlay.style.display = 'none';
    btnPlay.onclick = null;
  }
}

function applyPendingRefreshNowCard(mode = 'syncing') {
  const sceneEl = document.getElementById('c-scene');
  const card = document.getElementById('now-card');
  const badgeEl = document.getElementById('now-date-badge');
  const outfitEl = document.getElementById('now-outfit');
  const moodEl = document.getElementById('now-mood');
  const prevBlock = document.getElementById('now-prev-block');
  const actEl = document.getElementById('now-activity');
  const isError = mode === 'error';

  _latestTodayDateSession = null;
  _dateStatePendingRefresh = true;
  if (badgeEl) badgeEl.classList.add('hidden');
  if (outfitEl) {
    outfitEl.textContent = '';
    outfitEl.classList.add('hidden');
  }
  if (moodEl) {
    moodEl.textContent = '';
    moodEl.classList.add('hidden');
  }
  prevBlock?.classList.add('hidden');
  if (sceneEl) {
    sceneEl.textContent = isError ? '状态待刷新' : '约会已结束，同步中…';
    sceneEl.title = isError ? '状态同步失败，请点击刷新重试' : '';
  }
  if (actEl) {
    actEl.textContent = isError ? '状态同步失败，请点击约会面板「刷新」重试' : '约会已结束，正在同步当前状态…';
  }
  card?.classList.remove('hidden');
  renderThoughtAndMissing(isError ? 'error' : 'syncing');
}

window.__invalidateActiveDateLiveState = () => {
  applyPendingRefreshNowCard('syncing');
};

async function loadNowCard(companionId) {
  const reqSeq = ++_nowCardReqSeq;
  const sceneEl = document.getElementById('c-scene');
  const card = document.getElementById('now-card');
  const badgeEl = document.getElementById('now-date-badge');
  const outfitEl = document.getElementById('now-outfit');
  const moodEl = document.getElementById('now-mood');
  const prevBlock = document.getElementById('now-prev-block');
  const prevEl = document.getElementById('now-prev');
  try {
    const r = await fetch('/api/companions/' + companionId + '/today', {
      headers: token ? { Authorization: 'Bearer ' + token } : {},
    });
    const d = await r.json();
    if (reqSeq !== _nowCardReqSeq) return;
    if (!r.ok || !d.ok) {
      if (_dateStatePendingRefresh || _latestTodayDateSession) {
        applyPendingRefreshNowCard('error');
      } else if (sceneEl) {
        sceneEl.textContent = '今天日程加载中…';
      }
      return;
    }
    const x = d.data || {};
    const activeDate = x.active_date_session || null;
    _dateStatePendingRefresh = false;
    _latestTodayDateSession = activeDate;
    renderThoughtAndMissing();

    if (activeDate) {
      document.getElementById('now-time').textContent = activeDate.started_hhmm || x.now || '';
      const actText = x.current_activity?.activity || activeDate.scene || activeDate.title || '约会中';
      document.getElementById('now-activity').textContent = actText;
      if (sceneEl) {
        sceneEl.textContent = '💕 ' + (activeDate.short_label || activeDate.title || '约会中');
        sceneEl.title = activeDate.scene || activeDate.title || '';
      }
      if (badgeEl) badgeEl.classList.remove('hidden');
      if (outfitEl) {
        if (x.outfit_summary) {
          outfitEl.textContent = x.outfit_summary;
          outfitEl.classList.remove('hidden');
        } else {
          outfitEl.textContent = '';
          outfitEl.classList.add('hidden');
        }
      }
      if (moodEl) {
        moodEl.textContent = '';
        moodEl.classList.add('hidden');
      }
      if (x.previous_activity && prevEl) {
        prevEl.textContent = `${x.previous_activity.time} · ${x.previous_activity.activity}`;
        prevBlock?.classList.remove('hidden');
      } else {
        prevBlock?.classList.add('hidden');
      }
      card?.classList.remove('hidden');
      return;
    }

    if (badgeEl) badgeEl.classList.add('hidden');
    if (outfitEl) {
      outfitEl.textContent = '';
      outfitEl.classList.add('hidden');
    }

    if (!x.has_schedule && !x.current_activity) {
      if (card) card.classList.add('hidden');
      if (sceneEl) {
        sceneEl.textContent = '她还在想今天要做点什么…过会儿再看';
        sceneEl.title = '';
      }
      return;
    }

    document.getElementById('now-time').textContent = x.now || '';
    const actText = x.current_activity ? x.current_activity.activity : '正在等今天的日程开始...';
    document.getElementById('now-activity').textContent = actText;
    // 同步 profile 顶部的"她在做"
    if (sceneEl) {
      const topSceneText = x.current_activity ? x.current_activity.activity : '今天还没开始活动';
      sceneEl.textContent = topSceneText;
      sceneEl.title = topSceneText;
    }
    const moodText = x.segment_mood || x.mood_arc || '';
    if (moodEl) {
      moodEl.textContent = moodText;
      if (moodText) moodEl.classList.remove('hidden');
      else moodEl.classList.add('hidden');
    }
    if (x.previous_activity && prevEl) {
      prevEl.textContent = `${x.previous_activity.time} · ${x.previous_activity.activity}`;
      prevBlock?.classList.remove('hidden');
    } else {
      prevBlock?.classList.add('hidden');
    }
    card?.classList.remove('hidden');
  } catch (e) {
    if (reqSeq !== _nowCardReqSeq) return;
    console.warn('today:', e.message);
    if (_dateStatePendingRefresh || _latestTodayDateSession) {
      applyPendingRefreshNowCard('error');
    } else if (sceneEl) {
      sceneEl.textContent = '今天日程加载失败';
    }
  }
}

// ─── 头像更换 ─────────────────────────────────────────────────
let _pendingAvatarBase64 = null;
function openAvatarModal(companionId) {
  _pendingAvatarBase64 = null;
  document.getElementById('avatar-preview').src = document.getElementById('c-avatar').src;
  document.getElementById('btn-upload-avatar').classList.add('hidden');
  document.getElementById('avatar-msg').classList.add('hidden');
  document.getElementById('avatar-modal').classList.remove('hidden');
  document.getElementById('avatar-modal').dataset.companionId = companionId;
  lucide.createIcons({ attrs: { 'stroke-width': 1.8, 'aria-hidden': 'true' } });
}
document.getElementById('avatar-close').addEventListener('click', () => {
  document.getElementById('avatar-modal').classList.add('hidden');
});
document.getElementById('avatar-modal').addEventListener('click', (e) => {
  if (e.target.id === 'avatar-modal') document.getElementById('avatar-modal').classList.add('hidden');
});
document.getElementById('btn-pick-file').addEventListener('click', () => {
  document.getElementById('avatar-file').click();
});

// 从精选池为我匹配 4 张
document.getElementById('btn-ai-suggest').addEventListener('click', async () => {
  const btn = document.getElementById('btn-ai-suggest');
  const cid = document.getElementById('avatar-modal').dataset.companionId;
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<i data-lucide="loader-2" class="inline w-4 h-4 align-[-3px]" style="animation:spin .8s linear infinite"></i> 正在匹配...';
  lucide.createIcons({ attrs: { 'stroke-width': 1.8, 'aria-hidden': 'true' } });
  document.getElementById('ai-candidates').classList.add('hidden');
  try {
    const r = await fetch('/api/companions/' + cid + '/avatar/suggest');
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || '匹配失败');
    const grid = document.getElementById('ai-grid');
    grid.innerHTML = d.data.matches.map(m => `
      <button class="ai-cand relative aspect-square rounded-2xl overflow-hidden border-2 border-line hover:border-sakura-deep transition-all" data-file="${m.file_name}">
        <img src="${m.url}" class="w-full h-full object-cover" loading="lazy" />
        <div class="absolute inset-0 bg-black/0 hover:bg-black/30 transition-all flex items-center justify-center opacity-0 hover:opacity-100">
          <span class="text-white text-[13px] font-semibold bg-sakura-deep px-3 py-1 rounded-full">选这张</span>
        </div>
        <span class="absolute bottom-1.5 left-1.5 px-2 py-0.5 bg-white/90 rounded-full text-[10px] font-semibold text-sakura-deep">${m.vibe}</span>
      </button>
    `).join('');
    document.getElementById('ai-candidates').classList.remove('hidden');
    grid.querySelectorAll('.ai-cand').forEach(b => {
      b.addEventListener('click', () => selectPresetAvatar(cid, b.dataset.file));
    });
    showAvatarMsg(`从 ${d.data.pool_size} 张精选池里挑了 4 张最贴合她`, 'ok');
  } catch (e) {
    showAvatarMsg(e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
    lucide.createIcons({ attrs: { 'stroke-width': 1.8, 'aria-hidden': 'true' } });
  }
});

async function selectPresetAvatar(cid, fileName) {
  showAvatarMsg('正在保存...', 'ok');
  try {
    const r = await fetch('/api/companions/' + cid + '/avatar/select-preset', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_name: fileName }),
    });
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || '保存失败');
    document.getElementById('c-avatar').src = d.data.avatar_url + '?t=' + Date.now();
    showAvatarMsg('头像已更新 ✓', 'ok');
    setTimeout(() => document.getElementById('avatar-modal').classList.add('hidden'), 800);
  } catch (e) {
    showAvatarMsg(e.message, 'error');
  }
}
document.getElementById('avatar-file').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) {
    showAvatarMsg('文件过大（>5MB）', 'error');
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    _pendingAvatarBase64 = reader.result;
    document.getElementById('avatar-preview').src = reader.result;
    document.getElementById('btn-upload-avatar').classList.remove('hidden');
    showAvatarMsg('点确认上传以保存', 'ok');
  };
  reader.readAsDataURL(file);
});
document.getElementById('btn-upload-avatar').addEventListener('click', async () => {
  if (!_pendingAvatarBase64) return;
  const btn = document.getElementById('btn-upload-avatar');
  const cid = document.getElementById('avatar-modal').dataset.companionId;
  btn.disabled = true; btn.textContent = '上传中...';
  try {
    const r = await fetch('/api/companions/' + cid + '/avatar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image_base64: _pendingAvatarBase64 }),
    });
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || '上传失败');
    document.getElementById('c-avatar').src = d.data.avatar_url + '?t=' + Date.now();
    showAvatarMsg('头像已更新 ✓', 'ok');
    setTimeout(() => document.getElementById('avatar-modal').classList.add('hidden'), 800);
  } catch (e) {
    showAvatarMsg(e.message, 'error');
  } finally {
    btn.disabled = false; btn.textContent = '确认上传';
  }
});
function showAvatarMsg(text, kind) {
  const el = document.getElementById('avatar-msg');
  el.textContent = text;
  el.className = 'mt-3 text-[12px] font-medium text-center px-3 py-2 rounded-xl ' +
    (kind === 'error' ? 'bg-red-50 text-red-500' : 'bg-emerald-50 text-emerald-600');
}
// 复制提示词
document.querySelectorAll('[data-copy]').forEach(btn => {
  btn.addEventListener('click', async () => {
    const t = document.getElementById(btn.dataset.copy).textContent;
    try {
      await navigator.clipboard.writeText(t);
      const orig = btn.textContent;
      btn.textContent = '已复制 ✓';
      setTimeout(() => btn.textContent = orig, 1200);
    } catch {
      alert('复制失败，请手动选中文本');
    }
  });
});

// ─── 我们的故事 ─────────────────────────────────────────────────
let _storyData = null;
async function loadTimeline(companionId, summary) {
  try {
    const r = await fetch('/api/companions/' + companionId + '/timeline');
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || '加载失败');
    _storyData = { ...d.data, summary };
    renderTimeline(_storyData);
    document.getElementById('story-section').classList.remove('hidden');
  } catch (e) {
    console.warn('timeline:', e.message);
  }
}

function renderTimeline(data) {
  const { companion, events } = data;
  document.getElementById('story-subtitle').innerHTML =
    `你和 <span class="font-semibold text-ink">${escapeHtml(companion.name)}</span> 已经认识 <span class="font-bold text-sakura-deep">${companion.days_together}</span> 天 · ${escapeHtml(companion.relationship_stage)} · 好感度 ${companion.affection_level}/100`;

  // 同步顶部"已认识 X 天"
  const dEl = document.getElementById('c-days');
  if (dEl) dEl.textContent = `· 认识 ${companion.days_together} 天`;

  const container = document.getElementById('story-timeline');
  if (!events || events.length === 0) {
    container.innerHTML = `
      <div class="text-center py-12">
        <div class="inline-block text-[40px] mb-3 opacity-50">✿</div>
        <p class="text-mute text-[14px] font-medium">故事刚刚开始</p>
        <p class="text-mute text-[12px] mt-1">多和她聊聊，这里会慢慢丰富起来</p>
      </div>
    `;
    return;
  }
  const rows = events.map(e => {
    const at = formatDateShort(e.at);
    const dotClass = e.kind === 'stage' ? 'tl-dot stage' : 'tl-dot';
    return `
      <div class="tl-item">
        <div class="${dotClass}">${e.icon || '·'}</div>
        <div class="flex items-baseline gap-2 flex-wrap">
          <span class="text-[14px] font-semibold">${escapeHtml(e.title)}</span>
          <span class="text-[11px] text-mute font-medium">${at}</span>
        </div>
        <div class="text-[13px] text-mute mt-1 leading-relaxed">${escapeHtml(e.detail || '')}</div>
      </div>
    `;
  }).join('');
  container.innerHTML = rows;
}

// ─── v1.4.1: 今天她想你 + 想念度小条 ──────────────────────────────────────
async function loadDailyThought(companionId) {
  const reqSeq = ++_thoughtReqSeq;
  try {
    const r = await fetch('/api/companions/' + companionId + '/daily-thought', {
      headers: { Authorization: 'Bearer ' + token },
    });
    if (!r.ok || reqSeq !== _thoughtReqSeq) return;
    const d = await r.json();
    if (!d?.ok || reqSeq !== _thoughtReqSeq) return;
    _cachedDailyThoughtPayload = d.data || null;
    renderThoughtAndMissing();
  } catch (e) {
    // 静默：dashboard 加载失败不打扰用户
  }
}
let _thoughtAudio = null;
async function playThoughtAsVoice(text, btnEl) {
  if (!text || _latestTodayDateSession) return;
  const ttsSeq = ++_thoughtTtsSeq;
  try {
    if (_thoughtAudio) { _thoughtAudio.pause(); _thoughtAudio = null; }
    if (btnEl) btnEl.style.opacity = '0.4';
    const r = await fetch('/api/companions/' + companionId + '/tts-preview', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text.slice(0, 100) }),
    });
    if (ttsSeq !== _thoughtTtsSeq || _latestTodayDateSession) {
      if (btnEl) btnEl.style.opacity = '';
      return;
    }
    if (!r.ok) {
      if (btnEl) btnEl.style.opacity = '';
      showToast('朗读失败');
      return;
    }
    const blob = await r.blob();
    if (ttsSeq !== _thoughtTtsSeq || _latestTodayDateSession) {
      if (btnEl) btnEl.style.opacity = '';
      return;
    }
    _thoughtAudio = new Audio(URL.createObjectURL(blob));
    _thoughtAudio.onended = _thoughtAudio.onerror = () => { if (btnEl) btnEl.style.opacity = ''; };
    await _thoughtAudio.play();
  } catch (e) {
    if (btnEl) btnEl.style.opacity = '';
  }
}

window.__refreshCompanionLiveStatus = () => {
  if (!companionId) return;
  loadNowCard(companionId);
  loadDailyThought(companionId);
};

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && companionId) {
    window.__refreshCompanionLiveStatus?.();
    window.__refreshDateMode?.();
  }
});

// ─── 情绪趋势 ─────────────────────────────────────────────────────────────
async function loadTrendSection(companionId) {
  try {
    const token = (window.XiyuUI ? window.XiyuUI.getToken() : '') || localStorage.getItem('xiyu_token') || localStorage.getItem('jwt_token') || sessionStorage.getItem('jwt_token') || '';
    const emotionResp = await fetch(`/api/companions/${companionId}/emotion-trend?days=7`, { headers: { Authorization: `Bearer ${token}` } });
    const emotionData = emotionResp.ok ? (await emotionResp.json()).data : null;

    document.getElementById('trend-section').classList.remove('hidden');
    document.getElementById('link-debug-prompt').href = `/app/debug-prompt.html?id=${companionId}`;
    const inspectorLink = document.getElementById('link-state-inspector');
    if (inspectorLink) inspectorLink.href = `/app/state-inspector.html?id=${companionId}`;

    // Emotion chart
    if (emotionData && emotionData.points && emotionData.points.length > 0) {
      document.getElementById('emotion-empty').classList.add('hidden');
      renderEmotionChart(emotionData.points);
      const lastPoint = emotionData.points[emotionData.points.length - 1];
      document.getElementById('current-mood-pill').textContent = lastPoint.mood || '平静';
    } else {
      document.getElementById('emotion-canvas').style.display = 'none';
      document.getElementById('emotion-empty').classList.remove('hidden');
    }
  } catch (e) {
    console.warn('[TrendSection]', e.message);
  }
}

function renderEmotionChart(points) {
  window.__lastEmotionPoints = points;
  const canvas = document.getElementById('emotion-canvas');
  if (!canvas) return;
  const W = canvas.offsetWidth || 400;
  canvas.width = W;
  const H = 140;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, W, H);

  const DIMS = [
    { key: 'affection',  label: '好感',  color: '#FFB6D9' },
    { key: 'trust',      label: '信任',  color: '#74B9FF' },
    { key: 'security',   label: '安全感', color: '#55EFC4' },
    { key: 'energy',     label: '精力',  color: '#FDCB6E' },
  ];

  const pad = { l: 8, r: 8, t: 12, b: 8 };
  const chartW = W - pad.l - pad.r;
  const chartH = H - pad.t - pad.b;
  const n = points.length;
  if (n < 2) return;

  DIMS.forEach(({ key, color }) => {
    ctx.beginPath();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    points.forEach((p, i) => {
      const x = pad.l + (i / (n - 1)) * chartW;
      const val = Math.min(100, Math.max(0, p[key] ?? 50));
      const y = pad.t + chartH - (val / 100) * chartH;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();
  });

  // Render legend
  const legend = document.getElementById('emotion-legend');
  legend.innerHTML = DIMS.map(d =>
    `<span class="flex items-center gap-1 text-[11px] text-mute">
       <span style="width:12px;height:3px;background:${d.color};display:inline-block;border-radius:99px"></span>
       ${d.label}
     </span>`
  ).join('');
}


function formatDateShort(s) {
  if (!s) return '';
  const d = new Date(String(s).replace(' ', 'T') + (String(s).includes('Z') ? '' : 'Z'));
  const now = new Date();
  const diffDays = Math.floor((now - d) / 86400000);
  if (diffDays === 0) return '今天 ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  if (diffDays === 1) return '昨天';
  if (diffDays < 7) return diffDays + ' 天前';
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// ─── CP 卡片生成 ─────────────────────────────────────────────────
document.getElementById('btn-make-card').addEventListener('click', () => {
  if (!_storyData) return;
  drawCpCard(_storyData);
  document.getElementById('card-modal').classList.remove('hidden');
});
document.getElementById('card-close').addEventListener('click', () => {
  document.getElementById('card-modal').classList.add('hidden');
});
document.getElementById('card-modal').addEventListener('click', (e) => {
  if (e.target.id === 'card-modal') document.getElementById('card-modal').classList.add('hidden');
});
document.getElementById('btn-download-card').addEventListener('click', () => {
  const canvas = document.getElementById('cp-canvas');
  const a = document.createElement('a');
  a.download = `xiyu-cp-${Date.now()}.png`;
  a.href = canvas.toDataURL('image/png');
  a.click();
});
document.getElementById('btn-share-card').addEventListener('click', async () => {
  const canvas = document.getElementById('cp-canvas');
  canvas.toBlob(async blob => {
    if (!blob) return;
    const file = new File([blob], 'xiyu-cp.png', { type: 'image/png' });
    if (navigator.share && navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: '溪语 AI · 我们的关系' });
      } catch {}
    } else {
      // fallback: 触发下载
      document.getElementById('btn-download-card').click();
    }
  });
});

function drawCpCard(data) {
  const { companion, summary } = data;
  const canvas = document.getElementById('cp-canvas');
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;

  // 背景：樱花渐变
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#FFF5FA');
  bg.addColorStop(0.5, '#FFE8F2');
  bg.addColorStop(1, '#FFD3E5');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // 半透明花瓣装饰
  ctx.fillStyle = 'rgba(255, 182, 217, 0.25)';
  for (let i = 0; i < 18; i++) {
    const x = Math.random() * W, y = Math.random() * H, r = 20 + Math.random() * 40;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // 标题
  ctx.fillStyle = '#1D1D1F';
  ctx.font = 'bold 56px -apple-system, "PingFang SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('溪语 · 我们的故事', W / 2, 140);

  // 主标 "你 ❤ 她名字"
  ctx.font = 'bold 80px -apple-system, "PingFang SC", sans-serif';
  ctx.fillStyle = '#FF8FB8';
  const username = (summary && summary.name) || 'TA';
  // 这里 summary 实际是 companion summary，没有 username。改用 localStorage 拿
  const me = JSON.parse(localStorage.getItem('xiyu_user') || '{}').username || '你';
  ctx.fillText(`${me}  ❤  ${companion.name}`, W / 2, 350);

  // 关系阶段大字
  ctx.font = 'bold 96px -apple-system, "PingFang SC", sans-serif';
  ctx.fillStyle = '#1D1D1F';
  ctx.fillText(companion.relationship_stage, W / 2, 530);

  // 相识天数
  ctx.font = '36px -apple-system, "PingFang SC", sans-serif';
  ctx.fillStyle = '#86868B';
  ctx.fillText(`相识第 ${companion.days_together} 天`, W / 2, 610);

  // 好感度进度条
  const barX = 120, barY = 720, barW = W - 240, barH = 32;
  ctx.fillStyle = '#F0F0F2';
  roundRect(ctx, barX, barY, barW, barH, 16);
  ctx.fill();
  const fillW = barW * (companion.affection_level / 100);
  const fillGrad = ctx.createLinearGradient(barX, 0, barX + barW, 0);
  fillGrad.addColorStop(0, '#FFB6D9');
  fillGrad.addColorStop(1, '#FF8FB8');
  ctx.fillStyle = fillGrad;
  roundRect(ctx, barX, barY, fillW, barH, 16);
  ctx.fill();
  ctx.fillStyle = '#1D1D1F';
  ctx.font = '28px -apple-system, "PingFang SC", sans-serif';
  ctx.fillText(`好感度 ${companion.affection_level} / 100`, W / 2, barY + barH + 50);

  // 心心
  ctx.font = '80px sans-serif';
  ctx.fillText('💕', W / 2, 920);

  // 底部
  ctx.font = 'bold 32px -apple-system, "PingFang SC", sans-serif';
  ctx.fillStyle = '#FF8FB8';
  ctx.fillText(location.host, W / 2, 1080);
  ctx.font = '22px -apple-system, "PingFang SC", sans-serif';
  ctx.fillStyle = '#86868B';
  ctx.fillText('溪语 AI · 你的微信 AI 女友', W / 2, 1130);
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// ─── P2A: 关系里程碑 & 角色备份 ───────────────────────────────────────────
async function loadP2Section(companionId) {
  const token = localStorage.getItem('jwt_token') || sessionStorage.getItem('jwt_token') || '';
  try {
    const r = await fetch(`/api/companions/${companionId}/achievements`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!r.ok) return;
    const payload = await r.json();
    const achievements = payload.data?.achievements || [];
    document.getElementById('p2-section').classList.remove('hidden');
    const listEl = document.getElementById('achievements-list');
    if (!achievements.length) {
      listEl.innerHTML = '<p class="text-[12px] text-mute text-center py-4">还没有里程碑，继续聊天吧</p>';
    } else {
      const recent = achievements.slice(0, 5);
      listEl.innerHTML = recent.map(a => `
        <div class="flex items-start gap-2.5 py-2 border-b border-line/50 last:border-0">
          <span class="text-base">🏅</span>
          <div class="flex-1 min-w-0">
            <p class="text-[13px] font-semibold leading-snug truncate">${escapeHtml(a.title)}</p>
            <p class="text-[11px] text-mute">${escapeHtml(a.description || '')} · ${(a.unlocked_at || '').slice(0, 10)}</p>
          </div>
        </div>`).join('');
    }
  } catch (e) {
    console.warn('[P2 Achievements]', e.message);
  }

  // Wire export button
  const exportBtn = document.getElementById('btn-export-persona');
  if (exportBtn) {
    exportBtn.addEventListener('click', async () => {
      try {
        exportBtn.disabled = true;
        exportBtn.textContent = '导出中...';
        const includeMemories = document.getElementById('transfer-include-memories')?.checked;
        const r = await fetch(`/api/companions/${companionId}/export${includeMemories ? '?include_memories=1' : ''}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!r.ok) throw new Error('导出失败');
        const json = await r.json();
        const name = (json.data?.companion?.name || '角色').replace(/[/\\:*?"<>|]/g, '_');
        const blob = new Blob([JSON.stringify(json.data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = `${name}_export.json`; a.click();
        URL.revokeObjectURL(url);
      } catch (e) {
        alert(e.message);
      } finally {
        exportBtn.disabled = false;
        exportBtn.innerHTML = '<i data-lucide="download" class="inline w-4 h-4 align-[-3px]"></i> 导出角色 JSON';
        if (window.lucide) lucide.createIcons();
      }
    });
  }

  // Wire import input
  const importInput = document.getElementById('input-import-persona');
  const importStatus = document.getElementById('import-status');
  if (importInput) {
    importInput.addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      importStatus.classList.remove('hidden');
      importStatus.textContent = '解析中...';
      try {
        if (file.size > 32 * 1024 * 1024) throw new Error('网页导入最大支持 32 MiB；更大的备份请使用本地迁移工具');
        const text = await file.text();
        JSON.parse(text);
        const includeMemories = document.getElementById('transfer-include-memories')?.checked;
        const r = await fetch('/api/companions/import' + (includeMemories ? '?include_memories=1' : ''), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: text,
        });
        const d = await r.json();
        if (!r.ok || !d.ok) throw new Error(d.error || '导入失败');
        importStatus.textContent = `✓ 导入成功，角色 ID: ${d.data.companion_id}`;
        if (includeMemories) importStatus.textContent += `；${d.data.quarantined_memories || 0} 条记忆及导入历史已保留待审阅，暂不用于聊天`;
        showToast('导入成功！');
      } catch (e2) {
        importStatus.textContent = '✗ ' + e2.message;
      }
      importInput.value = '';
    });
  }
}

function showToast(text) {
  const toast = document.getElementById('toast');
  toast.textContent = text;
  toast.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.add('hidden'), 2000);
}

document.getElementById('btn-open-wechat').addEventListener('click', (e) => {
  e.preventDefault();
  const fallback = document.getElementById('wechat-fallback');
  fallback.classList.add('hidden');
  location.href = 'weixin://';
  setTimeout(() => {
    if (!document.hidden) fallback.classList.remove('hidden');
  }, 1200);
});
document.getElementById('btn-delete-companion').addEventListener('click', deleteCurrentCompanion);

// v1.4.2: 一键拨回暗恋初心
document.getElementById('btn-reset-crush').addEventListener('click', async () => {
  if (!confirm('把好感度/关系/情绪拨回「她暗恋你」的默认起步状态？\n（聊天记录、记忆、日记都保留，只是关系档位回到暧昧 35/100）')) return;
  try {
    const r = await fetch('/api/companions/' + companionId + '/reset-to-crush', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    });
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || '重置失败');
    showToast('✓ 已重置为暗恋初心');
    setTimeout(() => location.reload(), 800);
  } catch (e) { alert('重置失败：' + e.message); }
});

// v1.10.0 作息与睡眠
async function loadSleep() {
  const pill = document.getElementById('sleep-status-pill');
  try {
    if (!companionId) {
      if (pill) { pill.textContent = '未绑定'; pill.className = 'text-[11px] font-bold px-2 py-1 rounded-full bg-gray-100 text-gray-500'; }
      return;
    }
    const r = await fetch('/api/companions/' + companionId + '/sleep', { headers: { Authorization: 'Bearer ' + token } });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) {
      // v1.10.27: 即使 API 失败也保留 card 可见 + 给错误 pill 而不是隐藏整个卡片
      if (pill) {
        pill.textContent = '加载失败 (' + r.status + ')';
        pill.className = 'text-[11px] font-bold px-2 py-1 rounded-full bg-red-50 text-red-600';
      }
      return;
    }
    const s = d.data;
    const card = document.getElementById('sleep-card');
    if (card) card.style.display = 'block';
    if (window._sleepDial) window._sleepDial.set(s.bed_time, s.wake_time);
    document.getElementById('sleep-enabled').checked = !!s.enabled;
    const pill = document.getElementById('sleep-status-pill');
    if (!s.enabled) {
      pill.textContent = '已关闭';
      pill.className = 'text-[11px] font-bold px-2 py-1 rounded-full bg-gray-100 text-gray-500';
    } else if (s.is_sleeping) {
      pill.textContent = '💤 睡眠中';
      pill.className = 'text-[11px] font-bold px-2 py-1 rounded-full bg-indigo-50 text-indigo-600';
    } else {
      pill.textContent = '清醒';
      pill.className = 'text-[11px] font-bold px-2 py-1 rounded-full bg-emerald-50 text-emerald-600';
    }
    document.getElementById('btn-sleep-call').disabled = !s.is_sleeping;
    const note = document.getElementById('sleep-learn-note');
    if (s.learn_state === 'observing') {
      note.textContent = `学习期：已采样 ${s.learn_samples}/7 天，满 7 天后会自动按你的实际作息调整。`;
    } else if (s.user_set) {
      note.textContent = '已使用你手动设置的作息。';
    } else {
      note.textContent = `已根据你最近 7 天作息固化（${s.bed_time} 入睡 / ${s.wake_time} 起床）。`;
    }
  } catch (e) { console.warn('loadSleep failed', e); }
}
// v1.10.8: iOS 风格圆形作息拨盘
(function initSleepDial(){
  const SVG = document.getElementById('sleep-dial');
  if (!SVG) return;
  const CX = 120, CY = 120, R = 92;
  let bedMin = 30, wakeMin = 450;
  const arc = document.getElementById('dial-arc');
  const hBed = document.getElementById('dial-bed');
  const hWake = document.getElementById('dial-wake');
  const durEl = document.getElementById('dial-duration');
  const bedTimeEl = document.getElementById('dial-bed-time');
  const wakeTimeEl = document.getElementById('dial-wake-time');
  const bedInput = document.getElementById('sleep-bed');
  const wakeInput = document.getElementById('sleep-wake');
  const pad = n => String(n).padStart(2, '0');
  const fmt = min => pad(Math.floor(min / 60) % 24) + ':' + pad(min % 60);
  const hhmmToMin = s => { const [h, m] = String(s || '0:0').split(':').map(n => parseInt(n, 10) || 0); return (h * 60 + m) % 1440; };
  const pos = (min, r = R) => { const a = (min / 1440) * 2 * Math.PI; return { x: CX + r * Math.sin(a), y: CY - r * Math.cos(a) }; };
  function render() {
    const b = pos(bedMin), w = pos(wakeMin);
    hBed.setAttribute('transform', 'translate(' + b.x + ',' + b.y + ')');
    hWake.setAttribute('transform', 'translate(' + w.x + ',' + w.y + ')');
    const dur = (wakeMin - bedMin + 1440) % 1440;
    const large = dur > 720 ? 1 : 0;
    arc.setAttribute('d', 'M ' + b.x + ' ' + b.y + ' A ' + R + ' ' + R + ' 0 ' + large + ' 1 ' + w.x + ' ' + w.y);
    const dh = Math.floor(dur / 60), dm = dur % 60;
    durEl.textContent = dh + '小时' + (dm ? ' ' + dm + '分' : '');
    bedTimeEl.textContent = fmt(bedMin);
    wakeTimeEl.textContent = fmt(wakeMin);
    bedInput.value = fmt(bedMin);
    wakeInput.value = fmt(wakeMin);
  }
  function evtToMin(e) {
    const rect = SVG.getBoundingClientRect();
    const sx = 240 / rect.width, sy = 240 / rect.height;
    const px = (e.clientX - rect.left) * sx - CX, py = (e.clientY - rect.top) * sy - CY;
    let a = Math.atan2(px, -py); if (a < 0) a += 2 * Math.PI;
    return (Math.round((a / (2 * Math.PI)) * 1440 / 5) * 5) % 1440;
  }
  let dragging = null;
  const startDrag = which => e => { e.preventDefault(); dragging = which; try { SVG.setPointerCapture(e.pointerId); } catch (_) {} };
  hBed.addEventListener('pointerdown', startDrag('bed'));
  hWake.addEventListener('pointerdown', startDrag('wake'));
  SVG.addEventListener('pointermove', e => { if (!dragging) return; const m = evtToMin(e); if (dragging === 'bed') bedMin = m; else wakeMin = m; render(); });
  function endDrag() { if (dragging) { dragging = null; if (window._onSleepDialChange) window._onSleepDialChange(); } }
  SVG.addEventListener('pointerup', endDrag);
  SVG.addEventListener('pointercancel', endDrag);
  window._sleepDial = { set: (b, w) => { bedMin = hhmmToMin(b); wakeMin = hhmmToMin(w); render(); } };
  render();
})();
async function saveSleep(silent) {
  const body = {
    enabled: document.getElementById('sleep-enabled').checked,
    bed_time: document.getElementById('sleep-bed').value,
    wake_time: document.getElementById('sleep-wake').value,
  };
  try {
    const r = await fetch('/api/companions/' + companionId + '/sleep', {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || '保存失败');
    if (!silent) showToast('✓ 作息已保存');
    loadSleep();
  } catch (e) { alert('保存失败：' + e.message); }
}
// 拖动松手自动保存；保存按钮显式保存；启用开关切换即存
window._onSleepDialChange = () => saveSleep(true);
document.getElementById('btn-sleep-save').addEventListener('click', () => saveSleep(false));
document.getElementById('sleep-enabled').addEventListener('change', () => saveSleep(true));
document.getElementById('btn-sleep-call').addEventListener('click', async () => {
  if (!confirm('确认打电话叫醒她？她会有起床气，annoyance 增加。')) return;
  try {
    const r = await fetch('/api/companions/' + companionId + '/sleep/wake', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    });
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || '叫醒失败');
    showToast('📞 已叫醒她（今天第 ' + d.data.woken_today + ' 次）');
    loadSleep();
  } catch (e) { alert('叫醒失败：' + e.message); }
});
document.getElementById('btn-sleep-reset-learn').addEventListener('click', async () => {
  if (!confirm('重置学习期：作息回到 23:00 / 07:30 默认，清空已观察的样本，重新跟随你的作息学习 7 天？')) return;
  try {
    const r = await fetch('/api/companions/' + companionId + '/sleep/reset-learn', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    });
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || '重置失败');
    showToast('✓ 已重置学习期');
    loadSleep();
  } catch (e) { alert('重置失败：' + e.message); }
});

// v1.10.43/46: 重生形象 — 4 候选选 1 锁定
let regenCandidates = [];
let regenTimer = null;
function startRegenProgress(etaSec) {
  const eta = etaSec || 90;
  const startT = Date.now();
  document.getElementById('regen-eta').textContent = String(eta);
  if (regenTimer) clearInterval(regenTimer);
  regenTimer = setInterval(() => {
    const elapsed = Math.floor((Date.now() - startT) / 1000);
    const pct = Math.min(95, Math.round(elapsed / eta * 100));
    const elEl = document.getElementById('regen-elapsed');
    const prEl = document.getElementById('regen-progress');
    if (elEl) elEl.textContent = String(elapsed);
    if (prEl) prEl.style.width = pct + '%';
    if (elapsed >= eta + 60) { clearInterval(regenTimer); regenTimer = null; }
  }, 500);
}
function stopRegenProgress(done) {
  if (regenTimer) { clearInterval(regenTimer); regenTimer = null; }
  const prEl = document.getElementById('regen-progress');
  if (prEl && done) prEl.style.width = '100%';
}
function openRegenModal() {
  const m = document.getElementById('regen-modal'); if (m) m.classList.remove('hidden');
  document.getElementById('regen-loading').classList.remove('hidden');
  document.getElementById('regen-grid').classList.add('hidden');
  document.getElementById('regen-msg').classList.add('hidden');
  document.getElementById('regen-refresh').classList.add('hidden');
  document.getElementById('regen-progress').style.width = '0%';
  regenCandidates = [];
  startRegenProgress(90);
  fetchRegenCandidates();
}
function closeRegenModal() {
  const m = document.getElementById('regen-modal'); if (m) m.classList.add('hidden');
  stopRegenProgress(false);
}
async function fetchRegenCandidates() {
  try {
    // v1.10.47: 显式 180s timeout — iOS Safari 默认 60s 会在后端 115s 时砍连接
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), 180_000);
    let r;
    try {
      r = await fetch('/api/companions/' + companionId + '/visual-identity/generate-candidates', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        signal: ac.signal,
      });
    } finally { clearTimeout(to); }
    // v1.10.47: 改用 text() → 手动 parse，错误时把 status + 前 120 字 raw 给用户看
    const raw = await r.text();
    let d;
    try { d = JSON.parse(raw); }
    catch { throw new Error('HTTP ' + r.status + ' · 响应非 JSON: ' + raw.slice(0, 120)); }
    if (!r.ok || !d.ok) throw new Error(d.message || ('HTTP ' + r.status));
    regenCandidates = (d.data && d.data.candidates) || [];
    stopRegenProgress(true);
    if (!regenCandidates.length) throw new Error('候选图全部生成失败');
    renderRegenGrid();
  } catch (e) {
    stopRegenProgress(false);
    document.getElementById('regen-loading').classList.add('hidden');
    const msg = document.getElementById('regen-msg');
    msg.textContent = '生成失败：' + (e.message || '未知错误');
    msg.className = 'text-[12px] text-center px-3 py-2 rounded-xl bg-red-50 text-red-600';
    msg.classList.remove('hidden');
    document.getElementById('regen-refresh').classList.remove('hidden');
  }
}
function renderRegenGrid() {
  document.getElementById('regen-loading').classList.add('hidden');
  const grid = document.getElementById('regen-grid');
  grid.innerHTML = '';
  for (const c of regenCandidates) {
    const div = document.createElement('div');
    div.className = 'relative rounded-2xl overflow-hidden cursor-pointer border-2 border-line hover:border-sakura-deep transition-colors bg-cloud';
    // 占位 + 异步 fetch with Bearer token → blob URL → <img>
    div.innerHTML = '<div class="w-full aspect-square flex items-center justify-center text-[11px] text-mute">加载中…</div><div class="absolute inset-x-0 bottom-0 bg-black/50 text-white text-[11px] text-center py-1.5 font-medium">选这张</div>';
    div.addEventListener('click', () => lockRegen(c));
    grid.appendChild(div);
    // v1.10.49: 异步加载图片 — 把真实错误暴露出来方便诊断
    (async () => {
      const url = '/api/companions/' + companionId + '/visual-identity/candidate-image/' + encodeURIComponent(c.fname);
      try {
        const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
        if (!r.ok) {
          const txt = await r.text().catch(() => '');
          throw new Error('HTTP ' + r.status + ' ' + txt.slice(0, 60));
        }
        const blob = await r.blob();
        if (blob.size < 256) throw new Error('blob size ' + blob.size);
        const imgUrl = URL.createObjectURL(blob);
        div.querySelector('div:first-child').outerHTML = '<img src="' + imgUrl + '" class="w-full aspect-square object-cover"/>';
      } catch (e) {
        const placeholder = div.querySelector('div:first-child');
        if (placeholder) {
          placeholder.textContent = '加载失败: ' + (e.message || e.name || '未知').slice(0, 100);
          placeholder.style.padding = '8px';
          placeholder.style.fontSize = '10px';
          placeholder.style.lineHeight = '1.3';
          placeholder.style.wordBreak = 'break-all';
          placeholder.style.color = '#b91c1c';
        }
      }
    })();
  }
  grid.classList.remove('hidden');
  document.getElementById('regen-refresh').classList.remove('hidden');
}
async function lockRegen(candidate) {
  const msg = document.getElementById('regen-msg');
  msg.textContent = '锁定中…';
  msg.className = 'text-[12px] text-center px-3 py-2 rounded-xl bg-blue-50 text-blue-600';
  msg.classList.remove('hidden');
  try {
    const r = await fetch('/api/companions/' + companionId + '/visual-identity/lock', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fname: candidate.fname }),
    });
    const d = await r.json().catch(() => ({ ok: false, message: 'JSON 解析失败' }));
    if (!r.ok || !d.ok) throw new Error(d.message || ('HTTP ' + r.status));
    msg.textContent = '✓ 已锁定为基准形象。下次她发自拍就按这张走。';
    msg.className = 'text-[12px] text-center px-3 py-2 rounded-xl bg-emerald-50 text-emerald-700';
    setTimeout(closeRegenModal, 1800);
  } catch (e) {
    msg.textContent = '锁定失败：' + e.message;
    msg.className = 'text-[12px] text-center px-3 py-2 rounded-xl bg-red-50 text-red-600';
  }
}
document.getElementById('btn-regen-identity')?.addEventListener('click', openRegenModal);
document.getElementById('regen-close')?.addEventListener('click', closeRegenModal);
document.getElementById('regen-cancel')?.addEventListener('click', closeRegenModal);
document.getElementById('regen-refresh')?.addEventListener('click', openRegenModal);

// Keyboard accessibility: Escape closes open modals; Enter/Space activates silent-orb
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const regen = document.getElementById('regen-modal');
  if (regen && !regen.classList.contains('hidden')) { closeRegenModal(); return; }
  const av = document.getElementById('avatar-modal');
  if (av && !av.classList.contains('hidden')) { av.classList.add('hidden'); return; }
  const card = document.getElementById('card-modal');
  if (card && !card.classList.contains('hidden')) { card.classList.add('hidden'); return; }
  const pro = document.getElementById('proactive-off-modal');
  if (pro && !pro.classList.contains('hidden')) { document.getElementById('proactive-off-cancel')?.click(); }
});
document.getElementById('silent-orb')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click(); }
});

// ─── 控制台 5 分区原生 Tab + 手风琴折叠交互（全部原地切换，不割裂跳页） ──────
// ─── 数字衣橱 · 精品玻璃展示柜（Tab 3） ────────────────────────────────────────
(function initWardrobePanel() {
  const refInput = document.getElementById('input-upload-ref-portrait');
  const refStatus = document.getElementById('wardrobe-ref-status');
  const refDot = document.getElementById('wardrobe-ref-dot');
  const subEl = document.getElementById('acc-sub-wardrobe');
  const drawer = document.getElementById('wardrobe-add-drawer');
  const toggleAddBtn = document.getElementById('btn-wardrobe-toggle-add');
  const closeAddBtn = document.getElementById('btn-wardrobe-close-add');
  const fileInput = document.getElementById('wardrobe-file-input');
  const fileNameEl = document.getElementById('wardrobe-file-name');
  const nameInput = document.getElementById('wardrobe-item-name');
  const slotSelect = document.getElementById('wardrobe-item-slot');
  const statusSelect = document.getElementById('wardrobe-item-status');
  const noteInput = document.getElementById('wardrobe-item-note');
  const addBtn = document.getElementById('btn-wardrobe-add');
  const refreshBtn = document.getElementById('btn-wardrobe-refresh');
  const suqingPickBtn = document.getElementById('btn-wardrobe-suqing-pick');
  const togglePresetsBtn = document.getElementById('btn-wardrobe-toggle-presets');
  const closePresetsBtn = document.getElementById('btn-wardrobe-close-presets');
  const presetDrawer = document.getElementById('wardrobe-preset-drawer');
  const storageBadgeEl = document.getElementById('wardrobe-storage-badge');
  const toggleExtractBtn = document.getElementById('btn-wardrobe-toggle-extract');
  const extractBoxEl = document.getElementById('wardrobe-extract-box');
  const extractFileInput = document.getElementById('extract-file-input');
  const extractStatusMsg = document.getElementById('extract-status-msg');
  const extractPreviewWrap = document.getElementById('extract-preview-wrap');
  const extractSourceThumb = document.getElementById('extract-source-thumb');
  const extractItemsListEl = document.getElementById('extract-items-list');
  const extractAlsoWearEl = document.getElementById('extract-also-wear');
  const extractSaveBtn = document.getElementById('btn-extract-save');
  const soloPoseUploadInput = document.getElementById('input-upload-solo-pose');
  const exprUploadInput = document.getElementById('input-upload-expression');
  const presetFiltersEl = document.getElementById('wardrobe-preset-filters');
  const presetGridEl = document.getElementById('wardrobe-preset-grid');
  const poseBarEl = document.getElementById('wardrobe-pose-bar');
  const poseHintEl = document.getElementById('wardrobe-pose-hint');
  const exprCatsEl = document.getElementById('wardrobe-expr-cats');
  const exprBarEl = document.getElementById('wardrobe-expr-bar');
  const exprHintEl = document.getElementById('wardrobe-expr-hint');
  const msgEl = document.getElementById('wardrobe-status-msg');
  const poseSummaryThumbEl = document.getElementById('pose-summary-thumb');
  const soloPoseCountBadgeEl = document.getElementById('solo-pose-count-badge');
  const openSoloPoseBtn = document.getElementById('btn-open-solo-pose-gallery');
  const resetSoloPoseBtn = document.getElementById('btn-reset-solo-pose');
  const exprSummaryThumbEl = document.getElementById('expr-summary-thumb');
  const exprCountBadgeEl = document.getElementById('expr-count-badge');
  const openExprBtn = document.getElementById('btn-open-expr-gallery');
  const resetExprBtn = document.getElementById('btn-reset-expr');
  const presetSearchInputEl = document.getElementById('wardrobe-preset-search');
  const presetClearSearchBtn = document.getElementById('btn-preset-clear-search');
  const presetResultHintEl = document.getElementById('wardrobe-preset-result-hint');
  const presetMoreWrapEl = document.getElementById('wardrobe-preset-more-wrap');
  const presetLoadMoreBtn = document.getElementById('btn-preset-load-more');
  const cabinetSearchInputEl = document.getElementById('wardrobe-cabinet-search');
  const cabinetClearSearchBtn = document.getElementById('btn-cabinet-clear-search');
  const cabinetResultHintEl = document.getElementById('wardrobe-cabinet-result-hint');
  const cabinetMoreWrapEl = document.getElementById('wardrobe-list-more-wrap');
  const cabinetLoadMoreBtn = document.getElementById('btn-wardrobe-load-more');
  const assetGalleryModalEl = document.getElementById('asset-gallery-modal');
  const galleryTitleEl = document.getElementById('gallery-modal-title');
  const gallerySubtitleEl = document.getElementById('gallery-modal-subtitle');
  const galleryAutoBtn = document.getElementById('btn-gallery-auto');
  const galleryUploadWrapEl = document.getElementById('gallery-upload-wrap');
  const galleryUploadLabelEl = document.getElementById('gallery-upload-label');
  const galleryCloseBtn = document.getElementById('btn-close-gallery-modal');
  const gallerySearchInputEl = document.getElementById('gallery-search-input');
  const galleryClearSearchBtn = document.getElementById('btn-gallery-clear-search');
  const gallerySubFilterEl = document.getElementById('gallery-sub-filter');
  const galleryCountInfoEl = document.getElementById('gallery-count-info');
  const galleryPrimaryTabsEl = document.getElementById('gallery-primary-tabs');
  const galleryModalGridEl = document.getElementById('gallery-modal-grid');
  const galleryLoadMoreWrapEl = document.getElementById('gallery-load-more-wrap');
  const galleryLoadMoreBtn = document.getElementById('btn-gallery-load-more');
  const ootdEl = document.getElementById('wardrobe-ootd-stage');
  const seasonBarEl = document.getElementById('wardrobe-season-bar');
  const weatherPillEl = document.getElementById('wardrobe-weather-pill');
  const setComposerEl = document.getElementById('wardrobe-set-composer');
  const setNameInputEl = document.getElementById('wardrobe-set-name-input');
  const setSeasonSelEl = document.getElementById('wardrobe-set-season-select');
  const setOccasionSelEl = document.getElementById('wardrobe-set-occasion-select');
  const setSaveConfirmBtn = document.getElementById('btn-wardrobe-save-set-confirm');
  const setSaveCancelBtn = document.getElementById('btn-wardrobe-save-set-cancel');
  const toggleSetBuilderBtn = document.getElementById('btn-wardrobe-toggle-set-builder');
  const setPickedListEl = document.getElementById('wardrobe-set-picked-list');
  const setPickWearingBtn = document.getElementById('btn-set-pick-wearing');
  const setClearPicksBtn = document.getElementById('btn-set-clear-picks');
  const setWearAfterChk = document.getElementById('wardrobe-set-wear-after');
  const presetSeasonBarEl = document.getElementById('wardrobe-preset-season-bar');
  const presetBatchCountEl = document.getElementById('preset-batch-count');
  const presetSelectPageBtn = document.getElementById('btn-preset-select-page');
  const presetClearPicksBtn = document.getElementById('btn-preset-clear-picks');
  const presetBatchOwnedBtn = document.getElementById('btn-preset-batch-owned');
  const presetBatchSetBtn = document.getElementById('btn-preset-batch-set');
  const shelfBarEl = document.getElementById('wardrobe-shelf-bar');
  const listEl = document.getElementById('wardrobe-list');
  const lightboxEl = document.getElementById('wardrobe-lightbox');
  const lbImg = document.getElementById('wardrobe-lb-img');
  const lbTitle = document.getElementById('wardrobe-lb-title');
  const lbMeta = document.getElementById('wardrobe-lb-meta');
  const lbTabs = document.getElementById('wardrobe-lb-tabs');
  const lbClose = document.getElementById('wardrobe-lb-close');
  const lbVideoWrap = document.getElementById('wardrobe-lb-video-wrap');
  const lbVideo = document.getElementById('wardrobe-lb-video');
  const lbVideoToggle = document.getElementById('wardrobe-lb-video-toggle');
  const lbModelWrap = document.getElementById('wardrobe-lb-model-wrap');
  const lbModelSlot = document.getElementById('wardrobe-lb-model-slot');
  const lbModelAutoRotate = document.getElementById('wardrobe-lb-model-autorotate');
  const lbModelFlipY = document.getElementById('wardrobe-lb-model-flipy');
  const lbModelReset = document.getElementById('wardrobe-lb-model-reset');
  const lbEmptyStage = document.getElementById('wardrobe-lb-empty-stage');
  const lbEmptyIcon = document.getElementById('wardrobe-lb-empty-icon');
  const lbEmptyTitle = document.getElementById('wardrobe-lb-empty-title');
  const lbEmptyDesc = document.getElementById('wardrobe-lb-empty-desc');
  const lbActions = document.getElementById('wardrobe-lb-actions');
  const lbStatus = document.getElementById('wardrobe-lb-status');
  const lbVideoFile = document.getElementById('wardrobe-lb-video-file');
  const lbGlbFile = document.getElementById('wardrobe-lb-glb-file');
  if (!listEl) return;

  let pendingImageDataUrl = '';
  let pendingExtractDataUrl = '';
  let detectedExtractItems = [];
  let cachedItems = [];
  let cachedSets = [];
  let cachedWeather = null;
  let cachedStylistNote = null;
  let activeSeason = 'all';
  let activeShelf = 'all';
  let selectedSoloPoseId = '';
  let selectedExpressionId = '';
  let activeExprEmotion = 'all';
  let activePresetSlot = 'all';
  let activePresetSeason = 'all';
  const selectedPresetIds = new Set();
  let lastVisiblePresetIds = [];
  let setBuilderOpen = false;
  const setBuilderPickedIds = new Set();
  let catalogCache = null;
  let capabilities3dCache = null;
  let modelViewerLoadPromise = null;
  let splatViewerLoadPromise = null;
  let activeSplatController = null;
  let activeLightboxItem = null;
  let activeLightboxKind = 'tryon';
  const blobUrlCache = new Map();
  const mediaBlobCache = new Map();
  const cellViewMode = new Map(); // itemId -> 'tryon' | 'source'
  const WARDROBE_PAGE_SIZE = 24;
  const PRESET_PAGE_SIZE = 24;
  const GALLERY_PAGE_SIZE = 48;
  let wardrobeVisibleLimit = WARDROBE_PAGE_SIZE;
  let presetVisibleLimit = PRESET_PAGE_SIZE;
  let cabinetSearchQuery = '';
  let presetSearchQuery = '';
  let lastCabinetFilterSig = '';
  let lastPresetFilterSig = '';
  const openAttrItemIds = new Set();

  // 共享 360° 环拍视频拖拽控帧器（左主舞台与灯箱复用，左右横向拖拽即 360° 环视）
  window.__bindDragScrubVideo = function bindDragScrubVideo(containerEl, videoEl) {
    if (!containerEl || !videoEl || containerEl.dataset.dragScrubBound === '1') return;
    containerEl.dataset.dragScrubBound = '1';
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
      if (movedEnough) {
        containerEl.dataset.wasDragged = '1';
        setTimeout(() => { delete containerEl.dataset.wasDragged; }, 90);
      }
      if (videoEl.dataset.manualPause !== '1') {
        videoEl.play().catch(() => {});
      }
    };

    containerEl.addEventListener('pointerdown', (ev) => {
      if (containerEl.dataset.dragScrubActive !== '1') return;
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
      if (Math.abs(dx) > 6) movedEnough = true;
      if (!movedEnough) return;
      const dur = Number(videoEl.duration);
      if (!Number.isFinite(dur) || dur <= 0) return;
      if (!videoEl.paused) videoEl.pause();
      const spanPx = Math.max(200, (containerEl.clientWidth || 320) * 0.85);
      const next = (((startTime + (dx / spanPx) * dur) % dur) + dur) % dur;
      try { videoEl.currentTime = next; } catch {}
    });

    containerEl.addEventListener('pointerup', (ev) => finishDrag(ev.pointerId));
    containerEl.addEventListener('pointercancel', (ev) => finishDrag(ev.pointerId));
  };

  // 共享姿势库与精选服装预设目录加载器（供衣橱与约会剧场复用；force=true 时强制拉最新）
  let catalogPromise = null;
  window.__loadPoseOutfitCatalog = function loadPoseOutfitCatalog(force = false) {
    if (force) {
      catalogCache = null;
      catalogPromise = null;
    }
    if (catalogCache) return Promise.resolve(catalogCache);
    if (!catalogPromise) {
      catalogPromise = fetch('/api/wardrobe/catalog', {
        headers: { Authorization: 'Bearer ' + token },
      })
        .then(r => r.json().catch(() => ({})))
        .then(d => {
          if (d && d.ok && d.data) {
            catalogCache = d.data;
            return catalogCache;
          }
          catalogPromise = null;
          return null;
        })
        .catch(() => {
          catalogPromise = null;
          return null;
        });
    }
    return catalogPromise;
  };

  const escHtml = s => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const STATUS_TEXT = {
    wearing: '✨ 在穿',
    in_transit: '📦 在途',
    owned: '💎 珍藏',
    tryon_only: '🪞 试穿',
    archived: '已收起',
  };
  const SLOT_TEXT = {
    full_outfit: '整套穿搭',
    headwear: '帽子/头饰',
    hair_acc: '发卡/发饰',
    eyewear: '眼镜/墨镜',
    earrings: '耳环/耳饰',
    inner_top: '内衣/内搭',
    top: '上衣',
    outerwear: '外套',
    inner_bottom: '底裤',
    safety_shorts: '安全裤',
    bottom: '下装/半身裙',
    dress: '连衣裙',
    tights: '丝袜/打底',
    socks: '袜子/运动袜',
    shoes: '鞋子',
    neckwear: '颈饰/围巾',
    hand_acc: '手饰/手套',
    bag: '包包',
    accessory: '配饰',
  };
  const SLOT_EMOJI = {
    full_outfit: '✨',
    headwear: '🎩',
    hair_acc: '🎀',
    eyewear: '🕶️',
    earrings: '✨',
    inner_top: '🩱',
    top: '👚',
    outerwear: '🧥',
    inner_bottom: '🩲',
    safety_shorts: '🩳',
    bottom: '👖',
    dress: '👗',
    tights: '🦵',
    socks: '🧦',
    shoes: '👟',
    neckwear: '🧣',
    hand_acc: '🧤',
    bag: '👜',
    accessory: '🎀',
  };
  const SEASON_TEXT = {
    spring: '🌸 春',
    summer: '☀️ 夏',
    autumn: '🍁 秋',
    winter: '❄️ 冬',
    all_season: '✨ 四季',
  };
  const OCCASION_TEXT = {
    daily: '🌤 日常',
    home: '🛋 居家',
    formal: '🥂 礼服',
  };
  const SEASON_ZH_TO_KEY = { 春季: 'spring', 夏季: 'summer', 秋季: 'autumn', 冬季: 'winter' };
  const SEASONS = [
    { key: 'all', label: '全部季节' },
    { key: 'spring', label: '🌸 春' },
    { key: 'summer', label: '☀️ 夏' },
    { key: 'autumn', label: '🍁 秋' },
    { key: 'winter', label: '❄️ 冬' },
    { key: 'all_season', label: '✨ 四季' },
  ];
  const SHELVES = [
    { key: 'all', label: '全部', match: () => true },
    { key: 'sets', label: '🧩 套装', match: it => Boolean(it.is_full_outfit) },
    { key: 'wearing', label: '✨ 今日在穿', match: it => it.status === 'wearing' },
    { key: 'outerwear', label: '🧥 外套', match: it => it.slot === 'outerwear' },
    { key: 'top', label: '👚 上衣', match: it => it.slot === 'top' },
    { key: 'inner_top', label: '🩱 内搭', match: it => it.slot === 'inner_top' },
    { key: 'bottom', label: '👖 下装', match: it => it.slot === 'bottom' },
    { key: 'dress', label: '👗 连衣裙', match: it => it.slot === 'dress' },
    { key: 'full_outfit', label: '✨ 整套', match: it => it.slot === 'full_outfit' },
    { key: 'safety_shorts', label: '🩳 安全裤', match: it => it.slot === 'safety_shorts' || it.slot === 'inner_bottom' },
    { key: 'tights', label: '🦵 丝袜', match: it => it.slot === 'tights' },
    { key: 'socks', label: '🧦 袜子', match: it => it.slot === 'socks' },
    { key: 'shoes', label: '👟 鞋子', match: it => it.slot === 'shoes' },
    { key: 'headwear', label: '🎩 帽子', match: it => it.slot === 'headwear' },
    { key: 'hair_acc', label: '🎀 发饰', match: it => it.slot === 'hair_acc' },
    { key: 'eyewear', label: '🕶️ 眼镜', match: it => it.slot === 'eyewear' },
    { key: 'earrings', label: '✨ 耳饰', match: it => it.slot === 'earrings' },
    { key: 'neckwear', label: '🧣 颈饰', match: it => it.slot === 'neckwear' },
    { key: 'hand_acc', label: '🧤 手饰', match: it => it.slot === 'hand_acc' },
    { key: 'bag', label: '👜 包包', match: it => it.slot === 'bag' },
    { key: 'accessory', label: '🎀 配饰', match: it => it.slot === 'accessory' },
    { key: 'transit', label: '📦 在途', match: it => it.status === 'in_transit' },
  ];

  function fileToCompressedDataUrl(file, maxEdge = 1280) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => resolve(String(reader.result || ''));
        img.onload = () => {
          const scale = Math.min(1, maxEdge / Math.max(img.width || 1, img.height || 1));
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          canvas.getContext('2d').drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.88));
        };
        img.src = String(reader.result || '');
      };
      reader.readAsDataURL(file);
    });
  }

  async function fetchAuthedBlobUrl(url) {
    if (!url) return '';
    if (/^https?:\/\//i.test(url)) return url;
    if (blobUrlCache.has(url)) return blobUrlCache.get(url);
    try {
      const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
      if (!r.ok) return '';
      const ct = String(r.headers.get('content-type') || '').toLowerCase();
      if (ct && !ct.startsWith('image/') && !ct.includes('octet-stream')) return '';
      const blob = await r.blob();
      if (blob.size < 64) return '';
      const objUrl = URL.createObjectURL(blob);
      blobUrlCache.set(url, objUrl);
      return objUrl;
    } catch {
      return '';
    }
  }

  function itemImageUrl(it, kind, { forceProxy = false } = {}) {
    if (kind === 'tryon' && (it.tryon_public_url || it.tryon_image_path)) {
      if (!forceProxy && it.tryon_public_url && /^https?:\/\//i.test(it.tryon_public_url)) {
        return it.tryon_public_url;
      }
      if (it.tryon_image_path) {
        return '/api/companions/' + companionId + '/wardrobe/' + it.id + '/image?kind=tryon&t=' + encodeURIComponent(it.updated_at || '');
      }
    }
    if (kind === 'source' && (it.source_public_url || it.source_image_path || it.preset_id)) {
      if (!forceProxy && it.source_public_url && /^https?:\/\//i.test(it.source_public_url)) {
        return it.source_public_url;
      }
      if (it.source_image_path || it.preset_id) {
        return '/api/companions/' + companionId + '/wardrobe/' + it.id + '/image?kind=source';
      }
    }
    if (kind === 'turntable' && (it.turntable_public_url || it.turntable_video_path)) {
      if (!forceProxy && it.turntable_public_url && /^https?:\/\//i.test(it.turntable_public_url)) {
        return it.turntable_public_url;
      }
      return '/api/companions/' + companionId + '/wardrobe/' + it.id + '/asset?kind=turntable&t=' + encodeURIComponent(it.updated_at || '');
    }
    if (kind === 'model3d' && (it.model_3d_public_url || it.model_3d_path)) {
      if (!forceProxy && it.model_3d_public_url && /^https?:\/\//i.test(it.model_3d_public_url)) {
        return it.model_3d_public_url;
      }
      return '/api/companions/' + companionId + '/wardrobe/' + it.id + '/asset?kind=model3d&t=' + encodeURIComponent(it.updated_at || '');
    }
    return '';
  }

  async function load3dCapabilities() {
    if (capabilities3dCache) return capabilities3dCache;
    try {
      const r = await fetch('/api/companions/' + companionId + '/wardrobe/3d-capabilities', {
        headers: { Authorization: 'Bearer ' + token },
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.ok && d.data) {
        capabilities3dCache = d.data;
        return capabilities3dCache;
      }
    } catch {}
    return { veo_configured: false, veo_model: 'veo-3.1-generate-preview', r2_configured: false, max_upload_mb: 40 };
  }

  function isSplatModelItem(it) {
    const ref = String(it?.model_3d_public_url || it?.model_3d_path || '').toLowerCase();
    return /\.splat(?:$|\?)/.test(ref);
  }

  function ensureModelViewerLoaded() {
    if (window.customElements && window.customElements.get('model-viewer')) {
      return Promise.resolve(true);
    }
    if (!modelViewerLoadPromise) {
      modelViewerLoadPromise = import('/vendor/model-viewer.min.js')
        .then(() => true)
        .catch((err) => {
          modelViewerLoadPromise = null;
          throw err;
        });
    }
    return modelViewerLoadPromise;
  }

  function ensureSplatViewerLoaded() {
    if (!splatViewerLoadPromise) {
      splatViewerLoadPromise = import('/app/splat-viewer.js?v=1').catch((err) => {
        splatViewerLoadPromise = null;
        throw err;
      });
    }
    return splatViewerLoadPromise;
  }

  async function fetchAuthedMediaArrayBuffer(proxyUrl, { publicUrl = '' } = {}) {
    if (publicUrl && /^https?:\/\//i.test(publicUrl)) {
      try {
        const direct = await fetch(publicUrl, { mode: 'cors' });
        if (direct.ok) {
          const buf = await direct.arrayBuffer();
          if (buf.byteLength >= 64) return buf;
        }
      } catch { /* fallback to authed proxy */ }
    }
    const resp = await fetch(proxyUrl, { headers: { Authorization: 'Bearer ' + token } });
    if (!resp.ok) throw new Error('媒体加载失败 HTTP ' + resp.status);
    const buf = await resp.arrayBuffer();
    if (buf.byteLength < 64) throw new Error('媒体文件为空');
    return buf;
  }

  async function fetchAuthedMediaBlobUrl(proxyUrl, { publicUrl = '' } = {}) {
    const cacheKey = (publicUrl || '') + '::' + proxyUrl;
    if (mediaBlobCache.has(cacheKey)) return mediaBlobCache.get(cacheKey);
    if (publicUrl && /^https?:\/\//i.test(publicUrl)) {
      try {
        const direct = await fetch(publicUrl, { mode: 'cors' });
        if (direct.ok) {
          const blob = await direct.blob();
          if (blob.size >= 64) {
            const objUrl = URL.createObjectURL(blob);
            mediaBlobCache.set(cacheKey, objUrl);
            return objUrl;
          }
        }
      } catch { /* fallback to authed proxy */ }
    }
    const resp = await fetch(proxyUrl, { headers: { Authorization: 'Bearer ' + token } });
    if (!resp.ok) throw new Error('媒体加载失败 HTTP ' + resp.status);
    const blob = await resp.blob();
    if (blob.size < 64) throw new Error('媒体文件为空');
    const objUrl = URL.createObjectURL(blob);
    mediaBlobCache.set(cacheKey, objUrl);
    return objUrl;
  }

  function replaceCachedWardrobeItem(updatedItem) {
    if (!updatedItem) return;
    const itemTag = '/wardrobe/' + updatedItem.id + '/asset';
    for (const key of Array.from(mediaBlobCache.keys())) {
      if (key.includes(itemTag)) {
        const oldBlob = mediaBlobCache.get(key);
        if (oldBlob && oldBlob.startsWith('blob:')) {
          try { URL.revokeObjectURL(oldBlob); } catch {}
        }
        mediaBlobCache.delete(key);
      }
    }
    const idx = cachedItems.findIndex(x => Number(x.id) === Number(updatedItem.id));
    if (idx >= 0) cachedItems[idx] = updatedItem;
    else cachedItems.unshift(updatedItem);
    renderCabinet();
    if (typeof window.__refreshHeroStage === 'function') window.__refreshHeroStage();
  }

  function setLbStatus(text = '', isError = false) {
    if (!lbStatus) return;
    if (!text) {
      lbStatus.textContent = '';
      lbStatus.classList.add('hidden');
      return;
    }
    lbStatus.textContent = text;
    lbStatus.style.color = isError ? '#FDA4AF' : '#FBCFE8';
    lbStatus.classList.remove('hidden');
  }

  function resetLightboxStages() {
    lbImg?.classList.add('hidden');
    lbVideoWrap?.classList.add('hidden');
    lbModelWrap?.classList.add('hidden');
    lbModelFlipY?.classList.add('hidden');
    lbEmptyStage?.classList.add('hidden');
    if (activeSplatController) {
      try { activeSplatController.destroy(); } catch {}
      activeSplatController = null;
    }
    if (lbVideoWrap) delete lbVideoWrap.dataset.dragScrubActive;
    if (lbVideo) {
      try { lbVideo.pause(); } catch {}
      lbVideo.removeAttribute('src');
      delete lbVideo.dataset.manualPause;
      lbVideo.load();
    }
    if (lbModelSlot) lbModelSlot.innerHTML = '';
    if (lbActions) {
      lbActions.innerHTML = '';
      lbActions.classList.add('hidden');
    }
    setLbStatus('');
  }

  function closeLightbox() {
    lightboxEl?.classList.add('hidden');
    resetLightboxStages();
    activeLightboxItem = null;
  }

  if (lbVideoWrap && lbVideo) {
    window.__bindDragScrubVideo?.(lbVideoWrap, lbVideo);
  }
  lbVideoToggle?.addEventListener('click', () => {
    if (!lbVideo) return;
    if (lbVideo.paused) {
      delete lbVideo.dataset.manualPause;
      lbVideo.play().catch(() => {});
      lbVideoToggle.textContent = '⏸ 暂停';
    } else {
      lbVideo.dataset.manualPause = '1';
      lbVideo.pause();
      lbVideoToggle.textContent = '▶ 播放';
    }
  });

  async function downloadColabNotebook(kind = '3dgs') {
    const is3dgs = kind === '3dgs';
    const endpoint = is3dgs ? '/api/wardrobe/colab-3dgs-notebook' : '/api/wardrobe/colab-notebook';
    const fileName = is3dgs ? 'suqing_wardrobe_3dgs_colab.ipynb' : 'suqing_wardrobe_3d_colab.ipynb';
    try {
      setLbStatus('正在下载 ' + fileName + ' …');
      const r = await fetch(endpoint, {
        headers: { Authorization: 'Bearer ' + token },
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setLbStatus(
        is3dgs
          ? '✓ 已下载 ' + fileName + '：把 Flow 生成的 360° MP4 上传进去，L4 GPU 即可重建真人高颜值 .splat 真 3D！'
          : '✓ 已下载 ' + fileName + '：适合将透明白底平铺商品图转为 .glb 单品藏品。',
      );
    } catch (e) {
      setLbStatus('下载 Colab 脚本失败：' + e.message, true);
    }
  }

  async function copyFlowOrbitPrompt(item) {
    const outfit = String(item?.visual_prompt || item?.name || 'her exact full-body outfit').replace(/\s+/g, ' ').trim().slice(0, 180);
    const promptText = [
      'Static frozen full-body standing pose from the reference image.',
      `Keep her exact face, hairstyle, body proportions, and full outfit (${outfit}) completely still and unchanged like a fashion mannequin in mid-pose.`,
      'Smooth, steady 360-degree camera orbit circling completely around her from front to left side to back to right side and back to front at constant eye-level distance.',
      'Even bright studio lighting, plain softly textured clean neutral studio backdrop, crisp sharp focus on every frame, no morphing, no zoom, no cut.',
    ].join(' ');
    try {
      await navigator.clipboard.writeText(promptText);
      setLbStatus('✓ 已复制「Google Flow 360° 固定姿态环拍」专用提示词！在 Flow 上传试穿照 + 粘贴此词生 MP4，既可左右拖拽，又能喂给 Colab 重建真 3DGS (.splat)。');
    } catch {
      setLbStatus('请手动复制 Flow 提示词：' + promptText);
    }
  }

  async function handleVeoGenerate(item) {
    setLbStatus('✨ Veo 正在把「' + item.name + '」渲染为 360° 环拍视频（约 30~90 秒，请勿关闭页面）…');
    Array.from(lbActions?.querySelectorAll('button') || []).forEach(b => { b.disabled = true; });
    try {
      const r = await fetch('/api/companions/' + companionId + '/wardrobe/' + item.id + '/turntable-veo', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ aspect_ratio: '9:16', duration_seconds: 6 }),
      });
      const out = await r.json().catch(() => ({}));
      if (!r.ok || !out.ok) throw new Error(out.error || out.message || ('HTTP ' + r.status));
      const nextItem = out.data?.item || out.item;
      if (nextItem) replaceCachedWardrobeItem(nextItem);
      await openLightbox(nextItem || item, 'turntable');
      setLbStatus('✓ 360° 环拍视频生成完毕，已自动存盘并同步 CDN！');
    } catch (e) {
      setLbStatus('生成失败：' + e.message, true);
      Array.from(lbActions?.querySelectorAll('button') || []).forEach(b => { b.disabled = false; });
    }
  }

  async function uploadRaw3dBinary(item, file, endpointKind) {
    const isVideo = endpointKind === 'turntable';
    if (!file) return;
    if (file.size > 40 * 1024 * 1024) {
      setLbStatus('文件超过 40MB 上限，请压缩后再上传', true);
      return;
    }
    const route = isVideo
      ? '/api/companions/' + companionId + '/wardrobe/' + item.id + '/turntable-upload'
      : '/api/companions/' + companionId + '/wardrobe/' + item.id + '/model-3d';
    const isSplat = /\.splat$/i.test(file.name || '');
    setLbStatus(isVideo ? '正在上传 360° 视频并同步 CDN…' : (isSplat ? '正在上传 3DGS (.splat) 点云模型并同步 CDN…' : '正在上传 .glb 3D 模型并同步 CDN…'));
    Array.from(lbActions?.querySelectorAll('button') || []).forEach(b => { b.disabled = true; });
    try {
      const r = await fetch(route, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': file.type || (isVideo ? 'video/mp4' : (isSplat ? 'application/octet-stream' : 'model/gltf-binary')),
          'X-File-Name': encodeURIComponent(file.name || ''),
        },
        body: file,
      });
      const out = await r.json().catch(() => ({}));
      if (!r.ok || !out.ok) throw new Error(out.error || out.message || ('HTTP ' + r.status));
      const nextItem = out.data?.item || out.item;
      if (nextItem) replaceCachedWardrobeItem(nextItem);
      await openLightbox(nextItem || item, endpointKind);
      setLbStatus(
        isVideo
          ? '✓ 360° 环拍视频已上线！'
          : (isSplat ? '✓ 3DGS (.splat) 真人高颜值 3D 模型已上线，支持上下左右任意角度拖拽与缩放！' : '✓ 3D 模型 (.glb) 已上线，试试拖拽旋转和滚轮缩放吧！'),
      );
    } catch (e) {
      setLbStatus('上传失败：' + e.message, true);
      Array.from(lbActions?.querySelectorAll('button') || []).forEach(b => { b.disabled = false; });
    }
  }

  async function delete3dAsset(item, kind) {
    setLbStatus('正在移除…');
    try {
      const r = await fetch('/api/companions/' + companionId + '/wardrobe/' + item.id + '/3d-asset?kind=' + encodeURIComponent(kind), {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + token },
      });
      const out = await r.json().catch(() => ({}));
      if (!r.ok || !out.ok) throw new Error(out.error || out.message || ('HTTP ' + r.status));
      const nextItem = out.data?.item || out.item;
      if (nextItem) replaceCachedWardrobeItem(nextItem);
      await openLightbox(nextItem || item, kind);
      setLbStatus('已移除当前 3D 展示资产');
    } catch (e) {
      setLbStatus('移除失败：' + e.message, true);
    }
  }

  lbVideoFile?.addEventListener('change', (ev) => {
    const f = ev.currentTarget.files?.[0];
    ev.currentTarget.value = '';
    if (f && activeLightboxItem) uploadRaw3dBinary(activeLightboxItem, f, 'turntable');
  });

  lbGlbFile?.addEventListener('change', (ev) => {
    const f = ev.currentTarget.files?.[0];
    ev.currentTarget.value = '';
    if (f && activeLightboxItem) uploadRaw3dBinary(activeLightboxItem, f, 'model3d');
  });

  async function openLightbox(it, initialKind) {
    if (!lightboxEl || !lbImg) return;
    activeLightboxItem = it;
    const hasTryon = !!(it.tryon_public_url || it.tryon_image_path);
    const hasSource = !!(it.source_public_url || it.source_image_path || it.preset_id);
    const hasTurntable = !!(it.turntable_public_url || it.turntable_video_path);
    const hasModel3d = !!(it.model_3d_public_url || it.model_3d_path);

    let activeKind = initialKind || (hasTryon ? 'tryon' : hasSource ? 'source' : 'turntable');
    if (activeKind === 'tryon' && !hasTryon) activeKind = hasSource ? 'source' : 'turntable';
    if (activeKind === 'source' && !hasSource) activeKind = hasTryon ? 'tryon' : 'turntable';

    lbTitle.textContent = it.name;
    lbMeta.textContent = [
      SLOT_TEXT[it.slot] || it.category,
      it.color,
      '穿戴 ' + Number(it.wear_count || 0) + ' 次',
      it.gifted_note ? '· ' + it.gifted_note : '',
    ].filter(Boolean).join(' · ');

    const cap = await load3dCapabilities();

    function appendActionBtn(label, cls, onClick, title = '') {
      if (!lbActions) return;
      lbActions.classList.remove('hidden');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wardrobe-lb-act-btn ' + (cls || '');
      btn.textContent = label;
      if (title) btn.title = title;
      btn.addEventListener('click', onClick);
      lbActions.appendChild(btn);
    }

    async function showKind(kind) {
      activeLightboxKind = kind;
      resetLightboxStages();
      Array.from(lbTabs.querySelectorAll('button')).forEach(b => {
        const on = b.dataset.kind === kind;
        b.className = on
          ? 'text-[11px] font-semibold px-3 py-1 rounded-full bg-sakura-deep text-white'
          : 'text-[11px] font-semibold px-3 py-1 rounded-full bg-white/10 text-white/80 hover:bg-white/20';
      });

      if (kind === 'tryon' || kind === 'source') {
        const url = itemImageUrl(it, kind);
        const proxy = itemImageUrl(it, kind, { forceProxy: true });
        let finalUrl = await fetchAuthedBlobUrl(url);
        if (!finalUrl && proxy && proxy !== url) finalUrl = await fetchAuthedBlobUrl(proxy);
        if (finalUrl) {
          lbImg.onerror = async () => {
            if (proxy && lbImg.src !== proxy) {
              const fb = await fetchAuthedBlobUrl(proxy);
              if (fb) lbImg.src = fb;
            }
          };
          lbImg.src = finalUrl;
          lbImg.classList.remove('hidden');
        }
        return;
      }

      if (kind === 'turntable') {
        if (hasTurntable && lbVideo && lbVideoWrap) {
          lbVideoWrap.classList.remove('hidden');
          lbVideoWrap.dataset.dragScrubActive = '1';
          if (lbVideoToggle) lbVideoToggle.textContent = '⏸ 暂停';
          const directUrl = itemImageUrl(it, 'turntable');
          const proxyUrl = itemImageUrl(it, 'turntable', { forceProxy: true });
          let fellBack = false;
          lbVideo.onerror = () => {
            if (fellBack || !proxyUrl) return;
            fellBack = true;
            fetchAuthedMediaBlobUrl(proxyUrl)
              .then(blobUrl => {
                lbVideo.src = blobUrl;
                lbVideo.play().catch(() => {});
              })
              .catch(e => setLbStatus(e.message, true));
          };
          if (/^https?:\/\//i.test(directUrl)) {
            lbVideo.src = directUrl;
            lbVideo.play().catch(() => {});
          } else {
            try {
              lbVideo.src = await fetchAuthedMediaBlobUrl(proxyUrl);
              lbVideo.play().catch(() => {});
            } catch (e) {
              setLbStatus(e.message, true);
            }
          }
          if (cap.veo_configured) {
            appendActionBtn('✨ Veo 重新生成 360°', '', () => handleVeoGenerate(it));
          }
          appendActionBtn('📤 替换 MP4/WebM 视频', '', () => lbVideoFile?.click(), '可上传 Google Flow 免费导出的 360° 环拍视频');
          appendActionBtn('🗑 移除视频', 'is-danger', () => delete3dAsset(it, 'turntable'));
        } else {
          if (lbEmptyStage) lbEmptyStage.classList.remove('hidden');
          if (lbEmptyIcon) lbEmptyIcon.textContent = '🎬';
          if (lbEmptyTitle) lbEmptyTitle.textContent = '还没制作 360° 环拍动态展示';
          if (lbEmptyDesc) {
            lbEmptyDesc.textContent = cap.veo_configured
              ? '可用 Gemini Veo 一键把试穿照生成 360° 环拍短视频；也可以用 Google Flow 免费生成后直接上传 MP4，鼠标左右拖拽就能 360° 看穿搭！'
              : '用你的 Google AI Pro 会员在 Flow 免费生成一段 360° 旋转短视频导出 MP4 直接上传（或配置 Gemini API Key 后一键生成）即可左右拖拽旋转！';
          }
          if (cap.veo_configured) {
            appendActionBtn('✨ Veo 一键生成 360° 环拍', 'is-primary', () => handleVeoGenerate(it));
          } else {
            appendActionBtn('✨ Veo 生成（需先配 Gemini Key）', '', () => handleVeoGenerate(it));
          }
          appendActionBtn('📤 上传 Flow 360° MP4', cap.veo_configured ? '' : 'is-primary', () => lbVideoFile?.click());
          appendActionBtn('📋 复制 Flow 360° 提示词', '', () => copyFlowOrbitPrompt(it));
        }
        return;
      }

      if (kind === 'model3d') {
        if (hasModel3d && lbModelWrap && lbModelSlot) {
          const isSplat = isSplatModelItem(it);
          lbModelWrap.classList.remove('hidden');
          setLbStatus(isSplat ? '正在初始化 WebGL2 3DGS 点云引擎…' : '正在加载 3D 交互引擎…');
          try {
            const directUrl = itemImageUrl(it, 'model3d');
            const proxyUrl = itemImageUrl(it, 'model3d', { forceProxy: true });
            if (isSplat) {
              const [{ mountSplatViewer }, arrayBuf] = await Promise.all([
                ensureSplatViewerLoaded(),
                fetchAuthedMediaArrayBuffer(proxyUrl, {
                  publicUrl: /^https?:\/\//i.test(directUrl) ? directUrl : '',
                }),
              ]);
              if (activeLightboxKind !== 'model3d' || activeLightboxItem?.id !== it.id) return;
              const ctrl = mountSplatViewer(lbModelSlot, arrayBuf, { autoRotate: true, flipY: false });
              activeSplatController = ctrl;
              setLbStatus('✓ 已加载 3DGS 高斯点云（' + (ctrl.getSplatCount() / 1000).toFixed(1) + 'k splats），支持上下左右全向拖拽旋转与缩放');
              let autoSpin = true;
              if (lbModelAutoRotate) {
                lbModelAutoRotate.textContent = '⟳ 自动转: 开';
                lbModelAutoRotate.onclick = () => {
                  autoSpin = !autoSpin;
                  ctrl.setAutoRotate(autoSpin);
                  lbModelAutoRotate.textContent = autoSpin ? '⟳ 自动转: 开' : '⟳ 自动转: 关';
                };
              }
              if (lbModelFlipY) {
                lbModelFlipY.classList.remove('hidden');
                lbModelFlipY.onclick = () => ctrl.toggleFlipY();
              }
              if (lbModelReset) {
                lbModelReset.onclick = () => ctrl.resetCamera();
              }
            } else {
              await ensureModelViewerLoaded();
              const srcUrl = await fetchAuthedMediaBlobUrl(proxyUrl, {
                publicUrl: /^https?:\/\//i.test(directUrl) ? directUrl : '',
              });
              if (activeLightboxKind !== 'model3d' || activeLightboxItem?.id !== it.id) return;
              setLbStatus('');
              const mv = document.createElement('model-viewer');
              mv.className = 'wardrobe-model-viewer';
              mv.setAttribute('src', srcUrl);
              mv.setAttribute('alt', it.name + ' 3D 模型');
              mv.setAttribute('camera-controls', '');
              mv.setAttribute('auto-rotate', '');
              mv.setAttribute('auto-rotate-delay', '400');
              mv.setAttribute('shadow-intensity', '0.85');
              mv.setAttribute('exposure', '1.05');
              mv.setAttribute('environment-image', 'neutral');
              mv.setAttribute('touch-action', 'pan-y');
              lbModelSlot.innerHTML = '';
              lbModelSlot.appendChild(mv);

              let autoSpin = true;
              if (lbModelAutoRotate) {
                lbModelAutoRotate.textContent = '⟳ 自动转: 开';
                lbModelAutoRotate.onclick = () => {
                  autoSpin = !autoSpin;
                  if (autoSpin) mv.setAttribute('auto-rotate', '');
                  else mv.removeAttribute('auto-rotate');
                  lbModelAutoRotate.textContent = autoSpin ? '⟳ 自动转: 开' : '⟳ 自动转: 关';
                };
              }
              if (lbModelReset) {
                lbModelReset.onclick = () => {
                  mv.cameraOrbit = 'auto auto auto';
                  mv.fieldOfView = 'auto';
                };
              }
            }
          } catch (e) {
            setLbStatus('3D 模型加载失败：' + e.message, true);
          }
          appendActionBtn('📤 替换 .splat / .glb', '', () => lbGlbFile?.click());
          appendActionBtn('✨ Colab 3DGS 脚本（真人→.splat）', '', () => downloadColabNotebook('3dgs'));
          appendActionBtn('🗑 移除 3D', 'is-danger', () => delete3dAsset(it, 'model3d'));
        } else {
          if (lbEmptyStage) lbEmptyStage.classList.remove('hidden');
          if (lbEmptyIcon) lbEmptyIcon.textContent = '🧊';
          if (lbEmptyTitle) lbEmptyTitle.textContent = '还没挂载真人 3DGS (.splat) 或 .glb 模型';
          if (lbEmptyDesc) {
            lbEmptyDesc.textContent = '推荐路线 B：先复制提示词去 Google Flow 将试穿照生为 360° 视频，再在 Colab L4 运行 3DGS 脚本一键转出真人高颜值 .splat 模型，网页即可上下左右立体旋转！';
          }
          appendActionBtn('🧊 上传 3D (.splat / .glb)', 'is-primary', () => lbGlbFile?.click());
          appendActionBtn('✨ 下载 Colab 3DGS 脚本', '', () => downloadColabNotebook('3dgs'));
          appendActionBtn('📋 复制 Flow 360° 提示词', '', () => copyFlowOrbitPrompt(it));
          appendActionBtn('📓 单品 .glb 脚本', '', () => downloadColabNotebook('glb'));
        }
      }
    }

    lbTabs.innerHTML = '';
    const tabDefs = [];
    if (hasTryon) tabDefs.push({ kind: 'tryon', label: '✨ 试穿照' });
    if (hasSource) tabDefs.push({ kind: 'source', label: '🛍️ 原图' });
    tabDefs.push({ kind: 'turntable', label: hasTurntable ? '🎬 360° 环拍 ✓' : '🎬 360° 环拍' });
    tabDefs.push({ kind: 'model3d', label: hasModel3d ? '🧊 3D 模型 ✓' : '🧊 3D 模型' });

    for (const def of tabDefs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.kind = def.kind;
      btn.textContent = def.label;
      btn.addEventListener('click', () => showKind(def.kind));
      lbTabs.appendChild(btn);
    }

    lightboxEl.classList.remove('hidden');
    await showKind(activeKind);
  }

  lbClose?.addEventListener('click', closeLightbox);
  lightboxEl?.addEventListener('click', (e) => { if (e.target === lightboxEl) closeLightbox(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && lightboxEl && !lightboxEl.classList.contains('hidden')) {
      closeLightbox();
    }
  });

  async function loadRefStatus() {
    if (!companionId || !refStatus) return;
    try {
      const r = await fetch('/api/companions/' + companionId + '/visual-identity/status', {
        headers: { Authorization: 'Bearer ' + token },
      });
      const d = await r.json();
      if (r.ok && d.ok && d.data) {
        refDot?.classList.toggle('is-locked', !!d.data.locked);
        refStatus.textContent = d.data.locked
          ? '已锁脸（' + d.data.reference_count + ' 张定妆照）'
          : '未上传人物定妆参考图';
      }
    } catch { /* ignore */ }
  }

  function renderOotdStage(items) {
    if (!ootdEl) return;
    const wearing = items.filter(it => it.status === 'wearing');
    if (!wearing.length) {
      ootdEl.classList.add('hidden');
      ootdEl.innerHTML = '';
      return;
    }
    const hero = wearing.find(it => it.tryon_image_path) || wearing.find(it => it.source_image_path) || wearing[0];
    const heroKind = hero.tryon_image_path ? 'tryon' : 'source';
    ootdEl.classList.remove('hidden');
    ootdEl.innerHTML =
      '<div class="wardrobe-ootd-thumb" data-role="ootd-thumb">' +
        '<img data-role="ootd-img" class="hidden" alt="今日上身" />' +
      '</div>' +
      '<div class="min-w-0 flex-1 space-y-1.5">' +
        '<div class="flex items-center justify-between gap-2 flex-wrap">' +
          '<div class="flex items-center gap-1.5">' +
            '<span class="text-[11px] font-bold text-sakura-deep">✨ 今日上身展示台</span>' +
            '<span class="text-[10.5px] text-mute">共 ' + wearing.length + ' 件（不同部位可自由叠穿）</span>' +
          '</div>' +
          '<div class="flex items-center gap-1.5 flex-wrap">' +
            '<button type="button" data-act="save-set" class="text-[11px] font-semibold text-sakura-deep bg-white/90 dark:bg-white/10 border border-sakura/40 rounded-full px-3 py-1 hover:border-sakura-deep transition-all">' +
              '💾 保存为套装' +
            '</button>' +
            '<button type="button" data-act="outfit-tryon" class="text-[11px] font-semibold text-white bg-gradient-to-r from-sakura to-sakura-deep rounded-full px-3 py-1 hover:shadow-sakura transition-all">' +
              (wearing.length > 1 ? '✨ 拍整套叠穿大片' : '📸 拍今日穿搭照') +
            '</button>' +
          '</div>' +
        '</div>' +
        '<div class="flex flex-wrap gap-1.5">' +
          wearing.map(it =>
            '<span class="text-[11px] font-medium px-2 py-0.5 rounded-full bg-white/85 border border-sakura/35 text-ink">' +
              escHtml((SLOT_EMOJI[it.slot] || '👗') + ' ' + (SLOT_TEXT[it.slot] || it.category) + ' · ' + it.name) +
            '</span>'
          ).join('') +
        '</div>' +
        (cachedStylistNote?.note
          ? '<div class="text-[11px] text-ink/85 bg-white/65 dark:bg-white/10 rounded-xl px-2.5 py-1.5 border border-sakura/25 leading-snug">' +
              '<span class="font-bold text-sakura-deep">👑 主理人搭配笔记：</span>' +
              escHtml(cachedStylistNote.note) +
              (cachedStylistNote.poseLabel ? ' <span class="text-[10px] text-mute">（自选姿势：' + escHtml(cachedStylistNote.poseLabel) + '）</span>' : '') +
            '</div>'
          : '') +
      '</div>';
    const imgEl = ootdEl.querySelector('img[data-role="ootd-img"]');
    const thumbBox = ootdEl.querySelector('[data-role="ootd-thumb"]');
    const heroUrl = itemImageUrl(hero, heroKind);
    if (imgEl && heroUrl) {
      fetchAuthedBlobUrl(heroUrl).then(blobUrl => {
        if (blobUrl) { imgEl.src = blobUrl; imgEl.classList.remove('hidden'); }
      });
      thumbBox?.addEventListener('click', () => openLightbox(hero, heroKind));
    }
    ootdEl.querySelector('[data-act="save-set"]')?.addEventListener('click', () => {
      openSetBuilder({ prefillWearing: true });
      setComposerEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    ootdEl.querySelector('[data-act="outfit-tryon"]')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.textContent = '合拍中…';
      const activePose = (catalogCache?.soloPoses || []).find(p => p.id === selectedSoloPoseId);
      const activeExpr = (catalogCache?.expressions || []).find(e => e.id === selectedExpressionId);
      const poseTip = activePose ? ' · 姿势「' + activePose.label + '」' : '';
      const exprTip = activeExpr ? ' · 表情「' + activeExpr.label + '」' : '';
      msgEl.textContent = '正在锁定人物定妆照并合成「' + wearing.map(i => i.name).join(' + ') + '」叠穿大片' + poseTip + exprTip + '（约 30-90 秒）…';
      try {
        const resp = await fetch('/api/companions/' + companionId + '/wardrobe/outfit-tryon', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            item_ids: wearing.map(i => i.id),
            pose_id: selectedSoloPoseId || undefined,
            expression_id: selectedExpressionId || undefined,
          }),
        });
        const out = await resp.json().catch(() => ({}));
        if (!resp.ok || !out.ok) throw new Error(out.error || out.message || ('HTTP ' + resp.status));
        cellViewMode.set(wearing[0].id, 'tryon');
        msgEl.textContent = '✓ 整套叠穿大片' + poseTip + exprTip + '已生成并上架展柜！';
        await loadWardrobe();
      } catch (e) {
        msgEl.textContent = '叠穿合拍失败：' + e.message;
        btn.disabled = false;
        btn.textContent = wearing.length > 1 ? '✨ 拍整套叠穿大片' : '📸 拍今日穿搭照';
      }
    });
  }

  function buildPosePreviewCard(p, isActive, kind, onPick, onDelete) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pose-card' + (kind === 'couple' ? ' is-couple' : '') + (isActive ? ' is-active' : '');
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', isActive ? 'true' : 'false');
    btn.title = p.descZh || p.tag || p.label;
    const previewHtml = p.previewUrl
      ? '<img data-role="pose-img" alt="' + escHtml(p.label) + '" loading="lazy" decoding="async" ' + (p.authRequired ? 'class="hidden"' : 'src="' + escHtml(p.previewUrl) + '"') + ' />'
      : (typeof window.renderPosePreviewSvg === 'function'
          ? window.renderPosePreviewSvg(p.id, kind)
          : '<span class="text-[24px]">' + escHtml(p.emoji || '✨') + '</span>');
    const badge = p.framingLabel || p.tag || '';
    btn.innerHTML =
      '<div class="pose-card-stage">' +
        '<span class="pose-card-check" aria-hidden="true">✓</span>' +
        (p.isCustom ? '<span class="custom-asset-del" data-del-pose="' + escHtml(p.id) + '" title="' + escHtml(p.deleteTitle || '删除此自定义姿势') + '">×</span>' : '') +
        (badge ? '<span class="pose-card-badge">' + escHtml(badge) + '</span>' : '') +
        previewHtml +
      '</div>' +
      '<div class="pose-card-meta">' +
        '<div class="pose-card-name">' + escHtml(p.label) + '</div>' +
        '<div class="pose-card-tag">' + escHtml(p.tag || '') + '</div>' +
      '</div>';
    if (p.previewUrl && p.authRequired) {
      const imgEl = btn.querySelector('img[data-role="pose-img"]');
      fetchAuthedBlobUrl(p.previewUrl).then(blobUrl => {
        if (blobUrl && imgEl) { imgEl.src = blobUrl; imgEl.classList.remove('hidden'); }
      });
    }
    btn.querySelector('[data-del-pose]')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (typeof onDelete === 'function') onDelete(p);
    });
    btn.addEventListener('click', onPick);
    return btn;
  }

  function renderSummaryThumb(thumbEl, selectedItem, fallbackEmoji) {
    if (!thumbEl) return;
    if (!selectedItem || !selectedItem.previewUrl) {
      thumbEl.innerHTML = escHtml(selectedItem?.emoji || fallbackEmoji || '🎲');
      return;
    }
    const imgEl = document.createElement('img');
    imgEl.alt = selectedItem.label || '';
    imgEl.loading = 'lazy';
    imgEl.decoding = 'async';
    thumbEl.innerHTML = '';
    thumbEl.appendChild(imgEl);
    if (selectedItem.authRequired) {
      fetchAuthedBlobUrl(selectedItem.previewUrl).then(blobUrl => {
        if (blobUrl && imgEl.isConnected) imgEl.src = blobUrl;
        else if (imgEl.isConnected) thumbEl.innerHTML = escHtml(selectedItem.emoji || fallbackEmoji || '✨');
      });
    } else {
      imgEl.src = selectedItem.previewUrl;
    }
  }
  window.__renderAssetSummaryThumb = renderSummaryThumb;
  window.__fetchAuthedBlobUrl = fetchAuthedBlobUrl;

  const assetGalleryState = {
    mode: '',
    primary: 'all',
    subTag: 'all',
    query: '',
    visibleLimit: GALLERY_PAGE_SIZE,
    config: null,
  };

  function closeAssetGalleryModal() {
    assetGalleryModalEl?.classList.add('hidden');
  }

  function renderAssetGalleryGrid() {
    if (!assetGalleryModalEl || !galleryModalGridEl || !assetGalleryState.config) return;
    const cfg = assetGalleryState.config;
    const allItems = cfg.getItems() || [];
    const selectedId = cfg.getSelectedId() || '';

    const primaryBuckets = [{ key: 'all', label: '全部 (' + allItems.length + ')', match: () => true }];
    if (cfg.mode === 'expression') {
      const emoCounts = new Map();
      for (const exprItem of allItems) {
        const emo = exprItem.emotion || '开心';
        emoCounts.set(emo, (emoCounts.get(emo) || 0) + 1);
      }
      for (const [emo, cnt] of emoCounts.entries()) {
        primaryBuckets.push({
          key: 'emo:' + emo,
          label: emo + ' (' + cnt + ')',
          match: exprItem => (exprItem.emotion || '开心') === emo,
        });
      }
    } else {
      const customCount = allItems.filter(poseItem => poseItem.isCustom).length;
      const builtinCount = allItems.length - customCount;
      if (customCount > 0 && builtinCount > 0) {
        primaryBuckets.push({
          key: 'origin:custom',
          label: '实图/3D (' + customCount + ')',
          match: poseItem => Boolean(poseItem.isCustom),
        });
        primaryBuckets.push({
          key: 'origin:builtin',
          label: '基础内置 (' + builtinCount + ')',
          match: poseItem => !poseItem.isCustom,
        });
      }
      const frameCounts = new Map();
      for (const poseItem of allItems) {
        const frame = String(poseItem.framingLabel || '').trim();
        if (!frame) continue;
        frameCounts.set(frame, (frameCounts.get(frame) || 0) + 1);
      }
      for (const [frame, cnt] of frameCounts.entries()) {
        primaryBuckets.push({
          key: 'frame:' + frame,
          label: frame + ' (' + cnt + ')',
          match: poseItem => String(poseItem.framingLabel || '').trim() === frame,
        });
      }
    }
    if (!primaryBuckets.some(tab => tab.key === assetGalleryState.primary)) {
      assetGalleryState.primary = 'all';
    }
    if (galleryPrimaryTabsEl) {
      galleryPrimaryTabsEl.innerHTML = '';
      for (const tab of primaryBuckets) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'preset-filter-btn' + (assetGalleryState.primary === tab.key ? ' is-active' : '');
        btn.textContent = tab.label;
        btn.addEventListener('click', () => {
          assetGalleryState.primary = tab.key;
          assetGalleryState.subTag = 'all';
          assetGalleryState.visibleLimit = GALLERY_PAGE_SIZE;
          renderAssetGalleryGrid();
        });
        galleryPrimaryTabsEl.appendChild(btn);
      }
    }

    const activeBucket = primaryBuckets.find(tab => tab.key === assetGalleryState.primary) || primaryBuckets[0];
    const primaryFiltered = allItems.filter(activeBucket.match);

    const subTagCounts = new Map();
    for (const item of primaryFiltered) {
      const rawTag = cfg.mode === 'expression'
        ? String(item.intensity || item.framingLabel || '').trim()
        : String(item.tag || '').replace(/^PoseWear\s*[·・-]\s*/i, '').trim();
      if (rawTag && rawTag !== '心情匹配') {
        subTagCounts.set(rawTag, (subTagCounts.get(rawTag) || 0) + 1);
      }
    }
    if (gallerySubFilterEl) {
      if (subTagCounts.size > 1) {
        const sortedTags = [...subTagCounts.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'))
          .slice(0, 60);
        if (assetGalleryState.subTag !== 'all' && !sortedTags.some(([tagName]) => tagName === assetGalleryState.subTag)) {
          assetGalleryState.subTag = 'all';
        }
        gallerySubFilterEl.innerHTML = '<option value="all">全部细分标签 (' + primaryFiltered.length + ')</option>' +
          sortedTags.map(([tagName, cnt]) =>
            '<option value="' + escHtml(tagName) + '"' + (assetGalleryState.subTag === tagName ? ' selected' : '') + '>' + escHtml(tagName + ' (' + cnt + ')') + '</option>'
          ).join('');
        gallerySubFilterEl.classList.remove('hidden');
      } else {
        assetGalleryState.subTag = 'all';
        gallerySubFilterEl.classList.add('hidden');
      }
    }

    let filtered = primaryFiltered;
    if (assetGalleryState.subTag !== 'all') {
      filtered = filtered.filter(item => {
        const rawTag = cfg.mode === 'expression'
          ? String(item.intensity || item.framingLabel || '').trim()
          : String(item.tag || '').replace(/^PoseWear\s*[·・-]\s*/i, '').trim();
        return rawTag === assetGalleryState.subTag;
      });
    }

    const q = assetGalleryState.query.trim().toLowerCase();
    if (q) {
      const tokens = q.split(/\s+/).filter(Boolean);
      filtered = filtered.filter(item => {
        const haystack = [
          item.label,
          item.tag,
          item.framingLabel,
          item.descZh,
          item.emotion,
          item.intensity,
          item.id,
        ].filter(Boolean).join(' ').toLowerCase();
        return tokens.every(tok => haystack.includes(tok));
      });
    }

    const showAutoCard = !q && assetGalleryState.primary === 'all' && assetGalleryState.subTag === 'all';
    const paged = filtered.slice(0, assetGalleryState.visibleLimit);
    if (galleryCountInfoEl) {
      galleryCountInfoEl.textContent = filtered.length
        ? '已显示 ' + paged.length + ' / ' + filtered.length + ' 项'
        : '无匹配结果';
    }

    galleryModalGridEl.innerHTML = '';
    if (!filtered.length && !showAutoCard) {
      galleryModalGridEl.innerHTML = '<div class="col-span-full text-center text-[12px] text-mute py-10">没有找到匹配的卡片，换个关键词或切换上方分类试试～</div>';
    } else {
      const cardKind = cfg.mode === 'expression' ? 'expression' : (cfg.mode === 'couple_pose' ? 'couple' : 'solo');
      if (showAutoCard && cfg.autoOption) {
        galleryModalGridEl.appendChild(buildPosePreviewCard(cfg.autoOption, selectedId === '', cardKind, () => {
          cfg.onSelect('');
          closeAssetGalleryModal();
        }));
      }
      for (const rawItem of paged) {
        const itemObj = cfg.mode === 'expression'
          ? { emoji: '😊', deleteTitle: '删除此表情参考', ...rawItem }
          : rawItem;
        galleryModalGridEl.appendChild(buildPosePreviewCard(itemObj, selectedId === itemObj.id, cardKind, () => {
          cfg.onSelect(itemObj.id);
          closeAssetGalleryModal();
        }, cfg.onDelete));
      }
    }

    if (galleryLoadMoreWrapEl && galleryLoadMoreBtn) {
      const remaining = filtered.length - paged.length;
      if (remaining > 0) {
        galleryLoadMoreWrapEl.classList.remove('hidden');
        galleryLoadMoreBtn.textContent = '展开更多（还剩 ' + remaining + ' 项）';
      } else {
        galleryLoadMoreWrapEl.classList.add('hidden');
      }
    }
  }

  function openAssetGalleryModal(config) {
    if (!assetGalleryModalEl || !config) return;
    assetGalleryState.mode = config.mode || 'solo_pose';
    assetGalleryState.primary = 'all';
    assetGalleryState.subTag = 'all';
    assetGalleryState.query = '';
    assetGalleryState.visibleLimit = GALLERY_PAGE_SIZE;
    assetGalleryState.config = config;
    if (galleryTitleEl) galleryTitleEl.textContent = config.title || '挑选参考素材';
    if (gallerySubtitleEl) gallerySubtitleEl.textContent = config.subtitle || '点击任意卡片立即选用';
    if (galleryAutoBtn) galleryAutoBtn.textContent = config.autoLabel || '🎲 恢复随机自然';
    if (galleryUploadWrapEl) galleryUploadWrapEl.htmlFor = config.uploadInputId || 'input-upload-solo-pose';
    if (galleryUploadLabelEl) galleryUploadLabelEl.textContent = config.uploadLabel || '＋ 上传参考图';
    if (gallerySearchInputEl) gallerySearchInputEl.value = '';
    if (galleryClearSearchBtn) galleryClearSearchBtn.classList.add('hidden');
    assetGalleryModalEl.classList.remove('hidden');
    renderAssetGalleryGrid();
  }
  window.__openAssetGalleryModal = openAssetGalleryModal;
  window.__refreshAssetGalleryModal = (mode) => {
    if (!assetGalleryModalEl || assetGalleryModalEl.classList.contains('hidden')) return;
    if (!mode || assetGalleryState.mode === mode) renderAssetGalleryGrid();
  };

  galleryCloseBtn?.addEventListener('click', closeAssetGalleryModal);
  assetGalleryModalEl?.addEventListener('click', (ev) => {
    if (ev.target === assetGalleryModalEl) closeAssetGalleryModal();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && assetGalleryModalEl && !assetGalleryModalEl.classList.contains('hidden')) {
      closeAssetGalleryModal();
    }
  });
  galleryAutoBtn?.addEventListener('click', () => {
    if (assetGalleryState.config?.onSelect) assetGalleryState.config.onSelect('');
    closeAssetGalleryModal();
  });
  gallerySearchInputEl?.addEventListener('input', () => {
    assetGalleryState.query = gallerySearchInputEl.value || '';
    assetGalleryState.visibleLimit = GALLERY_PAGE_SIZE;
    galleryClearSearchBtn?.classList.toggle('hidden', !assetGalleryState.query);
    renderAssetGalleryGrid();
  });
  galleryClearSearchBtn?.addEventListener('click', () => {
    if (gallerySearchInputEl) gallerySearchInputEl.value = '';
    assetGalleryState.query = '';
    assetGalleryState.visibleLimit = GALLERY_PAGE_SIZE;
    galleryClearSearchBtn.classList.add('hidden');
    renderAssetGalleryGrid();
  });
  gallerySubFilterEl?.addEventListener('change', () => {
    assetGalleryState.subTag = gallerySubFilterEl.value || 'all';
    assetGalleryState.visibleLimit = GALLERY_PAGE_SIZE;
    renderAssetGalleryGrid();
  });
  galleryLoadMoreBtn?.addEventListener('click', () => {
    assetGalleryState.visibleLimit += GALLERY_PAGE_SIZE;
    renderAssetGalleryGrid();
  });

  function renderSoloPoseBar() {
    const poses = catalogCache?.soloPoses || [];
    const selected = poses.find(p => p.id === selectedSoloPoseId) || null;
    if (soloPoseCountBadgeEl) {
      soloPoseCountBadgeEl.textContent = poses.length ? poses.length + ' 款' : '';
    }
    if (poseHintEl) {
      poseHintEl.textContent = selected
        ? '已选「' + selected.label + '」· ' + (selected.descZh || selected.tag)
        : '当前：随机自然（按心情与穿搭款式自动发挥）';
    }
    renderSummaryThumb(poseSummaryThumbEl, selected, '🎲');
    if (poseBarEl) poseBarEl.innerHTML = '';
    window.__refreshAssetGalleryModal?.('solo_pose');
  }

  async function deleteSoloPoseItem(target) {
    try {
      const r = await fetch('/api/wardrobe/catalog/poses/' + encodeURIComponent(target.id), {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + token },
      });
      if (r.ok) {
        if (selectedSoloPoseId === target.id) selectedSoloPoseId = '';
        msgEl.textContent = '已删除自定义姿势「' + target.label + '」';
        await window.__loadPoseOutfitCatalog(true);
        renderSoloPoseBar();
      }
    } catch (e) {
      msgEl.textContent = '删除失败：' + e.message;
    }
  }

  openSoloPoseBtn?.addEventListener('click', async () => {
    if (!catalogCache?.soloPoses) await window.__loadPoseOutfitCatalog();
    openAssetGalleryModal({
      mode: 'solo_pose',
      title: '✨ 挑选试穿姿势库（' + (catalogCache?.soloPoses?.length || 0) + ' 款）',
      subtitle: '支持按取景标签与关键词筛选，点击卡片立即应用到单品与套装试穿',
      autoLabel: '🎲 随机自然',
      uploadInputId: 'input-upload-solo-pose',
      uploadLabel: '＋ 上传姿势图',
      autoOption: { id: '', emoji: '🎲', label: '随机自然', tag: '自动适配', framingLabel: '自动', descZh: '根据当前心情与服装风格自动发挥自然姿势' },
      getItems: () => catalogCache?.soloPoses || [],
      getSelectedId: () => selectedSoloPoseId,
      onSelect: (id) => {
        selectedSoloPoseId = id;
        renderSoloPoseBar();
      },
      onDelete: deleteSoloPoseItem,
    });
  });
  resetSoloPoseBtn?.addEventListener('click', () => {
    selectedSoloPoseId = '';
    renderSoloPoseBar();
  });

  function renderExpressionBar() {
    const expressions = catalogCache?.expressions || [];
    const selected = expressions.find(expr => expr.id === selectedExpressionId) || null;
    if (exprCountBadgeEl) {
      exprCountBadgeEl.textContent = expressions.length ? expressions.length + ' 款' : '';
    }
    if (exprHintEl) {
      exprHintEl.textContent = selected
        ? '已选「' + selected.label + '」· ' + (selected.descZh || selected.tag)
        : (expressions.length
          ? '当前：随机自然（已接入 ' + expressions.length + ' 款表情，按心情自动匹配）'
          : '当前：随机自然（可上传表情参考图定制神态）');
    }
    renderSummaryThumb(exprSummaryThumbEl, selected ? { emoji: '😊', ...selected } : null, '🎲');
    if (exprBarEl) exprBarEl.innerHTML = '';
    if (exprCatsEl) exprCatsEl.innerHTML = '';
    window.__refreshAssetGalleryModal?.('expression');
  }

  async function deleteExpressionItem(target) {
    try {
      const r = await fetch('/api/wardrobe/catalog/expressions/' + encodeURIComponent(target.id), {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + token },
      });
      if (r.ok) {
        if (selectedExpressionId === target.id) selectedExpressionId = '';
        msgEl.textContent = '已删除表情参考「' + target.label + '」';
        await window.__loadPoseOutfitCatalog(true);
        renderExpressionBar();
      }
    } catch (e) {
      msgEl.textContent = '删除表情失败：' + e.message;
    }
  }

  openExprBtn?.addEventListener('click', async () => {
    if (!catalogCache?.expressions) await window.__loadPoseOutfitCatalog();
    openAssetGalleryModal({
      mode: 'expression',
      title: '😊 挑选试穿表情库（' + (catalogCache?.expressions?.length || 0) + ' 款）',
      subtitle: '支持按情绪分类、强度与关键词筛选，点击卡片立即选中神态',
      autoLabel: '🎲 随机自然',
      uploadInputId: 'input-upload-expression',
      uploadLabel: '＋ 上传表情图',
      autoOption: { id: '', emoji: '🎲', label: '随机自然', tag: '心情匹配', framingLabel: '自动', descZh: '按苏晴当前心情从 PoseWear 表情库自动抽选自然神态' },
      getItems: () => catalogCache?.expressions || [],
      getSelectedId: () => selectedExpressionId,
      onSelect: (id) => {
        selectedExpressionId = id;
        renderExpressionBar();
      },
      onDelete: deleteExpressionItem,
    });
  });
  resetExprBtn?.addEventListener('click', () => {
    selectedExpressionId = '';
    renderExpressionBar();
  });

  presetSearchInputEl?.addEventListener('input', () => {
    presetSearchQuery = presetSearchInputEl.value || '';
    presetClearSearchBtn?.classList.toggle('hidden', !presetSearchQuery);
    renderPresetDrawer();
  });
  presetClearSearchBtn?.addEventListener('click', () => {
    if (presetSearchInputEl) presetSearchInputEl.value = '';
    presetSearchQuery = '';
    presetClearSearchBtn.classList.add('hidden');
    renderPresetDrawer();
  });
  presetLoadMoreBtn?.addEventListener('click', () => {
    presetVisibleLimit += PRESET_PAGE_SIZE;
    renderPresetDrawer();
  });
  cabinetSearchInputEl?.addEventListener('input', () => {
    cabinetSearchQuery = cabinetSearchInputEl.value || '';
    cabinetClearSearchBtn?.classList.toggle('hidden', !cabinetSearchQuery);
    renderCabinet();
  });
  cabinetClearSearchBtn?.addEventListener('click', () => {
    if (cabinetSearchInputEl) cabinetSearchInputEl.value = '';
    cabinetSearchQuery = '';
    cabinetClearSearchBtn.classList.add('hidden');
    renderCabinet();
  });
  cabinetLoadMoreBtn?.addEventListener('click', () => {
    wardrobeVisibleLimit += WARDROBE_PAGE_SIZE;
    renderCabinet();
  });

  function findCabinetItemForPreset(preset) {
    if (!preset || !Array.isArray(cachedItems) || !cachedItems.length) return null;
    const pid = String(preset.id || '').trim();
    const pname = String(preset.name || '').trim();
    const pslot = String(preset.slot || '').trim();
    const pprompt = String(preset.visualPrompt || '').trim().slice(0, 500);
    return cachedItems.find(it => {
      if (!it || it.status === 'archived') return false;
      const itemPid = String(it.preset_id || '').trim();
      // 藏品已绑定 preset_id 时，严格只按 preset_id 精确匹配，绝不按名称模糊撞车
      if (itemPid) return Boolean(pid && itemPid === pid);
      // 迁移前的旧藏品（preset_id 为空）：必须 slot + name + visual_prompt 全一致
      return Boolean(
        pname && pslot && pprompt &&
        String(it.name || '').trim() === pname &&
        String(it.slot || '').trim() === pslot &&
        String(it.visual_prompt || '').trim().slice(0, 500) === pprompt
      );
    }) || null;
  }

  function syncSetComposerFromPicks() {
    const picked = [...setBuilderPickedIds]
      .map(id => cachedItems.find(it => Number(it.id) === Number(id)))
      .filter(Boolean);
    if (setPickedListEl) {
      if (!picked.length) {
        setPickedListEl.innerHTML = '<span class="text-mute">尚未选择单品：点击下方任意藏品卡片的「＋ 选入套装」，或点右上角「填入当前在穿」</span>';
      } else {
        setPickedListEl.innerHTML = picked.map(it =>
          '<span class="wardrobe-set-picked-chip">' +
            escHtml((SLOT_EMOJI[it.slot] || '👗') + ' ' + it.name) +
            '<button type="button" data-unpick-id="' + it.id + '" title="移出本次组合">×</button>' +
          '</span>',
        ).join('');
        setPickedListEl.querySelectorAll('[data-unpick-id]').forEach(btn => {
          btn.addEventListener('click', () => {
            setBuilderPickedIds.delete(Number(btn.dataset.unpickId));
            syncSetComposerFromPicks();
            renderCabinet();
          });
        });
      }
    }
    if (picked.length && setNameInputEl && setNameInputEl.dataset.userEdited !== '1') {
      setNameInputEl.value = picked.slice(0, 3).map(i => i.name).join(' + ').slice(0, 56);
    }
    if (picked.length && setSeasonSelEl) {
      const specificSeason = picked.map(i => i.season_group).find(s => s && s !== 'all_season');
      setSeasonSelEl.value = specificSeason || 'all_season';
    }
    if (picked.length && setOccasionSelEl) {
      setOccasionSelEl.value = picked.some(i => i.occasion === 'formal')
        ? 'formal'
        : picked.some(i => i.occasion === 'home') ? 'home' : 'daily';
    }
  }

  function openSetBuilder({ prefillWearing = false } = {}) {
    setBuilderOpen = true;
    if (prefillWearing || setBuilderPickedIds.size === 0) {
      const wearing = cachedItems.filter(it => it.status === 'wearing');
      if (prefillWearing) setBuilderPickedIds.clear();
      for (const w of wearing) setBuilderPickedIds.add(w.id);
    }
    if (setNameInputEl) delete setNameInputEl.dataset.userEdited;
    if (activeShelf === 'sets') activeShelf = 'all';
    setComposerEl?.classList.remove('hidden');
    syncSetComposerFromPicks();
    renderCabinet();
    setNameInputEl?.focus();
  }

  function updatePresetBatchBar() {
    const count = selectedPresetIds.size;
    if (presetBatchCountEl) {
      presetBatchCountEl.textContent = count > 0
        ? '已选 ' + count + ' 件灵感单品'
        : '点选卡片左上角可多选批量入柜';
    }
    if (presetClearPicksBtn) presetClearPicksBtn.classList.toggle('hidden', count === 0);
    if (presetBatchOwnedBtn) presetBatchOwnedBtn.disabled = count === 0;
    if (presetBatchSetBtn) presetBatchSetBtn.disabled = count === 0;
  }

  function renderPresetDrawer() {
    if (!presetGridEl || !presetFiltersEl || !catalogCache?.outfitPresets) return;
    if (storageBadgeEl) {
      const st = catalogCache.storage || {};
      storageBadgeEl.textContent = st.driver === 'r2'
        ? '☁️ Cloudflare R2 · ' + (st.bucket || '已连接')
        : '💾 本地存储（配置 R2 即可自动上云）';
    }
    const presets = catalogCache.outfitPresets;
    if (presetSeasonBarEl) {
      presetSeasonBarEl.innerHTML = '';
      for (const seg of SEASONS) {
        const count = seg.key === 'all'
          ? presets.length
          : presets.filter(p => (p.seasonGroup || 'all_season') === seg.key).length;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'wardrobe-season-tab'
          + (activePresetSeason === seg.key ? ' active' : '')
          + (seg.key !== 'all' && count === 0 ? ' is-empty' : '');
        btn.textContent = seg.label + ' ' + count;
        btn.addEventListener('click', () => {
          activePresetSeason = seg.key;
          renderPresetDrawer();
        });
        presetSeasonBarEl.appendChild(btn);
      }
    }

    const seasonPresets = activePresetSeason === 'all'
      ? presets
      : presets.filter(p => (p.seasonGroup || 'all_season') === activePresetSeason);

    const filterTabs = [
      { key: 'all', label: '全部 (' + seasonPresets.length + ')' },
      { key: 'full_outfit', label: '✨ 整套 (' + seasonPresets.filter(p => p.slot === 'full_outfit').length + ')' },
      { key: 'outerwear', label: '🧥 外套 (' + seasonPresets.filter(p => p.slot === 'outerwear').length + ')' },
      { key: 'top', label: '👚 上衣 (' + seasonPresets.filter(p => p.slot === 'top').length + ')' },
      { key: 'bottom', label: '👖 下装 (' + seasonPresets.filter(p => p.slot === 'bottom').length + ')' },
      { key: 'dress', label: '👗 连衣裙 (' + seasonPresets.filter(p => p.slot === 'dress').length + ')' },
      { key: 'shoes', label: '👟 鞋袜 (' + seasonPresets.filter(p => p.slot === 'shoes').length + ')' },
      { key: 'bag', label: '👜 包包 (' + seasonPresets.filter(p => p.slot === 'bag').length + ')' },
      { key: 'accessory', label: '🎀 配饰 (' + seasonPresets.filter(p => p.slot === 'accessory').length + ')' },
    ];
    presetFiltersEl.innerHTML = '';
    for (const tab of filterTabs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'preset-filter-btn' + (activePresetSlot === tab.key ? ' is-active' : '');
      btn.textContent = tab.label;
      btn.addEventListener('click', () => {
        activePresetSlot = tab.key;
        renderPresetDrawer();
      });
      presetFiltersEl.appendChild(btn);
    }

    const slotVisible = activePresetSlot === 'all'
      ? seasonPresets
      : seasonPresets.filter(p => p.slot === activePresetSlot);
    const presetQuery = presetSearchQuery.trim().toLowerCase();
    const presetTokens = presetQuery ? presetQuery.split(/\s+/).filter(Boolean) : [];
    const visible = presetTokens.length
      ? slotVisible.filter(p => {
          const text = [p.name, p.category, p.color, p.material, p.styleTags, p.visualPrompt, p.id].filter(Boolean).join(' ').toLowerCase();
          return presetTokens.every(tok => text.includes(tok));
        })
      : slotVisible;
    const presetSig = activePresetSeason + '|' + activePresetSlot + '|' + presetQuery;
    if (presetSig !== lastPresetFilterSig) {
      presetVisibleLimit = PRESET_PAGE_SIZE;
      lastPresetFilterSig = presetSig;
    }
    const pagedPresets = visible.slice(0, presetVisibleLimit);
    lastVisiblePresetIds = pagedPresets.map(p => p.id);

    presetGridEl.innerHTML = '';
    if (!visible.length) {
      presetGridEl.innerHTML = '<div class="col-span-full text-center text-[11px] text-mute py-6">当前季节/部位或搜索词下暂无灵感单品，换个筛选条件试试～</div>';
      if (presetResultHintEl) presetResultHintEl.textContent = '0 / ' + presets.length;
      if (presetMoreWrapEl) presetMoreWrapEl.classList.add('hidden');
      updatePresetBatchBar();
      return;
    }
    if (presetResultHintEl) {
      presetResultHintEl.textContent = '已展示 ' + pagedPresets.length + ' / ' + visible.length + ' 套';
    }
    if (presetMoreWrapEl && presetLoadMoreBtn) {
      const remaining = visible.length - pagedPresets.length;
      if (remaining > 0) {
        presetMoreWrapEl.classList.remove('hidden');
        presetLoadMoreBtn.textContent = '显示更多灵感服装（还剩 ' + remaining + ' 套）';
      } else {
        presetMoreWrapEl.classList.add('hidden');
      }
    }
    for (const p of pagedPresets) {
      const card = document.createElement('div');
      const isPicked = selectedPresetIds.has(p.id);
      card.className = 'preset-card' + (isPicked ? ' is-selected' : '');
      const garmentVisual = p.previewUrl
        ? '<img data-role="preset-img" alt="' + escHtml(p.name) + '" loading="lazy" decoding="async" ' + (p.authRequired ? 'class="hidden"' : 'src="' + escHtml(p.previewUrl) + '"') + ' />'
        : (typeof window.renderOutfitPresetSvg === 'function'
            ? window.renderOutfitPresetSvg(p.id, p.slot)
            : '<span class="text-[30px]">' + escHtml(p.emoji || '👗') + '</span>');
      const slotBadgeText = (p.isCustom && p.extractedMode === 'flatlay' ? '✨平铺 · ' : '') + (SLOT_TEXT[p.slot] || p.category);
      const seasonBadge = SEASON_TEXT[p.seasonGroup || 'all_season'] || SEASON_TEXT.all_season;
      const existingCabinetItem = findCabinetItemForPreset(p);
      const isInCabinet = Boolean(existingCabinetItem);
      const isWearingNow = existingCabinetItem?.status === 'wearing';
      card.innerHTML =
        '<div class="preset-stage">' +
          '<button type="button" data-act="preset-pick" class="preset-pick-btn" title="勾选加入批量入柜">' + (isPicked ? '✓' : '') + '</button>' +
          (p.isCustom ? '<button type="button" class="custom-asset-del" data-del-preset="' + escHtml(p.id) + '" title="删除此收藏预设">×</button>' : '') +
          '<span class="preset-stage-slot">' + escHtml(slotBadgeText) + '</span>' +
          '<span class="preset-swatch-dot" style="background:' + escHtml(p.swatch || '#FFF0F7') + '" title="' + escHtml(p.color || '') + '"></span>' +
          garmentVisual +
        '</div>' +
        '<div class="preset-body">' +
          '<div>' +
            '<div class="text-[11.5px] font-bold text-ink truncate" title="' + escHtml(p.name) + '">' + escHtml(p.name) + '</div>' +
            '<div class="text-[10px] text-mute truncate">' + escHtml(seasonBadge + (p.color ? ' · ' + p.color : '') + (p.material ? ' · ' + p.material : '')) + '</div>' +
          '</div>' +
          (p.descZh ? '<p class="preset-desc" title="' + escHtml(p.descZh) + '">' + escHtml(p.descZh) + '</p>' : '') +
          '<div class="flex flex-wrap gap-1">' +
            (p.styleTags || []).slice(0, 3).map(t => '<span class="preset-tag">' + escHtml(t) + '</span>').join('') +
          '</div>' +
          '<div class="flex items-center gap-1.5 mt-auto pt-1">' +
            (isWearingNow
              ? '<button type="button" disabled class="wardrobe-mini-btn is-wearing-now" title="苏晴正在穿这件，换其他款式或脱下后可再次选择">✨ 穿着中</button>'
              : '<button type="button" data-preset-status="wearing" class="wardrobe-mini-btn is-primary">👗 立即穿上</button>') +
            (isInCabinet
              ? '<button type="button" disabled class="wardrobe-mini-btn is-done" title="已收入玻璃展柜，从展柜移除后可重新收入">✓ 已入展柜</button>'
              : '<button type="button" data-preset-status="owned" class="wardrobe-mini-btn is-ghost">💎 收入展柜</button>') +
          '</div>' +
        '</div>';

      card.querySelector('[data-act="preset-pick"]')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const pickBtn = ev.currentTarget;
        if (selectedPresetIds.has(p.id)) {
          selectedPresetIds.delete(p.id);
          card.classList.remove('is-selected');
          pickBtn.textContent = '';
        } else {
          selectedPresetIds.add(p.id);
          card.classList.add('is-selected');
          pickBtn.textContent = '✓';
        }
        updatePresetBatchBar();
      });

      if (p.previewUrl && p.authRequired) {
        const imgEl = card.querySelector('img[data-role="preset-img"]');
        fetchAuthedBlobUrl(p.previewUrl).then(blobUrl => {
          if (blobUrl && imgEl) { imgEl.src = blobUrl; imgEl.classList.remove('hidden'); }
        });
      }

      card.querySelector('[data-del-preset]')?.addEventListener('click', async () => {
        try {
          const r = await fetch('/api/wardrobe/catalog/presets/' + encodeURIComponent(p.id), {
            method: 'DELETE',
            headers: { Authorization: 'Bearer ' + token },
          });
          if (r.ok) {
            msgEl.textContent = '已从服装灵感库移除「' + p.name + '」';
            await window.__loadPoseOutfitCatalog(true);
            renderPresetDrawer();
          }
        } catch (e) {
          msgEl.textContent = '移除失败：' + e.message;
        }
      });

      card.querySelectorAll('button[data-preset-status]').forEach(btn => {
        btn.addEventListener('click', async () => {
          if (!companionId) return;
          const st = btn.dataset.presetStatus || 'wearing';
          btn.disabled = true;
          const prevText = btn.textContent;
          btn.textContent = st === 'wearing' ? '换装中…' : '入柜中…';
          msgEl.textContent = st === 'wearing'
            ? '正在为她换上「' + p.name + '」…'
            : '正在将精选灵感「' + p.name + '」收入展示柜…';
          try {
            const resp = await fetch('/api/companions/' + companionId + '/wardrobe/preset', {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                preset_id: p.id,
                status: st,
                replace_wearing: st === 'wearing' ? true : undefined,
              }),
            });
            const d = await resp.json().catch(() => ({}));
            if (!resp.ok || !d.ok) throw new Error(d.error || d.message || ('HTTP ' + resp.status));
            const createdItem = d.data?.item || null;
            activeShelf = 'all';
            await loadWardrobe();

            if (st === 'wearing' && createdItem?.id) {
              const activePose = (catalogCache?.soloPoses || []).find(x => x.id === selectedSoloPoseId);
              const activeExpr = (catalogCache?.expressions || []).find(x => x.id === selectedExpressionId);
              const poseTip = activePose ? ' · 姿势「' + activePose.label + '」' : '';
              const exprTip = activeExpr ? ' · 表情「' + activeExpr.label + '」' : '';
              btn.textContent = '拍试穿中…';
              msgEl.textContent = '✓ 旧穿搭已自动脱下并换上「' + p.name + '」，正在自动拍摄试穿大片' + poseTip + exprTip + '（约 30-90 秒）…';
              try {
                const tryResp = await fetch('/api/companions/' + companionId + '/wardrobe/' + createdItem.id + '/tryon', {
                  method: 'POST',
                  headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    compose_with_wearing: true,
                    pose_id: selectedSoloPoseId || undefined,
                    expression_id: selectedExpressionId || undefined,
                  }),
                });
                const tryOut = await tryResp.json().catch(() => ({}));
                if (!tryResp.ok || !tryOut.ok) throw new Error(tryOut.error || tryOut.message || ('HTTP ' + tryResp.status));
                cellViewMode.set(createdItem.id, 'tryon');
                msgEl.textContent = '✓ 「' + p.name + '」试穿买家秀' + poseTip + exprTip + '已生成并同步到左侧人物舞台！';
                await loadWardrobe();
              } catch (tryErr) {
                msgEl.textContent = '✓ 已换上「' + p.name + '」，但自动试穿生图失败：' + tryErr.message + '（可在展柜点「📸 试穿」重试）';
              }
            } else {
              msgEl.textContent = d.data?.already_in_cabinet
                ? '✓ 「' + p.name + '」已经在展柜珍藏里啦！'
                : '✓ 已将「' + p.name + '」收入展柜珍藏！';
            }
          } catch (e) {
            msgEl.textContent = '添加预设失败：' + e.message;
          } finally {
            if (btn.isConnected) {
              btn.disabled = false;
              btn.textContent = prevText;
            }
          }
        });
      });
      presetGridEl.appendChild(card);
    }
    updatePresetBatchBar();
  }

  async function runPresetBatch(saveAsSet) {
    if (!companionId || !selectedPresetIds.size) return;
    const presetIds = Array.from(selectedPresetIds);
    const activeBtn = saveAsSet ? presetBatchSetBtn : presetBatchOwnedBtn;
    const prevTxt = activeBtn?.textContent || '';
    if (activeBtn) { activeBtn.disabled = true; activeBtn.textContent = '入柜中…'; }
    msgEl.textContent = saveAsSet
      ? '正在批量收入 ' + presetIds.length + ' 件灵感单品并组装为套装…'
      : '正在批量收入 ' + presetIds.length + ' 件灵感单品进展示柜…';
    try {
      const resp = await fetch('/api/companions/' + companionId + '/wardrobe/presets/batch', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preset_ids: presetIds,
          status: saveAsSet ? 'wearing' : 'owned',
          save_as_set: Boolean(saveAsSet),
          season_group: activePresetSeason !== 'all' ? activePresetSeason : undefined,
        }),
      });
      const out = await resp.json().catch(() => ({}));
      if (!resp.ok || !out.ok) throw new Error(out.error || out.message || ('HTTP ' + resp.status));
      selectedPresetIds.clear();
      activeSeason = 'all';
      if (saveAsSet) activeShelf = 'sets';
      msgEl.textContent = saveAsSet
        ? '✓ 已批量入柜并存为套装「' + (out.data?.set?.name || '灵感套装') + '」且已换上！'
        : '✓ 批量入柜完成（新入 ' + Number(out.data?.created_count || 0) + ' 件，复用已有 ' + Number(out.data?.reused_count || 0) + ' 件）';
      await loadWardrobe();
    } catch (e) {
      msgEl.textContent = '批量入柜失败：' + e.message;
    } finally {
      if (activeBtn) { activeBtn.disabled = false; activeBtn.textContent = prevTxt; }
      updatePresetBatchBar();
    }
  }

  presetSelectPageBtn?.addEventListener('click', () => {
    for (const id of lastVisiblePresetIds) selectedPresetIds.add(id);
    renderPresetDrawer();
  });
  presetClearPicksBtn?.addEventListener('click', () => {
    selectedPresetIds.clear();
    renderPresetDrawer();
  });
  presetBatchOwnedBtn?.addEventListener('click', () => runPresetBatch(false));
  presetBatchSetBtn?.addEventListener('click', () => runPresetBatch(true));

  function matchesActiveSeason(entry) {
    if (activeSeason === 'all') return true;
    return (entry?.season_group || 'all_season') === activeSeason;
  }

  function renderWeatherPill() {
    if (!weatherPillEl) return;
    if (!cachedWeather || cachedWeather.tempC == null) {
      weatherPillEl.classList.add('hidden');
      weatherPillEl.textContent = '';
      return;
    }
    const rec = Array.isArray(cachedWeather.preferredSeasons) && cachedWeather.preferredSeasons.length
      ? ' · 建议' + cachedWeather.preferredSeasons[0]
      : '';
    weatherPillEl.textContent = '🌤 ' + (cachedWeather.city || '杭州') + ' ' + cachedWeather.conditionZh + ' ' + cachedWeather.tempC + '℃（' + (cachedWeather.thermalLabel || '舒适') + '）' + rec;
    weatherPillEl.classList.remove('hidden');
  }

  function renderSeasonBar(items, sets) {
    if (!seasonBarEl) return;
    seasonBarEl.innerHTML = '';
    const recKeys = new Set((cachedWeather?.preferredSeasons || []).map(s => SEASON_ZH_TO_KEY[s]).filter(Boolean));
    for (const seg of SEASONS) {
      const count = seg.key === 'all'
        ? items.length + sets.length
        : items.filter(it => (it.season_group || 'all_season') === seg.key).length
          + sets.filter(s => (s.season_group || 'all_season') === seg.key).length;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wardrobe-season-tab'
        + (activeSeason === seg.key ? ' active' : '')
        + (seg.key !== 'all' && count === 0 ? ' is-empty' : '')
        + (recKeys.has(seg.key) ? ' is-recommended' : '');
      btn.textContent = seg.label + ' ' + count;
      btn.addEventListener('click', () => {
        activeSeason = seg.key;
        renderCabinet();
      });
      seasonBarEl.appendChild(btn);
    }
  }

  function renderShelfBar(seasonItems, seasonSets) {
    if (!shelfBarEl) return;
    shelfBarEl.innerHTML = '';
    for (const shelf of SHELVES) {
      const itemCount = seasonItems.filter(shelf.match).length;
      const count = shelf.key === 'all'
        ? seasonItems.length + seasonSets.length
        : shelf.key === 'sets'
          ? seasonSets.length + itemCount
          : itemCount;
      if (shelf.key !== 'all' && shelf.key !== 'sets' && count === 0 && activeShelf !== shelf.key) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wardrobe-shelf-tab' + (activeShelf === shelf.key ? ' active' : '');
      btn.textContent = shelf.label + ' ' + count;
      btn.addEventListener('click', () => {
        activeShelf = shelf.key;
        renderCabinet();
      });
      shelfBarEl.appendChild(btn);
    }
  }

  function buildSavedSetCard(s) {
    const card = document.createElement('div');
    const allWearing = s.items.length > 0 && s.items.every(it => it.status === 'wearing');
    card.className = 'wardrobe-cell wardrobe-set-card' + (allWearing ? ' is-wearing' : '');
    const heroItem = (s.items || []).find(it => it.tryon_image_path) || (s.items || []).find(it => it.source_image_path) || s.items?.[0] || null;
    const coverUrl = s.cover_public_url
      || (heroItem ? itemImageUrl(heroItem, heroItem.tryon_image_path ? 'tryon' : 'source') : null);
    const chipsHtml = (s.items || []).slice(0, 4).map(it =>
      '<span class="wardrobe-set-chip" title="' + escHtml(it.name) + '">' + escHtml((SLOT_EMOJI[it.slot] || '👗') + ' ' + it.name) + '</span>',
    ).join('');
    const seasonLbl = SEASON_TEXT[s.season_group] || SEASON_TEXT.all_season;
    const occLbl = OCCASION_TEXT[s.occasion] || OCCASION_TEXT.daily;

    card.innerHTML =
      '<div class="wardrobe-stage">' +
        '<span class="wardrobe-status-pill ' + (allWearing ? 'is-wearing' : 'is-owned') + '">' + (allWearing ? '🧩 在穿套装' : '🧩 已存套装') + '</span>' +
        '<span class="wardrobe-mode-tag">' + escHtml(seasonLbl) + ' · ' + escHtml(occLbl) + '</span>' +
        '<img data-role="set-img" class="wardrobe-stage-img hidden" alt="' + escHtml(s.name) + '" />' +
        '<div data-role="set-placeholder" class="wardrobe-stage-placeholder">' +
          '<span class="text-[28px]">🧩</span>' +
          '<span>' + s.items.length + ' 件组合套装</span>' +
        '</div>' +
      '</div>' +
      '<div class="wardrobe-plaque">' +
        '<div class="wardrobe-plaque-title" title="' + escHtml(s.name) + '">' + escHtml(s.name) + '</div>' +
        '<div class="wardrobe-set-chips">' + chipsHtml + '</div>' +
        '<div class="wardrobe-plaque-meta flex items-center justify-between gap-1">' +
          '<span>' + escHtml(s.created_by === 'self' ? '👑 苏晴私藏' : '💾 自定义套装') + '</span>' +
          '<span>穿 ' + Number(s.wear_count || 0) + ' 次</span>' +
        '</div>' +
        '<div class="wardrobe-plaque-actions">' +
          '<button type="button" data-act="wear-set" class="wardrobe-mini-btn is-primary">' + (allWearing ? '✨ 在穿中' : '👗 穿整套') + '</button>' +
          '<button type="button" data-act="tryon-set" class="wardrobe-mini-btn is-ghost" title="换上这套并结合当前姿势/表情拍整套大片">📸 拍大片</button>' +
          '<button type="button" data-act="del-set" class="wardrobe-del-btn" title="删除此套装（保留单品）">🗑</button>' +
        '</div>' +
      '</div>';

    const imgEl = card.querySelector('img[data-role="set-img"]');
    const phEl = card.querySelector('[data-role="set-placeholder"]');
    if (imgEl && coverUrl) {
      fetchAuthedBlobUrl(coverUrl).then(resolved => {
        if (!resolved) return;
        imgEl.onload = () => { imgEl.classList.remove('hidden'); phEl?.classList.add('hidden'); };
        imgEl.src = resolved;
      });
      if (heroItem) {
        imgEl.addEventListener('click', () => openLightbox(heroItem, heroItem.tryon_image_path ? 'tryon' : 'source'));
      }
    }

    card.querySelector('[data-act="wear-set"]')?.addEventListener('click', async () => {
      msgEl.textContent = '正在一键换上套装「' + s.name + '」…';
      const resp = await fetch('/api/companions/' + companionId + '/wardrobe/sets/' + s.id, {
        method: 'PATCH',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'wear' }),
      });
      const out = await resp.json().catch(() => ({}));
      if (resp.ok && out.ok) {
        msgEl.textContent = '✓ 已整套换上「' + s.name + '」（共 ' + (out.data?.items?.length || s.items.length) + ' 件）';
        await loadWardrobe();
      } else {
        msgEl.textContent = '换穿套装失败：' + (out.error || '请重试');
      }
    });

    card.querySelector('[data-act="tryon-set"]')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.textContent = '拍摄中…';
      msgEl.textContent = '正在换上套装「' + s.name + '」并合成整套大片（约 30-90 秒）…';
      try {
        await fetch('/api/companions/' + companionId + '/wardrobe/sets/' + s.id, {
          method: 'PATCH',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'wear' }),
        });
        const resp = await fetch('/api/companions/' + companionId + '/wardrobe/outfit-tryon', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            item_ids: s.item_ids,
            pose_id: selectedSoloPoseId || s.pose_id || undefined,
            expression_id: selectedExpressionId || s.expression_id || undefined,
          }),
        });
        const out = await resp.json().catch(() => ({}));
        if (!resp.ok || !out.ok) throw new Error(out.error || out.message || ('HTTP ' + resp.status));
        msgEl.textContent = '✓ 套装「' + s.name + '」大片已拍好并更新展示台！';
        await loadWardrobe();
      } catch (e) {
        msgEl.textContent = '拍摄套装失败：' + e.message;
        btn.disabled = false;
        btn.textContent = '📸 拍大片';
      }
    });

    card.querySelector('[data-act="del-set"]')?.addEventListener('click', async () => {
      const resp = await fetch('/api/companions/' + companionId + '/wardrobe/sets/' + s.id, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + token },
      });
      if (resp.ok) {
        msgEl.textContent = '已移除套装「' + s.name + '」（单品仍保留在衣橱中）';
        await loadWardrobe();
      }
    });

    return card;
  }

  function renderCabinet() {
    const items = cachedItems;
    const sets = cachedSets;
    if (subEl) {
      const wearingCount = items.filter(it => it.status === 'wearing').length;
      subEl.textContent = items.length
        ? '已珍藏 ' + items.length + ' 件藏品 · ' + sets.length + ' 套方案 · 今日在穿 ' + wearingCount + ' 件'
        : '精品玻璃陈列柜 · 衣服/包包/鞋子收藏与试穿买家秀';
    }
    renderOotdStage(items);
    renderWeatherPill();
    renderSeasonBar(items, sets);

    const seasonItems = items.filter(matchesActiveSeason);
    const seasonSets = sets.filter(matchesActiveSeason);
    renderShelfBar(seasonItems, seasonSets);

    const shelfDef = SHELVES.find(s => s.key === activeShelf) || SHELVES[0];
    const cabQuery = cabinetSearchQuery.trim().toLowerCase();
    const cabTokens = cabQuery ? cabQuery.split(/\s+/).filter(Boolean) : [];
    const slotItems = seasonItems.filter(shelfDef.match);
    const visibleItems = cabTokens.length
      ? slotItems.filter(it => {
          const text = [it.name, it.color, it.material, it.slot, SLOT_TEXT[it.slot], SEASON_TEXT[it.season_group], it.preset_id].filter(Boolean).join(' ').toLowerCase();
          return cabTokens.every(tok => text.includes(tok));
        })
      : slotItems;
    const rawSets = (activeShelf === 'all' || activeShelf === 'sets') ? seasonSets : [];
    const visibleSets = cabTokens.length
      ? rawSets.filter(setItem => {
          const text = [setItem.name, SEASON_TEXT[setItem.season_group], OCCASION_TEXT[setItem.occasion]].filter(Boolean).join(' ').toLowerCase();
          return cabTokens.every(tok => text.includes(tok));
        })
      : rawSets;
    const cabSig = activeSeason + '|' + activeShelf + '|' + cabQuery;
    if (cabSig !== lastCabinetFilterSig) {
      wardrobeVisibleLimit = WARDROBE_PAGE_SIZE;
      lastCabinetFilterSig = cabSig;
    }
    listEl.innerHTML = '';

    if (!visibleItems.length && !visibleSets.length) {
      if (cabinetResultHintEl) cabinetResultHintEl.textContent = items.length ? '0 件匹配' : '';
      if (cabinetMoreWrapEl) cabinetMoreWrapEl.classList.add('hidden');
      const empty = document.createElement('div');
      empty.className = 'wardrobe-empty-slot';
      empty.innerHTML = activeShelf === 'sets'
        ? '<p class="font-semibold text-ink mb-1">当前季节还没有组合套装</p><p class="mb-2">点上方「🧩 组装套装」，自由勾选几件衣橱单品就能存成一套！</p><button type="button" data-act="open-set-builder" class="wardrobe-mini-btn is-primary inline-flex">＋ 立即搭配第一套套装</button>'
        : items.length
          ? '<p>当前季节/分类或搜索条件下暂时空着，切换条件试试～</p>'
          : '<div class="text-[24px] mb-1">🪞</div><p class="font-semibold text-ink mb-1">展示柜还是空的</p><p>点击右上角「＋ 放入新礼物」，把衣服、包包或鞋子摆进玻璃柜吧～</p>';
      empty.querySelector('[data-act="open-set-builder"]')?.addEventListener('click', () => openSetBuilder({ prefillWearing: true }));
      listEl.appendChild(empty);
      return;
    }

    const pagedItems = visibleItems.slice(0, wardrobeVisibleLimit);
    if (cabinetResultHintEl) {
      cabinetResultHintEl.textContent = '已展示 ' + pagedItems.length + ' / ' + visibleItems.length + ' 件';
    }
    if (cabinetMoreWrapEl && cabinetLoadMoreBtn) {
      const remaining = visibleItems.length - pagedItems.length;
      if (remaining > 0) {
        cabinetMoreWrapEl.classList.remove('hidden');
        cabinetLoadMoreBtn.textContent = '显示更多衣橱藏品（还剩 ' + remaining + ' 件）';
      } else {
        cabinetMoreWrapEl.classList.add('hidden');
      }
    }

    for (const s of visibleSets) {
      listEl.appendChild(buildSavedSetCard(s));
    }

    for (const it of pagedItems) {
      const hasTryon = !!(it.tryon_public_url || it.tryon_image_path);
      const hasSource = !!(it.source_public_url || it.source_image_path || it.preset_id);
      const hasTurntable = !!(it.turntable_public_url || it.turntable_video_path);
      const hasModel3d = !!(it.model_3d_public_url || it.model_3d_path);
      const isSplat3d = isSplatModelItem(it);
      const defaultMode = hasTryon ? 'tryon' : 'source';
      const curMode = cellViewMode.get(it.id) || defaultMode;
      const otherMode = curMode === 'tryon' ? 'source' : 'tryon';
      const canSwap = hasTryon && hasSource;

      const cell = document.createElement('div');
      const isSetPicked = setBuilderOpen && setBuilderPickedIds.has(it.id);
      cell.className = 'wardrobe-cell'
        + (it.status === 'wearing' ? ' is-wearing' : '')
        + (isSetPicked ? ' is-set-picked' : '');
      const statusCls = it.status === 'wearing'
        ? 'is-wearing'
        : it.status === 'in_transit' ? 'is-transit' : 'is-owned';
      const modeTag = curMode === 'tryon' && hasTryon
        ? '试穿照'
        : hasSource ? '商品图' : '';
      const badges3dHtml = '<div class="wardrobe-3d-badges">' +
        '<button type="button" data-act="open-360" class="wardrobe-3d-chip" title="' + (hasTurntable ? '查看 360° 环拍展示' : '制作或上传 360° 环拍') + '">' +
          (hasTurntable ? '🎬 360°' : '🎬 环拍') +
        '</button>' +
        '<button type="button" data-act="open-3d" class="wardrobe-3d-chip' + (isSplat3d ? ' is-3dgs' : '') + '" title="' + (isSplat3d ? '打开 3DGS 真人高颜值 3D 模型 (.splat)' : hasModel3d ? '打开交互式 3D 模型 (.glb)' : '上传 .splat / .glb 3D 模型或下载 Colab 3DGS 脚本') + '">' +
          (isSplat3d ? '🧊 3DGS' : (hasModel3d ? '🧊 3D✓' : '🧊 3D')) +
        '</button>' +
      '</div>';

      const matchedPreset = (!hasTryon && !hasSource && catalogCache?.outfitPresets)
        ? catalogCache.outfitPresets.find(p => p.name === it.name)
        : null;
      const placeholderVisual = (!hasTryon && !hasSource && typeof window.renderOutfitPresetSvg === 'function')
        ? window.renderOutfitPresetSvg(matchedPreset?.id || '', it.slot)
        : '<span class="text-[28px]">' + (SLOT_EMOJI[it.slot] || '👗') + '</span>';
      const placeholderCaption = (hasTryon || hasSource)
        ? '展灯加载中…'
        : '点下方「📸 试穿」生成买家秀';

      const isTransit = it.status === 'in_transit';
      let transitHint = '';
      if (isTransit) {
        if (it.eta_at) {
          const etaMs = Date.parse(it.eta_at.includes('T') ? it.eta_at : it.eta_at.replace(' ', 'T') + 'Z');
          if (!Number.isNaN(etaMs)) {
            const diffMin = Math.round((etaMs - Date.now()) / 60000);
            if (diffMin <= 0) transitHint = '📦 快递已到 · 等待自动拆箱';
            else if (diffMin < 60) transitHint = '📦 预计 ' + diffMin + ' 分钟后送达';
            else transitHint = '📦 预计 ' + (diffMin / 60).toFixed(1).replace(/\.0$/, '') + ' 小时后送达';
          }
        }
        if (!transitHint) transitHint = '📦 快递在途 · 签收后自动拆箱返图';
      }

      cell.innerHTML =
        '<div class="wardrobe-stage">' +
          '<span class="wardrobe-status-pill ' + statusCls + '">' + escHtml(STATUS_TEXT[it.status] || it.status) + '</span>' +
          (modeTag ? '<span class="wardrobe-mode-tag">' + modeTag + '</span>' : '') +
          '<img data-role="main-img" class="wardrobe-stage-img hidden" loading="lazy" decoding="async" alt="' + escHtml(it.name) + '" />' +
          '<div data-role="placeholder" class="wardrobe-stage-placeholder">' +
            placeholderVisual +
            '<span>' + placeholderCaption + '</span>' +
          '</div>' +
          (canSwap
            ? '<button type="button" data-act="swap" class="wardrobe-swap-pip" title="切换查看' + (otherMode === 'source' ? '原商品图' : '试穿照') + '">' +
                '<img data-role="pip-img" alt="切换对比" />' +
              '</button>'
            : '') +
          badges3dHtml +
        '</div>' +
        '<div class="wardrobe-plaque">' +
          '<div class="wardrobe-plaque-title" title="' + escHtml(it.name) + '">' + escHtml(it.name) + '</div>' +
          (transitHint ? '<div class="text-[10px] font-medium text-amber-600 dark:text-amber-300 truncate" title="' + escHtml(transitHint) + '">' + escHtml(transitHint) + '</div>' : '') +
          '<div class="wardrobe-plaque-meta flex items-center justify-between gap-1">' +
            '<span class="truncate text-[10.5px] text-mute">' + escHtml((SLOT_EMOJI[it.slot] || '') + ' ' + (SLOT_TEXT[it.slot] || it.slot)) + ' · ' + escHtml(SEASON_TEXT[it.season_group || 'all_season'] || '') + '</span>' +
            '<div class="flex items-center gap-1 shrink-0">' +
              '<span>穿 ' + Number(it.wear_count || 0) + ' 次</span>' +
              '<button type="button" data-act="toggle-attr" class="wardrobe-attr-toggle' + (openAttrItemIds.has(it.id) ? ' is-open' : '') + '" title="调整部位/季节/场合">⚙️</button>' +
            '</div>' +
          '</div>' +
          '<div data-role="attr-drawer" class="wardrobe-attr-drawer' + (openAttrItemIds.has(it.id) ? '' : ' hidden') + '">' +
            '<select data-act="slot" title="调整部位（不同部位可自由叠穿）" class="wardrobe-tax-select w-full">' +
              Object.entries(SLOT_TEXT).map(([k, lbl]) =>
                '<option value="' + k + '"' + (it.slot === k ? ' selected' : '') + '>' + (SLOT_EMOJI[k] || '') + ' ' + lbl + '</option>'
              ).join('') +
            '</select>' +
            '<div class="wardrobe-tax-row">' +
              '<select data-act="season" title="调整季节大类" class="wardrobe-tax-select">' +
                Object.entries(SEASON_TEXT).map(([k, lbl]) =>
                  '<option value="' + k + '"' + ((it.season_group || 'all_season') === k ? ' selected' : '') + '>' + lbl + '</option>'
                ).join('') +
              '</select>' +
              '<select data-act="occasion" title="调整穿戴场合" class="wardrobe-tax-select">' +
                Object.entries(OCCASION_TEXT).map(([k, lbl]) =>
                  '<option value="' + k + '"' + ((it.occasion || 'daily') === k ? ' selected' : '') + '>' + lbl + '</option>'
                ).join('') +
              '</select>' +
            '</div>' +
          '</div>' +
          '<div class="wardrobe-plaque-actions">' +
            (it.status !== 'wearing'
              ? '<button type="button" data-act="wear" class="wardrobe-mini-btn is-primary">' + (isTransit ? '📦 提前拆箱穿' : '👗 穿上') + '</button>'
              : '<button type="button" data-act="unwear" class="wardrobe-mini-btn is-primary" title="脱下此部位（不影响其他叠穿部位）">↩ 脱下</button>') +
            '<button type="button" data-act="tryon" class="wardrobe-mini-btn is-ghost" title="结合当前其他在穿部位进行局部换装/叠穿">' + (hasTryon ? '📸 重拍' : '📸 试穿') + '</button>' +
            '<button type="button" data-act="del" class="wardrobe-del-btn" title="移出展示柜">🗑</button>' +
          '</div>' +
          (setBuilderOpen
            ? '<button type="button" data-act="set-pick" class="wardrobe-set-pick-btn">' + (isSetPicked ? '✓ 已选入套装（点击移出）' : '＋ 选入套装组合') + '</button>'
            : '') +
        '</div>';

      const mainImg = cell.querySelector('img[data-role="main-img"]');
      const placeholder = cell.querySelector('[data-role="placeholder"]');
      const mainUrl = itemImageUrl(it, curMode);
      if (mainImg && mainUrl) {
        const bindDisplay = (srcUrl, allowFallback) => {
          mainImg.onload = () => {
            mainImg.classList.remove('hidden');
            placeholder?.classList.add('hidden');
          };
          mainImg.onerror = () => {
            if (allowFallback) {
              const proxyUrl = itemImageUrl(it, curMode, { forceProxy: true });
              if (proxyUrl && proxyUrl !== srcUrl) {
                fetchAuthedBlobUrl(proxyUrl).then(fb => { if (fb) bindDisplay(fb, false); });
                return;
              }
            }
            mainImg.classList.add('hidden');
            placeholder?.classList.remove('hidden');
          };
          mainImg.src = srcUrl;
        };
        fetchAuthedBlobUrl(mainUrl).then(resolvedUrl => {
          if (resolvedUrl) bindDisplay(resolvedUrl, /^https?:\/\//i.test(resolvedUrl));
        });
        mainImg.addEventListener('click', () => openLightbox(it, curMode));
      }

      if (canSwap) {
        const pipImg = cell.querySelector('img[data-role="pip-img"]');
        const pipUrl = itemImageUrl(it, otherMode);
        if (pipImg && pipUrl) {
          fetchAuthedBlobUrl(pipUrl).then(blobUrl => { if (blobUrl) pipImg.src = blobUrl; });
        }
        cell.querySelector('[data-act="swap"]')?.addEventListener('click', (ev) => {
          ev.stopPropagation();
          cellViewMode.set(it.id, otherMode);
          renderCabinet();
        });
      }

      cell.querySelector('[data-act="open-360"]')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openLightbox(it, 'turntable');
      });
      cell.querySelector('[data-act="open-3d"]')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openLightbox(it, 'model3d');
      });
      cell.querySelector('[data-act="toggle-attr"]')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const attrDrawer = cell.querySelector('[data-role="attr-drawer"]');
        const toggleBtn = cell.querySelector('[data-act="toggle-attr"]');
        const willOpen = attrDrawer?.classList.contains('hidden');
        if (willOpen) openAttrItemIds.add(it.id);
        else openAttrItemIds.delete(it.id);
        attrDrawer?.classList.toggle('hidden', !willOpen);
        toggleBtn?.classList.toggle('is-open', Boolean(willOpen));
      });

      cell.querySelector('[data-act="slot"]')?.addEventListener('change', async (ev) => {
        const newSlot = ev.currentTarget.value;
        msgEl.textContent = '已调整「' + it.name + '」部位为 ' + (SLOT_TEXT[newSlot] || newSlot) + '…';
        const resp = await fetch('/api/companions/' + companionId + '/wardrobe/' + it.id, {
          method: 'PATCH',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ slot: newSlot }),
        });
        if (resp.ok) { msgEl.textContent = '✓ 已调整部位（不同部位可自由叠穿）'; loadWardrobe(); }
      });

      cell.querySelector('[data-act="season"]')?.addEventListener('change', async (ev) => {
        const nextSeason = ev.currentTarget.value;
        const resp = await fetch('/api/companions/' + companionId + '/wardrobe/' + it.id, {
          method: 'PATCH',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ season_group: nextSeason }),
        });
        if (resp.ok) {
          msgEl.textContent = '✓ 已调整「' + it.name + '」季节分类为 ' + (SEASON_TEXT[nextSeason] || nextSeason);
          loadWardrobe();
        }
      });

      cell.querySelector('[data-act="occasion"]')?.addEventListener('change', async (ev) => {
        const nextOcc = ev.currentTarget.value;
        const resp = await fetch('/api/companions/' + companionId + '/wardrobe/' + it.id, {
          method: 'PATCH',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ occasion: nextOcc }),
        });
        if (resp.ok) {
          msgEl.textContent = '✓ 已调整「' + it.name + '」场合标签为 ' + (OCCASION_TEXT[nextOcc] || nextOcc);
          loadWardrobe();
        }
      });

      cell.querySelector('[data-act="wear"]')?.addEventListener('click', async () => {
        msgEl.textContent = '正在换上「' + it.name + '」…';
        const resp = await fetch('/api/companions/' + companionId + '/wardrobe/' + it.id, {
          method: 'PATCH',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'wear' }),
        });
        if (resp.ok) { msgEl.textContent = '✓ 已换上「' + it.name + '」（其他部位自动保留叠穿）'; loadWardrobe(); }
      });

      cell.querySelector('[data-act="unwear"]')?.addEventListener('click', async () => {
        msgEl.textContent = '正在脱下「' + it.name + '」…';
        const resp = await fetch('/api/companions/' + companionId + '/wardrobe/' + it.id, {
          method: 'PATCH',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'unwear' }),
        });
        if (resp.ok) { msgEl.textContent = '✓ 已将「' + it.name + '」收回展柜珍藏'; loadWardrobe(); }
      });

      cell.querySelector('[data-act="tryon"]')?.addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        btn.disabled = true;
        btn.textContent = '拍摄中…';
        const activePose = (catalogCache?.soloPoses || []).find(p => p.id === selectedSoloPoseId);
        const activeExpr = (catalogCache?.expressions || []).find(e => e.id === selectedExpressionId);
        const poseTip = activePose ? ' · 姿势「' + activePose.label + '」' : '';
        const exprTip = activeExpr ? ' · 表情「' + activeExpr.label + '」' : '';
        msgEl.textContent = '正在结合人物定妆照与商品图拍摄「' + it.name + '」试穿照' + poseTip + exprTip + '（约 30-90 秒）…';
        try {
          const resp = await fetch('/api/companions/' + companionId + '/wardrobe/' + it.id + '/tryon', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              pose_id: selectedSoloPoseId || undefined,
              expression_id: selectedExpressionId || undefined,
            }),
          });
          const out = await resp.json().catch(() => ({}));
          if (!resp.ok || !out.ok) throw new Error(out.error || out.message || ('HTTP ' + resp.status));
          cellViewMode.set(it.id, 'tryon');
          msgEl.textContent = '✓ 「' + it.name + '」试穿买家秀' + poseTip + exprTip + '已上架展柜！';
          await loadWardrobe();
        } catch (e) {
          msgEl.textContent = '试穿生图失败：' + e.message;
          btn.disabled = false;
          btn.textContent = hasTryon ? '📸 重拍' : '📸 试穿';
        }
      });

      cell.querySelector('[data-act="set-pick"]')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (setBuilderPickedIds.has(it.id)) setBuilderPickedIds.delete(it.id);
        else setBuilderPickedIds.add(it.id);
        syncSetComposerFromPicks();
        renderCabinet();
      });

      cell.querySelector('[data-act="del"]')?.addEventListener('click', async () => {
        const resp = await fetch('/api/companions/' + companionId + '/wardrobe/' + it.id, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer ' + token },
        });
        if (resp.ok) { msgEl.textContent = '已移出展示柜'; loadWardrobe(); }
      });

      listEl.appendChild(cell);
    }
  }

  async function loadWardrobe() {
    if (!companionId) return;
    loadRefStatus();
    window.__loadPoseOutfitCatalog().then(cat => {
      if (cat) {
        renderSoloPoseBar();
        renderExpressionBar();
        renderPresetDrawer();
        if (cachedItems.length) renderCabinet();
      }
    });
    if (!cachedItems.length) {
      listEl.innerHTML = '<div class="wardrobe-empty-slot">正在点亮展示柜…</div>';
    }
    try {
      const r = await fetch('/api/companions/' + companionId + '/wardrobe?limit=2000', {
        headers: { Authorization: 'Bearer ' + token },
      });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || d.message || '加载失败');
      cachedItems = (d.data && d.data.items) || [];
      cachedSets = (d.data && d.data.outfit_sets) || [];
      cachedWeather = (d.data && d.data.current_weather) || null;
      cachedStylistNote = (d.data && d.data.stylist_note) || null;
      renderCabinet();
      if (catalogCache?.outfitPresets) renderPresetDrawer();
      if (typeof window.__refreshHeroStage === 'function') window.__refreshHeroStage();
    } catch (e) {
      listEl.innerHTML = '<div class="wardrobe-empty-slot text-red-600">加载展示柜失败：' + escHtml(e.message) + '</div>';
    }
  }

  setNameInputEl?.addEventListener('input', () => {
    setNameInputEl.dataset.userEdited = setNameInputEl.value.trim() ? '1' : '';
  });
  toggleSetBuilderBtn?.addEventListener('click', () => {
    if (setBuilderOpen) {
      setBuilderOpen = false;
      setComposerEl?.classList.add('hidden');
      renderCabinet();
    } else {
      openSetBuilder({ prefillWearing: setBuilderPickedIds.size === 0 });
    }
  });
  setPickWearingBtn?.addEventListener('click', () => {
    const wearing = cachedItems.filter(it => it.status === 'wearing');
    setBuilderPickedIds.clear();
    for (const w of wearing) setBuilderPickedIds.add(w.id);
    if (setNameInputEl) delete setNameInputEl.dataset.userEdited;
    syncSetComposerFromPicks();
    renderCabinet();
  });
  setClearPicksBtn?.addEventListener('click', () => {
    setBuilderPickedIds.clear();
    if (setNameInputEl) {
      setNameInputEl.value = '';
      delete setNameInputEl.dataset.userEdited;
    }
    syncSetComposerFromPicks();
    renderCabinet();
  });
  setSaveCancelBtn?.addEventListener('click', () => {
    setBuilderOpen = false;
    setComposerEl?.classList.add('hidden');
    renderCabinet();
  });
  setSaveConfirmBtn?.addEventListener('click', async () => {
    if (!companionId) return;
    const wearing = cachedItems.filter(it => it.status === 'wearing');
    const pickedIds = setBuilderPickedIds.size > 0
      ? Array.from(setBuilderPickedIds)
      : wearing.map(i => i.id);
    if (!pickedIds.length) {
      msgEl.textContent = '请先在下方至少勾选 1 件衣橱单品再保存套装～';
      return;
    }
    const pickedItems = pickedIds
      .map(id => cachedItems.find(it => Number(it.id) === Number(id)))
      .filter(Boolean);
    const name = String(setNameInputEl?.value || '').trim()
      || pickedItems.slice(0, 3).map(i => i.name).join(' + ')
      || '搭配套装';
    const seasonGroup = setSeasonSelEl?.value || 'all_season';
    const occasion = setOccasionSelEl?.value || 'daily';
    const wearAfter = Boolean(setWearAfterChk?.checked);
    setSaveConfirmBtn.disabled = true;
    try {
      const resp = await fetch('/api/companions/' + companionId + '/wardrobe/sets', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          season_group: seasonGroup,
          occasion,
          item_ids: pickedIds,
          pose_id: selectedSoloPoseId || undefined,
          expression_id: selectedExpressionId || undefined,
        }),
      });
      const out = await resp.json().catch(() => ({}));
      if (!resp.ok || !out.ok) throw new Error(out.error || out.message || ('HTTP ' + resp.status));
      const newSetId = out.data?.set?.id;
      if (wearAfter && newSetId) {
        await fetch('/api/companions/' + companionId + '/wardrobe/sets/' + newSetId, {
          method: 'PATCH',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'wear' }),
        });
      }
      setBuilderOpen = false;
      setBuilderPickedIds.clear();
      if (setNameInputEl) delete setNameInputEl.dataset.userEdited;
      setComposerEl?.classList.add('hidden');
      activeSeason = 'all';
      activeShelf = 'sets';
      msgEl.textContent = '✓ 已保存套装「' + (out.data?.set?.name || name) + '」' + (wearAfter ? '并已整套穿上！' : '！');
      await loadWardrobe();
    } catch (e) {
      msgEl.textContent = '保存套装失败：' + e.message;
    } finally {
      setSaveConfirmBtn.disabled = false;
    }
  });

  toggleAddBtn?.addEventListener('click', () => {
    presetDrawer?.classList.add('hidden');
    drawer?.classList.toggle('hidden');
  });
  closeAddBtn?.addEventListener('click', () => drawer?.classList.add('hidden'));
  togglePresetsBtn?.addEventListener('click', () => {
    drawer?.classList.add('hidden');
    presetDrawer?.classList.toggle('hidden');
    if (presetDrawer && !presetDrawer.classList.contains('hidden')) {
      if (!catalogCache && presetGridEl) {
        presetGridEl.innerHTML = '<div class="col-span-full text-center text-[11px] text-mute py-6">正在加载精选服装灵感库…</div>';
      }
      window.__loadPoseOutfitCatalog().then(cat => {
        if (cat) renderPresetDrawer();
        else if (presetGridEl) {
          presetGridEl.innerHTML = '<div class="col-span-full text-center text-[11px] text-rose-500 py-6">加载服装灵感库失败，请确认已重启最新后端服务后重试</div>';
        }
      });
    }
  });
  closePresetsBtn?.addEventListener('click', () => presetDrawer?.classList.add('hidden'));
  toggleExtractBtn?.addEventListener('click', () => extractBoxEl?.classList.toggle('hidden'));

  // ── 👑 衣橱主理人自主搭配（由苏晴自己决定穿什么、摆什么姿势） ───────────────
  suqingPickBtn?.addEventListener('click', async () => {
    if (!companionId) return;
    suqingPickBtn.disabled = true;
    const prevTxt = suqingPickBtn.textContent;
    suqingPickBtn.textContent = '苏晴挑衣服中…';
    msgEl.textContent = '👑 苏晴正在翻看她的衣橱与灵感库，结合今天的心情、季节与安排自己选穿搭和姿势（含自动试穿约 30-90 秒）…';
    try {
      const r = await fetch('/api/companions/' + companionId + '/wardrobe/stylist-pick', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ auto_tryon: true, allow_presets: true }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
      const pickedItems = d.data?.items || [];
      const pose = d.data?.pose || null;
      const expr = d.data?.expression || null;
      const note = d.data?.stylist_note?.note || '';
      if (pose?.id) {
        selectedSoloPoseId = pose.id;
        renderSoloPoseBar();
      }
      if (expr?.id) {
        selectedExpressionId = expr.id;
        renderExpressionBar();
      }
      if (pickedItems[0]?.id && d.data?.tryon_image_url) {
        cellViewMode.set(pickedItems[0].id, 'tryon');
      }
      const names = pickedItems.map(i => i.name).join(' + ');
      msgEl.textContent = '👑 苏晴选好了「' + names + '」' + (pose?.label ? ' · 姿势「' + pose.label + '」' : '') + (expr?.label ? ' · 表情「' + expr.label + '」' : '') + (note ? ' — “' + note + '”' : '') + (d.data?.tryon_error ? '（试穿生图失败：' + d.data.tryon_error + '）' : '');
      activeShelf = 'all';
      await loadWardrobe();
    } catch (e) {
      msgEl.textContent = '苏晴自主搭配失败：' + e.message;
    } finally {
      suqingPickBtn.disabled = false;
      suqingPickBtn.textContent = prevTxt;
    }
  });

  // ── 上传自定义单人姿势参考图 ────────────────────────────────────────────────
  soloPoseUploadInput?.addEventListener('change', async () => {
    const file = soloPoseUploadInput.files && soloPoseUploadInput.files[0];
    if (!file) return;
    msgEl.textContent = '正在解析姿势参考图并上传至存储库…';
    try {
      const dataUrl = await fileToCompressedDataUrl(file, 1024);
      const r = await fetch('/api/wardrobe/catalog/poses', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'solo', image: dataUrl }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
      const newPose = d.data?.pose;
      if (newPose?.id) selectedSoloPoseId = newPose.id;
      await window.__loadPoseOutfitCatalog(true);
      renderSoloPoseBar();
      msgEl.textContent = '✓ 已收藏姿势参考图「' + (newPose?.label || '自定义姿势') + '」（' + (d.data?.storageDriver === 'r2' ? '已存 R2 云端' : '已存本地') + '），拍试穿照时将直接按该图摆拍！';
    } catch (e) {
      msgEl.textContent = '上传姿势参考图失败：' + e.message;
    } finally {
      soloPoseUploadInput.value = '';
    }
  });

  // ── 上传自定义表情参考图 ──────────────────────────────────────────────────
  exprUploadInput?.addEventListener('change', async () => {
    const file = exprUploadInput.files && exprUploadInput.files[0];
    if (!file) return;
    msgEl.textContent = '正在上传表情参考图至存储库…';
    try {
      const dataUrl = await fileToCompressedDataUrl(file, 768);
      const baseName = String(file.name || '自定义表情').replace(/\.[^.]+$/, '').slice(0, 16) || '自定义表情';
      const r = await fetch('/api/wardrobe/catalog/expressions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: baseName, image: dataUrl }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
      const newExpr = d.data?.expression;
      if (newExpr?.id) selectedExpressionId = newExpr.id;
      await window.__loadPoseOutfitCatalog(true);
      renderExpressionBar();
      msgEl.textContent = '✓ 已收藏表情参考图「' + (newExpr?.label || '自定义表情') + '」（' + (d.data?.storageDriver === 'r2' ? '已存 R2 云端' : '已存本地') + '），拍试穿照时将直接按该神态生成！';
    } catch (e) {
      msgEl.textContent = '上传表情参考图失败：' + e.message;
    } finally {
      exprUploadInput.value = '';
    }
  });

  // ── 截图一键扒同款：Step 1 拆解识别 ─────────────────────────────────────────
  extractFileInput?.addEventListener('change', async () => {
    const file = extractFileInput.files && extractFileInput.files[0];
    if (!file) return;
    if (extractStatusMsg) extractStatusMsg.textContent = '正在用视觉模型拆解截图中的全部单品（零生图费）…';
    extractPreviewWrap?.classList.add('hidden');
    try {
      pendingExtractDataUrl = await fileToCompressedDataUrl(file, 1280);
      if (extractSourceThumb) extractSourceThumb.src = pendingExtractDataUrl;
      const r = await fetch('/api/wardrobe/catalog/extract-preview', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: pendingExtractDataUrl }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
      detectedExtractItems = Array.isArray(d.data?.items) ? d.data.items : [];
      if (extractItemsListEl) {
        extractItemsListEl.innerHTML = detectedExtractItems.map((it, idx) =>
          '<div class="flex items-center gap-2 rounded-xl border border-line bg-white/80 dark:bg-white/10 px-2.5 py-1.5">' +
            '<input type="checkbox" data-ex-idx="' + idx + '" checked class="cursor-pointer" />' +
            '<span class="w-3 h-3 rounded-full shrink-0 border border-black/15" style="background:' + escHtml(it.swatch || '#F5D8E6') + '"></span>' +
            '<span class="text-[11px] shrink-0">' + escHtml(SLOT_EMOJI[it.slot] || '👗') + '</span>' +
            '<input type="text" data-ex-name="' + idx + '" value="' + escHtml(it.name) + '" maxlength="40" title="可自由修改单品名称" class="text-[11px] font-semibold text-ink bg-transparent border-b border-transparent focus:border-sakura-deep focus:outline-none flex-1 min-w-0" />' +
            '<span class="text-[10px] text-mute shrink-0">' + escHtml(SLOT_TEXT[it.slot] || it.category) + '</span>' +
          '</div>'
        ).join('');
      }
      extractPreviewWrap?.classList.remove('hidden');
      const hadFallback = detectedExtractItems.some(x => x.visionFallback);
      if (extractStatusMsg) {
        extractStatusMsg.textContent = hadFallback
          ? '⚠️ 视觉识别暂时超时，已按整套穿搭预选；直接保持勾选「✨ 去人去背景透明平铺 PNG」点击提取即可自动抠出无人透明服装图！'
          : '✓ 已识别 ' + detectedExtractItems.length + ' 件单品！勾选想扒的单品并点击下方提取（默认去除人物与背景生成透明平铺 PNG）：';
      }
    } catch (e) {
      pendingExtractDataUrl = '';
      if (extractStatusMsg) extractStatusMsg.textContent = '识别截图失败：' + e.message;
    } finally {
      extractFileInput.value = '';
    }
  });

  // ── 截图一键扒同款：Step 2 提取并存入 R2/灵感库 ──────────────────────────────
  extractSaveBtn?.addEventListener('click', async () => {
    if (!pendingExtractDataUrl || !detectedExtractItems.length) return;
    const checkedIndices = Array.from(extractItemsListEl?.querySelectorAll('input[data-ex-idx]:checked') || [])
      .map(el => Number(el.dataset.exIdx))
      .filter(n => Number.isInteger(n) && detectedExtractItems[n]);
    if (!checkedIndices.length) {
      if (extractStatusMsg) extractStatusMsg.textContent = '请至少勾选一件要提取的单品';
      return;
    }
    const chosenItems = checkedIndices.map(i => {
      const base = detectedExtractItems[i];
      const editedName = (extractItemsListEl?.querySelector('input[data-ex-name="' + i + '"]')?.value || '').trim();
      return editedName ? { ...base, name: editedName } : base;
    });
    const mode = document.querySelector('input[name="extract-mode"]:checked')?.value === 'flatlay' ? 'flatlay' : 'raw';
    const alsoWear = Boolean(extractAlsoWearEl?.checked && companionId);

    extractSaveBtn.disabled = true;
    extractSaveBtn.textContent = mode === 'flatlay' ? '正在去人去背景生成平铺图…' : '正在入库…';
    if (extractStatusMsg) {
      extractStatusMsg.textContent = mode === 'flatlay'
        ? '正在逐件去除人物与背景生成纯白底电商平铺图（每件约 15-35 秒）…'
        : '正在快速入库服装灵感库并上传云端…';
    }
    try {
      const r = await fetch('/api/wardrobe/catalog/extract-save', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image: pendingExtractDataUrl,
          items: chosenItems,
          mode,
          companion_id: alsoWear ? companionId : undefined,
          also_add_to_wardrobe: alsoWear,
          wardrobe_status: 'wearing',
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
      const cnt = (d.data?.presets || []).length;
      const warnList = Array.isArray(d.data?.flatlay_warnings) ? d.data.flatlay_warnings : [];
      const addedWardrobeItems = Array.isArray(d.data?.wardrobeItems) ? d.data.wardrobeItems : [];
      pendingExtractDataUrl = '';
      detectedExtractItems = [];
      extractPreviewWrap?.classList.add('hidden');
      extractBoxEl?.classList.add('hidden');
      await window.__loadPoseOutfitCatalog(true);
      renderPresetDrawer();
      if (alsoWear) {
        activeShelf = 'all';
        await loadWardrobe();
        if (addedWardrobeItems.length) {
          extractSaveBtn.textContent = '拍试穿大片中…';
          msgEl.textContent = '✓ 已提取入库并自动脱下旧穿搭换上新衣，正在为苏晴自动拍试穿大片（约 30-90 秒）…';
          try {
            const tryResp = await fetch('/api/companions/' + companionId + '/wardrobe/outfit-tryon', {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                item_ids: addedWardrobeItems.map(x => x.id),
                pose_id: selectedSoloPoseId || undefined,
                expression_id: selectedExpressionId || undefined,
              }),
            });
            const tryOut = await tryResp.json().catch(() => ({}));
            if (!tryResp.ok || !tryOut.ok) throw new Error(tryOut.error || tryOut.message || ('HTTP ' + tryResp.status));
            cellViewMode.set(addedWardrobeItems[0].id, 'tryon');
            msgEl.textContent = '✓ 提取入库并完成试穿大片，已同步到左侧人物舞台！';
            await loadWardrobe();
          } catch (tryErr) {
            msgEl.textContent = '✓ 已提取入库并换上新衣，但自动拍试穿照失败：' + tryErr.message + '（可在展柜点「📸 试穿」重试）';
          }
        }
      } else {
        msgEl.textContent = warnList.length
          ? '⚠️ 已入库 ' + cnt + ' 件，但透明平铺图提取失败已回落原图（' + warnList.join('；') + '）'
          : '✓ 已成功提取并入库 ' + cnt + ' 件' + (mode === 'flatlay' ? '透明背景平铺单品' : '单品') + '到精选服装库！';
      }
    } catch (e) {
      if (extractStatusMsg) extractStatusMsg.textContent = '提取入库失败：' + e.message;
    } finally {
      extractSaveBtn.disabled = false;
      extractSaveBtn.textContent = '✨ 确认提取入库';
    }
  });

  refInput?.addEventListener('change', async () => {
    const file = refInput.files && refInput.files[0];
    if (!file || !companionId) return;
    refStatus.textContent = '正在锁定人物参考图…';
    try {
      const dataUrl = await fileToCompressedDataUrl(file, 1280);
      const r = await fetch('/api/companions/' + companionId + '/visual-identity/upload-reference', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: dataUrl, replace: true }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || (!d.ok && !d.success)) throw new Error(d.error || d.message || ('HTTP ' + r.status));
      msgEl.textContent = '✓ 人物定妆参考图已锁定';
      await loadRefStatus();
    } catch (e) {
      msgEl.textContent = '参考图上传失败：' + e.message;
      await loadRefStatus();
    } finally {
      refInput.value = '';
    }
  });

  fileInput?.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) { pendingImageDataUrl = ''; fileNameEl.textContent = '未选择图片'; return; }
    fileNameEl.textContent = '处理中：' + file.name;
    try {
      pendingImageDataUrl = await fileToCompressedDataUrl(file, 1280);
      fileNameEl.textContent = '✓ 已选：' + file.name;
    } catch (e) {
      pendingImageDataUrl = '';
      fileNameEl.textContent = '图片读取失败：' + e.message;
    }
  });

  addBtn?.addEventListener('click', async () => {
    if (!companionId) return;
    const name = (nameInput?.value || '').trim();
    if (!name && !pendingImageDataUrl) {
      msgEl.textContent = '请至少上传一张商品图，或填写单品名称';
      return;
    }
    addBtn.disabled = true;
    msgEl.textContent = pendingImageDataUrl && !name ? '正在识别商品图并上架展示柜…' : '正在上架展示柜…';
    try {
      const r = await fetch('/api/companions/' + companionId + '/wardrobe?limit=2000', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          slot: slotSelect?.value || undefined,
          status: statusSelect?.value || 'wearing',
          gifted_note: (noteInput?.value || '').trim(),
          image: pendingImageDataUrl || undefined,
          auto_analyze: true,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || (!d.ok && !d.success)) throw new Error(d.error || d.message || ('HTTP ' + r.status));
      const createdItem = (d.data && d.data.item) || d.item || null;
      if (nameInput) nameInput.value = '';
      if (noteInput) noteInput.value = '';
      pendingImageDataUrl = '';
      if (fileInput) fileInput.value = '';
      if (fileNameEl) fileNameEl.textContent = '未选择图片（上传后可自动识别名称与款式）';
      drawer?.classList.add('hidden');
      activeShelf = 'all';
      msgEl.textContent = '✓ 已摆进展示柜：「' + (createdItem ? createdItem.name : '新藏品') + '」';
      await loadWardrobe();
    } catch (e) {
      msgEl.textContent = '上架失败：' + e.message;
    } finally {
      addBtn.disabled = false;
    }
  });

  refreshBtn?.addEventListener('click', loadWardrobe);
  document.querySelector('[data-acc="wardrobe"] .dash-acc-head')?.addEventListener('click', () => {
    setTimeout(() => {
      const body = document.querySelector('[data-acc="wardrobe"] .dash-acc-body');
      if (body && !body.hidden) loadWardrobe();
    }, 30);
  });
})();

// ─── 三层相处框架：相处底盘 & 可结算约会剧场 & 赛博合影 ────────────────────────
(function initDateModePanel() {
  const escHtml = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const pmodeBtns = Array.from(document.querySelectorAll('#presence-mode-options .pmode-opt'));
  const pmodeDesc = document.getElementById('presence-mode-desc');
  const pmodeMsg = document.getElementById('presence-mode-msg');
  const badgeEl = document.getElementById('datemode-badge');
  const subEl = document.getElementById('acc-sub-datemode');
  const activeBox = document.getElementById('datemode-active-box');
  const idleBox = document.getElementById('datemode-idle-box');
  const activeTitle = document.getElementById('datemode-active-title');
  const activeScene = document.getElementById('datemode-active-scene');
  const activeOutfit = document.getElementById('datemode-active-outfit');
  const activePhotos = document.getElementById('datemode-active-photos');
  const endNoteInput = document.getElementById('datemode-end-note');
  const customTitleInput = document.getElementById('datemode-custom-title');
  const statusMsg = document.getElementById('datemode-status-msg');
  const historyEl = document.getElementById('datemode-history');
  const cyberFile = document.getElementById('cyber-photo-file');
  const cyberFname = document.getElementById('cyber-photo-fname');
  const cyberNote = document.getElementById('cyber-photo-note');
  const cyberBtn = document.getElementById('btn-cyber-photo-gen');
  const cyberResult = document.getElementById('cyber-photo-result');
  const userRefInput = document.getElementById('input-upload-user-portrait');
  const userRefStatus = document.getElementById('user-ref-status');
  const userRefThumb = document.getElementById('user-ref-thumb');
  const couplePoseBar = document.getElementById('datemode-pose-bar');
  const couplePoseHint = document.getElementById('datemode-pose-hint');
  const couplePoseUploadInput = document.getElementById('input-upload-couple-pose');
  const couplePoseThumbEl = document.getElementById('couple-pose-summary-thumb');
  const couplePoseCountBadgeEl = document.getElementById('couple-pose-count-badge');
  const openCouplePoseBtn = document.getElementById('btn-open-couple-pose-gallery');
  const resetCouplePoseBtn = document.getElementById('btn-reset-couple-pose');

  const PMODE_DESC = {
    ldr: '异地恋日常（推荐）：保留校园/生活烟火气，自然接受平时不在同一座城市，不把物理距离当爽约；想沉浸约会时再开剧场。',
    digital: '清醒跨次元：坦然接纳隔着屏幕相伴，发现实菜单/街景照时像带你一起看世界，无违和感。',
    local: '经典同城模式：保持原有默认叙事逻辑，不注入额外距离提示。',
  };

  let pendingCyberDataUrl = '';
  let currentActiveSessionId = null;
  let selectedCouplePoseId = '';
  let couplePosesList = [];

  function renderCouplePoseBar() {
    const selected = couplePosesList.find(p => p.id === selectedCouplePoseId) || null;
    if (couplePoseCountBadgeEl) {
      couplePoseCountBadgeEl.textContent = couplePosesList.length ? couplePosesList.length + ' 款' : '';
    }
    if (couplePoseHint) {
      couplePoseHint.textContent = selected
        ? '已选「' + selected.label + '」· ' + (selected.descZh || selected.tag)
        : '当前：自动自然（按约会场景自由发挥）';
    }
    if (typeof window.__renderAssetSummaryThumb === 'function') {
      window.__renderAssetSummaryThumb(couplePoseThumbEl, selected, '🎲');
    }
    if (couplePoseBar) couplePoseBar.innerHTML = '';
    window.__refreshAssetGalleryModal?.('couple_pose');
  }

  async function deleteCouplePoseItem(target) {
    try {
      const r = await fetch('/api/wardrobe/catalog/poses/' + encodeURIComponent(target.id), {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + token },
      });
      if (r.ok && typeof window.__loadPoseOutfitCatalog === 'function') {
        if (selectedCouplePoseId === target.id) selectedCouplePoseId = '';
        const cat = await window.__loadPoseOutfitCatalog(true);
        couplePosesList = cat?.couplePoses || [];
        renderCouplePoseBar();
      }
    } catch { /* ignore */ }
  }

  openCouplePoseBtn?.addEventListener('click', async () => {
    if (!couplePosesList.length && typeof window.__loadPoseOutfitCatalog === 'function') {
      const cat = await window.__loadPoseOutfitCatalog();
      couplePosesList = cat?.couplePoses || [];
    }
    window.__openAssetGalleryModal?.({
      mode: 'couple_pose',
      title: '💕 挑选双人约会合影姿势（' + couplePosesList.length + ' 款）',
      subtitle: '支持按分类与关键词筛选，作用于约会打卡与赛博同框合影',
      autoLabel: '🎲 自动自然',
      uploadInputId: 'input-upload-couple-pose',
      uploadLabel: '＋ 上传双人姿势图',
      autoOption: { id: '', emoji: '🎲', label: '自动自然', tag: '场景自适配', framingLabel: '自动', descZh: '根据当前约会场景与背景照自动构图' },
      getItems: () => couplePosesList,
      getSelectedId: () => selectedCouplePoseId,
      onSelect: (id) => {
        selectedCouplePoseId = id;
        renderCouplePoseBar();
      },
      onDelete: deleteCouplePoseItem,
    });
  });
  resetCouplePoseBtn?.addEventListener('click', () => {
    selectedCouplePoseId = '';
    renderCouplePoseBar();
  });

  couplePoseUploadInput?.addEventListener('change', async () => {
    const file = couplePoseUploadInput.files && couplePoseUploadInput.files[0];
    if (!file) return;
    statusMsg.textContent = '正在解析双人合影姿势图并上传存储…';
    try {
      const dataUrl = await compressImageToDataUrl(file, 1024);
      const r = await fetch('/api/wardrobe/catalog/poses', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'couple', image: dataUrl }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
      const newPose = d.data?.pose;
      if (newPose?.id) selectedCouplePoseId = newPose.id;
      if (typeof window.__loadPoseOutfitCatalog === 'function') {
        const cat = await window.__loadPoseOutfitCatalog(true);
        couplePosesList = cat?.couplePoses || [];
        renderCouplePoseBar();
      }
      statusMsg.textContent = '✓ 已收藏双人姿势图「' + (newPose?.label || '自定义双人姿势') + '」（' + (d.data?.storageDriver === 'r2' ? '已存 R2 云端' : '已存本地') + '）！';
    } catch (e) {
      statusMsg.textContent = '上传双人姿势图失败：' + e.message;
    } finally {
      couplePoseUploadInput.value = '';
    }
  });

  async function loadAuthedDateImg(imgEl, linkEl, url, publicUrl = '') {
    const loadViaProxy = async () => {
      try {
        const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
        if (!r.ok) return;
        const blob = await r.blob();
        const objUrl = URL.createObjectURL(blob);
        imgEl.src = objUrl;
        imgEl.classList.remove('hidden');
        if (linkEl) linkEl.href = objUrl;
      } catch { /* ignore */ }
    };
    if (publicUrl && /^https?:\/\//i.test(publicUrl)) {
      let retried = false;
      imgEl.onerror = () => {
        if (retried) return;
        retried = true;
        loadViaProxy();
      };
      imgEl.src = publicUrl;
      imgEl.classList.remove('hidden');
      if (linkEl) linkEl.href = publicUrl;
      return;
    }
    await loadViaProxy();
  }

  function compressImageToDataUrl(file, maxEdge = 1280) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => resolve(String(reader.result || ''));
        img.onload = () => {
          const ratio = Math.min(1, maxEdge / Math.max(img.width, img.height, 1));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.width * ratio));
          canvas.height = Math.max(1, Math.round(img.height * ratio));
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.86));
        };
        img.src = String(reader.result || '');
      };
      reader.readAsDataURL(file);
    });
  }

  function renderPresenceMode(mode) {
    const m = PMODE_DESC[mode] ? mode : 'local';
    pmodeBtns.forEach(btn => {
      const active = btn.dataset.pmode === m;
      btn.classList.toggle('bg-sakura-soft', active);
      btn.classList.toggle('border-sakura-deep', active);
      btn.classList.toggle('text-sakura-deep', active);
      btn.classList.toggle('text-mute', !active);
    });
    if (pmodeDesc) pmodeDesc.textContent = PMODE_DESC[m];
  }

  function renderDateOverview(data) {
    if (!data) return;
    renderPresenceMode(data.presence_mode || 'local');
    if (userRefStatus) {
      userRefStatus.textContent = data.hasUserPortrait
        ? '✓ 已锁定本人形象（双人同框已就绪）'
        : '未上传本人形象照（上传后合影将包含你）';
    }
    if (userRefThumb) {
      if (data.hasUserPortrait && (data.userPortraitPublicUrl || data.userPortraitUrl)) {
        loadAuthedDateImg(userRefThumb, null, data.userPortraitUrl, data.userPortraitPublicUrl || '');
      } else {
        userRefThumb.classList.add('hidden');
      }
    }
    const active = data.activeSession || null;
    currentActiveSessionId = active?.id || null;

    if (active) {
      badgeEl.textContent = '约会中';
      badgeEl.className = 'text-[11px] px-2 py-0.5 rounded-full bg-sakura-deep text-white font-semibold';
      if (subEl) subEl.textContent = `正在约会中：${active.title}`;
      activeBox?.classList.remove('hidden');
      idleBox?.classList.add('hidden');
      if (activeTitle) activeTitle.textContent = active.title;
      if (activeScene) activeScene.textContent = '场景：' + active.scene;
      const outfits = (active.outfit_snapshot || []).map(it => (it.color || '') + (it.name || '')).filter(Boolean);
      if (activeOutfit) {
        activeOutfit.textContent = outfits.length
          ? '👗 本次联动衣橱穿搭：' + outfits.join('、')
          : '👗 衣橱暂未选定单品，按平时风格赴约';
      }
      if (activePhotos) {
        const photos = Array.isArray(active.photo_paths) ? active.photo_paths : [];
        const pubMap = (active.photo_public_urls && typeof active.photo_public_urls === 'object') ? active.photo_public_urls : {};
        activePhotos.innerHTML = '';
        for (const fn of photos) {
          const base = fn.split(/[\\/]/).pop();
          const url = '/api/companions/' + companionId + '/date-mode/image/' + encodeURIComponent(base);
          const a = document.createElement('a');
          a.target = '_blank';
          a.className = 'block w-16 h-16 rounded-xl overflow-hidden border border-sakura/30 bg-white';
          const img = document.createElement('img');
          img.alt = '约会照';
          img.className = 'hidden w-full h-full object-cover';
          a.appendChild(img);
          activePhotos.appendChild(a);
          loadAuthedDateImg(img, a, url, pubMap[base] || '');
        }
      }
    } else {
      badgeEl.textContent = '未开启';
      badgeEl.className = 'text-[11px] px-2 py-0.5 rounded-full bg-white/80 text-mute';
      if (subEl) subEl.textContent = '异地恋防内耗底盘、可结算逛街吃饭剧场与赛博合影';
      activeBox?.classList.add('hidden');
      idleBox?.classList.remove('hidden');
    }

    if (historyEl) {
      const list = (data.recentSessions || []).filter(s => s.status !== 'active').slice(0, 5);
      if (!list.length) {
        historyEl.innerHTML = '<p class="text-mute/80">还没有已结算的约会记录。</p>';
      } else {
        historyEl.innerHTML = list.map(s => {
          const loops = Array.isArray(s.resolved_loops) && s.resolved_loops.length
            ? ` · 核销约定 ${s.resolved_loops.length} 条`
            : '';
          const tag = s.status === 'settled' ? '已存记忆' : '已结束';
          const dateStr = String(s.started_at || '').slice(0, 10);
          return `<div class="rounded-lg bg-white/60 border border-line px-2.5 py-1.5 flex items-center justify-between gap-2">
            <span class="text-ink font-medium truncate">${escHtml(s.title)}</span>
            <span class="text-mute shrink-0">${escHtml(dateStr)} · ${tag}${loops}</span>
          </div>`;
        }).join('');
      }
    }
  }

  async function loadDateMode() {
    if (!companionId) return;
    if (typeof window.__loadPoseOutfitCatalog === 'function') {
      window.__loadPoseOutfitCatalog().then(cat => {
        if (cat && Array.isArray(cat.couplePoses)) {
          couplePosesList = cat.couplePoses;
          renderCouplePoseBar();
        }
      });
    }
    try {
      const r = await fetch('/api/companions/' + companionId + '/date-mode', {
        headers: { Authorization: 'Bearer ' + token },
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.ok && d.data) {
        renderDateOverview(d.data);
        if (typeof window.__refreshHeroStage === 'function') window.__refreshHeroStage();
      }
    } catch (e) {
      if (statusMsg) statusMsg.textContent = '加载失败：' + e.message;
    }
  }

  pmodeBtns.forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!companionId) return;
      const mode = btn.dataset.pmode;
      pmodeMsg.textContent = '保存中…';
      try {
        const r = await fetch('/api/companions/' + companionId + '/presence-mode', {
          method: 'PUT',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ presence_mode: mode }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
        renderPresenceMode(d.data?.presence_mode || mode);
        pmodeMsg.textContent = '✓ 已切换';
      } catch (e) {
        pmodeMsg.textContent = '切换失败：' + e.message;
      }
    });
  });

  async function startDate(payload) {
    if (!companionId) return;
    statusMsg.textContent = '正在开启约会剧场…';
    try {
      const r = await fetch('/api/companions/' + companionId + '/date-mode/start', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
      statusMsg.textContent = '✓ 已进入约会剧场，快去和她聊天吧！';
      if (customTitleInput) customTitleInput.value = '';
      await loadDateMode();
      window.__refreshCompanionLiveStatus?.();
    } catch (e) {
      statusMsg.textContent = '开启失败：' + e.message;
    }
  }

  document.querySelectorAll('#datemode-presets .dtype-btn').forEach(btn => {
    btn.addEventListener('click', () => startDate({ activity_type: btn.dataset.dtype || 'custom' }));
  });

  document.getElementById('btn-datemode-custom-start')?.addEventListener('click', () => {
    const title = (customTitleInput?.value || '').trim();
    if (!title) { statusMsg.textContent = '请输入约会主题或直接点上面的快捷场景'; return; }
    startDate({ activity_type: 'custom', title, scene: '和他一起' + title });
  });

  document.getElementById('btn-datemode-end')?.addEventListener('click', async () => {
    if (!companionId) return;
    statusMsg.textContent = '正在结算约会记忆与核销约定…';
    try {
      const r = await fetch('/api/companions/' + companionId + '/date-mode/end', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: currentActiveSessionId,
          note: (endNoteInput?.value || '').trim(),
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
      window.__invalidateActiveDateLiveState?.();
      if (endNoteInput) endNoteInput.value = '';
      const resolved = d.data?.resolvedLoops || [];
      const loopTip = resolved.length ? `，并核销了 ${resolved.length} 条关联约定` : '';
      statusMsg.textContent = `✓ 已圆满结算并写入长期记忆${loopTip}`;
      await loadDateMode();
      window.__refreshCompanionLiveStatus?.();
    } catch (e) {
      statusMsg.textContent = '结算失败：' + e.message;
    }
  });

  document.getElementById('btn-datemode-photo')?.addEventListener('click', async (ev) => {
    if (!companionId) return;
    const btn = ev.currentTarget;
    btn.disabled = true;
    const poseObj = couplePosesList.find(p => p.id === selectedCouplePoseId);
    const poseTip = poseObj ? ' · 姿势「' + poseObj.label + '」' : '';
    statusMsg.textContent = '正在结合人物参考图与衣橱穿搭拍约会打卡照' + poseTip + '…';
    try {
      const r = await fetch('/api/companions/' + companionId + '/date-mode/photo', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          note: (endNoteInput?.value || '').trim(),
          pose_id: selectedCouplePoseId || undefined,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
      statusMsg.textContent = '✓ 约会打卡照' + poseTip + '已生成';
      await loadDateMode();
    } catch (e) {
      statusMsg.textContent = '打卡照生成失败：' + e.message;
    } finally {
      btn.disabled = false;
    }
  });

  cyberFile?.addEventListener('change', async () => {
    const file = cyberFile.files && cyberFile.files[0];
    if (!file) { pendingCyberDataUrl = ''; cyberFname.textContent = '未选择图片'; return; }
    cyberFname.textContent = '处理中：' + file.name;
    try {
      pendingCyberDataUrl = await compressImageToDataUrl(file, 1280);
      cyberFname.textContent = '✓ 已选：' + file.name;
    } catch (e) {
      pendingCyberDataUrl = '';
      cyberFname.textContent = '读取失败：' + e.message;
    }
  });

  cyberBtn?.addEventListener('click', async () => {
    if (!companionId) return;
    if (!pendingCyberDataUrl) { statusMsg.textContent = '请先选择一张现实环境照（如餐桌空座/街景）'; return; }
    cyberBtn.disabled = true;
    const poseObj = couplePosesList.find(p => p.id === selectedCouplePoseId);
    const poseTip = poseObj ? ' · 姿势「' + poseObj.label + '」' : '';
    statusMsg.textContent = '正在合成赛博合影' + poseTip + '（结合人物参考图 + 当前衣橱穿搭）…';
    try {
      const r = await fetch('/api/companions/' + companionId + '/date-mode/cyber-photo', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image: pendingCyberDataUrl,
          note: (cyberNote?.value || '').trim(),
          pose_id: selectedCouplePoseId || undefined,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
      statusMsg.textContent = '✓ 赛博合影' + poseTip + '已生成！';
      const imgUrl = d.data?.image_url;
      if (cyberResult && imgUrl) {
        cyberResult.classList.remove('hidden');
        cyberResult.innerHTML = '';
        const a = document.createElement('a');
        a.target = '_blank';
        a.className = 'inline-block rounded-xl overflow-hidden border border-sakura/40 max-w-[220px]';
        const img = document.createElement('img');
        img.alt = '赛博合影';
        img.className = 'hidden w-full h-auto block';
        a.appendChild(img);
        cyberResult.appendChild(a);
        loadAuthedDateImg(img, a, imgUrl, d.data?.public_url || '');
      }
      await loadDateMode();
    } catch (e) {
      statusMsg.textContent = '赛博合影失败：' + e.message;
    } finally {
      cyberBtn.disabled = false;
    }
  });

  userRefInput?.addEventListener('change', async () => {
    const file = userRefInput.files && userRefInput.files[0];
    if (!file || !companionId) return;
    if (userRefStatus) userRefStatus.textContent = '正在上传并锁定本人形象照…';
    try {
      const dataUrl = await compressImageToDataUrl(file, 1280);
      const r = await fetch('/api/companions/' + companionId + '/user-visual-reference', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: dataUrl }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
      statusMsg.textContent = '✓ 本人形象照已锁定，现在拍约会照/赛博合影就会双人同框啦！';
      await loadDateMode();
    } catch (e) {
      if (userRefStatus) userRefStatus.textContent = '上传失败：' + e.message;
    } finally {
      userRefInput.value = '';
    }
  });

  window.__refreshDateMode = loadDateMode;
  document.getElementById('btn-datemode-refresh')?.addEventListener('click', async () => {
    await loadDateMode();
    window.__refreshCompanionLiveStatus?.();
  });
  document.querySelector('[data-acc="datemode"] .dash-acc-head')?.addEventListener('click', () => {
    setTimeout(async () => {
      const body = document.querySelector('[data-acc="datemode"] .dash-acc-body');
      if (body && !body.hidden) {
        await loadDateMode();
        window.__refreshCompanionLiveStatus?.();
      }
    }, 30);
  });
})();

// ─── 清透极光 / 暗夜液态玻璃切换 + 左侧角色光影大舞台 ──────────────────────────
(function initAuroraThemeAndHeroStage() {
  const themeBtn = document.getElementById('btn-dash-theme');
  function syncThemeLabel() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    if (themeBtn) themeBtn.textContent = isDark ? '🌌 暗夜玻璃' : '✨ 极光玻璃';
  }
  syncThemeLabel();
  themeBtn?.addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('xiyu_theme', next); } catch {}
    syncThemeLabel();
  });

  let heroRefreshSeq = 0;

  async function refreshHeroStage() {
    const stage = document.getElementById('dash-hero-stage');
    const imgEl = document.getElementById('dash-hero-img');
    const videoEl = document.getElementById('dash-hero-video');
    const pill360El = document.getElementById('dash-hero-360-pill');
    const badgeEl = document.getElementById('dash-hero-badge');
    const capEl = document.getElementById('dash-hero-caption');
    const chipsEl = document.getElementById('dash-hero-chips');
    if (!stage || !imgEl || !companionId || !token) return;

    const seq = ++heroRefreshSeq;
    const isStale = () => seq !== heroRefreshSeq;

    const stopHeroVideo = () => {
      if (!videoEl) return;
      videoEl.onloadeddata = null;
      videoEl.onerror = null;
      delete videoEl.dataset.loadedSig;
      delete stage.dataset.dragScrubActive;
      stage.classList.remove('is-360-active');
      pill360El?.classList.add('hidden');
      try { videoEl.pause(); } catch {}
      videoEl.classList.add('hidden');
      videoEl.removeAttribute('src');
      if (videoEl.dataset.blobUrl) {
        try { URL.revokeObjectURL(videoEl.dataset.blobUrl); } catch {}
        delete videoEl.dataset.blobUrl;
      }
      try { videoEl.load(); } catch {}
    };

    try {
      const [wRes, dRes] = await Promise.all([
        fetch('/api/companions/' + companionId + '/wardrobe', { headers: { Authorization: 'Bearer ' + token } }),
        fetch('/api/companions/' + companionId + '/date-mode', { headers: { Authorization: 'Bearer ' + token } }),
      ]);
      const wJson = await wRes.json().catch(() => ({}));
      const dJson = await dRes.json().catch(() => ({}));
      if (isStale()) return;

      const items = (wJson.ok && wJson.data && wJson.data.items) || [];
      const wearing = items.filter(it => it.status === 'wearing');
      const hasTryon = (it) => Boolean(it && (it.tryon_public_url || it.tryon_image_path));
      const hasTurntable = (it) => Boolean(it && (it.turntable_public_url || it.turntable_video_path));
      const primaryWearing = wearing[0] || null;
      const wearingWithTryon = wearing.find(hasTryon) || null;
      // 左侧人物主舞台严格跟随当前在穿穿搭：
      // - 有在穿单品时只展示当前在穿且有试穿照的最新单品；若新换上的衣服尚未拍试穿照，则回退展示人物定妆照，绝不回退到已脱下单品的旧照/旧视频
      // - 仅当一件衣服都未穿时，才回退展示最近一件含试穿照的藏品（静态图，不自动播旧视频）
      const heroItem = wearingWithTryon || (!wearing.length ? (items.find(hasTryon) || null) : null);
      const activeDate = (dJson.ok && dJson.data && dJson.data.activeSession) || null;

      // 仅当主舞台单品处于在穿状态且为最新穿上的主单品时才点亮 360° 环拍视频，绝不让旧单品视频继续占位
      const hasHero360 = Boolean(
        videoEl &&
        heroItem &&
        heroItem.status === 'wearing' &&
        primaryWearing &&
        Number(heroItem.id) === Number(primaryWearing.id) &&
        hasTurntable(heroItem)
      );
      if (!hasHero360) {
        stopHeroVideo();
      }

      let directCdnUrl = '';
      let imgUrl = '';
      const heroCombo = (wJson.ok && wJson.data && wJson.data.hero_combo_render) || null;
      const useHeroCombo = Boolean(!hasHero360 && heroCombo?.matched && (heroCombo.public_url || heroCombo.image_url));
      if (useHeroCombo) {
        if (heroCombo.public_url && /^https?:\/\//i.test(heroCombo.public_url)) {
          directCdnUrl = heroCombo.public_url;
        }
        if (heroCombo.image_url) {
          imgUrl = heroCombo.image_url + (heroCombo.image_url.includes('?') ? '&' : '?') + 't=' + Date.now();
        }
      } else if (heroItem && hasTryon(heroItem)) {
        if (heroItem.tryon_public_url && /^https?:\/\//i.test(heroItem.tryon_public_url)) {
          directCdnUrl = heroItem.tryon_public_url;
        }
        imgUrl = '/api/companions/' + companionId + '/wardrobe/' + heroItem.id + '/image?kind=tryon&t=' + Date.now();
      } else {
        const refPub = wJson.ok && wJson.data && wJson.data.reference_public_url;
        if (refPub && /^https?:\/\//i.test(refPub)) directCdnUrl = refPub;
        imgUrl = '/api/companions/' + companionId + '/visual-identity/reference-image?t=' + Date.now();
      }

      const loadHeroViaProxy = async () => {
        const imgResp = await fetch(imgUrl, { headers: { Authorization: 'Bearer ' + token } });
        if (!imgResp.ok || isStale()) return;
        const blob = await imgResp.blob();
        if (blob.size < 64 || isStale()) return;
        if (imgEl.dataset.blobUrl) {
          try { URL.revokeObjectURL(imgEl.dataset.blobUrl); } catch {}
        }
        const nextBlobUrl = URL.createObjectURL(blob);
        imgEl.dataset.blobUrl = nextBlobUrl;
        imgEl.src = nextBlobUrl;
        stage.classList.remove('hidden');
      };

      imgEl.classList.remove('hidden');
      if (directCdnUrl) {
        let retried = false;
        imgEl.onerror = () => {
          if (retried || isStale()) return;
          retried = true;
          loadHeroViaProxy().catch(() => {});
        };
        imgEl.src = directCdnUrl;
        stage.classList.remove('hidden');
      } else {
        imgEl.onerror = null;
        await loadHeroViaProxy();
        if (isStale()) return;
      }

      // 若当前在穿主单品配有 360° 环拍视频，自动点亮并支持鼠标/手指左右拖拽旋转
      if (hasHero360) {
        window.__bindDragScrubVideo?.(stage, videoEl);
        const directVideoUrl = (heroItem.turntable_public_url && /^https?:\/\//i.test(heroItem.turntable_public_url))
          ? heroItem.turntable_public_url
          : '';
        const proxyVideoUrl = '/api/companions/' + companionId + '/wardrobe/' + heroItem.id + '/asset?kind=turntable&t=' + encodeURIComponent(heroItem.updated_at || '');
        const videoSig = heroItem.id + ':' + (heroItem.turntable_public_url || heroItem.turntable_video_path);

        const revealHeroVideo = () => {
          if (isStale()) return;
          videoEl.classList.remove('hidden');
          imgEl.classList.add('hidden');
          pill360El?.classList.remove('hidden');
          stage.classList.add('is-360-active');
          stage.dataset.dragScrubActive = '1';
          videoEl.play().catch(() => {});
        };

        if (videoEl.dataset.loadedSig !== videoSig) {
          stopHeroVideo();
          videoEl.dataset.loadedSig = videoSig;
          let videoFallbackDone = false;
          videoEl.onloadeddata = revealHeroVideo;
          videoEl.onerror = async () => {
            if (videoFallbackDone || isStale()) return;
            videoFallbackDone = true;
            try {
              const r = await fetch(proxyVideoUrl, { headers: { Authorization: 'Bearer ' + token } });
              if (!r.ok || isStale()) return;
              const blob = await r.blob();
              if (blob.size < 128 || isStale()) return;
              if (videoEl.dataset.blobUrl) {
                try { URL.revokeObjectURL(videoEl.dataset.blobUrl); } catch {}
              }
              const nextUrl = URL.createObjectURL(blob);
              videoEl.dataset.blobUrl = nextUrl;
              videoEl.src = nextUrl;
            } catch {}
          };
          if (directVideoUrl) {
            videoEl.src = directVideoUrl;
          } else {
            videoEl.onerror();
          }
        } else if (videoEl.readyState >= 2) {
          revealHeroVideo();
        }
      }

      if (isStale()) return;

      if (badgeEl) {
        if (activeDate) {
          badgeEl.textContent = '💕 约会中 · ' + activeDate.title;
          badgeEl.classList.add('is-dating');
        } else {
          badgeEl.textContent = heroItem ? '✨ 今日穿搭大片' : '✨ 人物定妆照';
          badgeEl.classList.remove('is-dating');
        }
      }
      if (capEl) {
        capEl.textContent = wearing.length
          ? '今日在穿：' + wearing.map(i => i.name).join(' + ')
          : (heroItem ? '最近试穿：' + heroItem.name : '点击进入展示柜为她挑新穿搭');
      }
      if (chipsEl) {
        chipsEl.innerHTML = wearing.slice(0, 4).map(i =>
          '<span class="text-[10px] px-2 py-0.5 rounded-full bg-white/20 backdrop-blur border border-white/25">' +
          String(i.name || '').replace(/[&<>"']/g, '') + '</span>'
        ).join('');
      }
      const heroSyncEl = document.getElementById('dash-hero-sync-row');
      if (heroSyncEl) {
        if (wearing.length > 1 && !heroCombo?.matched) {
          heroSyncEl.innerHTML =
            '<span>单品旧照 · 共 ' + wearing.length + ' 件尚未合拍全身</span>' +
            '<button type="button" data-act="hero-render-combo" class="dash-hero-sync-btn">✨ 合拍当前全身</button>';
          heroSyncEl.classList.remove('hidden');
          heroSyncEl.querySelector('[data-act="hero-render-combo"]')?.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            const btn = ev.currentTarget;
            btn.disabled = true;
            btn.textContent = '合拍中…';
            try {
              const r = await fetch('/api/companions/' + companionId + '/wardrobe/outfit-tryon', {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
                body: JSON.stringify({ item_ids: wearing.map(i => i.id) }),
              });
              const out = await r.json().catch(() => ({}));
              if (!r.ok || !out.ok) throw new Error(out.error || out.message || ('HTTP ' + r.status));
              await refreshHeroStage();
              document.getElementById('btn-wardrobe-refresh')?.click();
            } catch {
              btn.disabled = false;
              btn.textContent = '重试合拍';
            }
          });
        } else {
          heroSyncEl.classList.add('hidden');
          heroSyncEl.innerHTML = '';
        }
      }
    } catch { /* ignore */ }
  }

  document.getElementById('dash-hero-stage')?.addEventListener('click', (ev) => {
    const stage = ev.currentTarget;
    if (stage?.dataset?.wasDragged === '1') return;
    document.querySelector('.dash-tab[data-dash-tab="tools"]')?.click();
    const acc = document.querySelector('[data-acc="wardrobe"]');
    const body = acc?.querySelector('.dash-acc-body');
    if (body && body.hidden) acc.querySelector('.dash-acc-head')?.click();
  });

  window.__refreshHeroStage = refreshHeroStage;

  // 延迟等待 load() 拿到 companionId 后自动点亮角色大舞台
  let tries = 0;
  const timer = setInterval(() => {
    tries++;
    if (companionId) { clearInterval(timer); refreshHeroStage(); }
    else if (tries > 25) clearInterval(timer);
  }, 200);
})();

(function initDashboardWorkspace() {
  const tabs = Array.from(document.querySelectorAll('.dash-tab[data-dash-tab]'));
  const ALL_TABS = ['settings', 'stories', 'tools', 'stickers', 'models'];
  function switchDashTab(name) {
    tabs.forEach((btn) => {
      const active = btn.dataset.dashTab === name;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    for (const k of ALL_TABS) {
      document.getElementById('dash-tab-' + k)?.classList.toggle('hidden', k !== name);
    }
    const tabScroller = document.querySelector('#dash-workspace .dash-tab-scroll');
    if (tabScroller) tabScroller.scrollTop = 0;
    if (name === 'stories' && window.__lastEmotionPoints) {
      requestAnimationFrame(() => renderEmotionChart(window.__lastEmotionPoints));
    }
    if (name === 'stickers' && window.XiyuStickerStudio) {
      window.XiyuStickerStudio.mount('#dash-sticker-root', { standalone: false });
    }
    if (name === 'models' && window.XiyuModelPanel) {
      window.XiyuModelPanel.refresh();
    }
  }
  tabs.forEach((btn) => btn.addEventListener('click', () => switchDashTab(btn.dataset.dashTab)));
  document.querySelectorAll('[data-jump-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.jumpTab;
      if (!target) return;
      switchDashTab(target);
      if (window.innerWidth < 860) {
        document.getElementById('dash-workspace')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  });

  // 手风琴项：点击标题行展开/折叠；点行内 toggle 或链接不触发折叠
  const accItems = Array.from(document.querySelectorAll('.dash-acc-item'));
  accItems.forEach((item) => {
    const head = item.querySelector('.dash-acc-head');
    const body = item.querySelector('.dash-acc-body');
    if (!head || !body) return;

    item.querySelectorAll('.dash-acc-stop').forEach((el) => {
      el.addEventListener('click', (e) => e.stopPropagation());
    });

    function toggleItem() {
      const willOpen = body.hidden;
      // 同一个列表内手风琴互斥展开，保持页面简洁
      const list = item.parentElement;
      if (willOpen && list) {
        list.querySelectorAll('.dash-acc-item.open').forEach((other) => {
          if (other === item) return;
          other.classList.remove('open');
          const ob = other.querySelector('.dash-acc-body');
          const oh = other.querySelector('.dash-acc-head');
          if (ob) ob.hidden = true;
          if (oh) oh.setAttribute('aria-expanded', 'false');
        });
      }
      item.classList.toggle('open', willOpen);
      body.hidden = !willOpen;
      head.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    }

    head.addEventListener('click', toggleItem);
    head.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleItem(); }
    });
  });

  // 实时同步折叠行摘要（作息时间 / 主动找你条数）
  const syncSummaries = () => {
    const bed = document.getElementById('dial-bed-time')?.textContent;
    const wake = document.getElementById('dial-wake-time')?.textContent;
    const sleepSub = document.getElementById('acc-sub-sleep');
    if (sleepSub && bed && wake) sleepSub.textContent = `${bed} – ${wake} · 点击调整作息`;
    const target = document.getElementById('proactive-target-val')?.textContent;
    const proOn = document.getElementById('t-proactive')?.checked;
    const proSub = document.getElementById('acc-sub-proactive');
    if (proSub) proSub.textContent = proOn ? `已开启 · 每天约 ${target || 4} 条` : '已关闭 · 点击调整频率';
  };
  document.getElementById('proactive-target-slider')?.addEventListener('input', syncSummaries);
  document.getElementById('t-proactive')?.addEventListener('change', syncSummaries);
  document.getElementById('btn-sleep-save')?.addEventListener('click', () => setTimeout(syncSummaries, 200));
  setTimeout(syncSummaries, 900);
})();

load().catch(e => {
  document.getElementById('loading').classList.add('hidden');
  document.getElementById('no-companion').classList.remove('hidden');
  console.error(e);
}).then(() => { if (companionId) loadSleep(); });

if (window.XiyuUI) window.XiyuUI.registerSW();
