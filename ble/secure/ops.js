#!/usr/bin/env node
'use strict';
/**
 * ops.js — 业务操作层（readAll / setWorkmode），只依赖 session
 *
 * 只允许写 **4.1 workmode**（硬约束）；4.2 level / 4.3 dis-humidity 只读。
 * 缺失属性一律 `null`，**绝不用 0 兜底**（0 会被下游当成"关"或"0%"）。
 */

const { makeError } = require('./codec.js');

const READ_PIIDS = ['4.1', '4.8', '4.9', '4.2', '4.3'];
const WORKMODE_OFF = 0;
const WORKMODE_ON = 5;
// 抓包实证：piid1 是枚举而不是布尔 —— 0=Off，1..4=L1..L4（**都是开**），5=On
const WORKMODE_LABELS = { 0: 'off', 1: 'on:L1', 2: 'on:L2', 3: 'on:L3', 4: 'on:L4', 5: 'on' };

/** 是否在运行：只有 0（Off）才算关闭；1..5 都是运行中 */
function isRunning(workmode) {
  return typeof workmode === 'number' && workmode !== WORKMODE_OFF;
}

/**
 * 读全部关心的属性。
 * @param {object} session  createSession() 的返回
 * @param {object} [o]
 * @param {string[]} [o.piids]
 * @param {number} [o.maxPolls]
 * @returns {Promise<{props: Record<string, number|null>, missing: string[], polls: number, workmodeLabel: string|null}>}
 *          注意：`props` 里**每个请求的 key 都存在**，没读到就是 null。
 */
async function readAll(session, { piids = READ_PIIDS, maxPolls = 6, fresh = true } = {}) {
  const r = await session.readProps(piids, { maxPolls, fresh });
  const props = {};
  const sources = {};
  for (const k of piids) {
    props[k] = r.props[k] === undefined ? null : r.props[k];
    // 'poll' = 主动轮询拿到的新鲜值；'none' = 没读到
    sources[k] = props[k] === null ? 'none' : 'poll';
  }
  const wm = props['4.1'];
  return {
    props,
    sources,
    missing: piids.filter((k) => props[k] === null),
    polls: r.polls,
    workmodeLabel: wm === null || wm === undefined ? null : (WORKMODE_LABELS[wm] || `unknown(${wm})`),
  };
}

/**
 * 设置 workmode：**先读回 → 写 → 再读回确认**；不一致抛 BLE_WRITE_NOT_APPLIED。
 * @param {object} session
 * @param {number} value 0 或 5（其它档位本设备未验证，直接拒）
 * @param {object} [o]
 * @param {number} [o.confirmPolls=6]
 * @returns {Promise<{ok:true, target:number, before:number|null, observed:number, verified:'readback', ccmCounter:number}>}
 */
async function setWorkmode(session, value, {
  confirmPolls = 6,
  waitSec = 0,          // 未显式给时按方向取默认（见下）
  pollSec = 5,
  waitSecOn = 0,       // 开：实测 42s（冷启动）；由调用方（plan/MI_WAIT_ON）传入
  waitSecOff = 0,      // 关：实测 ≤5s；由 MI_WAIT_OFF 传入
  onSample = null,
} = {}) {
  // 官方规范：4.1 是 uint8 枚举 0=Off / 1..4=L1..L4（本机只有 1/2/3 三种喷雾模式）/ 5=On
  // 5 的语义大概率是"开机并恢复上次档位"，所以**回读不等于 5 是正常的**（会归一化成 1/2/3）。
  if (![0, 1, 2, 3, 4, 5].includes(value)) {
    throw makeError('BLE_WORKMODE_UNSUPPORTED', `只允许写 4.1 = 0..5（0=Off，1..3=喷雾档，5=On），收到 ${value}`);
  }
  const beforeRead = await readAll(session, { piids: ['4.1'], maxPolls: 3 });
  const beforeHash = (beforeRead.frames || []).length ? beforeRead.frames[beforeRead.frames.length - 1].hash : null;
  const before = beforeRead;
  const beforeValue = before.props['4.1'];

  session.drain(); // ★ 丢掉写前入队的历史通知
  // 写前状态与目标相同 → 即使写完"读回一致"也不能算 applied（设备本来就是这个状态，属于假阳性）
  // already 必须**值严格相等**：写 2 而设备在 L1 是"档位要变"，不是 already。
  // （按电源态判会把 01→02 这种档位变化整体吃掉，实测踩过：target=2 被判 already，导致根本没验档位）
  const already = beforeValue === value;

  const w = await session.writeProperty(1, value);

  // ── 写后**轮询等待**：开/关走不同路径（实测 开≈42s 排队、关≤5s 立即），同步断言必然假失败
  const effectiveWaitSec = Number.isFinite(waitSec) && waitSec > 0 ? waitSec : (value === 0 ? waitSecOff : waitSecOn);
  const matches = (v) => (v === null || v === undefined ? false
    : value === 0 ? v === 0
      : value === 5 ? v !== 0
        : v === value);

  if (effectiveWaitSec > 0) {
    const t0 = Date.now();
    let elapsed = 0;
    let last = null;
    while (elapsed < effectiveWaitSec) {
      await sleep(Math.min(pollSec * 1000, 15000));
      elapsed = Math.round((Date.now() - t0) / 1000);
      try {
        const r = await readAll(session, { piids: ['4.1'], maxPolls: 3 });
        last = r.props['4.1'];
      } catch (_) {
        last = null; // 读失败不中断等待
      }
      if (opts.onSample) opts.onSample({ t: elapsed, value: last });
      if (matches(last)) {
        return {
          ok: true,
          status: 'applied',
          evidence: 'applied',
          latencySec: elapsed,
          direction: value === 0 ? 'off' : 'on',
          observed: last,
          before: beforeValue,
          target: value,
          targetIsOn: value !== 0,
          ack: w.acked !== false,
          postWrite: w.postWrite || [],
          sawPropertyResponse: w.sawPropertyResponse === true,
        };
      }
    }
    // 超时：**不是 rejected**（rejected 暗示设备拒绝；我们已知它只是慢）
    const e = makeError('BLE_WRITE_NOT_APPLIED',
      `写 4.1=${value} 后 ${effectiveWaitSec}s 内未达到目标（最后读到 ${last}）；设备可能有更长执行延迟，请延长 waitSec`,
      { target: value, observed: last, before: beforeValue, waitSec: effectiveWaitSec, direction: value === 0 ? 'off' : 'on' });
    e.status = 'timeout';
    e.reason = 'no_state_change_within_window';
    e.evidence = 'none';
    e.latencySec = elapsed;
    e.direction = value === 0 ? 'off' : 'on';
    e.ack = w.acked !== false;
    throw e;
  }

  const after = await readAll(session, { piids: ['4.1'], maxPolls: confirmPolls });
  const observed = after.props['4.1'];
  const observedSource = (after.sources || {})['4.1'] || (observed === null ? 'none' : 'poll');
  const afterHash = (after.frames || []).length ? after.frames[after.frames.length - 1].hash : null;
  // 快照是否真的变了（与 ack 是两件事：ack=受理，stateChanged=观察到状态变化）
  const stateChanged = beforeHash !== null && afterHash !== null ? beforeHash !== afterHash : null;

  // 三态：applied（回读到目标值）/ unknown（没有回读证据 —— 不能当成失败）/ rejected（明确读到别的值）
  if (observed === null || observed === undefined) {
    if (after.sawOnlyStale) {
      const e = makeError('BLE_SNAPSHOT_STALE',
        `写 4.1=${value} 后设备只重发了同一份缓存快照（明文 counter 未变），拿不到新读数；before=${beforeValue}`,
        { target: value, observed: null, before: beforeValue, status: 'stale_snapshot', stateChanged, reason: 'stale_snapshot', ccmCounter: w.ccmCounter });
      throw e;
    }
    const e = makeError('BLE_WRITE_RESULT_UNKNOWN',
      `写 4.1=${value} 已发出，但写后没有拿到 4.1 的回读（设备未在该轮通知里报 piid1）；before=${beforeValue}`,
      { target: value, observed: null, before: beforeValue, status: 'unknown', stateChanged, reason: 'no_snapshot', ccmCounter: w.ccmCounter });
    throw e;
  }
  const targetIsOn = value !== 0;
  // 写具体档位（1..4）必须**值相等**；只有 5=On 允许被归一化成 1..4（规范：5=开机并恢复上次档位）
  const okByPower = observed !== null && observed !== undefined
    && (value === 0 ? observed === 0
      : value === 5 ? observed !== 0
        : observed === value);
  if (observedSource === 'stale' && !okByPower) {
    const e = makeError('BLE_SNAPSHOT_STALE',
      `写 4.1=${value} 后只收到重复快照（设备仍在报 ${observed}）；ack=${w.acked === false ? 0 : 1} 说明写被受理，但快照未刷新，不能据此判"写失败"；before=${beforeValue}`,
      { target: value, observed, before: beforeValue, status: 'stale_snapshot', stateChanged: false, reason: 'stale_snapshot', ccmCounter: w.ccmCounter });
    throw e;
  }
  if (!okByPower) {
    throw makeError('BLE_WRITE_NOT_APPLIED',
      `写 4.1=${value} 后回读到 ${observed}（目标=${targetIsOn ? '开(非0)' : '关(0)'}）；before=${beforeValue}`,
      { target: value, observed, before: beforeValue, status: 'rejected', stateChanged, reason: observed === beforeValue ? 'no_state_change' : 'state_differs', ccmCounter: w.ccmCounter });
  }
  return {
    ok: true,
    // already：写前就是目标值，本轮的"回读一致"不构成写入生效的证据（只能说明设备没变）
    status: already ? 'already' : 'applied',
    targetIsOn,
    stateChanged: already ? false : true,
    reason: already ? 'already_target' : 'applied',
    target: value,
    before: beforeValue,
    observed,
    verified: 'readback',
    ccmCounter: w.ccmCounter,
    plainCounter: w.plainCounter,
    ack: w.acked !== false,
    postWrite: w.postWrite || [],
    sawPropertyResponse: w.sawPropertyResponse === true,
    contaminated: w.contaminated === true,
    ackConsumedByWaiter: w.ackConsumedByWaiter === true,
  };
}

/**
 * 整包 dump：主动轮询一次，把明文里**所有** TLV 记录原样返回（不挑 piid）。
 * 用途：确认包里到底有哪些 piid、锚点（4.8 电量）是否对得上、4.1 是否真在包里。
 * @returns {Promise<{records:Array<{siid:number,piid:number,len:number,type:number,typeName:string,value:number|null,raw:string}>,
 *                    count:number, len:number, complete:boolean, rawPlain:string, rawFrame:string, ccmCounter:number, src:string}>}
 */
async function readAllRecords(session, { maxFrames = 4 } = {}) {
  // 回执帧（flag=1、不含 piid1、len 很小）不是快照：跳过并继续等（真机实测 0b200200…）
  const isResponseFrameLike = (x) => x && x.flag === 1 && !(x.props || []).some((p) => p.piid === 1);
  let f = await session.pollOnce({ fresh: true });
  let skipped = 0;
  while (isResponseFrameLike(f) && skipped < maxFrames) { skipped += 1; f = await session.pollOnce({ fresh: false }); }
  return {
    records: f.props.map((p) => ({
      siid: p.siid,
      piid: p.piid,
      len: p.len,
      type: p.type,
      typeName: p.typeName,
      value: p.value,
      raw: p.raw,
    })),
    count: f.count,
    len: f.len,
    complete: f.complete,
    rawPlain: f.rawPlain,
    rawFrame: f.raw,
    ccmCounter: f.ccmCounter === undefined ? null : f.ccmCounter,
    plainCounter: f.counter,
    src: f.src || 'poll',
  };
}

/**
 * 对时：写 `4.7 unixtime`（type 0x50，本地 UTC 秒）。
 * 依据：米家每条业务会话都会先对一次时（btsnoop_hci_9.log 3.094s 那帧就是 piid7）；
 * 若设备把"时间未同步"当作写 workmode 的前置条件，不对时就会静默丢写。
 * @param {object} session
 * @param {object} [o]
 * @param {number} [o.now] 覆盖时间戳（测试用）
 * @param {boolean} [o.confirm=true] 写完等一次推送确认
 * @returns {Promise<{ok:boolean, unixtime:number, confirmed:boolean, ccmCounter:number}>}
 */
async function syncTime(session, { now = null, confirm = true } = {}) {
  const ts = now === null ? Math.floor(Date.now() / 1000) : now;
  const w = await session.writeProperty(7, ts, { type: 0x50 });
  let confirmed = false;
  if (confirm) {
    try {
      await session.pollOnce({ fresh: true }); // 对时后等一次推送，确认设备还在正常上报
      confirmed = true;
    } catch (_) { /* 没等到也不算致命，交给后续步骤判断 */ }
  }
  return { ok: true, unixtime: ts, confirmed, ccmCounter: w.ccmCounter };
}

/**
 * 写前对齐明文 counter：设备侧 counter 看起来是**全局单调**（快照里 0x11→0x20→0x34 跨会话增长），
 * 而我们的实现每个会话都从 2 起 —— 若设备按"必须大于上次"校验，我们的帧会被当成重放（照回 ack 但业务丢弃）。
 * 做法：先读一帧快照拿到当前 counter，再把 txPlain 设为 counter+1。
 * @returns {Promise<number>} 对齐后的明文 counter
 */
async function alignPlainCounter(session, { minExpected = 2, lastKnown = null, tolerateRatio = 0.25 } = {}) {
  // 必须用带回执帧过滤的读：pollOnce 已保证返回快照，但这里再借 readAllRecords 拿一层语义化结果
  const r = await readAllRecords(session);
  const raw = r.plainCounter === undefined || r.plainCounter === null ? null : r.plainCounter;
  if (raw === null) {
    const e = makeError('ALIGN_SUSPICIOUS', '拿不到快照的明文 counter，拒绝写', { counter: null });
    throw e;
  }
  const next = raw + 1;
  // 自校验：太小 / 比已知量级骤降 → 判为可疑，拒绝写（宁可失败也不发一个"像重放"的帧）
  const tooSmall = next < minExpected;
  const collapsed = Number.isInteger(lastKnown) && lastKnown > 0 && next < lastKnown * tolerateRatio;
  if (tooSmall || collapsed) {
    const e = makeError('ALIGN_SUSPICIOUS',
      `取到的明文 counter 可疑：snapshot=${raw} next=${next}` +
      (collapsed ? `（上一轮已知量级 ${lastKnown}，骤降）` : '') +
      '；拒绝写，避免发出与设备期望不符（会被当重放丢弃）的帧',
      { counter: next, snapshotCounter: raw, lastKnown });
    throw e;
  }
  session.setPlainCounter(next);
  return next;
}

/**
 * 长时间监视某个属性，用于判定"设备延迟执行"。
 * 每 `intervalSec` 秒读一次，直到超时或**值发生变化**。
 * @param {object} session
 * @param {object} o
 * @param {number} o.seconds      总时长（如 240）
 * @param {number} o.intervalSec  读取间隔（如 15）
 * @param {string} [o.piid='4.1']
 * @param {Function} [o.sleep]    可注入（测试用，默认 setTimeout）
 * @param {Function} [o.onSample] 每次采样的回调
 * @returns {Promise<{baseline:string|null, detected:boolean, firstChangeAtSec:number|null, samples:Array}>}
 */
async function watchProperty(session, { seconds = 240, intervalSec = 15, piid = '4.1', sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onSample = null } = {}) {
  const samples = [];
  const t0 = Date.now();
  let baseline = null;
  let detected = false;
  let firstChangeAtSec = null;
  let elapsed = 0;

  // 先取基线（不占用间隔）
  const first = await readAll(session, { piids: [piid], maxPolls: 3 });
  baseline = first.props[piid];
  samples.push({ t: 0, value: baseline });
  if (onSample) onSample({ t: 0, value: baseline });

  const stepMs = Math.max(50, Math.round(intervalSec * 1000));
  while (elapsed < seconds) {
    await sleep(stepMs);
    elapsed = Math.round((Date.now() - t0) / 1000);
    let v = null;
    try {
      const r = await readAll(session, { piids: [piid], maxPolls: 3 });
      v = r.props[piid];
    } catch (_) {
      v = null; // 读失败不中断监视（设备可能在忙）
    }
    samples.push({ t: elapsed, value: v });
    if (onSample) onSample({ t: elapsed, value: v });
    if (baseline !== null && v !== null && v !== baseline) {
      detected = true;
      firstChangeAtSec = elapsed;
      break;
    }
  }
  return { baseline, detected, firstChangeAtSec, samples, piid };
}

module.exports = {
  readAll,
  readAllRecords,
  watchProperty,
  alignPlainCounter,
  syncTime,
  setWorkmode,
  READ_PIIDS,
  WORKMODE_OFF,
  WORKMODE_ON,
  WORKMODE_LABELS,
  isRunning,
};
