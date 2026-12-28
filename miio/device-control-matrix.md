# 设备可控制项矩阵（10 台米家设备）

- 生成时间：2026-12-28
- 数据来源：`miio/tokens.json`（10 台设备）+ 本地 MIoT spec 文件 + 既有实测记录
- 机器可读版：`G:\Downloads\ai\mi-humid\miio\device-control-matrix.json`（258 KB，10 台设备）
- 生成脚本：`G:\Downloads\ai\mi-humid\miio\build-device-matrix.js`（离线运行，只读，不发任何设备请求、不写 token）
- 约束：**只读**——没有向任何设备发 set / action

---

## 1. JSON 结构（给 8088 网页面板直接读）

```json
{
  "_generated": "2026-12-28T...",
  "devices": [
    {
      "did": "b...",
      "name": "…",
      "model": "…",
      "online": true,                 // 云端 isOnline（BLE 设备不可靠，见 control.onlineNote）
      "localip": "…",                 // 可空
      "mac": "…",
      "pid": "0|6|16",
      "link": "wifi|ble",
      "control": {
        "path": "local-miio | ble-gateway | ble-gateway-readonly | cloud-only | none",
        "canRead": true, "canWrite": true,
        "tested": "已实测证据…",
        "onlineNote": "在线判据…"
      },
      "spec": { "type": "urn:miot-spec-v2:…", "file": "相对路径" },
      "writable": [
        { "siid": 2, "piid": 1, "id": "2.1", "key": "on",
          "label": "开关", "type": "bool", "format": "bool",
          "values": [...],            // enum 才有
          "range": {"min":16,"max":31,"step":0.5},  // number 才有
          "unit": "℃",                // 可无
          "scale": 0.01,              // 仅个别（如插座3 11.1 耗电 ×0.01）
          "access": ["read","write","notify"],  // spec 原 access
          "gattAccess": ["read","write","notify"], // BLE 设备的真实权限
          "readable": true,
          "setExample": {"did":"…","siid":2,"piid":1,"value":true} }
      ],
      "readonly": [ 同结构，无 setExample ],
      "actions": [ { "siid":2, "aiid":1, "id":"2.1", "key":"toggle", "label":"开关状态切换", "description":"Toggle", "in":[] } ],
      "recommended": ["2.1","2.2","4.7","a:2.1", ...],  // 详情页推荐展示：属性 id 或 "a:siid.aiid"
      "displayNote": "详情页核心字段",
      "notes": "备注"
    }
  ]
}
```

**约定**
- `id` = `"siid.piid"`（唯一）；`key` = MIoT property 名（可能重复，如多服务的 `on`，用 `id` 区分）；action 推荐项写作 `"a:siid.aiid"`。
- `type`：`bool` / `enum`（有 value-list）/ `number` / `string`。
- `values`：`[{value, label}]`，label 已尽量翻成中文。
- `setExample` 就是 `set_properties` 的一个元素（`miot` 协议：`{"method":"set_properties","params":[{did,siid,piid,value}]}`）。
- 只读项无 `setExample`；`readable` 标了能否 read/notify。

---

## 2. 总览（10 台）

| # | 名称 | model | did | link | 控制路径 | W / R / A | 推荐数 |
|---|---|---|---|---|---|---|---|
| 1 | 米家新风空调（1.5匹） | xiaomi.aircondition.c17 | 407152163 | wifi | **local-miio** | 34 / 37 / 0 | 22 |
| 2 | 小米智能插座4 | xiaomi.plug.04 | 2278517622 | wifi | **local-miio** | 25 / 10 / 1 | 7 |
| 3 | 米家智能插座3 | cuco.plug.v3 | 697088065 | wifi | **local-miio** | 20 / 10 / 1 | 9 |
| 4 | AIVI 智能加湿器JS03 | szxzh.humidifier.js03 | blt.3.1r39hls54co03 | ble | **ble-gateway** | 8 / 7 / 0 | 9 |
| 5 | 温湿度计 | miaomiaoce.sensor_ht.t2 | blt.3.1obj8cvf50000 | ble | **ble-gateway-readonly** | 0 / 7 / 0 | 3 |
| 6 | 网关 | lumi.gateway.mgl03 | 332614408 | wifi | local-miio | 23 / 7 / 0 | 2 |
| 7 | 客厅的小米电视 | xiaomi.tv.eaffh1 | 540900688 | wifi | local-miio（hello 实测） | 9 / 11 / 23 | 8 |
| 8 | 米家扫拖机器人3C 增强版 | xiaomi.vacuum.c103 | 1058968818 | wifi | cloud-only（跨网段） | 42 / 42 / 58 | 7 |
| 9 | 云禧 | xiaomi.vacuum.c103 | 1150142540 | wifi | **none**（离线） | 42 / 42 / 58 | 0 |
| 10 | 小米手环7 NFC版 | hmpace.watch.v7nfc | huami.39874/AAAAC12XT88467 | ble | **none** | 0 / 5 / 0 | 0 |

> W = 可写属性数；R = 只读属性数；A = action 数。数的是 spec 全量，详情页用 `recommended` 挑。

---

## 3. 各设备要点（详情页推荐字段）

### 3.1 空调 `xiaomi.aircondition.c17`（did 407152163，192.168.3.3）

**控制路径**：本地 miIO UDP 54321 可达（miIO.info 实测 fw 2.3.0 / mcu 0026）；已实测 `get_properties` 读 4.7/4.9/2.1/2.2/2.4/2.14；写未实测（spec 声明可写）。云端 isOnline=true。

**可写（推荐展示的）**

| id | key | 中文 | 类型 | 取值/范围 | 示例 value |
|---|---|---|---|---|---|
| 2.1 | on | 开关 | bool | true/false | true |
| 2.2 | mode | 模式 | enum | 2=制冷,3=除湿,4=风扇,5=制热,6=关闭 | 2 |
| 2.4 | target-temperature | 目标温度 | number | 16–31，步 0.5 ℃ | 26 |
| 3.2 | fan-level | 风速档位 | enum | 0=自动,1–7=一~七档 | 0 |
| 2.14 | target-humidity | 目标湿度 | number | 0–100 % | 60 |
| 14.1 | on | 新风开关 | bool | true/false | — |
| 14.5 | fan-level | 新风档位 | enum | 0=自动,1–4=静音/2/3/4档 | — |
| 3.3 | horizontal-swing | 左右摆风 | bool | — | — |
| 3.4 | vertical-swing | 上下摆风 | bool | — | — |
| 2.11 | sleep-mode | 睡眠模式 | bool | — | — |
| 2.7 | eco | ECO节能 | bool | — | — |
| 2.15 | un-straight-blowing | 防直吹 | bool | — | — |
| 2.16 | humidity-switch | 加湿开关 | bool | — | — |
| 2.9 | heater | 辅热功能 | bool | — | — |
| 2.10 | dryer | 干燥功能 | bool | — | — |
| 6.1/6.2 | on / brightness | 指示灯 / 亮度 | bool / enum | 亮度 0=自动,1=中亮,2=高亮 | — |

**只读（推荐展示）**：4.7 室内温度（℃）、4.9 室内湿度（%）、15.1 滤芯寿命（%）、8.1 耗电量、1.4 固件版本号。
（全量只读 37 项含 11.1 iot-temp 温湿度计温度、11.10 甲醛值、12.1 室内管温、12.7 室外环境温度、12.11 压缩机频率、13.1 故障码、2.3 故障、14.2 故障等，见 JSON。）

**action**：0 个。
**备注**：10.7 / 10.8 是 write-only 标志位（滤芯复位 / 关机标志），不建议面板暴露；siid 9.1/9.2 是 string 类型（自清洁/体检），需谨慎。

### 3.2 插座4 `xiaomi.plug.04`（did 2278517622，192.168.3.35）

**控制路径**：本地 miIO UDP 54321 可达（hello did 匹配，fw 1.0.5_0038，hw BL616-BL2）；已实测 `get_properties` 读 2.1/2.2/2.3/11.1/11.2；写未实测。云端 isOnline=true。

| id | 中文 | 类型 | 取值/范围 | 说明 |
|---|---|---|---|---|
| **2.1 on** | 开关 | **bool** | true=开,false=关 | 当前 true；`set_properties` 写 |
| 2.2 | 默认上电状态 | enum | 0=默认（断电记忆）,1=上电关,2=上电开 | |
| 11.1 | 累计耗电量 | number | 0–65535，步 0.01 kWh | 只读；**上次原始 1215 → 12.15 kWh** |
| 11.2 | 实时功率 | number | 0–10000 W | 只读；上次 1215 W |
| 2.3 | 设备故障 | enum | 0=无故障,1=过温,2=过载 | 只读 |
| 13.1 | 指示灯 | bool | | 可写 |
| 7.1 | 物理控制锁 | bool | | 可写 |
| 3.x | 勿扰模式/时段 | bool/num | | 可写 |
| 4.x | 充电保护（6 项） | | | 可写 |
| 5.x | 周期定时 | | | 可写 |
| 8.x | 快速倒计时/延时开关 | | | 可写 |
| 9.4 | 功率上限阈值 | num | 100–2500 W | 9.5 access=[] 未声明 |
| 10.x | 过度用电提醒 | | | 可写（10.3 单位在 spec 写作 minutes，按语义应为月阈值） |

**action**：`a:2.1 Toggle`（开关状态切换）。
**set 示例**：`{"did":"2278517622","siid":2,"piid":1,"value":false}`（关）。

### 3.3 插座3 `cuco.plug.v3`（did 697088065，192.168.3.23）

**控制路径**：本地 miIO UDP 54321 可达；已实测读 2.1（true）、11.1、11.2（106W）、12.2（41℃）；写未实测。云端 isOnline=true。

- **2.1 on = bool**（核心）
- 11.1 累计耗电量（number，**原始值 ×0.01 = kWh**，JSON 里已给 `"scale":0.01`、`unit:kWh`）
- 11.2 实时功率（number，W）
- 12.2 插座温度（number，℃）
- 12.1 开关次数（只读）
- 可写其它：2.2 默认上电状态、7.1 物理控制锁、13.1 指示灯、3.2–3.4 勿扰/时段、4.1–4.3 充电保护（1=开；2 功率 2–10W；3 时长 1–10min）、5.1/5.2 周期定时、8.1–8.3 倒计时、9.1/9.2 功率上限（1500–2500 步 100）、10.1–10.3 过度用电提醒
- **action**：`a:2.1 Toggle`
- 2.3 fault 只读（0/1/2）

### 3.4 加湿器 `szxzh.humidifier.js03`（did blt.3.1r39hls54co03）

**控制路径**：**BLE-only**，经网关 mgl03 btproxy（`:6053`）→ BLE GATT `mijia_ble_secure` 19 步握手。已实测写 **4.1 3→2 成功**。云端 isOnline=false —— **在线判据请用 BLE 广播/连接正常（用户要求：广播正常就在线）**，不要用云 isOnline。

> spec 的 `access` 为空数组（历史格式），真实权限看 `gatt-access`：4.1/4.2/4.3/4.4/4.5/4.6/4.10 = read+write+notify；4.7 = write-only；4.8/4.9 = notify-only。

| id | key | 中文 | 类型 | 取值/范围 | 示例/说明 |
|---|---|---|---|---|---|
| **4.1** | workmode | **工作模式（档位）** | enum | 0=关, 1=1档(L1), 2=2档(L2), 3=3档(L3), 4=4档(L4), 5=开(On) | 已实测 3→2 |
| **4.2** | level | **喷雾大小** | number | 1–100，步 1 % | |
| 4.3 | dis-humidity | 目标湿度 | number | 0–100 % | |
| 4.4 | light | 氛围灯 | enum | 0=关, 1=开 | |
| 4.5 | auto-power-on | 定时工作 | number | 1–65535 | |
| 4.6 | repeat | 重复 | number | 0–255 | |
| 4.7 | unixtime | 标准时间（对时） | number | 1–4294967295 秒 | **write-only，必须会话第一写** |
| 4.10 | display-rh | 显示/过湿保护 | number | 0–255 | |
| 4.8 | battery-level | 电量 | number | 0–100 % | 只读 |
| 4.9 | charging-status | 充电状态 | enum | 0=未充电,1=充电中,2=已充满 | 只读 |

**action**：0 个。只读另有 1.1–1.5（设备信息）。

### 3.5 温湿度计 `miaomiaoce.sensor_ht.t2`（did blt.3.1obj8cvf50000）

**控制路径**：BLE-only，经网关 btproxy 订阅 MiBeacon v5 广播 + 我们自写解密；**只读，无 writable、无 action**。云端 isOnline=true。

- 2.1 温度（number，-30–100，步 0.1 ℃）
- 2.2 相对湿度（number，0–100，步 0.1 %）
- 3.1 电量（number，0–100 %）
- 1.1–1.4 设备信息（只读）

### 3.6 网关 `lumi.gateway.mgl03`（did 332614408，192.168.3.34）

**控制路径**：本地 miIO 可达（hello + miIO.info fw 1.5.7_0001）→ 但**规范里没有 ble-gateway/child 服务、无 action**；它的价值是承载 btproxy(:6053) 与 telnet（已开）。
规范可写（不建议面板全暴露）：6.6 指示灯（0=关蓝灯,1=正常逻辑显示）、7.1 防误删、3.x 警戒类 23 项（arming-mode 0–3、延时/音量/时段等）。
推荐展示：只读 1.1/1.2/1.4（厂商/型号/固件）+ 6.6。

### 3.7 电视 `xiaomi.tv.eaffh1`（did 540900688，192.168.3.27）

**控制路径**：本地 miIO hello 有应答（192.168.3.27，did 540900688，本网段）；read/write 未实测（token 在 tokens.json 中）。云端 isOnline=true。

- 可写：2.1 input-control（enum 1=ATV,2=DTV,3=AV,4=HDMI 1,5=HDMI 2）、2.2 sleep-mode、4.1 volume（0–100）、4.2 mute、9.1 no-disturb、9.2 enable-time-period、7.4 voicecontrol-url、7.5 play-seek-position、8.1 speaker mode
- **action（23 个）**：a:2.1 关机、a:3.1 播放、a:3.2 暂停、a:6.1 开机、a:7.1–7.17 遥控键（home/menu/settings/back/left/right/up/down/ok/音量±/播放暂停/截图）、a:8.1/8.2 音箱模式开关、a:5.1 Post
- 推荐：2.1、4.1、4.2、9.1 + `a:2.1` 关机、`a:3.1` 播放、`a:3.2` 暂停、`a:7.1` 关机选项
- 注意：spec 有 2 个 "turn-off" action（siid 2 的 Turn Off / siid 7 的 turn-off 关机选项），区分 `id`。

### 3.8 扫地机 1 `xiaomi.vacuum.c103`（did 1058968818，192.168.1.11）

**控制路径**：**cloud-only** —— localip 192.168.1.11 不在本网段，本地 miIO 扫描未发现；仅云端在线（本面板暂无云通道）。
- 可写（部分）：2.4 mode（0=扫地,1=扫拖,2=拖地,3=先扫后拖）、2.11 suction-level（0 安静/1 标准/2 强力/3 最大）、2.8 sweep-type、2.9 on(string)、7.5 suction-state、7.6 water-state（0 低/1 中/2 高）、7.7 mop-route、7.x 一堆开关、8.x 预约、9.x 划区、10.1 remember-state
- **action（58 个）**：a:2.1 开始清扫、a:2.2 停止、a:2.3 仅扫、a:2.5 扫拖、a:3.1 开始回充、a:7.2 校准、a:10.x 地图等
- 推荐：2.4、2.11、7.5、7.6 + a:2.1 / a:2.2 / a:3.1

### 3.9 扫地机 2 云禧 `xiaomi.vacuum.c103`（did 1150142540）

**控制路径**：**none** —— 云端 isOnline=false，localip 192.168.0.100，不在本网段。spec 同 3.8（42 W / 42 R / 58 A），但当前离线、无控制通道。

### 3.10 小米手环7 NFC版 `hmpace.watch.v7nfc`（did huami.39874/AAAAC12XT88467）

**控制路径**：**none** —— BLE 设备，云端 isOnline=false，没订阅网关 BLE 广播。spec 只有设备信息（1.1–1.5 只读）+ Battery 服务 0 个属性；**无 writable、无 action**。推荐字段为空。

---

## 4. 与网页面板 4 个需求的对应关系

| 用户需求 | 矩阵里对应 |
|---|---|
| ① 加湿器在线状态（广播正常就在线） | 用 `control.onlineNote`：云端 isOnline 对 BLE 不可靠；加湿器 `online`=false 是云值，**判在线请看 BLE 广播/连接是否正常** |
| ② 阈值标签中文 | 所有属性的 `label`、enum 的 `values[].label` 已尽力翻中文（如 4.1 档位 0=关/1=1档…/5=开；空调模式 2=制冷…） |
| ③ 加湿器档位 + 喷雾大小 | 加湿器 writable `4.1 workmode`（enum 0–5）+ `4.2 level`（1–100 %），结构齐全 |
| ④ 设备详情页 | 每个设备给 `writable` / `readonly` / `actions` + `recommended`（推荐展示 id 列表）+ `displayNote` |

**建议详情页渲染**：读 `recommended` → 按 id 找到属性 → 若 id 在 `writable` 生成控件（bool→开关；enum→下拉；number→滑杆/数字输入，带 range/step/unit）；只读项显示数值；`a:` 开头的渲染成按钮（调 `action` 接口）。

---

## 5. 校验与复跑

- 生成：`node G:\Downloads\ai\mi-humid\miio\build-device-matrix.js`
- 自检：`recommended` 里每个 id 都能在 `writable` / `readonly` / `actions`（`a:` 前缀）中找到 → 0 缺失；10 台设备齐全；JSON 258 KB。
- 所有 setExample 仅示意，**没有对任何设备发过写请求**（本轮只读）。

## 6. 数据来源文件

- tokens：`mi-humid/miio/tokens.json`（10 台；token 未进入矩阵）
- spec：`humidifier/spec-raw-ac-c17-v3.json`、`humidifier/spec-raw-plug04.json`、`miio/raw/miot-spec-plug.json`、`humidifier/spec-raw-instance-js03.json`、`humidifier/spec-raw-gw-mgl03.json`、`miio/raw/miot-spec-sensorht.json`、`humidifier/spec-raw-tv-eaffh1.json`、`humidifier/spec-raw-vacuum-c103.json`、`humidifier/spec-raw-watch-v7nfc.json`
- 实测：`humidifier/plug4-identify.md`、`miio/device-identify.md`、`miio/raw/192.168.3.3-get_properties.json`、`miio/raw/192.168.3.23-get_properties.json`、`ble/secure-auth-plan.md`
