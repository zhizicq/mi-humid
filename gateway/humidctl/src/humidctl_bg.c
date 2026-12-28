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
#include "conf.h"
#include "cmdparse.h"


static time_t g_humi_last_seen = 0, g_sensor_last_seen = 0;
static int g_level42 = -1;                 /* 4.2 最近已知值 */
static char g_last_cmd[24] = "none";
static char g_last_cmd_result[16] = "";
static long g_last_cmd_ts = 0;
static int g_last_cmd_observed = -1;

static uint64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000 + (uint64_t)(ts.tv_nsec / 1000000);
}

static uint64_t mac_u64_from_str(const char *mac) {
    /* 跳过 : / - 等分隔符，只取 hex 数字（"A4:C1:38:1A:C5:73" -> 0xA4C1381AC573） */
    uint8_t b[6];
    int n = 0, hi = -1;
    for (const char *q = mac; *q && n < 6; q++) {
        int v = cf_hexval(*q);
        if (v < 0) continue;
        if (hi < 0) hi = v;
        else { b[n++] = (uint8_t)((hi << 4) | v); hi = -1; }
    }
    if (n != 6) return 0;
    uint64_t v = 0;
    for (int i = 0; i < 6; i++) v = (v << 8) | b[i];
    return v;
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
        int r = mible_connect(&m, &bg, mac, at, 55000);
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
        int r = mible_connect(&m, &bg, mac, at, 55000);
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
static int scan_window_for_humi(bg_t *bg, uint64_t humi_mac, int secs, int *rssi_out, int *nonconn_out) {
    if (start_scan(bg) != 0) return -1;
    int cnt = 0, rssi = 0, nonconn = 0;
    uint64_t end = now_ms() + (uint64_t)secs * 1000;
    for (;;) {
        int remain = (int)(end - now_ms());
        if (remain <= 0) break;
        bg_pkt_t pkt;
        int r = bg_next_pkt(bg, remain > 500 ? 500 : remain, &pkt);
        if (r < 0) break;
        if (r == 0) continue;
        if (!pkt.is_evt || pkt.cls != 0x03) continue;
        uint64_t addr = 0; int rr = 0, evt = 0, ext = 0;
        if (pkt.id == 0x04 && pkt.plen >= 18) { ext = 1; addr = bg_mac_u64(pkt.payload + 1); rr = (int8_t)pkt.payload[13]; evt = pkt.payload[0]; }
        else if (pkt.id == 0x00 && pkt.plen >= 11) { ext = 0; addr = bg_mac_u64(pkt.payload + 2); rr = (int8_t)pkt.payload[0]; evt = pkt.payload[1]; }
        else continue;
        if (addr != humi_mac) continue;
        g_humi_last_seen = time(NULL);
        /* packet_type（Silabs BGAPI：bits0..2 是枚举，不是 HCI 位域）：
         *   000=Connectable scannable undirected / 001=Connectable undirected / 010=Scannable undirected
         *   011=Non-connectable non-scannable / 100=Scan Response；bit7=1 表示 extended PDUs
         * → 0x00 = connectable（可连）！见 docs.silabs.com/bluetooth/2.10/bluetooth-api/le-gap */
        int pt = evt & 7;
        int connectable = (pt == 0 || pt == 1);   /* 000/001 才可连 */
        if (connectable) { cnt++; rssi = rr; if (cnt >= 1) break; }
        else nonconn++;
    }
    cmd_res(bg, 0x03, 0x03, NULL, 0);
    if (rssi_out) *rssi_out = rssi;
    if (nonconn_out) *nonconn_out = nonconn;
    return cnt;
}

/* 窗口策略：30s 内 ≥2 条 humidifier adv → 立刻 connect + login；否则继续等下一个窗口。
 * connect -14（等 opened 超时）→ 回扫描等下一窗口（不死等 26s×6）。返回 0=连上已登录 */
static int connect_and_login(conf_t *c, bg_t *bg, mible_t *m, uint64_t humi_mac) {
    for (int round = 0; round < 8; round++) {
        int rssi = 0, nonconn = 0;
        int cnt = scan_window_for_humi(bg, humi_mac, 30, &rssi, &nonconn);
        if (cnt < 0) { plog("scan_window failed"); sleep(3); continue; }
        if (cnt < 1) { plog("window: humi connectable adv=0 (nonconn=%d) → next window", nonconn); continue; }
        /* 命中：连 3 次（每次 26s，gap 6s，addr_type=0）；失败都已 close + end_procedure */
        for (int attempt = 0; attempt < 3; attempt++) {
            plog("window: humi adv=%d rssi=%d → connect addr_type=0 (round %d attempt %d/%d)", cnt, rssi, round + 1, attempt + 1, 3);
            int cr = mible_connect(m, bg, humi_mac, 0, 55000);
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


/* 命令文件（/var/run/humidctl.cmd）：workmode= / level=；一次执行、执行后文件已删 */
static int process_cmdfile(conf_t *c, bg_t *bg, uint64_t humi_mac, int *cur) {
    cmd_t cmd;
    if (cmd_load(c->cmdfile, &cmd) != 1) return 0;
    snprintf(g_last_cmd, sizeof(g_last_cmd), "%s", cmd.workmode >= 0 ? "workmode" : "level");
    g_last_cmd_ts = (long)time(NULL);
    g_last_cmd_result[0] = 0;
    g_last_cmd_observed = -1;
    plog("CMD received workmode=%d level=%d", cmd.workmode, cmd.level);
    mible_t m;
    if (connect_and_login(c, bg, &m, humi_mac) != 0) {
        plog("CMD %s result=fail reason=connect", g_last_cmd);
        snprintf(g_last_cmd_result, sizeof(g_last_cmd_result), "fail");
        return 1;
    }
    mible_props_t pr;
    if (mible_read_props(&m, &pr, 15000) == 0) {
        if (pr.have[1]) *cur = pr.val[1];
        if (pr.have[2]) g_level42 = pr.val[2];
        state_save(c->state_path, *cur);
    }
    int all_ok = 1;
    if (cmd.workmode >= 0) {
        int wr = mible_write_workmode(&m, cmd.workmode, 8000);
        int obs = -1;
        if (wr == 0) {
            uint64_t t0 = now_ms();
            while (now_ms() - t0 < 30000 && !m.closed) {
                mible_props_t p2;
                if (mible_read_props(&m, &p2, 8000) == 0) {
                    if (p2.have[1]) obs = p2.val[1];
                    if (p2.have[2]) g_level42 = p2.val[2];
                }
                if (obs == cmd.workmode) break;
            }
        }
        int ok1 = (obs == cmd.workmode);
        plog("CMD workmode=%d result=%s observed=%d wr=%d (step=%d)", cmd.workmode, ok1 ? "ok" : "fail", obs, wr, m.last_err_step);
        if (ok1) { *cur = obs; state_save(c->state_path, *cur); } else all_ok = 0;
        g_last_cmd_observed = obs;
    }
    if (cmd.level >= 0) {
        int wr = mible_write_u8(&m, 4, 2, cmd.level, 8000);
        int obs = -1;
        if (wr == 0) {
            uint64_t t0 = now_ms();
            while (now_ms() - t0 < 30000 && !m.closed) {
                mible_props_t p2;
                if (mible_read_props(&m, &p2, 8000) == 0) {
                    if (p2.have[2]) obs = p2.val[2];
                    if (p2.have[1]) *cur = p2.val[1];
                }
                if (obs == cmd.level) break;
            }
        }
        int ok2 = (obs == cmd.level);
        plog("CMD level=%d result=%s observed=%d wr=%d (step=%d)", cmd.level, ok2 ? "ok" : "fail", obs, wr, m.last_err_step);
        if (ok2) { g_level42 = obs; state_save(c->state_path, *cur); } else all_ok = 0;
        g_last_cmd_observed = obs;
    }
    snprintf(g_last_cmd_result, sizeof(g_last_cmd_result), "%s", all_ok ? "ok" : "fail");
    mible_disconnect(&m);
    return 1;
}

/* 状态文件（网页面板读）：单行 key=value；原子写；/var/run 不可写时回退 /tmp/humidctl.status */
static void write_status(const conf_t *c, int rh, int cur, int plug_on, int plug_ok,
                         int temp_dc, int have_temp, int sensor_adv, int humi_adv, int rssi) {
    if (!c->status_path[0]) return;
    char path[160];
    snprintf(path, sizeof(path), "%s", c->status_path);
    char tmp[200];
    snprintf(tmp, sizeof(tmp), "%s.tmp", path);
    FILE *f = fopen(tmp, "w");
    if (!f) {
        snprintf(path, sizeof(path), "/tmp/humidctl.status");
        snprintf(tmp, sizeof(tmp), "%s.tmp", path);
        f = fopen(tmp, "w");
        if (!f) return;
    }
    {
        char tsbuf[16];
        if (have_temp) snprintf(tsbuf, sizeof(tsbuf), "%.1f", temp_dc / 10.0);
        else snprintf(tsbuf, sizeof(tsbuf), "unknown");
        fprintf(f, "ts=%ld rh=%d temp=%s cur=%d plug=%s auto_humidifier=%d auto_plug=%d sensor_adv=%d humi_adv=%d rssi=%d rh_low=%d rh_high=%d rh_stop=%d temp_off=%d temp_on=%d humi_last_seen=%ld sensor_last_seen=%ld level=%d last_cmd=%s last_cmd_result=%s last_cmd_ts=%ld last_cmd_observed=%d\n",
            (long)time(NULL), rh, tsbuf, cur,
            plug_ok ? (plug_on ? "on" : "off") : "unknown",
            c->auto_humidifier, c->auto_plug, sensor_adv, humi_adv, rssi,
            c->rh_low, c->rh_high, c->rh_stop, c->temp_off, c->temp_on,
            (long)g_humi_last_seen, (long)g_sensor_last_seen, g_level42,
            g_last_cmd, g_last_cmd_result, g_last_cmd_ts, g_last_cmd_observed);
    }
    fclose(f);
    rename(tmp, path);
}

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
    for (;;) {
        {   /* 每轮重读 conf：网页改阈值/开关立即生效（失败保留旧值） */
            conf_t nc;
            if (load_conf(c->path, &nc) == 0) {
                int oh = c->auto_humidifier, op = c->auto_plug;
                *c = nc;
                if (c->auto_humidifier != oh || c->auto_plug != op)
                    plog("CONF_RELOAD auto_humidifier=%d auto_plug=%d", c->auto_humidifier, c->auto_plug);
            } else {
                plog("CONF_RELOAD failed (keep previous)");
            }
        }
        int plug_wanted = (c->plug_ip[0] && c->have_plug_token);
        process_cmdfile(c, &bg, humi_mac, &cur);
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
            if (addr == humi_mac) { humi_adv++; g_humi_last_seen = time(NULL); }
            if (addr == sensor_mac) {
                sensor_adv++; rssi = rr; g_sensor_last_seen = time(NULL);
                mibeacon_t m;
                if (mibeacon_decode_adv(data, dlen, c->have_bindkey ? c->sensor_bindkey : NULL, &m) == 0) {
                    if (m.have_hum) hum_dc = m.hum_dc;
                    if (m.have_temp) { temp_dc = m.temp_dc; have_temp_cycle = 1; }
                    if (hum_dc >= 0 && have_temp_cycle) break; /* 湿度+温度都拿到才跳出；仍受 75s 超时约束 */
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
        {
            char rht[16];
            if (have_last_temp) snprintf(rht, sizeof(rht), "%.1f", last_temp_dc / 10.0);
            else snprintf(rht, sizeof(rht), "unknown");
            plog("RH rh=%d temp=%s cur=%d sensor_adv=%d rssi=%d humi_adv=%d", rh, rht, cur, sensor_adv, rssi, humi_adv);
        }

        /* 温度 → 插座（miIO，UDP 54321） */
        if (plug_wanted && !c->auto_plug) {
            char ptbuf[16];
            if (have_last_temp) snprintf(ptbuf, sizeof(ptbuf), "%.1f", last_temp_dc / 10.0);
            else snprintf(ptbuf, sizeof(ptbuf), "unknown");
            plog("PLUG ts=%llu temp=%s cur=%s action=none result=feature_disabled",
                 (unsigned long long)now_ms(), ptbuf,
                 plug_ok ? (plug_on ? "on" : "off") : "unknown");
        }
        if (plug_wanted && c->auto_plug) {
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

        if (!c->auto_humidifier) {
            plog("RUN ts=%llu rh=%d target=null cur=%d action=none result=humidifier_disabled", (unsigned long long)now_ms(), rh, cur);
        } else {
        /* 2) 未知当前档位 → 连一次读 4.1 */
        if (cur < 0) {
            mible_t m;
            if (connect_and_login(c, &bg, &m, humi_mac) == 0) {
                int wm = -1;
                {
                    mible_props_t pr;
                    if (mible_read_props(&m, &pr, 15000) == 0) {
                        cur = pr.val[1]; wm = cur;
                        if (pr.have[2]) g_level42 = pr.val[2];
                        plog("current 4.1=%d level42=%d", cur, pr.have[2] ? pr.val[2] : -1);
                        state_save(c->state_path, cur);
                    }
                }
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
                {
                    mible_props_t pr;
                    if (mible_read_props(&m, &pr, 15000) == 0) {
                        cur = pr.val[1]; wm = cur;
                        if (pr.have[2]) g_level42 = pr.val[2];
                        state_save(c->state_path, cur);
                        target = decide_level(c, rh, cur);
                    }
                }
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
                            { mible_props_t p2; if (mible_read_props(&m, &p2, 8000) == 0) { observed = p2.val[1]; if (p2.have[2]) g_level42 = p2.val[2]; } }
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
        } /* end auto_humidifier */
        write_status(c, rh, cur, plug_on, plug_ok, last_temp_dc, have_last_temp, sensor_adv, humi_adv, rssi);
        plog("sleep %ds", c->poll_sec);
        { int poll = c->poll_sec; if (poll < 1) poll = 1;
          for (int s2 = 0; s2 < poll; s2++) {
              if (process_cmdfile(c, &bg, humi_mac, &cur)) break;
              sleep(1);
          } }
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
