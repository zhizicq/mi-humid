// gw-getkey.js — 通过 telnet 取 /data/miio/device.conf 的 key 并写入 gateway-key.txt（不打印值，只打印 sha8）
'use strict';
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ip = process.argv[2] || '192.168.3.34';
const user = 'admin', pass = 'admin';
let buf = '', acc = '', stage = 0, sent = false;

function stripIac(s) { return s.replace(/\xff[\xfb-\xfe][\s\S]|\xff[\xfa-\xfe][\s\S]*?\xff\xf0/g, ''); }

const sock = net.createConnection({ host: ip, port: 23, timeout: 8000 });
sock.setTimeout(15000);
sock.on('data', (d) => {
  let s = d.toString('latin1');
  const iac = [];
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 0xFF && i + 2 < s.length) {
    const c = s.charCodeAt(i + 1), o = s.charCodeAt(i + 2);
    if (c === 0xFB) iac.push(Buffer.from([0xFF, 0xFC, o]));
    else if (c === 0xFD) iac.push(Buffer.from([0xFF, 0xFE, o]));
    i += 2;
  }
  if (iac.length) sock.write(Buffer.concat(iac));
  s = stripIac(s); buf += s; acc += s;
  if (stage === 0 && /[Ll]ogin:/i.test(buf)) { sock.write(user + '\r\n'); stage = 1; buf = ''; return; }
  if (stage === 1 && /[Pp]assword/i.test(buf)) { sock.write(pass + '\r\n'); stage = 2; buf = ''; return; }
  if (stage === 2 && !sent) { sent = true; setTimeout(() => sock.write('cat /data/miio/device.conf\r\n'), 500); }
  if (stage === 2 && /(^|\n)key=[^\r\n]+/.test(acc) && /model=lumi\.gateway\.mgl03/.test(acc)) {
    const m = acc.match(/(^|\n)key=([^\r\n]+)/);
    const key = m[2].trim();
    const outPath = path.join(__dirname, 'gateway-key.txt');
    fs.writeFileSync(outPath, key + '\n', 'utf8');
    const sha = crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);
    console.log('KEY_SAVED len=' + key.length + ' sha8=' + sha + ' path=' + outPath);
    try { sock.write('exit\r\n'); } catch { }
    setTimeout(() => process.exit(0), 300);
  }
});
sock.on('error', (e) => { console.log('ERR ' + e.message); process.exit(1); });
sock.on('timeout', () => { console.log('TIMEOUT'); process.exit(1); });
