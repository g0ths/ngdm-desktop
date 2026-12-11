// electron/external-player.cjs —— 一键调用外部播放器（PotPlayer / MPV / VLC / 自定义）
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const CANDIDATES = {
  potplayer: [
    'C:\\Program Files\\DAUM\\PotPlayer\\PotPlayerMini64.exe',
    'C:\\Program Files\\DAUM\\PotPlayer\\PotPlayerMini.exe',
    'C:\\Program Files (x86)\\DAUM\\PotPlayer\\PotPlayerMini.exe',
    'D:\\Program Files\\DAUM\\PotPlayer\\PotPlayerMini64.exe',
    'D:\\PotPlayer\\PotPlayerMini64.exe',
    'E:\\PotPlayer\\PotPlayerMini64.exe',
  ],
  mpv: [
    'C:\\Program Files\\mpv\\mpv.exe',
    'C:\\Program Files (x86)\\mpv\\mpv.exe',
    'C:\\mpv\\mpv.exe',
    'D:\\mpv\\mpv.exe',
  ],
  vlc: [
    'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe',
    'C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe',
    'D:\\Program Files\\VideoLAN\\VLC\\vlc.exe',
  ],
};

function whichExe(name) {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const r = spawnSync(cmd, [name], { encoding: 'utf8', timeout: 2000, windowsHide: true });
    if (r.status === 0 && r.stdout) {
      const first = r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (first && fs.existsSync(first)) return first;
    }
  } catch {}
  return '';
}

function detectExternalPlayers(vendorDir) {
  const out = {};
  for (const key of ['potplayer', 'mpv', 'vlc']) {
    let found = '';
    if (key === 'mpv' && vendorDir) {
      const vMpv = path.join(vendorDir, 'libmpv', 'windows-x64', 'mpv.exe');
      if (fs.existsSync(vMpv)) found = vMpv;
    }
    if (!found) {
      for (const p of CANDIDATES[key]) {
        if (fs.existsSync(p)) { found = p; break; }
      }
    }
    if (!found) {
      const binName = key === 'potplayer' ? 'PotPlayerMini64' : key;
      found = whichExe(binName);
    }
    out[key] = found;
  }
  return out;
}

function launchExternalPlayer({ player, customPath, url, title = '', vendorDir = '' }) {
  if (!url) throw new Error('缺少播放地址');
  let exe = '';
  if (player === 'custom') {
    exe = String(customPath || '').trim();
  } else {
    const detected = detectExternalPlayers(vendorDir);
    exe = detected[player] || '';
  }
  if (!exe || !fs.existsSync(exe)) {
    throw new Error(`未找到 ${player} 可执行文件，可在「设置 → 外部播放器」中手动指定路径`);
  }

  const lower = path.basename(exe).toLowerCase();
  let args = [url];
  if (lower.includes('mpv')) {
    args = ['--force-window=yes', ...(title ? [`--force-media-title=${title}`] : []), url];
  } else if (lower.includes('vlc')) {
    args = [...(title ? [`--meta-title=${title}`] : []), url];
  } else if (lower.includes('potplayer')) {
    args = [url, '/current'];
  }

  const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  return { ok: true, exe, args };
}

module.exports = { detectExternalPlayers, launchExternalPlayer };
