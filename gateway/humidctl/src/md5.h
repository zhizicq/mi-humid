/*
 * md5.h — 最小 MD5（miIO 协议需要：key=MD5(token), iv=MD5(key||token), 包校验=MD5(hdr||token||data)）
 */
#ifndef HUMIDCTL_MD5_H
#define HUMIDCTL_MD5_H

#include <stdint.h>
#include <stddef.h>

void md5(const uint8_t *data, size_t len, uint8_t out[16]);

#endif
