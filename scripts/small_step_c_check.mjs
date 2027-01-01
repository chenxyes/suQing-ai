import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { hashMemoryContent } from '../src/memory_vectors.mjs';
import { buildReplyContext } from '../src/reply_context.mjs';
import { rankMemoryCandidates } from '../src/memory_retrieval.mjs';

const temp = mkdtempSync(path.join(tmpdir(), 'small-step-c-'));
Object.assign(process.env, { DB_PATH: path.join(temp, 'fixture.db'), LOG_DIR: temp,
  USER_MEMORIES_DIR: temp, EMBEDDING_PROVIDER: 'offline-fixture' });
globalThis.fetch = async () => { throw new Error('Network forbidden'); };
const old = new Database(process.env.DB_PATH);
old.exec(`CREATE TABLE memory_recall_barriers (companion_id INTEGER, user_id TEXT, revision INTEGER,
  revoked_at TEXT, turn_id_cutoff INTEGER, PRIMARY KEY(companion_id,user_id));
  INSERT INTO memory_recall_barriers VALUES(1,'1',4,'2026-01-01',3);
  CREATE TABLE user_profile_evidence (companion_id INTEGER, user_id TEXT, field TEXT, source_memory_ids TEXT,
    manual_revision INTEGER, PRIMARY KEY(companion_id,user_id,field));
  INSERT INTO user_profile_evidence VALUES(1,'1','user_name',NULL,4),(1,'1','notes',NULL,2);`);
old.close();
let m = await import('../src/db.mjs');
let db = m.getDb();
db.pragma('foreign_keys=OFF');
process.on("exit",() => { db.close(); rmSync(temp,{recursive:true,force:true}); });
const { indexMemory } = await import('../src/memory_indexing.mjs');
const { listReplyEvents, followupStillCurrent } = await import('../src/event_memory.mjs');
const { applyReflectionMemoryUpdates } = await import('../src/reflection.mjs');

// Use the real module bodies with offline providers and an isolated scheduler roster.
const url = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const fixture = globalThis.stepCFixture = { calls: [], output: {}, companions: [] };
const ai = url(`export const extractStructuredInfo = async (_,input) => {
  stepCFixture.input = input.startsWith('{') ? JSON.parse(input) : input; return JSON.stringify(stepCFixture.output);
};
export const generateReply = async (_,history,input) => { stepCFixture.calls.push(input); return '日记摘要'; };
export const embedTextWithDescriptor = async () => null;`);
async function offline(name, extra = '') {
  const file = new URL('../src/' + name + '.mjs',import.meta.url);
  const source = readFileSync(file,'utf8').replace(/from '(\.\/[^']+)'/g, (_,spec) => {
    let href = new URL(spec,file).href;
    if (spec === './ai.mjs') href = ai;
    if (spec === './db.mjs') href = url("export * from '" + href + "'; export const getAllActiveCompanions = () => stepCFixture.companions;");
    return "from '" + href + "'";
  });
  return import(url(source + extra));
}
const memory = await offline('memory');
const { runDaily } = await offline('plan_tasks','\nexport { runDaily };');
let seq = 100;
const row = id => db.prepare('SELECT * FROM companion_memories WHERE id=?').get(id);
function scope() {
  const id = ++seq;
  db.prepare('INSERT INTO companions(id,user_id,bot_id,memory_enabled) VALUES(?,?,?,1)').run(id,id,'bot'+id);
  const base = { companionId:id,userId:id,memoryType:'fact' };
  const barrier = () => m.getMemoryRecallBarrier(id,id);
  const turn = (content,role='user') => m.saveConversationTurn(id,role,content);
  const save = (content,options={}) => m.saveMemory({...base,content,...options});
  const fact = (t,quote=t.content,options={}) => m.saveGroundedMemory({...base,subject:'user',content:quote,
    evidence:[{turn_id:t.id,quote}],allowedTurnIds:[t.id],expectedRecallRevision:barrier().revision,...options}).memory;
  const ids = () => m.getRecallableMemories(id,id).map(r => r.id);
  const profile = () => m.getUserProfileForRecall(id,id);
  return {id,barrier,turn,save,fact,ids,profile};
}

await test('old manual visibility is frozen exactly once',async () => {
  db.prepare('INSERT INTO user_profiles(user_id,companion_id,user_name,notes) VALUES(1,1,?,?)').run('小雨','旧记录');
  assert.deepEqual(m.getUserProfileForRecall(1,1),{user_name:'小雨'});
  assert.equal(m.getMemoryRecallBarrier(1,1).clear_turn_id_cutoff,3);
  assert.equal(db.prepare("SELECT manual_revision FROM user_profile_evidence WHERE field='notes'").pluck().get(),-1);
  db.exec('UPDATE memory_recall_barriers SET revision=5 WHERE companion_id=1');
  const reopened = await import('../src/db.mjs?reopen');
  assert.equal(reopened.getMemoryRecallBarrier(1,1).clear_revision,4);
  assert.equal(reopened.getMemoryRecallBarrier(1,1).summary_revision,4);
  assert.deepEqual(reopened.getUserProfileForRecall(1,1),{user_name:'小雨'});
  reopened.getDb().close();
});

for (const method of ['patchMemory','deleteMemory','archiveMemory','softDeleteMemory']) {
  await test(method + ' revokes only old evidence, its summary lineage and matching appointments',async () => {
    const {id,turn,fact,save,ids,profile,barrier} = scope();
    m.upsertUserProfile(id,id,{user_name:'小雨'},{manual:true});
    const a = turn('我喜欢烤鱼'), b = turn('我喜欢爬山');
    const target = fact(a);
    const daily = t => save('日记'+t.id,{memoryType:'daily_summary',sourceMemoryIds:[],expectedRecallRevision:barrier().revision,
      originMetadata:{minTurnId:t.id,maxTurnId:t.id}});
    const bad = daily(a), good = daily(b);
    const weekly = source => save('周记'+source,{memoryType:'weekly_summary',sourceMemoryIds:[source]});
    const downstream = weekly(bad), safe = weekly(good);
    const monthly = save('月记',{memoryType:'monthly_summary',sourceMemoryIds:[safe]});
    const legacy = save('旧摘要',{memoryType:'daily_summary'});
    const loop = t => Number(db.prepare("INSERT INTO companion_open_loops(companion_id,title,loop_kind,source_message_id) VALUES(?,'约定','appointment',?)").run(id,String(t.id)).lastInsertRowid);
    const gone = loop(a), pending = loop(b);
    m[method](target.id,id,{content:'改写'});
    assert.equal(barrier().revision,1);
    assert.equal(barrier().turn_id_cutoff,0);
    assert.equal(profile().user_name,'小雨');
    for (const key of [bad,downstream,legacy]) assert.ok(!ids().includes(key));
    for (const key of [good,safe,monthly]) assert.ok(ids().includes(key));
    assert.deepEqual(m.getConversationTurnsBetween(id,'2000-01-01','2100-01-01').map(t=>t.id),[b.id]);
    assert.deepEqual(m.getMemoryEvidenceTurns(id,id,[a.id]),[]);
    assert.deepEqual(listReplyEvents(id).map(e=>e.id),[pending]);
    assert.equal(followupStillCurrent(id,gone,b.id),false);
    assert.ok(followupStillCurrent(id,pending,b.id));
    const reflect = t => applyReflectionMemoryUpdates(id,{new_memories:[{memory_layer:'user_fact',memory_weight:0,
      content:t.content,subject:'user',evidence:[{turn_id:t.id,quote:t.content}]}]},
    {userId:id,expectedRecallRevision:barrier().revision,allowedTurnIds:[t.id],shownMemoryIds:[good]});
    assert.equal((await reflect(a)).inserted,0);
    assert.equal((await reflect(b)).inserted,1);
    const reflected = m.getRecallableMemories(id,id).find(r=>r.content===b.content);
    assert.equal(reflected.importance,2);
    assert.equal(reflected.source_memory_ids,null);
    const synthetic = save('合成旧行'), dependent = weekly(synthetic);
    assert.equal(m.quarantineSyntheticMemories(id,id,[{id:synthetic,contentHash:hashMemoryContent(row(synthetic).content)}],{expectedRecallRevision:1}),1);
    assert.equal(barrier().revision,2);
    assert.equal(barrier().turn_id_cutoff,0);
    assert.ok(!ids().includes(dependent) && ids().includes(good) && ids().includes(reflected.id));
    m.deleteMemory(save('无证据'),id);
    assert.equal(barrier().turn_id_cutoff,b.id);
    assert.equal(barrier().clear_turn_id_cutoff,0);
    assert.ok(followupStillCurrent(id,pending,b.id));
    assert.equal(profile().user_name,'小雨');
    for (const key of [good,safe,monthly]) assert.ok(!ids().includes(key));
    const later = turn('我喜欢滑雪');
    const fresh = daily(later);
    assert.ok(fresh && ids().includes(fresh));
    m.softClearMemories(id,id);
    assert.equal(barrier().clear_revision,1);
    assert.equal(barrier().clear_turn_id_cutoff,later.id);
    assert.equal(profile(),null);
    assert.deepEqual(listReplyEvents(id),[]);
    assert.equal(followupStillCurrent(id,pending,b.id),false);
    assert.deepEqual(ids(),[]);
  });
}

for (const memoryOrigin of ['manual','system_event']) {
  for (const method of ['softDeleteMemory','deleteMemory','patchMemory']) {
    await test(method + ' preserves unrelated history for ' + memoryOrigin, () => {
      const {id,turn,save,ids,barrier} = scope();
      const t = turn('我喜欢露营');
      const daily = save('露营日记',{memoryType:'daily_summary',sourceMemoryIds:[],
        originMetadata:{minTurnId:t.id,maxTurnId:t.id}});
      const source = save('原始记录',{memoryOrigin,memorySubject:memoryOrigin === 'manual' ? 'user' : 'companion'});
      const derived = save('相关周记',{memoryType:'weekly_summary',sourceMemoryIds:[source]});
      assert.ok(ids().includes(derived));
      if (method === 'patchMemory') m.patchMemory(source,id,{content:'新记录'},{manual:true});
      else m[method](source,id);
      assert.equal(barrier().summary_revision,0);
      assert.equal(barrier().turn_id_cutoff,0);
      assert.deepEqual(m.getConversationTurnsBetween(id,'2000-01-01','2100-01-01').map(r=>r.id),[t.id]);
      assert.equal(row(derived).recall_blocked,1);
      assert.deepEqual(ids().sort(),method === 'patchMemory' ? [daily,source].sort() : [daily]);
      if (method === 'patchMemory') assert.equal(row(source).content,'新记录');
    });
  }
}

await test('manual edit revokes original evidence and subsequent deletion preserves other turns', () => {
  const {id,turn,save,fact,ids,barrier} = scope();
  const a = turn('我喜欢烤鱼'), b = turn('我喜欢爬山');
  const source = fact(a).id;
  const daily = save('爬山日记',{memoryType:'daily_summary',sourceMemoryIds:[],
    originMetadata:{minTurnId:b.id,maxTurnId:b.id}});
  m.patchMemory(source,id,{content:'新记录'},{manual:true});
  assert.equal(row(source).memory_origin,'manual');
  for (const remove of [false,true]) {
    if (remove) m.softDeleteMemory(source,id);
    assert.equal(ids().includes(source),!remove);
    assert.equal(barrier().turn_id_cutoff,0);
    assert.deepEqual(db.prepare('SELECT turn_id FROM memory_revoked_turns WHERE companion_id=?').pluck().all(id),[a.id]);
    assert.deepEqual(m.getConversationTurnsBetween(id,'2000-01-01','2100-01-01').map(r=>r.id),[b.id]);
    assert.ok(ids().includes(daily));
  }
});

await test('notes merge retains exact surviving sources, respects limits and manual entries',async () => {
  const {id,turn,fact,profile} = scope();
  const add = async text => {
    const t = turn(text), source = fact(t);
    await memory.extractAndUpdateUserProfile(id,id,'',{turnIds:[t.id]});
    return source.id;
  };
  const first = await add('我喜欢爬山');
  await add('我喜欢游泳');
  assert.equal(profile().notes,'我喜欢爬山\n我喜欢游泳');
  m.softDeleteMemory(first,id);
  await add('我喜欢读书');
  assert.equal(profile().notes,'我喜欢游泳\n我喜欢读书');
  for (let n=0;n<22;n++) await add('我喜欢第'+n+'首歌');
  assert.equal(profile().notes.split('\n').length,20);
  for (let n=0;n<3;n++) await add('我喜欢'+ '故事'.repeat(195) + n);
  assert.ok(profile().notes.length <= 900);
  const kept = JSON.parse(db.prepare("SELECT source_memory_ids FROM user_profile_evidence WHERE companion_id=? AND field='notes'").pluck().get(id));
  assert.deepEqual(kept.map(key=>row(key).content),profile().notes.split('\n'));
  m.upsertUserProfile(id,id,{notes:'人工记录'},{manual:true});
  await add('我喜欢散步');
  assert.equal(profile().notes,'人工记录');
});

await test('clause attribution, adjacent correction, cross-subject replacement and pure retraction',async () => {
  const {id,turn,fact,save} = scope();
  assert.ok(fact(turn('我喜欢吃拉面，你呢？'),'我喜欢吃拉面'));
  assert.ok(fact(turn('最近我们家的猫爱吃鱼')));
  for (const text of ['我喜欢游泳？','如果我喜欢游泳','你说我喜欢游泳','我喜欢游泳，这是假的']) {
    assert.equal(fact(turn(text),'我喜欢游泳'),null);
  }
  for (const [subject,topic] of [['companion','妹妹'],['shared','哥哥']]) {
    const oldId = save('我有一个'+topic,{memorySubject:subject});
    const quote = '我没有'+topic;
    assert.ok(fact(turn('更正，我喜欢骑车'), '我喜欢骑车',{replacesMemoryIds:[oldId]}) === null);
    assert.ok(fact(turn('更正，'+quote),quote,{replacesMemoryIds:[oldId]}));
    assert.equal(row(oldId).memory_status,'contradicted');
  }
  const original = fact(turn('我喜欢滑雪'));
  save('日记不能用于更正',{memoryType:'daily_summary',sourceMemoryIds:[],expectedRecallRevision:2});
  for (const [content,status] of [['我不喜欢游泳','active'],['我不喜欢滑雪','contradicted']]) {
    const t = turn(content);
    fixture.output = {memories:[{retract_memory_ids:[original.id],evidence:[{turn_id:t.id,quote:content}]}]};
    await memory.extractAndSaveMemories(id,id,'','',{turnIds:[t.id]});
    assert.ok(!fixture.input.existing_memories.some(r=>r.content.includes('日记')));
    assert.equal(row(original.id).memory_status,status);
    assert.ok(!m.getRecallableMemories(id,id).some(r=>r.content===content));
  }
});

await test('daily skips assistant-only and persists bounded source range',async () => {
  const {id,turn,ids} = scope();
  fixture.companions = [{id,user_id:id}];
  const add = role => {
    const t = turn('对话材料',role);
    db.prepare("UPDATE companion_conversation_turns SET created_at='2026-12-01 08:00:00' WHERE id=?").run(t.id);
    return t.id;
  };
  const minTurnId = add('assistant');
  await runDaily('2026-12-02');
  assert.equal(fixture.calls.length,0);
  const maxTurnId = add('user');
  await runDaily('2026-12-02');
  assert.match(fixture.calls[0],/未经对方确认/);
  assert.deepEqual(JSON.parse(row(ids()[0]).origin_metadata),{dateKey:'2026-12-01',minTurnId,maxTurnId});
});

await test('manual and system event writers index canonical content and carry distinct proofs',async () => {
  const {id,save,turn,fact} = scope();
  const event = memorySubject => save('旅行日程',{memoryOrigin:'system_event',memorySubject});
  assert.equal(event('user'),null);
  assert.equal(event('unknown'),null);
  const system = event(), shared = event('shared');
  assert.equal(row(system).memory_subject,'companion');
  const manual = save('旅行计划',{memoryOrigin:'manual',memorySubject:'user'});
  const edited = m.patchMemory(fact(turn('我喜欢旅行')).id,id,{content:'旅行清单',memory_subject:'shared'},{manual:true});
  assert.equal(edited.memory_origin,'manual');
  assert.equal(edited.memory_subject,'shared');
  assert.equal(edited.memory_evidence,null);
  for (const key of [manual,edited.id,system,shared]) {
    assert.ok(await indexMemory(key,id,id,{embed:async text=>({vector:[1,0],contentHash:hashMemoryContent(text),
      descriptor:{version:1,provider:'fixture',model:'fixture',dimension:2,endpointId:'a'.repeat(64)}})}));
    assert.ok(row(key).embedding_meta);
  }
  const memories = [manual,edited.id,system,shared].map(row);
  memories.push({...row(system),id:900000,memory_subject:'user'}, {...row(manual),id:900001,memory_type:'daily_summary'},
    {...row(manual),id:900002,memory_source:'synthetic'});
  const ranked = rankMemoryCandidates(memories,'旅行',{evidenceOnly:true});
  assert.equal(ranked.length,4);
  const { facts } = buildReplyContext({memories,companionId:id,userId:id});
  assert.deepEqual(facts.map(f=>f.evidenceStatus),['user_manual_entry','user_manual_entry','system_event_record','system_event_record']);
  assert.ok(facts.every(f=>!f.evidence.length));
});

await test('rebind merges clear counters and copies granular tombstones to the new owner', () => {
  const {id,turn,fact} = scope();
  const target = id+10000;
  db.prepare('INSERT INTO user_accounts(id,username,email,password_hash) VALUES(?,?,?,?)')
    .run(id,'fixture','fixture@example.invalid','fixture');
  db.prepare('INSERT INTO users(id,wechat_user_id) VALUES(?,?),(?,?)').run(id,'previous',target,'next');
  const cleared = turn('旧已清空对话');
  m.clearMemories(id,id);
  const old = turn('我喜欢果汁');
  m.deleteMemory(fact(old).id,id);
  const last = turn('我喜欢绿茶');
  db.prepare(`INSERT INTO memory_recall_barriers(companion_id,user_id,revision,revoked_at,turn_id_cutoff,clear_revision,clear_turn_id_cutoff)
    VALUES(?,?,6,CURRENT_TIMESTAMP,0,3,0)`).run(id,String(target));
  m.rebindWechatAccount({accountId:id,wechatUserId:'next',botId:'bot'+id,botToken:'fixture'});
  const barrier = m.getMemoryRecallBarrier(id,target);
  assert.equal(barrier.revision,7);
  assert.equal(barrier.summary_revision,7);
  assert.equal(barrier.clear_revision,3);
  assert.equal(barrier.turn_id_cutoff,cleared.id);
  assert.equal(barrier.clear_turn_id_cutoff,cleared.id);
  assert.equal(db.prepare('SELECT turn_id FROM memory_revoked_turns WHERE companion_id=? AND user_id=?').pluck().get(id,String(target)),old.id);
  assert.deepEqual(m.getConversationTurnsBetween(id,'2000-01-01','2100-01-01').map(row => row.id),[last.id]);
});

await test('reflection prompts exclude summaries and displayed facts do not become dependencies',async () => {
  const {runReflectionForCompanion} = await offline('reflection','\nexport { runReflectionForCompanion };');
  const {id,save,turn,ids} = scope();
  const unrelated = save('展示的事实');
  save('不展示的摘要',{memoryType:'weekly_summary',sourceMemoryIds:[unrelated]});
  turn('你好');
  turn('今天怎么样','assistant');
  const t = turn('我喜欢看书');
  fixture.output = {new_memories:[{memory_layer:'user_fact',content:t.content,subject:'user',confidence:0.95,
    memory_weight:0,evidence:[{turn_id:t.id,quote:t.content}]}]};
  await runReflectionForCompanion(id,id,{startSql:'2000-01-01',endSql:'2100-01-01'},'daily');
  assert.ok(fixture.input.includes('展示的事实') && !fixture.input.includes('不展示的摘要'));
  const result = ids().map(row).find(r=>r.content===t.content);
  assert.equal(result.source_memory_ids,null);
  m.softDeleteMemory(unrelated,id);
  assert.ok(ids().includes(result.id));
});

await test('only adjacent cues authorize an affirmative correction of a grounded shared claim',() => {
  const {id,turn,fact} = scope();
  const pair = [turn('我们住在杭州'),turn('我们住在杭州','assistant')];
  const original = m.saveGroundedMemory({companionId:id,userId:id,memoryType:'fact',subject:'shared',
    content:pair[0].content,allowedTurnIds:pair.map(t=>t.id),expectedRecallRevision:0,
    evidence:pair.map(t=>({turn_id:t.id,quote:t.content}))}).memory;
  const quote = '我住在杭州西湖区';
  const replace = text => fact(turn(text),quote,{replacesMemoryIds:[original.id]});
  assert.equal(replace('更正，天气很好，'+quote),null);
  assert.ok(replace('更正，'+quote));
  assert.equal(row(original.id).memory_status,'contradicted');
});

await test('legacy fact cutoff survives database restart',async () => {
  const {id,turn,save,ids} = scope();
  const t = turn('我喜欢露营');
  const daily = save('日记',{memoryType:'daily_summary',sourceMemoryIds:[],
    originMetadata:{minTurnId:t.id,maxTurnId:t.id}});
  const weekly = save('周记',{memoryType:'weekly_summary',sourceMemoryIds:[daily]});
  const monthly = save('月记',{memoryType:'monthly_summary',sourceMemoryIds:[weekly]});
  assert.deepEqual(ids().sort(),[daily,weekly,monthly].sort());
  m.deleteMemory(save('无证据'),id);
  assert.deepEqual(ids(),[]);
  db.close();
  const reopened = await import('../src/db.mjs?legacyCutoff');
  try {
    assert.equal(reopened.getMemoryRecallBarrier(id,id).turn_id_cutoff,t.id);
    assert.deepEqual(reopened.getRecallableMemories(id,id),[]);
  } finally {
    reopened.getDb().close();
  }
});

await test('standalone manual changes preserve legacy summary chains across restart', async () => {
  m = await import('../src/db.mjs?manualFixture');
  db = m.getDb();
  db.pragma('foreign_keys=OFF');
  const { id, turn, save } = scope();
  const t = turn('我喜欢旅行');
  const fact = save('旧事实', { memoryOrigin: 'unknown' });
  const daily = save('日记', { memoryType: 'daily_summary', sourceMemoryIds: [] });
  const weekly = save('周记', { memoryType: 'weekly_summary', sourceMemoryIds: [daily] });
  const monthly = save('月记', { memoryType: 'monthly_summary', sourceMemoryIds: [weekly] });
  const older = save('旧日记', { memoryType: 'daily_summary' });
  assert.equal(row(daily).origin_metadata, null);
  assert.equal(row(daily).source_recall_revision, 0);
  assert.equal(row(older).source_memory_ids, null);
  const blocked = save('已封锁日记', { memoryType: 'daily_summary', sourceMemoryIds: [] });
  db.prepare('UPDATE companion_memories SET recall_blocked=1 WHERE id=?').run(blocked);
  const manual = save('手动笔记', { memoryOrigin: 'manual', memorySubject: 'user' });
  const derived = save('笔记周记', { memoryType: 'weekly_summary', sourceMemoryIds: [manual] });
  const kept = [daily, weekly, monthly, older];
  function check(api, revision) {
    const barrier = api.getMemoryRecallBarrier(id, id);
    assert.equal(barrier.revision, revision);
    assert.equal(barrier.summary_revision, 0);
    assert.equal(barrier.turn_id_cutoff, 0);
    for (const key of [...kept, blocked, derived]) {
      const memory = api.getDb().prepare('SELECT * FROM companion_memories WHERE id=?').get(key);
      assert.equal(memory.recall_blocked, Number(!kept.includes(key)), memory.content);
      assert.equal(api.getRecentSummaries(id, id, memory.memory_type).some(r => r.id === key),
        kept.includes(key), memory.content);
    }
  }
  m.patchMemory(manual, id, { content: '修改笔记' }, { manual: true });
  check(m, 1);
  const fresh = { memoryType: 'daily_summary', sourceMemoryIds: [] };
  assert.equal(save('过期日记', { ...fresh, expectedRecallRevision: 0 }), null);
  kept.push(save('新日记', { ...fresh, expectedRecallRevision: m.getMemoryRecallBarrier(id, id).revision }));
  check(m, 1);
  m.softDeleteMemory(manual, id);
  check(m, 2);
  m.deleteMemory(manual, id);
  check(m, 3);
  db.close();
  const reopened = await import('../src/db.mjs?manualRestart');
  try {
    check(reopened, 3);
    reopened.deleteMemory(fact, id);
    const barrier = reopened.getMemoryRecallBarrier(id, id);
    assert.equal(barrier.summary_revision, 1);
    assert.equal(barrier.turn_id_cutoff, t.id);
    assert.deepEqual(reopened.getRecallableMemories(id, id), []);
    for (const key of kept) assert.equal(reopened.getDb().prepare('SELECT recall_blocked FROM companion_memories WHERE id=?').pluck().get(key), 1);
  } finally {
    reopened.getDb().close();
  }
});
