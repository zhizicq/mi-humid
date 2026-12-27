'use strict';
/**
 * adv-watch.js —— 连续观测广播（判定"间歇广播"）
 *
 * 每 intervalSec 调一次 ble-ctl.ps1 scan（默认 5 秒窗口），记录 adv=yes|no + rssi。
 * 输出到 stdout（也写 run-logs/adv-YYYYMMDD.log）。
 *
 * 用法：node lib/adv-watch.js 300 5
 */

const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

const totalSec = Number(process.argv[2] || 300);
const intervalSec = Number(process.argv[3] || 5);
const root = path.resolve(__dirname, '..');
const scanPs1 = path.join(root, 'ble', 'ble-ctl.ps1');
const logDir = path.join(root, 'run-logs');
if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
const logFile = path.join(logDir, `adv-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.log`);

function scan(sec) {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scanPs1, 'scan', String(sec)], {
      timeout: (sec + 40) * 1000, windowsHide: true,
    }, (err, stdout, stderr) => {
      const out = String(stdout || '') + String(stderr || '');
      const rssiM = /(-?\d{2,3})\s*dBm/i.exec(out) || /rssi[^-\d]*(-?\d+)/i.exec(out);
      const seen = /加湿器|humidifier|78C1|FF7B021CF2/i.test(out) && !/未找到|not found|0 个/i.test(out);
      resolve({ seen, rssi: rssiM ? Number(rssiM[1]) : null, out });
    });
  });
}

(async () => {
  const t0 = Date.now();
  console.log(`ADV_WATCH start dur=${totalSec}s interval=${intervalSec}s log=${logFile}`);
  let seenCount = 0;
  let polls = 0;
  const rssis = [];
  while ((Date.now() - t0) / 1000 < totalSec) {
    const t = Math.round((Date.now() - t0) / 1000);
    const r = await scan(Math.max(3, intervalSec));
    polls += 1;
    if (r.seen) { seenCount += 1; if (r.rssi !== null) rssis.push(r.rssi); }
    const line = `t=${t}s adv=${r.seen ? 'yes' : 'no'} rssi=${r.rssi === null ? 'null' : r.rssi}`;
    console.log(line);
    fs.appendFileSync(logFile, `${line}\n`, 'utf8');
  }
  const rssiSummary = rssis.length
    ? `min=${Math.min(...rssis)} max=${Math.max(...rssis)} avg=${Math.round(rssis.reduce((a, b) => a + b, 0) / rssis.length)}`
    : 'n/a';
  console.log(`ADV_WATCH_RESULT dur=${totalSec}s polls=${polls} adv_seen=${seenCount}/${polls} (${((seenCount / polls) * 100).toFixed(0)}%) rssi ${rssiSummary}`);
})();
