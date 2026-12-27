// esphome-capture.js — 经网关 btproxy 抓指定 MAC 的原始广播（只读）
// 用法: node esphome-capture.js [ip] [seconds] [outfile] [mac1,mac2]
'use strict';
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const ip = process.argv[2] || '192.168.3.34';
const secs = Number(process.argv[3] || 90);
const outFile = process.argv[4] || 'sensor-advs.txt';
const MACS = new Set(((process.argv[5] || 'a4c1381ac573,ffff7b021cf2').split(',')).map(s => s.trim().toLowerCase()).filter(Boolean));

function varint(n) { let b = BigInt(n); const o = []; while (b > 0x7fn) { o.push(Number((b & 0x7fn) | 0x80n)); b >>= 7n; } o.push(Number(b)); return Buffer.from(o); }
function key(f, w) { return varint((f << 3) | w); }
function fStr(f, s) { const d = Buffer.from(s, 'utf8'); return Buffer.concat([key(f, 2), varint(d.length), d]); }
function fVar(f, v) { return Buffer.concat([key(f, 0), varint(v)]); }
function frame(type, payload) { const b = Buffer.isBuffer(payload) ? payload : Buffer.from(payload); return Buffer.concat([Buffer.from([0x00]), varint(b.length), varint(type), b]); }
function decode(buf) {
  const out = []; let i = 0;
  while (i < buf.length) {
    let sh = 0n, v = 0n, b;
    do { b = buf[i++]; v |= BigInt(b & 0x7f) << sh; sh += 7n; } while (b & 0x80);
    const f = Number(v >> 3n), w = Number(v & 7n);
    if (w === 0) { let x = 0n, s2 = 0n; do { b = buf[i++]; x |= BigInt(b & 0x7f) << s2; s2 += 7n; } while (b & 0x80); out.push({ f, w, v: x }); }
    else if (w === 2) { let l = 0, s2 = 0; do { b = buf[i++]; l |= (b & 0x7f) << s2; s2 += 7; } while (b & 0x80); out.push({ f, w, bytes: buf.subarray(i, i + l) }); i += l; }
    else if (w === 5) { out.push({ f, w, u32: buf.readUInt32LE(i) }); i += 4; }
    else if (w === 1) { out.push({ f, w, u64: buf.readBigUInt64LE(i) }); i += 8; }
    else break;
  }
  return out;
}
function zig(x) { const n = Number(x); return (n >>> 1) ^ -(n & 1); }
function macOf(v) { return v.toString(16).padStart(12, '0').toLowerCase(); }
function fmtMac(m) { return m.match(/../g).join(':').toUpperCase(); }

const t0 = Date.now();
const lines = [
  '# esphome-capture: gateway btproxy raw advertisements',
  `# ip=${ip} seconds=${secs} targets=${[...MACS].join(',')}`,
  `# started ${new Date().toISOString()}`,
  '# format: <elapsed_ms> <mac> rssi=<dbm> addrType=<n> data=<hex>',
];
const counts = new Map();

const sock = net.createConnection({ host: ip, port: 6053 });
let acc = Buffer.alloc(0);
sock.on('connect', () => {
  sock.write(frame(1, Buffer.concat([fStr(1, 'ble-probe-capture'), fVar(2, 1), fVar(3, 12)])));
});
sock.on('data', (d) => {
  acc = Buffer.concat([acc, d]);
  for (;;) {
    if (acc.length < 2) break;
    if (acc[0] !== 0x00) { sock.destroy(); return; }
    let i = 1, size = 0, shift = 0, b;
    do { if (i >= acc.length) return; b = acc[i++]; size |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
    let shift2 = 0, type = 0, j = i;
    do { if (j >= acc.length) return; b = acc[j++]; type |= (b & 0x7f) << shift2; shift2 += 7; } while (b & 0x80);
    if (acc.length < j + size) return;
    const payload = acc.subarray(j, j + size);
    acc = acc.subarray(j + size);
    onMsg(type, payload);
  }
});

let subscribed = false;
function onMsg(type, payload) {
  const f = decode(payload);
  if (type === 2 && !subscribed) {
    subscribed = true;
    sock.write(frame(66, Buffer.alloc(0))); // subscribe ble advertisements
    console.log('HELLO ok → subscribed (66) for ' + secs + 's');
    return;
  }
  if (type === 7) { sock.write(frame(8, Buffer.alloc(0))); return; } // ping→pong
  if (type !== 93) return;
  for (const it of f) {
    if (it.f !== 1 || it.w !== 2) continue;
    const a = decode(it.bytes);
    const addr = a.find(x => x.f === 1), rssi = a.find(x => x.f === 2), at = a.find(x => x.f === 3), data = a.find(x => x.f === 4);
    if (!addr) continue;
    const mac = macOf(addr.v);
    counts.set(mac, (counts.get(mac) || 0) + 1);
    if (!MACS.has(mac)) continue;
    const line = `${String(Date.now() - t0).padStart(6)} ${fmtMac(mac)} rssi=${rssi ? zig(rssi.v) : 0} addrType=${at ? at.v.toString() : 0} data=${data ? data.bytes.toString('hex') : ''}`;
    lines.push(line);
    console.log(line);
  }
}

setTimeout(() => {
  lines.push('', '# counts (all MACs):');
  for (const [m, n] of [...counts.entries()].sort((a, b) => b[1] - a[1])) lines.push(`#   ${fmtMac(m)}  n=${n}${MACS.has(m) ? '  <-- target' : ''}`);
  fs.writeFileSync(path.join(__dirname, outFile), lines.join('\n') + '\n', 'utf8');
  console.log('written ' + outFile);
  try { sock.end(); } catch { }
  process.exit(0);
}, secs * 1000);
sock.on('error', (e) => { console.log('ERR ' + e.message); process.exit(1); });
