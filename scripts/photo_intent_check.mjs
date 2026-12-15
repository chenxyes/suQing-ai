import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

process.env.DB_PATH = ':memory:';
const { detectPhotoIntent, detectPhotoAlbumActionSmart: action, matchesAlbumPose } = await import('../src/photo_intent.mjs');
const { upsertCustomExpression } = await import('../src/db.mjs');

assert.equal(detectPhotoIntent('发个自拍看看').type, 'strong_photo_request');
assert.equal(detectPhotoIntent('让我看看你在干嘛').type, 'strong_photo_request');
assert.equal(detectPhotoIntent('你在干嘛').type, 'weak_photo_context');
assert.notEqual(detectPhotoIntent('今天吃什么比较好').type, 'strong_photo_request');

const recent = [{ direction: 'out', content: '我去拍张照片给你' }];
for (const [type, examples] of Object.entries({
  photo_status_query: ['照片呢？', '還沒好嗎', '拍完沒', '拍好了吗'],
  photo_resend: ['剛才沒收到，重新發一下', '再發一次剛才那張', '剛才站著那張再發我', '刚才那张再给我发一次'],
  photo_retake: ['換個姿勢看看', '坐著拍一張', '換個表情重拍', '换个角度再拍一张'],
  photo_cancel: ['算了不用發了', '先別拍了', '先别发照片了', '不用重拍了'],
})) {
  for (const text of examples) assert.equal(action(text, recent)?.type, type, text);
}
for (const text of ['还没好吗', '不用发了', '再发一次', '再给我发一下']) assert.equal(action(text), null, text);
for (const text of ['快递还没好吗', '重新发一下文件', '换个表情包看看', '坐着看电视', '想看你的自拍', '视频拍完没', '再发一张自拍', '我没收到红包', '重拍电影']) {
  assert.equal(action(text, recent), null, text);
}
assert.equal(action('還沒好嗎', [], { hasPhotoContext: true }).type, 'photo_status_query');
assert.equal(action('重發照片 ID: P-42').photoId, 'P-42');
assert.equal(action('重发请求 #WX_012').requestId, 'WX_012');
const standing = action('剛才站著那張再發我');
assert.ok(matchesAlbumPose({ pose_id: 'pocket_cool' }, standing));
assert.ok(matchesAlbumPose({ pose_id: 'lean_wall' }, standing));
assert.ok(!matchesAlbumPose({ pose_id: 'sitting_cafe' }, standing));
assert.ok(matchesAlbumPose({ pose_id: 'window_chin' }, action('再发坐着那张')));
assert.ok(!matchesAlbumPose({ pose_id: 'window_chin' }, action('再发靠墙那张')));
for (const text of ['靠墙拍一张', '穿这个坐着拍一张', '微笑拍照', '别拍马屁了', '不要拍桌子', '先别拍了']) {
  assert.equal(action(text), null, text);
}
for (const text of ['别拍马屁了', '不要拍桌子', '别发脾气']) assert.equal(action(text, recent), null, text);
const seated = action('坐著微笑拍一張', recent);
assert.equal(seated.poseId, 'sitting_cafe');
assert.match(seated.expressionHint, /smile/);
assert.equal(seated.expressionId, null);
upsertCustomExpression({ id: 'test-wink', label: '俏皮眨眼' });
assert.equal(action('眨眼重拍', recent).expressionId, 'test-wink');

const promptSource = await readFile(new URL('../src/companion.mjs', import.meta.url), 'utf8');
assert.equal(promptSource.includes('用户主动要照片/自拍——婉拒'), false);
assert.equal(promptSource.includes('婉拒（这是底线规则）'), false);

process.env.PHOTO_SEND_ENABLED = 'false';
const { sendCompanionPhoto } = await import('../src/photo_sender.mjs');
const result = await sendCompanionPhoto({
  companion: { id: 1, wechat_user_id: 'test-user' },
  context: { token: 'test-token', botId: 'test-bot' },
  source: 'request',
});
assert.equal(result.ok, false);
assert.equal(result.code, 'disabled');

process.env.PHOTO_SEND_ENABLED = 'true';
process.env.PHOTO_REQUEST_COOLDOWN_MINUTES = '10';
const cooldownResult = await sendCompanionPhoto({
  companion: { id: 1, wechat_user_id: 'test-user', last_photo_at: new Date().toISOString() },
  context: { token: 'test-token', botId: 'test-bot' },
  source: 'request',
});
assert.equal(cooldownResult.ok, false);
assert.equal(cooldownResult.code, 'cooldown');

console.log('[photo_intent_check] ok');
