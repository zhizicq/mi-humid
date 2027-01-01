/*
 * test_health.c — 定时健康检查判定 host 单测
 *   cur==0 且 target>0 → reopen(1)；cur!=0 或 target<=0 → 0
 */
#include <stdio.h>
#include "../src/health.h"

static int fails = 0;
static void ck(int cur, int target, int want, const char *name) {
    int got = health_should_reopen(cur, target);
    printf("%s %-32s cur=%d target=%d got=%d want=%d\n", got == want ? "ok  " : "FAIL", name, cur, target, got, want);
    if (got != want) fails++;
}

int main(void) {
    ck(0, 3, 1, "stopped + target 3 → reopen");
    ck(0, 2, 1, "stopped + target 2 → reopen");
    ck(0, 1, 1, "stopped + target 1 → reopen");
    ck(0, 0, 0, "stopped + target 0 → no");
    ck(3, 3, 0, "running 3 → no");
    ck(2, 3, 0, "cur 2 target 3 → no (非0不重开)");
    ck(-1, 3, 0, "cur unknown -1 → no");
    printf(fails ? "%d FAILED\n" : "ALL OK\n", fails);
    return fails ? 1 : 0;
}
