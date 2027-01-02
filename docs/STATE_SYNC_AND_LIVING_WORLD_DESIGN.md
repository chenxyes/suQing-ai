# 状态一致性修复与「有生活线/人际关系」的日程演进方案

> 文档性质：已评审定稿 · Phase 1 实施中
> 当前分支：`kanjian_wenti_le`
> 评审依据：`state-sync-living-world-review-2027-01-01.md`（按个人自用场景价值分诊定稿）
> 对齐原则：Phase 1 聚焦本分支即可闭环的**状态同步 + 日程防重/防撞车**；Phase 2 将「常驻社交圈 + 多日生活弧线」与原规划 v2.3「杭州语义漫游 + NPC 奇遇」合体，放到独立分支先做最小闭环验证后再扩展。

---

## 一、背景与问题现场（前因）

结合 Dashboard 实际截图（`2027-01-01 14:23`，元旦周五）与日常使用体感，当前存在 4 个核心体验问题与 2 处 UI 细节瑕疵：

| 类别 | 现场表现（截图 / 使用体感） | 影响 |
| :--- | :--- | :--- |
| **1. 行程分裂（平行宇宙）** | 右侧「约会剧场」显示 **约会中 · 元旦閒逛（场景：和他一起元旦閒逛）**；左侧「她在做」与「SHE'S NOW（14:23）」却显示 **穿棕色针织开衫出门，和闺蜜逛商场** | 同一屏出现两个冲突的“此刻”，沉浸感瞬间破功 |
| **2. 穿搭撞车** | 右侧「本次联动衣橱穿搭」显示 **冬季象牙白毛衣 + 牛仔裤**；左侧日程自己写着 **穿棕色针织开衫出门** | 角色同时穿着两套不同的衣服，衣橱系统与日程打架 |
| **3. 每日一句与想念度出戏** | 左上角「今天她想对你说」挂着 **“哥哥，你今天怎么还没来消息，我衣服都挑好半天了，就等你一句话呢。”**，且想念度条满格 **想死了** | 人已经在约会现场了，顶栏还在催消息、满格想念，逻辑矛盾 |
| **4. 行程单调 & 杭州奇遇未生效** | 每天日程高度重复（逛商场、喝奶茶、吃面），没有固定朋友和连续人际线；预期中的「杭州奇遇」从未触发 | 长期陪伴缺乏“活人感”和城市漫游惊喜 |
| **UI 小瑕疵（顺手）** | ① 左侧「她在做」塞了长日程被截断成 `穿棕色针织开...`；② 「今天她想对你说」右上角朗读按钮使用系统 emoji `🔊` 渲染偏糊 | 视觉精致度略差 |

---

## 二、代码级根因复盘（后果由来）

### 2.1 状态源割裂（为什么约会与左侧打架）
1. **约会只写了 `current_scene`，没接进 `/today` 接口**：
   - `startDateSession()`（`src/date_mode.mjs:393-445`）开启约会时只更新了 `companions.current_scene`；
   - 而左侧「她在做」与「SHE'S NOW」的数据源是 `GET /api/companions/:id/today`（`src/api.mjs:2918-2969`），该接口**完全没有查询活跃约会**（未调用 `getFreshActiveDateSession(id)`），只按当前上海时间机械读取凌晨生成的 `companion_daily_schedule`。
2. **前端局部刷新漏联动**：
   - 在 `public/app/dashboard.js:4895-4946` 中，`startDate()`、结算按钮 `#btn-datemode-end` 与刷新按钮 `#btn-datemode-refresh` 完成后只调用了 `loadDateMode()`，没有同步刷新左侧的 `loadNowCard()` 与 `loadDailyThought()`。

### 2.2 穿搭撞车（为什么同时穿两套衣服）
- 在 `src/plan_tasks.mjs:112-114` 的定时任务编排中，`daily-schedule` 于 **00:30** 生成今日日程，早于 **07:30** 的晨间选穿搭任务 `daily-ootd`（`runDailyMorningOotdTick`）。
- 且 `generateScheduleFor()`（`src/plan_tasks.mjs:390-504`）在生成日程时既未读取数字衣橱 `wearing` 状态，也没有约束模型不要在日程文本里自由发挥具体的服装款式与颜色，导致凌晨随口编的“棕色针织开衫”与早上 OOTD / 约会穿搭撞车。

### 2.3 每日一句滞后（为什么约会时还在催消息）
- `generateDailyThoughtForCompanion()`（`src/thoughts.mjs:65-76`）在每日 02:35 生成后即缓存一整天（已存在则直接返回 `skipped: 'exists'`）。
- `GET /api/companions/:id/daily-thought`（`src/api.mjs:5902-5933`）只读取静态当日记录与 `getMissingLevel()`，没有感知当前是否正在约会剧场中。

### 2.4 为什么「杭州奇遇」完全没生效
- 经全仓排查及核对 `TODO.md:75-97` 确认：任务 4 目前只完成了 **v1（杭州实时天气）**、**v2.1（季节衣橱套装）**、**v2.2（赛博朋克试衣间）**。
- **v2.3「杭州语义城市漫游 + 常驻 NPC 奇遇 + 实景拍照与公域分享」目前仍处于 `[ ]（规划中）` 状态，尚未有对应业务代码落地**，因此并非触发失败，而是尚未实现。

### 2.5 为什么每天行程高度重复、缺乏人际关系（4 个代码缺口）
在 `src/plan_tasks.mjs:390-591` 中，`generateScheduleFor()` 存在以下 4 个直接缺口：
1. **缺少近几天避重**：`continuityHint` 只注入了**昨天 1 天**的高权重事件（鼓励延续 1–2 条），而 `src/db.mjs:3758` 现成的 `getRecentSchedules(companionId, todayKey, days)` 从未在 `generateScheduleFor()` 中被调用来做近 5 天去重。
2. **现成的天气与节日能力未接入日程**：`src/utils/weather.mjs`（`getCachedLiveWeather` / `formatWeatherSummaryShort`）与 `src/utils/reality_facts.mjs`（`festivalOnDate` / `buildRealityFacts`）均已实现，但 `generateScheduleFor()` 两个都没接。结果 1 月 1 日元旦（周五）被当成普通 `星期五（工作日）` 处理，也不感知冷暖晴雨。
3. **职业与活动模板窄**：`ageOccupationHint()`（`src/plan_tasks.mjs:571-591`）仅有寥寥数句固定提示（如逛街、咖啡店、追剧），缺乏多样化的生活素材输入。
4. **缺少持久化的人际角色与跨天弧线**：日程里写出的“闺蜜”“同事”都是无名氏一次性临时生成，没有固定名字、关系近况或跨天推进的事件链。

---

## 三、社区实践调研（如何打破重复行程 & 构建人际关系）

围绕“打破 AI 伴侣日复一日土拨鼠之日”与“让伴侣拥有可信的社交圈”，开源社区与商业产品主要有 4 种典型路线：

| 流派 / 代表项目 | 核心机制 | 优点 | 缺点 / 对溪语的借鉴 |
| :--- | :--- | :--- | :--- |
| **1. 全量多 Agent 模拟**<br>Stanford Generative Agents / a16z AI Town / `ai-npc-world` | 每个 NPC 都拥有独立记忆流、日程规划与反思循环；在地图相遇时用 LLM 实时对话并触发改程 | 社交涌现感最强 | Token、延迟与复杂度极高，对单伴侣自用过重；**不直接照搬** |
| **2. 常驻角色卡 + 共享记忆**<br>Kindroid / Nomi AI / SillyTavern Lorebook | 预先定义常驻人物卡与共享背景；用轻量后台摘要模拟离线聊天并写入记忆 | 人物有名字、性格与连续梗，成本低 | 单独只做静态卡仍容易在日常闲聊中平铺直叙；**可吸收其常驻角色档案思想** |
| **3. 导演层 + 多日生活弧线**<br>`andy-engine` / MIRROW / 叙事游戏 Director 模式 | 不再按小时枯燥填空，而是维护 1–2 条跨 3–7 天的生活主线（起头→推进→高潮→收尾），配合周期 Director 注入小变数 | 极省 Token，但“真人在过日子”的连续感最强 | 需要一层轻量状态机推进弧线；**最值得引入作为核心机制** |
| **4. 轻量社交边 + 结构化档案驱动**<br>持久化 `status / tension / last_seen`（契合溪语现有的 `src/current_works.mjs` 范式） | 用结构化表存少而精的固定事实源，日程、主动消息、聊天与拍照共用同一事实源 | **零重型多 Agent 开销**，完全复用溪语在 `current_works` 验证成功的架构 | 完美契合 Phase 2 与 v2.3 杭州漫游/NPC 奇遇合体落地 |

---

## 四、总体推进路线（方案 B · 两阶段拆分）

按照讨论确认的 **方案 B**，将工作拆为两阶段推进，严守范围边界：

```mermaid
flowchart LR
    A["Phase 1: 本分支 kanjian_wenti_le"] --> B["1. 约会态接管 她在做 与 SHE'S NOW"]
    A --> C["2. 日程服从衣橱穿搭 防撞车"]
    A --> D["3. 约会态调整 每日一句 与 想念度"]
    A --> E["4. 日程接 近5天避重 + 天气 + 节假日"]
    E --> F["Phase 2: 新分支 v2.3 活人世界完整版"]
    F --> G["常驻社交圈 + 多日生活弧线"]
    F --> H["杭州地标图谱 + NPC奇遇 + 实景打卡"]
```

---

## 五、Phase 1 详细设计（本分支立刻实施）

### 5.1 约会剧场成为「她在做 / SHE'S NOW」最高优先级与区间一致性
- **单一状态源（`src/api.mjs` `GET /api/companions/:id/today` + `src/date_mode.mjs`）**：
  - 调用 `getFreshActiveDateSession(id)` 与近期 `listDateSessions(id, { limit: 10 })`，由 `/today` 作为前端同一屏的**单一事实源**返回 `active_date_session` 与独立穿搭字段 `outfit_summary`（保留 `has_schedule` 原义，不挪用 `segment_mood`）。
  - **当存在活跃约会时**：
    - `current_activity` 直接覆写为约会现场状态（`time` 取上海时区 `started_hhmm`、`activity` 取约会场景或标题），不退回同时间段的独处日程；`outfit_summary` 仅在快照非空时展示「本次搭配：…」，空快照不编造衣服。
    - `previous_activity`（卡片里的「刚才」）严格按上海完整日期时间回溯到**约会 `started_at` 之前**最近一条未被约会覆盖的当日日程；若约会跨午夜，无法确定则直接隐藏，不按 `HH:mm` 跨日误抓。
    - 即使当天 `daily_schedules` 尚未生成（`has_schedule === false`），只要在约会中，前端依然展示 `SHE'S NOW`。
  - **约会结束与区间防污染（同套时间重叠判定复用三处）**：
    - 复用同一时间区间过滤函数 `isScheduleItemOverlappedByDateSessions`：约会刚结束若尚无后续非重叠日程，`/today` 展示「刚结束约会 · …」或下一条非重叠计划，**不再回退到被约会挤掉的独处活动**；
    - 23:30 归档任务 `runArchiveDailySchedule()` 与次日 `continuityHint` 同步剔除落在当天约会起止区间内的独处计划，避免未实际发生的计划进入长期记忆或次日延续。
- **前端（`public/app/dashboard.js`）**：
  - `loadNowCard(companionId)` 识别 `x.active_date_session` 与 `x.outfit_summary`：左侧摘要「她在做」（`#c-scene`）显示紧凑文案（如 `💕 约会：${short_label}`）并附加 `title` 悬浮完整说明；「SHE'S NOW」卡片展示约会徽章 `#now-date-badge` 与独立穿搭行 `#now-outfit`。
  - 添加请求序号保护（`_nowCardReqSeq` / `_thoughtReqSeq`），防止旧请求延迟返回覆盖新状态；在 `startDate()`、`#btn-datemode-end`、`#btn-datemode-refresh`、展开约会面板以及页面重新可见（`visibilitychange`）时，联动刷新约会态与 `loadNowCard()` / `loadDailyThought()`。

### 5.2 日程与数字衣橱穿搭解耦防撞车
- **后端（`src/plan_tasks.mjs` `generateScheduleFor()`）**：
  - 鉴于 00:30 凌晨生成日程时尚未运行 07:30 的 `daily-ootd`，若读取此刻 `wearing` 会沿用昨天旧衣服，且原 `buildWeekendWardrobeBoomerangHint()` 会往日程里塞具体礼物单品名造成互搏；
  - 本期改为**全天日程一律不绑定具体衣物**：统一注入 `buildScheduleOutfitRuleHint()`，硬约束日程只描述活动、去向与心情，严禁编造具体服装款式、材质或颜色；休息日若衣橱已有用户赠送的可用衣物，只做“意图级”轻提示（如“挑件他送的衣服准备出门”），具体穿什么完全交由数字衣橱 `daily-ootd` 与约会快照负责（`buildWeekendWardrobeBoomerangHint` 保留导出以兼容既有测试，日程主链路不再直接注入具体商品名）。

### 5.3 约会中处理「今天她想对你说」与想念度条（已拍板：选项 1）
- **单一判断与联动（`/today` 统一主导，`/daily-thought` 保留原始数据）**：
  - `GET /api/companions/:id/daily-thought` 保持返回当日原始 `thought` 与 `missing`，不改写情绪值或历史每日一句。
  - 前端以 `/today` 返回的 `active_date_session` 为唯一约会态依据，由 `renderThoughtAndMissing()` 统一切换视图：
    - **约会进行中**：无论当日是否已有原始 `thought`，想念度条展示 `正在身边 💕`；每日一句卡片标题切换为 `正在约会中`、正文展示当前约会现场文案，同时隐藏 `#btn-thought-play` 朗读按钮、停止正在播放的旧音频并丢弃过期 TTS 响应；
    - **约会结束后**：自动恢复原每日一句、原想念度数值与朗读按钮（无日常日程时清空残留卡片）。

### 5.4 日程防重复 + 节日气氛与法定放假分离 + 时段天气接入
在 `src/plan_tasks.mjs` 的 `generateScheduleFor()` 中零成本接入 3 个已有能力（均做 fail-open 保护）：
1. **近 5 天日程避重**：调用 `src/db.mjs:3758` 的 `getRecentSchedules(comp.id, dateKey, 5)` 并**按目标日期前 5 天窗口严格过滤**（避免断档时误拉过远历史），仅提示对可变餐食、逛街地点、休闲活动换花样，保留固定作息、已承诺约定与连续事件推进。
2. **节日气氛与法定放假分开判断**：调用 `src/utils/reality_facts.mjs` 的 `festivalOnDate()`，仅由其控制节日气氛，**不以非空直接判放假**（避免 520、平安夜被当成休息日）；放假单独由明确法定假日表判断（`01-01`、`05-01`、`10-01~10-03` 及 `春节/清明/端午/中秋`，按周末基线降级，不声称完整支持调休补班），并同步保持 `dayTypeLabel` 与 `ageOccupationHint` 一致。
3. **白天相近时段才注入天气快照**：00:30 凌晨生成日程时不强塞凌晨实况代表全天（避免与下午天气脱节）；仅当目标日就是当日且上海时间 ≥ 07:00（白天补建或手动重生成）时，读取 `getCachedLiveWeather()`（3 小时内有效快照）注入天气与出行建议，缓存缺失时照常降级排程。

### 5.5 顺手 UI 小修
- 将 `public/app/dashboard.html:184-186` 中 `#btn-thought-play` 的系统 emoji `🔊` 替换为项目统一的 `lucide` 矢量图标（`volume-2`），与旁边图标保持风格一致和高清渲染。

### 5.6 Phase 1 验证计划
- **自动化检查**：新增或扩展校验脚本验证 `GET /api/companions/:id/today`（约会中覆盖 `current_activity`、`previous_activity` 衔接、无日程也可展示）、`GET /api/companions/:id/daily-thought` 约会态字段、以及 `generateScheduleFor` 组装的防撞车/避重/节假日提示；跑通 `npm run lint` 与 `npm run check:p0` / `npm run check:ci`。
- **本地实测**：启动隔离测试实例，打开 Dashboard 依次验证：① 开约会 → 左侧「她在做」「SHE'S NOW」「今天她想对你说」立刻同步；② 结算约会 → 恢复日常状态；③ 触发重生成今日日程 → 元旦按假日走、不再出现私自编衣服且与近几天明显拉开差异。

---

## 六、Phase 2 架构规划（独立分支 · v2.3 最小闭环先行再扩展）

将你希望补充的 **「常驻人际关系网 + 多日生活弧线」** 与 `TODO.md` 中原规划的 **「v2.3 杭州语义城市漫游 + 常驻 NPC 奇遇」** 合二为一，沿用 `src/current_works.mjs` 已验证的**“结构化档案驱动日程（零重型多 Agent）”**架构，**按“最小闭环先跑通，再扩地图与打卡”两步走**：

1. **Step 2A · 最小连续性闭环（MVP 先行，独立验收）**
   - 先落地 **1 位固定朋友（稳定 ID）+ 1 条跨日生活事件弧线**（如 `seed → developing → climax → resolved`）。
   - 验证关键工程约束：
     - **幂等推进与不重入**：00:30 生成日程前可提出下一步候选，实际发生/推进只落库一次；重试、补建或手动重排不重复推进；
     - **约会挤占与收尾**：当天若被约会覆盖，允许该事件顺延；弧线完结只写入一次长期记忆；
     - **全链路消费**：日程（`plan_tasks.mjs`）、微信/网页对话（`reply_prompt.mjs`）、主动消息（`proactive.mjs`）和每日日记（`diary.mjs`）共用同一套稳定 ID 事实源。
2. **Step 2B · 扩展常驻社交圈 + 杭州语义漫游与实景打卡**
   - 扩展至 **3–6 位常驻社交圈档案**（`companion_social_cast`：闺蜜/搭子、家人长辈、杭州常驻熟人/萌宠如小河直街橘猫「团子」、花店阿婆、天目里咖啡馆主理人等，含 `current_status` 与 `last_interacted_at`）。
   - 落地 **杭州 20–30 个核心地标语义图谱 + 条件奇遇引擎（`companion_world_encounters`）**：带区域防瞬移与室内外/天气/时段/季节条件触发，并与实景 OOTD / 奇遇打卡照 → 相册 → 1v1 主动分享 / 抖音草稿串联（与 2A 分开验收）。

---

## 七、评审定稿结论（已确认执行）

1. **Phase 1 范围**：按第 5 节执行本分支（`/today` 单一状态源与约会区间防污染 + 日程服饰解耦 + 近 5 天避重/昼间天气/气氛与假日分离 + 图标替换）。
2. **第 5.3 节决策**：已确认采用 **选项 1**（约会时通过 `/today` 统一切为约会态与 `正在身边 💕`，不修改库里原话或情绪，结束自动恢复）。
3. **TODO 同步与 Phase 2 交接**：同步更新 `TODO.md` 的 v2.3 规划（纳入 MVP 先行策略），并另开独立新会话接力推进 Phase 2。
