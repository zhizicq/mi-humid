#!/usr/bin/env node
'use strict';
/**
 * auth.js — mijia_ble_secure（Mi Service 2.x 增强型）登录握手状态机
 *
 * 依据：`ble/capture/handshake-validation.md`（btsnoop 逐帧实测，2660 条记录）+ `ble/secure-auth-plan.md`（miauth 复刻）。
 * **本文档里的事实都来自抓包**；凡是推断都标了 `[推断]`，不要当成已证。
 *
 * 通道（handle 是 ATT value handle，不是特征声明 handle —— 这条曾让 t11 白跑一轮）：
 *   0x0010 特征 → 声明 0x0014 / **value 0x0015** / CCCD 0x0016   （UPNP，4 字节命令）
 *   0x0019 特征 → 声明 0x0017 / **value 0x0018** / CCCD 0x0019   （AVDTP，认证数据）
 *
 * 19 步（步骤号与抓包"序号"一致，0 = CCCD 订阅，由传输层负责）：
 *   1  W 0x0015 A4                          GREETING（官方文档没写，实测第一步必需）
 *   2  R 0x0018 00 00 04 00 06 F2           设备报版本/能力
 *   3  W 0x0018 00 00 05 00 06 F2           回应同一 tag（05=应答）
 *   4  R 0x0018 00 00 04 01 + F2*242        设备下发 242B 占位区
 *   5  W 0x0018 00 00 05 01 + F2*242        回显
 *   6  W 0x0015 24 00 00 00                 CMD_LOGIN（登录入口）
 *   7  W 0x0018 00 00 00 0B 01 00           声明"要发 0x0B（我方随机）"
 *   8  R 0x0018 00 00 01 01                 RCV_RDY（死活判据）
 *   9  W 0x0018 01 00 + 16B                 我方随机 loginKey
 *  10  R 0x0018 00 00 01 00                 RCV_OK
 *  11  R 0x0018 00 00 02 0D + 16B           设备随机 remoteKey
 *  12  W 0x0018 00 00 03 00                 poll
 *  13  R 0x0018 00 00 02 0C + 32B           remoteInfo = HMAC(devKey, saltInv)
 *  14  W 0x0018 00 00 03 00                 poll
 *  15  W 0x0018 00 00 00 0A 01 00           声明下一轮（0x0A）
 *  16  R 0x0018 00 00 01 01                 RCV_RDY
 *  17  W 0x0018 01 00 + 32B                  ct = HMAC(appKey, salt)（**没有 04 F2 前缀**，抓包里 04 F2 是 HMAC 头两字节）
 *  18  R 0x0018 00 00 01 00                 RCV_OK
 *  19  R 0x0015 21 00 00 00                 登录成功（注意在 0x0010 通道，不在 0x0019）
 *
 * 密钥（抓包已用云端 token 实测验证，见 README「已验证」）：
 *   salt    = ourRandom(16) ‖ remoteKey(16)         = 32B
 *   saltInv = remoteKey(16) ‖ ourRandom(16)
 *   okm     = HKDF-SHA256(IKM=token, salt=salt, info="mible-login-info", 64)
 *   devKey=okm[0:16]  appKey=okm[16:32]  devIv=okm[32:36]  appIv=okm[36:40]
 *   remoteInfo = HMAC-SHA256(devKey, saltInv)       ← 32B，抓包里逐字节吻合 ✅
 *   ct        = HMAC-SHA256(appKey, salt)           ← miauth 公式；**与抓包不吻合，属未证**（见 README「未决」）
 */

const crypto = require('crypto');

const HANDLE = Object.freeze({
  upnpValue: 0x0015,
  upnpCccd: 0x0016,
  avdtpValue: 0x0018,
  avdtpCccd: 0x0019,
  /** 认证后的业务通道（抓包实测：主机侧属性写在 0x0021，设备侧通知在 0x0024） */
  biz1: 0x0021,
  biz2: 0x0024,
});

const CMD = Object.freeze({
  GREETING: 'a4',
  LOGIN: '24000000',
  LOGIN_OK: '21000000',
  LOGIN_ERR: '23000000',
  OK: '00000100',
  RDY: '00000101',
  POLL: '00000300',
  SEND_KEY: '0000000b0100',
  SEND_INFO: '0000000a0100',
});

const INFO = 'mible-login-info';
const STEP_NAMES = Object.freeze({
  0: 'subscribe-cccd',
  1: 'greeting-a4',
  2: 'expect-version-caps',
  3: 'reply-version-caps',
  4: 'expect-f2-block',
  5: 'echo-f2-block',
  6: 'login-24',
  7: 'declare-key-0B',
  8: 'expect-ready',
  9: 'send-login-key',
  10: 'expect-ok',
  11: 'expect-remote-key',
  12: 'poll-for-info',
  13: 'expect-remote-info',
  14: 'poll-after-info',
  15: 'declare-next-0A',
  16: 'expect-ready-2',
  17: 'send-app-confirm',
  18: 'expect-ok-2',
  19: 'expect-login-ok',
});

class AuthError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'AuthError';
    this.code = detail.code || 'BLE_AUTH_FAILED';
    this.step = detail.step;
    this.stepName = detail.stepName;
    this.expect = detail.expect;
    this.got = detail.got;
    this.frames = detail.frames || [];
  }
}

const hex = (b) => Buffer.from(b).toString('hex');
const mask = (b) => {
  // 任何可能含密钥的缓冲都不进日志；只留长度与前 4 字节（随机数不是秘密，但统一策略更省心）
  const h = hex(b);
  return h.length <= 8 ? h : `${h.slice(0, 8)}…(${b.length}B)`;
};

/* ------------------------------- 密钥派生 ------------------------------- */

/**
 * @param {object} o
 * @param {Buffer|string} o.token      设备 token（12 或 16 字节；hex 字符串也接受）
 * @param {Buffer} o.ourRandom         我方 16B 随机
 * @param {Buffer} o.deviceRandom      设备 16B 随机（抓包第 11 步 sub 0x0D）
 * @returns {{okm:Buffer, devKey:Buffer, appKey:Buffer, devIv:Buffer, appIv:Buffer, salt:Buffer, saltInv:Buffer}}
 */
function deriveKeys({ token, ourRandom, deviceRandom }) {
  const ikm = Buffer.isBuffer(token) ? token : Buffer.from(String(token), 'hex');
  if (![12, 16].includes(ikm.length)) {
    throw new AuthError(`token 长度异常：${ikm.length}B（常见 12B；HKDF 本身不限长，但长度必须与设备内一致）`, { code: 'BLE_BAD_TOKEN' });
  }
  if (!Buffer.isBuffer(ourRandom) || ourRandom.length !== 16) throw new AuthError('ourRandom 必须是 16B', { code: 'BLE_BAD_RANDOM' });
  if (!Buffer.isBuffer(deviceRandom) || deviceRandom.length !== 16) throw new AuthError('deviceRandom 必须是 16B', { code: 'BLE_BAD_RANDOM' });

  const salt = Buffer.concat([ourRandom, deviceRandom]);
  const saltInv = Buffer.concat([deviceRandom, ourRandom]);
  // Node 22 的 hkdfSync 返回 ArrayBuffer，必须包一层 Buffer
  const okm = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, INFO, 64));
  if (okm.length !== 64) throw new AuthError(`HKDF 输出长度异常：${okm.length}`, { code: 'BLE_HKDF_FAILED' });
  return {
    okm,
    devKey: okm.subarray(0, 16),
    appKey: okm.subarray(16, 32),
    devIv: okm.subarray(32, 36),
    appIv: okm.subarray(36, 40),
    salt,
    saltInv,
  };
}

function hmac(key, msg) {
  return crypto.createHmac('sha256', key).update(msg).digest();
}

/** 设备回给我的 32B：HMAC(devKey, saltInv)（抓包已验证逐字节吻合） */
function expectedRemoteInfo({ devKey, saltInv }) {
  return hmac(devKey, saltInv);
}

/**
 * 我方 32B 确认值。miauth 的公式是 HMAC(appKey, salt)。
 * ⚠ 用抓包实测：真实 App 发出的 32B **不等于** HMAC(appKey, salt)（也不等于 saltInv / remoteInfo 等 9 种组合）。
 *   所以这个函数的正确性属**未证**，靠它被设备接受才能证明；若要换公式，改这里并重跑 `capture-vector` 用例。
 */
function expectedAppConfirm({ appKey, salt }) {
  return hmac(appKey, salt);
}

/* ------------------------------ token 预言机 ------------------------------ */

/**
 * 只读校验：本地派生后比对设备回的 32B，**从不向设备发任何业务写**。
 * @param {object} o
 * @param {Buffer|string} o.token
 * @param {Buffer} o.ourRandom
 * @param {Buffer} o.deviceRandom
 * @param {Buffer} o.remoteInfo32   设备在抓包第 13 步返回的 32B
 * @returns {{ok:boolean, reason:string, derived?:{devKey:Buffer, appKey:Buffer}}}
 *          注意：成功时返回的 derived 含密钥，调用方**不要打印**。
 */
function verifyToken({ token, ourRandom, deviceRandom, remoteInfo32 }) {
  if (!Buffer.isBuffer(remoteInfo32) || remoteInfo32.length !== 32) {
    return { ok: false, reason: 'remoteInfo 必须是 32B（实测设备侧没有 16B 包）' };
  }
  const k = deriveKeys({ token, ourRandom, deviceRandom });
  const expect = expectedRemoteInfo(k);
  if (crypto.timingSafeEqual(expect, remoteInfo32)) {
    return { ok: true, reason: 'remoteInfo 吻合：token 正确', derived: { devKey: k.devKey, appKey: k.appKey, devIv: k.devIv, appIv: k.appIv } };
  }
  return { ok: false, reason: 'remoteInfo 不吻合：token 错、长度错，或随机数顺序反了' };
}

/* ------------------------------ 帧收发工具 ------------------------------ */

function createInbox(transport) {
  const queue = [];
  const waiters = [];
  let closed = false;

  transport.on('notify', (handle, buf) => {
    const item = { handle, buf, at: Date.now() };
    const i = waiters.findIndex((w) => w.match(item));
    if (i >= 0) {
      const [w] = waiters.splice(i, 1);
      clearTimeout(w.timer);
      w.resolve(item);
      return;
    }
    queue.push(item);
  });
  transport.on('close', () => {
    closed = true;
    for (const w of waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new AuthError('传输层已关闭', { code: 'BLE_TRANSPORT_CLOSED' }));
    }
  });

  return {
    get pending() { return queue.length; },
    /** 取下一个满足条件的通知（先扫已入队的，保持顺序） */
    next(match, timeoutMs, label) {
      const i = queue.findIndex((it) => match(it));
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      if (closed) return Promise.reject(new AuthError('传输层已关闭', { code: 'BLE_TRANSPORT_CLOSED', expect: label }));
      return new Promise((resolve, reject) => {
        const w = { match, resolve, reject };
        w.timer = setTimeout(() => {
          const j = waiters.indexOf(w);
          if (j >= 0) waiters.splice(j, 1);
          const e = new AuthError(`等待超时（${timeoutMs}ms）：${label}`, { code: 'BLE_AUTH_TIMEOUT', expect: label });
          e.got = queue.map((q) => ({ handle: `0x${q.handle.toString(16).padStart(4, '0')}`, hex: q.buf.toString('hex') }));
          reject(e);
        }, timeoutMs);
        waiters.push(w);
      });
    },
    drain() {
      return queue.splice(0);
    },
  };
}

/* ------------------------------- 状态机 ------------------------------- */

/**
 * 跑完整登录。
 * @param {object} o
 * @param {Buffer|string} o.token
 * @param {object} o.transport              {write(handle,buf), on(evt,cb), close()}
 * @param {Function} [o.randomSource]       (n)=>Buffer，测试注入（默认 crypto.randomBytes）
 * @param {number} [o.timeoutMs]            单步等待，默认 8000（实测有效握手 0.57s）
 * @param {string} [o.randomOverride]       固定我方随机（hex），仅用于"重放某次抓包"的调试
 * @param {boolean} [o.subscribe=true]      是否由本层写 CCCD（传输层若已订阅就传 false）
 * @returns {Promise<{ok:true, devKey, appKey, devIv, appIv, ourRandom, deviceRandom, remoteInfo, ourConfirm, steps:number, frames:Array}>}
 */
/**
 * 读设备信息（官方在登录前后各读一次，见 capture/handshake-diff.md 第 8 / 30 行）
 * 设备信息读取不影响业务，但可能参与"会话完整性"判断；失败只留痕不中断。
 */
async function readDeviceInfo(transport, { label = 'device-info' } = {}) {
  try {
    const buf = typeof transport.read === 'function' ? await transport.read(0x0010) : null;
    return { ok: true, len: buf ? buf.length : 0, label };
  } catch (e) {
    return { ok: false, code: e.code || 'ERR', message: e.message, label };
  }
}

async function runAuth({
  token,
  transport,
  randomSource = (n) => crypto.randomBytes(n),
  timeoutMs = 8000,
  randomOverride = null,
  subscribe = false,
} = {}) {
  if (!transport || typeof transport.write !== 'function' || typeof transport.on !== 'function') {
    throw new AuthError('transport 必须提供 write(handle,buf) 与 on("notify"|"close")', { code: 'BLE_BAD_TRANSPORT' });
  }
  const frames = [];
  const inbox = createInbox(transport);
  const t0 = Date.now();
  let step = 0;

  const record = (dir, handle, buf) => {
    const f = { step, dir, handle: `0x${handle.toString(16).padStart(4, '0')}`, hex: hex(buf) };
    frames.push(f);
    return f;
  };

  const fail = (where, message, detail = {}) => new AuthError(`第 ${where} 步（${STEP_NAMES[where] || '?'}）失败：${message}`, {
    step: where, stepName: STEP_NAMES[where], frames: frames.slice(-6), ...detail,
  });

  const write = async (i, handle, buf) => {
    step = i;
    record('tx', handle, buf); // 先记账：写失败时也要能定位到"哪一帧没出去"
    try {
      await transport.write(handle, buf);
    } catch (e) {
      throw fail(i, `写失败：${e.message}`, { code: 'BLE_WRITE_FAILED' });
    }
  };

  const expect = async (i, pred, label) => {
    step = i;
    let item;
    try {
      item = await inbox.next(pred, timeoutMs, label);
    } catch (e) {
      if (e.code === 'BLE_AUTH_TIMEOUT') throw fail(i, `没收到 ${label}`, { expect: label, got: e.got, code: e.code });
      throw fail(i, e.message, { code: e.code });
    }
    record('rx', item.handle, item.buf);
    return item;
  };

  /** 在 0x0018 上等某个精确前缀 */
  const expectAvdtp = (i, prefixHex, label) => expect(
    i,
    (it) => it.handle === HANDLE.avdtpValue && it.buf.toString('hex').startsWith(prefixHex),
    `${label}（0x0018 前缀 ${prefixHex}）`,
  );

  try {
    if (subscribe) {
      step = 0;
      for (const cccd of [HANDLE.upnpCccd, HANDLE.avdtpCccd]) {
        await write(0, cccd, Buffer.from([0x01, 0x00]));
      }
    }

    // 1 GREETING
    await write(1, HANDLE.upnpValue, Buffer.from(CMD.GREETING, 'hex'));
    // 2..5 版本协商（设备 242B 占位区必须原样回显，长度也要对）
    await expect(2, (it) => it.handle === HANDLE.avdtpValue && it.buf.length === 6 && it.buf[0] === 0x00 && it.buf[2] === 0x04, '设备版本/能力帧');
    await write(3, HANDLE.avdtpValue, Buffer.from('0000050006f2', 'hex'));
    // 现场实测：这段 F2 占位块的长度不必等于 246（bridge 可能按 MTU 分片/合并），只认前缀，回显时原样保留长度
    const block = await expect(4, (it) => it.handle === HANDLE.avdtpValue && it.buf.length > 4 && it.buf.toString('hex').startsWith('00000401'), '设备 F2 占位块');
    const echo = Buffer.from(block.buf);
    echo.writeUInt8(0x05, 2); // 0x04 → 0x05（应答位）
    await write(5, HANDLE.avdtpValue, echo);
    // 6 UPNP 登录入口
    await write(6, HANDLE.upnpValue, Buffer.from(CMD.LOGIN, 'hex'));
    // 7 声明要发随机
    await write(7, HANDLE.avdtpValue, Buffer.from(CMD.SEND_KEY, 'hex'));
    // 8 RDY（死活判据）
    await expectAvdtp(8, '00000101', 'RCV_RDY');
    // 9 我方随机
    const ourRandom = randomOverride ? Buffer.from(randomOverride, 'hex') : randomSource(16);
    if (ourRandom.length !== 16) throw fail(9, `randomSource 返回 ${ourRandom.length}B，应为 16B`, { code: 'BLE_BAD_RANDOM' });
    await write(9, HANDLE.avdtpValue, Buffer.concat([Buffer.from('0100', 'hex'), ourRandom]));
    // 10 OK
    await expectAvdtp(10, '00000100', 'RCV_OK');
    // 11 设备随机（sub 0x0D，16B）
    const keyFrame = await expect(11, (it) => it.handle === HANDLE.avdtpValue && it.buf.length === 20 && it.buf.toString('hex').startsWith('0000020d'), '设备随机数（sub 0x0D）');
    const deviceRandom = Buffer.from(keyFrame.buf.subarray(4, 20));
    // 12 poll
    await write(12, HANDLE.avdtpValue, Buffer.from(CMD.POLL, 'hex'));
    // 13 设备 HMAC（sub 0x0C，32B）
    const infoFrame = await expect(13, (it) => it.handle === HANDLE.avdtpValue && it.buf.length === 36 && it.buf.toString('hex').startsWith('0000020c'), 'remoteInfo（sub 0x0C）');
    const remoteInfo = Buffer.from(infoFrame.buf.subarray(4, 36));
    // 6.5 本地派生 + 校验（这一步不通过，后面别发 —— 发错 ct 会污染设备状态）
    let keys;
    try {
      keys = deriveKeys({ token, ourRandom, deviceRandom });
    } catch (e) {
      throw fail(13, e.message, { code: e.code });
    }
    const expectInfo = expectedRemoteInfo(keys);
    if (!expectInfo.equals(remoteInfo)) {
      throw fail(13, 'remoteInfo 校验不通过：token 错 / 长度错 / 随机数顺序反了（这一步只读，未发任何业务写）', {
        code: 'BLE_TOKEN_MISMATCH',
        expect: `HMAC(devKey, saltInv) = ${mask(expectInfo)}`,
        got: mask(remoteInfo),
      });
    }
    // 14 poll
    await write(14, HANDLE.avdtpValue, Buffer.from(CMD.POLL, 'hex'));
    // 15 声明下一轮
    await write(15, HANDLE.avdtpValue, Buffer.from(CMD.SEND_INFO, 'hex'));
    // 16 RDY
    await expectAvdtp(16, '00000101', 'RCV_RDY(第二轮)');
    // 17 我方 ct
    // ★ 实测更正：抓包里 17 步的 `01 00 04 F2 CB 80 …` 里，`04 F2` **是 HMAC 的前两字节**，不是前缀。
    //   正确帧 = `01 00` + 32B ct（共 34B）。早先按 `01 00 04 F2` + 32B 发 36B，设备回 23 00 00 00（登录失败）。
    const ourConfirm = expectedAppConfirm(keys);
    await write(17, HANDLE.avdtpValue, Buffer.concat([Buffer.from('0100', 'hex'), ourConfirm]));
    // 18 OK
    await expectAvdtp(18, '00000100', 'RCV_OK(第二轮)');
    // 19 登录成功（注意 handle 是 0x0015；失败会回 23 00 00 00，同样要收下再判）
    const ok = await expect(19,
      (it) => it.handle === HANDLE.upnpValue && it.buf.length >= 4 && [0x21, 0x23, 0xe0].includes(it.buf.readUInt8(0)),
      '21/23 00 00 00 登录结果');
    if (ok.buf.readUInt8(0) === 0x23) throw fail(19, '设备回 23 00 00 00：登录失败（通常是 ct 错）', { code: 'BLE_LOGIN_REJECTED' });
    if (ok.buf.readUInt8(0) === 0xe0) {
      // 实测：连续多次登录后设备回 E0 00 00 00（疑似限流/会话数上限），不是我们帧错
      throw fail(19, '设备回 E0 00 00 00：登录被拒（疑似限流/会话数上限，需静默更久或先断开既有会话）', {
        code: 'BLE_LOGIN_REFUSED_E0',
        retryHint: '等待 2–5 分钟（不是 15–30 秒）再试；或让手机端彻底关闭蓝牙/米家后重试',
      });
    }

    return {
      ok: true,
      devKey: keys.devKey,
      appKey: keys.appKey,
      devIv: keys.devIv,
      appIv: keys.appIv,
      ourRandom,
      deviceRandom,
      remoteInfo,
      ourConfirm,
      steps: 19,
      elapsedMs: Date.now() - t0,
      frames,
    };
  } catch (e) {
    if (e instanceof AuthError) {
      if (!e.frames || !e.frames.length) e.frames = frames.slice(-6);
      if (e.step === undefined) e.step = step;
      e.elapsedMs = Date.now() - t0;
      throw annotateBusy(e); // 第 11 步超时 → BLE_DEVICE_BUSY（设备只接受稀疏连接）
    }
    throw new AuthError(`未预期异常：${e.message}`, { step, stepName: STEP_NAMES[step], frames: frames.slice(-6) });
  } finally {
    for (const it of inbox.drain()) {
      frames.push({ step: 19, dir: 'rx-unconsumed', handle: `0x${it.handle.toString(16).padStart(4, '0')}`, hex: hex(it.buf) });
    }
  }
}

/**
 * 现场实测：同一窗口内连续重连时，设备会在第 11 步（sub 0x0D 设备随机数）丢弃新会话。
 * 成功那次前面大约隔了 16 秒。把这种超时翻译成可行动的 BLE_DEVICE_BUSY，而不是泛泛的 auth timeout。
 */
function annotateBusy(err) {
  if (err && err.code === 'BLE_AUTH_TIMEOUT' && err.step === 11) {
    err.code = 'BLE_DEVICE_BUSY';
    err.message = `设备只接受稀疏连接：第 11 步（设备随机数 sub 0x0D）被丢弃，多半是上一次会话刚结束、间隔不足（实测需 ≥15s）。原始信息：${err.message}`;
    err.retryHint = '等待 15–20s 再连，或改成一次连接内多步执行（secure-ctl plan）';
  }
  return err;
}

module.exports = {
  readDeviceInfo,
  annotateBusy,
  HANDLE,
  CMD,
  INFO,
  STEP_NAMES,
  AuthError,
  deriveKeys,
  expectedRemoteInfo,
  expectedAppConfirm,
  verifyToken,
  runAuth,
  createInbox,
  mask,
  hex,
};
