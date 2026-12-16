import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { todayPhoto } from '../src/today_photo.mjs';

const db = new Database(':memory:');
db.exec(`CREATE TABLE companion_photo_album(id,companion_id,combo_key,source_channel,
recipient_id,bot_id,kind,created_at,generation_status,is_superseded,file_path,public_url)`);
const now = Date.parse('2026-10-01T16:00:05Z');
const binding = { wechat_user_id: 'owner', bot_id: 'bot', is_active: 1 };
function add(id, overrides = {}) {
  const row = { id, companion: 1, combo: '3,9', via: 'wechat', user: 'owner', bot: 'bot',
    kind: 'today_ootd', at: now, status: 'ready', replaced: 0, path: 'ok', url: null, ...overrides };
  db.prepare('INSERT INTO companion_photo_album VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values(row));
}
const read = (b = binding, at = now) => todayPhoto(db, 1, '3,9', b, p => p === 'ok' && '/api/photo', at);
for (const [i, patch] of [{ companion: 2 },{ combo: '9' },{user:'old'},{bot:'other'},
  {at:now-5001},{at:now+100000000},{kind:'selfie'},{path:'gone'},{status:'generating'},{replaced:1}].entries()) add(i,patch);
assert.equal(read(),null);
add('trial',{via:'web',user:'',bot:'',kind:'wardrobe_tryon'});
assert.equal(read().id,'trial');
add('daily',{at:now-5000});
assert.equal(read().id,'daily');
add('latest',{at:now-1,status:'degraded_ready',path:null,url:'https://cdn.example/photo'});
assert.equal(read().id,'latest');
assert.equal(read(null).id,'trial');
assert.equal(read({...binding,is_active:0}).id,'trial');
assert.equal(read(binding,now+86400000),null);
assert.ok(!('file_path' in read()));
db.close();
console.log('Today photo checks passed');
