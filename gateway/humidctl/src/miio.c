/*
 * miio.c — miIO v1 UDP 客户端（小米智能插座 4：get_properties/set_properties）
 * 协议与 mi-humid/miio/miio.js 一致（已核对该文件注释）：
 *   pkt = header(16) | checksum(16) | ciphertext
 *   header: 0..1 magic 0x2131 | 2..3 len u16BE(=32+N) | 4..7 0 | 8..11 did u32BE | 12..15 stamp u32BE
 *   checksum = MD5(header16 || token16 || ciphertext)
 *   key = MD5(token); iv = MD5(key || token); AES-128-CBC + PKCS7(16)；明文 = JSON + 0x00
 *   hello = 21 31 00 20 + 28×0xFF
 */
#define _GNU_SOURCE
#include "miio.h"
#include "miiopkt.h"
#include "crypto.h"
#include "md5.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <time.h>
#include <errno.h>
#include <sys/socket.h>
#include <sys/select.h>
#include <netinet/in.h>
#include <arpa/inet.h>

static uint32_t be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | p[3];
}

static uint64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000 + (uint64_t)(ts.tv_nsec / 1000000);
}

int miio_open(miio_t *m, const char *ip, const uint8_t token[16]) {
    memset(m, 0, sizeof(*m));
    m->fd = -1;
    snprintf(m->ip, sizeof(m->ip), "%s", ip);
    m->port = 54321;
    memcpy(m->token, token, 16);
    md5(token, 16, m->key);
    { uint8_t buf[32]; memcpy(buf, m->key, 16); memcpy(buf + 16, token, 16); md5(buf, 32, m->iv); }
    m->next_id = 1;
    m->fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (m->fd < 0) return -1;
    if (inet_pton(AF_INET, ip, &m->ip_be) != 1) {
        close(m->fd);
        m->fd = -1;
        return -1;
    }
    return 0;
}

void miio_close(miio_t *m) {
    if (m->fd >= 0) close(m->fd);
    m->fd = -1;
}

static void fill_addr(miio_t *m, struct sockaddr_in *a) {
    memset(a, 0, sizeof(*a));
    a->sin_family = AF_INET;
    a->sin_port = htons(54321);
    a->sin_addr.s_addr = m->ip_be;
}

static void pace(miio_t *m) {
    if (!m->last_send_ms) return;
    while (now_ms() < m->last_send_ms + 1100) usleep(20000);
}

static int recv_pkt(miio_t *m, uint8_t *buf, size_t cap, int timeout_ms) {
    uint64_t end = now_ms() + (uint64_t)timeout_ms;
    for (;;) {
        int remain = (int)(end - now_ms());
        if (remain <= 0) return 0;
        fd_set rfds;
        FD_ZERO(&rfds);
        FD_SET(m->fd, &rfds);
        struct timeval tv;
        tv.tv_sec = remain / 1000;
        tv.tv_usec = (remain % 1000) * 1000;
        int r = select(m->fd + 1, &rfds, NULL, NULL, &tv);
        if (r < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (r == 0) return 0;
        struct sockaddr_in from;
        socklen_t fl = sizeof(from);
        ssize_t n = recvfrom(m->fd, buf, cap, 0, (struct sockaddr *)&from, &fl);
        if (n <= 0) continue;
        if (n < 32) continue;
        if (!(buf[0] == 0x21 && buf[1] == 0x31)) continue;
        return (int)n;
    }
}

int miio_hello(miio_t *m, int timeout_ms) {
    uint8_t hello[32];
    miio_build_hello(hello);
    for (int attempt = 0; attempt < 2; attempt++) {
        pace(m);
        struct sockaddr_in sa;
        fill_addr(m, &sa);
        if (sendto(m->fd, hello, sizeof(hello), 0, (struct sockaddr *)&sa, sizeof(sa)) < 0) {
            m->last_err = -1;
            return -1;
        }
        m->last_send_ms = now_ms();
        uint64_t end = now_ms() + (uint64_t)timeout_ms;
        for (;;) {
            int remain = (int)(end - now_ms());
            if (remain <= 0) break;
            uint8_t buf[2100];
            int n = recv_pkt(m, buf, sizeof(buf), remain);
            if (n <= 0) break;
            /* 等 did != 0xffffffff 的应答（设备自己的 did/stamp） */
            uint32_t did = be32(buf + 8);
            if (did == 0xffffffffu) continue;
            m->did = did;
            if (m->did_override) m->did = m->did_override;
            m->hello_stamp = be32(buf + 12);
            m->have_hello = 1;
            return 0;
        }
    }
    m->last_err = -2;
    return -2;
}

int miio_request(miio_t *m, const char *method, const char *params_json, char *out, size_t outcap, int timeout_ms) {
    if (!m->have_hello) {
        int r = miio_hello(m, timeout_ms);
        if (r != 0) return r;
    }
    int id = m->next_id++;
    char json[1200];
    snprintf(json, sizeof(json), "{\"id\":%d,\"method\":\"%s\",\"params\":%s}", id, method, params_json);

    uint32_t cand[4];
    int nc = 0;
    uint64_t t = now_ms();
    uint32_t base = m->last_stamp ? m->last_stamp : m->hello_stamp;
    int el = m->last_send_ms ? (int)((t - m->last_send_ms + 500) / 1000) : 1;
    if (el < 1) el = 1;
    cand[nc++] = base + (uint32_t)el;      /* stamp+elapsed */
    cand[nc++] = base + 1;                  /* stamp+1 */
    cand[nc++] = (uint32_t)time(NULL);      /* unix */
    cand[nc++] = m->hello_stamp + 2;        /* helloStamp+2 */

    for (int i = 0; i < nc; i++) {
        int dup = 0;
        for (int k = 0; k < i; k++) if (cand[k] == cand[i]) { dup = 1; break; }
        if (dup) continue;
        uint8_t ct[1040];
        size_t ctn = 0;
        if (miio_enc_json(m->token, json, ct, sizeof(ct), &ctn) != 0) { m->last_err = -4; return -4; }
        pace(m);
        {
            uint8_t pkt[2100];
            size_t plen = 0;
            if (miio_build_packet(m->did, cand[i], m->token, ct, ctn, pkt, sizeof(pkt), &plen) != 0) { m->last_err = -5; return -5; }
            struct sockaddr_in sa;
            fill_addr(m, &sa);
            if (sendto(m->fd, pkt, plen, 0, (struct sockaddr *)&sa, sizeof(sa)) < 0) { m->last_err = -1; return -1; }
            m->last_send_ms = now_ms();
            m->last_stamp = cand[i];
        }
        uint64_t end = now_ms() + (uint64_t)timeout_ms;
        for (;;) {
            int remain = (int)(end - now_ms());
            if (remain <= 0) { m->last_err = -2; break; }
            uint8_t buf[2100];
            int n = recv_pkt(m, buf, sizeof(buf), remain);
            if (n <= 0) { m->last_err = -2; break; }
            uint32_t rdid = be32(buf + 8);
            if (rdid != m->did && rdid != 0) continue;
            uint32_t pdid = 0, pstamp = 0;
            size_t jl = 0;
            int pr = miio_parse_reply(buf, (size_t)n, m->token, &pdid, &pstamp, out, outcap, &jl);
            if (pr == 1) continue;   /* hello 包，忽略 */
            if (pr == -3) { m->last_err = -3; return -3; } /* token 错 */
            if (pr != 0) continue;
            m->hello_stamp = pstamp ? pstamp : m->hello_stamp;
            return 0;
        }
    }
    if (m->last_err == 0) m->last_err = -2;
    return -2;
}

int miio_plug_get(miio_t *m, int siid, int piid, int *on, char *raw, size_t rawcap, int timeout_ms) {
    char params[160];
    snprintf(params, sizeof(params), "[{\"did\":\"%u\",\"siid\":%d,\"piid\":%d}]", (unsigned)m->did, siid, piid);
    char json[1024];
    int r = miio_request(m, "get_properties", params, json, sizeof(json), timeout_ms);
    if (r != 0) return r;
    if (raw && rawcap) snprintf(raw, rawcap, "%s", json);
    const char *c = strstr(json, "\"code\"");
    if (c) {
        const char *q = strchr(c, ':');
        if (q && atoi(q + 1) != 0) return -11;
    }
    const char *v = strstr(json, "\"value\"");
    if (!v) return -12;
    v = strchr(v, ':');
    if (!v) return -12;
    v++;
    while (*v == ' ') v++;
    if (!strncmp(v, "true", 4) || *v == '1') { *on = 1; return 0; }
    if (!strncmp(v, "false", 5) || *v == '0') { *on = 0; return 0; }
    return -12;
}

int miio_plug_set(miio_t *m, int siid, int piid, int on, char *raw, size_t rawcap, int timeout_ms) {
    char params[200];
    snprintf(params, sizeof(params), "[{\"did\":\"%u\",\"siid\":%d,\"piid\":%d,\"value\":%s}]",
             (unsigned)m->did, siid, piid, on ? "true" : "false");
    char json[1024];
    int r = miio_request(m, "set_properties", params, json, sizeof(json), timeout_ms);
    if (r != 0) return r;
    if (raw && rawcap) snprintf(raw, rawcap, "%s", json);
    if (strstr(json, "\"error\"")) return -13;
    const char *c = strstr(json, "\"code\"");
    if (c) {
        const char *q = strchr(c, ':');
        if (q && atoi(q + 1) != 0) return -11;
    }
    return 0;
}
