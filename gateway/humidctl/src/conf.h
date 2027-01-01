/*
 * conf.h — humidctl 配置（/data/humidctl.conf，key=value）加载 + 每轮重读
 * 新键（2026-12-28）：auto_humidifier、auto_plug（1=开，0=关）；status（状态文件路径）
 */
#ifndef HUMIDCTL_CONF_H
#define HUMIDCTL_CONF_H

#include <stdint.h>
#include <stddef.h>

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
    int temp_off, temp_on;     /* 整数 ℃ */
    char state_path[128];      /* 4.1 持久化文件 */
    int plug_gap_sec;
    int rh_low, rh_high, rh_stop, poll_sec;
    int health_sec;            /* 定时健康检查周期（秒）；0=禁用 */
    int cmd_max_attempts;      /* 命令连接类失败最多尝试次数（默认 8） */
    int cmd_retry_budget;      /* 命令重试总时长预算（秒，默认 600） */
    int reset_after;           /* 连续 connect 失败达 N 次 → 自动 reset 蓝牙芯片（默认 2；0=禁用） */
    char reset_cmd[160];       /* reset 命令（system() / sh -c） */
    char logpath[128];
    int auto_humidifier;       /* 1=湿度→加湿器 控制开；0=关闭（不连加湿器/不写） */
    int auto_plug;             /* 1=温度→插座 控制开；0=关闭（不评估插座） */
    char status_path[128];     /* 状态文件（网页面板读） */
    char cmdfile[160];         /* 命令文件（网页面板写：workmode=/level=） */
    char path[256];            /* conf 自身路径（每轮重读用） */
} conf_t;

int load_conf(const char *path, conf_t *c);
/* 功能开关+策略组合：enabled==0 → 返回 cur（=不动作）；enabled!=0 → proposed */
int gate_target(int enabled, int proposed, int cur);
int cf_hexval(char c);
int cf_unhex(const char *s, uint8_t *out, size_t max);

#endif
