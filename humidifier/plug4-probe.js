#!/usr/bin/env node
'use strict';
/**
 * plug4-probe.js — 只读探测 米家插座4（xiaomi.plug.04, 192.168.3.35, did 2278517622）
 *  - 读 miio/tokens-plug4.json 里该 did 的 token（不打印）
 *  - hello() 取设备 stamp → miIO.info → get_properties 读状态/属性
 *  - 只调用只读方法：miIO.info / get_properties
 */
const fs = require('node:fs');
const path = require('node:path');
const miio = require(path.join(__dirname, '..', 'miio', 'miio.js'));

const IP = '192.168.3.35';
const DID = 2278517622;

function mask(o) {
  if (o === null || typeof o !== 'object') return o;
  if (Array.isArray(o)) return o.map(mask);
  const r = {};
  for (const [k, v] of Object.entries(o)) r[k] = /token|key|secret|pass/i.test(k) ? '***MASKED***' : mask(v);
  return r;
}

(async () => {
  const tkPath = path.join(__dirname, '..', 'miio', 'tokens-plug4.json');
  const tk = JSON.parse(fs.readFileSync(tkPath, 'utf8'));
  const dev0 = (tk.devices || tk).find((d) => Number(d.did) === DID);
  if (!dev0) { console.error('did 2278517622 not in tokens-plug4.json'); process.exit(2); }
  // tokens-plug4.json 是打码快照；真实 token 在 miio/tokens.json 或 plug4-token.txt
  let token = null;
  const tokTxt = path.join(__dirname, '..', 'miio', 'plug4-token.txt');
  if (fs.existsSync(tokTxt)) {
    const t = fs.readFileSync(tokTxt, 'utf8').trim();
    if (/^[0-9a-fA-F]{32}$/.test(t)) token = t;
  }
  if (!token) {
    const full = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'miio', 'tokens.json'), 'utf8'));
    const d2 = (full.devices || full).find((d) => Number(d.did) === DID);
    if (d2 && /^[0-9a-fA-F]{32}$/.test(d2.token || '')) token = d2.token;
  }
  if (!token) { console.error('找不到 2278517622 的真实 32-hex token'); process.exit(3); }
  console.log(`# plug4 ${IP} did=${DID} tokenLen=${token.length} (不打印)`);

  const dev = new miio.MiioDevice(IP, token, { timeoutMs: 6000 });
  const h = await dev.hello(4000);
  console.log(`hello did=${h.did} stamp=${h.stamp}`);

  const info = await dev.info();
  const infoObj = info.result || info;
  console.log('\n## miIO.info');
  console.log(JSON.stringify(mask(infoObj), null, 2));

  // 只读属性：2.1 on / 2.2 default-power-on-state / 2.3 fault / 11.1 power-consumption / 11.2 electric-power / 1.4 firmware
  const items = [
    { did: DID, siid: 2, piid: 1 },
    { did: DID, siid: 2, piid: 2 },
    { did: DID, siid: 2, piid: 3 },
    { did: DID, siid: 11, piid: 1 },
    { did: DID, siid: 11, piid: 2 },
  ];
  console.log('\n## get_properties');
  try {
    const r = await dev.getProperties(items);
    const res = r.result || r;
    console.log(JSON.stringify(res));
  } catch (e) {
    console.log('get_properties ERR:', e.message, e.deviceError ? JSON.stringify(e.deviceError) : '');
  }
  await dev.close();
  process.exit(0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
