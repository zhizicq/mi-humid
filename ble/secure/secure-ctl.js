#!/usr/bin/env node
'use strict';
/**
 * secure-ctl.js — 登录 + 业务层命令行（stdout 只出机器行，中文全走 stderr）
 *
 * 用法：
 *   node secure-ctl.js read [4.1,4.2,4.3,4.8,4.9] [--mac FF:..] [--gatt <GattTool.exe>] [--timeout ms]
 *   node secure-ctl.js toggle 0|5 [同上]
 *
 * 输出（与 ble/ble-ctl.ps1 的机器行契约一致，`lib/ble-cli.js` 直接能解析）：
 *   read 成功 : PROP 4.1=5 / PROP 4.8=88 ... / READ_DONE n=2
 *   toggle    : TOGGLE_REQUEST workmode=5 / RESULT ok=1 target=5 observed=5 verified=readback
 *   失败       : STATUS NOT_READY reason=auth_handshake_unavailable      (exit 3)
 *               STATUS BAD_ARGS expected=0|5 got=3                      (exit 64)
 *               RESULT ok=0 target=5 observed=null …                     (exit 5，写没被确认)
 *
 * 退出码：0 成功 / 3 未就绪（链接/认证）/ 5 写入未被回读确认 / 64 参数错
 *
 * token：env `MI_TOKEN_BLE` 或 `miio/tokens.json`。**本文件不打印 token，也不写日志**。
 */

const path = require('path');
const fs = require('fs');

const { runAuth, deriveKeys } = require('./auth.js');
const { createSession } = require('./session.js');
const { readAll, setWorkmode } = require('./ops.js');
const { parsePlan, runPlan, stepLines } = require('./plan.js');
const { readAllRecords } = require('./ops.js');
const { loadToken } = require('./token.js');
const { createStdioTransport } = require('./transport-stdio.js');

// 可选：把 bridge 流水与机器行落盘（MI_BLE_LOG=<path>；脱敏，只有 handle 与 hex，不含 token/密钥）
function trace(kind, line) {
  const f = process.env.MI_BLE_LOG; // 惰性读取：同一进程内改环境变量也生效（也方便测试）
  if (!f) return;
  try { fs.appendFileSync(f, `[${new Date().toISOString().slice(11, 23)}] ${kind} ${line}\n`); } catch (_) { /* 落盘失败不影响主流程 */ }
}
const DEFAULT_GATT = path.join(__dirname, '..', 'GattTool.exe');
const DEFAULT_PROPS = ['4.1', '4.2', '4.3', '4.8', '4.9'];
const PROP_NAMES = { '4.1': 'workmode', '4.2': 'level', '4.3': 'dis-humidity', '4.8': 'battery-level', '4.9': 'charging-status' };

const defaultIo = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};

function parseArgs(argv) {
  const a = { cmd: null, arg: null, mac: null, gatt: DEFAULT_GATT, timeoutMs: 8000, fp: false };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--mac') a.mac = argv[++i];
    else if (x === '--gatt') a.gatt = argv[++i];
    else if (x === '--timeout') a.timeoutMs = Number(argv[++i]);
    else if (x === '--fingerprint') a.fp = true;
    else if (x === '--all-records' || x === '--records') a.allRecords = true;
    else if (x === '--help' || x === '-h') a.help = true;
    else if (!a.cmd) a.cmd = x;
    else if (a.arg === null) a.arg = x;
    else throw Object.assign(new Error(`多余参数：${x}`), { code: 'BAD_ARGS' });
  }
  return a;
}

/* ------------------------------- 命令实现 ------------------------------- */

/**
 * @param {object} o
 * @param {object} o.transport      已连上的传输（bridge）
 * @param {Buffer} o.token
 * @param {string[]} [o.props]
 * @returns {Promise<{ok:true, props:object, missing:string[], polls:number}>}
 */
async function readProperties({ transport, token, props = DEFAULT_PROPS, timeoutMs = 8000 }) {
  const sess = createSession({ transport, token, timeoutMs, pollTimeoutMs: Math.max(1500, Math.min(3000, timeoutMs)) });
  try {
    const r = await readAll(sess, { piids: props });
    return { ok: true, props: r.props, missing: r.missing, polls: r.polls };
  } finally {
    sess.close();
  }
}

/**
 * 设置 workmode（0|5）：先读回 → 声明+写 → 再读回确认；不一致抛 BLE_WRITE_NOT_APPLIED。
 * @returns {Promise<{ok:boolean, target:number, observed:number|null, verified:string|null, before:number|null}>}
 */
async function toggleWorkmode({ transport, token, value, timeoutMs = 8000 }) {
  const sess = createSession({ transport, token, timeoutMs, pollTimeoutMs: Math.max(1500, Math.min(3000, timeoutMs)) });
  try {
    const r = await setWorkmode(sess, value);
    return { ok: true, target: value, observed: r.observed, verified: r.verified, before: r.before, status: r.status || 'applied' };
  } catch (e) {
    if (e.code === 'BLE_WRITE_NOT_APPLIED') {
      return { ok: false, target: value, observed: e.observed === undefined ? null : e.observed, verified: null, before: e.before === undefined ? null : e.before, status: e.status || 'unknown' };
    }
    throw e;
  } finally {
    sess.close();
  }
}

/** all-records 用：建会话并登录（调用方负责 close） */
async function sessionForRecords(transport, token, args) {
  const sess = createSession({ transport, token, timeoutMs: args.timeoutMs, pollTimeoutMs: Math.max(1500, Math.min(3000, args.timeoutMs)) });
  await sess.login();
  return sess;
}

/* ------------------------------- 机器行输出 ------------------------------- */

function readLines(props, missing = [], wanted = null, sources = {}) {
  // 只输出"被请求的属性"：设备可能顺带报别的（比如 4.2/4.8），多打反而让上层解析变松
  const keys = wanted ? wanted.filter((k) => props[k] !== undefined) : Object.keys(props);
  const lines = keys.map((k) => `PROP ${k}=${props[k]}`);
  // 来源：poll = 主动轮询拿到的新鲜值；snapshot = 队列里的历史通知（降级）；none = 没读到
  for (const k of keys) lines.push(`PROP_SRC ${k}=${sources[k] || 'poll'}`);
  lines.push(`READ_DONE n=${keys.length}`);
  return { lines, missing };
}

function toggleLines(res) {
  const lines = [
    `TOGGLE_REQUEST workmode=${res.target}`,
    `RESULT ok=${res.ok ? 1 : 0} target=${res.target} observed=${res.observed === null || res.observed === undefined ? 'null' : res.observed} verified=${res.verified || 'none'} status=${res.status || (res.ok ? 'applied' : 'unknown')} evidence=${(res.status === 'applied' ? 'applied' : res.status === 'already' ? 'already' : res.status === 'rejected' ? 'none' : res.status === 'stale_snapshot' ? 'stale' : 'none')}${res.code ? ' code=' + res.code : ''}`,
  ];
  return lines;
}

/* --------------------------------- CLI --------------------------------- */

async function main(argv = process.argv.slice(2), { transportFactory = null, io = defaultIo, tokenLoader = loadToken } = {}) {
  const { out, err } = io;
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    err(`参数错误：${e.message}`);
    out(`STATUS BAD_ARGS ${e.message}`);
    return 64;
  }
  if (args.help || !args.cmd) {
    err('用法: node secure-ctl.js read [props] | toggle 0|5 | plan "read 4.1 | toggle 5 | read 4.1"  [--mac ..] [--gatt ..] [--timeout ms]');
    return args.help ? 0 : 64;
  }

  let value = null;
  if (args.cmd === 'toggle') {
    const v = Number(args.arg);
    if (!(v === 0 || v === 5)) {
      err(`toggle 只接受 0|5（0=Off / 5=On），收到 ${JSON.stringify(args.arg)}`);
      out(`STATUS BAD_ARGS expected=0|5 got=${args.arg === null ? 'null' : args.arg}`);
      return 64;
    }
    value = v;
  } else if (args.cmd === 'plan') {
    if (!args.arg) {
      err('plan 需要步骤串，例如 plan "read 4.1,4.8 | toggle 5 | read 4.1"');
      out('STATUS BAD_ARGS plan_requires_steps');
      return 64;
    }
  } else if (args.cmd !== 'read') {
    err(`未知子命令：${args.cmd}`);
    out(`STATUS BAD_ARGS expected=read|toggle got=${args.cmd}`);
    return 64;
  }

  const props = args.cmd === 'read' && args.arg ? String(args.arg).split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_PROPS;
  const bad = props.filter((p) => !PROP_NAMES[p]);
  if (bad.length) {
    err(`不认识的属性：${bad.join(',')}（支持 ${Object.keys(PROP_NAMES).join(',')}）`);
    out(`STATUS BAD_PROPERTY prop=${bad[0]}`);
    return 64;
  }

  const token = args.fp ? null : tokenLoader();
  if (!args.fp && !token) {
    err('拿不到 token：设 MI_TOKEN_BLE=<24/32位hex> 或提供 miio/tokens.json（不打印 token）');
    out('STATUS NOT_READY reason=no_token');
    return 3;
  }

  const transport = transportFactory ? transportFactory(args) : createStdioTransport({
    gattToolPath: args.gatt,
    mac: args.mac || undefined,
    log: (tag, line) => { err(`[bridge:${tag}] ${line}`); trace('BRIDGE:' + tag, line); },
  });
  // 连接重试与退避：设备同一时刻只接受一个 BLE 连接（米家占着就连不上）
  // 未attended 运行时用户随时可能打开米家 → 这里是**预期内**的失败，不该让计划任务报警
  // 房间距离是临界态：更耐心（5 次、5/10/15/20s），但总预算 ≤ 90s，别把计划任务拖死
  const RETRY_GAPS = [5, 10]; // 秒（3 次尝试：首发 + 2 次重试；建链超时 15s → 单轮 ≈45-60s）
  const ROUND_BUDGET_MS = Number(process.env.MI_ROUND_BUDGET_MS || 90000);
  const roundStart = Date.now();
  let readyErr = null;
  for (let attempt = 0; attempt <= RETRY_GAPS.length; attempt += 1) {
    try {
      await transport.ready;
      readyErr = null;
      break;
    } catch (e) {
      readyErr = e;
      if (attempt < RETRY_GAPS.length && Date.now() - roundStart < ROUND_BUDGET_MS) {
        const gap = RETRY_GAPS[attempt];
        err(`链接未就绪（第 ${attempt + 1} 次）：${e.message}；${gap}s 后重试`);
        trace('RETRY', `attempt=${attempt + 1} gap=${gap}s reason=${e.code || 'link_not_ready'}`);
        await new Promise((r) => setTimeout(r, gap * 1000));
      }
    }
  }
  if (readyErr) {
    // 连续失败计数 → DEGRADED（弱链路下别每 5 分钟折腾一次）
    try {
      // eslint-disable-next-line global-require
      const { bumpFailure, resetFailure } = require('./lib/degraded.js');
      const st = bumpFailure(args.mac || 'default');
      out(`LINK_ERR code=${readyErr.code || 'BLE_READY_TIMEOUT'} consecutive=${st.consecutive}`);
      if (st.degraded) out(`DEGRADED intervalSec=${st.intervalSec} reason=consecutive_failures`);
    } catch (_) { /* 统计失败不影响主流程 */ }
    err(`链接未就绪（已重试 ${RETRY_GAPS.length} 次）：${readyErr.message}`);
    // 设备被占用属**已知约束**：跳过本轮，退出码 0（计划任务不该报警）
    out('SKIP reason=device_busy retries=' + RETRY_GAPS.length);
    return 0;
  }

  // 连接成功 → 复位 DEGRADED
  try {
    // eslint-disable-next-line global-require
    const { resetFailure } = require('./lib/degraded.js');
    resetFailure(args.mac || 'default');
  } catch (_) { /* ignore */ }

  // 连接建立后给设备一点时间进状态（现场实测：READY 后立刻写 A4 时设备不回版本帧）
  await new Promise((r) => setTimeout(r, Number(process.env.MI_BLE_SETTLE_MS || 600)));

  try {
    if (args.cmd === 'plan') {
      let steps;
      try {
        steps = parsePlan(args.arg);
      } catch (e) {
        err(`计划解析失败：${e.message}`);
        out(`STATUS BAD_ARGS ${e.code || 'plan_invalid'}`);
        return 64;
      }
      let liveTransport = transport;
      let session = createSession({ transport: liveTransport, token, timeoutMs: args.timeoutMs, pollTimeoutMs: Math.max(1500, Math.min(3000, args.timeoutMs)) });
      // reconnect 工厂：断开旧连接 → 新建传输 → 重新认证（counter 归 0、declare 会重发）
      const reconnectFactory = async () => {
        try { await liveTransport.close(); } catch (_) { /* 已关 */ }
        const t2 = transportFactory
          ? transportFactory(args)
          : createStdioTransport({ gattToolPath: args.gatt, mac: args.mac || undefined, log: (tag, line) => { err(`[bridge:${tag}] ${line}`); trace('BRIDGE:' + tag, line); } });
        await t2.ready;
        liveTransport = t2;
        const s2 = createSession({ transport: t2, token, timeoutMs: args.timeoutMs, pollTimeoutMs: Math.max(1500, Math.min(3000, args.timeoutMs)) });
        await s2.login();
        return s2;
      };
      try {
        await session.login();
        const r = await runPlan({
          session,
          reconnect: reconnectFactory,
          steps,
          gapMs: Number(process.env.MI_BLE_STEP_GAP_MS || 250),
          onStep: (res) => { for (const line of stepLines(res)) { out(line); trace('CMD', line); } },
   onLog: (line) => { out(line); trace('CMD', line); },
        });
        if (!r.ok) {
          err(`第 ${r.failed} 步未确认（见 RESULT status=）`);
          return 5;
        }
        return 0;
      } finally {
        session.close();
      }
    }

    if (args.cmd === 'read' && args.allRecords) {
      const r = await readAllRecords(sessionForRecords(transport, token, args));
      const lines = [];
      r.records.forEach((rec, i) => {
        const siid = String(rec.siid).padStart(2, '0');
        const piid = String(rec.piid).padStart(2, '0');
        const type = rec.type.toString(16).padStart(2, '0');
        lines.push(`REC #${i + 1} siid=${siid} piid=${piid} len=${rec.len} type=${type} val=${rec.value === null ? 'raw:' + rec.raw : rec.value}`);
      });
      const p1 = r.records.find((x) => x.piid === 1);
      if (p1 && p1.value !== null && p1.value !== undefined) {
        lines.push(`REC_POWER ${p1.value === 0 ? 0 : 1} (4.1=${p1.value}, 0=停雾/非0=出雾)`);
      }
      lines.push(`REC_TOTAL n=${r.records.length} count=${r.count} len=${r.len} complete=${r.complete} ccm=${r.ccmCounter}`);
      lines.push(`REC_RAW ${r.rawPlain}`);
      for (const line of lines) { out(line); trace('CMD', line); }
      return r.records.length ? 0 : 5;
    }

    if (args.cmd === 'read') {
      const r = await readProperties({ transport, token, props, timeoutMs: args.timeoutMs });
      for (const line of readLines(r.props, r.missing, props, r.sources).lines) { out(line); trace('CMD', line); }
      if (r.missing.length && r.missing.length === props.length) {
        err(`缺属性：${r.missing.join(',')}（设备本轮没上报，等下一轮或看 4.1 是否需先写）`);
        return 5;
      }
      return 0;
    }
    const res = await toggleWorkmode({ transport, token, value, timeoutMs: args.timeoutMs });
    for (const line of toggleLines(res)) { out(line); trace('CMD', line); }
    if (!res.ok) {
      err(`写入未被确认：target=${res.target} observed=${res.observed}`);
      return 5;
    }
    return 0;
  } catch (e) {
    if (e.code === 'BLE_WRITE_RESULT_UNKNOWN') {
      const res = { ok: false, target: value, observed: null, verified: null, status: 'unknown' };
      for (const line of toggleLines(res)) { out(line); trace('CMD', line); }
      err(`写入已发出但没有回读证据（status=unknown，不等于被拒）：${e.message}`);
      return 5;
    }
    err(`失败：${e.code ? `${e.code} ` : ''}${e.message}`);
    if (e.frames && e.frames.length) err(`最后帧：${JSON.stringify(e.frames.slice(-3))}`);
    if (e.code === 'BLE_LOGIN_REFUSED_E0') {
      // 实测：硬静默 5 分钟后仍连续回 E0 → 绑定异常态拒绝会话（不是限流）
      out('STATUS NOT_READY reason=login_refused_e0');
      err(`设备拒绝该会话（E0）：${e.message}`);
      return 3;
    }
    if (e.code === 'BLE_LOGIN_REJECTED') {
      out('STATUS NOT_READY reason=login_rejected_ct');
      err(`ct 校验失败（23）：${e.message}`);
      return 3;
    }
    if (e.code === 'BLE_AUTH_TIMEOUT' || e.code === 'BLE_TOKEN_MISMATCH' || e.code === 'BLE_NOT_READY') {
      out(`STATUS NOT_READY reason=${e.code === 'BLE_TOKEN_MISMATCH' ? 'token_mismatch' : 'auth_handshake_unavailable'}`);
      return 3;
    }
    out(`STATUS ERROR reason=${e.code || 'unknown'}`);
    return 5;
  } finally {
    try { await transport.close(); } catch (_) { /* 已关 */ }
  }
}

module.exports = {
  main,
  parseArgs,
  readProperties,
  toggleWorkmode,
  readLines,
  toggleLines,
  PROP_NAMES,
  DEFAULT_PROPS,
  DEFAULT_GATT,
};

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((e) => {
    console.error(`[mi-humid] 未预期异常：${e.message}`);
    process.exitCode = 5;
  });
}
