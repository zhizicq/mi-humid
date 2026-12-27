/*
 * mibeacon.c — MiBeacon v5 解析 + AES-128-CCM 解密 + TLV（port of gateway/ble-env.js）
 */
#include "mibeacon.h"
#include "crypto.h"
#include <string.h>
#include <stdio.h>
#include <stdlib.h>

static uint16_t rd16le(const uint8_t *p) { return (uint16_t)(p[0] | (p[1] << 8)); }

static int find_fe95(const uint8_t *adv, size_t len, const uint8_t **sd, size_t *sdlen) {
    size_t i = 0;
    while (i + 1 < len) {
        size_t l = adv[i];
        if (l == 0) return 0;
        if (i + 1 + l > len) return 0;
        if (adv[i + 1] == 0x16 && l >= 3) {
            const uint8_t *d = adv + i + 2;
            if ((uint16_t)(d[0] | (d[1] << 8)) == 0xfe95) {
                *sd = d + 2;
                *sdlen = l - 1 - 2;
                return 1;
            }
        }
        i += 1 + l;
    }
    return 0;
}

static void fail(mibeacon_t *o, const char *reason) {
    o->ok = 0;
    o->reason = reason;
}

int mibeacon_decode_adv(const uint8_t *adv, size_t len, const uint8_t bindkey[16], mibeacon_t *out) {
    memset(out, 0, sizeof(*out));
    const uint8_t *sd; size_t sdlen;
    if (!find_fe95(adv, len, &sd, &sdlen)) { fail(out, "no_fe95"); return -1; }
    if (sdlen < 5) { fail(out, "too_short"); return -1; }
    uint16_t fc = rd16le(sd);
    out->fc = fc;
    out->version = (fc >> 12) & 0xf;
    int mesh = (fc >> 7) & 1;
    out->has_obj = (fc >> 6) & 1;
    int has_cap = (fc >> 5) & 1;
    out->has_mac = (fc >> 4) & 1;
    out->encrypted = (fc >> 3) & 1;
    if (mesh) { fail(out, "mesh_unsupported"); return -1; }
    if (out->version < 2) { fail(out, "old_version"); return -1; }
    out->product_id = rd16le(sd + 2);
    out->counter = sd[4];
    size_t i = 5;
    if (out->has_mac) {
        if (sdlen < i + 6) { fail(out, "too_short_mac"); return -1; }
        for (int k = 0; k < 6; k++) out->mac[k] = sd[i + 5 - k]; /* stored reversed → normal */
        i += 6;
    }
    if (has_cap) {
        if (sdlen <= i) { fail(out, "too_short_capability"); return -1; }
        uint8_t cap = sd[i++];
        if (cap & 0x20) { if (sdlen <= i) { fail(out, "too_short_capability_io"); return -1; } i++; }
    }
    if (!out->has_obj) { fail(out, "no_object"); return -1; }

    const uint8_t *pt; size_t ptlen;
    uint8_t plain[256];
    if (out->encrypted) {
        if (!bindkey) { fail(out, "no_bindkey"); return -1; }
        if (out->version <= 3) { fail(out, "legacy_encryption_unsupported"); return -1; }
        if (sdlen < i + 7 + 4) { fail(out, "too_short_cipher"); return -1; }
        uint8_t nonce[12];
        for (int k = 0; k < 6; k++) nonce[k] = out->mac[5 - k]; /* MAC reversed (normal→LE) */
        memcpy(nonce + 6, sd + 2, 3);                          /* product_id LE 2B + counter 1B */
        memcpy(nonce + 9, sd + sdlen - 7, 3);                  /* 3B counter tail */
        const uint8_t *mic = sd + sdlen - 4;
        const uint8_t *ct = sd + i;
        size_t ctlen = sdlen - 7 - i;
        if (ctlen > sizeof(plain)) { fail(out, "cipher_too_long"); return -1; }
        const uint8_t aad[1] = { 0x11 };
        int r = ccm_decrypt(bindkey, nonce, 12, aad, 1, ct, ctlen, mic, 4, plain);
        if (r != 0) { fail(out, "decrypt_failed"); return -1; }
        pt = plain; ptlen = ctlen;
    } else {
        pt = sd + i; ptlen = sdlen - i;
    }
    if (ptlen > sizeof(out->pt)) ptlen = sizeof(out->pt);
    memcpy(out->pt, pt, ptlen);
    out->ptlen = ptlen;

    /* TLV：id(2 LE) | len(1) | value */
    size_t p = 0;
    while (p + 3 <= ptlen) {
        uint16_t id = rd16le(pt + p);
        size_t vl = pt[p + 2];
        if (p + 3 + vl > ptlen) break;
        const uint8_t *v = pt + p + 3;
        if (id == 0x1004 && vl == 2) {
            int16_t t = (int16_t)(v[0] | (v[1] << 8));
            out->have_temp = 1; out->temp_dc = t;
        } else if (id == 0x1006 && vl == 2) {
            uint16_t h = (uint16_t)(v[0] | (v[1] << 8));
            out->have_hum = 1; out->hum_dc = (int)h;
        } else if (id == 0x100a && vl == 1) {
            out->have_batt = 1; out->batt = v[0];
        } else if (id == 0x4a01 && vl >= 1) {
            out->have_lowbatt = 1; out->lowbatt = v[0] != 0;
        }
        p += 3 + vl;
    }
    out->ok = 1;
    return 0;
}

void mibeacon_mac_str(const uint8_t mac[6], char out[18]) {
    snprintf(out, 18, "%02X:%02X:%02X:%02X:%02X:%02X", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
}
