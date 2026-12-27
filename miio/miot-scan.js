#!/usr/bin/env node
'use strict';
/**
 * miot-scan.js — 对 miot 家电做 **只读** 的 siid/piid 属性扫描。
 *
 * 为什么需要：xiaomi.aircondition.c17 与 cuco.plug.v3 都不支持 legacy 的 get_prop
 *   （实测返回 -5301 invalid command / -9999 undefined command），
 *   它们走 miot-spec：method = get_properties，params = [{did,siid,piid}, ...]
 *   所以只能按 siid/piid 坐标去扫，才能知道到底哪个点位上挂着 humidity。
 *
 * 只读保证：方法名被 MiioDevice.READ_ONLY 白名单限制为 miIO.info / get_prop / get_properties，
 *          本脚本也只调 get_properties。不发 set_properties / action / set_*。
 *
 * 用法：
 *   node miot-scan.js 192.168.3.3
 *   node miot-scan.js 192.168.3.23 --siid-max 9 --piid-max 14
 *   node miot-scan.js 192.168.3.3 --spec urn:miot-spec-v2:device:air-conditioner:0000A004:xiaomi-c17:1
 */

const fs = require('fs');
const path = require('path');
const M = require('./miio.js');

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}

const KNOWN = {
  // 常见 miot 服务号（只是给输出加个提示，不当结论用）
  2: '环境(温度/湿度)',
  3: '风扇/风速',
  4: '空调模式',
  5: '指示灯/故障',
  6: '滤芯/耗材',
  7: '物理控制锁',
  8: '警报',
  9: '定时',
  10: '屏幕/提示音',
  11: '其他厂商私有',
};

async function fetchSpec(urn) {
  if (!urn) return null;
  const urls = [
    `https://miot-spec.org/miot-spec-v2/instance?type=${encodeURIComponent(urn)}`,
    `https://miot-spec.org/miot-spec-v2/instance?type=${urn}`,
  ];
  for (const u of urls) {
    for (const proxy of [undefined, 'http://127.0.0.1:7897']) {
      try {
        const o = { signal: AbortSignal.timeout(15000) };
        if (proxy) o.proxy = proxy;
        const r = await fetch(u, o);
        if (r.status === 200) return await r.json();
      } catch (_) {}
    }
  }
  return null;
}

async function main() {
  const ip = process.argv[2];
  if (!ip) { console.error('用法: node miot-scan.js <ip> [--siid-max N] [--piid-max N] [--spec urn]'); process.exit(1); }
  const siidMax = Number(arg('siid-max', 8));
  const siidMin = Number(arg('siid-min', 1));
  const piidMax = Number(arg('piid-max', 14));
  const urn = arg('spec', null);

  const devs = M.loadTokens();
  const d = devs.find((x) => (x.localip || x.ip) === ip);
  if (!d) throw new Error(`tokens.json 里没有 ${ip}`);
  const did = String(d.did);

  const rawDir = path.join(__dirname, 'raw');
  fs.mkdirSync(rawDir, { recursive: true });
  const dev = new M.MiioDevice(ip, d.token, { verbose: false });
  const rows = [];
  const rawLog = [];

  try {
    const info = await dev.info();
    console.log(`miIO.info → model=${info.result.model} fw=${info.result.fw_ver}`);
    console.log(`扫描 siid ${siidMin}..${siidMax} × piid 1..${piidMax}（每包一个 siid，间隔 ≥1s）\n`);

    for (let siid = siidMin; siid <= siidMax; siid++) {
      const items = [];
      for (let piid = 1; piid <= piidMax; piid++) items.push({ did, siid, piid });
      let res;
      try {
        res = await dev.getProperties(items);
      } catch (e) {
        console.log(`siid=${siid} ✗ ${e.message.slice(0, 160)}`);
        continue;
      }
      rawLog.push(`# siid=${siid} raw=${res._raw.rawHex}`);
      const arr = res.result;
      if (!Array.isArray(arr)) { console.log(`siid=${siid} 非数组应答: ${JSON.stringify(arr).slice(0, 200)}`); continue; }
      const good = [];
      for (const it of arr) {
        const code = it.code ?? 0;
        if (code === 0) {
          good.push(it);
          rows.push({ siid: it.siid, piid: it.piid, value: it.value, code });
        } else {
          rows.push({ siid: it.siid, piid: it.piid, value: null, code });
        }
      }
      if (good.length) {
        console.log(`siid=${siid}  ${KNOWN[siid] || ''}`);
        for (const it of good) console.log(`   ${it.siid}.${it.piid} = ${JSON.stringify(it.value)}`);
      } else {
        console.log(`siid=${siid}  —— 全部 code!=0（该服务号不存在）`);
      }
    }
  } finally {
    await dev.close();
  }

  fs.writeFileSync(path.join(rawDir, `miot-scan-${ip}.json`),
    JSON.stringify({ at: new Date().toISOString(), ip, did, model: d.model, rows }, null, 2) + '\n');
  fs.writeFileSync(path.join(rawDir, `miot-scan-${ip}.raw.txt`),
    `# miot get_properties 原始应答 hex  ${new Date().toISOString()}\n` + rawLog.join('\n') + '\n');

  // 自动挑出“像湿度”的点位
  const humidityLike = rows.filter((r) => r.code === 0 && typeof r.value === 'number' && r.value >= 1 && r.value <= 100);
  console.log('\n—— 值落在 1..100 的整数（湿度候选）——');
  for (const r of humidityLike) console.log(`   ${r.siid}.${r.piid} = ${r.value}`);

  if (urn) {
    console.log('\n—— 对照官方 spec ——');
    const spec = await fetchSpec(urn);
    if (!spec) console.log('   取不到 miot-spec.org（可忽略，靠上面的实际扫描结果即可）');
    else {
      const props = [];
      for (const svc of spec.services || []) {
        for (const p of svc.properties || []) props.push(`${svc.iid}.${p.iid} ${p.name || ''} ${p.format || ''} ${p.unit || ''}`);
      }
      console.log(props.join('\n'));
      fs.writeFileSync(path.join(rawDir, `miot-spec-${ip}.json`), JSON.stringify(spec, null, 2));
    }
  }
}

main().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
