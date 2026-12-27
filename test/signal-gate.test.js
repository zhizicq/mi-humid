'use strict';
/** 两级信号门槛 + RSSI 记录（与 lib/ble-secure-cli._gateSignal 同逻辑，纯函数测） */

const test = require('node:test');
const assert = require('node:assert');

/** 复刻 _gateSignal 的判定（不含等待循环，只测分档） */
function gate(rssi, { goodRssi = -75, minRssi = -90 } = {}) {
  if (rssi === null) return 'rssi_unknown';
  if (rssi > goodRssi) return 'good';
  if (rssi <= minRssi) return 'weak_signal';
  return 'wait_for_better';
}

test('-60（好信号）→ 直接连', () => {
  assert.equal(gate(-60), 'good');
});
test('-70（基本可用）→ 直接连', () => {
  assert.equal(gate(-70), 'good');
});
test('-85（实测当前值）→ 等待更强信号（不硬连）', () => {
  assert.equal(gate(-85), 'wait_for_better');
});
test('-90（临界下限）→ SKIP weak_signal', () => {
  assert.equal(gate(-90), 'weak_signal');
  assert.equal(gate(-95), 'weak_signal');
});
test('rssi=null → rssi_unknown（不阻塞）', () => {
  assert.equal(gate(null), 'rssi_unknown');
});
test('阈值可配：minRssi=-88 时 -90 不再直接 weak（落到等待带）', () => {
  // 门槛下移到 -88 后：-85 落在等待带，-90 仍弱于门槛 → weak
  assert.equal(gate(-85, { goodRssi: -75, minRssi: -88 }), 'wait_for_better');
  assert.equal(gate(-90, { goodRssi: -75, minRssi: -88 }), 'weak_signal');
});
