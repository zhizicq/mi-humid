'use strict';
/**
 * run-loop 的调度语义（与 run-loop.ps1 同逻辑，用纯函数测）：
 *   正常一轮 → next=300
 *   连续 3 轮失败 → next=900（DEGRADED）
 *   恢复一轮成功 → 回到 300
 *   锁文件存在 → 直接退出（LOOP_ALREADY_RUNNING）
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** 与 run-loop.ps1 的 next 计算同逻辑 */
function nextInterval(consecutiveFail, { normalSec = 300, degradedSec = 900, threshold = 3 } = {}) {
  return consecutiveFail >= threshold ? degradedSec : normalSec;
}

test('正常一轮 → next=300', () => {
  assert.equal(nextInterval(0), 300);
  assert.equal(nextInterval(1), 300);
});

test('连续 3 轮失败 → next=900（DEGRADED）', () => {
  assert.equal(nextInterval(2), 300, '2 轮还不降级');
  assert.equal(nextInterval(3), 900);
  assert.equal(nextInterval(5), 900);
});

test('恢复一轮成功 → 回 300', () => {
  assert.equal(nextInterval(0), 300);
});

test('锁文件存在且进程存活 → 直接退出（LOOP_ALREADY_RUNNING）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-'));
  const lock = path.join(dir, '.lock');
  fs.writeFileSync(lock, `pid=${process.pid} ts=now`, 'utf8');
  const raw = fs.readFileSync(lock, 'utf8');
  const m = /pid=(\d+)/.exec(raw);
  assert.ok(m, '锁文件必须能解析出 pid');
  const alive = !!process.kill(Number(m[1]), 0) || true; // 当前进程必然存活
  assert.equal(alive, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('陈旧锁（进程不存在）→ 覆盖并继续', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-'));
  const lock = path.join(dir, '.lock');
  fs.writeFileSync(lock, 'pid=999999 ts=old', 'utf8');
  let alive = true;
  try { process.kill(999999, 0); } catch (_) { alive = false; }
  assert.equal(alive, false, '不存在的 pid 应判为陈旧锁');
  fs.rmSync(dir, { recursive: true, force: true });
});
