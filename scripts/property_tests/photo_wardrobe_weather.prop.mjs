import './test_env.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createSuite, gen, runStandaloneSuite } from './pbt.mjs';
import { createFixtureCompanion, extractBraceBlock } from './test_env.mjs';
import * as dbm from '../../src/db.mjs';
import {
  NO_FACE_SHOTMODES,
  isNoFaceShot,
  realismTailFor,
  buildFinalImagePrompt,
  isSceneryScene,
  ANTI_COLLAGE_PROMPT,
} from '../../src/photo_sender.mjs';
import {
  planPhotoMessage,
  aspectForShot,
  decideShotMode,
  getPhotoLimits,
  sanitizePhotoPrompt,
} from '../../src/photo_planner.mjs';
import { findPlasticTerms } from '../../src/image_realism_terms.mjs';
import {
  CANDIDATE_SEEDS,
  buildIdentityCandidatePrompt,
} from '../../src/visual_identity_candidates.mjs';
import {
  detectPhotoIntent,
  detectPhotoPromise,
} from '../../src/photo_intent.mjs';
import {
  mapWmoCode,
  classifyThermalTier,
  buildWeatherSnapshot,
} from '../../src/utils/weather.mjs';
import {
  classifyGarmentWarmth,
  isGarmentSuitableForWeather,
  isNaturalOotdPose,
} from '../../src/wardrobe_stylist.mjs';
import {
  buildWardrobeComboKey,
  isFullOutfitItem,
} from '../../src/wardrobe.mjs';
import { pickSticker, reloadStickers } from '../../src/stickers.mjs';
import { pickNonRepeatingExpression } from '../../src/pose_outfit_library.mjs';
import { downloadInboundImage } from '../../src/media.mjs';
import {
  MAX_3D_ASSET_BYTES,
  validateVideoBuffer,
  validateGlbBuffer,
  validateSplatBuffer,
  validate3dModelBuffer,
  getProxyUrlFor,
  proxyAwareFetch,
} from '../../src/wardrobe_3d.mjs';

const suite = createSuite('photo_wardrobe_weather');

const senderPath = fileURLToPath(new URL('../../src/photo_sender.mjs', import.meta.url));
const normalizeAspectSrc = extractBraceBlock(senderPath, /function normalizeAspect\s*\(/);
const normalizeAspect = vm.runInNewContext(
  `const ASPECT_SIZE = { '3:4': '768x1024', '4:3': '1024x768', '1:1': '1024x1024' };\n(${normalizeAspectSrc})`,
);

// ── BC-20: Authoritative shotMode vs Text-Sniffing & Planner String Prompt ──

suite.add(
  'BC-20.1 planPhotoMessage passes string prompt (never [object Object]); isNoFaceShot & buildFinalImagePrompt trust authoritative shotMode',
  { bugClassId: 'BC-20', trials: 150 },
  gen.record({
    shotMode: gen.elements(['ACTIVITY_POV', 'SCENERY', 'SELFIE', 'HALF_BODY', 'FULL_BODY', 'MIRROR_OOTD', 'COUPLE', 'ENV_SELFIE', 'CANDID', '']),
    sceneKind: gen.elements(['scenic_pov', 'food_no_keyword', 'selfie_text']),
    hasRef: gen.boolean(),
    userText: gen.elements(['发张自拍看看你', '看看外面的晚霞', '拍一下你做的作业', '在干嘛呢']),
  }),
  async ({ shotMode, sceneKind, hasRef, userText }) => {
    const scenePrompt = sceneKind === 'scenic_pov'
      ? 'first-person POV looking out at sunset skyline'
      : sceneKind === 'food_no_keyword'
        ? 'overhead shot of steaming coffee cup and croissant on wooden table'
        : 'casual selfie of a young woman smiling by window';

    const noFace = isNoFaceShot({ shotMode, scenePrompt });
    if (shotMode) {
      if (NO_FACE_SHOTMODES.has(shotMode) && noFace !== true) return false;
      if (!NO_FACE_SHOTMODES.has(shotMode) && noFace !== false) return false;
    } else {
      if (noFace !== isSceneryScene(scenePrompt)) return false;
    }

    const tail = realismTailFor(scenePrompt, noFace);
    const finalPrompt = buildFinalImagePrompt({
      identityPrompt: 'young adult East Asian woman with long dark hair',
      scenePrompt,
      providerCapabilities: { referenceImage: true },
      referenceImagePath: hasRef ? '/tmp/fake_ref.png' : null,
      shotMode,
    });

    if (noFace) {
      if (tail.some(t => t.includes('skin'))) return false;
      if (finalPrompt.includes('FACE IDENTITY') || finalPrompt.includes('long dark hair')) return false;
    } else {
      if (!tail.some(t => t.includes('skin'))) return false;
      if (!finalPrompt.includes('long dark hair')) return false;
    }

    // Verify planPhotoMessage passes string prompt (never object) and binds shotMode + aspect
    let seenPrompt = null;
    const gate = { allowed: true, reasons: [], todayCount: 0, imageProviderAvailable: true, limits: { dailyLimitPerCompanion: 3 } };
    const plan = await planPhotoMessage(
      { companion: { id: 1, name: '小溪', current_scene: '在家', current_mood: 'happy' }, userText, trigger: 'user_request', cooldownState: gate, weather: null },
      {
        llm: async ({ prompt }) => {
          seenPrompt = prompt;
          return JSON.stringify({
            shouldSendPhoto: true,
            mode: 'send_photo',
            photoType: 'casual_daily',
            imagePrompt: 'realistic casual phone snapshot, natural lighting, everyday environment, slightly imperfect framing, safe adult everyday content',
            caption: '刚拍的给你看',
          });
        },
      },
    );
    if (typeof seenPrompt !== 'string' || seenPrompt.includes('[object Object]')) return false;
    if (!plan.shouldSendPhoto || !plan.shotMode || !plan.aspect) return false;
    return decideShotMode({ userText: '发张自拍', currentScene: '海边晚霞' }) === 'ENV_SELFIE';
  },
);

// ── BC-21: Aspect Ratios, 2200 Budget, numberEnv, Anti-Collage & Realism ──────

suite.add(
  'BC-21.1 aspectForShot, numberEnv daily limit, sanitizePhotoPrompt negative-stripping & 2200-char anti-collage, zero plastic candidate terms',
  { bugClassId: 'BC-21', trials: 150 },
  gen.record({
    shotMode: gen.elements(['SELFIE', 'ENV_SELFIE', 'ACTIVITY_POV', 'CANDID', 'SCENERY', '']),
    sceneText: gen.elements(['海边', '高塔', '小巷', '城市夜景', '瀑布']),
    rawDailyEnv: gen.elements(['', '0', 'abc', '-5', '4', undefined]),
    hasNegatedMinor: gen.boolean(),
    hasBareMinor: gen.boolean(),
    paddingLen: gen.int(0, 2400),
    seed: gen.elements(CANDIDATE_SEEDS),
  }),
  ({ shotMode, sceneText, rawDailyEnv, hasNegatedMinor, hasBareMinor, paddingLen, seed }) => {
    const aspect = aspectForShot(shotMode, sceneText);
    if (shotMode === 'SCENERY') {
      const isTall = /(塔|高楼|大厦|巷|瀑布|树|竹|寺|楼梯)/.test(sceneText);
      if (aspect !== (isTall ? '3:4' : '4:3')) return false;
    } else if (aspect !== '3:4') {
      return false;
    }
    if (normalizeAspect('weird') !== '3:4' || normalizeAspect('4:3') !== '4:3') return false;

    const prevEnv = process.env.PHOTO_DAILY_LIMIT_PER_COMPANION;
    try {
      if (rawDailyEnv === undefined) delete process.env.PHOTO_DAILY_LIMIT_PER_COMPANION;
      else process.env.PHOTO_DAILY_LIMIT_PER_COMPANION = rawDailyEnv;
      const { dailyLimitPerCompanion } = getPhotoLimits();
      if (rawDailyEnv === '' || rawDailyEnv === undefined || rawDailyEnv === 'abc') {
        if (dailyLimitPerCompanion !== 3) return false;
      } else if (rawDailyEnv === '0' || rawDailyEnv === '-5') {
        if (dailyLimitPerCompanion !== 0) return false;
      } else if (dailyLimitPerCompanion !== 4) {
        return false;
      }
    } finally {
      if (prevEnv === undefined) delete process.env.PHOTO_DAILY_LIMIT_PER_COMPANION;
      else process.env.PHOTO_DAILY_LIMIT_PER_COMPANION = prevEnv;
    }

    const base = [
      hasNegatedMinor ? 'no minor' : 'young adult woman',
      hasBareMinor ? 'minor' : 'casual cafe table',
      'user@example.com',
      '+8613812345678',
      'a'.repeat(Math.min(1800, paddingLen)),
    ].join(', ');
    const sanitized = sanitizePhotoPrompt(base);
    if (hasBareMinor && sanitized !== '') return false;
    if (!hasBareMinor) {
      if (!sanitized || sanitized.length > 2200) return false;
      if (sanitized.includes('user@example.com') || sanitized.includes('13812345678')) return false;
    }

    const finalOut = buildFinalImagePrompt({
      identityPrompt: 'young adult woman',
      scenePrompt: 'a'.repeat(1600),
      shotMode: 'SELFIE',
    });
    if (!finalOut.includes(ANTI_COLLAGE_PROMPT)) return false;

    const candPrompt = buildIdentityCandidatePrompt({ age: 22, hair_color: '黑色', hair_style: '长发' }, seed);
    if (findPlasticTerms(candPrompt).length !== 0) return false;

    const stickerTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pbt-stickers-'));
    const prevStickerDir = process.env.STICKERS_DIR;
    try {
      fs.writeFileSync(path.join(stickerTmp, 'ok.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
      fs.writeFileSync(path.join(stickerTmp, 'manifest.json'), JSON.stringify({
        stickers: [
          { id: 'disabled_only', file: 'ok.png', tags: ['pbt_disabled_tag'], disabled: true },
          { id: 'enabled_only', file: 'ok.png', tags: ['pbt_enabled_tag'], disabled: false },
        ],
      }));
      process.env.STICKERS_DIR = stickerTmp;
      reloadStickers();
      if (pickSticker('pbt_disabled_tag') !== null) return false;
      return pickSticker('pbt_enabled_tag')?.id === 'enabled_only';
    } finally {
      if (prevStickerDir === undefined) delete process.env.STICKERS_DIR;
      else process.env.STICKERS_DIR = prevStickerDir;
      reloadStickers();
      fs.rmSync(stickerTmp, { recursive: true, force: true });
    }
  },
);

// ── BC-22: Photo Promise Detection & Negation Gate ───────────────────────────

suite.add(
  'BC-22.1 detectPhotoPromise rejects negations, triggers on strong promises, and pairs weak promises with user look requests',
  { bugClassId: 'BC-22', trials: 140 },
  gen.record({
    negated: gen.boolean(),
    kind: gen.elements(['strong', 'weak', 'none']),
    userWantLook: gen.boolean(),
  }),
  ({ negated, kind, userWantLook }) => {
    let assistantText = '今天天气真不错';
    if (negated) {
      assistantText = '现在天太黑了拍不了呢，发不了照片';
    } else if (kind === 'strong') {
      assistantText = '马上拍一张发给你看看';
    } else if (kind === 'weak') {
      assistantText = '那你看吧，别笑我';
    }
    const userText = userWantLook ? '让我看看你的作业呗' : '今天吃啥了';
    const res = detectPhotoPromise(assistantText, userText);

    if (negated) return res.promised === false;
    if (kind === 'strong') return res.promised === true;
    if (kind === 'weak') return res.promised === userWantLook;
    if (res.promised !== false) return false;

    return detectPhotoIntent('发张自拍看看').type === 'strong_photo_request';
  },
);

// ── BC-23: Weather Warmth, OOTD Poses, Dress Conflict & Inbound AES Decrypt ─

suite.add(
  'BC-23.1 classifyThermalTier partitions R; isGarmentSuitableForWeather enforces warmth/occasion; isNaturalOotdPose filters distortion; dress clears top/bottom',
  { bugClassId: 'BC-23', trials: 160 },
  gen.record({
    temp: gen.oneOf(gen.int(-15, 45), gen.elements([NaN, 9, 10, 17, 18, 25, 26])),
    wmo: gen.elements([0, 1, 3, 45, 51, 61, 71, 95, 999]),
    poseKind: gen.elements(['standing', 'lying', 'kneeling', 'close_selfie']),
    garmentKind: gen.elements(['winter_coat', 'summer_tee', 'party_gown']),
    occasion: gen.elements(['daily', 'formal']),
  }),
  ({ temp, wmo, poseKind, garmentKind, occasion }) => {
    const tier = classifyThermalTier(temp);
    const expectTier = (!Number.isFinite(temp) || temp < 10) ? 'cold'
      : temp < 18 ? 'cool'
        : temp < 26 ? 'mild' : 'warm';
    if (tier.tier !== expectTier) return false;
    if (buildWeatherSnapshot(null) !== null || buildWeatherSnapshot({ current: {} }) !== null) return false;
    if (typeof mapWmoCode(wmo).conditionZh !== 'string') return false;

    const garment = garmentKind === 'winter_coat'
      ? { slot: 'outerwear', name: '厚羽绒服', season_group: 'winter', occasion: 'daily' }
      : garmentKind === 'summer_tee'
        ? { slot: 'top', name: '纯棉短袖T恤', season_group: 'summer', occasion: 'daily' }
        : { slot: 'dress', name: '晚礼服', season_group: 'all_season', occasion: 'formal' };
    const weather = { thermalTier: tier.tier };
    const suitable = isGarmentSuitableForWeather(garment, { weather, occasion: occasion === 'formal' ? '晚宴派对' : '日常散步', targetOccasion: occasion });
    if (garmentKind === 'winter_coat' && (tier.tier === 'warm' || tier.tier === 'mild') && suitable) return false;
    if (garmentKind === 'summer_tee' && (tier.tier === 'cold' || tier.tier === 'cool') && suitable) return false;
    if (garmentKind === 'party_gown' && occasion === 'daily' && suitable) return false;

    if (classifyGarmentWarmth(garment) === '') return false;

    const pose = poseKind === 'standing'
      ? { id: 'stand_1', shotMode: 'FULL_BODY', framingLabel: '全身', label: '站姿微笑', posePrompt: 'standing naturally' }
      : poseKind === 'lying'
        ? { id: 'lie_1', shotMode: 'FULL_BODY', framingLabel: '全身', label: '卧姿躺卧', posePrompt: 'lying on bed' }
        : poseKind === 'kneeling'
          ? { id: 'kneel_1', shotMode: 'FULL_BODY', framingLabel: '全身', label: '单膝跪姿', posePrompt: 'kneeling pose' }
          : { id: 'close_1', shotMode: 'CLOSE_SELFIE', framingLabel: '上半身特写', label: '大头', posePrompt: 'headshot' };
    if (isNaturalOotdPose(pose) !== (poseKind === 'standing')) return false;

    if (buildWardrobeComboKey([{ id: 7 }, { id: 3 }, { id: 7 }]) !== '3,7') return false;
    if (!isFullOutfitItem({ slot: 'full_outfit', name: '学院风套装' })) return false;

    const expr1 = pickNonRepeatingExpression(['exprA', 'exprB'], 'pbt_pose_pool');
    const expr2 = pickNonRepeatingExpression(['exprA', 'exprB'], 'pbt_pose_pool');
    if (expr1 === expr2) return false;

    // DB slot exclusivity: wearing a dress must clear active top and bottom items
    const { companion } = createFixtureCompanion(dbm);
    const top = dbm.createWardrobeItem({ companionId: companion.id, slot: 'top', name: '白衬衫' });
    const bot = dbm.createWardrobeItem({ companionId: companion.id, slot: 'bottom', name: '百褶裙' });
    const dress = dbm.createWardrobeItem({ companionId: companion.id, slot: 'dress', name: '碎花连衣裙' });
    dbm.wearWardrobeItem(companion.id, top.id);
    dbm.wearWardrobeItem(companion.id, bot.id);
    dbm.wearWardrobeItem(companion.id, dress.id);
    const wearing = dbm.listWardrobeItems(companion.id, { status: 'wearing' });
    return wearing.length === 1 && wearing[0].id === dress.id;
  },
);

suite.add(
  'BC-23.2 downloadInboundImage decrypts hex & base64 16-byte AES-128-ECB payloads preserving PNG/JPEG/GIF/WEBP magic',
  { bugClassId: 'BC-23', trials: 110 },
  gen.record({
    keyFormat: gen.elements(['hex', 'base64_raw', 'base64_hex']),
    magicKind: gen.elements(['png', 'jpeg', 'gif', 'webp']),
  }),
  async ({ keyFormat, magicKind }) => {
    const keyBytes = crypto.randomBytes(16);
    const header = magicKind === 'png'
      ? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
      : magicKind === 'jpeg'
        ? Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 1, 0, 1])
        : magicKind === 'gif'
          ? Buffer.from('GIF89a0123456789', 'ascii')
          : Buffer.concat([Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'ascii'), Buffer.from('VP8 ')]);
    const cipher = crypto.createCipheriv('aes-128-ecb', keyBytes, null);
    const encrypted = Buffer.concat([cipher.update(header), cipher.final()]);

    const aesKeyStr = keyFormat === 'hex'
      ? keyBytes.toString('hex')
      : keyFormat === 'base64_raw'
        ? keyBytes.toString('base64')
        : Buffer.from(keyBytes.toString('hex'), 'utf8').toString('base64');

    const prevFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(encrypted, { status: 200 });
    try {
      const item = keyFormat === 'hex'
        ? { url: 'https://cdn.example.invalid/img', aeskey: aesKeyStr }
        : { media: { full_url: 'https://cdn.example.invalid/img', aes_key: aesKeyStr } };
      const out = await downloadInboundImage(item);
      const expectedMime = magicKind === 'png' ? 'image/png'
        : magicKind === 'jpeg' ? 'image/jpeg'
          : magicKind === 'gif' ? 'image/gif' : 'image/webp';
      return out?.decrypted === true && out?.mime === expectedMime && Buffer.compare(out.buffer, header) === 0;
    } finally {
      globalThis.fetch = prevFetch;
    }
  },
);

// ── BC-24: 3D Asset Validation & Cross-Origin Proxy Redirect Strip ───────────

suite.add(
  'BC-24.1 validateSplatBuffer, validateGlbBuffer, validateVideoBuffer & validate3dModelBuffer enforce headers, alignment & bounds',
  { bugClassId: 'BC-24', trials: 140 },
  gen.record({
    splatMode: gen.elements(['valid', 'too_short', 'misaligned', 'nan_xyz', 'huge_xyz', 'neg_scale', 'huge_scale']),
    glbValid: gen.boolean(),
    vidKind: gen.elements(['mp4', 'webm', 'bad']),
  }),
  ({ splatMode, glbValid, vidKind }) => {
    const splatLen = splatMode === 'too_short' ? 256 : splatMode === 'misaligned' ? 321 : 320;
    const sbuf = Buffer.alloc(splatLen);
    if (splatLen >= 320) {
      for (let i = 0; i < Math.floor(splatLen / 32); i++) {
        const off = i * 32;
        sbuf.writeFloatLE(0.5, off);
        sbuf.writeFloatLE(0.5, off + 4);
        sbuf.writeFloatLE(0.5, off + 8);
        sbuf.writeFloatLE(1.0, off + 12);
        sbuf.writeFloatLE(1.0, off + 16);
        sbuf.writeFloatLE(1.0, off + 20);
      }
      if (splatMode === 'nan_xyz') sbuf.writeFloatLE(NaN, 0);
      if (splatMode === 'huge_xyz') sbuf.writeFloatLE(2e5, 0);
      if (splatMode === 'neg_scale') sbuf.writeFloatLE(-0.1, 12);
      if (splatMode === 'huge_scale') sbuf.writeFloatLE(2e5, 16);
    }
    const sRes = validateSplatBuffer(sbuf);
    if (splatMode === 'valid' && !sRes.ok) return false;
    if (splatMode !== 'valid' && sRes.ok) return false;

    const glb = Buffer.alloc(64);
    if (glbValid) {
      glb.write('glTF', 0, 'ascii');
      glb.writeUInt32LE(2, 4);
    } else {
      glb.write('glTF', 0, 'ascii');
      glb.writeUInt32LE(1, 4);
    }
    if (validateGlbBuffer(glb).ok !== glbValid) return false;
    if (validate3dModelBuffer(glb, 'model.glb').ok !== glbValid) return false;

    const vbuf = Buffer.alloc(1024);
    if (vidKind === 'mp4') vbuf.write('ftyp', 4, 'ascii');
    else if (vidKind === 'webm') { vbuf[0] = 0x1A; vbuf[1] = 0x45; vbuf[2] = 0xDF; vbuf[3] = 0xA3; }
    const vRes = validateVideoBuffer(vbuf);
    if (vidKind === 'bad' && vRes.ok) return false;
    if (vidKind !== 'bad' && (!vRes.ok || vRes.ext !== vidKind)) return false;

    return MAX_3D_ASSET_BYTES === 40 * 1024 * 1024;
  },
);

suite.add(
  'BC-24.2 proxyAwareFetch strips x-goog-api-key on non-googleapis redirects, switches non-307/308 to GET, and respects maxRedirects',
  { bugClassId: 'BC-24', trials: 100 },
  gen.record({
    statusCode: gen.elements([301, 302, 303, 307, 308]),
    crossOrigin: gen.boolean(),
    loopRedirect: gen.boolean(),
  }),
  async ({ statusCode, crossOrigin, loopRedirect }) => {
    const seenRequests = [];
    let hop = 0;
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        seenRequests.push({
          url: req.url,
          method: req.method,
          apiKey: req.headers['x-goog-api-key'] ?? null,
          body,
        });
        hop++;
        if (loopRedirect || hop === 1) {
          const targetHost = crossOrigin ? 'evil.thirdparty.example' : 'storage.googleapis.com';
          res.writeHead(statusCode, { Location: `http://${targetHost}/dest_${hop}` });
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      });
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const prevProxy = process.env.HTTP_PROXY;
    const prevNoProxy = process.env.NO_PROXY;
    process.env.HTTP_PROXY = `http://127.0.0.1:${port}`;
    delete process.env.NO_PROXY;

    try {
      const startUrl = 'http://generativelanguage.googleapis.com/start';
      if (getProxyUrlFor(startUrl) !== process.env.HTTP_PROXY) return false;
      const resp = await proxyAwareFetch(
        startUrl,
        { method: 'POST', headers: { 'x-goog-api-key': 'SECRET_API_KEY' }, body: 'payload' },
        2,
      );
      if (loopRedirect) {
        return resp.status === statusCode && seenRequests.length === 3;
      }
      if (resp.status !== 200 || seenRequests.length !== 2) return false;
      const second = seenRequests[1];
      if (crossOrigin && second.apiKey !== null) return false;
      if (!crossOrigin && second.apiKey !== 'SECRET_API_KEY') return false;
      const keepMethod = statusCode === 307 || statusCode === 308;
      if (keepMethod && (second.method !== 'POST' || second.body !== 'payload')) return false;
      if (!keepMethod && (second.method !== 'GET' || second.body !== '')) return false;
      return true;
    } finally {
      if (prevProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevProxy;
      if (prevNoProxy === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = prevNoProxy;
      await new Promise(resolve => server.close(resolve));
    }
  },
);

await runStandaloneSuite(suite, import.meta.url);
export default suite;
