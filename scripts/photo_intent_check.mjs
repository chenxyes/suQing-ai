import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

process.env.DB_PATH = ':memory:';
const { detectPhotoIntent, detectPhotoAlbumActionSmart: action, matchesAlbumPose } = await import('../src/photo_intent.mjs');
const { upsertCustomExpression } = await import('../src/db.mjs');

assert.equal(detectPhotoIntent('发个自拍看看').type, 'strong_photo_request');
assert.equal(detectPhotoIntent('让我看看你在干嘛').type, 'strong_photo_request');
assert.equal(detectPhotoIntent('你在干嘛').type, 'weak_photo_context');
assert.notEqual(detectPhotoIntent('今天吃什么比较好').type, 'strong_photo_request');

const { buildAlbumToolContext, detectAlbumExplicitFastPath, classifyAlbumActionFallback } = await import('../src/photo_album_tools.mjs');
const { createCustomPose } = await import('../src/db.mjs');
const { listPoses } = await import('../src/pose_outfit_library.mjs');
const recent = [{ direction: 'out', content: '我去拍张照片给你' }];
const scope = { companionId: 1, recipientId: 'wx', botId: 'bot' };
const context = () => buildAlbumToolContext({ companion: { id: 1 }, scope });
assert.equal(context().hasAnyAlbumPhoto, false);
assert.equal(context().availablePoses.length, listPoses().length);
assert.ok(buildAlbumToolContext({ companion: { id: 1 }, scope, activeDateSession: {} }).availablePoses.every(p => p.kind === 'couple'));

// 只允许明确的编号命令短路。普通口语、干扰项和否定句都必须交给模型。
assert.equal((await action('重發照片 ID: P-42', [], { allowLlm: false })).photoId, 'P-42');
assert.equal((await action('重发请求 #WX_012', [], { allowLlm: false })).requestId, 'WX_012');
assert.deepEqual(detectAlbumExplicitFastPath('取消 photo_id: P-42'), { name: 'cancel_photo', arguments: { photo_id: 'P-42' } });
assert.deepEqual(detectAlbumExplicitFastPath('检查 request_id=12'), null);
for (const text of ['照片呢？', '還沒好嗎', '拍完沒', '剛才沒收到，重新發一下', '再發一次剛才那張',
  '換個姿勢看看', '坐著拍一張', '換個表情重拍', '算了不用發了', '先別拍了', '不用重拍了',
  '快递还没好吗', '重新发一下文件', '换个表情包看看', '坐着看电视', '想看你的自拍', '视频拍完没',
  '再发一张自拍', '我没收到红包', '重拍电影', '别拍马屁了', '不要拍桌子', '别发脾气', '不要重发照片 ID: P-42']) {
  assert.equal(await action(text, recent, { allowLlm: false }), null, text);
}

upsertCustomExpression({ id: 'test-wink', label: '俏皮眨眼' });
createCustomPose({ id: 'reading', label: '手捧书本', descZh: '翻阅一本绘本' });
const albumContext = context();
assert.ok(albumContext.availableExpressions.some(expression => expression.id === 'test-wink'));
for (const pose of listPoses()) {
  assert.ok(matchesAlbumPose({ pose_id: pose.id }, { poseHint: pose.label }), pose.label);
  assert.ok(matchesAlbumPose({ pose_id: pose.id }, { poseHint: pose.id }), pose.id);
}
for (const pose_id of ['pocket_cool', 'lean_wall']) assert.ok(matchesAlbumPose({ pose_id }, { poseHint: 'standing' }));
assert.ok(!matchesAlbumPose({ pose_id: 'sitting_cafe' }, { poseHint: 'standing' }));
assert.ok(matchesAlbumPose({ pose_id: 'window_chin' }, { poseHint: 'seated' }));
assert.ok(!matchesAlbumPose({ pose_id: 'window_chin' }, { poseHint: '靠墙' }));
assert.ok(matchesAlbumPose({ pose_id: 'reading' }, { poseHint: '绘本' }));

// 模拟辅助模型，验证供给它的状态、目录、上下文预算和兼容动作字段。
const history = [{ content: 'oldest' }, ...Array(6).fill(recent[0])];
let captured;
const deps = {
  log() {},
  async extractStructuredInfo(system, prompt, options) {
    captured = { system, prompt: JSON.parse(prompt), options };
    return JSON.stringify({ action: 'retake_photo', confidence: 'high', pose_id: 'reading', expression_id: 'test-wink' });
  },
};
const mapped = await action('捧书眨眼再来一张', history, { albumContext, deps });
assert.equal(mapped.type, 'photo_retake');
assert.equal(mapped.poseId, 'reading');
assert.equal(mapped.expressionId, 'test-wink');
assert.equal(captured.prompt.userText, '捧书眨眼再来一张');
assert.equal(captured.prompt.history.length, 6);
assert.ok(!JSON.stringify(captured.prompt).includes('oldest'));
assert.ok(captured.system.includes('翻阅一本绘本') && captured.system.includes('俏皮眨眼'));
assert.deepEqual(captured.options, { role: 'aux', temperature: 0, maxTokens: 180, timeout_ms: 5000 });
for (const response of ['bad json', '{"action":"none"}', '{"action":"made_up"}', null]) {
  assert.equal(await classifyAlbumActionFallback({ userText: '普通聊天', albumContext,
    deps: { log() {}, extractStructuredInfo: async () => response } }), null);
}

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
