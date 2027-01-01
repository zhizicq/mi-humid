/*
 * mible.c — BGAPI 直接控制加湿器：connect → 19 步握手 → 读/写 4.1
 * 移植自 ble/secure/{auth.js,codec.js,session.js,ops.js}
 */
#include "mible.h"
#include "crypto.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <time.h>

static uint64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000 + (uint64_t)(ts.tv_nsec / 1000000);
}

static void (*g_tick)(void);
void mible_set_tick(void (*fn)(void)) { g_tick = fn; }
static void tick_maybe(void) {
    static uint64_t last = 0;
    if (!g_tick) return;
    uint64_t t = now_ms();
    if (last == 0 || t - last >= 2000) { last = t; g_tick(); }
}

void mible_tick(void) { tick_maybe(); }

static int hexv(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static void note_push(mible_t *m, uint16_t handle, const uint8_t *d, size_t len) {
    if (len > MB_NOTE_MAX) len = MB_NOTE_MAX;
    if (m->qn >= MB_QMAX) { /* drop oldest */
        memmove(&m->q[0], &m->q[1], sizeof(mb_note_t) * (MB_QMAX - 1));
        m->qn = MB_QMAX - 1;
    }
    mb_note_t *n = &m->q[m->qn++];
    n->handle = handle;
    n->len = (uint16_t)len;
    memcpy(n->data, d, len);
}

/* 读一个 BGAPI 包并分派（通知入队 / 连接事件 / 响应缓存）。返回 1=处理了, 0=超时, <0=错误 */
static int pump_one(mible_t *m, int timeout_ms) {
    tick_maybe();
    bg_pkt_t p;
    int r = bg_next_pkt(m->bg, timeout_ms, &p);
    if (r <= 0) return r;
    if (p.is_evt) {
        if (p.cls == 0x09 && p.id == 0x04 && p.plen >= 7) {
            int typ = p.payload[3];
            uint16_t h = (uint16_t)(p.payload[1] | (p.payload[2] << 8));
            if (typ == 0x1b || typ == 0x1d) {
                note_push(m, h, p.payload + 7, p.plen - 7);
                if (typ == 0x1d) { uint8_t a = (uint8_t)m->conn; bg_send_cmd(m->bg, 0x09, 0x0d, &a, 1); }
            }
            return 1;
        }
        if (p.cls == 0x09 && p.id == 0x06 && p.plen >= 3) {
            m->proc_done = 1;
            m->proc_res = (int)(p.payload[1] | (p.payload[2] << 8));
            return 1;
        }
        if (p.cls == 0x08 && p.id == 0x00 && p.plen >= 9) {
            if (m->conn >= 0 && p.payload[8] == (uint8_t)m->conn) m->opened = 1;
            return 1;
        }
        if (p.cls == 0x08 && p.id == 0x01 && p.plen >= 3) {
            if (m->conn >= 0 && p.payload[2] == (uint8_t)m->conn) {
                m->closed = 1;
                m->closed_reason = (int)(p.payload[0] | (p.payload[1] << 8));
            }
            return 1;
        }
        return 1; /* 其它事件忽略 */
    }
    /* 响应帧 */
    m->rsp_ready = 1;
    m->rsp_cls = p.cls;
    m->rsp_id = p.id;
    m->rsp_len = p.plen < sizeof(m->rsp_buf) ? p.plen : sizeof(m->rsp_buf);
    memcpy(m->rsp_buf, p.payload, m->rsp_len);
    return 1;
}

/* 发命令 + 等对应响应（期间通知入队，不丢）。返回 0=ok */
static int cmd_wait(mible_t *m, int cls, int id, const uint8_t *pl, size_t plen,
                    uint8_t *rsp, size_t rcap, size_t *rlen, int timeout_ms) {
    m->rsp_ready = 0;
    if (bg_send_cmd(m->bg, cls, id, pl, plen) < 0) return -1;
    uint64_t end = now_ms() + (uint64_t)timeout_ms;
    for (;;) {
        if (m->rsp_ready && m->rsp_cls == cls && m->rsp_id == id) {
            if (rsp && m->rsp_len) memcpy(rsp, m->rsp_buf, m->rsp_len < rcap ? m->rsp_len : rcap);
            if (rlen) *rlen = m->rsp_len;
            m->rsp_ready = 0;
            return 0;
        }
        int remain = (int)(end - now_ms());
        if (remain <= 0) return -2;
        int r = pump_one(m, remain > 200 ? 200 : remain);
        if (r < 0) return -3;
    }
}

static int wwr(mible_t *m, uint16_t handle, const uint8_t *data, size_t len) {
    uint8_t args[4 + 260];
    if (len > 255) return -1;
    args[0] = (uint8_t)m->conn;
    args[1] = (uint8_t)(handle & 0xff);
    args[2] = (uint8_t)(handle >> 8);
    args[3] = (uint8_t)len;
    memcpy(args + 4, data, len);
    uint8_t r[8]; size_t rl = 0;
    if (cmd_wait(m, 0x09, 0x0a, args, 4 + len, r, sizeof(r), &rl, 2000) != 0) return -1;
    uint16_t res = rl >= 2 ? (uint16_t)(r[0] | (r[1] << 8)) : 0xffff;
    return res == 0 ? 0 : -(int)res - 1;
}

static int wwr_hex(mible_t *m, uint16_t handle, const char *hex) {
    uint8_t b[300]; size_t n = 0;
    while (hex[0] && hex[1]) {
        int a = hexv(hex[0]), c = hexv(hex[1]);
        if (a < 0 || c < 0 || n >= sizeof(b)) return -1;
        b[n++] = (uint8_t)((a << 4) | c);
        hex += 2;
    }
    return wwr(m, handle, b, n);
}

/* 从队列里取一条匹配 (handle, prefix) 的通知；没有则 0 */
static int take_note(mible_t *m, uint16_t handle, const uint8_t *prefix, size_t plen, mb_note_t *out) {
    for (int i = 0; i < m->qn; i++) {
        mb_note_t *n = &m->q[i];
        if (n->handle != handle) continue;
        if (prefix && plen) {
            if (n->len < plen || memcmp(n->data, prefix, plen) != 0) continue;
        }
        *out = *n;
        memmove(&m->q[i], &m->q[i + 1], sizeof(mb_note_t) * (m->qn - i - 1));
        m->qn--;
        return 1;
    }
    return 0;
}

/* 等一条匹配通知（超时返回 -2；连接被关返回 -3） */
static int wait_note(mible_t *m, uint16_t handle, const char *prefix_hex,
                     mb_note_t *out, int timeout_ms) {
    uint8_t pfx[32]; size_t plen = 0;
    if (prefix_hex) {
        while (prefix_hex[0] && prefix_hex[1] && plen < sizeof(pfx)) {
            int a = hexv(prefix_hex[0]), c = hexv(prefix_hex[1]);
            if (a < 0 || c < 0) break;
            pfx[plen++] = (uint8_t)((a << 4) | c);
            prefix_hex += 2;
        }
    }
    uint64_t end = now_ms() + (uint64_t)timeout_ms;
    for (;;) {
        if (take_note(m, handle, pfx, plen, out)) return 0;
        if (m->closed) return -3;
        int remain = (int)(end - now_ms());
        if (remain <= 0) return -2;
        int r = pump_one(m, remain > 200 ? 200 : remain);
        if (r < 0) return -4;
    }
}

/* ============================== connect ============================== */

int mible_connect(mible_t *m, bg_t *bg, uint64_t mac, int addr_type, int timeout_ms) {
    memset(m, 0, sizeof(*m));
    m->bg = bg;
    m->conn = -1;
    uint8_t args[8];
    bg_u64_mac(mac, args);
    args[6] = (uint8_t)addr_type;
    args[7] = 1;
    uint8_t r[16]; size_t rl = 0;
    if (cmd_wait(m, 0x03, 0x1a, args, 8, r, sizeof(r), &rl, 2000) != 0) return -10;
    uint16_t res = rl >= 2 ? (uint16_t)(r[0] | (r[1] << 8)) : 0xffff;
    if (res != 0 || rl < 3) { m->last_err_step = (int)res; return -11; }
    m->conn = r[2];
    uint64_t end = now_ms() + (uint64_t)timeout_ms;
    for (;;) {
        if (m->opened) return 0;
        if (m->closed) return -12;
        int remain = (int)(end - now_ms());
        if (remain <= 0) break;
        int p = pump_one(m, remain > 200 ? 200 : remain);
        if (p < 0) return -13;
    }
    { uint8_t h = (uint8_t)m->conn; bg_send_cmd(m->bg, 0x08, 0x04, &h, 1); }
    bg_send_cmd(m->bg, 0x03, 0x03, NULL, 0);
    return -14;
}

void mible_disconnect(mible_t *m) {
    if (m->bg && m->conn >= 0) {
        uint8_t h = (uint8_t)m->conn;
        bg_send_cmd(m->bg, 0x08, 0x04, &h, 1);
        bg_send_cmd(m->bg, 0x03, 0x03, NULL, 0);
        usleep(100000);
        /* 丢弃残余 */
        uint64_t end = now_ms() + 1500;
        while (now_ms() < end) { bg_pkt_t p; if (bg_next_pkt(m->bg, 50, &p) <= 0) break; }
    }
    m->conn = -1;
}

/* ================================ 握手 ================================ */

static int rand16(uint8_t *out) {
    FILE *f = fopen("/dev/urandom", "rb");
    if (!f) return -1;
    size_t n = fread(out, 1, 16, f);
    fclose(f);
    return n == 16 ? 0 : -1;
}

int mible_login(mible_t *m, const uint8_t *token, int token_len, int step_timeout_ms) {
    mb_note_t n;
    m->last_err_step = 0;
#define STEPFAIL(s) do { m->last_err_step = (s); return -(1000 + (s)); } while (0)

    /* 1 greeting */
    if (wwr_hex(m, 0x0015, "a4") != 0) STEPFAIL(1);
    /* 2 版本/能力 */
    if (wait_note(m, 0x0018, "000004", &n, step_timeout_ms) != 0) STEPFAIL(2);
    /* 3 回应 */
    if (wwr_hex(m, 0x0018, "0000050006f2") != 0) STEPFAIL(3);
    /* 4 242B 占位块 */
    if (wait_note(m, 0x0018, "00000401", &n, step_timeout_ms) != 0) STEPFAIL(4);
    uint8_t echo[MB_NOTE_MAX]; size_t elen = n.len;
    memcpy(echo, n.data, elen);
    echo[2] = 0x05;
    /* 5 回显 */
    if (wwr(m, 0x0018, echo, elen) != 0) STEPFAIL(5);
    /* 6 登录入口 */
    if (wwr_hex(m, 0x0015, "24000000") != 0) STEPFAIL(6);
    /* 7 声明发随机 */
    if (wwr_hex(m, 0x0018, "0000000b0100") != 0) STEPFAIL(7);
    /* 8 RDY */
    if (wait_note(m, 0x0018, "00000101", &n, step_timeout_ms) != 0) STEPFAIL(8);
    /* 9 我方随机 */
    uint8_t our[16];
    if (rand16(our) != 0) STEPFAIL(9);
    { uint8_t f[18]; f[0] = 0x01; f[1] = 0x00; memcpy(f + 2, our, 16);
      if (wwr(m, 0x0018, f, 18) != 0) STEPFAIL(9); }
    /* 10 OK */
    if (wait_note(m, 0x0018, "00000100", &n, step_timeout_ms) != 0) STEPFAIL(10);
    /* 11 设备随机 */
    if (wait_note(m, 0x0018, "0000020d", &n, step_timeout_ms) != 0) STEPFAIL(11);
    if (n.len < 20) STEPFAIL(11);
    uint8_t dev[16];
    memcpy(dev, n.data + 4, 16);
    /* 12 poll */
    if (wwr_hex(m, 0x0018, "00000300") != 0) STEPFAIL(12);
    /* 13 remoteInfo 32B */
    if (wait_note(m, 0x0018, "0000020c", &n, step_timeout_ms) != 0) STEPFAIL(13);
    if (n.len < 36) STEPFAIL(13);
    uint8_t remote_info[32];
    memcpy(remote_info, n.data + 4, 32);

    /* 派生：salt=our||dev; okm=HKDF(token, salt, "mible-login-info", 64) */
    uint8_t salt[32], salt_inv[32], okm[64];
    memcpy(salt, our, 16); memcpy(salt + 16, dev, 16);
    memcpy(salt_inv, dev, 16); memcpy(salt_inv + 16, our, 16);
    hkdf_sha256(token, (size_t)token_len, salt, 32, (const uint8_t *)"mible-login-info", 16, okm, 64);
    memcpy(m->devKey, okm, 16);
    memcpy(m->appKey, okm + 16, 16);
    memcpy(m->devIv, okm + 32, 4);
    memcpy(m->appIv, okm + 36, 4);
    {
        uint8_t expect_info[32];
        hmac_sha256(m->devKey, 16, salt_inv, 32, expect_info);
        if (memcmp(expect_info, remote_info, 32) != 0) STEPFAIL(13);
    }
    /* 14 poll */
    if (wwr_hex(m, 0x0018, "00000300") != 0) STEPFAIL(14);
    /* 15 声明下一轮 */
    if (wwr_hex(m, 0x0018, "0000000a0100") != 0) STEPFAIL(15);
    /* 16 RDY */
    if (wait_note(m, 0x0018, "00000101", &n, step_timeout_ms) != 0) STEPFAIL(16);
    /* 17 我方 confirm = HMAC(appKey, salt) */
    {
        uint8_t confirm[32], f[34];
        hmac_sha256(m->appKey, 16, salt, 32, confirm);
        f[0] = 0x01; f[1] = 0x00;
        memcpy(f + 2, confirm, 32);
        if (wwr(m, 0x0018, f, 34) != 0) STEPFAIL(17);
    }
    /* 18 OK */
    if (wait_note(m, 0x0018, "00000100", &n, step_timeout_ms) != 0) STEPFAIL(18);
    /* 19 登录结果（0x0015 上首字节 21/23/E0） */
    int ok = 0;
    {
        uint64_t end = now_ms() + (uint64_t)step_timeout_ms;
        for (;;) {
            if (wait_note(m, 0x0015, NULL, &n, 200) == 0) {
                if (n.len >= 1 && (n.data[0] == 0x21 || n.data[0] == 0x23 || n.data[0] == 0xe0)) {
                    if (n.data[0] == 0x21) ok = 1;
                    else STEPFAIL(19);
                    break;
                }
            }
            if (now_ms() >= end) break;
        }
        if (!ok && m->last_err_step != 19) STEPFAIL(19);
    }
    m->keys_ok = 1;
    return 0;
#undef STEPFAIL
}

/* ================================ 业务 ================================ */

/* 解密一条 0x0024 推送并解析 TLV；返回 0 ok（*wm 有效 = 含 4.1），1=解密 ok 但无 4.1，<0 失败 */
static int parse_biz_push(mible_t *m, const mb_note_t *n, mible_props_t *out) {
    if (n->len < 6 + 4) return -1;
    if (!(n->data[0] == 0x00 && n->data[1] == 0x00 && n->data[2] == 0x02 && n->data[3] == 0x00)) return -1;
    uint16_t ctr = (uint16_t)(n->data[4] | (n->data[5] << 8));
    const uint8_t *body = n->data + 6;
    size_t blen = n->len - 6;
    if (blen < 4) return -1;
    size_t ctlen = blen - 4;
    const uint8_t *tag = body + ctlen;
    uint8_t nonce[12];
    memcpy(nonce, m->devIv, 4);
    memset(nonce + 4, 0, 4);
    nonce[8] = (uint8_t)(ctr & 0xff);
    nonce[9] = (uint8_t)(ctr >> 8);
    nonce[10] = 0; nonce[11] = 0;
    uint8_t plain[256];
    if (ctlen > sizeof(plain)) return -1;
    if (ccm_decrypt(m->devKey, nonce, 12, NULL, 0, body, ctlen, tag, 4, plain) != 0) return -2;
    if (ctlen < 6) return -1;
    int count = plain[5];
    size_t off = 6;
    int found = 0;
    if (out) memset(out, 0, sizeof(*out));
    for (int i = 0; i < count; i++) {
        if (off + 5 > ctlen) break;
        uint8_t siid = plain[off], piid = plain[off + 1];
        /* pflag = plain[off+2] */
        size_t vl = plain[off + 3];
        uint8_t typ = plain[off + 4];
        if (off + 5 + vl > ctlen) break;
        const uint8_t *vp = plain + off + 5;
        int ival = -1;
        if (typ == 0x10 && vl >= 1) ival = vp[0];
        else if (typ == 0x30 && vl >= 2) ival = (int)(vp[0] | (vp[1] << 8));
        else if (typ == 0x50 && vl >= 4) ival = (int)((uint32_t)vp[0] | ((uint32_t)vp[1] << 8) | ((uint32_t)vp[2] << 16) | ((uint32_t)vp[3] << 24));
        if (out && siid == 4 && piid < 32 && ival >= 0) { out->have[piid] = 1; out->val[piid] = ival; }
        if (siid == 4 && piid == 1 && ival >= 0) found = 1;
        off += 5 + vl;
    }
    return found ? 0 : 1;
}

int mible_read_props(mible_t *m, mible_props_t *out, int timeout_ms) {
    if (!m->keys_ok) { m->last_err_step = 100; return -100; }
    if (!m->subscribed) {
        if (wwr_hex(m, 0x0022, "0100") != 0) { m->last_err_step = 101; return -101; }
        if (wwr_hex(m, 0x0025, "0100") != 0) { m->last_err_step = 102; return -102; }
        m->subscribed = 1;
    }
    uint64_t end = now_ms() + (uint64_t)timeout_ms;
    for (;;) {
        mb_note_t n;
        if (take_note(m, 0x0024, (const uint8_t *)"\x00\x00\x02\x00", 4, &n)) {
            int r = parse_biz_push(m, &n, out);
            wwr_hex(m, 0x0024, "00000300"); /* 推送 ack（不管是什么 push） */
            if (r == 0) return 0;
            if (r == -2) { m->last_err_step = 103; /* 解密失败：继续等 */ }
            continue;
        }
        if (m->closed) { m->last_err_step = 104; return -104; }
        int remain = (int)(end - now_ms());
        if (remain <= 0) { m->last_err_step = 105; return -105; }
        int p = pump_one(m, remain > 200 ? 200 : remain);
        if (p < 0) { m->last_err_step = 106; return -106; }
    }
}

int mible_read41(mible_t *m, int *wm, int timeout_ms) {
    mible_props_t p;
    int r = mible_read_props(m, &p, timeout_ms);
    if (r == 0 && p.have[1]) *wm = p.val[1];
    return r;
}

/* 构造并发送 4.x 属性写帧（declare → 双写密文 → 等 ACK）。返回 0=有 ACK
 * type: 0x10=u8(1B) / 0x30=u16(2B LE) / 0x50=u32(4B LE) */
int mible_write_prop(mible_t *m, int siid, int piid, int type, uint32_t value, int timeout_ms) {
    if (!m->keys_ok) { m->last_err_step = 200; return -200; }
    int vl = (type == 0x10) ? 1 : (type == 0x30) ? 2 : (type == 0x50) ? 4 : 0;
    if (!vl || siid < 0 || siid > 255 || piid < 0 || piid > 255) { m->last_err_step = 201; return -201; }
    if (type == 0x10 && value > 0xffu) { m->last_err_step = 201; return -201; }
    if (type == 0x30 && value > 0xffffu) { m->last_err_step = 201; return -201; }
    /* 1) declare */
    if (wwr_hex(m, 0x0021, "000000000100") != 0) { m->last_err_step = 202; return -202; }
    {
        mb_note_t n;
        if (wait_note(m, 0x0021, "00000101", &n, timeout_ms) != 0) { m->last_err_step = 203; return -203; }
    }
    /* 2) 明文：total | 0x20 | ctr(2 LE) | 00 01 | siid piid 00 vl type value(LE) */
    uint8_t plain[16];
    memset(plain, 0, sizeof(plain));
    int total = 11 + vl;
    plain[0] = (uint8_t)total; plain[1] = 0x20;
    plain[2] = (uint8_t)(m->tx_plain & 0xff);
    plain[3] = (uint8_t)(m->tx_plain >> 8);
    plain[4] = 0x00;
    plain[5] = 0x01;
    plain[6] = (uint8_t)siid; plain[7] = (uint8_t)piid; plain[8] = 0x00; plain[9] = (uint8_t)vl; plain[10] = (uint8_t)type;
    for (int i = 0; i < vl; i++) plain[11 + i] = (uint8_t)((value >> (8 * i)) & 0xff);
    /* 3) CCM encrypt（appKey/appIv，counter=tx_ccm） */
    uint8_t nonce[12];
    memcpy(nonce, m->appIv, 4);
    memset(nonce + 4, 0, 4);
    nonce[8] = (uint8_t)(m->tx_ccm & 0xff);
    nonce[9] = (uint8_t)(m->tx_ccm >> 8);
    nonce[10] = 0; nonce[11] = 0;
    uint8_t ct[16], tag[4];
    if (ccm_encrypt(m->appKey, nonce, 12, NULL, 0, plain, (size_t)total, ct, tag, 4) != 0) { m->last_err_step = 204; return -204; }
    uint8_t frame[4 + 16 + 4];
    frame[0] = 0x01; frame[1] = 0x00;
    frame[2] = (uint8_t)(m->tx_ccm & 0xff);
    frame[3] = (uint8_t)(m->tx_ccm >> 8);
    memcpy(frame + 4, ct, (size_t)total);
    memcpy(frame + 4 + total, tag, 4);
    int flen = 4 + total + 4;
    /* 4) 双写（间隔 14ms） */
    if (wwr(m, 0x0021, frame, (size_t)flen) != 0) { m->last_err_step = 205; return -205; }
    usleep(14000);
    if (wwr(m, 0x0021, frame, (size_t)flen) != 0) { m->last_err_step = 206; return -206; }
    /* 5) 等 ACK（0x0021 上的 00000100） */
    {
        mb_note_t n;
        if (wait_note(m, 0x0021, "00000100", &n, timeout_ms) != 0) { m->last_err_step = 207; return -207; }
    }
    m->tx_ccm++; m->tx_plain++;
    /* 6) 写后 700ms 窗口：收下设备回的通知，收到 0x0024 push 就 ack（否则设备停推） */
    {
        uint64_t end = now_ms() + 700;
        while (now_ms() < end) {
            int remain = (int)(end - now_ms());
            if (remain <= 0) break;
            int p = pump_one(m, remain > 100 ? 100 : remain);
            if (p < 0) break;
            mb_note_t n;
            while (take_note(m, 0x0024, (const uint8_t *)"\x00\x00\x02\x00", 4, &n)) {
                wwr_hex(m, 0x0024, "00000300");
            }
        }
    }
    return 0;
}

/* 写 4.x u8 属性 = write_prop(type 0x10) */
int mible_write_u8(mible_t *m, int siid, int piid, int value, int timeout_ms) {
    if (value < 0 || value > 255) { m->last_err_step = 201; return -201; }
    return mible_write_prop(m, siid, piid, 0x10, (uint32_t)value, timeout_ms);
}

int mible_write_workmode(mible_t *m, int value, int timeout_ms) {
    if (value < 0 || value > 5) { m->last_err_step = 201; return -201; }
    return mible_write_u8(m, 4, 1, value, timeout_ms);
}

/* 对时写 4.7（type 0x50，4 字节 LE） */
int mible_sync_time(mible_t *m, uint32_t unixtime, int timeout_ms) {
    if (!m->keys_ok) return -300;
    if (wwr_hex(m, 0x0021, "000000000100") != 0) return -301;
    {
        mb_note_t n;
        if (wait_note(m, 0x0021, "00000101", &n, timeout_ms) != 0) return -302;
    }
    /* 明文 15B: 0f 20 | ctr(2) | 00 01 | 04 07 00 04 50 <u32 LE> */
    uint8_t plain[15];
    plain[0] = 0x0f; plain[1] = 0x20;
    plain[2] = (uint8_t)(m->tx_plain & 0xff);
    plain[3] = (uint8_t)(m->tx_plain >> 8);
    plain[4] = 0x00; plain[5] = 0x01;
    plain[6] = 0x04; plain[7] = 0x07; plain[8] = 0x00; plain[9] = 0x04; plain[10] = 0x50;
    plain[11] = (uint8_t)(unixtime & 0xff);
    plain[12] = (uint8_t)((unixtime >> 8) & 0xff);
    plain[13] = (uint8_t)((unixtime >> 16) & 0xff);
    plain[14] = (uint8_t)((unixtime >> 24) & 0xff);
    uint8_t nonce[12];
    memcpy(nonce, m->appIv, 4); memset(nonce + 4, 0, 4);
    nonce[8] = (uint8_t)(m->tx_ccm & 0xff); nonce[9] = (uint8_t)(m->tx_ccm >> 8);
    nonce[10] = 0; nonce[11] = 0;
    uint8_t ct[15], tag[4];
    if (ccm_encrypt(m->appKey, nonce, 12, NULL, 0, plain, 15, ct, tag, 4) != 0) return -303;
    uint8_t frame[4 + 15 + 4];
    frame[0] = 0x01; frame[1] = 0x00;
    frame[2] = (uint8_t)(m->tx_ccm & 0xff); frame[3] = (uint8_t)(m->tx_ccm >> 8);
    memcpy(frame + 4, ct, 15); memcpy(frame + 19, tag, 4);
    if (wwr(m, 0x0021, frame, sizeof(frame)) != 0) return -304;
    usleep(14000);
    if (wwr(m, 0x0021, frame, sizeof(frame)) != 0) return -305;
    {
        mb_note_t n;
        if (wait_note(m, 0x0021, "00000100", &n, timeout_ms) != 0) return -306;
    }
    m->tx_ccm++; m->tx_plain++;
    return 0;
}
