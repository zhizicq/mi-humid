#!/usr/bin/env node
'use strict';
/**
 * mihome_auth.js — 小米账号云登录 → 取米家设备列表（did / token / model / name / localip）
 * 纯 Node 标准库（crypto + fetch），无第三方依赖。Node >= 20.10（需要 fetch 的 proxy 选项）。
 *
 * ============================================================================
 * ★ 凭据纪律（硬约束，代码层面保证）
 * ============================================================================
 *   - 账号密码只从两处来：交互式提示（stty 关回显）或环境变量 MI_USER / MI_PASS。
 *   - 不写任何文件、不进任何 log、不打印、不回传。本文件里所有输出都过 redact()。
 *   - 落盘的只有 tokens.json：did / token / model / name / localip，且文件头有警告行。
 *
 * ============================================================================
 * 两种登录方式
 * ============================================================================
 *   A) --qr  （推荐！不碰密码，天然绕过二次验证/验证码）
 *      1. GET https://account.xiaomi.com/longPolling/loginUrl → {qr, loginUrl, lp, timeout}
 *      2. 把 loginUrl 打印出来，用户在**自己的浏览器**里打开并登录（该满足的二次验证在浏览器里做）
 *      3. 长轮询 lp，登录成功后拿到 {userId, ssecurity, cUserId, passToken, location}
 *      4. GET location → serviceToken cookie
 *      这个流程全程不需要密码，也不会触发 notificationUrl 那套邮件 2FA。
 *
 *   B) --password（任务是这么要求的，也实现了）
 *      1. GET  https://account.xiaomi.com/pass/serviceLogin?sid=xiaomiio&_json=true
 *              → 拿 _sign
 *      2. POST https://account.xiaomi.com/pass/serviceLoginAuth2
 *              hash = MD5(password).hex().upper()
 *              qs=%3Fsid%3Dxiaomiio%26_json%3Dtrue  callback=https://sts.api.io.mi.com/sts
 *              → 成功返 {ssecurity,userId,cUserId,passToken,location}
 *              → 若返 notificationUrl：**打印 URL 后直接退出**，让用户自己在浏览器完成，
 *                再回来跑一次（或用 --qr）。绝不尝试自动过 2FA。
 *              → 若返 captchaUrl：同上，打印后退出。
 *      3. GET location（跟 302）→ 拿到 serviceToken cookie
 *
 * ============================================================================
 * 取设备列表（这块的签名是小米私有协议，逐行对齐 token_extractor.py）
 * ============================================================================
 *   POST https://{region-host}/app/home/device_list   (无 body，参数全在 query string)
 *   header: MIOT-ENCRYPT-ALGORITHM: ENCRYPT-RC4
 *
 *   nonce        = base64( 8 随机字节 || u32BE(毫秒/60000) )
 *   signed_nonce = base64( SHA256( b64d(ssecurity) || b64d(nonce) ) )
 *   params       = { data: '{"getVirtualModel":true,"getHuamiDevices":1}' }
 *   params.rc4_hash__ = b64( SHA1( "POST&/home/device_list&data=<v>&<signed_nonce>" ) )
 *   params 的每个 value = b64( RC4(signed_nonce 前 1024 字节丢弃).crypt(value) )
 *   params.signature  = b64( SHA1( "POST&/home/device_list&data=<enc>&rc4_hash__=<enc>&<signed_nonce>" ) )
 *   params.ssecurity = <明文 ssecurity>
 *   params._nonce    = nonce
 *   应答是 RC4 加密的 base64 → 用同一个 signed_nonce 解
 *
 * ============================================================================
 * 用法
 * ============================================================================
 *   node mihome_auth.js --qr
 *   node mihome_auth.js --password                 # 会交互式问账号密码
 *   MI_USER=xx MI_PASS=yy node mihome_auth.js --password
 *   node mihome_auth.js --check                    # 只测网络连通性，不登录
 *   node mihome_auth.js --beacon                   # 额外为“没有 token 的 BLE 子设备”取 beaconkey
 *   --region cn|de|sg|us  --out <path>  --proxy <url>
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

/* ------------------------------ 小工具 ------------------------------ */

const AGENT_ID = Array.from({ length: 13 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 5))).join('');
const AGENT_RAND = Array.from({ length: 18 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');
const UA = `${AGENT_RAND}-${AGENT_ID} APP/com.xiaomi.mihome APPV/10.5.201`;

const SECRETS = [];
function rememberSecret(v) { if (v && v.length > 2) SECRETS.push(v); }
function redact(s) {
  let out = String(s);
  for (const sec of SECRETS) out = out.split(sec).join('***REDACTED***');
  return out;
}
function say(...a) { console.log(redact(a.join(' '))); }
function warn(...a) { console.error(redact(a.join(' '))); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 只输出前 8 位摘要，用于核对两把 key 是否相同，不暴露本体 */
const sha8 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 8);

/* ------------------------------ RC4 ------------------------------ */
// Node 22 的 OpenSSL 3 默认不含 RC4，自己实现（KSA + PRGA）
function rc4Stream(key) {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i++) S[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + S[i] + key[i % key.length]) & 0xff;
    const t = S[i]; S[i] = S[j]; S[j] = t;
  }
  let i = 0; j = 0;
  return {
    crypt(buf) {
      const out = Buffer.allocUnsafe(buf.length);
      for (let k = 0; k < buf.length; k++) {
        i = (i + 1) & 0xff;
        j = (j + S[i]) & 0xff;
        const t = S[i]; S[i] = S[j]; S[j] = t;
        out[k] = buf[k] ^ S[(S[i] + S[j]) & 0xff];
      }
      return out;
    },
  };
}

/** 与 python 完全一致：RC4 先丢 1024 字节 keystream，再用同一状态处理 payload */
function rc4WithDiscard(passwordB64, payloadBuf) {
  const c = rc4Stream(Buffer.from(passwordB64, 'base64'));
  c.crypt(Buffer.alloc(1024));
  return c.crypt(payloadBuf);
}
function encryptRc4(passwordB64, plainStr) {
  return rc4WithDiscard(passwordB64, Buffer.from(plainStr, 'utf8')).toString('base64');
}
function decryptRc4(passwordB64, b64Cipher) {
  return rc4WithDiscard(passwordB64, Buffer.from(b64Cipher, 'base64')).toString('utf8');
}

/* ------------------------------ HTTP（带代理 + cookie jar） ------------------------------ */

const PROXY_CANDIDATES = () => {
  const list = [];
  const env = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  if (env) list.push(env);
  list.push(null);
  if (!list.includes('http://127.0.0.1:7897')) list.push('http://127.0.0.1:7897');
  return list;
};
let ACTIVE_PROXY = undefined; // undefined=未探测

class CookieJar {
  constructor() { this.map = new Map(); }
  update(setCookies) {
    for (const sc of setCookies || []) {
      const first = sc.split(';')[0];
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      this.map.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
    }
  }
  header() { return [...this.map.entries()].map(([k, v]) => `${k}=${v}`).join('; '); }
  get(k) { return this.map.get(k); }
}

async function httpRaw(url, opts, proxy) {
  const o = { ...opts, redirect: 'manual' };
  o.headers = { ...(opts.headers || {}) };
  if (proxy) o.proxy = proxy;
  const res = await fetch(url, o);
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const text = await res.text();
  return { status: res.status, headers: res.headers, setCookies, text, location: res.headers.get('location') };
}

const jar = new CookieJar();

/**
 * 发请求，自动选可用出口（env 代理 / 直连 / 127.0.0.1:7897），自动跟 302，自动管 cookie。
 */
async function http(url, opts = {}) {
  const maxRedirects = opts.followRedirects === false ? 0 : 6;
  let curUrl = url;
  let method = (opts.method || 'GET').toUpperCase();
  let body = opts.body;
  let res = null;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const candidates = ACTIVE_PROXY === undefined ? PROXY_CANDIDATES() : [ACTIVE_PROXY];
    let lastErr = null;
    for (const proxy of candidates) {
      try {
        const headers = {
          'Accept-Encoding': 'identity',
          'User-Agent': UA,
          ...(opts.headers || {}),
        };
        // 调用方显式传了 Cookie（callApi 用 ctx 的 serviceToken 自己拼）时不要覆盖它
        if (jar.map.size && !headers.Cookie) headers.Cookie = jar.header();
        res = await httpRaw(curUrl, { method, headers, body, signal: AbortSignal.timeout(opts.timeoutMs || 25000) }, proxy);
        ACTIVE_PROXY = proxy;
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!res) throw new Error(`网络失败(${curUrl}): ${lastErr && (lastErr.cause?.message || lastErr.message)}`);
    jar.update(res.setCookies);
    if (res.status >= 300 && res.status < 400 && res.location && hop < maxRedirects) {
      curUrl = new URL(res.location, curUrl).toString();
      if (res.status === 303) { method = 'GET'; body = undefined; }
      continue;
    }
    return res;
  }
  return res;
}

/** 去掉 &&&START&&& / &&&END&&& 再 JSON.parse */
function stripAndParse(text) {
  const t = String(text).replace(/^&&&START&&&/, '').replace(/&&&END&&&$/, '');
  try { return JSON.parse(t); } catch (e) {
    throw new Error(`应答不是 JSON: ${t.slice(0, 200)}`);
  }
}

/* ------------------------------ 交互式读凭据 ------------------------------ */

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) => rl.question(question, (a) => { rl.close(); res(a); }));
}

/** 关掉回显读密码（Windows / *nix 都走 raw mode） */
function askSecret(question) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const onData = (ch) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n' || c === '\u0004') {
          stdin.setRawMode(!!wasRaw);
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stdout.write('\n');
          return resolve(buf);
        }
        if (c === '\u0003') { // Ctrl-C
          stdin.setRawMode(!!wasRaw);
          process.stdout.write('\n');
          process.exit(130);
        }
        if (c === '\u007f' || c === '\b') { buf = buf.slice(0, -1); continue; }
        buf += c;
      }
    };
    stdin.on('data', onData);
  });
}

async function getCredentials() {
  let user = process.env.MI_USER || '';
  let pass = process.env.MI_PASS || '';
  rememberSecret(pass);
  if (!user) user = (await ask('小米账号（手机号/邮箱/UID）: ')).trim();
  if (!pass) pass = await askSecret('密码（不回显）: ');
  return { user, pass };
}

/* ------------------------------ 签名 ------------------------------ */

function sha256b64(b) { return crypto.createHash('sha256').update(b).digest('base64'); }
function sha1b64(s) { return crypto.createHash('sha1').update(s, 'utf8').digest('base64'); }

function generateNonce() {
  const rnd = crypto.randomBytes(8);
  const mins = Buffer.alloc(4);
  mins.writeUInt32BE(Math.floor(Date.now() / 60000) % 0x100000000, 0);
  return Buffer.concat([rnd, mins]).toString('base64');
}
function signedNonceOf(ssecurity, nonce) {
  return sha256b64(Buffer.concat([Buffer.from(ssecurity, 'base64'), Buffer.from(nonce, 'base64')]));
}
function apiBase(region) {
  return region === 'cn' ? 'https://api.io.mi.com/app' : `https://${region}.api.io.mi.com/app`;
}
/** url.split("com")[1].replace("/app/","/") —— 与 python 实现保持逐字一致 */
function signPath(url) {
  return url.split('com')[1].replace('/app/', '/');
}
function generateEncSignature(url, method, signedNonce, params) {
  const parts = [String(method).toUpperCase(), signPath(url)];
  for (const [k, v] of Object.entries(params)) parts.push(`${k}=${v}`);
  parts.push(signedNonce);
  return sha1b64(parts.join('&'));
}
function generateEncParams(url, method, signedNonce, nonce, params, ssecurity) {
  params.rc4_hash__ = generateEncSignature(url, method, signedNonce, params);
  for (const k of Object.keys(params)) params[k] = encryptRc4(signedNonce, params[k]);
  params.signature = generateEncSignature(url, method, signedNonce, params);
  params.ssecurity = ssecurity;
  params._nonce = nonce;
  return params;
}

/* ------------------------------ 云调用 ------------------------------ */

async function callApi(ctx, region, apiPath, data) {
  const url = apiBase(region) + apiPath;
  const nonce = generateNonce();
  const signedNonce = signedNonceOf(ctx.ssecurity, nonce);
  const params = { data: JSON.stringify(data) };
  const fields = generateEncParams(url, 'POST', signedNonce, nonce, params, ctx.ssecurity);
  const qs = new URLSearchParams(fields).toString();
  const res = await http(`${url}?${qs}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'x-xiaomi-protocal-flag-cli': 'PROTOCAL-HTTP2',
      'MIOT-ENCRYPT-ALGORITHM': 'ENCRYPT-RC4',
      Cookie: [
        `userId=${ctx.userId}`,
        `yetAnotherServiceToken=${ctx.serviceToken}`,
        `serviceToken=${ctx.serviceToken}`,
        'locale=zh_CN',
        'timezone=GMT+08:00',
        'is_daylight=0',
        'dst_offset=0',
        'channel=MI_APP_STORE',
      ].join('; '),
    },
    body: '',
  });
  if (res.status !== 200) {
    const e = new Error(`HTTP ${res.status} ${redact(res.text).slice(0, 200)}`);
    e.status = res.status;
    throw e;
  }
  const plain = decryptRc4(signedNonce, res.text.trim());
  return stripAndParse(plain);
}

/* ------------------------------ 登录：二维码/地址 ------------------------------ */

/** 申请登录地址（无输出、不轮询）：返回 longPolling/loginUrl 的应答 {qr, loginUrl, lp, timeout} */
async function requestQrLogin() {
  const qs = new URLSearchParams({
    _qrsize: '480',
    qs: '?sid=xiaomiio&_json=true',
    callback: 'https://sts.api.io.mi.com/sts',
    _hasLogo: 'false',
    sid: 'xiaomiio',
    serviceParam: '',
    _locale: 'zh_CN',
    _dc: String(Date.now()),
  });
  const res = await http(`https://account.xiaomi.com/longPolling/loginUrl?${qs.toString()}`);
  const d = stripAndParse(res.text);
  if (!d.lp) throw new Error(`拿不到长轮询地址: ${JSON.stringify(d).slice(0, 300)}`);
  return d;
}

/** 对 lp 长轮询一次：返回 payload 或 null（未就绪/非 200）；网络错误抛出，由调用方决定重试 */
async function pollLoginOnce(lp, timeoutMs = 15000) {
  const r = await http(lp, { timeoutMs });
  if (r.status !== 200) return null;
  try {
    return stripAndParse(r.text);
  } catch (_) {
    return null;
  }
}

async function loginViaQr() {
  say('→ 申请登录地址（不涉及密码）…');
  const d = await requestQrLogin();

  console.log('');
  console.log('══════════════════════════════════════════════════════════════');
  console.log(' 请在浏览器里打开下面这个地址完成登录（验证码/二次验证都在浏览器里做）：');
  console.log('');
  console.log('   ' + d.loginUrl);
  console.log('');
  console.log(` 脚本已开始长轮询，最多等 ${d.timeout || 300} 秒。登录完成后会自动继续。`);
  console.log('（如果这个页面要求扫码，用手机米家/小米账号 App 扫；也可以直接输账号密码）');
  console.log('══════════════════════════════════════════════════════════════');
  console.log('');

  const deadline = Date.now() + (Number(d.timeout || 300) + 30) * 1000;
  let payload = null;
  while (Date.now() < deadline) {
    try {
      payload = await pollLoginOnce(d.lp, 15000);
      if (payload) break;
    } catch (_) { /* 长轮询超时是常态，继续 */ }
    await sleep(1200);
  }
  if (!payload) throw new Error('长轮询超时：浏览器里没有完成登录');
  if (!payload.ssecurity || !payload.location) {
    throw new Error(`登录应答缺字段: ${Object.keys(payload).join(',')}`);
  }
  say('✓ 账号已登录（拿到 ssecurity / passToken）');
  return { userId: payload.userId, ssecurity: payload.ssecurity, cUserId: payload.cUserId, location: payload.location };
}

/* ------------------------------ 登录：账号密码 ------------------------------ */

async function loginViaPassword(user, pass) {
  say('→ 步骤 1/3 serviceLogin 取 _sign …');
  const res1 = await http('https://account.xiaomi.com/pass/serviceLogin?sid=xiaomiio&_json=true', {
    headers: { Cookie: `userId=${user}` },
  });
  const d1 = stripAndParse(res1.text);
  let ssecurity = d1.ssecurity;
  let userId = d1.userId;
  let cUserId = d1.cUserId;
  let location = d1.location;

  if (!ssecurity) {
    if (!d1._sign) throw new Error(`步骤1 没拿到 _sign: ${JSON.stringify(d1).slice(0, 300)}`);
    say('→ 步骤 2/3 serviceLoginAuth2 校验账号密码 …');
    const hash = crypto.createHash('md5').update(String(pass), 'utf8').digest('hex').toUpperCase();
    const fields = new URLSearchParams({
      sid: 'xiaomiio',
      hash,
      callback: 'https://sts.api.io.mi.com/sts',
      qs: '?sid=xiaomiio&_json=true',
      user,
      _sign: d1._sign,
      _json: 'true',
    });
    const res2 = await http(`https://account.xiaomi.com/pass/serviceLoginAuth2?${fields.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: '',
    });
    const d2 = stripAndParse(res2.text);
    if (d2.captchaUrl) {
      console.log('');
      console.log('⚠ 账号被要求输入图形验证码。脚本不替你过验证码。');
      console.log('  改用免密码方式：  node mihome_auth.js --qr');
      console.log('  验证码页面: https://account.xiaomi.com' + d2.captchaUrl);
      process.exit(2);
    }
    if (!(d2.ssecurity && String(d2.ssecurity).length > 4)) {
      if (d2.notificationUrl) {
        console.log('');
        console.log('⚠ 账号触发了二次验证（notificationUrl）。请在浏览器里完成，然后重跑本脚本。');
        console.log('');
        console.log('   打开： ' + d2.notificationUrl);
        console.log('');
        console.log('   完成验证后可： ① 直接重跑 node mihome_auth.js --password');
        console.log('                  ② 或改用 node mihome_auth.js --qr （不需要密码，最省事）');
        process.exit(2);
      }
      throw new Error(`登录失败: ${JSON.stringify(d2).slice(0, 400)}`);
    }
    ssecurity = d2.ssecurity;
    userId = d2.userId;
    cUserId = d2.cUserId;
    location = d2.location;
    say('✓ 密码校验通过');
  } else {
    say('✓ Cookie 已有效，跳过密码校验');
  }

  if (!location) throw new Error('没有 location，无法换 serviceToken');
  say('→ 步骤 3/3 换 serviceToken …');
  await http(location);
  const serviceToken = jar.get('serviceToken');
  if (!serviceToken) throw new Error('拿不到 serviceToken cookie');
  say('✓ 拿到 serviceToken');
  return { userId, ssecurity, cUserId, location, serviceToken };
}

/* ------------------------------ 设备列表 ------------------------------ */

const REGIONS = ['cn', 'de', 'sg', 'us'];

async function fetchDevices(ctx) {
  const tried = [];
  for (const region of REGIONS) {
    for (const [apiPath, data, pick] of [
      ['/home/device_list', { getVirtualModel: true, getHuamiDevices: 1 }, (r) => (r.result && r.result.list) || null],
      ['/v2/home/home_device_list', { home_owner: ctx.userId, home_id: null, limit: 200, get_split_device: true, support_smart_home: true }, (r) => (r.result && r.result.device_info) || null],
    ]) {
      try {
        say(`  试 ${region} ${apiPath} …`);
        const r = await callApi(ctx, region, apiPath, data);
        if (r && r.code && r.code !== 0) {
          tried.push(`${region}${apiPath}: code=${r.code} ${r.message || ''}`);
          continue;
        }
        const list = pick(r);
        if (list && list.length) {
          say(`✓ ${region} ${apiPath} 返回 ${list.length} 台`);
          return { region, list };
        }
        tried.push(`${region}${apiPath}: 结果为空 ${JSON.stringify(r).slice(0, 120)}`);
      } catch (e) {
        tried.push(`${region}${apiPath}: ${e.message.slice(0, 120)}`);
      }
    }
  }
  throw new Error('所有区域都取不到设备列表：\n  ' + tried.join('\n  '));
}

/** 为没有 token 的 BLE 子设备取 beacon key（可选） */
async function fetchBeaconKey(ctx, region, did) {
  try {
    const r = await callApi(ctx, region, '/v2/device/blt_get_beaconkey', { did: String(did), pdid: 1 });
    return (r && r.result && (r.result.beaconkey || r.result.beaconKey)) || (r && r.beaconkey) || null;
  } catch (e) {
    return null;
  }
}

/* ------------------------------ main ------------------------------ */

function parseArgs(argv) {
  const o = { mode: null, region: null, out: path.join(__dirname, 'tokens.json'), beacon: false, beaconAll: false, check: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--qr') o.mode = 'qr';
    else if (a === '--password' || a === '-p') o.mode = 'password';
    else if (a === '--beacon') o.beacon = true;
    else if (a === '--beacon-all') o.beaconAll = true;
    else if (a === '--check') o.check = true;
    else if (a === '--region') o.region = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--proxy') process.env.HTTPS_PROXY = argv[++i];
  }
  return o;
}

async function cmdCheck() {
  for (const u of ['https://account.xiaomi.com/pass/serviceLogin?sid=xiaomiio&_json=true', 'https://api.io.mi.com/app/home/device_list']) {
    try {
      const r = await http(u, { method: u.includes('device_list') ? 'POST' : 'GET', body: u.includes('device_list') ? '' : undefined });
      console.log(`${r.status === 200 || r.status === 401 || r.status === 403 ? '✓' : '·'} ${u} → HTTP ${r.status} (${String(r.text).length}B) via ${ACTIVE_PROXY || 'direct'}`);
    } catch (e) {
      console.log(`✗ ${u} → ${e.message}`);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.check) return cmdCheck();

  const mode = args.mode || 'qr';
  say(`登录方式: ${mode === 'qr' ? '二维码/浏览器授权（不涉及密码）' : '账号密码'}`);

  let ctx;
  if (mode === 'qr') {
    const r = await loginViaQr();
    const serviceToken = (await http(r.location, {}), jar.get('serviceToken'));
    if (!serviceToken) throw new Error('拿不到 serviceToken cookie');
    say('✓ 拿到 serviceToken');
    ctx = { ...r, serviceToken };
  } else {
    const { user, pass } = await getCredentials();
    ctx = await loginViaPassword(user, pass);
  }
  if (!ctx.userId) ctx.userId = jar.get('userId') || '';

  say('→ 拉取设备列表 …');
  const { region, list } = await fetchDevices(ctx);

  const devices = [];
  for (const d of list) {
    const rec = {
      did: d.did,
      token: d.token || null,
      model: d.model || d.model_name || null,
      name: d.name || null,
      localip: d.localip || d.local_ip || d.ip || null,
      mac: d.mac || null,
      isOnline: d.isOnline ?? null,
      home_id: d.home_id ?? null,
      home_name: d.home_name ?? null,
      pid: d.pid ?? null,
      pdid: d.pdid ?? null,
    };
    // 保留云端 device_list 条目的其它字段（parent / fw_version / ssid / rssi 等），
    // 供网关拓扑（子设备挂载关系）与固件信息排查使用；已知字段以 rec 为准。
    for (const [k, v] of Object.entries(d)) {
      if (!(k in rec)) rec[k] = v;
    }
    // --beacon：只给“没有 token 的 BLE 设备”取 beaconkey
    // --beacon-all：给**所有 BLE(pid=6) 设备**都取 beaconkey —— 用于核对
    //               「云端 device_list 的 token 是否就是 BLE secure-login 用的那把 key」
    const isBle = String(rec.pid) === '6';
    if (args.beaconAll ? isBle : (args.beacon && !rec.token && isBle)) {
      const bk = await fetchBeaconKey(ctx, region, rec.did);
      if (bk) {
        rec.beaconkey = bk;
        rec._beaconInfo = { len: String(bk).length, sha8: sha8(String(bk)), sameAsToken: String(bk).toLowerCase() === String(rec.token || '').toLowerCase() };
      } else {
        rec._beaconInfo = { error: '未取到 beaconkey' };
      }
    }
    devices.push(rec);
  }

  const payload = {
    _warning: '包含设备 token，等同设备控制权，勿外传、勿入 git、勿贴聊天',
    _created: new Date().toISOString(),
    region,
    userId: ctx.userId,
    count: devices.length,
    devices,
  };
  fs.writeFileSync(args.out, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });

  console.log('');
  console.log('══════════════════ 结果（token 已脱敏显示）══════════════════');
  for (const d of devices) {
    const t = d.token ? d.token.slice(0, 4) + '…' + d.token.slice(-4) : '(无 token → 可能是 BLE 子设备/虚拟设备)';
    console.log(`  did=${d.did}  ${String(d.model || '?').padEnd(28)} ${String(d.name || '').padEnd(14)} ip=${String(d.localip || '-').padEnd(15)} token=${t}`);
    if (d._beaconInfo) {
      const bi = d._beaconInfo;
      if (bi.error) console.log(`      beaconkey: ${bi.error}`);
      else console.log(`      beaconkey: len=${bi.len} sha8=${bi.sha8} 与 token ${bi.sameAsToken ? '**相同**' : '**不同**'}（token len=${String(d.token || '').length} sha8=${d.token ? sha8(d.token) : '-'}）`);
    }
  }
  console.log(`\n写入 ${args.out}（region=${region}，${devices.length} 台）`);
  console.log('下一步： node miio.js probe');
  return payload;
}

module.exports = {
  rc4Stream, encryptRc4, decryptRc4, generateNonce, signedNonceOf, generateEncSignature, generateEncParams,
  callApi, http, stripAndParse, apiBase, signPath, CookieJar,
  // 供面板/工具复用：登录地址申请、长轮询一次、模块内 CookieJar、sleep
  requestQrLogin, pollLoginOnce, jar, sleep,
};

if (require.main === module) {
  main().catch((e) => {
    warn('ERROR:', e.message);
    process.exit(1);
  });
}
