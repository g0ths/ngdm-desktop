# NGDM 桌面版 v1.7.3 — LibMpv 超分增强与 RIFE AI 超帧全面修复

## 一、修复的核心问题

### 1. LibMpv 超分辨率增强失败（`electron/mpv/enhance.cjs`、`electron/main.cjs`）
- **双 GPU 共享纹理句柄冲突**：主进程启动新增 `--use-angle=d3d11` 与 `--force_high_performance_gpu`，确保主进程与 `libmpv` 子进程锁定同一块高性能独显，消除跨显卡 `Invalid ntHandle value` 导致的黑屏与自动回退；看门狗超时由 4s 放宽至 8.5s，且在超分/超帧切换期间不会误触发回退。
- **原子设置 `glsl-shaders` 与真实错误透传**：`applySuperResolution()` 改用原子 `set_property glsl-shaders`（保留 `change-list` 兼容回退），不再吞掉底层异常原因，失败时在 HUD 与错误条直接展示具体缺失文件或原因。

### 2. AI 超帧（RIFE 2x 插帧）启动失败（`electron/mpv/enhance.cjs`、`electron/vpy/ngdm-rife.vpy`）
- **自动切换 `hwdec=auto-copy`**：原生零拷贝 `d3d11va` 硬解下，GPU 表面无法直接喂给 CPU 映射的 VapourSynth 滤镜；开启 AI 超帧前自动切换为 `auto-copy`（硬解回拷系统内存），关闭超帧时自动恢复原 `hwdec` 设置。
- **放宽在线番剧色彩空间与帧率校验**：
  - `mapColor()` 与 `ngdm-rife.vpy` 不再因网页流缺少 VUI 色彩标签（如 `srgb` / `auto` / 未指定矩阵）而直接拒绝，仅拦截真正的 HDR（PQ / HLG / BT.2020），其余 SDR 流统一归一化为 BT.709；
  - 帧率校验容差放宽至 `0.08`（解决 `23.98` vs `24000/1001` 报 `Source frame rate changed`），移除对 HLS 流分段边界 PTS 抖动的严格 `ValueError` 中断，默认开启超 1080p 自动等比缩放（`allowDownscale: true`），并支持 `container-fps` 为空时自动回退读取 `estimated-vf-fps`。
- **自动同步插帧脚本与完整异常诊断**：`_findVpy()` 自动把新版 `electron/vpy/ngdm-rife.vpy` 同步到 `vendor/frame-interpolation/windows-x64/`，若 VapourSynth 内部仍报错，会自动读取 `userData/ngdm-rife.log` 末尾真实 Python 异常并弹出提示。

## 二、构建与运行

```bat
rmdir /s /q dist
npx vite build
run.bat
```
