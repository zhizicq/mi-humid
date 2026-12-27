#!/usr/bin/env node
'use strict';
/**
 * transport-stdio.js — 把 BLE 传输抽象成 stdio 行协议（真实 BLE 由 GattTool.exe 负责）
 *
 * 分工：C#（.NET Framework 4.8）负责 GATT / WinRT / 连接；Node 只做密码学。
 * 中间用行协议通信（契约由 ble-probe 实现，见 ble/ble-control.md 与 t21 任务书）：
 *
 *   > GattTool.exe bridge FF:FF:7B:02:1C:F2
 *   < READY                      连接成功且已订阅 0x0016 / 0x0019 两个 CCCD
 *   > W 0015 a4                  写 value handle 0x0015（WriteWithoutResponse）
 *   < OK W 0015                  写入被受理
 *   < N 0018 00000101...         0x0018 上的通知（handle 是 value handle）
 *   < ERR write 0015 <code>      写入失败
 *
 * 设计取舍：
 * - `write()` 默认**等 OK 才 resolve**，但超时（ackTimeoutMs）也会 resolve（`acked:false`）：
 *   WWR 本质上是 fire-and-forget，若某版工具不逐条回 OK，死等会把整个握手卡死。
 * - 子进程 stderr 只进 `log`，不参与判定。
 * - 60s 空闲由工具自己退出；本层额外提供 `close()`（关 stdin → 工具应自行退出，超时再 kill）。
 */

const { spawn } = require('child_process');
const path = require('path');
const readline = require('readline');
const { EventEmitter } = require('events');

const DEFAULT_MAC = 'FF:FF:7B:02:1C:F2';

function makeError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

const padHandle = (h) => Number(h).toString(16).padStart(4, '0');

/** 把 "node C:\\path\\x.js" 这类命令串拆成 [exe, ...args]（支持双引号包路径） */
function splitCommand(cmd) {
  const out = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q) {
      if (ch === q) q = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      q = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * @param {object} o
 * @param {string} o.gattToolPath     GattTool.exe 绝对路径
 * @param {string} [o.mac]
 * @param {Function} [o.spawnImpl]    测试注入点（签名同 child_process.spawn）
 * @param {string[]} [o.extraArgs]    追加到 bridge 之后的参数
 * @param {number} [o.readyTimeoutMs] 等 READY 的超时，默认 15000
 * @param {number} [o.ackTimeoutMs]   单次写的 OK 等待，默认 1500
 * @param {Function} [o.log]
 */
function createStdioTransport({
  gattToolPath,
  readTimeoutMs = 3000,
  mac = DEFAULT_MAC,
  spawnImpl = spawn,
  extraArgs = [],
  readyTimeoutMs = Number(process.env.MI_BLE_READY_TIMEOUT_MS || 15000),
  ackTimeoutMs = 1500,
  log = () => {},
} = {}) {
  // 可配置入口：MI_BLE_BRIDGE=gw3 用 ESPHome btproxy 网关（ble/secure/gw3-bridge.js）；
  //              MI_BLE_BRIDGE_CMD="node xxx.js" 用任意同协议 bridge；否则走 GattTool.exe（默认）。
  const bridgeMode = String(process.env.MI_BLE_BRIDGE || '').trim().toLowerCase();
  const bridgeCmd = String(process.env.MI_BLE_BRIDGE_CMD || '').trim();
  // gw3（网关 btproxy）模式下 READY 可能要等 45s 广播 + 26s connect（重试再 +30s）→ 默认放到 180s
  const effectiveReadyMs = process.env.MI_BLE_READY_TIMEOUT_MS ? Number(process.env.MI_BLE_READY_TIMEOUT_MS) : (bridgeMode ? 180000 : readyTimeoutMs);
  let spawnCommand;
  let spawnArgs;
  if (bridgeMode === 'gw3' || bridgeMode === 'btproxy' || bridgeMode === 'esphome') {
    spawnCommand = process.execPath;
    spawnArgs = [path.join(__dirname, 'gw3-bridge.js'), 'bridge', mac, ...extraArgs];
  } else if (bridgeCmd) {
    const parts = splitCommand(bridgeCmd);
    spawnCommand = parts[0];
    spawnArgs = [...parts.slice(1), 'bridge', mac, ...extraArgs];
  } else if (gattToolPath) {
    spawnCommand = gattToolPath;
    spawnArgs = ['bridge', mac, ...extraArgs];
  } else {
    throw new TypeError('createStdioTransport: 需要 gattToolPath（GattTool.exe），或 MI_BLE_BRIDGE=gw3，或 MI_BLE_BRIDGE_CMD=...');
  }

  const emitter = new EventEmitter();
  const pendingWrites = [];
  const pendingReads = [];   // R <handle> 的在途请求（ble-probe 交付的读子命令）
  const stats = { writes: 0, notifies: 0, acked: 0, unacked: 0, errors: 0 };
  let child;
  let closed = false;

  try {
    child = spawnImpl(spawnCommand, spawnArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    throw makeError('BLE_SPAWN_FAILED', `起不来 ${spawnCommand}：${e.message}`);
  }

  let sawReady = false;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const code = classifyReadyError(`${effectiveReadyMs}ms 内没等到 READY`, stderrTail.join(' '));
      reject(makeError(code, `${effectiveReadyMs}ms 内没等到 READY（${code}）；stderr 尾部：${stderrTail.slice(-2).join(' | ')}`));
    }, effectiveReadyMs);
    emitter.once('ready', () => { clearTimeout(timer); resolve(); });
    emitter.once('fatal', (e) => { clearTimeout(timer); reject(e); });
  });
  ready.catch(() => {}); // 避免未 await 时 unhandledRejection

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const s = String(line).trim();
    if (!s) return;
    log('stdout', s);   // ★ 先落流水再分发：READY / N / OK W / ERR 一条都不能漏（这是"帧有没有发出去"的唯一自证）
    if (s === 'READY') { sawReady = true; emitter.emit('ready'); return; }
    // 现场实测 bridge 打的是「字节间隔空格」的形式：N 0018 00 00 04 00 06 F2 —— 必须容忍空格
    let m = /^N\s+([0-9a-fA-F]{4})\s+([0-9a-fA-F\s]+)$/.exec(s);
    if (m) {
      stats.notifies += 1;
      const handle = parseInt(m[1], 16);
      const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'hex');
      emitter.emit('notify', handle, buf);
      return;
    }
    m = /^OK\s+R\s+([0-9a-fA-F]{4})(?:\s+([0-9a-fA-F\s]+))?$/.exec(s);
    if (m) {
      const handle = parseInt(m[1], 16);
      const buf = m[2] ? Buffer.from(m[2].replace(/\s+/g, ''), 'hex') : Buffer.alloc(0);
      const i = pendingReads.findIndex((x) => x.handle === handle);
      if (i >= 0) {
        const e = pendingReads.splice(i, 1)[0];
        clearTimeout(e.timer);
        e.resolve(buf);
      } else {
        log('read-unmatched', s);
      }
      return;
    }
    m = /^ERR\s+R\s+([0-9a-fA-F]{4})\s+(.*)$/.exec(s);
    if (m) {
      const handle = parseInt(m[1], 16);
      const reason = m[2].trim();
      const att = /att=0x([0-9a-fA-F]{2})/i.exec(reason);
      const i = pendingReads.findIndex((x) => x.handle === handle);
      if (i >= 0) {
        const e = pendingReads.splice(i, 1)[0];
        clearTimeout(e.timer);
        // 原始 reason 文本原样保留（不许吞成 "read failed"）
        e.reject(makeError('BLE_READ_DENIED', `读 0x${m[1]} 被拒：${reason}`, {
          handle,
          attCode: att ? parseInt(att[1], 16) : null,
          reason,
        }));
      } else {
        log('read-unmatched-err', s);
      }
      return;
    }
    m = /^OK\s+W\s+([0-9a-fA-F]{4})$/.exec(s);
    if (m) {
      stats.acked += 1;
      settleWrite(parseInt(m[1], 16), null);
      return;
    }
    m = /^ERR\s+(\S+)(?:\s+([0-9a-fA-F]{4}))?\s*(.*)$/.exec(s);
    if (m) {
      stats.errors += 1;
      const handle = m[2] ? parseInt(m[2], 16) : null;
      const e = makeError('BLE_TOOL_ERR', `GattTool 报错：${s}`, { scope: m[1], handle });
      settleWrite(handle, e);
      emitter.emit('toolError', e);
      return;
    }
    log('stdout', s);
  });

  const stderrTail = [];
  readline.createInterface({ input: child.stderr }).on('line', (line) => {
    const s = String(line).trim();
    if (s) {
      log('stderr', s);
      stderrTail.push(s);
      if (stderrTail.length > 8) stderrTail.shift();
    }
  });

  child.on('error', (e) => {
    emitter.emit('fatal', makeError('BLE_SPAWN_FAILED', `GattTool 进程异常：${e.message}`));
    emitter.emit('close');
  });
  child.on('exit', (code, signal) => {
    closed = true;
    for (const w of pendingWrites.splice(0)) {
      clearTimeout(w.timer);
      w.reject(makeError('BLE_TOOL_EXIT', `bridge 退出（code=${code}, signal=${signal}）`));
    }
    if (!sawReady) {
      const code2 = classifyReadyError(`bridge 在 READY 前退出（code=${code}）`, stderrTail.join(' '));
      emitter.emit('fatal', makeError(code2, `bridge 在 READY 前退出（code=${code}）：${stderrTail.slice(-3).join(' | ')}`));
    }
    emitter.emit('close', { code, signal });
  });

  function settleWrite(handle, err) {
    const i = pendingWrites.findIndex((w) => handle === null || w.handle === handle);
    if (i < 0) return;
    const [w] = pendingWrites.splice(i, 1);
    clearTimeout(w.timer);
    if (err) w.reject(err); else w.resolve({ acked: true });
  }

  /**
   * @param {number} handle value handle（如 0x0015）
   * @param {Buffer|string} buf
   * @returns {Promise<{acked:boolean}>}
   */
  /**
   * 读特征值：`R <handleHex>`（ble-probe 00:43 交付）
   *   成功 OK R 001b 00 00 01 01 / 失败 ERR R 001e ProtocolError att=0x0f(...)
   * **不吞 ATT 码**：错误对象带 attCode + 原始 reason 文本。
   */
  function read(handle) {
    if (closed) return Promise.reject(makeError('BLE_TRANSPORT_CLOSED', '传输层已关闭'));
    const hex = padHandle(handle);
    return new Promise((resolve, reject) => {
      const entry = { handle, resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        const i = pendingReads.indexOf(entry);
        if (i >= 0) pendingReads.splice(i, 1);
        reject(makeError('BLE_READ_TIMEOUT', `读 0x${hex} 超时（${readTimeoutMs}ms）`, { handle }));
      }, readTimeoutMs);
      pendingReads.push(entry);
      log('tx', `R ${hex}`);
      child.stdin.write(`R ${hex}\n`);
    });
  }

  /**
   * 把 READY 失败分级（三种含义完全不同，混成一个码以后没法归因）：
   *   connect_timeout          连不上（ConnectionStatus=Disconnected / probe 超时且无服务发现）
   *   service_discovery_timeout 连上但服务发现超时（probe-services timeout）
   *   auth_timeout             服务发现成功但认证/订阅超时
   */
  function classifyReadyError(msg, stderrTail = '') {
    const s = String(stderrTail || '') + ' ' + String(msg || '');
    // gw3-bridge（ESPHome btproxy）显式分级：FATAL <scope>: ...
    if (/FATAL\s+connect|ConnectionStatus=Disconnected/i.test(s)) return 'BLE_CONNECT_TIMEOUT';
    if (/FATAL\s+services|probe-services/i.test(s)) return 'BLE_SERVICE_DISCOVERY_TIMEOUT';
    if (/FATAL\s+auth/i.test(s)) return 'BLE_AUTH_TIMEOUT';
    if (/probe-services|service.?discovery|FE95 特征表/i.test(s) && !/Connected.*订阅成功/i.test(s)) {
      return 'BLE_SERVICE_DISCOVERY_TIMEOUT';
    }
    if (/Disconnected|probe-services timeout after/i.test(s) && !/FE95/i.test(s)) {
      return 'BLE_CONNECT_TIMEOUT';
    }
    if (/auth|登录|notify|订阅/i.test(s)) return 'BLE_AUTH_TIMEOUT';
    return 'BLE_READY_TIMEOUT';
  }

  function write(handle, buf) {
    if (closed) return Promise.reject(makeError('BLE_TRANSPORT_CLOSED', '传输层已关闭'));
    const hex = Buffer.isBuffer(buf) ? buf.toString('hex') : String(buf).replace(/\s+/g, '');
    const line = `W ${padHandle(handle)} ${hex}\n`;
    stats.writes += 1;
    log('tx', `W ${padHandle(handle)} ${hex}`); // 上行帧进流水（"帧是否真发出"的唯一自证）
    return new Promise((resolve, reject) => {
      const w = { handle: Number(handle), resolve, reject };
      w.timer = setTimeout(() => {
        const j = pendingWrites.indexOf(w);
        if (j >= 0) pendingWrites.splice(j, 1);
        stats.unacked += 1;
        log('warn', `write 0x${padHandle(handle)} 在 ${ackTimeoutMs}ms 内没有 OK，按已发出处理（WWR 语义）`);
        resolve({ acked: false });
      }, ackTimeoutMs);
      pendingWrites.push(w);
      try {
        child.stdin.write(line);
      } catch (e) {
        clearTimeout(w.timer);
        pendingWrites.splice(pendingWrites.indexOf(w), 1);
        reject(makeError('BLE_WRITE_FAILED', `写 stdin 失败：${e.message}`));
      }
    });
  }

  function close({ graceMs = 800 } = {}) {
    if (closed) return Promise.resolve();
    closed = true;
    return new Promise((resolve) => {
      const done = () => resolve();
      try { child.stdin.end(); } catch (_) { /* 已关 */ }
      const timer = setTimeout(() => {
        try { child.kill(); } catch (_) { /* 已退 */ }
        done();
      }, graceMs);
      child.once('exit', () => { clearTimeout(timer); done(); });
    });
  }

  return {
    ready,
    write,
    read,
    close,
    stats,
    mac,
    on: (evt, cb) => { emitter.on(evt, cb); return undefined; },
    once: (evt, cb) => { emitter.once(evt, cb); return undefined; },
    off: (evt, cb) => { emitter.off(evt, cb); return undefined; },
    get pid() { return child.pid; },
  };
}

module.exports = { createStdioTransport, DEFAULT_MAC, makeError, splitCommand };
