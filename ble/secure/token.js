'use strict';
/** token 读取：env `MI_TOKEN_BLE` 优先，其次 `miio/tokens.json`。**只返回 Buffer，不打印** */

const fs = require('fs');
const path = require('path');

function findTokenFile() {
  const candidates = [
    path.join(__dirname, '..', '..', 'miio', 'tokens.json'),
    path.join(__dirname, '..', 'tokens.json'),
    path.resolve(process.cwd(), 'miio', 'tokens.json'),
  ];
  return candidates.find((p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }) || null;
}

/**
 * @param {string} [did] 设备 did（默认取 model 匹配 szxzh.humidifier）
 * @returns {Buffer|null}
 */
function loadToken(did = 'blt.3.1r39hls54co03') {
  const env = process.env.MI_TOKEN_BLE;
  if (env && /^[0-9a-fA-F]{24,32}$/.test(env.trim())) return Buffer.from(env.trim(), 'hex');
  const file = findTokenFile();
  if (!file) return null;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const list = j.devices || j.list || [];
    const d = list.find((x) => x.did === did || /szxzh\.humidifier/i.test(x.model || ''));
    if (d && d.token && /^[0-9a-fA-F]{24,32}$/.test(d.token)) return Buffer.from(d.token, 'hex');
  } catch (_) { /* 读不到当没有 */ }
  return null;
}

module.exports = { loadToken, findTokenFile };
