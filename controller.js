#!/usr/bin/env node
'use strict';
/**
 * controller.js — mi_humid 主控：读空调湿度 → 回差判定 → 开关加湿器 → 落 state.json
 *
 * 一轮做什么（runOnce）：
 *   1. 退避窗口内直接跳过（连续失败 3 次 → 停 10 分钟，不打扰设备）
 *   2. 读空调 4.9 湿度（+ 4.7 温度 / 2.1 开关 / 2.2 模式，纯诊断用）
 *   3. 读加湿器当前态（backend=plug 时读插座 2.1）
 *   4. 回差判定：< onBelow 且 off → 开；> offAbove 且 on → 关；带内不动
 *   5. dry-run 只记录「会做什么」，--execute 才真下发；下发后必须回读确认（在 humidifier.js 里）
 *   6. 写 state.json（含 lastToggleAt / consecutiveFailures / backoffUntil）+ 一行结构化日志
 *
 * 用法：
 *   node controller.js --once --dry-run     # 单轮演练（默认 dry-run，绝不下发）
 *   node controller.js --once --execute     # 单轮真动作
 *   node controller.js                      # 常驻，按 pollIntervalSec 循环
 *   node controller.js --diag               # 只读诊断（身份 + 湿度 + 插座功率），不发写命令
 *
 * 退出码：0 = 本轮成功；1 = 启动/配置错误；2 = 本轮失败（读不到/写没确认）；3 = 已有实例在跑
 */

const fs = require('fs');
const path = require('path');
const { loadConfig, resolveToken } = require('./lib/config.js');
const { decide } = require('./lib/hysteresis.js');
const { createLogger } = require('./lib/log.js');
const { acquireLock } = require('./lib/lock.js');
const { loadState, saveState } = require('./lib/state.js');
const { createAc, createAcFromConfig } = require('./ac.js');
const { createHumidifier } = require('./humidifier.js');
const { decideLevel } = require('./lib/level-policy.js');
const { MiioRpc } = require('./lib/rpc.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ============================== 执行闸门 ============================== */
/**
 * `backend=plug` + `--execute` 一律拒绝。
 *
 * 为什么是硬闸而不是提示：2026-12-11 21:21–21:24 的拔离对照实测过 —— 把加湿器从
 * 192.168.3.23（cuco.plug.v3）拔走搬到 PC 旁之后，插座 11.2 仍稳定在 93–130 W，
 * 说明那 ≈110 W 负载**不是加湿器**；开 --execute 唯一的效果是断掉一个 ≥100 W 的未知负载。
 * 另外 JS03 带电池（4.8 battery-level / 4.9 charging-status），断电 ≠ 停工。
 * 证据见 README §9「实测记录」。
 */
const PLUG_EXECUTE_REFUSAL = 'plug 后端已被实测否定为执行器：拔离加湿器后插座仍稳定 90–130W，负载归属不符；'
  + '且 JS03 带电池，断电≠停工。真执行器请用 backend=ble（t11 交付后接入）';

/**
 * 闸门本体（纯判断，不碰设备）。main() 在建立任何连接之前调用它。
 * @throws {{code:'PLUG_EXECUTE_REFUSED'}}
 */
/**
 * CLI 覆盖 backend：--backend=ui|ble|plug|mock（优先于 config.json）
 * 注意：backend=plug + --execute 仍会被 assertExecuteAllowed 拒绝。
 */
function applyBackendOverride(config, argv = process.argv) {
  const hit = (argv || []).find((a) => typeof a === 'string' && a.startsWith('--backend='));
  if (!hit) return config;
  const v = hit.slice('--backend='.length).trim();
  if (!v) return config;
  config.humidifier = config.humidifier || {};
  config.humidifier.backend = v;
  return config;
}

function assertExecuteAllowed(config, dryRun) {
  if (dryRun) return true;
  const backend = config && config.humidifier && config.humidifier.backend;
  if (backend === 'plug') {
    const e = new Error(PLUG_EXECUTE_REFUSAL);
    e.code = 'PLUG_EXECUTE_REFUSED';
    throw e;
  }
  return true;
}

/**
 * 「能力不可用」类错误码：属于可选通道没打通，不是设备/网络故障。
 * 对这些**降级处理**：记 degraded、当轮不动作、不计入连续失败、不触发退避、不重试。
 * （BLE 支线当前就是 NOT_READY：认证未打通，重试与循环只会白耗 30–60s。）
 */
const CAPABILITY_UNAVAILABLE = new Set([
  'BLE_BACKEND_UNAVAILABLE',
  'BLE_TRANSPORT_INCOMPLETE',
  'BLE_NOT_READY',
  'BLE_DEVICE_OFFLINE', // probe 判 not_seen / out_of_range：设备休眠停广播，不是故障，用户开机就回来
  'BLE_READ_INCOMPLETE',
  'BLE_READ_UNPARSED',
  'BLE_CLI_FAILED',
  'BLE_BAD_ARGS',
  'BLE_BAD_PROPERTY',
  'BLE_WORKMODE_UNSUPPORTED',
]);

/* ================================ 一轮 ================================ */

/**
 * @param {object} o
 * @param {object} o.config   loadConfig() 结果
 * @param {object} o.deps
 * @param {Function} o.deps.readAcEnv      () => {humidity, temperature, on, mode, modeName, attempts}
 * @param {object}   o.deps.humidifier     {readState(), setPower(bool)}
 * @param {object}   o.deps.state          {load(), save(state)}
 * @param {object}   o.deps.logger         createLogger() 结果
 * @param {boolean}  o.deps.dryRun
 * @param {Function|number} [o.deps.now]
 * @returns {Promise<object>} cycle 记录
 */
async function runOnce({ config, deps }) {
  const rawNow = typeof deps.now === 'function' ? deps.now() : (typeof deps.now === 'number' ? deps.now : Date.now());
  const now = typeof rawNow === 'number' ? rawNow : Number(rawNow);
  const startedAt = Date.now();
  const logger = deps.logger;
  const dryRun = !!deps.dryRun;
  const state = await deps.state.load();

  const rec = {
    run: (state.runs || 0) + 1,
    at: new Date(now).toISOString(),
    dryRun,
    humidity: null,
    temperature: null,
    acOn: null,
    acMode: null,
    acModeName: null,
    humidifierPower: null,
    channel: null,
    decision: 'none',
    reason: 'not_evaluated',
    executed: false,
    wouldExecute: false,
    verify: null,
    action: null,
    attempts: 0,
    errors: [],
    skipped: false,
    backoffUntil: state.backoffUntil || null,
    durationMs: 0,
    ok: true,
  };

  const ctx = { config, deps, state, now, startedAt, logger, rec };

  // 0) 退避窗口
  const backoffAt = state.backoffUntil ? Date.parse(state.backoffUntil) : NaN;
  if (Number.isFinite(backoffAt) && backoffAt > now) {
    rec.skipped = true;
    rec.decision = 'none';
    rec.reason = 'backoff';
    rec.backoffLeftSec = Math.ceil((backoffAt - now) / 1000);
    return finalize(ctx);
  }

  // 1) 读空调
  try {
    const env = await deps.readAcEnv();
    rec.humidity = env.humidity;
    rec.temperature = env.temperature;
    rec.acOn = env.on;
    rec.acMode = env.mode;
    rec.acModeName = env.modeName || null;
    rec.attempts += env.attempts || 0;
  } catch (e) {
    rec.errors.push({ stage: 'read_ac', code: e.code || 'AC_READ_FAILED', message: e.message });
  }

  // 1b) 湿度来源：ble（BLE 温湿度计广播，deps.readBleEnv 注入）| ac（默认，空调 4.9）
  //     config.control.humiditySource = 'ble' | 'ac'；ac 永远保留作兜底（ble 读不到 → 回退 ac，不让整轮失败）
  rec.humiditySrc = 'ac';
  {
    const srcCfg = (config.control && config.control.humiditySource) || 'ac';
    if (srcCfg === 'ble' || srcCfg === 'sensor') {
      rec.humidityAc = rec.humidity === undefined ? null : rec.humidity;
      let b = null;
      try {
        b = typeof deps.readBleEnv === 'function' ? await deps.readBleEnv() : null;
      } catch (e) {
        logger.event('HUMIDITY_SRC', { fallback: 'ac', error: e && e.message ? e.message : String(e) });
      }
      if (b && b.ok && typeof b.humidity === 'number' && Number.isFinite(b.humidity)) {
        rec.humidity = b.humidity;
        rec.humiditySrc = 'ble';
        rec.sensorTemperature = typeof b.temperature === 'number' ? b.temperature : null;
        rec.sensorBattery = b.battery === undefined ? null : b.battery;
        rec.sensorRssi = b.rssi === undefined ? null : b.rssi;
        rec.sensorAgeMs = b.ageMs === undefined ? null : b.ageMs;
        logger.event('HUMIDITY_SRC', {
          src: 'ble',
          rh: b.humidity,
          sensorT: rec.sensorTemperature,
          acRh: rec.humidityAc,
          rssi: rec.sensorRssi,
          ageMs: rec.sensorAgeMs,
        });
      } else {
        const why = (b && b.reason) || (typeof deps.readBleEnv === 'function' ? 'no_data' : 'no_ble_reader');
        logger.event('HUMIDITY_SRC', { fallback: 'ac', reason: why, acRh: rec.humidityAc, detail: b && b.detail ? b.detail : undefined });
        if (typeof logger.raw === 'function') logger.raw(`HUMIDITY_SRC fallback=ac reason=${why}`);
      }
    } else {
      logger.event('HUMIDITY_SRC', { src: 'ac', rh: rec.humidityAc === undefined ? rec.humidity : rec.humidityAc });
    }
  }

  // 2) 读加湿器当前态（可选通道不可用 → 降级，不当失败）
  if (!rec.errors.length) {
    try {
      const st = await deps.humidifier.readState();
      rec.humidifierPower = st.power;
      rec.channel = st.channel || null;
      // 档位：显式 level 优先；否则按 workmode（1..4=档位，0=关，5=On 档位未知）推出来
      if (typeof st.level === 'number' && Number.isFinite(st.level)) rec.humidifierLevel = st.level;
      else if (typeof st.workmode === 'number') rec.humidifierLevel = st.workmode >= 1 && st.workmode <= 4 ? st.workmode : null;
      if (typeof st.workmode === 'number') rec.workmode = st.workmode;
      rec.attempts += st.attempts || 0;
    } catch (e) {
      const code = e.code || 'HUM_READ_FAILED';
      if (CAPABILITY_UNAVAILABLE.has(code)) {
        rec.degraded = true;
        rec.skipped = true;
        rec.reason = 'backend_unavailable';
        rec.detail = `${code}: ${e.message}`;
        logger.event('backend_unavailable', {
          backend: config.humidifier.backend,
          device: `did:${config.humidifier.did}`,
          code,
          message: e.message,
        });
      } else {
        rec.errors.push({ stage: 'read_humidifier', code, message: e.message });
      }
    }
  }

  // 2.5) 分档策略（用户阈值 + 回差 + 台阶式）
  try {
    const pol = decideLevel({
      rh: rec.humidity,
      current: typeof rec.humidifierPower === 'boolean'
        ? (rec.humidifierPower ? (rec.humidifierLevel ?? 1) : 0)
        : null,
      cfg: (config.control || {}),
    });
    rec.targetLevel = pol.target;
    rec.levelDesired = pol.desired;
    rec.levelReason = pol.reason;
    if (pol.reason === 'no_change') {
      rec.decision = 'skip';
      rec.reason = 'no_change';
      logger.event('level_skip', { rh: rec.humidity, level: pol.target });
    }
  } catch (e) {
    rec.errors.push({ stage: 'level_policy', code: e.code || 'LEVEL_POLICY_FAILED', message: e.message });
  }

  // 3) 决策 + 执行
  if (!rec.errors.length && !rec.skipped) {
    const d = decide({
      humidity: rec.humidity,
      isOn: rec.humidifierPower,
      thresholds: config.threshold,
      now,
      lastToggleAt: state.lastToggleAt,
      minToggleGapSec: config.minToggleGapSec,
    });
    rec.decision = d.action;
    rec.reason = d.reason;

    // ★ 分档策略优先：旧 hysteresis 只判"开/关"，档位由 decideLevel 决定
    // 只有配置了 control 策略才接管（老用例/老配置保持 hysteresis 行为）
    if (config.control && Number.isFinite(rec.targetLevel)) {
      const curLevel = rec.humidifierPower === true
        ? (Number.isFinite(rec.humidifierLevel) ? rec.humidifierLevel : 1)
        : 0;
      if (rec.targetLevel !== curLevel) {
        rec.decision = 'set_level';
        rec.reason = rec.levelReason || `level ${curLevel}→${rec.targetLevel}`;
      } else {
        rec.decision = 'skip';
        rec.reason = 'no_change';
      }
    }
    if (d.detail) rec.detail = d.detail;
    if (d.gapRemainingSec) rec.gapRemainingSec = d.gapRemainingSec;

    if (rec.decision !== 'none' && rec.decision !== 'skip') {
      if (dryRun) {
        rec.wouldExecute = true; // 只记录，不下发
        logger.event('dry_run_skip_dispatch', {
          device: `did:${config.humidifier.did}`,
          backend: config.humidifier.backend,
          would: rec.decision,
          reason: d.reason,
        });
      } else {
        try {
          // 分档写入：0 走 waitSecOff(30s)，1..3 走 waitSecOn(90s)
      const lvl = Number.isFinite(rec.targetLevel) ? rec.targetLevel : (rec.decision === 'on' ? 1 : 0);
      const ble = (config.humidifier && config.humidifier.ble) || {};
      const res = typeof deps.humidifier.setLevel === 'function'
        ? await deps.humidifier.setLevel(lvl, {
          waitSec: lvl === 0 ? (ble.writeWaitSecOff ?? 30) : (ble.writeWaitSecOn ?? 90),
          pollSec: ble.pollSec ?? 5,
        })
        : await deps.humidifier.setPower(rec.decision === 'on');
          rec.executed = true;
          rec.action = rec.decision;
          // plug 后端回 {verified, observed}；ble 后端回 {ok, readbackVerified, observedWorkmode} —— 两种都归一化到 rec.verify
          rec.verify = !!(res && (res.verified === true || res.readbackVerified === true));
          if (res && typeof res.observed === 'boolean') rec.humidifierPower = res.observed;
          else if (res && res.requested && typeof res.observedWorkmode === 'number') rec.humidifierPower = res.ok === true;
          if (res && typeof res.observedWorkmode === 'number') rec.workmode = res.observedWorkmode;
          rec.attempts += 1;
          if (!rec.verify) {
            throw Object.assign(new Error(
              `下发后回读不一致（假成功）：期望 ${res && res.requested}，回读 ${JSON.stringify(res && (res.observed !== undefined ? res.observed : res.observedWorkmode))}`
            ), { code: 'VERIFY_FAILED', observed: res && (res.observed !== undefined ? res.observed : res.observedWorkmode) });
          }
          state.lastToggleAt = new Date(now).toISOString();
          logger.event('toggle', {
            device: `did:${config.humidifier.did}`,
            backend: config.humidifier.backend,
            action: d.action,
            observed: res ? (res.observed !== undefined ? res.observed : res.observedWorkmode) : null,
          });
        } catch (e) {
          rec.executed = false;
          const code = e.code || 'HUM_WRITE_FAILED';
          if (CAPABILITY_UNAVAILABLE.has(code)) {
            // 写通道也没打通（例如 BLE 认证未完成）：降级，不计失败、不重试
            rec.degraded = true;
            rec.skipped = true;
            rec.reason = 'backend_unavailable';
            rec.detail = `${code}: ${e.message}`;
            logger.event('backend_unavailable', {
              backend: config.humidifier.backend,
              device: `did:${config.humidifier.did}`,
              stage: 'write',
              code,
              message: e.message,
            });
          } else {
            rec.errors.push({
              stage: 'write_humidifier',
              code,
              message: e.message,
              observed: e.observed,
            });
          }
        }
      }
    }
  }

  return finalize(ctx);
}

async function finalize({ config, deps, state, now, startedAt, logger, rec }) {
  rec.durationMs = Date.now() - startedAt;
  rec.ok = rec.errors.length === 0;

  if (!rec.skipped) {
    if (rec.ok) {
      state.consecutiveFailures = 0;
      state.backoffUntil = null;
    } else {
      state.consecutiveFailures = (state.consecutiveFailures || 0) + 1;
      const after = (config.failure && config.failure.backoffAfter) || 3;
      if (state.consecutiveFailures >= after) {
        const sec = (config.failure && config.failure.backoffSec) || 600;
        state.backoffUntil = new Date(now + sec * 1000).toISOString();
        rec.backoffUntil = state.backoffUntil;
      }
    }
  }

  state.runs = rec.run;
  state.lastRunAt = rec.at;
  state.updatedAt = new Date(now).toISOString();
  if (rec.humidity !== null) state.lastHumidity = rec.humidity;
  if (rec.temperature !== null) state.lastTemperature = rec.temperature;
  if (rec.humidifierPower !== null) state.humidifierPower = rec.humidifierPower;
  state.lastDecision = rec.decision;
  state.lastReason = rec.reason;

  await deps.state.save(state);
  logger.cycle(rec);

  // ── 机器可读一行（供 run-loop.ps1 / 图表 / 事后归因）──
  const degraded = !!state.backoffUntil;
  const next = degraded
    ? ((config.failure && config.failure.backoffSec) || 900)
    : ((config.schedule && config.schedule.intervalSec) || 300);
  const writeStatus = (rec.skipped || rec.decision === 'skip') ? 'skip' : (rec.ok ? 'ok' : 'fail');
  // 加湿器读状态是否成功（与"读到关闭"是两件事）
  const humidifierRead = rec.humidifierPower === null || rec.humidifierPower === undefined ? 'fail' : 'ok';
  // 连接失败原因细分：距离（SERVICE_DISCOVERY_TIMEOUT）vs 被占用（DEVICE_BUSY/READY_TIMEOUT）
  const errCode = (rec.errors || []).map((e) => e.code).find((c) => /^(BLE_|AC_)/.test(c || '')) || 'null';
  logger.raw(
    `RUN ts=${new Date(rec.at).toISOString()} rh=${rec.humidity === null || rec.humidity === undefined ? 'null' : rec.humidity}`
    + ` level_before=${rec.humidifierPower === true ? (rec.humidifierLevel === undefined || rec.humidifierLevel === null ? '1' : rec.humidifierLevel) : (rec.humidifierPower === false ? '0' : 'null')}`
    + ` target=${rec.targetLevel === undefined || rec.targetLevel === null ? 'null' : rec.targetLevel}`
    + ` write=${(rec.skipped || rec.decision === 'skip') ? 'skip' : (rec.errors.length ? 'error' : 'applied')}`
    + ` latency=${rec.latencySec === undefined ? 'null' : rec.latencySec + 's'}`
    + ` rh_src=${rec.humiditySrc || 'ac'} rh_t=${rec.temperature === null || rec.temperature === undefined ? 'null' : rec.temperature} sensor_t=${rec.sensorTemperature === null || rec.sensorTemperature === undefined ? 'null' : rec.sensorTemperature}`
    + ` humidifier_read=${humidifierRead} rssi=${(rec.errors || []).map((e) => e.rssi).find((v) => v !== undefined && v !== null) ?? 'null'} err=${errCode} status=${writeStatus} next=${next}`,
  );

  return rec;
}

/* ================================ 运行时 ================================ */

function buildRuntime(config, logger) {
  const acTok = resolveToken(config, 'ac');
  const ac = createAcFromConfig(config, acTok.token, { logger });
  logger.event('startup', {
    ac: `did:${config.ac.did}`,
    acIp: config.ac.ip,
    acCredSource: acTok.source, // 只记录「从哪来的」，不含 token 本身
    backend: config.humidifier.backend,
  });

  let hum;
  if (config.humidifier.backend === 'plug') {
    const plugTok = resolveToken(config, 'plug');
    hum = createHumidifier(config, { token: plugTok.token, logger });
    logger.event('startup', {
      plug: `did:${config.humidifier.plug.did}`,
      plugIp: config.humidifier.plug.ip,
      plugCredSource: plugTok.source,
    });
  } else {
    hum = createHumidifier(config, { logger });
  }

  return {
    ac,
    hum,
    async close() {
      await ac.rpc.close();
      if (hum && hum.rpc) await hum.rpc.close();
    },
  };
}

/**
 * 只读诊断。输出格式**固定为「一行一个 key=value」**，机器可读、也方便用户在拔插加湿器时直接对照：
 *
 *   ac.did / ac.model / ac.fw
 *   ac.humidity / ac.temperature / ac.on / ac.mode
 *   plug.did / plug.on / plug.power / plug.temperature
 *   threshold.onBelow / threshold.offAbove / minToggleGapSec / dryRun
 *
 * 判定「插座负载是不是加湿器」的唯一无歧义办法：拔掉/插上加湿器，看 `plug.power` 是否跟着跳变。
 * 失败不吞：写成 `key=ERR:<code>`。
 */
async function diag(config, logger) {
  const rt = buildRuntime(config, logger);
  const kv = {};
  const put = (k, v) => { kv[k] = v; logger.raw(`${k}=${v}`); };
  const putErr = (k, e) => put(k, `ERR:${e && e.code ? e.code : 'ERROR'}`);

  try {
    logger.raw('=== 只读诊断（不发任何写命令）· 一行一个 key=value ===');
    if (config.humidifier.backend === 'plug') {
      logger.raw('# 拔插加湿器时对照 plug.power（该插座上的 ≈110W 负载已实测不是加湿器，见 README §9）');
    } else {
      logger.raw(`# backend=ble：ble.available/ble.rssi 来自 ${(config.humidifier.ble && config.humidifier.ble.cli && config.humidifier.ble.cli.scanSeconds) || 20}s 主动扫描；read/toggle 当前会以 exit 3 报 NOT_READY`);
    }

    try {
      const ident = await rt.ac.rpc.identify();
      put('ac.did', `did:${ident.did}`);
      put('ac.model', (ident.info && ident.info.model) || 'unknown');
      put('ac.fw', (ident.info && ident.info.fw_ver) || 'unknown');
    } catch (e) {
      putErr('ac.info', e);
    }

    try {
      const env = await rt.ac.readEnv();
      put('ac.humidity', env.humidity);
      put('ac.temperature', env.temperature === null ? 'null' : env.temperature);
      put('ac.on', env.on);
      put('ac.mode', `${env.mode}(${env.modeName})`);
    } catch (e) {
      putErr('ac.humidity', e);
      putErr('ac.temperature', e);
    }

    put('humidifier.backend', config.humidifier.backend);
    // channel 是 backend 的执行通道（看日志不用猜）：ui→ui、ble→ble、plug→plug、mock→mock
    put('humidifier.channel', (rt.hum && rt.hum.channel) || config.humidifier.backend);
    if (config.humidifier.backend === 'plug') {
      const plugDid = String(config.humidifier.plug.did);
      put('plug.did', `did:${plugDid}`);
      try {
        const st = await rt.hum.readState();
        put('plug.on', st.power);
      } catch (e) {
        putErr('plug.on', e);
      }
      try {
        const r = await rt.hum.rpc.call('get_properties', [
          { did: plugDid, siid: 11, piid: 2 }, // electric-power (W)
          { did: plugDid, siid: 12, piid: 2 }, // temperature (℃)
        ]);
        const list = Array.isArray(r.result) ? r.result : [];
        const pick = (siid, piid) => list.find((x) => x.siid === siid && x.piid === piid);
        for (const [key, siid, piid] of [['plug.power', 11, 2], ['plug.temperature', 12, 2]]) {
          const it = pick(siid, piid);
          if (!it) put(key, 'ERR:MISSING');
          else if (it.code !== undefined && it.code !== 0) put(key, `ERR:${it.code}`);
          else put(key, it.value);
        }
      } catch (e) {
        putErr('plug.power', e);
        putErr('plug.temperature', e);
      }
    } else {
      put('humidifier.did', `did:${config.humidifier.did}`);
      try {
        const p = await rt.hum.probe();
        if (p) {
          put('ble.available', p.available);
          put('ble.rssi', p.rssi === null || p.rssi === undefined ? 'null' : p.rssi);
          put('ble.reason', p.reason);
        }
      } catch (e) {
        putErr('ble.available', e);
      }

      // ★ available ≠ 能用：扫到了只说明「在广播且在 -70 内」，不代表 read/toggle 能干活。
      // 所以把「能力」单独一行输出，别让使用方把 available:true 误读成「BLE 已经能用了」。
      let capRead = 'unknown';
      let capWrite = 'unknown';
      let capReason = '';
      try {
        const st = await rt.hum.readState();
        capRead = 'yes';
        capWrite = 'yes';
        put('humidifier.power', st.power);
        put('humidifier.workmode', st.workmode);
        if (st.level !== null) put('humidifier.level', st.level);
        if (st.batteryLevel !== null) put('humidifier.batteryLevel', st.batteryLevel);
        if (st.charging !== null) put('humidifier.charging', st.charging);
      } catch (e) {
        capRead = 'no';
        putErr('humidifier.power', e);
        const statusCode = e.statusCode || null;
        const reason = (e.statusFields && e.statusFields.reason) || statusCode || e.code || 'error';
        capReason = reason;
        // 认证未打通是同一把锁：read 不通，toggle 必然也不通；其它错误不下这个结论
        if (e.code === 'BLE_NOT_READY' || statusCode === 'NOT_READY') capWrite = 'no';
      }
      put('ble.capability', `read:${capRead},write:${capWrite},reason=${capReason || 'ok'}`);
    }

    put('threshold.onBelow', config.threshold.onBelow);
    put('threshold.offAbove', config.threshold.offAbove);
    put('minToggleGapSec', config.minToggleGapSec);
    put('dryRun', config.dryRun);
    return { at: new Date().toISOString(), kv };
  } finally {
    await rt.close();
  }
}

/* ================================ 循环 ================================ */

function nextWaitMs(rec, config) {
  const poll = Math.max(1, config.pollIntervalSec) * 1000;
  if (rec.backoffUntil) {
    const left = Date.parse(rec.backoffUntil) - Date.now();
    if (left > 0) return Math.min(poll, left + 1000);
  }
  return poll;
}

async function sleepInterruptible(ms, isStopped) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (isStopped()) return;
    await sleep(Math.min(200, until - Date.now()));
  }
}

async function loop({ config, deps, logger }) {
  let stop = false;
  const onSig = (sig) => { stop = true; logger.info(`收到 ${sig}，本轮结束后退出`); };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);

  let last = null;
  while (!stop) {
    last = await runOnce({ config, deps });
    if (stop) break;
    const waitMs = nextWaitMs(last, config);
    logger.info(`下一轮 ${Math.round(waitMs / 1000)}s 后（pollIntervalSec=${config.pollIntervalSec}）`);
    await sleepInterruptible(waitMs, () => stop);
  }
  return last;
}

/* ================================= CLI ================================= */

const USAGE = `mi_humid controller — 读空调湿度 → 回差 → 开关加湿器

用法：
  node controller.js [--once] [--dry-run|--execute] [--config <path>] [--quiet]
  node controller.js --diag          只读诊断（身份 + 湿度 + 插座功率），不发写命令
  node controller.js --help

开关：
  --once        只跑一轮（计划任务用这个）
  --dry-run     只判定不下发（config.json 里 dryRun 默认就是 true）
  --execute     真下发（会写状态并回读确认）。★ backend=plug 时本参数会被硬闸拒绝（exit 1），
                原因：实测该插座上的 ≈110W 负载不是加湿器 + JS03 带电池断电≠停工。真执行器用 backend=ble
  --config      指定配置文件（默认 ./config.json）
  --quiet       不打印人读行（JSONL 照写）
  --diag        只读诊断（不受闸门限制）
  --backend=ui|ble|plug|mock  覆盖 config.humidifier.backend（ui=ADB 点米家 UI，已实测可用）

退出码：0 成功 / 1 启动错误或闸门拒绝（PLUG_EXECUTE_REFUSED）/ 2 本轮失败 / 3 已有实例在跑`;

function parseArgs(argv) {
  const a = { once: false, dryRun: null, execute: false, diag: false, config: null, help: false, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--once') a.once = true;
    else if (x === '--dry-run') a.dryRun = true;
    else if (x === '--execute') a.execute = true;
    else if (x === '--diag') a.diag = true;
    else if (x === '--quiet') a.quiet = true;
    else if (x === '--reset-backoff') a.resetBackoff = true; // 手动调试：先清 backoff 残留，否则会被跳过
    else if (x === '--help' || x === '-h') a.help = true;
    else if (x === '--config') { a.config = argv[++i]; if (!a.config) throw new Error('--config 后面要跟路径'); }
    else if (x.startsWith('--config=')) a.config = x.slice('--config='.length);
    else if (x.startsWith('--backend=')) a.backend = x.slice('--backend='.length); // 值由 applyBackendOverride 应用
    else if (x.startsWith('--humidity-source=')) a.humiditySource = x.slice('--humidity-source='.length); // ac(默认)|sensor(ble 温湿度计)
    else throw new Error(`未知参数：${x}（用 --help 看用法）`);
  }
  return a;
}

/**
 * --humidity-source=ac|sensor：sensor = 用 BLE 温湿度计（run-logs/ble-env-latest.json，由 gateway/ble-env-read.js 写）
 * 覆盖空调 4.9 的湿度读数；ac = 默认（一直用的）。
 */
function applyHumiditySource(config, args) {
  const src = args && args.humiditySource;
  if (!src) return config;
  const norm = src === 'sensor' ? 'ble' : src;
  if (norm !== 'ac' && norm !== 'ble') throw new Error(`--humidity-source 只能是 ble|ac（sensor 视作 ble），收到 ${src}`);
  const c = { ...config, control: { ...(config.control || {}), humiditySource: norm } };
  return c;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) { console.log(USAGE); return 0; }

  const config = applyHumiditySource(applyBackendOverride(loadConfig(args.config), argv), args); // --backend=... 与 --humidity-source=ac|sensor 覆盖 config

  if (args.resetBackoff) {
    try {
      // eslint-disable-next-line global-require
      const { loadState, saveState } = require('./lib/state.js');
      const s = await loadState(config.stateFile || 'state.json');
      s.backoffUntil = null;
      s.consecutiveFailures = 0;
      await saveState(config.stateFile || 'state.json', s);
      console.log('[mi-humid] --reset-backoff：已清空 backoffUntil / consecutiveFailures');
    } catch (e) {
      console.error(`[mi-humid] --reset-backoff 失败：${e.message}`);
    }
  }
  const dryRun = args.execute ? false : (args.dryRun === true ? true : !!config.dryRun);
  const logger = createLogger({ logDir: config.logDir, echo: !args.quiet });

  if (args.diag) {
    await diag(config, logger); // 只读诊断不受闸门限制（它不发任何写命令）
    return 0;
  }

  // ★ 硬闸：backend=plug + 真下发 → 直接拒绝，且**在建立任何连接/发任何 miio 包之前**返回
  try {
    assertExecuteAllowed(config, dryRun);
  } catch (e) {
    if (e.code === 'PLUG_EXECUTE_REFUSED') {
      console.error(`[mi-humid] 拒绝执行（exit 1）：${e.message}`);
      return 1;
    }
    throw e;
  }

  let release = null;
  try {
    release = acquireLock(config.lockFile);
  } catch (e) {
    if (e.code === 'LOCKED') {
      console.error(`[mi-humid] ${e.message}`);
      return 3;
    }
    throw e;
  }

  let rt = null;
  try {
    rt = buildRuntime(config, logger);
    const deps = {
      readAcEnv: () => rt.ac.readEnv(),
      // BLE 温湿度计：订阅网关 6053 的广播，拿到一条湿度就返回（内部有单飞锁/优雅断开/AC 兜底在上层做）
      readBleEnv: () => {
        // eslint-disable-next-line global-require
        const { readBleEnvLive } = require('./gateway/ble-env-live.js');
        const be = (config.sensors && config.sensors.bleEnv) || {};
        return readBleEnvLive({
          host: be.host || '192.168.3.34',
          port: be.port || 6053,
          mac: be.mac || undefined,
          maxMs: Number.isFinite(be.readTimeoutMs) ? be.readTimeoutMs : 22000,
        });
      },
      humidifier: rt.hum,
      state: {
        load: () => loadState(config.stateFile),
        save: (s) => saveState(config.stateFile, s),
      },
      logger,
      dryRun,
      now: () => Date.now(),
    };

    if (args.once) {
      const rec = await runOnce({ config, deps });
      return rec.ok ? 0 : 2;
    }
    const rec = await loop({ config, deps, logger });
    return rec && rec.ok === false ? 2 : 0;
  } finally {
    if (rt) await rt.close();
    if (release) release();
  }
}

module.exports = {
  runOnce,
  finalize,
  loop,
  nextWaitMs,
  parseArgs,
  applyHumiditySource,
  buildRuntime,
  diag,
  assertExecuteAllowed,
  PLUG_EXECUTE_REFUSAL,
  CAPABILITY_UNAVAILABLE,
  USAGE,
};

if (require.main === module) {
  main()
    .then((code) => { process.exitCode = typeof code === 'number' ? code : 0; })
    .catch((e) => {
      console.error(`[mi-humid] 失败：${e.code ? `${e.code} ` : ''}${e.message}`);
      if (e.attempts) console.error('[mi-humid] 尝试记录：', JSON.stringify(e.attempts, null, 2));
      process.exitCode = 1;
    });
}
