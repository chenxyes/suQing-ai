/**
 * v2.2 Phase B 赛博朋克沉浸试衣间自动化回归（纯离线零外部请求）：
 *   1. 17 细分槽位（头部 4 槽 + 上装 3 层 + 下装 3 层 + 足部 3 层 + 配饰可叠戴）与 legacy 迁移归位
 *   2. 丝袜 + 运动袜 + 鞋子共存、上衣 3 层与下装 3 层共存、hair_acc 上限 3 件逐出最旧项
 *   3. filterRenderVisibleWardrobeItems 隐藏被外衣遮盖且未外露的贴身内层/安全裤，保留 is_inner_visible=true
 *   4. generateOutfitTryonImage 超 8 张参考图上限自动走 2-Pass 分批渲染（Pass 1 主体 + Pass 2 配饰叠加与锁脸锚定）
 *   5. 多生图引擎 Image Profiles 保存/脱敏列表/能力查询/删除与 Grok/Custom 按配置档路由
 *   6. companion_wardrobe_sets.preferred_image_profile_id 持久化与前端 /app/wardrobe.html 零外链 CSP 契约
 */
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'suqing-fitting-v22-'));
const dbPath = join(tmpDir, 'test.db');
process.env.DB_PATH = dbPath;
process.env.LOG_DIR = join(tmpDir, 'logs');
process.env.LOG_LEVEL = 'error';
process.env.PHOTO_VISUAL_IDENTITY_DIR = join(tmpDir, 'visuals');
process.env.WEATHER_LIVE_ENABLED = '0';
process.env.IMAGE_PROVIDER = 'openrouter';

const FORBIDDEN_TERM = String.fromCharCode(0x7528, 0x6237);

try {
  // ── 1. 先建 v2.1 形态旧表验证 migrateWardrobeV22 细分槽位迁移 ──
  const preDb = new Database(dbPath);
  preDb.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE companion_wardrobe (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id INTEGER NOT NULL,
      slot TEXT NOT NULL,
      category TEXT NOT NULL,
      name TEXT NOT NULL,
      color TEXT DEFAULT '',
      material TEXT DEFAULT '',
      style_tags TEXT DEFAULT '[]',
      visual_prompt TEXT NOT NULL,
      source_image_path TEXT DEFAULT NULL,
      tryon_image_path TEXT DEFAULT NULL,
      gifted_by TEXT DEFAULT 'user',
      gifted_note TEXT DEFAULT '',
      status TEXT DEFAULT 'owned',
      eta_at DATETIME DEFAULT NULL,
      wear_count INTEGER DEFAULT 0,
      last_worn_at DATETIME DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const ins = preDb.prepare(`
    INSERT INTO companion_wardrobe (companion_id, slot, category, name, visual_prompt)
    VALUES (1, ?, ?, ?, ?)
  `);
  const idSilk = ins.run('shoes', '袜子', '超薄黑色丝袜', 'sheer black tights').lastInsertRowid;
  const idCrewSock = ins.run('shoes', '袜子', '白色运动袜', 'white cotton crew socks').lastInsertRowid;
  const idBoot = ins.run('shoes', '鞋子', '米色短靴', 'beige ankle boots').lastInsertRowid;
  const idScarf = ins.run('accessory', '配饰', '燕麦色羊绒围巾', 'oatmeal cashmere scarf').lastInsertRowid;
  preDb.close();

  const dbMod = await import('../src/db.mjs');
  const wardrobe = await import('../src/wardrobe.mjs');
  const imageProviders = await import('../src/providers/image.mjs');
  const { saveReferenceImage } = await import('../src/visual_identity.mjs');

  const db = dbMod.getDb();
  db.pragma('foreign_keys = OFF');
  db.prepare("INSERT OR IGNORE INTO users (id, wechat_user_id) VALUES (1, 'wx_v22_test')").run();
  db.prepare("INSERT OR IGNORE INTO companions (id, user_id, bot_id, name, current_mood) VALUES (1, 1, 'bot1', '苏晴', '开心')").run();

  assert.equal(dbMod.getWardrobeItem(1, idSilk).slot, 'tights', 'legacy 丝袜应迁移至 tights');
  assert.equal(dbMod.getWardrobeItem(1, idCrewSock).slot, 'socks', 'legacy 运动袜应迁移至 socks');
  assert.equal(dbMod.getWardrobeItem(1, idBoot).slot, 'shoes', 'legacy 鞋子应继续保留为 shoes');
  assert.equal(dbMod.getWardrobeItem(1, idScarf).slot, 'neckwear', 'legacy 围巾应迁移至 neckwear');

  // ── 2. 上装3层 + 下装3层 + 足部3层全共存，及发饰上限 3 件轮替 ──
  const sharp = (await import('sharp')).default;
  const tinyPngBuf = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 235, g: 215, b: 225 } } }).png({ compressionLevel: 0 }).toBuffer();
  const faceRefFile = join(tmpDir, 'face_v22.png');
  const garRefFile = join(tmpDir, 'garment_v22.png');
  writeFileSync(faceRefFile, tinyPngBuf);
  writeFileSync(garRefFile, tinyPngBuf);
  saveReferenceImage(1, faceRefFile);

  const layerItems = {
    innerTopHidden: dbMod.createWardrobeItem({ companionId: 1, slot: 'inner_top', category: '内衣', name: '蕾丝吊带内搭', visualPrompt: 'lace camisole base', sourceImagePath: garRefFile, status: 'wearing' }),
    topMain: dbMod.createWardrobeItem({ companionId: 1, slot: 'top', category: '上衣', name: '奶白高领针织衫', visualPrompt: 'cream turtleneck knit sweater', sourceImagePath: garRefFile, status: 'wearing' }),
    outerMain: dbMod.createWardrobeItem({ companionId: 1, slot: 'outerwear', category: '外套', name: '浅杏毛呢风衣', visualPrompt: 'light apricot wool trench coat', sourceImagePath: garRefFile, status: 'wearing' }),
    innerBotHidden: dbMod.createWardrobeItem({ companionId: 1, slot: 'inner_bottom', category: '底裤', name: '纯棉贴身底裤', visualPrompt: 'cotton briefs', status: 'wearing' }),
    safetyShorts: dbMod.createWardrobeItem({ companionId: 1, slot: 'safety_shorts', category: '安全裤', name: '黑色无痕安全裤', visualPrompt: 'black safety shorts', status: 'wearing' }),
    skirtMain: dbMod.createWardrobeItem({ companionId: 1, slot: 'bottom_or_dress', category: '裙子', name: '焦糖格纹百褶短裙', visualPrompt: 'caramel plaid pleated skirt', sourceImagePath: garRefFile, status: 'wearing' }),
    tights: dbMod.createWardrobeItem({ companionId: 1, slot: 'tights', category: '丝袜', name: '黑色微透丝袜', visualPrompt: 'sheer black tights', sourceImagePath: garRefFile, status: 'wearing' }),
    socks: dbMod.createWardrobeItem({ companionId: 1, slot: 'socks', category: '袜子', name: '白色堆堆运动袜', visualPrompt: 'white slouchy crew socks', sourceImagePath: garRefFile, status: 'wearing' }),
    shoes: dbMod.createWardrobeItem({ companionId: 1, slot: 'shoes', category: '鞋子', name: '厚底切尔西短靴', visualPrompt: 'chunky chelsea boots', sourceImagePath: garRefFile, status: 'wearing' }),
    beret: dbMod.createWardrobeItem({ companionId: 1, slot: 'headwear', category: '帽子', name: '奶杏羊毛贝雷帽', visualPrompt: 'cream wool beret hat', sourceImagePath: garRefFile, status: 'wearing' }),
    earring: dbMod.createWardrobeItem({ companionId: 1, slot: 'earrings', category: '耳饰', name: '珍珠小水滴耳环', visualPrompt: 'pearl drop earrings', sourceImagePath: garRefFile, status: 'wearing' }),
    glasses: dbMod.createWardrobeItem({ companionId: 1, slot: 'eyewear', category: '眼镜', name: '细金框平光眼镜', visualPrompt: 'thin gold wire glasses', sourceImagePath: garRefFile, status: 'wearing' }),
    bag: dbMod.createWardrobeItem({ companionId: 1, slot: 'bag', category: '包包', name: '棕色腋下小方包', visualPrompt: 'brown baguette shoulder bag', sourceImagePath: garRefFile, status: 'wearing' }),
  };

  for (const [k, item] of Object.entries(layerItems)) {
    assert.equal(dbMod.getWardrobeItem(1, item.id).status, 'wearing', `${k} (${item.slot}) 应与其他分层同时保持 wearing`);
  }

  // hair_acc 上限 3 件测试
  const pin1 = dbMod.createWardrobeItem({ companionId: 1, slot: 'hair_acc', category: '发饰', name: '珍珠一字发卡', visualPrompt: 'pearl hairpin', sourceImagePath: garRefFile, status: 'wearing' });
  const pin2 = dbMod.createWardrobeItem({ companionId: 1, slot: 'hair_acc', category: '发饰', name: '酒红丝绒蝴蝶结发夹', visualPrompt: 'burgundy velvet bow clip', status: 'wearing' });
  const pin3 = dbMod.createWardrobeItem({ companionId: 1, slot: 'hair_acc', category: '发饰', name: '琥珀醋酸抓夹', visualPrompt: 'amber hair clip', status: 'wearing' });
  assert.equal(dbMod.getWardrobeItem(1, pin1.id).status, 'wearing');
  assert.equal(dbMod.getWardrobeItem(1, pin2.id).status, 'wearing');
  assert.equal(dbMod.getWardrobeItem(1, pin3.id).status, 'wearing');

  const pin4 = dbMod.createWardrobeItem({ companionId: 1, slot: 'hair_acc', category: '发饰', name: '银色星星发夹', visualPrompt: 'silver star hair clip', status: 'wearing' });
  const activePins = [pin1, pin2, pin3, pin4].filter(p => dbMod.getWardrobeItem(1, p.id).status === 'wearing');
  assert.equal(activePins.length, 3, '发饰 slot 最多同时佩戴 3 件，第 4 件应顶掉最早 1 件');
  assert.equal(dbMod.getWardrobeItem(1, pin4.id).status, 'wearing');

  // ── 3. 隐形内层过滤：默认遮挡屏蔽，is_inner_visible=true 时放行 ──
  const allWearingNow = dbMod.listWardrobeItems(1, { status: 'wearing', limit: 30 });
  const filteredVisible = wardrobe.filterRenderVisibleWardrobeItems(allWearingNow);
  assert.equal(filteredVisible.some(i => i.id === layerItems.innerTopHidden.id), false, '默认遮挡 inner_top 应从外景生图可见列表中过滤');
  assert.equal(filteredVisible.some(i => i.id === layerItems.innerBotHidden.id), false, '默认遮挡 inner_bottom 应过滤');
  assert.equal(filteredVisible.some(i => i.id === layerItems.safetyShorts.id), false, '穿裙子时默认安全裤应过滤');
  assert.equal(filteredVisible.some(i => i.id === layerItems.tights.id), true, '丝袜属于外显分层，应参与生图');
  assert.equal(filteredVisible.some(i => i.id === layerItems.socks.id), true, '运动袜应与丝袜同时参与生图');

  dbMod.updateWardrobeItem(1, layerItems.innerTopHidden.id, { isInnerVisible: true });
  const filteredVisibleExposed = wardrobe.filterRenderVisibleWardrobeItems(dbMod.listWardrobeItems(1, { status: 'wearing', limit: 30 }));
  assert.equal(filteredVisibleExposed.some(i => i.id === layerItems.innerTopHidden.id), true, '开启 is_inner_visible=true 后内搭应参与生图');
  dbMod.updateWardrobeItem(1, layerItems.innerTopHidden.id, { isInnerVisible: false });

  // ── 4. 自动 2-Pass 接力试穿（11 件带图外显单品 > 7 张单轮限制）──
  const genCalls = [];
  const twoPassResult = await wardrobe.generateOutfitTryonImage(
    dbMod.getCompanionById(1),
    allWearingNow,
    { preferFullBody: true },
    {
      visualRoot: process.env.PHOTO_VISUAL_IDENTITY_DIR,
      generateImage: async (prompt, opts) => {
        assert.equal(opts.allowGenerationFallback, false);
        genCalls.push({
          prompt,
          refs: Array.isArray(opts.referenceImage) ? opts.referenceImage : [opts.referenceImage].filter(Boolean),
          profile: opts.imageProfileId || null,
        });
        return `data:image/png;base64,${tinyPngBuf.toString('base64')}`;
      },
    },
  );
  assert.equal(twoPassResult.passCount, 2, '带图外显单品超出单轮上限时应自动触发 2-Pass');
  assert.equal(genCalls.length, 2, '应顺序调用两次 generateImage');
  assert.ok(genCalls[0].refs.length <= 8 && genCalls[0].refs.length >= 2, 'Pass 1 参考图数量不得超过 8');
  assert.ok(genCalls[1].refs.length <= 8 && genCalls[1].refs.length >= 3, 'Pass 2 必须含 Pass1 底图 + 锁脸锚点 + 剩余配饰');
  assert.ok(genCalls[1].prompt.includes('SECOND-PASS ACCESSORY OVERLAY'), 'Pass 2 Prompt 应明确锁定 Pass 1 构图与主装');
  assert.ok(genCalls[1].prompt.includes('IDENTITY ANCHOR (Image 2)'), 'Pass 2 必须把原始锁脸照钉在 Image 2 防二轮跑脸');
  assert.ok(!genCalls[0].prompt.includes('lace camisole base') && !genCalls[1].prompt.includes('black safety shorts'), '两轮 Prompt 均不应泄露隐形贴身内层');

  // 相册指纹和实际出图只看可见单品，拆箱第二轮失败仍投递第一轮成品。
  const snapshot = wardrobe.normalizeOutfitSnapshot([...allWearingNow, layerItems.tights]);
  assert.deepEqual(snapshot.itemIds, filteredVisible.map(i => i.id).sort((a, b) => a - b));
  assert.equal(snapshot.comboKey, snapshot.itemIds.join(','));
  assert.equal(wardrobe.getWardrobeComboRender(1, allWearingNow).file_path, twoPassResult.filePath);
  const parcel = dbMod.createWardrobeItem({
    companionId: 1, slot: 'neckwear', category: '配饰', name: '围巾', visualPrompt: 'scarf',
    sourceImagePath: garRefFile, status: 'in_transit', etaAt: '2026-01-01 00:00:00',
  });
  db.exec("INSERT INTO wechat_accounts(bot_id, bot_token, wechat_user_id, companion_id) VALUES ('bot1','test','wx_v22_test',1)");
  let attempts = 0;
  const delivery = await wardrobe.runWardrobeDeliveryTick(new Date('2026-01-02T00:00:00Z'), {
    sendText: async () => true,
    generateImage: async (_prompt, opts) => {
      assert.equal(opts.allowGenerationFallback, false);
      if (++attempts === 2) throw new Error('Pass 2 unavailable');
      return 'data:image/png;base64,' + tinyPngBuf.toString('base64');
    },
    uploadFile: async () => ({ item: { type: 2 } }),
    sendMessageItemDetailed: async () => ({ ok: true, status: 'accepted' }),
  });
  assert.deepEqual(delivery, { delivered: 1, notified: 1 });
  assert.equal(attempts, 2);
  const unboxed = db.prepare("SELECT * FROM companion_photo_album WHERE kind='delivery_unbox'").get();
  assert.equal(unboxed.source_channel, 'delivery_tick');
  assert.equal(unboxed.generation_status, 'degraded_ready');
  assert.equal(unboxed.degraded_reason, 'two_pass_second_pass_failed');
  assert.equal(unboxed.combo_key, wardrobe.normalizeOutfitSnapshot([...allWearingNow, parcel]).comboKey);
  assert.deepEqual(readFileSync(unboxed.file_path), tinyPngBuf);
  assert.equal(dbMod.hasAcceptedDelivery(unboxed.id), true);
  assert.equal(dbMod.getWardrobeItem(1, parcel.id).tryon_image_path, unboxed.file_path);

  // ── 5. 多生图引擎配置档（Image Profiles）与路由验证 ──
  const gptProfile = imageProviders.saveImageProfile({
    name: 'GPT 精准试穿',
    provider: 'custom',
    base_url: 'https://relay.example.com/v1',
    model: 'gpt-image-2',
    api_key: 'sk-secret-gpt-123456',
    edit_mode: 'multi',
    style_hint: 'crisp daylight realism',
  });
  const grokProfile = imageProviders.saveImageProfile({
    name: 'Grok 夜间氛围',
    provider: 'xai',
    base_url: 'https://api.x.ai/v1',
    model: 'grok-2-image',
    api_key: 'xai-secret-grok-987654',
    edit_mode: 'none',
    style_hint: 'dramatic cinematic night lighting',
  });

  const profilesList = imageProviders.listImageProfiles();
  assert.ok(profilesList.some(p => p.id === 'default'));
  assert.ok(profilesList.some(p => p.id === gptProfile.id && !('api_key' in p) && p.key_configured === true && p.masked_key !== 'sk-secret-gpt-123456'), '列表接口绝不能泄露明文 api_key');
  assert.equal(imageProviders.getImageProfileCapabilities(grokProfile.id).editMode, 'none');

  const fetchLogs = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    fetchLogs.push({ url: String(url), method: init.method || 'GET', body: init.body });
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ data: [{ b64_json: tinyPngBuf.toString('base64') }] }),
      text: async () => JSON.stringify({ data: [{ b64_json: tinyPngBuf.toString('base64') }] }),
    };
  };
  try {
    const faceData = `data:image/png;base64,${tinyPngBuf.toString('base64')}`;
    await imageProviders.imageGenerate('test grok outfit prompt', {
      referenceImage: [faceData, faceData],
      imageProfileId: grokProfile.id,
      skipBeautify: true,
    });
    assert.equal(fetchLogs.length, 1);
    assert.ok(fetchLogs[0].url.endsWith('/images/generations'), 'edit_mode=none 引擎应跳过 /images/edits 直接文生图');
    assert.ok(String(fetchLogs[0].body).includes('dramatic cinematic night lighting'), '应附加配置档 style_hint');

    await imageProviders.imageGenerate('test gpt outfit prompt', {
      referenceImage: [faceData, faceData],
      imageProfileId: gptProfile.id,
      skipBeautify: true,
    });
    assert.ok(fetchLogs[1].url.endsWith('/images/edits'), 'edit_mode=multi 自定义中转应走 /images/edits');
  } finally {
    globalThis.fetch = origFetch;
  }

  // 套装绑定偏好生图引擎持久化
  const setWithEngine = dbMod.createWardrobeOutfitSet({
    companionId: 1,
    name: 'Grok 质感夜景套',
    seasonGroup: 'autumn',
    occasion: 'formal',
    preferredImageProfileId: grokProfile.id,
    itemIds: [layerItems.topMain.id, layerItems.outerMain.id, layerItems.skirtMain.id],
  });
  assert.equal(dbMod.getWardrobeOutfitSet(1, setWithEngine.id).preferred_image_profile_id, grokProfile.id);
  assert.equal(imageProviders.deleteImageProfile(gptProfile.id), true);

  // ── 6. 前端 /app/wardrobe.html 零外链、零禁用称谓与关键元素契约 ──
  const wHtml = readFileSync(new URL('../public/app/wardrobe.html', import.meta.url), 'utf8');
  const wCss = readFileSync(new URL('../public/app/wardrobe.css', import.meta.url), 'utf8');
  const wJs = readFileSync(new URL('../public/app/wardrobe.js', import.meta.url), 'utf8');
  const dHtml = readFileSync(new URL('../public/app/dashboard.html', import.meta.url), 'utf8');

  for (const [label, txt] of [['wardrobe.html', wHtml], ['wardrobe.css', wCss], ['wardrobe.js', wJs]]) {
    assert.ok(!txt.includes(FORBIDDEN_TERM), `${label} 不得包含禁用称谓`);
  }
  assert.ok(!/<script[^>]+src="https?:/i.test(wHtml) && !/<link[^>]+href="https?:/i.test(wHtml), 'wardrobe.html 严禁引用任何外部 CDN 资源');
  for (const marker of ['rail-left', 'rail-right', 'fitting-engine-select', 'image-profile-modal', 'btn-render-outfit', 'right-season-bar', 'btn-equip-toggle-select', 'btn-equip-batch-delete', 'btn-fitting-preset-batch-delete']) {
    assert.ok(wHtml.includes(marker), `wardrobe.html 必须包含 ${marker}`);
  }
  for (const jsMarker of ['/api/image-profiles', 'mountSplatViewer', 'model-viewer', 'hero_combo_render', 'hair_acc', 'tights', 'socks', 'full_outfit', "'dress'", "'bottom'", '/api/wardrobe/catalog/presets/batch-delete', '/wardrobe/batch-delete']) {
    assert.ok(wJs.includes(jsMarker), `wardrobe.js 必须包含 ${jsMarker}`);
  }
  assert.ok(dHtml.includes('/app/wardrobe.html') && dHtml.includes('link-wardrobe-room'), 'dashboard.html 必须保留直达赛博试衣间的入口');

  // ── 7. 19 槽位扩展契约：full_outfit / bottom / dress 互斥且保留多层配饰 ──
  assert.equal(dbMod.WARDROBE_SLOTS.length, 19);
  assert.ok(dbMod.WARDROBE_SLOTS.includes('full_outfit') && dbMod.WARDROBE_SLOTS.includes('bottom') && dbMod.WARDROBE_SLOTS.includes('dress'));
  assert.ok(!dbMod.WARDROBE_SLOTS.includes('bottom_or_dress'));
  assert.equal(layerItems.skirtMain.slot, 'bottom', '半身裙走 bottom_or_dress 兼容入口应自动归为 bottom');

  const velvetDress = dbMod.createWardrobeItem({ companionId: 1, slot: 'dress', category: '连衣裙', name: '酒红天鹅绒连衣裙', visualPrompt: 'burgundy velvet mini dress', status: 'wearing' });
  assert.equal(dbMod.getWardrobeItem(1, velvetDress.id).status, 'wearing');
  assert.equal(dbMod.getWardrobeItem(1, layerItems.topMain.id).status, 'owned', '穿连衣裙应脱下主上衣');
  assert.equal(dbMod.getWardrobeItem(1, layerItems.skirtMain.id).status, 'owned', '穿连衣裙应脱下下装');
  assert.equal(dbMod.getWardrobeItem(1, layerItems.outerMain.id).status, 'wearing', '穿连衣裙应保留外套叠穿');
  assert.equal(dbMod.getWardrobeItem(1, layerItems.shoes.id).status, 'wearing', '穿连衣裙应保留鞋袜分层');
  assert.equal(dbMod.getWardrobeItem(1, pin4.id).status, 'wearing', '穿连衣裙应保留多件发饰佩戴');

  const fullSetItem = dbMod.createWardrobeItem({ companionId: 1, slot: 'full_outfit', category: '整套穿搭', name: '学院风整套套装', visualPrompt: 'preppy school uniform full outfit set', status: 'wearing' });
  assert.equal(dbMod.getWardrobeItem(1, fullSetItem.id).status, 'wearing');
  assert.equal(dbMod.getWardrobeItem(1, velvetDress.id).status, 'owned', '穿整套穿搭应脱下连衣裙');
  assert.equal(dbMod.getWardrobeItem(1, layerItems.outerMain.id).status, 'owned', '穿整套穿搭应脱下外套');
  assert.equal(dbMod.getWardrobeItem(1, pin4.id).status, 'owned', '穿整套穿搭应清空旧全身在穿件');

  // ── 8. 预设删后按前缀同步重写 R2 catalog/*.json 契约 ──
  const poseLib = await import('../src/pose_outfit_library.mjs');
  dbMod.createCustomOutfitPreset({ id: 'fs_keep_1', slot: 'top', category: '上衣', name: '保留秋冬上衣', visualPrompt: 'cream sweater', imageRef: 'r2://presets/fashionstylist/top/fs_keep_1.png' });
  dbMod.createCustomOutfitPreset({ id: 'fs_del_1', slot: 'top', category: '上衣', name: '待删秋冬上衣', visualPrompt: 'blue shirt', imageRef: 'r2://presets/fashionstylist/top/fs_del_1.png' });
  dbMod.createCustomOutfitPreset({ id: 'pv_keep_1', slot: 'dress', category: '连衣裙', name: '保留春夏裙', visualPrompt: 'floral summer dress', imageRef: 'r2://presets/polyvore_ss/dress/pv_keep_1.png' });
  dbMod.createCustomOutfitPreset({ id: 'pw_cos_keep_1', slot: 'full_outfit', category: '整套穿搭', name: '保留套装', visualPrompt: 'full outfit', imageRef: 'r2://presets/posewear/costumes/keep.webp' });
  dbMod.deleteCustomOutfitPreset('fs_del_1');

  const uploadedCatalogs = new Map();
  const syncRes = await poseLib.syncR2PresetCatalogsForIds(
    ['fs_del_1', 'pv_del_9', 'pw_cos_del_2'],
    {
      isR2Configured: () => true,
      getR2Config: () => ({ configured: true, bucket: 'test-bucket', publicUrl: 'https://assets.example.com' }),
      r2PutObject: async (key, buf) => {
        uploadedCatalogs.set(key, JSON.parse(buf.toString('utf8')));
        return { key, storageRef: `r2://${key}` };
      },
    },
  );
  assert.deepEqual(
    syncRes.syncedKeys.sort(),
    ['catalog/fashionstylist_presets.json', 'catalog/polyvore_spring_summer_presets.json', 'catalog/posewear_costumes.json'],
  );
  assert.deepEqual(uploadedCatalogs.get('catalog/fashionstylist_presets.json').items.map(i => i.id), ['fs_keep_1']);
  assert.deepEqual(uploadedCatalogs.get('catalog/polyvore_spring_summer_presets.json').items.map(i => i.id), ['pv_keep_1']);
  assert.deepEqual(uploadedCatalogs.get('catalog/posewear_costumes.json').items.map(i => i.id), ['pw_cos_keep_1']);

  console.log('cyber_fitting_room_v22_check: all assertions passed');
} finally {
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
