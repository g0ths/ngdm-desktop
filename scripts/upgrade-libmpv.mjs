// scripts/upgrade-libmpv.mjs —— 检查并指引升级优化版 libmpv-2.dll / electron-libmpv
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dllPath = path.join(ROOT, 'vendor', 'libmpv', 'windows-x64', 'libmpv-2.dll');
const bridgePath = path.join(ROOT, 'vendor', 'libmpv', 'windows-x64', 'bridge.dll');

function fetchLatestRelease(repo) {
  return new Promise((resolve, reject) => {
    const req = https.get(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { 'User-Agent': 'NGDM-Desktop/1.7', Accept: 'application/vnd.github+json' },
      timeout: 12000,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
  });
}

console.log('=== NGDM libmpv 封装与底层 DLL 检测 ===\n');
console.log('1. libmpv-2.dll :', fs.existsSync(dllPath) ? `已就绪 (${(fs.statSync(dllPath).size / 1048576).toFixed(1)} MB)` : '缺失');
console.log('2. bridge.dll   :', fs.existsSync(bridgePath) ? `已就绪 (${(fs.statSync(bridgePath).size / 1024).toFixed(0)} KB)` : '缺失');

let hasElMpv = false;
try {
  await import('electron-libmpv');
  hasElMpv = true;
} catch {}
console.log('3. electron-libmpv (开源封装 + 自动 CPU 软渲降级):', hasElMpv ? '已安装（优先启用）' : '未安装（当前自动使用 bridge.dll）');

console.log('\n[方案 A] 升级优化版 libmpv-2.dll (zhongfly/mpv-winbuild AVX2/libplacebo/VapourSynth)：');
try {
  const rel = await fetchLatestRelease('zhongfly/mpv-winbuild');
  const assets = Array.isArray(rel?.assets) ? rel.assets : [];
  const v3 = assets.find((a) => /mpv-dev-x86_64-v3-.*\.7z$/i.test(a.name));
  const std = assets.find((a) => /mpv-dev-x86_64-(?!v3).*\.7z$/i.test(a.name));
  console.log('  最新版本:', rel?.tag_name || rel?.name || 'unknown');
  if (v3) console.log('  推荐下载 (AVX2 加速):', v3.browser_download_url);
  if (std) console.log('  通用下载 (x86_64)  :', std.browser_download_url);
  console.log('  解压其中的 libmpv-2.dll 覆盖到:', dllPath);
} catch (e) {
  console.log('  查询 GitHub Releases 失败:', e.message);
  console.log('  手动下载地址: https://github.com/zhongfly/mpv-winbuild/releases');
}

console.log('\n[方案 B] 切换至开源 electron-libmpv 封装（摆脱 bridge.dll 黑盒，支持共享纹理失败自动软渲）：');
console.log('  npm install github:REVENGE977/electron-libmpv');
console.log('  npx electron-rebuild -f -w electron-libmpv');
console.log('  安装完成后重启 NGDM，adapter.cjs 会自动检测并优先启用。');
