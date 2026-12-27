/*
 * miio.h — 最小 miIO v1 (UDP 54321) 客户端：小米智能插座开/关
 * 协议照 mi-humid/miio/miio.js：
 *   pkt = header(16B: magic 0x2131 | len u16BE=32+N | unknown u32=0 | did u32BE | stamp u32BE)
 *       | checksum(16B = MD5(header || token16 || ciphertext))
 *       | ciphertext
 *   hello = 21 31 00 20 + 28×0xFF（32B）
 *   key = MD5(token), iv = MD5(key || token), AES-128-CBC + PKCS7(16)；明文 = JSON + 0x00
 *   stamp 策略（按序试）：last+elapsed、last+1、unix、helloStamp+2；同一设备发包间隔 ≥1100ms
 * 不打印 token；不存 token（调用方持有）。
 */
#ifndef HUMIDCTL_MIIO_H
#define HUMIDCTL_MIIO_H

#include <stdint.h>
#include "miiopkt.h"
#include <stddef.h>

typedef struct {
    char ip[32];
    int port;
    uint8_t token[16];
    uint8_t key[16], iv[16];
    uint32_t did;
    uint32_t did_override;   /* 非 0 时 hello 后用配置的 did 覆盖 */
    uint32_t hello_stamp;
    uint32_t last_stamp;
    int have_hello;
    int fd;
    uint16_t next_id;
    uint64_t last_send_ms;
    int last_err;      /* 诊断：0=ok, -1 socket/open, -2 no_reply, -3 checksum, -4 json, -5 packet */
    uint32_t ip_be;   /* IPv4 网络序 */
} miio_t;

/* 打开 UDP socket 并派生 key/iv；返回 0 ok */
int miio_open(miio_t *m, const char *ip, const uint8_t token[16]);
void miio_close(miio_t *m);

/* hello：拿 did + 设备 stamp。返回 0 ok */
int miio_hello(miio_t *m, int timeout_ms);

/* 通用请求：method + 已序列化的 params JSON（如 [{"did":"1","siid":2,"piid":1}]）。
 * out 收到解密后的 JSON 文本（含尾 0）。返回 0 ok */
int miio_request(miio_t *m, const char *method, const char *params_json, char *out, size_t outcap, int timeout_ms);

/* 插座开关：get_properties / set_properties（siid/piid 由配置给）。
 *   miio_plug_get: 成功时 *on = 1/0
 *   miio_plug_set: 成功时 0（设备 code=0）
 * raw 可收 JSON 原文（可空） */
int miio_plug_get(miio_t *m, int siid, int piid, int *on, char *raw, size_t rawcap, int timeout_ms);
int miio_plug_set(miio_t *m, int siid, int piid, int on, char *raw, size_t rawcap, int timeout_ms);

#endif
