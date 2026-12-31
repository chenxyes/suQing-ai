import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'suqing-m2-1a-'));
Object.assign(process.env, {
  DB_PATH: join(dir, 'test.db'), LOG_DIR: dir, LOG_LEVEL: 'error',
  CHAT_PROVIDER: 'ollama', CHAT_MODEL: 'env-model', CHAT_STREAM: 'false',
  ANTHROPIC_API_KEY: 'fixture', GEMINI_API_KEY: 'fixture',
  BEHAVIOR_ENABLED: 'false', INNER_OS_ENABLED: 'false', SEARCH_PROVIDER: '',
  PROVIDER_RETRY_MAX: '0',
  DAYS_TO_LOVER: '14', DAYS_AS_LOVER_TO_DEEP: '30',
});
delete process.env.OLLAMA_BASE_URL;
delete process.env.OLLAMA_API_KEY;

// Install before the SDK captures fetch. No listener or real provider is needed.
const requests = [];
let replies = [];
mock.method(globalThis, 'fetch', async (url, options) => {
  const body = JSON.parse(options.body);
  requests.push({ url: String(url), headers: new Headers(options.headers), body });
  const content = replies.length ? replies.shift() : '好的，我听着呢。';
  if (content === null) return Response.json({ error: { message: 'offline' } }, { status: 401 });
  return Response.json({
    choices: [{ message: { content }, finish_reason: 'stop' }],
    content: [{ type: 'text', text: content }],
    candidates: [{ content: { parts: [{ text: content }] }, finishReason: 'STOP' }],
  });
});
await import('openai/shims/web');
const data = await import('../src/db.mjs');
const db = data.getDb();
after(() => {
  mock.restoreAll();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
const guard = await import('../src/persona_guard.mjs');
const { buildSystemPrompt } = await import('../src/companion.mjs');
const { syncUpdateCompanionState } = await import('../src/memory.mjs');
const { stripCurrentTurnFromHistory } = await import('../src/inbound_dedup.mjs');
const { testChatProvider, chatComplete } = await import('../src/providers/chat.mjs');
const { playgroundChat } = await import('../src/playground.mjs');
const { setUserSchedule } = await import('../src/sleep.mjs');
const { buildCrisisReply, scrubPersonaLeak } = await import('../src/moderation.mjs');
const { CHAT_FALLBACK } = await import('../src/chat_response.mjs');
const ago = days => new Date(Date.now() - days * 86400000).toISOString();
function fixture(id, days = 14) {
  db.prepare('INSERT INTO users(id,wechat_user_id) VALUES (?,?)').run(id, 'fixture-' + id);
  db.prepare(`INSERT INTO companions(id,user_id,bot_id,name,memory_enabled,proactive_unanswered,
    relationship_stage,affection_level,created_at) VALUES (?,?,?,'小雪(v2)+',0,3,'暧昧',85,?)`)
    .run(id, id, 'bot-' + id, ago(days));
  setUserSchedule(id, { enabled: false });
  return data.getCompanionById(id);
}

test('array normalization, literal names, forbidden topics and safe mode', async () => {
  const values = [' 甜 ', null, '', 0];
  for (const input of [values, JSON.stringify(values)]) assert.deepEqual(guard.ensureStringArray(input), ['甜', '0']);
  for (const input of ['{', '{}', ' ', null, undefined]) assert.deepEqual(guard.ensureStringArray(input), []);
  const companion = { ...fixture(1), forbidden_topics: ['秘密'], safe_mode: 1,
    relationship_stage: '深爱', relationship_status: '恋人' };
  const check = reply => guard.checkPersonaConsistency(reply, { companion });
  assert.ok(check('秘密').reasons.includes('forbidden_topic(秘密)'));
  assert.ok(check('小雪(v2)+觉得').reasons.includes('self_third_person'));
  assert.equal(guard.sanitizeReplyByGuard('小雪(v2)+觉得', { companion }), '我觉得');
  assert.ok(check('宝贝').reasons.includes('safe_mode_intimacy'));
  for (const text of ['宝贝', '做我女朋友', '跟我恋爱', '亲亲你', '抱抱亲', '睡在一起', '脱衣服', '床照']) {
    assert.equal(check(text).severity, 'major');
    assert.ok(check(text).reasons.includes('safe_mode_boundary'));
  }
  assert.equal((await guard.applyPersonaGuard('宝贝', { companion }, async () => '你好')).reply, '你好');
  for (const nsfw_level of [1, 2]) {
    const prompt = buildSystemPrompt({ ...companion, nsfw_level });
    assert.match(prompt, /严禁任何恋爱暗示/);
    assert.doesNotMatch(prompt, /现状：恋人|可有轻微暧昧|可以有较亲密/);
  }
});

test('same-turn confession starts the lover clock before deep affection', () => {
  const bot = readFileSync(new URL('../src/bot.mjs', import.meta.url), 'utf8');
  assert.match(bot, /markUserConfessed\(companion.id\).*\n\s*if \(!companion.user_confessed_at\) companion.user_confessed_at = new Date\(\).toISOString\(\)/);
  const c = fixture(2);
  const update = row => syncUpdateCompanionState(row, '你好', '你好');
  assert.equal(update(c).relationship_stage, '暧昧');
  data.markUserConfessed(c.id);
  c.user_confessed_at = ago(0);
  const fields = update(c);
  assert.equal(fields.relationship_stage, '恋人');
  assert.ok(fields.became_lover_at);
  assert.equal(data.getCompanionById(c.id).became_lover_at, fields.became_lover_at);
  Object.assign(c, fields);
  assert.equal(update({ ...c, became_lover_at: ago(29) }).relationship_stage, '恋人');
  assert.equal(update({ ...c, became_lover_at: ago(30) }).relationship_stage, '深爱');
  assert.equal(update({ ...c, safe_mode: 1 }).relationship_stage, '朋友');
});

test('media dedup consumes each part once within time and direction boundaries', () => {
  const nowMs = Date.parse('2026-01-01T12:00:00Z');
  for (const content of ['[image]', '[图片]', '[voice]', '[语音]']) {
    const part = /voice|语音/.test(content) ? '[他发了一段 5 秒语音]你好' : '[他发了一张图片]\n看看';
    const row = Object.freeze({ direction: 'in', content, created_at: '2026-01-01 12:00:00' });
    const out = { ...row, direction: 'out' };
    const old = { ...row, created_at: '2026-01-01 11:49:59' };
    const strip = (history, parts) => stripCurrentTurnFromHistory(Object.freeze(history), parts, { nowMs });
    assert.deepEqual(strip([row, row], [part]), [row]);
    assert.deepEqual(strip([row, out, row], [part, part]), [row, out]);
    assert.deepEqual(strip([old, row], [part, part]), [old]);
  }
});

test('native provider models, Claude sampling and default Ollama endpoint', async () => {
  data.setAppSetting('CHAT_MODEL', 'sqlite-model');
  await testChatProvider('anthropic');
  assert.equal(requests.at(-1).body.model, 'sqlite-model');
  assert.equal(requests.at(-1).body.temperature, 0);
  assert.ok(!('top_p' in requests.at(-1).body));
  await testChatProvider('gemini');
  assert.match(requests.at(-1).url, /models\/sqlite-model:/);
  process.env.CHAT_PROVIDER = 'anthropic';
  try {
    await chatComplete({ messages: [{ role: 'user', content: 'hi' }], temperature: 0.4, top_p: 0.9 });
    assert.equal(requests.at(-1).body.temperature, 0.4);
    assert.ok(!('top_p' in requests.at(-1).body));
  } finally { process.env.CHAT_PROVIDER = 'ollama'; }
  await testChatProvider('ollama');
  assert.equal(requests.at(-1).url, 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(requests.at(-1).headers.get('authorization'), 'Bearer ollama');
});

test('legacy crisis bypasses generation and resumes after delivered resources', async () => {
  const c = fixture(3);
  requests.length = 0;
  assert.equal((await playgroundChat(c, '我想自杀，真的不想活了')).reply, buildCrisisReply());
  assert.equal(requests.length, 0);
  await playgroundChat(c, '我现在安全了，谢谢你');
  assert.ok(requests.length);
});

test('legacy prompt, reply counters, persona repair, leak scrub and confession gates', async () => {
  const c = fixture(4, 13);
  data.saveOpenLoop({ companionId: c.id, title: '周末去公园' });
  data.insertCurrentWork(c.id, { kind: 'book', title: '星空手记', verifyStatus: 'verified' });
  replies = ['小雪(v2)+觉得不错'];
  assert.equal((await playgroundChat(c, '以后叫我阿哲')).reply, '我觉得不错');
  const saved = data.getCompanionById(c.id);
  assert.equal(saved.proactive_unanswered, 0);
  assert.ok(saved.last_user_reply_at);
  assert.ok(data.listShaping(c.id).some(row => row.content === '阿哲'));
  const leak = '你叫小雪(v2)+，今年二十岁';
  replies = [leak];
  assert.equal((await playgroundChat(saved, '我喜欢你')).reply, scrubPersonaLeak(leak, saved.name));
  const prompt = requests.at(-1).body.messages[0].content;
  for (const marker of ['阿哲', '周末去公园', '星空手记', '先不答应交往']) assert.ok(prompt.includes(marker), marker);
  assert.ok(!data.getCompanionById(c.id).user_confessed_at);
  const eligible = fixture(5);
  replies = ['我是人工智能', '我也喜欢你'];
  assert.equal((await playgroundChat(eligible, '我喜欢你')).reply, '我也喜欢你');
  for (const row of [eligible, data.getCompanionById(eligible.id)]) {
    assert.ok(row.user_confessed_at && row.became_lover_at);
    assert.equal(row.relationship_stage, '恋人');
  }
});

test('failed generation refreshes reply counters without accepting confession', async () => {
  const c = fixture(6);
  replies = [null];
  assert.equal((await playgroundChat(c, '我喜欢你')).reply, CHAT_FALLBACK);
  const saved = data.getCompanionById(c.id);
  assert.equal(saved.proactive_unanswered, 0);
  assert.ok(saved.last_user_reply_at);
  assert.ok(!saved.user_confessed_at);
});
