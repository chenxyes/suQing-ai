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

## 任务 4：前端 Grid World 重构（网格构成样张）

视觉规范见 [DESIGN.md](DESIGN.md)，产品事实见 [PRODUCT.md](PRODUCT.md)，代码质量背景见 [docs/CODE_QUALITY_REPORT.md](docs/CODE_QUALITY_REPORT.md)。
接入方式：页面 `<body>` 加 `class="gw"`，在旧样式之后引入 `/app/fonts/fonts.css` 与 `/app/grid.css`。

> 规模基线（2026-12-01）：24 个 HTML 页面；`glass.css` 被全部页面引用；JS 中 `innerHTML` 拼 UI 约 70 处、emoji 当图标约 300 处（`dashboard.js` 42 / 122、`stickers.js` 14 / 50、`studio.js` 7 / 42、`setup.js` 4 / 32、`dashboard-model-drawer.js` 3 / 22）。

- [x] **4-A · 设计系统 + 控制台外壳（PR：frontend Grid World）**
  - [x] `PRODUCT.md` / `DESIGN.md`，方向与构图经 impeccable 决策页确认（效果图 `.impeccable/mocks/comp-b.webp`）
  - [x] `grid.css`（tokens / 原子组件 / 外壳布局 / 旧组件换皮层）、`grid-world.js`（网格数字 + 语言切换代理）、自托管字体
  - [x] `dashboard.html` 外壳重写（样张横带 + 竖向导航 + 工作区），浅色 / 深色 / 手机 / 英文验收截图
- [ ] **4-B · 首次体验链路（auth → forgot → setup → create → bind）**
  - [x] `auth.html`、`forgot.html` 接入 Grid World（左样张图版 + 右表单；分段 tab、验证码、错误态、协议勾选、本地模式单 tab / 无邮件通道提示；页内语言 / 主题开关）
  - [x] `forgot.html` 补充页面级 i18n 字典（目前该页未加载 `i18n.js`，英文模式无翻译）
  - [x] `setup.html` + `setup.js` + `setup.css`：网格样张页头、5 格步骤条（完成 = 墨 / 当前 = 蓝 / 锁定 = 淡）、能力清单改为规格行 + 蓝框详情面板、线框按钮与输入；去除全部 emoji 图标与 ✅ ❌ ⏳ 状态前缀（改为 CSS 方块标记）
  - [x] `create.html`：4 步「定义她」流程迁移至 Grid World（线框顶栏 + 网格样张图版、4 格编号步骤条、方形标签选择、线框表单与按钮，浅色 / 深色 / 手机验收）
  - [x] `bind.html`：扫码绑定迁移至 Grid World（共享 `.gw-topbar` / `.gw-plate` 骨架；方框二维码 + 蓝色定位角与扫描线、编号步骤列表、等待 / 成功 / 失败 / 重新绑定状态）
  - [x] 每页补齐英文词条：`auth.html`（她在线 / 主题）、`create.html`（主题）、`bind.html`（新副标题、重新绑定说明、全部 `showMsg` 文案并改走 `XiyuI18n.t()`）、`forgot.html`（整页字典）；英文模式截图验收。注：`setup.html` 自始未接入 i18n，不在本项范围
- [ ] **4-C · 日常使用页面**
  - [x] `playground.html`：聊天室迁移至 Grid World（线框顶 / 底栏、方形消息气泡：她 = 线框 / 你 = 实心蓝、工具坞方形按钮、约会剧场面板与姿势卡、暗房显影卡改为扫描线、灯箱）；去除标记与脚本字符串中全部 emoji，语音 / 朗读 / 主题按钮改为文字
  - [x] `diary.html`、`memories.html`、`verify-letter.html` 迁移至 Grid World（共享线框顶栏、线框卡片与方形筛选标签；记忆权重改为 5 格方块、置顶 / 锁定 / 不提及改为文字标签；验签结果改为方块判定标记）
  - [x] `stickers.html` + `stickers.js` / `stickers.css`、`studio.html` + `studio.js`、`plugins.html` 迁移至 Grid World（共享线框顶栏 / 样张图版、方框 Tab、线框卡片与状态胶囊；移除全部 emoji）
- [ ] **4-D · 控制台内部原生化（去掉换皮层）**
  - [x] 衣橱展示柜、约会剧场、时光胶囊、离线留言、角色备份、故事时间轴、情绪曲线、里程碑原生化：删除 `dashboard.css`「清透极光 / 暗夜液态玻璃」皮肤段，其余全部样式（含「精品玻璃展示柜」）按 `--gw-*` tokens 换算（粉 → 蓝、零圆角零阴影零模糊；保留姿势插画色），浅色 / 深色逐 Tab 验收
  - [x] `dashboard.js`：5 套转义函数合并为唯一的 `escapeHtml`（委托 `shared.js` 的 `XiyuUI.escapeHtml`，移除只转义 `<>&` 的不安全变体）；逐处审计 42 个 `innerHTML` 站点，补上头像候选（`file_name` / `url` / `vibe`）与成就日期两处未转义插值；`shared.js` 新增自动转义的 `XiyuUI.html` 标签模板供新代码使用；装饰 emoji 已在上一提交移除（单品图标 → 文字，勾选 / 删除 → 内联 SVG）
  - [x] 模型配置抽屉 `dashboard-model-drawer.js` 换为网格样式（随 `dashboard.css` token 化与 emoji 清理落地：线框面板、方形输入 / 状态点、实心蓝保存、线框测试按钮；浅色 / 深色展开态截图验收）
  - [x] 默认头像 `public/default-avatar.webp` 换为方形无黑框版本（从原素材圆框内接正方形裁出并放大至 512²），移除 `grid.css` / `playground.html` 中的 `scale(1.42)` 裁切补丁
  - [x] 补齐控制台静态文案英文词条：脚本扫描 `dashboard.html` 文本节点与 placeholder / title / aria-label，171 条缺失词条全部补齐（字典 252 → 423 条）；运行时由 `dashboard.js` 拼接的动态文案仍依赖 `i18n.js` 的浏览器本地机器翻译兜底
- [ ] **4-E · 落地页与静态页**
  - [x] `index.html` 首屏与功能叙事迁移至 Grid World（Persuade：全宽网格样张首屏 = 超大「遇见溪语」+ 实心蓝 CTA + 线框插画面板 + 3 格数据，蓝色斜线贯穿；其余 10 个章节统一显示字体标题、线框卡片与细线分隔，关系阶段条改为蓝 / 墨；保留全部 `data-i18n` 键）。注：Grid World 已是确立的视觉世界，按 impeccable「既定世界内新页面」流程直接落地，未另开方向轮；章节插画为既有粉色栅格素材，暂保留为内容图
  - [x] `privacy*.html`、`terms*.html`、`upgrade.html` 迁移至 Grid World（共享线框顶栏含中英互链与主题开关；`grid.css` 新增 Read 模式 `.gw-read`：68ch 行宽、显示字体标题、章节细线分隔、1.85 行高）
- [ ] **4-F · 收尾与清理**
  - [x] 删除 `public/app/glass.css` 与全站引用、清理 `grid.css` glass 中和段并升 `?v=15`，将 `tailwind.config.cjs` 色板替换为 Grid World tokens（保留 `sakura*` 过渡别名）并重编 `tailwind.css?v=44`
  - [x] 清理 `grid.css` §5 旧组件换皮层冗余 `!important`（190 → 139，仅保留覆盖 Tailwind 工具类、`glass.css` 暗色规则或 §4 的部分并注明）；`theme.js` / `i18n.js` 优先绑定页面内控件或挂载点（无挂载点时保留浮动兜底），`index.html` / `playground.html` / `verify-letter.html` 补齐页面内控件并升 `grid.css?v=14` / `grid-world.js?v=3`
  - [x] 管理与调试页（`admin.html`、`admin-user-profile.html`、`annotate.html`、`debug-prompt.html`、`emotion-debug.html`）迁移至 Grid World：共享线框顶栏、线框卡片/表格/标签/徽章、蓝色热力图与双主题 token，移除全部粉底玻璃与装饰 emoji
  - [ ] 新增 UI 截图回归脚本（Playwright：桌面 / 手机 / 深色 / 英文）并接入 CI；安装 impeccable detector 的 HTML 解析依赖后做一次完整检测与 finish review
