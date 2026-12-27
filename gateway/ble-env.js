'use strict';
/**
 * ble-env.js —— 米家 BLE 广播（MiBeacon v5 / FE95 service data）解析 + AES-128-CCM 解密
 *
 * 只做**纯解析**（不碰网络），方便单测；实现在 `ble-env-read.js` 里接 ESPHome API 收广播。
 *
 * 依据（不是凭记忆）：
 *   - Bluetooth-Devices/xiaomi-ble `src/xiaomi_ble/parser.py` `_parse_xiaomi` / `_decrypt_mibeacon_v4_v5` / `obj1004` / `obj1006` / `obj100a`
 *   - xiaomi-ble `devices.py`: product_id 0x055B → LYWSD03MMC（米家蓝牙温湿度计2，model 名 miaomiaoce.sensor_ht.t2）
 *   - 实抓样本：`gateway/btproxy/sensor-advs.txt`（A4:C1:38:1A:C5:73, fc=0x5858, pid=0x055B, cnt 0x98/0x99/0x9A）
 *
 * MiBeacon v5 service data 布局（sd = 0xFE95 之后的字节）：
 *   [0..1] frame_control (LE u16)：bit3=isEncrypted, bit4=MAC included, bit5=Capability, bit6=Object,
 *                                  bit7=Mesh, bit8=registered, bit9=solicited, bit10-11=auth_mode, bit12-15=version
 *   [2..3] product_id (LE u16)       0x055B = LYWSD03MMC
 *   [4]    frame_counter (u8)
 *   [5..10] MAC (6B, **reversed** — 小端), 仅 MAC-included=1 时存在
 *   [capability] 1B，仅 Capability=1；若 capability & 0x20 再跟 1B capability_io
 *   --- 之后 ---
 *     未加密: 明文 TLV 直接跟在这
 *     加密 (v4/v5): ciphertext(N) ‖ counterTail(3B，含于 nonce) ‖ MIC(4B)
 *
 * 解密（v4/v5，与 xiaomi-ble 一致）：
 *   nonce =  MAC(6B 正常顺序倒序，即小端) ‖ sd[2..4] (product_id LE 2B + frame_counter 1B) ‖ sd[-7..-5] (3B)
 *   AAD   = 0x11 (1 字节)
 *   tag   = 4 字节；ciphertext = sd[offset .. len-7]
 *   key   = bindkey / beaconkey (16B)
 *
 * TLV = object_id(LE u16) | len(u8) | value(len)
 *   0x1004  温度    int16 LE / 10   (℃)
 *   0x1006  湿度    uint16 LE / 10  (%)
 *   0x100A  电池    uint8 (%)；电压 = 2.2 + 0.9*pct/100 (CR2032 估算，xiaomi-ble obj100a)
 *   0x4A01  低电量  uint8 != 0
 *   其它：保留 raw（只报告不解释）
 */

const crypto = require('crypto');

const MIBEACON_UUID = 0xfe95;
const AD_SERVICE_DATA_16 = 0x16;
const MIBEACON_AAD = Buffer.from([0x11]);
const TAG_LEN = 4;

const KNOWN_OBJECTS = Object.freeze({
  0x1004: 'temperature',
  0x1006: 'humidity',
  0x100a: 'battery',
  0x4a01: 'low_battery',
});

/** 把 AD structures 拆开：[{type, data}]（跳过非法长度，不抛） */
function parseAdStructures(buf) {
  const out = [];
  let i = 0;
  while (i + 1 < buf.length) {
    const len = buf[i];
    if (len === 0) break; // 终止 padding
    if (i + 1 + len > buf.length) break;
    const type = buf[i + 1];
    out.push({ type, data: buf.subarray(i + 2, i + 1 + len) });
    i += 1 + len;
  }
  return out;
}

/** 从原始 adv data 里找 FE95 service data（AD type 0x16 且 UUID LE = 95 fe） */
function extractFe95ServiceData(advData) {
  if (!Buffer.isBuffer(advData) || advData.length < 4) return null;
  for (const ad of parseAdStructures(advData)) {
    if (ad.type !== AD_SERVICE_DATA_16 || ad.data.length < 3) continue;
    if (ad.data.readUInt16LE(0) !== MIBEACON_UUID) continue;
    return Buffer.from(ad.data.subarray(2));
  }
  return null;
}

/**
 * 解析 MiBeacon 头部（不处理加密）。
 * @param {Buffer} sd  FE95 service data（不含 UUID）
 * @returns {object}
 */
function parseMiBeaconFrame(sd) {
  if (!Buffer.isBuffer(sd) || sd.length < 5) {
    return { ok: false, reason: 'too_short', detail: `sd len=${sd ? sd.length : 0}` };
  }
  const fc = sd.readUInt16LE(0);
  const frame = {
    frameControl: fc,
    version: (fc >> 12) & 0xf,
    authMode: (fc >> 10) & 3,
    solicited: (fc >> 9) & 1,
    registered: (fc >> 8) & 1,
    hasObject: (fc >> 6) & 1,
    hasCapability: (fc >> 5) & 1,
    hasMac: (fc >> 4) & 1,
    isEncrypted: (fc >> 3) & 1,
    mesh: (fc >> 7) & 1,
    requestTiming: fc & 1,
    productId: sd.readUInt16LE(2),
    counter: sd[4],
  };
  let i = 5;
  if (frame.hasMac) {
    if (sd.length < i + 6) return { ok: false, reason: 'too_short_mac', frame };
    frame.macInPayload = Buffer.from(sd.subarray(i, i + 6)).reverse(); // 正常顺序（大端书写）
    i += 6;
  }
  if (frame.hasCapability) {
    if (sd.length <= i) return { ok: false, reason: 'too_short_capability', frame };
    frame.capability = sd[i];
    i += 1;
    if (frame.capability & 0x20) {
      if (sd.length <= i) return { ok: false, reason: 'too_short_capability_io', frame };
      frame.capabilityIo = sd[i];
      i += 1;
    }
  }
  frame.offset = i;
  frame.rest = sd.subarray(i);
  return { ok: true, frame };
}

/**
 * MiBeacon v4/v5 解密（调用方保证 frame.version>=4 && frame.isEncrypted）。
 * ★ Node 的 CCM 必须 **先 setAuthTag 再 setAAD**，否则会 "Unsupported state or unable to authenticate data"。
 * @returns {{ok:true, plaintext:Buffer}|{ok:false, reason:string, detail?:string}}
 */
function decryptMiBeaconV45(sd, frame, macNormalOrder, bindkey) {
  if (!bindkey || bindkey.length !== 16) return { ok: false, reason: 'no_bindkey_or_bad_length' };
  if (sd.length < frame.offset + 7 + TAG_LEN) return { ok: false, reason: 'too_short_cipher' };
  const nonce = Buffer.concat([
    Buffer.from(macNormalOrder).reverse(),
    sd.subarray(2, 5),
    sd.subarray(sd.length - 7, sd.length - 4),
  ]);
  const mic = sd.subarray(sd.length - 4);
  const ct = sd.subarray(frame.offset, sd.length - 7);
  try {
    const decipher = crypto.createDecipheriv('aes-128-ccm', bindkey, nonce, { authTagLength: TAG_LEN });
    decipher.setAuthTag(mic);
    decipher.setAAD(MIBEACON_AAD, { plaintextLength: ct.length });
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
    return { ok: true, plaintext: pt, nonce };
  } catch (e) {
    return { ok: false, reason: 'decrypt_failed', detail: e.message, nonce };
  }
}

/** 解析 TLV 明文 → 对象列表 + 归一化值 */
function decodeObjects(pt) {
  const objects = [];
  const values = { temperature: null, humidity: null, battery: null, voltage: null, lowBattery: null };
  let i = 0;
  let truncated = false;
  while (i + 3 <= pt.length) {
    const id = pt.readUInt16LE(i);
    const len = pt[i + 2];
    if (i + 3 + len > pt.length) {
      truncated = true;
      break;
    }
    const val = pt.subarray(i + 3, i + 3 + len);
    const obj = { id, len, hex: val.toString('hex'), kind: KNOWN_OBJECTS[id] || 'unknown' };
    if (id === 0x1004 && len === 2) {
      obj.value = val.readInt16LE(0) / 10;
      values.temperature = obj.value;
    } else if (id === 0x1006 && len === 2) {
      obj.value = val.readUInt16LE(0) / 10;
      values.humidity = obj.value;
    } else if (id === 0x100a && len === 1) {
      obj.value = val[0];
      values.battery = val[0];
      values.voltage = Math.round((2.2 + 0.9 * (val[0] / 100)) * 100) / 100;
    } else if (id === 0x4a01 && len >= 1) {
      obj.value = val[0] !== 0;
      values.lowBattery = obj.value;
    }
    objects.push(obj);
    i += 3 + len;
  }
  return { objects, values, truncated };
}

/**
 * 完整解析一条 MiBeacon 广播（含解密 + TLV）。
 *
 * @param {object} o
 * @param {Buffer} o.sd          FE95 service data（不含 UUID）
 * @param {string} [o.sourceMac] "A4:C1:38:1A:C5:73"（BLE 地址）；有 MAC-in-payload 时可以缺省
 * @param {Buffer} [o.bindkey]   16B bindkey（beaconkey）
 * @returns {{ok:true, frame, plaintext, objects, values, encrypted:boolean}
 *          |{ok:false, reason:string, frame?:object, detail?:string, nonce?:Buffer}}
 */
function decodeMiBeacon({ sd, sourceMac, bindkey } = {}) {
  const parsed = parseMiBeaconFrame(sd);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, frame: parsed.frame, detail: parsed.detail };
  const { frame } = parsed;

  if (frame.mesh) return { ok: false, reason: 'mesh_unsupported', frame };
  if (frame.version < 2) return { ok: false, reason: 'old_version', frame };

  let mac = null;
  if (sourceMac) {
    const hex = String(sourceMac).replace(/[^0-9a-fA-F]/g, '');
    if (hex.length === 12) mac = Buffer.from(hex, 'hex');
  }
  if (frame.macInPayload) {
    if (mac && !mac.equals(frame.macInPayload)) {
      return { ok: false, reason: 'mac_mismatch', frame };
    }
    mac = frame.macInPayload;
  }
  if (!mac) return { ok: false, reason: 'no_mac', frame };

  if (!frame.hasObject) return { ok: false, reason: 'no_object', frame };

  let plaintext;
  let nonce = null;
  if (frame.isEncrypted) {
    if (frame.version <= 3) return { ok: false, reason: 'legacy_encryption_unsupported', frame };
    const d = decryptMiBeaconV45(sd, frame, mac, bindkey);
    if (!d.ok) return { ok: false, reason: d.reason, frame, detail: d.detail, nonce: d.nonce };
    plaintext = d.plaintext;
    nonce = d.nonce;
  } else {
    if (sd.length < frame.offset + 3) return { ok: false, reason: 'too_short_object', frame };
    plaintext = Buffer.from(frame.rest);
  }

  const { objects, values, truncated } = decodeObjects(plaintext);
  return {
    ok: true,
    frame,
    plaintext,
    objects,
    values,
    truncated,
    nonce,
    encrypted: !!frame.isEncrypted,
  };
}

/** 从 adv data（原始）一步到位：找 FE95 → 解析 → 解密 → 解 TLV */
function decodeAdvData({ advData, sourceMac, bindkey } = {}) {
  const sd = extractFe95ServiceData(advData);
  if (!sd) return { ok: false, reason: 'no_fe95_service_data' };
  return decodeMiBeacon({ sd, sourceMac, bindkey });
}

module.exports = {
  MIBEACON_UUID,
  MIBEACON_AAD,
  KNOWN_OBJECTS,
  parseAdStructures,
  extractFe95ServiceData,
  parseMiBeaconFrame,
  decryptMiBeaconV45,
  decodeObjects,
  decodeMiBeacon,
  decodeAdvData,
};
