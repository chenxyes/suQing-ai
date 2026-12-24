/** 运行微信整轮，真实模型协议与审查，付费生图与外部投递均在本地替代。 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';

const root = mkdtempSync(join(tmpdir(), 'album-turn-'));
const requests = [];
let respond;
const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  requests.push(body);
  const message = respond(body);
  res.setHeader('content-type', 'application/json');
  if (message.error) {
    res.statusCode = message.status;
    return res.end(JSON.stringify({ error: { message: message.error } }));
  }
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', ...message },
    finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
Object.assign(process.env, {
  DB_PATH: join(root, 'test.db'), LOG_DIR: root, LOG_LEVEL: 'error', CHAT_PROVIDER: 'openai-compatible',
  CHAT_MODEL: 'fixture', CHAT_AUX_PROVIDER: '', CHAT_AUX_MODEL: '', CHAT_STREAM: 'false',
  OPENAI_COMPATIBLE_BASE_URL: 'http://127.0.0.1:' + server.address().port + '/v1',
  OPENAI_COMPATIBLE_API_KEY: 'fixture', CHAT_TOOL_CALLING_ENABLED: 'auto', PROVIDER_RETRY_MAX: '1',
  WEATHER_LIVE_ENABLED: '0', PHOTO_SEND_ENABLED: '1', BEHAVIOR_REVIEW_MODE: 'all',
});
let db;
try {
  const { scrubPhotoImpersonation } = await import('../src/moderation.mjs');
  const { createTurnHarness } = await import('./behavior_bot_check.mjs');
  const dao = await import('../src/db.mjs');
  const album = await import('../src/photo_album_tools.mjs');
  const { generateReply, generateReplyWithTools } = await import('../src/ai.mjs');
  const { generateGroundedReply } = await import('../src/reply_pipeline.mjs');
  const { resetToolCapabilityCache } = await import('../src/providers/chat.mjs');
  db = dao.getDb();
  db.exec(`
    INSERT INTO users(id,wechat_user_id) VALUES (1,'fixture');
    INSERT INTO companions(id,user_id,bot_id) VALUES (1,1,'b');
    INSERT INTO wechat_accounts(bot_id,bot_token,wechat_user_id,companion_id) VALUES ('b','test','fixture',1);
  `);
  const scope = { companionId: 1, recipientId: 'fixture', botId: 'b', kind: 'selfie' };
  const filePath = join(root, 'original.png');
  await sharp({ create: { width: 80, height: 80, channels: 3, background: '#256' } }).png().toFile(filePath);
  const duplicate = '之前那张我已经仔细看过了呀';
  const cases = {
    photo_status: ['照片呢？', 'still_generating', '还在拍呢，等我一下呀'],
    resend_photo: ['照片呢？', 'delivered', '把刚才拍的那张重新发你啦～'],
    cancel_photo: ['算了不用发了', 'cancelled', '好，那先不发啦'],
    retake_photo: ['换个姿势重拍', 'retake_started', '好呀，我换个姿势给你重拍一张'],
    take_new_photo: ['现在出门拍张新的吧', 'new_photo_started', '好呀，我去拍一张给你'],
  };
  async function check(mode, name, option = '') {
    requests.length = 0;
    const [userText, status, reply] = option === 'makeup'
      ? ['拍好了吗？', 'delivered', cases.resend_photo[2]] : cases[name];
    const { context, turn, run, seen, pendingBursts } = createTurnHarness(mode);
    const outcomes = [], effects = [], reviews = [];
    let preempt = 0, retry = 0, scrubCalls = 0;
    const fallback = ['unsupported', 'cached', 'disabled'].includes(option);
    const args = ['retake_photo', 'take_new_photo'].includes(name) ? { confidence: 'high' } : {};
    respond = ({ tools, messages }) => {
      const system = messages[0].content;
      if (system.includes('聊天输出审查器')) {
        reviews.push(JSON.parse(messages.at(-1).content));
        const revise = option === 'duplicate' && reviews.length === 1;
        return { content: JSON.stringify(revise ? { decision: 'revise', reasons: ['style'], reply: duplicate }
          : { decision: 'keep', reasons: [] }) };
      }
      if (system.includes('相册意图分类器')) return { content: JSON.stringify({ action: name, ...args }) };
      if (tools) {
        if (fallback) return { error: 'tools not supported', status: 400 };
        const action = userText === '照片呢？'
          ? system.includes('"hasActiveGenerating":true') ? 'photo_status' : 'resend_photo' : name;
        return { tool_calls: [{ id: 'call1', type: 'function', function: { name: action, arguments: JSON.stringify(args) } }] };
      }
      if (option === 'failed') return { error: 'unauthorized', status: 401 };
      if (option === 'forged') return { content: '[PHOTO:abc]' };
      if (option === 'unavailable') return { content: '我发不了图' };
      return { content: reply };
    };
    Object.assign(context, {
      ...album, generateReply, generateReplyWithTools,
      scrubPhotoImpersonation(...args) { scrubCalls++; return scrubPhotoImpersonation(...args); },
      generateGroundedReply: opts => generateGroundedReply({ ...opts, events: [], weather: null }, { search: async () => '' }),
      getConversationContext: () => [{ role: 'assistant', content: duplicate }],
      detectPhotoIntentSmart: async () => { preempt++; return { type: 'none' }; },
      detectPhotoPromise: () => ({ promised: true }), firePhotoTask: () => effects.push('duplicate'),
      async executeWechatAlbumCall(input) {
        const outcome = await album.executeAlbumToolCall({ ...input, job: { ...input.job, deps: {
          uploadFile: async () => ({ item: { type: 2 } }),
          sendMessageItemDetailed: async () => { effects.push('resend_photo'); return { status: 'accepted' }; },
        } }, deps: {
          isBusy: () => false, getPhotoGateState: () => ({ allowed: true }),
          startNewPhoto: () => effects.push('take_new_photo'),
          startReplacement: () => effects.push('retake_photo'),
        } });
        outcomes.push({ ...outcome, source: input.source });
        if (option === 'persona') pendingBursts.set('fixture', { parts: ['嗯'], turn });
        return outcome;
      },
    });
    if (option === 'persona') context.applyPersonaGuard = async (_reply, _ctx, regenerate) => {
      retry++;
      return { guarded: true, reply: await regenerate() };
    };
    await run({ ...turn, userText });
    const label = [mode, name, option].join(' ');
    assert.deepEqual(seen.errors, [], label);
    assert.equal(preempt, 0);
    assert.deepEqual(outcomes.map(o => o.status), [status], label);
    assert.equal(outcomes[0].source, fallback ? 'fallback_classifier' : 'tool_call');
    assert.deepEqual(effects, status === 'delivered' ? ['resend_photo'] : ['photo_status', 'cancel_photo'].includes(name) ? [] : [name]);
    assert.equal(scrubCalls === 0, status === 'delivered', label);
    const expected = ['failed', 'forged', 'unavailable'].includes(option) ? outcomes[0].fallbackReply : reply;
    assert.deepEqual(seen.sends.map(s => s.text), [expected], label);
    const probes = requests.filter(r => r.tools);
    assert.equal(probes.length, ['cached', 'disabled'].includes(option) ? 0 : 1);
    if (probes.length) assert.deepEqual(probes[0].tools.map(t => t.function.name).sort(), Object.keys(cases).sort());
    const classifier = requests.filter(r => r.messages[0].content.includes('相册意图分类器'));
    assert.equal(classifier.length, Number(fallback));
    const prompt = (classifier[0] || probes[0]).messages[0].content;
    for (const key of ['hasActiveGenerating', 'latestPhoto', 'availableExpressions', 'side_bag']) assert.ok(prompt.includes(key));
    if (fallback) assert.ok(requests.some(r => !r.tools && r.messages[0].content.includes(status)));
    else {
      const second = requests[1];
      assert.ok(!second.tools);
      assert.equal(second.messages.at(-1).role, 'tool');
      assert.equal(JSON.parse(second.messages.at(-1).content).status, status);
    }
    if (option === 'persona') {
      assert.equal(retry, 1);
      assert.ok(pendingBursts.has('fixture'));
    }
    if (option === 'duplicate') assert.ok(requests.some(r => !r.tools && r.messages[0].content.includes('防复读重生成要求')));
    assert.equal(reviews.length, mode === 'off' ? 0 : ['duplicate', 'persona'].includes(option) ? 2 : 1, label);
    for (const review of reviews) assert.equal(review.context.state.photoState.albumToolOutcome, status);
  }

  for (const mode of ['sent', 'off']) {
    resetToolCapabilityCache();
    const row = dao.createAlbumPhotoJob(scope);
    await check(mode, 'photo_status');
    await check(mode, 'cancel_photo');
    assert.equal(dao.getAlbumPhotoById(row.id).auto_send, 0);
    dao.markAlbumPhotoReady(row.id, { filePath });
    await check(mode, 'resend_photo');
    assert.ok(dao.hasAcceptedDelivery(row.id));
    const pending = dao.createAlbumPhotoJob(scope);
    dao.markAlbumPhotoReady(pending.id, { filePath });
    await check(mode, 'photo_status', 'makeup');
    assert.ok(dao.hasAcceptedDelivery(pending.id));
    await check(mode, 'retake_photo', 'persona');
    await check(mode, 'take_new_photo');
    if (mode === 'sent') {
      for (const option of ['duplicate', 'forged', 'unavailable']) await check(mode, 'retake_photo', option);
    }
    await check(mode, 'retake_photo', 'failed');
    await check(mode, 'retake_photo', 'unsupported');
    await check(mode, 'resend_photo', 'cached');
    resetToolCapabilityCache();
    process.env.CHAT_TOOL_CALLING_ENABLED = 'false';
    await check(mode, 'take_new_photo', 'disabled');
    process.env.CHAT_TOOL_CALLING_ENABLED = 'auto';
  }
  for (const test of ['image', 'image-id', 'empty', 'explicit', 'crisis', 'unsafe', 'disabled']) {
    const { context, turn, run, seen } = createTurnHarness('sent');
    const jobs = [], calls = [];
    const image = test.startsWith('image');
    const latest = dao.findLatestAlbumCandidate(scope);
    const userText = test === 'image' ? '穿这个坐着拍一张' : test === 'empty' ? '拍一张新照片' : '查询照片 ID: ' + latest.id;
    Object.assign(context, {
      ...album, getPhotoLimits: () => ({ sendEnabled: test !== 'disabled' }),
      hasUnsafePhotoContent: () => test === 'unsafe',
      detectCrisisLevel: () => test === 'crisis' ? 'high' : 'none', buildCrisisReply: () => '我在听',
      detectPhotoIntentSmart: async () => ({ type: image || test === 'empty' ? 'strong_photo_request' : 'none' }),
      getPhotoGateState: () => ({ allowed: true }), firePhotoTask: () => jobs.push('first'),
      handleInboundWardrobeTurn: async ({ inboundImages }) => inboundImages.length
        ? { shouldSendTryonPhoto: true, item: { id: 7 } } : null,
      buildTryonPhotoPlan: () => ({}), getWardrobeTryonItems: (_id, item) => [item],
      normalizeOutfitSnapshot: items => ({ itemIds: items.map(i => i.id) }),
      runAlbumPhotoJob: opts => jobs.push(opts.kind), trackPhotoTask() {}, finishAlbumShot() {},
      executeWechatAlbumCall(input) {
        calls.push(input.source);
        return album.executeAlbumToolCall(input);
      },
    });
    await run({ ...turn, fromUser: test === 'empty' ? 'first' : 'fixture', userText, inboundImages: image ? [{}] : [] });
    assert.deepEqual(seen.errors, [], test);
    assert.deepEqual(calls, test === 'explicit' ? ['fast_path'] : [], test);
    assert.deepEqual(jobs, image ? ['wardrobe_tryon'] : test === 'empty' ? ['first'] : [], test);
    if (test === 'explicit') {
      assert.equal(seen.prompts.length, 0);
      assert.match(seen.sends[0].text, /发过/);
    }
  }
  {
    const failedJob = dao.createAlbumPhotoJob({ companionId: 1, recipientId: 'ootd-failed', botId: 'b', kind: 'today_ootd' });
    dao.markAlbumPhotoFailed(failedJob.id, { errorMessage: 'custom image HTTP 503' });
    dao.createAlbumPhotoJob({ companionId: 1, recipientId: 'ootd-active', botId: 'b', kind: 'today_ootd' });

    const runOotdCase = async ({ fromUser, userText, viaContext, replyText }) => {
      requests.length = 0;
      resetToolCapabilityCache();
      const { context, turn, run, seen } = createTurnHarness('sent');
      const jobs = [], outcomes = [];
      respond = ({ tools, messages }) => {
        const system = messages[0].content;
        if (system.includes('聊天输出审查器')) return { content: JSON.stringify({ decision: 'keep', reasons: [] }) };
        if (tools) return { tool_calls: [{ id: 'call_ootd', type: 'function', function: { name: 'photo_status', arguments: '{}' } }] };
        return { content: replyText };
      };
      Object.assign(context, {
        ...album, generateReply, generateReplyWithTools,
        generateGroundedReply: opts => generateGroundedReply({ ...opts, events: [], weather: null }, { search: async () => '' }),
        handleInboundWardrobeTurn: async () => ({
          intent: 'today_ootd_photo', viaContext, shouldSendTryonPhoto: true,
          item: { id: 24 }, contextNote: '[SENTINEL_OOTD_NOTE]',
        }),
        buildTryonPhotoPlan: () => ({}), getWardrobeTryonItems: (_id, item) => [item],
        normalizeOutfitSnapshot: items => ({ itemIds: items.map(i => i.id) }),
        runAlbumPhotoJob: opts => jobs.push(opts.kind), trackPhotoTask() {}, finishAlbumShot() {},
        async executeWechatAlbumCall(input) {
          const outcome = await album.executeAlbumToolCall({ ...input, deps: { isBusy: () => false, getPhotoGateState: () => ({ allowed: true }) } });
          outcomes.push(outcome);
          return outcome;
        },
      });
      await run({ ...turn, fromUser, userText });
      assert.deepEqual(seen.errors, [], fromUser);
      return { jobs, outcomes, seen, prompts: requests.filter(r => !r.messages[0].content.includes('聊天输出审查器')) };
    };

    const caseA = await runOotdCase({ fromUser: 'ootd-failed', userText: '照片在哪里🧐', viaContext: true, replyText: '刚才那张没拍成功，要我再试一次吗？' });
    assert.deepEqual(caseA.outcomes.map(o => o.status), ['gen_failed'], 'gen_failed 后上下文追问应走 photo_status');
    assert.deepEqual(caseA.jobs, [], 'gen_failed 让位给相册工具时不应重复启动 today_ootd 生图');
    assert.ok(!caseA.prompts.some(r => JSON.stringify(r).includes('[SENTINEL_OOTD_NOTE]')));

    const caseB = await runOotdCase({ fromUser: 'ootd-active', userText: '给我看看小晴今天的ootd吧', viaContext: false, replyText: '还在拍呢，等我一下呀' });
    assert.deepEqual(caseB.outcomes.map(o => o.status), ['still_generating'], '有进行中任务时即便是显式提问也应走 photo_status');
    assert.deepEqual(caseB.jobs, [], '有进行中任务时不应重复启动 today_ootd 生图');
    assert.ok(!caseB.prompts.some(r => JSON.stringify(r).includes('[SENTINEL_OOTD_NOTE]')));

    const caseC = await runOotdCase({ fromUser: 'ootd-fresh', userText: '发张照片看看', viaContext: true, replyText: '好呀，我先聊聊这身雾霾蓝卫衣' });
    assert.deepEqual(caseC.outcomes, [], '无近期相册记录时上下文追问应正常走 today_ootd 生图');
    assert.deepEqual(caseC.jobs, ['today_ootd']);
    assert.ok(caseC.prompts.some(r => JSON.stringify(r).includes('[SENTINEL_OOTD_NOTE]')));
  }
  console.log('album turns: grounded, legacy, review, retries, burst and capability fallback passed');
} finally {
  server.close();
  server.closeAllConnections();
  db?.close();
  rmSync(root, { recursive: true, force: true });
}
