#!/usr/bin/env node
'use strict';
/**
 * gw3-bridge.js（ble/secure 入口 shim）
 *
 * `MI_BLE_BRIDGE=gw3` 时 transport-stdio 用 [node, <此文件>, 'bridge', <mac>] 启动它；
 * 实现放在 `../gw3-bridge/`（gw3-bridge.js + esphome-api.js + test/）。
 * 运行时它说 GattTool bridge 的行协议（W/R/QUIT → READY / OK W / OK R / N / ERR），
 * 底下连的是 ESPHome native API（网关 btproxy, TCP 6053）。
 */

const path = require('path');

const impl = require(path.join(__dirname, '..', 'gw3-bridge', 'gw3-bridge.js'));

if (require.main === module) {
  impl.main().catch((e) => {
    process.stderr.write(`[gw3-bridge] FATAL unexpected: ${e && e.stack ? e.stack : e}\n`);
    process.exit(1);
  });
}

module.exports = impl;
