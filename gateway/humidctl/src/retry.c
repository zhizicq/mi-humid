/*
 * retry.c — 命令连接类失败的重试策略 + 连续失败计数（纯逻辑，host 可测）
 */
#include "retry.h"

int retry_backoff_sec(int failed_attempts) {
    if (failed_attempts <= 0) return 0;
    if (failed_attempts == 1) return 20;
    if (failed_attempts == 2) return 40;
    return 60;
}

int retry_should_give_up(int failed_attempts, int max_attempts, long elapsed_sec, long budget_sec) {
    if (max_attempts > 0 && failed_attempts >= max_attempts) return 1;
    if (budget_sec > 0 && elapsed_sec >= budget_sec) return 1;
    return 0;
}

int retry_on_connect_fail(int consec, int reset_after, int *do_reset) {
    if (do_reset) *do_reset = 0;
    if (consec < 0) consec = 0;
    consec++;
    if (consec > 1000000) consec = 1000000;
    if (reset_after > 0 && consec >= reset_after) {
        if (do_reset) *do_reset = 1;
        return 0;
    }
    return consec;
}
