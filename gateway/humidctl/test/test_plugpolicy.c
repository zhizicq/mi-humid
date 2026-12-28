/*
 * test_plugpolicy.c — 温度→插座 阈值/回差逻辑单测（host）
 * 阈值：temp_on=22℃（<22 开）、temp_off=24℃（>24 关）；22.0–24.0 保持（含边界）
 */
#include <stdio.h>
#include "../src/plugpolicy.h"

static int fails = 0;
static void ck(int have, int dc, int cur, int off, int on, int want, const char *name) {
    int got = plug_decide(have, dc, cur, off, on);
    printf("%s %-34s got=%d want=%d\n", got == want ? "ok  " : "FAIL", name, got, want);
    if (got != want) fails++;
}

int main(void) {
    ck(1, 230, 1, 240, 220, 1, "23.0 cur=1 hold(on)");
    ck(1, 230, 0, 240, 220, 0, "23.0 cur=0 hold(off)");
    ck(1, 245, 1, 240, 220, 0, "24.5 off");
    ck(1, 219, 0, 240, 220, 1, "21.9 on");
    ck(1, 240, 1, 240, 220, 1, "24.0 boundary hold");
    ck(1, 240, 0, 240, 220, 0, "24.0 boundary hold(off)");
    ck(1, 220, 0, 240, 220, 0, "22.0 boundary hold");
    ck(1, 220, 1, 240, 220, 1, "22.0 boundary hold(on)");
    ck(1, 241, 1, 240, 220, 0, "24.1 off");
    ck(1, 219, 0, 240, 220, 1, "21.9 on (dup)");
    ck(1, 221, 0, 240, 220, 0, "22.1 hold");
    ck(1, 239, 1, 240, 220, 1, "23.9 hold");
    ck(0, 300, 1, 240, 220, 1, "no temp (have=0) hold");
    ck(0, 0, 0, 240, 220, 0, "no temp (have=0) hold0");
    printf(fails ? "%d FAILED\n" : "ALL OK\n", fails);
    return fails ? 1 : 0;
}
