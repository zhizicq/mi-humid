#!/usr/bin/env node
'use strict';
/**
 * codec.js — mijia_ble_secure 业务层编解码（AES-128-CCM + MIoT 属性 TLV）
 *
 * 所有结论都来自抓包实测（`ble/capture/btsnoop_hci_2.log`，用云端 token 解密成功验证）：
 *
 * ① 外层封装（**没有 `55 AB` 魔数**；`55 AB` 是 UART 版协议的明文封装，本设备不用那套）
 *      设备→主机 notify : 00 00 02 00 | counter(2, LE) | ct(N) | tag(4)
 *      主机→设备 write  : 01 00       | counter(2, LE) | ct(N) | tag(4)
 *    `55 AB` 只应出现在**解密后的明文**里（本设备实测明文里也没有它 —— 直接是下面 ② 的 TLV）
 *
 * ② 明文结构（host 与 device 都同一形状）
 *      opcode(2, LE) | counter(2, LE) | flag(1) | count(1) | TLV × count
 *      TLV = siid(1) | piid(1) | flag(1) | len(1) | type(1) | value(len, 小端)
 *      实测 type：0x10=uint8(1B)  0x30=uint16(2B)  0x50=uint32(4B)
 *      实测 opcode：0x2037=设备属性上报（count=8, flag=0x04）
 *                  0x200c=主机写 uint8 属性（如 4.1 workmode）
 *                  0x200f=主机写 uint32 属性（如 4.7 unixtime）
 *
 * ③ 加密
 *      AES-128-CCM，tag = **4B**，AAD = 空
 *      nonce = dirIv(4) ‖ 00 00 00 00 ‖ counter(4, LE)   ← 12B；counter 就是外层那个 counter
 *      方向键：设备→主机用 devKey/devIv，主机→设备用 appKey/appIv
 *      **counter 必须取外层头里的值**，自己瞎从 0 开始会直接 tag 失败（抓包已逐帧核对）
 *
 * 已知未决：主机侧 ct 的具体 MAC 输入（见 auth.js `expectedAppConfirm` 注释）。
 *   编解码本身不受影响 —— 解密方向已全量验证（158 帧设备通知 + 3 帧主机写）。
 */

const crypto = require('crypto');

const OUTER = Object.freeze({
  DEVICE_PREFIX: '00000200', // 设备→主机（cmd=0x02 DATA）
  HOST_PREFIX: '0100',       // 主机→设备
});

const OPCODE = Object.freeze({
  PROP_REPORT: 0x2037, // 设备属性上报
  PROP_ACK: 0x200b,    // [未定] 设备侧短包（实测 count/TLV 对不上，按原始明文返回）
  PROP_SET: 0x200c,    // 主机写 uint8 属性
  PROP_SET_TIME: 0x200f, // 主机写 uint32 属性（unixtime）
});

const TYPE = Object.freeze({
  0x10: { name: 'uint8', size: 1, read: (b) => b.readUInt8(0) },
  0x20: { name: 'int8', size: 1, read: (b) => b.readInt8(0) }, // 未在抓包中出现，按对称规律推断
  0x30: { name: 'uint16', size: 2, read: (b) => b.readUInt16LE(0) },
  0x40: { name: 'int16', size: 2, read: (b) => b.readInt16LE(0) },
  0x50: { name: 'uint32', size: 4, read: (b) => b.readUInt32LE(0) },
  0x60: { name: 'int32', size: 4, read: (b) => b.readInt32LE(0) },
});

const DEFAULT_TAG_LEN = 4;

function makeError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

/* --------------------------------- 基础工具 --------------------------------- */

function nonceFor(iv4, counter) {
  if (!Buffer.isBuffer(iv4) || iv4.length !== 4) throw makeError('BLE_BAD_IV', 'iv 必须是 4B（derived[32:36] / [36:40]）');
  const nonce = Buffer.alloc(12);
  iv4.copy(nonce, 0);
  nonce.writeUInt32LE(counter >>> 0, 8);
  return nonce;
}

function ccmEncrypt(plain, key, iv4, counter, tagLen = DEFAULT_TAG_LEN) {
  const c = crypto.createCipheriv('aes-128-ccm', key, nonceFor(iv4, counter), { authTagLength: tagLen });
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([ct, c.getAuthTag()]);
}

function ccmDecrypt(ctWithTag, key, iv4, counter, tagLen = DEFAULT_TAG_LEN) {
  if (ctWithTag.length < tagLen) throw makeError('BLE_CCM_SHORT', `密文太短：${ctWithTag.length}B`);
  const ct = ctWithTag.subarray(0, ctWithTag.length - tagLen);
  const tag = ctWithTag.subarray(ctWithTag.length - tagLen);
  const d = crypto.createDecipheriv('aes-128-ccm', key, nonceFor(iv4, counter), { authTagLength: tagLen });
  d.setAuthTag(tag);
  try {
    return Buffer.concat([d.update(ct), d.final()]);
  } catch (e) {
    throw makeError('BLE_CCM_AUTH_FAILED', `CCM tag 校验失败（counter=${counter}）：密钥/iv/counter 任一不对都会这样`, { counter });
  }
}

/* -------------------------------- 明文 TLV -------------------------------- */

const TYPE_ORDER = [0x10, 0x30, 0x50]; // 编码时按数值大小选最窄的

function inferType(value) {
  if (typeof value === 'boolean') return { type: 0x10, data: Buffer.from([value ? 1 : 0]) };
  if (typeof value === 'number' && Number.isInteger(value)) {
    if (value >= 0 && value <= 0xff) return { type: 0x10, data: Buffer.from([value]) };
    if (value >= 0 && value <= 0xffff) {
      const b = Buffer.alloc(2); b.writeUInt16LE(value, 0); return { type: 0x30, data: b };
    }
    if (value >= 0 && value <= 0xffffffff) {
      const b = Buffer.alloc(4); b.writeUInt32LE(value >>> 0, 0); return { type: 0x50, data: b };
    }
    if (value < 0 && value >= -128) return { type: 0x20, data: Buffer.from([value & 0xff]) };
    if (value < 0 && value >= -32768) { const b = Buffer.alloc(2); b.writeInt16LE(value, 0); return { type: 0x40, data: b }; }
    const b = Buffer.alloc(4); b.writeInt32LE(value, 0); return { type: 0x60, data: b };
  }
  if (Buffer.isBuffer(value)) return { type: 0x00, data: value };
  throw makeError('BLE_BAD_VALUE', `不支持的值类型：${typeof value}`);
}

/**
 * 构造一条属性报文（**明文**，还没加密）。
 * @param {object} o
 * @param {number} o.counter      该方向的包计数器（会回写到明文里）
 * @param {Array<{siid:number, piid:number, value:any, flag?:number, type?:number, raw?:Buffer}>} o.items
 * @param {number} [o.opcode=OPCODE.PROP_SET]
 * @param {number} [o.flag=0]     主机侧实测为 0；设备侧上报实测为 0x04
 * @returns {Buffer}
 */
function encodePropsFrame({ counter, items, flag = 0, opcode = null }) {
  if (!Array.isArray(items) || items.length === 0) throw makeError('BLE_BAD_ITEMS', 'items 不能为空');
  const parts = [];
  for (const it of items) {
    const { siid, piid } = it;
    if (!Number.isInteger(siid) || !Number.isInteger(piid)) throw makeError('BLE_BAD_ITEMS', `siid/piid 必须是整数：${JSON.stringify(it)}`);
    let type;
    let data;
    if (it.raw) { type = it.type ?? 0x00; data = it.raw; } else { const inf = inferType(it.value); type = it.type ?? inf.type; data = inf.data; }
    parts.push(Buffer.from([siid & 0xff, piid & 0xff, (it.flag ?? 0) & 0xff, data.length & 0xff, type & 0xff]), data);
  }
  const body = Buffer.concat(parts);
  const total = 6 + body.length;
  if (total > 0xff) throw makeError('BLE_FRAME_TOO_LONG', `明文 ${total}B 超过 1 字节长度域上限`);
  const head = Buffer.alloc(6);
  // byte0 = 明文总长度（抓包实证：0x0c/0x11/0x37 分别等于 12/17/55 字节明文），byte1 = 0x20 固定
  head.writeUInt8(total & 0xff, 0);
  head.writeUInt8(0x20, 1);
  head.writeUInt16LE(counter >>> 0, 2);
  head.writeUInt8(flag & 0xff, 4);
  head.writeUInt8(items.length & 0xff, 5);
  return Buffer.concat([head, body]);
}

/**
 * 单条属性写。支持两种签名（按参数个数区分，避免歧义）：
 *   encodeProperty(piid, value, opts?)        ← t24 契约；siid 固定 4（本设备只有 siid=4 有可写属性）
 *   encodeProperty(siid, piid, value, opts?)  ← 兼容 t21 的调用
 * 实测帧形状：`0c 20 | ctr | 00 | 01 | 04 <siid>...`
 */
function encodeProperty(...args) {
  let siid = 4;
  let piid;
  let value;
  let opts;
  const legacy = args.length === 4 || (args.length === 3 && typeof args[2] === 'number');
  if (legacy) [siid, piid, value] = args, opts = args[3] || {};
  else { [piid, value] = args; opts = args[2] || {}; }
  if (!Number.isInteger(siid) || !Number.isInteger(piid)) throw makeError('BLE_BAD_ITEMS', `siid/piid 必须是整数：siid=${siid} piid=${piid}`);
  return encodePropsFrame({
    counter: opts.counter ?? 0,
    flag: opts.flag ?? 0,
    items: [{ siid, piid, value, flag: opts.itemFlag ?? 0, type: opts.type, raw: opts.raw }],
  });
}

/**
 * 从明文里取出属性记录数组（t24 契约）。未知 piid / 未知 type 都保留 raw，不丢字节。
 * @returns {Array<{siid:number, piid:number, type:number, typeName:string, len:number, value:number|string|null, raw:string}>}
 */
function decodeRecords(plain) {
  const parsed = parsePlain(Buffer.isBuffer(plain) ? plain : Buffer.from(plain, 'hex'));
  return parsed.props.map((p) => ({
    siid: p.siid,
    piid: p.piid,
    type: p.type,
    typeName: p.typeName,
    len: p.len,
    value: p.value,
    raw: p.raw,
  }));
}

/**
 * 解析明文。严格模式：count 必须与解析出的 TLV 数一致且**吃掉全部字节**，否则 `complete=false`
 * （实测设备有 0x200b 这类短包，形状对不上；这时只给 opcode/counter/rawPlain，不编造属性）。
 */
function parsePlain(plain) {
  if (!Buffer.isBuffer(plain)) plain = Buffer.from(plain);
  if (plain.length < 6) {
    return { opcode: null, counter: null, flag: null, count: null, props: [], complete: false, rawPlain: plain.toString('hex') };
  }
  const len = plain.readUInt8(0);          // 明文总长度（抓包实证）
  const msgType = plain.readUInt8(1);      // 0x20 = 属性列表
  const opcode = plain.readUInt16LE(0);    // 兼容旧字段：(msgType<<8)|len
  const counter = plain.readUInt16LE(2);
  const flag = plain.readUInt8(4);
  const count = plain.readUInt8(5);
  const props = [];
  let off = 6;
  let complete = true;
  for (let i = 0; i < count; i++) {
    if (off + 5 > plain.length) { complete = false; break; }
    const siid = plain.readUInt8(off);
    const piid = plain.readUInt8(off + 1);
    const pflag = plain.readUInt8(off + 2);
    const len = plain.readUInt8(off + 3);
    const type = plain.readUInt8(off + 4);
    off += 5;
    if (off + len > plain.length) { complete = false; break; }
    const raw = plain.subarray(off, off + len);
    off += len;
    const t = TYPE[type];
    let value;
    if (t && t.size === len) value = t.read(raw);
    else value = null; // 未知类型/长度不符：保留 raw，不猜
    // len=0 且 type=0 不是任何真实属性 → 这一帧的形状不对（实测 0x200b 短包就是这样），不塞进 props
    if (len === 0 && type === 0) { complete = false; continue; }
    props.push({ siid, piid, flag: pflag, len, type, typeName: t ? t.name : `type0x${type.toString(16)}`, value, raw: raw.toString('hex') });
  }
  if (off !== plain.length) complete = false;
  if (len !== plain.length) complete = false; // 长度域与实际不符也算形状不完整
  // 内容指纹：**只算记录区**（跳过 len/type/counter/siid/count 这 6 字节）。
  // 头部 counter 会变（抓包实证 474 → 3），把它算进去会让「同一份状态」的 hash 不同，STALE 判据失效。
  const contentHash = crypto.createHash('sha1').update(plain.subarray(6)).digest('hex');
  return { len, msgType, opcode, counter, flag, count, props, complete, contentHash, rawPlain: plain.toString('hex') };
}

/* --------------------------------- 外层封装 --------------------------------- */

function splitOuter(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  const hex = buf.toString('hex');
  if (hex.startsWith(OUTER.DEVICE_PREFIX) && buf.length >= 6 + DEFAULT_TAG_LEN) {
    return { direction: 'device->host', prefix: OUTER.DEVICE_PREFIX, counter: buf.readUInt16LE(4), body: buf.subarray(6) };
  }
  if (hex.startsWith(OUTER.HOST_PREFIX) && buf.length >= 4 + DEFAULT_TAG_LEN) {
    return { direction: 'host->device', prefix: OUTER.HOST_PREFIX, counter: buf.readUInt16LE(2), body: buf.subarray(4) };
  }
  throw makeError('BLE_BAD_FRAME', `不认识的外层封装（前 4B=${hex.slice(0, 8)}）；本设备没有 55 AB 魔数，55 AB 只在明文层`);
}

function buildOuter(direction, counter, ctWithTag) {
  if (direction === 'device->host') {
    const h = Buffer.alloc(6);
    Buffer.from(OUTER.DEVICE_PREFIX, 'hex').copy(h, 0); // 字面量 00 00 02 00（不要用混端序拼）
    h.writeUInt16LE(counter >>> 0, 4);
    return Buffer.concat([h, ctWithTag]);
  }
  if (direction === 'host->device') {
    const h = Buffer.alloc(4);
    Buffer.from(OUTER.HOST_PREFIX, 'hex').copy(h, 0); // 01 00
    h.writeUInt16LE(counter >>> 0, 2);
    return Buffer.concat([h, ctWithTag]);
  }
  throw makeError('BLE_BAD_DIRECTION', `direction 只能是 device->host / host->device，收到 ${direction}`);
}

/* ---------------------------------- 会话 ---------------------------------- */

/**
 * 方向键 + 计数器管理。
 *
 * ⚠ 两个计数器**不是一回事**（抓包实证）：
 *   - **CCM 计数器**：外层头里的那个（设备帧 0..N、主机帧 0..N 各自独立），进 nonce。
 *   - **明文计数器**：明文第 2-3 字节，是应用层序号。实测主机帧 outer=0,1,2 时明文里是 2,3,4 ——
 *     即两者可相差一个固定偏移，**必须分开维护**，不能拿一个当另一个用。
 * @param {object} keys {devKey, appKey, devIv, appIv}
 */
function createSession(keys, { txCcmCounter = 0, txPlainCounter = 0, rxCcmCounter = 0 } = {}) {
  const s = {
    keys,
    txCcmCounter,
    txPlainCounter,
    rxCcmCounter,
    /** 编码一条属性写（明文 + 加密 + 外层），返回可直接 write 到业务通道的 Buffer */
    encodeProperty(siid, piid, value, opts = {}) {
      const ccm = opts.ccmCounter ?? s.txCcmCounter;
      const plainCtr = opts.plainCounter ?? opts.counter ?? s.txPlainCounter;
      const plain = encodeProperty(siid, piid, value, { ...opts, counter: plainCtr });
      const ct = ccmEncrypt(plain, keys.appKey, keys.appIv, ccm);
      return buildOuter('host->device', ccm, ct);
    },
    /** 解一条设备通知；CCM 计数器默认取外层头（就是这么设计的，别自己数） */
    decodeNotify(buf, opts = {}) {
      const outer = splitOuter(buf);
      const ccm = opts.counter ?? outer.counter;
      const key = outer.direction === 'device->host' ? keys.devKey : keys.appKey;
      const iv = outer.direction === 'device->host' ? keys.devIv : keys.appIv;
      const plain = ccmDecrypt(outer.body, key, iv, ccm);
      const parsed = parsePlain(plain);
      // 注意：parsed.counter 是**明文里的应用层序号**，ccmCounter 才是进 nonce 的那个
      return { direction: outer.direction, ccmCounter: ccm, ...parsed };
    },
    bumpTx() { s.txCcmCounter += 1; s.txPlainCounter += 1; return s.txCcmCounter; },
    bumpRx() { s.rxCcmCounter += 1; return s.rxCcmCounter; },
  };
  return s;
}

/* --------------------------------- 便捷函数 --------------------------------- */

/** 设备→主机通知解密（默认用 devKey/devIv，counter 取外层头） */
function decodeNotify(buf, { devKey, devIv, key = null, iv = null, counter = null } = {}) {
  const outer = splitOuter(buf);
  const useKey = key || devKey;
  const useIv = iv || devIv;
  if (!useKey || !useIv) throw makeError('BLE_BAD_KEYS', 'decodeNotify 需要 devKey/devIv（或显式 key/iv）');
  const ctr = counter === null ? outer.counter : counter;
  const plain = ccmDecrypt(outer.body, useKey, useIv, ctr);
  return { direction: outer.direction, ccmCounter: ctr, ...parsePlain(plain) };
}

/** 主机→设备属性写（含加密与外层）。ccmCounter 进 nonce，plainCounter 进明文第 2-3 字节，两者独立。 */
function encodePropertyFrame(siid, piid, value, { appKey, appIv, ccmCounter, plainCounter, ...opts } = {}) {
  if (!appKey || !appIv) throw makeError('BLE_BAD_KEYS', 'encodePropertyFrame 需要 appKey/appIv');
  if (!Number.isInteger(ccmCounter)) throw makeError('BLE_BAD_COUNTER', 'ccmCounter 必须是整数（会话内自增，进 nonce）');
  if (!Number.isInteger(plainCounter)) throw makeError('BLE_BAD_COUNTER', 'plainCounter 必须是整数（明文里的应用层序号）');
  const plain = encodeProperty(siid, piid, value, { ...opts, counter: plainCounter });
  const ct = ccmEncrypt(plain, appKey, appIv, ccmCounter);
  return buildOuter('host->device', ccmCounter, ct);
}

module.exports = {
  OUTER,
  OPCODE,
  TYPE,
  DEFAULT_TAG_LEN,
  nonceFor,
  ccmEncrypt,
  ccmDecrypt,
  encodePropsFrame,
  encodeProperty,
  decodeRecords,
  encodePropertyFrame,
  parsePlain,
  splitOuter,
  buildOuter,
  createSession,
  decodeNotify,
  inferType,
  makeError,
};
