const fs = require('fs');
const crypto = require('crypto');
const { ccmDecrypt, ccmEncrypt, parsePlain, encodeProperty, buildOuter } = require('./codec.js');
const { deriveKeys } = require('./auth.js');

const TOK = JSON.parse(fs.readFileSync('G:/Downloads/ai/mi-humid/miio/tokens.json', 'utf8').replace(/^\uFEFF/, ''));
const token = Buffer.from((TOK.devices || []).find((d) => /szxzh\.humidifier/i.test(d.model || '')).token, 'hex');

const h = (s) => Buffer.from(String(s).replace(/[^0-9a-fA-F]/g, ''), 'hex');
const hex = (b) => b.toString('hex');

const lines = fs.readFileSync('G:/Downloads/ai/mi-humid/ble/frames-raw.txt', 'utf8').split(/\r?\n/);
const ev = [];
for (const ln of lines) {
  const m = /(\d+\.\d+)s\s+(SENT|RECV)\s+\S+\s+\S+\s+h=(0x[0-9a-fA-F]{4})\s+ATT\s+(\S+)\s+([0-9a-fA-F ]+)\s*$/.exec(ln);
  if (m) ev.push({ t: +m[1], dir: m[2], h: parseInt(m[3], 16), pdu: m[4], b: h(m[5]) });
}

const ss = [];
for (const e of ev) {
  if (e.dir === 'SENT' && e.h === 0x18 && e.b[0] === 1 && e.b[1] === 0 && e.b.length === 18) ss.push({ t: e.t, our: e.b.subarray(2, 18), dev: null });
  const c = ss[ss.length - 1];
  if (c && !c.dev && e.dir === 'RECV' && e.h === 0x18 && e.b.length === 20 && e.b[3] === 0x0d) c.dev = e.b.subarray(4, 20);
}

const targets = ev.filter((e) => e.dir === 'SENT' && e.h === 0x21 && e.pdu === 'WriteCommand' && e.b.length === 20);
const seen = new Set();
const out = [];
for (const f of targets) {
  const key = f.b.toString('hex');
  if (seen.has(key)) continue;
  seen.add(key);
  const s = ss.filter((x) => x.t <= f.t && x.dev).pop();
  if (!s) continue;
  out.push({ t: f.t, frame: key, our: s.our.toString('hex'), dev: s.dev.toString('hex') });
  const k = deriveKeys({ token, ourRandom: s.our, deviceRandom: s.dev });
  const seq = f.b.readUInt16LE(2);
  const plain = ccmDecrypt(f.b.subarray(4), k.appKey, k.appIv, seq);
  const p = parsePlain(plain);
  const mine = buildOuter('host->device', seq, ccmEncrypt(encodeProperty(p.props[0].piid, p.props[0].value, { counter: p.counter }), k.appKey, k.appIv, seq));
  console.log(`@${f.t}s seq=${seq} piid=4.${p.props[0].piid} val=${p.props[0].value} plainCtr=${p.counter} | 逐字节 ${mine.equals(f.b) ? '✔ 一致' : '✖ 不同'}`);
}
console.log('\n--- 可直接复用的两条向量（公开数据，无密钥）---');
for (const o of out) console.log(JSON.stringify(o));
