// electron/php.cjs —— PHP 后端（CGI 模式，不用 FastCGI，支持二进制安全 Buffer 直传）
// 为什么用 CGI 而不是 FastCGI：php-cgi -b 在 Windows 上容易 ECONNRESET，
// 而 CGI 模式（spawn + 环境变量 + stdout）稳定可靠，进程复用即可。
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const SEP_CRLF = Buffer.from('\r\n\r\n');
const SEP_LF = Buffer.from('\n\n');

class PhpBackend {
  constructor({ root, phpDir, siteDir, timeoutMs = 90000 }) {
    this.root = root;
    this.phpDir = phpDir || path.join(root, 'vendor', 'php');
    this.siteDir = siteDir || path.join(root, 'site');
    this.timeoutMs = timeoutMs;
    this.cgi = path.join(this.phpDir, process.platform === 'win32' ? 'php-cgi.exe' : 'php-cgi');
    this.script = path.join(this.siteDir, 'api', 'index.php');
    this.available = fs.existsSync(this.cgi) && fs.existsSync(this.script);
    // API 与图片分两条并发通道：图片数量多、单次耗时短，独占 12 槽，
    // 避免和 PHP 片库/详情请求抢同一批槽位导致首屏封面排队。
    this.queue = [];
    this.running = 0;
    this.maxConcurrent = 6;
    this.imgQueue = [];
    this.imgRunning = 0;
    this.imgMaxConcurrent = 12;
  }

  status() {
    if (!fs.existsSync(this.cgi)) return { ok: false, reason: 'php-cgi.exe 缺失: ' + this.cgi };
    if (!fs.existsSync(this.script)) return { ok: false, reason: '南瓜 API 缺失: ' + this.script };
    return { ok: true, cgi: this.cgi, script: this.script };
  }

  // 执行一次 CGI 请求，返回 { status, headers, body, bodyBuf, isBinary }
  request(queryString, extraEnv = {}) {
    const isImg = /(?:^|&)action=img(?:&|$)/.test(queryString);
    return new Promise((resolve) => {
      const task = () => this._run(queryString, extraEnv).then(resolve);
      const queue = isImg ? this.imgQueue : this.queue;
      const running = () => (isImg ? this.imgRunning : this.running);
      const max = isImg ? this.imgMaxConcurrent : this.maxConcurrent;

      const start = () => {
        if (isImg) this.imgRunning++; else this.running++;
        task().finally(() => {
          if (isImg) this.imgRunning--; else this.running--;
          const next = queue.shift();
          if (next) next();
        });
      };

      if (running() >= max) queue.push(start);
      else start();
    });
  }

  _run(queryString, extraEnv) {
    return new Promise((resolve) => {
      const env = {
        ...process.env,
        // CGI 必需
        REDIRECT_STATUS: '1',
        GATEWAY_INTERFACE: 'CGI/1.1',
        SERVER_SOFTWARE: 'ngdm-desktop',
        SERVER_PROTOCOL: 'HTTP/1.1',
        SERVER_NAME: '127.0.0.1',
        SERVER_PORT: '80',
        REMOTE_ADDR: '127.0.0.1',
        REQUEST_METHOD: 'GET',
        SCRIPT_FILENAME: this.script,
        SCRIPT_NAME: '/api/index.php',
        DOCUMENT_ROOT: this.siteDir,
        REQUEST_URI: '/api/index.php?' + queryString,
        QUERY_STRING: queryString,
        HTTP_HOST: '127.0.0.1',
        HTTP_USER_AGENT: 'ngdm-desktop/1.0',
        HTTP_ACCEPT: 'application/json,*/*',
        ...extraEnv,
      };

      // 清掉会干扰 PHP 的变量
      delete env.PHPRC;
      delete env.PHP_INI_SCAN_DIR;

      let proc;
      try {
        proc = spawn(this.cgi, ['-q', '-c', path.join(this.phpDir, 'php.ini')], {
          cwd: this.phpDir,
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        return resolve({ status: 500, headers: {}, body: JSON.stringify({ ok: false, error: 'spawn 失败: ' + e.message }), isBinary: false, raw: '' });
      }

      const out = [];
      const err = [];
      let done = false;

      const finish = (payload) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { proc.kill(); } catch {}
        resolve(payload);
      };

      const timer = setTimeout(() => {
        finish({ status: 504, headers: {}, body: JSON.stringify({ ok: false, error: 'PHP 执行超时' }), isBinary: false, raw: '' });
      }, this.timeoutMs);

      proc.stdout.on('data', (d) => out.push(d));
      proc.stderr.on('data', (d) => err.push(d));

      proc.on('error', (e) => {
        finish({ status: 500, headers: {}, body: JSON.stringify({ ok: false, error: 'PHP 启动失败: ' + e.message }), isBinary: false, raw: '' });
      });

      proc.on('close', () => {
        // 二进制安全拆分：在 Buffer 层定位 header/body 分隔符，严禁先整块转 UTF-8 破坏图片/流字节
        const rawBuf = Buffer.concat(out);
        const stderr = Buffer.concat(err).toString('utf8');

        let sep = rawBuf.indexOf(SEP_CRLF);
        let off = 4;
        if (sep < 0) { sep = rawBuf.indexOf(SEP_LF); off = 2; }
        if (sep < 0) {
          return finish({
            status: 500,
            headers: {},
            body: JSON.stringify({ ok: false, error: 'PHP 无 header 输出', stderr: stderr.slice(0, 400) }),
            isBinary: false,
            raw: rawBuf.toString('utf8', 0, Math.min(rawBuf.length, 400)),
          });
        }

        const headText = rawBuf.subarray(0, sep).toString('utf8');
        const bodyBuf = rawBuf.subarray(sep + off);
        const headers = {};
        let status = 200;
        let contentType = '';

        for (const line of headText.split(/\r?\n/)) {
          if (!line.trim()) continue;
          const idx = line.indexOf(':');
          if (idx < 0) {
            const m = /^HTTP\/[\d.]+\s+(\d+)/.exec(line);
            if (m) status = Number(m[1]);
            continue;
          }
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim();
          if (/^status$/i.test(k)) { status = Number(v.split(' ')[0]) || status; continue; }
          if (/^content-type$/i.test(k)) contentType = v;
          headers[k] = v;
        }

        // 除文本类响应外一律按二进制透传（封面 WEBP/JPEG、字体、视频分片等）
        const isBinary = contentType ? !/json|text|xml|javascript|css/i.test(contentType) : false;

        // 二进制响应直接透传 Buffer，文本/JSON 才按 UTF-8 解码
        const body = isBinary ? bodyBuf : bodyBuf.toString('utf8');
        finish({ status, headers, body, bodyBuf, isBinary, stderr });
      });
    });
  }
}

module.exports = { PhpBackend };
