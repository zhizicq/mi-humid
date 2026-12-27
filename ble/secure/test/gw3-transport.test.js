'use strict';
/**
 * transport-stdio × gw3-bridge（ESPHome btproxy）集成测试
 * 真实子进程：transport-stdio → spawn node ble/secure/gw3-bridge.js → 假 ESPHome 服务器（127.0.0.1）
 */

const test = require('node:test');
const assert = require('node:assert');
const net = require('net');

const { createStdioTransport } = require('../transport-stdio.js');
const { startMockServer } = require('../../gw3-bridge/test/mock-esphome-server.js');

const MAC = 'FF:FF:7B:02:1C:F2';
const ENV_KEYS = ['MI_BLE_BRIDGE', 'MI_BLE_BRIDGE_CMD', 'GW3_HOST', 'GW3_PORT', 'GW3_SCAN_SEC', 'GW3_ADDR_TYPE', 'GW3_API_PASSWORD', 'GW3_CONNECT_TYPE', 'GW3_NO_LOCK'];

function setEnv(patch) {
  patch = { GW3_NO_LOCK: '1', ...patch };
  const saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  for (const k of ENV_KEYS) {
    if (patch[k] === undefined) delete process.env[k];
    else process.env[k] = patch[k];
  }
  return () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
}

test('MI_BLE_BRIDGE=gw3：transport.ready / read / write / notify 全通（mock ESPHome）', async () => {
  const mock = await startMockServer({
    expectedAddrType: 1,
    notifyAfterWrite: { handle: 0x0021, notifyHandle: 0x0024, data: '000002000100' },
  });
  const restore = setEnv({
    MI_BLE_BRIDGE: 'gw3',
    GW3_HOST: '127.0.0.1',
    GW3_PORT: String(mock.port),
    GW3_SCAN_SEC: '0',
  });
  let t = null;
  try {
    t = createStdioTransport({ mac: MAC, log: () => {}, readyTimeoutMs: 15000 });
    await t.ready;

    const fw = await t.read(0x0010);
    assert.equal(fw.toString('ascii'), '2.1.1_0006', '读 0x0010 应返回固件版本串');

    const note = new Promise((resolve) => {
      t.on('notify', (h, b) => resolve({ h, hex: b.toString('hex') }));
    });
    const w = await t.write(0x0021, Buffer.from('0100', 'hex'));
    assert.deepEqual(w, { acked: true });
    const n = await note;
    assert.deepEqual(n, { h: 0x0024, hex: '000002000100' }, '设备通知必须按我们侧 handle 0x0024 转发');
    assert.deepEqual(mock.state.writes[0], { handle: 0x0021, data: '0100', response: false });
  } finally {
    if (t) await t.close();
    restore();
    await mock.close();
  }
});

test('MI_BLE_BRIDGE=gw3：网关不可达 → ready 以 BLE_CONNECT_TIMEOUT 拒绝（不必等满 15s）', async () => {
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  const restore = setEnv({
    MI_BLE_BRIDGE: 'gw3',
    GW3_HOST: '127.0.0.1',
    GW3_PORT: String(port),
    GW3_SCAN_SEC: '0',
  });
  let t = null;
  try {
    const t0 = Date.now();
    t = createStdioTransport({ mac: MAC, log: () => {}, readyTimeoutMs: 12000 });
    await assert.rejects(() => t.ready, (e) => e.code === 'BLE_CONNECT_TIMEOUT');
    assert.ok(Date.now() - t0 < 9000, '子进程退出应立刻拒绝 ready（不走满超时）');
  } finally {
    if (t) await t.close();
    restore();
  }
});

test('MI_BLE_BRIDGE=gw3：handle 重映射时 transport 读 0x0010 仍能拿到固件版本', async () => {
  const services = [
    {
      shortUuid: 0xfe95,
      handle: 0x000e,
      chars: [
        { shortUuid: 0x0004, handle: 0x0010, descriptorHandle: 0x0011, properties: 0x02 },
        { shortUuid: 0x001a, handle: 0x0031, descriptorHandle: 0x0032, properties: 0x1a },
        { shortUuid: 0x001b, handle: 0x0034, descriptorHandle: 0x0035, properties: 0x1a },
      ],
    },
  ];
  const mock = await startMockServer({
    expectedAddrType: 1,
    services,
    readData: { 0x0010: Buffer.from('2.1.1_0006', 'ascii') },
    notifyAfterWrite: { handle: 0x0031, notifyHandle: 0x0034, data: 'beef' },
  });
  const restore = setEnv({ MI_BLE_BRIDGE: 'gw3', GW3_HOST: '127.0.0.1', GW3_PORT: String(mock.port), GW3_SCAN_SEC: '0' });
  let t = null;
  try {
    t = createStdioTransport({ mac: MAC, log: () => {}, readyTimeoutMs: 15000 });
    await t.ready;
    const fw = await t.read(0x0010);
    assert.equal(fw.toString('ascii'), '2.1.1_0006');
    const note = new Promise((resolve) => t.on('notify', (h, b) => resolve({ h, hex: b.toString('hex') })));
    await t.write(0x0021, Buffer.from('0100', 'hex'));
    assert.deepEqual(await note, { h: 0x0024, hex: 'beef' });
    assert.equal(mock.state.writes[0].handle, 0x0031);
  } finally {
    if (t) await t.close();
    restore();
    await mock.close();
  }
});
