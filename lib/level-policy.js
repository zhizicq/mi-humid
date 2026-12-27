'use strict';
/**
 * level-policy.js —— 按湿度分档决定 4.1 目标档位（纯函数，易测）
 *
 * 用户设定（不是我们的默认）：
 *   rh < lowRh(50)            → levelHigh(3)  全力加湿
 *   lowRh ≤ rh < highRh(55)   → levelLow(2)   中度加湿
 *   rh ≥ highRh               → 视回差决定是否关
 *
 * 我们加的防抖（回差）：
 *   - 关闭阈值 stopRh(58) > highRh(55)：rh 到 56/57 不关，≥58 才关（回差 3%）
 *   - 降档回差 downHyst(2)：已在 3 档时，rh 到 51 不降，≥52 才降到 2
 *   - stepwise：一次只变一档（0→1→2→3），避免 0↔3 来回跳、减少 BLE 写入
 */

const DEFAULTS = {
  lowRh: 55,
  highRh: 60,
  stopRh: 63,
  downHyst: 2,
  levelLow: 2,
  levelHigh: 3,
  stepwise: true,
};

/**
 * @param {object} o
 * @param {number} o.rh        当前湿度（整数百分比，来自空调 4.9）
 * @param {number} o.current   当前加湿器 4.1（0=关，1..3=档位）
 * @param {object} [o.cfg]     策略配置（缺省见 DEFAULTS）
 * @returns {{target:number, desired:number, reason:string}}
 */
function decideLevel({ rh, current, cfg = {} }) {
  const c = { ...DEFAULTS, ...cfg };
  if (!Number.isFinite(rh)) return { target: current, desired: current, reason: 'no_humidity' };
  const cur = Number.isFinite(current) ? current : 0;

  // 1) 算出"理想档位"（带关闭回差）
  let desired;
  if (rh >= c.stopRh) desired = 0;                       // 达到停止阈值 → 关
  else if (rh >= c.highRh) desired = cur === 0 ? 0 : cur; // 55 ≤ rh < 58：回差区——在喷就保持当前档，不喷则不开
  else if (rh >= c.lowRh) {
    // 50 ≤ rh < 55：目标 levelLow；若已在高档，需 rh ≥ lowRh+downHyst 才降
    if (cur > c.levelLow && rh < c.lowRh + c.downHyst) desired = cur; // 未达降档阈值，保持
    else desired = c.levelLow;
  } else desired = c.levelHigh; // rh < 50

  // 2) 台阶式：一次只变一档
  let target = desired;
  if (c.stepwise && Math.abs(desired - cur) > 1) {
    target = desireStep(cur, desired);
  }

  const reason = target === cur ? 'no_change' : `rh=${rh} desired=${desired} step=${c.stepwise ? 1 : 0}`;
  return { target, desired, reason };
}

function desireStep(cur, desired) {
  return desired > cur ? cur + 1 : cur - 1;
}

module.exports = { decideLevel, DEFAULTS };
