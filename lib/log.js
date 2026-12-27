'use strict';
/**
 * lib/log.js — 结构化日志（JSONL 落盘 + 人读控制台行）
 *
 * 规则（t8 §7.3 教训）：`miIO.info` 的应答里带明文 token，任何打印/落盘都必须打码。
 * 这里做两层防护：
 *   ① 字段名含 token 的一律替换成 <redacted>
 *   ② 任何 32 位 hex 字符串（token 的形状）一律替换成 <redacted-token>
 * 设备身份只用 `did:407152163` 这种形式出现在日志里，token 永远不出现。
 */

const fs = require('fs');
const path = require('path');

const TOKEN_RE = /\b[0-9a-fA-F]{32}\b/g;

function scrub(v, depth = 0) {
  if (depth > 8) return '[too-deep]';
  if (typeof v === 'string') return v.replace(TOKEN_RE, '<redacted-token>');
  if (v === null || v === undefined) return v;
  if (Array.isArray(v)) return v.map((x) => scrub(x, depth + 1));
  if (typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      out[k] = /token/i.test(k) ? '<redacted>' : scrub(val, depth + 1);
    }
    return out;
  }
  return v;
}

function dayStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function fmtTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 一轮 cycle 的人读单行：时间 / 湿度 / 当前态 / 决策 / 执行与否 / 耗时 / 重试 */
function formatCycle(rec) {
  const hum = rec.humidity === null || rec.humidity === undefined ? '?' : `${rec.humidity}%`;
  const power = rec.humidifierPower === null || rec.humidifierPower === undefined
    ? '?'
    : (rec.humidifierPower ? `on${rec.channel ? `(${rec.channel})` : ''}` : `off${rec.channel ? `(${rec.channel})` : ''}`);
  let act;
  if (rec.skipped) act = `跳过(${rec.reason})`;
  else if (rec.executed) act = `已下发 ${rec.action}${rec.verify === true ? '(回读确认)' : ''}`;
  else if (rec.wouldExecute) act = `未下发 dry-run(would ${rec.decision})`;
  else act = '未下发';
  const err = rec.errors && rec.errors.length
    ? ` | 错误 ${rec.errors.map((e) => e.code).join(',')}`
    : '';
  return `[${fmtTime(rec.at)}] 湿度 ${hum} | 加湿器 ${power} | 决策 ${rec.decision}(${rec.reason}) | ${act} | ${rec.durationMs}ms | 重试 ${rec.attempts}${err}`;
}

/**
 * @param {object} opts
 * @param {string|null} [opts.logDir]  JSONL 目录；null = 只打控制台
 * @param {boolean} [opts.echo=true]   是否同时打印人读行
 * @param {Function} [opts.console=console.log]
 */
function createLogger({ logDir = null, echo = true, fileName = null, console: out = console.log } = {}) {
  let file = null;
  if (logDir) {
    fs.mkdirSync(logDir, { recursive: true });
    file = path.join(logDir, fileName || `${dayStamp()}.jsonl`);
  }
  const logger = {
    file,
    /** @param {string} type @param {object} fields */
    event(type, fields = {}) {
      const rec = scrub({ ...fields, type });
      const line = JSON.stringify({ ts: new Date().toISOString(), ...rec });
      if (file) {
        try { fs.appendFileSync(file, line + '\n'); } catch (e) { out(`[log] 写日志失败：${e.message}`); }
      }
      return line;
    },
    /** 一轮结束：落 JSONL + 打一条人读行 */
    cycle(rec) {
      if (file) {
        try { fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), type: 'cycle', ...scrub(rec) }) + '\n'); }
        catch (e) { out(`[log] 写日志失败：${e.message}`); }
      }
      if (echo) out(formatCycle(rec));
      return rec;
    },
    info(msg) { if (echo) out(`[${fmtTime(new Date().toISOString())}] ${msg}`); },
    raw(msg) { if (echo) out(msg); },
  };
  return logger;
}

/**
 * 把「日志对象」统一成 (type, fields) => void 的函数。
 * 允许传 createLogger() 的结果、传一个函数、或者干脆不传（noop）。
 */
function asEventFn(logger) {
  if (typeof logger === 'function') return logger;
  if (logger && typeof logger.event === 'function') return (type, fields) => logger.event(type, fields);
  return () => {};
}

module.exports = { createLogger, scrub, formatCycle, dayStamp, fmtTime, asEventFn };
