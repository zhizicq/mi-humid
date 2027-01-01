/*
 * retry.h — 命令连接类失败的重试策略 + 连续失败计数（纯逻辑，host 可测）
 */
#ifndef HUMIDCTL_RETRY_H
#define HUMIDCTL_RETRY_H

/* 已失败 failed_attempts 次后的退避等待（秒）：1→20, 2→40, >=3→60 */
int retry_backoff_sec(int failed_attempts);

/* 是否放弃：failed_attempts >= max_attempts（max<=0 不按次数限）或 elapsed_sec >= budget_sec（budget<=0 不按时间限） → 1 */
int retry_should_give_up(int failed_attempts, int max_attempts, long elapsed_sec, long budget_sec);

/* 连续 connect 失败计数：consec=当前连续失败数（成功后应传 0/外部已清）。
 * 返回更新后的连续失败数；若达到 reset_after（>0）→ *do_reset=1 且返回 0（计数清零）。
 * reset_after<=0 → 不触发 reset，只累加（上限 1000000 防溢出）。 */
int retry_on_connect_fail(int consec, int reset_after, int *do_reset);

#endif
