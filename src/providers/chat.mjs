/**
 * Chat 提供商抽象层
 *
 * 大部分国内外大模型都已兼容 OpenAI Chat Completions 协议
 *（请求/响应字段一致，只需换 baseURL + apiKey + 模型名），
 * 因此本文件把它们统一注册成 "OpenAI-compatible" 类，
 * 单独处理 Anthropic（因为它字段不同）。
 *
 * 使用方式：
 *   1. 优先读取 SQLite app_settings（设置页保存）
 *   2. 其次读取 process.env（.env 文件或环境变量）
 *   3. 两者都没有时 provider disabled，聊天时返回友好错误
 *
 * Copyright (c) 2026 溪语 AI Contributors. MIT License.
 */

import OpenAI from 'openai';
import { normalizeChatResponse, boundedNumber, parseJsonObjectSafe } from '../chat_response.mjs';
import { log } from '../logger.mjs';
import { getAppSetting } from '../db.mjs';

// ─── Provider 注册表 ───────────────────────────────────────────────────────
// 每条记录：{ baseURL, defaultModel, apiKeyEnv, label }
// 添加新 provider 时只需新增一行（仅限 OpenAI 兼容协议）。
export const REGISTRY = {
  deepseek: {
    baseURL: 'https://api.deepseek.com',
    defaultModel: 'deepseek-chat',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    label: 'DeepSeek',
    link: 'https://platform.deepseek.com/api_keys',
    models: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-flash'],
    recommended: true,
  },
  openai: {
    baseURL: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    apiKeyEnv: 'OPENAI_API_KEY',
    label: 'OpenAI (ChatGPT)',
    link: 'https://platform.openai.com/api-keys',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4-turbo', 'o4-mini'],
  },
  anthropic: {
    // Anthropic 走原生协议（非 OpenAI 兼容），baseURL 仅作展示
    baseURL: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-6',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    label: 'Anthropic Claude',
    link: 'https://console.anthropic.com/',
    models: ['claude-sonnet-4-6', 'claude-opus-4', 'claude-haiku-4-5'],
    native: true,
  },
  gemini: {
    // Gemini 走 generateContent 原生协议（非 OpenAI 兼容）
    baseURL: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-2.5-flash',
    apiKeyEnv: 'GEMINI_API_KEY',
    label: 'Google Gemini',
    link: 'https://aistudio.google.com/apikey',
    models: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash', 'gemini-1.5-pro'],
    native: true,
  },
  xai: {
    baseURL: 'https://api.x.ai/v1',
    defaultModel: 'grok-2-latest',
    apiKeyEnv: 'XAI_API_KEY',
    label: 'xAI Grok',
    link: 'https://console.x.ai/',
    models: ['grok-2-latest', 'grok-2-vision-latest', 'grok-beta'],
  },
  zhipu: {
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-flash',
    apiKeyEnv: 'ZHIPU_API_KEY',
    label: '智谱 GLM',
    link: 'https://open.bigmodel.cn/usercenter/apikeys',
    models: ['glm-4-flash', 'glm-4.5', 'glm-4.5-air', 'glm-4-plus', 'glm-4-air'],
  },
  doubao: {
    // 注意：CHAT_MODEL 必须是火山方舟控制台里的"接入点 ID"（ep-xxx）
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: '',
    apiKeyEnv: 'DOUBAO_API_KEY',
    label: '豆包 (Volcengine Ark)',
    link: 'https://console.volcengine.com/ark',
    note: 'CHAT_MODEL 必须填火山方舟接入点 ID（ep-xxx）',
    models: [],  // 必须自定义接入点 ID
  },
  qwen: {
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    apiKeyEnv: 'QWEN_API_KEY',
    label: '通义千问 (DashScope)',
    link: 'https://dashscope.console.aliyun.com/apiKey',
    models: ['qwen-plus', 'qwen-max', 'qwen-turbo', 'qwen2.5-72b-instruct', 'qwen2.5-7b-instruct'],
  },
  kimi: {
    baseURL: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-8k',
    apiKeyEnv: 'KIMI_API_KEY',
    label: 'Kimi (Moonshot)',
    link: 'https://platform.moonshot.cn/console/api-keys',
    models: ['moonshot-v1-8k', 'moonshot-v1-32k', 'moonshot-v1-128k', 'kimi-k2-0905-preview'],
  },
  wenxin: {
    baseURL: 'https://qianfan.baidubce.com/v2',
    defaultModel: 'ernie-4.0-8k',
    apiKeyEnv: 'WENXIN_API_KEY',
    label: '文心一言 (百度千帆)',
    link: 'https://qianfan.cloud.baidu.com/',
    models: ['ernie-4.0-8k', 'ernie-4.0-turbo-8k', 'ernie-speed-128k', 'ernie-tiny-8k'],
  },
  minimax: {
    baseURL: 'https://api.minimax.chat/v1',
    defaultModel: 'MiniMax-Text-01',
    apiKeyEnv: 'MINIMAX_API_KEY',
    label: 'MiniMax 海螺',
    link: 'https://platform.minimaxi.com/',
    models: ['MiniMax-Text-01', 'abab6.5s-chat', 'abab6.5-chat', 'abab5.5-chat'],
  },
  stepfun: {
    baseURL: 'https://api.stepfun.com/v1',
    defaultModel: 'step-2-16k',
    apiKeyEnv: 'STEPFUN_API_KEY',
    label: '阶跃星辰 StepFun',
    link: 'https://platform.stepfun.com/',
    models: ['step-2-16k', 'step-1-8k', 'step-1-32k', 'step-1v-8k'],
  },
  // 通用 OpenAI 兼容网关：用户自定义 Base URL + Model + API Key。
  // 适用于 OpenRouter / SiliconFlow / One API / New API / LiteLLM /
  // LM Studio 等 OpenAI 兼容端点等。不保证所有平台都完全兼容。
  'openai-compatible': {
    baseURL: '',           // 动态：env OPENAI_COMPATIBLE_BASE_URL > app_settings
    defaultModel: '',      // 动态：env OPENAI_COMPATIBLE_MODEL > app_settings
    apiKeyEnv: 'OPENAI_COMPATIBLE_API_KEY',
    label: 'OpenAI Compatible (自定义)',
    link: '',
    custom: true,
    baseURLEnv: 'OPENAI_COMPATIBLE_BASE_URL',
    modelEnv: 'OPENAI_COMPATIBLE_MODEL',
    note: '可用于 OpenRouter / SiliconFlow / One API / LiteLLM 等 OpenAI 兼容网关',
  },

  // v1.9.8: Ollama 本地模型预设。OpenAI 兼容端点，但单独立项让用户更容易发现。
  // 默认连本机 11434；模型由用户指定（qwen2.5:7b / llama3:8b / deepseek-r1:7b 等）。
  // OLLAMA_API_KEY 通常不需要，Ollama 默认不鉴权，但 REGISTRY 要求有 apiKeyEnv，
  // 这里填一个占位（启动检查会被绕过：见 getOpenAIClientFor 对 ollama 的 fallback）。
  ollama: {
    baseURL: '',                                  // 动态：env OLLAMA_BASE_URL（默认 http://127.0.0.1:11434/v1）
    defaultModel: '',                             // 动态：env OLLAMA_MODEL
    apiKeyEnv: 'OLLAMA_API_KEY',                  // 通常不需要，给个占位即可（"ollama"）
    label: 'Ollama (本地模型)',
    link: 'https://ollama.com/',
    custom: true,
    baseURLEnv: 'OLLAMA_BASE_URL',
    modelEnv: 'OLLAMA_MODEL',
    note: '本地跑大模型，零 API 成本。安装 Ollama → 选模型 → 设 OLLAMA_MODEL 即可',
  },
};

// ─── 动态读取：app_settings 优先，其次 env ─────────────────────────────────

// 通用：app_settings > env > '' 优先级，同时返回来源与是否覆盖了 .env
export function readSettingWithSource(key) {
  let dbValue = '';
  try {
    const value = getAppSetting(key);
    if (value !== null && value !== undefined && value !== '') dbValue = String(value);
  } catch {}
  const envValue = process.env[key] ? String(process.env[key]) : '';
  if (dbValue) {
    return { value: dbValue, source: 'app_settings', dbValue, envValue, shadowed: Boolean(envValue && envValue !== dbValue) };
  }
  if (envValue) {
    return { value: envValue, source: 'env', dbValue: '', envValue, shadowed: false };
  }
  return { value: '', source: 'default', dbValue: '', envValue: '', shadowed: false };
}

function readSetting(key) {
  return readSettingWithSource(key).value;
}

function getActiveProviderName() {
  const v = readSetting('CHAT_PROVIDER');
  return v ? v.toLowerCase() : 'deepseek';
}

function getApiKeyForEntry(entry) {
  if (!entry) return null;
  return readSetting(entry.apiKeyEnv) || (entry.apiKeyEnv === 'OLLAMA_API_KEY' ? 'ollama' : null);
}
function getDynamicBaseURL(entry) {
  if (!entry?.baseURLEnv) return entry?.baseURL || '';
  return readSetting(entry.baseURLEnv) || (entry.baseURLEnv === 'OLLAMA_BASE_URL' ? 'http://127.0.0.1:11434/v1' : '');
}
function getDynamicModel(entry) {
  return entry?.modelEnv ? readSetting(entry.modelEnv) : entry?.defaultModel || '';
}

// ─── 按 (provider, model) 自适应学习的最小 token 预算 ──────────────────────
const _adaptiveTokenFloors = new Map(); // key: `${provider}::${model}` -> { minMaxTokens, reason, updatedAt }

function adaptiveModelKey(provider, model) {
  return `${String(provider || '').toLowerCase()}::${String(model || '').trim()}`;
}

export function getAdaptiveMinMaxTokens(provider, model) {
  return _adaptiveTokenFloors.get(adaptiveModelKey(provider, model))?.minMaxTokens || 0;
}

export function resetAdaptiveTokenFloors() {
  _adaptiveTokenFloors.clear();
}

function getReasoningMaxTokensFloor() {
  return boundedNumber(readSetting('CHAT_REASONING_MAX_TOKENS'), 4096, 512, 32768);
}

function getAdaptiveMaxTokensCeiling() {
  return boundedNumber(readSetting('CHAT_ADAPTIVE_MAX_TOKENS_CEILING'), 8192, 2048, 32768);
}

function computeNextAdaptiveMaxTokens(currentMaxTokens, { hasReasoning = false } = {}) {
  const ceiling = Math.max(getAdaptiveMaxTokensCeiling(), getReasoningMaxTokensFloor());
  const cur = Math.max(0, Number(currentMaxTokens) || 0);
  if (cur >= ceiling) return null;
  const floorHint = hasReasoning ? Math.max(getReasoningMaxTokensFloor(), 2048) : 1024;
  const rawNext = Math.max(cur * 2, floorHint);
  const next = Math.min(ceiling, Math.ceil(rawNext / 512) * 512);
  return next > cur ? next : null;
}

function rememberAdaptiveTokenFloor(provider, model, floor, reason = 'adaptive') {
  if (!provider || !model || !Number.isFinite(floor) || floor <= 0) return 0;
  const key = adaptiveModelKey(provider, model);
  const prev = _adaptiveTokenFloors.get(key)?.minMaxTokens || 0;
  if (floor <= prev) return prev;
  _adaptiveTokenFloors.set(key, { minMaxTokens: floor, reason, updatedAt: Date.now() });
  if (_adaptiveTokenFloors.size > 200) {
    const oldestKey = _adaptiveTokenFloors.keys().next().value;
    _adaptiveTokenFloors.delete(oldestKey);
  }
  log('info', `[chat] 自适应上调模型 token 预算 ${provider}/${model}: ${prev || 'default'} → ${floor} (${reason})`);
  return floor;
}

export function isReasoningModel(model, role = 'primary', { inherited = false } = {}) {
  if ((role === 'primary' || inherited) && /^(1|true|yes|on)$/i.test(readSetting('CHAT_IS_REASONING_MODEL').trim())) {
    return true;
  }
  return /reasoner|deepseek-r1|\br1\b|thinking|^o[134](?:-|$)/i.test(String(model || '').trim());
}

function resolveChatTarget(role = 'primary') {
  const primaryProvider = getActiveProviderName();
  const primaryModel = activeModel(primaryProvider);
  if (role !== 'aux') {
    return { provider: primaryProvider, model: primaryModel, inherited: false };
  }
  const auxProviderRaw = readSetting('CHAT_AUX_PROVIDER').toLowerCase().trim();
  const auxModelRaw = readSetting('CHAT_AUX_MODEL').trim();
  if (!auxProviderRaw && !auxModelRaw) {
    return { provider: primaryProvider, model: primaryModel, inherited: true };
  }
  const provider = auxProviderRaw || primaryProvider;
  const entry = REGISTRY[provider];
  const model = auxModelRaw
    || (provider === primaryProvider
      ? primaryModel
      : (entry?.custom ? getDynamicModel(entry) : entry?.defaultModel || ''));
  return { provider, model, inherited: false };
}

function shouldOmitSamplingParams(providerName, model, role) {
  return (providerName === 'deepseek' || providerName === 'openai') && isReasoningModel(model, role);
}

// Capabilities are scoped to the dispatch target, including primary/aux overrides.
const _unsupportedToolModels = new Set();
const TOOL_PROBE_STATUSES = [400, 422, 501];

function supportsTools(provider, model) {
  const mode = readSetting('CHAT_TOOL_CALLING_ENABLED').trim().toLowerCase();
  return mode === 'true' || (mode !== 'false' && !_unsupportedToolModels.has(adaptiveModelKey(provider, model)));
}

export function isToolCallingSupported(role = 'primary') {
  const { provider, model } = resolveChatTarget(role);
  return supportsTools(provider, model);
}

export function resetToolCapabilityCache() {
  _unsupportedToolModels.clear();
}

function toolsUnsupported(status = null) {
  return Object.assign(new Error('chat tools_unsupported'), { code: 'tools_unsupported', retryable: false, status });
}

function providerHttpError(status, detail = '') {
  if (TOOL_PROBE_STATUSES.includes(status)
    && /tools?|function[_ ]?(?:call|declarations)/i.test(detail)
    && /unsupported|not (?:support|enabled|available|allowed|implemented)|unknown|invalid|unrecognized|不支持/i.test(detail)) {
    return toolsUnsupported(status);
  }
  return Object.assign(new Error('chat HTTP ' + status), { status });
}

async function checkNativeResponse(resp, tools) {
  if (resp.ok) return;
  if (tools?.length && TOOL_PROBE_STATUSES.includes(resp.status)) {
    throw providerHttpError(resp.status, await resp.text());
  }
  await resp.body?.cancel();
  throw providerHttpError(resp.status);
}

function openAiMessage(message) {
  if (message.role === 'tool') {
    return { role: 'tool', tool_call_id: message.tool_call_id, content: String(message.content || '{}') };
  }
  if (!message.tool_calls?.length) return message;
  return {
    role: 'assistant', content: message.content || null,
    tool_calls: message.tool_calls.map(tc => ({
      id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) },
    })),
  };
}

function anthropicMessages(messages) {
  const history = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: m.tool_call_id, content: String(m.content || '{}') };
      const prev = history.at(-1);
      if (prev?.role === 'user' && prev.content?.[0]?.type === 'tool_result') prev.content.push(block);
      else history.push({ role: 'user', content: [block] });
    } else if (m.tool_calls?.length) {
      history.push({ role: 'assistant', content: [
        ...(m.content ? [{ type: 'text', text: m.content }] : []),
        ...m.tool_calls.map(tc => ({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments || {} })),
      ] });
    } else history.push(m);
  }
  return history;
}

function anthropicToolChoice(choice) {
  if (choice?.function?.name) return { type: 'tool', name: choice.function.name };
  if (choice && typeof choice === 'object') return choice;
  return { type: choice === 'required' ? 'any' : choice || 'auto' };
}

// Filter schema keywords, never the names of the function's actual arguments.
function sanitizeGeminiToolSchema(schema) {
  const result = {};
  for (const [key, value] of Object.entries(schema || {})) {
    if (key === 'properties') {
      result.properties = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeGeminiToolSchema(v)]));
    } else if (key === 'items') result.items = sanitizeGeminiToolSchema(value);
    else if (['type', 'description', 'format', 'enum', 'required', 'nullable'].includes(key)) result[key] = value;
  }
  return result;
}

function geminiMessage(m) {
  if (m.role === 'tool') {
    return { role: 'user', parts: [{ functionResponse: { name: m.name, response: parseJsonObjectSafe(m.content) } }] };
  }
  const parts = m.content || !m.tool_calls?.length ? [{ text: String(m.content ?? '') }] : [];
  for (const tc of m.tool_calls || []) {
    parts.push(tc.rawPart || { functionCall: { name: tc.name, args: tc.arguments || {} } });
  }
  return { role: m.role === 'assistant' ? 'model' : 'user', parts };
}

// ─── Anthropic 单独走原生协议（messages API） ─────────────────────────────
async function anthropicChat({ system, messages, tools, toolChoice, model, temperature, max_tokens, top_p, signal }) {
  const entry = REGISTRY.anthropic;
  const apiKey = getApiKeyForEntry(entry);
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY 未配置，请在 /app/setup.html 中填写');
  const usedModel = model || process.env.CHAT_MODEL || entry.defaultModel;

  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: usedModel,
      max_tokens: max_tokens || 2000,
      ...(temperature !== undefined ? { temperature } : top_p !== undefined ? { top_p } : {}),
      system,
      messages: anthropicMessages(messages),
      ...(tools?.length ? {
        tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters })),
        tool_choice: anthropicToolChoice(toolChoice),
      } : {}),
    }),
    signal,
  });
  await checkNativeResponse(resp, tools);
  const data = await resp.json();
  const text = (data.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
  const reasoning = (data.content || [])
    .filter((b) => b.type === 'thinking' && typeof b.thinking === 'string')
    .map((b) => b.thinking)
    .join('\n')
    .trim() || null;
  return normalizeChatResponse({
    text, reasoning, finishReason: data.stop_reason, allowTools: Boolean(tools?.length),
    toolCalls: (data.content || []).filter(b => b.type === 'tool_use').map(b => ({
      id: b.id, name: b.name, arguments: b.input ?? {},
    })),
    usage: {
      prompt_tokens: data.usage?.input_tokens || 0,
      completion_tokens: data.usage?.output_tokens || 0,
    },
  });
}

// ─── Gemini 单独走原生协议（generateContent） ─────────────────────────────
// 把 OpenAI 风格的 {system, messages:[{role, content}]} 转成 Gemini 的
// {systemInstruction, contents:[{role:'user'|'model', parts:[{text}]}]}
async function geminiChat({ system, messages, tools, model, temperature, max_tokens, top_p, signal }) {
  const entry = REGISTRY.gemini;
  const apiKey = getApiKeyForEntry(entry);
  if (!apiKey) throw new Error('GEMINI_API_KEY 未配置，请在 /app/setup.html 中填写');
  const usedModel = model || process.env.CHAT_MODEL || entry.defaultModel;

  const contents = (messages || []).map(geminiMessage);
  const body = {
    contents,
    generationConfig: {
      temperature,
      topP: top_p,
      maxOutputTokens: max_tokens || 2000,
    },
  };
  if (tools?.length) {
    body.tools = [{ functionDeclarations: tools.map(t => ({
      name: t.name, description: t.description, parameters: sanitizeGeminiToolSchema(t.parameters),
    })) }];
    body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
  }
  if (system) body.systemInstruction = { parts: [{ text: system }] };

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(usedModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  await checkNativeResponse(resp, tools);
  const data = await resp.json();
  const parts = data.candidates?.[0]?.content?.parts || [];
  const text = parts
    .filter((p) => !p.thought)
    .map((p) => typeof p.text === 'string' ? p.text : '')
    .join('')
    .trim();
  const reasoning = parts
    .filter((p) => p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim() || null;
  return normalizeChatResponse({
    allowTools: Boolean(tools?.length),
    toolCalls: parts.flatMap((part, idx) => part.functionCall ? [{
      id: part.functionCall.id || 'gemini_' + idx, name: part.functionCall.name,
      arguments: part.functionCall.args ?? {}, rawPart: part,
    }] : []),
    text, reasoning, finishReason: data.candidates?.[0]?.finishReason, refusal: Boolean(data.promptFeedback?.blockReason),
    usage: {
      prompt_tokens: data.usageMetadata?.promptTokenCount || 0,
      completion_tokens: data.usageMetadata?.candidatesTokenCount || 0,
    },
  });
}

// ─── 工厂：按 provider 名返回 OpenAI-compatible client ────────────────────
// 缓存 key = providerName（每次调用时若 apiKey 变了会重建 client）
const _clientCache = new Map(); // name -> { key, client }

function getOpenAIClientFor(name) {
  const entry = REGISTRY[name];
  if (!entry) {
    throw new Error(`未知 CHAT_PROVIDER=${name}。可选：${Object.keys(REGISTRY).join(', ')}`);
  }
  const apiKey = getApiKeyForEntry(entry);
  if (!apiKey) {
    throw new Error(`${entry.label} 需要 ${entry.apiKeyEnv}，请在 .env 或 /app/setup.html 中配置`);
  }
  const baseURL = entry.custom ? getDynamicBaseURL(entry) : entry.baseURL;
  if (entry.custom && !baseURL) {
    throw new Error(`${entry.label} 需要 ${entry.baseURLEnv}，请在 /app/setup.html 中配置 Base URL`);
  }
  // 自定义兼容 provider 的缓存 key 需包含 baseURL（key 或 baseURL 变化都要重建）
  const cacheKey = entry.custom ? `${apiKey}::${baseURL}` : apiKey;
  const cached = _clientCache.get(name);
  if (cached && cached.key === cacheKey) return cached.client;
  const client = new OpenAI({ apiKey, baseURL, maxRetries: 0 });
  _clientCache.set(name, { key: cacheKey, client });
  log('info', `[chat] provider=${name} (${entry.label}) client 已创建`);
  return client;
}

function activeModel(name) {
  if (!name) name = getActiveProviderName();
  const entry = REGISTRY[name];
  const overrideModel = readSetting('CHAT_MODEL');
  if (overrideModel) return overrideModel;
  if (entry?.custom) return getDynamicModel(entry) || '';
  return entry?.defaultModel || '';
}

// ─── 统一对外接口 ──────────────────────────────────────────────────────────

/**
 * 通用 chat 调用。
 * @param {Object} opts
 * @param {string} opts.system    system prompt
 * @param {Array}  opts.messages  [{role:'user'|'assistant', content:string}]
 * @param {number} opts.temperature
 * @param {number} opts.max_tokens
 * @param {number} opts.top_p
 * @param {number} opts.timeout_ms
 * @returns {Promise<{text:string, usage:{prompt_tokens,completion_tokens}}>}
 */
export async function chatComplete({
  tools, toolChoice,
  system,
  messages,
  // v1.2.10: 与 companions 表 DEFAULT 对齐 — 0.8 / 3000 / 0.95。
  // 这里仅作兜底（caller 通常会传 companion.temperature 等显式值）。
  temperature = 0.8,
  max_tokens = 3000,
  top_p = 0.95,
  timeout_ms = readSetting('CHAT_TIMEOUT_MS') || 60_000,
  role = 'primary',
} = {}) {
  const effectiveRole = role === 'aux' ? 'aux' : 'primary';
  const target = resolveChatTarget(effectiveRole);
  const name = target.provider;
  const model = target.model;
  const allowTools = Boolean(tools?.length);
  if (allowTools && !supportsTools(name, model)) throw Object.assign(toolsUnsupported(), target);
  const reasoningMode = isReasoningModel(model, effectiveRole, {
    inherited: target.inherited || (effectiveRole === 'aux' && model === activeModel(getActiveProviderName())),
  });
  const reasoningFloor = getReasoningMaxTokensFloor();
  const learnedFloor = getAdaptiveMinMaxTokens(name, model);
  const effectiveMaxTokens = Math.max(
    Number(max_tokens) || 0,
    reasoningMode ? reasoningFloor : 0,
    learnedFloor,
  );
  const snapshot = { provider: name, model, role: effectiveRole };
  const finalizeResult = (res) => {
    if (res?.reasoning && !reasoningMode) {
      rememberAdaptiveTokenFloor(name, model, Math.max(reasoningFloor, 2048), 'reasoning_observed');
    }
    return { ...res, ...snapshot };
  };
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), boundedNumber(timeout_ms, 60_000, 1_000, 180_000));
  try {
    if (name === 'anthropic') {
      return finalizeResult(await anthropicChat({
        system,
        messages,
        tools, toolChoice,
        model,
        temperature,
        max_tokens: effectiveMaxTokens,
        top_p,
        signal: controller.signal,
      }));
    }
    if (name === 'gemini') {
      return finalizeResult(await geminiChat({
        system,
        messages,
        tools, toolChoice,
        model,
        temperature,
        max_tokens: effectiveMaxTokens,
        top_p,
        signal: controller.signal,
      }));
    }
    const client = getOpenAIClientFor(name);
    if (!model) {
      throw new Error(
        `${REGISTRY[name]?.label || name} 未指定模型。请设置 CHAT_MODEL=... ` +
          `(豆包必须填火山方舟接入点 ID)`,
      );
    }
    const allMessages = [{ role: 'system', content: system }, ...messages.map(openAiMessage)];
    const reqBody = { model, messages: allMessages, max_tokens: effectiveMaxTokens };
    if (allowTools) {
      reqBody.tools = tools.map(t => ({ type: 'function', function: t }));
      reqBody.tool_choice = toolChoice || 'auto';
    }
    if (!shouldOmitSamplingParams(name, model, effectiveRole)) {
      reqBody.temperature = temperature;
      reqBody.top_p = top_p;
    }
    const useStream = /^(1|true|yes|on)$/i.test(readSetting('CHAT_STREAM').trim());
    if (useStream) {
      const stream = await client.chat.completions.create(
        { ...reqBody, stream: true },
        { signal: controller.signal },
      );
      const fragments = new Map();
      let textAcc = '';
      let reasoningAcc = '';
      let finishReason = null;
      let refusal = false;
      let usage = { prompt_tokens: 0, completion_tokens: 0 };
      for await (const chunk of stream) {
        const choice = chunk?.choices?.[0];
        const delta = choice?.delta;
        if (typeof delta?.content === 'string') textAcc += delta.content;
        if (typeof delta?.reasoning_content === 'string') reasoningAcc += delta.reasoning_content;
        else if (typeof delta?.reasoning === 'string') reasoningAcc += delta.reasoning;
        for (const piece of delta?.tool_calls || []) {
          const index = piece.index ?? 0;
          const tc = fragments.get(index) || { id: '', name: '', arguments: '' };
          if (piece.id) tc.id = piece.id;
          tc.name += piece.function?.name || '';
          tc.arguments += piece.function?.arguments || '';
          fragments.set(index, tc);
        }
        if (delta?.refusal) refusal = true;
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (chunk?.usage) {
          usage = {
            prompt_tokens: chunk.usage.prompt_tokens || 0,
            completion_tokens: chunk.usage.completion_tokens || 0,
          };
        }
      }
      return finalizeResult(normalizeChatResponse({
        text: textAcc, allowTools,
        toolCalls: [...fragments.entries()].sort(([a], [b]) => a - b).map(([, tc]) => tc),
        reasoning: reasoningAcc || null,
        finishReason,
        refusal,
        usage,
      }));
    }
    const resp = await client.chat.completions.create(
      reqBody,
      { signal: controller.signal },
    );
    const msg = resp.choices?.[0]?.message;
    const rawReasoning = typeof msg?.reasoning_content === 'string'
      ? msg.reasoning_content
      : (typeof msg?.reasoning === 'string' ? msg.reasoning : null);
    return finalizeResult(normalizeChatResponse({
      text: msg?.content, allowTools,
      toolCalls: (msg?.tool_calls || []).map(tc => ({
        id: tc.id, name: tc.function?.name, arguments: tc.function?.arguments,
      })),
      reasoning: rawReasoning,
      finishReason: resp.choices?.[0]?.finish_reason,
      refusal: Boolean(msg?.refusal),
      usage: {
        prompt_tokens: resp.usage?.prompt_tokens || 0,
        completion_tokens: resp.usage?.completion_tokens || 0,
      },
    }));
  } catch (caught) {
    // SDK exceptions may contain raw upstream bodies. Discard them before leaving this boundary.
    const error = caught instanceof OpenAI.APIError && Number.isInteger(caught.status)
      ? providerHttpError(caught.status, allowTools ? String(caught.message) : '')
      : caught;
    if (allowTools && error.code === 'tools_unsupported') {
      _unsupportedToolModels.add(adaptiveModelKey(name, model));
      if (_unsupportedToolModels.size > 200) _unsupportedToolModels.delete(_unsupportedToolModels.values().next().value);
    }
    Object.assign(error, snapshot, { effectiveMaxTokens });
    if (error?.code === 'token_limit') {
      const nextBudget = computeNextAdaptiveMaxTokens(effectiveMaxTokens, {
        hasReasoning: Boolean(error.hasReasoning || reasoningMode),
      });
      if (nextBudget) {
        rememberAdaptiveTokenFloor(name, model, nextBudget, 'token_limit');
        if (effectiveRole === 'aux') {
          error.adaptiveMaxTokens = nextBudget;
        }
      }
    }
    throw error;
  } finally {
    clearTimeout(t);
  }
}

export function isChatProviderConfigured(providerName = null) {
  const name = String(providerName || getActiveProviderName() || 'deepseek').toLowerCase();
  const entry = REGISTRY[name];
  if (!entry) return false;
  if (name === 'ollama') {
    return Boolean(getDynamicModel(entry) || readSetting('CHAT_MODEL'));
  }
  if (name === 'openai-compatible') {
    return Boolean(getApiKeyForEntry(entry) && getDynamicBaseURL(entry) && (getDynamicModel(entry) || readSetting('CHAT_MODEL')));
  }
  return Boolean(getApiKeyForEntry(entry));
}

export function getActiveChatProvider() {
  const providerInfo = readSettingWithSource('CHAT_PROVIDER');
  const name = providerInfo.value ? providerInfo.value.toLowerCase() : 'deepseek';
  const entry = REGISTRY[name];
  const modelKey = entry?.custom && entry?.modelEnv ? entry.modelEnv : 'CHAT_MODEL';
  const modelOverride = readSettingWithSource('CHAT_MODEL');
  const customModelInfo = entry?.custom && entry?.modelEnv ? readSettingWithSource(entry.modelEnv) : null;
  const model = activeModel(name);
  const modelSource = modelOverride.value
    ? modelOverride.source
    : (customModelInfo?.value ? customModelInfo.source : 'default');
  return {
    id: name,
    label: entry?.label,
    model,
    source: providerInfo.source,
    model_source: modelSource,
    shadowed_env: {
      provider: providerInfo.shadowed ? providerInfo.envValue : null,
      model: modelOverride.shadowed ? modelOverride.envValue : (modelKey !== 'CHAT_MODEL' && customModelInfo?.shadowed ? customModelInfo.envValue : null),
    },
    is_reasoning: isReasoningModel(model, 'primary'),
  };
}

export function getActiveAuxChatProvider() {
  const target = resolveChatTarget('aux');
  const providerInfo = readSettingWithSource('CHAT_AUX_PROVIDER');
  const modelInfo = readSettingWithSource('CHAT_AUX_MODEL');
  return {
    id: target.provider,
    label: REGISTRY[target.provider]?.label,
    model: target.model,
    inherited: target.inherited,
    source: target.inherited ? 'inherited' : (providerInfo.value ? providerInfo.source : modelInfo.source),
    model_source: target.inherited ? 'inherited' : (modelInfo.value ? modelInfo.source : 'default'),
    is_reasoning: isReasoningModel(target.model, 'aux', {
      inherited: target.inherited || target.model === activeModel(getActiveProviderName()),
    }),
  };
}

/**
 * 测试指定 provider 的连通性（给 /api/setup/test-provider 用）。
 * 不改变 active provider；超时 15 秒；max_tokens 极小。
 */
export async function testChatProvider(name) {
  const entry = REGISTRY[name];
  if (!entry) throw new Error(`未知 provider: ${name}`);
  const apiKey = getApiKeyForEntry(entry);
  if (!apiKey) throw new Error(`${entry.label} 的 ${entry.apiKeyEnv} 未配置，请在 /app/setup.html 填写`);
  if (entry.custom && !getDynamicBaseURL(entry)) {
    throw new Error(`${entry.label} 的 ${entry.baseURLEnv} 未配置，请填写 Base URL`);
  }

  const t0 = Date.now();
  const controller = new AbortController();
  const modelForTimeout = activeModel(name) || entry.defaultModel || '';
  const timeoutMs = isReasoningModel(modelForTimeout, 'primary') ? 30_000 : 15_000;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    if (name === 'anthropic') {
      await anthropicChat({
        model: modelForTimeout,
        system: 'Reply with exactly one word.',
        messages: [{ role: 'user', content: 'Say: ok' }],
        temperature: 0,
        max_tokens: 5,
        signal: controller.signal,
      });
    } else if (name === 'gemini') {
      await geminiChat({
        model: modelForTimeout,
        system: 'Reply with exactly one word.',
        messages: [{ role: 'user', content: 'Say: ok' }],
        temperature: 0,
        max_tokens: 5,
        signal: controller.signal,
      });
    } else {
      const client = getOpenAIClientFor(name);
      const model = activeModel(name) || entry.defaultModel || '';
      if (!model) {
        throw new Error(`${entry.label} 未指定模型，请在 /app/setup.html 填写 Model`);
      }
      const testBody = {
        model,
        messages: [
          { role: 'system', content: 'Reply with exactly one word.' },
          { role: 'user', content: 'Say: ok' },
        ],
        max_tokens: isReasoningModel(model, 'primary') ? 256 : 5,
      };
      if (!shouldOmitSamplingParams(name, model, 'primary')) {
        testBody.temperature = 0;
      }
      await client.chat.completions.create(
        testBody,
        { signal: controller.signal },
      );
    }
    return { ok: true, provider: name, label: entry.label, latency_ms: Date.now() - t0 };
  } finally {
    clearTimeout(timeout);
  }
}
