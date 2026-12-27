# 真机验收记录（ble/secure）

窗口由队长调度；同一时刻只能一个 central。**本文件只记录事实，不含 token / 密钥。**

---

## 窗口 4（2026-12-11 22:17:14 – 22:19:30）

前置（队长侧确认）：手机 `enabled: false / state: OFF`、`bluetooth_on → 0`、`smarthome` 进程数 0。

| 时刻 | 命令 | 退出码 | 结果 |
|---|---|---|---|
| 22:17:14–22:17:35 | `ble-ctl.ps1 scan 20` | 0 | `FF:FF:7B:02:1C:F2` RSSI avg **−50.5**（max −50），n=4，`VERDICT: PC-BLE-DIRECT-OK` |
| 22:17:5x | `node secure-ctl.js read 4.1,4.8,4.9 --timeout 6000` | 3 | `STATUS NOT_READY reason=auth_handshake_unavailable`；卡第 2 步「设备版本/能力帧」 |
| 22:18:4x | 同上 | 3 | 卡第 4 步「F2 占位块」；bridge 日志里该帧其实已到达 |
| 22:19:1x | 同上 `--timeout 8000` | 3 | 走到第 19 步，`21 00 00 00` 未到（超时） |
| 22:19:26–27 | 同上 `--timeout 12000` | **5** | 第 19 步收到 **`23 00 00 00`（登录失败）** → `BLE_LOGIN_REJECTED` |

三处根因（都在窗口内定位，随后离线修好）：

1. **bridge 的 `N` 行是带空格字节写法**：`N 0018 00 00 04 00 06 F2`。解析只认紧凑 hex → 整条通知被丢弃，
   表现为"设备不回版本帧"。→ `transport-stdio.js` 容忍空格 + 回归用例。
2. **242B 占位块长度不固定**（bridge 按 MTU 分片/合并）。→ 只认 `00 00 04 01` 前缀，回显原样长度。
3. **第 17 步帧多写了 `04 F2`**：正确是 `01 00` + 32B = **34B**；抓包里 `04 F2` 是 `HMAC(appKey, salt)` 的**前两字节**。
   离线复算 `HMAC(appKey, salt) = 04F2CB80…2359BBE`，与抓包 32B 逐字节相同。

> 窗口 4 未发出任何业务写帧（0x0021 零字节），**设备状态未被改动**。

---

## 窗口 5（2026-12-11 22:21:48 – 22:24:50）

| 时刻 | 命令 | 退出码 | 结果 |
|---|---|---|---|
| 22:22:12 | `read 4.1,4.8,4.9 --timeout 7000` | 3 | （进程仍带着窗口 4 的旧解析）超时 |
| 22:22:29 → 22:22:31.652 | `read 4.1,4.8,4.9 --timeout 9000` | 5 | **`RX ch0015 21 00 00 00` 登录成功** ✅；随后 `ERR write unknown_handle 0022` |
| 22:23:04 → 22:23:10.322 | 同上（`MI_BLE_SKIP_SUBSCRIBE=1`） | 5 | **再次登录成功** ✅；随后 `ERR write unknown_handle 0024` |

登录段完整帧序（两次一致，均为普通认证帧，无业务写）：

```
RX 0018 00 00 04 00 06 F2                  ← 版本/能力
RX 0018 00 00 04 01 F2 ×N                   ← F2 占位块（长度随 MTU 变）
RX 0018 00 00 01 01                         ← RCV_RDY
RX 0018 00 00 01 00                         ← RCV_OK
RX 0018 00 00 02 0D <16B>                   ← 设备随机
RX 0018 00 00 02 0C <32B>                   ← remoteInfo（本地 HMAC 校验通过）
RX 0018 00 00 01 01 → 00 00 01 00
RX 0015 21 00 00 00                         ← 登录成功
```

**阻塞点（不是密码学问题）**：`GattTool.exe bridge` 的 handle 映射只有 `0x0015` / `0x0018`，
业务通道 `0x0021/0x0022/0x0024/0x0025` 写入直接 `ERR unknown_handle`。因此 `read` 拿不到 `PROP` 行、
`toggle` 未执行 —— **没有向设备发出任何业务写帧，档位未被改动，无需复位。**

需要的改动（给 `ble/` 工具侧）：
```
0021 = 0x001a value（写属性）      0022 = 0x001a CCCD（订阅）
0024 = 0x001b value（轮询 + 收通知） 0025 = 0x001b CCCD（订阅）
```
建议从 map 结果按「声明+1 = value、声明+2 = CCCD」自动推导，别写死。

工具侧代码已把该错误翻译成可行动提示：`BLE_BRIDGE_HANDLE_MISSING`（而不是裸 `BLE_TOOL_ERR`）。

---

## 下一个窗口的脚本（每条独立超时，失败即停）

```bat
cd /d G:\Downloads\ai\mi-humid\ble\secure
:: 1) 读（≤10s）
node secure-ctl.js read 4.1,4.8,4.9 --timeout 7000
:: 2) 若 4.1 原值 != 5 才执行（≤15s）
node secure-ctl.js toggle 5 --timeout 10000
:: 3) 回读确认（≤10s）
node secure-ctl.js read 4.1 --timeout 7000
:: 4) 按第 1 步原值复位（原值 0 → toggle 0；原值 5 → toggle 5），再回读
node secure-ctl.js toggle 0 --timeout 10000
node secure-ctl.js read 4.1 --timeout 7000
```

判据：`toggle` 成功 = `RESULT ok=1 target=<v> observed=<v> verified=readback` + exit 0；
失败 = exit 5（写入未被回读确认）→ **立刻按原值复位，不要重试第三次**。

---

## 阻塞项结论已撤销（22:33 更正）

之前写的「bridge 写路径只认 0x0015/0x0018」**是误读**：我读的是已废弃的 `CmdBridgeV1`（没有任何 case 分派到它），
真实现 `CmdBridge` 按 map 动态路由（`slots.Find(x => x.Val == hnum)`），`0021/0022/0024/0025` 本来就是通的。
旧版函数已在 22:29:07 的构建里被删除。完整对照与复测见 `bridge-handle-blocker.md`（该文件同样改成了纠错记录）。

方法教训：**先确认符号被谁调用（grep case / 调用点），再判断代码路径**；同名/近名函数共存时只读第一处必误判。

---

## 窗口 7（2026-12-11 22:32:21 – 22:35:2x）—— **`read` 打通；`toggle` 写入未生效**

前置（队长侧）：`enabled:false / state:OFF`、`bluetooth_on → 0`、`smarthome` 进程 0。

### 1) `read 4.1,4.8,4.9` —— 成功，退出码 0（22:34:15–22:34:19）

```
PROP 4.1=0
PROP 4.8=79
PROP 4.9=1
READ_DONE n=3
```

对照：`4.8=79` 与米家 App 同量级（队长 22:25 读数 76，方向合理）；`4.9=1` 充电中；`4.1=0` = workmode Off。
登录 `21 00 00 00` 在 22:33:41 / 22:34:15 出现，帧序与窗口 5 一致。

### 2) `toggle 5` —— 退出码 5，设备未生效（22:34:42–22:34:54）

```
RESULT ok=0 target=5 observed=null verified=none
```

bridge 枚举日志证明业务 handle 在位（排除「handle 不通」）：
```
decl=0x0020 value=0x0021 cccd=0x0022 uuid=0x001a props=WriteWithoutResponse, Notify
decl=0x0023 value=0x0024 cccd=0x0025 uuid=0x001b props=WriteWithoutResponse, Notify
```
即「写帧已发出 → 随后 6 次轮询里 `4.1` 始终是 0」→ 按实现报 `ok=0 / observed=null`。

### 3) 复位：不需要（22:34:59 复读）

```
PROP 4.1=0
READ_DONE n=1
```
设备仍在**原值 0**，与第 1 步一致 → 无副作用。

### 4) 退出码汇总

| 命令 | 时刻 | 退出码 | 结果 |
|---|---|---|---|
| `read 4.1,4.8,4.9` | 22:34:15 | **0** | `4.1=0  4.8=79  4.9=1` |
| `toggle 5` | 22:34:23 | 3 | 认证超时（首试，已重试） |
| `toggle 5` | 22:34:42 | **5** | `RESULT ok=0 target=5 observed=null` |
| `read 4.1` | 22:34:59 | **0** | `4.1=0`（原值未变） |

### 5) 我发出的上行帧参数（给 ble-probe 离线对账用）

```
frame  = 01 00 | ccmCtr(LE2, 从 0 起) | ct | tag4
plain  = 0C 20 | plainCounter(LE2, 从 2 起) | 00(flag) | 01(count) | 04 01 00 01 10 05
key/iv = appKey/appIv      nonce = appIv(4) ‖ 00000000 ‖ ccmCtr(4, LE)
```

待验证的三个假设（窗口内无法区分）：
1. 上行 `ccmCtr` 起点应为 **1**（设备侧可能已被手机端推进过计数值）；
2. 明文 `plainCounter` 必须**严格递增**（抓包那次写是 3，我这轮是 2）；
3. `workmode=5` 需要前置（如先写 `4.5/4.6`，或先发一次读请求建立方向）。

下一轮计划：开窗后跑 `MI_BLE_LOG=<file> read 4.1` + `MI_BLE_LOG=<file> toggle 5 --timeout 6000` 各一次，
把完整 W/N 流水（含第 9/11 步随机数帧）交 ble-probe，用其 `reconcile.js` 的 counter 自适应 0..15 定性。

### 结论

**部分可用：`read` 可用（真机 `4.1/4.8/4.9` 取到，退出码 0）；`toggle` 未打通（写帧发出、设备未应用）。**
缺的是「上行写入被设备接受」这一步；读取链路（登录 → CCCD → 轮询 → CCM 解密 → TLV）已全部真机验证。

### 6) **窗口 7 结论更正（22:37，手机端 ADB UI dump 推翻我的判断）**

手机端在窗口结束后两次进米家设备页 dump（22:36:27 与 22:36:40，间隔 13 秒）：
```
POWER: text=[开启]        ← 设备真的在运行
电量 76% → [充电中]；档位/喷雾/效果灯=关闭、屏显=打开（均未被改动）
```
两次读数一致、13 秒不变 → 不是过渡态。所以：

- **`toggle 5` 写成功**（设备确实被打开），`ok=0` 是我的**回读误报**；
- **`read 4.1` 读到的是过期值**：登录后约 1s 设备主动推的那条 `N 0024`（写前快照 4.1=0）被我的收发队列当成"写后回读"消费掉了；
- `observed=null` / `verified=none` 属于「无回读证据」，**不能等同于被拒**。

已修（Node 侧，未占窗口）：
1. `session.drain()` + `pollOnce({fresh:true})`：轮询前先丢弃 0x0024 的历史通知；`ops.setWorkmode` 写前显式 drain，写后主动轮询 —— 只认写帧之后到达的通知；
2. `readAll` 默认主动轮询，并在机器行输出 `PROP_SRC <k>=poll|snapshot|none` 标明来源；
3. `RESULT` 行加 `status=applied|unknown|rejected`：`observed=null` → `unknown`（错误码 `BLE_WRITE_RESULT_UNKNOWN`），明确读到其它值才是 `rejected`（`BLE_WRITE_NOT_APPLIED`）。

另：ble-probe 离线解出 `0x0021` 上是**声明→就绪→密文→ack** 四步握手（抓包 3 条加密写与 3 条声明 1:1 成对）：
```
W 0021 00 00 00 00 01 00   →  N 0021 00 00 01 01   (声明 / 就绪)
W 0021 01 00 <ccmCtr> <ct><tag>  →  N 0021 00 00 01 00   (密文 / ack)
```
已实现在 `session.writeProperty({declare:true})`，mock 同步加了 `00 00 01 01` 回应。

单测：**79 pass / 0 fail**（新增：写前快照不得作为写后证据、`observed=null`→`unknown`、`PROP_SRC` 来源标记）。

**修正后的结论：`read` / `toggle` 都可用；此前「toggle 未打通」的判定作废，原因是回读新鲜度与三态语义，不是协议不通。**

---

## 窗口 8（2026-12-11 22:40:12 – 22:43）—— read 成功 1 次；toggle 全部卡在认证第 11 步

| 命令 | 时刻 | 退出码 | 结果 |
|---|---|---|---|
| `read 4.1,4.8,4.9` | 22:40:33 | 3 | 认证首步超时 |
| `read 4.1,4.8,4.9` | 22:40:52 | 3 | 第 11 步（sub 0x0D 设备随机数）无回应 |
| `read 4.1,4.8,4.9` | 22:41:05 | 3 | 同上 |
| **`read 4.1`** | **22:41:21** | **0** | **`PROP 4.1=1` / `PROP_SRC 4.1=poll`** |
| `toggle 5` ×3 | 22:41:34 / 22:41:51 / 22:42:10 | 3 / 3 / 3 | 均卡第 11 步，**未发出任何 W 0021** |

### 关键发现 1：设备只接受稀疏连接
同一窗口内连续重连会在第 11 步被丢弃；成功那次前面的连接间隔约 16 s。
→ 对策：**一次连接内跑完全部步骤**（`secure-ctl plan`），已实现；错误码新增 `BLE_DEVICE_BUSY`（第 11 步超时的专用翻译，带 `retryHint`）。

### 关键发现 2：`4.1` 与 UI 电源状态两次都"相反"
| 时刻 | UI（手机端） | 我们读到 |
|---|---|---|
| 窗口 7 后（22:36） | `开启` | `4.1=0` |
| 窗口 8 前（22:40:03） | `关闭` | `4.1=1` |

两种可能必须用一次「写前/写后/复位 + 整包 dump + UI 同时刻对照」来定性：
(a) `4.1` 是档位（0=Off / 1=L1 / 5=On）而非电源；(b) 我们读到的是手机端最后下发的值。

### 副作用：无
本轮**只发认证帧**，`W 0021` 一个字节都没发出（toggle 全在认证阶段被拒）→ 设备状态 = 开窗时状态，无需复位。

### 为避免误判而新增的判定纪律（手机端提出，已采纳）
「UI 前后一致」**不能**证明写入成功（净效果为零有两种成因）。判定写入是否真的发生，只认：
1. `MI_BLE_LOG` 流水里是否出现 `W 0021 …` 的**上行帧**（现已记录方向+handle+hex+时间戳）；
2. 或 HCI snoop 里同样能抓到该帧（需保留蓝牙开启，故下轮窗口形态改为「只停米家、不关蓝牙」）。
