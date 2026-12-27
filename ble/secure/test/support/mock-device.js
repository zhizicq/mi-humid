'use strict';
/**
 * 测试用 mock 设备：完整 19 步握手 + 登录后的业务通道（0x0021 写 / 0x0024 轮询与通知）。
 * 复刻抓包形状，用合成 token（与真设备无关），不碰蓝牙。
 */

const { EventEmitter } = require('events');
const { deriveKeys, expectedRemoteInfo, expectedAppConfirm, CMD, HANDLE } = require('../../auth.js');
const { ccmEncrypt, ccmDecrypt, buildOuter, encodePropsFrame, splitOuter, parsePlain, OPCODE } = require('../../codec.js');

const BIZ = { tx: 0x0021, txCccd: 0x0022, rx: 0x0024, rxCccd: 0x0025 };

function createMockDevice({
  token,
  ourRandom,
  deviceRandom,
  workmode = 3,
  applyWrites = true,
  reportProps = { '4.2': 100, '4.8': 88, '4.9': 0 },
  ackWrites = true,
  dropAckTimes = 0,
  staleSnapshotOnSubscribe = false, // 订阅后设备推一条"写之前的旧状态"快照
  reportWorkmode = true,            // 通知里是否带 piid1
} = {}) {
  const em = new EventEmitter();
  let our = ourRandom || null;
  let keys = null;
  const ensureKeys = () => { if (!keys) keys = deriveKeys({ token, ourRandom: our, deviceRandom }); return keys; };
  const writes = [];
  const polls = [];
  const notifies = [];

  let linkState = 0; // 0=未登录 1=已登录
  let devCcm = 0;    // 设备→主机 CCM 计数器
  let devPlain = 3;  // 明文应用层序号（抓包首帧为 3）
  let rxFromHost = 0; // 主机→设备 CCM 计数器（设备侧期望）
  let polls1 = 0;
  let ackDrops = dropAckTimes;
  let lastBizHex = null; // 米家会连发两遍同一帧：只处理第一遍
  let pushTimer = null;  // 模拟设备 1 Hz 自发推送
  let declared = false;  // 严格模式：本会话本轮是否已收到声明
  const order = [];      // 记录业务通道事件顺序（测试断言用）

  // 设备自发推送一帧快照（真机 1 Hz）
  const pushSnapshot = () => {
    const kk = ensureKeys();
    const items = [...(reportWorkmode ? [{ siid: 4, piid: 1, value: workmode }] : []), ...Object.entries(reportProps).map(([k, v]) => {
      const [siid, piid] = k.split('.').map(Number);
      return { siid, piid, value: v };
    })];
    const plain = encodePropsFrame({ counter: devPlain, flag: 4, opcode: OPCODE.PROP_REPORT, items });
    devPlain += 1;
    emit(BIZ.rx, buildOuter('device->host', devCcm, ccmEncrypt(plain, kk.devKey, kk.devIv, devCcm)));
    devCcm += 1;
  };

  const emit = (handle, buf) => {
    notifies.push({ handle, hex: buf.toString('hex') });
    setImmediate(() => em.emit('notify', handle, buf));
  };

  const F2 = 'f2'.repeat(242);

  async function write(handle, buf) {
    const hex = Buffer.from(buf).toString('hex');
    writes.push({ handle, hex });

    // ---------- 认证段 ----------
    if (handle === HANDLE.upnpValue && hex === CMD.GREETING) { emit(HANDLE.avdtpValue, Buffer.from(`0000040006f2`, 'hex')); return; }
    if (handle === HANDLE.avdtpValue) {
      if (hex === '0000050006f2') { emit(HANDLE.avdtpValue, Buffer.from(`00000401${F2}`, 'hex')); return; }
      if (hex.startsWith('00000501')) return;
      if (hex === CMD.SEND_KEY) { emit(HANDLE.avdtpValue, Buffer.from('00000101', 'hex')); return; }
      if (hex.startsWith('0100') && hex.length === 36) {
        our = Buffer.from(hex.slice(4), 'hex'); // 01 00 + 16B：设备从这里拿到我方随机
        ensureKeys();
        emit(HANDLE.avdtpValue, Buffer.from('00000100', 'hex'));
        emit(HANDLE.avdtpValue, Buffer.concat([Buffer.from('0000020d', 'hex'), deviceRandom]));
        return;
      }
      if (hex === CMD.POLL) {
        polls1 += 1;
        if (polls1 === 1) emit(HANDLE.avdtpValue, Buffer.concat([Buffer.from('0000020c', 'hex'), expectedRemoteInfo(ensureKeys())]));
        return;
      }
      if (hex === CMD.SEND_INFO) { emit(HANDLE.avdtpValue, Buffer.from('00000101', 'hex')); return; }
      if (hex.startsWith('0100') && hex.length === 68) {
        const ct = Buffer.from(hex.slice(4), 'hex'); // 01 00 之后就是 32B ct（没有 04 F2 前缀）
        const expect = expectedAppConfirm(ensureKeys());
        emit(HANDLE.avdtpValue, Buffer.from('00000100', 'hex'));
        if (Buffer.compare(ct, expect) === 0) { linkState = 1; emit(HANDLE.upnpValue, Buffer.from(CMD.LOGIN_OK, 'hex')); }
        else emit(HANDLE.upnpValue, Buffer.from(CMD.LOGIN_ERR, 'hex'));
        return;
      }
      return;
    }

    // ---------- 业务段 ----------
    if (handle === BIZ.rxCccd || handle === BIZ.txCccd) {
      if (staleSnapshotOnSubscribe && handle === BIZ.rxCccd) {
        const stalePlain = encodePropsFrame({
          counter: 9, flag: 4, opcode: OPCODE.PROP_REPORT,
          items: [{ siid: 4, piid: 1, value: workmode }, { siid: 4, piid: 8, value: 88 }],
        });
        const kk0 = ensureKeys();
        emit(BIZ.rx, buildOuter('device->host', devCcm, ccmEncrypt(stalePlain, kk0.devKey, kk0.devIv, devCcm)));
        devCcm += 1;
      }
      if (handle === BIZ.rxCccd) {
        pushSnapshot(); // 订阅后立刻来一帧
        if (!pushTimer) { pushTimer = setInterval(pushSnapshot, 20); pushTimer.unref?.(); } // 20ms 节奏（真机 1Hz）；unref 防止挂住事件循环
      }
      return; // CCCD 写入
    }
    if (handle === BIZ.rx && hex === '00000300') {
      const items = [...(reportWorkmode ? [{ siid: 4, piid: 1, value: workmode }] : []), ...Object.entries(reportProps).map(([k, v]) => {
        const [siid, piid] = k.split('.').map(Number);
        return { siid, piid, value: v };
      })];
      const plain = encodePropsFrame({ counter: devPlain, flag: 4, opcode: OPCODE.PROP_REPORT, items });
      devPlain += 1;
      const kk = ensureKeys();
      emit(BIZ.rx, buildOuter('device->host', devCcm, ccmEncrypt(plain, kk.devKey, kk.devIv, devCcm)));
      devCcm += 1;
      polls.push(hex);
      return;
    }
    if (handle === BIZ.tx && hex === '000000000100') {
      // 写前声明：设备回就绪（严格模式下，不声明就发密文会被丢弃）
      declared = true;
      order.push('declare');
      emit(BIZ.tx, Buffer.from('00000101', 'hex'));
      return;
    }
    if (handle === BIZ.tx && hex.startsWith('0100') && hex.length > 8) {
      if (ackDrops > 0) { ackDrops -= 1; return; } // 帧没送到设备：不推进 counter、不应用、不回 ACK
      if (!declared) {
        // ★ 严格模式：没先声明就发密文 → 设备静默丢弃（真机行为），不 ack
        order.push('cipher-without-declare');
        return;
      }
      if (hex === lastBizHex) { order.push('cipher-dup'); return; } // 重复帧：忽略（真机只回一个 ack）
      lastBizHex = hex;
      order.push('cipher');
      const frame = Buffer.from(hex, 'hex');
      const outer = splitOuter(frame);
      if (ackDrops > 0) { ackDrops -= 1; return; } // 帧没送到设备：不推进 counter、不应用、不回 ACK
      if (outer.counter !== rxFromHost) {
        // 计数器不连续 → 设备侧解密会失败（真实的失败模式）
        throw new Error(`mock: 主机 ccm counter 不连续（期望 ${rxFromHost}，收到 ${outer.counter}）`);
      }
      rxFromHost += 1;
      const kk2 = ensureKeys();
      const plain = ccmDecrypt(outer.body, kk2.appKey, kk2.appIv, outer.counter);
      const parsed = parsePlain(plain);
      const p = parsed.props.find((x) => x.siid === 4 && x.piid === 1);
      if (applyWrites && p) workmode = p.value;
      declared = false; // 每轮写都要重新声明（官方行为）
      if (ackWrites) { order.push('ack'); emit(BIZ.tx, Buffer.from('00000100', 'hex')); }
      return;
    }
    if (handle === BIZ.tx && hex === '00000300') return;
  }

  return {
    on: (evt, cb) => em.on(evt, cb),
    off: (evt, cb) => em.off(evt, cb),
    write,
    close: async () => { if (pushTimer) { clearInterval(pushTimer); pushTimer = null; } },
    ready: Promise.resolve(),
    /** 测试用：直接往 notify 流里塞一帧原始数据 */
    pushRawNotify: (handle, buf) => emit(handle, buf),
    writes,
    get order() { return order.slice(); },
    notifies,
    polls,
    get workmode() { return workmode; },
    get loggedIn() { return linkState === 1; },
    get keys() { return ensureKeys(); },
  };
}

module.exports = { createMockDevice, BIZ };
