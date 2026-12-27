/*
 * miiopkt.h — miIO 纯加解密/组包/解析（host 可测）
 */
#ifndef HUMIDCTL_MIIOPKT_H
#define HUMIDCTL_MIIOPKT_H

#include <stdint.h>
#include <stddef.h>

int miio_enc_json(const uint8_t token[16], const char *json, uint8_t *out, size_t outcap, size_t *outlen);
int miio_dec_json(const uint8_t token[16], const uint8_t *ct, size_t ctlen, char *json, size_t jcap);
int miio_build_packet(uint32_t did, uint32_t stamp, const uint8_t token[16],
                      const uint8_t *data, size_t n, uint8_t *out, size_t outcap, size_t *outlen);
int miio_parse_reply(const uint8_t *buf, size_t n, const uint8_t token[16],
                     uint32_t *did, uint32_t *stamp, char *json, size_t jcap, size_t *jsonlen);
void miio_build_hello(uint8_t out[32]);

#endif
