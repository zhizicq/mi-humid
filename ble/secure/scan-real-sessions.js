const crypto = require('crypto');
const fs = require('fs');

const h = (s) => Buffer.from(String(s).replace(/[^0-9a-fA-F]/g, ''), 'hex');
const hex = (b) => b.toString('hex');

const tok = JSON.parse(fs.readFileSync('G:/Downloads/ai/mi-humid/miio/tokens.json', 'utf8').replace(/^\uFEFF/, ''));
const dev = (tok.devices || []).find((d) => /szxzh\.humidifier/i.test(d.model || ''));
const token = Buffer.from(dev.token, 'hex');

// 从 frames-raw.txt 里按会话提取：每个 SENT h=0018 01 00 <16B> 开启一个会话
const lines = fs.readFileSync('G:/Downloads/ai/mi-humid/ble/frames-raw.txt', 'utf8').split(/\r?\n/);
const events = [];
for (const ln of lines) {
  const m = /(\d+\.\d+)s\s+(SENT|RECV)\s+\S+\s+\S+\s+h=(0x[0-9a-fA-F]{4})\s+ATT\s+(\S+)\s+([0-9a-fA-F ]+)\s*$/.exec(ln);
  if (m) events.push({ t: Number(m[1]), dir: m[2], handle: parseInt(m[3], 16), pdu: m[4], bytes: h(m[5]) });
}

// 切会话
const sessions = [];
let cur = null;
for (const e of events) {
  if (e.dir === 'SENT' && e.handle === 0x0018 && e.bytes[0] === 0x01 && e.bytes[1] === 0x00 && e.bytes.length === 18) {
    cur = { our: e.bytes.subarray(2, 18), devRnd: null, t0: e.t, events: [] };
    sessions.push(cur);
  }
  if (!cur) continue;
  cur.events.push(e);
  if (e.dir === 'RECV' && e.handle === 0x0018 && e.bytes.length === 20 && e.bytes[0] === 0 && e.bytes[2] === 0x02 && e.bytes[3] === 0x0d) {
    cur.devRnd = e.bytes.subarray(4, 20);
  }
}
console.log(`会话数 = ${sessions.length}`);

function keysOf(s) {
  const salt = Buffer.concat([s.our, s.devRnd]);
  const okm = Buffer.from(crypto.hkdfSync('sha256', token, salt, 'mible-login-info', 64));
  return { devKey: okm.subarray(0, 16), appKey: okm.subarray(16, 32), devIv: okm.subarray(32, 36), appIv: okm.subarray(36, 40) };
}

function dec(ct, tag, key, iv, counter) {
  const nonce = Buffer.alloc(12);
  iv.copy(nonce, 0);
  nonce.writeUInt32LE(counter >>> 0, 8);
  const d = crypto.createDecipheriv('aes-128-ccm', key, nonce, { authTagLength: 4 });
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

function tlv(pt) {
  const count = pt.readUInt8(5);
  let off = 6;
  const out = [];
  for (let i = 0; i < count && off + 5 <= pt.length; i++) {
    const piid = pt.readUInt8(off + 1);
    const len = pt.readUInt8(off + 3);
    const type = pt.readUInt8(off + 4);
    const val = pt.subarray(off + 5, off + 5 + len);
    off += 5 + len;
    out.push(`4.${piid}=${len === 1 ? val[0] : len === 2 ? val.readUInt16LE(0) : '0x' + hex(val)}(t=0x${type.toString(16)},${len}B)`);
  }
  return `len=${pt[0]} ctr=${pt.readUInt16LE(2)} flag=${pt[4]} count=${count} | ` + out.join(' ');
}

sessions.forEach((s, i) => {
  if (!s.devRnd) { console.log(`\n--- 会话 ${i + 1} @${s.t0}s: 缺设备随机数，跳过 ---`); return; }
  const k = keysOf(s);
  console.log(`\n===== 会话 ${i + 1} @${s.t0}s =====`);
  let upCtr = 0;
  let downSeen = [];
  for (const e of s.events) {
    if (e.handle === 0x0021 && e.dir === 'SENT') {
      const b = e.bytes;
      if (b.length === 8) { console.log(`  ${e.t}s  W 0021 声明 ${hex(b)}`); continue; }
      if (b.length === 6) { console.log(`  ${e.t}s  W 0021 其它 ${hex(b)}`); continue; }
      const ctr = b.readUInt16LE(2);
      const body = b.subarray(4);
      const ct = body.subarray(0, body.length - 4);
      const tag = body.subarray(body.length - 4);
      let plain = null;
      for (const c of [ctr, upCtr, 0, 1, 2, 3]) {
        try { plain = dec(ct, tag, k.appKey, k.appIv, c); upCtrUsed = c; break; } catch (_) { /* next */ }
      }
      console.log(`  ${e.t}s  W 0021 ${b.length}B hdr=${hex(b.subarray(0, 4))} ctrHdr=${ctr}` + (plain ? `\n         → 明文 ${hex(plain)}\n         → ${tlv(plain)}` : '\n         → 解密失败'));
    }
    if (e.handle === 0x0021 && e.dir === 'RECV') console.log(`  ${e.t}s  N 0021 ${hex(e.bytes)}`);
    if (e.handle === 0x0024 && e.dir === 'RECV' && e.bytes.length > 10) {
      const seq = e.bytes.readUInt16LE(4);
      const body = e.bytes.subarray(6);
      const ct = body.subarray(0, body.length - 4);
      const tag = body.subarray(body.length - 4);
      try {
        const pt = dec(ct, tag, k.devKey, k.devIv, seq);
        downSeen.push(seq);
        console.log(`  ${e.t}s  N 0024 seq=${seq} ${e.bytes.length}B → ${tlv(pt)}`);
      } catch (err) { console.log(`  ${e.t}s  N 0024 seq=${seq} 解密失败`); }
    }
  }
});
