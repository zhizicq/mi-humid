#!/usr/bin/env node
'use strict';
/**
 * gw9898.js — 小米「网关协议」(UDP 9898) 只读探查：不发 token、不发 key、不改任何状态。
 *
 * 为什么加这个：miio hello 应答不带 model，而 device_list 又要登录。
 * 但小米网关类设备（lumi.gateway.* / 空调伴侣 lumi.acpartner.v3 的虚拟网关 /
 * 多模网关 / 部分小爱音箱）同时在 UDP 9898 上跑「网关协议」，对
 *   {"cmd":"whois"}
 * 会直接明文回：
 *   {"cmd":"iam","port":"9898","sid":"34ce00fa...","model":"lumi.gateway.v3",
 *    "proto_version":"1.1.2","ip":"192.168.3.x","data":{...}}
 * 这条应答里的 model 就是我们要的答案 —— 不需要 32 字节 token，也不需要登录。
 *
 * 用法：
 *   node gw9898.js                      # 默认探 192.168.3.3 / 192.168.3.23 + 广播 + 组播
 *   node gw9898.js 192.168.3.3 192.168.3.23
 *   node gw9898.js --wait 3000
 */

const dgram = require('dgram');
const fs = require('fs');
const path = require('path');

const PORT = 9898;
const MULTICAST = '224.0.0.50';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const ips = [];
  let wait = 2500;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--wait') wait = Number(argv[++i]) || wait;
    else if (!argv[i].startsWith('--')) ips.push(argv[i]);
  }
  return { ips: ips.length ? ips : ['192.168.3.3', '192.168.3.23'], wait };
}

async function main() {
  const { ips, wait } = parseArgs(process.argv.slice(2));
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const replies = [];

  await new Promise((res, rej) => {
    sock.once('error', rej);
    sock.bind(0, '0.0.0.0', () => { sock.removeListener('error', rej); res(); });
  });
  sock.on('error', () => {});

  sock.on('message', (msg, rinfo) => {
    const text = msg.toString('utf8').trim();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    replies.push({ from: `${rinfo.address}:${rinfo.port}`, at: new Date().toISOString(), text, json });
    console.log(`RESPONSE from ${rinfo.address}:${rinfo.port}`);
    console.log(`  RAW  ${text}`);
    if (json) {
      const model = json.model || (json.data && json.data.model) || '';
      if (json.cmd) console.log(`  cmd=${json.cmd} model=${model || '(无)'} sid=${json.sid || ''}`);
    }
  });

  const whois = Buffer.from(JSON.stringify({ cmd: 'whois' }), 'utf8');

  // 1) 逐个单播（最可靠）
  for (const ip of ips) {
    for (let i = 0; i < 2; i++) {
      try { sock.send(whois, PORT, ip); console.log(`sent whois -> ${ip}:${PORT}`); } catch (e) { console.log(`send ${ip} 失败: ${e.message}`); }
      await sleep(150);
    }
  }
  // 2) 有线/无线广播
  try {
    sock.setBroadcast(true);
    sock.send(whois, PORT, '255.255.255.255');
    console.log(`sent whois -> 255.255.255.255:${PORT}`);
  } catch (e) { console.log('broadcast 失败:', e.message); }
  // 3) 组播（网关协议标准目的地址）
  try {
    sock.setMulticastTTL(2);
    sock.send(whois, PORT, MULTICAST);
    console.log(`sent whois -> ${MULTICAST}:${PORT}`);
  } catch (e) { console.log('multicast 失败:', e.message); }

  await sleep(wait);
  sock.close();

  const byIam = replies.filter((r) => r.json && (r.json.cmd === 'iam' || r.json.model));
  console.log(`\n共 ${replies.length} 条应答，其中 ${byIam.length} 条像网关 iam 应答`);
  if (!byIam.length) {
    console.log('结论：9898 上没人应答 → 这两台都不是「网关协议」设备（或该端口被 AP 隔离/防火墙挡了）。');
  } else {
    for (const r of byIam) {
      console.log(`  ${r.from} → model=${r.json.model} sid=${r.json.sid} proto=${r.json.proto_version}`);
    }
  }

  const rawDir = path.join(__dirname, 'raw');
  fs.mkdirSync(rawDir, { recursive: true });
  const out = path.join(rawDir, 'gw9898.txt');
  const lines = [
    `# 小米网关协议 UDP 9898 whois 探测  ${new Date().toISOString()}`,
    `# targets(unicast)=${ips.join(',')} broadcast=255.255.255.255 multicast=${MULTICAST}`,
    '',
  ];
  for (const r of replies) {
    lines.push(`RESPONSE from ${r.from}  ${r.at}`);
    lines.push(`  ${r.text}`);
    lines.push('');
  }
  lines.push(`# 共 ${replies.length} 条应答，网关 iam 应答 ${byIam.length} 条`);
  fs.writeFileSync(out, lines.join('\n') + '\n');
  console.log(`\n原始应答写入 ${out}`);
  return replies;
}

module.exports = { main };

if (require.main === module) {
  main().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
}
