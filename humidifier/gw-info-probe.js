#!/usr/bin/env node
'use strict';
/**
 * gw-info-probe.js — 对 192.168.3.34（小米多模网关 ZNDMWG03LM）做**只读**确认
 *  - 用 miio/gateway-token.txt（不打印 token）发 miIO.info
 *  - 掩码任何类似 key/token 的字段
 *  - 只读探测 get_prop / get_device_prop 看错误码
 * 用法: node gw-info-probe.js
 */
const fs = require('node:fs');
const path = require('node:path');
const miio = require(path.join(__dirname, '..', 'miio', 'miio.js'));

const IP = '192.168.3.34';
const DID = 332614408;
const TOKEN_FILE = path.join(__dirname, '..', 'miio', 'gateway-token.txt');

const SENSITIVE = /token|key|secret|pass|cred/i;
function maskObj(o, prefix = '') {
  if (o === null || typeof o !== 'object') return o;
  if (Array.isArray(o)) return o.map((x) => maskObj(x, prefix));
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (SENSITIVE.test(k)) {
      out[k] = typeof v === 'string'
        ? `***MASKED(len=${v.length})***`
        : '***MASKED***';
    } else {
      out[k] = maskObj(v, prefix + k + '.');
    }
  }
  return out;
}
function collectSensitive(o, prefix = '', acc = []) {
  if (o === null || typeof o !== 'object') return acc;
  if (Array.isArray(o)) { o.forEach((x, i) => collectSensitive(x, prefix + `[${i}].`, acc)); return acc; }
  for (const [k, v] of Object.entries(o)) {
    if (SENSITIVE.test(k)) acc.push({ field: prefix + k, type: typeof v, len: typeof v === 'string' ? v.length : undefined });
    else collectSensitive(v, prefix + k + '.', acc);
  }
  return acc;
}

(async () => {
  const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  console.log(`# gateway ${IP} did=${DID} tokenLen=${token.length} (token 不打印)`);
  const dev = new miio.MiioDevice(IP, token, { timeoutMs: 6000 });
  // 不手动设 dev.did —— 必须让 hello() 拿到设备 stamp（否否则 _nextStamp 无基准，只会退到 unix 且无应答）
  const h = await dev.hello(4000);
  console.log(`\n## hello: did=${h.did} stamp=${h.stamp} (期望 did=${DID})`);

  // 1) miIO.info
  try {
    const r = await dev.info();
    const info = r.result || r;
    console.log('\n## miIO.info');
    console.log(JSON.stringify(maskObj(info), null, 2));
    const sens = collectSensitive(info);
    console.log('\n## 敏感字段名（值已掩码）:', sens.length ? JSON.stringify(sens) : '(无)');
  } catch (e) {
    console.log('miIO.info 失败:', e.message);
    if (e.deviceError) console.log('  deviceError:', JSON.stringify(e.deviceError));
  }

  // 2) 只读枚举探测（不改状态）
  const probes = [
    ['get_prop', ['power']],
    ['get_device_prop', ['mac']],
  ];
  for (const [m, params] of probes) {
    try {
      const r = await dev.request(m, params);
      console.log(`\n## ${m} ${JSON.stringify(params)} -> OK`, JSON.stringify(r.result ?? r));
    } catch (e) {
      console.log(`\n## ${m} ${JSON.stringify(params)} -> ERR ${e.message}`);
      if (e.deviceError) console.log('  deviceError:', JSON.stringify(e.deviceError));
    }
    await miio.sleep(miio.MIN_GAP_MS);
  }

  await dev.close();
  process.exit(0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
