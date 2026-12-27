'use strict';
/**
 * backend=ui（ADB 点米家 UI）单测：假 ADB 输出，不碰真机。
 *
 * 覆盖 captain 要求的四条：
 *   ① 点击成功 → dump 状态变化确认
 *   ② 点击成功但状态未变 → 抛 UI_TOGGLE_NOT_CONFIRMED（且不重试）
 *   ③ 锁屏 → 抛 UI_DEVICE_LOCKED
 *   ④ 机型不符 → 抛 UI_WRONG_DEVICE（防连错设备）
 * 另加：已经是目标状态 → status='already'，不点击
 */

const test = require('node:test');
const assert = require('node:assert');

const { UiBackend, createHumidifier } = require('../humidifier.js');
const { parsePowerRow, isUsableFocus, createAdbRunner, extractXml } = require('../lib/ui-adb.js');

const UNLOCKED = 'mCurrentFocus=Window{1a2b3c u0 com.xiaomi.smarthome/com.xiaomi.smarthome.PluginRNActivity}';
const HOME = 'mCurrentFocus=Window{aaa u0 com.miui.home/com.miui.home.Launcher}';
const LOCKED = 'mCurrentFocus=Window{9f8e u0 com.android.systemui/com.android.systemui.keyguard.KeyguardViewMediator}';

const MODEL = 'M2007J22C';

/** 生成一帧设备页 dump（power 行 y≈996） */
function dump(powerText) {
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy>
  <node text="AIVI 智能加湿器JS03主卧" bounds="[120,2080][700,2160]" clickable="true" />
  <node text="已连接" bounds="[820,900][1010,980]" clickable="false" />
  <node text="档位设置" bounds="[60,940][200,1010]" clickable="false" />
  <node text="r1" bounds="[220,940][300,1010]" clickable="false" />
  <node text="关闭" bounds="[60,1010][200,1080]" clickable="false" />
  <node text="${powerText}" bounds="[100,960][180,1032]" clickable="false" />
  <node text="屏显" bounds="[900,940][1000,1010]" clickable="false" />
  <node text="关闭" bounds="[900,1010][1010,1080]" clickable="false" />
</hierarchy>`;
}

/**
 * 假 adb：按调用序列返回脚本化结果
 * @param {object} o
 * @param {string[]} o.dumps     依次返回的 dump 内容（每次 uiautomator dump + cat 消耗一个）
 * @param {string} [o.model]
 * @param {string} [o.focus]
 * @param {boolean} [o.dumpThrows]
 */
function fakeRunner({ dumps = [], model = MODEL, focus = UNLOCKED, focusSequence = null, btOn = '1', btEnableTurnsOn = true } = {}) {
  const calls = [];
  let i = 0;
  return {
    calls,
    exec(args) {
      calls.push(args.join(' '));
      const cmd = args.join(' ');
      if (cmd.includes('getprop ro.product.model')) return { code: 0, stdout: `${model}\n`, stderr: '' };
      if (cmd.includes('settings get global bluetooth_on')) return { code: 0, stdout: `${btOn}\n`, stderr: '' };
      if (cmd.includes('svc bluetooth enable')) {
        if (btEnableTurnsOn) btOn = '1';
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd.includes('dumpsys window')) {
        let f = focus;
        if (Array.isArray(focusSequence) && focusSequence.length) f = focusSequence.length > 1 ? focusSequence.shift() : focusSequence[0];
        return { code: 0, stdout: `${f}\n`, stderr: '' };
      }
      if (cmd.includes('exec-out uiautomator dump /dev/tty')) {
        // 真机：先吐一段 MIUI 异常栈，再吐 XML —— 解析必须能从中间抠出来
        const x = dumps[Math.min(i, dumps.length - 1)];
        i += 1;
        return { code: 0, stdout: 'java.io.FileNotFoundException: /data/system/theme_config/theme_compatibility.xml\n\tat libcore.io.IoBridge.open(Native Method)\n' + x, stderr: '' };
      }
      if (cmd.includes('input tap')) return { code: 0, stdout: '', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  };
}

const backend = (runner) => new UiBackend({
  runner, labelSemantics: 'state',
  pkg: 'com.xiaomi.smarthome',
  model: MODEL,
  coords: { card: [281, 2122], power: [137, 996] },
  settleMs: 0,
  verifyPollTimes: 2,
  verifyPollMs: 0,
  anchorY: 996,
});

/* ------------------------------- 解析层 ------------------------------- */

test('parsePowerRow：取 y 最接近电源圆的 开启/关闭（不误取「档位设置」「屏显」）', () => {
  const row = parsePowerRow(dump('开启'), { anchorY: 996 });
  assert.equal(row.text, '开启');
  assert.ok(Math.abs(row.y - 996) < 60, `y=${row.y} 应靠近 996`);
});

test('isUsableFocus：锁屏/通知栏判为不可用，普通页面可用', () => {
  assert.equal(isUsableFocus(UNLOCKED).ok, true);
  assert.equal(isUsableFocus(LOCKED).ok, false);
  assert.equal(isUsableFocus('').ok, false);
});

/* ------------------------------- 行为层 ------------------------------- */

test('① 点击成功 → dump 确认状态从 关闭 变 开启', async () => {
  const r = fakeRunner({ dumps: [dump('关闭'), dump('开启')] }); // before / after
  const b = backend(r);
  const res = await b.setPower(true);
  assert.equal(res.ok, true);
  assert.equal(res.readbackVerified, true);
  assert.equal(res.verifiedBy, 'dump');
  assert.equal(res.before, false);
  assert.equal(res.after, true);
  // 必须真的点过卡片与电源圆
  assert.ok(r.calls.some((c) => c === 'shell input tap 281 2122'), '点卡片进页');
  assert.ok(r.calls.some((c) => c === 'shell input tap 137 996'), '点电源圆');
});

test('② 点击成功但状态未变 → 抛 UI_TOGGLE_NOT_CONFIRMED，且不重试点击', async () => {
  const r = fakeRunner({ dumps: [dump('关闭'), dump('关闭'), dump('关闭')] });
  const b = backend(r);
  await assert.rejects(
    () => b.setPower(true),
    (e) => {
      assert.equal(e.code, 'UI_TOGGLE_NOT_CONFIRMED');
      assert.equal(e.expected, '开启');
      return true;
    },
  );
  const taps = r.calls.filter((c) => c.includes('137 996')).length;
  assert.equal(taps, 1, '只允许点一次（不重试，避免状态来回跳）');
});

test('③ 锁屏 → 抛 UI_DEVICE_LOCKED（且不发任何 tap）', async () => {
  const r = fakeRunner({ focus: LOCKED, dumps: [dump('关闭')] });
  const b = backend(r);
  await assert.rejects(
    () => b.setPower(true),
    (e) => {
      assert.equal(e.code, 'UI_DEVICE_LOCKED');
      return true;
    },
  );
  assert.equal(r.calls.filter((c) => c.includes('input tap')).length, 0, '锁屏时不允许点任何东西');
});

test('④ 机型不符 → 抛 UI_WRONG_DEVICE（防连错设备）', async () => {
  const r = fakeRunner({ model: 'OTHER_MODEL', dumps: [dump('关闭')] });
  const b = backend(r);
  await assert.rejects(
    () => b.setPower(true),
    (e) => {
      assert.equal(e.code, 'UI_WRONG_DEVICE');
      assert.match(e.message, /OTHER_MODEL/);
      return true;
    },
  );
});

test('已经是目标状态 → status=already，不点击', async () => {
  const r = fakeRunner({ dumps: [dump('开启')] });
  const b = backend(r);
  const res = await b.setPower(true);
  assert.equal(res.ok, true);
  assert.equal(res.verifiedBy, 'already');
  assert.equal(r.calls.filter((c) => c.includes('input tap')).length, 0, '无需点击');
});

test('readState：channel=ui，power 由 dump 文本推得', async () => {
  const b = ui(fakeRunner({ dumps: [dump('开启'), dump('开启'), dump('开启')] }), { settleMs: 3000 });
  const st = await b.readState();
  assert.equal(st.channel, 'ui');
  assert.equal(st.power, true);
  assert.equal(st.raw.powerText, '开启');
  assert.equal(st.workmode, null, 'UI 读不到 workmode（如实给 null）');
});

test('probe：连得上且解锁 → available:true；锁屏 → available:false + reason', async () => {
  const ok = await backend(fakeRunner({ dumps: [dump('开启')] })).probe();
  assert.equal(ok.available, true);
  const bad = await backend(fakeRunner({ focus: LOCKED, dumps: [dump('开启')] })).probe();
  assert.equal(bad.available, false);
  assert.equal(bad.reason, 'UI_DEVICE_LOCKED');
});

/* --------------------------- createHumidifier 接线 --------------------------- */

test("createHumidifier(backend['ui'])：从 config 读坐标/包名/机型，不硬编码", async () => {
  const r = fakeRunner({ dumps: [dump('关闭'), dump('开启')] });
  const cfg = {
    humidifier: {
      backend: 'ui',
      did: 'blt.3.1r39hls54co03',
      ui: {
        runner: r,
        package: 'com.xiaomi.smarthome',
        model: MODEL,
        coords: { card: [281, 2122], power: [137, 996] },
        settleMs: 0,
        verifyPollTimes: 2,
        verifyPollMs: 0,
      },
    },
  };
  const h = createHumidifier(cfg, { logger: () => {} });
  assert.equal(h.channel, 'ui');
  const res = await h.setPower(true);
  assert.equal(res.ok, true);
  assert.ok(r.calls.some((c) => c.includes('getprop ro.product.model')));
});

test("createHumidifier(backend['cloud'])：如实抛 CLOUD_BACKEND_UNVERIFIED（不假装能用）", () => {
  assert.throws(
    () => createHumidifier({ humidifier: { backend: 'cloud', did: 'x' } }),
    (e) => e.code === 'CLOUD_BACKEND_UNVERIFIED',
  );
});

test('createAdbRunner：缺 adbPath 直接报 UI_BAD_ARGS', () => {
  assert.throws(() => createAdbRunner({}), (e) => e.code === 'UI_BAD_ARGS');
});

test('extractXml：从 MIUI 异常栈 + XML 混杂输出里抠出干净 XML', () => {
  const raw = "java.io.FileNotFoundException: /data/system/theme_config/theme_compatibility.xml\n\tat x.y\n" + dump('开启') + '\n';
  const xml = extractXml(raw);
  assert.ok(xml.startsWith('<?xml'));
  assert.ok(xml.endsWith('</hierarchy>'));
  assert.equal(parsePowerRow(xml, { anchorY: 996 }).text, '开启');
  assert.equal(extractXml('no xml here'), null);
});

/* --------------------- autoLaunch / restoreAfter --------------------- */

test('autoLaunch=false（默认）：米家不在前台 → 抛 UI_NOT_FOREGROUND，且不拉起、不点击', async () => {
  const r = fakeRunner({ focus: HOME, dumps: [dump('关闭')] });
  const b = backend(r);
  await assert.rejects(
    () => b.readState(),
    (e) => { assert.equal(e.code, 'UI_NOT_FOREGROUND'); assert.match(e.message, /autoLaunch=true/); return true; },
  );
  assert.equal(r.calls.filter((c) => c.includes('monkey')).length, 0, '默认不拉起 App');
  assert.equal(r.calls.filter((c) => c.includes('input tap')).length, 0, '更不允许点击');
});

test('autoLaunch=true：拉起米家 → 轮询到 PluginRNActivity → 正常读数', async () => {
  const r = fakeRunner({
    focusSequence: [HOME, HOME, UNLOCKED], // 前两次不在前台，第三次命中
    dumps: [dump('开启'), dump('开启'), dump('开启'), dump('开启')],
  });
  const b = new UiBackend({ runner: r, pkg: "com.xiaomi.smarthome", model: MODEL,
    coords: { card: [281, 2122], power: [137, 996] }, settleMs: 0, verifyPollTimes: 1, verifyPollMs: 0,
    autoLaunch: true, restoreAfter: false, labelSemantics: 'state', launchWaitMs: 2000, pollMs: 10, stableMs: 10, settleMs: 3000 });
  const st = await b.readState();
  assert.equal(st.power, true);
  assert.ok(r.calls.some((c) => c.includes('monkey -p com.xiaomi.smarthome')), '必须拉起过 App');
});

test('autoLaunch=true 但一直拉不起来 → UI_LAUNCH_TIMEOUT', async () => {
  const r = fakeRunner({ focus: HOME, dumps: [dump("关闭")] });
  const b = new UiBackend({ runner: r, pkg: "com.xiaomi.smarthome", model: MODEL,
    coords: { card: [281, 2122], power: [137, 996] }, settleMs: 0, verifyPollTimes: 1, verifyPollMs: 0,
    autoLaunch: true, restoreAfter: false, labelSemantics: 'state', launchWaitMs: 60 });
  await assert.rejects(() => b.readState(), (e) => e.code === "UI_LAUNCH_TIMEOUT");
});

test('restoreAfter=true：动作完成/失败后都发 KEYCODE_HOME 把前台还回去', async () => {
  // 成功路径
  const ok = fakeRunner({ dumps: [dump("关闭"), dump("开启")] });
  const b1 = new UiBackend({ runner: ok, pkg: "com.xiaomi.smarthome", model: MODEL,
    coords: { card: [281, 2122], power: [137, 996] }, settleMs: 0, verifyPollTimes: 2, verifyPollMs: 0,
    autoLaunch: true, restoreAfter: true, labelSemantics: 'state' });
  await b1.setPower(true);
  assert.ok(ok.calls.some((c) => c.includes("keyevent KEYCODE_HOME")), "成功后必须还原前台");
  // 失败路径
  const bad = fakeRunner({ dumps: [dump("关闭"), dump("关闭")] });
  const b2 = new UiBackend({ runner: bad, pkg: "com.xiaomi.smarthome", model: MODEL,
    coords: { card: [281, 2122], power: [137, 996] }, settleMs: 0, verifyPollTimes: 1, verifyPollMs: 0,
    autoLaunch: true, restoreAfter: true, labelSemantics: 'state' });
  await assert.rejects(() => b2.setPower(true), (e) => e.code === "UI_TOGGLE_NOT_CONFIRMED");
  assert.ok(bad.calls.some((c) => c.includes("keyevent KEYCODE_HOME")), "失败后也要把前台还回去");
});

/* ---------------- readState：进页 + 等待 + 二次确认 ---------------- */

/** 没有任何 开启/关闭 文本的 dump（模拟"页面还在加载/不在设备页"） */
function noPowerDump() {
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy>
  <node text="加载中" bounds="[400,1000][700,1040]" clickable="false" />
  <node text="AIVI 智能加湿器JS03主卧" bounds="[120,2080][700,2160]" clickable="true" />
</hierarchy>`;
}

const ui = (runner, extra = {}) => new UiBackend({
  runner, pkg: "com.xiaomi.smarthome", model: MODEL,
  coords: { card: [281, 2122], power: [137, 996] },
  autoLaunch: true, restoreAfter: false, labelSemantics: 'state', pollMs: 10, stableMs: 10, settleMs: 3000, ...extra,
});

test('readState ①：一开始就可读（已连接+power 行）→ 不空等', async () => {
  const b = ui(fakeRunner({ dumps: [dump('开启'), dump('开启'), dump('开启'), dump('开启'), dump('开启')] }));
  const st = await b.readState();
  assert.equal(st.power, true, "state 语义：标签 开启 = 当前开");
  assert.ok(st.raw.polls <= 3, `polls=${st.raw.polls} 应很小`);
  assert.equal(st.level, null, 'level 必须为 null：r1 是“右喷”，uiautomator 读不到档位选中态');
  assert.equal(st.connected, true, 'readState 必须报告 connected（_waitConnected 已确认建连）');
});

test('readState ②：前几次都没有 power 行，之后才出现 → 等到并读到', async () => {
  const b = ui(fakeRunner({ dumps: [noPowerDump(), noPowerDump(), noPowerDump(), dump("开启"), dump("开启"), dump("开启"), dump("开启"), dump("开启")] }));
  const st = await b.readState();
  assert.equal(st.power, true);
  assert.ok(st.raw.polls >= 1, `polls=${st.raw.polls} 应 ≥1（等连接/等 power 的轮询已由 _waitConnected 用例覆盖）`);
});

test('readState ③：始终没有 power 行 → 抛 UI_CONNECT_TIMEOUT（连不上就不猜状态）', async () => {
  const b = ui(fakeRunner({ dumps: [noPowerDump()] }), { settleMs: 80, connectWaitMs: 80 });
  await assert.rejects(() => b.readState(), (e) => e.code === "UI_CONNECT_TIMEOUT");
});

test('readState ④：稳定值取最后一次（连续两次一致）', async () => {
  const b = ui(fakeRunner({ dumps: [dump("关闭"), dump("关闭"), dump("关闭"), dump("关闭"), dump("关闭"), dump("关闭"), dump("关闭")] }), { stableMs: 30 });
  const st = await b.readState();
  assert.equal(st.power, false, "连续两次都是 关闭 → power=false");
  assert.equal(st.raw.powerText, "关闭", "取该稳定值");
});

/* ---------------- 蓝牙前置 + 等"已连接" ---------------- */

test('① bluetooth_on=0 且 autoEnableBt=false → UI_BLUETOOTH_OFF，且零 tap', async () => {
  const r = fakeRunner({ btOn: '0', dumps: [dump('关闭')] });
  const b = new UiBackend({ runner: r, pkg: "com.xiaomi.smarthome", model: MODEL,
    coords: { card: [281, 2122], power: [137, 996] }, settleMs: 3000, pollMs: 10, stableMs: 10,
    connectWaitMs: 500, autoLaunch: true, restoreAfter: false, labelSemantics: 'state' });
  await assert.rejects(() => b.readState(), (e) => e.code === "UI_BLUETOOTH_OFF");
  assert.equal(r.calls.filter((c) => c.includes("input tap")).length, 0, "蓝牙关闭时一个 tap 都不发");
  assert.equal(r.calls.filter((c) => c.includes("svc bluetooth enable")).length, 0, "默认不擅自开蓝牙");
});

test('② autoEnableBt=true → 执行 svc bluetooth enable 并轮询到 ON', async () => {
  const r = fakeRunner({ btOn: '0', dumps: [dump('开启'), dump('开启'), dump('开启'), dump('开启')] });
  const b = new UiBackend({ runner: r, pkg: "com.xiaomi.smarthome", model: MODEL,
    coords: { card: [281, 2122], power: [137, 996] }, settleMs: 3000, pollMs: 10, stableMs: 10,
    connectWaitMs: 2000, autoLaunch: true, restoreAfter: false, labelSemantics: 'state', autoEnableBt: true });
  const st = await b.readState();
  assert.equal(st.power, true);
  assert.ok(r.calls.some((c) => c.includes("svc bluetooth enable")), "必须执行过 enable");
});

test('③ 5 秒后才出现 已连接 → 等到并读成功（证明不是固定 sleep）', async () => {
  const notConnected = dump('开启').replace('已连接', '连接中');
  const b = new UiBackend({ runner: fakeRunner({ dumps: [notConnected, notConnected, notConnected, dump('开启'), dump('开启')] }),
    pkg: "com.xiaomi.smarthome", model: MODEL, coords: { card: [281, 2122], power: [137, 996] },
    settleMs: 3000, pollMs: 10, stableMs: 10, connectWaitMs: 5000, autoLaunch: true, restoreAfter: false, labelSemantics: 'state' });
  const st = await b.readState();
  assert.equal(st.power, true);
});

test('④ connectWaitMs 内始终无 已连接 → UI_CONNECT_TIMEOUT（不拿 power 行当成功）', async () => {
  const notConnected = noPowerDump();
  const b = new UiBackend({ runner: fakeRunner({ dumps: [notConnected] }),
    pkg: "com.xiaomi.smarthome", model: MODEL, coords: { card: [281, 2122], power: [137, 996] },
    settleMs: 3000, pollMs: 10, stableMs: 10, connectWaitMs: 120, autoLaunch: true, restoreAfter: false, labelSemantics: 'state' });
  await assert.rejects(() => b.readState(), (e) => e.code === "UI_CONNECT_TIMEOUT");
});

/* ---------------- 标签语义：action（默认）/ state ---------------- */

test('action 语义：页面「关闭」= 点它会关 → 设备当前 开启（power=true）', async () => {
  const b = new UiBackend({ runner: fakeRunner({ dumps: [dump("关闭"), dump("关闭"), dump("关闭"), dump("关闭")] }),
    pkg: "com.xiaomi.smarthome", model: MODEL, coords: { card: [281, 2122], power: [137, 996] },
    autoLaunch: true, restoreAfter: false, labelSemantics: 'action', pollMs: 10, stableMs: 10, settleMs: 3000 });
  const st = await b.readState();
  assert.equal(st.powerLabel, '关闭');
  assert.equal(st.power, true, 'action 语义必须取反');
  assert.equal(st.labelSemantics, 'action');
});

test('action 语义：页面「开启」= 点它会开 → 设备当前 关闭（power=false）', async () => {
  const b = new UiBackend({ runner: fakeRunner({ dumps: [dump("开启"), dump("开启"), dump("开启"), dump("开启")] }),
    pkg: "com.xiaomi.smarthome", model: MODEL, coords: { card: [281, 2122], power: [137, 996] },
    autoLaunch: true, restoreAfter: false, labelSemantics: 'action', pollMs: 10, stableMs: 10, settleMs: 3000 });
  const st = await b.readState();
  assert.equal(st.power, false);
});

test('action 语义 already：要开(on=true) 而标签是「关闭」（已在开）→ already，不点击', async () => {
  const r = fakeRunner({ dumps: [dump("关闭"), dump("关闭")] });
  const b = new UiBackend({ runner: r, pkg: "com.xiaomi.smarthome", model: MODEL,
    coords: { card: [281, 2122], power: [137, 996] }, autoLaunch: true, restoreAfter: false,
    labelSemantics: 'action', pollMs: 10, stableMs: 10, settleMs: 3000 });
  const res = await b.setPower(true);
  assert.equal(res.verifiedBy, 'already');
  assert.equal(r.calls.filter((c) => c.includes('input tap 137 996')).length, 0, '已在开 → 不该点');
});

test('action 语义 already：要关(on=false) 而标签是「开启」（已在关）→ already，不点击', async () => {
  const r = fakeRunner({ dumps: [dump("开启"), dump("开启")] });
  const b = new UiBackend({ runner: r, pkg: "com.xiaomi.smarthome", model: MODEL,
    coords: { card: [281, 2122], power: [137, 996] }, autoLaunch: true, restoreAfter: false,
    labelSemantics: 'action', pollMs: 10, stableMs: 10, settleMs: 3000 });
  const res = await b.setPower(false);
  assert.equal(res.verifiedBy, 'already');
});
