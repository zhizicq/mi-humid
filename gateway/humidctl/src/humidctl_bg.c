/*
 * humidctl_bg.c — humidctl（完全替代版，直接操作 /dev/ttyS1 的 BLE 芯片 BGAPI）
 * 阶段 1：scan + MiBeacon v5 解密（只读，不连设备）
 *
 * 用法:
 *   humidctl scan [seconds]            # 用配置里的 serial/sensor_mac/sensor_bindkey，扫描并打印 HUM 行
 *   humidctl scan --conf <path> [seconds]
 * 配置（key=value，默认 /data/humidctl.conf）：
 *   serial=/dev/ttyS1
 *   sensor_mac=A4:C1:38:1A:C5:73
 *   sensor_bindkey=<32 hex>
 *   humidifier_mac=FF:FF:7B:02:1C:F2
 *   humidifier_token=<24 hex>
 *   rh_low=50  rh_high=55  rh_stop=58  poll_sec=90  log=/var/log/humidctl.log
 * 注：绝不打印 bindkey/token。
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <unistd.h>
#include <time.h>
#include <ctype.h>
#include <errno.h>
#include <stdarg.h>

#include "bgapi.h"
#include "mibeacon.h"
#include "mible.h"
#include "miio.h"
#include "plugpolicy.h"
#include "state.h"

#define MAXLINE 256

typedef struct {
    char serial[64];
    char sensor_mac[18];
    uint8_t sensor_bindkey[16];
    int have_bindkey;
    char humidifier_mac[18];
    uint8_t humidifier_token[16];
    int have_token;
    int token_len;
    char plug_ip[32];
    uint8_t plug_token[16];
    int have_plug_token;
    unsigned int plug_did; int have_plug_did;
    int plug_siid, plug_piid;
    int temp_off, temp_on;   /* 整数 ℃ */
    char state_path[128];    /* 4.1 持久化文件 */
    int plug_gap_sec;
    int rh_low, rh_high, rh_stop, poll_sec;
    char logpath[128];
} conf_t;

static uint64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000 + (uint64_t)(ts.tv_nsec / 1000000);
}

static int hexval(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}
static int unhex(const char *s, uint8_t *out, size_t max) {
    size_t n = 0;
    while (s[0] && s[1]) {
        int a = hexval(s[0]), b = hexval(s[1]);
        if (a < 0 || b < 0 || n >= max) return -1;
        out[n++] = (uint8_t)((a << 4) | b);
        s += 2;
    }
    return (int)n;
}

static uint64_t mac_u64_from_str(const char *mac) {
    /* 跳过 : / - 等分隔符，只取 hex 数字（"A4:C1:38:1A:C5:73" -> 0xA4C1381AC573） */
    uint8_t b[6];
    int n = 0, hi = -1;
    for (const char *q = mac; *q && n < 6; q++) {
        int v = hexval(*q);
        if (v < 0) continue;
        if (hi < 0) hi = v;
        else { b[n++] = (uint8_t)((hi << 4) | v); hi = -1; }
    }
    if (n != 6) return 0;
    uint64_t v = 0;
    for (int i = 0; i < 6; i++) v = (v << 8) | b[i];
    return v;
}

static void trim(char *s) {
    size_t n = strlen(s);
    while (n && (s[n - 1] == '\n' || s[n - 1] == '\r' || s[n - 1] == ' ' || s[n - 1] == '\t')) s[--n] = 0;
    char *p = s;
    while (*p == ' ' || *p == '\t') p++;
    if (p != s) memmove(s, p, strlen(p) + 1);
}

static int load_conf(const char *path, conf_t *c) {
    memset(c, 0, sizeof(*c));
    snprintf(c->serial, sizeof(c->serial), "/dev/ttyS1");
    snprintf(c->logpath, sizeof(c->logpath), "/var/log/humidctl.log");
    c->rh_low = 55; c->rh_high = 60; c->rh_stop = 63; c->poll_sec = 90;
    c->plug_siid = 2; c->plug_piid = 1; c->temp_off = 27; c->temp_on = 25; c->plug_gap_sec = 60;
    snprintf(c->state_path, sizeof(c->state_path), "/data/humidctl.state");
    FILE *f = fopen(path, "r");
    if (!f) {
        fprintf(stderr, "[humidctl] conf %s: %s\n", path, strerror(errno));
        return -1;
    }
    char line[MAXLINE];
    while (fgets(line, sizeof(line), f)) {
        trim(line);
        if (!line[0] || line[0] == '#') continue;
        char *eq = strchr(line, '=');
        if (!eq) continue;
        *eq = 0;
        char *k = line, *v = eq + 1;
        trim(k); trim(v);
        if (!strcmp(k, "serial")) { snprintf(c->serial, sizeof(c->serial), "%s", v); }
        else if (!strcmp(k, "sensor_mac")) { snprintf(c->sensor_mac, sizeof(c->sensor_mac), "%s", v); }
        else if (!strcmp(k, "sensor_bindkey")) {
            int n = unhex(v, c->sensor_bindkey, 16);
            c->have_bindkey = (n == 16);
        }
        else if (!strcmp(k, "humidifier_mac")) { snprintf(c->humidifier_mac, sizeof(c->humidifier_mac), "%s", v); }
        else if (!strcmp(k, "humidifier_token")) {
            int n = unhex(v, c->humidifier_token, 16);
            c->have_token = (n > 0); c->token_len = n;
        }
        else if (!strcmp(k, "rh_low")) c->rh_low = atoi(v);
        else if (!strcmp(k, "rh_high")) c->rh_high = atoi(v);
        else if (!strcmp(k, "rh_stop")) c->rh_stop = atoi(v);
        else if (!strcmp(k, "poll_sec")) c->poll_sec = atoi(v);
        else if (!strcmp(k, "log")) snprintf(c->logpath, sizeof(c->logpath), "%s", v);
        else if (!strcmp(k, "plug_ip")) snprintf(c->plug_ip, sizeof(c->plug_ip), "%s", v);
        else if (!strcmp(k, "plug_token")) { int n = unhex(v, c->plug_token, 16); c->have_plug_token = (n == 16); }
        else if (!strcmp(k, "plug_did")) { c->plug_did = (unsigned int)strtoul(v, NULL, 10); c->have_plug_did = (c->plug_did != 0); }
        else if (!strcmp(k, "plug_siid")) c->plug_siid = atoi(v);
        else if (!strcmp(k, "plug_piid")) c->plug_piid = atoi(v);
        else if (!strcmp(k, "temp_off")) c->temp_off = atoi(v);
        else if (!strcmp(k, "temp_on")) c->temp_on = atoi(v);
        else if (!strcmp(k, "plug_gap_sec")) c->plug_gap_sec = atoi(v);
        else if (!strcmp(k, "state") || !strcmp(k, "state_file")) snprintf(c->state_path, sizeof(c->state_path), "%s", v);
    }
    fclose(f);
    return 0;
}

static int cmd_res(bg_t *b, int cls, int id, const uint8_t *pl, size_t plen) {
    uint8_t buf[64];
    size_t n = 0;
    int r = bg_cmd(b, cls, id, pl, plen, buf, sizeof(buf), &n, 2000);
    if (r != 0) return -1;
    uint16_t res = n >= 2 ? (uint16_t)(buf[0] | (buf[1] << 8)) : 0xffff;
    return (int)res;
}

/* 起扫描（proxy.go startScanLocked 同序） */
static int start_scan(bg_t *b) {
    cmd_res(b, 0x03, 0x03, NULL, 0); /* end_procedure：0x0181=本来就没有进行中的 procedure，忽略 */
    int r;
    r = cmd_res(b, 0x03, 0x1c, (const uint8_t[]){1}, 1);
    if (r != 0) { printf("cmd 3.1c result=0x%x\n", r); return -1; }
    r = cmd_res(b, 0x03, 0x17, (const uint8_t[]){1, 0}, 2);
    if (r != 0) { printf("cmd 3.17 result=0x%x\n", r); return -1; }
    uint8_t timing[5] = {1, 16, 0, 16, 0};
    r = cmd_res(b, 0x03, 0x16, timing, sizeof(timing));
    if (r != 0) { printf("cmd 3.16 result=0x%x\n", r); return -1; }
    r = cmd_res(b, 0x03, 0x18, (const uint8_t[]){1, 2}, 2);
    if (r != 0) { printf("cmd 3.18 result=0x%x\n", r); return -1; }
    return 0;
}

/* ---- 阶段1: scan + 解码 ---- */
static int cmd_scan(conf_t *c, int seconds) {
    bg_t bg;
    if (bg_open(&bg, c->serial) != 0) return 2;
    printf("humidctl scan: open %s ok (flow=%d)\n", c->serial, bg.flow);

    int ok = 0;
    for (int i = 0; i < 5; i++) {
        if (bg_cmd(&bg, 0x01, 0x00, NULL, 0, NULL, 0, NULL, 1000) == 0) { ok = 1; break; }
    }
    if (!ok) { printf("system_hello: NO RESPONSE\n"); bg_close(&bg); return 1; }
    printf("system_hello: ok\n");

    {   /* bt address */
        uint8_t buf[16]; size_t n = 0;
        if (bg_cmd(&bg, 0x01, 0x03, NULL, 0, buf, sizeof(buf), &n, 2000) == 0 && n >= 6) {
            char s[18]; bg_mac_str(bg_mac_u64(buf), s);
            printf("bt_address: %s\n", s);
        }
    }

    if (start_scan(&bg) != 0) { bg_close(&bg); return 1; }
    uint64_t target = mac_u64_from_str(c->sensor_mac);
    printf("scan started: %d s; target sensor_mac=%s target=0x%012llx bindkey=%s\n", seconds, c->sensor_mac, (unsigned long long)mac_u64_from_str(c->sensor_mac), c->have_bindkey ? "set" : "MISSING");

    uint64_t end = now_ms() + (uint64_t)seconds * 1000;
    int advs = 0, target_advs = 0, decoded = 0, faucet = 0;
    uint64_t seen_macs[8]; int nseen_macs = 0;
    int got_hum = 0, last_hum_dc = 0, last_temp_dc = 0;
    while (now_ms() < end) {
        int remain = (int)(end - now_ms());
        if (remain <= 0) break;
        bg_pkt_t pkt;
        int r = bg_next_pkt(&bg, remain > 500 ? 500 : remain, &pkt);
        if (r < 0) { printf("read error\n"); break; }
        if (r == 0) continue;
        if (!pkt.is_evt || pkt.cls != 0x03) continue;
        uint64_t addr = 0; int atype = 0, rssi = 0; const uint8_t *data = NULL; size_t dlen = 0;
        if (pkt.id == 0x04 && pkt.plen >= 18) { addr = bg_mac_u64(pkt.payload + 1); atype = pkt.payload[7]; rssi = (int8_t)pkt.payload[13]; data = pkt.payload + 18; dlen = pkt.plen - 18; }
        else if (pkt.id == 0x00 && pkt.plen >= 11) { addr = bg_mac_u64(pkt.payload + 2); atype = pkt.payload[8]; rssi = (int8_t)pkt.payload[0]; data = pkt.payload + 11; dlen = pkt.plen - 11; }
        else continue;
        if (dlen > 62) dlen = 62;
        advs++;
        { int k, dup = 0; for (k = 0; k < nseen_macs; k++) if (seen_macs[k] == addr) { dup = 1; break; }
          if (!dup && nseen_macs < 8) seen_macs[nseen_macs++] = addr; }
        if (addr != target) continue;
        target_advs++;
        mibeacon_t m;
        if (mibeacon_decode_adv(data, dlen, c->have_bindkey ? c->sensor_bindkey : NULL, &m) != 0) {
            printf("HUM_FAIL reason=%s adv=%s\n", m.reason ? m.reason : "?", c->have_bindkey ? "key" : "nokey");
            continue;
        }
        decoded++;
        if (m.have_hum) { got_hum = 1; last_hum_dc = m.hum_dc; }
        if (m.have_temp) last_temp_dc = m.temp_dc;
        printf("HUM ts=%llu mac=%s rssi=%d cnt=0x%02x product=0x%04x ", (unsigned long long)now_ms(), c->sensor_mac, rssi, m.counter, m.product_id);
        if (m.have_temp) printf("temp=%d.%d ", m.temp_dc / 10, (m.temp_dc < 0 ? -m.temp_dc : m.temp_dc) % 10);
        if (m.have_hum) printf("hum=%d.%d ", m.hum_dc / 10, m.hum_dc % 10);
        if (m.have_batt) printf("batt=%d ", m.batt);
        printf("enc=%d\n", m.encrypted);
        fflush(stdout);
        faucet++;
        if (got_hum && last_temp_dc) break;
    }
    if (target_advs == 0) {
        printf("DEBUG first_macs_u64:");
        for (int k = 0; k < nseen_macs; k++) printf(" 0x%012llx", (unsigned long long)seen_macs[k]);
        printf("\n");
    }
    printf("SCAN_DONE seconds=%d advs=%d target_advs=%d decoded=%d hum=%d.%d temp=%d.%d\n",
           seconds, advs, target_advs, decoded, last_hum_dc / 10, last_hum_dc % 10, last_temp_dc / 10, last_temp_dc < 0 ? -last_temp_dc % 10 : last_temp_dc % 10);
    cmd_res(&bg, 0x03, 0x03, NULL, 0);
    bg_close(&bg);
    return got_hum ? 0 : 3;
}


/* ---- 阶段2: connect + 19 步握手 + 读 4.1（只读） ---- */
static int cmd_read41(conf_t *c) {
    bg_t bg;
    if (bg_open(&bg, c->serial) != 0) return 2;
    printf("humidctl read41: open %s ok (flow=%d)\n", c->serial, bg.flow);
    int ok = 0;
    for (int i = 0; i < 5; i++) {
        if (bg_cmd(&bg, 0x01, 0x00, NULL, 0, NULL, 0, NULL, 1000) == 0) { ok = 1; break; }
    }
    if (!ok) { printf("system_hello: NO RESPONSE\n"); bg_close(&bg); return 1; }
    printf("system_hello: ok\n");
    if (!c->have_token) { printf("no humidifier_token in conf\n"); bg_close(&bg); return 2; }
    uint64_t mac = mac_u64_from_str(c->humidifier_mac);
    cmd_res(&bg, 0x03, 0x03, NULL, 0); /* end_procedure */

    int result = 1;
    int attempts = 6;
    for (int i = 0; i < attempts; i++) {
        int at = 0;
        mible_t m;
        printf("attempt %d/%d: connect addr_type=%d mac=%012llx\n", i + 1, attempts, at, (unsigned long long)mac);
        fflush(stdout);
        int r = mible_connect(&m, &bg, mac, at, 26000);
        if (r == 0) {
            printf("connected: conn=%d\n", m.conn);
            fflush(stdout);
            r = mible_login(&m, c->humidifier_token, c->token_len, 8000);
            if (r == 0) {
                printf("login ok\n");
                fflush(stdout);
                int wm = -1;
                r = mible_read41(&m, &wm, 15000);
                if (r == 0) {
                    printf("READ41 workmode=%d\n", wm);
                    result = 0;
                    mible_disconnect(&m);
                    break;
                }
                printf("read41 fail r=%d step=%d\n", r, m.last_err_step);
            } else {
                printf("login fail r=%d step=%d\n", r, m.last_err_step);
            }
        } else {
            printf("connect fail r=%d step=%d\n", r, m.last_err_step);
        }
        mible_disconnect(&m);
        if (i < attempts - 1) { printf("wait 7s before next attempt\n"); fflush(stdout); sleep(7); }
        cmd_res(&bg, 0x03, 0x03, NULL, 0);
    }
    bg_close(&bg);
    return result;
}


/* ---- 阶段3: 写 4.1 + 回读确认（target 由第二个位置参数给出：write41 <0..5>） ---- */
static int cmd_write41(conf_t *c, int target) {
    if (target < 0 || target > 5) { printf("bad target %d (0..5)\n", target); return 2; }
    bg_t bg;
    if (bg_open(&bg, c->serial) != 0) return 2;
    printf("humidctl write41: open %s ok (flow=%d) target=%d\n", c->serial, bg.flow, target);
    int ok = 0;
    for (int i = 0; i < 5; i++) { if (bg_cmd(&bg, 0x01, 0x00, NULL, 0, NULL, 0, NULL, 1000) == 0) { ok = 1; break; } }
    if (!ok) { printf("system_hello: NO RESPONSE\n"); bg_close(&bg); return 1; }
    if (!c->have_token) { printf("no humidifier_token in conf\n"); bg_close(&bg); return 2; }
    uint64_t mac = mac_u64_from_str(c->humidifier_mac);
    cmd_res(&bg, 0x03, 0x03, NULL, 0);

    int result = 1;
    for (int i = 0; i < 6; i++) {
        int at = 0;
        mible_t m;
        printf("attempt %d/6: connect addr_type=%d\n", i + 1, at);
        fflush(stdout);
        int r = mible_connect(&m, &bg, mac, at, 26000);
        if (r != 0) { printf("connect fail r=%d\n", r); mible_disconnect(&m);
            if (i < 5) { printf("wait 7s\n"); fflush(stdout); sleep(7); }
            cmd_res(&bg, 0x03, 0x03, NULL, 0);
            continue; }
        printf("connected conn=%d\n", m.conn);
        r = mible_login(&m, c->humidifier_token, c->token_len, 8000);
        if (r != 0) { printf("login fail r=%d step=%d\n", r, m.last_err_step); mible_disconnect(&m);
            if (i < 5) { printf("wait 7s\n"); sleep(7); }
            cmd_res(&bg, 0x03, 0x03, NULL, 0);
            continue; }
        printf("login ok\n");
        int wm = -1;
        r = mible_read41(&m, &wm, 15000);
        if (r == 0) {
            printf("before=%d\n", wm);
            if (wm == target) { printf("WRITE41 ok=1 already=1 target=%d observed=%d\n", target, wm); result = 0; mible_disconnect(&m); break; }
            int wr = mible_write_workmode(&m, target, 8000);
            printf("write result=%d (step=%d)\n", wr, m.last_err_step);
            if (wr == 0) {
                /* 回读等待：最多 90s，每 3s 读一次 */
                int observed = -1, ok2 = 0;
                long long t0 = now_ms();
                for (int k = 0; k < 30; k++) {
                    int w2 = -1;
                    int rr = mible_read41(&m, &w2, 8000);
                    if (rr == 0) observed = w2;
                    printf("  readback t=%llds observed=%d (rr=%d)\n", (now_ms() - t0) / 1000, observed, rr);
                    fflush(stdout);
                    if (observed == target) { ok2 = 1; break; }
                    if (m.closed) break;
                    usleep(3000000);
                }
                printf("WRITE41 ok=%d target=%d observed=%d\n", ok2, target, observed);
                if (ok2) result = 0;
                mible_disconnect(&m);
                break;
            }
        } else {
            printf("read41 fail r=%d step=%d\n", r, m.last_err_step);
        }
        mible_disconnect(&m);
        if (i < 5) { printf("wait 7s\n"); fflush(stdout); sleep(7); }
        cmd_res(&bg, 0x03, 0x03, NULL, 0);
    }
    bg_close(&bg);
    return result;
}


/* ================= 阶段3：主循环 / 策略 / 日志 ================= */
static FILE *g_log;
static void plog(const char *fmt, ...) {
    char buf[600];
    time_t t = time(NULL);
    struct tm *tm = localtime(&t);
    int n = snprintf(buf, sizeof(buf), "%04d-%02d-%02d %02d:%02d:%02d ", tm->tm_year + 1900, tm->tm_mon + 1, tm->tm_mday, tm->tm_hour, tm->tm_min, tm->tm_sec);
    va_list ap; va_start(ap, fmt);
    vsnprintf(buf + n, sizeof(buf) - (size_t)n, fmt, ap);
    va_end(ap);
    printf("%s\n", buf); fflush(stdout);
    if (g_log) { fprintf(g_log, "%s\n", buf); fflush(g_log); }
}

/* 阈值策略（与 lib/level-policy.js 一致）
 *   rh>=stopRh(58) → 0; rh>=highRh(55) → 保持(cur==0?0:cur); rh>=lowRh(50) → 2（cur>2 且 rh<52 则保持）; else → 3
 *   stepwise：一次只变一档 */
static int decide_level(const conf_t *c, int rh, int cur) {
    const int downHyst = 2, levelLow = 2, levelHigh = 3;
    int desired;
    if (rh >= c->rh_stop) desired = 0;
    else if (rh >= c->rh_high) desired = (cur == 0) ? 0 : cur;
    else if (rh >= c->rh_low) { if (cur > levelLow && rh < c->rh_low + downHyst) desired = cur; else desired = levelLow; }
    else desired = levelHigh;
    int target = desired;
    if (abs(desired - cur) > 1) target = desired > cur ? cur + 1 : cur - 1;
    return target;
}

/* 扫 30s 窗口统计 humidifier 的 adv 数；返回条数（-1=扫描配置失败），*rssi 给最后一条 */
static int scan_window_for_humi(bg_t *bg, uint64_t humi_mac, int secs, int *rssi_out) {
    if (start_scan(bg) != 0) return -1;
    int cnt = 0, rssi = 0;
    uint64_t end = now_ms() + (uint64_t)secs * 1000;
    for (;;) {
        int remain = (int)(end - now_ms());
        if (remain <= 0) break;
        bg_pkt_t pkt;
        int r = bg_next_pkt(bg, remain > 500 ? 500 : remain, &pkt);
        if (r < 0) break;
        if (r == 0) continue;
        if (!pkt.is_evt || pkt.cls != 0x03) continue;
        uint64_t addr = 0; int rr = 0;
        if (pkt.id == 0x04 && pkt.plen >= 18) { addr = bg_mac_u64(pkt.payload + 1); rr = (int8_t)pkt.payload[13]; }
        else if (pkt.id == 0x00 && pkt.plen >= 11) { addr = bg_mac_u64(pkt.payload + 2); rr = (int8_t)pkt.payload[0]; }
        else continue;
        if (addr == humi_mac) { cnt++; rssi = rr; if (cnt >= 1) break; /* ★ 命中即停（adv>=1 就 connect）：设备一出现就去连，别等第二条/窗口走完 */ }
    }
    cmd_res(bg, 0x03, 0x03, NULL, 0);
    if (rssi_out) *rssi_out = rssi;
    return cnt;
}

/* 窗口策略：30s 内 ≥2 条 humidifier adv → 立刻 connect + login；否则继续等下一个窗口。
 * connect -14（等 opened 超时）→ 回扫描等下一窗口（不死等 26s×6）。返回 0=连上已登录 */
static int connect_and_login(conf_t *c, bg_t *bg, mible_t *m, uint64_t humi_mac) {
    for (int round = 0; round < 8; round++) {
        int rssi = 0;
        int cnt = scan_window_for_humi(bg, humi_mac, 30, &rssi);
        if (cnt < 0) { plog("scan_window failed"); sleep(3); continue; }
        if (cnt < 1) { plog("window: humi adv=0 → next window"); continue; }
        /* 命中：连 3 次（每次 26s，gap 6s，addr_type=0）；失败都已 close + end_procedure */
        for (int attempt = 0; attempt < 3; attempt++) {
            plog("window: humi adv=%d rssi=%d → connect addr_type=0 (round %d attempt %d/%d)", cnt, rssi, round + 1, attempt + 1, 3);
            int cr = mible_connect(m, bg, humi_mac, 0, 26000);
            if (cr == 0) {
                plog("connected conn=%d", m->conn);
                int lr = mible_login(m, c->humidifier_token, c->token_len, 8000);
                if (lr == 0) { plog("login ok"); return 0; }
                /* 握手失败（常见 step=8 概率性）→ 断开后立刻重连再试（设备此刻还在窗口内，别等下一个窗口） */
                plog("login fail r=%d step=%d → disconnect + retry same window", lr, m->last_err_step);
                mible_disconnect(m);
            } else {
                plog("connect fail r=%d (step=%d)", cr, m->last_err_step);
            }
            if (attempt < 2) sleep(6);
        }
    }
    return -1;
}

/* 主循环（daemon） */
static int cmd_run(conf_t *c) {
    {
        /* app_monitor 只看 /tmp/bt_dont_need_startup 是否存在（见 ble-probe 笔记） */
        FILE *f = fopen("/tmp/bt_dont_need_startup", "w");
        if (f) { fputs("bgapi\n", f); fclose(f); }
    }
    g_log = fopen(c->logpath, "a");
    plog("RUN_START serial=%s poll=%ds rh_low=%d rh_high=%d rh_stop=%d log=%s", c->serial, c->poll_sec, c->rh_low, c->rh_high, c->rh_stop, c->logpath);
    uint64_t sensor_mac = mac_u64_from_str(c->sensor_mac);
    uint64_t humi_mac = mac_u64_from_str(c->humidifier_mac);

    bg_t bg;
    for (;;) {
        if (bg_open(&bg, c->serial) == 0) {
            int ok = 0;
            for (int i = 0; i < 5; i++) { if (bg_cmd(&bg, 0x01, 0x00, NULL, 0, NULL, 0, NULL, 1000) == 0) { ok = 1; break; } }
            if (ok) break;
            bg_close(&bg);
        }
        plog("serial open/hello failed → retry in 5s");
        sleep(5);
    }
    plog("system_hello ok");

    int cur = -1;
    if (state_load(c->state_path, &cur) == 0) plog("STATE_LOAD cur=%d (from %s)", cur, c->state_path);
    else { cur = -1; plog("STATE_LOAD none/invalid → cur=-1 (read 4.1 on first need)"); }
    int last_temp_dc = 0, have_last_temp = 0;
    miio_t plug;
    int plug_ok = 0, plug_on = -1;
    uint64_t plug_last_cmd_ms = 0;
    int plug_wanted = (c->plug_ip[0] && c->have_plug_token);
    for (;;) {
        /* 1) 扫描收湿度（最多 75s），同时记录 humidifier adv 数 */
        int hum_dc = -1, temp_dc = 0, humi_adv = 0, sensor_adv = 0, rssi = 0, have_temp_cycle = 0;
        if (start_scan(&bg) != 0) { plog("start_scan failed"); sleep(5); continue; }
        uint64_t end = now_ms() + 75000;
        for (;;) {
            int remain = (int)(end - now_ms());
            if (remain <= 0) break;
            bg_pkt_t pkt;
            int r = bg_next_pkt(&bg, remain > 500 ? 500 : remain, &pkt);
            if (r < 0) { plog("bg read error"); sleep(5); break; }
            if (r == 0) continue;
            if (!pkt.is_evt || pkt.cls != 0x03) continue;
            uint64_t addr = 0; const uint8_t *data = NULL; size_t dlen = 0; int rr = 0;
            if (pkt.id == 0x04 && pkt.plen >= 18) { addr = bg_mac_u64(pkt.payload + 1); rr = (int8_t)pkt.payload[13]; data = pkt.payload + 18; dlen = pkt.plen - 18; }
            else if (pkt.id == 0x00 && pkt.plen >= 11) { addr = bg_mac_u64(pkt.payload + 2); rr = (int8_t)pkt.payload[0]; data = pkt.payload + 11; dlen = pkt.plen - 11; }
            else continue;
            if (dlen > 62) dlen = 62;
            if (addr == humi_mac) humi_adv++;
            if (addr == sensor_mac) {
                sensor_adv++; rssi = rr;
                mibeacon_t m;
                if (mibeacon_decode_adv(data, dlen, c->have_bindkey ? c->sensor_bindkey : NULL, &m) == 0) {
                    if (m.have_hum) hum_dc = m.hum_dc;
                    if (m.have_temp) { temp_dc = m.temp_dc; have_temp_cycle = 1; }
                    if (hum_dc >= 0) break;
                }
            }
        }
        cmd_res(&bg, 0x03, 0x03, NULL, 0);
        if (have_temp_cycle) { last_temp_dc = temp_dc; have_last_temp = 1; }
        if (hum_dc < 0) {
            plog("RUN ts=%llu rh=null target=null cur=%d action=none result=no_humidity sensor_adv=%d humi_adv=%d", (unsigned long long)now_ms(), cur, sensor_adv, humi_adv);
            sleep(10); continue;
        }
        int rh = (hum_dc + 5) / 10;
        plog("RH rh=%d temp=%.1f cur=%d sensor_adv=%d rssi=%d humi_adv=%d", rh, have_last_temp ? last_temp_dc / 10.0 : -99.0, cur, sensor_adv, rssi, humi_adv);

        /* 温度 → 插座（miIO，UDP 54321） */
        if (plug_wanted) {
            if (!plug_ok) {
                if (miio_open(&plug, c->plug_ip, c->plug_token) == 0) {
                    if (c->have_plug_did) plug.did_override = c->plug_did;
                    int on = -1;
                    if (miio_plug_get(&plug, c->plug_siid, c->plug_piid, &on, NULL, 0, 3000) == 0) {
                        plug_ok = 1; plug_on = on;
                        plog("PLUG_INIT ip=%s siid=%d piid=%d cur=%s", c->plug_ip, c->plug_siid, c->plug_piid, on ? "on" : "off");
                    } else plog("PLUG_INIT get fail r=%d", plug.last_err);
                } else plog("PLUG_INIT open fail");
            }
            if (plug_ok && have_last_temp) {
                int target_on = plug_decide(1, last_temp_dc, plug_on, c->temp_off * 10, c->temp_on * 10);
                int act = 0, res = 0, observed = -1;
                if (target_on != plug_on) {
                    uint64_t since = plug_last_cmd_ms ? (now_ms() - plug_last_cmd_ms) : ~(uint64_t)0;
                    if (since >= (uint64_t)c->plug_gap_sec * 1000) {
                        int wr = miio_plug_set(&plug, c->plug_siid, c->plug_piid, target_on, NULL, 0, 3000);
                        if (wr == 0) { usleep(400000); miio_plug_get(&plug, c->plug_siid, c->plug_piid, &observed, NULL, 0, 3000); }
                        act = 1;
                        res = (observed == target_on);
                        if (res) plug_on = observed;
                        plug_last_cmd_ms = now_ms();
                    }
                }
                plog("PLUG ts=%llu temp=%.1f cur=%s target=%s action=%s result=%s observed=%s",
                     (unsigned long long)now_ms(), last_temp_dc / 10.0,
                     plug_on ? "on" : "off", target_on ? "on" : "off",
                     act ? (target_on ? "on" : "off") : "none",
                     act ? (res ? "ok" : "fail") : "hold",
                     observed < 0 ? "n/a" : (observed ? "on" : "off"));
            }
        }

        /* 2) 未知当前档位 → 连一次读 4.1 */
        if (cur < 0) {
            mible_t m;
            if (connect_and_login(c, &bg, &m, humi_mac) == 0) {
                int wm = -1;
                if (mible_read41(&m, &wm, 15000) == 0) { cur = wm; plog("current 4.1=%d", cur); state_save(c->state_path, cur); }
                mible_disconnect(&m);
            }
            if (cur < 0) { plog("RUN rh=%d target=null cur=-1 action=none result=cannot_read_cur", rh); sleep(5); continue; }
        }
        int target = decide_level(c, rh, cur);
        if (target == cur) {
            plog("RUN ts=%llu rh=%d target=%d cur=%d action=none result=no_change sensor_adv=%d rssi=%d humi_adv=%d", (unsigned long long)now_ms(), rh, target, cur, sensor_adv, rssi, humi_adv);
        } else {
            plog("DECISION target=%d rh=%d cur=%d → connect humidifier", target, rh, cur);
            mible_t m;
            if (connect_and_login(c, &bg, &m, humi_mac) == 0) {
                int wm = -1;
                if (mible_read41(&m, &wm, 15000) == 0) { cur = wm; state_save(c->state_path, cur); target = decide_level(c, rh, cur); }
                int action_ok = 0, observed = -1;
                if (target == cur) {
                    plog("RUN rh=%d target=%d cur=%d action=read result=no_change_after_reread", rh, target, cur);
                    action_ok = 1; observed = cur;
                } else {
                    int wr = mible_write_workmode(&m, target, 8000);
                    plog("WRITE target=%d wr=%d (step=%d)", target, wr, m.last_err_step);
                    if (wr == 0) {
                        uint64_t t0 = now_ms();
                        while (now_ms() - t0 < 90000 && !m.closed) {
                            int w2 = -1;
                            if (mible_read41(&m, &w2, 8000) == 0) observed = w2;
                            if (observed == target) break;
                            usleep(3000000);
                        }
                        if (observed == target) { cur = observed; action_ok = 1; state_save(c->state_path, cur); }
                    }
                    plog("RUN ts=%llu rh=%d target=%d cur_before=%d action=write result=%s observed=%d sensor_adv=%d rssi=%d",
                         (unsigned long long)now_ms(), rh, target, wm, action_ok ? "ok" : "FAIL", observed, sensor_adv, rssi);
                }
                mible_disconnect(&m);
            } else {
                plog("RUN ts=%llu rh=%d target=%d cur=%d action=connect_failed result=FAIL", (unsigned long long)now_ms(), rh, target, cur);
            }
        }
        plog("sleep %ds", c->poll_sec);
        sleep((unsigned)c->poll_sec);
    }
    return 0;
}

int main(int argc, char **argv) {
    const char *cmd = argc > 1 ? argv[1] : "scan";
    const char *confpath = "/data/humidctl.conf";
    int seconds = 90;
    for (int i = 2; i < argc; i++) {
        if (!strcmp(argv[i], "--conf") && i + 1 < argc) confpath = argv[++i];
        else if (isdigit((unsigned char)argv[i][0])) seconds = atoi(argv[i]);
    }
    conf_t c;
    if (load_conf(confpath, &c) != 0) {
        fprintf(stderr, "conf load failed (%s)\n", confpath);
        return 2;
    }
    if (!strcmp(cmd, "scan")) return cmd_scan(&c, seconds);
    if (!strcmp(cmd, "read41")) return cmd_read41(&c);
    if (!strcmp(cmd, "write41")) return cmd_write41(&c, seconds);
    if (!strcmp(cmd, "run")) return cmd_run(&c);
    fprintf(stderr, "unknown cmd %s (this build: scan only)\n", cmd);
    return 2;
}
