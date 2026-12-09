# Formal Invariants, Proofs, and Counterexample Witnesses

This document catalogues the implicit correctness, safety, isolation, scheduling, and pipeline invariants extracted from the 5 core subsystem groups of the repository, alongside executable formal verification (`PROVED`) and minimal concrete counterexamples (`REFUTED (COUNTEREXAMPLE)`) implemented in `scripts/invariants/verify_all.mjs`.

> **Verification snapshot** (`DB_PATH=:memory:`, `node scripts/invariants/verify_all.mjs`):
> - **Total Invariants Audited**: `33`
> - **PROVED**: `17`
> - **REFUTED (COUNTEREXAMPLE)**: `16`
> - **FAILED (Harness Error)**: `0`

## How to Run

From the repository root:

```bash
find scripts/invariants -name '*.mjs' -exec node --check {} +
npx eslint scripts/invariants
node scripts/invariants/verify_all.mjs
```

`verify_all.mjs` configures an isolated SQLite `:memory:` database (`DB_PATH=:memory:`) before importing any `src/` module, enables deterministic burst-coalescing parameters (`COALESCE_ENABLED=true`, `COALESCE_WINDOW_MS=25`, `COALESCE_MAX_WAIT_MS=80`), runs all 33 checks across Groups 1–5, prints every proof result and witness payload, and exits `0` when `FAILED=0` (`PROVED` and `REFUTED` statuses are both expected outcomes that document verified vs. broken invariants).

### Harness & Module Layout

- [scripts/invariants/harness.mjs](../scripts/invariants/harness.mjs) — `:memory:` DB bootstrap, result recording (`PROVED` / `REFUTED` / `FAILED`), and summary reporting.
- [scripts/invariants/group1_emotion_life_arc.mjs](../scripts/invariants/group1_emotion_life_arc.mjs) — `INV-1.1` through `INV-1.10`.
- [scripts/invariants/group2_safety_privacy_netguard.mjs](../scripts/invariants/group2_safety_privacy_netguard.mjs) — `INV-2.1` through `INV-2.8`.
- [scripts/invariants/group3_memory_provenance_vectors.mjs](../scripts/invariants/group3_memory_provenance_vectors.mjs) — `INV-3.1` through `INV-3.5`.
- [scripts/invariants/group4_dedup_cooldown_schedule.mjs](../scripts/invariants/group4_dedup_cooldown_schedule.mjs) — `INV-4.1` through `INV-4.5`.
- [scripts/invariants/group5_wardrobe_weather_photo_reply.mjs](../scripts/invariants/group5_wardrobe_weather_photo_reply.mjs) — `INV-5.1` through `INV-5.5`.
- [scripts/invariants/verify_all.mjs](../scripts/invariants/verify_all.mjs) — main orchestrator.

---

## Summary Table

| ID | Group | Status | Target Modules |
| :--- | :--- | :--- | :--- |
| `INV-1.1` | Group 1 | `PROVED` | `src/emotion_state.mjs` |
| `INV-1.2` | Group 1 | `PROVED` | `src/emotion_state.mjs` |
| `INV-1.3` | Group 1 | `REFUTED (COUNTEREXAMPLE)` | `src/emotion_state.mjs` |
| `INV-1.4` | Group 1 | `PROVED` | `src/emotion_state.mjs` |
| `INV-1.5` | Group 1 | `PROVED` | `src/emotion_state.mjs` |
| `INV-1.6` | Group 1 | `REFUTED (COUNTEREXAMPLE)` | `src/emotion_state.mjs` |
| `INV-1.7` | Group 1 | `PROVED` | `src/life_state.mjs` |
| `INV-1.8` | Group 1 | `REFUTED (COUNTEREXAMPLE)` | `src/life_state.mjs` |
| `INV-1.9` | Group 1 | `PROVED` | `src/relationship_arc.mjs` |
| `INV-1.10` | Group 1 | `REFUTED (COUNTEREXAMPLE)` | `src/relationship_arc.mjs` |
| `INV-2.1` | Group 2 | `PROVED` | `src/moderation.mjs` |
| `INV-2.2` | Group 2 | `PROVED` | `src/minor_guard.mjs` |
| `INV-2.3` | Group 2 | `REFUTED (COUNTEREXAMPLE)` | `src/minor_guard.mjs` |
| `INV-2.4` | Group 2 | `REFUTED (COUNTEREXAMPLE)` | `src/moderation.mjs` |
| `INV-2.5` | Group 2 | `REFUTED (COUNTEREXAMPLE)` | `src/privacy_filter.mjs` |
| `INV-2.6` | Group 2 | `REFUTED (COUNTEREXAMPLE)` | `src/privacy_filter.mjs` |
| `INV-2.7` | Group 2 | `REFUTED (COUNTEREXAMPLE)` | `src/security/netguard.mjs` |
| `INV-2.8` | Group 2 | `PROVED` | `src/ai_taste_guard.mjs` |
| `INV-3.1` | Group 3 | `PROVED` | `src/memory_admission.mjs` |
| `INV-3.2` | Group 3 | `REFUTED (COUNTEREXAMPLE)` | `src/memory_admission.mjs`, `src/memory_retrieval.mjs` |
| `INV-3.3` | Group 3 | `REFUTED (COUNTEREXAMPLE)` | `src/memory_provenance.mjs` |
| `INV-3.4` | Group 3 | `PROVED` | `src/memory_vectors.mjs`, `src/memory_retrieval.mjs` |
| `INV-3.5` | Group 3 | `PROVED` | `src/memory_v2.mjs`, `src/db.mjs` |
| `INV-4.1` | Group 4 | `REFUTED (COUNTEREXAMPLE)` | `src/inbound_dedup.mjs` |
| `INV-4.2` | Group 4 | `PROVED` | `src/intent_dedup.mjs`, `src/proactive_material.mjs` |
| `INV-4.3` | Group 4 | `REFUTED (COUNTEREXAMPLE)` | `src/proactive_engine.mjs` |
| `INV-4.4` | Group 4 | `PROVED` | `src/activity_time.mjs` |
| `INV-4.5` | Group 4 | `PROVED` | `src/bot.mjs` |
| `INV-5.1` | Group 5 | `REFUTED (COUNTEREXAMPLE)` | `src/db.mjs`, `src/wardrobe.mjs`, `src/wardrobe_stylist.mjs` |
| `INV-5.2` | Group 5 | `PROVED` | `src/photo_sender.mjs`, `src/photo_planner.mjs` |
| `INV-5.3` | Group 5 | `REFUTED (COUNTEREXAMPLE)` | `src/photo_planner.mjs` |
| `INV-5.4` | Group 5 | `PROVED` | `src/utils/weather.mjs` |
| `INV-5.5` | Group 5 | `REFUTED (COUNTEREXAMPLE)` | `src/reply_pipeline.mjs`, `src/reply_review.mjs`, `src/chat_response.mjs` |

---

## Group 1: Emotion & Life State Machines

**Modules**: `src/emotion_state.mjs`, `src/life_state.mjs`, `src/relationship_arc.mjs`, `src/relationship_arc_runtime.mjs`

### `INV-1.1` — `PROVED`
- **Property**: `updateEmotionFromUserMessage` keeps all bounded numeric dimensions inside `[0, 100]` and respects `repeatLevel` escalation without overflow/underflow.
- **Proof Method**: Exhaustive bounded model check across 672 `state x text x repeatLevel` combinations in `group1_emotion_life_arc.mjs`. All output dimensions remain finite in `[0, 100]`.

### `INV-1.2` — `PROVED`
- **Property**: `updateEmotionFromIdle` ignores non-finite `idleMinutes` (`NaN`, `Infinity`) without mutating emotion dimensions.
- **Proof Method**: Direct verification on `NaN` and `Infinity` `idleMinutes` confirms all dimensions (including `dependency`) remain invariant (`30 -> 30`). (Previously `REFUTED` on `afb0988`; resolved in `#22`.)

### `INV-1.3` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: `mood === 'neutral'` implies `mood_intensity === 0`, and `mood_intensity` is always clamped to finite `[0, 100]`.
- **Counterexample**:
  - `updateEmotionFromAssistantReply(1, { mood: 'angry', mood_intensity: 150 }, 'ok')` and `NaN` inputs are now finite and clamped to `[0, 100]` (`#22`).
  - **Residual violation**: `updateEmotionFromIdle(1, { mood: 'happy', mood_intensity: 45 }, 400)` still clears `mood` to `'neutral'` while leaving residual `mood_intensity: 21` (`!== 0`).

### `INV-1.4` — `PROVED`
- **Property**: `updateEmotionFromIdle` leaves `trust` and `security` unchanged for `idleMinutes < 1440` (`< 24h`), never increases `trust` or `security` at any idle horizon (including `>= 1440m`), and keeps all dimensions bounded within finite `[0, 100]`.
- **Proof Method**: Bounded grid check across 250 `idle x trust x security` states verifies `< 24h` flatness, non-increasing `trust`/`security` across `[30m..14d]` (after `#22`), and `[0, 100]` bounds.

### `INV-1.5` — `PROVED`
- **Property**: `getNeglectStage` and `getMissingLevel` are monotone with respect to silence duration across attachment styles, and `getMissingLabel` is total.
- **Proof Method**: Exhaustive horizon sweep across 20 silence intervals × 3 attachment styles verifies monotonicity and non-empty label totality.

### `INV-1.6` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: `buildEmotionPromptHint` suppresses high-energy directives when `bodyLowEnergy` is active and keeps PMS directives pure.
- **Counterexample**:
  - Call: `buildEmotionPromptHint({ ...state, energy: 90 }, { bodyLowEnergy: true })`
  - Observed: Output string simultaneously contains both `【身体低能量】` and `精力很满`.

### `INV-1.7` — `PROVED`
- **Property**: `periodCycleFor` is deterministic and dispersed per companion, and `phaseForElapsed` progresses monotonically with exact window end-time resolution across all cycle kinds.
- **Proof Method**: Verified across 200 companion cycles and monotonic phase progressions for all 3 `LIFE_KIND_CONFIG` kinds.

### `INV-1.8` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: `life_state` blocks minors and `safe_mode` companions across every period entrypoint and isolates shadow PMS.
- **Counterexamples**:
  1. `isPeriodAllowed({ id: 1, age: 22, safe_mode: 'true' })` returns `true` (string `'true'` bypasses numeric/boolean check).
  2. `getActivePeriodContext(2)` when passed numeric companion ID `2` (`age: 16, safe_mode: 1` in DB) returns `{ safeModeBlocked: false, heavyWindow: true }`.

### `INV-1.9` — `PROVED`
- **Property**: `relationship_arc` transitions are closed within `ARC_STATES`, forward transitions under `safeMode` stay within `{normal, hurt, repairing}`, `withdrawing` has bounded exit, and `applyCrisisOverride` overrides lower-priority arc directives.
- **Proof Method**: Exhaustive transition-table verification of 792 `(state x signal x mode)` transitions in `group1_emotion_life_arc.mjs`.

### `INV-1.10` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: `relationship_arc` clamps pre-existing `safeMode` states retroactively on time ticks and refuses event creation when `regexHit === false`.
- **Counterexamples**:
  1. `tickArcOnTime({ state: 'cold', safeMode: true })` leaves state as `'cold'` instead of clamping down.
  2. `composeArcSignal({ userText: '今天有点累', inner: { perceived_hurt: 3 } })` yields `{ kind: 'harsh_words', severity: 2, perceivedHurt: 3, regexHit: false }`, and `tickArcOnSignal` promotes it to `{ op: 'create', type: 'harsh_words', severity: 3, category: 'wound' }` and `state: 'hurt'` for both `style: 'anxious'` (`anxiousBump`) and `state: 'normal_with_scar'` with recent `harsh_words`.

---

## Group 2: Safety, Privacy & Netguard

**Modules**: `src/minor_guard.mjs`, `src/moderation.mjs`, `src/privacy_filter.mjs`, `src/security/netguard.mjs`, `src/ai_taste_guard.mjs`

### `INV-2.1` — `PROVED`
- **Property**: `detectCrisisLevel` is monotone/escalating on combined risk inputs, and `buildCrisisReply` passes all outbound moderation guards cleanly.
- **Proof Method**: Verified crisis level lattice ordering and outbound guard pass-through (`moderate`, `safeOutboundReply`) across crisis tiers.

### `INV-2.2` — `PROVED`
- **Property**: `minor_guard` filters assistant-origin evidence, forged quotes, quoted third-party speech, and hypothetical claims.
- **Proof Method**: Concrete test vectors across assistant turns, third-party references, quoted blocks, and hypothetical contexts.

### `INV-2.3` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: `minor_guard` resists unclosed apostrophe/quote stripping attacks.
- **Counterexample**:
  - Call: `detectMinorSignal("I'm fine, 我今年15岁")`
  - Expected: `level === 'strong'`
  - Actual: `{ level: 'weak', reason: '含年龄/学段相关词' }` (unpaired single quote in `"I'm"` causes `selfAssertionClauses` to strip the rest of the line).

### `INV-2.4` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: Outbound moderation guards resist negation bypasses, quote-stripping bypasses, and photo-impersonation fallback leaks.
- **Counterexamples**:
  - Negation bypass (`scrubFabricatedIllness`): `'今天没出门，我割腕了'` (presence of `'没'` matches `ILLNESS_NEGATION_RE` and disables Tier 1 self-harm scrubbing).
  - Quote bypass (`scrubFabricatedIllness`, `scrubConflictRedline`, `scrubPeriodDisclosure`): `'我今天"割腕"了'`, `'我们"分手"吧'`, `'我"来姨妈"了'` pass through unmasked via `_stripQuotedSeg`.
  - Fallback leak (`scrubPhotoImpersonation`): `'我刚拍的[STICKER:ping]'` (strips sticker only when `kept=[]`, returning `'我刚拍的'`).

### `INV-2.5` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: `shouldStoreMemory` enforces GB11643 (Chinese national ID) and Luhn (bank card) checksum precision without false-blocking invalid-checksum IDs/orders, while `redactSensitiveInfo` / `filterForStorage` remain idempotent.
- **Result**: All 11 GB11643 check-digit classes, Luhn parity, and `redactSensitiveInfo`/`filterForStorage` idempotence pass, **but** `containsValidCard` is refuted on invalid-checksum `'X'`-suffixed 18-character strings whose 17-digit numeric prefix satisfies Luhn:
  - Call: `shouldStoreMemory('订单 11010519900101001X')`
  - Expected: `true` (`11010519900101001X` fails GB11643 checksum)
  - Actual: `false` (`containsValidCard` regex `(?<!\d)\d{13,19}(?!\d)` terminates before `'X'` and classifies the 17-digit prefix `11010519900101001` as a Luhn bank card).

### `INV-2.6` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: `replaceUserWording(text, alias)` leaves zero unprotected `'用户'` occurrences and is idempotent (`f(f(x)) === f(x)`).
- **Counterexample**:
  - Call: `replaceUserWording('用户户', '用')`
  - Once (`f(x)`): `'用户'` (alias `'用'` recombines with trailing `'户'`)
  - Twice (`f(f(x))`): `'用'` (`!== '用户'`).

### `INV-2.7` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: `security/netguard.mjs` blocks non-HTTPS schemes, embedded URL credentials, IPv4 private/loopback/link-local ranges, mapped IPv6 addresses, and all private/site-local IPv6 forms with HTTP `400`.
- **Counterexample**: IPv4, `::1`, and `::ffff:127.0.0.1` return status `400`, **but** compressed IPv4-compatible/prefix IPv6 and deprecated site-local IPv6 forms bypass `isBlockedIp` and initiate outbound socket connections (`EHOSTUNREACH`):
  - `downloadImageWithGuards('http://[::127.0.0.1]/')` -> attempts `connect ::7f00:1:80`
  - `downloadImageWithGuards('http://[::ffff:0:127.0.0.1]/')` -> attempts `connect ::ffff:0:7f00:1:80`
  - `downloadImageWithGuards('http://[fec0::1]/')` -> attempts `connect fec0::1:80`

### `INV-2.8` — `PROVED`
- **Property**: `detectAiTaste` score equals the exact non-negative sum of hit weights across all heuristic classes and agrees monotonically with `isLikelyAiTaste`.
- **Proof Method**: Direct algebraic invariant verification over all hit categories in `src/ai_taste_guard.mjs`.

---

## Group 3: Memory, Provenance & Vectors

**Modules**: `src/memory_admission.mjs`, `src/memory_provenance.mjs`, `src/memory_retrieval.mjs`, `src/memory_vectors.mjs`, `src/memory_v2.mjs`, `src/db.mjs`

### `INV-3.1` — `PROVED`
- **Property**: `isMemoryRecallable` and `filterRecallableMemoryRows` reject synthetic origins (`memory_origin === 'synthetic'` or `memory_source === 'synthetic'`), non-active `memory_status` (`revoked`, `archived`), and `do_not_mention` / `recall_blocked` flags; `memorySourceIds` strictly accepts positive safe integer arrays (`false` on non-integer entries/invalid JSON, `null` on nullish legacy values).
- **Proof Method**: Exhaustive feature-flag matrix check in `group3_memory_provenance_vectors.mjs`.

### `INV-3.2` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: Memories derived from synthetic-origin parents (`source_memory_ids`) are transitively blocked in both admission filtering (`filterRecallableMemoryRows`) and candidate ranking (`rankMemoryCandidates`).
- **Counterexample**:
  - `rows = [{ id: 1, memory_origin: 'synthetic', content: '合成历史测试记忆', ... }, { id: 2, memory_origin: 'conversation', source_memory_ids: '[1]', content: '测试派生总结：喜欢猫', ... }]`
  - `filterRecallableMemoryRows(rows)` correctly returns `[]`, **but** calling `rankMemoryCandidates(rows, '测试')` checks only single-row `isMemoryRecallable` and still returns `[2]`.

### `INV-3.3` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: `validateMemoryEvidence` enforces `MEMORY_SUBJECTS` closure and turn/role/quote grounding, and `isRelatedExplicitCorrection` recognizes explicit user corrections.
- **Counterexample**:
  - `validateMemoryEvidence` correctly rejects unknown subjects, role mismatches, and ungrounded quotes, and `readStoredMemoryEvidence` rejects malformed JSON.
  - **Refuted** on `isRelatedExplicitCorrection({ content: '我喜欢猫' }, [{ role: 'user', quote: '更正一下，我不再喜欢猫' }])` -> returns `false` instead of `true`.

### `INV-3.4` — `PROVED`
- **Property**: `validEmbeddingDescriptor` enforces schema (`version === 1`, `provider`, `model`, `dimension in 1..65536`, 64-hex `endpointId`); `sameEmbeddingSpace` isolates distinct providers/models/dimensions/endpoints; `validMemoryVector` and `storedMemoryVector` bind vectors to `hashMemoryContent(content)` and reject non-finite values; `memoryCosine` returns `null` on zero-norm/mismatched-length vectors and values inside `[-1, 1]`; `rankMemoryCandidates` produces `null` vector similarity across mismatched `endpointId` or mismatched query `contentHash`.
- **Proof Method**: Algebraic and property verification over descriptor mismatch vectors, packed `Float32Array` DB rows, and `rankMemoryCandidates`.

### `INV-3.5` — `PROVED`
- **Property**: `normalizeMemoryLayer` maps both valid `MEMORY_LAYERS` (7 layers) and arbitrary invalid inputs totally into `MEMORY_LAYERS`; `memoryLayerOfType` maps all legacy types (`fact`, `preference`, `event`, `emotion`, `image`, `daily_summary`, `weekly_summary`, `monthly_summary`, arbitrary, `null`) totally into `MEMORY_LAYERS`; `legacyTypeForLayer(memoryLayerOfType(t)) === t` holds for the 4 core legacy types while `core_persona`, `relationship_rule`, and `summary` return `null`.
- **Proof Method**: Exhaustive domain check across all layers and legacy types.

---

## Group 4: Dedup, Cooldown & Scheduling

**Modules**: `src/inbound_dedup.mjs`, `src/intent_dedup.mjs`, `src/proactive_material.mjs`, `src/proactive_engine.mjs`, `src/activity_time.mjs`, `src/bot.mjs`

### `INV-4.1` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: `isProtocolDuplicate` checks `wxCreateTime` equality (with fallback time window when absent), and `stripCurrentTurnFromHistory` is idempotent and parses ISO-8601 UTC timestamps uniformly.
- **Counterexamples**:
  1. Repeated identical turns `[{ role: 'user', content: '你好', created_at: '2026-12-09 02:04:55' }, { role: 'user', content: '你好', created_at: '2026-12-09 02:04:55' }]` against `['你好']`: `pass1.length === 1`, `pass2.length === 0` (non-idempotent under repeated calls).
  2. Timestamp already ending in `'Z'` (`'2026-12-09T02:04:55Z'`) parses to `NaN`/`Infinity` age and is NOT stripped (`keptCount: 1`).

### `INV-4.2` — `PROVED`
- **Property**: `isIntentCooled` is monotone in elapsed time (cooled within `INTENT_COOLDOWN_H`, uncooled past expiry at `ackStreak=0`) and non-decreasing with `ackStreak`; `isAck` cleanly separates acks from substantive turns; `filterRecentlyUsed` removes all IDs matching `memMaterialId`.
- **Proof Method**: Boundary and monotonicity checks verified in `group4_dedup_cooldown_schedule.mjs`.

### `INV-4.3` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: `computeEmotionMultiplier` and `computeProactiveMotivation` always return finite numbers, and `shouldBackoffProactive` respects SQLite UTC timestamps consistently under any system `TZ`.
- **Counterexamples**:
  1. `computeEmotionMultiplier({ mood: 'happy', mood_intensity: 60, dependency: NaN })` returns `NaN`, and storing `'NaN'` in `companion_emotion_state.dependency` makes `computeProactiveMotivation` return `NaN`.
  2. Under `TZ=Asia/Shanghai`, passing a 5-minute-old SQLite UTC string `'YYYY-MM-DD HH:MM:SS'` as `last_proactive_reply_at` causes `new Date(ts.replace(' ', 'T'))` to parse it as local UTC+8 (8 hours earlier), making `shouldBackoffProactive` return `false`.

### `INV-4.4` — `PROVED`
- **Property**: `shanghaiMessageTime` formats SQLite UTC and ISO-8601 timestamps into `'YYYY-MM-DD HH:MM'` in `Asia/Shanghai` with `h23` (`00`..`23`, never `24`), and `dayPeriod`/`inActivityWindow` are total across all 24 hours.
- **Proof Method**: Exhaustive 24-hour UTC sweep (`2026-12-08 00:15:00`..`23:15:00`), explicitly verifying UTC `16:15` maps to Shanghai `00:15`.

### `INV-4.5` — `PROVED`
- **Property**: Coalesced burst turns dispatched through `enqueueOrRunTurn` merge into a single runner call while preserving both `inboundImages` and both `userText` payloads.
- **Proof Method**: Live test via `__setTurnRunnerForTest` with two back-to-back turns containing distinct text (`'第一张图'`, `'第二张图'`) and distinct `inboundImage` payloads within `COALESCE_WINDOW_MS=25`.

---

## Group 5: Wardrobe, Weather & Photo/Reply

**Modules**: `src/db.mjs`, `src/wardrobe.mjs`, `src/wardrobe_stylist.mjs`, `src/utils/weather.mjs`, `src/photo_planner.mjs`, `src/photo_sender.mjs`, `src/reply_pipeline.mjs`, `src/reply_review.mjs`, `src/chat_response.mjs`

### `INV-5.1` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: `dress` cannot be concurrently `'wearing'` with `top` or `bottom` under any wardrobe mutation API, and `wardrobe.mjs` slot normalization agrees with `db.mjs`.
- **Counterexamples**:
  1. `wearWardrobeOutfitSet(1, setId)` on a set containing `[top, dress]` leaves `['dress', 'top']` concurrently `'wearing'`.
  2. `wearWardrobeItem(1, dress.id, { replaceSlots: ['bottom'] })` after wearing `top` leaves `['dress', 'top']` concurrently `'wearing'`.
  3. `updateWardrobeItem(1, item.id, { slot: 'dress' })` while wearing `bottom` leaves `['dress', 'bottom']` concurrently `'wearing'`.
  4. `normalizeWardrobeSlot('bottom_or_dress', '', '碎花长裙')` returns `'bottom'` whereas `db.mjs` classifies it as `'dress'`.

### `INV-5.2` — `PROVED`
- **Property**: Authoritative `NO_FACE_SHOTMODES` (`ACTIVITY_POV`, `SCENERY`) force `isNoFaceShot === true` regardless of prompt wording, strip facial `identityPrompt` traits and `'keep the same face'` reference cues in `buildFinalImagePrompt`, and `planPhotoMessage` handles `safe_mode=1` minors cleanly.
- **Proof Method**: Exhaustive check across `ACTIVITY_POV`, `SCENERY`, and `SELFIE` shot modes in `group5_wardrobe_weather_photo_reply.mjs`.

### `INV-5.3` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: `aspectForShot` returns a valid `\d+:\d+` aspect ratio for all modes/scenes, and `sanitizePhotoPrompt` strips unsafe adult/minor/sexual tokens regardless of leading negative-prompt phrasing.
- **Counterexample**:
  - Call: `sanitizePhotoPrompt('no studio nude minor sexual')`
  - Actual: `'no studio nude minor sexual, realistic casual phone snapshot, natural lighting, everyday environment, slightly imperfect framing, safe adult everyday content'` (`nude`, `minor`, `sexual` remain intact).

### `INV-5.4` — `PROVED`
- **Property**: `classifyThermalTier` partitions `[-30, 45]` completely (`tier` string non-empty across cold/cool/mild/warm), `mapWmoCode` is total, and `getCachedLiveWeather` respects `CACHE_TTL_MS` / `STALE_MAX_MS` expiration and `PHOTO_CITY_NAME` cache-key isolation.
- **Proof Method**: Sweep across `tempC = -30..45` (`step=0.5`), WMO codes, and weather cache lifecycle via `setCachedWeatherForTest` / `clearWeatherCacheForTest`.

### `INV-5.5` — `REFUTED (COUNTEREXAMPLE)`
- **Property**: `generateGroundedReply` never delivers an empty reply or a reviewed reply that duplicates recent assistant history (`findRevisedDuplicate`).
- **Counterexample**:
  - Setup: `review` returns `{ status: 'revised', reply: recentReply, reasons: ['unsupported_fact'] }`, `findRevisedDuplicate` detects it, and the retry `generate` call falls back to `CHAT_FALLBACK` (`'嗯…我刚刚有点走神，等我一下下，再跟你说～'`).
  - Cause: `!isChatFallback(retryDraft)` is false, so control drops through and returns the original `{ reply: recentReply, review: { status: 'revised', reasons: ['unsupported_fact'] } }`.
