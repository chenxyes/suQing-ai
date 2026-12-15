/** 相册工具离线验收。真实 SQLite、Sharp 和投递流程，仅注入模型、外部传输与付费任务入口。 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const corpus = JSON.parse(readFileSync(new URL('./fixtures/photo_album_intent_corpus.json', import.meta.url)));
const root = mkdtempSync(join(tmpdir(), 'album-tools-'));
const env = { ...process.env };
Object.assign(process.env, {
  DB_PATH: join(root, 'test.db'), LOG_DIR: root, LOG_LEVEL: 'error',
  PHOTO_SEND_ENABLED: '1', PHOTO_DAILY_LIMIT_PER_COMPANION: '0', WEATHER_LIVE_ENABLED: '0',
  IMAGE_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'fixture',
});
let db;
try {
  const dao = await import('../src/db.mjs');
  const { SOLO_POSES, COUPLE_POSES } = await import('../src/pose_outfit_library.mjs');
  const {
    ALBUM_TOOL_DEFINITIONS, buildAlbumToolContext, classifyAlbumActionFallback,
    detectAlbumExplicitFastPath, executeAlbumToolCall, formatAlbumPromptBlock,
  } = await import('../src/photo_album_tools.mjs');
  const tools = ['resend_photo', 'photo_status', 'cancel_photo', 'retake_photo', 'take_new_photo'];
  assert.deepEqual(ALBUM_TOOL_DEFINITIONS.map(t => t.name).sort(), [...tools].sort());
  for (const group of [...tools, 'negative_none', 'clarify_ambiguous', 'pose_mapping']) {
    const texts = corpus[group].map(row => typeof row === 'string' ? row : row.text);
    assert.ok(new Set(texts).size >= (['pose_mapping', 'clarify_ambiguous'].includes(group) ? 15 : 25), group);
    for (const text of texts) assert.equal(detectAlbumExplicitFastPath(text), null, text);
  }
  for (const pose of [...SOLO_POSES, ...COUPLE_POSES]) {
    assert.ok(corpus.pose_mapping.some(row => row.poseId === pose.id), pose.id);
  }
  assert.equal(detectAlbumExplicitFastPath('取消照片 ID: abc-123').name, 'cancel_photo');
  assert.equal(detectAlbumExplicitFastPath('查询 request_id: abc-123').arguments.request_id, 'abc-123');

  db = dao.getDb();
  db.exec(`
    INSERT INTO users(id,wechat_user_id) VALUES (1,'wx');
    INSERT INTO companions(id,user_id,bot_id) VALUES (1,1,'bot'),(2,1,'other');
    INSERT INTO wechat_accounts(bot_id, bot_token, wechat_user_id, companion_id) VALUES ('bot','test','wx',1);
  `);
  const companion = dao.getCompanionById(1);
  const scope = { companionId: 1, recipientId: 'wx', botId: 'bot' };
  const context = (extra = {}) => buildAlbumToolContext({ companion, scope, ...extra });
  const logs = [], uploads = [], replacements = [], newPhotos = [];
  const log = (_level, line) => logs.push(line);
  const deps = {
    log, isBusy: () => false,
    startReplacement(target, action) { replacements.push({ target, action }); return true; },
    startNewPhoto(options) { newPhotos.push(options); return true; },
  };
  const job = {
    ...scope, kind: 'selfie', ctx: { botId: 'bot', token: 'fixture' }, contextToken: 'fixture',
    deps: {
      async uploadFile(options) { uploads.push(options); return { item: { type: 2 } }; },
      async sendMessageItemDetailed() { return { status: 'accepted' }; },
    },
  };
  const png = await sharp({ create: { width: 80, height: 80, channels: 3, background: '#a52' } }).png().toBuffer();
  function ready(extra) {
    const photo = dao.createAlbumPhotoJob({ ...job, ...extra });
    const filePath = join(root, photo.id + '.png');
    writeFileSync(filePath, png);
    return dao.markAlbumPhotoReady(photo.id, { filePath });
  }
  async function execute(name, args = {}, extra = {}) {
    const count = logs.length;
    const outcome = await executeAlbumToolCall({
      call: { name, arguments: args }, companion, job, userText: '这张照片', albumContext: context(), deps, ...extra,
    });
    assert.equal(logs.length, count + 1);
    assert.ok(logs.at(-1).includes('outcome=' + outcome.status));
    assert.notEqual(outcome.status, 'tool_failed');
    return outcome;
  }

  // 多天前的照片不能被无指代的付费重拍劫持；30 分钟延续窗口独立于 10 分钟自动发送窗口。
  assert.equal(context().hasAnyAlbumPhoto, false);
  const first = ready({ poseId: 'mirror_peace' });
  const age = minutes => db.prepare('UPDATE companion_photo_album SET ready_at=?, created_at=? WHERE id=?')
    .run(Date.now() - minutes * 60_000, Date.now() - minutes * 60_000, first.id);
  age(3 * 24 * 60);
  assert.equal(context().hasRecentContext, false);
  const stale = await execute('retake_photo', { confidence: 'high' });
  assert.equal(stale.status, 'clarify_stale_target');
  assert.equal(stale.mutated, false);
  assert.match(stale.fallbackReply, /[？?]/);
  assert.equal((await execute('cancel_photo')).status, 'nothing_to_cancel');
  assert.equal(dao.getAlbumPhotoById(first.id).auto_send, 1);
  age(20);
  assert.equal(context().hasRecentContext, true);
  for (const confidence of [undefined, 'low', 'medium', 'unexpected']) {
    const outcome = await execute('retake_photo', { confidence });
    assert.equal(outcome.status, 'clarify_resend_or_retake');
    assert.equal(outcome.toolResult.status, 'clarify_needed');
    assert.match(outcome.fallbackReply, /[？?]/);
    assert.equal(outcome.mutated, false);
  }
  assert.equal(dao.getAlbumPhotoById(first.id).is_superseded, 0);
  assert.equal((await execute('take_new_photo', { confidence: 'low' })).status, 'clarify_new_photo');
  assert.equal((await execute('take_new_photo', { confidence: 'high' }, { deps: { ...deps, isBusy: () => true } })).status, 'busy');
  assert.equal((await execute('retake_photo', { confidence: 'high' }, {
    deps: { ...deps, escalationLevel: () => ({ level: 2 }) },
  })).status, 'blocked');
  const limited = { ...deps, getPhotoGateState: () => ({ allowed: false, reasons: ['daily limit'] }) };
  assert.equal((await execute('retake_photo', { confidence: 'high' }, { deps: limited })).status, 'blocked');
  assert.equal((await execute('take_new_photo', { confidence: 'high' }, { deps: limited })).status, 'blocked');
  assert.equal(replacements.length + newPhotos.length, 0);

  // 注入其他归属的 ID、无效工具及不可发送场景都不能触发投递或生图。
  for (const foreign of [{ companionId: 2 }, { botId: 'other' }, { recipientId: 'other' }]) {
    const row = ready(foreign);
    for (const name of ['resend_photo', 'retake_photo', 'cancel_photo', 'photo_status']) {
      const args = { ...foreign, photo_id: row.id, confidence: 'high' };
      assert.equal((await execute(name, args)).status, 'not_found');
    }
    assert.equal(dao.getAlbumPhotoById(row.id).auto_send, 1);
    assert.ok(!formatAlbumPromptBlock(context()).includes(row.id));
  }
  assert.equal((await execute('delete_album')).status, 'invalid_call');
  assert.equal((await execute('resend_photo', { _parseError: true })).status, 'invalid_call');
  assert.equal((await execute('resend_photo', {}, { userText: '裸照' })).status, 'blocked');
  process.env.PHOTO_SEND_ENABLED = '0';
  assert.equal((await execute('resend_photo')).status, 'blocked');
  process.env.PHOTO_SEND_ENABLED = '1';
  assert.equal(uploads.length + replacements.length + newPhotos.length, 0);

  // 同一句话由真实相册状态消歧。对话历史和动态目录必须一同送入降级分类器。
  const recentMessages = Array.from({ length: 8 }, (_, i) => ({ role: 'user', content: '历史消息' + i }));
  const classify = (userText, extractStructuredInfo, albumContext = context()) =>
    classifyAlbumActionFallback({ userText, recentMessages, albumContext, deps: { log, extractStructuredInfo } });
  const statusOrResend = async () => {
    let prompt, input;
    const call = await classify('照片呢？', async (system, user) => {
      prompt = system;
      input = user;
      return JSON.stringify({ action: system.includes('"hasActiveGenerating":true') ? 'photo_status' : 'resend_photo' });
    });
    assert.ok(input.includes('历史消息2') && input.includes('历史消息7') && !input.includes('历史消息1'));
    assert.ok(prompt.includes(formatAlbumPromptBlock(context())));
    return execute(call.name, call.arguments, { source: 'fallback_classifier', userText: '照片呢？' });
  };
  const active = dao.createAlbumPhotoJob({ ...job, createdAt: Date.now() - 70_000 });
  assert.equal(context().activeJobs[0].id, active.id);
  const waiting = await statusOrResend();
  assert.equal(waiting.status, 'still_generating');
  assert.ok(waiting.toolResult.elapsedSec >= 70);
  assert.equal(uploads.length, 0);
  const loopId = dao.saveOpenLoop({ companionId: 1, title: '答应拍照', loopKind: 'her_promise' });
  dao.linkAlbumPromise(active.id, loopId);
  assert.equal((await execute('cancel_photo')).status, 'cancelled');
  assert.equal(dao.getAlbumPhotoById(active.id).auto_send, 0);
  assert.equal(dao.listOpenLoops(1, { status: 'dismissed' })[0].id, loopId);
  dao.markAlbumPhotoFailed(active.id, { errorMessage: 'offline' });
  assert.equal((await execute('photo_status')).status, 'gen_failed');
  const unsent = ready({ poseId: 'full_stride' });
  assert.equal((await execute('photo_status')).status, 'delivered');
  assert.equal(context().latestPhoto.delivered, true);
  assert.equal((await statusOrResend()).status, 'delivered');
  assert.equal(uploads.length, 2);
  assert.equal((await sharp(uploads[0].data).metadata()).format, 'jpeg');
  assert.deepEqual(readFileSync(unsent.file_path), png);
  assert.equal(replacements.length + newPhotos.length, 0);
  const explicit = '重发照片 ID: ' + first.id;
  const fast = detectAlbumExplicitFastPath(explicit);
  assert.equal((await execute(fast.name, fast.arguments, { userText: explicit, source: 'fast_path' })).status, 'delivered');
  assert.equal(dao.hasAcceptedDelivery(first.id), true);
  assert.ok(!logs.at(-1).includes(first.id));
  assert.equal(await classify('文本', async () => '{bad JSON'), null);
  assert.equal(await classify('文本', async () => ({ action: 'delete_album' })), null);

  // 逐条回放模型输出，核验目录、提示、分类、白名单和执行参数。语义命中率由实网评估另测。
  const before = context();
  for (const row of corpus.pose_mapping) {
    if (row.poseLabel) dao.createCustomPose({ id: row.poseId, label: row.poseLabel, descZh: row.desc });
    if (row.expressionLabel) dao.createCustomExpression({ id: row.expressionId, label: row.expressionLabel });
  }
  assert.ok(!before.availablePoses.some(p => p.id === 'custom_heart'));
  assert.ok(context().availablePoses.some(p => p.id === 'custom_heart'));
  const date = context({ activeDateSession: { id: 1 } });
  assert.ok(date.availablePoses.every(p => p.kind === 'couple'));
  for (const row of corpus.pose_mapping) {
    const state = row.poseId?.startsWith('couple_') ? date : context();
    const entry = row.poseId ? state.availablePoses.find(p => p.id === row.poseId)
      : state.availableExpressions.find(e => e.id === row.expressionId);
    assert.ok(entry?.label, row.text);
    const call = await classify(row.text, async system => {
      if (!system.includes(entry.label) || !system.includes(entry.id)) return { action: 'none' };
      return { action: 'retake_photo', confidence: 'high', pose_id: row.poseId || 'none', expression_id: row.expressionId || 'none' };
    }, state);
    assert.equal(call?.name, 'retake_photo');
    const started = await execute(call.name, call.arguments, { source: 'fallback_classifier', albumContext: state, userText: row.text });
    assert.equal(started.status, 'retake_started');
    assert.equal(started.mutated, true);
    const { action } = replacements.at(-1);
    assert.equal(action.poseId, row.poseId || null);
    assert.equal(action.expressionId, row.expressionId || null);
  }
  const unknown = { confidence: 'high', pose_id: 'not-in-library', expression_id: 'none', pose_hint: '张开手臂' };
  assert.equal((await execute('retake_photo', unknown)).status, 'retake_started');
  assert.equal(replacements.at(-1).action.poseId, null);
  assert.equal(replacements.at(-1).action.expressionId, null);
  assert.equal(replacements.at(-1).action.poseHint, unknown.pose_hint);
  const newShot = await execute('take_new_photo', {
    confidence: 'medium', scene_hint: '公园', pose_id: 'custom_heart', expression_id: 'custom_grin',
  }, { userText: '拍一张 13812345678 test@example.com\nsecret' });
  assert.equal(newShot.status, 'new_photo_started');
  assert.equal(newPhotos.length, 1);
  assert.equal(newPhotos[0].sceneHint, '公园');
  assert.equal(newPhotos[0].poseId, 'custom_heart');
  assert.equal(newPhotos[0].expressionId, 'custom_grin');
  assert.doesNotMatch(logs.at(-1), /13812345678|example.com|secret|\n/);
  for (const line of logs) {
    assert.match(line, /^\[AlbumIntent\] source=(fast_path|tool_call|fallback_classifier) action=\w+ confidence=\w+ outcome=\w+ pose=\S+ expr=\S+ hasActive=[01] latestStatus=\w+ preview="/);
    assert.ok(JSON.parse(line.split(' preview=')[1]).length <= 30);
  }
  console.log('photo_album_tool_check: corpus, catalogs, actions, guards, state and redacted audit passed');
} finally {
  db?.close();
  rmSync(root, { recursive: true, force: true });
}

// 新进程隔离数据库单例、模型能力缓存与网络 mock。
execFileSync(process.execPath, [fileURLToPath(new URL('./photo_album_turn_check.mjs', import.meta.url))], { stdio: 'inherit', env });
