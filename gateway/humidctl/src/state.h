/*
 * state.h — 持久化 4.1（加湿器档位）到文件（原子写、chmod 600）
 * 文件内容一行：cur=<0..5>
 */
#ifndef HUMIDCTL_STATE_H
#define HUMIDCTL_STATE_H

/* 读：成功（值 0..5）返回 0 并写 *cur；文件不存在/格式错/值越界 → 返回 -1，*cur = -1 */
int state_load(const char *path, int *cur);
/* 写：写 <path>.tmp → rename → chmod 600。返回 0 ok */
int state_save(const char *path, int cur);

#endif
