'use strict';
/**
 * 湿度来源切换：controller --humidity-source=ble|ac / config.control.humiditySource
 * ble = BLE 温湿度计（deps.readBleEnv 注入，gateway/ble-env-live.js），ac = 空调 4.9（默认/兜底）
 */

const test = require('node:test');
const assert = require('node:assert');

const { runOnce, parseArgs, applyHumiditySource } = require('../controller.js');
const { MockBackend } = require('../humidifier.js');

const NOW = Date.parse('2026-12-27T22:00:00.000Z');

function memState() {
  let s = { runs: 0, consecutiveFailures: 0, lastToggleAt: null, backoffUntil: null };
  return {
    load: async () => ({ ...s }),
    save: async (n) => { s = { ...n }; },
    get: () => s,
  };
}
function logger() {
  return { cycles: [], events: [], event(k, v) { this.events.push([k, v]); }, cycle(r) { this.cycles.push(r); }, info() {}, raw(l) { this.events.push(['raw', l]); } };
}
const BASE_CONFIG = {
  threshold: { onBelow: 45, offAbove: 55 },
  minToggleGapSec: 600,
  dryRun: true,
  humidifier: { did: 'blt.x', backend: 'plug' },
  failure: { backoffAfter: 3, backoffSec: 600 },
};
function deps(extra = {}) {
  return {
    readAcEnv: async () => ({ humidity: 50, temperature: 22.0, on: false, mode: 6, modeName: 'off', attempts: 0 }),
    humidifier: new MockBackend({ power: false }),
    state: memState(),
    logger: logger(),
    dryRun: true,
    now: () => NOW,
    ...extra,
  };
}

test('humiditySource=ble：用 BLE 温湿度计湿度覆盖 AC 4.9，并保留 humidityAc / sensorTemperature', async () => {
  const cfg = { ...BASE_CONFIG, control: { humiditySource: 'ble' } };
  const d = deps({ readBleEnv: async () => ({ ok: true, humidity: 38.5, temperature: 21.6, battery: 88, rssi: -55, ageMs: 6000 }) });
  const rec = await runOnce({ config: cfg, deps: d });
  assert.equal(rec.humidity, 38.5);
  assert.equal(rec.humidityAc, 50);
  assert.equal(rec.humiditySrc, 'ble');
  assert.equal(rec.sensorTemperature, 21.6);
  assert.equal(rec.temperature, 22.0, 'AC 温度不被覆盖（rh_t 仍记录 AC 温度）');
  assert.ok(d.logger.events.some(([k]) => k === 'HUMIDITY_SRC'), '应发 HUMIDITY_SRC 事件');
});

test('ble 读不到（timeout）→ 兜底用 AC 4.9，打 HUMIDITY_SRC fallback=ac，本轮不失败', async () => {
  const cfg = { ...BASE_CONFIG, control: { humiditySource: 'ble' } };
  const d = deps({ readBleEnv: async () => ({ ok: false, reason: 'timeout' }) });
  const rec = await runOnce({ config: cfg, deps: d });
  assert.equal(rec.humidity, 50);
  assert.equal(rec.humiditySrc, 'ac');
  assert.equal(rec.ok, true, '兜底不算本轮失败');
  const ev = d.logger.events.find(([k]) => k === 'HUMIDITY_SRC');
  assert.equal(ev[1].fallback, 'ac');
  assert.ok(d.logger.events.some(([k, v]) => k === 'raw' && /HUMIDITY_SRC fallback=ac/.test(v)), '应打 HUMIDITY_SRC fallback=ac 行');
});

test('readBleEnv 抛异常 → 不挂死，回退 AC', async () => {
  const cfg = { ...BASE_CONFIG, control: { humiditySource: 'ble' } };
  const d = deps({ readBleEnv: async () => { throw new Error('boom'); } });
  const rec = await runOnce({ config: cfg, deps: d });
  assert.equal(rec.humidity, 50);
  assert.equal(rec.humiditySrc, 'ac');
});

test('默认（无 humiditySource）→ 用 AC，且不调用 readBleEnv', async () => {
  let called = 0;
  const d = deps({ readBleEnv: async () => { called += 1; return { ok: true, humidity: 1 }; } });
  const rec = await runOnce({ config: BASE_CONFIG, deps: d });
  assert.equal(rec.humidity, 50);
  assert.equal(rec.humiditySrc, 'ac');
  assert.equal(called, 0);
});

test('ble 湿度进入分档策略：传感器 47% → 目标 3 档（rh<50）', async () => {
  const cfg = {
    ...BASE_CONFIG,
    control: { lowRh: 50, highRh: 55, stopRh: 58, downHyst: 2, levelLow: 2, levelHigh: 3, stepwise: false, humiditySource: 'ble' },
  };
  const d = deps({ readBleEnv: async () => ({ ok: true, humidity: 47.0, temperature: 21.0 }) });
  const rec = await runOnce({ config: cfg, deps: d });
  assert.equal(rec.humidity, 47);
  assert.equal(rec.targetLevel, 3, 'rh=47 → 3 档');
  assert.equal(rec.humiditySrc, 'ble');
});

test('ble 湿度进入分档策略：传感器 52% → 目标 2 档（50–55）', async () => {
  const cfg = {
    ...BASE_CONFIG,
    control: { lowRh: 50, highRh: 55, stopRh: 58, downHyst: 2, levelLow: 2, levelHigh: 3, stepwise: false, humiditySource: 'ble' },
  };
  const d = deps({ readBleEnv: async () => ({ ok: true, humidity: 52.0, temperature: 21.0 }) });
  const rec = await runOnce({ config: cfg, deps: d });
  assert.equal(rec.targetLevel, 2);
});

test('parseArgs / applyHumiditySource：--humidity-source=ble|ac（sensor 视作 ble），非法值报错', () => {
  assert.equal(parseArgs(['--humidity-source=ble']).humiditySource, 'ble');
  assert.equal(parseArgs(['--humidity-source=ac']).humiditySource, 'ac');
  assert.equal(applyHumiditySource({ control: { lowRh: 50 } }, { humiditySource: 'ble' }).control.humiditySource, 'ble');
  const c2 = applyHumiditySource({ control: { lowRh: 50, humiditySource: 'ac' } }, { humiditySource: 'ble' });
  assert.equal(c2.control.humiditySource, 'ble');
  assert.equal(c2.control.lowRh, 50, '其它 control 字段保留');
  assert.equal(applyHumiditySource({ control: {} }, { humiditySource: 'sensor' }).control.humiditySource, 'ble');
  assert.throws(() => applyHumiditySource({}, { humiditySource: 'bogus' }), /只能是 ble\|ac/);
  assert.equal(applyHumiditySource(BASE_CONFIG, {}), BASE_CONFIG, '没给就原样返回');
});
