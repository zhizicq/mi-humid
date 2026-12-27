'use strict';
/**
 * lib/hysteresis.js — 回差（hysteresis）判定，纯函数，不碰 IO
 *
 * 规则（任务定义）：
 *   湿度 < onBelow  且 加湿器 off → on
 *   湿度 > offAbove 且 加湿器 on  → off
 *   带内（onBelow <= h <= offAbove）→ 不动；已经处于目标态也不动
 * 另外叠加最小切换间隔：距上次真实切换不足 minToggleGapSec 就不动作（防止在阈值上抖）。
 *
 * 注意边界：45 与 55 都算「带内」（用的是严格 < 和 >），这是刻意选的——
 * 阈值本身不该触发动作，否则 45.0 会一半概率开、一半概率关。
 */

const REASONS = {
  TURN_ON: 'turn_on',
  TURN_OFF: 'turn_off',
  IN_BAND: 'in_band',
  ALREADY_ON: 'already_on',
  ALREADY_OFF: 'already_off',
  MIN_GAP: 'min_gap',
  NO_HUMIDITY: 'no_humidity',
  BAD_THRESHOLD: 'bad_threshold',
  BAD_STATE: 'bad_state',
};

function makeError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * @param {object} o
 * @param {number} o.humidity            实测相对湿度（百分数，如 60）
 * @param {boolean} o.isOn               加湿器当前是否处于「开」
 * @param {{onBelow:number, offAbove:number}} o.thresholds
 * @param {number} [o.now]               当前时刻 ms
 * @param {string|number|null} [o.lastToggleAt] 上次真实切换时刻（ISO 或 ms）
 * @param {number} [o.minToggleGapSec]
 * @returns {{action:'on'|'off'|'none', reason:string, detail?:string, gapRemainingSec?:number, pending?:'on'|'off'}}
 */
function decide({ humidity, isOn, thresholds, now = Date.now(), lastToggleAt = null, minToggleGapSec = 0 }) {
  if (!thresholds || typeof thresholds.onBelow !== 'number' || typeof thresholds.offAbove !== 'number') {
    throw makeError('BAD_THRESHOLD', 'thresholds 必须是 {onBelow, offAbove}');
  }
  if (!(thresholds.onBelow < thresholds.offAbove)) {
    throw makeError('BAD_THRESHOLD', `回差配置反了：onBelow(${thresholds.onBelow}) >= offAbove(${thresholds.offAbove})`);
  }
  if (typeof humidity !== 'number' || Number.isNaN(humidity)) {
    return { action: 'none', reason: REASONS.NO_HUMIDITY, detail: `humidity=${JSON.stringify(humidity)} 不可用，按「不动作」处理（绝不假设成 0）` };
  }
  if (typeof isOn !== 'boolean') {
    return { action: 'none', reason: REASONS.BAD_STATE, detail: `加湿器状态未知（${JSON.stringify(isOn)}），不动作` };
  }

  const { onBelow, offAbove } = thresholds;
  let action = 'none';
  let reason = REASONS.IN_BAND;

  if (humidity < onBelow) {
    if (isOn) return { action: 'none', reason: REASONS.ALREADY_ON, detail: `湿度 ${humidity}% < ${onBelow}% 但加湿器已开，无需动作` };
    action = 'on';
    reason = REASONS.TURN_ON;
  } else if (humidity > offAbove) {
    if (!isOn) return { action: 'none', reason: REASONS.ALREADY_OFF, detail: `湿度 ${humidity}% > ${offAbove}% 但加湿器已关，无需动作` };
    action = 'off';
    reason = REASONS.TURN_OFF;
  } else {
    return { action: 'none', reason: REASONS.IN_BAND, detail: `湿度 ${humidity}% 落在回差带 [${onBelow}, ${offAbove}] 内，保持现状` };
  }

  // 最小切换间隔：只拦「真的要动作」的情况
  if (lastToggleAt && minToggleGapSec > 0) {
    const prev = typeof lastToggleAt === 'number' ? lastToggleAt : Date.parse(lastToggleAt);
    if (Number.isFinite(prev)) {
      const gapSec = (now - prev) / 1000;
      if (gapSec < minToggleGapSec) {
        return {
          action: 'none',
          reason: REASONS.MIN_GAP,
          pending: action,
          gapRemainingSec: Math.ceil(minToggleGapSec - gapSec),
          detail: `距上次切换 ${Math.round(gapSec)}s < 最小间隔 ${minToggleGapSec}s，先不动（待办：${action}）`,
        };
      }
    }
  }

  return { action, reason, detail: action === 'on' ? `湿度 ${humidity}% < ${onBelow}% → 开` : `湿度 ${humidity}% > ${offAbove}% → 关` };
}

module.exports = { decide, REASONS };
