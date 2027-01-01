/*
 * test_retry.c — 命令重试/退避/放弃/连续失败 reset 计数 host 单测
 */
#include <stdio.h>
#include "../src/retry.h"

static int fails = 0;
static void cki(int got, int want, const char *name) {
    int ok = got == want;
    printf("%s %-52s got=%d want=%d\n", ok ? "ok  " : "FAIL", name, got, want);
    if (!ok) fails++;
}

int main(void) {
    /* 退避序列 20 → 40 → 60 → 60 … */
    cki(retry_backoff_sec(1), 20, "backoff after 1st fail = 20");
    cki(retry_backoff_sec(2), 40, "backoff after 2nd fail = 40");
    cki(retry_backoff_sec(3), 60, "backoff after 3rd fail = 60");
    cki(retry_backoff_sec(4), 60, "backoff after 4th fail = 60");
    cki(retry_backoff_sec(99), 60, "backoff after 99th fail = 60");
    cki(retry_backoff_sec(0), 0, "backoff after 0 fail = 0");

    /* 达上限放弃（max attempts） */
    cki(retry_should_give_up(1, 8, 10, 0), 0, "attempts=1/8 elapsed=10 budget=0 → keep");
    cki(retry_should_give_up(7, 8, 10, 0), 0, "attempts=7/8 → keep");
    cki(retry_should_give_up(8, 8, 10, 0), 1, "attempts=8/8 → give up");
    cki(retry_should_give_up(9, 8, 10, 0), 1, "attempts=9/8 → give up");
    cki(retry_should_give_up(1, 0, 10, 0), 0, "max=0,budget=0 → never give up");

    /* 总时长预算 */
    cki(retry_should_give_up(2, 8, 599, 600), 0, "elapsed 599/600 → keep");
    cki(retry_should_give_up(2, 8, 600, 600), 1, "elapsed 600/600 → give up");
    cki(retry_should_give_up(2, 8, 601, 600), 1, "elapsed 601/600 → give up");
    cki(retry_should_give_up(2, 8, 5000, 0), 0, "budget=0 → no time limit");

    /* 模拟一次完整重试过程：8 次上限，每次失败后按退避等待，总耗时累计 */
    {
        int attempts = 0; long now = 0; int gave = 0; long delays[8]; int nd = 0;
        while (!gave) {
            attempts++;                 /* 一次尝试 */
            now += 180;                 /* 每次 connect 预算 180s 耗尽为止 */
            if (retry_should_give_up(attempts, 8, now, 100000)) { gave = 1; break; }
            int d = retry_backoff_sec(attempts);
            delays[nd++] = d; now += d;
        }
        cki(attempts, 8, "sim: gives up after exactly 8 attempts");
        cki(nd, 7, "sim: 7 backoff delays between 8 attempts");
        cki(delays[0], 20, "sim: first delay 20");
        cki(delays[1], 40, "sim: second delay 40");
        cki(delays[2], 60, "sim: third delay 60");
        cki(delays[6], 60, "sim: seventh delay 60");
    }

    /* 模拟：总预算 600s（每次尝试按 180s 计）→ 约 10 分钟内放弃 */
    {
        int attempts = 0; long now = 0;
        for (;;) {
            attempts++;
            now += 180;
            if (retry_should_give_up(attempts, 8, now, 600)) break;
            now += retry_backoff_sec(attempts);
        }
        cki(attempts < 8, 1, "sim budget 600: gives up by time before max attempts");
        cki(now >= 600, 1, "sim budget 600: elapsed >= 600 at give-up");
    }

    /* 连续 connect 失败计数 → reset */
    {
        int do_reset = 0, consec = 0;
        consec = retry_on_connect_fail(consec, 2, &do_reset);
        cki(consec, 1, "consec fail #1 → 1");
        cki(do_reset, 0, "consec fail #1 → no reset");
        consec = retry_on_connect_fail(consec, 2, &do_reset);
        cki(consec, 0, "consec fail #2 → counter cleared");
        cki(do_reset, 1, "consec fail #2 → RESET");

        consec = 0;
        consec = retry_on_connect_fail(consec, 3, &do_reset);
        cki(do_reset, 0, "reset_after=3: fail #1 no reset"); cki(consec, 1, "  consec=1");
        consec = retry_on_connect_fail(consec, 3, &do_reset);
        cki(do_reset, 0, "reset_after=3: fail #2 no reset"); cki(consec, 2, "  consec=2");
        consec = retry_on_connect_fail(consec, 3, &do_reset);
        cki(do_reset, 1, "reset_after=3: fail #3 RESET"); cki(consec, 0, "  consec=0");
        consec = retry_on_connect_fail(consec, 0, &do_reset);
        cki(do_reset, 0, "reset_after=0: disabled → no reset"); cki(consec, 1, "  consec=1");
    }

    printf(fails ? "%d FAILED\n" : "ALL OK\n", fails);
    return fails ? 1 : 0;
}
