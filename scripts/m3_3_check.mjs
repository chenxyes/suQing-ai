/**
 * Offline verification for M3-3 (P2-1 ~ P2-16, excluding withdrawn P2-15):
 *  - P2-1: Grounded prompt extras (worksHint/emotionHint/arcDirective/shapingConfirmHint/realityFacts),
 *          bot.mjs mergeWechatAndCompanionHistory, proactive.mjs wardrobe/presence/date hints
 *  - P2-2: stripActionNarration preserves factual parentheses while removing action narration;
 *          companion.mjs removes contradictory use_kaomoji encouragement
 *  - P2-3: Qwen TTS QWEN_API_KEY fallback; voice_inbound timeout signal
 *  - P2-4: relational_diary / time_capsule / letter use companion.relationship_stage + safe_mode
 *  - P2-5: replaceUserWording preserves compound nouns (用户增长/用户体验/企业用户)
 *  - P2-6: eventDateKey handles explicit ISO-8601 Z strings safely
 *  - P2-7: computeInitiationRatio partitions LAG() by companion_id; computeTopicTendency newest 2000
 *  - P2-8: plan_tasks catch-up windows, ran pruning, and in-flight reentrancy lock
 *  - P2-9: sleep.mjs night-owl waking-day bucketing and jitter_min=0 respect
 *  - P2-10 / P2-11: dashboard.js auth wait + create.html whitelist & logout token removal
 *  - P2-12: resetVisualIdentity clears R2 refs; saveReferenceImage retains companion appearance
 *  - P2-13 / P2-14: countTodayPhotoMessages isolates shared wechat_user_id; empty PHOTO_TEST_HOUR guard
 *  - P2-16: insertPhotoLog runs only after accepted delivery with null category fallback
 */
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const tempDir = mkdtempSync(path.join(tmpdir(), 'm3-3-check-'));
Object.assign(process.env, {
  DB_PATH: path.join(tempDir, 'bot.db'),
  XIYU_DATA_DIR: path.join(tempDir, 'data'),
  LOG_DIR: path.join(tempDir, 'logs'),
  PHOTO_VISUAL_IDENTITY_DIR: path.join(tempDir, 'visuals'),
  PHOTO_ALBUM_DIR: path.join(tempDir, 'album'),
  WEATHER_LIVE_ENABLED: '0',
});

let dbMod;
try {
  dbMod = await import('../src/db.mjs');
  const db = dbMod.getDb();

  const { buildGroundedReplyPrompt } = await import('../src/reply_prompt.mjs');
  const { mergeWechatAndCompanionHistory } = await import('../src/bot.mjs');
  const { stripActionNarration } = await import('../src/ai.mjs');
  const { buildSystemPrompt } = await import('../src/companion.mjs');
  const { getTtsStatus } = await import('../src/providers/tts.mjs');
  const { replaceUserWording } = await import('../src/privacy_filter.mjs');
  const { eventDateKey } = await import('../src/event_memory.mjs');
  const { computeInitiationRatio, computeTopicTendency } = await import('../src/user_profile.mjs');
  const { isWithinMinuteWindow, runPlanTasksTick } = await import('../src/plan_tasks.mjs');
  const sleepMod = await import('../src/sleep.mjs');
  const visualMod = await import('../src/visual_identity.mjs');
  const plannerMod = await import('../src/photo_planner.mjs');
  const { runAlbumPhotoJob } = await import('../src/photo_album.mjs');
  const { generateRelationalDiaryForCompanion } = await import('../src/relational_diary.mjs');
  const { downloadInboundVoiceToMp3 } = await import('../src/voice_inbound.mjs');

  const acc = dbMod.createUserAccount({ username: 'm33u1', email: 'm33_1@localhost.local', passwordHash: 'x' });
  const comp1 = dbMod.createCompanionForAccount(acc.id, {
    name: '苏晴',
    age: 22,
    hair_style: '黑长直',
    eye_color: '琥珀色',
    relationship_stage: '朋友',
    use_kaomoji: 1,
  });

  // ── P2-1: Grounded prompt extras + merged history + proactive source ────
  const prompt = buildGroundedReplyPrompt(comp1, {
    context: {
      state: { activity: {}, mood: '开心', arcState: 'normal' },
      facts: {},
      events: [],
    },
    worksHint: '【近期作品】在看《去有风的地方》',
    emotionHint: '【情绪】心情很晴朗',
    arcDirective: '【关系温度】温柔一点',
    shapingConfirmHint: '【约定确认】记得叫他学长',
    realityFacts: '【★真实世界】今天小寒',
  });
  for (const snippet of ['去有风的地方', '心情很晴朗', '温柔一点', '记得叫他学长', '小寒']) {
    assert.ok(prompt.includes(snippet), `missing grounded snippet: ${snippet}`);
  }
  const merged = mergeWechatAndCompanionHistory(
    [{ direction: 'in', content: 'wx msg 1', created_at: '2026-12-30 10:00:00' }],
    [
      { role: 'user', content: 'wx msg 1', created_at: '2026-12-30 10:00:00' },
      { role: 'user', content: 'web msg 2', created_at: '2026-12-30 10:05:00' },
    ],
    20,
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[1].content, 'web msg 2');
  const proactiveSrc = readFileSync(path.resolve(process.cwd(), 'src/proactive.mjs'), 'utf8');
  assert.match(proactiveSrc, /wardrobeHint,\s*presenceHint,\s*dateModeHint/);

  // ── P2-2: stripActionNarration + use_kaomoji conflict ───────────────────
  assert.equal(stripActionNarration('有两个口味（草莓和抹茶）'), '有两个口味（草莓和抹茶）');
  assert.equal(stripActionNarration('好呀（脸红低头）'), '好呀');
  const sysPrompt = buildSystemPrompt(comp1, {});
  assert.equal(sysPrompt.includes('你喜欢用颜文字表达情绪'), false);

  // ── P2-3: Qwen TTS QWEN_API_KEY + voice_inbound timeout ─────────────────
  process.env.TTS_PROVIDER = 'qwen';
  delete process.env.DASHSCOPE_API_KEY;
  process.env.QWEN_API_KEY = 'qwen-tts-key';
  assert.equal(getTtsStatus().configured, true);
  delete process.env.QWEN_API_KEY;
  delete process.env.TTS_PROVIDER;

  const origFetch = globalThis.fetch;
  let capturedSignal = null;
  globalThis.fetch = async (_url, init) => {
    capturedSignal = init?.signal || null;
    throw new Error('aborted offline');
  };
  await assert.rejects(
    downloadInboundVoiceToMp3({ media: { full_url: 'https://example.com/v.silk', aes_key: 'AAAA' } }),
    /aborted offline/,
  );
  globalThis.fetch = origFetch;
  assert.ok(capturedSignal instanceof AbortSignal, 'voice_inbound fetch must pass AbortSignal.timeout');

  // ── P2-4: relational_diary / time_capsule / letter stage + redaction ────
  for (const relPath of ['src/relational_diary.mjs', 'src/time_capsule.mjs', 'src/letter.mjs']) {
    const src = readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
    assert.equal(src.includes('companion.stage'), false, `${relPath} must not read non-existent companion.stage`);
  }
  const rdSrc = readFileSync(path.resolve(process.cwd(), 'src/relational_diary.mjs'), 'utf8');
  assert.match(rdSrc, /wa\.bot_id\s*=\s*c\.bot_id/);
  assert.match(rdSrc, /redactSensitiveInfo/);
  const rEmpty = await generateRelationalDiaryForCompanion(comp1.id, { dateKey: '2026-12-29' });
  assert.match(rEmpty.skipped, /too-few-turns/);

  // ── P2-5: replaceUserWording compound protection ─────────────────────────
  assert.equal(
    replaceUserWording('我在做用户增长和用户体验，用户喜欢喝咖啡', '他'),
    '我在做用户增长和用户体验，他喜欢喝咖啡',
  );
  assert.equal(replaceUserWording('用户协议与企业用户都要看，陪用户散步', '哥哥'), '用户协议与企业用户都要看，陪哥哥散步');

  // ── P2-6: eventDateKey with Z ISO timestamp ─────────────────────────────
  assert.equal(eventDateKey('2026-12-29T16:30:00.000Z'), '2026-12-30');

  // ── P2-7: computeInitiationRatio PARTITION BY & computeTopicTendency ────
  const cSecondRes = db.prepare(`INSERT INTO companions (user_id, bot_id, name) VALUES (?, 'bot_2', '苏晴二号')`).run(acc.id);
  const comp2Id = Number(cSecondRes.lastInsertRowid);
  db.prepare(`INSERT INTO companion_conversation_turns (companion_id, role, content, created_at) VALUES (?, 'user', '工作', '2026-12-30 10:00:00')`).run(comp1.id);
  db.prepare(`INSERT INTO companion_conversation_turns (companion_id, role, content, created_at) VALUES (?, 'user', '旅游', '2026-12-30 10:05:00')`).run(comp2Id);
  const ratio = computeInitiationRatio(acc.id);
  // First turn of BOTH comp1 and comp2 must count as user_initiated (prev_at IS NULL per companion_id)
  assert.equal(ratio.user_initiated, 2);
  assert.equal(computeTopicTendency(acc.id).topics.work.hits, 1);

  // ── P2-8: plan_tasks catch-up window + reentrancy lock + ran pruning ────
  assert.equal(isWithinMinuteWindow(17, 15, 15), true);
  assert.equal(isWithinMinuteWindow(30, 15, 15), false);
  const ranJobs1 = [];
  await runPlanTasksTick(new Date('2026-12-30T00:17:00+08:00'), { onRun: async (name) => ranJobs1.push(name) });
  assert.ok(ranJobs1.includes('daily-summary'), 'drifted 00:17 should catch up 00:15 daily-summary');
  const ranJobs2 = [];
  await runPlanTasksTick(new Date('2026-12-30T00:18:00+08:00'), { onRun: async (name) => ranJobs2.push(name) });
  assert.equal(ranJobs2.includes('daily-summary'), false, 'must not re-run daily-summary on same day');
  let concurrentResult;
  await runPlanTasksTick(new Date('2026-12-31T00:17:00+08:00'), {
    onRun: async (name) => {
      if (name === 'daily-summary') {
        concurrentResult = await runPlanTasksTick(new Date('2026-12-31T00:18:00+08:00'), { onRun: async () => {} });
      }
    },
  });
  assert.equal(concurrentResult?.skipped, 'in_flight');

  // ── P2-9: sleep.mjs night-owl waking-day bucketing & jitter_min=0 ───────
  sleepMod.recordUserActivitySample(comp1.id, Date.parse('2026-12-29T20:00:00+08:00'));
  sleepMod.recordUserActivitySample(comp1.id, Date.parse('2026-12-30T01:30:00+08:00'));
  const samples = JSON.parse(sleepMod.getSleepRow(comp1.id).observed_samples_json);
  const dec29 = samples.find(s => s.date === '2026-12-29');
  const dec30 = samples.find(s => s.date === '2026-12-30');
  assert.equal(dec29?.first_msg, '20:00');
  assert.equal(dec29?.last_msg, '01:30');
  assert.equal(dec30, undefined, '01:30 chat must not start next day first_msg');
  sleepMod.setUserSchedule(comp1.id, { bed_time: '23:00', wake_time: '07:30', jitter_min: 0 });
  const noJitter = sleepMod.getOrRefreshTodaySchedule(comp1.id, Date.parse('2026-12-30T12:00:00+08:00'));
  assert.equal(noJitter.today_bed_at, Date.parse('2026-12-30T23:00:00+08:00'));
  assert.equal(noJitter.today_wake_at, Date.parse('2026-12-31T07:30:00+08:00'));

  // ── P2-10 & P2-11: dashboard.js & create.html syntax + contracts ────────
  const dashJs = readFileSync(path.resolve(process.cwd(), 'public/app/dashboard.js'), 'utf8');
  new vm.Script(dashJs, { filename: 'public/app/dashboard.js' });
  assert.match(dashJs, /await authReadyPromise/);
  assert.equal(dashJs.includes('/api/me/companion?user_id='), false);

  const createHtml = readFileSync(path.resolve(process.cwd(), 'public/app/create.html'), 'utf8');
  for (const [, code] of createHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)) {
    if (code.trim()) new vm.Script(code, { filename: 'public/app/create.html' });
  }
  assert.equal(createHtml.includes('Object.assign(state, config)'), false);
  assert.match(createHtml, /EDITABLE_STATE_KEYS/);
  assert.match(createHtml, /localStorage\.removeItem\('xiyu_token'\)/);

  // ── P2-12: resetVisualIdentity R2 cleanup + saveReferenceImage specs ────
  const dummyPng = path.join(tempDir, 'avatar.png');
  writeFileSync(dummyPng, Buffer.alloc(32, 1));
  dbMod.setAppSetting(`visual_ref_r2_ref:${comp1.id}`, 'r2://refs/old.png');
  dbMod.setAppSetting(`visual_ref_public_url:${comp1.id}`, 'https://cdn.example.com/old.png');
  visualMod.resetVisualIdentity(comp1.id);
  assert.equal(dbMod.getAppSetting(`visual_ref_r2_ref:${comp1.id}`), undefined);
  assert.equal(dbMod.getAppSetting(`visual_ref_public_url:${comp1.id}`), undefined);
  visualMod.saveReferenceImage(comp1.id, dummyPng);
  const rebuilt = visualMod.getVisualIdentity(comp1.id);
  assert.match(JSON.stringify(rebuilt.identitySpec), /黑长直|琥珀色/);

  // ── P2-13 & P2-14: countTodayPhotoMessages & PHOTO_TEST_HOUR="" ─────────
  const sharedWx = 'wx_shared_user';
  const albumPhoto = dbMod.createAlbumPhotoJob({
    companionId: comp1.id,
    recipientId: sharedWx,
    botId: 'bot_1',
    requestId: 'req_shared_1',
    kind: 'selfie',
    itemIds: [],
    autoSend: true,
    sourceChannel: 'wechat',
  });
  dbMod.markAlbumPhotoReady(albumPhoto.id, { filePath: dummyPng, width: 100, height: 100 });
  const delivRow = dbMod.createPhotoDelivery({ photoId: albumPhoto.id, reason: 'initial' });
  dbMod.updatePhotoDeliveryStatus(delivRow.id, { status: 'accepted', acceptedAt: Date.now() });
  assert.equal(plannerMod.countTodayPhotoMessages({ id: comp1.id, wechat_user_id: sharedWx, bot_id: 'bot_1' }), 1);
  assert.equal(plannerMod.countTodayPhotoMessages({ id: comp2Id, wechat_user_id: sharedWx, bot_id: 'bot_2' }), 0);

  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-30T14:20:00+08:00') });
  process.env.PHOTO_TEST_HOUR = '';
  let daytimePrompt = '';
  await plannerMod.planPhotoMessage(
    {
      companion: comp1,
      trigger: 'user_request',
      imageProviderAvailable: true,
      cooldownState: { allowed: true, reasons: [] },
    },
    {
      weather: null,
      llm: async ({ prompt: p }) => {
        daytimePrompt = p;
        return JSON.stringify({ shouldSendPhoto: false, mode: 'text_only', caption: '稍等' });
      },
    },
  );
  assert.match(daytimePrompt, /14:20/);
  mock.timers.reset();
  delete process.env.PHOTO_TEST_HOUR;

  // ── P2-16: insertPhotoLog only after accepted delivery, category null ───
  const sharp = (await import('sharp')).default;
  const realPng = await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 200, g: 150, b: 160 } } }).png().toBuffer();
  const imgFile1 = path.join(tempDir, 'album_fail.png');
  const imgFile2 = path.join(tempDir, 'album_ok.png');
  writeFileSync(imgFile1, realPng);
  writeFileSync(imgFile2, realPng);

  const countPhotoLogs = (cid) => {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='companion_photo_log'").get();
    if (!exists) return 0;
    return db.prepare('SELECT COUNT(*) AS n FROM companion_photo_log WHERE companion_id = ?').get(cid).n;
  };
  assert.equal(countPhotoLogs(comp2Id), 0);

  const albumDepsBase = {
    getActiveWechatBinding: () => ({ companion_id: comp2Id, bot_id: 'bot_2', wechat_user_id: sharedWx }),
    uploadFile: async () => ({ item: { type: 2 } }),
  };

  const failJob = await runAlbumPhotoJob({
    companionId: comp2Id,
    botId: 'bot_2',
    recipientId: sharedWx,
    requestId: 'p216_fail',
    kind: 'selfie',
    itemIds: [],
    autoSend: true,
    sourceChannel: 'wechat',
    generate: async () => ({ filePath: imgFile1 }),
    deps: {
      ...albumDepsBase,
      sendMessageItemDetailed: async () => ({ ok: false, status: 'failed' }),
    },
  });
  assert.equal(failJob.delivery.ok, false);
  assert.equal(countPhotoLogs(comp2Id), 0, 'failed delivery must not log photo');

  const okJob = await runAlbumPhotoJob({
    companionId: comp2Id,
    botId: 'bot_2',
    recipientId: sharedWx,
    requestId: 'p216_ok',
    kind: 'selfie',
    itemIds: [],
    autoSend: true,
    sourceChannel: 'wechat',
    generate: async () => ({ filePath: imgFile2 }),
    deps: {
      ...albumDepsBase,
      sendMessageItemDetailed: async () => ({ ok: true, status: 'accepted' }),
    },
  });
  assert.equal(okJob.delivery.ok, true);
  assert.equal(countPhotoLogs(comp2Id), 1);
  const okLogs = db.prepare('SELECT * FROM companion_photo_log WHERE companion_id = ?').all(comp2Id);
  assert.equal(okLogs.length, 1);
  assert.equal(okLogs[0].category, null, 'user selfie must not pollute category stats with photo.kind');

  console.log('ALL M3-3 CHECKS PASSED (15/15)');
} finally {
  mock.timers.reset();
  try { dbMod?.getDb()?.close(); } catch {}
  rmSync(tempDir, { recursive: true, force: true });
}
