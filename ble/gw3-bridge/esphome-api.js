'use strict';
/**
 * esphome-api.js —— ESPHome native API（明文 protobuf over TCP 6053）的最小客户端
 *
 * 只实现 gw3-bridge 需要的子集：
 *   HelloRequest/Response(1/2)、AuthenticationRequest/Response(3/4)、DisconnectRequest/Response(5/6)、
 *   PingRequest/Response(7/8)、DeviceInfoRequest/Response(9/10)、
 *   Subscribe/Unsubscribe BLE advertisements(66/87) + AdvertisementResponse(67) + RawAdvertisements(93)、
 *   BluetoothDeviceRequest/Response(68/69)、
 *   GATT GetServices(70/71/72)、Read(73/74)、Write(75/83)、Notify(78/84/79)、Error(82)。
 *
 * 消息号与字段号来自 esphome/esphome `components/api/api.proto`（参考副本见同目录 `_ref-api.proto`）。
 * 帧格式：`0x00`（明文）+ varint(bodyLen) + varint(msgType) + protobuf payload。
 * `0x01` 前缀 = Noise 加密（本客户端不支持，会给出明确错误）。
 */

const net = require('net');
const { EventEmitter } = require('events');

const MSG = Object.freeze({
  HELLO_REQUEST: 1,
  HELLO_RESPONSE: 2,
  AUTHENTICATION_REQUEST: 3,
  AUTHENTICATION_RESPONSE: 4,
  DISCONNECT_REQUEST: 5,
  DISCONNECT_RESPONSE: 6,
  PING_REQUEST: 7,
  PING_RESPONSE: 8,
  DEVICE_INFO_REQUEST: 9,
  DEVICE_INFO_RESPONSE: 10,
  SUBSCRIBE_BLUETOOTH_LE_ADVERTISEMENTS_REQUEST: 66,
  BLUETOOTH_LE_ADVERTISEMENT_RESPONSE: 67,
  BLUETOOTH_DEVICE_REQUEST: 68,
  BLUETOOTH_DEVICE_CONNECTION_RESPONSE: 69,
  BLUETOOTH_GATT_GET_SERVICES_REQUEST: 70,
  BLUETOOTH_GATT_GET_SERVICES_RESPONSE: 71,
  BLUETOOTH_GATT_GET_SERVICES_DONE_RESPONSE: 72,
  BLUETOOTH_GATT_READ_REQUEST: 73,
  BLUETOOTH_GATT_READ_RESPONSE: 74,
  BLUETOOTH_GATT_WRITE_REQUEST: 75,
  BLUETOOTH_GATT_NOTIFY_REQUEST: 78,
  BLUETOOTH_GATT_NOTIFY_DATA_RESPONSE: 79,
  BLUETOOTH_GATT_ERROR_RESPONSE: 82,
  BLUETOOTH_GATT_WRITE_RESPONSE: 83,
  BLUETOOTH_GATT_NOTIFY_RESPONSE: 84,
  UNSUBSCRIBE_BLUETOOTH_LE_ADVERTISEMENTS_REQUEST: 87,
  SUBSCRIBE_BLUETOOTH_CONNECTIONS_FREE_REQUEST: 80,
  BLUETOOTH_CONNECTIONS_FREE_RESPONSE: 81,
  BLUETOOTH_RAW_ADVERTISEMENTS_RESPONSE: 93,
});

const CHAR_PROP = Object.freeze({
  BROADCAST: 0x01,
  READ: 0x02,
  WRITE_NO_RSP: 0x04,
  WRITE: 0x08,
  NOTIFY: 0x10,
  INDICATE: 0x20,
  AUTH: 0x40,
  EXT_PROP: 0x80,
});

/** BluetoothDeviceRequestType 枚举（api.proto） */
const DEVICE_REQ = Object.freeze({
  CONNECT_LEGACY: 0, // 已弃用，V1 移除
  DISCONNECT: 1,
  PAIR: 2,
  UNPAIR: 3,
  CONNECT_V3_WITH_CACHE: 4,
  CONNECT_V3_WITHOUT_CACHE: 5,
  CLEAR_CACHE: 6,
});

function makeError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

/* ------------------------------------------------------------------ *
 *  varint / 帧
 * ------------------------------------------------------------------ */

function encodeVarint(value) {
  let v = typeof value === 'bigint' ? value : BigInt(value);
  if (v < 0n) v = BigInt.asUintN(64, v);
  const out = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
}

function decodeVarint(buf, offset = 0) {
  let result = 0n;
  let shift = 0n;
  let i = offset;
  while (i < buf.length) {
    const b = buf[i++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [result, i];
    shift += 7n;
    if (shift > 70n) throw makeError('ESPHOME_VARINT_TOO_LONG', 'varint 过长');
  }
  throw new RangeError('truncated varint');
}

/**
 * 帧格式（**与网关 gw3-btproxy 1.1.1 的 Go 实现一致**，见 gateway/btproxy/proto.go frame()）：
 *   0x00 | varint(len(payload)) | varint(msgType) | payload
 * ★ 注意：length **只算 payload，不含 type**（我们最初按"含 type"写，网关完全不回包 —— 实测踩过）
 */
function encodeFrame(type, payload = Buffer.alloc(0)) {
  return Buffer.concat([Buffer.from([0x00]), encodeVarint(payload.length), encodeVarint(type), payload]);
}

/**
 * 从缓冲区解出一帧（不够一帧返回 null）。
 * @returns {{type:number, payload:Buffer, next:number}|null}
 */
function decodeFrame(buf) {
  if (buf.length < 2) return null;
  if (buf[0] === 0x01) {
    throw makeError('ESPHOME_ENCRYPTED', 'ESPHome API 响应以 0x01 开头：网关启用了 Noise 加密，本客户端只支持明文');
  }
  if (buf[0] !== 0x00) throw makeError('ESPHOME_BAD_PREFIX', `ESPHome API 帧前缀不是 0x00（收到 0x${buf[0].toString(16)}）`);
  let len;
  let n;
  try {
    [len, n] = decodeVarint(buf, 1);
  } catch (_) {
    return null; // 头部还没收全
  }
  if (len > 4n * 1024n * 1024n) throw makeError('ESPHOME_BAD_FRAME', `帧长度异常：${len}`);
  // 类型 varint 在长度之后、payload 之前（长度不含 type）
  let type;
  let m;
  try {
    [type, m] = decodeVarint(buf, n);
  } catch (_) {
    return null; // type 还没收全
  }
  const total = m + Number(len);
  if (buf.length < total) return null;
  return { type: Number(type), payload: buf.subarray(m, total), next: total };
}

/* ------------------------------------------------------------------ *
 *  protobuf 迷你编解码
 * ------------------------------------------------------------------ */

function pbFieldVarint(field, value) {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}
function pbFieldBytes(field, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(b.length), b]);
}
function pbFieldString(field, s) {
  return pbFieldBytes(field, Buffer.from(String(s), 'utf8'));
}
function pbFieldBool(field, v) {
  return pbFieldVarint(field, v ? 1 : 0);
}

/** @returns {Array<{field:number, wire:number, value:BigInt|Buffer}>} */
function pbDecode(buf) {
  const fields = [];
  let i = 0;
  while (i < buf.length) {
    const [tag, ni] = decodeVarint(buf, i);
    i = ni;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 0) {
      const [v, n2] = decodeVarint(buf, i);
      i = n2;
      fields.push({ field, wire, value: v });
    } else if (wire === 2) {
      const [len, n2] = decodeVarint(buf, i);
      i = n2;
      const end = i + Number(len);
      if (end > buf.length) throw makeError('ESPHOME_PROTO_TRUNCATED', `protobuf 字段 ${field} 越界`);
      fields.push({ field, wire, value: buf.subarray(i, end) });
      i = end;
    } else if (wire === 1) {
      fields.push({ field, wire, value: buf.subarray(i, i + 8) });
      i += 8;
    } else if (wire === 5) {
      fields.push({ field, wire, value: buf.subarray(i, i + 4) });
      i += 4;
    } else {
      throw makeError('ESPHOME_PROTO_WIRE', `不支持的 protobuf wire type ${wire}（field ${field}）`);
    }
  }
  return fields;
}

const first = (fields, num) => fields.find((f) => f.field === num);
/** 返回该字段的**值**列表（length-delimited → Buffer，varint → BigInt） */
const all = (fields, num) => fields.filter((f) => f.field === num).map((f) => f.value);

/** repeated uint64 的取值：未打包（wire0 多次）或打包（wire2 里连续 varint）都支持 */
function allVarints(fields, num) {
  const out = [];
  for (const f of fields) {
    if (f.field !== num) continue;
    if (f.wire === 0) out.push(f.value);
    else if (f.wire === 2) {
      let i = 0;
      const buf = f.value;
      while (i < buf.length) {
        const [v, n] = decodeVarint(buf, i);
        out.push(v);
        i = n;
      }
    }
  }
  return out;
}

/**
 * 从 uuid[high, low]（ESPHome 编码顺序：先 high 后 low，见 aioesphomeapi _join_split_uuid）推 16-bit 短 UUID。
 * 只对标准 base UUID（xxxx-0000-1000-8000-00805f9b34fb）成立。
 */
function shortUuidFromSplit(values) {
  if (!values.length) return undefined;
  const high = values[0] ?? 0n;
  const low = values[1] ?? 0n;
  const lowBase = 0x800000805f9b34fbn;
  const highLow32 = Number(high & 0xffffffffn);
  if (low !== lowBase || highLow32 !== 0x00001000) return undefined; // 非 base UUID
  // 16-bit / 32-bit 都返回（aioesphomeapi: f"{short_uuid:08x}-0000-1000-8000-00805f9b34fb"）
  return Number((high >> 32n) & 0xffffffffn);
}
const varintOf = (fields, num) => {
  const f = first(fields, num);
  return f === undefined || f.wire !== 0 ? undefined : f.value;
};
const intOf = (fields, num) => {
  const v = varintOf(fields, num);
  return v === undefined ? undefined : Number(v);
};
/** int32 / sint32 可能是负数（10 字节 varint） */
const sIntOf = (fields, num) => {
  const v = varintOf(fields, num);
  if (v === undefined) return undefined;
  return Number(BigInt.asIntN(32, v));
};
const boolOf = (fields, num) => {
  const v = varintOf(fields, num);
  return v === undefined ? false : v !== 0n;
};
const bytesOf = (fields, num) => {
  const f = first(fields, num);
  return f === undefined || f.wire !== 2 ? undefined : f.value;
};
const strOf = (fields, num) => {
  const b = bytesOf(fields, num);
  return b === undefined ? undefined : b.toString('utf8');
};

/** sint32 zigzag 解码（rssi 用） */
const zigzagDecode = (v) => Number((v >> 1n) ^ -(v & 1n));

/* ------------------------------------------------------------------ *
 *  MAC <-> uint64
 * ------------------------------------------------------------------ */

function macToInt(mac) {
  const hex = String(mac).replace(/[^0-9a-fA-F]/g, '');
  if (hex.length !== 12) throw makeError('ESPHOME_BAD_MAC', `MAC 格式不对：${mac}`);
  return BigInt(`0x${hex}`);
}

function intToMac(value) {
  let h = BigInt(value).toString(16).toUpperCase().padStart(12, '0');
  return h.match(/../g).join(':');
}

/* ------------------------------------------------------------------ *
 *  GATT 服务解析
 * ------------------------------------------------------------------ */

function parseCharacteristic(buf) {
  const f = pbDecode(buf);
  const split = allVarints(f, 1);
  const out = {
    shortUuid: intOf(f, 5) ?? shortUuidFromSplit(split),
    uuid: split.map((x) => x.toString(16)),
    handle: intOf(f, 2) ?? 0,
    properties: intOf(f, 3) ?? 0,
    descriptors: [],
  };
  for (const d of all(f, 4)) {
    const df = pbDecode(d);
    out.descriptors.push({ shortUuid: intOf(df, 3), handle: intOf(df, 2) ?? 0 });
  }
  return out;
}

function parseService(buf) {
  const f = pbDecode(buf);
  const split = allVarints(f, 1);
  const out = { shortUuid: intOf(f, 4) ?? shortUuidFromSplit(split), uuid: split.map((x) => x.toString(16)), handle: intOf(f, 2) ?? 0, characteristics: [] };
  for (const c of all(f, 3)) out.characteristics.push(parseCharacteristic(c));
  return out;
}

/* ------------------------------------------------------------------ *
 *  pending 小工具
 * ------------------------------------------------------------------ */

function mkPending(timeoutMs, code, message) {
  let resolveFn;
  let rejectFn;
  const promise = new Promise((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  let timer = null;
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      rejectFn(makeError(code, message));
    }, timeoutMs);
  }
  const settle = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return {
    promise,
    resolve: (v) => {
      settle();
      resolveFn(v);
    },
    reject: (e) => {
      settle();
      rejectFn(e);
    },
  };
}

function gattError(handle, code, kind) {
  const hex = `0x${Number(handle).toString(16).padStart(4, '0')}`;
  return makeError('ESPHOME_GATT_ERROR', `ESPHome GATT error handle=${hex} code=${code}`, {
    handle,
    kind,
    gattError: code,
    attCode: typeof code === 'number' ? code : null,
  });
}

/* ------------------------------------------------------------------ *
 *  Client
 * ------------------------------------------------------------------ */

class EsphomeClient extends EventEmitter {
  constructor({ host = '192.168.3.34', port = 6053, log = () => {} } = {}) {
    super();
    this.host = host;
    this.port = Number(port);
    this.log = log;
    this.hello = null;
    this.deviceInfo = null;
    this.connection = null;
    this._sock = null;
    this._buf = Buffer.alloc(0);
    this._closed = false;
    this._pending = {
      hello: null,
      auth: null,
      deviceInfo: null,
      connect: null,
      services: null,
      read: new Map(),
      write: new Map(),
      notify: new Map(),
      connectionsFree: null,
    };
  }

  /* ---------- 底层收发 ---------- */

  _send(type, payload = Buffer.alloc(0)) {
    if (!this._sock || this._closed) throw makeError('ESPHOME_CLOSED', 'ESPHome 连接已关闭');
    this._sock.write(encodeFrame(type, payload));
  }

  _onData(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    for (;;) {
      let frame;
      try {
        frame = decodeFrame(this._buf);
      } catch (e) {
        this.log(`decode error: ${e.message}`);
        this._failAll(e);
        try {
          this._sock.destroy();
        } catch (_) { /* ignore */ }
        return;
      }
      if (!frame) break;
      this._buf = this._buf.subarray(frame.next);
      try {
        this._handle(frame.type, frame.payload);
      } catch (e) {
        this.log(`handle error type=${frame.type}: ${e.message}`);
      }
    }
  }

  _failAll(e) {
    const p = this._pending;
    for (const k of ['hello', 'auth', 'deviceInfo', 'connect', 'services', 'connectionsFree']) {
      if (p[k]) {
        const x = p[k];
        p[k] = null;
        x.reject(e);
      }
    }
    for (const k of ['read', 'write', 'notify']) {
      for (const [, x] of p[k]) x.reject(e);
      p[k].clear();
    }
  }

  /* ---------- 连接 / 握手 ---------- */

  async open({ timeoutMs = 6000, helloTimeoutMs = 5000 } = {}) {
    await new Promise((resolve, reject) => {
      const sock = net.connect({ host: this.host, port: this.port });
      this._sock = sock;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        sock.destroy();
        reject(makeError('ESPHOME_TCP_TIMEOUT', `TCP 连接 ${this.host}:${this.port} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      sock.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      sock.once('error', (e) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(makeError('ESPHOME_TCP_ERROR', `TCP 连接失败：${e.message}`));
        } else {
          this.log(`socket error: ${e.message}`);
        }
      });
      sock.on('data', (d) => this._onData(d));
      sock.on('close', () => {
        this._closed = true;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(makeError('ESPHOME_TCP_ERROR', 'ESPHome 连接在就绪前被关闭（可能启用了 API 加密/端口不对）'));
        }
        this._failAll(makeError('ESPHOME_DISCONNECTED', 'ESPHome TCP 连接关闭'));
        this.emit('closed');
      });
    });

    const p = mkPending(
      helloTimeoutMs,
      'ESPHOME_HELLO_TIMEOUT',
      `等 HELLO_RESPONSE 超时（${helloTimeoutMs}ms）。可能原因：① 网关启用了 API 加密（Noise）/端口不是 ESPHome native API ② btproxy 挂住 —— 上一个 GATT 客户端没发 disconnect 就退 TCP 会让它卡死（现象：TCP 能连但 0 字节回包）→ 在网关上重启 btproxy（sh /data/gw3-btproxy.sh off; sleep 3; on）`,
    );
    this._pending.hello = p;
    try {
      this._send(
        MSG.HELLO_REQUEST,
        Buffer.concat([pbFieldString(1, 'gw3-bridge/1.0'), pbFieldVarint(2, 1), pbFieldVarint(3, 20)]),
      );
      this.hello = await p.promise;
    } finally {
      this._pending.hello = null;
    }
    return this.hello;
  }

  async authenticate(password, { timeoutMs = 3000 } = {}) {
    const p = mkPending(timeoutMs, 'ESPHOME_AUTH_TIMEOUT', '等 AUTHENTICATION_RESPONSE 超时');
    this._pending.auth = p;
    try {
      this._send(MSG.AUTHENTICATION_REQUEST, password ? pbFieldString(1, password) : Buffer.alloc(0));
      const r = await p.promise;
      if (r.invalidPassword) throw makeError('ESPHOME_AUTH_FAILED', 'ESPHome API 密码不正确（invalid_password=true）');
      return true;
    } finally {
      this._pending.auth = null;
    }
  }

  async getDeviceInfo({ timeoutMs = 1500 } = {}) {
    const p = mkPending(timeoutMs, 'ESPHOME_DEVICEINFO_TIMEOUT', '等 DEVICE_INFO_RESPONSE 超时');
    this._pending.deviceInfo = p;
    try {
      this._send(MSG.DEVICE_INFO_REQUEST, Buffer.alloc(0));
      this.deviceInfo = await p.promise;
    } finally {
      this._pending.deviceInfo = null;
    }
    return this.deviceInfo;
  }

  /* ---------- 广播 ---------- */

  subscribeAdvertisements(flags = 0) {
    this._send(MSG.SUBSCRIBE_BLUETOOTH_LE_ADVERTISEMENTS_REQUEST, pbFieldVarint(1, flags));
  }

  unsubscribeAdvertisements() {
    this._send(MSG.UNSUBSCRIBE_BLUETOOTH_LE_ADVERTISEMENTS_REQUEST, Buffer.alloc(0));
  }

  /* ---------- 蓝牙连接 / GATT ---------- */

  /**
   * ESPHome 的 connect 请求**必须**带 has_address_type=true（见 btproxy.cpp：缺了直接 answer_device_disconnected）。
   */
  async connectDevice({ address, addressType = 0, requestType = DEVICE_REQ.CONNECT_V3_WITH_CACHE, timeoutMs = 9000 } = {}) {
    const addr = BigInt(address);
    const p = mkPending(timeoutMs, 'ESPHOME_CONNECT_TIMEOUT', `等 BLUETOOTH_DEVICE_CONNECTION_RESPONSE 超时（${timeoutMs}ms）`);
    p.address = addr;
    this._pending.connect = p;
    try {
      this._send(
        MSG.BLUETOOTH_DEVICE_REQUEST,
        Buffer.concat([
          pbFieldVarint(1, addr),
          pbFieldVarint(2, requestType),
          pbFieldBool(3, true), // has_address_type
          pbFieldVarint(4, addressType),
        ]),
      );
      const r = await p.promise;
      return r;
    } finally {
      if (this._pending.connect === p) this._pending.connect = null;
    }
  }

  async disconnectDevice(address, { timeoutMs = 1500 } = {}) {
    const addr = BigInt(address);
    const p = mkPending(timeoutMs, 'ESPHOME_DISCONNECT_TIMEOUT', '等 disconnect 响应超时');
    p.address = addr;
    this._pending.connect = p;
    try {
      this._send(MSG.BLUETOOTH_DEVICE_REQUEST, Buffer.concat([pbFieldVarint(1, addr), pbFieldVarint(2, DEVICE_REQ.DISCONNECT)]));
      const r = await p.promise;
      return r;
    } finally {
      if (this._pending.connect === p) this._pending.connect = null;
    }
  }

  async getServices(address, { timeoutMs = 8000 } = {}) {
    const addr = BigInt(address);
    const p = mkPending(timeoutMs, 'ESPHOME_SERVICES_TIMEOUT', `等 GATT 服务发现超时（${timeoutMs}ms）`);
    p.address = addr;
    p.services = [];
    this._pending.services = p;
    try {
      this._send(MSG.BLUETOOTH_GATT_GET_SERVICES_REQUEST, pbFieldVarint(1, addr));
      return await p.promise;
    } finally {
      if (this._pending.services === p) this._pending.services = null;
    }
  }

  async read(address, handle, { timeoutMs = 3000 } = {}) {
    const addr = BigInt(address);
    const p = mkPending(timeoutMs, 'ESPHOME_READ_TIMEOUT', `等 GATT read 响应超时（handle=0x${Number(handle).toString(16)}）`);
    p.handle = Number(handle);
    this._pending.read.set(Number(handle), p);
    try {
      this._send(
        MSG.BLUETOOTH_GATT_READ_REQUEST,
        Buffer.concat([pbFieldVarint(1, addr), pbFieldVarint(2, Number(handle))]),
      );
      return await p.promise;
    } finally {
      if (this._pending.read.get(Number(handle)) === p) this._pending.read.delete(Number(handle));
    }
  }

  /**
   * GATT 写。response=false（WRITE_WITHOUT_RESPONSE）时**不等 83 回应** ——
   * btproxy 在 WWR 下不会回 GATTWriteResponse（ble-probe 实测）；原先一律等 timeoutMs 再"按已发出处理"，
   * 每次白等 1.4s，19 步握手把设备 3–32s 的连接窗口耗光。response=true 才等 83/82。
   */
  async write(address, handle, data, { response = false, timeoutMs = 2500 } = {}) {
    const addr = BigInt(address);
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const parts = [pbFieldVarint(1, addr), pbFieldVarint(2, Number(handle))];
    if (response) parts.push(pbFieldBool(3, true));
    parts.push(pbFieldBytes(4, buf));
    if (!response) {
      this._send(MSG.BLUETOOTH_GATT_WRITE_REQUEST, Buffer.concat(parts));
      return { handle: Number(handle), noResponse: true };
    }
    const p = mkPending(timeoutMs, 'ESPHOME_WRITE_TIMEOUT', `等 GATT write 响应超时（handle=0x${Number(handle).toString(16)}）`);
    p.handle = Number(handle);
    this._pending.write.set(Number(handle), p);
    try {
      this._send(MSG.BLUETOOTH_GATT_WRITE_REQUEST, Buffer.concat(parts));
      return await p.promise;
    } finally {
      if (this._pending.write.get(Number(handle)) === p) this._pending.write.delete(Number(handle));
    }
  }
  async notify(address, handle, enable, { timeoutMs = 3000 } = {}) {
    const addr = BigInt(address);
    const p = mkPending(timeoutMs, 'ESPHOME_NOTIFY_TIMEOUT', `等 GATT notify 响应超时（handle=0x${Number(handle).toString(16)}）`);
    p.handle = Number(handle);
    this._pending.notify.set(Number(handle), p);
    try {
      this._send(
        MSG.BLUETOOTH_GATT_NOTIFY_REQUEST,
        Buffer.concat([pbFieldVarint(1, addr), pbFieldVarint(2, Number(handle)), pbFieldBool(3, enable)]),
      );
      return await p.promise;
    } finally {
      if (this._pending.notify.get(Number(handle)) === p) this._pending.notify.delete(Number(handle));
    }
  }

  /**
   * 查询网关 bluetooth_proxy 的连接槽：free / limit / allocated（消息 80 → 81）。
   * 用来判断是不是有一条卡住的 BLE 连接占着槽（0x208 连接超时的常见伴随现象）。
   * @returns {Promise<{free:number, limit:number, allocated:bigint[]}>}
   */
  async getConnectionsFree({ timeoutMs = 1500 } = {}) {
    const pend = mkPending(timeoutMs, 'ESPHOME_CONNECTIONS_FREE_TIMEOUT', '等 BLUETOOTH_CONNECTIONS_FREE_RESPONSE 超时');
    this._pending.connectionsFree = pend;
    try {
      this._send(MSG.SUBSCRIBE_BLUETOOTH_CONNECTIONS_FREE_REQUEST, Buffer.alloc(0));
      return await pend.promise;
    } finally {
      if (this._pending.connectionsFree === pend) this._pending.connectionsFree = null;
    }
  }

  close() {
    this._closed = true;
    try {
      if (this._sock) this._sock.destroy();
    } catch (_) { /* ignore */ }
    this._failAll(makeError('ESPHOME_DISCONNECTED', '客户端已关闭'));
  }

  /**
   * 优雅关闭（**任何退出路径都该走这里**）：
   *   1) 发 ESPHome DisconnectRequest(5)（可选；对端会回 DisconnectResponse 并关闭）
   *   2) socket.end() 发 FIN，最多等 timeoutMs 让对端收尾
   *   3) destroy
   * 为什么重要：btproxy 1.1.1 有「一条连接挂住没优雅断开 → 之后所有新连接的 HELLO 都被饿死」的行为（实测两次）。
   */
  gracefulClose({ timeoutMs = 1500 } = {}) {
    return new Promise((resolve) => {
      const sock = this._sock;
      if (!sock || sock.destroyed || this._closed) {
        this._closed = true;
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          sock.end();
        } catch (_) { /* ignore */ }
        setTimeout(() => {
          try {
            sock.destroy();
          } catch (_) { /* ignore */ }
          this._closed = true;
          resolve();
        }, 250);
      };
      const timer = setTimeout(finish, timeoutMs);
      sock.once('close', finish);
      this.once('disconnectResponse', finish);
      try {
        this.sendRaw(MSG.DISCONNECT_REQUEST, Buffer.alloc(0));
      } catch (_) {
        finish();
      }
    });
  }

  /** 直接按原始帧发送（gracefulClose 用：即使 socket 已标 closed 也能试一次） */
  sendRaw(type, payload = Buffer.alloc(0)) {
    if (!this._sock || this._sock.destroyed) throw makeError('ESPHOME_CLOSED', 'socket 已销毁');
    this._sock.write(encodeFrame(type, payload));
  }

  /* ---------- 消息分发 ---------- */

  _handle(type, payload) {
    switch (type) {
      case MSG.HELLO_RESPONSE: {
        const f = pbDecode(payload);
        const r = {
          major: intOf(f, 1) ?? 0,
          minor: intOf(f, 2) ?? 0,
          serverInfo: strOf(f, 3) ?? '',
          name: strOf(f, 4) ?? '',
          keepaliveInterval: intOf(f, 5) ?? 0,
        };
        if (this._pending.hello) this._pending.hello.resolve(r);
        break;
      }
      case MSG.AUTHENTICATION_RESPONSE: {
        const f = pbDecode(payload);
        const r = { invalidPassword: boolOf(f, 1) };
        if (this._pending.auth) this._pending.auth.resolve(r);
        break;
      }
      case MSG.DEVICE_INFO_RESPONSE: {
        const f = pbDecode(payload);
        const r = {
          usesPassword: boolOf(f, 1),
          name: strOf(f, 2) ?? '',
          macAddress: strOf(f, 3) ?? '',
          esphomeVersion: strOf(f, 4) ?? '',
          model: strOf(f, 6) ?? '',
          projectName: strOf(f, 8) ?? '',
          projectVersion: strOf(f, 9) ?? '',
          legacyBluetoothProxyVersion: intOf(f, 11) ?? 0,
          bluetoothProxyFeatureFlags: intOf(f, 15) ?? 0,
          bluetoothMacAddress: strOf(f, 18) ?? '',
          apiEncryptionSupported: boolOf(f, 19),
        };
        if (this._pending.deviceInfo) this._pending.deviceInfo.resolve(r);
        break;
      }
      case MSG.PING_REQUEST:
        try {
          this._send(MSG.PING_RESPONSE, Buffer.alloc(0));
        } catch (_) { /* ignore */ }
        break;
      case MSG.PING_RESPONSE:
        break;
      case MSG.DISCONNECT_REQUEST:
        try {
          this._send(MSG.DISCONNECT_RESPONSE, Buffer.alloc(0));
        } catch (_) { /* ignore */ }
        this.emit('serverDisconnect');
        try {
          if (this._sock) this._sock.end();
        } catch (_) { /* ignore */ }
        break;
      case MSG.DISCONNECT_RESPONSE:
        this.emit('disconnectResponse');
        break;
      case MSG.BLUETOOTH_DEVICE_CONNECTION_RESPONSE: {
        const f = pbDecode(payload);
        const r = {
          address: varintOf(f, 1) ?? 0n,
          connected: boolOf(f, 2),
          mtu: intOf(f, 3) ?? 0,
          error: sIntOf(f, 4) ?? 0,
        };
        const p = this._pending.connect;
        if (p && p.address === r.address) {
          this._pending.connect = null;
          p.resolve(r);
        }
        if (r.connected) this.connection = r;
        else if (this.connection && this.connection.address === r.address) this.connection = null;
        this.emit('connection', r);
        break;
      }
      case MSG.BLUETOOTH_GATT_GET_SERVICES_RESPONSE: {
        const f = pbDecode(payload);
        const p = this._pending.services;
        if (p) {
          for (const s of all(f, 2)) p.services.push(parseService(s));
        }
        break;
      }
      case MSG.BLUETOOTH_CONNECTIONS_FREE_RESPONSE: {
        const f = pbDecode(payload);
        const r = {
          free: intOf(f, 1) ?? 0,
          limit: intOf(f, 2) ?? 0,
          allocated: allVarints(f, 3),
        };
        if (this._pending.connectionsFree) {
          const p = this._pending.connectionsFree;
          this._pending.connectionsFree = null;
          p.resolve(r);
        }
        this.emit('connectionsFree', r);
        break;
      }
      case MSG.BLUETOOTH_GATT_GET_SERVICES_DONE_RESPONSE: {
        const p = this._pending.services;
        if (p) {
          this._pending.services = null;
          p.resolve(p.services);
        }
        break;
      }
      case MSG.BLUETOOTH_GATT_READ_RESPONSE: {
        const f = pbDecode(payload);
        const handle = intOf(f, 2) ?? 0;
        const data = bytesOf(f, 3) ?? Buffer.alloc(0);
        const p = this._pending.read.get(handle);
        if (p) {
          this._pending.read.delete(handle);
          p.resolve(Buffer.from(data));
        }
        break;
      }
      case MSG.BLUETOOTH_GATT_WRITE_RESPONSE: {
        const f = pbDecode(payload);
        const handle = intOf(f, 2) ?? 0;
        const p = this._pending.write.get(handle);
        if (p) {
          this._pending.write.delete(handle);
          p.resolve(true);
        }
        break;
      }
      case MSG.BLUETOOTH_GATT_NOTIFY_RESPONSE: {
        const f = pbDecode(payload);
        const handle = intOf(f, 2) ?? 0;
        const p = this._pending.notify.get(handle);
        if (p) {
          this._pending.notify.delete(handle);
          p.resolve(true);
        }
        break;
      }
      case MSG.BLUETOOTH_GATT_NOTIFY_DATA_RESPONSE: {
        const f = pbDecode(payload);
        const evt = {
          address: varintOf(f, 1) ?? 0n,
          handle: intOf(f, 2) ?? 0,
          data: Buffer.from(bytesOf(f, 3) ?? Buffer.alloc(0)),
        };
        this.emit('notify', evt);
        break;
      }
      case MSG.BLUETOOTH_GATT_ERROR_RESPONSE: {
        const f = pbDecode(payload);
        const handle = intOf(f, 2) ?? 0;
        const code = sIntOf(f, 3) ?? -1;
        for (const kind of ['read', 'write', 'notify']) {
          const m = this._pending[kind];
          const p = m.get(handle);
          if (p) {
            m.delete(handle);
            p.reject(gattError(handle, code, kind));
            return;
          }
        }
        if (this._pending.services) {
          const p = this._pending.services;
          this._pending.services = null;
          p.reject(gattError(handle, code, 'services'));
          return;
        }
        this.emit('gattError', { handle, code });
        break;
      }
      case MSG.BLUETOOTH_LE_ADVERTISEMENT_RESPONSE: {
        const f = pbDecode(payload);
        const rssiRaw = varintOf(f, 3);
        this.emit('adv', {
          address: varintOf(f, 1) ?? 0n,
          name: strOf(f, 2) ?? '',
          rssi: rssiRaw === undefined ? null : zigzagDecode(rssiRaw),
          addressType: intOf(f, 7) ?? 0,
          raw: false,
        });
        break;
      }
      case MSG.BLUETOOTH_RAW_ADVERTISEMENTS_RESPONSE: {
        const f = pbDecode(payload);
        for (const a of all(f, 1)) {
          const af = pbDecode(a);
          const rssiRaw = varintOf(af, 2);
          this.emit('adv', {
            address: varintOf(af, 1) ?? 0n,
            name: '',
            rssi: rssiRaw === undefined ? null : zigzagDecode(rssiRaw),
            addressType: intOf(af, 3) ?? 0,
            data: bytesOf(af, 4) ?? Buffer.alloc(0),
            raw: true,
          });
        }
        break;
      }
      default:
        this.log(`未处理的消息 type=${type} len=${payload.length}`);
    }
  }
}

module.exports = {
  MSG,
  CHAR_PROP,
  DEVICE_REQ,
  EsphomeClient,
  encodeVarint,
  decodeVarint,
  encodeFrame,
  decodeFrame,
  pbFieldVarint,
  pbFieldBytes,
  pbFieldString,
  pbFieldBool,
  pbDecode,
  first,
  all,
  varintOf,
  intOf,
  sIntOf,
  boolOf,
  bytesOf,
  strOf,
  zigzagDecode,
  allVarints,
  shortUuidFromSplit,
  macToInt,
  intToMac,
  parseService,
  parseCharacteristic,
  makeError,
};
