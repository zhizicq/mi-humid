# 小米多模网关破解连接第三方与小米设备

English: [README.en.md](README.en.md)

> **本仓库是什么**：对 **小米智能多模网关（ZNDMWG03LM / `lumi.gateway.mgl03`，实测固件 1.5.7_0001）** 做本地破解，
> **用 C 语言直接接管它的 BLE 芯片（BGAPI 直连 `/dev/ttyS1`）**，从而在这台网关上
> **连接 / 控制第三方 BLE 设备**（示范：AIVI 智能加湿器 JS03 —— `mijia_ble_secure` 加密协议）与 **小米自家设备**
> （BLE 传感器广播 `MiBeacon v5` + WiFi 设备 `miIO`）。
>
> 一句话：**网关 = 一台可编程的 BLE + miIO 盒子**。加湿器 / 插座只是本仓库已经跑通的**例子**，不是唯一目标 —— 同样的方法可以接任何 BLE GATT 设备。
>
> 状态：**2026-12-28**。旧版 README（PC 时代）见 [`docs/README-legacy.md`](docs/README-legacy.md)（历史记录）。

---

## 目录

1. 网关破解（ZNDMWG03LM / 1.5.7_0001 实测）
2. **C 直接 BGAPI 接管（主线）**：原理 / 关键流程 / 代码 / 构建
3. **C 直连 vs btproxy**：对比表（优点 + 代价）
4. 连第三方 BLE 设备（GATT）
5. 连小米设备（MiBeacon v5 / miIO）
6. 本仓库的示范应用（阈值表）
7. 目录结构 · 部署（网关）· 配置（humidctl.conf）
8. 实测数据 · 踩坑清单 · 已知限制 · 安全提醒 · 历史与旧版 · License

---

## 1. 网关破解（ZNDMWG03LM / 1.5.7_0001 实测）

### 1.1 打开 telnet

```
网关按键手势：按 5 下 → 再按 2 次「6~7 连击」（绿灯闪） → telnet 开
telnet 192.168.3.34  →  admin / admin  →  root（UID 0）
```

社区公开方法（见 `humidifier/_ref-xiaomi-gateway3-readme.md` 的引用：Serrj / zvldz gist / AlexxIT）。网关重启后 telnet 仍可用（`startup.sh` 的 `telnetd` 行未动）。

### 1.2 取网关密钥 `key`

```
cat /data/miio/device.conf        # 里面有 key（和 token）
```

- `miio/gw-getkey.js`：通过 telnet 读 `device.conf` 取 key，写 `gateway-key.txt`，**只打印 sha8，不打印值**；
- `miio/gw-telnet.js`：只读 telnet 客户端（输出做掩码）。

### 1.3 固件窗口表（决定能走哪条路）

| 固件 | 需要 | 说明 |
|---|---|---|
| 1.5.0 – 1.5.4 | **仅 token** | 集成自动拿 key |
| **1.5.5 – 1.5.7** | **token + key** | 本项目（1.5.7_0001）就走这条 |
| 1.5.5+ 但出厂是 ≤1.4.6 | 按键方法可拿 key | 社区按键点击法 |
| 1.5.5+ 且从未在 HA 工作过 | 只能 **UART** | 拆机串口 |

- **`set_ip_info` 软破在 1.5.5+ 已封**，所以 1.5.7 必须走 telnet / 按键 / UART；
- 参考：`humidifier/_ref-xiaomi-gateway3-readme.md`、`humidifier/gateway-feasibility.md`。

### 1.4 风险与回滚

- **按键 10 连 = 恢复出厂**（掉配网）——数清楚，别按过头；
- 改/刷固件有变砖风险，本项目**没做**；
- 改 `startup.sh` 先备份（已备份 `/data/scripts/startup.sh.bak-20261228-0218`）；
- **telnet 只在 LAN 内用**，不要映射到公网。

---

## 2. C 直接 BGAPI 接管（主线）

> 网关里的 BLE 芯片是 Silicon Labs（SDK 2.13），挂在 **`/dev/ttyS1`**（115200 8N1）。
> 要接管 BLE，必须**独占这个串口**，并用 BGAPI 帧（host 侧）与 SLIP 帧（chip 侧）对话 —— **C 语言直接把这条线走通，不引入任何中间层**。

### 2.1 原理

| 项 | 内容 |
|---|---|
| 串口 | `/dev/ttyS1`，**115200 8N1 raw**；**CTS 拉高后才使能 RTS/CTS**（硬件流控） |
| host → chip | **raw** 命令帧：`[0x20 \| lenHi, lenLo, class, id, payload…]` |
| chip → host | **SLIP** 帧（`0xC0` 定界，`0xDB 0xDC` / `0xDB 0xDD` 转义） |
| 芯片复位 | **`reset_bt_target.sh 1`**（不 reset → 芯片不启动 → `serial open/hello failed`） |
| 压制系统 BLE 守护 | 写 **`/tmp/bt_dont_need_startup`**（`app_monitor` 只看它是否存在；否则 5 s 内把 `silabs_ncp_bt` 拉回抢串口） |
| 开机 60 s `restore` 坑 | `sh /data/gw3-btproxy.sh restore` 会**删掉这个 flag** → 必须 **`sleep 70` 后重写** flag + 再 kill `silabs_ncp_bt` |
| 无依赖 | 静态 ELF，**零第三方库**（AES/CCM/SHA256/HKDF 全部自实现） |

### 2.2 关键命令流程（一个完整周期）

```
① scan：le_gap scan（LE 1M，extended，20 s~75 s）
        → 收 FE95 MiBeacon adv → 用 sensor 的 bindkey 做 AES-128-CCM 解密 → 湿度/温度
② 决策：threshold（rh 55/60/63；temp 27/25）→ target
③ 若 target != cur：
     ┌ 30 s 一个窗口：看到加湿器 adv ≥1 条（RSSI ≥ 阈值）才 le_gap_connect（addr_type=0）
     ├ 连上 → CCCD 订阅（写 4B 01 00 00 00 到 0x0016/0x0019/0x0022/0x0025/0x0028）
     ├ 19 步 mijia_ble_secure 握手（HKDF/HMAC-SHA256；WWR 写 0x0015 / 0x0018，不发 83 回应等待）
     ├ 读 4.1（workmode；业务结果走 0x0024 的 1 Hz 通知快照）
     ├ 写 4.1（业务写发两遍、间隔 ~14 ms；ack 在 0x0021）
     ├ 回读确认 ≤90 s（observed == target 才记成功）
     └ disconnect；然后 poll_sec（默认 90 s）睡一会再下一轮
④ 温度分支：miIO UDP 54321 get_properties（siid 2 piid 1）→ set_properties（幂等）→ 0.4 s 后回读
⑤ 写日志 /var/log/humidctl.log（不打 key）
```

**代码结构（`gateway/humidctl/`）**

| 文件 | 职责 |
|---|---|
| `src/bgapi.c/h` | 串口 `/dev/ttyS1` 初始化、raw 命令帧 / SLIP 事件收发的底层 |
| `src/mibeacon.c/h` | FE95 → frame → AES-128-CCM 解密 → TLV（0x1004 温度 / 0x1006 湿度 / 0x100A 电池） |
| `src/mible.c/h` | `le_gap_connect` / GATT 发现与读写 / 19 步握手 / 业务帧 / 4.1 读写 / 4.7 对时 |
| `src/miio.c/h` | miIO UDP 54321：hello / 组包 / 解密 / get_properties / set_properties / 插座策略 |
| `src/crypto.c/h` | AES-128(ECB/CCM)、SHA-256、HMAC、HKDF —— 自实现零依赖 |
| `src/humidctl_bg.c` | 子命令（`scan` / `read41` / `write41` / `run`）+ 配置 + 主循环 + 日志 |
| `test/` | `test_crypto` / `test_mibeacon` / `test_miio` / `test_plugpolicy` / `test_state` / `test_ccm20` 等 |

**子命令**

```
humidctl scan   [--conf C] [sec=90]    只扫广播 + 解 MiBeacon（不连设备）
humidctl read41 [--conf C]             连设备 → 握手 → 读 4.1（只读）
humidctl write41 <0..5> [--conf C]     读 before → 写 4.1 → 回读 ≤90s → WRITE41 ok=1 target=… observed=…
humidctl run    [--conf C]             daemon 主循环（生产用法）
```

### 2.3 构建（PC 上交叉编译，zig 0.13.0）

```bat
toolchains\zig-windows-x86_64-0.13.0\zig.exe cc -target mipsel-linux-musl -O2 -static -s ^
  -o humidctl.exe src\humidctl_bg.c src\bgapi.c src\mibeacon.c src\mible.c src\crypto.c
```

- `-target` 必须 **`mipsel-linux-musl`**（`-musleabi` 会报找不到 libc）；产物约 **109 KB**（mips32 LE 静态 ELF）；
- 主机单测（gcc）：`gcc -O2 -o test\test_crypto.exe test\test_crypto.c src\crypto.c && test\test_crypto.exe`；
- 更多细节以 [`gateway/humidctl/README.md`](gateway/humidctl/README.md) 为准。

---

## 3. C 直连 vs btproxy（对比）

btproxy（Go，ESPHome BLE Proxy）是另一条路线：它把自己的 **ESPHome API（:6053）** 暴露给 HA / XiaomiGateway3 等客户端。
本项目的 `humidctl` 是 **C 直接操作 `/dev/ttyS1`（BGAPI）**，没有网络服务层。

| 维度 | **C 直连（humidctl）** | **btproxy（Go）** |
|---|---|---|
| 内存（实测） | **VmRSS 224 kB**（scan 144 kB / read41 176 kB） | VmRSS **3.6–5.3 MB**（实测 5,264 kB） |**
| 二进制 | **~109 KB**（另一次实测 129 KB） | 需 Go 运行时/更大 |
| 还要不要别的进程 | **不要**（可顺手停掉 `silabs_ncp_bt`：再省 2.6 MB） | 仍要 `silabs_ncp_bt` 2.6 MB |
| 依赖 | **无**：无 ESPHome server、无 HA、无 PC、无 Go 运行时、无网络服务 | 需要客户端（HA / ESPHome / 自写）连 :6053 |
| 连接占用 | **只按需连接**，不连接时不占 BLE 连接槽（读完/写完就 disconnect） | 常驻服务 |
| 可控性 | 单进程、流程全在手里，可任意改 | 走 ESPHome 协议，受其能力约束 |
| 设备范围 | **任何 BLE GATT 设备**都能操作（BGAPI GATT 命令），不只是米家协议 | 通用 BLE 代理（GATT 透传给客户端） |
| 生态 | 自己写脚本/daemon | **生态好**（HA / XiaomiGateway3 / dbuezas BTProxy） |
| 代价/缺点 | **工作量大**：要自己实现 BGAPI 解码、SLIP、GATT 客户端、19 步握手、MiBeacon 解密、miIO；**功能少**：不像 btproxy 那样给 HA 当通用代理；**调试靠日志**（无图形/网络接口）；**与芯片绑定**（`/dev/ttyS1`），系统/固件升级可能失效 | 需要 HA 等客户端；内存大；HTTP/WS 层依赖较多 |
| 适用 | 想在小网关上**本地自治**、资源极紧、只需要固定几种设备 | 想接 Home Assistant / 通用 BLE 网关 |

---

## 4. 连第三方 BLE 设备（GATT）

### 4.1 米家生态第三方 BLE 设备 —— `mijia_ble_secure`（本仓库已实现）

示范：**AIVI 智能加湿器 JS03**（`szxzh.humidifier.js03`，MAC `FF:FF:7B:02:1C:F2`，BLE-only 无 WiFi）。

```
le_gap_connect (addr_type=0)
  → 19 步 mijia_ble_secure 握手（HKDF / HMAC-SHA256 / AES-128-CCM；WWR 写 0x0015 / 0x0018）
  → 业务帧：写 0x0021，收 0x0024（CCM appKey/devKey，独立 ccm/plain 计数）
  → 读 4.1（workmode，走 0x0024 1 Hz 通知快照）
  → 写 4.1 → 回读确认（≤90 s，observed==target）
  → 对时 4.7（会话内第一写）
  → disconnect
```

要点（对任意 `mijia_ble_secure` 设备通用）：
- CCCD 订阅写 **4 B `01 00 00 00`** 到 `0x0016/0x0019/0x0022/0x0025/0x0028`；
- 业务写**发两遍**（~14 ms）；`ch0021` 只回 `01 01`/`01 00` 是**正常**，业务结果在 `0x0024` 通知；
- 帧头 `01 00 | seq(2B，会话内 0/1/2) | CCM 密文 | tag4`；明文 TLV 含 opcode/counter/flag/count/siid/piid/len/type/value；
- `4.7` 对时必须是会话第一写。

参考实现：`ble/secure/`（JS + 抓包对齐 + 单测）；生产实现：`gateway/humidctl/src/mible.c`。

### 4.2 任何通用 BLE GATT 设备（不限米家协议）

`humidctl` 走的是 **BGAPI 的 GAP/GATT 命令集**：`le_gap_connect` → `gatt_discover` → `gatt_read` / `gatt_write` / `gatt_subscribe`。
- 特征属性位图：`READ 0x02 / WRITE_NO_RSP 0x04 / WRITE 0x08 / NOTIFY 0x10 / INDICATE 0x20`；
- **WWR（`response=false`）不等 83 号回应**（等就会白超时）；
- 连接窗口：设备会睡眠（广播 burst 后睡 17–24 s，偶尔 60 s 一条都没有）→ 看到广播 <1 s 内连；失败（`0x208` = HCI Connection Timeout）等下一个窗口，**不死等**；
- `addr_type=0`（实测成功的连接都是 0）。

走 btproxy 路线时，等价于 ESPHome GATT（`ble/gw3-bridge/` 里有编解码与客户端）。

---

## 5. 连小米设备

### 5.1 BLE 传感器：`MiBeacon v5` 广播 + `bindkey` 解密

- 广播里带 **FE95 service data**（`fc / product_id / counter / mac …`），用设备 **`beaconkey`（16 B = 32 hex）** 做 **AES-128-CCM** 解密（`mibeacon.c`）；
- TLV：`0x1004` 温度（i16/10）· `0x1006` 湿度（u16/10）· `0x100A` 电池；
- 实测：`miaomiaoce.sensor_ht.t2`（`A4:C1:38:1A:C5:73`）20 s 解出 `hum=51.4 temp=22.5`（24/24 条）；
- **`beaconkey` ≠ `token`**：`beaconkey` 32 hex（16 B，AES key），`token` 24 hex（12 B）。

### 5.2 WiFi 设备：`miIO` UDP 54321

- 报文：header 16 B（magic `0x2131` / len / did / stamp）| checksum 16 B = `MD5(hdr || token || 密文)` | **AES-128-CBC** 密文；
  `key = MD5(token)`、`iv = MD5(key || token)`、PKCS7(16)、明文 JSON + `0x00`；hello = `21 31 00 20` + 28×`0xFF`；
- 业务：**miot** `get_properties` / `set_properties`，按 `siid`/`piid` 寻址；
  示例（插座4 `xiaomi.plug.04`，`192.168.3.35`，did `2278517622`）：**`siid=2 piid=1` = `on`**；
- 写用幂等 `set_properties`，写完 0.4 s `get_properties` 回读；命令间最小间隔 `plug_gap_sec`（默认 60 s）。

代码：`gateway/humidctl/src/miio.c` + `test/test_miio.c`。

---

## 6. 本仓库的示范应用

> 用上面两种能力拼一个闭环 —— **示例**，不是网关本身的限制。

| 输入 | 规则 | 输出 |
|---|---|---|
| 湿度 `rh` | `<55 → 3` ／ `55–60 → 2` ／ `60–63 保持` ／ `≥63 → 0`（`downHyst=2`，`cur>2` 且 `rh<57` 不降；stepwise 一档一次） | 加湿器 `4.1 workmode` |
| 温度 `t` | `>27 → 关` ／ `<25 → 开` ／ `25–27 保持` | 插座 `siid=2 piid=1` |

- 只在 `target != cur` 时连设备；`cur` 持久化 `/data/humidctl.state`（原子写）；
- 手动在米家 App 改档位后 daemon 用旧 `cur`，直到下次触发 —— 触发时**先 `read41` 再 re-decide**（不盲写）。

---

## 7. 目录结构 · 部署 · 配置

### 7.1 目录结构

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

### 7.2 部署（网关）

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
1. 必须 `reset_bt_target.sh 1`：不 reset 芯片不启动 → `serial open/hello failed`；
2. **60 s 时 `sh /data/gw3-btproxy.sh restore` 会删 `/tmp/bt_dont_need_startup`** → `app_monitor` 把 `silabs_ncp_bt` 拉回来抢 `ttyS1` → 必须 **`sleep 70` 后重写 flag + 再 kill silabs**；
3. 顺序：flag → kill silabs → 等 70 s（越过 restore）→ 再 flag + kill silabs → reset → sleep 4 → humidctl run。

**回滚**

```sh
killall humidctl
cp /data/scripts/startup.sh.bak-20261228-0218 /data/scripts/startup.sh
sh /data/gw3-btproxy.sh on     # 写 mode=proxy 并起 btproxy
```

详见 [`gateway/humidctl/autostart-install.md`](gateway/humidctl/autostart-install.md)。

### 7.3 配置：`humidctl.conf`（模板：`gateway/humidctl/humidctl.conf.example`）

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

> **不要把真实 `sensor_bindkey` / `humidifier_token` / `plug_token` 提交进仓库**。真值来源：`miio/mihome_auth.js` 登录米家云 → `tokens.json`（`token` / `beaconkey`）；或米家 App 抓包。
> 网关上的 `/data/humidctl.conf` 请 `chmod 600`。**设备重新配网后 token 会变**。

---

## 8. 实测数据 · 踩坑 · 限制 · 安全 · 历史 · License

### 实测数据（2026-12-27/28，网关本机）

| 项 | 结果 |
|---|---|
| 网关 | `lumi.gateway.mgl03`，固件 **1.5.7_0001**，`192.168.3.34`，BLE MAC `64:90:C1:78:DA:1B` |
| 扫广播 | 20 s **422 adv / 10 个不同设备**；加湿器 3 次（≈−91 dBm），温湿度计 15 次 |
| MiBeacon | `hum=51.4 temp=22.5`，20 s，`target_advs=24 decoded=24` |
| 握手 + 读 4.1 | `connected conn=1 → login ok → READ41 workmode=2`（命中窗口后 <1 s 连上） |
| 写 4.1 | `before=3 → observed=1`；后 `cur=1 → target=2 → observed=2`；再 `target=3 → observed=3` |
| 插座 | `PLUG … action=on/off result=ok observed=…` |
| 内存 | `scan` 144 kB；`read41` 176 kB（peak 336 kB）；**daemon 224 kB** |
| vs btproxy | btproxy 5,264 kB + silabs_ncp_bt 2,592 kB；停掉后 MemFree 9.3→?.6 MB |
| 自启 | 多次 reboot：`HCBOOT3 → normal reset → RUN_START → system_hello ok → RH rh=56 temp=21.9 → window → connected → login ok → current 4.1=3 → RUN target=3 cur=3 action=none` |

### 踩坑清单

1. **ESPHome 帧 `len` 不含 `type`**（只算 payload）——含 type 网关完全不回包；
2. GATT 属性位图：`READ 0x02 / WRITE_NO_RSP 0x04 / WRITE 0x08 / NOTIFY 0x10`；
3. **WWR（`response=false`）不等 83 号回应** —— 等就会白耗超时，19 步握手 26 s+ → 设备睡了（`0x208`）；
4. 连接超时必须 > 芯片 20 s 窗口；`0x208`（HCI Connection Timeout）= 设备广播稀疏 → 等下一次广播；失败发 `DISCONNECT` 清残槽；
5. **`/tmp/bt_dont_need_startup` 会被 60 s restore 删掉** → 必须 `sleep 70` 后重写 + 再 kill；
6. 不 `reset_bt_target.sh 1` 芯片不启动 → `serial open/hello failed`；
7. `seq`（帧头，会话内 0/1/2）≠ 明文 counter；
8. CCCD 写 **`01 00 00 00`（4 B）**；
9. 业务写**连发两遍**（~14 ms），ack 在 `0x0021`，结果在 `0x0024` 通知；
10. `login fail step=8` 会偶发（同窗口重连常成功）；
11. `/var` 是 ramfs：`/var/log/humidctl.log` 重启清空；
12. 旧 JS 控制器是 PC 时代产物：现在不需要 ADB / 米家 UI / PC 蓝牙。

### 已知限制

1. **加湿器广播稀疏**（burst 后睡 17–24 s，偶尔 60 s 什么都没有）→ 一个窗口可能 0 条 adv；
2. **连接概率性失败**（`r=-14` / `login fail step=8`）——窗口内 3 次尝试（每次 26 s、间隔 6 s），失败回扫描，**不死等**；
3. 手动在米家 App 改档位后 daemon 用旧 `cur` 直到下次触发（触发先 `read41`）；
4. **`humidctl` 与 `btproxy` 二选一**（同串口）；
5. 需要云凭据（`sensor_bindkey` / `humidifier_token` / `plug_token`），**重新配网会变**；
6. 只实测了 **ZNDMWG03LM + 1.5.7_0001**（其它固件/型号可能不同；1.5.5+ 需 key）；
7. 本仓库是**网关本地自治**实现，不是 HA 通用集成（要 HA 生态请用 btproxy / XiaomiGateway3）。

### 安全提醒

- **token / bindkey / beaconkey / 网关 key 一律不进仓库**（`.gitignore` 挡 `*-token.txt`、`tokens*.json`、`humidctl.conf`、`raw/` 等）；
- telnet（admin/admin）**只在 LAN 内**，不要映射到公网；用完恢复或等重启；
- 破解固件/改 `startup.sh` 有风险，**先备份再改**；
- 本仓库 **UNLICENSED**（个人项目，不授予分发/商用许可）。

### 历史与旧版

- 旧 README（**PC 时代**：ADB 操作米家 UI + PC BLE 栈 + btproxy）已移至 [`docs/README-legacy.md`](docs/README-legacy.md)（历史记录，勿当现状）；
- `FINAL-REPORT.md` 是那一段的实验记录（部分结论已被网关本地实现取代：现在不需要 ADB/米家 UI、不需要 PC 蓝牙、不需要 btproxy）；
- PC 侧 JS 控制器（`controller.js` / `lib/` / `ble/secure/` / `miio/`）保留作兜底/调试/协议参考与单测。

### License

Personal project, **no license** (UNLICENSED) —— 仅供个人使用与参考，不授予任何使用/分发/商用许可。
