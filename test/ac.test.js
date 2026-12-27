'use strict';
/** ac.js：湿度读数、单位换算、错误路径（不许把失败当 0） */

const test = require('node:test');
const assert = require('node:assert');
const { createAc, normalizeHumidity, normalizeTemperature } = require('../ac.js');

function fakeRpc(handler) {
  return {
    label: 'did:407152163',
    calls: [],
    async call(method, params) {
      this.calls.push({ method, params });
      return handler(method, params);
    },
  };
}

const okList = (over = {}) => {
  const v = { '4.9': 60, '4.7': 23.4, '2.1': false, '2.2': 6, ...over };
  return ({
    result: Object.entries(v).map(([k, value]) => {
      const [siid, piid] = k.split('.').map(Number);
      return { did: '407152163', siid, piid, code: 0, value };
    }),
    attempts: [{}],
  });
};

const PROPS = {
  humidity: { siid: 4, piid: 9 },
  temperature: { siid: 4, piid: 7 },
  on: { siid: 2, piid: 1 },
  mode: { siid: 2, piid: 2 },
};

test('读到 4.9=60 → humidity=60（整数百分比，不做 /100）', async () => {
  const rpc = fakeRpc(() => okList());
  const ac = createAc({ rpc, did: '407152163', props: PROPS });
  const env = await ac.readEnv();
  assert.equal(env.humidity, 60);
  assert.equal(env.temperature, 23.4);
  assert.equal(env.on, false);
  assert.equal(env.mode, 6);
  assert.equal(env.modeName, 'off');
  assert.equal(env.attempts, 1);
});

test('get_properties 参数用 miot 坐标 + did 字符串', async () => {
  const rpc = fakeRpc(() => okList());
  const ac = createAc({ rpc, did: 407152163, props: PROPS });
  await ac.readEnv();
  const [{ method, params }] = rpc.calls;
  assert.equal(method, 'get_properties');
  assert.deepEqual(params[0], { did: '407152163', siid: 4, piid: 9 });
  assert.equal(params.length, 4);
});

test('属性返回 code != 0 → 抛 AC_PROP_ERROR（不当 0 用）', async () => {
  const rpc = fakeRpc(() => ({
    result: [{ did: '407152163', siid: 4, piid: 9, code: -4004, message: 'property not found' }],
    attempts: [{}],
  }));
  const ac = createAc({ rpc, did: '407152163', props: PROPS });
  await assert.rejects(() => ac.readEnv(), (e) => e.code === 'AC_PROP_ERROR');
});

test('湿度超出 0..100 → 抛 AC_HUMIDITY_OUT_OF_RANGE，不猜换算系数', async () => {
  const rpc = fakeRpc(() => okList({ '4.9': 150 }));
  const ac = createAc({ rpc, did: '407152163', props: PROPS });
  await assert.rejects(() => ac.readEnv(), (e) => e.code === 'AC_HUMIDITY_OUT_OF_RANGE');
});

test('应答里没有 4.9 → 抛 AC_MISSING_HUMIDITY', async () => {
  const rpc = fakeRpc(() => ({
    result: [{ did: '407152163', siid: 4, piid: 7, code: 0, value: 23.4 }],
    attempts: [{}],
  }));
  const ac = createAc({ rpc, did: '407152163', props: PROPS });
  await assert.rejects(() => ac.readEnv(), (e) => e.code === 'AC_MISSING_HUMIDITY');
});

test('UDP 层失败 → 抛 AC_READ_FAILED（带原 code），绝不返回 0', async () => {
  const rpc = fakeRpc(() => {
    const e = new Error('did:407152163: get_properties 超时 2000ms');
    e.code = 'NO_REPLY';
    e.attempts = [{ attempt: 1 }, { attempt: 2 }, { attempt: 3 }, { attempt: 4 }];
    throw e;
  });
  const ac = createAc({ rpc, did: '407152163', props: PROPS });
  await assert.rejects(() => ac.readEnv(), (e) => {
    assert.equal(e.code, 'NO_REPLY');
    assert.equal(e.attempts.length, 4);
    assert.match(e.message, /读空调属性失败/);
    return true;
  });
});

test('空结果 → AC_EMPTY_RESULT', async () => {
  const rpc = fakeRpc(() => ({ result: [], attempts: [{}] }));
  const ac = createAc({ rpc, did: '407152163', props: PROPS });
  await assert.rejects(() => ac.readEnv(), (e) => e.code === 'AC_EMPTY_RESULT');
});

test('normalizeHumidity：整数取整、非数字抛错、越界抛错', () => {
  assert.equal(normalizeHumidity(60), 60);
  assert.equal(normalizeHumidity(60.4), 60);
  assert.throws(() => normalizeHumidity('60'), (e) => e.code === 'AC_BAD_HUMIDITY');
  assert.throws(() => normalizeHumidity(101), (e) => e.code === 'AC_HUMIDITY_OUT_OF_RANGE');
});

test('normalizeTemperature：23.4 就是 23.4（不 /10），越界抛错', () => {
  assert.equal(normalizeTemperature(23.4), 23.4);
  assert.equal(normalizeTemperature(23.44), 23.4);
  assert.equal(normalizeTemperature(undefined), null);
  assert.throws(() => normalizeTemperature(234), (e) => e.code === 'AC_TEMPERATURE_OUT_OF_RANGE');
});
