'use strict';
/**
 * ble-env（MiBeacon v5 广播解析 / AES-128-CCM 解密）单测
 *
 * 真实向量来自 ble-probe 在网关 btproxy 上抓的 sensor-advs.txt（A4:C1:38:1A:C5:73）。
 * bindkey 不写进测试文件：从 miio/tokens.json 运行时读取（没有则 real 向量测试 skip）。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const {
  parseAdStructures,
  extractFe95ServiceData,
  parseMiBeaconFrame,
  decodeObjects,
  decodeMiBeacon,
  decodeAdvData,
} = require('../gateway/ble-env.js');

function loadRealBindkey() {
  try {
    const p = path.join(__dirname, '..', 'miio', 'tokens.json');
    if (!fs.existsSync(p)) return null;
    const j = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    const list = j.devices || j.list || [];
    const d = list.find((x) => /miaomiaoce\.sensor_ht/i.test(String(x.model || '')));
    if (!d || !d.beaconkey) return null;
    const bk = String(d.beaconkey).replace(/[^0-9a-fA-F]/g, '');
    return bk.length === 32 ? Buffer.from(bk, 'hex') : null;
  } catch (_) {
    return null;
  }
}
const REAL_KEY = loadRealBindkey();

// 实抓：加湿器（未加密、无 object）
const ADV_HUMIDIFIER = '0201060e1695fe1059c17800f21c027bffff';
// 实抓：温湿度计（加密 v5，3 个 frame_counter）
const ADV_SENSOR_P = '0201061a1695fe58585b059873c51a38c1a4d6f5127c5ffc0000ef8075b7'; // cnt 0x98 → humidity 52.9
const ADV_SENSOR_T = '0201061a1695fe58585b059973c51a38c1a4044fe9e80ffc0000a70030d8'; // cnt 0x99 → temperature 21.2
const ADV_SENSOR_P2 = '0201061a1695fe58585b059a73c51a38c1a428036adc85fc000000203384'; // cnt 0x9a → humidity 52.0

test('parseAdStructures / extractFe95ServiceData：从加湿器广播里取出 FE95 service data', () => {
  const adv = Buffer.from(ADV_HUMIDIFIER, 'hex');
  const ads = parseAdStructures(adv);
  assert.equal(ads.length, 2, 'flags + FE95 service data');
  assert.equal(ads[0].type, 0x01);
  const sd = extractFe95ServiceData(adv);
  assert.ok(sd, '应能找到 0xFE95 service data');
  assert.equal(sd.toString('hex'), '1059c17800f21c027bffff');
});

test('parseMiBeaconFrame：加湿器 adv = v5 未加密 无 object，MAC-in-payload 与广播地址一致', () => {
  const sd = extractFe95ServiceData(Buffer.from(ADV_HUMIDIFIER, 'hex'));
  const r = parseMiBeaconFrame(sd);
  assert.equal(r.ok, true);
  const f = r.frame;
  assert.equal(f.version, 5);
  assert.equal(f.isEncrypted, 0);
  assert.equal(f.hasMac, 1);
  assert.equal(f.hasObject, 0);
  assert.equal(f.productId, 0x78c1);
  assert.equal(f.counter, 0);
  assert.equal(f.macInPayload.toString('hex'), 'ffff7b021cf2', 'payload 里的 MAC 反转回来 = FF:FF:7B:02:1C:F2');
  assert.equal(f.offset, 11);
});

test('加湿器广播：无 object → decodeMiBeacon 明确返回 no_object（不崩）', () => {
  const r = decodeAdvData({ advData: Buffer.from(ADV_HUMIDIFIER, 'hex'), sourceMac: 'FF:FF:7B:02:1C:F2' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_object');
});

test('温湿度计广播头：v5 加密，MAC=1，Object=1，Capability=0，product_id=0x055B，counter=0x98', () => {
  const sd = extractFe95ServiceData(Buffer.from(ADV_SENSOR_P, 'hex'));
  const r = parseMiBeaconFrame(sd);
  assert.equal(r.ok, true);
  const f = r.frame;
  assert.equal(f.frameControl, 0x5858);
  assert.equal(f.version, 5);
  assert.equal(f.isEncrypted, 1);
  assert.equal(f.hasMac, 1);
  assert.equal(f.hasCapability, 0);
  assert.equal(f.hasObject, 1);
  assert.equal(f.mesh, 0);
  assert.equal(f.productId, 0x055b);
  assert.equal(f.counter, 0x98);
  assert.equal(f.macInPayload.toString('hex'), 'a4c1381ac573');
  assert.equal(f.offset, 11);
});

test('真实向量 ①（需要 tokens.json 的 bindkey）：湿度 52.9%', { skip: !REAL_KEY }, () => {
  const r = decodeAdvData({ advData: Buffer.from(ADV_SENSOR_P, 'hex'), sourceMac: 'A4:C1:38:1A:C5:73', bindkey: REAL_KEY });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.encrypted, true);
  assert.equal(r.plaintext.toString('hex'), '0610021102');
  assert.equal(r.values.humidity, 52.9);
  assert.equal(r.frame.counter, 0x98);
  assert.equal(r.objects.length, 1);
  assert.equal(r.objects[0].id, 0x1006);
});

test('真实向量 ②（需要 bindkey）：温度 21.2℃', { skip: !REAL_KEY }, () => {
  const r = decodeAdvData({ advData: Buffer.from(ADV_SENSOR_T, 'hex'), sourceMac: 'A4:C1:38:1A:C5:73', bindkey: REAL_KEY });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.values.temperature, 21.2);
  assert.equal(r.plaintext.toString('hex'), '041002d400');
  assert.equal(r.frame.counter, 0x99);
});

test('真实向量 ③（需要 bindkey）：湿度 52.0%', { skip: !REAL_KEY }, () => {
  const r = decodeAdvData({ advData: Buffer.from(ADV_SENSOR_P2, 'hex'), sourceMac: 'A4:C1:38:1A:C5:73', bindkey: REAL_KEY });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.values.humidity, 52.0);
  assert.equal(r.frame.counter, 0x9a);
});

test('错 bindkey → 必须失败（decrypt_failed），不能静默返回 null/空', () => {
  const good = REAL_KEY || Buffer.alloc(16, 0x11);
  const bad = Buffer.from(good);
  bad[0] ^= 0xff;
  const r = decodeAdvData({ advData: Buffer.from(ADV_SENSOR_T, 'hex'), sourceMac: 'A4:C1:38:1A:C5:73', bindkey: bad });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'decrypt_failed');
  assert.ok(r.detail, '要带 error 详情，便于排查');
});

test('无 bindkey → no_bindkey_or_bad_length（明确原因）', () => {
  const r = decodeAdvData({ advData: Buffer.from(ADV_SENSOR_T, 'hex'), sourceMac: 'A4:C1:38:1A:C5:73' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_bindkey_or_bad_length');
});

test('sourceMac 与 payload 里的 MAC 不一致 → mac_mismatch', () => {
  const key = REAL_KEY || Buffer.alloc(16, 0x22);
  const r = decodeAdvData({ advData: Buffer.from(ADV_SENSOR_T, 'hex'), sourceMac: 'A4:C1:38:1A:C5:74', bindkey: key });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'mac_mismatch');
});

test('decodeObjects：负温度（int16 LE）、湿度、电池+电压、低电量、未知 object', () => {
  const tlv = Buffer.concat([
    Buffer.from([0x04, 0x10, 2, 0xc9, 0xff]), // 0x1004 = -55 → -5.5℃
    Buffer.from([0x06, 0x10, 2, 0x91, 0x01]), // 0x1006 = 401 → 40.1%
    Buffer.from([0x0a, 0x10, 1, 87]), // 0x100A battery 87%
    Buffer.from([0x01, 0x4a, 1, 0]), // 0x4A01 low battery false
    Buffer.from([0x34, 0x12, 1, 0x7f]), // unknown 0x1234
  ]);
  const r = decodeObjects(tlv);
  assert.equal(r.values.temperature, -5.5);
  assert.equal(r.values.humidity, 40.1);
  assert.equal(r.values.battery, 87);
  assert.equal(r.values.voltage, Math.round((2.2 + 0.9 * 0.87) * 100) / 100);
  assert.equal(r.values.lowBattery, false);
  assert.equal(r.objects.length, 5);
  assert.equal(r.objects[4].kind, 'unknown');
  assert.equal(r.truncated, false);
});

test('TLV 截断 → truncated=true 且已解出的 object 仍保留', () => {
  const tlv = Buffer.from([0x04, 0x10, 2, 0xd4, 0x00, 0x06, 0x10, 2, 0x11]); // 第二个 TLV 少 1 字节
  const r = decodeObjects(tlv);
  assert.equal(r.values.temperature, 21.2);
  assert.equal(r.truncated, true);
});

test('整条 adv 不是 FE95 → no_fe95_service_data', () => {
  const r = decodeAdvData({ advData: Buffer.from('020106050954657374', 'hex'), sourceMac: '11:22:33:44:55:66' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_fe95_service_data');
});

test('parseMiBeaconFrame：太短 / 空 → 明确错误', () => {
  assert.equal(parseMiBeaconFrame(Buffer.alloc(0)).ok, false);
  assert.equal(parseMiBeaconFrame(Buffer.from('5858', 'hex')).reason, 'too_short');
  assert.equal(parseAdStructures(Buffer.from('0203ff', 'hex')).length >= 0, true);
});
