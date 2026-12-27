// esphome-gatt.js — 经网关 btproxy(:6053) 对加湿器做**只读** GATT 探测
// 用法: node esphome-gatt.js [ip] [addrType=0] [readShortUuid=0004,0010]
'use strict';
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const ip = process.argv[2] || '192.168.3.34';
const ADDR_TYPE = Number(process.argv[3] || 0);
const READ_UUIDS = (process.argv[4] || '0004,0010').split(',').map(s => s.toLowerCase());
const TARGET = 0xffff7b021cf2n;

// ---------- protobuf ----------
function varint(n) { let b = BigInt(n); const out = []; while (b > 0x7fn) { out.push(Number((b & 0x7fn) | 0x80n)); b >>= 7n; } out.push(Number(b)); return Buffer.from(out); }
function key(f, w) { return varint((f << 3) | w); }
function f1s(f, s) { const d = Buffer.from(s, 'utf8'); return Buffer.concat([key(f, 2), varint(d.length), d]); }
function f1v(f, v) { return Buffer.concat([key(f, 0), varint(v)]); }
function f1b(f, d) { const b = Buffer.from(d); return Buffer.concat([key(f, 2), varint(b.length), b]); }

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
    else break;
  }
  return out;
}
function zig(x) { const n = Number(x); return (n >>> 1) ^ -(n & 1); }
function frame(type, payload) { const b = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || []); return Buffer.concat([Buffer.from([0x00]), varint(b.length), varint(type), b]); }

const log = [];
const L = (s) => { log.push(s); console.log(s); };
function save() { try { fs.writeFileSync(path.join(__dirname, 'esphome-gatt.log'), log.join('\n'), 'utf8'); } catch { } }

const sock = net.createConnection({ host: ip, port: 6053 });
let acc = Buffer.alloc(0);
let helloDone = false, connectSentAt = 0, connected = false, svcs = [], gotDone = false, readsLeft = 0;

const send = (type, payload) => sock.write(frame(type, payload));

sock.on('connect', () => {
  L('# TCP connected ' + ip + ':6053');
  send(1, Buffer.concat([f1s(1, 'ble-probe-gatt'), f1v(2, 1), f1v(3, 12)]));
});

sock.on('data', (d) => {
  acc = Buffer.concat([acc, d]);
  for (;;) {
    if (acc.length < 2) break;
    if (acc[0] !== 0x00) { L('# non-plaintext first byte ' + acc[0]); sock.destroy(); return; }
    let i = 1, size = 0, shift = 0, b;
    do { if (i >= acc.length) return; b = acc[i++]; size |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
    let shift2 = 0, type = 0, j = i;
    do { if (j >= acc.length) return; b = acc[j++]; type |= (b & 0x7f) << shift2; shift2 += 7; } while (b & 0x80);
    if (acc.length < j + size) return;
    const payload = acc.subarray(j, j + size);
    acc = acc.subarray(j + size);
    handle(type, payload);
  }
});

function handle(type, payload) {
  const f = decode(payload);
  if (type === 2 && !helloDone) {
    helloDone = true;
    L(`HELLO api=${(f.find(x => x.field === 1) || {}).v}.${(f.find(x => x.field === 2) || {}).v} server_info=${(f.find(x => x.field === 3) || { bytes: Buffer.alloc(0) }).bytes.toString()} name=${(f.find(x => x.field === 4) || { bytes: Buffer.alloc(0) }).bytes.toString()}`);
    connectSentAt = Date.now();
    const req = Buffer.concat([f1v(1, TARGET), f1v(2, 5), f1v(3, 1), f1v(4, ADDR_TYPE)]);
    send(68, req);
    L(`# CONNECT sent (CONNECT_V3_WITHOUT_CACHE=5, addrType=${ADDR_TYPE})`);
    return;
  }
  if (type === 7) { send(8, Buffer.alloc(0)); return; } // ping → pong
  if (type === 69) {
    const addr = (f.find(x => x.field === 1) || {}).v;
    const conn = (f.find(x => x.field === 2) || {}).v;
    const mtu = (f.find(x => x.field === 3) || {}).v;
    const err = f.find(x => x.field === 4);
    const e = err ? Number(err.v) : 0; // Int32=普通 varint（非 zigzag）：8 即 0x208
    if (conn && addr === TARGET) {
      connected = true;
      L(`CONNECTED address=${addr.toString(16)} mtu=${mtu} err=${e} elapsed=${Date.now() - connectSentAt}ms`);
      send(70, Buffer.concat([f1v(1, TARGET)]));
      L('# GetServices sent');
    } else if (addr === TARGET) {
      L(`# connection status: connected=${conn} mtu=${mtu} err=0x${(e >>> 0).toString(16)} elapsed=${Date.now() - connectSentAt}ms`);
    }
    return;
  }
  if (type === 71) {
    for (const it of f) {
      if (it.field !== 2 || it.wire !== 2) continue;
      const s = decode(it.bytes);
      const svc = { short: null, uuid: [], handle: null, chars: [] };
      for (const x of s) {
        if (x.field === 4) svc.short = Number(x.v);
        if (x.field === 1) svc.uuid.push(x.v);
        if (x.field === 2) svc.handle = Number(x.v);
        if (x.field === 3 && x.wire === 2) {
          const c = decode(x.bytes), ch = { short: null, uuid: [], handle: null, props: 0, descs: [] };
          for (const y of c) {
            if (y.field === 5) ch.short = Number(y.v);
            if (y.field === 1) ch.uuid.push(y.v);
            if (y.field === 2) ch.handle = Number(y.v);
            if (y.field === 3) ch.props = Number(y.v);
            if (y.field === 4 && y.wire === 2) {
              const dd = decode(y.bytes), de = { short: null, handle: null };
              for (const z of dd) { if (z.field === 3) de.short = Number(z.v); if (z.field === 2) de.handle = Number(z.v); }
              ch.descs.push(de);
            }
          }
          svc.chars.push(ch);
        }
      }
      svcs.push(svc);
    }
    return;
  }
  if (type === 72) { // done
    if (gotDone) return;
    gotDone = true;
    L(`\n=== services: ${svcs.length} ===`);
    for (const s of svcs) {
      L(`SVC handle=0x${(s.handle || 0).toString(16).padStart(4, '0')} short=0x${(s.short || 0).toString(16).padStart(4, '0')}`);
      for (const c of s.chars) {
        L(`    CHR handle=0x${(c.handle || 0).toString(16).padStart(4, '0')} short=0x${(c.short || 0).toString(16).padStart(4, '0')} props=0x${c.props.toString(16)}` +
          (c.descs.length ? ' descs=' + c.descs.map(d => `0x${(d.handle || 0).toString(16).padStart(4, '0')}(0x${(d.short || 0).toString(16).padStart(4, '0')})`).join(',') : ''));
      }
    }
    // 读目标 UUID
    const wanted = [];
    for (const s of svcs) for (const c of s.chars) {
      const short = c.short !== null ? c.short.toString(16).padStart(4, '0') : null;
      if (short && READ_UUIDS.includes(short)) wanted.push({ short, handle: c.handle });
    }
    if (wanted.length === 0) { L('\n# 没找到要读的 UUID，结束'); finish(); return; }
    readsLeft = wanted.length;
    for (const w of wanted) {
      L(`# READ 0x${w.short} → handle 0x${w.handle.toString(16).padStart(4, '0')}`);
      send(73, Buffer.concat([f1v(1, TARGET), f1v(2, w.handle)]));
    }
    return;
  }
  if (type === 74) {
    const handle = (f.find(x => x.field === 2) || {}).v;
    const data = (f.find(x => x.field === 3) || { bytes: Buffer.alloc(0) }).bytes;
    L(`READ_DATA handle=0x${Number(handle).toString(16).padStart(4, '0')} len=${data.length} hex=${data.toString('hex').toUpperCase()} ascii=${JSON.stringify(data.toString('latin1'))}`);
    readsLeft--;
    if (readsLeft <= 0) setTimeout(finish, 1200);
    return;
  }
  if (type === 82) {
    const handle = (f.find(x => x.field === 2) || {}).v;
    const err = f.find(x => x.field === 3);
    L(`GATT_ERROR handle=0x${Number(handle || 0).toString(16).padStart(4, '0')} err=0x${((err ? zig(err.v) : 0) >>> 0).toString(16)}`);
    readsLeft--;
    if (readsLeft <= 0) setTimeout(finish, 800);
    return;
  }
  if (type === 81 || type === 126) return; // connections-free / scanner-state
  L(`# msg type=${type} len=${payload.length}`);
}

function sendDisconnect() {
  try { send(68, Buffer.concat([f1v(1, TARGET), f1v(2, 1), f1v(3, 1), f1v(4, ADDR_TYPE)])); L('# DISCONNECT sent'); } catch { }
}
function finish() {
  L('\n# disconnected (client)');
  sendDisconnect();
  save();
  setTimeout(() => { try { sock.end(); } catch { } process.exit(0); }, 300);
}

setTimeout(() => {
  L('# TIMEOUT (overall) → 先发 DISCONNECT 再退出（避免 gateway btproxy 卡住）');
  sendDisconnect();
  save();
  setTimeout(() => { try { sock.end(); } catch { } process.exit(1); }, 400);
}, 60000);
sock.on('error', (e) => { L('# sock err ' + e.message); save(); process.exit(1); });
sock.on('close', () => { L('# socket closed'); save(); process.exit(0); });
