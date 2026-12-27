'use strict';
/**
 * lib/config.js — 配置加载 + token 解析
 *
 * token 来源（优先级从高到低）：
 *   空调：环境变量 MI_TOKEN_AC  →  miio/tokens.json 里 did=407152163 的那条
 *   插座：环境变量 MI_TOKEN_PLUG → MI_TOKEN_HUM → tokens.json 里 did=697088065 的那条
 * 任何时候都不把 token 写进 config.json / state.json / 日志。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function makeError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

function abs(base, p) {
  if (!p) return null;
  return path.isAbsolute(p) ? p : path.resolve(base, p);
}

function loadConfig(configPath) {
  const file = configPath ? path.resolve(configPath) : path.join(ROOT, 'config.json');
  let raw;
  try {
    // PowerShell 5.1 / 记事本保存的 UTF-8 带 BOM，JSON.parse 会直接炸（"Unexpected token '\uFEFF'"）→ 先剥掉
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    raw = JSON.parse(text);
  } catch (e) {
    throw makeError('CONFIG_UNREADABLE', `读不到/解析不了配置文件 ${file}: ${e.message}`);
  }
  const base = path.dirname(file);
  const cfg = {
    ...raw,
    _file: file,
    _base: base,
    logDir: abs(base, raw.logDir),
    stateFile: abs(base, raw.stateFile || 'state.json'),
    lockFile: abs(base, raw.lockFile || 'run/controller.pid'),
    tokensFile: abs(base, raw.tokensFile || 'miio/tokens.json'),
  };
  cfg.udp = { timeoutMs: 2000, retries: 3, minGapMs: 1100, ...(raw.udp || {}) };
  cfg.verify = { delayMs: 800, retries: 2, ...(raw.verify || {}) };
  cfg.failure = { backoffAfter: 3, backoffSec: 600, ...(raw.failure || {}) };
  validate(cfg);
  return cfg;
}

function validate(cfg) {
  const bad = (m) => { throw makeError('CONFIG_INVALID', m); };
  if (!cfg.ac || !cfg.ac.ip) bad('config.ac.ip 缺失');
  if (!cfg.ac.did) bad('config.ac.did 缺失（用来校验 IP 上真的是那台空调）');
  if (!cfg.humidifier || !cfg.humidifier.backend) bad('config.humidifier.backend 缺失（plug | ble）');
  if (!['plug', 'ble'].includes(cfg.humidifier.backend)) bad(`config.humidifier.backend 只支持 plug/ble，收到 ${cfg.humidifier.backend}`);
  if (cfg.humidifier.backend === 'plug') {
    const p = cfg.humidifier.plug;
    if (!p || !p.ip || !p.did) bad('backend=plug 需要 config.humidifier.plug.{ip,did}');
    if (!Number.isInteger(p.siid) || !Number.isInteger(p.piid)) bad('config.humidifier.plug.{siid,piid} 必须是整数坐标');
  }
  const t = cfg.threshold || {};
  if (typeof t.onBelow !== 'number' || typeof t.offAbove !== 'number') bad('config.threshold.{onBelow,offAbove} 必须是数字');
  if (!(t.onBelow < t.offAbove)) bad(`回差配置反了：onBelow(${t.onBelow}) 必须小于 offAbove(${t.offAbove})`);
  for (const k of ['onBelow', 'offAbove']) {
    if (t[k] < 0 || t[k] > 100) bad(`config.threshold.${k}=${t[k]} 超出 0..100`);
  }
  if (!(cfg.pollIntervalSec > 0)) bad('config.pollIntervalSec 必须 > 0');
  if (!(cfg.minToggleGapSec >= 0)) bad('config.minToggleGapSec 必须 >= 0');
  if (!(cfg.failure.backoffAfter >= 1)) bad('config.failure.backoffAfter 必须 >= 1');
  return cfg;
}

/* ------------------------------- token 解析 ------------------------------- */

function readTokensFile(cfg) {
  try {
    const text = fs.readFileSync(cfg.tokensFile, 'utf8').replace(/^\uFEFF/, '');
    const j = JSON.parse(text);
    const list = Array.isArray(j) ? j : (j.devices || j.list || []);
    return list.map((d) => ({ ...d, did: d.did != null ? String(d.did) : '' }));
  } catch (_) {
    return [];
  }
}

function findDevice(cfg, { did, ip }) {
  const list = readTokensFile(cfg);
  const byDid = did ? list.find((d) => d.did === String(did)) : null;
  if (byDid) return byDid;
  const byIp = ip ? list.find((d) => (d.localip || d.ip) === ip) : null;
  return byIp || null;
}

/**
 * @param {object} cfg
 * @param {'ac'|'plug'|'hum'} kind
 * @returns {{token:string, source:string, did:string}}
 *   source 只写 `env:MI_TOKEN_AC` / `tokens.json:did:407152163` 这种标识，不含 token 本身。
 */
function resolveToken(cfg, kind) {
  const chain = [];
  if (kind === 'ac') {
    chain.push(cfg.ac.tokenEnv || 'MI_TOKEN_AC');
  } else if (kind === 'plug') {
    const p = (cfg.humidifier && cfg.humidifier.plug) || {};
    chain.push(p.tokenEnv || 'MI_TOKEN_PLUG');
    if (cfg.humidifier && cfg.humidifier.tokenEnv) chain.push(cfg.humidifier.tokenEnv);
  } else if (kind === 'hum') {
    chain.push((cfg.humidifier && cfg.humidifier.tokenEnv) || 'MI_TOKEN_HUM');
  } else {
    throw makeError('BAD_TOKEN_KIND', `未知 token 类型：${kind}`);
  }

  for (const name of chain) {
    const v = process.env[name];
    if (v && String(v).trim()) return { token: String(v).trim(), source: `env:${name}`, did: '' };
  }

  const target = kind === 'ac'
    ? { did: cfg.ac.did, ip: cfg.ac.ip }
    : kind === 'plug'
      ? { did: cfg.humidifier.plug.did, ip: cfg.humidifier.plug.ip }
      : { did: cfg.humidifier.did, ip: null };
  const dev = findDevice(cfg, target);
  if (dev && dev.token) return { token: dev.token, source: `tokens.json:did:${dev.did}`, did: dev.did };

  throw makeError('MISSING_TOKEN',
    `拿不到 ${kind} 的 token：环境变量 ${chain.join('/')} 都是空的，${cfg.tokensFile} 里也没有 did=${target.did}。
先跑 node miio/mihome_auth.js --qr 取 token，或临时 set ${chain[0]}=<32位hex>。`);
}

module.exports = { loadConfig, validate, resolveToken, findDevice, readTokensFile, ROOT };
