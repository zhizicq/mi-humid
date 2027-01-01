/*
 * health.c — 定时健康检查判定（纯逻辑，host 可测）
 */
#include "health.h"

int health_should_reopen(int cur, int target) {
    return (cur == 0 && target > 0) ? 1 : 0;
}
