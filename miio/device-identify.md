# 设备身份 / 湿度上报能力 报告（t8）

生成时间：2026-12-11 21:05（Asia/Hong_Kong）
执行者：mitoken ／ 数据来源：小米云端 `device_list` + 局域网 miio UDP 实测 + miot-spec 官方实例

> 本文件**不含任何 token**。token 只在 `tokens.json`（本机）里，`miIO.info` 应答里那份明文 token 也已打码。

---

## 0. 四问四答（先看这个）

| # | 问题 | 答案 |
|---|---|---|
| ① | 两台各是什么设备 | `192.168.3.3` = **`xiaomi.aircondition.c17`「米家新风空调（1.5匹）」**（did 407152163）<br>`192.168.3.23` = **`cuco.plug.v3`「米家智能插座3」**（did 697088065） |
| ② | **空调是否上报 humidity** | **上报。** miot 坐标 `siid=4 piid=9` = `relative-humidity`，单位 percentage，范围 [0,100,1]，**整数百分比，不需要 /100**。实测连读 3 次都是 **60**；同服务 `4.7` = `temperature` = **23.4 ℃**。<br>**而且在空调关机状态（`2.1 on=false`、`2.2 mode=6 关`）下照样上报** → 传感器常供电，控制器可以无条件读。 |
| ③ | 加湿器开关方法名 | 加湿器**不在 WiFi 侧**，没有 `set_power`/`set_properties` 可发。它是 BLE 设备（`szxzh.humidifier.js03`，pid=6），开关字段是 BLE GATT 属性 **`siid=4 piid=1 workmode`：0=Off，1/2/3/4=L1..L4，5=On**。详见 §4。 |
| ④ | token 是否到手 | **到手**，8 台设备全部拿到（`tokens.json`，region=cn）。走的是「二维码/浏览器授权」通道，全程没有经手密码。 |

**结论：空调湿度这条路可行，命门已通。** 唯一的新阻碍是「加湿器是纯 BLE」，W-iFi/云端都够不着它（见 §4 的三条路径）。

---

## 1. 八台设备身份表（token 打码）

`region=cn`，userId `2280013517`，共 8 台。

| did | model | 名称 | IP | MAC | 在线 | pid | token |
|---|---|---|---|---|---|---|---|
| 407152163 | `xiaomi.aircondition.c17` | 米家新风空调（1.5匹） | **192.168.3.3** | 58:B6:23:67:D5:B9 | true | 0 | a2c4\*\*\*\*9b93 |
| 697088065 | `cuco.plug.v3` | 米家智能插座3 | **192.168.3.23** | D4:F0:EA:13:DC:CC | true | 0 | 3f79\*\*\*\*ee9c |
| 540900688 | `xiaomi.tv.eaffh1` | 客厅的小米电视 | 192.168.3.26 | 20:72:a9:11:05:d7 | false | 0 | 5730\*\*\*\*6c77 |
| 1058968818 | `xiaomi.vacuum.c103` | 米家扫拖机器人3C 增强版 | 192.168.1.11 | d4:f0:ea:e5:a7:a4 | true | 0 | 3230\*\*\*\*3156 |
| 1150142540 | `xiaomi.vacuum.c103` | 云禧 | 192.168.0.100 | ac:8c:46:20:dd:bc | false | 0 | 616f\*\*\*\*3373 |
| blt.3.1r39hls54co03 | **`szxzh.humidifier.js03`** | **AIVI 智能加湿器JS03** | —（BLE） | FF:FF:7B:02:1C:F2 | false | **6** | 0d6c\*\*\*\*f519 |
| blt.3.1obj8cvf50000 | `miaomiaoce.sensor_ht.t2` | 温湿度计 | —（BLE） | A4:C1:38:1A:C5:73 | false | **6** | 9210\*\*\*\*0812 |
| huami.39874/AAAAC12XT88467 | `hmpace.watch.v7nfc` | 小米手环7 NFC版 | —（BLE） | E2:4B:1A:7C:15:22 | false | 6 | （无） |

要点：
- `pid=6` 的三台是 **BLE 设备**，`localip` 为空、`isOnline=false`。**云端没有实时通道**（没有网关帮它们上报），它们出现在列表里只是账号绑定关系。
- `.3` 与 `.23` 是仅有的两台 WiFi（miio）设备，UDP 54321 实测在线，`miIO.info` 均正常返回。
- 另有一台 `xiaomi.tv.eaffh1` 在 3 网段但 `isOnline=false`，本轮没有去碰它（不在任务范围）。

---

## 2. 空调 `192.168.3.3` / `xiaomi.aircondition.c17`（湿度数据源）

### 2.1 身份

```
miIO.info (UDP 54321, AES-128-CBC, stamp 递增)
model      = xiaomi.aircondition.c17
fw_ver     = 2.3.0     mcu_fw_ver = 0026     hw_ver = esp32
mac        = 58:B6:23:67:D5:B9
netif      = 192.168.3.3 / 255.255.255.0 / gw 192.168.3.1
ap         = ssid a3692602  rssi -45  ch6
life       = 8078973   ← 开机秒数，和 hello 里的 stamp 同源
```

### 2.2 关键：它**不吃** `get_prop`

```json
{"id":2,"error":{"code":-5301,"message":"invalid command"}}
```

它是 miot 设备，必须用 `get_properties`，参数是 `{did, siid, piid}` 坐标。

### 2.3 湿度属性（官方 spec + 实测对齐）

官方实例：`urn:miot-spec-v2:device:air-conditioner:0000A004:xiaomi-c17:1`
（已落盘 `raw/miot-spec-ac.json`）

| siid.piid | 属性名 | 单位 / 范围 | 实测值 |
|---|---|---|---|
| **4.9** | **`relative-humidity` 相对湿度** | percentage，[0, 100, 1] | **60** |
| 4.7 | `temperature` 室内温度 | celsius，[-30, 100, 0.1] | **23.4** |
| 2.1 | `on` 开关 | bool | false |
| 2.2 | `mode` 模式 | 2冷 3抽湿 4送风 5制热 6关 | 6（关） |
| 2.4 | `target-temperature` 目标温度 | celsius，[16, 31, 0.5] | 26 |
| 2.14 | `target-humidity` 目标湿度 | percentage，[0, 100, 1] | 0 |
| 3.2 | `fan-level` 风速 | 0自动 1..7 | 0 |
| 15.1 | `filter-life` 滤芯寿命 | percentage | （本轮未读） |

**单位换算是零**：`humidity` 直接就是百分数整数（60 就是 60%），`temperature` 已经是带一位小数的浮点（23.4 就是 23.4℃）。
⚠ 不要把 legacy 设备那套 `temp_dec/10` 套过来——这台给的就是 `23.4`，再除 10 就成 2.34℃ 了。

### 2.4 三次连读，值稳定

```
21:05:15  2.1=false  2.2=6  2.4=26  4.7=23.4  4.9=60  2.14=0
21:05:18  2.1=false  2.2=6  2.4=26  4.7=23.4  4.9=60  2.14=0
21:05:21  2.1=false  2.2=6  2.4=26  4.7=23.4  4.9=60  2.14=0
```

原始加密应答 hex 在 `raw/ac-env-20261211-210515.txt`（含每包 `# raw hex`）。

### 2.5 读一条湿度的确切命令

```
cd G:\Downloads\ai\mi-humid\miio
node miio.js prop 192.168.3.3 4.9          # → 4.9 code=0 value=60
node miio.js prop 192.168.3.3 4.7,4.9,2.1  # 温度/湿度/开关一起读
node miio.js probe --ips 192.168.3.3       # 全套（info + 上表所有属性）
```

单包往返约 100–300ms，间隔 ≥1s 时从没丢过包。

---

## 3. 插座 `192.168.3.23` / `cuco.plug.v3`

### 3.1 身份

```
model = cuco.plug.v3   fw_ver = 1.1.3   mcu_fw_ver = 0018   hw_ver = ESP32C3
mac   = D4:F0:EA:13:DC:CC   netif = 192.168.3.23/24  ap rssi -22  ch6
```

### 3.2 它是**插座，不是网关**（BLE 网关路线排除）

三条独立依据：
1. `model = cuco.plug.v3`，不属于 `lumi.gateway.*` / `lumi.acpartner.*` / `xiaomi.wifispeaker.*` / `chuangmi.camera.*` 任何一个网关族；
2. 官方 spec `urn:miot-spec-v2:device:outlet:0000A002:cuco-v3:1`（`raw/miot-spec-plug.json`）里**没有任何 gateway / BLE / mesh 服务**，只有开关、指示灯、倒计时、功率、过载保护这些；
3. 免 token 的网关协议探测（UDP 9898 广播 + 组播 224.0.0.50 + 对 .3/.23 单播 `{"cmd":"whois"}`）**0 条应答** → 它根本不讲网关协议。（只作为旁证：多数 `lumi.gateway.*` 会回 `iam`。）

### 3.3 可用属性（实测）

| siid.piid | 属性 | 单位 | 实测 |
|---|---|---|---|
| **2.1** | **`on` 开关** | bool | **true**（当前通电） |
| 11.1 | `power-consumption` 累计耗电 | — | 0 |
| **11.2** | **`electric-power` 实时功率** | watt | **106 W** |
| 12.2 | `temperature` 插座温度 | celsius | **41 ℃** |
| 2.2 | `default-power-on-state` | 0/1/2 | 0 |
| 7.1 | `physical-controls-locked` 童锁 | bool | false |
| 8.x / 9.x / 10.x | 倒计时 / 最大功率限制 / 超量提醒 | — | — |
| 12.1 | `on-off-count` | — | — |

> **106 W 这个读数值得注意**：插座上此刻挂着约 106W 的负载。如果它就是给加湿器供电的，那「断电关加湿器」在电气上可行；但请先确认（见 §4.3 的告警）。

### 3.4 如果要写（本轮**没有**执行，只记方法）

```json
{"id":N,"method":"set_properties","params":[{"did":"697088065","siid":2,"piid":1,"value":true}]}
```
只读白名单里没有 `set_properties`，`miio.js` 会直接拒绝这条命令（有意为之）。

---

## 4. 加湿器 `szxzh.humidifier.js03`「AIVI 智能加湿器JS03」（BLE，关键限制）

### 4.1 事实

```
did   = blt.3.1r39hls54co03
model = szxzh.humidifier.js03
pid   = 6      → BLE 类设备
localip = null, isOnline = false → 没有 WiFi、没有 miio 端口、云端没有实时通道
MAC   = FF:FF:7B:02:1C:F2（BLE 随机/解析地址，不能当固定 MAC 用）
```

### 4.2 官方 spec（`raw/miot-spec-humidifier.json`）

实例：`urn:miot-spec-v2:device:humidifier:0000A00E:szxzh-js03:1`

服务结构：
- `siid 1` device-information（厂商/型号/序列号/固件）
- `siid 3` environment（**云端 spec 里是空的**，没有列属性——环境量走 BLE 广播/私有通道）
- `siid 4` **functions**（`urn:szxzh-spec:service:functions:...`，**厂商私有**，每个属性都标 `source: 3` 且 `gatt-access: read/write/notify`）

| siid.piid | 属性 | 取值 | 含义 |
|---|---|---|---|
| **4.1** | **`workmode`** | **0=Off，1=L1，2=L2，3=L3，4=L4，5=On** | **开关 + 档位**（这是唯一的「开关」字段，没有 `power`/`on`） |
| 4.2 | `level` | 1..100 % | 喷雾大小 |
| **4.3** | **`dis-humidity`** | 0..100 % | **目标湿度** |
| 4.4 | `light` | 0 Off / 1 On | 氛围灯 |
| 4.5 | `auto-power-on` | 1..65535 | 定时工作时长 |
| 4.7 | `unixtime` | 写 | 校时 |
| 4.8 | `battery-level` | 0..100 % | **电量** |
| 4.9 | `charging-status` | 0 未充 / 1 充电中 / 2 充满 | **充电状态** |
| 4.10 | `display-rh` | 0..255 | 显示开关及过湿保护 |

**这台是带电池的便携机**（有 battery-level / charging-status）。这一点直接影响「用插座断电来关它」这条路，见下。

### 4.3 为什么不能像空调那样发命令

- miio UDP 只服务 WiFi 设备。`.3`/`.23` 之所以能读，是因为它们有 IP 和 54321；加湿器**没有 IP**，`miIO.info` 无从谈起。
- 云端也没有「代转」通道：`isOnline=false` 说明账号下没有网关替它上报/下发。米家 App 能控制它，是因为**手机自己开了 BLE 直连**。
- 所以：**任何「云端直接开关 BLE 加湿器」的说法都是错的**，`set_power` / `set_properties` 这条路上根本没有对端。

### 4.4 三条真实可行路径（供控制器任务选型）

| 路径 | 怎么做 | 代价 / 风险 |
|---|---|---|
| **A. 手机米家 App 代劳** | 控制器只负责「算」，把结论推给手机（通知/自动化），人工或 App 自动化点 | 依赖手机亮屏/在线；最稳但最不自动 |
| **B. PC 直连 BLE GATT** | PC 上插 BLE 适配器 → 用 `tokens.json` 里这台设备的 key 做 BLE 连接 → 直接写 `siid4.piid1 workmode`（0 关 / 5 开） | 需要 BLE 适配器 + 连接/配对保活；设备 `isOnline=false`、可能被手机占用连接；协议是私有 GATT，得先抓包确认 UUID（spec 只给了坐标，没给 GATT UUID） |
| **C. 插座断电** | 若加湿器确实插在 `.23` 上：`set_properties {siid:2,piid:1,value:false}` | **最粗暴、有副作用**：①它不是为频繁断电设计的（带电池的机器断电 ≠ 关机，可能还在跑）；②当前插座 106W 的负载是否就是它，**未确认**；③反复通断伤电源适配器。**建议先确认负载再考虑** |

> 判断「106W 是不是加湿器」的办法（下一步可做，本轮没做）：把加湿器从插座上拔下/插上，观察 `11.2 electric-power` 的变化。这是唯一无歧义的判据，不要靠猜。

---

## 5. 温湿度计 `miaomiaoce.sensor_ht.t2`（备选数据源，本轮不需要）

官方 spec（`raw/miot-spec-sensorht.json`）：`urn:miot-spec-v2:device:temperature-humidity-sensor:0000A00A:miaomiaoce-t2:1`

| siid.piid | 属性 | 单位 / 范围 |
|---|---|---|
| 2.1 | `temperature` | celsius，[-30, 100, 0.1] |
| 2.2 | `relative-humidity` | percentage，[0, 100, **0.1**]（一位小数，比空调细） |
| 3.1 | `battery-level` | percentage，[0, 100, 1] |

同样是 BLE（pid=6、`isOnline=false`）：**云端只有手机同步过的缓存值，实时性不可依赖**。
结论：**湿度数据源优先用空调 `4.9`**；温湿度计只在「空调断电/除霜期间不报」时作为兜底，且必须走 BLE 才知道实时值。

---

## 6. 交付物清单

`G:\Downloads\ai\mi-humid\miio\`

| 文件 | 作用 |
|---|---|
| `miio.js` | miio legacy v1 客户端（纯 Node crypto/dgram）。`hello` / `info` / `get` / `prop` / `probe` / `selftest` 子命令。**只读白名单**：`miIO.info` / `get_prop` / `get_properties`，其它方法名一律拒绝 |
| `miio-selftest.js` | 起本地 mock 设备验证加解密/校验/stamp 往返。**21/21 通过** |
| `mihome_auth.js` | 小米云登录取 deviceList。`--qr`（推荐，不碰密码）/ `--password` / `--check` / `--beacon`。RC4 自实现（Node 22 的 OpenSSL 3 不带 RC4） |
| `auth-selftest.js` | 离线验证 RC4 测试向量、nonce、signed_nonce、签名字段与顺序。**23/23 通过** |
| `miot-scan.js` | 对 miot 设备按 siid/piid 全量只读扫描（`get_properties`），带官方 spec 对照 |
| `gw9898.js` | 免 token 的小米网关协议（UDP 9898 `whois`）只读探测 |
| `tokens.json` | **仅本机**：did/token/model/name/localip + 文件头警告行。不含账号密码 |
| `device-identify.md` | 本文件 |
| `raw/` | 每台的 `miIO.info` 原始 hex + 解析 JSON、`get_prop`/`get_properties` hex、miot 扫描原始 hex、官方 spec、以及 `ac-env-*.txt`（三次连读） |

常用命令：
```
node miio.js hello                            # 广播发现（只读）
node miio.js probe --ips 192.168.3.3,192.168.3.23
node miio.js prop 192.168.3.3 4.7,4.9         # 温度+湿度
node miot-scan.js 192.168.3.3                 # 全量 siid/piid 扫描
node gw9898.js                                # 网关协议探测
node miio-selftest.js && node auth-selftest.js
```

---

## 7. 踩坑记录（下一个人别重犯）

1. **`get_prop` 对这两台都不存在**。空调 `-5301 invalid command`，插座 `-9999 undefined command`。miot 设备必须走 `get_properties` + `{did,siid,piid}`。`miio.js probe` 已内置自动回退。
2. **hello 里的 stamp 是「开机秒数」，不是 unix 时间**。两次探测间隔 15s，stamp 正好 +15 / +14；`miIO.info` 的 `life` 字段与它同源（8078973 vs hello 8078973 附近）。所以发包要「距上次过几秒就补几秒」，不是无脑 +1；客户端已按 `stamp+elapsed` 优先、`stamp+1`/`unix` 兜底。
3. **`miIO.info` 的应答里带明文 token**（`"token":"a2c4..."`）。也就是说这层「加密」被 API 自己捅破了——凡是把 info 打印/落盘的地方都必须打码。已在 `miio.js` 里做 `maskDeep`，`raw/` 里 3 个文件也已回填打码。
4. **`siid=1`（device-information）会回一个 864 字节的大包，实测收到的是被截断的 21 字节**，解密失败。原因疑为 UDP 分片在链路上丢片（该服务对我们没用，未深究）。若后续要读厂商/序列号，单独小批重试。
5. **自己发的 hello 会被本机网卡回环收到**（`did=0xFFFFFFFF`），别当成设备。`miio.js hello` 已过滤。
6. **UDP 9898 `whois` 两台都 0 应答** → 不是 `lumi.gateway.*` 那类会讲局域网协议的网关（旁证，不作唯一依据）。
7. **账号密码一次都没用上**。`--password` 那条路（`serviceLogin` → `serviceLoginAuth2` → `sts`）已实现且离线自测通过，但实际走的是 `--qr`（浏览器授权），天然绕开验证码与邮件二次验证：`longPolling/loginUrl` → 用户在浏览器登录 → 长轮询拿到 `ssecurity` → `location` 换 `serviceToken`。

---

## 8. 给控制器任务的最小接口

```
读湿度（唯一推荐数据源）
  node miio.js prop 192.168.3.3 4.9
  → 4.9 code=0 value=60        // 整数百分比，直接用
读温度（可选，做死区/联动判断）
  node miio.js prop 192.168.3.3 4.7
  → 4.7 code=0 value=23.4      // ℃，一位小数

开/关加湿器：无 WiFi 通道，见 §4.4（A 手机 / B BLE GATT workmode 0|5 / C 插座断电）
```

控制循环建议：`4.9` 每 10–30s 采样一次（≥1s 间隔是硬底线，实测这个频率零丢包），带 3–5% 回差避免在阈值上抖；空调关机时也能读，不用等它开机。

---

## 9. 空调模式编码 `2.2`（t23 实测确认，排障必用）

`siid 2 piid 2` 的取值编码（来源：官方 spec value-list，已与手机页面实物对照两次，一致）：

| 值 | 含义 | 备注 |
|---|---|---|
| 2 | Cool 制冷 | |
| 3 | Dry 抽湿 | |
| 4 | Fan 送风 | |
| **5** | **Heat 制热** | 2026-12-11 22:11 实测 `2.1=true` + `2.2=5`，手机米家页面同时显示「制热」✔ |
| **6** | **Off 关** | 2026-12-11 21:18 实测 `2.2=6`，页面同样显示未开启 ✔ |

### ⚠ 判断「空调是否在运行」不能只看 `2.1 on`

- `2.1 on=true` + `2.2=5` → 在**制热**
- `2.1 on=false` + `2.2=6` → **关**
- 实测出现过 `2.1=true` 但压缩机因到温停机的情况（温度/湿度读数仍在刷新）→ `on` 只表示「整机通电待机/工作」，**真正判断工况要看 `2.2`**；判断「正在出效果」则要看 `4.7`/`4.9` 是否在变。

判据组合建议：`on=fuse` 只做「设备是否可通信/在线」的粗判断，`2.2` 做工况判断，`4.9`/`4.7` 做实时量判断。

---

## 10. 数据源权威性（t23 结论，详见 `humidity-source.md`）

- 湿度权威源：**`siid 4 piid 9`**（同刻双读 48/48/48/49 ↔ 页面 49，差 0–1）
- 温度权威源：**`siid 4 piid 7`**，但它**跳变较快**（实测 3.5 分钟内 27.6→26.1→24.8），不适合做分钟级精确判断；且手机页面那个 27.6 未能在本地字段里精确定位（已查 `10.9=30.9`、`11.1=0`、`12.1=28.6`、`12.7=17.6`、`12.8=17.6`、`12.9=60.1`、`10.6="45-65"`）。
  **温度不参与控制决策**，仅作展示/兜底。
