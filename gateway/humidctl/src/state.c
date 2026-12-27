/*
 * state.c — 4.1 档位持久化（原子写：tmp → rename；chmod 600）
 */
#include "state.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#ifndef _WIN32
#include <unistd.h>
#endif

int state_load(const char *path, int *cur) {
    *cur = -1;
    FILE *f = fopen(path, "r");
    if (!f) return -1;
    char line[128];
    int v = -1;
    while (fgets(line, sizeof(line), f)) {
        char *p = line;
        while (*p == ' ' || *p == '\t') p++;
        char *eq = strchr(p, '=');
        if (!eq) continue;
        *eq = 0;
        if (strcmp(p, "cur") != 0 && strcmp(p, "4.1") != 0) continue;
        char *q = eq + 1;
        while (*q == ' ' || *q == '\t') q++;
        char *endp = NULL;
        long val = strtol(q, &endp, 10);
        if (endp == q) continue; /* 非数字 */
        while (*endp == ' ' || *endp == '\t' || *endp == '\r' || *endp == '\n') endp++;
        if (*endp != 0) continue; /* 尾部有垃圾 */
        if (val < 0 || val > 5) continue; /* 越界（继续找下一行，不行最后也失败） */
        v = (int)val;
        break;
    }
    fclose(f);
    if (v < 0) return -1;
    *cur = v;
    return 0;
}

int state_save(const char *path, int cur) {
    char tmp[512];
    snprintf(tmp, sizeof(tmp), "%s.tmp", path);
    FILE *f = fopen(tmp, "w");
    if (!f) return -1;
#ifndef _WIN32
    fchmod(fileno(f), 0600);
#endif
    int ok = (fprintf(f, "cur=%d\n", cur) > 0);
    if (fclose(f) != 0) ok = 0;
    if (!ok) { remove(tmp); return -1; }
#ifdef _WIN32
    remove(path); /* Windows rename 不能覆盖已存在文件（仅 host 测试用；网关是 POSIX 原子 rename） */
#endif
    if (rename(tmp, path) != 0) { remove(tmp); return -1; }
#ifndef _WIN32
    chmod(path, 0600);
#endif
    return 0;
}
