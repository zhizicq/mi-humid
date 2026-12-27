'use strict';
/**
 * lib/ble-cli.js — 把 `ble/` 支线的命令行入口包装成 **语义级 transport**
 *
 * 分工边界（别越线）：
 *   - `ble/` 支线拥有协议：GATT 连接、MIoT BLE 认证、特征 UUID（0x0010 / 0x0017..0x001c）、帧格式、sessionKey。
 *   - 本文件只做「进程调用 + 退出码判定 + 语义映射」，**不出现任何 UUID / 帧 / key**。
 *   - 交给 BleBackend 的契约（humidifier.js 注释里也有）：
 *       transport.read()            -> { workmode, level?, targetHumidity?, batteryLevel?, charging? }
 *       transport.writeWorkmode(n)  -> void           // 只有 0|5 受支持（0=Off / 5=On）
 *       transport.probe()           -> { available, rssi, reason }
 *
 * 退出码约定（来自 ble-probe 的 t11 契约，**按码判定，不解析文本**）：
 *   0  = 成功（toggle 的 0 表示 CLI 内部已完成写后回读）
 *   3  = NOT_READY（认证未打通；当前设备就是这个）→ 视为「能力不可用」，不重试、不循环
 *   64 = 参数错误
 *   其它 = 执行失败
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const DEFAULT_MAC = 'FF:FF:7B:02:1C:F2';
const DEFAULT_PROPS = '4.1,4.2,4.3,4.8,4.9';

function makeError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

const short = (s, n = 240) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * 从 ble-scan 的 summary CSV 里取指定 MAC 的那一行。
 * 用 CSV 而不是解析 scan 的 stdout：列名稳定、可复现，输出文本随时会被改格式。
 */
function parseSummaryCsv(text, mac) {
  // PowerShell 5.1 写的 CSV 是 **UTF-8 with BOM**（首字节 ef bb bf），
  // 不剥掉的话 header[0] 会变成 "\uFEFFMac"，索引查不到 → 整行匹配失败（曾被误判成 not_seen）。
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return null;
  const split = (line) => line.split(',').map((c) => c.replace(/^"|"$/g, '').trim());
  const header = split(lines[0]);
  const idx = (name) => header.findIndex((h) => h.toLowerCase() === name.toLowerCase());
  const iMac = idx('Mac');
  if (iMac < 0) return null;
  for (const line of lines.slice(1)) {
    const cells = split(line);
    if (String(cells[iMac] || '').toUpperCase() !== String(mac).toUpperCase()) continue;
    const num = (name) => {
      const i = idx(name);
      if (i < 0) return null;
      const v = Number(cells[i]);
      return Number.isFinite(v) ? v : null;
    };
    const str = (name) => {
      const i = idx(name);
      return i >= 0 ? cells[i] : '';
    };
    return {
      mac: cells[iMac],
      count: num('Count'),
      rssiMin: num('RssiMin'),
      rssiMax: num('RssiMax'),
      rssiAvg: num('RssiAvg'),
      name: str('Name'),
      miBeacon: /yes/i.test(str('IsMiBeaconFE95')),
    };
  }
  return null;
}

/**
 * 解析 ble-ctl 的**机器行**（ble-probe t13 起的固定契约，纯 ASCII，中文全在 stderr）：
 *
 *   read  :  PROP_REQUEST 4.1,4.2,4.3,4.8,4.9
 *            PROP 4.1=5
 *            READ_DONE n=1
 *   toggle:  TOGGLE_REQUEST workmode=5
 *            RESULT ok=1 target=5 observed=5 verified=readback
 *   失败  :  STATUS NOT_READY reason=auth_handshake_unavailable   （exit 3/64）
 *
 * 规则（ble-probe 明确要求）：
 *   - 只按行前缀解析，**不用宽松正则**（以后加字段不会破）
 *   - `READ_DONE n=<成功条数>` 必须出现，且条数要对得上；**没有 READ_DONE 就当未完成**，不许拿半截结果当成功
 *   - `STATUS <CODE> k=v ...` 是机器可读的失败原因；stderr 只进 stderrRaw 备查，不参与判定
 */
function parseMachine(stdout) {
  const props = {};
  const out = { props, readDone: null, readRequest: null, result: null, status: null };
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let m = /^PROP_REQUEST\s+(\S+)$/.exec(line);
    if (m) { out.readRequest = m[1]; continue; }
    m = /^PROP\s+(\d+\.\d+)=(-?\d+)$/.exec(line);
    if (m) { props[m[1]] = Number(m[2]); continue; }
    m = /^READ_DONE\s+n=(\d+)$/.exec(line);
    if (m) { out.readDone = Number(m[1]); continue; }
    m = /^TOGGLE_REQUEST\s+workmode=(\d+)$/.exec(line);
    if (m) { out.toggleRequest = Number(m[1]); continue; }
    m = /^RESULT\s+(.*)$/.exec(line);
    if (m) {
      const kv = {};
      for (const part of m[1].split(/\s+/)) {
        const i = part.indexOf('=');
        if (i > 0) kv[part.slice(0, i)] = part.slice(i + 1);
      }
      out.result = kv;
      continue;
    }
    m = /^STATUS\s+([A-Z_]+)(?:\s+(.*))?$/.exec(line);
    if (m) {
      const kv = {};
      for (const part of String(m[2] || '').split(/\s+/).filter(Boolean)) {
        const i = part.indexOf('=');
        if (i > 0) kv[part.slice(0, i)] = part.slice(i + 1);
        else kv[part] = true;
      }
      out.status = { code: m[1], fields: kv };
    }
  }
  return out;
}

/** 兼容旧格式：`4.1 = 5` / `4.1: 5` / `4.1 -> 5`（只给不认识 PROP 行的老脚本兜底） */
function parsePropValues(stdout) {
  const out = {};
  const re = /(\d+)\.(\d+)\s*(?:=|:|->|→)?\s*(-?\d+)/g;
  let m;
  while ((m = re.exec(String(stdout || ''))) !== null) {
    out[`${m[1]}.${m[2]}`] = Number(m[3]);
  }
  return out;
}

/**
 * @param {object} o
 * @param {string} o.scriptPath      ble/ble-ctl.ps1 绝对路径
 * @param {string} [o.powershell]    默认 powershell.exe
 * @param {string} [o.mac]
 * @param {number} [o.minRssi]       近场门限，默认 -70（远场 -81 直接判 out_of_range，不发起连接）
 * @param {number} [o.scanSeconds]   默认 20（上电后 20s 才出现 1 次广播，15s 会漏）
 * @param {number} [o.timeoutMs]     单次 CLI 超时，默认 30000（扫描 20s + 余量）
 * @param {string} [o.summaryCsv]    默认 <scriptDir>/raw/ble-summary-latest.csv
 * @param {Function} [o.execFileImpl] 测试注入点
 */
function createBleCliTransport({
  scriptPath,
  powershell = 'powershell.exe',
  mac = DEFAULT_MAC,
  minRssi = -70,
  scanSeconds = 20,
  timeoutMs = 30000,
  summaryCsv = null,
  execFileImpl = execFile,
} = {}) {
  if (!scriptPath) throw new TypeError('createBleCliTransport: 需要 scriptPath（ble/ble-ctl.ps1）');
  const csvPath = summaryCsv || path.join(path.dirname(scriptPath), 'raw', 'ble-summary-latest.csv');
  const baseArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath];

  function run(extraArgs, timeout = timeoutMs) {
    return new Promise((resolve) => {
      execFileImpl(powershell, [...baseArgs, ...extraArgs], {
        timeout,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      }, (err, stdout, stderr) => {
        const code = err && typeof err.code === 'number' ? err.code : (err ? -1 : 0);
        resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err || null });
      });
    });
  }

  function readSummary() {
    try {
      return parseSummaryCsv(fs.readFileSync(csvPath, 'utf8'), mac);
    } catch (_) {
      return null;
    }
  }

  /** 远场直接判不可用，**不发起连接**（远场连接会白耗 30–60s） */
  async function probe() {
    const r = await run(['scan', String(scanSeconds)], Math.max(timeoutMs, scanSeconds * 1000 + 10000));
    if (r.code !== 0) {
      return { available: false, rssi: null, reason: `scan_failed(code=${r.code})`, code: r.code, stderr: short(r.stderr) };
    }
    const row = readSummary();
    if (!row) return { available: false, rssi: null, reason: 'not_seen', code: 0 };
    const rssi = row.rssiAvg ?? row.rssiMax ?? null;
    if (rssi === null) return { available: false, rssi: null, reason: 'no_rssi', code: 0 };
    if (rssi < minRssi) {
      return { available: false, rssi, reason: 'out_of_range', threshold: minRssi, code: 0, mac: row.mac };
    }
    return { available: true, rssi, reason: 'ok', code: 0, mac: row.mac, name: row.name, miBeacon: row.miBeacon };
  }

  /**
   * 读属性。判定顺序：**退出码 → 机器行（STATUS / READ_DONE / PROP）**，stderr 只备查。
   * 没有 `READ_DONE` 一律当未完成（半截结果不许当成功）。
   */
  async function read(props = DEFAULT_PROPS) {
    const r = await run(['read', props]);
    const m = parseMachine(r.stdout);
    const statusDetail = m.status
      ? { statusCode: m.status.code, statusFields: m.status.fields }
      : { statusCode: null };
    const raw = {
      exitCode: r.code,
      stdoutRaw: short(r.stdout, 400),
      stderrRaw: short(r.stderr, 400),
      ...statusDetail,
    };

    if (r.code === 3) {
      throw makeError('BLE_NOT_READY',
        `ble-ctl.ps1 read 报 NOT_READY（${(m.status && m.status.fields.reason) || 'auth_handshake_unavailable'}）：`
        + '认证未打通，读不到 4.1 workmode（细节见 ble/ble-control.md）', raw);
    }
    if (r.code === 64) {
      const code = m.status && m.status.code === 'BAD_PROPERTY' ? 'BLE_BAD_PROPERTY' : 'BLE_BAD_ARGS';
      throw makeError(code, `ble-ctl.ps1 read 参数错误（${(m.status && m.status.code) || 'BAD_ARGS'}，exit 64）`, raw);
    }
    if (r.code !== 0) throw makeError('BLE_CLI_FAILED', `ble-ctl.ps1 read 失败（exit ${r.code}）`, raw);

    // 退出码 0 之后才看机器行；兼容老脚本（没有 READ_DONE 但直接给 PROP 行）时退化为宽松解析
    const propCount = Object.keys(m.props).length;
    if (m.readDone === null) {
      const legacy = parsePropValues(r.stdout);
      if (typeof legacy['4.1'] === 'number' && propCount === 0) {
        return {
          workmode: legacy['4.1'],
          level: legacy['4.2'] ?? null,
          targetHumidity: legacy['4.3'] ?? null,
          batteryLevel: legacy['4.8'] ?? null,
          charging: legacy['4.9'] ?? null,
          legacyFormat: true,
        };
      }
      // 有 PROP 行但没 READ_DONE，或什么都没有 → 未完成，不许当成功
      throw makeError('BLE_READ_INCOMPLETE',
        'ble-ctl.ps1 read 退出码 0 但没有 READ_DONE（读可能只完成了一半），按失败处理', raw);
    }
    if (m.readDone !== propCount) {
      throw makeError('BLE_READ_INCOMPLETE',
        `ble-ctl.ps1 read 声明 READ_DONE n=${m.readDone}，实际只解析到 ${propCount} 条 PROP 行`, raw);
    }
    if (typeof m.props['4.1'] !== 'number') {
      throw makeError('BLE_READ_UNPARSED', 'ble-ctl.ps1 read 成功但机器行里没有 PROP 4.1=<int>', raw);
    }
    return {
      workmode: m.props['4.1'],
      level: m.props['4.2'] ?? null,
      targetHumidity: m.props['4.3'] ?? null,
      batteryLevel: m.props['4.8'] ?? null,
      charging: m.props['4.9'] ?? null,
      readDone: m.readDone,
      // 全量透传：ble/ 支线以后补 4.4/4.5/4.10 等属性时，这里不用改，调用方从 props 里自取
      props: { ...m.props },
    };
  }

  /**
   * 设档位（**预留**，绑定 ble-probe 将来新增的 `workmode <0..5>` 子命令）。
   * 现在 `toggle` 是冻结的 0|5；`workmode` 子命令尚未上线 → 调用本方法会抛 BLE_WORKMODE_UNAVAILABLE。
   * 契约（t13 已定）：
   *   WORKMODE_REQUEST workmode=<n>
   *   RESULT ok=1 target=<n> observed=<n> verified=readback
   *   非法值 → STATUS BAD_ARGS expected=0..5 got=<x>  exit 64
   */
  async function setWorkmode(n) {
    const v = Number(n);
    if (!Number.isInteger(v) || v < 0 || v > 5) {
      throw makeError('BLE_WORKMODE_UNSUPPORTED', `workmode 只接受 0..5，收到 ${n}`, { workmode: n });
    }
    const r = await run(['workmode', String(v)]);
    const m = parseMachine(r.stdout);
    const raw = {
      exitCode: r.code,
      workmode: v,
      stdoutRaw: short(r.stdout, 400),
      stderrRaw: short(r.stderr, 400),
      statusCode: m.status ? m.status.code : null,
      statusFields: m.status ? m.status.fields : null,
    };
    if (r.code === 0 && m.result && m.result.ok === '1') {
      return { code: 0, workmode: v, observed: m.result.observed !== undefined ? Number(m.result.observed) : null, verified: m.result.verified || null };
    }
    if (m.status && m.status.code === 'BAD_ARGS') {
      throw makeError('BLE_BAD_ARGS', `workmode ${v} 被 CLI 拒绝（BAD_ARGS）`, raw);
    }
    // 脚本还没这个子命令时，PowerShell 会在参数绑定阶段失败（ValidateSet），stdout 里没有任何机器行
    if (!m.status && !m.toggleRequest && !m.result) {
      throw makeError('BLE_WORKMODE_UNAVAILABLE',
        'ble-ctl.ps1 尚未提供 workmode 子命令（toggle 冻结在 0|5）；等 ble/ 支线 dump 完 siid=4 属性表、确认 level/workmode 关系后再上线', raw);
    }
    throw makeError('BLE_CLI_FAILED', `ble-ctl.ps1 workmode ${v} 失败（exit ${r.code}）`, raw);
  }

  /**
   * 写 workmode。退出码 0 表示 CLI 内部已完成「写前回读 → 写 → 回读确认」，
   * 但仍校验机器行 `RESULT ok=1`（ok=0 视为未生效，即使退出码是 0）。
   */
  async function writeWorkmode(n) {
    const v = Number(n);
    if (v !== 0 && v !== 5) {
      throw makeError('BLE_WORKMODE_UNSUPPORTED',
        `ble-ctl.ps1 只支持 toggle 0|5（0=Off / 5=On），本层拒绝发 ${n}（L1..L4 档位未在该 CLI 开放）`, { workmode: n });
    }
    const r = await run(['toggle', String(v)]);
    const m = parseMachine(r.stdout);
    const statusDetail = m.status ? { statusCode: m.status.code, statusFields: m.status.fields } : { statusCode: null };
    const raw = {
      exitCode: r.code,
      workmode: v,
      stdoutRaw: short(r.stdout, 400),
      stderrRaw: short(r.stderr, 400),
      ...statusDetail,
    };

    if (r.code === 0) {
      const res = m.result || {};
      if (res.ok !== undefined && res.ok !== '1') {
        throw makeError('BLE_WRITE_NOT_APPLIED',
          `ble-ctl.ps1 toggle ${v} 退出码 0 但 RESULT ok=${res.ok}（target=${res.target} observed=${res.observed}），按未生效处理`, raw);
      }
      return {
        code: 0,
        workmode: v,
        observed: res.observed !== undefined ? Number(res.observed) : null,
        verified: res.verified || null,
      };
    }
    if (r.code === 3) {
      throw makeError('BLE_NOT_READY',
        `ble-ctl.ps1 toggle ${v} 报 NOT_READY（${(m.status && m.status.fields.reason) || 'auth_handshake_unavailable'}）：`
        + '认证未打通，未写入', raw);
    }
    if (r.code === 64) {
      const code = m.status && m.status.code === 'BAD_PROPERTY' ? 'BLE_BAD_PROPERTY' : 'BLE_BAD_ARGS';
      throw makeError(code, `ble-ctl.ps1 toggle 参数错误（${(m.status && m.status.code) || 'BAD_ARGS'}，exit 64）`, raw);
    }
    throw makeError('BLE_CLI_FAILED', `ble-ctl.ps1 toggle ${v} 失败（exit ${r.code}）`, raw);
  }

  return {
    mac,
    scriptPath,
    summaryCsv: csvPath,
    // ble-probe 的约定：toggle 退出码 0 表示 CLI 内部已完成「写前回读 → 写 → 回读确认」
    readbackInWrite: true,
    probe,
    read,
    writeWorkmode,
    setWorkmode, // 预留：等 ble/ 支线的 workmode 子命令上线
  };
}

module.exports = {
  createBleCliTransport,
  parseSummaryCsv,
  parsePropValues,
  parseMachine,
  DEFAULT_MAC,
  DEFAULT_PROPS,
  makeError,
};
