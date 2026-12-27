// gw-telnet.js — 极简 telnet 客户端：登录网关并跑**只读**命令，输出做掩码
// 用法: node gw-telnet.js [ip] [user] [pass]
'use strict';
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const ip = process.argv[2] || '192.168.3.34';
const user = process.argv[3] || 'admin';
const pass = process.argv[4] !== undefined ? process.argv[4] : 'admin';

const CMDS = (process.env.GW_CMDS ? process.env.GW_CMDS.split('||') : [
  'id',
  'cat /etc/rootfs_fw_info 2>/dev/null',
  'ls -la /data/miio 2>/dev/null | head -20',
  'cat /data/miio/device.conf 2>/dev/null',
  'uname -a',
  'ps -ww 2>/dev/null | head -30',
]);
const END = 'echo __DONE__';

let buf = '';
const log = [];
function stripIac(s) { return s.replace(/\xff[\xfb-\xfe][\s\S]|\xff[\xfa-\xfe][\s\S]*?\xff\xf0/g, ''); }
function mask(text) {
  return text
    .replace(/(token\s*[=:]\s*)([0-9a-fA-F]{8,})/g, (m, a, b) => a + b.slice(0, 4) + '****' + b.slice(-2))
    .replace(/(key\s*[=:]\s*)(\S{4,})/g, (m, a, b) => a + b.slice(0, 4) + '****')
    .replace(/(\bmodel\s*[=:]\s*\S*)/g, '$1');
}

const sock = net.createConnection({ host: ip, port: 23, timeout: 8000 });
sock.setTimeout(Number(process.env.GW_TIMEOUT_MS || 12000));
let stage = 0;
let acc = '';

function send(s) { sock.write(s); log.push('>>> ' + (s.includes(user) || s.includes(pass) ? '<cred>' : s.trim())); }

sock.on('connect', () => { log.push('# connected'); });
sock.on('data', (d) => {
  let s = d.toString('latin1');
  // 简化 IAC 处理：把 DO→WONT、WILL→DONT 回一下，避免协商卡住
  const iac = [];
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 0xFF && i + 2 < s.length) {
      const cmd = s.charCodeAt(i + 1), opt = s.charCodeAt(i + 2);
      if (cmd === 0xFB) iac.push(Buffer.from([0xFF, 0xFC, opt]));      // DO → WONT
      else if (cmd === 0xFD) iac.push(Buffer.from([0xFF, 0xFE, opt])); // WILL → DONT
      i += 2;
    }
  }
  if (iac.length) sock.write(Buffer.concat(iac));
  s = stripIac(s);
  buf += s; acc += s;
  // 登录流程
  if (stage === 0 && /[Ll]ogin:|login name:/i.test(buf)) { send(user + '\r\n'); stage = 1; buf = ''; return; }
  if (stage === 1 && /[Pp]assword[: ]/i.test(buf)) { send((pass || '') + '\r\n'); stage = 2; buf = ''; return; }
  if (stage === 1 && /[wr]#|[$#] $|~ #|[~]$/m.test(buf)) { stage = 2; }
  if (stage === 2 && /[#$#~]$|# $|~ \$/.test(acc.slice(-40))) {
    if (!send.done) {
      send.done = true;
      log.push('# logged in, run read-only cmds');
      setTimeout(() => {
        for (const c of CMDS) sock.write(c + '\r\n');
        sock.write(END + '\r\n');
      }, 300);
    }
  }
  if (stage === 2 && /(^|\n)__DONE__\r?\n/.test(acc)) {
    log.push('==== OUTPUT ====');
    log.push(mask(acc));
    finish();
  }
});
sock.on('error', (e) => { log.push('# ERROR ' + e.message); finish(); });
sock.on('timeout', () => { log.push('# TIMEOUT'); log.push('==== OUTPUT(partial) ===='); log.push(mask(acc)); finish(); });

function finish() {
  try { sock.end(); } catch { }
  const out = log.join('\n');
  console.log(out);
  fs.writeFileSync(path.join(__dirname, 'gateway-telnet-readonly.log'), out, 'utf8');
  setTimeout(() => process.exit(0), 200);
}
