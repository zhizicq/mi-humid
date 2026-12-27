#!/usr/bin/env node
'use strict';
/**
 * miio.js — 小米 miIO legacy v1（UDP 54321）客户端 / 只读探测工具
 * 纯 Node 标准库（crypto + dgram + fs），无第三方依赖。Node >= 18。
 *
 * ============================================================================
 * 协议要点（已与 python-miio master 的 miio/protocol.py 逐行核对，不是猜的）
 * ============================================================================
 *   包结构 = header(16B) | checksum(16B) | data(N)
 *
 *   header:
 *     0..1   magic    u16BE = 0x2131
 *     2..3   length   u16BE = 32 + N          （N = 密文长度）
 *     4..7   unknown  u32BE = 0
 *     8..11  did      u32BE
 *     12..15 stamp/ts u32BE
 *
 *   checksum = MD5( header16 || token(16B) || data )
 *     ★ 没有“先填 16 字节 0 占位再算”的写法；就是 header16 + token + 密文。
 *     ★ hello 包（length==32）的 checksum 字段不参与校验，发出去是 16 字节 0xFF。
 *
 *   hello 包（32 字节，t7 已实测两台都在此字节串上应答）：
 *     21 31 00 20 + 28 字节 0xFF
 *     设备应答里带 did + 它自己的 stamp，token 字段是 16 字节 0xFF（设备不披露 token）。
 *
 *   加密（payload 加密）：
 *     key = MD5(token)                      （16B）
 *     iv  = MD5(key || token)               （16B）
 *     AES-128-CBC，PKCS7(16) 填充
 *     明文 = JSON 字符串 + 一个 0x00 字节，再做 PKCS7 填充
 *     解密 = AES-CBC → 去 PKCS7 → rstrip(0x00) → utf8 → JSON.parse
 *     （另有历史变体 key = iv = token，用作解密回退，见 AES_MODES）
 *
 * ============================================================================
 * stamp（90% “设备不回应”的真凶，务必看这段）
 * ============================================================================
 *   - hello 应答里的 stamp 是设备自己的时基/计数器，**不是 unix 时间**：
 *       实测 192.168.3.3  = 8078101 (0x007b4315)
 *       实测 192.168.3.23 = 1980913 (0x001e39f1)
 *   - 后续每个请求包必须带「已知 stamp + 1」，并逐包 +1 递增。
 *   - 有些固件只认「设备 stamp 递增」，有些只认「墙钟时间」。
 *     本实现按 STRATEGIES 顺序自动试：stamp+1 → unix 秒 → helloStamp+2。
 *   - 每台设备串行 + 两次发包间隔 >= MIN_GAP_MS(1100ms)：
 *     miio 家电对高频请求同样静默丢包（不回任何东西，不是报错）。
 *
 * ============================================================================
 * 用法
 * ============================================================================
 *   node miio.js hello                      # 广播 hello 发现（只读）
 *   node miio.js info <ip>                  # 需要 tokens.json 里的 token
 *   node miio.js get <ip> power humidity    # get_prop（只读）
 *   node miio.js probe                      # 读 tokens.json，对每台做 miIO.info + 猜属性
 *   node miio.js probe --props power,humidity,temp_dec
 *   node miio.js selftest                   # 起一个本地 mock 设备验证加密/校验/stamp 往返
 *
 * ★ token 永远从 tokens.json 解析，不接受命令行传 token —— 避免进 shell history / 进程表。
 * ★ 本文件只实现只读方法；probe 使用白名单，永远不会发 set_* / action。
 */

const crypto = require('crypto');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');

const MAGIC = 0x2131;
const HEADER_SIZE = 32;
const DEFAULT_PORT = 54321;
const MIN_GAP_MS = 1100;
const HELLO = Buffer.concat([Buffer.from([0x21, 0x31, 0x00, 0x20]), Buffer.alloc(28, 0xff)]);
const AES_MODES = ['md5', 'raw'];
// 'stamp+elapsed' 排第一：实测 stamp 就是设备开机秒数（两次探测间隔 15s，stamp 正好 +15/+14），
// 所以隔了多久就要补多少秒，而不是无脑 +1；其余两个是固件差异的兜底。
const STRATEGIES = ['stamp+elapsed', 'stamp+1', 'unix', 'helloStamp+2'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (b) => b.toString('hex');

/* ------------------------------- 密码学部件 ------------------------------- */

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest();
}

function pkcs7Pad(buf, block = 16) {
  const n = block - (buf.length % block);
  return Buffer.concat([buf, Buffer.alloc(n, n)]);
}

function pkcs7Unpad(buf, block = 16) {
  if (!buf.length) return buf;
  const n = buf[buf.length - 1];
  if (n < 1 || n > block || n > buf.length) return buf; // 不是合法填充，原样返回
  for (let i = buf.length - n; i < buf.length; i++) if (buf[i] !== n) return buf;
  return buf.subarray(0, buf.length - n);
}

function parseToken(t) {
  if (Buffer.isBuffer(t)) {
    if (t.length !== 16) throw new Error(`token buffer 必须 16 字节，实际 ${t.length}`);
    return t;
  }
  const s = String(t || '').trim();
  if (/^[0-9a-fA-F]{32}$/.test(s)) return Buffer.from(s, 'hex');
  const b = Buffer.from(s, 'utf8');
  if (b.length === 16) return b;
  throw new Error(`token 格式不对（应为 32 位 hex 或 16 字节字符串），实际长度 ${s.length}`);
}

function deriveKeyIv(token, mode = 'md5') {
  if (mode === 'raw') return { key: token, iv: token };
  const key = md5(token);
  const iv = md5(Buffer.concat([key, token]));
  return { key, iv };
}

function encryptPayload(plainBuf, token, mode = 'md5') {
  const { key, iv } = deriveKeyIv(token, mode);
  const c = crypto.createCipheriv('aes-128-cbc', key, iv);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(pkcs7Pad(plainBuf)), c.final()]);
}

function decryptPayload(cipherBuf, token, mode = 'md5') {
  const { key, iv } = deriveKeyIv(token, mode);
  const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
  d.setAutoPadding(false);
  return pkcs7Unpad(Buffer.concat([d.update(cipherBuf), d.final()]));
}

/** 明文 = JSON + 0x00，再 PKCS7 */
function encodeJson(obj, token, mode) {
  return encryptPayload(Buffer.concat([Buffer.from(JSON.stringify(obj), 'utf8'), Buffer.from([0x00])]), token, mode);
}

/** 解密 → 去填充 → rstrip 0x00 → 解析 JSON；失败抛错 */
function decodeJson(cipherBuf, token, mode) {
  const raw = decryptPayload(cipherBuf, token, mode);
  const text = raw.toString('utf8').replace(/\u0000+$/g, '');
  return JSON.parse(text);
}

/* -------------------------------- 组包/解包 -------------------------------- */

/**
 * @param {object} o
 * @param {number} o.did    设备 id
 * @param {number} o.stamp  header 的 stamp 字段
 * @param {Buffer|null} o.token  真实 token；hello 时传 null
 * @param {Buffer|null} o.data   已加密的 payload；hello 时传 null
 */
function buildPacket({ did, stamp, token, data, hello = false }) {
  if (hello) {
    // 实测 hello：magic+len 之后 28 字节全 0xFF（unknown/did/stamp/checksum 都是 FF）
    return Buffer.concat([Buffer.from([0x21, 0x31, 0x00, 0x20]), Buffer.alloc(28, 0xff)]);
  }
  const enc = data && data.length ? Buffer.from(data) : Buffer.alloc(0);
  const header = Buffer.alloc(16);
  header.writeUInt16BE(MAGIC, 0);
  header.writeUInt16BE(HEADER_SIZE + enc.length, 2);
  header.writeUInt32BE(0, 4);
  header.writeUInt32BE(did >>> 0, 8);
  header.writeUInt32BE(stamp >>> 0, 12);
  const cks = token ? md5(Buffer.concat([header, token, enc])) : Buffer.alloc(16, 0xff);
  return Buffer.concat([header, cks, enc]);
}

function buildHello() {
  return buildPacket({ hello: true });
}

/**
 * 解析一个应答包。
 * @param {Buffer} buf
 * @param {Buffer|null} token  真实 token（hello 解析时传 null）
 */
function parseReply(buf, token) {
  const out = {
    rawHex: hex(buf),
    length: buf.length,
    magic: null,
    declaredLen: null,
    unknown: null,
    did: null,
    stamp: null,
    checksumHex: null,
    checksumOk: null,
    isHello: false,
    dataHex: null,
    json: null,
    aesMode: null,
    error: null,
  };
  if (buf.length < HEADER_SIZE) {
    out.error = `包很短 (${buf.length}B)，不是 miio 应答`;
    return out;
  }
  out.magic = buf.readUInt16BE(0);
  out.declaredLen = buf.readUInt16BE(2);
  out.unknown = buf.readUInt32BE(4);
  out.did = buf.readUInt32BE(8) >>> 0;
  out.stamp = buf.readUInt32BE(12) >>> 0;
  out.checksumHex = hex(buf.subarray(16, 32));
  out.isHello = out.declaredLen === HEADER_SIZE;
  const data = buf.subarray(HEADER_SIZE, Math.min(buf.length, out.declaredLen || buf.length));
  out.dataHex = hex(data);

  if (out.magic !== MAGIC) {
    out.error = `magic 不是 0x2131（实际 0x${out.magic.toString(16)}）`;
    return out;
  }
  if (out.isHello || !token) {
    // hello：checksum 由设备填 16 字节 0xFF，不校验
    out.checksumOk = null;
    return out;
  }
  const expect = md5(Buffer.concat([buf.subarray(0, 16), token, data]));
  out.checksumOk = expect.equals(buf.subarray(16, 32));
  if (!out.checksumOk) {
    out.error = 'checksum 不匹配 → token 错（或设备拒绝该包）。这是“token 不对”的标准信号。';
    return out;
  }
  for (const mode of AES_MODES) {
    try {
      out.json = decodeJson(data, token, mode);
      out.aesMode = mode;
      out.error = null;
      return out;
    } catch (e) {
      out.error = `AES 解密/JSON 解析失败(${mode}): ${e.message}`;
    }
  }
  return out;
}

/* --------------------------------- 设备客户端 -------------------------------- */

function makeSocket() {
  const s = dgram.createSocket('udp4');
  return new Promise((resolve, reject) => {
    const onErr = (e) => reject(e);
    s.once('error', onErr);
    s.bind(0, '0.0.0.0', () => {
      s.removeListener('error', onErr);
      s.on('error', () => {});
      resolve(s);
    });
  });
}

/** 收一个包（或超时返回 null） */
function recvOnce(socket, timeoutMs, filter) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeListener('message', onMsg);
      resolve(v);
    };
    const onMsg = (msg) => {
      if (!filter || filter(msg)) finish(msg);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    socket.on('message', onMsg);
  });
}

class MiioDevice {
  /**
   * @param {string} ip
   * @param {string|Buffer} token
   */
  constructor(ip, token, opts = {}) {
    this.ip = ip;
    this.port = opts.port || DEFAULT_PORT;
    this.token = parseToken(token);
    this.timeoutMs = opts.timeoutMs ?? 4000;
    this.verbose = !!opts.verbose;
    this.log = opts.log || ((...a) => this.verbose && console.error('[miio]', ...a));
    this.did = null;
    this.helloStamp = null;
    this.lastStamp = null;   // 我方最后发出的 stamp
    this.lastStampAt = 0;    // 发出上面那个 stamp 的本地时刻（用于补秒）
    this.nextId = 1;
    this.lastSendAt = 0;
    this.aesMode = null;
    this.socket = null;
  }

  async _ensureSocket() {
    if (!this.socket) this.socket = await makeSocket();
    return this.socket;
  }

  async close() {
    if (this.socket) {
      try { this.socket.close(); } catch (_) {}
      this.socket = null;
    }
  }

  /** 每台设备串行 + >=1s 间隔 */
  async _pace() {
    const wait = this.lastSendAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
  }

  /** hello 握手：拿到 did 与设备 stamp */
  async hello(timeoutMs) {
    const sock = await this._ensureSocket();
    await this._pace();
    const p = recvOnce(sock, timeoutMs || 3000, (m) => {
      if (m.length < HEADER_SIZE) return false;
      return m.readUInt16BE(0) === MAGIC && m.readUInt32BE(8) >>> 0 !== 0xffffffff;
    });
    sock.send(buildHello(), this.port, this.ip);
    this.lastSendAt = Date.now();
    const msg = await p;
    if (!msg) throw new Error(`${this.ip}: hello 无应答（UDP ${this.port}）`);
    const r = parseReply(msg, this.token);
    this.did = r.did;
    this.helloStamp = r.stamp;
    this.lastStampAt = Date.now();
    this.log(`hello did=${r.did} stamp=${r.stamp} raw=${r.rawHex}`);
    return r;
  }

  _nextStamp(strategy) {
    const base = this.lastStamp !== null ? this.lastStamp : this.helloStamp;
    switch (strategy) {
      // stamp 是设备开机秒数 → 距上次发包过几秒就补几秒（至少 +1）
      case 'stamp+elapsed': {
        if (base === null) return null;
        const elapsed = this.lastStampAt ? Math.round((Date.now() - this.lastStampAt) / 1000) : 1;
        return (base + Math.max(1, elapsed)) >>> 0;
      }
      // 还没发过请求时，以 hello 应答的设备 stamp 为基准（设备期望 last+1）
      case 'stamp+1':
        return base === null ? null : (base + 1) >>> 0;
      case 'unix': return Math.floor(Date.now() / 1000) >>> 0;
      case 'helloStamp+2': return this.helloStamp !== null ? (this.helloStamp + 2) >>> 0 : null;
      default: return null;
    }
  }

  /**
   * 发一个 miio 请求。stamp / AES 派生方式都会自动回退重试。
   * @returns {Promise<any>} result（或抛错）
   */
  async request(method, params = [], opts = {}) {
    if (this.did === null) await this.hello();
    const id = this.nextId++;
    const payload = { id, method, params };

    // 尝试顺序：能确定「最可能成功」的排前
    const strategies = [];
    for (const s of STRATEGIES) {
      const stamp = this._nextStamp(s);
      if (stamp !== null && !strategies.some((x) => x.stamp === stamp)) strategies.push({ name: s, stamp });
    }
    const attempted = [];
    let lastErr = null;

    for (const { name, stamp } of strategies) {
      for (const mode of AES_MODES) {
        if (this.aesMode && mode !== this.aesMode) continue; // 已学到正确模式就只用它
        await this._pace();
        const sock = await this._ensureSocket();
        const data = encodeJson(payload, this.token, mode);
        const pkt = buildPacket({ did: this.did, stamp, token: this.token, data });
        const p = recvOnce(sock, opts.timeoutMs || this.timeoutMs, (m) => {
          if (m.length < HEADER_SIZE + 16) return false;
          if (m.readUInt16BE(0) !== MAGIC) return false;
          const did = m.readUInt32BE(8) >>> 0;
          return did === this.did || did === 0;
        });
        sock.send(pkt, this.port, this.ip);
        this.lastSendAt = Date.now();
        this.lastStamp = stamp;
        this.lastStampAt = Date.now();
        const msg = await p;
        attempted.push({ strategy: name, stamp, aesMode: mode, gotReply: !!msg });

        if (!msg) {
          lastErr = new Error(`NO_REPLY (stamp=${stamp} [${name}], aes=${mode})`);
          this.log(`无应答：stamp=${stamp} [${name}] aes=${mode} —— 换下一个策略`);
          continue;
        }
        const r = parseReply(msg, this.token);
        if (r.isHello) {
          lastErr = new Error(`设备回了 hello 包，忽略 (${r.rawHex})`);
          continue;
        }
        if (r.checksumOk === false) {
          // token 错：再换 stamp 也没用，直接抛
          throw Object.assign(new Error(`${this.ip}: ${r.error}`), { code: 'TOKEN_MISMATCH', rawHex: r.rawHex, attempted });
        }
        if (!r.json) {
          lastErr = new Error((r.error || '解密失败') + ` raw=${r.rawHex}`);
          continue;
        }
        this.aesMode = r.aesMode;
        this.helloStamp = r.stamp ?? this.helloStamp;
        const replyId = r.json.id;
        if (replyId !== undefined && replyId !== id && replyId !== 0) {
          this.log(`警告：应答 id=${replyId} != 请求 id=${id}（可能是上一包的迟到应答）`);
        }
        if (r.json.error) {
          const e = new Error(`${this.ip}: ${method} 设备返回 error: ${JSON.stringify(r.json.error)}`);
          e.code = 'DEVICE_ERROR';
          e.deviceError = r.json.error;
          e.raw = r;
          e.attempted = attempted;
          throw e;
        }
        return { ...(r.json.result !== undefined ? { result: r.json.result } : {}), _raw: r, _attempted: attempted };
      }
    }
    const e = new Error(`${this.ip}: ${method} 全部策略失败：${lastErr ? lastErr.message : '未知'} | ${JSON.stringify(attempted)}`);
    e.code = 'NO_REPLY';
    e.attempted = attempted;
    throw e;
  }

  info() {
    return this.request('miIO.info', []);
  }

  getProp(props) {
    return this.request('get_prop', props);
  }

  getProperties(items) {
    return this.request('get_properties', items);
  }
}

/* --------------------------------- tokens.json -------------------------------- */

const TOKENS_PATH = path.join(__dirname, 'tokens.json');

function loadTokens() {
  if (!fs.existsSync(TOKENS_PATH)) {
    throw new Error(`找不到 ${TOKENS_PATH}；先跑 mihome_auth.js 取 token`);
  }
  const j = JSON.parse(fs.readFileSync(TOKENS_PATH, 'utf8'));
  const list = Array.isArray(j) ? j : j.devices || j.list || [];
  return list.map((d) => ({ ...d, token: d.token }));
}

/** 只读白名单：probe 只允许这些方法名 */
const READ_ONLY = new Set(['miIO.info', 'get_prop', 'get_properties', 'miIO.bleAdvertise']);

/* ---------------------------------- probe ---------------------------------- */

const HUMID_PROPS = ['power', 'humidity', 'temp_dec', 'mode', 'buzzer'];
const AC_PROPS = ['power', 'mode', 'temp_dec', 'humidity', 'wind_level'];
const GATEWAY_RE = /gateway|acpartner|wifispeaker|gatewayv|aircondition|airconditioner|camera|multimode|ble/i;
const HUMID_RE = /humidifier|aivi|zhimi\.humidifier|deerma/i;

/**
 * 已实测确认的 miot 坐标（get_prop 不被支持时的回退路径）。
 * 坐标来源：miot-spec.org 官方实例 + 本机实测（见 raw/miot-spec-*.json 与 raw/miot-scan-*.json）
 */
const MIOT_FALLBACK = {
  'xiaomi.aircondition.c17': [
    { siid: 2, piid: 1, label: 'on(开关)' },
    { siid: 2, piid: 2, label: 'mode(模式 2冷/3抽湿/4送风/5制热/6关)' },
    { siid: 2, piid: 4, label: 'target-temperature(目标温度℃)' },
    { siid: 2, piid: 14, label: 'target-humidity(目标湿度%)' },
    { siid: 4, piid: 7, label: 'temperature(室内温度℃, /1 保留 1 位小数)' },
    { siid: 4, piid: 9, label: 'relative-humidity(室内相对湿度%, 0-100 整数)' },
  ],
  'cuco.plug.v3': [
    { siid: 2, piid: 1, label: 'on(开关)' },
    { siid: 11, piid: 1, label: 'power-consumption(累计耗电)' },
    { siid: 11, piid: 2, label: 'electric-power(实时功率 W)' },
    { siid: 12, piid: 2, label: 'temperature(插座温度℃)' },
  ],
};

function propsForModel(model) {
  const m = String(model || '');
  if (HUMID_RE.test(m)) return { kind: 'humidifier', props: HUMID_PROPS };
  if (/acpartner|aircondition|air_?condition/i.test(m)) return { kind: 'ac', props: AC_PROPS };
  // 未知型号：并集探测（读不存在的属性设备会返回空串，不会报错）
  return { kind: 'unknown', props: [...new Set([...HUMID_PROPS, ...AC_PROPS, 'temperature', 'relative_humidity', 'is_on'])] };
}

function whichFileSafe(s) {
  return String(s).replace(/[^0-9a-zA-Z._-]/g, '_');
}

// ★ 实测发现：miIO.info 的应答里直接带明文 token（!）。所以凡是把 info 打印/落盘的地方都要打码。
const maskTok = (s) => (typeof s === 'string' && /^[0-9a-fA-F]{32}$/.test(s) ? s.slice(0, 4) + '****' + s.slice(-4) : s);
function maskDeep(o) {
  if (Array.isArray(o)) return o.map(maskDeep);
  if (o && typeof o === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(o)) out[k] = k === 'token' ? maskTok(v) : maskDeep(v);
    return out;
  }
  return o;
}

async function cmdProbe(argv) {
  const verbose = argv.includes('-v') || argv.includes('--verbose');
  const ipsFilter = (() => {
    const i = argv.indexOf('--ips');
    return i >= 0 ? argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean) : null;
  })();
  const propsArg = (() => {
    const i = argv.indexOf('--props');
    return i >= 0 ? argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean) : null;
  })();
  let devs = loadTokens();
  if (ipsFilter) devs = devs.filter((d) => ipsFilter.includes(d.localip || d.ip));
  if (!devs.length) throw new Error('tokens.json 里没有设备');
  const rawDir = path.join(__dirname, 'raw');
  fs.mkdirSync(rawDir, { recursive: true });
  const summary = [];

  for (const d of devs) {
    const ip = d.localip || d.ip;
    if (!ip) { console.error(`跳过：did=${d.did} 没有 localip`); continue; }
    console.log(`\n=== ${ip}  did=${d.did}  ${d.model || '?'}  ${d.name || ''} ===`);
    const dev = new MiioDevice(ip, d.token, { verbose });
    const rec = { ip, did: d.did, cloudModel: d.model, name: d.name, info: null, props: null, error: null, handshake: null };
    try {
      const hs = await dev.hello();
      rec.handshake = { did: hs.did, stamp: hs.stamp, rawHex: hs.rawHex };
      fs.writeFileSync(path.join(rawDir, `${whichFileSafe(ip)}-hello.hex.txt`),
        `# hello 应答  ${new Date().toISOString()}\n${hs.rawHex}\n`);

      const info = await dev.info();
      rec.info = maskDeep(info.result); // miIO.info 会回明文 token，落盘/打印前必须打码
      fs.writeFileSync(path.join(rawDir, `${whichFileSafe(ip)}-miIO.info.hex.txt`),
        `# ${ip} miIO.info 原始应答 hex  ${new Date().toISOString()}\n${info._raw.rawHex}\n` +
        `# stamp=${info._raw.stamp} aesMode=${info._raw.aesMode}\n`);
      fs.writeFileSync(path.join(rawDir, `${whichFileSafe(ip)}-miIO.info.json`),
        JSON.stringify(maskDeep(info.result), null, 2) + '\n');
      console.log('  miIO.info:', JSON.stringify(maskDeep(info.result)));

      const model = info.result && info.result.model;
      const pick = propsArg ? { kind: 'manual', props: propsArg } : propsForModel(model || d.model);
      rec.kind = pick.kind;
      console.log(`  型号归类=${pick.kind}，探测属性=${pick.props.join(',')}`);
      try {
        const gp = await dev.getProp(pick.props);
        rec.props = { order: pick.props, values: gp.result };
        fs.writeFileSync(path.join(rawDir, `${whichFileSafe(ip)}-get_prop.hex.txt`),
          `# ${ip} get_prop(${pick.props.join(',')}) 原始应答 hex  ${new Date().toISOString()}\n${gp._raw.rawHex}\n`);
        fs.writeFileSync(path.join(rawDir, `${whichFileSafe(ip)}-get_prop.json`),
          JSON.stringify({ props: pick.props, result: gp.result }, null, 2) + '\n');
        console.log('  get_prop:', JSON.stringify(gp.result));
      } catch (e) {
        rec.propsError = e.message;
        console.log('  get_prop 失败:', e.message);
        // get_prop 不被 miot 设备支持（-5301 invalid command / -9999 undefined command）
        // → 回退到 miot 的 get_properties（只读，等价于读属性）
        const map = MIOT_FALLBACK[model || d.model];
        if (map) {
          console.log('  ↪ 回退 get_properties（miot 坐标）');
          try {
            const items = map.map((m) => ({ did: String(d.did), siid: m.siid, piid: m.piid }));
            const gp = await dev.getProperties(items);
            const out = [];
            for (const it of gp.result || []) {
              const meta = map.find((m) => m.siid === it.siid && m.piid === it.piid);
              out.push({ key: `${it.siid}.${it.piid}`, label: meta ? meta.label : '', code: it.code, value: it.value });
            }
            rec.props = { kind: 'miot', values: out };
            fs.writeFileSync(path.join(rawDir, `${whichFileSafe(ip)}-get_properties.hex.txt`),
              `# ${ip} get_properties 原始应答 hex  ${new Date().toISOString()}\n${gp._raw.rawHex}\n`);
            fs.writeFileSync(path.join(rawDir, `${whichFileSafe(ip)}-get_properties.json`),
              JSON.stringify(out, null, 2) + '\n');
            for (const o of out) console.log(`    ${o.key} ${o.label} = ${JSON.stringify(o.value)}`);
          } catch (e2) {
            rec.propsError2 = e2.message;
            console.log('  get_properties 也失败:', e2.message);
          }
        }
      }
    } catch (e) {
      rec.error = e.message;
      rec.code = e.code;
      rec.attempted = e.attempted;
      console.log('  ✗', e.code || 'ERROR', e.message);
    } finally {
      await dev.close();
    }
    summary.push(rec);
  }

  const outFile = path.join(rawDir, 'probe-summary.json');
  fs.writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), devices: summary }, null, 2) + '\n');
  console.log(`\n汇总写入 ${outFile}`);
  return summary;
}

/* ---------------------------------- CLI ---------------------------------- */

async function cmdHelloBroadcast() {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const seen = new Map();
  await new Promise((res) => sock.bind(54321, '0.0.0.0', res));
  sock.setBroadcast(true);
  sock.on('message', (msg, rinfo) => {
    const r = parseReply(msg, null);
    // 自己的 hello 会被本机网卡回环收到（did=0xFFFFFFFF），过滤掉，别当成设备
    if (r.did === 0xffffffff) {
      console.log(`(忽略自身回环：${rinfo.address} did=0xFFFFFFFF)`);
      return;
    }
    const key = `${rinfo.address}:${r.did}`;
    if (seen.has(key)) return;
    seen.set(key, { ip: rinfo.address, ...r });
    console.log(`RESPONSE ip=${rinfo.address} did=${r.did} stamp=${r.stamp} len=${r.length}`);
    console.log(`  HEX ${r.rawHex}`);
  });
  for (const t of ['255.255.255.255', '192.168.3.255']) {
    try { sock.send(buildHello(), DEFAULT_PORT, t); } catch (e) { console.error('send fail', t, e.message); }
  }
  await sleep(3000);
  sock.close();
  console.log(`\n共 ${seen.size} 个应答`);
}

async function cmdProp(ip, list) {
  const devs = loadTokens();
  const hit = devs.find((d) => (d.localip || d.ip) === ip);
  if (!hit) throw new Error(`tokens.json 里没有 ${ip}`);
  const items = String(list).split(',').map((s) => {
    const [siid, piid] = s.trim().split('.').map(Number);
    if (!siid || !piid) throw new Error(`属性坐标格式应为 siid.piid，收到 "${s}"`);
    return { did: String(hit.did), siid, piid };
  });
  const dev = new MiioDevice(ip, hit.token, { verbose: true });
  try {
    const r = await dev.getProperties(items);
    for (const it of r.result) {
      console.log(`${it.siid}.${it.piid} code=${it.code}${it.value !== undefined ? ` value=${JSON.stringify(it.value)}` : ''}`);
    }
    console.log(`# raw hex: ${r._raw.rawHex}`);
    return r;
  } finally {
    await dev.close();
  }
}

async function cmdSend(ip, method, paramsJson) {  if (!READ_ONLY.has(method)) {
    throw new Error(`拒绝执行 ${method}：本工具只允许 ${[...READ_ONLY].join(', ')}（本轮只读）`);
  }
  const devs = loadTokens();
  const hit = devs.find((d) => (d.localip || d.ip) === ip);
  if (!hit) throw new Error(`tokens.json 里没有 ${ip}`);
  const dev = new MiioDevice(ip, hit.token, { verbose: true });
  try {
    const r = await dev.request(method, paramsJson ? JSON.parse(paramsJson) : []);
    console.log(JSON.stringify(r.result ?? r, null, 2));
    console.log('# raw:', r._raw ? r._raw.rawHex : '');
  } finally {
    await dev.close();
  }
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  switch (cmd) {
    case 'hello': return cmdHelloBroadcast();
    case 'info': return cmdSend(rest[0], 'miIO.info', '[]');
    case 'get': {
      const props = rest.slice(1);
      return cmdSend(rest[0], 'get_prop', JSON.stringify(props));
    }
    case 'prop': return cmdProp(rest[0], rest[1]);
    case 'probe': return cmdProbe(rest);
    case 'selftest': return require('./miio-selftest.js').run();
    default:
      console.log(fs.readFileSync(__filename, 'utf8').split('============')[3] || '');
      console.log('用法: node miio.js hello | info <ip> | get <ip> <prop...> | probe [--props a,b] | selftest');
  }
}

module.exports = {
  MAGIC, HEADER_SIZE, DEFAULT_PORT, MIN_GAP_MS, HELLO, AES_MODES, STRATEGIES,
  md5, pkcs7Pad, pkcs7Unpad, parseToken, deriveKeyIv, encryptPayload, decryptPayload,
  encodeJson, decodeJson, buildPacket, buildHello, parseReply,
  MiioDevice, makeSocket, recvOnce, sleep, hex,
  loadTokens, propsForModel, TOKENS_PATH, READ_ONLY,
};

if (require.main === module) {
  main().catch((e) => {
    console.error('ERROR:', e.message);
    if (e.attempted) console.error('attempted:', JSON.stringify(e.attempted, null, 2));
    process.exit(1);
  });
}
