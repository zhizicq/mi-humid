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

    wf(p, "refresh=1\n");
    ck(cmd_load(p, &c), 1, "refresh=1 → 1");
    ck(c.refresh, 1, "  refresh=1");
    ck(c.workmode, -1, "  workmode=-1");
    ck(c.level, -1, "  level=-1");
    ck(exists(p), 0, "  file removed after refresh load");

    wf(p, "refresh=0\n");
    ck(cmd_load(p, &c), 0, "refresh=0 → 0 (no-op)");

    wf(p, "targethum=60\n");
    ck(cmd_load(p, &c), 1, "targethum=60 → 1");
    ck(c.targethum, 60, "  targethum=60");
    wf(p, "timer=600\n");
    ck(cmd_load(p, &c), 1, "timer=600 → 1");
    ck(c.timer, 600, "  timer=600");
    wf(p, "repeat=127\n");
    ck(cmd_load(p, &c), 1, "repeat=127 → 1");
    ck(c.repeat, 127, "  repeat=127");
    wf(p, "targethum=0\ntimer=1\nrepeat=0\n");
    ck(cmd_load(p, &c), 1, "lower bounds → 1");
    ck(c.targethum, 0, "  targethum=0 ok"); ck(c.timer, 1, "  timer=1 ok"); ck(c.repeat, 0, "  repeat=0 ok");
    wf(p, "targethum=100\ntimer=4095\nrepeat=255\n");
    ck(cmd_load(p, &c), 1, "upper bounds → 1");
    ck(c.targethum, 100, "  targethum=100 ok"); ck(c.timer, 4095, "  timer=4095 ok"); ck(c.repeat, 255, "  repeat=255 ok");
    wf(p, "targethum=101\n");
    ck(cmd_load(p, &c), 0, "targethum=101 invalid → 0");
    wf(p, "timer=0\n");
    ck(cmd_load(p, &c), 0, "timer=0 invalid (设备会钳到4095) → 0");
    wf(p, "timer=4096\n");
    ck(cmd_load(p, &c), 0, "timer=4096 invalid (>4095 钳到4095) → 0");
    wf(p, "timer=65535\n");
    ck(cmd_load(p, &c), 0, "timer=65535 invalid (写不回) → 0");
    wf(p, "timer=4095\n");
    ck(cmd_load(p, &c), 1, "timer=4095 valid (上限) → 1");
    ck(c.timer, 4095, "  timer=4095");
    wf(p, "repeat=256\n");
    ck(cmd_load(p, &c), 0, "repeat=256 invalid → 0");
    wf(p, "foo=bar\n");
    ck(cmd_load(p, &c), 0, "unknown key → 0");

    wf(p, "level=30\nworkmode=1\n");
    ck(cmd_load(p, &c), 1, "multi-line → 1");
    ck(c.workmode, 1, "  workmode=1");
    ck(c.level, 30, "  level=30");

    printf(fails ? "%d FAILED\n" : "ALL OK\n", fails);
    return fails ? 1 : 0;
}
