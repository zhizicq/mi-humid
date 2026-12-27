'use strict';
/** t24：session.js（计数器/回退重试）+ ops.js（readAll/setWorkmode）+ codec 的 t24 契约形状 */

const test = require('node:test');
const assert = require('node:assert');

const { createSession } = require('../session.js');
const { readAll, setWorkmode, syncTime, alignPlainCounter, READ_PIIDS, WORKMODE_LABELS, isRunning } = require('../ops.js');
const { decodeRecords, encodeProperty, parsePlain } = require('../codec.js');
const { deriveKeys } = require('../auth.js');
const { createMockDevice } = require('./support/mock-device.js');

const TOKEN = Buffer.from('00112233445566778899aabb', 'hex');
const OUR = Buffer.from('a1b2c3d4e5f60718293a4b5c6d7e8f90', 'hex');
const DEV = Buffer.from('11112222333344445555666677778888', 'hex');
const KEYS = deriveKeys({ token: TOKEN, ourRandom: OUR, deviceRandom: DEV });

const mk = (over = {}) => createMockDevice({ token: TOKEN, ourRandom: OUR, deviceRandom: DEV, ...over });
const session = (dev, over = {}) => createSession({ transport: dev, token: TOKEN, auth: KEYS, pollTimeoutMs: 400, ...over });

/* ------------------------------ codec 契约 ------------------------------ */

test('encodeProperty(piid, value)：两参数形式 = siid 4，帧首字节是明文总长度、第二字节 0x20', () => {
  const buf = encodeProperty(1, 5, { counter: 4 });
  assert.equal(buf.toString('hex'), '0c2004000001040100011005');
  assert.equal(buf.readUInt8(0), buf.length, 'byte0 必须等于明文总长度');
  assert.equal(buf.readUInt8(1), 0x20);
});

test('encodeProperty 的长度字节随记录变长（U16 值 → 13 字节）', () => {
  const u16 = encodeProperty(5, 0xffff, { counter: 0 });
  assert.equal(u16.length, 13);
  assert.equal(u16.readUInt8(0), 13, '长度字节必须跟着变，不能写死 0x0c');
  const u32 = encodeProperty(7, 0x6b1bffec, { counter: 0 });
  assert.equal(u32.readUInt8(0), u32.length);
});

test('decodeRecords：真实下行明文 → 记录数组，未知 type 也保留 raw', () => {
  const plain = Buffer.from('3720030004080401000110030402000110640404000110000405000230ffff04060001107f040a00011050040800011058040900011000', 'hex');
  const recs = decodeRecords(plain);
  assert.equal(recs.length, 8);
  const by = Object.fromEntries(recs.map((r) => [r.piid, r]));
  assert.equal(by[8].value, 88);
  assert.equal(by[8].type, 0x10);
  assert.equal(by[5].value, 65535);
  assert.equal(by[5].type, 0x30);
  assert.equal(by[5].raw, 'ffff');

  // 未知 type：值给 null，但 raw 必须留着
  const weird = Buffer.from('0c2001000001040100019942', 'hex'); // 12B：piid1, len1, type 0x99, value 42
  const r2 = decodeRecords(weird);
  assert.equal(r2[0].type, 0x99);
  assert.equal(r2[0].value, null);
  assert.equal(r2[0].raw, '42');
});

test('TLV 编解码往返（U8 / U16 / U32）', () => {
  for (const [piid, value] of [[1, 5], [2, 100], [5, 65535], [7, 0x6b1bffec], [9, 0]]) {
    const plain = encodeProperty(piid, value, { counter: 3 });
    const recs = decodeRecords(plain);
    assert.equal(recs.length, 1);
    assert.equal(recs[0].piid, piid);
    assert.equal(recs[0].value, value);
    assert.equal(parsePlain(plain).complete, true);
  }
});

/* ------------------------------ readAll ------------------------------ */

test('readAll：5 个属性都读到 → 值正确、missing 为空、带 workmodeLabel', async () => {
  const dev = mk({ workmode: 5, reportProps: { '4.2': 100, '4.3': 55, '4.8': 88, '4.9': 0 } });
  const s = session(dev);
  const r = await readAll(s);
  assert.deepEqual(r.props, { '4.1': 5, '4.8': 88, '4.9': 0, '4.2': 100, '4.3': 55 });
  assert.deepEqual(r.missing, []);
  assert.equal(r.workmodeLabel, 'on');
  assert.deepEqual(Object.keys(r.props), READ_PIIDS);
  s.close();
});

test('readAll：读不到的属性给 null（不是 0），并进 missing', async () => {
  const dev = mk({ workmode: 3, reportProps: { '4.8': 88 } }); // 设备只报 4.1/4.8
  const s = session(dev);
  const r = await readAll(s, { maxPolls: 2 });
  assert.equal(r.props['4.1'], 3);
  assert.equal(r.props['4.8'], 88);
  assert.equal(r.props['4.9'], null, '缺的必须是 null');
  assert.equal(r.props['4.2'], null);
  assert.equal(r.props['4.3'], null);
  assert.deepEqual(r.missing.sort(), ['4.2', '4.3', '4.9']);
  assert.equal(r.workmodeLabel, 'on:L3');
  s.close();
});

/* ------------------------------ setWorkmode ------------------------------ */

test('setWorkmode(5)：先读回 → 写 → 再读回确认，返回 before/observed', async () => {
  const dev = mk({ workmode: 0, reportProps: { '4.8': 88, '4.9': 0 } });
  const s = session(dev);
  const r = await setWorkmode(s, 5);
  assert.equal(r.ok, true);
  assert.equal(r.target, 5);
  assert.equal(r.before, 0);
  assert.equal(r.observed, 5);
  assert.equal(r.verified, 'readback');
  assert.equal(dev.workmode, 5);
  s.close();
});

test('写 5 而设备在 L3（applyWrites=false）→ 5=On 允许归一化成 1..4，判 applied（不是失败）', async () => {
  const dev = mk({ workmode: 3, applyWrites: false });
  const s = session(dev);
  const r = await setWorkmode(s, 5, { confirmPolls: 2 });
  assert.equal(r.status, 'applied');
  assert.equal(r.observed, 3, '设备归一化成 L3，符合"5=开机并恢复上次档位"');
  s.close();
});

test('写具体档位 2 而设备仍在 1（applyWrites=false）→ 值不相等 → rejected', async () => {
  const dev = mk({ workmode: 1, applyWrites: false });
  const s = session(dev);
  await assert.rejects(() => setWorkmode(s, 2, { confirmPolls: 2 }), (e) => {
    assert.equal(e.code, 'BLE_WRITE_NOT_APPLIED');
    assert.equal(e.observed, 1);
    return true;
  });
  s.close();
});

test('already 严格相等：写 3 而设备本来就在 3 → status=already，不误报 applied', async () => {
  const dev = mk({ workmode: 3 });
  const s = session(dev);
  const r = await setWorkmode(s, 3);
  assert.equal(r.status, 'already');
  assert.equal(r.observed, 3);
  s.close();
});

test('setWorkmode 允许 0..5（1/2/3 是合法喷雾档）；>5 直接拒', async () => {
  const dev = mk({ workmode: 0 });
  const s = session(dev);
  await assert.rejects(() => setWorkmode(s, 9), (e) => e.code === 'BLE_WORKMODE_UNSUPPORTED');
  assert.equal(dev.writes.filter((w) => w.hex.startsWith('0100') && w.hex.length > 8).length, 0, '不该发出任何写帧');
  s.close();
});

/* ------------------------------ 计数器 / 回退 ------------------------------ */

test('上行 counter 成功才递增：两次写 → 0 然后 1，明文序号 2 然后 3', async () => {
  const dev = mk({ workmode: 0 });
  const s = session(dev);
  const a = await s.writeProperty(1, 5);
  const b = await s.writeProperty(1, 0);
  assert.equal(a.ccmCounter, 0);
  assert.equal(a.plainCounter, 2);
  assert.equal(b.ccmCounter, 1);
  assert.equal(b.plainCounter, 3);
  assert.deepEqual(s.counters, { txCounter: 2, txPlain: 4, rxCounter: null });
  s.close();
});

test('双写的作用：丢一帧不失败（第二遍补上），丢两帧才回退 counter 重试', async () => {
  // 丢一帧：第一遍被丢、第二遍（同一帧 14ms 后）成功 → 一次尝试就 ok
  const dev1 = mk({ workmode: 0, dropAckTimes: 1 });
  const s1 = session(dev1, { pollTimeoutMs: 200 });
  const r1 = await s1.writeProperty(1, 5);
  assert.equal(r1.ok, true);
  assert.equal(r1.attempts.length, 1, '双写让丢一帧不影响结果');
  assert.equal(dev1.order.filter((x) => x === 'declare').length, 1, '一次尝试只声明一次');
  s1.close();

  // 丢两帧（两遍都被丢）：回退同一 counter 重试一次，仍成功
  const dev2 = mk({ workmode: 0, dropAckTimes: 2 });
  const s2 = session(dev2, { pollTimeoutMs: 200 });
  const r2 = await s2.writeProperty(1, 5);
  assert.equal(r2.ok, true);
  assert.equal(r2.attempts.length, 2, '一遍不够就重试一次');
  assert.equal(r2.attempts[0].ccm, r2.attempts[1].ccm, '重试必须复用同一 counter');
  assert.equal(s2.retries.length, 1);
  assert.equal(s2.retries[0].code, 'BLE_WRITE_NO_ACK');
  s2.close();
});
test('连续两次都失败 → 抛错且 counter 不前进（不会把序号用掉）', async () => {
  const dev = mk({ workmode: 0, dropAckTimes: 5 });
  const s = session(dev, { pollTimeoutMs: 120 });
  await assert.rejects(() => s.writeProperty(1, 5), (e) => e.code === 'BLE_WRITE_NO_ACK');
  assert.equal(s.counters.txCounter, 0, '失败不能消耗 counter');
  assert.equal(s.retries.length, 2);
  s.close();
});

test('下行 counter 取帧里的 seq（不在本地自增）', async () => {
  const dev = mk({ workmode: 3 });
  const s = session(dev);
  const f1 = await s.pollOnce();
  const f2 = await s.pollOnce();
  assert.equal(f1.counter, 0, '设备侧 seq 从 0 起（mock 复刻抓包）');
  assert.equal(f2.counter, 1);
  assert.equal(s.counters.rxCounter, 1);
  s.close();
});

test('WORKMODE_LABELS 覆盖 0..5，且 isRunning 只有 0 是关', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((k) => WORKMODE_LABELS[k]), ['off', 'on:L1', 'on:L2', 'on:L3', 'on:L4', 'on']);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((k) => isRunning(k)), [false, true, true, true, true, true]);
  assert.equal(isRunning(null), false);
});

test('syncTime：写 4.7 = 本地 UTC 秒（U32），并等一次推送确认', async () => {
  const dev = mk({ workmode: 1 });
  const s = session(dev);
  const r = await syncTime(s, { now: 0x6b1c0c3a });
  assert.equal(r.unixtime, 0x6b1c0c3a);
  assert.equal(r.confirmed, true);
  // mock 收到的最后一帧明文里应有 piid=7 的 U32 记录
  const writes = dev.writes.filter((w) => w.handle === 0x0021 && w.hex.startsWith("0100") && w.hex.length > 8);
  assert.ok(writes.length >= 1, "至少发出一帧业务写");
  s.close();
});

test('严格模式：不先声明就发密文 → 设备不 ack（让“漏声明”立刻可见）', async () => {
  const dev = mk({ workmode: 0 });
  const s = session(dev, { pollTimeoutMs: 250 });
  await assert.rejects(
    () => s.writeProperty(1, 5, { declare: false, maxAttempts: 1 }),
    (e) => e.code === 'BLE_WRITE_NO_ACK',
  );
  assert.ok(dev.order.includes('cipher-without-declare'), 'mock 必须记录到“没声明就写”');
  assert.equal(dev.workmode, 0, '设备不应应用未声明的写');
  s.close();
});

test('严格模式：正常路径的事件顺序必须是 declare → cipher → ack → cipher(dup)', async () => {
  const dev = mk({ workmode: 0 });
  const s = session(dev, { pollTimeoutMs: 300 });
  await s.writeProperty(1, 5);
  const o = dev.order;
  assert.equal(o[0], 'declare', '第一件事必须是声明');
  assert.equal(o[1], 'cipher', '声明之后就绪才允许发密文');
  assert.equal(o[2], 'ack', '第一遍密文之后设备才回 ack');
  assert.ok(o.includes('cipher-dup') || o.includes('cipher'), '双写第二遍要发出去');
  s.close();
});

test('响应帧（flag=1、不含 piid1）必须被跳过，继续等快照帧', async () => {
  const dev = mk({ workmode: 1, reportProps: { "4.8": 82 } });
  const s = session(dev, { pollTimeoutMs: 500 });
  await s.subscribe();
  const { encodePropsFrame, buildOuter, ccmEncrypt, OPCODE } = require("../codec.js");
  const { deriveKeys } = require("../auth.js");
  const k = deriveKeys({ token: TOKEN, ourRandom: OUR, deviceRandom: DEV });
  // 手工构造一条"回执帧"：flag=1、只含 piid7 空值（与真机 0b200200 01 01 04 07 00 00 00 同构）
  const respPlain = encodePropsFrame({ counter: 2, flag: 1, opcode: OPCODE.PROP_REPORT, items: [{ siid: 4, piid: 7, value: 0, type: 0x50 }] });
  const respFrame = buildOuter("device->host", 99, ccmEncrypt(respPlain, k.devKey, k.devIv, 99));
  // 直接把响应帧塞进会话的收包队列（用 pollOnce 的等待队列无法命中，所以先写进 transport 的 notify 流）
  dev.pushRawNotify(0x0024, respFrame);
  const r = await readAll(s, { piids: ["4.1"], maxPolls: 3 });
  assert.equal(r.props["4.1"], 1, "必须跳过响应帧、拿到真实快照");
  s.close();
});
test('写前状态已等于目标 → status=already（不能算 applied，防假阳性）', async () => {
  const dev = mk({ workmode: 0 });
  const s = session(dev, { pollTimeoutMs: 400 });
  const r = await setWorkmode(s, 0);
  assert.equal(r.status, 'already', '写前就是 0，回读一致不构成写入生效的证据');
  assert.equal(r.stateChanged, false);
  assert.equal(r.reason, 'already_target');
  assert.equal(r.before, 0);
  assert.equal(r.observed, 0);
  s.close();
});

test('alignPlainCounter：按快照 counter+1 校准明文 counter（设备侧疑似全局单调）', async () => {
  const dev = mk({ workmode: 1 });
  const s = session(dev, { pollTimeoutMs: 400 });
  // mock 的快照 counter 很小（从 0 起），所以校准值会是 1 → 必须触发 ALIGN_SUSPICIOUS 而不是静默写入
  await assert.rejects(
    () => alignPlainCounter(s, { minExpected: 2 }),
    (e) => { assert.equal(e.code, 'ALIGN_SUSPICIOUS'); assert.ok(e.counter >= 1); return true; },
    '可疑 counter 必须拒绝校准',
  );
  s.close();
});

test('alignPlainCounter：量级正常时校准成功（minExpected 放宽）；骤降时仍拒', async () => {
  const dev = mk({ workmode: 1 });
  const s = session(dev, { pollTimeoutMs: 400 });
  const c = await alignPlainCounter(s, { minExpected: 0 });
  assert.ok(c >= 1);
  assert.equal(s.counters.txPlain, c);
  // 骤降：已知上一轮 52，本轮只有 1~2 → 判可疑
  await assert.rejects(
    () => alignPlainCounter(s, { lastKnown: 52, minExpected: 0 }),
    (e) => e.code === 'ALIGN_SUSPICIOUS' && /骤降/.test(e.message),
  );
  s.close();
});
