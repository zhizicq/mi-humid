#!/usr/bin/env node
'use strict';
/**
 * token-diff.js — 比对两份 tokens.json（旧 / 新），输出打码的差异表 + Markdown。
 *
 * 用途：设备被重置/重新配网后，云端 device_list 里的 token / did / mac / localip / isOnline / pid
 *       是否发生变化。**token 本体绝不打印**，只报「相同/不同 + 长度」。
 *
 * 用法：
 *   node token-diff.js                         # 默认 tokens.json vs tokens-new.json
 *   node token-diff.js old.json new.json
 *   node token-diff.js --md token-diff.md      # 同时写 Markdown
 */

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
let mdOut = null;
const files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--md') mdOut = args[++i];
  else files.push(args[i]);
}
const oldPath = files[0] || path.join(__dirname, 'tokens.json');
const newPath = files[1] || path.join(__dirname, 'tokens-new.json');

const load = (p) => {
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  const list = Array.isArray(j) ? j : j.devices || [];
  return { meta: j, list };
};

const A = load(oldPath);
const B = load(newPath);
const same = (a, b) => {
  const norm = (v) => (v === null || v === undefined ? '' : String(v));
  return norm(a) === norm(b);
};
const tokState = (a, b) => {
  if (!a && !b) return { text: '两边都无', changed: false };
  if (!a) return { text: `新增（${String(b).length} 位）`, changed: true };
  if (!b) return { text: `丢失（原 ${String(a).length} 位）`, changed: true };
  return {
    text: a === b ? `未变（${String(a).length} 位）` : `**变了**（${String(a).length} → ${String(b).length} 位）`,
    changed: a !== b,
  };
};

const byDid = (arr) => new Map(arr.map((d) => [String(d.did), d]));
const ma = byDid(A.list);
const mb = byDid(B.list);
const allDid = [...new Set([...ma.keys(), ...mb.keys()])];

const rows = [];
for (const did of allDid) {
  const a = ma.get(did);
  const b = mb.get(did);
  const t = tokState(a && a.token, b && b.token);
  const fields = ['model', 'name', 'mac', 'localip', 'isOnline', 'pid', 'pdid'];
  const diffs = [];
  for (const f of fields) {
    if (!a || !b) continue;
    if (!same(a[f], b[f])) diffs.push(`${f}: ${JSON.stringify(a[f])} → ${JSON.stringify(b[f])}`);
  }
  rows.push({
    did,
    onlyIn: !a ? 'new' : !b ? 'old' : null,
    model: (b && b.model) || (a && a.model) || '?',
    name: (b && b.name) || (a && a.name) || '',
    token: t,
    fieldDiffs: diffs,
    isOnline: b && b.isOnline !== undefined ? b.isOnline : a && a.isOnline,
  });
}

// 新出现的「同 model 不同 did」= 重置后 did 变了
const newOnly = rows.filter((r) => r.onlyIn === 'new');
const suspectNewDid = [];
for (const r of newOnly) {
  const twin = rows.find((x) => x.did !== r.did && x.model === r.model);
  if (twin) suspectNewDid.push({ newDid: r.did, oldDid: twin.did, model: r.model, oldOnly: twin.onlyIn === 'old' });
}

const lines = [];
const md = [];
lines.push(`旧: ${oldPath}  region=${A.meta.region}  ${A.list.length} 台  userId=${A.meta.userId}`);
lines.push(`新: ${newPath}  region=${B.meta.region}  ${B.list.length} 台  userId=${B.meta.userId}`);
lines.push('');
lines.push('did'.padEnd(30) + 'token'.padEnd(26) + '其它字段变化');
lines.push('-'.repeat(110));
for (const r of rows) {
  lines.push(
    String(r.did).padEnd(30) +
    (r.token.text.replace(/\*\*/g, '')).padEnd(26) +
    (r.fieldDiffs.length ? r.fieldDiffs.join('; ') : '无') +
    (r.onlyIn ? `  [仅存在于${r.onlyIn === 'new' ? '新' : '旧'}列表]` : '')
  );
}

md.push('# 云端 device token 复核（t28）', '');
md.push(`生成时间：${new Date().toISOString()}`, '');
md.push(`- 旧快照：\`${path.basename(oldPath)}\` — region=${A.meta.region}，${A.list.length} 台`);
md.push(`- 新快照：\`${path.basename(newPath)}\` — region=${B.meta.region}，${B.list.length} 台`);
md.push('');
md.push('> token 本体已打码，只标注「未变 / 变了（长度前后）」。', '');
md.push('| did | model | 名称 | token | 其它字段变化 | 备注 |');
md.push('|---|---|---|---|---|---|');
for (const r of rows) {
  md.push(
    `| \`${r.did}\` | \`${r.model}\` | ${r.name} | ${r.token.text} | ${r.fieldDiffs.length ? r.fieldDiffs.join('<br>') : '无'} | ${r.onlyIn ? (r.onlyIn === 'new' ? '**仅新列表有**' : '仅旧列表有（可能已被删除/解绑）') : ''} |`
  );
}
md.push('');
if (suspectNewDid.length) {
  md.push('## ⚠ 疑似「重置后换了 did」');
  md.push('');
  for (const s of suspectNewDid) {
    md.push(`- 同 model \`${s.model}\`：旧 did \`${s.oldDid}\`${s.oldOnly ? '（旧列表独有）' : ''} → 新 did \`${s.newDid}\`（新列表独有）`);
  }
  md.push('');
} else {
  md.push('## did 变化', '', '没发现「同 model 不同 did」的成对条目 → **did 未变**。', '');
}
const changedCount = rows.filter((r) => r.token.changed).length;
md.push('## 汇总', '');
md.push(`- token 变化的设备数：**${changedCount} / ${rows.length}**`);
md.push(`- 仅新列表有的设备：${newOnly.length ? newOnly.map((r) => `\`${r.did}\``).join('、') : '无'}`);
md.push(`- 仅旧列表有的设备：${rows.filter((r) => r.onlyIn === 'old').length ? rows.filter((r) => r.onlyIn === 'old').map((r) => `\`${r.did}\``).join('、') : '无'}`);

console.log(lines.join('\n'));
if (mdOut) {
  fs.writeFileSync(mdOut, md.join('\n') + '\n');
  console.log(`\nMarkdown 已写入 ${mdOut}`);
}
if (changedCount) process.exitCode = 2; // 有变化，方便脚本判断
