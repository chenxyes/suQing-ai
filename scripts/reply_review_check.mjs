/** Real review protocol and SQLite accounting; replace only the remote provider. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';

const directory = mkdtempSync(join(tmpdir(), 'suqing-reply-review-'));
process.env.DB_PATH = join(directory, 'test.db');
process.env.LOG_DIR = join(directory, 'logs');
process.env.LOG_LEVEL = 'error';
// Exercise migration against an existing production-shaped ledger, including a row.
const old = new Database(process.env.DB_PATH);
old.exec(`CREATE TABLE ai_usage_events(id INTEGER PRIMARY KEY AUTOINCREMENT,account_id INTEGER,companion_id INTEGER,
  provider TEXT,model TEXT,capability TEXT NOT NULL,prompt_tokens INTEGER DEFAULT 0,completion_tokens INTEGER DEFAULT 0,
  images INTEGER DEFAULT 0,audio_seconds INTEGER DEFAULT 0,latency_ms INTEGER,status TEXT DEFAULT 'ok',estimated_cost REAL,currency TEXT,created_at INTEGER NOT NULL);
  INSERT INTO ai_usage_events(provider,model,capability,prompt_tokens,created_at) VALUES('fixture','old','chat',7,1);`);
old.close();
let db;
try {
  const { reviewGroundedReply: review, findRevisedDuplicate } = await import('../src/reply_review.mjs');
  const { CHAT_FALLBACK } = await import('../src/chat_response.mjs');
  const context = {
    version: 1, current: { id: 'current', role: 'user', text: '味道还不错' },
    history: [{ id: 'turn:1', role: 'user', text: '今天吃了番茄面', at: '2026-11-24' },
      { id: 'turn:2', role: 'assistant', text: '自己煮的还是买的？', at: '2026-11-24' }],
    facts: [], events: [], unknown: [],
  };
  const companion = { id: 1, name: '测试角色', relationship_stage: '朋友', no_pressure: true, max_tokens: 400,
    bot_token: 'MUST_NOT_LEAVE_PROCESS', private_test_secret: 'MUST_NOT_LEAVE_PROCESS' };
  const draft = '那看来是买对啦。';
  const input = { draft, context, companion, accountId: 17 };
  // Regression: a malformed reviewer must not leak the unverified factual claim.
  const bad = await review(input, async () => ({ text: '{"decision":"revise"', provider: 'fixture', model: 'judge', usage: { prompt_tokens: 12, completion_tokens: 4 } }));
  assert.equal(bad.reply, CHAT_FALLBACK, 'invalid review cannot fall open to an unsupported draft');
  assert.equal(bad.status, 'fallback');

  const database = await import('../src/db.mjs');
  db = database.getDb();
  assert.deepEqual(db.prepare('SELECT purpose,prompt_tokens FROM ai_usage_events WHERE id=1').get(), { purpose: 'reply', prompt_tokens: 7 }, 'migration preserves old usage rows');
  assert.equal(db.prepare("SELECT status FROM ai_usage_events WHERE purpose='review' ORDER BY id DESC LIMIT 1").get().status, 'fallback');
  const callsBefore = db.prepare('SELECT count(*) n FROM ai_usage_events').get().n;
  let calls = 0;
  const revised = await review({ ...input, persona: { personaFacts: [{ category: 'hobbies', content: '喜欢画画' }],
    dailySchedule: { date_key: '2026-11-24', items: [{ time: '18:00', activity: '准备画画' }] }, apiKey: 'MUST_NOT_LEAVE_PROCESS' } }, async request => {
    calls++;
    assert.ok(request.timeout_ms > 0 && request.timeout_ms <= 10000, 'one review request is time bounded');
    assert.ok(request.max_tokens >= 400 && request.max_tokens <= 1600, 'review response budget is bounded');
    const payload = JSON.parse(request.messages[0].content);
    assert.equal(payload.context.history[1].role, 'assistant');
    assert.equal(payload.context.history[1].text, '自己煮的还是买的？', 'actual question reaches semantic review');
    assert.equal(payload.context.current.text, '味道还不错');
    assert.equal(payload.draft, draft);
    assert.ok(JSON.stringify(payload).includes('喜欢画画'), 'self-background is available for legitimate personal statements');
    assert.ok(!JSON.stringify(payload).includes('MUST_NOT_LEAVE_PROCESS'), 'raw companion/provider fields never enter review');
    return { text: JSON.stringify({ decision: 'revise', reply: '好吃就好。', reasons: ['unsupported_fact'] }), provider: 'fixture', model: 'judge',
      usage: { prompt_tokens: 30, completion_tokens: 10 }, finish_reason: 'stop' };
  });
  assert.deepEqual(revised, { reply: '好吃就好。', status: 'revised', reasons: ['unsupported_fact'] });
  assert.equal(calls, 1, 'review never adds a second repair generation');
  assert.equal(db.prepare('SELECT count(*) n FROM ai_usage_events').get().n, callsBefore + 1);
  assert.deepEqual(db.prepare('SELECT purpose,account_id,companion_id,prompt_tokens,completion_tokens,status FROM ai_usage_events ORDER BY id DESC LIMIT 1').get(),
    { purpose: 'review', account_id: 17, companion_id: 1, prompt_tokens: 30, completion_tokens: 10, status: 'ok' });

  const keep = async () => ({ text: '{"decision":"keep","reasons":[]}', provider: 'fixture', model: 'judge', usage: { prompt_tokens: 3, completion_tokens: 2 } });
  const followup = await review({ ...input, probe: true, draft: '现在方便聊聊吗？', context: { ...context,
    current: { id: 'current', role: 'user', text: '' },
    task: { kind: 'followup', topic: '我很委屈，30分钟后再问我', dueAt: 1234, status: 'claimed' } } }, async request => {
    const data = JSON.parse(request.messages[0].content);
    assert.equal(data.context.current.text, '');
    assert.equal(data.context.task.kind, 'followup');
    assert.equal(data.context.task.status, 'claimed');
    return keep();
  });
  assert.equal(followup.status, 'kept', 'authorized scheduled followup retains its separate context');
  const kept = await review({ ...input, draft: '好吃就好。' }, keep);
  assert.deepEqual(kept, { reply: '好吃就好。', status: 'kept', reasons: [] });
  assert.equal((await review({ ...input, draft: 'sourceId: memory:1', probe: true }, keep)).reply, CHAT_FALLBACK, 'KEEP cannot authorize leaked internal metadata');
  for (const reply of ['【STICKER:happy】', '[STICKER:happy】', '我这就拍给你。']) {
    const decision = await review({ ...input, probe: true }, async () => ({ text: JSON.stringify({ decision:'revise', reply, reasons:['style'] }) }));
    assert.equal(decision.reply, CHAT_FALLBACK, 'review cannot create a media action');
  }
  for (const albumToolOutcome of ['clarify_new_photo', 'gen_failed', 'asset_missing', 'already_delivered', 'unknown']) {
    const options = { ...input, probe: true, context: { ...context, state: { photoState: { albumToolOutcome } } } };
    for (const draft of ['要我再拍一张给你吗？', '要不要我现在给你拍一张呀', '我再拍一张给你？']) {
      assert.equal((await review({ ...options, draft }, keep)).reply, draft, albumToolOutcome);
    }
    for (const draft of ['我这就拍给你。', '我马上给你拍。你吃饭了吗？', '我马上给你拍，你吃饭了吗？', '[PHOTO:123] 要我再拍一张给你吗？']) {
      assert.equal((await review({ ...options, draft }, keep)).reply, CHAT_FALLBACK, albumToolOutcome);
    }
  }
  const photoCtx = { ...context, state: { photoState: { autoPhotoPending: true, recentlySentPhoto: false } } };
  assert.equal(
    (await review({ ...input, context: photoCtx, draft: '哈哈照片我这儿可发不出来，只能嘴上给你描述啦', probe: true }, keep)).reply,
    CHAT_FALLBACK,
    'photoState active 时 review 不得放行声称发不出来照片的草稿',
  );
  assert.equal(
    (await review({ ...input, context: photoCtx, draft: '今天这身还挺酷的', probe: true }, async () => ({
      text: JSON.stringify({ decision: 'revise', reply: '照片发不了，你脑补一下吧', reasons: ['style'] }),
    }))).reply,
    CHAT_FALLBACK,
    'photoState active 时 review 不得改写成照片发不了/只能脑补',
  );
  const approved = async (user, history, reply) => review({ ...input, probe:true, draft:reply, context:{ ...context,
    current:{role:'user',text:user}, history } }, keep);
  assert.equal((await approved('好的', [{role:'user',text:'先不聊这个了，今天想吃面'}], '那你想吃什么面呢？')).reply, '好。');
  assert.equal((await approved('我八点半到九点左右才有时间', [], '就八点半，我等你。')).reply, '好，你有空的时候聊。');
  assert.equal((await approved('我八点半到九点有空，你选个时间？', [], '那就八点半吧。')).reply, '那就八点半吧。');
  const aside = '味道不错就好～我晚上随便吃了点，现在也有点馋了。';
  assert.equal((await review({ ...input, draft:aside, probe:true }, keep)).reply, '味道不错就好～');
  const supportedSelf = { ...context, facts:[{subject:'companion',text:'我晚上随便吃了点。'}] };
  assert.equal((await review({ ...input, context:supportedSelf, draft:aside, probe:true }, keep)).reply, aside);
  let skippedCalls = 0;
  const ack = { ...input, draft: '嗯。', context: { ...context, current: { id: 'current', role: 'user', text: '好的' } } };
  assert.equal((await review(ack, async () => { skippedCalls++; return keep(); })).status, 'skipped');
  assert.equal(skippedCalls, 0, 'only a harmless confirmation is allowed to bypass');
  for (const extra of [
    { context },
    { context: { ...context, current: { id: 'current', role: 'user', text: '你觉得我该怎么办？' } } },
    { behaviorPlan: { scenario: 'support', action: 'suggest' } },
    { behaviorPlan: { scenario: 'pause', action: 'pause' } },
    { mode: 'all' },
    { mode: 'invalid-mode' },
    { draft: '嗯，你又迟到了。' },
  ]) {
    const result = await review({ ...ack, ...extra }, keep);
    assert.notEqual(result.status, 'skipped', 'requests, action plans and factual text cannot use confirmation bypass');
  }

  for (const response of [
    { text: '```json\n{"decision":"keep","reasons":[]}\n```' },
    { text: '{"decision":"keep","reply":"偷偷改写","reasons":[]}' },
    { text: '{"decision":"revise","reply":"","reasons":["unsupported_fact"]}' },
    { text: '{"decision":"revise","reply":"[STICKER:surprise]","reasons":["unsupported_fact"]}' },
    { text: '{"decision":"revise","reply":"[STICKER:surprise","reasons":["unsupported_fact"]}' },
    { text: '{"decision":"revise","reply":"sourceId: memory:1","reasons":["unsupported_fact"]}' },
    { text: '{"decision":"revise","reply":"那也不错。","reasons":["arbitrary_tool"]}' },
    { text: '{"decision":"keep","reasons":[],"schedule":{"minutes":10}}' },
    { text: '{"decision":"keep","reasons":[]}', finish_reason: 'length' },
    { text: JSON.stringify({ decision: 'revise', reply: '长'.repeat(7000), reasons: ['unsupported_fact'] }) },
  ]) {
    const result = await review({ ...input, probe: true }, async () => response);
    assert.equal(result.status, 'fallback');
    assert.equal(result.reply, CHAT_FALLBACK, 'invalid, truncated or metadata-bearing review must not reach delivery');
  }
  let attempts = 0;
  const unavailable = await review(input, async () => { attempts++; const error = new Error('provider secret detail'); error.provider = 'fixture'; error.model = 'judge'; throw error; });
  assert.equal(attempts, 1, 'no recursive regeneration or provider retry');
  assert.equal(unavailable.reply, CHAT_FALLBACK);
  assert.equal(db.prepare('SELECT status,purpose FROM ai_usage_events ORDER BY id DESC LIMIT 1').get().status, 'error');

  const writes = db.prepare('SELECT total_changes() n').get().n;
  await review({ ...input, probe: true }, keep);
  await review({ ...input, probe: true }, async () => { throw Error('fixture'); });
  assert.equal(db.prepare('SELECT total_changes() n').get().n, writes, 'probe must not write event or daily accounting');
  let invalidCalls = 0;
  for (const extra of [{ draft: '长'.repeat(7000) }, { context: null }, { draft: '' }, { draft: CHAT_FALLBACK }]) {
    const result = await review({ ...input, ...extra }, async () => { invalidCalls++; return keep(); });
    assert.equal(result.reply, CHAT_FALLBACK);
  }
  assert.equal(invalidCalls, 0, 'invalid/fallback input never consumes a judge request');
  const start = Date.now();
  assert.equal((await review({ ...input, probe: true }, () => new Promise(() => {}))).status, 'fallback');
  assert.ok(Date.now() - start < 11000, 'a stuck provider cannot hold the reply indefinitely');

  // Anti-repetition check: catches production-like revised duplicate, allows genuine follow-up, skips ack/exact repeat
  const dupContext = {
    version: 1,
    current: { id: 'current', role: 'user', text: '还在外面干嘛呢' },
    history: [
      { id: 'turn:1', role: 'user', text: '回家了吗\n我回家咯', at: '2026-12-06 12:40:03' },
      { id: 'turn:2', role: 'assistant', text: '我还在外面呢，本来打算八点回家开王者等你上线的～你到家就歇着吧😊', at: '2026-12-06 12:40:03' },
    ],
    facts: [],
    events: [],
    unknown: [],
  };
  const dupHit = findRevisedDuplicate('还在外面呢，本来打算八点回家开王者等你上线的～你到家就歇着吧😊', dupContext);
  assert.ok(dupHit && dupHit.matchedText.includes('我还在外面呢'), 'findRevisedDuplicate must catch production duplicate');
  assert.equal(
    findRevisedDuplicate('刚才在外面随便逛了会儿，正准备往回走呢，你先歇着～', dupContext),
    null,
    'genuine follow-up reply should not be flagged as duplicate',
  );
  assert.equal(
    findRevisedDuplicate('我还在外面呢，本来打算八点回家开王者等你上线的～你到家就歇着吧😊', {
      ...dupContext,
      current: { id: 'current', role: 'user', text: '好的' },
    }),
    null,
    'pure ack user turn must skip duplicate check',
  );
  assert.equal(
    findRevisedDuplicate('我还在外面呢，本来打算八点回家开王者等你上线的～你到家就歇着吧😊', {
      ...dupContext,
      current: { id: 'current', role: 'user', text: '回家了吗\n我回家咯' },
    }),
    null,
    'exact repeated user turn must skip duplicate check',
  );
  let rubricSawLastScene = false;
  let rubricSawNoRepeat = false;
  await review({ ...input, probe: true }, async request => {
    rubricSawLastScene = request.system.includes('lastScene');
    rubricSawNoRepeat = request.system.includes('严禁照搬或高度复述');
    return keep();
  });
  assert.ok(rubricSawLastScene && rubricSawNoRepeat, 'RUBRIC must document lastScene and anti-repetition rules');

  console.log('reply review: grounded protocol, bounded review, exact bypass, fail-closed, migration, accounting and probe isolation passed');
} finally {
  db?.close();
  rmSync(directory, { recursive: true, force: true });
}
