import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'm2-3b-'));
Object.assign(process.env, {
  DB_PATH: join(dir, 'offline.db'), XIYU_DATA_DIR: dir, LOG_DIR: dir, LOG_LEVEL: 'error',
  WEATHER_LIVE_ENABLED: '0', SEARCH_PROVIDER: '', EMBEDDING_PROVIDER: 'disabled',
  CHAT_PROVIDER: 'openai-compatible', CHAT_MODEL: 'fixture', OPENAI_COMPATIBLE_API_KEY: 'fixture',
  OPENAI_COMPATIBLE_BASE_URL: 'https://fixture.invalid/v1', PROVIDER_RETRY_MAX: '0',
  INNER_OS_ENABLED: 'false', BEHAVIOR_ENABLED: 'true',
});
const prompts = [];
globalThis.fetch = async (url, options) => {
  assert.equal(String(url), 'https://fixture.invalid/v1/chat/completions');
  const { messages } = JSON.parse(options.body);
  const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  prompts.push(system);
  const content = system.includes('decision') ? '{"decision":"keep","reasons":[]}' : '好呀，老大。';
  return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
};
await import('openai/shims/web');
const db = await import('../src/db.mjs');
const sql = db.getDb();
after(() => {
  sql.close();
  rmSync(dir, { recursive: true, force: true });
});
sql.exec("INSERT INTO users(id,wechat_user_id) VALUES(1,'web_account_1')");
function fixture() {
  return sql.prepare("INSERT INTO companions(user_id,bot_id,name,memory_enabled,safe_mode) VALUES(1,'web','晴晴',0,0)").run().lastInsertRowid;
}
function memory(companionId, content) {
  return db.saveMemory({ companionId, userId: 1, memoryType: 'fact', memoryLayer: 'user_fact', content });
}

test('P1-9 direct teaching only, across both web prompt modes and probe', async () => {
  const { detectTeaching } = await import('../src/shaping.mjs');
  for (const text of ['老板叫我加班','老板叫我宝宝','同事叫我小张','妈叫我回家','医生叫我多喝水',
    '朋友叫我胖子','他叫我去开会','你叫我等一下','这杯奶茶甜一点','空调开高冷一点','对猫温柔一点']) {
    assert.deepEqual(detectTeaching(text), [], text);
  }
  for (const verb of '加改写发打拿送接开关穿洗睡休别不少多早晚快慢留陪请交签') {
    assert.deepEqual(detectTeaching('你叫我' + verb + '东西'), []);
  }
  for (const text of ['以后叫我老大','喊我哥','宝贝，以后叫我哥哥']) assert.equal(detectTeaching(text)[0].kind, 'nickname');
  for (const text of ['你说话皮一点','语气温柔一点','回复甜一点','聊天稍微正经点']) assert.equal(detectTeaching(text)[0].kind, 'style');
  const { playgroundChat } = await import('../src/playground.mjs');
  const { setUserSchedule } = await import('../src/sleep.mjs');
  setUserSchedule(1, { enabled: false });
  for (const enabled of ['true','false']) {
    process.env.BEHAVIOR_ENABLED = enabled;
    const companion = db.getCompanionById(fixture());
    for (const probe of [true,false]) {
      prompts.length = 0;
      await playgroundChat(companion, '以后叫我老大', { probe });
      assert.ok(prompts.length);
      assert.equal(prompts.some(p => p.includes('他要你以后叫他「老大」')), !probe, enabled);
    }
  }
});

test('P1-10 require independent minor and explicit sexual signals', async () => {
  const { shouldStoreMemory } = await import('../src/privacy_filter.mjs');
  for (const term of ['性格很好','感性','理性','女性朋友','过敏性鼻炎']) {
    for (const age of [16,25]) assert.ok(shouldStoreMemory(age + '岁女孩' + term));
  }
  for (const age of [18,22,25,30,117]) assert.ok(shouldStoreMemory(age + '岁举报色情网站'));
  for (const text of ['17 岁遭性侵','举报裸照涉及儿童','25岁和9岁涉及猥亵','高中生色情','幼童裸体']) {
    assert.equal(shouldStoreMemory(text), false, text);
  }
});

test('P1-12 zero reflection weight persists with importance 2', async () => {
  const { applyReflectionMemoryUpdates } = await import('../src/reflection.mjs');
  const id = fixture();
  const turn = db.saveConversationTurn(id, 'user', '我喜欢橙色。');
  await applyReflectionMemoryUpdates(id, { new_memories: [{
    memory_layer: 'user_fact', memory_weight: 0, subject: 'user', confidence: 0.95,
    content: turn.content, evidence: [{ turn_id: turn.id, quote: turn.content }], replaces_memory_ids: [],
  }] }, { userId: 1, allowedTurnIds: [turn.id], shownMemoryIds: [], sourceMemoryIds: [],
    expectedRecallRevision: db.getMemoryRecallBarrier(id, 1).revision });
  assert.equal(db.getRecallableMemories(id, 1)[0].importance, 2);
});

test('P1-13 export sanitizes both copies of evidence without changing source or safe text', async () => {
  const { buildCompanionExport, validateCompanionImport } = await import('../src/persona_export.mjs');
  const id = fixture();
  const turns = [db.saveConversationTurn(id,'user','密码是abc123','电话13800138000'),
    db.saveConversationTurn(id,'user','我喜欢蓝色')];
  const evidence = turns.map(t => ({ turn_id: t.id, quote: t.content }));
  sql.prepare('UPDATE companion_memories SET memory_evidence=? WHERE id=?')
    .run(JSON.stringify(evidence), memory(id, '喜欢蓝色'));
  const payload = buildCompanionExport(id, { includeMemories: true });
  const quotes = JSON.parse(payload.core_memories[0].memory_evidence);
  assert.deepEqual(quotes.map(q => q.quote), ['[已脱敏:敏感内容]', '我喜欢蓝色']);
  assert.deepEqual(payload.evidence_turns.map(t => t.content), quotes.map(q => q.quote));
  assert.doesNotMatch(JSON.stringify(payload), /abc123|13800138000/);
  assert.equal(payload.evidence_turns[1].topic, null);
  assert.equal(validateCompanionImport(payload).valid, true);
  assert.equal(sql.prepare('SELECT content FROM companion_conversation_turns WHERE id=?').get(turns[0].id).content, turns[0].content);
});

test('P1-13 explicit null clears nullable fields, invalid and omitted inputs retain defaults', async () => {
  const { buildCompanionExport, importCompanionForUser, sanitizeImportedCompanion } = await import('../src/persona_export.mjs');
  const payload = buildCompanionExport(fixture());
  payload.companion = { name: '晴晴', age: null, mbti: null, height: undefined, role_title: null,
    temperature: 'invalid', max_tokens: 'invalid', proactive_time_window: null };
  assert.deepEqual(sanitizeImportedCompanion(payload).companionFields,
    { name: '晴晴', age: null, mbti: null, proactive_time_window: null });
  const { companionId } = await importCompanionForUser(1, null, 'web', payload);
  const row = db.getCompanionById(companionId);
  assert.deepEqual([row.age,row.height,row.role_title,row.temperature,row.max_tokens,row.proactive_time_window],
    [null,165,'邻家女孩',0.7,2000,null]);
});

function entity(id, name, time = '2026-01-01') {
  return sql.prepare("INSERT INTO memory_entities(companion_id,entity_type,name,updated_at) VALUES(?,'person',?,?)")
    .run(id,name,time).lastInsertRowid;
}
function link(id, source, target, evidence, time = '2026-01-01') {
  sql.prepare("INSERT INTO memory_relations(companion_id,source_entity_id,target_entity_id,relation_type,evidence_memory_id,created_at) VALUES(?,?,?,'knows',?,?)")
    .run(id,source,target,evidence,time);
}
const { getCompanionEventGraph: graph } = await import('../src/event_graph.mjs');
test('P1-14 filter before limiting, retain shared and standalone nodes', () => {
  const id = fixture();
  const good = memory(id,'我认识小明'), hidden = memory(id,'我认识小李');
  const shared = entity(id,'我','2026-02-01');
  link(id,shared,entity(id,'小明'),good);
  link(id,shared,entity(id,'小李','2026-03-01'),hidden,'2026-03-01');
  link(id,shared,entity(id,'失效'),9999999);
  entity(id,'独立');
  sql.prepare('UPDATE companion_memories SET sensitive_flag=1 WHERE id=?').run(hidden);
  assert.deepEqual(graph(id).entities.map(e => e.name).sort(), ['我','小明','独立'].sort());
  assert.deepEqual(graph(id,{ limit: 1 }).relations.map(r => r.evidence_memory_id), [good]);
  db.deleteMemory(hidden,id);
  assert.equal(sql.prepare('SELECT count(*) n FROM memory_entities WHERE companion_id=? AND name=?').get(id,'小李').n,0);
  assert.equal(graph(id).relations.length,1);
});

test('P1-14 remove graph rows on restriction, deletion and both clears, scoped by owner', async () => {
  const other = fixture();
  link(other,entity(other,'A'),entity(other,'B'),null);
  for (const change of [{ sensitive_flag: 1 },{ do_not_mention: 1 },{ memory_status: 'deleted' },'delete','soft','clear']) {
    const id = fixture(), mid = memory(id,'我认识小白');
    link(id,entity(id,'我'),entity(id,'小白'),mid);
    db.clearMemories(id,999);
    assert.equal(graph(id).relations.length,1);
    if (change === 'clear') db.clearMemories(id,1);
    else if (change === 'soft') db.softClearMemories(id,1);
    else if (change === 'delete') db.deleteMemory(mid,id);
    else db.patchMemory(mid,id,change);
    for (const table of ['memory_entities','memory_relations']) {
      assert.equal(sql.prepare('SELECT count(*) n FROM '+table+' WHERE companion_id=?').get(id).n,0);
    }
  }
  assert.equal(graph(other).relations.length,1);
  const id = fixture();
  memory(id,'喜欢海边');
  db.softDeleteMemory(memory(id,'喜欢高山'),id);
  // Exercise both API queries against SQLite without opening an HTTP server.
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../src/api.mjs', import.meta.url),'utf8');
  const counts = [...source.matchAll(/const (?:memCount|memoryCount) = db\.prepare\("([^"]+)"\)/g)];
  assert.deepEqual(counts.map(m => sql.prepare(m[1]).get(id).n), [1,1]);
});

test('P1-21 late onset anchors to Shanghai midnight, legacy end times resolve by date only for period', async () => {
  const { refreshLifeState, tickLifeState, periodWindowToday } = await import('../src/life_state.mjs');
  const id = fixture(), day = 86400000;
  const midnight = Date.parse('2026-12-01T00:00:00+08:00');
  const now = Array.from({ length: 60 }, (_,i) => midnight + (i+1)*day - 1)
    .find(t => periodWindowToday(id,t).dayIndex === 1 && periodWindowToday(id,t).active);
  assert.ok(now);
  assert.equal(refreshLifeState({ id, age: 25 },now).onset,1);
  const [row] = db.getActiveLifeStates(id);
  assert.equal(Date.parse(row.started_at), now + 1 - 2*day);
  const end = Date.parse(row.expected_end_at);
  assert.equal(end, Date.parse(row.started_at) + periodWindowToday(id,now).windowLen*day);
  const legacy = { ...row, expected_end_at: new Date(end+3600000).toISOString() };
  assert.deepEqual(tickLifeState([legacy],end-1).resolve,[]);
  assert.deepEqual(tickLifeState([legacy,{ ...legacy, id: -1, kind: 'injury' }],end).resolve,[row.id]);
});

test('P1-22 web-only batch counts real user turns after event and includes normal owners', async () => {
  const { runArcTimeTickBatch } = await import('../src/relationship_arc_runtime.mjs');
  sql.exec("INSERT INTO user_accounts(id,username,email,password_hash) VALUES(1,'fixture','test@example.org','fixture')");
  const normal = fixture();
  sql.prepare('UPDATE companions SET owner_account_id=1 WHERE id=?').run(normal);
  const old = new Date(Date.now()-80*3600000);
  function hurt(count) {
    const id = fixture();
    db.setArcState(id,'hurt',old.toISOString());
    db.applyArcEventOp(id,null,{ op:'create', type:'neglect', severity:2 },{ stateBefore:'normal',stateAfter:'hurt',now:old });
    db.saveConversationTurn(id,'assistant','回复');
    const fake = db.saveConversationTurn(id,'user','模拟');
    sql.prepare('UPDATE companion_conversation_turns SET synthetic=1 WHERE id=?').run(fake.id);
    const prior = db.saveConversationTurn(id,'user','以前');
    sql.prepare('UPDATE companion_conversation_turns SET created_at=? WHERE id=?').run(old.toISOString(),prior.id);
    for (let i=0;i<count;i++) db.saveConversationTurn(id,'user','收到'+i);
    return id;
  }
  const ids = [hurt(0),hurt(4),hurt(5)];
  const result = runArcTimeTickBatch();
  assert.equal(result.total,4);
  assert.deepEqual(ids.map(id => db.getArcState(id).arc_state),['cold','hurt','normal']);

  // Mirrored messages count once. The larger channel count wins in either direction.
  const { runArcTimeTickOne } = await import('../src/relationship_arc_runtime.mjs');
  const mirrored = hurt(4);
  const inbound = sql.prepare("INSERT INTO wechat_messages(from_user,to_user,msg_type) VALUES('wx','bot','text')");
  for (let i=0;i<4;i++) inbound.run();
  const companion = { id: mirrored, user_id: 1, wechat_user_id:'wx', bot_id:'bot' };
  assert.equal(runArcTimeTickOne(companion),'hurt');
  inbound.run();
  assert.equal(runArcTimeTickOne(companion),'normal');

  sql.exec("ALTER TABLE users ADD COLUMN account_id INTEGER; UPDATE users SET account_id=1");
  assert.equal(runArcTimeTickBatch().total, sql.prepare('SELECT COUNT(*) n FROM companions').get().n);
});

test('P1-23 immediate actions and grounded scenes survive, unsupported aside trims', async () => {
  const { reviewGroundedReply } = await import('../src/reply_review.mjs');
  const keep = async () => ({ text: '{"decision":"keep","reasons":[]}', provider:'fixture', model:'judge' });
  const review = async (draft,state={}) => (await reviewGroundedReply({
    companion:{ id:1, name:'晴晴' }, draft, probe:true, context:{ version:1, state,
      current:{ role:'user', text:'味道还不错' }, history:[], facts:[], events:[], unknown:[] },
  },keep)).reply;
  for (const draft of ['我刚喝了杯水','我刚吃完饭','我刚刚吃了点东西啦','我才喝了口水。']) assert.equal(await review(draft),draft);
  const draft = '我晚上吃了番茄面。';
  for (const state of [{ activity:{ activity:'吃番茄面' } },{ activity:{ scene:draft } },
    { scene:draft },{ lastScene:draft },{ dailySchedule:'晚餐吃番茄面' }]) assert.equal(await review(draft,state),draft);
  const aside = '味道不错就好～我晚上随便吃了点，现在也有点馋了。';
  assert.equal(await review(aside),'味道不错就好～');
  assert.equal(await review('好呀～我刚喝了杯水又去了商场。'),'好呀～');
});

test('P1-24 configured settings override env and check-ins avoid external search', async () => {
  const { shouldSearch, getActiveSearchProvider } = await import('../src/web_search.mjs');
  process.env.SEARCH_PROVIDER = 'brave';
  process.env.TAVILY_API_KEY = 'fixture';
  assert.equal(getActiveSearchProvider().id,'brave');
  db.setAppSetting('SEARCH_PROVIDER','tavily');
  assert.equal(getActiveSearchProvider().id,'tavily');
  for (const q of ['今天吃什么','你最近怎么样','今天忙吗','现在在干嘛？']) {
    assert.deepEqual(shouldSearch(q),{ search:false, reason:'personal_chat_exempt' });
  }
  for (const q of ['今天天气怎么样','明天上海会下雨吗','今天比赛怎么样','今天价格怎么样']) assert.ok(shouldSearch(q).search);
});

test('P1-25 Azure SSML signs and rounding', async () => {
  const { formatAzureRatePct } = await import('../src/providers/tts.mjs');
  assert.deepEqual([1,1.25,0.8,'1.126',undefined].map(formatAzureRatePct),['+0%','+25%','-20%','+13%','+0%']);
});
