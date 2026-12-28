/*
 * test_cmdparse.c — /var/run/humidctl.cmd 解析 host 单测
 */
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include "../src/cmdparse.h"

static int fails = 0;
static void ck(int got, int want, const char *name) {
    int ok = got == want;
    printf("%s %-44s got=%d want=%d\n", ok ? "ok  " : "FAIL", name, got, want);
    if (!ok) fails++;
}
static void wf(const char *path, const char *s) {
    FILE *f = fopen(path, "w");
    fputs(s, f);
    fclose(f);
}
static int exists(const char *p) { struct stat st; return stat(p, &st) == 0; }

int main(void) {
    const char *p = "test_cmd.tmpfile";
    cmd_t c;
    remove(p);
    ck(cmd_load(p, &c), 0, "no file → 0");
    ck(c.workmode, -1, "  workmode=-1");
    ck(c.level, -1, "  level=-1");

    wf(p, "workmode=2\n");
    ck(cmd_load(p, &c), 1, "workmode=2 → 1");
    ck(c.workmode, 2, "  workmode=2");
    ck(c.level, -1, "  level=-1");
    ck(exists(p), 0, "  file removed after load");

    wf(p, "level=50\n");
    ck(cmd_load(p, &c), 1, "level=50 → 1");
    ck(c.level, 50, "  level=50");
    ck(c.workmode, -1, "  workmode=-1");

    wf(p, "workmode=0\nlevel=100\n");
    ck(cmd_load(p, &c), 1, "workmode=0 + level=100 → 1");
    ck(c.workmode, 0, "  workmode=0");
    ck(c.level, 100, "  level=100");

    wf(p, "level=0\n");
    ck(cmd_load(p, &c), 0, "level=0 invalid → 0");
    ck(exists(p), 0, "  file removed even if invalid");

    wf(p, "level=101\n");
    ck(cmd_load(p, &c), 0, "level=101 invalid → 0");

    wf(p, "workmode=9\n");
    ck(cmd_load(p, &c), 0, "workmode=9 invalid → 0");

    wf(p, "foo=bar\n");
    ck(cmd_load(p, &c), 0, "unknown key → 0");

    wf(p, "level=30\nworkmode=1\n");
    ck(cmd_load(p, &c), 1, "multi-line → 1");
    ck(c.workmode, 1, "  workmode=1");
    ck(c.level, 30, "  level=30");

    printf(fails ? "%d FAILED\n" : "ALL OK\n", fails);
    return fails ? 1 : 0;
}
