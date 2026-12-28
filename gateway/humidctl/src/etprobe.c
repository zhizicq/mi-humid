/*
 * etprobe.c — 只读诊断：打印加湿器/温湿度计 adv 的 event_type（extended: payload[0]，legacy: payload[1]）
 *   event_type bit0 = connectable, bit1 = scannable（BT5 广告事件类型）
 * 目的：确认“可连接”的 adv 才去 connect；若加湿器 adv 的 bit0=0 → connect 必然超时（-14/0x208）。
 *
 * 用法: etprobe [seconds=120] [serial=/dev/ttyS1]
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <unistd.h>
#include <time.h>

#include "bgapi.h"

static uint64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000 + (uint64_t)(ts.tv_nsec / 1000000);
}

static int cmd_res(bg_t *b, int cls, int id, const uint8_t *pl, size_t plen) {
    uint8_t buf[64];
    size_t n = 0;
    if (bg_cmd(b, cls, id, pl, plen, buf, sizeof(buf), &n, 2000) != 0) return -1;
    return n >= 2 ? (int)(buf[0] | (buf[1] << 8)) : 0xffff;
}

int main(int argc, char **argv) {
    int seconds = argc > 1 ? atoi(argv[1]) : 120;
    const char *path = argc > 2 ? argv[2] : "/dev/ttyS1";
    bg_t bg;
    if (bg_open(&bg, path) != 0) return 2;
    printf("etprobe: open %s ok (flow=%d)\n", path, bg.flow);
    int ok = 0;
    for (int i = 0; i < 5; i++) { if (bg_cmd(&bg, 0x01, 0x00, NULL, 0, NULL, 0, NULL, 1000) == 0) { ok = 1; break; } }
    if (!ok) { printf("system_hello: NO RESPONSE\n"); bg_close(&bg); return 1; }
    printf("system_hello: ok\n");

    cmd_res(&bg, 0x03, 0x03, NULL, 0);
    if (cmd_res(&bg, 0x03, 0x1c, (const uint8_t[]){1}, 1) != 0) { printf("set_ext_scan_resp fail\n"); bg_close(&bg); return 1; }
    if (cmd_res(&bg, 0x03, 0x17, (const uint8_t[]){1, 0}, 2) != 0) { printf("set_disc_type fail\n"); bg_close(&bg); return 1; }
    { uint8_t timing[5] = {1, 16, 0, 16, 0};
      if (cmd_res(&bg, 0x03, 0x16, timing, 5) != 0) { printf("set_disc_timing fail\n"); bg_close(&bg); return 1; } }
    if (cmd_res(&bg, 0x03, 0x18, (const uint8_t[]){1, 2}, 2) != 0) { printf("start_disc fail\n"); bg_close(&bg); return 1; }
    printf("scan started for %d s\n", seconds);

    /* 目标 MAC（u64 形式，与 bgapi 事件地址一致） */
    uint64_t humi = 0xFFFF7B021CF2ULL;
    uint64_t sens = 0xA4C1381AC573ULL;
    typedef struct { uint64_t mac; const char *name; int ext, leg; int evt[256]; int conn_evt, nonconn_evt; } stat_t;
    stat_t st[2];
    memset(st, 0, sizeof(st));
    st[0].mac = humi; st[0].name = "humi";
    st[1].mac = sens; st[1].name = "sensor";

    uint64_t end = now_ms() + (uint64_t)seconds * 1000;
    int total = 0;
    while (now_ms() < end) {
        int remain = (int)(end - now_ms());
        if (remain <= 0) break;
        bg_pkt_t pkt;
        int r = bg_next_pkt(&bg, remain > 500 ? 500 : remain, &pkt);
        if (r < 0) { printf("read error\n"); break; }
        if (r == 0) continue;
        if (!pkt.is_evt || pkt.cls != 0x03) continue;
        int ext = 0, evt = -1, atype = -1, rssi = 0;
        uint64_t addr = 0;
        if (pkt.id == 0x04 && pkt.plen >= 18) { ext = 1; evt = pkt.payload[0]; addr = bg_mac_u64(pkt.payload + 1); atype = pkt.payload[7]; rssi = (int8_t)pkt.payload[13]; }
        else if (pkt.id == 0x00 && pkt.plen >= 11) { ext = 0; evt = pkt.payload[1]; rssi = (int8_t)pkt.payload[0]; addr = bg_mac_u64(pkt.payload + 2); atype = pkt.payload[8]; }
        else continue;
        total++;
        int which = -1;
        if (addr == humi) which = 0;
        else if (addr == sens) which = 1;
        if (which < 0) continue;
        stat_t *s = &st[which];
        if (ext) s->ext++; else s->leg++;
        if (evt >= 0 && evt < 256) s->evt[evt]++;
        if (evt >= 0 && ((evt & 7) == 0 || (evt & 7) == 1)) s->conn_evt++; else s->nonconn_evt++;
        char m[18]; bg_mac_str(addr, m);
        printf("ADV %-6s mac=%s %s pt=0x%02x(type=%u) connectable=%d ext_pdu=%d atype=%d rssi=%d\n",
               s->name, m, ext ? "EXT" : "LEG", evt & 7, (unsigned)(evt & 7), ((evt & 7) == 0 || (evt & 7) == 1), (evt >> 7) & 1, atype, rssi);
        fflush(stdout);
    }
    printf("---- SUMMARY (total_adv=%d) ----\n", total);
    for (int i = 0; i < 2; i++) {
        stat_t *s = &st[i];
        printf("%-6s mac=%016llx ext=%d leg=%d connectable=%d non_connectable=%d evt=", s->name,
               (unsigned long long)s->mac, s->ext, s->leg, s->conn_evt, s->nonconn_evt);
        for (int e = 0; e < 256; e++) if (s->evt[e]) printf("0x%02x:%d ", e, s->evt[e]);
        printf("\n");
    }
    cmd_res(&bg, 0x03, 0x03, NULL, 0);
    bg_close(&bg);
    return 0;
}
