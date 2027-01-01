/*
 * mible.h — 通过 BGAPI 直接操作加湿器 BLE 设备：
 *   BLE 连接（le_gap_connect）→ 19 步 mijia_ble_secure 握手 → 业务帧读 4.1（records）/ 写 4.1
 * 移植自 ble/secure/{auth.js,codec.js,session.js,ops.js}（已验证：写 4.1=2 成功）
 * 低层用 bgapi.c（SLIP/命令/事件）。WWR = gatt_write_without_response (9.0x0a)。
 */
#ifndef HUMIDCTL_MIBLE_H
#define HUMIDCTL_MIBLE_H

#include <stdint.h>
#include <stddef.h>
#include "bgapi.h"

#define MB_NOTE_MAX 300
#define MB_QMAX 64

typedef struct {
    uint16_t handle;
    uint16_t len;
    uint8_t data[MB_NOTE_MAX];
} mb_note_t;

typedef struct {
    bg_t *bg;
    int conn;              /* 连接句柄 (0..255)，-1 = 未连 */
    int opened, closed, closed_reason;
    int proc_done, proc_res;
    int rsp_ready, rsp_cls, rsp_id;
    uint8_t rsp_buf[512];
    size_t rsp_len;
    uint8_t devKey[16], appKey[16], devIv[4], appIv[4];
    int keys_ok;
    uint16_t tx_ccm;       /* 上行 CCM counter（从 0 起） */
    uint16_t tx_plain;     /* 上行明文 counter（从 2 起） */
    int subscribed;
    int last_err_step;     /* 失败步骤号（诊断） */
    mb_note_t q[MB_QMAX];
    int qn;
} mible_t;

/* 连接设备（mac 为 48bit 值）。返回 0 成功（m->conn 有效），<0 失败。
 * 超时由 timeout_ms 控制：Silabs 文档说 le_gap_connect 会一直重试、不给事件；-14 是我们自己的超时取消。
 * 失败时已发 le_connection_close + end_procedure。*/
int mible_connect(mible_t *m, bg_t *bg, uint64_t mac, int addr_type, int timeout_ms);

/* 长等待期间（connect/login/read 的 pump 循环）每 ~2s 调一次 tick（可空），用于刷新 status 时间戳 */
void mible_set_tick(void (*fn)(void));
/* 外部循环（如 window 扫描）里手动调：按 ~2s 节流触发 tick */
void mible_tick(void);

/* 断开 + end_procedure（可重复调用） */
void mible_disconnect(mible_t *m);

/* 19 步握手（token 12B / 16B）。返回 0=登录成功（keys 可用），<0 失败；m->last_err_step=步骤号 */
int mible_login(mible_t *m, const uint8_t *token, int token_len, int step_timeout_ms);

typedef struct { int have[32]; int val[32]; } mible_props_t; /* 4.x piid → 值（uint8/uint16/uint32 已解） */

/* 读 4.x 快照：成功（含 4.1）返回 0；out 可拿 4.1(piid1)、4.2(piid2) 等。 */
int mible_read_props(mible_t *m, mible_props_t *out, int timeout_ms);

/* 读 4.1（业务 records 快照）。返回 0=拿到 4.1 值（*wm），<0 失败/超时。
 * 会自动写 CCCD(0x0022/0x0025)=0100（首次），并对每个 0x0024 推送回 ack(00000300)。 */
int mible_read41(mible_t *m, int *wm, int timeout_ms);

/* 写任意 4.x 属性：type 0x10=u8 / 0x30=u16 / 0x50=u32（value 小端写入 TLV）。返回 0=收到 ACK */
int mible_write_prop(mible_t *m, int siid, int piid, int type, uint32_t value, int timeout_ms);
/* 写任意 4.x u8 属性（type 0x10；siid=4, piid=1/2/…）。返回 0=收到 ACK */
int mible_write_u8(mible_t *m, int siid, int piid, int value, int timeout_ms);
/* 写 4.1 workmode（= write_u8(4,1,…)）；返回 0=收到 ACK */
int mible_write_workmode(mible_t *m, int value, int timeout_ms);

/* 对时写 4.7 unixtime（type 0x50）。会话第一写用。返回 0 成功 */
int mible_sync_time(mible_t *m, uint32_t unixtime, int timeout_ms);

#endif
