# 南瓜动漫桌面版 (NGDM Desktop)

Vue 3 + Electron + libmpv + Anime4K + RIFE 的桌面动漫播放器。

## 特性

- **多源聚合**：girigiri / dmghg / 洛雪 / MacCMS / 片库，自动线路探测
- **libmpv 播放**：sharedTexture 零拷贝，支持硬解 / 帧步进 / 缓存策略
- **Anime4K 超分**：WebGL2 实时 + libmpv GLSL 两条链路，3 档画质预设
- **RIFE 插帧**：VapourSynth + ONNX DirectML，最高 60fps
- **BT 种子在线播放**：AnimeGarden 搜索 + 本地 TorrServer 边下边播
- **弹幕**：弹弹play 拉取 + 本地 XML/ASS 导入
- **DLNA 投屏** / **外部播放器** / **离线下载**
- **三层视差首页**：横版背景 + 抠图人物 + 艺术字 LOGO
- **白简风 UI**：玫红主色、隐藏滚动条、直角羽化

## 技术栈

| 层 | 技术 |
|---|---|
| 前端 | Vue 3（runtime-only，全 `h()` 渲染）、Vite 6 |
| 主进程 | Electron 45、koffi FFI |
| 播放 | libmpv 0.41、FFmpeg N-123079、libplacebo 7.360 |
| 超分 | Anime4K GLSL（bloc97）、WebGL2 |
| 插帧 | RIFE 4.6、VapourSynth、ONNX Runtime DirectML |
| 片源 | PHP 8.3 CGI（内置，无需外装） |
| BT | TorrServer MatriX.152（anacrolix/torrent） |

## 开发

```bash
npm install
npm run setup          # 拉取 vendor 二进制
npm run dev            # vite + electron 热重载
```

## 打包

```bash
npm run build          # 产出 release/NGDM-Setup-1.7.3-x64.exe
```

## 目录

```
electron/          主进程（main.cjs、php.cjs、torrent.cjs、sniffer.cjs、mpv/）
src/               渲染进程（main.js 手写 h() UI、style.css、anime4k-webgl.js）
site/api/          PHP 片源后端
vendor/            libmpv / php / shaders / frame-interpolation / torrserver
scripts/           构建与素材脚本
test/              端到端测试
```

## vendor 说明

`vendor/` 下的二进制未纳入 git（体积过大）。首次使用需执行：

```bash
npm run setup
```

或手动下载对应版本放入 `vendor/` 对应目录。

## 许可

本项目仅用于学习与研究。片源内容版权归原站所有，BT 内容版权归原始发布者所有。
