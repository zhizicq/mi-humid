const crypto = require('crypto');
const fs = require('fs');

const h = (s) => Buffer.from(String(s).replace(/[^0-9a-fA-F]/g, ''), 'hex');
const hex = (b) => b.toString('hex');

// ---- token ----
const tokFile = 'G:/Downloads/ai/mi-humid/miio/tokens.json';
const tok = JSON.parse(fs.readFileSync(tokFile, 'utf8').replace(/^\uFEFF/, ''));
const dev = (tok.devices || []).find((d) => /szxzh\.humidifier/i.test(d.model || ''));
const token = Buffer.from(dev.token, 'hex');

// ---- 本次会话（btsnoop_hci_9.log 第一段，22:44:08–09） ----
const our = h('F93CFCBAA9B6FC7BAB12132D6305E0E8');       // SENT h=0018  01 00 + 16B
const devRnd = h('5C849178B60333 69AA4FB3534E7BD8CF'.replace(/\s/g, '')); // RECV 00 00 02 0D + 16B
const remoteInfo = h('6074F2FFD2A348974E59EA2DA38925F46DB4481ED44318932E2AEDCD3484000D'); // RECV 00 00 02 0C + 32B
const ourCt = h('5522A7DF5FA63D596BB8CB1609B3A48E57E3130688 95F339CF81C4732CAC6D'.replace(/\s/g, '')); // SENT 01 00 + 32B

const salt = Buffer.concat([our, devRnd]);
const saltInv = Buffer.concat([devRnd, our]);
const okm = Buffer.from(crypto.hkdfSync('sha256', token, salt, 'mible-login-info', 64));
const devKey = okm.subarray(0, 16);
const appKey = okm.subarray(16, 32);
const devIv = okm.subarray(32, 36);
const appIv = okm.subarray(36, 40);

const hmac = (k, m) => crypto.createHmac('sha256', k).update(m).digest();

console.log('== 密钥派生校验 ==');
console.log('remoteInfo 计算 =', hex(hmac(devKey, saltInv)));
console.log('remoteInfo 抓到 =', hex(remoteInfo));
console.log('MATCH =', hex(hmac(devKey, saltInv)) === hex(remoteInfo));
console.log('我方 ct 计算   =', hex(hmac(appKey, salt)));
console.log('我方 ct 抓到   =', hex(ourCt));
console.log('MATCH =', hex(hmac(appKey, salt)) === hex(ourCt));

// ---- 解密工具 ----
function ccmDec(ct, tag, key, iv, counter) {
  const nonce = Buffer.alloc(12);
  iv.copy(nonce, 0);
  nonce.writeUInt32LE(counter >>> 0, 8);
  const d = crypto.createDecipheriv('aes-128-ccm', key, nonce, { authTagLength: 4 });
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

// ---- 业务写帧：01 00 00 00 | 19B ----
const bizW = h('01 00 00 00 3C 8C 97 40 2A 15 22 93 2E DF 71 BF 51 1A 45 28 B7 3F A9');
console.log('\n== 业务写帧（米家真实）= ' + bizW.length + ' 字节 ==');
console.log('hex =', hex(bizW));

function tryLayouts(frame, label) {
  const body = frame.subarray(4); // 01 00 00 00 之后
  const ctr = frame.readUInt16LE(2); // 头里 2-3 字节
  const layouts = [
    { name: 'ct=body[0..-4], tag=body[-4..]', ct: body.subarray(0, body.length - 4), tag: body.subarray(body.length - 4) },
    { name: 'ct=body[0..15], tag=body[15..19]', ct: body.subarray(0, 15), tag: body.subarray(15, 19) },
  ];
  const keys = [
    ['appKey/appIv', appKey, appIv],
    ['devKey/devIv', devKey, devIv],
  ];
  const out = [];
  for (const L of layouts) {
    for (const [kn, k, iv] of keys) {
      for (const c of [ctr, 0, 1, 2]) {
        try {
          const pt = ccmDec(L.ct, L.tag, k, iv, c);
          out.push({ layout: L.name, key: kn, counter: c, plain: hex(pt), len: pt.length });
        } catch (e) { /* 试下一个 */ }
      }
    }
  }
  console.log(`\n== ${label} 解密尝试 ==`);
  if (!out.length) console.log('（全部失败：tag 校验不过）');
  for (const o of out) console.log(`  ✔ ${o.layout} | ${o.key} | counter=${o.counter} | plain(${o.len}B)=${o.plain}`);
  return out;
}

const okW = tryLayouts(bizW, '业务写');

// ---- 设备下行推送：00 00 02 00 seq 00 | ... ----
const notifs = [
  '00 00 02 00 01 00 29 AB FA 3F 12 FF D4 0E 48 5F 73 AF 6C CE B5 93 1F 51 3F 46 45 44 F7 EC 83 E5 94 26 D2 33 C0 C6 AD F2 35 C1 31 FF 63 F5 DD 3E CB C2 CA 07 7E 3F 56 11 9F 07 2C E1 F2 D8 22 9C BC',
  '00 00 02 00 03 00 DC FC 0E 6A 48 F8 EA 4D 6E 69 EC 05 24 B7 AF A9 71 C3 BA 33 E2 2D B8 FD 40 E3 62 F5 B5 06 B3 46 C8 FA 16 C9 A5 F8 1B 00 61 4C 31 37 EC DF 0E 69 67 03 0C BB 9F 81 DD 57 8C DC 9E',
].map((s) => h(s));

console.log('\n== 设备下行推送解密（devKey/devIv，counter=帧头 seq）==');
for (const f of notifs) {
  const seq = f.readUInt16LE(4);
  const body = f.subarray(6);
  const ct = body.subarray(0, body.length - 4);
  const tag = body.subarray(body.length - 4);
  try {
    const pt = ccmDec(ct, tag, devKey, devIv, seq);
    console.log(`  seq=${seq} 帧${f.length}B → 明文${pt.length}B = ${hex(pt)}`);
    // TLV
    const count = pt.readUInt8(5);
    let off = 6;
    const recs = [];
    for (let i = 0; i < count && off + 5 <= pt.length; i++) {
      const siid = pt.readUInt8(off), piid = pt.readUInt8(off + 1), len = pt.readUInt8(off + 3), type = pt.readUInt8(off + 4);
      const val = pt.subarray(off + 5, off + 5 + len);
      off += 5 + len;
      recs.push(`4.${piid}=${len === 1 ? val[0] : len === 2 ? val.readUInt16LE(0) : hex(val)}(t=0x${type.toString(16)})`);
    }
    console.log('      count=' + count + ' | ' + recs.join(' '));
  } catch (e) {
    console.log(`  seq=${seq} 解密失败：${e.message}`);
  }
}
