# 溪语 AI 代码质量报告

- 仓库：suQing-ai，分支 `claude/frontend-redesign`，commit `6513fac`（= origin/main）
- 数据来源：GitNexus 1.6.8 索引（`-r suqing-frontend-redesign`）加上 grep、eslint 和人工抽查。
- 标注"未验证"或"推测"的条目表示证据不完整。
- 说明：本机已索引多个仓库，所有 gitnexus 命令都必须带 `-r suqing-frontend-redesign`。不带会报 "Multiple repositories indexed"。

---

## 1. 概览与总体评分

| 维度 | 分数 | 一句话理由 |
|---|---|---|
| 架构/模块化 | 5/10 | `src/` 按功能拆成约 118 个文件，provider 和 plugin 层也清晰。但 `db.mjs`（6824 行）和 `api.mjs`（6186 行）是 God module，并且存在 1 对静态循环依赖。 |
| 可维护性/复杂度 | 4/10 | `processUserTurn` 719 行并直接调用 97 个符号，`initSchema` 415 行，`buildSystemPrompt` 437 行，前端 `dashboard.js` 的 `load` 566 行。 |
| 可靠性/错误处理 | 5/10 | 有 WAL、busy_timeout、tick 的 `.catch`，SIGTERM/SIGINT 也有处理。但有 88 处空 catch，没有 `unhandledRejection`/`uncaughtException` 兜底，schema 迁移靠运行时 `addColIfMissing`。 |
| 安全 | 6/10 | 大部分路由有 requireAuth 和 rateLimit，admin 密码用 scrypt 加 `timingSafeEqual`，有 netguard 出站防护，CSP 默认关闭。主要弱点见第 5 节：Bearer token 存在 localStorage、`ADMIN_TOKEN` 非常量时间比较、动态 SET 拼接依赖白名单。 |
| 性能 | 5/10 | better-sqlite3 同步 API 加 WAL 本身合理。但 `getDb()` 有 338 个直接调用点，请求路径里有同步 fs，导出接口 `SELECT *` 加 LIMIT 10000，`SELECT * FROM` 共 98 处。 |
| 测试 | 4/10 | 没有 test runner（没有 `*.test.*`，也没有 `npm test`），靠约 134 个 `scripts/*check*/*smoke*` 脚本加 CI 里的 `node --check`、lint 和 `check:behavior`。回归意识强，但没有覆盖率，也没有 db 或 api 层单测。 |
| 前端代码质量 | 4/10 | 纯 HTML/JS，没有框架和构建。`dashboard.js` 3551 行，`innerHTML` 出现 42 处，转义函数在多个文件里各自重复定义，catch 吞错 72 处。 |
| 文档 | 7/10 | README、CHANGELOG、SECURITY、CONTRIBUTING，加 `docs/` 20 项架构和事故文档，中文注释详细。扣分点：`api.mjs` 里有注释掉的整块代码（计费），而且没有 API 文档。 |

**总评：约 5.0/10。** 这是一个功能很丰富、迭代很快的单体项目，工程纪律（CI、lint、回归脚本）优于同类个人项目。主要欠债集中在 `db.mjs` 和 `api.mjs` 的体量、空 catch，以及缺少真正的单测框架。

`npm run lint`（eslint src scripts index.mjs）：node_modules 存在，运行结果为零告警零错误，输出为空。需要注意 CI 注释说明 eslint 只开启"真 bug 级规则"，所以零告警不能代表风格或复杂度良好。

---

## 2. 架构与依赖图（GitNexus）

### 2.1 图规模

| 项 | 数值 |
|---|---|
| Function / Const / Method / Class | 2924 / 3680 / 55 / 3 |
| File | 507 |
| Route 节点 | 194 |
| Community 节点 | 253（任务提示里的 527 clusters 与此不同，推测是另一种统计口径，未验证） |
| Process（执行流） | 300，其中 283 个是 cross_community，只有 17 个是 intra_community |
| CALLS / IMPORTS / DEFINES 边 | 5295 / 901 / 6664 |

283/300 的执行流跨社区，说明业务流程横穿多个模块。这既是业务本质（一次对话要经过记忆、情绪、人格、图片等模块），也说明缺少清晰的分层边界。

### 2.2 循环依赖

`gitnexus check --cycles` 发现 2 个：

1. `src/garment_extractor.mjs → src/wardrobe.mjs → src/garment_extractor.mjs`。`wardrobe.mjs:502` 是动态 `await import`，运行时风险低，但图上仍成环。
2. `src/plan_tasks.mjs → src/proactive.mjs → src/plan_tasks.mjs`。`proactive.mjs:54` 是静态导入 `plan_tasks`，同时 plan_tasks 又依赖 proactive，所以有 ESM 初始化顺序风险。`plan_tasks.mjs:102` 用动态 import 处理 `open_loops`，说明作者已经遇到过类似问题。

### 2.3 耦合热点

跨文件 CALLS 的 Top 边：

| 调用方 → 被调用方 | 调用数 |
|---|---|
| api.mjs → db.mjs | 138 |
| proactive.mjs → db.mjs | 70 |
| plan_tasks.mjs → db.mjs | 47 |
| bot.mjs → db.mjs | 36 |
| date_mode.mjs → db.mjs | 29 |
| db.mjs → privacy_filter.mjs | 23 |
| relationship_arc_runtime.mjs / sleep.mjs → db.mjs | 21 / 21 |

被 IMPORTS 次数最多的文件：`logger.mjs` 66，`db.mjs` 51，`ai.mjs` 32，`chat_response.mjs` 14，`emotion_state.mjs` 13。

导入最多的文件：`api.mjs` 56，`bot.mjs` 42，`proactive.mjs` 35，`plan_tasks.mjs` 27，`playground.mjs` 23。

`gitnexus impact getDb`：爆炸半径 682 个符号，直接调用 338 个，风险 CRITICAL。`gitnexus impact processUserTurn`：上游 6 个符号，风险 HIGH。

`db.mjs → privacy_filter.mjs` 有 23 个调用（`filterForStorage` 在 `src/privacy_filter.mjs:113`），属于数据访问层反向依赖业务过滤层，是分层倒置。

### 2.4 社区结构

最大的社区是 `Cluster_343`，131 个符号，内聚度 0.40，偏低，是没有被命名的"杂项核心"。`Providers` 内聚度 0.30，`Scripts` 有一个 0.34 的社区。`Publishers`（0.69 / 0.83）和 `App`（0.93 / 1.0）内聚度高，说明插件层和前端是边界较好的部分。

### 2.5 模块分层（推断，依据上面的数据）

```mermaid
flowchart TD
  idx[index.mjs] --> api[api.mjs 6.2k行 206条路由]
  idx --> bot[bot.mjs 1.5k行]
  idx --> pro[proactive.mjs 1.7k行]
  idx --> plan[plan_tasks.mjs]
  api --> ai[ai.mjs / playground.mjs]
  bot --> ai
  pro --> ai
  pro <-->|循环| plan
  api --> wd[wardrobe / photo_* / date_mode]
  bot --> wd
  ai --> prov[providers/*]
  wd --> prov
  api --> plug[plugins/publishers/*]
  api --> db[(db.mjs 6.8k行<br/>338处getDb)]
  bot --> db
  pro --> db
  plan --> db
  wd --> db
  plug --> db
  db -.反向依赖.-> pf[privacy_filter.mjs]
  api & bot & pro & db --> log[logger.mjs 66处导入]
```

---

## 3. 热点与复杂度

### 3.1 最长函数（GitNexus 行数）

| 行数 | 函数 | 位置 |
|---|---|---|
| 719 | `processUserTurn` | src/bot.mjs:660 |
| 617 | `mount` | public/app/stickers.js:290 |
| 566 | `load` | public/app/dashboard.js:208 |
| 437 | `buildSystemPrompt` | src/companion.mjs:136 |
| 415 | `initSchema` | src/db.mjs:1017 |
| 332 | `playgroundChat` | src/playground.mjs:65 |
| 321 | `renderDrafts` | public/app/studio.js:149 |
| 311 | `sendProactiveMessage` | src/proactive.mjs:710 |
| 210 | `sendCompanionPhoto` | src/photo_sender.mjs:399 |
| 209 | `renderCabinet` | public/app/dashboard.js:2310 |
| 207 | `handleMessage` | src/bot.mjs:449 |
| 197 | `handleInboundWardrobeTurn` | src/wardrobe.mjs:404 |
| 191 | `reconcile` | src/event_memory.mjs:146 |
| 190 | `deliverProactiveText` | src/proactive.mjs:1053 |
| 181 | `tickArcOnSignal` | src/relationship_arc.mjs:131 |
| 174 | `sendScenePhoto` | src/proactive.mjs:1337 |

### 3.2 扇出最大（调用不同符号数）

| 调用数 | 函数 | 位置 |
|---|---|---|
| 97 | `processUserTurn` | src/bot.mjs:660 |
| 65 | `playgroundChat` | src/playground.mjs:65 |
| 61 | `sendProactiveMessage` | src/proactive.mjs:710 |
| 34 | `deliverProactiveText` | src/proactive.mjs:1053 |
| 29 | `sendCompanionPhoto` | src/photo_sender.mjs:399 |
| 27 | `load`（前端） | public/app/dashboard.js:208 |
| 27 | `tick` | src/plan_tasks.mjs:77 |
| 27 | `buildLegacyWechatPrompt` | src/bot.mjs:915 |

`processUserTurn` 和 `playgroundChat` 的函数体高度重叠（对话管线，推测 playground 复制了 bot 的流程，未逐行对照），应抽取共享管线。

### 3.3 扇入最大（被调用次数）

| 被调用数 | 函数 | 位置 |
|---|---|---|
| 338 | `getDb` | src/db.mjs:24 |
| 198 | `log` | src/logger.mjs:27 |
| 34 | `shanghaiDateKey` | src/db.mjs:5697 |
| 29 | `getMemoryRecallBarrier` | src/db.mjs:3888 |
| 26 | `addColIfMissing` | src/db.mjs:1435 |
| 25 | `getRecallableMemories` | src/db.mjs:3895 |
| 23 | `getAppSetting` | src/db.mjs:5938 |
| 23 | `filterForStorage` | src/privacy_filter.mjs:113 |
| 21 | `extractStructuredInfo` | src/ai.mjs:419 |

`getMemoryRecallBarrier` 被 29 处调用，在 `db.mjs:5840-5841` 的同一表达式里还连续调用了两次，是记忆召回的"安全屏障"，改动必须谨慎。

### 3.4 文件体量

| 文件 | 行数 |
|---|---|
| src/db.mjs | 6824 |
| src/api.mjs | 6186 |
| public/app/dashboard.js | 3551 |
| public/app/dashboard.css | 1866 |
| src/proactive.mjs | 1682 |
| src/bot.mjs | 1527 |
| public/app/dashboard.html | 1387 |

`db.mjs` 里 `export` 共 295 个，`CREATE TABLE` 70 个，`addColIfMissing(` 95 次，`CREATE INDEX` 71 个。它同时承担迁移、schema、所有表的 DAO 和部分业务逻辑。

---

## 4. 死代码候选

### 4.1 方法

GitNexus 查询：`src/` 下 `isExported=true` 且没有任何 CALLS 入边的 Function。再用 `grep -w`（排除 export 声明行）验证。

### 4.2 已用 grep 验证为全仓零引用（强候选，可删）

以下符号 grep 全仓 `src scripts index.mjs public` 的非声明行命中为 0：

| 符号 | 位置 |
|---|---|
| `listAchievementDefinitions` | src/achievements.mjs:83 |
| `generateScenePhoto` | src/ai.mjs:169 |
| `isLikelyAiTaste` | src/ai_taste_guard.mjs:152 |
| `getUserPlan` | src/db.mjs:3471 |
| `getProCompanions` | src/db.mjs:3423 |
| `getStageMilestones` | src/db.mjs:2614 |
| `getImageReactions` | src/db.mjs:4419 |
| `getVoiceUsageToday` / `recordVoiceUsage` | src/db.mjs:5464 / 5451 |
| `countMissedSince` | src/db.mjs:6334 |
| `rankMemoriesForRecall` | src/memory_v2.mjs:75 |
| `buildPersonaAnchor` | src/persona_guard.mjs:61 |

### 4.3 grep 有命中但属于"被注释掉的代码或自引用"

- 计费：`createBillingOrder`（db.mjs:5716，唯一使用点 api.mjs:1125 在注释块内）、`markOrderPaid`、`grantProToAccount`。`src/api.mjs:1092-1241` 是被 `/* BILLING_DISABLED_BEGIN ... BILLING_DISABLED_END */` 整块注释的约 150 行路由（含支付宝 notify）。建议删除并依靠 git 历史恢复，或抽到独立 `billing_routes.mjs`。
- 活跃的计费路由只剩 `/billing/plans`（src/api.mjs:1244，返回空 plans）和 `/billing/admin/grant-pro`（api.mjs:1256）。
- `cleanupStaleOpenLoops`（src/open_loops.mjs:41）只被 `plan_tasks.mjs:103` 通过动态 `import()` 的 `m.cleanupStaleOpenLoops()` 调用，**不是死代码**，是图工具对动态 import 的假阳性。
- `recordEmotionSnapshot`、`sendVoiceMessage`、`sendOpsAlertEmail`、`recallMemoriesSemantic`、`deleteMemory`、`clearMemories`、`addOrMergeMemory`、`archiveFinished` grep 均有命中（1-9 处），属于假阳性或动态调用，不要删。
- `requireAuth`（187 处命中）、`requireAdmin`（25）、`softAuth`（10）是 Express 中间件，由路由数组引用，图不识别，是假阳性。

### 4.4 图工具产生的明显假阳性（忽略）

- `src/db.mjs:6663-6677`、`6759-6764` 的 `title`、`caption`、`status` 等"函数"是对象字面量键，被误当 Function。
- `timeout`、`t`、`seg`、`grid`、`work`、`latest`、`timer`（providers/*、web_search.mjs、moderation.mjs 等）是局部箭头函数。
- `_resetDampenCacheForTests`、`_resetPricingCache`、`__testWriteConvertedPhoto` 是给测试脚本用的导出。

### 4.5 未验证（只经图查询，没有逐个 grep）

`isWorkPhotoEligible`、`generateWorkCandidate`（current_works.mjs:275/464）、`setCurrentWorkStatus`、`setCurrentWorkProgress`、`findVerifiedWork`（db.mjs:364-386）、`getConfessionState`、`getLastPhotoAt`、`deleteShaping`、`updateGroundedMemory`、`bulkInsertSyntheticTurns`、`quarantineSyntheticMemories`、`shouldRegenerateForPersonaGuard`、`debugMotivationFactors`、`getEmbeddingSpaceConfig`、`solarTermFactLine`、`isBeautifyEnabled`、`realisticSkinPhrase`。其中 `scripts/` 或 HTML 可能动态引用，删除前要逐个确认。

### 4.6 重复路由

`router.get('/billing/plans')` 在 src/api.mjs:1094（在注释块内）和 1244（活跃）各出现一次。当前不冲突，但取消注释会产生重复注册。

---

## 5. 安全

### 5.1 做得好的地方

- 路由规模：`router.<verb>` 共 206 条，几乎所有写入类路由带 `requireAuth` 或 `requireAdmin`，并带 `rateLimit`（`src/ratelimit.mjs`）。
- admin 密码 scrypt 加盐，使用 `crypto.timingSafeEqual`（src/admin.mjs:71-80）。
- 出站抓取有 `src/security/netguard.mjs`（`assertHttpsUrl:111`、`fetchHttpsTextWithGuards:219`、`downloadImageWithGuards:275`），并在 api.mjs:121 和 sticker_studio.mjs:770 使用。
- 基础安全头：X-Frame-Options、nosniff、Referrer-Policy（src/api.mjs:6106-6110）。
- 首次初始化 `/setup/local-account` 限制 localhost 或 setup token，且仅在账号数为 0 时生效（api.mjs:2821-2835）。
- 未发现硬编码密钥：对 `sk-...`、`AKIA...`、`password = "..."` 的 grep 全部零命中。

### 5.2 发现的问题

| # | 严重度 | 问题 | 位置 |
|---|---|---|---|
| S1 | 中 | `ADMIN_TOKEN` 用 `!==` 做非常量时间比较，同一仓库的 admin 密码处却用了 timingSafeEqual。该路由没有 rateLimit，可被在线猜测。 | src/api.mjs:1256-1260 |
| S2 | 中 | 登录 token 存在 `localStorage`（`xiyu_token`），页面里任何一处 XSS 都可直接窃取。前端 `innerHTML` 很多（见第 9 节），风险被放大。 | public/app/dashboard.js:5 |
| S3 | 中 | CSP 默认关闭（`CSP_ENABLED` 需手动置 true），开启后仍含 `script-src 'unsafe-inline'`，对 XSS 的缓解有限。 | src/api.mjs:6111-6126 |
| S4 | 低-中 | 动态 SQL 的 `SET ${cols}` 拼接共 31 处。已抽查的几处都有白名单：`buildUpsertFields` 用 `ALLOWED_FIELDS`（db.mjs:2099-2102），社交草稿用 `allowed` 对象（db.mjs:6680-6686）。但 `db.mjs:5849` 用 `Object.keys(next)` 直接拼列名，需要确认 `next` 的键来源只来自内部白名单（推测安全，未完整验证）。`addColIfMissing` 的 table/col/def 来自代码常量（db.mjs:1438）。 | src/db.mjs:5849、751、3594、3625、4820、5602、5931、6306 |
| S5 | 低 | `/setup/test-provider` 与 `/setup/test-chat` 使用 `softAuth`，匿名放行条件是 `canAnonymousSetupTest(req)`（首次本地初始化）。逻辑合理，但"匿名可触发出站请求"需要确认 provider 的 base_url 是否可被请求体控制（代码里 testXxxProvider 只传 name，推测不可控，未验证）。 | src/api.mjs:2756-2770 |
| S6 | 低 | 随机 ID 使用 `Math.random()`：`cpose_*`、`coutfit_*`、`out_*` 等 ID。这些不是安全令牌，影响仅是可预测性。 | src/db.mjs:4851、4922；src/api.mjs:4017、4136；src/bot.mjs:1454 |
| S7 | 低 | `validate` 类库缺失：全仓没有 zod/joi/ajv，请求体靠手写 `typeof` 与 `intId()`。校验风格不一致。 | package.json；src/api.mjs 全文 |
| S8 | 低 | 日志中有 token 脱敏（`Bearer [REDACTED]`，api.mjs:575），这是好事，但 `[API] ${req.method} ${req.path}` 的 debug 日志对每个请求都记录（api.mjs:6102），要确认生产环境日志级别。 | src/api.mjs:6102 |
| S9 | 信息 | 没有 CORS 中间件，同源部署没问题；若前端将来拆域，需要显式配置。 | src/api.mjs（grep cors 零命中） |

---

## 6. 可靠性

| # | 问题 | 位置/数据 |
|---|---|---|
| R1 | **空 catch 共 88 处**（`catch {}` / `catch (e) {}`）。分布：douyin_studio.mjs 11，db.mjs 10，api.mjs 10，proactive.mjs 7，current_works.mjs 7，bot.mjs 7，visual_identity.mjs 4，ai.mjs 4。前端另有 72 处。例：`api.mjs:2143/2145` `try { JSON.parse(...) } catch {}`（可接受），`api.mjs:2329` `try { initialized = countAllAccounts() > 0; } catch {}`（吞掉 DB 故障，把"数据库坏了"误判成"未初始化"，这是风险）。 | `grep -rnE "catch\s*(\([^)]*\))?\s*\{\s*\}"` |
| R2 | 没有 `process.on('unhandledRejection'/'uncaughtException')`，index.mjs 只处理 SIGTERM/SIGINT（index.mjs:232-239）。顶层 tick 都带 `.catch`，但其他 fire-and-forget Promise 的失败会直接让 Node 20 进程退出。 | index.mjs |
| R3 | schema 迁移在运行时用 `addColIfMissing`（95 次）和 `try { ALTER TABLE } catch { /* 已有 */ }`（db.mjs:258）。没有版本号表，迁移不可回滚，也不能审计。`db.mjs:1517`、`2014` 手动关闭 `foreign_keys` 再重建表，若中途异常，`finally` 之前外键可能留在关闭状态（需确认 1550/2039 是否在 finally 内，未验证）。 | src/db.mjs:1435、1517、2014 |
| R4 | `getDb()` 是单例同步连接，338 处调用。事务使用只有 30 处 `transaction(`，大部分多语句写入没有事务保护（推测，未逐个核对）。 | src/db.mjs:24 |
| R5 | `setInterval` 共 4 处（ratelimit.mjs:51、ilink.mjs:145、proactive.mjs:161、plan_tasks.mjs:73）。tick 之间没有互斥（proactive tick 如果耗时超过间隔会重入，推测，需要确认是否有 `running` 标志）。 | src/ |
| R6 | 循环依赖 `plan_tasks ↔ proactive`（见 2.2），ESM 初始化时可能出现 TDZ。 | proactive.mjs:54 |
| R7 | 控制台输出 `console.*` 22 处，其中 db.mjs 10 处、email.mjs 9 处，绕过了 `logger.mjs`，生产日志不统一。 | src/db.mjs、src/email.mjs |

---

## 7. 性能

| # | 问题 | 位置 |
|---|---|---|
| P1 | 请求路径里的同步 fs：`src/` 共 171 处 `*Sync`；api.mjs 里有 `writeFileSync`/`readFileSync`/`existsSync`（头像上传 api.mjs:2203-2253，参考图 3455-3458，静态资源 5215，annotation 配置 1797-1798 每次请求读一遍 JSON）。同步 IO 会阻塞单线程事件循环。 | src/api.mjs |
| P2 | 导出接口 `SELECT * ... ORDER BY created_at ASC LIMIT 10000` 一次性取 1 万行对话回合放进内存（api.mjs:1004-1008）。数据量大时 JSON 序列化会长时间阻塞。 | src/api.mjs:998-1008 |
| P3 | `SELECT *` 在 db.mjs 98 处，宽表（`companions`、`companion_memories`）不必要地读全部列。 | src/db.mjs |
| P4 | `getMemoryRecallBarrier(companionId, userId)` 在 db.mjs:5840-5841 的同一表达式里重复调用两次，且被 29 处调用，没有缓存。 | src/db.mjs:3888、5840 |
| P5 | `bot.mjs` 的 `processUserTurn` 在一个 719 行函数里串行执行大量 `await`，是否可并行（记忆召回、情绪、web search）需要 profiling，推测，未验证。 | src/bot.mjs:660 |
| P6 | 好的方面：WAL、`synchronous=NORMAL`、`busy_timeout=5000`（db.mjs:28-35），71 个 `CREATE INDEX`，R2 CDN 镜像（`mirrorBufferToR2Quietly` 14 处调用）。 | src/db.mjs、src/storage.mjs:349 |

---

## 8. 测试

- `package.json` 没有 `test` 脚本，也没有 jest/vitest/mocha/node:test。`find` 未发现 `*.test.*` 文件。
- 替代方案是 `scripts/` 下约 134 个 `*check*/*smoke*` 脚本，由 `npm run check:behavior`（11 个脚本串联）、`check:p0`、`check:imports`、`check:release` 等触发。
- CI（`.github/workflows/ci.yml`）：`node --check` 全部 src 和 scripts、`npm run lint`、`check:behavior`、custom provider 检查、记忆写入与召回回归。另有 `deploy-aws.yml`、`docker-publish.yml`。
- 优点：这些脚本针对真实事故写回归（CI 注释提到 #263 事故），覆盖记忆、provider、主动消息投递。
- 缺点：
  1. 没有覆盖率数据。
  2. `db.mjs`（295 个导出）和 `api.mjs`（206 条路由）没有契约或集成测试。路由层没有 supertest 一类用例，auth 回归无保障。
  3. 脚本里的断言风格不统一（`fn` 在 scripts/playground_probe_smoke.mjs:18 被调用 17 次，是各脚本自造的小测试 helper）。
  4. 前端零测试。
  5. 脚本里 `scripts/` 约 180 个文件，混杂了运维脚本、迁移脚本和测试脚本，目录语义不清。

---

## 9. 前端

| # | 问题 | 位置 |
|---|---|---|
| F1 | 巨型单文件：`dashboard.js` 3551 行（91 个函数，23 个顶层 `let/var/window.` 全局），`dashboard.html` 1387 行，`dashboard.css` 1866 行。`load()` 一个函数 566 行（dashboard.js:208）。`stickers.js` 的 `mount` 617 行（:290）。 | public/app/ |
| F2 | `innerHTML`：dashboard.js 42 处，stickers.js 14，studio.js 7，setup.js 4。大量是模板字符串拼接，依赖手动转义。dashboard.js 内部定义了至少 5 个不同的转义函数（`escapeHtmlSafe` :429，`esc` :699，`escapeHtml` :1148，`escHtml` :1784 和 :2854），其中 :699 的版本不转义引号，用于属性值时有注入风险（推测，未逐处验证）。 | public/app/dashboard.js |
| F3 | 转义函数在 `shared.js:41`、`memories.html:462`、`diary.html:112`、`admin.html:478`、`verify-letter.html:169` 各自重复定义。应统一到 `shared.js`。 | public/app/ |
| F4 | 用户可控数据进 innerHTML 的例子：`studio.js:450` 拼接 `${at}`（发布时间，来自服务端，风险低）；`dashboard.js:457-462` 已用 `escapeHtmlSafe` 处理胶囊标题（正确）。需要逐处审计其余 42 处，本报告只抽查了 5 处。 | public/app/studio.js:450 |
| F5 | 内联事件处理：`onclick=` 等共 5 处（debug-prompt.html 3，index.html 1，admin.html 1），数量少，不构成主要问题，但会阻碍收紧 CSP。 | public/app/*.html |
| F6 | `localStorage` 存 token 和用户摘要（dashboard.js:5、19、236-263）。 | public/app/dashboard.js |
| F7 | 前端 catch 吞错 72 处，用户看到的是静默失败。 | public/ |
| F8 | 没有前端构建 / 模块化：JS 只通过 `<script>` 加载，没有 bundler，只有 Tailwind 预编译（`npm run build:css`）。`public/app/tailwind.css` 是构建产物，被提交进了仓库。 | package.json、public/app/ |
| F9 | 好的方面：有 `i18n.js`、`theme.js`、`shared.js`、`sw.js`（service worker）、`manifest.webmanifest`，且前端的聚类内聚度很高（App 社区 0.93-1.0）。 | public/ |

---

## 10. 优先级改进清单

### P0（建议尽快做，改动小，收益明确）

| # | 事项 | 证据 | 建议 | 工作量 |
|---|---|---|---|---|
| P0-1 | 补进程级兜底 | index.mjs:232-239 只有信号处理，无 `unhandledRejection` | 加 `process.on('unhandledRejection'/'uncaughtException')` 记日志并按策略退出 | 0.5h |
| P0-2 | `ADMIN_TOKEN` 比较改常量时间并加 rateLimit | src/api.mjs:1256-1260 | 用 `crypto.timingSafeEqual`（长度先比较），挂 `rateLimit` | 1h |
| P0-3 | 吞掉 DB 异常的 catch 要改成记录日志并返回错误 | src/api.mjs:2329（`catch {}` 把 DB 故障当作"未初始化"） | 至少 `log('warn', ...)`；setup 状态判断失败时返回 500 而不是 `initialized=false` | 1h |
| P0-4 | 核对 `db.mjs:5849` 动态列名来源 | src/db.mjs:5849 `Object.keys(next)` 直接拼 SQL | 增加白名单断言（如 `ALLOWED_MEMORY_COLS`）；顺便确认 db.mjs:1517/2014 的 `foreign_keys` 在 finally 里恢复 | 2h |

### P1（本季度）

| # | 事项 | 证据 | 建议 | 工作量 |
|---|---|---|---|---|
| P1-1 | 拆分 `api.mjs` | 6186 行 / 206 路由，56 个导入 | 按域拆成 `routes/{auth,companions,wardrobe,social,setup,admin,stickers}.mjs`，主文件只留装配；顺带删掉 1092-1241 的注释块 | 3-5d |
| P1-2 | 拆分 `db.mjs` | 6824 行，295 个导出，338 个 `getDb` 调用点，CRITICAL 爆炸半径 | 保持 `db.mjs` 为再导出门面，按表域拆到 `db/{memory,companion,wardrobe,social,billing}.mjs`；迁移独立为 `db/migrations/` 并引入 `PRAGMA user_version` | 5-8d |
| P1-3 | 拆 `processUserTurn` 并和 `playgroundChat` 共享管线 | bot.mjs:660（719 行，扇出 97）、playground.mjs:65（332 行，扇出 65） | 抽成 `buildContext → generate → review → persist` 几个阶段函数，两处共用 | 3-5d |
| P1-4 | 解除 `plan_tasks ↔ proactive` 循环 | proactive.mjs:54；plan_tasks.mjs:102 | 把双方共用函数（`buildLongTermDigest`、`ensureScheduleForCompanion`）移到第三个模块 | 1d |
| P1-5 | 引入真正的测试 runner | package.json 无 `test`；约 134 个脚本 | 用内置 `node:test`（零依赖）先包住现有 check 脚本，给 db 和 api 加最小契约测试（auth 回归、`requireAuth` 覆盖） | 2-3d |
| P1-6 | 整治前端转义与 token 存储 | dashboard.js 5 个转义函数；`localStorage` 存 token | 统一用 `shared.js:41` 的 `escapeHtml`（含引号）；中期把 token 改为 HttpOnly cookie；`CSP_ENABLED` 默认打开并去掉 `unsafe-inline` | 2-3d |
| P1-7 | 清空 catch 治理 | 88 + 72 处 | 先把 db.mjs、api.mjs、bot.mjs、proactive.mjs 的 34 处改成 `log('warn', ...)`；加 eslint `no-empty`（allowEmptyCatch: false） | 1-2d |
| P1-8 | 请求路径同步 fs 改异步 | api.mjs:1797、2203-2253、3455-3458 | `fs/promises`，annotation 配置在启动时读一次并缓存 | 0.5-1d |

### P2（持续改进）

| # | 事项 | 证据 | 建议 | 工作量 |
|---|---|---|---|---|
| P2-1 | 删死代码 | 见第 4.2 节 12 个已验证符号 | 先删已验证的，再逐个核对 4.5 节的未验证项 | 0.5d |
| P2-2 | 拆 `dashboard.js` | 3551 行，`load` 566 行 | 按页签拆成 ES module（`<script type=module>`），去掉全局变量 | 3-5d |
| P2-3 | 统一日志 | console.* 22 处（db.mjs 10、email.mjs 9） | 改用 `logger.mjs` | 0.5d |
| P2-4 | 导出接口分页或流式 | api.mjs:998-1008（`LIMIT 10000`） | 流式 JSON 或分页；去掉 `SELECT *` | 1d |
| P2-5 | 请求体校验统一 | 全仓无 schema 校验库 | 引入 zod，先覆盖 auth 与 setup 相关路由 | 2-3d |
| P2-6 | `scripts/` 目录整理 | 约 180 个文件 | 分 `scripts/checks/`、`scripts/ops/`、`scripts/migrations/` | 1d |
| P2-7 | 迁移 `getMemoryRecallBarrier` 加缓存/去重调用 | db.mjs:5840-5841 | 单次取值后复用 | 0.5h |
| P2-8 | 命名 `Cluster_343`（131 符号，内聚度 0.40） | GitNexus | 以它为入口审视"杂项核心"是否可拆 | 1d |

---

## 附：方法与局限

- 使用的 gitnexus 查询：`check --cycles`、`cypher`（节点/边计数、CALLS 扇入扇出、函数长度、跨文件调用、IMPORTS 排名、Community、Process、导出且无 CALLS 入边）、`impact getDb`、`impact processUserTurn`。
- 局限：
  1. 图对动态 `import()`、Express 路由数组中的中间件、HTML 内联调用、对象字面量键识别不好，死代码列表必须 grep 复核（第 4 节已区分）。
  2. `gitnexus check --json` 不支持（只能 `check --cycles [--json]`）。
  3. 安全部分只抽查，不是完整审计；前端 `innerHTML` 只核对了约 5 处。
  4. 所有"推测/未验证"条目已在正文中标注。
