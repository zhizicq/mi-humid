'use strict';
/**
 * degraded.js —— 弱链路下的"降级"状态机
 *
 * 连续 `threshold`（默认 3）轮连接失败 → `degraded=true`，建议间隔从 `normalSec`(300s) 拉到 `degradedSec`(900s)；
 * 任意一次连接成功 → 复位。
 *
 * 为什么需要：房间距离这类临界态下，每 5 分钟折腾一次反而更难连上（每次尝试都要占一次 GATT 会话）。
 */

const DEFAULT = { threshold: 3, normalSec: 300, degradedSec: 900 };
const state = new Map();

function getState(key, cfg = {}) {
  const c = { ...DEFAULT, ...cfg };
  if (!state.has(key)) state.set(key, { consecutive: 0, degraded: false, intervalSec: c.normalSec });
  return state.get(key);
}

function bumpFailure(key, cfg = {}) {
  const c = { ...DEFAULT, ...cfg };
  const s = getState(key, c);
  s.consecutive += 1;
  if (s.consecutive >= c.threshold) {
    s.degraded = true;
    s.intervalSec = c.degradedSec;
  }
  return { ...s };
}

function resetFailure(key, cfg = {}) {
  const c = { ...DEFAULT, ...cfg };
  const s = getState(key, c);
  s.consecutive = 0;
  s.degraded = false;
  s.intervalSec = c.normalSec;
  return { ...s };
}

function _resetAll() { state.clear(); }

module.exports = { bumpFailure, resetFailure, getState, DEFAULT, _resetAll };
