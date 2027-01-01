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
#include "health.h"
#include "retry.h"


static time_t g_humi_last_seen = 0, g_sensor_last_seen = 0;
static time_t g_last_read_ts = 0;   /* 最近一次成功读 4.x 快照的时间 */
static mible_props_t g_props;   /* 最近一次成功读到的 4.x 快照（跨轮保留）：4.1 workmode、4.2 level、4.3、4.4、4.6、4.8 battery、4.9 charging、4.10 … */
static void props_merge(const mible_props_t *p) {
    if (!p) return;
    for (int i = 0; i < 32; i++) if (p->have[i]) { g_props.have[i] = 1; g_props.val[i] = p->val[i]; }
    g_last_read_ts = time(NULL); /* 每次成功读快照就刷新 last_read_ts */
}
static char g_last_cmd[24] = "none";
static char g_last_cmd_result[16] = "";
static long g_last_cmd_ts = 0;
static int g_last_cmd_observed = -1;
static int g_rh = -1, g_cur = -1, g_plug_on = -1, g_plug_ok = 0;
static int g_temp_dc = 0, g_have_temp = 0, g_sensor_adv = 0, g_humi_adv = 0, g_rssi = 0;
static int g_busy = 0;           /* 1=正在处理命令（连接重试中） */
static time_t g_last_health_ts = 0; /* 最近一次健康检查的时间 */
static conf_t *g_conf = NULL;
static void status_now(void);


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
        if (r == 0) { mible_tick(); continue; }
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
static int connect_and_login(conf_t *c, bg_t *bg, mible_t *m, uint64_t humi_mac, int budget_sec) {
    uint64_t stop_at = 0;
    if (budget_sec > 0) stop_at = now_ms() + (uint64_t)budget_sec * 1000;
    for (int round = 0; round < 8; round++) {
        if (stop_at && now_ms() >= stop_at) { plog("connect budget (%ds) exhausted → give up", budget_sec); break; }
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
                g_humi_last_seen = time(NULL); /* 连上 = 设备确实活着 */
                status_now();
                if (stop_at && now_ms() >= stop_at) { mible_disconnect(m); plog("connect budget (%ds) exhausted → give up", budget_sec); break; }
                int lr = mible_login(m, c->humidifier_token, c->token_len, 8000);
                if (lr == 0) { plog("login ok"); g_humi_last_seen = time(NULL); status_now(); return 0; }
                /* 握手失败（常见 step=8 概率性）→ 断开后立刻重连再试（设备此刻还在窗口内，别等下一个窗口） */
                plog("login fail r=%d step=%d → disconnect + retry same window", lr, m->last_err_step);
                mible_disconnect(m);
            } else {
                plog("connect fail r=%d (step=%d)", cr, m->last_err_step);
            }
            status_now();
            if (attempt < 2) sleep(6);
        }
    }
    return -1;
}

/* 主循环（daemon） */


/* 命令文件（/var/run/humidctl.cmd）：workmode= / level=；一次执行、执行后文件已删 */
/* ================= 命令重试队列（pending + 退避 + 连续失败 reset） ================= */
static int g_pend_active = 0;         /* 1=有 pending 命令 */
static cmd_t g_pend_cmd;
static int g_pend_attempts = 0;       /* 已尝试次数（status cmd_attempts） */
static long g_pend_first_ts = 0;      /* 首次收到该命令的时间（总预算基准） */
static long g_pend_next_ts = 0;       /* 下一次可重试的 unix 时间（status cmd_next_retry_ts） */
static char g_pend_desc[64] = "none";
static int g_consec_connect_fails = 0; /* 连续 connect 失败计数（auto+cmd 共用） */

#define CMD_RC_OK 0
#define CMD_RC_CONNFAIL 1
#define CMD_RC_FAIL 2

static const char *cmd_name_of(const cmd_t *cmd) {
    return cmd->workmode >= 0 ? "workmode" : cmd->level >= 0 ? "level" : cmd->targethum >= 0 ? "targethum" :
           cmd->timer >= 0 ? "timer" : cmd->repeat >= 0 ? "repeat" : "refresh";
}

static void cmd_desc_of(const cmd_t *cmd, char *out, size_t n) {
    size_t off = 0;
    out[0] = 0;
#define ADDF(k, v) do { if (off < n) off += (size_t)snprintf(out + off, n - off, "%s%s=%d", off ? "," : "", k, v); } while (0)
    if (cmd->workmode >= 0) ADDF("workmode", cmd->workmode);
    if (cmd->level >= 0) ADDF("level", cmd->level);
    if (cmd->targethum >= 0) ADDF("targethum", cmd->targethum);
    if (cmd->timer >= 0) ADDF("timer", cmd->timer);
    if (cmd->repeat >= 0) ADDF("repeat", cmd->repeat);
    if (cmd->refresh > 0) ADDF("refresh", cmd->refresh);
#undef ADDF
    if (!out[0]) snprintf(out, n, "none");
}

/* reset 蓝牙芯片：bg_close → reset 脚本 → sleep 4 → bg_open + hello（重试若干次）。
 * 期间 busy=1、status 持续刷新；结束后恢复原 busy。 */
static void bt_reset(conf_t *c, bg_t *bg, const char *why) {
    int prev_busy = g_busy;
    plog("BT_RESET (after %d connect fails) → reset chip + retry (%s)", g_consec_connect_fails, why);
    g_busy = 1;
    status_now();
    bg_close(bg);
    int rc = system(c->reset_cmd);
    plog("BT_RESET cmd rc=%d [%s]", rc, c->reset_cmd);
    sleep(4);
    int ok = 0;
    for (int i = 0; i < 8 && !ok; i++) {
        if (bg_open(bg, c->serial) == 0) {
            for (int k = 0; k < 5; k++) {
                if (bg_cmd(bg, 0x01, 0x00, NULL, 0, NULL, 0, NULL, 1000) == 0) { ok = 1; break; }
                sleep(1);
            }
            if (!ok) bg_close(bg);
        }
        if (!ok) sleep(2);
    }
    plog("BT_RESET reinit %s", ok ? "ok (hello)" : "FAILED");
    g_busy = prev_busy;
    status_now();
}

/* connect_and_login + 连续失败计数：连续失败达到 reset_after（>0）→ 自动 reset 一次并清零计数 */
static int connect_tracked(conf_t *c, bg_t *bg, mible_t *m, uint64_t humi_mac, int budget_sec, const char *why) {
    int r = connect_and_login(c, bg, m, humi_mac, budget_sec);
    if (r == 0) { g_consec_connect_fails = 0; return 0; }
    int do_reset = 0;
    int prev = g_consec_connect_fails;
    int after = retry_on_connect_fail(prev, c->reset_after, &do_reset);
    int shown = do_reset ? prev + 1 : after;
    plog("CONNECT_FAIL why=%s consec=%d/%d%s", why, shown, c->reset_after, do_reset ? " → BT_RESET" : "");
    if (do_reset) {
        g_consec_connect_fails = shown;
        bt_reset(c, bg, why);
        g_consec_connect_fails = 0;
    } else {
        g_consec_connect_fails = after;
    }
    return r;
}

/* 执行一次命令（不处理 pending/重试）：返回 CMD_RC_OK / CMD_RC_CONNFAIL（连接类，可重试）/ CMD_RC_FAIL（非连接类，终止） */
static int cmd_exec_once(conf_t *c, bg_t *bg, uint64_t humi_mac, int *cur, const cmd_t *cmd) {
    g_busy = 1;
    status_now();
    mible_t m;
    if (connect_tracked(c, bg, &m, humi_mac, 180, "cmd") != 0) {
        g_busy = 0;
        status_now();
        return CMD_RC_CONNFAIL;
    }
    mible_props_t pr;
    int read_ok = 0;
    if (mible_read_props(&m, &pr, 15000) == 0) {
        if (pr.have[1]) { *cur = pr.val[1]; g_cur = *cur; }
        props_merge(&pr);
        state_save(c->state_path, *cur);
        read_ok = 1;
        status_now();
    }
    if (cmd->workmode < 0 && cmd->level < 0 && cmd->targethum < 0 && cmd->timer < 0 && cmd->repeat < 0) {
        /* 纯 refresh：只刷新快照（无任何写命令时） */
        plog("CMD refresh result=%s cur=%d level=%d", read_ok ? "ok" : "fail", *cur,
             g_props.have[2] ? g_props.val[2] : -1);
        mible_disconnect(&m);
        g_busy = 0;
        status_now();
        return read_ok ? CMD_RC_OK : CMD_RC_FAIL;
    }
    int all_ok = 1;
    if (cmd->workmode >= 0) {
        int wr = mible_write_workmode(&m, cmd->workmode, 8000);
        int obs = -1;
        if (wr == 0) {
            uint64_t t0 = now_ms();
            while (now_ms() - t0 < 30000 && !m.closed) {
                mible_props_t p2;
                if (mible_read_props(&m, &p2, 8000) == 0) {
                    if (p2.have[1]) obs = p2.val[1];
                    props_merge(&p2);
                }
                if (obs == cmd->workmode) break;
            }
        }
        int ok1 = (obs == cmd->workmode);
        plog("CMD workmode=%d result=%s observed=%d wr=%d (step=%d)", cmd->workmode, ok1 ? "ok" : "fail", obs, wr, m.last_err_step);
        if (ok1) { *cur = obs; state_save(c->state_path, *cur); } else all_ok = 0;
        g_last_cmd_observed = obs;
    }
    if (cmd->level >= 0) {
        int wr = mible_write_u8(&m, 4, 2, cmd->level, 8000);
        int obs = -1;
        if (wr == 0) {
            uint64_t t0 = now_ms();
            while (now_ms() - t0 < 30000 && !m.closed) {
                mible_props_t p2;
                if (mible_read_props(&m, &p2, 8000) == 0) {
                    if (p2.have[2]) obs = p2.val[2];
                    if (p2.have[1]) *cur = p2.val[1];
                }
                if (obs == cmd->level) break;
            }
        }
        int ok2 = (obs == cmd->level);
        plog("CMD level=%d result=%s observed=%d wr=%d (step=%d)", cmd->level, ok2 ? "ok" : "fail", obs, wr, m.last_err_step);
        if (ok2) { g_props.have[2] = 1; g_props.val[2] = obs; state_save(c->state_path, *cur); } else all_ok = 0;
        g_last_cmd_observed = obs;
    }
    /* 4.3 目标湿度（u8 0..100） */
    if (cmd->targethum >= 0) {
        int wr = mible_write_u8(&m, 4, 3, cmd->targethum, 8000);
        int obs = -1;
        if (wr == 0) {
            uint64_t t0 = now_ms();
            while (now_ms() - t0 < 30000 && !m.closed) {
                mible_props_t p2;
                if (mible_read_props(&m, &p2, 8000) == 0) { props_merge(&p2); if (p2.have[3]) obs = p2.val[3]; }
                if (obs == cmd->targethum) break;
            }
        }
        int ok3 = (wr == 0) && (obs < 0 || obs == cmd->targethum);
        plog("CMD targethum=%d result=%s observed=%d wr=%d (step=%d)", cmd->targethum, ok3 ? "ok" : "fail", obs, wr, m.last_err_step);
        if (obs >= 0) { g_props.have[3] = 1; g_props.val[3] = obs; }
        if (!ok3) all_ok = 0;
        g_last_cmd_observed = obs;
    }
    /* 4.5 定时工作（u16 1..4095，实测 12-bit） */
    if (cmd->timer >= 0) {
        int wr = mible_write_prop(&m, 4, 5, 0x30, (uint32_t)cmd->timer, 8000);
        int obs = -1;
        if (wr == 0) {
            uint64_t t0 = now_ms();
            while (now_ms() - t0 < 30000 && !m.closed) {
                mible_props_t p2;
                if (mible_read_props(&m, &p2, 8000) == 0) { props_merge(&p2); if (p2.have[5]) obs = p2.val[5]; }
                if (obs == cmd->timer) break;
            }
        }
        int ok4 = (wr == 0) && (obs < 0 || obs == cmd->timer);
        plog("CMD timer=%d result=%s observed=%d wr=%d (step=%d)", cmd->timer, ok4 ? "ok" : "fail", obs, wr, m.last_err_step);
        if (obs >= 0) { g_props.have[5] = 1; g_props.val[5] = obs; }
        if (!ok4) all_ok = 0;
        g_last_cmd_observed = obs;
    }
    /* 4.6 重复（u8 0..255） */
    if (cmd->repeat >= 0) {
        int wr = mible_write_u8(&m, 4, 6, cmd->repeat, 8000);
        int obs = -1;
        if (wr == 0) {
            uint64_t t0 = now_ms();
            while (now_ms() - t0 < 30000 && !m.closed) {
                mible_props_t p2;
                if (mible_read_props(&m, &p2, 8000) == 0) { props_merge(&p2); if (p2.have[6]) obs = p2.val[6]; }
                if (obs == cmd->repeat) break;
            }
        }
        int ok5 = (wr == 0) && (obs < 0 || obs == cmd->repeat);
        plog("CMD repeat=%d result=%s observed=%d wr=%d (step=%d)", cmd->repeat, ok5 ? "ok" : "fail", obs, wr, m.last_err_step);
        if (obs >= 0) { g_props.have[6] = 1; g_props.val[6] = obs; }
        if (!ok5) all_ok = 0;
        g_last_cmd_observed = obs;
    }
    mible_disconnect(&m);
    g_cur = *cur;
    g_busy = 0;
    status_now();
    return all_ok ? CMD_RC_OK : CMD_RC_FAIL;
}

/* 命令服务：每次调用（主循环开头 + sleep 每 1s 切片）：
 *   1) 读命令文件（若有新命令 → 覆盖 pending，立即尝试）
 *   2) 若 pending 且到点 → 尝试一次；连接类失败 → 退避重试 / 达上限（次数或总预算）放弃
 * 返回 1 表示本次调用做了尝试（sleep 切片里据此跳出继续主循环）。 */
static int cmdfile_service(conf_t *c, bg_t *bg, uint64_t humi_mac, int *cur) {
    cmd_t nc;
    if (cmd_load(c->cmdfile, &nc) == 1) {
        if (g_pend_active) plog("CMD override pending [%s] → new cmd", g_pend_desc);
        g_pend_cmd = nc;
        g_pend_active = 1;
        g_pend_attempts = 0;
        g_pend_first_ts = (long)time(NULL);
        g_pend_next_ts = g_pend_first_ts;
        cmd_desc_of(&nc, g_pend_desc, sizeof(g_pend_desc));
        snprintf(g_last_cmd, sizeof(g_last_cmd), "%s", cmd_name_of(&nc));
        g_last_cmd_ts = (long)time(NULL);
        g_last_cmd_observed = -1;
        plog("CMD received workmode=%d level=%d refresh=%d targethum=%d timer=%d repeat=%d pending=[%s]",
             nc.workmode, nc.level, nc.refresh, nc.targethum, nc.timer, nc.repeat, g_pend_desc);
        snprintf(g_last_cmd_result, sizeof(g_last_cmd_result), "pending");
        status_now();
    }
    if (!g_pend_active) return 0;
    long now = (long)time(NULL);
    if (now < g_pend_next_ts) return 0;

    const char *name = cmd_name_of(&g_pend_cmd);
    g_pend_attempts++;
    plog("CMD %s attempt=%d/%d [%s]", name, g_pend_attempts, c->cmd_max_attempts, g_pend_desc);
    int rc = cmd_exec_once(c, bg, humi_mac, cur, &g_pend_cmd);
    now = (long)time(NULL); /* ★ 重新取当前时间：exec 可能耗时数分钟（不能用尝试开始时的 now 算 next_retry_ts） */
    if (rc == CMD_RC_OK) {
        g_pend_active = 0;
        snprintf(g_last_cmd_result, sizeof(g_last_cmd_result), "ok");
        plog("CMD %s result=ok attempts=%d [%s]", name, g_pend_attempts, g_pend_desc);
        status_now();
        return 1;
    }
    if (rc == CMD_RC_FAIL) {
        g_pend_active = 0;
        snprintf(g_last_cmd_result, sizeof(g_last_cmd_result), "fail");
        plog("CMD %s result=fail attempts=%d reason=non_connect [%s]", name, g_pend_attempts, g_pend_desc);
        status_now();
        return 1;
    }
    /* CMD_RC_CONNFAIL：连接类失败 → 预算内保留 pending 并退避 */
    long elapsed = now - g_pend_first_ts;
    if (retry_should_give_up(g_pend_attempts, c->cmd_max_attempts, elapsed, c->cmd_retry_budget)) {
        g_pend_active = 0;
        snprintf(g_last_cmd_result, sizeof(g_last_cmd_result), "fail");
        plog("CMD %s result=fail reason=connect attempts=%d gave_up elapsed=%lds [%s]", name, g_pend_attempts, elapsed, g_pend_desc);
        g_pend_next_ts = 0;
        status_now();
        return 1;
    }
    int delay = retry_backoff_sec(g_pend_attempts);
    g_pend_next_ts = now + delay;
    snprintf(g_last_cmd_result, sizeof(g_last_cmd_result), "pending");
    plog("CMD %s result=pending attempts=%d reason=connect next_retry_in=%ds", name, g_pend_attempts, delay);
    status_now();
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
        fprintf(f, "ts=%ld rh=%d temp=%s cur=%d busy=%d plug=%s auto_humidifier=%d auto_plug=%d sensor_adv=%d humi_adv=%d rssi=%d rh_low=%d rh_high=%d rh_stop=%d temp_off=%d temp_on=%d humi_last_seen=%ld sensor_last_seen=%ld last_read_ts=%ld last_health_ts=%ld level=%d battery=%d charging=%d light44=%d displayrh410=%d repeat46=%d targethum43=%d timer45=%d last_cmd=%s last_cmd_result=%s last_cmd_ts=%ld last_cmd_observed=%d pending_cmd=%s cmd_attempts=%d cmd_next_retry_ts=%ld\n",
            (long)time(NULL), rh, tsbuf, cur, g_busy,
            plug_ok ? (plug_on ? "on" : "off") : "unknown",
            c->auto_humidifier, c->auto_plug, sensor_adv, humi_adv, rssi,
            c->rh_low, c->rh_high, c->rh_stop, c->temp_off, c->temp_on,
            (long)g_humi_last_seen, (long)g_sensor_last_seen, (long)g_last_read_ts, (long)g_last_health_ts,
            g_props.have[2] ? g_props.val[2] : -1,
            g_props.have[8] ? g_props.val[8] : -1,
            g_props.have[9] ? g_props.val[9] : -1,
            g_props.have[4] ? g_props.val[4] : -1,
            g_props.have[10] ? g_props.val[10] : -1,
            g_props.have[6] ? g_props.val[6] : -1,
            g_props.have[3] ? g_props.val[3] : -1,
            g_props.have[5] ? g_props.val[5] : -1,
            g_last_cmd, g_last_cmd_result, g_last_cmd_ts, g_last_cmd_observed,
            g_pend_active ? g_pend_desc : "none", g_pend_attempts, g_pend_active ? g_pend_next_ts : 0L);
    }
    fclose(f);
    rename(tmp, path);
}


/* 定时健康检查：连一次加湿器读 4.1；若 4.1==0（自动停止）且策略 target>0 → 写回 target。
 * 由主循环按 c->health_sec 周期触发；auto_humidifier=0 时跳过。 */
static void health_check(conf_t *c, bg_t *bg, uint64_t humi_mac, int *cur) {
    if (!c->auto_humidifier) { plog("HEALTH skip auto_humidifier=0"); return; }
    plog("HEALTH start (health_sec=%d) cur=%d rh=%d", c->health_sec, *cur, g_rh);
    g_busy = 1;
    status_now();
    mible_t m;
    if (connect_tracked(c, bg, &m, humi_mac, 180, "health") != 0) {
        plog("HEALTH result=fail reason=connect");
        g_busy = 0;
        g_last_health_ts = time(NULL);
        status_now();
        return;
    }
    mible_props_t pr;
    int read_ok = 0;
    if (mible_read_props(&m, &pr, 15000) == 0) {
        if (pr.have[1]) { *cur = pr.val[1]; g_cur = *cur; }
        props_merge(&pr);
        state_save(c->state_path, *cur);
        read_ok = 1;
    }
    if (!read_ok) {
        plog("HEALTH result=fail reason=read cur=%d", *cur);
        mible_disconnect(&m);
        g_busy = 0;
        g_last_health_ts = time(NULL);
        status_now();
        return;
    }
    int cur_now = *cur;
    int rh = g_rh;
    if (rh < 0) {
        plog("HEALTH cur=%d rh=unknown → no action", cur_now);
    } else {
        int target = decide_level(c, rh, cur_now);
        if (health_should_reopen(cur_now, target)) {
            int wr = mible_write_workmode(&m, target, 8000);
            int obs = -1;
            if (wr == 0) {
                uint64_t t0 = now_ms();
                while (now_ms() - t0 < 30000 && !m.closed) {
                    mible_props_t p2;
                    if (mible_read_props(&m, &p2, 8000) == 0) {
                        props_merge(&p2);
                        if (p2.have[1]) obs = p2.val[1];
                    }
                    if (obs == target) break;
                }
            }
            int ok = (obs == target);
            if (ok) { *cur = obs; g_cur = obs; state_save(c->state_path, obs); }
            plog("HEALTH stopped→reopen target=%d result=%s observed=%d wr=%d (step=%d)", target, ok ? "ok" : "fail", obs, wr, m.last_err_step);
        } else {
            plog("HEALTH cur=%d ok (target=%d, rh=%d)", cur_now, target, rh);
        }
    }
    mible_disconnect(&m);
    g_busy = 0;
    g_last_health_ts = time(NULL);
    status_now();
}

/* 用全局快照随时写 status（命令/连接期间的 tick 也走这里） */
static void status_now(void) {
    if (!g_conf) return;
    write_status(g_conf, g_rh, g_cur, g_plug_on, g_plug_ok, g_temp_dc, g_have_temp, g_sensor_adv, g_humi_adv, g_rssi);
}

static int cmd_run(conf_t *c) {
    g_conf = c;
    mible_set_tick(status_now);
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
        cmdfile_service(c, &bg, humi_mac, &cur);
        {
            time_t nowh = time(NULL);
            if (c->health_sec > 0 && (g_last_health_ts == 0 || (long)nowh - (long)g_last_health_ts >= (long)c->health_sec)) {
                health_check(c, &bg, humi_mac, &cur);
            }
        }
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
            if (r == 0) { mible_tick(); continue; }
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
            if (connect_tracked(c, &bg, &m, humi_mac, 0, "read-cur") == 0) {
                int wm = -1;
                {
                    mible_props_t pr;
                    if (mible_read_props(&m, &pr, 15000) == 0) {
                        cur = pr.val[1]; wm = cur;
                        props_merge(&pr);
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
            if (connect_tracked(c, &bg, &m, humi_mac, 0, "write") == 0) {
                int wm = -1;
                {
                    mible_props_t pr;
                    if (mible_read_props(&m, &pr, 15000) == 0) {
                        cur = pr.val[1]; wm = cur;
                        props_merge(&pr);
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
                            { mible_props_t p2; if (mible_read_props(&m, &p2, 8000) == 0) { observed = p2.val[1]; props_merge(&p2); } }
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
        g_rh = rh; g_cur = cur; g_plug_on = plug_on; g_plug_ok = plug_ok;
        g_temp_dc = last_temp_dc; g_have_temp = have_last_temp;
        g_sensor_adv = sensor_adv; g_humi_adv = humi_adv; g_rssi = rssi;
        write_status(c, rh, cur, plug_on, plug_ok, last_temp_dc, have_last_temp, sensor_adv, humi_adv, rssi);
        plog("sleep %ds", c->poll_sec);
        { int poll = c->poll_sec; if (poll < 1) poll = 1;
          for (int s2 = 0; s2 < poll; s2++) {
              if (cmdfile_service(c, &bg, humi_mac, &cur)) break;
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
