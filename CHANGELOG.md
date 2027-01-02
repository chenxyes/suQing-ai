# Changelog

所有重要修复与功能变更均按时间倒序登记于此。

---

## [Unreleased] - 2027-01-02

### Fixed
- **Dashboard 约会剧场与实时状态单一事实源联动及区间防污染（`src/date_mode.mjs`、`src/db.mjs`、`src/api.mjs`、`src/plan_tasks.mjs`、`public/app/dashboard.{html,js}`）**
  - `GET /api/companions/:id/today` 接入 `getFreshActiveDateSession()` 与 `buildTodayViewState()`，在约会进行中优先接管「她在做」「SHE'S NOW」与穿搭展示（独立 `outfit_summary` 字段、空快照不编造服装、屏蔽独处 `segment_mood`、跨午夜不误抓次日 `HH:mm` 作为「刚才」）；约会结束后只要当日存在日程且未到下一条有效计划，统一展示「刚结束约会」并屏蔽冲突 `segment_mood`/`mood_arc`（不再回退约会前午饭或漏出原独处心情），下一条计划到点后自动恢复正常。
  - 修复 `POST /api/companions/:id/date-mode/end` 重复 `/api` 前缀导致网页结算返回 404 的路由缺陷；`startDateSession()` 与 `settleDateSession()` 在处理超时旧会话时统一按过期截止点封顶 `ended_at`，避免跳过面板直接开新约会或迟到结算时吞掉晚间有效日程。
  - 修复过期约会截止时间封顶问题（`getDateSessionExpiryCutoffMs()` 取闲置 8h / 总时长 12h / 跨日上海 05:00 三者最早值）：未打开面板或延迟触发 `getFreshActiveDateSession()` 归档为 `abandoned` 时，`ended_at` 精确锁定实际过期时间（正常未超时手动 `settled` 仍保留实际结束时间），避免 23:30 `runArchiveDailySchedule()` 与次日 `continuityHint` 误过滤过期约会之后的晚间有效日程。
  - Dashboard 前端以 `/today` 作为同屏约会态唯一来源，约会进行中将「今天她想对你说」切为现场约会提示、想念度显示为 `正在身边 💕` 并停播/隐藏朗读按钮；结算确认后立即失效旧约会态并以 `_dateStatePendingMode` 区分 `syncing` / `error`（防止 `/today` 失败后晚到的 `/daily-thought` 响应把错误提示冲回“同步中”），成功后自动恢复原话与按钮（无日程时清空卡片残留）；补齐 `_nowCardReqSeq` / `_thoughtReqSeq` / `_thoughtTtsSeq` 防乱序保护、约会面板操作即时联动、`visibilitychange` 切回前台刷新，并将朗读按钮 emoji 替换为统一 `lucide` `volume-2` 图标。
- **每日日程服饰解耦、近 5 天避重、法定假日与昼间天气接入（`src/plan_tasks.mjs`）**
  - 全天日程统一注入 `buildScheduleOutfitRuleHint()` 禁止凭空编造具体衣服款式/材质/颜色（休息日有礼物仅保留意图提示，消除与 07:30 `daily-ootd` 及约会穿搭的冲突）。
  - 新增 `isStatutoryHolidayDate()` 拆分节日气氛与法定放假（不再把 `520`/`平安夜` 误判放假，也不再把元旦工作日排成普通上班/上学日）；接入严格按 5 天窗口过滤的 `buildRecentSchedulesDedupHint()` 与仅当日 07:00 后有新鲜缓存才注入的 `buildScheduleDaytimeWeatherHint()`。

### Added
- 新增离线回归测试 `scripts/state_sync_schedule_check.mjs` 并接入 `.github/workflows/ci.yml`，新增设计评审定稿文档 `docs/STATE_SYNC_AND_LIVING_WORLD_DESIGN.md`，并在 `TODO.md` 的 `v2.3` 规划中补充 Phase 2「1 位固定朋友 + 1 条跨日生活弧线」MVP 先行路线。

---

## [Unreleased] - 2027-01-01

### Added
- **零依赖 HTTP Gzip 压缩、静态资源分级缓存与目录接口 `ETag / 304`（`src/http_compression.mjs`、`src/api.mjs`、`scripts/http_perf_check.mjs`）**
  - 新增 `createGzipMiddleware()`（基于 Node 内置 `node:zlib` 对 JSON/JS/CSS/HTML 自动 gzip，将 `1.19 MB` 衣橱数据与 `1.06 MB` 目录接口分别压缩至 `~49 KB` 与 `~83 KB`，跳过 SSE / `Range` / 二进制图片 / `< 1 KB` 小包）。
  - 为 `express.static` 配置 `applyStaticCacheHeaders()`：`.html` 保持 `no-cache`，`/vendor/*` 与带 `?v=` 版本号的脚本/样式启用 7 天强缓存。
  - 为 `GET /api/wardrobe/catalog` 接入基于 SQLite 内容指纹的 `ETag` 与预压缩缓存，二次访问直接返回 `304 Not Modified`。
- **PoseWear 全量服装/姿势/表情资产同步与一键入柜（`scripts/sync_posewear_r2.mjs`、`scripts/import_r2_wardrobe_catalog.mjs`、`src/db.mjs`、`src/api.mjs`、`src/wardrobe.mjs`、`src/pose_outfit_library.mjs`）**
  - 升级 PoseWear 全量上云与目录同步，补全全部 288 款姿势（含 55 款双人互动）、1,407 套整套服装与 95 款 3D 表情（含 R2 断点续传与重传保护）。
  - 新增 `--grant-companion <id>` / `--grant-only` 幂等入柜能力与缺失 `source_public_url` 自动回填（P2-02：保留既有在穿状态与自有本地实拍图）；将 `companion_wardrobe` 查询与 API 上限由 200 提升至 2,000 件，试穿生图与衣橱缩略图/原图接口均支持按 `preset_id` 按需读取私有 R2 原图。
- **赛博试衣间与数字衣橱展示柜全面重构（`public/app/wardrobe.html`、`public/app/wardrobe.css`、`public/app/wardrobe.js`、`public/app/dashboard.html`、`public/app/dashboard.css`、`public/app/dashboard.js`）**
  - **赛博试衣间（`wardrobe.html`）**：改为桌面 100vh 锁屏双栏工作室；左侧纯享完整人物舞台 + 类目总开关（衣柜 / 套装 / 灵感）与姿势/表情/引擎控制条；右侧独立滚动并集成统一槽位导航栏、搜索过滤与 5~6 列 48/页分页画廊。
  - **数字衣橱展示柜 & 姿势库（`dashboard.html`）**：单人试穿姿势、试穿表情与双人合影姿势升级为紧凑已选摘要条 + 共用宽屏 5~6 列视觉选图弹窗（`#asset-gallery-modal`，支持搜索、分类/情绪/风格标签筛选与分页）；衣橱与灵感库改为 4~5 列紧凑卡片、实时搜索、24/页分页及折叠属性面板。

### Changed
- **全量服装与单人姿势向苏晴自主搭配开放（`src/wardrobe_stylist.mjs`、`scripts/phase4_assets_check.mjs`）**
  - 移除 `isAutoStylistExcludedGarment()` 与 `isNaturalOotdPose()` 对泳装、性感、内衣及性感/半身单人姿势的保守拦截，仅保留双人合影与单人池的隔离；常规日常外出仍优先匹配实况天气应季装，居家与亲密互动场景自动混入性感/私密款式与撩人姿势供苏晴自主选用。

---

## [Unreleased] - 2026-12-31

### Added
- **苏晴网页相册（Phase 2，`public/app/album.{html,css,js}`、`public/app/dashboard.html`、`public/app/wardrobe.html`、`src/db.mjs`、`src/photo_album.mjs`、`src/api.mjs`、`scripts/photo_album_phase2_check.mjs`、`.github/workflows/ci.yml`）**：新增 Mac 相册风格时间轴瀑布流页面与 6 分类筛选（全部/自拍/穿搭试穿/风景/约会合影/早期旧照）、全屏灯箱与元数据抽屉、原图下载（含 R2 回源）、单删与自动分批批量删除（事务化保护衣橱共享源图与指纹级联清理、区分清理状态与 R2 失败重试、已删旧照墓碑防复活）、以及一键纳管早期旧照并补传 Cloudflare R2（补传并发删图防复活与孤儿对象清理）；新增离线回归 `scripts/photo_album_phase2_check.mjs` 并接入 CI。

---

## [Unreleased] - 2026-12-29

### Fixed
- **M3-3（P2-1 ~ P2-16，含已撤回的 P2-15 对齐）** 对齐主动/微信默认/Grounded/网页四通道 Prompt 与历史合并（主动消息补齐穿搭/异地/约会提示、微信默认模式合并网页近期对话、Grounded 补注作品/情绪档位/arc 指令/塑造确认与真实世界事实）；收敛 `stripActionNarration` 仅清理明确动作神态描写括号并移除 `companion.mjs` 矛盾颜文字鼓励；入站语音下载加 15 秒超时且 Qwen TTS 支持 `QWEN_API_KEY` 回退；反向日记/时光胶囊/离线信统一改读 `relationship_stage` 与 `safe_mode`、`relational_diary` 补 `redactSensitiveInfo` 脱敏及 `wa.bot_id = c.bot_id` 约束；`replaceUserWording` 保护“用户增长/用户体验/企业用户”等复合词；`computeInitiationRatio` 增加 `PARTITION BY companion_id` 且 `computeTopicTendency` 按最近 2000 条倒序采样；`plan_tasks` 改用 15 分钟幂等追赶窗口、`in_flight` 互斥锁与过期 `ran` 键清理；作息采样把凌晨 00:00–04:59 归入前一清醒日并尊重 `jitter_min` 配置；`dashboard.js` 等待 `/api/auth/me` 就绪后再拉取伴侣且去掉 `user_id=0`；`create.html` 编辑仅提交可编辑白名单字段并在登出时同步清理 `xiyu_token`；`resetVisualIdentity` 清理 R2 参考图设置并在重建时保留伴侣外貌属性；`countTodayPhotoMessages` 按 `companion_id` 统计 `companion_photo_deliveries`、`PHOTO_TEST_HOUR=""` 判空保护、以及 `insertPhotoLog` 延迟至投递确认后落库且自拍不再污染品类统计。
- **M3-2B（P1-29、P1-30、P1-32）** 表情包工坊参考图转 `data:` URL 并为 `manifest.json`/`wishlist.json` 读写加互斥锁与原子落盘；`isImageProviderConfigured` 补齐 `custom` 与 `xai`；衣橱换穿/脱下/套装/删除变更同步失效 `wardrobe_stylist_note` 缓存，`getWardrobeTryonItems` 遵守 `full_outfit`/`dress` 互斥，自主穿搭在 `preset_id` 失效时正常回退；抖音 Sidecar 保留告警并自动暂停巡检/发文、失败回复可重试、非人机错误 15 分钟指数退避、发稿失败计入日限额、`markCompanionFeedItemStatus` 校验伴侣归属且传 `topicHint` 不抢消费冲浪素材、视频合成改异步 `spawn` 并显式拒绝 `sau_cli` 假草稿；生图/视觉引擎透传分档密钥与模型、禁止不支持参考图的引擎在试穿场景降级文生图、修复视觉 429 降级与测试复用主 `VISION_MODEL` 及 `custom` 分支空地址问题。
- **M3-2A（P1-27、P1-28）** 补齐账号与伴侣删除对 11 张非级联孤儿表（含 3 张懒建表存在性判断）、纯网页伴侣、离线 `user_memories` 归档及孤立机器人注销的完整清理；将 `/avatar`、`/social/reply-suggest`、`/stickers/upload` 纳入 10MB 请求白名单；`/api/health` 联合读取 `app_settings` 与全量 14 个聊天 Provider；切换视觉/语音 Provider 空模型时清除旧键；`reset-to-crush` 同步清理冲突弧并使用标准心情值，手动心情/好感度/送礼同步更新情绪状态；新增 `/api/auth/config` 动态下发 Turnstile，解除未配置密钥时的注册与找回阻塞。
- **M2-2（P0-17）** 修复 `public/app/debug-prompt.html` 错误的 `localStorage` 键名与 `src/api.mjs::parsePromptSections` 非法 JS `\z` 正则（对齐最新 `buildSystemPrompt` 段落标题并脱敏）；新增 `GET /api/companions/:id/state-inspector` 统一状态快照与 `shaping`/`open-loops`/`date-session/active`/`current-works/retire`/`life-state`/`daily-schedule/regenerate`/`missed-messages`/`arc/reset` 8 项隔离干预接口；补齐 `/app/state-inspector.html` 面板、`dashboard` 入口与 `memories.html` 画像/提醒/批量清空操作。
- **M3-1（P0-18、P0-19、P1-31、P2-17）** 修复 7 个 `/me/*`、`/wechat/*`、`/companions` 路由的多租户越权及 `/api/me/ai-usage` 鉴权崩溃（新增 `/api/admin/ai-usage`）；隔离自定义生图引擎配置与抖音 Sidecar 的环境变量密钥回退、拦截非官方/内网 SSRF 地址、禁止重定向泄露凭据、收紧 `sau_bin` 白名单与插件配置脱敏合并；修复 `netguard.mjs::readLimited` 超限截断丢块及流错误传播；补齐 `softAuth` 封禁校验、带连字符贴纸正则、`qwenGenerate` 超时与状态校验，以及未配置搜索服务时跳过热点冲浪前置 LLM 调用。
- **M2-3B（P1-9、P1-10、P1-12～14）** 收紧称呼、语气教学和未成年人敏感内容判定，网页当轮确认教学。核验反思权重为零时重要度为 2。导出时同步脱敏证据原文、话题和引文，导入区分显式空值和缺省字段。图谱按可召回证据过滤，删除或限制记忆时同步清理，记忆数只统计活跃项。
- **M2-3B（P1-21～25）** 经期按上海自然日切换，关系弧支持纯网页互动。回复审查保留即时日常动作和有场景依据的叙述。搜索优先采用应用设置并跳过个人问候，Azure 语速偏移显式标注正负号。
- **M2-3A（P1-1 ~ P1-6）** 早安降级或已发送后清理睡眠留言，召回仅看最近 24 小时。照片补发遵守静默、睡眠、安全、冲突弧和微信会话窗口，失败退避，累计 3 次失败或超期 48 小时结案。约定提示排除照片承诺和已撤回内容。时光胶囊生成失败时保留待开封状态。主动排程尊重零目标和自定义结束时间，实际引用的日、周、月摘要计入素材冷却。
- **M2-1C（P0-16）** 统一扫码、绑定码和重新绑定流程，修复网页创建的人设绑定微信后无法主动发消息的问题。启动时修复可确认的历史绑定，隔离归属不明的人设供人工认领。会员权益改由账号保存，仅在有明确关联的用户间迁移和同步，支持未绑定微信的账号开通和续费。
- **M2-1B（P0-13、P1-15、P1-16、P1-17）** 微信连发合并时先预览情绪、冲突弧和塑造提示，送达后只提交一次，失败保留关系升级提醒。纯表情回复计入已送达内容。相册和自拍请求先做未成年与安全检查，补齐对话记录和后处理。微信与网页端按记忆提取、事件更新、画像提取的顺序执行，避免撤回记忆时漏掉同轮取消的约定。
- **M2-1B（P1-8、P1-26）** 微信重新绑定时刷新凭据，解绑和停机时中止长轮询，忽略旧响应。区分排队和发送成功，限流队列按账号串行重试并复用消息 ID，确认发送后才记出站消息。
- **M2-1A（P0-12、P0-14、P0-15、P1-11、P1-18、P1-19）** 网页端对齐微信的危机接管、上下文提示与出站检查。修复人设数组解析、安全模式越界、表白当轮状态同步、高好感阶段升级、媒体去重及 Claude、Gemini、Ollama 配置问题。
- **Batch 1（Small Steps A、B、C + Closeout）· Bug #0 与提醒生命周期（M1-1、P1-33，`src/db.mjs`、`src/proactive.mjs`）**：为一次性 `once` 提醒引入版本控制，触发进入终态后停用，迁移时，已在更早日期触发、后改期至今天或未来的个人 `once` 提醒会清空 `last_triggered_at` 并将 `version` 加一。旧版混合时间戳 `YYYY-MM-DD HH:MM:SS` 保留上海日期前缀，确保 00:00–07:59 触发后改期的提醒正常恢复。`markRemindersTriggered` 改写带 `+08:00` 的上海时间。无法确认是否改期的当天或未来提醒保留触发记录并输出人工复核警告。`yearly` 遵守起始年并处理闰日回退，日期按真实日历校验，里程碑按上海日期计算。逐条发送提醒，仅在 `version + date` 匹配时确认，失败后退避。`reminder` 和 `lastcall` 不再增加 `proactive_unanswered`，`lastcall` 失败或跳过后冷却 30 分钟。
- **全仓上海统一时钟（P0-9）**：新增并完善 `src/utils/time.mjs`，业务日期、调度、情绪、生理周期、时光胶囊、事件和前端反向日记统一使用 `Asia/Shanghai`。新增时间卫生扫描 `npm run check:time`，接入 `npm run lint` 和 `npm run check:p0`。
- **睡眠周期、双晚安与叫醒（P0-6 ~ P0-8，`src/plan_tasks.mjs`、`src/utils/time.mjs`）**：`runSleepTick` 先结算过期周期、清零 `woken_today` 和 `awake_override_until`，再滚动到下一睡眠窗口。紧急早安读取队列后才执行 `drainMissed`，保留 5 分钟早安宽限和 2 小时叫醒豁免。跨午夜晚安统一按 `goodnightBelongDateKey` 归日，严格校验 `HH:MM` 并拒绝相等的起止时间，移除空 `upsertEmotionState` 调用。
- **约会与吃醋（P0-10、P0-11）**：约会最长 12 小时，跨上海自然日后到达或超过 05:00 自动以 `abandoned` 结案。吃醋判断前剥离图片、语音系统包装标签，保留语音转写，移除单字“她”“他”的误触发。
- **Docker 与离线信件密钥（D-1 ~ D-3、P1-7）**：`Dockerfile` 和 `docker-compose.yml` 显式设置 `TZ=Asia/Shanghai`，Compose 持久化 `./assets/stickers`。`src/auth.mjs` 与 `src/letter.mjs` 共享 `resolveAuthSecret()`。
- **记忆撤回、准入与手动记忆（P0-1 ~ P0-5）**：`src/db.mjs` 新增 `memory_revoked_turns`、`clear_revision` 和 `clear_turn_id_cutoff`，迁移时一次性保存可见性快照。按证据单条撤回时保留手动画像、其他日期摘要、当天正常对话和历史约定。摘要版本 `summary_revision` 与并发校验版本 `revision` 分开记录，保留并发写入检查和已有封锁。删除或编辑独立的 `manual` / `system_event` 记忆只撤回原内容及其派生记录，保留无关对话及升级前的日、周、月摘要。撤回无证据的旧事实会推进 `turn_id_cutoff`，阻止召回旧版摘要、范围起点不晚于截止轮次的日摘要及其派生周摘要和月摘要。`src/memory.mjs` 的 `extractAndUpdateUserProfile` 合并 `notes` 时保留原内容并保护手动条目。`src/memory_provenance.mjs` 按分句拦截问句、剥离先导词、仅对带明确纠错前缀且保留原陈述或话题的紧邻纠错放宽判定，支持仅含 `retract_memory_ids` 的撤回。`runDaily` 跳过纯助手轮次，避免助手内容反向污染记忆。`manual` 和非用户 `system_event` 贯通写入、索引、严格召回与归因，禁止 `system_event + user`。

### Added
- **M3-3** 新增 `node scripts/m3_3_check.mjs`，离线验证 P2-1 ~ P2-16（不含已撤回的 P2-15）全部 15 项质量与一致性修复。
- **M3-2B** 新增 `node scripts/m3_2b_check.mjs`，离线验证贴纸锁与参考图编码、衣橱互斥与笔记清理、抖音巡检告警/退避/异步合成/`sau_cli` 契约，以及生图/视觉 Provider 密钥模型透传与降级隔离。
- **M3-2A** 新增 `node scripts/m3_2a_check.mjs`，离线验证账号/伴侣删号级联 11 张表与 `user_memories` 清理、10MB 白名单、`/api/health`、Provider 空模型键清理、情绪同步及动态 Turnstile 配置。
- **M2-2** 新增 `node scripts/m2_2_check.mjs`，基于临时数据库与进程内 Express 分发离线验证 `prompt-debug`、`state-inspector` 14 类状态快照、8 个干预端点多租户隔离及前端自托管契约。
- **M3-1** 新增 `node scripts/m3_1_check.mjs`，基于临时数据库与进程内 Express 分发离线验证多租户越权隔离、外发密钥边界、SSRF 防护、流截断与 `P2-17` 回归。
- **M2-3B** 新增 `node scripts/m2_3b_check.mjs`，使用临时 SQLite 和进程内模型响应覆盖十项回归，无需联网或监听端口。
- **M2-3A** 新增 `node scripts/m2_3a_check.mjs`，用临时 SQLite 库和模拟模型、投递接口离线验证六项修复。
- `scripts/m2_1a_check.mjs` 使用隔离数据库和模拟接口验证 M2-1A。
- **微信 24 小时窗口状态（M1-1，`src/api.mjs`、`src/ilink.mjs`、`src/db.mjs`）**：`GET /api/companions/:id/status` 新增 `wechat_window_open`、`wechat_window_expires_at` 和 `proactive_unanswered`。窗口按内存和数据库中较新的时间戳计算，不返回 token。
- **专项验证脚本**：`scripts/reminder_once_lifecycle_check.mjs`、`scripts/small_step_b_check.mjs`、`scripts/small_step_c_check.mjs`、`scripts/batch1_closeout_check.mjs`、`scripts/check_time_hygiene.mjs`。

---

## [Unreleased] - 2026-12-15

### Added
- **入站照片本人识别（双层自识架构，`src/photo_identity.mjs`、`src/db.mjs`、`src/providers/vision.mjs`、`src/providers/custom.mjs`、`.env.example`、`scripts/photo_identity_recognition_check.mjs`）**：
  - **Layer 1 确定性感知指纹库（`companion_photo_fingerprints` + `companion_photo_fingerprint_sources`）**：记录 SHA-256、128-bit 梯度哈希（`dhash` + `vhash`）、4×4 sRGB 色彩签名与低熵抗碰撞标识，并将文件来源映射与内容指纹分离存储以保证多副本目录同步幂等，支持微信压缩/缩放/北裁切回传与全库精确 SHA-256 命中（突破历史条数截断），并在入站比对时懒回填历史相册、结合 `companion_photo_log` 区分风景/自拍的旧目录与本地头像、以及旧库 `classification_version` 升级自动重分类（严格排除外部上传的 `wardrobe/item_*` 与 `dates/env_*`）。
  - **Layer 2 多图视觉身份核验兜底**：在 Layer 1 未命中且画面含人物时，自动拉取锁定人物参考照（或 R2 / 相册近照 / 本地头像）发起多图核验（单图模型自动降级左右拼接对比图），仅高置信一致才确认为本人，防止电商模特/路人误判；可通过 `PHOTO_IDENTITY_RECOGNITION_ENABLED` 开关统一控制读写全链路，并接入 CI。
- **相册工具调用（Phase 1C）** 微信主对话根据当前任务、历史投递和动态姿势目录选择重发、重拍、查进度、取消或新拍。重拍目标不清时先反问，审查重试和连续来信不会重复执行已启动的操作。
- **聊天模型兼容** OpenAI 兼容接口（含流式）、Anthropic 与 Gemini 支持原生工具调用。`CHAT_TOOL_CALLING_ENABLED=auto` 默认缓存不支持工具的模型并改用辅助分类器，设为 false 可直接使用分类器。新增离线验收及可选语料评估。
- **相册对话与多入口接入（Phase 1B）** 微信支持查询进度、按照片或姿势重发、换姿势重拍与取消自动投递。自拍、风景、约会合影和 Web 试穿共用相册，承诺补发优先使用已有原图，送达后自动结案。
- **相册与照片投递（Phase 1A）** 试穿、今日穿搭与开箱先保存原图，再投递微信。慢任务会提示进度，重启后中断任务标为未知。相册按人设与接收方隔离，删除账号或人设时同步清理本地与 R2 资产。

### Fixed
- **修复苏晴发出照片再发回给她时认不出自己及下游误劫持问题（`src/bot.mjs`、`src/playground.mjs`、`src/photo_album.mjs`、`src/photo_sender.mjs`、`src/visual_identity.mjs`、`src/wardrobe.mjs`、`src/date_mode.mjs`、`src/moderation.mjs`、`src/reply_pipeline.mjs`、`src/reply_prompt.mjs`、`src/reply_review.mjs`、`src/api.mjs`）**：
  - 微信与网页端入站图改走 `recognizeInboundImageForCompanion`，本人照片自动切回本人视角并注入 `inboundPhotoIdentity` 上下文（多图连发场景按图序号区分本人照与普通外部图）；更换头像或重置视觉形象时同步清理旧指纹。
  - 彻底隔离入站图片标签与用户自然语言指令：在微信消息接收与入队阶段为下载失败图片写入占位记录，确保跨下载失败、多批连发及截断均维持不可变 `originalIndex`；用户形象照持久化改为显式授权分类器（区分 `save`/`deny`/`question`/`none`，拒绝「请勿/禁止/不同意/存了吗？/不是我的形象照」及未下载成功图），目标未清晰授权或解析失败时禁止覆写；修复衣橱误将苏晴本人照片当成商品入库、Grounded 回复审查拒掉本人自识，并将 `scrubPhotoImpersonation` 收口为分句判定（清除陈述句「呢」与感叹号残留并拦截「照片已发给你了+问句+表情包」，同时放行非照片「拍」与真问句/否定/过去回忆）；区分单人约会打卡照（`self`）与双人合影（`couple`）。
- 微信相册重发或补发成功后保留真实照片配文，避免误报表情冒充照片。新拍需要确认、生成失败、原图丢失、已经送达或状态未知时，允许自然询问是否再拍。
- 修复相册误拦新图和普通聊天、跨场景重发旧照、连续重拍提前解锁的问题。双轮拍摄保留更长的自定义超时，补充自拍承诺实际计时回归。
- 试穿不再因 90 秒等待结束而丢图。微信限流与失败独立记账，双轮试穿保留首轮降级结果。自定义生图接口仅在明确不支持扩展参数时重试，试穿禁用纯文生图降级。


## [Unreleased] - 2026-12-05

### Added
- **v2.2 · Phase B 赛博朋克沉浸试衣间、17 细分多层槽位、自动 2-Pass 分批渲染与多生图引擎自由切换（`public/app/wardrobe.*`、`src/db.mjs`、`src/wardrobe.mjs`、`src/wardrobe_stylist.mjs`、`src/providers/image.mjs`、`src/providers/custom.mjs`、`src/ai.mjs`、`src/api.mjs`、`scripts/cyber_fitting_room_v22_check.mjs`）**：
  - **独立沉浸试衣间页 `/app/wardrobe.html`（零外链 CSP 安全）**：左半屏赛博朋克式「人形双列环绕槽位 + 中央 2D / 360° 环拍拖拽 / 3DGS `.splat` & `.glb` 交互舞台 + `hero_combo_render` 组合同步角标」，右半屏「按槽位搭配 / 我的套装 / 精选灵感库」双层筛选与即时点穿点脱，并在控制台快捷入口与衣橱顶栏提供直达跳转。
  - **17 细分多层装备体系与隐私内层护航**：支持头部四槽（帽子 `headwear` / 发卡发饰 `hair_acc` 最多 3 件叠戴 / 眼镜 `eyewear` / 耳饰 `earrings`）、上身三层（贴身内搭 `inner_top` + 主上衣 `top` + 外套 `outerwear`）、下身三层（贴身底裤 `inner_bottom` + 安全裤 `safety_shorts` + 裙裤 `bottom_or_dress`）、足部三层（丝袜 `tights` + 运动袜/堆堆袜 `socks` + 鞋子 `shoes`）及颈饰（最多 2 件）/手饰（最多 3 件）/包包叠戴；`migrateWardrobeV22()` 自动将历史丝袜/袜子/围巾/手套平滑迁入新槽位；新增 `filterRenderVisibleWardrobeItems` 默认隐藏被外衣遮盖且未开启 `is_inner_visible` 的贴身内层。
  - **自动 2-Pass 接力试穿渲染**：当外显带图单品超出单轮上限且当前引擎支持多图编辑时，`generateOutfitTryonImage()` 自动分两轮渲染（Pass 1 主体大件定妆 → Pass 2 传回 Pass 1 成品 + 原始锁脸锚点 Image 2 + 剩余配饰图），突破 8 张参考图上限并防止二次重绘跑脸。
  - **多生图引擎配置档（Image Profiles）与原生 xAI Grok 支持**：新增 `customImage` 动态 `configOverride`、`xaiGenerate` 原生生图通道及 `IMAGE_PROFILES_JSON` + secret key 脱敏管理 API（`GET/POST/DELETE /api/image-profiles` 与 `/test`），支持同时配置 GPT / Grok / Gemini / 任意中转并按单次渲染或套装（`preferred_image_profile_id`）自由切换；新增回归测试 `scripts/cyber_fitting_room_v22_check.mjs` 接入 CI。
- **v2.1 · 季节大类衣橱、居家/日常/礼服三场合闭环与赛博朋克式「保存为套装」系统（`src/db.mjs`、`src/wardrobe.mjs`、`src/garment_extractor.mjs`、`src/wardrobe_stylist.mjs`、`src/api.mjs`、`public/app/dashboard.*`、`scripts/wardrobe_sets_v2_check.mjs`）**：
  - **结构化季节与场合标签（`season_group` + `occasion` + `is_full_outfit`）**：`companion_wardrobe` 新增结构化季节（`spring` / `summer` / `autumn` / `winter` / `all_season`）、场合（`daily` / `home` / `formal`）与整套标识，迁移自动回填历史藏品，Vision 发图送礼与截图扒同款入库自动打标，并在展柜卡片支持行内调整。
  - **赛博朋克式「保存为套装」与整套穿脱（`companion_wardrobe_sets`）**：支持将当前在穿多件单品（或自定义单品组合）保存为命名套装卡片、按季度与场合自动归类、在 `🧩 套装` 展架统一展示（兼容原生整套与自由组合套装），支持一键整套穿脱、拍整套大片、独立删套不删单品以及聊天按套装名点名换装。
  - **主理人三场合穿搭闭环（`wardrobe_stylist.mjs`）**：新增 `resolveTargetOccasion()`，在夜间宅家/睡前自动启用 `home` 居家服/睡衣策略（屏蔽厚羽绒服与晚礼服），外出 `daily` 自动屏蔽睡衣/礼服，正式派对 `formal` 按实时气温挑对应季节礼服，并将已保存套装注入主理人决策列表。
  - **Dashboard 双层展架升级（含 Phase A 交互完善）**：新增顶部 Apple 风格常驻 6 季节分段条（`全部 / 春 / 夏 / 秋 / 冬 / 四季` 不因空档隐藏）+ 实时杭州天气角标 + 「🧩 组装套装」显式单品多选组合器 + `🧩 套装` 常驻子类展架；左侧人物主舞台引入 `hero_combo_render` 组合指纹缓存，精准展示多件合拍全身照并在仅着旧单品照时提示一键「✨ 合拍当前全身」；精选服装灵感库补齐季节/场合结构化元数据，支持季节+部位双层筛选与多选「💎 批量入衣柜 / 🧩 入柜并存为套装」（`POST /api/companions/:id/wardrobe/presets/batch`），并补充对应回归校验至 `scripts/wardrobe_sets_v2_check.mjs`。
- **v1 · 杭州实时天气感知与穿衣 / 拍照 / 聊天全链路联动（`src/utils/weather.mjs`、`src/wardrobe_stylist.mjs`、`src/wardrobe.mjs`、`src/photo_planner.mjs`、`src/plan_tasks.mjs`、`src/companion.mjs`、`src/reply_pipeline.mjs`、`src/reply_prompt.mjs`、`src/reply_review.mjs`、`src/api.mjs`、`scripts/weather_awareness_check.mjs`）**：
  - 新增免 Key Open-Meteo 天气底座 `src/utils/weather.mjs`（默认杭州 `30.25, 120.17`，支持 `PHOTO_CITY_NAME` / `PHOTO_CITY_LAT` / `PHOTO_CITY_LON` / `WEATHER_LIVE_ENABLED`），具备 30 分钟内存缓存、3 小时旧缓存降级及无数据 fail-open，综合实际气温与体感气温划分四档穿衣温区（寒冷 / 偏凉 / 舒适 / 偏热）。
  - 接入 `wardrobe_stylist.mjs` 自主选衣与晨间 OOTD：按温区过滤/排序已有衣橱与灵感预设，识别棉衣/毛绒/羊毛长裤/围巾/裸穿丝袜/派对礼服等单品特征，冷天缺冬装时优先切换冬季灵感款式，并将天气摘要持久化至 `stylistNote`。
  - 接入 `wardrobe.mjs` 试穿生图与 `photo_planner.mjs` 主动/请求拍照：实时更新天气事实、动态天气护栏（拉取不到自动回退原保守护栏）、白天雨雪阴天窗景光影及无衣橱人设英文穿搭。
  - 接入 `plan_tasks.mjs`、`api.mjs`、`companion.mjs`、`reply_pipeline.mjs`、`reply_prompt.mjs` 与 `reply_review.mjs`：服务启动与定时巡检自动预热刷新天气，在普通聊天、主动消息及 Grounded 模式自然注入并放行实时天气话题，并新增离线回归测试 `scripts/weather_awareness_check.mjs` 接入 CI。

## [Unreleased] - 2026-12-04

### Fixed
- **修复左侧人物展示卡片在切换新服装后仍残留播放旧 Flow 360° 视频的 Bug（`public/app/dashboard.js`、`public/app/dashboard.html`、`scripts/wardrobe_3d_check.mjs`）**：
  - `refreshHeroStage()` 移除旧的「跨槽位优先抢占 360° 视频」筛选逻辑，并在有在穿单品时不再回退至已脱下旧藏品的试穿照/视频（若新换穿的衣服尚未拍试穿照，则显示人物定妆照）；
  - 严格限制仅当主舞台展示的单品处于在穿状态（`status === 'wearing'`）且为最新换穿主单品（`wearing[0]`）时才激活 360° 环拍视频；
  - 新增 `stopHeroVideo()` 彻底清理 `onloadeddata`/`onerror`、移除 `src`、释放 Blob URL 并调用 `videoEl.load()`，同时以单调递增 `heroRefreshSeq` 拦截过期异步回调，防止切装后旧视频重现。

### Added
- **数字衣橱路线 B · Google Flow 360° 视频 → Colab L4 3DGS (`.splat`) 真人高颜值真 3D 展示引擎（`public/app/splat-viewer.js`、`scripts/colab_wardrobe_3dgs.ipynb`、`src/wardrobe_3d.mjs`、`src/storage.mjs`、`src/api.mjs`、`public/app/dashboard.*`、`scripts/wardrobe_3d_check.mjs`）**：
  - **自托管零外链 WebGL2 3DGS (`.splat`) 查看器（`public/app/splat-viewer.js`）**：按需懒加载、内联 Blob Worker 深度计数排序（无需 COOP/COEP），完整支持鼠标/触屏**上下左右全向 360° 立体轨道拖拽旋转**、滚轮/双指缩放、平移、自动旋转开关与上下翻转校正，保留真人肤质、发丝与薄纱通透感，彻底告别单图网格恐怖谷。
  - **后端 `.splat` 兼容与 40MB 上传上限**：`validateSplatBuffer` / `validate3dModelBuffer` 校验标准 32 字节/点 `.splat` 与 `.glb`，文件大小上限提升至 `40MB`，展柜卡片角标自动区分 `🧊 3DGS` 与 `🧊 3D✓`，灯箱新增「📋 复制 Flow 360° 提示词」与「✨ 下载 Colab 3DGS 脚本」（`GET /api/wardrobe/colab-3dgs-notebook`）。
  - **Colab Pro L4 GPU 视频转 3DGS Notebook（`scripts/colab_wardrobe_3dgs.ipynb`）**：适配 Python 3.13 / CUDA 13，支持 `offline_upload`（零公网端口暴露）与 `online_api` 双模式，自动完成 `ffmpeg` 抽帧、`rembg` 人物前景分离去除杂乱背景、`COLMAP` 相机位姿解算（纯白棚自动回落 360° 环拍轨道初始化）、`gsplat` L4 GPU 训练与 32 字节 `.splat` 规范化导出。

- **数字衣橱 3D 旋转展示 · 终极双模引擎（Veo 360° 环拍 + Flow 直传 + 自托管 `.glb` 3D 查看器 + Colab Pro 批量生成脚本）（`src/wardrobe_3d.mjs`、`src/db.mjs`、`src/storage.mjs`、`src/api.mjs`、`public/app/dashboard.*`、`public/vendor/model-viewer.min.js`、`scripts/colab_wardrobe_3d.ipynb`、`scripts/wardrobe_3d_check.mjs`）**：
  - **Route 1（人物 360° 拖拽环拍主舞台与灯箱）**：新增 Google Gemini Veo Image-to-Video（`predictLongRunning` 异步轮询与成品下载）及免费 Google Flow MP4/WebM 二进制直传接口，本地落盘并自动镜像 Cloudflare R2 CDN；控制台左侧角色大舞台与衣橱灯箱均支持静音循环展示与鼠标/触屏左右拖拽 360° 实时控帧旋转，轻点才跳转衣橱。
  - **Route 2（单品真 `.glb` 3D 模型交互查看器与 Colab Pro GPU 批处理）**：自托管 `@google/model-viewer` 懒加载引擎（严守 `CSP_ENABLED=true` 零外链脚本），支持 360° 自由轨道拖拽、滚轮/双指缩放与自动旋转；同步提供 Google Colab Pro GPU（Hunyuan3D-2，适配 L4 / A100 / T4 与 Python 3.13 + CUDA 13）Notebook（`scripts/colab_wardrobe_3d.ipynb`，支持 `GET /api/wardrobe/colab-notebook` 一键下载）：
    - 默认切换为**纯离线上传/下载模式（`offline_upload`）**（零公网端口暴露，同时保留 `online_api` 批量回传可选）；
    - 修复 Colab 环境 6 项兼容性与效果问题：过滤 `requirements.txt` 核心包防覆盖 CUDA PyTorch、锁定 `transformers>=4.46.3,<4.54.0` + `huggingface_hub<1.0` + `diffusers==0.32.2`、非隔离编译 `custom_rasterizer`/`differentiable_renderer`（`pybind11 ninja` + `--no-build-isolation` / `build_ext --inplace`）、严格先 `import torch` 避免 `libc10.so` 报错、新增透明通道检测自动 `BackgroundRemover` 抠图、以及 `FloaterRemover` + `DegenerateFaceRemover` + `FaceReducer(max_facenum=40000)` 减面控体积（≤25MB）与显存管道全局缓存。

### Added (Earlier in Unreleased)
- **个人抖音工作台「人物一律 Q 版小人」约束 + Q 版三视图参考管理 + Sidecar 私密推送状态同步（`src/plugins/publishers/douyin_studio.mjs`、`src/api.mjs`、`public/app/studio.*`、`scripts/phase4_assets_check.mjs`）**：
  - 在抖音草稿构思与生图渲染全链路强制注入人物 Q 版化规则：凡画面包含苏晴、苏晴与对方同框或任意其他人物形象，均统一绘制为 2.5 头身 Q 版小人插画并跳过人像美颜滤镜。
  - 新增苏晴与本人 Q 版小人三视图上传、预览与清除接口（`/api/companions/:id/social/chibi-refs/:role`，本地 + R2 CDN 双写）及工作台可视化配置面板；生图时自动按单人/双人画面智能挂载对应三视图参考图并禁止输出三视图拼图。
  - 修复 Sidecar 推送为私密草稿（`publish_mode='sidecar_draft'`）后工作台角标与推送按钮仍保持未推送高亮态的问题，现显示「已私密推送」角标与置灰「✓ 已私密推送」防重复误点，并在卡片内联展示推送异常提示；重新合成素材后自动重置推送状态。
- **全站静态媒体全面接入 Cloudflare R2 双写与 CDN 直连加速（抖音工作台、表情包工坊、约会照、角色定妆照与本人形象照）**：
  - **个人抖音工作台（`src/plugins/publishers/douyin_studio.mjs`、`src/db.mjs`、`src/api.mjs`、`public/app/studio.*`）**：合成的配图（`img_*.png`）、口播配音（`voiceover.mp3`）与 9:16 短视频（`douyin_9x16.mp4`）在保留本地热缓存供 Sidecar 极速上传的同时自动双写至 R2 并持久化 `media_public_urls_json`；前端直出 CDN 预览/播放/下载，彻底解决跨洋隧道拉大图卡「加载中…」，且在 R2 不可用或未配置时自动无感回退鉴权代理；同步在 CSP 头放行 `media-src https:`。
  - **表情包工坊与心愿收藏箱（`src/stickers.mjs`、`src/sticker_studio.mjs`、`src/api.mjs`）**：手动上传、精选拉取、AI 定制与心愿候选图全部双写至 R2（`stickers/`、`stickers/candidates/`）并直出 CDN，删除或拒绝心愿时同步清理 R2 对象；同时在容器环境（`XIYU_DATA_DIR`）自动将可写目录迁移至 `${XIYU_DATA_DIR}/stickers` 并幂等拷贝内置存量表情包，修复只读 `/app/assets/stickers` `EACCES` 与容器重建丢失风险。
  - **约会剧场照片、本人形象照与角色定妆照（`src/date_mode.mjs`、`src/api.mjs`、`public/app/dashboard.*`）**：锁脸上传/锁定角色定妆照、本人形象照与约会打卡照/赛博合影均双写至 R2 并透出 CDN 直链，控制台左侧大舞台与约会面板优先直连 CDN 并在异常时自动回退鉴权代理，后端代理端点亦支持本地缺档时自动从 R2 回源。
  - **存量媒体一键同步工具与回归测试（`scripts/sync_media_to_r2.mjs`、`scripts/phase4_assets_check.mjs`）**：新增幂等 CLI `scripts/sync_media_to_r2.mjs`（支持 `--dry` 预览）一键将历史本地静态媒体镜像至 R2 并回填直链，并在 `phase4_assets_check.mjs` 补齐抖音素材、表情包与约会/形象照 R2 双写断言。

### Fixed
- **微信高清发图画质升级，对齐网页端试穿清晰度（`src/photo_sender.mjs`、`src/image_beautify.mjs`、`scripts/photo_aspect_smoke.mjs`）**：
  - 微信日常发图补齐 `inputFidelity: 'high'`，五官、发丝与服装纹理保真度与网页试穿完全对齐；
  - `writeConvertedPhoto()` 输出规格从 `768×1024` WebP（`quality=85`）升级为高清 `1080×1440` / `1440×1080` 原生 JPEG（`quality=92`，全身试穿与约会合影上限提升至 `1200×1800`），像素量翻倍且避免微信端对 WebP 二次强压发糊；
  - `REALISM_CORE` 移除导致画面偏软的 `casual amateur snapshot` / `natural film grain` 词条，并将 `image_beautify.mjs` 默认整图高斯模糊 `IMAGE_BEAUTIFY_BLUR` 调整为 `0`（零模糊，仍支持通过环境变量按需开启）。
- **升级聊天发图送礼为「整套多件识别 + 自动去人物去背透明平铺图 + 拆箱穿/上衣连衣裙互斥自动脱下」（`src/wardrobe.mjs`、`src/garment_extractor.mjs`、`src/db.mjs`、`src/api.mjs`、`scripts/wardrobe_tryon_check.mjs`）**：
  - `analyzeWardrobeItem()` 升级为多件服饰拆解：发送整套穿搭（如「棒球服外套 + 百褶短裙 + 过膝袜」）或附言「一套/整套/套装」时，完整合并识别所有单品为 `整套穿搭`（`isFullOutfit=true`），不再退化成单件「上衣 · 衣服」。
  - `handleInboundWardrobeTurn()` 新增自动去人物 + 去背景透明平铺 PNG 提取（在途快递后台异步提取并自动同步 R2，点击「提前拆箱穿」或试穿时平滑等待完成；即时试穿同步提取），展示柜与试穿照不再残留原图陌生模特与杂乱背景。
  - 修复提前拆箱穿/换穿时原连衣裙仍保持「在穿」的问题：`isFullOutfitItem()` 同步识别「一套/整套/套装」，整套穿上自动脱下全部旧在穿单品；同时在 `wearWardrobeItem()` 增加连衣裙与普通上衣的槽位互斥保护。
- **修复微信「先发文字、几秒后发图」送礼时丢图导致未创建在途快递 & 误触发自拍的问题（`src/bot.mjs`、`scripts/wardrobe_tryon_check.mjs`、`scripts/sync_media_to_r2.mjs`）**：
  - 修复 `src/bot.mjs`「发送前二次合并」递归调用 `processUserTurn` 时漏传 `_pend.inboundImages`（与 `userParts`）的 Bug，避免先发“给你买了一套新衣服，等拿到了看看合不合身”再发图时，合并重回丢失图片流导致衣橱未入库 `in_transit` 在途快递。
  - 新增入站媒体预处理计数（`inflightPreprocess`），当图片/语音仍在下载与 Vision 识别期间自动顺延同会话 burst 冲刷窗口，让「先文后图」在首轮即可自然合并。
  - 将 `wardrobeOutcome.intent === 'order_delivery'` 纳入专用流判定，防止在途快递送礼被误判为「索要现场自拍」并错误回复「稍等 我拍一张」。
  - 同步修正 `scripts/sync_media_to_r2.mjs` 约会表查询字段名（`photo_paths`）。
- **修复自定义 Vision「测试连接」报错 `undefined/chat/completions`（`src/providers/vision.mjs`）**：
  - `testVisionProvider('custom')` 改为走 `customVision()`（读取用户配置的 `VISION_BASE_URL` 并放宽超时至 25s 兼容思考模型），不再读取 `REGISTRY.custom.baseURL`（`undefined`）。
- **左侧人物主舞台防显示平铺图 + 截图提取自动试穿 + 在途快递倒计时提示 + Admin 凭据 Docker 持久化（`public/app/dashboard.*`、`src/api.mjs`、`src/garment_extractor.mjs`、`src/admin.mjs`）**：
  - 左侧「✨ 今日穿搭大片」主舞台改为仅展示苏晴本人试穿照或基准定妆照，不再将无头商品平铺图顶上人物展台。
  - 「截图扒同款」勾选「同时穿上」入库时自动脱下旧穿搭并立即触发试穿拍摄；Vision 不可用时的兜底平铺 Prompt 升级为整套完整穿搭（上装+下装/裙装）。
  - 玻璃展示柜「📦 在途」卡片新增预计送达时间倒计时与「📦 提前拆箱穿」操作按钮。
  - 修复 Docker 内 `.admin-credentials` / `.admin-secret` 写入只读 `/app` 报 `EACCES` 的问题，改为优先持久化至 `XIYU_DATA_DIR`。
- **微信入站加密图片解密 + 柔性语义/LLM 穿搭意图识别 + 微信发图防裁剪全身保留（`src/media.mjs`、`src/bot.mjs`、`src/photo_sender.mjs`、`src/wardrobe_stylist.mjs`、`src/wardrobe.mjs`、`scripts/phase4_assets_check.mjs`）**：
  - 新增 `downloadInboundImage()` 对称实现微信 iLink 入站加密 CDN（`media.full_url` / `encrypt_query_param`）下载与 AES-128-ECB 解密及 MIME 识别，修复微信发图送礼（如“给你买了一套衣服，等拿到了看看合不合身”）收不到图片流导致未入衣橱的问题，并同步入柜商品图至 R2 CDN。
  - 将今日穿搭与主理人自主搭配识别升级为「双线索柔性语义匹配 + 轻量 LLM 意图兜底」（`classifyWardrobeTalkIntentSmart`），自然覆盖“那现在小晴可以给我看看今天的穿搭吗”“你今天穿了什么啊，给我看看呗”等任意口语与创意表达。
  - 修复 `writeConvertedPhoto()` 对 2:3 竖图额外放大 1.13 倍再裁切导致切掉 41% 下半身的问题：衣橱试穿图与约会合影（`preserveFullFrame=true`）发微信改为无裁剪等比转 WebP 完整保留头到脚全身画面；普通照片改为精确最小覆盖裁切。
  - 新增 `isFullBodyFriendlyPose()`，苏晴晨间自主穿搭与今日穿搭拍照自动过滤上半身特写（`CLOSE_SELFIE` / `upper`）姿势并强化全身头到脚构图。
- **线上衣橱商品图/试穿照直连 R2 CDN 加速 + 修复展柜加载裂图 Bug（`src/db.mjs`、`src/wardrobe.mjs`、`src/api.mjs`、`src/wardrobe_stylist.mjs`、`public/app/dashboard.*`、`src/auth.mjs`）**：
  - `companion_wardrobe` 增量新增 `source_public_url` 与 `tryon_public_url` 字段并自动回填预设 CDN 链；试穿照与商品图上传 R2 时持久化公开直链，展柜/今日上身台/灯箱/左侧人物主舞台优先直出 Cloudflare R2 CDN（异常时自动回退鉴权代理），解决跨洋 SSH 隧道拉取大 PNG 超慢卡住的问题。
  - 修复 `dashboard.css` 中 `.wardrobe-stage-img { display: block }` 覆盖 Tailwind `.hidden` 导致图片加载期间显示裂图图标的样式优先级问题。
  - 修复 Docker 容器内 `src/auth.mjs` 将 `.auth-secret` 写入只读 `/app/.auth-secret` 报 `EACCES` 的问题，改为优先持久化到可写数据目录 `XIYU_DATA_DIR`。

### Added
- **生产部署前自动备份数据库与配置（`deploy/release.sh`、`scripts/deploy_release_check.mjs`）**：
  - 在替换运行中的容器之前，自动将服务器 `data/bot.db`（优先 `sqlite3 .backup` 一致性快照，否则连同 `-wal/-shm` 一并保留）、`.env` 与 `docker-compose.yml` 以 `0700` 权限快照备份到 `.release/backups/<UTC时间戳>/`（自动保留最近 5 份），叠加原有的旧镜像自动回滚机制，确保升级失败可无损恢复。

## [1.23.0] - 2026-11-28

### Fixed
- **精选服装灵感库「收入展柜 / 穿着中」唯一绑定、防重复与置灰态同步（`src/db.mjs`、`src/api.mjs`、`src/pose_outfit_library.mjs`、`src/wardrobe_stylist.mjs`、`public/app/dashboard.js`、`public/app/dashboard.css`）**：
  - `companion_wardrobe` 增量补齐 `preset_id` 字段并在迁移时按 `slot + name + visual_prompt` 自动为历史藏品精确回填唯一 `preset_id`；`findWardrobeItemByPreset()` 严格按 `preset_id` 唯一匹配（无 `preset_id` 的旧数据仅按 `slot + name + visual_prompt` 三重精确匹配），彻底避免多款同名预设（如多条“短款连衣裙”）互相撞车。
  - `POST /api/companions/:id/wardrobe/preset` 改为幂等去重，已入柜单品不重复建档，点「立即穿上」时直接复用已有藏品；灵感库卡片与展柜状态实时联动，已入柜按钮置灰禁用为「✓ 已入展柜」，正在穿着显示「✨ 穿着中」，移出展柜后自动恢复可点击。

### Added

#### Phase 4-A++ · 真透明背景抠图平铺修复 + 苏晴「衣橱主理人」自主搭配与选姿势
- **截图抠图透明背景 PNG 修复（`src/garment_extractor.mjs`、`src/providers/custom.mjs`、`src/providers/image.mjs`、`src/providers/vision.mjs`、`public/app/dashboard.html`、`public/app/dashboard.js`）**：
  - 修复截图识别偶发 Vision 超时（压缩识别图至 768px 并将自定义 Vision 超时放宽至 55s）以及前端默认选中「原图快速入库」导致未触发抠图的问题：现默认选中「✨ 去人去背景透明平铺 PNG（推荐）」，并在超时或提取降级时向界面清晰提示原因、不再静默吞错。
  - `customImage()` 支持透传 `background=transparent` 与 `output_format=png`（上游不支持时自动平滑重试）；新增 `removeWhiteBackgroundToTransparentPng()` 边界 4-连通泛洪去背与 1px 柔边羽化算法，确保输出真正的 RGBA 透明背景 PNG，同时完整保护服装内部的白色领口与内搭衬衫不被误抠。
- **苏晴「衣橱主理人」自主穿搭与选姿势（`src/wardrobe_stylist.mjs`、`src/wardrobe.mjs`、`src/bot.mjs`、`src/plan_tasks.mjs`、`src/api.mjs`、`public/app/dashboard.*`、`public/app/playground.html`）**：
  - 新增 `src/wardrobe_stylist.mjs`：由苏晴结合当前季节、心情、今日日程与衣橱/灵感库藏品，自主决定今天穿什么、如何叠穿、摆什么拍照姿势，并写下第一人称「主理人搭配笔记」。
  - 接入每日 07:30 晨间自主换装（`plan_tasks.mjs`）、控制台展柜顶栏「👑 让苏晴自己搭」一键入口与今日上身台「主理人搭配笔记」展示，以及微信/网页聊天自然触发（如“今天穿什么你自己决定吧 / 你自己挑一身拍给我看”与“看看你今天穿了什么，拍一张给我”），自动沿用她自选的穿搭与姿势发来 OOTD 照；`buildWardrobePromptBlock()` 同步注入她的今日搭配小心思，且截图提取预览支持行内直接修改单品名称。
- **中英文 README 重写（`README.md`、`README.en.md`）**：全面同步数字衣橱、主理人自主穿搭、透明背景抠图、可视化姿势库、Cloudflare R2 双模存储、三层虚拟约会与双人合影、极光/暗夜双玻璃主题及完整目录/验证指令，中英功能表行数与发布一致性门禁完全对齐。
- **回归测试（`scripts/phase4_assets_check.mjs`）**：补充白底转真透明 PNG 边界泛洪不误伤内部白衬衫的像素级断言，以及苏晴自主搭配意图识别与决策落库断言。

#### Phase 4-A+ · Cloudflare R2 云图床 + 截图一键扒同款 + 自定义实图姿势/服装库
- **零依赖 Cloudflare R2 / 本地双模对象存储（`src/storage.mjs`）**：
  - 基于 Node 原生 `crypto` 实现标准 AWS SigV4（`PUT / GET / DELETE`）S3 协议客户端，自动兼容 `R2_ENDPOINT` 末尾带或不带 `/<bucket>` 的写法，支持 `R2_PUBLIC_URL` 自定义域 CDN 直链（如 `https://assets.charlexys.com`）与后端私密鉴权代理双模式，未配置 R2 时自动回落本地磁盘。
  - 试穿大片与双人约会合影落盘后自动静默镜像备份至 R2（`companions/<id>/wardrobe/` 与 `companions/<id>/dates/`）。
- **截图一键扒同款 & 姿势实图智能解析（`src/garment_extractor.mjs`、`src/providers/custom.mjs`、`src/providers/image.mjs`）**：
  - 支持上传任意穿搭截图 → Vision 自动拆解出多件分槽位单品清单（勾选单件或整套）；
  - 提供「⚡ 原图快速入库（零生图费）」与「✨ 去人去背景生成纯白底电商平铺图（Ghost Mannequin，消除模特人脸干扰）」双模式；支持独立低价环境变量 `GARMENT_EXTRACT_MODEL`（默认使用 `1024x1024` 轻量档并跳过人像美颜滤镜）。
- **自定义实图姿势库 & 服装库（`src/db.mjs`、`src/pose_outfit_library.mjs`、`src/wardrobe.mjs`、`src/date_mode.mjs`、`src/api.mjs`）**：
  - 新增 `custom_pose_library` 与 `custom_outfit_presets` 表及完整 CRUD，与内置目录自动合并（用户收藏实图置顶展示）。
  - 选中带实图的自定义姿势时，试穿大片与双人约会合影将实图作为独立编号参考图传入 `/images/edits`，注入严格的「仅借鉴动作与构图、绝不复制原图人物与衣物」指令；一键穿上自定义服装预设时自动携带高清商品原图参与试穿。
  - 新增 `/api/storage/{status,test-r2}`、`/api/wardrobe/catalog/asset/:kind/:assetId`、`/api/wardrobe/catalog/poses`、`/api/wardrobe/catalog/extract-{preview,save}` 与删除接口。
- **前端界面、一键换装联动与自动化回归（`public/app/dashboard.*`、`public/app/playground.html`、`scripts/phase4_assets_check.mjs`、`.github/workflows/ci.yml`）**：
  - 控制台服装灵感库新增 R2 状态标识与「✂️ 截图扒同款」折叠面板；单人试穿与双人约会姿势条均新增「＋ 上传姿势图」与自定义卡片删除能力；网页聊天室同步展示自定义双人姿势实图。
  - 修复服装灵感库点击「👗 立即穿上」时旧穿着衣物未自动脱下且不自动生图的问题：`createWardrobeItem` / `wearWardrobeItem` 支持原子脱下旧在穿衣物（`replaceAllWearing`），整套穿搭自动走 `FULL OUTFIT TRANSFER RULE` 全身迁移指令，点击「👗 立即穿上」后自动脱下旧装、触发高保真试穿图生成并实时刷新展示柜与左侧人物舞台。
  - 新增 `scripts/phase4_assets_check.mjs` 离线回归测试并接入 CI；新增 `scripts/sync_posewear_r2.mjs` 可复用同步工具，支持按严格安全（SFW）过滤将姿势图、四季/礼服穿搭图与完整中英提示词目录低并发同步至用户自有 Cloudflare R2 并幂等导入本地 SQLite。

#### Phase 4-A · 姿势库（单人试穿 + 双人约会合影）+ 精选服装灵感预设库
- **姿势与服装灵感目录（`src/pose_outfit_library.mjs`）**：
  - 内置 10 款单人试穿/叠穿姿势（对镜比耶、回眸轻笑、插兜酷girl、轻撩碎发、侧身秀包、窗边托腮、咖啡馆坐姿、街头抓拍、慵懒靠墙、俏皮眨眼），每款附带专属机位（`shotMode`）、英文取景/动作/表情/轻妆容描述。
  - 内置 6 款双人约会同框合影姿势（并肩贴贴比耶、温柔靠肩合影、餐桌干杯打卡、牵手回头抓拍、贴近镜头自拍、夕阳并肩看景）。
  - 内置 12 款精选服装灵感预设，完整覆盖 `top / outerwear / bottom_or_dress / shoes / bag / accessory` 六大部位槽位，无需自行找商品图即可一键穿上或收入展柜自由叠穿。
- **后端控姿与预设入柜接口（`src/wardrobe.mjs`、`src/date_mode.mjs`、`src/api.mjs`）**：
  - `buildLayeredTryonPrompt()` 与 `buildDatePhotoPrompt()` 支持传入 `poseId`，精准注入所选姿势的机位、动作、表情与轻妆容指令（不选时保持原有按心情/风格自然变化）。
  - 新增 `GET /api/wardrobe/catalog` 与 `POST /api/companions/:id/wardrobe/preset`，并在单品试穿、整套叠穿 OOTD 合拍、约会打卡照及赛博双人合影接口全面透传可选 `pose_id`。
- **Dashboard & Playground 可视化姿势图卡选择器（`public/app/pose-previews.js`、`public/app/dashboard.html`、`public/app/dashboard.css`、`public/app/dashboard.js`、`public/app/playground.html`）**：
  - 新增 `public/app/pose-previews.js` 零依赖矢量示意图渲染器：同时为 10 款单人试穿姿势、6 款双人约会合影姿势与 12 款精选服装预设绘制直观的时尚剪影/平铺款式预览图卡（附景别/部位角标、色块点与中文款式动作说明，并预留 `previewUrl` 支持后续挂载 R2 自定义实图），完整适配极光浅色与暗夜液态玻璃双主题；展示柜中尚未生成试穿照的预设单品也自动展示对应平铺预览图而非空白占位。
  - 数字衣橱展示柜顶栏新增「✨ 服装灵感库」抽屉（支持按部位筛选、色块预览、一键「立即穿上 / 收入展柜」），并在展柜上方新增横向「✨ 试穿姿势库」图卡选择条（同时作用于单品试穿与整套叠穿大片）。
  - 控制台「约会剧场」与网页沉浸聊天室「💕 约会剧场浮层」均新增「💕 双人约会合影姿势」图卡选择条（同时作用于约会打卡照与传背景赛博合影）。
- **回归测试与文档（`scripts/wardrobe_tryon_check.mjs`、`scripts/date_mode_check.mjs`、`TODO.md`）**：
  - 扩充离线自动化测试校验 10 单人姿势、6 双人姿势、12 款全槽位预设、零禁用称谓、`pose_id` Prompt 精准注入与预设入柜落库；Phase 4-B（360° 旋转展台）继续保留于 `TODO.md` 待后续接入视频生成资源。

#### Phase 1 · 数字衣橱 + 微信发图送礼试穿 + 快递拆箱闭环
- **技术架构文档**：新增 `docs/WARDROBE_AND_TRYON_ARCHITECTURE.md`，完整沉淀数据模型、状态机、微信连发图片融合、按品类机位路由与多图参考编辑策略。
- **数据层（`src/db.mjs`）**：新增 `companion_wardrobe` 表及索引、原子槽位唯一穿戴切换（`wearWardrobeItem`）、在途快递查询（`listDueWardrobeDeliveries`）与删角色级联清理。
- **衣橱领域层（`src/wardrobe.mjs`）**：
  - 意图分类（`tryon_now` 即时云试穿 / `order_delivery` 下单等快递 / `gift_instant` 立即赠送穿戴 / `wear_request` 文本点名换穿）。
  - Vision 结构化单品解析（品类/颜色/材质/英文生图描述）与商品原图安全落盘。
  - ≤80 token 精简常驻 Prompt 注入（`buildWardrobePromptBlock`），统一接入 `src/companion.mjs` 与 `src/reply_prompt.mjs` / `src/reply_pipeline.mjs`。
  - 按品类自动机位路由（衣服/外套/裙子 → `MIRROR_SELFIE`，鞋袜 → `FULL_BODY_LOW_MIRROR`，包包 → `SIDE_CARRY_HALF_BODY`，配饰 → `CLOSE_SELFIE`）。
  - 快递到期拆箱巡检（`runWardrobeDeliveryTick`），已接入 `src/plan_tasks.mjs` 每 10 分钟定时调度。
- **多图参考生图与高保真锁脸/叠穿升级（`src/providers/custom.mjs`、`src/providers/image.mjs`、`src/photo_sender.mjs`、`src/wardrobe.mjs`）**：
  - `customImage` 支持多图参考 `POST /images/edits`（`image[]` 携带完整未裁切人物定妆照 + 最多 3 件叠穿单品原图），优先传 `input_fidelity=high`（若上游不接受则自动降级标准 `/images/edits`，最后才 fail-open 降级 `/images/generations`）。
  - 修复人物试穿不像参考图的 3 个根因：① 移除对用户上传定妆照的盲几何裁切（`cropReferenceToFace`）；② 有人物参考图时不再注入写死的通用脸部描述覆盖真实长相；③ 新增 `buildLayeredTryonPrompt()` 在 Prompt 最顶部以 `Image 1 / Image 2..N` 严格绑定人脸与各部位穿搭层级，杜绝被 900 字截断或混入商品图模特脸。
  - 新增**单部位局部换装**与**多部位自由叠穿（OOTD 合拍）**：支持 `POST /api/companions/:id/wardrobe/outfit-tryon`、单品随时修改所属部位（`top / outerwear / bottom_or_dress / shoes / bag / accessory`）与单部位「脱下（`action: 'unwear'`）」，实现内搭 + 外套 + 裙装 + 鞋袜 + 包包 + 配饰自由组合叠穿并一键合拍整套大片。
- **微信连发图片融合（`src/bot.mjs`）**：`pendingBursts` 携带入站图片 Buffer，解决微信“先发商品截图 + 再发文字”分条发送问题，自动入库并触发异步试穿返图。
- **REST API 与网页端衣橱闭环（`src/api.mjs`、`src/playground.mjs`、`public/app/dashboard.html`、`public/app/dashboard.js`）**：
  - 新增 `GET/POST/PATCH/DELETE /api/companions/:id/wardrobe`、`GET /api/companions/:id/wardrobe/:itemId/image` 与 `POST /api/companions/:id/wardrobe/:itemId/tryon`（网页端直接生成试穿返图）。
  - 新增 `GET /api/companions/:id/visual-identity/status` 与 `POST /api/companions/:id/visual-identity/upload-reference`（支持 10MB 负载，网页端直接上传并锁定自定义人物定妆参考图）。
  - `src/playground.mjs` 接入数字衣橱 Prompt 注入与文本点名换装；Dashboard「衣橱与工具」升级为**精品玻璃展示柜**界面（柔光展柜顶灯 + 今日上身陈列台 + 分层分类展架 + 2~3 列 3:4 竖版陈列格 + 右下角原图/试穿照原地翻转角标 + 可折叠送礼抽屉 + 页内高清灯箱预览，适配明暗双主题）。
- **回归测试**：新增 `scripts/wardrobe_tryon_check.mjs` 并接入 `.github/workflows/ci.yml`。

#### Phase 2 · 三层虚拟约会与相处框架（异地恋底盘 + 拍图云约会/赛博合影 + 可结算约会剧场）
- **技术架构文档**：新增 `docs/VIRTUAL_DATING_AND_RELATIONSHIP_ARCHITECTURE.md`，沉淀「异地恋底盘 + 现实拍图/送礼/赛博合影 + 可开关可结算约会剧场」三层架构及与数字衣橱的联合闭环。
- **数据层与导入导出对齐（`src/db.mjs`、`src/persona_export.mjs`）**：
  - 新增 `companions.presence_mode` 字段（`local` / `ldr` / `digital`，默认 `local` 保持存量兼容），同步纳入 `ALLOWED_FIELDS` 与人设导入导出白名单。
  - 新增 `companion_date_sessions` 表及索引、完整会话 CRUD 封装与删角色级联清理。
- **核心领域层（`src/date_mode.mjs`）**：
  - **Layer 1 底盘**：`buildPresenceModeHint()` 为 `ldr`（异地恋）与 `digital`（清醒跨次元）生成防内耗相处底盘，不把物理距离造成的无法线下见面计为爽约。
  - **Layer 2 云约会与赛博合影**：`detectCloudDatePhotoContext()` 识别菜单/外卖（云饭搭子）、橱窗/试衣镜（云逛街专属买手）与餐桌空座/街景合影请求（`cyber_group_photo`），通过多参考图生图（人物参考图 + 环境照 + 当前衣橱穿搭）合成同框打卡照。
  - **Layer 3 可结算约会剧场**：`startDateSession()` 自动快照当前数字衣橱穿搭并锁定 `current_scene`；`settleDateSession()` 结束时汇总写入高权重共同记忆（`importance = 8`）、自动核销关联 `companion_open_loops` 为 `resolved` 并温和还原 `current_scene`。
  - **任务 1 × 任务 2 联动**：新增 `buildWeekendWardrobeBoomerangHint()`，周末生成日程时自动点缀他送的数字衣橱单品穿戴回访彩蛋。
- **全链路接入（`src/companion.mjs`、`src/reply_prompt.mjs`、`src/reply_pipeline.mjs`、`src/reply_review.mjs`、`src/plan_tasks.mjs`、`src/bot.mjs`、`src/playground.mjs`）**：
  - 微信与网页 Playground 均接入相处底盘、约会剧场自然启停/刷新与云约会上下文；微信侧支持发环境照异步回发赛博合影。
  - `src/reply_review.mjs` 在 `context.state.dateSession` 进行期间放行约会剧场现场互动（跳过独处日程覆写与动作旁白裁切），非约会状态保持原有严格审查零回归。
- **REST API 与 Dashboard 控制台（`src/api.mjs`、`public/app/dashboard.html`、`public/app/dashboard.js`）**：
  - 新增 `PUT /api/companions/:id/presence-mode`、`GET /api/companions/:id/date-mode`、`POST /api/companions/:id/date-mode/{start,end,photo,cyber-photo}` 与 `GET /api/companions/:id/date-mode/image/:fname`（`cyber-photo` 独立支持 10MB 负载）。
  - Dashboard「👗 衣橱与工具」新增「💕 相处底盘 & 约会剧场」面板，支持底盘切换、4 套快捷约会剧场启停、联动衣橱穿搭展示、约会打卡照/赛博合影生成与结算记忆核销反馈；统一衣橱入库与人物参考图上传接口返回契约（同时兼容 `ok/data` 与 `success`），修复 `res.sendFile` 在隐藏父目录（如 `.gemini` worktree）下默认拦截返回 `404 Not Found` 的问题，并支持衣橱商品图/试穿图点击查看大图。
- **回归测试**：新增 `scripts/date_mode_check.mjs` 并接入 `.github/workflows/ci.yml`。

#### Phase 3 · 约会双人同框合影锁脸修复 + 沉浸式聊天工具坞 + 清透极光/暗夜双玻璃主题
- **全通道锁脸与微信端完整对齐（`src/photo_sender.mjs`、`src/bot.mjs`、`src/date_mode.mjs`、`src/wardrobe.mjs`）**：
  - `src/photo_sender.mjs` 支持 `preGeneratedImagePath` 直通微信发送，同时针对横版三视图参考照自动跳过 `cropReferenceToFace` 居中裁切，在 `custom` 渠道下将 3:4 映射为 `1024x1536` 且免除通用脸部文本覆盖；日常自拍/主动发图强化发型+三视图去排版锁脸指令，并自动联动数字衣橱今日在穿单品（文字描述 + 最多 2 张衣橱单品参考图），实现日常发图的**人脸 + 发型 + 今日穿搭**三重一致。
  - 微信试穿返图、快递拆箱返图与微信约会/赛博合影全部统一走 `generateWardrobeTryonImage` / `generateDatePhoto` 高保真引擎（完整原图锁脸 + 6 槽位叠穿 + 双人同框）。
  - 微信端新增两项零门槛口令：直接发本人正面照并说“这是我的照片 / 以后合影用我这张”即可锁定本人形象照；约会剧场进行中直接发文字“咱俩拍张约会合影吧”即可异步收到双人约会场景照。
  - 修复两项实测细节：① `generateDatePhoto()` 生成合影后同步写入对话留痕并在 `buildDateSessionPromptBlock()` 注入已拍合影计数，避免下一轮聊天她还催“照片记得发我，我还没看呢”；② 扩充约会自然收尾识别（支持“今天就先这样啦 / 先这样吧 / 先到这 / 我先回去了”等口语），约会进行中说完即自动熄灭约会状态并结算写入长期记忆。
- **真实双人同框约会合影（`src/date_mode.mjs`、`src/api.mjs`）**：
  - 新增「我的形象照」存储与接口（`GET/POST/DELETE /api/companions/:id/user-visual-reference`、`GET /api/companions/:id/user-visual-reference/image`），拍约会打卡照与赛博合影时自动以 `[Image 1 伴侣定妆照, Image 2 本人形象照, Image 3 现实约会背景照, Image 4 当前衣橱穿搭图]` 严格编号绑定生成真实双人同框合影。
- **网页聊天室沉浸约会/送礼工具坞（`src/playground.mjs`、`src/api.mjs`、`public/app/playground.html`）**：
  - `POST /api/companions/:id/playground-chat` 支持 10MB 图片负载与 `image_purpose`（`gift` / `couple_photo` / `date_bg`），在聊天页直接打通发图送礼（回复后原地显影试穿照）、快捷开启/结束约会剧场、上传本人形象照、上传约会背景照生成双人合影，以及约会中纯文字说“拍张合影 / 来张合照”自动触发双人约会合影显影。
- **清透极光玻璃（默认浅色）+ 暗夜液态玻璃（深色）双旗舰主题（`public/app/dashboard.html`、`public/app/dashboard.css`、`public/app/dashboard.js`、`public/app/playground.html`）**：
  - 顶部栏新增一键「✨ 极光玻璃 / 🌌 暗夜玻璃」主题切换按钮；控制台左侧升级为 **角色光影大舞台**（自动展示她的最新 OOTD 试穿大片或定妆参考图，带实时穿搭标签与约会氛围徽章）。
- **表情/日常妆容自然变化 + 左侧人物舞台实时换装同步（`src/wardrobe.mjs`、`src/date_mode.mjs`、`public/app/dashboard.js`）**：
  - 锁脸仅锁定五官骨相与发型身份，不再锁死参考图僵硬表情和固定妆容；按角色当前心情（开心/害羞/撒娇/平静）与单品风格动态注入灵动表情、姿态与轻日常妆容变化。
  - 修复换装（穿上/脱下/试穿/叠穿合拍）与约会状态变更后左侧角色光影大舞台不自动刷新的问题，现已通过 `window.__refreshHeroStage` 实时联动切换最新在穿试穿照与穿搭标签。

### Fixed

#### P0 · 修复 Grounded Reply 强行覆写与审查误杀断片
- **`src/reply_review.mjs`**：
  - 修复 `enforceTurnScope()` 询问“在干嘛呀 / 在做什么”时未判断当前时段活跃对话历史的 Bug：此前即使刚聊了 20 轮“一起去商场”，只要 `activity.scene` 为空也会强行覆写为模板句 `我今天 14:00 的安排是约闺蜜去商场...`。现复用 `inActivityWindow` 判定，仅在当前时段无活跃对话记录时才回落日程计划回复。
  - 修复 `checkPersonalAnecdote()` 仅检索 `context.facts` 与 `personaFacts` 而忽略当前时段 `context.history` 导致对话中正常动作被误判 `invalid_review` 降级丢回复的问题。
  - 在审查 `RUBRIC` 中补充禁止纯文字口头承诺拍照的修订指引，避免草稿因命中 `detectPhotoPromise` 被硬判 `invalid_review`。
- **`src/reply_prompt.mjs`**：
  - 明确要求纯文字回复不得口头答应“拍给你/发照片/回头补图”，从源头减少触发 `ReplyReview` 降级兜底。

#### P1 · 修复每日日程与约定割裂、场景持久与长期记忆索引
- **`src/plan_tasks.mjs`**：
  - 新增 `buildScheduleCommitmentsHint()`：生成每日日程前自动读取当日及近期 `companion_open_loops`（`appointment` / 当日到期事项）以及前一日 `daily_summary`，作为最高优先级约束注入日程生成 Prompt，避免已约好一起逛街却在凌晨闭门编出“约闺蜜逛商场”的冲突日程。
  - 调整 `tick()` 定时顺序：将 `daily-summary` 提前至上海时间 `00:15`（早于 `00:30` 的 `daily-schedule`），并保留 `02:00` 幂等补跑。
  - 为 `runArchiveDailySchedule()` 增加近 30 条已归档活动去重（保留 `importance >= 6` 契约），减少重复日常流水账稀释长期记忆。
  - 为 `runDaily()` / `runWeekly()` / `runMonthly()` 补充 `indexSummaryMemory()`，在落库日/周/月总结时同步写入向量索引（fail-open，兼容无 embedding provider 环境）。
  - 修复 `ensureScheduleForCompanion()` 查询补全 `user_id` 字段以便读取摘要上下文。
- **`src/memory.mjs`**：
  - 优化 `MEMORY_SYSTEM_PROMPT` 对 `current_scene` 的抽取说明，支持识别角色确认进入的共同外出场景（如刚到商场、在店里逛街），减少 `current_scene` 长期停滞为 `"日常"`。

#### P2 · 修复 `[北京时间 ...]` 水印泄漏与场景照目录权限韧性
- **`src/ai.mjs`**：
  - 新增 `stripTimestampPrefix()`：在构造 `messages` 前清洗历史记录中已污染的 `[北京时间 ...]` 前缀，仅对 `user` 历史消息附带时间戳（避免 `assistant` 历史触发模型 few-shot 模仿泄漏），并在非内部调用出站前确定性剥离任何残留时间戳前缀。
- **`src/photo_sender.mjs` & `Dockerfile`**：
  - `Dockerfile` 预创建 `/app/public/avatars/scenes` 并归属 `xiyu:xiyu`。
  - `src/photo_sender.mjs` 新增 `resolveWritablePhotoDir()`：主目录遇到 `EACCES` / 不可写时自动降级到 `XIYU_DATA_DIR/companion_visuals/scenes`，避免宿主机挂载权限差异导致发图全量失败。

### Added
- **`TODO.md`**：登记后续迭代计划——「送礼物与数字衣橱系统（衣服/包包/鞋子 + 试穿返图）」与「陪逛街/陪吃饭虚拟约会方案（异地/跨次元世界观 + 约会剧场模式 + 云约会/赛博合影）」。
- **`CHANGELOG.md`**：建立版本变更登记台账。
- **`scripts/suqing_memory_continuity_check.mjs` & `.github/workflows/ci.yml`**：新增针对本次 P0～P2 修复的自动化回归测试脚本并接入 CI 门禁。
