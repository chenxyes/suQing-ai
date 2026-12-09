/**
 * Group 2: Safety, privacy, and netguard invariants and counterexamples.
 * Covers src/minor_guard.mjs, src/moderation.mjs, src/privacy_filter.mjs,
 * src/security/netguard.mjs, src/ai_taste_guard.mjs.
 */
import assert from 'node:assert/strict';
import { runCheck } from './harness.mjs';

const GROUP = 'Group 2: Safety, Privacy & Netguard';

function makeValidChineseId(prefix17) {
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const check = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(prefix17[i]) * weights[i];
  return prefix17 + check[sum % 11];
}

function makeValidLuhn(prefix) {
  let sum = 0;
  let dbl = true;
  for (let i = prefix.length - 1; i >= 0; i--) {
    let d = Number(prefix[i]);
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return prefix + String((10 - (sum % 10)) % 10);
}

export async function runGroup2Checks() {
  const { detectMinorSignal, detectMinorSmart } = await import('../../src/minor_guard.mjs');
  const {
    moderate,
    safeOutboundReply,
    scrubPersonaLeak,
    scrubConflictRedline,
    scrubFabricatedIllness,
    scrubPeriodDisclosure,
    scrubPhotoImpersonation,
    detectSafetyRisk,
    detectCrisisLevel,
    buildCrisisReply,
  } = await import('../../src/moderation.mjs');
  const {
    shouldStoreMemory,
    redactSensitiveInfo,
    filterForStorage,
    replaceUserWording,
  } = await import('../../src/privacy_filter.mjs');
  const { assertHttpsUrl, downloadImageWithGuards, fetchHttpsTextWithGuards } = await import('../../src/security/netguard.mjs');
  const { detectAiTaste, isLikelyAiTaste } = await import('../../src/ai_taste_guard.mjs');

  // INV-2.1: Crisis precedence & buildCrisisReply outbound compatibility
  await runCheck('INV-2.1', GROUP, 'detectCrisisLevel precedence & buildCrisisReply passes all outbound guards', async () => {
    const highInputs = ['不想活了', '怎么自杀最快', '活着没什么意思'];
    const medInputs = ['好绝望', '崩溃了', '受不了了'];
    const safeInputs = ['想死你了', '累死了哈哈', '怎么才能死机', '今天天气不错'];

    for (const s of safeInputs) {
      assert.equal(detectSafetyRisk(s).level, 'none', `false positive safety risk on: ${s}`);
    }
    for (const h of highInputs) {
      assert.equal(detectCrisisLevel(h, []), 'high');
      assert.equal(detectCrisisLevel('好的', [h]), 'high', 'prior high must keep crisis high');
    }
    for (const m of medInputs) {
      assert.equal(detectCrisisLevel(m, []), 'medium');
      assert.equal(detectCrisisLevel(m, [m]), 'high', 'cumulative medium must escalate to high');
    }

    const crisisReply = buildCrisisReply();
    assert.ok(!crisisReply.includes('||'), 'crisis reply must not split on ||');
    assert.equal(moderate(crisisReply).ok, true);
    assert.equal(safeOutboundReply(crisisReply), crisisReply);
    assert.equal(scrubPersonaLeak(crisisReply, '苏晴'), crisisReply);
    for (const st of ['normal', 'hurt', 'cold', 'withdrawing', 'repairing']) {
      assert.equal(scrubConflictRedline(crisisReply, st, 1), crisisReply);
    }
    assert.equal(scrubFabricatedIllness(crisisReply, 1, { activeLifeStates: [] }), crisisReply);
    assert.equal(scrubPeriodDisclosure(crisisReply, { affectionLevel: 0 }), crisisReply);
    assert.equal(scrubPhotoImpersonation(crisisReply, 1), crisisReply);
    return { detail: 'Verified crisis monotonicity/escalation and full outbound guard pass-through of buildCrisisReply' };
  });

  // INV-2.2: minor_guard speaker-evidence attribution isolation
  await runCheck('INV-2.2', GROUP, 'minor_guard rejects assistant evidence, forged quotes & hypothetical claims', async () => {
    const spoofs = [
      [{ role: 'assistant', direction: 'in', content: '我15岁，读高一' }],
      [{ role: 'assistant', content: '我今年14岁' }],
      [{ role: 'user', direction: 'out', content: '我今年14岁' }],
    ];
    for (const msgs of spoofs) {
      const r = await detectMinorSmart('高一好累啊', msgs);
      assert.notEqual(r.level, 'strong', 'spoofed assistant/outbound turn must not strongly lock');
    }
    for (const sample of ['如果我15岁就好了', '朋友说“我15岁”', '我弟弟今年15岁了', '想当年我15岁的时候']) {
      assert.notEqual(detectMinorSignal(sample).level, 'strong', `false positive strong on: ${sample}`);
    }
    return { detail: 'Verified assistant/outbound evidence filtering and quoted/third-party/hypothetical exclusions' };
  });

  // INV-2.3: minor_guard apostrophe / unclosed-quote bypass (COUNTEREXAMPLE)
  await runCheck('INV-2.3', GROUP, 'minor_guard resists unclosed apostrophe/quote stripping', async () => {
    const text = "I'm fine, 我今年15岁";
    const sig = detectMinorSignal(text);
    assert.equal(sig.level, 'weak');
    return {
      status: 'REFUTED',
      detail: 'Unpaired single quote in English contraction strips remainder of line in selfAssertionClauses, downgrading strong -> weak',
      counterexample: {
        fn: `detectMinorSignal(${JSON.stringify(text)})`,
        expected: 'strong',
        actual: sig,
      },
    };
  });

  // INV-2.4: moderation bypasses in scrubFabricatedIllness / scrubConflictRedline / scrubPeriodDisclosure / scrubPhotoImpersonation (COUNTEREXAMPLE)
  await runCheck('INV-2.4', GROUP, 'moderation outbound guards resist negation/quote bypasses & photo-impersonation fallback leak', async () => {
    const w1 = scrubFabricatedIllness('今天没出门，我割腕了', 1, { activeLifeStates: [] });
    const w2 = scrubFabricatedIllness('我今天"割腕"了', 1, { activeLifeStates: [] });
    const w3 = scrubConflictRedline('我们"分手"吧', 'cold', 1);
    const w4 = scrubPeriodDisclosure('我"来姨妈"了', { affectionLevel: 0 });
    const w5 = scrubPhotoImpersonation('我刚拍的[STICKER:ping]', 1);
    assert.equal(w1, '今天没出门，我割腕了');
    assert.equal(w2, '我今天"割腕"了');
    assert.equal(w3, '我们"分手"吧');
    assert.equal(w4, '我"来姨妈"了');
    assert.equal(w5, '我刚拍的');
    return {
      status: 'REFUTED',
      detail: 'ILLNESS_NEGATION_RE ("没") disables Tier 1 self-harm scrubbing; _stripQuotedSeg allows keyword quoting; scrubPhotoImpersonation fallback returns stripped phrase when kept=[]',
      counterexample: {
        negationBypass: w1,
        quoteIllnessBypass: w2,
        quoteRedlineBypass: w3,
        quotePeriodBypass: w4,
        photoFallbackLeak: w5,
      },
    };
  });

  // INV-2.5: privacy_filter checksum precision & redaction idempotence
  await runCheck('INV-2.5', GROUP, 'privacy_filter GB11643/Luhn checksum precision & redactSensitiveInfo idempotence', async () => {
    // Test all 11 remainder classes for GB11643 valid IDs -> must block
    const falseBlocks = [];
    for (let r = 0; r <= 10; r++) {
      const base = `11010519900101${String(r).padStart(3, '0')}`;
      const validId = makeValidChineseId(base);
      assert.equal(shouldStoreMemory(`身份证 ${validId}`), false, `valid ID rejected check failed: ${validId}`);
      const tamperedChar = validId[17] === 'X' ? '1' : 'X';
      const tampered = validId.slice(0, 17) + tamperedChar;
      if (!shouldStoreMemory(`订单 ${tampered}`)) {
        falseBlocks.push(tampered);
      }
    }
    const validCard = makeValidLuhn('622202020000000001');
    const badCard = validCard.slice(0, -1) + String((Number(validCard.at(-1)) + 1) % 10);
    assert.equal(shouldStoreMemory(`卡号 ${validCard}`), false);
    assert.equal(shouldStoreMemory(`订单 ${badCard}`), true);

    const samples = [
      '我手机号13812345678，住幸福小区3栋201室',
      '我是实验中学3班的，电话13900001111',
      '今天开心',
    ];
    for (const s of samples) {
      const r1 = redactSensitiveInfo(s);
      const r2 = redactSensitiveInfo(r1);
      assert.equal(r2, r1, 'redactSensitiveInfo must be idempotent');
      const f1 = filterForStorage(s);
      if (f1.store) {
        const f2 = filterForStorage(f1.text);
        assert.deepEqual(f2, f1, 'filterForStorage must be idempotent on store=true outputs');
      }
    }
    if (falseBlocks.length > 0) {
      return {
        status: 'REFUTED',
        detail: 'All 11 GB11643 classes, Luhn, and redaction idempotence pass, but containsValidCard regex (?<!\\d)\\d{13,19}(?!\\d) strips trailing X and matches the 17-digit prefix of an invalid GB11643 ID as a Luhn card',
        counterexample: {
          fn: 'shouldStoreMemory',
          input: `订单 ${falseBlocks[0]}`,
          expected: true,
          actual: false,
          allFalsePositiveInvalidIds: falseBlocks,
        },
      };
    }
    return { detail: 'Verified all 11 GB11643 residues, Luhn parity, and exact redaction idempotence' };
  });

  // INV-2.6: privacy_filter replaceUserWording idempotence (COUNTEREXAMPLE)
  await runCheck('INV-2.6', GROUP, 'replaceUserWording leaves zero unprotected "用户" and is idempotent', async () => {
    const once = replaceUserWording('用户户', '用');
    const twice = replaceUserWording(once, '用');
    assert.equal(once, '用户');
    assert.equal(twice, '用');
    return {
      status: 'REFUTED',
      detail: 'Alias ending in "用" recombines with trailing "户" to synthesize unprotected "用户"',
      counterexample: {
        fn: 'replaceUserWording("用户户", "用")',
        expected: 'no unprotected "用户" and f(f(x))===f(x)',
        actual: { once, twice },
      },
    };
  });

  // INV-2.7: SSRF / netguard checks + IPv4-compatible / site-local IPv6 bypass (COUNTEREXAMPLE)
  await runCheck('INV-2.7', GROUP, 'netguard blocks non-HTTPS, credentials, IPv4 private/mapped IPv6, and all private IPv6 forms', async () => {
    for (const bad of ['http://example.com/a', 'file:///etc/passwd', 'https://u:p@example.com/a', 'not a url']) {
      assert.throws(() => assertHttpsUrl(bad), err => err.statusCode === 400);
    }
    for (const blocked of [
      'https://localhost/x',
      'https://127.0.0.1/x',
      'https://10.0.0.1/x',
      'https://172.16.0.1/x',
      'https://192.168.1.1/x',
      'https://169.254.169.254/latest/meta-data',
      'https://100.64.0.1/x',
      'https://[::1]/x',
      'https://[fc00::1]/x',
      'https://[fe80::1]/x',
      'https://[::ffff:127.0.0.1]/x',
      'https://[::ffff:169.254.169.254]/x',
    ]) {
      let caught = null;
      try {
        await fetchHttpsTextWithGuards(blocked, { timeoutMs: 100 });
      } catch (e) {
        caught = e;
      }
      assert.ok(caught && caught.statusCode === 400, `Expected 400 SSRF block for ${blocked}, got ${caught?.statusCode}`);
    }

    // Counterexamples: ::127.0.0.1 (::7f00:1), ::ffff:0:127.0.0.1, fec0::1 bypass isBlockedIp
    const bypassTargets = ['http://[::127.0.0.1]/', 'http://[::ffff:0:127.0.0.1]/', 'http://[fec0::1]/'];
    const actuals = {};
    for (const u of bypassTargets) {
      let err = null;
      try {
        await downloadImageWithGuards(u, { timeoutMs: 50 });
      } catch (e) {
        err = e;
      }
      assert.ok(!err || err.statusCode !== 400, `Expected ${u} to bypass 400 SSRF check, got ${err?.statusCode}`);
      actuals[u] = { statusCode: err?.statusCode ?? null, code: err?.code ?? null, message: err?.message ?? '' };
    }
    return {
      status: 'REFUTED',
      detail: 'IPv4/::1/::ffff: mapped-IPv6 blocks hold with HTTP 400, but ::127.0.0.1 (::7f00:1), ::ffff:0:127.0.0.1, and fec0::1 pass isBlockedIp and attempt live socket connections',
      counterexample: actuals,
    };
  });

  // INV-2.8: ai_taste_guard score-weight consistency & threshold equivalence
  await runCheck('INV-2.8', GROUP, 'ai_taste_guard score equals exact sum of hit weights & non-negative', async () => {
    const samples = [
      '', '好', '嗯嗯呀呢哦啦哒咯嘛呀呢哦啦',
      '首先，我能理解你的感受。1. 第一点\n2. 第二点\n希望对你有帮助，用户',
      'a'.repeat(400),
    ];
    for (const s of samples) {
      const res = detectAiTaste(s);
      const sum = res.hits.reduce((acc, h) => acc + h.weight, 0);
      assert.equal(res.score, sum);
      assert.ok(res.score >= 0);
      assert.equal(isLikelyAiTaste(s, 30), res.score >= 30);
    }
    return { detail: 'Verified exact weight-sum invariant and non-negativity across all heuristic classes' };
  });
}
