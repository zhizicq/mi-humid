# ble/secure —— mijia_ble_secure（Mi Service 2.x）Node 实现

把 **密码学 + 握手状态机 + 业务编解码** 放在 Node（`crypto.hkdfSync` / `createHmac` / `aes-128-ccm` 都是内置），
**传输留在 C#**（`GattTool.exe bridge`），中间用 stdio 行协议。零第三方依赖。

> 事实来源：`ble/capture/btsnoop_hci_2.log`（2660 条记录 / datalink=1002）逐帧解密 +
> `ble/secure-auth-plan.md`（miauth 复刻）+ ble-probe 的现场结果（22:09:28 `21 00 00 00` 登录成功）。
> **凡本文标「实测」的都能在抓包里复现；标「未证」的别当结论用。**

---

## 0. 一页结论

| 项 | 结论 | 依据 |
|---|---|---|
| 握手 19 步状态机 | **已实现**，mock 下能走完 19 步（含 ct 与 `21 00 00 00`） | `test/auth.test.js` |
| 密钥派生 | `salt = our16 ‖ dev16`，`HKDF-SHA256(token, salt, "mible-login-info", 64)` → devKey/appKey/devIv(4)/appIv(4) | 抓包 remoteInfo 逐字节吻合 ✅ |
| token 预言机 | `HMAC(devKey, saltInv) == 设备 32B`，**纯本地、零业务写** | 抓包 + 现场双证 ✅ |
| 业务层外层封装 | 设备→主机 `00 00 02 00 <ccmCtr LE2> <ct‖tag4>`；主机→设备 `01 00 <ccmCtr LE2> <ct‖tag4>` | 抓包 158 帧设备通知 + 3 帧主机写全部解密成功 ✅ |
| 业务层加密 | **AES-128-CCM(tag=4)**，`nonce = iv(4) ‖ 00 00 00 00 ‖ counter(4, LE)`，AAD 空 | 逐帧 tag 校验通过 ✅ |
| 明文结构 | `opcode LE2 ┃ counter LE2 ┃ flag ┃ count ┃ TLV{siid,piid,flag,len,type,value} ×count` | 8 个属性（4.1/4.2/4.4/4.5/4.6/4.8/4.9/4.10）全部解出 ✅ |
| **`55 AB | size | it | ct | crc16`** | **本设备不用这套**（那是 UART 版封装）。解密后明文直接是上面的 TLV，没有 `55 AB` | 见 §4「更正」 |
| 我方 ct = `HMAC(appKey, salt)` | 现场能登录成功；但**官方 App 发出的 32B 与这个公式不相等** → 设备对 ct 不严格校验（或校验分支不同） | 见 §5「未决」 |

命令：

```bat
cd G:\Downloads\ai\mi-humid\ble\secure
node --test "test/*.test.js"        :: 60 个用例
node secure-ctl.js read 4.1,4.8     :: 需要 GattTool 可用 + token（**只在安排的窗口跑**）
```

---

## 1. 文件清单

| 文件 | 作用 |
|---|---|
| `auth.js` | 19 步握手状态机 `runAuth()`、`deriveKeys()`、`verifyToken()`（token 预言机）；错误对象带 `step`/`stepName`/`expect`/`got`/`frames` |
| `codec.js` | 业务帧编解码：`encodeProperty()`、`parsePlain()`、`splitOuter()`/`buildOuter()`、`ccmEncrypt/Decrypt`、`decodeNotify()`、`createSession()` |
| `business.js` | 登录后的业务通道：订阅 0x0022/0x0025、轮询 0x0024、写 0x0021、方向判定、双计数器 |
| `transport-stdio.js` | `GattTool.exe bridge <MAC>` 的行协议传输（`READY` / `N <h> <hex>` / `OK W <h>` / `ERR`） |
| `secure-ctl.js` | 命令行：`read [props]` / `toggle 0\|5`，stdout 只出机器行，中文全走 stderr |
| `token.js` | token 读取（env `MI_TOKEN_BLE` → `miio/tokens.json`），**不打印** |
| `test/*.test.js` | 60 个用例（认证/编解码/传输/业务/抓包回放），全部离线 |

---

## 2. 19 步（步骤号 = 抓包序号；0 = CCCD 订阅，bridge 已代做 0x0016/0x0019）

| # | 方向 | handle | 内容 | 说明 |
|---|---|---|---|---|
| 1 | W | 0x0015 | `A4` | GREETING（官方文档没写，实测必需） |
| 2 | R | 0x0018 | `00 00 04 00 06 F2` | 版本/能力 |
| 3 | W | 0x0018 | `00 00 05 00 06 F2` | 应答（tag 05） |
| 4 | R | 0x0018 | `00 00 04 01` + F2×242 | 242B 占位区 |
| 5 | W | 0x0018 | `00 00 05 01` + F2×242 | 原样回显（长度必须一致） |
| 6 | W | 0x0015 | `24 00 00 00` | CMD_LOGIN |
| 7 | W | 0x0018 | `00 00 00 0B 01 00` | 声明要发 0x0B |
| 8 | R | 0x0018 | `00 00 01 01` | RCV_RDY（**死活判据**） |
| 9 | W | 0x0018 | `01 00` + our16 | 我方随机 |
| 10 | R | 0x0018 | `00 00 01 00` | RCV_OK |
| 11 | R | 0x0018 | `00 00 02 0D` + dev16 | 设备随机 |
| 12 | W | 0x0018 | `00 00 03 00` | poll |
| 13 | R | 0x0018 | `00 00 02 0C` + 32B | remoteInfo（**在这里验 token**） |
| 14 | W | 0x0018 | `00 00 03 00` | poll |
| 15 | W | 0x0018 | `00 00 00 0A 01 00` | 声明下一轮 |
| 16 | R | 0x0018 | `00 00 01 01` | RCV_RDY |
| 17 | W | 0x0018 | `01 00 04 F2` + 32B | 我方 ct |
| 18 | R | 0x0018 | `00 00 01 00` | RCV_OK |
| 19 | R | **0x0015** | `21 00 00 00` | 登录成功（**注意在 0x0010 通道**；失败是 `23 00 00 00`） |

`runAuth()` 在第 13 步本地校验 remoteInfo，**不通过就直接抛 `BLE_TOKEN_MISMATCH`，绝不会继续发 ct**
（发错 ct 可能污染设备状态，这条是硬规则）。

---

## 3. 业务层（登录之后）

通道（抓包实测）：

| 用途 | handle | 帧 |
|---|---|---|
| 主机写属性 | **0x0021**（特征 0x001a 的 value） | `01 00 <ccmCtr LE2> <ct‖tag4>` |
| 轮询 | **0x0024**（特征 0x001b 的 value） | 写 `00 00 03 00` |
| 设备属性通知 | **0x0024** | `00 00 02 00 <ccmCtr LE2> <ct‖tag4>` |
| CCCD | 0x0022 / 0x0025 | bridge 只订阅认证那两条，这两条要自己写 `01 00` |

**两个计数器不是一回事**（抓包实证：外层 0/1/2 对应明文 2/3/4）：

- `ccmCounter`：外层头里那个，进 nonce，收发各自从 0 起；
- `plainCounter`：明文第 2-3 字节，应用层序号。

明文（`parsePlain`）：

```
opcode LE2 ┃ counter LE2 ┃ flag(1) ┃ count(1) ┃ TLV × count
TLV = siid(1) ┃ piid(1) ┃ flag(1) ┃ len(1) ┃ type(1) ┃ value(len, LE)
type: 0x10 uint8 / 0x30 uint16 / 0x50 uint32（0x20/0x40/0x60 为对称推断，抓包未出现）
opcode: 0x2037 设备属性上报 / 0x200c 主机写 uint8 / 0x200f 主机写 uint32(unixtime) / 0x200b 未定（形状对不上时 complete=false）
```

`--diag`/`read` 需要的属性映射：`4.1 workmode`(0=Off,1..4=L1..L4,5=On)、`4.2 level`、`4.3 dis-humidity`、`4.4 light`、`4.5 auto-power-on`、`4.6 repeat`、`4.7 unixtime`、`4.8 battery-level`、`4.9 charging-status`、`4.10 display-rh`。

---

## 4. 更正：`55 AB` 不在本设备的业务明文里

任务书写的 `55 AB | size | it | ct | crc16` 是 **UART 版（Nordic UART）封装**，本设备没有 Nordic UART 服务。
实测解密出来是：

```
设备 0x0024 seq=3 明文：
37 20 03 00 04 08 | 04 01 00 01 10 03 | 04 02 00 01 10 64 | ...   ← 没有 55 AB
主机 0x0021 seq=2 明文：
0c 20 04 00 00 01 | 04 01 00 01 10 05                              ← 没有 55 AB
```

所以**解密顺序**是：外层 `00 00 02 00 …` → AES-CCM → TLV。
把 `55 AB` 当成外层魔数会直接解不出（`splitOuter` 对 `55 AB` 开头会抛 `BLE_BAD_FRAME`，用例钉住了）。

## 5. 我方 32B ct：公式已定，设备**确实校验**（t24 更正）

- 正确公式：`ct = HMAC-SHA256(appKey, salt)`，**32B；帧 = `01 00` + 32B = 34 字节**。
- 抓包里那串 `01 00 04 F2 CB 80 …` 的 `04 F2` **不是前缀，而是 HMAC 的头两个字节**。
  用云端 token 离线复算：`HMAC(appKey, salt) = 04F2CB80…2359BBE`，与抓包 32 字节**逐字节相同**。
- 现场（22:22:31 与 22:23:10 两次）用 34B 帧发出去，设备都回 **`21 00 00 00` 登录成功**。
- ⚠ **更正 t21 的旧结论**：曾经写成「设备不严格校验 ct」——错了。发 36B（`01 00 04 F2` + 32B）时设备回
  **`23 00 00 00`（登录失败）**，说明它**是校验的**，长度/内容任一不对就拒。
- 复现向量：`test/capture-vector.test.js` 里有断言 `HMAC(appKey, salt) === 04F2CB80…`（有 token 时自动跑）。

---

## 6. 机器行契约（`secure-ctl.js` ↔ `ble-ctl.ps1` ↔ `lib/ble-cli.js`）

stdout **只出机器行**（纯 ASCII），中文全走 stderr；退出码：`0` 成功 / `3` 未就绪 / `5` 写入未被确认 / `64` 参数错。

```
read 成功 :  PROP 4.1=5
             PROP 4.8=88
             READ_DONE n=2
toggle    :  TOGGLE_REQUEST workmode=5
             RESULT ok=1 target=5 observed=5 verified=readback
失败      :  STATUS NOT_READY reason=auth_handshake_unavailable     (exit 3)
             STATUS BAD_ARGS expected=0|5 got=3                     (exit 64)
             RESULT ok=0 target=5 observed=null verified=none        (exit 5)
```

`read` 只输出**被请求的属性**（设备可能顺带报别的，多打会让上层解析变松）；
`4.x` 以外的属性名直接 `STATUS BAD_PROPERTY` + exit 64，不会瞎发。

---

## 7. 真实 token 校验需要什么（预言机）

一次就够，**不发任何业务写**：

| 需要 | 从哪来 |
|---|---|
| `token` | `MI_TOKEN_BLE` 或 `miio/tokens.json`（本仓不打印） |
| `ourRandom` 16B | 我方第 9 步发的 `01 00 <16B>` |
| `deviceRandom` 16B | 设备第 11 步 `00 00 02 0D` 后 16B |
| `remoteInfo` 32B | 设备第 13 步 `00 00 02 0C` 后 32B |

```js
const { verifyToken } = require('./auth.js');
verifyToken({ token, ourRandom, deviceRandom, remoteInfo32 }); // → {ok:true, reason:'remoteInfo 吻合：token 正确'}
```

抓包里那组（已与云端 token 对上）：`our=522abe…4600`、`dev=780163…ba6d`、`remoteInfo=b83570…28b9` ——
`test/capture-vector.test.js` 在检测到 token 时会自动跑这条断言，没有 token 就 skip。

---

## 7.5 现场实测记录（真机，2026-12-11 22:17–22:23）

| 时刻 | 动作 | 结果 |
|---|---|---|
| 22:17:14–22:17:35 | `ble-ctl.ps1 scan 20` | exit 0；`FF:FF:7B:02:1C:F2` RSSI avg −50.5；verdict PC-BLE-DIRECT-OK |
| 22:17:5x | `read` | exit 3，卡第 2 步（版本帧）→ 根因：bridge 的 `N` 行是带空格字节写法，解析没认 |
| 22:18:4x | `read` | exit 3，卡第 4 步（F2 块）→ 根因：块长度不等于 246 |
| 22:19:26–27 | `read` | 走到第 19 步，设备回 **`23 00 00 00`** → 根因：`01 00 04 F2` 多写了 2 字节 |
| 22:22:31 / 22:23:10 | `read` | **登录成功 `21 00 00 00`** ✅；随后 `ERR write unknown_handle 0022 / 0024` → **bridge 只映射了 0x0015/0x0018** |

**未发出任何业务写帧**（0x0021 零字节），设备状态未被改动。
下一步要 ble-probe 把 `0x0021/0x0022/0x0024/0x0025` 加进 bridge 的 handle 映射（建议按 声明+1=value、声明+2=CCCD 自动推导）。

## 7.6 现场踩到的两个工具坑（都已修 + 回归）

1. **bridge 的 `N` 行是带空格字节**：`N 0018 00 00 04 00 06 F2`（不是紧凑 hex）。按紧凑 hex 写正则会把已到达的通知整条丢掉 —— 表现为"设备不回版本帧"，其实是解析丢弃。
2. **242B 占位块长度不固定**：bridge 可能按 MTU 分片/合并，只能按 `00 00 04 01` 前缀认，回显时**原样保留长度**（不要重算 246）。

## 8. 硬约束（照做）

1. **不抢 BLE 链路**：同一时刻只能一个 central。`secure-ctl.js` 只在 ble-probe / 队长安排的窗口跑；本仓单测全部走 mock。
2. **不硬编码 token**：`token.js` 只从 env / `tokens.json` 读，任何日志都不打 token 与密钥（`auth.mask()` 只留前 4 字节）。
3. **不改 controller 语义层**：`controller.js` / `humidifier.js` 的 `readState()/setPower()` 已定，BLE 只通过
   `ble-ctl.ps1` 的退出码 + 机器行交互（`lib/ble-cli.js` 解析约定不变）。
4. **第 13 步校验不过就不发 ct**（宁可失败也不污染设备）。

---

## 9. 自证能力检查清单（每次改传输层 / 协议层必过）

同一天里连续踩了三次**同一个坑**：功能可能是对的，但**证明不了它对**。三条都要写下来，因为它们长得很不一样、本质却一样。

| # | 事故 | 表面现象 | 真实原因 |
|---|---|---|---|
| 1 | `BRIDGE:tx` 补丁"加了"却没生效 | 流水里只有 RX，无法证明上行帧发出 | 改完没验证（`log('tx'` 计数 0），也没写让失败可见的用例 |
| 2 | 把 `CmdBridgeV1` 当真实现 | 误判「bridge 写路径只认 0x0015/0x0018」，白扔一轮窗口 | 只读第一处命中，**没 grep 调用点**确认函数是活的 |
| 3 | stdout 分发顺序吞掉 `OK W` / `ERR` | `OK W` 计数 0，被误读成"帧没发出去" | 四类行都在 `log()` **之前 `return`**：写对了但记不下 |
| 4 | 加「双写」时整块替换写逻辑，把「声明」整段吞掉（真机上因此零 ack） | 94 个用例全绿，现场才发现 | **整块替换式补丁**没 diff 被替换区段；mock 只"回答"协议步骤、不"要求"协议步骤 |

共同点：**「改完看着没问题」≠「能证明它对」。**

### 每次改传输层 / 协议层，逐条过这三问

1. **留痕齐吗？** 关键收发是否都有记录 —— 上行 `tx`、下行 `rx`、桥回执 `OK W` / `ERR`、以及进程级 `READY` / `FATAL`。任一缺失，现场就无法判定「没发生」和「没记录」。
2. **引用的是活代码吗？** 你引用/修改的函数，是否 `grep` 过调用点（`case "..."` / 调用处）确认它真的被分派到？同名或近名函数共存时，只读第一处命中必然误判。
3. **失败看得见吗？** 改完是否跑过一个**故意让它失败**的用例，确认失败会被打印/断言到？只会绿的用例不构成证据。
4. **整块替换后 diff 了吗？** 凡是"替换一整段逻辑"的补丁，改完 `diff` 被替换区段，确认**原有步骤一条没少**；并让 mock/测试**要求**协议步骤（不声明就拒），而不是有问必答。

### 已经落地的守卫（别再退化）

| 守卫 | 位置 |
|---|---|
| 上行帧必须进流水：`assert.ok(lines.includes('tx W 0021 …'))` | `test/transport.test.js` |
| 桥回执必须进流水：`assert.ok(lines.includes('stdout OK W 0021'))` | `test/transport.test.js` |
| 桥 `N` 行带空格字节也要解析：`N 0018 00 00 04 00 06 F2` | `test/transport.test.js` |
| 字节预算：`6 + Σ(5+len) == 明文长度`，且错位一字节必须判不完整 | `test/codec.test.js` |
| 写前快照不得当写后回读（drain 生效） | `test/business.test.js` |
| `ack=1 + observed=null` 是「没拿到新读数」，不是「写失败」 | `test/business.test.js`（三态用例） |

### 两个容易混的语义（已固化在 `RESULT` 行）

- **STALE 只能用整段明文 hash 判**：抓包证明明文 counter 会变小（474 → 3），不是单调计数器，把 counter 放进 key 会把"内容相同"误判成"新读数"。
- **写失败的唯一判据是缺 ack**：`ack=1` 表示设备受理了这次写；此时 `observed=null` 只说明设备没给出新读数（可能在重发缓存），**不能**推断写入失败。

---

## 10. 官方对齐证据（逐字节，2026-12-11）

来源：`ble/capture/btsnoop_hci_9.log`（米家自己与设备的会话，22:44:08 那段）。
脚本：`node compare-real-frame.js --log ../capture/btsnoop_hci_9.log --index 0 --our <16B> --dev <16B>`。

真实帧（米家发的业务写，23B）：
```
01 00 00 00 | 3C 8C 97 40 2A 15 22 93 2E DF 71 BF 51 1A 45 28 B7 3F A9
└ 4B 头    └────────────── 19B = 15B 明文 + 4B tag ──────────────┘
```
解出明文：`0f 20 02 00 00 01 | 04 07 00 04 50 3A 0C 1C 6B` → `4.7 unixtime = 1797000250`（U32）。

**我们的编码器重建结果与真实帧逐字节相同**（`compare-real-frame.js` 输出「✔ 完全一致」）。
这意味着这五层全部对齐官方：

| 层 | 对齐依据 |
|---|---|
| 密钥派生 | `remoteInfo = HMAC(devKey, saltInv)` 与设备返回的 32B 逐字节相同 |
| 我方确认 ct | `HMAC(appKey, salt)` 与该会话 `01 00`+32B 逐字节相同 |
| CCM 参数 | AES-128-CCM / tag=4 / AAD 空；with/without 任一错都解不出 |
| nonce 构造 | `iv(4) ‖ 00000000 ‖ counter(4, LE)`，counter 取帧头 |
| 帧头 + TLV | `01 00 \| ccmCtr(2)` + `[len][0x20][ctr][flag][count]` + `04 piid 00 len type value` |

固化成回归（不需设备、有 token 即跑）：
- `encodeProperty(7, 0x6b1c0c3a, {counter:2}) === 0f200200000104070004503a0c1c6b`
- 重新加密 + 4B 头 `=== 010000003c8c97…b73fa9`（真实 23B 帧）

### 真实流量里另外两条时序事实（都已实现）
1. **`W 0024 00 00 03 00` 是「收到推送后的 ack」**，不是轮询请求 —— 设备自己 1 Hz 推送（seq 1…112，520 秒零轮询）；
2. **业务写连发两遍**（间隔约 14 ms），设备只回一个 `00 00 01 00`。

---

## 7.7 工具真相：MIUI 上 `uiautomator dump <file>` 必崩，只能走 `exec-out /dev/tty`

真机（小米 M2007J22C / MIUI）实测：
```
adb shell uiautomator dump /data/local/tmp/ui.xml
→ java.io.FileNotFoundException: /data/system/theme_config/theme_compatibility.xml: open failed: ENOENT
→ 退出码 -1，文件根本没生成
```
换成 `exec-out` 就能拿到 XML（前面夹一段同样的异常栈）：
```
adb exec-out uiautomator dump /dev/tty
→ java.io.FileNotFoundException: ...（噪声）
→ <?xml version='1.0' ...?><hierarchy ...>…</hierarchy>
```
所以 `lib/ui-adb.js` 的 `extractXml(raw)` 负责「从混杂输出里抠 XML」（`indexOf("<?xml")` → `lastIndexOf("</hierarchy>")`），
并有回归：`test/humidifier-ui.test.js` 里 fake adb **故意先吐异常栈再吐 XML**，断言仍能解析出 power 行。

> 教训同 §9：**工具的"标准用法"在特定 ROM 上会整条失效**，报错要能指向"是工具挂了"而不是"页面没渲染"。

## 7.8 纪律：**错误码的精度决定排查方向的正确性**

真机上同一个"登录失败"有三种完全不同的成因，必须**分别建模**：

| 设备回码 | 真实含义 | 错误码 | 正确处置 |
|---|---|---|---|
| `21 00 00 00` | 成功 | — | 继续 |
| `23 00 00 00` | 我方 32B ct 校验失败 | `BLE_LOGIN_REJECTED` | 查 token / HKDF / salt 顺序 |
| `E0 00 00 00` | **设备拒绝该会话（绑定异常态）** | `BLE_LOGIN_REFUSED_E0` | **去米家删除绑定 / 重配网**，不是等冷却 |
| 无回帧 | 链路 / 冷却 | `BLE_AUTH_TIMEOUT` | 拉长间隔，或一次连接跑完所有步骤 |

5. **新增的检查点必须能被验证真的执行了**：本次 `preflightProbe` 看似在预检，实际因为 transport 没有 `probe()` 而**直接 return（空转）**，导致"没广播"和"连不上"混在同一个 `READY_TIMEOUT` 里，白排查数轮。修法：**用 `probes>0` 之类的断言证明它跑了**，而不是"代码里写了"。

反例代价：`E0` 曾落到"等超时" → 报成 `auth_handshake_unavailable`（链路不稳），于是我们一路把冷却从 30 秒加到 **5 分钟硬静默**，仍然复现 —— **方向从一开始就错了**。

同类：`STATUS NOT_READY reason=` 必须能区分 `login_refused_e0` / `login_rejected_ct` / `auth_handshake_unavailable` 三态。


---

## 11. 传输层切换：网关 btproxy（`MI_BLE_BRIDGE=gw3`）

除了 Windows 本机 GattTool.exe（默认），transport-stdio 还可以用**小米多模网关上的 ESPHome btproxy**
（TCP 6053，BLE 由网关代理；RSSI 从 -85 → 约 -44）：

```powershell
$env:MI_BLE_BRIDGE='gw3'        # 让 transport-stdio 用 node ble/secure/gw3-bridge.js 代替 GattTool.exe
$env:GW3_HOST='192.168.3.34'    # 网关 IP（默认就是这个）
$env:GW3_SCAN_SEC='2'           # 建链前扫广播取 address_type（0=不扫）
node secure-ctl.js plan "records" --timeout 15000
```

- 行协议与 GattTool **完全一致**（`W/R/QUIT` → `READY / OK W / OK R / N / ERR`），所以 `auth/codec/session/ops` **一行不改**；
- `ble/secure/gw3-bridge.js` 是入口 shim，实现 + 单测在 `ble/gw3-bridge/`（详见其 README）；
- handle 由 **GATT 服务发现**得到（按 `short_uuid` 映射，不假设 0x0015 等）；旧固件没有 `short_uuid` 时用 `uuid[high,low]` 反推；
- 失败分级：`FATAL connect` → `BLE_CONNECT_TIMEOUT`；`FATAL services` → `BLE_SERVICE_DISCOVERY_TIMEOUT`；`FATAL auth` → `BLE_AUTH_TIMEOUT`；
- 子进程在 READY 前退出会**立刻**拒绝 `ready`（不用等满 15s 超时）；
- 兼容入口：`MI_BLE_BRIDGE_CMD="node xxx.js"` 可换任意同协议 bridge；`MI_BLE_READY_TIMEOUT_MS` 调 READY 超时。
