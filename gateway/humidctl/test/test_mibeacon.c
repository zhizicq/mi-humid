/*
 * test_mibeacon.c — 主机单测：真实 adv 向量 → 解出 52.9% / 21.2℃ / 52.0%
 * 用法: test_mibeacon <bindkey_hex>      (bindkey 不打印；由调用者从 tokens.json 取)
 */
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include "../src/mibeacon.h"

static int hexval(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}
static size_t unhex(const char *s, uint8_t *out) {
    size_t n = 0;
    while (s[0] && s[1]) { out[n++] = (uint8_t)((hexval(s[0]) << 4) | hexval(s[1])); s += 2; }
    return n;
}

static int fails = 0;

int main(int argc, char **argv) {
    if (argc < 2 || strlen(argv[1]) != 32) {
        fprintf(stderr, "usage: test_mibeacon <32-hex bindkey>\n");
        return 2;
    }
    uint8_t bk[16];
    unhex(argv[1], bk);

    struct { const char *hex; int kind; int want_dc; const char *name; } vecs[] = {
        { "0201061a1695fe58585b059873c51a38c1a4d6f5127c5ffc0000ef8075b7", 1, 529, "humidity 52.9" },
        { "0201061a1695fe58585b059973c51a38c1a4044fe9e80ffc0000a70030d8", 0, 212, "temp 21.2" },
        { "0201061a1695fe58585b059a73c51a38c1a428036adc85fc000000203384", 1, 520, "humidity 52.0" },
    };
    for (unsigned i = 0; i < sizeof(vecs) / sizeof(vecs[0]); i++) {
        uint8_t adv[128];
        size_t alen = unhex(vecs[i].hex, adv);
        mibeacon_t m;
        int r = mibeacon_decode_adv(adv, alen, bk, &m);
        if (r != 0) {
            printf("FAIL %s: decode rc=%d reason=%s\n", vecs[i].name, r, m.reason ? m.reason : "?");
            fails++;
            continue;
        }
        char macs[18];
        mibeacon_mac_str(m.mac, macs);
        int got = vecs[i].kind == 1 ? (m.have_hum ? m.hum_dc : -1) : (m.have_temp ? m.temp_dc : -1);
        if (got == vecs[i].want_dc) {
            printf("ok   %s (%d.%d) mac=%s cnt=0x%02x pid=0x%04x\n", vecs[i].name, got / 10, got < 0 ? -got % 10 : got % 10, macs, m.counter, m.product_id);
        } else {
            printf("FAIL %s: got %d want %d (mac=%s cnt=0x%02x)\n", vecs[i].name, got, vecs[i].want_dc, macs, m.counter);
            fails++;
        }
    }

    /* 错 key 必须失败 */
    {
        uint8_t bad[16];
        for (int i = 0; i < 16; i++) bad[i] = (uint8_t)(bk[i] ^ 0xff);
        uint8_t adv[128];
        size_t alen = unhex(vecs[0].hex, adv);
        mibeacon_t m;
        int r = mibeacon_decode_adv(adv, alen, bad, &m);
        if (r != 0 && strcmp(m.reason ? m.reason : "", "decrypt_failed") == 0) printf("ok   wrong key → decrypt_failed\n");
        else { printf("FAIL wrong key: rc=%d reason=%s\n", r, m.reason ? m.reason : "?"); fails++; }
    }

    printf(fails ? "%d FAILED\n" : "ALL OK\n", fails);
    return fails ? 1 : 0;
}
