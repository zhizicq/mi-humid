# szxzh.humidifier.js03（AIVI 智能加湿器 JS03）MIoT 规范

- 取数时间：2026-12-12
- 数据来源（**实测可用，非猜测**）：
  - `https://miot-spec.org/miot-spec-v2/instance?type=urn:miot-spec-v2:device:humidifier:0000A00E:szxzh-js03:1` → 200，4189 B ← **主依据**
  - `https://home.miot-spec.com/spec/szxzh.humidifier.js03` → 200，42453 B（SSR 渲染，内嵌数据与上面**逐字段一致**，作交叉核对）
  - 兄弟型号 js01 / js01p / js02 / js13 的同接口（用于判断"哪些字段是这家厂商的通用写法"）
- 原始 JSON：`spec-raw-instance-js03.json`、`spec-raw-instance-szxzh-js{01,01p,02,13}.json`、`spec-raw-instances-all.json`（全量 48572 条）、`spec-raw-home-page.html`

> 站点形态：`miot-spec.org` 的 `/instance?type=` 是**结构化 JSON，首选**；`/spec/service`、`/spec/property`、`instance?type=<service>` 均 404；`home.miot-spec.com` 的 `/api/v1/spec` 404，只有 SPA 页面（但它是 SSR，HTML 里带完整数据）。`instances?status=all` 只返回 `type/status`，**不含 services**，不能替代 instance 接口。

---

## 一、服务表（js03 只有 3 个服务，没有标准 `humidifier` 服务）

| siid | type（完整 urn） | description | comment | properties | actions | events |
|---|---|---|---|---|---|---|
| 1 | `urn:miot-spec-v2:service:device-information:00007801:szxzh-js03:1` | Device Information | 设备信息 | 5 | **0** | 0 |
| 3 | `urn:miot-spec-v2:service:environment:0000780A:szxzh-js03:1` | Environment | 环境参数 | **0（！）** | **0** | 0 |
| 4 | `urn:szxzh-spec:service:functions:00007801:szxzh-js03:1` | functions | 功能 | 10 | **0** | 0 |

两个要点：

1. **`siid=4` 是厂商私有命名空间 `urn:szxzh-spec`**（不是 `urn:miot-spec-v2`），服务名 `functions`（js01 写成 `funtions`，拼写错误，说明是厂商手填）。
2. **`siid=3` Environment 在这份规范里是空的**——没有相对湿度、没有温度属性。对照兄弟型号 js01，它的 siid=3 里有 `3.1008 relative-humidity`（gatt-access=notify）与 `3.1001 temperature`（notify）。**⇒ js03 的规范没有声明任何"读湿度"的属性通道。**（真机上若还能读到湿度，说明固件行为超出公开规范，需另找通道。）

---

## 二、属性表（全量，含 access 与 gatt-access 双通道）

字段含义（据数据结构反推）：`access` = 云/局域网通道的读/写/通知声明；`gatt-access` = **BLE(GATT) 直连**通道的访问声明；`source` = 厂商自填标记（含义未确证，见 §六）。

### siid=1 Device Information

| siid.piid | type | format | access | gatt-access | comment |
|---|---|---|---|---|---|
| 1.1 | manufacturer | string | `["read"]` | — | 企业标志 |
| 1.2 | model | string | `["read"]` | — | 产品模型 |
| 1.3 | serial-number | string | `["read"]` | — | 设备ID |
| 1.4 | firmware-revision | string | `["read"]` | — | 固件版本号 |
| 1.5 | serial-no | string | `["read","notify"]` | — | SN码 |

### siid=3 Environment
**属性 0 个**（见 §一 说明）。

### siid=4 functions（私有服务，全部 10 个属性）

| siid.piid | type | format | **access（原文）** | **gatt-access（原文）** | source | 取值 | unit | comment |
|---|---|---|---|---|---|---|---|---|
| **4.1** | **workmode** | uint8 | **`[]`（空）** | **`["read","write","notify"]`** | 3 | `0=Off,1=L1,2=L2,3=L3,4=L4,5=On` | — | 工作模式 |
| 4.2 | level | uint8 | `[]` | `["read","write","notify"]` | 3 | range `[1,100,1]` | percentage | 喷雾大小 |
| 4.3 | dis-humidity | uint8 | `[]` | `["read","write","notify"]` | 3 | range `[0,100,1]` | percentage | 目标湿度 |
| 4.4 | light | uint8 | `[]` | `["read","write","notify"]` | 3 | `0=Off,1=On` | — | 氛围灯 |
| 4.5 | auto-power-on | uint16 | `[]` | `["read","write","notify"]` | 3 | range `[1,65535,1]` | — | 定时工作 |
| 4.6 | repeat | uint8 | `[]` | `["read","write","notify"]` | 3 | range `[0,255,1]` | — | 重复 |
| 4.7 | unixtime | uint32 | `[]` | **`["write"]`（只写）** | 3 | range `[1,4294967295,1]` | seconds | 标准时间 |
| 4.8 | battery-level | uint8 | `[]` | **`["notify"]`（只通知）** | 3 | range `[0,100,1]` | percentage | 电量 |
| 4.9 | charging-status | uint8 | `[]` | **`["notify"]`（只通知）** | 3 | `0=Not Charging,1=Charging,2=Full Charged` | — | 充电状态 |
| 4.10 | display-rh | uint8 | `[]` | `["read","write","notify"]` | 3 | range `[0,255,1]` | — | 显示开关及过湿保护 |

### 所有 `access` 含 `write` 的属性

**一个都没有。** 全部 15 个属性的 `access` 都是 `[]`（siid=4）或只读/只通知（siid=1）。
**但这不代表不能写** —— 见 §三 的关键澄清。

### 所有 `gatt-access` 含 `write` 的属性（真·BLE 可写清单）

| 可写 | 只读/只通知 |
|---|---|
| **4.1 workmode** | 4.7 unixtime（只写） |
| 4.2 level | 4.8 battery-level（只 notify） |
| 4.3 dis-humidity | 4.9 charging-status（只 notify） |
| 4.4 light | 1.x（只 read） |
| 4.5 auto-power-on | — |
| 4.6 repeat | — |
| 4.10 display-rh | — |

---

## 三、关键澄清：`access: []` ≠ 不可写

这是本次取数最重要的发现，也是"为什么我们在真机上敢写 4.1"的规范依据。

1. **`access` 为空是这家厂商私有服务的通用写法，不是 js03 的异常。** 对照四个兄弟型号，`siid=4` 下**每一个**属性的 `access` 都是 `[]`，包括 js13 里那个明显是主控的 `2.2 mode`。可见 `access` 是给云/插件通道用的，厂商没填。
2. **BLE 直连的权限单独写在 `gatt-access` 里，而且逐属性区分**：`4.7` 只 `write`、`4.8/4.9` 只 `notify`、其余 `read+write+notify`。这种**按属性差异化**的取值不可能是一键填充的默认值 ⇒ 它是有意声明的真实权限。
3. **结论：`4.1 workmode` 通过 BLE 是明确可写的**（`gatt-access=["read","write","notify"]`），规范层面**没有**"4.1 不可写"这条解释。

---

## 四、四个必答问题的结论

### ① `4.1` 是否可写？

- `access` 原文：**`[]`（空数组，云通道未声明）**
- `gatt-access` 原文：**`["read","write","notify"]`**
- **判定：BLE 直连可写。** 规范没有禁止写 4.1 的任何依据。

### ② `5` 在 value-list 里是什么？

`value-list` 原文逐条：

| value | description | comment |
|---|---|---|
| 0 | **Off** | Off |
| 1 | L1 | L1 |
| 2 | L2 | L2 |
| 3 | L3 | L3 |
| 4 | L4 | L4 |
| **5** | **On** | **On** |

**`5 = "On"`，`0 = "Off"`。** 所以写 5 就是"开"，写 0 就是"关"——**我们之前的值选择在语义上是正确的**。
（注意：1~4 是 L1~L4 四档雾量，5 是"On"但没标档位，说明 5 可能是"恢复上次档位/自动档"的语义。`[推测]`）

### ③ 有没有独立电源属性？

**没有。** 全部 15 个属性里没有任何 `on` / `power` / `switch` / `enable` 类属性，也没有第二处可表达开关的字段。
**开/关唯一的表达方式就是 `4.1 = 0 / 非0`。** 我们的方向没错，不存在"应该写别的电源字段"这种情况。

（容易误认的三个属性已排除：`4.4 light` 是氛围灯、`4.9 charging-status` 是充电状态且只 notify、`4.5 auto-power-on` 名字里带 power 但 comment 是**定时工作**，是定时器不是电源。）

### ④ 开关是不是其实是 action？

**不是。** 三个服务的 `actions` 全部为 **0 个**（`actions: []`）。**该型号没有任何 action**，`invoke` 这条路不存在。
（对照：兄弟型号 js01/js01p/js02/js13 也是 actions=0。全系列都是纯 property 读写模型。）

---

## 五、`4.5 / 4.6 / 4.10 / 4.2` 到底是什么（真机值解释）

| 真机读到的值 | 属性 | 规范给出的含义 | 对具体数值的解释 |
|---|---|---|---|
| **4.2 = 100** | level（喷雾大小） | uint8，range `[1,100]`，unit=percentage | **雾量 100%（满档）**。合理，直接对应 |
| **4.5 = 65535** | auto-power-on（定时工作） | uint16，range `[1,65535]`，无 unit | 定时器字段。`65535 = 0xFFFF` 是典型"**未设置/无穷大/无定时**"哨兵值。`[推测]` 建议解读为「未设定定时」 |
| **4.6 = 127** | repeat（重复） | uint8，range `[0,255]`，无 unit | `127 = 0b1111111`（低 7 位全 1）→ 极可能是**"周一到周日每天重复"的 7 位 bitmask**。`[推测]` |
| **4.10 = 80** | display-rh（显示开关及过湿保护） | uint8，range `[0,255]`，无 unit | comment 说"显示开关**及**过湿保护"，一个字节同时装两个语义。`80` 单独看最像**过湿保护阈值 80%**（显示位为 0 或另有位段）。`[推测]` |

> 这四个值**都不是开关状态**，读它们来判断"开没开"是错的。判断开关只能看 `4.1`。

---

## 六、`access`/`gatt-access`/`source` 的语义置信度

| 字段 | 我的解读 | 置信度 | 依据 |
|---|---|---|---|
| `gatt-access` | GATT(BLE) 通道的读/写/通知权限 | **高** | 逐属性差异化取值（4.7 只写、4.8/4.9 只通知）；js13 的 `2.2 mode`（主控开关）也是 read+write+notify |
| `access` | 云/局域网(v2 标准) 通道权限；空 = 厂商未声明 | **高** | 私有服务全部为空，标准服务（siid=1）正常填 `["read"]` |
| `source: 3` | 未确证。可能是"取值来源服务 siid=3"，也可能是通道标记 | **未确证** | 全部私有属性都是 3，包括 siid=1 里的 `1.5` 也是 `src=-`；无法从数据反推 |

官方 schema 文档（`MiEcosystem/miot-spec-doc` 的《小米IOT设备规范v2.md》）**正文是跳转桩**（275 字节，只有一条 iot.mi.com 链接），所以以上语义是从数据结构与跨型号对照反推的，不是抄文档。**这一点必须诚实标注。**

---

## 七、跨型号对照（为什么不能照抄别家的值）

| 型号 | 湿度属性 | 开关属性 | 开关取值 |
|---|---|---|---|
| **js03** | **无**（siid=3 空） | `4.1 workmode` | 0=Off … 4=L4, **5=On** |
| js01 | 有：`3.1008` 相对湿度、`3.1001` 温度（notify） | `4.1 workmode` | 0=Off … 4=L4, **5=On** |
| js01p | 无 | `4.1 workmode` | 同上 |
| js02 | 无 | `4.1 workmode` | 同上 |
| js13 | 无 | **`2.2 mode`**（标准 Humidifier 服务） | 0=Off, 1=L1, 2=L2, 3=L3, **4=On**（只有 0~4！） |

**js13 的 On 是 4，js03 的 On 是 5** —— 同一厂商的不同型号，取值映射都不一样。**任何"从别的型号抄来的"取值都不可信，必须按本型号的 value-list 走。**

---

## 八、对「写 4.1 回了 ack 但状态不变」的分析（给后端排查用）

规范已经排除了三种解释（不可写 / 5 非法 / 开关是 action），剩下最可能的两个方向：

1. **看到的 `00 00 01 00` 大概率是传输层 ack，不是业务层结果。**
   在我们已经复现的 BLE 数据通道里，`00 00 01 00` = `RCV_OK`，语义是「这一包我收到了」。而 MIoT-spec 的 set-property 的**业务结果**应当是一条带 `siid/piid/code` 的响应（`code=0` 才算成功，非 0 是错误码）。
   ⇒ **排查动作**：把「写 4.1 之后设备回的全部通知」按字节打出来，看有没有 `[4,1,code]` 这样的三元组；只有 `00000100` 而没有业务 code，说明命令根本没进业务层（通道/帧格式错），而不是被拒绝。

2. **设备的定时/时间前置条件未满足。**
   `4.7 unixtime` 是**唯一 write-only** 的属性（`gatt-access=["write"]`），说明固件期望 App 主动下发时间；`4.5 auto-power-on` + `4.6 repeat` 说明这台机器的开关逻辑与定时强耦合。
   ⇒ **可试顺序**（成本低、可逆）：先写 `4.7` 当前 Unix 时间 → 再写 `4.1=5` → 立刻读 `4.1` 核对。`[推测]`
   注意：这条只是"值得一试"，规范里**没有**"必须先同步时间"的明文约束。

> 另：`4.1` 的 5 = "On" 但 1~4 是 L1~L4，说明 5 很可能是"开机并恢复上次档位"。如果写 5 之后 `4.1` 回读变成 1~4 中的某个值，那是**正常行为**（不是失败），判断开关应该用「≠0」而不是「==5」。

---

## 九、插件信息

规范 JSON 里**没有** `plugin` / `miot-plugin` / RN 包名字段（instance 接口只回 `type/description/services`）。
`home.miot-spec.com` 的 SSR 页面里也没有插件 id（只有 i18n 词条、版本列表 `versions=[{version:1}]`、`defaultOpenServiceIid: 3`）。
⇒ **未查到插件 id。** 若需要，得从米家 App 的设备缓存（`/data/data/com.xiaomi.smarthome/...`）或云 `pluginId` 字段取，不属于本次只读网页的取数范围。

---

## 十、复核方式

```powershell
# 主依据（结构化 JSON，4KB）
curl.exe -sS "https://miot-spec.org/miot-spec-v2/instance?type=urn:miot-spec-v2:device:humidifier:0000A00E:szxzh-js03:1"
# 交叉核对（SSR 页面，含同样数据 + i18n）
curl.exe -sS "https://home.miot-spec.com/spec/szxzh.humidifier.js03"
```

原始文件都在 `G:\Downloads\ai\mi-humid\humidifier\`：
`spec-raw-instance-js03.json`（主）、`spec-raw-instance-szxzh-js01.json`、`-js01p`、`-js02`、`-js13`（对照）、`spec-raw-instances-all.json`（全量 48572 条，6.8 MB）、`spec-raw-home-page.html`。
