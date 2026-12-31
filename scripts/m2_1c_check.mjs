import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

const dir = mkdtempSync(join(tmpdir(), 'm2-1c-'));
process.env.LOG_DIR = dir;
process.env.DB_PATH = join(dir, 'legacy.db');
let m, db;
async function reopen(label) {
  db?.close();
  m = await import('../src/db.mjs?' + label);
  db = m.getDb();
}
function account(id) {
  db.prepare('INSERT INTO user_accounts(id,username,email,password_hash) VALUES(?,?,?,?)')
    .run(id, 'user' + id, id + '@example.invalid', 'fixture');
}
function visible(id, bot, wx) {
  for (const rows of [m.getProactiveCompanions(bot), m.getAllActiveCompanions()]) {
    const row = rows.find(c => c.id === id);
    assert.equal(row?.wechat_user_id, wx);
    assert.equal(row.bot_id, bot);
  }
}
function qr(accountId, wechatUserId, botId) {
  return { sessionId: m.createPendingBindSession({ accountId }).id, accountId, wechatUserId, botId, botToken: 'test' };
}
function snapshot() {
  return ['companions', 'users', 'user_accounts', 'wechat_accounts'].map(table =>
    db.prepare('SELECT * FROM ' + table + ' ORDER BY id').all());
}

try {
  await reopen('seed');
  for (const id of [10, 11, 12, 13, 14, 15]) account(id);
  db.exec(`
    DROP INDEX idx_companions_owner_account;
    ALTER TABLE companions DROP COLUMN owner_account_id;
    ALTER TABLE companions DROP COLUMN ownership_status;
    ALTER TABLE user_accounts DROP COLUMN plan;
    ALTER TABLE user_accounts DROP COLUMN plan_expires_at;
    INSERT INTO users(id,wechat_user_id,plan) VALUES
      (10,'web_account_10','pro'),(11,'web_account_11','free'),(12,'wx_alice','pro'),
      (20,'wx_real','free'),(21,'wx_unclaimed','free'),(22,'wx_old','free'),
      (23,'web_account_15','free'),(24,'wx_busy','free');
    INSERT INTO companions(id,user_id,bot_id) VALUES
      (1,10,'web_10'),(2,11,'web_11'),(3,12,'alice'),(4,21,'solo'),(5,22,'old'),
      (6,23,'web_15'),(7,24,'busy');
    INSERT INTO wechat_accounts(account_id,user_id,wechat_user_id,bot_id,bot_token,is_active) VALUES
      (11,11,'wx_real','real','test',1),(14,14,'wx_old','old','test',0),(15,15,'wx_busy','busy','test',1);
  `);
  await reopen('migration');
  const migrated = snapshot();
  await reopen('repeat');
  assert.deepEqual(snapshot(), migrated);
  const byId = m.getCompanionById;
  assert.equal(byId(1).owner_account_id, 10);
  assert.equal(byId(1).ownership_status, 'verified');
  assert.equal(byId(2).user_id, 20);
  assert.equal(m.getWechatAccountByAccountId(11).companion_id, 2);
  visible(2, 'real', 'wx_real');
  assert.equal(byId(5).owner_account_id, 14);
  assert.equal(byId(6).ownership_status, 'ambiguous');
  assert.equal(byId(6).user_id, 23);
  assert.equal(byId(4).ownership_status, 'unclaimed');
  account(21);
  assert.equal(m.getCompanionByAccountId(21), null);

  const plan = id => m.getAccountPlan(id, { ignoreBeta: true });
  assert.equal(plan(10).isPro, true);
  assert.equal(plan(10).plan_expires_at, null);
  assert.equal(plan(12).isPro, false);
  assert.equal(byId(3).owner_account_id, null);
  assert.equal(byId(3).ownership_status, 'ambiguous');
  assert.equal(m.getCompanionByAccountId(12), null);
  assert.equal(m.isCompanionOwnedByAccount(3, 12), false);
  assert.throws(() => m.deleteCompanionForAccount(12, 3), { code: 'FORBIDDEN' });
  assert.ok(m.listAmbiguousCompanions().some(c => c.id === 3 && c.wechat_user_id === 'wx_alice'));
  assert.throws(() => m.claimAmbiguousCompanion(3, 999));
  const alice = () => db.prepare('SELECT * FROM users WHERE id = 12').get();
  const original = alice();
  const bob = m.createCompanionForAccount(12);
  assert.notEqual(bob.user_id, 12);
  assert.equal(m.grantProToAccount(12, 2).userId, bob.user_id);
  assert.equal(db.prepare('SELECT plan FROM users WHERE id = ?').get(bob.user_id).plan, 'pro');
  assert.deepEqual(alice(), original);
  assert.equal(m.claimAmbiguousCompanion(3, 13).owner_account_id, 13);
  assert.throws(() => m.claimAmbiguousCompanion(3, 12));

  account(100);
  assert.throws(() => m.grantProToAccount(999, 1), { code: 'NOT_FOUND' });
  const first = m.grantProToAccount(100, 1);
  assert.equal(first.userId, null);
  assert.equal(plan(100).isPro, true);
  assert.equal(db.prepare('SELECT id FROM users WHERE id = 100').get(), undefined);
  assert.ok(m.grantProToAccount(100, 1).plan_expires_at > first.plan_expires_at);

  const bind = m.consumeQrcodeBindSession;
  const request = qr(12, 'wx_bob', 'one');
  const result = bind(request);
  assert.equal(result.binding.user_id, 12);
  assert.equal(result.companionId, bob.id);
  assert.throws(() => bind(request));
  visible(bob.id, 'one', 'wx_bob');
  assert.deepEqual(bind(qr(12, 'wx_bob', 'shared')).staleBotIds, ['one']);
  bind(qr(100, 'wx_other', 'shared'));
  const other = m.createCompanionForAccount(100);
  assert.equal(m.getWechatAccountByAccountId(100).companion_id, other.id);
  visible(other.id, 'shared', 'wx_other');
  assert.deepEqual(bind(qr(12, 'wx_bob', 'two')).staleBotIds, []);
  const conflict = qr(100, 'wx_bob', 'two');
  assert.throws(() => bind(conflict), { code: 'WECHAT_BOUND' });
  assert.equal(m.getPendingBindSession(conflict.sessionId).status, 'failed');
  assert.equal(m.getWechatAccountByAccountId(100).bot_id, 'shared');

  const api = readFileSync(new URL('../src/api.mjs', import.meta.url), 'utf8');
  const source = api.match(/async function finalizeBindSession\(sessionId\) \{[\s\S]*?\n\}/)[0];
  const calls = [];
  const { sessionId } = qr(12, 'wx_bob', 'three');
  const finalize = runInNewContext('(' + source + ')', {
    ilinkQrSessions: new Map([[sessionId, { accountId: 12, userId: 'wx_bob', botId: 'three', botToken: 'test' }]]),
    consumeQrcodeBindSession: bind,
    log() {},
    botPoolHandle: {
      unregisterBotAccount(id) { calls.push(['remove', id]); },
      registerBotAccount(row) { calls.push(['add', row.botId, row.accountId, row.userId]); },
    },
  });
  await finalize(sessionId);
  assert.deepEqual(calls, [['remove', 'two'], ['add', 'three', 12, 'wx_bob']]);
  const active = () => m.getAllActiveCompanions().find(c => c.id === bob.id);
  const pro = () => m.getProCompanions().some(c => c.id === bob.id);
  db.exec("UPDATE user_accounts SET plan_expires_at = '2001-01-01' WHERE id = 12");
  assert.equal(plan(12).isPro, false);
  assert.equal(pro(), false);
  assert.equal(active().plan_expires_at, '2001-01-01');
  db.exec("UPDATE user_accounts SET plan_expires_at = NULL WHERE id = 12");
  db.prepare("UPDATE users SET plan = 'free' WHERE id = ?").run(bob.user_id);
  assert.equal(pro(), true);
  assert.equal(active().user_plan, 'pro');
  assert.equal(active().plan_expires_at, null);
  const code = m.createPendingBindSession({ accountId: 12 });
  const viaCode = m.consumePendingBindSessionForWechat({
    bindCode: code.bind_code, wechatUserId: 'wx_bob', botId: 'four', botToken: 'test',
  });
  assert.equal(viaCode.session.status, 'success');
  assert.equal(viaCode.wasRebind, true);
  assert.equal(viaCode.previousBotId, 'three');
  assert.equal(viaCode.companionId, bob.id);
  visible(bob.id, 'four', 'wx_bob');
  db.exec(`
    UPDATE user_accounts SET plan_expires_at = '2032-01-01' WHERE id = 12;
    UPDATE users SET plan = 'pro', plan_expires_at = '2033-01-01' WHERE wechat_user_id = 'wx_bob';
    UPDATE users SET plan_expires_at = '2033-01-01' WHERE id = 10;
  `);
  await reopen('expiry');
  assert.equal(plan(12).plan_expires_at, '2033-01-01');
  assert.equal(plan(10).plan_expires_at, null);

  // Single-user legacy split-bind auto-migration & explicit rebind with prior revocation:
  // must preserve active manual profile, un-cleared new turns and keep revoked facts hidden.
  process.env.DB_PATH = join(dir, 'single_user_transfer.db');
  await reopen('transfer_seed');
  account(200);
  db.exec(`
    DROP INDEX idx_companions_owner_account;
    ALTER TABLE companions DROP COLUMN owner_account_id;
    ALTER TABLE companions DROP COLUMN ownership_status;
    ALTER TABLE user_accounts DROP COLUMN plan;
    ALTER TABLE user_accounts DROP COLUMN plan_expires_at;
    INSERT INTO users(id,wechat_user_id,plan) VALUES
      (200,'web_account_200','free'),
      (201,'wx_single_200','free'),
      (202,'wx_single_200_v2','free');
    INSERT INTO companions(id,user_id,bot_id) VALUES (1,200,'web_200');
    INSERT INTO wechat_accounts(account_id,user_id,wechat_user_id,bot_id,bot_token,is_active) VALUES
      (200,200,'wx_single_200','bot_200','tok',1);
    INSERT INTO companion_memories(id,companion_id,user_id,memory_type,memory_layer,memory_subject,content,memory_status)
      VALUES (1,1,200,'fact','user_fact','user','已删旧事','deleted');
    INSERT INTO companion_memories(id,companion_id,user_id,memory_type,memory_layer,memory_subject,content,memory_status,memory_evidence)
      VALUES (2,1,200,'fact','user_fact','user','我喜欢晴天','active','[{"turn_id":1,"role":"user","quote":"我喜欢晴天"}]');
    INSERT INTO companion_memories(id,companion_id,user_id,memory_type,memory_layer,memory_subject,content,memory_status,source_memory_ids,source_recall_revision) VALUES
      (3,1,200,'daily_summary','summary','shared','有效日摘要','active','[]',1),
      (4,1,200,'weekly_summary','summary','shared','有效周摘要','active','[3]',1),
      (5,1,200,'monthly_summary','summary','shared','有效月摘要','active','[4]',1),
      (6,1,200,'daily_summary','summary','shared','失效旧日摘要','active','[]',0),
      (7,1,200,'weekly_summary','summary','shared','失效旧周摘要','active','[6]',0),
      (8,1,200,'weekly_summary','summary','shared','无来源旧周摘要','active',NULL,1);
    INSERT INTO companion_conversation_turns(id,companion_id,role,content) VALUES (1,1,'user','新对话保留测试');
    INSERT INTO user_profiles(user_id,companion_id,user_name,notes) VALUES (200,1,'已清空旧名','只吃微辣不要香菜');
    INSERT INTO memory_recall_barriers(companion_id,user_id,revision,summary_revision,clear_revision,revoked_at,turn_id_cutoff,clear_turn_id_cutoff)
      VALUES (1,'200',1,1,1,CURRENT_TIMESTAMP,0,0);
    INSERT INTO user_profile_evidence(companion_id,user_id,field,source_memory_ids,manual_revision) VALUES
      (1,'200','user_name',NULL,0),
      (1,'200','notes',NULL,1);
  `);
  await reopen('transfer_migrate');
  const migratedTransferSnap = snapshot();
  await reopen('transfer_repeat');
  assert.deepEqual(snapshot(), migratedTransferSnap, 'repeated restart stays idempotent');
  assert.equal(m.getAllActiveCompanions().length, 1);
  assert.equal(m.getCompanionById(1).user_id, 201);
  assert.equal(m.getMemoryRecallBarrier(1, 201).turn_id_cutoff, 0);
  assert.equal(m.getMemoryRecallBarrier(1, 201).summary_revision, 1);
  assert.deepEqual(m.getUserProfileForRecall(201, 1), { notes: '只吃微辣不要香菜' });
  assert.equal(m.getConversationTurnsBetween(1, '2000-01-01', '2100-01-01').length, 1);
  assert.deepEqual(
    m.getRecallableMemories(1, 201).map(r => r.content).sort(),
    ['我喜欢晴天', '有效日摘要', '有效月摘要', '有效周摘要'].sort(),
  );
  for (const id of [3, 4, 5]) assert.equal(db.prepare('SELECT recall_blocked FROM companion_memories WHERE id=?').pluck().get(id), 0);
  for (const id of [6, 7, 8]) assert.equal(db.prepare('SELECT recall_blocked FROM companion_memories WHERE id=?').pluck().get(id), 1);

  // Explicit rebind to another wechat user also preserves manual notes, valid summaries & turns without resurrecting revoked data.
  m.rebindWechatAccount({ accountId: 200, wechatUserId: 'wx_single_200_v2', botId: 'bot_200_v2', botToken: 'tok2' });
  assert.equal(m.getCompanionById(1).user_id, 202);
  assert.equal(m.getMemoryRecallBarrier(1, 202).turn_id_cutoff, 0);
  assert.equal(m.getMemoryRecallBarrier(1, 202).summary_revision, 1);
  assert.deepEqual(m.getUserProfileForRecall(202, 1), { notes: '只吃微辣不要香菜' });
  assert.equal(m.getConversationTurnsBetween(1, '2000-01-01', '2100-01-01').length, 1);
  assert.deepEqual(
    m.getRecallableMemories(1, 202).map(r => r.content).sort(),
    ['我喜欢晴天', '有效日摘要', '有效月摘要', '有效周摘要'].sort(),
  );
  for (const id of [3, 4, 5]) assert.equal(db.prepare('SELECT recall_blocked FROM companion_memories WHERE id=?').pluck().get(id), 0);
  for (const id of [6, 7, 8]) assert.equal(db.prepare('SELECT recall_blocked FROM companion_memories WHERE id=?').pluck().get(id), 1);
  console.log('M2-1C passed');
} finally {
  if (db?.open) db.close();
  rmSync(dir, { recursive: true, force: true });
}
