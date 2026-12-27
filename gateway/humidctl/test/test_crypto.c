/*
 * test_crypto.c — 主机单测：AES-128 ECB / AES-128-CCM / SHA-256 / HMAC-SHA256
 * 向量来源：NIST AES-128；node crypto（aes-128-ccm）生成；FIPS 180-4；RFC 4231。
 */
#include <stdio.h>
#include <string.h>
#include "../src/crypto.h"

static int hexval(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}
static size_t unhex(const char *s, uint8_t *out) {
    size_t n = 0;
    while (s[0] && s[1]) {
        out[n++] = (uint8_t)((hexval(s[0]) << 4) | hexval(s[1]));
        s += 2;
    }
    return n;
}
static void tohex(const uint8_t *b, size_t n, char *out) {
    static const char *H = "0123456789abcdef";
    for (size_t i = 0; i < n; i++) { out[2 * i] = H[b[i] >> 4]; out[2 * i + 1] = H[b[i] & 15]; }
    out[2 * n] = 0;
}

static int fails = 0;
static void check(const char *name, const uint8_t *got, size_t n, const char *wanthex) {
    char gothex[256];
    tohex(got, n, gothex);
    if (strcmp(gothex, wanthex) == 0) {
        printf("ok   %s\n", name);
    } else {
        printf("FAIL %s\n  got  %s\n  want %s\n", name, gothex, wanthex);
        fails++;
    }
}

int main(void) {
    /* 1) AES-128 ECB (FIPS-197 附录 C.1) */
    {
        uint8_t key[16], pt[16], ct[16];
        unhex("000102030405060708090a0b0c0d0e0f", key);
        unhex("00112233445566778899aabbccddeeff", pt);
        aes128_ctx c; aes128_init(&c, key);
        aes128_encrypt_block(&c, pt, ct);
        check("aes128-ecb NIST", ct, 16, "69c4e0d86a7b0430d8cdb78070b4c55a");
    }

    /* 2) AES-128-CCM（tag 4B，aad=11，明文 0610021102） */
    {
        uint8_t key[16], nonce[12], aad[1], pt[5], ct[5], tag[4], out[5];
        unhex("00112233445566778899aabbccddeeff", key);
        unhex("000102030405060708090a0b", nonce);
        unhex("11", aad);
        unhex("0610021102", pt);
        int r = ccm_encrypt(key, nonce, 12, aad, 1, pt, 5, ct, tag, 4);
        if (r != 0) { printf("FAIL ccm_encrypt rc=%d\n", r); fails++; }
        check("ccm-encrypt ct", ct, 5, "0d08f57d3f");
        check("ccm-encrypt tag", tag, 4, "be9ebf4f");
        r = ccm_decrypt(key, nonce, 12, aad, 1, ct, 5, tag, 4, out);
        if (r != 0 || memcmp(out, pt, 5) != 0) { printf("FAIL ccm-decrypt rc=%d out=", r); for (int i = 0; i < 5; i++) printf("%02x", out[i]); printf("\n"); fails++; }
        else printf("ok   ccm-decrypt\n");
        tag[0] ^= 1;
        r = ccm_decrypt(key, nonce, 12, aad, 1, ct, 5, tag, 4, out);
        if (r == -2) printf("ok   ccm-decrypt bad tag rejected\n");
        else { printf("FAIL ccm-decrypt bad tag rc=%d\n", r); fails++; }
    }

    /* 3) SHA-256("abc") */
    {
        uint8_t h[32];
        sha256((const uint8_t *)"abc", 3, h);
        check("sha256(abc)", h, 32, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    /* 4) HMAC-SHA256 RFC 4231 case 1: key=0b*20, data="Hi There" */
    {
        uint8_t key[20]; memset(key, 0x0b, 20);
        uint8_t h[32];
        hmac_sha256(key, 20, (const uint8_t *)"Hi There", 8, h);
        check("hmac-sha256 RFC4231#1", h, 32, "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
    }

    /* 5) 长度边界：>16B 的 CCM 明文（2 块）对照 node */
    {
        /* key/nonce 同上；pt = 20 字节 000102...13；aad 1B=0x11 */
        uint8_t key[16], nonce[12], aad[1], pt[20], ct[20], tag[4], out[20];
        unhex("00112233445566778899aabbccddeeff", key);
        unhex("000102030405060708090a0b", nonce);
        unhex("11", aad);
        for (int i = 0; i < 20; i++) pt[i] = (uint8_t)i;
        ccm_encrypt(key, nonce, 12, aad, 1, pt, 20, ct, tag, 4);
        /* 期望值由 node crypto 生成并写在 test/ccm20.txt（若存在则比对） */
        FILE *f = fopen("test/ccm20.txt", "rb");
        if (f) {
            char wantct[64], wanttag[16];
            if (fscanf(f, "%63s %15s", wantct, wanttag) == 2) {
                check("ccm20 ct", ct, 20, wantct);
                check("ccm20 tag", tag, 4, wanttag);
            }
            fclose(f);
        }
        if (ccm_decrypt(key, nonce, 12, aad, 1, ct, 20, tag, 4, out) == 0 && memcmp(out, pt, 20) == 0) printf("ok   ccm20 roundtrip\n");
        else { printf("FAIL ccm20 roundtrip\n"); fails++; }
    }

    printf(fails == 0 ? "ALL OK\n" : "%d FAILED\n", fails);
    return fails == 0 ? 0 : 1;
}
