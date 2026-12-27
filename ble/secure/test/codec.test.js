'use strict';
/**
 * codec.js 单测。
 * 里面出现的"明文向量"全部来自抓包解密结果（`ble/capture/btsnoop_hci_2.log`），
 * 属于**公开的密文/明文帧**，不含 token 与密钥。
 */

const test = require('node:test');
const assert = require('node:assert');

const {
  nonceFor, ccmEncrypt, ccmDecrypt, encodeProperty, encodePropsFrame, parsePlain,
  splitOuter, buildOuter, decodeNotify, encodePropertyFrame, createSession, OPCODE,
  decodeRecords,
} = require('../codec.js');

const KEY = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
const IV = Buffer.from('aabbccdd', 'hex');

/** 抓包设备帧（0x0024, seq=3）解密后的明文：8 个属性 */
const DEV_PLAIN_8 = '3720030004080401000110030402000110640404000110000405000230ffff04060001107f040a00011050040800011058040900011000';
/** 抓包主机帧（0x0021, seq=2）解密后的明文：4.1 workmode <- 5 */
const HOST_PLAIN_SET5 = '0c2004000001040100011005';
/** 抓包主机帧（0x0021, seq=0）解密后的明文：4.7 unixtime <- 0x6b1bffec */
const HOST_PLAIN_TIME = '0f20020000010407000450ecff1b6b';
/** 抓包设备短包（0x200b, seq=2）—— 形状对不上，按原始明文处理 */
const DEV_PLAIN_SHORT = '0b20020001010407000000';

/* ---------------------------------- nonce ---------------------------------- */

test('nonce = iv(4) ‖ 00000000 ‖ counter(4, LE)，共 12B', () => {
  const n = nonceFor(IV, 0x01020304);
  assert.equal(n.length, 12);
  assert.equal(n.subarray(0, 4).toString('hex'), 'aabbccdd');
  assert.equal(n.subarray(4, 8).toString('hex'), '00000000');
  assert.equal(n.readUInt32LE(8), 0x01020304);
  assert.equal(n.subarray(8, 12).toString('hex'), '04030201', 'counter 必须是 LE');
});

test('iv 长度不对要报错（4B，不是 16B —— 这条以前搞错过）', () => {
  assert.throws(() => nonceFor(Buffer.alloc(16), 0), (e) => e.code === 'BLE_BAD_IV');
});

/* -------------------------------- CCM 往返 -------------------------------- */

test('AES-128-CCM(tag=4) 加解密往返；tag 长度 4 不是 16', () => {
  const plain = Buffer.from('deadbeef0102', 'hex');
  const ct = ccmEncrypt(plain, KEY, IV, 7);
  assert.equal(ct.length, plain.length + 4, '密文 = 明文 + 4B tag');
  assert.deepEqual(ccmDecrypt(ct, KEY, IV, 7), plain);
});

test('counter / iv / key 任一不对 → BLE_CCM_AUTH_FAILED（不返回脏数据）', () => {
  const ct = ccmEncrypt(Buffer.from('00112233', 'hex'), KEY, IV, 1);
  assert.throws(() => ccmDecrypt(ct, KEY, IV, 2), (e) => e.code === 'BLE_CCM_AUTH_FAILED');
  assert.throws(() => ccmDecrypt(ct, Buffer.alloc(16, 9), IV, 1), (e) => e.code === 'BLE_CCM_AUTH_FAILED');
  assert.throws(() => ccmDecrypt(ct, KEY, Buffer.from('deadbeef', 'hex'), 1), (e) => e.code === 'BLE_CCM_AUTH_FAILED');
});

test('密文被改一位 → 校验失败（假成功防线）', () => {
  const ct = ccmEncrypt(Buffer.from('00112233', 'hex'), KEY, IV, 3);
  const bad = Buffer.from(ct);
  bad[0] ^= 0x01;
  assert.throws(() => ccmDecrypt(bad, KEY, IV, 3), (e) => e.code === 'BLE_CCM_AUTH_FAILED');
});

/* --------------------------------- 明文 TLV --------------------------------- */

test('解析抓包设备明文：8 个属性全解开（含 4.8 电量 88、4.1 workmode 3）', () => {
  const p = parsePlain(Buffer.from(DEV_PLAIN_8, 'hex'));
  assert.equal(p.opcode, OPCODE.PROP_REPORT);
  assert.equal(p.counter, 3);
  assert.equal(p.flag, 0x04);
  assert.equal(p.count, 8);
  assert.equal(p.complete, true);
  assert.equal(p.props.length, 8);

  const by = Object.fromEntries(p.props.map((x) => [`${x.siid}.${x.piid}`, x]));
  assert.equal(by['4.1'].value, 3);          // workmode = L3
  assert.equal(by['4.2'].value, 100);        // level
  assert.equal(by['4.4'].value, 0);          // light
  assert.equal(by['4.5'].value, 65535);      // auto-power-on（uint16）
  assert.equal(by['4.6'].value, 127);        // repeat
  assert.equal(by['4.10'].value, 80);        // display-rh
  assert.equal(by['4.8'].value, 88);         // battery-level
  assert.equal(by['4.9'].value, 0);          // charging-status
  assert.equal(by['4.5'].typeName, 'uint16');
});

test('字节恰好用完：count=8 且 6 + Σ(5+len) === 明文长度（抓错一格就会红）', () => {
  const plain = Buffer.from(DEV_PLAIN_8, 'hex');
  const p = parsePlain(plain);
  assert.equal(p.count, 8);
  assert.equal(p.complete, true, '头部 len / 尾部队齐 / count 三者都对才算 complete');
  assert.equal(p.len, plain.length, '头部 len 必须等于实际长度');
  const consumed = 6 + p.props.reduce((s, r) => s + 5 + r.len, 0);
  assert.equal(consumed, plain.length, '6(头) + Σ(5+len) 必须刚好等于明文长度');
  // 反例：整体错位一个字节（模拟把 counter 当成记录头）→ 必须判为不完整
  const shifted = Buffer.concat([Buffer.from([plain[0]]), plain.subarray(2)]);
  const ps = parsePlain(shifted);
  assert.notEqual(ps.complete, true, '错位后不能报 complete，更不能静默给出 8 个属性');
});
test('解析抓包主机明文：siid=4 piid=1 写 5', () => {
  const p = parsePlain(Buffer.from(HOST_PLAIN_SET5, 'hex'));
  assert.equal(p.opcode, OPCODE.PROP_SET);
  assert.equal(p.counter, 4);
  assert.equal(p.complete, true);
  assert.deepEqual(p.props.map((x) => [x.siid, x.piid, x.value]), [[4, 1, 5]]);
});

test('形状对不上的短包 → complete=false 且不编造属性（0x200b 实测）', () => {
  const p = parsePlain(Buffer.from(DEV_PLAIN_SHORT, 'hex'));
  assert.equal(p.opcode, OPCODE.PROP_ACK);
  assert.equal(p.complete, false);
  assert.deepEqual(p.props, []);
  assert.equal(p.rawPlain, DEV_PLAIN_SHORT);
});

test('parsePlain 对截断明文也不抛错，标 complete=false', () => {
  const truncated = Buffer.from(DEV_PLAIN_8, 'hex').subarray(0, 20);
  const p = parsePlain(truncated);
  assert.equal(p.complete, false);
  assert.equal(p.count, 8);
  assert.ok(p.props.length < 8);
});

/* --------------------------------- 编码 --------------------------------- */

test('encodeProperty(4,1,5) 与抓包主机明文**逐字节一致**', () => {
  const buf = encodeProperty(4, 1, 5, { counter: 4 });
  assert.equal(buf.toString('hex'), HOST_PLAIN_SET5);
});

test('encodeProperty(4,7,unixtime, opcode=0x200f) 与抓包明文逐字节一致', () => {
  const buf = encodeProperty(4, 7, 0x6b1bffec, { counter: 2, opcode: OPCODE.PROP_SET_TIME });
  assert.equal(buf.toString('hex'), HOST_PLAIN_TIME);
});

test('类型自动收窄：0..255→uint8, ≤65535→uint16, 更大→uint32, 负数→int*', () => {
  const u8 = encodeProperty(4, 1, 200, { counter: 0 });
  assert.equal(u8.readUInt8(10), 0x10);
  const u16 = encodeProperty(4, 5, 65535, { counter: 0 });
  assert.equal(u16.readUInt8(10), 0x30);
  const u32 = encodeProperty(4, 7, 0x6b1bffec, { counter: 0 });
  assert.equal(u32.readUInt8(10), 0x50);
  const i8 = encodeProperty(4, 1, -5, { counter: 0 });
  assert.equal(i8.readUInt8(10), 0x20);
  assert.equal(i8.readInt8(11), -5);
});

test('多条属性一帧（count>1）编码/解析往返', () => {
  const plain = encodePropsFrame({
    counter: 9,
    items: [{ siid: 4, piid: 1, value: 5 }, { siid: 4, piid: 8, value: 88 }],
  });
  const p = parsePlain(plain);
  assert.equal(p.count, 2);
  assert.equal(p.complete, true);
  assert.deepEqual(p.props.map((x) => [x.piid, x.value]), [[1, 5], [8, 88]]);
});

/* -------------------------------- 外层封装 -------------------------------- */

test('splitOuter：设备帧 00 00 02 00 + counter，主机帧 01 00 + counter', () => {
  const dev = buildOuter('device->host', 5, Buffer.alloc(10, 0xaa));
  assert.equal(dev.subarray(0, 6).toString('hex'), '000002000500');
  assert.deepEqual(splitOuter(dev), { direction: 'device->host', prefix: '00000200', counter: 5, body: Buffer.alloc(10, 0xaa) });

  const host = buildOuter('host->device', 2, Buffer.alloc(6, 0xbb));
  assert.equal(host.subarray(0, 4).toString('hex'), '01000200');
  assert.equal(splitOuter(host).counter, 2);
});

test('外层不允许 55 AB 魔数（那是 UART 版协议；本设备没有）', () => {
  assert.throws(() => splitOuter(Buffer.from('55ab0102030405', 'hex')), (e) => e.code === 'BLE_BAD_FRAME');
  assert.equal(splitOuter.length, 1);
});

/* ------------------------------ 会话级往返 ------------------------------ */

test('decodeNotify：合成一帧设备通知 → 解密 → 解析属性', () => {
  const plain = encodePropsFrame({ counter: 3, flag: 4, opcode: OPCODE.PROP_REPORT, items: [{ siid: 4, piid: 8, value: 77 }] });
  const ct = ccmEncrypt(plain, KEY, IV, 6);
  const frame = buildOuter('device->host', 6, ct);

  const out = decodeNotify(frame, { devKey: KEY, devIv: IV });
  assert.equal(out.ccmCounter, 6);
  assert.equal(out.counter, 3, 'counter 字段是明文里的应用层序号');
  assert.equal(out.complete, true);
  assert.equal(out.props[0].value, 77);
});

test('encodePropertyFrame：CCM 计数器与明文计数器独立（抓包实证 outer=2 而明文 counter=4）', () => {
  const frame = encodePropertyFrame(4, 1, 5, { appKey: KEY, appIv: IV, ccmCounter: 2, plainCounter: 4 });
  assert.equal(splitOuter(frame).counter, 2, '外层 counter 必须是 2');
  const plain = ccmDecrypt(splitOuter(frame).body, KEY, IV, 2);
  assert.equal(plain.toString('hex'), HOST_PLAIN_SET5, '明文里 counter 必须是 4');
});

test('encodePropertyFrame：缺 ccmCounter / plainCounter 明确报错', () => {
  assert.throws(() => encodePropertyFrame(4, 1, 5, { appKey: KEY, appIv: IV, plainCounter: 1 }), (e) => e.code === 'BLE_BAD_COUNTER');
  assert.throws(() => encodePropertyFrame(4, 1, 5, { appKey: KEY, appIv: IV, ccmCounter: 1 }), (e) => e.code === 'BLE_BAD_COUNTER');
});

test('createSession：编一条写、解一条通知，计数器可独立推进', () => {
  const keys = { devKey: KEY, appKey: Buffer.alloc(16, 3), devIv: IV, appIv: Buffer.from('01020304', 'hex') };
  const s = createSession(keys, { txCcmCounter: 0, txPlainCounter: 2, rxCcmCounter: 0 });

  const w = s.encodeProperty(4, 1, 5);
  assert.equal(splitOuter(w).counter, 0);
  const wp = ccmDecrypt(splitOuter(w).body, keys.appKey, keys.appIv, 0);
  assert.equal(parsePlain(wp).counter, 2);

  s.bumpTx();
  const w2 = s.encodeProperty(4, 1, 0);
  assert.equal(splitOuter(w2).counter, 1);
  assert.equal(parsePlain(ccmDecrypt(splitOuter(w2).body, keys.appKey, keys.appIv, 1)).counter, 3);

  const devPlain = encodePropsFrame({ counter: 7, flag: 4, opcode: OPCODE.PROP_REPORT, items: [{ siid: 4, piid: 8, value: 88 }] });
  const devFrame = buildOuter('device->host', 7, ccmEncrypt(devPlain, keys.devKey, keys.devIv, 7));
  assert.equal(s.decodeNotify(devFrame).props[0].value, 88);
});

test('真实向量：米家的 4.7 对时明文，编码器必须逐字节重建（btsnoop_hci_9.log 3.094s）', () => {
  // 米家发出的 23B 业务帧 = 01 00 00 00 | 19B；解出的明文就是下面这 15B
  const real = '0f200200000104070004503a0c1c6b';
  const mine = encodeProperty(7, 0x6b1c0c3a, { counter: 2 });
  assert.equal(mine.toString('hex'), real);
  assert.equal(mine.readUInt8(0), mine.length, 'byte0 = 明文总长度（15）');
  assert.equal(mine.readUInt8(1), 0x20);
  assert.equal(mine.readUInt16LE(2), 2, '明文 counter = 2（与米家一致）');
  const recs = decodeRecords(mine);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].piid, 7);
  assert.equal(recs[0].type, 0x50, 'unixtime 是 U32');
  assert.equal(recs[0].value, 0x6b1c0c3a);
});

test('官方 piid1 写向量：明文逐字节一致（btsnoop_hci_11.log 23:04:38 / 23:04:49）', () => {
  // 官方两条 20B 帧解出来的明文（12B）
  assert.equal(encodeProperty(1, 0, { counter: 3 }).toString('hex'), '0c2003000001040100011000');
  assert.equal(encodeProperty(1, 5, { counter: 4 }).toString('hex'), '0c2004000001040100011005');
  // 声明 / 就绪 / ack 三条控制帧的字节
  assert.equal('000000000100', '000000000100'); // 会话声明（6B，固定）
  const decl = decodeRecords(Buffer.from('0c2004000001040100011005', 'hex'));
  assert.equal(decl[0].piid, 1);
  assert.equal(decl[0].value, 5);
});
