#!/usr/bin/env node
'use strict';
/**
 * gw3-bridge.js —— 把「ESPHome native API（bt proxy）」包装成 GattTool bridge 的行协议
 *
 * 目的：让现成的 `ble/secure/*`（协议/加密/握手/业务）**零改动**地跑在网关的蓝牙代理上。
 *
 * 行协议（与 GattTool.exe bridge 完全一致；transport-stdio.js 解析的就是这个）：
 *   stdin :  W <handleHex> <hex> | R <handleHex> | QUIT
 *   stdout:  READY
 *            N <handleHex> <hex>          设备通知（value handle）
 *            OK W <handleHex>
 *            OK R <handleHex> <hex>
 *            ERR R <handleHex> reason att=0xNN
 *            ERR W <handleHex> reason
 *   其它诊断信息只走 stderr（stdout 留作协议通道）。
 *
 * 用法：
 *   node gw3-bridge.js bridge FF:FF:7B:02:1C:F2          （transport-stdio 就是这么 spawn 的）
 *   node gw3-bridge.js                                    （MAC 默认取 GW3_MAC 或 FF:FF:7B:02:1C:F2）
 *
 * 环境变量：
 *   GW3_HOST                 默认 192.168.3.34
 *   GW3_PORT                 默认 6053
 *   GW3_API_PASSWORD         ESPHome API 密码（无密码就不要设；**不打印**）
 *   GW3_SCAN_SEC             连接前订阅广播的秒数（0=不扫；默认 2；用来拿 address_type / RSSI）
 *   GW3_ADDR_TYPE            强制 BLE address_type（0 public / 1 random；不设=自动）
 *   GW3_CONNECT_TYPE         4=CONNECT_V3_WITH_CACHE（默认） / 5=WITHOUT_CACHE
 *   GW3_CONNECT_TIMEOUT_MS   单次 connect 等待，默认 9000
 *   GW3_RSSI_MIN             广播 RSSI 低于此值就跳过（默认 -127 = 不检查）
 *   GW3_DEBUG                1=打印协议流水到 stderr
 */

const readline = require('readline');
const {
  EsphomeClient,
  CHAR_PROP,
  DEVICE_REQ,
  macToInt,
  intToMac,
} = require('./esphome-api.js');

const { acquireGatewayLockWait, releaseGatewayLock } = require('../../gateway/gw3-lifecycle.js');

const DEFAULT_MAC = 'FF:FF:7B:02:1C:F2';

/**
 * 我们（ble/secure）用的**值 handle** → 其特征 UUID 短值（0xFE95 服务下的子特征）。
 * 依据：ble/gatt-map.txt（声明 handle = value-1；CCCD = value+1）。
 */
const KNOWN_UUID_TO_OUR_HANDLE = Object.freeze({
  0x0004: 0x0010, // 固件版本串 "2.1.1_0006"（session readDeviceInfo 读的 0x0010）
  0x0010: 0x0015, // UPNP 通道（认证写）
  0x0019: 0x0018, // AVDTP 通道（认证 notify）
  0x0017: 0x001b,
  0x0018: 0x001e,
  0x001a: 0x0021, // 业务写
  0x001b: 0x0024, // 业务 notify
  0x001c: 0x0027,
});

const CCCD_UUID = 0x2902;

const env = process.env;

function logLine(msg) {
  process.stderr.write(`[gw3-bridge] ${msg}\n`);
}

function outLine(line) {
  process.stdout.write(`${line}\n`);
}

const hex4 = (n) => Number(n).toString(16).padStart(4, '0');
const hex = (buf) => Buffer.from(buf).toString('hex');

/* ------------------------------------------------------------------ *
 *  行协议解析（导出以便单测）
 * ------------------------------------------------------------------ */

function parseLine(line) {
  const s = String(line || '').trim();
  if (!s) return null;
  const parts = s.split(/\s+/);
  const cmd = parts[0].toUpperCase();
  if (cmd === 'QUIT') return { cmd: 'QUIT' };
  if (cmd === 'W') {
    const handle = parseInt(parts[1], 16);
    if (!Number.isFinite(handle)) return { cmd: 'BAD', raw: s, why: 'bad handle' };
    const hexData = (parts.slice(2).join('') || '').replace(/[^0-9a-fA-F]/g, '');
    if (hexData.length % 2 !== 0) return { cmd: 'BAD', raw: s, why: 'odd hex length' };
    return { cmd: 'W', handle, data: Buffer.from(hexData, 'hex') };
  }
  if (cmd === 'R') {
    const handle = parseInt(parts[1], 16);
    if (!Number.isFinite(handle)) return { cmd: 'BAD', raw: s, why: 'bad handle' };
    return { cmd: 'R', handle };
  }
  return { cmd: 'UNKNOWN', raw: s };
}

/* ------------------------------------------------------------------ *
 *  handle 映射：我们的 value handle ↔ ESPHome 发现到的 handle
 * ------------------------------------------------------------------ */

/**
 * @param {Array} services  来自 BluetoothGATTGetServicesResponse（多批合并后）
 * @returns {{ourToEsp: Map<number,number>, espToOur: Map<number,number>, chars: Array, note: string}}
 */
function buildHandleMap(services) {
  const chars = [];
  for (const s of services || []) {
    for (const c of s.characteristics || []) chars.push({ ...c, serviceUuid: s.shortUuid });
  }
  const ourToEsp = new Map();
  const espToOur = new Map();
  const notes = [];

  for (const [uuidHex, ourValue] of Object.entries(KNOWN_UUID_TO_OUR_HANDLE)) {
    const uuid = Number(uuidHex);
    const c = chars.find((x) => x.shortUuid === uuid);
    if (!c) {
      notes.push(`uuid 0x${uuid.toString(16).padStart(4, '0')} 未在服务里找到`);
      continue;
    }
    ourToEsp.set(ourValue, c.handle);
    espToOur.set(c.handle, ourValue);
    const cccd = (c.descriptors || []).find((d) => d.shortUuid === CCCD_UUID);
    const espCccd = cccd ? cccd.handle : c.handle + 1;
    ourToEsp.set(ourValue + 1, espCccd);
    espToOur.set(espCccd, ourValue + 1);
  }

  return { ourToEsp, espToOur, chars, note: notes.join('; ') };
}

/* ------------------------------------------------------------------ *
 *  main
 * ------------------------------------------------------------------ */

async function main() {
  const argv = process.argv.slice(2);
  let idx = 0;
  if (argv[0] === 'bridge') idx = 1;
  let mac = env.GW3_MAC || DEFAULT_MAC;
  if (argv[idx] && /^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/.test(argv[idx])) mac = argv[idx];

  const host = env.GW3_HOST || '192.168.3.34';
  const port = Number(env.GW3_PORT || 6053);
  const debug = env.GW3_DEBUG === '1';
  const macInt = macToInt(mac);

  let finished = false;
  let connected = false; // 建链成功后置 true：任何退出路径都必须先发 BluetoothDeviceRequest(DISCONNECT)
  // ★ 全局单飞锁（与 ble-env-read / verify / ble-env-live 共用 run-logs/gw3.lock）：btproxy 1.1.1 见不得同时两个客户端
  let gwLock = null;
  if (process.env.GW3_NO_LOCK !== '1') {
    gwLock = await acquireGatewayLockWait({ waitMs: Number(process.env.GW3_LOCK_WAIT_MS ?? 8000) });
    if (!gwLock.ok) {
      console.log('FATAL connect: gw3 lock busy（另一个 6053 客户端在跑 pid=' + (gwLock.holder && gwLock.holder.pid) + '），稍后再试');
      logLine('lock busy: ' + JSON.stringify(gwLock.holder || {}));
      process.exit(1);
    }
    if (gwLock.waited) logLine('lock: 排队等到了（' + gwLock.waitedMs + 'ms）');
  }
  const client = new EsphomeClient({
    host,
    port,
    log: (m) => {
      if (debug) logLine(m);
    },
  });

  function fail(scope, message) {
    if (finished) return;
    finished = true;
    logLine(`FATAL ${scope}: ${message}`);
    const done = () => {
      // ★ 优雅关：DisconnectRequest → socket.end() → 等 ~1.2s（btproxy 1.1.1 有会话挂住就饿死后续 HELLO）
      Promise.resolve()
        .then(() => client.gracefulClose({ timeoutMs: 1200 }))
        .catch(() => {})
        .then(() => new Promise((r) => setTimeout(r, 400)))
        .then(() => { releaseGatewayLock(gwLock); process.exit(1); });
    };
    if (connected) {
      // ★ 教训：GATT 做完/超时退出前必须发 disconnect(type=1) 再关 socket，否则 btproxy 的 GATT 状态会挂住（之后 hello 都不回，只能重启）
      client.disconnectDevice(macInt, { timeoutMs: 900 }).then(done, done);
      setTimeout(done, 1800);
    } else {
      done();
    }
  }

  /* ---------- 1) TCP + hello ---------- */
  try {
    await client.open({ timeoutMs: 6000, helloTimeoutMs: Number(env.GW3_HELLO_TIMEOUT_MS || 5000) });
  } catch (e) {
    fail('connect', `ESPHome API 连接/握手失败：${e.message}`);
    return;
  }
  logLine(`hello: server=${client.hello?.serverInfo || '?'} api=${client.hello?.major}.${client.hello?.minor} name=${client.hello?.name || '?'}`);

  /* ---------- 2) 可选密码认证（旧版 ESPHome；新版 2026.1+ 已自动认证） ---------- */
  if (env.GW3_API_PASSWORD) {
    try {
      await client.authenticate(env.GW3_API_PASSWORD, { timeoutMs: 3000 });
      logLine('auth ok');
    } catch (e) {
      fail('auth', `ESPHome API 认证失败：${e.message}`);
      return;
    }
  }

  /* ---------- 3) device info（best-effort，仅日志） ---------- */
  try {
    const di = await client.getDeviceInfo({ timeoutMs: 1500 });
    logLine(
      `device: name=${di.name} version=${di.esphomeVersion} proxyFlags=${di.bluetoothProxyFeatureFlags} btMac=${di.bluetoothMacAddress} apiEnc=${di.apiEncryptionSupported}`,
    );
  } catch (_) {
    logLine('device info: 无响应（可忽略）');
  }

  /* ---------- 4) address_type ---------- */
  try {
    const cf = await client.getConnectionsFree({ timeoutMs: 1500 });
    logLine(`connections_free free=${cf.free}/${cf.limit} allocated=[${cf.allocated.map((a) => '0x' + a.toString(16)).join(',')}]`);
    // 若槽位里还挂着自己的旧连接（上一次没清干净）→ 先发 DISCONNECT 清掉
    if (cf.allocated.some((a) => a === macInt)) {
      logLine('allocated 里有本设备（残槽）→ 先发 DISCONNECT 清掉');
      try {
        await client.disconnectDevice(macInt, { timeoutMs: 1500 });
      } catch (_) { /* ignore */ }
      await new Promise((r) => setTimeout(r, 1500));
    }
  } catch (e) {
    logLine(`connections_free 查询失败（忽略）：${e.message}`);
  }

  let addrType = null;
  if (env.GW3_ADDR_TYPE !== undefined && env.GW3_ADDR_TYPE !== '') {
    const n = Number(env.GW3_ADDR_TYPE);
    if (Number.isFinite(n)) addrType = n;
  }
  // ★ 先见广播再 connect（加湿器广播「突发+长睡」：60s 里 5 条、最长静默 ~34s；9s 窗口落进静默期必失败）
  const waitAdvMs = env.GW3_SCAN_SEC !== undefined
    ? Number(env.GW3_SCAN_SEC) * 1000
    : Number(env.GW3_WAIT_ADV_MS ?? 45000);
  if (addrType === null && waitAdvMs > 0) {
    const tAdv = Date.now();
    const seen = await scanForAddress(client, macInt, Math.max(1, waitAdvMs / 1000), { unsubscribeOnHit: false });
    if (seen) {
      if (typeof seen.addressType === 'number') addrType = seen.addressType;
      logLine(`广播出现: ${intToMac(macInt)} rssi=${seen.rssi} address_type=${seen.addressType}（等 ${Date.now() - tAdv}ms）→ 立刻 connect`);
    } else {
      logLine(`等广播 ${Math.round(waitAdvMs / 1000)}s 没看到 ${mac}（仍尝试 connect）`);
    }
  }
  if (addrType === null) {
    // 实测教训：加湿器 MAC 是 FF:FF:7B:...（看起来像 random static）但实际是 **public(0)**；
    // MAC 高位推不可靠 → 默认先按 public(0)，失败再换 1 重试（见下面的 attempts）
    addrType = 0;
    logLine('未观测到广播 → 默认先按 address_type=0(public)，失败再试 1');
  }

  const rssiMin = Number(env.GW3_RSSI_MIN ?? -127);
  if (env.GW3_RSSI_MIN !== undefined && seenRssi.last !== null && seenRssi.last < rssiMin) {
    fail('connect', `ConnectionStatus=Disconnected RSSI=${seenRssi.last} < GW3_RSSI_MIN=${rssiMin}`);
    return;
  }

  /* ---------- 5) 连接槽查询 + BLE 建链（失败清残槽，重试 2–3 次，间隔 5–10s） ---------- */
  const requestType = Number(env.GW3_CONNECT_TYPE ?? DEVICE_REQ.CONNECT_V3_WITH_CACHE);
  // ★ 必须 > chip 的 20s 连接窗口（29s 9s 超时会把连接提前 cancel → 只看到 0x-2，永远看不到真实 0x208）
  const connTimeout = Number(env.GW3_CONNECT_TIMEOUT_MS ?? 26000);
  const maxAttempts = Number(env.GW3_CONNECT_ATTEMPTS ?? 5);
  const gapMs = Number(env.GW3_CONNECT_GAP_MS ?? 7000);
  const explicitType = env.GW3_ADDR_TYPE !== undefined && env.GW3_ADDR_TYPE !== '';
  const typeOrder = explicitType ? [addrType] : [addrType, addrType === 1 ? 0 : 1];
  let conn = null;
  for (let i = 0; i < maxAttempts && !conn; i += 1) {
    const at = typeOrder[i % typeOrder.length];
    let r = null;
    let err = null;
    try {
      r = await client.connectDevice({ address: macInt, addressType: at, requestType, timeoutMs: connTimeout });
    } catch (e) {
      err = e;
    }
    if (r && r.connected) {
      conn = r;
      connected = true;
      logLine(`connected: mtu=${r.mtu} address_type=${at} request_type=${requestType} attempt=${i + 1}`);
      try {
        client.unsubscribeAdvertisements();
      } catch (_) { /* ignore */ }
      break;
    }
    logLine(`connect 失败 attempt=${i + 1}/${maxAttempts}: address_type=${at} ${r ? 'error=' + r.error : 'err=' + (err && err.message)}`);
    // ★ 失败后发 DISCONNECT 清残槽（0x208 = HCI Connection Timeout 时槽位可能还挂着），等 1.5s
    try {
      await client.disconnectDevice(macInt, { timeoutMs: 1500 });
    } catch (_) { /* ignore */ }
    if (i < maxAttempts - 1) await new Promise((res) => setTimeout(res, gapMs));
  }
  if (!conn) {
    fail('connect', 'BLE 建链失败（ConnectionStatus=Disconnected：网关拒绝或超时；0x208=HCI Connection Timeout：加湿器广播稀疏时等它广播一次或稍后再试）');
    return;
  }

  /* ---------- 6) GATT 服务发现 → handle 映射 ---------- */
  let services = [];
  try {
    services = await client.getServices(macInt, { timeoutMs: Number(env.GW3_SERVICES_TIMEOUT_MS ?? 8000) });
  } catch (e) {
    fail('services', `GATT 服务发现失败（probe-services timeout）：${e.message}`);
    return;
  }
  const map = buildHandleMap(services);
  logLine(`services=${services.length} chars=${map.chars.length} mapped=${map.ourToEsp.size}${map.note ? ' | ' + map.note : ''}`);
  if (map.ourToEsp.size === 0) {
    logLine('警告：服务里没有已知特征（uuid 0x0004/0x0010/0x0019/0x0017/0x0018/0x001a/0x001b/0x001c）——handle 将直通，通知无法反查');
  }

  const toEsp = (h) => (map.ourToEsp.has(h) ? map.ourToEsp.get(h) : h);
  const toOur = (h) => (map.espToOur.has(h) ? map.espToOur.get(h) : h);

  /* ---------- 7) 订阅 notify（所有 NOTIFY/INDICATE 特征） ---------- */
  if (env.GW3_NOTIFY_ALL !== '0') {
    const targets = map.chars.filter((c) => (c.properties & (CHAR_PROP.NOTIFY | CHAR_PROP.INDICATE)) !== 0);
    for (const c of targets) {
      try {
        await client.notify(macInt, c.handle, true, { timeoutMs: 3000 });
        logLine(`notify enable ok: uuid=0x${String(c.shortUuid ?? 0).padStart(4, '0')} handle=0x${hex4(c.handle)}`);
      } catch (e) {
        logLine(`notify enable FAILED: uuid=0x${String(c.shortUuid ?? 0).padStart(4, '0')} handle=0x${hex4(c.handle)}: ${e.message}`);
      }
    }
    if (targets.length === 0) logLine('无可订阅的 notify 特征（服务里 properties 没标 NOTIFY/INDICATE）');
  }

  /* ---------- 8) 通知转发 ---------- */
  client.on('notify', ({ handle, data }) => {
    const ourHandle = toOur(handle);
    outLine(`N ${hex4(ourHandle)} ${hex(data)}`);
  });
  client.on('connection', (r) => {
    if (!r.connected) logLine(`connection event: connected=false error=${r.error}`);
  });
  client.on('serverDisconnect', () => {
    logLine('server 发出 DisconnectRequest，关闭');
  });
  client.on('closed', () => {
    if (!finished) {
      logLine('ESPHome 连接关闭');
      finished = true;
      process.exitCode = 1;
      setTimeout(() => process.exit(1), 50);
    }
  });

  // 信号：先 disconnect 再退（避免挂住 btproxy）
  const onSignal = () => {
    if (finished) process.exit(0);
    finished = true;
    const done = () => Promise.resolve()
      .then(() => (connected ? client.disconnectDevice(macInt, { timeoutMs: 900 }).catch(() => {}) : null))
      .then(() => client.gracefulClose({ timeoutMs: 1200 }).catch(() => {}))
      .then(() => new Promise((r) => setTimeout(r, 300)))
      .then(() => { releaseGatewayLock(gwLock); process.exit(0); });
    done();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  /* ---------- 9) READY + stdin 循环 ---------- */
  outLine('READY');

  let chain = Promise.resolve();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  async function finish(code = 0) {
    if (finished) return;
    finished = true;
    try {
      rl.close();
    } catch (_) { /* ignore */ }
    try {
      await client.disconnectDevice(macInt, { timeoutMs: 1200 });
    } catch (_) { /* best-effort */ }
    try {
      await client.gracefulClose({ timeoutMs: 1200 });
    } catch (_) { /* ignore */ }
    await new Promise((r) => setTimeout(r, 400));
    releaseGatewayLock(gwLock);
    process.exit(code);
  }

  async function handleLine(line) {
    const p = parseLine(line);
    if (!p) return;
    if (p.cmd === 'QUIT') {
      await finish(0);
      return;
    }
    if (p.cmd === 'BAD' || p.cmd === 'UNKNOWN') {
      logLine(`忽略无法解析的行: ${p.raw}`);
      return;
    }
    if (p.cmd === 'W') {
      const espHandle = toEsp(p.handle);
      // 写方式按标准 Bluetooth properties 位图（ble-probe 实测）：
      //   0x02 READ | 0x04 WRITE_WITHOUT_RESPONSE | 0x08 WRITE | 0x10 NOTIFY | 0x20 INDICATE | 0x80 EXT
      // 0x0015 / 0x0018 props=0x14 = WWR+NOTIFY（无 WRITE 位）→ 必须 response:false；
      // 只有 0x001b props=0x98 有 WRITE(0x08) → 才用带响应写。
      const ch = map && map.chars ? map.chars.find((c) => c.handle === espHandle) : null;
      const props = ch ? (ch.properties || 0) : 0;
      const writeWithResp = (props & 0x08) !== 0 && (props & 0x04) === 0;
      try {
        await client.write(macInt, espHandle, p.data, { response: writeWithResp, timeoutMs: writeWithResp ? 2500 : 1400 });
        if (writeWithResp) logLine(`write 0x${hex4(p.handle)} props=0x${props.toString(16)} → 带响应写 OK`);
        outLine(`OK W ${hex4(p.handle)}`);
      } catch (e) {
        if (!writeWithResp && e.code === 'ESPHOME_WRITE_TIMEOUT') {
          // 没等到写完成回应：按 WWR 语义视为已发出（与 GattTool 的 OK W 语义一致）
          logLine(`write 0x${hex4(p.handle)} 无写完成回应（${e.message}），按已发出处理`);
          outLine(`OK W ${hex4(p.handle)}`);
        } else {
          outLine(`ERR W ${hex4(p.handle)} ${reasonText(e)}`);
        }
      }
      return;
    }
    if (p.cmd === 'R') {
      const espHandle = toEsp(p.handle);
      try {
        const data = await client.read(macInt, espHandle, { timeoutMs: 3200 });
        if (data.length === 0) outLine(`OK R ${hex4(p.handle)}`);
        else outLine(`OK R ${hex4(p.handle)} ${hex(data)}`);
      } catch (e) {
        outLine(`ERR R ${hex4(p.handle)} ${reasonText(e)}`);
      }
    }
  }

  rl.on('line', (line) => {
    chain = chain.then(() => handleLine(line)).catch((e) => logLine(`line handler error: ${e.message}`));
  });
  rl.on('close', () => {
    chain.then(() => finish(0)).catch(() => finish(0));
  });

  return new Promise(() => {}); // 常驻，直到 finish() 或 stdin 关闭
}

/* 全局：记录最近一次广播的 RSSI 供 GW3_RSSI_MIN 使用 */
const seenRssi = { last: null };

/** 订阅广播并在 seconds 内等目标 MAC 出现；返回 {addressType, rssi} 或 null
 *  unsubscribeOnHit=false：命中时不发退订（让调用方在同一毫秒内发 connect，之后再退订） */
function scanForAddress(client, macInt, seconds, { unsubscribeOnHit = true } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const onAdv = (a) => {
      if (a.address === macInt) {
        done = true;
        seenRssi.last = a.rssi;
        cleanup(unsubscribeOnHit);
        resolve({ addressType: a.addressType, rssi: a.rssi, hitAt: Date.now() });
      }
    };
    const timer = setTimeout(() => {
      if (done) return;
      cleanup();
      resolve(null);
    }, seconds * 1000);
    function cleanup(unsub = true) {
      clearTimeout(timer);
      client.off('adv', onAdv);
      if (unsub) {
        try {
          client.unsubscribeAdvertisements();
        } catch (_) { /* ignore */ }
      }
    }
    client.on('adv', onAdv);
    try {
      client.subscribeAdvertisements(0);
    } catch (_) { /* ignore */ }
  });
}

function reasonText(e) {
  if (e && e.code === 'ESPHOME_GATT_ERROR') {
    const c = e.gattError;
    const att = typeof c === 'number' ? ` att=0x${(c & 0xff).toString(16).padStart(2, '0')}` : '';
    return `esphome_gatt_error code=${c}${att}`;
  }
  return `${e && e.code ? e.code + ' ' : ''}${e && e.message ? e.message : String(e)}`;
}

if (require.main === module) {
  main().catch((e) => {
    logLine(`FATAL unexpected: ${e && e.stack ? e.stack : e}`);
    process.exit(1);
  });
}

module.exports = {
  parseLine,
  buildHandleMap,
  main,
  KNOWN_UUID_TO_OUR_HANDLE,
  DEFAULT_MAC,
  reasonText,
};
