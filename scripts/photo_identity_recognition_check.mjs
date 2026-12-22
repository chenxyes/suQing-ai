/**
 * 伴侣照片自识（双层识别 + 下游防劫持/防误收）离线验收测试：
 *   1. Layer 1：确定性感知指纹（微信压缩/缩放/北裁切回传、懒回填历史库与目录、排除用户上传图、低熵抗碰撞、重置清理）
 *   2. Layer 2：多图视觉核验（裁剪兜底、单图模型左右拼接降级、非人像跳过、电商模特/低置信拒识）
 *   3. 下游护栏：stripInboundImageTags 防强索图劫持、衣橱防误收、约会防误覆写、Grounded Prompt & Review 放行
 *   4. 真实 HTTP 协议层校验：visionRecognize / customVision 多图载荷与单图向后兼容
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const root = mkdtempSync(joinPath(tmpdir(), 'suqing-photo-id-'));
function joinPath(...parts) { return path.join(...parts); }

Object.assign(process.env, {
  DB_PATH: path.join(root, 'test.db'),
  LOG_DIR: path.join(root, 'logs'),
  LOG_LEVEL: 'error',
  PHOTO_VISUAL_IDENTITY_DIR: path.join(root, 'visuals'),
  XIYU_DATA_DIR: path.join(root, 'data'),
  PHOTO_SEND_ENABLED: '1',
  PHOTO_IDENTITY_RECOGNITION_ENABLED: 'true',
  PHOTO_AUTO_SEND_WINDOW_MS: '600000',
  WEATHER_LIVE_ENABLED: '0',
  BEHAVIOR_ENABLED: 'true',
  COALESCE_ENABLED: 'true',
  COALESCE_WINDOW_MS: '40',
  COALESCE_MAX_WAIT_MS: '200',
  R2_ENDPOINT: '',
});

async function makeTexturedImage(width, height, variant = 1, format = 'png', quality = 90) {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const nx = x / width;
      const ny = y / height;
      if (variant === 1) {
        // 模拟人物自拍：顶部偏暗头发区 + 中上部暖肤色椭圆 + 下半身浅米色上衣 + 左亮右暗窗光
        const dx = (nx - 0.5) * 2.2;
        const dy = (ny - 0.32) * 3.2;
        const inFace = (dx * dx + dy * dy) < 0.35;
        const hairBand = ny < 0.22 || (ny < 0.42 && Math.abs(nx - 0.5) > 0.24);
        const light = Math.round(45 * (1 - nx) + 25 * Math.sin(nx * 9 + ny * 6));
        if (hairBand) {
          raw[i] = Math.max(15, 42 + light);
          raw[i + 1] = Math.max(12, 34 + light);
          raw[i + 2] = Math.max(10, 30 + light);
        } else if (inFace) {
          raw[i] = Math.min(250, 205 + Math.round(25 * Math.cos(nx * 10)));
          raw[i + 1] = Math.min(240, 172 + Math.round(20 * Math.sin(ny * 8)));
          raw[i + 2] = Math.min(230, 150 + Math.round(18 * Math.sin(nx * 6)));
        } else {
          raw[i] = Math.min(255, Math.max(20, 155 + light + (ny > 0.6 ? 40 : 0)));
          raw[i + 1] = Math.min(255, Math.max(20, 145 + light));
          raw[i + 2] = Math.min(255, Math.max(20, 130 + light - (ny > 0.6 ? 15 : 0)));
        }
      } else if (variant === 2) {
        // 完全不同的冷色夜景/他人图
        raw[i] = Math.min(255, Math.max(5, Math.round(30 + 60 * Math.sin(ny * 14) + 25 * nx)));
        raw[i + 1] = Math.min(255, Math.max(10, Math.round(80 + 70 * Math.cos(nx * 11))));
        raw[i + 2] = Math.min(255, Math.max(40, Math.round(170 + 70 * Math.sin(nx * 7 - ny * 9))));
      } else if (variant === 3) {
        // 晚霞风景：上暖橙渐变 + 下深色剪影
        const sky = ny < 0.62;
        raw[i] = sky ? Math.min(255, Math.round(230 - ny * 90 + 25 * Math.sin(nx * 8))) : Math.round(28 + 20 * nx);
        raw[i + 1] = sky ? Math.min(255, Math.round(145 - ny * 80 + 18 * Math.cos(nx * 5))) : Math.round(35 + 15 * ny);
        raw[i + 2] = sky ? Math.min(255, Math.round(90 + ny * 110)) : Math.round(48 + 25 * Math.sin(nx * 12));
      } else {
        // 双人合影：左右双主体色块差异
        const leftSide = nx < 0.48;
        raw[i] = leftSide ? Math.round(185 + 40 * Math.sin(ny * 10)) : Math.round(70 + 35 * Math.cos(nx * 12));
        raw[i + 1] = leftSide ? Math.round(115 + 30 * Math.cos(nx * 8)) : Math.round(140 + 40 * Math.sin(ny * 9));
        raw[i + 2] = leftSide ? Math.round(125 + 35 * Math.sin(nx * 6)) : Math.round(195 + 30 * Math.cos(ny * 7));
      }
    }
  }
  const pipeline = sharp(raw, { raw: { width, height, channels: 3 } });
  return format === 'jpeg'
    ? pipeline.jpeg({ quality }).toBuffer()
    : format === 'webp'
      ? pipeline.webp({ quality }).toBuffer()
      : pipeline.png().toBuffer();
}

const serverRequests = [];
let serverQueue = [];
const mockServer = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  serverRequests.push({ url: req.url, body: raw ? JSON.parse(raw) : {} });
  const next = serverQueue.shift() || { status: 200, body: { choices: [{ message: { content: 'ok' } }] } };
  res.writeHead(next.status || 200, { 'content-type': 'application/json' });
  res.end(typeof next.body === 'string' ? next.body : JSON.stringify(next.body));
});
await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
const mockBaseUrl = `http://127.0.0.1:${mockServer.address().port}/v1`;

let db;
const cwd = process.cwd();
try {
  process.chdir(root);
  const dao = await import('../src/db.mjs');
  db = dao.getDb();

  const { runAlbumPhotoJob } = await import('../src/photo_album.mjs');
  const {
    computeImageFingerprint,
    compareFingerprints,
    indexCompanionPhotoBuffer,
    indexCompanionPhotoFile,
    loadCompanionReferenceBuffer,
    matchCompanionPhotoFingerprint,
    recognizeInboundImageForCompanion,
    resolveTargetInboundImage,
    stripCompanionPhotoTags,
    stripInboundImageTags,
    syncCompanionPhotoFingerprints,
    extractInboundPhotoIdentity,
    buildInboundPhotoIdentityHint,
    mergeInboundImageBursts,
  } = await import('../src/photo_identity.mjs');
  const { saveReferenceImage, resetVisualIdentity } = await import('../src/visual_identity.mjs');
  const { detectPhotoIntent, detectPhotoPromise } = await import('../src/photo_intent.mjs');
  const { scrubPhotoImpersonation, safeOutboundReply } = await import('../src/moderation.mjs');
  const { enqueueOrRunTurn, __setTurnRunnerForTest } = await import('../src/bot.mjs');
  const { handleInboundWardrobeTurn } = await import('../src/wardrobe.mjs');
  const {
    handleInboundDateTurn,
    classifyUserPortraitSaveIntent,
    detectUserPortraitSaveIntent,
    getUserPortraitReference,
    saveUserPortraitReference,
  } = await import('../src/date_mode.mjs');
  const { buildGroundedReplyPrompt } = await import('../src/reply_prompt.mjs');
  const { generateGroundedReply } = await import('../src/reply_pipeline.mjs');
  const { visionRecognize } = await import('../src/providers/vision.mjs');
  const { customVision } = await import('../src/providers/custom.mjs');

  db.exec(`
    INSERT INTO users(id, wechat_user_id) VALUES (1, 'wx_user_1');
    INSERT INTO companions(id, user_id, bot_id, name, age, personality_tags, hair_style, hair_color)
      VALUES (1, 1, 'bot_1', '苏晴', 21, '["温柔","爱拍照"]', '齐肩微卷', '深棕');
    INSERT INTO wechat_accounts(bot_id, bot_token, wechat_user_id, companion_id)
      VALUES ('bot_1', 'tok_1', 'wx_user_1', 1);
  `);
  const companion = dao.getCompanionById(1);

  // ── 1. Layer 1：生成 -> 微信北裁切投递 -> 二次压缩/缩放回传（零 Layer 2 调用）──────────
  const originalSelfiePng = await makeTexturedImage(1024, 1536, 1, 'png');
  const deliveredUploads = [];
  const albumJobRes = await runAlbumPhotoJob({
    companionId: 1,
    recipientId: 'wx_user_1',
    botId: 'bot_1',
    ctx: { botId: 'bot_1', token: 'tok_1' },
    contextToken: 'ctx_1',
    sourceChannel: 'wechat',
    kind: 'selfie',
    aspect: '3:4',
    activity: '午后咖啡馆看书',
    caption: '阳光刚好落在桌角',
    deps: {
      async uploadFile(opts) {
        deliveredUploads.push(opts.data);
        return { item: { type: 2 } };
      },
      async sendMessageItemDetailed() {
        return { ok: true, status: 'accepted', clientId: 'c1', httpStatus: 200 };
      },
    },
    async generate({ photo }) {
      const albumDir = path.join(process.env.PHOTO_VISUAL_IDENTITY_DIR, '1', 'album');
      mkdirSync(albumDir, { recursive: true });
      const filePath = path.join(albumDir, `album_${photo.id}.png`);
      writeFileSync(filePath, originalSelfiePng);
      return {
        filePath,
        activity: '午后咖啡馆看书',
        caption: '阳光刚好落在桌角',
        items: [{ color: '米白', name: '针织开衫' }],
      };
    },
  });
  assert.equal(albumJobRes.delivery.ok, true);
  assert.equal(deliveredUploads.length, 1);

  const fpRows = dao.listPhotoFingerprints(1);
  assert.ok(fpRows.some(r => r.variant === 'original' && r.photo_id === albumJobRes.photo.id));
  assert.ok(fpRows.some(r => r.variant === 'north_crop' && r.photo_id === albumJobRes.photo.id));
  assert.ok(fpRows.some(r => r.variant === 'wechat_derivative' && r.photo_id === albumJobRes.photo.id));

  // 模拟微信把 1080x1440 压缩成 720x960 JPEG (q=55) 与 WebP (q=60) 再发回
  const wechatCompressedJpeg = await sharp(deliveredUploads[0]).resize(720, 960).jpeg({ quality: 55 }).toBuffer();
  const wechatCompressedWebp = await sharp(deliveredUploads[0]).resize(720, 960).webp({ quality: 60 }).toBuffer();

  for (const [label, buf, mime] of [
    ['720x960 JPEG', wechatCompressedJpeg, 'image/jpeg'],
    ['720x960 WebP', wechatCompressedWebp, 'image/webp'],
  ]) {
    const calls = [];
    const rec = await recognizeInboundImageForCompanion({
      companion,
      imageBuffer: buf,
      mimeType: mime,
      recognize: async (_b, _m, opts) => {
        calls.push(opts?.prompt || '');
        return '你穿着米白针织开衫坐在窗边看书，阳光斜照在肩头。';
      },
    });
    assert.equal(calls.length, 1, `${label} 必须仅调 1 次 Stage 1（不走 Layer 2）`);
    assert.match(calls[0], /她本人/, `${label} Stage 1 prompt 应切到第一人称/本人视角`);
    assert.equal(rec.identity.isCompanionPhoto, true, `${label} 应识别为本人照片`);
    assert.equal(rec.identity.method, 'fingerprint_perceptual');
    assert.equal(rec.identity.subjectMode, 'self');
    assert.equal(rec.identity.photoId, albumJobRes.photo.id);
    assert.equal(rec.identity.activity, '午后咖啡馆看书');
    assert.equal(rec.identity.outfitSummary, '米白针织开衫');
    assert.match(rec.userTag, /\[他发了一张你的照片/);
  }

  // Vision 接口挂掉时，Layer 1 依然能确定性认出本人
  const offlineRec = await recognizeInboundImageForCompanion({
    companion,
    imageBuffer: wechatCompressedJpeg,
    mimeType: 'image/jpeg',
    recognize: async () => '[图片识别失败]',
  });
  assert.equal(offlineRec.identity.isCompanionPhoto, true);
  assert.match(offlineRec.userTag, /午后咖啡馆看书/);

  // ── 2. 懒回填历史相册/旧目录 + 严格排除用户上传商品图/环境图 ──────────────────────
  db.exec(`
    INSERT INTO companions(id, user_id, bot_id, name, age) VALUES (2, 1, 'bot_2', '小晴', 20);
  `);
  const comp2 = dao.getCompanionById(2);
  const comp2Dir = path.join(process.env.PHOTO_VISUAL_IDENTITY_DIR, '2');
  mkdirSync(path.join(comp2Dir, 'album'), { recursive: true });
  mkdirSync(path.join(comp2Dir, 'wardrobe'), { recursive: true });
  mkdirSync(path.join(comp2Dir, 'dates'), { recursive: true });
  mkdirSync(path.join(comp2Dir, 'generated'), { recursive: true });

  const sceneryOrig = await makeTexturedImage(1024, 1536, 3, 'png');
  const sceneryPath = path.join(comp2Dir, 'album', 'album_hist_scenery.png');
  writeFileSync(sceneryPath, sceneryOrig);
  const sceneryJob = dao.createAlbumPhotoJob({
    id: 'hist-scenery-1',
    companionId: 2,
    recipientId: 'wx_user_1',
    botId: 'bot_2',
    kind: 'scenery',
    aspect: '3:4',
    activity: '阳台看晚霞',
    autoSend: false,
  });
  dao.markAlbumPhotoReady(sceneryJob.id, { filePath: sceneryPath, width: 1024, height: 1536 });

  const coupleBuf = await makeTexturedImage(900, 1200, 4, 'jpeg', 92);
  writeFileSync(path.join(comp2Dir, 'dates', 'couple_1700000_aa11.jpg'), coupleBuf);
  const tryonBuf = await makeTexturedImage(800, 1200, 1, 'jpeg', 92);
  writeFileSync(path.join(comp2Dir, 'wardrobe', 'tryon_99_1700000.jpg'), tryonBuf);

  // 绝不能被当作她照片的外部图（用户上传衣服 & 环境照）
  const userGarmentBuf = await makeTexturedImage(900, 1200, 2, 'jpeg', 90);
  writeFileSync(path.join(comp2Dir, 'wardrobe', 'item_1700000_abc.jpg'), userGarmentBuf);
  const userEnvBuf = await makeTexturedImage(1000, 1000, 2, 'jpeg', 90);
  writeFileSync(path.join(comp2Dir, 'dates', 'env_1700000_xyz.jpg'), userEnvBuf);

  // 微信北裁切后的历史风景照
  const sceneryWechat = await sharp(sceneryOrig).resize(1080, 1440, { fit: 'cover', position: 'north' }).resize(720, 960).jpeg({ quality: 58 }).toBuffer();
  const sceneryRec = await recognizeInboundImageForCompanion({
    companion: comp2,
    imageBuffer: sceneryWechat,
    mimeType: 'image/jpeg',
    recognize: async () => '橘红色的夕阳和城市天际线剪影',
  });
  assert.equal(sceneryRec.identity.isCompanionPhoto, true);
  assert.equal(sceneryRec.identity.subjectMode, 'scenery');
  assert.match(sceneryRec.userTag, /他发回了一张你之前拍过的照片/);

  const coupleCompressed = await sharp(coupleBuf).resize(600, 800).jpeg({ quality: 60 }).toBuffer();
  const coupleMatch = await matchCompanionPhotoFingerprint(comp2, coupleCompressed);
  assert.equal(coupleMatch?.subjectMode, 'couple');

  const tryonCompressed = await sharp(tryonBuf).resize(600, 900).jpeg({ quality: 65 }).toBuffer();
  const tryonMatch = await matchCompanionPhotoFingerprint(comp2, tryonCompressed);
  assert.equal(tryonMatch?.sourceKind, 'wardrobe_tryon');

  assert.equal(await matchCompanionPhotoFingerprint(comp2, userGarmentBuf), null, 'wardrobe/item_* 绝不能被索引成她本人');
  assert.equal(await matchCompanionPhotoFingerprint(comp2, userEnvBuf), null, 'dates/env_* 绝不能被索引成她本人');

  // ── 2b. 审计补强：单人 cyber_/date_ 判 self、sync 幂等、分离 XIYU_DATA_DIR/dates、avatar_url 兜底 ──
  const soloCyberPath = path.join(comp2Dir, 'dates', 'cyber_1700000_solo.jpg');
  const soloCyberBuf = await makeTexturedImage(900, 1200, 1, 'jpeg', 92);
  writeFileSync(soloCyberPath, soloCyberBuf);
  const soloDateJob = dao.createAlbumPhotoJob({
    id: 'hist-solo-date-1',
    companionId: 2,
    recipientId: 'wx_user_1',
    botId: 'bot_2',
    kind: 'date_photo',
    aspect: '3:4',
    activity: '约会合影',
    autoSend: false,
  });
  dao.markAlbumPhotoReady(soloDateJob.id, { filePath: soloCyberPath, width: 900, height: 1200 });
  assert.equal((await matchCompanionPhotoFingerprint(comp2, soloCyberBuf))?.subjectMode, 'self', '单人 cyber_ 打卡照即使 activity 含“约会合影”也必须判 self');

  // XIYU_DATA_DIR/companion_visuals/<id>/dates 分离目录覆盖
  db.exec(`INSERT INTO companions(id, user_id, bot_id, name, age, avatar_url) VALUES (3, 1, 'bot_3', '阿清', 21, '/avatars/preset/avatar_test.webp');`);
  const comp3 = dao.getCompanionById(3);
  const splitDatesDir = path.join(process.env.XIYU_DATA_DIR, 'companion_visuals', '3', 'dates');
  mkdirSync(splitDatesDir, { recursive: true });
  const splitDateBuf = await makeTexturedImage(768, 1024, 3, 'jpeg', 90);
  writeFileSync(path.join(splitDatesDir, 'date_1700000_split.jpg'), splitDateBuf);
  assert.equal((await matchCompanionPhotoFingerprint(comp3, splitDateBuf))?.subjectMode, 'self', 'XIYU_DATA_DIR 下 dates/ 必须能被扫描识别');

  // 3:4 等比例原图 sync 幂等性（不再重复读盘）
  const comp3Dir = path.join(process.env.PHOTO_VISUAL_IDENTITY_DIR, '3', 'album');
  mkdirSync(comp3Dir, { recursive: true });
  const exactAspectPath = path.join(comp3Dir, 'album_exact34.png');
  writeFileSync(exactAspectPath, await makeTexturedImage(768, 1024, 1, 'png'));
  const exactJob = dao.createAlbumPhotoJob({
    id: 'exact-34-1', companionId: 3, recipientId: 'wx_user_1', botId: 'bot_3',
    kind: 'selfie', aspect: '3:4', activity: '窗边发呆', autoSend: false,
  });
  dao.markAlbumPhotoReady(exactJob.id, { filePath: exactAspectPath, width: 768, height: 1024 });
  const sync1 = await syncCompanionPhotoFingerprints(comp3);
  const sync2 = await syncCompanionPhotoFingerprints(comp3);
  assert.equal(sync1, 1);
  assert.equal(sync2, 0, '比例已匹配且已入库的 3:4 原图再次 sync 必须幂等返回 0');

  // avatar_url 兜底作为 Layer 2 参考照 + deletePhotoFingerprintsByKind('avatar')
  const presetAvatarDir = path.join(root, 'public_avatars', 'preset');
  mkdirSync(presetAvatarDir, { recursive: true });
  process.env.AVATAR_PRESET_DIR = presetAvatarDir;
  const avatarBuf = await sharp(await makeTexturedImage(512, 512, 4, 'png')).webp({ quality: 85 }).toBuffer();
  writeFileSync(path.join(presetAvatarDir, 'avatar_test.webp'), avatarBuf);
  const loadedAvatarRef = await loadCompanionReferenceBuffer({ id: 4, avatar_url: '/avatars/preset/avatar_test.webp' });
  assert.equal(loadedAvatarRef?.source, 'avatar_fallback', '无定妆照与自拍时 Layer 2 应能回落到本地 avatar_url');

  // photo_sender 衍生图元数据不被 generated_legacy 副本覆盖
  const dupBuf = await makeTexturedImage(720, 960, 4, 'jpeg', 90);
  await indexCompanionPhotoBuffer(3, dupBuf, {
    sourceKind: 'selfie', variant: 'wechat_derivative', activity: '阳台喝茶', caption: '风挺舒服', createdAt: 1000,
  });
  await indexCompanionPhotoBuffer(3, dupBuf, {
    sourceKind: 'generated_legacy', variant: 'original', activity: null, caption: null, createdAt: 9999999999999,
  });
  const bestTie = await matchCompanionPhotoFingerprint(comp3, dupBuf, { skipSync: true });
  assert.equal(bestTie?.activity, '阳台喝茶', '同分命中应优先保留带 activity/caption 的衍生图记录');
  assert.equal(bestTie?.caption, '风挺舒服');

  // ── 3. 低熵纯色抗碰撞 + resetVisualIdentity 清理旧参考图指纹 ─────────────────
  const solidRed = await sharp({ create: { width: 300, height: 400, channels: 3, background: { r: 220, g: 30, b: 30 } } }).png().toBuffer();
  const solidBlue = await sharp({ create: { width: 300, height: 400, channels: 3, background: { r: 30, g: 60, b: 220 } } }).png().toBuffer();
  const fpRed = await computeImageFingerprint(solidRed);
  const fpBlue = await computeImageFingerprint(solidBlue);
  assert.equal(fpRed.lowEntropy, true);
  assert.equal(fpBlue.lowEntropy, true);
  assert.equal(compareFingerprints(fpRed, fpBlue).matched, false, '不同纯色低熵图绝不能误匹配');

  const refTmp = path.join(root, 'ref_seed.png');
  const refBuf = await makeTexturedImage(1024, 1024, 1, 'png');
  writeFileSync(refTmp, refBuf);
  saveReferenceImage(2, refTmp);
  assert.equal((await matchCompanionPhotoFingerprint(comp2, refBuf))?.sourceKind, 'reference');
  resetVisualIdentity(2);
  const refAfterReset = dao.listPhotoFingerprints(2).filter(r => r.source_kind === 'reference');
  assert.equal(refAfterReset.length, 0, 'resetVisualIdentity 后必须清除旧 reference 指纹');

  // ── 4. Layer 2：重度裁剪兜底（多图视觉核验）+ 单图模型左右拼接降级 ────────────
  const refComp2 = await makeTexturedImage(1024, 1024, 4, 'png');
  const refTmp2 = path.join(root, 'ref_seed_2.png');
  writeFileSync(refTmp2, refComp2);
  saveReferenceImage(2, refTmp2);

  // 从原自拍图裁出 40% 方形局部（aspect 与比例全部打破，确保 Layer 1 miss）
  const croppedFace = await sharp(originalSelfiePng)
    .extract({ left: 280, top: 140, width: 420, height: 420 })
    .jpeg({ quality: 82 })
    .toBuffer();

  const layer2Calls = [];
  const layer2Rec = await recognizeInboundImageForCompanion({
    companion,
    imageBuffer: croppedFace,
    mimeType: 'image/jpeg',
    recognize: async (buf, mime, opts) => {
      layer2Calls.push({ buf, mime, opts });
      if (!opts?.extraImages) return '一位年轻女生近景自拍，齐肩深棕发，温和微笑';
      assert.equal(opts.extraImages.length, 1);
      assert.equal(opts.temperature, 0);
      assert.equal(opts.maxTokens, 260);
      assert.equal(opts.throwOnError, true);
      return JSON.stringify({ has_human_face: true, same_person: true, confidence: 'high', reason: '五官和发型与本人一致' });
    },
  });
  assert.equal(layer2Calls.length, 2);
  assert.equal(layer2Rec.identity.isCompanionPhoto, true);
  assert.equal(layer2Rec.identity.method, 'vision_reference');
  assert.match(layer2Rec.userTag, /系统经本人参考照比对确认为你本人/);

  // 单图模型报错 HTTP 400 -> 自动降级左右拼接图
  const fallbackCalls = [];
  const fallbackRec = await recognizeInboundImageForCompanion({
    companion,
    imageBuffer: croppedFace,
    mimeType: 'image/jpeg',
    recognize: async (buf, _mime, opts) => {
      fallbackCalls.push({ buf, opts });
      if (fallbackCalls.length === 1) return '一个女孩在室内对镜头微笑的自拍';
      if (opts?.extraImages?.length) throw new Error('Vision HTTP 400: multiple image inputs unsupported');
      const meta = await sharp(buf).metadata();
      assert.ok(meta.width > meta.height, '左右拼接降级图应为横向宽图');
      return '{"has_human_face":true,"same_person":true,"confidence":"high","reason":"左右对比五官一致"}';
    },
  });
  assert.equal(fallbackCalls.length, 3);
  assert.equal(fallbackRec.identity.isCompanionPhoto, true);
  assert.equal(fallbackRec.identity.method, 'vision_reference');

  // ── 5. Layer 2 效率与防误报护栏 ────────────────────────────────────────────────
  let nonPersonCount = 0;
  const coffeeRec = await recognizeInboundImageForCompanion({
    companion,
    imageBuffer: userEnvBuf,
    mimeType: 'image/jpeg',
    recognize: async () => {
      nonPersonCount++;
      return '木桌上放着一杯冰美式咖啡和翻开的笔记本';
    },
  });
  assert.equal(nonPersonCount, 1, '非人物图不得触发 Layer 2');
  assert.equal(coffeeRec.identity.isCompanionPhoto, false);

  for (const verifyJson of [
    '{"has_human_face":true,"same_person":false,"confidence":"high","reason":"不是同一个人"}',
    '{"has_human_face":true,"same_person":true,"confidence":"medium","reason":"光线太暗不确定"}',
  ]) {
    const rejectRec = await recognizeInboundImageForCompanion({
      companion,
      imageBuffer: croppedFace,
      mimeType: 'image/jpeg',
      recognize: async (_b, _m, opts) => {
        if (!opts?.extraImages) return '一位穿白色连衣裙的女生在拍淘宝展示图';
        return verifyJson;
      },
    });
    assert.equal(rejectRec.identity.isCompanionPhoto, false, `应拒绝：${verifyJson}`);
  }

  // ── 6. 下游防劫持/防误收 + Grounded Prompt/Review ───────────────────────────────
  const bracketRec = await recognizeInboundImageForCompanion({
    companion,
    imageBuffer: croppedFace,
    mimeType: 'image/jpeg',
    recognize: async (_b, _m, opts) => {
      if (!opts?.extraImages) return '右下角有[小红书]水印，女生在室内自拍';
      return JSON.stringify({ has_human_face: true, same_person: true, confidence: 'high', reason: '本人' });
    },
  });
  assert.equal(stripInboundImageTags(bracketRec.userTag), '', 'Vision 描述内含 [] 时 stripInboundImageTags 也必须完整剥除标签');

  const strippedOnlyImg = stripInboundImageTags(layer2Rec.userTag);
  assert.equal(strippedOnlyImg, '');
  assert.equal(detectPhotoIntent(strippedOnlyImg).type, 'none', '视觉描述含“自拍”不得再误触发强索图');
  const strippedWithRequest = stripInboundImageTags(`${layer2Rec.userTag}\n再给我拍一张看看`);
  assert.equal(strippedWithRequest, '再给我拍一张看看');
  assert.equal(detectPhotoIntent(strippedWithRequest).type, 'strong_photo_request');

  const inboundImages = [{ buffer: wechatCompressedJpeg, mime: 'image/jpeg', identity: offlineRec.identity }];
  const wardrobeRes = await handleInboundWardrobeTurn({
    companion,
    userText: `${offlineRec.userTag}\n这件毛衣好好看`,
    inboundImages,
    allowLlmIntent: false,
  });
  assert.equal(wardrobeRes, null, '伴侣自己的照片绝不能被衣橱误收成新商品');

  const dateRes = await handleInboundDateTurn({
    companion,
    userText: `${offlineRec.userTag}\n在咖啡馆买菜单点咖啡这是我的照片`,
    inboundImages,
  });
  assert.equal(dateRes.savedUserPortrait, false, '伴侣自己的照片绝不能覆盖我的形象照');
  assert.equal(dateRes.triggerCyberPhoto, null);
  assert.equal(getUserPortraitReference(1), null);

  const inboundPhotoIdentity = extractInboundPhotoIdentity(inboundImages);
  assert.equal(inboundPhotoIdentity.isCompanionPhoto, true);
  assert.match(buildInboundPhotoIdentityHint({ isCompanionPhoto: true, subjectMode: 'scenery', activity: '阳台看晚霞' }), /风景\/日常照片/);
  assert.match(buildInboundPhotoIdentityHint({ isCompanionPhoto: true, subjectMode: 'couple' }), /双人合照/);
  const groundedPrompt = buildGroundedReplyPrompt(companion, {
    context: { state: { inboundPhotoIdentity }, facts: [], events: [] },
    inboundPhotoIdentity,
  });
  assert.match(groundedPrompt, /系统已核实：对方发来的这张图片就是你本人/);
  assert.doesNotMatch(groundedPrompt, /用户/);

  const groundedRes = await generateGroundedReply({
    companion,
    userText: offlineRec.userTag,
    inboundPhotoIdentity,
    weather: null,
  }, {
    generate: async (sysPrompt) => {
      assert.match(sysPrompt, /系统已核实：对方发来的这张图片就是你本人/);
      return '哈哈这不是我上次在咖啡馆拍的那张嘛';
    },
    review: async ({ draft, context }) => {
      assert.equal(context.state.inboundPhotoIdentity.isCompanionPhoto, true);
      return { reply: draft, status: 'kept', reasons: [] };
    },
    search: async () => '',
  });
  assert.equal(groundedRes.reply, '哈哈这不是我上次在咖啡馆拍的那张嘛');
  assert.match(readFileSync(new URL('../src/reply_review.mjs', import.meta.url), 'utf8'), /state\.inboundPhotoIdentity/);

  // ── 7. HTTP 协议层校验：visionRecognize & customVision 多图载荷 + 向后兼容 ──────
  process.env.VISION_PROVIDER = 'custom';
  process.env.VISION_BASE_URL = mockBaseUrl;
  process.env.VISION_API_KEY = 'fixture-vis-key';
  process.env.VISION_MODEL = 'vision-test-model';

  serverQueue = [
    { body: { choices: [{ message: { content: 'single ok' } }] } },
    { body: { choices: [{ message: { content: '{"has_human_face":true,"same_person":true,"confidence":"high","reason":"一致"}' } }] } },
    { body: { choices: [{ message: { content: '{"has_human_face":true,"same_person":true,"confidence":"high","reason":"一致"}' } }] } },
  ];

  const singleOut = await customVision(Buffer.from('img1'), 'image/jpeg');
  assert.equal(singleOut, 'single ok');
  assert.equal(serverRequests[0].body.messages[0].content.length, 2);
  assert.equal(serverRequests[0].body.temperature, undefined, '单图不传 opts 时不得改变既有载荷');

  const customMultiOut = await visionRecognize(Buffer.from('ref'), 'image/png', {
    extraImages: [{ buffer: Buffer.from('inb'), mimeType: 'image/webp' }],
    prompt: 'compare',
    temperature: 0,
    maxTokens: 260,
    throwOnError: true,
  });
  assert.match(customMultiOut, /"same_person":true/);
  assert.equal(serverRequests[1].body.messages[0].content.filter(p => p.type === 'image_url').length, 2);
  assert.equal(serverRequests[1].body.temperature, 0);
  assert.equal(serverRequests[1].body.max_tokens, 260);

  // 原生 openai-compat 分支同样透传多图
  process.env.VISION_PROVIDER = 'openai';
  process.env.OPENAI_API_KEY = 'fixture-openai-key';
  process.env.VISION_MODEL = 'gpt-4o-mini';
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://api.openai.com/')) {
      return realFetch(`${mockBaseUrl}/chat/completions`, init);
    }
    return realFetch(url, init);
  };
  try {
    const oaiMultiOut = await visionRecognize(Buffer.from('ref'), 'image/png', {
      extraImages: [{ buffer: Buffer.from('inb'), mimeType: 'image/jpeg' }],
      prompt: 'compare openai',
      temperature: 0,
      maxTokens: 260,
      throwOnError: true,
    });
    assert.match(oaiMultiOut, /"same_person":true/);
    assert.equal(serverRequests[2].body.messages[0].content.filter(p => p.type === 'image_url').length, 2);
    assert.equal(serverRequests[2].body.temperature, 0);
    assert.equal(serverRequests[2].body.max_tokens, 260);

    serverQueue = [{ status: 400, body: 'bad multi-image request' }];
    await assert.rejects(
      visionRecognize(Buffer.from('ref'), 'image/png', { throwOnError: true }),
      /Vision HTTP 400/,
    );
  } finally {
    globalThis.fetch = realFetch;
  }

  // ── 7b. 端到端链路实测：playgroundChat + bot.mjs processUserTurn 全链路 ────────────
  process.env.CHAT_PROVIDER = 'openai-compatible';
  process.env.CHAT_MODEL = 'fixture-chat';
  process.env.CHAT_AUX_PROVIDER = '';
  process.env.CHAT_AUX_MODEL = '';
  process.env.OPENAI_COMPATIBLE_BASE_URL = mockBaseUrl;
  process.env.OPENAI_COMPATIBLE_API_KEY = 'fixture-chat-key';
  process.env.VISION_PROVIDER = 'custom';
  process.env.VISION_BASE_URL = mockBaseUrl;
  process.env.VISION_API_KEY = 'fixture-vis-key';
  process.env.VISION_MODEL = 'vision-test-model';

  const { playgroundChat } = await import('../src/playground.mjs');
  const { createTurnHarness } = await import('./behavior_bot_check.mjs');

  serverQueue = [
    { body: { choices: [{ message: { content: '你在窗边微笑自拍，穿着米白针织开衫' } }] } }, // Vision Stage 1
    { body: { choices: [{ message: { content: '哈哈这不是我上次看书拍的嘛' } }] } },     // Inner OS
    { body: { choices: [{ message: { content: '哈哈这不是我自己拍的那张嘛' } }] } },         // Grounded draft
    { body: { choices: [{ message: { content: JSON.stringify({ decision: 'keep', reasons: [] }) } }] } }, // Review
  ];
  const pgRes = await playgroundChat(companion, '', {
    inboundImages: [{ buffer: wechatCompressedJpeg, mime: 'image/jpeg' }],
  });
  assert.equal(pgRes.reply, '哈哈这不是我自己拍的那张嘛', 'playgroundChat 应认出本人且允许非即时回忆');
  assert.equal(pgRes.wardrobeAction, null);
  assert.equal(pgRes.shouldTriggerCyberPhoto, false);

  const { run, turn, seen, context } = createTurnHarness('sent');
  let botIntentCalls = 0;
  let botScrubCalls = 0;
  let botScrubOpts = null;
  Object.assign(context, {
    detectPhotoIntentSmart: async () => { botIntentCalls++; return { type: 'strong_photo_request' }; },
    scrubPhotoImpersonation: (r, cid, opts) => {
      botScrubCalls++;
      botScrubOpts = opts;
      return scrubPhotoImpersonation(r, cid, opts);
    },
    generateReply: async (sysPrompt) => {
      seen.prompts.push(sysPrompt);
      return '哈哈这不是我自己拍的那张嘛';
    },
  });
  await run({
    ...turn,
    userText: offlineRec.userTag,
    inboundImages: [{ buffer: wechatCompressedJpeg, mime: 'image/jpeg', identity: offlineRec.identity }],
  });
  assert.equal(botIntentCalls, 0, '纯发本人图片时 bot.mjs 绝不能触发强索图');
  assert.equal(botScrubCalls, 1, '识别为伴侣照片时 bot.mjs 必须继续调用 scrubPhotoImpersonation（开启 recall 模式）');
  assert.equal(botScrubOpts?.allowOwnPhotoRecall, true);
  assert.match(seen.prompts[0], /系统已核实：对方发来的这张图片就是你本人/);
  assert.deepEqual(seen.sends.map(s => s.text), ['哈哈这不是我自己拍的那张嘛']);

  // ── 7c. Codex 审查 8 项回归用例（F1–F8）───────────────────────────────────────
  // F1: 图片描述/标签含“约会剧场”时，纯回传照片绝不能触发开启约会
  const f1Tag = '[他发了一张你的照片（系统核验确认为你本人之前拍的照片，拍摄背景：约会剧场），画面内容：你在微笑]';
  const f1Date = await handleInboundDateTurn({
    companion,
    userText: f1Tag,
    inboundImages,
  });
  assert.equal(f1Date.activeSession, null, 'F1: 图片背景含“约会剧场”不得开启新约会');

  // F2: 多图连发（第 1 张风景 + 第 2 张本人照标签含“本人照片”），无用户要求保存时绝不覆盖用户形象照
  const f2PortraitBuf = await makeTexturedImage(400, 400, 2, 'jpeg', 85);
  saveUserPortraitReference(1, f2PortraitBuf, 'image/jpeg');
  const beforePortrait = getUserPortraitReference(1);
  assert.ok(beforePortrait?.fullPath);
  const f2CombinedText = [
    '[他发了一张图片，内容：蓝天和海岸线]',
    '[他发了一张你的照片（系统核验确认为你本人），画面内容：这张本人照片是我之前拍的，穿白色毛衣]',
  ].join('\n');
  const f2Date = await handleInboundDateTurn({
    companion,
    userText: f2CombinedText,
    inboundImages: [
      { buffer: userEnvBuf, mime: 'image/jpeg', identity: { isCompanionPhoto: false } },
      { buffer: wechatCompressedJpeg, mime: 'image/jpeg', identity: offlineRec.identity },
    ],
  });
  assert.equal(f2Date.savedUserPortrait, false, 'F2: 伴侣照片描述含“本人照片”不得触发覆盖用户形象照');
  assert.equal(f2Date.contextNote, '');

  const f2Wardrobe = await handleInboundWardrobeTurn({
    companion,
    userText: f2CombinedText,
    inboundImages: [
      { buffer: userEnvBuf, mime: 'image/jpeg', identity: { isCompanionPhoto: false } },
      { buffer: wechatCompressedJpeg, mime: 'image/jpeg', identity: offlineRec.identity },
    ],
    allowLlmIntent: false,
  });
  assert.equal(f2Wardrobe, null, 'F2: 多图连发中伴侣照片标签的服饰词不得把普通风景图误收成衣服');

  // F3: 历史 scenes/ 与 generated/ 无人物风景照识别为 scenery，而非 self
  db.exec(`INSERT INTO companions(id, user_id, bot_id, name, age) VALUES (5, 1, 'bot_5', '青青', 21);`);
  const comp5 = dao.getCompanionById(5);
  const scenes5Dir = path.join(process.env.XIYU_DATA_DIR, 'companion_visuals', 'scenes');
  const gen5Dir = path.join(process.env.PHOTO_VISUAL_IDENTITY_DIR, '5', 'generated');
  mkdirSync(scenes5Dir, { recursive: true });
  mkdirSync(gen5Dir, { recursive: true });

  const loggedSkyBuf = await makeTexturedImage(720, 960, 3, 'jpeg', 88);
  const loggedSkyName = 'scene_5_1700000001.jpg';
  writeFileSync(path.join(scenes5Dir, loggedSkyName), loggedSkyBuf);
  dao.insertPhotoLog(5, { file: loggedSkyName, shotMode: 'SCENERY', aspect: '3:4', width: 720, height: 960, category: 'sky' });
  const f3LoggedRec = await recognizeInboundImageForCompanion({
    companion: comp5,
    imageBuffer: loggedSkyBuf,
    mimeType: 'image/jpeg',
    recognize: async () => '蓝天，无人',
  });
  assert.equal(f3LoggedRec.identity.subjectMode, 'scenery', 'F3: companion_photo_log 记为 SCENERY 的历史图必须判 scenery');
  assert.match(f3LoggedRec.userTag, /他发回了一张你之前拍过的照片/);

  const unloggedSkyBuf = await makeTexturedImage(800, 1000, 3, 'jpeg', 88);
  writeFileSync(path.join(gen5Dir, '20261201-120000-sky1.jpg'), unloggedSkyBuf);
  const f3UnloggedRec = await recognizeInboundImageForCompanion({
    companion: comp5,
    imageBuffer: unloggedSkyBuf,
    mimeType: 'image/jpeg',
    recognize: async (_b, _m, opts) => {
      assert.match(opts?.prompt || '', /如果画面里无人/);
      return '蓝天白云，无人';
    },
  });
  assert.equal(f3UnloggedRec.identity.subjectMode, 'scenery', 'F3: 无 log 历史风景图当 Vision 报“无人”时必须落为 scenery，绝不写成你本人');
  assert.doesNotMatch(f3UnloggedRec.userTag, /你本人之前拍的照片/);

  // F4: allowOwnPhotoRecall=true 允许非即时回忆（“我自己拍的”），但仍拦截即时拍摄/发送与 [STICKER:...]
  assert.equal(
    scrubPhotoImpersonation('哈哈这不是我自己拍的那张嘛', 1, { allowOwnPhotoRecall: true }),
    '哈哈这不是我自己拍的那张嘛',
    'F4: 认图时自然回忆“我自己拍的”应完整保留',
  );
  const f4Sticker = scrubPhotoImpersonation('我刚刚拍的，给你看看 [STICKER:ping]', 1, { allowOwnPhotoRecall: true });
  assert.ok(!f4Sticker.includes('[STICKER:') && !f4Sticker.includes('刚刚拍的'), `F4: 带表情包冒充仍必须被拦截 (${f4Sticker})`);
  const f4ActiveSend = scrubPhotoImpersonation('我刚拍了一张发你||你看怎么样', 1, { allowOwnPhotoRecall: true });
  assert.ok(!f4ActiveSend.includes('拍了一张发你') && f4ActiveSend.includes('你看怎么样'), `F4: 主动声称拍了一张发你仍必须被拦截 (${f4ActiveSend})`);

  // F5: 纯图消息 Vision 含“给我看看”时剥离后为空，detectPhotoPromise 不得误触发承诺
  const f5Tag = '[他发了一张你的照片（系统核验确认为你本人之前拍的照片），画面内容：快给我看看这张图里笑得多开心]';
  const f5Stripped = stripInboundImageTags(f5Tag);
  assert.equal(f5Stripped, '');
  assert.equal(detectPhotoPromise('你看吧', f5Stripped).promised, false, 'F5: 纯图清洗后不得由 Vision 台词触发弱答应发图承诺');
  assert.equal(stripCompanionPhotoTags(f2CombinedText), '[他发了一张图片，内容：蓝天和海岸线]', 'stripCompanionPhotoTags 只剥伴侣标签保留外部图');

  // F6: 超过 600 条指纹后，最旧原图仍能通过全库 SHA-256 精确命中
  const oldBuf = await makeTexturedImage(600, 800, 1, 'jpeg', 90);
  await indexCompanionPhotoBuffer(5, oldBuf, {
    photoId: 'old-600-target', sourceKind: 'selfie', subjectMode: 'self', activity: '老照片测试', createdAt: 1000,
  });
  for (let k = 0; k < 610; k++) {
    dao.upsertPhotoFingerprint({
      companionId: 5,
      sourceKind: 'selfie',
      variant: 'original',
      sha256: `f6_${String(k).padStart(60, '0')}`,
      dhash: '0123456789abcdef',
      vhash: 'fedcba9876543210',
      colorSig: '55'.repeat(48),
      width: 600,
      height: 800,
      createdAt: 10_000 + k,
    });
  }
  const f6Match = await matchCompanionPhotoFingerprint(comp5, oldBuf, { skipSync: true });
  assert.equal(f6Match?.matched, true, 'F6: 超过 600 条后旧原图仍必须精确命中');
  assert.equal(f6Match?.exact, true);
  assert.equal(f6Match?.photoId, 'old-600-target');

  // F7: 关闭 PHOTO_IDENTITY_RECOGNITION_ENABLED 后写入/回填/匹配全停用
  const beforeDisabledCount = dao.listPhotoFingerprints(5, { limit: 1000 }).length;
  process.env.PHOTO_IDENTITY_RECOGNITION_ENABLED = 'false';
  try {
    const f7NewBuf = await makeTexturedImage(500, 700, 4, 'jpeg', 88);
    const f7Tmp = path.join(root, 'f7_disabled.jpg');
    writeFileSync(f7Tmp, f7NewBuf);
    assert.equal(await indexCompanionPhotoBuffer(5, f7NewBuf, { sourceKind: 'selfie' }), null);
    assert.equal(await indexCompanionPhotoFile(5, f7Tmp, { sourceKind: 'selfie' }), null);
    assert.equal(await syncCompanionPhotoFingerprints(comp5), 0);
    assert.equal(await matchCompanionPhotoFingerprint(comp5, oldBuf), null);
    assert.equal(dao.listPhotoFingerprints(5, { limit: 1000 }).length, beforeDisabledCount, 'F7: 关闭开关后不得再新增指纹记录');
  } finally {
    process.env.PHOTO_IDENTITY_RECOGNITION_ENABLED = 'true';
  }

  // F8: 混合多图（第 1 张外部图 + 第 2 张伴侣照）区分序号并明确作用域
  const mixedIdentity = extractInboundPhotoIdentity([
    { buffer: userEnvBuf, mime: 'image/jpeg', identity: { isCompanionPhoto: false } },
    { buffer: wechatCompressedJpeg, mime: 'image/jpeg', identity: offlineRec.identity },
  ]);
  assert.equal(mixedIdentity.mixed, true);
  assert.equal(mixedIdentity.totalImages, 2);
  assert.deepEqual(mixedIdentity.companionIndices, [2]);
  assert.deepEqual(mixedIdentity.externalIndices, [1]);
  const mixedHint = buildInboundPhotoIdentityHint(mixedIdentity);
  assert.match(mixedHint, /第 2 张/);
  assert.match(mixedHint, /第 1 张.*普通外部图片/);
  assert.doesNotMatch(mixedHint, /用户/);

  // ── 7d. 第二轮结构性回归用例（R1–R5：来源解耦/防错选/逐图提示/旧库升版/现发收口）──────
  // R1 (P1-1): 80 张 scenes+generated 同内容副本 + 1 张 dates 合照，连续 5 次 sync 必须完全幂等且不饿死合照
  db.exec(`INSERT INTO companions(id, user_id, bot_id, name, age) VALUES (6, 1, 'bot_6', '晚晚', 22);`);
  const comp6 = dao.getCompanionById(6);
  const gen6Dir = path.join(process.env.PHOTO_VISUAL_IDENTITY_DIR, '6', 'generated');
  const dates6Dir = path.join(process.env.PHOTO_VISUAL_IDENTITY_DIR, '6', 'dates');
  mkdirSync(gen6Dir, { recursive: true });
  mkdirSync(dates6Dir, { recursive: true });
  for (let k = 0; k < 80; k++) {
    const raw = Buffer.alloc(120 * 160 * 3);
    for (let y = 0; y < 160; y++) {
      for (let x = 0; x < 120; x++) {
        const idx = (y * 120 + x) * 3;
        raw[idx] = (k * 17 + x * 2) % 255;
        raw[idx + 1] = (k * 29 + y * 2) % 255;
        raw[idx + 2] = ((k + x + y) * 13) % 255;
      }
    }
    const buf = await sharp(raw, { raw: { width: 120, height: 160, channels: 3 } }).jpeg({ quality: 85 }).toBuffer();
    writeFileSync(path.join(scenes5Dir, `scene_6_${1700000100 + k}.jpg`), buf);
    writeFileSync(path.join(gen6Dir, `20261202-120000-${String(k).padStart(2, '0')}.jpg`), buf);
  }
  const r1CoupleBuf = await makeTexturedImage(600, 800, 4, 'jpeg', 90);
  writeFileSync(path.join(dates6Dir, 'couple_r1_date.jpg'), r1CoupleBuf);

  const r1s1 = await syncCompanionPhotoFingerprints(comp6, { maxNew: 80 });
  const r1s2 = await syncCompanionPhotoFingerprints(comp6, { maxNew: 80 });
  const r1s3 = await syncCompanionPhotoFingerprints(comp6, { maxNew: 80 });
  const r1s4 = await syncCompanionPhotoFingerprints(comp6, { maxNew: 80 });
  const r1s5 = await syncCompanionPhotoFingerprints(comp6, { maxNew: 80 });
  assert.equal(r1s1, 80, 'R1: 首次 sync 写入 80 张 scenes');
  assert.equal(r1s2, 1, 'R1: 第 2 次 sync 仅链接 80 份副本来源并补入 dates 合照');
  assert.deepEqual([r1s3, r1s4, r1s5], [0, 0, 0], 'R1: 第 3-5 次 sync 必须完全幂等返回 0');
  assert.equal(dao.listPhotoFingerprints(6, { limit: 500 }).length, 81, 'R1: 指纹总量稳定在 81');
  assert.equal(dao.listPhotoFingerprintSources(6).length, 161, 'R1: 来源映射表准确登记 161 条路径');
  const r1CoupleMatch = await matchCompanionPhotoFingerprint(comp6, r1CoupleBuf, { skipSync: true });
  assert.equal(r1CoupleMatch?.matched, true);
  assert.equal(r1CoupleMatch?.subjectMode, 'couple', 'R1: 后续约会合照必须被正常索引并认出');

  // R2 (P1-2): 多图 [海报, 伴侣风景照] + "合影用我这张" 禁止回退覆盖海报；显式第一张可正确保存
  const r2SavedRef = saveUserPortraitReference(1, f2PortraitBuf, 'image/jpeg');
  const r2BeforeBytes = readFileSync(r2SavedRef.fullPath);
  const r2PosterBuf = await makeTexturedImage(400, 400, 2, 'jpeg', 90);
  const r2BlockedRes = await handleInboundDateTurn({
    companion,
    userText: '[他发了一张图片，内容：红色海报]\n[他发回了一张你之前拍过的照片]\n合影用我这张',
    inboundImages: [
      { buffer: r2PosterBuf, mime: 'image/jpeg', identity: { isCompanionPhoto: false } },
      { buffer: loggedSkyBuf, mime: 'image/jpeg', identity: f3LoggedRec.identity },
    ],
  });
  assert.equal(r2BlockedRes.savedUserPortrait, false, 'R2: 目标图是伴侣照时禁止自动回退到更早海报覆盖用户参考照');
  assert.equal(r2BlockedRes.triggerCyberPhoto, null);
  assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), r2BeforeBytes), 0);

  const r2OrdTarget = resolveTargetInboundImage([
    { buffer: r2PosterBuf, mime: 'image/jpeg', identity: { isCompanionPhoto: false } },
    { buffer: loggedSkyBuf, mime: 'image/jpeg', identity: f3LoggedRec.identity },
  ], '第一张是我的形象照');
  assert.equal(r2OrdTarget.blockedByCompanionPhoto, false);
  assert.equal(r2OrdTarget.index, 1);

  const r2ExplicitFirst = await handleInboundDateTurn({
    companion,
    userText: '[他发了一张图片，内容：男生自拍]\n[他发回了一张你之前拍过的照片]\n第一张是我的形象照',
    inboundImages: [
      { buffer: userEnvBuf, mime: 'image/jpeg', identity: { isCompanionPhoto: false } },
      { buffer: loggedSkyBuf, mime: 'image/jpeg', identity: f3LoggedRec.identity },
    ],
  });
  assert.equal(r2ExplicitFirst.savedUserPortrait, true, 'R2: 用户显式指定第一张时应保存第 1 张');
  assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), userEnvBuf), 0);

  const r2WardrobeBlocked = await handleInboundWardrobeTurn({
    companion,
    userText: '[他发了一张图片，内容：红色海报]\n[他发了一张你的照片]\n送你这件连衣裙',
    inboundImages: [
      { buffer: r2PosterBuf, mime: 'image/jpeg', identity: { isCompanionPhoto: false } },
      { buffer: wechatCompressedJpeg, mime: 'image/jpeg', identity: offlineRec.identity },
    ],
    allowLlmIntent: false,
  });
  assert.equal(r2WardrobeBlocked, null, 'R2: 衣橱同样禁止跳过最后一张伴侣照而误抓更早的海报');

  // R3 (P2-1): 异构多图逐张构造身份提示，不再全部套用 lastId
  const r3Selfie = { buffer: croppedFace, mime: 'image/jpeg', identity: { isCompanionPhoto: true, subjectMode: 'self', sourceKind: 'selfie', activity: '窗边喝咖啡' } };
  const r3Scenery = { buffer: loggedSkyBuf, mime: 'image/jpeg', identity: { isCompanionPhoto: true, subjectMode: 'scenery', sourceKind: 'scenery', activity: '海边日落' } };
  const r3External = { buffer: userEnvBuf, mime: 'image/jpeg', identity: { isCompanionPhoto: false } };

  const hintSelfScenery = buildInboundPhotoIdentityHint(extractInboundPhotoIdentity([r3Selfie, r3Scenery]));
  assert.match(hintSelfScenery, /第 1 张：你本人（你自己的自拍或穿搭照）（拍摄场景：窗边喝咖啡）/);
  assert.match(hintSelfScenery, /第 2 张：你之前拍过发给他的风景\/日常照片（拍摄场景：海边日落）/);
  assert.doesNotMatch(hintSelfScenery, /用户/);

  const hintScenerySelf = buildInboundPhotoIdentityHint(extractInboundPhotoIdentity([r3Scenery, r3Selfie]));
  assert.match(hintScenerySelf, /第 1 张：你之前拍过发给他的风景\/日常照片/);
  assert.match(hintScenerySelf, /第 2 张：你本人（你自己的自拍或穿搭照）/);

  const hintMixedAll = buildInboundPhotoIdentityHint(extractInboundPhotoIdentity([r3Selfie, r3External, r3Scenery]));
  assert.match(hintMixedAll, /第 1 张：你本人/);
  assert.match(hintMixedAll, /第 2 张：普通外部图片/);
  assert.match(hintMixedAll, /第 3 张：你之前拍过发给他的风景\/日常照片/);
  assert.doesNotMatch(hintMixedAll, /用户/);

  // R4 (P2-2): 模拟旧版 v1 DB（generated_legacy + subject_mode='self' + classification_version=1），升级后自动重分类
  db.exec(`INSERT INTO companions(id, user_id, bot_id, name, age) VALUES (7, 1, 'bot_7', '星落', 21);`);
  const comp7 = dao.getCompanionById(7);
  const gen7Dir = path.join(process.env.PHOTO_VISUAL_IDENTITY_DIR, '7', 'generated');
  mkdirSync(gen7Dir, { recursive: true });
  const r4LoggedFile = path.join(scenes5Dir, 'scene_7_1700000999.jpg');
  const r4LoggedBuf = await makeTexturedImage(720, 960, 3, 'jpeg', 90);
  writeFileSync(r4LoggedFile, r4LoggedBuf);
  dao.insertPhotoLog(7, { file: 'scene_7_1700000999.jpg', shotMode: 'SCENERY', aspect: '3:4', width: 720, height: 960, category: 'sky' });
  const r4LoggedFp = await computeImageFingerprint(r4LoggedBuf);

  const r4UnloggedFile = path.join(gen7Dir, '20261111-111111-sky.jpg');
  const r4UnloggedBuf = await makeTexturedImage(800, 1000, 3, 'jpeg', 85);
  writeFileSync(r4UnloggedFile, r4UnloggedBuf);
  const r4UnloggedFp = await computeImageFingerprint(r4UnloggedBuf);

  db.prepare(`
    INSERT INTO companion_photo_fingerprints (
      companion_id, source_kind, variant, file_path, sha256, dhash, vhash, color_sig,
      width, height, low_entropy, subject_mode, classification_version, created_at
    ) VALUES (?, 'generated_legacy', 'original', ?, ?, ?, ?, ?, ?, ?, 0, 'self', 1, ?)
  `).run(7, r4LoggedFile, r4LoggedFp.sha256, r4LoggedFp.dhash, r4LoggedFp.vhash, r4LoggedFp.colorSig, r4LoggedFp.width, r4LoggedFp.height, 1700000999000);
  db.prepare(`
    INSERT INTO companion_photo_fingerprints (
      companion_id, source_kind, variant, file_path, sha256, dhash, vhash, color_sig,
      width, height, low_entropy, subject_mode, classification_version, created_at
    ) VALUES (?, 'generated_legacy', 'original', ?, ?, ?, ?, ?, ?, ?, 0, 'self', 1, ?)
  `).run(7, r4UnloggedFile, r4UnloggedFp.sha256, r4UnloggedFp.dhash, r4UnloggedFp.vhash, r4UnloggedFp.colorSig, r4UnloggedFp.width, r4UnloggedFp.height, 1700001000000);

  const r4RecLogged = await recognizeInboundImageForCompanion({
    companion: comp7,
    imageBuffer: r4LoggedBuf,
    mimeType: 'image/jpeg',
    recognize: async () => '大片蓝天白云，画面无人',
  });
  assert.equal(r4RecLogged.identity.subjectMode, 'scenery', 'R4: 升级后有 SCENERY 日志的旧记录必须自动重分类为 scenery');
  const r4LoggedRow = dao.findPhotoFingerprintsBySha256(7, r4LoggedFp.sha256)[0];
  assert.equal(r4LoggedRow.source_kind, 'scenery');
  assert.equal(r4LoggedRow.subject_mode, 'scenery');
  assert.equal(r4LoggedRow.classification_version, 2);

  const r4RecUnlogged = await recognizeInboundImageForCompanion({
    companion: comp7,
    imageBuffer: r4UnloggedBuf,
    mimeType: 'image/jpeg',
    recognize: async () => '晚霞天空，画面无人',
  });
  assert.equal(r4RecUnlogged.identity.subjectMode, 'scenery', 'R4: 升级后无日志的旧记录降为 legacy_photo 并结合无人识别落成 scenery');
  assert.equal(dao.findPhotoFingerprintsBySha256(7, r4UnloggedFp.sha256)[0].classification_version, 2);

  // R5 (P2-3): 认图回忆严控非即时，即时“我刚刚拍的，发你了”与分句现发声明一律清除
  assert.equal(
    scrubPhotoImpersonation('我刚刚拍的，发你了', 1, { allowOwnPhotoRecall: true }),
    '嗯？',
    'R5: 允许回忆旧照时仍必须完整拦下“我刚刚拍的，发你了”',
  );
  assert.equal(
    scrubPhotoImpersonation('我刚刚拍的，发你了||快看窗外', 1, { allowOwnPhotoRecall: true }),
    '快看窗外',
  );
  assert.equal(
    scrubPhotoImpersonation('我刚刚拍的||发你了||晚上见', 1, { allowOwnPhotoRecall: true }),
    '晚上见',
  );
  const r5ImmediateRecall = scrubPhotoImpersonation('哈哈这不是我刚才拍的嘛', 1, { allowOwnPhotoRecall: true });
  assert.ok(!r5ImmediateRecall.includes('刚才拍的'), `R5: 即时声称“刚才拍的”必须拦截 (${r5ImmediateRecall})`);
  assert.equal(
    scrubPhotoImpersonation('照片发你了||快看', 1, { allowOwnPhotoRecall: true }),
    '快看',
  );
  assert.equal(
    scrubPhotoImpersonation('链接已经发你了', 1, { allowOwnPhotoRecall: true }),
    '链接已经发你了',
    'R5: 无关非照片“发你了”不得误伤',
  );

  // ── 7e. 第三轮审查回归用例（R6–R9：序号消歧/截断保序/防误杀/防绕过）────────────
  // R6 (P1-1): 否定、多重指代与越界解析，失败禁止回退最后一张
  const r6ImgA = await makeTexturedImage(420, 420, 2, 'jpeg', 90);
  const r6ImgB = await makeTexturedImage(420, 420, 4, 'jpeg', 90);
  const r6Imgs = [
    { buffer: r6ImgA, mime: 'image/jpeg', identity: { isCompanionPhoto: false } },
    { buffer: r6ImgB, mime: 'image/jpeg', identity: { isCompanionPhoto: false } },
  ];
  saveUserPortraitReference(1, f2PortraitBuf, 'image/jpeg');
  const r6BaselineBytes = readFileSync(getUserPortraitReference(1).fullPath);

  const r6Pick2 = await handleInboundDateTurn({
    companion,
    userText: '第二张是我的照片，记住我的样子',
    inboundImages: r6Imgs,
  });
  assert.equal(r6Pick2.savedUserPortrait, true);
  assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), r6ImgB), 0, 'R6: “第二张”应保存第 2 张');

  saveUserPortraitReference(1, f2PortraitBuf, 'image/jpeg');
  const r6Negate1 = await handleInboundDateTurn({
    companion,
    userText: '别用第一张，保存我的照片，用第二张',
    inboundImages: r6Imgs,
  });
  assert.equal(r6Negate1.savedUserPortrait, true);
  assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), r6ImgB), 0, 'R6: “别用第一张…用第二张”必须保存第 2 张而非第 1 张');

  saveUserPortraitReference(1, f2PortraitBuf, 'image/jpeg');
  const r6ExcludeYours = await handleInboundDateTurn({
    companion,
    userText: '第一张是你的，第二张是我的照片，记住我的样子',
    inboundImages: r6Imgs,
  });
  assert.equal(r6ExcludeYours.savedUserPortrait, true);
  assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), r6ImgB), 0, 'R6: “第一张是你的，第二张是我的照片”必须保存第 2 张');

  saveUserPortraitReference(1, f2PortraitBuf, 'image/jpeg');
  const r6OutRange = await handleInboundDateTurn({
    companion,
    userText: '第三张是我的照片，记住我的样子',
    inboundImages: r6Imgs,
  });
  assert.equal(r6OutRange.savedUserPortrait, false, 'R6: 越界序号“第三张”绝不得回退覆盖第 2 张');
  assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), r6BaselineBytes), 0);
  assert.equal(resolveTargetInboundImage(r6Imgs, '第三张是我的照片').status, 'out_of_range');

  const r6Ambig = await handleInboundDateTurn({
    companion,
    userText: '第一张和第二张都是我的照片',
    inboundImages: r6Imgs,
  });
  assert.equal(r6Ambig.savedUserPortrait, false, 'R6: 多重指代歧义禁止落盘');
  assert.equal(resolveTargetInboundImage(r6Imgs, '第一张和第二张都是我的照片').status, 'ambiguous');

  // R7 (P1-2): 二次合并 .slice(-4) 截断后必须保留真实 originalIndex，被截断第 1 张严禁错存第 2 张
  const r7Ext = { buffer: r2PosterBuf, mime: 'image/jpeg', identity: { isCompanionPhoto: false } };
  const r7Batch1 = mergeInboundImageBursts([], [
    { buffer: wechatCompressedJpeg, mime: 'image/jpeg', identity: offlineRec.identity },
    r7Ext,
    { buffer: r6ImgA, mime: 'image/jpeg', identity: { isCompanionPhoto: false } },
    { buffer: r6ImgB, mime: 'image/jpeg', identity: { isCompanionPhoto: false } },
  ], { maxKeep: 4 });
  const r7Merged = mergeInboundImageBursts(r7Batch1.inboundImages, [
    { buffer: userEnvBuf, mime: 'image/jpeg', identity: { isCompanionPhoto: false } },
  ], { maxKeep: 4, previousTotal: r7Batch1.totalCount });
  assert.equal(r7Merged.totalCount, 5);
  assert.deepEqual(r7Merged.inboundImages.map(x => x.originalIndex), [2, 3, 4, 5], 'R7: 截断后仍须保留原第 2–5 张序号');
  assert.equal(
    resolveTargetInboundImage(r7Merged.inboundImages, '保存第一张作为我的形象照', { totalCount: r7Merged.totalCount }).status,
    'truncated',
  );
  saveUserPortraitReference(1, f2PortraitBuf, 'image/jpeg');
  const r7TruncDate = await handleInboundDateTurn({
    companion,
    userText: '保存第一张作为我的形象照',
    inboundImages: r7Merged.inboundImages,
    inboundImageTotalCount: r7Merged.totalCount,
  });
  assert.equal(r7TruncDate.savedUserPortrait, false, 'R7: 原第 1 张已被截断时绝不能错存第 2 张海报');
  assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), r6BaselineBytes), 0);

  const r7Keep2 = await handleInboundDateTurn({
    companion,
    userText: '保存第二张作为我的形象照',
    inboundImages: r7Merged.inboundImages,
    inboundImageTotalCount: r7Merged.totalCount,
  });
  assert.equal(r7Keep2.savedUserPortrait, true, 'R7: 仍保留在列表中的原第 2 张须按稳定序号精确选中');
  assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), r2PosterBuf), 0);

  const r7CompMerged = mergeInboundImageBursts(
    [{ buffer: r6ImgA, mime: 'image/jpeg', identity: { isCompanionPhoto: false } }],
    [{ buffer: wechatCompressedJpeg, mime: 'image/jpeg', identity: offlineRec.identity }, r7Ext],
    { maxKeep: 4, previousTotal: 3 },
  );
  const r7Id = extractInboundPhotoIdentity(r7CompMerged.inboundImages, { totalCount: r7CompMerged.totalCount });
  assert.deepEqual(r7Id.companionIndices, [4], 'R7: extractInboundPhotoIdentity 须使用稳定 originalIndex');

  // R8 (P2-1): 正常回复中的否定/疑问/过去时间线/未来意图绝不误伤
  for (const okReply of [
    '我没把照片发给你啊',
    '照片发给你了吗？',
    '我昨天就把照片发给你了',
    '等我回家再把照片发给你',
  ]) {
    assert.equal(scrubPhotoImpersonation(okReply, 1, { allowOwnPhotoRecall: false }), okReply, `R8: 普通模式不得误伤「${okReply}」`);
    assert.equal(scrubPhotoImpersonation(okReply, 1, { allowOwnPhotoRecall: true }), okReply, `R8: 回忆模式不得误伤「${okReply}」`);
  }

  // R9 (P2-2): 即时“我刚拍完，已经发给你了 [STICKER:ping]”彻底拦截，不可绕过
  for (const allowRecallOpt of [false, true]) {
    const r9Only = scrubPhotoImpersonation('我刚拍完，已经发给你了 [STICKER:ping]', 1, { allowOwnPhotoRecall: allowRecallOpt });
    assert.equal(r9Only, '嗯？', `R9: allowRecall=${allowRecallOpt} 仍必须拦下“我刚拍完，已经发给你了 [STICKER:ping]”`);
    const r9KeepRest = scrubPhotoImpersonation('我刚拍完，已经发给你了 [STICKER:ping]||你看好看吗', 1, { allowOwnPhotoRecall: allowRecallOpt });
    assert.equal(r9KeepRest, '你看好看吗');
  }

  // ── 7f. 第四轮结构性回归用例（R10–R13：连续截断偏移/否定保存意图/防误杀/疑问夹带拦截）──
  // R10 (P1-1): 第 1 批 1 张 + 第 2 批 5 张（进入前已截断为 [2..5], incomingTotal=5）二次合并必须偏移为 [3,4,5,6] (total=6)
  const r10Make = idx => ({ buffer: Buffer.from(`r10-img-${idx}-${'x'.repeat(80)}`), mime: 'image/jpeg', identity: { isCompanionPhoto: false } });
  const r10Batch1 = mergeInboundImageBursts([], [r10Make(1)], { maxKeep: 4 });
  let r10Batch2 = { inboundImages: [], totalCount: 0 };
  for (let i = 2; i <= 6; i++) {
    r10Batch2 = mergeInboundImageBursts(r10Batch2.inboundImages, [r10Make(i)], {
      maxKeep: 4,
      previousTotal: r10Batch2.totalCount,
    });
  }
  assert.equal(r10Batch2.totalCount, 5);
  assert.deepEqual(r10Batch2.inboundImages.map(x => x.originalIndex), [2, 3, 4, 5]);

  const r10Merged = mergeInboundImageBursts(r10Batch1.inboundImages, r10Batch2.inboundImages, {
    maxKeep: 4,
    previousTotal: r10Batch1.totalCount,
    incomingTotal: r10Batch2.totalCount,
  });
  assert.equal(r10Merged.totalCount, 6, 'R10: 1 + 5 两批合并且前批后批均截断时总张数必须是 6');
  assert.deepEqual(r10Merged.inboundImages.map(x => x.originalIndex), [3, 4, 5, 6], 'R10: 保留图真实序号必须是 [3,4,5,6]');

  saveUserPortraitReference(1, f2PortraitBuf, 'image/jpeg');
  const r10BaseBytes = readFileSync(getUserPortraitReference(1).fullPath);
  for (const droppedAsk of ['保存第 1 张作为我的形象照', '保存第 2 张作为我的形象照']) {
    const r10DropRes = await handleInboundDateTurn({
      companion,
      userText: droppedAsk,
      inboundImages: r10Merged.inboundImages,
      inboundImageTotalCount: r10Merged.totalCount,
    });
    assert.equal(r10DropRes.savedUserPortrait, false, `R10: 「${droppedAsk}」对应图已被截断，绝不得错存第 3/4 张`);
    assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), r10BaseBytes), 0);
  }
  const r10Keep3 = await handleInboundDateTurn({
    companion,
    userText: '保存第 3 张作为我的形象照',
    inboundImages: r10Merged.inboundImages,
    inboundImageTotalCount: r10Merged.totalCount,
  });
  assert.equal(r10Keep3.savedUserPortrait, true, 'R10: 真实第 3 张仍在保留列中，须精确选中并保存第 3 张内容');
  assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), r10Make(3).buffer), 0);

  // 三批连续合并（3 + 5 + 2 = 10 张）同样保持结合律
  const r10B1 = mergeInboundImageBursts([], [r10Make(1), r10Make(2), r10Make(3)], { maxKeep: 4 });
  const r10B2 = mergeInboundImageBursts([r10Make(4), r10Make(5), r10Make(6), r10Make(7)], [r10Make(8)], { maxKeep: 4, previousTotal: 4 });
  const r10B3 = mergeInboundImageBursts([], [r10Make(9), r10Make(10)], { maxKeep: 4 });
  const r10M12 = mergeInboundImageBursts(r10B1.inboundImages, r10B2.inboundImages, { maxKeep: 4, previousTotal: r10B1.totalCount, incomingTotal: r10B2.totalCount });
  const r10M123 = mergeInboundImageBursts(r10M12.inboundImages, r10B3.inboundImages, { maxKeep: 4, previousTotal: r10M12.totalCount, incomingTotal: r10B3.totalCount });
  assert.equal(r10M123.totalCount, 10);
  assert.deepEqual(r10M123.inboundImages.map(x => x.originalIndex), [7, 8, 9, 10]);

  // R11 (P1-2): 明确拒绝保存不得落盘、>10 中文序号越界识别、倒数第N张精准选中
  saveUserPortraitReference(1, f2PortraitBuf, 'image/jpeg');
  for (const rejectAsk of [
    '不要保存我的照片',
    '不要保存我的照片，第二张也别存',
    '第一张不要保存我的照片',
    '这是我的照片，不用保存',
  ]) {
    assert.equal(detectUserPortraitSaveIntent(rejectAsk), false, `R11: 「${rejectAsk}」应识别为拒绝保存`);
    const rejRes = await handleInboundDateTurn({
      companion,
      userText: rejectAsk,
      inboundImages: r6Imgs,
    });
    assert.equal(rejRes.savedUserPortrait, false, `R11: 「${rejectAsk}」绝不得保存任何图片`);
    assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), r6BaselineBytes), 0);
  }

  const r11Out11 = await handleInboundDateTurn({
    companion,
    userText: '第十一张是我的照片，记住我的样子',
    inboundImages: r6Imgs,
  });
  assert.equal(r11Out11.savedUserPortrait, false, 'R11: 中文“第十一张”必须识别为越界而不回退覆盖');
  assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), r6BaselineBytes), 0);
  assert.equal(resolveTargetInboundImage(r6Imgs, '第十一张是我的照片').status, 'out_of_range');

  const r11Reverse = await handleInboundDateTurn({
    companion,
    userText: '保存我的照片，用倒数第二张',
    inboundImages: r6Imgs,
  });
  assert.equal(r11Reverse.savedUserPortrait, true, 'R11: “倒数第二张”必须选中第 1 张');
  assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), r6ImgA), 0);

  // R12 (P2-1): 非照片语境的“刚拍”绝不误杀
  for (const safeLine of [
    '我刚拍了拍你的肩膀',
    '我刚拍完视频回来',
    '我刚拍下了这个订单',
    '我刚拍完照吗？',
    '我刚拍了拍手',
  ]) {
    assert.equal(scrubPhotoImpersonation(safeLine, 1, { allowOwnPhotoRecall: false }), safeLine, `R12: normal 模式不得误杀「${safeLine}」`);
    assert.equal(scrubPhotoImpersonation(safeLine, 1, { allowOwnPhotoRecall: true }), safeLine, `R12: recall 模式不得误杀「${safeLine}」`);
  }

  // R13 (P2-2): 虚构已发宣言夹带末尾疑问与表情包，必须剥离宣言和表情包且保留无害追问
  for (const allowRecallOpt of [false, true]) {
    assert.equal(
      scrubPhotoImpersonation('照片已经发给你了，好看吗？[STICKER:ping]', 1, { allowOwnPhotoRecall: allowRecallOpt }),
      '好看吗？',
      `R13: allowRecall=${allowRecallOpt} 必须拦截“照片已经发给你了”和 [STICKER:ping]，仅保留“好看吗？”`,
    );
  }

  // ── 7g. 第五轮审查回归用例（R14–R16：显式授权保存/下载失败占位/呢语气词与！残留）──
  // R14 (P1-1): 显式授权分类器覆盖全部拒绝/禁止/询问表达，绝不误覆盖
  saveUserPortraitReference(1, f2PortraitBuf, 'image/jpeg');
  for (const [phrase, expectedKind] of [
    ['不要保存我的照片', 'deny'],
    ['请勿存为我的照片', 'deny'],
    ['你把它存为我的照片了吗？', 'question'],
    ['禁止保存我的照片', 'deny'],
    ['我不同意保存我的照片', 'deny'],
    ['这不是我的形象照', 'deny'],
    ['保存我的照片了吗？', 'question'],
    ['不要保存我的照片，第二张也别存', 'deny'],
    ['第一张不要保存我的照片', 'deny'],
    ['这是我的照片，不用保存', 'deny'],
  ]) {
    assert.equal(classifyUserPortraitSaveIntent(phrase), expectedKind, `R14: 「${phrase}」应判为 ${expectedKind}`);
    assert.equal(detectUserPortraitSaveIntent(phrase), false, `R14: 「${phrase}」不得放行保存`);
    const r14Out = await handleInboundDateTurn({ companion, userText: phrase, inboundImages: r6Imgs });
    assert.equal(r14Out.savedUserPortrait, false, `R14: 「${phrase}」绝不得覆盖原有形象照`);
    assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), r6BaselineBytes), 0);
  }
  assert.equal(classifyUserPortraitSaveIntent('这是我的照片'), 'save');
  assert.equal(classifyUserPortraitSaveIntent('请帮我保存第二张为我的形象照'), 'save');

  // R15 (P1-2): 第 1 张图片下载失败时通过 enqueueOrRunTurn 保留占位序号，第 2/3 张绝不得前移为第 1 张
  const flushedTurns = [];
  __setTurnRunnerForTest(async t => { flushedTurns.push(t); });
  try {
    const r15Turn = (uText, img) => ({
      companion, binding: {}, ctx: {}, botId: 'b', fromUser: 'u_r15', contextToken: 'tk', userText: uText, inboundImage: img,
    });
    enqueueOrRunTurn(r15Turn('[他发了一张图片，但下载失败]', null));
    enqueueOrRunTurn(r15Turn('[他发了一张图片，内容：红色卡片]', { buffer: r6ImgA, mime: 'image/jpeg', identity: { isCompanionPhoto: false } }));
    enqueueOrRunTurn(r15Turn('[他发了一张图片，内容：蓝绿卡片]', { buffer: r6ImgB, mime: 'image/jpeg', identity: { isCompanionPhoto: false } }));
    enqueueOrRunTurn(r15Turn('第一张是我的照片，记住我的样子。', null));
    await new Promise(resolve => setTimeout(resolve, 120));
  } finally {
    __setTurnRunnerForTest(null);
  }
  assert.equal(flushedTurns.length, 1, 'R15: 连发 4 条（含首图下载失败）应合并为一轮');
  const r15MergedTurn = flushedTurns[0];
  assert.equal(r15MergedTurn.inboundImageTotalCount, 3, 'R15: 下载失败占位必须计入总张数 3');
  assert.deepEqual(r15MergedTurn.inboundImages.map(x => x.originalIndex), [1, 2, 3]);
  assert.equal(r15MergedTurn.inboundImages[0].downloadFailed, true);

  const r15Resolve1 = resolveTargetInboundImage(r15MergedTurn.inboundImages, '第一张是我的照片，记住我的样子。', {
    totalCount: r15MergedTurn.inboundImageTotalCount,
  });
  assert.equal(r15Resolve1.status, 'download_failed', 'R15: 指定第 1 张下载失败图必须返回 download_failed，绝不移位选中第 2 张');

  saveUserPortraitReference(1, f2PortraitBuf, 'image/jpeg');
  const r15Date = await handleInboundDateTurn({
    companion,
    userText: r15MergedTurn.userText,
    inboundImages: r15MergedTurn.inboundImages,
    inboundImageTotalCount: r15MergedTurn.inboundImageTotalCount,
  });
  assert.equal(r15Date.savedUserPortrait, false, 'R15: 第 1 张下载失败时绝不得误存用户发送的第 2 张图片');
  assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), r6BaselineBytes), 0);

  const r15Wardrobe = await handleInboundWardrobeTurn({
    companion,
    userText: '第一张送你这件外套',
    inboundImages: r15MergedTurn.inboundImages,
    inboundImageTotalCount: r15MergedTurn.inboundImageTotalCount,
    allowLlmIntent: false,
  });
  assert.equal(r15Wardrobe, null, 'R15: 衣橱指定第 1 张下载失败图同样拒绝错选第 2 张');

  const r15Pick2 = await handleInboundDateTurn({
    companion,
    userText: '第二张是我的照片，记住我的样子',
    inboundImages: r15MergedTurn.inboundImages,
    inboundImageTotalCount: r15MergedTurn.inboundImageTotalCount,
  });
  assert.equal(r15Pick2.savedUserPortrait, true, 'R15: 指明第 2 张时必须精准保存原第 2 张');
  assert.equal(Buffer.compare(readFileSync(getUserPortraitReference(1).fullPath), r6ImgA), 0);

  // R16 (P2-1): 陈述句“呢”绕过与尾标“！”残留彻底修复（含 safeOutboundReply 串联）
  for (const allowRecallOpt of [false, true]) {
    for (const bad of [
      '我刚拍的呢 [STICKER:ping]',
      '照片已经发给你了呢 [STICKER:ping]',
      '我刚拍的！[STICKER:ping]',
    ]) {
      assert.equal(
        scrubPhotoImpersonation(bad, 1, { allowOwnPhotoRecall: allowRecallOpt }),
        '嗯？',
        `R16: 直接拦截失败「${bad}」(allowRecall=${allowRecallOpt})`,
      );
      assert.equal(
        scrubPhotoImpersonation(safeOutboundReply(bad), 1, { allowOwnPhotoRecall: allowRecallOpt }),
        '嗯？',
        `R16: 串联 safeOutboundReply 后拦截失败「${bad}」(allowRecall=${allowRecallOpt})`,
      );
    }
    assert.equal(
      scrubPhotoImpersonation(safeOutboundReply('照片已经发给你了，好看吗？[STICKER:ping]'), 1, { allowOwnPhotoRecall: allowRecallOpt }),
      '好看吗？',
    );
    assert.equal(
      scrubPhotoImpersonation(safeOutboundReply('我刚拍了拍你的肩膀'), 1, { allowOwnPhotoRecall: allowRecallOpt }),
      '我刚拍了拍你的肩膀',
    );
  }

  // ── 8. 删除人设级联清理指纹表 ──────────────────────────────────────────────────
  const delRes = dao.deleteCompanionForAccount(1, 1);
  assert.ok(delRes.cleaned.companion_photo_fingerprints > 0);
  assert.equal(dao.listPhotoFingerprints(1).length, 0);

  console.log('photo_identity_recognition_check: all checks passed');
} finally {
  process.chdir(cwd);
  mockServer.closeAllConnections();
  await new Promise(resolve => mockServer.close(resolve));
  db?.close();
  rmSync(root, { recursive: true, force: true });
}
