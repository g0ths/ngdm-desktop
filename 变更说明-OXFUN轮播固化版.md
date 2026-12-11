# NGDM 桌面版 v1.7.0 — BT 种子版 + OXFUN 官方原版三层轮播固化工具

## 本次新增能力（做法 A：固化 OXFUN 官方原图进项目）

1. **`scripts/snapshot-oxfun-hero.mjs`（新增一键固化脚本）**：
   - 运行 `npm run snapshot:hero` 后自动与 `dohx.oxfun.net` 完成 RSA-OAEP 握手与 AES-256-GCM 解密，拉取 `/v1/pc/home` 官方轮播列表；
   - 原封不动下载官方三层原图（`image` / `foreground` / `titleImage`，不经 rembg 重抠）保存到 `src/public/hero-oxfun/`，并生成本地索引 `src/public/hero-oxfun.json`；
   - 内置零依赖 HTTP CONNECT 代理支持：直连超时会自动探测本机常用代理端口（7897 / 7890 / 10809 等），也可手动指定 `npm run snapshot:hero -- --proxy http://127.0.0.1:7897`。
2. **`electron/oxfun-hero.cjs`（升级代理隧道支持）**：
   - `OxfunApi` 新增零依赖 HTTP CONNECT 隧道能力，支持通过 `opts.proxy` 或 `NGDM_PROXY` / `HTTPS_PROXY` 环境变量走代理握手。
3. **`src/main.js`（本地快照优先加载）**：
   - `loadHome()` 优先读取 `./hero-oxfun.json`；一旦已固化官方原图，启动 0ms 直接加载本地三层轮播，彻底摆脱 5 秒超时与 OXFUN 停服/换钥风险，同时保留自动匹配南瓜动漫可播番剧的能力；
   - 若尚未执行固化（`items: []`），自动回退到在线拉取与原有轮播逻辑。

## 使用步骤

```bat
:: 1. 一键握手并下载 OXFUN 官方三层原图到 src/public/hero-oxfun/
npm run snapshot:hero
:: 如直连不通且开了 Clash Verge，可指定本地 HTTP 代理端口：
:: npm run snapshot:hero -- --proxy http://127.0.0.1:7897

:: 2. 重新构建前端并启动（Vite 会自动把 src/public/hero-oxfun* 复制进 dist/）
rmdir /s /q dist
npx vite build
run.bat
```
