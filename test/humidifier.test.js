'use strict';
/** humidifier.js：读状态、开关、动作后回读确认（假成功必须被抓出来） */

const test = require('node:test');
const assert = require('node:assert');
const { PlugBackend, BleBackend, MockBackend, createHumidifier } = require('../humidifier.js');

/** 按脚本回应的假 rpc：每个 step 是 {result} 或 {throw:{code,message}} */
function scriptedRpc(steps) {
  const calls = [];
  let i = 0;
  return {
    label: 'did:697088065(plug 2.1)',
    calls,
    async call(method, params) {
      calls.push({ method, params });
      const step = steps[Math.min(i, steps.length - 1)];
      i++;
      if (step && step.throw) {
        const e = new Error(step.throw.message);
        e.code = step.throw.code;
        throw e;
      }
      return { result: step ? step.result : null, attempts: [{}] };
    },
  };
}

const plugValue = (v) => ({ result: [{ did: '697088065', siid: 2, piid: 1, code: 0, value: v }] });
const setOk = { result: [{ did: '697088065', siid: 2, piid: 1, code: 0 }] };

function backend(rpc) {
  return new PlugBackend({ rpc, did: '697088065', verifyDelayMs: 1, verifyRetries: 2 });
}

test('读状态：2.1=true → power=true', async () => {
  const rpc = scriptedRpc([plugValue(true)]);
  const st = await backend(rpc).readState();
  assert.equal(st.power, true);
  assert.equal(st.channel, 'plug');
  assert.deepEqual(rpc.calls[0].params[0], { did: '697088065', siid: 2, piid: 1 });
});

test('读状态：值不是 bool → PLUG_BAD_VALUE', async () => {
  const rpc = scriptedRpc([{ result: [{ did: '697088065', siid: 2, piid: 1, code: 0, value: 1 }] }]);
  await assert.rejects(() => backend(rpc).readState(), (e) => e.code === 'PLUG_BAD_VALUE');
});

test('读状态：code != 0 → PLUG_PROP_ERROR', async () => {
  const rpc = scriptedRpc([{ result: [{ did: '697088065', siid: 2, piid: 1, code: -4004 }] }]);
  await assert.rejects(() => backend(rpc).readState(), (e) => e.code === 'PLUG_PROP_ERROR');
});

test('开：写 true 并回读确认', async () => {
  const rpc = scriptedRpc([setOk, plugValue(true)]);
  const res = await backend(rpc).setPower(true);
  assert.equal(res.verified, true);
  assert.equal(res.observed, true);
  assert.equal(res.tries, 1);
  assert.equal(rpc.calls[0].method, 'set_properties');
  assert.deepEqual(rpc.calls[0].params[0], { did: '697088065', siid: 2, piid: 1, value: true });
});

test('关：写 false 并回读确认', async () => {
  const rpc = scriptedRpc([setOk, plugValue(false)]);
  const res = await backend(rpc).setPower(false);
  assert.equal(res.verified, true);
  assert.equal(res.observed, false);
});

test('回读第一次还没生效、第二次对上 → 仍算成功（tries=2）', async () => {
  const rpc = scriptedRpc([setOk, plugValue(false), plugValue(true)]);
  const res = await backend(rpc).setPower(true);
  assert.equal(res.verified, true);
  assert.equal(res.tries, 2);
});

test('写完回读一直不一致 → VERIFY_FAILED（这就是「发了就当成功」的假成功形态）', async () => {
  const rpc = scriptedRpc([setOk, plugValue(false), plugValue(false), plugValue(false)]);
  await assert.rejects(() => backend(rpc).setPower(true), (e) => {
    assert.equal(e.code, 'VERIFY_FAILED');
    assert.equal(e.observed, false);
    assert.equal(e.requested, true);
    return true;
  });
});

test('回读本身丢包 → 重试后仍不一致则 VERIFY_FAILED', async () => {
  const rpc = scriptedRpc([setOk,
    { throw: { code: 'NO_REPLY', message: '超时' } },
    { throw: { code: 'NO_REPLY', message: '超时' } },
    { throw: { code: 'NO_REPLY', message: '超时' } }]);
  await assert.rejects(() => backend(rpc).setPower(true), (e) => e.code === 'VERIFY_FAILED');
});

test('设备拒绝写 → PLUG_SET_REJECTED', async () => {
  const rpc = scriptedRpc([{ result: [{ did: '697088065', siid: 2, piid: 1, code: -3 }] }]);
  await assert.rejects(() => backend(rpc).setPower(true), (e) => e.code === 'PLUG_SET_REJECTED');
});

test('BLE 后端明确报不可用，而不是假装成功', async () => {
  const ble = new BleBackend({ did: 'blt.test' });
  await assert.rejects(() => ble.readState(), (e) => {
    assert.equal(e.code, 'BLE_BACKEND_UNAVAILABLE');
    assert.match(e.message, /4\.1|workmode/);
    return true;
  });
  await assert.rejects(() => ble.setPower(true), (e) => e.code === 'BLE_BACKEND_UNAVAILABLE');
});

test('createHumidifier：backend=plug 缺 token 要明确报错', () => {
  const cfg = { humidifier: { backend: 'plug', did: 'blt.x', plug: { ip: '1.2.3.4', did: '1', siid: 2, piid: 1 } }, udp: {} };
  assert.throws(() => createHumidifier(cfg, {}), (e) => e.code === 'MISSING_TOKEN');
});

test('createHumidifier：backend=ble 返回 BleBackend；未知 backend 抛 BAD_BACKEND', () => {
  assert.ok(createHumidifier({ humidifier: { backend: 'ble', did: 'blt.x' } }, {}) instanceof BleBackend);
  assert.throws(() => createHumidifier({ humidifier: { backend: 'nope', did: 'x' } }, {}), (e) => e.code === 'BAD_BACKEND');
});

test('MockBackend 模拟静默丢包：写成功但状态不变 → VERIFY_FAILED', async () => {
  const mock = new MockBackend({ power: false, ignoreWrites: 1 });
  assert.equal((await mock.readState()).power, false);
  await assert.rejects(() => mock.setPower(true), (e) => e.code === 'VERIFY_FAILED');
  const ok = await mock.setPower(true);
  assert.equal(ok.verified, true);
  assert.equal((await mock.readState()).power, true);
});
