// serve-btproxy.js — 临时 HTTP 静态服务（给网关 wget 用），仅服务 btproxy 目录，无日志泄漏
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const dir = __dirname;
const port = Number(process.argv[2] || 8899);
const server = http.createServer((req, res) => {
  const name = decodeURIComponent((req.url || '/').split('?')[0]).replace(/^\/+/, '');
  if (!name || name.includes('..') || name.includes('/')) { res.writeHead(404); res.end('no'); return; }
  const f = path.join(dir, name);
  if (!fs.existsSync(f)) { res.writeHead(404); res.end('no'); return; }
  const st = fs.statSync(f);
  res.writeHead(200, { 'Content-Length': st.size, 'Content-Type': 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
  console.log((new Date()).toISOString(), 'GET', name, st.size);
});
server.listen(port, '0.0.0.0', () => console.log('serving', dir, 'on', port));
