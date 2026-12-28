'use strict';
/**
 * panel-auth.js — 给 8088 网页控制面板用的「米家授权」模块。
 * CommonJS，零第三方依赖（可被 ESM 用 createRequire 加载）。
 *
 * 导出：
 *   loadSession()               -> session | null
 *   saveSession(s)              -> s（原子写 miio/xiaomi-session.json，0600）
 *   async checkAuth(force?)     -> {ok:true,userId,region,checkedAt} | {ok:false,needLogin,reason}
 *   async getDevices(force?)    -> {ok:true,checkedAt,devices:[...]} | {ok:false,needLogin?,reason}
 *   async startLogin(opts?)     -> {loginId, loginUrl, qrUrl, expiresAt, timeoutSec}
 *       opts.timeoutMs 可 shorten TTL（测试用；默认用小米返回的 timeout，缺省 300s）
 *   getLoginStatus(loginId)     -> {state:'pending'|'ok'|'expired'|'error', userId?}
 *
 * 约定：
 *   - 会话文件 miio/xiaomi-session.json 含 ssecurity / serviceToken，绝不进 git、不打日志、不发给前端。
 *   - checkAuth 用 POST /app/home/device_list 探活（只读），结果带 45s 缓存。
 *   - HTTP 401/403 → {ok:false,needLogin:true,reason:'http401'/'http403'}；无 session → needLogin:'no_session'；
 *     网络错误 → {ok:false,needLogin:false,reason:'network'}（页面不要跳登录）。
 *   - startLogin 的长轮询地址 lp 只留在服务端，不下发。
 *   - 同一时刻只保留一个 pending login：新 start 会把旧的标成 expired(superseded)。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const auth = require('./mihome_auth.js');

const SESSION_PATH = path.join(__dirname, 'xiaomi-session.json');
const CACHE_TTL_MS = 45 * 1000;
const DEFAULT_REGION = 'cn';

let cache = { at: 0, ok: false, res: null, list: null };
let currentLogin = null;
const logins = new Map();
const MAX_LOGIN_HISTORY = 20;

/* ------------------------------ 会话存取 ------------------------------ */

function loadSession() {
  try {
    const raw = fs.readFileSync(SESSION_PATH, 'utf8');
    const s = JSON.parse(raw);
    if (!s || typeof s !== 'object') return null;
    if (!s.userId || !s.ssecurity || !s.serviceToken) return null;
    if (!s.region) s.region = DEFAULT_REGION;
    return s;
  } catch (_) {
    return null;
  }
}

function saveSession(s) {
  if (!s || typeof s !== 'object') throw new TypeError('saveSession: invalid session');
  const out = { ...s };
  if (!out.region) out.region = DEFAULT_REGION;
  out.updatedAt = new Date().toISOString();
  if (!out.createdAt) out.createdAt = out.updatedAt;
  const tmp = `${SESSION_PATH}.tmp`;
  fs.mkdirSync(path.dirname(SESSION_PATH), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n');
  try { fs.chmodSync(tmp, 0o600); } catch (_) { /* Windows 可能不支持，忽略 */ }
  fs.renameSync(tmp, SESSION_PATH);
  try { fs.chmodSync(SESSION_PATH, 0o600); } catch (_) {}
  cache = { at: 0, ok: false, res: null, list: null };
  return out;
}

/* ------------------------------ 设备映射（脱敏） ------------------------------ */

function mapDevice(d) {
  const k = d || {};
  const pid = k.pid === null || k.pid === undefined ? null : String(k.pid);
  const type = pid === '6' ? 'ble' : (k.localip || k.local_ip || k.ip ? 'wifi' : 'other');
  const parentId = k.parent_id || '';
  const parentModel = k.parent_model || '';
  return {
    did: k.did ?? null,
    model: k.model || k.model_name || null,
    name: k.name || null,
    isOnline: k.isOnline ?? null,
    localip: k.localip || k.local_ip || k.ip || null,
    mac: k.mac || null,
    fw: (k.extra && k.extra.fw_version) || k.fw_version || null,
    type,
    parent: parentId || parentModel ? { id: parentId, model: parentModel } : null,
    pid,
    rssi: k.rssi ?? null,
    ssid: k.ssid || null,
  };
}

/* ------------------------------ 云探活（只读） ------------------------------ */

async function fetchDeviceList(session, region) {
  const ctx = { userId: session.userId, ssecurity: session.ssecurity, serviceToken: session.serviceToken };
  try {
    const r = await auth.callApi(ctx, region, '/home/device_list', { getVirtualModel: false, getHuamiDevices: 1 });
    if (r && r.code && Number(r.code) !== 0) {
      const n = Number(r.code);
      return {
        ok: false,
        needLogin: n === 401 || n === 403,
        reason: 'cloud_code_' + n,
      };
    }
    return { ok: true, list: (r && r.result && r.result.list) || [] };
  } catch (e) {
    if (e && (e.status === 401 || e.status === 403)) {
      return { ok: false, needLogin: true, reason: 'http' + e.status };
    }
    if (e && e.status) {
      return { ok: false, needLogin: false, reason: 'http' + e.status };
    }
    return { ok: false, needLogin: false, reason: 'network' };
  }
}

async function probe(session, force) {
  if (!force && cache.ok && cache.res && Date.now() - cache.at < CACHE_TTL_MS && cache.list) {
    return { ok: true, list: cache.list };
  }
  const res = await fetchDeviceList(session, session.region || DEFAULT_REGION);
  if (res.ok) {
    cache = { at: Date.now(), ok: true, res: { ok: true }, list: res.list };
  }
  return res;
}

/* ------------------------------ 导出 API ------------------------------ */

async function checkAuth(force) {
  const s = loadSession();
  if (!s) return { ok: false, needLogin: true, reason: 'no_session' };
  const res = await probe(s, force);
  if (!res.ok) return { ok: false, needLogin: !!res.needLogin, reason: res.reason };
  return {
    ok: true,
    userId: s.userId,
    region: s.region || DEFAULT_REGION,
    checkedAt: new Date().toISOString(),
  };
}

async function getDevices(force) {
  const s = loadSession();
  if (!s) return { ok: false, needLogin: true, reason: 'no_session' };
  const res = await probe(s, force);
  if (!res.ok) return { ok: false, needLogin: !!res.needLogin, reason: res.reason };
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    devices: (res.list || []).map(mapDevice),
  };
}

/* ------------------------------ 登录（二维码/浏览器授权） ------------------------------ */

function sleepUnref(ms) {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    if (t && typeof t.unref === 'function') t.unref();
  });
}

function supersedePending() {
  for (const e of logins.values()) {
    if (e.state === 'pending') {
      e.state = 'expired';
      e.reason = 'superseded';
      e.cancelled = true;
    }
  }
  currentLogin = null;
}

async function startLogin(opts) {
  const o = opts || {};
  supersedePending();
  // 每次新登录都清空模块内 CookieJar，避免上一次登录的 cookie 污染流程
  try { auth.jar.map.clear(); } catch (_) {}

  const d = await auth.requestQrLogin(); // 不打印、不轮询
  const now = Date.now();
  const serverTtlSec = Number(d.timeout) > 0 ? Number(d.timeout) : 300;
  const ttlMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : serverTtlSec * 1000;
  const id = crypto.randomBytes(8).toString('hex');
  const entry = {
    id,
    loginUrl: d.loginUrl,
    qrUrl: d.qr || null,
    lp: d.lp, // 仅服务端持有，不会出现在 startLogin 返回值里
    startedAt: now,
    expiresAt: now + ttlMs,
    state: 'pending',
    userId: null,
    error: null,
    reason: null,
    cancelled: false,
  };
  logins.set(id, entry);
  while (logins.size > MAX_LOGIN_HISTORY) {
    const first = logins.keys().next().value;
    logins.delete(first);
  }
  currentLogin = entry;
  pollLoop(entry).catch((e) => {
    if (entry.state === 'pending') {
      entry.state = 'error';
      entry.error = String((e && e.message) || e);
    }
  });
  return {
    loginId: id,
    loginUrl: entry.loginUrl,
    qrUrl: entry.qrUrl,
    expiresAt: new Date(entry.expiresAt).toISOString(),
    timeoutSec: Math.round(ttlMs / 100) / 10,
  };
}

async function pollLoop(entry) {
  while (true) {
    if (entry.cancelled || currentLogin !== entry) return;
    const remaining = entry.expiresAt - Date.now();
    if (remaining <= 0) {
      if (entry.state === 'pending') entry.state = 'expired';
      return;
    }
    let payload = null;
    try {
      payload = await auth.pollLoginOnce(entry.lp, Math.max(800, Math.min(15000, remaining)));
    } catch (_) { /* 长轮询超时/网络错误：循环内继续（到 deadline 自然转 expired） */ }
    if (entry.cancelled || currentLogin !== entry) return;
    if (payload) {
      if (!payload.ssecurity || !payload.location) {
        entry.state = 'error';
        entry.error = 'missing_fields';
        return;
      }
      try {
        await auth.http(payload.location, {});
        const serviceToken = auth.jar.get('serviceToken');
        if (!serviceToken) {
          entry.state = 'error';
          entry.error = 'no_service_token';
          return;
        }
        const session = {
          userId: payload.userId != null ? payload.userId : auth.jar.get('userId'),
          ssecurity: payload.ssecurity,
          cUserId: payload.cUserId ?? null,
          location: payload.location,
          serviceToken,
          cookies: Object.fromEntries(auth.jar.map),
          region: DEFAULT_REGION,
        };
        saveSession(session);
        entry.state = 'ok';
        entry.userId = session.userId;
      } catch (e) {
        entry.state = 'error';
        entry.error = String((e && e.message) || e);
      }
      return;
    }
    const wait = Math.min(1200, Math.max(0, entry.expiresAt - Date.now()));
    if (wait > 0) await sleepUnref(wait);
  }
}

function getLoginStatus(loginId) {
  const e = logins.get(String(loginId || ''));
  if (!e) return { state: 'expired' };
  if (e.state === 'pending' && Date.now() >= e.expiresAt) e.state = 'expired';
  const out = { state: e.state };
  if (e.userId) out.userId = e.userId;
  if (e.state === 'error' && e.error) out.reason = e.error;
  if (e.state === 'expired' && e.reason) out.reason = e.reason;
  return out;
}

module.exports = {
  loadSession, saveSession,
  checkAuth, getDevices,
  startLogin, getLoginStatus,
  // 以下为诊断/测试用（可选）
  SESSION_PATH, CACHE_TTL_MS, mapDevice,
};
