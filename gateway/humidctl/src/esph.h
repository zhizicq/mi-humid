/*
 * esph.h — 极简 ESPHome native API 客户端（TCP + protobuf 子集），供 humidctl 用
 * 帧：0x00 | varint(len(payload)) | varint(type) | payload  （len 不含 type —— 网关 gw3-btproxy 约定）
 */
#ifndef HUMIDCTL_ESPH_H
#define HUMIDCTL_ESPH_H

#include <stdint.h>
#include <stddef.h>

#define ESPH_EV_ADV        1
#define ESPH_EV_NOTIFY     2
#define ESPH_EV_CONN       3
#define ESPH_EV_GATTERR    4
#define ESPH_EV_NOTIFYRESP 5

typedef struct {
    int type;
    uint64_t addr;
    int rssi;
    int addr_type;
    uint16_t handle;
    int connected;
    int mtu;
    int err;
    uint8_t data[512];
    size_t len;
} esph_ev_t;

typedef struct {
    int fd;
    uint8_t rbuf[16384];
    size_t rlen;
    esph_ev_t advq[64];
    int advq_n;
    int debug;
    uint64_t frames;
} esph_t;

int esph_connect(esph_t *c, const char *host, int port, int timeout_ms);
void esph_close(esph_t *c);
int esph_hello(esph_t *c, int timeout_ms, char *server, size_t servercap);
int esph_subscribe_adv(esph_t *c);
int esph_unsubscribe_adv(esph_t *c);
int esph_session_disconnect(esph_t *c);
int esph_device_connect(esph_t *c, uint64_t addr, int addr_type, int req_type);
int esph_device_disconnect(esph_t *c, uint64_t addr);
int esph_gatt_notify(esph_t *c, uint64_t addr, uint16_t handle, int enable);
int esph_gatt_write_wwr(esph_t *c, uint64_t addr, uint16_t handle, const uint8_t *data, size_t len);
int esph_next_event(esph_t *c, int timeout_ms, esph_ev_t *ev);
uint64_t esph_mac_to_u64(const char *mac);
void esph_mac_to_str(uint64_t v, char out[18]);

#endif
