'use strict';
/**
 * ac.js — 空调整合读数（湿度数据源）
 *
 * 全部坐标来自 t8 实测 + 官方 spec（miio/raw/miot-spec-ac.json）：
 *   4.9  relative-humidity  percentage  [0,100,1]  实测 60   → 整数百分比，**不需要 /100**
 *   4.7  temperature        celsius     [-30,100,0.1] 实测 23.4 → 已经是浮点，**不要 /10**
 *   2.1  on                 bool
 *   2.2  mode               2冷 3抽湿 4送风 5制热 6关
 *
 * 空调关机（2.1=false / 2.2=6）时湿度照样上报，所以不用等它开机。
 * 失败必须抛错（带 code），绝不返回 0 —— 0% 会被下游当成「极度干燥」直接开加湿器。
 */

const { MiioRpc } = require('./lib/rpc.js');
const { asEventFn } = require('./lib/log.js');

const MODE_NAMES = { 2: 'cool', 3: 'dry', 4: 'fan', 5: 'heat', 6: 'off' };

const HUMIDITY_RANGE = [0, 100];
const TEMPERATURE_RANGE = [-30, 100];

function makeError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

/**
 * 湿度换算：spec 的 value-range 是 [0, 100, 1]，step=1，所以 scale=1（原样取整）。
 * 保留这个函数是为了「单位换算有唯一出入口」，将来换设备（比如 0.1 精度）只改这里。
 */
function normalizeHumidity(raw) {
  if (typeof raw !== 'number' || Number.isNaN(raw)) {
    throw makeError('AC_BAD_HUMIDITY', `空调湿度不是数字：${JSON.stringify(raw)}`);
  }
  if (raw < HUMIDITY_RANGE[0] || raw > HUMIDITY_RANGE[1]) {
    throw makeError('AC_HUMIDITY_OUT_OF_RANGE',
      `空调湿度 ${raw} 超出 spec 范围 [${HUMIDITY_RANGE.join(', ')}]；不猜换算系数，直接报错（避免把 0/mis-scaled 值当真实湿度）`,
      { raw });
  }
  return Math.round(raw);
}

function normalizeTemperature(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || Number.isNaN(raw)) {
    throw makeError('AC_BAD_TEMPERATURE', `空调温度不是数字：${JSON.stringify(raw)}`);
  }
  if (raw < TEMPERATURE_RANGE[0] || raw > TEMPERATURE_RANGE[1]) {
    throw makeError('AC_TEMPERATURE_OUT_OF_RANGE', `空调温度 ${raw} 超出 spec 范围 [${TEMPERATURE_RANGE.join(', ')}]`, { raw });
  }
  return Math.round(raw * 10) / 10; // 18.34 → 18.3，只处理浮点尾巴，不做 /10
}

/**
 * @param {object} o
 * @param {MiioRpc} o.rpc
 * @param {string|number} o.did
 * @param {object} o.props   config.ac.props（坐标从这里来，不硬编码）
 * @param {Function} [o.logger]
 */
function createAc({ rpc, did, props, logger = () => {} }) {
  const emit = asEventFn(logger);
  const P = {
    humidity: { siid: 4, piid: 9, ...(props && props.humidity) },
    temperature: { siid: 4, piid: 7, ...(props && props.temperature) },
    on: { siid: 2, piid: 1, ...(props && props.on) },
    mode: { siid: 2, piid: 2, ...(props && props.mode) },
  };
  const key = (p) => `${p.siid}.${p.piid}`;

  /**
   * 读一轮环境量。rpc 层已经做过「超时 2s + 3 次重试 + 每次重新握手」。
   * @returns {Promise<{humidity:number, temperature:number|null, on:boolean|null, mode:number|null, modeName:string|null, raw:object, attempts:number}>}
   */
  async function readEnv() {
    const items = ['humidity', 'temperature', 'on', 'mode'].map((k) => ({
      did: String(did),
      siid: P[k].siid,
      piid: P[k].piid,
    }));
    let r;
    try {
      r = await rpc.call('get_properties', items);
    } catch (e) {
      throw makeError(e.code || 'AC_READ_FAILED', `读空调属性失败：${e.message}`, { attempts: e.attempts });
    }
    const list = Array.isArray(r.result) ? r.result : [];
    if (!list.length) throw makeError('AC_EMPTY_RESULT', '空调 get_properties 返回空结果');

    const byKey = new Map();
    for (const it of list) {
      if (!it || typeof it !== 'object') continue;
      if (it.code !== undefined && it.code !== 0) {
        throw makeError('AC_PROP_ERROR',
          `空调属性 ${it.siid}.${it.piid} 返回 code=${it.code}（不是 0，拒绝当成 0 值继续用）`,
          { siid: it.siid, piid: it.piid, deviceCode: it.code });
      }
      byKey.set(`${it.siid}.${it.piid}`, it.value);
    }

    const hKey = key(P.humidity);
    if (!byKey.has(hKey)) throw makeError('AC_MISSING_HUMIDITY', `空调应答里没有 ${hKey}（relative-humidity）`);
    const humidity = normalizeHumidity(byKey.get(hKey));

    const tKey = key(P.temperature);
    const temperature = byKey.has(tKey) ? normalizeTemperature(byKey.get(tKey)) : null;

    const onKey = key(P.on);
    const on = byKey.has(onKey) ? Boolean(byKey.get(onKey)) : null;

    const mKey = key(P.mode);
    const mode = byKey.has(mKey) && typeof byKey.get(mKey) === 'number' ? byKey.get(mKey) : null;

    emit('ac_read', { device: rpc.label, humidity, temperature, mode });
    return {
      humidity,
      temperature,
      on,
      mode,
      modeName: mode !== null ? (MODE_NAMES[mode] || `mode${mode}`) : null,
      raw: Object.fromEntries(byKey),
      attempts: r.attempts ? r.attempts.length : 0,
    };
  }

  return { readEnv, rpc, props: P };
}

/** 便捷构造：从 config 直接建一个空调读取器（token 由调用方解析好传进来） */
function createAcFromConfig(config, token, { logger = () => {} } = {}) {
  const udp = config.udp || {};
  const rpc = new MiioRpc({
    ip: config.ac.ip,
    token,
    did: config.ac.did,
    timeoutMs: udp.timeoutMs,
    retries: udp.retries,
    minGapMs: udp.minGapMs,
    label: `did:${config.ac.did}`,
    logger,
  });
  return createAc({ rpc, did: config.ac.did, props: config.ac.props, logger });
}

module.exports = {
  createAc,
  createAcFromConfig,
  normalizeHumidity,
  normalizeTemperature,
  MODE_NAMES,
  makeError,
};
