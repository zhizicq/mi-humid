/*
 * bgapi.h — Silicon Labs BGAPI over UART for Xiaomi Gateway 3 BLE chip (BT SDK 2.13)
 * 依据：dbuezas/Xiaomi-Gateway-3-BTProxy-Zigbee-router 的 btproxy/{bgapi.go,serial_linux.go,proxy.go}
 *   - host→chip 命令帧：**raw**（不 SLIP）：[0x20|((len>>8)&7), len&0xff, class, id, payload...]
 *   - chip→host 帧：**SLIP** 包裹（0xC0 定界，0xDB 0xDC = 0xC0，0xDB 0xDD = 0xDB）
 *       解包后 [hdr0,hdr1,class,id,payload...]；hdr0&0x78==0x20；is_evt=hdr0&0x80；len=((hdr0&7)<<8)|hdr1
 *   - UART /dev/ttyS1 115200 8N1 raw；CTS 拉高后才开硬件流控（RTS/CTS），每次写前等 CTS
 */
#ifndef HUMIDCTL_BGAPI_H
#define HUMIDCTL_BGAPI_H

#include <stdint.h>
#include <stddef.h>

typedef struct {
    int fd;
    int flow;               /* 1 = CRTSCTS 已开 */
    uint8_t sbuf[4096];     /* SLIP 累积缓冲（C0 之间的字节） */
    size_t slen;
    int in_slip;
    uint64_t nframes;
} bg_t;

typedef struct {
    int is_evt;
    int cls;
    int id;
    size_t plen;
    uint8_t payload[2048];
} bg_pkt_t;

int bg_open(bg_t *b, const char *path);
void bg_close(bg_t *b);
int bg_send_cmd(bg_t *b, int cls, int id, const uint8_t *payload, size_t plen);
int bg_cmd(bg_t *b, int cls, int id, const uint8_t *payload, size_t plen,
           uint8_t *rsp, size_t rcap, size_t *rlen, int timeout_ms);
int bg_next_pkt(bg_t *b, int timeout_ms, bg_pkt_t *pkt);
int bg_wait_event(bg_t *b, int cls, int id, int timeout_ms, bg_pkt_t *pkt);

/* helpers */
uint64_t bg_mac_u64(const uint8_t mac_le[6]);
void bg_u64_mac(uint64_t v, uint8_t out_le[6]);
void bg_mac_str(uint64_t v, char out[18]);

#endif
