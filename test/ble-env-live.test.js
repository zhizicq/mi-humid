'use strict';
/**
 * ble-env-live（controller 的 BLE 湿度源）对假 ESPHome 服务器的端到端测试：
 *   订阅广播 → 目标 MAC 的 MiBeacon v5 加密帧 → 解密 → 返回湿度（带 rssi/counter）
 *   + 失败时返回 {ok:false}（不挂死、不静默）
 */

const test = require('node:test');
const assert = require('node:assert');

const { readBleEnvLive } = require('../gateway/ble-env-live.js');
const { startMockServer } = require('../ble/gw3-bridge/test/mock-esphome-server.js');

const SENSOR_ADV_HUM = '0201061a1695fe58585b059873c51a38c1a4d6f5127c5ffc0000ef8075b7'; // cnt 0x98 → 52.9 %
const SENSOR_ADV_TEMP = '0201061a1695fe58585b059973c51a38c1a4044fe9e80ffc0000a70030d8'; // cnt 0x99 → 21.2 ℃
const OTHER_ADV = '0201060e1695fe1059c17800f21c027bffff'; // 加湿器 adv（非目标）

test('readBleEnvLive：从广播解出湿度 52.9%（带 rssi/counter），并订阅了广播（不是 GATT 连接）', async () => {
  const mock = await startMockServer({
    rawAdvertisements: [
      { address: 'FF:FF:7B:02:1C:F2', rssi: -44, addressType: 0, data: OTHER_ADV },
      { address: 'A4:C1:38:1A:C5:73', rssi: -55, addressType: 0, data: SENSOR_ADV_HUM },
    ],
  });
  try {
    const r = await readBleEnvLive({ host: '127.0.0.1', port: mock.port, maxMs: 4000 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.humidity, 52.9);
    assert.equal(r.rssi, -55);
    assert.equal(r.counter, 0x98);
    assert.equal(mock.state.advSubscribed, false, '结束后应退订广播');
    assert.equal(mock.state.connectRequests.length, 0, '只订阅广播，不应发起 GATT 连接');
    assert.equal(mock.state.disconnectRequests, 1, '结束时必须发过 DisconnectRequest（优雅关）');
  } finally {
    await mock.close();
  }
});

test('readBleEnvLive：只有温度帧、没湿度帧 → 等到超时返回 {ok:false, reason:timeout}，不返回半截湿度', async () => {
  const mock = await startMockServer({
    rawAdvertisements: [{ address: 'A4:C1:38:1A:C5:73', rssi: -55, addressType: 0, data: SENSOR_ADV_TEMP }],
  });
  try {
    const t0 = Date.now();
    const r = await readBleEnvLive({ host: '127.0.0.1', port: mock.port, maxMs: 1500 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'timeout');
    assert.ok(Date.now() - t0 < 4000, '不应远超 maxMs');
  } finally {
    await mock.close();
  }
});

test('readBleEnvLive：没有目标 MAC 的广播 → timeout；网关不可达 → hello_failed（不挂死）', async () => {
  const mock = await startMockServer({ rawAdvertisements: [] });
  try {
    const r = await readBleEnvLive({ host: '127.0.0.1', port: mock.port, maxMs: 1200 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'timeout');
  } finally {
    await mock.close();
  }

  const net = require('net');
  const probe = net.createServer();
  await new Promise((res) => probe.listen(0, '127.0.0.1', res));
  const deadPort = probe.address().port;
  await new Promise((res) => probe.close(res));
  const t0 = Date.now();
  const r2 = await readBleEnvLive({ host: '127.0.0.1', port: deadPort, maxMs: 5000 });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'hello_failed');
  assert.ok(Date.now() - t0 < 20000);
});
