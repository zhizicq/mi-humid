# 空调能否充当 BLE 网关中继控制加湿器 —— 可行性调研（t34）

- 设备：空调 `xiaomi.aircondition.c17`（米家新风空调 1.5 匹），did **407152163**，IP 192.168.3.3
- 目标：判断能否 `PC → 空调(miio/WiFi) → 空调的 BLE 网关 → 加湿器 szxzh.humidifier.js03`
- 结论口径按 captain 给定：有 `ble-gateway` service **且有 action** → 可行；只有属性无 action → 大概率只能读子设备、不可行；完全没有 → 该型号无 BLE 网关。

---

## 0. 四问结论表

| # | 问题 | 结论 | 关键证据 |
|---|---|---|---|
| **Q1** | 空调规范里有没有 BLE 网关服务/属性/动作？ | **没有。该型号无 BLE 网关能力。** | 三个版本 spec 全文 `gateway/ble/child/adv/mesh/bridge` **命中数全为 0**；`actions` **全表为 0**；16 个服务里没有网关类服务 |
| **Q2** | 本地 miio（UDP 54321）能否只读访问网关属性？ | **通路可用，但没有网关属性可读；且设备侧无隐藏服务** | `get_properties` 读到 4.7/4.9/2.1/2.2/2.14/11.1 全部 `code=0`；未声明 siid `7/17~22` 全部 `code=-4003`（invalid siid）；`get_prop` 返回 `-5301 invalid command` |
| **Q3** | 云端有没有网关转发接口？ | **有 per-device 的 `prop/get`、`prop/set`、`action`，但没有任何"BLE 网关中继"专用端点。能否路由到这台 BLE 设备 = 未验证（且存疑）** | 已知可用实现 MiService 用 `/miotspec/{prop/get,prop/set,action}` 按 `did` 直发；本机未认证探测**无区分度**（真/假路径都返回同一 `401 {"code":0,"message":"auth error"}`），不能作为存在性证据 |
| **Q4** | 加湿器是否已被空调网关接管？ | **不可能被空调接管；而且账号下根本没有蓝牙网关** | 账号 8 台设备里**没有任何 gateway 类设备**；加湿器 `pid=6`（BLE 类）、`isOnline=false`、`parent` 为空 |

---

## 1. Q1：规范逐字核对（事实）

取数（三个版本全取，均 HTTP 200）：

```
https://miot-spec.org/miot-spec-v2/instance?type=urn:miot-spec-v2:device:air-conditioner:0000A004:xiaomi-c17:1   -> 25234 B
                                                                                                        :2   -> 25274 B
                                                                                                        :3   -> 25726 B
```

原始文件：`spec-raw-ac-c17-v1.json` / `-v2.json` / `-v3.json`

### 1.1 关键词全文检索（v1，v2/v3 同）

| 关键词 | 命中次数 |
|---|---|
| `gateway` | **0** |
| `ble` | **0** |
| `child` | **0** |
| `adv` | **0** |
| `mesh` | **0** |
| `bridge` | **0** |
| `sub-device` / `subdevice` | **0** |
| `linkage` | 2（仅 siid=11 的服务名与 urn） |

### 1.2 服务表（v1/v2/v3 完全一致；`actions` 一栏全 0）

| siid | description | properties | actions |
|---|---|---|---|
| 1 | Device Information | 5 | **0** |
| 2 | Air Conditioner | 10（v3 为 11） | **0** |
| 3 | Fan Control | 3 | **0** |
| 4 | Environment | 2 | **0** |
| 5 | Alarm | 1 | **0** |
| 6 | Indicator Light | 2 | **0** |
| 14 | Air Fresh | 3 | **0** |
| 8 | 电量管理 | 3 | **0** |
| 9 | 维护管理 | 4 | **0** |
| 10 | 增强 | 6 | **0** |
| 11 | iot-linkage | 5 | **0** |
| 12 | machine-state | 18 | **0** |
| 13 | flag-bit | 1 | **0** |
| 15 | filter-life | 1 | **0** |
| 16 | single-smart-scene | 6 | **0** |

> 注意 siid **7 在规范里是空位**（1,2,3,4,5,6,8…16，没有 7）—— 这正是 Q2 里要探测的对象。

### 1.3 唯一"像网关"的 siid=11 iot-linkage —— 实为**消费外部传感器数据**，不是网关

```
siid=11  type=urn:xiaomi-spec:service:iot-linkage:00007804:xiaomi-c17:1  comment="iot--设备联动"
  11.1  iot-temp            float  read,notify   range[-50,100,0.1]  "温湿度计温度 eg:xx.x"
  11.5  temp-ctrl           bool   read,notify,write                  "精准控温开关"
  11.6  smart-sleep-ctrl    bool   read,notify,write                  "智能睡眠开关"
  11.9  ai-formaldehyde     bool   read,notify,write                  "AI甲醛开关"
  11.10 formaldehyde        float  read,notify   range[0,100,0.01]   "甲醛值"
```

**判定**：这 5 个属性都是"空调把外部温湿度计/甲醛传感器的读数接进来做联动"，**方向是「读别人的数据」，没有任何「向子设备下发」的属性或动作**，也没有子设备列表。

### 1.4 Q1 结论

按 captain 口径 ⇒ **「完全没有」→ 该型号无 BLE 网关能力 → 不可行**。
不是"网关存在但不支持转发"，而是连网关服务都没有。

---

## 2. Q2：本地 miio 只读实测（事实）

脚本：`humidifier/ac-probe.js`（复用 `miio/miio.js` 的 `MiioDevice`，只调 `get_properties`，串行 ≥1100ms）

### 2.1 连通性

`miIO.info` → 200 正常返回，`did=407152163`，`model=xiaomi.aircondition.c17`，`fw_ver=2.3.0`，`hw_ver=esp32`。

### 2.2 已声明坐标的只读读取（全部 `code=0`）

```
4.7  temperature           -> 28.6      ← 室内温度 ℃
4.9  relative-humidity     -> 47        ← 室内相对湿度 %
2.1  on                    -> true
2.2  mode                  -> 5
2.14 target-humidity       -> 0
11.1 iot-temp              -> 0
```

### 2.3 未声明 siid 的只读探测（证明设备侧没有隐藏服务）

```
siid=7  piid=1 -> code=-4003      siid=20 piid=1 -> code=-4003
siid=17 piid=1 -> code=-4003      siid=21 piid=1 -> code=-4003
siid=18 piid=1 -> code=-4003      siid=22 piid=1 -> code=-4003
siid=19 piid=1 -> code=-4003
```

`-4003` = invalid siid。⇒ **不是"spec 没写但机器有"**，设备确实不存在这些服务。

### 2.4 方法枚举能力

- `get_prop`（老式）→ **`-5301 invalid command`**。miOT 设备不实现老接口，只认 `get_properties`。
- miio 本地协议**没有"列出设备支持的方法"的反射接口**，只能按已知坐标试探。所以"能否枚举网关方法"这件事本身**不成立**。
- 我们 `miio.js` 只读白名单里的 `miIO.bleAdvertise`：**没有任何实现、文档或实测支撑**（全仓库仅出现在白名单那一行）。即使存在，它语义是"让网关发一条 BLE 广播"（单向发送），**不是控制中继**。本任务**未发送**该方法（会让设备真的发无线广播，超出"只读"边界）。

---

## 3. Q3：云端接口（部分确认 + 一项未验证）

### 3.1 已确认存在的端点（来自可运行实现）

`Yonsm/MiService` 的 `miservice/miioservice.py`（已下载为 `_ref-miioservice.py`）：

```python
return await self.miio_request('/miotspec/' + cmd, {'params': params})       # L128
async def miot_action(self, did, iid, args=None):                            # L146
    result = await self.miot_request('action', {'did': did, 'siid': iid[0], 'aiid': iid[1], 'in': args or []})
```

⇒ 云端真实路径为 `https://api.io.mi.com/app/miotspec/{prop/get | prop/set | action}`，
请求体按 **`did` + `siid/piid`（或 `siid/aiid`）** 组织，**云端自行决定用什么链路去够到该设备**（WiFi 直连 / 经网关 / 经手机 BLE 代理）。

### 3.2 **不存在**专用的"BLE 网关中继"端点（据可查资料）

- 未检索到任何 `/app/v2/device/ble_gateway` 之类的公开定义；网上能查到的、被真实代码使用的只有上面的 `miotspec/*` 一族与 `/app/home/device_list`。
- 本机未认证探测**不能判存在性**：对 `/app/miotspec/action`、`/app/miotspec/prop/get`、`/app/v2/device/ble_gateway`、`/app/ble/gateway/child`、`/app/v2/bledevice/list` 全部返回**完全相同**的 `401 {"code":0,"message":"auth error"}`（33 字节）。真路径与假路径无差异 ⇒ 该实验无效，**已如实标记为无效**，不作为证据。

### 3.3 关键未知（未验证）

云端能不能把 `prop/set` 送到这台加湿器，取决于它在云端是否"可达"。我们的账号数据里加湿器 **`isOnline=false`**（见 §4）。
**`[推测]`** 云端只有在家中有网关、或有一台装着米家 App 的手机在附近充当 BLE 代理时，才能把命令送到它。**这一条必须实际调用才能定论，本任务禁止下发控制，故记「未验证」。**

---

## 4. Q4：加湿器是否被空调网关接管？

取 `miio/tokens.json`（云端 `device_list` 落地物，8 台，仅列非敏感字段）：

| did | model | name | localip | isOnline | pid | token 长度 |
|---|---|---|---|---|---|---|
| 540900688 | xiaomi.tv.eaffh1 | 客厅的小米电视 | 192.168.3.26 | false | 0 | 32 |
| 1058968818 | xiaomi.vacuum.c103 | 米家扫拖机器人3C | 192.168.1.11 | true | 0 | 32 |
| 1150142540 | xiaomi.vacuum.c103 | 云禧 | 192.168.0.100 | false | 0 | 32 |
| **407152163** | **xiaomi.aircondition.c17** | **米家新风空调（1.5匹）** | 192.168.3.3 | **true** | 0 | 32 |
| 697088065 | cuco.plug.v3 | 米家智能插座3 | 192.168.3.23 | true | 0 | 32 |
| blt.3.1obj8cvf50000 | miaomiaoce.sensor_ht.t2 | 温湿度计 | (空) | false | **6** | 24 |
| **blt.3.1r39hls54co03** | **szxzh.humidifier.js03** | **AIVI 智能加湿器JS03** | 2408:8256:4e86:13bf:1cb1:291f: | **false** | **6** | 24 |
| huami.39874/AAAAC12XT88467 | hmpace.watch.v7nfc | 小米手环7 NFC版 | (空) | false | 6 | 0 |

两条硬事实：

1. **账号下没有任何蓝牙网关类设备**（无 `*.gateway.*`、无多模网关、无带网关能力的音箱/摄像头）。8 台里 3 台 `pid=6`（BLE 类：温湿度计/加湿器/手环），其余 `pid=0`（WiFi 类）。
2. **加湿器 `parent` 为空**，`isOnline=false`。`[推测]` `parent` 字段我们的提取器可能没填，但**即便填了也不可能是这台空调**——空调连网关服务都没有。

⇒ **Q4 结论：没有被空调接管，也不可能被空调接管。** 家里目前**没有任何 BLE 网关**给这台加湿器当"监护人"。

> 房间归属问题（加湿器=主卧、空调房间未知）**在本结论下已无意义**：房间里放一台没有网关能力的空调，不会让任何 BLE 设备被它接管。米家里真正接管 BLE 子设备的是"蓝牙网关/多模网关/带网关的音箱或摄像头"，不是空调。

---

## 5. 调用路径草图（结论：该路径不存在）

```
PC ──miio/UDP54321──> 空调(192.168.3.3)
                       └─ ✗ 无 ble-gateway 服务（Q1）
                          ✗ 无 action（全表 0）
                          ✗ 未声明 siid 也无隐藏服务（Q2, -4003）
                       ⇒ 链路在此断裂，到不了加湿器
```

**没有任何已验证的路径能把命令从空调送进 BLE 世界。**

### 若仍想走"云端中继"（另一条路，与本任务空调网关无关）

```
PC ──HTTPS──> api.io.mi.com/app/miotspec/prop/set  {did: blt.3.1r39hls54co03, siid:4, piid:1, value:5}
                 └─ 云端自行选链路 ──> ??? ──> 加湿器
```
- 端点与参数结构：**已确认**（MiService 实证）
- "云端能否够到这台 isOnline=false 的 BLE 设备"：**未验证**，且 `[推测]` 需要家中有网关或手机在场
- 前提：需要账号登录态（本机有 tokens.json 但那是 `device_list` 的产物，不是云端会话凭据）
- **本任务按硬约束未实际调用**（会改设备状态）

---

## 6. 顺手拿到的副产品（对主线有用）

- **"读空调湿度"这半条目标已经通了**：本地只读 `4.9 relative-humidity` = 47%、`4.7 temperature` = 28.6 ℃，`code=0`，无需云、无需账号、无需手机。`miio/raw/192.168.3.3-miIO.info.json` 与本次探测都证实稳定可读。
- 空调当前 `2.1 on=true`、`2.2 mode=5`（按 `miio.js` 注释：5=制热）。
- 加湿器在云端 `pid=6`、did `blt.3.1r39hls54co03`，token 24 hex（与 `_rebind_note` 一致：2026-12-12 重绑后 token 已换新）。

---

## 7. 事实 / 推测 分界

| 项 | 性质 |
|---|---|
| 空调 spec 无 gateway/ble/child/adv/action | **事实**（可复取，三版本一致） |
| 未声明 siid 7/17-22 返回 -4003 | **事实**（本次实测） |
| 4.7/4.9/2.x 可只读、`get_prop` 返回 -5301 | **事实**（本次实测） |
| `miotspec/{prop/get,prop/set,action}` 存在且按 did 组织 | **事实**（MiService 可运行实现） |
| 未认证探测无区分度 | **事实**（全部同一 401） |
| 账号下无蓝牙网关、加湿器 isOnline=false | **事实**（tokens.json） |
| 云端能否够到 isOnline=false 的 BLE 设备 | **未验证** |
| 米家里 BLE 子设备由网关/带网关设备接管而非空调 | **`[推测]`**（基于生态常识 + 本机无网关的观察；未取得官方文档原文） |
| `miIO.bleAdvertise` 是否存在/语义 | **未验证**（无文档、无实现、未发送） |

---

## 8. 复核

```powershell
# Q1 规范
curl.exe -sS "https://miot-spec.org/miot-spec-v2/instance?type=urn:miot-spec-v2:device:air-conditioner:0000A004:xiaomi-c17:1" -o spec-raw-ac-c17-v1.json
node ac-detail.js .          # 关键词计数 + siid=11 展开

# Q2 只读实测（需要 miio/tokens.json 里有 192.168.3.3）
node ac-probe.js 192.168.3.3
```
