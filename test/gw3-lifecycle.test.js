'use strict';
/**
 * 网关连接生命周期：单飞锁 / telnet 自愈重启 / ESPhome 优雅关（gracefulClose）
 * 教训：btproxy 1.1.1 一条连接挂住没优雅断开 → 后续所有 HELLO 被饿死（实测两次）。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');

const {
  acquireGatewayLock,
  releaseGatewayLock,
  telnetRestartBtproxy,
} = require('../gateway/gw3-lifecycle.js');
const { EsphomeClient } = require('../ble/gw3-bridge/esphome-api.js');
const { startMockServer } = require('../ble/gw3-bridge/test/mock-esphome-server.js');

test('单飞锁：别的活进程持锁 → 拿不到（ok:false 带 holder）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw3lock-'));
  const lockFile = path.join(dir, 'gw3.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, ts: 'x' }), 'utf8'); // 父进程一定活着且 != 本进程
  const r = acquireGatewayLock({ lockFile });
  assert.equal(r.ok, false);
  assert.equal(r.holder.pid, process.ppid);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('单飞锁：陈旧锁（进程已死）→ 直接覆盖拿到', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw3lock-'));
  const lockFile = path.join(dir, 'gw3.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, ts: 'x' }), 'utf8');
  const r = acquireGatewayLock({ lockFile });
  assert.equal(r.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid, process.pid);
  releaseGatewayLock(r);
  assert.equal(fs.existsSync(lockFile), false, 'release 后锁文件应删掉');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('单飞锁：本进程已持锁时再 acquire 幂等 ok；release 只删自己的锁', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw3lock-'));
  const lockFile = path.join(dir, 'gw3.lock');
  const a = acquireGatewayLock({ lockFile });
  assert.equal(a.ok, true);
  const b = acquireGatewayLock({ lockFile });
  assert.equal(b.ok, true);
  releaseGatewayLock(b);
  assert.equal(fs.existsSync(lockFile), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('telnet 自愈：login→password→提示符后依次执行 off → (3.5s) → on → exit', async () => {
  const cmds = [];
  const server = net.createServer((sock) => {
    sock.write('gw3 login: ');
    let buf = '';
    let stage = 0;
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      while (buf.includes('\n')) {
        const i = buf.indexOf('\n');
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        if (stage === 0) {
          stage = 1;
          sock.write('Password: ');
        } else if (stage === 1) {
          stage = 2;
          sock.write('\r\n# ');
        } else {
          cmds.push(line);
          if (line === 'exit') {
            try {
              sock.end();
            } catch (_) { /* ignore */ }
          }
        }
      }
    });
    sock.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const logs = [];
  const r = await telnetRestartBtproxy({
    host: '127.0.0.1',
    port,
    user: 'testuser',
    password: 'sup3r-secret-pw',
    log: (m) => logs.push(m),
    totalTimeoutMs: 20000,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(cmds.includes('sh /data/gw3-btproxy.sh off'), `应发 off：${JSON.stringify(cmds)}`);
  assert.ok(cmds.includes('sh /data/gw3-btproxy.sh on'), `应发 on：${JSON.stringify(cmds)}`);
  assert.ok(cmds.indexOf('sh /data/gw3-btproxy.sh off') < cmds.indexOf('sh /data/gw3-btproxy.sh on'));
  assert.ok(!logs.join('\n').includes('sup3r-secret-pw'), '密码不能进日志');
  await new Promise((r) => server.close(r));
});

test('gracefulClose：发 DisconnectRequest(5) 并等对端回应/关闭后再断 socket', async () => {
  const mock = await startMockServer({ expectedAddrType: 1 });
  const c = new EsphomeClient({ host: '127.0.0.1', port: mock.port });
  await c.open({ timeoutMs: 5000, helloTimeoutMs: 5000 });
  await c.gracefulClose({ timeoutMs: 1500 });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(mock.state.disconnectRequests, 1, '必须发过 DisconnectRequest');
  assert.equal(c._closed, true);
  await mock.close();
});
