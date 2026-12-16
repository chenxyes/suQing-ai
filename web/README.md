# SuQing Web

使用 Node 20.19+ 或 22.12+。从仓库根目录运行 `npm ci`、`npm run build:console`、`npm start`。构建脚本按 web/package-lock.json 安装前端依赖并输出 public/console。Docker 在独立阶段构建。部署时先完成构建再重启服务，反向代理需将 /console/、/app/ 和 /api/ 转发至 Express。

开发时在另一个终端运行 `npm --prefix web run dev`，打开 http://localhost:5173/app/dashboard.html 。Vite 将接口与兼容页面代理到本机 3000 端口。请使用独立测试账号和数据库，避免调试时对真实角色发起生成。

## 回退与隐私

原有 .html 链接和查询参数继续生效。迁移期为原页面添加 legacy=1 可切回原版，缺少构建产物时自动回退。设置页是新增路由，原版入口为 /app/dashboard.html?legacy=1。高级服务配置、素材发布、插件细项与历史草稿保留兼容入口。登录、注册、找回密码仍由原入口处理。未改写历史协议的运营主体或上游版权，公开部署前请核实服务条款。

角色端请求与管理端请求分别使用独立的认证键和 QueryClient。首页按上海日期只读查询，禁止用样稿私照作为默认素材。管理员成本统计采用 UTC 自然日，不同币种独立计算。

## 回归

在仓库根目录执行以下命令。浏览器测试使用临时 SQLite 数据和本机 15387 端口，不依赖生产账号。

```sh
npm run build:console
node scripts/admin_daily_check.mjs
node scripts/today_photo_check.mjs
cd web
npm test
npx playwright install chromium
npx playwright test
```
