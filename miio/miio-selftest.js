#!/usr/bin/env node
'use strict';
/**
 * miio-selftest.js — 不接触真实设备的自测：起一个本地 mock miio 设备，验证
 *   ① 加解密往返（md5 派生 / raw 变体两种 key-iv）
 *   ② 组包字节与 t7 实测 hello 完全一致
 *   ③ 解析 t7 记录的两条真实 hello 应答 → did/stamp 正确
 *   ④ 端到端：hello → miIO.info → get_prop（严格 stamp+1 模式）
 *   ⑤ 错误 token → 必须识别为 TOKEN_MISMATCH
 *   ⑥ 只认墙钟 stamp 的固件 → 自动回退到 unix 策略并成功
 *
 *   node miio-selftest.js
 */

const dgram = require('dgram');
const M = require('./miio.js');

const TOKEN_HEX = '00112233445566778899aabbccddeeff';
const DID = 407152163;
const STAMP0 = 8078101;

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

/* ------------------------------ mock 设备 ------------------------------ */

function startMock({ tokenHex = TOKEN_HEX, did = DID, stamp0 = STAMP0, stampMode = 'strict', port }) {
  const token = Buffer.from(tokenHex, 'hex');
  const sock = dgram.createSocket('udp4');
  const state = { lastStamp: stamp0, requests: [], ignored: 0 };

  function sendReply(peer, port2, reqStamp, json) {
    const data = M.encodeJson(json, token, 'md5');
    const pkt = M.buildPacket({ did, stamp: reqStamp, token, data });
    sock.send(pkt, port2, peer);
  }

  sock.on('message', (msg, rinfo) => {
    if (msg.length < 32) return;
    const declared = msg.readUInt16BE(2);
    if (declared === 32) {
      // hello 应答
      const header = Buffer.alloc(16);
      header.writeUInt16BE(0x2131, 0);
      header.writeUInt16BE(32, 2);
      header.writeUInt32BE(0, 4);
      header.writeUInt32BE(did, 8);
      header.writeUInt32BE(stamp0, 12);
      sock.send(Buffer.concat([header, Buffer.alloc(16, 0xff)]), rinfo.port, rinfo.address);
      return;
    }
    const stamp = msg.readUInt32BE(12);
    const accept = stampMode === 'strict'
      ? stamp === ((state.lastStamp + 1) >>> 0)
      : stamp > 1600000000; // 只认墙钟
    if (!accept) { state.ignored++; return; } // 静默丢包——与真机一致
    state.lastStamp = stamp;
    const data = msg.subarray(32, declared);
    let req;
    try { req = M.decodeJson(data, token, 'md5'); } catch (e) {
      // 真实固件行为：请求的 checksum/密文它解不开，但它仍然用真实 token 回一个包。
      // 客户端拿错 token 时，就会在「校验回包」这一步发现 checksum 不匹配 → TOKEN_MISMATCH。
      sendReply(rinfo.address, rinfo.port, stamp, { id: 0, error: { code: -1, message: 'checksum error' } });
      return;
    }
    state.requests.push(req);
    if (req.method === 'miIO.info') {
      sendReply(rinfo.address, rinfo.port, stamp, {
        id: req.id,
        result: { model: 'zhimi.humidifier.ca4', fw_ver: '2.0.6', hw_ver: 'esp32', mac: '58:B6:23:67:D5:B9', netif: { localIp: '192.168.3.3', mask: '255.255.255.0', gw: '192.168.3.1' } },
      });
    } else if (req.method === 'get_prop') {
      const map = { power: 'on', humidity: 42, temp_dec: 213, mode: 'auto', buzzer: 'off' };
      sendReply(rinfo.address, rinfo.port, stamp, {
        id: req.id,
        result: (req.params || []).map((p) => (map[p] === undefined ? '' : map[p])),
      });
    } else {
      sendReply(rinfo.address, rinfo.port, stamp, { id: req.id, error: { code: -9999, message: 'member not found' } });
    }
  });

  return new Promise((res) =>
    sock.bind(port, '127.0.0.1', () => res({ sock, state, port: sock.address().port }))
  );
}

/* ------------------------------- 测试主体 ------------------------------- */

async function run() {
  console.log('=== miio.js selftest ===\n');

  console.log('[1] 加解密往返');
  for (const mode of M.AES_MODES) {
    const token = Buffer.from(TOKEN_HEX, 'hex');
    const obj = { id: 7, method: 'miIO.info', params: [] };
    const enc = M.encodeJson(obj, token, mode);
    const dec = M.decodeJson(enc, token, mode);
    check(`mode=${mode} 往返一致`, JSON.stringify(dec) === JSON.stringify(obj), JSON.stringify(dec));
    check(`mode=${mode} 密文长度是 16 的倍数`, enc.length % 16 === 0);
    if (mode === 'md5') {
      const dk = M.deriveKeyIv(token, 'md5');
      check('key = MD5(token)', dk.key.toString('hex') === M.md5(token).toString('hex'));
      check('iv  = MD5(key||token)', dk.iv.toString('hex') === M.md5(Buffer.concat([dk.key, token])).toString('hex'));
    }
    if (mode === 'raw') {
      const dk = M.deriveKeyIv(token, 'raw');
      check('raw 变体 key=iv=token', dk.key.equals(token) && dk.iv.equals(token));
    }
  }

  console.log('\n[2] hello 包字节');
  const helloHex = M.buildHello().toString('hex');
  check('hello == 21310020 + 56*ff', helloHex === '21310020' + 'ff'.repeat(28), helloHex);

  console.log('\n[3] 解析 t7 记录的线上 hello 应答');
  {
    const raw = Buffer.from('21310020000000001844a623007b4315ffffffffffffffffffffffffffffffff', 'hex');
    const r = M.parseReply(raw, null);
    check('did=407152163', r.did === 407152163, String(r.did));
    check('stamp=8078101', r.stamp === 8078101, String(r.stamp));
    check('识别为 hello 包', r.isHello === true);
  }
  {
    const raw = Buffer.from('2131002000000000298cb841001e39f1ffffffffffffffffffffffffffffffff', 'hex');
    const r = M.parseReply(raw, null);
    check('did=697088065', r.did === 697088065, String(r.did));
    check('stamp=1980913', r.stamp === 1980913, String(r.stamp));
  }

  console.log('\n[4] 端到端（mock 固件：只接受 stamp = last+1）');
  {
    const mock = await startMock({ stampMode: 'strict' });
    const dev = new M.MiioDevice('127.0.0.1', TOKEN_HEX, { port: mock.port, timeoutMs: 1500 });
    try {
      const info = await dev.info();
      check('miIO.info model', info.result && info.result.model === 'zhimi.humidifier.ca4', JSON.stringify(info.result));
      const gp = await dev.getProp(['power', 'humidity', 'temp_dec', 'mode', 'buzzer']);
      check('get_prop 5 项', Array.isArray(gp.result) && gp.result.length === 5, JSON.stringify(gp.result));
      check('humidity=42', gp.result[1] === 42, String(gp.result[1]));
      check('stamp 严格递增被满足（mock ignored=0）', mock.state.ignored === 0, `ignored=${mock.state.ignored}`);
      check('mock 收到 2 个请求', mock.state.requests.length === 2, String(mock.state.requests.length));
    } finally { await dev.close(); mock.sock.close(); }
  }

  console.log('\n[5] 错误 token → TOKEN_MISMATCH');
  {
    const mock = await startMock({ stampMode: 'strict' });
    const bad = 'ffffffffffffffffffffffffffffffff';
    const dev = new M.MiioDevice('127.0.0.1', bad, { port: mock.port, timeoutMs: 1200 });
    let code = null;
    try { await dev.info(); } catch (e) { code = e.code; }
    check('抛 TOKEN_MISMATCH', code === 'TOKEN_MISMATCH', String(code));
    await dev.close(); mock.sock.close();
  }

  console.log('\n[6] 只认墙钟 stamp 的固件 → 自动回退 unix 策略');
  {
    const mock = await startMock({ stampMode: 'unix' });
    const dev = new M.MiioDevice('127.0.0.1', TOKEN_HEX, { port: mock.port, timeoutMs: 1200 });
    try {
      const info = await dev.info();
      check('回退后成功拿到 model', info.result.model === 'zhimi.humidifier.ca4');
      const used = info._attempted.map((a) => a.strategy);
      check('先用设备 stamp 基准、失败后回退 unix', used[0] === 'stamp+elapsed' && used.includes('unix'), JSON.stringify(used));
    } finally { await dev.close(); mock.sock.close(); }
  }

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  if (fail) process.exitCode = 1;
}

module.exports = { run };

if (require.main === module) {
  run().catch((e) => { console.error('SELFTEST ERROR', e); process.exit(1); });
}
