/**
 * 溪语 AI · grid-world — Grid World 页面行为
 *
 * 1. gridnum：在构成网格上逐格搭建数字（本世界的签名动作）
 * 2. 语言切换代理：i18n.js 注入的浮动按钮在 Grid World 中隐藏，
 *    由左栏账号行的 #btn-gw-lang 代为点击并同步标签。
 * 3. 通用主题开关 #btn-gw-theme（浅色 / 深色）。
 *
 * 用法：<div data-gridnum-source="aff-val" id="aff-figure"></div>
 *   读取 source 元素的文本（只取数字），渲染成 5×7 网格字形；source 文本变化
 *   （dashboard.js 写入新好感值）时，单元格按行列顺序逐格重建。
 *   尊重 prefers-reduced-motion（CSS 中关闭过渡）。
 *
 * Copyright (c) 2026 溪语 AI Contributors. MIT License.
 */
(function () {
  // 5×7 点阵，八边形切角风格，与 Chakra Petch 的切角呼应
  const GLYPHS = {
    '0': ['01110', '11011', '11011', '11011', '11011', '11011', '01110'],
    '1': ['00110', '01110', '00110', '00110', '00110', '00110', '01111'],
    '2': ['01110', '11011', '00011', '00110', '01100', '11000', '11111'],
    '3': ['11110', '00011', '00011', '01110', '00011', '00011', '11110'],
    '4': ['00011', '00111', '01011', '11011', '11111', '00011', '00011'],
    '5': ['11111', '11000', '11110', '00011', '00011', '11011', '01110'],
    '6': ['00110', '01100', '11000', '11110', '11011', '11011', '01110'],
    '7': ['11111', '00011', '00011', '00110', '01100', '01100', '01100'],
    '8': ['01110', '11011', '11011', '01110', '11011', '11011', '01110'],
    '9': ['01110', '11011', '11011', '01111', '00011', '00110', '01100'],
  };

  function build(target, value) {
    const digits = String(value).replace(/\D/g, '').slice(0, 3) || '0';
    let wrap = target.querySelector('.gw-num');
    if (!wrap) {
      wrap = document.createElement('span');
      wrap.className = 'gw-num';
      target.appendChild(wrap);
    }
    // 调整字形数量
    while (wrap.children.length < digits.length) {
      const g = document.createElement('span');
      g.className = 'gw-glyph';
      for (let i = 0; i < 35; i++) g.appendChild(document.createElement('i'));
      wrap.appendChild(g);
    }
    while (wrap.children.length > digits.length) wrap.lastElementChild.remove();
    // 逐格点亮：延迟按"行 + 列 + 字位"递增，形成自左上向右下的搭建
    [...digits].forEach((ch, gi) => {
      const rows = GLYPHS[ch] || GLYPHS['0'];
      const cells = wrap.children[gi].children;
      for (let r = 0; r < 7; r++) {
        for (let c = 0; c < 5; c++) {
          const cell = cells[r * 5 + c];
          cell.style.setProperty('--d', String(r * 2 + c + gi * 6));
          cell.classList.toggle('on', rows[r][c] === '1');
        }
      }
    });
    target.setAttribute('data-value', digits);
  }

  function mount(target) {
    const src = document.getElementById(target.dataset.gridnumSource);
    if (!src) return;
    const render = () => build(target, src.textContent.trim());
    render();
    new MutationObserver(render).observe(src, { childList: true, characterData: true, subtree: true });
  }

  function initLangProxy() {
    const proxy = document.getElementById('btn-gw-lang');
    if (!proxy) return;
    const sync = () => {
      // i18n.js 现直接绑定页面内 #btn-gw-lang；仅在存在旧浮动 #xiyu-lang-toggle 时做代理
      const real = document.getElementById('xiyu-lang-toggle');
      if (!real) return;
      proxy.hidden = false;
      proxy.textContent = real.textContent.trim() === 'EN' ? '中' : 'EN';
    };
    if (!proxy.dataset.i18nBound) {
      proxy.addEventListener('click', () => {
        const real = document.getElementById('xiyu-lang-toggle');
        if (!real) return;
        real.click();
        setTimeout(sync, 0);
      });
    }
    setTimeout(sync, 0);
    window.addEventListener('load', sync);
  }

  // 3. 通用主题开关（非控制台页面使用；控制台的 #btn-dash-theme 由 dashboard.js 处理）
  function initThemeButton() {
    const btn = document.getElementById('btn-gw-theme');
    if (!btn || btn.dataset.themeBound === '1') return;
    btn.dataset.themeBound = '1';
    const isDark = () => document.documentElement.getAttribute('data-theme') === 'dark';
    const sync = () => {
      const en = document.documentElement.getAttribute('lang') === 'en';
      btn.textContent = isDark() ? (en ? 'Light' : '浅色') : (en ? 'Dark' : '深色');
    };
    sync();
    btn.addEventListener('click', () => {
      const next = isDark() ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('xiyu_theme', next); } catch {}
      sync();
    });
    window.addEventListener('xiyu:langchange', sync);
  }

  function init() {
    document.querySelectorAll('[data-gridnum-source]').forEach(mount);
    initLangProxy();
    initThemeButton();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
