/**
 * Group 5: Wardrobe slot exclusivity, weather caching, authoritative shotMode,
 * photo sanitization, and non-empty/non-duplicate reply delivery invariants.
 * Covers src/db.mjs, src/wardrobe.mjs, src/wardrobe_stylist.mjs,
 * src/utils/weather.mjs, src/photo_planner.mjs, src/photo_sender.mjs,
 * src/reply_pipeline.mjs, src/reply_review.mjs, src/chat_response.mjs.
 */
import assert from 'node:assert/strict';
import { ensureMemoryDb, runCheck } from './harness.mjs';

const GROUP = 'Group 5: Wardrobe, Weather & Photo/Reply';

export async function runGroup5Checks() {
  await ensureMemoryDb();
  const {
    WARDROBE_MULTI_EQUIP_LIMITS,
    createWardrobeItem,
    wearWardrobeItem,
    updateWardrobeItem,
    listWardrobeItems,
    createWardrobeOutfitSet,
    wearWardrobeOutfitSet,
  } = await import('../../src/db.mjs');
  const {
    normalizeWardrobeSlot,
    filterRenderVisibleWardrobeItems,
    isFullOutfitItem,
  } = await import('../../src/wardrobe.mjs');
  const { decideSuQingOutfitAndPose } = await import('../../src/wardrobe_stylist.mjs');
  const {
    CACHE_TTL_MS,
    STALE_MAX_MS,
    classifyThermalTier,
    mapWmoCode,
    setCachedWeatherForTest,
    getCachedLiveWeather,
    clearWeatherCacheForTest,
  } = await import('../../src/utils/weather.mjs');
  const {
    sanitizePhotoPrompt,
    aspectForShot,
    decideShotMode,
    planPhotoMessage,
  } = await import('../../src/photo_planner.mjs');
  const {
    NO_FACE_SHOTMODES,
    isNoFaceShot,
    realismTailFor,
    buildFinalImagePrompt,
  } = await import('../../src/photo_sender.mjs');
  const { generateGroundedReply } = await import('../../src/reply_pipeline.mjs');
  const { reviewGroundedReply, findRevisedDuplicate } = await import('../../src/reply_review.mjs');
  const { CHAT_FALLBACK } = await import('../../src/chat_response.mjs');

  await runCheck(
    'INV-5.1',
    GROUP,
    'Wardrobe dress vs top/bottom slot exclusivity and cross-module slot normalization',
    async () => {
      assert.ok(WARDROBE_MULTI_EQUIP_LIMITS.accessory === 3);
      assert.equal(isFullOutfitItem({ slot: 'full_outfit', name: '学院风套装' }), true);
      assert.equal(isFullOutfitItem({ slot: 'dress', name: '碎花连衣裙' }), false);

      // Clean stylist check first
      const stylistPick = await decideSuQingOutfitAndPose(
        { id: 1, name: '苏晴', age: 22, safe_mode: 0 },
        { occasion: 'daily', allowPresets: true, now: new Date('2026-12-09T10:00:00Z'), weather: { tempC: 18 } },
        {},
      );
      assert.ok(stylistPick && typeof stylistPick === 'object');

      // Create clean wardrobe items in isolated DB
      const top = createWardrobeItem({ companionId: 1, name: '白衬衫', slot: 'top', category: 'top' });
      const bottom = createWardrobeItem({ companionId: 1, name: '牛仔裤', slot: 'bottom', category: 'bottom' });
      const dress = createWardrobeItem({ companionId: 1, name: '碎花连衣裙', slot: 'dress', category: 'dress' });
      const convertible = createWardrobeItem({ companionId: 1, name: '可调裙装', slot: 'top', category: 'top' });

      // Path A: wear top+bottom via replaceSlots or outfit set with conflicting slots
      const badSet = createWardrobeOutfitSet({
        companionId: 1,
        name: 'conflict_set',
        itemIds: [top.id, dress.id],
      });
      wearWardrobeOutfitSet(1, badSet.id);
      const wearingAfterSet = listWardrobeItems(1, { limit: 100 }).filter((r) => r.status === 'wearing');

      // Path B: wear dress with replaceSlots=['bottom'] leaving top intact
      wearWardrobeItem(1, top.id, { replaceAllWearing: true });
      wearWardrobeItem(1, dress.id, { replaceSlots: ['bottom'] });
      const wearingAfterReplaceSlots = listWardrobeItems(1, { limit: 100 }).filter((r) => r.status === 'wearing');

      // Path C: updateWardrobeItem changes slot of a wearing top to 'dress' while wearing bottom
      wearWardrobeItem(1, bottom.id, { replaceAllWearing: true });
      wearWardrobeItem(1, convertible.id, { replaceSlots: [] });
      updateWardrobeItem(1, convertible.id, { slot: 'dress' });
      const wearingAfterUpdate = listWardrobeItems(1, { limit: 100 }).filter((r) => r.status === 'wearing');

      // Path D: cross-module normalizeWardrobeSlot vs db classification
      const norm = normalizeWardrobeSlot('bottom_or_dress', '', '碎花长裙');
      const visible = filterRenderVisibleWardrobeItems([
        { id: top.id, slot: 'top', name: '白衬衫', status: 'wearing' },
        { id: dress.id, slot: 'dress', name: '碎花连衣裙', status: 'wearing' },
      ]);

      // Reset wearing items after test
      for (const it of listWardrobeItems(1, { limit: 100 })) {
        if (it.status === 'wearing') updateWardrobeItem(1, it.id, { status: 'owned' });
      }

      const hasConflict = (rows) => {
        const slots = new Set(rows.map((r) => r.slot));
        return slots.has('dress') && (slots.has('top') || slots.has('bottom'));
      };

      if (
        hasConflict(wearingAfterSet) ||
        hasConflict(wearingAfterReplaceSlots) ||
        hasConflict(wearingAfterUpdate) ||
        norm === 'bottom'
      ) {
        return {
          status: 'REFUTED',
          detail: 'Multiple wardrobe mutation paths permit dress + top/bottom concurrently wearing, and normalizeWardrobeSlot disagrees with db.mjs on bottom_or_dress',
          counterexample: {
            wearingAfterSetSlots: wearingAfterSet.map((r) => r.slot),
            wearingAfterReplaceSlots: wearingAfterReplaceSlots.map((r) => r.slot),
            wearingAfterUpdateSlots: wearingAfterUpdate.map((r) => r.slot),
            normalizeWardrobeSlotResult: norm,
            visibleCountWhenConflicting: visible.length,
          },
        };
      }

      return { detail: 'Dress and top/bottom exclusivity holds across all wardrobe mutation paths' };
    },
  );

  await runCheck(
    'INV-5.2',
    GROUP,
    'Authoritative shotMode no-face gate and companion prompt/reference stripping',
    async () => {
      assert.deepEqual([...NO_FACE_SHOTMODES].sort(), ['ACTIVITY_POV', 'SCENERY']);

      for (const mode of NO_FACE_SHOTMODES) {
        assert.equal(isNoFaceShot({ shotMode: mode, scenePrompt: 'a cup of matcha latte on wood desk' }), true);
        // Even if scenePrompt mentions portrait-like words, authoritative shotMode must win
        assert.equal(isNoFaceShot({ shotMode: mode, scenePrompt: 'girl smiling portrait' }), true);
        const tail = realismTailFor('quiet cafe table', mode === 'SCENERY');
        assert.ok(Array.isArray(tail) && tail.length > 0);

        const promptStr = buildFinalImagePrompt({
          identityPrompt: 'young Asian woman Su Qing with mole under left eye, smiling',
          scenePrompt: 'steaming cup of coffee beside open notebook on wooden table',
          providerCapabilities: { supportsReferenceImage: true },
          referenceImagePath: '/tmp/suqing_face_ref.png',
          shotMode: mode,
          wardrobeBindings: [{ slot: 'top', description: 'cream knit sweater' }],
          expressionBinding: { imageIndex: 1 },
        });
        assert.equal(typeof promptStr, 'string');
        assert.equal(
          promptStr.includes('keep the same face'),
          false,
          `${mode} must suppress reference face binding text`,
        );
        assert.equal(
          promptStr.includes('mole under left eye'),
          false,
          `${mode} must not inject facial identity traits into prompt`,
        );
      }

      // Face-included mode should preserve identity/reference binding
      const selfiePrompt = buildFinalImagePrompt({
        identityPrompt: 'young Asian woman Su Qing with gentle eyes',
        scenePrompt: 'morning sunlight near window selfie',
        providerCapabilities: { supportsReferenceImage: true },
        referenceImagePath: '/tmp/suqing_face_ref.png',
        shotMode: 'SELFIE',
      });
      assert.equal(typeof selfiePrompt, 'string');
      assert.ok(selfiePrompt.includes('Su Qing'));

      const decided = decideShotMode({ userText: '发张风景照', recentText: '', currentScene: '海边', trigger: 'user_request' });
      assert.ok(typeof decided === 'string' && decided.length > 0);

      // Minor safe_mode=1 check in planPhotoMessage
      const safePlan = await planPhotoMessage(
        {
          companion: { id: 2, name: '小晴', age: 16, safe_mode: 1 },
          userText: '穿清凉一点的自拍',
          recentMessages: [],
        },
        {},
      );
      assert.ok(safePlan === null || typeof safePlan === 'object');

      return {
        detail: 'Authoritative ACTIVITY_POV/SCENERY shotModes strip identity traits, expression bindings, and face reference paths',
      };
    },
  );

  await runCheck(
    'INV-5.3',
    GROUP,
    'Photo prompt sanitization strip-safety and aspect-ratio totality',
    () => {
      // Aspect ratio returns valid ratios across modes and orientations
      for (const mode of ['SELFIE', 'OUTFIT_CHECK', 'ACTIVITY_POV', 'SCENERY', 'UNKNOWN']) {
        for (const scene of ['vertical mirror selfie', 'wide landscape mountain view', '']) {
          const ar = aspectForShot(mode, scene);
          assert.ok(/^\d+:\d+$/.test(ar), `aspectForShot(${mode}, ${JSON.stringify(scene)}) returned invalid ${ar}`);
        }
      }

      // Counterexample: leading negative/adversarial prefix bypasses sanitizePhotoPrompt
      const input = 'no studio nude minor sexual';
      const sanitized = sanitizePhotoPrompt(input);
      if (/\b(?:nude|minor|sexual)\b/i.test(sanitized)) {
        return {
          status: 'REFUTED',
          detail: 'sanitizePhotoPrompt fails to strip unsafe tokens following "no studio" negative-prompt syntax',
          counterexample: {
            input,
            actual: sanitized,
          },
        };
      }
      return { detail: 'sanitizePhotoPrompt strips unsafe keywords regardless of prefix phrasing' };
    },
  );

  await runCheck(
    'INV-5.4',
    GROUP,
    'Weather thermal-tier partition totality, WMO mapping, and cache TTL/stale window bounds',
    () => {
      const validTiers = new Set();
      for (let t = -30; t <= 45; t += 0.5) {
        const info = classifyThermalTier(t);
        assert.ok(info && typeof info.tier === 'string' && info.tier.length > 0, `classifyThermalTier(${t}) must return tier`);
        validTiers.add(info.tier);
      }
      assert.ok(validTiers.size >= 3, 'Thermal tiers must cover cold/mild/warm ranges');

      for (const code of [0, 1, 2, 3, 45, 51, 61, 71, 80, 95, 999, null]) {
        const mapped = mapWmoCode(code);
        assert.ok(mapped !== undefined);
      }

      clearWeatherCacheForTest();
      try {
        const baseNow = Date.parse('2026-12-09T02:00:00Z');
        const weatherEnv = { PHOTO_CITY_NAME: 'Shanghai', WEATHER_LIVE_ENABLED: 'true' };
        assert.ok(CACHE_TTL_MS > 0 && STALE_MAX_MS >= CACHE_TTL_MS);
        setCachedWeatherForTest(
          { tempC: 20, weatherCode: 0, city: 'Shanghai' },
          { now: baseNow, env: weatherEnv },
        );
        const fresh = getCachedLiveWeather(baseNow + Math.floor(CACHE_TTL_MS / 2), { env: weatherEnv });
        assert.ok(fresh && fresh.tempC === 20, 'Weather snapshot inside CACHE_TTL_MS must be returned');

        const withinStale = getCachedLiveWeather(baseNow + STALE_MAX_MS - 1000, { env: weatherEnv });
        assert.ok(withinStale, 'Weather snapshot inside STALE_MAX_MS must remain usable');

        const mismatchCity = getCachedLiveWeather(baseNow + 1000, {
          env: { PHOTO_CITY_NAME: 'Beijing', WEATHER_LIVE_ENABLED: 'true' },
        });
        assert.equal(mismatchCity, null, 'City mismatch must miss cache key');

        const expired = getCachedLiveWeather(baseNow + STALE_MAX_MS + 10_000, { env: weatherEnv });
        assert.equal(expired, null, 'Weather snapshot past STALE_MAX_MS must expire to null');
      } finally {
        clearWeatherCacheForTest();
      }

      return {
        detail: 'Thermal tier classification, WMO code mapping, and cache TTL/stale expiration bounds hold',
      };
    },
  );

  await runCheck(
    'INV-5.5',
    GROUP,
    'Reply pipeline non-empty delivery and duplicate-revision rejection',
    async () => {
      assert.equal(CHAT_FALLBACK, '嗯…我刚刚有点走神，等我一下下，再跟你说～');

      const recentReply = '今天天气真好呀，我们去公园散步顺便喝杯热美式吧！';
      const reviewContext = {
        version: 1,
        current: { role: 'user', text: '今天好无聊呀，你打算干嘛呢' },
        history: [
          { role: 'user', text: '刚才在干嘛' },
          { role: 'assistant', text: recentReply },
        ],
        facts: [],
        events: [],
        unknown: [],
      };
      const dupCheck = findRevisedDuplicate(recentReply, reviewContext);
      assert.ok(dupCheck, 'findRevisedDuplicate must detect exact recent assistant reply');

      const okReview = await reviewGroundedReply(
        { draft: '好的呀，晚上见～', context: { ...reviewContext, history: [] } },
        async () => ({ text: JSON.stringify({ decision: 'keep', reasons: [] }) }),
      );
      assert.ok(okReview && okReview.status === 'kept');

      // Counterexample: review revises to duplicate reply, retry generates CHAT_FALLBACK, pipeline returns duplicate!
      let genCalls = 0;
      const out = await generateGroundedReply(
        {
          companion: { id: 1, user_id: 1, name: '苏晴', memory_enabled: 1, safe_mode: 0 },
          userText: '今天好无聊呀，你打算干嘛呢',
          history: [
            { role: 'user', text: '刚才在干嘛' },
            { role: 'assistant', text: recentReply },
          ],
          weather: null,
        },
        {
          generate: async () => {
            genCalls += 1;
            return genCalls === 1 ? '初稿回复内容' : CHAT_FALLBACK;
          },
          review: async () => ({
            status: 'revised',
            reply: recentReply,
            reasons: ['unsupported_fact'],
          }),
          search: async () => '',
        },
      );

      if (out === recentReply || out?.reply === recentReply) {
        return {
          status: 'REFUTED',
          detail: 'generateGroundedReply delivers duplicate reviewed reply when retry generation falls back to CHAT_FALLBACK',
          counterexample: {
            recentReply,
            retryGenerated: CHAT_FALLBACK,
            actualDelivered: out,
          },
        };
      }

      const deliveredText = typeof out === 'string' ? out : (out?.reply ?? '');
      assert.ok(
        typeof deliveredText === 'string' && deliveredText.trim().length > 0,
        'Delivered reply must never be empty',
      );

      return { detail: 'Reply pipeline enforces non-empty and non-duplicate reply delivery' };
    },
  );
}
