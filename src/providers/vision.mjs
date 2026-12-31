/**
 * 图片识别 (Vision/multimodal) 提供商抽象
 *
 * 支持的 provider：
 *   - zhipu     智谱 GLM-4V (默认；国内速度好)
 *   - openai    OpenAI gpt-4o
 *   - qwen      通义千问 qwen-vl
 *   - doubao    豆包视觉
 *   - anthropic Claude (有视觉能力)
 *
 * 配置优先级：
 *   1. process.env.VISION_PROVIDER / VISION_MODEL / <PROVIDER>_API_KEY
 *   2. app_settings 同名 key（由 /app/setup.html 写入）
 *   3. 默认值或抛错
 *
 * Copyright (c) 2026 溪语 AI Contributors. MIT License.
 */

import { log } from '../logger.mjs';
import { customVision, readProviderSetting, customProviderStatus } from './custom.mjs';

// ─── Provider 注册表 ───────────────────────────────────────────────────────
// custom=true 表示需要用户提供 model（如豆包接入点）；否则有默认值。
export const REGISTRY = {
  custom: { label: 'Custom OpenAI relay', kind: 'custom', apiKeyEnv: 'VISION_API_KEY', defaultModel: '' },
  zhipu: {
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4v-flash',
    apiKeyEnv: 'ZHIPU_API_KEY',
    label: '智谱 GLM-4V',
    kind: 'openai-compat',
  },
  openai: {
    baseURL: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    apiKeyEnv: 'OPENAI_API_KEY',
    label: 'OpenAI Vision (gpt-4o-mini)',
    kind: 'openai-compat',
  },
  qwen: {
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-vl-plus',
    apiKeyEnv: 'QWEN_API_KEY',
    label: '通义千问 VL',
    kind: 'openai-compat',
  },
  doubao: {
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: '', // 必填接入点
    apiKeyEnv: 'DOUBAO_API_KEY',
    label: '豆包视觉 (Volcengine Ark)',
    kind: 'openai-compat',
    note: '需在 VISION_MODEL 填火山方舟接入点 ID（ep-xxx）',
  },
  anthropic: {
    baseURL: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-6',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    label: 'Anthropic Claude (vision)',
    kind: 'anthropic-native',
  },
  kimi: {
    baseURL: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-8k-vision-preview',
    apiKeyEnv: 'MOONSHOT_API_KEY',
    label: 'Kimi（Moonshot）vision',
    kind: 'openai-compat',
  },
  stepfun: {
    baseURL: 'https://api.stepfun.com/v1',
    defaultModel: 'step-1v-8k',
    apiKeyEnv: 'STEPFUN_API_KEY',
    label: 'StepFun step-1v',
    kind: 'openai-compat',
  },
  minimax: {
    baseURL: 'https://api.minimax.chat/v1',
    defaultModel: 'abab7-chat-preview',
    apiKeyEnv: 'MINIMAX_API_KEY',     // 与 TTS / ASR 复用
    label: 'MiniMax abab vision',
    kind: 'openai-compat',
  },
  deepseek: {
    baseURL: 'https://api.deepseek.com',
    defaultModel: 'deepseek-flash',
    apiKeyEnv: 'DEEPSEEK_API_KEY',    // 与 Chat 复用
    label: 'DeepSeek 多模态 (deepseek-flash)',
    kind: 'openai-compat',
  },
};

export const VISION_MODES = ['chat', 'social_screenshot'];

const VISION_PROMPTS = {
  chat: [
    '请用中文简洁转述这张图，帮助对方自然接话（不超过 220 字）：',
    '1. 画面主体与场景氛围（如日常照片、风景、食物、自拍等）；',
    '2. 如果图里有清晰文字、字幕、弹幕、聊天记录或表情包配字，务必摘录关键原话；',
    '3. 如果有明显的笑点、槽点、反差或情绪氛围，一并点出。',
    '直接用 2-4 句自然描述，不要分点报告体，绝不编造看不清的字。',
  ].join('\n'),
  social_screenshot: [
    '忠实提取这张社交软件截图中的内容：区分发帖内容、评论区留言或私信对话，',
    '按顺序列出关键用户名（可简写）和原话，并标注明显情绪态度（夸赞/提问/玩梗/阴阳怪气）。',
    '控制在 400 字以内，绝不编造图中不存在的文字。',
  ].join(''),
};

export function buildVisionPrompt(mode = 'chat') {
  return VISION_PROMPTS[mode] || VISION_PROMPTS.chat;
}

// ─── 动态读取：env 优先，其次 app_settings ─────────────────────────────────
function readSetting(key) { return readProviderSetting(key); }

function getActiveProviderName() {
  return (readSetting('VISION_PROVIDER') || 'zhipu').toLowerCase();
}
function getApiKeyForEntry(entry) {
  return entry ? readSetting(entry.apiKeyEnv) || null : null;
}
function getModelFor(entry, { useGlobalModelOverride = true } = {}) {
  if (useGlobalModelOverride) {
    return readSetting('VISION_MODEL') || entry?.defaultModel || '';
  }
  return entry?.defaultModel || '';
}

// 通用 OpenAI-Compatible vision call —— 国内大模型几乎都遵循这套格式
async function openaiCompatVision({ baseURL, apiKey, model, dataUrl, images = null, prompt, temperature, maxTokens, signal }) {
  const imageList = Array.isArray(images) && images.length > 0 ? images : [{ dataUrl }];
  const body = {
    model,
    messages: [
      {
        role: 'user',
        content: [
          ...imageList.map(img => ({ type: 'image_url', image_url: { url: img.dataUrl } })),
          { type: 'text', text: prompt || buildVisionPrompt('chat') },
        ],
      },
    ],
    temperature: Number.isFinite(temperature) ? temperature : 0.3,
  };
  if (Number.isFinite(maxTokens) && maxTokens > 0) body.max_tokens = maxTokens;
  const resp = await fetch(`${baseURL}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: signal || AbortSignal.timeout(30_000),
  });
  if (!resp.ok) throw new Error(`Vision HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = await resp.json();
  return (data.choices?.[0]?.message?.content || '').trim();
}

async function anthropicVision({ apiKey, model, base64, mimeType, images = null, prompt, temperature, maxTokens, signal }) {
  const imageList = Array.isArray(images) && images.length > 0 ? images : [{ base64, mimeType }];
  const body = {
    model,
    max_tokens: Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 450,
    messages: [
      {
        role: 'user',
        content: [
          ...imageList.map(img => ({ type: 'image', source: { type: 'base64', media_type: img.mimeType, data: img.base64 } })),
          { type: 'text', text: prompt || buildVisionPrompt('chat') },
        ],
      },
    ],
  };
  if (Number.isFinite(temperature)) body.temperature = temperature;
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: signal || AbortSignal.timeout(30_000),
  });
  if (!resp.ok) throw new Error(`Anthropic vision HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = await resp.json();
  return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
}

// v1.10.26: 判断错误是否是配额 / 限额 / 429 / 余额不足类，触发 fallback retry
function isQuotaLikeError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return /429|rate.?limit|quota|insufficient|exceed|too.?many.?request|余额不足|超限|配额|限额|账户余额|资源已耗尽/.test(msg);
}

function normalizeVisionImages(imageBuffer, mimeType = 'image/jpeg', extraImages = []) {
  const list = [{ buffer: imageBuffer, mimeType }];
  if (Array.isArray(extraImages)) {
    for (const item of extraImages) {
      if (Buffer.isBuffer(item?.buffer) && item.buffer.length > 0) {
        list.push({ buffer: item.buffer, mimeType: item.mimeType || item.mime || 'image/jpeg' });
      }
    }
  }
  return list.map(item => {
    const base64 = item.buffer.toString('base64');
    return { mimeType: item.mimeType, base64, dataUrl: `data:${item.mimeType};base64,${base64}` };
  });
}

async function callVisionWithProvider(name, images, imageSize, prompt, opts = {}) {
  const entry = REGISTRY[name];
  if (!entry) throw new Error(`未知 vision provider: ${name}`);
  const apiKey = getApiKeyForEntry(entry);
  if (!apiKey) throw new Error(`${entry.apiKeyEnv || name} 未配置`);
  const explicitModel = String(opts?.modelOverride || '').trim();
  const model = explicitModel || getModelFor(entry, { useGlobalModelOverride: opts?.useGlobalModelOverride !== false });
  if (!model) throw new Error(`${entry.label || name} 未指定模型`);
  const signal = opts?.signal || (opts?.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined);
  log('debug', `[vision] provider=${name} model=${model} size=${imageSize} count=${images.length}`);
  if (entry.kind === 'anthropic-native') {
    return await anthropicVision({
      apiKey, model, images, prompt,
      temperature: opts?.temperature, maxTokens: opts?.maxTokens, signal,
    });
  }
  return await openaiCompatVision({
    baseURL: entry.baseURL, apiKey, model, images, prompt,
    temperature: opts?.temperature, maxTokens: opts?.maxTokens, signal,
  });
}

export async function visionRecognize(imageBuffer, mimeType = 'image/jpeg', opts = {}) {
  const name = getActiveProviderName();
  if (!REGISTRY[name]) {
    log('error', `[vision] 未知 VISION_PROVIDER=${name}`);
    if (opts?.throwOnError) throw new Error(`未知 VISION_PROVIDER=${name}`);
    return '[图片识别失败]';
  }
  const images = normalizeVisionImages(imageBuffer, mimeType, opts?.extraImages);
  const totalSize = imageBuffer.length + (Array.isArray(opts?.extraImages)
    ? opts.extraImages.reduce((acc, item) => acc + (Buffer.isBuffer(item?.buffer) ? item.buffer.length : 0), 0)
    : 0);
  const prompt = typeof opts?.prompt === 'string' && opts.prompt.trim()
    ? opts.prompt.trim()
    : buildVisionPrompt(opts?.mode);

  try {
    if (name === 'custom') {
      return await customVision(imageBuffer, mimeType, {
        prompt,
        extraImages: opts?.extraImages,
        temperature: opts?.temperature,
        maxTokens: opts?.maxTokens,
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs || 55_000,
      });
    }
    return await callVisionWithProvider(name, images, totalSize, prompt, opts);
  } catch (err) {
    // v1.10.26: 限额类错误 → 自动 fallback 到 VISION_FALLBACK_PROVIDER（默认 minimax）
    const fallbackName = (readSetting('VISION_FALLBACK_PROVIDER') || 'minimax').toLowerCase();
    const isQuota = isQuotaLikeError(err);
    if (isQuota && fallbackName && fallbackName !== name && REGISTRY[fallbackName]) {
      log('warn', `[vision] 主 provider=${name} 触发限额/配额错误 (${String(err.message).slice(0, 120)}) → fallback ${fallbackName}`);
      try {
        const result = fallbackName === 'custom'
          ? await customVision(imageBuffer, mimeType, {
              prompt,
              extraImages: opts?.extraImages,
              temperature: opts?.temperature,
              maxTokens: opts?.maxTokens,
              signal: opts?.signal,
              timeoutMs: opts?.timeoutMs || 55_000,
            })
          : await callVisionWithProvider(fallbackName, images, totalSize, prompt, {
              ...opts,
              useGlobalModelOverride: false,
              modelOverride: readSetting('VISION_FALLBACK_MODEL') || '',
            });
        log('info', `[vision] fallback ${fallbackName} 成功`);
        return result;
      } catch (err2) {
        log('error', `[vision] fallback ${fallbackName} 也失败: ${err2.message}`);
        if (opts?.throwOnError) throw err2;
      }
    } else if (!isQuota) {
      log('error', `[vision] 失败 (非限额类，不 fallback): ${err.message}`);
    } else {
      log('error', `[vision] 限额但无可用 fallback (config=${fallbackName}, active=${name}): ${err.message}`);
    }
    if (opts?.throwOnError) throw err;
    return '[图片识别失败]';
  }
}

export function getActiveVisionProvider() {
  const name = getActiveProviderName();
  const entry = REGISTRY[name];
  return {
    id: name,
    label: entry?.label,
    model: getModelFor(entry),
    configured: name === 'custom' ? customProviderStatus('vision').configured : Boolean(entry && getApiKeyForEntry(entry) && getModelFor(entry)),
  };
}

/**
 * 测试 vision provider 连通性。发一张 1×1 像素 PNG，要求一个词的描述。
 * 超时 15 秒。
 */
export async function testVisionProvider(name, opts = {}) {
  const entry = REGISTRY[name];
  if (!entry) throw new Error(`未知 vision provider: ${name}`);

  // 透明 1×1 PNG (67 bytes base64)
  const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const dataUrl = `data:image/png;base64,${pngBase64}`;
  const t0 = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25_000);
  try {
    if (name === 'custom') {
      if (!customProviderStatus('vision').configured) {
        throw new Error(`${entry.label} 的 VISION_BASE_URL / VISION_API_KEY / VISION_MODEL 未配置完整`);
      }
      await customVision(Buffer.from(pngBase64, 'base64'), 'image/png', {
        prompt: '请用一两个词描述这张测试图。',
        signal: controller.signal,
        timeoutMs: 25_000,
      });
    } else {
      const apiKey = getApiKeyForEntry(entry);
      if (!apiKey) throw new Error(`${entry.label} 的 ${entry.apiKeyEnv} 未配置`);
      const explicitModel = String(opts?.model || '').trim();
      const isActive = name === getActiveProviderName();
      const model = explicitModel || getModelFor(entry, { useGlobalModelOverride: isActive });
      if (!model) throw new Error(`${entry.label} 未指定模型`);

      if (entry.kind === 'anthropic-native') {
        await anthropicVision({
          apiKey,
          model,
          base64: pngBase64,
          mimeType: 'image/png',
          signal: controller.signal,
        });
      } else {
        await openaiCompatVision({
          baseURL: entry.baseURL,
          apiKey,
          model,
          dataUrl,
          signal: controller.signal,
        });
      }
    }
    return { ok: true, provider: name, label: entry.label, latency_ms: Date.now() - t0 };
  } finally {
    clearTimeout(timeout);
  }
}
