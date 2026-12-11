// scripts/setup-vendor.mjs —— 从 OXFUN 安装包提取运行时到 vendor/
// 用法：node scripts/setup-vendor.mjs [OXFUN安装目录]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const VENDOR = path.join(ROOT, 'vendor');

const SRC = process.argv[2] || 'C:\\Users\\22743\\Documents\\deepseek-harness\\default-workspace\\oxfun-win';

const COPY = [
  // libmpv 运行时（必需）
  ['resources/libmpv/windows-x64/libmpv-2.dll', 'libmpv/windows-x64/libmpv-2.dll'],
  ['resources/libmpv/windows-x64/bridge.dll', 'libmpv/windows-x64/bridge.dll'],
  ['resources/libmpv/windows-x64/LICENSE.GPL-2.0.txt', 'libmpv/windows-x64/LICENSE.GPL-2.0.txt'],
  ['resources/libmpv/windows-x64/mpv-Copyright.txt', 'libmpv/windows-x64/mpv-Copyright.txt'],
  ['resources/libmpv/windows-x64/runtime-manifest.json', 'libmpv/windows-x64/runtime-manifest.json'],

  // Anime4K 三档
  ['resources/shaders/oxfun-performance.glsl', 'shaders/oxfun-performance.glsl'],
  ['resources/shaders/oxfun-quality.glsl', 'shaders/oxfun-quality.glsl'],
  ['resources/shaders/oxfun-nvidia.glsl', 'shaders/oxfun-nvidia.glsl'],
  ['resources/shaders/model-manifest.json', 'shaders/model-manifest.json'],
  ['resources/shaders/THIRD_PARTY_NOTICES.md', 'shaders/THIRD_PARTY_NOTICES.md'],
];

// 整个目录递归复制（插帧运行时）
const COPY_DIRS = [
  ['resources/frame-interpolation/windows-x64', 'frame-interpolation/windows-x64'],
];

function copyFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

function copyDir(from, to, skip = []) {
  if (!fs.existsSync(from)) return 0;
  let n = 0;
  for (const ent of fs.readdirSync(from, { withFileTypes: true })) {
    if (skip.includes(ent.name)) continue;
    const s = path.join(from, ent.name);
    const d = path.join(to, ent.name);
    if (ent.isDirectory()) n += copyDir(s, d, skip);
    else { copyFile(s, d); n++; }
  }
  return n;
}

console.log('源目录:', SRC);
if (!fs.existsSync(SRC)) {
  console.error('找不到 OXFUN 安装目录。请先运行安装包，或传入路径：');
  console.error('  node scripts/setup-vendor.mjs "C:\\path\\to\\OXFUN"');
  process.exit(1);
}

// 1) ANGLE 必须跟 Electron 同级。Electron 自带 libEGL.dll，这里只检测
const electronDist = path.join(ROOT, 'node_modules', 'electron', 'dist');
const egl = path.join(electronDist, 'libEGL.dll');
if (!fs.existsSync(egl)) {
  console.warn('⚠ 未找到 Electron 的 libEGL.dll：', egl);
  console.warn('  bridge.dll 需要它。请确保已 npm i electron 并完成二进制下载。');
} else {
  console.log('✓ ANGLE 就绪:', egl);
}

// 2) 复制清单里的文件
let okCount = 0, missCount = 0;
for (const [rel, dstRel] of COPY) {
  const from = path.join(SRC, rel);
  const to = path.join(VENDOR, dstRel);
  if (!fs.existsSync(from)) { console.warn('✗ 缺失:', rel); missCount++; continue; }
  copyFile(from, to);
  const size = fs.statSync(to).size;
  console.log(`✓ ${dstRel}  ${(size / 1048576).toFixed(1)} MB`);
  okCount++;
}

// 3) 复制目录
for (const [rel, dstRel] of COPY_DIRS) {
  const from = path.join(SRC, rel);
  const to = path.join(VENDOR, dstRel);
  const n = copyDir(from, to);
  console.log(`✓ ${dstRel}  ${n} 个文件`);
  okCount += n;
}

// 4) 换上放宽限制的 vpy（如果存在）
const tunedVpy = path.join(ROOT, 'electron', 'vpy', 'ngdm-rife.vpy');
const targetVpy = path.join(VENDOR, 'frame-interpolation', 'windows-x64', 'ngdm-rife.vpy');
if (fs.existsSync(tunedVpy)) {
  copyFile(tunedVpy, targetVpy);
  console.log('✓ ngdm-rife.vpy（放宽限制版）');
} else if (fs.existsSync(targetVpy)) {
  console.log('· ngdm-rife.vpy 已存在');
} else {
  // 回退：用 OXFUN 原版（有 1080p/30fps 硬限制）
  const orig = path.join(VENDOR, 'frame-interpolation', 'windows-x64', 'oxfun-rife.vpy');
  if (fs.existsSync(orig)) {
    copyFile(orig, targetVpy);
    console.warn('⚠ 未找到放宽版 vpy，已回退 OXFUN 原版（仅支持 ≤1080p ≤30fps）');
  }
}

console.log(`\n完成：${okCount} 项复制成功，${missCount} 项缺失`);
console.log('vendor 目录:', VENDOR);

// 5) 自检：关键文件
const MUST = [
  'libmpv/windows-x64/libmpv-2.dll',
  'libmpv/windows-x64/bridge.dll',
  'shaders/oxfun-performance.glsl',
];
console.log('\n自检:');
let allOk = true;
for (const m of MUST) {
  const p = path.join(VENDOR, m);
  const exists = fs.existsSync(p);
  if (!exists) allOk = false;
  console.log(`  ${exists ? '✓' : '✗'} ${m}`);
}
if (!allOk) process.exitCode = 1;
