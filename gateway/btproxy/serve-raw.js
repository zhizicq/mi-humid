// serve-raw.js — 极简 HTTP/1.0 文件服务（原始 TCP，避开 Node http 解析器对 BusyBox wget 的 400）
'use strict';
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const dir = __dirname;
const port = Number(process.argv[2] || 8899);

net.createServer((sock) => {
  let req = '';
  sock.on('data', (d) => {
    req += d.toString('latin1');
    if (!req.includes('\r\n\r\n')) return;
    const line = req.split('\r\n')[0];
    console.log('REQ', JSON.stringify(req.slice(0, 200)));
    const m = line.match(/^\S+\s+(\S+)/);
    let name = m ? m[1] : '/';
    name = decodeURIComponent(name.split('?')[0]).replace(/^https?:\/\/[^/]+/, '').replace(/^\/+/, '');
    if (!name || name.includes('..') || name.includes('/')) { sock.end('HTTP/1.0 404 Not Found\r\n\r\n'); return; }
    const f = path.join(dir, name);
    if (!fs.existsSync(f)) { sock.end('HTTP/1.0 404 Not Found\r\n\r\n'); return; }
    const buf = fs.readFileSync(f);
    sock.write('HTTP/1.0 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: ' + buf.length + '\r\nConnection: close\r\n\r\n');
    sock.end(buf, () => console.log('SENT', name, buf.length));
  });
  sock.on('error', (e) => console.log('SOCK ERR', e.message));
}).listen(port, '0.0.0.0', () => console.log('raw serving', dir, 'on', port));
