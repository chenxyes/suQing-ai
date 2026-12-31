/**
 * Offline verification for M3-2B (P1-29, P1-30, P1-32):
 *  - P1-29: sticker reference normalization & async wishlist lock,
 *           image configured checks (custom/xai across visual_identity + photo_planner),
 *           wardrobe stylist note invalidation on mutations, try-on exclusivity,
 *           wardrobe stylist invalid-preset fallback
 *  - P1-30: Douyin comment retry on failed status, feed status scoping, topicHint non-stealing,
 *           async ffmpeg encoding, sau_cli draft_only contract,
 *           sidecar_alert retention + auto-pause, publish failure quota, comment backoff
 *  - P1-32: built-in image profile key/model override + no-fallback enforcement,
 *           vision fallback model & custom relay routing + testVisionProvider model isolation
 */
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tempDir = mkdtempSync(path.join(tmpdir(), 'm3-2b-check-'));
const origFetch = globalThis.fetch;

Object.assign(process.env, {
  DB_PATH: path.join(tempDir, 'bot.db'),
  XIYU_DATA_DIR: path.join(tempDir, 'data'),
  LOG_DIR: path.join(tempDir, 'logs'),
  PHOTO_VISUAL_IDENTITY_DIR: path.join(tempDir, 'visuals'),
  SOCIAL_STUDIO_DIR: path.join(tempDir, 'studio'),
  STICKERS_DIR: path.join(tempDir, 'stickers'),
  SIDECAR_ALLOW_LOCALHOST: 'true',
  WEATHER_LIVE_ENABLED: '0',
  IMAGE_BEAUTIFY_ENABLED: 'false',
});

// Sidecar mock server for P1-30
const mockSidecar = {
  mode: 'ok', // 'ok' | 'reply_login_required' | 'comments_502' | 'publish_500'
  published: [],
  replied: [],
  comments: [],
};
const sidecarApp = express();
sidecarApp.use(express.json());
sidecarApp.get('/comments/unreplied', (_req, res) => {
  if (mockSidecar.mode === 'comments_502') {
    return res.status(502).json({ ok: false, error: 'upstream bad gateway' });
  }
  return res.json({ ok: true, comments: mockSidecar.comments });
});
sidecarApp.post('/comments/reply', (req, res) => {
  if (mockSidecar.mode === 'reply_login_required') {
    return res.status(401).json({ ok: false, code: 'LOGIN_REQUIRED', error: 'Cookie 已失效' });
  }
  mockSidecar.replied.push(req.body);
  return res.json({ ok: true, reply_id: `rep_${mockSidecar.replied.length}` });
});
sidecarApp.post('/publish', (req, res) => {
  if (mockSidecar.mode === 'publish_500') {
    return res.status(500).json({ ok: false, error: 'sidecar internal error' });
  }
  mockSidecar.published.push(req.body);
  return res.json({ ok: true, item_id: `item_${mockSidecar.published.length}`, draft_only: req.body.draft_only });
});
const sidecarSrv = await new Promise(resolve => {
  const s = sidecarApp.listen(0, '127.0.0.1', () => resolve(s));
});
const sidecarUrl = `http://127.0.0.1:${sidecarSrv.address().port}`;

let dbMod;
try {
  dbMod = await import('../src/db.mjs');
  dbMod.getDb();

  const stickerMod = await import('../src/sticker_studio.mjs');
  const visualMod = await import('../src/visual_identity.mjs');
  const plannerMod = await import('../src/photo_planner.mjs');
  const wardrobeMod = await import('../src/wardrobe.mjs');
  const stylistMod = await import('../src/wardrobe_stylist.mjs');
  const douyinAutonomyMod = await import('../src/plugins/publishers/douyin_autonomy.mjs');
  const douyinStudioMod = await import('../src/plugins/publishers/douyin_studio.mjs');
  const sidecarBridgeMod = await import('../src/plugins/publishers/sidecar_bridge.mjs');
  const imageMod = await import('../src/providers/image.mjs');
  const visionMod = await import('../src/providers/vision.mjs');

  const acc = dbMod.createUserAccount({
    username: 'm32bt',
    email: 'm32b@localhost.local',
    passwordHash: 'fixture',
  });
  const accB = dbMod.createUserAccount({
    username: 'm32bt_b',
    email: 'm32b_b@localhost.local',
    passwordHash: 'fixture',
  });
  const compA = dbMod.createCompanionForAccount(acc.id, { name: '素清A', age: 22 });
  const compB = dbMod.createCompanionForAccount(accB.id, { name: '素清B', age: 22 });

  // ── 1. P1-29: Sticker Studio ref data URL & concurrent wishlist locking ──
  const refFile = path.join(tempDir, 'ref.png');
  const tinyPngBuf = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );
  const stickerPngBuf = Buffer.concat([tinyPngBuf, Buffer.alloc(64)]);
  writeFileSync(refFile, tinyPngBuf);
  let capturedRef = null;
  await stickerMod.generateStickerImageBuffer({
    companion: compA,
    emotion: 'happy',
    deps: {
      selectReferenceImage: () => refFile,
      imageGenerate: async (_prompt, opts) => {
        capturedRef = opts.referenceImage;
        return `data:image/png;base64,${stickerPngBuf.toString('base64')}`;
      },
    },
  });
  assert.match(String(capturedRef), /^data:image\/png;base64,/);

  const w1 = stickerMod.recordStickerWish({ tag: 'happy_m32b', companionId: compA.id, autoCollect: false });
  const w2 = stickerMod.recordStickerWish({ tag: 'shy_m32b', companionId: compA.id, autoCollect: false });
  const candDir = path.join(process.env.STICKERS_DIR, 'candidates');
  mkdirSync(candDir, { recursive: true });
  writeFileSync(path.join(candDir, 'c1.png'), tinyPngBuf);
  writeFileSync(path.join(candDir, 'c2.png'), tinyPngBuf);
  await Promise.all([
    stickerMod.fulfillStickerWish(w1.id, {
      deps: {
        collectCandidate: async () => {
          await new Promise(r => setTimeout(r, 25));
          return { file: 'c1.png', tags: ['happy_m32b'], emotion: 'happy', description: 'c1', source: 'test' };
        },
      },
    }),
    stickerMod.fulfillStickerWish(w2.id, {
      deps: {
        collectCandidate: async () => {
          await new Promise(r => setTimeout(r, 10));
          return { file: 'c2.png', tags: ['shy_m32b'], emotion: 'shy', description: 'c2', source: 'test' };
        },
      },
    }),
  ]);
  const wlJson = JSON.parse(readFileSync(path.join(process.env.STICKERS_DIR, 'wishlist.json'), 'utf8'));
  const readyIds = wlJson.wishes.filter(w => w.status === 'ready').map(w => w.id);
  assert.ok(readyIds.includes(w1.id) && readyIds.includes(w2.id), 'concurrent fulfillStickerWish must not lose updates');

  // ── 2. P1-29: isImageProviderConfigured(custom / xai) parity ────────────
  process.env.XAI_API_KEY = 'xai-test-key';
  assert.equal(plannerMod.isImageProviderConfigured('xai'), true);
  assert.equal(visualMod.isImageProviderConfigured('xai'), true);
  delete process.env.XAI_API_KEY;
  dbMod.setAppSetting('IMAGE_PROVIDER', 'custom');
  dbMod.setAppSetting('IMAGE_BASE_URL', 'https://img-relay.example.com/v1');
  dbMod.setAppSetting('IMAGE_API_KEY', 'sk-img-test');
  dbMod.setAppSetting('IMAGE_MODEL', 'gpt-image-1');
  assert.equal(plannerMod.isImageProviderConfigured(), true);
  assert.equal(visualMod.isImageProviderConfigured(), true);
  dbMod.deleteAppSetting('IMAGE_PROVIDER');
  dbMod.deleteAppSetting('IMAGE_BASE_URL');
  dbMod.deleteAppSetting('IMAGE_API_KEY');
  dbMod.deleteAppSetting('IMAGE_MODEL');

  // ── 3. P1-29: wardrobe stylist note clearing, exclusivity, invalid preset ─
  const top = dbMod.createWardrobeItem({ companionId: compA.id, slot: 'top', name: '白衬衫', status: 'wearing' });
  const bottom = dbMod.createWardrobeItem({ companionId: compA.id, slot: 'bottom', name: '牛仔裤', status: 'wearing' });
  const accItem = dbMod.createWardrobeItem({ companionId: compA.id, slot: 'hair_acc', name: '蝴蝶结发卡', status: 'wearing' });
  const dress = dbMod.createWardrobeItem({ companionId: compA.id, slot: 'dress', name: '碎花连衣裙', status: 'owned' });
  const full = dbMod.createWardrobeItem({ companionId: compA.id, slot: 'full_outfit', name: '水手套装', status: 'owned' });

  const dressComboSlots = wardrobeMod.getWardrobeTryonItems(compA.id, dress).map(i => i.id);
  assert.equal(dressComboSlots.includes(top.id), false, 'dress tryon must exclude wearing top');
  assert.equal(dressComboSlots.includes(bottom.id), false, 'dress tryon must exclude wearing bottom');
  assert.equal(dressComboSlots.includes(accItem.id), true, 'dress tryon keeps non-conflicting accessories');
  assert.deepEqual(wardrobeMod.getWardrobeTryonItems(compA.id, full).map(i => i.id), [full.id]);

  const noteKey = `wardrobe_stylist_note:${compA.id}`;
  dbMod.setAppSetting(noteKey, JSON.stringify({ note: 'cached', itemIds: [top.id] }));
  dbMod.updateWardrobeItem(compA.id, top.id, { tryonImagePath: '/tmp/foo.png' });
  assert.ok(dbMod.getAppSetting(noteKey), 'tryon image cache update must not clear stylist note');
  dbMod.wearWardrobeItem(compA.id, dress.id);
  assert.equal(dbMod.getAppSetting(noteKey), undefined, 'wearWardrobeItem must clear stylist note');

  dbMod.setAppSetting(noteKey, JSON.stringify({ note: 'cached2', itemIds: [dress.id] }));
  dbMod.updateWardrobeItem(compA.id, dress.id, { status: 'owned' });
  assert.equal(dbMod.getAppSetting(noteKey), undefined, 'unwear must clear stylist note');

  const outSet = dbMod.createWardrobeOutfitSet({ companionId: compA.id, name: '日常套', itemIds: [top.id, bottom.id] });
  dbMod.setAppSetting(noteKey, JSON.stringify({ note: 'cached3' }));
  dbMod.wearWardrobeOutfitSet(compA.id, outSet.id);
  assert.equal(dbMod.getAppSetting(noteKey), undefined, 'wearWardrobeOutfitSet must clear stylist note');

  dbMod.setAppSetting(noteKey, JSON.stringify({ note: 'cached4' }));
  dbMod.deleteWardrobeItem(compA.id, full.id);
  assert.equal(dbMod.getAppSetting(noteKey), undefined, 'deleteWardrobeItem must clear stylist note');

  const styled = await stylistMod.decideSuQingOutfitAndPose(dbMod.getCompanionById(compA.id), {
    allowPresets: true,
    weather: { city: 'Shanghai', tempC: 22, conditionZh: '晴', thermalTier: 'mild', preferredSeasons: ['春季', '秋季'] },
  }, {
    extractJson: async () => JSON.stringify({
      source: 'preset',
      preset_id: 'nonexistent_preset_id',
      wardrobe_ids: [top.id],
      pose_id: 'mirror_selfie',
      stylist_note: '即使 preset 不存在也要穿上我的白衬衫',
    }),
  });
  assert.ok(styled.items.some(i => i.id === top.id), 'invalid preset_id with valid wardrobe_ids must still apply outfit');
  assert.ok(styled.stylistNote.itemIds.includes(top.id), 'stylistNote.itemIds must remain populated');
  assert.match(styled.stylistNote.note, /白衬衫/);

  // ── 4. P1-30: Douyin DB scopes, studio, sidecar_bridge, autonomy ─────────
  const failLog = dbMod.insertSocialReplyLog(compA.id, {
    inbound_summary: 'test comment',
    suggestions: [],
    chosen_reply: 'hi',
  });
  dbMod.updateSocialReplyLog(failLog.id, { external_comment_id: 'cm_retry_1', reply_status: 'failed' });
  assert.equal(dbMod.hasSocialReplyLogForComment(compA.id, 'cm_retry_1'), false, 'failed reply log must allow retry');
  dbMod.updateSocialReplyLog(failLog.id, { reply_status: 'sent' });
  assert.equal(dbMod.hasSocialReplyLogForComment(compA.id, 'cm_retry_1'), true, 'sent reply log must deduplicate');

  const insertedFeed = dbMod.insertCompanionFeedItem(compA.id, {
    pluginId: 'test_feed',
    externalKey: 'feed_1',
    title: '咖啡新店',
    summary: '一家新开的咖啡店',
  });
  const feedId = insertedFeed.id;
  assert.equal(dbMod.markCompanionFeedItemStatus(feedId, 'used_social', compB.id), false, 'must not cross companion scope');
  assert.equal(dbMod.getDb().prepare('SELECT status FROM companion_feed_items WHERE id = ?').get(feedId).status, 'fresh');

  const draftTopic = await douyinStudioMod.generateDouyinDraft(dbMod.getCompanionById(compA.id), {
    topicHint: '自己突然想到写杯热拿铁',
    deps: {
      llm: async () => JSON.stringify({
        title: '热拿铁',
        caption: '雨天喝一杯热拿铁',
        hashtags: ['日常'],
        voice_script: '下雨啦，点了一杯热拿铁。',
        visual_prompts: ['latte on cafe table'],
      }),
    },
  });
  assert.equal(draftTopic.draft.source_feed_id, null);
  assert.equal(dbMod.getDb().prepare('SELECT status FROM companion_feed_items WHERE id = ?').get(feedId).status, 'fresh', 'topicHint draft must not steal fresh feed item');

  // Async ffmpeg render test
  let ffmpegAwaited = false;
  const rendered = await douyinStudioMod.renderDouyinDraftAssets(dbMod.getCompanionById(compA.id), draftTopic.draft, {
    deps: {
      generateImage: async () => `data:image/png;base64,${tinyPngBuf.toString('base64')}`,
      synthesizeTts: async () => Buffer.alloc(64, 7),
      detectFfmpeg: () => ({ available: true, version: 'mock' }),
      runFfmpeg: async (args) => {
        await new Promise(r => setTimeout(r, 15));
        const outPath = args[args.length - 1];
        writeFileSync(outPath, Buffer.from('mp4'));
        ffmpegAwaited = true;
        return { status: 0, stderr: '' };
      },
    },
  });
  assert.equal(ffmpegAwaited, true);
  assert.equal(rendered.draft.video_path, 'douyin_9x16.mp4');

  // sau_cli draft_only contract
  let execInvoked = false;
  await assert.rejects(
    sidecarBridgeMod.publishDraftViaSidecar(
      compA,
      rendered.draft,
      { mode: 'sau_cli', sau_bin: 'sau', sau_account: 'acct', draft_only: true },
      { draftOnly: true, deps: { execFile: async () => { execInvoked = true; } } },
    ),
    e => e.code === 'UNSUPPORTED_DRAFT_ONLY',
  );
  assert.equal(execInvoked, false, 'sau_cli must reject draft_only=true before running sau');
  const liveSau = await sidecarBridgeMod.publishDraftViaSidecar(
    compA,
    rendered.draft,
    { mode: 'sau_cli', sau_bin: 'sau', sau_account: 'acct', draft_only: false },
    { draftOnly: false, deps: { execFile: async () => { execInvoked = true; return { stdout: '', stderr: '' }; } } },
  );
  assert.equal(execInvoked, true);
  assert.equal(liveSau.draft_only, false);

  // Douyin autonomy patrol & post alerts/backoff/quota
  sidecarBridgeMod.saveDouyinSidecarConfig(compA.id, {
    enabled: true,
    config: {
      mode: 'http',
      base_url: sidecarUrl,
      auth_token: 'tok',
      auto_post: true,
      auto_publish: true,
      draft_only: false,
      daily_post_cap: 1,
      comment_patrol_enabled: true,
      auto_reply_comments: true,
      daily_reply_cap: 5,
    },
  });
  mockSidecar.mode = 'reply_login_required';
  mockSidecar.comments = [{ comment_id: 'cm_alert_1', item_id: 'it1', item_title: '测试', author_name: 'A', text: '不错呀' }];
  await douyinAutonomyMod.runAutonomousCommentPatrolForCompanion(dbMod.getCompanionById(compA.id), {
    force: true,
    deps: {
      replyDeps: { llm: async () => JSON.stringify({ friendly: '谢谢喜欢', playful: '嘿嘿', brief: '谢啦' }) },
    },
  });
  const afterAlertState = dbMod.getSocialAutonomyState(compA.id);
  assert.ok(afterAlertState.sidecar_alert, 'sidecar_alert must be retained when reply triggers needs_human_action');

  const pausedPost = await douyinAutonomyMod.runAutonomousDouyinPostForCompanion(dbMod.getCompanionById(compA.id), { force: false });
  assert.equal(pausedPost.action, 'skipped');
  assert.equal(pausedPost.reason, 'sidecar_alert');
  const pausedPatrol = await douyinAutonomyMod.runAutonomousCommentPatrolForCompanion(dbMod.getCompanionById(compA.id), { force: false });
  assert.equal(pausedPatrol.action, 'skipped');
  assert.equal(pausedPatrol.reason, 'sidecar_alert');

  // Transient comment fetch error backoff (15m -> 30m)
  dbMod.upsertSocialAutonomyState(compA.id, { sidecar_alert: null, next_comment_check_at: null });
  mockSidecar.mode = 'comments_502';
  const tBase = 1_800_000_000_000;
  await assert.rejects(douyinAutonomyMod.runAutonomousCommentPatrolForCompanion(dbMod.getCompanionById(compA.id), { now: new Date(tBase), force: false }));
  const b1 = dbMod.getSocialAutonomyState(compA.id).next_comment_check_at;
  assert.ok(b1 >= tBase + 15 * 60_000, 'first comment fetch error sets >= 15min backoff');
  await assert.rejects(douyinAutonomyMod.runAutonomousCommentPatrolForCompanion(dbMod.getCompanionById(compA.id), { now: new Date(b1 + 1000), force: false }));
  const b2 = dbMod.getSocialAutonomyState(compA.id).next_comment_check_at;
  assert.ok(b2 >= b1 + 1000 + 30 * 60_000, 'second consecutive error doubles backoff to >= 30min');

  // Publish failure consumes daily quota cap
  dbMod.upsertSocialAutonomyState(compA.id, { sidecar_alert: null, next_post_check_at: null, post_count_today: 0 });
  mockSidecar.mode = 'publish_500';
  const failPubRes = await douyinAutonomyMod.runAutonomousDouyinPostForCompanion(dbMod.getCompanionById(compA.id), {
    force: false,
    deps: {
      decisionLlm: async () => JSON.stringify({ decision: 'post', format: 'image_post', topic_hint: '午后奶茶' }),
      draftDeps: { llm: async () => JSON.stringify({ title: '奶茶', caption: '好喝', hashtags: ['奶茶'], voice_script: '好喝', visual_prompts: ['milk tea'] }) },
      renderDeps: { generateImage: async () => `data:image/png;base64,${tinyPngBuf.toString('base64')}`, detectFfmpeg: () => ({ available: false }) },
    },
  });
  assert.equal(failPubRes.action, 'paused_needs_human');
  assert.equal(dbMod.getSocialAutonomyState(compA.id).post_count_today, 1);
  const capAfterFail = await douyinAutonomyMod.runAutonomousDouyinPostForCompanion(dbMod.getCompanionById(compA.id), { force: false });
  assert.equal(capAfterFail.action, 'skipped');
  assert.equal(capAfterFail.reason, 'daily_cap');

  // ── 5. P1-32: Image profile key/model override + Vision fallback model ──
  const fetchCalls = [];
  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    fetchCalls.push({ url: urlStr, headers: init.headers || {}, body });

    if (urlStr.includes('open.bigmodel.cn/api/paas/v4/images/generations')) {
      return new Response(JSON.stringify({ data: [{ url: 'https://img.example.com/z.png' }] }), { status: 200 });
    }
    if (urlStr.includes('openrouter.ai/api/v1/chat/completions')) {
      return new Response(JSON.stringify({ choices: [{ message: { images: [{ image_url: { url: 'https://img.example.com/or.png' } }] } }] }), { status: 200 });
    }
    if (urlStr.includes('open.bigmodel.cn/api/paas/v4/chat/completions')) {
      return new Response('rate limit exceeded 429', { status: 429 });
    }
    if (urlStr.includes('api.minimax.chat/v1/chat/completions')) {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'minimax ok' } }] }), { status: 200 });
    }
    if (urlStr.includes('vision-relay.example.com/v1/chat/completions')) {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'custom relay ok' } }] }), { status: 200 });
    }
    if (urlStr.includes('dashscope.aliyuncs.com/compatible-mode/v1/chat/completions')) {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'qwen ok' } }] }), { status: 200 });
    }
    throw new Error(`Unexpected fetch URL in offline test: ${urlStr}`);
  };

  process.env.ZHIPU_API_KEY = 'env-zhipu-secret';
  process.env.OPENROUTER_API_KEY = 'env-or-secret';
  process.env.IMAGE_MODEL = 'env-global-model';
  const zProfile = imageMod.saveImageProfile({
    id: 'prof_zhipu_test',
    name: 'Zhipu Test Profile',
    provider: 'zhipu',
    model: 'cogview-4-profile',
    api_key: 'profile-zhipu-secret',
    edit_mode: 'none',
  });
  const orProfile = imageMod.saveImageProfile({
    id: 'prof_or_test',
    name: 'OR Test Profile',
    provider: 'openrouter',
    model: 'google/gemini-profile-image',
    api_key: 'profile-or-secret',
    edit_mode: 'multi',
  });

  await imageMod.imageGenerate('a cat', { imageProfileId: zProfile.id });
  const zCall = fetchCalls.at(-1);
  assert.equal(zCall.headers.Authorization, 'Bearer profile-zhipu-secret');
  assert.equal(zCall.body.model, 'cogview-4-profile');

  await imageMod.imageGenerate('a cat', { imageProfileId: orProfile.id });
  const orCall = fetchCalls.at(-1);
  assert.equal(orCall.headers.Authorization, 'Bearer profile-or-secret');
  assert.equal(orCall.body.model, 'google/gemini-profile-image');

  process.env.IMAGE_PROVIDER = 'zhipu';
  await assert.rejects(
    imageMod.imageGenerate('tryon', { referenceImage: 'data:image/png;base64,AA==', allowGenerationFallback: false }),
    /does not support reference-image/i,
  );
  await assert.rejects(
    imageMod.imageGenerate('tryon', {
      imageProfileId: imageMod.saveImageProfile({
        id: 'prof_zhipu_multi',
        name: 'Zhipu NoEdit',
        provider: 'zhipu',
        model: 'cogview-4',
        api_key: 'k',
        edit_mode: 'multi',
      }).id,
      referenceImage: 'data:image/png;base64,AA==',
      allowGenerationFallback: false,
    }),
    /does not support reference-image/i,
  );

  // Vision fallback model + custom fallback + testVisionProvider model isolation
  process.env.VISION_PROVIDER = 'zhipu';
  process.env.VISION_MODEL = 'glm-4v-plus';
  process.env.MINIMAX_API_KEY = 'mm-key';
  process.env.QWEN_API_KEY = 'qw-key';
  process.env.VISION_FALLBACK_PROVIDER = 'minimax';

  const mmRes = await visionMod.visionRecognize(tinyPngBuf, 'image/png', { throwOnError: true });
  assert.equal(mmRes, 'minimax ok');
  const mmCall = fetchCalls.at(-1);
  assert.equal(mmCall.body.model, 'abab7-chat-preview', 'fallback must use minimax defaultModel, not primary glm-4v-plus');

  process.env.VISION_FALLBACK_PROVIDER = 'custom';
  process.env.VISION_BASE_URL = 'https://vision-relay.example.com/v1';
  process.env.VISION_API_KEY = 'vr-key';
  dbMod.setAppSetting('VISION_MODEL', 'custom-vision-v1');
  // Test primary zhipu fails with 429 -> custom fallback routes to customVision
  const customRes = await visionMod.visionRecognize(tinyPngBuf, 'image/png', { throwOnError: true });
  assert.equal(customRes, 'custom relay ok');
  assert.ok(fetchCalls.at(-1).url.includes('vision-relay.example.com/v1/chat/completions'));

  dbMod.deleteAppSetting('VISION_MODEL');
  await visionMod.testVisionProvider('qwen');
  assert.equal(fetchCalls.at(-1).body.model, 'qwen-vl-plus', 'testVisionProvider(qwen) must use qwen defaultModel, not glm-4v-plus');

  console.log('ALL M3-2B CHECKS PASSED (14/14)');
} finally {
  globalThis.fetch = origFetch;
  sidecarSrv.close();
  try { dbMod?.getDb()?.close(); } catch {}
  rmSync(tempDir, { recursive: true, force: true });
}
