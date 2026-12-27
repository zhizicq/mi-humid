/*
 * mibeacon.h — MiBeacon v5 (FE95 service data) 解析 + AES-128-CCM 解密 + TLV 解码
 * 与 gateway/ble-env.js 对齐（实测向量：52.9% / 21.2℃ / 52.0%）
 */
#ifndef HUMIDCTL_MIBEACON_H
#define HUMIDCTL_MIBEACON_H

#include <stdint.h>
#include <stddef.h>

typedef struct {
    int ok;
    const char *reason;      /* fail reason (NULL if ok) */
    uint16_t fc;
    int version;
    int encrypted;
    int has_mac;
    int has_obj;
    uint16_t product_id;
    uint8_t counter;
    uint8_t mac[6];          /* normal order: mac[0] = MSB (A4:C1:...) */
    /* decoded values (deci units: 10 = 1.0) */
    int have_temp;  int temp_dc;   /* 0.1 ℃ */
    int have_hum;   int hum_dc;    /* 0.1 % */
    int have_batt;  int batt;      /* % */
    int have_lowbatt; int lowbatt;
    uint8_t pt[128];
    size_t ptlen;
} mibeacon_t;

/* 从一条 BLE adv 的原始 AD data 里找 FE95 service data → 解析 → 解密 → 解出 TLV
 *   bindkey: 16B beaconkey
 *   out->mac 是 payload 里的 MAC（normal order）；source_mac 可另给（NULL 则用 payload MAC）
 * 返回 0=ok，负数=失败（out->reason 有说明） */
int mibeacon_decode_adv(const uint8_t *adv, size_t len, const uint8_t bindkey[16], mibeacon_t *out);
void mibeacon_mac_str(const uint8_t mac[6], char out[18]);

#endif
