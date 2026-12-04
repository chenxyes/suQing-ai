/**
 * 全局主题切换（v1.10.0）
 *
 * - localStorage `xiyu_theme` = 'auto' | 'light' | 'dark'，默认 'auto'
 * - 'auto' 跟随 prefers-color-scheme：浏览器换深色 → 网页立刻换
 * - 渲染前必须立刻写 <html data-theme>，避免闪烁。所以本脚本不能 defer，
 *   要在 <head> 内 sync 加载，或者由每个页面的 inline pre-script 先把
 *   data-theme 写上，再异步加载 theme.js 注入切换按钮。
 *
 * Copyright (c) 2026 溪语 AI Contributors. MIT License.
 */
(function () {
  const KEY = 'xiyu_theme';
  function getPref() {
    try { return localStorage.getItem(KEY) || 'auto'; } catch { return 'auto'; }
  }
  function setPref(v) {
    try { localStorage.setItem(KEY, v); } catch {}
  }
  function systemDark() {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  function effectiveTheme(pref) {
    if (pref === 'dark') return 'dark';
    if (pref === 'light') return 'light';
    return systemDark() ? 'dark' : 'light';
  }
  function apply(pref) {
    const t = effectiveTheme(pref);
    document.documentElement.setAttribute('data-theme', t);
  }
  // 立即应用（如果 inline pre-script 漏掉这步，至少补上）
  apply(getPref());

  // 监听系统主题变化（仅 auto 模式响应）
  if (window.matchMedia) {
    try {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        if (getPref() === 'auto') apply('auto');
      });
    } catch {}
  }

  // 注入切换控件（优先页面内已存在按钮或挂载点，无挂载点时退回浮动按钮）
  function isDark() {
    return document.documentElement.getAttribute('data-theme') === 'dark';
  }
  function bindInlineButton(btn) {
    if (!btn || btn.dataset.themeBound === '1') return;
    btn.dataset.themeBound = '1';
    const sync = () => {
      const en = document.documentElement.getAttribute('lang') === 'en';
      btn.textContent = isDark() ? (en ? 'Light' : '浅色') : (en ? 'Dark' : '深色');
    };
    sync();
    btn.addEventListener('click', () => {
      const next = isDark() ? 'light' : 'dark';
      setPref(next);
      apply(next);
      sync();
    });
    window.addEventListener('xiyu:langchange', sync);
  }

  function injectToggle() {
    const existing = document.querySelector('#btn-gw-theme, #btn-dash-theme, #btn-pg-theme, [data-gw-theme-btn]');
    if (existing) {
      if (existing.id === 'btn-gw-theme') bindInlineButton(existing);
      return;
    }
    const mount = document.querySelector('[data-gw-controls], .gw-topbar-actions, .gw-account');
    if (mount) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'btn-gw-theme';
      btn.className = 'gw-account-btn';
      btn.title = '切换浅色 / 深色';
      bindInlineButton(btn);
      mount.appendChild(btn);
      return;
    }
    if (document.getElementById('xiyu-theme-toggle')) return;

    function showBubble(text, ms) {
      let b = document.getElementById('xiyu-theme-bubble');
      if (!b) {
        b = document.createElement('div');
        b.id = 'xiyu-theme-bubble';
        b.className = 'xiyu-theme-bubble';
        b.setAttribute('role', 'status');
        b.setAttribute('aria-live', 'polite');
        document.body.appendChild(b);
      }
      b.textContent = text;
      b.classList.add('show');
      clearTimeout(b._t);
      b._t = setTimeout(() => b.classList.remove('show'), ms);
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'xiyu-theme-toggle';
    btn.className = 'xiyu-theme-toggle';
    function render() {
      const pref = getPref();
      const label = pref === 'auto' ? '跟随系统' : pref === 'dark' ? '深色' : '浅色';
      btn.textContent = pref === 'dark' ? '🌙' : pref === 'light' ? '☀️' : '🌓';
      btn.title = '主题：' + label + '（点击切换：跟随系统 → 浅色 → 深色）';
      btn.setAttribute('aria-label', '切换主题，当前：' + label);
    }
    render();
    btn.addEventListener('click', () => {
      const order = ['auto', 'light', 'dark'];
      const cur = getPref();
      const next = order[(order.indexOf(cur) + 1) % order.length];
      setPref(next);
      apply(next);
      render();
      showBubble(next === 'auto' ? '已切换：跟随系统' : next === 'dark' ? '已切换：深色模式' : '已切换：浅色模式', 1600);
    });
    document.body.appendChild(btn);

    // 首次访问引导一次（让用户知道右下角能切深 / 浅色）
    try {
      if (!localStorage.getItem('xiyu_theme_hint_seen')) {
        setTimeout(() => showBubble('切换深色 / 浅色 →', 5000), 900);
        localStorage.setItem('xiyu_theme_hint_seen', '1');
      }
    } catch {}
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectToggle);
  } else {
    injectToggle();
  }
})();
