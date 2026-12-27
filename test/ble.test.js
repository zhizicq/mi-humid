'use strict';
/** BLE 语义层：BleBackend（纯语义） + lib/ble-cli.js（进程 + 退出码 + CSV/文本解析）。全部离线。 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { BleBackend, createHumidifier, BLE_TRANSPORT_CONTRACT } = require('../humidifier.js');
const { createBleCliTransport, parseSummaryCsv, parsePropValues } = require('../lib/ble-cli.js');

/* ------------------------------ 假 transport ------------------------------ */

function fakeTransport({ workmode = 5, applyDelay = 0, neverApply = false, readFails = 0 } = {}) {
  const t = {
    state: { workmode },
    writes: [],
    reads: 0,
    async read() {
      t.reads++;
      if (readFails > 0) { readFails--; const e = new Error('notify 超时'); e.code = 'BLE_READ_TIMEOUT'; throw e; }
      return { ...t.state, level: 40, targetHumidity: 55, batteryLevel: 88, charging: 2 };
    },
    async writeWorkmode(n) {
      t.writes.push(n);
      if (!neverApply && applyDelay === 0) t.state.workmode = n;
      else if (!neverApply) { applyDelay--; if (applyDelay <= 0) t.state.workmode = n; }
    },
  };
  t.readbackInWrite = false;
  return t;
}

const backend = (transport, over = {}) => new BleBackend({
  did: 'blt.3.1r39hls54co03',
  transport,
  verifyDelayMs: 1,
  verifyRetries: 2,
  ...over,
});

/* -------------------------------- BleBackend ------------------------------- */

test('readState：workmode 5 → power=true，并带出 level/目标湿度/电量/充电状态', async () => {
  const st = await backend(fakeTransport({ workmode: 5 })).readState();
  assert.equal(st.power, true);
  assert.equal(st.workmode, 5);
  assert.equal(st.level, 40);
  assert.equal(st.targetHumidity, 55);
  assert.equal(st.batteryLevel, 88);
  assert.equal(st.charging, 2);
  assert.equal(st.channel, 'ble');
});

test('readState：workmode 0 → power=false；L3(3) 也算运行中', async () => {
  assert.equal((await backend(fakeTransport({ workmode: 0 })).readState()).power, false);
  const l3 = await backend(fakeTransport({ workmode: 3 })).readState();
  assert.equal(l3.power, true);
  assert.equal(l3.workmode, 3);
});

test('readState：transport 给出非数字 workmode → BLE_BAD_READ（不猜）', async () => {
  const t = { read: async () => ({ workmode: 'on' }) };
  await assert.rejects(() => backend(t).readState(), (e) => e.code === 'BLE_BAD_READ');
});

test('setPower(true)：写 5 并回读确认', async () => {
  const t = fakeTransport({ workmode: 0 });
  const res = await backend(t).setPower(true);
  assert.equal(res.ok, true);
  assert.equal(res.readbackVerified, true);
  assert.equal(res.verifiedBy, 'readState');
  assert.deepEqual(t.writes, [5]);
  assert.equal(res.observedWorkmode, 5);
});

test('setPower(false)：写 0 并回读确认', async () => {
  const t = fakeTransport({ workmode: 5 });
  const res = await backend(t).setPower(false);
  assert.equal(res.ok, true);
  assert.deepEqual(t.writes, [0]);
  assert.equal(res.observedWorkmode, 0);
});

test('写后延迟生效：第二次回读才对上 → 仍算成功（tries=2）', async () => {
  const t = fakeTransport({ workmode: 0 });
  const b = backend(t, { verifyDelayMs: 1, verifyRetries: 3 });
  // 第一次 read 发生在 write 之后；模拟「延迟一拍才生效」
  let n = 0;
  const origRead = t.read.bind(t);
  t.read = async () => { n++; return n === 1 ? { workmode: 0 } : origRead(); };
  const res = await b.setPower(true);
  assert.equal(res.ok, true);
  assert.equal(res.tries, 2);
});

test('写完回读一直不一致 → ok=false / readbackVerified=false（交给 controller 判 VERIFY_FAILED）', async () => {
  const t = fakeTransport({ workmode: 0, neverApply: true });
  const res = await backend(t).setPower(true);
  assert.equal(res.ok, false);
  assert.equal(res.readbackVerified, false);
  assert.equal(res.observedWorkmode, 0);
  assert.match(res.error, /回读/);
});

test('回读一直丢包 + transport 未声明 CLI 回读 → ok=false', async () => {
  const t = fakeTransport({ workmode: 5, readFails: 9 });
  const res = await backend(t, { verifyRetries: 1 }).setPower(true);
  assert.equal(res.ok, false);
  assert.equal(res.observedWorkmode, null);
});

test('回读不可用但 transport 声明 readbackInWrite（ble-ctl exit 0 语义）→ 采信并标 verifiedBy=transport', async () => {
  const t = fakeTransport({ workmode: 0, readFails: 9 });
  t.readbackInWrite = true;
  const res = await backend(t, { verifyRetries: 1 }).setPower(true);
  assert.equal(res.ok, true);
  assert.equal(res.verifiedBy, 'transport');
  assert.equal(res.observedWorkmode, null);
});

test('没接 transport：readState/setPower 都抛 BLE_BACKEND_UNAVAILABLE，消息里给出语义契约', async () => {
  const b = new BleBackend({ did: 'blt.x' });
  await assert.rejects(() => b.readState(), (e) => {
    assert.equal(e.code, 'BLE_BACKEND_UNAVAILABLE');
    assert.match(e.message, /transport/);
    assert.match(e.message, /writeWorkmode/);
    return true;
  });
  await assert.rejects(() => b.setPower(true), (e) => e.code === 'BLE_BACKEND_UNAVAILABLE');
});

test('transport 缺 writeWorkmode → BLE_TRANSPORT_INCOMPLETE', async () => {
  const b = backend({ read: async () => ({ workmode: 5 }) });
  await assert.rejects(() => b.setPower(true), (e) => e.code === 'BLE_TRANSPORT_INCOMPLETE');
});

test('probe()：无 transport → available:false / no_transport', async () => {
  const p = await new BleBackend({ did: 'blt.x' }).probe();
  assert.equal(p.available, false);
  assert.equal(p.reason, 'no_transport');
});

test('preflightProbe=true：probe 判 not_seen → BLE_DEVICE_OFFLINE，且**不发任何写命令**', async () => {
  const t = fakeTransport({ workmode: 0 });
  t.probe = async () => ({ available: false, rssi: null, reason: 'not_seen' });
  const b = new BleBackend({ did: 'blt.x', transport: t, preflightProbe: true, verifyDelayMs: 1, verifyRetries: 0 });
  await assert.rejects(() => b.setPower(true), (e) => {
    assert.equal(e.code, 'BLE_DEVICE_OFFLINE');
    assert.equal(e.reason, 'not_seen');
    return true;
  });
  assert.deepEqual(t.writes, [], '设备不在广播时不要盲连、不要发写');
});

test('preflightProbe=true：probe 判 out_of_range 也是 BLE_DEVICE_OFFLINE（远场不连）', async () => {
  const t = fakeTransport({ workmode: 5 });
  t.probe = async () => ({ available: false, rssi: -81, reason: 'out_of_range' });
  const b = new BleBackend({ did: 'blt.x', transport: t, preflightProbe: true, verifyDelayMs: 1, verifyRetries: 0 });
  await assert.rejects(() => b.setPower(true), (e) => e.code === 'BLE_DEVICE_OFFLINE' && e.rssi === -81);
  assert.deepEqual(t.writes, []);
});

test('preflightProbe 默认**开启**：先 probe（确认广播可见）再写', async () => {
  let probes = 0;
  const t = fakeTransport({ workmode: 0 });
  t.probe = async () => { probes++; return { available: true, rssi: -50, reason: 'ok' }; };
  const res = await backend(t).setPower(true);
  assert.equal(res.ok, true);
  assert.ok(probes > 0, '默认必须预检（先扫广播再连）');
});

test('preflight 扫不到 → BLE_NO_ADVERTISEMENT（比建链超时更快，上层 SKIP）', async () => {
  const t = fakeTransport({ workmode: 0 });
  t.probe = async () => ({ available: false, rssi: null, reason: 'not_seen' });
  await assert.rejects(() => backend(t).readState(), (e) => e.code === 'BLE_NO_ADVERTISEMENT');
});

test('BLE 语义契约常量存在（给 ble/ 支线对齐用）', () => {
  assert.ok(BLE_TRANSPORT_CONTRACT.read.includes('workmode'));
  assert.ok(BLE_TRANSPORT_CONTRACT.writeWorkmode.includes('0,1,2,3,4,5'));
});

test('createHumidifier(backend=ble)：可注入 bleTransport，公共返回值只有语义字段（无 UUID/帧）', async () => {
  const cfg = { humidifier: { backend: 'ble', did: 'blt.x', mac: 'FF:FF:7B:02:1C:F2', ble: { cli: { enabled: false } } }, udp: {} };
  const b = createHumidifier(cfg, { bleTransport: fakeTransport({ workmode: 5 }) });
  assert.ok(b instanceof BleBackend);
  const st = await b.readState();
  assert.deepEqual(Object.keys(st).sort(),
    ['batteryLevel', 'channel', 'charging', 'device', 'level', 'power', 'raw', 'targetHumidity', 'workmode'].sort());
  assert.ok(!/uuid|characteristic|session/i.test(JSON.stringify(Object.keys(st))), '公共接口不允许泄漏协议细节');
});

/* ------------------------ lib/ble-cli.js（进程 + 退出码） ------------------------ */

function tmpCsv(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ble-csv-'));
  const file = path.join(dir, 'ble-summary-latest.csv');
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

const CSV_HEADER = '"Mac","Count","RssiMin","RssiMax","RssiAvg","AvgIntervalMs","IsMiBeaconFE95","Name","ManufacturerHex","FirstUtc","LastUtc"';
const csvRow = (mac, avg) => `"${mac}","2","-52","-50","${avg}","2","YES","szxzh.humidifier.js03","","t0","t1"`;

/** 造一个「只会返回固定 code/stdout」的 execFile */
function fakeExec({ code = 0, stdout = '', stderr = '' } = {}) {
  const calls = [];
  const impl = (file, args, opts, cb) => {
    calls.push({ file, args });
    const err = code === 0 ? null : Object.assign(new Error('exit'), { code });
    setImmediate(() => cb(err, stdout, stderr));
  };
  impl.calls = calls;
  return impl;
}

const SCRIPT = 'C:\\fake\\ble\\ble-ctl.ps1';

test('cli.probe：近场（-50）→ available=true 并带 rssi', async () => {
  const csv = tmpCsv(`${CSV_HEADER}\n${csvRow('FF:FF:7B:02:1C:F2', '-50.5')}\n`);
  const exec = fakeExec({ code: 0 });
  const t = createBleCliTransport({ scriptPath: SCRIPT, summaryCsv: csv, execFileImpl: exec });
  const p = await t.probe();
  assert.equal(p.available, true);
  assert.equal(p.rssi, -50.5);
  assert.equal(p.reason, 'ok');
  assert.deepEqual(exec.calls[0].args.slice(-2), ['scan', '20']);
});

test('cli.probe：远场（-81 < -70）→ out_of_range，不发起连接', async () => {
  const csv = tmpCsv(`${CSV_HEADER}\n${csvRow('FF:FF:7B:02:1C:F2', '-81')}\n`);
  const t = createBleCliTransport({ scriptPath: SCRIPT, summaryCsv: csv, execFileImpl: fakeExec({ code: 0 }) });
  const p = await t.probe();
  assert.equal(p.available, false);
  assert.equal(p.reason, 'out_of_range');
  assert.equal(p.rssi, -81);
});

test('cli.probe：CSV 里没有该 MAC → not_seen；scan 非 0 退出（已透传的真实码）→ scan_failed', async () => {
  const csv = tmpCsv(`${CSV_HEADER}\n${csvRow('11:22:33:44:55:66', '-50')}\n`);
  const t1 = createBleCliTransport({ scriptPath: SCRIPT, summaryCsv: csv, execFileImpl: fakeExec({ code: 0 }) });
  assert.equal((await t1.probe()).reason, 'not_seen');

  // ble-probe t13：ble-ctl.ps1 scan 现在 exit $LASTEXITCODE 透传（非法 OutDir 实测 exit=1）
  const t2 = createBleCliTransport({ scriptPath: SCRIPT, summaryCsv: csv, execFileImpl: fakeExec({ code: 1, stderr: 'OutDir invalid' }) });
  const p2 = await t2.probe();
  assert.equal(p2.available, false);
  assert.equal(p2.reason, 'scan_failed(code=1)');
});

test('cli.read：exit 3 → BLE_NOT_READY（当前真实状态，不重试）', async () => {
  const t = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 3, stdout: 'NOT_READY: 认证未打通' }) });
  await assert.rejects(() => t.read(), (e) => {
    assert.equal(e.code, 'BLE_NOT_READY');
    assert.equal(e.exitCode, 3);
    return true;
  });
});

test('cli.read：新机器行（PROP + READ_DONE）→ workmode/电量等，且不把 REQUEST 行当属性', async () => {
  const out = [
    'PROP_REQUEST 4.1,4.2,4.3,4.8,4.9',
    'PROP 4.1=5',
    'PROP 4.2=40',
    'PROP 4.3=55',
    'PROP 4.8=88',
    'PROP 4.9=2',
    'READ_DONE n=5',
  ].join('\r\n');
  const t = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 0, stdout: out }) });
  const st = await t.read();
  assert.deepEqual(st, {
    workmode: 5,
    level: 40,
    targetHumidity: 55,
    batteryLevel: 88,
    charging: 2,
    readDone: 5,
    props: { '4.1': 5, '4.2': 40, '4.3': 55, '4.8': 88, '4.9': 2 },
  });
});

test('cli.read：README 里的两行样例（4.1 + 4.8, READ_DONE n=2）也要能读', async () => {
  const out = 'PROP 4.1=5\nPROP 4.8=87\nREAD_DONE n=2\n';
  const t = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 0, stdout: out }) });
  const st = await t.read();
  assert.equal(st.workmode, 5);
  assert.equal(st.batteryLevel, 87);
  assert.equal(st.readDone, 2);
});

test('cli.read：没有 READ_DONE → BLE_READ_INCOMPLETE（半截结果不当成功）', async () => {
  const t = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 0, stdout: 'PROP 4.1=5\n' }) });
  await assert.rejects(() => t.read(), (e) => {
    assert.equal(e.code, 'BLE_READ_INCOMPLETE');
    assert.match(e.message, /READ_DONE/);
    return true;
  });
});

test('cli.read：READ_DONE 条数与实际 PROP 数不符 → BLE_READ_INCOMPLETE', async () => {
  const out = 'PROP 4.1=5\nREAD_DONE n=3\n';
  const t = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 0, stdout: out }) });
  await assert.rejects(() => t.read(), (e) => e.code === 'BLE_READ_INCOMPLETE');
});

test('cli.read：READ_DONE 有了但没有 4.1 → BLE_READ_UNPARSED（不猜）', async () => {
  const out = 'PROP 4.8=87\nREAD_DONE n=1\n';
  const t = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 0, stdout: out }) });
  await assert.rejects(() => t.read(), (e) => e.code === 'BLE_READ_UNPARSED');
});

test('cli.read：老脚本（无机器行）走宽松兜底，仍能读出 4.1', async () => {
  const t = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 0, stdout: '  4.1 = 5\n  4.8 = 88\n' }) });
  const st = await t.read();
  assert.equal(st.workmode, 5);
  assert.equal(st.batteryLevel, 88);
  assert.equal(st.legacyFormat, true);
});

test('cli.read：未接通的真实形态（PROP_REQUEST + STATUS NOT_READY, exit 3）→ BLE_NOT_READY 且带 statusCode', async () => {
  const out = 'PROP_REQUEST 4.1,4.2,4.3,4.8,4.9\nSTATUS NOT_READY reason=auth_handshake_unavailable\n';
  const t = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 3, stdout: out }) });
  await assert.rejects(() => t.read(), (e) => {
    assert.equal(e.code, 'BLE_NOT_READY');
    assert.equal(e.statusCode, 'NOT_READY');
    assert.equal(e.statusFields.reason, 'auth_handshake_unavailable');
    assert.match(e.message, /auth_handshake_unavailable/);
    return true;
  });
});

test('cli.read：bad property（exit 64 + STATUS BAD_PROPERTY）→ BLE_BAD_PROPERTY', async () => {
  const out = 'PROP_REQUEST 4.99\nSTATUS BAD_PROPERTY prop=4.99\n';
  const t = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 64, stdout: out }) });
  await assert.rejects(() => t.read('4.99'), (e) => {
    assert.equal(e.code, 'BLE_BAD_PROPERTY');
    assert.equal(e.statusFields.prop, '4.99');
    return true;
  });
});

test('cli.writeWorkmode：0/5 → exit 0（带 RESULT observed）；3 → 本层直接拒绝', async () => {
  const out = 'TOGGLE_REQUEST workmode=5\nRESULT ok=1 target=5 observed=5 verified=readback\n';
  const ok = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 0, stdout: out }) });
  assert.deepEqual(await ok.writeWorkmode(5), { code: 0, workmode: 5, observed: 5, verified: 'readback' });
  assert.equal((await ok.writeWorkmode(0)).workmode, 0);
  await assert.rejects(() => ok.writeWorkmode(3), (e) => e.code === 'BLE_WORKMODE_UNSUPPORTED');
});

test('cli.writeWorkmode：exit 0 但 RESULT ok=0 → BLE_WRITE_NOT_APPLIED（退出码不能当唯一判据）', async () => {
  const out = 'TOGGLE_REQUEST workmode=5\nRESULT ok=0 target=5 observed=0 verified=none\n';
  const t = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 0, stdout: out }) });
  await assert.rejects(() => t.writeWorkmode(5), (e) => {
    assert.equal(e.code, 'BLE_WRITE_NOT_APPLIED');
    assert.match(e.message, /observed=0/);
    return true;
  });
});

test('cli.writeWorkmode：exit 3 → BLE_NOT_READY；64 → BLE_BAD_ARGS；其它 → BLE_CLI_FAILED', async () => {
  const out3 = 'TOGGLE_REQUEST workmode=5\nSTATUS NOT_READY reason=auth_handshake_unavailable\n';
  const n3 = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 3, stdout: out3 }) });
  await assert.rejects(() => n3.writeWorkmode(5), (e) => {
    assert.equal(e.code, 'BLE_NOT_READY');
    assert.equal(e.statusFields.reason, 'auth_handshake_unavailable');
    return true;
  });

  const n64 = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 64, stdout: 'STATUS BAD_ARGS expected=0|5 got=3\n' }) });
  await assert.rejects(() => n64.writeWorkmode(5), (e) => e.code === 'BLE_BAD_ARGS');

  const n9 = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 9, stderr: 'adapter busy' }) });
  await assert.rejects(() => n9.writeWorkmode(5), (e) => e.code === 'BLE_CLI_FAILED');
});

test('parseSummaryCsv：ble-probe 现在产出的「无 BOM + 最小引号」格式也能解析', () => {
  const bare = 'Mac,Count,RssiMin,RssiMax,RssiAvg,AvgIntervalMs,IsMiBeaconFE95,Name,ManufacturerHex,FirstUtc,LastUtc\n'
    + 'FF:FF:7B:02:1C:F2,7,-53,-51,-51.9,2268,YES,szxzh.humidifier.js03,,t0,t1\n';
  const row = parseSummaryCsv(bare, 'FF:FF:7B:02:1C:F2');
  assert.ok(row);
  assert.equal(row.rssiAvg, -51.9);
  assert.equal(row.name, 'szxzh.humidifier.js03');
  assert.equal(row.miBeacon, true);
});

/* --------------------- 预留：workmode 子命令（L1..L4 档位） --------------------- */

test('cli.setWorkmode：等子命令上线后按同一机器行契约解析（RESULT ok=1 observed=3）', async () => {
  const out = 'WORKMODE_REQUEST workmode=3\nRESULT ok=1 target=3 observed=3 verified=readback\n';
  const t = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 0, stdout: out }) });
  assert.deepEqual(await t.setWorkmode(3), { code: 0, workmode: 3, observed: 3, verified: 'readback' });
});

test('cli.setWorkmode：本层先做 0..5 区间校验（非法值不发进程）', async () => {
  const calls = [];
  const exec = (file, args, opts, cb) => { calls.push(args); setImmediate(() => cb(null, '', '')); };
  const t = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: exec });
  await assert.rejects(() => t.setWorkmode(9), (e) => e.code === 'BLE_WORKMODE_UNSUPPORTED');
  await assert.rejects(() => t.setWorkmode('on'), (e) => e.code === 'BLE_WORKMODE_UNSUPPORTED');
  assert.equal(calls.length, 0, '非法值不该起进程');
});

test('cli.setWorkmode：子命令还没上线（exit 1、stdout 无任何机器行）→ BLE_WORKMODE_UNAVAILABLE', async () => {
  const t = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 1, stdout: '', stderr: 'ValidateSet' }) });
  await assert.rejects(() => t.setWorkmode(3), (e) => {
    assert.equal(e.code, 'BLE_WORKMODE_UNAVAILABLE');
    assert.match(e.message, /workmode 子命令/);
    return true;
  });
});

test('cli.setWorkmode：CLI 明确的 BAD_ARGS → BLE_BAD_ARGS', async () => {
  const out = 'STATUS BAD_ARGS expected=0..5 got=3\n';
  const t = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 64, stdout: out }) });
  await assert.rejects(() => t.setWorkmode(3), (e) => e.code === 'BLE_BAD_ARGS');
});

test('BleBackend.setWorkmode：transport 没这个方法 → BLE_WORKMODE_UNAVAILABLE；有的就转发并校验 observed', async () => {
  const plain = fakeTransport({ workmode: 5 });
  await assert.rejects(() => backend(plain).setWorkmode(3), (e) => e.code === 'BLE_WORKMODE_UNAVAILABLE');

  const withLevels = fakeTransport({ workmode: 5 });
  withLevels.setWorkmode = async (n) => { withLevels.state.workmode = n; return { observed: n, verified: 'readback' }; };
  const ok = await backend(withLevels).setWorkmode(3);
  assert.equal(ok.ok, true);
  assert.equal(ok.observed, 3);

  const bad = fakeTransport({ workmode: 5 });
  bad.setWorkmode = async () => ({ observed: 5, verified: 'none' }); // 写 3 回来还是 5
  await assert.rejects(() => backend(bad).setWorkmode(3), (e) => e.code === 'VERIFY_FAILED');
});

test('cli.read：props 全量透传（以后 4.4/4.10 等新增属性不用改本层）', async () => {
  const out = 'PROP 4.1=5\nPROP 4.10=2\nREAD_DONE n=2\n';
  const t = createBleCliTransport({ scriptPath: SCRIPT, execFileImpl: fakeExec({ code: 0, stdout: out }) });
  const st = await t.read();
  assert.equal(st.workmode, 5);
  assert.deepEqual(st.props, { '4.1': 5, '4.10': 2 });
});

test('parseSummaryCsv：表头只会在末尾追加列 —— 按列名取值不受影响', () => {
  const extended = `${CSV_HEADER},Extra1,Extra2\n${csvRow('FF:FF:7B:02:1C:F2', '-50')},x,y\n`;
  assert.equal(parseSummaryCsv(extended, 'FF:FF:7B:02:1C:F2').rssiAvg, -50);
});

test('parseSummaryCsv / parsePropValues：字段与分隔符容错', () => {
  const row = parseSummaryCsv(`${CSV_HEADER}\n${csvRow('ff:ff:7b:02:1c:f2', '-50.5')}`, 'FF:FF:7B:02:1C:F2');
  assert.equal(row.rssiAvg, -50.5);
  assert.equal(row.miBeacon, true);
  assert.equal(parseSummaryCsv('', 'x'), null);

  assert.deepEqual(parsePropValues('4.1:5'), { '4.1': 5 });
  assert.deepEqual(parsePropValues('4.1 -> 0'), { '4.1': 0 });
  assert.deepEqual(parsePropValues('4.9 = 2'), { '4.9': 2 });
  // 交叉格式（"siid.piid=4.9 value=2"）不保证可解析 —— 所以 read 解析失败要抛 BLE_READ_UNPARSED，不能静默当成 0
  assert.deepEqual(parsePropValues('siid.piid=4.9 value=2'), {});
});

test('parseSummaryCsv：PowerShell 写的 UTF-8 BOM 必须能剥掉（否则 header 匹配失败 → 误报 not_seen）', () => {
  const withBom = `\uFEFF${CSV_HEADER}\n${csvRow('FF:FF:7B:02:1C:F2', '-51.9')}\n`;
  const row = parseSummaryCsv(withBom, 'FF:FF:7B:02:1C:F2');
  assert.ok(row, 'BOM 场景不能返回 null');
  assert.equal(row.rssiAvg, -51.9);
  assert.equal(row.count, 2);
});

test('cli.probe：真实 CSV 带 BOM 时仍能判 available=true', async () => {
  const csv = tmpCsv(`\uFEFF${CSV_HEADER}\n${csvRow('FF:FF:7B:02:1C:F2', '-51.9')}\n`);
  const t = createBleCliTransport({ scriptPath: SCRIPT, summaryCsv: csv, execFileImpl: fakeExec({ code: 0 }) });
  const p = await t.probe();
  assert.equal(p.available, true);
  assert.equal(p.rssi, -51.9);
});
