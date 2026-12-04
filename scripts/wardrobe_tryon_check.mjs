/**
 * 数字衣橱与发图送礼试穿自动化回归测试（纯离线零外部网络）。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'suqing-wardrobe-check-'));
process.env.DB_PATH = join(tmpDir, 'test.db');
process.env.LOG_DIR = join(tmpDir, 'logs');
process.env.LOG_LEVEL = 'error';
process.env.PHOTO_VISUAL_IDENTITY_DIR = join(tmpDir, 'visuals');

let db;
let server;
try {
  const database = await import('../src/db.mjs');
  const wardrobe = await import('../src/wardrobe.mjs');
  const { buildSystemPrompt } = await import('../src/companion.mjs');
  const { buildGroundedReplyPrompt } = await import('../src/reply_prompt.mjs');
  const { customImage } = await import('../src/providers/custom.mjs');

  db = database.getDb();
  db.pragma('foreign_keys = OFF');
  db.prepare("INSERT INTO users (id, wechat_user_id) VALUES (1, 'wxu_w1')").run();
  db.prepare("INSERT INTO companions (id, user_id, bot_id, name, clothing_style) VALUES (1, 1, 'bot1', '苏晴', '学生装')").run();
  const companion = database.getCompanionById(1);

  // ── 1. 意图识别 ─────────────────────────────────────────────────────────────
  assert.equal(wardrobe.detectGiftOrTryonIntent('给小晴买的新裙子，试试看', { hasInboundImage: true }).kind, 'tryon_now');
  assert.equal(wardrobe.detectGiftOrTryonIntent('刚给你下单了这双小白鞋，等快递到', { hasInboundImage: true }).kind, 'order_delivery');
  assert.equal(wardrobe.detectGiftOrTryonIntent('送你的奶白色腋下包', { hasInboundImage: true }).kind, 'gift_instant');
  assert.equal(wardrobe.detectGiftOrTryonIntent('今天下雨好冷啊', { hasInboundImage: true }).kind, null);
  assert.equal(wardrobe.detectGiftOrTryonIntent('明天穿我上次送的白色短靴吧', { hasInboundImage: false }).kind, 'wear_request');

  // ── 2. 槽位唯一性 & 穿戴计数 ────────────────────────────────────────────────
  const coat1 = database.createWardrobeItem({
    companionId: 1, slot: 'outerwear', category: '外套', name: '奶白色针织开衫',
    color: '奶白色', visualPrompt: 'cream knit cardigan with pearl buttons', status: 'wearing',
  });
  assert.equal(coat1.status, 'wearing');
  assert.equal(coat1.wear_count, 1);

  const coat2 = database.createWardrobeItem({
    companionId: 1, slot: 'outerwear', category: '外套', name: '驼色毛呢大衣',
    color: '驼色', visualPrompt: 'camel wool coat', status: 'wearing',
  });
  assert.equal(database.getWardrobeItem(1, coat1.id).status, 'owned', '同槽位新穿单品必须将旧 wearing 降级为 owned');
  assert.equal(coat2.status, 'wearing');

  const bag = database.createWardrobeItem({
    companionId: 1, slot: 'bag', category: '包包', name: '黑色链条腋下包',
    color: '黑色', visualPrompt: 'black quilted leather shoulder bag with gold chain', status: 'wearing',
  });
  assert.equal(database.getWardrobeItem(1, coat2.id).status, 'wearing', '不同槽位互不影响');
  assert.equal(bag.status, 'wearing');

  // ── 3. ≤80 token Prompt 注入（legacy + grounded 双链路，零“用户”字眼） ───────
  const block = wardrobe.buildWardrobePromptBlock(1);
  assert.ok(block.includes('【你的数字衣橱】'));
  assert.ok(block.includes('驼色毛呢大衣') && block.includes('黑色链条腋下包'));
  assert.ok(block.includes('奶白色针织开衫'), '珍藏衣橱应展示已收纳单品');
  assert.ok(!block.includes('用户'), '严守 user_wording_guard 红线');
  assert.ok(block.length <= 240, '衣橱注入块必须精简受控');

  const legacyPrompt = buildSystemPrompt(companion, { wardrobeHint: block });
  assert.ok(legacyPrompt.includes('驼色毛呢大衣'));
  const groundedPrompt = buildGroundedReplyPrompt(companion, {
    context: { state: { activity: { localTime: '2026-11-28 15:00', period: '下午', scheduled: null, scene: null } }, facts: [], events: [] },
    wardrobeHint: block,
  });
  assert.ok(groundedPrompt.includes('黑色链条腋下包'));

  // ── 4. 按品类自动机位路由 ────────────────────────────────────────────────────
  const shoePlan = wardrobe.buildTryonPhotoPlan({ slot: 'shoes', category: '鞋子', name: '白色短靴', visual_prompt: 'white ankle boots', source_image_path: '/tmp/x.jpg' });
  assert.equal(shoePlan.shotMode, 'FULL_BODY_LOW_MIRROR');
  assert.equal(shoePlan.aspect, '3:4');
  assert.deepEqual(shoePlan.extraReferenceImagePaths, ['/tmp/x.jpg']);

  const bagPlan = wardrobe.buildTryonPhotoPlan({ slot: 'bag', category: '包包', name: '黑色腋下包', visual_prompt: 'black bag' });
  assert.equal(bagPlan.shotMode, 'SIDE_CARRY_HALF_BODY');

  const accPlan = wardrobe.buildTryonPhotoPlan({ slot: 'accessory', category: '配饰', name: '珍珠耳钉', visual_prompt: 'pearl stud earrings' });
  assert.equal(accPlan.shotMode, 'CLOSE_SELFIE');

  // ── 5. 微信入站发图送礼/试穿/下单 + 文本点名换装闭环 ──────────────────────────
  const fakeImgBuf = Buffer.alloc(256, 0xab);
  const mockRecognize = async () => JSON.stringify({
    is_fashion_item: true,
    slot: 'shoes',
    category: '鞋子',
    name: '米白色厚底小白鞋',
    color: '米白色',
    material: '帆布',
    style_tags: ['百搭', '校园'],
    visual_prompt: 'off-white platform canvas sneakers with clean rubber sole',
    reaction_detail: '厚底显得很轻盈百搭',
  });

  const tryonOut = await wardrobe.handleInboundWardrobeTurn({
    companion,
    userText: '[他发了一张图片]\n给小晴买这双鞋试试看',
    inboundImages: [{ buffer: fakeImgBuf, mime: 'image/jpeg' }],
    recognize: mockRecognize,
    visualRoot: process.env.PHOTO_VISUAL_IDENTITY_DIR,
  });
  assert.equal(tryonOut.intent, 'tryon_now');
  assert.equal(tryonOut.shouldSendTryonPhoto, true);
  assert.equal(tryonOut.item.status, 'tryon_only');
  assert.ok(tryonOut.item.source_image_path && existsSync(tryonOut.item.source_image_path), '商品原图已安全落盘');

  const orderOut = await wardrobe.handleInboundWardrobeTurn({
    companion,
    userText: '刚给你下单了这双鞋，等快递到',
    inboundImages: [{ buffer: fakeImgBuf, mime: 'image/jpeg' }],
    recognize: mockRecognize,
    visualRoot: process.env.PHOTO_VISUAL_IDENTITY_DIR,
  });
  assert.equal(orderOut.intent, 'order_delivery');
  assert.equal(orderOut.shouldSendTryonPhoto, false);
  assert.equal(orderOut.item.status, 'in_transit');
  assert.ok(orderOut.item.eta_at, '下单等快递必须生成预计到达时间');

  // ── 6. 快递到期自动拆箱巡检 ──────────────────────────────────────────────────
  database.updateWardrobeItem(1, orderOut.item.id, { etaAt: '2026-11-28 00:00:00' });
  const deliveryRes = await wardrobe.runWardrobeDeliveryTick(new Date('2026-11-28T09:00:00Z'));
  assert.equal(deliveryRes.delivered, 1, '到期包裹应自动签收并转为 wearing');
  assert.equal(database.getWardrobeItem(1, orderOut.item.id).status, 'wearing');

  // 文本点名换穿
  const wearOut = await wardrobe.handleInboundWardrobeTurn({
    companion,
    userText: '明天穿我送的奶白色针织开衫给我看看',
    inboundImages: [],
  });
  assert.equal(wearOut.intent, 'wear_request');
  assert.equal(wearOut.item.id, coat1.id);
  assert.equal(wearOut.shouldSendTryonPhoto, true);
  assert.equal(database.getWardrobeItem(1, coat1.id).status, 'wearing');

  // ── 7. customImage 多图 /images/edits 协议 & fail-open 降级 /images/generations ─
  const hits = [];
  let editMode = 'ok';
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      hits.push({ url: req.url, contentType: req.headers['content-type'] || '', hasMultiImage: body.includes('name="image[]"') });
      if (req.url.endsWith('/images/edits') && editMode === '404') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not supported' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ url: req.url.endsWith('/images/edits') ? 'https://example.com/edited.png' : 'https://example.com/gen.png' }] }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  process.env.IMAGE_PROVIDER = 'custom';
  process.env.IMAGE_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.IMAGE_API_KEY = 'test-key';
  process.env.IMAGE_MODEL = 'gpt-image-2';
  const tinyPngDataUrl = 'data:image/png;base64,' + Buffer.alloc(80, 1).toString('base64');

  const editedUrl = await customImage('try on coat', '768x1024', [tinyPngDataUrl, tinyPngDataUrl]);
  assert.equal(editedUrl, 'https://example.com/edited.png');
  assert.equal(hits.at(-1).url, '/v1/images/edits');
  assert.equal(hits.at(-1).hasMultiImage, true, '多图参考应使用 image[] multipart 字段');

  editMode = '404';
  const fallbackUrl = await customImage('try on coat', '768x1024', [tinyPngDataUrl, tinyPngDataUrl]);
  assert.equal(fallbackUrl, 'https://example.com/gen.png', '/images/edits 404 时必须 fail-open 降级 /images/generations');
  assert.equal(hits.at(-1).url, '/v1/images/generations');

  // ── 8. 高保真锁脸 Prompt + 单部位局部换装 + 多部位叠穿合拍 ───────────────────
  const singlePrompt = wardrobe.buildLayeredTryonPrompt({
    items: [coat1],
    hasFaceRef: true,
    imageBindings: [{ imageIndex: 2, item: coat1 }],
    singlePartPreserveRest: true,
  });
  assert.ok(singlePrompt.prompt.includes('IDENTITY LOCK') && singlePrompt.prompt.includes('Image 1'), '单品试穿必须把 Image 1 锁为唯一人物事实源');
  assert.ok(singlePrompt.prompt.includes('SINGLE-PART SWAP RULE'), '单部位换装应保留其余部位协调穿搭');
  assert.ok(!singlePrompt.prompt.includes('soft round full cheeks'), '有人物定妆参考图时绝不能注入通用脸部文本覆盖真实长相');

  const topLayer = database.createWardrobeItem({
    companionId: 1, slot: 'top', category: '上衣', name: '白衬衫内搭',
    color: '白色', visualPrompt: 'crisp white collared shirt', status: 'wearing',
  });
  const bagLayer = database.createWardrobeItem({
    companionId: 1, slot: 'bag', category: '包包', name: '黑色腋下包',
    color: '黑色', visualPrompt: 'black leather shoulder bag', status: 'wearing',
  });
  // 不同槽位（outerwear + top + bag）同时 wearing，不互相覆盖
  const wearingAll = database.listWardrobeItems(1, { status: 'wearing' });
  assert.ok(wearingAll.some(i => i.id === coat1.id) && wearingAll.some(i => i.id === topLayer.id) && wearingAll.some(i => i.id === bagLayer.id), '不同部位应支持同时穿戴叠穿');

  const layeredPrompt = wardrobe.buildLayeredTryonPrompt({
    items: [topLayer, coat1, bagLayer],
    hasFaceRef: true,
    imageBindings: [
      { imageIndex: 2, item: topLayer },
      { imageIndex: 3, item: coat1 },
      { imageIndex: 4, item: bagLayer },
    ],
    singlePartPreserveRest: false,
  });
  assert.ok(layeredPrompt.prompt.includes('LAYERING RULE'), '多件叠穿必须包含叠穿层次约束');
  assert.ok(layeredPrompt.prompt.includes('Image 2') && layeredPrompt.prompt.includes('Image 3') && layeredPrompt.prompt.includes('Image 4'), '多件叠穿应逐一编号绑定参考图');

  // 脱下（unwear）单个部位，保留其他部位继续穿着
  database.updateWardrobeItem(1, bagLayer.id, { status: 'owned' });
  const afterUnwear = database.listWardrobeItems(1, { status: 'wearing' });
  assert.ok(!afterUnwear.some(i => i.id === bagLayer.id) && afterUnwear.some(i => i.id === topLayer.id) && afterUnwear.some(i => i.id === coat1.id), '脱下单部位不应影响其他在穿部位');

  // ── 9. Phase 4-A：姿势库（10 单人 + 6 双人）与精选服装灵感预设库（12 件跨 6 槽位） ──
  const catalogLib = await import('../src/pose_outfit_library.mjs');
  const catalog = catalogLib.getPoseAndOutfitCatalog();
  assert.equal(catalog.soloPoses.length, 10, '应内置 10 款单人试穿姿势');
  assert.equal(catalog.couplePoses.length, 6, '应内置 6 款双人约会合影姿势');
  assert.equal(catalog.outfitPresets.length, 12, '应内置 12 款精选服装灵感预设');
  for (const p of [...catalog.soloPoses, ...catalog.couplePoses]) {
    assert.ok(p.framingLabel && p.descZh, `姿势 ${p.id} 必须提供景别标签与中文动作预览说明`);
  }
  for (const item of catalog.outfitPresets) {
    assert.ok(item.descZh && item.swatch, `服装预设 ${item.id} 必须提供中文款式说明与色块预览`);
  }
  const coveredSlots = new Set(catalog.outfitPresets.map(p => p.slot));
  for (const s of ['top', 'outerwear', 'bottom_or_dress', 'shoes', 'bag', 'accessory']) {
    assert.ok(coveredSlots.has(s), `精选服装预设库必须覆盖槽位 ${s}`);
  }
  assert.ok(!JSON.stringify(catalog).includes('用户'), '姿势库与服装预设库严禁出现禁用称谓');

  const posePrompt = wardrobe.buildLayeredTryonPrompt({
    items: [topLayer, coat1],
    hasFaceRef: true,
    poseId: 'pocket_cool',
    singlePartPreserveRest: false,
  });
  const pocketPose = catalogLib.getPoseById('pocket_cool', 'solo');
  assert.equal(posePrompt.shotMode, pocketPose.shotMode, '指定 pose_id 后应采纳对应机位 shotMode');
  assert.ok(posePrompt.prompt.includes(pocketPose.posePrompt), '指定 pose_id 必须将对应姿势动作注入 Prompt');
  assert.ok(posePrompt.prompt.includes(pocketPose.expressionPrompt), '指定 pose_id 必须将对应表情注入 Prompt');

  const presetDef = catalogLib.getOutfitPresetById('preset_camel_coat');
  assert.ok(presetDef && presetDef.slot === 'outerwear');
  const presetItem = database.createWardrobeItem({
    companionId: 1,
    slot: presetDef.slot,
    category: presetDef.category,
    name: presetDef.name,
    color: presetDef.color,
    material: presetDef.material,
    styleTags: presetDef.styleTags,
    visualPrompt: presetDef.visualPrompt,
    giftedBy: 'preset',
    giftedNote: '精选服装灵感库一键加入',
    status: 'wearing',
  });
  assert.equal(presetItem.name, presetDef.name);
  assert.equal(database.getWardrobeItem(1, presetItem.id).status, 'wearing', '预设服装一键穿上应正常落库并生效');
  assert.equal(database.getWardrobeItem(1, topLayer.id).status, 'wearing', '穿上外套预设不应覆盖其他在穿部位');

  // 整套穿搭换装：replaceAllWearing=true 应自动脱下之前所有在穿单品，并生成 FULL OUTFIT TRANSFER Prompt
  const fullOutfitItem = database.createWardrobeItem({
    companionId: 1,
    slot: 'outerwear',
    category: '外套',
    name: '大衣 + 荷叶边针织牛仔短裙',
    visualPrompt: 'spring outfit, ivory frill knit denim mini skirt, coat, socks, white sneakers',
    giftedBy: 'user',
    giftedNote: '精选服装库 · 整套穿搭 · 大衣 + 荷叶边针织牛仔短裙',
    status: 'wearing',
    replaceAllWearing: true,
  });
  assert.equal(database.getWardrobeItem(1, fullOutfitItem.id).status, 'wearing');
  assert.equal(database.getWardrobeItem(1, presetItem.id).status, 'owned', '整套换装应自动脱下旧外套');
  assert.equal(database.getWardrobeItem(1, topLayer.id).status, 'owned', '整套换装应自动脱下旧上衣');
  const fullPrompt = wardrobe.buildLayeredTryonPrompt({
    items: [fullOutfitItem],
    hasFaceRef: true,
    imageBindings: [{ imageIndex: 2, item: fullOutfitItem }],
    singlePartPreserveRest: true,
  });
  assert.ok(fullPrompt.prompt.includes('FULL OUTFIT TRANSFER RULE'), '整套穿搭应使用整套迁移规则而非单部位替换');

  // ── 10. 微信先文后图送礼（“给你买了一套新衣服，等拿到了看看合不合身”）在途入库 + 多件整套拆解 + 去人物去背 + 拆箱穿自动脱下旧连衣裙 ──
  const mergedGiftText = '给你买了一套新衣服，等拿到了看看合不合身 \n[他发了一张图片，内容：浅蓝白拼色棒球服、灰粉百褶短裙和过膝袜]';
  assert.equal(
    wardrobe.detectGiftOrTryonIntent(mergedGiftText, { hasInboundImage: true }).kind,
    'order_delivery',
    '先文后图合并后的「等拿到了看看合不合身」必须命中 order_delivery 在途快递分支',
  );
  // 先穿一件红丝绒短款连衣裙，模拟用户截图里的旧穿搭
  const oldDress = database.createWardrobeItem({
    companionId: 1,
    slot: 'bottom_or_dress',
    category: '裙子',
    name: '短款连衣裙',
    visualPrompt: 'red velvet mini dress',
    status: 'wearing',
    replaceAllWearing: true,
  });
  assert.equal(database.getWardrobeItem(1, oldDress.id).status, 'wearing');

  let flatlayCalled = false;
  const fakeFlatlayBuf = Buffer.alloc(320, 9);
  const inTransitRes = await wardrobe.handleInboundWardrobeTurn({
    companion: database.getCompanionById(1),
    userText: mergedGiftText,
    inboundImages: [{ buffer: Buffer.alloc(256, 5), mime: 'image/jpeg' }],
    visualRoot: join(tmpDir, 'visuals'),
    extractFlatlay: async (_buf, _mime, spec) => {
      flatlayCalled = true;
      assert.equal(spec.isFullOutfit, true, '整套送礼必须以 isFullOutfit=true 走整套去人物去背平铺提取');
      return { buffer: fakeFlatlayBuf, contentType: 'image/png' };
    },
    recognize: async () => JSON.stringify({
      is_fashion_item: true,
      is_full_outfit: true,
      slot: 'outerwear',
      category: '整套穿搭',
      name: '浅蓝白拼色棒球服 + 灰粉百褶短裙 + 过膝袜',
      color: '浅蓝白',
      material: '棉质',
      style_tags: ['学院', '软妹'],
      visual_prompt: 'light blue and white varsity jacket with pink-grey pleated mini skirt and over-knee socks',
      reaction_detail: '蓝白拼色棒球服配百褶裙和过膝袜超有反差萌',
      items: [
        { slot: 'outerwear', category: '外套', name: '浅蓝白拼色棒球服', visual_prompt: 'light blue and white varsity jacket' },
        { slot: 'bottom_or_dress', category: '裙子', name: '灰粉百褶短裙', visual_prompt: 'grey and pink pleated mini skirt' },
        { slot: 'shoes', category: '袜子', name: '白色过膝袜', visual_prompt: 'white over-knee socks' },
      ],
    }),
  });
  assert.equal(inTransitRes?.intent, 'order_delivery');
  assert.equal(inTransitRes?.item?.status, 'in_transit', '下单等收货必须落库为在途快递 status=in_transit');
  assert.ok(inTransitRes?.item?.eta_at, '在途快递必须带有预计送达时间 eta_at');
  assert.equal(inTransitRes?.shouldSendTryonPhoto, false, '在途快递送达前不应立即触发试穿发图');
  assert.ok(inTransitRes.item.name.includes('棒球服') && inTransitRes.item.name.includes('百褶短裙') && inTransitRes.item.name.includes('过膝袜'), '整套送礼必须完整识别外套+短裙+过膝袜');
  assert.equal(wardrobe.isFullOutfitItem(inTransitRes.item), true, '整套送礼必须被识别为 isFullOutfitItem');

  // 等待后台去人物+去背景透明平铺图提取落盘
  await wardrobe.waitPendingWardrobeExtraction(inTransitRes.item.id);
  assert.equal(flatlayCalled, true, '入站送礼必须自动触发去人物+去背景平铺图提取');
  const upgradedItem = database.getWardrobeItem(1, inTransitRes.item.id);
  assert.ok(upgradedItem.source_image_path.endsWith('.png'), '后台提取完成后商品图应自动替换为透明 PNG 平铺图');

  // 提前拆箱穿整套：必须自动脱下原来的红丝绒短款连衣裙
  const wornFull = database.wearWardrobeItem(1, upgradedItem.id, { replaceAllWearing: wardrobe.isFullOutfitItem(upgradedItem) });
  assert.equal(wornFull.status, 'wearing');
  assert.equal(database.getWardrobeItem(1, oldDress.id).status, 'owned', '拆箱穿上整套新衣后，原短款连衣裙必须自动脱下变为珍藏');

  // 连衣裙 vs 上衣单件互斥校验：穿着连衣裙时穿上普通上衣，也应自动脱下连衣裙
  database.wearWardrobeItem(1, oldDress.id, { replaceAllWearing: true });
  const plainTop = database.createWardrobeItem({
    companionId: 1, slot: 'top', category: '上衣', name: '白色卫衣', visualPrompt: 'white hoodie', status: 'owned',
  });
  database.wearWardrobeItem(1, plainTop.id);
  assert.equal(database.getWardrobeItem(1, oldDress.id).status, 'owned', '穿上普通上衣时，原连衣裙必须自动脱下避免上衣+连衣裙双挂');

  // ── 11. 回归：photo_sender/photo_planner 衣橱一致性 + 去腮红/去假笑/去美颜污染 ──
  const { buildFinalImagePrompt } = await import('../src/photo_sender.mjs');
  const { planPhotoMessage } = await import('../src/photo_planner.mjs');
  const { buildVisualIdentitySpec, buildIdentityPrompt } = await import('../src/visual_identity.mjs');
  const { buildDatePhotoPrompt } = await import('../src/date_mode.mjs');
  const { isBeautifyEnabled } = await import('../src/image_beautify.mjs');

  assert.equal(isBeautifyEnabled(), false, '默认应关闭全局高饱和/模糊美颜后处理，避免脸颊发红糊脸');

  const senderWithWardrobe = buildFinalImagePrompt({
    identityPrompt: '',
    scenePrompt: 'casual chest-up phone selfie in her room',
    providerCapabilities: { referenceImage: true },
    referenceImagePath: '/tmp/face-ref.png',
    shotMode: 'SELFIE',
    wardrobeBindings: [{ imageIndex: 2, desc: 'cropped black leather jacket' }],
  });
  assert.ok(senderWithWardrobe.includes('GARMENT REFERENCES'), 'photo_sender 携带服装参考图时必须注入 GARMENT REFERENCES');
  assert.ok(senderWithWardrobe.includes('Image 2 = "cropped black leather jacket"'), 'photo_sender 必须显式绑定 Image 2 到对应单品');

  let capturedPlannerPrompt = '';
  await planPhotoMessage({
    companion: database.getCompanionById(1),
    userText: '拍张自拍看看',
    trigger: 'user_request',
    cooldownState: { allowed: true, reasons: [], todayCount: 0, imageProviderAvailable: true, limits: { dailyLimitPerCompanion: 3 } },
  }, {
    llm: async ({ prompt }) => {
      capturedPlannerPrompt = prompt;
      return JSON.stringify({
        shouldSendPhoto: true,
        mode: 'send_photo',
        imagePrompt: 'realistic casual phone snapshot of a young woman in white hoodie, natural lighting, everyday environment, slightly imperfect framing, safe adult everyday content',
        caption: '刚拍的，给你看',
      });
    },
  });
  assert.ok(capturedPlannerPrompt.includes('white hoodie'), 'photo_planner 必须优先读取衣橱在穿单品而非人设默认服饰');

  const faceArtifactRe = /\bblush\b|rosy cheeks|half-smile|\bdewy\b|baby[- ]faced|\bsmirk\b/i;
  const spec = buildVisualIdentitySpec({ companion: { id: 1, name: '苏晴' } });
  const idPrompt = buildIdentityPrompt(spec);
  const datePromptStr = buildDatePhotoPrompt({ hasCompanionRef: true, outfitPrompt: 'white hoodie', poseId: 'pocket_cool' });
  const tryonClean = wardrobe.buildLayeredTryonPrompt({
    items: [plainTop],
    hasFaceRef: true,
    imageBindings: [{ imageIndex: 2, item: plainTop }],
    companion: { id: 1, current_mood: '害羞' },
    poseId: 'pocket_cool',
  }).prompt;
  const posePromptsText = catalogLib.SOLO_POSES.map(p => `${p.expressionPrompt || ''} ${p.makeupCue || ''}`).join(' | ');
  for (const [label, text] of [
    ['wardrobe tryon', tryonClean],
    ['SOLO_POSES', posePromptsText],
    ['photo_sender', senderWithWardrobe],
    ['visual_identity', idPrompt],
    ['date_mode', datePromptStr],
  ]) {
    assert.equal(faceArtifactRe.test(text), false, `${label} 不得包含 blush / rosy cheeks / half-smile / dewy / baby-faced / smirk: ${text}`);
  }
  assert.equal(/\bblush\b|rosy cheeks|half-smile|\bsmirk\b/i.test(capturedPlannerPrompt.slice(0, capturedPlannerPrompt.indexOf('要求：'))), false, 'photo_planner 上下文 facialCue 不得包含腮红或假笑');

  // ── 12. 回归：姿势库泛化表情占位词绕过 + 防连续同表情 + 明确打破 Image 1 固定中性脸 ──
  const genericPose = database.createCustomPose({
    id: 'pw_pose_generic_test',
    kind: 'solo',
    label: '测试通用姿势',
    tag: '街拍',
    framingLabel: '全身标准',
    descZh: '站姿',
    shotMode: 'FULL_BODY_MIRROR',
    posePrompt: 'standing naturally',
    expressionPrompt: 'natural warm candid expression matching the pose',
    imageRef: 'local:test.webp',
  });
  const extractExprLine = (prompt) => prompt.split('\n').find(l => l.startsWith('FACIAL EXPRESSION')) || '';
  const p1 = wardrobe.buildLayeredTryonPrompt({
    items: [plainTop],
    hasFaceRef: true,
    companion: { id: 1, current_mood: '开心' },
    poseId: genericPose.id,
  }).prompt;
  const p2 = wardrobe.buildLayeredTryonPrompt({
    items: [plainTop],
    hasFaceRef: true,
    companion: { id: 1, current_mood: '开心' },
    poseId: genericPose.id,
  }).prompt;
  assert.ok(p1.includes('DO NOT freeze or copy Image 1\'s static neutral'), 'IDENTITY LOCK 必须明确解除对 Image 1 固定中性表情的锁死');
  assert.ok(p1.includes('FACIAL EXPRESSION'), '必须显式提升 FACIAL EXPRESSION 为独立高优先级段落');
  assert.ok(!p1.includes('natural warm candid expression matching the pose'), 'posewear 通用占位 expression_prompt 不得覆盖动态情绪表情池');
  assert.notEqual(extractExprLine(p1), extractExprLine(p2), '同角色连续两次生成试穿图必须切换不同面部表情');
  assert.equal(faceArtifactRe.test(p1) || faceArtifactRe.test(p2), false, '动态表情池仍须严禁 blush/half-smile/dewy/smirk');
  database.deleteCustomPose(genericPose.id);

  // ── 13. 回归：最多 8 张参考图（1 人物 + 5 单品 + 1 姿势 + 1 PoseWear 3D 表情）与表情参考绑定 ──
  const refImgFile = join(tmpDir, 'face_ref.png');
  const itemImgFile = join(tmpDir, 'garment_ref.png');
  const poseImgFile = join(tmpDir, 'pose_ref.webp');
  const exprImgFile = join(tmpDir, 'expr_ref.webp');
  const sharp = (await import('sharp')).default;
  const tinyPngBuf = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 220, g: 200, b: 210 } } }).png({ compressionLevel: 0 }).toBuffer();
  writeFileSync(refImgFile, tinyPngBuf);
  writeFileSync(itemImgFile, tinyPngBuf);
  writeFileSync(poseImgFile, tinyPngBuf);
  writeFileSync(exprImgFile, tinyPngBuf);

  const { saveReferenceImage } = await import('../src/visual_identity.mjs');
  saveReferenceImage(1, refImgFile);

  const customPose8 = database.createCustomPose({
    id: 'pw_pose_8ref_test',
    kind: 'solo',
    label: '街头插兜',
    tag: '全身',
    framingLabel: '全身标准',
    descZh: '全身立姿插兜',
    shotMode: 'FULL_BODY_MIRROR',
    posePrompt: 'standing casually with hands in pockets',
    expressionPrompt: '',
    imageRef: poseImgFile,
  });
  const customExpr8 = database.upsertCustomExpression({
    id: 'pw_expr_8ref_test',
    emotion: '开心',
    intensity: '灿烂',
    label: '元气露齿笑',
    descZh: '灿烂露齿微笑',
    expressionPrompt: 'bright lively open-mouth smile with crinkled eyes and slightly half-smile blush nuance',
    imageRef: exprImgFile,
  });

  const fiveItems = [
    database.createWardrobeItem({ companionId: 1, slot: 'top', category: '上衣', name: '白衬衫', visualPrompt: 'white shirt', sourceImagePath: itemImgFile, status: 'wearing' }),
    database.createWardrobeItem({ companionId: 1, slot: 'outerwear', category: '外套', name: '驼色大衣', visualPrompt: 'camel coat', sourceImagePath: itemImgFile, status: 'wearing' }),
    database.createWardrobeItem({ companionId: 1, slot: 'bottom_or_dress', category: '裙子', name: '格纹裙', visualPrompt: 'plaid skirt', sourceImagePath: itemImgFile, status: 'wearing' }),
    database.createWardrobeItem({ companionId: 1, slot: 'shoes', category: '鞋子', name: '小白鞋', visualPrompt: 'white sneakers', sourceImagePath: itemImgFile, status: 'wearing' }),
    database.createWardrobeItem({ companionId: 1, slot: 'bag', category: '包包', name: '腋下包', visualPrompt: 'leather shoulder bag', sourceImagePath: itemImgFile, status: 'wearing' }),
  ];

  let capturedTryonPrompt = '';
  let capturedTryonRefs = [];
  const tryon8Result = await wardrobe.generateOutfitTryonImage(
    database.getCompanionById(1),
    fiveItems,
    { poseId: customPose8.id, expressionId: customExpr8.id },
    {
      visualRoot: process.env.PHOTO_VISUAL_IDENTITY_DIR,
      generateImage: async (prompt, opts) => {
        capturedTryonPrompt = prompt;
        capturedTryonRefs = Array.isArray(opts.referenceImage) ? opts.referenceImage : [opts.referenceImage].filter(Boolean);
        return `data:image/png;base64,${tinyPngBuf.toString('base64')}`;
      },
    },
  );
  assert.equal(tryon8Result.refCount, 8, '放宽到 8 张后：1 人物 + 5 单品 + 1 姿势 + 1 表情应完整传足 8 张参考图');
  assert.equal(capturedTryonRefs.length, 8, '实际透传给 generateImage 的 referenceImage 数组必须包含 8 张图');
  assert.ok(capturedTryonPrompt.includes('POSE & FRAMING REFERENCE ONLY (Image 7)'), '姿势参考图应顺位排在 Image 7');
  assert.ok(capturedTryonPrompt.includes('FACIAL EXPRESSION REFERENCE ONLY (Image 8'), '表情参考图应顺位排在 Image 8 并写入专属表情绑定');
  assert.ok(capturedTryonPrompt.includes('3D clay/mannequin material'), '表情参考绑定必须明确要求忽略 3D 素模材质仅迁移肌肉神态');
  assert.equal(faceArtifactRe.test(capturedTryonPrompt), false, '经 sanitizeExpressionPrompt 清洗后最终 Prompt 严禁包含 blush/half-smile 等瑕疵词');

  // 内置姿势未显式传 expressionId 时，只要库里有同步表情也必须自动抽选并挂载表情参考图
  let autoBuiltInPrompt = '';
  let autoBuiltInRefs = [];
  const autoBuiltInRes = await wardrobe.generateOutfitTryonImage(
    database.getCompanionById(1),
    [fiveItems[0]],
    { poseId: 'mirror_peace' },
    {
      visualRoot: process.env.PHOTO_VISUAL_IDENTITY_DIR,
      generateImage: async (prompt, opts) => {
        autoBuiltInPrompt = prompt;
        autoBuiltInRefs = Array.isArray(opts.referenceImage) ? opts.referenceImage : [opts.referenceImage].filter(Boolean);
        return `data:image/png;base64,${tinyPngBuf.toString('base64')}`;
      },
    },
  );
  assert.equal(autoBuiltInRes.expressionId, customExpr8.id, '内置姿势未手选表情时也应自动抽选库内表情参考');
  assert.equal(autoBuiltInRefs.length, 3, '应自动挂载 1 人物 + 1 单品 + 1 表情共 3 张参考图');
  assert.ok(autoBuiltInPrompt.includes('FACIAL EXPRESSION REFERENCE ONLY (Image 3'), '内置姿势自动选中的表情也必须写入表情参考图绑定');
  assert.ok(autoBuiltInPrompt.includes('ANATOMY & PROPORTIONS') && autoBuiltInPrompt.includes('never reversed knees or feet'), '试穿 Prompt 必须包含肢体防反向解剖约束');
  assert.ok(autoBuiltInPrompt.includes('zero motion blur'), '试穿 Prompt 必须包含清晰度对焦约束');

  database.deleteCustomPose(customPose8.id);
  database.deleteCustomExpression(customExpr8.id);

  console.log('wardrobe_tryon_check: all wardrobe, try-on, delivery, face-lock, layering, 8-ref limit and expression-ref assertions passed');
} finally {
  server?.close();
  db?.close();
  rmSync(tmpDir, { recursive: true, force: true });
}
