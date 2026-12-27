// esphome-ble.js — 极简 ESPHome native API 客户端：连网关 6053，订阅 BLE 广播，找加湿器
// 用法: node esphome-ble.js [ip] [seconds]
'use strict';
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const ip = process.argv[2] || '192.168.3.34';
const secs = Number(process.argv[3] || 20);
const TARGET = 'ffff7b021cf2'; // FF:FF:7B:02:1C:F2

// ---------- 极简 protobuf ----------
function varint(n) {
  let b = n; if (typeof b === 'number') b = BigInt(b);
  const out = [];
  while (b > 0x7fn) { out.push(Number((b & 0x7fn) | 0x80n)); b >>= 7n; }
  out.push(Number(b)); return Buffer.from(out);
}
function key(field, wire) { return varint((field << 3) | wire); }
function fStr(field, s) { const d = Buffer.from(s, 'utf8'); return Buffer.concat([key(field, 2), varint(d.length), d]); }
function fVar(field, v) { return Buffer.concat([key(field, 0), varint(v)]); }

function decode(buf) {
  const out = []; let i = 0;
  while (i < buf.length) {
    let shift = 0n, v = 0n, b;
    do { b = buf[i++]; v |= BigInt(b & 0x7f) << shift; shift += 7n; } while (b & 0x80);
    const field = Number(v >> 3n), wire = Number(v & 7n);
    if (wire === 0) { let x = 0n, s2 = 0n; do { b = buf[i++]; x |= BigInt(b & 0x7f) << s2; s2 += 7n; } while (b & 0x80); out.push({ field, wire, v: x }); }
    else if (wire === 2) { let l = 0, s2 = 0; do { b = buf[i++]; l |= (b & 0x7f) << s2; s2 += 7; } while (b & 0x80); out.push({ field, wire, bytes: buf.subarray(i, i + l) }); i += l; }
    else if (wire === 5) { out.push({ field, wire, u32: buf.readUInt32LE(i) }); i += 4; }
    else if (wire === 1) { out.push({ field, wire, u64: buf.readBigUInt64LE(i) }); i += 8; }
    else { break; }
  }
  return out;
}
function zigzag(x) { const n = Number(x); return (n >>> 1) ^ -(n & 1); }
function frame(type, payload) { const b = Buffer.isBuffer(payload) ? payload : Buffer.from(payload); return Buffer.concat([Buffer.from([0x00]), varint(b.length), varint(type), b]); }
function macOf(v) { return v.toString(16).padStart(12, '0').toLowerCase(); }

// ---------- 连接 ----------
const sock = net.createConnection({ host: ip, port: 6053 });
sock.setTimeout(0);
let acc = Buffer.alloc(0);
const stats = new Map();
const logLines = [];
function log(s) { logLines.push(s); console.log(s); }

sock.on('connect', () => {
  log('# connected ' + ip + ':6053');
  const hello = Buffer.concat([fStr(1, 'ble-probe'), fVar(2, 1), fVar(3, 12)]);
  sock.write(frame(1, hello));
});

let gotHello = false;
sock.on('data', (d) => {
  acc = Buffer.concat([acc, d]);
  for (;;) {
    if (acc.length < 2) break;
    if (acc[0] !== 0x00) { log('# unexpected first byte ' + acc[0]); sock.destroy(); return; }
    // varint size
    let i = 1, size = 0, shift = 0, b;
    do { if (i >= acc.length) return; b = acc[i++]; size |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
    let shift2 = 0, type = 0, j = i;
    do { if (j >= acc.length) return; b = acc[j++]; type |= (b & 0x7f) << shift2; shift2 += 7; } while (b & 0x80);
    if (acc.length < j + size) return; // 等待更多
    const payload = acc.subarray(j, j + size);
    acc = acc.subarray(j + size);
    handle(type, payload);
  }
});

let subscribed = false;
function handle(type, payload) {
  const f = decode(payload);
  if (type === 2 && !gotHello) {
    gotHello = true;
    const name = f.find(x => x.field === 3), nm = f.find(x => x.field === 4);
    const maj = f.find(x => x.field === 1), min = f.find(x => x.field === 2);
    log(`HELLO api=${maj ? maj.v : '?'}.${min ? min.v : '?'} server_info=${name ? name.bytes.toString() : ''} name=${nm ? nm.bytes.toString() : ''}`);
    // 订阅广播
    setTimeout(() => {
      sock.write(frame(66, Buffer.concat([fVar(1, 0)])));
      subscribed = true;
      log('# subscribed advertisements (type 66)');
    }, 100);
    return;
  }
  if (type === 8) { return; } // ping response
  if (type === 7) { sock.write(frame(8, Buffer.alloc(0))); return; } // ping request → respond
  if (type === 93) {
    // repeated BluetoothLERawAdvertisement advertisements = 1
    for (const it of f) {
      if (it.field !== 1 || it.wire !== 2) continue;
      const adv = decode(it.bytes);
      const addr = adv.find(x => x.field === 1), rssi = adv.find(x => x.field === 2);
      const at = adv.find(x => x.field === 3), data = adv.find(x => x.field === 4);
      const mac = macOf(addr.v);
      const r = rssi ? zigzag(rssi.v) : 0;
      const target = mac === TARGET;
      let st = stats.get(mac) || { n: 0, min: 999, max: -999, name: '', target: false };
      st.n++; st.min = Math.min(st.min, r); st.max = Math.max(st.max, r); st.target = target;
      if (data) {
        // AD 解析（仅找 name 0x08/0x09 与 FE95 0x16）
        const d = data.bytes;
        let p = 0, nm = '';
        while (p + 1 < d.length) {
          const len = d[p]; if (!len || p + 1 + len > d.length) break;
          const t = d[p + 1];
          if ((t === 0x08 || t === 0x09) && !nm) nm = d.subarray(p + 2, p + 1 + len).toString('latin1');
          p += 1 + len;
        }
        if (nm) st.name = nm;
      }
      stats.set(mac, st);
      if (target) {
        log(`★ TARGET ${mac} rssi=${r} addrType=${at ? at.v : '?'} ${st.name ? 'name=' + JSON.stringify(st.name) : ''} data=${data ? data.bytes.toString('hex') : ''}`);
      }
    }
    return;
  }
  if (type === 67) { log('# deprecated advert type 67 received'); return; }
  // 其它类型：简单打印
  log(`# msg type=${type} len=${payload.length}`);
}

setTimeout(() => {
  log(`\n=== ${secs}s 汇总：共 ${stats.size} 个不同 MAC ===`);
  const arr = [...stats.entries()].sort((a, b) => b[1].n - a[1].n);
  for (const [mac, s] of arr.slice(0, 30)) log(`  ${mac}  n=${s.n}  rssi ${s.min}..${s.max}${s.name ? '  name=' + JSON.stringify(s.name) : ''}${s.target ? '  ★TARGET' : ''}`);
  const t = stats.get(TARGET);
  log(t ? `\n★ 加湿器 ${TARGET}: n=${t.n} rssi ${t.min}..${t.max} name=${JSON.stringify(t.name || '')}` : `\n✖ 没看到加湿器 ${TARGET}`);
  fs.writeFileSync(path.join(__dirname, 'esphome-adv.log'), logLines.join('\n'), 'utf8');
  try { sock.end(); } catch { }
  process.exit(0);
}, secs * 1000);

sock.on('error', (e) => { log('# sock error ' + e.message); process.exit(1); });
