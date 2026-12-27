'use strict';
/**
 * gw3-bridge 端到端测试：真实子进程 + 假 ESPHome API 服务器（127.0.0.1 随机端口）
 * 覆盖：握手 → READY → R（成功 / ATT 错误）→ W → 通知转发（N）→ QUIT 退出码 0；
 *       地址类型猜测失败后的重试；handle 重映射（0x0021→0x0031 / 0x0024→0x0034）。
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawn } = require('child_process');

const { startMockServer } = require('./mock-esphome-server.js');

const BRIDGE = path.join(__dirname, '..', 'gw3-bridge.js');
const MAC = 'FF:FF:7B:02:1C:F2';

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GW3_')) delete env[k];
  delete env.MI_BLE_BRIDGE_CMD;
  delete env.MI_BLE_READY_TIMEOUT_MS;
  return {
    ...env,
    GW3_NO_LOCK: '1',
    GW3_CONNECT_GAP_MS: '60',
    GW3_CONNECT_TIMEOUT_MS: '2500',
    GW3_WAIT_ADV_MS: '0',
    ...extra,
  };
}

function startBridge(extraEnv) {
  const child = spawn(process.execPath, [BRIDGE, 'bridge', MAC], {
    env: cleanEnv(extraEnv),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const lines = [];
  const errLines = [];
  let sbuf = '';
  child.stdout.on('data', (d) => {
    sbuf += d.toString('utf8');
    let i;
    while ((i = sbuf.indexOf('\n')) >= 0) {
      const l = sbuf.slice(0, i).replace(/\r$/, '').trim();
      sbuf = sbuf.slice(i + 1);
      if (l) lines.push(l);
    }
  });
  let ebuf = '';
  child.stderr.on('data', (d) => {
    ebuf += d.toString('utf8');
    let i;
    while ((i = ebuf.indexOf('\n')) >= 0) {
      const l = ebuf.slice(0, i).replace(/\r$/, '').trim();
      ebuf = ebuf.slice(i + 1);
      if (l) errLines.push(l);
    }
  });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return { child, lines, errLines, exited };
}

function waitLine(ctx, re, ms = 12000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const hit = ctx.lines.find((l) => re.test(l));
      if (hit) return resolve(hit);
      if (Date.now() - t0 > ms) {
        return reject(new Error(`等待 ${re} 超时；stdout=${JSON.stringify(ctx.lines)} stderr=${JSON.stringify(ctx.errLines.slice(-6))}`));
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

function send(ctx, line) {
  ctx.child.stdin.write(`${line}\n`);
}


test('e2e：握手 → READY → R 固件版本 → R 错误(ATT) → W → 通知 → QUIT（exit 0）', async () => {
  const mock = await startMockServer({
    expectedAddrType: 0,
    errorRead: { 0x001e: 5 },
    notifyAfterWrite: { handle: 0x0021, notifyHandle: 0x0024, data: '000002000100' },
  });
  const ctx = startBridge({ GW3_HOST: '127.0.0.1', GW3_PORT: String(mock.port), GW3_SCAN_SEC: '0' });
  try {
    await waitLine(ctx, /^READY$/);
    assert.equal(mock.state.helloRequest.major, 1);
    assert.equal(mock.state.connectRequests.length, 1, '未观测广播 → 默认 public(0)，一次成功');
    assert.equal(mock.state.connectRequests[0].addressType, 0);
    assert.equal(mock.state.connectRequests[0].hasAddressType, true, 'has_address_type 必须为 true（bsproxy 强要求）');

    // 服务发现分批被正确累积（mock 故意分两批）
    assert.ok(mock.state.servicesRequested >= 1);
    // notify 特征全部开启
    const enabled = mock.state.notifiesEnabled.filter((x) => x.enable).map((x) => x.handle);
    for (const h of [0x0015, 0x0018, 0x001b, 0x001e, 0x0021, 0x0024, 0x0027]) {
      assert.ok(enabled.includes(h), `应订阅 handle ${h.toString(16)}，实际 ${enabled.map((x) => x.toString(16))}`);
    }

    // 读固件版本（handle 0x0010 = uuid 0x0004）
    send(ctx, 'R 0010');
    const r1 = await waitLine(ctx, /^OK R 0010 /);
    assert.equal(r1, `OK R 0010 ${Buffer.from('2.1.1_0006').toString('hex')}`);

    // 读被拒（ATT 错误 0x05）→ transport 层要求 reason 里有 att=0x05
    send(ctx, 'R 001e');
    const r2 = await waitLine(ctx, /^ERR R 001e /);
    assert.match(r2, /att=0x05/);

    // 写业务通道 → OK W + 设备通知（0x0024）转成 N 0024
    send(ctx, 'W 0021 0100');
    await waitLine(ctx, /^OK W 0021$/);
    const n = await waitLine(ctx, /^N 0024 /);
    assert.equal(n, 'N 0024 000002000100');
    assert.deepEqual(mock.state.writes[0], { handle: 0x0021, data: '0100', response: false });

    send(ctx, 'QUIT');
    const { code } = await ctx.exited;
    assert.equal(code, 0, `QUIT 应 exit 0，stderr=${JSON.stringify(ctx.errLines.slice(-4))}`);
  } finally {
    try {
      ctx.child.kill();
    } catch (_) { /* ignore */ }
    await mock.close();
  }
});

test('e2e：handle 重映射（我们的 0x0021→ESP 0x0031、0x0024→0x0034，通知要反查回 0x0024）', async () => {
  const services = [
    {
      shortUuid: 0xfe95,
      handle: 0x000e,
      chars: [
        { shortUuid: 0x0004, handle: 0x0010, descriptorHandle: 0x0011, properties: 0x02 },
        { shortUuid: 0x0010, handle: 0x0015, descriptorHandle: 0x0016, properties: 0x14 },
        { shortUuid: 0x0019, handle: 0x0018, descriptorHandle: 0x0019, properties: 0x14 },
        { shortUuid: 0x001a, handle: 0x0031, descriptorHandle: 0x0032, properties: 0x14 },
        { shortUuid: 0x001b, handle: 0x0034, descriptorHandle: 0x0035, properties: 0x14 },
      ],
    },
  ];
  const mock = await startMockServer({
    expectedAddrType: 1,
    services,
    notifyAfterWrite: { handle: 0x0031, notifyHandle: 0x0034, data: 'deadbeef' },
  });
  const ctx = startBridge({ GW3_HOST: '127.0.0.1', GW3_PORT: String(mock.port), GW3_SCAN_SEC: '2' });
  try {
    await waitLine(ctx, /^READY$/);
    assert.equal(mock.state.advSubscribed, false, '扫描结束后应退订广播');

    send(ctx, 'W 0021 0100');
    await waitLine(ctx, /^OK W 0021$/);
    const n = await waitLine(ctx, /^N 0024 deadbeef$/);
    assert.equal(n, 'N 0024 deadbeef');
    assert.equal(mock.state.writes[0].handle, 0x0031, '我们的 0x0021 在 ESP 侧是 0x0031');
    // 写 CCCD 0x0022 → 0x0032
    send(ctx, 'W 0022 0100');
    await waitLine(ctx, /^OK W 0022$/);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(mock.state.writes[1].handle, 0x0032, 'CCCD 0x0022 在 ESP 侧是 0x0032');

    send(ctx, 'QUIT');
    const { code } = await ctx.exited;
    assert.equal(code, 0);
  } finally {
    try {
      ctx.child.kill();
    } catch (_) { /* ignore */ }
    await mock.close();
  }
});

test('e2e：address_type 猜错（默认 0 被拒，mock 要 random=1）→ 自动换 type 重试成功', async () => {
  const mock = await startMockServer({ expectedAddrType: 1 });
  const ctx = startBridge({ GW3_HOST: '127.0.0.1', GW3_PORT: String(mock.port), GW3_SCAN_SEC: '0' });
  try {
    await waitLine(ctx, /^READY$/);
    const connects = mock.state.connectRequests.filter((r) => r.requestType === 4 || r.requestType === 5);
    assert.equal(connects.length, 2, '应重试一次');
    assert.equal(connects[0].addressType, 0, '首次默认 public 0');
    assert.equal(connects[1].addressType, 1, '被拒后重试换 1');
    assert.ok(mock.state.connectRequests.some((r) => r.requestType === 1), '失败后应发 DISCONNECT(type=1) 清残槽');
    send(ctx, 'QUIT');
    const { code } = await ctx.exited;
    assert.equal(code, 0);
  } finally {
    try {
      ctx.child.kill();
    } catch (_) { /* ignore */ }
    await mock.close();
  }
});

test('e2e：广播里拿到 address_type（GW3_SCAN_SEC=2）优先于 MAC 高位猜测', async () => {
  const mock = await startMockServer({ expectedAddrType: 0, advertisement: { address: MAC, rssi: -61, addressType: 0 } });
  const ctx = startBridge({ GW3_HOST: '127.0.0.1', GW3_PORT: String(mock.port), GW3_SCAN_SEC: '2' });
  try {
    await waitLine(ctx, /^READY$/);
    assert.equal(mock.state.connectRequests.length, 1, '广播给了 address_type=0，应一次成功');
    assert.equal(mock.state.connectRequests[0].addressType, 0);
    send(ctx, 'QUIT');
    await ctx.exited;
  } finally {
    try {
      ctx.child.kill();
    } catch (_) { /* ignore */ }
    await mock.close();
  }
});

test('e2e：ESPHome 不可达 → 进程退出 1（不挂死）', async () => {
  // 占一个端口再释放，保证没人监听
  const net = require('net');
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  const ctx = startBridge({ GW3_HOST: '127.0.0.1', GW3_PORT: String(port), GW3_SCAN_SEC: '0' });
  const { code } = await ctx.exited;
  assert.equal(code, 1);
  assert.ok(ctx.errLines.some((l) => /FATAL connect/.test(l)), `stderr 应有 FATAL connect，实际 ${JSON.stringify(ctx.errLines)}`);
  assert.ok(!ctx.lines.includes('READY'), '不能发 READY');
});

test('e2e：ESPHome API 密码（GW3_API_PASSWORD）认证通过', async () => {
  const mock = await startMockServer({ expectedAddrType: 1, password: 'pw-for-test' });
  const ctx = startBridge({
    GW3_HOST: '127.0.0.1',
    GW3_PORT: String(mock.port),
    GW3_SCAN_SEC: '0',
    GW3_API_PASSWORD: 'pw-for-test',
  });
  try {
    await waitLine(ctx, /^READY$/);
    assert.ok(ctx.errLines.some((l) => /auth ok/.test(l)));
    send(ctx, 'QUIT');
    await ctx.exited;
  } finally {
    try {
      ctx.child.kill();
    } catch (_) { /* ignore */ }
    await mock.close();
  }
});

test('e2e：密码错误 → 退出 1（不打印密码）', async () => {
  const mock = await startMockServer({ expectedAddrType: 1, password: 'right-pw' });
  const ctx = startBridge({
    GW3_HOST: '127.0.0.1',
    GW3_PORT: String(mock.port),
    GW3_SCAN_SEC: '0',
    GW3_API_PASSWORD: 'wrong-pw',
  });
  try {
    const { code } = await ctx.exited;
    assert.equal(code, 1);
    assert.ok(ctx.errLines.some((l) => /FATAL auth/.test(l)));
    assert.ok(!ctx.errLines.join('\n').includes('wrong-pw'), '不得把密码打进日志');
  } finally {
    try {
      ctx.child.kill();
    } catch (_) { /* ignore */ }
    await mock.close();
  }
});
