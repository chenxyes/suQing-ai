/**
 * 杭州实时天气感知自动化回归（纯离线零外部网络）：
 *   1. Open-Meteo 响应解析、WMO 状态映射、穿衣温区分类、30 分钟缓存与 fail-open 降级
 *   2. wardrobe_stylist：热天屏蔽羽绒服/大衣、冷天屏蔽短袖/短裤（LLM 路径 + 本地兜底）
 *   3. photo_planner：无天气回退保守护栏；有实时晴/雨天气时同步锚定画面与动态护栏
 *   4. 日常/主动聊天与 grounded 回复：缓存未热零注入，缓存有值自然注入并放行天气引用
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'suqing-weather-check-'));
process.env.DB_PATH = join(tmpDir, 'test.db');
process.env.LOG_DIR = join(tmpDir, 'logs');
process.env.LOG_LEVEL = 'error';
process.env.PHOTO_VISUAL_IDENTITY_DIR = join(tmpDir, 'visuals');

const prevBehaviorEnabled = process.env.BEHAVIOR_ENABLED;
const prevWeatherEnabled = process.env.WEATHER_LIVE_ENABLED;
const prevPhotoTestHour = process.env.PHOTO_TEST_HOUR;

try {
  const weatherMod = await import('../src/utils/weather.mjs');
  const database = await import('../src/db.mjs');
  const stylist = await import('../src/wardrobe_stylist.mjs');
  const { buildLayeredTryonPrompt } = await import('../src/wardrobe.mjs');
  const { planPhotoMessage } = await import('../src/photo_planner.mjs');
  const { buildSystemPrompt } = await import('../src/companion.mjs');
  const { buildGroundedReplyPrompt } = await import('../src/reply_prompt.mjs');
  const { generateGroundedReply } = await import('../src/reply_pipeline.mjs');

  const db = database.getDb();

  // ── 1. 快照解析、WMO 映射与温区分类 ──
  const hotPayload = {
    current: { temperature_2m: 31.2, apparent_temperature: 33.4, weather_code: 0, wind_speed_10m: 8, precipitation: 0 },
    daily: { temperature_2m_max: [34.1], temperature_2m_min: [24.2], precipitation_probability_max: [10] },
  };
  const hotSnap = weatherMod.buildWeatherSnapshot(hotPayload);
  assert.equal(hotSnap.city, '杭州');
  assert.equal(hotSnap.tempC, 31);
  assert.equal(hotSnap.apparentTempC, 33);
  assert.equal(hotSnap.conditionZh, '晴');
  assert.equal(hotSnap.isClear, true);
  assert.equal(hotSnap.isRainy, false);
  assert.equal(hotSnap.thermalTier, 'warm');
  assert.ok(hotSnap.preferredSeasons.includes('夏季'));

  const rainyColdPayload = {
    current: { temperature_2m: 6.4, apparent_temperature: 4.1, weather_code: 61, wind_speed_10m: 15, precipitation: 2.2 },
    daily: { temperature_2m_max: [9.0], temperature_2m_min: [3.2], precipitation_probability_max: [80] },
  };
  const coldRainSnap = weatherMod.buildWeatherSnapshot(rainyColdPayload);
  assert.equal(coldRainSnap.tempC, 6);
  assert.equal(coldRainSnap.apparentTempC, 4);
  assert.equal(coldRainSnap.conditionZh, '下雨');
  assert.equal(coldRainSnap.isRainy, true);
  assert.equal(coldRainSnap.thermalTier, 'cold');
  assert.ok(coldRainSnap.rainNote.includes('带伞'));

  const snowPayload = {
    current: { temperature_2m: -1.3, apparent_temperature: -4.2, weather_code: 73, wind_speed_10m: 18, precipitation: 1.5 },
    daily: { temperature_2m_max: [1.0], temperature_2m_min: [-3.0], precipitation_probability_max: [90] },
  };
  const snowSnap = weatherMod.buildWeatherSnapshot(snowPayload);
  assert.equal(snowSnap.isSnowy, true);
  assert.equal(snowSnap.conditionZh, '下雪');
  assert.equal(snowSnap.thermalTier, 'cold');
  assert.ok(snowSnap.rainNote.includes('防滑'));

  assert.equal(weatherMod.buildWeatherSnapshot(null), null);
  assert.equal(weatherMod.buildWeatherSnapshot({ current: {} }), null);

  // ── 2. 缓存命中、失败保留旧缓存、冷启 fail-open 与开关控制 ──
  weatherMod.clearWeatherCacheForTest();
  let fetchCount = 0;
  const baseTime = new Date('2026-12-05T02:00:00Z');
  const mockOkFetch = async () => {
    fetchCount++;
    return {
      ok: true,
      json: async () => rainyColdPayload,
    };
  };
  const w1 = await weatherMod.getLiveWeather({ fetchImpl: mockOkFetch, now: baseTime });
  const w2 = await weatherMod.getLiveWeather({ fetchImpl: mockOkFetch, now: new Date(baseTime.getTime() + 5 * 60_000) });
  assert.equal(fetchCount, 1, '30 分钟内应复用缓存');
  assert.equal(w1?.tempC, 6);
  assert.equal(w2?.tempC, 6);

  const staleFallback = await weatherMod.getLiveWeather({
    fetchImpl: async () => { throw new Error('network down'); },
    force: true,
    now: new Date(baseTime.getTime() + 45 * 60_000),
  });
  assert.equal(staleFallback?.tempC, 6, '拉取失败时 3 小时内应回退最近缓存');

  weatherMod.clearWeatherCacheForTest();
  const coldFail = await weatherMod.getLiveWeather({
    fetchImpl: async () => { throw new Error('network down'); },
    now: baseTime,
  });
  assert.equal(coldFail, null, '无缓存且拉取失败时必须 fail-open 返回 null');

  let disabledFetchCalled = false;
  const disabledSnap = await weatherMod.getLiveWeather({
    env: { WEATHER_LIVE_ENABLED: '0' },
    fetchImpl: async () => { disabledFetchCalled = true; return { ok: true, json: async () => hotPayload }; },
  });
  assert.equal(disabledFetchCalled, false);
  assert.equal(disabledSnap, null);

  // ── 3. wardrobe_stylist 温区过滤 + Prompt 注入 + 兜底选择 ──
  assert.equal(stylist.classifyGarmentWarmth({ slot: 'outerwear', name: '炭黑色短款面包羽绒服' }), 'winter');
  assert.equal(stylist.classifyGarmentWarmth({ slot: 'top', name: '棉衣' }), 'winter');
  assert.equal(stylist.classifyGarmentWarmth({ slot: 'outerwear', name: '毛绒大衣 + 棕色长裤' }), 'winter');
  assert.equal(stylist.classifyGarmentWarmth({ slot: 'bottom_or_dress', name: '针织衫 + 羊毛长裤' }), 'winter');
  assert.equal(stylist.classifyGarmentWarmth({ slot: 'shoes', name: '丝袜' }), 'summer');
  assert.notEqual(stylist.classifyGarmentWarmth({ slot: 'top', name: '米色缎面手套 + 高跟鞋', color: '派对礼服' }), 'winter');
  assert.equal(stylist.classifyGarmentWarmth({ slot: 'bottom_or_dress', name: '雪纺中长连衣裙', color: '派对礼服' }), 'summer');
  assert.equal(stylist.classifyGarmentWarmth({ slot: 'top', name: '清爽白色短袖T恤' }), 'summer');
  assert.equal(stylist.isGarmentSuitableForWeather({ slot: 'outerwear', name: '炭黑色短款面包羽绒服' }, { weather: hotSnap }), false);
  assert.equal(stylist.isGarmentSuitableForWeather({ slot: 'top', name: '清爽白色短袖T恤' }, { weather: coldRainSnap }), false);
  assert.equal(stylist.isGarmentSuitableForWeather({ slot: 'top', name: '米色缎面手套 + 高跟鞋', color: '派对礼服' }, { weather: snowSnap, occasion: '日常出门' }), false);
  assert.equal(stylist.isGarmentSuitableForWeather({ slot: 'top', name: '米色缎面手套 + 高跟鞋', color: '派对礼服' }, { weather: snowSnap, occasion: '今晚参加派对晚宴' }), true);

  db.pragma('foreign_keys = OFF');
  db.prepare("INSERT INTO users (id, wechat_user_id) VALUES (77, 'wx_weather_test')").run();
  db.prepare("INSERT INTO companions (id, user_id, bot_id, name, current_mood) VALUES (77, 77, 'bot77', '苏晴', '开心')").run();
  const comp77 = database.getCompanionById(77);

  const downJacket = database.createWardrobeItem({
    companionId: 77, slot: 'outerwear', category: '外套', name: '白色长款羽绒服', visualPrompt: 'white long down puffer jacket', status: 'owned',
  });
  const woolCoat = database.createWardrobeItem({
    companionId: 77, slot: 'outerwear', category: '外套', name: '焦糖驼色毛呢大衣', visualPrompt: 'camel wool coat', status: 'owned',
  });
  const summerTee = database.createWardrobeItem({
    companionId: 77, slot: 'top', category: '上衣', name: '清爽白色短袖T恤', visualPrompt: 'white cotton t-shirt', status: 'owned',
  });
  const summerShorts = database.createWardrobeItem({
    companionId: 77, slot: 'bottom_or_dress', category: '裤子', name: '高腰牛仔短裤', visualPrompt: 'high waisted denim shorts', status: 'owned',
  });
  const warmSweater = database.createWardrobeItem({
    companionId: 77, slot: 'top', category: '上衣', name: '软糯羊绒毛衣', visualPrompt: 'warm knit sweater', status: 'owned',
  });

  // 3A. 杭州 31℃ 晴热天气：屏蔽羽绒服与毛呢大衣
  let capturedHotPrompt = '';
  const hotPick = await stylist.decideSuQingOutfitAndPose(comp77, {
    occasion: '出门走走',
    weather: hotSnap,
  }, {
    extractJson: async (p) => {
      capturedHotPrompt = p;
      return JSON.stringify({
        source: 'wardrobe',
        wardrobe_ids: [summerTee.id, summerShorts.id],
        pose_id: 'mirror_peace',
        stylist_note: '杭州今天 31 度太热啦，换上短袖短裤凉快一下～',
      });
    },
  });
  assert.ok(capturedHotPrompt.includes('杭州 晴 31℃'), '热天主理人 Prompt 应注入杭州 31℃ 实时天气');
  assert.ok(!capturedHotPrompt.includes('白色长款羽绒服'), '热天候选池必须排除羽绒服');
  assert.ok(!capturedHotPrompt.includes('焦糖驼色毛呢大衣'), '热天候选池必须排除毛呢大衣');
  assert.ok(!capturedHotPrompt.includes('炭黑色短款面包羽绒服'), '热天灵感库候选必须排除羽绒服');
  assert.ok(capturedHotPrompt.includes('清爽白色短袖T恤'), '热天候选池应保留短袖T恤');
  assert.equal(hotPick.items.length, 2);

  // 热天 LLM 失败降级本地策略也不得选冬装
  const hotFallback = await stylist.decideSuQingOutfitAndPose(comp77, {
    occasion: '逛街',
    weather: hotSnap,
  }, {
    extractJson: async () => { throw new Error('timeout'); },
  });
  assert.ok(hotFallback.items.every(it => ![downJacket.id, woolCoat.id].includes(it.id)), '热天降级不得选羽绒服或大衣');
  assert.ok(hotFallback.stylistNote?.note.includes('杭州'), '热天降级笔记应自然体现杭州天气');

  // 3B. 杭州 6℃ 下雨冷天：屏蔽短袖与短裤
  let capturedColdPrompt = '';
  const coldPick = await stylist.decideSuQingOutfitAndPose(comp77, {
    occasion: '出门买热饮',
    weather: coldRainSnap,
  }, {
    extractJson: async (p) => {
      capturedColdPrompt = p;
      return JSON.stringify({
        source: 'wardrobe',
        wardrobe_ids: [downJacket.id, warmSweater.id],
        pose_id: 'mirror_peace',
        stylist_note: '杭州 6 度还下着雨，裹紧羽绒服和毛衣暖暖出门～',
      });
    },
  });
  assert.ok(capturedColdPrompt.includes('杭州 下雨 6℃'), '冷雨天主理人 Prompt 应注入杭州下雨 6℃');
  assert.ok(!capturedColdPrompt.includes('清爽白色短袖T恤'), '冷天候选池必须排除短袖T恤');
  assert.ok(!capturedColdPrompt.includes('高腰牛仔短裤'), '冷天候选池必须排除短裤');
  assert.ok(capturedColdPrompt.includes('白色长款羽绒服'), '冷天候选池应保留羽绒服');
  assert.ok(coldPick.items.some(it => it.id === downJacket.id));
  assert.ok(stylist.getWardrobeStylistNote(77)?.weather?.includes('杭州 下雨 6℃'));

  // 冷天 LLM 失败降级也不得选短袖/短裤
  const coldFallback = await stylist.decideSuQingOutfitAndPose(comp77, {
    occasion: '上班',
    weather: coldRainSnap,
  }, {
    extractJson: async () => { throw new Error('timeout'); },
  });
  assert.ok(coldFallback.items.every(it => ![summerTee.id, summerShorts.id].includes(it.id)), '冷天降级不得选短袖或短裤');

  // 3C. 冷天 1℃ 下雪：即使普通单品 wear_count=0、棉衣 wear_count=5，降级也必须优先挑 winter 保暖主件
  db.prepare("INSERT INTO companions (id, user_id, bot_id, name, current_mood) VALUES (78, 77, 'bot78', '苏晴冬装优先', '开心')").run();
  const comp78 = database.getCompanionById(78);
  const neutralShirt78 = database.createWardrobeItem({ companionId: 78, slot: 'top', category: '衣服', name: '衬衫', status: 'owned' });
  database.createWardrobeItem({ companionId: 78, slot: 'bottom_or_dress', category: '衣服', name: '半身裙', status: 'owned' });
  const cottonCoat78 = database.createWardrobeItem({ companionId: 78, slot: 'top', category: '衣服', name: '棉衣', status: 'owned' });
  db.prepare('UPDATE companion_wardrobe SET wear_count = 5 WHERE id = ?').run(cottonCoat78.id);
  const coldPriorityFallback = await stylist.decideSuQingOutfitAndPose(comp78, {
    occasion: '出门买咖啡',
    weather: snowSnap,
  }, {
    extractJson: async () => { throw new Error('timeout'); },
  });
  assert.ok(coldPriorityFallback.items.some(it => it.id === cottonCoat78.id), '1℃ 雪天必须优先穿棉衣而非 wear_count=0 的普通单品');
  assert.notEqual(coldPriorityFallback.items[0]?.id, neutralShirt78.id);

  // 3D. 1℃ 下雪且衣橱完全没有冬装时，降级应自动切换挑选冬季灵感预设（非在轻薄衣橱里硬凑）
  db.prepare("INSERT INTO companions (id, user_id, bot_id, name, current_mood) VALUES (79, 77, 'bot79', '苏晴无冬装', '开心')").run();
  const comp79 = database.getCompanionById(79);
  database.createWardrobeItem({ companionId: 79, slot: 'top', category: '上衣', name: '白色衬衫', status: 'owned' });
  database.createWardrobeItem({ companionId: 79, slot: 'bottom_or_dress', category: '裙子', name: '黑色百褶裙', status: 'owned' });
  const winterPresetPick = await stylist.decideSuQingOutfitAndPose(comp79, {
    occasion: '出门散步',
    allowPresets: true,
    weather: snowSnap,
  }, {
    extractJson: async () => { throw new Error('timeout'); },
  });
  assert.ok(
    winterPresetPick.items.some(it => stylist.classifyGarmentWarmth(it) === 'winter' || (it.style_tags || '').includes('冬季')),
    '衣橱无冬装遇 1℃ 下雪时，应主动从冬季灵感库挑保暖款式',
  );

  // ── 4. photo_planner & wardrobe try-on 实况天气与光影同步 ──
  const GATE = { allowed: true, reasons: [], todayCount: 0, imageProviderAvailable: true, limits: { dailyLimitPerCompanion: 3 } };
  const DECLINE = JSON.stringify({ shouldSendPhoto: false, mode: 'text_only', caption: '等会再拍' });
  const capturePlanner = async (weatherArg, comp = comp77) => {
    let seen = '';
    await planPhotoMessage(
      { companion: comp, userText: '发张自拍看看你', trigger: 'user_request', cooldownState: GATE },
      { weather: weatherArg, llm: async ({ prompt }) => { seen = prompt; return DECLINE; } },
    );
    return seen;
  };

  const pNoWeather = await capturePlanner(null);
  assert.ok(pNoWeather.includes('天气护栏（真实天气数据接入前）'), '无天气时必须保留原保守天气护栏');
  assert.ok(pNoWeather.includes('禁止拍雨/雪'), '无天气时必须继续禁止凭空拍雨/雪');

  const pRainy = await capturePlanner(coldRainSnap);
  assert.ok(pRainy.includes('天气护栏（杭州实时天气锚定）'), '有实时天气时应注入杭州实时天气护栏');
  assert.ok(pRainy.includes('所在城市实时天气'), '应注入实况天气事实');
  assert.ok(pRainy.includes('禁止画成晴空艳阳大太阳'), '雨天应限制不能画成晴空艳阳');

  const pSunny = await capturePlanner(hotSnap);
  assert.ok(pSunny.includes('天气护栏（杭州实时天气锚定）'));
  assert.ok(pSunny.includes('禁止拍雨/雪/雷暴/大雾等与当前真实天气冲突的场景'));

  // 4B. 1℃ 下雪白天(14点) + 空衣橱：dayPart 光影不能再出现 sunny window / sweet tee
  process.env.PHOTO_TEST_HOUR = '14';
  db.prepare("INSERT INTO companions (id, user_id, bot_id, name, current_mood, clothing_style) VALUES (80, 77, 'bot80', '苏晴', '开心', '甜美')").run();
  const comp80Empty = database.getCompanionById(80);
  const pSnowDay = await capturePlanner(snowSnap, comp80Empty);
  assert.ok(pSnowDay.includes('soft cool overcast snowy-day light'), '1℃ 下雪白天必须改为雪天冷阴光线');
  assert.ok(!pSnowDay.includes('sunny window'), '1℃ 下雪白天不得保留 sunny window');
  assert.ok(pSnowDay.includes('puffer jacket or wool coat'), '1℃ 寒冷空衣橱默认服装应改为冬季羽绒/大衣');
  assert.ok(!pSnowDay.includes('sweet tee'), '1℃ 寒冷默认服装不得再写 sweet tee');

  // 4C. 试穿生图 Prompt 在阴雨雪天自动去掉 cozy sunlit 并切柔光阴天室内窗光
  const tryonSnowy = buildLayeredTryonPrompt({
    items: [cottonCoat78],
    hasFaceRef: true,
    preferFullBody: true,
    companion: comp78,
    weather: snowSnap,
  });
  assert.ok(!tryonSnowy.prompt.includes('cozy sunlit'), '雨雪天试穿生图不得硬写 sunlit 大晴天卧室光');
  assert.ok(tryonSnowy.prompt.includes('soft diffused overcast daylight'), '雨雪天试穿生图应使用柔和阴天窗光');

  // ── 5. 日常/主动聊天 Prompt 与 Grounded Pipeline ──
  weatherMod.clearWeatherCacheForTest();
  const sysWithoutWeather = buildSystemPrompt(comp77, { promptMode: 'reply' });
  assert.ok(!sysWithoutWeather.includes('所在城市实时天气'), '未预热缓存时 buildSystemPrompt 不应虚构天气');

  const rainSnap12 = weatherMod.buildWeatherSnapshot({
    current: { temperature_2m: 12.1, apparent_temperature: 10.2, weather_code: 61, wind_speed_10m: 10, precipitation: 1.0 },
    daily: { temperature_2m_max: [15.0], temperature_2m_min: [8.0], precipitation_probability_max: [75] },
  });
  weatherMod.setCachedWeatherForTest(rainSnap12);
  const sysWithWeather = buildSystemPrompt(comp77, { promptMode: 'reply' });
  assert.ok(sysWithWeather.includes('【所在城市实时天气（真实可查证）】'), '缓存存在时应注入日常/主动聊天实时天气');
  assert.ok(sysWithWeather.includes('杭州 下雨 12℃'), '注入内容应包含杭州实时条件和温度');
  weatherMod.clearWeatherCacheForTest();

  const groundedStr = buildGroundedReplyPrompt(comp77, {
    context: { state: { activity: null }, facts: [], events: [], current: { text: '杭州冷吗' }, history: [] },
    weatherHint: weatherMod.formatWeatherChatFact(rainSnap12),
  });
  assert.ok(groundedStr.includes('杭州 下雨 12℃'), 'buildGroundedReplyPrompt 应支持 weatherHint 注入');

  process.env.BEHAVIOR_ENABLED = 'true';
  let capturedGroundedPrompt = '';
  const groundedRes = await generateGroundedReply({
    companion: { ...comp77, memory_enabled: 0, safe_mode: 0 },
    userText: '今天杭州冷吗',
  }, {
    getWeather: async () => rainSnap12,
    generate: async (sysPrompt) => {
      capturedGroundedPrompt = sysPrompt;
      return '杭州今天 12 度还下着雨，出门记得带伞别冻着。';
    },
    review: async ({ draft, context }) => {
      assert.equal(context.state.weather?.city, '杭州', 'grounded context.state 应携带实时天气对象');
      assert.equal(context.state.weather?.tempC, 12);
      return { reply: draft, status: 'kept', reasons: [] };
    },
    search: async () => '',
  });
  assert.ok(capturedGroundedPrompt.includes('杭州 下雨 12℃'), 'generateGroundedReply 应将实况天气传给生成 Prompt');
  assert.ok(groundedRes.reply.includes('12 度'));

  // 确保提示词及产物绝不含禁用称谓
  for (const s of [capturedHotPrompt, capturedColdPrompt, pRainy, pSunny, sysWithWeather, groundedStr]) {
    assert.ok(!s.includes('用户'), '所有天气提示词片段绝不能出现禁用称谓');
  }

  console.log('weather_awareness_check: all assertions passed');
} finally {
  if (prevBehaviorEnabled === undefined) delete process.env.BEHAVIOR_ENABLED;
  else process.env.BEHAVIOR_ENABLED = prevBehaviorEnabled;
  if (prevWeatherEnabled === undefined) delete process.env.WEATHER_LIVE_ENABLED;
  else process.env.WEATHER_LIVE_ENABLED = prevWeatherEnabled;
  if (prevPhotoTestHour === undefined) delete process.env.PHOTO_TEST_HOUR;
  else process.env.PHOTO_TEST_HOUR = prevPhotoTestHour;
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
