'use strict';
/** controller.runOnce：回差执行、dry-run 不下发、最小间隔、失败退避、错误不当 0 */

const test = require('node:test');
const assert = require('node:assert');
const { runOnce, parseArgs, assertExecuteAllowed } = require('../controller.js');
const { MockBackend } = require('../humidifier.js');

const NOW = Date.parse('2026-12-11T22:00:00.000Z');
const MIN = 60 * 1000;

const CONFIG = {
  threshold: { onBelow: 45, offAbove: 55 },
  minToggleGapSec: 600,
  pollIntervalSec: 300,
  dryRun: true,
  humidifier: { did: 'blt.3.1r39hls54co03', backend: 'plug' },
  failure: { backoffAfter: 3, backoffSec: 600 },
};

function memState(init = {}) {
  let s = { runs: 0, consecutiveFailures: 0, lastToggleAt: null, backoffUntil: null, ...init };
  return {
    load: async () => ({ ...s }),
    save: async (next) => { s = { ...next }; },
    get: () => s,
  };
}

function cycleLogger() {
  const cycles = [];
  return {
    cycles,
    event() {},
    cycle(rec) { cycles.push(rec); },
    info() {},
    raw() {},
  };
}

const acOk = (humidity, extra = {}) => async () => ({
  humidity, temperature: 23.4, on: false, mode: 6, modeName: 'off', attempts: 0, ...extra,
});

function deps({ humidity = 50, power = false, dryRun = true, state = memState(), logger = cycleLogger(), now = NOW, readAcEnv = null, humidifier = null } = {}) {
  const hum = humidifier || new MockBackend({ power });
  return {
    deps: { readAcEnv: readAcEnv || acOk(humidity), humidifier: hum, state, logger, dryRun, now: () => now },
    state,
    logger,
    hum,
  };
}

/* ------------------------------ dry-run ------------------------------ */

test('dry-run：湿度 44 且 off → 判定 on，但绝不下发', async () => {
  const { deps: d, state, hum } = deps({ humidity: 44, power: false, dryRun: true });
  const rec = await runOnce({ config: CONFIG, deps: d });

  assert.equal(rec.humidity, 44);
  assert.equal(rec.humidifierPower, false);
  assert.equal(rec.decision, 'on');
  assert.equal(rec.reason, 'turn_on');
  assert.equal(rec.wouldExecute, true);
  assert.equal(rec.executed, false);
  assert.equal(rec.ok, true);
  assert.deepEqual(hum.calls, [], 'dry-run 不允许调用 setPower');
  assert.equal(state.get().lastToggleAt, null, 'dry-run 不应更新 lastToggleAt');
});

/* ------------------------------ 真执行 ------------------------------ */

test('execute：湿度 44 且 off → 开，并回读确认', async () => {
  const { deps: d, state, hum } = deps({ humidity: 44, power: false, dryRun: false });
  const rec = await runOnce({ config: CONFIG, deps: d });

  assert.equal(rec.decision, 'on');
  assert.equal(rec.executed, true);
  assert.equal(rec.verify, true);
  assert.equal(rec.humidifierPower, true);
  assert.deepEqual(hum.calls, [true]);
  assert.ok(state.get().lastToggleAt, '真动作后必须记 lastToggleAt');
  assert.equal(state.get().consecutiveFailures, 0);
});

test('execute：湿度 56 且 on → 关', async () => {
  const { deps: d, hum } = deps({ humidity: 56, power: true, dryRun: false });
  const rec = await runOnce({ config: CONFIG, deps: d });
  assert.equal(rec.decision, 'off');
  assert.equal(rec.executed, true);
  assert.deepEqual(hum.calls, [false]);
});

test('带内 50% → 不动，即使 --execute 也不下发', async () => {
  const { deps: d, hum } = deps({ humidity: 50, power: true, dryRun: false });
  const rec = await runOnce({ config: CONFIG, deps: d });
  assert.equal(rec.decision, 'none');
  assert.equal(rec.reason, 'in_band');
  assert.deepEqual(hum.calls, []);
});

/* ---------------------------- 最小切换间隔 ---------------------------- */

test('最小间隔内：判定 none/min_gap，且不下发', async () => {
  const state = memState({ lastToggleAt: new Date(NOW - 60 * 1000).toISOString() });
  const { deps: d, hum } = deps({ humidity: 30, power: false, dryRun: false, state });
  const rec = await runOnce({ config: CONFIG, deps: d });

  assert.equal(rec.decision, 'none');
  assert.equal(rec.reason, 'min_gap');
  assert.equal(rec.gapRemainingSec, 540);
  assert.deepEqual(hum.calls, []);
  assert.equal(state.get().lastToggleAt, new Date(NOW - 60 * 1000).toISOString(), '未动作不应刷新 lastToggleAt');
});

/* ---------------------------- 失败与退避 ---------------------------- */

test('读空调失败：humidity 保持 null（不是 0），不下发，计一次失败', async () => {
  const readAcEnv = async () => { const e = new Error('NO_REPLY 超时'); e.code = 'NO_REPLY'; throw e; };
  const state = memState();
  const { deps: d, hum } = deps({ readAcEnv, power: false, dryRun: false, state });
  const rec = await runOnce({ config: CONFIG, deps: d });

  assert.equal(rec.humidity, null);
  assert.equal(rec.decision, 'none');
  assert.equal(rec.ok, false);
  assert.equal(rec.errors[0].stage, 'read_ac');
  assert.equal(rec.errors[0].code, 'NO_REPLY');
  assert.deepEqual(hum.calls, []);
  assert.equal(state.get().consecutiveFailures, 1);
});

test('读加湿器状态失败：不判定、不下发', async () => {
  const bad = { readState: async () => { const e = new Error('插座超时'); e.code = 'NO_REPLY'; throw e; }, setPower: async () => { throw new Error('不该被调用'); } };
  const { deps: d } = deps({ humidity: 30, humidifier: bad, dryRun: false });
  const rec = await runOnce({ config: CONFIG, deps: d });
  assert.equal(rec.errors[0].stage, 'read_humidifier');
  assert.equal(rec.decision, 'none');
  assert.equal(rec.executed, false);
});

test('写失败（发出去了但回读不一致）→ 记 write_humidifier，不刷新 lastToggleAt', async () => {
  const state = memState();
  const hum = new MockBackend({ power: false, ignoreWrites: 1 });
  const { deps: d } = deps({ humidity: 30, humidifier: hum, dryRun: false, state });
  const rec = await runOnce({ config: CONFIG, deps: d });

  assert.equal(rec.ok, false);
  assert.equal(rec.executed, false);
  assert.equal(rec.errors[0].stage, 'write_humidifier');
  assert.equal(rec.errors[0].code, 'VERIFY_FAILED');
  assert.equal(state.get().lastToggleAt, null);
  assert.equal(state.get().consecutiveFailures, 1);
});

test('连续失败 3 次 → 进入 10 分钟退避，第 4 轮直接跳过且不读设备', async () => {
  let calls = 0;
  const readAcEnv = async () => { calls++; const e = new Error('down'); e.code = 'NO_REPLY'; throw e; };
  const state = memState();
  const ds = deps({ readAcEnv, state, dryRun: false }).deps;

  for (let i = 0; i < 3; i++) await runOnce({ config: CONFIG, deps: ds });
  assert.equal(state.get().consecutiveFailures, 3);
  assert.ok(state.get().backoffUntil, '第 3 次失败后应设置 backoffUntil');

  const before = calls;
  const rec = await runOnce({ config: CONFIG, deps: { ...ds, now: () => NOW + 60 * 1000 + 1 } });
  assert.equal(rec.skipped, true);
  assert.equal(rec.reason, 'backoff');
  assert.equal(calls, before, '退避窗口内不应再读设备');
});

test('成功一轮会清零失败计数并解除退避', async () => {
  const state = memState({ consecutiveFailures: 2, backoffUntil: new Date(NOW - 1).toISOString() });
  const { deps: d } = deps({ humidity: 50, state, dryRun: true });
  const rec = await runOnce({ config: CONFIG, deps: d });
  assert.equal(rec.ok, true);
  assert.equal(state.get().consecutiveFailures, 0);
  assert.equal(state.get().backoffUntil, null);
});

/* ---------------------------- 状态与日志 ---------------------------- */

test('每轮写 state.json 关键字段 + 打一条结构化 cycle', async () => {
  const { deps: d, state, logger } = deps({ humidity: 44, power: false, dryRun: false });
  const rec = await runOnce({ config: CONFIG, deps: d });

  const s = state.get();
  assert.equal(s.runs, 1);
  assert.equal(s.lastHumidity, 44);
  assert.equal(s.lastDecision, 'on');
  assert.equal(s.lastReason, 'turn_on');
  assert.equal(s.humidifierPower, true);
  assert.equal(s.lastRunAt, new Date(NOW).toISOString());

  assert.equal(logger.cycles.length, 1);
  const c = logger.cycles[0];
  for (const k of ['at', 'humidity', 'humidifierPower', 'decision', 'reason', 'executed', 'durationMs', 'attempts']) {
    assert.ok(k in c, `cycle 记录缺字段 ${k}`);
  }
});

test('run 序号自增', async () => {
  const { deps: d, state } = deps({ humidity: 50 });
  await runOnce({ config: CONFIG, deps: d });
  const rec2 = await runOnce({ config: CONFIG, deps: { ...d, state } });
  assert.equal(rec2.run, 2);
  assert.equal(state.get().runs, 2);
});

/* ------------------------------ CLI 解析 ------------------------------ */

test('参数解析：默认 dry-run、--execute 覆盖、未知参数报错', () => {
  assert.deepEqual(parseArgs(['--once']), { once: true, dryRun: null, execute: false, diag: false, config: null, help: false, quiet: false });
  assert.equal(parseArgs(['--execute']).execute, true);
  assert.equal(parseArgs(['--dry-run']).dryRun, true);
  assert.equal(parseArgs(['--config', 'x.json']).config, 'x.json');
  assert.equal(parseArgs(['--config=y.json']).config, 'y.json');
  assert.throws(() => parseArgs(['--nope']), /未知参数/);
});

/* --------------------- 闸门：plug + --execute 直接拒绝 --------------------- */

test('闸门：backend=plug + 真下发 → PLUG_EXECUTE_REFUSED，消息里含实测依据与指向 ble', () => {
  assert.throws(
    () => assertExecuteAllowed({ humidifier: { backend: 'plug' } }, false),
    (e) => {
      assert.equal(e.code, 'PLUG_EXECUTE_REFUSED');
      assert.match(e.message, /plug 后端已被实测否定为执行器/);
      assert.match(e.message, /90–130W/);
      assert.match(e.message, /backend=ble/);
      return true;
    },
  );
});

test('闸门：dry-run 放行；backend=ble 放行', () => {
  assert.equal(assertExecuteAllowed({ humidifier: { backend: 'plug' } }, true), true);
  assert.equal(assertExecuteAllowed({ humidifier: { backend: 'ble' } }, false), true);
});

/* --------------- 可选通道不可用（BLE_NOT_READY）→ 降级不当失败 --------------- */

function bleUnavailable(code = 'BLE_NOT_READY') {
  const err = new Error(`${code}: 认证未打通，拒绝写入`);
  err.code = code;
  return err;
}

test('读状态报 BLE_NOT_READY → 降级：skipped/backend_unavailable，ok=true，不计失败、不下发', async () => {
  const state = memState();
  const hum = {
    readState: async () => { throw bleUnavailable(); },
    setPower: async () => { throw new Error('不该被调用'); },
  };
  const { deps: d } = deps({ humidifier: hum, state, dryRun: false });
  const rec = await runOnce({ config: CONFIG, deps: d });

  assert.equal(rec.degraded, true);
  assert.equal(rec.skipped, true);
  assert.equal(rec.reason, 'backend_unavailable');
  assert.equal(rec.ok, true, '能力不可用不算失败');
  assert.deepEqual(rec.errors, []);
  assert.equal(state.get().consecutiveFailures, 0, '不应累计失败次数');
  assert.equal(state.get().backoffUntil, null);
});

test('写通道报 BLE_NOT_READY → 同样降级，不刷新 lastToggleAt、不计失败', async () => {
  const state = memState();
  const hum = {
    readState: async () => ({ power: false, channel: 'ble', workmode: 0, attempts: 0 }),
    setPower: async () => { throw bleUnavailable('BLE_NOT_READY'); },
  };
  const { deps: d } = deps({ humidity: 30, humidifier: hum, state, dryRun: false });
  const rec = await runOnce({ config: CONFIG, deps: d });

  assert.equal(rec.degraded, true);
  assert.equal(rec.reason, 'backend_unavailable');
  assert.equal(rec.executed, false);
  assert.equal(state.get().lastToggleAt, null);
  assert.equal(state.get().consecutiveFailures, 0);
});

test('BLE 后端返回值形状（ok/readbackVerified/observedWorkmode）能被控制器归一化', async () => {
  const state = memState();
  const hum = {
    readState: async () => ({ power: false, channel: 'ble', workmode: 0, attempts: 0 }),
    setPower: async () => ({ ok: true, readbackVerified: true, verifiedBy: 'readState', requested: 'on', targetWorkmode: 5, observedWorkmode: 5, tries: 1 }),
  };
  const { deps: d } = deps({ humidity: 30, humidifier: hum, state, dryRun: false });
  const rec = await runOnce({ config: CONFIG, deps: d });

  assert.equal(rec.executed, true);
  assert.equal(rec.verify, true);
  assert.equal(rec.workmode, 5);
  assert.ok(state.get().lastToggleAt);
});

test('BLE 写后回读不一致（ok:false）→ 记 VERIFY_FAILED，不当成功', async () => {
  const state = memState();
  const hum = {
    readState: async () => ({ power: false, channel: 'ble', workmode: 0, attempts: 0 }),
    setPower: async () => ({ ok: false, readbackVerified: false, requested: 'on', targetWorkmode: 5, observedWorkmode: 0, tries: 3, error: '回读 workmode=0，期望 5' }),
  };
  const { deps: d } = deps({ humidity: 30, humidifier: hum, state, dryRun: false });
  const rec = await runOnce({ config: CONFIG, deps: d });

  assert.equal(rec.ok, false);
  assert.equal(rec.errors[0].code, 'VERIFY_FAILED');
  assert.equal(state.get().consecutiveFailures, 1);
});
