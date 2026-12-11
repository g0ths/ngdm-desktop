// scripts/doctor.mjs —— 环境体检：一眼看出缺什么
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = path.join(ROOT, 'vendor');
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist');

const rows = [];
function check(name, cond, detail = '', fatal = false) {
  rows.push({ name, ok: !!cond, detail, fatal });
}

// 1) Electron
check('Electron 二进制', fs.existsSync(path.join(ELECTRON, 'electron.exe')),
      path.join(ELECTRON, 'electron.exe'));
check('Electron 版本文件', fs.existsSync(path.join(ELECTRON, 'version')),
      fs.existsSync(path.join(ELECTRON, 'version')) ? fs.readFileSync(path.join(ELECTRON, 'version'), 'utf8').trim() : '');

// 2) ANGLE（bridge.dll 必需）
check('libEGL.dll（ANGLE）', fs.existsSync(path.join(ELECTRON, 'libEGL.dll')), '', true);
check('libGLESv2.dll（ANGLE）', fs.existsSync(path.join(ELECTRON, 'libGLESv2.dll')), '', true);

// 3) libmpv 运行时
const lm = path.join(VENDOR, 'libmpv', 'windows-x64');
check('libmpv-2.dll', fs.existsSync(path.join(lm, 'libmpv-2.dll')),
      fs.existsSync(path.join(lm, 'libmpv-2.dll'))
        ? (fs.statSync(path.join(lm, 'libmpv-2.dll')).size / 1048576).toFixed(1) + ' MB' : '',
      true);
check('bridge.dll', fs.existsSync(path.join(lm, 'bridge.dll')),
      fs.existsSync(path.join(lm, 'bridge.dll'))
        ? (fs.statSync(path.join(lm, 'bridge.dll')).size / 1024).toFixed(0) + ' KB' : '',
      true);

// 4) Anime4K
const sd = path.join(VENDOR, 'shaders');
for (const f of ['oxfun-performance.glsl', 'oxfun-quality.glsl', 'oxfun-nvidia.glsl']) {
  const p = path.join(sd, f);
  check(`shader ${f}`, fs.existsSync(p),
        fs.existsSync(p) ? (fs.statSync(p).size / 1024).toFixed(0) + ' KB' : '');
}

// 5) 插帧运行时
const fi = path.join(VENDOR, 'frame-interpolation', 'windows-x64');
const fiFiles = [
  ['python.exe', true],
  ['VSScript.dll', true],
  ['vs-plugins/vsort.dll', true],
  ['vs-plugins/vsort/DirectML.dll', false],
  ['vs-plugins/vsort/onnxruntime.dll', false],
  ['vs-plugins/models/rife_v2/rife_v4.6.onnx', false],
  ['ngdm-rife.vpy', true],
];
for (const [rel, hard] of fiFiles) {
  const p = path.join(fi, rel);
  const ex = fs.existsSync(p);
  check('插帧 ' + rel, ex, ex ? (fs.statSync(p).size / 1048576).toFixed(1) + ' MB' : (hard ? '必需' : '可选'), hard && !ex);
}

// 6) PHP（可选）
const php = path.join(VENDOR, 'php', 'php-cgi.exe');
check('php-cgi.exe（可选）', fs.existsSync(php), fs.existsSync(php) ? '' : '未提供，前端将直连远端 API');

// 7) 南瓜站点
const siteApi = path.join(ROOT, 'site', 'api', 'index.php');
check('site/api/index.php', fs.existsSync(siteApi), fs.existsSync(siteApi) ? '' : '未放入南瓜源码');

// 8) 前端产物
const dist = path.join(ROOT, 'dist', 'index.html');
check('dist/index.html', fs.existsSync(dist), fs.existsSync(dist) ? '' : '需 npm run build:web');

// 9) GPU
try {
  const out = execSync('nvidia-smi --query-gpu=name,memory.total --format=csv,noheader', { encoding: 'utf8', timeout: 5000 }).trim();
  check('GPU', true, out);
} catch {
  check('GPU (nvidia-smi)', false, '未检测到 NVIDIA（AMD/Intel 也可用，插帧走 DirectML）');
}

// ---- 输出 ----
const W = 28;
console.log('\n' + '─'.repeat(72));
console.log('南瓜动漫桌面版 · 环境体检');
console.log('─'.repeat(72));
let fatalMiss = 0, warnMiss = 0;
for (const r of rows) {
  const icon = r.ok ? '✓' : (r.fatal ? '✗' : '○');
  if (!r.ok) r.fatal ? fatalMiss++ : warnMiss++;
  console.log(`${icon} ${r.name.padEnd(W)} ${r.detail}`);
}
console.log('─'.repeat(72));

const total = rows.length;
const pass = rows.filter(r => r.ok).length;
console.log(`通过 ${pass}/${total}   致命缺失 ${fatalMiss}   可选项缺失 ${warnMiss}`);

if (fatalMiss) {
  console.log('\n必须先补齐致命项：');
  console.log('  node scripts/setup-vendor.mjs "C:\\path\\to\\OXFUN安装目录"');
  console.log('  或手动把 libEGL.dll / libGLESv2.dll 从 Electron 安装目录复制到位');
  process.exitCode = 1;
} else if (warnMiss) {
  console.log('\n可运行，但部分功能不可用。');
} else {
  console.log('\n环境完整，可以 npm run dev 启动。');
}
