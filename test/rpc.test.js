'use strict';
/** lib/rpc.js：对本地 mock miio 设备跑真实 AES/checksum/stamp 往返（不碰真机） */

const test = require('node:test');
const assert = require('node:assert');
const { MiioRpc } = require('../lib/rpc.js');
const { startMockDevice } = require('./mock-miio-device.js');

function mkRpc(mock, over = {}) {
  return new MiioRpc({
    ip: '127.0.0.1',
    token: mock.tokenHex,
    did: mock.did,
    port: mock.port,
    timeoutMs: 400,
    retries: 1,
    minGapMs: 5,
    label: `did:${mock.did}`,
    ...over,
  });
}

test('get_properties 往返成功（握手 + 解密 + stamp 递增）', async (t) => {
  const mock = await startMockDevice({ props: { '4.9': 60 } });
  const rpc = mkRpc(mock);
  t.after(async () => { await rpc.close(); mock.close(); });

  const r = await rpc.call('get_properties', [{ did: String(mock.did), siid: 4, piid: 9 }]);
  assert.equal(r.result[0].value, 60);
  assert.equal(r.attempts.length, 0, '第一次就成功不该有失败尝试');
  assert.ok(mock.state.hellos >= 1);
  assert.equal(mock.state.requests[0].method, 'get_properties');
});

test('set_properties 写下去后 mock 里的值真的变了', async (t) => {
  const mock = await startMockDevice({ props: { '2.1': false } });
  const rpc = mkRpc(mock);
  t.after(async () => { await rpc.close(); mock.close(); });

  await rpc.call('set_properties', [{ did: String(mock.did), siid: 2, piid: 1, value: true }]);
  assert.equal(mock.props['2.1'], true);

  const back = await rpc.call('get_properties', [{ did: String(mock.did), siid: 2, piid: 1 }]);
  assert.equal(back.result[0].value, true);
});

test('一次静默丢包 → 自动重新握手重试并成功', async (t) => {
  const mock = await startMockDevice({ props: { '4.9': 55 }, dropNext: 1 });
  const rpc = mkRpc(mock);
  t.after(async () => { await rpc.close(); mock.close(); });

  const r = await rpc.call('get_properties', [{ did: String(mock.did), siid: 4, piid: 9 }]);
  assert.equal(r.result[0].value, 55);
  assert.equal(r.attempts.length, 1, '应有 1 次失败尝试记录');
  assert.equal(r.attempts[0].code, 'NO_REPLY');
  assert.ok(mock.state.hellos >= 2, '重试前应重新 hello');
});

test('一直不回包 → NO_REPLY 且记录全部尝试（1 + retries 次）', async (t) => {
  const mock = await startMockDevice({ silent: true });
  const rpc = mkRpc(mock, { retries: 2 });
  t.after(async () => { await rpc.close(); mock.close(); });

  await assert.rejects(() => rpc.call('get_properties', [{ did: String(mock.did), siid: 4, piid: 9 }]), (e) => {
    assert.equal(e.code, 'NO_REPLY');
    assert.equal(e.attempts.length, 3, '1 次首发 + 2 次重试');
    return true;
  });
});

test('token 不对 → TOKEN_MISMATCH，不做无意义重试', async (t) => {
  const mock = await startMockDevice({});
  const rpc = mkRpc(mock, { token: 'ffffffffffffffffffffffffffffffff', did: mock.did });
  t.after(async () => { await rpc.close(); mock.close(); });

  await assert.rejects(() => rpc.call('get_properties', [{ did: String(mock.did), siid: 4, piid: 9 }]), (e) => e.code === 'TOKEN_MISMATCH');
});

test('did 与配置不符 → DID_MISMATCH（IP 被换给别的设备）', async (t) => {
  const mock = await startMockDevice({ did: 123456789 });
  const rpc = mkRpc(mock, { did: 407152163 });
  t.after(async () => { await rpc.close(); mock.close(); });

  await assert.rejects(() => rpc.call('miIO.info', []), (e) => {
    assert.equal(e.code, 'DID_MISMATCH');
    assert.equal(e.actualDid, 123456789);
    return true;
  });
});

test('设备返回 error → DEVICE_ERROR，携带 deviceError', async (t) => {
  const mock = await startMockDevice({});
  const rpc = mkRpc(mock);
  t.after(async () => { await rpc.close(); mock.close(); });

  await assert.rejects(() => rpc.call('get_prop', ['power']), (e) => {
    assert.equal(e.code, 'DEVICE_ERROR');
    assert.equal(e.deviceError.code, -9999);
    return true;
  });
});

test('identify() 拿到 model', async (t) => {
  const mock = await startMockDevice({});
  const rpc = mkRpc(mock);
  t.after(async () => { await rpc.close(); mock.close(); });

  const id = await rpc.identify();
  assert.equal(id.info.model, 'xiaomi.aircondition.c17');
  assert.equal(id.did, mock.did);
});
