// lan_serve.mjs — zero-dependency read-only HTTP file server with Range support.
//   node tools/lan_serve.mjs [port] [rootDir]
// Routes:
//   GET /            -> HTML index: a link list (play link + download link per mp4, no <video> tag)
//   GET /play/<name> -> minimal single-file player page (the only route that emits <video>)
//   GET /links       -> text/plain absolute URLs, one per file, easy to copy into VLC/Infuse/PotPlayer
//   GET /<file>      -> the file itself, with Range/206 so players can seek
// GET and HEAD only. Every request is appended to logs/lan_serve.log as ISO8601 + method + path + status + bytes.
// EADDRINUSE is logged and exits 2 — the port is never silently changed.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.argv[2] || 8088);
const ROOT = path.resolve(process.argv[3] || path.join(__dirname, '..', 'out'));
const LOG = path.resolve(__dirname, '..', 'logs', 'lan_serve.log');

try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); } catch { /* ignore */ }

const pad2 = (n) => String(n).padStart(2, 0);
// Fixed UTC+8 formatting — independent of the machine time zone / locale.
function fmtLocal(d) {
  const t = new Date((d instanceof Date ? d.getTime() : Number(d)) + 8 * 3600 * 1000);
  return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())} ` +
    `${pad2(t.getUTCHours())}:${pad2(t.getUTCMinutes())}:${pad2(t.getUTCSeconds())}`;
}
// Same instant as ISO-8601 with an explicit +08:00 offset (log lines stay sortable).
function fmtLocalIso(d) {
  const t = new Date((d instanceof Date ? d.getTime() : Number(d)) + 8 * 3600 * 1000);
  return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}T` +
    `${pad2(t.getUTCHours())}:${pad2(t.getUTCMinutes())}:${pad2(t.getUTCSeconds())}+08:00`;
}

function log(line) {
  const out = `[${fmtLocalIso(Date.now())}] ${line}`;
  try { fs.appendFileSync(LOG, out + '\n', 'utf8'); } catch { /* ignore */ }
  process.stderr.write(out + '\n');
}

const MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json',
};
const mimeOf = (p) => MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';

const esc = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const encPath = (name) => name.split('/').map(encodeURIComponent).join('/');
const human = (n) => {
  const u = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0, v = Number(n);
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 2)} ${u[i]}`;
};
const stamp = (d) => fmtLocal(d);

// Resolve a request path inside ROOT; null when it escapes the root.
function resolveInRoot(urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath.split('?')[0]); } catch { return null; }
  if (decoded.includes('\0')) return null;
  const rel = decoded.replace(/^\/+/, '');
  const abs = path.resolve(ROOT, rel);
  const rootWithSep = ROOT.endsWith(path.sep) ? ROOT : ROOT + path.sep;
  if (abs !== ROOT && !abs.startsWith(rootWithSep)) return null;
  return abs;
}

function listEntries(dir) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => !e.name.startsWith('.'))
    .map(e => {
      const full = path.join(dir, e.name);
      let size = 0, mtime = 0;
      try { const s = fs.statSync(full); size = s.size; mtime = s.mtime.getTime(); } catch { /* ignore */ }
      return { name: e.name, dir: e.isDirectory(), size, mtime };
    })
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

const CSS = `
:root{color-scheme:dark;--bg:#0b0e14;--card:rgba(255,255,255,.045);--card2:rgba(255,255,255,.03);--line:rgba(255,255,255,.09);--line2:rgba(255,255,255,.17);--txt:#e8ecf5;--muted:#8b93a7;--dim:#6d7484;--accent:#5b8cff;--accent2:#22d3ee;--ok:#3ddc97;--warn:#ffc14d;--bad:#ff6b6b;--r:16px}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;padding:0 18px 48px;min-height:100vh;color:var(--txt);font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans SC",sans-serif;background-color:#0b0e14;background-image:radial-gradient(900px 480px at 12% -8%,rgba(59,130,246,.18),transparent 60%),radial-gradient(760px 420px at 92% 4%,rgba(34,211,238,.12),transparent 55%)}
.page{max-width:1100px;margin:0 auto}
.topbar{position:sticky;top:0;z-index:30;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:12px 0;margin-bottom:4px;background:linear-gradient(180deg,rgba(11,14,20,.96),rgba(11,14,20,.72) 70%,rgba(11,14,20,0));backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px)}
.brand{display:flex;align-items:center;gap:9px;font-weight:700;font-size:16px;color:var(--txt);text-decoration:none;letter-spacing:.2px}
.brand .dot{width:10px;height:10px;border-radius:50%;background:linear-gradient(135deg,var(--accent),var(--accent2));box-shadow:0 0 14px rgba(91,140,255,.85)}
.topnav{display:flex;gap:6px;flex-wrap:wrap}
.topnav a{padding:7px 13px;border-radius:999px;font-size:13.5px;color:var(--muted);border:1px solid transparent;text-decoration:none;transition:.15s}
.topnav a:hover{color:var(--txt);background:var(--card);border-color:var(--line)}
.topnav a.on{color:#fff;border-color:rgba(91,140,255,.55);background:linear-gradient(135deg,rgba(91,140,255,.28),rgba(34,211,238,.16))}
h1{font-size:24px;font-weight:700;letter-spacing:.2px;margin:16px 0 4px}
h2{font-size:14px;font-weight:650;letter-spacing:.4px;color:#cbd5ea;margin:26px 0 10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.meta{color:var(--muted);font-size:13px;margin:2px 0 12px}
.meta b{color:#cbd5ea}
a{color:#8fb5ff;text-decoration:none}
a:hover{color:#bcd2ff}
code{background:#121a28;border:1px solid var(--line);padding:1px 6px;border-radius:6px;color:#b9c2d6;font-size:12.5px}
ul{list-style:none;margin:0;padding:0}
footer{margin-top:26px;padding-top:14px;border-top:1px solid var(--line);color:var(--dim);font-size:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);box-shadow:0 8px 30px rgba(0,0,0,.18)}
.pad{padding:16px 18px}
.grid{display:grid;gap:14px}
.cols{grid-template-columns:repeat(auto-fit,minmax(230px,1fr))}
.two{grid-template-columns:1fr 1fr}
.tile{display:block;padding:18px;color:var(--txt);text-decoration:none;transition:.18s}
.tile:hover{transform:translateY(-2px);border-color:var(--line2);box-shadow:0 14px 34px rgba(0,0,0,.32);color:var(--txt)}
.tile .ic{font-size:22px;margin-bottom:8px}
.tile b{display:block;font-size:17px;margin-bottom:4px}
.tile span{font-size:13px;color:var(--muted)}
.pills{display:inline-flex;gap:6px;flex-wrap:wrap;align-items:center}
.pill{display:inline-flex;align-items:center;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:600;border:1px solid var(--line);white-space:nowrap}
.pill.ok{color:#8bffcf;background:rgba(61,220,151,.12);border-color:rgba(61,220,151,.38)}
.pill.off{color:#93a0b5;background:rgba(255,255,255,.04)}
.pill.busy{color:#ffd47a;background:rgba(255,193,77,.14);border-color:rgba(255,193,77,.4)}
.pill.mj{color:#9fbcff;background:rgba(91,140,255,.13);border-color:rgba(91,140,255,.35)}
.pill.ble{color:#8ce6ff;background:rgba(34,211,238,.1);border-color:rgba(34,211,238,.32)}
.pill.warn{color:#ffd47a;background:rgba(255,193,77,.12);border-color:rgba(255,193,77,.35)}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
button,.btn{font:inherit;font-size:14px;font-weight:600;color:#fff;border:0;border-radius:10px;padding:9px 16px;cursor:pointer;background:linear-gradient(135deg,#5b8cff,#3b6fe0);transition:.15s;display:inline-block;text-decoration:none}
button:hover,.btn:hover{filter:brightness(1.08);color:#fff}
button:active,.btn:active{transform:scale(.97)}
button.ghost,.btn.ghost{background:rgba(255,255,255,.05);border:1px solid var(--line);color:var(--txt)}
input,select,textarea{font:inherit;font-size:14px;color:var(--txt);background:#0e1522;border:1px solid #263041;border-radius:10px;padding:9px 11px;outline:none}
input:focus,select:focus,textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(91,140,255,.16)}
input[type=number]{width:88px}
.msg{min-height:18px;font-size:13px;color:var(--muted);margin-top:8px}
.msg.ok{color:#6ff0b5}.msg.err{color:#ff8f8f}
.warnbox{margin:12px 0;padding:11px 14px;border:1px solid rgba(255,193,77,.35);border-radius:12px;background:rgba(255,193,77,.08);color:#ffd88c;font-size:13px}
.warnbox a{color:#ffe1a6;text-decoration:underline}
.logi{font-size:12px;color:var(--dim);margin-top:6px;line-height:1.6}
.list li{display:flex;flex-direction:column;gap:2px;padding:11px 8px;border-bottom:1px solid var(--line);border-radius:10px;transition:.12s}
.list li:hover{background:rgba(255,255,255,.035)}
.list li:last-child{border-bottom:0}
.si{display:block;color:var(--dim);font-size:12px;margin-top:2px}
.play{font-weight:600;margin-right:10px}
.dl{font-size:13px;color:var(--muted);margin-left:8px}
.switch{display:inline-flex;align-items:center;gap:10px;padding:10px 14px;border:1px solid var(--line);border-radius:12px;background:var(--card2);cursor:pointer;font-size:14px;user-select:none}
.switch input[type=checkbox]{appearance:none;-webkit-appearance:none;width:42px;height:24px;border-radius:999px;background:#2a3446;position:relative;cursor:pointer;border:0;padding:0;flex:0 0 auto;transition:background .2s;margin:0}
.switch input[type=checkbox]::after{content:"";position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#fff;transition:transform .18s;box-shadow:0 1px 3px rgba(0,0,0,.4)}
.switch input[type=checkbox]:checked{background:linear-gradient(135deg,#5b8cff,#22d3ee)}
.switch input[type=checkbox]:checked::after{transform:translateX(18px)}
.switch em{font-style:normal;color:var(--dim);font-size:11.5px;font-family:ui-monospace,monospace}
.switch.sm{padding:6px 11px;font-size:12.5px;border-radius:10px}
.switch.sm input[type=checkbox]{width:34px;height:19px}
.switch.sm input[type=checkbox]::after{width:14px;height:14px;top:2.5px;left:2.5px}
.switch.sm input[type=checkbox]:checked::after{transform:translateX(15px)}
@media (max-width:720px){body{padding:0 12px 40px}h1{font-size:20px}.two{grid-template-columns:1fr}.topbar{padding:9px 0}.brand{font-size:15px}.topnav a{padding:6px 10px;font-size:12.5px}}
`;

function topbar(active) {
  const items = [['/', '主页', 'home'], ['/iot_control', '家居控制', 'iot'], ['/media', '媒体库', 'media'], ['/dl', '下载', 'dl']];
  return '<div class="topbar"><a class="brand" href="/"><span class="dot"></span>家庭网关</a><nav class="topnav">'
    + items.map(([href, label, key]) => '<a' + (active === key ? ' class="on"' : '') + ' href="' + href + '">' + label + '</a>').join('')
    + '</nav></div>';
}

function homePage(host) {
  const files = listEntries(ROOT).filter(e => !e.dir).length;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>家庭网关</title><style>${CSS}</style></head><body><div class="page">
${topbar('home')}
<h1>家庭网关</h1><div class="meta">${esc(host)} · 局域网服务 8088</div>
<div class="grid cols">
<a class="card tile" href="/iot_control"><div class="ic">🏠</div><b>家居控制面板</b><span>温湿度 / 阈值 / 自动加湿与升温 / 米家与 BLE 设备</span></a>
<a class="card tile" href="/media"><div class="ic">🎬</div><b>媒体库</b><span>${files} 个文件 · 播放与下载</span></a>
<a class="card tile" href="/dl"><div class="ic">⬇️</div><b>下载面板</b><span>https / magnet 任务队列</span></a>
<a class="card tile" href="/links"><div class="ic">🔗</div><b>播放清单</b><span>仅 mp4 · 纯文本 /links.txt</span></a>
</div>
<footer>lan_serve · 8088</footer>
</div></body></html>`;
}

function indexPage(host) {
  const entries = listEntries(ROOT);
  const files = entries.filter(e => !e.dir);
  const dirs = entries.filter(e => e.dir);
  const rows = [];
  for (const f of files) {
    const href = '/' + encPath(f.name);
    const isVideo = /\.(mp4|m4v|webm|mkv)$/i.test(f.name);
    if (isVideo) {
      rows.push(`<li><a class="play" href="${href}">▶ 播放｜${esc(f.name)}</a><a class="dl" href="${href}" download>下载</a><span class="si">${human(f.size)} · ${stamp(f.mtime)} · <a href="/play/${encPath(f.name)}">单文件页</a></span></li>`);
    } else {
      rows.push(`<li><a href="${href}">${esc(f.name)}</a><span class="si">${human(f.size)} · ${stamp(f.mtime)}</span></li>`);
    }
  }
  for (const d of dirs) {
    rows.push(`<li><a href="/${encPath(d.name)}/">${esc(d.name)}/</a></li>`);
  }
  const list = rows.length ? `<ul class="list">${rows.join('')}</ul>` : '<p class="meta">目录为空</p>';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>媒体库 · ${files.length} 个文件</title><style>${CSS}</style></head>
<body><div class="page">${topbar('media')}
<h1>媒体库</h1><div class="meta">${files.length} 个文件 · ${esc(host)}</div>
<div class="card pad">${list}</div>
<footer>视频地址可直接复制给播放器（VLC / Infuse / PotPlayer）。<a href="/">← 返回主页</a> · 纯文本清单：<a href="/links">/links</a> · 时间：北京时间 (UTC+8)</footer>
</div></body></html>`;
}

function playerPage(name) {
  const href = '/' + encPath(name);
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(name)}</title><style>${CSS}
video{width:100%;max-height:calc(100vh - 160px);background:#000;border-radius:12px;display:block}
</style></head>
<body><div class="page">${topbar('media')}
<h1>${esc(name)}</h1>
<div class="card pad" style="padding:10px"><video controls autoplay playsinline preload="metadata" src="${href}"></video></div>
<div class="meta" style="margin-top:12px"><a href="/media">← 返回媒体库</a> · <a href="${href}" download>下载</a> · <a href="${href}">直链</a></div>
</div></body></html>`;
}

// /links: clickable play list (HTML). Clicking a name opens the mp4 itself, so the browser plays it.
function linksHtml(host) {
  const files = listEntries(ROOT)
    .filter(e => !e.dir && /\.mp4$/i.test(e.name))
    .sort((a, b) => b.mtime - a.mtime);
  const rows = files.map(f => {
    const url = `http://${host}/${encPath(f.name)}`;
    return `<li><a class="pl" style="font-weight:600" href="${url}">▶ ${esc(f.name)}</a><span class="si">${human(f.size)} · ${stamp(f.mtime)}</span></li>`;
  }).join('');
  const list = files.length ? `<ul class="list">${rows}</ul>` : '<p class="meta">（out 目录内暂无 mp4）</p>';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>播放清单 · ${files.length} 个</title><style>${CSS}</style></head>
<body><div class="page">${topbar('media')}
<h1>播放清单</h1><div class="meta">共 ${files.length} 个</div>
<div class="card pad">${list}</div>
<footer>点文件名即由浏览器直接播放。<a href="/">主页</a> · <a href="/media">媒体库</a> · 纯文本版 <a href="/links.txt">/links.txt</a> · 时间：北京时间 (UTC+8)</footer>
</div></body></html>`;
}

function linksPage(host) {
  const files = listEntries(ROOT)
    .filter(e => !e.dir && /\.mp4$/i.test(e.name))
    .sort((a, b) => b.mtime - a.mtime);
  if (files.length === 0) return '\uFF08out directory has no mp4 files\uFF09\n';
  return files.map(f => `http://${host}/${encPath(f.name)}`).join('\n') + '\n';
}

// ---- download panel: single-concurrency job queue (no npm deps) ----
const WORKSPACE = path.resolve(__dirname, '..');
const JOBS_FILE = path.join(WORKSPACE, 'logs', 'dl_jobs.json');
const DL_LOG_DIR = path.join(WORKSPACE, 'logs');
const GRAB2 = path.join(__dirname, 'grab2.ps1');
const YTDLP = path.join(__dirname, 'yt-dlp.exe');
const MAX_FORM = 65536;

// ---- magnet support (aria2c launcher, single-concurrency shared queue) ----
const ARIA2 = path.join(__dirname, 'aria2', 'aria2c.exe');
const FFMPEG_BIN = path.join(__dirname, 'ffmpeg.exe');
const FFPROBE_BIN = path.join(__dirname, 'ffprobe.exe');
const MAG_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.tracker.cl:1337/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://exodus.desync.com:6969/announce',
  'http://tracker.openbittorrent.com:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
].join(',');
const MAG_META_MS = 300000;          // metadata window: 5 minutes
const MAG_DL_MS = 6 * 60 * 60 * 1000; // download ceiling: 6 hours
const MAG_MAX_LEN = 4096;

function jobEnv() {
  return { ...process.env, TEMP: path.join(WORKSPACE, 'tmp'), TMP: path.join(WORKSPACE, 'tmp') };
}

// magnet:?xt=urn:btih:<40 hex | 32 base32>&dn=<name> -> { infohash, name }
function parseMagnet(raw) {
  if (!/^magnet:\?/i.test(raw)) return null;
  const qs = raw.slice(raw.indexOf('?') + 1);
  let p;
  try { p = new URLSearchParams(qs); } catch { return null; }
  const xt = p.getAll('xt').find(v => /^urn:btih:/i.test(v || ''));
  if (!xt) return null;
  const ih = xt.slice('urn:btih:'.length).trim();
  const isHex = /^[0-9a-fA-F]{40}$/.test(ih);
  const isB32 = /^[A-Za-z2-7]{32}$/.test(ih);
  if (!isHex && !isB32) return null;
  const infohash = isHex ? ih.toLowerCase() : ih;
  let name = '';
  const dn = p.get('dn');
  if (dn) {
    name = dn.replace(/\.[A-Za-z0-9]{1,5}$/, '')
      .replace(/[^A-Za-z0-9._-]/g, '-')
      .replace(/^[.\-]+/, '')
      .slice(0, 80);
  }
  if (!name || name === '-' || name === '.') name = infohash.slice(0, 12);
  return { infohash, name };
}

function spawnToLog(cmd, args, fd, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd: WORKSPACE, windowsHide: true, env: jobEnv(), stdio: ['ignore', fd, fd] });
    } catch (e) {
      return resolve({ code: -1, timedOut: false, error: e.message });
    }
    let timedOut = false;
    const timer = timeoutMs ? setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs) : null;
    child.on('error', () => { /* logged by caller */ });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, timedOut });
    });
  });
}

function writeLog(fd, text) {
  try { fs.writeSync(fd, text.endsWith('\n') ? text : text + '\n'); } catch { /* ignore */ }
}

function listVideoFiles(dir) {
  const out = [];
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.(mp4|mkv|avi|wmv|mov|m4v)$/i.test(e.name)) {
        let size = 0;
        try { size = fs.statSync(full).size; } catch { size = 0; }
        out.push({ path: full, name: e.name, size });
      }
    }
  };
  walk(dir);
  return out;
}

function aria2LineFromLog(logPath) {
  try {
    const txt = fs.readFileSync(logPath, 'utf8');
    const m = txt.match(/CN:\s*\d+[^\n]*?(DL:\s*[0-9.]+\s*[KMG]?i?B)[^\n]*/g);
    if (!m || !m.length) return '';
    const last = m[m.length - 1];
    const cn = last.match(/CN:\s*\d+/);
    const sd = last.match(/SD:\s*\d+/);
    const dl = last.match(/DL:\s*[0-9.]+\s*[KMG]?i?B/);
    return [cn, sd, dl].filter(Boolean).join(' ');
  } catch { return ''; }
}

function probeMedia(file) {
  return new Promise((resolve) => {
    let child;
    const chunks = [];
    try {
      child = spawn(FFPROBE_BIN, ['-v', 'error', '-show_entries', 'format=duration,size,bit_rate',
        '-show_entries', 'stream=codec_name,width,height', '-of', 'default=nw=1', file],
      { cwd: WORKSPACE, windowsHide: true, env: jobEnv() });
    } catch { return resolve(null); }
    child.stdout.on('data', (c) => chunks.push(c));
    child.on('error', () => resolve(null));
    child.on('close', () => {
      const txt = Buffer.concat(chunks).toString('utf8');
      const get = (k) => {
        const m = txt.match(new RegExp('^' + k + '=(.+)$', 'm'));
        return m ? m[1].trim() : '';
      };
      resolve({ duration: get('duration'), size: get('size'), bit_rate: get('bit_rate'), width: get('width'), height: get('height') });
    });
  });
}

async function runMagnetJob(job) {
  const fd = fs.openSync(job.log, 'a');
  const dir = path.join(WORKSPACE, 'out', '_mag_' + job.id);
  job.tempDir = dir;
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  writeLog(fd, `[${fmtLocalIso(Date.now())}] magnet job=${job.id} infohash=${job.infohash} out=${job.out} trackers=${MAG_TRACKERS}`);

  const finish = (state) => {
    job.state = state;
    job.endedAt = Date.now();
    if (state !== 'done') job.stage = 'failed';
    saveJobs();
    try { fs.closeSync(fd); } catch { /* ignore */ }
    jobRunning = false;
    pumpJobs();
  };

  // stage 1: metadata
  job.stage = 'metadata';
  saveJobs();
  // The working invocation embeds the trackers in the magnet itself (&tr=), not only --bt-tracker.
  const magUrl = job.url + MAG_TRACKERS.split(',').map(t => '&tr=' + encodeURIComponent(t)).join('');
  const meta = await spawnToLog(ARIA2, [
    '--enable-dht=true', '--dht-listen-port=6881-6999', '--bt-enable-lpd=true',
    '--bt-save-metadata=true', '--bt-metadata-only=true', '--seed-time=0',
    `--bt-tracker=${MAG_TRACKERS}`, `--dir=${dir}`, '--console-log-level=notice', magUrl,
  ], fd, MAG_META_MS);
  job.exitCode = meta.code;
  let torrents = [];
  try { torrents = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.torrent')); } catch { torrents = []; }
  if (!torrents.length) {
    job.note = meta.timedOut
      ? 'no peer，建议换带做种的磁力（metadata 阶段 300s 超时）'
      : 'no peer，建议换带做种的磁力（未取到 metadata，exit=' + meta.code + '）';
    writeLog(fd, 'metadata_failed: ' + job.note);
    return finish('failed');
  }
  const torrent = path.join(dir, torrents[0]);
  writeLog(fd, 'metadata ok: ' + torrents[0]);

  // stage 2: download
  job.stage = 'downloading';
  saveJobs();
  const dl = await spawnToLog(ARIA2, [
    '--enable-dht=true', '--seed-time=0', '-x16', '-s16', '-k1M', '--file-allocation=none',
    `--bt-tracker=${MAG_TRACKERS}`, `--dir=${dir}`, '--console-log-level=notice', torrent,
  ], fd, MAG_DL_MS);
  job.exitCode = dl.code;

  if (dl.code !== 0) {
    // aria2 下载退出非 0（含被人工 kill）——不要继续 remux 一个不完整的文件
    job.note = 'aria2 下载中断/失败（exit=' + dl.code + '）';
    writeLog(fd, job.note);
    return finish('failed');
  }
  const vids = listVideoFiles(dir);
  if (!vids.length) {
    job.note = '下载结束但未找到视频文件（exit=' + dl.code + '）';
    writeLog(fd, job.note);
    return finish('failed');
  }
  vids.sort((a, b) => b.size - a.size);
  const biggest = vids[0];
  job.rawBytes = biggest.size;

  // stage 3: ingest
  job.stage = 'remuxing';
  saveJobs();
  const outPath = path.join(ROOT, job.out + '.mp4');
  let code = 0;
  if (/\.mp4$/i.test(biggest.name)) {
    try { fs.copyFileSync(biggest.path, outPath); } catch (e) { code = -1; writeLog(fd, 'copy failed: ' + e.message); }
  } else {
    const r = await spawnToLog(FFMPEG_BIN, ['-y', '-hide_banner', '-loglevel', 'warning',
      '-i', biggest.path, '-c', 'copy', '-movflags', '+faststart', outPath], fd, MAG_DL_MS);
    code = r.code;
  }
  let size = 0;
  try { size = fs.statSync(outPath).size; } catch { size = 0; }
  job.bytes = size;
  if (code !== 0 || size < 1024 * 1024) {
    job.note = '入库失败（remux/copy code=' + code + ', bytes=' + size + '）';
    writeLog(fd, job.note);
    return finish('failed');
  }
  job.media = await probeMedia(outPath);

  // stage 4: cleanup — drop control files, keep the raw files under tmp
  try {
    for (const f of fs.readdirSync(dir)) if (f.toLowerCase().endsWith('.aria2')) fs.rmSync(path.join(dir, f), { force: true });
  } catch { /* ignore */ }
  const park = path.join(WORKSPACE, 'tmp', '_mag_' + job.id);
  try {
    fs.rmSync(park, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(park), { recursive: true });
    fs.renameSync(dir, park);
    job.tempDir = park;
    job.tempBytes = fs.statSync(park).size || biggest.size;
  } catch (e) {
    writeLog(fd, 'park failed: ' + e.message);
  }
  job.stage = 'done';
  log(`dl_job ${job.id} done magnet=${job.infohash.slice(0, 12)} bytes=${size}`);
  finish('done');
}

function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (/^(127|10|0)\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  if (h === '::1') return true;
  return false;
}

function safeNameFromUrl(u) {
  let base = '';
  try {
    const p = new URL(u).pathname.replace(/\/+$/, '');
    base = decodeURIComponent(p.split('/').pop() || '');
  } catch { base = ''; }
  base = base.replace(/\.[A-Za-z0-9]{1,5}$/, '');
  const clean = base.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[.\-]+/, '').slice(0, 80);
  if (!clean || clean === '-' || clean === '.') {
    const d = new Date();
    const ts = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
    return 'dl-' + ts;
  }
  return clean;
}

let jobs = [];
try {
  const raw = fs.readFileSync(JOBS_FILE, 'utf8');
  const arr = JSON.parse(raw);
  if (Array.isArray(arr)) jobs = arr;
} catch { jobs = []; }
function saveJobs() {
  try { fs.writeFileSync(JOBS_FILE, JSON.stringify(jobs, null, 1), 'utf8'); } catch { /* ignore */ }
}
// A job left in "running" belongs to a previous process: mark it failed instead of hanging forever.
let recoveredJobs = 0;
for (const j of jobs) {
  if (j.state === 'running') {
    j.state = 'failed';
    j.endedAt = Date.now();
    if (j.exitCode === null || j.exitCode === undefined) j.exitCode = -2;
    j.note = 'interrupted by server restart';
    recoveredJobs++;
  }
}
if (recoveredJobs > 0) saveJobs();

let jobRunning = false;
function enqueueJob(job) {
  jobs.unshift(job);
  saveJobs();
  pumpJobs();
}
function pumpJobs() {
  if (jobRunning) return;
  const next = jobs.filter(j => j.state === 'queued').sort((a, b) => a.queuedAt - b.queuedAt)[0];
  if (!next) return;
  jobRunning = true;
  runJob(next);
}
function runJob(job) {
  if (job.kind === 'magnet') { runMagnetJob(job); return; }
  job.state = 'running';
  job.startedAt = Date.now();
  job.log = path.join(DL_LOG_DIR, `dl_${job.id}.log`);
  saveJobs();
  const fd = fs.openSync(job.log, 'a');
  const note = `[${fmtLocalIso(Date.now())}] job=${job.id} host=${job.host} url=${job.url} out=${job.out}\n`;
  try { fs.writeSync(fd, note); } catch { /* ignore */ }
  const missav = /(^|\.)missav\./i.test(job.host || '');
  // PyInstaller/yt-dlp needs a writable TEMP; the service may inherit an unusable one.
  const childEnv = { ...process.env, TEMP: path.join(WORKSPACE, 'tmp'), TMP: path.join(WORKSPACE, 'tmp') };
  let child;
  try {
    if (missav) {
      child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-NonInteractive', '-File', GRAB2, '-Url', job.url, '-Out', job.out], { cwd: WORKSPACE, windowsHide: true, env: childEnv, stdio: ['ignore', fd, fd] });
    } else {
      child = spawn(YTDLP, ['--no-part', '-N', '8', '--merge-output-format', 'mp4', '-o', path.join(ROOT, `${job.out}.%(ext)s`), job.url], { cwd: WORKSPACE, windowsHide: true, env: childEnv, stdio: ['ignore', fd, fd] });
    }
  } catch (e) {
    try { fs.writeSync(fd, `spawn failed: ${e.message}\n`); } catch { /* ignore */ }
    try { fs.closeSync(fd); } catch { /* ignore */ }
    job.state = 'failed'; job.exitCode = -1; job.endedAt = Date.now();
    saveJobs(); jobRunning = false; pumpJobs();
    return;
  }
  child.on('error', (e) => { try { fs.writeSync(fd, `spawn error: ${e.message}\n`); } catch { /* ignore */ } });
  child.on('close', (code) => {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    job.exitCode = code;
    job.endedAt = Date.now();
    const f = path.join(ROOT, job.out + '.mp4');
    let size = 0;
    try { size = fs.statSync(f).size; } catch { size = 0; }
    job.bytes = size;
    job.state = (code === 0 && size > 1024 * 1024) ? 'done' : 'failed';
    log(`dl_job ${job.id} ${job.state} exit=${code} bytes=${size}`);
    saveJobs();
    jobRunning = false;
    pumpJobs();
  });
}
function tailLines(file, n) {
  try {
    const txt = fs.readFileSync(file, 'utf8');
    const lines = txt.split(/\r?\n/);
    return lines.slice(Math.max(0, lines.length - n)).join('\n');
  } catch { return ''; }
}
const fmtTs = (ms) => (ms ? fmtLocal(ms) : '—');
function dlPage() {
  const recent = jobs.slice(0, 10);
  const rows = recent.map(j => `<li><a class="pl" style="font-weight:600" href="/dl/${encodeURIComponent(j.id)}">${esc(j.out)}.mp4</a><span class="si">${fmtTs(j.queuedAt)} · ${esc(j.host || '')} · <b class="st-${j.state}">${j.state}</b>${j.kind === 'magnet' ? ' · magnet/' + (j.stage || '-') : ''}${j.bytes ? ' · ' + human(j.bytes) : ''}</span></li>`).join('');
  const list = rows ? `<ul class="list">${rows}</ul>` : '<p class="meta">暂无任务</p>';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>下载面板</title><style>${CSS}
form.dl{display:flex;flex-direction:column;gap:10px}
form.dl input[type=text]{width:100%}
.st-done{color:#6ff0b5}.st-failed{color:#ff8f8f}.st-running{color:#ffd479}.st-queued{color:#93a0b5}
</style></head><body><div class="page">${topbar('dl')}
<h1>下载面板</h1>
<div class="meta"><a href="/">主页</a> · <a href="/media">媒体库</a> · <a href="/links">播放清单</a> · <a href="/links.txt">/links.txt</a> · <a href="/dl/jobs.json">jobs.json</a></div>
<div class="card pad" style="margin-bottom:16px">
<form class="dl" method="post" action="/dl">
  <input type="text" name="url" placeholder="https://... 或 magnet:?xt=urn:btih:..." required>
  <label class="switch sm"><input type="checkbox" name="only1080" value="1"> 只允许 1080p（无则失败）</label>
  <div><button type="submit">开始下载</button></div>
</form>
</div>
<div class="meta">支持 http(s) 直链 / missav 页面 / magnet 磁力（metadata 阶段最长 5 分钟）。最近任务：</div>
<div class="card pad">${list}</div>
</div></body></html>`;
}
function jobPage(job) {
  const elapsed = job.startedAt ? Math.round(((job.endedAt || Date.now()) - job.startedAt) / 1000) : 0;
  const tail = esc(tailLines(job.log || '', 20));
  const done = job.state === 'done';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="3">
<title>任务 ${esc(job.id)}</title><style>${CSS}
pre{background:#0a0f18;border:1px solid var(--line);border-radius:12px;padding:12px;overflow:auto;font-size:12px;line-height:1.5;max-height:50vh;color:#b9c5da}
.btns{display:flex;gap:10px;margin:16px 0;flex-wrap:wrap}
.st-done{color:#6ff0b5}.st-failed{color:#ff8f8f}.st-running{color:#ffd479}.st-queued{color:#93a0b5}
</style></head><body><div class="page">${topbar('dl')}
<h1>任务 <span class="st-${job.state}">${job.state}</span></h1>
<div class="meta"><a href="/dl">← 下载面板</a></div>
<div class="card pad"><ul class="list">
<li>URL<span class="si">${esc(job.url)}</span></li>
        ${job.kind === 'magnet' ? `<li>磁力<span class="si">infohash ${esc(String(job.infohash || '').slice(0, 12))} · 阶段 ${esc(job.stage || '-')}${job.tempBytes ? ' · 临时占用 ' + human(job.tempBytes) : ''}</span></li>` : ''}
        ${job.kind === 'magnet' ? `<li>aria2<span class="si mono">${esc(aria2LineFromLog(job.log || '') || '（暂无 CN/SD/DL 行）')}</span></li>` : ''}
        ${job.media ? `<li>媒体<span class="si">${job.media.width ? esc(job.media.width + 'x' + job.media.height) : ''} · ${esc(job.media.duration || '')}s · ${esc(job.media.bit_rate || '')} bps</span></li>` : ''}
<li>目标文件<span class="si">${esc(job.out)}.mp4</span></li>
<li>排队 / 开始 / 结束<span class="si">${fmtTs(job.queuedAt)} / ${fmtTs(job.startedAt)} / ${fmtTs(job.endedAt)}</span></li>
<li>耗时<span class="si">${elapsed}s${job.bytes ? ' · ' + human(job.bytes) : ''}${job.exitCode !== undefined && job.exitCode !== null ? ' · exit=' + job.exitCode : ''}</span></li>
</ul></div>
${done ? `<div class="btns"><a class="btn" href="/${encPath(job.out)}.mp4">▶ 播放</a><a class="btn ghost" href="/links">打开清单</a></div>` : ''}
<div class="meta">日志尾部（logs/dl_${esc(job.id)}.log）</div>
<div class="card pad" style="padding:10px"><pre>${tail || '（暂无日志）'}</pre></div>
</div></body></html>`;
}

function readForm(req) {
  return new Promise((resolve) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > MAX_FORM) { resolve({ tooLarge: true }); try { req.destroy(); } catch { /* ignore */ } return; }
      chunks.push(c);
    });
    req.on('end', () => resolve({ raw: Buffer.concat(chunks).toString('utf8') }));
    req.on('error', () => resolve({ raw: '' }));
  });
}

// ---- control panel (8088): gateway telnet + Xiaomi auth hook -----------------
const requireCjs = createRequire(import.meta.url);
const PANEL_CFG_FILE = path.join(__dirname, 'panel.conf.json');
function loadPanelCfg() { try { return JSON.parse(fs.readFileSync(PANEL_CFG_FILE, 'utf8')); } catch { return {}; } }
const PANEL_CFG = loadPanelCfg();
const GW_HOST = String(PANEL_CFG.gatewayHost || process.env.PANEL_GW_HOST || '192.168.3.34');
const GW_PORT = Number(PANEL_CFG.gatewayPort || process.env.PANEL_GW_PORT || 23);
const GW_USER = String(PANEL_CFG.gatewayUser || process.env.PANEL_GW_USER || '');
const GW_PASS = String(PANEL_CFG.gatewayPass || process.env.PANEL_GW_PASS || '');
const PANEL_AUTH_PATH = PANEL_CFG.panelAuth || 'G:/Downloads/ai/mi-humid/miio/panel-auth.js';
const PANEL_TOKENS_FILE = PANEL_CFG.tokensFile || 'G:/Downloads/ai/mi-humid/miio/tokens.json';

const PANEL_KEYS = ['rh_low', 'rh_high', 'rh_stop', 'temp_on', 'temp_off', 'auto_humidifier', 'auto_plug'];
const PANEL_RANGES = { rh_low: [0, 100], rh_high: [0, 100], rh_stop: [0, 100], temp_on: [-20, 60], temp_off: [-20, 60], auto_humidifier: [0, 1], auto_plug: [0, 1] };

function parseKv(text) {
  const out = {};
  const s = String(text || '');
  const re = /(?:^|[\s#])?([A-Za-z0-9_]+)=([^\s]+)/g;
  let m;
  while ((m = re.exec(s)) !== null) out[m[1]] = m[2];
  return out;
}

function gwNum(v) { if (v === undefined || v === null || v === '') return undefined; const n = Number(v); return Number.isFinite(n) ? n : v; }

let telnetChain = Promise.resolve();
// 网关 telnet 熔断：失败后 10s 内直接返回 gateway_unreachable（避免每请求超时 + 队列堆积把网页拖死）
let gwBreakerUntil = 0;
const GW_BREAKER_MS = 10000;
const GW_TELNET_TIMEOUT_MS = 1800;
function telnetSession(commands, timeoutMs = GW_TELNET_TIMEOUT_MS) {
  if (Date.now() < gwBreakerUntil) return Promise.resolve({ ok: false, error: 'gateway_unreachable' });
  return new Promise((resolve) => {
    let settled = false;
    let sock = null;
    let buf = '';
    let stage = 0;
    let mark = 0;
    const finish = (ok, payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock && sock.destroy(); } catch { /* ignore */ }
      if (ok) gwBreakerUntil = 0;
      else if (payload === 'timeout' || payload === 'closed' || /^connect_error/.test(String(payload))) gwBreakerUntil = Date.now() + GW_BREAKER_MS;
      resolve(ok ? { ok: true, output: payload } : { ok: false, error: payload });
    };
    const timer = setTimeout(() => finish(false, 'timeout'), timeoutMs);
    if (!GW_USER) { return finish(false, 'no_gateway_credentials'); }
    try { sock = net.connect({ host: GW_HOST, port: GW_PORT }); } catch { return finish(false, 'connect_error'); }
    try { sock.setTimeout(timeoutMs, () => finish(false, 'timeout')); } catch { /* ignore */ }
    sock.on('error', (e) => finish(false, 'connect_error:' + (e.code || e.message)));
    sock.on('close', () => { if (!settled) finish(false, 'closed'); });
    sock.on('data', (d) => {
      if (settled) return;
      buf += d.toString('utf8');
      if (stage === 0) {
        if (/(?:login|Login):\s*$/m.test(buf)) { stage = 1; sock.write(GW_USER + '\r\n'); }
        return;
      }
      if (stage === 1) {
        if (/Password:\s*$/m.test(buf)) { stage = 2; sock.write(GW_PASS + '\r\n'); }
        return;
      }
      if (stage === 2) {
        if (/[#$]\s*$/.test(buf)) { stage = 3; mark = buf.length; sock.write(commands.join('\n') + '\necho __PANEL_END__\n'); }
        return;
      }
      if (stage === 3 && buf.indexOf('__PANEL_END__') >= 0) {
        finish(true, buf.slice(mark));
      }
    });
  });
}

// serial queue: only ONE telnet session at a time
function telnetExec(commands) {
  const run = () => telnetSession(commands);
  const p = telnetChain.then(run, run);
  telnetChain = p.then(() => undefined, () => undefined);
  return p;
}

async function gwStatus() {
  const r = await telnetExec(['cat /var/run/humidctl.status 2>/dev/null']);
  if (!r.ok) return { ok: false, error: r.error };
  const kv = parseKv(r.output);
  if (!('ts' in kv) && !('rh' in kv)) return { ok: false, error: 'no_status' };
  const out = {};
  for (const k of ['ts', 'rh', 'temp', 'cur', 'plug', 'auto_humidifier', 'auto_plug', 'sensor_adv', 'humi_adv', 'rssi', 'rh_low', 'rh_high', 'rh_stop', 'temp_off', 'temp_on', 'humi_last_seen', 'sensor_last_seen', 'level', 'last_cmd', 'last_cmd_result', 'last_cmd_ts', 'last_cmd_observed', 'battery', 'charging', 'light44', 'displayrh410', 'repeat46', 'targethum43', 'timer45', 'last_read_ts', 'busy', 'pending_cmd', 'cmd_attempts', 'cmd_next_retry_ts', 'bt_reset_ts']) {
    if (k in kv) out[k] = (k === 'plug') ? kv[k] : gwNum(kv[k]);
  }
  return { ok: true, status: out };
}

async function gwConf() {
  const r = await telnetExec(['cat /data/humidctl.conf 2>/dev/null']);
  if (!r.ok) return { ok: false, error: r.error };
  const kv = parseKv(r.output);
  const safe = {};
  for (const k of PANEL_KEYS) if (k in kv) safe[k] = kv[k];
  for (const k of ['poll_sec', 'plug_gap_sec']) if (k in kv) safe[k] = kv[k];
  return { ok: true, conf: safe };
}

async function gwSetConf(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, code: 400, error: 'bad_body' };
  const cmds = [];
  const applied = {};
  for (const k of Object.keys(patch)) {
    if (!PANEL_KEYS.includes(k)) return { ok: false, code: 400, error: 'bad_key:' + k };
    const raw = patch[k];
    let v = String(raw === undefined || raw === null ? '' : raw).trim();
    if (v === 'true') v = '1';
    if (v === 'false') v = '0';
    if (!/^-?\d+(\.\d+)?$/.test(v)) return { ok: false, code: 400, error: 'bad_value:' + k };
    const n = Number(v);
    const rg = PANEL_RANGES[k];
    if (rg && (n < rg[0] || n > rg[1])) return { ok: false, code: 400, error: 'out_of_range:' + k };
    cmds.push("sed -i 's/^" + k + "=.*$/" + k + "=" + v + "/' /data/humidctl.conf");
    applied[k] = v;
  }
  if (!cmds.length) return { ok: false, code: 400, error: 'empty' };
  cmds.push('chmod 600 /data/humidctl.conf');
  cmds.push('sync');
  const r = await telnetExec(cmds);
  if (!r.ok) return { ok: false, code: 502, error: 'gateway_' + r.error };
  const chk = await gwConf();
  if (!chk.ok) return { ok: false, code: 502, error: 'gateway_readback_' + chk.error };
  const mismatch = [];
  for (const k of Object.keys(applied)) {
    if (String(chk.conf[k]) !== String(applied[k])) mismatch.push(k);
  }
  if (mismatch.length) return { ok: false, code: 502, error: 'verify_failed:' + mismatch.join(','), conf: chk.conf };
  return { ok: true, changed: applied, conf: chk.conf };
}

let _paTried = false;
let _paMod = null;
function panelAuthModule() {
  if (_paTried) return _paMod;
  _paTried = true;
  try { _paMod = requireCjs(PANEL_AUTH_PATH); } catch { _paMod = null; }
  return _paMod;
}

let authCache = { exp: 0, val: null };
async function checkXiaomiAuth() {
  const now = Date.now();
  if (authCache.val && now < authCache.exp) return authCache.val;
  const pa = panelAuthModule();
  let v;
  if (!pa || typeof pa.checkAuth !== 'function') {
    v = { ok: true, placeholder: true, note: 'panel-auth.js not ready (placeholder pass)' };
  } else {
    try { v = await pa.checkAuth(); } catch (e) { v = { ok: false, needLogin: false, reason: 'network' }; }
  }
  const ttl = (v && v.ok) ? 45000 : 8000;
  authCache = { exp: now + ttl, val: v };
  return v;
}

async function readPanelDevices() {
  const pa = panelAuthModule();
  if (pa && typeof pa.getDevices === 'function') {
    try {
      const r = await pa.getDevices();
      if (r && r.ok && Array.isArray(r.devices)) {
        return {
          source: 'cloud', checkedAt: r.checkedAt || null,
          devices: r.devices.map((d) => ({
            did: d.did, model: d.model, name: d.name, isOnline: d.isOnline,
            localip: d.localip, mac: d.mac,
            type: d.type || (String(d.pid) === '6' ? 'ble' : 'wifi'),
          })),
        };
      }
    } catch { /* fall through */ }
  }
  try {
    const j = JSON.parse(fs.readFileSync(PANEL_TOKENS_FILE, 'utf8'));
    const devices = (j.devices || []).map((d) => ({
      did: d.did, model: d.model, name: d.name, isOnline: d.isOnline,
      localip: d.localip, mac: d.mac,
      type: String(d.pid) === '6' ? 'ble' : 'wifi',
    }));
    return { source: 'local-tokens', checkedAt: null, devices };
  } catch {
    return { source: 'none', devices: [], error: 'tokens_unreadable' };
  }
}

function parsePanelBody(raw) {
  const s = String(raw || '').trim();
  if (!s) return {};
  if (s.startsWith('{')) { try { return JSON.parse(s); } catch { return null; } }
  const o = {};
  try { for (const [k, v] of new URLSearchParams(s)) o[k] = v; } catch { return null; }
  return o;
}

// ---- merged device model (tokens/cloud x control matrix x gateway status) ----
const MATRIX_FILE = PANEL_CFG.matrixFile || 'G:/Downloads/ai/mi-humid/miio/device-control-matrix.json';
const MIIO_JS_PATH = PANEL_CFG.miioJs || 'G:/Downloads/ai/mi-humid/miio/miio.js';
const ONLINE_WINDOW_SEC = 300;
const BLE_LIVE = [
  { key: 'sensor', did: 'blt.3.1obj8cvf50000', mac: 'A4:C1:38:1A:C5:73', name: '温湿度计', model: 'miaomiaoce.sensor_ht.t2', seenField: 'sensor_last_seen', advField: 'sensor_adv' },
  { key: 'humidifier', did: 'blt.3.1r39hls54co03', mac: 'FF:FF:7B:02:1C:F2', name: 'AIVI 智能加湿器 JS03', model: 'szxzh.humidifier.js03', seenField: 'humi_last_seen', advField: 'humi_adv' },
];

let matrixCache = { mtimeMs: -1, data: { devices: [] } };
function loadMatrix() {
  try {
    const st = fs.statSync(MATRIX_FILE);
    if (st.mtimeMs !== matrixCache.mtimeMs) {
      matrixCache = { mtimeMs: st.mtimeMs, data: JSON.parse(fs.readFileSync(MATRIX_FILE, 'utf8')) };
    }
  } catch { /* keep cached / empty */ }
  return matrixCache.data;
}
function matrixMap() {
  const out = {};
  for (const d of (loadMatrix().devices || [])) out[String(d.did)] = d;
  return out;
}
function tokensJson() {
  try { return JSON.parse(fs.readFileSync(PANEL_TOKENS_FILE, 'utf8')); } catch { return null; }
}
function tokenForDid(did) {
  const j = tokensJson();
  const d = j && (j.devices || []).find((x) => String(x.did) === String(did));
  return d ? String(d.token || '') : '';
}
function macKey(s) { return String(s || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase(); }

function pickItem(it) {
  if (!it) return null;
  const o = { id: it.id, siid: it.siid, piid: it.piid, key: it.key, label: it.label, type: it.type, format: it.format, readable: it.readable !== false };
  if (it.unit !== undefined) o.unit = it.unit;
  if (it.range !== undefined) o.range = it.range;
  if (it.scale !== undefined) o.scale = it.scale;
  if (it.values !== undefined) o.values = it.values;
  if (it.access !== undefined) o.access = it.access;
  if (it.gattAccess !== undefined) o.gattAccess = it.gattAccess;
  if (it.setExample !== undefined) o.setExample = it.setExample;
  return o;
}

function buildDevices(base, status, detail) {
  const nowSec = Math.floor(Date.now() / 1000);
  const st = status || {};
  const mm = matrixMap();
  const out = [];
  const seenDid = new Set();
  const seenMac = new Set();

  const mk = (raw, fromMijia) => {
    const m = mm[String(raw.did)] || null;
    const link = (m && m.link) || (String(raw.model || '').startsWith('blt.') ? 'ble' : 'wifi');
    const d = {
      did: String(raw.did || ''),
      name: raw.name || (m && m.name) || raw.model || '',
      model: raw.model || (m && m.model) || '',
      link,
      type: fromMijia ? 'mijia' : 'ble-other',
      mac: raw.mac || (m && m.mac) || '',
      localip: raw.localip || (m && m.localip) || '',
      cloudOnline: raw.isOnline === true,
      online: raw.isOnline === true,
      onlineSource: 'cloud',
      lastSeen: null,
      readings: [],
    };
    if (detail) {
      d.writable = (m && m.writable || []).map(pickItem);
      d.readonly = (m && m.readonly || []).map(pickItem);
      d.recommended = (m && m.recommended) || [];
      d.actions = (m && m.actions) || [];
      d.control = m && m.control ? { path: m.control.path, canRead: !!m.control.canRead, canWrite: !!m.control.canWrite, tested: m.control.tested || '', onlineNote: m.control.onlineNote || '' } : null;
      d.displayNote = (m && m.displayNote) || '';
    }
    const live = BLE_LIVE.find((b) => String(b.did) === d.did || (d.mac && macKey(b.mac) === macKey(d.mac)));
    if (live && link === 'ble') {
      const seen = Number(st[live.seenField]);
      const adv = Number(st[live.advField]);
      const busy = Number(st.busy) === 1;
      const lastCmdTs = Number(st.last_cmd_ts) || 0;
      const recentCmd = lastCmdTs > 0 && (nowSec - lastCmdTs) <= ONLINE_WINDOW_SEC;
      let online = false; let src = 'unknown'; let lastSeen = null; let state = 'offline';
      if (Number.isFinite(seen) && seen > 0) {
        lastSeen = seen;
        if ((nowSec - seen) <= ONLINE_WINDOW_SEC) { online = true; src = 'last_seen'; state = 'online'; }
        else if (busy) { online = true; src = 'busy'; state = 'busy'; }
        else if (recentCmd) { online = true; src = 'recent-cmd'; state = 'busy'; }
        else { online = false; src = 'last_seen'; state = 'offline'; }
      } else if (Number.isFinite(adv)) {
        online = adv > 0; src = 'adv'; state = online ? 'online' : 'offline';
      } else if (busy || recentCmd) {
        online = true; src = busy ? 'busy' : 'recent-cmd'; state = 'busy';
      }
      d.online = online; d.onlineSource = 'ble-' + src; d.onlineState = state; d.lastSeen = lastSeen;
      if (live.key === 'sensor') {
        if (Number.isFinite(st.temp) && st.temp > -50) d.readings.push({ l: '温度', v: st.temp, u: '℃' });
        if (Number.isFinite(st.rh)) d.readings.push({ l: '湿度', v: st.rh, u: '%' });
        if (Number.isFinite(st.rssi)) d.readings.push({ l: 'RSSI', v: st.rssi, u: 'dBm' });
      } else if (live.key === 'humidifier') {
        if (Number.isFinite(st.cur) && st.cur >= 0) d.readings.push({ l: '档位 4.1', v: st.cur });
        if (Number.isFinite(st.level) && st.level >= 0) d.readings.push({ l: '喷雾 4.2', v: st.level, u: '%' });
        if (Number.isFinite(st.battery) && st.battery >= 0) d.readings.push({ l: '电量', v: st.battery, u: '%' });
      }
      if (Number.isFinite(st.rssi)) { const has = d.readings.some((r) => r.l === 'RSSI'); if (!has) d.readings.push({ l: 'RSSI', v: st.rssi, u: 'dBm' }); }
      d.readingValues = {};
      if (live.key === 'sensor') { if (Number.isFinite(st.temp) && st.temp > -50) d.readingValues['2.1'] = st.temp; if (Number.isFinite(st.rh)) d.readingValues['2.2'] = st.rh; }
      else if (live.key === 'humidifier') {
        const put = (id, v, min) => { if (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= (min === undefined ? -1000000 : min)) d.readingValues[id] = Number(v); };
        put('4.1', st.cur, 0); put('4.2', st.level, 0); put('4.3', st.targethum43, 0); put('4.4', st.light44, 0);
        put('4.5', st.timer45, 0); put('4.6', st.repeat46, 0); put('4.8', st.battery, 0); put('4.9', st.charging, 0); put('4.10', st.displayrh410, 0);
      }
    }
    if (!detail) d.typeLabel = d.type === 'mijia' ? ('米家' + (d.link === 'ble' ? ' · 蓝牙' : ' · WiFi')) : '其他蓝牙';
    return d;
  };

  for (const raw of (base && base.devices || [])) {
    const did = String(raw.did || '');
    if (seenDid.has(did)) continue;
    seenDid.add(did);
    if (raw.mac) seenMac.add(macKey(raw.mac));
    out.push(mk(raw, true));
  }
  for (const b of BLE_LIVE) {
    if (seenDid.has(b.did) || seenMac.has(macKey(b.mac))) continue;
    seenDid.add(b.did); seenMac.add(macKey(b.mac));
    out.push(mk({ did: b.did, mac: b.mac, name: b.name, model: b.model, isOnline: false }, false));
  }
  return out;
}

function forList(d) {
  return {
    did: d.did, name: d.name, model: d.model, link: d.link, type: d.type, typeLabel: d.typeLabel,
    mac: d.mac, localip: d.localip, online: !!d.online, onlineState: d.onlineState || (d.online ? 'online' : 'offline'), onlineSource: d.onlineSource || '',
    lastSeen: d.lastSeen || null, cloudOnline: !!d.cloudOnline, readings: d.readings || [],
    controlPath: d.control ? d.control.path : null,
    writableCount: (d.writable || []).length, readonlyCount: (d.readonly || []).length,
  };
}

function dspVal(k, v) {
  const blank = (k === 'temp') ? '—（未知）' : '—';
  if (v === undefined || v === null || v === '') return blank;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'unknown' || s === 'nan' || s === 'null' || s === 'none' || s === '-') return blank;
  }
  const n = Number(v);
  if (!Number.isFinite(n)) return blank;
  if (k === 'temp') { if (n === -99 || n === -99.0 || n < -50 || n > 80) return blank; }
  if (k === 'level') { if (n < 0) return blank; }
  if (k === 'cur') { if (n < 0) return blank; }
  if (k === 'rssi') { if (n === 0) return blank; }
  return String(v);
}
let miioTried = false;
let miioLib = null;
function miioLibGet() {
  if (!miioTried) { miioTried = true; try { miioLib = requireCjs(MIIO_JS_PATH); } catch { miioLib = null; } }
  return miioLib;
}
let miioChain = Promise.resolve();
function miioQueue(fn) {
  const p = miioChain.then(fn, fn);
  miioChain = p.then(() => undefined, () => undefined);
  return p;
}

async function miioRequest(did, method, params) {
  const lib = miioLibGet();
  if (!lib || !lib.MiioDevice) throw new Error('miio_module_not_available');
  const tk = tokensJson();
  const t = tk && (tk.devices || []).find((x) => String(x.did) === String(did));
  if (!t) throw new Error('no_token_for_device');
  if (!t.localip) throw new Error('no_localip');
  return await miioQueue(async () => {
    const dev = new lib.MiioDevice(t.localip, t.token, { timeoutMs: 3500 });
    try { return await dev.request(method, params); } finally { try { await dev.close(); } catch { /* ignore */ } }
  });
}

function itemById(dev, id) {
  const all = [...(dev.writable || []), ...(dev.readonly || [])];
  return all.find((x) => x.id === id) || null;
}

async function deviceValues(dev) {
  const out = { values: {}, errors: [], source: '' };
  if (!dev) return out;
  if (dev.link === 'ble') {
    out.source = 'gateway-status';
    if (dev.readingValues) out.values = dev.readingValues;
    return out;
  }
  if (!dev.control || dev.control.path !== 'local-miio' || !dev.control.canRead) { out.source = 'none'; return out; }
  const ids = [];
  for (const id of (dev.recommended || [])) {
    if (String(id).startsWith('a:')) continue;
    const it = itemById(dev, id);
    if (it && it.readable !== false) ids.push(id);
  }
  const limit = ids.slice(0, 12);
  if (!limit.length) { out.source = 'none'; return out; }
  out.source = 'miio';
  try {
    const params = limit.map((id) => { const parts = id.split('.'); return { did: Number(dev.did), siid: Number(parts[0]), piid: Number(parts[1]) }; });
    const r = await miioRequest(dev.did, 'get_properties', params);
    for (const x of (r.result || [])) {
      const id = x.siid + '.' + x.piid;
      if (x.code === 0) out.values[id] = x.value;
      else out.errors.push(id + ':code' + x.code);
    }
  } catch (e) { out.errors.push(String((e && e.message) || e)); }
  return out;
}

function coerceSet(it, raw) {
  if (it.type === 'bool') {
    if (raw === true || raw === 'true' || raw === 1 || raw === '1' || raw === 'on') return { ok: true, value: true };
    if (raw === false || raw === 'false' || raw === 0 || raw === '0' || raw === 'off') return { ok: true, value: false };
    return { ok: false, error: 'bad_bool' };
  }
  if (it.type === 'enum') {
    const n = Number(raw);
    if (!Number.isFinite(n)) return { ok: false, error: 'bad_enum' };
    if (it.values && !it.values.some((v) => Number(v.value) === n)) return { ok: false, error: 'enum_not_allowed' };
    return { ok: true, value: n };
  }
  if (it.type === 'number') {
    const n = Number(raw);
    if (!Number.isFinite(n)) return { ok: false, error: 'bad_number' };
    if (it.range) { if (n < it.range.min || n > it.range.max) return { ok: false, error: 'out_of_range' }; }
    return { ok: true, value: n };
  }
  return { ok: true, value: String(raw === undefined ? '' : raw) };
}

function fmtHms(tsSec) {
  const n = Number(tsSec);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
// 命令执行状态（daemon status：pending_cmd / cmd_attempts / cmd_next_retry_ts / bt_reset_ts / last_cmd*）
function cmdStateOf(st) {
  if (!st) return null;
  const hasPending = Object.prototype.hasOwnProperty.call(st, 'pending_cmd');
  const hasRetry = Object.prototype.hasOwnProperty.call(st, 'cmd_attempts') || Object.prototype.hasOwnProperty.call(st, 'cmd_next_retry_ts') || Object.prototype.hasOwnProperty.call(st, 'bt_reset_ts');
  if (!hasPending && !hasRetry) return null; // 旧 daemon 没有这些字段 → 不显示
  const pending = String(st.pending_cmd === undefined || st.pending_cmd === null ? '' : st.pending_cmd).trim();
  const attempts = Number(st.cmd_attempts);
  const nextRetry = Number(st.cmd_next_retry_ts);
  const btReset = Number(st.bt_reset_ts);
  const lastResult = st.last_cmd_result ? String(st.last_cmd_result) : '';
  const lastCmd = st.last_cmd ? String(st.last_cmd) : '';
  const obs = st.last_cmd_observed;
  const ts = Number(st.ts) || 0;
  const recentReset = (btReset > 0 && ts > 0 && (ts - btReset) <= 1800);
  const resetNote = recentReset ? ' · 已自动复位蓝牙芯片重试' : '';
  if (pending && pending !== 'none') {
    let txt = '⏳ 已下发 ' + pending + '，等待网关执行';
    const bits = [];
    if (Number.isFinite(attempts) && attempts > 0) bits.push('第 ' + attempts + ' 次尝试');
    if (Number.isFinite(nextRetry) && nextRetry > 0) bits.push('下次重试 ' + fmtHms(nextRetry));
    if (bits.length) txt += '（' + bits.join('，') + '）';
    txt += resetNote;
    return { kind: 'pending', text: txt };
  }
  if (lastResult === 'ok') {
    let txt = '✔ 已执行';
    if (lastCmd) txt += ' ' + lastCmd;
    if (obs !== undefined && obs !== '' && Number(obs) >= 0) txt += ' = ' + obs;
    if (Number.isFinite(attempts) && attempts > 1) txt += '（共 ' + attempts + ' 次尝试）';
    txt += resetNote;
    return { kind: 'ok', text: txt };
  }
  if (lastResult === 'fail') {
    let txt = '✘ 连接失败';
    if (lastCmd) txt += '（' + lastCmd + '）';
    if (Number.isFinite(attempts) && attempts > 0) txt += ' · 已重试 ' + attempts + ' 次';
    txt += resetNote;
    return { kind: 'fail', text: txt };
  }
  return null;
}

async function humidifierCmd(kind, value) {
  const n = Number(value);
  let line = '';
  if (kind === 'workmode') { if (!Number.isInteger(n) || n < 0 || n > 5) return { ok: false, error: 'bad_workmode' }; line = 'workmode=' + n; }
  else if (kind === 'level') { if (!Number.isInteger(n) || n < 1 || n > 100) return { ok: false, error: 'bad_level' }; line = 'level=' + n; }
  else if (kind === 'targethum') { if (!Number.isInteger(n) || n < 0 || n > 100) return { ok: false, error: 'bad_targethum' }; line = 'targethum=' + n; }
  else if (kind === 'timer') { if (!Number.isInteger(n) || n < 1 || n > 4095) return { ok: false, error: 'bad_timer_1_4095' }; line = 'timer=' + n; }
  else if (kind === 'repeat') { if (!Number.isInteger(n) || n < 0 || n > 255) return { ok: false, error: 'bad_repeat' }; line = 'repeat=' + n; }
  else return { ok: false, error: 'bad_kind' };
  const r = await telnetExec(["echo '" + line + "' > /var/run/humidctl.cmd"]);
  if (!r.ok) return { ok: false, error: 'gateway_' + r.error };
  await new Promise((res) => setTimeout(res, 1200));
  const st = await gwStatus();
  const s = (st.ok && st.status) || {};
  return { ok: true, pending: true, note: '已下发，等待网关执行（ok=true 仅表示命令已写入 cmd 文件，非执行成功）', sent: line, pending_cmd: s.pending_cmd, cmd_attempts: s.cmd_attempts, cmd_next_retry_ts: s.cmd_next_retry_ts, last_cmd: s.last_cmd, last_cmd_ts: s.last_cmd_ts, last_cmd_result: s.last_cmd_result, cur: s.cur, level: s.level, observed: s.last_cmd_observed };
}

let lastRefreshReqAt = 0;
function maybeRequestRefresh(status) {
  if (!status) return;
  const hasLr = Object.prototype.hasOwnProperty.call(status, 'last_read_ts');
  if (!hasLr) return; // daemon 还没提供该字段 → 跳过
  const lr = Number(status.last_read_ts);
  const nowSec = Math.floor(Date.now() / 1000);
  if (Number.isFinite(lr) && lr > 0 && (nowSec - lr) <= 300) return; // 读数足够新
  const nowMs = Date.now();
  if (nowMs - lastRefreshReqAt < 45000) return; // 冷却 45s
  const lc = Number(status.last_cmd_ts);
  if (Number.isFinite(lc) && lc > 0 && (nowSec - lc) < 30) return; // 刚有命令，别覆盖
  lastRefreshReqAt = nowMs;
  telnetExec(["echo 'refresh=1' > /var/run/humidctl.cmd"]).catch(() => {});
}

async function setDeviceProp(dev, id, raw) {
  const it = itemById(dev, id);
  if (!it) return { ok: false, error: 'unknown_prop' };
  const c = coerceSet(it, raw);
  if (!c.ok) return { ok: false, error: c.error };
  if (dev.link === 'ble') {
    if (id === '4.3') return { ok: false, error: 'prop_hidden_4_3_not_reliable' }; // 4.3 设备不上报也不可靠：页面已隐藏，写请求拒绝
    const map = { '4.1': 'workmode', '4.2': 'level', '4.5': 'timer', '4.6': 'repeat' };
    if (map[id]) return await humidifierCmd(map[id], c.value);
    return { ok: false, error: 'ble_prop_unsupported_here' };
  }
  if (!dev.control || dev.control.path !== 'local-miio') return { ok: false, error: 'no_control_channel' };
  const payload = { did: Number(dev.did), siid: it.siid, piid: it.piid, value: c.value };
  try {
    const r = await miioRequest(dev.did, 'set_properties', [payload]);
    const item = (r.result || [])[0] || {};
    if (item.code !== 0) return { ok: false, error: 'device_error_code_' + item.code };
    return { ok: true, id, value: c.value };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}

async function findMergedDevice(id) {
  const g = await gwStatus();
  const base = await readPanelDevices();
  const list = buildDevices(base, (g && g.ok && g.status) || {}, true);
  const key = String(id || '');
  const keyMac = macKey(key);
  const dev = list.find((d) => d.did === key || (keyMac && d.mac && macKey(d.mac) === keyMac)) || null;
  return { g, base, list, dev };
}

const PANEL_CSS = `
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;margin:8px 0 6px}
.tile2{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:13px 16px}
.tile2 .k{font-size:12px;color:var(--muted);letter-spacing:.3px}
.tile2 .v{font-size:30px;font-weight:750;letter-spacing:-.5px;margin-top:2px;line-height:1.15}
.tile2 .v .u{font-size:13px;font-weight:500;color:var(--dim);margin-left:3px}
.tile2.warn{border-color:rgba(255,193,77,.4)}
.panelbox{background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:16px 18px;margin-bottom:8px}
form.set{display:flex;flex-wrap:wrap;gap:12px 14px;align-items:flex-end}
form.set label.field{display:flex;flex-direction:column;gap:6px;font-size:12.5px;color:var(--muted)}
form.set label.field .u{color:var(--dim);font-size:11px}
.thgrid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.thcard{border:1px solid var(--line);border-radius:14px;padding:12px 14px;background:var(--card2)}
.thcard h4{margin:0 0 8px;font-size:12px;font-weight:600;color:var(--muted);letter-spacing:.4px}
.thcard label{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:13.5px;color:#cfd8ea;margin:6px 0}
.thcard input[type=number]{width:82px}
.swgrid{display:flex;flex-wrap:wrap;gap:12px;align-items:center}
.filters{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:2px 0 10px}
.filters select{min-width:150px}
.filters input[type=search]{flex:1 1 220px;min-width:160px}
.tblwrap{padding:4px 4px 6px;overflow-x:auto}
table.dev{width:100%;border-collapse:collapse;font-size:13.5px}
table.dev th{color:var(--muted);font-weight:500;font-size:12px;text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);white-space:nowrap}
table.dev td{padding:10px 10px;border-bottom:1px solid var(--line);vertical-align:middle}
table.dev tbody tr:last-child td{border-bottom:0}
table.dev tbody tr:hover{background:rgba(255,255,255,.035)}
table.dev td.r{color:#b9c5da}
table.dev td.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
table.dev a.devn{font-weight:600;color:#dbe6ff}
table.dev a.devn:hover{color:#fff;text-decoration:underline}
@media (max-width:720px){.thgrid{grid-template-columns:1fr}.tile2 .v{font-size:24px}}
`;

function panelPage(d) {
  const g = (d && d.g) || {};
  const gwDown = !(g && g.ok);
  const st = (g && g.ok && g.status) || {};
  const cf = (d && d.c && d.c.ok && d.c.conf) || {};
  const x = (d && d.x) || {};
  const devSec = (d && d.devices) || { devices: [] };
  const devs = Array.isArray(devSec.devices) ? devSec.devices : [];
  const initJson = JSON.stringify(devs).replace(/</g, '\\u003c');
  const nv = (v, dflt) => (v === undefined || v === null || v === '') ? String(dflt === undefined ? '' : dflt) : String(v);
  const gwErrTxt = String((g && g.error) || 'telnet 失败');
  const gwWarnMsg = (gwErrTxt === 'no_status' || gwErrTxt === 'gateway_no_status')
    ? ('⚠ 网关在线，但读不到状态文件（humidctl.status）—— humidctl 可能未运行或刚重启，读数显示「—」，控制暂不可用。')
    : ('⚠ 网关 ' + GW_HOST + ' 无法连接（离线 / 断电 / 换 IP）—— 状态为上次缓存，读数显示「—」；控制暂不可用。请检查网关电源 / 网络。');
  const tsTxt = st.ts ? new Date(Number(st.ts) * 1000).toLocaleString('zh-CN', { hour12: false }) : '';
  const warnNet = (x && x.ok === true) ? '' : '<div class="warnbox" id="warnnet">米家云端未登录/已过期（' + esc(String((x && (x.reason || x.note)) || 'no_session')) + '）—— 不影响本地控制：设备 token 存在即可在本地面板控制设备。 <a href="/iot_control/login">去登录 →</a></div>';

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>家居控制面板 · mi-humid</title><style>${CSS}${PANEL_CSS}</style></head><body><div class="page">
${topbar('iot')}
<h1>家居控制面板</h1>
<div class="meta">每 8 秒自动刷新 · <a href="/iot_control">刷新</a> · 数据来源：网关 humidctl + 米家设备清单 + 控制矩阵</div>
<div class="meta"><b>说明</b>：设备 token 存在 = 可控制本地设备（本地 tokens.json）；米家云端登录仅用于「在线状态更准 / 非本地设备」，未登录不影响面板。</div>
${warnNet}
<div class="warnbox" id="warngw"${gwDown ? '' : ' style="display:none"'}>${esc(gwWarnMsg)}</div>

<h2>网关实时状态</h2>
<div class="tiles">
  <div class="tile2"><div class="k">湿度</div><div class="v"><span id="v_rh">${esc(dspVal('rh', st.rh))}</span><span class="u">%</span></div></div>
  <div class="tile2"><div class="k">温度</div><div class="v"><span id="v_temp">${esc(dspVal('temp', st.temp))}</span><span class="u">℃</span></div></div>
  <div class="tile2"><div class="k">加湿档位 4.1</div><div class="v" id="v_cur">${esc(dspVal('cur', st.cur))}</div></div>
  <div class="tile2"><div class="k">插座 plug</div><div class="v" id="v_plug">${esc(nv(st.plug, '--'))}</div></div>
  <div class="tile2"><div class="k">信号 rssi</div><div class="v" id="v_rssi">${esc(dspVal('rssi', st.rssi))}</div></div>
  <div class="tile2"><div class="k">自动加湿 / 升温</div><div class="v" id="v_auto" style="font-size:18px">${esc(nv(st.auto_humidifier, '--'))} / ${esc(nv(st.auto_plug, '--'))}</div></div>
</div>
<div class="meta">更新于 <span id="v_ts">${esc(tsTxt || '--')}</span> · 广播 sensor_adv=<span id="v_sadv">${esc(nv(st.sensor_adv, '--'))}</span> humi_adv=<span id="v_hadv">${esc(nv(st.humi_adv, '--'))}</span></div>

<h2>阈值设置</h2>
<div class="card pad">
<form class="set" id="f_thr">
  <div class="thgrid" style="width:100%">
    <div class="thcard"><h4>湿度（%，回差 stepwise）</h4>
      <label>湿度低于 <input type="number" name="rh_low" id="i_rh_low" step="1" value="${esc(nv(cf.rh_low, 55))}"> % → 3档（强档）</label>
      <label>湿度达到 <input type="number" name="rh_high" id="i_rh_high" step="1" value="${esc(nv(cf.rh_high, 60))}"> % → 2档</label>
      <label>湿度达到 <input type="number" name="rh_stop" id="i_rh_stop" step="1" value="${esc(nv(cf.rh_stop, 63))}"> % → 停止加湿（关）</label>
    </div>
    <div class="thcard"><h4>温度（℃）</h4>
      <label>温度低于 <input type="number" name="temp_on" id="i_temp_on" step="1" value="${esc(nv(cf.temp_on, 22))}"> ℃ → 开插座（升温）</label>
      <label>温度高于 <input type="number" name="temp_off" id="i_temp_off" step="1" value="${esc(nv(cf.temp_off, 24))}"> ℃ → 关插座（停升温）</label>
    </div>
  </div>
  <div style="width:100%;display:flex;gap:12px;align-items:center;flex-wrap:wrap"><button type="submit">保存阈值</button><span class="msg" id="m_thr" style="margin:0"></span></div>
</form>
</div>
<div class="logi">回差 / stepwise：湿度 55/60/63 三档阈值（downHyst=2：cur&gt;2 且 rh&lt;57 不降），一次只调一档。自动加湿关闭时湿度阈值不生效；升温开关关闭时温度阈值不生效。</div>

<h2>功能开关</h2>
<form class="set swgrid" id="f_sw">
  <input type="hidden" name="auto_humidifier" value="0">
  <label class="switch"><input type="checkbox" name="auto_humidifier" id="c_auto_humidifier" value="1"${String(cf.auto_humidifier) === '1' ? ' checked' : ''}> 自动加湿 <em>auto_humidifier</em></label>
  <input type="hidden" name="auto_plug" value="0">
  <label class="switch"><input type="checkbox" name="auto_plug" id="c_auto_plug" value="1"${String(cf.auto_plug) === '1' ? ' checked' : ''}> 升温 <em>auto_plug</em></label>
  <button type="submit">保存开关</button>
  <span class="msg" id="m_sw" style="margin:0"></span>
</form>

<h2>设备 <span class="meta" style="margin:0;font-weight:400"><span id="devn">0</span> <span id="devsrc"></span></span></h2>
<div class="card pad" style="padding-top:12px">
<div class="filters">
  <select id="ftype">
    <option value="all">全部设备</option>
    <option value="mijia">米家设备</option>
    <option value="ble-other">其他蓝牙设备</option>
  </select>
  <label class="switch sm"><input type="checkbox" id="fonly"> 只看在线</label>
  <input type="search" id="fq" placeholder="搜索：名称 / 型号 / did / MAC">
</div>
<div class="tblwrap">
<table id="devtable" class="dev"><thead><tr><th>名称</th><th>类型</th><th>在线</th><th>型号</th><th>IP / MAC</th><th>主要读数</th></tr></thead><tbody id="devbody"></tbody></table>
</div>
<div class="logi">在线判定：BLE 设备 = 网关在 5 分钟内收到过它的广播（last_seen）/ 或正在连接中；WiFi 设备 = 云端 isOnline。点设备名进入详情页（可控制项 + 只读信息）。</div>
</div>

<footer>mi-humid 家居控制面板 · 数据源：网关 telnet（humidctl.status / humidctl.conf）+ 米家设备清单 + 控制矩阵 · <a href="/">主页</a> · <a href="/media">媒体库</a></footer>
<script>window.__DEVS__=${initJson};</script>
<script>
var $=function(i){return document.getElementById(i)};
function T(i,v){var e=$(i);if(e)e.textContent=(v===undefined||v===null||v==="")?"--":String(v)}
function esc(s){s=String(s===undefined||s===null?"":s);var o="";for(var i=0;i<s.length;i++){var c=s.charCodeAt(i);o+=(c===38)?"&amp;":(c===60)?"&lt;":(c===62)?"&gt;":(c===34)?"&quot;":(c===39)?"&#39;":s[i]}return o}
function D(k,v){var b=(k==="temp")?"—（未知）":"—";if(v===undefined||v===null||v==="")return b;if(typeof v==="string"){var s=v.trim().toLowerCase();if(s==="unknown"||s==="nan"||s==="null"||s==="none"||s==="-")return b}var n=Number(v);if(!isFinite(n))return b;if(k==="temp"&&(n===-99||n<-50||n>80))return b;if(k==="level"&&n<0)return b;if(k==="cur"&&n<0)return b;if(k==="rssi"&&n===0)return b;return String(v)}
var FK={type:"iot_f_type",only:"iot_f_only",q:"iot_f_q"};
function loadFilters(){try{var tf=localStorage.getItem(FK.type)||"all";if(tf!=="all"&&tf!=="mijia"&&tf!=="ble-other")tf="all";$("ftype").value=tf;$("fonly").checked=localStorage.getItem(FK.only)==="1";$("fq").value=localStorage.getItem(FK.q)||""}catch(e){}}
function saveFilters(){try{localStorage.setItem(FK.type,$("ftype").value);localStorage.setItem(FK.only,$("fonly").checked?"1":"0");localStorage.setItem(FK.q,$("fq").value)}catch(e){}}
function renderDevices(list){
  var tb=$("devbody");if(!tb)return;
  var html=[];
  for(var i=0;i<list.length;i++){
    var d=list[i];
    var rd=(d.readings||[]).map(function(r){return r.l+" "+r.v+(r.u||"")}).join(" · ");
    var href="/iot_control/device/"+encodeURIComponent(d.did);
    var stPill=d.onlineState==="busy"?'<span class="pill busy">连接中…</span>':(d.online?'<span class="pill ok">在线</span>':'<span class="pill off">离线</span>');
    var tyPill='<span class="pill '+(d.type==="mijia"?"mj":"ble")+'">'+esc(d.typeLabel||d.type)+'</span>';
    html.push('<tr data-online="'+(d.online?"1":"0")+'" data-type="'+esc(d.type)+'" data-search="'+esc((String(d.name||"")+" "+String(d.model||"")+" "+String(d.did||"")+" "+String(d.mac||"")).toLowerCase())+'">'
      +'<td><a class="devn" href="'+href+'">'+esc(d.name)+'</a></td>'
      +'<td>'+tyPill+'</td>'
      +'<td>'+stPill+'</td>'
      +'<td class="mono">'+esc(d.model)+'</td>'
      +'<td class="mono r">'+esc(d.localip||d.mac||"-")+'</td>'
      +'<td class="mono r">'+esc(rd)+'</td></tr>');
  }
  tb.innerHTML=html.join("");
  applyFilter();
}
function applyFilter(){
  var rows=document.querySelectorAll("#devbody tr");
  var q=($("fq").value||"").trim().toLowerCase();
  var type=$("ftype").value;
  var onlyOn=$("fonly").checked;
  var n=0;
  for(var i=0;i<rows.length;i++){
    var tr=rows[i];var ok=true;
    if(onlyOn&&tr.getAttribute("data-online")!=="1")ok=false;
    if(type!=="all"&&tr.getAttribute("data-type")!==type)ok=false;
    if(q&&tr.getAttribute("data-search").indexOf(q)<0)ok=false;
    tr.style.display=ok?"":"none";
    if(ok)n++;
  }
  T("devn",n+" / "+rows.length);
}
async function refresh(){
  try{
    var r=await fetch("/api/panel/status",{cache:"no-store"});
    var j=await r.json();
    var wg=$("warngw");
    if(!j||j.ok===false){if(wg){wg.style.display="";wg.textContent="⚠ 网关不可达（"+((j&&j.error)||"network")+"）—— 状态/控制暂不可用；显示上次数据。"}return;}
    if(wg)wg.style.display="none";
    var g=j.gateway||{};var c=j.conf||{};
    T("v_rh",D("rh",g.rh));T("v_temp",D("temp",g.temp));T("v_cur",D("cur",g.cur));T("v_plug",g.plug);T("v_rssi",D("rssi",g.rssi));
    T("v_auto",(g.auto_humidifier===undefined?"--":g.auto_humidifier)+" / "+(g.auto_plug===undefined?"--":g.auto_plug));
    T("v_sadv",g.sensor_adv);T("v_hadv",g.humi_adv);
    if(g.ts){try{T("v_ts",new Date(g.ts*1000).toLocaleString("zh-CN",{hour12:false}))}catch(e){}}
    if(c.rh_low!==undefined&&document.activeElement!==$("i_rh_low"))$("i_rh_low").value=c.rh_low;
    if(c.rh_high!==undefined&&document.activeElement!==$("i_rh_high"))$("i_rh_high").value=c.rh_high;
    if(c.rh_stop!==undefined&&document.activeElement!==$("i_rh_stop"))$("i_rh_stop").value=c.rh_stop;
    if(c.temp_on!==undefined&&document.activeElement!==$("i_temp_on"))$("i_temp_on").value=c.temp_on;
    if(c.temp_off!==undefined&&document.activeElement!==$("i_temp_off"))$("i_temp_off").value=c.temp_off;
    if(document.activeElement!==$("c_auto_humidifier"))$("c_auto_humidifier").checked=(String(c.auto_humidifier)==="1");
    if(document.activeElement!==$("c_auto_plug"))$("c_auto_plug").checked=(String(c.auto_plug)==="1");
    var ds=j.devices||{};
    if(Array.isArray(ds.devices)){renderDevices(ds.devices);T("devsrc","（来源: "+(ds.source||"?")+"）")}
    var w=$("warnnet");if(w){var x=j.xiaomi||{};w.style.display=(x.ok===true)?"none":"block"}
  }catch(e){}
}
async function post(u,body,tid){
  var m=tid?$(tid):null;
  if(m){m.className="msg";m.textContent="保存中…"}
  try{
    var r=await fetch(u,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:body});
    var j=await r.json();
    if(j&&j.ok){if(m){m.className="msg ok";m.textContent="已保存: "+JSON.stringify(j.changed||j.sent||{})}refresh()}
    else{if(m){m.className="msg err";m.textContent="失败: "+((j&&j.error)||r.status)}}
  }catch(e){if(m){m.className="msg err";m.textContent="失败: "+e}}
}
function bind(id,tid){var f=$(id);if(!f)return;f.addEventListener("submit",function(ev){ev.preventDefault();post("/api/panel/config",new URLSearchParams(new FormData(f)).toString(),tid)})}
loadFilters();
renderDevices(window.__DEVS__||[]);
bind("f_thr","m_thr");bind("f_sw","m_sw");
$("ftype").addEventListener("change",function(){saveFilters();applyFilter()});
$("fonly").addEventListener("change",function(){saveFilters();applyFilter()});
$("fq").addEventListener("input",function(){saveFilters();applyFilter()});
refresh();setInterval(refresh,8000);
</script>
</div></body></html>`;
}

function loginPage(login, err) {
  const lu = (login && login.loginUrl) ? String(login.loginUrl) : '';
  const qr = (login && login.qrUrl) ? String(login.qrUrl) : '';
  const lid = (login && login.loginId) ? String(login.loginId) : '';
  const exp = (login && login.expiresAt) ? String(login.expiresAt) : '';
  let body;
  if (lu || qr) {
    body = '<h2 style="margin-top:0">米家账号登录</h2>'
      + '<p class="meta">登录链接' + (exp ? '（有效期至 ' + esc(exp) + '）' : '') + '：</p>'
      + '<p><a class="btn" href="' + esc(lu) + '" target="_blank" rel="noreferrer">打开米家登录链接</a></p>'
      + (qr ? '<p><img src="' + esc(qr) + '" alt="qr" style="max-width:220px;border-radius:12px"></p>' : '')
      + '<div class="msg" id="m">等待登录…（本页每 2 秒检查一次）</div>'
      + '<p class="meta" style="margin-top:14px"><a href="/iot_control">← 返回面板</a></p>'
      + '<script>var lid=' + JSON.stringify(lid) + ';'
      + 'if(lid){var t=setInterval(async function(){try{var r=await fetch("/api/panel/auth/login/status?id="+encodeURIComponent(lid),{cache:"no-store"});var j=await r.json();'
      + 'if(j&&j.state==="ok"){clearInterval(t);document.getElementById("m").className="msg ok";document.getElementById("m").textContent="登录成功，正在返回面板…";location.href="/iot_control";}'
      + 'else if(j&&(j.state==="expired"||j.state==="error")){clearInterval(t);document.getElementById("m").className="msg err";document.getElementById("m").textContent="登录失效或出错: "+(j.reason||j.state);}'
      + '}catch(e){}},2000);}</script>';
  } else {
    body = '<h2 style="margin-top:0">米家账号登录</h2>'
      + '<p>登录不可用：' + esc(err || 'panel-auth 尚未就绪（占位页）') + '</p>'
      + '<p class="meta">登录能力由 <code>mi-humid/miio/panel-auth.js</code> 提供（待接入）。返回 <a href="/iot_control">家居控制面板</a>。</p>';
  }
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>米家登录 · mi-humid</title><style>' + CSS + '</style></head><body><div class="page">'
    + topbar('iot')
    + '<div class="card pad" style="max-width:560px;margin:28px auto 0">' + body + '</div>'
    + '</div></body></html>';
}

function deviceDetailPage(dev, vals, st) {
  const stx = st || {};
  const gwDown = (stx.ts === undefined);
  const vmap = (vals && vals.values) || {};
  const rec = Array.isArray(dev.recommended) ? dev.recommended : [];
  const all = [...(dev.writable || []), ...(dev.readonly || [])];
  const byId = {};
  for (const it of all) if (!byId[it.id]) byId[it.id] = it;
  const writableIds = new Set((dev.writable || []).map((x) => x.id));
  const canCtl = dev.link === 'ble' ? true : !!(dev.control && dev.control.path === 'local-miio' && dev.control.canWrite);
  // 4.3 目标湿度：设备不上报（targethum43 长期未读到）/写完也无法读回确认 → 不在页面暴露（隐藏），后端拒绝
  const bleCtrl = { '4.1': 1, '4.2': 1, '4.5': 1, '4.6': 1 };
  const hideIds = (dev.link === 'ble') ? { '4.3': 1 } : {};
  const isCtl = (it) => canCtl && writableIds.has(it.id) && (dev.link !== 'ble' || bleCtrl[it.id]);
  const fmt = (v) => (v === undefined || v === null || v === '') ? '—' : String(v);

  const effRange = (it) => (it.id === '4.5' ? { min: 1, max: 4095, step: 1 } : (it.range || {}));
  const widget = (it, cur) => {
    let input = '';
    let curNote = '';
    if (it.type === 'enum') {
      const vv = (it.values || []).find((v) => String(v.value) === String(cur));
      curNote = (cur === undefined || cur === null) ? '当前 —' : ('当前 ' + cur + (vv ? '（' + vv.label + '）' : ''));
    } else if (it.type === 'number') {
      if (it.id === '4.5' && Number(cur) === 65535) curNote = '当前 未设置（默认）';
      else curNote = (cur === undefined || cur === null || cur === '') ? '当前 —' : ('当前 ' + cur + (it.unit || ''));
    } else if (it.type === 'bool') {
      curNote = (cur === undefined || cur === null) ? '当前 —' : ('当前 ' + ((cur === true || cur === 1 || cur === '1' || cur === 'true') ? '开' : '关'));
    }
    if (it.type === 'bool') {
      const on = (cur === true || cur === 1 || cur === '1' || cur === 'true');
      input = '<select class="cin" data-id="' + esc(it.id) + '" data-type="bool"><option value="true"' + (on ? ' selected' : '') + '>开</option><option value="false"' + (!on ? ' selected' : '') + '>关</option></select>';
    } else if (it.type === 'enum') {
      const opts = (it.values || []).map((x) => '<option value="' + esc(x.value) + '"' + (String(cur) === String(x.value) ? ' selected' : '') + '>' + esc(String(x.value) + ' · ' + x.label) + '</option>').join('');
      input = '<select class="cin" data-id="' + esc(it.id) + '" data-type="enum">' + opts + '</select>';
    } else if (it.type === 'number') {
      const r = effRange(it);
      const initVal = (it.id === '4.5' && Number(cur) === 65535) ? '' : (cur === undefined ? '' : cur);
      input = '<input class="cin" type="number" data-id="' + esc(it.id) + '" data-type="number"'
        + (r.min !== undefined ? ' min="' + esc(r.min) + '"' : '') + (r.max !== undefined ? ' max="' + esc(r.max) + '"' : '')
        + ' step="' + esc(r.step !== undefined ? r.step : 1) + '" value="' + esc(initVal) + '"'
        + (it.id === '4.5' ? ' placeholder="1~4095"' : '') + '>'
        + (it.unit ? ' <span class="u">' + esc(it.unit) + '</span>' : '');
    } else {
      input = '<input class="cin" type="text" data-id="' + esc(it.id) + '" data-type="' + esc(it.type) + '" value="' + esc(cur === undefined ? '' : cur) + '">';
    }
    return '<div class="ctl"><div class="cl"><b>' + esc(it.label || it.key || it.id) + '</b> <span class="mk">' + esc(it.id) + '</span>'
      + (curNote ? ' <span class="mk" style="color:#7fb2ff">' + esc(curNote) + '</span>' : '')
      + ((it.range || it.id === '4.5') ? ' <span class="mk">' + esc(effRange(it).min + '~' + effRange(it).max + (it.unit ? ' ' + it.unit : '')) + '</span>' : '')
      + (it.id === '4.5' ? ' <span class="mk">原始值 · 65535=未设置/出厂默认 · 清空需在米家 App</span>' : '')
      + '</div><div class="cr">' + input + ' <button type="button" class="setbtn" data-id="' + esc(it.id) + '">设置</button></div></div>';
  };

  const ctlHtml = [];
  const readHtml = [];
  const doneIds = {};
  for (const id of rec) {
    if (String(id).startsWith('a:')) continue;
    if (hideIds[id]) { doneIds[id] = 1; continue; }
    const it = byId[id];
    if (!it || doneIds[id]) continue;
    doneIds[id] = 1;
    if (isCtl(it)) ctlHtml.push(widget(it, vmap[id]));
    else {
      const hasV = (vmap[id] !== undefined && vmap[id] !== null && vmap[id] !== '');
      let rvTxt = hasV ? (fmt(vmap[id]) + (it.unit ? ' ' + it.unit : '')) : (dev.link === 'ble' ? '—（需连接后读取）' : '—');
      if (hasV && it.id === '4.9' && String(vmap[id]) === '2') rvTxt = '2（充电中）';
      readHtml.push('<div class="rd"><span class="rl">' + esc(it.label || it.id) + '</span><span class="rv">' + esc(rvTxt) + '</span><span class="mk">' + esc(it.id) + '</span></div>');
    }
  }
  const extraCtl = [];
  for (const it of (dev.writable || [])) {
    if (hideIds[it.id] || doneIds[it.id] || !isCtl(it)) continue;
    doneIds[it.id] = 1;
    extraCtl.push(widget(it, vmap[it.id]));
  }

  const valsMeta = (vals && vals.source) ? ('值来源: ' + vals.source) : '';
  const errs = (vals && vals.errors && vals.errors.length) ? '<div class="warnbox">读取部分属性失败：' + esc(vals.errors.join(', ')) + '</div>' : '';
  let ctlNote = canCtl ? '' : '<div class="warnbox">该设备在本页面暂不支持控制（control.path ' + esc(dev.control ? dev.control.path : '无控制矩阵') + '）。</div>';
  if (/humidifier/i.test(String(dev.model || ''))) ctlNote += '<div class="warnbox">提示：若 auto_humidifier=1，下一轮自动逻辑可能按阈值把档位（4.1）改回；喷雾大小/定时/重复等手动设置不受阈值影响。</div>';
  const cs = (dev.link === 'ble') ? cmdStateOf(stx) : null;
  const didJson = JSON.stringify(dev.did || '').replace(/</g, '\\u003c');

  const cli = `
document.querySelectorAll('.setbtn').forEach(function(b){
  b.addEventListener('click', async function(){
    var id = b.getAttribute('data-id');
    var el = document.querySelector('.cin[data-id="' + id + '"]');
    if (!el) return;
    var val = el.value;
    var m = document.getElementById('m_dev');
    m.className = 'msg'; m.textContent = '设置 ' + id + ' = ' + val + ' …';
    try {
      var r = await fetch('/api/panel/device/set', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ did: DID, id: id, value: val }) });
      var j = await r.json();
      if (j && j.ok) {
        m.className = 'msg ok';
        m.textContent = '已发送 ' + id + ' = ' + JSON.stringify(j.value === undefined ? j.sent : j.value) + '，2 秒后刷新…';
        setTimeout(function(){ location.reload(); }, 2000);
      } else {
        m.className = 'msg err';
        m.textContent = '失败: ' + ((j && j.error) || r.status);
      }
    } catch (e) { m.className = 'msg err'; m.textContent = '失败: ' + e; }
  });
});
function setCmdState(a){
  var e = document.getElementById('cmdstate');
  if (!e) return;
  if (!a) { e.style.display = 'none'; return; }
  e.style.display = '';
  e.className = 'cmdstate ' + a.kind;
  e.textContent = a.text;
}
setInterval(async function(){
  try {
    var r = await fetch('/api/panel/status', { cache: 'no-store' });
    var j = await r.json();
    if (j && j.ok && typeof j.cmdState !== 'undefined') setCmdState(j.cmdState);
  } catch (e) {}
}, 3000);
`;

  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>' + esc(dev.name || dev.did) + ' · 设备详情</title><style>' + CSS + PANEL_CSS
    + '.devhead{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-start;justify-content:space-between;margin:14px 0 6px}'
    + '.devhead h1{margin:0 0 6px}'
    + '.ctl{display:flex;flex-wrap:wrap;gap:10px;justify-content:space-between;align-items:center;padding:12px 4px;border-bottom:1px solid var(--line)}'
    + '.ctl:last-child{border-bottom:0}.cl{font-size:14px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}'
    + '.cr{display:flex;gap:8px;align-items:center;flex-wrap:wrap}'
    + '.cin{padding:8px 10px;border-radius:10px;border:1px solid #263041;background:#0e1522;color:var(--txt);font-size:14px;max-width:260px}'
    + '.mk{color:var(--dim);font-size:11.5px;font-family:ui-monospace,monospace}'
    + '.setbtn{padding:8px 14px;border-radius:10px;border:0;background:linear-gradient(135deg,#5b8cff,#3b6fe0);color:#fff;font-weight:600;cursor:pointer}'
    + '.rd{display:flex;gap:12px;padding:10px 4px;border-bottom:1px solid var(--line);font-size:14px;align-items:center}'
    + '.rd:last-child{border-bottom:0}.rl{flex:1 1 auto;color:#cbd5ea}.rv{color:var(--txt);font-weight:600}'
    + '.inf td{border-bottom:1px solid var(--line);padding:8px 10px;font-size:13px}.inf tr:last-child td{border-bottom:0}'
    + '.inf td:first-child{color:var(--muted);white-space:nowrap;padding-right:16px}'
    + '.cmdstate{padding:10px 12px;border-radius:12px;margin-bottom:10px;font-size:13px;border:1px solid var(--line);background:var(--card2);line-height:1.5;word-break:break-word}'
    + '.cmdstate.pending{color:#ffd47a;border-color:rgba(255,193,77,.4);background:rgba(255,193,77,.08)}'
    + '.cmdstate.ok{color:#8bffcf;border-color:rgba(61,220,151,.38);background:rgba(61,220,151,.1)}'
    + '.cmdstate.fail{color:#ff8f8f;border-color:rgba(255,107,107,.4);background:rgba(255,107,107,.08)}'
    + '</style></head><body><div class="page">'
    + topbar('iot')
    + (gwDown ? '<div class="warnbox">⚠ 网关 ' + esc(GW_HOST) + ' 状态不可用（无法连接，或 humidctl 未运行 / 刚重启）—— 读数显示「—」，控制暂不可用。</div>' : '')
    + '<div class="devhead"><div><h1>' + esc(dev.name || dev.did) + '</h1>'
    + '<div class="pills"><span class="pill ' + (dev.type === 'mijia' ? 'mj' : 'ble') + '">' + esc(dev.type === 'mijia' ? '米家设备' : '其他蓝牙设备') + '</span>'
    + '<span class="pill ' + (dev.link === 'ble' ? 'ble' : 'mj') + '">' + esc(dev.link === 'ble' ? '蓝牙 BLE' : 'WiFi') + '</span>'
    + '<span class="pill ' + (dev.onlineState === 'busy' ? 'busy' : (dev.online ? 'ok' : 'off')) + '">' + (dev.onlineState === 'busy' ? '连接中…' : (dev.online ? '在线' : '离线')) + '</span>'
    + '<span class="mk">' + esc(dev.did || '') + '</span></div></div>'
    + '<div><a class="btn ghost" href="/iot_control">← 返回控制面板</a></div></div>'
    + ctlNote + errs
    + '<div class="card pad" style="margin-top:8px"><table class="inf"><tbody>'
    + '<tr><td><b>型号</b></td><td>' + esc(dev.model || '') + '</td></tr>'
    + '<tr><td><b>MAC</b></td><td class="mono">' + esc(dev.mac || '-') + '</td></tr>'
    + '<tr><td><b>IP</b></td><td class="mono">' + esc(dev.localip || '-') + '</td></tr>'
    + '<tr><td><b>控制通道</b></td><td>' + esc(dev.control ? dev.control.path : '-') + ' · ' + (canCtl ? '可写' : '只读/不支持') + '</td></tr>'
    + '<tr><td><b>在线判定</b></td><td>' + esc(dev.onlineSource || '-') + '</td></tr>'
    + (dev.lastSeen ? '<tr><td><b>最近广播</b></td><td>' + esc(new Date(dev.lastSeen * 1000).toLocaleString('zh-CN', { hour12: false })) + '</td></tr>' : '')
    + '</tbody></table></div>'
    + '<div class="meta" style="margin-top:12px">' + esc(valsMeta) + '</div>'
    + '<h2>可控制项</h2>'
    + '<div class="card pad">'
    + ((dev.link === 'ble') ? '<div id="cmdstate" class="cmdstate' + (cs ? ' ' + cs.kind : '') + '"' + (cs ? '' : ' style="display:none"') + '>' + esc(cs ? cs.text : '') + '</div>' : '')
    + (ctlHtml.length ? ctlHtml.join('') : '<div class="meta">无（只读设备或不支持控制）</div>')
    + (extraCtl.length ? '<details style="margin-top:8px"><summary class="meta" style="cursor:pointer">更多可写项（' + extraCtl.length + '）</summary>' + extraCtl.join('') + '</details>' : '')
    + '</div>'
    + '<div class="msg" id="m_dev"></div>'
    + '<h2>只读信息</h2>'
    + '<div class="card pad">' + (readHtml.length ? readHtml.join('') : '<div class="meta">暂无读数</div>') + '</div>'
    + ((dev.displayNote ? String(dev.displayNote).replace(/\s*\/\s*目标湿度\s*4\.3\s*/g, ' / ') : '') ? '<div class="logi">' + esc(String(dev.displayNote).replace(/\s*\/\s*目标湿度\s*4\.3\s*/g, ' / ')) + '</div>' : '')
    + '<script>var DID=' + didJson + ';</script>'
    + '<script>' + cli + '</script>'
    + '</div></body></html>';
}

function deviceNotFoundPage(id) {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>设备不存在</title><style>' + CSS + '</style></head><body>'
    + '<h1>设备不存在</h1><div class="meta">' + esc(id) + '</div>'
    + '<p><a href="/iot_control">← 返回控制面板</a></p></body></html>';
}

function loadToken() {
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch { return ''; }
}
let DL_TOKEN = loadToken();

function ipOf(req) {
  const a = String(req.socket?.remoteAddress || '');
  return a.replace(/^::ffff:/, '');
}
function isPrivateIp(ip) {
  if (!ip) return false;
  if (ip === '::1' || ip === '127.0.0.1') return true;
  if (/^127\./.test(ip)) return true;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  return false;
}
function hasProxyHeaders(req) {
  return Boolean(req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'] || req.headers['x-real-ip']);
}
function clientIp(req) {
  const fwd = req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || ipOf(req);
}
function cookieToken(req) {
  const raw = req.headers.cookie || '';
  const m = raw.match(/(?:^|;\s*)dlk=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}
function tokenFrom(req, urlObj) {
  const q = urlObj.searchParams.get('k') || '';
  const h = String(req.headers['x-dl-token'] || '');
  const c = cookieToken(req);
  return q || h || c;
}

const AUTH_FAILS = new Map();   // ip -> { count, first }
const AUTH_BLOCK = new Map();   // ip -> until(ms)
const POST_HITS = new Map();    // ip -> [timestamps]
const FAIL_WINDOW_MS = 5 * 60 * 1000;
const FAIL_LIMIT = 10;
const POST_WINDOW_MS = 60 * 1000;
const POST_LIMIT = 3;

function plainPage(status, msg) {
  // Deliberately contains no listing, no file names, no token hints.
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${status}</title>
<style>body{margin:0;padding:40px 20px;background:#0f1115;color:#e6e8ee;font:15px/1.6 system-ui}
h1{font-size:18px;margin:0 0 8px}p{color:#8b93a7;font-size:13px}</style></head>
<body><h1>${status}</h1><p>${msg}</p></body></html>`;
}
function sendPlain(req, res, status, msg, extraHeaders) {
  const buf = Buffer.from(plainPage(status, msg), 'utf8');
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(req.method === 'HEAD' ? undefined : buf);
}

// Returns true when the request may proceed.
function allowRequest(req, res, urlObj, method, pathOnly) {
  const ip = clientIp(req);
  const priv = isPrivateIp(ipOf(req)) && !hasProxyHeaders(req);
  if (priv) return true;                       // LAN / loopback: unchanged behaviour
  if (!DL_TOKEN) { sendPlain(req, res, 503, 'Access control is not configured.'); return false; }

  const blockedUntil = AUTH_BLOCK.get(ip) || 0;
  if (Date.now() < blockedUntil) {
    sendPlain(req, res, 403, 'Temporarily blocked.');
    return false;
  }

  const token = tokenFrom(req, urlObj);
  if (token !== DL_TOKEN) {
    const rec = AUTH_FAILS.get(ip) || { count: 0, first: Date.now() };
    if (Date.now() - rec.first > FAIL_WINDOW_MS) { rec.count = 0; rec.first = Date.now(); }
    rec.count += 1;
    AUTH_FAILS.set(ip, rec);
    if (rec.count >= FAIL_LIMIT) AUTH_BLOCK.set(ip, Date.now() + FAIL_WINDOW_MS);
    sendPlain(req, res, 401, 'A valid access token is required.');
    return false;
  }
  AUTH_FAILS.delete(ip);

  // POST /dl rate limit (public sources only)
  if (method === 'POST' && pathOnly === '/dl') {
    const now = Date.now();
    const arr = (POST_HITS.get(ip) || []).filter(t => now - t < POST_WINDOW_MS);
    if (arr.length >= POST_LIMIT) {
      POST_HITS.set(ip, arr);
      sendPlain(req, res, 429, 'Too many submissions, retry later.', { 'Retry-After': '60' });
      return false;
    }
    arr.push(now);
    POST_HITS.set(ip, arr);
  }

  if (!cookieToken(req)) {
    res.setHeader('Set-Cookie', `dlk=${encodeURIComponent(DL_TOKEN)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`);
  }
  return true;
}

const server = http.createServer((req, res) => {
  const method = req.method || 'GET';
  const urlPath = req.url || '/';
  const started = Date.now();
  let sent = 0;
  const finish = (status) => log(`${method} ${urlPath.split('?')[0]} ${status} bytes=${sent} ms=${Date.now() - started}`);
  const send = (status, type, body, extra = {}) => {
    const buf = Buffer.from(body, 'utf8');
    sent = buf.length;
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-cache', ...extra });
    res.end(method === 'HEAD' ? undefined : buf);
    finish(status);
  };

  let urlObj;
  try { urlObj = new URL(urlPath, 'http://localhost'); } catch { urlObj = new URL('http://localhost/'); }
  const gatePath = urlPath.split('?')[0] || '/';
  if (!allowRequest(req, res, urlObj, method, gatePath)) { finish(401); return; }
  const isFormPost = method === 'POST' && (req.url || '').split('?')[0] === '/dl';
  const isPanelPost = method === 'POST' && (req.url || '').split('?')[0].startsWith('/api/panel/');
  if (method !== 'GET' && method !== 'HEAD' && !isFormPost && !isPanelPost) {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('405 Method Not Allowed\n');
    return finish(405);
  }

  const hostHeader = (req.headers.host || `127.0.0.1:${PORT}`).replace(/[^A-Za-z0-9\.\-:\[\]]/g, '');
  const pathOnly = decodeURI(urlPath.split('?')[0] || '/');
  if (isFormPost) {
    readForm(req).then((resBody) => {
      if (resBody.tooLarge) {
        res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('413 表单过大（上限 8KB）\n');
        return finish(413);
      }
      const params = new URLSearchParams(resBody.raw || '');
      const rawUrl = (params.get('url') || '').trim();
      const only1080 = params.get('only1080') === '1';
      const reply = (status, msg) => {
        const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
          + `<body style="background:#0f1115;color:#e6e8ee;font:15px/1.6 system-ui;padding:24px">`
          + `<h1 style="font-size:18px">${status} ${esc(msg)}</h1>`
          + `<p><a style="color:#7fb2ff" href="/dl">← 返回下载面板</a></p></body>`;
        const buf = Buffer.from(body, 'utf8');
        sent = buf.length;
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length });
        res.end(buf);
        finish(status);
      };
      if (rawUrl.length === 0) return reply(400, '缺少 url');
      if (rawUrl.length > 8192) return reply(400, 'URL 过长（上限 8192）');
      if (/^magnet:\?/i.test(rawUrl)) {
        if (rawUrl.length > MAG_MAX_LEN) return reply(400, '磁力链接过长（上限 4096）');
        const mag = parseMagnet(rawUrl);
        if (!mag) return reply(400, '磁力链接无效（需要 xt=urn:btih: 的 40 位 hex 或 32 位 base32）');
        const mtarget = path.join(ROOT, mag.name + '.mp4');
        if (fs.existsSync(mtarget)) return reply(409, '已存在 ' + mag.name + '.mp4');
        const mid = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
        const mjob = {
          id: mid, kind: 'magnet', url: rawUrl, host: 'magnet', out: mag.name,
          infohash: mag.infohash, stage: 'queued', state: 'queued',
          queuedAt: Date.now(), startedAt: null, endedAt: null, exitCode: null, bytes: 0,
          log: path.join(DL_LOG_DIR, `dl_${mid}.log`),
        };
        enqueueJob(mjob);
        log(`dl_enqueue ${mid} magnet ${mag.infohash.slice(0, 12)} out=${mag.name}`);
        res.writeHead(302, { Location: `/dl/${encodeURIComponent(mid)}` });
        res.end();
        return finish(302);
      }
      let parsed;
      try { parsed = new URL(rawUrl); } catch { return reply(400, 'URL 无法解析'); }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return reply(400, '只接受 http/https');
      if (isPrivateHost(parsed.hostname)) return reply(400, '拒绝内网/回环地址');
      const name = safeNameFromUrl(rawUrl);
      const target = path.join(ROOT, name + '.mp4');
      if (fs.existsSync(target)) return reply(409, `已存在 ${name}.mp4`);
      const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
      const job = {
        id, kind: 'http', url: rawUrl, host: parsed.hostname, out: name, only1080,
        state: 'queued', queuedAt: Date.now(), startedAt: null, endedAt: null,
        exitCode: null, bytes: 0, log: path.join(DL_LOG_DIR, `dl_${id}.log`),
      };
      enqueueJob(job);
      log(`dl_enqueue ${id} host=${parsed.hostname} out=${name}`);
      res.writeHead(302, { Location: `/dl/${encodeURIComponent(id)}` });
      res.end();
      finish(302);
    }).catch(() => { res.writeHead(400).end('bad request\n'); finish(400); });
    return;
  }

  if (pathOnly === '/api/panel/device') {
    (async () => {
      const id = urlObj.searchParams.get('id') || '';
      const r = await findMergedDevice(id);
      if (!r.dev) return send(404, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'device_not_found' }));
      const vals = await deviceValues(r.dev);
      return send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, device: r.dev, values: vals.values, valuesMeta: { source: vals.source, errors: vals.errors }, cmdState: cmdStateOf((r.g && r.g.ok && r.g.status) || {}) }));
    })().catch((e) => send(500, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: String((e && e.message) || e) })));
    return;
  }
  if (pathOnly.startsWith('/iot_control/device/')) {
    (async () => {
      let id = pathOnly.slice('/iot_control/device/'.length);
      try { id = decodeURIComponent(id); } catch { /* keep */ }
      const r = await findMergedDevice(id);
      if (!r.dev) return send(404, 'text/html; charset=utf-8', deviceNotFoundPage(id));
      if (/humidifier/i.test(String(r.dev.model || '')) && r.g && r.g.ok) maybeRequestRefresh(r.g.status);
      const vals = await deviceValues(r.dev);
      return send(200, 'text/html; charset=utf-8', deviceDetailPage(r.dev, vals, (r.g && r.g.ok && r.g.status) || {}));
    })().catch((e) => send(500, 'text/html; charset=utf-8', '<pre>' + esc(String((e && e.message) || e)) + '</pre>'));
    return;
  }
  if (pathOnly === '/api/panel/status') {
    Promise.all([gwStatus(), gwConf(), checkXiaomiAuth(), readPanelDevices()]).then((arr) => {
      const g = arr[0], c = arr[1], x = arr[2], base = arr[3];
      if (!g.ok) { const ge = String(g.error || 'unreachable'); return send(502, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: (ge.startsWith('gateway_') ? ge : 'gateway_' + ge) })); }
      const list = buildDevices(base, g.status || {}, false).map(forList);
      return send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, now: Date.now(), gateway: g.status, cmdState: cmdStateOf(g.status || {}), conf: c.ok ? c.conf : null, gatewayConfError: c.ok ? undefined : c.error, xiaomi: x, devices: { source: base.source, checkedAt: base.checkedAt || null, devices: list } }));
    }).catch((e) => send(500, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: String((e && e.message) || e) })));
    return;
  }
  if (pathOnly === '/api/panel/auth') {
    checkXiaomiAuth().then((x) => send(200, 'application/json; charset=utf-8', JSON.stringify(x)))
      .catch(() => send(500, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'auth_check_failed' })));
    return;
  }
  if (pathOnly === '/api/panel/devices') {
    readPanelDevices().then((d) => send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, ...d })))
      .catch(() => send(500, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'devices_failed' })));
    return;
  }
  if (pathOnly === '/api/panel/auth/login/status') {
    const lid = urlObj.searchParams.get('id') || '';
    const pa = panelAuthModule();
    if (!pa || typeof pa.getLoginStatus !== 'function') return send(503, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'panel-auth_not_ready' }));
    Promise.resolve().then(() => pa.getLoginStatus(lid)).then((r) => send(200, 'application/json; charset=utf-8', JSON.stringify(r)))
      .catch((e) => send(500, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: String((e && e.message) || e) })));
    return;
  }
  if (pathOnly === '/panel/login') {
    res.writeHead(302, { Location: '/iot_control/login' });
    res.end();
    return finish(302);
  }
  if (pathOnly === '/iot_control/login') {
    (async () => {
      const pa = panelAuthModule();
      let login = null; let err = '';
      if (pa && typeof pa.startLogin === 'function') {
        try { login = await pa.startLogin(); } catch (e) { err = String((e && e.message) || e); }
      } else { err = 'panel-auth 尚未就绪（占位页）'; }
      return send(200, 'text/html; charset=utf-8', loginPage(login, err));
    })().catch((e) => send(500, 'text/html; charset=utf-8', '<pre>' + esc(String((e && e.message) || e)) + '</pre>'));
    return;
  }
  if (pathOnly === '/panel') {
    res.writeHead(302, { Location: '/iot_control' });
    res.end();
    return finish(302);
  }
  if (pathOnly === '/iot_control') {
    // Gating policy: device tokens (local tokens.json) are the authorization. No forced redirect.
    checkXiaomiAuth().then(async (x) => {
      const arr = await Promise.all([gwStatus(), gwConf()]);
      const base = await readPanelDevices();
      const g = arr[0], c = arr[1];
      maybeRequestRefresh(g && g.ok ? g.status : null);
      const list = buildDevices(base, (g && g.ok && g.status) || {}, false).map(forList);
      return send(200, 'text/html; charset=utf-8', panelPage({ x, g, c, devices: { source: base.source, checkedAt: base.checkedAt || null, devices: list } }));
    }).catch(() => send(200, 'text/html; charset=utf-8', panelPage({ x: { ok: false, needLogin: false, reason: 'network' }, g: { ok: false }, c: { ok: false }, devices: { source: 'none', devices: [] } })));
    return;
  }

  if (isPanelPost) {
    const path0 = (req.url || '').split('?')[0];
    readForm(req).then(async (resBody) => {
      if (resBody.tooLarge) return send(413, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'body_too_large' }));
      if (path0 === '/api/panel/device/humidifier') {
        const b = parsePanelBody(resBody.raw) || {};
        let r;
        if (b.workmode !== undefined && b.workmode !== '') r = await humidifierCmd('workmode', b.workmode);
        else if (b.level !== undefined && b.level !== '') r = await humidifierCmd('level', b.level);
        else return send(400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'need_workmode_or_level' }));
        return send(r.ok ? 200 : 400, 'application/json; charset=utf-8', JSON.stringify(r));
      }
      if (path0 === '/api/panel/device/set') {
        const b = parsePanelBody(resBody.raw) || {};
        const did = String(b.did || '');
        const id = String(b.id || '');
        if (!did || !id) return send(400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'need_did_and_id' }));
        const r = await findMergedDevice(did);
        if (!r.dev) return send(404, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'device_not_found' }));
        const out = await setDeviceProp(r.dev, id, b.value);
        return send(out.ok ? 200 : 400, 'application/json; charset=utf-8', JSON.stringify(out));
      }
      if (path0 === '/api/panel/config') {
        const patch = parsePanelBody(resBody.raw);
        if (!patch || typeof patch !== 'object') return send(400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'bad_body' }));
        const r = await gwSetConf(patch);
        const code = r.ok ? 200 : (r.code || 400);
        const body = Object.assign({}, r); delete body.code;
        return send(code, 'application/json; charset=utf-8', JSON.stringify(body));
      }
      if (path0 === '/api/panel/auth/login/start') {
        const pa = panelAuthModule();
        if (!pa || typeof pa.startLogin !== 'function') return send(503, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'panel-auth_not_ready' }));
        try {
          const r = await pa.startLogin();
          return send(200, 'application/json; charset=utf-8', JSON.stringify(r));
        } catch (e) {
          return send(500, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
        }
      }
      return send(404, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'not_found' }));
    }).catch(() => send(400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'bad_request' })));
    return;
  }

  if (pathOnly === '/dl') {
    return send(200, 'text/html; charset=utf-8', dlPage());
  }
  if (pathOnly === '/dl/jobs.json') {
    const withHuman = jobs.map(j => ({
      ...j,
      human: {
        queuedAt: j.queuedAt ? fmtLocal(j.queuedAt) : null,
        startedAt: j.startedAt ? fmtLocal(j.startedAt) : null,
        endedAt: j.endedAt ? fmtLocal(j.endedAt) : null,
        elapsed: (j.startedAt && j.endedAt) ? Math.round((j.endedAt - j.startedAt) / 1000) + 's' : null,
      },
    }));
    return send(200, 'application/json; charset=utf-8', JSON.stringify(withHuman, null, 1));
  }
  if (pathOnly.startsWith('/dl/')) {
    const jid = pathOnly.slice('/dl/'.length);
    const job = jobs.find(j => j.id === jid);
    if (!job) return send(404, 'text/plain; charset=utf-8', '404 任务不存在\n');
    return send(200, 'text/html; charset=utf-8', jobPage(job));
  }


  if (pathOnly === '/' || pathOnly === '') {
    return send(200, 'text/html; charset=utf-8', homePage(hostHeader));
  }
  if (pathOnly === '/media') {
    return send(200, 'text/html; charset=utf-8', indexPage(hostHeader));
  }
  if (pathOnly === '/links') {
    return send(200, 'text/html; charset=utf-8', linksHtml(hostHeader));
  }
  if (pathOnly === '/links.txt') {
    return send(200, 'text/plain; charset=utf-8', linksPage(hostHeader));
  }
  if (pathOnly.startsWith('/play/')) {
    const name = pathOnly.slice('/play/'.length);
    const abs = resolveInRoot('/' + name);
    if (!abs || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      return send(404, 'text/plain; charset=utf-8', '404 Not Found\n');
    }
    return send(200, 'text/html; charset=utf-8', playerPage(name));
  }

  const abs = resolveInRoot(urlPath);
  if (!abs) { return send(403, 'text/plain; charset=utf-8', '403 Forbidden\n'); }

  let st;
  try { st = fs.statSync(abs); } catch { return send(404, 'text/plain; charset=utf-8', '404 Not Found\n'); }

  if (st.isDirectory()) {
    if (!urlPath.endsWith('/')) {
      res.writeHead(301, { Location: urlPath + '/' });
      res.end();
      return finish(301);
    }
    const entries = listEntries(abs);
    const lines = [`Index of ${urlPath}`, '', ...entries.map(e => `${String(e.size).padStart(14)}  ${e.name}${e.dir ? '/' : ''}`)];
    return send(200, 'text/plain; charset=utf-8', lines.join('\n') + '\n');
  }

  const total = st.size;
  const type = mimeOf(abs);
  const rangeHeader = req.headers.range;
  const baseHeaders = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Last-Modified': st.mtime.toUTCString(),
    'Cache-Control': 'no-cache',
  };

  if (!rangeHeader) {
    res.writeHead(200, { ...baseHeaders, 'Content-Length': total });
    if (method === 'HEAD') { res.end(); return finish(200); }
    const stream = fs.createReadStream(abs);
    stream.on('data', (c) => { sent += c.length; });
    stream.on('error', () => { res.destroy(); finish(500); });
    stream.on('end', () => finish(200));
    return stream.pipe(res);
  }

  const m = /^bytes=(\d*)-(\d*)(?:,.*)?$/.exec(rangeHeader.trim());
  if (!m) {
    res.writeHead(416, { 'Content-Range': `bytes */${total}`, 'Content-Type': type });
    res.end();
    return finish(416);
  }
  let start = m[1] === '' ? null : Number(m[1]);
  let end = m[2] === '' ? null : Number(m[2]);
  if (start === null && end === null) {
    res.writeHead(416, { 'Content-Range': `bytes */${total}`, 'Content-Type': type });
    res.end();
    return finish(416);
  }
  if (start === null) { start = Math.max(0, total - end); end = total - 1; }
  else if (end === null || end >= total) { end = total - 1; }
  if (start >= total || start > end) {
    res.writeHead(416, { 'Content-Range': `bytes */${total}`, 'Content-Type': type });
    res.end();
    return finish(416);
  }
  const len = end - start + 1;
  res.writeHead(206, { ...baseHeaders, 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': len });
  if (method === 'HEAD') { res.end(); return finish(206); }
  const stream = fs.createReadStream(abs, { start, end });
  stream.on('data', (c) => { sent += c.length; });
  stream.on('error', () => { res.destroy(); finish(500); });
  stream.on('end', () => finish(206));
  stream.pipe(res);
});

server.on('error', (e) => {
  log(`server_error code=${e?.code ?? ''} message=${e?.message ?? ''} port=${PORT}`);
  process.exit(e?.code === 'EADDRINUSE' ? 2 : 1);
});

server.listen(PORT, '0.0.0.0', () => {
  log(`listening on http://0.0.0.0:${PORT}/ root=${ROOT} pid=${process.pid}`);
});
