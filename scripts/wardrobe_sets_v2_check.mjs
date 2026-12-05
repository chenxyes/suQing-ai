/**
 * v2.1 季节大类衣橱 + 三场合闭环 + 赛博朋克套装系统自动化回归（纯离线零外部网络）：
 *   1. 旧库 Schema 自动迁移（migrateWardrobeV2）：自动回填 season_group / occasion / is_full_outfit
 *   2. 套装表（companion_wardrobe_sets）创建、读取、更新、一键整套换穿与独立删除（不删单品）
 *   3. 三场合决策闭环：home（居家睡衣拒穿厚羽绒/礼服）、daily（日常拒穿睡衣/礼服）、formal（正式礼服按季过滤）
 *   4. 主理人选衣识别【已保存套装方案】并一键穿整套
 *   5. 微信/网页对话按保存套装名触发整套换装与试穿拍照
 */
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'suqing-wardrobe-v2-'));
const dbPath = join(tmpDir, 'test.db');
process.env.DB_PATH = dbPath;
process.env.LOG_DIR = join(tmpDir, 'logs');
process.env.LOG_LEVEL = 'error';
process.env.PHOTO_VISUAL_IDENTITY_DIR = join(tmpDir, 'visuals');
process.env.WEATHER_LIVE_ENABLED = '0';

try {
  // ── 1. 先建老版本 companion_wardrobe 表并插入历史藏品，验证 migrateWardrobeV2 自动迁移与回填 ──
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
    INSERT INTO companion_wardrobe (companion_id, slot, category, name, color, visual_prompt, gifted_note)
    VALUES (1, ?, ?, ?, ?, ?, ?)
  `);
  const legacyCottonId = ins.run('top', '衣服', '棉衣', '', 'warm quilted cotton winter jacket', '').lastInsertRowid;
  const legacyFormalId = ins.run('bottom_or_dress', '裙装', '雪纺中长连衣裙', '派对礼服', 'chiffon evening gown dress', '').lastInsertRowid;
  const legacyHomeId = ins.run('top', '上衣', '珊瑚绒睡衣家居服', '', 'soft fleece winter home pajama set', '').lastInsertRowid;
  const legacySpringSetId = ins.run('outerwear', '外套', '开衫 + 蓝色拼白色中长裙', '春季', 'spring outfit: cardigan and midi skirt', '').lastInsertRowid;
  preDb.close();

  const dbMod = await import('../src/db.mjs');
  const stylist = await import('../src/wardrobe_stylist.mjs');
  const wardrobe = await import('../src/wardrobe.mjs');
  const weatherMod = await import('../src/utils/weather.mjs');
  const db = dbMod.getDb(); // 触发全量迁移（保留旧 companion_wardrobe 并自动补齐与回填 v2.1 字段）
  db.pragma('foreign_keys = OFF');
  db.prepare("INSERT OR IGNORE INTO users (id, wechat_user_id) VALUES (1, 'wx_v2_test')").run();
  db.prepare("INSERT OR IGNORE INTO companions (id, user_id, bot_id, name, current_mood, current_scene) VALUES (1, 1, 'bot1', '苏晴', '开心', '日常')").run();

  const mCotton = dbMod.getWardrobeItem(1, legacyCottonId);
  const mFormal = dbMod.getWardrobeItem(1, legacyFormalId);
  const mHome = dbMod.getWardrobeItem(1, legacyHomeId);
  const mSpringSet = dbMod.getWardrobeItem(1, legacySpringSetId);
  assert.equal(mCotton.season_group, 'winter', '历史棉衣应自动回填 winter');
  assert.equal(mCotton.occasion, 'daily');
  assert.equal(mFormal.occasion, 'formal', '历史派对礼服应自动回填 formal');
  assert.equal(mFormal.season_group, 'summer', '雪纺夏款礼服应回填 summer');
  assert.equal(mHome.occasion, 'home', '历史睡衣家居服应自动回填 home');
  assert.equal(mHome.season_group, 'winter', '珊瑚绒冬季睡衣应回填 winter');
  assert.equal(mSpringSet.season_group, 'spring', '春季带开衫的预设不应被开衫覆写为秋季');
  assert.equal(mSpringSet.is_full_outfit, true, '含 + 的历史整套穿搭应自动标记 is_full_outfit=true');

  // ── 2. 赛博朋克自由组合套装 CRUD & 一键换穿 ──
  const topA = dbMod.createWardrobeItem({ companionId: 1, slot: 'top', category: '上衣', name: '奶白打底针织衫', seasonGroup: 'autumn', occasion: 'daily', status: 'owned' });
  const coatA = dbMod.createWardrobeItem({ companionId: 1, slot: 'outerwear', category: '外套', name: '焦糖风衣外套', seasonGroup: 'autumn', occasion: 'daily', status: 'owned' });
  const pantsA = dbMod.createWardrobeItem({ companionId: 1, slot: 'bottom_or_dress', category: '裤子', name: '浅蓝直筒牛仔裤', seasonGroup: 'all_season', occasion: 'daily', status: 'wearing' });
  const otherWear = dbMod.createWardrobeItem({ companionId: 1, slot: 'top', category: '上衣', name: '白色短袖T恤', seasonGroup: 'summer', occasion: 'daily', status: 'wearing' });

  const savedSet = dbMod.createWardrobeOutfitSet({
    companionId: 1,
    name: '西湖秋游',
    itemIds: [topA.id, coatA.id, pantsA.id],
    note: '秋天去西湖最衬这套风衣叠穿',
  });
  assert.ok(savedSet && savedSet.id > 0);
  assert.equal(savedSet.season_group, 'autumn', '套装应自动继承主成员的季节大类 autumn');
  assert.equal(savedSet.occasion, 'daily');
  assert.equal(savedSet.items.length, 3);

  const wornSetResult = dbMod.wearWardrobeOutfitSet(1, savedSet.id);
  assert.equal(wornSetResult.items.length, 3);
  assert.equal(dbMod.getWardrobeItem(1, otherWear.id).status, 'owned', '穿套装时旧在穿单品应全部脱下');
  assert.equal(dbMod.getWardrobeItem(1, topA.id).status, 'wearing');
  assert.equal(dbMod.getWardrobeItem(1, coatA.id).status, 'wearing');
  assert.equal(dbMod.getWardrobeItem(1, pantsA.id).status, 'wearing');
  assert.equal(dbMod.getWardrobeOutfitSet(1, savedSet.id).wear_count, 1);

  // 删除单独一套扩展测试后不影响单品本身
  const tempSet = dbMod.createWardrobeOutfitSet({ companionId: 1, name: '临时测试套', itemIds: [topA.id] });
  assert.equal(dbMod.deleteWardrobeOutfitSet(1, tempSet.id), 1);
  assert.ok(dbMod.getWardrobeItem(1, topA.id), '删除套装卡片不得删除衣橱单品');

  // ── 3. 三场合判定 & home / daily / formal 自主选衣闭环 ──
  assert.equal(stylist.resolveTargetOccasion({ occasion: '今晚参加派对晚宴' }), 'formal');
  assert.equal(stylist.resolveTargetOccasion({ occasion: '周末宅家穿睡衣' }), 'home');
  assert.equal(stylist.resolveTargetOccasion({ occasion: '日常穿搭', currentScene: '在家里卧室休息', now: new Date('2026-12-05T14:30:00Z') }), 'home', '夜间 22:30 在家应自动判为 home 场合');
  assert.equal(stylist.resolveTargetOccasion({ occasion: '去西湖散步', currentScene: '在家里卧室休息', now: new Date('2026-12-05T14:30:00Z') }), 'daily', '明确指出门时应切回 daily');

  // 3A. home 场合：绝不能抽穿厚重羽绒服或正式晚礼服，应优先挑睡衣家居服
  const comp2 = { id: 2, user_id: 1, bot_id: 'bot2', name: '苏晴场合测试', current_mood: '开心', current_scene: '在家卧室' };
  dbMod.getDb().prepare("INSERT INTO companions (id, user_id, bot_id, name, current_scene) VALUES (2, 1, 'bot2', '苏晴场合测试', '在家卧室')").run();
  const c2Puffer = dbMod.createWardrobeItem({ companionId: 2, slot: 'outerwear', category: '外套', name: '加厚长款羽绒服', seasonGroup: 'winter', occasion: 'daily', status: 'owned' });
  const c2Formal = dbMod.createWardrobeItem({ companionId: 2, slot: 'bottom_or_dress', category: '礼服', name: '露背丝绒晚礼服', seasonGroup: 'winter', occasion: 'formal', status: 'owned' });
  const c2Pajama = dbMod.createWardrobeItem({ companionId: 2, slot: 'top', category: '家居服', name: '奶芙芙纯棉长袖睡衣', seasonGroup: 'winter', occasion: 'home', status: 'owned' });
  const c2DailySweater = dbMod.createWardrobeItem({ companionId: 2, slot: 'top', category: '上衣', name: '燕麦色羊绒毛衣', seasonGroup: 'winter', occasion: 'daily', status: 'owned' });

  const winterSnap = weatherMod.buildWeatherSnapshot({ current: { temperature_2m: 4, apparent_temperature: 2, weather_code: 3 } });
  let capturedHomePrompt = '';
  const homePick = await stylist.decideSuQingOutfitAndPose(comp2, {
    occasion: '睡前在家窝着看电影',
    allowPresets: false,
    weather: winterSnap,
  }, {
    extractJson: async (p) => {
      capturedHomePrompt = p;
      return JSON.stringify({ source: 'wardrobe', wardrobe_ids: [c2Pajama.id], pose_id: 'mirror_peace', stylist_note: '睡前在家穿毛茸茸睡衣最舒服啦～' });
    },
  });
  assert.ok(!capturedHomePrompt.includes('加厚长款羽绒服'), 'home 场合不得推荐厚重羽绒服');
  assert.ok(!capturedHomePrompt.includes('露背丝绒晚礼服'), 'home 场合不得推荐晚礼服');
  assert.ok(capturedHomePrompt.includes('奶芙芙纯棉长袖睡衣'));
  assert.equal(homePick.targetOccasion, 'home');
  assert.equal(homePick.items[0]?.id, c2Pajama.id);

  // 3B. daily 场合：绝不能把睡衣或晚礼服当日常外出穿
  let capturedDailyPrompt = '';
  await stylist.decideSuQingOutfitAndPose(comp2, {
    occasion: '白天出门逛街',
    allowPresets: false,
    weather: winterSnap,
  }, {
    extractJson: async (p) => {
      capturedDailyPrompt = p;
      return JSON.stringify({ source: 'wardrobe', wardrobe_ids: [c2Puffer.id, c2DailySweater.id], pose_id: 'mirror_peace', stylist_note: '出门穿暖暖的羽绒服配毛衣～' });
    },
  });
  assert.ok(!capturedDailyPrompt.includes('奶芙芙纯棉长袖睡衣'), 'daily 外出场合不得推荐睡衣');
  assert.ok(!capturedDailyPrompt.includes('露背丝绒晚礼服'), 'daily 外出场合不得推荐晚礼服');

  // 3C. formal 场合：遇冷天应挑冬季礼服，屏蔽夏款露肩雪纺礼服
  const c2SummerFormal = dbMod.createWardrobeItem({ companionId: 2, slot: 'bottom_or_dress', category: '礼服', name: '夏款薄纱露背礼服', seasonGroup: 'summer', occasion: 'formal', status: 'owned' });
  let capturedFormalPrompt = '';
  const formalPick = await stylist.decideSuQingOutfitAndPose(comp2, {
    occasion: '今晚参加跨年派对晚宴',
    allowPresets: false,
    weather: winterSnap,
  }, {
    extractJson: async (p) => {
      capturedFormalPrompt = p;
      return JSON.stringify({ source: 'wardrobe', wardrobe_ids: [c2Formal.id], pose_id: 'mirror_peace', stylist_note: '穿暖暖的丝绒礼服去晚宴～' });
    },
  });
  assert.ok(!capturedFormalPrompt.includes('夏款薄纱露背礼服'), '寒冷天气正式晚宴应过滤夏款薄纱礼服');
  assert.ok(capturedFormalPrompt.includes('露背丝绒晚礼服'));
  assert.equal(formalPick.targetOccasion, 'formal');
  assert.equal(formalPick.items[0]?.id, c2Formal.id);
  assert.ok(c2SummerFormal.id > 0);

  // ── 4. 主理人选择【已保存套装方案】 & 对话按套装名点名换穿 ──
  const coolSnap = weatherMod.buildWeatherSnapshot({ current: { temperature_2m: 15, apparent_temperature: 14, weather_code: 1 } });
  const comp1 = dbMod.getCompanionById(1);
  // 先换上别件，让「西湖秋游」成为可切换套装
  dbMod.wearWardrobeItem(1, otherWear.id, { replaceAllWearing: true });

  let capturedSetPrompt = '';
  const setStylistPick = await stylist.decideSuQingOutfitAndPose(comp1, {
    occasion: '下午去西湖散步',
    allowPresets: false,
    weather: coolSnap,
  }, {
    extractJson: async (p) => {
      capturedSetPrompt = p;
      return JSON.stringify({
        source: 'set',
        set_id: savedSet.id,
        pose_id: 'mirror_peace',
        stylist_note: '今天微凉刚好把之前保存的「西湖秋游」整套换上出门～',
      });
    },
  });
  assert.ok(capturedSetPrompt.includes('【已保存套装方案】'), '主理人 Prompt 应注入已保存套装列表');
  assert.ok(capturedSetPrompt.includes(`set:${savedSet.id}`), 'Prompt 应包含西湖秋游套装条目');
  assert.equal(setStylistPick.outfitSet?.id, savedSet.id);
  assert.equal(setStylistPick.items.length, 3, '选中套装应一次性穿上所有成员单品');

  // 对话里直接说“换上西湖秋游那套，拍一张给我看”
  dbMod.wearWardrobeItem(1, otherWear.id, { replaceAllWearing: true });
  const chatSetTurn = await wardrobe.handleInboundWardrobeTurn({
    companion: comp1,
    userText: '今天换上我给你搭的那套西湖秋游，拍一张给我看',
    inboundImages: [],
    allowLlmIntent: false,
  });
  assert.equal(chatSetTurn?.intent, 'wear_request');
  assert.equal(chatSetTurn?.outfitSet?.id, savedSet.id);
  assert.equal(chatSetTurn?.shouldSendTryonPhoto, true);
  assert.equal(dbMod.getWardrobeItem(1, coatA.id).status, 'wearing', '点名套装名应实际换上整套成员单品');
  assert.equal(dbMod.getWardrobeItem(1, otherWear.id).status, 'owned', '旧在穿单品应自动脱下');

  for (const s of [capturedHomePrompt, capturedDailyPrompt, capturedFormalPrompt, capturedSetPrompt]) {
    assert.ok(!s.includes('用户'), '所有提示词不得包含禁用称谓');
  }

  // ── 5. Phase A：组合指纹缓存、灵感库季节/场合元数据、全季节常驻与套装构建 UI 契约 ──
  const comboDir = join(tmpDir, 'visuals', '1', 'wardrobe');
  mkdirSync(comboDir, { recursive: true });
  const comboFilePath = join(comboDir, 'outfit_combo_test.jpg');
  writeFileSync(comboFilePath, Buffer.from('fake-combo-jpeg-bytes'));

  assert.equal(
    wardrobe.buildWardrobeComboKey([pantsA, topA, coatA]),
    wardrobe.buildWardrobeComboKey([coatA.id, pantsA.id, topA.id]),
    '组合指纹应与传入顺序无关',
  );
  const savedCombo = wardrobe.saveWardrobeComboRender(1, [pantsA, topA, coatA], { filePath: comboFilePath });
  assert.ok(savedCombo && savedCombo.file_name === 'outfit_combo_test.jpg');
  const hitCombo = wardrobe.getWardrobeComboRender(1, [coatA, pantsA, topA], join(tmpDir, 'visuals'));
  assert.ok(hitCombo && hitCombo.file_name === 'outfit_combo_test.jpg', '精确三件组合应命中合拍缓存');
  assert.equal(
    wardrobe.getWardrobeComboRender(1, [coatA, pantsA], join(tmpDir, 'visuals')),
    null,
    '增减单品后的子集不得误命中旧组合全身图',
  );
  const syncedSet = dbMod.getWardrobeOutfitSet(1, savedSet.id);
  assert.equal(syncedSet.cover_image_path, comboFilePath, '组合合拍完成后应自动同步匹配套装的封面图');

  const catalogMod = await import('../src/pose_outfit_library.mjs');
  const catalog = catalogMod.getPoseAndOutfitCatalog();
  assert.ok(catalog.outfitPresets.length >= 12);
  for (const preset of catalog.outfitPresets) {
    assert.ok(dbMod.WARDROBE_SEASONS.includes(preset.seasonGroup), `灵感预设 ${preset.id} 应含结构化 seasonGroup`);
    assert.ok(dbMod.WARDROBE_OCCASIONS.includes(preset.occasion), `灵感预设 ${preset.id} 应含结构化 occasion`);
  }

  const dashJs = readFileSync(new URL('../public/app/dashboard.js', import.meta.url), 'utf8');
  const dashHtml = readFileSync(new URL('../public/app/dashboard.html', import.meta.url), 'utf8');
  assert.ok(!dashJs.includes("if (seg.key !== 'all' && count === 0"), '顶部 6 季节分段必须常驻显示，不得因数量为 0 隐藏春季');
  assert.ok(dashJs.includes('hero_combo_render') && dashJs.includes('hero-render-combo'), '左侧舞台应具备多件组合未合拍检测与一键合拍能力');
  assert.ok(dashJs.includes('/wardrobe/presets/batch') && dashJs.includes('wardrobe-set-pick-btn'), '灵感库应支持多选批量入柜且展柜支持互动挑选组装套装');
  for (const marker of ['btn-wardrobe-toggle-set-builder', 'wardrobe-preset-season-bar', 'wardrobe-preset-batch-bar', 'dash-hero-sync-row']) {
    assert.ok(dashHtml.includes(marker), `dashboard.html 应包含交互元素 ${marker}`);
  }

  console.log('wardrobe_sets_v2_check: all assertions passed');
} finally {
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
