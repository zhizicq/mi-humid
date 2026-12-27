#!/usr/bin/env node
'use strict';
/**
 * ac-probe.js — 对空调（xiaomi.aircondition.c17, did 407152163 / 192.168.3.3）做**只读** miot 属性探测
 *
 * 目的：为 t34「空调能否充当 BLE 网关」收集本地侧证据。
 *  1) 验证 miotspec/get_properties 通路可用（get_prop 已被证明 -5301 invalid command）
 *  2) 读 c17 规范里真实存在的坐标（4.7 温度 / 4.9 相对湿度 / 2.1 开关 / 2.2 模式 / 11.1 联动温度）
 *  3) **只读**探测规范里没有声明的 siid（7 / 17 / 18 / 19 / 20），看设备是否会露出未文档化服务
 *     —— 若某个 siid 能读回值，说明 spec 之外还有服务（BLE 网关若存在就可能藏在这里）
 *
 * 硬约束：
 *  - 只调用 get_properties（只读）。白名单校验在 miio.js 内部，本脚本不构造任何 set_/action。
 *  - 不打印 token：token 只在内存里用，全部输出仅含 siid/piid/code/value。
 *  - 串行 + ≥1100ms 间隔（miio.js 内建 MIN_GAP_MS）。
 *
 * 用法: node ac-probe.js [ip]
 */
const path = require('node:path');
const miio = require(path.join(__dirname, '..', 'miio', 'miio.js'));

const IP = process.argv[2] || '192.168.3.3';

// 已知存在的坐标（来源：miot-spec.org 实例 spec-raw-ac-c17-v1.json）
const KNOWN = [
  { siid: 4, piid: 7,  label: '4.7  temperature 室内温度' },
  { siid: 4, piid: 9,  label: '4.9  relative-humidity 室内相对湿度' },
  { siid: 2, piid: 1,  label: '2.1  on 开关' },
  { siid: 2, piid: 2,  label: '2.2  mode 模式' },
  { siid: 2, piid: 14, label: '2.14 target-humidity 设定湿度' },
  { siid: 11, piid: 1, label: '11.1 iot-temp 联动温湿度计温度' },
];

// 规范里**不存在**的 siid：read 一下看设备是报错还是给值
const UNDOCUMENTED_SIIDS = [7, 17, 18, 19, 20, 21, 22];

(async () => {
  const tokens = miio.loadTokens();
  const list = Array.isArray(tokens) ? tokens : (tokens.devices || []);
  const rec = list.find((d) => d.localip === IP || d.ip === IP);
  if (!rec) {
    console.error(`tokens 里找不到 ${IP}，无法只读探测（已知: ${list.map((d) => d.localip || d.ip).join(', ')}）`);
    process.exit(2);
  }
  rec.did = Number(rec.did);

  const dev = new miio.MiioDevice(IP, rec.token, rec.did);
  console.log(`# target ${IP} did=${rec.did} model=${rec.model || '?'}  (token 不打印)`);

  // ---------- 1) 已知坐标 ----------
  console.log('\n## 已知坐标（miot-spec 声明存在）');
  const items = KNOWN.map((k) => ({ did: rec.did, siid: k.siid, piid: k.piid }));
  let out;
  try {
    out = await dev.getProperties(items);
  } catch (e) {
    console.error('get_properties 失败:', e.message);
    process.exit(3);
  }
  const res = out.result || out;
  res.forEach((r, i) => {
    const k = KNOWN[i];
    console.log(`  ${k.label.padEnd(42)} -> code=${r.code} value=${JSON.stringify(r.value)}`);
  });

  // ---------- 2) 未声明的 siid ----------
  console.log('\n## 未声明 siid 探测（只读；spec 里 7/17-22 均为空位）');
  for (const siid of UNDOCUMENTED_SIIDS) {
    const it = [{ did: rec.did, siid, piid: 1 }];
    try {
      const o2 = await dev.getProperties(it);
      const x = (o2.result || o2)[0] || {};
      console.log(`  siid=${String(siid).padEnd(3)} piid=1 -> code=${x.code} value=${JSON.stringify(x.value)}`);
    } catch (e) {
      console.log(`  siid=${String(siid).padEnd(3)} piid=1 -> 异常 ${e.message}`);
    }
    await miio.sleep(miio.MIN_GAP_MS);
  }
})().catch((e) => {
  console.error('FATAL', e.message);
  process.exit(1);
});

