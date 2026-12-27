#!/usr/bin/env node
'use strict';
/**
 * verify.js —— 最小端到端验证（不经过行协议，直接驱动 esphome-api.js）
 *
 * 验收标准（一步一步）：
 *   1) TCP 6053 → HELLO 成功
 *   2) 广播里能看到加湿器（打印 RSSI / address_type）
 *   3) BluetoothDeviceRequest 建链成功（打印 mtu）
 *   4) GATT 服务发现成功 → 打印 handle 映射（**不假设 0x0015 等**，全部来自发现结果）
 *   5) 读特征 uuid 0x0004（固件版本）→ 期望 "2.1.1_0006"
 *
 * ★ 退出前一定会发 BluetoothDeviceRequest(DISCONNECT) 再关 socket（否则 btproxy 会挂住，之后 hello 不回包）。
 *
 * 用法：node verify.js [host] [mac] [scanSec]
 * 退出码：0 = 全通；1 = 有一步失败
 */

const { EsphomeClient, macToInt, intToMac, DEVICE_REQ } = require('./esphome-api.js');
const { buildHandleMap } = require('./gw3-bridge.js');
const { acquireGatewayLockWait, releaseGatewayLock } = require('../../gateway/gw3-lifecycle.js');

const host = process.argv[2] || process.env.GW3_HOST || '192.168.3.34';
const mac = process.argv[3] || process.env.GW3_MAC || 'FF:FF:7B:02:1C:F2';
const scanSec = Number(process.argv[4] ?? 45); // 先等广播最多 45s（等到了会提前结束）
const port = Number(process.env.GW3_PORT || 6053);

const line = (s) => process.stdout.write(`[verify] ${s}\n`);

async function main() {
  const macInt = macToInt(mac);
  const lock = await acquireGatewayLockWait({ waitMs: Number(process.env.GW3_LOCK_WAIT_MS ?? 15000) });
  if (!lock.ok) { line(`BUSY 已有另一个网关客户端在跑（pid=${lock.holder && lock.holder.pid}），等了 ${lock.waitedMs || 0}ms`); return 1; }
  const client = new EsphomeClient({ host, port });
  let connected = false;
  let code = 1;
  try {
    // 1) 连接 + HELLO
    const hello = await client.open({ timeoutMs: 6000, helloTimeoutMs: 6000 });
    line(`OK 1/5 hello: api=${hello.major}.${hello.minor} server=${hello.serverInfo} name=${hello.name}`);

    // 2) 扫广播
    let addrType = null;
    let rssi = null;
    const seen = new Map();
    client.on('adv', (a) => {
      const m = intToMac(a.address);
      if (!seen.has(m)) seen.set(m, a);
      if (a.address === macInt && rssi === null) {
        addrType = a.addressType;
        rssi = a.rssi;
      }
    });
    client.subscribeAdvertisements(0);
    await new Promise((resolveScan) => {
      const t = setTimeout(resolveScan, Math.max(1000, scanSec * 1000));
      const onAdv = (a) => {
        if (a.address === macInt) {
          clearTimeout(t);
          client.off('adv', onAdv);
          resolveScan();
        }
      };
      client.on('adv', onAdv);
    });
    try {
      client.unsubscribeAdvertisements();
    } catch (_) { /* ignore */ }
    if (rssi !== null) {
      line(`OK 2/5 广播: ${mac} rssi=${rssi} dBm address_type=${addrType}（共看到 ${seen.size} 个地址）`);
    } else {
      line(`WARN 2/5 广播: ${scanSec}s 内未看到 ${mac}（看到 ${seen.size} 个地址）`);
    }
    const explicitType = process.env.GW3_ADDR_TYPE;
    if (explicitType !== undefined && explicitType !== '') {
      addrType = Number(explicitType);
      line(`     GW3_ADDR_TYPE=${explicitType} → 强制 address_type=${addrType}`);
    }
    if (addrType === null) {
      addrType = 0; // 实测：加湿器 FF:FF:7B:... 其实是 public(0)，MAC 高位推不可靠
      line('     未看到广播 → 先按 address_type=0(public) 试，失败再换 1');
    }

    // 3) 建链（地址类型猜错时换一种再试）
    let conn = null;
    // 5 次尝试，type 交替（0,1,0,1,0 → 3×0 + 2×1）；0x208 后 DISCONNECT → 等 GW3_CONNECT_GAP_MS(默认 7s) → 再试
    const attempts = Number(process.env.GW3_CONNECT_ATTEMPTS ?? 5);
    const gapMs = Number(process.env.GW3_CONNECT_GAP_MS ?? 7000);
    const explicit = process.env.GW3_ADDR_TYPE !== undefined && process.env.GW3_ADDR_TYPE !== '';
    const tries = [];
    for (let k = 0; k < attempts; k += 1) {
      tries.push(explicit ? addrType : (k % 2 === 0 ? addrType : (addrType === 1 ? 0 : 1)));
    }
    // 连续尝试窗口（抓设备被唤醒的那 20 秒）：GW3_ATTEMPT_WINDOW_MS 到点即停（默认 0 = 不限）
    const windowMs = Number(process.env.GW3_ATTEMPT_WINDOW_MS ?? 0);
    const tWin = Date.now();
    const deadline = windowMs > 0 ? tWin + windowMs : Infinity;
    for (let i = 0; i < tries.length; i += 1) {
      if (Date.now() >= deadline) {
        line(`     尝试窗口（${Math.round(windowMs / 1000)}s）用完：已试 ${i} 次，停止`);
        break;
      }
      const at = tries[i];
      let r = null;
      let err = null;
      const tConn = Date.now();
      try {
        // 26s：> chip 的 20s 连接窗口（9s 会把连接提前 cancel → 0x-2）
        r = await client.connectDevice({ address: macInt, addressType: at, requestType: DEVICE_REQ.CONNECT_V3_WITH_CACHE, timeoutMs: 26000 });
      } catch (e) {
        err = e;
      }
      if (r && r.connected) {
        conn = r;
        connected = true;
        addrType = at;
        line(`     connect 成功: address_type=${at} 耗时 ${Date.now() - tConn}ms`);
        break;
      }
      line(`     connect 失败 attempt=${i + 1}/${tries.length}（address_type=${at}，${Date.now() - tConn}ms）：${r ? 'error=' + r.error : err.message}`);
      try {
        await client.disconnectDevice(macInt, { timeoutMs: 1500 });
      } catch (_) { /* ignore */ }
      if (i < tries.length - 1 && Date.now() + gapMs < deadline) await new Promise((res) => setTimeout(res, gapMs));
    }
    if (!conn) {
      line(`FAIL 3/5 connect：${tries.length} 次尝试内仍失败（耗时 ${Math.round((Date.now() - tWin) / 1000)}s）；网关拒绝（bluetooth_proxy/连接槽 或设备不可连 0x208）`);
      return 1;
    }
    line(`OK 3/5 connect: mtu=${conn.mtu} address_type=${addrType}`);

    // 4) 服务发现 + handle 映射
    const services = await client.getServices(macInt, { timeoutMs: 8000 });
    const map = buildHandleMap(services);
    line(`OK 4/5 services: ${services.length} 个服务，${map.chars.length} 个特征，映射 ${map.ourToEsp.size} 条`);
    for (const [our, esp] of map.ourToEsp) {
      line(`     our 0x${our.toString(16).padStart(4, '0')} → esp 0x${esp.toString(16).padStart(4, '0')}`);
    }
    if (map.note) line(`     映射备注: ${map.note}`);

    // 5) 读固件版本（uuid 0x0004 的 value handle；从发现结果来，不硬编码）
    const fwChar = map.chars.find((c) => c.shortUuid === 0x0004);
    if (!fwChar) {
      line('FAIL 5/5 未在服务里找到 uuid 0x0004 特征（无法读固件版本）');
      return 1;
    }
    const data = await client.read(macInt, fwChar.handle, { timeoutMs: 4000 });
    const ascii = data.toString('ascii').replace(/\0+$/, '');
    line(`OK 5/5 read 0x${fwChar.handle.toString(16).padStart(4, '0')} → ${JSON.stringify(ascii)} (${data.length}B)`);
    const ok = /^\d+\.\d+\.\d+/.test(ascii);
    line(ok ? 'PASS 网关 btproxy + 加湿器 GATT 读全通' : 'WARN 读到了数据但不像版本号（检查 handle 映射）');
    code = ok ? 0 : 1;
    return code;
  } finally {
    // ★ 任何退出路径都要先 disconnect 再 close（btproxy 会因未 disconnect 的断线挂住）
    if (connected) {
      try {
        await client.disconnectDevice(macInt, { timeoutMs: 1500 });
      } catch (_) { /* best effort */ }
    }
    try {
      await client.gracefulClose({ timeoutMs: 1200 });
    } catch (_) { /* ignore */ }
    await new Promise((r) => setTimeout(r, 400));
    releaseGatewayLock(lock);
  }
}

if (require.main === module) {
let exitCode = 1;
main()
  .then((c) => { exitCode = c; })
  .catch((e) => {
    line(`FAIL: ${e && e.code ? e.code + ' ' : ''}${e && e.message ? e.message : e}`);
    exitCode = 1;
  })
  .finally(() => {
    // 留一点时间让 disconnect 帧发出去
    setTimeout(() => process.exit(exitCode), 150);
  });
}

module.exports = { main };
