# 网关自启 humidctl 安装记录（2026-12-28 02:27）

## 现状（安装完成并 reboot 验证）
- 网关：192.168.3.34（mgl03）
- 开机后跑：**`/data/humidctl run --conf /data/humidctl.conf`**（pid 1228 after reboot）
- **不跑** btproxy（`/data/gw3-btproxy.mode` = `xiaomi`），**不跑** silabs_ncp_bt
- 已 reboot 多次验证；最终版重启后日志：`HCBOOT3 … → normal reset in app now → RUN_START → system_hello ok → RH rh=56 temp=21.9 → window … → connected → login ok → current 4.1=3 → RUN … target=3 cur=3 action=none result=no_change → sleep 90s`

## 装上 /data 的文件
| 文件 | 大小 | md5 |
|---|---|---|
| `/data/humidctl` | 109,368 | `1e81974a50be76406ea8dbbf3dccd98a` |
| `/data/humidctl.conf`（chmod 600） | 240 | `7728b84b99cabe4dfd55db9d253010e9` |
| `/data/scripts/startup.sh` | 1550 | （见下）|
| `/data/scripts/startup.sh.bak-20261228-0218` | 1105 | `0cf172cc37910f18c14846d5ed983b8c`（原版，含 telnetd+gw3-btproxy restore 行）|

## startup.sh 追加内容（在 `exit 0` 之前；原 telnetd / btproxy restore 行保留）
```sh
echo bgapi > /tmp/bt_dont_need_startup
killall silabs_ncp_bt 2>/dev/null
sleep 2
killall -9 silabs_ncp_bt 2>/dev/null
( sleep 70; echo bgapi > /tmp/bt_dont_need_startup; killall silabs_ncp_bt 2>/dev/null; sleep 1; killall -9 silabs_ncp_bt 2>/dev/null; echo "HCBOOT3 at $(date)" >> /var/log/humidctl.log; reset_bt_target.sh 1 >> /var/log/humidctl.log 2>&1; sleep 4; /data/humidctl run --conf /data/humidctl.conf >> /var/log/humidctl.log 2>&1 ) &
exit 0
```

### 为什么是这个顺序（踩过的三个坑）
1. **必须 `reset_bt_target.sh 1`**：不 reset 芯片不启动，humidctl 会一直 `serial open/hello failed`；reset 后立即 `system_hello ok`。
2. **60 s 时 `sh /data/gw3-btproxy.sh restore` 会删 `/tmp/bt_dont_need_startup`**（脚本 lock 清理 `[ -z "$(proxy_pid)" ] && rm -f $NOSTART`）→ app_monitor 立刻把 `silabs_ncp_bt` 拉回来抢 ttyS1。
   所以必须 **等到 60 s 之后（本脚本用 `sleep 70`）重写一遍 flag + 再 kill silabs**，然后才 reset + 启动 humidctl。
3. 顺序：flag → kill silabs → 等 70s（越过 restore）→ 再 flag + kill silabs → reset → sleep 4 → humidctl run。

## 回滚（恢复 btproxy / 或临时切回）
```
# 停 humidctl，删自启动块（恢复备份即可；备份里 telnetd 行完整）
kill <humidctl pid>            # 或 killall humidctl（comm 可能截断，用 ps 看 pid）
cp /data/scripts/startup.sh.bak-20261228-0218 /data/scripts/startup.sh
sh /data/gw3-btproxy.sh on     # 把 mode 写回 proxy 并起 btproxy
```
（`sh /data/gw3-btproxy.sh on` 会写 mode=proxy 并 killall silabs + 起 btproxy；重启后 restore 会按 mode=proxy 启 btproxy。注意此时 humidctl 仍会由 startup.sh 被拉起 → 先改回 startup.sh 或 kill 掉。）
测试时的临时切换：`sh /data/gw3-btproxy.sh on` + `kill <humidctl pid>`（不重启即可用 btproxy 调试）。

## 能力/状态（上机实测）
- 读取：`RH rh=… temp=… cur=…`、`current 4.1=3`
- 写闭环：`write41 1` 成功（before=3→observed=1）→ daemon 读 cur=1 → `DECISION target=2 rh=54 cur=1` → `WRITE target=2 wr=0` → `observed=2`；下一轮 `DECISION target=3 rh=54 cur=2` → `WRITE target=3` → `observed=3`
- 阈值：`rh_low=55 rh_high=60 rh_stop=63`（<55→3，55–60→2，60–63 保持，≥63→关；cur>2 且 rh<57 保持 3；stepwise 一次一档）
- 串口窗口：`adv≥1` 立刻 connect；一个窗口内 3 次尝试（每次 26s，间隔 6s，addr_type=0）；`login fail step=8` 曾多次出现（同窗口重连后可成功）
- 资源：humidctl VmRSS 224 kB；btproxy 不再启动（省 ~3.6–5.3 MB）

## 备注
- 网关重启后 telnet 仍可用（startup.sh 中 telnetd 行未动）。
- `/var` 是 ramfs：`/var/log/humidctl.log` 重启会清空；每次开机由启动块追加。
- 日志重复两行：plog 同时写 stdout（被重定向到同一文件）与 log 文件 → 正常。
