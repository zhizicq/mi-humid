const fs = require('fs');
const p = 'token.js';
let s = fs.readFileSync(p, 'utf8');

s = s.replace(
  `/**
 * @param {string} [did] 设备 did（默认取 model 匹配 szxzh.humidifier）
 * @returns {Buffer|null}
 */
function loadToken(did = 'blt.3.1r39hls54co03') {`,
  `/**
 * 解析加湿器的 token。
 * **禁止硬编码 did**：重新配网后 did 会变（实测 blt.3.x 前缀不变、后缀会换）。
 * 匹配顺序：① 显式 did（参数或 MI_BLE_DID）→ ② model 含 szxzh.humidifier → ③ name 含加湿器/JS03
 * @param {string} [did] 设备 did；不传则按 model/name 匹配
 * @returns {Buffer|null}
 */
function loadToken(did = process.env.MI_BLE_DID || null) {`,
);

s = s.replace(
  `    const d = list.find((x) => x.did === did || /szxzh\\.humidifier/i.test(x.model || ''));`,
  `    const d = (did ? list.find((x) => x.did === did) : null)
      || list.find((x) => /szxzh\\.humidifier/i.test(x.model || ''))
      || list.find((x) => /加湿器|js03/i.test(\`\${x.name || ''}\${x.model || ''}\`));`,
);

// 暴露匹配到的 did/model（不含 token），便于核对重配网后是否换了设备
s = s.replace(
  'module.exports = { loadToken, findTokenFile };',
  `/** 只读描述：返回匹配到的设备 did/model/name（**绝不含 token**），用于核对重配网后是否换设备 */
function describeMatch(did = process.env.MI_BLE_DID || null) {
  const file = findTokenFile();
  if (!file) return { file: null, device: null };
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\\uFEFF/, ''));
    const list = j.devices || j.list || [];
    const d = (did ? list.find((x) => x.did === did) : null)
      || list.find((x) => /szxzh\\.humidifier/i.test(x.model || ''))
      || list.find((x) => /加湿器|js03/i.test(\`\${x.name || ''}\${x.model || ''}\`));
    return { file, device: d ? { did: d.did, model: d.model || null, name: d.name || null } : null };
  } catch (_) {
    return { file, device: null };
  }
}

module.exports = { loadToken, findTokenFile, describeMatch };`,
);
fs.writeFileSync(p, s);
console.log('token.js 去硬编码:', !s.includes("'blt.3.1r39hls54co03'"));
