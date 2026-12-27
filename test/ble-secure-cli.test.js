'use strict';
/**
 * lib/ble-secure-cli.js 的单测：只测「解析」与「状态映射」，不碰真机
 */

const test = require('node:test');
const assert = require('node:assert');

const { parseRecs, parseResult } = require('../lib/ble-secure-cli.js');

test('parseRecs：从 secure-ctl 的 REC 行解析出 piid→value', () => {
  const stdout = [
    'STEP 1 records',
    'REC siid=04 piid=01 len=01 type=10 val=00',
    'REC siid=04 piid=02 len=01 type=10 val=64',
    'REC siid=04 piid=08 len=01 type=10 val=58',
    'REC siid=04 piid=09 len=01 type=10 val=00',
    'REC_POWER 0 (4.1=0, 0=停雾/非0=出雾)',
    'REC_TOTAL n=4 count=4 len=30 complete=true ccm=null',
  ].join('\n');
  const recs = parseRecs(stdout);
  assert.equal(recs[1], 0, '4.1 workmode');
  assert.equal(recs[2], 100, '4.2 level = 0x64');
  assert.equal(recs[8], 0x58, '4.8 电量 = 0x58');
  assert.equal(recs[9], 0, '4.9 充电 = 0');
});

test('parseRecs：非 REC 行/空输入 → 空对象（不抛）', () => {
  assert.deepEqual(parseRecs(''), {});
  assert.deepEqual(parseRecs('SKIP reason=device_busy'), {});
});

test('parseResult：解析 RESULT 行的 status/latency/observed', () => {
  const stdout = [
    'STEP 2 toggle 3',
    'TOGGLE_REQUEST workmode=3',
    'RESULT ok=1 direction=on latency=42s target=3 observed=3 verified=readback status=applied evidence=applied',
  ].join('\n');
  const r = parseResult(stdout);
  assert.equal(r.status, 'applied');
  assert.equal(r.latency, '42s');
  assert.equal(r.observed, '3');
  assert.equal(r.ok, '1');
});

test('parseResult：没有 RESULT 行 → null（调用方据此判 timeout）', () => {
  assert.equal(parseResult('SKIP reason=device_busy retries=4'), null);
});

test('status 映射：RESULT.status=applied → applied；无 RESULT → timeout', () => {
  const mapped = (stdout, code) => {
    const res = parseResult(stdout) || {};
    return res.status || (code === 0 ? 'applied' : 'timeout');
  };
  assert.equal(mapped('RESULT ok=1 status=applied', 0), 'applied');
  assert.equal(mapped('RESULT ok=0 status=timeout', 5), 'timeout');
  assert.equal(mapped('SKIP reason=device_busy', 0), 'applied', 'exit 0 且无 RESULT 视为已完成（SKIP 由上层看 STATUS）');
});
