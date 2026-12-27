# mi-humid：米家 BLE 温湿度计 → AIVI JS03 加湿器 + 米家插座4（全部跑在小米多模网关上）

> **一条本地闭环**：米家蓝牙温湿度计（MiBeacon v5）的**湿度**决定 AIVI JS03 加湿器的档位，**温度**决定米家插座4 的开关；
> 全部逻辑跑在 **小米多模网关 ZNDMWG03LM（mgl03）本机**的 C daemon `humidctl` 里 —— 直连 `/dev/ttyS1` 的 Silicon Labs BLE 芯片（BGAPI），
> 不依赖 btproxy、不依赖 PC、不依赖云。
>
> 状态时间：**2026-12-28**。PC 上的旧 JS 控制器（`controller.js` / `lib/`）保留为**兜底/调试**用途，详见文末「历史与旧版」。

---

## 当前状态（2026-12-28）

| 能力 | 状态 |
|---|---|
| 扫 BLE 广播 → MiBeacon v5（AES-128-CCM）解密 → 温湿度 | **已实测**（`hum=51.4 temp=22.5`，20s 内 24/24 解密） |
| 19 步 `mijia_ble_secure` 握手 → 读 `4.1` → 写 `4.1` → 回读确认 | **已实测**（`3→2`、`1→2→3`，回读 `observed` 与目标一致） |
| 温度 → 插座4 开关（miIO UDP 54321，`siid=2 piid=1`） | **已实测**（off / on 均有回读观测） |
| `cur` 持久化（`/data/humidctl.state`，原子写） | **已实测**（开机不再连加湿器） |
| 开机自启（`/data/scripts/startup.sh` 追加块，reboot 多次验证） | **已实测**（重启后 `RUN_START → system_hello ok → RH → …`） |
| 资源 | `humidctl` **VmRSS 224 kB**（旧 btproxy + silabs_ncp_bt 合计 ≈5.2 MB + 2.6 MB，已不再启动） |

---

## 策略

**湿度 → 加湿器档位**（`rh_low=55 / rh_high=60 / rh_stop=63`，`downHyst=2`，stepwise 一次一档）

| 湿度 | 目标档位 (`4.1`) |
|---|---|
| `rh < 55` | 3 |
| `55 ≤ rh < 60` | 2 |
| `60 ≤ rh < 63` | 保持当前 |
| `rh ≥ 63` | 0（关） |

- 回差：当前档位 > 2（即 3）且 `rh < 57` 时不降档（`downHyst=2`）；
- stepwise：一次只挪一档；仅在 `target != cur` 时才连加湿器。

**温度 → 插座4**

| 温度 | 目标 |
|---|---|
| `temp > 27` | 关（off） |
| `temp < 25` | 开（on） |
| `25–27` | 保持 |

- 只写 `set_properties`（幂等），发完等 0.4 s `get_properties` 回读；两命令最小间隔 `plug_gap_sec`（默认 60 s）。

---

## 架构

```
                         ┌──────────── 小米多模网关 mgl03 (192.168.3.34) ─────────────┐
                         │                                                            │
  BLE 温湿度计            │   /dev/ttyS1  115200 8N1 (Silabs BGAPI)                    │
  A4:C1:38:1A:C5:73 ──────┼─► humidctl (C daemon, mips32 LE static, 109 KB, RSS 224KB)  │
  (MiBeacon v5 adv)      │      ├─ 解 MiBeacon 湿度/温度（AES-128-CCM）             │
                         │      ├─ level-policy（55/60/63, downHyst=2, stepwise）   │
                         │      ├─ 连加湿器 → 19 步握手 → 读/写 4.1 → 回读           │
                         │      └─ 温度 → miIO UDP 54321 → 插座4 (192.168.3.35)      │
                         │   /data/humidctl.conf (600)  /data/humidctl.state         │
                         └────────────────────────────────────────────────────────────┘
                                   │ BLE (连接)                             │ miIO/UDP (LAN)
                                   ▼                                        ▼
                    AIVI JS03 加湿器 FF:FF:7B:02:1C:F2              米家智能插座4 192.168.3.35
                    (mijia_ble_secure, 4.1 workmode / 4.7 对时)     did 2278517622, siid=2 piid=1
```

**PC 侧旧 JS 控制器（保留）**：`controller.js` + `lib/` + `miio/` + `ble/secure/` —— 通过 ADB 操作米家 UI 或走 PC BLE 栈控制加湿器，用于**兜底 / 调试 / 协议实验**；生产路径已切到网关 `humidctl`。

---

## 目录

```
gateway/humidctl/      ★ 网关本地 C daemon（生产实现）
  src/                 C 源码：bgapi / mibeacon / mible / crypto / miio / humidctl_bg / …
  test/                主机单测（test_crypto / test_mibeacon / test_miio / test_plugpolicy / …）
  README.md            构建、子命令、部署/回滚、日志字段、实测数据（**细节以它为准**）
  autostart-install.md 开机自启安装记录（startup.sh 追加块 + 三个坑）
  humidctl.conf.example 配置模板（真值用 <…> 占位）
gateway/btproxy/       旧 Go 版 btproxy 源码（已被 humidctl 替代，留档）
gateway/*.js           旧网关探针脚本（ble-env*.js / gw3-lifecycle.js）
lib/ + controller.js   PC 侧 JS 控制器（旧/兜底）
ble/secure/            mijia_ble_secure 协议栈 JS 实现（auth / codec / session / ops / plan / secure-ctl / test）
ble/gw3-bridge/        ESPHome BLE API 桥（旧 btproxy 时代）
miio/                  miIO 协议 + 云登录（mihome_auth.js / miio.js / token-diff.js / device-identify.md …）
humidifier/            JS03 / 插座 / 网关 的 miot-spec 摘要与探针（spec-js03.md、*_probe.js、*_identify.md）
test/                  PC 侧 JS 单测（node --test）
```

---

## 构建

### 1) 网关二进制（PC 上交叉编译，zig 0.13.0）

```bat
toolchains\zig-windows-x86_64-0.13.0\zig.exe cc -target mipsel-linux-musl -O2 -static -s ^
  -o humidctl.exe src\humidctl_bg.c src\bgapi.c src\mibeacon.c src\mible.c src\crypto.c
```

- `-target` 必须写 **`mipsel-linux-musl`**（写 `-musleabi` 会报找不到 libc）；
- 产物约 **109 KB**，mips32 LE 静态 ELF；
- 精确命令与文件清单见 [`gateway/humidctl/README.md`](gateway/humidctl/README.md)。

### 2) 主机单测（gcc）

```bat
gcc -O2 -o test\test_crypto.exe   test\test_crypto.c   src\crypto.c   && test\test_crypto.exe
gcc -O2 -o test\test_mibeacon.exe test\test_mibeacon.c src\mibeacon.c src\crypto.c
test\test_mibeacon.exe <32-hex sensor_bindkey>    :: 3 条真向量 52.9 / 21.2 / 52.0 + 错 key
```

### 3) PC 侧 JS（node ≥ 18）

```bat
npm test            :: node --test test/*.test.js
npm run once        :: controller.js --once --dry-run
npm run diag        :: controller.js --diag
```

---

## 部署（网关）

> `humidctl` 与 `btproxy` **只能二选一**（同一个 `/dev/ttyS1`）。

```
/data/humidctl                     109,368 B  (mips32 LE 静态 ELF)
/data/humidctl.conf                chmod 600（含 sensor_bindkey / humidifier_token / plug_token）
/data/humidctl.state               自动生成；cur=<0..5>
/data/scripts/startup.sh           追加块（见下）
/data/scripts/startup.sh.bak-…     原版备份（telnetd + btproxy restore 行）
```

**`startup.sh` 追加块**（在 `exit 0` 之前；原 telnetd / btproxy restore 行保留）：

```sh
echo bgapi > /tmp/bt_dont_need_startup
killall silabs_ncp_bt 2>/dev/null
sleep 2
killall -9 silabs_ncp_bt 2>/dev/null
( sleep 70; echo bgapi > /tmp/bt_dont_need_startup; killall silabs_ncp_bt 2>/dev/null; sleep 1; killall -9 silabs_ncp_bt 2>/dev/null; echo "HCBOOT3 at $(date)" >> /var/log/humidctl.log; reset_bt_target.sh 1 >> /var/log/humidctl.log 2>&1; sleep 4; /data/humidctl run --conf /data/humidctl.conf >> /var/log/humidctl.log 2>&1 ) &
exit 0
```

**为什么是这个顺序（三个踩过的坑）**
1. **必须 `reset_bt_target.sh 1`**：不 reset 芯片不启动，humidctl 会一直 `serial open/hello failed`；reset 后立刻 `system_hello ok`。
2. **60 s 时 `sh /data/gw3-btproxy.sh restore` 会删 `/tmp/bt_dont_need_startup`** → `app_monitor` 立刻把 `silabs_ncp_bt` 拉回来抢 `ttyS1`。
   所以必须 **等到 60 s 之后（`sleep 70`）重写一遍 flag + 再 kill silabs**，然后才 reset + 启动 humidctl。
3. 顺序：`flag → kill silabs → 等 70s（越过 restore）→ 再 flag + kill silabs → reset → sleep 4 → humidctl run`。

**手动切换 / 回滚**

```sh
# 临时切回 btproxy 调试
sh /data/gw3-btproxy.sh on
killall humidctl
# 彻底回滚
cp /data/scripts/startup.sh.bak-20261228-0218 /data/scripts/startup.sh
```

细节见 [`gateway/humidctl/autostart-install.md`](gateway/humidctl/autostart-install.md)。

---

## 配置：`humidctl.conf`（模板见 [`gateway/humidctl/humidctl.conf.example`](gateway/humidctl/humidctl.conf.example)）

| 键 | 说明 |
|---|---|
| `serial` | 网关 BLE 芯片串口（默认 `/dev/ttyS1`） |
| `sensor_mac` | BLE 温湿度计 MAC（`A4:C1:38:1A:C5:73`） |
| `sensor_bindkey` | **32 hex（16 B）**，温湿度计的 `beaconkey`；MiBeacon v5 解密用（从米家云 `blt_get_beaconkey` 取） |
| `humidifier_mac` | 加湿器 MAC（`FF:FF:7B:02:1C:F2`） |
| `humidifier_token` | **24 hex（12 B）**，加湿器 token；`mijia_ble_secure` 握手用 |
| `rh_low` / `rh_high` / `rh_stop` | 湿度阈值 55 / 60 / 63 |
| `poll_sec` | 主循环周期（默认 90 s） |
| `plug_ip` / `plug_did` / `plug_token` | 插座4 的 IP / did / token（**plug_token 32 hex**） |
| `plug_siid` / `plug_piid` | 插座开关属性（2 / 1） |
| `temp_off` / `temp_on` | 温度阈值 27 / 25（℃） |
| `plug_gap_sec` | 两次插座命令最小间隔（默认 60 s） |
| `log` | 日志路径（默认 `/var/log/humidctl.log`） |

> **不要把真实 `sensor_bindkey` / `humidifier_token` / `plug_token` 提交进仓库**。本仓库只提供 `humidctl.conf.example`（占位符）。
> 真值来源：米家云登录后 `tokens.json`（`token` / `beaconkey` 字段，见 `miio/mihome_auth.js`），或米家 App 抓包；网关上的 `/data/humidctl.conf` 请 `chmod 600`。

### 子命令

```
humidctl scan   [--conf C] [sec=90]    只扫广播 + 解 MiBeacon（不连设备）
humidctl read41 [--conf C]             连加湿器 → 握手 → 读 4.1（只读）
humidctl write41 <0..5> [--conf C]     读 before → 写 4.1 → 回读 ≤90s → WRITE41 ok=1 target=… observed=…
humidctl run    [--conf C]             daemon 主循环（生产用法）
```

日志字段（`/var/log/humidctl.log`）：`RUN_START` / `RH` / `DECISION` / `window` / `connected` / `login ok` / `RUN` / `WRITE` / `WRITE41` / `PLUG`。

---

## 实测数据（2026-12-27/28，网关本机）

| 项 | 结果 |
|---|---|
| 扫广播 | 20 s 422 adv / 10 个不同设备；加湿器 3 次（≈−91 dBm），温湿度计 15 次；**加湿器广播稀疏** |
| MiBeacon 解密 | `hum=51.4 temp=22.5`，20 s，`target_advs=24 decoded=24` |
| 19 步握手 + 读 4.1 | `connected conn=1 → login ok → READ41 workmode=2`（00:50，命中广播窗口后 <1 s 连上） |
| 写 4.1 闭环 | `write41 1`：`before=3 → observed=1`；daemon 随后 `cur=1 → DECISION target=2 → WRITE target=2 → observed=2`；下一轮 `target=3 → observed=3` |
| 插座 | `PLUG … action=on/off result=ok observed=…`（off / on 均回读确认） |
| 内存 | `scan` VmRSS 144 kB；`read41` VmRSS 176 kB / VmPeak 336 kB；**daemon VmRSS ≈224 kB** |
| vs btproxy | btproxy 5,264 kB + silabs_ncp_bt 2,592 kB；停掉后 MemFree 9.3→?.6 MB |
| 自启 | 多次 reboot 后：`HCBOOT3 → normal reset → RUN_START → system_hello ok → RH → window → connected → login ok → current 4.1=3 → RUN target=3 cur=3 action=none` |

> **加湿器的广播 RSSI 在最差位置只有约 −85 ~ −91 dBm**（临界）：建议把温湿度计/加湿器挪近，或给网关加 USB 蓝牙延长线；否则「等不到 adv 窗口」会成为主要失败原因。

---

## 已知限制

1. **加湿器广播稀疏**：burst 之后会睡 17–24 s（偶尔 60 s 一条都没有）→ 一个扫描窗口里可能只出现 0 次 adv，connect 必然失败（不是 bug）。
2. **连接概率性失败**：`connect r=-14`（等 `le_connection_opened` 26 s 超时）、`login fail step=8`（同窗口重连常可成功）——daemon 设计为「窗口内 3 次尝试（每次 26 s、间隔 6 s、`addr_type=0`），失败回扫描等下一窗口」，**不死等**。
3. **手动在米家 App 改档位后**，daemon 会继续用旧的 `cur`（`/data/humidctl.state`）直到下次触发；触发时会先 `read41` 再 re-decide，不会盲写。
4. **`/var` 是 ramfs**：`/var/log/humidctl.log` 重启会清空（每次开机由启动块重新追加）。
5. `humidctl` 与 `btproxy` **只能二选一**（同一串口）；切回 btproxy 前要先改 `startup.sh` 或 kill 掉 humidctl。
6. 需要成对的云凭据（`sensor_bindkey` / `humidifier_token` / `plug_token`）——**重新配网后 token 会变**，需重新取值。

---

## 历史与旧版（重要）

- **PC 时代的旧 JS 控制器**（`controller.js`、`lib/`、`miio/`、`ble/secure/`、`test/`）与 **`FINAL-REPORT.md`** 完整保留，供参考协议细节与调试。
- 但 **`FINAL-REPORT.md` 记录的是 PC 时代（ADB + PC BLE 栈）的实验过程**，其中相当一部分结论**已被网关本地实现取代**：
  - 现在**不再需要** ADB/米家 UI、不再需要 PC 蓝牙、不再需要 `btproxy`；
  - 旧文里「加湿器不在 WiFi 上只能走 PC/ADB」「plug 默认后端」「control 策略默认值」等说法，均以**本 README 与 `gateway/humidctl/README.md`** 为准；
  - 旧顶层 README 的原文另存为 [`docs/README-legacy.md`](docs/README-legacy.md)（**历史记录，勿当现状**）。

---

## License

Personal project, **no license** (UNLICENSED) —— 仅供个人使用与参考，不授予任何使用/分发/商用许可。
