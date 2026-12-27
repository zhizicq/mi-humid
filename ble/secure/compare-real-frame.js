#!/usr/bin/env node
'use strict';
/**
 * compare-real-frame.js —— 把一条**官方真实帧**与我们的编码器逐字节对照
 *
 * 用途：等手机端抓到米家的 `piid1=5 / piid1=0` 两帧后，用它离线校准：
 *   1) 用同一会话的两条随机数派生密钥（只需公开随机数，不需要发任何帧）
 *   2) 解出明文 → 打印 TLV
 *   3) 用我们的 `encodeProperty` 重建同一语义的帧 → 与真实帧逐字节 diff
 *
 * 用法：
 *   node compare-real-frame.js --frame 010000003c8c97... --our f93c... --dev 5c84... [--piid 7 --value 0x6b1c0c3a]
 *   node compare-real-frame.js --log ..\capture\btsnoop_hci_9.log --index 0    # 直接扫日志里的第 N 条业务写
 *
 * 注意：token 只从 env `MI_TOKEN_BLE` 或 `miio/tokens.json` 读，**不打印**。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { ccmDecrypt, ccmEncrypt, encodeProperty, parsePlain, buildOuter, splitOuter } = require('./codec.js');
const { deriveKeys } = require('./auth.js');
const { loadToken } = require('./token.js');

function arg(name, def = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const num = (s) => (typeof s === 'string' ? Number(s) : s);

function hexBuf(s) {
  return Buffer.from(String(s).replace(/[^0-9a-fA-F]/g, ''), 'hex');
}

/** 从 btsnoop 解析结果（frames-raw.txt）里取第 index 条业务写 */
function frameFromLog(logPath, index) {
  // btsnoop.js 把结果写在当前目录；依次找 log 同目录、其父目录、cwd
  const cands = [
    path.join(path.dirname(logPath), 'frames-raw.txt'),
    path.join(path.dirname(path.dirname(logPath)), 'frames-raw.txt'),
    path.join(process.cwd(), 'frames-raw.txt'),
    path.join(process.cwd(), '..', 'frames-raw.txt'),
  ];
  const rawTxt = cands.find((p) => fs.existsSync(p));
  if (!rawTxt) return null;
  const lines = fs.readFileSync(rawTxt, 'utf8').split(/\r?\n/);
  const writes = [];
  for (const ln of lines) {
    const m = /(SENT|RECV)\s+\S+\s+\S+\s+h=(0x0021|0x0024)\s+ATT\s+WriteCommand\s+([0-9a-fA-F ]+)$/.exec(ln);
    if (m && hexBuf(m[3]).length > 8) writes.push({ handle: m[2], hex: hexBuf(m[3]) });
  }
  return writes[index || 0] || null;
}

function main() {
  const token = loadToken();
  if (!token) {
    console.error('拿不到 token（env MI_TOKEN_BLE 或 miio/tokens.json）');
    return 2;
  }

  let frame = arg('frame') ? hexBuf(arg('frame')) : null;
  if (!frame) {
    const log = arg('log');
    if (!log) {
      console.error('需要 --frame <hex> 或 --log <btsnoop_hci_x.log> [--index N]');
      return 64;
    }
    const f = frameFromLog(log, Number(arg('index', 0)));
    if (!f) { console.error('日志里没找到业务写帧'); return 3; }
    frame = f.hex;
    console.log(`从日志取第 ${arg('index', 0)} 条业务写：handle=${f.handle} len=${frame.length}`);
  }

  const our = hexBuf(arg('our') || '');
  const devRnd = hexBuf(arg('dev') || '');
  if (our.length !== 16 || devRnd.length !== 16) {
    console.error('需要 --our <16B> 与 --dev <16B>（该会话的两条随机数，公开数据）');
    return 64;
  }

  const k = deriveKeys({ token, ourRandom: our, deviceRandom: devRnd });
  const hdrLen = frame[0] === 0x01 ? 4 : 6; // 上行 01 00 00 00 / 下行 00 00 02 00 seq 00
  const ctr = frame.readUInt16LE(2);
  const body = frame.subarray(hdrLen);
  const key = frame[0] === 0x01 ? k.appKey : k.devKey;
  const iv = frame[0] === 0x01 ? k.appIv : k.devIv;

  console.log(`\n帧长 ${frame.length}B | 头 ${frame.subarray(0, hdrLen).toString('hex')} | counter=${ctr}`);
  const plain = ccmDecrypt(body, key, iv, ctr);
  const parsed = parsePlain(plain);
  console.log(`明文 ${plain.length}B = ${plain.toString('hex')}`);
  console.log(`解析：len=${parsed.len} type=0x${parsed.msgType.toString(16)} ctr=${parsed.counter} flag=${parsed.flag} count=${parsed.count} complete=${parsed.complete}`);
  for (const p of parsed.props) {
    console.log(`  REC 4.${p.piid} = ${p.value === null ? 'raw:' + p.raw : p.value} (type=0x${p.type.toString(16)}, ${p.len}B)`);
  }

  // 重建：用文档里的语义自己编一遍
  let piid = num(arg('piid'));
  let value = num(arg('value'));
  if (piid === null) { piid = parsed.props[0] && parsed.props[0].piid; value = parsed.props[0] && parsed.props[0].value; }
  if (piid !== null && value !== null) {
    const minePlain = encodeProperty(piid, value, { counter: parsed.counter });
    const mineFrame = buildOuter(frame[0] === 0x01 ? 'host->device' : 'device->host', ctr, ccmEncrypt(minePlain, key, iv, ctr));
    console.log(`\n我们的重建：${mineFrame.toString('hex')}`);
    const same = mineFrame.equals(frame);
    console.log(`逐字节比对：${same ? '✔ 完全一致' : '✖ 有差异'}`);
    if (!same) {
      const n = Math.max(mineFrame.length, frame.length);
      for (let i = 0; i < n; i++) {
        const a = frame[i];
        const b = mineFrame[i];
        if (a !== b) console.log(`  首个差异 @${i}: 真实=0x${a === undefined ? '--' : a.toString(16)} 我们=0x${b === undefined ? '--' : b.toString(16)}（真实长 ${frame.length}，我们长 ${mineFrame.length}）`);
        if (a !== b) break;
      }
      console.log(`  真实 ${frame.length}B vs 我们 ${mineFrame.length}B`);
    }
    return same ? 0 : 1;
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { frameFromLog };
