# humidctl — 网关本机 C 控制器（BGAPI 直连，不依赖 btproxy）

在小米多模网关 ZNDMWG03LM（MIPS 24Kc / softfloat / musl 静态）上直接操作 BLE 芯片（`/dev/ttyS1`，
Silicon Labs BGAPI/SDK 2.13），**完全替代** btproxy（Go，~5.2 MB RSS）+ 自带 ESPhome API。

## 做什么

1. 扫广播（LE 1M，extended scan）：解 MiBeacon v5（AES-128-CCM）→ 温湿度计 `A4:C1:38:1A:C5:73` 的湿度；
2. 阈值判定（与 `mi-humid/lib/level-policy.js` 一致）：
   `rh < lowRh(55) → 3 / 55–60 → 2（3 档时 rh<57 不降，downHyst=2）/ 60–63 保持当前 / ≥63 → 0`（stopRh=63），stepwise 一次一档；
3. 只在 `target != current` 时连加湿器 `FF:FF:7B:02:1C:F2`：19 步 mijia_ble_secure 握手（WWR 写 0x0015/0x0018）
   → 读 4.1（业务 0x0024 快照）→ 写 4.1 → 回读确认（≤90s）→ disconnect；
4. 日志 `/var/log/humidctl.log`（不写 /data，不打 key）。

## 构建（PC 上，zig 0.13.0）

```
toolchains\zig-windows-x86_64-0.13.0\zig.exe cc -target mipsel-linux-musl -O2 -static -s ^
  -o humidctl.exe src\humidctl_bg.c src\bgapi.c src\mibeacon.c src\mible.c src\crypto.c
```
（target 必须 `mipsel-linux-musl`；写 `-musleabi` 会报找不到 libc。产物约 **109 KB**，mips32 LE 静态 ELF。）

主机单测（w64devkit gcc）：
```
gcc -O2 -o test\test_crypto.exe   test\test_crypto.c   src\crypto.c    && test\test_crypto.exe
gcc -O2 -o test\test_mibeacon.exe test\test_mibeacon.c src\mibeacon.c src\crypto.c
test\test_mibeacon.exe <32-hex sensor_bindkey>     # 3 条真向量 52.9 / 21.2 / 52.0 + 错 key
```

## 文件

| 文件 | 说明 |
|---|---|
| `src/crypto.c/h` | AES-128（ECB block）/ AES-128-CCM（aad、tag4）/ SHA-256 / HMAC-SHA256 / HKDF-SHA256，自实现零依赖 |
| `src/bgapi.c/h` | UART `/dev/ttyS1` 115200 8N1 raw；CTS 高后开 RTS/CTS；host→chip **raw** 命令帧 `[0x20\|lenHi, lenLo, class, id, payload…]`；chip→host **SLIP**（0xC0 定界，DB DC/DB DD）；命令/事件收发 |
| `src/mibeacon.c/h` | FE95 service data → frame（fc/product_id/counter/mac…）→ AES-128-CCM 解密 → TLV（0x1004 温度 i16/10、0x1006 湿度 u16/10、0x100A 电池） |
| `src/mible.c/h` | `le_gap_connect` → 19 步握手（HKDF/HMAC、`mible-login-info`）→ 业务帧（0x0021 写 / 0x0024 收，CCM appKey/devKey，独立 ccm/plain 计数）→ 读/写 4.1、对时 4.7 |
| `src/humidctl_bg.c` | 子命令（scan / read41 / write41 / run）+ 配置 + 主循环 + 日志 |
| `test/` | `test_crypto.c`（NIST/CCM/SHA/HMAC 向量）、`test_mibeacon.c`（3 条真 adv） |

## 配置 `/data/humidctl.conf`（key=value，`chmod 600`）

```
serial=/dev/ttyS1
sensor_mac=A4:C1:38:1A:C5:73
sensor_bindkey=<32 hex，tokens.json 的 beaconkey>
humidifier_mac=FF:FF:7B:02:1C:F2
humidifier_token=<24 hex，tokens.json 的 token>
rh_low=55
rh_high=60
rh_stop=63
poll_sec=90
log=/var/log/humidctl.log
```
**key 不进日志/输出**。`sensor_bindkey` 必须 32 hex（16B），`humidifier_token` 常见 24 hex（12B）。

## 子命令

```
humidctl scan [--conf C] [sec=90]        # 只扫广播 + 解 MiBeacon（不连设备）：打 HUM / SCAN_DONE，exit 0=拿到湿度
humidctl read41 [--conf C]               # 只读：连加湿器 → 握手 → 读 4.1 → 打 READ41 workmode=<n>（只读，不写）
humidctl write41 <0..5> [--conf C]       # 写：读 before → 写 4.1 → 回读 ≤90s → WRITE41 ok=1 target=… observed=…
humidctl run [--conf C]                  # daemon 主循环（= 生产用法）
```
（`--conf` 与数字参数顺序任意；`write41` 的 target 是那个数字。）

## 部署 / 启动顺序（ble-probe 执行；humidctl 与 btproxy 只能二选一）

```
sh /data/gw3-btproxy.sh off
echo bgapi > /tmp/bt_dont_need_startup     # app_monitor 只看它是否存在（否则 5s 内把 silabs_ncp_bt 拉回来占 ttyS1）
sleep 2; killall silabs_ncp_bt; sleep 1; killall silabs_ncp_bt 2>/dev/null
/data/humidctl run --conf /data/humidctl.conf >/dev/null 2>&1 &
```
（程序启动时也会自己 touch `/tmp/bt_dont_need_startup`；串口打不开/hello 无响应 → 打日志、5s 重试。）

观察：`tail -f /var/log/humidctl.log`（`RUN` 行 / `RH` 行 / `DECISION` / `WRITE` / `WRITE41`）。

### 回滚

```
killall humidctl 2>/dev/null
rm -f /tmp/bt_dont_need_startup
sh /data/gw3-btproxy.sh on
# 验 hello（ESPHome API 1.12）正常即可
```
**不建议现在改 `/data/scripts/startup.sh`**（等实测稳、用户确认后再加 `(sleep 75; /data/humidctl >> /var/log/humidctl.log 2>&1) &`）。

## 温度 → 插座（miIO，UDP 54321）

- 设备：小米智能插座 4，192.168.3.35，did 2278517622，model xiaomi.plug.04；miio-probe 只读实测确认开关 = siid=2 piid=1 `on`（bool，read/write/notify，true=开）。
- 每轮主循环用最近一次解出的 BLE 温度判断 `plug_decide`：**temp > temp_off(24℃) → 关；temp < temp_on(22℃) → 开；中间保持**（回差，22.0/24.0 边界都保持）。
- 只在 `target != cur` 时发 `set_properties`（幂等，不用 toggle）；发完睡 0.4s 用 `get_properties` 回读确认（`observed`）；超时/失败只记 `fail`，不卡主循环；两次命令最小间隔 `plug_gap_sec`（默认 60s）。
- 启动时先 `get_properties` 读一次当前状态（`PLUG_INIT siid=2 piid=1 cur=on|off`）；读不到下一轮再试。
- 日志：`PLUG ts=… temp=… cur=… target=… action=on|off|none result=ok|fail|hold observed=…`；token 不打印。
- 配置新增：`plug_ip=192.168.3.35`、`plug_token=<32hex>`、`plug_did=2278517622`、`plug_siid=2`、`plug_piid=1`、`temp_off=24`、`temp_on=22`、`plug_gap_sec=60`。
- miio 协议：header 16B（magic 0x2131 / len / did / stamp）| checksum 16B = MD5(hdr||token||密文) | AES-128-CBC 密文；key=MD5(token)、iv=MD5(key||token)、PKCS7(16)、明文=JSON+0x00；hello=21 31 00 20 + 28×0xFF；stamp 策略 last+elapsed / last+1 / unix / helloStamp+2；同设备发包间隔 ≥1100ms。
- 单测：`test/test_plugpolicy.c`（阈值/回差/边界/无温度）、`test/test_miio.c`（MD5 向量、AES-128 解密向量、JSON 加解密往返、组包/解析往返、错 token→-3、hello 包）。

## 4.1 状态持久化（/data/humidctl.state）

- 单行文本 `cur=<0..5>`（启动时也接受 `4.1=<n>`）；**原子写**：写 `.tmp` → `rename` → `chmod 600`。路径可用 conf 的 `state=` 覆盖（默认 `/data/humidctl.state`）。
- 启动：`state_load()` 读到有效值（0..5）→ `cur=` 直接沿用（`STATE_LOAD cur=N (from …)`）；文件缺失/非法/越界 → `cur=-1`（回退旧行为：首次需要时连一次读 4.1）。
- 写入时机：每次 read41 成功、写后回读成功（observed == target）→ `state_save()`。
- 效果：**开机不再连加湿器**（`current 4.1=` 行不再出现，属于预期）；只有 `target != cur`（湿度跨阈值）时才 connect。
- 注意：若手工在米家 App 改了档位，daemon 会继续用旧的 `cur` 直到下次触发；触发时会先 `read41` 再 re-decide（`decide_level` 用 re-read 的值），不会盲写。
## 功能开关 / 状态文件 / 热重读（配合网页面板）

- conf 新增 `auto_humidifier=1`、`auto_plug=1`（1=开，0=关；也接受 true/yes/on 与 false/no/off；缺省=1）。
  - `auto_humidifier=0`：不做湿度判定、**不连加湿器**；每轮日志 `RUN … action=none result=humidifier_disabled`。
  - `auto_plug=0`：不评估温度→插座（不做 miio 读写）；每轮日志 `PLUG … action=none result=feature_disabled`。
- **热重读**：daemon 每轮主循环开头都会 `load_conf()` 重读 `/data/humidctl.conf`（失败保留旧值 `CONF_RELOAD failed`）；改阈值/开关**不用重启 daemon**，最迟下一轮生效（开关变化会打 `CONF_RELOAD auto_humidifier=… auto_plug=…`）。
- **状态文件** `/var/run/humidctl.status`（conf `status=` 可改；/var/run 不可写时回退 `/tmp/humidctl.status`；原子写 tmp+rename）；每轮一行 key=value：
  `ts=<unix> rh=<int %> temp=<0.1℃> cur=<4.1| -1> plug=on|off|unknown auto_humidifier=0|1 auto_plug=0|1 sensor_adv= humi_adv= rssi= rh_low= rh_high= rh_stop= temp_off= temp_on=`
  （网页读这个文件显示状态即可；不含任何 token）。
- `humidctl.conf.example` 是带注释的模板（密钥用占位符）。
## 状态文件新字段 / 命令文件（网页面板手动控制）

### status 新字段（/var/run/humidctl.status）
- `humi_last_seen=<unix秒>`、`sensor_last_seen=<unix秒>`：最近一次在主扫描或窗口扫描里看到该 MAC 广播的时间（0=还没见过）。网页可用 `now - last_seen` 判在线（如 < 300s 在线）。
- `level=<4.2 最近已知值>`（-1=未知）：来自业务快照解析（`mible_read_props`，4.1/4.2 等 4.x piid）。
- `last_cmd=<workmode|level|refresh|none>`、`last_cmd_result=<ok|fail|空>`、`last_cmd_ts=<unix秒>`、`last_cmd_observed=<回读值|-1>`：最近一次命令文件执行结果。
- `busy=0|1`：1=正在处理命令（连接/握手重试中）。网页在 `busy=1` 或 `now-last_cmd_ts<300` 时显示「连接中…」，不要判离线。
- **长命令期间 status 也保持新鲜**：mible 的等待循环每 ~2s 触发 tick（`mible_set_tick`）→ 重写 status（`ts` 更新、`busy=1`）；`connect` 成功 / `login` 成功时把 `humi_last_seen` 置为当前时间（设备确实活着）。命令的 connect 预算 = 180s（`connect_and_login(..., budget_sec=180)`，超了就打 `connect budget (180s) exhausted → give up` 并记 fail）。
- `last_read_ts=<unix秒>`：最近一次成功读 4.x 业务快照的时间（每次 `mible_read_props()` 成功即更新；从未读过=0）。网页判断 `now - last_read_ts > 300` → 写 `refresh=1` 到命令文件即可触发重读。
- **4.x 只读属性（来自最近一次成功连上读到的业务快照，跨轮保留；未读过 = -1）**：
  `battery=<4.8 电量%>`、`charging=<4.9 充电状态；2=充电中（之前实测）>`、`light44=<4.4 灯>`、`displayrh410=<4.10 显示>`、`repeat46=<4.6>`、`targethum43=<4.3 目标湿度>`、`timer45=<4.5 定时工作；uint16；65535=未设定时>`、`level=<4.2 喷雾大小>`。
  （每次 `mible_read_props()` 成功都 merge 进全局快照；长时间没连上也保留上次值，不重置为 -1。）

### 命令文件（/var/run/humidctl.cmd，conf 可改 `cmdfile=`）
- 网页写一行或多行 key=value：`workmode=0|1|2|3`（4.1 workmode：0=关 1=L1 2=L2 3=L3）、`level=1..100`（4.2 喷雾大小）、`refresh=1`（只重读 4.x 快照：connect→login→read，不写任何 4.1/4.2）、`targethum=0..100`（写 4.3 目标湿度，u8）、`timer=1..65535`（写 4.5 定时工作，u16 type 0x30）、`repeat=0..255`（写 4.6 重复，u8）。
- daemon 在每轮 poll 的 sleep 里以 **1 秒切片**每秒 `cmd_load()` 检查该文件；**读到即删除**（一次性，不重试）。
- 执行：`connect_and_login`（窗口法/55s connect 等待/3 次尝试）→ 读 props（before）→ `mible_write_workmode` 或 `mible_write_u8(4,2,v)` → 回读 ≤30s 确认 → 日志
  `CMD workmode=<v> result=ok|fail observed=<v> wr=<0|负> (step=<n>)` 或 `CMD level=<v> result=… observed=…`。
- 连不上/超时：`CMD <key> result=fail reason=connect`（文件已删）；结果写入 status 的 `last_cmd_*` 字段供网页显示。
- 命令**不受 auto_humidifier / auto_plug 开关限制**（手动命令始终执行）；命令执行优先于当轮自动决策——执行完继续正常一轮。
- `workmode` 成功 → 更新 `cur` 并 `state_save`；`level` 成功 → 更新 `level`（status）。不是合法的值（workmode 不在 0–5 / level 不在 1–100）会被忽略；全无有效键则文件被删且不做任何动作。
## temp 未知时的约定（2026-12-28）
- 扫描 break 改为 **`hum_dc >= 0 && have_temp_cycle`**（湿度+温度都拿到才提前结束；仍受 75s 超时）。
- 温度未知时：日志 `RH … temp=unknown`、status `temp=unknown`（**不再写 -99**）；网页见 `temp` 为空/-99/unknown/缺失 一律显示「—（未知）」。

## 4.5 auto-power-on（定时工作）语义（2026-12-28 实测）
- 可写有效范围 **1..4095**（12-bit）：写 `timer=600` → 回读 600 ✔；写 `4096`/`65535` → 回读 **4095**（被钳到上限）；写 `0` → 回读 **4095**（不是清空/重置）。
- 出厂默认 **65535**（=「未设置」）**写不回去**（写 65535 被存成 4095）。
- 命令文件 `timer=` 只接受 1..4095（其它值忽略，文件仍被删、不触发命令）；UI 控件上限建议 4095，读到的 65535 显示「未设置/默认」。
- 4.3 `targethum=`（0..100）：写 ACK 成功，但设备周期上报快照不含 4.3 → 回读 `observed=-1`，按规则记 `ok`；`targethum43` 状态字段仍为 -1。

## 定时健康检查（health_sec，默认 600s）
- 目的：加湿器有时会「自动停止」（4.1=0）但湿度策略仍要求加湿（target>0）—— 平时我们只在 target≠cur 才连，所以发现不了它停了。
- 行为：daemon 每 `health_sec` 秒（0=禁用）连一次加湿器（connect_and_login，180s 预算）→ 读 4.x 快照（含 4.1）→
  - 若 `4.1==0` 且按当前湿度策略 `decide_level(rh, cur)` 算出 `target>0` → 写回 target → 回读 ≤30s → 日志 `HEALTH stopped→reopen target=3 result=ok observed=3`；
  - 否则 → 日志 `HEALTH cur=3 ok (target=3, rh=49)`；
  - 连接/读失败 → `HEALTH result=fail reason=connect|read`（不影响主循环，下周期再试）。
  - `auto_humidifier=0` → 跳过（`HEALTH skip auto_humidifier=0`）。
- status 新增 `last_health_ts=<unix秒>`（最近一次健康检查时间）。

## 命令重试队列 + 蓝牙 reset（2027-01-01）

### 行为
- `cmdfile_service`（主循环开头 + sleep 每 1s 切片调用）读命令文件：新命令 → 覆盖 pending、立即尝试。
- **连接类失败**（`reason=connect`：窗口无广播 / connect -14 / login step8 / 180s 预算耗尽）→ **命令保留 pending**：
  退避 `20s → 40s → 60s → 60s …`（`retry_backoff_sec`），到点自动再试；
  最多 `cmd_max_attempts`（默认 8）次或总时长 `cmd_retry_budget`（默认 600s，从首次收到算）→ 放弃：`CMD … result=fail reason=connect attempts=N gave_up elapsed=…`。
- **非连接类失败**（写后回读不一致等）→ 不重试：`CMD … result=fail attempts=N reason=non_connect`。
- 任意新命令到达 → 覆盖旧 pending（以最后一次为准，`CMD override pending [old] → new cmd`）。
- **连续 connect 失败**（auto+cmd 共用计数，连接成功即清零）达到 `reset_after`（默认 2）→ 自动 reset 蓝牙芯片：
  `bg_close → system(reset_cmd) → sleep(4) → bg_open + hello（重试）`；日志：
  `CONNECT_FAIL why=cmd consec=2/2 → BT_RESET`、`BT_RESET (after 2 connect fails) → reset chip + retry (cmd)`、`BT_RESET cmd rc=…`、`BT_RESET reinit ok (hello)|FAILED`；之后继续按退避重试。
- 主循环自动路径（读 cur、DECISION→WRITE、HEALTH）同样走 `connect_tracked`（连续失败也会 reset）。
- reset 期间 `busy=1`，tick 照常刷 status 的 ts。

### conf 新键（默认值）
`cmd_max_attempts=8`、`cmd_retry_budget=600`、`reset_after=2`、`reset_cmd=reset_bt_target.sh 1 >> /var/log/humidctl.log 2>&1`

### status 新字段
- `pending_cmd=workmode=0`（无则 `none`；多键用逗号，如 `workmode=0,level=50`）
- `cmd_attempts=2`（已尝试次数）
- `cmd_next_retry_ts=<unix>`（pending 时下次重试时间，无则 0）
- 重试期间 `last_cmd_result=pending`；成功 `ok`（`last_cmd_observed` 为回读值）；最终失败 `fail`。

### 日志示例
```
CMD received workmode=0 level=-1 refresh=-1 targethum=-1 timer=-1 repeat=-1 pending=[workmode=0]
CMD workmode attempt=1/8 [workmode=0]
CONNECT_FAIL why=cmd consec=1/2
CMD workmode result=pending attempts=1 reason=connect next_retry_in=20s
... (20s 后) CMD workmode attempt=2/8 [workmode=0]
CONNECT_FAIL why=cmd consec=2/2 → BT_RESET
BT_RESET (after 2 connect fails) → reset chip + retry (cmd)
BT_RESET cmd rc=0 [reset_bt_target.sh 1 >> /var/log/humidctl.log 2>&1]
BT_RESET reinit ok (hello)
CMD workmode result=ok observed=0 attempts=2 [workmode=0]
```

## 主循环 / 时序（重要，已实测）

- 扫广播拿湿度：最多 75s（拿到湿度即提前结束），然后 `end_procedure` 停扫；
- 需要写时：**每 30s 一个扫描窗口**，看到加湿器 adv **≥2 条**才去 `le_gap_connect`（间隔 <1–2s，广播窗口内成功率才高）；
  - connect 等 `le_connection_opened` 最多 **55s**（2026-12-28 实验：26s→55s）；失败（-14 等超时）→ `le_connection_close` + `end_procedure` → 回到扫描等下一窗口。
  纠正：之前说的「chip 20s 窗口 / 0x208」有误 —— Silabs 文档：`le_gap_connect` 会一直重试直到我们 close，超时是应用自己取消的（见 le_gap 文档「the stack will try to connect forever」）。
  - 上机实测：humidifier 广播稀疏（burst 后长睡 17–34s，甚至 60s 一条都没有）→ 窗口外 connect 必然失败；窗口内（30s ≥2 条）连接成功（2026-12-28 00:50 实测 `READ41 workmode=2`）；
- 写完：disconnect + end_procedure；之后 `poll_sec` 睡眠再进下一轮（全程不放开 ttyS1 给别的进程）。

- **addr_type 固定 0**（广播 addrType=0；2026-12-28 实测成功的 connect 都是 0；早期 btproxy 时代 type 0/1 交替已废弃）。connect 失败日志打真实返回值 r=-14（等 opened 超时）。

## 日志字段（`/var/log/humidctl.log`）

- `RUN_START serial=… poll=… rh_low=…`；`RH rh=… temp=… cur=… sensor_adv=… rssi=… humi_adv=…`
- `DECISION target=… rh=… cur=…`；`window: humi adv=N rssi=… → connect addr_type=…`；`connected conn=…`；`login ok`
- `RUN ts=… rh=… target=… cur=… action=none|read|write result=ok|FAIL|no_change observed=… rssi=…`
- `WRITE target=… wr=… (step=…)`、`WRITE41 ok=… target=… observed=…`
- 失败码：`r=-14` connect 等 opened 超时；`step=<n>` 握手第 n 步（对应 auth.js 19 步）；`r=-10x` 读 4.1（101/102=CCCD 写失败、103=解密失败、104=链路断、105=超时）；`wr=-2xx` 写（203=等 RCV_RDY、207=等 ACK 超时）。

## 已实测（2026-12-27/28，ble-probe 上机）

| 项 | 结果 |
|---|---|
| 开串口 + hello + bt_address | OK（`64:90:C1:78:DA:1B`） |
| 扫广播 | 20s 422 adv / 10 distinct；加湿器 3 次（−41 dBm）、温湿度计 15 次 |
| MiBeacon 解密 | `hum=51.4 temp=22.5`（90s、target_advs=24 decoded=24） |
| 19 步握手 + 读 4.1 | `connected conn=1 → login ok → READ41 workmode=2`（00:50，命中广播窗口后 <1s 连上） |
| 内存 | `scan` VmRSS 144 kB；`read41` VmRSS 176 kB / VmPeak 336 kB |
| vs btproxy | btproxy VmRSS 5,264 kB + silabs_ncp_bt 2,592 kB；停掉后 MemFree 9.3–9.6 MB（原 ~7.6–8.0 MB） |

## 备注（2026-12-28）
- **addr_type=0 固定**：广播 addrType=0，实测成功的 connect 都是 0（早期 btproxy 时代 0/1 交替已废弃）。connect 失败日志打真实返回值 r=-14（等 opened 超时）。
- 窗口法：30s 窗口 humidifier adv ≥2 条 → connect；失败回扫描。
