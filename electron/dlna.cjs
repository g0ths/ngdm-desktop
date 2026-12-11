// electron/dlna.cjs —— 局域网 DLNA/UPnP 设备发现与无线投屏控制（零依赖原生 dgram + http）
const dgram = require('node:dgram');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;

function getLanIp() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      if (info.family === 'IPv4' && !info.internal) {
        let score = 1;
        if (info.address.startsWith('192.168.')) score = 3;
        else if (info.address.startsWith('10.')) score = 2;
        if (/virtual|vmware|vbox|wsl|hyper-v|docker|tap|tun/i.test(name)) score -= 2;
        candidates.push({ ip: info.address, score });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.ip || '127.0.0.1';
}

function fetchXml(url, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get(url, { timeout: timeoutMs }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve(data));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
  });
}

function xmlEscape(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parseDeviceXml(xml, locationUrl) {
  const nameMatch = /<friendlyName>([^<]+)<\/friendlyName>/i.exec(xml);
  const mfgMatch = /<manufacturer>([^<]+)<\/manufacturer>/i.exec(xml);
  // 匹配 AVTransport 服务块
  const svcBlocks = xml.match(/<service>[\s\S]*?<\/service>/gi) || [];
  let controlUrl = '';
  let serviceType = 'urn:schemas-upnp-org:service:AVTransport:1';

  for (const blk of svcBlocks) {
    if (/AVTransport/i.test(blk)) {
      const st = /<serviceType>([^<]+)<\/serviceType>/i.exec(blk);
      const cu = /<controlURL>([^<]+)<\/controlURL>/i.exec(blk);
      if (st) serviceType = st[1].trim();
      if (cu) {
        try { controlUrl = new URL(cu[1].trim(), locationUrl).toString(); } catch { controlUrl = cu[1].trim(); }
        break;
      }
    }
  }

  if (!controlUrl) return null;
  let host = '';
  try { host = new URL(locationUrl).hostname; } catch {}
  return {
    id: locationUrl,
    name: nameMatch ? nameMatch[1].trim() : (host || 'DLNA 设备'),
    manufacturer: mfgMatch ? mfgMatch[1].trim() : '',
    host,
    location: locationUrl,
    controlUrl,
    serviceType,
  };
}

function discoverDlnaDevices(timeoutMs = 3500) {
  return new Promise((resolve) => {
    const locations = new Set();
    let sock;
    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      return resolve([]);
    }

    sock.on('error', () => {});
    sock.on('message', (msg) => {
      const txt = msg.toString('utf8');
      const m = /^LOCATION:\s*(.+)$/im.exec(txt);
      if (m && m[1]) locations.add(m[1].trim());
    });

    sock.bind(() => {
      const sts = [
        'urn:schemas-upnp-org:service:AVTransport:1',
        'urn:schemas-upnp-org:device:MediaRenderer:1',
      ];
      for (const st of sts) {
        const packet = Buffer.from(
          'M-SEARCH * HTTP/1.1\r\n' +
          `HOST: ${SSDP_ADDR}:${SSDP_PORT}\r\n` +
          'MAN: "ssdp:discover"\r\n' +
          'MX: 2\r\n' +
          `ST: ${st}\r\n\r\n`
        );
        try { sock.send(packet, 0, packet.length, SSDP_PORT, SSDP_ADDR); } catch {}
      }
    });

    setTimeout(async () => {
      try { sock.close(); } catch {}
      const devices = [];
      const seenControl = new Set();
      await Promise.all([...locations].map(async (loc) => {
        try {
          const xml = await fetchXml(loc, 3500);
          const dev = parseDeviceXml(xml, loc);
          if (dev && !seenControl.has(dev.controlUrl)) {
            seenControl.add(dev.controlUrl);
            devices.push(dev);
          }
        } catch {}
      }));
      resolve(devices);
    }, timeoutMs);
  });
}

function sendSoap(controlUrl, serviceType, action, bodyXml) {
  return new Promise((resolve, reject) => {
    const envelope =
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
      `<s:Body><u:${action} xmlns:u="${serviceType}">${bodyXml}</u:${action}></s:Body>` +
      '</s:Envelope>';

    const u = new URL(controlUrl);
    const mod = u.protocol === 'https:' ? https : http;
    const buf = Buffer.from(envelope, 'utf8');
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        'Content-Length': buf.length,
        'SOAPACTION': `"${serviceType}#${action}"`,
      },
      timeout: 8000,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve({ ok: true, status: res.statusCode, body });
        else reject(new Error(`SOAP ${action} 失败: HTTP ${res.statusCode}`));
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error(`SOAP ${action} 超时`)); });
    req.on('error', reject);
    req.write(buf);
    req.end();
  });
}

async function castToDlnaDevice(device, mediaUrl, title = 'NGDM 投屏') {
  if (!device?.controlUrl) throw new Error('无效的 DLNA 设备');
  const st = device.serviceType || 'urn:schemas-upnp-org:service:AVTransport:1';
  const isHls = /\.m3u8(\?|$)/i.test(mediaUrl) || mediaUrl.includes('/proxy?');
  const protocolInfo = isHls
    ? 'http-get:*:application/vnd.apple.mpegurl:*'
    : 'http-get:*:video/mp4:*';

  const didl =
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
    'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
    '<item id="0" parentID="-1" restricted="1">' +
    `<dc:title>${xmlEscape(title)}</dc:title>` +
    '<upnp:class>object.item.videoItem</upnp:class>' +
    `<res protocolInfo="${protocolInfo}">${xmlEscape(mediaUrl)}</res>` +
    '</item></DIDL-Lite>';

  try { await sendSoap(device.controlUrl, st, 'Stop', '<InstanceID>0</InstanceID>'); } catch {}

  await sendSoap(
    device.controlUrl,
    st,
    'SetAVTransportURI',
    `<InstanceID>0</InstanceID>` +
    `<CurrentURI>${xmlEscape(mediaUrl)}</CurrentURI>` +
    `<CurrentURIMetaData>${xmlEscape(didl)}</CurrentURIMetaData>`
  );

  await sendSoap(
    device.controlUrl,
    st,
    'Play',
    '<InstanceID>0</InstanceID><Speed>1</Speed>'
  );
  return { ok: true, mediaUrl };
}

async function stopDlnaDevice(device) {
  if (!device?.controlUrl) return { ok: false };
  const st = device.serviceType || 'urn:schemas-upnp-org:service:AVTransport:1';
  await sendSoap(device.controlUrl, st, 'Stop', '<InstanceID>0</InstanceID>');
  return { ok: true };
}

module.exports = { getLanIp, discoverDlnaDevices, castToDlnaDevice, stopDlnaDevice };
