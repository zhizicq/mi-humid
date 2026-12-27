#!/usr/bin/env node
'use strict';
/**
 * session.js — 登录 + 业务通道会话（计数器管理 / 轮询 / 写属性 / 回退重试）
 *
 * 配方依据：`ble/capture/crypto-recipe.md`（离线解密 158 帧 + 上行 3 帧实测）
 *
 *   salt    = our16 ‖ dev16      saltInv = dev16 ‖ our16
 *   okm     = HKDF-SHA256(token, salt, "mible-login-info", 64)
 *   devKey=okm[0:16]  appKey=okm[16:32]  devIv=okm[32:36]  appIv=okm[36:40]
 *
 *   下行（设备→我们）：handle 0x0024，`00 00 02 00 <seq LE2> <ct‖tag4>`；key=devKey iv=devIv，nonce 的 counter = **帧里的 seq**
 *   上行（我们→设备）：handle 0x0021，`01 00 <seq LE2> <ct‖tag4>`；key=appKey iv=appIv，counter **从 0 起、独立自增**
 *
 * 两个计数器互不影响：下行按设备给的 seq 走，上行自己数。**混用必 tag 失败**（抓包外层 0/1/2 ↔ 明文 2/3/4 就是这个原因）。
 */

const { runAuth, readDeviceInfo, HANDLE: AUTH_HANDLE } = require('./auth.js');
const { ccmEncrypt, ccmDecrypt, encodeProperty, parsePlain, buildOuter, splitOuter, makeError } = require('./codec.js');

const BIZ = Object.freeze({
  tx: 0x0021,      // 0x001a value：主机写属性
  txCccd: 0x0022,
  rx: 0x0024,      // 0x001b value：轮询 + 设备通知
  rxCccd: 0x0025,
});

const POLL_FRAME = '00000300'; // 实测语义：这是**收到 0x0024 推送后的 ack**，不是轮询请求
const ACK_OK = '00000100';
// 0x0021 上的写前握手（抓包实测，3 条加密写与 3 条声明 1:1 成对）
const DECLARE = '000000000100';   // 声明：我要发 1 条
const DECLARE_RDY = '00000101';   // 设备就绪
const WRITE_ACK = '00000100';     // 写被接受

/**
 * @typedef {object} SessionOptions
 * @property {object} transport       {write(handle,buf), on(evt,cb), off?()}
 * @property {Buffer} token
 * @property {number} [timeoutMs=4000]
 * @property {number} [pollTimeoutMs=2000]
 * @property {number} [txStart=0]     上行 counter 起点（实测从 0）
 * @property {number} [plainStart=2]  明文里的应用层序号起点（实测首帧 2）
 * @property {Function} [log]
 * @property {object} [auth]          已有登录结果（跳过登录，供测试/复用）
 */

function createSession(opts = {}) {
  const {
    transport, token, timeoutMs = 8000, pollTimeoutMs = 2500,
    txStart = 0, plainStart = 2, log = () => {}, auth = null,
  } = opts;
  if (!transport) throw makeError('BLE_BAD_TRANSPORT', 'createSession 需要 transport');

  let keys = auth || null;
  let txCounter = txStart;   // 上行 CCM counter（进 nonce，从 0 起）
  let txPlain = plainStart;  // 明文里的应用层序号
  let rxCounter = null;      // 下行 = 帧里的 seq，不做自维护
  let subscribed = false;
  let lastPlainKey = null; // 上一次被接受快照的「明文 counter + 明文 hash」，用来识别重复/滞后快照
  const retries = [];
  const waiters = [];
  const queue = [];

  const onNotify = (handle, buf) => {
    const item = { handle, buf, at: Date.now() };
    const i = waiters.findIndex((w) => w.match(item));
    if (i >= 0) {
      const [w] = waiters.splice(i, 1);
      clearTimeout(w.timer);
      w.resolve(item);
    } else {
      queue.push(item);
    }
  };
  transport.on('notify', onNotify);

  /** 丢弃队列里已到达但还没消费的通知；返回丢弃条数（写前快照必须丢掉，否则会把旧状态当写后回读） */
  function drain(handle = null) {
    const before = queue.length;
    if (handle === null) queue.length = 0;
    else for (let i = queue.length - 1; i >= 0; i--) if (queue[i].handle === handle) queue.splice(i, 1);
    return before - queue.length;
  }

  function next(match, ms, label) {
    const i = queue.findIndex((it) => match(it));
    if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { match, resolve, reject };
      w.timer = setTimeout(() => {
        const j = waiters.indexOf(w);
        if (j >= 0) waiters.splice(j, 1);
        reject(makeError('BLE_SESSION_TIMEOUT', `等待超时（${ms}ms）：${label}`, { expect: label }));
      }, ms);
      waiters.push(w);
    });
  }

  async function login() {
    if (keys) return keys;
    // 官方在登录**前**先读一次设备信息（capture/handshake-diff.md 第 8 行），登录**后**再读一次（第 30 行）
    const pre = await readDeviceInfo(transport, { label: 'pre' });
    log('READ_DEVINFO', `phase=pre ok=${pre.ok ? 1 : 0}${pre.ok ? ` len=${pre.len}` : ` code=${pre.code}`}`);
    const out = await runAuth({ token, transport, timeoutMs, timeoutMsPerStep: timeoutMs });
    keys = out;
    const post = await readDeviceInfo(transport, { label: 'post' });
    log('READ_DEVINFO', `phase=post ok=${post.ok ? 1 : 0}${post.ok ? ` len=${post.len}` : ` code=${post.code}`}`);
    log('login-ok', `elapsed=${out.elapsedMs}ms`);
    return keys;
  }

  /** 统一包一层：把 transport 的 unknown_handle 翻译成 BLE_BRIDGE_HANDLE_MISSING */
  async function writeGuard(handle, buf) {
    try {
      return await transport.write(handle, buf);
    } catch (e) {
      throw makeError(e.code || 'BLE_WRITE_FAILED', e.message, { handle });
    }
  }

  async function subscribe() {
    if (subscribed) return;
    // 现场：bridge 只认它 map 过的 handle，写 0x0022 会 ERR unknown_handle；可用环境变量跳过订阅（业务通道可能已被 bridge 订阅）
    if (process.env.MI_BLE_SKIP_SUBSCRIBE === '1') { subscribed = true; return; }
    for (const cccd of [BIZ.txCccd, BIZ.rxCccd]) await transport.write(cccd, Buffer.from('0100', 'hex'));
    subscribed = true;
    log('subscribed', '0x0022/0x0025');
  }

  /**
   * 唯一的帧分类依据（全模块只此一处）：
   *   response : 设备对写操作的回执（flag=1 且不含 piid1，实测 11B `0b20020001010407000000`）
   *   snapshot : 状态快照（字段多、长度大，实测 55B / 8 条记录，含 piid1）
   *   unknown  : 其它（保守处理，按 response 跳过）
   */
  function classifyFrame(f) {
    if (!f || !Array.isArray(f.props)) return 'unknown';
    const hasPiid1 = f.props.some((p) => p.piid === 1);
    if (f.flag === 1 && !hasPiid1) return 'response';
    // 快照的判据是"含 piid1 的状态帧"；不要求 count>=5（小 mock / 精简上报可能只有 3-4 条）
    if (hasPiid1) return 'snapshot';
    return 'unknown';
  }

  /** 轮询一次并解密：返回 {props, counter, raw} */
  async function pollRaw({ fresh = false } = {}) {
    await subscribe();
    if (fresh) drain(BIZ.rx); // 需要"最新一帧"时才丢弃积压（写后回读用）
    // 不再发轮询请求：设备自发 1 Hz 推送；我们只等下一帧，收到后回 ack（实测米家就是这么做的）
    const it = await next(
      (x) => x.handle === BIZ.rx && x.buf.subarray(0, 4).toString('hex') === '00000200' && x.buf.length > 10,
      pollTimeoutMs,
      '设备属性帧（0x0024 上 00 00 02 00 …）',
    );
    await writeGuard(BIZ.rx, Buffer.from(POLL_FRAME, 'hex')).catch(() => {}); // 推送 ack（失败不致命）
    const outer = splitOuter(it.buf);
    rxCounter = outer.counter;
    const parsed = ccmDecryptWith(outer);
    // 陈旧判据：明文 counter 与明文内容都和上一次一样 → 设备没给新状态（抓包实证：写 piid1 后两帧快照的 piid1 仍是旧值）
    // 用「记录区内容指纹」做 key：头部 counter 会变（474 → 3），算进去会让同一份状态被误判成新读数
    const key = parsed.contentHash;
    const stale = key === lastPlainKey;
    const frame = { ...parsed, counter: outer.counter, raw: it.buf.toString('hex'), at: it.at, src: 'poll', stale };
    frame.frameClass = classifyFrame(frame);
    return frame;
  }

  /**
   * 对外唯一的读入口：**保证返回快照帧**（回执/未知帧在内部跳过，最多跳 maxSkip 帧）。
   * 任何读函数都必须走这里，不允许直接调 pollRaw —— 这是结构性约束。
   */
  async function pollOnce({ fresh = false, maxSkip = 6 } = {}) {
    let skipped = 0;
    let f = await pollRaw({ fresh });
    while (classifyFrame(f) !== 'snapshot' && skipped < maxSkip) {
      skipped += 1;
      log('skip-frame', `class=${classifyFrame(f)} len=${f.len} flag=${f.flag}（继续等快照）`);
      f = await pollRaw({ fresh: false });
    }
    f.skippedFrames = skipped;
    return f;
  }

  /** 把一帧登记为「当前有效读数」（readProps 在采用后才调用） */
  function acceptFrame(f) {
    lastPlainKey = f.contentHash;
  }

  /** 仅供测试/诊断：重置陈旧判据 */
  function resetStale() { lastPlainKey = null; }

  /** 下行解密：先用 devKey/devIv（配方），失败再试 appKey/appIv（方向兜底） */
  function ccmDecryptWith(outer) {
    const tries = [
      ['devKey', keys.devKey, keys.devIv],
      ['appKey', keys.appKey, keys.appIv],
    ];
    let last = null;
    for (const [name, k, iv] of tries) {
      try {
        const plain = ccmDecrypt(outer.body, k, iv, outer.counter);
        return { keyName: name, ...parsePlain(plain) };
      } catch (e) { last = e; }
    }
    throw makeError('BLE_BIZ_DECRYPT_FAILED',
      `设备属性帧解密失败（counter=${outer.counter}，两个方向都试过）：${last ? last.message : ''}`,
      { raw: outer.body.toString('hex') });
  }

  /**
   * 写一条属性（只允许 siid=4；调用方负责 piid 白名单）。
   * 被拒（写失败 / 设备不回 ACK / tag 校验失败）时：**回退 counter 并重试一次**，记录到 retries。
   */
  async function writeProperty(piid, value, { siid = 4, needAck = true, declare = true, maxAttempts = 2, doubleWrite = true, doubleWriteGapMs = 14 } = {}) {
    await login();
    await subscribe();
    const attempts = [];
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const ccm = txCounter;
      const plainCtr = txPlain;
      const plain = encodeProperty(siid, piid, value, { counter: plainCtr });
      const ct = ccmEncrypt(plain, keys.appKey, keys.appIv, ccm);
      const frame = buildOuter('host->device', ccm, ct);
      try {
        // ★ 写前声明：官方实测必须先发 `00 00 00 00 01 00` 并等到 `00 00 01 01`，否则设备静默丢帧
        if (declare) {
          await writeGuard(BIZ.tx, Buffer.from(DECLARE, 'hex'));
          await next((x) => x.handle === BIZ.tx && x.buf.subarray(0, 4).toString('hex') === DECLARE_RDY, pollTimeoutMs, '写前声明就绪（00 00 01 01）')
            .catch((e) => { throw makeError('BLE_DECLARE_NO_READY', `写 4.${piid} 前声明未获设备就绪：${e.message}`); });
        }
        await writeGuard(BIZ.tx, frame);
        if (doubleWrite) {
          await new Promise((r) => setTimeout(r, doubleWriteGapMs));
          await writeGuard(BIZ.tx, frame);
        }
        if (needAck) {
          await next((x) => x.handle === BIZ.tx && x.buf.subarray(0, 4).toString('hex') === ACK_OK, pollTimeoutMs, '业务通道 ACK')
            .catch((e) => { throw makeError('BLE_WRITE_NO_ACK', `写 4.${piid}=${value} 后没有 ACK：${e.message}`); });
        }
        // 写后把设备回的全部通知原样收下来（判"有没有进业务层"的唯一依据）
        const postWrite = await collectPostWrite({ windowMs: 700, max: 4 });
        const sawPropertyResponse = postWrite.some((f) => f.class === 'response' && f.tlv && f.tlv.piid !== null);

        txCounter += 1; // 成功才推进
        txPlain += 1;
        attempts.push({ attempt, ccm, plainCtr, ok: true });
        return {
          ok: true,
          acked: needAck,
          // ack 是被 writeProperty 的等待逻辑消费掉的，不会出现在 postWrite 里 ——
          // 没有 postWrite 业务帧时不能据此说"什么都没收到"
          ackConsumedByWaiter: needAck,
          contaminated: collectPostWrite.lastContaminated === true,
          ccmCounter: ccm,
          plainCounter: plainCtr,
          frame: frame.toString('hex'),
          attempts,
          postWrite,
          sawPropertyResponse,
        };
      } catch (e) {
        // 回退：counter 不推进，重试同一组序号（设备侧没收到/没接受，序号必须复用）
        attempts.push({ attempt, ccm, plainCtr, ok: false, code: e.code, message: e.message });
        retries.push({ piid, value, ccm, code: e.code, message: e.message });
        log('write-retry', `attempt=${attempt} ccm=${ccm} code=${e.code}`);
        if (attempt === maxAttempts) {
          throw makeError(e.code || 'BLE_WRITE_FAILED', `写 4.${piid}=${value} 失败（已重试 ${maxAttempts - 1} 次，counter 回退复用）：${e.message}`, { attempts });
        }
      }
    }
    throw makeError('BLE_WRITE_FAILED', '不可达分支');
  }

  /** 读若干属性，凑齐或轮询次数用尽为止；返回 {props, missing, polls} */
  async function readProps(piids, { maxPolls = 6, siid = 4, fresh = false } = {}) {
    await login();
    await subscribe();
    const wanted = piids.map((p) => (String(p).includes('.') ? String(p) : `${siid}.${p}`));
    const got = {};
    const staleOnly = {}; // key -> true 表示该值只来自重复快照
    const seen = [];
    for (let i = 0; i < maxPolls; i++) {
      const f = await pollOnce({ fresh });
      seen.push({ counter: f.counter, src: f.src, stale: f.stale, hash: f.contentHash, props: f.props.map((p) => `${p.siid}.${p.piid}=${p.value}`) });
      if (f.stale) {
        // 重复快照：不当作"新读数"，但把「最后已知值」记下来并标来源 stale —— 下游能区分
        // 「没读到」和「只读到旧值」，后者不构成"写失败"的证据。
        for (const p of f.props) {
          const k = `${p.siid}.${p.piid}`;
          if (p.value !== null && got[k] === undefined) { got[k] = p.value; staleOnly[k] = true; }
        }
        continue;
      }
      acceptFrame(f);
      for (const p of f.props) {
        const k = `${p.siid}.${p.piid}`;
        if (p.value !== null) got[k] = p.value;
      }
      if (wanted.every((k) => got[k] !== undefined)) break;
    }
    const missing = wanted.filter((k) => got[k] === undefined);
    // 设备在重发同一份缓存时，会被 STALE 过滤掉 → 这里显式告知调用方，别把"无回读"当成"写入失败"
    const sawOnlyStale = seen.length > 0 && seen.every((x) => x.stale);
    const sources = {};
    for (const k of Object.keys(got)) sources[k] = staleOnly[k] ? 'stale' : 'poll';
    return { props: got, missing, polls: seen.length, frames: seen, sources, sawOnlyStale };
  }

  /**
   * 写后收集**全部**通知（不只看那条 ack）。
   * 目的：MIoT 的 set-property 业务结果应当是一条带 `siid/piid/code` 的响应帧；
   * 只收到 `00 00 01 00` 而没有任何响应帧，说明命令**没进业务层**（通道/帧问题），不是"被拒绝"。
   * @returns {Promise<Array<{class:string, len:number, flag:number, hex:string, tlv:object|null}>>}
   */
  async function collectPostWrite({ windowMs = 700, max = 6 } = {}) {
    const out = [];
    const deadline = Date.now() + windowMs;
    while (out.length < max && Date.now() < deadline) {
      const remain = deadline - Date.now();
      if (remain <= 0) break;
      let it;
      try {
        it = await next(() => true, remain, '写后通知');
      } catch (_) {
        break; // 超时：没有更多通知
      }
      // 只认业务通道（0x0021/0x0024 及其 CCCD）；认证通道 0x0015/0x0018 的通知不是业务帧
      // ★ 收到业务推送必须回 ack（00000300 → 0x0024）；设备 1Hz 推送受 ack 门控，不回 ack 它就停推 →
      //   随后的 readAll 等不到帧 → BLE_SESSION_TIMEOUT（实测 toggle 2：N 0024 000002000200… 后再无推送）
      if (it.handle === BIZ.rx && it.buf.length >= 4 && it.buf.subarray(0, 4).toString('hex') === '00000200') {
        try {
          await writeGuard(BIZ.rx, Buffer.from(POLL_FRAME, 'hex'));
        } catch (_) { /* ignore */ }
      }
      const BIZ_HANDLES = [0x0021, 0x0022, 0x0024, 0x0025];
      if (!BIZ_HANDLES.includes(it.handle)) {
        out.push({ channel: 'other', class: 'other-channel', handle: `0x${it.handle.toString(16).padStart(4, '0')}`, len: it.buf.length, flag: null, hex: it.buf.toString('hex'), tlv: null });
        continue;
      }
      let outer;
      try { outer = splitOuter(it.buf); } catch (_) {
        out.push({ class: 'undecryptable', handle: `0x${it.handle.toString(16).padStart(4, '0')}`, len: it.buf.length, flag: null, hex: it.buf.toString('hex'), tlv: null });
        continue;
      }
      let parsed = null;
      try { parsed = ccmDecryptWith(outer); } catch (_) { parsed = null; }
      const tlv = parsed && parsed.props && parsed.props.length
        ? { siid: parsed.props[0].siid, piid: parsed.props[0].piid, len: parsed.props[0].len, type: parsed.props[0].type, value: parsed.props[0].value }
        : null;
      out.push({
        channel: 'business',
        class: parsed ? classifyFrame(parsed) : 'undecryptable',
        handle: `0x${it.handle.toString(16).padStart(4, '0')}`,
        len: it.buf.length,
        flag: parsed ? parsed.flag : null,
        hex: it.buf.toString('hex'),
        tlv,
      });
    }
    // 污染标记：采集窗口里出现过认证/其它通道的帧（0x0018 的 F2 块、登录回帧等）
    Object.defineProperty(out, 'contaminated', {
      value: out.some((f) => f.channel === 'other'),
      enumerable: false,
    });
    return out;
  }

  /**
   * 链路层判定（**只读、零写**）：尝试读"受保护"特征，看 ATT 返回码。
   *  - 0x05 Insufficient Authentication / 0x0F Insufficient Encryption → 链路未加密/未认证
   *  - 0x00 → 该特征不需要加密，不能证明什么
   *  - 其它 → 原样记录
   * 传输层若不支持 read（当前 GattTool 只实现 write），如实返回 unsupported，不假装成功。
   */
  async function linkCheck({ handles = [0x0027, 0x001e, 0x001b] } = {}) {
    const out = [];
    for (const h of handles) {
      if (typeof transport.read !== 'function') {
        out.push({ handle: h, code: 'READ_UNSUPPORTED', note: 'transport 未实现 read()' });
        continue;
      }
      try {
        const buf = await transport.read(h);
        out.push({ handle: h, code: 0, len: buf ? buf.length : 0 });
      } catch (e) {
        out.push({ handle: h, code: e.attCode || e.code || 'ERR', message: e.message });
      }
    }
    const anyUnsupported = out.every((x) => x.code === 'READ_UNSUPPORTED');
    return { ok: !anyUnsupported, results: out };
  }

  /**
   * 复刻米家 0x0027 上的六帧 info 交换（设备自报 SN/型号）。
   * 每帧**等设备回包再发下一帧**，超时 1500ms；失败不中断主流程（登录不依赖它）。
   * 回包只解析 ASCII 文本，打一行 DEVINFO。
   */
  async function mirrorSequence({ strictMirror = true, timeoutMs = 1500 } = {}) {
    if (!strictMirror) return { ok: true, skipped: true, steps: [] };
    const FRAMES = ['00', '080100', '080111', '080122', '080133', '03'];
    const steps = [];
    for (const hex of FRAMES) {
      try {
        await writeGuard(0x0027, Buffer.from(hex, 'hex'));
        const it = await next((x) => x.handle === 0x0027, timeoutMs, 'mirror-0x0027');
        const ascii = it.buf.toString('latin1').replace(/[^ -~]/g, '.');
        steps.push({ sent: hex, recv: it.buf.toString('hex'), ascii, ok: true });
        log('MIRROR', `step=0x0027:${hex} recv=${it.buf.toString('hex')} ascii="${ascii}"`);
      } catch (e) {
        steps.push({ sent: hex, ok: false, code: e.code || 'TIMEOUT', message: e.message });
        log('MIRROR_STEP_FAILED', `step=0x0027:${hex} code=${e.code || 'TIMEOUT'}`);
        break;
      }
    }
    const sn = steps.map((x) => x.ascii || '').join('');
    log('DEVINFO', `sn="${sn}" model="${(steps.find((x) => x.sent === '03') || {}).ascii || ''}"`);
    return { ok: steps.every((x) => x.ok), steps, sn };
  }

  /**
   * 链路统计：**只监听不消费**，统计 ch0024 上快照帧的到达节奏。
   * 设备标称 1Hz；loss = 1 - recv/expected（expected = dur 秒 × 1Hz，**估算方式**）。
   * 中途断开只记录 LINKSTAT_DISCONNECT，**不自动重连**（先测断连本身）。
   * @returns {Promise<{dur:number,recv:number,expected:number,loss:number,maxGap:number,avgGap:number,gaps:Array,disconnect:object|null}>}
   */
  async function linkStat({ seconds = 300, snapshotHandle = BIZ.rx } = {}) {
    const stamps = [];
    let disconnect = null;
    const onNotify = (handle) => {
      if (handle === snapshotHandle) stamps.push(Date.now());
    };
    const onClose = (why) => { disconnect = { at: (Date.now() - t0) / 1000, reason: String(why || 'closed') }; };

    const t0 = Date.now();
    // RSSI 是把"位置"变成数字的唯一办法；GattTool 目前不暴露连接后 RSSI → 如实记 n/a
    const rssiSamples = [];
    const sampleRssi = () => {
      try {
        if (typeof transport.getRssi === 'function') {
          const v = transport.getRssi();
          if (typeof v === 'number' && Number.isFinite(v)) rssiSamples.push(v);
        }
      } catch (_) { /* 忽略 */ }
    };
    sampleRssi();
    const rssiTimer = setInterval(sampleRssi, 10000);
    rssiTimer.unref?.();
    transport.on('notify', onNotify);
    transport.on('close', onClose);
    try {
      await new Promise((r) => setTimeout(r, seconds * 1000));
    } finally {
      clearInterval(rssiTimer);
      transport.off?.('notify', onNotify);
      transport.off?.('close', onClose);
    }

    const expected = seconds; // 1Hz 估算
    const recv = stamps.length;
    const gaps = [];
    for (let i = 1; i < stamps.length; i += 1) {
      const g = (stamps[i] - stamps[i - 1]) / 1000;
      if (g > 2) gaps.push({ at: (stamps[i] - t0) / 1000, gap: g });
    }
    const maxGap = gaps.reduce((m, x) => Math.max(m, x.gap), 0);
    const avgGap = recv > 1 ? (stamps[recv - 1] - stamps[0]) / 1000 / (recv - 1) : 0;
    const loss = Math.max(0, 1 - recv / expected);
    const rssi = rssiSamples.length
      ? { min: Math.min(...rssiSamples), max: Math.max(...rssiSamples), avg: Math.round(rssiSamples.reduce((a, b) => a + b, 0) / rssiSamples.length), n: rssiSamples.length }
      : null;
    return { dur: seconds, recv, expected, loss, maxGap, avgGap, gaps, disconnect, rssi };
  }

  /** 校准明文 counter（设备侧可能是全局单调，写前按快照 counter+1 对齐） */
  function setPlainCounter(n) {
    if (Number.isInteger(n) && n > 0) txPlain = n;
    return txPlain;
  }

  function close() {
    transport.off?.('notify', onNotify);
    for (const w of waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(makeError('BLE_SESSION_CLOSED', '会话已关闭'));
    }
  }

  return {
    login,
    readProps,
    drain,
    resetStale,
    collectPostWrite,
    setPlainCounter,
    classifyFrame,
    linkCheck,
    mirrorSequence,
    linkStat,
    writeProperty,
    pollOnce,
    subscribe,
    close,
    get keys() { return keys; },
    get counters() { return { txCounter, txPlain, rxCounter }; },
    get retries() { return retries.slice(); },
  };
}

module.exports = { createSession, BIZ, POLL_FRAME, ACK_OK, DECLARE, DECLARE_RDY, WRITE_ACK };
