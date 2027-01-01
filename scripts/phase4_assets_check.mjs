/**
 * Phase 4-A+ 自动化回归测试（纯离线零外部网络）：
 *   1. Cloudflare R2 零依赖 SigV4 客户端（端点尾随桶名自动规范化、mock S3 PUT/GET/DELETE 往返、本地降级兜底）
 *   2. 自定义图文姿势库 & 服装灵感预设库 SQLite CRUD 与内置目录合并排序
 *   3. 截图一键扒同款（Vision 多槽位拆解 + 去人去背景平铺 Prompt + GARMENT_EXTRACT_MODEL 轻量档转发）
 *   4. 真实姿势参考图在试穿（wardrobe.mjs）与双人合影（date_mode.mjs）中的编号绑定与防串脸指令
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'suqing-phase4a-plus-'));
process.env.DB_PATH = join(tmpDir, 'test.db');
process.env.LOG_DIR = join(tmpDir, 'logs');
process.env.LOG_LEVEL = 'error';
process.env.PHOTO_VISUAL_IDENTITY_DIR = join(tmpDir, 'visuals');
delete process.env.R2_ENDPOINT;
delete process.env.R2_BUCKET;
delete process.env.R2_ACCESS_KEY_ID;
delete process.env.R2_SECRET_ACCESS_KEY;
delete process.env.R2_PUBLIC_URL;
process.env.WEATHER_LIVE_ENABLED = '0';

let db;
let s3Server;
try {
  const database = await import('../src/db.mjs');
  const storage = await import('../src/storage.mjs');
  const library = await import('../src/pose_outfit_library.mjs');
  const extractor = await import('../src/garment_extractor.mjs');
  const wardrobe = await import('../src/wardrobe.mjs');
  const dateMode = await import('../src/date_mode.mjs');

  db = database.getDb();

  // ── 1. 本地存储兜底（未配置 R2 时）──────────────────────────────────────────
  assert.equal(storage.isR2Configured(), false);
  assert.equal(storage.getStorageStatus().driver, 'local');
  const localSaved = await storage.storeAssetBuffer('presets/test/local.jpg', Buffer.from('local-img-bytes'), {
    contentType: 'image/jpeg',
    localRoot: join(tmpDir, 'assets'),
  });
  assert.equal(localSaved.driver, 'local');
  assert.ok(existsSync(localSaved.imageRef));
  const localRead = await storage.readAssetBuffer(localSaved.imageRef);
  assert.equal(localRead.buffer.toString('utf8'), 'local-img-bytes');
  assert.equal(await storage.deleteAsset(localSaved.imageRef), true);

  // ── 2. Cloudflare R2 SigV4 Mock S3 服务器全流程 + 尾随桶名自动规范化 ────────
  const store = new Map();
  const seenAuth = [];
  s3Server = http.createServer((req, res) => {
    seenAuth.push({ method: req.method, url: req.url, auth: req.headers.authorization || '' });
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.method === 'PUT') {
        store.set(req.url, { body, ct: req.headers['content-type'] || 'application/octet-stream' });
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === 'GET') {
        const hit = store.get(req.url);
        if (!hit) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': hit.ct });
        res.end(hit.body);
        return;
      }
      if (req.method === 'DELETE') {
        store.delete(req.url);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });
  });
  await new Promise(resolve => s3Server.listen(0, '127.0.0.1', resolve));
  const s3Port = s3Server.address().port;

  // 故意在 R2_ENDPOINT 末尾带上 /suqing-assets，验证自动去重
  process.env.R2_ENDPOINT = `http://127.0.0.1:${s3Port}/suqing-assets`;
  process.env.R2_BUCKET = 'suqing-assets';
  process.env.R2_ACCESS_KEY_ID = 'ak_test_123';
  process.env.R2_SECRET_ACCESS_KEY = 'sk_test_456';
  process.env.R2_PUBLIC_URL = 'https://assets.example.com';

  const cfg = storage.getR2Config();
  assert.equal(cfg.endpoint, `http://127.0.0.1:${s3Port}`, 'R2_ENDPOINT 末尾的 /<bucket> 必须自动剥离避免双路径');
  assert.equal(storage.isR2Configured(), true);
  assert.equal(storage.getStorageStatus().driver, 'r2');

  const r2Saved = await storage.storeAssetBuffer('presets/garments/top/test_flat.jpg', Buffer.from('r2-flatlay-bytes'), {
    contentType: 'image/jpeg',
  });
  assert.equal(r2Saved.driver, 'r2');
  assert.equal(r2Saved.imageRef, 'r2://presets/garments/top/test_flat.jpg');
  assert.equal(r2Saved.publicUrl, 'https://assets.example.com/presets/garments/top/test_flat.jpg');
  assert.ok(seenAuth.at(-1).auth.startsWith('AWS4-HMAC-SHA256 Credential=ak_test_123/'), '请求必须携带合法 AWS SigV4 签名');
  assert.equal(seenAuth.at(-1).url, '/suqing-assets/presets/garments/top/test_flat.jpg', '路径不应出现重复桶名');

  const r2Read = await storage.readAssetBuffer(r2Saved.imageRef);
  assert.equal(r2Read.buffer.toString('utf8'), 'r2-flatlay-bytes');
  const probeRes = await storage.testR2Connection();
  assert.equal(probeRes.ok, true);
  assert.equal(await storage.deleteAsset(r2Saved.imageRef), true);

  // ── 3. 自定义图文姿势库 & 服装预设库 CRUD + 目录合并 ────────────────────────
  const customPose = database.createCustomPose({
    id: 'cpose_test_1',
    kind: 'solo',
    label: '小红书复古回眸',
    tag: '氛围感',
    framingLabel: '半身实图',
    descZh: '侧身微回眸轻托耳畔发丝',
    shotMode: 'MIRROR_SELFIE',
    posePrompt: 'turning sideways over shoulder with gentle hand near cheek',
    expressionPrompt: 'warm candid smile',
    imageRef: 'r2://presets/poses/solo/cpose_test_1.jpg',
    publicUrl: 'https://assets.example.com/presets/poses/solo/cpose_test_1.jpg',
  });
  const customPreset = database.createCustomOutfitPreset({
    id: 'coutfit_test_1',
    slot: 'outerwear',
    category: '外套',
    name: '美拉德复古皮衣',
    color: '深棕色',
    material: '软皮',
    styleTags: ['美拉德', '甜酷'],
    descZh: '复古深棕翻领短款机车皮衣',
    visualPrompt: 'vintage dark brown cropped leather jacket with lapel collar',
    swatch: '#5C3A21',
    imageRef: 'r2://presets/garments/outerwear/coutfit_test_1.jpg',
    publicUrl: 'https://assets.example.com/presets/garments/outerwear/coutfit_test_1.jpg',
    extractedMode: 'flatlay',
  });

  const catalog = library.getPoseAndOutfitCatalog();
  assert.equal(catalog.soloPoses[0].id, customPose.id, '自定义姿势应置顶展示');
  assert.equal(catalog.soloPoses[0].isCustom, true);
  assert.equal(catalog.soloPoses[0].previewUrl, customPose.publicUrl);
  assert.equal(catalog.outfitPresets[0].id, customPreset.id, '自定义服装预设应置顶展示');
  assert.equal(catalog.outfitPresets[0].extractedMode, 'flatlay');
  assert.equal(library.getPoseById(customPose.id)?.id, customPose.id);
  assert.equal(library.getOutfitPresetById(customPreset.id)?.id, customPreset.id);
  assert.ok(!JSON.stringify(catalog).includes('用户'), '合并后的目录严禁出现禁用称谓');

  // ── 4. 截图一键扒同款（Vision 拆解 + 低价平铺模型转发）─────────────────────
  const fakeShot = Buffer.alloc(128, 0x33);
  const detected = await extractor.detectOutfitsInScreenshot(fakeShot, 'image/jpeg', {
    recognize: async () => JSON.stringify({
      items: [
        { slot: 'outerwear', category: '外套', name: '卡其色长款风衣', color: '卡其色', material: '纯棉斜纹', swatch: '#C2A887', style_tags: ['气质', '通勤'], desc_zh: '双排扣系带卡其风衣', visual_prompt: 'classic khaki double-breasted belted trench coat' },
        { slot: 'bag', category: '包包', name: '棕色托特通勤包', color: '深棕色', material: '牛皮', swatch: '#6B4423', style_tags: ['百搭'], desc_zh: '大容量复古棕色托特包', visual_prompt: 'structured brown leather tote handbag' },
      ],
    }),
  });
  assert.equal(detected.length, 2);
  assert.equal(detected[0].slot, 'outerwear');
  assert.equal(detected[1].slot, 'bag');

  const flatPrompt = extractor.buildFlatlayExtractionPrompt(detected[0]);
  assert.ok(flatPrompt.includes('GHOST-MANNEQUIN') && flatPrompt.includes('Completely remove ALL human anatomy'), '平铺提取 Prompt 必须要求彻底去人去背景');

  process.env.GARMENT_EXTRACT_MODEL = 'gpt-image-1-mini';
  let capturedGenOpts = null;
  const tinyPngDataUrl = 'data:image/png;base64,' + Buffer.alloc(96, 2).toString('base64');
  const flatOut = await extractor.extractGarmentFlatlayImage(fakeShot, 'image/jpeg', detected[0], {
    generateImage: async (_p, opts) => {
      capturedGenOpts = opts;
      return tinyPngDataUrl;
    },
  });
  assert.equal(capturedGenOpts.model, 'gpt-image-1-mini', '配置 GARMENT_EXTRACT_MODEL 后应优先走低价独立模型');
  assert.equal(capturedGenOpts.size, '1024x1024', '平铺提取应使用 1024x1024 轻量尺寸');
  assert.equal(capturedGenOpts.inputFidelity, 'low', '平铺提取应使用低成本档');
  assert.equal(capturedGenOpts.background, 'transparent', '平铺提取应优先请求原生透明背景');
  assert.equal(capturedGenOpts.skipBeautify, true, '纯白底平铺商品图应跳过人像美颜滤镜');
  assert.ok(flatOut.buffer.length > 0);

  // ── 4b. 边界泛洪白底转真透明 PNG 校验（外部纯白变透明，内部白衬衫保持不透明）─
  const sharp = (await import('sharp')).default;
  const w = 32; const h = 32;
  const rawImg = Buffer.alloc(w * h * 3, 255); // 全白背景
  // 中央画一个深色边框包围的白衬衫区域（模拟海军领黑西装 + 白内搭）
  for (let y = 8; y < 24; y++) {
    for (let x = 8; x < 24; x++) {
      const isBorder = y <= 10 || y >= 21 || x <= 10 || x >= 21;
      const o = (y * w + x) * 3;
      if (isBorder) { rawImg[o] = 25; rawImg[o + 1] = 35; rawImg[o + 2] = 60; }
      else { rawImg[o] = 255; rawImg[o + 1] = 255; rawImg[o + 2] = 255; } // 内部白色衬衫
    }
  }
  const syntheticWhitePng = await sharp(rawImg, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const transparentOut = await extractor.removeWhiteBackgroundToTransparentPng(syntheticWhitePng);
  const { data: outRgba } = await sharp(transparentOut).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(outRgba[3], 0, '左上角纯白背景像素必须被抠成 alpha=0 透明');
  const centerIdx = (16 * w + 16) * 4;
  assert.equal(outRgba[centerIdx + 3], 255, '被深色衣领包围的内部白色衬衫必须保持完全不透明');

  const standalonePrompt = extractor.buildStandaloneFlatlayPrompt({ slot: 'bottom', name: '灰色高腰半身裙', visualPrompt: 'gray preppy A-line mini skirt' });
  assert.ok(standalonePrompt.includes('E-COMMERCE FLAT-LAY') && standalonePrompt.includes('Strictly ONE single fashion item only'), '单品直出平铺 Prompt 必须约束单一单品与纯白底无模特');
  const standaloneOut = await extractor.generateStandaloneFlatlayImage(
    { slot: 'bottom', name: '灰色高腰半身裙', visualPrompt: 'gray preppy A-line mini skirt' },
    { generateImage: async () => `data:image/png;base64,${syntheticWhitePng.toString('base64')}` },
  );
  assert.equal(standaloneOut.transparent, true, '文本直出单品平铺图应自动抠成真透明 PNG');
  assert.ok(standaloneOut.buffer.length > 0);

  // ── 4c. 衣橱主理人自主搭配（SuQing Stylist Autonomy）校验 ──────────────────
  const stylist = await import('../src/wardrobe_stylist.mjs');
  assert.equal(stylist.detectAutonomousStyleRequest('今天穿什么你自己决定吧，拍一张给我看')?.wantPhoto, true);
  assert.equal(stylist.detectAutonomousStyleRequest('你自己挑一身喜欢的穿搭')?.kind, 'autonomous_style');
  assert.equal(stylist.detectAutonomousStyleRequest('今天天气不错'), null);

  db.pragma('foreign_keys = OFF');
  db.prepare("INSERT INTO users (id, wechat_user_id) VALUES (99, 'wx_stylist_test')").run();
  db.prepare("INSERT INTO companions (id, user_id, bot_id, name, current_mood) VALUES (99, 99, 'bot99', '苏晴', '开心')").run();
  const comp99 = database.getCompanionById(99);
  const ownedA = database.createWardrobeItem({
    companionId: 99, slot: 'top', category: '上衣', name: '白衬衫', visualPrompt: 'white shirt', status: 'wearing',
  });
  const ownedB = database.createWardrobeItem({
    companionId: 99, slot: 'outerwear', category: '外套', name: '奶白开衫', visualPrompt: 'cream cardigan', status: 'owned',
  });
  const ownedC = database.createWardrobeItem({
    companionId: 99, slot: 'bottom', category: '半身裙', name: '藏青百褶裙', visualPrompt: 'navy pleated skirt', status: 'owned',
  });
  const picked = await stylist.decideSuQingOutfitAndPose(comp99, { occasion: '校园日常' }, {
    extractJson: async () => JSON.stringify({
      source: 'wardrobe',
      wardrobe_ids: [ownedB.id, ownedC.id],
      preset_id: '',
      pose_id: 'mirror_peace',
      stylist_note: '今天想走温柔学院风，自己把奶白开衫和藏青百褶裙搭一块啦～',
    }),
  });
  assert.equal(picked.items.length, 2, '苏晴应自主选中 2 件叠穿');
  assert.equal(picked.pose?.id, 'mirror_peace', '苏晴应自主选定拍照姿势');
  assert.equal(database.getWardrobeItem(99, ownedA.id).status, 'owned', '自主换装应自动脱下旧穿搭');
  assert.equal(database.getWardrobeItem(99, ownedB.id).status, 'wearing');
  assert.equal(database.getWardrobeItem(99, ownedC.id).status, 'wearing');
  assert.ok(stylist.getWardrobeStylistNote(99)?.note.includes('温柔学院风'), '应持久化主理人搭配笔记');
  assert.ok(!JSON.stringify(picked).includes('用户'), '主理人搭配输出严禁包含禁用称谓');

  // 验证主理人搭配笔记写入常驻衣橱 Prompt，且多种自然口语都能命中 today_ootd_photo 并带全身姿势
  const promptBlock = wardrobe.buildWardrobePromptBlock(99);
  assert.ok(promptBlock.includes('搭配小心思：') && promptBlock.includes('温柔学院风'), '常驻衣橱 Prompt 应包含苏晴的今日搭配小心思');
  assert.ok(stylist.detectTodayOotdPhotoRequest('看看你今天穿了什么，拍一张给我')?.kind === 'today_ootd_photo');
  assert.ok(stylist.detectTodayOotdPhotoRequest('那现在小晴可以给我看看今天的穿搭吗')?.kind === 'today_ootd_photo');
  assert.ok(stylist.detectTodayOotdPhotoRequest('你今天穿了什么啊，给我看看呗')?.kind === 'today_ootd_photo');
  const llmOotd = await stylist.classifyWardrobeTalkIntentSmart('展示下你今儿的战袍呗', {
    extractJson: async () => '{"kind":"today_ootd_photo","want_photo":true}',
  });
  assert.equal(llmOotd?.kind, 'today_ootd_photo', '柔性 LLM 兜底应识别任意创意穿搭口语');
  assert.equal(stylist.isFullBodyFriendlyPose({ id: 'pw_pose_upper80v2_P003', framingLabel: '上半身', shotMode: 'CLOSE_SELFIE' }), false, '上半身特写姿势不应入选全身穿搭');
  assert.equal(stylist.isFullBodyFriendlyPose({ id: 'mirror_peace', framingLabel: '全身镜面', shotMode: 'MIRROR_SELFIE' }), true);
  assert.equal(wardrobe.detectGiftOrTryonIntent('给你买了一套衣服，等拿到了看看合不合身', { hasInboundImage: true }).kind, 'order_delivery', '微信发图+等拿到了应识别为在途快递入柜');

  // 验证 iLink 入站图片 AES-128-ECB 解密与 MIME 自动识别
  const mediaMod = await import('../src/media.mjs');
  const crypto = await import('node:crypto');
  const aesKeyHex = '0123456789abcdef0123456789abcdef';
  const aesKeyBuf = Buffer.from(aesKeyHex, 'hex');
  const plainPng = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 255, g: 180, b: 200 } } }).png().toBuffer();
  const cipher = crypto.createCipheriv('aes-128-ecb', aesKeyBuf, null);
  const encPng = Buffer.concat([cipher.update(plainPng), cipher.final()]);
  const cdnSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(encPng);
  });
  await new Promise(resolve => cdnSrv.listen(0, '127.0.0.1', resolve));
  try {
    const port = cdnSrv.address().port;
    const dec1 = await mediaMod.downloadInboundImage({
      aeskey: aesKeyHex,
      media: { full_url: `http://127.0.0.1:${port}/img1` },
    });
    assert.equal(dec1.mime, 'image/png');
    assert.equal(Buffer.compare(dec1.buffer, plainPng), 0, 'aeskey hex 解密后应还原完整 PNG');
    const dec2 = await mediaMod.downloadInboundImage({
      media: {
        encrypt_query_param: 'enc_param_demo',
        aes_key: Buffer.from(aesKeyHex, 'utf8').toString('base64'),
      },
    }, { cdnBaseUrl: `http://127.0.0.1:${port}` });
    assert.equal(dec2.mime, 'image/png');
    assert.equal(Buffer.compare(dec2.buffer, plainPng), 0, 'media.aes_key base64 解密后应还原完整 PNG');
  } finally {
    cdnSrv.close();
  }

  // 验证衣橱全身试穿图（preserveFullFrame=true）发微信不裁剪，保留完整 2:3 竖版比例
  const senderMod = await import('../src/photo_sender.mjs');
  const tallBuf = await sharp({ create: { width: 1024, height: 1536, channels: 3, background: { r: 240, g: 220, b: 230 } } }).png().toBuffer();
  const fullOut = await senderMod.__testWriteConvertedPhoto(`data:image/png;base64,${tallBuf.toString('base64')}`, 99, '3:4', { preserveFullFrame: true });
  const fullMeta = await sharp(fullOut.outPath).metadata();
  assert.ok(Math.abs((fullMeta.width / fullMeta.height) - (1024 / 1536)) < 0.02, `全身试穿图不得被裁成 3:4，实际 ${fullMeta.width}x${fullMeta.height}`);
  rmSync(fullOut.outPath, { force: true });

  const ootdTurn = await wardrobe.handleInboundWardrobeTurn({
    companion: comp99,
    userText: '你今天穿了什么啊，给我看看呗',
    inboundImages: [],
    allowLlmIntent: false,
  });
  assert.equal(ootdTurn?.intent, 'today_ootd_photo');
  assert.equal(ootdTurn?.viaContext, false);
  assert.equal(ootdTurn?.shouldSendTryonPhoto, true);
  assert.equal(ootdTurn?.poseId, 'mirror_peace', '今日穿搭拍照应自动沿用苏晴自己选定的全身友好姿势');
  assert.ok(ootdTurn?.contextNote?.includes('照片发不出来'), 'today_ootd_photo 提示词必须明确禁说照片发不出来');
  assert.ok(ootdTurn?.contextNote?.includes('刚发出去'), 'today_ootd_photo 提示词必须明确禁止提前说刚发出去');

  // 回归：只问“你今天穿了什么”（未表达想看/拍）不得触发发图；下一轮追问“发张照片看看”应结合上下文直接命中 today_ootd_photo
  assert.equal(
    await stylist.classifyWardrobeTalkIntentSmart('你今天穿了什么', { allowLlm: false }),
    null,
    '只问今天穿了什么、未表达想看照片时不得触发自动发图',
  );
  const followUpTurn = await wardrobe.handleInboundWardrobeTurn({
    companion: comp99,
    userText: '发张照片看看',
    inboundImages: [],
    allowLlmIntent: false,
    recentMessages: [
      { role: 'user', content: '你今天穿了什么呀' },
      { role: 'assistant', content: '夹克配白拼黑的长裤，自己搭的' },
    ],
  });
  assert.equal(followUpTurn?.intent, 'today_ootd_photo', '多轮上下文紧接穿搭聊“发张照片看看”必须命中 today_ootd_photo');
  assert.equal(followUpTurn?.viaContext, true);
  assert.equal(followUpTurn?.shouldSendTryonPhoto, true);
  assert.equal(followUpTurn?.poseId, 'mirror_peace');

  // 回归：真实 extractStructuredInfo 调用必须传 3 个参数（system + user string + ctx），不得把 { maxTokens } 当成 content 对象
  {
    const envKeys = ['CHAT_PROVIDER', 'CHAT_MODEL', 'OPENAI_COMPATIBLE_API_KEY', 'OPENAI_COMPATIBLE_BASE_URL', 'PROVIDER_RETRY_MAX', 'PROVIDER_RETRY_BASE_DELAY_MS'];
    const prevEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
    const llmRequests = [];
    const mockChatSrv = http.createServer(async (req, res) => {
      let rawBody = '';
      for await (const chunk of req) rawBody += chunk;
      const body = JSON.parse(rawBody);
      llmRequests.push(body);
      const isClassifier = body.messages?.some(m => typeof m.content === 'string' && m.content.includes('穿搭意图分类器'));
      const content = isClassifier
        ? JSON.stringify({ kind: 'none', want_photo: false })
        : JSON.stringify({
            source: 'wardrobe',
            wardrobe_ids: [ownedB.id],
            preset_id: '',
            pose_id: 'pocket_cool',
            stylist_note: '夹克配长裤换个酷一点的感觉～',
          });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } }));
    });
    await new Promise(resolve => mockChatSrv.listen(0, '127.0.0.1', resolve));
    try {
      process.env.CHAT_PROVIDER = 'openai-compatible';
      process.env.CHAT_MODEL = 'stylist-fixture';
      process.env.OPENAI_COMPATIBLE_API_KEY = 'fixture-key';
      process.env.OPENAI_COMPATIBLE_BASE_URL = `http://127.0.0.1:${mockChatSrv.address().port}/v1`;
      process.env.PROVIDER_RETRY_MAX = '0';
      process.env.PROVIDER_RETRY_BASE_DELAY_MS = '0';

      const askOnlyWear = await stylist.classifyWardrobeTalkIntentSmart('今天穿啥出门呀');
      assert.equal(askOnlyWear, null, '纯问穿啥不表达想看时 LLM 分类应返回 null');
      const realPicked = await stylist.decideSuQingOutfitAndPose(comp99, { occasion: '出门散步', allowPresets: false });
      assert.equal(realPicked.pose?.id, 'pocket_cool', '真实 extractStructuredInfo 路径应能成功解析姿势决定');
      assert.ok(realPicked.stylistNote?.note.includes('酷一点'), '真实 extractStructuredInfo 路径应保留 LLM 返回的搭配笔记');
      assert.equal(llmRequests.length, 2);
      for (const reqPayload of llmRequests) {
        assert.ok(reqPayload.messages.every(m => typeof m.content === 'string'), 'extractStructuredInfo 所有消息 content 必须为字符串');
      }
    } finally {
      mockChatSrv.close();
      for (const k of envKeys) {
        if (prevEnv[k] === undefined) delete process.env[k];
        else process.env[k] = prevEnv[k];
      }
    }
  }

  // 验证精选预设入柜去重匹配（有 preset_id 严格按 id；旧数据按 slot+name+visual_prompt 精确匹配，同名不同款绝不误撞）
  const presetOwned = database.createWardrobeItem({
    companionId: 99,
    slot: 'dress',
    category: '连衣裙',
    name: '短款连衣裙',
    visualPrompt: 'red velvet mini dress with black tights',
    presetId: 'preset_red_mini_dress',
    status: 'wearing',
  });
  assert.equal(database.findWardrobeItemByPreset(99, {
    id: 'preset_red_mini_dress', slot: 'dress', name: '短款连衣裙', visualPrompt: 'red velvet mini dress with black tights',
  })?.id, presetOwned.id);
  assert.equal(database.findWardrobeItemByPreset(99, {
    id: 'preset_black_mini_dress', slot: 'dress', name: '短款连衣裙', visualPrompt: 'black mini dress with green heels',
  }), null, '同名不同款（不同 preset_id）绝不能误匹配为同一件');
  assert.equal(database.findWardrobeItemByPreset(99, {
    id: 'legacy_preset_id', slot: 'outerwear', name: '奶白开衫', visualPrompt: 'cream cardigan',
  })?.id, ownedB.id, '迁移前旧数据（preset_id 为空）按 slot+name+visual_prompt 精确匹配');
  assert.equal(database.findWardrobeItemByPreset(99, {
    id: 'legacy_preset_other', slot: 'outerwear', name: '奶白开衫', visualPrompt: 'different cream cardigan with hood',
  }), null, '迁移前旧数据同名但 visual_prompt 不同绝不误匹配');
  database.deleteWardrobeItem(99, presetOwned.id);
  assert.equal(database.findWardrobeItemByPreset(99, {
    id: 'preset_red_mini_dress', slot: 'dress', name: '短款连衣裙', visualPrompt: 'red velvet mini dress with black tights',
  }), null, '移出展柜后应恢复可再次收入');

  // ── 5. 实图姿势参考编号绑定与防串脸校验 ─────────────────────────────────────
  const soloPoseRefPrompt = wardrobe.buildLayeredTryonPrompt({
    items: [{ id: 1, slot: 'outerwear', category: '外套', name: '美拉德皮衣', visual_prompt: 'brown leather jacket' }],
    hasFaceRef: true,
    imageBindings: [{ imageIndex: 2, item: { id: 1, slot: 'outerwear', category: '外套', name: '美拉德皮衣', visual_prompt: 'brown leather jacket' } }],
    poseId: customPose.id,
    poseRefIndex: 3,
  });
  assert.ok(soloPoseRefPrompt.prompt.includes('POSE & FRAMING REFERENCE ONLY (Image 3)'), '单人实图姿势应编号绑定并禁止串脸串衣');

  const couplePoseRefPrompt = dateMode.buildDatePhotoPrompt({
    mode: 'date_scene',
    hasCompanionRef: true,
    hasUserRef: true,
    poseId: customPose.id,
    poseRefIndex: 3,
    presetScenePrompt: 'cozy cafe',
  });
  assert.ok(couplePoseRefPrompt.includes('POSE & FRAMING REFERENCE ONLY (Image 3)'), '双人实图姿势应编号绑定并禁止串脸串衣');

  assert.ok(database.deleteCustomPose(customPose.id));
  assert.ok(database.deleteCustomOutfitPreset(customPreset.id));

  // ── 6. 全站静态媒体 R2 双写 + CDN 直链回归（抖音工作台 / 表情包 / 约会照与形象照）─
  // 6a. 抖音工作台草稿配图 + 配音镜像至 R2 并回填 media_public_urls
  process.env.SOCIAL_STUDIO_DIR = join(tmpDir, 'social_studio');
  const douyinStudio = await import('../src/plugins/publishers/douyin_studio.mjs');
  db.prepare('UPDATE companions SET safe_mode = 0, age = 20 WHERE id = 99').run();
  const compPublic = database.getCompanionById(99);
  const draft = database.createSocialDraft(99, {
    platform: 'douyin',
    format: 'image_post',
    title: 'R2 测试草稿',
    caption: '今日一碗面',
    voice_script: '今天吃了一碗面',
    visual_prompts: ['candid bowl of noodles on table'],
  });
  const rendered = await douyinStudio.renderDouyinDraftAssets(compPublic, draft, {
    deps: {
      generateImage: async () => tinyPngDataUrl,
      synthesizeTts: async () => Buffer.from('fake-mp3-audio-bytes'),
      detectFfmpeg: () => ({ available: false, version: null }),
    },
  });
  assert.equal(rendered.draft.media_paths.length, 1);
  assert.equal(
    rendered.draft.media_public_urls['img_1.png'],
    `https://assets.example.com/social_studio/c_99/draft_${draft.id}/img_1.png`,
    '抖音工作台配图必须镜像至 R2 并返回 CDN 直链',
  );
  assert.equal(
    rendered.draft.media_public_urls['voiceover.mp3'],
    `https://assets.example.com/social_studio/c_99/draft_${draft.id}/voiceover.mp3`,
    '抖音工作台配音必须镜像至 R2 并返回 CDN 直链',
  );

  // 6a-2. 抖音工作台「人物一律 Q 版小人」约束 + 苏晴/本人 Q 版三视图 R2 双写与参考图自动绑定
  const compChibiSaved = await douyinStudio.saveSocialChibiRef(99, 'companion', Buffer.alloc(180, 11), 'image/png');
  const userChibiSaved = await douyinStudio.saveSocialChibiRef(99, 'user', Buffer.alloc(180, 22), 'image/png');
  assert.equal(compChibiSaved.configured, true);
  assert.ok(compChibiSaved.public_url.startsWith('https://assets.example.com/social_studio/c_99/chibi_refs/companion_'));
  assert.equal(userChibiSaved.configured, true);
  assert.ok(userChibiSaved.public_url.startsWith('https://assets.example.com/social_studio/c_99/chibi_refs/user_'));

  const chibiDraft = database.createSocialDraft(99, {
    platform: 'douyin',
    format: 'image_post',
    title: '周末一起吃火锅',
    caption: '两个人吃得超开心',
    visual_prompts: [
      'A happy couple eating hotpot together at a cozy table',
      'Close-up of a steaming hotpot pot on a wooden table, no people',
    ],
  });
  const capturedStudioGenCalls = [];
  await douyinStudio.renderDouyinDraftAssets(compPublic, chibiDraft, {
    deps: {
      generateImage: async (p, opts) => {
        capturedStudioGenCalls.push({ prompt: p, opts });
        return tinyPngDataUrl;
      },
      synthesizeTts: async () => null,
      detectFfmpeg: () => ({ available: false, version: null }),
    },
  });
  assert.equal(capturedStudioGenCalls.length, 2);
  assert.ok(
    capturedStudioGenCalls[0].prompt.includes('MANDATORY Q-VERSION CHIBI CHARACTER RULE'),
    '含双人人物的抖音配图必须注入 Q 版小人铁律',
  );
  assert.ok(
    Array.isArray(capturedStudioGenCalls[0].opts.referenceImage) && capturedStudioGenCalls[0].opts.referenceImage.length === 2,
    '双人同框场景必须自动挂载苏晴 + 本人两张 Q 版三视图参考图',
  );
  assert.equal(capturedStudioGenCalls[0].opts.skipBeautify, true, 'Q 版插画必须跳过人像美颜滤镜');
  assert.ok(
    capturedStudioGenCalls[1].prompt.includes('Q-version chibi'),
    '纯静物画面也应携带人物 Q 版化兜底约束',
  );
  assert.equal(capturedStudioGenCalls[1].opts.referenceImage, undefined, '无人静物画面不应硬传人物三视图');
  assert.equal(douyinStudio.deleteSocialChibiRef(99, 'companion'), true);
  assert.equal(douyinStudio.deleteSocialChibiRef(99, 'user'), true);
  assert.equal(douyinStudio.getSocialChibiRefs(99).companion.configured, false);

  // 6b. 表情包工坊双写至 R2 + CDN 直链展示 + 删除联动清理 R2
  process.env.STICKERS_DIR = join(tmpDir, 'stickers');
  const stickerStudio = await import('../src/sticker_studio.mjs');
  const stkPngDataUrl = 'data:image/png;base64,' + Buffer.alloc(160, 7).toString('base64');
  const uploadedStk = await stickerStudio.importStickerFromBase64({
    imageBase64: stkPngDataUrl,
    filename: 'r2_happy.png',
    emotion: 'happy',
    tags: ['r2test'],
    description: 'R2 表情测试',
  });
  assert.ok(uploadedStk.public_url.startsWith('https://assets.example.com/stickers/'), '上传表情包必须同步至 R2 并返回 CDN 直链');
  assert.equal(uploadedStk.url, uploadedStk.public_url);
  assert.ok(store.has(`/suqing-assets/stickers/${uploadedStk.file}`), 'mock R2 桶内应存在该表情包对象');
  const stkState = stickerStudio.getStickerStudioState();
  const listedStk = stkState.stickers.find(s => s.id === uploadedStk.id);
  assert.equal(listedStk?.url, uploadedStk.public_url);
  assert.equal(stickerStudio.deleteSticker(uploadedStk.id), true);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(store.has(`/suqing-assets/stickers/${uploadedStk.file}`), false, '删除表情包时应同步清理 R2 对象');

  // 6c. 约会剧场本人形象照与约会照 R2 直链透出
  const userPortBuf = Buffer.alloc(128, 9);
  const savedPort = dateMode.saveUserPortraitReference(99, userPortBuf, 'image/jpeg');
  assert.ok(savedPort?.fullPath);
  const mirroredPort = await dateMode.mirrorUserPortraitToR2(99, userPortBuf, 'image/jpeg');
  assert.ok(mirroredPort?.publicUrl?.startsWith('https://assets.example.com/companions/99/user_reference/'));
  const activeDate = dateMode.startDateSession(99, { activityType: 'dining', title: '一起吃面', scene: '面馆' });
  database.appendDateSessionPhoto(99, activeDate.id, 'couple_r2_demo.png');
  dateMode.saveDatePhotoPublicUrl(99, 'couple_r2_demo.png', 'https://assets.example.com/companions/99/dates/couple_r2_demo.png');
  const dateOverview = dateMode.getDateModeOverview(99);
  assert.equal(dateOverview.userPortraitPublicUrl, mirroredPort.publicUrl);
  assert.equal(
    dateOverview.activeSession?.photo_public_urls?.['couple_r2_demo.png'],
    'https://assets.example.com/companions/99/dates/couple_r2_demo.png',
  );
  assert.equal(dateMode.clearUserPortraitReference(99), true);
  assert.equal(dateMode.getUserPortraitPublicUrl(99), null);

  // ── 7. PoseWear 表情库 CRUD + mood 抽选防重复 + 提示词清洗 + IMAGE_MAX_REFS=8 ──
  const prevMaxRefs = process.env.IMAGE_MAX_REFS;
  delete process.env.IMAGE_MAX_REFS;
  assert.equal(library.getMaxImageRefs(), 8, '默认参考图上限应放宽至 8 张');
  process.env.IMAGE_MAX_REFS = '6';
  assert.equal(library.getMaxImageRefs(), 6, '应尊重环境变量 IMAGE_MAX_REFS');
  process.env.IMAGE_MAX_REFS = '99';
  assert.equal(library.getMaxImageRefs(), 16, 'IMAGE_MAX_REFS 应受安全上限 16 约束');
  if (prevMaxRefs === undefined) delete process.env.IMAGE_MAX_REFS;
  else process.env.IMAGE_MAX_REFS = prevMaxRefs;

  const dirtyExprPrompt = 'soft half-smile with rosy cheeks, slight blush, bright dewy skin and smirk';
  const cleanedExprPrompt = library.sanitizeExpressionPrompt(dirtyExprPrompt);
  assert.equal(/\bblush\b|rosy cheeks|half-smile|\bdewy\b|\bsmirk\b/i.test(cleanedExprPrompt), false, `表情清洗必须剔除腮红/假笑/油光词汇，实际: ${cleanedExprPrompt}`);

  const exprA = database.createCustomExpression({
    id: 'pw_expr_happy_001',
    emotion: '开心',
    emotionEn: 'happy',
    intensity: '含蓄',
    intensityEn: 'subtle',
    label: '浅笑',
    descZh: '轻轻的闭嘴微笑，脸颊微微抬起，眼睛放松',
    expressionPrompt: 'a soft closed-mouth smile with slightly lifted cheeks and relaxed eyes',
    imageRef: 'r2://presets/posewear/expressions/happy-001.webp',
    publicUrl: 'https://assets.example.com/presets/posewear/expressions/happy-001.webp',
    blendshapeCode: '02=35,03=35',
  });
  const exprB = database.upsertCustomExpression({
    id: 'pw_expr_happy_002',
    emotion: '开心',
    emotionEn: 'happy',
    intensity: '自然',
    intensityEn: 'natural',
    label: '露齿笑',
    descZh: '自然灿烂露齿笑，眼角微弯',
    expressionPrompt: 'bright open-mouth smile showing upper teeth with crinkled eyes',
    imageRef: 'r2://presets/posewear/expressions/happy-002.webp',
    publicUrl: 'https://assets.example.com/presets/posewear/expressions/happy-002.webp',
  });
  assert.equal(database.listCustomExpressions('开心').length, 2);
  assert.equal(database.getCustomExpressionById(exprA.id)?.label, '浅笑');
  const catalogWithExpr = library.getPoseAndOutfitCatalog();
  assert.equal(catalogWithExpr.expressions.length, 2, 'catalog.expressions 应返回已导入表情库');
  assert.ok(catalogWithExpr.expressions.every(e => e.previewUrl?.startsWith('https://assets.example.com/')), 'expressions 应返回有效 previewUrl');
  assert.ok(!JSON.stringify(catalogWithExpr).includes('用户'), '包含 expressions 后目录仍严禁出现禁用称谓');

  const picked1 = library.pickExpressionForMood('开心', 'phase4-expr-rot');
  const picked2 = library.pickExpressionForMood('开心', 'phase4-expr-rot');
  assert.ok(picked1 && picked2 && picked1.id !== picked2.id, '同角色连续两次按心情抽选表情不得重复');

  const exprBad = database.upsertCustomExpression({
    id: 'pw_expr_bad_auto',
    emotion: '搞怪',
    emotionEn: 'funny',
    intensity: '强烈',
    intensityEn: 'strong',
    label: '斗鸡眼',
    descZh: '夸张斗鸡眼',
    expressionPrompt: 'crossed eyes exaggerated face',
    imageRef: 'r2://presets/posewear/expressions/funny-bad.webp',
    publicUrl: 'https://assets.example.com/presets/posewear/expressions/funny-bad.webp',
  });
  for (let i = 0; i < 6; i++) {
    const pickedClean = library.pickExpressionForMood('开心', `clean-rot-${i}`);
    assert.ok(pickedClean && pickedClean.id !== exprBad.id, '自动抽选表情不得命中斗鸡眼等夸张排除项');
  }

  let capturedStylistPrompt = '';
  const pickedWithExpr = await stylist.decideSuQingOutfitAndPose(comp99, { occasion: '咖啡馆约会' }, {
    extractJson: async (promptText) => {
      capturedStylistPrompt = promptText;
      return JSON.stringify({
        source: 'wardrobe',
        wardrobe_ids: [ownedB.id],
        pose_id: 'mirror_peace',
        expression_id: exprA.id,
        stylist_note: '换上奶白开衫去喝拿铁，心情超级好～',
      });
    },
  });
  assert.ok(capturedStylistPrompt.includes('【表情库】'), '主理人决策 Prompt 必须注入 PoseWear 表情候选池');
  assert.equal(pickedWithExpr.expression?.id, exprA.id, '主理人自主搭配必须支持选中并透传 expression_id');
  assert.equal(stylist.getWardrobeStylistNote(99)?.expressionId, exprA.id, '搭配笔记应持久化选中的 expressionId');
  const ootdWithExpr = await wardrobe.handleInboundWardrobeTurn({
    companion: comp99,
    userText: '你今天穿了什么呀，发张照片看看',
    inboundImages: [],
    allowLlmIntent: false,
  });
  assert.equal(ootdWithExpr?.intent, 'today_ootd_photo');
  assert.equal(ootdWithExpr?.expressionId, exprA.id, '问答看今日穿搭照必须自动继承主理人搭配选定的 expressionId');

  assert.equal(database.deleteCustomExpression(exprB.id)?.id, exprB.id);
  assert.equal(database.deleteCustomExpression(exprBad.id)?.id, exprBad.id);
  assert.equal(database.listCustomExpressions().length, 1);

  assert.equal(stylist.isNaturalOotdPose({ id: 'pw_pose_full_single_P018', label: '站姿·双手叉腰', tag: '站姿', framingLabel: '全身标准', posePrompt: 'full body, solo, standing, hands on hips' }), true);
  assert.equal(stylist.isNaturalOotdPose({ id: 'mirror_peace', label: '对镜比耶', tag: '甜美', framingLabel: '对镜半身', shotMode: 'MIRROR_SELFIE', posePrompt: 'standing mirror selfie' }), true);
  for (const openSoloPose of [
    { id: 'pw_pose_full_single_P056', label: '仰卧·双腿垂直向上', tag: '躺卧', framingLabel: '全身标准', posePrompt: 'full body, lying on back, both legs straight up' },
    { id: 'pw_pose_full_sexy_P001', label: 'S形站姿·胯部侧顶', tag: '站姿', framingLabel: '全身性感', descZh: '全身·性感 · 站姿：S形站姿·胯部侧顶', posePrompt: 'full body, solo, sexy, S-curve standing pose, hip pushed out to the side' },
    { id: 'pw_pose_upper80v2_P026', label: '前倾挤胸', tag: '挤胸·乳沟', framingLabel: '上半身', shotMode: 'CLOSE_SELFIE', posePrompt: 'upper body, solo, leaning forward, squeezing chest together with arms' },
  ]) {
    assert.equal(stylist.isNaturalOotdPose(openSoloPose), true, `单人姿势 ${openSoloPose.label} 应对苏晴完全开放`);
  }
  assert.equal(stylist.isNaturalOotdPose({ id: 'pw_pose_pair60_P001', kind: 'couple', label: '面对面抱起对方一膝', tag: '立位', framingLabel: '双人互动', descZh: '双人互动 · 立位：面对面抱起对方一膝', posePrompt: 'two people, couple, facing each other' }), false, '双人合影姿势仍归属约会合影池');

  // ── 8. PoseWear 全量同步参数、R2 一键全量导入脚本与自主穿搭品类护栏 ──
  const syncMod = await import('./sync_posewear_r2.mjs');
  const importMod = await import('./import_r2_wardrobe_catalog.mjs');

  const defaultSyncOpts = syncMod.parseArgs([]);
  assert.equal(defaultSyncOpts.poses, 'all');
  assert.equal(defaultSyncOpts.costumes, 'all');
  assert.equal(defaultSyncOpts.expressions, 'all');
  assert.equal(defaultSyncOpts.sfwOnly, false);
  assert.equal(syncMod.parseArgs(['--sfw-only']).sfwOnly, true);

  const samplePoses = [
    { id: 'full_single_P001', line: '全身·标准', lineEn: 'full body, solo', cat: '站姿', zh: '自然站姿', en: 'standing', a: false, n: false, nsfw: false, angles: [{ zh: '正面', en: 'front' }] },
    { id: 'full_sexy_P001', line: '全身·性感', lineEn: 'full body, solo, sexy', cat: '站姿', zh: 'S形站姿', en: 'S-curve', a: true, n: false, nsfw: false, angles: [{ zh: '正面', en: 'front' }] },
    { id: 'pair60_P001', line: '双人互动', lineEn: 'two people, couple', cat: '立位', zh: '双人拥抱', en: 'hugging', a: true, n: false, nsfw: false, angles: [{ zh: '正面', en: 'front' }] },
    { id: 'bad_nsfw_1', line: '全身·标准', cat: '站姿', zh: '过滤项', en: 'x', a: false, n: false, nsfw: true, angles: [{ zh: '正面', en: 'front' }] },
  ];
  assert.equal(syncMod.filterPoses(samplePoses).length, 3, '默认全量应放行 a:true 并过滤 nsfw');
  assert.equal(syncMod.filterPoses(samplePoses, { sfwOnly: true }).length, 1, '--sfw-only 应保留旧版 SFW 过滤');
  const coupleRec = syncMod.buildPoseRecord(samplePoses[2], samplePoses[2].angles[0], { storageRef: 'r2://p/pair.webp', publicUrl: 'https://assets.example.com/p/pair.webp' });
  assert.equal(coupleRec.kind, 'couple');
  assert.equal(coupleRec.framingLabel, '双人互动');
  const sexyRec = syncMod.buildPoseRecord(samplePoses[1], samplePoses[1].angles[0], { storageRef: 'r2://p/sexy.webp', publicUrl: 'https://assets.example.com/p/sexy.webp' });
  assert.equal(sexyRec.kind, 'solo');
  assert.equal(sexyRec.framingLabel, '全身性感');

  const sampleCostumes = [
    { id: 'SPR-0001', cat: '春季', ti: '春装套装', zh: '春装', en: 'spring outfit', a: false, n: false, nsfw: false },
    { id: 'SWM-0001', cat: '泳装', ti: '蓝色泳衣', zh: '泳衣', en: 'swimsuit outfit, blue swimsuit', a: false, n: false, nsfw: false },
    { id: 'LNG-0105', cat: '内衣', ti: '藏青文胸 + 内裤', zh: '内衣套装', en: 'lingerie outfit, navy bra, briefs', a: true, n: false, nsfw: false },
    { id: 'SXY-0001', cat: '性感', ti: '缎面短裙', zh: '性感穿搭', en: 'sexy outfit, mini dress', a: true, n: false, nsfw: false },
  ];
  assert.equal(syncMod.filterCostumes(sampleCostumes).length, 4, '默认全量服装应包含 4 类');
  assert.equal(syncMod.filterCostumes(sampleCostumes, { sfwOnly: true }).length, 1, '--sfw-only 应仅保留日常四季/礼服');
  const swmRec = syncMod.buildCostumeRecord(sampleCostumes[1], { storageRef: 'r2://c/swm.webp', publicUrl: 'https://assets.example.com/c/swm.webp' });
  assert.equal(swmRec.slot, 'full_outfit');
  assert.equal(swmRec.category, '整套穿搭');
  const existingMap = syncMod.buildExistingAssetMap([{ imageRef: 'r2://presets/posewear/costumes/SPR-0001.webp', publicUrl: 'https://assets.example.com/presets/posewear/costumes/SPR-0001.webp' }]);
  assert.equal(existingMap.has('presets/posewear/costumes/SPR-0001.webp'), true);

  // 验证自主穿搭分类与全量开放权限（SWM->summer, LNG->home，全部服装品类对苏晴自主可选）
  const swmTax = database.inferWardrobeTaxonomy({ presetId: 'pw_cos_SWM-0001', slot: 'full_outfit', category: '整套穿搭', name: '蓝色泳衣 + 夹克', color: '泳装', visualPrompt: 'swimsuit outfit, blue swimsuit' });
  assert.equal(swmTax.seasonGroup, 'summer');
  assert.equal(swmTax.isFullOutfit, 1);
  const lngTax = database.inferWardrobeTaxonomy({ presetId: 'pw_cos_LNG-0105', slot: 'full_outfit', category: '整套穿搭', name: '藏青色文胸 + 内裤', color: '内衣', visualPrompt: 'lingerie outfit, navy bra' });
  assert.equal(lngTax.occasion, 'home');
  assert.equal(lngTax.isFullOutfit, 1);

  assert.equal(stylist.isAutoStylistExcludedGarment({ id: 'pw_cos_LNG-0105', color: '内衣' }), false);
  assert.equal(stylist.isAutoStylistExcludedGarment({ id: 'pw_cos_SXY-0001', color: '性感' }), false);
  assert.equal(stylist.isAutoStylistExcludedGarment({ id: 'pw_cos_SWM-0001', color: '泳装' }), false);
  assert.equal(stylist.isGarmentSuitableForWeather({ id: 'pw_cos_LNG-0105', slot: 'full_outfit', name: '藏青色文胸 + 内裤', color: '内衣', visualPrompt: 'lingerie outfit' }, { occasion: '日常穿搭' }), true);
  assert.equal(stylist.isGarmentSuitableForWeather({ id: 'pw_cos_SXY-0001', slot: 'full_outfit', name: '短款连衣裙', color: '性感', visualPrompt: 'sexy outfit, mini dress' }, { occasion: '日常穿搭' }), true);
  assert.equal(stylist.isGarmentSuitableForWeather({ id: 'pw_cos_SWM-0001', slot: 'full_outfit', name: '蓝色泳衣 + 夹克', color: '泳装', visualPrompt: 'swimsuit outfit, blue swimsuit' }, { occasion: '日常穿搭', season: '夏季' }), true);

  // 验证 import_r2_wardrobe_catalog.mjs 默认恢复三张 PoseWear 表且排除旧 fs_/pv_
  const defaultImportArgs = importMod.parseArgs([]);
  assert.deepEqual(defaultImportArgs.sources, ['posewear_costumes', 'posewear_poses', 'posewear_expressions']);
  assert.deepEqual(importMod.parseArgs(['--source', 'posewear']).sources, ['posewear_costumes']);
  assert.equal(importMod.parseArgs(['--source', 'all']).sources.length, 5);

  const mockCatalogServer = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/catalog/posewear_costumes.json') {
      res.end(JSON.stringify({
        items: [
          { id: 'pw_cos_SPR-9001', slot: 'outerwear', category: '外套', name: '春季测试套装', color: '春季', styleTags: ['春季'], descZh: '春季穿搭', visualPrompt: 'spring outfit, cardigan', swatch: '#EEF4FF', imageRef: 'r2://presets/posewear/costumes/SPR-9001.webp' },
          { id: 'pw_cos_LNG-9002', slot: 'full_outfit', category: '整套穿搭', name: '测试内衣款', color: '内衣', styleTags: ['内衣'], descZh: '内衣', visualPrompt: 'lingerie outfit', swatch: '#2A3B5C', imageRef: 'r2://presets/posewear/costumes/LNG-9002.webp' },
        ],
      }));
      return;
    }
    if (req.url === '/catalog/posewear_poses.json') {
      res.end(JSON.stringify({
        items: [
          { id: 'pw_pose_solo_9001', kind: 'solo', label: '测试单人站姿', tag: '站姿', framingLabel: '全身标准', descZh: '单人测试', shotMode: 'FULL_BODY_MIRROR', posePrompt: 'full body, solo, standing', expressionPrompt: '', imageRef: 'r2://presets/posewear/poses/solo_9001.webp' },
          { id: 'pw_pose_pair60_9001', kind: 'couple', label: '测试双人互动', tag: '立位', framingLabel: '双人互动', descZh: '双人测试', shotMode: 'FULL_BODY_MIRROR', posePrompt: 'two people, couple', expressionPrompt: '', imageRef: 'r2://presets/posewear/poses/pair_9001.webp' },
        ],
      }));
      return;
    }
    if (req.url === '/catalog/posewear_expressions.json') {
      res.end(JSON.stringify({
        items: [
          { id: 'pw_expr_9001', emotion: '开心', emotionEn: 'happy', intensity: '自然', intensityEn: 'natural', label: '开心测试', descZh: '测试表情', expressionPrompt: 'bright happy smile', imageRef: 'r2://presets/posewear/expressions/expr_9001.webp' },
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise(resolve => mockCatalogServer.listen(0, '127.0.0.1', resolve));
  try {
    const catBaseUrl = `http://127.0.0.1:${mockCatalogServer.address().port}`;
    const imp1 = await importMod.importR2WardrobeCatalogs({ baseUrl: catBaseUrl });
    assert.equal(imp1.writtenPresets, 2);
    assert.equal(imp1.writtenPoses, 2);
    assert.equal(imp1.writtenExpressions, 1);
    assert.deepEqual(imp1.posesByKind, { solo: 1, couple: 1 });
    const importedPreset = database.getCustomOutfitPresetById('pw_cos_SPR-9001');
    assert.equal(importedPreset?.slot, 'full_outfit', 'PoseWear 服装导入应统一归类为 full_outfit');
    assert.equal(importedPreset?.publicUrl, `${catBaseUrl}/presets/posewear/costumes/SPR-9001.webp`);
    assert.equal(database.getCustomPoseById('pw_pose_pair60_9001')?.kind, 'couple');
    assert.equal(database.getCustomExpressionById('pw_expr_9001')?.emotion, '开心');
    const imp2 = await importMod.importR2WardrobeCatalogs({ baseUrl: catBaseUrl });
    assert.equal(imp2.written, 5, '重复执行 R2 目录导入应幂等无冲突');
  } finally {
    mockCatalogServer.close();
  }

  // ── 5) >200 上限解除、PoseWear 批量授予幂等、R2 按需拉图试穿 & UI 结构断言 ─────
  db.prepare("INSERT INTO companions (id, user_id, bot_id, name, current_mood) VALUES (199, 199, 'bot199', '苏晴试穿测试', '开心')").run();
  for (let idx = 1; idx <= 215; idx += 1) {
    database.createWardrobeItem({
      companionId: 199,
      slot: 'full_outfit',
      category: '整套穿搭',
      name: `测试套装-${idx}`,
      visualPrompt: `test outfit ${idx}`,
      status: 'owned',
    });
  }
  const bulkItems = database.listWardrobeItems(199, { limit: 250 });
  assert.equal(bulkItems.length, 215, 'listWardrobeItems 应支持返回超过 200 件（最大 2000）');

  database.createCustomOutfitPreset({
    id: 'pw_cos_SUM-9002',
    slot: 'full_outfit',
    category: '整套穿搭',
    name: '夏日清新白裙',
    color: '白',
    material: '棉麻',
    styleTags: ['夏', '日常'],
    visualPrompt: 'summer fresh white sundress',
    emoji: '👗',
    swatch: '#FFFFFF',
    imageRef: 'r2://presets/posewear/costumes/SUM-9002.webp',
    publicUrl: 'https://assets.example.com/presets/posewear/costumes/SUM-9002.webp',
  });
  database.createWardrobeItem({
    companionId: 199,
    slot: 'full_outfit',
    category: '整套穿搭',
    name: '夏日清新白裙',
    presetId: 'pw_cos_SUM-9002',
    visualPrompt: 'summer fresh white sundress',
    status: 'wearing',
    isFullOutfit: true,
    seasonGroup: 'summer',
    occasion: 'daily',
  });

  const grant1 = importMod.grantPosewearPresetsToCompanion(199);
  assert.equal(grant1.inserted, 2, '首次授予应补齐未入柜的 PoseWear 套装');
  assert.equal(grant1.skippedExisting, 1, '已存在于衣橱的 preset_id 应自动跳过');
  const grant2 = importMod.grantPosewearPresetsToCompanion(199);
  assert.equal(grant2.inserted, 0, '重复执行授予应保持幂等（inserted=0）');
  assert.equal(grant2.skippedExisting, 3);

  const checkAfterGrant = database.listWardrobeItems(199, { limit: 250 });
  const keptWearing = checkAfterGrant.find(it => it.preset_id === 'pw_cos_SUM-9002');
  const newlyGranted = checkAfterGrant.find(it => it.preset_id === 'pw_cos_SPR-9001');
  assert.equal(keptWearing?.status, 'wearing', '重复授予不能覆盖原有 wearing 状态');
  assert.equal(newlyGranted?.status, 'owned');
  assert.equal(newlyGranted?.is_full_outfit, true);
  assert.ok(newlyGranted?.source_public_url?.includes('SPR-9001.webp'), '授予单品应携带 source_public_url');

  const onDemandGarmentBytes = Buffer.alloc(256, 7);
  const storedGarment = await storage.storeAssetBuffer('presets/posewear/costumes/on_demand_9003.png', onDemandGarmentBytes, {
    contentType: 'image/png',
  });
  database.createCustomOutfitPreset({
    id: 'pw_cos_AUT-9003',
    slot: 'full_outfit',
    category: '整套穿搭',
    name: '秋日焦糖风衣套装',
    color: '棕',
    material: '风衣面料',
    styleTags: ['秋', '日常'],
    visualPrompt: 'autumn caramel trench coat set',
    emoji: '🧥',
    swatch: '#8B5E3C',
    imageRef: storedGarment.imageRef,
    publicUrl: storedGarment.publicUrl,
  });
  const onDemandItem = database.createWardrobeItem({
    companionId: 99,
    slot: 'full_outfit',
    category: '整套穿搭',
    name: '秋日焦糖风衣套装',
    presetId: 'pw_cos_AUT-9003',
    visualPrompt: 'autumn caramel trench coat set',
    sourceImagePath: null,
    sourcePublicUrl: storedGarment.publicUrl,
    status: 'owned',
    isFullOutfit: true,
    seasonGroup: 'autumn',
    occasion: 'daily',
  });
  let onDemandRefs = [];
  const tryonOnDemandRes = await wardrobe.generateOutfitTryonImage(
    { id: 99, name: '苏晴', current_mood: '开心' },
    [onDemandItem],
    { autoExpression: false },
    {
      visualRoot: join(tmpDir, 'visual_ondemand'),
      generateImage: async (_prompt, opts) => {
        const ref = opts?.referenceImage;
        onDemandRefs = Array.isArray(ref) ? ref : (ref ? [ref] : []);
        return 'data:image/png;base64,' + Buffer.alloc(256, 3).toString('base64');
      },
    },
  );
  assert.ok(tryonOnDemandRes?.item || tryonOnDemandRes?.tryon_image_path, 'R2 按需试穿应成功返回结果');
  const expectedGarmentDataUrl = 'data:image/png;base64,' + onDemandGarmentBytes.toString('base64');
  assert.ok(onDemandRefs.includes(expectedGarmentDataUrl), 'source_image_path 为空时应按需从 R2 preset 读取服饰参考图');

  // ── 6) P2-02 回归：私有 R2 预设图兜底 & 重复授予回填缺失 public_url（保留在穿状态与自有本地图） ──
  const privGarmentBytes = Buffer.alloc(160, 9);
  const storedPriv = await storage.storeAssetBuffer('presets/posewear/costumes/PRIV-9004.png', privGarmentBytes, {
    contentType: 'image/png',
  });
  database.createCustomOutfitPreset({
    id: 'pw_cos_PRIV-9004',
    slot: 'full_outfit',
    category: '整套穿搭',
    name: '私有R2待补链套装',
    color: '黑',
    material: '丝绒',
    styleTags: ['秋', '日常'],
    visualPrompt: 'velvet dress set',
    emoji: '👗',
    swatch: '#1F1F26',
    imageRef: storedPriv.imageRef,
    publicUrl: null,
  });
  database.createCustomOutfitPreset({
    id: 'pw_cos_PRIV-9005',
    slot: 'full_outfit',
    category: '整套穿搭',
    name: '本地实拍自有套装',
    color: '米白',
    material: '羊绒',
    styleTags: ['冬', '日常'],
    visualPrompt: 'cashmere knit set',
    emoji: '🧶',
    swatch: '#F5EFE6',
    imageRef: storedPriv.imageRef,
    publicUrl: null,
  });
  const countBeforePrivGrant = database.listWardrobeItems(199, { limit: 250 }).length;
  const grantPriv1 = importMod.grantPosewearPresetsToCompanion(199);
  assert.equal(grantPriv1.inserted, 3);
  assert.equal(grantPriv1.backfilledUrls, 0);

  const itemsAfterPriv = database.listWardrobeItems(199, { limit: 250 });
  const privGrantedItem = itemsAfterPriv.find(it => it.preset_id === 'pw_cos_PRIV-9004');
  assert.equal(privGrantedItem?.source_public_url, null);
  db.prepare("UPDATE companion_wardrobe SET status = 'wearing' WHERE id = ?").run(privGrantedItem.id);

  // 为 9005 设置自有本地图且无公网图，验证后续补链不覆盖自有单品
  const privOwnedItem = itemsAfterPriv.find(it => it.preset_id === 'pw_cos_PRIV-9005');
  db.prepare('UPDATE companion_wardrobe SET source_image_path = ?, source_public_url = NULL WHERE id = ?').run('/custom/user-owned.jpg', privOwnedItem.id);

  const fallbackAsset = await wardrobe.resolveWardrobePresetFallbackAsset(database.getWardrobeItem(199, privGrantedItem.id));
  assert.ok(fallbackAsset?.buffer && Buffer.compare(fallbackAsset.buffer, privGarmentBytes) === 0, '缺失公网地址与本地图时应能通过 preset_id 兜底读取私有 R2 原图');

  db.prepare('UPDATE custom_outfit_presets SET public_url = ? WHERE id = ?').run('https://assets.example.com/presets/posewear/costumes/PRIV-9004.png', 'pw_cos_PRIV-9004');
  db.prepare('UPDATE custom_outfit_presets SET public_url = ? WHERE id = ?').run('https://assets.example.com/presets/posewear/costumes/PRIV-9005.png', 'pw_cos_PRIV-9005');

  const grantBackfill = importMod.grantPosewearPresetsToCompanion(199);
  assert.equal(grantBackfill.inserted, 0, '回填模式下不应新增重复衣橱行数');
  assert.equal(grantBackfill.backfilledUrls, 1, '仅回填无本地图且无公网图的既有关联单品');

  const itemsAfterBackfill = database.listWardrobeItems(199, { limit: 250 });
  assert.equal(itemsAfterBackfill.length, countBeforePrivGrant + 3, '总条数应保持不变');
  const backfilled9004 = itemsAfterBackfill.find(it => it.preset_id === 'pw_cos_PRIV-9004');
  const untouched9005 = itemsAfterBackfill.find(it => it.preset_id === 'pw_cos_PRIV-9005');
  assert.equal(backfilled9004?.source_public_url, 'https://assets.example.com/presets/posewear/costumes/PRIV-9004.png');
  assert.equal(backfilled9004?.status, 'wearing', '回填 URL 不得重置已有 wearing 状态');
  assert.equal(untouched9005?.source_image_path, '/custom/user-owned.jpg', '不得覆盖已有自有本地图');
  assert.equal(untouched9005?.source_public_url, null);

  const grantBackfillAgain = importMod.grantPosewearPresetsToCompanion(199);
  assert.equal(grantBackfillAgain.inserted, 0);
  assert.equal(grantBackfillAgain.backfilledUrls, 0);

  const { readFileSync } = await import('node:fs');
  const wardrobeHtmlStr = readFileSync(join(process.cwd(), 'public/app/wardrobe.html'), 'utf8');
  const wardrobeJsStr = readFileSync(join(process.cwd(), 'public/app/wardrobe.js'), 'utf8');
  const dashboardHtmlStr = readFileSync(join(process.cwd(), 'public/app/dashboard.html'), 'utf8');
  const dashboardJsStr = readFileSync(join(process.cwd(), 'public/app/dashboard.js'), 'utf8');
  const apiJsStr = readFileSync(join(process.cwd(), 'src/api.mjs'), 'utf8');
  assert.ok(apiJsStr.includes('resolveWardrobePresetFallbackAsset'), 'api.mjs 图片接口应接通 preset_id R2 兜底');
  assert.ok(wardrobeJsStr.includes('it.preset_id') && dashboardJsStr.includes('it.preset_id'), '衣橱前端图片 URL 解析应支持 preset_id 兜底');
  for (const marker of ['fitting-pose-grid', 'fitting-expr-grid', 'item-edit-modal']) {
    assert.ok(wardrobeHtmlStr.includes(marker), `wardrobe.html 缺少重构元素: ${marker}`);
  }
  for (const marker of ['asset-gallery-modal', 'wardrobe-cabinet-search', 'wardrobe-preset-search', 'btn-open-solo-pose-gallery', 'btn-open-expr-gallery', 'btn-open-couple-pose-gallery']) {
    assert.ok(dashboardHtmlStr.includes(marker), `dashboard.html 缺少画廊/搜索元素: ${marker}`);
  }
  assert.equal(wardrobeHtmlStr.includes('\u7528\u6237'), false, 'wardrobe.html 不得包含禁用字样');
  assert.equal(dashboardHtmlStr.includes('\u7528\u6237'), false, 'dashboard.html 不得包含禁用字样');

  console.log('✅ phase4_assets_check passed (R2 SigV4, custom catalog, garment extractor, pose-ref, expression-ref, natural OOTD pose filter, full PoseWear sync/import, 200+ grant/on-demand R2 & UI checks all green)');
} finally {
  s3Server?.close();
  db?.close();
  rmSync(tmpDir, { recursive: true, force: true });
}
