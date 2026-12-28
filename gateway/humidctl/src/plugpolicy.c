/*
 * plugpolicy.c — 温度 → 插座开关（回差：> off 关；< on 开；中间保持）
 */
#include "plugpolicy.h"

int plug_decide(int have_temp, int temp_dc, int cur_on, int temp_off_dc, int temp_on_dc) {
    if (!have_temp) return cur_on;
    if (temp_dc > temp_off_dc) return 0;   /* 温度 > temp_off(24℃) → 关 */
    if (temp_dc < temp_on_dc) return 1;    /* 温度 < temp_on(22℃) → 开 */
    return cur_on;                         /* 22–24℃ 保持 */
}
