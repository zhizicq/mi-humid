/*
 * test_conf.c — conf 解析 / 开关默认 / 每轮重读 / gate_target host 单测
 */
#include <stdio.h>
#include <string.h>
#include "../src/conf.h"

static int fails = 0;
static void ck(int got, int want, const char *name) {
    int ok = got == want;
    printf("%s %-40s got=%d want=%d\n", ok ? "ok  " : "FAIL", name, got, want);
    if (!ok) fails++;
}
static void wf(const char *path, const char *s) {
    FILE *f = fopen(path, "w");
    fputs(s, f);
    fclose(f);
}

int main(void) {
    const char *p = "test_conf.tmpfile";
    conf_t c;
    remove(p);
    ck(load_conf(p, &c), -1, "missing conf → -1");

    /* 空文件 → 全部默认（auto 开关默认 1） */
    wf(p, "\n");
    ck(load_conf(p, &c), 0, "empty conf load ok");
    ck(c.auto_humidifier, 1, "default auto_humidifier=1");
    ck(c.auto_plug, 1, "default auto_plug=1");
    ck(c.rh_low, 55, "default rh_low=55");
    ck(c.rh_high, 60, "default rh_high=60");
    ck(c.rh_stop, 63, "default rh_stop=63");
    ck(c.temp_off, 24, "default temp_off=24");
    ck(c.temp_on, 22, "default temp_on=22");
    ck(strcmp(c.status_path, "/var/run/humidctl.status") == 0, 1, "default status path");

    /* 显式 0（开关关闭） */
    wf(p, "rh_low=55\nrh_high=60\nrh_stop=63\ntemp_off=24\ntemp_on=22\nauto_humidifier=0\nauto_plug=0\n");
    ck(load_conf(p, &c), 0, "load with switches 0");
    ck(c.auto_humidifier, 0, "auto_humidifier=0");
    ck(c.auto_plug, 0, "auto_plug=0");

    /* 重读：文件改成 1（不用重启进程，直接再 load） */
    wf(p, "auto_humidifier=1\nauto_plug=1\nrh_stop=70\n");
    ck(load_conf(p, &c), 0, "reload after edit");
    ck(c.auto_humidifier, 1, "reload auto_humidifier=1");
    ck(c.auto_plug, 1, "reload auto_plug=1");
    ck(c.rh_stop, 70, "reload rh_stop=70");

    /* 任意非 0 当 1 */
    wf(p, "auto_humidifier=5\nauto_plug=true\n");
    ck(load_conf(p, &c), 0, "load truthy flags");
    ck(c.auto_humidifier, 1, "auto_humidifier=5 → 1");
    ck(c.auto_plug, 1, "auto_plug=true → 1");

    /* gate_target：关闭 → 保持 cur（不动作）；开启 → proposed */
    ck(gate_target(0, 2, 3), 3, "gate off: target stays cur(3)");
    ck(gate_target(1, 2, 3), 2, "gate on: target=proposed(2)");
    ck(gate_target(0, 0, 3), 3, "gate off: never off");
    ck(gate_target(1, 0, 3), 0, "gate on: proposed 0");

    remove(p);
    printf(fails ? "%d FAILED\n" : "ALL OK\n", fails);
    return fails ? 1 : 0;
}
