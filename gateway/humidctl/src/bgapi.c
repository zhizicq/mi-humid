/*
 * bgapi.c — Silicon Labs BGAPI over UART（/dev/ttyS1, 115200 8N1, CTS 就绪后开 RTS/CTS）
 * 依据：dbuezas/Xiaomi-Gateway-3-BTProxy-Zigbee-router btproxy/{bgapi.go,serial_linux.go}
 */
#define _GNU_SOURCE
#include "bgapi.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <termios.h>
#include <sys/ioctl.h>
#include <sys/select.h>
#include <time.h>

static uint64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000 + (uint64_t)(ts.tv_nsec / 1000000);
}

static int write_all(bg_t *b, const uint8_t *d, size_t n) {
    size_t off = 0;
    while (off < n) {
        ssize_t w = write(b->fd, d + off, n - off);
        if (w < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        off += (size_t)w;
    }
    return 0;
}

static int wait_cts(bg_t *b, int timeout_ms) {
    uint64_t end = now_ms() + (uint64_t)timeout_ms;
    for (;;) {
        int m = 0;
        if (ioctl(b->fd, TIOCMGET, &m) == 0 && (m & TIOCM_CTS)) return 1;
        if (now_ms() >= end) return 0;
        usleep(5000);
    }
}

static void enable_flow(bg_t *b) {
    struct termios t;
    if (tcgetattr(b->fd, &t) != 0) return;
    t.c_cflag |= CRTSCTS;
    if (tcsetattr(b->fd, TCSANOW, &t) == 0) b->flow = 1;
}

int bg_open(bg_t *b, const char *path) {
    memset(b, 0, sizeof(*b));
    b->fd = open(path, O_RDWR | O_NOCTTY);
    if (b->fd < 0) {
        fprintf(stderr, "[bgapi] open %s: %s\n", path, strerror(errno));
        return -1;
    }
    struct termios t;
    if (tcgetattr(b->fd, &t) != 0) {
        close(b->fd);
        b->fd = -1;
        return -1;
    }
    /* 与 Go 版一致：raw，115200 8N1，先不开流控 */
    t.c_iflag &= ~(IGNBRK | BRKINT | PARMRK | ISTRIP | INLCR | IGNCR | ICRNL | IXON | IXOFF);
    t.c_oflag &= ~OPOST;
    t.c_lflag &= ~(ECHO | ECHONL | ICANON | ISIG | IEXTEN);
    t.c_cflag &= ~(CSIZE | PARENB | CSTOPB | CRTSCTS);
    t.c_cflag |= CS8 | CLOCAL | CREAD | B115200;
    t.c_cc[VMIN] = 1;
    t.c_cc[VTIME] = 0;
    if (tcsetattr(b->fd, TCSANOW, &t) != 0) {
        close(b->fd);
        b->fd = -1;
        return -1;
    }
    if (wait_cts(b, 3000)) enable_flow(b);
    else fprintf(stderr, "[bgapi] CTS low at start: hardware flow control off until chip raises it\n");
    return 0;
}

void bg_close(bg_t *b) {
    if (b->fd >= 0) close(b->fd);
    b->fd = -1;
}

/* 主机→芯片：raw 帧（不 SLIP） */
static int bg_send(bg_t *b, int cls, int id, const uint8_t *payload, size_t plen) {
    uint8_t buf[2100];
    if (plen > 2048) return -1;
    buf[0] = (uint8_t)(0x20 | ((plen >> 8) & 7));
    buf[1] = (uint8_t)(plen & 0xff);
    buf[2] = (uint8_t)cls;
    buf[3] = (uint8_t)id;
    if (plen) memcpy(buf + 4, payload, plen);
    if (b->flow && !wait_cts(b, 1000)) {
        /* CTS 长时间低：与 Go 版一样只记日志，仍然尝试写 */
        fprintf(stderr, "[bgapi] CTS low before write\n");
    }
    return write_all(b, buf, 4 + plen);
}

int bg_send_cmd(bg_t *b, int cls, int id, const uint8_t *payload, size_t plen) { return bg_send(b, cls, id, payload, plen); }

static int slip_decode(const uint8_t *in, size_t n, uint8_t *out, size_t ocap, size_t *olen) {
    size_t o = 0;
    for (size_t i = 0; i < n; i++) {
        if (in[i] == 0xdb && i + 1 < n) {
            i++;
            uint8_t v = (in[i] == 0xdc) ? 0xc0 : (in[i] == 0xdd ? 0xdb : in[i]);
            if (o >= ocap) return -1;
            out[o++] = v;
            continue;
        }
        if (o >= ocap) return -1;
        out[o++] = in[i];
    }
    *olen = o;
    return 0;
}

/*
 * 读一个已完成（SLIP 定界）的帧并解出 header。
 * 返回 1=拿到包（写 pkt），0=超时，-1=错误/EOF。
 */
int bg_next_pkt(bg_t *b, int timeout_ms, bg_pkt_t *pkt) {
    uint64_t deadline = now_ms() + (uint64_t)(timeout_ms < 0 ? 0 : timeout_ms);
    uint8_t dec[2200];
    for (;;) {
        /* 缓冲里可能已有完整帧 */
        if (b->in_slip && b->slen > 0) {
            /* 已完成：由 C0 结束（在此前收到第二个 C0 时已 dec 并返回） */
        }
        int remain = (int)(deadline - now_ms());
        if (remain < 0) remain = 0;
        fd_set rfds;
        FD_ZERO(&rfds);
        FD_SET(b->fd, &rfds);
        struct timeval tv;
        tv.tv_sec = remain / 1000;
        tv.tv_usec = (remain % 1000) * 1000;
        int r = select(b->fd + 1, &rfds, NULL, NULL, &tv);
        if (r < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (r == 0) {
            if (now_ms() >= deadline) return 0;
            continue;
        }
        uint8_t byte;
        ssize_t n = read(b->fd, &byte, 1);
        if (n <= 0) {
            if (n < 0 && errno == EINTR) continue;
            return -1;
        }
        if (byte == 0xc0) {
            if (b->in_slip && b->slen > 0) {
                size_t dl = 0;
                if (slip_decode(b->sbuf, b->slen, dec, sizeof(dec), &dl) == 0 && dl >= 4) {
                    if ((dec[0] & 0x78) == 0x20) {
                        size_t len = (size_t)((dec[0] & 7) << 8) | dec[1];
                        if (len + 4 == dl && len <= sizeof(pkt->payload)) {
                            pkt->is_evt = (dec[0] & 0x80) ? 1 : 0;
                            pkt->cls = dec[2];
                            pkt->id = dec[3];
                            pkt->plen = len;
                            memcpy(pkt->payload, dec + 4, len);
                            b->slen = 0;
                            b->nframes++;
                            return 1;
                        }
                    }
                }
                b->slen = 0;
                continue; /* 坏帧丢弃，继续等下一个 */
            }
            b->in_slip = 1;
            continue;
        }
        if (b->in_slip) {
            if (b->slen >= sizeof(b->sbuf)) {
                b->slen = 0;
                b->in_slip = 0;
                continue;
            }
            b->sbuf[b->slen++] = byte;
        }
        /* 帧外字节（线路噪声）丢弃 */
    }
}

/* 发一条命令并等它的响应（class/id 相同、非事件帧） */
int bg_cmd(bg_t *b, int cls, int id, const uint8_t *payload, size_t plen,
           uint8_t *rsp, size_t rcap, size_t *rlen, int timeout_ms) {
    if (bg_send(b, cls, id, payload, plen) < 0) return -1;
    uint64_t deadline = now_ms() + (uint64_t)timeout_ms;
    for (;;) {
        int remain = (int)(deadline - now_ms());
        if (remain <= 0) return -2; /* timeout */
        bg_pkt_t p;
        int r = bg_next_pkt(b, remain, &p);
        if (r <= 0) return r == 0 ? -2 : -1;
        if (!p.is_evt && p.cls == cls && p.id == id) {
            if (rlen) *rlen = p.plen;
            if (rsp && p.plen) memcpy(rsp, p.payload, p.plen < rcap ? p.plen : rcap);
            return 0;
        }
        /* 其它帧忽略（事件会被丢弃！——调用方在 bg_cmd 期间不应依赖事件） */
    }
}

/* 等待某一事件（丢弃其它帧） */
int bg_wait_event(bg_t *b, int cls, int id, int timeout_ms, bg_pkt_t *pkt) {
    uint64_t deadline = now_ms() + (uint64_t)timeout_ms;
    for (;;) {
        int remain = (int)(deadline - now_ms());
        if (remain <= 0) return -2;
        int r = bg_next_pkt(b, remain, pkt);
        if (r <= 0) return r == 0 ? -2 : -1;
        if (pkt->is_evt && pkt->cls == cls && (id < 0 || pkt->id == id)) return 0;
    }
}

uint64_t bg_mac_u64(const uint8_t mac_le[6]) {
    uint64_t v = 0;
    for (int i = 5; i >= 0; i--) v = (v << 8) | mac_le[i];
    return v;
}

void bg_u64_mac(uint64_t v, uint8_t out_le[6]) {
    for (int i = 0; i < 6; i++) out_le[i] = (uint8_t)(v >> (8 * i));
}

void bg_mac_str(uint64_t v, char out[18]) {
    snprintf(out, 18, "%02X:%02X:%02X:%02X:%02X:%02X",
             (unsigned)((v >> 40) & 0xff), (unsigned)((v >> 32) & 0xff), (unsigned)((v >> 24) & 0xff),
             (unsigned)((v >> 16) & 0xff), (unsigned)((v >> 8) & 0xff), (unsigned)(v & 0xff));
}
