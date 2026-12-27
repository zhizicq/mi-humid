'use strict';
/**
 * mock-esphome-server.js —— 测试用的 ESPHome native API 假服务器（明文 protobuf, TCP）
 *
 * 只实现 gw3-bridge 会发的那些请求，并记录收到的内容供断言。
 */

const net = require('net');
const {
  MSG,
  encodeFrame,
  decodeFrame,
  pbDecode,
  pbFieldVarint,
  pbFieldBytes,
  pbFieldString,
  pbFieldBool,
  varintOf,
  intOf,
  bytesOf,
  boolOf,
} = require('../esphome-api.js');

function encChar(c) {
  const parts = [];
  if (c.descriptorHandle !== undefined) {
    const d = Buffer.concat([pbFieldVarint(2, c.descriptorHandle), pbFieldVarint(3, 0x2902)]);
    parts.push(pbFieldBytes(4, d));
  }
  parts.push(pbFieldVarint(2, c.handle));
  parts.push(pbFieldVarint(3, c.properties ?? 0x1a)); // READ|WRITE_NO_RSP|NOTIFY
  parts.push(pbFieldVarint(5, c.shortUuid));
  return Buffer.concat(parts);
}

function encService(s) {
  const parts = [pbFieldVarint(2, s.handle ?? 0), pbFieldVarint(4, s.shortUuid)];
  for (const c of s.chars || []) parts.push(pbFieldBytes(3, encChar(c)));
  return Buffer.concat(parts);
}

/** 默认 GATT 表：值与 ble/gatt-map.txt 一致（char short_uuid → value handle） */
function defaultServices(overrides = {}) {
  const o = {
    fw: 0x0010,
    authWrite: 0x0015,
    authNotify: 0x0018,
    v0017: 0x001b,
    v0018: 0x001e,
    bizWrite: 0x0021,
    bizNotify: 0x0024,
    v001c: 0x0027,
    ...overrides,
  };
  const chars = [
    { shortUuid: 0x0004, handle: o.fw, descriptorHandle: o.fw + 1, properties: 0x02 },
    { shortUuid: 0x0010, handle: o.authWrite, descriptorHandle: o.authWrite + 1, properties: 0x14 },
    { shortUuid: 0x0019, handle: o.authNotify, descriptorHandle: o.authNotify + 1, properties: 0x14 },
    { shortUuid: 0x0017, handle: o.v0017, descriptorHandle: o.v0017 + 1, properties: 0x98 },
    { shortUuid: 0x0018, handle: o.v0018, descriptorHandle: o.v0018 + 1, properties: 0x94 },
    { shortUuid: 0x001a, handle: o.bizWrite, descriptorHandle: o.bizWrite + 1, properties: 0x14 },
    { shortUuid: 0x001b, handle: o.bizNotify, descriptorHandle: o.bizNotify + 1, properties: 0x14 },
    { shortUuid: 0x001c, handle: o.v001c, descriptorHandle: o.v001c + 1, properties: 0x14 },
  ];
  return [
    { shortUuid: 0x1800, handle: 0x0001, chars: [{ shortUuid: 0x2a00, handle: 0x0002, properties: 0x02 }] },
    { shortUuid: 0xfe95, handle: 0x000e, chars },
  ];
}

function startMockServer(opts = {}) {
  const state = {
    helloRequest: null,
    deviceInfoRequested: false,
    advSubscribed: false,
    connectRequests: [],
    servicesRequested: 0,
    reads: [],
    writes: [],
    notifiesEnabled: [],
    gattErrors: [],
    disconnectRequests: 0,
  };
  const expectedAddrType = opts.expectedAddrType === undefined ? 1 : opts.expectedAddrType;
  const services = opts.services || defaultServices();
  const readData = opts.readData || {
    [0x0010]: Buffer.from('2.1.1_0006', 'ascii'),
  };
  let connected = false;
  const sockets = new Set();

  function send(sock, type, payload) {
    if (sock.destroyed) return;
    sock.write(encodeFrame(type, payload));
  }

  function handle(sock, type, payload) {
    const f = pbDecode(payload);
    switch (type) {
      case MSG.HELLO_REQUEST:
        state.helloRequest = {
          clientInfo: (bytesOf(f, 1) || Buffer.alloc(0)).toString('utf8'),
          major: intOf(f, 2),
          minor: intOf(f, 3),
        };
        send(
          sock,
          MSG.HELLO_RESPONSE,
          Buffer.concat([
            pbFieldVarint(1, 1),
            pbFieldVarint(2, 20),
            pbFieldString(3, opts.serverInfo || '2025.12.0'),
            pbFieldString(4, opts.name || 'gw3-btproxy'),
          ]),
        );
        break;
      case MSG.AUTHENTICATION_REQUEST: {
        const pwd = (bytesOf(f, 1) || Buffer.alloc(0)).toString('utf8');
        const invalid = opts.password !== undefined && pwd !== opts.password;
        send(sock, MSG.AUTHENTICATION_RESPONSE, pbFieldBool(1, invalid));
        break;
      }
      case MSG.DEVICE_INFO_REQUEST:
        state.deviceInfoRequested = true;
        send(
          sock,
          MSG.DEVICE_INFO_RESPONSE,
          Buffer.concat([
            pbFieldString(2, 'gw3-btproxy'),
            pbFieldString(3, 'AA:BB:CC:DD:EE:FF'),
            pbFieldString(4, '2025.12.0'),
            pbFieldString(6, 'esp32-c3'),
            pbFieldVarint(15, 0x1f),
            pbFieldString(18, 'AA:BB:CC:DD:EE:FF'),
          ]),
        );
        break;
      case MSG.SUBSCRIBE_BLUETOOTH_LE_ADVERTISEMENTS_REQUEST:
        state.advSubscribed = true;
        if (opts.rawAdvertisements && opts.rawAdvertisements.length) {
          // 原始广播（msg 93）：repeated BluetoothLERawAdvertisement advertisements = 1
          const parts = [];
          for (const ra of opts.rawAdvertisements) {
            const addr = BigInt('0x' + String(ra.address).replace(/[^0-9a-fA-F]/g, ''));
            const zz = ((ra.rssi << 1) ^ (ra.rssi >> 31)) >>> 0;
            const advMsg = Buffer.concat([
              pbFieldVarint(1, addr),
              pbFieldVarint(2, zz),
              pbFieldVarint(3, ra.addressType ?? 0),
              pbFieldBytes(4, Buffer.from(ra.data || '', 'hex')),
            ]);
            parts.push(pbFieldBytes(1, advMsg));
          }
          send(sock, MSG.BLUETOOTH_RAW_ADVERTISEMENTS_RESPONSE, Buffer.concat(parts));
        }
        if (opts.advertisement !== null) {
          const adv = opts.advertisement || {
            address: 'FF:FF:7B:02:1C:F2',
            rssi: -58,
            addressType: 1,
          };
          const zz = ((adv.rssi << 1) ^ (adv.rssi >> 31)) >>> 0; // sint32 zigzag
          const addrInt = BigInt('0x' + adv.address.replace(/:/g, ''));
          // legacy BluetoothLEAdvertisementResponse（67）
          send(
            sock,
            MSG.BLUETOOTH_LE_ADVERTISEMENT_RESPONSE,
            Buffer.concat([
              pbFieldVarint(1, addrInt),
              pbFieldString(2, 'LS Dis Server'),
              pbFieldVarint(3, zz),
              pbFieldVarint(7, adv.addressType),
            ]),
          );
        }
        break;
      case MSG.SUBSCRIBE_BLUETOOTH_CONNECTIONS_FREE_REQUEST:
        send(
          sock,
          MSG.BLUETOOTH_CONNECTIONS_FREE_RESPONSE,
          Buffer.concat([pbFieldVarint(1, 2), pbFieldVarint(2, 2)]),
        );
        break;
      case MSG.DISCONNECT_REQUEST:
        state.disconnectRequests += 1;
        send(sock, MSG.DISCONNECT_RESPONSE, Buffer.alloc(0));
        try { sock.end(); } catch (_) { /* ignore */ }
        break;
      case MSG.UNSUBSCRIBE_BLUETOOTH_LE_ADVERTISEMENTS_REQUEST:
        state.advSubscribed = false;
        break;
      case MSG.BLUETOOTH_DEVICE_REQUEST: {
        const req = {
          address: varintOf(f, 1),
          requestType: intOf(f, 2),
          hasAddressType: boolOf(f, 3),
          addressType: intOf(f, 4),
        };
        state.connectRequests.push(req);
        if (req.requestType === 4 || req.requestType === 5) {
          const ok = req.addressType === expectedAddrType;
          connected = ok;
          send(
            sock,
            MSG.BLUETOOTH_DEVICE_CONNECTION_RESPONSE,
            Buffer.concat([
              pbFieldVarint(1, req.address),
              pbFieldBool(2, ok),
              pbFieldVarint(3, ok ? 247 : 0),
              pbFieldVarint(4, ok ? 0 : 5),
            ]),
          );
        } else if (req.requestType === 1) {
          connected = false;
          send(
            sock,
            MSG.BLUETOOTH_DEVICE_CONNECTION_RESPONSE,
            Buffer.concat([pbFieldVarint(1, req.address), pbFieldBool(2, false)]),
          );
        }
        break;
      }
      case MSG.BLUETOOTH_GATT_GET_SERVICES_REQUEST: {
        state.servicesRequested += 1;
        const addr = varintOf(f, 1) ?? 0n;
        // 故意分两批发，校验客户端累积（真实 btproxy 也会分批）
        const mid = Math.ceil(services.length / 2) || 1;
        for (const batch of [services.slice(0, mid), services.slice(mid)]) {
          if (!batch.length) continue;
          const parts = [pbFieldVarint(1, addr)];
          for (const s of batch) parts.push(pbFieldBytes(2, encService(s)));
          send(sock, MSG.BLUETOOTH_GATT_GET_SERVICES_RESPONSE, Buffer.concat(parts));
        }
        send(sock, MSG.BLUETOOTH_GATT_GET_SERVICES_DONE_RESPONSE, pbFieldVarint(1, addr));
        break;
      }
      case MSG.BLUETOOTH_GATT_NOTIFY_REQUEST: {
        const handle = intOf(f, 2) ?? 0;
        const enable = boolOf(f, 3);
        state.notifiesEnabled.push({ handle, enable });
        send(
          sock,
          MSG.BLUETOOTH_GATT_NOTIFY_RESPONSE,
          Buffer.concat([pbFieldVarint(1, varintOf(f, 1) ?? 0n), pbFieldVarint(2, handle)]),
        );
        break;
      }
      case MSG.BLUETOOTH_GATT_READ_REQUEST: {
        const handle = intOf(f, 2) ?? 0;
        const addr = varintOf(f, 1) ?? 0n;
        state.reads.push(handle);
        if (opts.errorRead && opts.errorRead[handle] !== undefined) {
          send(
            sock,
            MSG.BLUETOOTH_GATT_ERROR_RESPONSE,
            Buffer.concat([pbFieldVarint(1, addr), pbFieldVarint(2, handle), pbFieldVarint(3, opts.errorRead[handle])]),
          );
        } else {
          const data = readData[handle] || Buffer.alloc(0);
          send(
            sock,
            MSG.BLUETOOTH_GATT_READ_RESPONSE,
            Buffer.concat([pbFieldVarint(1, addr), pbFieldVarint(2, handle), pbFieldBytes(3, data)]),
          );
        }
        break;
      }
      case MSG.BLUETOOTH_GATT_WRITE_REQUEST: {
        const handle = intOf(f, 2) ?? 0;
        const addr = varintOf(f, 1) ?? 0n;
        const data = Buffer.from(bytesOf(f, 4) || Buffer.alloc(0));
        state.writes.push({ handle, data: data.toString('hex'), response: boolOf(f, 3) });
        send(
          sock,
          MSG.BLUETOOTH_GATT_WRITE_RESPONSE,
          Buffer.concat([pbFieldVarint(1, addr), pbFieldVarint(2, handle)]),
        );
        // 写到业务写特征后，回一条通知模拟设备推送
        if (opts.notifyAfterWrite && opts.notifyAfterWrite.handle === handle) {
          send(
            sock,
            MSG.BLUETOOTH_GATT_NOTIFY_DATA_RESPONSE,
            Buffer.concat([
              pbFieldVarint(1, addr),
              pbFieldVarint(2, opts.notifyAfterWrite.notifyHandle),
              pbFieldBytes(3, Buffer.from(opts.notifyAfterWrite.data || '000002000100', 'hex')),
            ]),
          );
        }
        break;
      }
      default:
        break;
    }
  }

  const server = net.createServer((sock) => {
    sockets.add(sock);
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        let fr;
        try {
          fr = decodeFrame(buf);
        } catch (e) {
          state.decodeError = e.message;
          break;
        }
        if (!fr) break;
        buf = buf.subarray(fr.next);
        try {
          handle(sock, fr.type, fr.payload);
        } catch (e) {
          state.handlerError = e.message;
        }
      }
    });
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        state,
        server,
        close: () =>
          new Promise((res) => {
            for (const s of sockets) {
              try {
                s.destroy();
              } catch (_) {
                /* ignore */
              }
            }
            server.close(() => res());
          }),
      });
    });
  });
}

module.exports = { startMockServer, defaultServices, encService, encChar };
