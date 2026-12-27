'use strict';
/**
 * ble-secure-cli.js —— 把 `ble/secure/secure-ctl.js` 包装成 BleBackend 的 transport
 *
 * 为什么需要：`humidifier.js` 的 BleBackend 只认 `{read(), writeWorkmode(n)}`；
 * 而真正打通 BLE 的实现（认证/CCM/写后等待）都在 `ble/secure/` 里。
 * 这里用「子进程 + 机器行」桥接，**不重复实现协议**。
 *
 * 契约：
 *   read()              → {workmode, level, batteryLevel, charging, raw}
 *   writeWorkmode(n, o) → {status, latencySec, observed}
 */

const { execFile } = require('child_process');
const path = require('path');

function runPlan({ nodePath = 'node', secureCtl, spec, timeoutMs = 200000, env = {} }) {
  return new Promise((resolve, reject) => {
    execFile(nodePath, [secureCtl, 'plan', spec, '--timeout', '9000'], {
      timeout: timeoutMs,
      windowsHide: true,
      env: { ...process.env, ...env },
    }, (err, stdout, stderr) => {
      // secure-ctl 用退出码表达状态：0 ok / 3 not_ready / 5 业务未生效 —— 都不是"崩溃"
      resolve({ code: err ? (err.code ?? -1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** 解析 `REC siid=04 piid=01 len=01 type=10 val=01` 这类行 */
function parseRecs(stdout) {
  const out = {};
  for (const line of String(stdout).split(/\r?\n/)) {
    const m = /^REC siid=([0-9a-f]{2}) piid=([0-9a-f]{2}) len=(\d+) type=([0-9a-f]{2}) val=([0-9a-f]+)$/i.exec(line.trim());
    if (m) out[parseInt(m[2], 16)] = parseInt(m[5], 16);
  }
  return out;
}

function parseResult(stdout) {
  const line = String(stdout).split(/\r?\n/).find((l) => /^RESULT\s/.test(l.trim()));
  if (!line) return null;
  const kv = {};
  for (const pair of line.trim().replace(/^RESULT\s+/, '').split(/\s+/)) {
    const [k, v] = pair.split('=');
    if (k) kv[k] = v;
  }
  return kv;
}

/**
 * @param {object} o
 * @param {string} o.secureCtl  secure-ctl.js 绝对路径
 * @param {string} [o.nodePath='node']
 * @param {string} [o.mac]      可选：仅日志用
 */
function createBleSecureCliTransport({ secureCtl, nodePath = 'node', mac = null, logger = () => {} } = {}) {
  if (!secureCtl) throw new Error('createBleSecureCliTransport: 需要 secureCtl 路径');
  const { execFile: ef } = require('child_process');
  const pathMod = require('path');

  return {
    mac,
    /**
     * 扫广播（只读）：调 ble/ble-ctl.ps1 scan <sec>，解析是否存在目标设备。
     * 目的：把「没广播（NO_ADVERTISEMENT）」和「有广播但连不上（READY_TIMEOUT）」**分开报**。
     */
    async probe({ seconds = 20 } = {}) {
      // 网关模式（MI_BLE_BRIDGE=gw3）：广播可见性由网关侧决定，本机 powershell scan 无意义（会误报 not_seen）→ 跳过本地预检
      if (process.env.MI_BLE_BRIDGE && /gw3|btproxy|esphome/i.test(process.env.MI_BLE_BRIDGE)) {
        return { available: true, rssi: null, reason: 'gateway_mode_probe_skipped' };
      }
      const scanPs1 = pathMod.resolve(pathMod.dirname(secureCtl), '..', 'ble-ctl.ps1');
      if (!fs.existsSync(scanPs1)) return { available: true, rssi: null, reason: 'scan_script_missing' };
      return new Promise((resolve) => {
        ef('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scanPs1, 'scan', String(seconds)], {
          timeout: (seconds + 30) * 1000, windowsHide: true,
        }, (err, stdout, stderr) => {
          const out = String(stdout || '') + String(stderr || '');
          const rssiM = /RSSI[^\-]*(-\d+)/i.exec(out) || /rssi=(-?\d+)/i.exec(out);
          const seen = /加湿器|humidifier|78C1|FF7B021CF2/i.test(out) && (rssiM || /found|命中|seen/i.test(out));
          resolve({
            available: !!seen,
            rssi: rssiM ? Number(rssiM[1]) : null,
            reason: seen ? 'ok' : 'not_seen',
            raw: out.slice(-300),
          });
        });
      });
    },
    /**
     * 两级信号门槛（实测 -85 dBm 恒定：靠"多扫几次"不会变好，所以要**明确记录+告警**而不是频繁重试）：
     *   rssi > -75          → 直接连
     *   -90 < rssi ≤ -75   → 先等 rssi ≥ -78，最多 probeScanSec（默认 60s）
     *   rssi ≤ -90          → SKIP reason=weak_signal
     * @returns {Promise<{ok:boolean, rssi:number|null, skipped:boolean, reason:string, waitedSec:number}>}
     */
    async _gateSignal({ probeScanSec = 60, goodRssi = -75, minRssi = -90, requireRssi = -78 } = {}) {
      if (typeof this.probe !== 'function') return { ok: true, rssi: null, skipped: false, reason: 'no_probe', waitedSec: 0 };
      const t0 = Date.now();
      let r = await this.probe({ seconds: 10 });
      if (r.available === false) {
        return { ok: false, rssi: r.rssi ?? null, skipped: true, reason: 'no_advertisement', waitedSec: 0 };
      }
      if (r.rssi === null) return { ok: true, rssi: null, skipped: false, reason: 'rssi_unknown', waitedSec: 0 };
      if (r.rssi > goodRssi) return { ok: true, rssi: r.rssi, skipped: false, reason: 'good', waitedSec: 0 };
      if (r.rssi <= minRssi) {
        return { ok: false, rssi: r.rssi, skipped: true, reason: 'weak_signal', waitedSec: 0 };
      }
      // 中间带：等更强信号（最多 probeScanSec）
      while ((Date.now() - t0) / 1000 < probeScanSec) {
        r = await this.probe({ seconds: 10 });
        if (r.rssi !== null && r.rssi >= requireRssi) {
          return { ok: true, rssi: r.rssi, skipped: false, reason: 'waited', waitedSec: Math.round((Date.now() - t0) / 1000) };
        }
      }
      return { ok: false, rssi: r.rssi ?? null, skipped: true, reason: 'weak_signal', waitedSec: Math.round((Date.now() - t0) / 1000) };
    },

    async read() {
      const g = await this._gateSignal();
      if (!g.ok) {
        const e = new Error(`信号门槛未通过（reason=${g.reason}, rssi=${g.rssi}）；已等待 ${g.waitedSec}s`);
        e.code = g.reason === 'no_advertisement' ? 'BLE_NO_ADVERTISEMENT' : 'BLE_WEAK_SIGNAL';
        e.rssi = g.rssi;
        throw e;
      }
      const r = await runPlan({ nodePath, secureCtl, spec: 'records' });
      const recs = parseRecs(r.stdout);
      if (recs[1] === undefined) {
        const e = new Error(`BLE 读失败（exit=${r.code}）：${(r.stdout || r.stderr).slice(0, 200)}`);
        e.code = 'BLE_READ_FAILED';
        throw e;
      }
      return {
        workmode: recs[1],
        level: recs[1] >= 1 && recs[1] <= 4 ? recs[1] : null,                 // 4.2 是 level 百分比，不是档位；档位由 workmode 表达
        batteryLevel: recs[8] ?? null,
        charging: recs[9] ?? null,
        raw: recs,
      };
    },
    async writeWorkmode(n, opts = {}) {
      const waitOn = opts.waitSec !== undefined && n !== 0 ? opts.waitSec : 90;
      const waitOff = opts.waitSec !== undefined && n === 0 ? opts.waitSec : 30;
      const r = await runPlan({
        nodePath,
        secureCtl,
        spec: `records | toggle ${n} | records`,
        env: { MI_WAIT_ON: String(waitOn), MI_WAIT_OFF: String(waitOff), MI_POLL_SEC: String(opts.pollSec ?? 5) },
      });
      const res = parseResult(r.stdout) || {};
      logger('ble_write', `toggle ${n} → status=${res.status} latency=${res.latency}`);
      return {
        status: res.status || (r.code === 0 ? 'applied' : 'timeout'),
        latencySec: res.latency ? Number(String(res.latency).replace('s', '')) : null,
        observed: res.observed === undefined || res.observed === 'null' ? null : Number(res.observed),
      };
    },
  };
}

module.exports = { createBleSecureCliTransport, parseRecs, parseResult };
