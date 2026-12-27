/*
 * crypto.c — 自实现的最小密码学（AES-128 / AES-128-CCM / SHA-256 / HMAC-SHA256 / HKDF-SHA256）
 * 编译：cc -O2 -Wall -Wextra -c crypto.c
 */
#include "crypto.h"
#include <string.h>

/* ============================== AES-128 ============================== */
static const uint8_t AES_SBOX[256] = {
    0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
    0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
    0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
    0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
    0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
    0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
    0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
    0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
    0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
    0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
    0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
    0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
    0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
    0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
    0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
    0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16,
};

static uint8_t xtime(uint8_t x) { return (uint8_t)((x << 1) ^ ((x & 0x80) ? 0x1b : 0)); }

static uint8_t gmul(uint8_t a, uint8_t b) {
    uint8_t p = 0;
    for (int i = 0; i < 8; i++) {
        if (b & 1) p ^= a;
        a = xtime(a);
        b >>= 1;
    }
    return p;
}

void aes128_init(aes128_ctx *c, const uint8_t key[16]) {
    uint32_t w[44];
    for (int i = 0; i < 4; i++)
        w[i] = ((uint32_t)key[4 * i] << 24) | ((uint32_t)key[4 * i + 1] << 16)
             | ((uint32_t)key[4 * i + 2] << 8) | (uint32_t)key[4 * i + 3];
    uint8_t rcon = 1;
    for (int i = 4; i < 44; i++) {
        uint32_t t = w[i - 1];
        if (i % 4 == 0) {
            t = ((uint32_t)t << 8) | (t >> 24); /* RotWord */
            t = ((uint32_t)AES_SBOX[(t >> 24) & 0xff] << 24) | ((uint32_t)AES_SBOX[(t >> 16) & 0xff] << 16)
              | ((uint32_t)AES_SBOX[(t >> 8) & 0xff] << 8) | (uint32_t)AES_SBOX[t & 0xff];
            t ^= (uint32_t)rcon << 24;
            rcon = xtime(rcon);
        }
        w[i] = w[i - 4] ^ t;
    }
    memcpy(c->rk, w, sizeof(w));
}

void aes128_encrypt_block(const aes128_ctx *c, const uint8_t in[16], uint8_t out[16]) {
    uint8_t s[16];
    memcpy(s, in, 16);
    /* AddRoundKey 0 */
    for (int i = 0; i < 16; i++) s[i] ^= (uint8_t)(c->rk[i / 4] >> (24 - 8 * (i % 4)));
    for (int round = 1; round <= 10; round++) {
        /* SubBytes */
        for (int i = 0; i < 16; i++) s[i] = AES_SBOX[s[i]];
        /* ShiftRows */
        uint8_t t[16];
        memcpy(t, s, 16);
        for (int r = 1; r < 4; r++)
            for (int col = 0; col < 4; col++)
                s[r + 4 * col] = t[r + 4 * ((col + r) & 3)];
        /* MixColumns (skip last round) */
        if (round != 10) {
            for (int col = 0; col < 4; col++) {
                uint8_t a0 = s[4 * col], a1 = s[4 * col + 1], a2 = s[4 * col + 2], a3 = s[4 * col + 3];
                uint8_t x = (uint8_t)(a0 ^ a1 ^ a2 ^ a3);
                s[4 * col]     = (uint8_t)(a0 ^ x ^ gmul(a0 ^ a1, 2));
                s[4 * col + 1] = (uint8_t)(a1 ^ x ^ gmul(a1 ^ a2, 2));
                s[4 * col + 2] = (uint8_t)(a2 ^ x ^ gmul(a2 ^ a3, 2));
                s[4 * col + 3] = (uint8_t)(a3 ^ x ^ gmul(a3 ^ a0, 2));
            }
        }
        /* AddRoundKey */
        for (int i = 0; i < 16; i++) s[i] ^= (uint8_t)(c->rk[4 * round + i / 4] >> (24 - 8 * (i % 4)));
    }
    memcpy(out, s, 16);
}


void aes128_decrypt_block(const aes128_ctx *c, const uint8_t in[16], uint8_t out[16]) {
    uint8_t inv[256];
    for (int i = 0; i < 256; i++) inv[AES_SBOX[i]] = (uint8_t)i;
    uint8_t s[16];
    memcpy(s, in, 16);
    /* AddRoundKey(10) */
    for (int i = 0; i < 16; i++) s[i] ^= (uint8_t)(c->rk[40 + i / 4] >> (24 - 8 * (i % 4)));
    for (int round = 9; round >= 0; round--) {
        uint8_t t[16];
        memcpy(t, s, 16);
        /* InvShiftRows */
        for (int r = 1; r < 4; r++)
            for (int col = 0; col < 4; col++)
                s[r + 4 * col] = t[r + 4 * ((col + 4 - r) & 3)];
        /* InvSubBytes */
        for (int i = 0; i < 16; i++) s[i] = inv[s[i]];
        /* AddRoundKey(round) */
        for (int i = 0; i < 16; i++) s[i] ^= (uint8_t)(c->rk[4 * round + i / 4] >> (24 - 8 * (i % 4)));
        /* InvMixColumns (skip round 0) */
        if (round != 0) {
            for (int col = 0; col < 4; col++) {
                uint8_t a0 = s[4 * col], a1 = s[4 * col + 1], a2 = s[4 * col + 2], a3 = s[4 * col + 3];
                s[4 * col]     = (uint8_t)(gmul(a0, 14) ^ gmul(a1, 11) ^ gmul(a2, 13) ^ gmul(a3, 9));
                s[4 * col + 1] = (uint8_t)(gmul(a0, 9) ^ gmul(a1, 14) ^ gmul(a2, 11) ^ gmul(a3, 13));
                s[4 * col + 2] = (uint8_t)(gmul(a0, 13) ^ gmul(a1, 9) ^ gmul(a2, 14) ^ gmul(a3, 11));
                s[4 * col + 3] = (uint8_t)(gmul(a0, 11) ^ gmul(a1, 13) ^ gmul(a2, 9) ^ gmul(a3, 14));
            }
        }
    }
    memcpy(out, s, 16);
}

/* ============================== AES-CCM ============================== */
/* L = 15 - nlen；Adata = alen > 0
 * 参考 RFC 3610 / NIST SP 800-38C */
static void ccm_compute_tag(const uint8_t *key, const uint8_t *nonce, size_t nlen,
                            const uint8_t *aad, size_t alen,
                            const uint8_t *pt, size_t plen, uint8_t *tagout, size_t tlen) {
    aes128_ctx c;
    aes128_init(&c, key);
    uint8_t L = (uint8_t)(15 - nlen);
    uint8_t b0[16];
    memset(b0, 0, 16);
    b0[0] = (uint8_t)(((alen > 0) ? 0x40 : 0) | (((tlen - 2) / 2) << 3) | (L - 1));
    memcpy(b0 + 1, nonce, nlen);
    for (int i = 0; i < L; i++) b0[15 - i] = (uint8_t)((plen >> (8 * i)) & 0xff);
    uint8_t x[16];
    aes128_encrypt_block(&c, b0, x);

    /* 关联数据：长度前缀按 RFC 3610 —— <0xff00 是 2 字节大端；>=0xff00 用 0xfffe + 4 字节 */
    if (alen > 0) {
        size_t off = 0;
        int first = 1;
        while (first || off < alen) {
            uint8_t blk[16];
            size_t n = 0;
            memset(blk, 0, 16);
            if (first) {
                if (alen < 0xff00) {
                    blk[n++] = (uint8_t)(alen >> 8);
                    blk[n++] = (uint8_t)(alen & 0xff);
                } else {
                    blk[n++] = 0xff; blk[n++] = 0xfe;
                    blk[n++] = (uint8_t)(alen >> 24); blk[n++] = (uint8_t)(alen >> 16);
                    blk[n++] = (uint8_t)(alen >> 8);  blk[n++] = (uint8_t)(alen & 0xff);
                }
                first = 0;
            }
            while (n < 16 && off < alen) blk[n++] = aad[off++];
            for (int i = 0; i < 16; i++) x[i] ^= blk[i];
            aes128_encrypt_block(&c, x, x);
        }
    }

    /* 明文分块 CBC-MAC */
    size_t off = 0;
    while (off < plen) {
        uint8_t blk[16];
        memset(blk, 0, 16);
        size_t n = plen - off; if (n > 16) n = 16;
        memcpy(blk, pt + off, n);
        for (int i = 0; i < 16; i++) x[i] ^= blk[i];
        aes128_encrypt_block(&c, x, x);
        off += n;
    }

    /* T = X ^ S0 */
    uint8_t s0[16], ctr[16];
    memset(ctr, 0, 16);
    ctr[0] = (uint8_t)(L - 1);
    memcpy(ctr + 1, nonce, nlen);
    aes128_encrypt_block(&c, ctr, s0);
    for (size_t i = 0; i < tlen; i++) tagout[i] = x[i] ^ s0[i];
}

int ccm_encrypt(const uint8_t *key, const uint8_t *nonce, size_t nlen,
                const uint8_t *aad, size_t alen,
                const uint8_t *pt, size_t plen,
                uint8_t *ct, uint8_t *tag, size_t tlen) {
    if (nlen < 7 || nlen > 13 || tlen < 4 || tlen > 16 || (tlen & 1)) return -1;
    if (alen > 0 && !aad) return -1;
    /* tag 先算（用明文） */
    /* 流密码：S_i = E(A_i), i>=1 */
    aes128_ctx c;
    aes128_init(&c, key);
    uint8_t L = (uint8_t)(15 - nlen);
    size_t off = 0, ctr = 1;
    while (off < plen) {
        uint8_t ai[16], s[16];
        memset(ai, 0, 16);
        ai[0] = (uint8_t)(L - 1);
        memcpy(ai + 1, nonce, nlen);
        for (int i = 0; i < L; i++) ai[15 - i] = (uint8_t)((ctr >> (8 * i)) & 0xff);
        aes128_encrypt_block(&c, ai, s);
        size_t n = plen - off; if (n > 16) n = 16;
        for (size_t i = 0; i < n; i++) ct[off + i] = pt[off + i] ^ s[i];
        off += n;
        ctr++;
    }
    ccm_compute_tag(key, nonce, nlen, aad, alen, pt, plen, tag, tlen);
    return 0;
}

int ccm_decrypt(const uint8_t *key, const uint8_t *nonce, size_t nlen,
                const uint8_t *aad, size_t alen,
                const uint8_t *ct, size_t clen,
                const uint8_t *tag, size_t tlen,
                uint8_t *pt) {
    if (nlen < 7 || nlen > 13 || tlen < 4 || tlen > 16 || (tlen & 1)) return -1;
    aes128_ctx c;
    aes128_init(&c, key);
    uint8_t L = (uint8_t)(15 - nlen);
    size_t off = 0, ctr = 1;
    while (off < clen) {
        uint8_t ai[16], s[16];
        memset(ai, 0, 16);
        ai[0] = (uint8_t)(L - 1);
        memcpy(ai + 1, nonce, nlen);
        for (int i = 0; i < L; i++) ai[15 - i] = (uint8_t)((ctr >> (8 * i)) & 0xff);
        aes128_encrypt_block(&c, ai, s);
        size_t n = clen - off; if (n > 16) n = 16;
        for (size_t i = 0; i < n; i++) pt[off + i] = ct[off + i] ^ s[i];
        off += n;
        ctr++;
    }
    uint8_t tag2[16];
    ccm_compute_tag(key, nonce, nlen, aad, alen, pt, clen, tag2, tlen);
    uint8_t diff = 0;
    for (size_t i = 0; i < tlen; i++) diff |= tag2[i] ^ tag[i];
    return diff == 0 ? 0 : -2;
}

/* ============================== SHA-256 ============================== */
static const uint32_t K256[64] = {
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
};
#define ROR32(x, n) (((x) >> (n)) | ((x) << (32 - (n))))

static void sha256_compress(uint32_t h[8], const uint8_t blk[64]) {
    uint32_t w[64];
    for (int i = 0; i < 16; i++)
        w[i] = ((uint32_t)blk[4 * i] << 24) | ((uint32_t)blk[4 * i + 1] << 16) | ((uint32_t)blk[4 * i + 2] << 8) | blk[4 * i + 3];
    for (int i = 16; i < 64; i++) {
        uint32_t s0 = ROR32(w[i - 15], 7) ^ ROR32(w[i - 15], 18) ^ (w[i - 15] >> 3);
        uint32_t s1 = ROR32(w[i - 2], 17) ^ ROR32(w[i - 2], 19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (int i = 0; i < 64; i++) {
        uint32_t S1 = ROR32(e, 6) ^ ROR32(e, 11) ^ ROR32(e, 25);
        uint32_t ch = (e & f) ^ ((~e) & g);
        uint32_t t1 = hh + S1 + ch + K256[i] + w[i];
        uint32_t S0 = ROR32(a, 2) ^ ROR32(a, 13) ^ ROR32(a, 22);
        uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
        uint32_t t2 = S0 + maj;
        hh = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
}

typedef struct { uint32_t h[8]; uint64_t len; uint8_t buf[64]; size_t blen; } sha256_ctx;

static void sha256_init(sha256_ctx *c) {
    c->h[0] = 0x6a09e667; c->h[1] = 0xbb67ae85; c->h[2] = 0x3c6ef372; c->h[3] = 0xa54ff53a;
    c->h[4] = 0x510e527f; c->h[5] = 0x9b05688c; c->h[6] = 0x1f83d9ab; c->h[7] = 0x5be0cd19;
    c->len = 0; c->blen = 0;
}

static void sha256_update(sha256_ctx *c, const uint8_t *d, size_t n) {
    c->len += n;
    while (n > 0) {
        size_t k = 64 - c->blen; if (k > n) k = n;
        memcpy(c->buf + c->blen, d, k);
        c->blen += k; d += k; n -= k;
        if (c->blen == 64) { sha256_compress(c->h, c->buf); c->blen = 0; }
    }
}

static void sha256_final(sha256_ctx *c, uint8_t out[32]) {
    uint64_t bits = c->len * 8;
    uint8_t pad[72]; memset(pad, 0, sizeof(pad));
    pad[0] = 0x80;
    size_t padlen = (c->blen < 56) ? (56 - c->blen) : (120 - c->blen);
    sha256_update(c, pad, padlen);
    for (int i = 0; i < 8; i++) c->buf[56 + i] = 0; /* noop, placeholder for clarity */
    uint8_t lenb[8];
    for (int i = 0; i < 8; i++) lenb[i] = (uint8_t)((bits >> (56 - 8 * i)) & 0xff);
    sha256_update(c, lenb, 8);
    for (int i = 0; i < 8; i++) {
        out[4 * i] = (uint8_t)(c->h[i] >> 24); out[4 * i + 1] = (uint8_t)(c->h[i] >> 16);
        out[4 * i + 2] = (uint8_t)(c->h[i] >> 8); out[4 * i + 3] = (uint8_t)c->h[i];
    }
}

void sha256(const uint8_t *data, size_t len, uint8_t out[32]) {
    sha256_ctx c; sha256_init(&c); sha256_update(&c, data, len); sha256_final(&c, out);
}

void hmac_sha256(const uint8_t *key, size_t klen, const uint8_t *msg, size_t mlen, uint8_t out[32]) {
    uint8_t k[64]; memset(k, 0, 64);
    if (klen > 64) sha256(key, klen, k); else memcpy(k, key, klen);
    uint8_t ipad[64], opad[64];
    for (int i = 0; i < 64; i++) { ipad[i] = (uint8_t)(k[i] ^ 0x36); opad[i] = (uint8_t)(k[i] ^ 0x5c); }
    uint8_t inner[32];
    sha256_ctx c; sha256_init(&c); sha256_update(&c, ipad, 64); sha256_update(&c, msg, mlen); sha256_final(&c, inner);
    sha256_init(&c); sha256_update(&c, opad, 64); sha256_update(&c, inner, 32); sha256_final(&c, out);
}

void hkdf_sha256(const uint8_t *ikm, size_t ikmlen, const uint8_t *salt, size_t saltlen,
                 const uint8_t *info, size_t infolen, uint8_t *okm, size_t okmlen) {
    uint8_t prk[32];
    uint8_t zeros[32]; memset(zeros, 0, 32);
    hmac_sha256(saltlen ? salt : zeros, saltlen ? saltlen : 32, ikm, ikmlen, prk);
    uint8_t t[32]; size_t tlen = 0, off = 0;
    uint8_t ctr = 1;
    while (off < okmlen) {
        uint8_t msg[32 + 256 + 1];
        size_t m = 0;
        if (tlen) { memcpy(msg, t, tlen); m += tlen; }
        if (infolen) { memcpy(msg + m, info, infolen); m += infolen; }
        msg[m++] = ctr++;
        hmac_sha256(prk, 32, msg, m, t);
        tlen = 32;
        size_t n = okmlen - off; if (n > 32) n = 32;
        memcpy(okm + off, t, n); off += n;
    }
}
