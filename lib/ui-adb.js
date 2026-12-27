'use strict';
/**
 * ui-adb.js —— ADB 执行器 + UI dump 解析（backend=ui 用）
 *
 * 为什么单独一层：真机 ADB 调用慢（每次 200–800ms），且**必须可注入假实现**，
 * 否则「点击成功但状态没变」这类分支根本没法测。所以：
 *   createAdbRunner()  → 真进程（execFileSync）
 *   fake runner        → 测试里按脚本返回 stdout
 * 语义契约：runner.exec(args: string[]) -> { code:number, stdout:string, stderr:string }
 */

const { execFileSync } = require('child_process');

function makeError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

/**
 * @param {object} o
 * @param {string} o.adbPath   adb 可执行文件绝对路径
 * @param {string} [o.serial]  -s 参数（192.168.3.34:5555 / USB serial）
 * @param {number} [o.timeoutMs=15000]
 * @param {Function} [o.log]
 */
function createAdbRunner({ adbPath, serial = null, timeoutMs = 15000, log = () => {} } = {}) {
  if (!adbPath) throw makeError('UI_BAD_ARGS', 'createAdbRunner 需要 adbPath');

  return {
    adbPath,
    serial,
    exec(args) {
      const full = serial ? ['-s', serial, ...args] : args.slice();
      try {
        const stdout = execFileSync(adbPath, full, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
        return { code: 0, stdout: String(stdout), stderr: '' };
      } catch (e) {
        const stdout = e.stdout ? String(e.stdout) : '';
        const stderr = e.stderr ? String(e.stderr) : (e.message || '');
        log('adb-err', `adb ${full.join(' ')} 失败：${stderr.slice(0, 200)}`);
        return { code: typeof e.status === 'number' ? e.status : -1, stdout, stderr };
      }
    },
  };
}

/**
 * 从 uiautomator dump 的 XML 里取「电源」状态行。
 *
 * 真机结构（t19 实测）：设备页上 `开启`/`关闭` 只是**状态标签**（clickable=false），
 * 真正可点的是同排那个**无 text/desc 的橙色圆** (137,996)。
 * 所以这里按「y 轴最接近 anchor Y 的 开启/关闭 文本节点」取值，避免误取「档位设置=关闭」「屏显=关闭」。
 *
 * @param {string} xml
 * @param {number} [anchorY=996] 电源圆圈的 y 坐标
 * @returns {{text:'开启'|'关闭', x:number, y:number, bounds:string}|null}
 */
function parsePowerRow(xml, { anchorY = 996 } = {}) {
  if (!xml || typeof xml !== 'string') return null;
  const re = /<node[^>]*\btext="(开启|关闭)"[^>]*\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"[^>]*\/?>/g;
  let best = null;
  let m;
  while ((m = re.exec(xml))) {
    const [, text, x1, y1, x2, y2] = m;
    const cy = (Number(y1) + Number(y2)) / 2;
    const dist = Math.abs(cy - anchorY);
    if (!best || dist < best.dist) {
      best = { text, x: Math.round((Number(x1) + Number(x2)) / 2), y: Math.round(cy), bounds: `[${x1},${y1}][${x2},${y2}]`, dist };
    }
  }
  if (!best) return null;
  return { text: best.text, x: best.x, y: best.y, bounds: best.bounds };
}

/**
 * 当前 focus 是否「可用」（不是锁屏/通知栏）
 * @param {string} dumpsysWindow  `dumpsys window` 的输出（只要含 mCurrentFocus 行）
 */
function isUsableFocus(dumpsysWindow) {
  const m = /mCurrentFocus=([^\n\r]+)/.exec(String(dumpsysWindow || ''));
  if (!m) return { ok: false, focus: null, reason: 'no_current_focus' };
  const line = m[1].trim();
  // 锁屏 / 通知栏 / 关机菜单 都不算可用
  if (/Keyguard|NotificationShade|StatusBar\$|GlobalActions|mDreamingLockscreen/i.test(line)) {
    return { ok: false, focus: line, reason: 'locked' };
  }
  return { ok: true, focus: line, reason: null };
}

/**
 * 从 adb 输出里抠出 XML（MIUI 上 `uiautomator dump <file>` 会抛
 * `/data/system/theme_config/theme_compatibility.xml ENOENT` 并退出，但 `exec-out ... /dev/tty` 仍会吐出 XML）。
 */
function extractXml(raw) {
  const s = String(raw || '');
  const i = s.indexOf('<?xml');
  if (i < 0) return null;
  const j = s.lastIndexOf('</hierarchy>');
  return j > i ? s.slice(i, j + '</hierarchy>'.length) : s.slice(i);
}

/**
 * 从 dump 里取档位文本（用户页面显示 `r1`/`L1` 这类）。
 * @returns {string|null} 形如 'r1' | 'L1' | null
 */
function parseLevelRow(xml) {
  if (!xml || typeof xml !== 'string') return null;
  const m = /text="(?:r|L)([1-4])"/.exec(xml);
  return m ? m[0].slice(6, -1) : null;
}

module.exports = { createAdbRunner, parsePowerRow, parseLevelRow, isUsableFocus, extractXml, makeError };
