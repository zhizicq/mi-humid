// gwinfo.js — 只读 miio 探测（网关 192.168.3.34，token 取自 gateway-token.txt）
// 只调用 miIO.info / get_prop（只读）；输出里任何含 token/key 的字段一律掩码。
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { MiioDevice } = require('./miio.js');

const ip = process.argv[2] || '192.168.3.34';
const tokRaw = fs.readFileSync(path.join(__dirname, 'gateway-token.txt'), 'utf8').trim();
const token = tokRaw.toLowerCase();

function mask(v, k) {
  if (typeof v === 'string' && /token|^key$|secret|passwd|password/i.test(k || '')) {
    return v.length <= 8 ? '***' : v.slice(0, 4) + '****' + v.slice(-2);
  }
  if (Array.isArray(v)) return v.map(x => mask(x, k));
  if (v && typeof v === 'object') {
    const o = {};
    for (const [kk, vv] of Object.entries(v)) o[kk] = mask(vv, kk);
    return o;
  }
  return v;
}

(async () => {
  const dev = new MiioDevice(ip, token, { verbose: false });
  const calls = [
    ['miIO.info', []],
    ['miIO.bleAdvertise', []],
    ['get_prop', ['rgb', 'illumination', 'proto.ver', 'fw_ver']],
  ];
  try {
    for (const [method, params] of calls) {
      const t0 = Date.now();
      try {
        const r = await dev.request(method, JSON.stringify(params));
        const body = mask(r.result ?? r, '');
        console.log(`\n=== ${method} (${Date.now() - t0}ms) ===`);
        console.log(JSON.stringify(body, null, 2));
      } catch (e) {
        console.log(`\n=== ${method} 失败 (${Date.now() - t0}ms): ${e.message}`);
      }
    }
  } finally {
    try { await dev.close(); } catch { }
  }
})();
