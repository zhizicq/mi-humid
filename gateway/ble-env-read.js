#!/usr/bin/env node
'use strict';
/**
 * ble-env-read.js —— 经网关 btproxy（ESPHome native API）听 BLE 广播，用 bindkey 解 MiBeacon v5，
 *                    读米家蓝牙温湿度计（miaomiaoce.sensor_ht.t2 / LYWSD03MMC 类, product_id 0x055B）。
 *
 * 只读广播：订阅 advertisements（msg 66），**不发任何 GATT / BLE 写**。不打印 bindkey。
 *
 * 连接生命周期（实测教训：btproxy 1.1.1 有一条连接挂着没优雅断开 → 之后所有新连接 HELLO 被饿死）：
 *   - 单飞锁 run-logs/gw3.lock（同一时刻只允许一个 6053 客户端）；
 *   - HELLO 超时 → 自愈一次：telnet 网关执行 `sh /data/gw3-btproxy.sh off/on` → 等 9s → 重连（最多 1 次）；
 *   - 任何退出路径都先 gracefulClose（DisconnectRequest → socket.end() → 等 ~1.2s）→ 再退出。
 *
 * 用法：
 *   node gateway/ble-env-read.js --seconds 90
 *   node gateway/ble-env-read.js --mac A4:C1:38:1A:C5:73 --seconds 60 --host 192.168.3.34
 *
 * 环境变量：
 *   GW3_AUTO_RESTART=0        关闭 HELLO 超时后的 telnet 自愈
 *   GW3_TELNET_USER/PASS      telnet 凭据（默认 admin/admin；不打印）
 *
 * 输出：
 *   stdout  BLE_ENV ts=... mac=... rssi=... counter=0x.. temp=21.2 humidity=52.9 ...
 *           BLE_ENV_FAIL reason=...
 *           BLE_ENV_DONE seconds=.. seen=.. distinct=.. decrypt_ok=.. fail=.. last={...}
 *   文件    run-logs/ble-env-YYYYMMDD.log  （raw adv hex + 明文 hex + TLV）
 *           run-logs/ble-env-latest.json  （最近一次成功读数）
 *
 * 退出码：0 = 至少解成功一条；2 = 没解成功 / 网关连不上；3 = 已有另一个网关客户端（锁）
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let api;
try {
  api = require(path.join(__dirname, '..', 'ble', 'gw3-bridge', 'esphome-api.js'));
} catch (e) {
  console.error(`[ble-env] 缺少 esphome 客户端：${e.message}`);
  process.exit(2);
}
const { EsphomeClient, macToInt } = api;
const { decodeAdvData } = require('./ble-env.js');
const { sleep, acquireGatewayLockWait, releaseGatewayLock, telnetRestartBtproxy } = require('./gw3-lifecycle.js');

/* ---------------- args ---------------- */
function parseArgs(argv) {
  const a = { seconds: 90, host: '192.168.3.34', port: 6053, mac: null, log: null, latest: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const x = argv[i];
    if (x === '--seconds') a.seconds = Number(argv[++i]);
    else if (x === '--host') a.host = argv[++i];
    else if (x === '--port') a.port = Number(argv[++i]);
    else if (x === '--mac') a.mac = argv[++i];
    else if (x === '--log') a.log = argv[++i];
    else if (x === '--latest') a.latest = argv[++i];
    else if (x === '--help' || x === '-h') a.help = true;
  }
  return a;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log('用法: node ble-env-read.js [--seconds 90] [--mac A4:C1:38:1A:C5:73] [--host 192.168.3.34] [--port 6053] [--log <file>] [--latest <file>]');
  process.exit(0);
}

/* ---------------- tokens.json（不打印 bindkey） ---------------- */
function normMac(m) {
  return String(m || '').trim().toUpperCase().replace(/-/g, ':');
}
function loadSensor() {
  const p = path.join(__dirname, '..', 'miio', 'tokens.json');
  if (!fs.existsSync(p)) throw new Error(`找不到 ${p}`);
  const j = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
  const list = j.devices || j.list || [];
  const wantMac = args.mac ? normMac(args.mac) : null;
  let entry = null;
  if (wantMac) entry = list.find((d) => normMac(d.mac) === wantMac) || null;
  if (!entry) entry = list.find((d) => /miaomiaoce\.sensor_ht/i.test(String(d.model || ''))) || null;
  if (!entry) throw new Error('tokens.json 里找不到温湿度计（model=miaomiaoce.sensor_ht.t2）');
  const mac = wantMac || normMac(entry.mac);
  const bk = entry.beaconkey ? String(entry.beaconkey).replace(/[^0-9a-fA-F]/g, '') : '';
  if (bk.length !== 32) throw new Error(`设备 ${mac} 缺少有效 beaconkey（需 32 hex / 16B）`);
  const bindkey = Buffer.from(bk, 'hex');
  const keyid = crypto.createHash('sha256').update(bindkey).digest('hex').slice(0, 8);
  return { mac, bindkey, keyid, name: entry.name || '', model: entry.model || '', did: entry.did || '' };
}

/* ---------------- 日志 ---------------- */
const LOG_DIR = path.join(__dirname, '..', 'run-logs');
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
function ymd() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}
const logFile = args.log || path.join(LOG_DIR, `ble-env-${ymd()}.log`);
const latestFile = args.latest || path.join(LOG_DIR, 'ble-env-latest.json');
function logLine(s) {
  const line = `[${new Date().toISOString()}] ${s}`;
  try {
    fs.appendFileSync(logFile, `${line}\n`, 'utf8');
  } catch (_) { /* ignore */ }
}
const fmtVal = (v) => (v === null || v === undefined ? 'null' : String(v));

/* ---------------- main ---------------- */
(async () => {
  let sensor;
  try {
    sensor = loadSensor();
  } catch (e) {
    console.error(`[ble-env] ${e.message}`);
    process.exit(2);
  }
  console.log(`BLE_ENV_TARGET mac=${sensor.mac} model=${sensor.model} name=${JSON.stringify(sensor.name)} keyid=${sensor.keyid} log=${logFile}`);
  logLine(`TARGET mac=${sensor.mac} model=${sensor.model} keyid=${sensor.keyid}`);

  /* ---------- 单飞锁 ---------- */
  // 单飞锁：别的 6053 客户端在跑就排队等（最多 GW3_LOCK_WAIT_MS，默认 20s）
  const lock = await acquireGatewayLockWait({ waitMs: Number(process.env.GW3_LOCK_WAIT_MS ?? 20000) });
  if (!lock.ok) {
    console.error(`BLE_ENV_BUSY holder_pid=${lock.holder && lock.holder.pid} since=${lock.holder && lock.holder.ts}`);
    process.exit(3);
  }
  if (lock.waited) logLine(`lock: 排队等到（${lock.waitedMs}ms）`);

  let client = null;
  let exiting = false;

  async function gracefulExit(code) {
    if (exiting) return;
    exiting = true;
    try {
      if (client) {
        try {
          client.unsubscribeAdvertisements();
        } catch (_) { /* ignore */ }
        // ★ 必须优雅关（先 DisconnectRequest → socket.end() → 等 ~1.2s）：否则 btproxy 1.1.1 会把后面所有连接饿死
        await client.gracefulClose({ timeoutMs: 1500 });
      }
    } catch (_) { /* ignore */ }
    try {
      await sleep(1200);
    } catch (_) { /* ignore */ }
    releaseGatewayLock(lock);
    process.exit(code);
  }

  const stats = {
    seen: 0,
    distinct: 0,
    ok: 0,
    fail: 0,
    failByReason: {},
    lastValues: null,
    lastTs: null,
    lastCounter: null,
    lastRssi: null,
    lastPrintKey: undefined,
  };
  const seenFrames = new Set();
  const loggedReasons = new Set();
  const targetInt = macToInt(sensor.mac);

  function countFail(reason, extra = {}) {
    stats.fail += 1;
    stats.failByReason[reason] = (stats.failByReason[reason] || 0) + 1;
    if (!loggedReasons.has(reason)) {
      loggedReasons.add(reason);
      const bits = [`reason=${reason}`];
      if (extra.detail) bits.push(`detail=${extra.detail}`);
      if (extra.advHex) bits.push(`adv=${extra.advHex}`);
      const line = `BLE_ENV_FAIL ${bits.join(' ')}`;
      console.log(line);
      logLine(line);
    } else {
      logLine(`FAIL reason=${reason}${extra.advHex ? ` adv=${extra.advHex}` : ''}`);
    }
  }

  function attachAdvHandler(c) {
    c.on('adv', (a) => {
      if (a.address !== targetInt) return;
      stats.seen += 1;
      const ts = new Date().toISOString();
      if (!a.data || a.data.length === 0) {
        countFail('no_raw_ad_data');
        return;
      }
      const advHex = a.data.toString('hex');
      let r;
      try {
        r = decodeAdvData({ advData: a.data, sourceMac: sensor.mac, bindkey: sensor.bindkey });
      } catch (e) {
        r = { ok: false, reason: 'exception', detail: e.message };
      }
      if (!r.ok) {
        countFail(r.reason, { advHex, detail: r.detail });
        return;
      }
      const key = `${r.frame.counter}:${r.plaintext.toString('hex')}`;
      if (!seenFrames.has(key)) {
        seenFrames.add(key);
        stats.distinct += 1;
      }
      stats.ok += 1;

      const v = r.values || {};
      const merged = { ...(stats.lastValues || {}) };
      for (const k of ['temperature', 'humidity', 'battery', 'voltage', 'lowBattery']) {
        if (v[k] !== null && v[k] !== undefined) merged[k] = v[k];
      }
      stats.lastValues = merged;

      if (stats.lastCounter === r.frame.counter && stats.lastPrintKey === key) {
        logLine(`REPEAT adv=${advHex} counter=0x${r.frame.counter.toString(16)}`);
        return;
      }
      stats.lastCounter = r.frame.counter;
      stats.lastPrintKey = key;
      stats.lastTs = ts;
      stats.lastRssi = a.rssi;

      const line = [
        `BLE_ENV ts=${ts}`,
        `mac=${sensor.mac}`,
        `rssi=${fmtVal(a.rssi)}`,
        `counter=0x${r.frame.counter.toString(16)}`,
        `temp=${fmtVal(v.temperature)}`,
        `humidity=${fmtVal(v.humidity)}`,
        `battery=${fmtVal(v.battery)}`,
        `volt=${fmtVal(v.voltage)}`,
        `enc=${r.encrypted ? 1 : 0}`,
        `product=0x${r.frame.productId.toString(16).padStart(4, '0')}`,
      ].join(' ');
      console.log(line);
      logLine(`${line} adv=${advHex} pt=${r.plaintext.toString('hex')} tlv=${JSON.stringify(r.objects)}`);
      if (r.truncated) logLine(`WARN 明文 TLV 被截断 pt=${r.plaintext.toString('hex')}`);

      try {
        fs.writeFileSync(
          latestFile,
          `${JSON.stringify({
            ts,
            mac: sensor.mac,
            rssi: a.rssi,
            counter: r.frame.counter,
            temperature: v.temperature,
            humidity: v.humidity,
            battery: v.battery,
            voltage: v.voltage,
            values: merged,
          }, null, 2)}\n`,
          'utf8',
        );
      } catch (_) { /* ignore */ }
    });
  }

  async function openOnce() {
    const c = new EsphomeClient({ host: args.host, port: args.port });
    attachAdvHandler(c);
    const hello = await c.open({ timeoutMs: 6000, helloTimeoutMs: 6000 });
    return { c, hello };
  }

  // 首次连接；HELLO 超时 → telnet 自愈 1 次
  let hello;
  try {
    const r = await openOnce();
    client = r.c;
    hello = r.hello;
  } catch (e1) {
    logLine(`HELLO_FAIL code=${e1.code} detail=${e1.message}`);
    const auto = process.env.GW3_AUTO_RESTART === '1'; // 自愈默认关（=1 才开）：反复 off/on 会互相打断（ble-probe 实测），重启交给 ble-probe
    const healable = /HELLO_TIMEOUT|TCP_TIMEOUT|TCP_ERROR|ESPHOME_DISCONNECTED/.test(String(e1.code || ''));
    if (auto && healable) {
      console.log(`BLE_ENV_HEAL 触发：HELLO 超时（${e1.code}），telnet 重启 btproxy（最多 1 次）`);
      logLine(`HEAL start code=${e1.code}`);
      const rr = await telnetRestartBtproxy({
        host: args.host,
        log: (m) => {
          if (process.env.GW3_DEBUG === '1') logLine(`HEAL ${m}`);
        },
      });
      logLine(`HEAL telnet ok=${rr.ok} why=${rr.why || ''}`);
      if (rr.ok) {
        // 实测：重启后 ~30s 才稳定（等 9s 就重连会把 btproxy 又卡死）
        await sleep(Number(process.env.GW3_RESTART_WAIT_MS ?? 30000));
        try {
          const r2 = await openOnce();
          client = r2.c;
          hello = r2.hello;
          logLine('HEAL reconnect ok');
        } catch (e2) {
          console.error(`BLE_ENV_FAIL reason=esphome_${e2.code || 'error'} detail=${e2.message}`);
          logLine(`HELLO_FAIL_AFTER_HEAL code=${e2.code} detail=${e2.message}`);
          await gracefulExit(2);
          return;
        }
      } else {
        console.error(`BLE_ENV_FAIL reason=esphome_${e1.code || 'error'} detail=HELLO 超时且 telnet 自愈失败（${rr.why || 'unknown'}）`);
        await gracefulExit(2);
        return;
      }
    } else {
      console.error(`BLE_ENV_FAIL reason=esphome_${e1.code || 'error'} detail=${e1.message}`);
      await gracefulExit(2);
      return;
    }
  }
  console.log(`HELLO api=${hello.major}.${hello.minor} server=${JSON.stringify(hello.serverInfo)} name=${JSON.stringify(hello.name)}`);

  client.subscribeAdvertisements(0);

  await new Promise((resolve) => {
    const t = setTimeout(resolve, Math.max(1000, args.seconds * 1000));
    const stop = () => {
      clearTimeout(t);
      resolve();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });

  const summary = [
    'BLE_ENV_DONE',
    `seconds=${args.seconds}`,
    `seen=${stats.seen}`,
    `distinct=${stats.distinct}`,
    `decrypt_ok=${stats.ok}`,
    `fail=${stats.fail}`,
    `fail_reasons=${JSON.stringify(stats.failByReason)}`,
    `last=${JSON.stringify(stats.lastValues)}`,
  ].join(' ');
  console.log(summary);
  logLine(summary);
  await gracefulExit(stats.ok > 0 ? 0 : 2);
})().catch(async (e) => {
  console.error(`BLE_ENV_FAIL reason=uncaught detail=${e && e.stack ? e.stack : e}`);
  process.exit(2);
});
