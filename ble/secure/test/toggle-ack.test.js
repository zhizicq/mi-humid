'use strict';
/**
 * 写后收集（collectPostWrite）必须对 0x0024 的业务推送回 ack（00000300）。
 * 实测（2026-12-27 23:59 toggle 2）：写 4.1=2 后设备回了
 *   N 0024 0000020002001c4d235e0e158351ef73d8dc3b4535
 * 但旧代码不收尾回 ack → 设备停推 → 后续 readAll 等不到下一帧 → BLE_SESSION_TIMEOUT
 * → RESULT ok=0 observed=null verified=none（而设备侧其实已应用 4.1=2，回读才看到）。
 */

const test = require('node:test');
const assert = require('node:assert');

const { createSession } = require('../session.js');
const { deriveKeys } = require('../auth.js');
const { createMockDevice } = require('./support/mock-device.js');

const TOKEN = Buffer.from('00112233445566778899aabb', 'hex');
const OUR = Buffer.from('a1b2c3d4e5f60718293a4b5c6d7e8f90', 'hex');
const DEV = Buffer.from('11112222333344445555666677778888', 'hex');
const KEYS = deriveKeys({ token: TOKEN, ourRandom: OUR, deviceRandom: DEV });

/** 真机 2026-12-27 23:59 收到的业务推送（0x0024 上，toggle 2 之后） */
const REAL_PUSH = '0000020002001c4d235e0e158351ef73d8dc3b4535';

function mk(over = {}) {
  const dev = createMockDevice({ token: TOKEN, ourRandom: OUR, deviceRandom: DEV, ...over });
  const s = createSession({ transport: dev, token: TOKEN, auth: KEYS, pollTimeoutMs: 400 });
  return { dev, s };
}

test('collectPostWrite：收到真实推送 0000020002001c4d… 会回 ack 00000300（设备才继续推）', async () => {
  const { dev, s } = mk();
  try {
    await s.login();
    await s.subscribe();
    dev.pushRawNotify(0x0024, Buffer.from(REAL_PUSH, 'hex'));
    const out = await s.collectPostWrite({ windowMs: 250, max: 60 });
    assert.ok(out.some((f) => f.hex === REAL_PUSH), `postWrite 应包含这条真实通知；实际 ${out.length} 条`);
    assert.ok(dev.polls.includes('00000300'), '收到 0x0024 推送后必须回 ack 00000300');
  } finally {
    s.close();
    await dev.close();
  }
});

test('writeProperty 的 postWrite 窗口里收到的推送也要回 ack（否则设备停推 → 下一步 readAll 超时）', async () => {
  const { dev, s } = mk({ workmode: 3 });
  try {
    const w = await s.writeProperty(1, 2);
    assert.equal(w.ok, true);
    assert.equal(w.acked, true);
    assert.equal(dev.workmode, 2, 'mock 应已应用 4.1=2');
    assert.ok(dev.polls.includes('00000300'), '写后收集期间收到的推送也要回 ack 00000300');
  } finally {
    s.close();
    await dev.close();
  }
});

test('写 4.1=2 后回读：readAll 能拿到 4.1=2（不再 BLE_SESSION_TIMEOUT）', async () => {
  const { dev, s } = mk({ workmode: 3 });
  try {
    await s.writeProperty(1, 2);
    const r = await s.readProps(['4.1']);
    assert.equal(r.props['4.1'], 2);
  } finally {
    s.close();
    await dev.close();
  }
});
