/**
 * SQLite 数据访问层（全部操作 + schema 迁移）
 *
 * Copyright (c) 2026 溪语 AI Contributors. MIT License.
 */

import {
  shanghaiParts, shanghaiDateKey, addDaysShanghai, addCalendarYearShanghai, isValidCalendarYmd, isLeapYear, parseDbTimestampMs,
} from './utils/time.mjs';
import { log } from './logger.mjs';
import Database from 'better-sqlite3';
import crypto from 'crypto';
import path from 'node:path';
import fs from 'node:fs';
import { estimateProviderCost, loadProviderPricing } from './provider_costs.mjs';
// v1.20 (PR2): 隐私过滤挂在各长期存储写入函数入口（最窄腰部，所有调用方自动覆盖）
import { filterForStorage, redactSensitiveInfo, replaceUserWording } from './privacy_filter.mjs';
import { isMemoryRecallable, memorySourceIds, filterRecallableMemoryRows } from './memory_admission.mjs';
import { MEMORY_SUBJECTS, validateMemoryEvidence, normalizedMemoryClaim, isRelatedExplicitCorrection } from './memory_provenance.mjs';
import { validMemoryVector, storedMemoryVector, sameEmbeddingSpace, memoryCosine } from './memory_vectors.mjs';
import { rankMemoryCandidates } from './memory_retrieval.mjs';

const DB_PATH = process.env.DB_PATH || path.resolve(process.cwd(), 'data/bot.db');
// 确保 data 目录存在
try { fs.mkdirSync(path.dirname(DB_PATH), { recursive: true }); } catch {}

let db;

export function getDb() {
  if (!db) {
    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    // ── 性能调优 ────────────────────────────────────────────────────────────
    db.pragma('synchronous = NORMAL');     // WAL 模式下安全，写比 FULL 快 2-5×
    db.pragma('cache_size = -64000');      // 64MB page cache（默认 2MB）
    db.pragma('mmap_size = 268435456');    // 256MB mmap, 大幅加速读
    db.pragma('temp_store = MEMORY');      // 临时表/索引放内存
    db.pragma('busy_timeout = 5000');      // 高并发时 5s 重试，比默认 0 友好
    initSchema();
    migrateWechatAccounts();
    migratePendingBindSessions();
    migrateUsers();
    migrateCompanionMemories();
    migrateCompanions();
    migratePollState();
    migrateUserAccounts();
    initAiUsageTable();
    addColIfMissing('companion_sleep_schedule', 'awake_override_until', 'INTEGER NOT NULL DEFAULT 0');
    migrateCompanionMemoriesV2();
    migrateDailyScheduleV2();
    migrateConfessionFields();
    initAvatarPresets();
    migrateMemoryV3();
    migrateMemoryAdmission();
    migrateEmotionState();
    migrateProactiveEngineV2();
    migrateEmotionHistory();
    migrateP2Tables();
    migrateWardrobePresetId();
    migrateWardrobeV2();
    migrateWardrobeV22();
    migrateWardrobeSplitSlots();
    migrateDiary();
    migrateReminderPush();
    migrateProactiveDailyTarget();
    migrateVoiceReply();
    migrateContextTokenCache();
    migrateDailyThoughts();
    migrateAppSettings();
    migrateTimeCapsules();
    migrateSilentMode();
    migrateRelationalDiary();
    migratePluginsAndFeeds();
    migrateSocialStudio();
    migrateProactiveLastSent();
    migrateConversationTurnSynthetic();
    migrateBackfillFlag();
    migratePreferences();  // v1.8.0 #3
    migrateCompanionShaping();  // 共建留痕（教她说话/称呼/雷区/约定/专属梗）
    migrateOpenLoops();    // v1.8.0 #4
    migratePhotoAlbum(db);
    migratePhotoFingerprints(db);
    migrateBehaviorTasks(); // 相处行为：独立执行账本与有限延时任务
    migrateSafetyEvents(); // v1.9.0 #1 安全事件记录（高危后暂停普通主动消息）
    migrateRelationshipArc(); // v1.21.0 冲突与和好弧（关系事件状态机）
    migrateCurrentWorks();    // v1.21.4 PR-W1 current_works 档案（她手头在看/在做的事）
    migrateLifeState();       // v1.22 PR-L1 life_state 身体状态档案（生理期/小恙/小伤）
    migrateCompanionOwnershipAndPlans(db);
  }
  return db;
}

function migrateBehaviorTasks() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS behavior_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      turn_key TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      context_text TEXT NOT NULL,
      delivered_text TEXT NOT NULL,
      channel TEXT NOT NULL CHECK(channel IN ('wechat','web')),
      created_at INTEGER NOT NULL,
      UNIQUE(companion_id, turn_key)
    );
    CREATE INDEX IF NOT EXISTS idx_behavior_delivery_recent ON behavior_deliveries(companion_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS behavior_state_resets (
      companion_id INTEGER PRIMARY KEY REFERENCES companions(id) ON DELETE CASCADE,
      reset_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS behavior_followup_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      delivery_id INTEGER NOT NULL UNIQUE REFERENCES behavior_deliveries(id) ON DELETE CASCADE,
      due_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','claimed','sent','partial','cancelled','expired')),
      lease_token TEXT,
      lease_until INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0,
      delivered_text TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_behavior_task_due ON behavior_followup_tasks(companion_id, status, due_at);
  `);
}

// ─── v1.9.0 #1: safety_events 高危/中危安全事件 ──────────────────────────
// 记录用户消息中检测到的自伤/自杀/绝望等信号。proactive 调度前查这张表：
//   · 24h 内有 high   → 仅允许 safety check-in，禁止普通早安/晚安/想念/吃醋/告白
//   · 6h  内有 medium → 禁止占有/吃醋/告白，允许温和关心
// 这是真实风险：用户说"不想活了"后半小时系统发"突然想你了"是不可接受的。
function migrateSafetyEvents() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS safety_events (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      user_id      INTEGER,
      level        TEXT    NOT NULL CHECK(level IN ('high','medium')),
      signals      TEXT,                 -- JSON array of matched signal keywords
      source_text  TEXT,                 -- 截断到 200 字的原始消息（用于复盘）
      created_at   INTEGER NOT NULL      -- 毫秒时间戳，方便区间查询
    );
    CREATE INDEX IF NOT EXISTS idx_safety_companion_time
      ON safety_events(companion_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_safety_level_time
      ON safety_events(level, created_at DESC);
  `);
}

/**
 * 写入一条安全事件。signals 为字符串数组，会序列化为 JSON。
 * 静默失败：不阻塞主对话流。
 */
export function recordSafetyEvent({ companionId, userId = null, level, signals = [], sourceText = '' }) {
  if (!companionId || !['high','medium'].includes(level)) return null;
  try {
    const stmt = getDb().prepare(`
      INSERT INTO safety_events (companion_id, user_id, level, signals, source_text, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const r = stmt.run(
      companionId,
      userId,
      level,
      JSON.stringify(Array.isArray(signals) ? signals.slice(0, 10) : []),
      String(sourceText || '').slice(0, 200),
      Date.now(),
    );
    return r.lastInsertRowid;
  } catch (e) {
    // 不抛 — 安全事件记录失败不应影响主对话
    return null;
  }
}

/**
 * 查询 companion 最近一段时间内的最高级别安全事件。
 * 默认窗口：high 24h，medium 6h（matches Anthropic-style 安全门设计）。
 * 返回 { level: 'high'|'medium'|'none', recentAt: number|null, signals: string[] }
 */
export function getRecentSafetyRisk(companionId, { highWindowMs = 86_400_000, mediumWindowMs = 21_600_000 } = {}) {
  if (!companionId) return { level: 'none', recentAt: null, signals: [] };
  const now = Date.now();
  try {
    // 优先查 high
    const high = getDb().prepare(`
      SELECT created_at, signals FROM safety_events
      WHERE companion_id = ? AND level = 'high' AND created_at >= ?
      ORDER BY created_at DESC LIMIT 1
    `).get(companionId, now - highWindowMs);
    if (high) {
      let sig = [];
      try { sig = JSON.parse(high.signals || '[]'); } catch {}
      return { level: 'high', recentAt: high.created_at, signals: Array.isArray(sig) ? sig : [] };
    }
    // 再查 medium
    const mid = getDb().prepare(`
      SELECT created_at, signals FROM safety_events
      WHERE companion_id = ? AND level = 'medium' AND created_at >= ?
      ORDER BY created_at DESC LIMIT 1
    `).get(companionId, now - mediumWindowMs);
    if (mid) {
      let sig = [];
      try { sig = JSON.parse(mid.signals || '[]'); } catch {}
      return { level: 'medium', recentAt: mid.created_at, signals: Array.isArray(sig) ? sig : [] };
    }
    return { level: 'none', recentAt: null, signals: [] };
  } catch {
    return { level: 'none', recentAt: null, signals: [] };
  }
}

// ─── v1.21.0: 冲突与和好弧（关系事件状态机）────────────────────────────────
// 设计：docs/CONFLICT_ARC.md。转移逻辑在 src/relationship_arc.mjs（纯函数），
// 这里只有数据层。companions.arc_state 是"她对你冷"的唯一事实来源：
// **故意不进 ALLOWED_FIELDS**（通用 PATCH 一拨就"和好"= 绕过状态机伪造修复，
// 学 safe_mode 先例），只能经 setArcState 由状态机写入。
function migrateRelationshipArc() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_relationship_events (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id  INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      type          TEXT    NOT NULL CHECK(type IN ('taboo_hit','harsh_words','neglect','pressure_spam')),
      severity      INTEGER NOT NULL DEFAULT 1,
      trigger_text  TEXT,                 -- 过 privacy_filter 后截断 200 字
      state_before  TEXT    NOT NULL,
      state_after   TEXT    NOT NULL,
      repair_status TEXT    NOT NULL DEFAULT 'open' CHECK(repair_status IN ('open','repairing','resolved','stale')),
      repair_warm   INTEGER NOT NULL DEFAULT 0,    -- 修复进度（warm 计数）
      repair_from   TEXT,                 -- 进入 repairing 时的来源状态（决定所需 warm 数）
      apology_kind  TEXT,                 -- matched | generic
      reopened      INTEGER NOT NULL DEFAULT 0,    -- 余怒标记：修复期再犯过
      severity_updated_at TEXT,           -- 单事件 severity 升级每日 1 次的闸
      created_at    TEXT    NOT NULL,
      resolved_at   TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_rel_events_companion
      ON companion_relationship_events(companion_id, repair_status, created_at DESC);
  `);
  addColIfMissing('companions', 'arc_state',            "TEXT DEFAULT 'normal'");
  addColIfMissing('companions', 'arc_state_changed_at', 'TEXT');
  // PR-B: 台阶消息配额（cold 期 anxious 试探 / repairing 主动递台阶，每事件 1 条）
  addColIfMissing('companion_relationship_events', 'olive_sent', 'INTEGER DEFAULT 0');
  // PR-C: 信号流水（emotion-debug 面板的"最近 N 条消息的情绪增量及原因"——
  // 没有这个面板这套系统上线即玄学）。只记有信号/有转移的消息，每 companion 留 200 条。
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_arc_signal_log (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id  INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      signal_kind   TEXT,
      severity      INTEGER,
      state_before  TEXT,
      state_after   TEXT,
      reason        TEXT,
      inner_tone    TEXT,
      perceived_hurt INTEGER,
      user_text_brief TEXT,              -- 过 privacy_filter 后截 60 字
      pms_shadow    TEXT,                 -- v1.22 PR-L3 PMS shadow JSON（无原始用户文本，批注⑤）
      created_at    TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_arc_signal_log
      ON companion_arc_signal_log(companion_id, created_at DESC);
  `);
  // 存量库补列（CREATE TABLE IF NOT EXISTS 不会给已存在表加列）；幂等，已存在则吞。
  try { getDb().exec('ALTER TABLE companion_arc_signal_log ADD COLUMN pms_shadow TEXT'); } catch { /* 已有 */ }
}

// 相册以毫秒记录拍摄与投递时间。原图一图一行，重发只增加投递流水。
function migratePhotoAlbum(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_photo_album (
      id TEXT PRIMARY KEY NOT NULL,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      recipient_id TEXT NOT NULL, bot_id TEXT NOT NULL,
      source_channel TEXT NOT NULL CHECK(source_channel IN ('wechat','web','delivery_tick','proactive')),
      trigger_message_id TEXT, request_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      is_superseded INTEGER NOT NULL DEFAULT 0, superseded_by TEXT, auto_send INTEGER NOT NULL,
      promise_loop_id INTEGER REFERENCES companion_open_loops(id) ON DELETE SET NULL,
      generation_status TEXT NOT NULL DEFAULT 'generating'
        CHECK(generation_status IN ('generating','ready','degraded_ready','gen_failed','unknown')),
      degraded_reason TEXT, error_message TEXT,
      kind TEXT NOT NULL CHECK(kind IN ('wardrobe_tryon','today_ootd','delivery_unbox','selfie','scenery','date_photo')),
      combo_key TEXT, item_ids_json TEXT NOT NULL, pose_id TEXT, expression_id TEXT,
      shot_mode TEXT, aspect TEXT, activity TEXT, caption TEXT, prompt_summary TEXT,
      file_path TEXT, r2_key TEXT, public_url TEXT, width INTEGER, height INTEGER,
      created_at INTEGER NOT NULL, ready_at INTEGER, updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_photo_album_active_gen
      ON companion_photo_album(companion_id, request_id) WHERE generation_status='generating' AND is_superseded=0;
    CREATE INDEX IF NOT EXISTS idx_photo_album_lookup ON companion_photo_album(companion_id, recipient_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_photo_album_combo ON companion_photo_album(companion_id, kind, combo_key, created_at DESC);

    CREATE TABLE IF NOT EXISTS companion_photo_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      photo_id TEXT NOT NULL REFERENCES companion_photo_album(id) ON DELETE CASCADE,
      companion_id INTEGER NOT NULL, bot_id TEXT NOT NULL, recipient_id TEXT NOT NULL,
      trigger_message_id TEXT,
      reason TEXT NOT NULL CHECK(reason IN ('initial','auto_makeup','manual_resend','promise_makeup')),
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','accepted','rate_limited','failed','skipped_binding','skipped_superseded')),
      attempt_count INTEGER NOT NULL DEFAULT 0, client_id TEXT, http_status INTEGER, errcode INTEGER, last_error TEXT,
      created_at INTEGER NOT NULL, accepted_at INTEGER, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_photo_deliveries_photo ON companion_photo_deliveries(photo_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_photo_deliveries_recipient
      ON companion_photo_deliveries(companion_id, recipient_id, status, created_at DESC);
  `);
}

function migratePhotoFingerprints(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_photo_fingerprints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      photo_id TEXT,
      source_kind TEXT NOT NULL,
      variant TEXT NOT NULL DEFAULT 'original',
      file_path TEXT,
      sha256 TEXT NOT NULL,
      dhash TEXT NOT NULL,
      vhash TEXT NOT NULL,
      color_sig TEXT NOT NULL,
      width INTEGER,
      height INTEGER,
      low_entropy INTEGER NOT NULL DEFAULT 0,
      subject_mode TEXT NOT NULL DEFAULT 'self',
      activity TEXT,
      caption TEXT,
      outfit_summary TEXT,
      classification_version INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_photo_fp_unique
      ON companion_photo_fingerprints(companion_id, sha256, variant);
    CREATE INDEX IF NOT EXISTS idx_photo_fp_companion
      ON companion_photo_fingerprints(companion_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_photo_fp_photo_id
      ON companion_photo_fingerprints(companion_id, photo_id);
  `);
  const cols = db.pragma('table_info(companion_photo_fingerprints)');
  if (!cols.some(r => r.name === 'classification_version')) {
    db.exec('ALTER TABLE companion_photo_fingerprints ADD COLUMN classification_version INTEGER NOT NULL DEFAULT 1;');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_photo_fingerprint_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      variant TEXT NOT NULL DEFAULT 'original',
      fingerprint_id INTEGER REFERENCES companion_photo_fingerprints(id) ON DELETE CASCADE,
      sha256 TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      file_mtime_ms INTEGER,
      file_size INTEGER,
      classification_version INTEGER NOT NULL DEFAULT 2,
      indexed_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_photo_fp_src_unique
      ON companion_photo_fingerprint_sources(companion_id, file_path, variant);
    CREATE INDEX IF NOT EXISTS idx_photo_fp_src_fp
      ON companion_photo_fingerprint_sources(fingerprint_id);
  `);
}

export function upsertPhotoFingerprint({
  companionId,
  photoId = null,
  sourceKind,
  variant = 'original',
  filePath = null,
  sha256,
  dhash,
  vhash,
  colorSig,
  width = null,
  height = null,
  lowEntropy = false,
  subjectMode = 'self',
  activity = null,
  caption = null,
  outfitSummary = null,
  classificationVersion = 2,
  createdAt = Date.now(),
}) {
  if (!companionId || !sourceKind || !sha256 || !dhash || !vhash || !colorSig) return null;
  return getDb().prepare(`
    INSERT INTO companion_photo_fingerprints (
      companion_id, photo_id, source_kind, variant, file_path,
      sha256, dhash, vhash, color_sig, width, height, low_entropy,
      subject_mode, activity, caption, outfit_summary, classification_version, created_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(companion_id, sha256, variant) DO UPDATE SET
      photo_id = COALESCE(excluded.photo_id, companion_photo_fingerprints.photo_id),
      file_path = COALESCE(excluded.file_path, companion_photo_fingerprints.file_path),
      source_kind = CASE
        WHEN excluded.source_kind <> 'generated_legacy'
          AND (companion_photo_fingerprints.source_kind = 'generated_legacy' OR excluded.photo_id IS NOT NULL)
        THEN excluded.source_kind
        ELSE companion_photo_fingerprints.source_kind
      END,
      subject_mode = CASE
        WHEN companion_photo_fingerprints.source_kind = 'generated_legacy'
          AND companion_photo_fingerprints.classification_version < excluded.classification_version
        THEN COALESCE(excluded.subject_mode, companion_photo_fingerprints.subject_mode)
        WHEN excluded.subject_mode = 'legacy_photo' THEN companion_photo_fingerprints.subject_mode
        WHEN companion_photo_fingerprints.source_kind <> 'generated_legacy'
          AND excluded.source_kind = 'generated_legacy'
        THEN companion_photo_fingerprints.subject_mode
        ELSE COALESCE(excluded.subject_mode, companion_photo_fingerprints.subject_mode)
      END,
      classification_version = MAX(companion_photo_fingerprints.classification_version, excluded.classification_version),
      activity = COALESCE(excluded.activity, companion_photo_fingerprints.activity),
      caption = COALESCE(excluded.caption, companion_photo_fingerprints.caption),
      outfit_summary = COALESCE(excluded.outfit_summary, companion_photo_fingerprints.outfit_summary)
    RETURNING *
  `).get(
    companionId,
    photoId || null,
    sourceKind,
    variant || 'original',
    filePath || null,
    sha256,
    dhash,
    vhash,
    colorSig,
    width ?? null,
    height ?? null,
    lowEntropy ? 1 : 0,
    subjectMode || 'self',
    activity || null,
    caption || null,
    outfitSummary || null,
    Number(classificationVersion) || 2,
    Number(createdAt) || Date.now(),
  );
}

export function findPhotoFingerprintsBySha256(companionId, sha256) {
  if (!companionId || !sha256) return [];
  return getDb().prepare(`
    SELECT * FROM companion_photo_fingerprints
    WHERE companion_id = ? AND sha256 = ?
    ORDER BY created_at DESC, id DESC
  `).all(companionId, sha256);
}

export function listPhotoFingerprintSyncMeta(companionId) {
  if (!companionId) return [];
  return getDb().prepare(`
    SELECT id, file_path, photo_id, variant, sha256, source_kind, subject_mode, width, height, classification_version
    FROM companion_photo_fingerprints
    WHERE companion_id = ?
  `).all(companionId);
}

export function upsertPhotoFingerprintSource({
  companionId,
  filePath,
  variant = 'original',
  fingerprintId = null,
  sha256,
  sourceKind,
  fileMtimeMs = null,
  fileSize = null,
  classificationVersion = 2,
  indexedAt = Date.now(),
}) {
  if (!companionId || !filePath || !sha256 || !sourceKind) return null;
  return getDb().prepare(`
    INSERT INTO companion_photo_fingerprint_sources (
      companion_id, file_path, variant, fingerprint_id, sha256,
      source_kind, file_mtime_ms, file_size, classification_version, indexed_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(companion_id, file_path, variant) DO UPDATE SET
      fingerprint_id = COALESCE(excluded.fingerprint_id, companion_photo_fingerprint_sources.fingerprint_id),
      sha256 = excluded.sha256,
      source_kind = excluded.source_kind,
      file_mtime_ms = COALESCE(excluded.file_mtime_ms, companion_photo_fingerprint_sources.file_mtime_ms),
      file_size = COALESCE(excluded.file_size, companion_photo_fingerprint_sources.file_size),
      classification_version = MAX(companion_photo_fingerprint_sources.classification_version, excluded.classification_version),
      indexed_at = excluded.indexed_at
    RETURNING *
  `).get(
    companionId,
    filePath,
    variant || 'original',
    fingerprintId ?? null,
    sha256,
    sourceKind,
    fileMtimeMs ?? null,
    fileSize ?? null,
    Number(classificationVersion) || 2,
    Number(indexedAt) || Date.now(),
  );
}

export function listPhotoFingerprintSources(companionId) {
  if (!companionId) return [];
  return getDb().prepare(`
    SELECT
      s.file_path, s.variant, s.fingerprint_id, s.sha256, s.source_kind,
      s.file_mtime_ms, s.file_size, s.classification_version,
      f.width, f.height, f.photo_id
    FROM companion_photo_fingerprint_sources s
    LEFT JOIN companion_photo_fingerprints f ON f.id = s.fingerprint_id
    WHERE s.companion_id = ?
  `).all(companionId);
}

export function listLegacyUnclassifiedFingerprints(companionId, targetVersion = 2) {
  if (!companionId) return [];
  return getDb().prepare(`
    SELECT id, file_path, variant, sha256, source_kind, subject_mode, created_at, classification_version
    FROM companion_photo_fingerprints
    WHERE companion_id = ? AND source_kind = 'generated_legacy' AND classification_version < ?
  `).all(companionId, Number(targetVersion) || 2);
}

export function updatePhotoFingerprintClassification(id, {
  sourceKind,
  subjectMode,
  classificationVersion = 2,
}) {
  if (!id || !sourceKind || !subjectMode) return null;
  return getDb().prepare(`
    UPDATE companion_photo_fingerprints
    SET source_kind = ?, subject_mode = ?, classification_version = ?
    WHERE id = ?
    RETURNING *
  `).get(sourceKind, subjectMode, Number(classificationVersion) || 2, id) || null;
}

export function listPhotoFingerprints(companionId, { limit = 600 } = {}) {
  if (!companionId) return [];
  return getDb().prepare(`
    SELECT * FROM companion_photo_fingerprints
    WHERE companion_id = ?
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `).all(companionId, limit);
}

export function deletePhotoFingerprintsByKind(companionId, sourceKind) {
  if (!companionId || !sourceKind) return 0;
  const db = getDb();
  db.prepare(`
    DELETE FROM companion_photo_fingerprint_sources
    WHERE companion_id = ?
      AND (
        source_kind = ?
        OR fingerprint_id IN (
          SELECT id FROM companion_photo_fingerprints WHERE companion_id = ? AND source_kind = ?
        )
      )
  `).run(companionId, sourceKind, companionId, sourceKind);
  return db.prepare(`
    DELETE FROM companion_photo_fingerprints
    WHERE companion_id = ? AND source_kind = ?
  `).run(companionId, sourceKind).changes;
}

export function getAlbumPhotoById(id) {
  return getDb().prepare('SELECT * FROM companion_photo_album WHERE id=?').get(id) || null;
}

export function createAlbumPhotoJob({
  id = crypto.randomUUID(), companionId, recipientId = '', botId = '', sourceChannel = 'wechat',
  triggerMessageId, requestId = id, revision = 1, autoSend = sourceChannel !== 'web', promiseLoopId,
  kind, comboKey, itemIds = [], poseId, expressionId, shotMode, aspect, activity, caption, promptSummary,
  createdAt = Date.now(),
}) {
  return getDb().prepare(`
    INSERT INTO companion_photo_album (
      id, companion_id, recipient_id, bot_id, source_channel, trigger_message_id, request_id,
      revision, auto_send, promise_loop_id, kind, combo_key, item_ids_json, pose_id, expression_id,
      shot_mode, aspect, activity, caption, prompt_summary, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *
  `).get(id, companionId, recipientId, botId, sourceChannel, triggerMessageId, requestId,
    revision, autoSend ? 1 : 0, promiseLoopId, kind, comboKey, JSON.stringify(itemIds), poseId, expressionId,
    shotMode, aspect, activity, caption, promptSummary, createdAt, createdAt);
}

export function supersedeActiveAlbumJobsAndCreate(job) {
  const db = getDb();
  const { id = crypto.randomUUID(), companionId, recipientId = '', botId = '', requestId } = job;
  return db.transaction(() => {
    const previous = db.prepare(`
      UPDATE companion_photo_album SET is_superseded=1, superseded_by=?, auto_send=0, updated_at=?
      WHERE companion_id=? AND recipient_id=? AND bot_id=? AND request_id=? AND is_superseded=0
      RETURNING revision
    `).all(id, Date.now(), companionId, recipientId, botId, requestId);
    const revision = previous.reduce((max, row) => Math.max(max, row.revision + 1), 1);
    return createAlbumPhotoJob({ ...job, id, revision });
  }).immediate();
}

export function cancelActiveAlbumAutoSend({ companionId, recipientId, botId, requestId = null }) {
  const db = getDb();
  return db.transaction(() => {
    const cancelled = db.prepare(`
      UPDATE companion_photo_album SET auto_send=0, updated_at=?
      WHERE companion_id=? AND recipient_id=? AND bot_id=? AND (? IS NULL OR request_id=?)
        AND auto_send=1 AND is_superseded=0 AND generation_status IN ('generating','ready','degraded_ready')
        AND NOT EXISTS (SELECT 1 FROM companion_photo_deliveries WHERE photo_id=companion_photo_album.id AND status='accepted')
      RETURNING promise_loop_id
    `).all(Date.now(), companionId, recipientId, botId, requestId, requestId);
    const dismiss = db.prepare(`
      UPDATE companion_open_loops SET status='dismissed', updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND companion_id=? AND loop_kind='her_promise' AND status='open'
    `);
    for (const row of cancelled) if (row.promise_loop_id) dismiss.run(row.promise_loop_id, companionId);
    return cancelled.length;
  })();
}

export function linkAlbumPromise(id, loopId) {
  return getDb().prepare(`
    UPDATE companion_photo_album SET promise_loop_id=?, updated_at=? WHERE id=? RETURNING *
  `).get(loopId, Date.now(), id);
}

export function markAlbumPhotoReady(id, {
  filePath, r2Key, publicUrl, width, height, degraded, degradedReason, comboKey, itemIds,
  poseId, expressionId, shotMode, aspect, activity, caption, promptSummary,
}) {
  const now = Date.now();
  return getDb().prepare(`
    UPDATE companion_photo_album SET generation_status=?, degraded_reason=?, file_path=?, r2_key=?, public_url=?,
      width=?, height=?, combo_key=COALESCE(?,combo_key), item_ids_json=COALESCE(?,item_ids_json),
      pose_id=COALESCE(?,pose_id), expression_id=COALESCE(?,expression_id), shot_mode=COALESCE(?,shot_mode),
      aspect=COALESCE(?,aspect), activity=COALESCE(?,activity), caption=COALESCE(?,caption),
      prompt_summary=COALESCE(?,prompt_summary), ready_at=?, updated_at=?
    WHERE id=? AND generation_status='generating' RETURNING *
  `).get(degraded ? 'degraded_ready' : 'ready', degradedReason, filePath, r2Key, publicUrl, width, height,
    comboKey, itemIds ? JSON.stringify(itemIds) : null, poseId, expressionId, shotMode, aspect, activity, caption,
    promptSummary, now, now, id);
}

export function markAlbumPhotoFailed(id, { errorMessage }) {
  return getDb().prepare(`
    UPDATE companion_photo_album SET generation_status='gen_failed', error_message=?, updated_at=?
    WHERE id=? AND generation_status='generating' RETURNING *
  `).get(errorMessage, Date.now(), id);
}

export function markInterruptedAlbumJobsUnknown() {
  return getDb().prepare(`
    UPDATE companion_photo_album SET generation_status='unknown', auto_send=0, updated_at=?
    WHERE generation_status='generating'
  `).run(Date.now()).changes;
}

// 列名来自固定白名单，查询值全部绑定。毫秒时间相同时按插入顺序倒排。
export function listAlbumCandidates(filters) {
  const conditions = ['companion_id=?'];
  const values = [filters.companionId];
  if (!filters.includeSuperseded) conditions.push('is_superseded=0');
  for (const [key, column] of Object.entries({
    recipientId: 'recipient_id', botId: 'bot_id', requestId: 'request_id', kind: 'kind',
    comboKey: 'combo_key', poseId: 'pose_id', expressionId: 'expression_id', shotMode: 'shot_mode',
    triggerMessageId: 'trigger_message_id', generationStatus: 'generation_status', sourceChannel: 'source_channel',
  })) {
    if (filters[key] === undefined) continue;
    conditions.push(column + ' IS ?');
    values.push(filters[key]);
  }
  if (filters.undeliveredReady) {
    conditions.push("generation_status IN ('ready','degraded_ready')",
      "NOT EXISTS (SELECT 1 FROM companion_photo_deliveries WHERE photo_id=companion_photo_album.id AND status='accepted')");
  }
  if (filters.withPose) conditions.push("pose_id IS NOT NULL AND pose_id<>''");
  return getDb().prepare(`
    SELECT * FROM companion_photo_album WHERE ${conditions.join(' AND ')}
    ORDER BY created_at DESC, rowid DESC LIMIT ?
  `).all(...values, filters.limit ?? 50);
}

export function findLatestAlbumCandidate(filters) {
  return listAlbumCandidates({ ...filters, limit: 1 })[0] || null;
}

export function getActiveGeneratingAlbumJob(filters) {
  return findLatestAlbumCandidate({ ...filters, includeSuperseded: false, generationStatus: 'generating' });
}

export function listRecentAlbumPoseIds(filters) {
  const rows = listAlbumCandidates({ limit: 5, ...filters, withPose: true, includeSuperseded: true });
  return [...new Set(rows.map(row => row.pose_id))];
}

export function listUndeliveredReadyAlbumPhotos(filters) {
  return listAlbumCandidates({ ...filters, undeliveredReady: true });
}

export function createPhotoDelivery({ photoId, reason = 'initial', triggerMessageId }) {
  const now = Date.now();
  return getDb().prepare(`
    INSERT INTO companion_photo_deliveries (
      photo_id, companion_id, bot_id, recipient_id, trigger_message_id, reason, created_at, updated_at
    ) SELECT id, companion_id, bot_id, recipient_id, COALESCE(?,trigger_message_id), ?, ?, ?
      FROM companion_photo_album WHERE id=? RETURNING *
  `).get(triggerMessageId, reason, now, now, photoId);
}

export function updatePhotoDeliveryStatus(id, {
  status, clientId, httpStatus, errcode, lastError, attemptCount = status.startsWith('skipped_') ? 0 : 1,
}) {
  const now = Date.now();
  return getDb().prepare(`
    UPDATE companion_photo_deliveries SET status=?, client_id=?, http_status=?, errcode=?, last_error=?,
      attempt_count=?, accepted_at=?, updated_at=? WHERE id=? AND status='pending' RETURNING *
  `).get(status, clientId, httpStatus, errcode, lastError, attemptCount, status === 'accepted' ? now : null, now, id);
}

export function hasAcceptedDelivery(photoId) {
  return !!getDb().prepare(`
    SELECT 1 FROM companion_photo_deliveries WHERE photo_id=? AND status='accepted' LIMIT 1
  `).get(photoId);
}

// 必须在删除事务内收集引用，待提交后再删除本地文件和远端对象。
export function deleteCompanionAlbum(companionId, cleaned = {}) {
  const db = getDb();
  const assets = db.prepare('SELECT file_path, r2_key FROM companion_photo_album WHERE companion_id=?').all(companionId);
  cleaned.companion_photo_fingerprint_sources = db.prepare('DELETE FROM companion_photo_fingerprint_sources WHERE companion_id=?').run(companionId).changes;
  cleaned.companion_photo_fingerprints = db.prepare('DELETE FROM companion_photo_fingerprints WHERE companion_id=?').run(companionId).changes;
  cleaned.companion_photo_deliveries = db.prepare('DELETE FROM companion_photo_deliveries WHERE companion_id=?').run(companionId).changes;
  cleaned.companion_photo_album = db.prepare('DELETE FROM companion_photo_album WHERE companion_id=?').run(companionId).changes;
  return assets.flatMap(row => [row.file_path, row.r2_key && `r2://${row.r2_key}`]).filter(Boolean);
}

const ALBUM_CATEGORY_SQL = Object.freeze({
  all: '1=1',
  selfie: "kind = 'selfie' AND request_id NOT LIKE 'legacy:%'",
  wardrobe: "kind IN ('wardrobe_tryon','today_ootd','delivery_unbox') AND request_id NOT LIKE 'legacy:%'",
  scenery: "kind = 'scenery' AND request_id NOT LIKE 'legacy:%'",
  date: "kind = 'date_photo' AND request_id NOT LIKE 'legacy:%'",
  legacy: "request_id LIKE 'legacy:%'",
});
const VALID_ALBUM_KINDS = new Set(['selfie', 'scenery', 'wardrobe_tryon', 'today_ootd', 'delivery_unbox', 'date_photo']);

export function listAlbumPhotosPage({ companionId, category = 'all', limit = 60, offset = 0 } = {}) {
  const db = getDb();
  const safeCategory = Object.hasOwn(ALBUM_CATEGORY_SQL, category) ? category : 'all';
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit) || 60), 1), 120);
  const safeOffset = Math.max(Math.trunc(Number(offset) || 0), 0);
  const catClause = ALBUM_CATEGORY_SQL[safeCategory];

  const items = db.prepare(`
    SELECT p.*,
      (SELECT COUNT(*) FROM companion_photo_deliveries d WHERE d.photo_id = p.id AND d.status = 'accepted') AS delivered_count,
      (SELECT MAX(d.accepted_at) FROM companion_photo_deliveries d WHERE d.photo_id = p.id AND d.status = 'accepted') AS last_delivered_at
    FROM companion_photo_album p
    WHERE p.companion_id = ? AND p.generation_status IN ('ready','degraded_ready') AND (${catClause})
    ORDER BY p.created_at DESC, p.rowid DESC
    LIMIT ? OFFSET ?
  `).all(companionId, safeLimit, safeOffset);

  const countRow = db.prepare(`
    SELECT
      COUNT(*) AS all_count,
      COALESCE(SUM(CASE WHEN kind = 'selfie' AND request_id NOT LIKE 'legacy:%' THEN 1 ELSE 0 END), 0) AS selfie_count,
      COALESCE(SUM(CASE WHEN kind IN ('wardrobe_tryon','today_ootd','delivery_unbox') AND request_id NOT LIKE 'legacy:%' THEN 1 ELSE 0 END), 0) AS wardrobe_count,
      COALESCE(SUM(CASE WHEN kind = 'scenery' AND request_id NOT LIKE 'legacy:%' THEN 1 ELSE 0 END), 0) AS scenery_count,
      COALESCE(SUM(CASE WHEN kind = 'date_photo' AND request_id NOT LIKE 'legacy:%' THEN 1 ELSE 0 END), 0) AS date_count,
      COALESCE(SUM(CASE WHEN request_id LIKE 'legacy:%' THEN 1 ELSE 0 END), 0) AS legacy_count
    FROM companion_photo_album
    WHERE companion_id = ? AND generation_status IN ('ready','degraded_ready')
  `).get(companionId) || {};

  const counts = {
    all: Number(countRow.all_count) || 0,
    selfie: Number(countRow.selfie_count) || 0,
    wardrobe: Number(countRow.wardrobe_count) || 0,
    scenery: Number(countRow.scenery_count) || 0,
    date: Number(countRow.date_count) || 0,
    legacy: Number(countRow.legacy_count) || 0,
  };
  const total = counts[safeCategory] ?? counts.all;
  return {
    items,
    total,
    counts,
    hasMore: safeOffset + items.length < total,
  };
}

export function getAlbumPhotoForCompanion(companionId, photoId) {
  if (!companionId || !photoId) return null;
  return getDb().prepare(`
    SELECT p.*,
      (SELECT COUNT(*) FROM companion_photo_deliveries d WHERE d.photo_id = p.id AND d.status = 'accepted') AS delivered_count,
      (SELECT MAX(d.accepted_at) FROM companion_photo_deliveries d WHERE d.photo_id = p.id AND d.status = 'accepted') AS last_delivered_at
    FROM companion_photo_album p
    WHERE p.companion_id = ? AND p.id = ?
  `).get(companionId, String(photoId)) || null;
}

export function listAlbumFileAndR2Index(companionId) {
  if (!companionId) return [];
  return getDb().prepare(`
    SELECT id, request_id, file_path, r2_key, generation_status
    FROM companion_photo_album
    WHERE companion_id = ?
  `).all(companionId);
}

export function findAlbumPhotoByLegacyKey(companionId, requestId, filePath = null) {
  if (!companionId || !requestId) return null;
  return getDb().prepare(`
    SELECT * FROM companion_photo_album
    WHERE companion_id = ? AND (request_id = ? OR (? IS NOT NULL AND file_path = ?))
    LIMIT 1
  `).get(companionId, requestId, filePath || null, filePath || null) || null;
}

const ALBUM_DELETED_LEGACY_MAX = 2000;

export function getDeletedLegacyPhotoNames(companionId) {
  if (!companionId) return new Set();
  try {
    const row = getDb().prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(`album_deleted_legacy:${companionId}`);
    if (!row?.value) return new Set();
    const parsed = JSON.parse(row.value);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.map(v => (typeof v === 'string' ? path.basename(v.trim()) : '')).filter(Boolean));
  } catch {
    return new Set();
  }
}

function recordDeletedLegacyPhotoNames(db, companionId, names = []) {
  const incoming = names
    .map(v => (typeof v === 'string' ? path.basename(v.trim()) : ''))
    .filter(Boolean);
  if (!companionId || !incoming.length) return;
  const key = `album_deleted_legacy:${companionId}`;
  let current = [];
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
    if (row?.value) {
      const parsed = JSON.parse(row.value);
      if (Array.isArray(parsed)) {
        current = parsed.map(v => (typeof v === 'string' ? path.basename(v.trim()) : '')).filter(Boolean);
      }
    }
  } catch {
    current = [];
  }
  const seen = new Set(current);
  let changed = false;
  for (const name of incoming) {
    if (!seen.has(name)) {
      seen.add(name);
      current.push(name);
      changed = true;
    }
  }
  if (!changed) return;
  const capped = current.length > ALBUM_DELETED_LEGACY_MAX ? current.slice(-ALBUM_DELETED_LEGACY_MAX) : current;
  db.prepare(`
    INSERT INTO app_settings (key, value, value_type, secret, updated_at)
    VALUES (?, ?, 'json', 0, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      value_type = 'json',
      secret = 0,
      updated_at = CURRENT_TIMESTAMP
  `).run(key, JSON.stringify(capped));
}

export function backfillLegacyAlbumPhotoR2({
  companionId, photoId, r2Key, publicUrl = null, width = null, height = null, aspect = null, shotMode = null,
}) {
  if (!companionId || !photoId || !r2Key) return null;
  return getDb().prepare(`
    UPDATE companion_photo_album
    SET r2_key = ?,
        public_url = COALESCE(?, public_url),
        width = COALESCE(width, ?),
        height = COALESCE(height, ?),
        aspect = COALESCE(aspect, ?),
        shot_mode = COALESCE(shot_mode, ?),
        updated_at = ?
    WHERE id = ? AND companion_id = ? AND (r2_key IS NULL OR r2_key = '')
    RETURNING *
  `).get(r2Key, publicUrl || null, width ?? null, height ?? null, aspect || null, shotMode || null, Date.now(), String(photoId), companionId) || null;
}

export function hasAnyAlbumPhotoByR2Key(companionId, r2Key) {
  if (!companionId || !r2Key) return false;
  return !!getDb().prepare(
    'SELECT 1 FROM companion_photo_album WHERE companion_id = ? AND r2_key = ? LIMIT 1'
  ).get(companionId, String(r2Key));
}

export function upsertLegacyAlbumPhoto({
  companionId, fileName, filePath, kind = 'selfie', r2Key = null, publicUrl = null,
  width = null, height = null, aspect = null, shotMode = null, activity = null, caption = null,
  createdAt = Date.now(),
}) {
  const db = getDb();
  const requestId = `legacy:${fileName}`;
  const safeKind = VALID_ALBUM_KINDS.has(kind) ? kind : 'selfie';
  const safeCreatedAt = Number.isFinite(Number(createdAt)) ? Number(createdAt) : Date.now();
  const now = Date.now();

  return db.transaction(() => {
    const existing = findAlbumPhotoByLegacyKey(companionId, requestId, filePath);
    if (existing) {
      if (!existing.r2_key && r2Key) {
        const updated = db.prepare(`
          UPDATE companion_photo_album
          SET r2_key = ?,
              public_url = COALESCE(?, public_url),
              width = COALESCE(width, ?),
              height = COALESCE(height, ?),
              aspect = COALESCE(aspect, ?),
              shot_mode = COALESCE(shot_mode, ?),
              updated_at = ?
          WHERE id = ? AND companion_id = ?
          RETURNING *
        `).get(r2Key, publicUrl || null, width ?? null, height ?? null, aspect || null, shotMode || null, now, existing.id, companionId);
        return { status: 'backfilled', photo: updated };
      }
      return { status: 'skipped', photo: existing };
    }

    const id = crypto.randomUUID();
    const inserted = db.prepare(`
      INSERT INTO companion_photo_album (
        id, companion_id, recipient_id, bot_id, source_channel, trigger_message_id, request_id,
        revision, is_superseded, auto_send, generation_status, kind, combo_key, item_ids_json,
        pose_id, expression_id, shot_mode, aspect, activity, caption, prompt_summary,
        file_path, r2_key, public_url, width, height, created_at, ready_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      RETURNING *
    `).get(
      id, companionId, '', '', 'web', null, requestId,
      1, 0, 0, 'ready', safeKind, null, '[]',
      null, null, shotMode || null, aspect || null, activity || null, caption || null, null,
      filePath, r2Key || null, publicUrl || null, width ?? null, height ?? null,
      safeCreatedAt, safeCreatedAt, now,
    );
    return { status: 'imported', photo: inserted };
  })();
}

export function deleteAlbumPhotoById(companionId, photoId) {
  if (!companionId || !photoId) return null;
  const db = getDb();
  const idStr = String(photoId);
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM companion_photo_album WHERE companion_id = ? AND id = ?').get(companionId, idStr);
    if (!row) return null;

    let sharedLocal = false;
    let localPathToDelete = row.file_path || null;
    if (localPathToDelete) {
      const otherAlbumFile = db.prepare(
        'SELECT 1 FROM companion_photo_album WHERE companion_id = ? AND id <> ? AND file_path = ? LIMIT 1'
      ).get(companionId, idStr, localPathToDelete);
      const wardrobeSourceFile = db.prepare(
        'SELECT 1 FROM companion_wardrobe WHERE companion_id = ? AND source_image_path = ? LIMIT 1'
      ).get(companionId, localPathToDelete);
      if (otherAlbumFile || wardrobeSourceFile) {
        sharedLocal = true;
        localPathToDelete = null;
      }
    }

    let sharedR2 = false;
    let r2KeyToDelete = row.r2_key || null;
    if (r2KeyToDelete) {
      const otherAlbumR2 = db.prepare(
        'SELECT 1 FROM companion_photo_album WHERE companion_id = ? AND id <> ? AND r2_key = ? LIMIT 1'
      ).get(companionId, idStr, r2KeyToDelete);
      const wardrobeSourceR2 = db.prepare(
        `SELECT 1 FROM companion_wardrobe
         WHERE companion_id = ?
           AND ((? IS NOT NULL AND source_public_url = ?) OR instr(COALESCE(source_public_url, ''), ?) > 0)
         LIMIT 1`
      ).get(companionId, row.public_url || null, row.public_url || null, r2KeyToDelete);
      if (otherAlbumR2 || wardrobeSourceR2) {
        sharedR2 = true;
        r2KeyToDelete = null;
      }
    }

    if (row.file_path || row.public_url) {
      const fp = row.file_path || null;
      const pub = row.public_url || null;
      db.prepare(`
        UPDATE companion_wardrobe
        SET tryon_image_path = CASE WHEN ? IS NOT NULL AND tryon_image_path = ? THEN NULL ELSE tryon_image_path END,
            tryon_public_url = CASE WHEN ? IS NOT NULL AND tryon_public_url = ? THEN NULL ELSE tryon_public_url END,
            updated_at = CURRENT_TIMESTAMP
        WHERE companion_id = ?
          AND ((? IS NOT NULL AND tryon_image_path = ?) OR (? IS NOT NULL AND tryon_public_url = ?))
      `).run(fp, fp, pub, pub, companionId, fp, fp, pub, pub);

      db.prepare(`
        UPDATE companion_wardrobe_sets
        SET cover_image_path = CASE WHEN ? IS NOT NULL AND cover_image_path = ? THEN NULL ELSE cover_image_path END,
            cover_public_url = CASE WHEN ? IS NOT NULL AND cover_public_url = ? THEN NULL ELSE cover_public_url END,
            updated_at = CURRENT_TIMESTAMP
        WHERE companion_id = ?
          AND ((? IS NOT NULL AND cover_image_path = ?) OR (? IS NOT NULL AND cover_public_url = ?))
      `).run(fp, fp, pub, pub, companionId, fp, fp, pub, pub);
    }

    db.prepare(`
      DELETE FROM companion_photo_fingerprints
      WHERE companion_id = ? AND (photo_id = ? OR (? IS NOT NULL AND file_path = ?))
    `).run(companionId, idStr, row.file_path || null, row.file_path || null);

    if (row.file_path) {
      db.prepare(`
        DELETE FROM companion_photo_fingerprint_sources
        WHERE companion_id = ? AND file_path = ?
      `).run(companionId, row.file_path);
    }

    if (String(row.request_id || '').startsWith('legacy:')) {
      recordDeletedLegacyPhotoNames(db, companionId, [
        row.request_id.slice('legacy:'.length),
        row.file_path ? path.basename(row.file_path) : '',
      ]);
    }

    db.prepare('DELETE FROM companion_photo_album WHERE companion_id = ? AND id = ?').run(companionId, idStr);
    return { photo: row, localPathToDelete, r2KeyToDelete, sharedLocal, sharedR2 };
  })();
}

// ─── v1.21.2 PR-D: 照片尺寸流水（比例防回归——'1:1 错了大半个月才被肉眼发现，
// 下次要自己跳出来'）。arc-digest 读它出各机位比例分布。───────────────────────
function migratePhotoLog() {
  // getDb() 而非裸 db：确保模块级 db 已初始化（懒加载 footgun——db 未初始化时裸
  // db.exec 抛 TypeError，被 insertPhotoLog 的 fail-open 吞掉成静默不落库）。
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS companion_photo_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL,
      file TEXT, shot_mode TEXT, aspect TEXT,
      width INTEGER, height INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_photo_log ON companion_photo_log(companion_id, created_at DESC);
  `);
  // v1.21.6 PR-A: 品类落库——proactive 加权采样命中的品类 id（user 索图为 null），
  // 让"近 7 天品类分布"可观察、配比漂移可监控。
  addColIfMissing('companion_photo_log', 'category', 'TEXT');
}

/** 照片尺寸流水写入（fail-open） */
export function insertPhotoLog(companionId, { file, shotMode, aspect, width, height, category } = {}) {
  try {
    migratePhotoLog();
    getDb().prepare(`
      INSERT INTO companion_photo_log (companion_id, file, shot_mode, aspect, width, height, category, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(companionId, file || null, shotMode || null, aspect || null,
      width ?? null, height ?? null, category || null, new Date().toISOString());
  } catch { /* 流水失败不致命 */ }
}

export function listPhotoLogs(companionId, { limit = 1000 } = {}) {
  if (!companionId) return [];
  try {
    migratePhotoLog();
    return getDb().prepare(`
      SELECT file, shot_mode, aspect, category, width, height, created_at
      FROM companion_photo_log
      WHERE companion_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(companionId, limit);
  } catch {
    return [];
  }
}

/**
 * 近 N 天各品类已发条数（weeklyCap 用，fail-open 失败返回 {}）。
 * v1.21.6 PR-A: proactive 加权采样按周封顶（如「想到你」每周≤2）。
 */
export function getCategorySendCounts(companionId, { days = 7, now = Date.now() } = {}) {
  try {
    migratePhotoLog();
    const sinceIso = new Date(now - days * 86400_000).toISOString();
    const rows = getDb().prepare(`
      SELECT category, COUNT(*) AS n FROM companion_photo_log
      WHERE companion_id = ? AND category IS NOT NULL AND created_at >= ?
      GROUP BY category
    `).all(companionId, sinceIso);
    const out = {};
    for (const r of rows) out[r.category] = r.n;
    return out;
  } catch { return {}; }
}

/** 近 N 天照片品类分布（digest 用，含 user 索图的未分类桶；fail-open → []） */
export function getPhotoCategoryDistribution({ days = 7, now = Date.now() } = {}) {
  try {
    migratePhotoLog();
    const sinceIso = new Date(now - days * 86400_000).toISOString();
    return getDb().prepare(`
      SELECT COALESCE(category, '(user请求/未分类)') AS category, COUNT(*) AS n
      FROM companion_photo_log WHERE created_at >= ?
      GROUP BY category ORDER BY n DESC
    `).all(sinceIso);
  } catch { return []; }
}

// ─── v1.21.4 PR-W1: current_works 档案（她手头在看/在做的事；设计 docs/V1214_DESIGN.md §5）─
// 作品类条目入档前过 webSearch 真实性验证（约束 1），搜不到降级 generic 泛读态、绝不带
// 虚构名入档。档案由生命周期任务独占写入——**故意不进 ALLOWED_FIELDS**，防 dashboard
// 一拨就"换书"绕过验证（照 arc_state 范式）。progress/evidence 入库过 filterForStorage。
function migrateCurrentWorks() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS companion_current_works (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id    INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      kind            TEXT NOT NULL,        -- book|series|anime|game|craft
      title           TEXT NOT NULL,        -- 作品名（craft 为自由文本）
      creator         TEXT,                 -- 作者/出品方（验证锚；craft 为 null）
      verify_status   TEXT NOT NULL,        -- verified|generic|skip
      verify_evidence TEXT,                 -- 命中 snippet 截断存证（≤300 字，审计用）
      progress_note   TEXT,                 -- 进度一句话（表达层唯一引用源）
      status          TEXT NOT NULL DEFAULT 'active',   -- active|finished|dropped
      started_at      TEXT NOT NULL,
      last_mentioned_at TEXT,
      finished_at     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_current_works_comp ON companion_current_works(companion_id, status);
  `);
}

/** 插入档案（progress/evidence 过 filterForStorage——隐私全口子承诺不破例） */
export function insertCurrentWork(companionId, { kind, title, creator, verifyStatus, verifyEvidence, progressNote, startedAt } = {}) {
  const ev = verifyEvidence ? (filterForStorage(String(verifyEvidence).slice(0, 300)).text || '') : null;
  const pn = progressNote ? (filterForStorage(String(progressNote)).text || '') : null;
  return getDb().prepare(`
    INSERT INTO companion_current_works (companion_id, kind, title, creator, verify_status, verify_evidence, progress_note, status, started_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
  `).run(companionId, kind, title, creator || null, verifyStatus, ev, pn, startedAt || new Date().toISOString()).lastInsertRowid;
}

/** active 档案（companionSummary 展示 + 槽位判定） */
export function getActiveCurrentWorks(companionId) {
  return getDb().prepare(`SELECT * FROM companion_current_works WHERE companion_id = ? AND status = 'active' ORDER BY started_at`).all(companionId);
}

/** 换状态（finished/dropped 写 finished_at） */
export function setCurrentWorkStatus(workId, status) {
  return getDb().prepare(`
    UPDATE companion_current_works
    SET status = ?, finished_at = CASE WHEN ? IN ('finished','dropped') THEN ? ELSE finished_at END
    WHERE id = ?`).run(status, status, new Date().toISOString(), workId).changes;
}

/** 推进进度文案（PR-W5 §7 进行中；progress_note 过隐私过滤，与入档同口径） */
export function setCurrentWorkProgress(workId, note) {
  const pn = note ? (filterForStorage(String(note)).text || '') : null;
  return getDb().prepare(`UPDATE companion_current_works SET progress_note = ? WHERE id = ?`).run(pn, workId).changes;
}

export function listRecentCurrentWorks(companionId, limit = 20) {
  return getDb()
    .prepare(`SELECT * FROM companion_current_works WHERE companion_id = ? ORDER BY COALESCE(finished_at, started_at) DESC, id DESC LIMIT ?`)
    .all(companionId, Math.max(1, Math.min(100, Number(limit) || 20)));
}

export function retireCurrentWorkForCompanion(companionId, workId, status = 'finished') {
  const targetStatus = status === 'dropped' ? 'dropped' : 'finished';
  return getDb().prepare(`
    UPDATE companion_current_works
    SET status = ?, finished_at = COALESCE(finished_at, ?)
    WHERE id = ? AND companion_id = ?
  `).run(targetStatus, new Date().toISOString(), Number(workId), companionId).changes;
}

/**
 * 验证缓存：任意 companion 已 verified 的 (title,creator) → 免重搜（缓存即表本身，永不过期；只缓正结果）。
 *
 * ⚠ 缓存键 normalize 约定（2026-06-13，#312 后补；防重蹈）：`title` 既是展示名又是验证缓存键，
 * 是**精确匹配**。读写两端的 key 必须先 `stripBrackets` 归一——查询侧（verifyWorkCandidate 传
 * `stripBrackets(title)`）+ 入库侧（ensureCurrentWorks 入库前 `stripBrackets(chosen.title)`）都已归一。
 * 否则《活着》与"活着"分裂成两个键、缓存 miss、同书每次重搜烧 Tavily（生产实锤：《小王子》/《草莓人生》）。
 * **新增任何缓存读/写点务必沿用此约定**（key 先 stripBrackets 再读写）。
 */
export function findVerifiedWork(title, creator) {
  return getDb().prepare(`
    SELECT title, creator, verify_evidence FROM companion_current_works
    WHERE verify_status = 'verified' AND title = ? AND IFNULL(creator,'') = IFNULL(?, '') LIMIT 1
  `).get(String(title || ''), creator == null ? null : String(creator));
}

/**
 * 近 N 天「其他 companion」已选的 verified 作品名（换档生成多样性降权用——
 * 防 13 角色扎堆同一本《百年孤独》）。只取 verified（generic 是题材不指名、craft 自由文本，
 * 不参与作品雷同判定）；排除自己（自己的在 existing 里）。fail-open 返回 []。
 */
export function getRecentWorkTitles(companionId, { days = 14, now = Date.now(), limit = 30 } = {}) {
  try {
    const sinceIso = new Date(now - days * 86400_000).toISOString();
    return getDb().prepare(`
      SELECT title, COUNT(*) AS n FROM companion_current_works
      WHERE verify_status = 'verified' AND companion_id != ? AND started_at >= ?
      GROUP BY title ORDER BY n DESC, title LIMIT ?
    `).all(companionId, sinceIso, Math.max(1, limit | 0)).map(r => r.title).filter(Boolean);
  } catch { return []; }
}

// ─── v1.22 PR-L1: life_state 身体状态档案（设计 docs/LIFE_STATE_DESIGN.md §2.1）─────
// 「档案即事实源」从作品扩展到健康层。表**不进 ALLOWED_FIELDS**、不开通用 PATCH——
// 身体状态由生命周期任务独占写入（防 dashboard 一拨就"来姨妈/好了"伪造状态绕过周期，
// 照 arc_state / current_works 范式）；note 入库过 filterForStorage（隐私全口子不破例）；
// 人设导出不带（运行时关系/身体状态先例，尤涉隐私）。
function migrateLifeState() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS companion_life_state (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id    INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      kind            TEXT NOT NULL,        -- period|minor_illness|injury
      phase           TEXT NOT NULL,        -- kind 内阶段（period: premenstrual|menstrual|recovering）
      severity        INTEGER NOT NULL DEFAULT 1,   -- 1-4，同 arc 标尺
      disclosed       INTEGER NOT NULL DEFAULT 0,   -- 是否已对用户披露过（披露门控状态，PR-L2）
      note            TEXT,                 -- 一句话状态，表达层唯一引用源
      started_at      TEXT NOT NULL,
      expected_end_at TEXT,                 -- 确定性康复/结束锚
      next_onset_at   TEXT,                 -- 仅周期性 kind（period）：下次起点锚（PR-L2）
      status          TEXT NOT NULL DEFAULT 'active',   -- active|resolved
      created_at      TEXT NOT NULL,
      resolved_at     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_life_state_comp ON companion_life_state(companion_id, status);
  `);
}

/** 插入身体状态档案（note 过 filterForStorage——隐私全口子承诺不破例）。onset 调用方=PR-L2。 */
export function insertLifeState(companionId, { kind, phase, severity = 1, note, startedAt, expectedEndAt, nextOnsetAt } = {}) {
  const nt = note ? (filterForStorage(String(note)).text || '') : null;
  const now = new Date().toISOString();
  return getDb().prepare(`
    INSERT INTO companion_life_state (companion_id, kind, phase, severity, note, started_at, expected_end_at, next_onset_at, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
  `).run(companionId, kind, phase, severity, nt, startedAt || now, expectedEndAt || null, nextOnsetAt || null, now).lastInsertRowid;
}

/** active 身体状态档案（#317 四档 gate 查档案 + 表达层注入 + 槽位判定的唯一来源） */
export function getActiveLifeStates(companionId) {
  return getDb().prepare(`SELECT * FROM companion_life_state WHERE companion_id = ? AND status = 'active' ORDER BY started_at`).all(companionId);
}

/** 推进 phase（生命周期 tick 用；可顺带更新 note，过隐私过滤同口径） */
export function setLifeStatePhase(stateId, phase, note) {
  if (note != null) {
    const nt = filterForStorage(String(note)).text || '';
    return getDb().prepare(`UPDATE companion_life_state SET phase = ?, note = ? WHERE id = ?`).run(phase, nt, stateId).changes;
  }
  return getDb().prepare(`UPDATE companion_life_state SET phase = ? WHERE id = ?`).run(phase, stateId).changes;
}

/** 归档（到点结束 → 回健康基线；period 续期算 next_onset = PR-L2） */
export function resolveLifeState(stateId) {
  return getDb().prepare(`UPDATE companion_life_state SET status = 'resolved', resolved_at = ? WHERE id = ?`).run(new Date().toISOString(), stateId).changes;
}

export function listRecentLifeStates(companionId, limit = 20) {
  return getDb()
    .prepare(`SELECT * FROM companion_life_state WHERE companion_id = ? ORDER BY COALESCE(resolved_at, created_at) DESC, id DESC LIMIT ?`)
    .all(companionId, Math.max(1, Math.min(100, Number(limit) || 20)));
}

export function resolveLifeStateForCompanion(companionId, stateId) {
  return getDb()
    .prepare(`UPDATE companion_life_state SET status = 'resolved', resolved_at = ? WHERE id = ? AND companion_id = ?`)
    .run(new Date().toISOString(), Number(stateId), companionId).changes;
}

/** arc 信号流水写入（静默失败，不阻塞主链路） */
export function insertArcSignalLog(companionId, row = {}) {
  try {
    let brief = String(row.userTextBrief || '').slice(0, 60);
    if (brief) {
      const pf = filterForStorage(brief);
      brief = pf.store ? pf.text : '';
    }
    getDb().prepare(`
      INSERT INTO companion_arc_signal_log
        (companion_id, signal_kind, severity, state_before, state_after, reason, inner_tone, perceived_hurt, user_text_brief, pms_shadow, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      companionId, row.signalKind || null, row.severity ?? null,
      row.stateBefore || null, row.stateAfter || null, row.reason || null,
      row.innerTone || null, row.perceivedHurt ?? null, brief || null,
      row.pmsShadow || null,            // v1.22 PR-L3 PMS shadow JSON（无原始用户文本，批注⑤）
      new Date().toISOString(),
    );
    // 轻量轮转：超 200 条删最老的
    getDb().prepare(`
      DELETE FROM companion_arc_signal_log WHERE companion_id = ? AND id NOT IN (
        SELECT id FROM companion_arc_signal_log WHERE companion_id = ? ORDER BY id DESC LIMIT 200
      )
    `).run(companionId, companionId);
  } catch { /* debug 流水失败不致命 */ }
}

// ─── v1.21.3 PR-E: proactive 素材指纹账本（跨天素材级去重）──────────────────
// 背景：「橘猫像小汤圆」同一个梗 3 天 3 次——措辞次次不同，trigram 撞车检测
// （只比近 5 条原文）抓不到；根因是 pinned 高权重记忆每次必进召回候选。
// 账本记"哪条素材在哪次主动消息里被引用过"，召回层按素材 ID 冷却 N 天。
// 这是运营流水不是人格：不进人设导出（persona_export 白名单不收，勿加）。
// 冷却过滤只挂 proactive 召回点——对话召回绝不过滤（主动两周不提小汤圆是克制，
// 他聊起小汤圆她接不住是失忆）。
function migrateProactiveMaterialLog() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS companion_proactive_material_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL,
      material_ids TEXT NOT NULL,    -- JSON 数组，带类型前缀：["mem:123","loop:45"]
      kind TEXT,                     -- 当次 proactive kind（仅观察，不参与冷却判定）
      scene TEXT,                    -- 当次场景（仅观察，不参与冷却判定）
      used_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_proactive_material_log
      ON companion_proactive_material_log(companion_id, used_at DESC);
  `);
}

/** 素材指纹落账（fail-open：账本失败绝不阻断主动消息链路） */
export function insertProactiveMaterialLog(companionId, { materialIds, kind, scene, nowIso } = {}) {
  try {
    const ids = (Array.isArray(materialIds) ? materialIds : []).map(String).filter(Boolean);
    if (!ids.length) return;
    migrateProactiveMaterialLog();
    getDb().prepare(`
      INSERT INTO companion_proactive_material_log (companion_id, material_ids, kind, scene, used_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(companionId, JSON.stringify(ids), kind || null, scene || null,
      nowIso || new Date().toISOString());
    // 轻量轮转：每 companion 留 200 条
    getDb().prepare(`
      DELETE FROM companion_proactive_material_log WHERE companion_id = ? AND id NOT IN (
        SELECT id FROM companion_proactive_material_log WHERE companion_id = ? ORDER BY id DESC LIMIT 200
      )
    `).run(companionId, companionId);
  } catch { /* 运营流水失败不致命 */ }
}

/** 近 N 天主动消息引用过的素材 ID 集合（fail-open：失败返回空集=不冷却） */
export function getRecentlyUsedMaterialIds(companionId, { days = 14, now = Date.now() } = {}) {
  try {
    migrateProactiveMaterialLog();
    const sinceIso = new Date(now - days * 86400_000).toISOString();
    const rows = getDb().prepare(`
      SELECT material_ids FROM companion_proactive_material_log
      WHERE companion_id = ? AND used_at >= ?
    `).all(companionId, sinceIso);
    const used = new Set();
    for (const r of rows) {
      try { for (const id of JSON.parse(r.material_ids)) used.add(String(id)); } catch {}
    }
    return used;
  } catch { return new Set(); }
}

/**
 * 近 N 天某素材 ID 被主动消息引用的「次数」（getRecentlyUsedMaterialIds 是去重存在性，
 * 这里要计数——works 周上限 ≤3 需要计数而非存在性判定）。fail-open 返回 0。
 */
export function countRecentMaterialUse(companionId, materialId, { days = 7, now = Date.now() } = {}) {
  try {
    migrateProactiveMaterialLog();
    const sinceIso = new Date(now - days * 86400_000).toISOString();
    const needle = `%${JSON.stringify(String(materialId))}%`;   // 形如 %"work:5"%（含引号防 work:5 命中 work:50）
    return getDb().prepare(`
      SELECT COUNT(*) AS n FROM companion_proactive_material_log
      WHERE companion_id = ? AND used_at >= ? AND material_ids LIKE ?
    `).get(companionId, sinceIso, needle)?.n || 0;
  } catch { return 0; }
}

/** 近 N 天已发主动消息文本（软约束注入用；fail-open 返回空数组） */
export function getRecentProactiveTexts(companionId, { days = 7, limit = 10 } = {}) {
  try {
    return getDb().prepare(`
      SELECT content FROM companion_conversation_turns
      WHERE companion_id = ? AND role = 'assistant'
        AND COALESCE(synthetic,0)=0 AND COALESCE(import_unverified,0)=0
        AND topic IN ('主动消息','晚安','早安','纪念日祝福','recall 关心','轻声问候','主动告白')
        AND created_at >= datetime('now', ?)
      ORDER BY id DESC LIMIT ?
    `).all(companionId, `-${Math.max(1, days | 0)} days`, Math.max(1, limit | 0))
      .map(r => String(r.content || '')).filter(Boolean);
  } catch { return []; }
}

// ─── v1.21.4: annotation_corpus 标注语料（admin 标注工具，微调语料生产线）──
// 纯只读消费 conversation_turns（关联 turn_id），绝不回写、不触发运行时逻辑。
// 同 turn 重复标注 = 覆盖更新（一条回复只有一个最新判定）。
function migrateAnnotationCorpus() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS annotation_corpus (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      turn_id INTEGER NOT NULL UNIQUE,
      companion_id INTEGER NOT NULL,
      label TEXT NOT NULL CHECK(label IN ('good','bad')),
      tags TEXT NOT NULL DEFAULT '[]',
      note TEXT,
      annotated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_annotation_companion
      ON annotation_corpus(companion_id, annotated_at DESC);
  `);
}

/** 标注 upsert（turn_id 唯一，重复标注覆盖） */
export function upsertAnnotation({ turnId, companionId, label, tags = [], note = null }) {
  if (!turnId || !companionId) throw new Error('upsertAnnotation: turnId/companionId 必填');
  if (!['good', 'bad'].includes(label)) throw new Error('upsertAnnotation: label 必须是 good|bad');
  migrateAnnotationCorpus();
  getDb().prepare(`
    INSERT INTO annotation_corpus (turn_id, companion_id, label, tags, note, annotated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(turn_id) DO UPDATE SET
      label = excluded.label, tags = excluded.tags, note = excluded.note,
      annotated_at = excluded.annotated_at
  `).run(turnId, companionId, label,
    JSON.stringify(Array.isArray(tags) ? tags.map(String).slice(0, 10) : []),
    note ? String(note).slice(0, 200) : null,
    new Date().toISOString());
  return getDb().prepare('SELECT * FROM annotation_corpus WHERE turn_id = ?').get(turnId);
}

/** 标注列表页数据：最近 N 条 assistant 回复 + 各自前 contextN 条上下文 + 已有标注 */
export function listAnnotatableTurns({ companionId = null, limit = 100, contextN = 2 } = {}) {
  migrateAnnotationCorpus();
  const db = getDb();
  const turns = db.prepare(`
    SELECT t.id, t.companion_id, t.content, t.created_at, c.name AS companion_name,
           COALESCE(c.arc_state, 'normal') AS arc_state
    FROM companion_conversation_turns t JOIN companions c ON c.id = t.companion_id
    WHERE t.role = 'assistant' AND COALESCE(t.synthetic, 0) = 0 AND COALESCE(t.import_unverified, 0) = 0
      ${companionId ? 'AND t.companion_id = ?' : ''}
    ORDER BY t.id DESC LIMIT ?
  `).all(...(companionId ? [companionId, limit] : [limit]));
  const ctxStmt = db.prepare(`
    SELECT role, content, created_at FROM companion_conversation_turns
    WHERE companion_id = ? AND id < ? AND COALESCE(synthetic, 0) = 0 AND COALESCE(import_unverified, 0) = 0
    ORDER BY id DESC LIMIT ?`);
  const annStmt = db.prepare('SELECT label, tags, note, annotated_at FROM annotation_corpus WHERE turn_id = ?');
  return turns.map(t => ({
    ...t,
    context: ctxStmt.all(t.companion_id, t.id, contextN).reverse(),
    annotation: annStmt.get(t.id) || null,
  }));
}

/** 标注计数：今日已标 / 累计 good / 累计 bad */
export function annotationStats() {
  migrateAnnotationCorpus();
  const db = getDb();
  const today = new Date().toISOString().slice(0, 10);
  return {
    today: db.prepare(`SELECT COUNT(*) n FROM annotation_corpus WHERE annotated_at >= ?`).get(today + 'T00:00:00.000Z')?.n || 0,
    good: db.prepare(`SELECT COUNT(*) n FROM annotation_corpus WHERE label = 'good'`).get()?.n || 0,
    bad: db.prepare(`SELECT COUNT(*) n FROM annotation_corpus WHERE label = 'bad'`).get()?.n || 0,
  };
}

/** 导出全部标注（export-corpus.mjs 用；含 turn 原文与上下文） */
export function listAnnotationsForExport({ contextN = 4 } = {}) {
  migrateAnnotationCorpus();
  const db = getDb();
  const rows = db.prepare(`
    SELECT a.*, t.content AS reply FROM annotation_corpus a
    JOIN companion_conversation_turns t ON t.id = a.turn_id
    WHERE COALESCE(t.synthetic,0)=0 AND COALESCE(t.import_unverified,0)=0
    ORDER BY a.id`).all();
  const ctxStmt = db.prepare(`
    SELECT role, content FROM companion_conversation_turns
    WHERE companion_id = ? AND id < ? AND COALESCE(synthetic, 0) = 0 AND COALESCE(import_unverified, 0) = 0
    ORDER BY id DESC LIMIT ?`);
  return rows.map(r => ({
    context: ctxStmt.all(r.companion_id, r.turn_id, contextN).reverse(),
    reply: r.reply,
    label: r.label,
    tags: JSON.parse(r.tags || '[]'),
    note: r.note || null,
  }));
}

/** arc 信号流水读取（debug 面板） */
export function listArcSignalLog(companionId, limit = 50) {
  return getDb().prepare(`
    SELECT * FROM companion_arc_signal_log WHERE companion_id = ? ORDER BY id DESC LIMIT ?
  `).all(companionId, Math.max(1, Math.min(200, limit | 0)));
}

/** 读当前弧状态（兜底 normal） */
export function getArcState(companionId) {
  const row = getDb().prepare('SELECT arc_state, arc_state_changed_at FROM companions WHERE id = ?').get(companionId);
  return {
    arc_state: row?.arc_state || 'normal',
    arc_state_changed_at: row?.arc_state_changed_at || null,
  };
}

/** 弧状态唯一写入口（状态机独占；不要从 PATCH/导入路径调） */
export function setArcState(companionId, state, nowIso = new Date().toISOString()) {
  getDb().prepare('UPDATE companions SET arc_state = ?, arc_state_changed_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(String(state), nowIso, companionId);
}

/** 用户主动重置冲突弧（状态自查面板人工干预） */
export function resetArcForCompanion(companionId, nowIso = new Date().toISOString()) {
  const db = getDb();
  return db.transaction(() => {
    setArcState(companionId, 'normal', nowIso);
    const resolvedEvents = db.prepare(`
      UPDATE companion_relationship_events
      SET repair_status = 'resolved',
          resolved_at = COALESCE(resolved_at, ?),
          state_after = 'normal'
      WHERE companion_id = ? AND repair_status IN ('open', 'repairing')
    `).run(nowIso, companionId).changes;
    db.prepare(`
      UPDATE companion_emotion_state
      SET annoyance = 0, mood = 'neutral', mood_intensity = 0, updated_at = CURRENT_TIMESTAMP
      WHERE companion_id = ?
    `).run(companionId);
    return { arc_state: 'normal', resolved_events: resolvedEvents, emotion_reset: true };
  })();
}

/** 当前活跃事件（open / repairing），全局最多一个（防刷靠它去重） */
export function getOpenRelationshipEvent(companionId) {
  return getDb().prepare(`
    SELECT * FROM companion_relationship_events
    WHERE companion_id = ? AND repair_status IN ('open','repairing')
    ORDER BY created_at DESC LIMIT 1
  `).get(companionId) || null;
}

/** 今日新建事件数（防刷：每日上限） */
export function countTodayRelationshipEvents(companionId, now = new Date()) {
  const dayStart = now.toISOString().slice(0, 10);
  const r = getDb().prepare(`
    SELECT COUNT(*) AS n FROM companion_relationship_events
    WHERE companion_id = ? AND substr(created_at, 1, 10) = ?
  `).get(companionId, dayStart);
  return r?.n || 0;
}

/** 最近一条归档事件的 type（scar 同类再犯加重："我说过的吧"） */
export function getLastArchivedEventType(companionId) {
  const r = getDb().prepare(`
    SELECT type FROM companion_relationship_events
    WHERE companion_id = ? AND repair_status IN ('resolved','stale')
    ORDER BY COALESCE(resolved_at, created_at) DESC LIMIT 1
  `).get(companionId);
  return r?.type || null;
}

/** debug 面板 / 沙箱验收用：事件流水 */
export function listRelationshipEvents(companionId, limit = 50) {
  return getDb().prepare(`
    SELECT * FROM companion_relationship_events
    WHERE companion_id = ? ORDER BY created_at DESC LIMIT ?
  `).all(companionId, Math.max(1, Math.min(200, limit | 0)));
}

const ARC_EVENT_UPDATABLE = new Set([
  'severity', 'severity_updated_at', 'repair_status', 'repair_warm',
  'repair_from', 'apology_kind', 'reopened', 'resolved_at', 'state_after', 'olive_sent',
]);

/** 事件 partial update（白名单字段） */
export function updateRelationshipEvent(eventId, fields = {}) {
  const cols = [], vals = [];
  for (const [k, v] of Object.entries(fields)) {
    if (!ARC_EVENT_UPDATABLE.has(k)) continue;
    cols.push(`${k} = ?`); vals.push(v);
  }
  if (!cols.length) return;
  vals.push(eventId);
  getDb().prepare(`UPDATE companion_relationship_events SET ${cols.join(', ')} WHERE id = ?`).run(...vals);
}

/**
 * 把状态机纯函数（tickArcOnSignal/tickArcOnTime）返回的 eventOp 落库。
 * create 的 trigger_text 过 privacy_filter（隐私过滤全口子的承诺不破例）。
 * 返回受影响的事件 id（create 返回新 id）。
 */
export function applyArcEventOp(companionId, openEvent, eventOp, { stateBefore, stateAfter, triggerText = '', now = new Date() } = {}) {
  if (!eventOp) return null;
  const nowIso = now.toISOString();
  if (eventOp.op === 'create') {
    let text = String(triggerText || '').slice(0, 200);
    if (text) {
      const pf = filterForStorage(text);
      text = pf.store ? pf.text : '';   // 含密钥/证件等 → 不存原文，事件本身照建
    }
    const r = getDb().prepare(`
      INSERT INTO companion_relationship_events
        (companion_id, type, severity, trigger_text, state_before, state_after, repair_status, created_at, resolved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      companionId, eventOp.type, eventOp.severity, text || null,
      stateBefore, stateAfter,
      eventOp.stale ? 'stale' : 'open',
      nowIso, eventOp.stale ? nowIso : null,
    );
    return r.lastInsertRowid;
  }
  if (!openEvent?.id) return null;
  if (eventOp.op === 'update') {
    updateRelationshipEvent(openEvent.id, { ...eventOp.fields, state_after: stateAfter });
  } else if (eventOp.op === 'resolve') {
    updateRelationshipEvent(openEvent.id, { repair_status: 'resolved', resolved_at: nowIso, state_after: stateAfter });
  } else if (eventOp.op === 'stale') {
    updateRelationshipEvent(openEvent.id, { repair_status: 'stale', resolved_at: nowIso, state_after: stateAfter });
  } else if (eventOp.op === 'reopen') {
    updateRelationshipEvent(openEvent.id, {
      repair_status: 'open', severity: eventOp.severity, reopened: 1,
      repair_warm: 0, apology_kind: null, repair_from: null,
      severity_updated_at: nowIso, state_after: stateAfter,
    });
  }
  return openEvent.id;
}

// ─── v1.8.0 #4: companion_open_loops "未完成的事" ────────────────────────
// "他说明天去招聘会" → 第二天她主动问"面试怎么样"
// 真人陪伴感最强的瞬间之一：她记得用户说过的事
function migrateOpenLoops() {
  // v1.21.5: loop_kind 区分"他说的事"(user_said) 与"她答应的事"(her_promise)——
  // her_promise 由 proactive 到点补拍补发（照片承诺改期履约）。addColIfMissing 见下。
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_open_loops (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id     INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      title            TEXT    NOT NULL,
      due_at           TEXT,
      emotional_weight INTEGER DEFAULT 5 CHECK(emotional_weight BETWEEN 0 AND 100),
      expected_followup TEXT,
      status           TEXT NOT NULL DEFAULT 'open'
                       CHECK(status IN ('open','resolved','stale','dismissed')),
      source_message_id TEXT,
      resolved_at      TEXT,
      resolved_text    TEXT,
      followed_up_at   TEXT,
      created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_loops_companion_status_due
      ON companion_open_loops(companion_id, status, due_at);
  `);
  addColIfMissing('companion_open_loops', 'loop_kind', "TEXT DEFAULT 'user_said'");
  // promise_payload: her_promise 专用——记承诺的内容与生图参数（JSON），到点补发用
  addColIfMissing('companion_open_loops', 'promise_payload', 'TEXT');
  addColIfMissing('companion_open_loops', 'resolved_turn_id', 'INTEGER');
  addColIfMissing('companion_open_loops', 'embedding', 'BLOB');
  addColIfMissing('companion_open_loops', 'embedding_meta', 'TEXT');
}

// ─── v1.8.0 #3: companion_preferences 结构化偏好账本 ───────────────────────
// 比 companions.dislikes (JSON 数组) 更精细：可加强度、原因、来源、type 区分
// 启动 migration 自动把 companions.hobbies + dislikes 同步到本表（source='legacy'）
function migratePreferences() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_preferences (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      type         TEXT    NOT NULL CHECK(type IN ('like','dislike','neutral','taboo')),
      target       TEXT    NOT NULL,
      intensity    INTEGER DEFAULT 3 CHECK(intensity BETWEEN 1 AND 5),
      reason       TEXT,
      source       TEXT    DEFAULT 'system',  -- system / user_observed / generated / legacy
      created_at   TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(companion_id, type, target)
    );
    CREATE INDEX IF NOT EXISTS idx_pref_companion ON companion_preferences(companion_id, type);
  `);

  // 一次性 backfill：把 hobbies (JSON) 同步为 like, dislikes (JSON) 同步为 dislike
  // 已存在的 (companion_id, type, target) 用 UNIQUE 跳过
  try {
    const rows = db.prepare(`SELECT id, hobbies, dislikes FROM companions`).all();
    const insert = db.prepare(`
      INSERT OR IGNORE INTO companion_preferences (companion_id, type, target, intensity, source)
      VALUES (?, ?, ?, 3, 'legacy')
    `);
    const tx = db.transaction(list => {
      let synced = 0;
      for (const r of list) {
        const likes = parseJsonSafe(r.hobbies);
        const dislikes = parseJsonSafe(r.dislikes);
        for (const t of likes) if (t) { insert.run(r.id, 'like', String(t)); synced++; }
        for (const t of dislikes) if (t) { insert.run(r.id, 'dislike', String(t)); synced++; }
      }
      return synced;
    });
    const n = tx(rows);
    if (n > 0) console.log(`[migratePreferences] backfilled ${n} rows from hobbies/dislikes`);
  } catch (e) {
    console.error(`[migratePreferences] backfill skipped: ${e.message}`);
  }
}

function parseJsonSafe(s) {
  try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}

// Numeric IDs in users and user_accounts are independent. Only follow proven links.
function linkedPlanUsers(db, accountId) {
  return db.prepare(`SELECT id, plan, plan_expires_at FROM users
    WHERE id IN (SELECT user_id FROM companions WHERE owner_account_id = ?
      AND COALESCE(ownership_status, 'verified') = 'verified')
    OR wechat_user_id IN (SELECT wechat_user_id FROM wechat_accounts
      WHERE account_id = ? AND is_active = 1 AND wechat_user_id IS NOT NULL)
    ORDER BY id`).all(accountId, accountId);
}

function migrateCompanionOwnershipAndPlans(db) {
  db.transaction(() => {
    const account = db.prepare('SELECT id FROM user_accounts WHERE id = ?');
    const validOwners = `SELECT DISTINCT wa.account_id FROM wechat_accounts wa
      JOIN user_accounts ua ON ua.id = wa.account_id WHERE `;
    const explicit = db.prepare(validOwners + 'wa.is_active = 1 AND wa.companion_id = ?');
    const byWechat = db.prepare(validOwners + 'wa.is_active = 1 AND wa.wechat_user_id = ?');
    const historical = db.prepare(validOwners +
      'wa.is_active = 0 AND (wa.companion_id = ? OR wa.wechat_user_id = ?)');
    const setOwner = db.prepare('UPDATE companions SET owner_account_id = ?, ownership_status = ? WHERE id = ?');
    function isolate(c) {
      setOwner.run(null, 'ambiguous', c.id);
      log('warn', `[Migration] isolated ambiguous companion_id=${c.id} user_id=${c.user_id}`);
    }

    const candidates = db.prepare(`SELECT c.id, c.user_id, c.ownership_status, u.wechat_user_id
      FROM companions c JOIN users u ON u.id = c.user_id
      WHERE c.owner_account_id IS NULL AND COALESCE(c.ownership_status, 'verified') <> 'ambiguous'`).all();
    for (const c of candidates) {
      const identity = c.wechat_user_id || '';
      const wx = identity && !identity.startsWith('web_account_') ? identity : null;
      let owners = explicit.all(c.id);
      if (!owners.length && wx) owners = byWechat.all(wx);
      if (!owners.length) {
        const web = /^web_account_(\d+)$/.exec(identity);
        const owner = web && account.get(Number(web[1]));
        if (owner) owners = [{ account_id: owner.id }];
      }
      if (!owners.length) owners = historical.all(c.id, wx);
      if (owners.length === 1) setOwner.run(owners[0].account_id, 'verified', c.id);
      else if (owners.length || account.get(c.user_id)) isolate(c);
      else if (c.ownership_status !== 'unclaimed') setOwner.run(null, 'unclaimed', c.id);
    }

    const split = db.prepare(`SELECT c.*, wa.id AS binding_id, wa.wechat_user_id, wa.display_name,
        wa.avatar_url AS binding_avatar, wa.bot_id AS target_bot, wa.companion_id AS bound_id
      FROM companions c JOIN users u ON u.id = c.user_id
      JOIN wechat_accounts wa ON wa.account_id = c.owner_account_id AND wa.is_active = 1
      WHERE c.owner_account_id IS NOT NULL AND c.ownership_status = 'verified'
        AND u.wechat_user_id = 'web_account_' || c.owner_account_id
        AND wa.wechat_user_id IS NOT NULL AND wa.wechat_user_id NOT LIKE 'web_account_%'
        AND (wa.companion_id = c.id OR (wa.companion_id IS NULL AND c.bot_id = 'web_' || c.owner_account_id))`).all();
    for (const c of split) {
      try {
        createOrMoveWechatUser(db, {
          wechatUserId: c.wechat_user_id, displayName: c.display_name, avatarUrl: c.binding_avatar,
          companion: c, targetBotId: c.target_bot,
        });
        ensureCompanionBot(db, c.id, c.target_bot);
        if (!c.bound_id) db.prepare('UPDATE wechat_accounts SET companion_id = ? WHERE id = ?').run(c.id, c.binding_id);
      } catch (error) {
        if (error.code !== 'WECHAT_HAS_COMPANION') throw error;
        isolate(c);
      }
    }

    const upgrade = db.prepare("UPDATE user_accounts SET plan = 'pro', plan_expires_at = ? WHERE id = ?");
    for (const ua of db.prepare('SELECT id, plan, plan_expires_at FROM user_accounts').all()) {
      let best = ua.plan === 'pro' ? ua : null;
      for (const user of linkedPlanUsers(db, ua.id)) {
        if (best && best.plan_expires_at === null) break;
        if (user.plan !== 'pro') continue;
        const expiry = parseDbTimestampMs(user.plan_expires_at);
        const previous = parseDbTimestampMs(best?.plan_expires_at);
        if (user.plan_expires_at === null ||
            (Number.isFinite(expiry) && (!Number.isFinite(previous) || expiry > previous))) {
          best = user;
        }
      }
      if (best && best !== ua) upgrade.run(best.plan_expires_at, ua.id);
    }
  })();
}

export function listAmbiguousCompanions() {
  return getDb().prepare(`SELECT c.*, u.wechat_user_id FROM companions c JOIN users u ON u.id = c.user_id
    WHERE c.ownership_status = 'ambiguous' ORDER BY c.id`).all().map(parseCompanionRow);
}

export function claimAmbiguousCompanion(companionId, accountId) {
  const db = getDb();
  return db.transaction(() => {
    const c = db.prepare("SELECT id FROM companions WHERE id = ? AND ownership_status = 'ambiguous'").get(companionId);
    if (!c) throw new Error('未找到待认领人设');
    const account = db.prepare('SELECT id FROM user_accounts WHERE id = ?').get(accountId);
    if (!account) throw new Error('账号不存在');
    ensureCompanionOwnedByAccount(c.id, account.id);
    return getCompanionById(c.id);
  })();
}

function migrateUserAccounts() {
  addColIfMissing('user_accounts', 'plan', "TEXT DEFAULT 'free'");
  addColIfMissing('user_accounts', 'plan_expires_at', 'DATETIME');
  addColIfMissing('user_accounts', 'birthday', 'TEXT');
  addColIfMissing('user_accounts', 'age_at_registration', 'INTEGER');
  addColIfMissing('user_accounts', 'terms_accepted_at', 'DATETIME');
  addColIfMissing('user_accounts', 'terms_version', 'TEXT');
  addColIfMissing('user_accounts', 'is_banned', 'INTEGER DEFAULT 0');
  addColIfMissing('user_accounts', 'banned_reason', 'TEXT');
  addColIfMissing('user_accounts', 'banned_at', 'DATETIME');
  // v1.11.0 安全(M1)：验证码失败尝试计数，错 N 次作废，防爆破
  addColIfMissing('email_verification_codes', 'attempts', 'INTEGER DEFAULT 0');
}

function initAiUsageTable() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_usage_daily (
      account_id INTEGER NOT NULL,
      day TEXT NOT NULL,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (account_id, day)
    );
    CREATE INDEX IF NOT EXISTS idx_ai_usage_day ON ai_usage_daily(day);
    CREATE INDEX IF NOT EXISTS idx_ai_usage_account_day ON ai_usage_daily(account_id, day DESC);

    -- P1-7：AI 用量明细（按 provider/model/capability 维度 + 估算成本 + 延迟 + 状态）
    CREATE TABLE IF NOT EXISTS ai_usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER,
      companion_id INTEGER,
      provider TEXT,
      model TEXT,
      capability TEXT NOT NULL,            -- chat/image/vision/asr/tts/embedding/search
      purpose TEXT NOT NULL DEFAULT 'reply', -- reply/internal/review for chat calls
      prompt_tokens INTEGER DEFAULT 0,
      completion_tokens INTEGER DEFAULT 0,
      images INTEGER DEFAULT 0,
      audio_seconds INTEGER DEFAULT 0,
      latency_ms INTEGER,
      status TEXT DEFAULT 'ok',            -- ok/error/fallback
      estimated_cost REAL,
      currency TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_events_created ON ai_usage_events(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ai_events_cap ON ai_usage_events(capability, created_at DESC);

    CREATE TABLE IF NOT EXISTS companion_daily_schedule (
      companion_id INTEGER NOT NULL,
      date_key TEXT NOT NULL,
      schedule_json TEXT NOT NULL,
      mood_arc TEXT,
      generated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (companion_id, date_key)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_schedule_date ON companion_daily_schedule(date_key);

    CREATE TABLE IF NOT EXISTS companion_persona_facts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL,
      category TEXT NOT NULL,
      content TEXT NOT NULL,
      sort_order INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_persona_facts_comp ON companion_persona_facts(companion_id, sort_order);

    CREATE TABLE IF NOT EXISTS companion_stage_milestones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL,
      from_stage TEXT,
      to_stage TEXT NOT NULL,
      affection_at_upgrade INTEGER,
      days_since_meet INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_stage_milestones_companion ON companion_stage_milestones(companion_id, created_at);

    -- v1.10.0 作息/睡眠
    -- 每个 companion 一条；today_* 字段每天 cron 重算（含 jitter）。
    -- learn_state='observing' 前 7 天纯观察用户作息，第 8 天 'locked' 固化。
    CREATE TABLE IF NOT EXISTS companion_sleep_schedule (
      companion_id INTEGER PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,           -- v1.10.5: 默认开启；默认作息 00:30 睡（避开晚间活跃时段，不打扰）
      bed_time TEXT NOT NULL DEFAULT '00:30',           -- HH:MM 24h，上海/北京时区（v1.10.5: 23:00→00:30）
      wake_time TEXT NOT NULL DEFAULT '07:30',
      jitter_min INTEGER NOT NULL DEFAULT 30,           -- ±N 分钟随机抖动
      user_set INTEGER NOT NULL DEFAULT 0,              -- 0=默认/学习 1=用户手动设
      learn_state TEXT NOT NULL DEFAULT 'observing',    -- observing | locked
      learn_started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      observed_samples_json TEXT NOT NULL DEFAULT '[]', -- [{date, first_msg, last_msg}, ...]
      today_date TEXT,                                  -- 今天 today_* 的有效日 YYYY-MM-DD
      today_bed_at INTEGER,                             -- 今天的入睡时刻 ts(ms)
      today_wake_at INTEGER,                            -- 今天的起床时刻 ts(ms)
      is_sleeping INTEGER NOT NULL DEFAULT 0,
      sleep_started_at INTEGER,
      awake_override_until INTEGER NOT NULL DEFAULT 0,
      woken_today INTEGER NOT NULL DEFAULT 0,
      last_woken_at INTEGER,
      goodnight_sent_for_date TEXT,                     -- 今晚是否已发睡前晚安
      goodmorning_sent_for_date TEXT,                   -- 今早是否已发起床早安
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- 睡眠期间收到的用户消息（用于起床后补回总结）
    CREATE TABLE IF NOT EXISTS companion_missed_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL,
      received_at INTEGER NOT NULL,                     -- ts(ms)
      msg_type TEXT NOT NULL,                           -- text | image | voice | etc
      content TEXT NOT NULL,
      consumed INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_missed_msgs_comp ON companion_missed_messages(companion_id, consumed, received_at);
  `);
  addColIfMissing('ai_usage_events', 'purpose', "TEXT NOT NULL DEFAULT 'reply'");
}

function migratePollState() {
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='poll_state'`).get();
  const sql = row?.sql || '';
  // 旧表是 (id INTEGER PRIMARY KEY, bot_id TEXT UNIQUE NOT NULL, buf TEXT NOT NULL)，
  // 新表是 (bot_id TEXT PRIMARY KEY, buf TEXT NOT NULL DEFAULT '', updated_at DATETIME)
  if (sql.includes('id INTEGER PRIMARY KEY') && sql.includes('bot_id TEXT UNIQUE')) {
    db.exec(`
      CREATE TABLE poll_state_new (
        bot_id TEXT PRIMARY KEY,
        buf TEXT NOT NULL DEFAULT '',
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      INSERT OR IGNORE INTO poll_state_new (bot_id, buf, updated_at)
        SELECT bot_id, buf, updated_at FROM poll_state;
      DROP TABLE poll_state;
      ALTER TABLE poll_state_new RENAME TO poll_state;
    `);
  }
}

// ─── Schema 初始化 ────────────────────────────────────────────────────────────
function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS wechat_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id TEXT UNIQUE NOT NULL,
      bot_token TEXT NOT NULL,
      display_name TEXT,
      is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    DROP TABLE IF EXISTS wechat_bind_sessions;

    CREATE TABLE IF NOT EXISTS pending_bind_sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES user_accounts(id) ON DELETE CASCADE,
      bind_code TEXT UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','success','expired','failed')),
      wechat_user_id TEXT,
      companion_id INTEGER,
      error_message TEXT,
      expires_at DATETIME NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      consumed_at DATETIME
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wechat_user_id TEXT UNIQUE NOT NULL,
      display_name TEXT,
      avatar_url TEXT,
      plan TEXT DEFAULT 'free' CHECK(plan IN ('free','pro')),
      plan_expires_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_active DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS companions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL,

      -- 【1. 基础身份】
      name TEXT DEFAULT '溪语',
      age INTEGER DEFAULT 20,
      role_title TEXT DEFAULT '邻家女孩',
      avatar_url TEXT,

      -- 【2. 外貌】
      hair_color TEXT DEFAULT '黑色',
      hair_style TEXT DEFAULT '长发',
      eye_color TEXT DEFAULT '棕色',
      body_type TEXT DEFAULT '匀称',
      height INTEGER DEFAULT 165,
      clothing_style TEXT DEFAULT '甜美',

      -- 【3. 性格】
      personality_tags TEXT DEFAULT '["温柔","体贴"]',
      mbti TEXT,
      introvert_level INTEGER DEFAULT 5,

      -- 【4. 亲密程度】
      intimacy_level TEXT DEFAULT '慢慢熟悉',

      -- 【5. 说话风格】
      speech_styles TEXT DEFAULT '["自然口语"]',
      use_emoji_level INTEGER DEFAULT 5,
      use_kaomoji INTEGER DEFAULT 0,
      reply_length TEXT DEFAULT '适中(3-4句)',

      -- 【6. 互动边界】
      can_joke INTEGER DEFAULT 1,
      avoid_cheesy INTEGER DEFAULT 0,
      no_pressure INTEGER DEFAULT 0,
      occasional_tantrum INTEGER DEFAULT 0,
      encouraging INTEGER DEFAULT 1,
      nsfw_level INTEGER DEFAULT 0,

      -- 【7. 兴趣爱好】
      hobbies TEXT DEFAULT '[]',
      favorite_food TEXT,
      favorite_music TEXT,
      pet_preference TEXT,

      -- 【8. 关系背景】
      how_met TEXT,
      relationship_status TEXT DEFAULT '普通朋友',
      shared_memory TEXT,

      -- 【9. 记忆重点】
      memory_priorities TEXT DEFAULT '["我的喜好","情绪变化"]',

      -- 【10. 主动行为】
      proactive_enabled INTEGER DEFAULT 1,
      proactive_frequency TEXT DEFAULT '适中',
      proactive_time_window TEXT DEFAULT '07:30-24:00',
      voice_reply_enabled INTEGER DEFAULT 0,
      sticker_reply_enabled INTEGER DEFAULT 0,

      -- 【11. 称呼】
      call_user_as TEXT DEFAULT '你',
      user_call_her_as TEXT,

      -- 【12. 自由描述】
      persona_prompt TEXT DEFAULT '',
      forbidden_topics TEXT DEFAULT '[]',

      -- 【13. 长期记忆】
      memory_enabled INTEGER DEFAULT 1,

      -- 【14. 情绪状态】
      current_mood TEXT DEFAULT '平静',
      mood_updated_at DATETIME,

      -- 【15. 好感度/关系进展】
      -- v1.4.2: 修正定位错位 —— 这是 AI 女友框架，默认从「暧昧」起步（她已经
      -- 对你有好感、心里悄悄喜欢你），不是陌生人慢慢培养的体验。35 落在
      -- 暧昧档中段 (30-54)，保留向恋人/深爱演进的空间。
      -- 已存在的 companion 不动（CREATE TABLE DEFAULT 只对新行生效）。
      affection_level INTEGER DEFAULT 35,
      relationship_stage TEXT DEFAULT '暧昧',

      -- 【16. 场景】
      current_scene TEXT DEFAULT '在家',
      scene_history TEXT DEFAULT '[]',

      -- 【17. 角色背景】
      backstory TEXT,
      family_background TEXT,
      education TEXT,
      secrets TEXT,

      -- 【18. 语音设定】
      voice_style TEXT DEFAULT '温柔',
      voice_speed REAL DEFAULT 1.0,

      -- 【19. 对话模式】
      chat_modes TEXT DEFAULT '["日常聊天"]',
      chat_mode_active TEXT DEFAULT '日常聊天',

      -- 模型参数
      -- v1.2.10: 默认从 (0.7 / 2000 / 0.9) 调到 (0.8 / 3000 / 0.95)，更有创意、
      -- 回复空间更宽、用词更自然；仍在保守范围，不会胡说。已存在的 companion
      -- 保留各自调好的值（CREATE TABLE DEFAULT 只对新行生效），不会被覆盖。
      temperature REAL DEFAULT 0.8,
      max_tokens INTEGER DEFAULT 3000,
      top_p REAL DEFAULT 0.95,

      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- 长期记忆表
    CREATE TABLE IF NOT EXISTS companion_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      memory_type TEXT NOT NULL CHECK(memory_type IN ('fact','preference','event','emotion','image','daily_summary','weekly_summary','monthly_summary')),
      content TEXT NOT NULL,
      importance INTEGER DEFAULT 5 CHECK(importance BETWEEN 1 AND 10),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- 图片反应记录表，仅保存 URL/描述/提取结果，不保存图片二进制
    CREATE TABLE IF NOT EXISTS companion_image_reactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      image_url TEXT,
      image_description TEXT NOT NULL,
      user_message TEXT,
      reaction_text TEXT,
      memories_json TEXT DEFAULT '[]',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- 最近对话上下文表
    CREATE TABLE IF NOT EXISTS companion_conversation_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('user','assistant','system')),
      content TEXT NOT NULL,
      topic TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- 送礼记录表
    CREATE TABLE IF NOT EXISTS companion_gifts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      gift_id TEXT NOT NULL,
      gift_name TEXT NOT NULL,
      affection_delta INTEGER NOT NULL,
      message TEXT,
      price REAL DEFAULT 0,
      currency TEXT DEFAULT 'CNY',
      paid_required INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- 数字衣橱与实体风礼物单品表（衣服/外套/裙子/鞋袜/包包/配饰）
    CREATE TABLE IF NOT EXISTS companion_wardrobe (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      slot TEXT NOT NULL,
      category TEXT NOT NULL,
      name TEXT NOT NULL,
      color TEXT DEFAULT '',
      material TEXT DEFAULT '',
      style_tags TEXT DEFAULT '[]',
      visual_prompt TEXT NOT NULL,
      source_image_path TEXT DEFAULT NULL,
      tryon_image_path TEXT DEFAULT NULL,
      source_public_url TEXT DEFAULT NULL,
      tryon_public_url TEXT DEFAULT NULL,
      turntable_video_path TEXT DEFAULT NULL,
      turntable_public_url TEXT DEFAULT NULL,
      model_3d_path TEXT DEFAULT NULL,
      model_3d_public_url TEXT DEFAULT NULL,
      preset_id TEXT DEFAULT NULL,
      gifted_by TEXT DEFAULT 'user',
      gifted_note TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'owned',
      eta_at DATETIME DEFAULT NULL,
      wear_count INTEGER DEFAULT 0,
      last_worn_at DATETIME DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_wardrobe_comp_status ON companion_wardrobe(companion_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_wardrobe_comp_slot ON companion_wardrobe(companion_id, slot, status);

    -- 自定义图文姿势库（支持实图参考控姿，图片可存 Cloudflare R2 或本地磁盘）
    CREATE TABLE IF NOT EXISTS custom_pose_library (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('solo', 'couple')),
      label TEXT NOT NULL,
      tag TEXT DEFAULT '',
      framing_label TEXT DEFAULT '实图姿势',
      desc_zh TEXT DEFAULT '',
      shot_mode TEXT DEFAULT 'MIRROR_SELFIE',
      pose_prompt TEXT NOT NULL,
      expression_prompt TEXT DEFAULT '',
      image_ref TEXT NOT NULL,
      public_url TEXT DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_custom_pose_kind ON custom_pose_library(kind, created_at DESC);

    -- 自定义/PoseWear 3D 素模表情库（支持表情参考图控神态，图片可存 Cloudflare R2 或本地磁盘）
    CREATE TABLE IF NOT EXISTS custom_expression_library (
      id TEXT PRIMARY KEY,
      emotion TEXT NOT NULL,
      emotion_en TEXT DEFAULT '',
      intensity TEXT DEFAULT '',
      intensity_en TEXT DEFAULT '',
      label TEXT NOT NULL,
      desc_zh TEXT DEFAULT '',
      expression_prompt TEXT NOT NULL,
      image_ref TEXT NOT NULL,
      public_url TEXT DEFAULT NULL,
      blendshape_code TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_custom_expr_emotion ON custom_expression_library(emotion, created_at DESC);

    -- 自定义服装灵感预设库（支持截图一键扒同款平铺图或快速原图，图片可存 R2 或本地磁盘）
    CREATE TABLE IF NOT EXISTS custom_outfit_presets (
      id TEXT PRIMARY KEY,
      slot TEXT NOT NULL,
      category TEXT NOT NULL,
      name TEXT NOT NULL,
      color TEXT DEFAULT '',
      material TEXT DEFAULT '',
      style_tags TEXT DEFAULT '[]',
      desc_zh TEXT DEFAULT '',
      visual_prompt TEXT NOT NULL,
      swatch TEXT DEFAULT '#F5D8E6',
      image_ref TEXT NOT NULL,
      public_url TEXT DEFAULT NULL,
      extracted_mode TEXT DEFAULT 'raw',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_custom_preset_slot ON custom_outfit_presets(slot, created_at DESC);

    -- 约会剧场会话表（可开关、可关联数字衣橱穿搭快照、结束可结算记忆并核销 open_loops）
    CREATE TABLE IF NOT EXISTS companion_date_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      activity_type TEXT NOT NULL DEFAULT 'custom',
      scene TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'settled', 'abandoned')),
      outfit_snapshot TEXT DEFAULT '[]',
      notes TEXT DEFAULT '',
      photo_paths TEXT NOT NULL DEFAULT '[]',
      resolved_loops TEXT NOT NULL DEFAULT '[]',
      started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ended_at DATETIME DEFAULT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_date_sessions_comp_status ON companion_date_sessions(companion_id, status, started_at DESC);

    -- 节日/纪念日/自定义提醒表；当前只提供 pending/due 查询，不主动推送
    CREATE TABLE IF NOT EXISTS companion_reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      reminder_type TEXT NOT NULL CHECK(reminder_type IN ('birthday','anniversary','holiday','custom')),
      date TEXT NOT NULL,
      repeat_rule TEXT NOT NULL DEFAULT 'once' CHECK(repeat_rule IN ('once','yearly')),
      message_template TEXT,
      enabled INTEGER DEFAULT 1,
      last_triggered_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- 用户画像表
    CREATE TABLE IF NOT EXISTS user_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      user_name TEXT,
      user_occupation TEXT,
      user_hobbies TEXT DEFAULT '[]',
      user_birthday TEXT,
      important_dates TEXT DEFAULT '[]',
      notes TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, companion_id)
    );

    CREATE TABLE IF NOT EXISTS wechat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      msg_id TEXT UNIQUE,
      from_user TEXT NOT NULL,
      to_user TEXT NOT NULL,
      msg_type TEXT NOT NULL,
      content TEXT,
      media_url TEXT,
      media_mime TEXT,
      direction TEXT DEFAULT 'in',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Issue #1: 持久化消息去重（防止重启后重复回复）。轻量专表，7 天清理。
    CREATE TABLE IF NOT EXISTS processed_messages (
      msg_id       TEXT PRIMARY KEY,
      processed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_processed_messages_at ON processed_messages(processed_at);

    CREATE TABLE IF NOT EXISTS proactive_schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL,
      cron_expr TEXT NOT NULL,
      message_template TEXT NOT NULL,
      is_active INTEGER DEFAULT 1,
      last_run DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS poll_state (
      bot_id TEXT PRIMARY KEY,
      buf TEXT NOT NULL DEFAULT '',
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS email_verification_codes (
      email TEXT NOT NULL,
      purpose TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      sent_at_ms INTEGER NOT NULL,
      PRIMARY KEY (email, purpose)
    );

    CREATE TABLE IF NOT EXISTS email_verification_sends (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      purpose TEXT NOT NULL,
      sent_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      birthday TEXT,                                       -- YYYY-MM-DD（注册时收集）
      age_at_registration INTEGER,                         -- 注册当时的年龄（计算并冻结，避免每次按今天算）
      terms_accepted_at DATETIME,                          -- 何时同意协议
      terms_version TEXT,                                  -- 同意的协议版本
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS billing_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_no TEXT NOT NULL UNIQUE,                       -- 商户订单号 out_trade_no
      account_id INTEGER NOT NULL,                         -- user_accounts.id
      plan TEXT NOT NULL DEFAULT 'pro',
      period TEXT NOT NULL,                                -- monthly / yearly
      amount_cny REAL NOT NULL,                            -- 元（保留两位）
      provider TEXT NOT NULL DEFAULT 'alipay',             -- alipay / wechatpay / stub
      provider_trade_no TEXT,                              -- 支付平台流水号 trade_no
      status TEXT NOT NULL DEFAULT 'pending'               -- pending / paid / refunded / closed / failed
        CHECK(status IN ('pending','paid','refunded','closed','failed')),
      pay_url TEXT,                                        -- PC/H5 跳转地址
      qr_url TEXT,                                         -- 当面付二维码
      raw_create_resp TEXT,                                -- 创建订单时支付平台返回 raw json
      raw_notify TEXT,                                     -- 异步通知 raw payload
      paid_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 索引
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_memories_companion ON companion_memories(companion_id, user_id, importance DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_created   ON companion_memories(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_image_reactions_companion_created ON companion_image_reactions(companion_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_conversation_turns_companion_created ON companion_conversation_turns(companion_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_companion_gifts_companion_created ON companion_gifts(companion_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_companion_reminders_due ON companion_reminders(companion_id, enabled, date);
    CREATE INDEX IF NOT EXISTS idx_email_verification_sends_email_time ON email_verification_sends(email, sent_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_user_accounts_username ON user_accounts(username);
    CREATE INDEX IF NOT EXISTS idx_user_accounts_email ON user_accounts(email);
    CREATE INDEX IF NOT EXISTS idx_pending_bind_sessions_user_status ON pending_bind_sessions(user_id, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_pending_bind_sessions_status_created ON pending_bind_sessions(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_pending_bind_sessions_expires ON pending_bind_sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_billing_orders_account ON billing_orders(account_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_billing_orders_status ON billing_orders(status, created_at DESC);
  `);
}

// ─── 迁移：给旧 companions 表补新字段 ────────────────────────────────────────
function addColIfMissing(table, col, def) {
  const has = db.pragma(`table_info(${table})`).some(r => r.name === col);
  if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}

function migrateUsers() {
  addColIfMissing('users', 'plan', "TEXT DEFAULT 'free' CHECK(plan IN ('free','pro'))");
  addColIfMissing('users', 'plan_expires_at', 'DATETIME');
}

function migrateWardrobePresetId() {
  addColIfMissing('companion_wardrobe', 'preset_id', 'TEXT DEFAULT NULL');
  addColIfMissing('companion_wardrobe', 'source_public_url', 'TEXT DEFAULT NULL');
  addColIfMissing('companion_wardrobe', 'tryon_public_url', 'TEXT DEFAULT NULL');
  addColIfMissing('companion_wardrobe', 'turntable_video_path', 'TEXT DEFAULT NULL');
  addColIfMissing('companion_wardrobe', 'turntable_public_url', 'TEXT DEFAULT NULL');
  addColIfMissing('companion_wardrobe', 'model_3d_path', 'TEXT DEFAULT NULL');
  addColIfMissing('companion_wardrobe', 'model_3d_public_url', 'TEXT DEFAULT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS idx_wardrobe_comp_preset ON companion_wardrobe(companion_id, preset_id)');
  // 幂等回填：对迁移前已入柜的自定义灵感预设单品，按 slot + name + visual_prompt 精确回填唯一 preset_id 与 R2 CDN 直链
  try {
    db.exec(`
      UPDATE companion_wardrobe
      SET preset_id = (
        SELECT p.id FROM custom_outfit_presets p
        WHERE p.slot = companion_wardrobe.slot
          AND p.name = companion_wardrobe.name
          AND p.visual_prompt = companion_wardrobe.visual_prompt
        LIMIT 1
      )
      WHERE (preset_id IS NULL OR preset_id = '')
        AND EXISTS (
          SELECT 1 FROM custom_outfit_presets p
          WHERE p.slot = companion_wardrobe.slot
            AND p.name = companion_wardrobe.name
            AND p.visual_prompt = companion_wardrobe.visual_prompt
        );
      UPDATE companion_wardrobe
      SET source_public_url = (
        SELECT p.public_url FROM custom_outfit_presets p
        WHERE p.id = companion_wardrobe.preset_id
          AND p.public_url IS NOT NULL AND p.public_url != ''
        LIMIT 1
      )
      WHERE (source_public_url IS NULL OR source_public_url = '')
        AND preset_id IS NOT NULL AND preset_id != ''
        AND EXISTS (
          SELECT 1 FROM custom_outfit_presets p
          WHERE p.id = companion_wardrobe.preset_id
            AND p.public_url IS NOT NULL AND p.public_url != ''
        );
    `);
  } catch { /* ignore if custom_outfit_presets not ready */ }
}

function migrateWardrobeV2() {
  addColIfMissing('companion_wardrobe', 'season_group', 'TEXT DEFAULT NULL');
  addColIfMissing('companion_wardrobe', 'occasion', 'TEXT DEFAULT NULL');
  addColIfMissing('companion_wardrobe', 'is_full_outfit', 'INTEGER NOT NULL DEFAULT 0');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_wardrobe_comp_season ON companion_wardrobe(companion_id, season_group);
    CREATE INDEX IF NOT EXISTS idx_wardrobe_comp_occasion ON companion_wardrobe(companion_id, occasion);

    CREATE TABLE IF NOT EXISTS companion_wardrobe_sets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      season_group TEXT NOT NULL DEFAULT 'all_season',
      occasion TEXT NOT NULL DEFAULT 'daily',
      item_ids_json TEXT NOT NULL DEFAULT '[]',
      cover_image_path TEXT DEFAULT NULL,
      cover_public_url TEXT DEFAULT NULL,
      pose_id TEXT DEFAULT NULL,
      expression_id TEXT DEFAULT NULL,
      note TEXT DEFAULT '',
      created_by TEXT NOT NULL DEFAULT 'user',
      wear_count INTEGER NOT NULL DEFAULT 0,
      last_worn_at DATETIME DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_wardrobe_sets_comp ON companion_wardrobe_sets(companion_id, season_group, occasion);
  `);

  try {
    const candidates = db.prepare(`
      SELECT id, slot, category, name, color, material, style_tags, visual_prompt, gifted_note, preset_id, season_group, occasion, is_full_outfit
      FROM companion_wardrobe
      WHERE season_group IS NULL OR season_group = ''
         OR occasion IS NULL OR occasion = ''
         OR is_full_outfit = 0
    `).all();
    if (candidates.length) {
      const upd = db.prepare(`
        UPDATE companion_wardrobe
        SET season_group = ?, occasion = ?, is_full_outfit = ?
        WHERE id = ?
      `);
      const tx = db.transaction(() => {
        for (const row of candidates) {
          const inferred = inferWardrobeTaxonomy(row);
          const nextSeason = WARDROBE_SEASONS.includes(row.season_group) ? row.season_group : inferred.seasonGroup;
          const nextOccasion = WARDROBE_OCCASIONS.includes(row.occasion) ? row.occasion : inferred.occasion;
          const nextFull = row.is_full_outfit ? 1 : inferred.isFullOutfit;
          if (nextSeason !== row.season_group || nextOccasion !== row.occasion || nextFull !== row.is_full_outfit) {
            upd.run(nextSeason, nextOccasion, nextFull, row.id);
          }
        }
      });
      tx();
    }
  } catch { /* non-blocking backfill */ }
}

function migrateWardrobeV22() {
  addColIfMissing('companion_wardrobe', 'is_inner_visible', 'INTEGER NOT NULL DEFAULT 0');
  addColIfMissing('companion_wardrobe_sets', 'preferred_image_profile_id', 'TEXT DEFAULT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS idx_wardrobe_comp_slot_status ON companion_wardrobe(companion_id, slot, status)');

  // 仅对历史旧槽位且未设 preset_id 的散件做保守一次性细分归位（不改动套装和已手动细分项）
  try {
    const rows = db.prepare(`
      SELECT id, slot, name, category, is_full_outfit
      FROM companion_wardrobe
      WHERE (preset_id IS NULL OR preset_id = '')
        AND COALESCE(is_full_outfit, 0) = 0
        AND slot IN ('shoes', 'accessory', 'top')
    `).all();
    const upd = db.prepare('UPDATE companion_wardrobe SET slot = ? WHERE id = ?');
    const tx = db.transaction(() => {
      for (const row of rows) {
        const sig = `${row.name || ''} ${row.category || ''}`;
        let nextSlot = null;
        if (row.slot === 'shoes') {
          if (/丝袜|连裤袜|光腿神器|打底袜/u.test(sig) && !/靴|鞋/u.test(sig)) {
            nextSlot = 'tights';
          } else if (/堆堆袜|运动袜|中筒袜|过膝袜|船袜|袜子/u.test(sig) && !/靴|鞋/u.test(sig)) {
            nextSlot = 'socks';
          }
        } else if (row.slot === 'accessory') {
          if (/围巾|丝巾|项链|锁骨链|领结|choker/i.test(sig)) {
            nextSlot = 'neckwear';
          } else if (/手套|手链|手表|戒指/u.test(sig)) {
            nextSlot = 'hand_acc';
          }
        } else if (row.slot === 'top' && /手套/u.test(sig) && !/衬衫|上衣|毛衣|卫衣|连衣裙|外套|鞋|靴/u.test(sig)) {
          nextSlot = 'hand_acc';
        }
        if (nextSlot && nextSlot !== row.slot) upd.run(nextSlot, row.id);
      }
    });
    tx();
  } catch { /* non-blocking migration */ }
}

function migrateWardrobeSplitSlots() {
  try {
    db.transaction(() => {
      db.prepare(`
        UPDATE custom_outfit_presets
        SET slot = 'full_outfit', category = '整套穿搭'
        WHERE id LIKE 'pw_cos_%' AND slot != 'full_outfit'
      `).run();

      const legacyPresets = db.prepare(`
        SELECT id, name, category, visual_prompt
        FROM custom_outfit_presets
        WHERE slot = 'bottom_or_dress'
      `).all();
      const updPreset = db.prepare('UPDATE custom_outfit_presets SET slot = ?, category = ? WHERE id = ?');
      for (const row of legacyPresets) {
        const sig = `${row.name || ''} ${row.category || ''} ${row.visual_prompt || ''}`;
        const nextSlot = ONE_PIECE_DRESS_RE.test(sig) ? 'dress' : 'bottom';
        const nextCat = nextSlot === 'dress'
          ? '连衣裙'
          : (row.category && row.category !== '裙装/下装' ? row.category : '下装');
        updPreset.run(nextSlot, nextCat, row.id);
      }

      const legacyWardrobe = db.prepare(`
        SELECT id, slot, category, name, visual_prompt, preset_id, is_full_outfit
        FROM companion_wardrobe
        WHERE slot = 'bottom_or_dress'
           OR (
             slot != 'full_outfit'
             AND (
               COALESCE(preset_id, '') LIKE 'pw_cos_%'
               OR category LIKE '%整套%'
               OR category LIKE '%套装%'
               OR name LIKE '%+%'
               OR name LIKE '%套装%'
               OR name LIKE '%整套%'
             )
           )
      `).all();
      const updItem = db.prepare('UPDATE companion_wardrobe SET slot = ?, is_full_outfit = ? WHERE id = ?');
      for (const row of legacyWardrobe) {
        const pid = String(row.preset_id || '');
        const isSetRow = pid.startsWith('pw_cos_')
          || /整套|套装/.test(String(row.category || ''))
          || /\+|套装|整套/.test(String(row.name || ''));
        if (isSetRow) {
          updItem.run('full_outfit', 1, row.id);
          continue;
        }
        if (row.slot === 'bottom_or_dress') {
          const sig = `${row.name || ''} ${row.category || ''} ${row.visual_prompt || ''}`;
          const nextSlot = ONE_PIECE_DRESS_RE.test(sig) ? 'dress' : 'bottom';
          updItem.run(nextSlot, row.is_full_outfit ? 1 : 0, row.id);
        }
      }
    })();
  } catch { /* non-blocking migration */ }
}

function migratePendingBindSessions() {
  addColIfMissing('pending_bind_sessions', 'bind_code', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_pending_bind_sessions_bind_code ON pending_bind_sessions(bind_code)');
}

function migrateWechatAccounts() {
  const ensureIndexes = () => {
    db.exec(`
      DROP INDEX IF EXISTS idx_wechat_accounts_account_id;
      DROP INDEX IF EXISTS idx_wechat_accounts_wechat_user_id;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_wechat_accounts_account_id ON wechat_accounts(account_id) WHERE account_id IS NOT NULL AND is_active = 1;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_wechat_accounts_user_id ON wechat_accounts(user_id) WHERE user_id IS NOT NULL AND is_active = 1;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_wechat_accounts_wechat_user_id ON wechat_accounts(wechat_user_id, bot_id) WHERE wechat_user_id IS NOT NULL AND is_active = 1;
      CREATE INDEX IF NOT EXISTS idx_wechat_accounts_session ON wechat_accounts(login_session_id);
      CREATE INDEX IF NOT EXISTS idx_wechat_accounts_companion ON wechat_accounts(companion_id) WHERE companion_id IS NOT NULL;
    `);
  };
  const row = db.prepare(`
    SELECT sql FROM sqlite_master
    WHERE type = 'table' AND name = 'wechat_accounts'
  `).get();
  const sql = row?.sql || '';
  if (sql.includes('account_id') && !sql.includes('bot_id TEXT UNIQUE')) {
    addColIfMissing('wechat_accounts', 'user_id', 'INTEGER REFERENCES user_accounts(id) ON DELETE CASCADE');
    addColIfMissing('wechat_accounts', 'companion_id', 'INTEGER');
    db.prepare('UPDATE wechat_accounts SET user_id = account_id WHERE user_id IS NULL AND account_id IS NOT NULL').run();
    ensureIndexes();
    return;
  }

  db.pragma('foreign_keys = OFF');
  try {
    const tx = db.transaction(() => {
      db.exec(`
        ALTER TABLE wechat_accounts RENAME TO wechat_accounts_old;

        CREATE TABLE wechat_accounts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          account_id INTEGER REFERENCES user_accounts(id) ON DELETE CASCADE,
          user_id INTEGER REFERENCES user_accounts(id) ON DELETE CASCADE,
          wechat_user_id TEXT,
          bot_id TEXT NOT NULL,
          bot_token TEXT NOT NULL,
          companion_id INTEGER,
          display_name TEXT,
          avatar_url TEXT,
          login_session_id TEXT,
          is_active INTEGER DEFAULT 1,
          bound_at DATETIME,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        INSERT INTO wechat_accounts
          (id, bot_id, bot_token, display_name, is_active, created_at, updated_at)
        SELECT id, bot_id, bot_token, display_name, is_active, created_at, created_at
        FROM wechat_accounts_old;

        DROP TABLE wechat_accounts_old;
      `);
    });
    tx();
  } finally {
    db.pragma('foreign_keys = ON');
  }

  ensureIndexes();
}

function migrateCompanions() {
  addColIfMissing('companions', 'owner_account_id', 'INTEGER REFERENCES user_accounts(id)');
  addColIfMissing('companions', 'ownership_status', "TEXT DEFAULT 'verified'");
  db.exec('CREATE INDEX IF NOT EXISTS idx_companions_owner_account ON companions(owner_account_id);');
  const cols = [
    // 上轮已有字段 ↓
    ['age',                   'INTEGER DEFAULT 20'],
    ['role_title',            "TEXT DEFAULT '邻家女孩'"],
    ['avatar_url',            'TEXT'],
    ['hair_color',            "TEXT DEFAULT '黑色'"],
    ['hair_style',            "TEXT DEFAULT '长发'"],
    ['eye_color',             "TEXT DEFAULT '棕色'"],
    ['body_type',             "TEXT DEFAULT '匀称'"],
    ['height',                'INTEGER DEFAULT 165'],
    ['clothing_style',        "TEXT DEFAULT '甜美'"],
    ['personality_tags',      'TEXT DEFAULT \'["温柔","体贴"]\''],
    ['mbti',                  'TEXT'],
    ['introvert_level',       'INTEGER DEFAULT 5'],
    ['intimacy_level',        "TEXT DEFAULT '慢慢熟悉'"],
    ['speech_styles',         'TEXT DEFAULT \'["自然口语"]\''],
    ['use_emoji_level',       'INTEGER DEFAULT 5'],
    ['use_kaomoji',           'INTEGER DEFAULT 0'],
    ['reply_length',          "TEXT DEFAULT '适中(3-4句)'"],
    ['can_joke',              'INTEGER DEFAULT 1'],
    ['avoid_cheesy',          'INTEGER DEFAULT 0'],
    ['no_pressure',           'INTEGER DEFAULT 0'],
    ['occasional_tantrum',    'INTEGER DEFAULT 0'],
    ['encouraging',           'INTEGER DEFAULT 1'],
    ['nsfw_level',            'INTEGER DEFAULT 0'],
    ['hobbies',               "TEXT DEFAULT '[]'"],
    ['favorite_food',         'TEXT'],
    ['favorite_music',        'TEXT'],
    ['pet_preference',        'TEXT'],
    ['how_met',               'TEXT'],
    ['relationship_status',   "TEXT DEFAULT '普通朋友'"],
    ['shared_memory',         'TEXT'],
    ['memory_priorities',     'TEXT DEFAULT \'["我的喜好","情绪变化"]\''],
    ['proactive_enabled',     'INTEGER DEFAULT 1'],
    ['proactive_frequency',   "TEXT DEFAULT '适中'"],
    ['proactive_time_window', "TEXT DEFAULT '07:30-24:00'"],
    ['voice_reply_enabled',   'INTEGER DEFAULT 0'],
    ['sticker_reply_enabled', 'INTEGER DEFAULT 0'],
    ['call_user_as',          "TEXT DEFAULT '你'"],
    ['user_call_her_as',      'TEXT'],
    ['forbidden_topics',      "TEXT DEFAULT '[]'"],
    ['updated_at',            'DATETIME DEFAULT CURRENT_TIMESTAMP'],
    // 本轮新增字段 ↓
    ['memory_enabled',        'INTEGER DEFAULT 1'],
    ['current_mood',          "TEXT DEFAULT '平静'"],
    ['mood_updated_at',       'DATETIME'],
    ['affection_level',       'INTEGER DEFAULT 0'],
    ['relationship_stage',    "TEXT DEFAULT '陌生人'"],
    ['current_scene',         "TEXT DEFAULT '在家'"],
    ['scene_recorded_at',     'DATETIME'],
    ['scene_history',         "TEXT DEFAULT '[]'"],
    ['backstory',             'TEXT'],
    ['family_background',     'TEXT'],
    ['education',             'TEXT'],
    ['secrets',               'TEXT'],
    ['voice_style',           "TEXT DEFAULT '温柔'"],
    ['voice_speed',           'REAL DEFAULT 1.0'],
    ['chat_modes',            'TEXT DEFAULT \'["日常聊天"]\''],
    ['chat_mode_active',      "TEXT DEFAULT '日常聊天'"],
    // v1.7.0: 她不喜欢的东西（话题/食物/类型/人格特质），聊到时她会直接说不喜欢
    // 而不是假装共鸣。与 forbidden_topics 区别：forbidden 是"完全不聊"，dislikes
    // 是"会聊但表达不喜欢"。
    ['dislikes',              "TEXT DEFAULT '[]'"],
  ];
  for (const [col, def] of cols) addColIfMissing('companions', col, def);
}

function migrateCompanionMemoriesV2() {
  // 语义检索 + pin 机制需要的新列
  addColIfMissing('companion_memories', 'pinned', 'INTEGER DEFAULT 0');
  addColIfMissing('companion_memories', 'keywords', 'TEXT');
  addColIfMissing('companion_memories', 'embedding', 'BLOB');
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_pinned ON companion_memories(companion_id, pinned DESC, importance DESC)`);
}

function migrateDailyScheduleV2() {
  addColIfMissing('companion_daily_schedule', 'mood_segments', 'TEXT');
}

function migrateConfessionFields() {
  addColIfMissing('companions', 'confessed_at', 'DATETIME');
  addColIfMissing('companions', 'user_confessed_at', 'DATETIME');
  // v1.x 关系节奏：每日好感上限 + 升恋人时间（深爱时间门槛用）
  addColIfMissing('companions', 'affection_day', 'TEXT');
  addColIfMissing('companions', 'affection_today', 'INTEGER DEFAULT 0');
  addColIfMissing('companions', 'became_lover_at', 'DATETIME');
  addColIfMissing('companions', 'last_photo_at', 'DATETIME');
  addColIfMissing('companions', 'last_photo_caption', 'TEXT');
  // v1.16.x: 「窗口将关·临门一脚」防重复标记（unix 秒）。> last_user_reply_at 即本离开周期已发过。
  addColIfMissing('companions', 'last_lastcall_at', 'INTEGER');
}

// ─── Memory v3：分层 / 权重 / 状态 / 遗忘曲线 ─────────────────────────────────
function migrateMemoryV3() {
  addColIfMissing('companion_memories', 'memory_layer',  "TEXT DEFAULT 'event'");
  addColIfMissing('companion_memories', 'memory_weight', 'INTEGER DEFAULT 3');
  addColIfMissing('companion_memories', 'memory_status', "TEXT DEFAULT 'active'");
  addColIfMissing('companion_memories', 'memory_source', "TEXT DEFAULT 'auto'");
  // v1.x 修(#1)：回填存量 memory_layer（此前 saveMemories 没写 layer，全卡在 'event'）。
  // 只动"被错标成 event 但 type 不是 event/image"的行，幂等（修对后不再匹配）。
  try {
    db.prepare(`
      UPDATE companion_memories SET memory_layer = CASE memory_type
        WHEN 'fact' THEN 'user_fact'
        WHEN 'preference' THEN 'preference'
        WHEN 'emotion' THEN 'emotion'
        WHEN 'daily_summary' THEN 'summary'
        WHEN 'weekly_summary' THEN 'summary'
        WHEN 'monthly_summary' THEN 'summary'
        ELSE 'event' END
      WHERE memory_layer IS NULL
         OR (memory_layer = 'event' AND memory_type NOT IN ('event','image'))
    `).run();
  } catch (e) { /* 表/列尚未就绪时忽略，下次启动再回填 */ }
  addColIfMissing('companion_memories', 'locked',        'INTEGER DEFAULT 0');
  addColIfMissing('companion_memories', 'do_not_mention','INTEGER DEFAULT 0');
  addColIfMissing('companion_memories', 'conflict_of',   'INTEGER');
  addColIfMissing('companion_memories', 'last_used_at',  'TEXT');
  addColIfMissing('companion_memories', 'use_count',     'INTEGER DEFAULT 0');
  addColIfMissing('companion_memories', 'decay_score',   'REAL DEFAULT 1.0');
  addColIfMissing('companion_memories', 'sensitive_flag','INTEGER DEFAULT 0');
  addColIfMissing('companion_memories', 'updated_at',    'TEXT');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_memories_companion_layer_status
      ON companion_memories(companion_id, memory_layer, memory_status);
    CREATE INDEX IF NOT EXISTS idx_memories_companion_weight
      ON companion_memories(companion_id, memory_weight DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_companion_locked
      ON companion_memories(companion_id, locked, pinned);
    CREATE INDEX IF NOT EXISTS idx_memories_companion_last_used
      ON companion_memories(companion_id, last_used_at DESC);
  `);
}

// A durable barrier keeps hard deletion/restoration from silently re-approving old derivatives.
function migrateMemoryAdmission() {
  addColIfMissing('companion_memories', 'embedding_meta', 'TEXT');
  addColIfMissing('companion_memories', 'compacted_into', 'INTEGER');
  addColIfMissing('companion_memories', 'memory_subject', "TEXT DEFAULT 'unknown'");
  addColIfMissing('companion_memories', 'memory_evidence', 'TEXT');
  addColIfMissing('companion_memories', 'memory_origin', "TEXT DEFAULT 'unknown'");
  addColIfMissing('companion_memories', 'origin_metadata', 'TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS user_profile_evidence (
    companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL, field TEXT NOT NULL, source_memory_ids TEXT,
    manual_revision INTEGER, PRIMARY KEY(companion_id,user_id,field)
  )`);
  addColIfMissing('companion_memories', 'source_memory_ids', 'TEXT');
  addColIfMissing('companion_memories', 'source_recall_revision', 'INTEGER');
  addColIfMissing('companion_memories', 'recall_blocked', 'INTEGER DEFAULT 0');
  db.exec(`CREATE TABLE IF NOT EXISTS memory_recall_barriers (
    companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    summary_revision INTEGER NOT NULL DEFAULT 0,
    revoked_at TEXT NOT NULL,
    turn_id_cutoff INTEGER NOT NULL DEFAULT 0,
    clear_revision INTEGER NOT NULL DEFAULT 0,
    clear_turn_id_cutoff INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (companion_id, user_id)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS memory_revoked_turns (
    companion_id INTEGER NOT NULL, user_id TEXT NOT NULL, turn_id INTEGER NOT NULL,
    revoked_at TEXT NOT NULL, PRIMARY KEY (companion_id,user_id,turn_id)
  )`);
  db.transaction(() => {
    const needSummaryRevision = !db.pragma('table_info(memory_recall_barriers)').some(col => col.name === 'summary_revision');
    addColIfMissing('memory_recall_barriers', 'summary_revision', 'INTEGER NOT NULL DEFAULT 0');
    if (needSummaryRevision) db.exec('UPDATE memory_recall_barriers SET summary_revision = revision');
    const snapshot = !db.pragma('table_info(memory_recall_barriers)').some(col => col.name === 'clear_revision');
    addColIfMissing('memory_recall_barriers','clear_revision','INTEGER NOT NULL DEFAULT 0');
    addColIfMissing('memory_recall_barriers','clear_turn_id_cutoff','INTEGER NOT NULL DEFAULT 0');
    if (snapshot) {
      db.exec(`UPDATE memory_recall_barriers SET clear_revision=revision, clear_turn_id_cutoff=turn_id_cutoff;
        UPDATE user_profile_evidence SET manual_revision=-1 WHERE manual_revision IS NOT NULL
          AND manual_revision != COALESCE((SELECT revision FROM memory_recall_barriers b
            WHERE b.companion_id=user_profile_evidence.companion_id AND b.user_id=user_profile_evidence.user_id),0)`);
    }
  })();
  // Legacy writers insert a fully populated cutoff. New writers initialize at zero and update explicitly.
  db.exec(`CREATE TRIGGER IF NOT EXISTS legacy_memory_barrier AFTER INSERT ON memory_recall_barriers
    WHEN NEW.turn_id_cutoff>0 AND NEW.clear_revision=0 AND NEW.clear_turn_id_cutoff=0
    BEGIN UPDATE memory_recall_barriers SET clear_turn_id_cutoff=NEW.turn_id_cutoff, clear_revision=NEW.revision
      WHERE companion_id=NEW.companion_id AND user_id=NEW.user_id; END`);
  // Existing restricted rows predate the write hooks. Keep contents, seed conservative recall barriers.
  db.exec(`CREATE TRIGGER IF NOT EXISTS legacy_memory_summary_barrier AFTER INSERT ON memory_recall_barriers
    WHEN NEW.revision > 0 AND NEW.summary_revision = 0
    BEGIN UPDATE memory_recall_barriers SET summary_revision = NEW.revision
      WHERE companion_id = NEW.companion_id AND user_id = NEW.user_id; END`);
  db.exec(`INSERT OR IGNORE INTO memory_recall_barriers (companion_id, user_id, revision, revoked_at, turn_id_cutoff)
    SELECT m.companion_id, m.user_id, 1, CURRENT_TIMESTAMP,
      COALESCE((SELECT MAX(t.id) FROM companion_conversation_turns t WHERE t.companion_id=m.companion_id), 0)
    FROM companion_memories m
    WHERE COALESCE(m.memory_status, 'active') != 'active' OR COALESCE(m.do_not_mention, 0) != 0
    GROUP BY m.companion_id, m.user_id`);
}

// ─── Emotion State Machine ─────────────────────────────────────────────────────
function migrateEmotionState() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_emotion_state (
      companion_id INTEGER PRIMARY KEY REFERENCES companions(id) ON DELETE CASCADE,
      affection    INTEGER DEFAULT 0,
      trust        INTEGER DEFAULT 50,
      dependency   INTEGER DEFAULT 30,
      possessiveness INTEGER DEFAULT 20,
      security     INTEGER DEFAULT 50,
      energy       INTEGER DEFAULT 60,
      mood         TEXT    DEFAULT 'neutral',
      updated_at   TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  // v1.6: 扩 4 维 — patience（耐心）/ excitement（兴奋短期）/ annoyance（烦躁短期）/ gratitude（感激）
  addColIfMissing('companion_emotion_state', 'patience',   'INTEGER DEFAULT 60');
  addColIfMissing('companion_emotion_state', 'excitement', 'INTEGER DEFAULT 30');
  addColIfMissing('companion_emotion_state', 'annoyance',  'INTEGER DEFAULT 0');
  addColIfMissing('companion_emotion_state', 'gratitude',  'INTEGER DEFAULT 40');
  // v1.8.0 #1: 即时状态 — 她此刻是否方便聊天 / 注意力是否在你身上
  // availability: free / busy / half  （free=完全有空，busy=在忙真不便，half=能回但分心）
  // attention:    0-100  （对你这次消息的注意力。低 → 回复短/略走神/略有延迟感）
  addColIfMissing('companion_emotion_state', 'availability', "TEXT DEFAULT 'free'");
  addColIfMissing('companion_emotion_state', 'attention',    'INTEGER DEFAULT 80');
  // v1.14.3 (C): mood 强度 0-100 —— 让情绪有"惯性"，不被弱刺激一句话切换；负面退出慢。
  addColIfMissing('companion_emotion_state', 'mood_intensity', 'INTEGER DEFAULT 0');
}

// ─── Proactive Engine v2 ───────────────────────────────────────────────────────
function migrateProactiveEngineV2() {
  addColIfMissing('companions', 'proactive_intensity',    "TEXT DEFAULT 'normal'");
  // v1.14 依恋风格：secure（安全型·默认）/ anxious（焦虑型·黏·被冷落时升级快·更追）/ avoidant（回避型·早抽离·话变冷·不示弱）
  addColIfMissing('companions', 'attachment_style',       "TEXT DEFAULT 'secure'");
  // v1.19.3 初恋特质：1=她从没谈过恋爱、你是她初恋（笨拙earnest、珍惜firsts、不会套路）；0=关闭。默认开。
  addColIfMissing('companions', 'first_love',             'INTEGER DEFAULT 1');
  // v1.20 安全收尾 (Issue #3)：未成年人安全模式。粘性 flag——检测到自曝未成年置 1。
  // **故意不进 ALLOWED_FIELDS**（通用 PATCH 一拨就关 = 没有粘性），解除只走专用端点
  // POST /api/companions/:id/age-attestation（显式年龄声明 + attested_at 留痕）。
  addColIfMissing('companions', 'safe_mode',              'INTEGER DEFAULT 0');
  addColIfMissing('companions', 'safe_mode_attested_at',  'TEXT');
  // v1.13 双语：界面/AI 语言（'zh' | 'en'），默认中文
  addColIfMissing('companions', 'locale',                 "TEXT DEFAULT 'zh'");
  // 相处物理距离底盘：local（经典同城·默认兼容存量）| ldr（异地恋·推荐）| digital（清醒跨次元）
  addColIfMissing('companions', 'presence_mode',          "TEXT DEFAULT 'local'");
  addColIfMissing('companions', 'last_user_reply_at',     'TEXT');
  addColIfMissing('companions', 'last_proactive_reply_at','TEXT');
  addColIfMissing('companions', 'missing_score',          'REAL DEFAULT 0');
}

// ─── Emotion History ──────────────────────────────────────────────────────────
function migrateEmotionHistory() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_emotion_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      affection    INTEGER,
      trust        INTEGER,
      dependency   INTEGER,
      possessiveness INTEGER,
      security     INTEGER,
      energy       INTEGER,
      mood         TEXT,
      source       TEXT DEFAULT 'auto',
      created_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_emotion_history_companion_created
      ON companion_emotion_history(companion_id, created_at DESC);
  `);
  // v1.6: 历史表也加 4 维（旧行保持 NULL）
  addColIfMissing('companion_emotion_history', 'patience',   'INTEGER');
  addColIfMissing('companion_emotion_history', 'excitement', 'INTEGER');
  addColIfMissing('companion_emotion_history', 'annoyance',  'INTEGER');
  addColIfMissing('companion_emotion_history', 'gratitude',  'INTEGER');
}

export function insertEmotionHistory(companionId, state, source = 'auto') {
  const db = getDb();
  db.prepare(`
    INSERT INTO companion_emotion_history
      (companion_id, affection, trust, dependency, possessiveness, security, energy, mood,
       patience, excitement, annoyance, gratitude,
       source, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    companionId,
    state.affection   ?? null,
    state.trust       ?? null,
    state.dependency  ?? null,
    state.possessiveness ?? null,
    state.security    ?? null,
    state.energy      ?? null,
    state.mood        ?? null,
    state.patience    ?? null,
    state.excitement  ?? null,
    state.annoyance   ?? null,
    state.gratitude   ?? null,
    source,
    new Date().toISOString(),
  );
}

export function getEmotionHistoryTrend(companionId, days = 7) {
  const db = getDb();
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  return db.prepare(`
    SELECT id, companion_id, affection, trust, dependency, possessiveness, security, energy, mood, source, created_at
    FROM companion_emotion_history
    WHERE companion_id = ? AND created_at >= ?
    ORDER BY created_at ASC
  `).all(companionId, since);
}

export function getLastEmotionHistoryAt(companionId) {
  const db = getDb();
  const row = db.prepare(`
    SELECT created_at FROM companion_emotion_history
    WHERE companion_id = ? ORDER BY created_at DESC LIMIT 1
  `).get(companionId);
  return row?.created_at ?? null;
}

export function cleanupOldEmotionHistory(companionId) {
  const db = getDb();
  const cutoff = new Date(Date.now() - 90 * 86400_000).toISOString();
  db.prepare(`DELETE FROM companion_emotion_history WHERE companion_id = ? AND created_at < ?`)
    .run(companionId, cutoff);
}

// ─── Diary（她的日记）─────────────────────────────────────────────────────────
// 每天 / 每周由 src/diary.mjs 用她的人设口吻写的第一人称日记。
// UNIQUE(companion_id, date_key, kind) 保证同一天同类型只有一篇，重跑覆盖（幂等）。
function migrateDiary() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_diary (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      user_id INTEGER,
      date_key TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'daily',
      mood TEXT,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(companion_id, date_key, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_diary_companion_date
      ON companion_diary(companion_id, date_key DESC);
  `);
}

export function upsertDiaryEntry({ companionId, userId = null, dateKey, kind = 'daily', mood = null, content }) {
  const db = getDb();
  db.prepare(`
    INSERT INTO companion_diary (companion_id, user_id, date_key, kind, mood, content, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(companion_id, date_key, kind) DO UPDATE SET
      mood = excluded.mood,
      content = excluded.content,
      created_at = excluded.created_at
  `).run(companionId, userId, dateKey, kind, mood, String(content).slice(0, 2000), new Date().toISOString());
  return db.prepare('SELECT * FROM companion_diary WHERE companion_id = ? AND date_key = ? AND kind = ?')
    .get(companionId, dateKey, kind);
}

export function getDiaryEntry(companionId, dateKey, kind = 'daily') {
  const db = getDb();
  return db.prepare('SELECT * FROM companion_diary WHERE companion_id = ? AND date_key = ? AND kind = ?')
    .get(companionId, dateKey, kind) || null;
}

export function getDiaryEntries(companionId, { limit = 30, offset = 0, kind = null } = {}) {
  const db = getDb();
  const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  if (kind) {
    return db.prepare(`
      SELECT id, companion_id, date_key, kind, mood, content, created_at
      FROM companion_diary WHERE companion_id = ? AND kind = ?
      ORDER BY date_key DESC, id DESC LIMIT ? OFFSET ?
    `).all(companionId, kind, safeLimit, safeOffset);
  }
  return db.prepare(`
    SELECT id, companion_id, date_key, kind, mood, content, created_at
    FROM companion_diary WHERE companion_id = ?
    ORDER BY date_key DESC, id DESC LIMIT ? OFFSET ?
  `).all(companionId, safeLimit, safeOffset);
}

export function countDiaryEntries(companionId, { kind = null } = {}) {
  const db = getDb();
  if (kind) {
    return db.prepare('SELECT COUNT(*) AS n FROM companion_diary WHERE companion_id = ? AND kind = ?')
      .get(companionId, kind).n;
  }
  return db.prepare('SELECT COUNT(*) AS n FROM companion_diary WHERE companion_id = ?')
    .get(companionId).n;
}

// ─── P2 Tables (achievements, event graph) ───────────────────────────────────
function migrateP2Tables() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_achievements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL,
      achievement_key TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      unlocked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      metadata_json TEXT,
      UNIQUE(companion_id, achievement_key)
    );
    CREATE INDEX IF NOT EXISTS idx_achievements_companion
      ON companion_achievements(companion_id, unlocked_at DESC);

    CREATE TABLE IF NOT EXISTS memory_entities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL,
      entity_type TEXT NOT NULL,
      name TEXT NOT NULL,
      aliases_json TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_memory_entities_companion
      ON memory_entities(companion_id, updated_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_entities_uniq
      ON memory_entities(companion_id, entity_type, name);

    CREATE TABLE IF NOT EXISTS memory_relations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL,
      source_entity_id INTEGER NOT NULL,
      relation_type TEXT NOT NULL,
      target_entity_id INTEGER NOT NULL,
      evidence_memory_id INTEGER,
      confidence REAL DEFAULT 0.5,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_memory_relations_companion
      ON memory_relations(companion_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_relations_source
      ON memory_relations(source_entity_id);
    CREATE INDEX IF NOT EXISTS idx_memory_relations_target
      ON memory_relations(target_entity_id);
  `);
}

function migrateAppSettings() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      value_type TEXT NOT NULL DEFAULT 'string',
      secret INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

function initAvatarPresets() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS avatar_presets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_name TEXT NOT NULL UNIQUE,
      prompt TEXT NOT NULL,
      age_range TEXT,                    -- 'teen' / 'college' / 'young_pro'
      hair_color TEXT,                   -- 'black' / 'brown' / 'blonde' / 'pink' / ...
      hair_style TEXT,                   -- 'long' / 'short' / 'twin_tail' / 'curly' / 'bob' / 'ponytail'
      vibe TEXT,                         -- 'sweet' / 'cool' / 'energetic' / 'gentle' / 'tsundere' / 'mature'
      style TEXT,                        -- 'ghibli' / 'pixiv' / 'kyoani' / 'watercolor' / 'modern'
      clothing TEXT,                     -- 'school' / 'casual' / 'sweet' / 'cool' / 'literary'
      score REAL DEFAULT 0,              -- Gemini Vision 评分 0-10
      score_notes TEXT,                  -- 评分理由
      embedding BLOB,                    -- 768 维（基于 prompt 的语义向量，用于匹配）
      enabled INTEGER DEFAULT 1,         -- 评分 < 7 的被禁用
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_avatar_presets_enabled_score ON avatar_presets(enabled, score DESC);
    CREATE INDEX IF NOT EXISTS idx_avatar_presets_vibe ON avatar_presets(vibe);
  `);
}

function migrateCompanionMemories() {
  const row = db.prepare(`
    SELECT sql FROM sqlite_master
    WHERE type = 'table' AND name = 'companion_memories'
  `).get();
  const sql = row?.sql || '';
  if (!sql || sql.includes("'monthly_summary'")) return;

  db.pragma('foreign_keys = OFF');
  try {
    const tx = db.transaction(() => {
      db.exec(`
        ALTER TABLE companion_memories RENAME TO companion_memories_old;

        CREATE TABLE companion_memories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          memory_type TEXT NOT NULL CHECK(memory_type IN ('fact','preference','event','emotion','image','daily_summary','weekly_summary','monthly_summary')),
          content TEXT NOT NULL,
          importance INTEGER DEFAULT 5 CHECK(importance BETWEEN 1 AND 10),
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        INSERT INTO companion_memories (id, companion_id, user_id, memory_type, content, importance, created_at)
        SELECT id, companion_id, user_id, memory_type, content, importance, created_at
        FROM companion_memories_old;

        DROP TABLE companion_memories_old;
      `);
    });
    tx();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_memories_companion ON companion_memories(companion_id, user_id, importance DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_created   ON companion_memories(created_at DESC);
  `);
}

// ─── 工具 ─────────────────────────────────────────────────────────────────────
function parseJson(v, fallback = []) {
  if (Array.isArray(v) || (fallback !== null && typeof fallback === 'object' && !Array.isArray(fallback) && typeof v === 'object')) return v;
  if (typeof v !== 'string') return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
}

function toJson(v) {
  if (typeof v === 'string') {
    try { return JSON.stringify(JSON.parse(v)); } catch { return v; }
  }
  return JSON.stringify(v ?? []);
}

// ─── 字段集合 ─────────────────────────────────────────────────────────────────
const JSON_ARRAY_FIELDS = new Set([
  'personality_tags', 'speech_styles', 'hobbies', 'memory_priorities', 'forbidden_topics',
  'scene_history', 'chat_modes',
  'dislikes',  // v1.7.0: 她不喜欢的话题/食物/类型/人格特质
]);
// export 供 scripts/persona_export_drift_check.mjs 对账——布尔语义字段漏加这里时
// REST PUT 传 JSON 布尔会 SQLite 绑定 500（v1.19.3 first_love 踩过）
export const BOOL_FIELDS = new Set([
  'use_kaomoji', 'can_joke', 'avoid_cheesy', 'no_pressure', 'occasional_tantrum',
  'encouraging', 'proactive_enabled', 'voice_reply_enabled', 'sticker_reply_enabled',
  'memory_enabled', 'silent_mode', 'first_love',
]);
// export 供 scripts/persona_export_drift_check.mjs 对账（新人格字段漏加导出时 CI 报错）
export const ALLOWED_FIELDS = new Set([
  'name', 'age', 'role_title', 'avatar_url',
  'hair_color', 'hair_style', 'eye_color', 'body_type', 'height', 'clothing_style',
  'personality_tags', 'mbti', 'introvert_level',
  'intimacy_level',
  'speech_styles', 'use_emoji_level', 'use_kaomoji', 'reply_length',
  'can_joke', 'avoid_cheesy', 'no_pressure', 'occasional_tantrum', 'encouraging', 'nsfw_level',
  'hobbies', 'favorite_food', 'favorite_music', 'pet_preference',
  'how_met', 'relationship_status', 'shared_memory',
  'memory_priorities',
  'proactive_enabled', 'proactive_frequency', 'proactive_time_window', 'proactive_daily_target',
  'attachment_style', 'first_love', 'presence_mode',
  'silent_mode',
  'voice_reply_enabled', 'voice_id',
  'voice_reply_enabled', 'sticker_reply_enabled',
  'call_user_as', 'user_call_her_as',
  'persona_prompt', 'forbidden_topics', 'dislikes',
  // 新增
  'memory_enabled', 'current_mood', 'affection_level', 'relationship_stage',
  'current_scene', 'scene_history', 'backstory', 'family_background', 'education', 'secrets',
  'voice_style', 'voice_speed', 'chat_modes', 'chat_mode_active',
  'temperature', 'max_tokens', 'top_p',
]);

function buildUpsertFields(data) {
  const cols = [], values = [];
  for (const [k, v] of Object.entries(data)) {
    if (!ALLOWED_FIELDS.has(k)) continue;
    cols.push(k);
    if (JSON_ARRAY_FIELDS.has(k)) values.push(toJson(v));
    else if (BOOL_FIELDS.has(k))  values.push(v ? 1 : 0);
    else                           values.push(v ?? null);
  }
  if (cols.includes('current_scene')) {
    cols.push('scene_recorded_at');
    values.push(new Date().toISOString());
  }
  return { cols, placeholders: cols.map(() => '?'), values };
}

/** 解析 DB 行为 JS 对象（JSON 字段 + bool 字段） */
export function parseCompanionRow(row) {
  if (!row) return null;
  return {
    ...row,
    personality_tags:     parseJson(row.personality_tags, []),
    speech_styles:        parseJson(row.speech_styles, []),
    hobbies:              parseJson(row.hobbies, []),
    memory_priorities:    parseJson(row.memory_priorities, []),
    forbidden_topics:     parseJson(row.forbidden_topics, []),
    dislikes:             parseJson(row.dislikes, []),
    scene_history:        parseJson(row.scene_history, []),
    chat_modes:           parseJson(row.chat_modes, []),
    use_kaomoji:           !!row.use_kaomoji,
    can_joke:              !!row.can_joke,
    avoid_cheesy:          !!row.avoid_cheesy,
    no_pressure:           !!row.no_pressure,
    occasional_tantrum:    !!row.occasional_tantrum,
    encouraging:           !!row.encouraging,
    proactive_enabled:     !!row.proactive_enabled,
    voice_reply_enabled:   !!row.voice_reply_enabled,
    sticker_reply_enabled: !!row.sticker_reply_enabled,
    memory_enabled:        !!row.memory_enabled,
    silent_mode:           !!row.silent_mode,
  };
}

// ─── poll_state（per bot_id） ────────────────────────────────────────────────
export function upsertPollBuf(botId, buf) {
  if (!botId) return;
  const db = getDb();
  db.prepare(`
    INSERT INTO poll_state (bot_id, buf, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(bot_id) DO UPDATE SET
      buf = excluded.buf,
      updated_at = CURRENT_TIMESTAMP
  `).run(botId, buf || '');
}

export function getPollBuf(botId) {
  if (!botId) return null;
  const db = getDb();
  const row = db.prepare('SELECT buf FROM poll_state WHERE bot_id = ? LIMIT 1').get(botId);
  return row?.buf || null;
}

export function clearPollBuf(botId) {
  if (!botId) return 0;
  const db = getDb();
  return db.prepare('DELETE FROM poll_state WHERE bot_id = ?').run(botId).changes;
}

// ─── 获取所有 active 绑定（multi-tenant polling pool） ──────────────────────
export function getActiveBotAccounts() {
  const db = getDb();
  return db.prepare(`
    SELECT
      account_id,
      user_id,
      wechat_user_id,
      bot_id,
      bot_token,
      companion_id,
      display_name,
      datetime(updated_at) AS updated_at
    FROM wechat_accounts
    WHERE is_active = 1
      AND bot_id IS NOT NULL
      AND bot_token IS NOT NULL
      AND bot_token <> ''
    ORDER BY updated_at DESC
  `).all();
}

export function getActiveBotByAccountId(accountId) {
  if (!accountId) return null;
  const db = getDb();
  return db.prepare(`
    SELECT account_id, user_id, wechat_user_id, bot_id, bot_token, companion_id
    FROM wechat_accounts
    WHERE account_id = ? AND is_active = 1 AND bot_token IS NOT NULL AND bot_token <> ''
    ORDER BY updated_at DESC
    LIMIT 1
  `).get(accountId);
}

/**
 * For proactive sender: find the bot ctx that owns this companion.
 * Returns { token, botId, baseUrl, wechatUserId } or null.
 *
 * v1.9.5 安全修复：与 v1.9.4 同类 — 之前版本含
 * `wa.wechat_user_id = u.wechat_user_id` 隐式 JOIN（"绑了同微信号 =
 * 共享 bot context"），可让 proactive 在数据脏时给 companion A 使用
 * companion B 的 bot_token，把消息发到错误的微信号去。
 *
 * 新规则：只显式 wa.companion_id = ?。如果该 companion 没有 active
 * wechat 绑定行（通常意味着用户还没绑微信，或绑定被停用），返回 null
 * → proactive 主流程会跳过本次发送，是合理 fallback。
 */
export function getBotContextForCompanion(companionId) {
  if (!companionId) return null;
  const db = getDb();
  const row = db.prepare(`
    SELECT bot_id, bot_token, wechat_user_id
    FROM wechat_accounts
    WHERE is_active = 1
      AND companion_id = ?
      AND bot_token IS NOT NULL AND bot_token <> ''
    ORDER BY updated_at DESC
    LIMIT 1
  `).get(companionId);
  if (!row) return null;
  return {
    token: row.bot_token,
    botId: row.bot_id,
    wechatUserId: row.wechat_user_id,
  };
}

// ─── email verification codes ────────────────────────────────────────────────
export function getLastVerificationSend(email) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM email_verification_sends
    WHERE email = ?
    ORDER BY sent_at_ms DESC
    LIMIT 1
  `).get(email);
}

export function countVerificationSendsSince(email, sinceMs) {
  const db = getDb();
  return db.prepare(`
    SELECT COUNT(*) AS n FROM email_verification_sends
    WHERE email = ? AND sent_at_ms >= ?
  `).get(email, sinceMs)?.n ?? 0;
}

export function saveVerificationCode({ email, purpose, codeHash, expiresAtMs, sentAtMs }) {
  const db = getDb();
  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO email_verification_codes (email, purpose, code_hash, expires_at_ms, sent_at_ms)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(email, purpose) DO UPDATE SET
        code_hash = excluded.code_hash,
        expires_at_ms = excluded.expires_at_ms,
        sent_at_ms = excluded.sent_at_ms
    `).run(email, purpose, codeHash, expiresAtMs, sentAtMs);

    db.prepare(`
      INSERT INTO email_verification_sends (email, purpose, sent_at_ms)
      VALUES (?, ?, ?)
    `).run(email, purpose, sentAtMs);

    db.prepare('DELETE FROM email_verification_codes WHERE expires_at_ms < ?').run(sentAtMs);
    db.prepare('DELETE FROM email_verification_sends WHERE sent_at_ms < ?').run(sentAtMs - 24 * 60 * 60 * 1000);
  });
  tx();
}

export function getVerificationCode(email, purpose) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM email_verification_codes
    WHERE email = ? AND purpose = ?
  `).get(email, purpose);
}

export function deleteVerificationCode(email, purpose) {
  const db = getDb();
  db.prepare('DELETE FROM email_verification_codes WHERE email = ? AND purpose = ?').run(email, purpose);
}

// v1.11.0 安全(M1)：验证码每次校验失败调用一次；尝试数 +1，达上限即作废该码，
// 让 6 位码无法被无限暴力穷举（配合 verify-code 端点限流）。
export const MAX_CODE_ATTEMPTS = 5;
export function bumpVerificationAttempt(email, purpose) {
  const db = getDb();
  db.prepare('UPDATE email_verification_codes SET attempts = COALESCE(attempts, 0) + 1 WHERE email = ? AND purpose = ?')
    .run(email, purpose);
  const row = db.prepare('SELECT attempts FROM email_verification_codes WHERE email = ? AND purpose = ?').get(email, purpose);
  if (row && row.attempts >= MAX_CODE_ATTEMPTS) {
    db.prepare('DELETE FROM email_verification_codes WHERE email = ? AND purpose = ?').run(email, purpose);
  }
}

// ─── user accounts ───────────────────────────────────────────────────────────
function publicAccount(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function createUserAccount({ username, email, passwordHash, birthday = null, ageAtRegistration = null, termsVersion = null }) {
  const db = getDb();
  const info = db.prepare(`
    INSERT INTO user_accounts (username, email, password_hash, birthday, age_at_registration, terms_accepted_at, terms_version)
    VALUES (?, ?, ?, ?, ?, CASE WHEN ? IS NOT NULL THEN CURRENT_TIMESTAMP ELSE NULL END, ?)
  `).run(username, email, passwordHash, birthday, ageAtRegistration, termsVersion, termsVersion);
  return getUserAccountById(info.lastInsertRowid);
}

/**
 * 单用户模式 (v1.5.1) 用：找/创建一个"主人"账号，作为 SINGLE_USER=true 时自动登录的身份。
 * - 已有任意账号 → 返回 ID 最小且未被封禁的（一般是最早注册的，等价于 admin）
 * - 没有账号 → 创建一个 owner，密码用随机 hash 占位（用户从不用密码登）
 * 注意：调用方应自行先判断 process.env.SINGLE_USER === 'true'，本函数不做环境变量检查。
 */
export function getOrCreateSingleUserOwner() {
  const db = getDb();
  const existing = db.prepare(`
    SELECT * FROM user_accounts
    WHERE COALESCE(is_banned, 0) = 0
    ORDER BY id ASC LIMIT 1
  `).get();
  if (existing) return existing;
  // 创建一个 owner 账号 — 密码 hash 是随机 32 字节 hex，用户永远不会用它登录
  const randomHash = 'single-user-no-password-' + (Math.random().toString(36).slice(2) + Date.now().toString(36));
  return createUserAccount({
    username: 'owner',
    email: 'owner@local',
    passwordHash: randomHash,
    termsVersion: 'single-user-mode',
  });
}

/**
 * 年龄相关 helper：根据 user_accounts.birthday + age_at_registration 返回
 *   { age, isMinor, canNsfw }
 *   - 用户没填生日 → 当成年处理（用户协议已写明禁未成年；不强制 KYC）
 *   - 填了生日 < 16 → canNsfw=false（仍强制 NSFW=0）
 *   - 填了生日 >= 16 → canNsfw=true
 */
export function getUserAgeStatus(accountId) {
  if (!accountId) return { age: null, isMinor: false, canNsfw: true, ageKnown: false };
  const db = getDb();
  const row = db.prepare('SELECT birthday, age_at_registration FROM user_accounts WHERE id = ?').get(accountId);
  if (!row) return { age: null, isMinor: false, canNsfw: true, ageKnown: false };

  let age = null;
  if (row.birthday && /^\d{4}-\d{2}-\d{2}$/.test(row.birthday)) {
    const [y, m, d] = row.birthday.split('-').map(Number);
    const now = new Date();
    age = now.getUTCFullYear() - y;
    const md = (now.getUTCMonth() + 1) * 100 + now.getUTCDate();
    const bmd = m * 100 + d;
    if (md < bmd) age -= 1;
  } else if (Number.isInteger(row.age_at_registration)) {
    age = row.age_at_registration;
  }
  const ageKnown = age != null;
  // 没填生日 = 默认按成年处理（协议层禁未成年）
  const canNsfw = !ageKnown || age >= 16;
  const isMinor = ageKnown && age < 18;
  return { age, isMinor, canNsfw, ageKnown };
}

export function getUserAccountById(id) {
  const db = getDb();
  return publicAccount(db.prepare('SELECT * FROM user_accounts WHERE id = ?').get(id));
}

export function getUserAccountByUsername(username) {
  const db = getDb();
  return publicAccount(db.prepare('SELECT * FROM user_accounts WHERE username = ?').get(username));
}

export function getUserAccountByEmail(email) {
  const db = getDb();
  return publicAccount(db.prepare('SELECT * FROM user_accounts WHERE email = ?').get(email));
}

export function getUserAccountWithPassword(account) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM user_accounts
    WHERE username = ? OR email = ?
    LIMIT 1
  `).get(account, account);
}

export function updateUserPassword(accountId, passwordHash) {
  const db = getDb();
  const info = db.prepare(`
    UPDATE user_accounts
    SET password_hash = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(passwordHash, accountId);
  return info.changes > 0;
}

export function setAccountBanned(accountId, banned, reason = null) {
  const db = getDb();
  const info = db.prepare(`
    UPDATE user_accounts
    SET is_banned = ?, banned_reason = ?, banned_at = CASE WHEN ? = 1 THEN CURRENT_TIMESTAMP ELSE NULL END, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(banned ? 1 : 0, banned ? (reason || null) : null, banned ? 1 : 0, accountId);
  return info.changes > 0;
}

export function isAccountBanned(accountId) {
  const db = getDb();
  const row = db.prepare('SELECT is_banned FROM user_accounts WHERE id = ?').get(accountId);
  return !!(row && row.is_banned);
}

export function listAllAccounts({ limit = 200, offset = 0, search = null } = {}) {
  const db = getDb();
  const params = [];
  let where = '';
  if (search) {
    where = 'WHERE username LIKE ? OR email LIKE ?';
    params.push(`%${search}%`, `%${search}%`);
  }
  params.push(limit, offset);
  return db.prepare(`
    SELECT id, username, email, is_banned, banned_reason, banned_at,
           created_at, updated_at
    FROM user_accounts
    ${where}
    ORDER BY id DESC
    LIMIT ? OFFSET ?
  `).all(...params);
}

export function countAllAccounts(search = null) {
  const db = getDb();
  if (search) {
    return db.prepare('SELECT COUNT(*) AS n FROM user_accounts WHERE username LIKE ? OR email LIKE ?')
      .get(`%${search}%`, `%${search}%`).n;
  }
  return db.prepare('SELECT COUNT(*) AS n FROM user_accounts').get().n;
}

// ─── AI 用量统计（管理员页面用）────────────────────────────────────────────────
export function recordAiUsage({ accountId, promptTokens = 0, completionTokens = 0, messages = 1, day = null }) {
  if (!accountId) return;
  const db = getDb();
  const dayStr = day || new Date().toISOString().slice(0, 10);
  db.prepare(`
    INSERT INTO ai_usage_daily (account_id, day, prompt_tokens, completion_tokens, message_count)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(account_id, day) DO UPDATE SET
      prompt_tokens     = prompt_tokens + excluded.prompt_tokens,
      completion_tokens = completion_tokens + excluded.completion_tokens,
      message_count     = message_count + excluded.message_count,
      updated_at        = CURRENT_TIMESTAMP
  `).run(accountId, dayStr, promptTokens | 0, completionTokens | 0, messages | 0);
}

/**
 * P1-7：记录一条 AI 用量明细（含 provider/model/capability/延迟/状态 + 估算成本）。
 * best-effort：任何异常都吞掉，绝不影响主请求。accountId 可空（系统调用也记，成本才全）。
 */
export function recordAiUsageEvent({
  accountId = null, companionId = null, provider = '', model = '', capability = 'chat', purpose = 'reply',
  promptTokens = 0, completionTokens = 0, images = 0, audioSeconds = 0,
  latencyMs = null, status = 'ok',
} = {}) {
  try {
    const modelType = capability === 'image' ? 'image' : 'chat'; // pricing 表按 chat/image 计价
    const { estimated_cost, currency } = estimateProviderCost(
      { provider, model_type: modelType, prompt_tokens: promptTokens, completion_tokens: completionTokens, images },
      loadProviderPricing(),
    );
    getDb().prepare(`
      INSERT INTO ai_usage_events
        (account_id, companion_id, provider, model, capability, purpose, prompt_tokens, completion_tokens,
         images, audio_seconds, latency_ms, status, estimated_cost, currency, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      accountId, companionId, String(provider || ''), String(model || ''), String(capability || 'chat'),
      ['reply', 'internal', 'review'].includes(purpose) ? purpose : 'reply',
      promptTokens | 0, completionTokens | 0, images | 0, audioSeconds | 0,
      latencyMs == null ? null : (latencyMs | 0), String(status || 'ok'), estimated_cost, currency, Date.now(),
    );
  } catch { /* best-effort，绝不让计量打断主流程 */ }
}

export function cleanupAiUsageEvents(days = 60) {
  try {
    return getDb().prepare('DELETE FROM ai_usage_events WHERE created_at < ?')
      .run(Date.now() - days * 86_400_000).changes;
  } catch { return 0; }
}

export function getAccountUsageSummary(accountId) {
  const db = getDb();
  const today = new Date().toISOString().slice(0, 10);
  const todayRow = db.prepare(`
    SELECT prompt_tokens, completion_tokens, message_count
    FROM ai_usage_daily WHERE account_id = ? AND day = ?
  `).get(accountId, today) || { prompt_tokens: 0, completion_tokens: 0, message_count: 0 };

  const totalRow = db.prepare(`
    SELECT COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
           COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
           COALESCE(SUM(message_count), 0) AS message_count
    FROM ai_usage_daily WHERE account_id = ?
  `).get(accountId) || { prompt_tokens: 0, completion_tokens: 0, message_count: 0 };

  return {
    today: {
      prompt_tokens: todayRow.prompt_tokens || 0,
      completion_tokens: todayRow.completion_tokens || 0,
      total_tokens: (todayRow.prompt_tokens || 0) + (todayRow.completion_tokens || 0),
      message_count: todayRow.message_count || 0,
    },
    total: {
      prompt_tokens: totalRow.prompt_tokens || 0,
      completion_tokens: totalRow.completion_tokens || 0,
      total_tokens: (totalRow.prompt_tokens || 0) + (totalRow.completion_tokens || 0),
      message_count: totalRow.message_count || 0,
    },
  };
}

export function getAccountUsageHistory(accountId, days = 30) {
  const db = getDb();
  return db.prepare(`
    SELECT day, prompt_tokens, completion_tokens,
           (prompt_tokens + completion_tokens) AS total_tokens,
           message_count
    FROM ai_usage_daily
    WHERE account_id = ?
    ORDER BY day DESC
    LIMIT ?
  `).all(accountId, days);
}

// ─── 今日日程 ────────────────────────────────────────────────────────────────
export function getDailySchedule(companionId, dateKey) {
  const db = getDb();
  const row = db.prepare(`
    SELECT schedule_json, mood_arc, mood_segments, generated_at
    FROM companion_daily_schedule
    WHERE companion_id = ? AND date_key = ?
  `).get(companionId, dateKey);
  if (!row) return null;
  try {
    return {
      items: JSON.parse(row.schedule_json),
      mood_arc: row.mood_arc,
      mood_segments: row.mood_segments ? JSON.parse(row.mood_segments) : null,
      generated_at: row.generated_at,
    };
  } catch { return null; }
}

export function saveDailySchedule(companionId, dateKey, items, moodArc, moodSegments = null) {
  const db = getDb();
  db.prepare(`
    INSERT INTO companion_daily_schedule (companion_id, date_key, schedule_json, mood_arc, mood_segments)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(companion_id, date_key) DO UPDATE SET
      schedule_json = excluded.schedule_json,
      mood_arc = excluded.mood_arc,
      mood_segments = excluded.mood_segments,
      generated_at = CURRENT_TIMESTAMP
  `).run(companionId, dateKey, JSON.stringify(items || []), moodArc || null, moodSegments ? JSON.stringify(moodSegments) : null);
}

export function deleteDailySchedule(companionId, dateKey) {
  return getDb()
    .prepare('DELETE FROM companion_daily_schedule WHERE companion_id = ? AND date_key = ?')
    .run(companionId, dateKey).changes;
}

// 取最近 N 天的日程（不含今天），用于 prompt 注入"她的近期生活"
export function getRecentSchedules(companionId, todayKey, days = 3) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT date_key, schedule_json, mood_arc
    FROM companion_daily_schedule
    WHERE companion_id = ? AND date_key < ?
    ORDER BY date_key DESC
    LIMIT ?
  `).all(companionId, todayKey, days);
  return rows.map(r => {
    try {
      return {
        date_key: r.date_key,
        items: JSON.parse(r.schedule_json),
        mood_arc: r.mood_arc,
      };
    } catch { return null; }
  }).filter(Boolean);
}

// ─── 关系阶段里程碑 ────────────────────────────────────────────────────────
export function saveStageMilestone({ companionId, fromStage, toStage, affection, daysSinceMeet }) {
  const db = getDb();
  return db.prepare(`
    INSERT INTO companion_stage_milestones (companion_id, from_stage, to_stage, affection_at_upgrade, days_since_meet)
    VALUES (?, ?, ?, ?, ?)
  `).run(companionId, fromStage || null, toStage, affection || 0, daysSinceMeet || 0).lastInsertRowid;
}

export function getStageMilestones(companionId) {
  const db = getDb();
  return db.prepare(`
    SELECT id, from_stage, to_stage, affection_at_upgrade, days_since_meet, created_at
    FROM companion_stage_milestones
    WHERE companion_id = ?
    ORDER BY created_at ASC
  `).all(companionId);
}

// ─── 元认知 / 人生背景 ─────────────────────────────────────────────────────
export function savePersonaFacts(companionId, facts) {
  if (!Array.isArray(facts) || facts.length === 0) return 0;
  const db = getDb();
  // 先清掉旧的（避免重复）
  db.prepare('DELETE FROM companion_persona_facts WHERE companion_id = ?').run(companionId);
  const stmt = db.prepare(`
    INSERT INTO companion_persona_facts (companion_id, category, content, sort_order)
    VALUES (?, ?, ?, ?)
  `);
  const tx = db.transaction(list => {
    list.forEach((f, i) => stmt.run(companionId, String(f.category || 'misc'), String(f.content || '').slice(0, 200), i));
  });
  tx(facts);
  return facts.length;
}

export function getPersonaFacts(companionId) {
  const db = getDb();
  return db.prepare(`
    SELECT category, content
    FROM companion_persona_facts
    WHERE companion_id = ?
    ORDER BY sort_order ASC
  `).all(companionId);
}

export function hasPersonaFacts(companionId) {
  const db = getDb();
  return db.prepare('SELECT 1 FROM companion_persona_facts WHERE companion_id = ? LIMIT 1').get(companionId) != null;
}

// ─── 表白状态 ──────────────────────────────────────────────────────────────
export function markUserConfessed(companionId) {
  const db = getDb();
  db.prepare(`UPDATE companions SET user_confessed_at = CURRENT_TIMESTAMP WHERE id = ? AND user_confessed_at IS NULL`).run(companionId);
}

export function markCompanionConfessed(companionId) {
  const db = getDb();
  db.prepare(`UPDATE companions SET confessed_at = CURRENT_TIMESTAMP WHERE id = ? AND confessed_at IS NULL`).run(companionId);
}

// ─── 头像预设池 ─────────────────────────────────────────────────────────────
export function insertAvatarPreset({ fileName, prompt, age_range, hair_color, hair_style, vibe, style, clothing, embedding = null }) {
  const db = getDb();
  const emb = embedding ? packEmbedding(embedding) : null;
  const info = db.prepare(`
    INSERT INTO avatar_presets (file_name, prompt, age_range, hair_color, hair_style, vibe, style, clothing, embedding)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_name) DO UPDATE SET
      prompt = excluded.prompt, age_range = excluded.age_range, hair_color = excluded.hair_color,
      hair_style = excluded.hair_style, vibe = excluded.vibe, style = excluded.style,
      clothing = excluded.clothing, embedding = excluded.embedding
  `).run(fileName, prompt, age_range, hair_color, hair_style, vibe, style, clothing, emb);
  return info.lastInsertRowid;
}

export function updateAvatarPresetScore(fileName, score, notes = '') {
  const db = getDb();
  const enabled = score >= 7 ? 1 : 0;
  db.prepare(`UPDATE avatar_presets SET score = ?, score_notes = ?, enabled = ? WHERE file_name = ?`)
    .run(score, notes, enabled, fileName);
}

export function listAvatarPresets({ onlyEnabled = true } = {}) {
  const db = getDb();
  const where = onlyEnabled ? 'WHERE enabled = 1' : '';
  return db.prepare(`
    SELECT id, file_name, age_range, hair_color, hair_style, vibe, style, clothing, score, embedding
    FROM avatar_presets ${where}
    ORDER BY score DESC
  `).all();
}

export function countAvatarPresets() {
  const db = getDb();
  const all = db.prepare('SELECT COUNT(*) AS n FROM avatar_presets').get()?.n ?? 0;
  const enabled = db.prepare('SELECT COUNT(*) AS n FROM avatar_presets WHERE enabled = 1').get()?.n ?? 0;
  const scored = db.prepare('SELECT COUNT(*) AS n FROM avatar_presets WHERE score > 0').get()?.n ?? 0;
  return { all, enabled, scored };
}

/**
 * 按 companion 的人设匹配 top N 头像预设。
 * 算法：
 *  1. 关键词匹配：年龄段 / 发色 / vibe 大类
 *  2. 在匹配池中按 embedding 余弦相似度排序
 *  3. 池子不够大就放宽过滤
 */
export function matchAvatarPresets(companion, queryEmbedding, topN = 4) {
  const db = getDb();
  const allPresets = db.prepare(`
    SELECT id, file_name, age_range, hair_color, hair_style, vibe, style, clothing, score, embedding
    FROM avatar_presets WHERE enabled = 1
  `).all();
  if (allPresets.length === 0) return [];

  // 派生 companion 的年龄段
  const age = companion.age || 22;
  const targetAgeRange = age <= 18 ? 'teen' : age <= 23 ? 'college' : 'young_pro';

  // 计算每张图的综合分：embedding 相似度 + 维度匹配奖励 + 原始美感分
  const qf = queryEmbedding ? new Float32Array(queryEmbedding) : null;
  const scored = allPresets.map(p => {
    let sim = 0;
    if (qf && p.embedding) {
      const ef = unpackEmbedding(p.embedding);
      sim = cosineSimilarity(qf, ef);
    }
    // 维度匹配奖励
    let bonus = 0;
    if (p.age_range === targetAgeRange) bonus += 0.15;
    // 总分
    const score = sim * 0.6 + (p.score / 10) * 0.25 + bonus;
    return { ...p, similarity: sim, score };
  });
  scored.sort((a, b) => b.score - a.score);
  // 多样化：top N 时避免同 vibe 重复，尽量分布
  const picked = [];
  const seenVibes = new Set();
  for (const item of scored) {
    if (picked.length >= topN) break;
    if (picked.length >= 2 && seenVibes.has(item.vibe)) continue;  // 前 2 允许同 vibe，后续要多样
    picked.push(item);
    seenVibes.add(item.vibe);
  }
  // 如果不够 topN，从未选中的补
  if (picked.length < topN) {
    const remaining = scored.filter(s => !picked.find(p => p.id === s.id));
    for (const item of remaining) {
      if (picked.length >= topN) break;
      picked.push(item);
    }
  }
  return picked.map(p => ({
    file_name: p.file_name,
    url: `/avatars/preset/${p.file_name}`,
    vibe: p.vibe,
    similarity: p.similarity,
    score: p.score,
  }));
}

// ─── 场景照片状态 ────────────────────────────────────────────────────────
export function getLastPhotoAt(companionId) {
  const db = getDb();
  const row = db.prepare('SELECT last_photo_at FROM companions WHERE id = ?').get(companionId);
  return row?.last_photo_at || null;
}

export function markPhotoSent(companionId, caption = '') {
  const db = getDb();
  db.prepare(`UPDATE companions SET last_photo_at = CURRENT_TIMESTAMP, last_photo_caption = ? WHERE id = ?`)
    .run(caption.slice(0, 200), companionId);
}

export function getConfessionState(companionId) {
  const db = getDb();
  const row = db.prepare('SELECT confessed_at, user_confessed_at, affection_level, relationship_stage, created_at FROM companions WHERE id = ?').get(companionId);
  return row || null;
}

// ─── 共同回忆时间轴（聚合 创建/送礼/重要记忆/阶段升级）────────────────────
export function getCompanionTimeline(companionId, limit = 50) {
  const db = getDb();
  const companion = db.prepare('SELECT id, name, created_at, affection_level, relationship_stage FROM companions WHERE id = ?').get(companionId);
  if (!companion) return null;

  // 起点：相识
  const events = [{
    kind: 'meet',
    icon: '✨',
    title: '相识',
    detail: `你创建了${companion.name}，你们的故事开始了`,
    at: companion.created_at,
  }];

  // 阶段升级
  const milestones = db.prepare(`
    SELECT from_stage, to_stage, affection_at_upgrade, days_since_meet, created_at
    FROM companion_stage_milestones
    WHERE companion_id = ?
    ORDER BY created_at ASC
  `).all(companionId);
  for (const m of milestones) {
    const icon = { '朋友': '🤝', '暧昧': '💗', '恋人': '❤️', '深爱': '💞' }[m.to_stage] || '⭐';
    events.push({
      kind: 'stage',
      icon,
      title: `升级到「${m.to_stage}」`,
      detail: `相识第 ${m.days_since_meet} 天，好感度 ${m.affection_at_upgrade}/100`,
      at: m.created_at,
    });
  }

  // 送礼
  const gifts = db.prepare(`
    SELECT gift_id, message, created_at
    FROM companion_gifts
    WHERE companion_id = ?
    ORDER BY created_at DESC LIMIT 50
  `).all(companionId);
  for (const g of gifts) {
    events.push({
      kind: 'gift',
      icon: '🎁',
      title: `你送了 ${g.gift_id}`,
      detail: g.message ? `"${g.message.slice(0, 50)}"` : '一份小礼物',
      at: g.created_at,
    });
  }

  // 重要记忆（importance >= 7 的 event）
  const memories = db.prepare(`
    SELECT memory_type, content, importance, created_at
    FROM companion_memories
    WHERE companion_id = ?
      AND importance >= 7
      AND memory_type IN ('event', 'fact', 'preference')
    ORDER BY created_at DESC LIMIT 30
  `).all(companionId);
  for (const m of memories) {
    const icon = { event: '📖', fact: '📝', preference: '💡' }[m.memory_type] || '✏️';
    events.push({
      kind: 'memory',
      icon,
      title: m.memory_type === 'event' ? '一件值得记住的事' : (m.memory_type === 'preference' ? '她记下了你的喜好' : '她记住了'),
      detail: m.content,
      at: m.created_at,
      importance: m.importance,
    });
  }

  // 按时间倒序
  events.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return {
    companion: {
      id: companion.id,
      name: companion.name,
      created_at: companion.created_at,
      affection_level: companion.affection_level,
      relationship_stage: companion.relationship_stage,
      days_together: companion.created_at
        ? Math.floor((Date.now() - new Date(String(companion.created_at).replace(' ', 'T') + 'Z').getTime()) / 86400_000)
        : 0,
    },
    events: events.slice(0, limit),
    total: events.length,
  };
}

export function getGlobalUsageToday() {
  const db = getDb();
  const today = new Date().toISOString().slice(0, 10);
  const row = db.prepare(`
    SELECT COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
           COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
           COALESCE(SUM(message_count), 0) AS message_count,
           COUNT(DISTINCT account_id) AS active_accounts
    FROM ai_usage_daily
    WHERE day = ?
  `).get(today) || {};
  return {
    day: today,
    prompt_tokens: row.prompt_tokens || 0,
    completion_tokens: row.completion_tokens || 0,
    total_tokens: (row.prompt_tokens || 0) + (row.completion_tokens || 0),
    message_count: row.message_count || 0,
    active_accounts: row.active_accounts || 0,
  };
}

// ─── wechat account bindings ────────────────────────────────────────────────
function getActiveBindingByWechat(db, wechatUserId, botId) {
  return db.prepare(`
    SELECT * FROM wechat_accounts
    WHERE wechat_user_id = ?
      AND bot_id = ?
      AND is_active = 1
    LIMIT 1
  `).get(wechatUserId, botId);
}

// Never infer web access from a shared WeChat identity.
const ownershipSql = `
  FROM companions c
  LEFT JOIN wechat_accounts wa ON wa.companion_id = c.id
    AND wa.account_id = @accountId AND wa.is_active = 1
  WHERE COALESCE(c.ownership_status, 'verified') <> 'ambiguous'
    AND (c.owner_account_id = @accountId OR wa.id IS NOT NULL
      OR (c.owner_account_id IS NULL AND COALESCE(c.ownership_status, 'verified') = 'verified'
          AND c.user_id = @accountId))`;

export function findCurrentCompanionForAccount(db, accountId, botId = null) {
  return db.prepare(`SELECT c.* ${ownershipSql}
    ORDER BY wa.id IS NOT NULL DESC, c.owner_account_id IS @accountId DESC,
      c.bot_id = @botId DESC, c.updated_at DESC LIMIT 1`).get({ accountId, botId });
}

export function ensureCompanionOwnedByAccount(companionId, accountId, bindingId = null) {
  const db = getDb();
  db.transaction(() => {
    db.prepare("UPDATE companions SET owner_account_id = ?, ownership_status = 'verified' WHERE id = ?")
      .run(accountId, companionId);
    if (bindingId != null) {
      db.prepare('UPDATE wechat_accounts SET companion_id = ? WHERE id = ? AND companion_id IS NULL')
        .run(companionId, bindingId);
    }
  })();
}

export function ensureCompanionBot(db, companionId, botId) {
  if (!companionId || !botId) return;
  db.prepare(`
    UPDATE companions
    SET bot_id = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND bot_id <> ?
  `).run(botId, companionId, botId);
}

function createOrMoveWechatUser(db, { wechatUserId, displayName = null, avatarUrl = null, companion = null, targetBotId = null }) {
  let user = db.prepare('SELECT * FROM users WHERE wechat_user_id = ?').get(wechatUserId);
  if (companion) {
    if (user && Number(user.id) !== Number(companion.user_id)) {
      const targetCompanion = db.prepare(`
        SELECT id FROM companions
        WHERE user_id = ? AND bot_id IN (?, ?) AND id != ?
        LIMIT 1
      `).get(user.id, companion.bot_id, targetBotId || companion.bot_id, companion.id);
      if (targetCompanion) {
        const error = new Error('该微信已有历史人设，无法直接重新绑定');
        error.code = 'WECHAT_HAS_COMPANION';
        throw error;
      }
      db.prepare('UPDATE companion_memories SET user_id = ? WHERE companion_id = ? AND user_id = ?')
        .run(user.id, companion.id, companion.user_id);
      // Recall restrictions belong to the moved history, not its former numeric owner.
      // Merge counters conservatively; a new revision prevents coincidental counter
      // equality from approving conversation-derived memories in either old scope.
      const oldBarrier = getMemoryRecallBarrier(companion.id, companion.user_id);
      const targetBarrier = getMemoryRecallBarrier(companion.id, user.id);
      const targetHasPriorBarrier = Boolean(
        targetBarrier.revision || targetBarrier.summary_revision || targetBarrier.clear_revision
        || targetBarrier.turn_id_cutoff || targetBarrier.clear_turn_id_cutoff
        || db.prepare('SELECT 1 FROM memory_revoked_turns WHERE companion_id=? AND user_id=? LIMIT 1')
          .get(companion.id, String(user.id)),
      );
      if (oldBarrier.revision || targetHasPriorBarrier
        || oldBarrier.summary_revision || oldBarrier.clear_revision
        || oldBarrier.turn_id_cutoff || oldBarrier.clear_turn_id_cutoff) {
        db.prepare(`INSERT OR IGNORE INTO memory_revoked_turns SELECT companion_id,?,turn_id,revoked_at
          FROM memory_revoked_turns WHERE companion_id=? AND user_id=?`).run(String(user.id),companion.id,String(companion.user_id));
        recordMemoryRevocation(companion.id, user.id, {
          mode: 'transfer',
          mergeBarrier: oldBarrier,
          preserveSummaryRevision: !targetHasPriorBarrier,
        });
      }
      const mergedBarrier = getMemoryRecallBarrier(companion.id, user.id);
      db.prepare('DELETE FROM user_profiles WHERE user_id = ? AND companion_id = ?')
        .run(user.id, companion.id);
      db.prepare('UPDATE user_profiles SET user_id = ? WHERE companion_id = ? AND user_id = ?')
        .run(user.id, companion.id, companion.user_id);
      db.prepare('DELETE FROM user_profile_evidence WHERE companion_id=? AND user_id=?').run(companion.id,String(user.id));
      db.prepare(`UPDATE user_profile_evidence
        SET user_id = ?,
            manual_revision = CASE
              WHEN manual_revision IS NULL THEN NULL
              WHEN manual_revision = ? THEN ?
              ELSE -1
            END
        WHERE companion_id = ? AND user_id = ?`)
        .run(String(user.id), oldBarrier.clear_revision, mergedBarrier.clear_revision, companion.id, String(companion.user_id));
      db.prepare('UPDATE companions SET user_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(user.id, companion.id);
    } else if (!user) {
      db.prepare('UPDATE users SET wechat_user_id = ?, display_name = COALESCE(?, display_name), avatar_url = COALESCE(?, avatar_url), last_active = CURRENT_TIMESTAMP WHERE id = ?')
        .run(wechatUserId, displayName, avatarUrl, companion.user_id);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(companion.user_id);
    } else {
      db.prepare('UPDATE users SET display_name = COALESCE(?, display_name), avatar_url = COALESCE(?, avatar_url), last_active = CURRENT_TIMESTAMP WHERE id = ?')
        .run(displayName, avatarUrl, user.id);
    }
  } else if (!user) {
    db.prepare(`
      INSERT INTO users (wechat_user_id, display_name, avatar_url, last_active)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    `).run(wechatUserId, displayName, avatarUrl);
    user = db.prepare('SELECT * FROM users WHERE wechat_user_id = ?').get(wechatUserId);
  } else {
    db.prepare('UPDATE users SET display_name = COALESCE(?, display_name), avatar_url = COALESCE(?, avatar_url), last_active = CURRENT_TIMESTAMP WHERE id = ?')
      .run(displayName, avatarUrl, user.id);
  }
  return user || db.prepare('SELECT * FROM users WHERE wechat_user_id = ?').get(wechatUserId);
}

export function bindWechatAccount({
  accountId,
  wechatUserId,
  botId,
  botToken,
  displayName = null,
  avatarUrl = null,
  loginSessionId = null,
}) {
  return rebindWechatAccount({
    accountId,
    wechatUserId,
    botId,
    botToken,
    displayName,
    avatarUrl,
    loginSessionId,
  }).binding;
}

export function getWechatAccountByAccountId(accountId) {
  const db = getDb();
  return db.prepare('SELECT * FROM wechat_accounts WHERE account_id = ? AND is_active = 1 ORDER BY updated_at DESC LIMIT 1').get(accountId);
}

function _getWechatAccountByWechatUserId(wechatUserId) {
  const db = getDb();
  return db.prepare('SELECT * FROM wechat_accounts WHERE wechat_user_id = ? AND is_active = 1 ORDER BY updated_at DESC LIMIT 1').get(wechatUserId);
}

export function getActiveWechatBinding(wechatUserId, botId) {
  const db = getDb();
  const binding = db.prepare(`
    SELECT
      wa.*,
      COALESCE(
        wa.companion_id,
        active_user_companion.id,
        historical_user_companion.id,
        historical_bound_companion.id
      ) AS resolved_companion_id
    FROM wechat_accounts wa
    LEFT JOIN users u
      ON u.wechat_user_id = wa.wechat_user_id
    LEFT JOIN companions active_user_companion
      ON active_user_companion.user_id = u.id
    LEFT JOIN wechat_accounts historical_wa
      ON historical_wa.account_id = wa.account_id
     AND historical_wa.wechat_user_id IS NOT NULL
    LEFT JOIN users historical_u
      ON historical_u.wechat_user_id = historical_wa.wechat_user_id
    LEFT JOIN companions historical_user_companion
      ON historical_user_companion.user_id = historical_u.id
    LEFT JOIN companions historical_bound_companion
      ON historical_bound_companion.id = historical_wa.companion_id
    WHERE wa.wechat_user_id = ?
      AND wa.bot_id = ?
      AND wa.is_active = 1
    ORDER BY
      wa.updated_at DESC,
      CASE
        WHEN wa.companion_id IS NOT NULL THEN 0
        WHEN active_user_companion.id IS NOT NULL THEN 1
        WHEN historical_user_companion.id IS NOT NULL THEN 2
        WHEN historical_bound_companion.id IS NOT NULL THEN 3
        ELSE 4
      END,
      COALESCE(active_user_companion.updated_at, historical_user_companion.updated_at, historical_bound_companion.updated_at) DESC
    LIMIT 1
  `).get(wechatUserId, botId);
  if (!binding) return null;
  return {
    ...binding,
    user_id: binding.user_id || binding.account_id,
    companion_id: binding.companion_id || binding.resolved_companion_id || null,
  };
}

/**
 * 降噪：某 botId 的活跃绑定若**解析不出任何 companion**（删角色后没重建 / 半成品账号），
 * 把它 is_active=0 停掉，避免 pool 永远空轮询、每次重启刷 session-expired 错误。
 * 有角色的绑定（真实用户，只是会话过期需重绑）**不动**。返回是否停用了。
 */
export function deactivateBindingIfNoCompanion(botId) {
  if (!botId) return false;
  const db = getDb();
  const rows = db.prepare(`
    SELECT wa.id, wa.companion_id,
      (SELECT count(*) FROM companions c WHERE c.id = wa.companion_id) AS direct,
      (SELECT count(*) FROM users u JOIN companions c2 ON c2.user_id = u.id
         WHERE u.wechat_user_id = wa.wechat_user_id) AS viaUser
    FROM wechat_accounts wa
    WHERE wa.bot_id = ? AND wa.is_active = 1
  `).all(botId);
  if (!rows.length) return false;
  const hasCompanion = rows.some(r => (r.companion_id && r.direct > 0) || r.viaUser > 0);
  if (hasCompanion) return false;                 // 有角色 → 保留（需重绑）
  const r = db.prepare(
    `UPDATE wechat_accounts SET is_active = 0, updated_at = CURRENT_TIMESTAMP WHERE bot_id = ? AND is_active = 1`,
  ).run(botId);
  return r.changes > 0;
}

export function getCompanionByAccountId(accountId) {
  if (!accountId) return null;
  return parseCompanionRow(findCurrentCompanionForAccount(getDb(), accountId));
}

const COMPANION_ORPHAN_TABLES = Object.freeze([
  'companion_daily_schedule',
  'companion_persona_facts',
  'companion_stage_milestones',
  'companion_sleep_schedule',
  'companion_missed_messages',
  'companion_photo_log',
  'companion_proactive_material_log',
  'companion_achievements',
  'memory_entities',
  'memory_relations',
  'annotation_corpus',
]);

const COMPANION_CASCADE_EXTRA_TABLES = Object.freeze([
  'companion_memories',
  'companion_gifts',
  'companion_wardrobe',
  'companion_date_sessions',
  'companion_reminders',
  'companion_conversation_turns',
  'companion_image_reactions',
  'user_profiles',
  'user_profile_evidence',
  'memory_revoked_turns',
  'memory_recall_barriers',
]);

export function purgeCompanionOrphanTables(db, companionId, cleaned = {}) {
  const existing = new Set(
    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map(r => r.name),
  );
  for (const tbl of COMPANION_ORPHAN_TABLES) {
    if (!existing.has(tbl)) {
      cleaned[tbl] = 0;
      continue;
    }
    cleaned[tbl] = (cleaned[tbl] || 0) + db.prepare(`DELETE FROM ${tbl} WHERE companion_id = ?`).run(companionId).changes;
  }
  return cleaned;
}

export function purgeCompanionCascadeRows(db, companionId, cleaned = {}) {
  const albumAssets = deleteCompanionAlbum(companionId, cleaned);
  const existing = new Set(
    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map(r => r.name),
  );
  for (const tbl of COMPANION_CASCADE_EXTRA_TABLES) {
    if (!existing.has(tbl)) continue;
    cleaned[tbl] = (cleaned[tbl] || 0) + db.prepare(`DELETE FROM ${tbl} WHERE companion_id = ?`).run(companionId).changes;
  }
  purgeCompanionOrphanTables(db, companionId, cleaned);
  const hasBindingCompanionId = db.pragma('table_info(wechat_accounts)').some(col => col.name === 'companion_id');
  if (hasBindingCompanionId) {
    cleaned.wechat_accounts_companion_id = (cleaned.wechat_accounts_companion_id || 0)
      + db.prepare('UPDATE wechat_accounts SET companion_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE companion_id = ?').run(companionId).changes;
  }
  cleaned.companions = (cleaned.companions || 0)
    + db.prepare('DELETE FROM companions WHERE id = ?').run(companionId).changes;
  return albumAssets;
}

export function removeCompanionMemoryArchiveDir(companionId) {
  const numId = Math.floor(Number(companionId));
  if (!Number.isFinite(numId) || numId <= 0) return false;
  const root = path.resolve(
    process.env.USER_MEMORIES_DIR || path.resolve(process.cwd(), 'data', 'user_memories'),
  );
  const target = path.resolve(root, String(numId));
  if (target !== path.join(root, String(numId))) return false;
  try {
    fs.rmSync(target, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export function deleteCompanionForAccount(accountId, companionId) {
  const db = getDb();
  const tx = db.transaction(() => {
    const companion = db.prepare(`
      SELECT c.*, u.wechat_user_id
      FROM companions c
      JOIN users u ON u.id = c.user_id
      WHERE c.id = ?
    `).get(companionId);
    if (!companion) {
      const error = new Error('人设不存在');
      error.code = 'NOT_FOUND';
      throw error;
    }

    const owned = isCompanionOwnedByAccount(companionId, accountId);
    if (!owned) {
      const error = new Error('无权删除该人设');
      error.code = 'FORBIDDEN';
      throw error;
    }

    const cleaned = {};
    const albumAssets = purgeCompanionCascadeRows(db, companionId, cleaned);
    return { companion, cleaned, albumAssets };
  });
  return tx();
}

export function deleteAccountWithData(accountId) {
  const db = getDb();
  const numAccId = Number(accountId);
  return db.transaction(() => {
    const bindings = db.prepare('SELECT id, wechat_user_id, bot_id, companion_id FROM wechat_accounts WHERE account_id = ?').all(numAccId);
    const wechatUserIds = [...new Set(bindings.map(b => b.wechat_user_id).filter(Boolean))];
    const candidateBotIds = [...new Set(bindings.map(b => b.bot_id).filter(Boolean))];
    const webWechatId = `web_account_${numAccId}`;

    const cidSet = new Set();
    for (const row of db.prepare('SELECT id FROM companions WHERE owner_account_id = ?').all(numAccId)) {
      cidSet.add(row.id);
    }
    for (const row of db.prepare(`
      SELECT c.id FROM companions c
      JOIN users u ON u.id = c.user_id
      WHERE u.wechat_user_id = ?
    `).all(webWechatId)) {
      cidSet.add(row.id);
    }
    for (const b of bindings) {
      if (b.companion_id) cidSet.add(b.companion_id);
    }
    if (wechatUserIds.length) {
      const ph = wechatUserIds.map(() => '?').join(',');
      for (const row of db.prepare(`
        SELECT c.id FROM companions c
        JOIN users u ON u.id = c.user_id
        WHERE u.wechat_user_id IN (${ph})
      `).all(...wechatUserIds)) {
        cidSet.add(row.id);
      }
    }

    const deletedCompanionIds = [...cidSet];
    const cleaned = {};
    const albumAssets = [];
    for (const cid of deletedCompanionIds) {
      albumAssets.push(...purgeCompanionCascadeRows(db, cid, cleaned));
    }

    if (wechatUserIds.length) {
      const ph = wechatUserIds.map(() => '?').join(',');
      db.prepare(`DELETE FROM wechat_messages WHERE from_user IN (${ph}) OR to_user IN (${ph})`).run(...wechatUserIds, ...wechatUserIds);
    }
    const allUserWechatKeys = [...new Set([...wechatUserIds, webWechatId])];
    if (allUserWechatKeys.length) {
      const uph = allUserWechatKeys.map(() => '?').join(',');
      db.prepare(`DELETE FROM users WHERE wechat_user_id IN (${uph})`).run(...allUserWechatKeys);
    }

    db.prepare('DELETE FROM wechat_accounts WHERE account_id = ?').run(numAccId);
    db.prepare('DELETE FROM pending_bind_sessions WHERE user_id = ?').run(numAccId);
    db.prepare('DELETE FROM user_accounts WHERE id = ?').run(numAccId);

    const botIdsToUnregister = candidateBotIds.filter((botId) => {
      const activeElsewhere = db.prepare('SELECT 1 FROM wechat_accounts WHERE bot_id = ? AND is_active = 1 LIMIT 1').get(botId);
      return !activeElsewhere;
    });

    return { deletedCompanionIds, wechatUserIds, botIdsToUnregister, albumAssets, cleaned };
  })();
}

export function rebindWechatAccount(options) {
  const db = getDb();
  return db.transaction(() => {
    const { binding, companionId, staleBotIds, previousBotId } = rebindWechatAccountCore(db, options);
    return { binding, companionId, staleBotIds, previousBotId };
  })();
}

function rebindWechatAccountCore(db, {
  accountId,
  wechatUserId,
  botId,
  botToken,
  displayName = null,
  avatarUrl = null,
  loginSessionId = null,
}) {
  const boundToOther = getActiveBindingByWechat(db, wechatUserId, botId);
  if (boundToOther?.account_id && Number(boundToOther.account_id) !== Number(accountId)) {
    const error = new Error('该微信已绑定其他账号');
    error.code = 'WECHAT_BOUND';
    throw error;
  }

  const prevBotIds = db.prepare(`SELECT DISTINCT bot_id FROM wechat_accounts
    WHERE (account_id = ? OR user_id = ?) AND is_active = 1`).all(accountId, accountId).map(row => row.bot_id);
  const currentCompanion = findCurrentCompanionForAccount(db, accountId, botId);
  const companionId = currentCompanion?.id ?? null;
  createOrMoveWechatUser(db, { wechatUserId, displayName, avatarUrl, companion: currentCompanion || null, targetBotId: botId });
  if (currentCompanion) {
    ensureCompanionBot(db, companionId, botId);
    db.prepare(`UPDATE companions SET owner_account_id = ?, ownership_status = 'verified',
      updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(accountId, companionId);
  }

  // 防御性兜底：把这个 wechat 用户名下所有 companion 的 bot_id 同步到新 bot
  // 否则旧 companion 会孤儿化（user 重新绑了新 bot 但人设还挂旧 bot 上，proactive SQL 永远 join 不上）
  db.prepare(`
    UPDATE companions
    SET bot_id = ?, updated_at = CURRENT_TIMESTAMP
    WHERE user_id IN (SELECT id FROM users WHERE wechat_user_id = ?)
      AND bot_id <> ? AND (owner_account_id IS NULL OR owner_account_id = ?)
      AND COALESCE(ownership_status, 'verified') <> 'ambiguous'
  `).run(botId, wechatUserId, botId, accountId);

  const now = new Date().toISOString();
  db.prepare(`
    UPDATE wechat_accounts
    SET is_active = 0, updated_at = ?
    WHERE (account_id = ? OR user_id = ?) AND is_active = 1
  `).run(now, accountId, accountId);

  db.prepare(`
    INSERT INTO wechat_accounts
      (account_id, user_id, wechat_user_id, bot_id, bot_token, companion_id, display_name, avatar_url, login_session_id, is_active, bound_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).run(accountId, accountId, wechatUserId, botId, botToken, companionId, displayName, avatarUrl, loginSessionId, now, now);

  const active = db.prepare('SELECT 1 FROM wechat_accounts WHERE bot_id = ? AND is_active = 1 LIMIT 1');
  const staleBotIds = prevBotIds.filter(id => id !== botId && !active.get(id));
  return {
    binding: getWechatAccountByAccountId(accountId),
    companionId,
    wasRebind: prevBotIds.length > 0,
    staleBotIds,
    previousBotId: staleBotIds[0] || null,
  };
}

function generatePendingBindCode() {
  const n = crypto.randomInt(0, 1000000);
  return `XYU-${String(n).padStart(6, '0')}`;
}

export function createPendingBindSession({ accountId, ttlMs = 30 * 60 * 1000 }) {
  const db = getDb();
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  db.prepare(`
    UPDATE pending_bind_sessions
    SET status = 'expired'
    WHERE user_id = ? AND status = 'pending' AND datetime(expires_at) <= datetime('now')
  `).run(accountId);
  for (let i = 0; i < 5; i += 1) {
    const bindCode = generatePendingBindCode();
    try {
      db.prepare(`
        INSERT INTO pending_bind_sessions (id, user_id, bind_code, status, expires_at)
        VALUES (?, ?, ?, 'pending', ?)
      `).run(id, accountId, bindCode, expiresAt);
      return db.prepare('SELECT * FROM pending_bind_sessions WHERE id = ?').get(id);
    } catch (e) {
      if (!String(e.message || '').includes('UNIQUE')) throw e;
    }
  }
  throw new Error('绑定码生成失败');
}

export function getPendingBindSession(sessionId) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM pending_bind_sessions WHERE id = ?').get(sessionId);
  if (row?.status === 'pending' && new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare("UPDATE pending_bind_sessions SET status = 'expired' WHERE id = ? AND status = 'pending'").run(sessionId);
    return db.prepare('SELECT * FROM pending_bind_sessions WHERE id = ?').get(sessionId);
  }
  return row;
}

export function consumePendingBindSessionForWechat({ bindCode = null, ...options }) {
  return consumeBindSession(options, db => {
    db.prepare(`
      UPDATE pending_bind_sessions
      SET status = 'expired'
      WHERE status = 'pending' AND datetime(expires_at) <= datetime('now')
    `).run();

    const normalizedBindCode = typeof bindCode === 'string' ? bindCode.trim().toUpperCase() : '';
    let session;
    if (normalizedBindCode) {
      if (!/^XYU-\d{6}$/.test(normalizedBindCode)) return null;
      session = db.prepare(`
        SELECT * FROM pending_bind_sessions
        WHERE UPPER(bind_code) = ?
          AND status = 'pending'
          AND consumed_at IS NULL
          AND datetime(expires_at) > datetime('now')
        ORDER BY created_at DESC
        LIMIT 1
      `).get(normalizedBindCode);
    } else {
      const sessions = db.prepare(`
        SELECT * FROM pending_bind_sessions
        WHERE status = 'pending'
          AND consumed_at IS NULL
          AND datetime(expires_at) > datetime('now')
        ORDER BY created_at DESC
        LIMIT 2
      `).all();
      if (sessions.length !== 1) return null;
      session = sessions[0];
    }
    return session;
  });
}

export function consumeQrcodeBindSession({ sessionId, accountId, ...options }) {
  const { binding, companionId, staleBotIds, previousBotId } = consumeBindSession(options, db => {
    const session = db.prepare(`SELECT * FROM pending_bind_sessions
      WHERE id = ? AND user_id = ? AND status = 'pending' AND consumed_at IS NULL
        AND datetime(expires_at) > datetime('now')`).get(sessionId, accountId);
    if (!session) throw new Error('pending bind session not found');
    return session;
  });
  return { binding, companionId, staleBotIds, previousBotId };
}

function consumeBindSession(options, selectSession) {
  const db = getDb();
  const result = db.transaction(() => {
    const session = selectSession(db);
    if (!session) return null;
    let bound;
    try {
      bound = rebindWechatAccountCore(db, {
        ...options, accountId: session.user_id, loginSessionId: session.id,
      });
    } catch (error) {
      if (error.code !== 'WECHAT_BOUND') throw error;
      db.prepare(`UPDATE pending_bind_sessions SET status = 'failed', error_message = ?,
        consumed_at = CURRENT_TIMESTAMP WHERE id = ?`).run(error.message, session.id);
      return { error };
    }
    db.prepare(`UPDATE pending_bind_sessions SET status = 'success', wechat_user_id = ?,
      companion_id = ?, consumed_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(options.wechatUserId, bound.companionId, session.id);
    return { ...bound, session: getPendingBindSession(session.id) };
  })();
  // Commit the terminal session state before reporting a binding conflict.
  if (result?.error) throw result.error;
  return result;
}

// ─── users ────────────────────────────────────────────────────────────────────
export function upsertUser(wechatUserId, displayName) {
  const db = getDb();
  db.prepare(`
    INSERT INTO users (wechat_user_id, display_name, last_active)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(wechat_user_id) DO UPDATE SET
      display_name = COALESCE(excluded.display_name, display_name),
      last_active  = CURRENT_TIMESTAMP
  `).run(wechatUserId, displayName || null);
  return db.prepare('SELECT * FROM users WHERE wechat_user_id = ?').get(wechatUserId);
}

// ─── companions ───────────────────────────────────────────────────────────────
function getRawByWechatUser(wechatUserId, botId) {
  const db = getDb();
  return db.prepare(`
    SELECT c.* FROM companions c
    JOIN users u ON c.user_id = u.id
    WHERE u.wechat_user_id = ? AND c.bot_id = ?
  `).get(wechatUserId, botId);
}

export function getCompanion(wechatUserId, botId) {
  return parseCompanionRow(getRawByWechatUser(wechatUserId, botId));
}

export function getCompanionById(id) {
  const db = getDb();
  return parseCompanionRow(db.prepare('SELECT * FROM companions WHERE id = ?').get(id));
}

export function getProCompanions() {
  const db = getDb();
  return db.prepare(`
    SELECT c.*, u.wechat_user_id
    FROM companions c
    JOIN users u ON u.id = c.user_id
    LEFT JOIN user_accounts ua ON ua.id = c.owner_account_id
    WHERE COALESCE(ua.plan, u.plan) = 'pro'
      AND CASE WHEN ua.id IS NOT NULL
        THEN ua.plan_expires_at IS NULL OR datetime(ua.plan_expires_at) > datetime('now')
        ELSE u.plan_expires_at IS NULL OR datetime(u.plan_expires_at) > datetime('now') END
    ORDER BY c.id ASC
  `).all().map(parseCompanionRow);
}

export function getProactiveCompanions(botId) {
  const db = getDb();
  return db.prepare(`
    SELECT
      c.*,
      u.wechat_user_id,
      wa.display_name AS wechat_display_name
    FROM companions c
    JOIN users u
      ON u.id = c.user_id
    JOIN wechat_accounts wa
      ON wa.wechat_user_id = u.wechat_user_id
     AND wa.bot_id = c.bot_id
    WHERE c.bot_id = ?
      AND c.proactive_enabled = 1
      AND wa.is_active = 1
      AND wa.wechat_user_id IS NOT NULL
    ORDER BY c.id ASC
  `).all(botId).map(parseCompanionRow);
}

export function ensureCompanion(wechatUserId, botId) {
  const user = upsertUser(wechatUserId, null);
  let c = getCompanion(wechatUserId, botId);
  if (!c) {
    const db = getDb();
    db.prepare(`INSERT INTO companions (user_id, bot_id, name, persona_prompt) VALUES (?, ?, '溪语', '')`).run(user.id, botId);
    c = getCompanion(wechatUserId, botId);
  }
  return c;
}

// BILLING_DISABLED 2026-05-26：内测期所有用户视为 Pro
// 18 岁后恢复时：把 BETA_ALL_PRO 改为 false 即可还原原逻辑
const BETA_ALL_PRO = true;

export function getAccountPlan(accountId, { ignoreBeta = false } = {}) {
  if (BETA_ALL_PRO && !ignoreBeta) return { plan: 'pro', plan_expires_at: null, isPro: true, beta: true };
  const row = getDb().prepare('SELECT plan, plan_expires_at FROM user_accounts WHERE id = ?').get(accountId);
  const expiry = row?.plan_expires_at ?? null;
  const isPro = row?.plan === 'pro' && (expiry === null || parseDbTimestampMs(expiry) > Date.now());
  return { plan: isPro ? 'pro' : 'free', plan_expires_at: expiry, isPro };
}

export function getUserPlan(userId) {
  if (BETA_ALL_PRO) {
    return { plan: 'pro', plan_expires_at: null, isPro: true, beta: true };
  }
  const db = getDb();
  const row = db.prepare('SELECT id, plan, plan_expires_at FROM users WHERE id = ?').get(userId);
  if (!row) return { plan: 'free', plan_expires_at: null, isPro: false };
  const expiresAt = row.plan_expires_at ? new Date(row.plan_expires_at) : null;
  const isExpired = expiresAt && !Number.isNaN(expiresAt.getTime()) && expiresAt <= new Date();
  const isPro = row.plan === 'pro' && !isExpired;
  return {
    plan: isPro ? 'pro' : 'free',
    plan_expires_at: row.plan_expires_at || null,
    isPro,
  };
}

export function createCompanion(wechatUserId, botId, data) {
  const user = upsertUser(wechatUserId, null);
  const db   = getDb();
  const existing = getRawByWechatUser(wechatUserId, botId);
  if (existing) {
    const err = new Error('该用户已存在 companion，请用 PUT 更新');
    err.code = 'EXISTS'; err.id = existing.id; throw err;
  }
  // v1.9.9 Bug 4：表情包默认开启（新建 companion 时如果没显式设，给 1）。
  // 之前 schema DEFAULT 0 让新用户聊很多回合都没收到过表情包，体感"功能没生效"。
  // v1.13.x：主动消息每天目标默认 4（原 10 偏高，线上数据显示多数用户会一刀关掉整个
  //   功能而非调低）。列默认值在已存在的库里改不动，这里显式给 4 才对老库的新用户生效。
  const dataWithDefaults = {
    sticker_reply_enabled: 1,
    proactive_daily_target: 4,
    ...data,
  };
  const fields = buildUpsertFields(dataWithDefaults);
  const info = db.prepare(`
    INSERT INTO companions (user_id, bot_id${fields.cols.length ? ', ' + fields.cols.join(', ') : ''})
    VALUES (?, ?${fields.cols.length ? ', ' + fields.placeholders.join(', ') : ''})
  `).run(user.id, botId, ...fields.values);
  const newId = info.lastInsertRowid;
  // v1.8.0 #3: 新建时同步 hobbies/dislikes 到 preferences
  if ('hobbies' in data || 'dislikes' in data) {
    try {
      syncLegacyPreferences(newId, {
        hobbies: 'hobbies' in data ? (Array.isArray(data.hobbies) ? JSON.stringify(data.hobbies) : data.hobbies) : null,
        dislikes: 'dislikes' in data ? (Array.isArray(data.dislikes) ? JSON.stringify(data.dislikes) : data.dislikes) : null,
      });
    } catch (e) {
      console.error(`[createCompanion] preferences sync skipped: ${e.message}`);
    }
  }
  return getCompanionById(newId);
}

/**
 * 为 Web 账号直接创建 companion（无需先绑定微信；后续绑定微信时
 * findCurrentCompanionForAccount + ensureCompanionBot 会自动接管该 companion）。
 */
export function createCompanionForAccount(accountId, data = {}, { botId = null } = {}) {
  const accId = Number(accountId);
  if (!Number.isInteger(accId) || accId <= 0) {
    throw new Error('accountId 无效');
  }
  const db = getDb();
  const tx = db.transaction(() => {
    const existing = getCompanionByAccountId(accId);
    if (existing) {
      const err = new Error('该账号已存在 companion，请用 PUT 更新');
      err.code = 'EXISTS';
      err.id = existing.id;
      throw err;
    }

    const wa = db.prepare(`SELECT * FROM wechat_accounts WHERE account_id = ? AND is_active = 1
      ORDER BY updated_at DESC LIMIT 1`).get(accId);
    const identity = wa?.wechat_user_id || `web_account_${accId}`;
    let host = db.prepare('SELECT id FROM users WHERE wechat_user_id = ?').get(identity);
    if (!host) {
      const reuseId = !wa?.wechat_user_id && !db.prepare('SELECT id FROM users WHERE id = ?').get(accId);
      const name = wa?.display_name || getUserAccountById(accId)?.username || null;
      const info = db.prepare('INSERT INTO users (id, wechat_user_id, display_name) VALUES (?, ?, ?)')
        .run(reuseId ? accId : null, identity, name);
      host = { id: info.lastInsertRowid };
    }
    const effectiveBotId = String(botId || (wa?.wechat_user_id && wa.bot_id) || `web_${accId}`);
    const dataWithDefaults = {
      sticker_reply_enabled: 1,
      proactive_daily_target: 4,
      ...data,
    };
    const fields = buildUpsertFields(dataWithDefaults);
    const info = db.prepare(`
      INSERT INTO companions (user_id, bot_id, owner_account_id, ownership_status, ${fields.cols.join(', ')})
      VALUES (?, ?, ?, 'verified', ${fields.placeholders.join(', ')})
    `).run(host.id, effectiveBotId, accId, ...fields.values);
    if (wa?.wechat_user_id && !wa.companion_id) {
      db.prepare('UPDATE wechat_accounts SET companion_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(info.lastInsertRowid, wa.id);
    }
    return info.lastInsertRowid;
  });

  const newId = tx();
  if ('hobbies' in data || 'dislikes' in data) {
    try {
      syncLegacyPreferences(newId, {
        hobbies: 'hobbies' in data ? (Array.isArray(data.hobbies) ? JSON.stringify(data.hobbies) : data.hobbies) : null,
        dislikes: 'dislikes' in data ? (Array.isArray(data.dislikes) ? JSON.stringify(data.dislikes) : data.dislikes) : null,
      });
    } catch (e) {
      console.error(`[createCompanionForAccount] preferences sync skipped: ${e.message}`);
    }
  }
  return getCompanionById(newId);
}

export function updateCompanion(id, data) {
  const db = getDb();
  const existing = getCompanionById(id);
  if (!existing) { const err = new Error('companion 不存在'); err.code = 'NOT_FOUND'; throw err; }
  // Saving an unchanged profile must not renew an old scene.
  const changed = { ...data };
  if (changed.current_scene === existing.current_scene) delete changed.current_scene;
  const fields = buildUpsertFields(changed);
  if (fields.cols.length === 0) return existing;
  const sets = fields.cols.map(c => `${c} = ?`).join(', ');
  db.prepare(`UPDATE companions SET ${sets}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(...fields.values, id);
  // v1.8.0 #3: 同步 hobbies/dislikes 到 preferences 表（如果本次更新涉及）
  if ('hobbies' in data || 'dislikes' in data) {
    try {
      syncLegacyPreferences(id, {
        hobbies: 'hobbies' in data ? (Array.isArray(data.hobbies) ? JSON.stringify(data.hobbies) : data.hobbies) : null,
        dislikes: 'dislikes' in data ? (Array.isArray(data.dislikes) ? JSON.stringify(data.dislikes) : data.dislikes) : null,
      });
    } catch (e) {
      console.error(`[updateCompanion] preferences sync skipped: ${e.message}`);
    }
  }
  return getCompanionById(id);
}

/** 直接更新 companion 的特定字段（供内部使用，跳过字段白名单但强校验列名） */
export function patchCompanion(id, fields) {
  const db = getDb();
  if (fields && Object.hasOwn(fields, 'current_scene') && !Object.hasOwn(fields, 'scene_recorded_at')) {
    fields = { ...fields, scene_recorded_at: new Date().toISOString() };
  }
  const keys = Object.keys(fields || {});
  // v1.11.0 安全(M2)：列名必须是合法 SQL 标识符，杜绝列名注入。现有调用方都是
  // 硬编码 key；此校验是防御未来有人误把 req.body 直接传进来。fail-closed。
  for (const k of keys) {
    if (!/^[a-z_][a-z0-9_]*$/i.test(k)) throw new Error(`patchCompanion: 非法列名 ${k}`);
  }
  if (keys.length === 0) return;
  const sets = keys.map(k => `${k} = ?`).join(', ');
  const vals = keys.map(k => fields[k]);
  db.prepare(`UPDATE companions SET ${sets}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(...vals, id);

  // v1.8.0 #3: hobbies/dislikes 更新时同步到 preferences 表
  // 让 chip UI 编辑能立刻反映到结构化偏好账本
  if ('hobbies' in fields || 'dislikes' in fields) {
    try {
      syncLegacyPreferences(id, {
        hobbies: 'hobbies' in fields ? fields.hobbies : null,
        dislikes: 'dislikes' in fields ? fields.dislikes : null,
      });
    } catch (e) {
      console.error(`[patchCompanion] preferences sync skipped: ${e.message}`);
    }
  }
}

// 把 companions.hobbies/dislikes JSON 数组同步到 preferences 表 (source='legacy')
// 删掉旧 legacy 项 + 重新 insert，保证一致性
function syncLegacyPreferences(companionId, { hobbies, dislikes }) {
  const db = getDb();
  if (hobbies !== null) {
    const list = parseJsonSafe(hobbies);
    db.prepare(`DELETE FROM companion_preferences WHERE companion_id = ? AND type = 'like' AND source = 'legacy'`).run(companionId);
    for (const t of list) if (t) upsertPreference({ companionId, type: 'like', target: String(t), source: 'legacy' });
  }
  if (dislikes !== null) {
    const list = parseJsonSafe(dislikes);
    db.prepare(`DELETE FROM companion_preferences WHERE companion_id = ? AND type = 'dislike' AND source = 'legacy'`).run(companionId);
    for (const t of list) if (t) upsertPreference({ companionId, type: 'dislike', target: String(t), source: 'legacy' });
  }
}

// ─── v1.8.0 #3: companion_preferences CRUD ─────────────────────────────────
export function listPreferences(companionId, { type = null } = {}) {
  const db = getDb();
  const sql = type
    ? `SELECT * FROM companion_preferences WHERE companion_id = ? AND type = ? ORDER BY intensity DESC, id`
    : `SELECT * FROM companion_preferences WHERE companion_id = ? ORDER BY type, intensity DESC, id`;
  return type
    ? db.prepare(sql).all(companionId, type)
    : db.prepare(sql).all(companionId);
}

export function upsertPreference({ companionId, type, target, intensity = 3, reason = null, source = 'system' }) {
  if (!companionId || !type || !target) throw new Error('upsertPreference: missing required fields');
  if (!['like','dislike','neutral','taboo'].includes(type)) throw new Error('upsertPreference: invalid type');
  // v1.20 隐私过滤
  const pfT = filterForStorage(target);
  if (!pfT.store) { console.warn(`[PrivacyFilter] upsertPreference 拦截 companion=${companionId}`); return; }
  const _alias = companionUserAlias(companionId);   // v1.21.3 称呼泄漏护栏
  target = replaceUserWording(pfT.text, _alias);
  if (reason) reason = replaceUserWording(redactSensitiveInfo(reason), _alias);
  const db = getDb();
  db.prepare(`
    INSERT INTO companion_preferences (companion_id, type, target, intensity, reason, source)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(companion_id, type, target) DO UPDATE SET
      intensity = excluded.intensity,
      reason = COALESCE(excluded.reason, companion_preferences.reason),
      source = excluded.source,
      created_at = companion_preferences.created_at
  `).run(companionId, type, String(target).slice(0, 80), Math.max(1, Math.min(5, intensity)), reason, source);
}

export function deletePreference(companionId, type, target) {
  const db = getDb();
  return db.prepare(`DELETE FROM companion_preferences WHERE companion_id = ? AND type = ? AND target = ?`)
    .run(companionId, type, target).changes;
}

// ─── M0: companion_shaping —— 用户共建/塑造留痕（教她说话/称呼/雷区/约定/专属梗）─────
function migrateCompanionShaping() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_shaping (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      kind         TEXT    NOT NULL CHECK(kind IN ('nickname','style','taboo','pact','fact','lexicon')),
      content      TEXT    NOT NULL,
      raw_msg      TEXT,
      created_at   TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(companion_id, kind, content)
    );
    CREATE INDEX IF NOT EXISTS idx_shaping_companion ON companion_shaping(companion_id, kind);
  `);
}

const SHAPING_KINDS = ['nickname','style','taboo','pact','fact','lexicon'];
const SHAPING_SINGLETON = ['nickname', 'style'];   // 单例 kind：只保留最新一条
export function upsertShaping({ companionId, kind, content, rawMsg = null }) {
  if (!companionId || !kind || !content) throw new Error('upsertShaping: missing fields');
  if (!SHAPING_KINDS.includes(kind)) throw new Error('upsertShaping: invalid kind');
  // v1.20 隐私过滤（教她/专属梗也是长期存储）
  const pf = filterForStorage(content);
  if (!pf.store) { console.warn(`[PrivacyFilter] upsertShaping 拦截 companion=${companionId}`); return; }
  content = replaceUserWording(pf.text, companionUserAlias(companionId));   // v1.21.3 称呼泄漏护栏
  if (rawMsg) rawMsg = redactSensitiveInfo(String(rawMsg));
  const db = getDb();
  const c = String(content).slice(0, 120);
  if (SHAPING_SINGLETON.includes(kind)) {
    db.prepare(`DELETE FROM companion_shaping WHERE companion_id = ? AND kind = ?`).run(companionId, kind);
  }
  db.prepare(`INSERT OR IGNORE INTO companion_shaping (companion_id, kind, content, raw_msg) VALUES (?, ?, ?, ?)`)
    .run(companionId, kind, c, rawMsg ? String(rawMsg).slice(0, 200) : null);
}

export function listShaping(companionId, { kind = null } = {}) {
  const db = getDb();
  const sql = kind
    ? `SELECT * FROM companion_shaping WHERE companion_id = ? AND kind = ? ORDER BY created_at DESC, id DESC`
    : `SELECT * FROM companion_shaping WHERE companion_id = ? ORDER BY kind, created_at DESC, id DESC`;
  return kind ? db.prepare(sql).all(companionId, kind) : db.prepare(sql).all(companionId);
}

export function deleteShaping(companionId, id) {
  const db = getDb();
  return db.prepare(`DELETE FROM companion_shaping WHERE companion_id = ? AND id = ?`).run(companionId, Number(id)).changes;
}

// ─── v1.8.0 #4: companion_open_loops CRUD ──────────────────────────────────
export function saveOpenLoop({ companionId, title, dueAt = null, emotionalWeight = 5, expectedFollowup = null, sourceMessageId = null, loopKind = 'user_said', promisePayload = null }) {
  if (!companionId || !title) throw new Error('saveOpenLoop: missing required fields');
  // v1.20 隐私过滤（她记得的"未完成事"同属长期存储）
  const pf = filterForStorage(title);
  if (!pf.store) { console.warn(`[PrivacyFilter] saveOpenLoop 拦截 companion=${companionId}`); return null; }
  const _alias = companionUserAlias(companionId);   // v1.21.3 称呼泄漏护栏
  title = replaceUserWording(pf.text, _alias);
  if (expectedFollowup) expectedFollowup = replaceUserWording(redactSensitiveInfo(String(expectedFollowup)), _alias);
  const db = getDb();
  // 同一时段可能答应过多张照片，拍摄请求之间不能共用一笔承诺。
  const existing = db.prepare(`
    SELECT id FROM companion_open_loops
    WHERE companion_id = ? AND title = ? AND status = 'open' AND due_at IS ? AND loop_kind = ?
      AND (loop_kind <> 'her_promise' OR source_message_id IS ?)
      AND datetime(created_at) > datetime('now', '-7 days')
    LIMIT 1
  `).get(companionId, title, dueAt, loopKind, sourceMessageId);
  if (existing) return existing.id;
  const info = db.prepare(`
    INSERT INTO companion_open_loops (companion_id, title, due_at, emotional_weight, expected_followup, source_message_id, loop_kind, promise_payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(companionId, String(title).slice(0, 200), dueAt, Math.max(0, Math.min(100, emotionalWeight)),
         expectedFollowup ? String(expectedFollowup).slice(0, 200) : null, sourceMessageId,
         loopKind || 'user_said', promisePayload ? String(promisePayload).slice(0, 2000) : null);
  return info.lastInsertRowid;
}

function buildOpenLoopBarrierClause(companionId) {
  const owner = getDb().prepare('SELECT user_id FROM companions WHERE id = ?').get(companionId);
  // 撤回表按文本保存用户 ID，与 recordMemoryRevocation 使用相同的转换。
  const ownerUserId = owner?.user_id == null ? null : String(owner.user_id);
  const barrier = getMemoryRecallBarrier(companionId, ownerUserId);
  const args = [ownerUserId, ownerUserId];
  let sql = `AND NOT EXISTS (
    SELECT 1 FROM memory_revoked_turns r
    WHERE r.companion_id = companion_open_loops.companion_id AND (? IS NULL OR r.user_id = ?)
      AND source_message_id GLOB '[0-9]*' AND source_message_id != ''
      AND r.turn_id = CAST(source_message_id AS INTEGER))`;
  // 单条撤回也会更新 revoked_at，只有清空历史才按创建时间隔离无来源约定。
  const afterClear = '? IS NOT NULL AND julianday(created_at) > julianday(?)';
  if (barrier.clear_turn_id_cutoff > 0) {
    sql += ` AND ((source_message_id IS NOT NULL AND source_message_id GLOB '[0-9]*'
      AND source_message_id != '' AND CAST(source_message_id AS INTEGER) > ?)
      OR ((source_message_id IS NULL OR source_message_id = '' OR source_message_id NOT GLOB '[0-9]*')
        AND ${afterClear}))`;
    args.push(barrier.clear_turn_id_cutoff, barrier.revoked_at, barrier.revoked_at);
  } else if (barrier.clear_revision > 0) {
    sql += ` AND (${afterClear})`;
    args.push(barrier.revoked_at, barrier.revoked_at);
  }
  return { sql, args };
}

export function listOpenLoops(companionId, { status = 'open', limit = 50, loopKinds = null, respectBarrier = false } = {}) {
  const kinds = Array.isArray(loopKinds) ? loopKinds : [];
  const filter = kinds.length ? `AND loop_kind IN (${kinds.map(() => '?').join(',')})` : '';
  const barrier = respectBarrier === true ? buildOpenLoopBarrierClause(companionId) : { sql: '', args: [] };
  const db = getDb();
  return db.prepare(`
    SELECT * FROM companion_open_loops
    WHERE companion_id = ? AND status = ? ${filter} ${barrier.sql}
    ORDER BY emotional_weight DESC, due_at ASC, id DESC
    LIMIT ?
  `).all(companionId, status, ...kinds, ...barrier.args, limit);
}

// 临近到期 / 已到期未 resolve 的 loops（给 proactive 用）
export function listDueOpenLoops(companionId, { withinHours = 24 } = {}) {
  const db = getDb();
  const barrier = buildOpenLoopBarrierClause(companionId);
  // due_at 在 +withinHours 内或已过期；按权重排序
  return db.prepare(`
    SELECT * FROM companion_open_loops
    WHERE companion_id = ? AND status = 'open'
      AND due_at IS NOT NULL
      AND datetime(due_at) <= datetime('now', '+' || ? || ' hours')
      AND loop_kind IN ('appointment', 'user_said') ${barrier.sql}
    ORDER BY emotional_weight DESC, due_at ASC
    LIMIT 5
  `).all(companionId, withinHours, ...barrier.args);
}

export function resolveOpenLoop(loopId, resolvedText = null) {
  const db = getDb();
  return db.prepare(`
    UPDATE companion_open_loops
    SET status = 'resolved', resolved_at = CURRENT_TIMESTAMP,
        resolved_text = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(resolvedText ? filterForStorage(resolvedText).text || null : null, loopId).changes;
}

export function markOpenLoopFollowedUp(loopId) {
  const db = getDb();
  db.prepare(`UPDATE companion_open_loops SET followed_up_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(loopId);
}

export function listAllOpenLoops(companionId, limit = 80) {
  return getDb()
    .prepare(`SELECT * FROM companion_open_loops WHERE companion_id = ? ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, id DESC LIMIT ?`)
    .all(companionId, Math.max(1, Math.min(200, Number(limit) || 80)));
}

export function updateOpenLoopForCompanion(companionId, loopId, { status, title, dueAt, resolvedText } = {}) {
  const db = getDb();
  const row = db.prepare(`SELECT * FROM companion_open_loops WHERE id = ? AND companion_id = ?`).get(Number(loopId), companionId);
  if (!row) return null;
  const sets = [];
  const args = [];
  if (status !== undefined) {
    if (!['open', 'resolved', 'cancelled', 'expired'].includes(status)) {
      throw new Error('open_loop status 无效');
    }
    sets.push('status = ?');
    args.push(status);
    if (status === 'resolved' || status === 'cancelled' || status === 'expired') {
      sets.push('resolved_at = COALESCE(resolved_at, CURRENT_TIMESTAMP)');
    } else if (status === 'open') {
      sets.push('resolved_at = NULL');
    }
  }
  if (title !== undefined) {
    const clean = replaceUserWording(redactSensitiveInfo(String(title || '').trim()), companionUserAlias(companionId)).slice(0, 200);
    if (!clean) throw new Error('约定标题不能为空');
    sets.push('title = ?');
    args.push(clean);
  }
  if (dueAt !== undefined) {
    sets.push('due_at = ?');
    args.push(dueAt ? String(dueAt).trim().slice(0, 40) : null);
  }
  if (resolvedText !== undefined) {
    sets.push('resolved_text = ?');
    args.push(resolvedText ? redactSensitiveInfo(String(resolvedText)).slice(0, 300) : null);
  }
  if (sets.length) {
    sets.push('updated_at = CURRENT_TIMESTAMP');
    db.prepare(`UPDATE companion_open_loops SET ${sets.join(', ')} WHERE id = ? AND companion_id = ?`)
      .run(...args, Number(loopId), companionId);
  }
  return db.prepare(`SELECT * FROM companion_open_loops WHERE id = ? AND companion_id = ?`).get(Number(loopId), companionId);
}

export function deleteOpenLoopForCompanion(companionId, loopId) {
  return getDb()
    .prepare(`DELETE FROM companion_open_loops WHERE id = ? AND companion_id = ?`)
    .run(Number(loopId), companionId).changes;
}

// stale: due_at 过期 7+ 天且未 resolve / 没 due_at 但创建 14+ 天的；定期 cron 跑
// ─── v1.21.5: her_promise（她答应的照片）到点补发 ────────────────────────
/** 到期且未履约的 her_promise（照片承诺改期）——proactive 补拍补发用 */
export function listDueHerPromises(companionId, { now = new Date().toISOString() } = {}) {
  try {
    migrateOpenLoops();
    return getDb().prepare(`
      SELECT * FROM companion_open_loops
      WHERE companion_id = ? AND loop_kind = 'her_promise' AND status = 'open'
        AND (due_at IS NULL OR due_at <= ?)
        -- 重启后状态未知的旧任务只等待人工确认，不能阻塞下一个到期承诺。
        AND NOT EXISTS (
          SELECT 1 FROM companion_photo_album AS photo
          WHERE photo.companion_id = companion_open_loops.companion_id
            AND photo.promise_loop_id = companion_open_loops.id
            AND photo.generation_status = 'unknown' AND photo.is_superseded = 0
        )
      ORDER BY created_at ASC LIMIT 3
    `).all(companionId, now);
  } catch { return []; }
}

/** her_promise 履约后标记 resolved（补发成功调用） */
export function markHerPromiseDelivered(loopId, deliveredText = null) {
  try {
    getDb().prepare(`
      UPDATE companion_open_loops
      SET status = 'resolved', resolved_at = ?, resolved_text = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(new Date().toISOString(), deliveredText ? String(deliveredText).slice(0, 200) : null, loopId);
  } catch { /* 履约标记失败不致命 */ }
}

export function expireHerPromise(loopId, reason = 'expired') {
  return getDb().prepare(`
    UPDATE companion_open_loops SET status = 'stale', resolved_at = ?, resolved_text = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND loop_kind = 'her_promise' AND status = 'open'
  `).run(new Date().toISOString(), ('expired:' + reason).slice(0, 200), loopId).changes;
}

export function recordHerPromiseAttempt(loopId, { reason = 'failed', nowMs = Date.now(), maxAttempts = 3 } = {}) {
  const db = getDb();
  return db.transaction(() => {
    const row = db.prepare("SELECT promise_payload FROM companion_open_loops WHERE id = ? AND loop_kind = 'her_promise' AND status = 'open'").get(loopId);
    if (!row) return null;
    let payload = {};
    try { payload = JSON.parse(row.promise_payload) || {}; } catch {}
    const previous = Number(payload.makeup_attempts);
    const attempts = Number.isSafeInteger(previous) && previous > 0 ? previous + 1 : 1;
    const expired = attempts >= maxAttempts;
    const backoffMs = [15 * 60_000, 60 * 60_000, 4 * 3600_000][Math.min(attempts - 1, 2)];
    const nextRetryAt = expired ? null : nowMs + backoffMs;
    db.prepare('UPDATE companion_open_loops SET promise_payload = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(JSON.stringify({ ...payload, makeup_attempts: attempts, next_retry_at: nextRetryAt, last_error: reason }), loopId);
    if (expired) expireHerPromise(loopId, 'max_attempts:' + reason);
    return expired ? { expired, attempts } : { expired, attempts, nextRetryAt };
  })();
}

export function markStaleOpenLoops(companionId = null) {
  const db = getDb();
  const where = companionId ? 'AND companion_id = ?' : '';
  const args = companionId ? [companionId] : [];
  const expired = db.prepare(`
    UPDATE companion_open_loops SET status = 'stale', updated_at = CURRENT_TIMESTAMP,
      resolved_at = COALESCE(resolved_at, CURRENT_TIMESTAMP), resolved_text = COALESCE(resolved_text, 'expired:ttl_48h')
    WHERE status = 'open' AND loop_kind = 'her_promise' ${where}
      AND datetime(COALESCE(due_at, created_at)) < datetime('now', '-48 hours')
  `).run(...args).changes;
  return expired + db.prepare(`
    UPDATE companion_open_loops
    SET status = 'stale', updated_at = CURRENT_TIMESTAMP
    WHERE status = 'open' AND loop_kind IS NOT 'her_promise' ${where}
      AND (
        (due_at IS NOT NULL AND datetime(due_at) < datetime('now', '-7 days'))
        OR (due_at IS NULL AND datetime(created_at) < datetime('now', '-14 days'))
      )
  `).run(...args).changes;
}

// 给 prompt 注入用：分组 + 限量
export function getCompanionPreferencesForPrompt(companionId, { maxPerType = 8 } = {}) {
  const all = listPreferences(companionId);
  const byType = { like: [], dislike: [], neutral: [], taboo: [] };
  for (const row of all) {
    const arr = byType[row.type];
    if (arr && arr.length < maxPerType) {
      arr.push({ target: row.target, intensity: row.intensity, reason: row.reason });
    }
  }
  return byType;
}

// ─── companion_memories ───────────────────────────────────────────────────────
function packEmbedding(vec) {
  if (!vec || !Array.isArray(vec) || vec.length === 0) return null;
  const f32 = new Float32Array(vec);
  return Buffer.from(f32.buffer);
}
function unpackEmbedding(buf) {
  if (!buf || buf.length < 4) return null;
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(ab);
}

// v1.21.3 PR-A: 写入端称呼泄漏护栏——抽取产物落库前把"用户"重写为教过的称呼/他
// （prompt 层已全面改口，这里是确定性兜底，防"用户喜欢逗我玩"再进库）
function companionUserAlias(companionId) {
  try {
    const row = getDb().prepare(`SELECT content FROM companion_shaping WHERE companion_id = ? AND kind = 'nickname' ORDER BY created_at DESC, id DESC LIMIT 1`).get(companionId);
    return row?.content || '他';
  } catch { return '他'; }
}

// 2026-06-12 A 契约对齐：新增可选 memorySource/memoryLayer/memoryWeight。
// **纯加法**——未传的列一律不进 INSERT、沿用列默认(source='auto'/layer='event'/weight=NULL)，
// 故既有 6 个 caller(全不传这三参) 零行为变更。reflection 此前传了 memorySource:'reflection'
// 等却被旧签名静默丢弃(落库错贴 auto/event)，本次起才真正落库。
export function getMemoryRecallBarrier(companionId, userId) {
  if (userId == null) userId = getDb().prepare('SELECT user_id FROM companions WHERE id=?').get(companionId)?.user_id;
  if (userId == null) return { revision: 0, summary_revision: 0, clear_revision: 0, revoked_at: null, turn_id_cutoff: 0, clear_turn_id_cutoff: 0 };
  return getDb().prepare('SELECT revision, summary_revision, clear_revision, revoked_at, turn_id_cutoff, clear_turn_id_cutoff FROM memory_recall_barriers WHERE companion_id=? AND user_id=?')
    .get(companionId, String(userId)) || { revision: 0, summary_revision: 0, clear_revision: 0, revoked_at: null, turn_id_cutoff: 0, clear_turn_id_cutoff: 0 };
}

export function getRecallableMemories(companionId, userId) {
  const db = getDb();
  if (userId == null) userId = db.prepare('SELECT user_id FROM companions WHERE id=?').get(companionId)?.user_id;
  if (userId == null) return [];
  const rows = db.prepare('SELECT * FROM companion_memories WHERE companion_id=? AND user_id=? ORDER BY importance DESC, created_at DESC, id DESC')
    .all(companionId, userId);
  return filterRecallableMemoryRows(rows, recallOptions(companionId,userId,rows));
}

function recallOptions(companionId,userId,rows) {
  const barrier = getMemoryRecallBarrier(companionId,userId);
  const revokedTurnIds = getDb().prepare('SELECT turn_id FROM memory_revoked_turns WHERE companion_id=? AND user_id=?')
    .pluck().all(companionId,String(userId));
  // A persisted block is local to that row. Counting it again would let a
  // blocked manual derivative invalidate unrelated NULL-provenance summaries.
  const nonIndependentRestricted = row => !isMemoryRecallable(row.recall_blocked ? { ...row, recall_blocked: 0 } : row)
    && row.memory_origin !== 'manual' && row.memory_origin !== 'system_event';
  return { hasRevocations: barrier.revision > 0 || rows.some(row => !isMemoryRecallable(row)),
    summaryHasRevocations: barrier.summary_revision > 0 || rows.some(nonIndependentRestricted),
    recallRevision: barrier.revision, summaryRecallRevision: barrier.summary_revision,
    turnIdCutoff: barrier.turn_id_cutoff, clearTurnIdCutoff: barrier.clear_turn_id_cutoff, revokedTurnIds };
}

function recordMemoryRevocation(companionId, userId, options = {}) {
  const { mode, sourceId, sourceIds = [], preRevokeEvidence, preRevokeOrigin } = options;
  const independentOrigin = preRevokeOrigin === 'manual' || preRevokeOrigin === 'system_event';
  if (!['single_item','clear_all','reclassify','transfer'].includes(mode)) throw new Error('Invalid revocation mode');
  const db = getDb();
  const now = new Date().toISOString();
  const owner = String(userId);
  const clear = mode === 'clear_all';
  const transfer = mode === 'transfer';
  const turns = new Set();
  if (mode === 'single_item') {
    let evidence;
    try { evidence = JSON.parse(preRevokeEvidence); } catch { /* Legacy row */ }
    if (Array.isArray(evidence)) for (const item of evidence) {
      if (Number.isSafeInteger(item?.turn_id) && item.turn_id > 0) turns.add(item.turn_id);
    }
    const revoke = db.prepare('INSERT OR IGNORE INTO memory_revoked_turns VALUES (?,?,?,?)');
    for (const id of turns) revoke.run(companionId,owner,id,now);
  }
  const standaloneIndependent = mode === 'single_item' && !turns.size && independentOrigin;
  const keepSummaryRevision = standaloneIndependent || (transfer && options.preserveSummaryRevision === true);
  const cutoff = clear || (mode === 'single_item' && !turns.size && !independentOrigin)
    ? db.prepare('SELECT COALESCE(MAX(id),0) FROM companion_conversation_turns WHERE companion_id=?').pluck().get(companionId) : 0;
  db.prepare('INSERT OR IGNORE INTO memory_recall_barriers (companion_id,user_id,revision,revoked_at,turn_id_cutoff) VALUES (?,?,0,?,0)')
    .run(companionId,owner,now);
  const merge = options.mergeBarrier;
  db.prepare(`UPDATE memory_recall_barriers SET revision=MAX(revision,?)+1, revoked_at=?,
    summary_revision=MAX(summary_revision,?)+?, clear_revision=MAX(clear_revision,?)+?, turn_id_cutoff=MAX(turn_id_cutoff,?),
    clear_turn_id_cutoff=MAX(clear_turn_id_cutoff,?) WHERE companion_id=? AND user_id=?`)
    .run(merge?.revision ?? 0, now, merge?.summary_revision ?? merge?.revision ?? 0, Number(!keepSummaryRevision),
      merge?.clear_revision ?? 0, Number(clear),
      Math.max(cutoff,merge?.turn_id_cutoff ?? 0), clear ? Math.max(cutoff,merge?.clear_turn_id_cutoff ?? 0) : (transfer ? (merge?.clear_turn_id_cutoff ?? 0) : 0),
      companionId,owner);
  const rows = db.prepare('SELECT * FROM companion_memories WHERE companion_id=? AND user_id=?').all(companionId,userId);
  // An edit invalidates derivatives of the OLD content, even though the new source itself is active.
  const invalid = new Set(sourceId ? [sourceId] : sourceIds);
  const visible = new Set(filterRecallableMemoryRows(rows.map(row => invalid.has(row.id)
    ? { ...row, memory_status: 'deleted' } : row), recallOptions(companionId,userId,rows)).map(row => row.id));
  const block = db.prepare('UPDATE companion_memories SET recall_blocked=1 WHERE id=?');
  for (const row of rows) {
    if (!invalid.has(row.id) && !visible.has(row.id)
      && (row.source_memory_ids != null || row.memory_layer === 'summary' || /_summary$/.test(row.memory_type))) block.run(row.id);
  }
}

function prepareMemoryContent(companionId, content, keywords = null) {
  const filtered = filterForStorage(content);
  if (!filtered.store || !filtered.text.trim()) return null;
  const normalized = replaceUserWording(filtered.text, companionUserAlias(companionId));
  const final = filterForStorage(normalized);
  const kw = Array.isArray(keywords) ? JSON.stringify(keywords) : (keywords || null);
  const checkedKeywords = kw == null ? null : filterForStorage(kw);
  if (!final.store || (checkedKeywords && !checkedKeywords.store)) return null;
  return { content: final.text, keywords: checkedKeywords?.text ?? null, changed: final.text !== content };
}

export function saveMemory({ companionId, userId, memoryType, content, importance = 5, keywords = null, embedding = null, embeddingMeta = null, pinned = null,
  memorySource = null, memoryLayer = null, memoryWeight = null, sourceMemoryIds = null, expectedRecallRevision = null,
  memoryOrigin = 'unknown', memorySubject = null, originMetadata = null }) {
  if (!['unknown','conversation','synthetic','persona','imported','manual','system_event'].includes(memoryOrigin)) return null;
  if (memoryOrigin === 'system_event') {
    memorySubject ??= 'companion';
    if (!['companion','shared'].includes(memorySubject)) return null;
  }
  if (memorySubject != null && !MEMORY_SUBJECTS.has(memorySubject)) return null;
  const prepared = prepareMemoryContent(companionId, content, keywords);
  if (!prepared) return null;
  const db = getDb();
  return db.transaction(() => {
    const owner = db.prepare('SELECT user_id FROM companions WHERE id=?').get(companionId);
    if (expectedRecallRevision != null && owner && String(owner.user_id) !== String(userId)) return null;
    const barrier = getMemoryRecallBarrier(companionId, userId);
    if (expectedRecallRevision != null && barrier.revision !== expectedRecallRevision) return null;
    if (embeddingMeta && !validMemoryVector({...embeddingMeta,vector:embedding},content)) return null;
    const sources = memorySourceIds(sourceMemoryIds);
    if (sources === false) return null;
    if (sources) {
      if (!sources.length && barrier.revision > 0 && expectedRecallRevision == null) return null;
      const allowed = new Set(getRecallableMemories(companionId,userId).map(row => row.id));
      if (sources.some(id => !allowed.has(id))) return null;
    }
    const isPinned = pinned !== null ? (pinned ? 1 : 0) : (importance >= 7 ? 1 : 0);
    const cols = ['companion_id', 'user_id', 'memory_type', 'content', 'importance', 'pinned', 'keywords', 'embedding', 'source_memory_ids', 'source_recall_revision'];
    const vals = [companionId, userId, memoryType, prepared.content, importance, isPinned, prepared.keywords,
      embedding && !prepared.changed ? packEmbedding(embedding) : null, sources == null ? null : JSON.stringify(sources), barrier.summary_revision];
    if (memorySource != null) { cols.push('memory_source'); vals.push(memorySource); }
    if (memoryLayer != null) { cols.push('memory_layer'); vals.push(memoryLayer); }
    if (memoryWeight != null) { cols.push('memory_weight'); vals.push(memoryWeight); }
    if (memorySubject) { cols.push('memory_subject'); vals.push(memorySubject); }
    cols.push('memory_origin', 'origin_metadata');
    vals.push(memoryOrigin, originMetadata == null ? null : JSON.stringify(originMetadata));
    if (embeddingMeta && !prepared.changed) { cols.push('embedding_meta'); vals.push(JSON.stringify(embeddingMeta)); }
    const inserted = db.prepare(`INSERT INTO companion_memories (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...vals);
    return Number(inserted.lastInsertRowid);
  })();
}

/** Compare-and-set only the vector of a still eligible, unchanged memory. */
export function writeMemoryEmbedding(memoryId,companionId,userId,result,{expectedContent,expectedRecallRevision}={}) {
  if (!Number.isSafeInteger(expectedRecallRevision) || !validMemoryVector(result,expectedContent)) return false;
  return getDb().transaction(()=>{
    const owner=getDb().prepare('SELECT user_id FROM companions WHERE id=?').get(companionId);
    if(!owner || String(owner.user_id)!==String(userId)
      || getMemoryRecallBarrier(companionId,userId).revision!==expectedRecallRevision)return false;
    const row=getRecallableMemories(companionId,userId).find(item=>item.id===memoryId);
    if(!row || row.content!==expectedContent || !validMemoryVector(result,row.content))return false;
    const meta={descriptor:result.descriptor,contentHash:result.contentHash};
    getDb().prepare('UPDATE companion_memories SET embedding=?,embedding_meta=? WHERE id=? AND companion_id=? AND user_id=?')
      .run(packEmbedding(result.vector),JSON.stringify(meta),memoryId,companionId,userId);
    return true;
  })();
}

// v1.x 修(#1)：memory_type → memory_layer 映射（与 memory_v2.mjs LAYER_MAP 一致，
/** Return only explicitly supplied real turns from the current owner and recall epoch. */
export function getMemoryEvidenceTurns(companionId, userId, turnIds, { contextOnly = false } = {}) {
  if (!Array.isArray(turnIds) || !turnIds.length || turnIds.length > 160
    || !turnIds.every(id => Number.isSafeInteger(id) && id > 0)) return [];
  const db = getDb();
  const owner = db.prepare('SELECT user_id FROM companions WHERE id=?').get(companionId);
  if (!owner || String(owner.user_id) !== String(userId)) return [];
  const ids = [...new Set(turnIds)];
  const { turn_id_cutoff: cutoff, revision } = getMemoryRecallBarrier(companionId,userId);
  // A correction is a one-shot instruction. Do not replay it as new evidence,
  // but keep the replacement turn available to summaries and history.
  if (!contextOnly && revision && db.prepare(`SELECT 1 FROM companion_memories old
    JOIN companion_memories replacement ON replacement.id=old.conflict_of
    JOIN json_each(CASE WHEN json_valid(replacement.memory_evidence) THEN replacement.memory_evidence ELSE '[]' END) e
    WHERE old.companion_id=? AND old.user_id=? AND old.memory_status='contradicted'
      AND e.type='object' AND json_extract(e.value,'$.turn_id') IN (${ids.map(()=>'?').join(',')}) LIMIT 1`)
    .get(companionId,userId,...ids)) return [];
  const turns = db.prepare(`SELECT id,companion_id,role,content,synthetic,created_at FROM companion_conversation_turns
    WHERE companion_id=? AND COALESCE(synthetic,0)=0 AND COALESCE(import_unverified,0)=0 AND id>?
      AND id NOT IN (SELECT turn_id FROM memory_revoked_turns WHERE companion_id=? AND user_id=?) AND id IN (${ids.map(()=>'?').join(',')})
    ORDER BY id`).all(companionId,cutoff,companionId,String(userId),...ids);
  return turns.length === ids.length ? turns : [];
}

/** Store an attributed assertion from persisted evidence, never from a model paraphrase. */
export function saveGroundedMemory(input) {
  return saveGroundedMemoryCandidate(input);
}

/** One model result owns one synchronous transaction. Its own corrections must
 * not invalidate the remaining, already supplied message evidence midway through
 * the batch. External edits still fail the original revision check. */
export function saveGroundedMemories(inputs) {
  if (!Array.isArray(inputs) || !inputs.length) return [];
  const rejected = () => inputs.map(() => ({ action: 'rejected', memory: null }));
  const { companionId, userId, expectedRecallRevision } = inputs[0];
  if (inputs.length > 160 || inputs.some(input => input.companionId !== companionId
    || String(input.userId) !== String(userId) || input.expectedRecallRevision !== expectedRecallRevision)) return rejected();
  const db = getDb();
  return db.transaction(() => {
    if (!Number.isSafeInteger(expectedRecallRevision)
      || getMemoryRecallBarrier(companionId,userId).revision !== expectedRecallRevision) return rejected();
    const pending = new Map();
    const results = inputs.map(input => saveGroundedMemoryCandidate(input, pending));
    if (!pending.size) return results.map(({ created: _created, ...result }) => result);
    const correctedIds = new Set(pending.values());
    // All targets below have individually passed explicit correction/evidence
    // checks. Corrected assertions may drop those targets, but must retain every
    // unrelated dependency. Never rewrite provenance on a pre-existing duplicate.
    for (const result of results) {
      if (!result.created || !correctedIds.has(result.memory.id)) continue;
      const sources = memorySourceIds(result.memory.source_memory_ids);
      if (!sources) continue;
      const remaining = sources.filter(id => !pending.has(id));
      db.prepare('UPDATE companion_memories SET source_memory_ids=? WHERE id=?')
        .run(remaining.length ? JSON.stringify(remaining) : null,result.memory.id);
    }
    for (const [targetId, replacementId] of pending) {
      patchMemory(targetId,companionId,{memory_status:'contradicted',conflict_of:replacementId});
    }
    const summaryRevision = getMemoryRecallBarrier(companionId,userId).summary_revision;
    for (const result of results) {
      if (!result.memory) continue;
      // Fresh conversation-only assertions were validated before OUR atomic
      // revocations. Advance only these new rows, never old summaries/duplicates
      // or rows with dependencies invalidated by the corrections above.
      if (result.created && result.memory.source_memory_ids === '[]' && !correctedIds.has(result.memory.id)) {
        db.prepare('UPDATE companion_memories SET source_recall_revision=?,recall_blocked=0 WHERE id=?')
          .run(summaryRevision,result.memory.id);
      }
      result.memory = db.prepare('SELECT * FROM companion_memories WHERE id=?').get(result.memory.id);
    }
    return results.map(({ created: _created, ...result }) => result);
  })();
}

function saveGroundedMemoryCandidate(input, pendingCorrections = null) {
  const rejected = { action: 'rejected', memory: null };
  const { companionId, userId, subject, evidence, allowedTurnIds, expectedRecallRevision } = input;
  if (!Number.isSafeInteger(expectedRecallRevision)) return rejected;
  return getDb().transaction(() => {
    if (getMemoryRecallBarrier(companionId,userId).revision !== expectedRecallRevision) return rejected;
    if (!getMemoryEvidenceTurns(companionId,userId,allowedTurnIds,{ contextOnly: true }).length || !Array.isArray(evidence) || !evidence.length || evidence.length > 6
      || evidence.some(item => !allowedTurnIds.includes(item?.turn_id))) return rejected;
    const turns = getMemoryEvidenceTurns(companionId,userId,evidence.map(item => item.turn_id));
    const checked = validateMemoryEvidence({ subject,evidence,turns });
    if (!checked) return rejected;
    // Evidence copies must not become a second, unfiltered store for secrets.
    for (const item of checked.evidence) {
      const filtered = filterForStorage(item.quote);
      if (!filtered.store || filtered.text !== item.quote) return rejected;
    }
    const eligible = getRecallableMemories(companionId,userId);
    const replaces = memorySourceIds(input.replacesMemoryIds ?? []);
    if (replaces === false || replaces === null || replaces.length > 20) return rejected;
    const targets = replaces.map(id=>eligible.find(row=>row.id===id));
    if (pendingCorrections && replaces.some(id => pendingCorrections.has(id))) return rejected;
    if (targets.some(row=>!row || row.locked || !['user','unknown','companion','shared'].includes(row.memory_subject ?? 'unknown')
      || subject!=='user' || !isRelatedExplicitCorrection(row,checked.evidence,turns))) return rejected;
    if (input.retractOnly) {
      if (!pendingCorrections || !targets.length
        || !checked.evidence.every(item => /撤回|否认|说错|记错|不再|没有|不是|不喜欢|从未|\b(?:never|wrong|incorrect|I do not|I don't|I have no)\b/i.test(item.quote)
          && targets.some(row => isRelatedExplicitCorrection(row,[item],turns)))) return rejected;
      for (const target of targets) pendingCorrections.set(target.id,null);
      return { action: 'retracted', memory: null };
    }
    const duplicate = eligible.find(row=>row.memory_subject===subject
      && normalizedMemoryClaim(row.content)===normalizedMemoryClaim(checked.content));
    if (duplicate && replaces.includes(duplicate.id)) return rejected;
    let id = duplicate?.id;
    if (!id) {
      const sourceIds = memorySourceIds(input.sourceMemoryIds);
      if (sourceIds === false) return rejected;
      const remainingSources = sourceIds?.filter(sourceId=>!replaces.includes(sourceId));
      id = saveMemory({ ...input, content: checked.content, embedding: null, memoryOrigin: 'conversation', originMetadata: null,
        memoryLayer: input.memoryLayer ?? memoryLayerOfType(input.memoryType),
        // Real message evidence is independent of the contradicted row, but
        // unrelated memory dependencies must still propagate later revocations.
        sourceMemoryIds: replaces.length && !remainingSources?.length ? null : (remainingSources ?? null) });
      if (!id) return rejected;
      getDb().prepare('UPDATE companion_memories SET memory_subject=?,memory_evidence=? WHERE id=?')
        .run(subject,JSON.stringify(checked.evidence),id);
    }
    for (const target of targets) {
      if (pendingCorrections) pendingCorrections.set(target.id,id);
      else patchMemory(target.id,companionId,{memory_status:'contradicted',conflict_of:id});
    }
    const memory = getDb().prepare('SELECT * FROM companion_memories WHERE id=?').get(id);
    return {action: replaces.length ? 'corrected' : duplicate ? 'duplicate' : 'inserted',memory,
      ...(pendingCorrections ? {created: !duplicate} : {})};
  })();
}

export function updateGroundedMemory(memoryId,input) {
  const row = getRecallableMemories(input.companionId,input.userId).find(memory=>memory.id===memoryId);
  if (!row || row.locked || row.pinned || (row.memory_subject !== 'unknown' && row.memory_subject !== input.subject)) {
    return {action:'rejected',memory:null};
  }
  return saveGroundedMemory({...input,replacesMemoryIds:[memoryId]});
}

// v1.x 修(#1)：memory_type → memory_layer 映射（与 memory_v2.mjs LAYER_MAP 一致，
// 内联避免循环 import）。此前 saveMemories 不写 memory_layer，全默认 'event'，导致
// 网页端 7 层记忆只显示「事件」。
const MEMORY_TYPE_TO_LAYER = {
  fact: 'user_fact', preference: 'preference', event: 'event', emotion: 'emotion',
  image: 'event', daily_summary: 'summary', weekly_summary: 'summary', monthly_summary: 'summary',
};
export const memoryLayerOfType = (t) => MEMORY_TYPE_TO_LAYER[t] || 'event';

// 2026-06-12 B 边界映射：memory_layer 词汇 → 旧 memory_type 词表（saveMemory 的 CHECK 只认旧词表）。
// **门槛原则（加映射行前必读）**：本表只许收录「确认会发生 且 语义无损」的转换，其余一律返回 null
// 走显式 reject。**不许为"永不该走的路"或"有损降级"修桥**——用正确管道运送错误的货比 reject 更阴：
// 它会把错类型悄悄贴成合法标签安全落库，恰好绕过 rejected 计数 / digest 蒸发可见机制。
// 宁可 rejected 跳一下被人看见，不要有损降级悄悄过关。映射不到的调用方必须显式 reject 计数。
// relationship_rule 是否开正式类型 = 产品决策，挂 v1.23 情绪建构包；届时若开 = CHECK 迁移 +
// chip 按对账方向② 报警回归（路径已铺）。
const LAYER_TO_LEGACY_TYPE = {
  user_fact:  'fact',
  preference: 'preference',
  event:      'event',
  emotion:    'emotion',
  // summary：reflection 不产 summary（永不该走的路）→ 不修有损桥(daily_summary)，留 null 显式 reject
  // core_persona / relationship_rule：旧 CHECK 词表无对应 → null → 调用方 reject
};
export const legacyTypeForLayer = (layer) => LAYER_TO_LEGACY_TYPE[layer] || null;

export function saveMemories(memories) {
  return getDb().transaction(list => list.map(memory => saveMemory({ ...memory,
    importance: memory.importance ?? 5, memoryLayer: memory.memoryLayer ?? memoryLayerOfType(memory.memoryType),
  }))) (memories);
}

// 语义相似度（余弦），不进行归一化假设
function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Semantic-only compatibility entry point; untagged arrays fail closed. */
export function recallMemoriesSemantic(companionId, userId, queryEmbedding, limit = 7) {
  if(!validMemoryVector(queryEmbedding))return [];
  return ordinaryMemoryRows(companionId,userId).flatMap(row=>{
    const stored=storedMemoryVector(row);
    if(!stored || !sameEmbeddingSpace(stored.descriptor,queryEmbedding.descriptor))return [];
    const similarity=memoryCosine(stored.vector,queryEmbedding.vector);
    return similarity==null?[]:[{...row,similarity,score:similarity}];
  }).sort((a,b)=>b.score-a.score||b.id-a.id).slice(0,Math.max(0,limit));
}

function ordinaryMemoryRows(companionId,userId) {
  const rows=getRecallableMemories(companionId,userId);const ids=new Set(rows.map(row=>row.id));
  return rows.filter(row=>!row.compacted_into || !ids.has(row.compacted_into));
}

export function getMemories(companionId, userId, limit = 50) {
  return ordinaryMemoryRows(companionId,userId).slice(0,Math.max(0,limit));
}

/**
 * v1.9.8: 找出 N 天前的"零碎"记忆（event / emotion / fact），用于长期压缩 cron。
 * 故意不含 preference（稳定特征不能丢）、daily/weekly/monthly_summary（已是总结）、
 * image（图片识别记忆量小）、pinned=1（用户钉住的）。
 *
 * @param {object} args
 *   companionId, userId
 *   beforeDateIso: ISO 时间字符串（如 '2025-09-01T00:00:00.000Z'）
 *   limit: 单次最多拉多少条，防 LLM context 爆（默认 200）
 * @returns 数组：{ id, memory_type, content, created_at, ... }
 */
export function listEpisodicMemoriesOlderThan({ companionId, userId, beforeDateIso, limit = 200, afterId = 0, upperId = Number.MAX_SAFE_INTEGER }) {
  return getRecallableMemories(companionId,userId).filter(row => ['fact','event','emotion'].includes(row.memory_type)
    && !row.pinned && !row.locked && !row.compacted_into && row.id>afterId && row.id<=upperId
    && Date.parse(/Z$|[+-]\d\d:\d\d$/.test(row.created_at)?row.created_at:row.created_at.replace(' ','T')+'Z') < Date.parse(beforeDateIso))
    .sort((a,b) => a.id-b.id).slice(0,limit);
}

/** Summarize without destroying the evidence required by derived memories. */
export function compactMemories({companionId,userId,sourceIds,content,expectedRecallRevision}) {
  const ids=memorySourceIds(sourceIds);
  if(!ids || ids.length<3 || ids.length>200 || !Number.isSafeInteger(expectedRecallRevision))return null;
  return getDb().transaction(()=>{
    if(getMemoryRecallBarrier(companionId,userId).revision!==expectedRecallRevision)return null;
    const rows=getRecallableMemories(companionId,userId);const sources=ids.map(id=>rows.find(row=>row.id===id));
    if(sources.some(row=>!row || row.locked || row.pinned || !['fact','event','emotion'].includes(row.memory_type)))return null;
    const subject = row => ['user','companion','shared'].includes(row.memory_subject) ? row.memory_subject : 'unknown';
    const summarySubject = subject(sources[0]);
    if(sources.some(row=>subject(row)!==summarySubject))return null;
    if(sources.every(row=>row.compacted_into && row.compacted_into===sources[0].compacted_into)){
      const summary=rows.find(row=>row.id===sources[0].compacted_into);
      const previous=memorySourceIds(summary?.source_memory_ids);
      return summary && previous?.length===ids.length && previous.every(id=>ids.includes(id))?summary:null;
    }
    if(sources.some(row=>row.compacted_into))return null;
    const summaryId=saveMemory({companionId,userId,memoryType:'monthly_summary',memoryLayer:'summary',memorySource:'summary',
      content,importance:10,pinned:false,sourceMemoryIds:ids,expectedRecallRevision});
    if(!summaryId)return null;
    getDb().prepare('UPDATE companion_memories SET memory_subject=? WHERE id=?').run(summarySubject,summaryId);
    const update=getDb().prepare('UPDATE companion_memories SET compacted_into=? WHERE id=? AND companion_id=? AND user_id=?');
    for(const id of ids)update.run(summaryId,id,companionId,userId);
    return getDb().prepare('SELECT * FROM companion_memories WHERE id=?').get(summaryId);
  })();
}

/**
 * v1.9.8: 批量删除 memory（在压缩成功落地后清掉原条目）。
 * 用事务，要么全删要么不删。
 */
export function deleteMemoriesByIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return 0;
  const db = getDb();
  const stmt = db.prepare('DELETE FROM companion_memories WHERE id = ?');
  const tx = db.transaction(arr => {
    let n = 0;
    for (const id of arr) n += stmt.run(id).changes;
    return n;
  });
  return tx(ids);
}

export function recallMemories(companionId, userId, currentMessage, limit = 7) {
  return recallMemoriesHybrid(companionId,userId,currentMessage,{limit});
}

export function recallMemoriesHybrid(companionId,userId,message,options={}) {
  const rows=rankMemoryCandidates(getRecallableMemories(companionId,userId),message,options);
  if(options.touch===true)touchRecalledMemories(companionId,userId,rows.map(row=>row.id));
  return rows;
}

export function touchRecalledMemories(companionId,userId,ids) {
  if(!Array.isArray(ids))return 0;
  const eligible=new Set(ordinaryMemoryRows(companionId,userId).map(row=>row.id));
  return getDb().transaction(()=>{
    let count=0;
    for(const id of new Set(ids)){if(!eligible.has(id))continue;touchMemory(id,companionId);count++;}
    return count;
  })();
}

function cleanupEventGraphForMemories(db, companionId, memoryIds = null) {
  if (memoryIds === null) {
    db.prepare('DELETE FROM memory_relations WHERE companion_id = ?').run(companionId);
    db.prepare('DELETE FROM memory_entities WHERE companion_id = ?').run(companionId);
    return;
  }
  if (!memoryIds.length) return;
  const placeholders = memoryIds.map(() => '?').join(',');
  db.prepare(`DELETE FROM memory_relations WHERE companion_id = ? AND evidence_memory_id IN (${placeholders})`)
    .run(companionId, ...memoryIds);
  db.prepare(`DELETE FROM memory_entities WHERE companion_id = ? AND id NOT IN (
    SELECT source_entity_id FROM memory_relations WHERE companion_id = ?
    UNION SELECT target_entity_id FROM memory_relations WHERE companion_id = ?
  )`).run(companionId, companionId, companionId);
}

export function deleteMemory(memoryId, companionId) {
  const db = getDb();
  return db.transaction(() => {
    const row = db.prepare('SELECT user_id, memory_evidence, memory_origin FROM companion_memories WHERE id=? AND companion_id=?').get(memoryId,companionId);
    if (!row) return 0;
    cleanupEventGraphForMemories(db, companionId, [memoryId]);
    const result = db.prepare('DELETE FROM companion_memories WHERE id=? AND companion_id=?').run(memoryId,companionId);
    recordMemoryRevocation(companionId,row.user_id,{ mode: 'single_item', sourceId: memoryId, preRevokeEvidence: row.memory_evidence, preRevokeOrigin: row.memory_origin });
    return result.changes;
  })();
}

export function clearMemories(companionId, userId) {
  return getDb().transaction(() => {
    const result = getDb().prepare('DELETE FROM companion_memories WHERE companion_id=? AND user_id=?').run(companionId,userId);
    // An explicit clear also cancels generation that has not saved its first row.
    if (result.changes || getDb().prepare('SELECT 1 FROM companions WHERE id=? AND user_id=?').get(companionId,userId)) {
      cleanupEventGraphForMemories(getDb(), companionId);
      recordMemoryRevocation(companionId,userId,{ mode: 'clear_all' });
    }
    return result.changes;
  })();
}

export function softClearMemories(companionId,userId) {
  return getDb().transaction(() => {
    const result = getDb().prepare(`UPDATE companion_memories SET memory_status='deleted', updated_at=?
      WHERE companion_id=? AND user_id=? AND COALESCE(memory_status,'active')!='deleted'`)
      .run(new Date().toISOString(),companionId,userId);
    if (result.changes || getDb().prepare('SELECT 1 FROM companions WHERE id=? AND user_id=?').get(companionId,userId)) {
      cleanupEventGraphForMemories(getDb(), companionId);
      recordMemoryRevocation(companionId,userId,{ mode: 'clear_all' });
    }
    return result.changes;
  })();
}

export function summaryMemoryExists(companionId, userId, memoryType, prefix) {
  const db = getDb();
  return !!db.prepare(`
    SELECT id FROM companion_memories
    WHERE companion_id = ? AND user_id = ? AND memory_type = ? AND content LIKE ?
    LIMIT 1
  `).get(companionId, userId, memoryType, `${prefix}%`);
}

/**
 * 总结保留策略：
 *   免费版：daily_summary 保留 30 天，其它 summary 不存
 *   Pro 版：daily_summary 保留 180 天，weekly_summary 保留 52 周，monthly_summary 永久
 */
export function cleanupPlanMemories(now = new Date()) {
  const db = getDb();
  // Retention must not sever provenance of surviving summaries. Explicit user deletion uses
  // deleteMemory/clearMemories instead and still invalidates dependent records immediately.
  const unreferenced = `NOT EXISTS (
    SELECT 1 FROM companion_memories AS derived,
      json_each(CASE WHEN json_valid(derived.source_memory_ids) THEN derived.source_memory_ids ELSE '[]' END) AS source
    WHERE source.value = companion_memories.id
      AND derived.companion_id = companion_memories.companion_id
      AND derived.user_id = companion_memories.user_id
  )`;
  const freeDailyCutoff = toSqlTimestamp(new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000));
  const proDailyCutoff = toSqlTimestamp(new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000));
  const proWeeklyCutoff = toSqlTimestamp(new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000));

  const freeDaily = db.prepare(`
    DELETE FROM companion_memories
    WHERE memory_type = 'daily_summary'
      AND ${unreferenced}
      AND created_at < ?
      AND user_id IN (
        SELECT id FROM users
        WHERE plan != 'pro'
           OR (plan_expires_at IS NOT NULL AND datetime(plan_expires_at) <= datetime('now'))
      )
  `).run(freeDailyCutoff);

  const proDaily = db.prepare(`
    DELETE FROM companion_memories
    WHERE memory_type = 'daily_summary'
      AND ${unreferenced}
      AND created_at < ?
      AND user_id IN (
        SELECT id FROM users
        WHERE plan = 'pro'
          AND (plan_expires_at IS NULL OR datetime(plan_expires_at) > datetime('now'))
      )
  `).run(proDailyCutoff);

  const proWeekly = db.prepare(`
    DELETE FROM companion_memories
    WHERE memory_type = 'weekly_summary'
      AND ${unreferenced}
      AND created_at < ?
      AND user_id IN (
        SELECT id FROM users
        WHERE plan = 'pro'
          AND (plan_expires_at IS NULL OR datetime(plan_expires_at) > datetime('now'))
      )
  `).run(proWeeklyCutoff);

  return { freeDaily: freeDaily.changes, proDaily: proDaily.changes, proWeekly: proWeekly.changes };
}

/** 列出所有有 active 微信绑定的 companions（无论免费/Pro） */
export function getAllActiveCompanions() {
  const db = getDb();
  return db.prepare(`
    SELECT
      c.*,
      u.wechat_user_id,
      COALESCE(ua.plan, u.plan) AS user_plan,
      CASE WHEN ua.id IS NOT NULL THEN ua.plan_expires_at ELSE u.plan_expires_at END AS plan_expires_at
    FROM companions c
    JOIN users u ON u.id = c.user_id
    JOIN wechat_accounts wa
      ON wa.wechat_user_id = u.wechat_user_id
     AND wa.bot_id = c.bot_id
     AND wa.is_active = 1
    LEFT JOIN user_accounts ua ON ua.id = COALESCE(c.owner_account_id, wa.account_id)
  `).all().map(row => parseCompanionRow(row));
}

/** 取该 companion 最近 N 条已存的指定类型总结，按时间倒序 */
export function getRecentSummaries(companionId, userId, memoryType, limit = 7) {
  return getRecallableMemories(companionId,userId).filter(row => row.memory_type === memoryType)
    .sort((a,b) => b.created_at.localeCompare(a.created_at) || b.id-a.id).slice(0,Math.max(0,limit));
}

// ─── image reactions ─────────────────────────────────────────────────────────
function parseImageReactionRow(row) {
  if (!row) return null;
  return {
    ...row,
    memories: parseJson(row.memories_json, []),
  };
}

export function saveImageReaction({
  companionId,
  imageUrl = null,
  imageDescription,
  userMessage = null,
  reactionText = null,
  memories = [],
}) {
  const db = getDb();
  const info = db.prepare(`
    INSERT INTO companion_image_reactions
      (companion_id, image_url, image_description, user_message, reaction_text, memories_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    companionId,
    imageUrl ? String(imageUrl).slice(0, 1000) : null,
    String(imageDescription || '').slice(0, 2000),
    userMessage ? String(userMessage).slice(0, 1000) : null,
    reactionText ? String(reactionText).slice(0, 1000) : null,
    toJson(memories)
  );
  return parseImageReactionRow(
    db.prepare('SELECT * FROM companion_image_reactions WHERE id = ?').get(info.lastInsertRowid)
  );
}

export function getImageReactions(companionId, limit = 50) {
  const db = getDb();
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  return db.prepare(`
    SELECT * FROM companion_image_reactions
    WHERE companion_id = ?
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `).all(companionId, safeLimit).map(parseImageReactionRow);
}

// ─── conversation context ────────────────────────────────────────────────────
const CONVERSATION_ROLES = new Set(['user', 'assistant', 'system']);

export function saveConversationTurn(companionId, role, content, topic = null) {
  const db = getDb();
  const safeRole = CONVERSATION_ROLES.has(role) ? role : 'user';
  const safeContent = String(content || '').trim();
  if (!safeContent) return null;

  const info = db.prepare(`
    INSERT INTO companion_conversation_turns (companion_id, role, content, topic)
    VALUES (?, ?, ?, ?)
  `).run(companionId, safeRole, safeContent.slice(0, 2000), topic ? String(topic).slice(0, 100) : null);

  return db.prepare('SELECT * FROM companion_conversation_turns WHERE id = ?').get(info.lastInsertRowid);
}

export function getConversationContext(companionId, limit = 10) {
  const db = getDb();
  const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 50);
  return db.prepare(`
    SELECT id, companion_id, role, content, topic, created_at
    FROM companion_conversation_turns
    WHERE companion_id = ? AND COALESCE(synthetic, 0) = 0 AND COALESCE(import_unverified, 0) = 0
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `).all(companionId, safeLimit).reverse();
}

export function getConversationTurnsBetween(companionId, startSql, endSql, limit = 500) {
  const db = getDb();
  const safeLimit = Math.min(Math.max(Number(limit) || 500, 1), 2000);
  return db.prepare(`
    SELECT id, role, content, topic, created_at
    FROM companion_conversation_turns
    WHERE companion_id = ?
      AND id NOT IN (SELECT turn_id FROM memory_revoked_turns WHERE companion_id=companion_conversation_turns.companion_id)
      AND id > COALESCE((SELECT MAX(turn_id_cutoff) FROM memory_recall_barriers WHERE companion_id = companion_conversation_turns.companion_id), 0)
      AND created_at >= ?
      AND created_at < ?
      AND COALESCE(synthetic, 0) = 0 AND COALESCE(import_unverified, 0) = 0   -- v1.6 I: 排除 backfill 虚构历史，防 cron 反思"昨日"误抓 90 天前虚拟事件
    ORDER BY created_at ASC, id ASC
    LIMIT ?
  `).all(companionId, startSql, endSql, safeLimit);
}

export function clearConversationContext(companionId) {
  const db = getDb();
  const info = db.prepare('DELETE FROM companion_conversation_turns WHERE companion_id = ?').run(companionId);
  return info.changes;
}

// ─── gifts ───────────────────────────────────────────────────────────────────
export const GIFT_CATALOG = Object.freeze([
  {
    id: 'flower',
    name: '鲜花',
    affection_delta: 3,
    price: 0,
    currency: 'CNY',
    paid_required: false,
  },
  {
    id: 'milk_tea',
    name: '奶茶',
    affection_delta: 5,
    price: 0,
    currency: 'CNY',
    paid_required: false,
  },
  {
    id: 'necklace',
    name: '项链',
    affection_delta: 10,
    price: 0,
    currency: 'CNY',
    paid_required: false,
  },
  {
    id: 'ring',
    name: '戒指',
    affection_delta: 20,
    price: 0,
    currency: 'CNY',
    paid_required: false,
  },
]);

export function getGiftById(giftId) {
  return GIFT_CATALOG.find(g => g.id === giftId) || null;
}

function parseGiftRow(row) {
  if (!row) return null;
  return {
    ...row,
    paid_required: !!row.paid_required,
  };
}

export function saveCompanionGift({ companionId, gift, message = null }) {
  const db = getDb();
  const info = db.prepare(`
    INSERT INTO companion_gifts
      (companion_id, gift_id, gift_name, affection_delta, message, price, currency, paid_required)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    companionId,
    gift.id,
    gift.name,
    gift.affection_delta,
    message ? String(message).slice(0, 500) : null,
    gift.price,
    gift.currency,
    gift.paid_required ? 1 : 0
  );
  return parseGiftRow(db.prepare('SELECT * FROM companion_gifts WHERE id = ?').get(info.lastInsertRowid));
}

export function getCompanionGifts(companionId, limit = 50) {
  const db = getDb();
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  return db.prepare(`
    SELECT * FROM companion_gifts
    WHERE companion_id = ?
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `).all(companionId, safeLimit).map(parseGiftRow);
}

// ─── digital wardrobe (clothes / bags / shoes / accessories) ─────────────────
export const WARDROBE_SLOTS = Object.freeze([
  'full_outfit',
  'headwear',
  'hair_acc',
  'eyewear',
  'earrings',
  'inner_top',
  'top',
  'outerwear',
  'inner_bottom',
  'safety_shorts',
  'bottom',
  'dress',
  'tights',
  'socks',
  'shoes',
  'neckwear',
  'hand_acc',
  'bag',
  'accessory',
]);
export const WARDROBE_MULTI_EQUIP_LIMITS = Object.freeze({
  hair_acc: 3,
  neckwear: 2,
  hand_acc: 3,
  accessory: 3,
});
export const WARDROBE_INNER_SLOTS = Object.freeze(['inner_top', 'inner_bottom', 'safety_shorts']);
export const WARDROBE_STATUSES = Object.freeze(['tryon_only', 'in_transit', 'owned', 'wearing', 'archived']);
export const WARDROBE_SEASONS = Object.freeze(['spring', 'summer', 'autumn', 'winter', 'all_season']);
export const WARDROBE_OCCASIONS = Object.freeze(['daily', 'home', 'formal']);

const TAX_WINTER_RE = /冬季|棉衣|毛绒|羊毛|呢子|毛呢|羊绒|羽绒|棉服|棉袄|冲锋衣|毛呢大衣|呢子大衣|双排扣大衣|羊绒大衣|毛绒大衣|皮草|加绒|摇粒绒|羊羔毛|保暖|厚毛衣|高领毛衣|雪地靴|围巾|毛线帽|针织帽|耳罩|保暖手套|毛线手套|皮手套|down jacket|puffer|parka|wool coat|fleece|shearling|snow boots|winter/i;
const TAX_SUMMER_RE = /夏季|短袖|T恤|背心|吊带|抹胸|无袖|露脐|短裤|热裤|凉鞋|人字拖|拖鞋|防晒衣|雪纺|薄纱|真丝|短款连衣裙|迷你裙|露肩|一字肩|露背|t-shirt|\btee\b|tank top|camisole|sleeveless|crop top|shorts|sandals|summer|chiffon|mini dress/i;
const TAX_AUTUMN_RE = /秋季|秋冬|风衣|卫衣|毛衣|针织衫|针织开衫|开衫|马丁靴|灯芯绒|丝绒|棒球服|长靴|autumn|fall|trench|cardigan|hoodie|sweater|knitwear|corduroy|varsity|bomber|boots/i;
const TAX_SPRING_RE = /春季|spring/i;
const TAX_FORMAL_RE = /派对礼服|晚礼服|舞会礼服|晚宴礼服|礼服|evening gown/i;
const TAX_HOME_RE = /睡衣|家居服|居家服|睡裙|珊瑚绒睡衣|pajama|loungewear|sleepwear/i;
const TAX_BARE_STOCKINGS_RE = /丝袜/i;
const TAX_LINED_RE = /加绒|保暖|发热|厚/i;

export function inferWardrobeTaxonomy(item = {}) {
  const slot = String(item.slot || '').trim().toLowerCase();
  const category = String(item.category || '').trim();
  const name = String(item.name || '').trim();
  const color = String(item.color || '').trim();
  const material = String(item.material || '').trim();
  const visualPrompt = String(item.visualPrompt ?? item.visual_prompt ?? '').trim();
  const giftedNote = String(item.giftedNote ?? item.gifted_note ?? '').trim();
  const presetId = String(item.presetId ?? item.preset_id ?? '').trim();
  const rawTags = item.styleTags ?? item.style_tags ?? [];
  let tagsText = '';
  if (Array.isArray(rawTags)) tagsText = rawTags.join(' ');
  else if (typeof rawTags === 'string') {
    try {
      const parsed = JSON.parse(rawTags);
      tagsText = Array.isArray(parsed) ? parsed.join(' ') : rawTags;
    } catch { tagsText = rawTags; }
  }
  const desc = [name, category, color, material, tagsText, visualPrompt].filter(Boolean).join(' ');

  let occasion = 'daily';
  if (TAX_FORMAL_RE.test(desc)) occasion = 'formal';
  else if (TAX_HOME_RE.test(desc) || color === '内衣' || presetId.startsWith('pw_cos_LNG-')) occasion = 'home';

  let seasonGroup = 'all_season';
  if (color === '冬季' || presetId.startsWith('pw_cos_WIN-')) {
    seasonGroup = 'winter';
  } else if (color === '夏季' || color === '泳装' || presetId.startsWith('pw_cos_SUM-') || presetId.startsWith('pw_cos_SWM-')) {
    seasonGroup = 'summer';
  } else if (color === '春季' || presetId.startsWith('pw_cos_SPR-')) {
    seasonGroup = 'spring';
  } else if (color === '秋季' || presetId.startsWith('pw_cos_AUT-')) {
    seasonGroup = 'autumn';
  } else if (slot === 'bag') {
    seasonGroup = 'all_season';
  } else if (TAX_BARE_STOCKINGS_RE.test(desc) && !TAX_LINED_RE.test(desc) && !TAX_WINTER_RE.test(desc)) {
    seasonGroup = 'summer';
  } else if (TAX_WINTER_RE.test(desc)) {
    seasonGroup = 'winter';
  } else if (TAX_SUMMER_RE.test(desc) && slot !== 'outerwear' && !/外套|毛衣|针织|丝绒|毛绒|秋冬|冬季/.test(desc)) {
    seasonGroup = 'summer';
  } else if (TAX_SPRING_RE.test(desc) && !TAX_AUTUMN_RE.test(desc)) {
    seasonGroup = 'spring';
  } else if (TAX_AUTUMN_RE.test(desc) || slot === 'outerwear') {
    seasonGroup = 'autumn';
  } else if (TAX_SPRING_RE.test(desc)) {
    seasonGroup = 'spring';
  } else if (TAX_SUMMER_RE.test(desc)) {
    seasonGroup = 'summer';
  }

  const isFullOutfit = (
    slot === 'full_outfit'
    || presetId.startsWith('pw_cos_')
    || /\+|套装|整套|礼服/.test(name)
    || /整套穿搭|套装/.test(category)
    || /\b(spring|summer|autumn|winter|party|swimsuit|lingerie|sexy)\s+outfit\b|complete\s+coordinated\s+outfit/i.test(visualPrompt)
    || /整套穿搭|一套|整套|套装/.test(giftedNote)
  ) ? 1 : 0;

  return { seasonGroup, occasion, isFullOutfit };
}

const ONE_PIECE_DRESS_RE = /连衣裙|长裙|礼服|旗袍|背带裙|汉服|吊带裙|one-?piece|\bdress\b|\bgown\b/i;

function resolveWardrobeSlotInput(rawSlot, { name = '', category = '', visualPrompt = '' } = {}) {
  const s = String(rawSlot || '').trim().toLowerCase();
  if (WARDROBE_SLOTS.includes(s)) return s;
  if (s === 'bottom_or_dress') {
    const sig = `${name || ''} ${category || ''} ${visualPrompt || ''}`;
    return ONE_PIECE_DRESS_RE.test(sig) ? 'dress' : 'bottom';
  }
  return 'top';
}

function getDefaultExclusiveConflictSlots(slot) {
  if (slot === 'dress') return ['top', 'bottom', 'full_outfit'];
  if (slot === 'top' || slot === 'bottom') return ['dress', 'full_outfit'];
  if (slot !== 'full_outfit') return ['full_outfit'];
  return [];
}

function normalizeReplaceSlotsList(rawSlots, activeSlot) {
  const expanded = [];
  for (const s of rawSlots) {
    if (s === 'bottom_or_dress') expanded.push('bottom', 'dress');
    else expanded.push(s);
  }
  if (activeSlot !== 'full_outfit') expanded.push('full_outfit');
  return [...new Set(expanded)].filter(s => WARDROBE_SLOTS.includes(s));
}

function parseWardrobeRow(row) {
  if (!row) return null;
  let styleTags = [];
  try {
    const parsed = JSON.parse(row.style_tags || '[]');
    if (Array.isArray(parsed)) styleTags = parsed.map(String).filter(Boolean).slice(0, 8);
  } catch { /* ignore malformed json */ }
  const inferred = (!WARDROBE_SEASONS.includes(row.season_group) || !WARDROBE_OCCASIONS.includes(row.occasion))
    ? inferWardrobeTaxonomy({ ...row, style_tags: styleTags })
    : null;
  return {
    ...row,
    style_tags: styleTags,
    season_group: WARDROBE_SEASONS.includes(row.season_group) ? row.season_group : inferred.seasonGroup,
    occasion: WARDROBE_OCCASIONS.includes(row.occasion) ? row.occasion : inferred.occasion,
    is_full_outfit: Boolean(row.is_full_outfit),
    is_inner_visible: Boolean(row.is_inner_visible),
    turntable_video_path: row.turntable_video_path || null,
    turntable_public_url: row.turntable_public_url || null,
    model_3d_path: row.model_3d_path || null,
    model_3d_public_url: row.model_3d_public_url || null,
  };
}

function clearWardrobeStylistNote(companionId) {
  if (!companionId) return;
  try {
    deleteAppSetting(`wardrobe_stylist_note:${companionId}`);
  } catch { /* non-fatal when app_settings unavailable */ }
}

export function createWardrobeItem({
  companionId,
  slot = 'top',
  category = '衣服',
  name,
  color = '',
  material = '',
  styleTags = [],
  visualPrompt = '',
  sourceImagePath = null,
  tryonImagePath = null,
  sourcePublicUrl = null,
  tryonPublicUrl = null,
  turntableVideoPath = null,
  turntablePublicUrl = null,
  model3dPath = null,
  model3dPublicUrl = null,
  presetId = null,
  giftedBy = 'user',
  giftedNote = '',
  status = 'owned',
  etaAt = null,
  seasonGroup = null,
  occasion = null,
  isFullOutfit = null,
  isInnerVisible = false,
  replaceAllWearing = false,
  replaceSlots = null,
} = {}) {
  const db = getDb();
  const safeSlot = resolveWardrobeSlotInput(slot, { name, category, visualPrompt });
  const safeStatus = WARDROBE_STATUSES.includes(status) ? status : 'owned';
  const safeName = String(name || category || '新单品').trim().slice(0, 80);
  const safeCat = String(category || '衣服').trim().slice(0, 30);
  const safeVisual = String(visualPrompt || safeName).trim().slice(0, 500);
  const safeNote = replaceUserWording(String(giftedNote || '').trim().slice(0, 240));
  const safePresetId = presetId ? String(presetId).trim().slice(0, 120) : null;
  const safeTags = Array.isArray(styleTags) ? styleTags.map(s => String(s).trim().slice(0, 20)).filter(Boolean).slice(0, 8) : [];
  const tagsJson = JSON.stringify(safeTags);
  const inferred = inferWardrobeTaxonomy({
    slot: safeSlot,
    category: safeCat,
    name: safeName,
    color,
    material,
    styleTags: safeTags,
    visualPrompt: safeVisual,
    giftedNote: safeNote,
    presetId: safePresetId,
  });
  const safeSeason = WARDROBE_SEASONS.includes(seasonGroup) ? seasonGroup : inferred.seasonGroup;
  const safeOccasion = WARDROBE_OCCASIONS.includes(occasion) ? occasion : inferred.occasion;
  const safeFullOutfit = isFullOutfit !== null && isFullOutfit !== undefined ? (isFullOutfit ? 1 : 0) : inferred.isFullOutfit;

  const tx = db.transaction(() => {
    if (safeStatus === 'wearing') {
      if (replaceAllWearing || safeSlot === 'full_outfit') {
        db.prepare(`
          UPDATE companion_wardrobe
          SET status = 'owned', updated_at = CURRENT_TIMESTAMP
          WHERE companion_id = ? AND status = 'wearing'
        `).run(companionId);
      } else if (Array.isArray(replaceSlots) && replaceSlots.length) {
        const slotsToClear = normalizeReplaceSlotsList(replaceSlots, safeSlot);
        if (slotsToClear.length) {
          db.prepare(`
            UPDATE companion_wardrobe
            SET status = 'owned', updated_at = CURRENT_TIMESTAMP
            WHERE companion_id = ? AND slot IN (${slotsToClear.map(() => '?').join(',')}) AND status = 'wearing'
          `).run(companionId, ...slotsToClear);
        }
      } else {
        clearExcessSlotItems(db, companionId, safeSlot);
        const conflicts = getDefaultExclusiveConflictSlots(safeSlot);
        if (conflicts.length) {
          db.prepare(`
            UPDATE companion_wardrobe
            SET status = 'owned', updated_at = CURRENT_TIMESTAMP
            WHERE companion_id = ? AND slot IN (${conflicts.map(() => '?').join(',')}) AND status = 'wearing'
          `).run(companionId, ...conflicts);
        }
      }
    }
    const info = db.prepare(`
      INSERT INTO companion_wardrobe
        (companion_id, slot, category, name, color, material, style_tags, visual_prompt,
         source_image_path, tryon_image_path, source_public_url, tryon_public_url,
         turntable_video_path, turntable_public_url, model_3d_path, model_3d_public_url, preset_id,
         season_group, occasion, is_full_outfit, is_inner_visible,
         gifted_by, gifted_note, status, eta_at, wear_count, last_worn_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      companionId,
      safeSlot,
      safeCat,
      safeName,
      String(color || '').trim().slice(0, 30),
      String(material || '').trim().slice(0, 40),
      tagsJson,
      safeVisual,
      sourceImagePath ? String(sourceImagePath).slice(0, 300) : null,
      tryonImagePath ? String(tryonImagePath).slice(0, 300) : null,
      sourcePublicUrl ? String(sourcePublicUrl).trim().slice(0, 500) : null,
      tryonPublicUrl ? String(tryonPublicUrl).trim().slice(0, 500) : null,
      turntableVideoPath ? String(turntableVideoPath).slice(0, 300) : null,
      turntablePublicUrl ? String(turntablePublicUrl).trim().slice(0, 500) : null,
      model3dPath ? String(model3dPath).slice(0, 300) : null,
      model3dPublicUrl ? String(model3dPublicUrl).trim().slice(0, 500) : null,
      safePresetId,
      safeSeason,
      safeOccasion,
      safeFullOutfit,
      isInnerVisible ? 1 : 0,
      giftedBy === 'self' ? 'self' : 'user',
      safeNote,
      safeStatus,
      etaAt ? String(etaAt).slice(0, 40) : null,
      safeStatus === 'wearing' ? 1 : 0,
      safeStatus === 'wearing' ? new Date().toISOString().replace('T', ' ').slice(0, 19) : null,
    );
    return parseWardrobeRow(db.prepare('SELECT * FROM companion_wardrobe WHERE id = ?').get(info.lastInsertRowid));
  });
  const created = tx();
  if (created && safeStatus === 'wearing') clearWardrobeStylistNote(companionId);
  return created;
}

export function findWardrobeItemByPreset(companionId, preset = {}) {
  if (!companionId || !preset) return null;
  const db = getDb();
  const pid = String(preset.id || '').trim();
  if (pid) {
    const byId = db.prepare(`
      SELECT * FROM companion_wardrobe
      WHERE companion_id = ? AND preset_id = ? AND status != 'archived'
      ORDER BY updated_at DESC, id DESC
      LIMIT 1
    `).get(companionId, pid);
    if (byId) return parseWardrobeRow(byId);
  }
  // 仅对迁移前的历史藏品（preset_id 为空）做精确兜底：必须 slot + name + visual_prompt 三者全一致，避免同名不同款（如多条“短款连衣裙”）误命中
  const name = String(preset.name || '').trim();
  const slot = String(preset.slot || '').trim();
  const visualPrompt = String(preset.visualPrompt || '').trim().slice(0, 500);
  if (name && slot && visualPrompt) {
    const byLegacyExact = db.prepare(`
      SELECT * FROM companion_wardrobe
      WHERE companion_id = ?
        AND (preset_id IS NULL OR preset_id = '')
        AND slot = ? AND name = ? AND visual_prompt = ?
        AND status != 'archived'
      ORDER BY updated_at DESC, id DESC
      LIMIT 1
    `).get(companionId, slot, name, visualPrompt);
    if (byLegacyExact) return parseWardrobeRow(byLegacyExact);
  }
  return null;
}

export function getWardrobeItem(companionId, itemId) {
  const row = getDb().prepare('SELECT * FROM companion_wardrobe WHERE companion_id = ? AND id = ?').get(companionId, itemId);
  return parseWardrobeRow(row);
}

export function listWardrobeItems(companionId, { status = null, slot = null, seasonGroup = null, occasion = null, limit = 50 } = {}) {
  const db = getDb();
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 2000);
  const where = ['companion_id = ?'];
  const params = [companionId];
  if (status) {
    if (Array.isArray(status)) {
      const valid = status.filter(s => WARDROBE_STATUSES.includes(s));
      if (valid.length) {
        where.push(`status IN (${valid.map(() => '?').join(',')})`);
        params.push(...valid);
      }
    } else if (WARDROBE_STATUSES.includes(status)) {
      where.push('status = ?');
      params.push(status);
    }
  }
  if (slot === 'bottom_or_dress') {
    where.push("slot IN ('bottom', 'dress')");
  } else if (slot && WARDROBE_SLOTS.includes(slot)) {
    where.push('slot = ?');
    params.push(slot);
  }
  if (seasonGroup && WARDROBE_SEASONS.includes(seasonGroup)) {
    where.push('season_group = ?');
    params.push(seasonGroup);
  }
  if (occasion && WARDROBE_OCCASIONS.includes(occasion)) {
    where.push('occasion = ?');
    params.push(occasion);
  }
  params.push(safeLimit);
  return db.prepare(`
    SELECT * FROM companion_wardrobe
    WHERE ${where.join(' AND ')}
    ORDER BY
      CASE status WHEN 'wearing' THEN 0 WHEN 'in_transit' THEN 1 WHEN 'owned' THEN 2 WHEN 'tryon_only' THEN 3 ELSE 4 END,
      updated_at DESC, id DESC
    LIMIT ?
  `).all(...params).map(parseWardrobeRow);
}

function clearExcessSlotItems(db, companionId, slot, excludeItemId = null) {
  const cap = WARDROBE_MULTI_EQUIP_LIMITS[slot] || 1;
  const keepCount = Math.max(0, cap - 1);
  if (keepCount === 0) {
    db.prepare(`
      UPDATE companion_wardrobe
      SET status = 'owned', updated_at = CURRENT_TIMESTAMP
      WHERE companion_id = ? AND slot = ? AND status = 'wearing'${excludeItemId ? ' AND id != ?' : ''}
    `).run(...(excludeItemId ? [companionId, slot, excludeItemId] : [companionId, slot]));
    return;
  }
  const wearingRows = db.prepare(`
    SELECT id FROM companion_wardrobe
    WHERE companion_id = ? AND slot = ? AND status = 'wearing'${excludeItemId ? ' AND id != ?' : ''}
    ORDER BY COALESCE(last_worn_at, updated_at, created_at) ASC, id ASC
  `).all(...(excludeItemId ? [companionId, slot, excludeItemId] : [companionId, slot]));
  if (wearingRows.length > keepCount) {
    const toRemove = wearingRows.slice(0, wearingRows.length - keepCount).map(r => r.id);
    db.prepare(`
      UPDATE companion_wardrobe
      SET status = 'owned', updated_at = CURRENT_TIMESTAMP
      WHERE id IN (${toRemove.map(() => '?').join(',')})
    `).run(...toRemove);
  }
}

export function wearWardrobeItem(companionId, itemId, { replaceAllWearing = false, replaceSlots = null } = {}) {
  const db = getDb();
  const tx = db.transaction(() => {
    const item = db.prepare('SELECT * FROM companion_wardrobe WHERE companion_id = ? AND id = ?').get(companionId, itemId);
    if (!item) return null;
    const effectiveSlot = resolveWardrobeSlotInput(item.slot, {
      name: item.name,
      category: item.category,
      visualPrompt: item.visual_prompt,
    });
    if (replaceAllWearing || effectiveSlot === 'full_outfit') {
      db.prepare(`
        UPDATE companion_wardrobe
        SET status = 'owned', updated_at = CURRENT_TIMESTAMP
        WHERE companion_id = ? AND status = 'wearing' AND id != ?
      `).run(companionId, itemId);
    } else if (Array.isArray(replaceSlots) && replaceSlots.length) {
      const slotsToClear = normalizeReplaceSlotsList(replaceSlots, effectiveSlot);
      if (slotsToClear.length) {
        db.prepare(`
          UPDATE companion_wardrobe
          SET status = 'owned', updated_at = CURRENT_TIMESTAMP
          WHERE companion_id = ? AND slot IN (${slotsToClear.map(() => '?').join(',')}) AND status = 'wearing' AND id != ?
        `).run(companionId, ...slotsToClear, itemId);
      }
    } else {
      clearExcessSlotItems(db, companionId, effectiveSlot, itemId);
      const conflicts = getDefaultExclusiveConflictSlots(effectiveSlot);
      if (conflicts.length) {
        db.prepare(`
          UPDATE companion_wardrobe
          SET status = 'owned', updated_at = CURRENT_TIMESTAMP
          WHERE companion_id = ? AND slot IN (${conflicts.map(() => '?').join(',')}) AND status = 'wearing' AND id != ?
        `).run(companionId, ...conflicts, itemId);
      }
    }
    db.prepare(`
      UPDATE companion_wardrobe
      SET slot = ?,
          status = 'wearing',
          wear_count = COALESCE(wear_count, 0) + 1,
          last_worn_at = CURRENT_TIMESTAMP,
          eta_at = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE companion_id = ? AND id = ?
    `).run(effectiveSlot, companionId, itemId);
    return parseWardrobeRow(db.prepare('SELECT * FROM companion_wardrobe WHERE id = ?').get(itemId));
  });
  const worn = tx();
  if (worn) clearWardrobeStylistNote(companionId);
  return worn;
}

export function updateWardrobeItem(companionId, itemId, fields = {}) {
  const db = getDb();
  const current = db.prepare('SELECT * FROM companion_wardrobe WHERE companion_id = ? AND id = ?').get(companionId, itemId);
  if (!current) return null;
  const sets = [];
  const params = [];
  let nextSlot = current.slot;
  if (fields.name !== undefined) { sets.push('name = ?'); params.push(String(fields.name).trim().slice(0, 80)); }
  if (fields.category !== undefined) { sets.push('category = ?'); params.push(String(fields.category).trim().slice(0, 30)); }
  if (fields.slot !== undefined) {
    nextSlot = resolveWardrobeSlotInput(fields.slot, {
      name: fields.name ?? current.name,
      category: fields.category ?? current.category,
      visualPrompt: fields.visualPrompt ?? current.visual_prompt,
    });
    sets.push('slot = ?');
    params.push(nextSlot);
  }
  if (fields.color !== undefined) { sets.push('color = ?'); params.push(String(fields.color).trim().slice(0, 30)); }
  if (fields.material !== undefined) { sets.push('material = ?'); params.push(String(fields.material).trim().slice(0, 40)); }
  if (fields.visualPrompt !== undefined) { sets.push('visual_prompt = ?'); params.push(String(fields.visualPrompt).trim().slice(0, 500)); }
  if (fields.sourceImagePath !== undefined) { sets.push('source_image_path = ?'); params.push(fields.sourceImagePath ? String(fields.sourceImagePath).slice(0, 300) : null); }
  if (fields.tryonImagePath !== undefined) { sets.push('tryon_image_path = ?'); params.push(fields.tryonImagePath ? String(fields.tryonImagePath).slice(0, 300) : null); }
  if (fields.sourcePublicUrl !== undefined) { sets.push('source_public_url = ?'); params.push(fields.sourcePublicUrl ? String(fields.sourcePublicUrl).trim().slice(0, 500) : null); }
  if (fields.tryonPublicUrl !== undefined) { sets.push('tryon_public_url = ?'); params.push(fields.tryonPublicUrl ? String(fields.tryonPublicUrl).trim().slice(0, 500) : null); }
  if (fields.turntableVideoPath !== undefined) { sets.push('turntable_video_path = ?'); params.push(fields.turntableVideoPath ? String(fields.turntableVideoPath).slice(0, 300) : null); }
  if (fields.turntablePublicUrl !== undefined) { sets.push('turntable_public_url = ?'); params.push(fields.turntablePublicUrl ? String(fields.turntablePublicUrl).trim().slice(0, 500) : null); }
  if (fields.model3dPath !== undefined) { sets.push('model_3d_path = ?'); params.push(fields.model3dPath ? String(fields.model3dPath).slice(0, 300) : null); }
  if (fields.model3dPublicUrl !== undefined) { sets.push('model_3d_public_url = ?'); params.push(fields.model3dPublicUrl ? String(fields.model3dPublicUrl).trim().slice(0, 500) : null); }
  if (fields.giftedNote !== undefined) { sets.push('gifted_note = ?'); params.push(replaceUserWording(String(fields.giftedNote).trim().slice(0, 240))); }
  if (fields.presetId !== undefined) { sets.push('preset_id = ?'); params.push(fields.presetId ? String(fields.presetId).trim().slice(0, 120) : null); }
  if (fields.seasonGroup !== undefined && WARDROBE_SEASONS.includes(fields.seasonGroup)) {
    sets.push('season_group = ?'); params.push(fields.seasonGroup);
  }
  if (fields.occasion !== undefined && WARDROBE_OCCASIONS.includes(fields.occasion)) {
    sets.push('occasion = ?'); params.push(fields.occasion);
  }
  if (fields.isFullOutfit !== undefined) {
    sets.push('is_full_outfit = ?'); params.push(fields.isFullOutfit ? 1 : 0);
  }
  if (fields.isInnerVisible !== undefined) {
    sets.push('is_inner_visible = ?'); params.push(fields.isInnerVisible ? 1 : 0);
  }
  if (fields.status !== undefined && fields.status !== 'wearing' && WARDROBE_STATUSES.includes(fields.status)) {
    sets.push('status = ?'); params.push(fields.status);
  }
  if (fields.etaAt !== undefined) { sets.push('eta_at = ?'); params.push(fields.etaAt ? String(fields.etaAt).slice(0, 40) : null); }
  if (sets.length) {
    sets.push('updated_at = CURRENT_TIMESTAMP');
    params.push(companionId, itemId);
    db.prepare(`UPDATE companion_wardrobe SET ${sets.join(', ')} WHERE companion_id = ? AND id = ?`).run(...params);
  }
  if (fields.status === 'wearing') {
    wearWardrobeItem(companionId, itemId);
  } else if (fields.slot !== undefined && current.status === 'wearing' && fields.status === undefined) {
    clearExcessSlotItems(db, companionId, nextSlot, itemId);
    clearWardrobeStylistNote(companionId);
  } else if (fields.status !== undefined) {
    clearWardrobeStylistNote(companionId);
  }
  return parseWardrobeRow(db.prepare('SELECT * FROM companion_wardrobe WHERE id = ?').get(itemId));
}

export function deleteWardrobeItem(companionId, itemId) {
  const changes = getDb().prepare('DELETE FROM companion_wardrobe WHERE companion_id = ? AND id = ?').run(companionId, itemId).changes;
  if (changes > 0) clearWardrobeStylistNote(companionId);
  return changes;
}

// ─── companion_wardrobe_sets（赛博朋克式自由组合套装）────────────────────────────
function inferSetTaxonomyFromItems(items = []) {
  const seasons = items.map(it => it.season_group).filter(s => WARDROBE_SEASONS.includes(s));
  const specificSeason = seasons.find(s => s !== 'all_season');
  const seasonGroup = specificSeason || 'all_season';
  const occs = items.map(it => it.occasion).filter(o => WARDROBE_OCCASIONS.includes(o));
  const occasion = occs.includes('formal') ? 'formal' : occs.includes('home') ? 'home' : 'daily';
  return { seasonGroup, occasion };
}

function hydrateWardrobeSetRow(row, itemById = null) {
  if (!row) return null;
  let rawIds = [];
  try {
    const parsed = JSON.parse(row.item_ids_json || '[]');
    if (Array.isArray(parsed)) rawIds = parsed.map(Number).filter(n => Number.isInteger(n) && n > 0);
  } catch { /* ignore */ }
  const map = itemById || new Map(listWardrobeItems(row.companion_id, { limit: 200 }).map(it => [it.id, it]));
  const items = [];
  const itemIds = [];
  for (const id of rawIds) {
    const found = map.get(id);
    if (found && !itemIds.includes(id)) {
      itemIds.push(id);
      items.push(found);
    }
  }
  const coverHero = items.find(i => i.tryon_image_path) || items.find(i => i.source_image_path) || items[0] || null;
  return {
    id: row.id,
    companion_id: row.companion_id,
    name: row.name,
    season_group: WARDROBE_SEASONS.includes(row.season_group) ? row.season_group : 'all_season',
    occasion: WARDROBE_OCCASIONS.includes(row.occasion) ? row.occasion : 'daily',
    item_ids: itemIds,
    items,
    cover_image_path: row.cover_image_path || coverHero?.tryon_image_path || coverHero?.source_image_path || null,
    cover_public_url: row.cover_public_url || coverHero?.tryon_public_url || coverHero?.source_public_url || null,
    pose_id: row.pose_id || null,
    expression_id: row.expression_id || null,
    preferred_image_profile_id: row.preferred_image_profile_id || null,
    note: row.note || '',
    created_by: row.created_by === 'self' ? 'self' : 'user',
    wear_count: Number(row.wear_count || 0),
    last_worn_at: row.last_worn_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function createWardrobeOutfitSet({
  companionId,
  name,
  seasonGroup = null,
  occasion = null,
  itemIds = [],
  coverImagePath = null,
  coverPublicUrl = null,
  poseId = null,
  expressionId = null,
  preferredImageProfileId = null,
  note = '',
  createdBy = 'user',
} = {}) {
  const db = getDb();
  const cleanIds = [...new Set((Array.isArray(itemIds) ? itemIds : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  const allItems = listWardrobeItems(companionId, { limit: 200 });
  const itemMap = new Map(allItems.map(it => [it.id, it]));
  const memberItems = cleanIds.map(id => itemMap.get(id)).filter(Boolean);
  if (!memberItems.length) return null;

  const validIds = memberItems.map(it => it.id);
  const inferred = inferSetTaxonomyFromItems(memberItems);
  const safeSeason = WARDROBE_SEASONS.includes(seasonGroup) ? seasonGroup : inferred.seasonGroup;
  const safeOccasion = WARDROBE_OCCASIONS.includes(occasion) ? occasion : inferred.occasion;
  const fallbackName = memberItems.slice(0, 3).map(it => it.name).join(' + ');
  const safeName = replaceUserWording(String(name || fallbackName || '精选套装').trim()).slice(0, 60) || '精选套装';
  const safeNote = replaceUserWording(String(note || '').trim()).slice(0, 200);
  const hero = memberItems.find(it => it.tryon_image_path) || memberItems.find(it => it.source_image_path) || memberItems[0];

  const info = db.prepare(`
    INSERT INTO companion_wardrobe_sets
      (companion_id, name, season_group, occasion, item_ids_json, cover_image_path, cover_public_url,
       pose_id, expression_id, preferred_image_profile_id, note, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    companionId,
    safeName,
    safeSeason,
    safeOccasion,
    JSON.stringify(validIds),
    coverImagePath || hero?.tryon_image_path || hero?.source_image_path || null,
    coverPublicUrl || hero?.tryon_public_url || hero?.source_public_url || null,
    poseId ? String(poseId).trim().slice(0, 80) : null,
    expressionId ? String(expressionId).trim().slice(0, 80) : null,
    preferredImageProfileId ? String(preferredImageProfileId).trim().slice(0, 80) : null,
    safeNote,
    createdBy === 'self' ? 'self' : 'user',
  );
  return getWardrobeOutfitSet(companionId, info.lastInsertRowid);
}

export function getWardrobeOutfitSet(companionId, setId) {
  const row = getDb().prepare('SELECT * FROM companion_wardrobe_sets WHERE companion_id = ? AND id = ?').get(companionId, setId);
  return hydrateWardrobeSetRow(row);
}

export function listWardrobeOutfitSets(companionId, { seasonGroup = null, occasion = null, limit = 50 } = {}) {
  const db = getDb();
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const where = ['companion_id = ?'];
  const params = [companionId];
  if (seasonGroup && WARDROBE_SEASONS.includes(seasonGroup)) {
    where.push('season_group = ?');
    params.push(seasonGroup);
  }
  if (occasion && WARDROBE_OCCASIONS.includes(occasion)) {
    where.push('occasion = ?');
    params.push(occasion);
  }
  params.push(safeLimit);
  const rows = db.prepare(`
    SELECT * FROM companion_wardrobe_sets
    WHERE ${where.join(' AND ')}
    ORDER BY wear_count DESC, updated_at DESC, id DESC
    LIMIT ?
  `).all(...params);
  if (!rows.length) return [];
  const itemMap = new Map(listWardrobeItems(companionId, { limit: 200 }).map(it => [it.id, it]));
  return rows.map(r => hydrateWardrobeSetRow(r, itemMap)).filter(Boolean);
}

export function updateWardrobeOutfitSet(companionId, setId, fields = {}) {
  const db = getDb();
  const current = db.prepare('SELECT * FROM companion_wardrobe_sets WHERE companion_id = ? AND id = ?').get(companionId, setId);
  if (!current) return null;
  const sets = [];
  const params = [];
  if (fields.name !== undefined) {
    const nm = replaceUserWording(String(fields.name || '').trim()).slice(0, 60);
    if (nm) { sets.push('name = ?'); params.push(nm); }
  }
  if (fields.seasonGroup !== undefined && WARDROBE_SEASONS.includes(fields.seasonGroup)) {
    sets.push('season_group = ?'); params.push(fields.seasonGroup);
  }
  if (fields.occasion !== undefined && WARDROBE_OCCASIONS.includes(fields.occasion)) {
    sets.push('occasion = ?'); params.push(fields.occasion);
  }
  if (Array.isArray(fields.itemIds)) {
    const cleanIds = [...new Set(fields.itemIds.map(Number).filter(n => Number.isInteger(n) && n > 0))];
    const itemMap = new Map(listWardrobeItems(companionId, { limit: 200 }).map(it => [it.id, it]));
    const validIds = cleanIds.filter(id => itemMap.has(id));
    if (validIds.length) {
      sets.push('item_ids_json = ?'); params.push(JSON.stringify(validIds));
    }
  }
  if (fields.coverImagePath !== undefined) { sets.push('cover_image_path = ?'); params.push(fields.coverImagePath ? String(fields.coverImagePath).slice(0, 300) : null); }
  if (fields.coverPublicUrl !== undefined) { sets.push('cover_public_url = ?'); params.push(fields.coverPublicUrl ? String(fields.coverPublicUrl).trim().slice(0, 500) : null); }
  if (fields.poseId !== undefined) { sets.push('pose_id = ?'); params.push(fields.poseId ? String(fields.poseId).trim().slice(0, 80) : null); }
  if (fields.expressionId !== undefined) { sets.push('expression_id = ?'); params.push(fields.expressionId ? String(fields.expressionId).trim().slice(0, 80) : null); }
  if (fields.preferredImageProfileId !== undefined) { sets.push('preferred_image_profile_id = ?'); params.push(fields.preferredImageProfileId ? String(fields.preferredImageProfileId).trim().slice(0, 80) : null); }
  if (fields.note !== undefined) { sets.push('note = ?'); params.push(replaceUserWording(String(fields.note || '').trim()).slice(0, 200)); }
  if (sets.length) {
    sets.push('updated_at = CURRENT_TIMESTAMP');
    params.push(companionId, setId);
    db.prepare(`UPDATE companion_wardrobe_sets SET ${sets.join(', ')} WHERE companion_id = ? AND id = ?`).run(...params);
  }
  return getWardrobeOutfitSet(companionId, setId);
}

export function deleteWardrobeOutfitSet(companionId, setId) {
  return getDb().prepare('DELETE FROM companion_wardrobe_sets WHERE companion_id = ? AND id = ?').run(companionId, setId).changes;
}

export function wearWardrobeOutfitSet(companionId, setId) {
  const db = getDb();
  const tx = db.transaction(() => {
    const row = db.prepare('SELECT * FROM companion_wardrobe_sets WHERE companion_id = ? AND id = ?').get(companionId, setId);
    if (!row) return null;
    const hydrated = hydrateWardrobeSetRow(row);
    if (!hydrated?.item_ids?.length) return null;

    db.prepare(`
      UPDATE companion_wardrobe
      SET status = 'owned', updated_at = CURRENT_TIMESTAMP
      WHERE companion_id = ? AND status = 'wearing'
    `).run(companionId);

    const equipStmt = db.prepare(`
      UPDATE companion_wardrobe
      SET status = 'wearing',
          wear_count = COALESCE(wear_count, 0) + 1,
          last_worn_at = CURRENT_TIMESTAMP,
          eta_at = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE companion_id = ? AND id = ?
    `);
    for (const itemId of hydrated.item_ids) {
      equipStmt.run(companionId, itemId);
    }

    db.prepare(`
      UPDATE companion_wardrobe_sets
      SET wear_count = COALESCE(wear_count, 0) + 1,
          last_worn_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE companion_id = ? AND id = ?
    `).run(companionId, setId);

    const refreshedSet = getWardrobeOutfitSet(companionId, setId);
    return { set: refreshedSet, items: refreshedSet?.items || [] };
  });
  const worn = tx();
  if (worn) clearWardrobeStylistNote(companionId);
  return worn;
}

// ─── custom_pose_library & custom_outfit_presets（自定义图文姿势/服装灵感库）─────
function parseCustomPoseRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    emoji: row.kind === 'couple' ? '💑' : '📸',
    label: row.label,
    tag: row.tag || '收藏参考',
    framingLabel: row.framing_label || '实图姿势',
    descZh: row.desc_zh || '',
    shotMode: row.shot_mode || 'MIRROR_SELFIE',
    posePrompt: row.pose_prompt,
    expressionPrompt: row.expression_prompt || '',
    imageRef: row.image_ref,
    publicUrl: row.public_url || null,
    isCustom: true,
    created_at: row.created_at,
  };
}

export function createCustomPose(data = {}) {
  const id = String(data.id || `cpose_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  const kind = data.kind === 'couple' ? 'couple' : 'solo';
  getDb().prepare(`
    INSERT INTO custom_pose_library
      (id, kind, label, tag, framing_label, desc_zh, shot_mode, pose_prompt, expression_prompt, image_ref, public_url)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    kind,
    String(data.label || '自定义姿势').trim().slice(0, 24),
    String(data.tag || '收藏参考').trim().slice(0, 16),
    String(data.framingLabel || '实图姿势').trim().slice(0, 16),
    String(data.descZh || '').trim().slice(0, 120),
    String(data.shotMode || 'MIRROR_SELFIE').trim().slice(0, 32),
    String(data.posePrompt || 'natural pose matching the pose reference image').trim().slice(0, 400),
    String(data.expressionPrompt || '').trim().slice(0, 200),
    String(data.imageRef || '').trim(),
    data.publicUrl ? String(data.publicUrl).trim() : null,
  );
  return parseCustomPoseRow(getDb().prepare('SELECT * FROM custom_pose_library WHERE id = ?').get(id));
}

export function listCustomPoses(kind = null) {
  const db = getDb();
  const rows = kind === 'solo' || kind === 'couple'
    ? db.prepare('SELECT * FROM custom_pose_library WHERE kind = ? ORDER BY created_at DESC, rowid DESC').all(kind)
    : db.prepare('SELECT * FROM custom_pose_library ORDER BY created_at DESC, rowid DESC').all();
  return rows.map(parseCustomPoseRow);
}

export function getCustomPoseById(poseId) {
  if (!poseId) return null;
  return parseCustomPoseRow(getDb().prepare('SELECT * FROM custom_pose_library WHERE id = ?').get(String(poseId)));
}

export function deleteCustomPose(poseId) {
  const existing = getCustomPoseById(poseId);
  if (!existing) return null;
  getDb().prepare('DELETE FROM custom_pose_library WHERE id = ?').run(existing.id);
  return existing;
}

// ─── custom_expression_library（PoseWear 3D 素模表情库 + 自定义表情参考）─────
function parseCustomExpressionRow(row) {
  if (!row) return null;
  const emotion = row.emotion || '开心';
  const intensity = row.intensity || '';
  return {
    id: row.id,
    emotion,
    emotionEn: row.emotion_en || '',
    intensity,
    intensityEn: row.intensity_en || '',
    emoji: '😊',
    label: row.label,
    tag: intensity ? `${emotion} · ${intensity}` : emotion,
    framingLabel: intensity || emotion,
    descZh: row.desc_zh || '',
    expressionPrompt: row.expression_prompt,
    imageRef: row.image_ref,
    publicUrl: row.public_url || null,
    blendshapeCode: row.blendshape_code || '',
    isCustom: true,
    created_at: row.created_at,
  };
}

export function createCustomExpression(data = {}) {
  const id = String(data.id || `cexpr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  getDb().prepare(`
    INSERT INTO custom_expression_library
      (id, emotion, emotion_en, intensity, intensity_en, label, desc_zh, expression_prompt, image_ref, public_url, blendshape_code)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    String(data.emotion || '自定义').trim().slice(0, 16),
    String(data.emotionEn || '').trim().slice(0, 24),
    String(data.intensity || '').trim().slice(0, 16),
    String(data.intensityEn || '').trim().slice(0, 24),
    String(data.label || '自定义表情').trim().slice(0, 24),
    String(data.descZh || '').trim().slice(0, 140),
    String(data.expressionPrompt || 'expressive facial expression matching the expression reference image').trim().slice(0, 320),
    String(data.imageRef || '').trim(),
    data.publicUrl ? String(data.publicUrl).trim() : null,
    String(data.blendshapeCode || '').trim().slice(0, 240),
  );
  return parseCustomExpressionRow(getDb().prepare('SELECT * FROM custom_expression_library WHERE id = ?').get(id));
}

export function upsertCustomExpression(data = {}) {
  const id = String(data.id || '').trim();
  if (!id) return createCustomExpression(data);
  getDb().prepare(`
    INSERT INTO custom_expression_library
      (id, emotion, emotion_en, intensity, intensity_en, label, desc_zh, expression_prompt, image_ref, public_url, blendshape_code)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      emotion = excluded.emotion,
      emotion_en = excluded.emotion_en,
      intensity = excluded.intensity,
      intensity_en = excluded.intensity_en,
      label = excluded.label,
      desc_zh = excluded.desc_zh,
      expression_prompt = excluded.expression_prompt,
      image_ref = excluded.image_ref,
      public_url = excluded.public_url,
      blendshape_code = excluded.blendshape_code
  `).run(
    id,
    String(data.emotion || '开心').trim().slice(0, 16),
    String(data.emotionEn || '').trim().slice(0, 24),
    String(data.intensity || '').trim().slice(0, 16),
    String(data.intensityEn || '').trim().slice(0, 24),
    String(data.label || '自然表情').trim().slice(0, 24),
    String(data.descZh || '').trim().slice(0, 140),
    String(data.expressionPrompt || 'natural expressive facial expression').trim().slice(0, 320),
    String(data.imageRef || '').trim(),
    data.publicUrl ? String(data.publicUrl).trim() : null,
    String(data.blendshapeCode || '').trim().slice(0, 240),
  );
  return parseCustomExpressionRow(getDb().prepare('SELECT * FROM custom_expression_library WHERE id = ?').get(id));
}

export function listCustomExpressions(emotion = null) {
  const db = getDb();
  const rows = emotion
    ? db.prepare('SELECT * FROM custom_expression_library WHERE emotion = ? ORDER BY created_at DESC, rowid DESC').all(String(emotion))
    : db.prepare('SELECT * FROM custom_expression_library ORDER BY created_at DESC, rowid DESC').all();
  return rows.map(parseCustomExpressionRow);
}

export function getCustomExpressionById(expressionId) {
  if (!expressionId) return null;
  return parseCustomExpressionRow(getDb().prepare('SELECT * FROM custom_expression_library WHERE id = ?').get(String(expressionId)));
}

export function deleteCustomExpression(expressionId) {
  const existing = getCustomExpressionById(expressionId);
  if (!existing) return null;
  getDb().prepare('DELETE FROM custom_expression_library WHERE id = ?').run(existing.id);
  return existing;
}

function parseCustomOutfitPresetRow(row) {
  if (!row) return null;
  let styleTags = [];
  try {
    const arr = JSON.parse(row.style_tags || '[]');
    if (Array.isArray(arr)) styleTags = arr;
  } catch { /* ignore */ }
  const slotEmoji = {
    full_outfit: '✨',
    headwear: '🎩', hair_acc: '🎀', eyewear: '🕶️', earrings: '✨',
    inner_top: '🩱', top: '👚', outerwear: '🧥',
    inner_bottom: '🩲', safety_shorts: '🩳', bottom: '👖', dress: '👗',
    tights: '🦵', socks: '🧦', shoes: '👟',
    neckwear: '🧣', hand_acc: '🧤', bag: '👜', accessory: '🎀',
  };
  return {
    id: row.id,
    slot: row.slot,
    category: row.category,
    name: row.name,
    color: row.color || '',
    material: row.material || '',
    styleTags,
    descZh: row.desc_zh || '',
    visualPrompt: row.visual_prompt,
    swatch: row.swatch || '#F5D8E6',
    emoji: slotEmoji[row.slot] || '👗',
    imageRef: row.image_ref,
    publicUrl: row.public_url || null,
    extractedMode: row.extracted_mode || 'raw',
    isCustom: true,
    created_at: row.created_at,
  };
}

export function createCustomOutfitPreset(data = {}) {
  const id = String(data.id || `coutfit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  const slot = resolveWardrobeSlotInput(data.slot, {
    name: data.name,
    category: data.category,
    visualPrompt: data.visualPrompt,
  });
  const tags = Array.isArray(data.styleTags)
    ? data.styleTags.map(t => String(t || '').trim()).filter(Boolean).slice(0, 6)
    : [];
  getDb().prepare(`
    INSERT INTO custom_outfit_presets
      (id, slot, category, name, color, material, style_tags, desc_zh, visual_prompt, swatch, image_ref, public_url, extracted_mode)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    slot,
    String(data.category || '穿搭').trim().slice(0, 16),
    String(data.name || '精选单品').trim().slice(0, 48),
    String(data.color || '').trim().slice(0, 20),
    String(data.material || '').trim().slice(0, 20),
    JSON.stringify(tags),
    String(data.descZh || '').trim().slice(0, 120),
    String(data.visualPrompt || data.name || 'casual fashion item').trim().slice(0, 400),
    String(data.swatch || '#F5D8E6').trim().slice(0, 16),
    String(data.imageRef || '').trim(),
    data.publicUrl ? String(data.publicUrl).trim() : null,
    data.extractedMode === 'flatlay' ? 'flatlay' : 'raw',
  );
  return parseCustomOutfitPresetRow(getDb().prepare('SELECT * FROM custom_outfit_presets WHERE id = ?').get(id));
}

export function listCustomOutfitPresets(slot = null) {
  const db = getDb();
  const rows = slot === 'bottom_or_dress'
    ? db.prepare("SELECT * FROM custom_outfit_presets WHERE slot IN ('bottom', 'dress') ORDER BY created_at DESC, rowid DESC").all()
    : slot && WARDROBE_SLOTS.includes(slot)
      ? db.prepare('SELECT * FROM custom_outfit_presets WHERE slot = ? ORDER BY created_at DESC, rowid DESC').all(slot)
      : db.prepare('SELECT * FROM custom_outfit_presets ORDER BY created_at DESC, rowid DESC').all();
  return rows.map(parseCustomOutfitPresetRow);
}

export function getCustomOutfitPresetById(presetId) {
  if (!presetId) return null;
  return parseCustomOutfitPresetRow(getDb().prepare('SELECT * FROM custom_outfit_presets WHERE id = ?').get(String(presetId)));
}

export function deleteCustomOutfitPreset(presetId) {
  const existing = getCustomOutfitPresetById(presetId);
  if (!existing) return null;
  getDb().prepare('DELETE FROM custom_outfit_presets WHERE id = ?').run(existing.id);
  return existing;
}

export function listDueWardrobeDeliveries(nowIso = new Date().toISOString().replace('T', ' ').slice(0, 19), limit = 10) {
  const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 50);
  return getDb().prepare(`
    SELECT w.*, c.name AS companion_name, c.user_id, c.chat_mode_active, c.current_scene,
           wa.wechat_user_id, wa.bot_id
    FROM companion_wardrobe w
    JOIN companions c ON c.id = w.companion_id
    LEFT JOIN users u ON u.id = c.user_id
    LEFT JOIN wechat_accounts wa ON wa.wechat_user_id = u.wechat_user_id AND wa.is_active = 1
    WHERE w.status = 'in_transit'
      AND w.eta_at IS NOT NULL
      AND datetime(w.eta_at) <= datetime(?)
    ORDER BY w.eta_at ASC, w.id ASC
    LIMIT ?
  `).all(nowIso, safeLimit).map(parseWardrobeRow);
}

// ─── companion_date_sessions（约会剧场会话）────────────────────────────────────
export const DATE_ACTIVITY_TYPES = new Set(['shopping', 'dining', 'walk', 'movie', 'custom']);
export const DATE_SESSION_STATUSES = new Set(['active', 'settled', 'abandoned']);

function parseDateSessionRow(row) {
  if (!row) return null;
  const parseArr = (raw) => {
    try {
      const v = JSON.parse(raw || '[]');
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  };
  return {
    ...row,
    outfit_snapshot: parseArr(row.outfit_snapshot),
    photo_paths: parseArr(row.photo_paths),
    resolved_loops: parseArr(row.resolved_loops),
  };
}

export function createDateSession(companionId, data = {}) {
  const db = getDb();
  const title = String(data.title || '一起出去玩').trim().slice(0, 60) || '一起出去玩';
  const activityType = DATE_ACTIVITY_TYPES.has(data.activity_type) ? data.activity_type : 'custom';
  const scene = String(data.scene || title).trim().slice(0, 60) || title;
  const outfitSnapshot = Array.isArray(data.outfit_snapshot) ? data.outfit_snapshot.slice(0, 6) : [];
  const notes = String(data.notes || '').trim().slice(0, 400);
  const nowIso = data.started_at || new Date().toISOString();

  return db.transaction(() => {
    // 同一伴侣同一时刻最多只保留 1 场 active 约会
    db.prepare(`
      UPDATE companion_date_sessions
      SET status = 'abandoned', ended_at = COALESCE(ended_at, ?), updated_at = ?
      WHERE companion_id = ? AND status = 'active'
    `).run(nowIso, nowIso, companionId);

    const info = db.prepare(`
      INSERT INTO companion_date_sessions
        (companion_id, title, activity_type, scene, status, outfit_snapshot, notes, photo_paths, resolved_loops, started_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', ?, ?, '[]', '[]', ?, ?)
    `).run(
      companionId,
      title,
      activityType,
      scene,
      JSON.stringify(outfitSnapshot),
      notes,
      nowIso,
      nowIso,
    );
    return parseDateSessionRow(db.prepare('SELECT * FROM companion_date_sessions WHERE id = ?').get(info.lastInsertRowid));
  })();
}

export function getDateSessionById(companionId, sessionId) {
  const row = getDb().prepare(
    'SELECT * FROM companion_date_sessions WHERE companion_id = ? AND id = ?'
  ).get(companionId, sessionId);
  return parseDateSessionRow(row);
}

export function getActiveDateSession(companionId) {
  const row = getDb().prepare(`
    SELECT * FROM companion_date_sessions
    WHERE companion_id = ? AND status = 'active'
    ORDER BY id DESC LIMIT 1
  `).get(companionId);
  return parseDateSessionRow(row);
}

export function listDateSessions(companionId, { limit = 10 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 50);
  return getDb().prepare(`
    SELECT * FROM companion_date_sessions
    WHERE companion_id = ?
    ORDER BY id DESC LIMIT ?
  `).all(companionId, safeLimit).map(parseDateSessionRow);
}

export function touchDateSession(companionId, sessionId, { notes = undefined, nowIso = new Date().toISOString() } = {}) {
  const db = getDb();
  if (notes !== undefined) {
    db.prepare(`
      UPDATE companion_date_sessions
      SET notes = ?, updated_at = ?
      WHERE companion_id = ? AND id = ?
    `).run(String(notes || '').slice(0, 400), nowIso, companionId, sessionId);
  } else {
    db.prepare(`
      UPDATE companion_date_sessions
      SET updated_at = ?
      WHERE companion_id = ? AND id = ?
    `).run(nowIso, companionId, sessionId);
  }
  return getDateSessionById(companionId, sessionId);
}

export function appendDateSessionPhoto(companionId, sessionId, photoRelPath) {
  const row = getDateSessionById(companionId, sessionId);
  if (!row || !photoRelPath) return row;
  const photos = [...row.photo_paths, String(photoRelPath).slice(0, 260)].slice(-12);
  const nowIso = new Date().toISOString();
  getDb().prepare(`
    UPDATE companion_date_sessions
    SET photo_paths = ?, updated_at = ?
    WHERE companion_id = ? AND id = ?
  `).run(JSON.stringify(photos), nowIso, companionId, sessionId);
  return getDateSessionById(companionId, sessionId);
}

export function settleDateSessionRow(companionId, sessionId, {
  status = 'settled',
  notes = '',
  resolvedLoops = [],
  nowIso = new Date().toISOString(),
  endedAtIso = null,
} = {}) {
  const safeStatus = DATE_SESSION_STATUSES.has(status) ? status : 'settled';
  const safeLoops = Array.isArray(resolvedLoops) ? resolvedLoops.map(s => String(s).slice(0, 80)).slice(0, 10) : [];
  getDb().prepare(`
    UPDATE companion_date_sessions
    SET status = ?, notes = ?, resolved_loops = ?, ended_at = ?, updated_at = ?
    WHERE companion_id = ? AND id = ?
  `).run(
    safeStatus,
    String(notes || '').slice(0, 400),
    JSON.stringify(safeLoops),
    endedAtIso || nowIso,
    nowIso,
    companionId,
    sessionId,
  );
  return getDateSessionById(companionId, sessionId);
}

// ─── reminders ───────────────────────────────────────────────────────────────
const REMINDER_TYPES = new Set(['birthday', 'anniversary', 'holiday', 'custom']);
const REPEAT_RULES = new Set(['once', 'yearly']);

function normalizeReminder(row) {
  if (!row) return null;
  return {
    ...row,
    enabled: !!row.enabled,
  };
}

function buildReminderFields(data, { partial = false } = {}) {
  const fields = {};

  if (!partial || data.title !== undefined) {
    const title = String(data.title || '').trim();
    if (!title) throw Object.assign(new Error('缺少 title'), { code: 'VALIDATION' });
    fields.title = title.slice(0, 100);
  }

  if (!partial || data.reminder_type !== undefined) {
    const type = String(data.reminder_type || '').trim();
    if (!REMINDER_TYPES.has(type)) {
      throw Object.assign(new Error('reminder_type 必须是：birthday/anniversary/holiday/custom'), { code: 'VALIDATION' });
    }
    fields.reminder_type = type;
  }

  if (!partial || data.date !== undefined) {
    const date = typeof data.date === 'string' ? data.date.trim() : data.date;
    if (!isValidCalendarYmd(date)) {
      throw Object.assign(new Error('date 必须是 YYYY-MM-DD'), { code: 'VALIDATION' });
    }
    fields.date = date;
  }

  if (!partial || data.source_kind !== undefined) {
    const source = data.source_kind === undefined ? 'user' : data.source_kind;
    if (!['user', 'system_milestone'].includes(source)) {
      throw Object.assign(new Error('source_kind 必须是 user/system_milestone'), { code: 'VALIDATION' });
    }
    fields.source_kind = source;
  }

  if (!partial || data.repeat_rule !== undefined) {
    const rule = String(data.repeat_rule || 'once').trim();
    if (!REPEAT_RULES.has(rule)) {
      throw Object.assign(new Error('repeat_rule 必须是：once/yearly'), { code: 'VALIDATION' });
    }
    fields.repeat_rule = rule;
  }

  if (data.message_template !== undefined) {
    fields.message_template = data.message_template == null ? null : String(data.message_template).slice(0, 1000);
  } else if (!partial) {
    fields.message_template = null;
  }

  if (data.enabled !== undefined) fields.enabled = data.enabled ? 1 : 0;
  else if (!partial) fields.enabled = 1;

  if (data.last_triggered_at !== undefined) {
    fields.last_triggered_at = data.last_triggered_at == null ? null : String(data.last_triggered_at);
  }

  return fields;
}

export function createReminder(companionId, data) {
  const db = getDb();
  const fields = buildReminderFields(data);
  const cols = Object.keys(fields);
  const vals = Object.values(fields);
  const info = db.prepare(`
    INSERT INTO companion_reminders (companion_id, ${cols.join(', ')})
    VALUES (?, ${cols.map(() => '?').join(', ')})
  `).run(companionId, ...vals);
  return getReminderById(companionId, info.lastInsertRowid);
}

export function getReminderById(companionId, reminderId) {
  const db = getDb();
  return normalizeReminder(db.prepare(`
    SELECT * FROM companion_reminders
    WHERE companion_id = ? AND id = ?
  `).get(companionId, reminderId));
}

export function getReminders(companionId, limit = 100) {
  const db = getDb();
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 300);
  return db.prepare(`
    SELECT * FROM companion_reminders
    WHERE companion_id = ?
    ORDER BY enabled DESC, date ASC, id DESC
    LIMIT ?
  `).all(companionId, safeLimit).map(normalizeReminder);
}

export function updateReminder(companionId, reminderId, data) {
  const db = getDb();
  const existing = getReminderById(companionId, reminderId);
  if (!existing) {
    const error = new Error('reminder 不存在');
    error.code = 'NOT_FOUND';
    throw error;
  }
  const fields = buildReminderFields(data, { partial: true });
  if (Object.keys(fields).length === 0) return existing;

  const rescheduled = fields.date !== undefined && fields.date !== existing.date;
  const reenabled = fields.enabled === 1 && !existing.enabled
    && (fields.repeat_rule ?? existing.repeat_rule) === 'once'
    && (fields.date ?? existing.date) >= shanghaiDateKey();
  if ((rescheduled || reenabled) && data.last_triggered_at === undefined) fields.last_triggered_at = null;

  const sets = Object.keys(fields).map(k => k + ' = ?');
  const changed = ['title', 'reminder_type', 'date', 'repeat_rule', 'message_template', 'enabled']
    .some(k => k in fields && fields[k] !== (k === 'enabled' ? Number(existing.enabled) : existing[k]));
  if (changed) sets.push('version = COALESCE(version, 1) + 1');
  db.prepare(`
    UPDATE companion_reminders
    SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP
    WHERE companion_id = ? AND id = ?
  `).run(...Object.values(fields), companionId, reminderId);
  return getReminderById(companionId, reminderId);
}

export function deleteReminder(companionId, reminderId) {
  const db = getDb();
  const info = db.prepare(`
    DELETE FROM companion_reminders
    WHERE companion_id = ? AND id = ?
  `).run(companionId, reminderId);
  return info.changes;
}

function sameDay(ts, ymd) {
  const day = reminderTriggeredDateKey(ts);
  return day ? day === ymd : (typeof ts === 'string' && ts.slice(0, 10) === ymd);
}

function isReminderDue(reminder, today = shanghaiDateKey()) {
  if (!reminder?.enabled || sameDay(reminder.last_triggered_at, today)) return false;
  if (reminder.repeat_rule === 'yearly') {
    if (today < reminder.date) return false;
    const md = reminder.date.slice(5);
    if (md === '02-29' && !isLeapYear(Number(today.slice(0, 4)))) return today.slice(5) === '02-28';
    return md === today.slice(5);
  }
  return !reminder.last_triggered_at && reminder.date === today;
}

export function getDueReminders(companionId, today = shanghaiDateKey()) {
  const list = getReminders(companionId, 300);
  return list.filter(r => isReminderDue(r, today));
}

// ─── Reminder 主动推送支持 ─────────────────────────────────────────────────────
// 提醒表早就存在，但此前只查不推、也从不标记 last_triggered_at（导致去重失效）。
// 这里补上：标记已触发 + 自动登记关系纪念日（认识100天 / 在一起一周年）。
function reminderTriggeredDateKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  // Legacy values paired a Shanghai date with a UTC clock.
  const legacy = /^(\d{4}-\d{2}-\d{2})(?: ([01]\d|2[0-3]):[0-5]\d:[0-5]\d)?$/.exec(trimmed);
  if (legacy) return isValidCalendarYmd(legacy[1]) ? legacy[1] : null;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const ms = parseDbTimestampMs(trimmed);
    return Number.isFinite(ms) ? shanghaiDateKey(new Date(ms)) : null;
  }
  return null;
}

function migrateReminderPush() {
  addColIfMissing('companion_reminders', 'version', 'INTEGER NOT NULL DEFAULT 1');
  addColIfMissing('companion_reminders', 'source_kind', "TEXT NOT NULL DEFAULT 'user'");
  const todayKey = shanghaiDateKey();
  db.prepare(`UPDATE companion_reminders SET source_kind = 'system_milestone'
    WHERE reminder_type = 'anniversary' AND repeat_rule = 'once' AND source_kind = 'user'
      AND title IN ('认识 100 天 💕', '在一起一周年 🎉')`).run();
  const ambiguousIds = new Set();
  const resetConfirmation = db.prepare(`UPDATE companion_reminders
    SET last_triggered_at = NULL, version = COALESCE(version, 1) + 1, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND repeat_rule = 'once' AND enabled = 1 AND last_triggered_at IS NOT NULL`);
  for (const row of db.prepare(`SELECT id, date, last_triggered_at, source_kind FROM companion_reminders
    WHERE repeat_rule = 'once' AND enabled = 1 AND last_triggered_at IS NOT NULL AND date >= ?`).all(todayKey)) {
    const triggeredDay = reminderTriggeredDateKey(row.last_triggered_at);
    if (row.source_kind !== 'system_milestone' && triggeredDay && triggeredDay <= todayKey && row.date > triggeredDay) {
      resetConfirmation.run(row.id);
    } else if (row.date > todayKey || !triggeredDay) {
      ambiguousIds.add(row.id);
      console.warn(`[Reminder] future once requires manual review id=${row.id} date=${row.date} last_triggered_at=${row.last_triggered_at} source_kind=${row.source_kind}`);
    }
  }
  db.prepare(`UPDATE companion_reminders SET enabled = 0
    WHERE repeat_rule = 'once' AND enabled = 1 AND (
      (last_triggered_at IS NOT NULL AND date <= ?) OR (source_kind = 'system_milestone' AND date < ?)
    ) AND id NOT IN (SELECT value FROM json_each(?))`).run(todayKey, todayKey, JSON.stringify([...ambiguousIds]));

  // 防止 ensureRelationshipReminders 在用户删除自动提醒后反复重建。
  addColIfMissing('companions', 'relationship_reminders_seeded', 'INTEGER DEFAULT 0');
}

// ─── Proactive Daily Target ─────────────────────────────────────────────────
// v1.3.3: 替代 v1.3.2 的 free/pro 三段式频率。开源版让用户直接拖动 0-30 整数。
// v1.13.x：新库默认 4（原 10 偏高，线上数据显示多数用户嫌多直接一刀关掉整个功能）。
// 已建库的列默认值改不动，老库的新用户实际值靠 createCompanion 显式给 4 兜底；
// 这里改的是「全新部署」的 schema 默认，两边保持一致。
function migrateProactiveDailyTarget() {
  addColIfMissing('companions', 'proactive_daily_target', 'INTEGER DEFAULT 4');
  // v1.16.x: 未回连发计数（读空气刹车）—— AI 每发一条主动消息 +1、用户回消息清零；
  // 连发到阈值 shouldBackoffProactive 就闭嘴，防"用户不回还自说自话轰炸"。
  addColIfMissing('companions', 'proactive_unanswered', 'INTEGER DEFAULT 0');
}

// v1.5: 沉默陪伴模式
// silent_mode=1 时她不再主动发消息（覆盖 proactive_enabled / proactive_daily_target）；
// dashboard 角落显示一个呼吸光点表示"她还在"。用户主动发她依然会回复。
function migrateSilentMode() {
  addColIfMissing('companions', 'silent_mode', 'INTEGER DEFAULT 0');
}

// v1.5.2: 主动消息发送时间持久化 — 防进程重启后重复发送
// 每发一条主动消息记录到 companions.last_proactive_sent_at，
// 下次发送前 hard 检查"30 分钟内不重复"，重启也生效。
function migrateProactiveLastSent() {
  addColIfMissing('companions', 'last_proactive_sent_at', 'INTEGER');
  addColIfMissing('companions', 'last_proactive_kind', 'TEXT');
}

export function recordProactiveSentTimestamp(companionId, kind) {
  const now = Math.floor(Date.now() / 1000);
  getDb().prepare(`
    UPDATE companions
    SET last_proactive_sent_at = ?, last_proactive_kind = ?
    WHERE id = ?
  `).run(now, kind || null, companionId);
}

export function getProactiveLastSent(companionId) {
  const row = getDb().prepare(`
    SELECT last_proactive_sent_at, last_proactive_kind FROM companions WHERE id = ?
  `).get(companionId);
  return row ? { lastAt: row.last_proactive_sent_at || 0, lastKind: row.last_proactive_kind || null } : { lastAt: 0, lastKind: null };
}

// v1.16.x: 标记本离开周期已发过「窗口将关·临门一脚」（unix 秒）。
export function markWindowLastCallSent(companionId) {
  const now = Math.floor(Date.now() / 1000);
  getDb().prepare(`UPDATE companions SET last_lastcall_at = ? WHERE id = ?`).run(now, companionId);
}

// v1.16.x: 未回连发计数（读空气刹车）。AI 每发一条主动消息 +1；用户一回消息清零。
export function bumpProactiveUnanswered(companionId) {
  getDb().prepare(`UPDATE companions SET proactive_unanswered = COALESCE(proactive_unanswered,0) + 1 WHERE id = ?`).run(companionId);
}
export function clearProactiveUnanswered(companionId) {
  getDb().prepare(`UPDATE companions SET proactive_unanswered = 0 WHERE id = ?`).run(companionId);
}

// v1.4.0 Sprint 1: 主动发语音功能字段。
// voice_reply_enabled = 0 表示默认关，用户在 dashboard 手动开启才生效。
// voice_id 留空则用 provider 默认音色（见 src/providers/tts.mjs::REGISTRY）。
// voice_speed 早就在 companions 表的 schema 里（DEFAULT 1.0），不重复添加。
function migrateVoiceReply() {
  addColIfMissing('companions', 'voice_reply_enabled', 'INTEGER DEFAULT 0');
  addColIfMissing('companions', 'voice_id', 'TEXT');

  // v1.4.0 Sprint 2: 每日 TTS 用量上限保护。
  // 每天每个 companion 累计字符到 VOICE_DAILY_CHAR_LIMIT 后剩余主动消息回退文本。
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_voice_usage (
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      date_key TEXT NOT NULL,
      char_count INTEGER NOT NULL DEFAULT 0,
      send_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (companion_id, date_key)
    );
    CREATE INDEX IF NOT EXISTS idx_voice_usage_date
      ON companion_voice_usage(date_key);
  `);
}

// v1.4.0 hotfix: iLink context_token 持久化缓存。
// 之前 src/ilink.mjs 的 lastContextTokenByPair 仅存内存 Map，进程一重启 / 任何独立
// 脚本都拿不到，导致主动语音消息没 context 被 iLink 静默丢弃。
// 现在改为内存 Map + SQLite 双写：write 时落表，read miss 时回表恢复到内存。
function migrateContextTokenCache() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ilink_context_tokens (
      bot_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      token TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (bot_id, user_id)
    );
  `);
}

export function persistContextToken(botId, userId, token) {
  if (!botId || !userId || !token) return;
  const db = getDb();
  db.prepare(`
    INSERT INTO ilink_context_tokens (bot_id, user_id, token, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(bot_id, user_id) DO UPDATE SET
      token = excluded.token,
      updated_at = excluded.updated_at
  `).run(botId, userId, token, Date.now());
}

export function getPersistedContextTokenStatus(botId, userId, maxAgeMs = 24 * 60 * 60 * 1000) {
  const closed = { open: false, updatedAt: null, expiresAt: null };
  if (!botId || !userId) return closed;
  const row = getDb().prepare(
    'SELECT updated_at FROM ilink_context_tokens WHERE bot_id = ? AND user_id = ?'
  ).get(botId, userId);
  if (!Number.isFinite(row?.updated_at)) return closed;
  const expiresMs = row.updated_at + maxAgeMs;
  const open = Date.now() - row.updated_at <= maxAgeMs;
  return { open, updatedAt: row.updated_at, expiresAt: new Date(expiresMs).toISOString() };
}

export function loadPersistedContextToken(botId, userId, maxAgeMs = 24 * 60 * 60 * 1000) {
  if (!botId || !userId) return null;
  const db = getDb();
  const row = db.prepare(`
    SELECT token, updated_at FROM ilink_context_tokens
    WHERE bot_id = ? AND user_id = ?
  `).get(botId, userId);
  if (!row) return null;
  if (Date.now() - row.updated_at > maxAgeMs) return null;
  return row.token;
}

// ─── companion_daily_thoughts (v1.4.1) ────────────────────────────────────────
// 每天一句"她今天想对你说的话"。由 src/thoughts.mjs 在 02:30 cron 生成（紧跟反思/日记），
// dashboard 顶部「她今天想你」卡显示，可点 🔊 朗读。每天每个 companion 一条（UNIQUE）。
function migrateDailyThoughts() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_daily_thoughts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      date_key TEXT NOT NULL,
      content TEXT NOT NULL,
      missing_level INTEGER DEFAULT 0,
      mood TEXT,
      generated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(companion_id, date_key)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_thoughts_companion_date
      ON companion_daily_thoughts(companion_id, date_key DESC);
  `);
}

export function upsertDailyThought({ companionId, dateKey, content, missingLevel = 0, mood = null }) {
  const db = getDb();
  db.prepare(`
    INSERT INTO companion_daily_thoughts (companion_id, date_key, content, missing_level, mood, generated_at)
    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(companion_id, date_key) DO UPDATE SET
      content = excluded.content,
      missing_level = excluded.missing_level,
      mood = excluded.mood,
      generated_at = CURRENT_TIMESTAMP
  `).run(companionId, dateKey, String(content).slice(0, 500), missingLevel, mood);
  return db.prepare('SELECT * FROM companion_daily_thoughts WHERE companion_id = ? AND date_key = ?')
    .get(companionId, dateKey);
}

export function getDailyThought(companionId, dateKey) {
  const db = getDb();
  return db.prepare(`
    SELECT id, date_key, content, missing_level, mood, generated_at
    FROM companion_daily_thoughts
    WHERE companion_id = ? AND date_key = ?
  `).get(companionId, dateKey) || null;
}

export function getRecentDailyThoughts(companionId, limit = 7) {
  const db = getDb();
  const n = Math.min(Math.max(Number(limit) || 7, 1), 30);
  return db.prepare(`
    SELECT id, date_key, content, missing_level, mood, generated_at
    FROM companion_daily_thoughts
    WHERE companion_id = ?
    ORDER BY date_key DESC LIMIT ?
  `).all(companionId, n);
}

// ─── voice usage 存取（v1.4.0 Sprint 2）─────────────────────────────────────
export function recordVoiceUsage(companionId, dateKey, charCount) {
  const db = getDb();
  const n = Math.max(0, Math.floor(Number(charCount) || 0));
  db.prepare(`
    INSERT INTO companion_voice_usage (companion_id, date_key, char_count, send_count, updated_at)
    VALUES (?, ?, ?, 1, CURRENT_TIMESTAMP)
    ON CONFLICT(companion_id, date_key) DO UPDATE SET
      char_count = char_count + excluded.char_count,
      send_count = send_count + 1,
      updated_at = CURRENT_TIMESTAMP
  `).run(companionId, dateKey, n);
}

export function getVoiceUsageToday(companionId, dateKey) {
  const db = getDb();
  const row = db.prepare(`
    SELECT char_count, send_count FROM companion_voice_usage
    WHERE companion_id = ? AND date_key = ?
  `).get(companionId, dateKey);
  return row || { char_count: 0, send_count: 0 };
}

export function markRemindersTriggered(companionId, items, dateKey = shanghaiDateKey()) {
  if (!Array.isArray(items) || !items.length) return 0;
  const db = getDb();
  const p = shanghaiParts();
  const pad2 = n => String(n).padStart(2, '0');
  const ts = `${dateKey}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}+08:00`;
  const sql = `
    UPDATE companion_reminders
    SET last_triggered_at = ?, enabled = CASE WHEN repeat_rule = 'once' THEN 0 ELSE enabled END,
        version = COALESCE(version, 1) + 1, updated_at = CURRENT_TIMESTAMP
    WHERE companion_id = ? AND id = ? AND enabled = 1
      AND ((repeat_rule = 'once' AND last_triggered_at IS NULL)
        OR (repeat_rule = 'yearly' AND (last_triggered_at IS NULL OR substr(last_triggered_at, 1, 10) != ?)))`;
  const guarded = db.prepare(sql + ' AND date = ? AND COALESCE(version, 1) = ?');
  const legacy = db.prepare(sql);
  return db.transaction(() => {
    let changes = 0;
    for (const item of items) {
      const info = typeof item === 'number'
        ? legacy.run(ts, companionId, item, dateKey)
        : guarded.run(ts, companionId, item.id, dateKey, item.date, item.version);
      changes += info.changes;
    }
    return changes;
  })();
}

// 第一次见到某个 companion 时，自动登记两条关系里程碑提醒（用户可在提醒页编辑/删除/关闭）。
// 用 once + 未来具体日期，避免 yearly 规则在"创建当天"误触发（yearly 只比对 MM-DD）。
export function ensureRelationshipReminders(companion) {
  if (!companion || companion.relationship_reminders_seeded) return false;
  const db = getDb();
  const markSeeded = () => db.prepare('UPDATE companions SET relationship_reminders_seeded = 1 WHERE id = ?').run(companion.id);

  const createdMs = parseDbTimestampMs(companion.created_at);
  if (!Number.isFinite(createdMs)) { markSeeded(); return false; }
  const createdKey = shanghaiDateKey(new Date(createdMs));
  const todayKey = shanghaiDateKey();
  const day100 = addDaysShanghai(createdKey, 100);
  const year1 = addCalendarYearShanghai(createdKey);
  const rows = [
    { title: '认识 100 天 💕', reminder_type: 'anniversary', date: day100, repeat_rule: 'once', message_template: '今天是我们认识 100 天的日子～' },
    { title: '在一起一周年 🎉', reminder_type: 'anniversary', date: year1,  repeat_rule: 'once', message_template: '今天是我们认识满一年的纪念日～' },
  ];
  const tx = db.transaction(() => {
    for (const row of rows) {
      if (row.date >= todayKey) createReminder(companion.id, { ...row, source_kind: 'system_milestone' });
    }
    markSeeded();
  });
  tx();
  return true;
}

// ─── user_profiles ────────────────────────────────────────────────────────────
const PROFILE_JSON_FIELDS = ['user_hobbies', 'important_dates'];

function parseProfileRow(row) {
  if (!row) return null;
  return {
    ...row,
    user_hobbies:    parseJson(row.user_hobbies, []),
    important_dates: parseJson(row.important_dates, []),
  };
}

export function getUserProfile(userId, companionId) {
  const db = getDb();
  return parseProfileRow(
    db.prepare('SELECT * FROM user_profiles WHERE user_id = ? AND companion_id = ?').get(userId, companionId)
  );
}

export function getUserProfileForRecall(userId, companionId) {
  const profile = getUserProfile(userId,companionId);
  if (!profile) return null;
  const allowed = new Set(getRecallableMemories(companionId,userId)
    .filter(row=>row.memory_subject==='user' && row.memory_evidence).map(row=>row.id));
  const { clear_revision } = getMemoryRecallBarrier(companionId,userId);
  const fields = getDb().prepare('SELECT * FROM user_profile_evidence WHERE companion_id=? AND user_id=?')
    .all(companionId,String(userId));
  const result = {};
  for (const field of fields) {
    const sources = memorySourceIds(field.source_memory_ids);
    if (field.manual_revision != null ? field.manual_revision === clear_revision
      : sources?.length && sources.every(id=>allowed.has(id))) result[field.field] = profile[field.field];
  }
  return Object.keys(result).length ? result : null;
}

export function upsertUserProfile(userId, companionId, data, provenance = {}) {
  const db = getDb();
  return db.transaction(() => {
  const { revision, clear_revision } = getMemoryRecallBarrier(companionId,userId);
  if (provenance.expectedRecallRevision != null && provenance.expectedRecallRevision !== revision) return null;
  const sources = memorySourceIds(provenance.sourceMemoryIds);
  if (sources === false) return null;
  const sourceRows = sources == null ? [] : getRecallableMemories(companionId,userId)
    .filter(row=>sources.includes(row.id) && row.memory_subject==='user' && row.memory_evidence);
  if (sources != null && (!sources.length || sourceRows.length !== sources.length)) return null;
  const allowed = ['user_name', 'user_occupation', 'user_hobbies', 'user_birthday', 'important_dates', 'notes'];
  const cols = [], vals = [];
  for (const k of allowed) {
    if (data[k] === undefined) continue;
    if (sources != null) {
      // A keyword occurring in a negated assertion is not a verified profile
      // value. Automated updates retain whole assertions as notes; structured
      // fields require an explicit edit through the authenticated profile API.
      if (k !== 'notes' || typeof data[k] !== 'string') continue;
      const statements = data[k].split('\n');
      if (!statements.length || !statements.every(value=>sourceRows.some(row=>row.content === value))) continue;
    }
    cols.push(k);
    let v = PROFILE_JSON_FIELDS.includes(k) ? toJson(data[k]) : (data[k] ?? null);
    // v1.20 隐私过滤：画像字段（notes/职业等可能引用原话）脱敏；含绝不入库级内容则该字段置空
    if (typeof v === 'string' && v) {
      const pf = filterForStorage(v);
      v = pf.store ? pf.text : null;
      if (!pf.store) console.warn(`[PrivacyFilter] upsertUserProfile 字段 ${k} 拦截 user=${userId}`);
    }
    vals.push(v);
  }
  if (cols.length === 0) return getUserProfile(userId, companionId);

  const existing = getUserProfile(userId, companionId);
  if (!existing) {
    db.prepare(`
      INSERT INTO user_profiles (user_id, companion_id, ${cols.join(', ')})
      VALUES (?, ?, ${cols.map(() => '?').join(', ')})
    `).run(userId, companionId, ...vals);
  } else {
    const sets = cols.map(c => `${c} = ?`).join(', ');
    db.prepare(`UPDATE user_profiles SET ${sets}, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND companion_id = ?`)
      .run(...vals, userId, companionId);
  }
  for (const field of cols) {
    // Legacy callers may still maintain the raw management record, but cannot
    // silently carry forward proof that describes an earlier field value.
    db.prepare('DELETE FROM user_profile_evidence WHERE companion_id=? AND user_id=? AND field=?')
      .run(companionId,String(userId),field);
    if (provenance.manual === true || sources != null) {
      db.prepare(`INSERT INTO user_profile_evidence(companion_id,user_id,field,source_memory_ids,manual_revision)
        VALUES(?,?,?,?,?)`).run(companionId,String(userId),field,sources == null?null:JSON.stringify(sources),provenance.manual===true?clear_revision:null);
    }
  }
  return getUserProfile(userId, companionId);
  })();
}

// ─── messages ────────────────────────────────────────────────────────────────

// Issue #1 持久化去重：首次 claim 返回 true(可处理)，重复返回 false。重启不丢。
export function claimMessage(msgId) {
  if (!msgId) return true;   // 无 msgId 不去重，放行
  const info = getDb().prepare('INSERT OR IGNORE INTO processed_messages (msg_id) VALUES (?)').run(String(msgId));
  return info.changes === 1;
}
export function cleanupProcessedMessages(days = 7) {
  try { return getDb().prepare("DELETE FROM processed_messages WHERE processed_at < datetime('now', ?)").run(`-${days} days`).changes; }
  catch { return 0; }
}

// v1.21.4 #279: wx_create_time = 微信侧原始发送时间——协议重推的判定主键
// （重推是同一条消息、该时间相同；用户故意重发是两条消息、该时间不同）
function migrateWxCreateTime() {
  addColIfMissing('wechat_messages', 'wx_create_time', 'TEXT');
}

export function saveMessage({ msgId, fromUser, toUser, msgType, content, mediaUrl, mediaMime, direction, wxCreateTime = null }) {
  const db = getDb();
  try {
    migrateWxCreateTime();
    db.prepare(`
      INSERT OR IGNORE INTO wechat_messages
        (msg_id, from_user, to_user, msg_type, content, media_url, media_mime, direction, wx_create_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      msgId || null, fromUser, toUser, msgType,
      content || null, mediaUrl || null, mediaMime || null, direction,
      wxCreateTime != null && wxCreateTime !== '' ? String(wxCreateTime) : null
    );
  } catch { /* 重复 msg_id，跳过 */ }
}

/** #279 纵深：取库里最近一条同 sender+content 的入站行（含 wx_create_time），
 *  供 isProtocolDuplicate 判定。fail-open：查询失败返回 null（= 不拦）。 */
export function findRecentInboundCandidate(fromUser, botId, content, { windowSec = 300 } = {}) {
  try {
    migrateWxCreateTime();
    return getDb().prepare(`
      SELECT id, msg_id, wx_create_time, created_at FROM wechat_messages
      WHERE from_user = ? AND to_user = ? AND direction = 'in' AND content = ?
        AND created_at >= datetime('now', ?)
      ORDER BY id DESC LIMIT 1
    `).get(fromUser, botId, content, `-${Math.max(1, windowSec | 0)} seconds`) || null;
  } catch { return null; }
}

export function getRecentHistory(wechatUserId, botId, limit = 20) {
  const db = getDb();
  return db.prepare(`
    SELECT direction, content, msg_type, created_at FROM wechat_messages
    WHERE (from_user = ? AND to_user = ?) OR (from_user = ? AND to_user = ?)
    ORDER BY created_at DESC
    LIMIT ?
  `).all(wechatUserId, botId, botId, wechatUserId, limit).reverse();
}

export function countInboundMessagesBetween(wechatUserId, botId, startSql, endSql) {
  const db = getDb();
  return db.prepare(`
    SELECT COUNT(*) AS n FROM wechat_messages
    WHERE from_user = ?
      AND to_user = ?
      AND direction = 'in'
      AND created_at >= ?
      AND created_at < ?
  `).get(wechatUserId, botId, startSql, endSql)?.n ?? 0;
}

export function shanghaiDayBounds(date = new Date()) {
  const dateKey = shanghaiDateKey(date);
  const [year, month, day] = dateKey.split('-').map(Number);
  const start = new Date(Date.UTC(year, month - 1, day, -8, 0, 0));
  const end = new Date(Date.UTC(year, month - 1, day + 1, -8, 0, 0));
  return { dateKey, startSql: toSqlTimestamp(start), endSql: toSqlTimestamp(end) };
}

export { shanghaiDateKey };

export function shanghaiBoundsForDateKey(dateKey) {
  const [year, month, day] = dateKey.split('-').map(Number);
  const start = new Date(Date.UTC(year, month - 1, day, -8, 0, 0));
  const end = new Date(Date.UTC(year, month - 1, day + 1, -8, 0, 0));
  return { startSql: toSqlTimestamp(start), endSql: toSqlTimestamp(end) };
}

// ─── 支付订单 ────────────────────────────────────────────────────────────────
export function createBillingOrder({
  orderNo, accountId, plan, period, amountCny, provider = 'alipay',
  payUrl = null, qrUrl = null, rawCreateResp = null,
}) {
  const db = getDb();
  db.prepare(`
    INSERT INTO billing_orders
      (order_no, account_id, plan, period, amount_cny, provider, pay_url, qr_url, raw_create_resp, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
  `).run(orderNo, accountId, plan, period, amountCny, provider, payUrl, qrUrl, rawCreateResp);
  return getBillingOrder(orderNo);
}

export function getBillingOrder(orderNo) {
  return getDb().prepare('SELECT * FROM billing_orders WHERE order_no = ?').get(orderNo) || null;
}

export function listBillingOrdersByAccount(accountId, limit = 50) {
  return getDb().prepare(`
    SELECT * FROM billing_orders WHERE account_id = ? ORDER BY created_at DESC LIMIT ?
  `).all(accountId, limit);
}

export function markOrderPaid(orderNo, { providerTradeNo, rawNotify, paidAt = null }) {
  const db = getDb();
  const paid = paidAt || toSqlTimestamp(new Date());
  const info = db.prepare(`
    UPDATE billing_orders
       SET status = 'paid', provider_trade_no = ?, raw_notify = ?, paid_at = ?, updated_at = CURRENT_TIMESTAMP
     WHERE order_no = ? AND status = 'pending'
  `).run(providerTradeNo || null, rawNotify || null, paid, orderNo);
  return info.changes > 0;
}

export function updateOrderStatus(orderNo, status, rawNotify = null) {
  return getDb().prepare(`
    UPDATE billing_orders
       SET status = ?, raw_notify = COALESCE(?, raw_notify), updated_at = CURRENT_TIMESTAMP
     WHERE order_no = ?
  `).run(status, rawNotify, orderNo).changes > 0;
}

// 升级用户 plan = 'pro'，按 days 延长。优先沿用已有未过期 plan_expires_at。
export function grantProToAccount(accountId, days) {
  const db = getDb();
  return db.transaction(() => {
    const account = db.prepare('SELECT id, plan, plan_expires_at FROM user_accounts WHERE id = ?').get(accountId);
    if (!account) throw Object.assign(new Error('账号不存在'), { code: 'NOT_FOUND' });
    const now = Date.now();
    const expiry = parseDbTimestampMs(account.plan_expires_at);
    const base = account.plan === 'pro' && expiry > now ? expiry : now;
    const newExpires = toSqlTimestamp(new Date(base + days * 86400_000));
    db.prepare(`UPDATE user_accounts SET plan = 'pro', plan_expires_at = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`).run(newExpires, account.id);
    const linked = linkedPlanUsers(db, account.id);
    const mirror = db.prepare("UPDATE users SET plan = 'pro', plan_expires_at = ? WHERE id = ?");
    for (const user of linked) mirror.run(newExpires, user.id);
    return { accountId: account.id, userId: linked[0]?.id ?? null, plan: 'pro', plan_expires_at: newExpires };
  })();
}

function toSqlTimestamp(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

// ─── Memory v3 accessors ──────────────────────────────────────────────────────

export function getMemoriesV2(companionId, { layer, status = 'active', q, limit = 50, offset = 0 } = {}) {
  const db = getDb();
  const parts = ['companion_id = ?'];
  const vals  = [companionId];
  if (layer)  { parts.push('memory_layer = ?');  vals.push(layer); }
  if (status) { parts.push('memory_status = ?'); vals.push(status); }
  if (q)      { parts.push('content LIKE ?');    vals.push(`%${q}%`); }
  const where = parts.join(' AND ');
  const rows = db.prepare(`
    SELECT id, memory_layer, memory_weight, memory_status, memory_source,
           content, pinned, locked, do_not_mention, importance, recall_blocked, source_memory_ids, sensitive_flag,
           memory_subject, memory_evidence, memory_origin, origin_metadata,
           use_count, last_used_at, created_at, updated_at
    FROM companion_memories
    WHERE ${where}
    ORDER BY COALESCE(memory_weight, 3) DESC, importance DESC, created_at DESC
    LIMIT ? OFFSET ?
  `).all(...vals, limit, offset);
  const total = db.prepare(`SELECT COUNT(*) as n FROM companion_memories WHERE ${where}`).get(...vals).n;
  return { memories: rows, total };
}

export function patchMemory(memoryId, companionId, fields, { expectedRecallRevision = null, manual = false } = {}) {
  const db = getDb();
  return db.transaction(() => {
    const previous = db.prepare('SELECT * FROM companion_memories WHERE id=? AND companion_id=?').get(memoryId,companionId);
    if (!previous || (expectedRecallRevision != null
      && getMemoryRecallBarrier(companionId,previous.user_id).revision !== expectedRecallRevision)) return null;
    const allowed = new Set(['content','keywords','memory_layer','memory_weight','importance','memory_source','memory_status',
      'pinned','locked','do_not_mention','sensitive_flag','conflict_of','source_memory_ids']);
    const next = Object.fromEntries(Object.entries(fields).filter(([key]) => allowed.has(key)));
    const editable = manual && previous.memory_source !== 'synthetic' && previous.memory_origin !== 'synthetic';
    if (manual && 'memory_subject' in fields) {
      if (!editable || !MEMORY_SUBJECTS.has(fields.memory_subject)) return null;
      next.memory_subject = fields.memory_subject;
    }
    if (!Object.keys(next).length) return previous;
    // Editing a legacy source label must not turn fiction into a factual memory.
    if (previous.memory_source === 'synthetic') next.memory_origin = 'synthetic';
    if ('content' in next || 'keywords' in next) {
      const prepared = prepareMemoryContent(companionId,next.content ?? previous.content,next.keywords ?? previous.keywords);
      if (!prepared) return null;
      next.content = prepared.content; next.keywords = prepared.keywords;
      if (next.content !== previous.content) { next.embedding = null; next.embedding_meta = null; }
    }
    if ('source_memory_ids' in next) {
      const sources = memorySourceIds(next.source_memory_ids);
      if (sources === false || sources?.includes(memoryId)) return null;
      const candidates = getRecallableMemories(companionId,previous.user_id);
      if (sources && sources.some(id => !candidates.some(row => row.id === id))) return null;
      next.source_memory_ids = sources == null ? null : JSON.stringify(sources);
      if (sources?.length === 0) {
        // Explicitly refreshed conversation provenance must match the generation
        // revision. It will advance with this edit, without reviving older rows.
        if (expectedRecallRevision == null) return null;
        next.source_recall_revision = getMemoryRecallBarrier(companionId,previous.user_id).summary_revision;
      }
      const proposed = { ...previous, ...next };
      if (isMemoryRecallable(proposed) && !filterRecallableMemoryRows(candidates.map(row => row.id === memoryId ? proposed : row),
        recallOptions(companionId,previous.user_id,candidates)).some(row => row.id === memoryId)) return null;
    }
    const changedContent = next.content != null && next.content !== previous.content;
    // A manual/freeform edit cannot inherit proof for the previous wording.
    if (editable) {
      next.memory_origin = 'manual';
      next.memory_subject ??= MEMORY_SUBJECTS.has(previous.memory_subject) ? previous.memory_subject : 'user';
    } else if (changedContent) next.memory_subject = 'unknown';
    const changedSubject = next.memory_subject != null && next.memory_subject !== previous.memory_subject;
    if (changedContent || changedSubject) next.memory_evidence = null;
    const restricted = isMemoryRecallable(previous) && !isMemoryRecallable({ ...previous,...next });
    db.prepare(`UPDATE companion_memories SET ${Object.keys(next).map(key => key+'=?').join(',')}, updated_at=? WHERE id=? AND companion_id=?`)
      .run(...Object.values(next),new Date().toISOString(),memoryId,companionId);
    if (changedContent || changedSubject || restricted) recordMemoryRevocation(companionId,previous.user_id,{ mode: 'single_item', sourceId: memoryId, preRevokeEvidence: previous.memory_evidence, preRevokeOrigin: previous.memory_origin });
    if (next.source_memory_ids === '[]' && expectedRecallRevision != null) {
      db.prepare('UPDATE companion_memories SET source_recall_revision=? WHERE id=? AND companion_id=?')
        .run(getMemoryRecallBarrier(companionId,previous.user_id).summary_revision,memoryId,companionId);
    }
    const updated = db.prepare('SELECT * FROM companion_memories WHERE id=? AND companion_id=?').get(memoryId,companionId);
    if (!isMemoryRecallable(updated) || updated.sensitive_flag || updated.do_not_mention || updated.memory_status !== 'active') {
      cleanupEventGraphForMemories(db, companionId, [memoryId]);
    }
    return updated;
  })();
}

export function softDeleteMemory(memoryId, companionId) {
  return patchMemory(memoryId, companionId, { memory_status: 'deleted' });
}

export function archiveMemory(memoryId, companionId) {
  return patchMemory(memoryId, companionId, { memory_status: 'archived' });
}

export function touchMemory(memoryId, companionId) {
  const db  = getDb();
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE companion_memories
    SET last_used_at = ?, use_count = COALESCE(use_count, 0) + 1, updated_at = ?
    WHERE id = ? AND companion_id = ?
  `).run(now, now, memoryId, companionId);
}

export function isCompanionOwnedByAccount(companionId, accountId) {
  if (!companionId || !accountId) return false;
  return !!getDb().prepare(`SELECT 1 ${ownershipSql} AND c.id = @companionId LIMIT 1`)
    .get({ accountId, companionId });
}

// ─── Emotion State accessors ──────────────────────────────────────────────────

export function getEmotionState(companionId) {
  const db = getDb();
  return db.prepare('SELECT * FROM companion_emotion_state WHERE companion_id = ?').get(companionId) || null;
}

export function upsertEmotionState(companionId, fields = {}) {
  const db  = getDb();
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT companion_id FROM companion_emotion_state WHERE companion_id = ?').get(companionId);
  if (!existing) {
    db.prepare(`
      INSERT INTO companion_emotion_state (companion_id, updated_at)
      VALUES (?, ?)
    `).run(companionId, now);
  }
  if (!fields || Object.keys(fields).length === 0) return getEmotionState(companionId);
  const sets = Object.keys(fields).map(k => `${k} = ?`).join(', ');
  db.prepare(`UPDATE companion_emotion_state SET ${sets}, updated_at = ? WHERE companion_id = ?`)
    .run(...Object.values(fields), now, companionId);
  return db.prepare('SELECT * FROM companion_emotion_state WHERE companion_id = ?').get(companionId);
}

// ─── App Settings accessors ───────────────────────────────────────────────────
// secret=1 的设置不通过普通 API 明文返回，value 不写日志。

export function getAppSetting(key) {
  try {
    const row = getDb().prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
    return row ? row.value : undefined;
  } catch {
    return undefined;
  }
}

export function setAppSetting(key, value, { secret = 0, valueType = 'string' } = {}) {
  getDb().prepare(`
    INSERT INTO app_settings (key, value, value_type, secret, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET
      value      = excluded.value,
      value_type = excluded.value_type,
      secret     = excluded.secret,
      updated_at = CURRENT_TIMESTAMP
  `).run(key, value == null ? null : String(value), valueType, secret ? 1 : 0);
}

export function deleteAppSetting(key) {
  getDb().prepare('DELETE FROM app_settings WHERE key = ?').run(key);
}

export function listPublicAppSettings() {
  return getDb()
    .prepare('SELECT key, value, value_type, updated_at FROM app_settings WHERE secret = 0 ORDER BY key')
    .all();
}

// ─── companion_time_capsules (v1.5) ──────────────────────────────────────────
// 用户写一段话存她那里 + 设解锁时间。时间到 cron 自动"打开"并让 AI 写一段"现在的我"感想。
//   body          ← 用户原文（封存后不可改）
//   unlock_at     ← 解锁时间戳（秒）
//   opened_at     ← 实际打开时间戳（NULL = 未开封）
//   her_reaction  ← 她解封时写的感想（NULL = 未生成）
function migrateTimeCapsules() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_time_capsules (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id      INTEGER NOT NULL,
      companion_id INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      body         TEXT    NOT NULL,
      title        TEXT,
      created_at   INTEGER NOT NULL,
      unlock_at    INTEGER NOT NULL,
      opened_at    INTEGER,
      her_reaction TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_time_capsules_user
      ON companion_time_capsules(user_id, companion_id);
    CREATE INDEX IF NOT EXISTS idx_time_capsules_unlock
      ON companion_time_capsules(unlock_at) WHERE opened_at IS NULL;
  `);
}

export function insertTimeCapsule({ userId, companionId, body, title = null, unlockAt }) {
  const db = getDb();
  const now = Math.floor(Date.now() / 1000);
  const info = db.prepare(`
    INSERT INTO companion_time_capsules (user_id, companion_id, body, title, created_at, unlock_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(userId, companionId, String(body).slice(0, 2000), title ? String(title).slice(0, 80) : null, now, Math.floor(unlockAt));
  return db.prepare('SELECT * FROM companion_time_capsules WHERE id = ?').get(info.lastInsertRowid);
}

export function listTimeCapsulesForCompanion(companionId, { status = 'all' } = {}) {
  const db = getDb();
  let where = 'companion_id = ?';
  if (status === 'pending') where += ' AND opened_at IS NULL';
  else if (status === 'opened') where += ' AND opened_at IS NOT NULL';
  return db.prepare(`
    SELECT id, user_id, companion_id, body, title, created_at, unlock_at, opened_at, her_reaction
    FROM companion_time_capsules WHERE ${where}
    ORDER BY
      CASE WHEN opened_at IS NULL THEN unlock_at ELSE -opened_at END ASC
  `).all(companionId);
}

export function getTimeCapsule(id) {
  return getDb().prepare('SELECT * FROM companion_time_capsules WHERE id = ?').get(id) || null;
}

export function deleteTimeCapsule(id, userId) {
  // 只允许 owner 删，且只删未开封的（已开封是历史，保留）
  const info = getDb().prepare(`
    DELETE FROM companion_time_capsules WHERE id = ? AND user_id = ? AND opened_at IS NULL
  `).run(id, userId);
  return info.changes > 0;
}

export function findMaturedTimeCapsules(limit = 50) {
  const now = Math.floor(Date.now() / 1000);
  return getDb().prepare(`
    SELECT id, user_id, companion_id, body, title, created_at, unlock_at
    FROM companion_time_capsules
    WHERE opened_at IS NULL AND unlock_at <= ?
    ORDER BY unlock_at ASC LIMIT ?
  `).all(now, limit);
}

export function markTimeCapsuleOpened(id, herReaction) {
  const now = Math.floor(Date.now() / 1000);
  getDb().prepare(`
    UPDATE companion_time_capsules
    SET opened_at = ?, her_reaction = ?
    WHERE id = ? AND opened_at IS NULL
  `).run(now, String(herReaction || '').slice(0, 1500), id);
}

// ─── companion_relational_diary (v1.5) ────────────────────────────────────────
// 反向日记：她每天写「今天和你之间发生了什么」(区别于 companion_diary 的内心独白)。
// 用户可编辑/软删/导出。每天每个 companion 最多一条 (UNIQUE)。
//   body          ← AI 生成的正文（用户可编辑覆盖）
//   user_edited   ← 是否被用户改过（用于 UI 加个小标识）
//   deleted_at    ← 软删时间（NOT NULL 时 cron 第二天不会重生覆盖）
function migrateRelationalDiary() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_relational_diary (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id  INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      date_key      TEXT    NOT NULL,
      body          TEXT    NOT NULL,
      mood          TEXT,
      generated_at  INTEGER NOT NULL,
      updated_at    INTEGER,
      user_edited   INTEGER DEFAULT 0,
      deleted_at    INTEGER,
      UNIQUE(companion_id, date_key)
    );
    CREATE INDEX IF NOT EXISTS idx_relational_diary_companion_date
      ON companion_relational_diary(companion_id, date_key DESC);
  `);
}

export function getRelationalDiaryEntry(companionId, dateKey) {
  return getDb().prepare(`
    SELECT * FROM companion_relational_diary
    WHERE companion_id = ? AND date_key = ?
  `).get(companionId, dateKey) || null;
}

export function getRelationalDiaryById(id) {
  return getDb().prepare(`
    SELECT * FROM companion_relational_diary WHERE id = ?
  `).get(id) || null;
}

export function upsertRelationalDiary({ companionId, dateKey, body, mood = null }) {
  const db = getDb();
  const now = Math.floor(Date.now() / 1000);
  // 如果已存在（用户改过 or 已生成 or 已软删），跳过 — 由 cron 调用方判断
  // 这个函数是"插入新的"，幂等冲突时不动现有的
  const info = db.prepare(`
    INSERT INTO companion_relational_diary (companion_id, date_key, body, mood, generated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(companion_id, date_key) DO NOTHING
  `).run(companionId, dateKey, String(body).slice(0, 1500), mood ? String(mood).slice(0, 20) : null, now);
  return info.changes > 0
    ? getRelationalDiaryEntry(companionId, dateKey)
    : null;
}

export function listRelationalDiariesForCompanion(companionId, { limit = 30, includeDeleted = false } = {}) {
  const where = includeDeleted ? 'companion_id = ?' : 'companion_id = ? AND deleted_at IS NULL';
  return getDb().prepare(`
    SELECT id, companion_id, date_key, body, mood, generated_at, updated_at, user_edited, deleted_at
    FROM companion_relational_diary WHERE ${where}
    ORDER BY date_key DESC LIMIT ?
  `).all(companionId, Math.min(Math.max(Number(limit) || 30, 1), 200));
}

export function updateRelationalDiaryBody(id, companionId, body) {
  const now = Math.floor(Date.now() / 1000);
  const info = getDb().prepare(`
    UPDATE companion_relational_diary
    SET body = ?, updated_at = ?, user_edited = 1
    WHERE id = ? AND companion_id = ? AND deleted_at IS NULL
  `).run(String(body).slice(0, 1500), now, id, companionId);
  return info.changes > 0;
}

export function softDeleteRelationalDiary(id, companionId) {
  const now = Math.floor(Date.now() / 1000);
  const info = getDb().prepare(`
    UPDATE companion_relational_diary
    SET deleted_at = ?
    WHERE id = ? AND companion_id = ? AND deleted_at IS NULL
  `).run(now, id, companionId);
  return info.changes > 0;
}

// cron 用：检查指定日期是否已存在条目（包含软删 — 软删后不应该再生成）
export function hasRelationalDiaryForDay(companionId, dateKey) {
  const row = getDb().prepare(`
    SELECT id FROM companion_relational_diary
    WHERE companion_id = ? AND date_key = ? LIMIT 1
  `).get(companionId, dateKey);
  return !!row;
}

// 用户主动 regenerate 用：硬删旧记录（含软删/编辑过的）让 upsert 能写入
export function hardDeleteRelationalDiaryByKey(companionId, dateKey) {
  return getDb().prepare(`
    DELETE FROM companion_relational_diary WHERE companion_id = ? AND date_key = ?
  `).run(companionId, dateKey).changes;
}

// ─── v1.6 PR I: 3 个月模拟时间线 backfill ──────────────────────────────────
// conversation_turns 加 synthetic 列，让 reflection / diary cron 跳过虚构历史
function migrateConversationTurnSynthetic() {
  addColIfMissing('companion_conversation_turns', 'synthetic', 'INTEGER DEFAULT 0');
  addColIfMissing('companion_conversation_turns', 'import_unverified', 'INTEGER DEFAULT 0');
}

// companions 表标记是否已 backfill 过（防重复运行）
// v1.21.3 PR-D: 两级回填——thin（创建时 7 天薄版）/ full（水位触发 90 天全量）
function migrateBackfillFlag() {
  addColIfMissing('companions', 'history_backfilled_at', 'INTEGER');
  addColIfMissing('companions', 'history_backfill_tier', 'TEXT');
}

/**
 * 批量写入 backfill 出来的虚拟历史 turn。
 * turns: [{ created_at(ISO), role, content, topic? }]
 */
export function bulkInsertSyntheticTurns(companionId, turns) {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO companion_conversation_turns (companion_id, role, content, topic, synthetic, created_at)
    VALUES (?, ?, ?, ?, 1, ?)
  `);
  const tx = db.transaction((rows) => {
    for (const t of rows) {
      const safeRole = t.role === 'assistant' ? 'assistant' : 'user';
      const safeContent = String(t.content || '').trim().slice(0, 2000);
      if (!safeContent) continue;
      stmt.run(companionId, safeRole, safeContent, t.topic || null, t.created_at);
    }
  });
  tx(turns);
  return turns.length;
}

/** Persist an explicitly requested fictional batch in one transaction after generation. */
export function saveSyntheticHistory({ companionId, userId, tier, turns, memoryEvents,
  expectedRecallRevision, force = false }) {
  if (!['thin','full'].includes(tier) || !Number.isSafeInteger(expectedRecallRevision)
    || !Array.isArray(turns) || !turns.length || turns.length > 180
    || !Array.isArray(memoryEvents) || memoryEvents.length > 60) return null;
  const db = getDb();
  return db.transaction(() => {
    const owner = db.prepare('SELECT user_id FROM companions WHERE id=?').get(companionId);
    if (!owner || String(owner.user_id) !== String(userId)
      || getMemoryRecallBarrier(companionId,userId).revision !== expectedRecallRevision) return null;
    const status = getCompanionBackfillStatus(companionId);
    if (!force && status?.backfilledAt && (status.tier === 'full' || status.tier === tier)) return null;
    const safeTurns = [];
    for (const t of turns) {
      if (!['user','assistant'].includes(t?.role) || typeof t.content !== 'string'
        || typeof t.created_at !== 'string' || !Number.isFinite(Date.parse(t.created_at))) return null;
      const filtered = filterForStorage(t.content);
      const topic = t.topic == null ? null : filterForStorage(String(t.topic).slice(0,100));
      if (!filtered.store || !filtered.text.trim() || (topic && !topic.store)) continue;
      safeTurns.push({...t, content:filtered.text.slice(0,2000),topic:topic?.text ?? null});
    }
    if (!safeTurns.length) return null;
    const stmt = db.prepare(`INSERT INTO companion_conversation_turns
      (companion_id,role,content,topic,synthetic,created_at) VALUES (?,?,?,?,1,?)`);
    const turnIds = safeTurns.map(t=>Number(stmt.run(companionId,t.role,t.content,t.topic,t.created_at).lastInsertRowid));
    let memoryCount = 0;
    for (const event of memoryEvents) {
      const id = saveMemory({companionId,userId,memoryType:'event',content:String(event.content || ''),
        importance:Math.max(1,Math.min(10,Number(event.importance) || 5)), pinned:false,
        memoryOrigin:'synthetic', memorySource:'system', expectedRecallRevision,
        originMetadata:{generator:'backfill_history',tier,turn_ids:turnIds}});
      if (id != null) memoryCount++;
    }
    markCompanionBackfilled(companionId,tier);
    return {turnCount:turnIds.length,memoryCount};
  })();
}

/** Explicitly reviewed classification. Intended for new-copy migration, never guessed on startup. */
export function quarantineSyntheticMemories(companionId,userId,entries,{expectedRecallRevision}={}) {
  if (!Number.isSafeInteger(expectedRecallRevision) || !Array.isArray(entries) || !entries.length
    || new Set(entries.map(e=>e?.id)).size !== entries.length) return null;
  return getDb().transaction(()=>{
    const db = getDb();
    const owner = db.prepare('SELECT user_id FROM companions WHERE id=?').get(companionId);
    if (!owner || String(owner.user_id) !== String(userId)
      || getMemoryRecallBarrier(companionId,userId).revision !== expectedRecallRevision) return null;
    for (const entry of entries) {
      if (!Number.isSafeInteger(entry?.id) || !/^[a-f0-9]{64}$/.test(entry.contentHash || '')) return null;
      const row = db.prepare('SELECT * FROM companion_memories WHERE id=? AND companion_id=? AND user_id=?').get(entry.id,companionId,userId);
      if (!row || crypto.createHash('sha256').update(row.content).digest('hex') !== entry.contentHash) return null;
    }
    for (const entry of entries) {
      db.prepare('UPDATE companion_memories SET memory_origin=?,origin_metadata=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
        .run('synthetic',JSON.stringify({generator:'reviewed_legacy_migration',content_hash:entry.contentHash}),entry.id);
    }
    recordMemoryRevocation(companionId,userId,{ mode: 'reclassify', sourceIds: entries.map(e => e.id) });
    return entries.length;
  })();
}

export function markCompanionBackfilled(companionId, tier = 'full') {
  const now = Math.floor(Date.now() / 1000);
  getDb().prepare(`UPDATE companions SET history_backfilled_at = ?, history_backfill_tier = ? WHERE id = ?`)
    .run(now, String(tier), companionId);
}

export function getCompanionBackfillStatus(companionId) {
  const row = getDb().prepare(`
    SELECT history_backfilled_at, history_backfill_tier,
           (SELECT COUNT(*) FROM companion_conversation_turns WHERE companion_id = ? AND synthetic = 1) AS synthetic_count
    FROM companions WHERE id = ?
  `).get(companionId, companionId);
  return row ? {
    backfilledAt: row.history_backfilled_at || null,
    // 存量兼容：老 companion 只有 backfilled_at 没有 tier，视为 full（按钮时代生成的就是 90 天全量）
    tier: row.history_backfill_tier || (row.history_backfilled_at ? 'full' : null),
    syntheticCount: row.synthetic_count || 0,
  } : null;
}

/** 真实（非 synthetic）用户消息计数——全量回填的水位线（v1.21.3 PR-D） */
export function countRealUserTurns(companionId) {
  return getDb().prepare(`
    SELECT COUNT(*) AS n FROM companion_conversation_turns
    WHERE companion_id = ? AND role = 'user' AND COALESCE(synthetic, 0) = 0 AND COALESCE(import_unverified, 0) = 0
  `).get(companionId)?.n || 0;
}

// ─── v1.10.0 睡眠作息 ────────────────────────────────────────────────────────
export function getSleepRow(companionId) {
  return getDb()
    .prepare(`SELECT * FROM companion_sleep_schedule WHERE companion_id = ?`)
    .get(companionId) || null;
}

export function ensureSleepRow(companionId) {
  const existing = getSleepRow(companionId);
  if (existing) return existing;
  getDb()
    .prepare(`INSERT OR IGNORE INTO companion_sleep_schedule (companion_id) VALUES (?)`)
    .run(companionId);
  return getSleepRow(companionId);
}

export function upsertSleepSchedule(companionId, fields = {}) {
  ensureSleepRow(companionId);
  const allowed = [
    'enabled', 'bed_time', 'wake_time', 'jitter_min', 'user_set',
    'learn_state', 'observed_samples_json',
    'today_date', 'today_bed_at', 'today_wake_at',
    'is_sleeping', 'sleep_started_at',
    'woken_today', 'last_woken_at', 'awake_override_until',
    'goodnight_sent_for_date', 'goodmorning_sent_for_date',
  ];
  const keys = Object.keys(fields).filter(k => allowed.includes(k));
  if (keys.length === 0) return getSleepRow(companionId);
  const sets = keys.map(k => `${k} = ?`).join(', ');
  const vals = keys.map(k => fields[k]);
  vals.push(companionId);
  getDb()
    .prepare(`UPDATE companion_sleep_schedule SET ${sets}, updated_at = CURRENT_TIMESTAMP WHERE companion_id = ?`)
    .run(...vals);
  return getSleepRow(companionId);
}

export function listSleepRowsEnabled() {
  return getDb()
    .prepare(`SELECT * FROM companion_sleep_schedule WHERE enabled = 1`)
    .all();
}

export function queueMissedMessage(companionId, { msgType, content, receivedAt }) {
  getDb()
    .prepare(`INSERT INTO companion_missed_messages (companion_id, received_at, msg_type, content, consumed) VALUES (?, ?, ?, ?, 0)`)
    .run(companionId, receivedAt || Date.now(), String(msgType || 'text'), String(content || '').slice(0, 4000));
}

export function getUnconsumedMissed(companionId, limit = 50, { maxAgeMs = null, nowMs = Date.now() } = {}) {
  const bounded = Number.isFinite(maxAgeMs) && maxAgeMs > 0;
  return getDb()
    .prepare(`SELECT * FROM companion_missed_messages WHERE companion_id = ? AND consumed = 0
      ${bounded ? 'AND received_at >= ?' : ''} ORDER BY received_at ASC LIMIT ?`)
    .all(companionId, ...(bounded ? [nowMs - maxAgeMs] : []), limit);
}

export function markMissedConsumedOlderThan(companionId, cutoffTs) {
  return getDb().prepare(`UPDATE companion_missed_messages SET consumed = 1
    WHERE companion_id = ? AND consumed = 0 AND received_at < ?`).run(companionId, cutoffTs).changes;
}

export function markMissedConsumed(companionId) {
  getDb()
    .prepare(`UPDATE companion_missed_messages SET consumed = 1 WHERE companion_id = ? AND consumed = 0`)
    .run(companionId);
}

export function countMissedSince(companionId, sinceTs) {
  const row = getDb()
    .prepare(`SELECT COUNT(*) AS n FROM companion_missed_messages WHERE companion_id = ? AND received_at >= ?`)
    .get(companionId, sinceTs || 0);
  return row?.n || 0;
}

// ─── Phase 2: 轻量插件配置 / 不定时自主冲浪状态 / 冲浪见闻素材 ────────────────
function migratePluginsAndFeeds() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_plugin_configs (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id  INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      plugin_id     TEXT    NOT NULL,
      enabled       INTEGER NOT NULL DEFAULT 0,
      config_json   TEXT    NOT NULL DEFAULT '{}',
      updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(companion_id, plugin_id)
    );

    CREATE TABLE IF NOT EXISTS companion_surf_state (
      companion_id       INTEGER PRIMARY KEY REFERENCES companions(id) ON DELETE CASCADE,
      next_surf_check_at INTEGER,
      last_surf_at       INTEGER,
      surf_count_today   INTEGER NOT NULL DEFAULT 0,
      surf_count_date    TEXT,
      last_decision_note TEXT,
      updated_at         DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS companion_feed_items (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id  INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      plugin_id     TEXT    NOT NULL,
      external_key  TEXT    NOT NULL,
      title         TEXT    NOT NULL,
      summary       TEXT    NOT NULL DEFAULT '',
      thought_text  TEXT    NOT NULL DEFAULT '',
      source_url    TEXT,
      tags_json     TEXT    NOT NULL DEFAULT '[]',
      status        TEXT    NOT NULL DEFAULT 'fresh',
      created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      expires_at    DATETIME,
      UNIQUE(companion_id, external_key)
    );
    CREATE INDEX IF NOT EXISTS idx_companion_feed_items_lookup
      ON companion_feed_items(companion_id, status, created_at DESC);
  `);
}

export function listCompanionPluginConfigs(companionId) {
  const rows = getDb().prepare(`
    SELECT plugin_id, enabled, config_json, updated_at
    FROM companion_plugin_configs
    WHERE companion_id = ?
  `).all(companionId);
  return rows.map(r => {
    let config = {};
    try { config = JSON.parse(r.config_json || '{}') || {}; } catch {}
    return { plugin_id: r.plugin_id, enabled: Boolean(r.enabled), config, updated_at: r.updated_at };
  });
}

export function getCompanionPluginConfig(companionId, pluginId) {
  const row = getDb().prepare(`
    SELECT plugin_id, enabled, config_json, updated_at
    FROM companion_plugin_configs
    WHERE companion_id = ? AND plugin_id = ?
  `).get(companionId, String(pluginId || ''));
  if (!row) return null;
  let config = {};
  try { config = JSON.parse(row.config_json || '{}') || {}; } catch {}
  return { plugin_id: row.plugin_id, enabled: Boolean(row.enabled), config, updated_at: row.updated_at };
}

export function upsertCompanionPluginConfig(companionId, pluginId, { enabled = false, config = {} } = {}) {
  const safeCfg = config && typeof config === 'object' ? JSON.stringify(config).slice(0, 4000) : '{}';
  getDb().prepare(`
    INSERT INTO companion_plugin_configs (companion_id, plugin_id, enabled, config_json, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(companion_id, plugin_id) DO UPDATE SET
      enabled = excluded.enabled,
      config_json = excluded.config_json,
      updated_at = CURRENT_TIMESTAMP
  `).run(companionId, String(pluginId), enabled ? 1 : 0, safeCfg);
  return getCompanionPluginConfig(companionId, pluginId);
}

export function getSurfState(companionId) {
  return getDb().prepare('SELECT * FROM companion_surf_state WHERE companion_id = ?').get(companionId) || null;
}

export function upsertSurfState(companionId, fields = {}) {
  const existing = getSurfState(companionId);
  const next = {
    next_surf_check_at: fields.next_surf_check_at ?? existing?.next_surf_check_at ?? null,
    last_surf_at: fields.last_surf_at ?? existing?.last_surf_at ?? null,
    surf_count_today: fields.surf_count_today ?? existing?.surf_count_today ?? 0,
    surf_count_date: fields.surf_count_date ?? existing?.surf_count_date ?? null,
    last_decision_note: fields.last_decision_note !== undefined
      ? (fields.last_decision_note == null ? null : String(fields.last_decision_note).slice(0, 200))
      : (existing?.last_decision_note ?? null),
  };
  getDb().prepare(`
    INSERT INTO companion_surf_state
      (companion_id, next_surf_check_at, last_surf_at, surf_count_today, surf_count_date, last_decision_note, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(companion_id) DO UPDATE SET
      next_surf_check_at = excluded.next_surf_check_at,
      last_surf_at = excluded.last_surf_at,
      surf_count_today = excluded.surf_count_today,
      surf_count_date = excluded.surf_count_date,
      last_decision_note = excluded.last_decision_note,
      updated_at = CURRENT_TIMESTAMP
  `).run(
    companionId,
    next.next_surf_check_at,
    next.last_surf_at,
    next.surf_count_today,
    next.surf_count_date,
    next.last_decision_note,
  );
  return getSurfState(companionId);
}

export function insertCompanionFeedItem(companionId, item) {
  const dbRef = getDb();
  const tagsJson = JSON.stringify(Array.isArray(item.tags) ? item.tags.slice(0, 8) : []);
  const ttlHours = Math.max(1, Math.min(168, Number(item.ttlHours) || 48));
  const expiresAt = item.expiresAt || new Date(Date.now() + ttlHours * 3_600_000).toISOString();
  const info = dbRef.prepare(`
    INSERT OR IGNORE INTO companion_feed_items
      (companion_id, plugin_id, external_key, title, summary, thought_text, source_url, tags_json, status, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'fresh', ?)
  `).run(
    companionId,
    String(item.pluginId || ''),
    String(item.externalKey || '').slice(0, 200),
    String(item.title || '').slice(0, 200),
    String(item.summary || '').slice(0, 400),
    String(item.thoughtText || '').slice(0, 300),
    item.sourceUrl ? String(item.sourceUrl).slice(0, 500) : null,
    tagsJson,
    expiresAt,
  );
  if (info.changes === 0) return null;
  return dbRef.prepare('SELECT * FROM companion_feed_items WHERE id = ?').get(info.lastInsertRowid) || null;
}

export function listCompanionFeedItems(companionId, { status = null, limit = 20, includeExpired = false } = {}) {
  const nowIso = new Date().toISOString();
  const lim = Math.max(1, Math.min(100, Number(limit) || 20));
  const clauses = ['companion_id = ?'];
  const params = [companionId];
  if (status) {
    clauses.push('status = ?');
    params.push(String(status));
  }
  if (!includeExpired) {
    clauses.push('(expires_at IS NULL OR expires_at > ?)');
    params.push(nowIso);
  }
  params.push(lim);
  const rows = getDb().prepare(`
    SELECT * FROM companion_feed_items
    WHERE ${clauses.join(' AND ')}
    ORDER BY id DESC
    LIMIT ?
  `).all(...params);
  return rows.map(r => {
    let tags = [];
    try { tags = JSON.parse(r.tags_json || '[]') || []; } catch {}
    return { ...r, tags };
  });
}

export function markCompanionFeedItemStatus(id, status, companionId = null) {
  const allowed = new Set(['fresh', 'used_chat', 'used_social', 'expired']);
  if (!allowed.has(status)) return false;
  const dbRef = getDb();
  const info = companionId != null
    ? dbRef.prepare('UPDATE companion_feed_items SET status = ? WHERE id = ? AND companion_id = ?').run(status, id, companionId)
    : dbRef.prepare('UPDATE companion_feed_items SET status = ? WHERE id = ?').run(status, id);
  return info.changes > 0;
}

export function expireStaleFeedItems(nowIso = new Date().toISOString()) {
  const info = getDb().prepare(`
    UPDATE companion_feed_items
    SET status = 'expired'
    WHERE status = 'fresh' AND expires_at IS NOT NULL AND expires_at <= ?
  `).run(nowIso);
  return info.changes;
}

// ─── Phase 3: 个人抖音工作台（companion_social_drafts / reply_logs）──────────
function migrateSocialStudio() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_social_drafts (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id      INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      platform          TEXT    NOT NULL DEFAULT 'douyin',
      format            TEXT    NOT NULL DEFAULT 'image_post',
      title             TEXT    NOT NULL DEFAULT '',
      caption           TEXT    NOT NULL DEFAULT '',
      hashtags_json     TEXT    NOT NULL DEFAULT '[]',
      voice_script      TEXT    NOT NULL DEFAULT '',
      visual_prompts_json TEXT  NOT NULL DEFAULT '[]',
      media_paths_json  TEXT    NOT NULL DEFAULT '[]',
      audio_path        TEXT,
      video_path        TEXT,
      source_feed_id    INTEGER,
      status            TEXT    NOT NULL DEFAULT 'draft',
      published_at      DATETIME,
      backflow_done     INTEGER NOT NULL DEFAULT 0,
      created_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at        DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_social_drafts_companion
      ON companion_social_drafts(companion_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS companion_social_reply_logs (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id    INTEGER NOT NULL REFERENCES companions(id) ON DELETE CASCADE,
      platform        TEXT    NOT NULL DEFAULT 'douyin',
      draft_id        INTEGER,
      inbound_kind    TEXT    NOT NULL DEFAULT 'comment',
      inbound_summary TEXT    NOT NULL DEFAULT '',
      suggestions_json TEXT   NOT NULL DEFAULT '[]',
      chosen_reply    TEXT,
      backflow_done   INTEGER NOT NULL DEFAULT 0,
      created_at      DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_social_reply_logs_companion
      ON companion_social_reply_logs(companion_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS companion_social_autonomy_state (
      companion_id          INTEGER PRIMARY KEY REFERENCES companions(id) ON DELETE CASCADE,
      next_post_check_at    INTEGER,
      last_post_at          INTEGER,
      post_count_today      INTEGER NOT NULL DEFAULT 0,
      post_count_date       TEXT,
      last_post_note        TEXT,
      next_comment_check_at INTEGER,
      last_comment_check_at INTEGER,
      reply_count_today     INTEGER NOT NULL DEFAULT 0,
      reply_count_date      TEXT,
      last_comment_note     TEXT,
      sidecar_alert         TEXT,
      updated_at            DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const draftCols = db.prepare('PRAGMA table_info(companion_social_drafts)').all().map(c => c.name);
  if (!draftCols.includes('external_item_id')) db.exec('ALTER TABLE companion_social_drafts ADD COLUMN external_item_id TEXT');
  if (!draftCols.includes('publish_mode')) db.exec('ALTER TABLE companion_social_drafts ADD COLUMN publish_mode TEXT');
  if (!draftCols.includes('publish_error')) db.exec('ALTER TABLE companion_social_drafts ADD COLUMN publish_error TEXT');
  if (!draftCols.includes('media_public_urls_json')) db.exec('ALTER TABLE companion_social_drafts ADD COLUMN media_public_urls_json TEXT');

  const replyCols = db.prepare('PRAGMA table_info(companion_social_reply_logs)').all().map(c => c.name);
  if (!replyCols.includes('external_comment_id')) db.exec('ALTER TABLE companion_social_reply_logs ADD COLUMN external_comment_id TEXT');
  if (!replyCols.includes('external_item_id')) db.exec('ALTER TABLE companion_social_reply_logs ADD COLUMN external_item_id TEXT');
  if (!replyCols.includes('author_name')) db.exec('ALTER TABLE companion_social_reply_logs ADD COLUMN author_name TEXT');
  if (!replyCols.includes('reply_status')) db.exec("ALTER TABLE companion_social_reply_logs ADD COLUMN reply_status TEXT NOT NULL DEFAULT 'draft'");
  if (!replyCols.includes('sent_reply_text')) db.exec('ALTER TABLE companion_social_reply_logs ADD COLUMN sent_reply_text TEXT');

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_social_reply_ext_comment
      ON companion_social_reply_logs(companion_id, external_comment_id);
  `);
}

function parseSocialDraftRow(row) {
  if (!row) return null;
  const parseArr = (s) => {
    try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
  };
  const parseObj = (s) => {
    try {
      const v = JSON.parse(s || '{}');
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch { return {}; }
  };
  return {
    ...row,
    hashtags: parseArr(row.hashtags_json),
    visual_prompts: parseArr(row.visual_prompts_json),
    media_paths: parseArr(row.media_paths_json),
    media_public_urls: parseObj(row.media_public_urls_json),
    backflow_done: Boolean(row.backflow_done),
  };
}

export function createSocialDraft(companionId, draft = {}) {
  const dbRef = getDb();
  const info = dbRef.prepare(`
    INSERT INTO companion_social_drafts
      (companion_id, platform, format, title, caption, hashtags_json, voice_script, visual_prompts_json, source_feed_id, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')
  `).run(
    companionId,
    String(draft.platform || 'douyin').slice(0, 32),
    draft.format === 'voice_video' ? 'voice_video' : 'image_post',
    String(draft.title || '').slice(0, 120),
    String(draft.caption || '').slice(0, 1000),
    JSON.stringify(Array.isArray(draft.hashtags) ? draft.hashtags.slice(0, 10) : []),
    String(draft.voice_script || '').slice(0, 1000),
    JSON.stringify(Array.isArray(draft.visual_prompts) ? draft.visual_prompts.slice(0, 4) : []),
    draft.source_feed_id ? Number(draft.source_feed_id) : null,
  );
  return getSocialDraftById(info.lastInsertRowid);
}

export function getSocialDraftById(id) {
  return parseSocialDraftRow(getDb().prepare('SELECT * FROM companion_social_drafts WHERE id = ?').get(id));
}

export function listSocialDrafts(companionId, { platform = null, status = null, limit = 20 } = {}) {
  const clauses = ['companion_id = ?'];
  const params = [companionId];
  if (platform) { clauses.push('platform = ?'); params.push(String(platform)); }
  if (status) { clauses.push('status = ?'); params.push(String(status)); }
  params.push(Math.max(1, Math.min(50, Number(limit) || 20)));
  return getDb().prepare(`
    SELECT * FROM companion_social_drafts
    WHERE ${clauses.join(' AND ')}
    ORDER BY id DESC LIMIT ?
  `).all(...params).map(parseSocialDraftRow);
}

export function updateSocialDraft(id, patch = {}) {
  const allowed = {
    title: v => String(v || '').slice(0, 120),
    caption: v => String(v || '').slice(0, 1000),
    hashtags_json: v => (typeof v === 'string' ? v : JSON.stringify(Array.isArray(v) ? v.slice(0, 10) : [])),
    voice_script: v => String(v || '').slice(0, 1000),
    visual_prompts_json: v => (typeof v === 'string' ? v : JSON.stringify(Array.isArray(v) ? v.slice(0, 4) : [])),
    media_paths_json: v => (typeof v === 'string' ? v : JSON.stringify(Array.isArray(v) ? v.slice(0, 6) : [])),
    media_public_urls_json: v => (typeof v === 'string' ? v : JSON.stringify(v && typeof v === 'object' && !Array.isArray(v) ? v : {})),
    audio_path: v => (v ? String(v).slice(0, 300) : null),
    video_path: v => (v ? String(v).slice(0, 300) : null),
    status: v => (['draft', 'ready', 'published', 'discarded'].includes(v) ? v : 'draft'),
    published_at: v => (v ? String(v) : null),
    backflow_done: v => (v ? 1 : 0),
    external_item_id: v => (v ? String(v).slice(0, 120) : null),
    publish_mode: v => (v ? String(v).slice(0, 40) : null),
    publish_error: v => (v ? String(v).slice(0, 300) : null),
  };
  const sets = [];
  const vals = [];
  for (const [k, fn] of Object.entries(allowed)) {
    if (Object.prototype.hasOwnProperty.call(patch, k)) {
      sets.push(`${k} = ?`);
      vals.push(fn(patch[k]));
    }
  }
  if (!sets.length) return getSocialDraftById(id);
  sets.push('updated_at = CURRENT_TIMESTAMP');
  vals.push(id);
  getDb().prepare(`UPDATE companion_social_drafts SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return getSocialDraftById(id);
}

export function insertSocialReplyLog(companionId, entry = {}) {
  const dbRef = getDb();
  const info = dbRef.prepare(`
    INSERT INTO companion_social_reply_logs
      (companion_id, platform, draft_id, inbound_kind, inbound_summary, suggestions_json, chosen_reply, backflow_done)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    companionId,
    String(entry.platform || 'douyin').slice(0, 32),
    entry.draft_id ? Number(entry.draft_id) : null,
    entry.inbound_kind === 'dm' ? 'dm' : 'comment',
    String(entry.inbound_summary || '').slice(0, 500),
    JSON.stringify(Array.isArray(entry.suggestions) ? entry.suggestions : []),
    entry.chosen_reply ? String(entry.chosen_reply).slice(0, 300) : null,
    entry.backflow_done ? 1 : 0,
  );
  const row = dbRef.prepare('SELECT * FROM companion_social_reply_logs WHERE id = ?').get(info.lastInsertRowid);
  if (!row) return null;
  let suggestions = [];
  try { suggestions = JSON.parse(row.suggestions_json || '[]') || []; } catch {}
  return { ...row, suggestions, backflow_done: Boolean(row.backflow_done) };
}

export function listSocialReplyLogs(companionId, limit = 20) {
  const lim = Math.max(1, Math.min(50, Number(limit) || 20));
  return getDb().prepare(`
    SELECT * FROM companion_social_reply_logs
    WHERE companion_id = ?
    ORDER BY id DESC LIMIT ?
  `).all(companionId, lim).map(r => {
    let suggestions = [];
    try { suggestions = JSON.parse(r.suggestions_json || '[]') || []; } catch {}
    return { ...r, suggestions, backflow_done: Boolean(r.backflow_done) };
  });
}

export function markSocialReplyBackflow(id, chosenReply = null) {
  const info = getDb().prepare(`
    UPDATE companion_social_reply_logs
    SET backflow_done = 1, chosen_reply = COALESCE(?, chosen_reply)
    WHERE id = ?
  `).run(chosenReply ? String(chosenReply).slice(0, 300) : null, id);
  return info.changes > 0;
}

export function getSocialReplyLogById(id) {
  const row = getDb().prepare('SELECT * FROM companion_social_reply_logs WHERE id = ?').get(id);
  if (!row) return null;
  let suggestions = [];
  try { suggestions = JSON.parse(row.suggestions_json || '[]') || []; } catch {}
  return { ...row, suggestions, backflow_done: Boolean(row.backflow_done) };
}

export function hasSocialReplyLogForComment(companionId, externalCommentId) {
  if (!externalCommentId) return false;
  const row = getDb().prepare(`
    SELECT id FROM companion_social_reply_logs
    WHERE companion_id = ? AND external_comment_id = ?
      AND reply_status IN ('sent', 'ignored', 'pending')
    LIMIT 1
  `).get(companionId, String(externalCommentId));
  return Boolean(row);
}

export function updateSocialReplyLog(id, patch = {}) {
  const allowed = {
    external_comment_id: v => (v ? String(v).slice(0, 120) : null),
    external_item_id: v => (v ? String(v).slice(0, 120) : null),
    author_name: v => (v ? String(v).slice(0, 60) : null),
    chosen_reply: v => (v ? String(v).slice(0, 300) : null),
    sent_reply_text: v => (v ? String(v).slice(0, 300) : null),
    reply_status: v => (['draft', 'pending', 'sent', 'ignored', 'failed'].includes(v) ? v : 'draft'),
    backflow_done: v => (v ? 1 : 0),
  };
  const sets = [];
  const vals = [];
  for (const [k, fn] of Object.entries(allowed)) {
    if (Object.prototype.hasOwnProperty.call(patch, k)) {
      sets.push(`${k} = ?`);
      vals.push(fn(patch[k]));
    }
  }
  if (!sets.length) return getSocialReplyLogById(id);
  vals.push(id);
  getDb().prepare(`UPDATE companion_social_reply_logs SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return getSocialReplyLogById(id);
}

export function getSocialAutonomyState(companionId) {
  return getDb().prepare('SELECT * FROM companion_social_autonomy_state WHERE companion_id = ?').get(companionId) || null;
}

export function upsertSocialAutonomyState(companionId, fields = {}) {
  const cur = getSocialAutonomyState(companionId) || {};
  const pick = (k, def = null) => (Object.prototype.hasOwnProperty.call(fields, k) ? fields[k] : (cur[k] ?? def));
  const trim = (v, n) => (v == null ? null : String(v).slice(0, n));
  getDb().prepare(`
    INSERT INTO companion_social_autonomy_state (
      companion_id, next_post_check_at, last_post_at, post_count_today, post_count_date, last_post_note,
      next_comment_check_at, last_comment_check_at, reply_count_today, reply_count_date, last_comment_note,
      sidecar_alert, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(companion_id) DO UPDATE SET
      next_post_check_at = excluded.next_post_check_at,
      last_post_at = excluded.last_post_at,
      post_count_today = excluded.post_count_today,
      post_count_date = excluded.post_count_date,
      last_post_note = excluded.last_post_note,
      next_comment_check_at = excluded.next_comment_check_at,
      last_comment_check_at = excluded.last_comment_check_at,
      reply_count_today = excluded.reply_count_today,
      reply_count_date = excluded.reply_count_date,
      last_comment_note = excluded.last_comment_note,
      sidecar_alert = excluded.sidecar_alert,
      updated_at = CURRENT_TIMESTAMP
  `).run(
    companionId,
    pick('next_post_check_at'),
    pick('last_post_at'),
    pick('post_count_today', 0),
    pick('post_count_date'),
    trim(pick('last_post_note'), 240),
    pick('next_comment_check_at'),
    pick('last_comment_check_at'),
    pick('reply_count_today', 0),
    pick('reply_count_date'),
    trim(pick('last_comment_note'), 240),
    trim(pick('sidecar_alert'), 240),
  );
  return getSocialAutonomyState(companionId);
}
