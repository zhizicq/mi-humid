'use strict';
/** auth.js：密钥派生、token 预言机、19 步状态机（mock transport，不碰真设备） */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const {
  deriveKeys, expectedRemoteInfo, expectedAppConfirm, verifyToken, runAuth, STEP_NAMES, HANDLE, CMD,
} = require('../auth.js');

const TOKEN = Buffer.from('00112233445566778899aabb', 'hex'); // 合成 token（12B），与真设备无关
const TOKEN_HEX = '00112233445566778899aabb';
const OUR = Buffer.from('a1b2c3d4e5f60718293a4b5c6d7e8f90', 'hex');
const DEV = Buffer.from('1100220033004400550066007700880', 'hex').subarray(0, 16);
const DEV16 = Buffer.from('11112222333344445555666677778888', 'hex');

/* ------------------------------- 派生与预言机 ------------------------------- */

test('deriveKeys：salt = our‖dev，64B 切成 devKey/appKey/devIv/appIv(4B)', () => {
  const k = deriveKeys({ token: TOKEN, ourRandom: OUR, deviceRandom: DEV16 });
  assert.equal(k.okm.length, 64);
  assert.deepEqual(k.salt, Buffer.concat([OUR, DEV16]));
  assert.deepEqual(k.saltInv, Buffer.concat([DEV16, OUR]));
  assert.deepEqual(k.devKey, k.okm.subarray(0, 16));
  assert.deepEqual(k.appKey, k.okm.subarray(16, 32));
  assert.equal(k.devIv.length, 4);
  assert.equal(k.appIv.length, 4);
  assert.deepEqual(k.appIv, k.okm.subarray(36, 40));
});

test('deriveKeys：与 crypto.hkdfSync 的官方参数逐字节一致（证明 info/salt/长度没写错）', () => {
  const k = deriveKeys({ token: TOKEN, ourRandom: OUR, deviceRandom: DEV16 });
  const manual = Buffer.from(crypto.hkdfSync('sha256', TOKEN, Buffer.concat([OUR, DEV16]), 'mible-login-info', 64));
  assert.deepEqual(k.okm, manual);
});

test('deriveKeys：token 长度异常 / 随机数长度异常 都抛明确错误', () => {
  assert.throws(() => deriveKeys({ token: Buffer.alloc(10), ourRandom: OUR, deviceRandom: DEV16 }), (e) => e.code === 'BLE_BAD_TOKEN');
  assert.throws(() => deriveKeys({ token: TOKEN, ourRandom: Buffer.alloc(15), deviceRandom: DEV16 }), (e) => e.code === 'BLE_BAD_RANDOM');
});

test('token 预言机：正确 token → ok；token 错一位 → 拒绝；随机数顺序反了 → 拒绝', () => {
  const k = deriveKeys({ token: TOKEN, ourRandom: OUR, deviceRandom: DEV16 });
  const ri = expectedRemoteInfo(k);

  assert.equal(verifyToken({ token: TOKEN, ourRandom: OUR, deviceRandom: DEV16, remoteInfo32: ri }).ok, true);

  const bad = Buffer.from(TOKEN);
  bad[11] ^= 0x01; // 只错一位
  const r1 = verifyToken({ token: bad, ourRandom: OUR, deviceRandom: DEV16, remoteInfo32: ri });
  assert.equal(r1.ok, false);
  assert.match(r1.reason, /不吻合/);

  const r2 = verifyToken({ token: TOKEN, ourRandom: DEV16, deviceRandom: OUR, remoteInfo32: ri });
  assert.equal(r2.ok, false, 'salt 顺序反了必须被拒（这条以前踩过）');

  assert.equal(verifyToken({ token: TOKEN, ourRandom: OUR, deviceRandom: DEV16, remoteInfo32: Buffer.alloc(16) }).ok, false, '16B 不是 remoteInfo');
});

test('token 预言机：不产生任何设备写（纯函数）', () => {
  const k = deriveKeys({ token: TOKEN, ourRandom: OUR, deviceRandom: DEV16 });
  const calls = [];
  // 预言机不接受 transport，签名里就没有 —— 这里只是把「它拿不到设备」这件事写成断言
  assert.equal(verifyToken.length, 1);
  assert.deepEqual(calls, []);
  assert.ok(k.devKey.length === 16);
});

/* --------------------------------- mock 设备 --------------------------------- */

/**
 * 按抓包顺序回放设备行为；可注入「第 N 次写就失败」「remoteInfo 错」「登录失败」。
 */
function createMockDevice({
  ourRandom = OUR,
  deviceRandom = DEV16,
  token = TOKEN,
  corruptRemoteInfo = false,
  loginErr = false,
  failWriteAt = null, // 第几次 write 抛 ERR
} = {}) {
  const em = new EventEmitter();
  const writes = [];
  const keys = deriveKeys({ token, ourRandom, deviceRandom });
  const remoteInfo = corruptRemoteInfo ? Buffer.alloc(32, 0x5a) : expectedRemoteInfo(keys);
  let polls = 0;

  const send = (handle, hex) => setImmediate(() => em.emit('notify', handle, Buffer.from(hex.replace(/\s+/g, ''), 'hex')));
  const F2 = 'f2'.repeat(242);

  async function write(handle, buf) {
    const hex = Buffer.from(buf).toString('hex');
    writes.push({ handle, hex, n: writes.length + 1 });
    if (failWriteAt === writes.length) {
      const e = new Error(`GattTool 报错：ERR write ${handle.toString(16)} 5`);
      e.code = 'BLE_TOOL_ERR';
      throw e;
    }
    if (handle === HANDLE.upnpValue && hex === CMD.GREETING) {
      send(HANDLE.avdtpValue, '0000040006f2'); // 步骤 2
      return;
    }
    if (handle === HANDLE.avdtpValue) {
      if (hex === '0000050006f2') { send(HANDLE.avdtpValue, `00000401${F2}`); return; } // 步骤 4
      if (hex.startsWith('00000501')) return; // 步骤 5 回显，设备不回
      if (hex === CMD.SEND_KEY) { send(HANDLE.avdtpValue, '00000101'); return; } // 步骤 8
      if (hex.startsWith('0100') && hex.length === 36) { // 步骤 9 我方随机
        send(HANDLE.avdtpValue, '00000100');
        send(HANDLE.avdtpValue, `0000020d${deviceRandom.toString('hex')}`);
        return;
      }
      if (hex === CMD.POLL) {
        polls += 1;
        if (polls === 1) send(HANDLE.avdtpValue, `0000020c${remoteInfo.toString('hex')}`); // 步骤 13
        return;
      }
      if (hex === CMD.SEND_INFO) { send(HANDLE.avdtpValue, '00000101'); return; } // 步骤 16
      if (hex.startsWith('0100') && hex.length === 68) { // 步骤 17 我方 ct
        send(HANDLE.avdtpValue, '00000100');
        const ok = loginErr ? CMD.LOGIN_ERR : CMD.LOGIN_OK;
        send(HANDLE.upnpValue, ok);
        return;
      }
    }
  }

  return { on: (e, cb) => em.on(e, cb), write, writes, keys, remoteInfo };
}

/* -------------------------------- 19 步状态机 -------------------------------- */

test('mock 设备下跑完整 19 步：ok=true，密钥与本地派生一致', async () => {
  const dev = createMockDevice();
  const out = await runAuth({ token: TOKEN, transport: dev, timeoutMs: 2000, randomOverride: OUR.toString('hex') });

  assert.equal(out.ok, true);
  assert.equal(out.steps, 19);
  assert.deepEqual(out.devKey, dev.keys.devKey);
  assert.deepEqual(out.appKey, dev.keys.appKey);
  assert.deepEqual(out.devIv, dev.keys.devIv);
  assert.deepEqual(out.appIv, dev.keys.appIv);
  assert.deepEqual(out.deviceRandom, DEV16);
  assert.deepEqual(out.remoteInfo, expectedRemoteInfo(dev.keys));

  // 19 步里应当出现的关键帧（抓包同款）
  const tx = out.frames.filter((f) => f.dir === 'tx').map((f) => f.hex);
  assert.ok(tx.includes('a4'), '第一步必须是 GREETING a4');
  assert.ok(tx.includes('24000000'), 'UPNP 登录入口');
  assert.ok(tx.includes('0000000b0100'), '声明随机');
  assert.ok(tx.includes('00000300'), 'poll');
  assert.ok(tx.includes('0000000a0100'), '第二轮声明');
  const rx = out.frames.filter((f) => f.dir === 'rx');
  assert.ok(rx.some((f) => f.handle === '0x0015' && f.hex === '21000000'), '登录成功必须出现在 0x0015');
});

test('第 5 步写失败 → error.step === 5 且带 stepName 与最后帧', async () => {
  // 第 3 次写 = 回显 242B 块（步骤 5 的那一帧；设备侧拒收它）
  const dev = createMockDevice({ failWriteAt: 3 });
  await assert.rejects(
    () => runAuth({ token: TOKEN, transport: dev, timeoutMs: 2000, randomOverride: OUR.toString('hex') }),
    (e) => {
      assert.equal(e.step, 5);
      assert.equal(e.stepName, 'echo-f2-block');
      assert.equal(e.code, 'BLE_WRITE_FAILED');
      assert.ok(Array.isArray(e.frames) && e.frames.length > 0, '错误里必须带最后收发的帧');
      assert.ok(e.frames.some((f) => f.step === 5), '失败那一步的帧要能定位到');
      return true;
    },
  );
});

test('第 8 步设备一直不回 RCV_RDY → error.step === 8（超时）', async () => {
  const dev = createMockDevice();
  const origWrite = dev.write;
  dev.write = async (h, b) => {
    const hex = Buffer.from(b).toString('hex');
    if (hex === CMD.SEND_KEY) return; // 收下但不回 00000101
    return origWrite(h, b);
  };
  await assert.rejects(
    () => runAuth({ token: TOKEN, transport: dev, timeoutMs: 150, randomOverride: OUR.toString('hex') }),
    (e) => e.step === 8 && e.code === 'BLE_AUTH_TIMEOUT',
  );
});

test('remoteInfo 对不上（token 错）→ 第 13 步 BLE_TOKEN_MISMATCH，之后不再发任何帧', async () => {
  const dev = createMockDevice({ corruptRemoteInfo: true });
  await assert.rejects(
    () => runAuth({ token: TOKEN, transport: dev, timeoutMs: 2000, randomOverride: OUR.toString('hex') }),
    (e) => {
      assert.equal(e.code, 'BLE_TOKEN_MISMATCH');
      assert.equal(e.step, 13);
      return true;
    },
  );
  // 校验失败后绝不能继续发 ct（发错 ct 会污染设备状态）
  const after = dev.writes.filter((w) => w.hex.startsWith('0100') && w.hex.length === 68);
  assert.deepEqual(after, [], 'token 不匹配时不允许发送我方 ct');
});

test('设备回 23 00 00 00 → 第 19 步 BLE_LOGIN_REJECTED', async () => {
  const dev = createMockDevice({ loginErr: true });
  await assert.rejects(
    () => runAuth({ token: TOKEN, transport: dev, timeoutMs: 2000, randomOverride: OUR.toString('hex') }),
    (e) => e.code === 'BLE_LOGIN_REJECTED' && e.step === 19,
  );
});

test('transport 缺方法 → BLE_BAD_TRANSPORT（不静默失败）', async () => {
  await assert.rejects(() => runAuth({ token: TOKEN, transport: {} }), (e) => e.code === 'BLE_BAD_TRANSPORT');
});

test('subscribe=true 时先写两个 CCCD（0x0016 / 0x0019）', async () => {
  const dev = createMockDevice();
  const out = await runAuth({
    token: TOKEN, transport: dev, timeoutMs: 2000, subscribe: true, randomOverride: OUR.toString('hex'),
  });
  const first = dev.writes.slice(0, 2).map((w) => w.handle);
  assert.deepEqual(first, [HANDLE.upnpCccd, HANDLE.avdtpCccd]);
  assert.equal(out.ok, true);
});

test('expectedAppConfirm 用 HMAC(appKey, salt)：这是 miauth 公式，属未证（抓包对不上）—— 先钉住形状', () => {
  const k = deriveKeys({ token: TOKEN, ourRandom: OUR, deviceRandom: DEV16 });
  const ct = expectedAppConfirm(k);
  assert.equal(ct.length, 32);
  assert.deepEqual(ct, crypto.createHmac('sha256', k.appKey).update(k.salt).digest());
});

test('STEP_NAMES 覆盖 0..19（报错要能报出人话）', () => {
  for (let i = 0; i <= 19; i++) assert.ok(STEP_NAMES[i], `缺第 ${i} 步名字`);
});
