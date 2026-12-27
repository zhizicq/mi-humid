/*
 * miiopkt.c — miIO 包的纯加密/组包/解析部分（无 socket，可在 host 单测）
 */
#include "miiopkt.h"
#include "crypto.h"
#include "md5.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static uint32_t be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | p[3];
}

static void cbc_encrypt(const uint8_t key[16], const uint8_t iv[16], const uint8_t *in, uint8_t *out, size_t n) {
    aes128_ctx c;
    aes128_init(&c, key);
    uint8_t prev[16];
    memcpy(prev, iv, 16);
    for (size_t off = 0; off < n; off += 16) {
        uint8_t blk[16];
        for (int k = 0; k < 16; k++) blk[k] = (uint8_t)(in[off + k] ^ prev[k]);
        aes128_encrypt_block(&c, blk, out + off);
        memcpy(prev, out + off, 16);
    }
}

static void cbc_decrypt(const uint8_t key[16], const uint8_t iv[16], const uint8_t *in, uint8_t *out, size_t n) {
    aes128_ctx c;
    aes128_init(&c, key);
    uint8_t prev[16];
    memcpy(prev, iv, 16);
    for (size_t off = 0; off < n; off += 16) {
        uint8_t dec[16];
        aes128_decrypt_block(&c, in + off, dec);
        for (int k = 0; k < 16; k++) out[off + k] = (uint8_t)(dec[k] ^ prev[k]);
        memcpy(prev, in + off, 16);
    }
}

static void derive(const uint8_t token[16], uint8_t key[16], uint8_t iv[16]) {
    md5(token, 16, key);
    uint8_t buf[32];
    memcpy(buf, key, 16);
    memcpy(buf + 16, token, 16);
    md5(buf, 32, iv);
}

int miio_enc_json(const uint8_t token[16], const char *json, uint8_t *out, size_t outcap, size_t *outlen) {
    uint8_t key[16], iv[16];
    derive(token, key, iv);
    size_t L = strlen(json);
    if (L + 16 + 1 > 1024) return -1;
    size_t n = L + 1; /* JSON + 0x00 */
    size_t pad = 16 - (n % 16);
    if (pad == 0) pad = 16;
    size_t total = n + pad;
    if (total > outcap) return -1;
    uint8_t plain[1040];
    memcpy(plain, json, L);
    plain[L] = 0;
    for (size_t i = n; i < total; i++) plain[i] = (uint8_t)pad;
    cbc_encrypt(key, iv, plain, out, total);
    if (outlen) *outlen = total;
    return 0;
}

int miio_dec_json(const uint8_t token[16], const uint8_t *ct, size_t ctlen, char *json, size_t jcap) {
    if (ctlen == 0 || (ctlen % 16) != 0 || ctlen > 1024) return -1;
    uint8_t key[16], iv[16];
    derive(token, key, iv);
    uint8_t plain[1040];
    cbc_decrypt(key, iv, ct, plain, ctlen);
    size_t n = ctlen;
    uint8_t pad = plain[n - 1];
    if (pad >= 1 && pad <= 16 && pad <= n) {
        int ok = 1;
        for (size_t i = n - pad; i < n; i++) if (plain[i] != pad) { ok = 0; break; }
        if (ok) n -= pad;
    }
    while (n > 0 && plain[n - 1] == 0) n--;
    if (n >= jcap) return -2;
    memcpy(json, plain, n);
    json[n] = 0;
    return 0;
}

int miio_build_packet(uint32_t did, uint32_t stamp, const uint8_t token[16],
                      const uint8_t *data, size_t n, uint8_t *out, size_t outcap, size_t *outlen) {
    if (n > 2048 || outcap < 32 + n) return -1;
    uint8_t hdr[16];
    hdr[0] = 0x21; hdr[1] = 0x31;
    uint16_t len = (uint16_t)(32 + n);
    hdr[2] = (uint8_t)(len >> 8); hdr[3] = (uint8_t)(len & 0xff);
    hdr[4] = hdr[5] = hdr[6] = hdr[7] = 0;
    hdr[8] = (uint8_t)(did >> 24); hdr[9] = (uint8_t)(did >> 16); hdr[10] = (uint8_t)(did >> 8); hdr[11] = (uint8_t)did;
    hdr[12] = (uint8_t)(stamp >> 24); hdr[13] = (uint8_t)(stamp >> 16); hdr[14] = (uint8_t)(stamp >> 8); hdr[15] = (uint8_t)stamp;
    memcpy(out, hdr, 16);
    {
        uint8_t tmp[16 + 16 + 2048];
        memcpy(tmp, hdr, 16);
        memcpy(tmp + 16, token, 16);
        if (n) memcpy(tmp + 32, data, n);
        md5(tmp, 32 + n, out + 16);
    }
    if (n) memcpy(out + 32, data, n);
    if (outlen) *outlen = 32 + n;
    return 0;
}

int miio_parse_reply(const uint8_t *buf, size_t n, const uint8_t token[16],
                     uint32_t *did, uint32_t *stamp, char *json, size_t jcap, size_t *jsonlen) {
    if (n < 32) return -1;
    if (!(buf[0] == 0x21 && buf[1] == 0x31)) return -2;
    uint16_t dlen = (uint16_t)((buf[2] << 8) | buf[3]);
    if (did) *did = be32(buf + 8);
    if (stamp) *stamp = be32(buf + 12);
    if (dlen == 32) return 1; /* hello/ack 无 payload */
    size_t dl = (size_t)dlen - 32;
    if (32 + dl > n) dl = n - 32;
    if (dl == 0 || dl > 2048) return -4;
    uint8_t tmp[16 + 16 + 2048];
    memcpy(tmp, buf, 16);
    memcpy(tmp + 16, token, 16);
    memcpy(tmp + 32, buf + 32, dl);
    uint8_t ck[16];
    md5(tmp, 32 + dl, ck);
    if (memcmp(ck, buf + 16, 16) != 0) return -3; /* checksum 不符 → token 错 */
    if (miio_dec_json(token, buf + 32, dl, json, jcap) != 0) return -4;
    if (jsonlen) *jsonlen = strlen(json);
    return 0;
}

void miio_build_hello(uint8_t out[32]) {
    out[0] = 0x21; out[1] = 0x31; out[2] = 0x00; out[3] = 0x20;
    memset(out + 4, 0xff, 28);
}

