# Changelog

所有重要修复与功能变更均按时间倒序登记于此。

---

## [Unreleased] - 2026-12-01

### Changed
- **控制台视觉重构：Grid World「网格构成样张」设计系统（`public/app/grid.css`、`public/app/grid-world.js`、`public/app/dashboard.html`、`public/app/fonts/`、`DESIGN.md`、`PRODUCT.md`）**：
  - 以 Wim Crouwel 网格字体样张为视觉世界替换原粉色樱花 + 毛玻璃风格：纸面可见 24px 构成网格、墨色 + 唯一强调色 Crouwel 蓝 `#0555FC`、1px 线框直角矩形、零阴影零毛玻璃，一条蓝色斜线为唯一方向元素；浅色 / 深色双主题均已适配。
  - 控制台外壳重写为「顶部样张横带 + 左侧竖向导航 + 右侧独立滚动工作区」：横带展示她的名字与身份、由网格单元逐格搭建的好感数字（`grid-world.js`，数值变化时逐格重建，尊重 `prefers-reduced-motion`）、5 格关系阶段、头像 / 今日穿搭与「她在做」；移除顶栏品牌与「开源版」徽章、浮动樱花与全部外壳 emoji 图标。
  - 新增 `grid.css` 设计系统（tokens / 原子组件 / 外壳布局）与旧组件换皮层（`.card`、`.toggle`、`.dash-*`、`.ms-*`、`.stk-*` 与 sakura 工具类），其余 4 个 Tab 内容随之统一换皮；`dashboard.js` 依赖的全部元素 ID 保留，仅改动主题按钮与关系阶段 2 行文案。
  - 自托管字体：Noto Sans SC 900（按 unicode-range 分片，仅加载页面用到的字）与 Chakra Petch 500/600（数字与拉丁字母），国内网络无需访问 Google Fonts。
  - 语言切换与主题切换并入左栏账号行；`dashboard.i18n.js` 补齐新外壳文案的英文词条，CSS 生成的「进入 / 开 / 关」随 `<html lang>` 切换英文。
  - 首次体验链路第一步：`auth.html` / `forgot.html` 迁移至 Grid World（左侧样张图版：品牌、主张与插画；右侧线框表单：分段 tab、方形输入框、实心蓝主按钮、线框错误 / 成功提示）；本地模式仅剩登录 tab 时自动隐藏分段控件；`grid-world.js` 新增通用主题开关 `#btn-gw-theme`。
  - 设计过程产物：`PRODUCT.md`（产品事实）、`DESIGN.md`（视觉规范与迁移说明）、`.impeccable/mocks/`（已批准效果图及生成提示词）、`.impeccable/review/`（桌面 / 手机 / 深色验收截图）。
  - `forgot.html` 接入 `i18n.js` 并补齐页面级中英字典（含 JS 提示文案与本地模式说明），提示条文案走 `XiyuI18n.t()`。
  - 配置向导 `setup.html` / `setup.css` / `setup.js` 迁移至 Grid World：`setup.css` 以 `--gw-*` tokens 重写（类名不变），页头改为网格样张图版，步骤条改为 5 格方框（完成 / 当前 / 锁定三态），能力清单改为规格行 + 蓝框详情面板；移除全部 emoji 图标与 ✅ ❌ ⏳ 状态前缀，状态改由颜色 + 方块标记表达；`grid.css` 中和 `glass.css` 对 `.btn-primary` / `.bg-sakura` / 深色行内 `code` 的粉色 `!important` 样式。
  - 「定义她」`create.html` 迁移至 Grid World：线框顶栏（用户 / 语言 / 主题 / 登出）、网格样张图版、4 格编号步骤条（完成 = 墨 / 当前 = 蓝）、方形标签选择（选中 = 蓝底，覆盖 `glass.css` 深色 `.chip` 规则）、线框表单与按钮；`grid.css` 让 `.gw-btn` 等组件继续尊重 tailwind `.hidden`（修复 JS 隐藏的「上一步」被强制显示）。
  - 绑定微信 `bind.html` 迁移至 Grid World，并把顶栏 / 样张图版沉淀为 `grid.css` 通用骨架 `.gw-topbar` / `.gw-plate` / `.gw-note` / `.gw-steps-list`（`create.html` 同步改用）；二维码改为方框 + 蓝色定位角与扫描线，成功态改为蓝色方块勾选。
  - 首次体验链路英文补齐：`auth.html` / `create.html` / `bind.html` 补充新增文案词条，`bind.html` 修复副标题改版后字典失配并让提示条文案走 `XiyuI18n.t()`。
  - 沉浸对话 `playground.html` 迁移至 Grid World：内联样式以 `--gw-*` tokens 重写（类名不变），消息气泡改为方形（她 = 线框、你 = 实心蓝），工具坞 / 约会剧场面板 / 姿势卡 / 暗房显影卡 / 灯箱统一线框语法；移除标记与脚本字符串中全部 emoji（约 60 处），语音、朗读与主题按钮改为文字标签；`grid.css` 中和 `glass.css` 的 header / footer 毛玻璃与 `.pill` 粉色样式。
  - 日记 / 记忆管理 / 验证离线留言（`diary.html`、`memories.html`、`verify-letter.html`）迁移至 Grid World：共享线框顶栏、线框卡片与方形筛选标签；记忆权重 ★☆ 改为 5 格方块，📌🔒🚫 改为文字标签，验签 ✅❌⚠️ 改为方块判定标记；修复日记页标题选择器随顶栏改版失效。`grid.css` 在 `body.gw` 上重定义 `--glass-*` 自定义属性，彻底中和 `glass.css` 中特异度 0,5,0 + `!important` 的玻璃卡片规则。
  - 表情包工坊（`stickers.html` / `stickers.css` / `stickers.js`，同时作用于控制台「表情包」Tab）迁移至 Grid World：`stickers.css` 全量换算为 `--gw-*` tokens（粉色强调 → 蓝、淡粉底 → 蓝色淡底、零圆角零阴影），共享线框顶栏，移除 `stickers.js` 中情绪标签、Tab、状态文案的全部 emoji。
  - 个人抖音工作台（`studio.html` / `studio.js`）与插件冲浪（`plugins.html`）迁移至 Grid World：共享线框顶栏与样张图版、方框 Tab、线框卡片，移除全部 emoji；`grid.css` 新增语义色映射——tailwind `*-50` 状态底改为白底 + 状态色内描边，`emerald` / `amber` / `rose` / `blue` 文字色统一到 Grid World 的成功 / 警示 / 错误 / 蓝，实心绿「已开启」按钮改为实心蓝。
  - 控制台内部原生化：删除 `dashboard.css`「清透极光 / 暗夜液态玻璃」双主题皮肤段，其余 1.8k 行样式按 `--gw-*` tokens 换算（多行 `box-shadow` / `background` 同步清理，深色规则中的浅色文字改回墨色）；`dashboard.js` / `dashboard.html` / `dashboard-model-drawer.js` 去除装饰性 emoji 前缀，单品部位图标改为文字、姿势勾选与移出展柜改为内联 SVG，`dashboard.i18n.js` 键名同步去 emoji 保持匹配；紫色渐变「让苏晴自己搭」改为实心蓝。
  - 前端 XSS 面收敛（代码质量报告 P1）：`dashboard.js` 的 5 套 HTML 转义函数合并为唯一 `escapeHtml`（委托 `shared.js`，移除不转义引号的变体），审计全部 42 处 `innerHTML` 后补齐头像候选与成就日期两处未转义的接口数据；`shared.js` 新增自动转义标签模板 `XiyuUI.html` / `html.raw`。
  - 模型配置抽屉（`dashboard-model-drawer.js` 渲染的能力清单与详情面板）验收为 Grid World 样式：线框面板、方形输入与状态点、实心蓝保存按钮；能力标题与测试结果去 emoji。
  - 默认头像 `public/default-avatar.webp` 换为方形无黑框版本（原素材自带黑底圆框，现取圆内接正方形裁出并放大至 512×512），移除控制台与沉浸对话中的放大裁切补丁。
  - 控制台英文补齐：扫描 `dashboard.html` 全部文本节点与 placeholder / title / aria-label，补齐 171 条缺失英文词条（`dashboard.i18n.js` 252 → 423 条）。
  - 落地页 `index.html` 迁移至 Grid World：首屏改为全宽网格样张（超大「遇见溪语」、实心蓝主 CTA + 线框次 CTA、线框插画面板与 3 格数据、蓝色斜线贯穿），顶栏改为墨色字标 + 蓝色细线，其余章节统一显示字体标题、线框卡片与细线分隔，关系阶段条改为蓝 / 墨两段；去除樱花、光斑、浮动与全部 emoji，首次启动配置提示条改为墨底蓝按钮；保留全部 `data-i18n` 键。
  - 隐私政策 / 用户协议（中英 4 页）与 `upgrade.html` 迁移至 Grid World：共享线框顶栏（首页、中英互链、主题），`grid.css` 新增 Read 模式 `.gw-read`（68ch 行宽、显示字体标题、章节细线分隔），硬编码粉色 / 灰色文字类映射到蓝 / mute。
- 合并 `origin/main`（#37 / #38 3D 衣橱展示）：保留 Grid World 控制台横带与灯箱框架，接入 `#dash-hero-video` / `#dash-hero-360-pill`、`wardrobe-lb-*` 360° 环拍与 `.splat` / `.glb` 查看器，并将新增控件、状态文案与徽章样式换算为 `--gw-*` tokens、移除装饰 emoji 与圆角/毛玻璃。
- 管理与调试页（`admin.html`、`admin-user-profile.html`、`annotate.html`、`debug-prompt.html`、`emotion-debug.html`）迁移至 Grid World：统一接入共享线框顶栏 `.gw-topbar` 与浅/深色切换，卡片、表格、状态徽章、情绪标签与用户画像热力图换算为 `--gw-*` tokens，移除粉色渐变/毛玻璃底与装饰性 emoji。
- 浮动控件内联化与 `grid.css` `!important` 清理：`theme.js` / `i18n.js` 优先绑定页面内主题/语言按钮或挂载到 `[data-gw-controls]` / `.gw-topbar-actions` / `.gw-account`（仅无挂载点页面保留浮动兜底），并为 `index.html`、`playground.html`、`verify-letter.html` 补齐页面内控件；`grid.css` §5 删除不再需要的 `!important`（全文件 190 → 139），仅在覆盖 Tailwind 工具类、`glass.css` 暗色规则或 §4 `.dash-tab` 时保留并注明原因，移除 `grid.css` 对已不存在浮动开关的隐藏规则并升级 `?v=14` / `grid-world.js?v=3`。
- 删除 `public/app/glass.css` 与全部页面的 `glass.css` 引用，移除 `grid.css` 中的 `glass` 中和段与 §11 覆盖层并把通用基础规则、`.glass` / `.pill` 卡片结构与 Tailwind 深色/中性类映射并入 `grid.css?v=15`；将 `tailwind.config.cjs` 的 `sakura` 色板替换为 Grid World tokens（保留 `sakura` / `sakura-soft` / `sakura-deep` 过渡别名映射至 `#0555FC` / `#EAF0FF`，去除柔和投影）并重新构建 `tailwind.css?v=44`。

### Docs
- **新增代码质量报告 `docs/CODE_QUALITY_REPORT.md`**：基于 GitNexus 知识图谱（8,490 节点 / 20,177 边 / 300 执行流）与静态检查的全仓评估，含分维度评分、架构与循环依赖、热点复杂度、死代码候选、安全 / 可靠性 / 性能 / 测试 / 前端问题及 P0–P2 改进清单（均附 `file:line` 证据）。
- **`TODO.md` 新增「任务 4：前端 Grid World 重构」**：剩余任务按 4-B 首次体验链路 → 4-C 日常使用页 → 4-D 控制台内部原生化 → 4-E 落地页 → 4-F 收尾清理拆分。

---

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
