/*
 * test_state.c — 4.1 状态文件 读/写/非法值 host 单测
 */
#include <stdio.h>
#include <string.h>
#include "../src/state.h"

static int fails = 0;
static void ck(int got, int want, const char *name) {
    int ok = got == want;
    printf("%s %-36s got=%d want=%d\n", ok ? "ok  " : "FAIL", name, got, want);
    if (!ok) fails++;
}
static void wf(const char *path, const char *s) {
    FILE *f = fopen(path, "w");
    fputs(s, f);
    fclose(f);
}

int main(void) {
    const char *p = "test_state.tmpfile";
    int cur = 0;
    remove(p);
    ck(state_load(p, &cur), -1, "missing file → -1");
    ck(cur, -1, "missing → cur=-1");

    ck(state_save(p, 3), 0, "save 3");
    ck(state_load(p, &cur), 0, "load after save");
    ck(cur, 3, "cur=3");

    state_save(p, 0); state_load(p, &cur); ck(cur, 0, "cur=0 valid boundary");
    state_save(p, 5); state_load(p, &cur); ck(cur, 5, "cur=5 valid boundary");

    wf(p, "cur=9\n"); ck(state_load(p, &cur), -1, "cur=9 invalid"); ck(cur, -1, "  cur reset -1");
    wf(p, "cur=-2\n"); ck(state_load(p, &cur), -1, "cur=-2 invalid");
    wf(p, "cur=abc\n"); ck(state_load(p, &cur), -1, "cur=abc invalid");
    wf(p, "cur=3x\n"); ck(state_load(p, &cur), -1, "trailing garbage invalid");
    wf(p, "4.1=2\n"); ck(state_load(p, &cur), 0, "4.1=2 accepted"); ck(cur, 2, "  cur=2");
    wf(p, "cur=3\n"); ck(state_load(p, &cur), 0, "cur=3 accepted"); ck(cur, 3, "  cur=3");
    wf(p, "garbage\n"); ck(state_load(p, &cur), -1, "garbage invalid");

    remove(p);
    printf(fails ? "%d FAILED\n" : "ALL OK\n", fails);
    return fails ? 1 : 0;
}
