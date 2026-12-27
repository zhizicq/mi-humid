'use strict';
/** gw3-bridge 的单测：帧格式 / protobuf / MAC 转换 / handle 映射 / 行协议解析 */

const test = require('node:test');
const assert = require('node:assert');

const {
  encodeVarint,
  decodeVarint,
  encodeFrame,
  decodeFrame,
  pbFieldVarint,
  pbFieldBytes,
  pbFieldString,
  pbFieldBool,
  pbDecode,
  intOf,
  strOf,
  boolOf,
  bytesOf,
  zigzagDecode,
  macToInt,
  intToMac,
  parseService,
  shortUuidFromSplit,
} = require('../esphome-api.js');
const { parseLine, buildHandleMap } = require('../gw3-bridge.js');
const { defaultServices, encService } = require('./mock-esphome-server.js');

test('varint 往返（0 / 1 / 127 / 128 / 6053 / 48-bit MAC）', () => {
  for (const v of [0, 1, 127, 128, 300, 6053, 0xffffffffn, 0xffff7b021cf2n]) {
    const enc = encodeVarint(v);
    const [dec, next] = decodeVarint(enc, 0);
    assert.equal(BigInt(dec), BigInt(v), `roundtrip ${v}`);
    assert.equal(next, enc.length);
  }
});

test('varint 多字节编码符合 protobuf 规则（128 → 80 01）', () => {
  assert.equal(encodeVarint(128).toString('hex'), '8001');
  assert.equal(encodeVarint(1).toString('hex'), '01');
});

test('帧格式：0x00 | varint len(payload only) | varint type | payload（网关 gw3-btproxy 约定）', () => {
  const payload = Buffer.from('aabbcc', 'hex');
  const frame = encodeFrame(68, payload);
  assert.equal(frame[0], 0x00);
  assert.equal(frame[1], payload.length, 'len 只算 payload，不含 type（与 gateway/btproxy/proto.go frame() 一致）');
  assert.equal(frame[2], 68);
  const dec = decodeFrame(frame);
  assert.equal(dec.type, 68);
  assert.deepEqual(dec.payload, payload);
  assert.equal(dec.next, frame.length);
});

test('帧不完整 → decodeFrame 返回 null（等待更多字节）', () => {
  const frame = encodeFrame(2, Buffer.from('112233', 'hex'));
  assert.equal(decodeFrame(frame.subarray(0, 2)), null);
  assert.equal(decodeFrame(frame.subarray(0, frame.length - 1)), null);
});

test('0x01 前缀 → 明确报 ESPHOME_ENCRYPTED（Noise 加密）', () => {
  assert.throws(() => decodeFrame(Buffer.from([0x01, 0x02, 0x00, 0x00])), (e) => e.code === 'ESPHOME_ENCRYPTED');
});

test('pb 字段往返：string / bool / varint / bytes', () => {
  const msg = Buffer.concat([
    pbFieldString(2, 'gw3-btproxy'),
    pbFieldVarint(15, 0x1f),
    pbFieldBool(19, true),
    pbFieldBytes(3, Buffer.from('0102', 'hex')),
  ]);
  const f = pbDecode(msg);
  assert.equal(strOf(f, 2), 'gw3-btproxy');
  assert.equal(intOf(f, 15), 0x1f);
  assert.equal(boolOf(f, 19), true);
  assert.equal(bytesOf(f, 3).toString('hex'), '0102');
  assert.equal(boolOf(f, 99), false, '缺省 bool = false');
});

test('MAC ↔ uint64 往返', () => {
  const i = macToInt('FF:FF:7B:02:1C:F2');
  assert.equal(i, 0xffff7b021cf2n);
  assert.equal(intToMac(i), 'FF:FF:7B:02:1C:F2');
  assert.equal(intToMac(macToInt('00:11:22:33:44:55')), '00:11:22:33:44:55');
  assert.throws(() => macToInt('FF:FF'), (e) => e.code === 'ESPHOME_BAD_MAC');
});

test('zigzag 解码（sint32 rssi）', () => {
  assert.equal(zigzagDecode(115n), -58); // -58 → 115
  assert.equal(zigzagDecode(0n), 0);
  assert.equal(zigzagDecode(1n), -1);
  assert.equal(zigzagDecode(116n), 58);
});

test('parseService：短 UUID / handle / 特征 / CCCD 描述符', () => {
  const svc = encService({
    shortUuid: 0xfe95,
    handle: 0x000e,
    chars: [
      { shortUuid: 0x001a, handle: 0x0021, descriptorHandle: 0x0022, properties: 0x1a },
      { shortUuid: 0x001b, handle: 0x0024, descriptorHandle: 0x0025, properties: 0x1a },
    ],
  });
  const s = parseService(svc);
  assert.equal(s.shortUuid, 0xfe95);
  assert.equal(s.characteristics.length, 2);
  assert.equal(s.characteristics[0].shortUuid, 0x001a);
  assert.equal(s.characteristics[0].handle, 0x0021);
  assert.equal(s.characteristics[0].properties, 0x1a);
  assert.deepEqual(s.characteristics[0].descriptors, [{ shortUuid: 0x2902, handle: 0x0022 }]);
});

test('buildHandleMap：handle 与 gatt-map 一致时映射为恒等', () => {
  const services = defaultServices();
  const parsed = services.map((s) => {
    // 直接用对象喂 buildHandleMap（服务对象形状一致）
    return {
      shortUuid: s.shortUuid,
      handle: s.handle,
      characteristics: (s.chars || []).map((c) => ({
        shortUuid: c.shortUuid,
        handle: c.handle,
        properties: c.properties,
        descriptors: c.descriptorHandle !== undefined ? [{ shortUuid: 0x2902, handle: c.descriptorHandle }] : [],
      })),
    };
  });
  const map = buildHandleMap(parsed);
  assert.equal(map.ourToEsp.get(0x0010), 0x0010);
  assert.equal(map.ourToEsp.get(0x0015), 0x0015);
  assert.equal(map.ourToEsp.get(0x0021), 0x0021);
  assert.equal(map.ourToEsp.get(0x0024), 0x0024);
  assert.equal(map.ourToEsp.get(0x0022), 0x0022, 'CCCD 映射');
  assert.equal(map.ourToEsp.get(0x0025), 0x0025, 'CCCD 映射');
  assert.equal(map.espToOur.get(0x0024), 0x0024);
});

test('buildHandleMap：ESPHome 发现到不同 handle 时按映射换算（含 CCCD）', () => {
  const services = [
    {
      shortUuid: 0xfe95,
      handle: 0x000e,
      characteristics: [
        { shortUuid: 0x0004, handle: 0x0010, properties: 0x02, descriptors: [{ shortUuid: 0x2902, handle: 0x0011 }] },
        { shortUuid: 0x001a, handle: 0x0031, properties: 0x1a, descriptors: [{ shortUuid: 0x2902, handle: 0x0032 }] },
        { shortUuid: 0x001b, handle: 0x0034, properties: 0x1a, descriptors: [{ shortUuid: 0x2902, handle: 0x0035 }] },
      ],
    },
  ];
  const map = buildHandleMap(services);
  assert.equal(map.ourToEsp.get(0x0021), 0x0031);
  assert.equal(map.ourToEsp.get(0x0022), 0x0032);
  assert.equal(map.ourToEsp.get(0x0024), 0x0034);
  assert.equal(map.ourToEsp.get(0x0025), 0x0035);
  assert.equal(map.espToOur.get(0x0034), 0x0024);
  assert.equal(map.ourToEsp.get(0x0015), undefined, '未发现的特征不虚构映射');
});

test('parseLine：W / R / QUIT / 空行 / 非法', () => {
  assert.deepEqual(parseLine('W 0021 0100'), { cmd: 'W', handle: 0x21, data: Buffer.from('0100', 'hex') });
  assert.deepEqual(parseLine('W 0015 01 00'), { cmd: 'W', handle: 0x15, data: Buffer.from('0100', 'hex') }, '容忍字节间空格');
  assert.deepEqual(parseLine('R 0010'), { cmd: 'R', handle: 0x10 });
  assert.deepEqual(parseLine('quit'), { cmd: 'QUIT' });
  assert.equal(parseLine('   '), null);
  assert.equal(parseLine('W 0021 010').cmd, 'BAD', '奇数 hex → BAD');
  assert.equal(parseLine('XYZ').cmd, 'UNKNOWN');
});


test('shortUuidFromSplit：uuid[high, low] → 16-bit 短 UUID（标准 base UUID）', () => {
  // 0x001a 的 128-bit = 0000001a-0000-1000-8000-00805f9b34fb
  assert.equal(shortUuidFromSplit([0x0000001a00001000n, 0x800000805f9b34fbn]), 0x001a);
  assert.equal(shortUuidFromSplit([0x0000fe9500001000n, 0x800000805f9b34fbn]), 0xfe95);
  assert.equal(shortUuidFromSplit([0x1234567800009999n, 0x800000805f9b34fbn]), undefined, '非 base UUID 不瞎推');
  assert.equal(shortUuidFromSplit([0x1234567800001000n, 0x800000805f9b34fbn]), 0x12345678, '32-bit UUID 返回完整 32-bit');
  assert.equal(shortUuidFromSplit([]), undefined);
  assert.equal(shortUuidFromSplit([0x0000001a00001000n]), undefined, '缺 low 不推');
});

test('parseService：没有 short_uuid（旧固件）时用 uuid[high,low] 推导', () => {
  const { pbFieldVarint, pbFieldBytes } = require('../esphome-api.js');
  const char = Buffer.concat([
    pbFieldVarint(1, 0x0000001a00001000n),
    pbFieldVarint(1, 0x800000805f9b34fbn),
    pbFieldVarint(2, 0x0042),
    pbFieldVarint(3, 0x1a),
  ]);
  const svc = Buffer.concat([
    pbFieldVarint(1, 0x0000fe9500001000n),
    pbFieldVarint(1, 0x800000805f9b34fbn),
    pbFieldVarint(2, 0x000e),
    pbFieldBytes(3, char),
  ]);
  const s = parseService(svc);
  assert.equal(s.shortUuid, 0xfe95);
  assert.equal(s.characteristics[0].shortUuid, 0x001a);
  assert.equal(s.characteristics[0].handle, 0x0042);
  assert.equal(s.characteristics[0].properties, 0x1a);
});
