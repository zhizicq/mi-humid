#!/usr/bin/env node
'use strict';
/**
 * lib/rpc.js — 精简 miio RPC 客户端（协议原语 100% 复用 miio/miio.js）
 *
 * 为什么要这一层：miio.js 的 MiioDevice.request() 走「4 种 stamp 策略 × 2 种 AES 派生」的
 * 全排列回退，单次调用最坏要十几秒。控制器要的是可控策略：
 *   超时 2s、最多 1+retries 次尝试、每失败一次就重新 hello（stamp 漂移是「设备不回应」的头号原因）、
 *   did 与配置不一致时立刻失败（IP 被换给别的设备 / DHCP 换 IP）。
 *
 * 复用到的原语（全部来自 miio/miio.js，不重写密码学）：
 *   parseToken / encodeJson / decodeJson / buildPacket / buildHello / parseReply / makeSocket / recvOnce / MIN_GAP_MS
 *
 * 硬约束：本模块可以发任意 method（写操作由上层决定），但 token 只从构造参数拿，
 * 不落日志、不进命令行、不进 state.json 以外的任何输出。
 */

const D = require('../miio/miio.js');
const { asEventFn } = require('./log.js');

const DEFAULTS = {
  port: 54321,
  timeoutMs: 2000,
  retries: 3,
  minGapMs: D.MIN_GAP_MS,
};

/** 带 code 的错误对象（controller 只靠 code 做归类，不靠 message 文本） */
function makeError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  for (const [k, v] of Object.entries(extra)) e[k] = v;
  return e;
}

class MiioRpc {
  /**
   * @param {object} opts
   * @param {string} opts.ip
   * @param {string|Buffer} opts.token  32 位 hex 或 16 字节 string；**只从 tokens.json / 环境变量来**
   * @param {string|number} [opts.did]  预期 did；握手时校验，不一致抛 DID_MISMATCH
   * @param {number} [opts.port=54321]
   * @param {number} [opts.timeoutMs=2000] 单包 UDP 等待
   * @param {number} [opts.retries=3]   额外重试次数（总尝试 = 1 + retries）
   * @param {number} [opts.minGapMs=1100] 同一设备两包之间的最小间隔（miio 家电对高频请求静默丢包）
   * @param {string} [opts.label]       日志里的设备标签，建议 `did:407152163`
   * @param {Function} [opts.logger]    (event, fields) => void
   */
  constructor(opts = {}) {
    if (!opts.ip) throw new TypeError('MiioRpc: 缺少 ip');
    if (!opts.token) throw new TypeError(`MiioRpc(${opts.ip}): 缺少 token（先跑 mihome_auth.js 或设环境变量）`);
    this.ip = opts.ip;
    this.port = opts.port ?? DEFAULTS.port;
    this.token = D.parseToken(opts.token);
    this.timeoutMs = opts.timeoutMs ?? DEFAULTS.timeoutMs;
    this.retries = opts.retries ?? DEFAULTS.retries;
    this.minGapMs = opts.minGapMs ?? DEFAULTS.minGapMs;
    this.label = opts.label || opts.ip;
    this.log = asEventFn(opts.logger);
    this.expectedDid = opts.did != null && opts.did !== '' ? Number(opts.did) : null;
    if (this.expectedDid !== null && !Number.isInteger(this.expectedDid)) {
      throw makeError('BAD_CONFIG', `did 不是整数：${opts.did}`);
    }

    this.did = null;
    this.helloStamp = null;
    this.lastStamp = null;
    this.lastStampAt = 0;
    this.lastSendAt = 0;
    this.nextId = 1;
    this.aesMode = null;
    this.socket = null;
    this.stats = { packets: 0, timeouts: 0, handshakes: 0, replies: 0 };
  }

  /* ------------------------------ 连接与节流 ------------------------------ */

  async _ensureSocket() {
    if (!this.socket) this.socket = await D.makeSocket();
    return this.socket;
  }

  async _pace() {
    const wait = this.lastSendAt + this.minGapMs - Date.now();
    if (wait > 0) await D.sleep(wait);
  }

  async close() {
    if (this.socket) {
      try { this.socket.close(); } catch (_) { /* 已关 */ }
      this.socket = null;
    }
  }

  /* -------------------------------- 握手 -------------------------------- */

  async _handshake(timeoutMs) {
    const sock = await this._ensureSocket();
    await this._pace();
    const waiter = D.recvOnce(sock, timeoutMs, (m) => (
      m.length >= D.HEADER_SIZE
      && m.readUInt16BE(0) === D.MAGIC
      && (m.readUInt32BE(8) >>> 0) !== 0xffffffff // 过滤自己 hello 的回环
    ));
    sock.send(D.buildHello(), this.port, this.ip);
    this.lastSendAt = Date.now();
    this.stats.handshakes++;
    const msg = await waiter;
    if (!msg) {
      throw makeError('HELLO_TIMEOUT', `${this.label}: hello 无应答（UDP ${this.ip}:${this.port}，超时 ${timeoutMs}ms）`);
    }
    const r = D.parseReply(msg, this.token);
    if (!r.did) throw makeError('HELLO_BAD_REPLY', `${this.label}: hello 应答里没有 did（raw=${r.rawHex}）`);
    if (this.expectedDid !== null && r.did !== this.expectedDid) {
      throw makeError('DID_MISMATCH',
        `${this.ip} 上实际是 did=${r.did}，配置写的是 did=${this.expectedDid}（设备换了 IP？先跑 node controller.js --diag 扫一遍）`,
        { actualDid: r.did, expectedDid: this.expectedDid });
    }
    this.did = r.did;
    this.helloStamp = r.stamp;
    this.lastStamp = null;
    this.lastStampAt = Date.now();
    this.log('hello', { device: this.label, ip: this.ip, did: r.did, stamp: r.stamp });
    return r;
  }

  /**
   * 下一个请求包的 stamp。
   * 实测 stamp 是「设备开机秒数」，不是 unix 时间（t8 §7.2）：隔了多久就补多少秒，至少 +1。
   */
  _nextStamp() {
    const base = this.lastStamp !== null ? this.lastStamp : this.helloStamp;
    if (base === null || base === undefined) return Math.floor(Date.now() / 1000) >>> 0;
    const elapsed = this.lastStampAt ? Math.round((Date.now() - this.lastStampAt) / 1000) : 1;
    return (base + Math.max(1, elapsed)) >>> 0;
  }

  /* -------------------------------- 单次尝试 -------------------------------- */

  async _attempt(method, params, { timeoutMs, attempt }) {
    if (this.did === null) await this._handshake(timeoutMs);
    const sock = await this._ensureSocket();
    const id = this.nextId++;
    const stamp = this._nextStamp();
    // 真机两代都吃 MD5 派生；raw 变体只在多次无应答后作为兜底试一次，不改变正常路径。
    const aesMode = this.aesMode || (attempt >= 3 ? 'raw' : 'md5');
    const data = D.encodeJson({ id, method, params }, this.token, aesMode);
    const pkt = D.buildPacket({ did: this.did, stamp, token: this.token, data });

    const waiter = D.recvOnce(sock, timeoutMs, (m) => {
      if (m.length < D.HEADER_SIZE + 16) return false;
      if (m.readUInt16BE(0) !== D.MAGIC) return false;
      const did = m.readUInt32BE(8) >>> 0;
      return did === this.did || did === 0;
    });
    await this._pace();
    sock.send(pkt, this.port, this.ip);
    this.lastSendAt = Date.now();
    this.lastStamp = stamp;
    this.lastStampAt = Date.now();
    this.stats.packets++;

    const msg = await waiter;
    if (!msg) {
      this.stats.timeouts++;
      throw makeError('NO_REPLY', `${this.label}: ${method} 超时 ${timeoutMs}ms（stamp=${stamp} aes=${aesMode}）`);
    }
    this.stats.replies++;
    const r = D.parseReply(msg, this.token);
    if (r.isHello) throw makeError('UNEXPECTED_HELLO', `${this.label}: 期望 ${method} 应答，收到 hello 包（raw=${r.rawHex}）`);
    if (r.checksumOk === false) {
      throw makeError('TOKEN_MISMATCH', `${this.label}: checksum 不匹配 → token 不对（${r.error}）`, { rawHex: r.rawHex });
    }
    if (!r.json) throw makeError('DECRYPT_FAILED', `${this.label}: ${method} 应答解密失败（${r.error}）`, { rawHex: r.rawHex });
    this.aesMode = r.aesMode || this.aesMode;
    if (r.json.error) {
      throw makeError('DEVICE_ERROR', `${this.label}: ${method} 设备返回 ${JSON.stringify(r.json.error)}`, { deviceError: r.json.error });
    }
    return { result: r.json.result, stamp: r.stamp, aesMode: r.aesMode };
  }

  /* -------------------------------- 公开调用 -------------------------------- */

  /**
   * 发请求，失败自动重试（每次重试都重新握手，因为丢包常常伴随 stamp/did 漂移）。
   * 确定性错误（token 错 / did 不对 / 设备明确返回 error）不重试。
   * @returns {Promise<{result:any, attempts:Array}>}
   */
  async call(method, params = [], opts = {}) {
    const maxAttempts = 1 + (opts.retries ?? this.retries);
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    const attempts = [];
    let last = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const r = await this._attempt(method, params, { timeoutMs, attempt });
        return { ...r, attempts };
      } catch (e) {
        attempts.push({ attempt, code: e.code || 'ERROR', message: String(e.message).slice(0, 300) });
        last = e;
        if (e.code === 'DID_MISMATCH' || e.code === 'TOKEN_MISMATCH' || e.code === 'DEVICE_ERROR' || e.code === 'BAD_CONFIG') {
          throw Object.assign(e, { attempts });
        }
        this.did = null; // 下一轮重新握手
      }
    }
    throw makeError(last && last.code ? last.code : 'NO_REPLY',
      `${this.label}: ${method} ${maxAttempts} 次尝试全失败 → ${last ? last.message : '未知'}`,
      { attempts });
  }

  /** 只读身份确认（给 --diag 用；miIO.info 应答里带明文 token，调用方负责打码） */
  async identify() {
    const r = await this.call('miIO.info', []);
    return { did: this.did, info: r.result, attempts: r.attempts.length };
  }
}

module.exports = { MiioRpc, makeError, DEFAULTS };
