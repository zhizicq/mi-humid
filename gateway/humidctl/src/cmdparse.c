/*
 * cmdparse.c — /var/run/humidctl.cmd 解析（workmode= / level=；读完删除文件）
 */
#include "cmdparse.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void trim(char *s) {
    size_t n = strlen(s);
    while (n && (s[n - 1] == '\n' || s[n - 1] == '\r' || s[n - 1] == ' ' || s[n - 1] == '\t')) s[--n] = 0;
    char *p = s;
    while (*p == ' ' || *p == '\t') p++;
    if (p != s) memmove(s, p, strlen(p) + 1);
}

int cmd_load(const char *path, cmd_t *out) {
    out->workmode = -1;
    out->level = -1;
    out->refresh = -1;
    out->targethum = -1;
    out->timer = -1;
    out->repeat = -1;
    FILE *f = fopen(path, "r");
    if (!f) return 0;
    char line[256];
    while (fgets(line, sizeof(line), f)) {
        trim(line);
        if (!line[0] || line[0] == '#') continue;
        char *eq = strchr(line, '=');
        if (!eq) continue;
        *eq = 0;
        char *k = line, *v = eq + 1;
        trim(k); trim(v);
        if (!strcmp(k, "workmode")) {
            int n = atoi(v);
            if (n >= 0 && n <= 5) out->workmode = n;
        } else if (!strcmp(k, "level")) {
            int n = atoi(v);
            if (n >= 1 && n <= 100) out->level = n;
        } else if (!strcmp(k, "refresh")) {
            if (atoi(v) != 0) out->refresh = 1;
        } else if (!strcmp(k, "targethum")) {
            int n = atoi(v);
            if (n >= 0 && n <= 100) out->targethum = n;
        } else if (!strcmp(k, "timer")) {
            int n = atoi(v);
            if (n >= 1 && n <= 4095) out->timer = n; /* 实测设备把 0 与 >4095 全钳到 4095 → 只接受 1..4095 */
        } else if (!strcmp(k, "repeat")) {
            int n = atoi(v);
            if (n >= 0 && n <= 255) out->repeat = n;
        }
    }
    fclose(f);
    remove(path); /* 一次性：读完就删（执行与否都会删，避免重复触发） */
    if (out->workmode < 0 && out->level < 0 && out->refresh < 0 && out->targethum < 0 && out->timer < 0 && out->repeat < 0) return 0;
    return 1;
}
