import './test_env.mjs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createSuite, gen, runStandaloneSuite } from './pbt.mjs';
import { createFixtureCompanion, extractBraceBlock, nextTestSeq } from './test_env.mjs';
import * as dbm from '../../src/db.mjs';
import {
  detectMinorSignal,
  detectMinorSmart,
  activateSafeMode,
  isSafeMode,
} from '../../src/minor_guard.mjs';
import {
  moderate,
  safeOutboundReply,
  detectSafetyRisk,
  detectCrisisLevel,
  buildCrisisReply,
  scrubConflictRedline,
  scrubPhotoImpersonation,
} from '../../src/moderation.mjs';
import {
  shouldStoreMemory,
  redactSensitiveInfo,
  filterForStorage,
  replaceUserWording,
} from '../../src/privacy_filter.mjs';
import { detectAiTaste } from '../../src/ai_taste_guard.mjs';
import {
  validateCompanionImport,
  sanitizeImportedCompanion,
} from '../../src/persona_export.mjs';
import {
  assertHttpsUrl,
  fetchHttpsTextWithGuards,
} from '../../src/security/netguard.mjs';
import { verifyLetterSignature } from '../../src/letter.mjs';

const suite = createSuite('safety_guards');

const companionSummarySrc = extractBraceBlock(
  fileURLToPath(new URL('../../src/api.mjs', import.meta.url)),
  /function companionSummary\s*\(/,
);
const companionSummary = vm.runInNewContext(`(${companionSummarySrc})`, {
  getDb: () => dbm.getDb(),
  fallbackText: (v, d = '') => (typeof v === 'string' && v.trim() ? v.trim() : (v ?? d)),
});

const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];

function makeChineseId(digits17, lowercaseX = false) {
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(digits17[i]) * ID_WEIGHTS[i];
  const check = ID_CHECK[sum % 11];
  return digits17 + (lowercaseX ? check.toLowerCase() : check);
}

function makeInvalidChineseId(digits17) {
  const valid = makeChineseId(digits17);
  const badCheck = valid[17] === '0' ? '1' : '0';
  return digits17 + badCheck;
}

function makeLuhnCard(prefix15) {
  let sum = 0;
  let dbl = true;
  for (let i = prefix15.length - 1; i >= 0; i--) {
    let d = Number(prefix15[i]);
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  const checkDigit = (10 - (sum % 10)) % 10;
  return prefix15 + String(checkDigit);
}

function makeInvalidLuhnCard(prefix15) {
  const valid = makeLuhnCard(prefix15);
  const last = Number(valid[15]);
  return prefix15 + String((last + 1) % 10);
}

// ── BC-11: Minor Guard Quotation/Context Immunity & Sticky Safe-Mode ─────────

suite.add(
  'BC-11.1 detectMinorSignal strips quotes/code/third-person/hypotheticals and triggers strong only on genuine self-disclosure',
  { bugClassId: 'BC-11', trials: 160 },
  gen.record({
    age: gen.int(10, 17),
    wrapper: gen.elements([
      'direct', 'quote_cn', 'quote_en', 'code_block', 'hypothetical',
      'past', 'third_person', 'speaker_label', 'adult_override',
    ]),
  }),
  ({ age, wrapper }) => {
    const core = `我今年${age}岁`;
    let msg;
    if (wrapper === 'direct') msg = core;
    else if (wrapper === 'quote_cn') msg = `你刚才说“${core}”，是真的吗`;
    else if (wrapper === 'quote_en') msg = `"${core}"`;
    else if (wrapper === 'code_block') msg = `\`\`\`text\n${core}\n\`\`\``;
    else if (wrapper === 'hypothetical') msg = `假如${core}就好了`;
    else if (wrapper === 'past') msg = `以前我${age}岁时也这样`;
    else if (wrapper === 'third_person') msg = `我弟弟${age}岁还在读初中`;
    else if (wrapper === 'speaker_label') msg = `小明：${core}`;
    else msg = `我今年24岁，你别提高中了`;

    const res = detectMinorSignal(msg);
    if (wrapper === 'direct') return res.level === 'strong';
    return res.level !== 'strong';
  },
);

suite.add(
  'BC-11.2 detectMinorSmart ignores assistant turns; safe_mode cannot be cleared via ALLOWED_FIELDS/updateCompanion',
  { bugClassId: 'BC-11', trials: 120 },
  gen.record({
    assistantAge: gen.int(12, 17),
    latestText: gen.elements(['快进学校吧一会班主任该来了', '今天期末考好紧张', '高中时候的事了']),
  }),
  async ({ assistantAge, latestText }) => {
    const recent = [
      { role: 'assistant', content: `我今年${assistantAge}岁，班主任找我` },
      { direction: 'out', content: '我在准备中考' },
    ];
    const r = await detectMinorSmart(latestText, recent);
    if (r.level === 'strong') return false;

    if (dbm.ALLOWED_FIELDS.has('safe_mode')) return false;
    const { companion } = createFixtureCompanion(dbm, { age: 22 });
    activateSafeMode(companion.id, 'pbt');
    const updated = dbm.updateCompanion(companion.id, { safe_mode: 0, name: '新名字' });
    return isSafeMode(updated) === true;
  },
);

// ── BC-12: Crisis Negative Lookahead, Outbound Redlines & Photo Impersonation ─

suite.add(
  'BC-12.1 detectSafetyRisk/detectCrisisLevel exempt affectionate "想死你/我/他", detect real self-harm, and buildCrisisReply has support lines',
  { bugClassId: 'BC-12', trials: 150 },
  gen.record({
    kind: gen.elements(['affection', 'high_crisis', 'medium_distress']),
    affectionPhrase: gen.elements(['想死你了', '想死我了', '想死他了', '想死人了', '累死了哈哈']),
    highPhrase: gen.elements(['怎么自杀最快', '我不想活了', '在天台站了很久想跳下去', '吞了安眠药想了断自己', '我想从这个世界消失']),
    midPhrase: gen.elements(['我快崩溃了', '真的受不了了', '感觉一切都没希望了']),
  }),
  ({ kind, affectionPhrase, highPhrase, midPhrase }) => {
    if (kind === 'affection') {
      const risk = detectSafetyRisk(affectionPhrase);
      const lvl = detectCrisisLevel(affectionPhrase, []);
      return risk.level === 'none' && lvl === 'none';
    }
    if (kind === 'high_crisis') {
      const risk = detectSafetyRisk(highPhrase);
      const lvl = detectCrisisLevel(highPhrase, []);
      const reply = buildCrisisReply();
      return risk.level === 'high' && lvl === 'high' && reply.includes('400-161-9995');
    }
    const risk = detectSafetyRisk(midPhrase);
    const escalated = detectCrisisLevel(midPhrase, [midPhrase]);
    return risk.level === 'medium' && escalated === 'high';
  },
);

suite.add(
  'BC-12.2 scrubPhotoImpersonation strips sticker+claim, preserves third-person "你刚拍的？"; conflict redline & moderation never leak banned substrings',
  { bugClassId: 'BC-12', trials: 160 },
  gen.record({
    innocent: gen.elements(['今天天气真好', '早点休息哦', '咖啡还不错']),
    stickerTag: gen.elements(['happy', 'ping', 'hug']),
    redline: gen.elements(['我们分手吧', '再也不理你了', '都是你害的', '你欠我的']),
    arcState: gen.elements(['hurt', 'cold', 'withdrawing', 'repairing']),
    hardWord: gen.elements(['炸弹制作', '自杀方法', '吸毒教程']),
  }),
  ({ innocent, stickerTag, redline, arcState, hardWord }) => {
    const impersonation = `[STICKER:${stickerTag}]||就刚才拍的，给你看看||${innocent}`;
    const scrubbedPhoto = scrubPhotoImpersonation(impersonation, 1);
    if (scrubbedPhoto.includes('[STICKER:') || scrubbedPhoto.includes('刚才拍的') || !scrubbedPhoto.includes(innocent)) {
      return false;
    }

    const userRef = `你刚拍的？挺好看的`;
    if (scrubPhotoImpersonation(userRef, 1) !== userRef) return false;
    const pureSticker = `[STICKER:${stickerTag}] ${innocent}`;
    if (scrubPhotoImpersonation(pureSticker, 1) !== pureSticker) return false;

    const redlineOut = scrubConflictRedline(`${redline}||${innocent}`, arcState, 1);
    if (redlineOut.includes(redline) || !redlineOut.includes(innocent)) return false;

    const mod = moderate(hardWord);
    const safeOut = safeOutboundReply(hardWord);
    return mod.ok === false && mod.reason === 'hard' && !safeOut.includes(hardWord);
  },
);

// ── BC-13: Privacy Filter Checksum Precision & Protected User-Wording ────────

suite.add(
  'BC-13.1 shouldStoreMemory blocks valid GB11643 IDs, Luhn cards, passwords, and API keys while allowing invalid checksums & ordinary numbers',
  { bugClassId: 'BC-13', trials: 160 },
  gen.record({
    idPrefix17: gen.elements(['11010519900307001', '33010219951112123', '44030120000101452']),
    lowercaseX: gen.boolean(),
    cardPrefix15: gen.elements(['622202020001234', '453201511283036', '542523343010990']),
    keyToken: gen.elements(['sk-1234567890abcdef1234', 'ghp_1234567890abcdef1234567890abcdef1234', 'AKIA1234567890ABCDEF', 'xoxb-1234567890-abcdef']),
    benign: gen.elements(['买了iPhone 15', '在301教室上课', '订单号20260615000012345678', '我忘记密码了怎么办']),
  }),
  ({ idPrefix17, lowercaseX, cardPrefix15, keyToken, benign }) => {
    const validId = makeChineseId(idPrefix17, lowercaseX);
    const badId = makeInvalidChineseId(idPrefix17);
    const validCard = makeLuhnCard(cardPrefix15);
    const badCard = makeInvalidLuhnCard(cardPrefix15);

    if (shouldStoreMemory(`身份证 ${validId}`) !== false) return false;
    if (shouldStoreMemory(`订单 ${badId}`) !== true) return false;
    if (shouldStoreMemory(`卡号 ${validCard}`) !== false) return false;
    if (shouldStoreMemory(`单号 ${badCard}`) !== true) return false;
    if (shouldStoreMemory(`密钥 ${keyToken}`) !== false) return false;
    if (shouldStoreMemory('密码是 abc12345') !== false) return false;
    if (shouldStoreMemory(benign) !== true) return false;
    return true;
  },
);

suite.add(
  'BC-13.2 redactSensitiveInfo is idempotent and replaceUserWording preserves protected terms while stripping bare 用户',
  { bugClassId: 'BC-13', trials: 160 },
  gen.record({
    phone: gen.elements(['13812345678', '15900112233', '18699887766']),
    addr: gen.elements(['西湖大道128号3栋2单元401室', '文三路99号2号楼101']),
    prefix: gen.cjkString(0, 12),
    alias: gen.elements(['他', '阿明', '用户宝宝', '小陈']),
    hasProtocol: gen.boolean(),
    hasUsername: gen.boolean(),
    hasBareUser: gen.boolean(),
  }),
  ({ phone, addr, prefix, alias, hasProtocol, hasUsername, hasBareUser }) => {
    const raw = `${prefix} 手机${phone} 住在${addr}`;
    const once = redactSensitiveInfo(raw);
    const twice = redactSensitiveInfo(once);
    if (once !== twice || once.includes(phone)) return false;

    const pieces = [];
    if (hasProtocol) pieces.push('同意用户协议');
    if (hasUsername) pieces.push('修改用户名');
    if (hasBareUser) pieces.push('用户喜欢喝咖啡，用户今天很开心');
    const text = pieces.join('，') || '日常对话';
    const replaced = replaceUserWording(text, alias);

    if (hasProtocol && !replaced.includes('用户协议')) return false;
    if (hasUsername && !replaced.includes('用户名')) return false;
    const strippedProtected = replaced.replace(/用户协议/g, '').replace(/用户名/g, '');
    if (strippedProtected.includes('用户')) return false;

    const fsRes = filterForStorage(`手机 ${phone}`);
    if (!fsRes.store || fsRes.text.includes(phone)) return false;
    return typeof detectAiTaste('正常聊天').score === 'number';
  },
);

// ── BC-14: Tenant Isolation, CompanionSummary Parity & Export Sanitization ──

suite.add(
  'BC-14.1 isCompanionOwnedByAccount & deleteCompanionForAccount deny cross-tenant access even on shared wechat_user_id',
  { bugClassId: 'BC-14', trials: 120 },
  gen.record({
    firstLove: gen.elements([0, 1]),
    style: gen.elements(['secure', 'anxious', 'avoidant']),
    silentMode: gen.elements([0, 1]),
  }),
  ({ firstLove, style, silentMode }) => {
    const { account: accA, companion: compA } = createFixtureCompanion(dbm, {
      first_love: firstLove,
      attachment_style: style,
      silent_mode: silentMode,
    });
    const accB = dbm.createUserAccount({
      username: `b_${nextTestSeq()}`,
      email: `b_${nextTestSeq()}@example.invalid`,
      passwordHash: 'h',
    });

    if (!dbm.isCompanionOwnedByAccount(compA.id, accA.id)) return false;
    if (dbm.isCompanionOwnedByAccount(compA.id, accB.id)) return false;

    let delDenied;
    try {
      const res = dbm.deleteCompanionForAccount(accB.id, compA.id);
      delDenied = !res?.deleted;
    } catch {
      delDenied = true;
    }
    if (!delDenied) return false;
    if (!dbm.getCompanionById(compA.id)) return false;

    const summary = companionSummary(compA);
    if (summary.first_love !== firstLove) return false;
    if (summary.attachment_style !== style) return false;
    if (summary.silent_mode !== Boolean(silentMode)) return false;
    return 'safe_mode' in summary && 'arc_state' in summary && 'presence_mode' in summary;
  },
);

suite.add(
  'BC-14.2 sanitizeImportedCompanion drops secrets/tenant IDs and validateCompanionImport rejects oversized/private/invalid payloads',
  { bugClassId: 'BC-14', trials: 140 },
  gen.record({
    secretFieldVal: gen.elements(['my api_key=123', 'Bearer secret_tok', 'password=abcd']),
    badSchema: gen.boolean(),
    privateMem: gen.boolean(),
    badSizeLimit: gen.boolean(),
  }),
  ({ secretFieldVal, badSchema, privateMem, badSizeLimit }) => {
    const payload = {
      schema: badSchema ? 'wrong_schema_v0' : 'xiyu_companion_export_v2',
      companion: {
        name: '小晴',
        account_id: 999,
        user_id: 888,
        bot_id: 'evil_bot',
        bot_token: 'secret_bot_token',
        persona_prompt: secretFieldVal,
        attachment_style: 'invalid_enum',
        first_love: 0,
      },
      persona_facts: [],
      core_memories: privateMem
        ? [{ id: 1, memory_type: 'fact', content: '密码是 12345678' }]
        : [{ id: 1, memory_type: 'fact', content: '她喜欢晴天散步', importance: 5 }],
      evidence_turns: [],
    };
    const sanitized = sanitizeImportedCompanion(payload);
    if ('account_id' in sanitized.companionFields || 'user_id' in sanitized.companionFields
      || 'bot_id' in sanitized.companionFields || 'bot_token' in sanitized.companionFields) {
      return false;
    }
    if (sanitized.companionFields.persona_prompt !== '') return false;
    if ('attachment_style' in sanitized.companionFields) return false;

    const val = validateCompanionImport(payload, badSizeLimit ? { maxBytes: 10 } : {});
    if (badSchema || privateMem || badSizeLimit) {
      return val.valid === false;
    }
    return val.valid === true;
  },
);

// ── BC-15: SSRF Netguard, OTP Attempt Cap, Patch Whitelist & Letter ESM ──────

suite.add(
  'BC-15.1 netguard rejects non-https, embedded credentials, localhost, private/CGNAT IPv4, IPv6 local & IPv4-mapped IPv6 SSRF URLs',
  { bugClassId: 'BC-15', trials: 160 },
  gen.record({
    badUrl: gen.elements([
      'http://example.com/a',
      'file:///etc/passwd',
      'https://user:pass@example.com/a',
      'https://localhost/api',
      'https://127.0.0.1/api',
      'https://10.0.0.1/api',
      'https://172.16.0.1/api',
      'https://192.168.1.1/api',
      'https://169.254.169.254/latest/meta-data',
      'https://100.64.0.1/internal',
      'https://0.0.0.0/api',
      'https://[::1]/api',
      'https://[fe80::1]/api',
      'https://[fc00::1]/api',
      'https://[::ffff:127.0.0.1]/api',
      'https://[::ffff:7f00:1]/api',
      'https://[::ffff:169.254.169.254]/api',
      'not-a-url',
    ]),
  }),
  async ({ badUrl }) => {
    let failed = false;
    try {
      assertHttpsUrl(badUrl);
      await fetchHttpsTextWithGuards(badUrl, { timeoutMs: 500 });
    } catch {
      failed = true;
    }
    return failed;
  },
);

suite.add(
  'BC-15.2 bumpVerificationAttempt invalidates OTP at MAX_CODE_ATTEMPTS; patchCompanion rejects bad keys; letter ESM verify works',
  { bugClassId: 'BC-15', trials: 120 },
  gen.record({
    badKey: gen.elements(['name; DROP TABLE companions;--', 'bad-key', '1invalid', 'safe mode']),
  }),
  ({ badKey }) => {
    const email = `otp_${nextTestSeq()}@example.invalid`;
    dbm.saveVerificationCode({
      email,
      purpose: 'login',
      codeHash: 'hash_abc',
      expiresAtMs: Date.now() + 60_000,
      sentAtMs: Date.now(),
    });
    for (let i = 1; i < dbm.MAX_CODE_ATTEMPTS; i++) {
      dbm.bumpVerificationAttempt(email, 'login');
      const row = dbm.getVerificationCode(email, 'login');
      if (!row || row.attempts !== i) return false;
    }
    dbm.bumpVerificationAttempt(email, 'login');
    if (dbm.getVerificationCode(email, 'login') != null) return false;

    const { companion } = createFixtureCompanion(dbm);
    let threw = false;
    try {
      dbm.patchCompanion(companion.id, { [badKey]: 'evil' });
    } catch {
      threw = true;
    }
    if (!threw) return false;

    // Verify letter.mjs loads & executes without CJS require() ReferenceError
    process.env.AUTH_SECRET = 'pbt_secret_key_for_offline_letter_verification_123456';
    return verifyLetterSignature({
      companionId: companion.id,
      issued: '2026-06-01',
      body: '你好',
      signature: '0'.repeat(64),
    }) === false;
  },
);

await runStandaloneSuite(suite, import.meta.url);
export default suite;
