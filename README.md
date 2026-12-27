# 小米多模网关破解连接第三方与小米设备

> **本仓库是什么**：对 **小米智能多模网关（ZNDMWG03LM / `lumi.gateway.mgl03`，实测固件 1.5.7_0001）** 做本地破解、接管它的 BLE 芯片，
> 从而在这台网关上**直接连接 / 控制第三方 BLE 设备**（示范：AIVI 智能加湿器 JS03 —— 走 `mijia_ble_secure` 加密握手），
> 并**读取 / 控制小米自家设备**（BLE 传感器广播 `MiBeacon v5` + WiFi 设备 `miIO`）。
>
> 一句话：**网关 = 一台可编程的 BLE + miIO 盒子**。加湿器只是本仓库用来说明「第三方 BLE 设备怎么接」的**已有实现**，不是唯一目标。
>
> 状态：**2026-12-28**。旧版 README（PC 时代）已移入 [`docs/README-legacy.md`](docs/README-legacy.md)（历史记录，勿当现状）。

---

## 目录

1. 网关破解（ZNDMWG03LM / 1.5.7_0001 实测）
2. BLE 接管：两条路线（btproxy / C 直连 BGAPI）
3. 连第三方 BLE 设备（GATT）
4. 连小米设备（MiBeacon v5 / miIO）
5. 本仓库的示范应用（阈值表）
6. 目录结构 · 构建 · 部署（网关）· 配置（humidctl.conf）
7. 实测数据 · 踩坑清单 · 已知限制 · 安全提醒

---

## 网关破解（ZNDMWG03LM / 1.5.7_0001 实测）

目标：拿到 **root 权限的 telnet** + 网关本地密钥，才能接管 BLE 与 miIO。

### 1) 打开 telnet（1.5.7_0001 实测）

```
网关按键手势：按 5 下 → 再按 2 次「6~7 连击」（绿灯闪） → telnet 开
telnet 192.168.3.34  →  admin / admin  →  root（UID 0）
```

- 这个手势是社区公开方法的复现（见 `humidifier/_ref-xiaomi-gateway3-readme.md` 的引用：Serrj / zvldz gist / AlexxIT）；
- 打开后 telnet 是**明文、LAN 可达**，用完**建议等重启或手动关闭**（见安全提醒）；
- 网关重启后 telnet 仍可用 —— `startup.sh` 中的 `telnetd` 行未动（`gateway/humidctl/autostart-install.md` 记录了这一点）。

### 2) 取网关密钥（`key`）

```
cat /data/miio/device.conf        # 里面有 key（和 token）
```

- `miio/gw-getkey.js` 就是干这个的：**通过 telnet 读 `device.conf` 取 key，并写进 `gateway-key.txt`，只打印 sha8，不打印值**；
- `miio/gw-telnet.js` 是只读 telnet 客户端（输出做掩码）。

### 3) 固件窗口表（决定你能走哪条路）

| 固件 | 需要的凭据 | 说明 |
|---|---|---|
| 1.5.0 – 1.5.4 | **仅 token** | 集成自动拿 key，无需手工 |
| **1.5.5 – 1.5.7** | **token + key** | 需要上面第 2 步拿 `key`；本项目正是 1.5.7_0001 |
| 1.5.5+ 但出厂就是 1.4.6 及以下 | 按键方法可拿 key | 社区「按键点击法」 |
| 1.5.5+ 且从未在 HA 里工作过 | 只能 **UART** | 拆机串口 |
| 其他型号（MGGW 等） | 不适用 | 见参考文档型号表 |

- **`set_ip_info` 软破在 1.5.5+ 已封**（社区确认），所以 1.5.7 需走 telnet/按键/UART，不能靠旧软破；
- 参考：`humidifier/_ref-xiaomi-gateway3-readme.md`（固件表 + key 获取表）、`humidifier/gateway-feasibility.md`。

### 4) 风险与回滚

- **按键 10 连 = 恢复出厂**（会掉配网 / 要重新入网）—— 做手势时**数清楚**，别按过头；
- 改固件 / 刷自定义固件（zvldz mgl03_fw）有变砖风险，本项目**没做**；
- 改 `startup.sh` 前先备份（本项目已备份为 `/data/scripts/startup.sh.bak-20261228-0218`），回滚 = 还原备份 + `sh /data/gw3-btproxy.sh on`；
- 所有操作在本机 LAN 内，**不要把 telnet 端口暴露到公网**。

---

## BLE 接管：两条路线

网关里的 BLE 芯片是 Silicon Labs（SDK 2.13），挂在 **`/dev/ttyS1`**（115200 8N1）。要接管 BLE，必须**独占这个串口**并压住系统自带的 `silabs_ncp_bt`。

| | **btproxy**（Go） | **本仓库 `humidctl`**（C） |
|---|---|---|
| 语言 / 体积 | Go，~5.2 MB RSS | C，**~0.2 MB RSS（VmRSS 224 kB）** |
| 对外接口 | **ESPHome API :6053**（HA / XiaomiGateway3 / dbuezas BTProxy 生态） | 无网络服务；直接操作 `/dev/ttyS1`（BGAPI 直连） |
| 依赖 | 需 HA 或自己的 ESPHome 客户端；自带一堆 Go 代码 | **零依赖**：静态 ELF，无 PC、无 btproxy、无 HA |
| 适用 | 想接 Home Assistant / 通用 BLE 网关 | 想在小网关上**本地自治**（本项目生产路径） |
| 参考 | `gateway/btproxy/`、`ble/gw3-bridge/` | `gateway/humidctl/`（**细节以它为准**） |

**二者只能二选一**（同一 `/dev/ttyS1`）。切换：

```sh
# 切到 humidctl
sh /data/gw3-btproxy.sh off
echo bgapi > /tmp/bt_dont_need_startup
killall silabs_ncp_bt; sleep 1; killall -9 silabs_ncp_bt
reset_bt_target.sh 1            # 必须！不 reset 芯片不启动 → humidctl 一直 serial open/hello failed
/data/humidctl run --conf /data/humidctl.conf &

# 切回 btproxy
killall humidctl; rm -f /tmp/bt_dont_need_startup
sh /data/gw3-btproxy.sh on
```

### C 直接 BGAPI 的关键点（`gateway/humidctl/src/bgapi.c`）

- **host→chip**：raw 命令帧 `[0x20 | lenHi, lenLo, class, id, payload…]`；
- **chip→host**：**SLIP** 帧（`0xC0` 定界，`DB DC` / `DB DD` 转义）；
- 串口：`/dev/ttyS1` **115200 8N1 raw**；**CTS 高之后才开 RTS/CTS**（流控）；
- 复位芯片：`reset_bt_target.sh 1`（不 reset → `serial open/hello failed`）；
- 抑制系统自带的 `silabs_ncp_bt`：写 **`/tmp/bt_dont_need_startup`**（`app_monitor` 只看它是否存在，否则 5 s 内就把 `silabs_ncp_bt` 拉回来抢串口）。

---

## 连第三方 BLE 设备（GATT）

### A. 米家生态的第三方 BLE 设备 —— `mijia_ble_secure`（本仓库已实现）

示范设备：**AIVI 智能加湿器 JS03**（`szxzh.humidifier.js03`，MAC `FF:FF:7B:02:1C:F2`，BLE-only，无 WiFi）。

```
le_gap_connect (addr_type=0)
  → 19 步 mijia_ble_secure 握手（HKDF / HMAC-SHA256 / AES-128-CCM；WWR 写 0x0015 / 0x0018）
  → 业务帧：写 0x0021，收 0x0024（CCM appKey/devKey，独立 ccm/plain 计数）
  → 读 4.1（workmode，走 0x0024 的 1 Hz 通知快照）
  → 写 4.1 → 回读确认（≤90s 读回 observed == target）
  → 对时 4.7（会话内第一写）
  → disconnect
```

要点（通用到所有 `mijia_ble_secure` 设备）：

- **CCCD 订阅**：`0x0016/0x0019/0x0022/0x0025/0x0028`，写入 4 B `01 00 00 00`；
- **业务写要发两遍**（约 14 ms 间隔），ack 在 `0x0021` 上；**业务结果走 `0x0024` 的通知**（`ch0021` 只回 `01 01`/`01 00` 是正常形态）；
- 帧头 `01 00 | seq(2B 会话内 0/1/2) | CCM 密文 | tag4`；明文 TLV 含 opcode/counter/flag/count/siid/piid/len/type/value；
- `4.7` 对时必须是会话第一写；
- 读/写属性用 `siid.piid` 寻址（例：`4.1` = workmode）。

> 代码：`ble/secure/`（JS 参考实现 + 单测）、`gateway/humidctl/src/mible.c`（C 生产实现）。
> 详细步骤与抓包对齐：`ble/secure/README.md`。

### B. 任何通用 BLE GATT 设备（不限米家协议）

`humidctl` 里走的是 BGAPI 的 GAP/GATT 命令集（`le_gap_connect` → `gatt_discover` → `gatt_write` / `gatt_read` / `gatt_subscribe`），
**不依赖米家协议**。用 `btproxy` 路线时，等价于 ESPHome 的 GATT 接口（`ble/gw3-bridge/`）：

- 发现服务/特征：`gatt_discover`（属性位图 `READ 0x02 / WRITE_NO_RSP 0x04 / WRITE 0x08 / NOTIFY 0x10 / INDICATE 0x20`）；
- 写：`gatt_write`（`response=false` = **WWR**，不等 83 号回应）；
- 通知：写 CCCD `01 00` 订阅；
- 连接窗口：**设备会睡眠**（广播 burst 后睡 17–24 s，偶尔 60 s 一条都没有）→ 只在看到广播后 <1 s 内连；失败（`0x208` = HCI Connection Timeout）就等下一个窗口，**不要死等**；
- 连接参数 `addr_type=0`（实测成功连接都是 0）。

---

## 连小米设备

### A. 小米 BLE 传感器 —— MiBeacon v5 广播 + bindkey 解密

- 广播里带 **FE95 service data**（`fc / product_id / counter / mac …`），用**设备 `beaconkey`（16 B = 32 hex）** 做 **AES-128-CCM** 解密（`mibeacon.c`）；
- TLV：`0x1004` 温度（i16 / 10）、`0x1006` 湿度（u16 / 10）、`0x100A` 电池；
- 实测：温湿度计 `miaomiaoce.sensor_ht.t2`（MAC `A4:C1:38:1A:C5:73`）20 s 解出 `hum=51.4 temp=22.5`（24/24 条）；
- **`beaconkey` ≠ `token`**：`beaconkey` 32 hex（16 B，AES key），`token` 24 hex（12 B），二者不同（云 `blt_get_beaconkey` 可取）。
- 代码：`gateway/humidctl/src/mibeacon.c`、`miio/miio.js`、`humidifier/spec-js03.md`。

### B. 小米 WiFi 设备 —— miIO UDP 54321

- **miIO**：header 16 B（magic `0x2131` / len / did / stamp）| checksum 16 B = `MD5(hdr || token || 密文)` | **AES-128-CBC** 密文；
  `key = MD5(token)`、`iv = MD5(key || token)`、PKCS7(16)、明文 JSON + `0x00`；hello 包 = `21 31 00 20` + 28×`0xFF`；
- 业务：**miot** `get_properties` / `set_properties`，按 `siid`/`piid` 寻址；
  示例（插座4 `xiaomi.plug.04`，`192.168.3.35`，did `2278517622`）：**`siid=2 piid=1` = `on`（bool）**；
- 写用幂等 `set_properties`（不用 toggle）；写完 0.4 s 用 `get_properties` **回读**确认；两次命令最小间隔 `plug_gap_sec`（默认 60 s）。
- 代码：`gateway/humidctl/src/miio.c` + `test/test_miio.c`（MD5 / AES 向量 / JSON 往返 / 错 token → -3 / hello 包）。

---

## 本仓库的示范应用

> 这部分是「**用上面两种能力拼一个闭环**」的示例，不是网关本身的限制。

**BLE 温湿度计（湿度 / 温度）→ 阈值 → BLE 加湿器档位 + WiFi 插座开关**，全在网关上跑：

| 输入 | 规则 | 输出 |
|---|---|---|
| 湿度 `rh` | `<55 → 3` ／ `55–60 → 2` ／ `60–63 保持` ／ `≥63 → 0`（`downHyst=2`，`cur>2` 且 `rh<57` 不降；stepwise 一档一次） | 加湿器 `4.1 workmode` |
| 温度 `t` | `>27 → 关` ／ `<25 → 开` ／ `25–27 保持` | 插座 `siid=2 piid=1` |

- 只在 `target != cur` 时才去连设备；`cur` 持久化在 `/data/humidctl.state`（原子写）；
- 手动在米家 App 改过档位后，daemon 用旧 `cur` 直到下次触发，触发时**先 `read41` 再 re-decide**（不盲写）。

---

## 目录结构

```
gateway/humidctl/      ★ 网关本地 C daemon（BGAPI 直连）：src/ test/ README.md autostart-install.md humidctl.conf.example
gateway/btproxy/       旧 Go 版 btproxy 源码（ESPHome API 路线，留档）
gateway/*.js           旧网关探针（ble-env*.js / gw3-lifecycle.js；telnet 自愈）
ble/secure/            mijia_ble_secure 的 JS 参考实现 + 抓包对齐文档 + 单测
ble/gw3-bridge/        ESPHome BLE API 桥（ESPHome 路线；帧编解码 + GATT 客户端）
miio/                  miIO 协议、云登录（mihome_auth.js）、网关取 key（gw-getkey.js / gw-telnet.js）、设备识别记录
humidifier/            设备 spec 摘要与探针（AIVI JS03、插座4、网关；含社区参考文档）
lib/ + controller.js   PC 侧旧 JS 控制器（兜底/调试）
test/                  PC 侧 JS 单测
docs/README-legacy.md  旧 README（PC 时代，历史记录）
```

---

## 构建

### 网关二进制（PC 上交叉编译，zig 0.13.0）

```bat
toolchains\zig-windows-x86_64-0.13.0\zig.exe cc -target mipsel-linux-musl -O2 -static -s ^
  -o humidctl.exe src\humidctl_bg.c src\bgapi.c src\mibeacon.c src\mible.c src\crypto.c
```

- `-target` 必须 **`mipsel-linux-musl`**（写 `-musleabi` 会报找不到 libc）；产物约 **109 KB**，mips32 LE 静态 ELF；
- 精确命令 / 文件清单：`gateway/humidctl/README.md`。

### 主机单测（gcc）

```bat
gcc -O2 -o test\test_crypto.exe   test\test_crypto.c   src\crypto.c && test\test_crypto.exe
gcc -O2 -o test\test_mibeacon.exe test\test_mibeacon.c src\mibeacon.c src\crypto.c
test\test_mibeacon.exe <32-hex sensor_bindkey>
```

### PC 侧 JS（node ≥ 18）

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
/data/humidctl.state               自动生成 cur=<0..5>
/data/scripts/startup.sh           追加块（下面）
/data/scripts/startup.sh.bak-…     原版备份
```

**`startup.sh` 追加块**（在 `exit 0` 之前；原 `telnetd` / btproxy restore 行保留）：

```sh
echo bgapi > /tmp/bt_dont_need_startup
killall silabs_ncp_bt 2>/dev/null
sleep 2
killall -9 silabs_ncp_bt 2>/dev/null
( sleep 70; echo bgapi > /tmp/bt_dont_need_startup; killall silabs_ncp_bt 2>/dev/null; sleep 1; killall -9 silabs_ncp_bt 2>/dev/null; echo "HCBOOT3 at $(date)" >> /var/log/humidctl.log; reset_bt_target.sh 1 >> /var/log/humidctl.log 2>&1; sleep 4; /data/humidctl run --conf /data/humidctl.conf >> /var/log/humidctl.log 2>&1 ) &
exit 0
```

**为什么是这个顺序（三个坑）**
1. 必须 `reset_bt_target.sh 1`：不 reset 芯片不启动，humidctl 一直 `serial open/hello failed`；
2. **60 s 时 `sh /data/gw3-btproxy.sh restore` 会删 `/tmp/bt_dont_need_startup`** → `app_monitor` 把 `silabs_ncp_bt` 拉回来抢 `ttyS1` → 所以 **`sleep 70`** 之后**重写 flag + 再 kill silabs**；
3. 顺序：flag → kill silabs → 等 70s（越过 restore）→ 再 flag + kill silabs → reset → sleep 4 → humidctl run。

**回滚**

```sh
killall humidctl
cp /data/scripts/startup.sh.bak-20261228-0218 /data/scripts/startup.sh
sh /data/gw3-btproxy.sh on     # 写 mode=proxy 并起 btproxy
```

详见 [`gateway/humidctl/autostart-install.md`](gateway/humidctl/autostart-install.md)。

---

## 配置：`humidctl.conf`（模板：`gateway/humidctl/humidctl.conf.example`）

| 键 | 说明 |
|---|---|
| `serial` | 网关 BLE 串口（默认 `/dev/ttyS1`） |
| `sensor_mac` | BLE 温湿度计 MAC（`A4:C1:38:1A:C5:73`） |
| `sensor_bindkey` | **32 hex（16 B）** beaconkey；MiBeacon v5 解密用（占位，真值从米家云 `blt_get_beaconkey` 取） |
| `humidifier_mac` | 加湿器 MAC（`FF:FF:7B:02:1C:F2`） |
| `humidifier_token` | **24 hex（12 B）** token；`mijia_ble_secure` 握手用（占位） |
| `rh_low` / `rh_high` / `rh_stop` | 55 / 60 / 63 |
| `poll_sec` | 主循环周期（默认 90 s） |
| `plug_ip` / `plug_did` / `plug_token` | 插座4（`plug_token` **32 hex**，占位） |
| `plug_siid` / `plug_piid` | 2 / 1 |
| `temp_off` / `temp_on` | 27 / 25（℃） |
| `plug_gap_sec` | 默认 60 s |
| `log` | 默认 `/var/log/humidctl.log` |

> **不要把真实 `sensor_bindkey` / `humidifier_token` / `plug_token` 提交进仓库**。本仓库只有 `humidctl.conf.example`（占位符）。
> 真值来源：`miio/mihome_auth.js` 登录米家云 → `tokens.json`（`token` / `beaconkey` 字段）；或米家 App 抓包。
> 网关上的 `/data/humidctl.conf` 请 `chmod 600`。**设备重新配网后 token 会变**，需重新取值。

### 子命令

```
humidctl scan   [--conf C] [sec=90]   只扫广播 + 解 MiBeacon（不连设备）
humidctl read41 [--conf C]            连设备 → 握手 → 读 4.1（只读）
humidctl write41 <0..5> [--conf C]    读 before → 写 4.1 → 回读 ≤90s → WRITE41 ok=1 target=… observed=…
humidctl run    [--conf C]            daemon 主循环（生产用法）
```

日志字段：`RUN_START` / `RH` / `DECISION` / `window` / `connected` / `login ok` / `RUN` / `WRITE` / `WRITE41` / `PLUG`。

---

## 实测数据

| 项 | 结果 |
|---|---|
| 网关 | `lumi.gateway.mgl03`，固件 **1.5.7_0001**，`192.168.3.34`，BLE 芯片 MAC `64:90:C1:78:DA:1B` |
| 扫广播 | 20 s **422 adv / 10 个不同设备**；加湿器 3 次（≈−91 dBm），温湿度计 15 次 |
| MiBeacon | `hum=51.4 temp=22.5`，20 s，`target_advs=24 decoded=24` |
| 19 步握手 + 读 4.1 | `connected conn=1 → login ok → READ41 workmode=2`（命中广播窗口后 <1 s 连上） |
| 写 4.1 闭环 | `write41 1`：`before=3 → observed=1`；daemon 后 `cur=1 → target=2 → observed=2`，再 `target=3 → observed=3` |
| 插座 | `PLUG … action=on/off result=ok observed=…`（off/on 都回读确认） |
| 内存 | `scan` VmRSS 144 kB；`read41` 176 kB（peak 336 kB）；**daemon ≈224 kB** |
| vs btproxy | btproxy 5,264 kB + silabs_ncp_bt 2,592 kB；停掉后 MemFree 9.3→?.6 MB |
| 自启 | 多次 reboot：`HCBOOT3 → normal reset → RUN_START → system_hello ok → RH rh=56 temp=21.9 → window → connected → login ok → current 4.1=3 → RUN target=3 cur=3 action=none` |

---

## 踩坑清单

1. **ESPHome 帧的 `len` 不含 `type`**（只算 payload）——含 type 网关完全不回包（`ble/gw3-bridge/esphome-api.js:115`）；
2. **GATT 属性位图**：`READ 0x02 / WRITE_NO_RSP 0x04 / WRITE 0x08 / NOTIFY 0x10`（`ble/gw3-bridge/esphome-api.js:52-61`）；
3. **WWR（`response=false`）不等 83 号回应** —— 等就会白耗超时，19 步握手 26 s+ → 设备睡了（`0x208`）；
4. **连接窗口**：`btproxy` 连接超时必须 > 芯片 20 s 窗口；本机遇到 `0x208`（HCI Connection Timeout）= 加湿器广播稀疏，等下一次广播；失败要发 `DISCONNECT` 清残槽；
5. **`/tmp/bt_dont_need_startup` 会被 60 s 的 `restore` 删掉** → 必须 `sleep 70` 后重写 + 再 kill；
6. **不 `reset_bt_target.sh 1` 芯片不启动** → `serial open/hello failed`；
7. **`seq` 会话内 0/1/2**（帧头）≠ 明文 counter（早期混用过）；
8. **CCCD 写 `01 00 00 00`（4 B）**，不是 2 B；
9. **业务写要连发两遍**（~14 ms），ack 在 `0x0021`，业务结果在 `0x0024` 通知；
10. **`login fail step=8`** 会偶发（同窗口重连常成功）——别当致命；
11. **`/var` 是 ramfs**：`/var/log/humidctl.log` 重启清空（启动块每次重新追加）；
12. **`mi_humid` 旧 JS 控制器**是 PC 时代产物：现在不需要 ADB / 米家 UI / PC 蓝牙。

---

## 已知限制

1. **加湿器广播稀疏**（burst 后睡 17–24 s，偶尔 60 s 一条都没有）→ 一个扫描窗口可能 0 条 adv；
2. **连接概率性失败**（`r=-14` / `login fail step=8`）——实现为「窗口内 3 次尝试（每次 26 s、间隔 6 s），失败回扫描」，**不死等**；
3. **手动在米家 App 改档位**后，daemon 用旧 `cur` 直到下次触发（触发时先 `read41`，不盲写）；
4. **`humidctl` 与 `btproxy` 二选一**（同串口）；
5. 需要云凭据（`sensor_bindkey` / `humidifier_token` / `plug_token`），**重新配网会变**；
6. **只实现了 1.5.7_0001 与 ZNDMWG03LM 的实测**（其它固件/型号行为可能不同；1.5.5+ 需 key）；
7. 本仓库只做到「单网关 + BLE 直连」，**不是**通用 HA 集成（要 HA 生态请用 btproxy/XiaomiGateway3 路线）。

---

## 安全提醒

- **token / bindkey / beaconkey / 网关 key 一律不进仓库**（`.gitignore` 已挡 `*-token.txt`、`tokens*.json`、`humidctl.conf`、`raw/` 等）；
- **telnet（admin/admin）只应在 LAN 内**，不要做端口映射到公网；用完恢复或等重启；
- 本仓库默认 `License: UNLICENSED`（个人项目，不授予分发/商用许可）；
- 破解固件/改 `startup.sh` 有风险，**先备份再改**（回滚见上）。

---

## 历史与旧版

- 旧 README（**PC 时代**：ADB 操作米家 UI + PC BLE 栈 + `btproxy`）已移至 [`docs/README-legacy.md`](docs/README-legacy.md)（**历史记录**，勿当现状）；
- `FINAL-REPORT.md` 记录的是那一段的实验过程（其中部分结论已被网关本地实现取代：现在不需要 ADB/米家 UI、不需要 PC 蓝牙、不需要 btproxy）；
- PC 侧 JS 控制器（`controller.js` / `lib/` / `ble/secure/` / `miio/`）仍保留，用于**兜底/调试/协议参考**与单测。

---

## License

Personal project, **no license** (UNLICENSED) —— 仅供个人使用与参考，不授予任何使用/分发/商用许可。
