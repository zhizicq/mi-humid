'use strict';
/**
 * lib/lock.js — 单实例 pid 锁
 *
 * 硬约束：同一设备同一时刻只允许一个 controller。
 * 计划任务每 5 分钟起一次 --once，若上一轮还没跑完（设备丢包时一轮可能 10s+），
 * 两个进程会同时读写 state.json 并各自下发开关 —— 这些都必须被锁挡住。
 *
 * 锁文件内容：{pid, startedAt, argv}
 * 已存在时看 pid 是否还活着：活着 → 抛 LOCKED（退出码 3）；不活 → 视为残锁，直接接管。
 */

const fs = require('fs');
const path = require('path');

function makeError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM = 进程存在但不属于当前用户
    return e.code === 'EPERM';
  }
}

/**
 * @param {string} file 锁文件路径
 * @returns {() => void} release
 */
function acquireLock(file, { pid = process.pid, argv = process.argv.slice(2) } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    let info = null;
    const raw = fs.readFileSync(file, 'utf8').trim();
    try { info = JSON.parse(raw); } catch (_) { info = { pid: Number(raw) }; }
    const other = Number(info && info.pid);
    if (Number.isInteger(other) && other !== pid && isAlive(other)) {
      throw makeError('LOCKED',
        `另一个 controller 正在运行（pid=${other}，锁文件 ${file}）。不要并发跑；先确认它是不是卡住了。`);
    }
  }
  fs.writeFileSync(file, JSON.stringify({ pid, startedAt: new Date().toISOString(), argv }), 'utf8');

  let released = false;
  return function release() {
    if (released) return;
    released = true;
    try {
      if (!fs.existsSync(file)) return;
      const raw = fs.readFileSync(file, 'utf8').trim();
      let info = null;
      try { info = JSON.parse(raw); } catch (_) { info = { pid: Number(raw) }; }
      if (Number(info && info.pid) === pid) fs.unlinkSync(file);
    } catch (_) { /* 释放失败不影响主流程 */ }
  };
}

module.exports = { acquireLock, isAlive };
