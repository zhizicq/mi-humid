# 阶段 3 humidctl_bg.mips run 实测记录（2026-12-28 00:53:56–01:08:50）

二进制：`humidctl_bg.mips` md5 `4d665475663fea203322a1de63cc0f7b`（108,984 B，run 子命令版）
环境：btproxy off + `/tmp/bt_dont_need_startup` + 两次 killall silabs → ttyS1 归 humidctl。
启动：`nohup /tmp/humidctl_bg.mips run --conf /tmp/humidctl.conf > /tmp/humidctl.out 2>&1 &`（pid 17580）

## 日志（/tmp/humidctl.out，节选）
```
2026-12-28 00:53:56 RUN_START serial=/dev/ttyS1 poll=90s rh_low=50 rh_high=55 rh_stop=58 log=/var/log/humidctl.log
2026-12-28 00:53:57 system_hello ok
2026-12-28 00:53:58 RH rh=52 temp=0.0 cur=-1 sensor_adv=1 rssi=-66 humi_adv=1
00:54:28 / 00:54:58 / 00:55:28 / 00:55:58 / 00:56:28 / 00:56:58 / 00:57:28  window: humi adv=0/1 (<2) → next window
2026-12-28 00:57:58 window: humi adv=2 rssi=-38 → connect addr_type=1
2026-12-28 00:58:24 connect fail r=-1014 (step=0) → back to scan
00:58:56 / 00:59:26 / 00:59:56 / 01:00:26 / 01:00:56 / 01:01:26 / 01:01:56 / 01:02:26 / 01:02:56  window (<2)
2026-12-28 01:03:26 window: humi adv=2 rssi=-36 → connect addr_type=1
2026-12-28 01:03:52 connect fail r=-1014 (step=0) → back to scan
2026-12-28 01:04:24 window: humi adv=0 (<2) → next window
2026-12-28 01:04:54 window: humi adv=0 (<2) → next window
2026-12-28 01:04:54 RUN rh=52 target=null cur=-1 action=none result=cannot_read_cur
2026-12-28 01:05:51 RH rh=53 temp=22.7 cur=-1 sensor_adv=20 rssi=-60 humi_adv=1
2026-12-28 01:06:21 / 01:06:51 / 01:07:21  window (<2)
2026-12-28 01:07:51 window: humi adv=3 rssi=-37 → connect addr_type=1
2026-12-28 01:08:17 connect fail r=-1014 (step=0) → back to scan
```

## 观察
- 传感器解算正常：rh=52→53、temp=22.7；`sensor_adv` 多在 1–20 之间。
- 加湿器广播窗口：30s 窗口里大多 0–1 条，命中时 2–3 条（距上次命中 ~5.5 分钟）。
- **三次命中都发生在奇数 round** → `at = round % 2` 取到 1 → 三次全用 `addr_type=1` → 全 -14。
  - 而 00:50 成功的 read41 是 attempt 1 用 `addr_type=0`。
  - 广播报告 `addrType=0`。
  - → 疑似应优先/固定 `addr_type=0`。
- `r=-1014` 是 `connect_and_login` 里写死的日志常量（实际 -14），建议打真值。
- 内存：daemon `VmRSS 224 kB / VmSize 368 kB`（01:06 读）；MemFree 9216–9312。
- 20 个窗口用完后 `RUN … result=cannot_read_cur` → sleep 90 → 重新开始一轮（行为符合设计）。

## 收尾
`kill 17580` → `rm -f /tmp/humidctl* /tmp/bt_dont_need_startup` → `sh /data/gw3-btproxy.sh on`
→ btproxy pid 18451、`:::6053 LISTEN`、HELLO OK、MemFree 8000。
