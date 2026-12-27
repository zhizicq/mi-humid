'use strict';
/**
 * 按湿度分档控制（用户设定阈值 + 回差/台阶）
 *
 * 2026-12-28（第二版，补回差带）：
 *   rh < 55            → 3 档（levelHigh）
 *   55 ≤ rh < 60       → 2 档（levelLow）
 *   60 ≤ rh < 63       → 保持当前（cur=0 保持 0；cur=2/3 保持当前档）
 *   rh ≥ 63            → 关（0，stopRh=63）
 * downHyst=2（3 档时 rh<57 不降）、stepwise=true
 */

const test = require('node:test');
const assert = require('node:assert');

const { decideLevel, DEFAULTS } = require('../lib/level-policy.js');

test('阈值直判：49 → 3（全力）', () => {
  assert.equal(decideLevel({ rh: 49, current: 0 }).desired, 3);
});
test('阈值直判：54 → 3（全力）', () => {
  assert.equal(decideLevel({ rh: 54, current: 0 }).desired, 3);
});
test('阈值直判：55 → 2（中度）', () => {
  assert.equal(decideLevel({ rh: 55, current: 2 }).desired, 2);
  assert.equal(decideLevel({ rh: 55, current: 0 }).desired, 2);
});
test('阈值直判：59 → 2（中度）', () => {
  assert.equal(decideLevel({ rh: 59, current: 2 }).desired, 2);
});

test('回差带 60–63：cur=0 → 保持 0（不开）', () => {
  for (const rh of [60, 61, 62]) assert.equal(decideLevel({ rh, current: 0 }).desired, 0, `rh=${rh}`);
});
test('回差带 60–63：cur=2 → 保持 2（不升 3）', () => {
  for (const rh of [60, 61, 62]) assert.equal(decideLevel({ rh, current: 2 }).desired, 2, `rh=${rh}`);
});
test('回差带 60–63：cur=3 → 保持 3', () => {
  for (const rh of [60, 61, 62]) assert.equal(decideLevel({ rh, current: 3 }).desired, 3, `rh=${rh}`);
});
test('阈值直判：63 → 0（关）', () => {
  assert.equal(decideLevel({ rh: 63, current: 2 }).desired, 0);
  assert.equal(decideLevel({ rh: 63, current: 3 }).desired, 0);
});

test('55–60 区：cur=0 也是 desired 2；cur=2/3 见下', () => {
  assert.equal(decideLevel({ rh: 57, current: 0 }).desired, 2);
  assert.equal(decideLevel({ rh: 57, current: 2 }).desired, 2);
});

test('降档回差：当前 3 档、rh=56 不降（< lowRh+downHyst=57）', () => {
  const r = decideLevel({ rh: 56, current: 3 });
  assert.equal(r.desired, 3, '56 < 57，保持 3 档');
});
test('降档回差：当前 3 档、rh=57 降到 2；rh=55 仍保持 3', () => {
  assert.equal(decideLevel({ rh: 57, current: 3 }).desired, 2);
  assert.equal(decideLevel({ rh: 55, current: 3 }).desired, 3);
});

test('target==current → reason=no_change（上层 SKIP）', () => {
  const r = decideLevel({ rh: 49, current: 3 });
  assert.equal(r.target, 3);
  assert.equal(r.reason, 'no_change');
});

test('台阶式：当前 0、rh=49 → 先到 1（下一轮再到 2、3）', () => {
  const r = decideLevel({ rh: 49, current: 0 });
  assert.equal(r.desired, 3);
  assert.equal(r.target, 1, 'stepwise 一次只走一档');
});

test('台阶式：当前 0、rh=55 → 先到 1（desired=2 差 2 档）', () => {
  const r = decideLevel({ rh: 55, current: 0 });
  assert.equal(r.desired, 2);
  assert.equal(r.target, 1);
});

test('台阶式关闭：当前 3、rh=63 → 先到 2（不是直接 0）', () => {
  const r = decideLevel({ rh: 63, current: 3 });
  assert.equal(r.desired, 0);
  assert.equal(r.target, 2);
});

test('stepwise=false → 直接到目标档', () => {
  const r = decideLevel({ rh: 49, current: 0, cfg: { stepwise: false } });
  assert.equal(r.target, 3);
});

test('湿度缺失 → 保持当前档（no_humidity）', () => {
  const r = decideLevel({ rh: null, current: 2 });
  assert.equal(r.target, 2);
  assert.equal(r.reason, 'no_humidity');
});

test('配置可覆盖（levelLow/levelHigh/阈值）', () => {
  assert.equal(decideLevel({ rh: 49, current: 0, cfg: { levelHigh: 1, stepwise: false } }).target, 1);
  assert.equal(decideLevel({ rh: 57, current: 0, cfg: { levelLow: 1, stepwise: false } }).target, 1);
  assert.equal(DEFAULTS.lowRh, 55);
  assert.equal(DEFAULTS.highRh, 60);
  assert.equal(DEFAULTS.stopRh, 63);
});

test('同源 current：power=true, level=1, rh=56 → target=2', () => {
  const r = decideLevel({ rh: 56, current: 1 });
  assert.equal(r.desired, 2);
  assert.equal(r.target, 2, '1→2 只差一档，直接到 2');
});

test('同源 current：power=true, level=3, rh=49 → target=3（不回退）', () => {
  const r = decideLevel({ rh: 49, current: 3 });
  assert.equal(r.target, 3, '已在最高档，保持');
  assert.equal(r.reason, 'no_change');
});

test('同源 current：power=false（level=null）→ current 视为 0，rh=49 → target=1（台阶起点）', () => {
  const current = null ? 1 : 0; // 与 controller 的 `power ? (level ?? 1) : 0` 同源
  const r = decideLevel({ rh: 49, current });
  assert.equal(r.desired, 3);
  assert.equal(r.target, 1, '关着时先到 1（台阶式）');
});
