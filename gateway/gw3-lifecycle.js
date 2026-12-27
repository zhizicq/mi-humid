'use strict';
/**
 * gw3-lifecycle.js —— 网关 btproxy（ESPHome API 6053）的连接生命周期工具
 *
 * 背景（实测两次）：btproxy 1.1.1 只要有一条连接「挂着没优雅断开」，之后所有新连接的 HELLO 都会被饿死
 * （TCP 能连、0 字节回包）→ 网关 netstat 里能看到一条 ESTABLISHED 残留；只能 `off; sleep 3; on` 重启。
 *
 * 这里提供：
 *   - acquireGatewayLock / releaseGatewayLock：单飞文件锁（run-logs/gw3.lock），同一时刻只允许一个 6053 客户端
 *   - telnetRestartBtproxy：通过 telnet（默认 admin）在网关上执行
 *       `sh /data/gw3-btproxy.sh off` → sleep 3 → `sh /data/gw3-btproxy.sh on`
 *   - sleep(ms)
 *
 * 凭据不打印、不写死：从 env `GW3_TELNET_USER` / `GW3_TELNET_PASS` 读（默认 admin/admin，与网关出厂一致）
 */

const fs = require('fs');
const net = require('net');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function defaultLockPath() {
  const dir = path.join(__dirname, '..', 'run-logs');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'gw3.lock');
}

function _isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

/**
 * 单飞锁：拿不到 → {ok:false, holder:{pid,ts}}
 */
function acquireGatewayLock({ lockFile } = {}) {
  const file = lockFile || defaultLockPath();
  if (fs.existsSync(file)) {
    let holder = null;
    try {
      holder = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) { /* 坏文件当陈旧锁 */ }
    if (holder && holder.pid && holder.pid !== process.pid && _isAlive(holder.pid)) {
      return { ok: false, holder, lockFile: file };
    }
  }
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, ts: new Date().toISOString() }), 'utf8');
  return { ok: true, lockFile: file };
}

/**
 * 排队版单飞锁：拿不到就每 pollMs 重试，最多等 waitMs（默认 0=不等）。
 * 若确实等过（别的 6053 客户端刚退出）→ 拿到锁后再 settleMs(默认 2000ms) 才返回，
 * 让上一个客户端 gracefulClose 的 DisconnectRequest/socket.end 有余量落定（btproxy 1.1.1 见不得同时两个客户端）。
 * @returns {Promise<{ok:boolean, waited:boolean, waitedMs?:number, holder?:object, lockFile:string}>}
 */
async function acquireGatewayLockWait({ lockFile, waitMs = 0, pollMs = 300, settleMs = 2000 } = {}) {
  const t0 = Date.now();
  let waited = false;
  for (;;) {
    const res = acquireGatewayLock({ lockFile });
    if (res.ok) {
      if (waited) {
        if (settleMs > 0) await sleep(settleMs);
        res.waited = true;
        res.waitedMs = Date.now() - t0;
      } else {
        res.waited = false;
      }
      return res;
    }
    const waitedSoFar = Date.now() - t0;
    if (waitedSoFar >= waitMs) return { ...res, waited, waitedMs: waitedSoFar };
    waited = true;
    await sleep(pollMs);
  }
}

function releaseGatewayLock(lock) {
  try {
    if (!lock || !lock.lockFile) return;
    if (!fs.existsSync(lock.lockFile)) return;
    const j = JSON.parse(fs.readFileSync(lock.lockFile, 'utf8'));
    if (j && j.pid === process.pid) fs.unlinkSync(lock.lockFile);
  } catch (_) { /* ignore */ }
}

/**
 * Telnet 到网关，重启 btproxy。
 * 序列：等 `login:` → 发 user；等 `Password:` → 发 pass；等 shell 提示符(`#`/`$`结尾) →
 *       发 `sh /data/gw3-btproxy.sh off` → 3.5s 后 `sh /data/gw3-btproxy.sh on` → 1s 后 exit。
 * @returns {Promise<{ok:boolean, why?:string}>}
 */
function telnetRestartBtproxy({
  host = '192.168.3.34',
  port = 23,
  user = process.env.GW3_TELNET_USER || 'admin',
  password = process.env.GW3_TELNET_PASS || 'admin',
  log = () => {},
  totalTimeoutMs = 30000,
} = {}) {
  return new Promise((resolve) => {
    let finished = false;
    let buf = '';
    let sentUser = false;
    let sentPass = false;
    let started = false;
    let stage = 0; // 1=user 2=pass 3=off 4=on
    const sock = net.connect({ host, port });
    const timer = setTimeout(() => finish(false, 'timeout'), totalTimeoutMs);

    function finish(ok, why) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch (_) { /* ignore */ }
      resolve({ ok, why });
    }

    sock.on('error', (e) => finish(false, `socket: ${e.message}`));
    sock.on('close', () => {
      if (!finished) finish(stage >= 4, 'closed');
    });
    sock.on('connect', () => log(`telnet connected ${host}:${port}`));

    sock.on('data', (d) => {
      buf += d.toString('utf8');
      // 只看尾部，避免 buf 无限增长
      if (buf.length > 4096) buf = buf.slice(-2048);
      if (!sentUser && /login\s*:\s*$/i.test(buf.trim()) || (!sentUser && /login\s*:/i.test(buf))) {
        sentUser = true;
        stage = 1;
        sock.write(`${user}\n`);
        return;
      }
      if (sentUser && !sentPass && /[Pp]assword\s*:/i.test(buf)) {
        sentPass = true;
        stage = 2;
        sock.write(`${password}\n`);
        return;
      }
      if (sentPass && !started && /[#\$]\s*$/.test(buf)) {
        started = true;
        stage = 3;
        log('telnet: running `sh /data/gw3-btproxy.sh off`');
        sock.write('sh /data/gw3-btproxy.sh off\n');
        setTimeout(() => {
          if (finished) return;
          stage = 4;
          log('telnet: running `sh /data/gw3-btproxy.sh on`');
          try {
            sock.write('sh /data/gw3-btproxy.sh on\n');
          } catch (_) { /* ignore */ }
        }, 3500);
        setTimeout(() => {
          if (finished) return;
          try {
            sock.write('exit\n');
          } catch (_) { /* ignore */ }
          finish(true, 'done');
        }, 5000);
      }
    });
  });
}

module.exports = {
  sleep,
  defaultLockPath,
  acquireGatewayLock,
  acquireGatewayLockWait,
  releaseGatewayLock,
  telnetRestartBtproxy,
};
