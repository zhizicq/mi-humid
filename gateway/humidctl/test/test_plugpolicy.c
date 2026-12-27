/*
 * test_plugpolicy.c — 温度→插座 阈值/回差逻辑单测（host）
 */
#include <stdio.h>
#include "../src/plugpolicy.h"

static int fails = 0;
static void ck(int have, int dc, int cur, int off, int on, int want, const char *name) {
    int got = plug_decide(have, dc, cur, off, on);
    printf("%s %-30s got=%d want=%d\n", got == want ? "ok  " : "FAIL", name, got, want);
    if (got != want) fails++;
}

int main(void) {
    ck(1, 260, 1, 270, 250, 1, "26.0 cur=1 hold(on)");
    ck(1, 260, 0, 270, 250, 0, "26.0 cur=0 hold(off)");
    ck(1, 275, 1, 270, 250, 0, "27.5 off");
    ck(1, 245, 0, 270, 250, 1, "24.5 on");
    ck(1, 270, 1, 270, 250, 1, "27.0 boundary hold");
    ck(1, 250, 0, 270, 250, 0, "25.0 boundary hold");
    ck(1, 271, 1, 270, 250, 0, "27.1 off");
    ck(1, 249, 0, 270, 250, 1, "24.9 on");
    ck(0, 300, 1, 270, 250, 1, "no temp (have=0) hold");
    ck(0, 0, 0, 270, 250, 0, "no temp (have=0) hold0");
    printf(fails ? "%d FAILED\n" : "ALL OK\n", fails);
    return fails ? 1 : 0;
}
