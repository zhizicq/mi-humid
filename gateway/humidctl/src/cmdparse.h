/*
 * cmdparse.h — 命令文件解析（/var/run/humidctl.cmd）
 * 格式：一行或多行 key=value；支持 workmode=0..5、level=1..100（其余忽略）
 * 读完由 cmdparse 负责删除文件（一次性命令）。
 */
#ifndef HUMIDCTL_CMDPARSE_H
#define HUMIDCTL_CMDPARSE_H

typedef struct {
    int workmode;   /* -1 = 未指定；0..5 */
    int level;      /* -1 = 未指定；1..100（4.2 喷雾大小） */
} cmd_t;

/* 返回 1=有有效命令（写 out）；0=无文件/无有效命令（文件已删）；-1=读失败 */
int cmd_load(const char *path, cmd_t *out);

#endif
