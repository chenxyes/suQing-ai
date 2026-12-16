// Album timestamps are epoch milliseconds. Shanghai is UTC+8 year round.
export function todayPhoto(db, id, combo, binding, localUrl, now = Date.now()) {
  if (!combo) return null;
  const day = 86400000;
  const start = Math.floor((now + 28800000) / day) * day - 28800000;
  const active = binding?.is_active !== 0 && binding?.wechat_user_id && binding?.bot_id;
  const rows = db.prepare(`SELECT id, file_path, public_url, created_at, combo_key, kind
    FROM companion_photo_album WHERE companion_id=? AND combo_key=?
    AND created_at>=? AND created_at<=? AND is_superseded=0
    AND generation_status IN ('ready','degraded_ready')
    AND kind IN ('today_ootd','wardrobe_tryon')
    AND ((source_channel='web' AND recipient_id='' AND bot_id='')
      OR (recipient_id=? AND bot_id=?))
    ORDER BY kind='today_ootd' DESC, created_at DESC, rowid DESC`)
    .iterate(id, combo, start, now, active ? binding.wechat_user_id : null, active ? binding.bot_id : null);
  for (const {file_path,public_url,...photo} of rows) {
    const url = (file_path && localUrl(file_path)) || (/^https:\/\//i.test(public_url) && public_url);
    if (url) return { ...photo, url };
  }
  return null;
}
