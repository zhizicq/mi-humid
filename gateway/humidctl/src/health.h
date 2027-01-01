/*
 * health.h — 定时健康检查判定：加湿器「自动停止」（4.1==0）但策略 target>0 → 应重开
 */
#ifndef HUMIDCTL_HEALTH_H
#define HUMIDCTL_HEALTH_H

int health_should_reopen(int cur, int target); /* cur==0 && target>0 → 1，否则 0 */

#endif
