/*
 * plugpolicy.h — 温度 → 插座开关（回差）
 *   temp > temp_off → 关(0)；temp < temp_on → 开(1)；两者之间保持。
 *   temp_dc 单位 0.1℃（deci，例如 27.5℃ = 275）；have_temp=0 时保持。
 */
#ifndef HUMIDCTL_PLUGPOLICY_H
#define HUMIDCTL_PLUGPOLICY_H

int plug_decide(int have_temp, int temp_dc, int cur_on, int temp_off_dc, int temp_on_dc);

#endif
