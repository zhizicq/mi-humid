'use strict';
/**
 * ble-env-live.js —— 「一次读」BLE 温湿度计（给 controller 的湿度源用）
 *
 * 流程：单飞锁 → 连网关 6053（hello）→ 订阅广播 → 等目标 MAC 的 MiBeacon v5 加密帧
 *       → bindkey 解密 → 拿到 humidity（顺便收 temperature/battery/rssi）→ 立刻退订 + 优雅断开。
 * 约束：
 *   - 只读广播，不发任何 GATT/BLE 写；不打印 bindkey。
 *   - 同一时刻只允许一个 6053 客户端（文件锁 run-logs/gw3.lock；busy 就返回 {ok:false, reason:'busy'}）。
 *   - hello 失败 → 等 2.5s 重试一次（不猛连）；仍失败 → {ok:false, reason:'hello_failed'}。
 *   - 总时间预算 maxMs（默认 22000ms）：传感器约 4.8s 一条，一般 5–20s 能拿到湿度帧。
 *   - 无论成功失败，退出前都 gracefulClose（DisconnectRequest → socket.end() → 等 ~0.3s）。
 *
 * @param {{host?:string, port?:number, mac?:string, maxMs?:number, bindkeyEnv?:string}} [opts]
 * @returns {Promise<{ok:true, humidity:number, temperature:number|null, battery:number|null, rssi:number|null, counter:number|null, ts:string, ageMs:number}
 *                  |{ok:false, reason:string, detail?:string}>}
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const { EsphomeClient, macToInt } = require(path.join(ROOT, 'ble', 'gw3-bridge', 'esphome-api.js'));
const { decodeAdvData } = require('./ble-env.js');
const { sleep, acquireGatewayLockWait, releaseGatewayLock } = require('./gw3-lifecycle.js');

const DEFAULT_MAC = 'A4:C1:38:1A:C5:73';

function normMac(m) {
  return String(m || '').trim().toUpperCase().replace(/-/g, ':');
}

function loadSensor(macWanted) {
  const p = path.join(ROOT, 'miio', 'tokens.json');
  if (!fs.existsSync(p)) throw new Error(`找不到 ${p}`);
  const j = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
  const list = j.devices || j.list || [];
  const want = macWanted ? normMac(macWanted) : null;
  let entry = null;
  if (want) entry = list.find((d) => normMac(d.mac) === want) || null;
  if (!entry) entry = list.find((d) => /miaomiaoce\.sensor_ht/i.test(String(d.model || ''))) || null;
  if (!entry) throw new Error('tokens.json 里找不到温湿度计（model=miaomiaoce.sensor_ht.t2）');
  const mac = normMac(entry.mac) || DEFAULT_MAC;
  const bk = entry.beaconkey ? String(entry.beaconkey).replace(/[^0-9a-fA-F]/g, '') : '';
  if (bk.length !== 32) throw new Error(`设备 ${mac} 缺少有效 beaconkey（需 32 hex / 16B）`);
  const bindkey = Buffer.from(bk, 'hex');
  const keyid = crypto.createHash('sha256').update(bindkey).digest('hex').slice(0, 8);
  return { mac, bindkey, keyid };
}

async function readBleEnvLive(opts = {}) {
  const t0 = Date.now();
  const maxMs = Number.isFinite(opts.maxMs) ? opts.maxMs : 22000;
  const host = opts.host || '192.168.3.34';
  const port = Number(opts.port || 6053);

  let sensor;
  try {
    sensor = loadSensor(opts.mac);
  } catch (e) {
    return { ok: false, reason: 'no_token', detail: e.message };
  }

  const lock = await acquireGatewayLockWait({ waitMs: Number(process.env.GW3_LOCK_WAIT_MS ?? 3000) });
  if (!lock.ok) {
    return { ok: false, reason: 'busy', detail: `另一个 6053 客户端在跑 pid=${lock.holder && lock.holder.pid}` };
  }

  let client = null;
  try {
    /* ---- hello（失败等 2.5s 重试一次） ---- */
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await sleep(2500);
      const c = new EsphomeClient({ host, port });
      try {
        const hello = await c.open({ timeoutMs: 5000, helloTimeoutMs: 5000 });
        if (!hello) throw new Error('no hello');
        client = c;
        break;
      } catch (e) {
        lastErr = e;
        try {
          await c.gracefulClose({ timeoutMs: 600 });
        } catch (_) { /* ignore */ }
      }
    }
    if (!client) {
      return { ok: false, reason: 'hello_failed', detail: `${lastErr && lastErr.code ? lastErr.code : 'error'}: ${lastErr && lastErr.message ? lastErr.message : ''}` };
    }

    /* ---- 订阅 + 等湿度帧 ---- */
    const macInt = macToInt(sensor.mac);
    const budget = Math.max(1000, maxMs - (Date.now() - t0));
    const got = await new Promise((resolve) => {
      const state = { humidity: null, temperature: null, battery: null, rssi: null, counter: null, ts: null };
      let finished = false;
      const timer = setTimeout(() => finish(false, state.humidity !== null ? 'ok' : 'timeout'), budget);

      function finish(ok, why) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        try {
          client.off('adv', onAdv);
        } catch (_) { /* ignore */ }
        if (ok) resolve({ ok: true, ...state });
        else resolve({ ok: false, reason: why || 'timeout', partial: { ...state } });
      }

      function onAdv(a) {
        if (finished) return;
        if (a.address !== macInt) return;
        if (!a.data || a.data.length === 0) return;
        let r;
        try {
          r = decodeAdvData({ advData: a.data, sourceMac: sensor.mac, bindkey: sensor.bindkey });
        } catch (_) {
          return;
        }
        if (!r.ok) return;
        const v = r.values || {};
        if (v.humidity !== null && v.humidity !== undefined) {
          state.humidity = v.humidity;
          state.ts = new Date().toISOString();
          state.counter = r.frame.counter;
          state.rssi = a.rssi;
          finish(true);
          return;
        }
        if (v.temperature !== null && v.temperature !== undefined) {
          state.temperature = v.temperature;
          if (state.rssi === null) state.rssi = a.rssi;
          if (state.counter === null) state.counter = r.frame.counter;
          if (state.ts === null) state.ts = new Date().toISOString();
        }
        if (v.battery !== null && v.battery !== undefined) state.battery = v.battery;
      }

      client.on('adv', onAdv);
      try {
        client.subscribeAdvertisements(0);
      } catch (e) {
        finish(false, 'subscribe_failed');
      }
    });

    if (got.ok) {
      return {
        ok: true,
        humidity: got.humidity,
        temperature: got.temperature === null ? null : got.temperature,
        battery: got.battery === null ? null : got.battery,
        rssi: got.rssi === null ? null : got.rssi,
        counter: got.counter === null ? null : got.counter,
        ts: got.ts || new Date().toISOString(),
        ageMs: Date.now() - t0,
        keyid: sensor.keyid,
      };
    }
    return { ok: false, reason: got.reason || 'timeout', detail: `partial=${JSON.stringify(got.partial || {})}`, partial: got.partial };
  } finally {
    if (client) {
      try {
        client.unsubscribeAdvertisements();
      } catch (_) { /* ignore */ }
      try {
        await client.gracefulClose({ timeoutMs: 1200 });
      } catch (_) { /* ignore */ }
      try {
        client.close();
      } catch (_) { /* ignore */ }
    }
    await sleep(300);
    releaseGatewayLock(lock);
  }
}

module.exports = { readBleEnvLive, loadSensor, DEFAULT_MAC };
