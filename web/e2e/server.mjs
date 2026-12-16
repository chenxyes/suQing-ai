import { mkdtempSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
process.chdir(fileURLToPath(new URL('../../', import.meta.url)))
const tmp = mkdtempSync(path.join(tmpdir(), 'sq-test-'))
Object.assign(process.env, {
  API_PORT: '15387',
  AUTH_MODE: 'local',
  AUTH_SECRET: 'test-secret-'.repeat(5),
  SINGLE_USER: 'false',
  HOSTED_MODE: 'false',
  DB_PATH: path.join(tmp, 'test.sqlite'),
  XIYU_DATA_DIR: tmp,
  PHOTO_VISUAL_IDENTITY_DIR: path.join(tmp, 'visuals'),
  LOG_DIR: tmp,
})
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }))
process.on('SIGTERM', () => process.exit())
writeFileSync(path.join(tmp, '.admin-credentials'), 'admin:fixture-password', { mode: 0o600 })
const { startApiServer } = await import('../../src/api.mjs')
startApiServer({ host: '127.0.0.1' })
const { getDb } = await import('../../src/db.mjs')
const db = getDb()
const r = await fetch('http://127.0.0.1:15387/api/setup/local-account', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'consoletest', password: 'fixture-password' }),
})
if (!r.ok) throw Error(await r.text())
const uid = db.prepare('SELECT id FROM user_accounts WHERE username=?').get('consoletest').id
db.prepare('INSERT OR IGNORE INTO users(id,wechat_user_id) VALUES (?,?)').run(uid, 'fixture-wechat')
db.prepare("INSERT INTO companions(user_id,bot_id,name) VALUES (?,'fixture-bot','测试角色')").run(uid)

const { wardrobeDirFor } = await import('../../src/wardrobe.mjs')
const image = path.join(wardrobeDirFor(1), 'look.webp')
copyFileSync('public/default-avatar.webp', image)
db.prepare(
  "INSERT INTO companion_wardrobe(companion_id,slot,category,name,visual_prompt,status) VALUES (1,'top','top','外套','coat','wearing')",
).run()
db.prepare(
  "INSERT INTO companion_photo_album(id,companion_id,recipient_id,bot_id,source_channel,request_id,auto_send,generation_status,kind,combo_key,item_ids_json,file_path,created_at,ready_at,updated_at) VALUES ('a',1,'','','web','test',0,'ready','today_ootd','1','[1]',?,?,?,?)",
).run(image, Date.now(), Date.now(), Date.now())
