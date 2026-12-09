import './test_env.mjs';
import vm from 'node:vm';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSuite, gen, runStandaloneSuite } from './pbt.mjs';
import { createFixtureCompanion, extractBraceBlock, nextTestSeq } from './test_env.mjs';
import * as dbm from '../../src/db.mjs';
import {
  CHAT_FALLBACK,
  isChatFallback,
  boundedNumber,
  normalizeChatResponse,
  chatFailureMetadata,
} from '../../src/chat_response.mjs';
import {
  usesGroundedReplies,
  generateGroundedReply,
} from '../../src/reply_pipeline.mjs';
import {
  reviewGroundedReply,
  findRevisedDuplicate,
} from '../../src/reply_review.mjs';
import {
  reviewPressureTail,
  availabilityWindowForReply,
  preserveAvailabilityWindow,
} from '../../src/pressure_tail.mjs';
import {
  isBehaviorStopRequested,
  parseBehaviorFollowupDelay,
  prepareBehaviorContext,
  resolveBehaviorPlan,
} from '../../src/behavior_runtime.mjs';
import {
  recordBehaviorDelivery,
  claimDueBehaviorTask,
  finishBehaviorTask,
  observeBehaviorInput,
  readBehaviorState,
} from '../../src/behavior_tasks.mjs';
import {
  getAdaptiveMinMaxTokens,
  resetAdaptiveTokenFloors,
  isReasoningModel,
} from '../../src/providers/chat.mjs';
import {
  validateCustomConfig,
} from '../../src/providers/custom.mjs';
import {
  embedTextWithDescriptor,
  getActiveEmbeddingProvider,
} from '../../src/providers/embedding.mjs';
import {
  saveImageProfile,
  listImageProfiles,
  deleteImageProfile,
} from '../../src/providers/image.mjs';
import {
  sendMessage,
  peekSendQuota,
} from '../../src/ilink.mjs';

const suite = createSuite('reply_providers_ilink');

// Extract internal pure helpers safely by brace balance (zero comment-anchor fragility)
const chatProvPath = fileURLToPath(new URL('../../src/providers/chat.mjs', import.meta.url));
const adaptiveBlock = [
  'const _adaptiveTokenFloors = new Map();',
  extractBraceBlock(chatProvPath, /function adaptiveModelKey\s*\(/),
  extractBraceBlock(chatProvPath, /function getReasoningMaxTokensFloor\s*\(/),
  extractBraceBlock(chatProvPath, /function getAdaptiveMaxTokensCeiling\s*\(/),
  extractBraceBlock(chatProvPath, /function computeNextAdaptiveMaxTokens\s*\(/),
  extractBraceBlock(chatProvPath, /function rememberAdaptiveTokenFloor\s*\(/),
  extractBraceBlock(chatProvPath, /function shouldOmitSamplingParams\s*\(/),
].join('\n');

const chatInternals = vm.runInNewContext(
  `${adaptiveBlock}\n({ computeNextAdaptiveMaxTokens, rememberAdaptiveTokenFloor, shouldOmitSamplingParams, _adaptiveTokenFloors })`,
  {
    boundedNumber,
    readSetting: (k) => (process.env[k] || ''),
    isReasoningModel,
    log: () => {},
    Map,
    Date,
  },
);

const aiPath = fileURLToPath(new URL('../../src/ai.mjs', import.meta.url));
const isRetryableError = vm.runInNewContext(
  `(${extractBraceBlock(aiPath, /function isRetryableError\s*\(/)})`,
);

const botPath = fileURLToPath(new URL('../../src/bot.mjs', import.meta.url));
const botSrc = readFileSync(botPath, 'utf8');
const segConsts = [
  botSrc.match(/const MAX_SEGMENTS\s*=\s*\d+;/)?.[0] || 'const MAX_SEGMENTS = 4;',
  botSrc.match(/const KAOMOJI_INNER_CHARS\s*=\s*\/.*\/;/)?.[0],
  botSrc.match(/const KAOMOJI_TRAIL\s*=\s*\/.*\/g;/)?.[0],
  botSrc.match(/const KAOMOJI_SOLO_SYM\s*=\s*\/.*\/g;/)?.[0],
  extractBraceBlock(botPath, /function stripKaomoji\s*\(/),
  extractBraceBlock(botPath, /function postProcessReply\s*\(/),
  extractBraceBlock(botPath, /function splitReplySegments\s*\(/),
].filter(Boolean).join('\n');
const botSegments = vm.runInNewContext(
  `${segConsts}\n({ postProcessReply, splitReplySegments, MAX_SEGMENTS })`,
);

const ilinkPath = fileURLToPath(new URL('../../src/ilink.mjs', import.meta.url));
const ilinkInternals = vm.runInNewContext(
  `const SEND_NETWORK_RETRY_DELAYS_MS = [600, 1500];
${extractBraceBlock(ilinkPath, /function isTransientNetworkError\s*\(/)}
${extractBraceBlock(ilinkPath, /async function withSendNetworkRetry\s*\(/)}
({ isTransientNetworkError, withSendNetworkRetry })`,
  { log: () => {}, setTimeout, shortBot: (s) => String(s || '').slice(0, 8) },
);

const voicePath = fileURLToPath(new URL('../../src/voice_emotion.mjs', import.meta.url));
const tryParseJson = vm.runInNewContext(
  `(${extractBraceBlock(voicePath, /function tryParseJson\s*\(/)})`,
);

// ── BC-25: Chat Response Classification, Metadata Safety & Token Floor ───────

suite.add(
  'BC-25.1 normalizeChatResponse emits deterministic typed errors; chatFailureMetadata strips secrets; adaptive tokens & retryable codes hold',
  { bugClassId: 'BC-25', trials: 180 },
  gen.record({
    finishReason: gen.elements(['stop', 'content_filter', 'safety', 'tool_calls', 'length', 'max_tokens', null]),
    refusal: gen.boolean(),
    textKind: gen.elements(['valid', 'whitespace', 'nonstring', 'array_text']),
    curTokens: gen.int(64, 10000),
    hasReasoning: gen.boolean(),
    httpStatus: gen.elements([200, 400, 401, 403, 404, 429, 500, 502, 503]),
  }),
  ({ finishReason, refusal, textKind, curTokens, hasReasoning, httpStatus }) => {
    const text = textKind === 'valid'
      ? '  好的呀  '
      : textKind === 'whitespace'
        ? '   \n\t  '
        : textKind === 'nonstring'
          ? { bad: true }
          : [{ type: 'text', text: '分段' }, { type: 'text', text: '文本' }];

    let gotErr = null;
    let gotOk = null;
    try {
      gotOk = normalizeChatResponse({ text, finishReason, refusal, reasoning: hasReasoning ? 'think' : null });
    } catch (e) {
      gotErr = e;
    }

    const lower = finishReason?.toLowerCase();
    if (refusal || ['content_filter', 'safety'].includes(lower)) {
      if (!gotErr || gotErr.code !== 'response_refused' || gotErr.retryable !== false) return false;
    } else if (lower === 'tool_calls') {
      if (!gotErr || gotErr.code !== 'unsupported_tool_call' || gotErr.retryable !== false) return false;
    } else if (textKind === 'nonstring') {
      if (!gotErr || gotErr.code !== 'invalid_content' || gotErr.retryable !== false) return false;
    } else if (textKind === 'valid' || textKind === 'array_text') {
      if (!gotOk || typeof gotOk.text !== 'string' || !gotOk.text.trim()) return false;
    } else if (['length', 'max_tokens'].includes(lower)) {
      if (!gotErr || gotErr.code !== 'token_limit' || gotErr.retryable !== false) return false;
    } else {
      if (!gotErr || gotErr.code !== 'empty_response' || gotErr.retryable !== true) return false;
    }

    if (gotErr) {
      const secretErr = Object.assign(new Error('secret api_key=sk-123456'), {
        code: gotErr.code,
        status: httpStatus,
        finish_reason: finishReason,
        prompt: 'TOP_SECRET_PROMPT',
      });
      const meta = chatFailureMetadata(secretErr);
      const keys = Object.keys(meta).sort();
      if (keys.join(',') !== 'code,finish_reason,status') return false;
      if (JSON.stringify(meta).includes('sk-123456') || JSON.stringify(meta).includes('TOP_SECRET_PROMPT')) return false;
    }

    const nextTok = chatInternals.computeNextAdaptiveMaxTokens(curTokens, { hasReasoning });
    if (curTokens >= 8192 && nextTok !== null) return false;
    if (curTokens < 8192 && (nextTok === null || nextTok <= curTokens || nextTok % 512 !== 0 || nextTok > 8192)) return false;

    resetAdaptiveTokenFloors();
    for (let i = 0; i < 205; i++) {
      chatInternals.rememberAdaptiveTokenFloor('openai', `m_${i}`, 2048);
    }
    if (chatInternals._adaptiveTokenFloors.size > 200) return false;
    if (getAdaptiveMinMaxTokens('deepseek', 'deepseek-chat') !== 0) return false;

    const retryable = isRetryableError({ status: httpStatus });
    const expectRetry = httpStatus === 429 || (httpStatus >= 500 && httpStatus <= 599);
    if (retryable !== expectRetry) return false;

    return chatInternals.shouldOmitSamplingParams('deepseek', 'deepseek-reasoner', 'primary') === true
      && isChatFallback(CHAT_FALLBACK) === true;
  },
);

// ── BC-26: Grounded Review, Duplicate Rewrite, Pressure Tail & Behavior Tasks ─

suite.add(
  'BC-26.1 reviewGroundedReply enforces JSON schema/media/photoActive gates; findRevisedDuplicate & generateGroundedReply bound retries',
  { bugClassId: 'BC-26', trials: 140 },
  gen.record({
    badMode: gen.elements(['valid_keep', 'extra_key', 'control_leak', 'added_sticker', 'photo_unavail', 'fallback_text', 'timeout']),
    photoActive: gen.boolean(),
    repeated: gen.boolean(),
  }),
  async ({ badMode, photoActive, repeated }) => {
    const context = {
      version: 1,
      day: '2026-06-15',
      current: { id: 'current', role: 'user', text: '你在干嘛呢' },
      history: [{ id: 'turn:1', role: 'assistant', text: '刚才在窗边看云朵飘过去，心情很平静。', at: '2026-06-15 10:00' }],
      facts: [],
      events: [],
      unknown: [],
      state: { photoState: { autoPhotoPending: photoActive, recentlySentPhoto: false } },
    };
    const draft = '我在看书呀';
    const judge = async () => {
      if (badMode === 'timeout') {
        const err = new Error('review deadline');
        err.code = 'review_timeout';
        throw err;
      }
      if (badMode === 'extra_key') return { text: JSON.stringify({ decision: 'keep', reasons: [], extra: 1 }) };
      if (badMode === 'control_leak') return { text: JSON.stringify({ decision: 'revise', reply: '【本轮相处行动】好', reasons: ['style'] }) };
      if (badMode === 'added_sticker') return { text: JSON.stringify({ decision: 'revise', reply: '好呀 [STICKER:happy]', reasons: ['style'] }) };
      if (badMode === 'photo_unavail') return { text: JSON.stringify({ decision: 'revise', reply: '照片我这儿发不出来', reasons: ['unsupported_fact'] }) };
      if (badMode === 'fallback_text') return { text: JSON.stringify({ decision: 'revise', reply: CHAT_FALLBACK, reasons: ['style'] }) };
      return { text: JSON.stringify({ decision: 'keep', reasons: [] }) };
    };

    const res = await reviewGroundedReply({ draft, context, companion: { id: 1, name: '小晴' }, probe: true }, judge);
    if (badMode === 'valid_keep') {
      if (res.status !== 'kept' || res.reply !== draft) return false;
    } else if (badMode === 'photo_unavail' && !photoActive) {
      if (res.status !== 'revised') return false;
    } else {
      if (res.status !== 'fallback' || res.reply !== CHAT_FALLBACK) return false;
    }

    const dup = findRevisedDuplicate(
      repeated ? '刚才在窗边看云朵飘过去，心情还算平静。' : '刚刚泡了一杯热乌龙茶',
      context,
    );
    if (repeated && !dup) return false;
    if (!repeated && dup) return false;

    const prevBeh = process.env.BEHAVIOR_ENABLED;
    process.env.BEHAVIOR_ENABLED = 'true';
    try {
      if (!usesGroundedReplies({ safe_mode: 0 }, 'none')) return false;
      if (usesGroundedReplies({ safe_mode: 1 }, 'none')) return false;
      let genCalls = 0;
      const pipeRes = await generateGroundedReply(
        {
          companion: { id: 1, user_id: 1, name: '小晴', safe_mode: 0, memory_enabled: 0 },
          userText: '在干嘛呢',
          history: context.history,
          events: [],
          probe: true,
          weather: null,
        },
        {
          generate: async () => { genCalls++; return `第${genCalls}次回复`; },
          review: async () => ({ reply: '刚才在窗边看云朵飘过去，心情很平静。', status: 'revised', reasons: ['unsupported_fact'] }),
          search: async () => '',
        },
      );
      return genCalls === 2 && Boolean(pipeRes.reply);
    } finally {
      if (prevBeh === undefined) delete process.env.BEHAVIOR_ENABLED;
      else process.env.BEHAVIOR_ENABLED = prevBeh;
    }
  },
);

suite.add(
  'BC-26.2 reviewPressureTail only returns verbatim prefix; availabilityWindow preserves range; behavior_tasks aborts stale delivery & enforces lease',
  { bugClassId: 'BC-26', trials: 140 },
  gen.record({
    pressureKind: gen.elements(['pressuring', 'self_worry', 'too_long', 'disabled']),
    delayMins: gen.elements([0, 1, 30, 1440, 1441]),
    unit: gen.elements(['分钟', '小时']),
    stopAfterStart: gen.boolean(),
  }),
  async ({ pressureKind, delayMins, unit, stopAfterStart }) => {
    const draft = pressureKind === 'self_worry'
      ? '那你先去忙，怕你来了我还没收拾好'
      : pressureKind === 'too_long'
        ? '我先去忙一下。别迟到哦' + 'x'.repeat(1200)
        : '好的我知道了。别磨磨蹭蹭的！';

    const judged = await reviewPressureTail(
      draft,
      { enabled: pressureKind !== 'disabled', safetyLevel: 'none' },
      async () => ({ text: '1' }),
    );
    if (!draft.startsWith(judged)) return false;
    if (pressureKind !== 'pressuring' && judged !== draft) return false;
    if (pressureKind === 'pressuring' && judged !== '好的我知道了。') return false;

    const win = availabilityWindowForReply('我今天 8:30 到 9:00 有空');
    if (!win) return false;
    const preserved = preserveAvailabilityWindow('那定在8:30', win);
    if (preserved !== '那定在8:30 到 9:00') return false;

    const parsedDelay = parseBehaviorFollowupDelay(`${delayMins}${unit}后再问我`);
    const totalMins = delayMins * (unit === '小时' ? 60 : 1);
    const expectValidDelay = totalMins >= 1 && totalMins <= 1440;
    if ((parsedDelay !== null) !== expectValidDelay) return false;

    const prevBeh = process.env.BEHAVIOR_ENABLED;
    process.env.BEHAVIOR_ENABLED = 'true';
    try {
      const { account, companion } = createFixtureCompanion(dbm, { proactive_enabled: 1, silent_mode: 0 });
      const botId = `bot_beh_${nextTestSeq()}`;
      const wxUser = `wx_beh_${nextTestSeq()}`;
      dbm.bindWechatAccount({ accountId: account.id, wechatUserId: wxUser, botId, botToken: 'tok', companionId: companion.id });
      const startedAt = 1_000_000;
      const ctx = prepareBehaviorContext({
        companion: dbm.getCompanionById(companion.id),
        userText: '我今天工作压力好大，15分钟后再问我',
        channel: 'wechat',
      });
      const plan = resolveBehaviorPlan(ctx, { scenario: 'support', action: 'validate' });
      if (!plan) return false;

      if (stopAfterStart) {
        if (!isBehaviorStopRequested('先别聊这个了')) return false;
        observeBehaviorInput(companion.id, '先别聊这个了', { now: startedAt + 50 });
        const rec = recordBehaviorDelivery({
          companionId: companion.id, turnKey: `tk_${nextTestSeq()}`, plan,
          userText: '我今天工作压力好大，15分钟后再问我', deliveredText: '抱抱你',
          channel: 'wechat', now: startedAt + 100, inputStartedAt: startedAt,
        });
        return rec === null && readBehaviorState(companion.id, { now: startedAt + 150 })?.scenario === 'pause';
      }

      const rec = recordBehaviorDelivery({
        companionId: companion.id, turnKey: `tk_${nextTestSeq()}`, plan,
        userText: '我今天工作压力好大，15分钟后再问我', deliveredText: '抱抱你',
        channel: 'wechat', now: startedAt, inputStartedAt: startedAt,
      });
      if (!rec) return false;
      const task = claimDueBehaviorTask(companion.id, { now: startedAt + 15 * 60_000 + 1000 });
      if (!task) return false;
      const wrongFinish = finishBehaviorTask({ ...task, lease_token: 'wrong-lease' }, { status: 'sent', deliveredText: '还在吗' });
      if (wrongFinish !== false) return false;
      return finishBehaviorTask(task, { status: 'sent', deliveredText: '现在好点了吗', now: startedAt + 16 * 60_000 }) === true;
    } finally {
      if (prevBeh === undefined) delete process.env.BEHAVIOR_ENABLED;
      else process.env.BEHAVIOR_ENABLED = prevBeh;
    }
  },
);

// ── BC-27: Reply Segmentation & iLink Retry/Quota Queue ──────────────────────

suite.add(
  'BC-27.1 splitReplySegments caps at MAX_SEGMENTS (4) preserving paragraphs/URLs/text; isTransientNetworkError & iLink retry/queue bounds',
  { bugClassId: 'BC-27', trials: 160 },
  gen.record({
    parts: gen.array(gen.elements(['你好呀', '今天天气真不错', 'https://example.invalid/a?b=1&c=2', '记得带伞哦', '晚安啦', '[STICKER:happy]']), { minLength: 1, maxLength: 7 }),
    sep: gen.elements(['||', '｜｜', '\n\n']),
    errShape: gen.elements(['network', 'http400', 'expired', 'config']),
  }),
  async ({ parts, sep, errShape }) => {
    const raw = parts.join(sep);
    const segs = botSegments.splitReplySegments(raw);
    if (!Array.isArray(segs) || segs.length < 1 || segs.length > botSegments.MAX_SEGMENTS) return false;
    const joined = segs.join('\n');
    for (const p of parts) {
      if (!joined.includes(p)) return false;
    }

    const err = new Error('test err');
    if (errShape === 'http400') err.httpStatus = 400;
    if (errShape === 'expired') err.sessionExpired = true;
    if (errShape === 'config') err.configError = true;
    const transient = ilinkInternals.isTransientNetworkError(err);
    if (transient !== (errShape === 'network')) return false;

    let attempts = 0;
    try {
      await ilinkInternals.withSendNetworkRetry(
        async () => { attempts++; throw err; },
        { label: 'pbt', botId: 'b1', clientId: 'c1', retryDelaysMs: [0, 0] },
      );
    } catch {
      // Expected
    }
    if (errShape === 'network' && attempts !== 3) return false;
    if (errShape !== 'network' && attempts !== 1) return false;

    // Quota exhaustion check: 6 sends hit HTTP 200 and exhaust quota; 7th enqueues locally without hitting HTTP
    const botId = `pbt_bot_${nextTestSeq()}`;
    if (await sendMessage({ botId, token: 'tok_test', baseUrl: 'http://127.0.0.1:9' }, {}, 'hi') !== false) return false;
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ret":0,"errcode":0}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const ctx = { botId, token: 'tok_test', baseUrl: `http://127.0.0.1:${port}` };
    try {
      for (let i = 0; i < 6; i++) {
        const sent = await sendMessage(ctx, { to_user_id: 'u1', context_token: 'ct' }, `m${i}`);
        if (!sent) return false;
      }
      if (hits !== 6) return false;
      if (peekSendQuota(botId) !== false) return false;
      const queued = await sendMessage(ctx, { to_user_id: 'u1', context_token: 'ct' }, 'queued_msg');
      return queued === true && hits === 6;
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  },
);

// ── BC-28: Custom Provider Validation, Native Embeddings, Image Masking & Qwen JSON ─

suite.add(
  'BC-28.1 validateCustomConfig, custom embedding native dimensions + identity health reset, sanitizeImageProfile & tryParseJson',
  { bugClassId: 'BC-28', trials: 130 },
  gen.record({
    badConfig: gen.elements(['valid', 'ftp', 'creds', 'query', 'ws_key', 'ctrl_model']),
    dim: gen.elements([768, 1536, 3072]),
    badVec: gen.elements(['valid', 'zero', 'nan']),
    singleQuoteJson: gen.boolean(),
  }),
  async ({ badConfig, dim, badVec, singleQuoteJson }) => {
    const cfg = {
      baseURL: badConfig === 'ftp' ? 'ftp://example.invalid/v1'
        : badConfig === 'creds' ? 'https://user:pass@example.invalid/v1'
          : badConfig === 'query' ? 'https://example.invalid/v1?x=1'
            : 'https://example.invalid/v1',
      apiKey: badConfig === 'ws_key' ? 'bad key' : 'sk_valid_ascii_key',
      model: badConfig === 'ctrl_model' ? 'bad\x01model' : 'text-model',
    };
    let threw = false;
    try {
      validateCustomConfig(cfg);
    } catch {
      threw = true;
    }
    if ((badConfig !== 'valid') !== threw) return false;

    const prevProv = process.env.EMBEDDING_PROVIDER;
    const prevUrl = process.env.EMBEDDING_BASE_URL;
    const prevKey = process.env.EMBEDDING_API_KEY;
    const prevModel = process.env.EMBEDDING_MODEL;
    const prevFetch = globalThis.fetch;

    process.env.EMBEDDING_PROVIDER = 'custom';
    process.env.EMBEDDING_BASE_URL = 'https://emb.example.invalid/v1';
    process.env.EMBEDDING_API_KEY = `key_${dim}_${badVec}`;
    process.env.EMBEDDING_MODEL = 'custom-emb';

    const vector = badVec === 'zero'
      ? new Array(dim).fill(0)
      : badVec === 'nan'
        ? [NaN, ...new Array(dim - 1).fill(1)]
        : Array.from({ length: dim }, (_, i) => (i + 1) / dim);

    globalThis.fetch = async () => Response.json({ data: [{ embedding: vector }] });
    try {
      const res = await embedTextWithDescriptor('测试文本');
      if (badVec === 'valid') {
        if (!res || res.vector.length !== dim || res.descriptor.dimension !== dim) return false;
        if (getActiveEmbeddingProvider().health.state !== 'ok') return false;
        // Changing API key must alter identity hash & reset health to unverified
        process.env.EMBEDDING_API_KEY = `rotated_key_${dim}_${nextTestSeq()}`;
        if (getActiveEmbeddingProvider().health.state !== 'unverified') return false;
      } else if (res !== null) {
        return false;
      }
    } finally {
      globalThis.fetch = prevFetch;
      if (prevProv === undefined) delete process.env.EMBEDDING_PROVIDER; else process.env.EMBEDDING_PROVIDER = prevProv;
      if (prevUrl === undefined) delete process.env.EMBEDDING_BASE_URL; else process.env.EMBEDDING_BASE_URL = prevUrl;
      if (prevKey === undefined) delete process.env.EMBEDDING_API_KEY; else process.env.EMBEDDING_API_KEY = prevKey;
      if (prevModel === undefined) delete process.env.EMBEDDING_MODEL; else process.env.EMBEDDING_MODEL = prevModel;
    }

    // Image profile must mask secret API key
    const secretVal = `sk_secret_${nextTestSeq()}_abcdefgh`;
    const saved = saveImageProfile({
      name: 'pbt_img',
      provider: 'custom',
      base_url: 'https://img.example.invalid/v1',
      model: 'img-model',
      api_key: secretVal,
    });
    const list = listImageProfiles({ includeBuiltinDefault: false });
    const found = list.find(p => p.id === saved.id);
    deleteImageProfile(saved.id);
    if (!found || JSON.stringify(found).includes(secretVal) || !found.key_configured) return false;

    const rawJson = singleQuoteJson
      ? "{'transcript': '你好呀', 'tone': '温柔', 'emotion': '开心', 'energy': '中'}"
      : '{"transcript":"你好呀","tone":"温柔","emotion":"开心","energy":"中"}';
    const parsed = tryParseJson(rawJson);
    return parsed?.transcript === '你好呀' && parsed?.emotion === '开心';
  },
);

await runStandaloneSuite(suite, import.meta.url);
export default suite;
