#!/usr/bin/env node
'use strict';
/**
 * plan.js —— 一次连接内顺序执行多步（read / toggle）
 *
 * 为什么要它：真机实测**连续重连会被设备拒在第 11 步**（`expect-remote-key` 收不到 sub 0x0D）。
 * 成功那次前面的连接间隔约 16s，紧跟着重连的基本都失败。
 * 所以「四条命令各连一次」在现场几乎必然撞冷却；改成「一次认证 → 多步执行」最稳。
 *
 * 步骤语法（| 分隔）：
 *   read 4.1,4.8,4.9       读到就输出 PROP 行 + PROP_SRC
 *   toggle 5 / toggle 0    声明 → 写 → 主动轮询回读确认
 *
 * 输出：
 *   STEP 1 read 4.1
 *   PROP 4.1=1
 *   PROP_SRC 4.1=poll
 *   READ_DONE n=1
 *   STEP 2 toggle 5
 *   TOGGLE_REQUEST workmode=5
 *   RESULT ok=1 target=5 observed=5 verified=readback status=applied
 *
 * 退出码：0 全部成功 / 3 登录未成功 / 5 有步骤未确认（unknown|rejected）/ 64 参数错
 */

const { createSession } = require('./session.js');
const { readAll, readAllRecords, syncTime, setWorkmode, alignPlainCounter, watchProperty, WORKMODE_LABELS } = require('./ops.js');
const { makeError } = require('./codec.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {string} spec 例如 "read 4.1,4.8 | toggle 5 | read 4.1"
 * @returns {Array<{kind:'read', props:string[]} | {kind:'toggle', value:number}>}
 */
function parsePlan(spec) {
  const steps = String(spec || '')
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [cmd, arg] = s.split(/\s+/);
      if (cmd === 'read') {
        const props = String(arg || '').split(',').map((x) => x.trim()).filter(Boolean);
        if (!props.length) throw makeError('BAD_ARGS', `read 需要属性列表：${s}`);
        for (const p of props) {
          if (!/^4\.(1|2|3|4|5|6|7|8|9|10)$/.test(p) && !/^4\.\d+$/.test(p)) {
            throw makeError('BAD_PROPERTY', `不认识的属性：${p}`);
          }
        }
        return { kind: 'read', props };
      }
      if (cmd.startsWith('watch')) {
        // watch <秒> [间隔秒]；默认 240s / 15s（用于"写后等设备执行"）
        // ⚠ cmd 只含第一个 token（'watch'），参数在 s 的剩余部分里
        const parts = s.split(/\s+/).slice(1);
        const sec = parts[0] === undefined ? 240 : Number(parts[0]);
        const gap = parts[1] === undefined ? 5 : Number(parts[1]);
        if (!Number.isFinite(sec) || sec <= 0) throw makeError('BLE_BAD_ARGS', `watch 需要正数秒，收到 ${parts[0]}`);
        if (!Number.isFinite(gap) || gap <= 0) throw makeError('BLE_BAD_ARGS', `watch 间隔必须是正数，收到 ${parts[1]}`);
        return { kind: 'watch', seconds: sec, intervalSec: gap };
      }
      if (cmd === 'records' || cmd === 'readall') {
        return { kind: 'records' };
      }
      if (cmd.startsWith('linkstat')) {
        const parts = s.split(/\s+/).slice(1);
        const sec = parts[0] === undefined ? 300 : Number(parts[0]);
        if (!Number.isFinite(sec) || sec <= 0) throw makeError('BLE_BAD_ARGS', `linkstat 需要正数秒，收到 ${parts[0]}`);
        return { kind: 'linkstat', seconds: sec };
      }
      if (cmd.startsWith('cycle')) {
        const parts = s.split(/\s+/).slice(1);
        const on = parts[0] === undefined ? 1 : Number(parts[0]);
        const off = parts[1] === undefined ? 0 : Number(parts[1]);
        if (![0, 1, 2, 3, 4, 5].includes(on) || ![0, 1, 2, 3, 4, 5].includes(off)) {
          throw makeError('BLE_BAD_ARGS', `cycle 需要 0..5，收到 ${parts[0]} ${parts[1]}`);
        }
        return { kind: 'cycle', on, off };
      }
      if (cmd === 'linkcheck') {
        return { kind: 'linkcheck' };
      }
      if (cmd === 'mirror') {
        return { kind: 'mirror' };
      }
      if (cmd === 'restore' || cmd === 'restore-original') {
        return { kind: 'restore' };
      }
      if (cmd === 'align' || cmd === 'alignctr') {
        return { kind: 'align' };
      }
      if (cmd === 'reconnect' || cmd === 'relogin') {
        return { kind: 'reconnect' };
      }
      if (cmd === 'sync' || cmd === 'time') {
        return { kind: 'sync' };
      }
      if (cmd === 'toggle') {
        const v = Number(arg);
        // 0=关；1/2/3=喷雾档（本机只有三档）；5=开（恢复上次档位）
        if (![0, 1, 2, 3, 4, 5].includes(v)) throw makeError('BLE_BAD_ARGS', `toggle 只接受 0..5（0=关，1..3=档位，5=开），收到 ${arg}`);
        return { kind: 'toggle', value: v };
      }
      throw makeError('BAD_ARGS', `未知步骤：${s}`);
    });
  if (!steps.length) throw makeError('BAD_ARGS', '空计划');
  return steps;
}

/**
 * 在同一会话里顺序执行计划。
 * @param {object} o
 * @param {object} o.session  createSession() 结果（已含 login）
 * @param {Array} o.steps     parsePlan() 结果
 * @param {number} [o.gapMs=200] 步骤间停顿（给设备喘口气，避免通知粘包）
 * @param {(step:object)=>void} [o.onStep]
 * @returns {Promise<{ok:boolean, steps:Array, failed:number|null}>}
 */
async function runPlan({ session: initialSession, steps, gapMs = 200, onStep = () => {}, reconnect = null, onLog = null }) {
  let session = initialSession;
  const results = [];
  let failed = null;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const n = i + 1;
    if (i > 0 && gapMs) await sleep(gapMs);
    if (step.kind === 'read') {
      try {
        const r = await readAll(session, { piids: step.props });
        const res = { n, kind: 'read', props: r.props, sources: r.sources, missing: r.missing, workmodeLabel: r.workmodeLabel };
        results.push(res);
        onStep(res);
      } catch (e) {
        const res = { n, kind: 'read', ok: false, code: e.code, message: e.message, props: {} };
        results.push(res);
        onStep(res);
        if (failed === null) failed = n;
      }
    } else if (step.kind === 'linkstat') {
      try {
        const r = await session.linkStat({ seconds: step.seconds });
        const res = { n, kind: 'linkstat', ok: true, ...r };
        results.push(res); onStep(res);
      } catch (e) {
        const res = { n, kind: 'linkstat', ok: false, code: e.code || 'LINKSTAT_FAILED', message: e.message };
        results.push(res); onStep(res);
      }
    } else if (step.kind === 'cycle') {
      const tStart = Date.now();
      const log = [];
      try {
        const before = await readAll(session, { piids: ['4.1'], maxPolls: 3 });
        log.push(`before=${before.props['4.1']}`);
        const w1 = await setWorkmode(session, step.on, {
          waitSecOn: Number(process.env.MI_WAIT_ON ?? 90),
          waitSecOff: Number(process.env.MI_WAIT_OFF ?? 30),
          pollSec: Number(process.env.MI_POLL_SEC ?? 5),
        });
        log.push(`on status=${w1.status} latency=${w1.latencySec}s`);
        const w2 = await setWorkmode(session, step.off, {
          waitSecOn: Number(process.env.MI_WAIT_ON ?? 90),
          waitSecOff: Number(process.env.MI_WAIT_OFF ?? 30),
          pollSec: Number(process.env.MI_POLL_SEC ?? 5),
        });
        log.push(`off status=${w2.status} latency=${w2.latencySec}s`);
        const res = { n, kind: 'cycle', ok: true, totalSec: Math.round((Date.now() - tStart) / 1000), log };
        results.push(res); onStep(res);
      } catch (e) {
        const res = { n, kind: 'cycle', ok: false, code: e.code || 'CYCLE_FAILED', message: e.message, log };
        results.push(res); onStep(res);
        if (failed === null) failed = n;
      }
    } else if (step.kind === 'watch') {
      try {
        const r = await watchProperty(session, {
          seconds: step.seconds,
          intervalSec: step.intervalSec,
          onSample: (x) => onLog && onLog(`WATCH t=${x.t}s 4.1=${x.value === null ? 'null' : x.value}`),
        });
        const res = { n, kind: 'watch', ok: true, ...r };
        results.push(res); onStep(res);
      } catch (e) {
        const res = { n, kind: 'watch', ok: false, code: e.code || 'WATCH_FAILED', message: e.message };
        results.push(res); onStep(res);
        if (failed === null) failed = n;
      }
    } else if (step.kind === 'linkcheck') {
      try {
        const r = await session.linkCheck();
        const res = { n, kind: 'linkcheck', ok: r.ok, results: r.results };
        results.push(res); onStep(res);
      } catch (e) {
        const res = { n, kind: 'linkcheck', ok: false, code: e.code || 'LINKCHECK_FAILED', message: e.message };
        results.push(res); onStep(res);
      }
    } else if (step.kind === 'mirror') {
      try {
        const r = await session.mirrorSequence({ strictMirror: process.env.MI_MIRROR !== '0' });
        const res = { n, kind: 'mirror', ok: r.ok, steps: r.steps, sn: r.sn, skipped: r.skipped };
        results.push(res); onStep(res);
      } catch (e) {
        const res = { n, kind: 'mirror', ok: false, code: e.code || 'MIRROR_FAILED', message: e.message };
        results.push(res); onStep(res);
      }
    } else if (step.kind === 'restore') {
      // 复原 = 把设备写回"它现在的值"：读 4.1 → 写同值。
      // 这样设备本来关着就写 0（不会开始出雾），本来在喷就写回原档位。
      try {
        const cur = await readAll(session, { piids: ['4.1'], maxPolls: 3 });
        const original = cur.props['4.1'];
        if (original === null || original === undefined) {
          const res = { n, kind: 'restore', ok: false, code: 'RESTORE_NO_READING', message: '读不到 4.1，拒绝盲写' };
          results.push(res); onStep(res);
          if (failed === null) failed = n;
        } else {
          const w = await setWorkmode(session, original);
          const res = { n, kind: 'restore', ok: true, status: w.status, target: original, original, observed: w.observed, ack: w.ack !== false, postWrite: w.postWrite || [], sawPropertyResponse: w.sawPropertyResponse === true };
          results.push(res); onStep(res);
        }
      } catch (e) {
        const res = { n, kind: 'restore', ok: false, code: e.code || 'RESTORE_FAILED', message: e.message, target: e.target, postWrite: e.postWrite || [], sawPropertyResponse: e.sawPropertyResponse === true };
        results.push(res); onStep(res);
        if (failed === null) failed = n;
      }
    } else if (step.kind === 'align') {
      try {
        const c = await alignPlainCounter(session, { lastKnown: Number(process.env.MI_ALIGN_LAST_KNOWN || 0) || null });
        const res = { n, kind: 'align', ok: true, plainCounter: c };
        results.push(res); onStep(res);
      } catch (e) {
        // ALIGN_SUSPICIOUS：**拒绝写**，后续 toggle 仍会执行（由 ops 的校验兜底），但本步标记失败
        const res = { n, kind: 'align', ok: false, code: e.code || 'ALIGN_FAILED', message: e.message, counter: e.counter };
        results.push(res); onStep(res);
        if (failed === null) failed = n;
      }
    } else if (step.kind === 'reconnect') {
      if (typeof reconnect !== 'function') {
        const res = { n, kind: 'reconnect', ok: false, code: 'BLE_RECONNECT_UNAVAILABLE', message: '调用方没提供 reconnect 工厂' };
        results.push(res); onStep(res);
        if (failed === null) failed = n;
      } else {
        try {
          const nextSession = await reconnect();
          if (!nextSession) throw makeError('BLE_RECONNECT_FAILED', 'reconnect 工厂没有返回新会话');
          session = nextSession; // 换会话：后续步骤都在新会话里跑（counter 归 0、declare 会重发）
          const res = { n, kind: 'reconnect', ok: true };
          results.push(res); onStep(res);
        } catch (e) {
          // 失败**不中断**：仍用旧会话继续跑后续步骤（安全优先，别把设备留在中间态）
          const res = { n, kind: 'reconnect', ok: false, code: e.code || 'BLE_RECONNECT_FAILED', message: e.message };
          results.push(res); onStep(res);
          if (failed === null) failed = n;
        }
      }
    } else if (step.kind === 'sync') {
      const r = await syncTime(session, { confirm: true });
      const res = { n, kind: 'sync', ok: true, unixtime: r.unixtime, confirmed: r.confirmed, ccmCounter: r.ccmCounter };
      results.push(res);
      onStep(res);
    } else if (step.kind === 'records') {
      const r = await readAllRecords(session);
      const res = { n, kind: 'records', ...r };
      results.push(res);
      onStep(res);
    } else {
      try {
        const r = await setWorkmode(session, step.value, {
          // 写后等待：默认 0（同步语义，测试用）；真机窗口用 MI_WAIT_SEC=300 显式开启
          // 方向化等待：开/关走不同路径（实测 开≈42s、关≤5s）
          waitSecOn: Number(process.env.MI_WAIT_ON ?? 0),
          waitSecOff: Number(process.env.MI_WAIT_OFF ?? 0),
          pollSec: Number(process.env.MI_POLL_SEC ?? 5),
          onSample: (x) => log('WATCH', `t=${x.t}s 4.1=${x.value === null ? 'null' : x.value}`),
        });
        const res = { n, kind: 'toggle', ok: true, status: r.status || 'applied', target: step.value, observed: r.observed, verified: r.verified, before: r.before, ack: r.ack !== false, postWrite: r.postWrite || [], sawPropertyResponse: r.sawPropertyResponse === true };
        results.push(res);
        onStep(res);
      } catch (e) {
        var stepError = e;
        const res = {
          n,
          kind: 'toggle',
          ok: e.code === 'BLE_WRITE_NOT_APPLIED' ? false : undefined,
          status: e.status || 'unknown',
          target: step.value,
          observed: e.observed === undefined ? null : e.observed,
          verified: null,
          before: e.before === undefined ? null : e.before,
          stateChanged: e.stateChanged,
          reason: e.reason,
          latencySec: e.latencySec,
          direction: e.direction,
          postWrite: e.postWrite || [],
          sawPropertyResponse: e.sawPropertyResponse === true,
          code: e.code,
          message: e.message,
        };
        results.push(res);
        onStep(res);
        if (failed === null) failed = n;
        // 传输层/认证错误也**不中断**：后面的复位步骤仍要尝试（安全优先），失败会被逐条记录
      }
    }
  }
  return { ok: failed === null, steps: results, failed };
}

/** 把某一步渲染成机器行（与 secure-ctl 的契约一致） */
/**
 * 写后通知的判据（**唯一定义处**，看结构不看值）：
 *   has_response_structure : 出现 flag=1 且带 piid 的响应帧（TLV 形如 04 01 00 00 00，没有值字段也正常）
 *   transport_ack_only     : 只有 `00 00 01 00` 传输层 ack，没有任何属性响应 → 命令可能没进业务层
 *   unknown                : 没有写后通知（或收了但无法解密）
 */
function verdictOf(res) {
  const frames = (Array.isArray(res.postWrite) ? res.postWrite : []).filter((f) => f.channel !== 'other');
  if (res.sawPropertyResponse === true) return 'has_response_structure';
  // ack 被 writeProperty 的等待逻辑消费掉 → 采集窗口里本来就不会再有它
  if (frames.length === 0 && res.ackConsumedByWaiter === true) return 'ack_consumed_by_waiter';
  if (frames.length > 0) return 'transport_ack_only';
  return 'unknown';
}

function stepLines(res) {
  if (res.kind === 'read') {
    const lines = [`STEP ${res.n} read ${Object.keys(res.props).join(',')}`];
    for (const [k, v] of Object.entries(res.props)) lines.push(`PROP ${k}=${v === null ? 'null' : v}`);
    for (const k of Object.keys(res.props)) lines.push(`PROP_SRC ${k}=${res.sources[k] || 'poll'}`);
    lines.push(`READ_DONE n=${Object.keys(res.props).length}`);
    return lines;
  }
  if (res.kind === 'linkstat') {
    if (!res.ok) return [`STEP ${res.n} linkstat`, `LINKSTAT ok=0 code=${res.code}`];
    const lines = [`STEP ${res.n} linkstat ${res.dur}s`];
    for (const g of res.gaps) lines.push(`LINKSTAT_GAP at=${g.at.toFixed(1)}s gap=${g.gap.toFixed(1)}s`);
    if (res.disconnect) lines.push(`LINKSTAT_DISCONNECT at=${res.disconnect.at.toFixed(1)}s reason=${res.disconnect.reason}`);
    lines.push(res.rssi
      ? `LINKSTAT_RSSI min=${res.rssi.min} max=${res.rssi.max} avg=${res.rssi.avg} n=${res.rssi.n}`
      : 'LINKSTAT_RSSI n/a reason=bridge_not_exposed（GattTool 未暴露连接后 RSSI；位置需靠 advertised RSSI 扫描或同条件 recv 基线对比）');
    lines.push(`LINKSTAT dur=${res.dur} recv=${res.recv} expected=${res.expected} loss=${(res.loss * 100).toFixed(1)}% max_gap=${res.maxGap.toFixed(1)}s avg_gap=${res.avgGap.toFixed(2)}s`);
    return lines;
  }
  if (res.kind === 'cycle') {
    const lines = [`STEP ${res.n} cycle`];
    for (const l of res.log || []) lines.push(`CYCLE ${l}`);
    lines.push(`CYCLE_RESULT ok=${res.ok ? 1 : 0} total=${res.totalSec}s${res.ok ? '' : ` code=${res.code}`}`);
    return lines;
  }
  if (res.kind === 'watch') {
    const lines = [`STEP ${res.n} watch ${res.seconds}s/${res.intervalSec}s`];
    if (!res.ok) { lines.push(`WATCH ok=0 code=${res.code}`); return lines; }
    for (const x of res.samples) lines.push(`WATCH t=${x.t}s 4.1=${x.value === null ? 'null' : x.value}`);
    lines.push(`WATCH_RESULT detected=${res.detected ? 1 : 0} baseline=${res.baseline} first_change_at=${res.firstChangeAtSec === null ? 'never' : res.firstChangeAtSec + 's'}`);
    return lines;
  }
  if (res.kind === 'linkcheck') {
    return [`STEP ${res.n} linkcheck`, ...res.results.map((r) => `LINKCHECK handle=0x${r.handle.toString(16).padStart(4, '0')} code=${r.code}${r.len !== undefined ? ` len=${r.len}` : ''}`), `LINKCHECK result=${res.ok ? 'ok' : 'denied_or_unsupported'}`];
  }
  if (res.kind === 'mirror') {
    if (res.skipped) return [`STEP ${res.n} mirror`, 'MIRROR skipped=1 (MI_MIRROR=0)'];
    return [`STEP ${res.n} mirror`, ...res.steps.map((x) => `MIRROR 0x0027:${x.sent} ${x.ok ? `recv=${x.recv}` : `FAILED code=${x.code}`}`), `DEVINFO sn="${res.sn || ''}"`];
  }
  if (res.kind === 'restore') {
    const lines = [`STEP ${res.n} restore`];
    if (!res.ok) {
      lines.push(`RESTORE ok=0 code=${res.code}`);
      return lines;
    }
    lines.push(`RESTORE target=${res.target} reason=original_value status=${res.status} observed=${res.observed} ack=${res.ack ? 1 : 0}`);
    lines.push(`WRITE_POST verdict=${verdictOf(res)}`);
    return lines;
  }
  if (res.kind === 'align') {
    return res.ok
      ? [`STEP ${res.n} align`, `ALIGN plainCounter=${res.plainCounter}`]
      : [`STEP ${res.n} align`, `ALIGN_SUSPICIOUS counter=${res.counter} code=${res.code}`];
  }
  if (res.kind === 'reconnect') {
    return res.ok
      ? [`STEP ${res.n} reconnect`, 'RECONNECT ok=1 (counter 归 0，declare 会重发)']
      : [`STEP ${res.n} reconnect`, `RECONNECT ok=0 code=${res.code}`];
  }
  if (res.kind === 'sync') {
    return [`STEP ${res.n} sync`, `TIME_SYNC unixtime=${res.unixtime} confirmed=${res.confirmed ? 1 : 0}`];
  }
  if (res.kind === 'records') {
    const lines = [`STEP ${res.n} records`];
    const hex2 = (n) => n.toString(16).padStart(2, '0');
    res.records.forEach((r) => {
      const siid = r.siid === undefined ? 4 : r.siid; // 本设备只有 siid=4；缺省按 4（防御测试/精简记录）
      const val = r.value === null ? `raw:${r.raw}` : (r.len === 1 ? hex2(r.value) : r.value.toString(16).padStart(r.len * 2, '0'));
      lines.push(`REC siid=${hex2(siid)} piid=${hex2(r.piid)} len=${hex2(r.len)} type=${hex2(r.type)} val=${val}`);
    });
    // 一眼看电源态：4.1=0 → 停雾(0)；4.1∈{1,2,3,4,5} → 出雾(1)。不必再心算 0/1/3/5
    const p1 = res.records.find((r) => r.piid === 1);
    if (p1 && p1.value !== null && p1.value !== undefined) {
      lines.push(`REC_POWER ${p1.value === 0 ? 0 : 1} (4.1=${p1.value}, 0=停雾/非0=出雾)`);
    }
    lines.push(`REC_TOTAL n=${res.records.length} count=${res.count} len=${res.len} complete=${res.complete} ccm=${res.ccmCounter}`);
    lines.push(`RAW ${res.rawPlain}`);
    return lines;
  }
  const tail = [];
  if (Array.isArray(res.postWrite) && res.postWrite.length) {
    tail.push(`WRITE_POST n=${res.postWrite.length} propertyResponse=${res.sawPropertyResponse ? 1 : 0}`);
    for (const f of res.postWrite) {
      tail.push(`WRITE_POST_FRAME class=${f.class} handle=${f.handle} len=${f.len} flag=${f.flag} hex=${f.hex}`);
      if (f.tlv && f.tlv.piid !== null) tail.push(`WRITE_POST_TLV siid=${f.tlv.siid} piid=${f.tlv.piid} len=${f.tlv.len} type=${f.tlv.type} val=${f.tlv.value === null ? 'null' : f.tlv.value}`);
    }
    if (!res.sawPropertyResponse) tail.push('WRITE_POST_WARN 没有 siid/piid/code 结构 → 命令可能没进业务层（只有传输层 ack）');
  }
  return [
    `STEP ${res.n} toggle ${res.target}`,
    `TOGGLE_REQUEST workmode=${res.target}`,
    `RESULT ok=${res.ok ? 1 : 0} direction=${res.direction || (res.target === 0 ? 'off' : 'on')} latency=${res.latencySec === undefined ? '-' : res.latencySec + 's'} target=${res.target} observed=${res.observed === null ? 'null' : res.observed} verified=${res.verified || 'none'} status=${res.status} evidence=${res.status === 'applied' ? 'applied' : res.status === 'already' ? 'already' : res.status === 'rejected' ? 'none' : res.status === 'stale_snapshot' ? 'stale' : 'none'}${res.ack === undefined ? '' : ' ack=' + (res.ack ? 1 : 0)}${res.stateChanged === undefined || res.stateChanged === null ? '' : ' stateChanged=' + (res.stateChanged ? 1 : 0)}${res.reason ? ' reason=' + res.reason : ''}${res.code ? ' code=' + res.code : ''}`,
    ...tail,
  ];
}

/**
 * 便捷封装：建会话 → 登录 → 跑计划（CLI 用的就是它）
 */
async function executePlan({ transport, token, steps, timeoutMs = 8000, gapMs = 200, onStep }) {
  const session = createSession({ transport, token, timeoutMs, pollTimeoutMs: Math.max(1500, Math.min(3000, timeoutMs)) });
  try {
    await session.login();
    return await runPlan({ session, steps, gapMs, onStep });
  } finally {
    session.close();
  }
}

module.exports = { parsePlan, runPlan, stepLines, executePlan, WORKMODE_LABELS };
