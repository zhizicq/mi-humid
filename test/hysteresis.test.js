'use strict';
/** 回差六个点 + 最小间隔 + 边界 —— 纯函数，无 IO */

const test = require('node:test');
const assert = require('node:assert');
const { decide, REASONS } = require('../lib/hysteresis.js');

const TH = { onBelow: 45, offAbove: 55 };
const NOW = Date.parse('2026-12-11T22:00:00.000Z');

const at = (humidity, isOn, extra = {}) => decide({ humidity, isOn, thresholds: TH, now: NOW, minToggleGapSec: 0, ...extra });

/* ------------- 六个规定点：44 / 45 / 50 / 55 / 56 / 46 ------------- */

test('44% 且加湿器 off → 开', () => {
  const d = at(44, false);
  assert.equal(d.action, 'on');
  assert.equal(d.reason, REASONS.TURN_ON);
});

test('45% 是带内下边界，不触发（必须严格 <）', () => {
  const d = at(45, false);
  assert.equal(d.action, 'none');
  assert.equal(d.reason, REASONS.IN_BAND);
});

test('46% 在带内 → 不动', () => {
  const d = at(46, false);
  assert.equal(d.action, 'none');
  assert.equal(d.reason, REASONS.IN_BAND);
});

test('50% 在带内，即使加湿器 on 也不动', () => {
  const d = at(50, true);
  assert.equal(d.action, 'none');
  assert.equal(d.reason, REASONS.IN_BAND);
});

test('55% 是带内上边界，不触发（必须严格 >）', () => {
  const d = at(55, true);
  assert.equal(d.action, 'none');
  assert.equal(d.reason, REASONS.IN_BAND);
});

test('56% 且加湿器 on → 关', () => {
  const d = at(56, true);
  assert.equal(d.action, 'off');
  assert.equal(d.reason, REASONS.TURN_OFF);
});

/* ------------------------------ 追加边界 ------------------------------ */

test('44% 但已经开 → 不重复开', () => {
  const d = at(44, true);
  assert.equal(d.action, 'none');
  assert.equal(d.reason, REASONS.ALREADY_ON);
});

test('56% 但已经关 → 不重复关', () => {
  const d = at(56, false);
  assert.equal(d.action, 'none');
  assert.equal(d.reason, REASONS.ALREADY_OFF);
});

test('0% / 100% 极端值仍按回差处理', () => {
  assert.equal(at(0, false).action, 'on');
  assert.equal(at(100, true).action, 'off');
});

/* ---------------------------- 湿度缺失/非法 ---------------------------- */

test('湿度缺失 → 不动作（绝不把 null 当 0）', () => {
  const d = at(null, false);
  assert.equal(d.action, 'none');
  assert.equal(d.reason, REASONS.NO_HUMIDITY);
  assert.equal(at(undefined, false).reason, REASONS.NO_HUMIDITY);
  assert.equal(at(NaN, false).reason, REASONS.NO_HUMIDITY);
});

test('加湿器状态未知 → 不动作', () => {
  const d = at(30, null);
  assert.equal(d.action, 'none');
  assert.equal(d.reason, REASONS.BAD_STATE);
});

test('阈值反了要抛错，不能静默瞎判', () => {
  assert.throws(() => decide({ humidity: 50, isOn: false, thresholds: { onBelow: 60, offAbove: 40 } }), /回差配置反了/);
});

/* --------------------------- 最小切换间隔 --------------------------- */

test('最小间隔内不动作，并给出剩余秒数', () => {
  const lastToggleAt = new Date(NOW - 60 * 1000).toISOString(); // 60s 前刚切过
  const d = decide({ humidity: 30, isOn: false, thresholds: TH, now: NOW, lastToggleAt, minToggleGapSec: 600 });
  assert.equal(d.action, 'none');
  assert.equal(d.reason, REASONS.MIN_GAP);
  assert.equal(d.pending, 'on');
  assert.equal(d.gapRemainingSec, 540);
});

test('最小间隔已过 → 正常动作', () => {
  const lastToggleAt = new Date(NOW - 601 * 1000).toISOString();
  const d = decide({ humidity: 30, isOn: false, thresholds: TH, now: NOW, lastToggleAt, minToggleGapSec: 600 });
  assert.equal(d.action, 'on');
});

test('带内判定优先于最小间隔（不需要动作时不必提间隔）', () => {
  const lastToggleAt = new Date(NOW - 5 * 1000).toISOString();
  const d = decide({ humidity: 50, isOn: true, thresholds: TH, now: NOW, lastToggleAt, minToggleGapSec: 600 });
  assert.equal(d.reason, REASONS.IN_BAND);
});

test('lastToggleAt 是坏字符串时不阻塞动作', () => {
  const d = decide({ humidity: 30, isOn: false, thresholds: TH, now: NOW, lastToggleAt: 'not-a-date', minToggleGapSec: 600 });
  assert.equal(d.action, 'on');
});
