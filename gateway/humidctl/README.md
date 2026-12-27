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
- 每轮主循环用最近一次解出的 BLE 温度判断 `plug_decide`：**temp > temp_off(27℃) → 关；temp < temp_on(25℃) → 开；中间保持**（回差，25.0/27.0 都保持）。
- 只在 `target != cur` 时发 `set_properties`（幂等，不用 toggle）；发完睡 0.4s 用 `get_properties` 回读确认（`observed`）；超时/失败只记 `fail`，不卡主循环；两次命令最小间隔 `plug_gap_sec`（默认 60s）。
- 启动时先 `get_properties` 读一次当前状态（`PLUG_INIT siid=2 piid=1 cur=on|off`）；读不到下一轮再试。
- 日志：`PLUG ts=… temp=… cur=… target=… action=on|off|none result=ok|fail|hold observed=…`；token 不打印。
- 配置新增：`plug_ip=192.168.3.35`、`plug_token=<32hex>`、`plug_did=2278517622`、`plug_siid=2`、`plug_piid=1`、`temp_off=27`、`temp_on=25`、`plug_gap_sec=60`。
- miio 协议：header 16B（magic 0x2131 / len / did / stamp）| checksum 16B = MD5(hdr||token||密文) | AES-128-CBC 密文；key=MD5(token)、iv=MD5(key||token)、PKCS7(16)、明文=JSON+0x00；hello=21 31 00 20 + 28×0xFF；stamp 策略 last+elapsed / last+1 / unix / helloStamp+2；同设备发包间隔 ≥1100ms。
- 单测：`test/test_plugpolicy.c`（阈值/回差/边界/无温度）、`test/test_miio.c`（MD5 向量、AES-128 解密向量、JSON 加解密往返、组包/解析往返、错 token→-3、hello 包）。

## 4.1 状态持久化（/data/humidctl.state）

- 单行文本 `cur=<0..5>`（启动时也接受 `4.1=<n>`）；**原子写**：写 `.tmp` → `rename` → `chmod 600`。路径可用 conf 的 `state=` 覆盖（默认 `/data/humidctl.state`）。
- 启动：`state_load()` 读到有效值（0..5）→ `cur=` 直接沿用（`STATE_LOAD cur=N (from …)`）；文件缺失/非法/越界 → `cur=-1`（回退旧行为：首次需要时连一次读 4.1）。
- 写入时机：每次 read41 成功、写后回读成功（observed == target）→ `state_save()`。
- 效果：**开机不再连加湿器**（`current 4.1=` 行不再出现，属于预期）；只有 `target != cur`（湿度跨阈值）时才 connect。
- 注意：若手工在米家 App 改了档位，daemon 会继续用旧的 `cur` 直到下次触发；触发时会先 `read41` 再 re-decide（`decide_level` 用 re-read 的值），不会盲写。
## 主循环 / 时序（重要，已实测）

- 扫广播拿湿度：最多 75s（拿到湿度即提前结束），然后 `end_procedure` 停扫；
- 需要写时：**每 30s 一个扫描窗口**，看到加湿器 adv **≥2 条**才去 `le_gap_connect`（间隔 <1–2s，广播窗口内成功率才高）；
  - connect 等 `le_connection_opened` 最多 26s（实际 chip 自身 20s 窗口）；失败（-14 等超时）→ `le_connection_close` + `end_procedure` → 回到扫描等下一窗口，**不死等**；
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
