/*
 * crypto.h — 自实现的最小密码学（AES-128 / CCM / SHA-256 / HMAC / HKDF）
 * 零外部依赖，供 humidctl（网关 MIPS 静态二进制）与主机单测共用。
 */
#ifndef HUMIDCTL_CRYPTO_H
#define HUMIDCTL_CRYPTO_H

#include <stdint.h>
#include <stddef.h>

typedef struct {
    uint32_t rk[44]; /* 11 round keys * 4 words */
} aes128_ctx;

void aes128_init(aes128_ctx *c, const uint8_t key[16]);
void aes128_encrypt_block(const aes128_ctx *c, const uint8_t in[16], uint8_t out[16]);
void aes128_decrypt_block(const aes128_ctx *c, const uint8_t in[16], uint8_t out[16]);

/* AES-128-CCM（L = 15 - nlen，M = tlen ∈ {4,6,8,10,12,14,16}）
 * 返回 0 成功；-1 参数错；-2 tag 校验失败（decrypt） */
int ccm_encrypt(const uint8_t *key, const uint8_t *nonce, size_t nlen,
                const uint8_t *aad, size_t alen,
                const uint8_t *pt, size_t plen,
                uint8_t *ct, uint8_t *tag, size_t tlen);
int ccm_decrypt(const uint8_t *key, const uint8_t *nonce, size_t nlen,
                const uint8_t *aad, size_t alen,
                const uint8_t *ct, size_t clen,
                const uint8_t *tag, size_t tlen,
                uint8_t *pt);

void sha256(const uint8_t *data, size_t len, uint8_t out[32]);
void hmac_sha256(const uint8_t *key, size_t klen, const uint8_t *msg, size_t mlen, uint8_t out[32]);
void hkdf_sha256(const uint8_t *ikm, size_t ikmlen, const uint8_t *salt, size_t saltlen,
                 const uint8_t *info, size_t infolen, uint8_t *okm, size_t okmlen);

#endif
