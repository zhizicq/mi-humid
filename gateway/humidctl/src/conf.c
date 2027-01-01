/*
 * conf.c — humidctl 配置加载（key=value；每轮可重读）
 */
#include "conf.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>

#define MAXLINE 256

int gate_target(int enabled, int proposed, int cur) { return enabled ? proposed : cur; }

static int parse_bool(const char *v) {
    if (!strcmp(v, "true") || !strcmp(v, "yes") || !strcmp(v, "on")) return 1;
    if (!strcmp(v, "false") || !strcmp(v, "no") || !strcmp(v, "off")) return 0;
    return atoi(v) ? 1 : 0;
}

int cf_hexval(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}
int cf_unhex(const char *s, uint8_t *out, size_t max) {
    size_t n = 0;
    while (s[0] && s[1]) {
        int a = cf_hexval(s[0]), b = cf_hexval(s[1]);
        if (a < 0 || b < 0 || n >= max) return -1;
        out[n++] = (uint8_t)((a << 4) | b);
        s += 2;
    }
    return (int)n;
}

static void trim(char *s) {
    size_t n = strlen(s);
    while (n && (s[n - 1] == '\n' || s[n - 1] == '\r' || s[n - 1] == ' ' || s[n - 1] == '\t')) s[--n] = 0;
    char *p = s;
    while (*p == ' ' || *p == '\t') p++;
    if (p != s) memmove(s, p, strlen(p) + 1);
}

int load_conf(const char *path, conf_t *c) {
    memset(c, 0, sizeof(*c));
    snprintf(c->serial, sizeof(c->serial), "/dev/ttyS1");
    snprintf(c->logpath, sizeof(c->logpath), "/var/log/humidctl.log");
    c->rh_low = 55; c->rh_high = 60; c->rh_stop = 63; c->poll_sec = 90; c->health_sec = 600;
    c->cmd_max_attempts = 8; c->cmd_retry_budget = 600; c->reset_after = 2;
    snprintf(c->reset_cmd, sizeof(c->reset_cmd), "reset_bt_target.sh 1 >> /var/log/humidctl.log 2>&1");
    c->plug_siid = 2; c->plug_piid = 1; c->temp_off = 24; c->temp_on = 22; c->plug_gap_sec = 60;
    c->auto_humidifier = 1; c->auto_plug = 1;
    snprintf(c->state_path, sizeof(c->state_path), "/data/humidctl.state");
    snprintf(c->status_path, sizeof(c->status_path), "/var/run/humidctl.status");
    snprintf(c->cmdfile, sizeof(c->cmdfile), "/var/run/humidctl.cmd");
    snprintf(c->path, sizeof(c->path), "%s", path);
    FILE *f = fopen(path, "r");
    if (!f) {
        fprintf(stderr, "[humidctl] conf %s: %s\n", path, strerror(errno));
        return -1;
    }
    char line[MAXLINE];
    while (fgets(line, sizeof(line), f)) {
        trim(line);
        if (!line[0] || line[0] == '#') continue;
        char *eq = strchr(line, '=');
        if (!eq) continue;
        *eq = 0;
        char *k = line, *v = eq + 1;
        trim(k); trim(v);
        if (!strcmp(k, "serial")) { snprintf(c->serial, sizeof(c->serial), "%s", v); }
        else if (!strcmp(k, "sensor_mac")) { snprintf(c->sensor_mac, sizeof(c->sensor_mac), "%s", v); }
        else if (!strcmp(k, "sensor_bindkey")) { int n = cf_unhex(v, c->sensor_bindkey, 16); c->have_bindkey = (n == 16); }
        else if (!strcmp(k, "humidifier_mac")) { snprintf(c->humidifier_mac, sizeof(c->humidifier_mac), "%s", v); }
        else if (!strcmp(k, "humidifier_token")) { int n = cf_unhex(v, c->humidifier_token, 16); c->have_token = (n > 0); c->token_len = n; }
        else if (!strcmp(k, "rh_low")) c->rh_low = atoi(v);
        else if (!strcmp(k, "rh_high")) c->rh_high = atoi(v);
        else if (!strcmp(k, "rh_stop")) c->rh_stop = atoi(v);
        else if (!strcmp(k, "poll_sec")) c->poll_sec = atoi(v);
        else if (!strcmp(k, "health_sec")) c->health_sec = atoi(v);
        else if (!strcmp(k, "cmd_max_attempts")) c->cmd_max_attempts = atoi(v);
        else if (!strcmp(k, "cmd_retry_budget")) c->cmd_retry_budget = atoi(v);
        else if (!strcmp(k, "reset_after")) c->reset_after = atoi(v);
        else if (!strcmp(k, "reset_cmd")) snprintf(c->reset_cmd, sizeof(c->reset_cmd), "%s", v);
        else if (!strcmp(k, "log")) snprintf(c->logpath, sizeof(c->logpath), "%s", v);
        else if (!strcmp(k, "plug_ip")) snprintf(c->plug_ip, sizeof(c->plug_ip), "%s", v);
        else if (!strcmp(k, "plug_token")) { int n = cf_unhex(v, c->plug_token, 16); c->have_plug_token = (n == 16); }
        else if (!strcmp(k, "plug_did")) { c->plug_did = (unsigned int)strtoul(v, NULL, 10); c->have_plug_did = (c->plug_did != 0); }
        else if (!strcmp(k, "plug_siid")) c->plug_siid = atoi(v);
        else if (!strcmp(k, "plug_piid")) c->plug_piid = atoi(v);
        else if (!strcmp(k, "temp_off")) c->temp_off = atoi(v);
        else if (!strcmp(k, "temp_on")) c->temp_on = atoi(v);
        else if (!strcmp(k, "plug_gap_sec")) c->plug_gap_sec = atoi(v);
        else if (!strcmp(k, "state") || !strcmp(k, "state_file")) snprintf(c->state_path, sizeof(c->state_path), "%s", v);
        else if (!strcmp(k, "auto_humidifier")) c->auto_humidifier = parse_bool(v);
        else if (!strcmp(k, "auto_plug")) c->auto_plug = parse_bool(v);
        else if (!strcmp(k, "status") || !strcmp(k, "status_file")) snprintf(c->status_path, sizeof(c->status_path), "%s", v);
        else if (!strcmp(k, "cmdfile") || !strcmp(k, "cmd_file")) snprintf(c->cmdfile, sizeof(c->cmdfile), "%s", v);
    }
    fclose(f);
    return 0;
}
