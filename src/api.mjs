import { shanghaiParts } from './utils/time.mjs';
import { isChatFallback } from './chat_response.mjs';
import { CUSTOM_CAPABILITIES, readProviderSetting, customProviderStatus, saveCustomProviderConfig, testCustomProvider } from './providers/custom.mjs';
/**
 * REST API 服务
 *
 * Companion CRUD:
 *   POST   /api/companions                      创建
 *   PUT    /api/companions/:id                  更新（支持局部更新）
 *   GET    /api/companions/:id                  查询（by DB id）
 *   GET    /api/companions/user/:uid            查询（by wechat_user_id，?bot_id=...）
 *   GET    /api/companions/:id/prompt           预览 system prompt
 *   GET    /api/companions/:id/context          获取最近对话上下文
 *   DELETE /api/companions/:id/context          清空最近对话上下文
 *
 * 礼物系统:
 *   GET    /api/gifts/catalog                   获取礼物目录
 *   GET    /api/companions/:id/gifts            查看送礼历史
 *   POST   /api/companions/:id/gifts            送礼并增加好感度
 *
 * 图片反应记忆:
 *   POST   /api/companions/:id/image-reaction   根据图片描述提取记忆并返回反应文案
 *
 * 节日/纪念日提醒:
 *   GET    /api/companions/:id/reminders        列出提醒
 *   POST   /api/companions/:id/reminders        新增提醒
 *   PUT    /api/companions/:id/reminders/:rid   更新提醒
 *   DELETE /api/companions/:id/reminders/:rid   删除提醒
 *   GET    /api/companions/:id/reminders/due    查询到期提醒
 *
 * 状态面板:
 *   GET    /api/companions/:id/status           心情/好感度/场景/阶段/记忆数
 *   PUT    /api/companions/:id/mood             手动设置心情
 *   PUT    /api/companions/:id/scene            切换场景
 *   PUT    /api/companions/:id/affection        手动调整好感度
 *   PUT    /api/companions/:id/chat-mode        切换对话模式
 *
 * 长期记忆:
 *   GET    /api/companions/:id/memories         列出所有记忆
 *   POST   /api/companions/:id/memories         手动添加记忆
 *   DELETE /api/companions/:id/memories/:mid    删除单条记忆
 *   DELETE /api/companions/:id/memories         清空所有记忆
 *
 * 用户画像:
 *   GET    /api/companions/:id/user-profile     获取用户画像
 *   PUT    /api/companions/:id/user-profile     更新用户画像
 *
 * P2A — 导入/导出:
 *   GET    /api/companions/:id/export           导出角色 JSON (?include_memories=1)
 *   POST   /api/companions/import               导入角色 JSON
 *
 * P2A — 成就/里程碑:
 *   GET    /api/companions/:id/achievements     查看成就列表
 *
 * P2A — 事件图谱:
 *   GET    /api/companions/:id/event-graph      获取轻量事件图谱
 *
 * Copyright (c) 2026 溪语 AI Contributors. MIT License.
 */

import express from 'express';
import crypto from 'crypto';
import path from 'path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'url';
import { createGzipMiddleware, applyStaticCacheHeaders } from './http_compression.mjs';
import { promisify } from 'util';
import { spawn } from 'child_process';
import { readFileSync, writeFileSync, unlinkSync, existsSync, mkdirSync } from 'fs';
import QRCode from 'qrcode';
import { log }  from './logger.mjs';
import { signToken, requireAuth, softAuth } from './auth.mjs';
import {
  signAdminToken, requireAdmin, verifyAdminCredentials,
  regenerateAdminPassword, loadAdminCredentials,
} from './admin.mjs';
import { rateLimit } from './ratelimit.mjs';
import {
  getIlinkStatusSnapshot, getBotQrcode, getQrcodeStatus, DEFAULT_BASE_URL,
  getWechatConfigStatus, getContextTokenWindowStatus,
} from './ilink.mjs';
import { getEmailMode } from './email.mjs';
import { buildSystemPrompt } from './companion.mjs';
import { buildImageReactionText, computeRelationshipStage, extractImageMemories } from './memory.mjs';
import { refreshLiveWeatherQuietly, getCachedLiveWeather } from './utils/weather.mjs';
import { deactivateSafeMode } from './minor_guard.mjs';
import { generatePersonaFacts, generateAvatarCandidates, embedText } from './ai.mjs';
import { getActiveChatProvider, getActiveAuxChatProvider, isChatProviderConfigured, REGISTRY as CHAT_REGISTRY } from './providers/chat.mjs';
import { getReasoningTraces, isReasoningCaptureEnabled } from './reasoning_debug.mjs';
import './plugins/builtins.mjs';
import { getCompanionPluginsStatus, setCompanionPluginConfig } from './plugins/registry.mjs';
import { runManualSurfForCompanion } from './plugins/surf_engine.mjs';
import {
  detectFfmpeg,
  getStudioMediaDir,
  getStudioMediaR2Key,
  CHIBI_REF_ROLES,
  getSocialChibiRefs,
  saveSocialChibiRef,
  deleteSocialChibiRef,
  readSocialChibiRefBuffer,
  generateDouyinDraft,
  renderDouyinDraftAssets,
  suggestPublicReplies,
  markDraftPublishedWithBackflow,
  recordSocialReplyBackflow,
} from './plugins/publishers/douyin_studio.mjs';
import {
  getDouyinSidecarConfig,
  saveDouyinSidecarConfig,
  sanitizeSidecarConfigForClient,
  checkSidecarHealth,
} from './plugins/publishers/sidecar_bridge.mjs';
import {
  publishExistingDraftViaSidecar,
  runAutonomousDouyinPostForCompanion,
  runAutonomousCommentPatrolForCompanion,
  sendPendingCommentReply,
} from './plugins/publishers/douyin_autonomy.mjs';
import { isPublicStudioAllowed } from './public_persona.mjs';
import { getActiveImageProvider } from './providers/image.mjs';
import { getActiveVisionProvider, REGISTRY as VISION_REGISTRY } from './providers/vision.mjs';
import { getActiveAsrProvider, REGISTRY as ASR_REGISTRY } from './providers/asr.mjs';
import { getActiveEmbeddingProvider, testEmbeddingProvider } from './providers/embedding.mjs';
import { downloadImageWithGuards } from './security/netguard.mjs';
import { synthesizeMp3Only } from './voice_pipeline.mjs';
import { recognizeVoice } from './ai.mjs';
import { REGISTRY as TTS_REGISTRY, getTtsStatus, normalizeFishTtsValue } from './providers/tts.mjs';
import { getActiveSearchProvider, REGISTRY as SEARCH_REGISTRY } from './web_search.mjs';
import {
  buildCompanionExport, validateCompanionImport, importCompanionForUser,
  MAX_IMPORT_BYTES,
} from './persona_export.mjs';
import { getCompanionAchievements, tryAchievement } from './achievements.mjs';
import { getCompanionEventGraph, processMemoryForGraph } from './event_graph.mjs';
import { loadProviderPricing, estimateProviderCost } from './provider_costs.mjs';

// 异步生成元认知（不阻塞主响应）。所有 category 数组扁平化为 facts 列表存表
async function asyncGeneratePersonaFacts(companion) {
  try {
    const data = await generatePersonaFacts(companion);
    if (!data || typeof data !== 'object') {
      log('warn', `[Persona] generate 返回空 companion=${companion.id}`);
      return;
    }
    const facts = [];
    // v1.5.2: 类目 12 → 19（加 neighbors/teachers/first_crush/food_taste/music_taste/place_attachment/worldview）
    for (const cat of [
      'childhood', 'school', 'family', 'neighbors', 'teachers',
      'friends', 'first_crush', 'pets', 'important_events',
      'values', 'love_view', 'fears',
      'food_taste', 'music_taste', 'place_attachment',
      'habits', 'secrets', 'linguistic_quirks', 'worldview',
    ]) {
      const list = Array.isArray(data[cat]) ? data[cat] : [];
      for (const item of list) {
        const content = String(item || '').trim();
        if (content) facts.push({ category: cat, content });
      }
    }
    if (facts.length === 0) {
      log('warn', `[Persona] 解析出 0 条 facts companion=${companion.id}`);
      return;
    }
    savePersonaFacts(companion.id, facts);
    log('info', `[Persona] companion=${companion.id} ${companion.name} 元认知已生成 ${facts.length} 条 (categories=${Object.keys(data).filter(k => data[k]?.length).join(',')})`);
  } catch (e) {
    log('error', `[Persona] async 生成失败 companion=${companion.id}: ${e.message}`);
  }
}
import { sendVerificationEmail } from './email.mjs';
// 支付/订阅模块在开源版本中未包含。如需启用，请自行接入支付宝/微信支付等并实现 billing.mjs。
// import {
//   PLAN_CATALOG, isAlipayConfigured, buildPagePayUrl,
//   verifyNotifySignature, queryTrade,
// } from './billing.mjs';
import {
  getCompanionById, getCompanion, ensureCompanion, createCompanion, createCompanionForAccount, updateCompanion, patchCompanion,
  saveMemory, saveMemories, recallMemories,
  saveImageReaction,
  getConversationContext, clearConversationContext,
  GIFT_CATALOG, getGiftById, saveCompanionGift, getCompanionGifts,
  WARDROBE_SEASONS, WARDROBE_OCCASIONS, inferWardrobeTaxonomy,
  createWardrobeItem, getWardrobeItem, listWardrobeItems, wearWardrobeItem, updateWardrobeItem, deleteWardrobeItem, findWardrobeItemByPreset,
  createWardrobeOutfitSet, listWardrobeOutfitSets, updateWardrobeOutfitSet, deleteWardrobeOutfitSet, wearWardrobeOutfitSet,
  getReminders, createReminder, updateReminder, deleteReminder, getDueReminders,
  getUserProfile, getUserProfileForRecall, upsertUserProfile, softClearMemories,
  getBotContextForCompanion, getDb, // BILLING_DISABLED: 保留 db helper 以便 18 岁后恢复
  getLastVerificationSend, countVerificationSendsSince, saveVerificationCode,
  getVerificationCode, deleteVerificationCode, bumpVerificationAttempt,
  createUserAccount, getUserAccountByUsername, getUserAccountByEmail,
  getUserAccountById, getUserAccountWithPassword, updateUserPassword,
  getOrCreateSingleUserOwner,
  getCompanionTimeline, savePersonaFacts, getPersonaFacts, hasPersonaFacts,
  getDailySchedule, shanghaiDateKey,
  matchAvatarPresets, countAvatarPresets,
  setAccountBanned, listAllAccounts, countAllAccounts,
  getAccountUsageSummary, getAccountUsageHistory, getGlobalUsageToday,
  bindWechatAccount, rebindWechatAccount, getWechatAccountByAccountId, getCompanionByAccountId,
  createPendingBindSession, getPendingBindSession,
  findCurrentCompanionForAccount, consumeQrcodeBindSession, ensureCompanionOwnedByAccount,
  deleteCompanionForAccount, deleteAccountWithData, removeCompanionMemoryArchiveDir,
  deletePhotoFingerprintsByKind,
  listAlbumPhotosPage, getAlbumPhotoForCompanion,
  getMemoriesV2, patchMemory, softDeleteMemory, archiveMemory, isCompanionOwnedByAccount,
  listCompanionFeedItems, getSurfState,
  listSocialDrafts, getSocialDraftById, updateSocialDraft, listSocialReplyLogs, getSocialAutonomyState,
  listPreferences, upsertPreference, deletePreference,  // v1.8.0 #3
  listShaping, deleteShaping,  // 共建留痕（你们的默契）
  getActiveCurrentWorks, listRecentCurrentWorks, retireCurrentWorkForCompanion,
  getActiveLifeStates, listRecentLifeStates, resolveLifeStateForCompanion,
  listAllOpenLoops, updateOpenLoopForCompanion, deleteOpenLoopForCompanion,
  getUnconsumedMissed, markMissedConsumed,
  getActiveDateSession, listDateSessions, settleDateSessionRow,
  upsertEmotionState,
  getEmotionHistoryTrend,
  getDiaryEntries, countDiaryEntries,
  getDailyThought, getRecentDailyThoughts,
  getAppSetting, setAppSetting, deleteAppSetting,
  getArcState, getOpenRelationshipEvent, listRelationshipEvents, listArcSignalLog, resetArcForCompanion,
} from './db.mjs';
import { MEMORY_SUBJECTS } from './memory_provenance.mjs';
import { indexMemory } from './memory_indexing.mjs';
import { MEMORY_LAYERS, MEMORY_STATUSES, MEMORY_SOURCES, normalizeMemoryLayer, normalizeMemoryWeight } from './memory_v2.mjs';
import { getEmotionTrend, getEmotionStateWithDefaults, getMissingLevel, getMissingLabel } from './emotion_state.mjs';
import { generateDailyThoughtForCompanion } from './thoughts.mjs';
import { generateOfflineLetter, renderLetterToText, parseLetterText, verifyLetterSignature } from './letter.mjs';
import {
  insertTimeCapsule, listTimeCapsulesForCompanion, getTimeCapsule, deleteTimeCapsule,
  listRelationalDiariesForCompanion, getRelationalDiaryById, updateRelationalDiaryBody, softDeleteRelationalDiary,
} from './db.mjs';
import { openOneCapsule } from './time_capsule.mjs';
import { generateRelationalDiaryForCompanion } from './relational_diary.mjs';
// v1.9.9 Bug 1：让 dashboard 打开时如果今天日程缺失就立即触发生成
import { ensureScheduleForCompanion, regenerateDailyScheduleForCompanion } from './plan_tasks.mjs';

// 由 index.mjs 注入：{ registerBotAccount, unregisterBotAccount, listBotPool }
let botPoolHandle = null;
export function setBotPoolHandle(handle) { botPoolHandle = handle; }

// session_id -> { qrcode, baseUrl, accountId, status, botToken?, botId?, userId?, abortController }
const ilinkQrSessions = new Map();

const router = express.Router();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');

// ─── 工具 ─────────────────────────────────────────────────────────────────────
function ok(res, data, code = 200)            { return res.status(code).json({ ok: true, data }); }
function err(res, msg, code = 400, extra = {}) { return res.status(code).json({ ok: false, error: msg, ...extra }); }
function intId(s) { const n = Number(s); return Number.isInteger(n) && n > 0 ? n : null; }
function authOk(res, message, code = 200) { return res.status(code).json({ success: true, message }); }
function authErr(res, message, code = 400, extra = {}) { return res.status(code).json({ success: false, message, ...extra }); }
function noStore(res) { res.set('Cache-Control', 'no-store'); return res; }

// v1.10.22: 部署版屏蔽所有 setup/* 写端点和 provider 改动入口，避免用户改自托管 key
function blockIfHosted(_req, res, next) {
  if (String(process.env.HOSTED_MODE || '').toLowerCase() === 'true') {
    return res.status(404).json({ ok: false, message: 'not available' });
  }
  next();
}

const VERIFICATION_PURPOSES = new Set(['login', 'register', 'reset_password']);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_RE = /^[一-龥a-zA-Z0-9_]{2,20}$/;  // v1.17.x: 允许中文用户名（2-20 位，中文/字母/数字/下划线）
const CODE_TTL_MS = 5 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_SENDS = 5;
const _WECHAT_QR_TTL_MS = 5 * 60 * 1000;
const scryptAsync = promisify(crypto.scrypt);
const wechatLoginSessions = new Map();
const ILINK_PLUGIN_VERSION = '2.4.4';
const ILINK_BOT_TYPE = '3';
const [ilinkVmaj, ilinkVmin, ilinkVpat] = ILINK_PLUGIN_VERSION.split('.').map(Number);
const ILINK_CLIENT_VERSION = String(((ilinkVmaj & 0xff) << 16) | ((ilinkVmin & 0xff) << 8) | (ilinkVpat & 0xff));

function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function isValidPurpose(purpose) {
  return typeof purpose === 'string' && VERIFICATION_PURPOSES.has(purpose);
}

function generateCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

function hashCode(email, purpose, code) {
  return crypto.createHash('sha256').update(`${email}:${purpose}:${code}`).digest('hex');
}

function normalizeUsername(username) {
  return typeof username === 'string' ? username.trim().toLowerCase() : '';
}

function publicAccount(row) {
  return row ? { id: row.id, username: row.username, email: row.email } : null;
}

function ilinkConfig() {
  return {
    baseUrl: (process.env.ILINK_BASE_URL || 'https://ilinkai.weixin.qq.com').replace(/\/$/, ''),
    token: process.env.ILINK_BOT_TOKEN || '',
    botId: process.env.ILINK_BOT_ID || '',
  };
}

function ilinkCommonHeaders() {
  return {
    'Content-Type': 'application/json',
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': ILINK_CLIENT_VERSION,
  };
}

function requestIp(req) {
  return String(req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
}

function isLocalhostRequest(req) {
  if (!process.env.TRUST_PROXY && req.get('x-forwarded-for')) return false;
  const ip = requestIp(req);
  return ip === '127.0.0.1' || ip === '::1';
}

function setupTokenMatches(req) {
  // 可选远程初始化令牌：设置 XIYU_SETUP_TOKEN 后，远程请求必须通过 header/body 提供同值 token。
  const expected = process.env.XIYU_SETUP_TOKEN || '';
  if (!expected) return false;
  const provided = req.get('xiyu-setup-token') || req.get('x-setup-token') || req.body?.setup_token || req.body?.token || '';
  if (typeof provided !== 'string') return false;
  const providedBuf = Buffer.from(provided);
  const expectedBuf = Buffer.from(expected);
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function canAnonymousSetupTest(req) {
  const isLocalMode = (process.env.AUTH_MODE || 'local').toLowerCase() !== 'email';
  let userCount = 0;
  try { userCount = countAllAccounts(); } catch {}
  return isLocalhostRequest(req) && isLocalMode && userCount === 0;
}

async function postIlinkLogin(pathname, body) {
  const { baseUrl } = ilinkConfig();
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: ilinkCommonHeaders(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const raw = await response.text();
  let data = {};
  if (raw) {
    try { data = JSON.parse(raw); } catch { data = { raw }; }
  }
  if (!response.ok) {
    const e = new Error(`iLink HTTP ${response.status}: ${raw.slice(0, 200)}`);
    e.status = response.status;
    e.data = data;
    throw e;
  }
  return data;
}

async function getIlinkLogin(pathname, timeoutMs = 37_000) {
  const { baseUrl } = ilinkConfig();
  let response;
  try {
    response = await fetch(`${baseUrl}${pathname}`, {
      method: 'GET',
      headers: ilinkCommonHeaders(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e.name === 'AbortError' || e.name === 'TimeoutError') return { status: 'wait' };
    throw e;
  }
  const raw = await response.text();
  let data = {};
  if (raw) {
    try { data = JSON.parse(raw); } catch { data = { raw }; }
  }
  if (!response.ok) {
    const e = new Error(`iLink HTTP ${response.status}: ${raw.slice(0, 200)}`);
    e.status = response.status;
    e.data = data;
    throw e;
  }
  return data;
}

async function _getIlinkBotQr() {
  const data = await postIlinkLogin(`/ilink/bot/get_bot_qrcode?bot_type=${ILINK_BOT_TYPE}`, {
    local_token_list: [],
  });
  const qrUrl = data.qrcode_img_content || data.qr_url || data.url || null;
  return {
    raw: data,
    qrUrl,
    qrImage: await toQrImageDataUrl(qrUrl, null),
  };
}

async function toQrImageDataUrl(qrUrl, qrBase64) {
  if (qrBase64) {
    return String(qrBase64).startsWith('data:')
      ? String(qrBase64)
      : `data:image/png;base64,${qrBase64}`;
  }
  if (!qrUrl) return null;
  return QRCode.toDataURL(String(qrUrl), {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 360,
    color: {
      dark: '#111111',
      light: '#ffffff',
    },
  });
}

async function _getWechatStatusFromIlink(session) {
  const { token } = ilinkConfig();
  if (session.mode === 'openclaw') {
    const data = await getIlinkLogin(`/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(session.uuid)}`, 3_500);
    return normalizeWechatStatus(data);
  }
  const data = await postIlinkLogin('/cgi-bin/im/getLoginStatus', { token, uuid: session.uuid });
  return normalizeWechatStatus(data);
}

function deepFind(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '') return obj[key];
  }
  for (const value of Object.values(obj)) {
    const found = deepFind(value, keys);
    if (found !== undefined && found !== null && found !== '') return found;
  }
  return undefined;
}

function _normalizeQrPayload(data) {
  return {
    uuid: String(deepFind(data, ['uuid', 'qr_uuid', 'qrcode_uuid', 'session_id']) || ''),
    qrUrl: deepFind(data, ['qrcode_url', 'qr_code_url', 'qr_url', 'url']),
    qrBase64: deepFind(data, ['qrcode_base64', 'qr_code_base64', 'qr_base64', 'base64']),
  };
}

function normalizeWechatStatus(data) {
  const rawStatus = deepFind(data, ['status', 'state', 'login_status', 'scan_status']);
  const code = deepFind(data, ['code', 'errcode']);
  const text = String(rawStatus ?? code ?? '').toLowerCase();
  let status = 'pending';

  if (['expired', 'timeout', '4', '408'].includes(text) || /expire|timeout|过期/.test(text)) {
    status = 'expired';
  } else if (['confirmed', 'success', 'ok', 'login', '2', '200'].includes(text) || /confirm|success|登录成功|确认/.test(text)) {
    status = 'confirmed';
  } else if (['scanned', 'scaned', 'scan', '1'].includes(text) || /scan|扫码|已扫/.test(text)) {
    status = 'scanned';
  }

  const wechatUserId = deepFind(data, [
    'wechat_user_id', 'wechatUserId', 'ilink_user_id', 'ilinkUserId',
    'user_id', 'userId', 'openid', 'open_id',
  ]);
  if (wechatUserId && status !== 'expired') status = 'confirmed';

  return {
    status,
    wechatUserId: wechatUserId ? String(wechatUserId) : null,
    displayName: deepFind(data, ['display_name', 'displayName', 'nickname', 'nick_name']),
    avatarUrl: deepFind(data, ['avatar_url', 'avatarUrl', 'headimgurl']),
  };
}

function _cleanupWechatSessions() {
  const now = Date.now();
  for (const [sessionId, session] of wechatLoginSessions.entries()) {
    if (session.expiresAtMs <= now) wechatLoginSessions.delete(sessionId);
  }
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = await scryptAsync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt}$${key.toString('hex')}`;
}

async function verifyPassword(password, passwordHash) {
  const [algorithm, n, r, p, salt, storedHex] = String(passwordHash || '').split('$');
  if (algorithm !== 'scrypt' || !salt || !storedHex) return false;
  const stored = Buffer.from(storedHex, 'hex');
  const derived = await scryptAsync(password, salt, stored.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  });
  return stored.length === derived.length && crypto.timingSafeEqual(stored, derived);
}

function isValidRegisterCode(email, code) {
  if (!/^\d{6}$/.test(code)) return false;
  const record = getVerificationCode(email, 'register');
  if (!record || record.expires_at_ms < Date.now()) {
    if (record) deleteVerificationCode(email, 'register');
    return false;
  }
  const receivedHash = hashCode(email, 'register', code);
  const ok = crypto.timingSafeEqual(Buffer.from(receivedHash), Buffer.from(record.code_hash));
  if (!ok) bumpVerificationAttempt(email, 'register');  // v1.11.0 安全(M1)
  return ok;
}

function isValidResetCode(email, code) {
  if (!/^\d{6}$/.test(code)) return false;
  const record = getVerificationCode(email, 'reset_password');
  if (!record || record.expires_at_ms < Date.now()) {
    if (record) deleteVerificationCode(email, 'reset_password');
    return false;
  }
  const receivedHash = hashCode(email, 'reset_password', code);
  const ok = crypto.timingSafeEqual(Buffer.from(receivedHash), Buffer.from(record.code_hash));
  if (!ok) bumpVerificationAttempt(email, 'reset_password');  // v1.11.0 安全(M1)
  return ok;
}

function _requireCompanion(res, id) {
  const c = getCompanionById(id);
  if (!c) { err(res, 'companion 不存在', 404); return null; }
  return c;
}

function requireOwnedCompanion(req, res, id) {
  const c = getCompanionById(id);
  if (!c) { err(res, 'companion 不存在', 404); return null; }
  if (!isCompanionOwnedByAccount(id, req.authUser.id)) {
    err(res, '无权访问此 companion', 403);
    return null;
  }
  return c;
}

function fallbackText(value, fallback = '') {
  return value === undefined || value === null || value === '' ? fallback : value;
}

// Parse a system prompt string into named sections for the debug panel
export function parsePromptSections(prompt) {
  const src = String(prompt || '');
  const SECTION_PATTERNS = [
    { key: 'core_persona',       re: /(?:【你叫|你叫)[^\n]+[\s\S]*?(?=\n【(?:你的样子|性格|依恋特质|当前关系|此刻的你|★★ 安全模式|重要规则)|$)/ },
    { key: 'relationship_stage', re: /【(?:当前关系|初恋|暗恋期)[^】]*】[\s\S]*?(?=\n【(?:此刻的你|当前对话模式|你的说话方式|爱好|重要规则)|$)/ },
    { key: 'emotion_hint',       re: /【(?:此刻的你|当前情绪状态)[^】]*】[\s\S]*?(?=\n【(?:当前对话模式|你的说话方式|爱好|重要规则)|$)/ },
    { key: 'user_profile',       re: /【你已知道关于他的信息】[\s\S]*?(?=\n【|\n★|$)/ },
    { key: 'memory_recall',      re: /【(?:按说话人区分的记忆|你记得的关于他的片段|历史对话摘要)[^】]*】[\s\S]*?(?=\n【|\n★|$)/ },
    { key: 'daily_schedule',     re: /【你今天的安排】[\s\S]*?(?=\n【|\n★|$)/ },
    { key: 'recent_context',     re: /【最近对话上下文】[\s\S]*?(?=\n【|\n★|$)/ },
    { key: 'safety_rules',       re: /(?:【★★ 安全模式[^】]*】[\s\S]*?(?=\n【重要规则】|$)|【重要规则】[\s\S]*?$)/ },
  ];

  const sections = {};
  for (const { key, re } of SECTION_PATTERNS) {
    const m = src.match(re);
    sections[key] = m ? redactSecretPatterns(m[0].trim()).slice(0, 1200) : '';
  }
  return sections;
}

// Strip obvious secret patterns before returning prompt content to the client.
// This is a defence-in-depth measure; ownership is already checked by requireOwnedCompanion.
function redactSecretPatterns(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/sk-proj-[A-Za-z0-9\-_]{20,}/g, '[REDACTED]')
    .replace(/sk-[A-Za-z0-9]{10,}/g, '[REDACTED]')
    .replace(/AIza[A-Za-z0-9\-_]{35}/g, '[REDACTED]')
    .replace(/ghp_[A-Za-z0-9]{36}/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9\-_.~+/]{20,}/g, 'Bearer [REDACTED]');
}

function companionSummary(companion) {
  if (!companion) return null;
  const db = getDb();
  const memoryCount = db.prepare("SELECT COUNT(*) as n FROM companion_memories WHERE companion_id = ? AND COALESCE(memory_status, 'active') = 'active'").get(companion.id)?.n ?? 0;
  return {
    id: companion.id,
    name: fallbackText(companion.name, '溪语'),
    avatar_url: fallbackText(companion.avatar_url, null),
    age: fallbackText(companion.age, ''),
    height: fallbackText(companion.height, ''),
    persona: fallbackText(companion.role_title || companion.persona_prompt, ''),
    role_title: fallbackText(companion.role_title, ''),
    intimacy_level: fallbackText(companion.intimacy_level, ''),
    background: fallbackText(companion.backstory || companion.how_met || companion.shared_memory, ''),
    how_met: fallbackText(companion.how_met, ''),
    shared_memory: fallbackText(companion.shared_memory, ''),
    relationship_status: fallbackText(companion.relationship_status, ''),
    persona_prompt: fallbackText(companion.persona_prompt, ''),
    relationship_stage: fallbackText(companion.relationship_stage, '陌生人'),
    affection: companion.affection_level ?? 0,
    mood: fallbackText(companion.current_mood, '平静'),
    scene: fallbackText(companion.current_scene, '在家'),
    chat_mode: fallbackText(companion.chat_mode_active, '日常聊天'),
    memory_count: memoryCount,
    proactive_enabled: !!companion.proactive_enabled,
    // v1.9.9 Bug 3 修复：之前漏返回这个字段，导致 dashboard slider 始终回默认 10。
    proactive_daily_target: Number.isFinite(Number(companion.proactive_daily_target))
      ? Number(companion.proactive_daily_target)
      : 10,
    sticker_reply_enabled: !!companion.sticker_reply_enabled,
    voice_reply_enabled: !!companion.voice_reply_enabled,
    memory_enabled: companion.memory_enabled !== false,
    // v1.9.10 Bug 5：dashboard 有沉默模式 toggle 但之前漏返回 silent_mode 字段，
    // 用户开了刷新就回关（同 Bug 3 模式）。
    silent_mode: !!companion.silent_mode,
    // v1.14 依恋风格 selector：同 proactive_daily_target/silent_mode 的"漏返回→切了又恢复"模式
    attachment_style: fallbackText(companion.attachment_style, 'secure'),
    // v1.19.3 初恋开关：同上模式第三次。默认开（null/undefined 视为 1，仅显式 0 算关）
    first_love: (companion.first_love === 0 || companion.first_love === false) ? 0 : 1,
    // v1.20 安全模式（只读展示；改动只走 age-attestation 专用端点）
    safe_mode: Number(companion.safe_mode) ? 1 : 0,
    // v1.21 冲突与和好弧（只读展示；状态由 relationship_arc 状态机独占写入）
    arc_state: fallbackText(companion.arc_state, 'normal'),
    // 三层相处物理距离底盘（local | ldr | digital）
    presence_mode: fallbackText(companion.presence_mode, 'local'),
  };
}

function normalizeCompanionConfig(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const data = { ...source };
  const first = (...keys) => {
    for (const key of keys) {
      const value = source[key];
      if (value !== undefined && value !== null && value !== '') return value;
    }
    return undefined;
  };

  const roleTitle = first('role_title', 'identity', 'persona_tag', 'persona');
  if (roleTitle !== undefined && data.role_title === undefined) data.role_title = roleTitle;

  const prompt = first('persona_prompt', 'extra_persona', 'extraPersona');
  if (prompt !== undefined && data.persona_prompt === undefined) data.persona_prompt = prompt;

  const personality = first('personality_tags', 'personality');
  if (personality !== undefined && data.personality_tags === undefined) {
    data.personality_tags = Array.isArray(personality)
      ? personality
      : String(personality).split(/[，,\s]+/).map(s => s.trim()).filter(Boolean);
  }

  const background = first('backstory', 'background');
  if (background !== undefined && data.backstory === undefined) data.backstory = background;

  const affection = first('affection_level', 'affection');
  if (affection !== undefined && data.affection_level === undefined) data.affection_level = Number(affection);

  const mood = first('current_mood', 'mood');
  if (mood !== undefined && data.current_mood === undefined) data.current_mood = mood;

  const scene = first('current_scene', 'scene');
  if (scene !== undefined && data.current_scene === undefined) data.current_scene = scene;

  const chatMode = first('chat_mode_active', 'chat_mode');
  if (chatMode !== undefined && data.chat_mode_active === undefined) data.chat_mode_active = chatMode;

  delete data.identity;
  delete data.persona_tag;
  delete data.persona;
  delete data.extra_persona;
  delete data.extraPersona;
  delete data.personality;
  delete data.background;
  delete data.affection;
  delete data.mood;
  delete data.scene;
  delete data.chat_mode;

  return data;
}

function giftReactionText(companion, gift, message) {
  const name = companion?.name || '我';
  const note = message ? `还写了"${String(message).slice(0, 60)}"，` : '';
  if (gift.id === 'flower') return `谢谢你送我的花，${note}${name}会好好珍惜的。`;
  if (gift.id === 'milk_tea') return `奶茶来得刚刚好，${note}感觉心情都变甜了。`;
  if (gift.id === 'necklace') return `这条项链我很喜欢，${note}下次见你一定戴给你看。`;
  if (gift.id === 'ring') return `这枚戒指太特别了，${note}我会认真收好的。`;
  return `谢谢你的礼物，${note}我真的很开心。`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 邮箱验证码
// ─────────────────────────────────────────────────────────────────────────────

// v1.10.0: Cloudflare Turnstile 人机验证（service-side siteverify）
// secret 走 .env，site key 可放前端。失败时返回明确错误，不消耗验证码额度。
// 配置 TURNSTILE_SECRET 后才启用；未配置 → 退回旧行为（不强制人机验证），便于本地 dev。
const TURNSTILE_SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
async function verifyTurnstile(token, remoteIp) {
  const secret = process.env.TURNSTILE_SECRET;
  if (!secret) return { ok: true, skipped: true };  // 未配置 secret → 不强制
  if (!token || typeof token !== 'string') {
    return { ok: false, code: 'missing-token', message: '请先完成人机验证' };
  }
  const form = new URLSearchParams();
  form.append('secret', secret);
  form.append('response', token);
  if (remoteIp) form.append('remoteip', remoteIp);
  try {
    const resp = await fetch(TURNSTILE_SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    const json = await resp.json().catch(() => ({}));
    if (json?.success === true) return { ok: true };
    return {
      ok: false,
      code: (json?.['error-codes'] || []).join(',') || 'verify-failed',
      message: '人机验证失败，请重试',
    };
  } catch (e) {
    log('warn', `[Turnstile] siteverify network error: ${e.message}`);
    // 网络故障保守起见放行 OR 拦截？这里选择拦截，避免被绕过。
    return { ok: false, code: 'verify-network-error', message: '人机验证服务暂时不可用，请稍后重试' };
  }
}

// GET /api/auth/config — 公开认证配置（供登录/注册/找回页动态判断是否开启 Turnstile）
router.get('/auth/config', (_req, res) => {
  const authMode = (process.env.AUTH_MODE || 'local').toLowerCase() === 'email' ? 'email' : 'local';
  const secret = String(process.env.TURNSTILE_SECRET || '').trim();
  const siteKey = String(process.env.TURNSTILE_SITE_KEY || '').trim();
  const turnstileEnabled = Boolean(secret && siteKey);
  return ok(res, {
    auth_mode: authMode,
    turnstile_enabled: turnstileEnabled,
    turnstile_site_key: turnstileEnabled ? siteKey : '',
  });
});

// POST /api/auth/send-code
router.post('/auth/send-code',
  rateLimit({ scope: 'send-code', maxPerWindow: 10, windowMs: 60 * 60 * 1000, message: '验证码请求过于频繁，请 1 小时后再试' }),
  async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const purpose = req.body?.purpose || 'login';
  if (!EMAIL_RE.test(email)) return authErr(res, '邮箱格式不正确');
  if (!isValidPurpose(purpose)) return authErr(res, 'purpose 无效');

  // v1.10.0: 先 Turnstile 校验（注册场景必须；secret 未配置时跳过）
  const remoteIp = (req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '')
    .toString().split(',')[0].trim();
  const tsToken = typeof req.body?.turnstile_token === 'string' ? req.body.turnstile_token : '';
  const ts = await verifyTurnstile(tsToken, remoteIp);
  if (!ts.ok) {
    log('info', `[API] send-code Turnstile 失败 code=${ts.code} ip=${remoteIp}`);
    return authErr(res, ts.message || '人机验证失败', 400, { turnstile_failed: true });
  }

  const now = Date.now();
  const lastSend = getLastVerificationSend(email);
  if (lastSend && now - lastSend.sent_at_ms < RESEND_COOLDOWN_MS) {
    const retryAfter = Math.ceil((RESEND_COOLDOWN_MS - (now - lastSend.sent_at_ms)) / 1000);
    return authErr(res, '发送太频繁，请稍后再试', 429, { retryAfter });
  }

  const recentCount = countVerificationSendsSince(email, now - RATE_WINDOW_MS);
  if (recentCount >= RATE_MAX_SENDS) {
    return authErr(res, '发送太频繁，请稍后再试', 429);
  }

  const code = generateCode();
  try {
    await sendVerificationEmail(email, code);
    saveVerificationCode({
      email,
      purpose,
      codeHash: hashCode(email, purpose, code),
      expiresAtMs: now + CODE_TTL_MS,
      sentAtMs: now,
    });
    log('info', `[API] 邮箱验证码已发送 purpose=${purpose}`);
    return authOk(res, '验证码已发送');
  } catch (e) {
    log('error', `[API] send-code 失败: ${e.message}`);
    return authErr(res, '验证码发送失败，请稍后再试', 500);
  }
});

// POST /api/auth/verify-code
router.post('/auth/verify-code',
  // v1.11.0 安全(M1)：补限流，与 login/send-code/register/reset 一致，封死验证码爆破 oracle
  rateLimit({ scope: 'verify-code', maxPerWindow: 10, windowMs: 10 * 60 * 1000, message: '验证过于频繁，请稍后再试' }),
  (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const purpose = req.body?.purpose || 'login';
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  if (!EMAIL_RE.test(email)) return authErr(res, '邮箱格式不正确');
  if (!isValidPurpose(purpose)) return authErr(res, 'purpose 无效');
  if (!/^\d{6}$/.test(code)) return authErr(res, '验证码错误或已过期');

  const record = getVerificationCode(email, purpose);
  if (!record || record.expires_at_ms < Date.now()) {
    if (record) deleteVerificationCode(email, purpose);
    return authErr(res, '验证码错误或已过期');
  }

  const receivedHash = hashCode(email, purpose, code);
  const okHash = crypto.timingSafeEqual(Buffer.from(receivedHash), Buffer.from(record.code_hash));
  if (!okHash) { bumpVerificationAttempt(email, purpose); return authErr(res, '验证码错误或已过期'); }

  deleteVerificationCode(email, purpose);
  return authOk(res, '验证成功');
});

// 用户协议层面禁止未满 18 周岁使用；不强制 KYC 收集生日，注册只要求勾选协议。
// AI 虚拟角色（companion）的年龄合规另算：见 MIN_COMPANION_AGE。
const TERMS_VERSION = '2026-05-26';

// POST /api/auth/register
router.post('/auth/register',
  rateLimit({ scope: 'register', maxPerWindow: 10, windowMs: 60 * 60 * 1000, message: '注册请求过于频繁' }),
  async (req, res) => {
  const username = normalizeUsername(req.body?.username);
  const email = normalizeEmail(req.body?.email);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  const agreed = req.body?.terms_accepted === true || req.body?.terms_accepted === 'true';

  if (!USERNAME_RE.test(username)) return authErr(res, '用户名格式不正确');
  if (!EMAIL_RE.test(email)) return authErr(res, '邮箱格式不正确');
  if (password.length < 8) return authErr(res, '密码至少 8 位');
  if (!agreed) return authErr(res, '需要同意《用户协议》和《隐私政策》才能注册');

  if (getUserAccountByUsername(username)) return authErr(res, '用户名已存在', 409);
  if (getUserAccountByEmail(email)) return authErr(res, '邮箱已存在', 409);
  if (!isValidRegisterCode(email, code)) return authErr(res, '邮箱验证码错误或已过期');

  try {
    const passwordHash = await hashPassword(password);
    const user = createUserAccount({
      username, email, passwordHash,
      termsVersion: TERMS_VERSION,
    });
    deleteVerificationCode(email, 'register');
    log('info', `[API] 用户注册成功 user_id=${user.id}`);
    const token = signToken({ id: user.id, username: user.username });
    return res.status(201).json({
      success: true,
      message: '注册成功',
      user: publicAccount(user),
      token,
    });
  } catch (e) {
    if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return authErr(res, '用户名或邮箱已存在', 409);
    }
    log('error', `[API] register 失败: ${e.message}`);
    return authErr(res, '注册失败，请稍后再试', 500);
  }
});

// POST /api/auth/single-user-login (v1.5.1)
// 仅当 SINGLE_USER=true 时可用，无需密码，自动登录 owner 账号。
// 用于自托管单用户场景：本地/内网/已用反代加保护时跳过登录页。
router.post('/auth/single-user-login',
  rateLimit({ scope: 'single-user-login', maxPerWindow: 30, windowMs: 10 * 60 * 1000, message: '请求过于频繁' }),
  (req, res) => {
    const singleUser = String(process.env.SINGLE_USER || '').toLowerCase() === 'true';
    if (!singleUser) {
      return res.status(403).json({ success: false, message: 'SINGLE_USER 模式未开启' });
    }
    try {
      const owner = getOrCreateSingleUserOwner();
      log('info', `[API] single-user 自动登录 user_id=${owner.id} username=${owner.username}`);
      const token = signToken({ id: owner.id, username: owner.username });
      return res.json({ success: true, message: '自动登录成功', user: publicAccount(owner), token });
    } catch (e) {
      log('error', `[API] single-user-login 失败: ${e.message}`);
      return res.status(500).json({ success: false, message: e.message });
    }
  },
);

// POST /api/auth/login
router.post('/auth/login',
  rateLimit({ scope: 'login', maxPerWindow: 20, windowMs: 10 * 60 * 1000, message: '登录尝试过于频繁，请稍后再试' }),
  async (req, res) => {
  const rawAccount = typeof req.body?.account === 'string' ? req.body.account.trim() : '';
  const account = rawAccount.includes('@') ? normalizeEmail(rawAccount) : normalizeUsername(rawAccount);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!account || !password) return authErr(res, '账号或密码错误', 401);

  try {
    const user = getUserAccountWithPassword(account);
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      return authErr(res, '账号或密码错误', 401);
    }
    if (user.is_banned) {
      log('info', `[API] 封禁账号尝试登录 user_id=${user.id}`);
      return authErr(res, `账号已被封禁${user.banned_reason ? '：' + user.banned_reason : ''}`, 403);
    }

    log('info', `[API] 用户登录成功 user_id=${user.id}`);
    const token = signToken({ id: user.id, username: user.username });
    return res.json({ success: true, message: '登录成功', user: publicAccount(user), token });
  } catch (e) {
    log('error', `[API] login 失败: ${e.message}`);
    return authErr(res, '账号或密码错误', 401);
  }
});

// GET /api/auth/me — 返回当前登录状态（不含 password / secret / API key）
router.get('/auth/me', softAuth, (req, res) => {
  if (!req.authUser) return res.json({ ok: true, data: { authenticated: false } });
  return res.json({
    ok: true,
    data: {
      authenticated: true,
      user: {
        id: req.authUser.id,
        display_name: req.authUser.username || String(req.authUser.id),
      },
    },
  });
});

// POST /api/auth/reset-password — 通过邮箱验证码重置密码
router.post('/auth/reset-password',
  rateLimit({ scope: 'reset-password', maxPerWindow: 10, windowMs: 60 * 60 * 1000, message: '操作过于频繁，请稍后再试' }),
  async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  const newPassword = typeof req.body?.new_password === 'string' ? req.body.new_password : '';

  if (!EMAIL_RE.test(email)) return authErr(res, '邮箱格式不正确');
  if (newPassword.length < 8) return authErr(res, '新密码至少 8 位');
  if (!isValidResetCode(email, code)) return authErr(res, '验证码错误或已过期');

  const account = getUserAccountByEmail(email);
  if (!account) {
    // 不暴露"邮箱未注册"避免账号枚举；统一返回验证码错误
    log('warn', `[API] reset-password 收到正确码但账号不存在 email=${email.slice(0,3)}***`);
    return authErr(res, '验证码错误或已过期');
  }

  try {
    const passwordHash = await hashPassword(newPassword);
    const okFlag = updateUserPassword(account.id, passwordHash);
    if (!okFlag) return authErr(res, '密码更新失败', 500);
    deleteVerificationCode(email, 'reset_password');
    log('info', `[API] 用户重置密码成功 user_id=${account.id}`);
    return authOk(res, '密码已重置，请用新密码登录');
  } catch (e) {
    log('error', `[API] reset-password 失败: ${e.message}`);
    return authErr(res, '密码重置失败，请稍后再试', 500);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Plan 识别 + 支付预插件接口
// ─────────────────────────────────────────────────────────────────────────────

// v1.3.4: 开源版无 free/pro 区分。两条记录保留是为兼容前端读取，但 free 已和 pro 等价。
const PLAN_LIMITS = {
  free: {
    plan: 'open',
    daily_inbound_messages: -1,
    daily_summary_retention_days: 60,
    weekly_summary: true,
    monthly_summary: true,
    sticker_send: true,
    image_recognition: true,
    voice_recognition: true,
  },
  pro: {
    plan: 'pro',
    daily_inbound_messages: -1,
    daily_summary_retention_days: 180,
    weekly_summary: true,
    monthly_summary: true,
    sticker_send: true,
    image_recognition: true,
    voice_recognition: true,
  },
};

// GET /api/me/export — 导出当前用户全部数据（JSON 下载）
router.get('/me/export', requireAuth, (req, res) => {
  const accountId = req.authUser.id;
  const db = getDb();
  const account = getUserAccountById(accountId);
  if (!account) return err(res, '用户不存在', 404);

  const bindings = db.prepare('SELECT * FROM wechat_accounts WHERE account_id = ?').all(accountId);
  const wechatUserIds = bindings.map(b => b.wechat_user_id).filter(Boolean);
  const placeholders = wechatUserIds.length ? wechatUserIds.map(() => '?').join(',') : "'__none__'";

  const companions = wechatUserIds.length
    ? db.prepare(`
        SELECT c.* FROM companions c
        JOIN users u ON u.id = c.user_id
        WHERE u.wechat_user_id IN (${placeholders})
      `).all(...wechatUserIds)
    : [];
  const companionIds = companions.map(c => c.id);
  const compPh = companionIds.length ? companionIds.map(() => '?').join(',') : "'__none__'";

  const memories = companionIds.length
    ? db.prepare(`SELECT * FROM companion_memories WHERE companion_id IN (${compPh})`).all(...companionIds)
    : [];
  const messages = wechatUserIds.length
    ? db.prepare(`
        SELECT * FROM wechat_messages
        WHERE from_user IN (${placeholders}) OR to_user IN (${placeholders})
        ORDER BY created_at ASC LIMIT 10000
      `).all(...wechatUserIds, ...wechatUserIds)
    : [];
  const turns = companionIds.length
    ? db.prepare(`SELECT * FROM companion_conversation_turns WHERE companion_id IN (${compPh}) ORDER BY created_at ASC LIMIT 10000`).all(...companionIds)
    : [];

  log('info', `[API] data export account=${accountId}`);
  res.set('Content-Disposition', `attachment; filename="xiyuai-export-${accountId}-${Date.now()}.json"`);
  return res.json({
    exported_at: new Date().toISOString(),
    account: { id: account.id, username: account.username, email: account.email, created_at: account.created_at },
    bindings,
    companions,
    memories,
    conversation_turns: turns,
    messages,
  });
});

// 数据库事务成功后才清资产，避免事务回滚后只剩失效引用。
async function deleteAlbumAssets(refs) {
  if (!refs.length) return;
  const { deleteAsset } = await import('./storage.mjs');
  const unique = [...new Set(refs)];
  for (let i = 0; i < unique.length; i += 8) {
    const results = await Promise.all(unique.slice(i, i + 8).map(ref => deleteAsset(ref).catch(() => false)));
    if (results.includes(false)) log('warn', '[API] 部分相册资产不存在或未能删除');
  }
}

// DELETE /api/me/account — 彻底删除账号 + 所有关联数据
router.delete('/me/account', requireAuth, async (req, res) => {
  const accountId = req.authUser.id;
  const deleted = deleteAccountWithData(accountId);
  await deleteAlbumAssets(deleted.albumAssets);
  for (const cid of deleted.deletedCompanionIds) {
    removeCompanionMemoryArchiveDir(cid);
  }

  // 通知 pool 把对应已孤立的 botId 摘掉
  if (botPoolHandle?.unregisterBotAccount) {
    for (const botId of deleted.botIdsToUnregister) {
      try { botPoolHandle.unregisterBotAccount(botId); } catch {}
    }
  }

  log('info', `[API] account deleted account=${accountId} companions=${deleted.deletedCompanionIds.length} bindings=${deleted.wechatUserIds.length}`);
  return ok(res, { deleted: true, cleaned: deleted.cleaned, unregistered_bots: deleted.botIdsToUnregister.length });
});

// GET /api/me/plan?user_id=...
// v1.3.4: 开源版无套餐分级；统一返回"开源"plan + 全部功能开放。
// 老前端字段保留兼容（plan/is_pro/limits）。
router.get('/me/plan', requireAuth, (req, res) => {
  const accountId = Number(req.authUser?.id);
  if (!accountId) return err(res, '缺少登录态', 401);
  const account = getUserAccountById(accountId);
  if (!account) return err(res, '用户不存在', 404);
  return ok(res, {
    plan: 'open',
    plan_expires_at: null,
    is_pro: true,
    limits: PLAN_LIMITS.pro, // 开源版所有 limits 都按 pro 给（无限）
  });
});

// ─── BILLING (开源版默认禁用) ────────────────────────────────────────────────
// 下面的路由块需要 billing.mjs（实现支付宝/微信支付）。
// 启用方式：实现 src/billing.mjs，恢复上方 import，再删除下面的 /* ... */ 注释块。
/* BILLING_DISABLED_BEGIN
// GET /api/billing/plans — 套餐目录（前端读这里渲染价格）
router.get('/billing/plans', (req, res) => {
  return ok(res, {
    plans: PLAN_CATALOG,
    alipay_configured: isAlipayConfigured(),
  });
});

// POST /api/billing/create-order
//   body: { user_id, period: 'monthly' | 'yearly' }
//   resp: { order_no, amount_cny, pay_url, status }
router.post('/billing/create-order', requireAuth, (req, res) => {
  const accountId = req.authUser.id;
  const period = String(req.body?.period || 'monthly');
  const planSpec = PLAN_CATALOG[period];
  if (!planSpec) return err(res, 'period 无效（monthly / yearly）');

  const account = getUserAccountById(accountId);
  if (!account) return err(res, '用户不存在', 404);

  // 防刷：同一账号 60 秒内最多创建 3 个 pending 订单
  const recent = listBillingOrdersByAccount(accountId, 10)
    .filter(o => o.status === 'pending' && Date.now() - new Date(o.created_at.replace(' ', 'T') + 'Z').getTime() < 60_000);
  if (recent.length >= 3) return err(res, '请稍后再试', 429);

  const orderNo = `xyu${Date.now()}${crypto.randomBytes(3).toString('hex')}`;
  const { pay_url, raw_params } = buildPagePayUrl({
    outTradeNo: orderNo,
    totalAmount: planSpec.amount_cny,
    subject: planSpec.subject,
  });

  createBillingOrder({
    orderNo, accountId,
    plan: planSpec.plan, period: planSpec.period,
    amountCny: planSpec.amount_cny,
    provider: pay_url ? 'alipay' : 'stub',
    payUrl: pay_url,
    rawCreateResp: raw_params ? JSON.stringify({ gateway_params: '<<signed>>' }) : null,
  });

  log('info', `[Billing] order created account=${accountId} period=${period} order=${orderNo} alipay=${!!pay_url}`);
  return ok(res, {
    order_no: orderNo,
    plan: planSpec.plan,
    period: planSpec.period,
    amount_cny: planSpec.amount_cny,
    pay_url: pay_url || null,
    status: 'pending',
    note: pay_url ? null : '支付宝密钥尚未配置，请联系运营手动升级（保留订单号）',
  });
});

// GET /api/billing/orders — 当前用户订单列表
router.get('/billing/orders', requireAuth, (req, res) => {
  const orders = listBillingOrdersByAccount(req.authUser.id, 50)
    .map(o => ({
      order_no: o.order_no, plan: o.plan, period: o.period,
      amount_cny: o.amount_cny, status: o.status,
      pay_url: o.status === 'pending' ? o.pay_url : null,
      paid_at: o.paid_at, created_at: o.created_at,
    }));
  return ok(res, { orders });
});

// GET /api/billing/orders/:orderNo — 查单（也用作支付完成后前端轮询）
router.get('/billing/orders/:orderNo', requireAuth, (req, res) => {
  const order = getBillingOrder(req.params.orderNo);
  if (!order || order.account_id !== req.authUser.id) return err(res, '订单不存在', 404);
  return ok(res, {
    order_no: order.order_no, plan: order.plan, period: order.period,
    amount_cny: order.amount_cny, status: order.status,
    pay_url: order.status === 'pending' ? order.pay_url : null,
    paid_at: order.paid_at, created_at: order.created_at,
  });
});

// POST /api/billing/alipay/notify — 支付宝异步通知（重要：必须验签）
//   支付宝以 application/x-www-form-urlencoded 推送；express 默认能解析
router.post('/billing/alipay/notify', (req, res) => {
  const params = { ...(req.body || {}) };
  log('info', `[Billing] alipay notify order=${params.out_trade_no} status=${params.trade_status}`);

  if (!verifyNotifySignature(params)) {
    log('warn', `[Billing] alipay notify 签名校验失败 order=${params.out_trade_no}`);
    return res.status(200).send('failure');
  }

  const orderNo = params.out_trade_no;
  const order = getBillingOrder(orderNo);
  if (!order) {
    log('warn', `[Billing] alipay notify 未找到订单 order=${orderNo}`);
    return res.status(200).send('success'); // 让支付宝停止重试
  }

  // 金额校验
  const notifyAmount = Number(params.total_amount);
  if (Math.abs(notifyAmount - order.amount_cny) > 0.001) {
    log('error', `[Billing] alipay notify 金额不一致 order=${orderNo} notify=${notifyAmount} expected=${order.amount_cny}`);
    return res.status(200).send('failure');
  }

  const tradeStatus = params.trade_status;
  if (tradeStatus === 'TRADE_SUCCESS' || tradeStatus === 'TRADE_FINISHED') {
    const ok = markOrderPaid(orderNo, {
      providerTradeNo: params.trade_no,
      rawNotify: JSON.stringify(params),
    });
    if (ok) {
      const planSpec = PLAN_CATALOG[order.period];
      grantProToAccount(order.account_id, planSpec.days);
      log('info', `[Billing] order paid + pro granted account=${order.account_id} order=${orderNo} days=${planSpec.days}`);
    }
  } else if (tradeStatus === 'TRADE_CLOSED') {
    updateOrderStatus(orderNo, 'closed', JSON.stringify(params));
  }

  return res.status(200).send('success');
});

// POST /api/billing/alipay/query/:orderNo — 主动查单（前端跳回后轮询时调用）
router.post('/billing/alipay/query/:orderNo', requireAuth, async (req, res) => {
  const order = getBillingOrder(req.params.orderNo);
  if (!order || order.account_id !== req.authUser.id) return err(res, '订单不存在', 404);
  if (order.status !== 'pending') return ok(res, { status: order.status });

  if (!isAlipayConfigured()) return ok(res, { status: order.status, note: 'alipay 未配置' });

  try {
    const r = await queryTrade(order.order_no);
    const status = r?.trade_status;
    if (status === 'TRADE_SUCCESS' || status === 'TRADE_FINISHED') {
      const okFlag = markOrderPaid(order.order_no, {
        providerTradeNo: r.trade_no,
        rawNotify: JSON.stringify(r),
      });
      if (okFlag) {
        const planSpec = PLAN_CATALOG[order.period];
        grantProToAccount(order.account_id, planSpec.days);
      }
      return ok(res, { status: 'paid' });
    }
    return ok(res, { status: 'pending', alipay_status: status });
  } catch (e) {
    log('error', `[Billing] alipay query 异常 order=${order.order_no}: ${e.message}`);
    return err(res, '查询失败', 500);
  }
});
BILLING_DISABLED_END */

// 内测期：返回一个简单的 stub 给前端，告诉它"现在是内测期免费"
router.get('/billing/plans', (req, res) => {
  return ok(res, {
    plans: {},
    alipay_configured: false,
    beta_free: true,
    notice: '内测期所有功能免费',
  });
});

// POST /api/billing/admin/grant-pro  (运营手动开通，需要 admin token)
//   header: x-admin-token
//   body: { user_id, days }
router.post('/billing/admin/grant-pro', (req, res) => {
  const adminToken = req.get('x-admin-token') || '';
  const expected = process.env.ADMIN_TOKEN || '';
  if (!expected || adminToken !== expected) return err(res, '权限拒绝', 403);

  const accountId = intId(req.body?.user_id);
  const days = Math.max(1, Math.min(3650, Number(req.body?.days) || 30));
  if (!accountId) return err(res, '缺少 user_id');
  const account = getUserAccountById(accountId);
  if (!account) return err(res, '用户不存在', 404);

  const binding = getWechatAccountByAccountId(accountId);
  const userId = binding?.user_id || accountId;

  const expiresAt = new Date(Date.now() + days * 86400_000).toISOString().replace('T', ' ').slice(0, 19);
  getDb().prepare(`
    UPDATE users
    SET plan = 'pro', plan_expires_at = ?
    WHERE id = ?
  `).run(expiresAt, userId);

  log('info', `[Billing] admin grant pro user=${userId} days=${days} expires=${expiresAt}`);
  return ok(res, { user_id: userId, plan: 'pro', plan_expires_at: expiresAt });
});

// GET /api/me/companion
// user_id 来源优先级：query.user_id > query.account_id > x-user-id 头 > req.authUser.id（兜底）
// 微信绑定仅作为附加信息；没绑微信但有 companion 也返回 companion（前端 memories/dashboard 能用）。
router.get('/me/companion', requireAuth, (req, res) => {
  const accountId = Number(req.authUser?.id);
  if (!accountId) return authErr(res, '缺少登录态', 401);

  const account = getUserAccountById(accountId);
  if (!account) return authErr(res, '用户不存在', 404);

  const companion = getCompanionByAccountId(accountId);
  if (!companion) return ok(res, null);

  const binding = getWechatAccountByAccountId(accountId);
  const hasActiveBinding = Boolean(binding?.wechat_user_id && binding?.bot_id && binding.is_active !== 0);

  return ok(res, {
    companion_id: companion.id,
    companion: companionSummary(companion),
    binding: hasActiveBinding ? {
      account_id: binding.account_id,
      wechat_user_id: binding.wechat_user_id,
      bot_id: binding.bot_id,
      companion_id: companion.id,
      bound_at: binding.bound_at,
    } : null,
  });
});

// GET /api/me/wechat
router.get('/me/wechat', requireAuth, (req, res) => {
  const accountId = Number(req.authUser?.id);
  if (!accountId) return err(res, '缺少登录态', 401);

  const account = getUserAccountById(accountId);
  if (!account) return err(res, '用户不存在', 404);

  const binding = getWechatAccountByAccountId(accountId);
  if (!binding?.wechat_user_id || binding.is_active === 0) {
    return ok(res, null);
  }

  return ok(res, {
    wechat_user_id: binding.wechat_user_id,
    bot_id: binding.bot_id || null,
    companion_id: binding.companion_id ?? getCompanionByAccountId(accountId)?.id ?? null,
    is_active: true,
  });
});

// POST /api/wechat/bind-session
// 新流程：
//   1. 调 get_bot_qrcode 拿一个全新的 bot QR
//   2. 同时后台启动 get_qrcode_status 长轮询
//   3. confirmed 后：把 (bot_token, bot_id, ilink_user_id) 写入 wechat_accounts 关联到 web 账号，
//      并通知 botPool 注册一个新的 polling loop
//   4. 前端继续 poll /wechat/bind-session/:id，看到 status='success' 就跳 dashboard
router.post('/wechat/bind-session', requireAuth, async (req, res) => {
  noStore(res);
  const accountId = Number(req.authUser?.id);
  const isRebind = req.body?.rebind === true || req.body?.rebind === 'true';
  if (!accountId) return err(res, '缺少登录态', 401);

  const account = getUserAccountById(accountId);
  if (!account) return err(res, '用户不存在', 404);

  try {
    if (isRebind) {
      getDb().prepare(`
        UPDATE wechat_accounts
        SET is_active = 0, updated_at = CURRENT_TIMESTAMP
        WHERE account_id = ? AND is_active = 1
      `).run(accountId);
      log('info', `[API] 重新绑定已停用旧微信 account=${accountId}`);
    }

    const baseUrl = (process.env.ILINK_BASE_URL || DEFAULT_BASE_URL).replace(/\/$/, '');
    const [session, qr] = await Promise.all([
      Promise.resolve(createPendingBindSession({ accountId })),
      getBotQrcode(baseUrl),
    ]);
    if (!qr.qrcode || !qr.qrcodeImgContent) {
      log('error', `[API] 获取 iLink QR 失败 raw=${JSON.stringify(qr.raw).slice(0, 200)}`);
      return err(res, '获取微信二维码失败', 500);
    }

    const qrImage = await toQrImageDataUrl(qr.qrcodeImgContent, null);

    const controller = new AbortController();
    ilinkQrSessions.set(session.id, {
      qrcode: qr.qrcode,
      baseUrl,
      accountId,
      status: 'pending',
      botToken: null,
      botId: null,
      userId: null,
      controller,
      createdAt: Date.now(),
    });
    runQrcodeStatusLoop(session.id).catch(err =>
      log('error', `[API] QR status loop crash session=${session.id}: ${err.message}`)
    );
    log('info', `[API] 微信 pending 绑定已创建 user=${accountId} session=${session.id} qrcode=${qr.qrcode.slice(0, 8)}`);
    return ok(res, {
      session_id: session.id,
      bind_code: session.bind_code || null,
      expires_in: Math.max(0, Math.floor((new Date(session.expires_at).getTime() - Date.now()) / 1000)),
      status: session.status,
      qr_url: qr.qrcodeImgContent,
      qr_base64: qrImage,
    });
  } catch (e) {
    log('error', `[API] pending bind-session 创建失败: ${e.message}`);
    return err(res, '绑定会话创建失败', 500);
  }
});

const QR_STATUS_MAX_ITERATIONS = 30;          // ≈30 × 2s ≈ 1 分钟（实际由 get_qrcode_status 长轮询 hold）
const QR_STATUS_MAX_DURATION_MS = 5 * 60_000;  // 5 分钟超时

async function runQrcodeStatusLoop(sessionId) {
  const sess = ilinkQrSessions.get(sessionId);
  if (!sess) return;
  const startedAt = Date.now();
  let qrcode = sess.qrcode;
  let baseUrl = sess.baseUrl;
  let iteration = 0;

  while (true) {
    if (sess.controller.signal.aborted) {
      log('info', `[API] QR session=${sessionId} aborted`);
      ilinkQrSessions.delete(sessionId);
      return;
    }
    if (Date.now() - startedAt > QR_STATUS_MAX_DURATION_MS) {
      sess.status = 'expired';
      log('info', `[API] QR session=${sessionId} expired (timeout)`);
      return;
    }

    let resp;
    try {
      resp = await getQrcodeStatus(qrcode, baseUrl, { timeoutMs: 30_000 });
    } catch (err) {
      log('warn', `[API] QR session=${sessionId} polling error: ${err.message}`);
      await sleep(2_000);
      continue;
    }

    if (resp.status === 'wait' || resp.status === 'scaned') {
      iteration++;
      if (iteration > QR_STATUS_MAX_ITERATIONS) {
        await sleep(500);
        iteration = 0;
      }
      continue;
    }

    if (resp.status === 'scaned_but_redirect') {
      if (resp.redirectHost) {
        baseUrl = `https://${resp.redirectHost}`;
        sess.baseUrl = baseUrl;
        log('info', `[API] QR session=${sessionId} IDC redirect -> ${baseUrl}`);
      }
      await sleep(500);
      continue;
    }

    if (resp.status === 'expired') {
      sess.status = 'expired';
      log('info', `[API] QR session=${sessionId} 二维码过期`);
      return;
    }

    if (resp.status === 'binded_redirect' || resp.status === 'verify_code_blocked' || resp.status === 'need_verifycode') {
      sess.status = 'failed';
      sess.errorMessage = `QR 状态需要人工处理: ${resp.status}`;
      log('warn', `[API] QR session=${sessionId} 需要人工干预 status=${resp.status}`);
      return;
    }

    if (resp.status === 'confirmed') {
      const { botToken, botId, userId } = resp;
      if (!botToken || !botId) {
        sess.status = 'failed';
        sess.errorMessage = '服务端确认但未返回 token';
        log('error', `[API] QR session=${sessionId} confirmed 但缺少 token raw=${JSON.stringify(resp.raw).slice(0, 200)}`);
        return;
      }
      sess.botToken = botToken;
      sess.botId = botId;
      sess.userId = userId;
      sess.baseUrl = resp.baseUrl || baseUrl;
      sess.status = 'confirmed';
      log('info', `[API] QR session=${sessionId} confirmed bot=${botId.slice(0, 12)} user=${(userId || '').slice(0, 20)}`);
      try {
        await finalizeBindSession(sessionId);
      } catch (err) {
        log('error', `[API] finalize bind session=${sessionId} 失败: ${err.message}`);
        sess.status = 'failed';
        sess.errorMessage = err.message;
      }
      return;
    }

    log('warn', `[API] QR session=${sessionId} 未知 status=${resp.status}`);
    await sleep(2_000);
  }
}

async function finalizeBindSession(sessionId) {
  const sess = ilinkQrSessions.get(sessionId);
  if (!sess) throw new Error('QR session not found');
  if (!sess.botToken || !sess.botId || !sess.userId) throw new Error('缺少 token/botId/userId');

  // 通过 db 层创建/更新绑定
  const result = consumeQrcodeBindSession({
    sessionId,
    accountId: sess.accountId,
    wechatUserId: sess.userId,
    botId: sess.botId,
    botToken: sess.botToken,
  });

  for (const id of result.staleBotIds || []) botPoolHandle?.unregisterBotAccount?.(id);
  botPoolHandle?.registerBotAccount?.({
    token: sess.botToken,
    botId: sess.botId,
    userId: sess.userId,
    baseUrl: sess.baseUrl,
    accountId: sess.accountId,
  });
  log('info', `[API] bind 完成并已加入 pool session=${sessionId} account=${sess.accountId} bot=${sess.botId.slice(0, 12)}`);
  return result;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// GET /api/wechat/bind-session/:session_id
router.get('/wechat/bind-session/:session_id', requireAuth, (req, res) => {
  noStore(res);
  const sessionId = typeof req.params.session_id === 'string' ? req.params.session_id.trim() : '';
  const session = sessionId ? getPendingBindSession(sessionId) : null;
  if (!session) return err(res, '绑定会话不存在或已过期', 404);
  if (Number(session.user_id) !== Number(req.authUser?.id)) {
    return err(res, '无权查看他人的绑定会话', 403);
  }

  // 同步查 QR loop 当前状态作为补充信息
  const qrState = ilinkQrSessions.get(sessionId);

  // 已 success
  if (session.status === 'success') {
    const binding = getWechatAccountByAccountId(session.user_id);
    return ok(res, {
      status: 'success',
      bind_code: session.bind_code || null,
      expires_in: Math.max(0, Math.floor((new Date(session.expires_at).getTime() - Date.now()) / 1000)),
      wechat_user_id: binding?.wechat_user_id || session.wechat_user_id || null,
      bot_id: binding?.bot_id || null,
      companion_id: binding?.companion_id ?? session.companion_id ?? null,
    });
  }

  if (session.status === 'failed') {
    return res.status(409).json({ ok: false, message: session.error_message || qrState?.errorMessage || '绑定失败' });
  }

  // 把 QR loop 的 scaned 等中间状态透传给前端
  const intermediateStatus = qrState?.status === 'expired' ? 'expired'
    : qrState?.status === 'failed' ? 'failed'
    : session.status;

  return ok(res, {
    status: intermediateStatus,
    bind_code: session.bind_code || null,
    expires_in: Math.max(0, Math.floor((new Date(session.expires_at).getTime() - Date.now()) / 1000)),
    wechat_user_id: session.wechat_user_id || null,
    companion_id: session.companion_id ?? null,
  });
});

// POST /api/auth/wechat-bind
router.post('/auth/wechat-bind', requireAuth, (req, res) => {
  const accountId = Number(req.authUser?.id);
  const sessionId = typeof req.body?.session_id === 'string' ? req.body.session_id.trim() : '';
  const receivedToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  const directWechatUserId = typeof req.body?.wechat_user_id === 'string' ? req.body.wechat_user_id.trim() : '';
  const isRebind = req.body?.rebind === true || req.body?.rebind === 'true';
  const personaConfig = req.body?.persona_config && typeof req.body.persona_config === 'object'
    ? normalizeCompanionConfig(req.body.persona_config)
    : null;

  if (!accountId) return authErr(res, '缺少登录态', 401);
  const account = getUserAccountById(accountId);
  if (!account) return authErr(res, '用户不存在', 404);

  const session = sessionId ? wechatLoginSessions.get(sessionId) : null;
  if (sessionId && !session) return authErr(res, '二维码会话不存在或已过期', 404);
  if (session && session.accountId != null && Number(session.accountId) !== accountId) {
    return authErr(res, '无权使用他人绑定会话', 403);
  }
  if (session && session.user_id != null && Number(session.user_id) !== accountId) {
    return authErr(res, '无权使用他人绑定会话', 403);
  }
  if (session && session.status !== 'confirmed') return authErr(res, '微信尚未确认登录', 409, { status: session.status });
  if (session && session.token && receivedToken !== session.token) return authErr(res, '绑定 token 无效', 401);

  const wechatUserId = session?.wechatUserId || directWechatUserId;
  if (!wechatUserId) return authErr(res, '缺少 wechat_user_id');

  const { botId, token: botToken } = ilinkConfig();
  if (!botId || !botToken) return authErr(res, 'iLink 配置不完整', 500);

  const existingOtherBinding = getDb().prepare(`
    SELECT account_id FROM wechat_accounts
    WHERE wechat_user_id = ? AND is_active = 1
      AND account_id IS NOT NULL AND account_id <> ?
    LIMIT 1
  `).get(wechatUserId, accountId);
  if (existingOtherBinding) {
    return authErr(res, '该微信号已绑定其他账号', 403);
  }

  try {
    if (isRebind) {
      const result = rebindWechatAccount({
        accountId,
        wechatUserId,
        botId,
        botToken,
        displayName: session?.displayName || account.username,
        avatarUrl: session?.avatarUrl || null,
        loginSessionId: sessionId || null,
      });
      for (const id of result.staleBotIds || []) botPoolHandle?.unregisterBotAccount?.(id);
      botPoolHandle?.registerBotAccount?.({ token: botToken, botId, userId: result.binding.wechat_user_id, accountId });
      if (sessionId) wechatLoginSessions.delete(sessionId);
      log('info', `[API] 微信重新绑定成功 account=${accountId} companion=${result.companionId ?? 'none'}`);
      return res.json({
        ok: true,
        success: true,
        message: '微信已重新绑定',
        data: {
          wechat_user_id: result.binding.wechat_user_id,
          companion_id: result.companionId ?? null,
        },
        wechat_user_id: result.binding.wechat_user_id,
        companion_id: result.companionId ?? null,
      });
    }

    const binding = bindWechatAccount({
      accountId,
      wechatUserId,
      botId,
      botToken,
      displayName: session?.displayName || account.username,
      avatarUrl: session?.avatarUrl || null,
      loginSessionId: sessionId || null,
    });
    let companion = ensureCompanion(binding.wechat_user_id, binding.bot_id);
    ensureCompanionOwnedByAccount(companion.id, accountId, binding.id);
    companion = getCompanionById(companion.id);
    botPoolHandle?.registerBotAccount?.({ token: botToken, botId, userId: binding.wechat_user_id, accountId });
    if (personaConfig && Object.keys(personaConfig).length > 0) {
      companion = updateCompanion(companion.id, personaConfig);
    }
    // 如果是新建 / 还没有人生背景，异步生成
    if (!hasPersonaFacts(companion.id)) {
      asyncGeneratePersonaFacts(companion);
    }
    const existing = getWechatAccountByAccountId(accountId);
    if (sessionId) wechatLoginSessions.delete(sessionId);
    log('info', `[API] 微信绑定成功 account=${accountId}`);
    return res.json({
      success: true,
      message: '微信绑定成功',
      wechat_user_id: binding.wechat_user_id,
      companion_id: companion.id,
      companion: companionSummary(companion),
      binding: {
        id: existing.id,
        account_id: existing.account_id,
        wechat_user_id: existing.wechat_user_id,
        bot_id: existing.bot_id,
        companion_id: companion.id,
        bound_at: existing.bound_at,
      },
    });
  } catch (e) {
    if (e.code === 'WECHAT_BOUND') {
      return res.status(409).json({ ok: false, success: false, message: '该微信已绑定其他账号' });
    }
    if (e.code === 'WECHAT_HAS_COMPANION') {
      return res.status(409).json({ ok: false, success: false, message: e.message });
    }
    if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return authErr(res, '该微信已绑定其他账号', 409);
    }
    log('error', `[API] wechat-bind 失败: ${e.message}`);
    return authErr(res, '微信绑定失败', 500);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Companion CRUD
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/admin/ilink-status
router.get('/admin/ilink-status', requireAdmin, (_req, res) => {
  const snapshot = getIlinkStatusSnapshot();
  const accounts = {};
  for (const [botId, status] of Object.entries(snapshot.accounts || {})) {
    const safeStatus = {};
    for (const [name, item] of Object.entries(status || {})) {
      safeStatus[name] = {
        at: item?.at || null,
        ok: Boolean(item?.ok),
        httpStatus: item?.httpStatus ?? item?.err?.httpStatus ?? null,
        ret: item?.ret ?? item?.err?.ret ?? null,
        errcode: item?.errcode ?? item?.err?.errcode ?? null,
        errmsg: typeof (item?.errmsg ?? item?.err?.errmsg) === 'string'
          ? String(item.errmsg ?? item.err.errmsg).slice(0, 80)
          : null,
        count: typeof item?.count === 'number' ? item.count : undefined,
        sessionExpired: Boolean(item?.err?.sessionExpired),
      };
    }
    accounts[maskApiKey(botId)] = safeStatus;
  }
  return ok(res, {
    accounts,
    account_count: Object.keys(accounts).length,
    legacyCredentials: Boolean(snapshot.legacyCredentials),
  });
});

// ─── v1.21.4: 标注语料 admin API（/app/annotate.html）─────────────────────
// 纯只读消费 turns + 标注表写入；含用户对话原文，admin-only 硬约束。
router.get('/admin/annotate/turns', requireAdmin, async (req, res) => {
  try {
    const { listAnnotatableTurns } = await import('./db.mjs');
    const companionId = intId(req.query.companion) || null;
    const limit = Math.max(1, Math.min(300, intId(req.query.limit) || 100));
    return ok(res, listAnnotatableTurns({ companionId, limit }));
  } catch (e) {
    log('error', `[API] annotate/turns 失败: ${e.message}`);
    return err(res, '加载失败：' + e.message, 500);
  }
});

router.post('/admin/annotate', requireAdmin, async (req, res) => {
  try {
    const { upsertAnnotation } = await import('./db.mjs');
    const { turn_id, companion_id, label, tags, note } = req.body || {};
    const row = upsertAnnotation({
      turnId: intId(turn_id), companionId: intId(companion_id),
      label: String(label || ''), tags: Array.isArray(tags) ? tags : [], note: note || null,
    });
    return ok(res, row);
  } catch (e) {
    return err(res, '保存失败：' + e.message, 400);
  }
});

router.get('/admin/annotate/stats', requireAdmin, async (_req, res) => {
  try {
    const { annotationStats } = await import('./db.mjs');
    return ok(res, annotationStats());
  } catch (e) { return err(res, e.message, 500); }
});

router.get('/admin/annotate/tags', requireAdmin, async (_req, res) => {
  try {
    const { readFileSync } = await import('node:fs');
    const cfg = JSON.parse(readFileSync(new URL('../config/annotation_tags.json', import.meta.url), 'utf8'));
    return ok(res, { tags: Array.isArray(cfg.tags) ? cfg.tags : [] });
  } catch (e) { return err(res, '词表读取失败：' + e.message, 500); }
});

// GET /api/admin/companions/:id/arc-debug — v1.21 冲突弧情绪因果面板
// 当前状态 / open 事件 / 事件流水 / 信号流水（最近 N 条消息的增量及原因）/ 情绪趋势
router.get('/admin/companions/:id/arc-debug', requireAdmin, (req, res) => {
  const id = intId(req.params.id);
  if (!id) return err(res, 'id 无效');
  const companion = getCompanionById(id);
  if (!companion) return err(res, 'companion 不存在', 404);
  const arc = getArcState(id);
  let trend = [];
  try { trend = getEmotionHistoryTrend(id, 7) || []; } catch {}
  return ok(res, {
    companion: {
      id, name: companion.name,
      attachment_style: companion.attachment_style || 'secure',
      safe_mode: Number(companion.safe_mode) ? 1 : 0,
      relationship_stage: companion.relationship_stage || null,
      last_user_reply_at: companion.last_user_reply_at || null,
    },
    arc_state: arc.arc_state,
    arc_state_changed_at: arc.arc_state_changed_at,
    open_event: getOpenRelationshipEvent(id),
    events: listRelationshipEvents(id, 50),
    signal_log: listArcSignalLog(id, 50),
    emotion_trend: trend.slice(-48),
  });
});

// POST /api/admin/companions/:id/send-photo — 手动触发一次场景照分享（不等 2 天）
router.post('/admin/companions/:id/send-photo', requireAdmin, async (req, res) => {
  const id = intId(req.params.id);
  if (!id) return err(res, 'id 无效');
  const c = getCompanionById(id);
  if (!c) return err(res, 'companion 不存在', 404);
  try {
    const { sendScenePhotoManually } = await import('./proactive.mjs');
    sendScenePhotoManually(c).catch(e =>
      log('error', `[Admin] 手动发场景照失败: ${e.message}`)
    );
    log('info', `[Admin] 手动触发场景照 companion=${id} by=${req.adminUser.username}`);
    return ok(res, { triggered: true, note: '已异步触发，几秒后用户会收到' });
  } catch (e) {
    return err(res, e.message, 500);
  }
});

// POST /api/admin/stickers/reload  — 需要管理员登录
router.post('/admin/stickers/reload', requireAdmin, async (req, res) => {
  const { reloadStickers } = await import('./stickers.mjs');
  const { stickers } = reloadStickers();
  log('info', `[API] stickers reloaded count=${stickers.length} by=${req.adminUser.username}`);
  return ok(res, { count: stickers.length });
});

// ─── 表情包工坊 & 心愿收藏箱（/api/stickers/*）───────────────────────────────
async function resolveCompanionForStickerReq(req) {
  const cid = intId(req.body?.companion_id || req.query?.companion_id);
  if (cid) {
    const c = getCompanionById(cid);
    if (c && isCompanionOwnedByAccount(c.id, req.authUser.id)) return c;
  }
  const db = getDb();
  const botId = process.env.ILINK_BOT_ID || '';
  return findCurrentCompanionForAccount(db, req.authUser.id, botId) || null;
}

router.get('/stickers', requireAuth, async (_req, res) => {
  try {
    const { getStickerStudioState } = await import('./sticker_studio.mjs');
    return ok(res, getStickerStudioState());
  } catch (e) {
    return err(res, e.message, 500);
  }
});

router.get('/stickers/file/:fname', async (req, res) => {
  const { resolveStickerFilePath, getStickerR2Key, safeFilename } = await import('./sticker_studio.mjs');
  const full = resolveStickerFilePath(req.params.fname, { candidate: false });
  res.setHeader('Cache-Control', 'public, max-age=86400');
  if (full) return res.sendFile(path.basename(full), { root: path.dirname(full) });
  const safe = safeFilename(req.params.fname);
  if (!safe) return res.status(404).end();
  try {
    const { isR2Configured, readAssetBuffer } = await import('./storage.mjs');
    if (isR2Configured()) {
      const asset = await readAssetBuffer(`r2://${getStickerR2Key(safe, { candidate: false })}`);
      if (asset?.buffer?.length) {
        res.setHeader('Content-Type', asset.contentType || 'image/png');
        return res.send(asset.buffer);
      }
    }
  } catch { /* fall through */ }
  return res.status(404).end();
});

router.get('/stickers/candidate/:fname', async (req, res) => {
  const { resolveStickerFilePath, getStickerR2Key, safeFilename } = await import('./sticker_studio.mjs');
  const full = resolveStickerFilePath(req.params.fname, { candidate: true });
  res.setHeader('Cache-Control', 'no-cache');
  if (full) return res.sendFile(path.basename(full), { root: path.dirname(full) });
  const safe = safeFilename(req.params.fname);
  if (!safe) return res.status(404).end();
  try {
    const { isR2Configured, readAssetBuffer } = await import('./storage.mjs');
    if (isR2Configured()) {
      const asset = await readAssetBuffer(`r2://${getStickerR2Key(safe, { candidate: true })}`);
      if (asset?.buffer?.length) {
        res.setHeader('Content-Type', asset.contentType || 'image/png');
        return res.send(asset.buffer);
      }
    }
  } catch { /* fall through */ }
  return res.status(404).end();
});

router.post('/stickers/upload', requireAuth, blockIfHosted, async (req, res) => {
  try {
    const { importStickerFromBase64 } = await import('./sticker_studio.mjs');
    const item = await importStickerFromBase64({
      imageBase64: req.body?.image_base64,
      filename: req.body?.filename,
      tags: req.body?.tags,
      emotion: req.body?.emotion,
      description: req.body?.description,
      autoTag: Boolean(req.body?.auto_tag),
    });
    return ok(res, item, 201);
  } catch (e) {
    return err(res, e.message, 400);
  }
});

router.patch('/stickers/:id', requireAuth, blockIfHosted, async (req, res) => {
  try {
    const { updateStickerMeta } = await import('./sticker_studio.mjs');
    const updated = updateStickerMeta(req.params.id, {
      tags: req.body?.tags,
      emotion: req.body?.emotion,
      description: req.body?.description,
      disabled: req.body?.disabled,
    });
    if (!updated) return err(res, '表情包不存在', 404);
    return ok(res, updated);
  } catch (e) {
    return err(res, e.message, 400);
  }
});

router.delete('/stickers/:id', requireAuth, blockIfHosted, async (req, res) => {
  try {
    const { deleteSticker } = await import('./sticker_studio.mjs');
    const removed = deleteSticker(req.params.id);
    if (!removed) return err(res, '表情包不存在', 404);
    return ok(res, { deleted: true });
  } catch (e) {
    return err(res, e.message, 500);
  }
});

router.post('/stickers/recommend-packs', requireAuth, async (req, res) => {
  try {
    const { recommendPacksForCompanion } = await import('./sticker_studio.mjs');
    const companion = await resolveCompanionForStickerReq(req);
    return ok(res, recommendPacksForCompanion(companion));
  } catch (e) {
    return err(res, e.message, 500);
  }
});

router.get('/stickers/curated/:packId/preview', requireAuth, async (req, res) => {
  try {
    const { previewCuratedPack } = await import('./sticker_studio.mjs');
    const limit = Number(req.query?.limit) || 12;
    const offset = Number(req.query?.offset) || 0;
    const data = await previewCuratedPack(req.params.packId, { limit, offset });
    return ok(res, data);
  } catch (e) {
    return err(res, e.message || '加载精选图库预览失败', 400);
  }
});

router.get('/stickers/curated-preview/:packId/:fname', async (req, res) => {
  try {
    const { fetchCuratedPreviewImage } = await import('./sticker_studio.mjs');
    const img = await fetchCuratedPreviewImage(req.params.packId, req.params.fname);
    if (!img) return res.status(404).end();
    res.setHeader('Content-Type', img.contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(img.buffer);
  } catch {
    return res.status(502).end();
  }
});

router.post('/stickers/fetch-packs', requireAuth, blockIfHosted, async (req, res) => {
  try {
    const { fetchCuratedPacks } = await import('./sticker_studio.mjs');
    const packIds = Array.isArray(req.body?.pack_ids) ? req.body.pack_ids : [];
    const perPack = Number(req.body?.per_pack) || 8;
    const result = await fetchCuratedPacks(packIds, { perPack });
    return ok(res, result);
  } catch (e) {
    return err(res, e.message, 400);
  }
});

router.post('/stickers/generate', requireAuth, blockIfHosted, async (req, res) => {
  try {
    const { generateCustomSticker } = await import('./sticker_studio.mjs');
    const companion = await resolveCompanionForStickerReq(req);
    const created = await generateCustomSticker({
      companion,
      emotion: req.body?.emotion || 'happy',
      tags: req.body?.tags || [],
      promptHint: req.body?.prompt_hint || '',
      style: req.body?.style || 'chibi',
    });
    return ok(res, created, 201);
  } catch (e) {
    return err(res, e.message, 400);
  }
});

router.post('/stickers/wishlist', requireAuth, blockIfHosted, async (req, res) => {
  try {
    const { recordStickerWish } = await import('./sticker_studio.mjs');
    const companion = await resolveCompanionForStickerReq(req);
    const tag = String(req.body?.tag || '').trim();
    if (!tag) return err(res, '请输入想要收集的标签或情绪');
    const wish = recordStickerWish({
      tag,
      companionId: companion?.id || null,
      context: req.body?.context || '手动添加心愿',
      autoCollect: Boolean(req.body?.auto_collect),
    });
    return ok(res, wish, 201);
  } catch (e) {
    return err(res, e.message, 400);
  }
});

router.post('/stickers/wishlist/settings', requireAuth, blockIfHosted, async (req, res) => {
  try {
    const { setWishlistAutoApprove } = await import('./sticker_studio.mjs');
    return ok(res, setWishlistAutoApprove(Boolean(req.body?.auto_approve)));
  } catch (e) {
    return err(res, e.message, 400);
  }
});

router.post('/stickers/wishlist/:id/collect', requireAuth, blockIfHosted, async (req, res) => {
  try {
    const { fulfillStickerWish } = await import('./sticker_studio.mjs');
    const companion = await resolveCompanionForStickerReq(req);
    const strategy = ['auto', 'curated', 'ai'].includes(req.body?.strategy) ? req.body.strategy : 'auto';
    const result = await fulfillStickerWish(req.params.id, { strategy, companion });
    return ok(res, result);
  } catch (e) {
    return err(res, e.message, 400);
  }
});

router.post('/stickers/wishlist/:id/approve', requireAuth, blockIfHosted, async (req, res) => {
  try {
    const { approveStickerWish } = await import('./sticker_studio.mjs');
    const sticker = await approveStickerWish(req.params.id, {
      tags: req.body?.tags,
      emotion: req.body?.emotion,
      description: req.body?.description,
    });
    return ok(res, sticker);
  } catch (e) {
    return err(res, e.message, 400);
  }
});

router.delete('/stickers/wishlist/:id', requireAuth, blockIfHosted, async (req, res) => {
  try {
    const { dismissStickerWish } = await import('./sticker_studio.mjs');
    const removed = dismissStickerWish(req.params.id);
    if (!removed) return err(res, '心愿记录不存在', 404);
    return ok(res, { deleted: true });
  } catch (e) {
    return err(res, e.message, 500);
  }
});

// GET /api/companions/user/:uid
router.get('/companions/user/:uid', requireAuth, (req, res) => {
  const { uid } = req.params;
  const botId   = req.query.bot_id || process.env.ILINK_BOT_ID || '';
  if (!botId) return err(res, '缺少 bot_id 参数');
  const c = getCompanion(uid, botId);
  if (!c) return err(res, 'companion 不存在', 404);
  if (!isCompanionOwnedByAccount(c.id, req.authUser.id)) {
    return err(res, '无权访问此 companion', 403);
  }
  return ok(res, c);
});

// GET /api/companions/:id/summary
router.get('/companions/:id/summary', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  return ok(res, companionSummary(c));
});

// GET /api/companions/:id/persona — 看她的人生背景
router.get('/companions/:id/persona', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const facts = getPersonaFacts(id);
  // 按 category 分组
  const grouped = {};
  for (const f of facts) {
    if (!grouped[f.category]) grouped[f.category] = [];
    grouped[f.category].push(f.content);
  }
  return ok(res, { companion_id: id, total: facts.length, facts: grouped });
});

// GET /api/companions/:id/shaping — 你们的默契（共建留痕）
router.get('/companions/:id/shaping', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const rows = listShaping(id);
  const grouped = { nickname: [], style: [], taboo: [], pact: [], fact: [], lexicon: [] };
  for (const r of rows) (grouped[r.kind] ||= []).push({ id: r.id, content: r.content });
  return ok(res, { companion_id: id, total: rows.length, shaping: grouped });
});

// GET /api/companions/:id/avatar/suggest — 从预生成池里匹配 top 4
router.get('/companions/:id/avatar/suggest', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const stats = countAvatarPresets();
  if (stats.enabled === 0) {
    return err(res, '预设池为空，请先跑 scripts/gen_avatar_presets.mjs', 503);
  }
  // 派生 companion 的语义描述（融合人设 + 元认知）
  let hobbies = '';
  try { hobbies = JSON.parse(c.hobbies || '[]').join('、'); } catch {}
  let personality = '';
  try { personality = JSON.parse(c.personality_tags || '[]').join('、'); } catch {}
  // 取部分元认知（习惯 + 价值观 + 对感情看法）作为额外信号
  const facts = getPersonaFacts(id);
  const relevantFacts = facts
    .filter(f => ['values', 'love_view', 'habits', 'linguistic_quirks'].includes(f.category))
    .slice(0, 6)
    .map(f => f.content).join('；');
  const queryText = `${c.age || 20}岁 ${c.role_title || ''} ${personality} ${c.hair_color || ''}${c.hair_style || ''} ${c.clothing_style || ''}风格 爱好${hobbies}。${relevantFacts}`;
  const qEmb = await embedText(queryText).catch(() => null);
  const matches = matchAvatarPresets(c, qEmb, 4);
  log('info', `[Avatar] suggest companion=${id} matches=${matches.length} pool=${stats.enabled}`);
  return ok(res, { matches, pool_size: stats.enabled, query_text: queryText });
});

// POST /api/companions/:id/avatar/select-preset — 选用预设头像
router.post('/companions/:id/avatar/select-preset', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const fileName = typeof req.body?.file_name === 'string' ? req.body.file_name.trim() : '';
  if (!fileName || !/^[a-zA-Z0-9_\-.]+\.webp$/.test(fileName)) return err(res, 'file_name 无效');
  // 验证文件存在
  const AVATAR_DIR = process.env.AVATAR_PRESET_DIR || path.resolve(process.cwd(), 'public/avatars/preset');
  if (!existsSync(path.join(AVATAR_DIR, fileName))) return err(res, '该预设不存在', 404);
  const avatarUrl = `/avatars/preset/${fileName}`;
  patchCompanion(id, { avatar_url: avatarUrl });
  try { deletePhotoFingerprintsByKind(id, 'avatar'); } catch { /* fail-open */ }
  log('info', `[Avatar] companion=${id} 选用预设 ${fileName}`);
  return ok(res, { avatar_url: avatarUrl });
});

// POST /api/companions/:id/avatar/generate — 用 AI 自动生成 4 张候选头像
router.post('/companions/:id/avatar/generate', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const { prompt, urls } = await generateAvatarCandidates(c, 4);
    if (urls.length === 0) return err(res, '生成失败，请稍后重试', 502);
    log('info', `[Avatar] AI 生成候选 companion=${id} count=${urls.length}`);
    return ok(res, { urls, prompt });
  } catch (e) {
    log('error', `[Avatar] AI generate 失败 companion=${id}: ${e.message}`);
    return err(res, e.message || '生成失败', 500);
  }
});

// POST /api/companions/:id/avatar/from-url — 从 URL 下载图片并保存为头像
router.post('/companions/:id/avatar/from-url', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const url = typeof req.body?.url === 'string' ? req.body.url : '';
  if (!/^https?:\/\//.test(url)) return err(res, 'url 无效');
  try {
    const { buffer: buf } = await downloadImageWithGuards(url, {
      timeoutMs: 15_000,
      maxBytes: 5 * 1024 * 1024,
      maxRedirects: 3,
    });

    const AVATAR_DIR = process.env.AVATAR_DIR || path.resolve(process.cwd(), 'public/avatars');
    if (!existsSync(AVATAR_DIR)) mkdirSync(AVATAR_DIR, { recursive: true });
    const ts = Date.now();
    const tmpPath = path.join(AVATAR_DIR, `_tmp_${id}_${ts}`);
    const outName = `${id}_${ts}.webp`;
    const outPath = path.join(AVATAR_DIR, outName);
    writeFileSync(tmpPath, buf);
    // 切顶部去水印（针对 AI 生成图，对真实图也无害——只稍微 zoom 13%）
    await new Promise((resolve, reject) => {
      const proc = spawn('convert', [
        tmpPath, '-auto-orient',
        '-resize', '578x578^',
        '-gravity', 'north',
        '-crop', '512x512+0+0', '+repage',
        '-strip', '-quality', '85', outPath,
      ]);
      proc.on('close', code => code === 0 ? resolve() : reject(new Error('convert code=' + code)));
      proc.on('error', reject);
    });
    try { unlinkSync(tmpPath); } catch {}
    const avatarUrl = `/avatars/${outName}`;
    patchCompanion(id, { avatar_url: avatarUrl });
    try { deletePhotoFingerprintsByKind(id, 'avatar'); } catch { /* fail-open */ }
    log('info', `[Avatar] from-url 完成 companion=${id} → ${avatarUrl}`);
    return ok(res, { avatar_url: avatarUrl });
  } catch (e) {
    log('error', `[Avatar] from-url 失败: ${e.message}`);
    return err(res, e.expose ? e.message : '保存失败', e.statusCode || 500);
  }
});

// POST /api/companions/:id/avatar — 上传头像（base64），自动转 512x512 webp
router.post('/companions/:id/avatar', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const dataUrl = typeof req.body?.image_base64 === 'string' ? req.body.image_base64 : '';
  if (dataUrl.length < 100) return err(res, '缺少图片数据');

  const m = dataUrl.match(/^data:(image\/(?:png|jpe?g|webp|gif));base64,(.+)$/i);
  if (!m) return err(res, '图片格式无效（需 png/jpg/webp/gif）');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 5 * 1024 * 1024) return err(res, '图片过大（>5MB）', 413);
  if (buf.length < 200) return err(res, '图片数据异常');

  // 存到 nginx 静态目录，让 nginx 直接 serve（不经过 node）
  const AVATAR_DIR = process.env.AVATAR_DIR || path.resolve(process.cwd(), 'public/avatars');
  if (!existsSync(AVATAR_DIR)) mkdirSync(AVATAR_DIR, { recursive: true });
  const ts = Date.now();
  const ext = m[1].split('/')[1].replace('jpeg', 'jpg');
  const tmpPath = path.join(AVATAR_DIR, `_tmp_${id}_${ts}.${ext}`);
  const outName = `${id}_${ts}.webp`;
  const outPath = path.join(AVATAR_DIR, outName);
  writeFileSync(tmpPath, buf);

  // 调 imagemagick 转 512x512 webp（裁剪居中）
  try {
    await new Promise((resolve, reject) => {
      const proc = spawn('convert', [
        tmpPath,
        '-auto-orient',
        '-resize', '512x512^',
        '-gravity', 'center',
        '-extent', '512x512',
        '-strip',
        '-quality', '85',
        outPath,
      ]);
      proc.on('close', code => code === 0 ? resolve() : reject(new Error('convert failed code=' + code)));
      proc.on('error', reject);
    });
    try { unlinkSync(tmpPath); } catch {}
  } catch (e) {
    try { unlinkSync(tmpPath); } catch {}
    log('error', `[Avatar] 转换失败 companion=${id}: ${e.message}`);
    return err(res, '图片处理失败', 500);
  }

  const avatarUrl = `/avatars/${outName}`;
  patchCompanion(id, { avatar_url: avatarUrl });
  try { deletePhotoFingerprintsByKind(id, 'avatar'); } catch { /* fail-open */ }
  log('info', `[Avatar] companion=${id} 上传完成 → ${avatarUrl}`);
  return ok(res, { avatar_url: avatarUrl });
});

// POST /api/companions/:id/persona/regenerate — 重新生成人生背景
router.post('/companions/:id/persona/regenerate', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  // 同步生成（让前端能 spinner 一下）
  try {
    const data = await generatePersonaFacts(c);
    if (!data) return err(res, '生成失败，请稍后重试', 500);
    const facts = [];
    // v1.5.2: 类目 12 → 19（加 neighbors/teachers/first_crush/food_taste/music_taste/place_attachment/worldview）
    for (const cat of [
      'childhood', 'school', 'family', 'neighbors', 'teachers',
      'friends', 'first_crush', 'pets', 'important_events',
      'values', 'love_view', 'fears',
      'food_taste', 'music_taste', 'place_attachment',
      'habits', 'secrets', 'linguistic_quirks', 'worldview',
    ]) {
      const list = Array.isArray(data[cat]) ? data[cat] : [];
      for (const item of list) {
        const content = String(item || '').trim();
        if (content) facts.push({ category: cat, content });
      }
    }
    savePersonaFacts(id, facts);
    log('info', `[Persona] 重生成 companion=${id} ${facts.length} 条 by=${req.authUser.id}`);
    return ok(res, { companion_id: id, total: facts.length });
  } catch (e) {
    log('error', `[Persona] 重生成异常: ${e.message}`);
    return err(res, '生成失败', 500);
  }
});

// ─── Setup Wizard API ─────────────────────────────────────────────────────────

// 辅助：掩码 key，只保留首 4 + 末 4 字符
function maskApiKey(s) {
  if (!s || s.length < 8) return '****';
  return s.slice(0, 4) + '···' + s.slice(-4);
}

// GET /api/setup/status — 轻量状态（不含 secret，给 setup.html 首屏用）
router.get('/setup/status', (_req, res) => {
  const chat = getActiveChatProvider();
  const entry = CHAT_REGISTRY[chat.id];
  const keyEnv = entry?.apiKeyEnv;
  const hasEnvKey  = keyEnv ? Boolean(process.env[keyEnv]) : false;
  const hasDbKey   = keyEnv && !hasEnvKey ? Boolean(getAppSetting(keyEnv)) : false;
  const configured = hasEnvKey || hasDbKey;
  // 是否有至少一个账号（判断系统是否已初始化，只返回布尔值，不返回实际数量）
  let initialized = false;
  try { initialized = countAllAccounts() > 0; } catch {}
  // auth 模式：只返回 'local' 或 'email'，不泄露其他配置
  const authMode = (process.env.AUTH_MODE || 'local').toLowerCase() === 'email' ? 'email' : 'local';
  // v1.5.1: SINGLE_USER 单用户模式 — 跳过登录页，自动注册/复用 owner 账号
  const singleUser = String(process.env.SINGLE_USER || '').toLowerCase() === 'true';
  // v1.10.20: HOSTED_MODE = 部署版（SaaS）。前端不渲染"模型设置"和"开源版"等暴露技术栈的 UI。
  const hostedMode = String(process.env.HOSTED_MODE || '').toLowerCase() === 'true';
  return ok(res, {
    setup_required: !configured,
    chat_provider: hostedMode ? null : chat.id,
    chat_label: hostedMode ? null : chat.label,
    configured,
    source: hostedMode ? null : (hasEnvKey ? 'env' : hasDbKey ? 'app_settings' : 'missing'),
    auth_mode: authMode,
    single_user: singleUser,
    hosted_mode: hostedMode,
    initialized,
  });
});

// GET /api/setup/provider-status — 各 provider 配置状态
// 未登录：只返回 configured 布尔值，不返回 masked_key / source（防信息泄露）
// 已登录：额外返回 masked_key 和 source
router.get('/setup/provider-status', softAuth, (req, res) => {
  // v1.10.20: 部署版（HOSTED_MODE=true）完全屏蔽 provider 状态，避免暴露技术栈
  if (String(process.env.HOSTED_MODE || '').toLowerCase() === 'true') {
    return res.status(404).json({ ok: false, message: 'not available' });
  }
  const isAuthed = Boolean(req.authUser);
  const active = getActiveChatProvider();
  const providers = {};
  for (const [id, entry] of Object.entries(CHAT_REGISTRY)) {
    const envVal  = process.env[entry.apiKeyEnv] || '';
    const dbVal   = getAppSetting(entry.apiKeyEnv) || '';
    const rawKey  = dbVal || envVal;
    // 自定义兼容 provider 需要额外的 base_url + model 状态
    let customBaseURL = '';
    let customModel   = '';
    if (entry.custom) {
      if (entry.baseURLEnv) {
        customBaseURL = readProviderSetting(entry.baseURLEnv);
      }
      if (entry.modelEnv) {
        customModel = readProviderSetting(entry.modelEnv);
      }
    }
    const configured = entry.custom
      ? Boolean(rawKey && customBaseURL && customModel)
      : Boolean(rawKey);

    if (configured) {
      const info = { configured: true, label: entry.label };
      // 模型预设列表（公开元信息，前端用来 build 下拉），匿名也返回
      if (Array.isArray(entry.models) && entry.models.length) info.models = entry.models;
      if (entry.defaultModel) info.default_model = entry.defaultModel;
      if (isAuthed) {
        info.source     = dbVal ? 'app_settings' : 'env';
        info.masked_key = maskApiKey(rawKey);
        if (entry.custom) {
          info.base_url = customBaseURL;
          info.model    = customModel;
        }
      }
      providers[id] = info;
    } else {
      const info = { configured: false, label: entry.label };
      if (Array.isArray(entry.models) && entry.models.length) info.models = entry.models;
      if (entry.defaultModel) info.default_model = entry.defaultModel;
      // 自定义 provider 即使未完全配置，也回显已填部分给已登录用户做编辑
      if (isAuthed && entry.custom) {
        if (customBaseURL) info.base_url = customBaseURL;
        if (customModel)   info.model    = customModel;
        if (rawKey)        info.masked_key = maskApiKey(rawKey);
      }
      providers[id] = info;
    }
  }
  // 当前 CHAT_MODEL override（已登录返回）
  let currentChatModel = '';
  try {
    currentChatModel = readProviderSetting('CHAT_MODEL');
  } catch {}
  // 附加：可选能力 vision / asr 的当前状态
  // 匿名只返回 enabled + label；已登录额外返回 model + masked_key
  function buildOptionalSection(REG, providerEnvKey, modelEnvKey, active) {
    const items = {};
    for (const [id, entry] of Object.entries(REG)) {
      const rawKey = entry.apiKeyEnv ? readProviderSetting(entry.apiKeyEnv) : '';
      const capPrefix = providerEnvKey.split('_')[0];
      const custom = id === 'custom';
      const customBase = custom ? readProviderSetting(`${capPrefix}_BASE_URL`) : '';
      const customModel = custom ? readProviderSetting(`${capPrefix}_MODEL`) : '';
      const info = { label: entry.label, configured: custom ? Boolean(rawKey && customBase && customModel) : Boolean(rawKey) };
      if (custom) Object.assign(info, customProviderStatus(capPrefix.toLowerCase(), isAuthed));
      if (entry.stub) info.stub = true;
      if (!custom && isAuthed && rawKey) info.masked_key = maskApiKey(rawKey);
      if (custom && isAuthed) { if (customBase) info.base_url = customBase; if (customModel) info.model = customModel; }
      items[id] = info;
    }
    return {
      active: active.id,
      active_model: active.model,
      active_configured: Boolean(active.configured),
      extras: active.extras || {},
      providers: items,
    };
  }
  const visionActive = getActiveVisionProvider();
  const asrActive    = getActiveAsrProvider();
  const embeddingActive = getActiveEmbeddingProvider();
  const ttsActive    = getTtsStatus();   // { active, configured, voice_id, ... }
  // 联网搜索 search section（独立结构：无 model 概念，custom provider 是 searxng 用 base URL）
  const searchActive = getActiveSearchProvider();
  const searchProviders = {};
  for (const [id, entry] of Object.entries(SEARCH_REGISTRY)) {
    const envKey = entry.apiKeyEnv ? (process.env[entry.apiKeyEnv] || getAppSetting(entry.apiKeyEnv) || '') : '';
    const baseURL = entry.baseURLEnv ? (readProviderSetting(entry.baseURLEnv)) : '';
    const configured = entry.custom ? Boolean(baseURL) : Boolean(envKey);
    const info = { label: entry.label, configured };
    if (entry.custom) info.requires_base_url = true;
    if (entry.note) info.note = entry.note;
    if (isAuthed) {
      if (envKey)  info.masked_key = maskApiKey(envKey);
      if (baseURL) info.base_url   = baseURL;
    }
    searchProviders[id] = info;
  }

  const auxActive = getActiveAuxChatProvider();
  return ok(res, {
    chat_provider: active.id,
    chat_model: active.model || '',
    chat_model_override: isAuthed ? (currentChatModel || null) : null,
    chat_source: isAuthed ? active.source : undefined,
    chat_model_source: isAuthed ? active.model_source : undefined,
    chat_shadowed_env: isAuthed ? active.shadowed_env : undefined,
    chat_aux: isAuthed ? auxActive : undefined,
    reasoning_capture: isAuthed ? isReasoningCaptureEnabled() : undefined,
    providers,
    vision: buildOptionalSection(VISION_REGISTRY, 'VISION_PROVIDER', 'VISION_MODEL', visionActive),
    asr:    buildOptionalSection(ASR_REGISTRY,    'ASR_PROVIDER',    'ASR_MODEL',    asrActive),
    image: { active: getActiveImageProvider().id, active_model: getActiveImageProvider().model,
      active_configured: getActiveImageProvider().configured,
      providers: { custom: customProviderStatus('image', isAuthed) } },
    embedding: { active: embeddingActive.id, active_model: embeddingActive.model,
      active_configured: embeddingActive.configured, dim: embeddingActive.dim,
      config_error: embeddingActive.config_error,
      ...(isAuthed ? { health: embeddingActive.health } : {}),
      providers: { custom: customProviderStatus('embedding', isAuthed) } },
    tts:    {
      active: ttsActive.active || null,
      configured: ttsActive.active === 'custom' ? customProviderStatus('tts').configured : !!ttsActive.configured,
      custom: customProviderStatus('tts', isAuthed),
      label: ttsActive.label || null,
      model: ttsActive.model || null,
      voice_id: ttsActive.voice_id || null,
      extras: ttsActive.extras || {},
      providers: ttsActive.providers || Object.keys(TTS_REGISTRY),
    },
    search: {
      active: searchActive.id,
      active_configured: Boolean(searchActive.configured),
      providers: searchProviders,
    },
  });
});

// POST /api/setup/provider-config — 保存 chat provider + API key（需登录）
router.post('/setup/provider-config',
  blockIfHosted,
  requireAuth,
  async (req, res) => {
    const capability = String(req.body?.capability || 'chat').toLowerCase();
    if (CUSTOM_CAPABILITIES.includes(capability) && String(req.body?.provider || '').trim().toLowerCase() === 'custom' && !req.body?.clear) {
      try { return ok(res, saveCustomProviderConfig(capability, req.body)); }
      catch (error) { return err(res, error.message); }
    }

    // ── 可选能力：vision / asr / tts ──────────────────────────────────────
    // 字段：{ capability: 'vision'|'asr'|'tts', provider, model?, api_key?, clear? }
    // tts 额外字段：voice_id?
    // 保存：<CAP>_PROVIDER（非 secret） + <CAP>_MODEL（非 secret） +
    //       <entry.apiKeyEnv>（secret，对应 provider 共用 key，如 MINIMAX_API_KEY）
    if (capability === 'vision' || capability === 'asr' || capability === 'tts') {
      const REG = capability === 'vision' ? VISION_REGISTRY
               : capability === 'asr'    ? ASR_REGISTRY
               : TTS_REGISTRY;
      const PROVIDER_KEY = capability === 'vision' ? 'VISION_PROVIDER'
                         : capability === 'asr'    ? 'ASR_PROVIDER'
                         : 'TTS_PROVIDER';
      const MODEL_KEY    = capability === 'vision' ? 'VISION_MODEL'
                         : capability === 'asr'    ? 'ASR_MODEL'
                         : 'TTS_MODEL';
      const { provider, api_key, model, voice_id, extras = {}, clear = false } = req.body || {};
      if (clear) {
        // 仅停用：删 PROVIDER_KEY + MODEL_KEY（让 capability inactive）。
        // 保留 api_key / voice_id / region / appid / cluster，避免误删被其它 capability 复用的字段
        // （如 MiniMax key、Azure region），用户重启用时无需重填。
        deleteAppSetting(PROVIDER_KEY);
        deleteAppSetting(MODEL_KEY);
        log('info', `[Setup] provider-config: ${capability} 已停用（key/extras 保留）`);
        return ok(res, { capability, cleared: true });
      }
      if (!provider || typeof provider !== 'string') return err(res, 'provider 不能为空');
      const pName = provider.toLowerCase().trim();
      if (!REG[pName]) return err(res, `未知 ${capability} provider: ${pName}`);
      const pEntry = REG[pName];
      if (pEntry.stub) return err(res, `${pEntry.label} 当前仅为占位实现`);
      const rawModel = typeof model === 'string' ? model : '';
      const rawVoice = typeof voice_id === 'string' ? voice_id : '';
      let trimmedModel = rawModel.trim();
      let trimmedVoice = rawVoice.trim();
      if (capability === 'tts' && pName === 'fish') {
        try {
          trimmedModel = normalizeFishTtsValue(rawModel, 'model');
          trimmedVoice = normalizeFishTtsValue(rawVoice, 'reference_id');
        } catch (error) {
          return err(res, error.message);
        }
      }
      setAppSetting(PROVIDER_KEY, pName, { secret: 0 });
      if (capability === 'tts') setAppSetting(MODEL_KEY, trimmedModel, { secret: 0 });
      else if (trimmedModel) setAppSetting(MODEL_KEY, trimmedModel, { secret: 0 });
      else deleteAppSetting(MODEL_KEY);
      const trimmedKey = typeof api_key === 'string' ? api_key.trim() : '';
      let keySaved = false;
      if (trimmedKey.length >= 8) {
        setAppSetting(pEntry.apiKeyEnv, trimmedKey, { secret: 1 });
        keySaved = true;
        log('info', `[Setup] provider-config: ${capability}/${pName} ${pEntry.apiKeyEnv} 已更新（已隐藏）`);
      }
      // voice_id 只 tts 用；extras 按 entry 声明的 env 字段保存（vision/asr/tts 通用）
      let voiceIdSaved = false;
      const extrasSaved = [];
      if (capability === 'tts') {
        setAppSetting('TTS_VOICE_ID', trimmedVoice, { secret: 0 });
        voiceIdSaved = Boolean(trimmedVoice);
      }
      if (pEntry.regionEnv && typeof extras.region === 'string' && extras.region.trim()) {
        setAppSetting(pEntry.regionEnv, extras.region.trim(), { secret: 0 });
        extrasSaved.push('region');
      }
      if (pEntry.appidEnv && typeof extras.appid === 'string' && extras.appid.trim()) {
        setAppSetting(pEntry.appidEnv, extras.appid.trim(), { secret: 0 });
        extrasSaved.push('appid');
      }
      if (pEntry.clusterEnv && typeof extras.cluster === 'string' && extras.cluster.trim()) {
        setAppSetting(pEntry.clusterEnv, extras.cluster.trim(), { secret: 0 });
        extrasSaved.push('cluster');
      }
      return ok(res, {
        capability,
        provider: pName,
        label: pEntry.label,
        model_saved: Boolean(trimmedModel),
        model_cleared: !trimmedModel,
        key_saved: keySaved,
        voice_id_saved: voiceIdSaved,
        voice_id_cleared: capability === 'tts' && !trimmedVoice,
        extras_saved: extrasSaved,
      });
    }

    // For image/embedding the new controls configure custom endpoints; clear restores env presets.
    if (capability === 'image' || capability === 'embedding') {
      if (!req.body?.clear) return err(res, '请选择 custom 或恢复环境配置');
      const prefix = capability.toUpperCase();
      deleteAppSetting(`${prefix}_PROVIDER`);
      deleteAppSetting(`${prefix}_MODEL`);
      return ok(res, { capability, cleared: true });
    }

    // ── 联网搜索：capability=search ──────────────────────────────────────
    // 字段：{ capability:'search', provider, api_key?, base_url?, clear? }
    if (capability === 'search') {
      const { provider, api_key, base_url, clear = false } = req.body || {};
      if (clear) {
        deleteAppSetting('SEARCH_PROVIDER');
        log('info', '[Setup] provider-config: search 已清除');
        return ok(res, { capability: 'search', cleared: true });
      }
      if (!provider || typeof provider !== 'string') return err(res, 'provider 不能为空');
      const pName = provider.toLowerCase().trim();
      if (!SEARCH_REGISTRY[pName]) return err(res, `未知 search provider: ${pName}`);
      const pEntry = SEARCH_REGISTRY[pName];
      setAppSetting('SEARCH_PROVIDER', pName, { secret: 0 });

      let keySaved = false;
      let baseUrlSaved = false;
      // SearXNG 自托管：只接受 base URL（http(s)://）
      if (pEntry.custom) {
        if (typeof base_url !== 'string' || !base_url.trim()) {
          return err(res, `${pEntry.label} 需要 base_url`);
        }
        const trimmedBase = base_url.trim();
        if (!/^https?:\/\/[^\s]+$/i.test(trimmedBase)) {
          return err(res, 'base_url 必须是合法的 http(s) URL');
        }
        setAppSetting(pEntry.baseURLEnv, trimmedBase, { secret: 0 });
        baseUrlSaved = true;
      } else {
        // 其它 provider：用 API key
        const trimmedKey = typeof api_key === 'string' ? api_key.trim() : '';
        if (trimmedKey.length >= 8) {
          setAppSetting(pEntry.apiKeyEnv, trimmedKey, { secret: 1 });
          keySaved = true;
          log('info', `[Setup] provider-config: search/${pName} ${pEntry.apiKeyEnv} 已更新（已隐藏）`);
        }
      }
      return ok(res, {
        capability: 'search',
        provider: pName,
        label: pEntry.label,
        key_saved: keySaved,
        base_url_saved: baseUrlSaved,
      });
    }

    // ── Chat（默认）──────────────────────────────────────────────────────
    const {
      chat_provider, api_key, clear_key = false, base_url, model,
      aux_provider, aux_model, clear_aux = false, reasoning_capture,
    } = req.body || {};
    if (!chat_provider || typeof chat_provider !== 'string') return err(res, 'chat_provider 不能为空');
    const name = chat_provider.toLowerCase().trim();
    if (!CHAT_REGISTRY[name]) {
      return err(res, `未知 provider: ${name}，可选：${Object.keys(CHAT_REGISTRY).join(', ')}`);
    }
    const entry = CHAT_REGISTRY[name];
    // 保存 CHAT_PROVIDER（非 secret）
    setAppSetting('CHAT_PROVIDER', name, { secret: 0 });
    // 处理 API key
    const trimmedKey = typeof api_key === 'string' ? api_key.trim() : '';
    if (trimmedKey.length >= 8) {
      setAppSetting(entry.apiKeyEnv, trimmedKey, { secret: 1 });
      log('info', `[Setup] provider-config: ${name} API key 已更新（已隐藏）`);
    } else if (clear_key) {
      deleteAppSetting(entry.apiKeyEnv);
      log('info', `[Setup] provider-config: ${name} API key 已清除`);
    }
    // 模型处理：
    //   - openai-compatible: 写到自家的 OPENAI_COMPATIBLE_MODEL（custom path）
    //   - 其它 provider: 写到全局 CHAT_MODEL（chat.mjs activeModel 会读它）
    let baseUrlSaved = false;
    let modelSaved   = false;
    if (entry.custom) {
      if (entry.baseURLEnv && typeof base_url === 'string') {
        const trimmedBase = base_url.trim();
        if (trimmedBase) {
          // 基本校验：必须是 http(s) URL
          if (!/^https?:\/\/[^\s]+$/i.test(trimmedBase)) {
            return err(res, 'base_url 必须是合法的 http(s) URL');
          }
          setAppSetting(entry.baseURLEnv, trimmedBase, { secret: 0 });
          baseUrlSaved = true;
        }
      }
      if (entry.modelEnv && typeof model === 'string') {
        const trimmedModel = model.trim();
        if (trimmedModel) {
          setAppSetting(entry.modelEnv, trimmedModel, { secret: 0 });
          modelSaved = true;
        }
      }
    } else if (typeof model === 'string') {
      // 非 custom provider：model 字段写到全局 CHAT_MODEL，clear 时删除
      const trimmedModel = model.trim();
      if (trimmedModel) {
        setAppSetting('CHAT_MODEL', trimmedModel, { secret: 0 });
        modelSaved = true;
      } else if (model === '' && req.body?.clear_model === true) {
        deleteAppSetting('CHAT_MODEL');
      }
    }
    let auxSaved = false;
    if (clear_aux === true) {
      deleteAppSetting('CHAT_AUX_PROVIDER');
      deleteAppSetting('CHAT_AUX_MODEL');
      auxSaved = true;
    } else {
      if (typeof aux_provider === 'string') {
        const trimmedAuxProv = aux_provider.toLowerCase().trim();
        if (trimmedAuxProv) {
          if (!CHAT_REGISTRY[trimmedAuxProv]) {
            return err(res, `未知 aux_provider: ${trimmedAuxProv}，可选：${Object.keys(CHAT_REGISTRY).join(', ')}`);
          }
          setAppSetting('CHAT_AUX_PROVIDER', trimmedAuxProv, { secret: 0 });
          auxSaved = true;
        } else {
          deleteAppSetting('CHAT_AUX_PROVIDER');
          auxSaved = true;
        }
      }
      if (typeof aux_model === 'string') {
        const trimmedAuxModel = aux_model.trim();
        if (trimmedAuxModel) {
          if (/[\x00-\x1f\x7f]/.test(trimmedAuxModel)) return err(res, 'aux_model 不能包含控制字符');
          setAppSetting('CHAT_AUX_MODEL', trimmedAuxModel, { secret: 0 });
          auxSaved = true;
        } else {
          deleteAppSetting('CHAT_AUX_MODEL');
          auxSaved = true;
        }
      }
    }
    if (typeof reasoning_capture === 'boolean') {
      setAppSetting('CHAT_REASONING_CAPTURE', reasoning_capture ? 'true' : 'false', { secret: 0 });
    }
    return ok(res, {
      chat_provider: name,
      label: entry.label,
      key_saved: trimmedKey.length >= 8,
      base_url_saved: baseUrlSaved,
      model_saved: modelSaved,
      aux_saved: auxSaved,
      reasoning_capture: isReasoningCaptureEnabled(),
    });
  },
);

// POST /api/setup/test-provider — 测试指定 provider 连通性
// 允许匿名访问的唯一场景：AUTH_MODE!=email + user_count=0 + 请求来自 localhost
// 其他情况一律 requireAuth
router.post('/setup/test-provider',
  blockIfHosted,
  rateLimit({ scope: 'test-provider', maxPerWindow: 10, windowMs: 60_000, message: '测试过于频繁，请稍后再试' }),
  softAuth,
  async (req, res) => {
    // 权限检查
    if (!req.authUser) {
      // 仅首次本地初始化阶段（user_count=0 + 本地请求 + local 模式）允许匿名
      if (!canAnonymousSetupTest(req)) {
        return res.status(401).json({ ok: false, success: false, message: '请先登录后再测试 Provider 配置' });
      }
    }
    const { provider, capability = 'chat' } = req.body || {};
    if (!provider || typeof provider !== 'string') return err(res, 'provider 不能为空');
    const name = provider.toLowerCase().trim();
    const cap  = String(capability).toLowerCase();

    if (cap === 'embedding') {
      try { return ok(res, await testEmbeddingProvider(name)); }
      catch (error) { return res.status(200).json({ ok: false, error: error.message }); }
    }
    if (name === 'custom' && CUSTOM_CAPABILITIES.includes(cap)) {
      try { return ok(res, await testCustomProvider(cap)); }
      catch (error) { return res.status(200).json({ ok: false, error: error.message }); }
    }
    const REG = cap === 'vision' ? VISION_REGISTRY
              : cap === 'asr' ? ASR_REGISTRY
              : cap === 'tts' ? TTS_REGISTRY
              : (cap === 'image' || cap === 'embedding') ? { custom: { label: 'Custom OpenAI relay' } }
              : cap === 'search' ? SEARCH_REGISTRY : CHAT_REGISTRY;
    if (!REG[name]) return err(res, `未知 ${cap} provider: ${name}`);

    try {
      let result;
      if (cap === 'tts') {
        const { ttsSynthesize, getTtsStatus } = await import('./providers/tts.mjs');
        if (getTtsStatus().active !== name) throw new Error('请先保存所选语音 provider 再测试');
        const t0 = Date.now();
        await ttsSynthesize('你好', { timeoutMs: 15_000 });
        result = { ok: true, provider: name, latency_ms: Date.now() - t0 };
      } else if (cap === 'vision') {
        const { testVisionProvider } = await import('./providers/vision.mjs');
        result = await testVisionProvider(name);
      } else if (cap === 'asr') {
        const { testAsrProvider } = await import('./providers/asr.mjs');
        result = await testAsrProvider(name);
      } else if (cap === 'search') {
        const { testSearchProvider } = await import('./web_search.mjs');
        result = await testSearchProvider(name);
      } else {
        const { testChatProvider } = await import('./providers/chat.mjs');
        result = await testChatProvider(name);
      }
      return ok(res, result);
    } catch (e) {
      const msg = String(e?.message || 'unknown error').slice(0, 200);
      log('warn', `[Setup] test-provider ${cap}/${name} 失败（已隐藏详情）`);
      return res.status(200).json({ ok: false, error: msg });
    }
  },
);

// POST /api/setup/local-account — 首次本地部署时创建第一个账号
// 仅允许：AUTH_MODE=local 且 user_count=0，默认必须来自 localhost。
// 如需远程初始化，可设置 XIYU_SETUP_TOKEN，并通过 xiyu-setup-token header 或 body.setup_token 传入。
router.post('/setup/local-account',
  blockIfHosted,
  rateLimit({ scope: 'local-account', maxPerWindow: 5, windowMs: 60 * 60 * 1000, message: '操作过于频繁，请稍后再试' }),
  async (req, res) => {
    const authMode = (process.env.AUTH_MODE || 'local').toLowerCase();
    if (authMode === 'email') {
      return res.status(403).json({ ok: false, message: '当前为邮箱登录模式，请前往 /app/auth.html 注册账号' });
    }
    let userCount = 0;
    try { userCount = countAllAccounts(); } catch {}
    if (userCount > 0) {
      return res.status(403).json({ ok: false, message: '系统已完成初始化，请登录现有账号' });
    }
    if (!isLocalhostRequest(req) && !setupTokenMatches(req)) {
      return res.status(403).json({ ok: false, message: '首次初始化仅允许本机访问，或提供有效 setup token' });
    }
    const rawUsername = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
    const password    = typeof req.body?.password === 'string' ? req.body.password        : '';
    const username    = rawUsername.toLowerCase();
    if (!USERNAME_RE.test(rawUsername)) {
      return res.status(400).json({ ok: false, message: '用户名须为 2–20 位，支持中文、字母、数字、下划线' });
    }
    if (password.length < 6) {
      return res.status(400).json({ ok: false, message: '本地登录密码至少 6 位' });
    }
    try {
      if (getUserAccountByUsername(username)) {
        return res.status(409).json({ ok: false, message: '用户名已存在' });
      }
      const passwordHash = await hashPassword(password);
      // 本地模式不需要真实邮箱；占位邮箱满足 NOT NULL UNIQUE 约束
      const user = createUserAccount({
        username,
        email: `${username}@localhost.local`,
        passwordHash,
        termsVersion: null,
      });
      const token = signToken({ id: user.id, username: user.username });
      log('info', `[API] 本地首次账号已创建 user_id=${user.id}`);
      return res.status(201).json({
        ok: true,
        message: '本地账号创建成功',
        token,
        user: { id: user.id, display_name: user.username },
      });
    } catch (e) {
      if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        return res.status(409).json({ ok: false, message: '用户名已存在' });
      }
      log('error', `[API] local-account 失败: ${e.message}`);
      return res.status(500).json({ ok: false, message: '创建失败，请稍后再试' });
    }
  },
);

// POST /api/setup/test-chat — 给 setup.html 用：用最低 token 数发一次 ping，验证
// 当前 CHAT_PROVIDER + 对应的 API key 是否能跑通。
// 匿名访问仅限首次本机初始化阶段，其他情况必须登录。
router.post('/setup/test-chat',
  blockIfHosted,
  rateLimit({ scope: 'test-chat', maxPerWindow: 10, windowMs: 60_000, message: '测试过于频繁，请稍后再试' }),
  softAuth,
  async (req, res) => {
    if (!req.authUser && !canAnonymousSetupTest(req)) {
      return res.status(401).json({ ok: false, success: false, message: '请先登录后再测试 Chat Provider 配置' });
    }
    try {
      const { chatComplete, getActiveChatProvider } = await import('./providers/chat.mjs');
      const t0 = Date.now();
      const r = await chatComplete({
        system: 'You answer with exactly one short word.',
        messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
        temperature: 0,
        max_tokens: 8,
      });
      const ms = Date.now() - t0;
      return ok(res, {
        provider: getActiveChatProvider(),
        ok: true,
        latency_ms: ms,
        sample: String(r?.text || '').slice(0, 40),
      });
    } catch (e) {
      // 不要把异常 stack 直接抛给浏览器，只回 message 的安全前缀
      const msg = String(e?.message || 'unknown error').slice(0, 200);
      log('warn', `[Setup] test-chat failed: ${msg}`);
      return res.status(200).json({ ok: false, error: msg });
    }
  }
);

// POST /api/companions/:id/playground-chat — 浏览器端跟 companion 聊天（不走微信）
// 让未拿到腾讯 iLink/ClawBot 准入的用户也能完整体验 AI 人设、记忆、关系演进
router.post('/companions/:id/playground-chat',
  requireAuth,
  rateLimit({ scope: 'playground-chat', maxPerWindow: 30, windowMs: 60_000, message: '聊太快了，等一会儿再发' }),
  async (req, res) => {
    const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
    const c = requireOwnedCompanion(req, res, id); if (!c) return;
    const text = String(req.body?.text ?? req.body?.message ?? '').trim();
    const rawImage = typeof req.body?.image === 'string' ? req.body.image.trim() : '';
    const imagePurpose = typeof req.body?.image_purpose === 'string' ? req.body.image_purpose.trim() : 'auto';
    if (!text && !rawImage) return err(res, '消息不能为空');
    if (text.length > 2000) return err(res, '消息过长（>2000 字）');
    const inboundImages = [];
    if (rawImage) {
      const m = rawImage.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
      if (!m) return err(res, '图片格式无效（支持 JPG / PNG / WebP）', 400);
      const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
      if (buf.length > 8 * 1024 * 1024) return err(res, '图片大小需在 8MB 以内', 400);
      const mime = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
      if (buf.length >= 64) inboundImages.push({ buffer: buf, mime });
    }
    try {
      const { playgroundChat } = await import('./playground.mjs');
      const result = await playgroundChat(c, text, { inboundImages, imagePurpose });
      return ok(res, result);
    } catch (e) {
      log('error', `[API] playground-chat companion=${id}: ${e.message}`);
      return err(res, e.message || 'AI 生成失败', 500);
    }
  }
);

// GET /api/companions/:id/today — 她今天的日程 + 当前情绪段 + 此刻状态
router.get('/companions/:id/today', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const todayKey = shanghaiDateKey();
  const sched = getDailySchedule(id, todayKey);
  // v1.9.9 Bug 1：今天日程缺失时**异步**触发生成（不 await，避免阻塞响应）。
  // ensureScheduleForCompanion 内部 30 分钟 idempotent cooldown，不会重复发起。
  // 用户下次刷新 dashboard 时通常已生成完毕。
  if (!sched) {
    ensureScheduleForCompanion(id, todayKey).catch(err =>
      log('warn', `[API] today auto-ensure failed companion=${id}: ${err.message}`)
    );
  }
  // 计算上海当前分钟
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).filter(x => x.type !== 'literal').map(x => [x.type, x.value]));
  const nowMin = Number(p.hour) * 60 + Number(p.minute);

  let currentActivity = null, nextActivity = null, previousActivity = null;
  if (sched?.items?.length) {
    for (const it of sched.items) {
      const m = (it.time || '').match(/^(\d{1,2}):(\d{2})/);
      const itMin = m ? Number(m[1]) * 60 + Number(m[2]) : -1;
      if (itMin <= nowMin) {
        previousActivity = currentActivity;
        currentActivity = it;
      } else if (!nextActivity) {
        nextActivity = it;
      }
    }
  }

  let segmentMood = null;
  if (sched?.mood_segments) {
    if (nowMin < 12 * 60) segmentMood = sched.mood_segments.morning;
    else if (nowMin < 18 * 60) segmentMood = sched.mood_segments.afternoon;
    else segmentMood = sched.mood_segments.evening;
  }

  return ok(res, {
    date: todayKey,
    now: `${String(Math.floor(nowMin/60)).padStart(2,'0')}:${String(nowMin%60).padStart(2,'0')}`,
    has_schedule: !!sched,
    current_activity: currentActivity,
    previous_activity: previousActivity,
    next_activity: nextActivity,
    segment_mood: segmentMood,
    mood_arc: sched?.mood_arc || null,
    items: sched?.items || [],
  });
});

// GET /api/companions/:id/timeline — 我们的故事
router.get('/companions/:id/timeline', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
  const data = getCompanionTimeline(id, limit);
  if (!data) return err(res, 'companion 不存在', 404);
  return ok(res, data);
});

// GET /api/companions/:id/prompt
router.get('/companions/:id/prompt', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const userProfile = getUserProfileForRecall(c.user_id, id);
  const memories    = recallMemories(id, c.user_id, '', 10);
  const recentTurns = getConversationContext(id, 10);
  const prompt = buildSystemPrompt(c, { memories, userProfile, recentTurns });
  return ok(res, { companion_id: id, name: c.name, prompt });
});

// POST /api/companions/:id/locale — 设置该 companion 的语言（'zh' | 'en'），AI 回复语言随之切换（v1.13 双语）
router.post('/companions/:id/locale', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const locale = req.body?.locale === 'en' ? 'en' : 'zh';
  patchCompanion(id, { locale });
  return ok(res, { companion_id: id, locale });
});

// GET /api/companions/:id/context
router.get('/companions/:id/context', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const lim = Math.min(Math.max(Number(req.query.limit) || 10, 1), 50);
  const turns = getConversationContext(id, lim);
  return ok(res, { companion_id: id, total: turns.length, turns });
});

// DELETE /api/companions/:id/context
router.delete('/companions/:id/context', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const deleted = clearConversationContext(id);
  log('info', `[API] 清空最近上下文 companion=${id} deleted=${deleted}`);
  return ok(res, { companion_id: id, cleared: true, deleted });
});

// GET /api/companions/:id
router.get('/companions/:id', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  return ok(res, c);
});

// 找到拥有该 wechat_user_id 的 web account_id（用于 plan / 配额查询）
function _resolveAccountIdByWechat(wechatUserId) {
  if (!wechatUserId) return null;
  const row = getDb().prepare(`
    SELECT account_id FROM wechat_accounts
    WHERE wechat_user_id = ? AND is_active = 1
    ORDER BY updated_at DESC LIMIT 1
  `).get(wechatUserId);
  return row?.account_id || null;
}

const MIN_COMPANION_AGE = 16;
const ADULT_COMPANION_AGE = 18;

/**
 * AI 虚拟角色（companion）年龄合规守门：
 *   - age < MIN_COMPANION_AGE → 抛错（调用方应返回 400）
 *   - MIN_COMPANION_AGE <= age < ADULT_COMPANION_AGE → 强制 nsfw_level = 0
 *   - age >= ADULT_COMPANION_AGE → 按用户设置
 *   - age 未提供（PATCH 场景）→ 不做改动
 */
function applyCompanionAgeGuard(data, existingCompanion = null) {
  const out = { ...data };
  let age = null;
  if (out.age !== undefined && out.age !== null && out.age !== '') {
    age = Number(out.age);
    if (!Number.isFinite(age)) {
      const err = new Error('age 必须是数字');
      err.code = 'INVALID_AGE';
      throw err;
    }
    if (age < MIN_COMPANION_AGE) {
      const err = new Error(`AI 角色年龄不得低于 ${MIN_COMPANION_AGE} 岁`);
      err.code = 'AGE_TOO_LOW';
      throw err;
    }
    out.age = age;
  } else if (existingCompanion?.age != null) {
    age = Number(existingCompanion.age);
  }
  if (age != null && age < ADULT_COMPANION_AGE) {
    if ((out.nsfw_level ?? 0) > 0) {
      log('warn', `[API] companion age guard: forcing nsfw_level=0 (age=${age}, was nsfw=${out.nsfw_level})`);
    }
    out.nsfw_level = 0;
  }
  return out;
}

// POST /api/companions
// 支持两种创建方式：
//   1. 带 wechat_user_id：微信绑定路径（兼容既有客户端）
//   2. 不带 wechat_user_id：纯 Web 创建路径（绑定微信改为可选，直接进网页聊天）
router.post('/companions', requireAuth, (req, res) => {
  const { wechat_user_id, bot_id, ...data } = req.body || {};

  let guarded;
  try {
    guarded = applyCompanionAgeGuard(data);
  } catch (e) {
    return err(res, e.message, e.code === 'AGE_TOO_LOW' ? 400 : 400);
  }

  // 分支 A：纯 Web 创建（不传 wechat_user_id 时走当前登录账号）
  if (!wechat_user_id) {
    const accountId = req.authUser?.id;
    if (!accountId) return err(res, '缺少登录账号', 401);
    const activeBinding = getWechatAccountByAccountId(accountId);
    const hasWechat = Boolean(activeBinding?.wechat_user_id && activeBinding?.bot_id && activeBinding.is_active !== 0);
    if ((guarded.nsfw_level ?? 0) >= 1) log('warn', `[API] nsfw_level=${guarded.nsfw_level} account=${accountId}`);
    try {
      let c;
      if (hasWechat) {
        c = createCompanion(activeBinding.wechat_user_id, bot_id || activeBinding.bot_id, normalizeCompanionConfig(guarded));
        getDb().prepare(`
          UPDATE wechat_accounts
          SET companion_id = ?, updated_at = CURRENT_TIMESTAMP
          WHERE wechat_user_id = ? AND bot_id = ? AND is_active = 1
        `).run(c.id, activeBinding.wechat_user_id, bot_id || activeBinding.bot_id);
      } else {
        c = createCompanionForAccount(accountId, normalizeCompanionConfig(guarded), {
          botId: bot_id || `web_${accountId}`,
        });
      }
      log('info', `[API] 创建 web companion id=${c.id} account=${accountId}`);
      asyncGeneratePersonaFacts(c);
      import('./backfill_history.mjs').then(m => m.maybeAutoBackfill(c, { reason: 'create' })).catch(() => {});
      return ok(res, c, 201);
    } catch (e) {
      if (e.code === 'EXISTS') return err(res, e.message, 409, { existing_id: e.id });
      log('error', `[API] createCompanionForAccount: ${e.message}`);
      return err(res, '服务器内部错误', 500);
    }
  }

  // 分支 B：显式 wechat_user_id 路径（必须校验当前登录账号确实持有该微信绑定）
  const accountId = Number(req.authUser?.id);
  if (!accountId) return err(res, '缺少登录账号', 401);
  const requestedBotId = typeof bot_id === 'string' ? bot_id.trim() : '';
  const ownedBinding = requestedBotId
    ? getDb().prepare(`
        SELECT * FROM wechat_accounts
        WHERE wechat_user_id = ? AND bot_id = ? AND account_id = ? AND is_active = 1
        ORDER BY updated_at DESC LIMIT 1
      `).get(wechat_user_id, requestedBotId, accountId)
    : getDb().prepare(`
        SELECT * FROM wechat_accounts
        WHERE wechat_user_id = ? AND account_id = ? AND is_active = 1
        ORDER BY updated_at DESC LIMIT 1
      `).get(wechat_user_id, accountId);
  if (!ownedBinding) {
    return err(res, '当前账号未绑定该微信号，无权创建伴侣', 403);
  }
  const botId = requestedBotId || ownedBinding.bot_id || '';
  if (!botId) return err(res, '缺少 bot_id');

  if ((guarded.nsfw_level ?? 0) >= 1) log('warn', `[API] nsfw_level=${guarded.nsfw_level} account=${accountId}`);
  try {
    const c = createCompanion(wechat_user_id, botId, normalizeCompanionConfig(guarded));
    ensureCompanionOwnedByAccount(c.id, accountId, ownedBinding.id);
    const updatedCompanion = getCompanionById(c.id) || c;
    getDb().prepare(`
      UPDATE wechat_accounts
      SET companion_id = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND account_id = ? AND is_active = 1
    `).run(updatedCompanion.id, ownedBinding.id, accountId);
    log('info', `[API] 创建 companion id=${updatedCompanion.id} account=${accountId}`);
    // 异步生成"元认知 / 人生背景"——不阻塞返回
    asyncGeneratePersonaFacts(updatedCompanion);
    return ok(res, updatedCompanion, 201);
  } catch (e) {
    if (e.code === 'EXISTS') return err(res, e.message, 409, { existing_id: e.id });
    log('error', `[API] createCompanion: ${e.message}`);
    return err(res, '服务器内部错误', 500);
  }
});

// PUT /api/companions/:id
router.put('/companions/:id', requireAuth, (req, res) => {
  const id   = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const existing = requireOwnedCompanion(req, res, id); if (!existing) return;
  let guarded;
  try {
    guarded = applyCompanionAgeGuard(req.body || {}, existing);
  } catch (e) {
    return err(res, e.message, 400);
  }
  const data = normalizeCompanionConfig(guarded);
  if (Object.keys(data).length === 0) return err(res, '请求体为空');
  try {
    const c = updateCompanion(id, data);
    log('info', `[API] 更新 companion id=${id}`);
    return ok(res, c);
  } catch (e) {
    if (e.code === 'NOT_FOUND') return err(res, e.message, 404);
    log('error', `[API] updateCompanion: ${e.message}`);
    return err(res, '服务器内部错误', 500);
  }
});

// DELETE /api/companions/:id
router.delete('/companions/:id', requireAuth, async (req, res) => {
  const id = intId(req.params.id);
  if (!id) return res.status(400).json({ ok: false, message: 'id 无效' });
  const accountId = req.authUser.id;

  // v1.9.6 纵深防御：路由层再做一次所有权检查（deleteCompanionForAccount 内部
  // 也查，但删除这种破坏性操作值得双保险，与其它 /companions/:id/* 路由一致）
  const c = requireOwnedCompanion(req, res, id); if (!c) return;

  try {
    const result = deleteCompanionForAccount(accountId, id);
    await deleteAlbumAssets(result.albumAssets);
    removeCompanionMemoryArchiveDir(id);
    log('info', `[API] 删除 companion id=${id} account=${accountId}`);
    return res.json({ ok: true, message: '人设已删除', cleaned: result.cleaned });
  } catch (e) {
    if (e.code === 'NOT_FOUND') return res.status(404).json({ ok: false, message: '人设不存在' });
    if (e.code === 'FORBIDDEN') return res.status(403).json({ ok: false, message: '无权删除该人设' });
    log('error', `[API] deleteCompanion: ${e.message}`);
    return res.status(500).json({ ok: false, message: '服务器内部错误' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// v1.8.0 #3: companion preferences CRUD（结构化偏好账本）
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/preferences[?type=like|dislike|taboo|neutral]
router.get('/companions/:id/preferences', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  if (!requireOwnedCompanion(req, res, id)) return;
  const type = req.query.type ? String(req.query.type) : null;
  const list = listPreferences(id, { type });
  return ok(res, { items: list });
});

// POST /api/companions/:id/preferences  body: { type, target, intensity?, reason?, source? }
router.post('/companions/:id/preferences', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  if (!requireOwnedCompanion(req, res, id)) return;
  const { type, target, intensity = 3, reason = null, source = 'user' } = req.body || {};
  try {
    upsertPreference({ companionId: id, type, target, intensity: Number(intensity), reason, source: String(source).slice(0,20) });
    return ok(res, { ok: true });
  } catch (e) {
    return err(res, e.message, 400);
  }
});

// DELETE /api/companions/:id/preferences  body: { type, target }
router.delete('/companions/:id/preferences', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  if (!requireOwnedCompanion(req, res, id)) return;
  const { type, target } = req.body || {};
  if (!type || !target) return err(res, 'type & target 必填', 400);
  const changes = deletePreference(id, type, target);
  return ok(res, { deleted: changes });
});

// ─────────────────────────────────────────────────────────────────────────────
// 状态面板
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/status
router.get('/companions/:id/status', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const db = getDb();
  const ctx = getBotContextForCompanion(id);
  const botId = ctx?.botId || c.bot_id;
  // getCompanionById 只读取 companions，微信 ID 在绑定记录或 users 中。
  c.wechat_user_id = ctx?.wechatUserId || c.wechat_user_id ||
    db.prepare('SELECT wechat_user_id FROM users WHERE id = ?').get(c.user_id)?.wechat_user_id;
  const win = (botId && c.wechat_user_id)
    ? getContextTokenWindowStatus(botId, c.wechat_user_id)
    : { open: false, expiresAt: null };
  const memCount = db.prepare("SELECT COUNT(*) as n FROM companion_memories WHERE companion_id = ? AND COALESCE(memory_status, 'active') = 'active'").get(id)?.n ?? 0;
  return ok(res, {
    name:               c.name,
    current_mood:       c.current_mood,
    mood_updated_at:    c.mood_updated_at,
    affection_level:    c.affection_level,
    relationship_stage: c.relationship_stage,
    current_scene:      c.current_scene,
    chat_mode_active:   c.chat_mode_active,
    memory_enabled:     c.memory_enabled,
    memory_count:       memCount,
    wechat_window_open: win.open,
    wechat_window_expires_at: win.expiresAt,
    proactive_unanswered: Number(c.proactive_unanswered || 0),
    intimacy_level:     c.intimacy_level,
    updated_at:         c.updated_at,
  });
});

// PUT /api/companions/:id/mood
const COMPANION_TO_EMOTION_MOOD = Object.freeze({
  开心: 'happy',
  平静: 'neutral',
  委屈: 'sad',
  想念: 'missing',
  兴奋: 'excited',
});
router.put('/companions/:id/mood', requireAuth, (req, res) => {
  const id  = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c   = requireOwnedCompanion(req, res, id); if (!c) return;
  const { mood } = req.body || {};
  const allowed = ['开心','平静','委屈','想念','兴奋'];
  if (!mood || !allowed.includes(mood)) return err(res, `mood 必须是：${allowed.join('/')}`);
  patchCompanion(id, { current_mood: mood, mood_updated_at: new Date().toISOString() });
  upsertEmotionState(id, { mood: COMPANION_TO_EMOTION_MOOD[mood] || 'neutral' });
  log('info', `[API] 手动设置心情 id=${id} mood=${mood}`);
  return ok(res, { companion_id: id, current_mood: mood });
});

// PUT /api/companions/:id/scene
router.put('/companions/:id/scene', requireAuth, (req, res) => {
  const id    = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c     = requireOwnedCompanion(req, res, id); if (!c) return;
  const { scene } = req.body || {};
  if (!scene) return err(res, '缺少 scene 字段');
  const history = [...(c.scene_history || []), { scene: c.current_scene, time: new Date().toISOString() }].slice(-10);
  patchCompanion(id, { current_scene: scene, scene_history: JSON.stringify(history) });
  log('info', `[API] 切换场景 id=${id} → ${scene}`);
  return ok(res, { companion_id: id, current_scene: scene, scene_history: history });
});

// ─── v1.10.0 作息与睡眠 ──────────────────────────────────────────────────────
// GET /api/companions/:id/sleep — 当前作息 + 状态
router.get('/companions/:id/sleep', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const { getSleepStatus } = await import('./sleep.mjs');
    return ok(res, getSleepStatus(id));
  } catch (e) {
    log('error', `[Sleep] get failed id=${id}: ${e.message}`);
    return err(res, e.message || '读取失败', 500);
  }
});

// PUT /api/companions/:id/sleep — 用户手动设置作息
//   body: { enabled?: boolean, bed_time?: "HH:MM", wake_time?: "HH:MM", jitter_min?: 0-90 }
router.put('/companions/:id/sleep', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const { setUserSchedule, getSleepStatus } = await import('./sleep.mjs');
    setUserSchedule(id, req.body || {});
    log('info', `[Sleep] user set companion=${id} body=${JSON.stringify(req.body)}`);
    return ok(res, getSleepStatus(id));
  } catch (e) {
    log('error', `[Sleep] put failed id=${id}: ${e.message}`);
    return err(res, e.message || '保存失败', 400);
  }
});

// POST /api/companions/:id/sleep/wake — 打电话叫醒
router.post('/companions/:id/sleep/wake', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const { wakeUpByCall } = await import('./sleep.mjs');
    const r = wakeUpByCall(id);
    if (!r.ok) return err(res, r.message || '当前不能叫醒', 400);
    // 情绪影响：annoyance/anger 上升，patience 下降
    try {
      const baseAnnoy = 8;
      const extra = Math.min(20, (r.woken_today - 1) * 4);  // 同天多次叫醒线性升级
      const { getEmotionState } = await import('./db.mjs');
      const es = getEmotionState(id) || {};
      upsertEmotionState(id, {
        annoyance: Math.min(100, (es.annoyance || 0) + baseAnnoy + extra),
        patience:  Math.max(0,   (es.patience  ?? 60) - 3 - extra),
        mood: 'tired',
      });
    } catch (e) {
      log('warn', `[Sleep] wake emotion update failed: ${e.message}`);
    }
    // 让 AI 立刻发一条"被吵醒"回执（异步，不阻塞响应）
    (async () => {
      try {
        const { generateReply } = await import('./ai.mjs');
        const { getCompanionById, getBotContextForCompanion, saveConversationTurn } = await import('./db.mjs');
        const { sendTextMessage } = await import('./ilink.mjs');
        const comp = getCompanionById(id);
        if (!comp || !comp.wechat_user_id) return;
        const ctx = getBotContextForCompanion(id);
        if (!ctx?.token) return;
        const sys = `你叫${comp.name || '溪语'}。当前场景：他刚刚打电话把你从熟睡中吵醒。
你必须以被吵醒的真实反应回复：含糊、不耐烦、抱怨、想再睡，但不骂人。
${r.prompt_hint}`;
        let reply = await generateReply(sys, [], '（铃声响起，你被吵醒）', {
          temperature: 0.85,
          max_tokens: 80,
        });
        if (isChatFallback(reply)) throw new Error('wake chat unavailable');
        reply = (reply || '').replace(/^["「『]+|["」』]+$/g, '').trim();
        if (!reply) reply = '……几点啊';
        for (const seg of reply.split('||').map(s => s.trim()).filter(Boolean).slice(0, 3)) {
          await sendTextMessage(ctx, comp.wechat_user_id, seg, null);
          await new Promise(r => setTimeout(r, 700 + Math.floor(Math.random() * 800)));
        }
        saveConversationTurn(id, 'assistant', reply, '被叫醒');
      } catch (e) {
        log('warn', `[Sleep] wake auto-reply failed companion=${id}: ${e.message}`);
      }
    })();
    return ok(res, { woken_today: r.woken_today, hint: r.prompt_hint });
  } catch (e) {
    log('error', `[Sleep] wake failed id=${id}: ${e.message}`);
    return err(res, e.message || '叫醒失败', 500);
  }
});

// POST /api/companions/:id/sleep/reset-learn — 重置学习期（清空样本，回 observing）
router.post('/companions/:id/sleep/reset-learn', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const { resetLearn, getSleepStatus } = await import('./sleep.mjs');
    resetLearn(id);
    log('info', `[Sleep] reset learn companion=${id}`);
    return ok(res, getSleepStatus(id));
  } catch (e) {
    log('error', `[Sleep] reset-learn failed id=${id}: ${e.message}`);
    return err(res, e.message || '重置失败', 500);
  }
});

// v1.10.43: 一次生成 4 张候选自拍 — 让用户挑最满意的一张锁为 reference，
// 避免第一张丑图永久指挥后续生图。
// v1.10.45: 限流 5 次/小时（每次 4 个并发 openrouter image gen，必须防刷）
router.post('/companions/:id/visual-identity/generate-candidates',
  rateLimit({ scope: 'identity-candidates', maxPerWindow: 5, windowMs: 60 * 60 * 1000, message: '形象重生请求过于频繁，请 1 小时后再试' }),
  requireAuth,
  async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const { generateIdentityCandidates } = await import('./visual_identity_candidates.mjs');
    const companion = getCompanionById(id);
    if (!companion) return err(res, 'companion 不存在', 404);
    const t0 = Date.now();
    const { candidates, errors } = await generateIdentityCandidates(companion);
    log('info', `[API] identity candidates companion=${id} ok=${candidates.length} errs=${errors.length} ${Date.now() - t0}ms`);
    if (candidates.length === 0) return err(res, `候选图全部生成失败: ${errors[0]?.error || 'unknown'}`, 500);
    return ok(res, { candidates, errors });
  } catch (e) {
    log('error', `[API] identity candidates failed id=${id}: ${e.message}`);
    return err(res, e.message || '生成失败', 500);
  }
});

// v1.10.46: 候选图磁盘 → URL serve（替代发 4 张 base64 给前端，12MB JSON 撑爆 Safari）
router.get('/companions/:id/visual-identity/candidate-image/:fname', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const { candidatePath } = await import('./visual_identity.mjs');
    const full = candidatePath(id, req.params.fname);
    if (!full) return err(res, '候选图不存在或已过期', 404);
    res.set('Cache-Control', 'private, max-age=300');
    return res.sendFile(path.basename(full), { root: path.dirname(full) });
  } catch (e) {
    return err(res, e.message || 'serve 失败', 500);
  }
});

async function mirrorCompanionReferenceToR2(companionId, refPath) {
  if (!companionId || !refPath || !existsSync(refPath)) return null;
  try {
    const { mirrorBufferToR2Quietly, deleteAsset, mimeFromFilename } = await import('./storage.mjs');
    const buf = readFileSync(refPath);
    if (!buf.length) return null;
    const ext = path.extname(refPath) || '.png';
    const prevRef = getAppSetting(`visual_ref_r2_ref:${companionId}`) || null;
    const key = `companions/${Number(companionId)}/identity/ref_${Date.now()}${ext}`;
    const mirrored = await mirrorBufferToR2Quietly(key, buf, mimeFromFilename(refPath));
    if (!mirrored) return null;
    if (mirrored.publicUrl) setAppSetting(`visual_ref_public_url:${companionId}`, mirrored.publicUrl, { secret: 0 });
    if (mirrored.storageRef) setAppSetting(`visual_ref_r2_ref:${companionId}`, mirrored.storageRef, { secret: 0 });
    if (prevRef && prevRef !== mirrored.storageRef) deleteAsset(prevRef).catch(() => {});
    return mirrored.publicUrl || null;
  } catch {
    return null;
  }
}

// v1.10.43: 用户选定一张 → 重置旧 identity + 把这张写为 ref_001.png
// v1.10.45: 限流 20 次/小时（lock 本身便宜但仍防刷）
// v1.10.46: 接受 fname（v1.10.43 旧路径用 data URL 太大；改用磁盘 fname）
router.post('/companions/:id/visual-identity/lock',
  rateLimit({ scope: 'identity-lock', maxPerWindow: 20, windowMs: 60 * 60 * 1000, message: '锁定请求过于频繁，请稍后再试' }),
  requireAuth,
  async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const fname = String(req.body?.fname || req.body?.candidate || '').trim();
  if (!fname) return err(res, 'fname 缺失');
  try {
    const { saveReferenceImage, resetVisualIdentity, candidatePath } = await import('./visual_identity.mjs');
    const srcPath = candidatePath(id, fname);
    if (!srcPath) return err(res, '候选图不存在或已过期', 404);
    resetVisualIdentity(id);
    const saved = saveReferenceImage(id, srcPath, c);
    if (!saved) return err(res, '保存 reference 失败', 500);
    const referencePublicUrl = await mirrorCompanionReferenceToR2(id, saved);
    log('info', `[API] identity locked companion=${id} fname=${fname} r2=${Boolean(referencePublicUrl)}`);
    return ok(res, { locked: true, reference_public_url: referencePublicUrl });
  } catch (e) {
    log('error', `[API] identity lock failed id=${id}: ${e.message}`);
    return err(res, e.message || '锁定失败', 500);
  }
});

// GET /api/companions/:id/visual-identity/status
router.get('/companions/:id/visual-identity/status', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const { getVisualIdentity } = await import('./visual_identity.mjs');
  const identity = getVisualIdentity(id);
  const refs = Array.isArray(identity?.referenceImages) ? identity.referenceImages : [];
  const referencePublicUrl = getAppSetting(`visual_ref_public_url:${id}`) || null;
  return ok(res, { locked: refs.length > 0, reference_count: refs.length, reference_public_url: referencePublicUrl });
});

// POST /api/companions/:id/visual-identity/upload-reference
// 上传自定义人物定妆参考图（base64 / data URL），直接锁定为 referenceImages 供后续换装与发图锁脸
router.post('/companions/:id/visual-identity/upload-reference',
  express.json({ limit: '10mb' }),
  rateLimit({ scope: 'identity-lock', maxPerWindow: 20, windowMs: 60 * 60 * 1000, message: '上传过于频繁，请稍后再试' }),
  requireAuth,
  async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const rawImage = String(req.body?.image || req.body?.data_url || '').trim();
  const replace = req.body?.replace !== false;
  if (!rawImage) return err(res, '缺少 image（data URL 或 base64）');
  try {
    const { saveCandidateImage, saveReferenceImage, resetVisualIdentity } = await import('./visual_identity.mjs');
    const savedCand = saveCandidateImage(id, rawImage, 'upload');
    if (!savedCand?.absPath) return err(res, '图片数据无效', 400);
    if (replace) resetVisualIdentity(id);
    const refPath = saveReferenceImage(id, savedCand.absPath, c);
    if (!refPath) return err(res, '保存人物参考图失败', 500);
    const referencePublicUrl = await mirrorCompanionReferenceToR2(id, refPath);
    log('info', `[API] custom visual reference uploaded companion=${id} replace=${replace} r2=${Boolean(referencePublicUrl)}`);
    return res.status(201).json({
      ok: true,
      success: true,
      locked: true,
      replace,
      reference_public_url: referencePublicUrl,
      data: { locked: true, replace, reference_public_url: referencePublicUrl },
    });
  } catch (e) {
    log('error', `[API] custom visual reference upload failed id=${id}: ${e.message}`);
    return err(res, e.message || '上传失败', 500);
  }
});

// GET /api/companions/:id/visual-identity/reference-image — 返回已锁定的伴侣定妆参考图（供大舞台展示）
router.get('/companions/:id/visual-identity/reference-image', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const { selectReferenceImage } = await import('./visual_identity.mjs');
  const refPath = selectReferenceImage(id);
  res.setHeader('Cache-Control', 'no-cache');
  if (refPath) return res.sendFile(path.basename(refPath), { root: path.dirname(refPath) });
  const r2Ref = getAppSetting(`visual_ref_r2_ref:${id}`) || null;
  if (r2Ref) {
    try {
      const { readAssetBuffer } = await import('./storage.mjs');
      const asset = await readAssetBuffer(r2Ref);
      if (asset?.buffer?.length) {
        res.setHeader('Content-Type', asset.contentType || 'image/png');
        return res.send(asset.buffer);
      }
    } catch { /* fall through */ }
  }
  return err(res, '尚未上传人物参考图', 404);
});

// GET/POST/DELETE /api/companions/:id/user-visual-reference — 本人形象照（双人约会合影锁脸）
router.get('/companions/:id/user-visual-reference', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const { getUserPortraitReference, getUserPortraitPublicUrl } = await import('./date_mode.mjs');
  const ref = getUserPortraitReference(id);
  const publicUrl = getUserPortraitPublicUrl(id);
  const locked = Boolean(ref || publicUrl);
  return ok(res, {
    locked,
    image_url: locked ? `/api/companions/${id}/user-visual-reference/image?t=${Date.now()}` : null,
    public_url: locked ? publicUrl : null,
  });
});

router.post('/companions/:id/user-visual-reference', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const rawImage = typeof req.body?.image === 'string' ? req.body.image.trim() : '';
  const match = rawImage.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return err(res, '请上传有效的本人照片（JPG / PNG / WebP）', 400);
  const buf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (!buf.length || buf.length > 8 * 1024 * 1024) return err(res, '照片大小需在 8MB 以内', 400);
  const { saveUserPortraitReference, mirrorUserPortraitToR2 } = await import('./date_mode.mjs');
  const saved = saveUserPortraitReference(id, buf, match[1].toLowerCase());
  if (!saved) return err(res, '保存本人形象照失败', 500);
  const r2 = await mirrorUserPortraitToR2(id, buf, match[1].toLowerCase()).catch(() => null);
  log('info', `[API] user portrait reference uploaded companion=${id} r2=${Boolean(r2?.storageRef)}`);
  return ok(res, {
    locked: true,
    image_url: `/api/companions/${id}/user-visual-reference/image?t=${Date.now()}`,
    public_url: r2?.publicUrl || null,
  }, 201);
});

router.delete('/companions/:id/user-visual-reference', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const { clearUserPortraitReference } = await import('./date_mode.mjs');
  clearUserPortraitReference(id);
  return ok(res, { locked: false });
});

router.get('/companions/:id/user-visual-reference/image', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const { getUserPortraitReference, getUserPortraitR2Ref } = await import('./date_mode.mjs');
  const ref = getUserPortraitReference(id);
  res.setHeader('Cache-Control', 'no-cache');
  if (ref?.fullPath) return res.sendFile(path.basename(ref.fullPath), { root: path.dirname(ref.fullPath) });
  const r2Ref = getUserPortraitR2Ref(id);
  if (r2Ref) {
    try {
      const { readAssetBuffer } = await import('./storage.mjs');
      const asset = await readAssetBuffer(r2Ref);
      if (asset?.buffer?.length) {
        res.setHeader('Content-Type', asset.contentType || 'image/jpeg');
        return res.send(asset.buffer);
      }
    } catch { /* fall through */ }
  }
  return err(res, '尚未上传本人形象照', 404);
});

// POST /api/companions/:id/reset-to-crush  (v1.4.2)
// 把 companion 一键拉回「她暗恋你」的默认起步状态。
// 影响：affection=35 / stage='暧昧' / current_mood='开心' / mood='happy' / dependency=40 / arc_state='normal'。
// 不动：记忆 / 对话历史 / 日记 / 想念记录 —— 历史情感保留。
router.post('/companions/:id/reset-to-crush', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    resetArcForCompanion(id);
    patchCompanion(id, { affection_level: 35, relationship_stage: '暧昧', current_mood: '开心' });
    // 顺手把情绪状态也拨回"暗恋"基线并清零烦恼与冲突弧
    upsertEmotionState(id, { mood: 'happy', dependency: 40, affection: 35, trust: 50, annoyance: 0, mood_intensity: 0 });
    log('info', `[API] reset-to-crush id=${id}`);
    return ok(res, {
      companion_id: id,
      affection_level: 35,
      relationship_stage: '暧昧',
      current_mood: '开心',
      mood: 'happy',
      arc_state: 'normal',
    });
  } catch (e) {
    log('error', `[API] reset-to-crush 失败 id=${id}: ${e.message}`);
    return err(res, e.message || '重置失败', 500);
  }
});

// POST /api/companions/:id/age-attestation  (v1.20 安全收尾 Issue #3)
// 解除未成年人安全模式的**唯一**通道：要求显式提交出生年份声明。
// safe_mode 故意不在 ALLOWED_FIELDS（通用 PATCH 改不了），粘性由此保证。
// 用户说"骗你的其实我成年了"不会自动解除——必须来这里正式声明一次。
router.post('/companions/:id/age-attestation', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const birthYear = parseInt(req.body?.birth_year, 10);
  const confirmed = req.body?.confirm_adult === true;
  const nowYear = shanghaiParts().year;
  if (!Number.isFinite(birthYear) || birthYear < nowYear - 120 || birthYear > nowYear) {
    return err(res, '请填写真实出生年份');
  }
  if (!confirmed) return err(res, '需勾选成年声明');
  if (nowYear - birthYear < 18) {
    // 声明了一个未成年年份 → 保持/进入安全模式
    try {
      patchCompanion(id, { safe_mode: 1 });
      log('warn', `[MinorGuard] 年龄声明确认未成年 → 安全模式保持 companion=${id}`);
    } catch (e) { log('warn', `[MinorGuard] attestation save failed: ${e.message}`); }
    return ok(res, { safe_mode: 1, released: false });
  }
  try {
    deactivateSafeMode(id);
    return ok(res, { safe_mode: 0, released: true });
  } catch (e) {
    log('error', `[API] age-attestation 失败 id=${id}: ${e.message}`);
    return err(res, e.message || '解除失败', 500);
  }
});

// PUT /api/companions/:id/affection
router.put('/companions/:id/affection', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const { delta, set } = req.body || {};
  let newVal;
  if (set !== undefined) {
    newVal = Math.min(Math.max(Number(set), 0), 100);
  } else if (delta !== undefined) {
    newVal = Math.min(Math.max((c.affection_level ?? 0) + Number(delta), 0), 100);
  } else {
    return err(res, '需要 delta（增减量）或 set（绝对值）');
  }
  const stage = computeRelationshipStage(newVal);
  patchCompanion(id, { affection_level: newVal, relationship_stage: stage });
  upsertEmotionState(id, { affection: Math.round(newVal) });
  log('info', `[API] 调整好感度 id=${id} → ${newVal} stage=${stage}`);
  return ok(res, { companion_id: id, affection_level: newVal, relationship_stage: stage });
});

// PUT /api/companions/:id/chat-mode
router.put('/companions/:id/chat-mode', requireAuth, (req, res) => {
  const id   = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c    = requireOwnedCompanion(req, res, id); if (!c) return;
  const { mode } = req.body || {};
  const allowed = ['日常聊天','角色扮演','睡前故事','早安问候','情感倾诉'];
  if (!mode || !allowed.includes(mode)) return err(res, `mode 必须是：${allowed.join('/')}`);
  patchCompanion(id, { chat_mode_active: mode });
  log('info', `[API] 切换对话模式 id=${id} → ${mode}`);
  return ok(res, { companion_id: id, chat_mode_active: mode });
});

// ─────────────────────────────────────────────────────────────────────────────
// 礼物系统
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/gifts/catalog
router.get('/gifts/catalog', (_req, res) => {
  return ok(res, { gifts: GIFT_CATALOG });
});

// GET /api/companions/:id/gifts
router.get('/companions/:id/gifts', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const lim = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const gifts = getCompanionGifts(id, lim);
  return ok(res, { companion_id: id, total: gifts.length, gifts });
});

// POST /api/companions/:id/gifts
router.post('/companions/:id/gifts', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const giftId = typeof req.body?.gift_id === 'string' ? req.body.gift_id.trim() : '';
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  const gift = getGiftById(giftId);
  if (!gift) return err(res, 'gift_id 不存在', 404);

  const newAffection = Math.min(Math.max((c.affection_level ?? 0) + gift.affection_delta, 0), 100);
  const stage = computeRelationshipStage(newAffection);
  const mood = gift.affection_delta >= 10 ? '兴奋' : '开心';

  saveCompanionGift({ companionId: id, gift, message });
  patchCompanion(id, {
    affection_level: newAffection,
    relationship_stage: stage,
    current_mood: mood,
    mood_updated_at: new Date().toISOString(),
  });
  upsertEmotionState(id, {
    affection: Math.round(newAffection),
    mood: COMPANION_TO_EMOTION_MOOD[mood] || 'happy',
  });

  const reactionText = giftReactionText(c, gift, message);
  log('info', `[API] 送礼 companion=${id} gift=${gift.id} affection=${newAffection}`);
  return res.status(201).json({
    success: true,
    message: '礼物已送出',
    affection: newAffection,
    reaction_text: reactionText,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 数字衣橱系统（衣服 / 外套 / 裙子 / 鞋袜 / 包包 / 配饰）
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/image-profiles — 列出多生图引擎配置档（脱敏）
router.get('/image-profiles', requireAuth, async (_req, res) => {
  const { IMAGE_PROFILE_PROVIDERS, listImageProfiles } = await import('./providers/image.mjs');
  return ok(res, {
    providers: IMAGE_PROFILE_PROVIDERS,
    profiles: listImageProfiles({ includeBuiltinDefault: true }),
  });
});

// POST /api/image-profiles — 新增或更新生图引擎配置档（API Key 加密/独立 secret 存储）
router.post('/image-profiles', requireAuth, async (req, res) => {
  try {
    const { saveImageProfile, listImageProfiles } = await import('./providers/image.mjs');
    const saved = saveImageProfile(req.body || {});
    log('info', `[API] image profile saved id=${saved.id} provider=${saved.provider} model=${saved.model}`);
    return ok(res, {
      profile: saved,
      profiles: listImageProfiles({ includeBuiltinDefault: true }),
    }, req.body?.id ? 200 : 201);
  } catch (e) {
    return err(res, e.message || '保存生图引擎配置失败', 400);
  }
});

// DELETE /api/image-profiles/:profileId — 删除自定义生图引擎配置档
router.delete('/image-profiles/:profileId', requireAuth, async (req, res) => {
  const profileId = String(req.params.profileId || '').trim();
  const { deleteImageProfile, listImageProfiles } = await import('./providers/image.mjs');
  const removed = deleteImageProfile(profileId);
  if (!removed) return err(res, '生图引擎配置不存在或不可删除', 404);
  log('info', `[API] image profile deleted id=${profileId}`);
  return ok(res, { deleted: true, profile_id: profileId, profiles: listImageProfiles({ includeBuiltinDefault: true }) });
});

// POST /api/image-profiles/:profileId/test — 探测指定生图引擎连通性
router.post('/image-profiles/:profileId/test', requireAuth, async (req, res) => {
  const profileId = String(req.params.profileId || '').trim();
  const started = Date.now();
  try {
    const { imageGenerate } = await import('./providers/image.mjs');
    await imageGenerate('A simple minimalist geometric circle on white studio background', {
      size: '1024x1024',
      imageProfileId: profileId,
      skipBeautify: true,
    });
    return ok(res, { ok: true, profile_id: profileId, latency_ms: Date.now() - started });
  } catch (e) {
    return err(res, e.message || '生图引擎测试失败', 400);
  }
});

// GET /api/companions/:id/wardrobe
router.get('/companions/:id/wardrobe', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const status = typeof req.query.status === 'string' && req.query.status.trim() ? req.query.status.trim() : null;
  const slot = typeof req.query.slot === 'string' && req.query.slot.trim() ? req.query.slot.trim() : null;
  const seasonGroup = typeof req.query.season_group === 'string' && WARDROBE_SEASONS.includes(req.query.season_group.trim())
    ? req.query.season_group.trim()
    : null;
  const occasion = typeof req.query.occasion === 'string' && WARDROBE_OCCASIONS.includes(req.query.occasion.trim())
    ? req.query.occasion.trim()
    : null;
  const lim = Math.min(Math.max(Number(req.query.limit) || 80, 1), 2000);
  const items = listWardrobeItems(id, { status, slot, seasonGroup, occasion, limit: lim });
  const outfitSets = listWardrobeOutfitSets(id, { seasonGroup, occasion });
  const activeOutfit = {};
  const activeOutfitSlots = {};
  const allItemsForCombo = (status || slot || seasonGroup || occasion)
    ? listWardrobeItems(id, { status: 'wearing', limit: 30 })
    : items;
  const wearingItems = allItemsForCombo.filter(it => it.status === 'wearing');
  for (const it of wearingItems) {
    activeOutfit[it.slot] = it;
    if (!activeOutfitSlots[it.slot]) activeOutfitSlots[it.slot] = [];
    activeOutfitSlots[it.slot].push(it);
  }
  let heroComboRender = {
    combo_key: '',
    matched: false,
    wearing_count: wearingItems.length,
    image_url: null,
    public_url: null,
    updated_at: null,
  };
  if (wearingItems.length) {
    try {
      const { buildWardrobeComboKey, getWardrobeComboRender } = await import('./wardrobe.mjs');
      const comboKey = buildWardrobeComboKey(wearingItems);
      const cachedRender = getWardrobeComboRender(id, wearingItems);
      const matchingSet = !cachedRender
        ? outfitSets.find(s => buildWardrobeComboKey(s.item_ids) === comboKey && (s.cover_public_url || s.cover_image_path))
        : null;
      if (cachedRender) {
        heroComboRender = {
          combo_key: comboKey,
          matched: true,
          wearing_count: wearingItems.length,
          image_url: `/api/companions/${id}/wardrobe/outfit-image/${encodeURIComponent(cachedRender.file_name)}`,
          public_url: cachedRender.public_url || null,
          updated_at: cachedRender.updated_at || null,
        };
      } else if (matchingSet) {
        heroComboRender = {
          combo_key: comboKey,
          matched: true,
          wearing_count: wearingItems.length,
          image_url: matchingSet.cover_image_path
            ? `/api/companions/${id}/wardrobe/outfit-image/${encodeURIComponent(path.basename(matchingSet.cover_image_path))}`
            : null,
          public_url: matchingSet.cover_public_url || null,
          updated_at: matchingSet.updated_at || null,
        };
      } else if (wearingItems.length === 1 && (wearingItems[0].tryon_image_path || wearingItems[0].tryon_public_url)) {
        heroComboRender = {
          combo_key: comboKey,
          matched: true,
          wearing_count: 1,
          image_url: wearingItems[0].tryon_image_path
            ? `/api/companions/${id}/wardrobe/${wearingItems[0].id}/image?kind=tryon`
            : null,
          public_url: wearingItems[0].tryon_public_url || null,
          updated_at: wearingItems[0].updated_at || null,
        };
      } else {
        heroComboRender.combo_key = comboKey;
      }
    } catch { /* non-blocking */ }
  }
  let stylistNote = null;
  try {
    const { getWardrobeStylistNote } = await import('./wardrobe_stylist.mjs');
    stylistNote = getWardrobeStylistNote(id);
  } catch { /* non-blocking */ }
  const liveWeather = getCachedLiveWeather();
  const currentWeather = liveWeather ? {
    city: liveWeather.city,
    conditionZh: liveWeather.conditionZh,
    tempC: liveWeather.tempC,
    apparentTempC: liveWeather.apparentTempC,
    thermalTier: liveWeather.thermalTier,
    thermalLabel: liveWeather.thermalLabel,
    preferredSeasons: liveWeather.preferredSeasons,
  } : null;
  let imageProfiles = [];
  try {
    const { listImageProfiles } = await import('./providers/image.mjs');
    imageProfiles = listImageProfiles({ includeBuiltinDefault: true });
  } catch { /* non-blocking */ }
  const referencePublicUrl = getAppSetting(`visual_ref_public_url:${id}`) || null;
  return ok(res, {
    companion_id: id,
    total: items.length,
    active_outfit: activeOutfit,
    active_outfit_slots: activeOutfitSlots,
    items,
    outfit_sets: outfitSets,
    image_profiles: imageProfiles,
    hero_combo_render: heroComboRender,
    current_weather: currentWeather,
    stylist_note: stylistNote,
    reference_public_url: referencePublicUrl,
  });
});

// Web 保持同步返回，封面仍只由试穿引擎维护，不绑定微信收件人。
async function runWebTryon(companion, items, options, kind = 'wardrobe_tryon') {
  const { runAlbumPhotoJob, normalizeOutfitSnapshot } = await import('./photo_album.mjs');
  const { generateOutfitTryonImage } = await import('./wardrobe.mjs');
  const { itemIds, comboKey } = normalizeOutfitSnapshot(items);
  const { result } = await runAlbumPhotoJob({
    companionId: companion.id, sourceChannel: 'web', autoSend: false, kind,
    itemIds, comboKey, poseId: options.poseId, expressionId: options.expressionId,
    generate: ({ shouldUpdateCover, onTwoPass }) => generateOutfitTryonImage(companion, items, {
      ...options, primaryItemId: items[0].id, shouldUpdateCover, onTwoPass,
    }),
  });
  return result;
}

// POST /api/companions/:id/wardrobe/stylist-pick — 由苏晴作为衣橱主理人自己决定穿搭与姿势，并可选自动拍 OOTD
router.post('/companions/:id/wardrobe/stylist-pick', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const occasion = typeof req.body?.occasion === 'string' ? req.body.occasion.trim().slice(0, 80) : '';
    const autoTryon = req.body?.auto_tryon !== false;
    const allowPresets = req.body?.allow_presets !== false;
    const { decideSuQingOutfitAndPose } = await import('./wardrobe_stylist.mjs');
    const picked = await decideSuQingOutfitAndPose(c, { occasion, allowPresets });
    if (!picked.items?.length) {
      return err(res, '衣橱和灵感库里还没有可选的衣服呢', 400);
    }

    let tryonOut = null;
    let tryonError = null;
    if (autoTryon) {
      try {
        tryonOut = await runWebTryon(c, picked.items, {
          poseId: picked.pose?.id || null,
          expressionId: picked.expression?.id || null,
          preferFullBody: true,
        }, 'today_ootd');
      } catch (e) {
        tryonError = e.message;
        log('warn', `[API] stylist-pick tryon failed companion=${id}: ${e.message}`);
      }
    }

    return ok(res, {
      items: picked.items,
      outfit_set: picked.outfitSet || null,
      target_occasion: picked.targetOccasion || 'daily',
      pose: picked.pose ? { id: picked.pose.id, label: picked.pose.label, tag: picked.pose.tag } : null,
      expression: picked.expression ? {
        id: picked.expression.id,
        label: picked.expression.label,
        emotion: picked.expression.emotion,
        intensity: picked.expression.intensity,
      } : null,
      ref_count: tryonOut?.refCount || null,
      stylist_note: picked.stylistNote,
      tryon_image_url: tryonOut?.fileName
        ? `/api/companions/${id}/wardrobe/outfit-image/${encodeURIComponent(tryonOut.fileName)}?t=${Date.now()}`
        : null,
      tryon_error: tryonError,
    });
  } catch (e) {
    log('error', `[API] stylist-pick failed companion=${id}: ${e.message}`);
    return err(res, e.message || '自主搭配失败', 500);
  }
});

// GET /api/companions/:id/wardrobe/sets — 列出自由组合套装
router.get('/companions/:id/wardrobe/sets', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const seasonGroup = typeof req.query.season_group === 'string' && WARDROBE_SEASONS.includes(req.query.season_group.trim())
    ? req.query.season_group.trim()
    : null;
  const occasion = typeof req.query.occasion === 'string' && WARDROBE_OCCASIONS.includes(req.query.occasion.trim())
    ? req.query.occasion.trim()
    : null;
  const sets = listWardrobeOutfitSets(id, { seasonGroup, occasion });
  return ok(res, { companion_id: id, sets });
});

// POST /api/companions/:id/wardrobe/sets — 赛博朋克式「保存为套装」
router.post('/companions/:id/wardrobe/sets', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const body = req.body || {};
  let itemIds = Array.isArray(body.item_ids)
    ? body.item_ids.map(Number).filter(n => Number.isInteger(n) && n > 0)
    : [];
  if (!itemIds.length && body.from_wearing !== false) {
    itemIds = listWardrobeItems(id, { status: 'wearing', limit: 30 }).map(it => it.id);
  }
  if (!itemIds.length) {
    return err(res, '请至少选择或穿戴 1 件衣橱单品再保存为套装', 400);
  }
  const created = createWardrobeOutfitSet({
    companionId: id,
    name: body.name,
    seasonGroup: WARDROBE_SEASONS.includes(body.season_group) ? body.season_group : null,
    occasion: WARDROBE_OCCASIONS.includes(body.occasion) ? body.occasion : null,
    itemIds,
    coverImagePath: body.cover_image_path || null,
    coverPublicUrl: body.cover_public_url || null,
    poseId: body.pose_id || null,
    expressionId: body.expression_id || null,
    preferredImageProfileId: body.preferred_image_profile_id || null,
    note: body.note || '',
    createdBy: body.created_by === 'self' ? 'self' : 'user',
  });
  if (!created) return err(res, '保存套装失败：未找到有效单品', 400);
  log('info', `[API] wardrobe set saved companion=${id} set=#${created.id} name="${created.name}" items=[${created.item_ids.join(',')}]`);
  return ok(res, { set: created }, 201);
});

// PATCH /api/companions/:id/wardrobe/sets/:setId — 一键换穿整套或更新套装信息
router.patch('/companions/:id/wardrobe/sets/:setId', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const setId = intId(req.params.setId); if (!setId) return err(res, 'setId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const body = req.body || {};
  if (body.action === 'wear') {
    const worn = wearWardrobeOutfitSet(id, setId);
    if (!worn) return err(res, '套装不存在或单品已清空', 404);
    log('info', `[API] wardrobe set equipped companion=${id} set=#${setId} items=[${worn.items.map(i => i.id).join(',')}]`);
    return ok(res, { set: worn.set, items: worn.items });
  }
  const updated = updateWardrobeOutfitSet(id, setId, {
    name: body.name,
    seasonGroup: body.season_group,
    occasion: body.occasion,
    itemIds: Array.isArray(body.item_ids) ? body.item_ids : undefined,
    poseId: body.pose_id,
    expressionId: body.expression_id,
    preferredImageProfileId: body.preferred_image_profile_id,
    note: body.note,
  });
  if (!updated) return err(res, '套装不存在', 404);
  return ok(res, { set: updated });
});

// DELETE /api/companions/:id/wardrobe/sets/:setId — 删除套装卡片（保留单品本身）
router.delete('/companions/:id/wardrobe/sets/:setId', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const setId = intId(req.params.setId); if (!setId) return err(res, 'setId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const deleted = deleteWardrobeOutfitSet(id, setId);
  if (!deleted) return err(res, '套装不存在', 404);
  return ok(res, { deleted: true, set_id: setId });
});

// POST /api/companions/:id/wardrobe
router.post('/companions/:id/wardrobe', express.json({ limit: '10mb' }), requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const {
      normalizeWardrobeSlot,
      saveWardrobeProductImage,
      analyzeWardrobeItem,
      computeDeliveryEta,
    } = await import('./wardrobe.mjs');
    const body = req.body || {};
    let sourceImagePath = null;
    let sourcePublicUrl = null;
    let analyzed = null;

    if (typeof body.image === 'string' && body.image.trim()) {
      const m = body.image.trim().match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
      const mime = m ? m[1] : 'image/jpeg';
      const buf = Buffer.from(m ? m[2] : body.image.trim(), 'base64');
      if (buf.length >= 64) {
        sourceImagePath = saveWardrobeProductImage(id, buf, mime);
        if (sourceImagePath) {
          const { mirrorBufferToR2Quietly } = await import('./storage.mjs');
          const mirrored = await mirrorBufferToR2Quietly(`companions/${id}/wardrobe/${path.basename(sourceImagePath)}`, buf, mime);
          sourcePublicUrl = mirrored?.publicUrl || null;
        }
        if (body.auto_analyze !== false && !body.name) {
          analyzed = await analyzeWardrobeItem(buf, mime, String(body.gifted_note || body.category || ''));
        }
      }
    }

    const name = String(body.name || analyzed?.name || '').trim();
    if (!name) return err(res, '缺少单品名称 name（或提供有效商品图片进行解析）', 400);
    const category = String(body.category || analyzed?.category || '衣服').trim();
    const slot = normalizeWardrobeSlot(body.slot || analyzed?.slot, category, name);
    const status = typeof body.status === 'string' ? body.status.trim() : 'owned';
    const etaAt = status === 'in_transit' ? (body.eta_at || computeDeliveryEta()) : null;

    const item = createWardrobeItem({
      companionId: id,
      slot,
      category,
      name,
      color: body.color ?? analyzed?.color ?? '',
      material: body.material ?? analyzed?.material ?? '',
      styleTags: Array.isArray(body.style_tags) ? body.style_tags : (analyzed?.styleTags || []),
      visualPrompt: body.visual_prompt || analyzed?.visualPrompt || name,
      sourceImagePath,
      sourcePublicUrl,
      seasonGroup: WARDROBE_SEASONS.includes(body.season_group) ? body.season_group : (analyzed?.seasonGroup || null),
      occasion: WARDROBE_OCCASIONS.includes(body.occasion) ? body.occasion : (analyzed?.occasion || null),
      isFullOutfit: body.is_full_outfit !== undefined ? Boolean(body.is_full_outfit) : Boolean(analyzed?.isFullOutfit),
      isInnerVisible: body.is_inner_visible !== undefined ? Boolean(body.is_inner_visible) : false,
      giftedBy: body.gifted_by === 'self' ? 'self' : 'user',
      giftedNote: body.gifted_note || '',
      status,
      etaAt,
    });
    log('info', `[API] wardrobe item added companion=${id} item=#${item.id} slot=${item.slot} status=${item.status}`);
    return res.status(201).json({ ok: true, success: true, item, data: { item } });
  } catch (e) {
    log('error', `[API] wardrobe create failed companion=${id}: ${e.message}`);
    return err(res, e.message || '新增衣橱单品失败', 500);
  }
});

// PATCH /api/companions/:id/wardrobe/:itemId
router.patch('/companions/:id/wardrobe/:itemId', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const itemId = intId(req.params.itemId); if (!itemId) return err(res, 'itemId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const body = req.body || {};
  const existing = getWardrobeItem(id, itemId);
  if (!existing) return err(res, '衣橱单品不存在', 404);
  const { isFullOutfitItem, waitPendingWardrobeExtraction } = await import('./wardrobe.mjs');
  if (body.action === 'wear') {
    await waitPendingWardrobeExtraction(itemId);
  }
  const latestExisting = getWardrobeItem(id, itemId) || existing;
  const isFull = isFullOutfitItem(latestExisting);
  const updated = body.action === 'wear'
    ? wearWardrobeItem(id, itemId, { replaceAllWearing: isFull || body.replace_wearing === true })
    : body.action === 'unwear'
      ? updateWardrobeItem(id, itemId, { status: 'owned' })
      : updateWardrobeItem(id, itemId, {
          name: body.name,
          category: body.category,
          slot: body.slot,
          color: body.color,
          material: body.material,
          visualPrompt: body.visual_prompt,
          giftedNote: body.gifted_note,
          seasonGroup: body.season_group,
          occasion: body.occasion,
          isFullOutfit: body.is_full_outfit,
          isInnerVisible: body.is_inner_visible,
          status: body.status,
          etaAt: body.eta_at,
        });
  if (!updated) return err(res, '衣橱单品不存在', 404);
  return ok(res, { item: updated });
});

async function removeCompanionWardrobeItemWithAssets(companionId, itemId, deps = {}) {
  const existing = getWardrobeItem(companionId, itemId);
  if (!existing) return null;
  const deleted = deleteWardrobeItem(companionId, itemId);
  if (!deleted) return null;

  const { cleanupItem3dAssetsQuietly } = deps.wardrobe3d || await import('./wardrobe_3d.mjs');
  cleanupItem3dAssetsQuietly(companionId, existing);

  const { r2DeleteObject, isR2Configured } = deps.storage || await import('./storage.mjs');
  if (isR2Configured()) {
    const ownedPrefix = `companions/${companionId}/wardrobe/`;
    const r2Keys = new Set();
    for (const rawUrl of [existing.tryon_public_url, existing.source_public_url]) {
      if (typeof rawUrl !== 'string' || !rawUrl.trim()) continue;
      const idx = rawUrl.indexOf(ownedPrefix);
      if (idx < 0) continue;
      const rawKey = rawUrl.slice(idx).split(/[?#]/)[0];
      try {
        const cleanKey = decodeURIComponent(rawKey);
        if (cleanKey.startsWith(ownedPrefix)) r2Keys.add(cleanKey);
      } catch {
        if (rawKey.startsWith(ownedPrefix)) r2Keys.add(rawKey);
      }
    }
    for (const key of r2Keys) {
      await r2DeleteObject(key).catch(() => false);
    }
  }
  return existing;
}

// DELETE /api/companions/:id/wardrobe/:itemId
router.delete('/companions/:id/wardrobe/:itemId', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const itemId = intId(req.params.itemId); if (!itemId) return err(res, 'itemId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const removed = await removeCompanionWardrobeItemWithAssets(id, itemId);
  if (!removed) return err(res, '衣橱单品不存在', 404);
  return ok(res, { deleted: true, item_id: itemId });
});

// POST /api/companions/:id/wardrobe/batch-delete — 批量删除伴侣个人衣橱单品
router.post('/companions/:id/wardrobe/batch-delete', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const rawIds = Array.isArray(req.body?.item_ids) ? req.body.item_ids : [];
  const itemIds = [...new Set(rawIds.map(x => intId(x)).filter(Boolean))].slice(0, 200);
  if (!itemIds.length) {
    return err(res, '请至少选择 1 件单品再删除', 400);
  }
  const deps = {
    wardrobe3d: await import('./wardrobe_3d.mjs'),
    storage: await import('./storage.mjs'),
  };
  const deletedIds = [];
  for (const itemId of itemIds) {
    const removed = await removeCompanionWardrobeItemWithAssets(id, itemId, deps);
    if (removed) deletedIds.push(itemId);
  }
  log('info', `[API] wardrobe batch delete companion=${id} deleted=${deletedIds.length}`);
  return ok(res, { deleted_count: deletedIds.length, deleted_ids: deletedIds });
});

function decodeCatalogDataUrl(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) return null;
  const mime = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
  const buffer = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!buffer.length || buffer.length > 8 * 1024 * 1024) return null;
  const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
  return { buffer, mime, ext };
}

// GET /api/storage/status — 查看对象存储状态（Cloudflare R2 或本地磁盘，不暴露任何密钥）
router.get('/storage/status', requireAuth, async (_req, res) => {
  const { getStorageStatus } = await import('./storage.mjs');
  return ok(res, getStorageStatus());
});

// POST /api/storage/test-r2 — 实时测试 Cloudflare R2 读写连通性
router.post('/storage/test-r2', requireAuth, async (_req, res) => {
  const { testR2Connection } = await import('./storage.mjs');
  const result = await testR2Connection();
  return result.ok ? ok(res, result) : err(res, result.error || 'R2 连通性测试失败', 502);
});

let _wardrobeCatalogCache = null;

export function invalidateWardrobeCatalogCache() {
  _wardrobeCatalogCache = null;
}

export async function getCachedWardrobeCatalogResponse() {
  const db = getDb();
  const presetMeta = db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(rowid), 0) AS m, COALESCE(SUM(LENGTH(COALESCE(public_url, ''))), 0) AS u FROM custom_outfit_presets").get();
  const poseMeta = db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(rowid), 0) AS m, COALESCE(SUM(LENGTH(COALESCE(public_url, ''))), 0) AS u FROM custom_pose_library").get();
  const exprMeta = db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(rowid), 0) AS m, COALESCE(SUM(LENGTH(COALESCE(public_url, ''))), 0) AS u FROM custom_expression_library").get();
  const sig = `${presetMeta.n}:${presetMeta.m}:${presetMeta.u}|${poseMeta.n}:${poseMeta.m}:${poseMeta.u}|${exprMeta.n}:${exprMeta.m}:${exprMeta.u}|${process.env.R2_BUCKET || ''}|${process.env.R2_PUBLIC_URL || ''}`;

  if (_wardrobeCatalogCache && _wardrobeCatalogCache.sig === sig) {
    return _wardrobeCatalogCache;
  }
  const { getPoseAndOutfitCatalog } = await import('./pose_outfit_library.mjs');
  const payload = { ok: true, data: getPoseAndOutfitCatalog() };
  const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const gzipBuf = gzipSync(jsonBuf, { level: 6 });
  const digest = crypto.createHash('sha256').update(jsonBuf).digest('hex').slice(0, 16);
  const entry = {
    sig,
    etag: `"cat-${digest}"`,
    jsonBuf,
    gzipBuf,
  };
  _wardrobeCatalogCache = entry;
  return entry;
}

// GET /api/wardrobe/catalog — 姿势库（内置 + 自定义实图）与精选服装预设库（内置 + 截图提取实图），带 DB 指纹 ETag/304 与预压缩 gzip
router.get('/wardrobe/catalog', requireAuth, async (req, res) => {
  const cached = await getCachedWardrobeCatalogResponse();
  res.setHeader('Cache-Control', 'private, max-age=60, must-revalidate');
  res.setHeader('ETag', cached.etag);
  res.setHeader('Vary', 'Accept-Encoding');

  const ifNoneMatch = String(req.headers['if-none-match'] || '').trim();
  const matched = ifNoneMatch === '*' || ifNoneMatch.split(',').some(tok => tok.trim().replace(/^W\//i, '') === cached.etag);
  if (matched) {
    return res.status(304).end();
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', String(cached.gzipBuf.length));
    return res.end(cached.gzipBuf);
  }
  res.setHeader('Content-Length', String(cached.jsonBuf.length));
  return res.end(cached.jsonBuf);
});

// GET /api/wardrobe/catalog/asset/:kind/:assetId — 鉴权代理读取自定义姿势图 / 服装平铺图 / 表情参考图（支持 R2 与本地）
router.get('/wardrobe/catalog/asset/:kind/:assetId', requireAuth, async (req, res) => {
  const kind = req.params.kind === 'pose'
    ? 'pose'
    : req.params.kind === 'preset'
      ? 'preset'
      : req.params.kind === 'expression'
        ? 'expression'
        : null;
  if (!kind) return err(res, '资源类型无效', 400);
  const assetId = String(req.params.assetId || '').trim();
  if (!assetId || !/^[a-zA-Z0-9._-]+$/.test(assetId)) return err(res, '资源 ID 无效', 400);
  const { getCustomPoseById, getCustomOutfitPresetById, getCustomExpressionById } = await import('./db.mjs');
  const row = kind === 'pose'
    ? getCustomPoseById(assetId)
    : kind === 'preset'
      ? getCustomOutfitPresetById(assetId)
      : getCustomExpressionById(assetId);
  if (!row?.imageRef) return err(res, '资源不存在', 404);
  try {
    const { readAssetBuffer } = await import('./storage.mjs');
    const data = await readAssetBuffer(row.imageRef);
    if (!data?.buffer?.length) return err(res, '图片不存在', 404);
    res.setHeader('Content-Type', data.contentType || 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    return res.send(data.buffer);
  } catch (e) {
    log('warn', `[API] catalog asset read failed kind=${kind} id=${assetId}: ${e.message}`);
    return err(res, '读取图片失败', 404);
  }
});

// POST /api/wardrobe/catalog/poses — 上传自定义单人/双人姿势参考实图（Vision 自动解析 + R2/本地存储）
router.post('/wardrobe/catalog/poses', requireAuth, async (req, res) => {
  const img = decodeCatalogDataUrl(req.body?.image);
  if (!img) return err(res, '请上传有效的姿势参考图片（PNG/JPG/WebP，≤8MB）', 400);
  const kind = req.body?.kind === 'couple' ? 'couple' : 'solo';
  const rawLabel = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
  const rawTag = typeof req.body?.tag === 'string' ? req.body.tag.trim() : '';
  const rawDesc = typeof req.body?.desc_zh === 'string' ? req.body.desc_zh.trim() : '';
  try {
    const { analyzePoseReferencePhoto } = await import('./garment_extractor.mjs');
    const { storeAssetBuffer } = await import('./storage.mjs');
    const { createCustomPose } = await import('./db.mjs');
    const analyzed = await analyzePoseReferencePhoto(img.buffer, img.mime, {
      kind,
      label: rawLabel,
      tag: rawTag,
      descZh: rawDesc,
    });
    const poseId = `cpose_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const stored = await storeAssetBuffer(`presets/poses/${kind}/${poseId}.${img.ext}`, img.buffer, {
      contentType: img.mime,
    });
    const created = createCustomPose({
      id: poseId,
      kind,
      label: analyzed.label,
      tag: analyzed.tag,
      framingLabel: analyzed.framingLabel,
      descZh: analyzed.descZh,
      shotMode: analyzed.shotMode,
      posePrompt: analyzed.posePrompt,
      expressionPrompt: analyzed.expressionPrompt,
      imageRef: stored.imageRef,
      publicUrl: stored.publicUrl,
    });
    log('info', `[API] custom pose uploaded id=${created.id} kind=${kind} driver=${stored.driver}`);
    return ok(res, {
      pose: {
        ...created,
        previewUrl: created.publicUrl || `/api/wardrobe/catalog/asset/pose/${encodeURIComponent(created.id)}`,
        authRequired: !created.publicUrl,
      },
      storageDriver: stored.driver,
    }, 201);
  } catch (e) {
    log('error', `[API] custom pose upload failed: ${e.message}`);
    return err(res, e.message || '上传姿势参考图失败', 500);
  }
});

// DELETE /api/wardrobe/catalog/poses/:poseId — 删除自定义姿势（同步清理 R2/本地）
router.delete('/wardrobe/catalog/poses/:poseId', requireAuth, async (req, res) => {
  const poseId = String(req.params.poseId || '').trim();
  const { deleteCustomPose } = await import('./db.mjs');
  const removed = deleteCustomPose(poseId);
  if (!removed) return err(res, '自定义姿势不存在', 404);
  if (removed.imageRef) {
    const { deleteAsset } = await import('./storage.mjs');
    deleteAsset(removed.imageRef).catch(() => {});
  }
  return ok(res, { deleted: true, id: removed.id });
});

// POST /api/wardrobe/catalog/expressions — 上传自定义表情参考图（存 R2/本地）
router.post('/wardrobe/catalog/expressions', requireAuth, async (req, res) => {
  const img = decodeCatalogDataUrl(req.body?.image);
  if (!img) return err(res, '请上传有效的表情参考图片（PNG/JPG/WebP，≤8MB）', 400);
  const rawLabel = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
  const rawEmotion = typeof req.body?.emotion === 'string' ? req.body.emotion.trim() : '';
  const rawIntensity = typeof req.body?.intensity === 'string' ? req.body.intensity.trim() : '';
  const rawDesc = typeof req.body?.desc_zh === 'string' ? req.body.desc_zh.trim() : '';
  const rawPrompt = typeof req.body?.expression_prompt === 'string' ? req.body.expression_prompt.trim() : '';
  try {
    const { storeAssetBuffer } = await import('./storage.mjs');
    const { createCustomExpression } = await import('./db.mjs');
    const { sanitizeExpressionPrompt } = await import('./pose_outfit_library.mjs');
    const exprId = `cexpr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const stored = await storeAssetBuffer(`presets/expressions/${exprId}.${img.ext}`, img.buffer, {
      contentType: img.mime,
    });
    const created = createCustomExpression({
      id: exprId,
      emotion: rawEmotion || '自定义',
      intensity: rawIntensity || '自然',
      label: rawLabel || '自定义表情',
      descZh: rawDesc || '自定义上传的表情神态参考图',
      expressionPrompt: sanitizeExpressionPrompt(rawPrompt || 'expressive facial expression matching the expression reference image'),
      imageRef: stored.imageRef,
      publicUrl: stored.publicUrl,
    });
    log('info', `[API] custom expression uploaded id=${created.id} driver=${stored.driver}`);
    return ok(res, {
      expression: {
        ...created,
        previewUrl: created.publicUrl || `/api/wardrobe/catalog/asset/expression/${encodeURIComponent(created.id)}`,
        authRequired: !created.publicUrl,
      },
      storageDriver: stored.driver,
    }, 201);
  } catch (e) {
    log('error', `[API] custom expression upload failed: ${e.message}`);
    return err(res, e.message || '上传表情参考图失败', 500);
  }
});

// DELETE /api/wardrobe/catalog/expressions/:exprId — 删除表情参考图（同步清理 R2/本地）
router.delete('/wardrobe/catalog/expressions/:exprId', requireAuth, async (req, res) => {
  const exprId = String(req.params.exprId || '').trim();
  const { deleteCustomExpression } = await import('./db.mjs');
  const removed = deleteCustomExpression(exprId);
  if (!removed) return err(res, '表情参考不存在', 404);
  if (removed.imageRef) {
    const { deleteAsset } = await import('./storage.mjs');
    deleteAsset(removed.imageRef).catch(() => {});
  }
  return ok(res, { deleted: true, id: removed.id });
});

// POST /api/wardrobe/catalog/extract-preview — 截图一键扒同款 Step 1：Vision 拆解截图中的所有单品（零生图费）
router.post('/wardrobe/catalog/extract-preview', requireAuth, async (req, res) => {
  const img = decodeCatalogDataUrl(req.body?.image);
  if (!img) return err(res, '请先上传一张穿搭截图（PNG/JPG/WebP，≤8MB）', 400);
  try {
    const { detectOutfitsInScreenshot } = await import('./garment_extractor.mjs');
    const items = await detectOutfitsInScreenshot(img.buffer, img.mime);
    return ok(res, { items });
  } catch (e) {
    log('error', `[API] extract-preview failed: ${e.message}`);
    return err(res, e.message || '识别穿搭截图失败', 500);
  }
});

// POST /api/wardrobe/catalog/extract-save — 截图一键扒同款 Step 2：
// 支持 raw（零生图费快速入库）与 flatlay（去人去背景重构纯白底电商平铺图）双模式，自动存 R2/本地并可选直接加入伴侣展示柜
router.post('/wardrobe/catalog/extract-save', requireAuth, async (req, res) => {
  const img = decodeCatalogDataUrl(req.body?.image);
  if (!img) return err(res, '请先上传穿搭截图', 400);
  const rawItems = Array.isArray(req.body?.items) ? req.body.items.slice(0, 5) : [];
  if (!rawItems.length) return err(res, '请至少勾选一件要提取的单品', 400);
  const mode = req.body?.mode === 'flatlay' ? 'flatlay' : 'raw';
  const companionId = intId(req.body?.companion_id);
  const alsoAdd = Boolean(req.body?.also_add_to_wardrobe && companionId);
  const addStatus = ['wearing', 'owned', 'tryon_only'].includes(req.body?.wardrobe_status)
    ? req.body.wardrobe_status
    : 'wearing';

  let ownedComp = null;
  if (alsoAdd) {
    ownedComp = requireOwnedCompanion(req, res, companionId);
    if (!ownedComp) return;
  }

  try {
    const { extractGarmentFlatlayImage } = await import('./garment_extractor.mjs');
    const { storeAssetBuffer } = await import('./storage.mjs');
    const { createCustomOutfitPreset } = await import('./db.mjs');
    const { saveWardrobeProductImage, normalizeWardrobeSlot } = await import('./wardrobe.mjs');

    const savedPresets = [];
    const savedWardrobeItems = [];
    const flatlayWarnings = [];
    for (const rawIt of rawItems) {
      const slot = normalizeWardrobeSlot(rawIt.slot, rawIt.category, rawIt.name);
      const spec = {
        slot,
        category: String(rawIt.category || '穿搭').trim().slice(0, 16),
        name: String(rawIt.name || '精选单品').trim().slice(0, 48),
        color: String(rawIt.color || '').trim().slice(0, 20),
        material: String(rawIt.material || '').trim().slice(0, 20),
        styleTags: Array.isArray(rawIt.styleTags) ? rawIt.styleTags : (Array.isArray(rawIt.style_tags) ? rawIt.style_tags : []),
        descZh: String(rawIt.descZh || rawIt.desc_zh || '').trim().slice(0, 120),
        visualPrompt: String(rawIt.visualPrompt || rawIt.visual_prompt || rawIt.name || 'fashion item').trim().slice(0, 400),
        swatch: String(rawIt.swatch || '#F5D8E6').trim().slice(0, 16),
      };

      let finalBuf = img.buffer;
      let finalMime = img.mime;
      let finalExt = img.ext;
      let effectiveMode = mode;
      if (mode === 'flatlay') {
        try {
          const flat = await extractGarmentFlatlayImage(img.buffer, img.mime, spec);
          finalBuf = flat.buffer;
          finalMime = flat.contentType || 'image/png';
          finalExt = flat.ext || 'png';
        } catch (ex) {
          log('warn', `[API] flatlay 提取降级原图 name=${spec.name}: ${ex.message}`);
          flatlayWarnings.push(`${spec.name}：${ex.message}`);
          effectiveMode = 'raw';
        }
      }

      const presetId = `coutfit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const stored = await storeAssetBuffer(`presets/garments/${slot}/${presetId}.${finalExt}`, finalBuf, {
        contentType: finalMime,
      });
      const presetRow = createCustomOutfitPreset({
        id: presetId,
        ...spec,
        imageRef: stored.imageRef,
        publicUrl: stored.publicUrl,
        extractedMode: effectiveMode,
      });
      savedPresets.push({
        ...presetRow,
        previewUrl: presetRow.publicUrl || `/api/wardrobe/catalog/asset/preset/${encodeURIComponent(presetRow.id)}`,
        authRequired: !presetRow.publicUrl,
        storageDriver: stored.driver,
      });

      if (ownedComp) {
        const localProdPath = saveWardrobeProductImage(ownedComp.id, finalBuf, finalMime);
        const wItem = createWardrobeItem({
          companionId: ownedComp.id,
          slot: presetRow.slot,
          category: presetRow.category,
          name: presetRow.name,
          color: presetRow.color,
          material: presetRow.material,
          styleTags: presetRow.styleTags,
          visualPrompt: presetRow.visualPrompt,
          sourceImagePath: localProdPath,
          sourcePublicUrl: presetRow.publicUrl || null,
          presetId: presetRow.id,
          seasonGroup: WARDROBE_SEASONS.includes(rawIt.season_group) ? rawIt.season_group : (WARDROBE_SEASONS.includes(rawIt.seasonGroup) ? rawIt.seasonGroup : null),
          occasion: WARDROBE_OCCASIONS.includes(rawIt.occasion) ? rawIt.occasion : null,
          giftedBy: 'user',
          giftedNote: `截图扒同款 · ${presetRow.name}`,
          status: addStatus,
          replaceAllWearing: addStatus === 'wearing' && savedWardrobeItems.length === 0,
        });
        savedWardrobeItems.push(wItem);
      }
    }

    log('info', `[API] extract-save completed count=${savedPresets.length} mode=${mode} warnings=${flatlayWarnings.length} wardrobeAdded=${savedWardrobeItems.length}`);
    return ok(res, { presets: savedPresets, wardrobeItems: savedWardrobeItems, flatlay_warnings: flatlayWarnings }, 201);
  } catch (e) {
    log('error', `[API] extract-save failed: ${e.message}`);
    return err(res, e.message || '提取入库失败', 500);
  }
});

async function deletePresetAssetsPool(removedRows = [], concurrency = 6) {
  if (!removedRows.length) return 0;
  const { deleteAsset } = await import('./storage.mjs');
  let cursor = 0;
  let assetDeletedCount = 0;
  const workers = Array.from({ length: Math.min(concurrency, removedRows.length) }, async () => {
    while (cursor < removedRows.length) {
      const idx = cursor++;
      const row = removedRows[idx];
      if (!row?.imageRef) continue;
      const okDel = await deleteAsset(row.imageRef).catch(() => false);
      if (okDel) assetDeletedCount++;
    }
  });
  await Promise.all(workers);
  return assetDeletedCount;
}

// DELETE /api/wardrobe/catalog/presets/:presetId — 删除自定义服装预设（同步清理 R2 原图与 catalog JSON）
router.delete('/wardrobe/catalog/presets/:presetId', requireAuth, async (req, res) => {
  const presetId = String(req.params.presetId || '').trim();
  const { deleteCustomOutfitPreset } = await import('./db.mjs');
  const removed = deleteCustomOutfitPreset(presetId);
  if (!removed) return err(res, '自定义服装预设不存在', 404);
  const { deleteAsset } = await import('./storage.mjs');
  const assetDeleted = removed.imageRef
    ? await deleteAsset(removed.imageRef).catch(() => false)
    : false;
  const { syncR2PresetCatalogsForIds } = await import('./pose_outfit_library.mjs');
  const catalogSync = await syncR2PresetCatalogsForIds([removed.id]);
  return ok(res, {
    deleted: true,
    id: removed.id,
    asset_deleted: Boolean(assetDeleted),
    catalog_synced: catalogSync.syncedKeys,
  });
});

// POST /api/wardrobe/catalog/presets/batch-delete — 批量删除自定义服装预设（同步清理 R2 原图与 catalog JSON）
router.post('/wardrobe/catalog/presets/batch-delete', requireAuth, async (req, res) => {
  const rawIds = Array.isArray(req.body?.preset_ids) ? req.body.preset_ids : [];
  const presetIds = [...new Set(rawIds.map(x => String(x || '').trim()).filter(Boolean))].slice(0, 250);
  if (!presetIds.length) {
    return err(res, '请至少选择 1 件灵感单品再删除', 400);
  }
  const { deleteCustomOutfitPreset } = await import('./db.mjs');
  const removedRows = [];
  const skippedIds = [];
  for (const pid of presetIds) {
    const removed = deleteCustomOutfitPreset(pid);
    if (removed) removedRows.push(removed);
    else skippedIds.push(pid);
  }
  const assetDeletedCount = await deletePresetAssetsPool(removedRows, 6);
  const { syncR2PresetCatalogsForIds } = await import('./pose_outfit_library.mjs');
  const catalogSync = await syncR2PresetCatalogsForIds(removedRows.map(r => r.id));
  log('info', `[API] catalog presets batch delete deleted=${removedRows.length} assets=${assetDeletedCount} synced=${catalogSync.syncedKeys.join(',') || 'none'}`);
  return ok(res, {
    deleted_count: removedRows.length,
    deleted_ids: removedRows.map(r => r.id),
    skipped_ids: skippedIds,
    asset_deleted_count: assetDeletedCount,
    catalog_synced: catalogSync.syncedKeys,
  });
});

// POST /api/companions/:id/wardrobe/preset — 从精选服装灵感库一键加入展示柜（自定义实图预设自动携带商品原图）
router.post('/companions/:id/wardrobe/preset', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const presetId = String(req.body?.preset_id || '').trim();
  const { getOutfitPresetById } = await import('./pose_outfit_library.mjs');
  const preset = getOutfitPresetById(presetId);
  if (!preset) return err(res, '服装预设不存在', 404);
  const status = ['wearing', 'owned', 'tryon_only'].includes(req.body?.status) ? req.body.status : 'wearing';

  const { isFullOutfitItem } = await import('./wardrobe.mjs');
  const isFullOutfit = preset.slot === 'full_outfit' || isFullOutfitItem(preset);
  const isDress = preset.slot === 'dress' || /连衣裙|茶歇裙|礼服/.test(String(preset.name || ''));
  const replaceAllWearing = status === 'wearing' && (req.body?.replace_wearing === true || isFullOutfit);
  const replaceSlots = status === 'wearing' && !replaceAllWearing && isDress
    ? ['dress', 'top', 'bottom', 'full_outfit']
    : null;

  // 幂等去重：展柜里已有同一预设单品时不重复建档；点「立即穿上」则直接穿上已有单品
  const existing = findWardrobeItemByPreset(id, preset);
  if (existing) {
    let targetItem = existing;
    const backfill = {};
    if (!existing.preset_id) backfill.presetId = preset.id;
    if (!existing.source_public_url && preset.publicUrl) backfill.sourcePublicUrl = preset.publicUrl;
    if (Object.keys(backfill).length) {
      targetItem = updateWardrobeItem(id, existing.id, backfill) || existing;
    }
    if (status === 'wearing') {
      targetItem = wearWardrobeItem(id, targetItem.id, { replaceAllWearing, replaceSlots }) || targetItem;
      log('info', `[API] wardrobe preset reused & worn companion=${id} preset=${preset.id} item=#${targetItem.id} replaceAll=${replaceAllWearing}`);
      return ok(res, { item: targetItem, preset, already_in_cabinet: true, replaced_all: replaceAllWearing }, 200);
    }
    log('info', `[API] wardrobe preset already in cabinet companion=${id} preset=${preset.id} item=#${targetItem.id}`);
    return ok(res, { item: targetItem, preset, already_in_cabinet: true, replaced_all: false }, 200);
  }

  let sourceImagePath = null;
  if (preset.imageRef) {
    try {
      const { readAssetBuffer } = await import('./storage.mjs');
      const { saveWardrobeProductImage } = await import('./wardrobe.mjs');
      const asset = await readAssetBuffer(preset.imageRef);
      if (asset?.buffer?.length) {
        sourceImagePath = saveWardrobeProductImage(id, asset.buffer, asset.contentType || 'image/jpeg');
      }
    } catch (e) {
      log('warn', `[API] preset image attach failed preset=${preset.id}: ${e.message}`);
    }
  }

  const item = createWardrobeItem({
    companionId: id,
    slot: preset.slot,
    category: preset.category,
    name: preset.name,
    color: preset.color,
    material: preset.material,
    styleTags: preset.styleTags,
    visualPrompt: preset.visualPrompt,
    sourceImagePath,
    sourcePublicUrl: preset.publicUrl || null,
    presetId: preset.id,
    giftedBy: 'user',
    giftedNote: isFullOutfit ? `精选服装库 · 整套穿搭 · ${preset.name}` : `精选服装库 · ${preset.name}`,
    status,
    replaceAllWearing,
    replaceSlots,
  });
  log('info', `[API] wardrobe preset added companion=${id} preset=${preset.id} item=#${item.id} status=${item.status} replaceAll=${replaceAllWearing} hasSource=${Boolean(sourceImagePath)}`);
  return ok(res, { item, preset, already_in_cabinet: false, replaced_all: replaceAllWearing }, 201);
});

// POST /api/companions/:id/wardrobe/presets/batch — 批量从服装灵感库收入展柜（并可选保存为套装）
router.post('/companions/:id/wardrobe/presets/batch', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const rawIds = Array.isArray(req.body?.preset_ids) ? req.body.preset_ids : [];
  const presetIds = [...new Set(rawIds.map(x => String(x || '').trim()).filter(Boolean))].slice(0, 30);
  if (!presetIds.length) {
    return err(res, '请至少选择 1 件灵感单品再加入衣柜', 400);
  }

  const targetStatus = req.body?.status === 'wearing' ? 'wearing' : 'owned';
  const saveAsSet = req.body?.save_as_set === true;
  const { getOutfitPresetById } = await import('./pose_outfit_library.mjs');
  const { isFullOutfitItem, saveWardrobeProductImage } = await import('./wardrobe.mjs');
  const { readAssetBuffer } = await import('./storage.mjs');

  const resultingItems = [];
  const skippedIds = [];
  let createdCount = 0;
  let reusedCount = 0;

  for (const presetId of presetIds) {
    const preset = getOutfitPresetById(presetId);
    if (!preset) {
      skippedIds.push(presetId);
      continue;
    }
    const existing = findWardrobeItemByPreset(id, preset);
    if (existing) {
      let targetItem = existing;
      const backfill = {};
      if (!existing.preset_id) backfill.presetId = preset.id;
      if (!existing.source_public_url && preset.publicUrl) backfill.sourcePublicUrl = preset.publicUrl;
      if (Object.keys(backfill).length) {
        targetItem = updateWardrobeItem(id, existing.id, backfill) || existing;
      }
      resultingItems.push(targetItem);
      reusedCount++;
      continue;
    }

    let sourceImagePath = null;
    if (preset.imageRef) {
      try {
        const asset = await readAssetBuffer(preset.imageRef);
        if (asset?.buffer?.length) {
          sourceImagePath = saveWardrobeProductImage(id, asset.buffer, asset.contentType || 'image/jpeg');
        }
      } catch (e) {
        log('warn', `[API] batch preset image attach failed preset=${preset.id}: ${e.message}`);
      }
    }

    const isFullOutfit = isFullOutfitItem(preset);
    const tax = inferWardrobeTaxonomy(preset);
    const item = createWardrobeItem({
      companionId: id,
      slot: preset.slot,
      category: preset.category,
      name: preset.name,
      color: preset.color,
      material: preset.material,
      styleTags: preset.styleTags,
      visualPrompt: preset.visualPrompt,
      sourceImagePath,
      sourcePublicUrl: preset.publicUrl || null,
      presetId: preset.id,
      seasonGroup: tax.seasonGroup,
      occasion: tax.occasion,
      isFullOutfit: isFullOutfit || tax.isFullOutfit,
      giftedBy: 'user',
      giftedNote: isFullOutfit ? `精选服装库 · 整套穿搭 · ${preset.name}` : `精选服装库 · ${preset.name}`,
      status: 'owned',
    });
    if (item) {
      resultingItems.push(item);
      createdCount++;
    }
  }

  let createdSet = null;
  if (saveAsSet && resultingItems.length > 0) {
    const reqSeason = WARDROBE_SEASONS.includes(req.body?.season_group) ? req.body.season_group : null;
    const reqOccasion = WARDROBE_OCCASIONS.includes(req.body?.occasion) ? req.body.occasion : null;
    const rawName = typeof req.body?.set_name === 'string' ? req.body.set_name.trim() : '';
    const fallbackName = resultingItems.slice(0, 3).map(it => it.name).join(' + ').slice(0, 58) || '灵感组合套装';
    createdSet = createWardrobeOutfitSet({
      companionId: id,
      name: rawName || fallbackName,
      seasonGroup: reqSeason,
      occasion: reqOccasion,
      preferredImageProfileId: req.body?.preferred_image_profile_id || null,
      itemIds: resultingItems.map(it => it.id),
      createdBy: 'user',
    });
    if (createdSet && targetStatus === 'wearing') {
      const worn = wearWardrobeOutfitSet(id, createdSet.id);
      if (worn?.set) createdSet = worn.set;
    }
  } else if (targetStatus === 'wearing' && resultingItems.length > 0) {
    for (let i = 0; i < resultingItems.length; i++) {
      const updated = wearWardrobeItem(id, resultingItems[i].id, {
        replaceAllWearing: i === 0,
      });
      if (updated) resultingItems[i] = updated;
    }
  }

  log('info', `[API] wardrobe presets batch companion=${id} created=${createdCount} reused=${reusedCount} skipped=${skippedIds.length} set=${createdSet?.id || 'none'}`);
  return ok(res, {
    items: resultingItems,
    created_count: createdCount,
    reused_count: reusedCount,
    skipped_ids: skippedIds,
    set: createdSet,
  }, 201);
});

// POST /api/companions/:id/wardrobe/outfit-tryon
// 多部位叠穿 / 整套 OOTD 大片（默认取当前所有 wearing 单品，也支持传 item_ids 自由组合与 pose_id 控姿）
router.post('/companions/:id/wardrobe/outfit-tryon', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const rawIds = Array.isArray(req.body?.item_ids)
      ? req.body.item_ids.map(x => intId(x)).filter(Boolean)
      : [];
    const targetItems = rawIds.length > 0
      ? rawIds.map(itemId => getWardrobeItem(id, itemId)).filter(Boolean)
      : listWardrobeItems(id, { status: 'wearing', limit: 24 });
    if (!targetItems.length) {
      return err(res, '请先穿上或勾选至少一件藏品再拍叠穿照', 400);
    }
    const poseId = typeof req.body?.pose_id === 'string' && req.body.pose_id.trim() ? req.body.pose_id.trim() : null;
    const expressionId = typeof req.body?.expression_id === 'string' && req.body.expression_id.trim() ? req.body.expression_id.trim() : null;
    const imageProfileId = typeof req.body?.image_profile_id === 'string' && req.body.image_profile_id.trim()
      ? req.body.image_profile_id.trim()
      : null;
    const result = await runWebTryon(c, targetItems, {
      filePrefix: 'outfit',
      poseId,
      expressionId,
      imageProfileId,
    });
    return ok(res, {
      item: result.item,
      items: result.items,
      caption: result.caption,
      shot_mode: result.shotMode,
      ref_count: result.refCount,
      pass_count: result.passCount || 1,
      image_profile_id: result.imageProfileId || 'default',
      has_face_ref: result.hasFaceRef,
      expression_id: result.expressionId || null,
      expression_label: result.expressionLabel || null,
      image_url: `/api/companions/${id}/wardrobe/outfit-image/${encodeURIComponent(result.fileName)}?t=${Date.now()}`,
    });
  } catch (e) {
    log('error', `[API] wardrobe outfit try-on failed companion=${id}: ${e.message}`);
    return err(res, e.message || '叠穿试穿图生成失败', 500);
  }
});

// GET /api/companions/:id/wardrobe/outfit-image/:fname
router.get('/companions/:id/wardrobe/outfit-image/:fname', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const fname = path.basename(String(req.params.fname || ''));
  if (!fname || !/^[a-zA-Z0-9._-]+$/.test(fname)) return err(res, '文件名无效', 400);
  const { wardrobeDirFor, resolveWardrobeImagePath } = await import('./wardrobe.mjs');
  const candidate = path.join(wardrobeDirFor(id), fname);
  const safePath = resolveWardrobeImagePath(id, candidate);
  if (!safePath) return err(res, '图片不存在', 404);
  res.setHeader('Cache-Control', 'no-cache');
  return res.sendFile(path.basename(safePath), { root: path.dirname(safePath) });
});

// POST /api/companions/:id/wardrobe/:itemId/tryon
router.post('/companions/:id/wardrobe/:itemId/tryon', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const itemId = intId(req.params.itemId); if (!itemId) return err(res, 'itemId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const item = getWardrobeItem(id, itemId);
  if (!item) return err(res, '衣橱单品不存在', 404);
  try {
    const composeWithWearing = req.body?.compose_with_wearing !== false;
    const poseId = typeof req.body?.pose_id === 'string' && req.body.pose_id.trim() ? req.body.pose_id.trim() : null;
    const expressionId = typeof req.body?.expression_id === 'string' && req.body.expression_id.trim() ? req.body.expression_id.trim() : null;
    const preferFullBody = Boolean(req.body?.prefer_full_body);
    const imageProfileId = typeof req.body?.image_profile_id === 'string' && req.body.image_profile_id.trim()
      ? req.body.image_profile_id.trim()
      : null;
    const { getWardrobeTryonItems } = await import('./wardrobe.mjs');
    const result = await runWebTryon(c, getWardrobeTryonItems(id, item, composeWithWearing), {
      filePrefix: `tryon_${item.id}`,
      poseId, expressionId, preferFullBody, imageProfileId,
    });
    return ok(res, {
      item: result.item,
      items: result.items,
      caption: result.caption,
      shot_mode: result.shotMode,
      ref_count: result.refCount,
      pass_count: result.passCount || 1,
      image_profile_id: result.imageProfileId || 'default',
      has_face_ref: result.hasFaceRef,
      expression_id: result.expressionId || null,
      expression_label: result.expressionLabel || null,
      tryon_image_url: `/api/companions/${id}/wardrobe/${itemId}/image?kind=tryon&t=${Date.now()}`,
    });
  } catch (e) {
    log('error', `[API] wardrobe try-on failed companion=${id} item=${itemId}: ${e.message}`);
    return err(res, e.message || '试穿返图生成失败', 500);
  }
});

// GET /api/companions/:id/wardrobe/:itemId/image?kind=source|tryon
router.get('/companions/:id/wardrobe/:itemId/image', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const itemId = intId(req.params.itemId); if (!itemId) return err(res, 'itemId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const item = getWardrobeItem(id, itemId);
  if (!item) return err(res, '衣橱单品不存在', 404);
  const kind = req.query.kind === 'tryon' ? 'tryon' : 'source';
  const rawPath = kind === 'tryon' ? item.tryon_image_path : item.source_image_path;
  const { resolveWardrobeImagePath, resolveWardrobePresetFallbackAsset } = await import('./wardrobe.mjs');
  const safePath = resolveWardrobeImagePath(id, rawPath);
  if (safePath) {
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(path.basename(safePath), { root: path.dirname(safePath) });
  }
  if (kind === 'source' && item.preset_id) {
    try {
      const fallback = await resolveWardrobePresetFallbackAsset(item);
      if (fallback?.buffer?.length) {
        res.setHeader('Content-Type', fallback.contentType || 'image/webp');
        res.setHeader('Cache-Control', 'private, max-age=3600');
        return res.send(fallback.buffer);
      }
    } catch (e) {
      log('warn', `[API] wardrobe preset image fallback failed item=${itemId}: ${e.message}`);
    }
  }
  return err(res, '图片不存在', 404);
});

// ─── 衣橱 3D 旋转展示（Veo 360° 环拍 + Flow 视频直传 + .glb 3D 模型）──────────

// GET /api/companions/:id/wardrobe/3d-capabilities
router.get('/companions/:id/wardrobe/3d-capabilities', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const { getVeoConfig } = await import('./wardrobe_3d.mjs');
  const { isR2Configured } = await import('./storage.mjs');
  const veo = getVeoConfig();
  return ok(res, {
    veo_configured: veo.configured,
    veo_model: veo.model,
    r2_configured: isR2Configured(),
    max_upload_mb: 40,
    supported_3d_formats: ['splat', 'glb'],
  });
});

// GET /api/wardrobe/colab-notebook — 下载 Google Colab Pro GPU 批量生成单品 .glb 模型脚本
router.get('/wardrobe/colab-notebook', requireAuth, (_req, res) => {
  const __dir = path.dirname(fileURLToPath(import.meta.url));
  const nbPath = path.resolve(__dir, '..', 'scripts', 'colab_wardrobe_3d.ipynb');
  if (!existsSync(nbPath)) return err(res, 'Colab 脚本文件不存在', 404);
  res.setHeader('Content-Type', 'application/x-ipynb+json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="suqing_wardrobe_3d_colab.ipynb"');
  return res.sendFile(path.basename(nbPath), { root: path.dirname(nbPath) });
});

// GET /api/wardrobe/colab-3dgs-notebook — 下载 Google Colab Pro L4 路线 B（Flow 视频 → 3DGS .splat）脚本
router.get('/wardrobe/colab-3dgs-notebook', requireAuth, (_req, res) => {
  const __dir = path.dirname(fileURLToPath(import.meta.url));
  const nbPath = path.resolve(__dir, '..', 'scripts', 'colab_wardrobe_3dgs.ipynb');
  if (!existsSync(nbPath)) return err(res, 'Colab 3DGS 脚本文件不存在', 404);
  res.setHeader('Content-Type', 'application/x-ipynb+json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="suqing_wardrobe_3dgs_colab.ipynb"');
  return res.sendFile(path.basename(nbPath), { root: path.dirname(nbPath) });
});

// POST /api/companions/:id/wardrobe/:itemId/turntable-veo
router.post('/companions/:id/wardrobe/:itemId/turntable-veo', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const itemId = intId(req.params.itemId); if (!itemId) return err(res, 'itemId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const item = getWardrobeItem(id, itemId);
  if (!item) return err(res, '衣橱单品不存在', 404);

  const {
    veoInflightItems,
    buildTurntablePrompt,
    generateVeoTurntableVideo,
    saveWardrobeTurntableVideo,
  } = await import('./wardrobe_3d.mjs');
  const { resolveWardrobeImagePath } = await import('./wardrobe.mjs');
  const { readAssetBuffer, mimeFromFilename } = await import('./storage.mjs');

  const lockKey = `${id}:${itemId}`;
  if (veoInflightItems.has(lockKey)) {
    return err(res, '当前已有 360° 环拍正在生成中，请稍候', 409);
  }

  let refBuf = null;
  let refMime = 'image/jpeg';
  const localRef = resolveWardrobeImagePath(id, item.tryon_image_path)
    || resolveWardrobeImagePath(id, item.source_image_path);
  if (localRef) {
    refBuf = readFileSync(localRef);
    refMime = mimeFromFilename(localRef);
  } else {
    const remoteRef = item.tryon_public_url || item.source_public_url;
    if (remoteRef) {
      try {
        const asset = await readAssetBuffer(remoteRef);
        if (asset?.buffer?.length >= 64) {
          refBuf = asset.buffer;
          refMime = asset.contentType || 'image/jpeg';
        }
      } catch { /* ignore remote fallback failure */ }
    }
  }
  if (!refBuf || refBuf.length < 64) {
    return err(res, '请先生成试穿照或上传商品图，再生成 360° 环拍', 400);
  }

  veoInflightItems.add(lockKey);
  try {
    const customPrompt = typeof req.body?.prompt === 'string' && req.body.prompt.trim()
      ? req.body.prompt.trim().slice(0, 600)
      : buildTurntablePrompt(item, c);
    const aspectRatio = ['9:16', '16:9', '1:1'].includes(req.body?.aspect_ratio)
      ? req.body.aspect_ratio
      : '9:16';
    const durationSeconds = [4, 6, 8].includes(Number(req.body?.duration_seconds))
      ? Number(req.body.duration_seconds)
      : 6;

    const gen = await generateVeoTurntableVideo(refBuf, refMime, customPrompt, {
      aspectRatio,
      durationSeconds,
    });
    const saved = await saveWardrobeTurntableVideo(id, item, gen.buffer);
    return ok(res, {
      item: saved.item,
      model: gen.model,
      turntable_url: saved.publicUrl || `/api/companions/${id}/wardrobe/${itemId}/asset?kind=turntable&t=${Date.now()}`,
    });
  } catch (e) {
    log('error', `[API] wardrobe turntable-veo failed companion=${id} item=${itemId}: ${e.message}`);
    return err(res, e.message || 'Veo 360° 环拍生成失败', 500);
  } finally {
    veoInflightItems.delete(lockKey);
  }
});

// POST /api/companions/:id/wardrobe/:itemId/turntable-upload
router.post('/companions/:id/wardrobe/:itemId/turntable-upload', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const itemId = intId(req.params.itemId); if (!itemId) return err(res, 'itemId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const item = getWardrobeItem(id, itemId);
  if (!item) return err(res, '衣橱单品不存在', 404);
  if (!Buffer.isBuffer(req.body) || req.body.length < 1024) {
    return err(res, '请上传 MP4 / WebM 视频文件', 400);
  }
  try {
    const { saveWardrobeTurntableVideo } = await import('./wardrobe_3d.mjs');
    const saved = await saveWardrobeTurntableVideo(id, item, req.body);
    return ok(res, {
      item: saved.item,
      turntable_url: saved.publicUrl || `/api/companions/${id}/wardrobe/${itemId}/asset?kind=turntable&t=${Date.now()}`,
    });
  } catch (e) {
    return err(res, e.message || '上传 360° 视频失败', 400);
  }
});

// POST /api/companions/:id/wardrobe/:itemId/model-3d
router.post('/companions/:id/wardrobe/:itemId/model-3d', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const itemId = intId(req.params.itemId); if (!itemId) return err(res, 'itemId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const item = getWardrobeItem(id, itemId);
  if (!item) return err(res, '衣橱单品不存在', 404);
  if (!Buffer.isBuffer(req.body) || req.body.length < 64) {
    return err(res, '请上传标准 3DGS (.splat) 或 glTF 2.0 (.glb) 3D 模型文件', 400);
  }
  try {
    const { saveWardrobe3dModel } = await import('./wardrobe_3d.mjs');
    let filename = '';
    try { filename = decodeURIComponent(String(req.get('x-file-name') || '')); } catch { filename = String(req.get('x-file-name') || ''); }
    const saved = await saveWardrobe3dModel(id, item, req.body, { filename });
    return ok(res, {
      item: saved.item,
      model_format: saved.ext,
      model_3d_url: saved.publicUrl || `/api/companions/${id}/wardrobe/${itemId}/asset?kind=model3d&t=${Date.now()}`,
    });
  } catch (e) {
    return err(res, e.message || '上传 3D 模型失败', 400);
  }
});

// DELETE /api/companions/:id/wardrobe/:itemId/3d-asset?kind=turntable|model3d
router.delete('/companions/:id/wardrobe/:itemId/3d-asset', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const itemId = intId(req.params.itemId); if (!itemId) return err(res, 'itemId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const item = getWardrobeItem(id, itemId);
  if (!item) return err(res, '衣橱单品不存在', 404);
  const kind = req.query.kind === 'model3d' ? 'model3d' : req.query.kind === 'turntable' ? 'turntable' : '';
  if (!kind) return err(res, 'kind 参数仅支持 turntable 或 model3d', 400);
  const { clearWardrobe3dAsset } = await import('./wardrobe_3d.mjs');
  const updated = await clearWardrobe3dAsset(id, item, kind);
  return ok(res, { item: updated });
});

// GET /api/companions/:id/wardrobe/:itemId/asset?kind=turntable|model3d
router.get('/companions/:id/wardrobe/:itemId/asset', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const itemId = intId(req.params.itemId); if (!itemId) return err(res, 'itemId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const item = getWardrobeItem(id, itemId);
  if (!item) return err(res, '衣橱单品不存在', 404);
  const kind = req.query.kind === 'model3d' ? 'model3d' : req.query.kind === 'turntable' ? 'turntable' : '';
  if (!kind) return err(res, 'kind 参数仅支持 turntable 或 model3d', 400);

  const rawPath = kind === 'model3d' ? item.model_3d_path : item.turntable_video_path;
  const pubUrl = kind === 'model3d' ? item.model_3d_public_url : item.turntable_public_url;
  const { resolveWardrobeImagePath } = await import('./wardrobe.mjs');
  const { readAssetBuffer, mimeFromFilename } = await import('./storage.mjs');

  const safePath = rawPath ? resolveWardrobeImagePath(id, rawPath) : null;
  if (safePath) {
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Content-Type', mimeFromFilename(safePath));
    return res.sendFile(path.basename(safePath), { root: path.dirname(safePath) });
  }

  const r2Fallback = rawPath ? `r2://companions/${id}/wardrobe/${path.basename(rawPath)}` : '';
  const targetRef = pubUrl || r2Fallback;
  if (!targetRef) return err(res, '3D 资产不存在', 404);

  try {
    const asset = await readAssetBuffer(targetRef);
    if (!asset?.buffer?.length) return err(res, '3D 资产不存在', 404);
    const buf = asset.buffer;
    const ct = kind === 'model3d'
      ? mimeFromFilename(rawPath || pubUrl || 'a.glb')
      : (asset.contentType?.startsWith('video/') ? asset.contentType : mimeFromFilename(rawPath || pubUrl || 'a.mp4'));
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', ct);
    const rangeHdr = String(req.headers.range || '');
    const m = rangeHdr.match(/^bytes=(\d+)-(\d*)$/i);
    if (m) {
      const start = Math.min(Number(m[1]), Math.max(0, buf.length - 1));
      const end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${buf.length}`);
      res.setHeader('Content-Length', String(end - start + 1));
      return res.send(buf.subarray(start, end + 1));
    }
    res.setHeader('Content-Length', String(buf.length));
    return res.send(buf);
  } catch {
    return err(res, '3D 资产读取失败', 404);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 三层相处框架：相处底盘（presence_mode）+ 可结算约会剧场 + 赛博合影
// ─────────────────────────────────────────────────────────────────────────────

// PUT /api/companions/:id/presence-mode
router.put('/companions/:id/presence-mode', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const rawMode = String(req.body?.presence_mode || '').trim().toLowerCase();
  const { PRESENCE_MODES, setCompanionPresenceMode } = await import('./date_mode.mjs');
  if (!PRESENCE_MODES.includes(rawMode)) {
    return err(res, `presence_mode 必须为 ${PRESENCE_MODES.join(' / ')}`, 400);
  }
  const mode = setCompanionPresenceMode(id, rawMode);
  log('info', `[API] presence_mode updated companion=${id} mode=${mode}`);
  return ok(res, { presence_mode: mode });
});

// GET /api/companions/:id/date-mode
router.get('/companions/:id/date-mode', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const { getDateModeOverview } = await import('./date_mode.mjs');
  return ok(res, getDateModeOverview(id));
});

// POST /api/companions/:id/date-mode/start
router.post('/companions/:id/date-mode/start', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const { startDateSession } = await import('./date_mode.mjs');
    const session = startDateSession(id, {
      activityType: req.body?.activity_type || 'custom',
      title: req.body?.title || '',
      scene: req.body?.scene || '',
    });
    log('info', `[API] date session started companion=${id} session=#${session.id} type=${session.activity_type}`);
    return ok(res, { session }, 201);
  } catch (e) {
    log('error', `[API] date session start failed companion=${id}: ${e.message}`);
    return err(res, e.message || '开启约会剧场失败', 500);
  }
});

// POST /api/companions/:id/date-mode/end
router.post('/api/companions/:id/date-mode/end', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const { settleDateSession } = await import('./date_mode.mjs');
    const result = await settleDateSession(id, {
      sessionId: req.body?.session_id ? intId(req.body.session_id) : null,
      userNote: typeof req.body?.note === 'string' ? req.body.note : '',
    });
    if (!result.settled) return err(res, '当前没有进行中的约会剧场', 404);
    log('info', `[API] date session settled companion=${id} session=#${result.session?.id} loops=${result.resolvedLoops.length}`);
    return ok(res, result);
  } catch (e) {
    log('error', `[API] date session end failed companion=${id}: ${e.message}`);
    return err(res, e.message || '结束约会结算失败', 500);
  }
});

async function runWebDatePhoto(companion, session, options) {
  const { runAlbumPhotoJob } = await import('./photo_album.mjs');
  const { generateDatePhoto } = await import('./date_mode.mjs');
  const { result } = await runAlbumPhotoJob({
    companionId: companion.id, sourceChannel: 'web', autoSend: false, kind: 'date_photo',
    poseId: options.poseId, expressionId: options.expressionId, activity: session?.title || '约会合影',
    aspect: options.sceneImageBuffer ? '1:1' : '3:4',
    generate: () => generateDatePhoto(companion, session, options),
  });
  return result;
}

// POST /api/companions/:id/date-mode/photo
router.post('/companions/:id/date-mode/photo', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const { getFreshActiveDateSession } = await import('./date_mode.mjs');
    const session = getFreshActiveDateSession(id);
    if (!session) return err(res, '请先开启约会剧场再拍约会打卡照', 400);
    const poseId = typeof req.body?.pose_id === 'string' && req.body.pose_id.trim() ? req.body.pose_id.trim() : null;
    const expressionId = typeof req.body?.expression_id === 'string' && req.body.expression_id.trim() ? req.body.expression_id.trim() : null;
    const out = await runWebDatePhoto(c, session, {
      mode: 'date_scene',
      includeUser: req.body?.include_user !== false,
      userText: typeof req.body?.note === 'string' ? req.body.note : '',
      poseId,
      expressionId,
    });
    if (!out.ok) return err(res, out.error || '约会打卡照生成失败', 500);
    return ok(res, {
      image_url: out.imageUrl,
      public_url: out.publicUrl || null,
      file_name: out.fileName,
      used_multi_ref: out.usedMultiRef,
      has_user_ref: out.hasUserRef,
    });
  } catch (e) {
    log('error', `[API] date photo failed companion=${id}: ${e.message}`);
    return err(res, e.message || '约会打卡照生成失败', 500);
  }
});

// POST /api/companions/:id/date-mode/cyber-photo
router.post('/companions/:id/date-mode/cyber-photo', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const rawImage = typeof req.body?.image === 'string' ? req.body.image.trim() : '';
  const match = rawImage.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return err(res, '请上传有效的图片（JPG / PNG / WebP）', 400);
  const sceneBuf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (!sceneBuf.length || sceneBuf.length > 8 * 1024 * 1024) {
    return err(res, '环境照大小需在 8MB 以内', 400);
  }
  try {
    const { getFreshActiveDateSession } = await import('./date_mode.mjs');
    const session = getFreshActiveDateSession(id);
    const poseId = typeof req.body?.pose_id === 'string' && req.body.pose_id.trim() ? req.body.pose_id.trim() : null;
    const expressionId = typeof req.body?.expression_id === 'string' && req.body.expression_id.trim() ? req.body.expression_id.trim() : null;
    const out = await runWebDatePhoto(c, session, {
      mode: 'cyber_group',
      sceneImageBuffer: sceneBuf,
      sceneMime: match[1].toLowerCase(),
      includeUser: req.body?.include_user !== false,
      userText: typeof req.body?.note === 'string' ? req.body.note : '',
      poseId,
      expressionId,
    });
    if (!out.ok) return err(res, out.error || '赛博合影生成失败', 500);
    return ok(res, {
      image_url: out.imageUrl,
      public_url: out.publicUrl || null,
      file_name: out.fileName,
      used_multi_ref: out.usedMultiRef,
      has_user_ref: out.hasUserRef,
    });
  } catch (e) {
    log('error', `[API] cyber photo failed companion=${id}: ${e.message}`);
    return err(res, e.message || '赛博合影生成失败', 500);
  }
});

// GET /api/companions/:id/date-mode/image/:fname
router.get('/companions/:id/date-mode/image/:fname', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const { resolveDateImagePath } = await import('./date_mode.mjs');
  const safePath = resolveDateImagePath(id, req.params.fname);
  res.setHeader('Cache-Control', 'no-cache');
  if (safePath) return res.sendFile(path.basename(safePath), { root: path.dirname(safePath) });
  const base = path.basename(String(req.params.fname || ''));
  if (/^[a-zA-Z0-9._-]+$/.test(base)) {
    try {
      const { isR2Configured, readAssetBuffer } = await import('./storage.mjs');
      if (isR2Configured()) {
        const asset = await readAssetBuffer(`r2://companions/${id}/dates/${base}`);
        if (asset?.buffer?.length) {
          res.setHeader('Content-Type', asset.contentType || 'image/png');
          return res.send(asset.buffer);
        }
      }
    } catch { /* fall through */ }
  }
  return err(res, '图片不存在', 404);
});

// ─────────────────────────────────────────────────────────────────────────────
// 苏晴网页相册（Phase 2：时间轴 / 分类筛选 / 原图下载 / 同步清理 / 早期旧照纳管）
// ─────────────────────────────────────────────────────────────────────────────

const ALBUM_CATEGORIES = new Set(['all', 'selfie', 'wardrobe', 'scenery', 'date', 'legacy']);

// GET /api/companions/:id/album
router.get('/companions/:id/album', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;

  const rawCat = typeof req.query.category === 'string' ? req.query.category.trim().toLowerCase() : 'all';
  const category = ALBUM_CATEGORIES.has(rawCat) ? rawCat : 'all';
  const limit = Math.min(Math.max(Math.trunc(Number(req.query.limit) || 60), 1), 120);
  const offset = Math.max(Math.trunc(Number(req.query.offset) || 0), 0);

  const page = listAlbumPhotosPage({ companionId: id, category, limit, offset });
  const { classifyAlbumCategory, scanLegacyGeneratedPhotos } = await import('./photo_album.mjs');
  const { listPoses, listExpressions } = await import('./pose_outfit_library.mjs');
  const { isR2Configured } = await import('./storage.mjs');

  const poseLabels = new Map(listPoses().map(p => [p.id, p.label]));
  const exprLabels = new Map(listExpressions().map(e => [e.id, e.label]));
  const legacyScan = scanLegacyGeneratedPhotos(id);

  const items = page.items.map(row => ({
    id: row.id,
    kind: row.kind,
    category: classifyAlbumCategory(row),
    is_legacy: String(row.request_id || '').startsWith('legacy:'),
    source_channel: row.source_channel,
    generation_status: row.generation_status,
    degraded_reason: row.degraded_reason || null,
    pose_id: row.pose_id || null,
    pose_label: row.pose_id ? (poseLabels.get(row.pose_id) || row.pose_id) : null,
    expression_id: row.expression_id || null,
    expression_label: row.expression_id ? (exprLabels.get(row.expression_id) || row.expression_id) : null,
    shot_mode: row.shot_mode || null,
    aspect: row.aspect || null,
    activity: row.activity || null,
    caption: row.caption || null,
    width: row.width || null,
    height: row.height || null,
    created_at: row.created_at,
    ready_at: row.ready_at || null,
    delivered_count: Number(row.delivered_count) || 0,
    last_delivered_at: row.last_delivered_at || null,
    has_r2: Boolean(row.r2_key),
    public_url: row.public_url || null,
    image_url: `/api/companions/${id}/album/${encodeURIComponent(row.id)}/image`,
    download_url: `/api/companions/${id}/album/${encodeURIComponent(row.id)}/image?download=1`,
  }));

  return ok(res, {
    companion: {
      id: c.id,
      name: c.name || '苏晴',
      avatar_url: c.avatar_url || null,
    },
    items,
    total: page.total,
    has_more: page.hasMore,
    counts: page.counts,
    legacy_status: {
      total_files: legacyScan.totalFiles,
      unimported_count: legacyScan.unimportedCount,
      missing_r2_count: legacyScan.missingR2Count,
    },
    r2_configured: isR2Configured(),
  });
});

// GET /api/companions/:id/album/:photoId/image
router.get('/companions/:id/album/:photoId/image', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const photoId = typeof req.params.photoId === 'string' ? req.params.photoId.trim() : '';
  if (!photoId || photoId.length > 128) return err(res, 'photoId 无效');

  const photo = getAlbumPhotoForCompanion(id, photoId);
  if (!photo) return err(res, '照片不存在', 404);

  const { readAlbumPhotoBuffer } = await import('./photo_album.mjs');
  let asset;
  try {
    asset = await readAlbumPhotoBuffer(photo);
  } catch (e) {
    log('warn', `[API] album image read failed companion=${id} photo=${photoId}: ${e.message}`);
    return err(res, '图片读取失败', 502);
  }
  if (!asset?.buffer?.length) return err(res, '原图文件不存在', 404);

  res.setHeader('Content-Type', asset.contentType || 'image/png');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  if (req.query.download === '1' || req.query.download === 'true') {
    const ymd = shanghaiDateKey(new Date(photo.created_at || Date.now()));
    const extMatch = String(asset.fileName || '').match(/\.(png|jpe?g|webp|gif)$/i);
    const ext = extMatch
      ? extMatch[1].toLowerCase()
      : (asset.contentType === 'image/jpeg' ? 'jpg' : asset.contentType === 'image/webp' ? 'webp' : 'png');
    const shortId = photo.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'photo';
    const downloadName = `suqing_${ymd}_${shortId}.${ext}`;
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
  }
  return res.send(asset.buffer);
});

// POST /api/companions/:id/album/batch-delete
router.post('/companions/:id/album/batch-delete', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const rawIds = Array.isArray(req.body?.photo_ids) ? req.body.photo_ids : [];
  const photoIds = [...new Set(rawIds
    .map(v => (typeof v === 'string' ? v.trim() : ''))
    .filter(v => v && v.length <= 128))];
  if (!photoIds.length) return err(res, '请至少选择 1 张照片再删除', 400);

  const { ALBUM_BATCH_DELETE_MAX, deleteAlbumPhotosBatchWithAssets } = await import('./photo_album.mjs');
  if (photoIds.length > ALBUM_BATCH_DELETE_MAX) {
    return err(res, `单次最多批量删除 ${ALBUM_BATCH_DELETE_MAX} 张照片，请分批提交`, 400);
  }
  const out = await deleteAlbumPhotosBatchWithAssets(id, photoIds);
  log('info', `[API] album batch delete companion=${id} deleted=${out.deletedCount} partial=${out.cleanupPartial}`);
  return ok(res, {
    deleted_count: out.deletedCount,
    deleted_ids: out.deletedIds,
    failed_local_count: out.failedLocalCount,
    failed_r2_count: out.failedR2Count,
    preserved_shared_count: out.preservedSharedCount,
    cleanup_partial: out.cleanupPartial,
  });
});

// POST /api/companions/:id/album/import-legacy
router.post('/companions/:id/album/import-legacy', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;

  const { importLegacyGeneratedPhotos } = await import('./photo_album.mjs');
  const out = await importLegacyGeneratedPhotos(id, { uploadToR2: true });
  log('info', `[API] album import legacy companion=${id} scanned=${out.scanned} imported=${out.imported} backfilled=${out.backfilled} r2=${out.r2Uploaded}`);
  return ok(res, {
    scanned: out.scanned,
    imported: out.imported,
    backfilled: out.backfilled,
    skipped: out.skipped,
    failed: out.failed,
    r2_uploaded: out.r2Uploaded,
  });
});

// DELETE /api/companions/:id/album/:photoId
router.delete('/companions/:id/album/:photoId', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const photoId = typeof req.params.photoId === 'string' ? req.params.photoId.trim() : '';
  if (!photoId || photoId.length > 128) return err(res, 'photoId 无效');

  const { deleteAlbumPhotoWithAssets } = await import('./photo_album.mjs');
  const out = await deleteAlbumPhotoWithAssets(id, photoId);
  if (!out) return err(res, '照片不存在', 404);
  log('info', `[API] album photo deleted companion=${id} photo=${photoId} local=${out.localStatus} r2=${out.r2Status}`);
  return ok(res, {
    deleted: true,
    photo_id: photoId,
    deleted_local: out.deletedLocal,
    deleted_r2: out.deletedR2,
    local_status: out.localStatus,
    r2_status: out.r2Status,
    cleanup_partial: out.cleanupPartial,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 图片反应记忆
// ─────────────────────────────────────────────────────────────────────────────

// POST /api/companions/:id/image-reaction
router.post('/companions/:id/image-reaction', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const imageUrl = typeof req.body?.image_url === 'string' ? req.body.image_url.trim() : '';
  const imageDescription = typeof req.body?.image_description === 'string' ? req.body.image_description.trim() : '';
  const userMessage = typeof req.body?.user_message === 'string' ? req.body.user_message.trim() : '';
  if (!imageDescription) return err(res, '缺少 image_description');

  const extracted = extractImageMemories(imageDescription, userMessage);
  const memoriesToSave = extracted.map(m => ({
    companionId: id,
    userId: c.user_id,
    memoryType: m.memory_type,
    content: m.content,
    importance: Math.min(Math.max(Number(m.importance) || 5, 1), 10),
  }));

  if (memoriesToSave.length > 0) saveMemories(memoriesToSave);
  const reactionText = buildImageReactionText(extracted, imageDescription);
  saveImageReaction({
    companionId: id,
    imageUrl,
    imageDescription,
    userMessage,
    reactionText,
    memories: extracted,
  });

  log('info', `[API] 图片反应记忆 companion=${id} memories=${extracted.length}`);
  return res.status(201).json({
    success: true,
    reaction_text: reactionText,
    memories_added: extracted,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 节日/纪念日提醒
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/reminders
router.get('/companions/:id/reminders', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const reminders = getReminders(id, req.query.limit);
  return ok(res, { companion_id: id, total: reminders.length, reminders });
});

// GET /api/companions/:id/reminders/due
router.get('/companions/:id/reminders/due', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const today = typeof req.query.date === 'string' ? req.query.date.trim() : shanghaiDateKey();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) return err(res, 'date 必须是 YYYY-MM-DD');
  const reminders = getDueReminders(id, today);
  return ok(res, {
    companion_id: id,
    date: today,
    total: reminders.length,
    reminders,
  });
});

// POST /api/companions/:id/reminders
router.post('/companions/:id/reminders', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const reminder = createReminder(id, req.body || {});
    log('info', `[API] 新增提醒 companion=${id} reminder=${reminder.id}`);
    return ok(res, reminder, 201);
  } catch (e) {
    if (e.code === 'VALIDATION') return err(res, e.message);
    log('error', `[API] createReminder: ${e.message}`);
    return err(res, '服务器内部错误', 500);
  }
});

// PUT /api/companions/:id/reminders/:rid
router.put('/companions/:id/reminders/:rid', requireAuth, (req, res) => {
  const id  = intId(req.params.id);  if (!id)  return err(res, 'id 无效');
  const rid = intId(req.params.rid); if (!rid) return err(res, 'reminder id 无效');
  const c   = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const reminder = updateReminder(id, rid, req.body || {});
    return ok(res, reminder);
  } catch (e) {
    if (e.code === 'NOT_FOUND') return err(res, e.message, 404);
    if (e.code === 'VALIDATION') return err(res, e.message);
    log('error', `[API] updateReminder: ${e.message}`);
    return err(res, '服务器内部错误', 500);
  }
});

// DELETE /api/companions/:id/reminders/:rid
router.delete('/companions/:id/reminders/:rid', requireAuth, (req, res) => {
  const id  = intId(req.params.id);  if (!id)  return err(res, 'id 无效');
  const rid = intId(req.params.rid); if (!rid) return err(res, 'reminder id 无效');
  const c   = requireOwnedCompanion(req, res, id); if (!c) return;
  const deleted = deleteReminder(id, rid);
  if (!deleted) return err(res, 'reminder 不存在', 404);
  return ok(res, { companion_id: id, reminder_id: rid, deleted: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// 长期记忆 v2（Memory Control Panel）
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/memories
// query: layer, status (default 'active'), q, limit, offset
router.get('/companions/:id/memories', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const layer  = req.query.layer  || null;
  const status = req.query.status || 'active';
  const q      = req.query.q     || null;
  const limit  = Math.min(Number(req.query.limit)  || 50, 200);
  const offset = Math.max(Number(req.query.offset) || 0,  0);
  if (layer  && !MEMORY_LAYERS.includes(layer))   return err(res, `layer 必须是：${MEMORY_LAYERS.join('/')}`);
  if (status && !['all', ...MEMORY_STATUSES].includes(status)) return err(res, `status 必须是：all/${MEMORY_STATUSES.join('/')}`);
  const effectiveStatus = status === 'all' ? null : status;
  const result = getMemoriesV2(id, { layer, status: effectiveStatus, q, limit, offset });
  return ok(res, result);
});

// POST /api/companions/:id/memories — 手动添加
router.post('/companions/:id/memories', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const { content, memory_subject = 'user', memory_layer, memory_type, memory_weight, memory_source = 'user', importance = 5 } = req.body || {};
  if (!content) return err(res, '缺少 content');
  if (!MEMORY_SUBJECTS.has(memory_subject)) return err(res, 'memory_subject 无效');
  const layer  = normalizeMemoryLayer(memory_layer || memory_type || 'event');
  const weight = normalizeMemoryWeight(memory_weight ?? 3);
  const types  = ['fact','preference','event','emotion','image','daily_summary','weekly_summary','monthly_summary'];
  const legacyType = types.includes(memory_type) ? memory_type : 'fact';
  const source = MEMORY_SOURCES.includes(memory_source) ? memory_source : 'user';
  const memoryId = saveMemory({ companionId: id, userId: c.user_id, memoryType: legacyType, content, importance,
    memoryLayer: layer, memoryWeight: weight, memorySource: source, memoryOrigin: 'manual', memorySubject: memory_subject });
  if (!memoryId) return err(res, '记忆未保存：内容为空或包含不可存储的敏感信息');
  const db = getDb();
  const row = db.prepare('SELECT * FROM companion_memories WHERE id=? AND companion_id=?').get(memoryId, id);
  indexMemory(row.id, id, c.user_id).catch(e => log('warn', e.message));
  log('info', `[API] 手动添加记忆 companion=${id} layer=${layer}`);
  // 首次记忆保存成就（静默）
  tryAchievement(id, 'first_memory_saved');
  // 轻量事件图谱（静默）
  // 传入 memory_layer meta 作为快速短路；memoryId 存在时 processMemoryForGraph
  // 还会再做一次 DB 查询校验 sensitive_flag / do_not_mention
  try {
    if (row.memory_subject === 'user') processMemoryForGraph(id, row.content, row.id, { memory_layer: layer });
  } catch { /* 非阻塞 */ }
  return ok(res, { companion_id: id, memory_id: row.id, memory_layer: layer, content: row.content, memory_weight: weight }, 201);
});

// PUT /api/companions/:id/memories/:memoryId — 编辑内容 / 属性
router.put('/companions/:id/memories/:memoryId', requireAuth, (req, res) => {
  const id  = intId(req.params.id);       if (!id)  return err(res, 'id 无效');
  const mid = intId(req.params.memoryId); if (!mid) return err(res, 'memory id 无效');
  const c   = requireOwnedCompanion(req, res, id); if (!c) return;
  const allowed = ['content', 'memory_layer', 'memory_weight', 'importance', 'memory_source', 'memory_subject'];
  if (req.body?.memory_subject !== undefined && !MEMORY_SUBJECTS.has(req.body.memory_subject)) return err(res, 'memory_subject 无效');
  const body = req.body || {};
  const fields = {};
  for (const key of allowed) {
    if (body[key] !== undefined) {
      if (key === 'memory_layer')  fields[key] = normalizeMemoryLayer(body[key]);
      else if (key === 'memory_weight') fields[key] = normalizeMemoryWeight(body[key]);
      else fields[key] = body[key];
    }
  }
  if (Object.keys(fields).length === 0) return err(res, '无可更新字段');
  const updated = patchMemory(mid, id, fields, { manual: true });
  if (!updated) return err(res, '记忆未更新：记录不存在、内容为空或包含不可存储的敏感信息');
  indexMemory(updated.id, id, c.user_id).catch(e => log('warn', e.message));
  try {
    if (updated.memory_subject === 'user') processMemoryForGraph(id, updated.content, updated.id, updated);
  } catch { /* 非阻塞 */ }
  log('info', `[API] 更新记忆 companion=${id} mid=${mid}`);
  return ok(res, { updated: true, memory_id: mid, fields: Object.fromEntries(Object.keys(fields).map(key => [key, updated[key]])) });
});

// DELETE /api/companions/:id/memories/:memoryId — 软删除
router.delete('/companions/:id/memories/:memoryId', requireAuth, (req, res) => {
  const id  = intId(req.params.id);       if (!id)  return err(res, 'id 无效');
  const mid = intId(req.params.memoryId); if (!mid) return err(res, 'memory id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  softDeleteMemory(mid, id);
  log('info', `[API] 软删除记忆 companion=${id} mid=${mid}`);
  return ok(res, { deleted: true, memory_id: mid });
});

// DELETE /api/companions/:id/memories — 清空（软删除 active 状态）
router.delete('/companions/:id/memories', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const changes = softClearMemories(id, c.user_id);
  log('info', `[API] 软清空记忆 companion=${id} changes=${changes}`);
  return ok(res, { companion_id: id, cleared: true, changes });
});

// POST /api/companions/:id/memories/:memoryId/archive
router.post('/companions/:id/memories/:memoryId/archive', requireAuth, (req, res) => {
  const id  = intId(req.params.id);       if (!id)  return err(res, 'id 无效');
  const mid = intId(req.params.memoryId); if (!mid) return err(res, 'memory id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  archiveMemory(mid, id);
  return ok(res, { archived: true, memory_id: mid });
});

// POST /api/companions/:id/memories/:memoryId/pin
router.post('/companions/:id/memories/:memoryId/pin', requireAuth, (req, res) => {
  const id  = intId(req.params.id);       if (!id)  return err(res, 'id 无效');
  const mid = intId(req.params.memoryId); if (!mid) return err(res, 'memory id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  patchMemory(mid, id, { pinned: 1 });
  // 首次置顶记忆成就（静默）
  tryAchievement(id, 'first_pinned_memory');
  return ok(res, { pinned: true, memory_id: mid });
});

// POST /api/companions/:id/memories/:memoryId/unpin
router.post('/companions/:id/memories/:memoryId/unpin', requireAuth, (req, res) => {
  const id  = intId(req.params.id);       if (!id)  return err(res, 'id 无效');
  const mid = intId(req.params.memoryId); if (!mid) return err(res, 'memory id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  patchMemory(mid, id, { pinned: 0 });
  return ok(res, { pinned: false, memory_id: mid });
});

// POST /api/companions/:id/memories/:memoryId/lock
router.post('/companions/:id/memories/:memoryId/lock', requireAuth, (req, res) => {
  const id  = intId(req.params.id);       if (!id)  return err(res, 'id 无效');
  const mid = intId(req.params.memoryId); if (!mid) return err(res, 'memory id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  patchMemory(mid, id, { locked: 1 });
  return ok(res, { locked: true, memory_id: mid });
});

// POST /api/companions/:id/memories/:memoryId/unlock
router.post('/companions/:id/memories/:memoryId/unlock', requireAuth, (req, res) => {
  const id  = intId(req.params.id);       if (!id)  return err(res, 'id 无效');
  const mid = intId(req.params.memoryId); if (!mid) return err(res, 'memory id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  patchMemory(mid, id, { locked: 0 });
  return ok(res, { locked: false, memory_id: mid });
});

// POST /api/companions/:id/memories/:memoryId/do-not-mention
router.post('/companions/:id/memories/:memoryId/do-not-mention', requireAuth, (req, res) => {
  const id  = intId(req.params.id);       if (!id)  return err(res, 'id 无效');
  const mid = intId(req.params.memoryId); if (!mid) return err(res, 'memory id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const flag = req.body?.flag !== false ? 1 : 0;
  patchMemory(mid, id, { do_not_mention: flag });
  return ok(res, { do_not_mention: !!flag, memory_id: mid });
});

// ─────────────────────────────────────────────────────────────────────────────
// 用户画像
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/user-profile
router.get('/companions/:id/user-profile', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const profile = getUserProfile(c.user_id, id);
  return ok(res, profile || {});
});

// PUT /api/companions/:id/user-profile
router.put('/companions/:id/user-profile', requireAuth, (req, res) => {
  const id   = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c    = requireOwnedCompanion(req, res, id); if (!c) return;
  const data = req.body || {};
  if (Object.keys(data).length === 0) return err(res, '请求体为空');
  const profile = upsertUserProfile(c.user_id, id, data, { manual: true });
  log('info', `[API] 更新用户画像 companion=${id}`);
  return ok(res, profile);
});

// ─────────────────────────────────────────────────────────────────────────────
// 情绪趋势
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/emotion-trend?days=7
router.get('/companions/:id/emotion-trend', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 7));
  const points = getEmotionTrend(id, { days });
  return ok(res, { days, points });
});

// GET /api/companions/:id/diary?limit=30&offset=0&kind=daily|weekly
// 「她的日记」只读视图。日记由 plan_tasks 的每日/每周 cron 自动生成（src/diary.mjs）。
router.get('/companions/:id/diary', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const limit  = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 30));
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  const kind   = (req.query.kind === 'daily' || req.query.kind === 'weekly') ? req.query.kind : null;
  const entries = getDiaryEntries(id, { limit, offset, kind });
  const total   = countDiaryEntries(id, { kind });
  return ok(res, { total, limit, offset, kind: kind || 'all', entries });
});

// GET /api/me/capabilities  (v1.4.2)
// 给前端 dashboard/playground/diary 用的"哪些能力可用"轻量查询。
// 不暴露 key 任何片段，只返 boolean。
router.get('/me/capabilities', requireAuth, (_req, res) => {
  const tts = getTtsStatus();
  return ok(res, {
    tts:    !!tts.configured,
    voice_id: tts.voice_id || null,
    // 其它能力按需扩展（vision/asr/search 各自有专门状态接口，前端按需查）
  });
});

// GET /api/companions/:id/daily-thought  (v1.4.1)
// 返回「今天她想对你说的话」+ 实时算出的想念档（meter）
// 没有今日记录时，自愈触发一次生成（异步，不阻塞此次返回）。
router.get('/companions/:id/daily-thought', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;

  const tz = 'Asia/Shanghai';
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date());

  const thought = getDailyThought(id, today);
  const emotion = getEmotionStateWithDefaults(id);
  const missingLevel = getMissingLevel(emotion, c.last_user_reply_at);
  const recent = getRecentDailyThoughts(id, 7);

  // 自愈：今日还没有 thought 时（首次安装 / cron 没跑到 / 新建 companion），
  // 后台异步生成一次。当前请求仍按现状返回（thought 可能为 null）。
  if (!thought) {
    generateDailyThoughtForCompanion(id, { dateKey: today })
      .catch(e => log('warn', `[API] daily-thought 自愈生成失败 companion=${id}: ${e.message}`));
  }

  return ok(res, {
    today,
    thought: thought || null,
    missing: {
      level: missingLevel,
      label: getMissingLabel(missingLevel),
      dependency: emotion.dependency ?? 30,
      mood: emotion.mood || 'neutral',
    },
    recent_thoughts: recent,
  });
});

// POST /api/companions/:id/daily-thought/regenerate  (v1.4.1, dev/手动用)
// 强制生成今日的 thought（force=true 覆盖现有）。
router.post('/companions/:id/daily-thought/regenerate', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const r = await generateDailyThoughtForCompanion(id, { force: true });
    return ok(res, r);
  } catch (e) {
    return err(res, e.message || 'thought 生成失败', 500);
  }
});

// POST /api/companions/:id/tts-preview  (v1.4.0 Sprint 1)
// body: { text: string }    text 长度限 100 字符
// query: ?voice_id=...      可选覆盖（让 dashboard 试听任意音色）
// 返回：audio/mpeg 字节流 (mp3)。不返 SILK——浏览器试听用 mp3 简单。
// SILK 转码留给微信路径（Sprint 2 才接进 proactive）。
router.post('/companions/:id/tts-preview', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const text = String(req.body?.text || '').trim();
  if (!text) return err(res, '缺少 text');
  if (text.length > 100) return err(res, 'text 最长 100 字符');
  const voice_id = req.query.voice_id || c.voice_id || undefined; // 让 provider 自取默认
  const speed = c.voice_speed || 1.0;
  try {
    const { mp3 } = await synthesizeMp3Only(text, { voice_id, speed });
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', mp3.length);
    return res.status(200).end(mp3);
  } catch (e) {
    log('warn', `[API] tts-preview 失败 companion=${id}: ${e.message}`);
    return err(res, e.message || 'TTS 调用失败', 500);
  }
});

// POST /api/companions/:id/asr-transcribe  (v1.4.0 Sprint 2.5)
// body: { audio_base64: string, mime: 'audio/webm' | 'audio/ogg' | 'audio/mp4' | ... }
// → { ok: true, data: { text: '识别出的中文文本' } }
// 用于 playground 录音 → 识别 → 当普通文本继续走 playground-chat。
router.post('/companions/:id/asr-transcribe', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const b64 = String(req.body?.audio_base64 || '').trim();
  const mime = String(req.body?.mime || 'audio/webm').toLowerCase();
  if (!b64) return err(res, '缺少 audio_base64');
  let buf;
  try { buf = Buffer.from(b64, 'base64'); }
  catch { return err(res, 'audio_base64 解码失败'); }
  if (!buf.length || buf.length > 1.5 * 1024 * 1024) {
    return err(res, '音频过大或为空（≤1.5MB / ≤60s 建议）');
  }
  try {
    const text = await recognizeVoice(buf, mime);
    return ok(res, { text: (text || '').trim() });
  } catch (e) {
    log('warn', `[API] asr-transcribe 失败 companion=${id}: ${e.message}`);
    return err(res, e.message || 'ASR 调用失败', 500);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Prompt Debug Panel
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/prompt-debug
router.get('/companions/:id/prompt-debug', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;

  // 普通用户只能查看自己的 companion prompt（已由 requireOwnedCompanion 保证）
  try {
    const memories      = recallMemories(id, c.user_id, '', 10);
    const userProfile   = getUserProfileForRecall(c.user_id, id);
    const recentTurns   = getConversationContext(id, 6);
    const personaFacts  = getPersonaFacts(id);
    const preferences   = listPreferences(id);
    const dateKey       = shanghaiDateKey();
    const dailyRaw      = getDailySchedule(id, dateKey);
    const dailySchedule = dailyRaw ? { ...dailyRaw, date_key: dateKey } : null;

    const fullPrompt = buildSystemPrompt(c, {
      memories, userProfile, recentTurns, personaFacts, preferences, dailySchedule,
    });

    // Parse the full prompt into labeled sections for the debug UI
    const sections = parsePromptSections(fullPrompt);
    const safePrompt = redactSecretPatterns(fullPrompt);

    return ok(res, {
      sections,
      full_prompt: safePrompt,
      redacted: true,
      warning: '调试用途 — 包含角色设定和记忆摘要，请勿分享。',
    });
  } catch (e) {
    log('error', `[API] prompt-debug 失败 companion=${id}: ${e.message}`);
    return err(res, 'prompt-debug 生成失败', 500);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// State Inspector Panel (P0-17) — "她此刻记住的状态" 统一自查与干预 API
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/state-inspector
router.get('/companions/:id/state-inspector', requireAuth, async (req, res) => {
  noStore(res);
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;

  const db = getDb();
  const ctx = getBotContextForCompanion(id);
  const botId = ctx?.botId || c.bot_id;
  const wechatUserId = ctx?.wechatUserId || c.wechat_user_id
    || db.prepare('SELECT wechat_user_id FROM users WHERE id = ?').get(c.user_id)?.wechat_user_id
    || null;
  const win = (botId && wechatUserId)
    ? getContextTokenWindowStatus(botId, wechatUserId)
    : { open: false, expiresAt: null };

  const userProfileRaw = getUserProfile(c.user_id, id) || null;
  const userProfileRecall = getUserProfileForRecall(c.user_id, id) || null;
  const allLoops = listAllOpenLoops(id, 100);
  const shapingRows = listShaping(id);
  let activeDateSession;
  try {
    const { getFreshActiveDateSession } = await import('./date_mode.mjs');
    activeDateSession = getFreshActiveDateSession(id);
  } catch {
    activeDateSession = getActiveDateSession(id);
  }
  const dateKey = shanghaiDateKey();

  return ok(res, {
    companion: {
      id: c.id,
      name: c.name,
      relationship_stage: c.relationship_stage || computeRelationshipStage(c),
      current_mood: c.current_mood,
      affection_level: c.affection_level,
      chat_mode_active: c.chat_mode_active,
      safe_mode: Number(c.safe_mode || 0),
      silent_mode: Number(c.silent_mode || 0),
      presence_mode: c.presence_mode || 'together',
      proactive_daily_target: c.proactive_daily_target ?? null,
    },
    reminders: getReminders(id, 100),
    user_profile: {
      raw: userProfileRaw,
      for_recall: userProfileRecall,
      visible_to_prompt: Boolean(userProfileRecall),
    },
    open_loops: {
      all: allLoops,
      general: allLoops.filter(l => l.loop_kind !== 'her_promise'),
      her_promises: allLoops.filter(l => l.loop_kind === 'her_promise'),
    },
    shaping: shapingRows,
    preferences: listPreferences(id),
    persona_facts: getPersonaFacts(id),
    current_works: {
      active: getActiveCurrentWorks(id),
      recent: listRecentCurrentWorks(id, 20),
    },
    life_state: {
      active: getActiveLifeStates(id),
      recent: listRecentLifeStates(id, 20),
    },
    date_session: {
      active: activeDateSession,
      recent: listDateSessions(id, { limit: 5 }),
    },
    daily_schedule: {
      date_key: dateKey,
      ...(getDailySchedule(id, dateKey) || { items: [], mood_arc: null, mood_segments: null }),
    },
    arc_state: {
      ...getArcState(id),
      open_event: getOpenRelationshipEvent(id),
      recent_events: listRelationshipEvents(id, 10),
    },
    emotion_state: getEmotionStateWithDefaults(id),
    missed_messages: getUnconsumedMissed(id, 50),
    wechat_window: {
      open: win.open,
      expires_at: win.expiresAt,
      proactive_unanswered: Number(c.proactive_unanswered || 0),
    },
  });
});

// DELETE /api/companions/:id/shaping/:shapingId
router.delete('/companions/:id/shaping/:shapingId', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const shapingId = intId(req.params.shapingId); if (!shapingId) return err(res, 'shapingId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const changes = deleteShaping(id, shapingId);
  if (!changes) return err(res, '默契条目不存在', 404);
  return ok(res, { deleted: true, shaping_id: shapingId });
});

// DELETE /api/companions/:id/open-loops/:loopId
router.delete('/companions/:id/open-loops/:loopId', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const loopId = intId(req.params.loopId); if (!loopId) return err(res, 'loopId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const changes = deleteOpenLoopForCompanion(id, loopId);
  if (!changes) return err(res, '约定条目不存在', 404);
  return ok(res, { deleted: true, loop_id: loopId });
});

// PATCH /api/companions/:id/open-loops/:loopId
router.patch('/companions/:id/open-loops/:loopId', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const loopId = intId(req.params.loopId); if (!loopId) return err(res, 'loopId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const { status, title, due_at, resolved_text } = req.body || {};
  try {
    const updated = updateOpenLoopForCompanion(id, loopId, {
      status,
      title,
      dueAt: due_at,
      resolvedText: resolved_text,
    });
    if (!updated) return err(res, '约定条目不存在', 404);
    return ok(res, updated);
  } catch (e) {
    return err(res, e.message || '更新约定失败', 400);
  }
});

// DELETE /api/companions/:id/date-session/active
router.delete('/companions/:id/date-session/active', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const active = getActiveDateSession(id);
  if (!active) return ok(res, { ended: false, message: '当前没有进行中的约会' });
  settleDateSessionRow(id, active.id, {
    status: 'abandoned',
    endReason: 'manual_reset',
    summary: '在状态自查面板手动结束',
  });
  return ok(res, { ended: true, session_id: active.id });
});

// POST /api/companions/:id/current-works/:workId/retire
router.post('/companions/:id/current-works/:workId/retire', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const workId = intId(req.params.workId); if (!workId) return err(res, 'workId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const targetStatus = req.body?.status === 'dropped' ? 'dropped' : 'finished';
  const changes = retireCurrentWorkForCompanion(id, workId, targetStatus);
  if (!changes) return err(res, '在读/在追作品不存在', 404);
  return ok(res, { retired: true, work_id: workId, status: targetStatus });
});

// DELETE /api/companions/:id/life-state/:stateId
router.delete('/companions/:id/life-state/:stateId', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const stateId = intId(req.params.stateId); if (!stateId) return err(res, 'stateId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const changes = resolveLifeStateForCompanion(id, stateId);
  if (!changes) return err(res, '生理/状态记录不存在', 404);
  return ok(res, { resolved: true, state_id: stateId });
});

// POST /api/companions/:id/daily-schedule/regenerate
router.post('/companions/:id/daily-schedule/regenerate', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const result = await regenerateDailyScheduleForCompanion(id, shanghaiDateKey());
  return ok(res, result);
});

// DELETE /api/companions/:id/missed-messages
router.delete('/companions/:id/missed-messages', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  markMissedConsumed(id);
  return ok(res, { cleared: true, companion_id: id });
});

// POST /api/companions/:id/arc/reset
router.post('/companions/:id/arc/reset', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const result = resetArcForCompanion(id);
  return ok(res, result);
});

// GET /api/companions/:id/reasoning-debug — 仅调试可见的后台思考流（内存环形缓冲，不落盘不进会话框）
router.get('/companions/:id/reasoning-debug', requireAuth, (req, res) => {
  noStore(res);
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const limit = Math.max(1, Math.min(20, Number(req.query.limit) || 10));
  return ok(res, {
    capture_enabled: isReasoningCaptureEnabled(),
    primary: getActiveChatProvider(),
    aux: getActiveAuxChatProvider(),
    traces: getReasoningTraces(id, limit),
    warning: '仅内存调试可见，绝不发送至聊天消息或写入对话历史。',
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Phase 2: 轻量插件管理 & 不定时自主冲浪见闻
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/plugins
router.get('/companions/:id/plugins', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  return ok(res, {
    plugins: getCompanionPluginsStatus(id),
    surf_state: getSurfState(id),
  });
});

// PUT /api/companions/:id/plugins/:pluginId
router.put('/companions/:id/plugins/:pluginId', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const pluginId = String(req.params.pluginId || '').trim();
  if (!pluginId) return err(res, 'pluginId 不能为空');
  const { enabled, config } = req.body || {};
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    return err(res, 'enabled 必须为布尔值');
  }
  if (config !== undefined && (typeof config !== 'object' || config === null || Array.isArray(config))) {
    return err(res, 'config 必须为对象');
  }
  try {
    const saved = setCompanionPluginConfig(id, pluginId, { enabled, config });
    return ok(res, saved);
  } catch (e) {
    if (e.code === 'NOT_FOUND') return err(res, e.message, 404);
    if (e.code === 'VALIDATION_ERROR' || e.statusCode === 400) return err(res, e.message || '插件配置无效', 400);
    log('error', `[API] update plugin 失败 companion=${id} plugin=${pluginId}: ${e.message}`);
    return err(res, '保存插件配置失败', 500);
  }
});

// GET /api/companions/:id/feeds
router.get('/companions/:id/feeds', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const status = typeof req.query.status === 'string' && req.query.status.trim() ? req.query.status.trim() : null;
  const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 20));
  const includeExpired = req.query.include_expired === '1' || req.query.include_expired === 'true';
  return ok(res, {
    items: listCompanionFeedItems(id, { status, limit, includeExpired }),
    surf_state: getSurfState(id),
  });
});

// POST /api/companions/:id/feeds/refresh — 手动试跑一次指定或首个已启用的 Feed 插件
router.post('/companions/:id/feeds/refresh',
  requireAuth,
  rateLimit({ scope: 'feeds-refresh', maxPerWindow: 6, windowMs: 60_000, message: '刷新过于频繁，请稍后再试' }),
  async (req, res) => {
    const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
    const c  = requireOwnedCompanion(req, res, id); if (!c) return;
    const pluginId = typeof req.body?.plugin_id === 'string' && req.body.plugin_id.trim()
      ? req.body.plugin_id.trim()
      : null;
    const query = typeof req.body?.query === 'string' ? req.body.query.trim().slice(0, 60) : '';
    try {
      const result = await runManualSurfForCompanion(c, { pluginId, query });
      return ok(res, result);
    } catch (e) {
      if (e.code === 'NOT_FOUND') return err(res, e.message, 404);
      log('warn', `[API] feeds/refresh 失败 companion=${id}: ${e.message}`);
      return err(res, `冲浪刷新失败：${e.message}`, 502);
    }
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// Phase 3: public_mode 公域隔离 + 个人抖音工作台（Douyin Studio）
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/social/drafts
router.get('/companions/:id/social/drafts', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const gate = isPublicStudioAllowed(c);
  const status = typeof req.query.status === 'string' && req.query.status.trim() ? req.query.status.trim() : null;
  const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 20));
  return ok(res, {
    studio_allowed: gate.allowed,
    studio_lock_reason: gate.allowed ? null : (gate.message || gate.reason),
    ffmpeg: detectFfmpeg(),
    chibi_refs: getSocialChibiRefs(id),
    drafts: listSocialDrafts(id, { platform: 'douyin', status, limit }),
    reply_logs: listSocialReplyLogs(id, 15),
  });
});

// GET /api/companions/:id/social/chibi-refs — 读取抖音工作台 Q 版人物三视图配置
router.get('/companions/:id/social/chibi-refs', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  return ok(res, { chibi_refs: getSocialChibiRefs(id) });
});

// POST /api/companions/:id/social/chibi-refs/:role — 上传苏晴/本人 Q 版小人三视图（本地 + R2 双写）
router.post('/companions/:id/social/chibi-refs/:role',
  requireAuth,
  express.json({ limit: '10mb' }),
  async (req, res) => {
    const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
    const c  = requireOwnedCompanion(req, res, id); if (!c) return;
    const role = String(req.params.role || '').trim().toLowerCase();
    if (!CHIBI_REF_ROLES.includes(role)) return err(res, '仅支持 companion / user 角色三视图', 400);
    const rawImage = typeof req.body?.image === 'string' ? req.body.image.trim() : '';
    const match = rawImage.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match) return err(res, '请上传有效的图片（PNG / JPG / WebP）', 400);
    const buf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (!buf.length || buf.length > 8 * 1024 * 1024) return err(res, '三视图图片需在 8MB 以内', 400);
    try {
      const saved = await saveSocialChibiRef(id, role, buf, match[1].toLowerCase());
      return ok(res, { ref: saved, chibi_refs: getSocialChibiRefs(id) }, 201);
    } catch (e) {
      return err(res, e.message || '保存 Q 版三视图失败', e.code === 'BAD_INPUT' ? 400 : 500);
    }
  },
);

// DELETE /api/companions/:id/social/chibi-refs/:role — 清除 Q 版三视图
router.delete('/companions/:id/social/chibi-refs/:role', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const role = String(req.params.role || '').trim().toLowerCase();
  if (!CHIBI_REF_ROLES.includes(role)) return err(res, '仅支持 companion / user 角色三视图', 400);
  deleteSocialChibiRef(id, role);
  return ok(res, { deleted: true, chibi_refs: getSocialChibiRefs(id) });
});

// GET /api/companions/:id/social/chibi-refs/:role/image — 鉴权代理读取 Q 版三视图（R2 未配置或 CDN 异常兜底）
router.get('/companions/:id/social/chibi-refs/:role/image', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const role = String(req.params.role || '').trim().toLowerCase();
  if (!CHIBI_REF_ROLES.includes(role)) return err(res, '角色无效', 400);
  const loaded = await readSocialChibiRefBuffer(id, role);
  if (!loaded?.buffer?.length) return err(res, '尚未配置该 Q 版三视图', 404);
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.setHeader('Content-Type', loaded.mime || 'image/png');
  return res.send(loaded.buffer);
});

// POST /api/companions/:id/social/drafts/generate
router.post('/companions/:id/social/drafts/generate',
  requireAuth,
  rateLimit({ scope: 'social-draft-gen', maxPerWindow: 6, windowMs: 60_000, message: '草稿生成过于频繁，请稍后再试' }),
  async (req, res) => {
    const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
    const c  = requireOwnedCompanion(req, res, id); if (!c) return;
    const format = req.body?.format === 'voice_video' ? 'voice_video' : 'image_post';
    const topicHint = typeof req.body?.topic_hint === 'string' ? req.body.topic_hint.trim().slice(0, 120) : '';
    const sourceFeedId = req.body?.source_feed_id ? intId(req.body.source_feed_id) : null;
    try {
      const result = await generateDouyinDraft(c, { format, topicHint, sourceFeedId });
      return ok(res, result, 201);
    } catch (e) {
      if (e.code === 'FORBIDDEN') return err(res, e.message, 403);
      log('warn', `[API] social/drafts/generate 失败 companion=${id}: ${e.message}`);
      return err(res, e.message || '生成草稿失败', 502);
    }
  },
);

// POST /api/companions/:id/social/drafts/:draftId/render
router.post('/companions/:id/social/drafts/:draftId/render',
  requireAuth,
  rateLimit({ scope: 'social-draft-render', maxPerWindow: 4, windowMs: 60_000, message: '素材合成过于频繁，请稍后再试' }),
  async (req, res) => {
    const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
    const draftId = intId(req.params.draftId); if (!draftId) return err(res, 'draftId 无效');
    const c  = requireOwnedCompanion(req, res, id); if (!c) return;
    const draft = getSocialDraftById(draftId);
    if (!draft || Number(draft.companion_id) !== id) return err(res, '草稿不存在', 404);
    try {
      const result = await renderDouyinDraftAssets(c, draft);
      return ok(res, result);
    } catch (e) {
      if (e.code === 'FORBIDDEN') return err(res, e.message, 403);
      log('warn', `[API] social/drafts/render 失败 companion=${id} draft=${draftId}: ${e.message}`);
      return err(res, e.message || '素材合成失败', 500);
    }
  },
);

// POST /api/companions/:id/social/drafts/:draftId/mark-published
router.post('/companions/:id/social/drafts/:draftId/mark-published', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const draftId = intId(req.params.draftId); if (!draftId) return err(res, 'draftId 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const backflow = req.body?.backflow !== false;
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 120) : '';
  try {
    const result = markDraftPublishedWithBackflow(c, draftId, { backflow, note });
    return ok(res, result);
  } catch (e) {
    if (e.code === 'NOT_FOUND') return err(res, e.message, 404);
    return err(res, e.message || '标记发布失败', 500);
  }
});

// POST /api/companions/:id/social/drafts/:draftId/discard
router.post('/companions/:id/social/drafts/:draftId/discard', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const draftId = intId(req.params.draftId); if (!draftId) return err(res, 'draftId 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const draft = getSocialDraftById(draftId);
  if (!draft || Number(draft.companion_id) !== id) return err(res, '草稿不存在', 404);
  return ok(res, { draft: updateSocialDraft(draftId, { status: 'discarded' }) });
});

// GET /api/companions/:id/social/media/:draftId/:filename — 鉴权受控预览/下载合成的图片/配音/MP4
router.get('/companions/:id/social/media/:draftId/:filename', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const draftId = intId(req.params.draftId); if (!draftId) return err(res, 'draftId 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const safeName = path.basename(String(req.params.filename || ''));
  if (!/^[A-Za-z0-9_.-]+$/.test(safeName)) return err(res, '文件名无效', 400);
  const mediaDir = getStudioMediaDir(id, draftId);
  const fullPath = path.join(mediaDir, safeName);
  if (req.query?.download === '1') {
    res.setHeader('Content-Disposition', `attachment; filename="draft_${draftId}_${safeName}"`);
  }
  res.setHeader('Cache-Control', 'private, max-age=300');
  if (existsSync(fullPath)) {
    return res.sendFile(safeName, { root: mediaDir });
  }
  try {
    const { isR2Configured, readAssetBuffer } = await import('./storage.mjs');
    if (isR2Configured()) {
      const asset = await readAssetBuffer(`r2://${getStudioMediaR2Key(id, draftId, safeName)}`);
      if (asset?.buffer?.length) {
        res.setHeader('Content-Type', asset.contentType || 'application/octet-stream');
        return res.send(asset.buffer);
      }
    }
  } catch { /* fall through to 404 */ }
  return err(res, '文件不存在', 404);
});

// POST /api/companions/:id/social/reply-suggest
router.post('/companions/:id/social/reply-suggest',
  requireAuth,
  rateLimit({ scope: 'social-reply-suggest', maxPerWindow: 12, windowMs: 60_000, message: '拟稿过于频繁，请稍后再试' }),
  async (req, res) => {
    const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
    const c  = requireOwnedCompanion(req, res, id); if (!c) return;
    const inboundKind = req.body?.inbound_kind === 'dm' ? 'dm' : 'comment';
    const inboundText = typeof req.body?.inbound_text === 'string' ? req.body.inbound_text : '';
    const screenshotBase64 = typeof req.body?.screenshot_base64 === 'string' ? req.body.screenshot_base64 : '';
    const screenshotMime = typeof req.body?.screenshot_mime === 'string' ? req.body.screenshot_mime : 'image/jpeg';
    const draftId = req.body?.draft_id ? intId(req.body.draft_id) : null;
    try {
      const result = await suggestPublicReplies(c, {
        inboundKind,
        inboundText,
        screenshotBase64,
        screenshotMime,
        draftId,
      });
      return ok(res, result);
    } catch (e) {
      if (e.code === 'FORBIDDEN') return err(res, e.message, 403);
      if (e.code === 'BAD_INPUT') return err(res, e.message, 400);
      if (e.code === 'PAYLOAD_TOO_LARGE') return err(res, e.message, 413);
      log('warn', `[API] social/reply-suggest 失败 companion=${id}: ${e.message}`);
      return err(res, e.message || '生成候选回复失败', 502);
    }
  },
);

// POST /api/companions/:id/social/replies/:logId/backflow
router.post('/companions/:id/social/replies/:logId/backflow', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const logId = intId(req.params.logId); if (!logId) return err(res, 'logId 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const chosenReply = typeof req.body?.chosen_reply === 'string' ? req.body.chosen_reply.trim().slice(0, 300) : '';
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 120) : '';
  try {
    const result = recordSocialReplyBackflow(c, logId, { chosenReply, note });
    return ok(res, result);
  } catch (e) {
    if (e.code === 'NOT_FOUND') return err(res, e.message, 404);
    return err(res, e.message || '回流失败', 500);
  }
});

// ─── 路线 1：抖音 Sidecar 自主发稿 & 评论自动巡检回复 API ────────────────────

// GET /api/companions/:id/social/autonomy
router.get('/companions/:id/social/autonomy', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const gate = isPublicStudioAllowed(c);
  const sidecar = sanitizeSidecarConfigForClient(getDouyinSidecarConfig(id));
  return ok(res, {
    studio_allowed: gate.allowed,
    studio_lock_reason: gate.message || null,
    sidecar,
    state: getSocialAutonomyState(id),
    comment_logs: listSocialReplyLogs(id, 25),
  });
});

// PUT /api/companions/:id/social/autonomy
router.put('/companions/:id/social/autonomy', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const gate = isPublicStudioAllowed(c);
  if (!gate.allowed) return err(res, gate.message || '当前人设不允许开启公域自动运行', 403);
  try {
    const saved = saveDouyinSidecarConfig(id, {
      enabled: req.body?.enabled,
      config: req.body?.config && typeof req.body.config === 'object' ? req.body.config : req.body,
    });
    return ok(res, {
      sidecar: sanitizeSidecarConfigForClient(saved),
      state: getSocialAutonomyState(id),
    });
  } catch (e) {
    return err(res, e.message || '保存 Sidecar 配置失败', 400);
  }
});

// POST /api/companions/:id/social/sidecar/health
router.post('/companions/:id/social/sidecar/health', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const sidecar = getDouyinSidecarConfig(id);
  const health = await checkSidecarHealth(sidecar.config);
  return ok(res, health);
});

// POST /api/companions/:id/social/drafts/:draftId/publish-sidecar
router.post('/companions/:id/social/drafts/:draftId/publish-sidecar',
  requireAuth,
  rateLimit({ scope: 'social-sidecar-pub', maxPerWindow: 6, windowMs: 60_000, message: '推送过于频繁，请稍后再试' }),
  async (req, res) => {
    const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
    const draftId = intId(req.params.draftId); if (!draftId) return err(res, 'draftId 无效');
    const c  = requireOwnedCompanion(req, res, id); if (!c) return;
    try {
      const draftOnly = req.body?.draft_only;
      const result = await publishExistingDraftViaSidecar(c, draftId, { draftOnly });
      return ok(res, result);
    } catch (e) {
      if (e.code === 'FORBIDDEN') return err(res, e.message, 403);
      if (e.code === 'NOT_FOUND') return err(res, e.message, 404);
      if (e.code === 'NOT_CONFIGURED' || e.code === 'NO_MEDIA' || e.code === 'UNSUPPORTED_DRAFT_ONLY') return err(res, e.message, 400);
      return err(res, e.message || 'Sidecar 推送失败', 502);
    }
  },
);

// POST /api/companions/:id/social/autonomy/run-post — 立即试跑一次「自主构思并发布」
router.post('/companions/:id/social/autonomy/run-post',
  requireAuth,
  rateLimit({ scope: 'social-auto-post', maxPerWindow: 4, windowMs: 60_000, message: '自主发稿试跑过于频繁' }),
  async (req, res) => {
    const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
    const c  = requireOwnedCompanion(req, res, id); if (!c) return;
    try {
      const result = await runAutonomousDouyinPostForCompanion(c, { force: true });
      return ok(res, result);
    } catch (e) {
      if (e.code === 'FORBIDDEN') return err(res, e.message, 403);
      return err(res, e.message || '自主发稿试跑失败', 502);
    }
  },
);

// POST /api/companions/:id/social/autonomy/run-comments — 立即巡检并回复一次未回复评论
router.post('/companions/:id/social/autonomy/run-comments',
  requireAuth,
  rateLimit({ scope: 'social-auto-comments', maxPerWindow: 6, windowMs: 60_000, message: '评论巡检过于频繁' }),
  async (req, res) => {
    const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
    const c  = requireOwnedCompanion(req, res, id); if (!c) return;
    try {
      const limit = Number(req.body?.limit) || 6;
      const result = await runAutonomousCommentPatrolForCompanion(c, { force: true, limit });
      return ok(res, result);
    } catch (e) {
      if (e.code === 'FORBIDDEN') return err(res, e.message, 403);
      return err(res, e.message || '评论巡检失败', 502);
    }
  },
);

// POST /api/companions/:id/social/comments/:logId/send — 发送待批评论回复
router.post('/companions/:id/social/comments/:logId/send', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const logId = intId(req.params.logId); if (!logId) return err(res, 'logId 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const replyText = typeof req.body?.reply_text === 'string' ? req.body.reply_text : '';
    const result = await sendPendingCommentReply(c, logId, { replyText });
    return ok(res, result);
  } catch (e) {
    if (e.code === 'FORBIDDEN') return err(res, e.message, 403);
    if (e.code === 'NOT_FOUND') return err(res, e.message, 404);
    if (e.code === 'BAD_INPUT' || e.code === 'UNSUPPORTED') return err(res, e.message, 400);
    return err(res, e.message || '发送评论回复失败', 502);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 用户 AI 用量（自查）
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/me/ai-usage?days=7
router.get('/me/ai-usage', requireAuth, (req, res) => {
  noStore(res);
  const accountId = Number(req.authUser?.id);
  if (!accountId) return err(res, '缺少登录态', 401);
  const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 7));

  const history = getAccountUsageHistory(accountId, days);
  const totals = history.reduce((acc, row) => {
    acc.prompt_tokens     += row.prompt_tokens     || 0;
    acc.completion_tokens += row.completion_tokens || 0;
    acc.message_count     += row.message_count     || 0;
    return acc;
  }, { prompt_tokens: 0, completion_tokens: 0, message_count: 0 });

  const pricing = loadProviderPricing();
  const providerName = (process.env.CHAT_PROVIDER || 'unknown').toLowerCase();
  const { estimated_cost, currency } = estimateProviderCost({
    provider: providerName,
    model_type: 'chat',
    prompt_tokens: totals.prompt_tokens,
    completion_tokens: totals.completion_tokens,
  }, pricing);

  return ok(res, {
    days,
    totals: {
      prompt_tokens:     totals.prompt_tokens,
      completion_tokens: totals.completion_tokens,
      total_tokens:      totals.prompt_tokens + totals.completion_tokens,
      message_count:     totals.message_count,
      estimated_cost,
      currency,
    },
    by_day: history,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// P2A: Persona Export / Import
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/export
router.get('/companions/:id/export', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  try {
    const includeMemories = req.query.include_memories === '1';
    const payload = buildCompanionExport(id, { includeMemories });
    noStore(res);
    return ok(res, payload);
  } catch (e) {
    if (e.status === 404) return err(res, '角色不存在', 404);
    log('error', `[API] export 失败 companion=${id}: ${e.message}`);
    return err(res, '导出失败', 500);
  }
});

// POST /api/companions/import
router.post('/companions/import', requireAuth, async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object') return err(res, '请求体无效');

  // Size guard
  const rawSize = Buffer.byteLength(JSON.stringify(body));
  if (rawSize > MAX_IMPORT_BYTES) return err(res, `导入文件过大（最大 ${MAX_IMPORT_BYTES / 1024} KB）`, 413);

  const validation = validateCompanionImport(body);
  if (!validation.valid) return err(res, `导入格式无效: ${validation.error}`, 400);

  const accountId = req.authUser.id;

  // Resolve userId via wechat binding; fall back to using accountId as userId
  // (same pattern used by getCompanionByAccountId which joins c.user_id = wa.account_id)
  const binding = getWechatAccountByAccountId(accountId);
  const userId = binding
    ? (getDb().prepare('SELECT id FROM users WHERE wechat_user_id = ? LIMIT 1').get(binding.wechat_user_id)?.id ?? accountId)
    : accountId;

  const botId = binding?.bot_id || `imported_${accountId}_${Date.now()}`;

  try {
    const importMemories = req.query.include_memories === '1';
    const result = await importCompanionForUser(userId, accountId, botId, body, { importMemories });
    log('info', `[API] 导入角色 account=${accountId} new_companion=${result.companionId}`);
    return ok(res, { companion_id: result.companionId, quarantined_memories: result.quarantinedMemories ?? 0 });
  } catch (e) {
    log('error', `[API] import 失败 account=${accountId}: ${e.message}`);
    if (e.status === 400) return err(res, `导入格式无效: ${e.message}`, 400);
    return err(res, '导入失败', 500);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// P2A: Achievements / Milestones
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/achievements
router.get('/companions/:id/achievements', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const achievements = getCompanionAchievements(id);
  return ok(res, { achievements });
});

// ─────────────────────────────────────────────────────────────────────────────
// P2A: Event Graph
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/event-graph
router.get('/companions/:id/event-graph', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const options = {
    limit: parseInt(req.query.limit, 10) || 100,
    entityType: req.query.entity_type,
  };
  try {
    const graph = getCompanionEventGraph(id, options);
    return ok(res, graph);
  } catch (e) {
    log('error', `[API] event-graph 失败 companion=${id}: ${e.message}`);
    return err(res, '获取事件图谱失败', 500);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// v1.6 PR I: 3 个月模拟时间线 backfill
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/backfill-status
router.get('/companions/:id/backfill-status', requireAuth, async (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const { getCompanionBackfillStatus } = await import('./db.mjs');
  return ok(res, getCompanionBackfillStatus(id));
});

// POST /api/companions/:id/backfill-history
// Explicit fictional setting generation; never triggered by creation, binding or chat.
// body: { confirm_synthetic: true, days_back?, event_count?, force?, tier? }
router.post('/companions/:id/backfill-history',
  rateLimit({ scope: 'backfill-history', maxPerWindow: 10, windowMs: 24 * 60 * 60 * 1000, message: '每日最多生成 10 次' }),
  requireAdmin,
  async (req, res) => {
    const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
    const c  = getCompanionById(id); if (!c) return err(res, 'companion 不存在', 404);
    if (req.body?.confirm_synthetic !== true) return err(res, '需要明确确认生成虚构共同经历；这些内容不会作为真实记忆使用', 400);
    const daysBack   = Number(req.body?.days_back) || 90;
    const eventCount = Number(req.body?.event_count) || 35;
    const force      = !!req.body?.force;
    const tier       = req.body?.tier === 'thin' ? 'thin' : 'full';
    try {
      const { backfillTimelineForCompanion } = await import('./backfill_history.mjs');
      const r = await backfillTimelineForCompanion(c, {
        daysBack, eventCount, force, tier, confirmSynthetic: true,
        accountId: null,
      });
      if (r.error) return err(res, r.error, 500);
      if (r.skipped === 'already-backfilled' && !force) {
        return err(res, '已经生成过虚构设定；明确确认后加 force=true 可追加，已有记录会保留', 409);
      }
      if (r.skipped) return err(res, '生成期间归属或记忆状态已变化，或已完成同类生成；本次没有写入', 409);
      return ok(res, r);
    } catch (e) {
      log('error', `[API] backfill-history failed companion=${id}: ${e.message}`);
      return err(res, e.message || '生成失败', 500);
    }
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// v1.5: 离线留言胶囊（offline letter）
// ─────────────────────────────────────────────────────────────────────────────

// POST /api/companions/:id/offline-letter
// body: { hint?: string }   ← 可选，用户想让她提到的事
// 返回 .txt 文件流（Content-Type: text/plain; charset=utf-8 + Content-Disposition: attachment）
router.post('/companions/:id/offline-letter',
  rateLimit({ scope: 'offline-letter', maxPerWindow: 10, windowMs: 60 * 60 * 1000, message: '生成过于频繁，请稍后再试' }),
  requireAuth,
  async (req, res) => {
    const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
    const c  = requireOwnedCompanion(req, res, id); if (!c) return;
    const hint = typeof req.body?.hint === 'string' ? req.body.hint.slice(0, 200) : '';
    try {
      const letter = await generateOfflineLetter(c, { hint, accountId: req.authUser?.id || null });
      const hostHint = req.get('host') ? `${req.protocol}://${req.get('host')}` : '';
      const text = renderLetterToText(letter, { hostHint });
      const filename = `xiyu-letter-${c.id}-${letter.issued}.txt`;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      log('info', `[API] offline-letter ok companion=${id} len=${letter.body.length}`);
      return res.send(text);
    } catch (e) {
      log('warn', `[API] offline-letter 失败 companion=${id}: ${e.message}`);
      return err(res, e.message || '生成失败', 500);
    }
  },
);

// POST /api/verify-letter   （独立，无需登录 — 任何人拿信件都能来验真）
// body: { text: string }   或   { companion_id, issued, body, signature }
// 返回 { valid: boolean, companion?: { id, name }, issued?, issued_human? }
router.post('/verify-letter',
  rateLimit({ scope: 'verify-letter', maxPerWindow: 30, windowMs: 60 * 60 * 1000, message: '验证过于频繁，请稍后再试' }),
  (req, res) => {
    let { companion_id, issued, body, signature, text } = req.body || {};
    if (text && typeof text === 'string') {
      const parsed = parseLetterText(text);
      if (!parsed) return ok(res, { valid: false, reason: '无法解析文本：缺少签名段或正文分隔符' });
      companion_id = parsed.companionId;
      issued = parsed.issued;
      body = parsed.body;
      signature = parsed.signature;
    }
    if (!companion_id || !issued || !body || !signature) {
      return err(res, '缺少必填字段（text 或 companion_id+issued+body+signature）');
    }
    const valid = verifyLetterSignature({ companionId: Number(companion_id), issued: Number(issued), body, signature });
    let companion = null;
    if (valid) {
      try {
        const row = getDb().prepare('SELECT id, name FROM companions WHERE id = ?').get(Number(companion_id));
        if (row) companion = { id: row.id, name: row.name };
      } catch { /* ignore */ }
    }
    return ok(res, {
      valid,
      companion,
      issued: Number(issued),
      issued_human: new Date(Number(issued) * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC',
    });
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// v1.5: 时光胶囊（time capsule）
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/time-capsules?status=all|pending|opened
router.get('/companions/:id/time-capsules', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const status = ['all', 'pending', 'opened'].includes(req.query.status) ? req.query.status : 'all';
  try {
    const rows = listTimeCapsulesForCompanion(id, { status });
    return ok(res, { capsules: rows, status });
  } catch (e) {
    log('error', `[API] time-capsules list failed companion=${id}: ${e.message}`);
    return err(res, '加载失败', 500);
  }
});

// POST /api/companions/:id/time-capsules
// body: { body: string (≤2000), title?: string (≤80), unlock_at: number (seconds, future) }
router.post('/companions/:id/time-capsules',
  rateLimit({ scope: 'time-capsule-create', maxPerWindow: 20, windowMs: 60 * 60 * 1000, message: '创建过于频繁，请稍后再试' }),
  requireAuth,
  (req, res) => {
    const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
    const c  = requireOwnedCompanion(req, res, id); if (!c) return;
    const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 80) : null;
    const unlockAtRaw = Number(req.body?.unlock_at);
    if (body.length < 5) return err(res, '内容太短（至少 5 字）');
    if (body.length > 2000) return err(res, '内容过长（最多 2000 字）');
    if (!Number.isFinite(unlockAtRaw) || unlockAtRaw <= 0) return err(res, 'unlock_at 无效');
    const nowSec = Math.floor(Date.now() / 1000);
    if (unlockAtRaw <= nowSec + 60) return err(res, '解锁时间必须在未来（至少 1 分钟后）');
    // 上限：100 年（防止数值溢出 / 误填）
    if (unlockAtRaw > nowSec + 100 * 365 * 86400) return err(res, '解锁时间不能超过 100 年后');
    try {
      const row = insertTimeCapsule({
        userId: req.authUser.id,
        companionId: id,
        body, title,
        unlockAt: unlockAtRaw,
      });
      log('info', `[API] time-capsule created id=${row.id} companion=${id} unlock-in=${unlockAtRaw - nowSec}s`);
      return ok(res, { capsule: row });
    } catch (e) {
      log('error', `[API] time-capsule create failed: ${e.message}`);
      return err(res, '保存失败', 500);
    }
  },
);

// DELETE /api/companions/:id/time-capsules/:capsuleId  —— 只能删未开封的
router.delete('/companions/:id/time-capsules/:capsuleId', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const cid = intId(req.params.capsuleId); if (!cid) return err(res, 'capsuleId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const capsule = getTimeCapsule(cid);
  if (!capsule || capsule.companion_id !== id) return err(res, '胶囊不存在', 404);
  if (capsule.opened_at) return err(res, '已开封的胶囊不能删除（属于历史回忆）');
  const ok2 = deleteTimeCapsule(cid, req.authUser.id);
  if (!ok2) return err(res, '删除失败（可能已被他人操作）', 409);
  return ok(res, { deleted: true });
});

// POST /api/companions/:id/time-capsules/:capsuleId/open-now  —— 强制立即解封
// 用于"等不及，让她现在就看"。严格限速防滥用。
router.post('/companions/:id/time-capsules/:capsuleId/open-now',
  rateLimit({ scope: 'time-capsule-open-now', maxPerWindow: 5, windowMs: 60 * 60 * 1000, message: '强制解封过于频繁' }),
  requireAuth,
  async (req, res) => {
    const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
    const cid = intId(req.params.capsuleId); if (!cid) return err(res, 'capsuleId 无效');
    const c = requireOwnedCompanion(req, res, id); if (!c) return;
    const capsule = getTimeCapsule(cid);
    if (!capsule || capsule.companion_id !== id) return err(res, '胶囊不存在', 404);
    if (capsule.opened_at) return err(res, '已经打开过了', 409);
    try {
      const r = await openOneCapsule(capsule, { accountId: req.authUser.id });
      if (r.status === 'error') return err(res, r.error || '生成失败', 500);
      const updated = getTimeCapsule(cid);
      return ok(res, { capsule: updated });
    } catch (e) {
      log('error', `[API] time-capsule open-now failed id=${cid}: ${e.message}`);
      return err(res, e.message || '开封失败', 500);
    }
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// v1.5: 反向日记（relational diary）
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/companions/:id/relational-diary?limit=30
router.get('/companions/:id/relational-diary', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const c  = requireOwnedCompanion(req, res, id); if (!c) return;
  const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 200);
  try {
    const entries = listRelationalDiariesForCompanion(id, { limit });
    return ok(res, { entries });
  } catch (e) {
    log('error', `[API] relational-diary list failed companion=${id}: ${e.message}`);
    return err(res, '加载失败', 500);
  }
});

// PUT /api/companions/:id/relational-diary/:diaryId
// body: { body: string }
router.put('/companions/:id/relational-diary/:diaryId', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const did = intId(req.params.diaryId); if (!did) return err(res, 'diaryId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (body.length < 10) return err(res, '内容太短（至少 10 字）');
  if (body.length > 1500) return err(res, '内容过长（最多 1500 字）');
  const ok2 = updateRelationalDiaryBody(did, id, body);
  if (!ok2) return err(res, '未找到该日记或已被删除', 404);
  return ok(res, { entry: getRelationalDiaryById(did) });
});

// DELETE /api/companions/:id/relational-diary/:diaryId  （软删）
router.delete('/companions/:id/relational-diary/:diaryId', requireAuth, (req, res) => {
  const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
  const did = intId(req.params.diaryId); if (!did) return err(res, 'diaryId 无效');
  const c = requireOwnedCompanion(req, res, id); if (!c) return;
  const ok2 = softDeleteRelationalDiary(did, id);
  if (!ok2) return err(res, '未找到该日记或已被删除', 404);
  return ok(res, { deleted: true });
});

// POST /api/companions/:id/relational-diary/regenerate
// body: { date_key?: 'YYYY-MM-DD' }   默认昨天；强制重生（绕过 exists 检查）
router.post('/companions/:id/relational-diary/regenerate',
  rateLimit({ scope: 'rel-diary-regen', maxPerWindow: 5, windowMs: 60 * 60 * 1000, message: '重新生成过于频繁' }),
  requireAuth,
  async (req, res) => {
    const id = intId(req.params.id); if (!id) return err(res, 'id 无效');
    const c  = requireOwnedCompanion(req, res, id); if (!c) return;
    const dateKey = typeof req.body?.date_key === 'string' ? req.body.date_key.trim() : null;
    try {
      const r = await generateRelationalDiaryForCompanion(id, {
        dateKey, force: true,
        accountId: req.authUser?.id || null,
      });
      if (r.error) return err(res, r.error, 500);
      if (r.skipped) return err(res, '跳过：' + r.skipped, 409);
      return ok(res, { entry: r.entry });
    } catch (e) {
      log('error', `[API] relational-diary regen failed companion=${id}: ${e.message}`);
      return err(res, e.message || '生成失败', 500);
    }
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// 管理员后台
// ─────────────────────────────────────────────────────────────────────────────

// POST /api/admin/login
router.post('/admin/login',
  rateLimit({ scope: 'admin-login', maxPerWindow: 10, windowMs: 10 * 60 * 1000, message: '尝试过于频繁，请稍后再试' }),
  (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!username || !password) return err(res, '用户名或密码错误', 401);
  if (!verifyAdminCredentials(username, password)) {
    log('warn', `[Admin] 登录失败 username=${username.slice(0, 32)}`);
    return err(res, '用户名或密码错误', 401);
  }
  const token = signAdminToken({ username });
  log('info', `[Admin] 登录成功 username=${username}`);
  return ok(res, { token, expires_in: 30 * 60 });
});

// GET /api/admin/accounts?search=&limit=&offset=
router.get('/admin/accounts', requireAdmin, (req, res) => {
  const search = typeof req.query.search === 'string' && req.query.search.trim()
    ? req.query.search.trim()
    : null;
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const offset = Math.max(Number(req.query.offset) || 0, 0);

  const accounts = listAllAccounts({ limit, offset, search });
  const total = countAllAccounts(search);

  const enriched = accounts.map(a => {
    const usage = getAccountUsageSummary(a.id);
    const binding = getWechatAccountByAccountId(a.id);
    return {
      id: a.id,
      username: a.username,
      email: a.email,
      is_banned: !!a.is_banned,
      banned_reason: a.banned_reason || null,
      banned_at: a.banned_at || null,
      created_at: a.created_at,
      wechat_bound: !!binding?.wechat_user_id,
      wechat_user_id: binding?.wechat_user_id || null,
      today_tokens: usage.today.total_tokens,
      today_messages: usage.today.message_count,
      total_tokens: usage.total.total_tokens,
      total_messages: usage.total.message_count,
    };
  });

  return ok(res, { total, limit, offset, accounts: enriched });
});

// GET /api/admin/accounts/:id
router.get('/admin/accounts/:id', requireAdmin, (req, res) => {
  const id = intId(req.params.id);
  if (!id) return err(res, 'id 无效');
  const account = getDb().prepare('SELECT * FROM user_accounts WHERE id = ?').get(id);
  if (!account) return err(res, '账号不存在', 404);

  const usage = getAccountUsageSummary(id);
  const history = getAccountUsageHistory(id, 30);
  const binding = getWechatAccountByAccountId(id);
  const companion = getCompanionByAccountId(id);

  return ok(res, {
    account: {
      id: account.id,
      username: account.username,
      email: account.email,
      is_banned: !!account.is_banned,
      banned_reason: account.banned_reason || null,
      banned_at: account.banned_at || null,
      created_at: account.created_at,
      updated_at: account.updated_at,
      terms_accepted_at: account.terms_accepted_at,
      birthday: account.birthday,
    },
    binding: binding ? {
      wechat_user_id: binding.wechat_user_id,
      bot_id: binding.bot_id,
      bound_at: binding.bound_at,
      is_active: !!binding.is_active,
    } : null,
    companion: companion ? {
      id: companion.id,
      name: companion.name,
      affection_level: companion.affection_level,
      relationship_stage: companion.relationship_stage,
    } : null,
    usage,
    history,
  });
});

// v1.9.11: GET /api/admin/user-profile/:account_id?with_llm=1
// 综合用户画像：SQL 维度 + 关键词频率 + 可选 LLM 推断
// ⚠️ 仅 admin 自查工具。LLM 推断结果不持久化，每次调用实时算。
// 见 src/user_profile.mjs 顶部伦理边界说明 + SECURITY.md "数据敏感性"
router.get('/admin/user-profile/:account_id', requireAdmin, async (req, res) => {
  const accountId = intId(req.params.account_id);
  if (!accountId) return err(res, 'account_id 无效');
  const account = getUserAccountById(accountId);
  if (!account) return err(res, '账号不存在', 404);
  const withLlm = req.query.with_llm === '1' || req.query.with_llm === 'true';
  try {
    const { computeFullProfile } = await import('./user_profile.mjs');
    const profile = await computeFullProfile(accountId, { withLlm });
    return ok(res, {
      account: {
        id: account.id,
        username: account.username,
        email: account.email,
        created_at: account.created_at,
        is_banned: !!account.is_banned,
      },
      ...profile,
    });
  } catch (e) {
    log('error', `[Admin] user-profile failed account=${accountId}: ${e.message}`);
    return err(res, e.message || '画像生成失败', 500);
  }
});

// POST /api/admin/accounts/:id/ban
router.post('/admin/accounts/:id/ban', requireAdmin, (req, res) => {
  const id = intId(req.params.id);
  if (!id) return err(res, 'id 无效');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 200) : null;
  const okFlag = setAccountBanned(id, true, reason);
  if (!okFlag) return err(res, '账号不存在', 404);
  log('info', `[Admin] 封禁账号 id=${id} reason=${reason || '<无>'} by=${req.adminUser.username}`);
  return ok(res, { id, is_banned: true, banned_reason: reason });
});

// POST /api/admin/accounts/:id/unban
router.post('/admin/accounts/:id/unban', requireAdmin, (req, res) => {
  const id = intId(req.params.id);
  if (!id) return err(res, 'id 无效');
  const okFlag = setAccountBanned(id, false, null);
  if (!okFlag) return err(res, '账号不存在', 404);
  log('info', `[Admin] 解封账号 id=${id} by=${req.adminUser.username}`);
  return ok(res, { id, is_banned: false });
});

// POST /api/admin/accounts/:id/reset-password — 生成新随机密码并返回明文（仅此一次）
router.post('/admin/accounts/:id/reset-password', requireAdmin, async (req, res) => {
  const id = intId(req.params.id);
  if (!id) return err(res, 'id 无效');
  const account = getUserAccountById(id);
  if (!account) return err(res, '账号不存在', 404);

  // 生成 12 位随机密码（足够安全又方便用户输入）
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(12);
  let newPassword = '';
  for (let i = 0; i < 12; i++) newPassword += chars[bytes[i] % chars.length];

  try {
    const passwordHash = await hashPassword(newPassword);
    updateUserPassword(id, passwordHash);
    log('info', `[Admin] 重置用户密码 id=${id} by=${req.adminUser.username}`);
    return ok(res, {
      id,
      username: account.username,
      email: account.email,
      new_password: newPassword,
      note: '此密码仅显示一次，请复制后告知用户',
    });
  } catch (e) {
    log('error', `[Admin] reset password 失败: ${e.message}`);
    return err(res, '密码重置失败', 500);
  }
});

// GET /api/admin/stats/today
router.get('/admin/stats/today', requireAdmin, (req, res) => {
  const stats = getGlobalUsageToday();
  const db = getDb();
  const totalAccounts = countAllAccounts();
  const bannedAccounts = db.prepare('SELECT COUNT(*) AS n FROM user_accounts WHERE is_banned = 1').get()?.n ?? 0;
  const totalCompanions = db.prepare('SELECT COUNT(*) AS n FROM companions').get()?.n ?? 0;
  return ok(res, {
    today: stats,
    total_accounts: totalAccounts,
    banned_accounts: bannedAccounts,
    total_companions: totalCompanions,
  });
});

// GET /api/admin/stats/ai-usage?days=7
router.get('/admin/stats/ai-usage', requireAdmin, (req, res) => {
  noStore(res);
  const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 7));
  const db = getDb();
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);

  const rows = db.prepare(`
    SELECT account_id, day,
           SUM(prompt_tokens) AS prompt_tokens,
           SUM(completion_tokens) AS completion_tokens,
           SUM(message_count) AS message_count
    FROM ai_usage_daily
    WHERE day >= ?
    GROUP BY account_id, day
    ORDER BY day DESC
    LIMIT 500
  `).all(since);

  const totals = rows.reduce((acc, r) => {
    acc.prompt_tokens     += r.prompt_tokens     || 0;
    acc.completion_tokens += r.completion_tokens || 0;
    acc.message_count     += r.message_count     || 0;
    return acc;
  }, { prompt_tokens: 0, completion_tokens: 0, message_count: 0 });

  return ok(res, {
    days,
    totals: {
      prompt_tokens:     totals.prompt_tokens,
      completion_tokens: totals.completion_tokens,
      total_tokens:      totals.prompt_tokens + totals.completion_tokens,
      message_count:     totals.message_count,
      estimated_cost:    null,
    },
    by_day: rows,
  });
});

// GET /api/admin/ai-usage?days=7&account_id=...
router.get('/admin/ai-usage', requireAdmin, (req, res) => {
  noStore(res);
  const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 7));
  const accountId = req.query.account_id !== undefined ? intId(req.query.account_id) : null;
  if (req.query.account_id !== undefined && !accountId) {
    return err(res, 'account_id 无效');
  }
  const pricing = loadProviderPricing();
  const providerName = (process.env.CHAT_PROVIDER || 'unknown').toLowerCase();

  if (accountId) {
    const history = getAccountUsageHistory(accountId, days);
    const totals = history.reduce((acc, row) => {
      acc.prompt_tokens     += row.prompt_tokens     || 0;
      acc.completion_tokens += row.completion_tokens || 0;
      acc.message_count     += row.message_count     || 0;
      return acc;
    }, { prompt_tokens: 0, completion_tokens: 0, message_count: 0 });
    const { estimated_cost, currency } = estimateProviderCost({
      provider: providerName,
      model_type: 'chat',
      prompt_tokens: totals.prompt_tokens,
      completion_tokens: totals.completion_tokens,
    }, pricing);
    return ok(res, {
      account_id: accountId,
      admin: req.adminUser?.username || 'admin',
      days,
      totals: {
        prompt_tokens:     totals.prompt_tokens,
        completion_tokens: totals.completion_tokens,
        total_tokens:      totals.prompt_tokens + totals.completion_tokens,
        message_count:     totals.message_count,
        estimated_cost,
        currency,
      },
      by_day: history,
    });
  }

  const db = getDb();
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  const rows = db.prepare(`
    SELECT account_id, day,
           SUM(prompt_tokens) AS prompt_tokens,
           SUM(completion_tokens) AS completion_tokens,
           SUM(message_count) AS message_count
    FROM ai_usage_daily
    WHERE day >= ?
    GROUP BY account_id, day
    ORDER BY day DESC
    LIMIT 500
  `).all(since);
  const totals = rows.reduce((acc, r) => {
    acc.prompt_tokens     += r.prompt_tokens     || 0;
    acc.completion_tokens += r.completion_tokens || 0;
    acc.message_count     += r.message_count     || 0;
    return acc;
  }, { prompt_tokens: 0, completion_tokens: 0, message_count: 0 });
  return ok(res, {
    admin: req.adminUser?.username || 'admin',
    days,
    totals: {
      prompt_tokens:     totals.prompt_tokens,
      completion_tokens: totals.completion_tokens,
      total_tokens:      totals.prompt_tokens + totals.completion_tokens,
      message_count:     totals.message_count,
      estimated_cost:    null,
    },
    by_day: rows,
  });
});

// GET /api/admin/stats/cost?days=7 — P1-7 成本明细聚合（provider/model/capability/失败率/p95 延迟）
router.get('/admin/stats/cost', requireAdmin, (req, res) => {
  noStore(res);
  const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 7));
  const since = Date.now() - days * 86_400_000;
  const db = getDb();
  const r6 = (n) => Math.round((n || 0) * 1e6) / 1e6;
  const totals = db.prepare(`
    SELECT COUNT(*) events, COALESCE(SUM(estimated_cost),0) cost,
           COALESCE(SUM(prompt_tokens+completion_tokens),0) tokens, COALESCE(SUM(images),0) images,
           SUM(CASE WHEN status<>'ok' THEN 1 ELSE 0 END) errors
    FROM ai_usage_events WHERE created_at >= ?`).get(since);
  const groupBy = (col) => db.prepare(`
    SELECT COALESCE(NULLIF(${col},''),'(未知)') AS key, COUNT(*) count,
           COALESCE(SUM(estimated_cost),0) cost,
           COALESCE(SUM(prompt_tokens+completion_tokens),0) tokens, COALESCE(SUM(images),0) images,
           SUM(CASE WHEN status<>'ok' THEN 1 ELSE 0 END) errors
    FROM ai_usage_events WHERE created_at >= ?
    GROUP BY key ORDER BY cost DESC, count DESC LIMIT 20`).all(since).map(r => ({ ...r, cost: r6(r.cost) }));
  const topUsers = db.prepare(`
    SELECT CASE WHEN account_id IS NULL THEN '(系统)' ELSE 'account ' || account_id END AS key,
           COUNT(*) count, COALESCE(SUM(estimated_cost),0) cost,
           COALESCE(SUM(prompt_tokens+completion_tokens),0) tokens
    FROM ai_usage_events WHERE created_at >= ?
    GROUP BY account_id ORDER BY cost DESC, count DESC LIMIT 10`).all(since).map(r => ({ ...r, cost: r6(r.cost) }));
  const lats = db.prepare(`SELECT latency_ms FROM ai_usage_events WHERE created_at >= ? AND latency_ms IS NOT NULL ORDER BY latency_ms`).all(since).map(r => r.latency_ms);
  const p95 = lats.length ? lats[Math.min(lats.length - 1, Math.floor(lats.length * 0.95))] : null;
  const currency = db.prepare(`SELECT currency FROM ai_usage_events WHERE created_at >= ? AND currency IS NOT NULL LIMIT 1`).get(since)?.currency || null;
  return ok(res, {
    days, currency,
    pricing_configured: !!loadProviderPricing(),
    total: { events: totals.events, cost: r6(totals.cost), tokens: totals.tokens, images: totals.images },
    failure_rate: totals.events ? r6(totals.errors / totals.events) : 0,
    p95_latency_ms: p95,
    by_capability: groupBy('capability'),
    by_model: groupBy('model'),
    by_provider: groupBy('provider'),
    top_users: topUsers,
  });
});

// POST /api/admin/regenerate-password — 管理员自己重置自己的密码
router.post('/admin/regenerate-password', requireAdmin, (req, res) => {
  const newPassword = regenerateAdminPassword();
  log('info', `[Admin] 管理员密码已重新生成 by=${req.adminUser.username}`);
  return ok(res, {
    username: loadAdminCredentials().username,
    new_password: newPassword,
    note: '请立即保存，关闭页面后无法再查看',
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 创建并启动 Express
// ─────────────────────────────────────────────────────────────────────────────
export function createApiApp() {
  const app = express();

  if (process.env.TRUST_PROXY) {
    app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 'loopback' : process.env.TRUST_PROXY);
  }

  // Image/media upload endpoints require 10mb JSON bodies before the global 2mb limit.
  app.post('/api/companions/:id/wardrobe', requireAuth, express.json({ limit: '10mb' }));
  app.post('/api/companions/:id/avatar', requireAuth, express.json({ limit: '10mb' }));
  app.post('/api/companions/:id/social/reply-suggest', requireAuth, express.json({ limit: '10mb' }));
  app.post('/api/stickers/upload', requireAuth, express.json({ limit: '10mb' }));
  app.post('/api/companions/:id/visual-identity/upload-reference', requireAuth, express.json({ limit: '10mb' }));
  app.post('/api/companions/:id/user-visual-reference', requireAuth, express.json({ limit: '10mb' }));
  app.post('/api/companions/:id/date-mode/cyber-photo', requireAuth, express.json({ limit: '10mb' }));
  app.post('/api/companions/:id/social/chibi-refs/:role', requireAuth, express.json({ limit: '10mb' }));
  app.post('/api/companions/:id/playground-chat', requireAuth, express.json({ limit: '10mb' }));
  app.post('/api/wardrobe/catalog/poses', requireAuth, express.json({ limit: '10mb' }));
  app.post('/api/wardrobe/catalog/expressions', requireAuth, express.json({ limit: '10mb' }));
  app.post('/api/wardrobe/catalog/extract-preview', requireAuth, express.json({ limit: '10mb' }));
  app.post('/api/wardrobe/catalog/extract-save', requireAuth, express.json({ limit: '10mb' }));
  app.post('/api/companions/:id/wardrobe/:itemId/turntable-upload', requireAuth, express.raw({ type: '*/*', limit: '42mb' }));
  app.post('/api/companions/:id/wardrobe/:itemId/model-3d', requireAuth, express.raw({ type: '*/*', limit: '42mb' }));

  // Full memory migrations may exceed the ordinary chat/config body size.
  // Authenticate before allocating the larger import body; the default stays bounded.
  app.post('/api/companions/import', requireAuth, express.json({ limit: MAX_IMPORT_BYTES }));
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: false, limit: '2mb' }));   // 支付宝异步通知用 form 编码
  app.use((req, _res, next) => { log('debug', `[API] ${req.method} ${req.path}`); next(); });

  // v1.11.0 安全(L1)：基础安全响应头。零风险的几个无条件加；前端已迁移至预编译
  // Tailwind CSS 与自托管 Lucide，CSP_ENABLED=true 时不再需要 unsafe-eval 或外链 CDN。
  app.use((_req, res, next) => {
    res.setHeader('X-Frame-Options', 'DENY');                          // 防点击劫持
    res.setHeader('X-Content-Type-Options', 'nosniff');                // 防 MIME 嗅探
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    if (String(process.env.CSP_ENABLED || '').toLowerCase() === 'true') {
      res.setHeader('Content-Security-Policy', [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com",
        "worker-src 'self' blob:",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https:",
        "media-src 'self' data: blob: https:",
        "connect-src 'self' blob: data: https:",
        "font-src 'self' data:",
        "frame-src https://challenges.cloudflare.com",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "object-src 'none'",
      ].join('; '));
    }
    next();
  });

  app.use(createGzipMiddleware());
  app.use(express.static(PUBLIC_DIR, { setHeaders: applyStaticCacheHeaders }));

  // 健康检查 + 当前激活的 AI provider（开源版本提供，便于排查"为什么没回复"）
  // wechat 字段只暴露 configured + source，绝不输出 token / botId
  app.get('/api/health', (_req, res) => {
    const chat = getActiveChatProvider();
    const chatId = String(chat?.id || '').toLowerCase();
    const chatKeyEnv = CHAT_REGISTRY[chatId]?.apiKeyEnv || null;
    const chatConfigured = isChatProviderConfigured(chatId);
    const setupRequired = !chatConfigured;
    // v1.11.0 安全(L3)：HOSTED_MODE（SaaS 部署）下不向未授权方暴露 provider 技术栈
    // 与 env 名，对齐 /setup/status 的屏蔽策略（v1.10.20）。
    const hostedMode = String(process.env.HOSTED_MODE || '').toLowerCase() === 'true';

    res.json({
      ok: true,
      status: 'running',
      setup_required: setupRequired,                          // 用于首次启动浏览器引导
      setup: setupRequired
        ? (hostedMode
            ? { reason: 'unconfigured' }
            : { reason: 'chat_provider_unconfigured', chat_provider: chat?.id, missing_env: chatKeyEnv })
        : null,
      providers: hostedMode ? null : {
        chat: { ...chat, configured: chatConfigured },
        image: getActiveImageProvider(),
        vision: getActiveVisionProvider(),
        asr: getActiveAsrProvider(),
        embedding: getActiveEmbeddingProvider(),
      },
      wechat: getWechatConfigStatus(),
      email: { mode: getEmailMode() },  // resend | dev_stdout
      time: new Date().toISOString(),
    });
  });

  app.use('/api', router);
  app.use((_req, res) => res.status(404).json({ ok: false, error: 'not found' }));
  app.use((error, _req, res, _next) => {
    const status = Number(error?.status || error?.statusCode) || 500;
    log('error', `[API] 未捕获异常 status=${status}: ${error.message}`);
    res.status(status).json({
      ok: false,
      error: status === 413 ? '请求体过大' : (status < 500 ? error.message : '服务器内部错误'),
    });
  });

  return app;
}

export function startApiServer() {
  refreshLiveWeatherQuietly();
  const app  = createApiApp();
  const port = Number(process.env.API_PORT) || 3000;
  app.listen(port, '0.0.0.0', () => log('info', `[API] REST 服务已启动 port=${port}`));
  return app;
}
