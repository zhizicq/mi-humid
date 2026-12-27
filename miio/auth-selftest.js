#!/usr/bin/env node
'use strict';
/**
 * auth-selftest.js — 不联网、不用账号的自测：验证小米云登录里最容易写错的那几块。
 *   node auth-selftest.js
 *
 * 覆盖：
 *   ① RC4 是否真的对（RFC 6229 / 经典 Key/Plaintext 测试向量）
 *   ② 小米的 “丢 1024 字节 keystream” 版本加解密往返
 *   ③ 签名路径裁剪 url.split("com")[1].replace("/app/","/")
 *   ④ nonce 结构（8 随机 + u32BE(分钟) → base64(12B)）
 *   ⑤ signed_nonce = b64(sha256(b64d(ssecurity) || b64d(nonce)))
 *   ⑥ generate_enc_params 的字段集合与顺序、signature 只覆盖 data+rc4_hash__
 */

const crypto = require('crypto');
const A = require('./mihome_auth.js');

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

console.log('=== mihome_auth.js selftest ===\n');

console.log('[1] RC4 经典测试向量（key="Key", pt="Plaintext" → bbf316e8d940af0ad3）');
{
  const c = A.rc4Stream(Buffer.from('Key', 'utf8'));
  const out = c.crypt(Buffer.from('Plaintext', 'utf8'));
  check('ciphertext = bbf316e8d940af0ad3', out.toString('hex') === 'bbf316e8d940af0ad3', out.toString('hex'));
  const c2 = A.rc4Stream(Buffer.from('Wiki', 'utf8'));
  const out2 = c2.crypt(Buffer.from('pedia', 'utf8'));
  check('key="Wiki" pt="pedia" → 1021bf0420', out2.toString('hex') === '1021bf0420', out2.toString('hex'));
}

console.log('\n[2] 丢 1024 字节 keystream 版本往返');
{
  const ssec = crypto.randomBytes(32).toString('base64');
  const signedNonce = A.signedNonceOf(ssec, A.generateNonce());
  const plain = '{"data":"{\\"limit\\":200}"}';
  const enc = A.encryptRc4(signedNonce, plain);
  check('是合法 base64', /^[A-Za-z0-9+/=]+$/.test(enc));
  check('解密回来一致', A.decryptRc4(signedNonce, enc) === plain, A.decryptRc4(signedNonce, enc));
  const enc2 = A.encryptRc4(signedNonce, plain);
  check('同样输入密文稳定（确定性）', enc2 === enc);
  const other = A.signedNonceOf(crypto.randomBytes(32).toString('base64'), A.generateNonce());
  check('换 signed_nonce 后密文不同', A.encryptRc4(other, plain) !== enc);
}

console.log('\n[3] 签名路径裁剪');
{
  check('cn', A.signPath('https://api.io.mi.com/app/home/device_list') === '/home/device_list',
    A.signPath('https://api.io.mi.com/app/home/device_list'));
  check('de', A.signPath('https://de.api.io.mi.com/app/v2/home/home_device_list') === '/v2/home/home_device_list',
    A.signPath('https://de.api.io.mi.com/app/v2/home/home_device_list'));
  check('apiBase(cn)', A.apiBase('cn') === 'https://api.io.mi.com/app', A.apiBase('cn'));
  check('apiBase(de)', A.apiBase('de') === 'https://de.api.io.mi.com/app', A.apiBase('de'));
}

console.log('\n[4] nonce 结构');
{
  const n = A.generateNonce();
  const raw = Buffer.from(n, 'base64');
  check('base64 解出 12 字节', raw.length === 12, String(raw.length));
  const mins = raw.readUInt32BE(8);
  check('末 4 字节≈当前分钟数', Math.abs(mins - Math.floor(Date.now() / 60000)) <= 2, `${mins} vs ${Math.floor(Date.now() / 60000)}`);
  check('两次 nonce 不同', A.generateNonce() !== A.generateNonce());
}

console.log('\n[5] signed_nonce');
{
  const ssecB64 = crypto.randomBytes(32).toString('base64');
  const nonce = A.generateNonce();
  const expect = crypto.createHash('sha256')
    .update(Buffer.concat([Buffer.from(ssecB64, 'base64'), Buffer.from(nonce, 'base64')]))
    .digest('base64');
  check('= b64(sha256(b64d(ssecurity)||b64d(nonce)))', A.signedNonceOf(ssecB64, nonce) === expect);
  check('长度 44（std base64 of 32B）', A.signedNonceOf(ssecB64, nonce).length === 44, String(A.signedNonceOf(ssecB64, nonce).length));
}

console.log('\n[6] generate_enc_params 字段与签名覆盖范围');
{
  const url = A.apiBase('cn') + '/home/device_list';
  const ssec = crypto.randomBytes(32).toString('base64');
  const nonce = A.generateNonce();
  const signedNonce = A.signedNonceOf(ssec, nonce);
  const params = { data: JSON.stringify({ getVirtualModel: true, getHuamiDevices: 1 }) };
  const plainDataIn = params.data;
  const fields = A.generateEncParams(url, 'POST', signedNonce, nonce, params, ssec);

  check('字段集合 = data, rc4_hash__, signature, ssecurity, _nonce',
    JSON.stringify(Object.keys(fields)) === JSON.stringify(['data', 'rc4_hash__', 'signature', 'ssecurity', '_nonce']),
    JSON.stringify(Object.keys(fields)));
  check('data 已加密（不再等于原文）', fields.data !== plainDataIn);
  check('rc4_hash__ 已加密', fields.rc4_hash__ !== A.generateEncSignature(url, 'POST', signedNonce, { data: params.data }));
  check('ssecurity 明文', fields.ssecurity === ssec);
  check('_nonce 明文', fields._nonce === nonce);

  // 手工复算 signature
  const parts = ['POST', '/home/device_list', `data=${fields.data}`, `rc4_hash__=${fields.rc4_hash__}`, signedNonce];
  const manual = crypto.createHash('sha1').update(parts.join('&'), 'utf8').digest('base64');
  check('signature 仅覆盖 data+rc4_hash__', fields.signature === manual);

  // 手工复算 rc4_hash__（在加密之前算，所以要把 data 还原）
  const plainData = A.decryptRc4(signedNonce, fields.data);
  const h2 = crypto.createHash('sha1')
    .update(['POST', '/home/device_list', `data=${plainData}`, signedNonce].join('&'), 'utf8')
    .digest('base64');
  check('rc4_hash__ = SHA1(POST&path&data=<明文>&signed_nonce)', A.decryptRc4(signedNonce, fields.rc4_hash__) === h2);

  check('decrypt(data) 还原 JSON', JSON.parse(plainData).getHuamiDevices === 1, plainData);
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
if (fail) process.exitCode = 1;
