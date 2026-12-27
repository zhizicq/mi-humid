/*
 * selftest_main.c —— 早期里程碑：hello + 一次 AES-128-CCM 计算 + 一次 SHA-256
 * 用途：交叉编译后上网关量二进制大小 / RSS（ble-probe 实测路径）。
 */
#include <stdio.h>
#include <string.h>
#include "../src/crypto.h"

int main(void) {
    uint8_t key[16], nonce[12], aad[1], pt[5], ct[5], tag[4], out[5], h[32];
    memset(key, 0x11, 16);
    memset(nonce, 0x22, 12);
    memset(aad, 0, 1);
    aad[0] = 0x11;
    memcpy(pt, "\x06\x10\x02\x11\x02", 5);

    int r = ccm_encrypt(key, nonce, 12, aad, 1, pt, 5, ct, tag, 4);
    int d = ccm_decrypt(key, nonce, 12, aad, 1, ct, 5, tag, 4, out);
    sha256(pt, 5, h);

    printf("hello mips humidctl selftest\n");
    printf("ccm_enc=%d ccm_dec=%d roundtrip=%s\n", r, d, (d == 0 && memcmp(out, pt, 5) == 0) ? "ok" : "BAD");
    printf("ccm ct=%02x%02x%02x%02x%02x tag=%02x%02x%02x%02x\n", ct[0], ct[1], ct[2], ct[3], ct[4], tag[0], tag[1], tag[2], tag[3]);
    printf("sha256=%02x%02x%02x%02x\n", h[0], h[1], h[2], h[3]);
    return (r == 0 && d == 0) ? 0 : 1;
}
