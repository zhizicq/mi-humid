'use strict';
/** transport-stdio.js：行协议逐字节对齐（fake spawn，不碰真蓝牙） */

const test = require('node:test');
const assert = require('node:assert');
const { PassThrough } = require('stream');
const { EventEmitter } = require('events');

const { createStdioTransport } = require('../transport-stdio.js');

function fakeSpawn() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 4321;
  child.kill = () => { child.emit('exit', 0, 'SIGTERM'); };
  const written = [];
  child.stdin.on('data', (b) => written.push(b.toString('utf8')));
  return { child, written };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test('READY 之前 ready 不 resolve；收到 READY 后 resolve', async () => {
  const { child } = fakeSpawn();
  const t = createStdioTransport({ gattToolPath: 'X.exe', mac: 'AA:BB:CC:DD:EE:FF', spawnImpl: () => child, readyTimeoutMs: 500 });
  let done = false;
  t.ready.then(() => { done = true; });
  await tick();
  assert.equal(done, false);
  child.stdout.write('READY\n');
  await tick();
  assert.equal(done, true);
  await t.close();
});

test('write 发出 `W 0015 a4`，收到 OK 后 resolve acked=true', async () => {
  const { child, written } = fakeSpawn();
  const t = createStdioTransport({ gattToolPath: 'X.exe', spawnImpl: () => child, readyTimeoutMs: 200, ackTimeoutMs: 200 });
  child.stdout.write('READY\n');
  await t.ready;

  const p = t.write(0x0015, Buffer.from('a4', 'hex'));
  await tick();
  assert.equal(written.join(''), 'W 0015 a4\n', '下行必须是「W <handle4> <hex>\\n」');
  child.stdout.write('OK W 0015\n');
  assert.deepEqual(await p, { acked: true });
  await t.close();
});

test('N <handle> <hex> → notify 事件（handle 解析成数字、buf 是 Buffer）', async () => {
  const { child } = fakeSpawn();
  const t = createStdioTransport({ gattToolPath: 'X.exe', spawnImpl: () => child, readyTimeoutMs: 200 });
  const got = [];
  t.on('notify', (h, b) => got.push({ h, hex: b.toString('hex') }));
  child.stdout.write('READY\n');
  await t.ready;
  child.stdout.write('N 0018 00000101\n');
  child.stdout.write('N 0015 21000000\r\n'); // 兼容 CRLF
  await tick();
  assert.deepEqual(got, [{ h: 0x0018, hex: '00000101' }, { h: 0x0015, hex: '21000000' }]);
  await t.close();
});

test('N 行的 hex 带空格（现场 bridge 的真实格式）也能解析', async () => {
  const { child } = fakeSpawn();
  const t = createStdioTransport({ gattToolPath: 'X.exe', spawnImpl: () => child, readyTimeoutMs: 200 });
  const got = [];
  t.on('notify', (h, b) => got.push({ h, hex: b.toString('hex') }));
  child.stdout.write('READY\n');
  await t.ready;
  child.stdout.write('N 0018 00 00 04 00 06 F2\n'); // ← 现场就是这样打的
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(got, [{ h: 0x0018, hex: '0000040006f2' }]);
  await t.close();
});

test('ERR write 0015 <code> → 正在等的那次 write 被 reject', async () => {
  const { child } = fakeSpawn();
  const t = createStdioTransport({ gattToolPath: 'X.exe', spawnImpl: () => child, readyTimeoutMs: 200, ackTimeoutMs: 5000 });
  child.stdout.write('READY\n');
  await t.ready;
  const p = t.write(0x0015, Buffer.from('24000000', 'hex'));
  await tick();
  child.stdout.write('ERR write 0015 5\n');
  await assert.rejects(() => p, (e) => e.code === 'BLE_TOOL_ERR' && e.handle === 0x0015);
  await t.close();
});

test('没有 OK 也不死等：ackTimeoutMs 后 resolve acked=false（WWR 是 fire-and-forget）', async () => {
  const { child } = fakeSpawn();
  const t = createStdioTransport({ gattToolPath: 'X.exe', spawnImpl: () => child, readyTimeoutMs: 200, ackTimeoutMs: 60 });
  child.stdout.write('READY\n');
  await t.ready;
  const r = await t.write(0x0018, Buffer.from('00000300', 'hex'));
  assert.deepEqual(r, { acked: false });
  assert.equal(t.stats.unacked, 1);
  await t.close();
});

test('进程退出 → 后续 write 立刻失败，close 事件触发', async () => {
  const { child } = fakeSpawn();
  const t = createStdioTransport({ gattToolPath: 'X.exe', spawnImpl: () => child, readyTimeoutMs: 200 });
  let closed = 0;
  t.on('close', () => { closed += 1; });
  child.stdout.write('READY\n');
  await t.ready;
  child.emit('exit', 7, null);
  await tick();
  assert.equal(closed, 1);
  await assert.rejects(() => t.write(0x0015, Buffer.from('a4', 'hex')), (e) => e.code === 'BLE_TRANSPORT_CLOSED');
});

test('close() 会结束 stdin（让工具按契约自行退出，不硬杀）', async () => {
  const { child } = fakeSpawn();
  const t = createStdioTransport({ gattToolPath: 'X.exe', spawnImpl: () => child, readyTimeoutMs: 200 });
  child.stdout.write('READY\n');
  await t.ready;
  const p = t.close();
  await tick();
  assert.equal(child.stdin.writableEnded, true);
  child.stdout.write(''); // 无操作
  child.emit('exit', 0, null);
  await p;
});

test('READY 超时 → 明确报 BLE_READY_TIMEOUT', async () => {
  const { child } = fakeSpawn();
  const t = createStdioTransport({ gattToolPath: 'X.exe', spawnImpl: () => child, readyTimeoutMs: 30 });
  await assert.rejects(() => t.ready, (e) => e.code === 'BLE_READY_TIMEOUT');
});

test('缺 gattToolPath / spawn 抛错 → 明确 code', () => {
  assert.throws(() => createStdioTransport({}), /gattToolPath/);
  assert.throws(
    () => createStdioTransport({ gattToolPath: 'X.exe', spawnImpl: () => { throw new Error('ENOENT'); } }),
    (e) => e.code === 'BLE_SPAWN_FAILED',
  );
});

test('上行帧必须进流水（log tx）：W 0021 … 一行不落', async () => {
  const { child } = fakeSpawn();
  const lines = [];
  const t2 = createStdioTransport({ gattToolPath: 'X.exe', spawnImpl: () => child, readyTimeoutMs: 200, ackTimeoutMs: 100,
    log: (tag, line) => lines.push(`${tag} ${line}`) });
  child.stdout.write('READY\n');
  await t2.ready;
  const p = t2.write(0x0021, Buffer.from('01000000aabb', 'hex'));
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(lines.some((l) => l === 'tx W 0021 01000000aabb'), '流水里必须出现 tx W 0021 …');
  child.stdout.write('OK W 0021\n');
  await p;
  await t2.close();
});

test('OK W / ERR / READY 也必须进流水（否则“帧有没有发出去”无法自证）', async () => {
  const { child } = fakeSpawn();
  const lines = [];
  const t2 = createStdioTransport({ gattToolPath: 'X.exe', spawnImpl: () => child, readyTimeoutMs: 200, ackTimeoutMs: 200,
    log: (tag, line) => lines.push(tag + ' ' + line) });
  child.stdout.write('READY\n');
  await t2.ready;
  const p = t2.write(0x0021, Buffer.from('0100', 'hex'));
  await new Promise((r) => setTimeout(r, 10));
  child.stdout.write('OK W 0021\n');
  await p;
  assert.ok(lines.includes('stdout READY'), 'READY 要留痕');
  assert.ok(lines.includes('stdout OK W 0021'), 'OK W 必须留痕');
  await t2.close();
});
