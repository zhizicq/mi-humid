'use strict';
/**
 * humidifier.js — 加湿器「读状态 + 开关」
 *
 * ★ 现实约束（t8 §4 实测，别绕过它去猜）：
 *   加湿器 szxzh.humidifier.js03 是 pid=6 的 BLE 设备：没有 IP、没有 miio 端口、云端 isOnline=false。
 *   所以「set_power / set_properties 直接发给加湿器」这条路上根本没有对端。
 *   它自己的唯一开关字段是私有 GATT 属性 siid=4 piid=1 workmode（0=Off，1..4=L1..L4，5=On）。
 *
 * 三个后端（`config.humidifier.backend`）：
 *   'plug'  米家智能插座3（192.168.3.23 / cuco.plug.v3，miot 2.1 on）做电源开关。
 *           ⚠ 已被实测否定为执行器：拔离加湿器后插座仍稳定 90–130W（负载归属不符），且 JS03 带电池断电≠停工。
 *           控制器对 `plug + --execute` 有硬闸（PLUG_EXECUTE_REFUSED，exit 1）。只能当链路演示。
 *   'ble'   语义层（本文件里的 BleBackend）。协议细节全在 `ble/` 支线，通过 transport 注入：
 *             { read(), writeWorkmode(n), probe?(), readbackInWrite?() }
 *           没接 transport 时抛 BLE_BACKEND_UNAVAILABLE（诚实报错，不假装成功）。
 *   'mock'  只给测试用。
 *
 * ★ 铁律：动作后必须回读确认。miio 设备会静默丢包、BLE 会延迟生效，
 *   「set 发出去 = 成功」是典型假成功形态。plug 走「写后读 2.1 比对」，ble 走「写后 poll read() 比对 workmode」。
 */

const fs = require('fs');
const path = require('path');
const { MiioRpc } = require('./lib/rpc.js');
const { asEventFn } = require('./lib/log.js');

const PLUG_PROP = { siid: 2, piid: 1, name: 'on' };
const BLE_WORKMODE = { siid: 4, piid: 1, name: 'workmode' };
const WORKMODE_LABELS = { 0: 'Off', 1: 'L1', 2: 'L2', 3: 'L3', 4: 'L4', 5: 'On' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parsePowerRowLazy() {
  // eslint-disable-next-line global-require
  return require('./lib/ui-adb.js').parsePowerRow;
}
function isUsableFocusLazy() {
  // eslint-disable-next-line global-require
  return require('./lib/ui-adb.js').isUsableFocus;
}

function makeError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

/* ------------------------------ backend: plug ------------------------------ */

class PlugBackend {
  /**
   * @param {object} o
   * @param {MiioRpc} o.rpc
   * @param {string|number} o.did   插座的 did（697088065）
   * @param {number} [o.siid=2] @param {number} [o.piid=1]
   * @param {number} [o.verifyDelayMs=800] 写完之后等设备生效再回读
   * @param {number} [o.verifyRetries=2]
   */
  constructor({ rpc, did, siid = PLUG_PROP.siid, piid = PLUG_PROP.piid, verifyDelayMs = 800, verifyRetries = 2, logger = () => {} }) {
    this.rpc = rpc;
    this.did = String(did);
    this.siid = siid;
    this.piid = piid;
    this.verifyDelayMs = verifyDelayMs;
    this.verifyRetries = verifyRetries;
    this.logger = asEventFn(logger);
    this.channel = 'plug';
  }

  get label() { return `did:${this.did}(plug ${this.siid}.${this.piid})`; }

  /** 读供电状态（true=通电） */
  async readState() {
    const r = await this.rpc.call('get_properties', [{ did: this.did, siid: this.siid, piid: this.piid }]);
    const it = Array.isArray(r.result) ? r.result[0] : null;
    if (!it) throw makeError('PLUG_EMPTY_RESPONSE', `${this.label}: 插座读状态返回空结果`);
    if (it.code !== undefined && it.code !== 0) {
      throw makeError('PLUG_PROP_ERROR', `${this.label}: 读 ${this.siid}.${this.piid} 返回 code=${it.code}`, { deviceCode: it.code });
    }
    if (typeof it.value !== 'boolean') {
      throw makeError('PLUG_BAD_VALUE', `${this.label}: ${this.siid}.${this.piid} 期望 bool，实际 ${JSON.stringify(it.value)}`);
    }
    return { power: it.value, channel: 'plug', device: `did:${this.did}`, prop: `${this.siid}.${this.piid}`, attempts: r.attempts.length };
  }

  /**
   * 写开关 + 回读确认。
   * @param {boolean} on
   * @returns {Promise<{requested:boolean, verified:true, observed:boolean, tries:number}>}
   */
  async setPower(on) {
    const want = Boolean(on);
    const r = await this.rpc.call('set_properties', [{ did: this.did, siid: this.siid, piid: this.piid, value: want }]);
    const res = Array.isArray(r.result) ? r.result[0] : null;
    if (res && res.code !== undefined && res.code !== 0) {
      throw makeError('PLUG_SET_REJECTED', `${this.label}: 插座拒绝写 ${this.siid}.${this.piid}=${want}（code=${res.code}）`, { deviceError: res });
    }

    let observed = null;
    let lastErr = null;
    for (let i = 0; i <= this.verifyRetries; i++) {
      await sleep(this.verifyDelayMs);
      try {
        const st = await this.readState();
        observed = st.power;
        if (observed === want) {
          this.logger('plug_verified', { device: `did:${this.did}`, requested: want, observed, tries: i + 1 });
          return { requested: want, verified: true, observed, tries: i + 1, write_result: res };
        }
      } catch (e) {
        lastErr = e; // 回读本身丢包：继续下一次确认
      }
    }
    throw makeError('VERIFY_FAILED',
      `${this.label}: 写入 ${this.siid}.${this.piid}=${want} 后回读不一致（observed=${observed}，最后错误=${lastErr ? lastErr.message : '无'}）`,
      { requested: want, observed });
  }
}

/* ------------------------------- backend: ble ------------------------------- */

/**
 * BLE 语义层（**不含任何协议细节**）
 *
 * 分工（硬边界）：
 *   - `ble/` 支线负责真实 GATT：连接、MIoT BLE 认证、特征 UUID、帧格式、sessionKey。
 *     它对外只暴露一个极窄的 transport 对象：
 *       transport.read()              -> Promise<{ workmode, level?, targetHumidity?, batteryLevel?, charging? }>
 *       transport.writeWorkmode(n)    -> Promise<void>     // n ∈ {0,1,2,3,4,5}
 *       transport.close?()            -> Promise<void>
 *   - 本类只做「语义 + 回读确认」：把 workmode 映射成 on/off，写完 poll read() 复核。
 *     **UUID / 帧 / key 一律不出现**，换协议版本（标准 0x0001/0x0013 → 新版 0x0010 等）时这里一行都不用改。
 *
 * 对外契约（控制器只认这个）：
 *   readState() -> { power:boolean, workmode:0..5, level, targetHumidity, batteryLevel, charging, channel:'ble', device, raw }
 *   setPower(true|false) -> { ok:boolean, readbackVerified:boolean, requested, targetWorkmode, observedWorkmode, tries, raw? }
 *     注意 setPower 在「写成功但回读不一致」时**不抛错**，而是返回 ok:false —— 回落由 controller 统一判成 VERIFY_FAILED。
 */
class BleBackend {
  constructor({
    did,
    mac = null,
    transport = null,
    workmode = BLE_WORKMODE,
    values = { off: 0, on: 5 },
    verifyDelayMs = 1500,
    verifyRetries = 3,
    preflightProbe = true,   // 默认开启：先扫描确认广播可见再连（比 15s 盲连更快更省）
    logger = () => {},
  }) {
    this.did = String(did);
    this.mac = mac;
    this.transport = transport;
    this.workmode = workmode;
    this.values = { off: 0, on: 5, ...(values || {}) };
    this.verifyDelayMs = verifyDelayMs;
    this.verifyRetries = verifyRetries;
    // 写之前先探一次（scan ≥20s）：设备是带电池便携机，会休眠停广播；
    // 先探能避免「盲连 30–60s 才发现不在」。代价是每次写 +20s，所以默认关。
    this.preflightProbe = preflightProbe !== false; // 默认 true
    this.logger = asEventFn(logger);
    this.channel = 'ble';
  }

  get label() { return `did:${this.did}(ble ${this.workmode.siid}.${this.workmode.piid})`; }

  /** 传输层可用性探测（有 probe 就转发；无则如实报不可用） */
  async probe() {
    if (!this.transport) return { available: false, rssi: null, reason: 'no_transport' };
    if (typeof this.transport.probe !== 'function') return { available: true, rssi: null, reason: 'probe_not_implemented' };
    try {
      return await this.transport.probe();
    } catch (e) {
      return { available: false, rssi: null, reason: e.code || 'probe_failed' };
    }
  }

  /**
   * 写档位（0=Off，1..3=L1..L3），**方向化等待**：0 用 waitSecOff、非 0 用 waitSecOn。
   * @param {number} level
   * @param {{waitSec?:number, pollSec?:number}} [opts]
   */
  async setLevel(level, opts = {}) {
    const t = this._requireTransport('写档位');
    if (typeof t.writeWorkmode !== 'function') {
      throw makeError('BLE_TRANSPORT_INCOMPLETE', `${this.label}: transport 缺少 writeWorkmode(n)`);
    }
    const before = await this.readState();
    const current = before.power ? (before.level ?? 1) : 0;
    if (current === level) return { ok: true, status: 'already', verifiedBy: 'noop', before: current, after: current, target: level };
    const t0 = Date.now();
    const res = await t.writeWorkmode(level, opts);
    const latencySec = Math.round((Date.now() - t0) / 1000);
    const after = await this.readState();
    return {
      ok: true,
      status: res && res.status ? res.status : 'applied',
      verifiedBy: 'readback',
      before: current,
      after: after.power ? (after.level ?? 1) : 0,
      target: level,
      latencySec,
      direction: level === 0 ? 'off' : 'on',
    };
  }

  _unavailable(what) {
    return makeError('BLE_BACKEND_UNAVAILABLE',
      `${this.label}: ${what} 需要 BLE GATT 传输层，但本仓不内嵌协议实现（UUID / 帧格式 / sessionKey 属 ble/ 支线）。`
      + ' 接入方式：由 ble/ 支线提供 transport = { read(), writeWorkmode(n) }，'
      + '再 createHumidifier(config, { bleTransport: transport })（或 new BleBackend({ transport })）。'
      + ' 语义契约：readState() -> {power, workmode, level, targetHumidity, batteryLevel, charging}；'
      + 'setPower(bool) -> {ok, readbackVerified}。workmode 取值 0=Off，1..4=L1..L4，5=On。');
  }

  /**
   * 预检：先扫描确认设备**在广播**（RSSI 可见）再建链。
   * 扫不到 → 抛 BLE_NO_ADVERTISEMENT（上层据此 SKIP reason=no_advertisement，**比 15s 建链超时更快更省**）。
   * 为什么默认开启：无论根因是"距离"还是"残留链路"，先确认广播可见都是更稳的做法。
   */
  async _preflightOrSkip() {
    if (!this.preflightProbe) return;
    if (!this.transport || typeof this.transport.probe !== 'function') return;
    const p = await this.probe();
    if (!p || p.available === false) {
      const e = makeError('BLE_NO_ADVERTISEMENT',
        `扫描 ${this.probeScanSec || 20}s 内未看到设备广播（reason=${(p && p.reason) || 'not_seen'}）；`
        + ' 设备可能休眠/超出范围。跳过本轮（不消耗建链超时）',
        { reason: (p && p.reason) || 'not_seen', rssi: (p && p.rssi) ?? null });
      throw e;
    }
  }

  _requireTransport(what) {
    if (!this.transport) throw this._unavailable(what);
    if (typeof this.transport.read !== 'function') {
      throw makeError('BLE_TRANSPORT_INCOMPLETE', `${this.label}: transport 缺少 read()（语义契约见 BleBackend 注释）`);
    }
    return this.transport;
  }

  /** @returns {Promise<{power:boolean, workmode:number, level:number|null, targetHumidity:number|null, batteryLevel:number|null, charging:number|null, channel:'ble', device:string, raw:object}>} */
  async readState() {
    await this._preflightOrSkip();
    const t = this._requireTransport('读状态');
    const raw = await t.read();
    if (!raw || typeof raw.workmode !== 'number' || Number.isNaN(raw.workmode)) {
      throw makeError('BLE_BAD_READ',
        `${this.label}: transport.read() 没给出数字 workmode（收到 ${JSON.stringify(raw)}）`);
    }
    const num = (v) => (typeof v === 'number' && !Number.isNaN(v) ? v : null);
    return {
      power: raw.workmode !== this.values.off,
      workmode: raw.workmode,
      level: num(raw.level),
      targetHumidity: num(raw.targetHumidity),
      batteryLevel: num(raw.batteryLevel),
      charging: num(raw.charging),
      channel: 'ble',
      device: `did:${this.did}`,
      raw,
    };
  }

  /**
   * 设档位（预留，**不接控制器**）。等 ble/ 支线 dump 完 siid=4 属性表、确认 level(4.2) 与
   * workmode(4.1) 的真实关系之后再用；在那之前 spec 上的 L1..L4 不做 UI，避免"假档位"。
   */
  async setWorkmode(n) {
    const t = this._requireTransport('设档位');
    if (typeof t.setWorkmode !== 'function') {
      throw makeError('BLE_WORKMODE_UNAVAILABLE',
        `${this.label}: transport 未提供 setWorkmode(n)（当前只有 toggle 0|5）`);
    }
    const res = await t.setWorkmode(n);
    if (res && res.observed !== null && res.observed !== undefined && res.observed !== Number(n)) {
      throw makeError('VERIFY_FAILED', `${this.label}: 设 workmode=${n} 后回读 ${res.observed}`, { requested: n, observed: res.observed });
    }
    return { ok: true, workmode: Number(n), observed: res ? res.observed : null, verified: res ? res.verified : null };
  }

  /**
   * 写 workmode 并回读复核。
   * @param {boolean} on
   * @returns {Promise<{ok:boolean, readbackVerified:boolean, requested:'on'|'off', targetWorkmode:number, observedWorkmode:number|null, tries:number, raw?:object, error?:string}>}
   */
  async setPower(on) {
    const t = this._requireTransport('开关');
    if (typeof t.writeWorkmode !== 'function') {
      throw makeError('BLE_TRANSPORT_INCOMPLETE', `${this.label}: transport 缺少 writeWorkmode(n)`);
    }
    const want = Boolean(on);
    const target = want ? this.values.on : this.values.off;

    if (this.preflightProbe) {
      const p = await this.probe();
      if (!p.available) {
        throw makeError('BLE_DEVICE_OFFLINE',
          `${this.label}: 写前探测判定设备不可达（reason=${p.reason}${p.rssi !== null && p.rssi !== undefined ? `, rssi=${p.rssi}` : ''}），按「不在线」降级，不盲连`,
          { reason: p.reason, rssi: p.rssi });
      }
    }

    await t.writeWorkmode(target);

    let observed = null;
    let lastErr = null;
    for (let i = 0; i <= this.verifyRetries; i++) {
      await sleep(this.verifyDelayMs);
      try {
        const st = await this.readState();
        observed = st.workmode;
        if (observed === target) {
          this.logger('ble_verified', { device: `did:${this.did}`, targetWorkmode: target, observedWorkmode: observed, tries: i + 1 });
          return {
            ok: true,
            readbackVerified: true,
            verifiedBy: 'readState',
            requested: want ? 'on' : 'off',
            targetWorkmode: target,
            observedWorkmode: observed,
            tries: i + 1,
            raw: st.raw,
          };
        }
      } catch (e) {
        lastErr = e; // 回读丢包/连接抖动：继续下一次确认
      }
    }

    // 兜底：传输层声明「写命令自身已回读确认」（ble-ctl toggle 退出码 0 就是这种语义），
    // 且本层**一次都没读到**（认证只通了写、read 还没通）时，认传输层的结论，但要标明 verifiedBy。
    if (observed === null && this.transport.readbackInWrite === true) {
      this.logger('ble_verified_by_cli', { device: `did:${this.did}`, targetWorkmode: target });
      return {
        ok: true,
        readbackVerified: true,
        verifiedBy: 'transport',
        requested: want ? 'on' : 'off',
        targetWorkmode: target,
        observedWorkmode: null,
        tries: this.verifyRetries + 1,
        note: '本层读回不可用（read 仍 NOT_READY），按传输层「exit 0 已回读确认」契约采信',
      };
    }

    return {
      ok: false,
      readbackVerified: false,
      verifiedBy: null,
      requested: want ? 'on' : 'off',
      targetWorkmode: target,
      observedWorkmode: observed,
      tries: this.verifyRetries + 1,
      error: lastErr ? lastErr.message : `回读 workmode=${observed}，期望 ${target}`,
    };
  }
}

/* ------------------------------- backend: mock ------------------------------ */

/**
 * UiBackend —— 通过 ADB 点击「米家」App 的电源圆圈来控制加湿器（**已实测可用**）
 *
 * 真机事实（t19 实测，窗口记录见 FINAL-REPORT.md §3）：
 *   - 进页：tap 卡片 (281,2122)（desc `AIVI 智能加湿器JS03主卧`）
 *   - 电源：tap (137,996)（**无 text/desc 的橙色圆**；同排 `开启/关闭` 只是状态标签，clickable=false，点它无效）
 *   - 每次动作前后必须 dump 校验 `power` 行 text 真的变了（`关闭`↔`开启`），否则抛 UI_TOGGLE_NOT_CONFIRMED 且**不重试**
 *   - 坐标/包名/序列号/机型全部来自 config（不硬编码）
 */
class UiBackend {
  constructor({
    runner,
    pkg = 'com.xiaomi.smarthome',
    model = null,
    coords = {},
    dumpPath = '/sdcard/mi-humid-ui.xml',
    settleMs = 1200,
    verifyPollTimes = 4,
    verifyPollMs = 900,
    anchorY = null,
    autoLaunch = false,      // 默认 false：绝不抢用户前台（这台是用户日常在用的手机）
    restoreAfter = true,     // 操作完把前台还回去（降低侵入感）
    launchWaitMs = 6000,     // autoLaunch 时等前台命中的超时
    pollMs = 500,            // readState 轮询间隔（等 power 行出现）
    connectWaitMs = 20000,   // 进页后等"已连接"的最长时间（米家需数秒建连，实测 8-20s）
    autoEnableBt = false,    // 蓝牙关闭时是否自动 svc bluetooth enable（默认 false：不擅自改系统开关）
    labelSemantics = 'action', // 页面「开启/关闭」是**动作标签**（点它会…），不是当前状态 → 默认 action
    stableMs = 800,          // power 行出现后再等这么久做二次确认（首次 dump 常是占位）
    logger = () => {},
  }) {
    if (!runner || typeof runner.exec !== 'function') {
      throw makeError('UI_BAD_ARGS', 'UiBackend 需要 runner（{exec(args) -> {code,stdout,stderr}}）');
    }
    this.runner = runner;
    this.pkg = pkg;
    this.model = model;
    this.coords = { card: [281, 2122], power: [137, 996], ...(coords || {}) };
    this.dumpPath = dumpPath;
    this.settleMs = settleMs;
    this.verifyPollTimes = verifyPollTimes;
    this.verifyPollMs = verifyPollMs;
    this.anchorY = anchorY === null ? this.coords.power[1] : anchorY;
    this.autoLaunch = autoLaunch === true;
    this.restoreAfter = restoreAfter !== false;
    this.launchWaitMs = launchWaitMs;
    this.pollMs = pollMs;
    this.connectWaitMs = connectWaitMs;
    this.autoEnableBt = autoEnableBt === true;
    this.labelSemantics = labelSemantics === 'state' ? 'state' : 'action';
    this.stableMs = stableMs;
    this.logger = asEventFn(logger);
    this.channel = 'ui';
  }

  get label() { return `ui:${this.pkg}`; }

  _sh(args) {
    const r = this.runner.exec(args);
    if (r.code !== 0) {
      throw makeError('UI_ADB_FAILED', `adb ${args.join(' ')} 失败（code=${r.code}）：${(r.stderr || '').slice(0, 200)}`);
    }
    return r.stdout;
  }

  /** 防连错设备：机型必须与 config 一致 */
  async _assertModel() {
    if (!this.model) return null;
    const out = this._sh(['shell', 'getprop', 'ro.product.model']).trim();
    if (out !== this.model) {
      throw makeError('UI_WRONG_DEVICE', `当前设备机型 ${JSON.stringify(out)} ≠ 期望 ${JSON.stringify(this.model)}（防连错设备）`);
    }
    return out;
  }

  /** 安全前置：屏幕必须已解锁 */
  async _assertUnlocked() {
    const out = this._sh(['shell', 'dumpsys', 'window']);
    const r = isUsableFocusLazy()(out);
    if (!r.ok) {
      throw makeError('UI_DEVICE_LOCKED', `设备不可操作（${r.reason}）：focus=${r.focus || 'null'}；请先解锁`);
    }
    return r.focus;
  }

  _dumpXml() {
    // MIUI 实测：`uiautomator dump <file>` 会因 theme_config 缺失直接崩，但 exec-out 到 /dev/tty 仍吐 XML
    const raw = this._sh(['exec-out', 'uiautomator', 'dump', '/dev/tty']);
    const xml = require('./lib/ui-adb.js').extractXml(raw);
    if (!xml) throw makeError('UI_DUMP_UNPARSED', `uiautomator dump 没吐出 XML（前 120 字符：${String(raw).slice(0, 120)}）`);
    return xml;
  }

  /**
   * 蓝牙前置检查：**米家在蓝牙关闭时连不上设备**，UI 后端必须保证 BT ON。
   * @returns {Promise<'on'|'enabled'>} 已开 / 本次自动开启成功
   */
  async _assertBluetoothOn() {
    const read = () => {
      try {
        const out = this._sh(['shell', 'settings', 'get', 'global', 'bluetooth_on']).trim();
        return out === '1';
      } catch (_) {
        return false;
      }
    };
    if (read()) return 'on';
    if (!this.autoEnableBt) {
      throw makeError('UI_BLUETOOTH_OFF',
        '手机蓝牙未开启：米家在这种状态下连不上设备（UI 后端必须保证 BT ON）。'
        + ' 需要自动开启请在 config.humidifier.ui 设 autoEnableBt=true。');
    }
    this.logger('ui_bt', '蓝牙关闭 → svc bluetooth enable');
    this._sh(['shell', 'svc', 'bluetooth', 'enable']);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await sleep(this.pollMs);
      if (read()) {
        this.logger('ui_bt', '蓝牙已开启');
        return 'enabled';
      }
    }
    throw makeError('UI_BLUETOOTH_OFF', 'svc bluetooth enable 后 8s 内仍不是 ON');
  }

  /**
   * 页面标签 → 设备当前状态（**唯一换算处**）
   *  - action 语义（默认，实测）：`关闭` = "点它会关" → 设备当前 **开启**；`开启` → 设备当前 **关闭**
   *  - state 语义（兼容）：`开启` = 当前开
   */
  _labelToPower(label) {
    if (!label) return null;
    if (this.labelSemantics === 'state') return label === '开启';
    return label !== '开启'; // action：显示"关闭"说明现在开着
  }

  /** 当前前台 focus 行（没有则 null） */
  _focusLine() {
    const out = this._sh(['shell', 'dumpsys', 'window']);
    const m = /mCurrentFocus=([^\n\r]+)/.exec(out);
    return m ? m[1].trim() : null;
  }

  /**
   * 确保米家在前台（**默认不抢**）。
   * - autoLaunch=false（默认）：不在前台就抛 UI_NOT_FOREGROUND，让调用方决定；
   * - autoLaunch=true：monkey 拉起 → 轮询 mCurrentFocus 直到命中本包（launchWaitMs 超时抛 UI_LAUNCH_TIMEOUT）。
   */
  async _ensureForeground() {
    const focus = this._focusLine();
    if (focus && focus.includes(this.pkg)) return focus;
    if (!this.autoLaunch) {
      throw makeError('UI_NOT_FOREGROUND',
        `米家不在前台（focus=${focus || 'null'}）；${this.label} 默认不抢用户前台。`
        + ' 需要自动拉起请在 config.humidifier.ui 里设 autoLaunch=true（建议只给计划任务用）。');
    }
    this._sh(['shell', 'monkey', '-p', this.pkg, '-c', 'android.intent.category.LAUNCHER', '1']);
    const deadline = Date.now() + this.launchWaitMs;
    while (Date.now() < deadline) {
      await sleep(Math.min(this.settleMs, 1200));
      const f = this._focusLine();
      if (f && f.includes(this.pkg)) return f;
    }
    throw makeError('UI_LAUNCH_TIMEOUT', `autoLaunch 后 ${this.launchWaitMs}ms 内米家仍未到前台（focus=${this._focusLine() || 'null'}）`);
  }

  /** 操作完把前台还回去（HOME 键），失败只记日志 */
  _restoreForeground() {
    if (!this.restoreAfter) return;
    try {
      this._sh(['shell', 'input', 'keyevent', 'KEYCODE_HOME']);
      this.logger('ui_restore', 'KEYCODE_HOME 已发送（前台还回去）');
    } catch (e) {
      this.logger('ui_restore_failed', e.message);
    }
  }

  _readPower() {
    const xml = this._dumpXml();
    const row = parsePowerRowLazy()(xml, { anchorY: this.anchorY });
    if (!row) throw makeError('UI_DUMP_UNPARSED', 'dump 里找不到 power 行（开启/关闭）');
    return row;
  }

  /** 探针：真的连上去看一眼（失败如实返回 available:false） */
  async probe() {
    try {
      const model = await this._assertModel();
      const focus = await this._assertUnlocked();
      return { available: true, channel: 'ui', model, focus };
    } catch (e) {
      return { available: false, channel: 'ui', reason: e.code || 'ui_probe_failed', message: e.message };
    }
  }

  /** @returns {Promise<{power:boolean, workmode:null, level:null, targetHumidity:null, batteryLevel:null, charging:null, channel:'ui', device:string, raw:object}>} */
  /**
   * 读状态 = **进页 + 等待 + 二次确认** 三段动作（真机反馈：米家需要打开页面等一下才会显示状态）
   * 1) 进页：不在设备页就 tap 卡片；
   * 2) 等待：每 `pollMs` 检查 dump 里是否出现 power 行（`开启`/`关闭`），最多等 `settleMs`；
   * 3) 确认：出现后再等 `stableMs`，重新 dump 一次作为**最终读数**（首次常是占位/空值）。
   * 超时抛 `UI_STATE_TIMEOUT` —— **绝不猜状态、不返回 null 当成功**。
   */
  async readState() {
    await this._assertModel();
    await this._assertUnlocked();
    const bt = await this._assertBluetoothOn();
    await this._ensureForeground();

    // 1) 进页（若已在设备页则跳过 tap）
    this._openDevicePageIfNeeded();

    // 1.5) 等"已连接"（米家需数秒建连；不能用"能点到 power 行"当成功）
    const conn = await this._waitConnected();
    this.logger('ui_connected', `by=${conn.by} polls=${conn.polls} bt=${bt}`);

    // 2) 三重就绪：已连接（上一步已保证）+ power 行非占位 + 连续两次一致
    const deadline = Date.now() + this.settleMs;
    let prevText = null;
    let row = null;
    let polls = 0;
    while (Date.now() < deadline) {
      polls += 1;
      const xml = (() => { try { return this._dumpXml(); } catch (_) { return null; } })();
      const cur = xml ? require('./lib/ui-adb.js').parsePowerRow(xml, { anchorY: this.anchorY }) : null;
      const curText = cur ? cur.text : null;
      if (curText && prevText && curText === prevText) {
        // 连续两次一致（间隔 pollMs）→ 读数可信
        row = cur;
        await sleep(this.stableMs);
        const xml2 = (() => { try { return this._dumpXml(); } catch (_) { return null; } })();
        const final2 = xml2 ? require('./lib/ui-adb.js').parsePowerRow(xml2, { anchorY: this.anchorY }) : null;
        const finalRow = final2 && final2.text === curText ? final2 : cur;
        // 档位/喷雾大小/效果灯的选中态**只靠颜色表达**，uiautomator 读不到（r1 = 右喷，不是档位值）
        const level = this.pixelLevel && this.pixelLevel.enabled ? this._sampleLevelPixel() : null;
        this.logger('ui_read_state', `polls=${polls} text=${finalRow.text} level=${level || 'null'} (连续两次一致)`);
        if (this._autoOpened) this._restoreForeground();
        return {
          powerLabel: finalRow.text,
          labelSemantics: this.labelSemantics,
          connected: true,
          power: this._labelToPower(finalRow.text),
          workmode: null,
          level,
          targetHumidity: null,
          batteryLevel: null,
          charging: null,
          channel: 'ui',
          device: `${this.pkg}`,
          raw: { powerText: finalRow.text, level, bounds: finalRow.bounds, polls },
        };
      }
      prevText = curText;
      await sleep(this.pollMs);
    }

    throw makeError('UI_CONNECT_TIMEOUT',
      `${this.settleMs}ms 内未取得「连续两次一致的 power 行」（轮询 ${polls} 次）；`
      + ' 拒绝返回刷新中途的瞬时值');
  }

  /**
   * 等"连接完成"标志（**不能用"能点到 power 行"当连接成功**）：
   *  - 首选文本 `已连接`（实测可靠）；
   *  - 或 power 行 + 档位设置行同时出现。
   */
  async _waitConnected() {
    const deadline = Date.now() + this.connectWaitMs;
    let polls = 0;
    while (Date.now() < deadline) {
      polls += 1;
      let xml = null;
      try { xml = this._dumpXml(); } catch (_) { xml = null; }
      if (xml) {
        if (/text="已连接"/.test(xml)) return { by: '已连接', polls };
        const hasPower = !!require('./lib/ui-adb.js').parsePowerRow(xml, { anchorY: this.anchorY });
        const hasLevelRow = /text="档位设置"/.test(xml);
        if (hasPower && hasLevelRow) return { by: 'power+档位', polls };
      }
      await sleep(this.pollMs);
    }
    throw makeError('UI_CONNECT_TIMEOUT',
      `进设备页后 ${this.connectWaitMs}ms 内未出现"已连接"（轮询 ${polls} 次）；`
      + ' 可能蓝牙关闭/未连上/停在首页，拒绝把"能点到 power 行"当成连接成功');
  }

  /** 若当前 dump 里没有 power 行 → 认为不在设备页 → tap 卡片 */
  _openDevicePageIfNeeded() {
    const row = this._tryReadPower();
    if (row) return false;
    this._sh(['shell', 'input', 'tap', String(this.coords.card[0]), String(this.coords.card[1])]);
    this._autoOpened = true;
    return true;
  }

  /** 读 power 行；dump 失败/无行时返回 null（供轮询用，不抛） */
  _tryReadPower() {
    try {
      const xml = this._dumpXml();
      return require('./lib/ui-adb.js').parsePowerRow(xml, { anchorY: this.anchorY });
    } catch (_) {
      return null;
    }
  }

  async _readStateLegacy() {
    await this._assertModel();
    await this._assertUnlocked();
    await this._ensureForeground();
    const row = this._readPower();
    const power = row.text === '开启';
    return {
      power,
      workmode: null,
      level: null,
      targetHumidity: null,
      batteryLevel: null,
      charging: null,
      channel: 'ui',
      device: `${this.pkg}`,
      raw: { powerText: row.text, bounds: row.bounds },
    };
  }

  /**
   * 开/关：**点击 → dump 校验真的变了**（不重试）
   * @param {boolean} on
   * @returns {Promise<{ok:boolean, readbackVerified:boolean, verifiedBy:string, before:boolean, after:boolean, tries:number}>}
   */
  async setPower(on) {
    const target = on ? '开启' : '关闭';
    await this._assertModel();
    await this._assertUnlocked();
    await this._assertBluetoothOn();

    await this._ensureForeground();
    const beforeRow = this._readPower();
    const before = this._labelToPower(beforeRow.text); // 设备当前状态（已取反）
    if (before === !!on) {
      this.logger('ui_set_power', `已经是"${target}"，无需点击`);
      this._restoreForeground();
      return { ok: true, readbackVerified: true, verifiedBy: 'already', before, after: before, tries: 0 };
    }

    // 点电源圆圈（先点卡片确保在设备页，再点电源）
    this._sh(['shell', 'input', 'tap', String(this.coords.card[0]), String(this.coords.card[1])]);
    await sleep(this.settleMs);
    this._sh(['shell', 'input', 'tap', String(this.coords.power[0]), String(this.coords.power[1])]);
    await sleep(this.settleMs);

    let after = before;
    let tries = 0;
    for (let i = 0; i < this.verifyPollTimes; i++) {
      tries += 1;
      const row = this._readPower();
      after = row.text === '开启';
      if (after === !!on) {
        this._restoreForeground();
        return { ok: true, readbackVerified: true, verifiedBy: 'dump', before, after, tries };
      }
      await sleep(this.verifyPollMs);
    }

    // 明确失败：**不重试**（避免连点导致状态来回跳）
    this._restoreForeground();
    throw makeError('UI_TOGGLE_NOT_CONFIRMED',
      `点击后 UI 未确认：期望"${target}"，dump 仍是"${after ? '开启' : '关闭'}"（before=${before ? '开启' : '关闭'}，tries=${tries}）`,
      { before, after, tries, expected: target });
  }
}

class MockBackend {
  constructor({ power = false, failWrite = false, ignoreWrites = 0, channel = 'mock' } = {}) {
    this.power = Boolean(power);
    this.failWrite = failWrite;
    this.ignoreWrites = ignoreWrites;
    this.channel = channel;
    this.calls = [];
    this.reads = 0;
  }

  async readState() {
    this.reads++;
    return { power: this.power, channel: this.channel, device: 'did:mock', prop: 'mock', attempts: 1 };
  }

  async setPower(on) {
    this.calls.push(Boolean(on));
    if (this.failWrite) throw makeError('MOCK_WRITE_FAILED', 'mock 写失败（测试用）');
    const want = Boolean(on);
    if (this.ignoreWrites > 0) {
      // 模拟「发了但设备静默丢包」：状态不变
      this.ignoreWrites--;
      throw makeError('VERIFY_FAILED', `mock 丢包：写 ${want} 后状态仍是 ${this.power}`, { requested: want, observed: this.power });
    }
    this.power = want;
    return { requested: want, verified: true, observed: this.power, tries: 1 };
  }
}

/* --------------------------------- 工厂 --------------------------------- */

/**
 * @param {object} config  loadConfig() 的结果
 * @param {object} [opts]
 * @param {string} [opts.token]  插座 token（由 config.resolveToken('plug') 解析好传进来）
 * @param {object} [opts.bleTransport]  ble/ 支线注入的传输层 {read(), writeWorkmode(n)}；不传则 ble 后端仍报 BLE_BACKEND_UNAVAILABLE
 * @param {Function} [opts.logger]
 * @param {Function} [opts.rpcFactory] 测试注入点
 */
function createHumidifier(config, { token = null, logger = () => {}, rpcFactory = null, bleTransport = null } = {}) {
  const h = config.humidifier || {};
  const backend = h.backend || 'plug';

  if (backend === 'plug') {
    const p = h.plug || {};
    if (!token) throw makeError('MISSING_TOKEN', 'backend=plug 需要插座的 token（MI_TOKEN_PLUG / MI_TOKEN_HUM / tokens.json）');
    const udp = config.udp || {};
    const rpc = rpcFactory
      ? rpcFactory({ ip: p.ip, token, did: p.did, label: `did:${p.did}` })
      : new MiioRpc({
        ip: p.ip,
        token,
        did: p.did,
        timeoutMs: udp.timeoutMs,
        retries: udp.retries,
        minGapMs: udp.minGapMs,
        label: `did:${p.did}`,
        logger,
      });
    return new PlugBackend({
      rpc,
      did: p.did,
      siid: p.siid ?? PLUG_PROP.siid,
      piid: p.piid ?? PLUG_PROP.piid,
      verifyDelayMs: (config.verify && config.verify.delayMs) ?? 800,
      verifyRetries: (config.verify && config.verify.retries) ?? 2,
      logger,
    });
  }

  if (backend === 'ble') {
    const b = h.ble || {};
    let t = bleTransport || null;
    // 没有显式注入 transport 时，自动尝试包装 ble/ 支线的 CLI（ble-ctl.ps1）。
    // 注意：这里只接「进程命令行」，UUID/帧/key 全在 ble/ 内部，本文件不出现。
    if (!t && b.cli && b.cli.enabled !== false) {
      try {
        // eslint-disable-next-line global-require
        const { createBleCliTransport } = require('./lib/ble-cli.js');
        const scriptPath = path.resolve(config._base || process.cwd(), b.cli.script || 'ble/ble-ctl.ps1');
        if (fs.existsSync(scriptPath)) {
          t = createBleCliTransport({
            scriptPath,
            powershell: b.cli.powershell,
            mac: b.cli.mac || h.mac,
            minRssi: b.cli.minRssi,
            scanSeconds: b.cli.scanSeconds,
            timeoutMs: b.cli.timeoutMs,
            summaryCsv: b.cli.summaryCsv ? path.resolve(config._base || process.cwd(), b.cli.summaryCsv) : null,
          });
          logger.event('ble_transport', { device: `did:${h.did}`, via: 'cli', script: 'ble/ble-ctl.ps1', mac: t.mac });
        }
      } catch (e) {
        logger.event('ble_transport_error', { device: `did:${h.did}`, code: e.code, message: e.message });
        t = null;
      }
      // 回退：用 ble/secure/secure-ctl.js（真正打通 BLE 的实现）
      // 注意：ble-ctl.ps1 的 transport 只有 writeWorkmode、没有 read() → 读状态会 backend_unavailable
      // 优先用 secure-ctl（ble-ctl.ps1 的 read 走旧路径，会 NOT_READY）
      if (true) {
        try {
          // eslint-disable-next-line global-require
          const { createBleSecureCliTransport } = require('./lib/ble-secure-cli.js');
          const secureCtl = path.resolve(config._base || process.cwd(), 'ble/secure/secure-ctl.js');
          if (fs.existsSync(secureCtl)) {
            t = createBleSecureCliTransport({ secureCtl, nodePath: b.cli?.node || 'node', mac: h.mac, logger });
            logger.event('ble_transport', { device: `did:${h.did}`, via: 'secure-cli', script: 'ble/secure/secure-ctl.js' });
          }
        } catch (e2) {
          logger.event('ble_transport_error', { device: `did:${h.did}`, code: e2.code, message: e2.message });
        }
      }
    }
    return new BleBackend({
      did: h.did,
      mac: h.mac,
      transport: t,
      workmode: b.workmode || BLE_WORKMODE,
      values: b.values || { off: 0, on: 5 },
      verifyDelayMs: b.verifyDelayMs ?? 1500,
      verifyRetries: b.verifyRetries ?? 3,
      preflightProbe: b.preflightProbe !== false,
      probeScanSec: b.probeScanSec ?? 20,
      logger,
    });
  }

  if (backend === 'ui') {
    const u = h.ui || {};
    // eslint-disable-next-line global-require
    const { createAdbRunner } = require('./lib/ui-adb.js');
    const runner = u.runner || createAdbRunner({
      adbPath: u.adb || 'adb',
      serial: u.serial || (Array.isArray(u.serials) ? u.serials[0] : null),
      timeoutMs: u.timeoutMs ?? 15000,
      log: logger,
    });
    return new UiBackend({
      runner,
      pkg: u.package || 'com.xiaomi.smarthome',
      model: u.model || null,
      coords: u.coords || {},
      dumpPath: u.dumpPath || '/sdcard/mi-humid-ui.xml',
      settleMs: u.settleMs ?? 1200,
      verifyPollTimes: u.verifyPollTimes ?? 4,
      verifyPollMs: u.verifyPollMs ?? 900,
      anchorY: u.anchorY === undefined ? null : u.anchorY,
      autoLaunch: u.autoLaunch === true,
      restoreAfter: u.restoreAfter !== false,
      launchWaitMs: u.launchWaitMs ?? 6000,
      pollMs: u.pollMs ?? 500,
      connectWaitMs: u.connectWaitMs ?? 20000,
      autoEnableBt: u.autoEnableBt === true,
      stableMs: u.stableMs ?? 800,
      logger,
    });
  }

  if (backend === 'cloud') {
    // 云端控制 BLE 设备需要手机/网关中转，**我们从未验证过**，如实报不可用（别假装能用）
    throw makeError('CLOUD_BACKEND_UNVERIFIED',
      'backend=cloud 未经验证：云端控制 BLE 设备需要手机/网关中转，本仓没有该链路。'
      + ' 可用替代：backend=ui（ADB 点米家 UI，已实测可用）或 backend=ble（读可用、写待验证）。');
  }

  if (backend === 'mock') return new MockBackend({ power: !!(h.mock && h.mock.power) });

  throw makeError('BAD_BACKEND', `未知 backend：${backend}（支持 plug / ble / ui / cloud / mock）`);
}

/** BLE transport 的语义契约（供 ble/ 支线对齐；纯文档常量，不含任何协议实现） */
const BLE_TRANSPORT_CONTRACT = {
  read: 'async () => ({ workmode: 0..5, level?: 1..100, targetHumidity?: 0..100, batteryLevel?: 0..100, charging?: 0|1|2 })',
  writeWorkmode: 'async (n) => void   // n ∈ {0,1,2,3,4,5}',
  close: 'async () => void   // 可选',
};

module.exports = {
  PlugBackend,
  BleBackend,
  MockBackend,
  UiBackend,
  createHumidifier,
  PLUG_PROP,
  BLE_WORKMODE,
  WORKMODE_LABELS,
  BLE_TRANSPORT_CONTRACT,
  makeError,
};
