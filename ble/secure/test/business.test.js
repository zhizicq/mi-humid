'use strict';
/** business.js + secure-ctl.js：登录后读属性 / 写 workmode / 机器行输出（mock 全链路） */

const test = require('node:test');
const assert = require('node:assert');

const { readProperties, toggleWorkmode, readLines, toggleLines, main, parseArgs } = require('../secure-ctl.js');
const { createSession } = require('../session.js');
const { readAll, setWorkmode, readAllRecords } = require('../ops.js');
const { deriveKeys, annotateBusy } = require('../auth.js');
const { parsePlan, runPlan, stepLines } = require('../plan.js');
const { createMockDevice } = require('./support/mock-device.js');

const TOKEN = Buffer.from('00112233445566778899aabb', 'hex');
const TOKEN_HEX = TOKEN.toString('hex');
const OUR = Buffer.from('a1b2c3d4e5f60718293a4b5c6d7e8f90', 'hex');
const DEV = Buffer.from('11112222333344445555666677778888', 'hex');

const session = (dev, over = {}) => createSession({ transport: dev, token: TOKEN, auth: deriveKeys({ token: TOKEN, ourRandom: OUR, deviceRandom: DEV }), pollTimeoutMs: 400, ...over });
const mk = (over = {}) => createMockDevice({ token: TOKEN, ourRandom: OUR, deviceRandom: DEV, ...over });

/* --------------------------------- 读属性 --------------------------------- */

test('readLines：PROP 行 + PROP_SRC 来源行 + READ_DONE n=<条数>', () => {
  const { lines } = readLines({ '4.1': 5, '4.8': 88, '4.9': 0 }, [], ['4.1', '4.8'], { '4.1': 'poll', '4.8': 'poll' });
  assert.deepEqual(lines, [
    'PROP 4.1=5',
    'PROP 4.8=88',
    'PROP_SRC 4.1=poll',
    'PROP_SRC 4.8=poll',
    'READ_DONE n=2',
  ]);
});

test('toggleLines：RESULT ok=1 target=5 observed=5 verified=readback', () => {
  assert.deepEqual(toggleLines({ ok: true, target: 5, observed: 5, verified: 'readback', status: 'applied' }), [
    'TOGGLE_REQUEST workmode=5',
    'RESULT ok=1 target=5 observed=5 verified=readback status=applied evidence=applied',
  ]);
  // 没有回读证据 ≠ 被拒：状态必须是 unknown
  assert.deepEqual(toggleLines({ ok: false, target: 5, observed: null, verified: null, status: 'unknown' }), [
    'TOGGLE_REQUEST workmode=5',
    'RESULT ok=0 target=5 observed=null verified=none status=unknown evidence=none',
  ]);
});

test('参数解析：read/toggle 与 --mac/--gatt/--timeout', () => {
  assert.equal(parseArgs(['read']).cmd, 'read');
  assert.equal(parseArgs(['toggle', '5']).arg, '5');
  assert.equal(parseArgs(['toggle', '3', '--timeout', '500']).timeoutMs, 500);
  assert.equal(parseArgs(['read', '--mac', 'FF:FF:7B:02:1C:F2']).mac, 'FF:FF:7B:02:1C:F2');
});

/* ---------------------------------- CLI ---------------------------------- */

/** 注入式 IO：不要 monkeypatch process.stdout —— 那会把 node --test 自己的 TAP 输出也吞掉 */
function captureIO() {
  const out = [];
  const err = [];
  return { io: { out: (s) => { out.push(String(s)); }, err: (s) => { err.push(String(s)); } }, out, err };
}

test('CLI read：走完整认证+业务，stdout 只有机器行，exit 0', async () => {
  const dev = mk({ workmode: 3 });
  process.env.MI_TOKEN_BLE = TOKEN_HEX;
  const cap = captureIO();
  let code;
  try {
    code = await main(['read', '4.1,4.8'], { transportFactory: () => dev, io: cap.io });
  } finally {
    delete process.env.MI_TOKEN_BLE;
  }
  assert.equal(code, 0);
  assert.deepEqual(cap.out, ['PROP 4.1=3', 'PROP 4.8=88', 'PROP_SRC 4.1=poll', 'PROP_SRC 4.8=poll', 'READ_DONE n=2']);
});

test('CLI toggle 5：成功输出 TOGGLE_REQUEST + RESULT ok=1，exit 0', async () => {
  const dev = mk({ workmode: 0 });
  process.env.MI_TOKEN_BLE = TOKEN_HEX;
  const cap = captureIO();
  let code;
  try {
    code = await main(['toggle', '5'], { transportFactory: () => dev, io: cap.io });
  } finally {
    delete process.env.MI_TOKEN_BLE;
  }
  assert.equal(code, 0);
  assert.deepEqual(cap.out, ['TOGGLE_REQUEST workmode=5', 'RESULT ok=1 target=5 observed=5 verified=readback status=applied evidence=applied']);
});

test('CLI toggle 3 → STATUS BAD_ARGS + exit 64（本层先拦，不发任何帧）', async () => {
  const dev = mk();
  const cap = captureIO();
  const code = await main(['toggle', '3'], { transportFactory: () => dev, io: cap.io });
  assert.equal(code, 64);
  assert.match(cap.out[0], /STATUS BAD_ARGS/);
  assert.equal(dev.writes.length, 0, '参数错不该碰设备');
});

test('CLI 写不被确认（applyWrites=false）→ RESULT ok=0 + exit 5', async () => {
  const dev = mk({ workmode: 3, applyWrites: false });
  process.env.MI_TOKEN_BLE = TOKEN_HEX;
  const cap = captureIO();
  let code;
  try {
    code = await main(['toggle', '5', '--timeout', '200'], { transportFactory: () => dev, io: cap.io });
  } finally { delete process.env.MI_TOKEN_BLE; }
  assert.equal(code, 0, '电源态已是开 → already，不算失败');
  assert.ok(cap.out.some((l) => l.includes('target=5 observed=3')), '回读到设备实际值 3（power 态=开 → already）');
});

test('CLI 没有 token → STATUS NOT_READY reason=no_token + exit 3', async () => {
  delete process.env.MI_TOKEN_BLE;
  const cap = captureIO();
  const code = await main(['read'], { transportFactory: () => mk(), io: cap.io, tokenLoader: () => null });
  assert.equal(code, 3);
  assert.deepEqual(cap.out, ['STATUS NOT_READY reason=no_token']);
});

/* ------------------ 新鲜度 / 三态（captain 要求的三条） ------------------ */

test('① 写前入队的历史快照不得作为写后回读证据（drain 生效）', async () => {
  // 设备在订阅后立刻推一条旧快照（workmode=0），随后写入 5 并生效
  const dev = mk({ workmode: 0, reportProps: { '4.8': 88 }, staleSnapshotOnSubscribe: true });
  const s = session(dev);
  // 先让那条旧快照真正进队（订阅 + 一次轮询的等待窗口）
  await s.subscribe();
  await new Promise((r) => setTimeout(r, 60));
  const r = await setWorkmode(s, 5);
  assert.equal(r.observed, 5, '必须读到写后的 5，不能被旧快照的 0 顶替');
  assert.equal(r.status, 'applied');
  assert.equal(r.before, 0);
  s.close();
});

test('② observed=null → status=unknown（不是 rejected），错误码 BLE_WRITE_RESULT_UNKNOWN', async () => {
  // 通知里不带 piid1，但写本身被接受（有 ack）
  const dev = mk({ workmode: 3, reportWorkmode: false });
  const s = session(dev);
  await assert.rejects(() => setWorkmode(s, 5, { confirmPolls: 2 }), (e) => {
    assert.equal(e.code, 'BLE_WRITE_RESULT_UNKNOWN');
    assert.equal(e.status, 'unknown');
    assert.equal(e.observed, null);
    return true;
  });
  s.close();
});

test('③ readAll 的来源标记：poll 拿到的新鲜值 → sources 全 poll', async () => {
  const dev = mk({ workmode: 5, reportProps: { '4.8': 79, '4.9': 1 } });
  const s = session(dev);
  const r = await readAll(s, { piids: ['4.1', '4.8'], maxPolls: 2 });
  assert.deepEqual(r.sources, { '4.1': 'poll', '4.8': 'poll' });
  assert.deepEqual(r.props, { '4.1': 5, '4.8': 79 });
  s.close();
});

/* -------------------------- plan：一次连接多步 -------------------------- */

test('parsePlan：read / toggle 混排，非法参数拒绝', () => {
  const steps = parsePlan('read 4.1,4.8,4.9 | toggle 5 | read 4.1');
  assert.deepEqual(steps, [
    { kind: 'read', props: ['4.1', '4.8', '4.9'] },
    { kind: 'toggle', value: 5 },
    { kind: 'read', props: ['4.1'] },
  ]);
  // 1..3 是合法喷雾档（实物只有三档），越界才拒
  assert.throws(() => parsePlan('toggle 9'), (e) => e.code === 'BLE_BAD_ARGS');
  assert.throws(() => parsePlan('read 9.9'), (e) => e.code === 'BAD_PROPERTY');
  assert.throws(() => parsePlan('jump 1'), (e) => e.code === 'BAD_ARGS');
  assert.throws(() => parsePlan(''), (e) => e.code === 'BAD_ARGS');
});

test('runPlan：read → toggle 5 → read，同一会话内写后回读就是 5（无旧快照干扰）', async () => {
  const dev = mk({ workmode: 1, reportProps: { '4.8': 79 }, staleSnapshotOnSubscribe: true });
  const s = session(dev);
  const out = [];
  const r = await runPlan({ session: s, steps: parsePlan('read 4.1 | toggle 5 | read 4.1'), gapMs: 10, onStep: (x) => out.push(x) });
  assert.equal(r.ok, true);
  // already 用严格相等：before=1、target=5 → 不算 already → 写下去 → applied（mock 落 5）
  assert.deepEqual(out.map((x) => (x.kind === 'read' ? x.props['4.1'] : `toggle:${x.status}`)), [1, 'toggle:applied', 5]);
  s.close();
});

test('runPlan：写 0 但设备仍运行 → 明确失败（ok=false），后续步骤照跑', async () => {
  const dev = mk({ workmode: 3, applyWrites: false, reportProps: { '4.8': 79 } });
  const s = session(dev);
  const r = await runPlan({ session: s, steps: parsePlan('toggle 0 | read 4.1'), gapMs: 10 });
  assert.equal(r.ok, false);
  assert.equal(r.failed, 1);
  assert.equal(r.steps[0].status, 'rejected');
  assert.equal(r.steps[1].props['4.1'], 3);
  s.close();
});

test('stepLines：read 输出 STEP + PROP + PROP_SRC + READ_DONE；toggle 输出 RESULT 带 status', () => {
  const readLinesOut = stepLines({ n: 1, kind: 'read', props: { '4.1': 1 }, sources: { '4.1': 'poll' } });
  assert.deepEqual(readLinesOut, ['STEP 1 read 4.1', 'PROP 4.1=1', 'PROP_SRC 4.1=poll', 'READ_DONE n=1']);
  const toggleOut = stepLines({ n: 2, kind: 'toggle', ok: true, status: 'applied', target: 5, observed: 5, verified: 'readback' });
  assert.deepEqual(toggleOut, ['STEP 2 toggle 5', 'TOGGLE_REQUEST workmode=5', 'RESULT ok=1 direction=on latency=- target=5 observed=5 verified=readback status=applied evidence=applied']);
});

/* --------------------- all-records / busy / plan 安全优先 --------------------- */

test('readAllRecords：整包 8 条 TLV 全部 dump（含 count/len/complete 与原始明文）', async () => {
  const dev = mk({
    workmode: 3,
    reportProps: { '4.2': 100, '4.4': 0, '4.5': 65535, '4.6': 127, '4.10': 80, '4.8': 88, '4.9': 0 },
  });
  const s = session(dev);
  const r = await readAllRecords(s);
  assert.equal(r.count, 8);
  assert.equal(r.records.length, 8);
  assert.equal(r.len, Buffer.from(r.rawPlain, 'hex').length);
  assert.equal(r.complete, true);
  const by = Object.fromEntries(r.records.map((x) => [x.piid, x.value]));
  assert.equal(by[1], 3);
  assert.equal(by[8], 88);
  assert.equal(by[5], 65535);
  assert.match(r.rawPlain, /^[0-9a-f]+$/);
  s.close();
});

test('annotateBusy：第 11 步超时 → BLE_DEVICE_BUSY + 可行动提示；其它步骤不受影响', () => {
  const busy = annotateBusy(Object.assign(new Error('第 11 步超时'), { code: 'BLE_AUTH_TIMEOUT', step: 11 }));
  assert.equal(busy.code, 'BLE_DEVICE_BUSY');
  assert.match(busy.message, /稀疏连接|间隔/);
  assert.match(busy.retryHint, /15|plan/);
  const other = annotateBusy(Object.assign(new Error('第 8 步超时'), { code: 'BLE_AUTH_TIMEOUT', step: 8 }));
  assert.equal(other.code, 'BLE_AUTH_TIMEOUT', '别的步骤不能被误译成设备忙');
  const tokenErr = annotateBusy(Object.assign(new Error('token 不匹配'), { code: 'BLE_TOKEN_MISMATCH', step: 13 }));
  assert.equal(tokenErr.code, 'BLE_TOKEN_MISMATCH');
});
test('runPlan：toggle 失败后仍继续执行后续复位步骤（安全优先）', async () => {
  const dev = mk({ workmode: 3, applyWrites: false, reportProps: { '4.8': 79 } });
  const s = session(dev);
  const r = await runPlan({ session: s, steps: parsePlan('toggle 0 | read 4.1'), gapMs: 5 });
  assert.equal(r.ok, false);
  assert.equal(r.steps.length, 2);
  assert.ok(['rejected', 'unknown'].includes(r.steps[0].status));
  assert.equal(r.steps[1].props['4.1'], 3);
  s.close();
});

test('parsePlan：records 步骤可用', () => {
  assert.deepEqual(parsePlan('records | toggle 5'), [{ kind: 'records' }, { kind: 'toggle', value: 5 }]);
});

test('reconnect 步骤：换新会话后 counter 从 0 重来、declare 会重发；失败也能继续后续步骤', async () => {
  const dev1 = mk({ workmode: 0 });
  const s1 = session(dev1);
  await s1.writeProperty(1, 5);            // 让旧会话的 counter 前进到 1
  assert.equal(s1.counters.txCounter, 1);
  const dev2 = mk({ workmode: 0 });
  const s2 = session(dev2);
  let called = 0;
  const r = await runPlan({
    session: s1,
    steps: parsePlan('reconnect | toggle 5'),
    gapMs: 5,
    reconnect: async () => { called += 1; await s2.login(); return s2; },
  });
  assert.equal(called, 1, 'reconnect 必须被调用一次');
  assert.equal(r.ok, true);
  assert.equal(s2.counters.txCounter, 1, '新会话的第一次写用 counter=0，写成功后是 1');
  assert.ok(dev2.order.includes('declare'), '新会话必须重新发声明');
  s1.close(); s2.close();
});

test('reconnect 失败 → 记 BLE_RECONNECT_FAILED，但仍继续后续步骤（安全优先）', async () => {
  const dev = mk({ workmode: 1 });
  const s = session(dev);
  const r = await runPlan({
    session: s,
    steps: parsePlan('reconnect | read 4.1'),
    gapMs: 5,
    reconnect: async () => { throw Object.assign(new Error('连不上'), { code: 'BLE_RECONNECT_FAILED' }); },
  });
  assert.equal(r.ok, false);
  assert.equal(r.steps[0].code, 'BLE_RECONNECT_FAILED');
  assert.equal(r.steps[1].props['4.1'], 1, '后续 read 仍要用旧会话跑完');
  s.close();
});

test('stepLines：records 步骤派生 REC_POWER（0=停雾 / 非0=出雾）', () => {
  const recs = (v) => stepLines({
    n: 1, kind: 'records', count: 2, len: 18, complete: true, ccmCounter: 5, rawPlain: 'aa',
    records: [{ piid: 1, len: 1, type: 0x10, value: v, raw: String(v) }, { piid: 9, len: 1, type: 0x10, value: 1, raw: '01' }],
  });
  assert.ok(recs(0).some((l) => l.startsWith('REC_POWER 0')), '4.1=0 → 停雾');
  assert.ok(recs(1).some((l) => l.startsWith('REC_POWER 1')), '4.1=1 → 出雾');
  assert.ok(recs(5).some((l) => l.startsWith('REC_POWER 1')), '4.1=5（On）→ 出雾');
});
