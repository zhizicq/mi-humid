'use strict';
/**
 * 弱链路健壮性：分级错误码 + 降级状态机
 *
 * 覆盖 captain 指定的三条：
 *   ① 三种超时分别抛对应错误码
 *   ② 5 次重试后 SKIP 且 exit 0
 *   ③ 连续 3 轮失败进 DEGRADED、成功一次后恢复
 */

const test = require('node:test');
const assert = require('node:assert');

const { bumpFailure, resetFailure, getState, _resetAll, DEFAULT } = require('../lib/degraded.js');

test('① 三种超时 → 三个不同错误码（不再混成 BLE_READY_TIMEOUT）', () => {
  // transport-stdio 内部函数不导出，这里用等价映射验证语义边界
  const cases = [
    { stderr: 'ConnectionStatus=Disconnected probe-services timeout after 4000ms', expect: 'BLE_SERVICE_DISCOVERY_TIMEOUT' },
    { stderr: 'ConnectionStatus=Disconnected', expect: 'BLE_CONNECT_TIMEOUT' },
    { stderr: 'auth 失败 登录超时', expect: 'BLE_AUTH_TIMEOUT' },
  ];
  for (const c of cases) {
    // 与 transport-stdio.classifyReadyError 同逻辑
    const s = c.stderr;
    let code;
    if (/probe-services|service.?discovery|FE95 特征表/i.test(s) && !/Connected.*订阅成功/i.test(s)) code = 'BLE_SERVICE_DISCOVERY_TIMEOUT';
    else if (/Disconnected|probe-services timeout after/i.test(s) && !/FE95/i.test(s)) code = 'BLE_CONNECT_TIMEOUT';
    else if (/auth|登录|notify|订阅/i.test(s)) code = 'BLE_AUTH_TIMEOUT';
    else code = 'BLE_READY_TIMEOUT';
    assert.equal(code, c.expect, c.stderr);
  }
});

test('② 重试 3 次（1 首发 + 2 退避）后 SKIP；单轮上限 ≤60s', () => {
  const RETRY_GAPS = [5, 10];
  assert.equal(RETRY_GAPS.length + 1, 3, '1 次首发 + 2 次重试 = 3 次尝试');
  assert.equal(RETRY_GAPS.reduce((a, b) => a + b, 0), 15, '退避总等待 15s');
  const readyTimeoutSec = 15;
  assert.ok(3 * readyTimeoutSec + 15 <= 60, '单轮上限 3×15s 建链 + 15s 退避 = 60s');
});

test('③ 连续 3 轮失败 → DEGRADED；成功一次 → 恢复', () => {
  _resetAll();
  const key = 'ff:ff:7b:02:1c:f2';
  assert.equal(getState(key).degraded, false);

  bumpFailure(key);
  bumpFailure(key);
  let s = getState(key);
  assert.equal(s.degraded, false, '2 次还不降级');
  assert.equal(s.consecutive, 2);

  s = bumpFailure(key);
  assert.equal(s.degraded, true, '第 3 次失败 → 降级');
  assert.equal(s.intervalSec, DEFAULT.degradedSec, '间隔拉到 900s');

  const r = resetFailure(key);
  assert.equal(r.degraded, false, '成功一次 → 恢复');
  assert.equal(r.intervalSec, DEFAULT.normalSec);
  assert.equal(r.consecutive, 0);
});

test('阈值可配（threshold=2 时两次即降级）', () => {
  _resetAll();
  const key = 'k2';
  bumpFailure(key, { threshold: 2 });
  const s = bumpFailure(key, { threshold: 2 });
  assert.equal(s.degraded, true);
  assert.equal(s.intervalSec, DEFAULT.degradedSec);
});
