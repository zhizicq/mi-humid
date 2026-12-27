# 加湿器广播轮询 + read41 成功记录（2026-12-28 00:48–00:52）

条件：30s 内 `FF:FF:7B:02:1C:F2` ≥2 条 → 立即跑 read41（同一 shell 里 mini_scan 退出后立刻起 read41）。

```
POLL i=1 t=00:48:58 humidifier_seen=0     (mini_scan 30s)
POLL i=2 t=00:49:30 humidifier_seen=0     (mini_scan 30s)
POLL i=3 t=00:50:02 humidifier_seen=2     ← 命中，立刻 read41（间隔 <1s）
GO_READ41
humidctl read41: open /dev/ttyS1 ok (flow=1)
system_hello: ok
attempt 1/6: connect addr_type=0 mac=ffff7b021cf2
connected: conn=1
login ok
READ41 workmode=2
READ41_DONE
```

- 用的是新版 `humidctl_bg.mips`（md5 `bdc07c09682743e18520a89cbd6e5bf2`, 92,792 B）
- 广播规律（本段）：00:48:58 / 00:49:30 两个 30s 窗口都没见到；00:50:02 的窗口见到 2 条 → **它确实有「几分钟无广播」的睡眠段**；一旦某 30s 窗口出现 ≥2 条，connect 立即成功。
- 成功一次就拿到：connected conn=1 → 19 步 login ok → READ41 workmode=2（当前档位 2 档）

## 恢复
```
rm -f /tmp/humidctl_bg.mips /tmp/mini_scan.mips /tmp/humidctl.conf /tmp/bt_dont_need_startup
sh /data/gw3-btproxy.sh on
```
→ btproxy pid 17329、`:::6053 LISTEN`、HELLO OK（api=1.12）、MemFree 8048 kB。8899 已停、暂存文件已删。
