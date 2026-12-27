/*
 * mini_scan.c — 最小验证：直接操作网关 BLE 芯片（BGAPI over /dev/ttyS1）
 *   1) 打开串口（115200 8N1 + CTS 后开 RTS/CTS）
 *   2) system_hello / get_bt_address
 *   3) 配置并启动扫描（extended scan response + 1M passive + 10ms/10ms）
 *   4) 收到 adv 就打印 MAC / RSSI / 长度；统计 distinct MAC 与两个目标（加湿器/温湿度计）
 * 运行前必须让 btproxy 停掉（否则串口被占）。
 *
 * 用法: mini_scan [/dev/ttyS1] [seconds=20]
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

static int cmd_res(bg_t *b, int cls, int id, const uint8_t *pl, size_t plen, uint8_t *rsp, size_t rcap, size_t *rlen) {
    uint8_t buf[256];
    size_t n = 0;
    int r = bg_cmd(b, cls, id, pl, plen, buf, sizeof(buf), &n, 2000);
    if (r != 0) {
        printf("cmd %d.%d: %s\n", cls, id, r == -2 ? "timeout" : "error");
        return -1;
    }
    uint16_t res = n >= 2 ? (uint16_t)(buf[0] | (buf[1] << 8)) : 0xffff;
    if (rsp && rcap) {
        size_t c = n < rcap ? n : rcap;
        memcpy(rsp, buf, c);
        if (rlen) *rlen = c;
    }
    if (res != 0) printf("cmd %d.%d: result=0x%04x\n", cls, id, res);
    return res == 0 ? 0 : (int)res;
}

static void print_rss(void) {
    FILE *f = fopen("/proc/self/status", "r");
    if (!f) return;
    char line[256];
    while (fgets(line, sizeof(line), f)) {
        if (!strncmp(line, "VmRSS", 5) || !strncmp(line, "VmSize", 6) || !strncmp(line, "VmHWM", 5)) fputs(line, stdout);
    }
    fclose(f);
}

int main(int argc, char **argv) {
    const char *path = argc > 1 ? argv[1] : "/dev/ttyS1";
    int seconds = argc > 2 ? atoi(argv[2]) : 20;

    bg_t bg;
    if (bg_open(&bg, path) != 0) return 2;
    printf("mini_scan: open %s ok (flow=%d)\n", path, bg.flow);

    /* 1) system_hello (class 0x01 id 0x00) —— Go 版重试 5 次各 1s */
    int ok = 0;
    for (int i = 0; i < 5; i++) {
        uint8_t buf[64];
        size_t n = 0;
        if (bg_cmd(&bg, 0x01, 0x00, NULL, 0, buf, sizeof(buf), &n, 1000) == 0) { ok = 1; break; }
    }
    printf("system_hello: %s\n", ok ? "ok" : "NO RESPONSE");
    if (!ok) { bg_close(&bg); return 1; }

    /* 2) system_get_bt_address (0x01.0x03) → 6B LE（响应前 2B 是 result？Go 版直接用 r[:6]） */
    {
        uint8_t buf[64];
        size_t n = 0;
        int r = bg_cmd(&bg, 0x01, 0x03, NULL, 0, buf, sizeof(buf), &n, 2000);
        if (r == 0 && n >= 6) {
            uint64_t a = bg_mac_u64(buf);
            char s[18];
            bg_mac_str(a, s);
            printf("bt_address: %s (n=%u)\n", s, (unsigned)n);
        } else {
            printf("bt_address: ERR n=%u r=%d\n", (unsigned)n, r);
        }
    }

    /* 3) 扫描配置（proxy.go startScanLocked 的顺序） */
    cmd_res(&bg, 0x03, 0x03, NULL, 0, NULL, 0, NULL); /* end_procedure (in case) */
    if (cmd_res(&bg, 0x03, 0x1c, (const uint8_t[]){1}, 1, NULL, 0, NULL) != 0) { bg_close(&bg); return 1; }
    if (cmd_res(&bg, 0x03, 0x17, (const uint8_t[]){1, 0}, 2, NULL, 0, NULL) != 0) { bg_close(&bg); return 1; }
    {
        uint8_t timing[] = {1, 16, 0, 16, 0}; /* 1M, interval=16 (10ms), window=16 (10ms) */
        if (cmd_res(&bg, 0x03, 0x16, timing, sizeof(timing), NULL, 0, NULL) != 0) { bg_close(&bg); return 1; }
    }
    if (cmd_res(&bg, 0x03, 0x18, (const uint8_t[]){1, 2}, 2, NULL, 0, NULL) != 0) { bg_close(&bg); return 1; }
    printf("scan started (1M passive, 16/16): for %d s\n", seconds);

    /* 4) 收广告 */
    uint64_t seen_mac[512];
    int nseen = 0;
    int total = 0, hits_wet = 0, hits_hum = 0;
    uint64_t end = now_ms() + (uint64_t)seconds * 1000;
    while (now_ms() < end) {
        int remain = (int)(end - now_ms());
        if (remain <= 0) break;
        bg_pkt_t pkt;
        int r = bg_next_pkt(&bg, remain > 500 ? 500 : remain, &pkt);
        if (r < 0) { printf("read error\n"); break; }
        if (r == 0) continue;
        if (!pkt.is_evt || pkt.cls != 0x03) continue;
        uint64_t addr; int atype; int rssi; const uint8_t *data; size_t dlen;
        if (pkt.id == 0x04 && pkt.plen >= 18) {          /* extended_scan_response */
            addr = bg_mac_u64(pkt.payload + 1);
            atype = pkt.payload[7];
            rssi = (int8_t)pkt.payload[13];
            data = pkt.payload + 18;
            dlen = pkt.plen - 18;
        } else if (pkt.id == 0x00 && pkt.plen >= 11) {   /* legacy scan_response */
            addr = bg_mac_u64(pkt.payload + 2);
            atype = pkt.payload[8];
            rssi = (int8_t)pkt.payload[0];
            data = pkt.payload + 11;
            dlen = pkt.plen - 11;
        } else {
            continue;
        }
        if (dlen > 62) dlen = 62;
        total++;
        int first = 1;
        for (int i = 0; i < nseen; i++) if (seen_mac[i] == addr) { first = 0; break; }
        if (first && nseen < (int)(sizeof(seen_mac) / sizeof(seen_mac[0]))) seen_mac[nseen++] = addr;
        if (addr == 0xFFFF7B021CF2ULL) hits_wet++;
        if (addr == 0xA4C1381AC573ULL) hits_hum++;
        if (first) {
            char s[18];
            bg_mac_str(addr, s);
            printf("ADV mac=%s type=%d rssi=%d len=%u data=", s, atype, rssi, (unsigned)dlen);
            for (size_t i = 0; i < dlen; i++) printf("%02x", data[i]);
            printf("\n");
        }
    }
    printf("done: adv_total=%d distinct=%d wet=%d hum=%d frames=%llu\n",
           total, nseen, hits_wet, hits_hum, (unsigned long long)bg.nframes);
    printf("targets: humidifier FF:FF:7B:02:1C:F2 seen=%d, sensor A4:C1:38:1A:C5:73 seen=%d\n", hits_wet, hits_hum);
    cmd_res(&bg, 0x03, 0x03, NULL, 0, NULL, 0, NULL); /* end_procedure */
    printf("-- self memory --\n");
    print_rss();
    bg_close(&bg);
    return 0;
}
