'use strict';
/**
 * lib/state.js — 运行状态（state.json）读写
 * 原子写：先写 .tmp 再 rename，避免计划任务与手工命令撞车时读到半个 JSON。
 */

const fs = require('fs');
const path = require('path');

const EMPTY_STATE = {
  version: 1,
  runs: 0,
  lastRunAt: null,
  updatedAt: null,
  lastHumidity: null,
  lastTemperature: null,
  humidifierPower: null,
  lastDecision: 'none',
  lastReason: 'init',
  lastToggleAt: null,
  consecutiveFailures: 0,
  backoffUntil: null,
};

function loadState(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...EMPTY_STATE, ...j };
  } catch (_) {
    return { ...EMPTY_STATE };
  }
}

function saveState(file, state) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return state;
}

module.exports = { loadState, saveState, EMPTY_STATE };
