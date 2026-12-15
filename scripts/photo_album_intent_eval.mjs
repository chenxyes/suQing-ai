/**
 * 可选实网评估，模型调用会产生费用。仅发送合成语料和临时相册，不执行模型返回的动作。
 * 配置 CHAT_PROVIDER 和相应密钥后运行 node scripts/photo_album_intent_eval.mjs --live
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const corpus = JSON.parse(readFileSync(new URL('./fixtures/photo_album_intent_corpus.json', import.meta.url)));
const samples = Object.entries(corpus).flatMap(([group, rows]) =>
  rows.map(row => ({ group, ...(typeof row === 'string' ? { text: row } : row) })));

if (!process.argv.includes('--live') || !process.env.CHAT_PROVIDER?.trim()) {
  console.log(`共 ${samples.length} 条语料。实网调用会产生费用，需配置 CHAT_PROVIDER、对应密钥并传 --live。未调用模型。`);
} else {
  const root = mkdtempSync(join(tmpdir(), 'album-eval-'));
  Object.assign(process.env, { DB_PATH: join(root, 'eval.db'), LOG_DIR: root, LOG_LEVEL: 'error' });
  const dao = await import('../src/db.mjs');
  const db = dao.getDb();
  try {
    const { chatComplete } = await import('../src/providers/chat.mjs');
    const { ALBUM_TOOL_DEFINITIONS, buildAlbumToolContext, classifyAlbumActionFallback, formatAlbumPromptBlock } =
      await import('../src/photo_album_tools.mjs');
    for (const entry of corpus.pose_mapping) {
      if (entry.poseLabel) dao.createCustomPose({ id: entry.poseId, label: entry.poseLabel, descZh: entry.desc });
      if (entry.expressionLabel) dao.createCustomExpression({ id: entry.expressionId, label: entry.expressionLabel });
    }
    db.exec("INSERT INTO users(id,wechat_user_id) VALUES (1,'test'); INSERT INTO companions(id,user_id,bot_id) VALUES (1,1,'bot')");
    function context(kind, active) {
      const scope = { companionId: 1, recipientId: kind + (active ? '-active' : '-ready'), botId: 'bot' };
      const photo = dao.createAlbumPhotoJob({ ...scope, kind, createdAt: Date.now() - 65_000 });
      if (!active) {
        dao.markAlbumPhotoReady(photo.id, { filePath: 'fixture.png' });
        const delivery = dao.createPhotoDelivery({ photoId: photo.id });
        dao.updatePhotoDeliveryStatus(delivery.id, { status: 'accepted' });
      }
      return buildAlbumToolContext({ companion: { id: 1 }, scope });
    }
    const ready = context('selfie', false);
    const active = context('selfie', true);
    const couple = context('date_photo', false);
    let fallbackCount = 0;
    async function predict({ text, group, poseId }) {
      const albumContext = ['photo_status', 'cancel_photo'].includes(group) ? active
        : poseId?.startsWith('couple_') ? couple : ready;
      const recentMessages = [{ role: 'assistant', content: albumContext.hasActiveGenerating ? '我去拍一下呀' : '刚才的照片发给你啦' }];
      try {
        const output = await chatComplete({
          system: formatAlbumPromptBlock(albumContext), temperature: 0, max_tokens: 250, tools: ALBUM_TOOL_DEFINITIONS,
          messages: [...recentMessages, { role: 'user', content: text }],
        });
        return { call: output.tool_calls?.[0], reply: output.text };
      } catch (error) {
        if (error.code !== 'tools_unsupported') throw error;
        fallbackCount++;
        return { call: await classifyAlbumActionFallback({ userText: text, recentMessages, albumContext }) };
      }
    }
    const percent = (n, total) => total ? (100 * n / total).toFixed(2) + '%' : '—';
    let correct = 0, falseRetakes = 0, nonRetakes = 0, elapsedMs = 0;
    const stats = Object.fromEntries(Object.keys(corpus).map(group => [group, { hits: 0, predicted: 0 }]));
    for (const sample of samples) {
      const start = performance.now();
      const { call, reply } = await predict(sample);
      elapsedMs += performance.now() - start;
      const args = call?.arguments || {};
      const retake = call?.name === 'retake_photo' && args.confidence === 'high';
      const clarify = (call?.name === 'retake_photo' && !retake) ||
        (!call && /重发|重發|再发|再發|再传|再傳|原图|原圖/.test(reply) && /重拍|再拍|重新拍/.test(reply));
      const predicted = clarify ? 'clarify_ambiguous' : call?.name || 'negative_none';
      const expected = sample.group;
      const hit = expected === 'pose_mapping'
        ? retake && (!sample.poseId || args.pose_id === sample.poseId) && (!sample.expressionId || args.expression_id === sample.expressionId)
        : predicted === expected && (expected !== 'take_new_photo' || ['medium', 'high'].includes(args.confidence));
      if (!['retake_photo', 'pose_mapping'].includes(expected)) {
        nonRetakes++;
        if (retake) falseRetakes++;
      }
      if (expected !== 'pose_mapping' && Object.hasOwn(stats, predicted)) stats[predicted].predicted++;
      if (hit) { stats[expected].hits++; correct++; }
      else console.log(`未命中 ${expected} → ${predicted}  ${sample.text}`);
    }
    console.table(Object.entries(stats).map(([group, { hits, predicted }]) => ({
      group, count: corpus[group].length, recall: percent(hits, corpus[group].length),
      precision: group === 'pose_mapping' ? '—' : percent(hits, predicted),
    })));
    console.log({
      samples: samples.length, fallbackCount, accuracy: percent(correct, samples.length),
      highConfidenceFalseRetake: percent(falseRetakes, nonRetakes),
      clarificationRate: percent(stats.clarify_ambiguous.hits, corpus.clarify_ambiguous.length),
      averageMs: Math.round(elapsedMs / samples.length),
    });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}
