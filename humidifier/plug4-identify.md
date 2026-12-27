# 米家插座4（xiaomi.plug.04）LAN 只读识别报告

- 探测时间：2026-12-28
- 设备：**小米智能插座4**，`xiaomi.plug.04`
- 方式：只读（miIO hello / miIO.info / get_properties），未改状态，未打印 token

---

## 0. 结论速览

| 项 | 值 |
|---|---|
| IP | **192.168.3.35** |
| did | **2278517622** (`0x87CF6B76`) |
| model | **xiaomi.plug.04** |
| 云名 | 小米智能插座4 |
| MAC | `24:64:77:DA:02:CE`（OUI = Beijing Xiaomi Mobile Software） |
| fw_ver | **1.0.5_0038**（云端 extra.fw_version 同为 1.0.5_0038 ✅） |
| hw_ver | `BL616-BL2`（chip_ver 1，mmfree 62208） |
| miio_ver | 0.1.0 |
| ssid / rssi | a3692602 / -44 dBm（bssid 00:E0:21:AA:89:89） |
| token | 32 hex（`miio/plug4-token.txt`，sha8=16313a2e），输出已打码 |
| 协议 | **miOT**（`get_properties` / `set_properties`），不是老 `get_prop` |
| 开关属性 | **`siid=2, piid=1, on`，bool（true=开 / false=关）** |
| 当前读数 | on=`true`；2.2 default-power-on-state=0；2.3 fault=0；11.1 power-consumption=1215；11.2 electric-power=1215 |

---

## 1. 发现过程（LAN 侧）

1. **miio hello 全段扫描**（UDP 54321，广播 255.255.255.255 + 192.168.3.255 + 逐 IP 1..254）→ 5 个应答：

   | IP | did | 说明 |
   |---|---|---|
   | 192.168.3.3 | 407152163 | 空调 c17（旧） |
   | 192.168.3.23 | 697088065 | 插座3（旧） |
   | 192.168.3.27 | 540900688 | 电视（旧） |
   | 192.168.3.34 | 332614408 | 网关（旧） |
   | **192.168.3.35** | **2278517622** | **新设备 → 插座4** |

2. ARP：`192.168.3.35` → MAC `24:64:77:DA:02:CE`，OUI 查得 Beijing Xiaomi Mobile Software。
3. 云端新快照 `miio/tokens-plug4.json`（10 台设备）确认：`did 2278517622 / model xiaomi.plug.04 / name 小米智能插座4 / localip 192.168.3.35 / mac 24:64:77:DA:02:CE / isOnline true / extra.fw_version 1.0.5_0038 / pid 35238`。
   - 注意：`tokens-plug4.json` 是**打码快照**（token 只有 12 字符的掩码串），真实 token 在同目录 `plug4-token.txt`（32 hex，sha8 已核对 16313a2e）和 `tokens.json`。

---

## 2. 设备侧 miIO.info（只读）

hello：`did=2278517622 stamp=310`

```json
{
  "life": 311,
  "model": "xiaomi.plug.04",
  "token": "***MASKED***",
  "ipflag": 1,
  "fw_ver": "1.0.5_0038",
  "miio_ver": "0.1.0",
  "hw_ver": "BL616-BL2",
  "chip_ver": 1,
  "mmfree": 62208,
  "mac": "24:64:77:DA:02:CE",
  "wifi_fw_ver": "WifiVer.N/A",
  "ap": { "ssid": "a3692602", "bssid": "00:E0:21:AA:89:89", "rssi": -44, "primary": 6 },
  "netif": { "localIp": "192.168.3.35", "mask": "255.255.255.0", "gw": "192.168.3.1" },
  "uid": 2280013517,
  "config_type": "app"
}
```

与云端比对：model ✅、fw_ver 1.0.5_0038 ✅、mac ✅。

---

## 3. MIoT 规范（spec）

`miot-spec.org` instance：**`urn:miot-spec-v2:device:outlet:0000A002:xiaomi-04:1:0000D032`**（10484 B，落盘 `humidifier/spec-raw-plug04.json`）

> 不带 `:0000D032` 后缀的 URN 返回 404；必须用带 `:0000D032` 的完整 URN。

### 3.1 服务一览

| siid | 名称 | 属性数 | 动作 |
|---|---|---|---|
| 1 | Device Information | 4（只读） | 0 |
| **2** | **Switch** | 3 | **1（2.1 Toggle）** |
| 11 | Power Consumption | 3（只读） | 0 |
| 7 | Physical Controls Locked | 1 | 0 |
| 13 | Indicator Light | 1 | 0 |
| 3 | indicator-light（勿扰/时段） | 3 | 0 |
| 4 | charging-protection | 6 | 0 |
| 5 | cycle-cycle（周期定时） | 2 | 0 |
| 8 | quick-countdown（快速倒计时） | 8 | 0 |
| 9 | max-power-limit | 2 | 0 |
| 10 | over-use-ele-alert | 3 | 0 |

### 3.2 关键属性（2 Switch + 可写项）

| 坐标 | 类型 | 语义 | access |
|---|---|---|---|
| **2.1 on** | **bool** | **开关：true=开 / false=关** | read, write, notify |
| 2.2 default-power-on-state | uint8 | 默认上电状态：0=Default, 1=Off, 2=On | read, write, notify |
| 2.3 fault | uint8 | 0=No Fault, 1=Over Temperature, 2=Overload | read, notify |
| **2.1 action Toggle** | — | 切换开关（action，无入参） | action |
| 11.1 power-consumption | float (kWh, 步长 0.01) | 耗电量，只读 | read, notify |
| 11.2 electric-power | uint16 (watt) | 电功率，只读 | read, notify |
| 11.3 power-consumption-accumulation-way | bool | 耗电量累加形式 | read, notify |
| 7.1 physical-controls-locked | bool | 物理控制锁 | read, write, notify |
| 13.1 on | bool | 指示灯开关 | read, write, notify |
| 3.1 mode | bool | 勿扰模式 | read, write, notify |
| 3.2 start-time / 3.3 end-time | uint16 (min) | 勿扰时段 0–1440 | read, write, notify |
| 4.3 protection-time | uint16 (min) 0–1439 | 保护时长 | read, write, notify |
| 4.4 power-power | uint16 (W) 1–600 | 功率阈值 | read, write, notify |
| 4.5 protect-start-time / 4.6 protect-end-time | uint16 (min) 0–1439 | 生效起止时间 | read, write, notify |
| 4.7 period | bool | 保护生效时间开关 | read, write, notify |
| 4.8 on-off | bool | 设置有效期开关 | read, write, notify |
| 5.1 status | bool | 周期定时启用状态 | read, write, notify |
| 5.2 data-value | string | 开启时长;关闭时长;日期;开始时间;结束时间 | read, write, notify |
| 8.1 on-off | bool | 快速倒计时状态 | read, write, notify |
| 8.2 duration | uint16 (min) 0–1439 | 时长 | read, write, notify |
| 8.4 delay-on | bool | 延时开启 | read, write, notify |
| 8.5 delay-on-timer | uint16 (min) 1–1439 | 延时开时长 | read, write, notify |
| 8.6 delay-off | bool | 延时关 | read, write, notify |
| 8.7 delay-off-timer | uint16 (min) 1–1439 | 延时关闭时长 | read, write, notify |
| 8.8/8.9 delay-on/off-left-timer | uint16 (min) | 剩余时间，只读 | read, notify |
| 9.4 power | uint16 (W) 100–2500 | 功率阈值 | read, write, notify |
| 9.5 switch | bool | 阈值开关 | access=[]（未声明，意义待查） |
| 10.1 on-off | bool | 过度用电提醒开关 | read, write, notify |
| 10.2 over-ele-day | uint16 1–60 | 过度用电提醒-日 | read, write, notify |
| 10.3 over-ele-month | uint16 20–1800 | 过度用电提醒-月 | read, write, notify |

> 与插座3（cuco.plug.v3）不同，插座4 是 `xiaomi` 自家新固件（BL616 芯片），协议走 miOT `get_properties` / `set_properties`，且多了 Toggle action。

### 3.3 只读实测 `get_properties`

请求：`miotspec/get_properties`（即 JSON-RPC method `get_properties`），params 为数组：

```json
[{"did":"2278517622","siid":2,"piid":1},{"did":"2278517622","siid":2,"piid":2},{"did":"2278517622","siid":2,"piid":3},{"did":"2278517622","siid":11,"piid":1},{"did":"2278517622","siid":11,"piid":2}]
```

返回（设备把 did 回成空串属正常）：

```json
[
 {"did":"","siid":2,"piid":1,"code":0,"value":true},
 {"did":"","siid":2,"piid":2,"code":0,"value":0},
 {"did":"","siid":2,"piid":3,"code":0,"value":0},
 {"did":"","siid":11,"piid":1,"code":0,"value":1215},
 {"did":"","siid":11,"piid":2,"code":0,"value":1215}
]
```

解读：**插座当前是开着（on=true）**；无故障；power-consumption 1215（按 spec 步长 0.01 → 12.15 kWh）、electric-power 1215 W（若按原值即为 1215W，需结合现场负载理解——未做任何写入验证）。

### 3.4 写开关的调用格式（供后续使用，本次未发）

```json
{"id":N,"method":"set_properties","params":[{"did":"2278517622","siid":2,"piid":1,"value":true}]}
```

- 关：`"value": false`；开：`"value": true`。
- 也可走 action：`{"id":N,"method":"action","params":[{"did":"2278517622","siid":2,"aiid":1}]}`（Toggle，无入参）。
- 老 `set_prop` / `get_prop` 不适用（miOT 设备；`get_prop` 在空调查时返回 `-5301 invalid command`）。
- 现有 `miio.js` 的 `READ_ONLY` 白名单会拒绝 `set_properties`（有意只读）；`gateway/humidctl/src/miio.c` 已有 `set_properties` 实现（L343）可参考。

---

## 4. 从网关侧的可达性

- 已在网关（192.168.3.34，telnet admin/admin）执行：`ping -c 2 -W 2 192.168.3.35` → **2/2 收到，0% loss，avg 5.93 ms**（L3 可达）。
- 网关的 `busybox nc` 只有 `nc [-l] [-p PORT] [IPADDR PORT]`（**不支持 `-u`**，`nc: invalid option -- u`），因此**无法用网关自带工具直接发 UDP hello 到 .35:54321**；UDP 54321 从网关侧的端到端可达性未直接测（同网段 + ping 通，机器级应可达，但未实测 UDP）。
- 提示（观察，非本任务改动）：探测过程中发现网关当前 **btproxy 未在运行、6053 未监听**，`/data/gw3-btproxy.mode` = `xiaomi`，`/proc/uptime` ≈ 1283s（约 21 分钟前重启过），`/tmp/bt_dont_need_startup` 存在 — 可能是队友在操作，本任务未做任何修改。

---

## 5. 事实 / 推测

| 项 | 性质 |
|---|---|
| 192.168.3.35 / did 2278517622 / model xiaomi.plug.04 / MAC / fw 1.0.5_0038 | **事实**（LAN hello + miIO.info + 云端快照一致） |
| 2.1 on 为 bool、read/write/notify；当前 true | **事实**（spec + get_properties） |
| 2.2=0、2.3=0、11.1=1215、11.2=1215（原始值） | **事实**（get_properties 返回）；11.1 按 0.01 步长理解、11.2 单位为 W 属 **spec 语义解读** |
| `set_properties` 格式（did+siid+piid+value） | **事实**（与仓库既有 `humidifier.js`/`miio.c`/mock 测试一致） |
| 从网关可 ping 通 .35 | **事实** |
| 从网关发 UDP 54321 到 .35 可达 | **未验证**（网关无 UDP 工具，未直接发） |
| 写 `set_properties siid=2 piid=1 value=false/true` 实际能开关 | **未验证**（本次只读约束未发） |

---

## 6. 相关文件

- `miio/plug4-token.txt`（32 hex，sha8=16313a2e；未打印）
- `miio/tokens-plug4.json`（10 台设备；token 打码快照）、`miio/tokens.json`（含真实 token，勿外传）
- `humidifier/spec-raw-plug04.json`（MIoT spec 10484 B）
- `humidifier/plug4-probe.js`（只读探测脚本，可复跑：node plug4-probe.js）
- `humidifier/plug4-miio-info-masked.json`（打码后的 miIO.info + get_properties 结果）
