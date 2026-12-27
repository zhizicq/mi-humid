'use strict';
/** 本地 mock miio 设备（真实 AES/checksum/stamp 往返，不碰真机）。用于 rpc.js 的端到端测试。 */

const dgram = require('dgram');
const M = require('../miio/miio.js');

const DEFAULT_TOKEN = '00112233445566778899aabbccddeeff';

/**
 * @param {object} o
 * @param {string} [o.tokenHex]
 * @param {number} [o.did]
 * @param {number} [o.stamp0]
 * @param {object} [o.props]    '4.9': 60 这样的坐标值表（get_properties 用）
 * @param {boolean} [o.silent]  true = 完全不回包（模拟静默丢包）
 * @param {number} [o.dropNext] 丢掉接下来 N 个业务请求（hello 照回）
 */
async function startMockDevice({
  tokenHex = DEFAULT_TOKEN,
  did = 407152163,
  stamp0 = 1000,
  props = { '4.9': 60, '4.7': 23.4, '2.1': false, '2.2': 6 },
  silent = false,
  dropNext = 0,
} = {}) {
  const token = Buffer.from(tokenHex, 'hex');
  const sock = dgram.createSocket('udp4');
  const state = { requests: [], hellos: 0, dropped: 0, lastStamp: null };

  const sendJson = (rinfo, reqStamp, json) => {
    const data = M.encodeJson(json, token, 'md5');
    const pkt = M.buildPacket({ did, stamp: reqStamp, token, data });
    sock.send(pkt, rinfo.port, rinfo.address);
  };

  sock.on('message', (msg, rinfo) => {
    if (msg.length < 32) return;
    const declared = msg.readUInt16BE(2);
    if (declared === 32) {
      state.hellos++;
      const header = Buffer.alloc(16);
      header.writeUInt16BE(0x2131, 0);
      header.writeUInt16BE(32, 2);
      header.writeUInt32BE(0, 4);
      header.writeUInt32BE(did, 8);
      header.writeUInt32BE(stamp0, 12);
      sock.send(Buffer.concat([header, Buffer.alloc(16, 0xff)]), rinfo.port, rinfo.address);
      return;
    }
    if (silent) { state.dropped++; return; }
    if (dropNext > 0) { dropNext--; state.dropped++; return; } // 静默丢包，与真机一致

    const reqStamp = msg.readUInt32BE(12);
    state.lastStamp = reqStamp;
    let req;
    try {
      req = M.decodeJson(msg.subarray(32, declared), token, 'md5');
    } catch (e) {
      sendJson(rinfo, reqStamp, { id: 0, error: { code: -1, message: 'checksum error' } });
      return;
    }
    state.requests.push(req);

    if (req.method === 'miIO.info') {
      sendJson(rinfo, reqStamp, { id: req.id, result: { model: 'xiaomi.aircondition.c17', fw_ver: '2.3.0', mac: '58:B6:23:67:D5:B9' } });
      return;
    }
    if (req.method === 'get_properties') {
      const result = (req.params || []).map((it) => {
        const k = `${it.siid}.${it.piid}`;
        if (!(k in props)) return { did: it.did, siid: it.siid, piid: it.piid, code: -4004, message: 'property not found' };
        return { did: it.did, siid: it.siid, piid: it.piid, code: 0, value: props[k] };
      });
      sendJson(rinfo, reqStamp, { id: req.id, result });
      return;
    }
    if (req.method === 'set_properties') {
      const result = (req.params || []).map((it) => {
        props[`${it.siid}.${it.piid}`] = it.value;
        return { did: it.did, siid: it.siid, piid: it.piid, code: 0 };
      });
      sendJson(rinfo, reqStamp, { id: req.id, result });
      return;
    }
    sendJson(rinfo, reqStamp, { id: req.id, error: { code: -9999, message: 'undefined command' } });
  });

  await new Promise((res) => sock.bind(0, '127.0.0.1', res));
  return {
    sock,
    state,
    props,
    did,
    tokenHex,
    port: sock.address().port,
    close: () => { try { sock.close(); } catch (_) { /* 已关 */ } },
  };
}

module.exports = { startMockDevice, DEFAULT_TOKEN };
