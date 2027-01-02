# TODO · 苏晴体验升级路线清单

> 记录基于 2026-11-28 线上排查与架构评审确定的「数字衣橱」与「三层虚拟约会框架」联合拆分清单。

---

## 任务 1：数字衣橱 + 发图送礼试穿系统（衣服、包包、鞋子等）

详细架构见 [docs/WARDROBE_AND_TRYON_ARCHITECTURE.md](docs/WARDROBE_AND_TRYON_ARCHITECTURE.md)。

- [x] **1-A · 架构与数据闭环**
  - [x] 输出完整数据模型、状态机、微信连发图片融合、多图参考编辑与按品类机位路由方案
  - [x] `companion_wardrobe` 数据库表、槽位唯一 `wearing` 切换与级联清理（`src/db.mjs`）
  - [x] `src/wardrobe.mjs`：意图识别（即时试穿 / 直接赠送 / 下单等快递 / 换穿点名）、Vision 结构化单品解析、原图落盘、≤80 token Prompt 注入块、按品类机位路由
  - [x] 多图参考生图能力：`customImage` 支持 `/images/edits`（`image[]` 多图输入，失败自动 fail-open 降级 `/images/generations`），`openrouter`/`302ai`/`photo_sender` 同步支持多参考图
- [x] **1-B · 双端与异步任务接入**
  - [x] 微信连发图片融合：`bot.mjs` 的 `pendingBursts` 携带图片 Buffer，自动承接“先发商品图 + 再发文字”的微信习惯并触发衣橱入库与试穿返图
  - [x] 快递拆箱定时任务：`plan_tasks.mjs` 每 10 分钟巡检 `in_transit` 到期包裹，自动转为 `wearing` 并主动推送拆箱消息与试穿返图
  - [x] REST API：`GET/POST/PATCH/DELETE /api/companions/:id/wardrobe`、单品图片接口、一键试穿接口、人物参考图上传接口
  - [x] Dashboard「👗 衣橱与工具」可视化衣橱卡片（原商品图 + 试穿图 + 一键换穿/试穿 + 人物参考图上传）与网页 Playground 同步接入
- [x] **1-C · 测试与联动彩蛋**
  - [x] 自动化回归测试并接入 CI（`scripts/wardrobe_tryon_check.mjs`）
  - [x] 周末日程穿戴回访彩蛋（与任务 2-C 一起落地：“今天出门背了你送的那个小包”）
- [ ] **待用户提供素材**
  - [ ] 上传并锁定苏晴正式人物参考图（已就绪：`POST /api/companions/:id/visual-identity/upload-reference` 与 Dashboard 一键上传按钮）

---

## 任务 2：三层虚拟约会与相处框架（异地恋底盘 + 拍图云约会 + 可结算约会剧场）

详细架构见 [docs/VIRTUAL_DATING_AND_RELATIONSHIP_ARCHITECTURE.md](docs/VIRTUAL_DATING_AND_RELATIONSHIP_ARCHITECTURE.md)。

核心组合：**「异地恋」做底盘防内耗 +「送礼换装 & 随手拍图/赛博合影」承接日常逛街吃饭欲 +「有进有出、带记忆结算的约会剧场」承接高甜沉浸时刻。**

- [x] **2-A · 技术架构与联合任务拆分**
  - [x] 沉淀三层相处框架架构文档（`docs/VIRTUAL_DATING_AND_RELATIONSHIP_ARCHITECTURE.md`）并与数字衣橱完成联动设计
- [x] **2-B · 数据模型与核心服务（`src/db.mjs` + `src/persona_export.mjs` + `src/date_mode.mjs`）**
  - [x] `companions.presence_mode`（`local` / `ldr` / `digital`）增量迁移与导入导出字段对齐
  - [x] `companion_date_sessions` 表、索引、级联清理与完整 CRUD 封装
  - [x] `src/date_mode.mjs`：底盘提示词、云约会拍图识别（饭搭子/云逛街/赛博合影）、约会剧场启停与数字衣橱穿搭快照、多图赛博合影/约会打卡照生成、结束自动结算（写入高权重记忆 + 核销关联 `open_loops` + 重置场景）、周末衣橱穿戴回访提示
- [x] **2-C · 运行时全链路集成**
  - [x] `companion.mjs` / `reply_prompt.mjs` / `reply_pipeline.mjs` 注入 `presenceHint` 与 `dateSession`
  - [x] `reply_review.mjs` 在 `dateSession` 进行期间放行剧场互动（跳过独处日程覆写与动作旁白裁切），非约会状态保持零回归
  - [x] `plan_tasks.mjs` 注入 `presence_mode` 约束与周末数字衣橱穿戴回访彩蛋
  - [x] `bot.mjs` 与 `playground.mjs` 接入约会剧场自然触发/结算、云约会上下文与微信赛博合影异步返图
- [x] **2-D · REST API 与 Web Dashboard 控制台**
  - [x] `src/api.mjs`：`presence-mode` 切换、`date-mode` 状态/开启/结算/打卡照/赛博合影/图片接口，同步补充 `companionSummary.presence_mode`
  - [x] Dashboard「💕 相处底盘 & 约会剧场」折叠卡片（底盘切换 + 快捷开启/结算约会 + 穿搭联动展示 + 一键赛博合影）
- [x] **2-E · 自动化测试与 CI 闭环**
  - [x] 新增 `scripts/date_mode_check.mjs` 并接入 `.github/workflows/ci.yml`
  - [x] 登记 `CHANGELOG.md` 并通过全量本地 CI 回归检查

---

## 任务 3（Phase 4）：姿势库 & 精选服装预设库 & 360° 旋转展台规划

借鉴社区高星方案 `atuizz/posewear`（姿势与服装参考库）与 `Arekejoker/sprite-turntable`（360° 手办旋转展台）：

- [x] **Phase 4-A（已完成）· 姿势库 + 精选服装预设库（零额外模型依赖）**
  - [x] 内置双语「单人试穿姿势库」（10 款：对镜比耶、回眸轻笑、插兜酷girl、轻撩碎发、侧身秀包、窗边托腮、咖啡馆坐姿、街头抓拍、慵懒靠墙、俏皮眨眼）
  - [x] 内置双语「双人约会合影姿势库」（6 款：并肩贴贴比耶、温柔靠肩合影、餐桌干杯打卡、牵手回头抓拍、贴近镜头自拍、夕阳并肩看景）
  - [x] 内置「精选服装灵感预设库」（12 款覆盖全 6 大槽位：JK 衬衫、藏青百褶裙、奶白针织开衫、驼色毛呢大衣、炭黑面包羽绒服、雾霾蓝卫衣、法式碎花茶歇裙、高腰牛仔裤、奶油小白鞋、厚底马丁靴、复古链条腋下包、珍珠银链项链），一键穿上或收入展柜
  - [x] 打通展示柜试穿、整套叠穿 OOTD 合拍与约会/双人合影接口的 `pose_id` 精准控姿参数，并接入 Dashboard & Playground 可视化选择器
- [x] **Phase 4-A+（已完成）· Cloudflare R2 云图床 + 截图一键扒同款 + 自定义图文姿势/服装库**
  - [x] `src/storage.mjs`：零依赖 AWS SigV4 Cloudflare R2 对象存储抽象层（自动规范化 `R2_ENDPOINT`、支持 `R2_PUBLIC_URL` 自定义域名直链与后端私密鉴权代理、未配置时无缝回落本地磁盘）
  - [x] `src/garment_extractor.mjs`：截图一键扒同款（Vision 自动拆解多部位单品 + 「⚡ 零费用原图直存」/「✨ 去人去背景纯白底平铺图」双模式 + `GARMENT_EXTRACT_MODEL` 独立低价模型开关）与自定义姿势参考图自动解析
  - [x] `custom_pose_library` & `custom_outfit_presets` 表（SQLite + R2 联动），试穿与双人约会合影支持将上传的真实姿势参考图喂入多图编辑（只借鉴动作与机位、绝不串原图人脸与衣物）
  - [x] Dashboard 服装灵感库内置「✂️ 截图扒同款」工作区、云存储状态徽章与「＋ 上传姿势图」按钮，Playground 同步渲染自定义双人姿势实图，新增 `scripts/phase4_assets_check.mjs` 接入 CI
- [ ] **Phase 4-B（TODO 备选）· 试穿大片 360° 旋转展示台**
  - [ ] 轻量版：复用现有生图模型生成 8 视角环绕定妆拼图 + `sharp` 切片 + HTML5 Canvas 拖拽旋转展台（零 GPU）
  - [ ] 旗舰版（待有视频生成资源后接入）：对接首尾帧 360° Orbit 视频模型 + 透明抠图 72 帧序列导入与 Canvas 无极旋转

---

## 任务 4：实时天气感知 + 季节衣橱套装系统 + 杭州语义城市漫游与 NPC 奇遇

- [x] **v1（PR #39 `feat/hangzhou-live-weather`，已完成）· 杭州实时天气感知与全链路联动**
  - [x] 免 Key Open-Meteo 实时天气缓存 + fail-open（`src/utils/weather.mjs`），四档穿衣温区 + WMO 晴雨雪映射
  - [x] `wardrobe_stylist.mjs`、`wardrobe.mjs`、`photo_planner.mjs`、`companion.mjs`、`reply_pipeline.mjs`、`plan_tasks.mjs` 接入实时天气与动态光影/护栏
  - [x] 回归测试 `scripts/weather_awareness_check.mjs` 接入 CI，完成真实大模型 + 1–2℃ 雨雪寒潮全链路 A/B 对比验证

- [x] **v2.1（已完成 · 含 Phase A 交互完善）· 季节大类衣橱 + 赛博朋克套装系统 + 居家/日常/礼服闭环**
  - [x] `companion_wardrobe` 增量结构化字段：`season_group`（`spring`/`summer`/`autumn`/`winter`/`all_season`）、`occasion`（`daily`/`home`/`formal`）、`is_full_outfit`，启动迁移自动回填历史藏品并支持 Vision 入库自动打标
  - [x] 新增 `companion_wardrobe_sets` 套装表：支持勾选多件在穿/库存单品「组装套装」、一键换穿整套、苏晴自主挑选套装与微信聊天按套装名换装
  - [x] `wardrobe_stylist.mjs` 补全 `home`（夜晚宅家/睡前居家服） / `daily`（出门日常） / `formal`（派对晚宴按季挑礼服）三场合闭环
  - [x] Phase A 体验完善：6 季节全常驻显示（补回 `🌸 春 0`）、`hero_combo_render` 组合指纹缓存与左侧未合拍全身一键同步、精选服装灵感库季节+部位双层筛选与多选批量入柜/成套（`POST /api/companions/:id/wardrobe/presets/batch`）、展柜显式「🧩 组装套装」自由勾选组合器，CI 测试 `scripts/wardrobe_sets_v2_check.mjs` 全绿

- [x] **v2.2（已完成 · Phase B · 赛博朋克沉浸试衣间 + 多层精细槽位 + 2-Pass 分批渲染 + 多生图引擎自由切换）**
  - [x] 独立沉浸式试衣间页 `/app/wardrobe.html`（人形环绕全槽位 + 2D 试穿 / 360° 环拍 / 3DGS `.splat` 立体旋转舞台一键切换）
  - [x] 多层精细槽位系统（头部 4 槽帽子/发饰多戴/眼镜/耳饰 + 上身 3 层内衣/内搭/外套 + 下身 3 层内裤/安全裤/裙裤 + 足部 3 层丝袜/运动袜/鞋子 + 隐形内层生图护航与保暖联动）
  - [x] 自动 2-Pass 分批接力试穿渲染（Pass 1 主体定妆 → Pass 2 叠加头饰与配饰并锚定锁脸图，突破 8 参考图上限）
  - [x] 多生图引擎配置档（Image Profiles：支持 GPT / Grok / Gemini / 任意 OpenAI 兼容中转自由切换与按套装绑定偏好引擎）与 CI 测试 `scripts/cyber_fitting_room_v22_check.mjs`

- [ ] **v2.3（规划中 · 详情见 `docs/STATE_SYNC_AND_LIVING_WORLD_DESIGN.md` 第六节）· 常驻社交圈 + 多日生活弧线 + 杭州语义城市漫游与奇遇**
  - [ ] MVP 最小闭环先行：1 位固定朋友 + 1 条跨日生活弧线（稳定 ID、重试/重排幂等不重复推进、约会挤占可顺延、结局单次入记忆），打通日程 / 对话 / 主动消息 / 日记共用同一事实源并单独验收
  - [ ] 常驻社交圈扩展（3–6 人：`companion_social_cast`，含闺蜜/搭子/家人与小河直街橘猫「团子」、天目里咖啡馆主理人、花店阿婆等杭州熟人）与 `companion_life_arcs` 多日弧线
  - [ ] 杭州 20–30 个核心地标语义图谱 + 苏晴实时位置与今日足迹状态机（告别空间瞬移）+ `地点 × 天气 × 时段 × 季节` 条件奇遇档案 `companion_world_encounters`
  - [ ] 户外/室内实景 OOTD 与奇遇打卡照生成，串联游记相册、1v1 私聊主动分享与抖音 `public_mode` 图文草稿（与 MVP 连续性分开验收）
