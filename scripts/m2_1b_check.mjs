import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';

const dir = mkdtempSync(join(tmpdir(), 'm2-1b-'));
Object.assign(process.env, {
  DB_PATH: join(dir, 'test.db'), LOG_DIR: dir, USER_MEMORIES_DIR: dir, LOG_LEVEL: 'error',
  ILINK_SEND_RATE_LIMIT: '2', ILINK_SEND_RATE_WINDOW_MS: '1000', ILINK_MAX_DRAIN_ATTEMPTS: '2',
  EMBEDDING_PROVIDER: 'offline-fixture', ARC_MAX_STATE: 'cold',
});
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw Error('Unexpected network'); };
const data = await import('../src/db.mjs');
const db = data.getDb();
db.pragma('foreign_keys=OFF');
process.once('exit', () => {
  globalThis.fetch = originalFetch;
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
const { createTurnHarness } = await import('./behavior_bot_check.mjs');
const { runArcSignalTick } = await import('../src/relationship_arc_runtime.mjs');
const { updateEmotionFromUserMessage, getEmotionStateWithDefaults } = await import('../src/emotion_state.mjs');
const { updateEventsFromTurn } = await import('../src/event_memory.mjs');
const { detectMinorSmart } = await import('../src/minor_guard.mjs');
const { createBotPool } = await import('../src/bot_pool.mjs');
const link = await import('../src/ilink.mjs');
const ctx = { botId: 'bot', token: 'new', fetch: (...args) => globalThis.fetch(...args) };
function section(file, start, end) {
  const source = readFileSync(new URL('../src/' + file + '.mjs', import.meta.url), 'utf8');
  const a = source.indexOf(start);
  const b = end ? source.indexOf(end, a + 1) : source.length;
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}
function companion(id) {
  db.prepare('INSERT INTO companions(id,user_id,bot_id,memory_enabled) VALUES(?,?,?,1)').run(id, id, 'bot' + id);
  return { id, user_id: id, memory_enabled: 1, attachment_style: 'anxious' };
}
const changes = () => db.prepare('SELECT total_changes()').pluck().get();

for (const ok of [true, false]) {
  await test('burst and sticker-only delivery, accepted=' + ok, async () => {
    const { context, run, turn, seen, generation } = createTurnHarness('discard');
    Object.assign(turn.companion, companion(ok ? 1 : 2), { memory_enabled: 0 });
    turn.userText = '别来烦我，以后叫我小雨';
    const arc = [], effects = [], previews = [], recorded = [];
    const pendingCelebration = new Map([[turn.companion.id, { from: '朋友', to: '暧昧', ts: Date.now() }]]);
    const consume = vm.runInNewContext(section('memory', 'function consumePendingCelebration(', '// ─── 图片描述')
      + 'consumePendingCelebration', { pendingCelebration });
    Object.assign(context, {
      detectTeaching: () => [{ kind: 'nickname', content: '小雨' }],
      upsertShaping: () => effects.push('shape'),
      recordUserReplied: () => effects.push('timestamp'),
      consumePendingCelebration(id, opts) {
        const event = consume(id, opts);
        if (opts?.consume === false) previews.push(event?.to);
        else effects.push('consume');
        return event;
      },
      getEmotionStateWithDefaults,
      updateEmotionFromUserMessage(id, state, text, opts) {
        const before = changes();
        const result = updateEmotionFromUserMessage(id, state, text, opts);
        if (!opts.dryRun) effects.push('emotion');
        else previews.push(changes() - before);
        return result;
      },
      updateEmotionFromAssistantReply: () => effects.push('assistant'),
      runArcSignalTick(c, opts) {
        const before = changes();
        const result = runArcSignalTick(c, opts);
        arc.push([!!opts.dryRun, result.arcState]);
        if (opts.dryRun) previews.push(changes() - before);
        else effects.push('arc');
        return result;
      },
      parseStickerMarkers: () => ({ text: '', stickers: [{ picked: { fullPath: 'fixture', emotion: 'happy' } }] }),
      splitReplySegments: () => ['[STICKER:happy]'],
      readMediaBuffer: async () => ({}), uploadFile: async () => ({ item: { type: 2 } }),
      sendMessageItemDetailed: async () => ({ ok, status: ok ? 'accepted' : 'failed' }),
      saveMessage: row => recorded.push(row.content),
    });
    context.sendStickerAndRecord = vm.runInNewContext(section('bot', 'async function sendStickerAndRecord(', '/**') + 'sendStickerAndRecord', context);
    await run(turn);
    assert.equal(generation(), 2, seen.errors.join());
    assert.deepEqual(previews, [0, 0, '暧昧', 0, 0, '暧昧']);
    assert.deepEqual(arc, (ok ? [true, true, false] : [true, true]).map(dry => [dry, 'hurt']));
    assert.equal(data.getArcState(turn.companion.id).arc_state, ok ? 'hurt' : 'normal');
    assert.deepEqual(effects, ok ? ['timestamp', 'emotion', 'assistant', 'arc', 'shape', 'consume'] : ['timestamp']);
    assert.equal(pendingCelebration.has(turn.companion.id), !ok);
    assert.deepEqual(recorded, ok ? ['[STICKER:happy]'] : []);
    assert.deepEqual(seen.post, recorded);
    assert.deepEqual(seen.turns.filter(t => t.role === 'assistant').map(t => t.text), recorded);
    assert.equal(seen.turns[0].text, turn.userText + '\n我终于拿到驾照了');
  });
}

await test('photo guards precede gate; busy, denied, unsafe and async paths retain user turns', async () => {
  for (const mode of ['busy', 'denied', 'unsafe', 'async', 'album']) {
    const { context, run, turn, seen } = createTurnHarness('off');
    turn.userText = '我今年15岁，给我发张自拍看看';
    const trace = [];
    Object.assign(context, {
      detectMinorSmart,
      activateSafeMode: () => trace.push('minor'),
      detectSafetyRisk: () => { trace.push('safety'); return { level: 'none' }; },
      detectAlbumExplicitFastPath: () => mode === 'album',
      executeWechatAlbumCall: async () => { trace.push('photo'); return { status: 'delivered' }; },
      detectPhotoIntentSmart: async () => { trace.push('photo'); return { type: 'strong_photo_request' }; },
      hasUnsafePhotoContent: () => mode === 'unsafe', UNSAFE_PHOTO_REPLY: '不可以',
      getPhotoGateState: () => ({ allowed: mode !== 'denied', reasons: [] }),
      pickPhotoBusyReply: () => '忙', pickPhotoRequestFallback: () => '下次吧',
      recordUserReplied: () => trace.push('timestamp'),
      updateEmotionFromUserMessage: () => trace.push('emotion'),
      firePhotoTask: () => trace.push('task'),
    });
    if (mode === 'busy') context.inflightPhoto.add(turn.companion.id);
    await run(turn);
    assert.deepEqual(seen.errors, []);
    assert.equal(turn.companion.safe_mode, 1);
    assert.deepEqual(trace, ['minor', 'safety', 'photo', 'timestamp', 'emotion', ...(mode === 'async' ? ['task'] : [])]);
    assert.deepEqual(seen.turns.map(t => t.role), mode === 'async' ? ['user'] : ['user', 'assistant']);
    assert.equal(seen.post.length, mode === 'unsafe' ? 0 : 1);
  }
});

// Run the actual post-processing blocks with a deferred extractor and offline event judge.
for (const web of [false, true]) {
  await test((web ? 'web' : 'wechat') + ' retraction and cancellation survive the same revision change', async () => {
    const c = companion(web ? 4 : 3);
    const text = '我不喜欢滑雪。今晚的聚餐取消了';
    const reply = '知道了';
    const prior = data.saveConversationTurn(c.id, 'user', '我喜欢滑雪');
    const base = { companionId: c.id, userId: c.user_id, subject: 'user' };
    const original = data.saveGroundedMemory({ ...base, memoryType: 'fact', content: prior.content,
      evidence: [{ turn_id: prior.id, quote: prior.content }], expectedRecallRevision: 0, allowedTurnIds: [prior.id] }).memory;
    const id = data.saveOpenLoop({ companionId: c.id, title: '今晚的聚餐', loopKind: 'appointment' });
    const order = [];
    const queryEmbedding = { fixture: true };
    const extraction = vm.runInNewContext(section('memory', 'async function extractAndSaveMemories(', '/**') + 'extractAndSaveMemories', {
      ...data, MEMORY_SYSTEM_PROMPT: '', CORRECTION_CANDIDATE_LIMIT: 20, safeParseObject: JSON.parse,
      applySceneUpdate() {}, log() {},
      async extractStructuredInfo(_, input) {
        await tick();
        const user = JSON.parse(input).turns.find(t => t.role === 'user');
        return JSON.stringify({ retract_memory_ids: [original.id], evidence: [{ turn_id: user.id, quote: '我不喜欢滑雪' }] });
      },
    });
    const scope = {
      companion: c, text, reply, queryEmbedding, probe: false, behaviorPlan: null, acceptConfession: false,
      saveConversationTurn: data.saveConversationTurn, log() {}, tryAchievement() {}, detectCompanionConfession: () => false,
      syncUpdateCompanionState: () => c, extractAndSaveMemories: extraction,
      updateEventsFromTurn(comp, turn, opts) {
        order.push([data.getMemoryRecallBarrier(c.id, c.user_id).revision, opts.queryEmbedding === queryEmbedding]);
        return updateEventsFromTurn(comp, turn, { queryEmbedding: null, embed: async () => null,
          judge: async () => JSON.stringify({ changes: [{ id, turn, state: 'cancelled', quote: '今晚的聚餐取消了' }] }) });
      },
      extractAndUpdateUserProfile: async () => order.push('profile'),
    };
    if (web) {
      await vm.runInNewContext(section('playground', '  // 写入对话历史', '  // 返回最新 companion'), scope);
    } else {
      const user = data.saveConversationTurn(c.id, 'user', text);
      const assistant = data.saveConversationTurn(c.id, 'assistant', reply);
      const post = vm.runInNewContext(section('bot', 'async function postProcess(', '\nexport {') + 'postProcess', scope);
      await post(c, text, reply, { turnIds: [user.id, assistant.id], userTurnId: user.id, queryEmbedding });
    }
    assert.deepEqual(order, [[1, true], 'profile']);
    assert.equal(db.prepare('SELECT memory_status FROM companion_memories WHERE id=?').pluck().get(original.id), 'contradicted');
    assert.equal(db.prepare('SELECT status FROM companion_open_loops WHERE id=?').pluck().get(id), 'dismissed');
  });
}

await test('rebind, unregister and shutdown invalidate late poll responses', async () => {
  const polls = [], effects = [];
  const pool = createBotPool({
    log() {}, notifyStart: async () => true, getPollBuf: () => 'previous',
    getUpdates: (account, buf, signal) => new Promise(resolve => polls.push({ account, buf, signal, resolve })),
    upsertPollBuf: () => effects.push('cursor'), handleMessage: async () => effects.push('message'),
    deactivateBindingIfNoCompanion: () => effects.push('deactivate'),
  });
  assert.ok(pool.registerBotAccount({ ...ctx, token: 'old' }));
  await tick();
  assert.ok(pool.registerBotAccount(ctx));
  assert.ok(polls[0].signal.aborted);
  polls[0].resolve({ sessionExpired: true, error: true });
  await tick();
  assert.equal(polls[1].account.token, 'new');
  assert.equal(pool.registerBotAccount(ctx), false);
  assert.ok(pool.unregisterBotAccount(' bot '));
  assert.ok(polls[1].signal.aborted);
  polls[1].resolve({ ok: true, nextBuf: 'late', msgs: [{}] });
  assert.ok(pool.registerBotAccount(ctx));
  await tick();
  pool.shutdownAll();
  assert.ok(polls[2].signal.aborted);
  polls[2].resolve({ ok: true, nextBuf: 'late', msgs: [{}] });
  await tick();
  assert.deepEqual(effects, []);
  assert.equal(pool.listBotPool()[0].running, false);
});

await test('external abort interrupts fetch and preserves poll cursor', async t => {
  let received;
  t.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((resolve, reject) => {
    received = signal;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const controller = new AbortController();
  const pending = link.getUpdates(ctx, 'previous', controller.signal);
  controller.abort();
  assert.ok(received.aborted);
  assert.deepEqual(await pending, { msgs: [], nextBuf: 'previous', aborted: true });
});

await test('pending sends are FIFO, single-consumer, idempotent and recorded on acceptance', async t => {
  link.resetSendStateForTests();
  let now = Date.now(), status = 200;
  t.mock.method(Date, 'now', () => now);
  const ids = [], saved = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    ids.push(JSON.parse(options.body).msg.client_id);
    await tick();
    return Response.json({}, { status });
  });
  const send = vm.runInNewContext(section('bot', 'async function sendAndRecord(', 'async function sendStickerAndRecord(')
    + 'sendAndRecord', { ...link, saveMessage: row => saved.push(row.content), log() {} });
  const text = id => link.sendTextMessageDetailed(ctx, 'user', 'hello', 'token', { _clientId: id, _retryDelaysMs: [] });
  const item = () => link.sendMessageItemDetailed(ctx, 'user', { type: 2 }, 'token', { _clientId: 'item' });
  const size = () => link.getPendingSendQueueSize(ctx.botId);
  const drain = () => link.drainPendingForBot(ctx.botId);
  await text('first');
  await text('second');
  assert.equal(await send(ctx, 'user', 'hello', 'token', { _clientId: 'text' }), false);
  for (const result of [await text('text'), await item()]) {
    assert.equal(result.ok, false);
    assert.equal(result.status, 'queued');
  }
  assert.equal(await link.sendMessageItem(ctx, 'user', {}, 'token', { _clientId: 'item' }), true);
  assert.equal(await link.sendTextMessage(ctx, 'user', 'hello', 'token', { _clientId: 'text' }), true);
  assert.equal(size(), 2);
  assert.deepEqual(saved, []);
  now += 1001;
  status = 500;
  await Promise.all([drain(), drain()]);
  assert.deepEqual(ids.slice(2), ['text']);
  assert.equal(size(), 2);
  assert.deepEqual(saved, []);
  status = 429;
  await drain();
  assert.equal(size(), 2);
  now += 1001;
  status = 200;
  await drain();
  assert.deepEqual(ids.slice(2), ['text', 'text', 'text', 'item']);
  assert.deepEqual(saved, ['hello']);
  assert.equal(size(), 0);
  await text('drop');
  await text('expire');
  status = 500;
  now += 1001;
  await drain();
  assert.equal(size(), 2);
  now += 1001;
  await drain();
  assert.equal(size(), 1);
  now += 30 * 60_000;
  await drain();
  assert.equal(size(), 0);
  assert.deepEqual(ids.slice(6), ['drop', 'drop']);

  status = 200;
  await text('fill1');
  await text('fill2');
  for (let i = 0; i < 51; i++) await text('capacity' + i);
  assert.equal(size(), 50);
  now += 1001;
  await drain();
  assert.deepEqual(ids.slice(-2), ['capacity1', 'capacity2']);
  link.resetSendStateForTests();
});

await test('preview includes time-based neglect and leaves dampening untouched', () => {
  const c = companion(5);
  c.last_user_reply_at = new Date(Date.now() - 40 * 3600_000).toISOString();
  const now = new Date();
  const state = getEmotionStateWithDefaults(c.id);
  const before = changes();
  const preview = runArcSignalTick(c, { now, dryRun: true });
  assert.equal(preview.category, 'distance');
  const emotion = dryRun => updateEmotionFromUserMessage(c.id, state, '谢谢你，我好喜欢你', { now, dryRun });
  const first = emotion(true);
  assert.deepEqual(emotion(true), first);
  assert.equal(changes(), before);
  assert.deepEqual(emotion(false), first);
  const second = emotion(true);
  assert.deepEqual(emotion(true), second);
  assert.deepEqual(emotion(false), second);
  assert.deepEqual(runArcSignalTick(c, { now }), preview);
});

await test('high safety risk blocks both album and strong photo shortcuts', async () => {
  const { context, run, turn, seen } = createTurnHarness('off');
  const calls = [];
  Object.assign(context, {
    detectSafetyRisk: () => ({ level: 'high', signals: ['fixture'] }),
    recordSafetyEvent: () => calls.push('risk'),
    detectAlbumExplicitFastPath: () => calls.push('album'),
    detectPhotoIntentSmart: async () => ({ type: 'strong_photo_request' }),
    getPhotoGateState: () => calls.push('gate'),
  });
  await run(turn);
  assert.deepEqual(calls, ['risk']);
  assert.deepEqual(seen.errors, []);
  assert.equal(seen.post.length, 1);
});

await test('queued wechat text segments continue in order and settle only on final confirmation', async () => {
  for (const mode of ['first_queued', 'second_queued', 'second_failed', 'first_failed', 'duplicate_callbacks']) {
    const { context, run, turn, seen } = createTurnHarness('off');
    const savedMsgs = [];
    const callbacks = [];
    let callIdx = 0;
    Object.assign(context, {
      splitReplySegments: () => ['第一段', '第二段'],
      saveMessage: row => savedMsgs.push(row.content),
      sendTextMessageDetailed: async (_ctx, _to, text, _tok, opts) => {
        callIdx += 1;
        seen.sends.push({ text, opts });
        const queueThis = (mode === 'first_queued' && callIdx === 1)
          || (mode === 'second_queued' && callIdx === 2)
          || (mode === 'second_failed' && callIdx === 2)
          || (mode === 'first_failed' && callIdx === 1)
          || (mode === 'duplicate_callbacks' && callIdx === 1);
        if (queueThis) {
          callbacks.push(opts);
          return { ok: false, status: 'queued' };
        }
        return { ok: true, status: 'accepted' };
      },
    });
    context.sendAndRecord = vm.runInNewContext(section('bot', 'async function sendAndRecord(', 'async function sendStickerAndRecord(')
      + 'sendAndRecord', context);

    await run(turn);

    if (mode === 'first_queued') {
      assert.equal(callIdx, 1, 'second segment waits for queued first segment confirmation');
      assert.deepEqual(savedMsgs, []);
      assert.equal(seen.turns.length, 0);
      assert.equal(seen.post.length, 0);
      await callbacks[0].onDelivered({ ok: true, status: 'accepted' });
      assert.deepEqual(savedMsgs, ['第一段', '第二段']);
      assert.deepEqual(seen.turns.map(t => [t.role, t.text]), [['user', turn.userText], ['assistant', '第一段 || 第二段']]);
      assert.deepEqual(seen.post, ['第一段 || 第二段']);
    } else if (mode === 'second_queued') {
      assert.deepEqual(savedMsgs, ['第一段']);
      assert.equal(seen.turns.length, 0);
      assert.equal(seen.post.length, 0);
      await callbacks[0].onDelivered({ ok: true, status: 'accepted' });
      assert.deepEqual(savedMsgs, ['第一段', '第二段']);
      assert.deepEqual(seen.turns.map(t => [t.role, t.text]), [['user', turn.userText], ['assistant', '第一段 || 第二段']]);
      assert.deepEqual(seen.post, ['第一段 || 第二段']);
    } else if (mode === 'second_failed') {
      assert.deepEqual(savedMsgs, ['第一段']);
      assert.equal(seen.turns.length, 0);
      await callbacks[0].onFailed({ ok: false, status: 'expired' });
      assert.deepEqual(savedMsgs, ['第一段']);
      assert.deepEqual(seen.turns.map(t => [t.role, t.text]), [['user', turn.userText], ['assistant', '第一段']]);
      assert.deepEqual(seen.post, ['第一段']);
    } else if (mode === 'first_failed') {
      assert.equal(callIdx, 1);
      await callbacks[0].onFailed({ ok: false, status: 'expired' });
      assert.deepEqual(savedMsgs, []);
      assert.deepEqual(seen.turns.map(t => [t.role, t.text]), [['user', turn.userText]]);
      assert.equal(seen.post.length, 0);
      assert.equal(seen.errors.length, 1);
    } else if (mode === 'duplicate_callbacks') {
      await callbacks[0].onDelivered({ ok: true, status: 'accepted' });
      await callbacks[0].onDelivered({ ok: true, status: 'accepted' });
      await callbacks[0].onFailed({ ok: false, status: 'expired' });
      assert.equal(callIdx, 2);
      assert.deepEqual(savedMsgs, ['第一段', '第二段']);
      assert.equal(seen.turns.filter(t => t.role === 'assistant').length, 1);
      assert.equal(seen.post.length, 1);
    }
  }
});
