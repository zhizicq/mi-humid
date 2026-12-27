/*
 * test_miio.c — miIO 打包/解析/加解密 host 单测
 *   md5 向量、AES-128 解密向量、CBC+PKCS7 的 JSON 往返、包 build→parse 往返、错 token 必须 -3
 */
#include <stdio.h>
#include <string.h>
#include <stdint.h>
#include "../src/miiopkt.h"
#include "../src/md5.h"
#include "../src/crypto.h"

static int fails = 0;
static void hexout(const uint8_t *b, size_t n, char *o) {
    static const char *H = "0123456789abcdef";
    for (size_t i = 0; i < n; i++) { o[2 * i] = H[b[i] >> 4]; o[2 * i + 1] = H[b[i] & 15]; }
    o[2 * n] = 0;
}
static void ck_hex(const uint8_t *b, size_t n, const char *want, const char *name) {
    char o[128];
    hexout(b, n, o);
    int ok = strcmp(o, want) == 0;
    printf("%s %-28s got=%s\n", ok ? "ok  " : "FAIL", name, o);
    if (!ok) fails++;
}
static void ck_int(int got, int want, const char *name) {
    int ok = got == want;
    printf("%s %-28s got=%d want=%d\n", ok ? "ok  " : "FAIL", name, got, want);
    if (!ok) fails++;
}

int main(void) {
    /* 1. md5 vectors */
    uint8_t d[16];
    md5((const uint8_t *)"abc", 3, d);
    ck_hex(d, 16, "900150983cd24fb0d6963f7d28e17f72", "md5(abc)");
    md5((const uint8_t *)"", 0, d);
    ck_hex(d, 16, "d41d8cd98f00b204e9800998ecf8427e", "md5('')");
    md5((const uint8_t *)"message digest", 14, d);
    ck_hex(d, 16, "f96b697d7cb7938d525a2f31aaf161d0", "md5(message digest)");

    /* 2. AES-128 decrypt NIST vector */
    {
        uint8_t key[16], ct[16], pt[16];
        for (int i = 0; i < 16; i++) key[i] = (uint8_t)i;
        const uint8_t c[16] = {0x69,0xc4,0xe0,0xd8,0x6a,0x7b,0x04,0x30,0xd8,0xcd,0xb7,0x80,0x70,0xb4,0xc5,0x5a};
        memcpy(ct, c, 16);
        aes128_ctx x;
        aes128_init(&x, key);
        aes128_decrypt_block(&x, ct, pt);
        ck_hex(pt, 16, "00112233445566778899aabbccddeeff", "AES-128 decrypt NIST");
    }

    /* 3. JSON encrypt→decrypt roundtrip */
    uint8_t token[16];
    for (int i = 0; i < 16; i++) token[i] = (uint8_t)(0x11 * (i + 1));
    {
        const char *json = "{\"id\":1,\"method\":\"get_properties\",\"params\":[]}";
        uint8_t ct[512];
        size_t ctn = 0;
        int r = miio_enc_json(token, json, ct, sizeof(ct), &ctn);
        ck_int(r, 0, "miio_enc_json rc");
        ck_int((int)(ctn % 16), 0, "cipher len %16");
        char out[256];
        r = miio_dec_json(token, ct, ctn, out, sizeof(out));
        ck_int(r, 0, "miio_dec_json rc");
        ck_int(strcmp(out, json) == 0, 1, "json roundtrip");
    }

    /* 4. build packet → parse reply roundtrip (device 侧用同一 build) */
    {
        const char *json = "{\"id\":1,\"result\":[{\"did\":\"2278517622\",\"siid\":2,\"piid\":1,\"code\":0,\"value\":true}]}";
        uint8_t ct[512];
        size_t ctn = 0;
        miio_enc_json(token, json, ct, sizeof(ct), &ctn);
        uint8_t pkt[1024];
        size_t plen = 0;
        uint32_t did = 2278517622u, stamp = 0x1234;
        int r = miio_build_packet(did, stamp, token, ct, ctn, pkt, sizeof(pkt), &plen);
        ck_int(r, 0, "miio_build_packet rc");
        ck_int((int)plen, (int)(32 + ctn), "packet len");
        ck_int((pkt[0] == 0x21 && pkt[1] == 0x31), 1, "magic");
        uint32_t gd = 0, gs = 0;
        char out[256];
        size_t jl = 0;
        r = miio_parse_reply(pkt, plen, token, &gd, &gs, out, sizeof(out), &jl);
        ck_int(r, 0, "miio_parse_reply rc");
        ck_int(gd == did, 1, "did");
        ck_int(gs == stamp, 1, "stamp");
        ck_int(strcmp(out, json) == 0, 1, "reply json");
        /* 5. 错 token → -3（checksum 不符） */
        uint8_t bad[16];
        memcpy(bad, token, 16);
        bad[0] ^= 0xff;
        r = miio_parse_reply(pkt, plen, bad, &gd, &gs, out, sizeof(out), &jl);
        ck_int(r, -3, "wrong token → -3");
    }

    /* 6. hello packet */
    {
        uint8_t h[32];
        miio_build_hello(h);
        ck_int((h[0] == 0x21 && h[1] == 0x31 && h[2] == 0x00 && h[3] == 0x20 && h[4] == 0xff && h[31] == 0xff), 1, "hello bytes");
    }

    printf(fails ? "%d FAILED\n" : "ALL OK\n", fails);
    return fails ? 1 : 0;
}
