/**
 * Image generation 提供商抽象层
 *
 * 支持的 provider（按国内常用优先）：
 *   - zhipu       智谱 CogView-4   （默认；OpenAI 兼容图像格式）
 *   - qwen        阿里通义万相      （DashScope wanx-v1，异步任务）
 *   - doubao      豆包 (火山方舟)    （OpenAI 兼容 image generation）
 *   - wenxin      百度文心一格      （AI Studio / 千帆 image API）
 *   - openai      OpenAI DALL-E/gpt-image-1
 *   - openrouter  OpenRouter 聚合（默认 openai/gpt-image-1；走 chat/completions+modalities=['image']）
 *
 * 切换方式：.env 中 IMAGE_PROVIDER=zhipu/qwen/doubao/wenxin/openai/openrouter
 *
 * Copyright (c) 2026 溪语 AI Contributors. MIT License.
 */

import { log } from '../logger.mjs';
import { getAppSetting, setAppSetting, deleteAppSetting } from '../db.mjs';
import { assertSafeOutboundUrl, validateOutboundHostDns } from '../security/netguard.mjs';
import { customImage, customProviderStatus, readProviderSetting, validateCustomConfig } from './custom.mjs';
const NATIVE_FETCH = globalThis.fetch;
const setting = readProviderSetting;
const active = () => (setting('IMAGE_PROVIDER') || 'zhipu').toLowerCase();

// ─── 智谱 CogView ─────────────────────────────────────────────────────────
// ── v1.21.2: per-provider 尺寸 best-fit ───────────────────────────────────
// 请求比例 → 该家最近的合法档位（竖配竖、横配横）。各家档位以当前文档为准：
// zhipu cogview: 864x1152(3:4)/1152x864 ✓ · qwen wanx: 720*1280/1280*720 ·
// openai gpt-image-1: 1024x1536/1536x1024（dall-e-3 则 1024x1792/1792x1024）·
// doubao/wenxin: OpenAI 兼容，透传 WxH · 302ai/openrouter: chat 模态无原生参数，
// 文本声明=尽力而为（实测 gemini 文本无效，靠 i2i 参考图比例 + 落地裁切兜底）。
function bestFitSize(size, { square, portrait, landscape }) {
  const [w, h] = String(size || '1024x1024').split(/[x*]/).map(Number);
  if (!w || !h || w === h) return square;
  return h > w ? portrait : landscape;
}

const TEXT_ONLY_IMAGE_PROVIDERS = new Set(['zhipu', 'qwen', 'doubao', 'wenxin', 'openai']);

function hasCallerReferenceInput(referenceImage) {
  return Array.isArray(referenceImage) || referenceImage != null;
}

function extractImageCallOpts(thirdArg) {
  const isObj = thirdArg && typeof thirdArg === 'object' && !Array.isArray(thirdArg);
  return {
    opts: isObj ? thirdArg : {},
    refImage: isObj ? (thirdArg.referenceImage ?? null) : (thirdArg ?? null),
  };
}

function resolveBuiltinKey(opts, envNames = []) {
  if (opts?.strictApiKey) return String(opts.apiKey || '').trim();
  if (opts?.apiKey && String(opts.apiKey).trim()) return String(opts.apiKey).trim();
  for (const name of envNames) {
    const val = String(process.env[name] || '').trim();
    if (val) return val;
  }
  return '';
}

async function zhipuGenerate(prompt, size, thirdArg = null) {
  const { opts } = extractImageCallOpts(thirdArg);
  size = bestFitSize(size, { square: '1024x1024', portrait: '864x1152', landscape: '1152x864' });
  const key = resolveBuiltinKey(opts, ['ZHIPU_API_KEY']);
  if (!key) throw new Error('ZHIPU_API_KEY 未配置');
  const model = String(opts.model || process.env.IMAGE_MODEL || process.env.ZHIPU_IMAGE_MODEL || 'cogview-4').trim();
  const resp = await fetch('https://open.bigmodel.cn/api/paas/v4/images/generations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt, size }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!resp.ok) throw new Error(`Zhipu HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = await resp.json();
  const url = data?.data?.[0]?.url;
  if (!url) throw new Error('Zhipu 响应无 URL');
  return url;
}

// ─── 通义万相（DashScope，异步任务模式） ──────────────────────────────────
async function qwenGenerate(prompt, size, thirdArg = null) {
  const { opts } = extractImageCallOpts(thirdArg);
  size = bestFitSize(size, { square: '1024x1024', portrait: '720x1280', landscape: '1280x720' });
  const key = resolveBuiltinKey(opts, ['QWEN_API_KEY', 'DASHSCOPE_API_KEY']);
  if (!key) throw new Error('QWEN_API_KEY 未配置');
  const model = String(opts.model || process.env.IMAGE_MODEL || 'wanx-v1').trim();
  // 1. 提交任务
  const create = await fetch(
    'https://dashscope.aliyuncs.com/api/v1/services/aigc/text2image/image-synthesis',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'X-DashScope-Async': 'enable',
      },
      body: JSON.stringify({
        model,
        input: { prompt },
        parameters: { size: size.replace('x', '*'), n: 1 },
      }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!create.ok) throw new Error(`Qwen create HTTP ${create.status}: ${(await create.text()).slice(0, 200)}`);
  const { output } = await create.json();
  const taskId = output?.task_id;
  if (!taskId) throw new Error('Qwen 未返回 task_id');
  // 2. 轮询
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const q = await fetch(`https://dashscope.aliyuncs.com/api/v1/tasks/${taskId}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!q.ok) throw new Error(`Qwen poll HTTP ${q.status}: ${(await q.text()).slice(0, 200)}`);
    const { output: o } = await q.json();
    if (o?.task_status === 'SUCCEEDED') {
      const url = o.results?.[0]?.url;
      if (!url) throw new Error('Qwen SUCCEEDED 但无 URL');
      return url;
    }
    if (o?.task_status === 'FAILED') throw new Error(`Qwen FAILED: ${o.message || ''}`);
  }
  throw new Error('Qwen 任务超时');
}

// ─── 豆包图像（火山方舟 OpenAI 兼容） ─────────────────────────────────────
async function doubaoGenerate(prompt, size, thirdArg = null) {
  const { opts } = extractImageCallOpts(thirdArg);
  const key = resolveBuiltinKey(opts, ['DOUBAO_API_KEY']);
  if (!key) throw new Error('DOUBAO_API_KEY 未配置');
  const model = String(opts.model || process.env.IMAGE_MODEL || '').trim();
  if (!model) throw new Error('豆包图像需 IMAGE_MODEL=接入点ID');
  const resp = await fetch('https://ark.cn-beijing.volces.com/api/v3/images/generations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt, size, response_format: 'url' }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!resp.ok) throw new Error(`Doubao HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = await resp.json();
  const url = data?.data?.[0]?.url;
  if (!url) throw new Error('Doubao 响应无 URL');
  return url;
}

// ─── 百度文心一格（千帆） ─────────────────────────────────────────────────
async function wenxinGenerate(prompt, size, thirdArg = null) {
  const { opts } = extractImageCallOpts(thirdArg);
  const key = resolveBuiltinKey(opts, ['WENXIN_API_KEY']);
  if (!key) throw new Error('WENXIN_API_KEY 未配置');
  const model = String(opts.model || process.env.IMAGE_MODEL || 'irag-1.0').trim();
  // 千帆 v2 OpenAI 兼容图像接口
  const resp = await fetch('https://qianfan.baidubce.com/v2/images/generations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt, size }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!resp.ok) throw new Error(`Wenxin HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = await resp.json();
  const url = data?.data?.[0]?.url;
  if (!url) throw new Error('Wenxin 响应无 URL');
  return url;
}

// ─── OpenAI DALL-E / gpt-image-1 ─────────────────────────────────────────
async function openaiGenerate(prompt, size, thirdArg = null) {
  const opts = thirdArg && typeof thirdArg === 'object' && !Array.isArray(thirdArg) ? thirdArg : {};
  const key = opts.strictApiKey
    ? String(opts.apiKey || '').trim()
    : String(opts.apiKey || process.env.OPENAI_API_KEY || '').trim();
  if (!key) throw new Error('OPENAI_API_KEY 未配置');
  const model = opts.model || process.env.IMAGE_MODEL || 'gpt-image-1';
  const base = String(opts.baseURL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  if (opts.baseURL) {
    assertSafeOutboundUrl(base, { allowHttp: false, allowLoopback: false });
    if (globalThis.fetch === NATIVE_FETCH || opts.dnsLookup) {
      await validateOutboundHostDns(base, { allowLoopback: false, lookup: opts.dnsLookup || null });
    }
  }
  size = /dall-e/i.test(model)
    ? bestFitSize(size, { square: '1024x1024', portrait: '1024x1792', landscape: '1792x1024' })
    : bestFitSize(size, { square: '1024x1024', portrait: '1024x1536', landscape: '1536x1024' });
  const resp = await fetch(`${base}/images/generations`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt, size, n: 1 }),
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  });
  if (!resp.ok) throw new Error(`OpenAI HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = await resp.json();
  // 兼容 url 或 b64_json
  if (data?.data?.[0]?.url) return data.data[0].url;
  if (data?.data?.[0]?.b64_json) return `data:image/png;base64,${data.data[0].b64_json}`;
  throw new Error('OpenAI 响应无 URL/base64');
}

// ─── xAI Grok Imagine（支持原生与中转；自动兼容单图编辑/文生图） ─────────────
async function xaiGenerate(prompt, size, thirdArg = null) {
  const isObj = thirdArg && typeof thirdArg === 'object' && !Array.isArray(thirdArg);
  const opts = isObj ? thirdArg : {};
  const refInput = isObj ? opts.referenceImage : thirdArg;
  const refs = Array.isArray(refInput) ? refInput.filter(Boolean) : (refInput ? [refInput] : []);
  const key = opts.strictApiKey
    ? String(opts.apiKey || '').trim()
    : String(opts.apiKey || process.env.XAI_API_KEY || '').trim();
  if (!key) throw new Error('XAI_API_KEY 未配置');
  const baseURL = String(opts.baseURL || process.env.XAI_BASE_URL || 'https://api.x.ai/v1').trim().replace(/\/+$/, '');
  if (opts.baseURL) {
    assertSafeOutboundUrl(baseURL, { allowHttp: false, allowLoopback: false });
    if (globalThis.fetch === NATIVE_FETCH || opts.dnsLookup) {
      await validateOutboundHostDns(baseURL, { allowLoopback: false, lookup: opts.dnsLookup || null });
    }
  }
  const model = String(opts.model || process.env.XAI_IMAGE_MODEL || 'grok-2-image').trim();
  const editMode = ['multi', 'single', 'none'].includes(opts.editMode) ? opts.editMode : 'single';

  if (refs.length > 0 && editMode !== 'none') {
    const refSlice = editMode === 'single' ? refs.slice(0, 1) : refs;
    return customImage(prompt, size, {
      referenceImage: refSlice,
      model,
      editMode,
      allowGenerationFallback: opts.allowGenerationFallback,
      enforceSafePublicUrl: Boolean(opts.strictApiKey || opts.baseURL),
      dnsLookup: opts.dnsLookup || null,
      configOverride: { baseURL, apiKey: key, model },
    });
  }

  const resp = await fetch(`${baseURL}/images/generations`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt, n: 1 }),
    redirect: 'error',
    signal: AbortSignal.timeout(90_000),
  });
  if (!resp.ok) throw new Error(`xAI HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = await resp.json();
  if (data?.data?.[0]?.url) return data.data[0].url;
  if (data?.data?.[0]?.b64_json) return `data:image/png;base64,${data.data[0].b64_json}`;
  throw new Error('xAI 响应无 URL/base64');
}

// ─── OpenRouter 聚合（图像生成走 chat completions + modalities） ──────────
// OpenRouter 不暴露原生 /v1/images/generations，要靠图像能力的 chat 模型
// 配合 modalities: ['image', 'text']，响应里 message.images[].image_url.url 是结果。
// 默认 model openai/gpt-5.4-image-2（ChatGPT 最新生图）；可换 google/gemini-2.5-flash-image 等。
// v1.10.31 fallback chain：主 model → IMAGE_MODEL_FALLBACK_1 → IMAGE_MODEL_FALLBACK_2 / 内置默认
async function openrouterCall(prompt, size, model, refImage = null, authOpts = {}) {
  const key = resolveBuiltinKey(authOpts, ['OPENROUTER_API_KEY']);
  if (!key) throw new Error('OPENROUTER_API_KEY 未配置');
  const sizedPrompt = size ? `${prompt}\n\n[尺寸要求: ${size}]` : prompt;

  // v1.10.53 + wardrobe try-on: 支持单张或多张参考图（人物定妆照 + 商品图）
  const refList = Array.isArray(refImage) ? refImage.filter(Boolean) : (refImage ? [refImage] : []);
  const content = refList.length
    ? [
        { type: 'text', text: sizedPrompt },
        ...refList.map(url => ({ type: 'image_url', image_url: { url } })),
      ]
    : sizedPrompt;

  const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      // 开源默认用仓库地址；生产用 .env OPENROUTER_REFERRER 注入自有域名
      'HTTP-Referer': process.env.OPENROUTER_REFERRER || 'https://github.com/dimang01/xiyu-ai',
      'X-Title': 'xiyu-ai',
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content }],
      modalities: ['image', 'text'],
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!resp.ok) throw new Error(`OpenRouter HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
  const data = await resp.json();
  const msg = data?.choices?.[0]?.message;

  // 主路径：message.images[]
  const imgs = Array.isArray(msg?.images) ? msg.images : [];
  for (const it of imgs) {
    const u = it?.image_url?.url || it?.url || (typeof it === 'string' ? it : null);
    if (u) return u;
  }
  // 备用：content 里可能是 markdown ![](url) 或直链或 base64
  const ct = typeof msg?.content === 'string' ? msg.content : '';
  const md = ct.match(/!\[[^\]]*\]\(([^)]+)\)/);
  if (md) return md[1];
  const link = ct.match(/(https?:\/\/[^\s)]+\.(?:png|jpg|jpeg|webp|gif))/i);
  if (link) return link[1];
  const b64 = ct.match(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/);
  if (b64) return b64[0];

  throw new Error(`OpenRouter 响应无图像: ${JSON.stringify(data).slice(0, 300)}`);
}

async function openrouterGenerate(prompt, size, thirdArg = null) {
  const { opts, refImage } = extractImageCallOpts(thirdArg);
  const chain = [
    opts.model ? String(opts.model).trim() : null,
    process.env.IMAGE_MODEL || 'openai/gpt-5.4-image-2',
    process.env.IMAGE_MODEL_FALLBACK_1 || 'openai/gpt-5-image-mini',
    process.env.IMAGE_MODEL_FALLBACK_2 || 'google/gemini-2.5-flash-image',
  ].filter((m, i, arr) => m && arr.indexOf(m) === i);  // 去重
  let lastErr = null;
  for (const m of chain) {
    try {
      const url = await openrouterCall(prompt, size, m, refImage, opts);
      if (chain.indexOf(m) > 0) log('warn', `[image] openrouter fallback 命中 model=${m}`);
      return url;
    } catch (e) {
      lastErr = e;
      log('warn', `[image] openrouter model=${m} 失败: ${e.message.slice(0, 120)}`);
    }
  }
  throw new Error(`OpenRouter 全链失败 (${chain.length} 个 model): ${lastErr?.message || 'unknown'}`);
}

// ─── 302.ai 中转（OpenAI 兼容；图走 chat/completions+modalities，结果以托管 URL 回，
//     由上方 openrouter 同款的 markdown / 直链解析兜住）。OpenRouter 欠费时顶上。
async function ai302Call(prompt, size, model, refImage = null, authOpts = {}) {
  const key = resolveBuiltinKey(authOpts, ['AI302_API_KEY']);
  if (!key) throw new Error('AI302_API_KEY 未配置');
  const sizedPrompt = size ? `${prompt}\n\n[尺寸要求: ${size}]` : prompt;
  const refList = Array.isArray(refImage) ? refImage.filter(Boolean) : (refImage ? [refImage] : []);
  const content = refList.length
    ? [{ type: 'text', text: sizedPrompt }, ...refList.map(url => ({ type: 'image_url', image_url: { url } }))]
    : sizedPrompt;
  const resp = await fetch('https://api.302.ai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content }], modalities: ['image', 'text'] }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!resp.ok) throw new Error(`302 HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
  const data = await resp.json();
  const msg = data?.choices?.[0]?.message;
  const imgs = Array.isArray(msg?.images) ? msg.images : [];
  for (const it of imgs) { const u = it?.image_url?.url || it?.url || (typeof it === 'string' ? it : null); if (u) return u; }
  const ct = typeof msg?.content === 'string' ? msg.content : '';
  const md = ct.match(/!\[[^\]]*\]\(([^)]+)\)/); if (md) return md[1];
  const link = ct.match(/(https?:\/\/[^\s)]+\.(?:png|jpg|jpeg|webp|gif))/i); if (link) return link[1];
  const b64 = ct.match(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/); if (b64) return b64[0];
  throw new Error(`302 响应无图像: ${JSON.stringify(data).slice(0, 300)}`);
}

async function ai302Generate(prompt, size, thirdArg = null) {
  const { opts, refImage } = extractImageCallOpts(thirdArg);
  const chain = [
    opts.model ? String(opts.model).trim() : null,
    process.env.AI302_IMAGE_MODEL || 'gemini-2.5-flash-image',
    process.env.AI302_IMAGE_MODEL_FALLBACK || 'gemini-2.0-flash-preview-image-generation',
  ].filter((m, i, arr) => m && arr.indexOf(m) === i);
  let lastErr = null;
  for (const m of chain) {
    try {
      const url = await ai302Call(prompt, size, m, refImage, opts);
      if (chain.indexOf(m) > 0) log('warn', `[image] 302 fallback 命中 model=${m}`);
      return url;
    } catch (e) {
      lastErr = e;
      log('warn', `[image] 302 model=${m} 失败: ${e.message.slice(0, 120)}`);
    }
  }
  throw new Error(`302 全链失败: ${lastErr?.message || 'unknown'}`);
}

const REGISTRY = {
  custom: customImage,
  xai: xaiGenerate,
  zhipu: zhipuGenerate,
  qwen: qwenGenerate,
  doubao: doubaoGenerate,
  wenxin: wenxinGenerate,
  openai: openaiGenerate,
  openrouter: openrouterGenerate,
  '302ai': ai302Generate,
};

export const IMAGE_PROFILE_PROVIDERS = Object.freeze([
  'custom',
  'xai',
  'openai',
  'openrouter',
  '302ai',
  'zhipu',
  'qwen',
  'doubao',
  'wenxin',
]);

const IMAGE_PROFILES_META_KEY = 'IMAGE_PROFILES_JSON';
const imageProfileKeySettingId = id => `IMAGE_PROFILE_KEY:${id}`;

const PROVIDER_ENV_KEY_MAP = Object.freeze({
  xai: 'XAI_API_KEY',
  zhipu: 'ZHIPU_API_KEY',
  qwen: 'QWEN_API_KEY',
  doubao: 'DOUBAO_API_KEY',
  wenxin: 'WENXIN_API_KEY',
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  '302ai': 'AI302_API_KEY',
});

function maskSecretValue(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '***';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

function readStoredProfilesMeta() {
  const raw = getAppSetting(IMAGE_PROFILES_META_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(p => p && typeof p === 'object' && p.id) : [];
  } catch {
    return [];
  }
}

function writeStoredProfilesMeta(list) {
  setAppSetting(IMAGE_PROFILES_META_KEY, JSON.stringify(list));
}

const OFFICIAL_IMAGE_PROVIDER_HOSTS = Object.freeze({
  openrouter: new Set(['openrouter.ai']),
  xai: new Set(['api.x.ai']),
  '302ai': new Set(['api.302.ai']),
  zhipu: new Set(['open.bigmodel.cn']),
  qwen: new Set(['dashscope.aliyuncs.com']),
  doubao: new Set(['ark.cn-beijing.volces.com']),
  wenxin: new Set(['qianfan.baidubce.com']),
  openai: new Set(['api.openai.com']),
});

export function isOfficialImageProviderBaseUrl(provider, baseUrl) {
  const trimmed = String(baseUrl || '').trim();
  if (!trimmed) return provider !== 'custom';
  if (provider === 'custom') return false;
  const allowedHosts = OFFICIAL_IMAGE_PROVIDER_HOSTS[provider];
  if (!allowedHosts) return false;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'https:'
      && !u.username
      && !u.password
      && allowedHosts.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function readProfileSecretKey(profile) {
  if (!profile?.id) return '';
  const stored = getAppSetting(imageProfileKeySettingId(profile.id));
  if (stored && String(stored).trim()) return String(stored).trim();
  if (!isOfficialImageProviderBaseUrl(profile.provider, profile.base_url)) {
    return '';
  }
  const envName = PROVIDER_ENV_KEY_MAP[profile.provider];
  return envName ? String(process.env[envName] || '').trim() : '';
}

function sanitizeImageProfile(meta) {
  const rawKey = readProfileSecretKey(meta);
  const provider = IMAGE_PROFILE_PROVIDERS.includes(meta.provider) ? meta.provider : 'custom';
  const baseUrl = String(meta.base_url || '').trim();
  const model = String(meta.model || '').trim();
  const keyConfigured = Boolean(rawKey);
  const configured = Boolean(keyConfigured && model && (provider !== 'custom' || baseUrl));
  return {
    id: meta.id,
    name: String(meta.name || meta.model || meta.id).trim(),
    provider,
    base_url: baseUrl,
    model,
    edit_mode: ['multi', 'single', 'none'].includes(meta.edit_mode) ? meta.edit_mode : 'multi',
    style_hint: String(meta.style_hint || '').trim(),
    key_configured: keyConfigured,
    masked_key: maskSecretValue(rawKey),
    is_builtin: false,
    configured,
    created_at: meta.created_at || null,
    updated_at: meta.updated_at || null,
  };
}

function buildBuiltinDefaultProfile() {
  const info = getActiveImageProvider();
  const caps = getImageProviderCapabilities(info.id);
  return {
    id: 'default',
    name: `全局默认（${info.id} · ${info.model}）`,
    provider: info.id,
    base_url: info.id === 'custom' ? (setting('IMAGE_BASE_URL') || '') : '',
    model: info.model,
    edit_mode: caps.multiReferenceImage ? 'multi' : 'none',
    style_hint: '跟随系统主生图配置',
    key_configured: info.configured,
    masked_key: info.configured ? '已配置' : '',
    is_builtin: true,
    configured: info.configured,
    created_at: null,
    updated_at: null,
  };
}

export function listImageProfiles({ includeBuiltinDefault = true } = {}) {
  const customList = readStoredProfilesMeta().map(sanitizeImageProfile);
  return includeBuiltinDefault ? [buildBuiltinDefaultProfile(), ...customList] : customList;
}

export function getImageProfileCapabilities(profileId = null) {
  const pid = String(profileId || '').trim();
  if (!pid || pid === 'default') {
    const info = getActiveImageProvider();
    const caps = getImageProviderCapabilities(info.id);
    return {
      profileId: 'default',
      provider: info.id,
      model: info.model,
      editMode: caps.multiReferenceImage ? 'multi' : 'none',
    };
  }
  const found = readStoredProfilesMeta().find(p => p.id === pid);
  if (!found) {
    const info = getActiveImageProvider();
    const caps = getImageProviderCapabilities(info.id);
    return {
      profileId: 'default',
      provider: info.id,
      model: info.model,
      editMode: caps.multiReferenceImage ? 'multi' : 'none',
    };
  }
  return {
    profileId: found.id,
    provider: found.provider,
    model: found.model,
    editMode: ['multi', 'single', 'none'].includes(found.edit_mode)
      ? found.edit_mode
      : (found.provider === 'xai' ? 'single' : 'multi'),
  };
}

export function saveImageProfile(input = {}) {
  const rawId = String(input.id || '').trim();
  const isNew = !rawId;
  const id = isNew
    ? `imgp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    : rawId;
  if (!/^[a-zA-Z0-9_-]{2,48}$/.test(id) || id === 'default') {
    throw new Error('生图配置 ID 仅支持 2-48 位字母/数字/_/-，且不能为 default');
  }

  const list = readStoredProfilesMeta();
  const idx = list.findIndex(p => p.id === id);
  const prev = idx >= 0 ? list[idx] : null;

  const provider = IMAGE_PROFILE_PROVIDERS.includes(String(input.provider || prev?.provider || '').trim().toLowerCase())
    ? String(input.provider || prev?.provider).trim().toLowerCase()
    : 'custom';
  const name = String(input.name ?? prev?.name ?? '').trim().slice(0, 40);
  if (!name) throw new Error('请填写引擎名称（如：GPT 精准叠穿 / Grok 氛围大片）');
  const model = String(input.model ?? prev?.model ?? '').trim().slice(0, 120);
  if (!model || /[\x00-\x1f\x7f]/.test(model)) throw new Error('请填写有效的模型 ID');
  const baseUrl = String(input.base_url ?? prev?.base_url ?? '').trim().slice(0, 300);
  if (baseUrl) {
    assertSafeOutboundUrl(baseUrl, { allowHttp: false, allowLoopback: false });
  }
  const editMode = ['multi', 'single', 'none'].includes(input.edit_mode)
    ? input.edit_mode
    : (prev?.edit_mode || (provider === 'xai' ? 'single' : 'multi'));
  const styleHint = String(input.style_hint ?? prev?.style_hint ?? '').trim().slice(0, 120);

  const inputKey = typeof input.api_key === 'string' ? input.api_key.trim() : '';
  const clearApiKey = input.clear_api_key === true;
  const sameBaseUrlOrigin = !prev?.base_url || !baseUrl || (() => {
    try { return new URL(prev.base_url).origin === new URL(baseUrl).origin; } catch { return false; }
  })();
  const prevStoredKey = prev && !clearApiKey && sameBaseUrlOrigin
    ? String(getAppSetting(imageProfileKeySettingId(id)) || '').trim()
    : '';
  const allowEnvFallback = isOfficialImageProviderBaseUrl(provider, baseUrl);
  const envFallbackKey = allowEnvFallback && PROVIDER_ENV_KEY_MAP[provider]
    ? String(process.env[PROVIDER_ENV_KEY_MAP[provider]] || '').trim()
    : '';
  const finalKey = inputKey || prevStoredKey || envFallbackKey;

  if (provider === 'custom') {
    if (!baseUrl) throw new Error('自定义 OpenAI 兼容中转必须填写 Base URL');
    if (!finalKey) throw new Error('请填写 API Key');
    validateCustomConfig({ baseURL: baseUrl, apiKey: finalKey, model });
  } else {
    if (baseUrl) validateCustomConfig({ baseURL: baseUrl, apiKey: finalKey || 'placeholder_key', model });
    if (!finalKey) throw new Error(`请填写 ${provider} API Key`);
  }

  const nowIso = new Date().toISOString();
  const meta = {
    id,
    name,
    provider,
    base_url: baseUrl,
    model,
    edit_mode: editMode,
    style_hint: styleHint,
    created_at: prev?.created_at || nowIso,
    updated_at: nowIso,
  };
  if (inputKey) {
    setAppSetting(imageProfileKeySettingId(id), inputKey, { secret: 1 });
  } else if (clearApiKey || (prev && !sameBaseUrlOrigin)) {
    deleteAppSetting(imageProfileKeySettingId(id));
  }
  if (idx >= 0) list[idx] = meta;
  else list.push(meta);
  writeStoredProfilesMeta(list);
  return sanitizeImageProfile(meta);
}

export function deleteImageProfile(profileId) {
  const pid = String(profileId || '').trim();
  if (!pid || pid === 'default') return false;
  const list = readStoredProfilesMeta();
  const next = list.filter(p => p.id !== pid);
  if (next.length === list.length) return false;
  writeStoredProfilesMeta(next);
  deleteAppSetting(imageProfileKeySettingId(pid));
  return true;
}

/**
 * 统一生图接口。返回图片 URL（或 base64 data URL）。
 * v1.10.52: 所有 provider 输出后自动过 beautify 滤镜（可 IMAGE_BEAUTIFY_ENABLED=false 关）。
 * v2.2: 支持通过 imageProfileId 动态切换不同生图引擎与兼容模式。
 */
export async function imageGenerate(prompt, {
  size = '1024x1024',
  referenceImage = null,
  model = null,
  inputFidelity = null,
  background = null,
  skipBeautify = false,
  imageProfileId = null,
  allowGenerationFallback = true,
  dnsLookup = null,
} = {}) {
  let rawUrl;
  const pid = String(imageProfileId || '').trim();
  const profileMeta = pid && pid !== 'default'
    ? readStoredProfilesMeta().find(p => p.id === pid)
    : null;

  if (profileMeta) {
    const profileKey = readProfileSecretKey(profileMeta);
    if (!profileKey) {
      throw new Error('生图引擎配置档缺少有效 API Key');
    }
    const effectiveModel = model || profileMeta.model;
    const editMode = ['multi', 'single', 'none'].includes(profileMeta.edit_mode) ? profileMeta.edit_mode : 'multi';
    const hasCallerRefs = Array.isArray(referenceImage) || referenceImage != null;
    const rawRefList = Array.isArray(referenceImage) ? referenceImage : (referenceImage != null ? [referenceImage] : []);
    const hasBlankOrEmptyCallerRefs = hasCallerRefs && !rawRefList.some(x => typeof x === 'string' && x.trim());
    if (allowGenerationFallback === false && (editMode === 'none' || hasBlankOrEmptyCallerRefs)) {
      throw new Error(editMode === 'none'
        ? 'image profile edit_mode=none and generation fallback forbidden'
        : 'image profile reference images invalid and generation fallback forbidden');
    }
    const rawRefs = rawRefList.filter(x => typeof x === 'string' && x.trim());
    const boundedRef = editMode === 'none'
      ? null
      : (editMode === 'single' ? (rawRefs[0] || null) : referenceImage);
    const effectivePrompt = profileMeta.style_hint && !/跟随/.test(profileMeta.style_hint)
      ? `${prompt}\n[STYLE PREFERENCE]: ${profileMeta.style_hint}`
      : prompt;
    log('debug', `[image] profile=${profileMeta.id} provider=${profileMeta.provider} model=${effectiveModel} editMode=${editMode}`);

    if (profileMeta.provider === 'custom' || (profileMeta.base_url && profileMeta.provider !== 'xai')) {
      rawUrl = await customImage(effectivePrompt, size, {
        referenceImage: boundedRef,
        allowGenerationFallback,
        model: effectiveModel,
        inputFidelity,
        background,
        editMode,
        enforceSafePublicUrl: true,
        dnsLookup,
        configOverride: { baseURL: profileMeta.base_url, apiKey: profileKey, model: effectiveModel },
      });
    } else if (profileMeta.provider === 'xai') {
      rawUrl = await xaiGenerate(effectivePrompt, size, {
        referenceImage: boundedRef,
        allowGenerationFallback,
        model: effectiveModel,
        apiKey: profileKey,
        strictApiKey: true,
        dnsLookup,
        baseURL: profileMeta.base_url || undefined,
        editMode,
      });
    } else if (profileMeta.provider === 'openai') {
      if (allowGenerationFallback === false && hasCallerReferenceInput(referenceImage)) {
        throw new Error('image provider openai does not support reference-image editing and generation fallback is forbidden');
      }
      rawUrl = await openaiGenerate(effectivePrompt, size, {
        apiKey: profileKey,
        strictApiKey: true,
        dnsLookup,
        model: effectiveModel,
        baseURL: profileMeta.base_url || undefined,
      });
    } else {
      if (allowGenerationFallback === false && TEXT_ONLY_IMAGE_PROVIDERS.has(profileMeta.provider) && hasCallerReferenceInput(referenceImage)) {
        throw new Error(`image provider ${profileMeta.provider} does not support reference-image editing and generation fallback is forbidden`);
      }
      const fnProfile = REGISTRY[profileMeta.provider];
      if (!fnProfile) throw new Error(`未知生图引擎类型 ${profileMeta.provider}`);
      rawUrl = await fnProfile(effectivePrompt, size, {
        referenceImage: boundedRef,
        allowGenerationFallback,
        apiKey: profileKey,
        strictApiKey: true,
        model: effectiveModel,
      });
    }
  } else {
    if (pid && pid !== 'default') {
      log('warn', `[image] profile=${pid} 不存在，自动回退全局默认生图引擎`);
    }
    const ACTIVE = active();
    const fn = REGISTRY[ACTIVE];
    if (!fn) throw new Error(`未知 IMAGE_PROVIDER=${ACTIVE}。可选：${Object.keys(REGISTRY).join(', ')}`);
    const hasCallerRefs = hasCallerReferenceInput(referenceImage);
    if (allowGenerationFallback === false && TEXT_ONLY_IMAGE_PROVIDERS.has(ACTIVE) && hasCallerRefs) {
      throw new Error(`image provider ${ACTIVE} does not support reference-image editing and generation fallback is forbidden`);
    }
    const rawRefList = Array.isArray(referenceImage) ? referenceImage : (referenceImage != null ? [referenceImage] : []);
    if (allowGenerationFallback === false && hasCallerRefs && !rawRefList.some(x => typeof x === 'string' && x.trim())) {
      throw new Error('image reference images invalid and generation fallback forbidden');
    }
    log('debug', `[image] provider=${ACTIVE} size=${size}${model ? ` model=${model}` : ''}${referenceImage ? ' (i2i)' : ''}`);
    const thirdArg = ACTIVE === 'custom' || ACTIVE === 'xai'
      ? {
          referenceImage,
          allowGenerationFallback,
          ...(model ? { model } : {}),
          ...(inputFidelity ? { inputFidelity } : {}),
          ...(background ? { background } : {}),
        }
      : {
          referenceImage,
          allowGenerationFallback,
          ...(model ? { model } : {}),
        };
    rawUrl = await fn(prompt, size, thirdArg);
  }

  if (skipBeautify) return rawUrl;
  // v1.10.52: 全局美颜后处理。失败时静默返回原 url。
  try {
    const { beautifyImageUrl } = await import('../image_beautify.mjs');
    return await beautifyImageUrl(rawUrl);
  } catch (e) {
    log('warn', `[image] beautify wrap failed, 返回原 url: ${e.message}`);
    return rawUrl;
  }
}

export function getActiveImageProvider() {
  const id = active();
  const keys = { zhipu: 'ZHIPU_API_KEY', qwen: 'QWEN_API_KEY', doubao: 'DOUBAO_API_KEY', wenxin: 'WENXIN_API_KEY', openai: 'OPENAI_API_KEY', openrouter: 'OPENROUTER_API_KEY', '302ai': 'AI302_API_KEY', xai: 'XAI_API_KEY' };
  const key = process.env[keys[id]] || (id === 'qwen' ? process.env.DASHSCOPE_API_KEY : '');
  const configured = id === 'custom' ? customProviderStatus('image').configured
    : Boolean(key?.trim() && (id !== 'doubao' || process.env.IMAGE_MODEL?.trim()));
  return { id, model: (id === 'custom' ? setting('IMAGE_MODEL') : process.env.IMAGE_MODEL) || '(默认)', configured };
}

export function getImageProviderCapabilities(providerName = active()) {
  const id = String(providerName || active() || '').toLowerCase();
  const customEdit = id === 'custom' && String(process.env.IMAGE_EDIT_ENABLED ?? 'true').toLowerCase() !== 'false';
  // openrouter / 302ai 走多模态 chat，custom 支持 /images/edits（不支持时 fail-open 降级）
  const supportsRef = id === 'openrouter' || id === '302ai' || customEdit;
  return {
    provider: id,
    textToImage: Boolean(REGISTRY[id]),
    imageToImage: supportsRef,
    referenceImage: supportsRef,
    multiReferenceImage: supportsRef,
  };
}
