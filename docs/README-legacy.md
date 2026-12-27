> **历史记录 / LEGACY（原文，2026-12-12 状态）** —— 这份是 PC 时代（ADB + PC BLE 栈）的旧 README，其中部分结论已被网关本地实现（`gateway/humidctl`）取代。
> 现状请看根目录 [README.md](../README.md)。

---

# mi-humid：空调湿度 → 加湿器自动控制

## 当前状态（2026-12-12）

- **可用**：读空调湿度（miio `4.9`）｜读加湿器状态（BLE `4.1/4.8/4.9`）｜控制加湿器（BLE 写，**开 ~42s / 关 ≤5s**；`backend=ui` 兜底）
- **控制策略**：`rh<55→3`、`55–60→2`、`60–63 保持`、`≥63→0`（2026-12-28 用户改策略；回差 downHyst=2 + 台阶式，见 `config.control`）
- **当前部署位置的 RSSI = -85 dBm（临界）**，8 轮 **2 成 6 败** → **建议挪近到 -70 以内，或加 USB 蓝牙延长线**
- **已知约束**：设备同一时刻只接受**一个** BLE 连接；信号 ≤-80 时**概率性建链失败**
- **详细结论与证据**：见 [`FINAL-REPORT.md`](FINAL-REPORT.md)；**协议与排障**：见 [`ble/capture/pull-report-4.md`](ble/capture/pull-report-4.md)

Node v22 直连设备，**零第三方依赖**，完全不碰手机、不 root。
一台机器每 5 分钟跑一轮：读空调相对湿度 → 回差判定 → （必要时）开关加湿器 → 落状态和日志。

> 前情：t8 已用「小米云二维码授权」拿到全部设备 token，并用 miio UDP 客户端探明了两台 WiFi 设备的身份。
> 坐标、单位、方法名**全部来自实测**（`miio/device-identify.md` + `miio/raw/miot-spec-*.json`），没有一个是猜的。

---

## 0. 先说清楚一个硬事实：加湿器不在 WiFi 上

| 设备 | 型号 | 通道 | 结论 |
|---|---|---|---|
| 空调 `192.168.3.3` did 407152163 | `xiaomi.aircondition.c17` | miio UDP 54321 | **湿度数据源**，`4.9 relative-humidity` 实测 60（整数百分比），关机状态照报 |
| 加湿器 did `blt.3.1r39hls54co03` | `szxzh.humidifier.js03` | **BLE（pid=6）** | 没有 IP、没有 miio、云端 `isOnline=false` → **没有可发的 miio 对端** |
| 插座 `192.168.3.23` did 697088065 | `cuco.plug.v3` | miio UDP 54321 | 米家智能插座3，`2.1 on` 可读可写 → **本仓默认用它给加湿器供电/断电** |

所以 `humidifier.js` 做成可插拔后端，`config.json` 里选：

- **`backend: "plug"`（默认，能跑通链路，但已被实测否定为执行器）**：加湿器的「开/关」= 插座通电/断电。读状态读插座 `2.1`，写也写 `2.1`。
- `backend: "ble"`：加湿器自己的开关字段是私有 GATT 属性 `siid=4 piid=1 workmode`（0=Off，1..4=L1..L4，5=On）。
  本仓只做**语义层**（`BleBackend`），协议（GATT 连接 / MIoT BLE 认证 / UUID / 帧格式 / sessionKey）全在 `ble/` 支线，
  通过注入 `transport` 或包装 `ble/ble-ctl.ps1` 接进来。详见 §10。
  **当前 `ble/` 认证未打通 → `read`/`toggle` 都返回 exit 3（NOT_READY）**，本层如实抛 `BLE_NOT_READY`，控制器按「能力不可用」降级（不计失败、不重试）。

> ### ⚠ `backend=plug` 只是「临时演示/兜底」，**已被实测否定为执行器**
>
> **① 物理上就不对**：2026-12-11 21:21–21:24 的拔离对照实测表明，这台插座上 ≈100–130 W 的负载**根本不是加湿器**
> （加湿器被拔走搬到 PC 旁之后，`plug.power` 仍是 125 → 100 → 100 → 130 → 100 W —— 拔了都不掉）。证据链见 §9「实测记录」。
> 也就是说 `--execute` 会去断一个 **≥100 W 的未知负载**，**禁止打开**。
>
> **② 就算插对了也语义不对**：JS03 是带电池的便携机（官方 spec 有 `4.8 battery-level` / `4.9 charging-status`），
> **拔掉插座它可能照样靠电池喷雾 —— 断电 ≠ 停工**。
>
> **③ 所以这里有一道硬闸（不是提示）**：`backend=plug` + `--execute` 会被直接拒绝，
> 退出码 `1`，stderr 打印 `PLUG_EXECUTE_REFUSED` 的理由；**不发起任何 miio 写操作**（实测 91 ms 返回，而正常一轮要 2.6 s，说明连包都没发）。
> `--diag`（只读）不受这道闸限制。
>
> 结论：`backend=plug` 只能用来验证链路（读湿度 → 回差 → 下发 → 回读确认）是通的。
> **真正语义正确的执行器是 BLE 直连写 `workmode` 4.1（0=Off / 5=On）**；在它接进来之前，本仓没有可用的生产执行器。

> 顺手记一笔：`11.1 power-consumption`（累计耗电）与 `12.1 on-off-count`（开关次数）在这台 `cuco.plug.v3` 上**恒为 0**
> （t8 与本次 21:23 都一样），别拿它们做推理，只能用 `11.2 electric-power` 的瞬时功率。

---

## 1. 文件清单

| 文件 | 作用 |
|---|---|
| `controller.js` | 主循环 + CLI（`--once` / `--dry-run` / `--execute` / `--diag`）+ **`plug + --execute` 硬闸**（`assertExecuteAllowed`） |
| `humidifier.js` | 加湿器读状态 + 开关；`plug` / `ble` / `mock` 三种后端；**动作后强制回读确认**；`ble` 只暴露语义层（无 UUID/帧） |
| `ac.js` | 空调湿度/温度读取（含单位换算与越界保护），失败抛明确 code，绝不返回 0 |
| `config.json` | 设备 IP/did/属性坐标、阈值、轮询、最小间隔、`dryRun`、日志与状态路径、超时/重试/退避、`ble.cli` 接线参数 |
| `lib/rpc.js` | 精简 miio RPC：复用 `miio/miio.js` 的密码学原语，可控超时/重试/重新握手/did 校验 |
| `lib/ble-cli.js` | 把 `ble/ble-ctl.ps1` 包装成语义 transport（`probe/read/writeWorkmode`），**按退出码判定**，剥 BOM、不解析 stdout 判成败 |
| `lib/hysteresis.js` | 回差判定（纯函数，30 行，好测） |
| `lib/config.js` | 配置加载 + 校验 + token 解析（环境变量优先，其次 `tokens.json`）；容忍 UTF-8 BOM |
| `lib/log.js` | 结构化 JSONL 日志 + 人读单行；token 双层脱敏 |
| `lib/state.js` | `state.json` 原子读写（写 .tmp 再 rename） |
| `lib/lock.js` | 单实例 pid 锁（活锁退出码 3，残锁自动接管） |
| `run-once.cmd` | 计划任务入口（`node controller.js --once --execute` → `logs\scheduler.log`） |
| `test/*.test.js` | `node --test`，**90 个用例**，全部本地 mock / 假 transport / 假 execFile，不依赖真设备与真蓝牙 |
| `ble/` | BLE 支线的协议实现与 CLI（`ble-ctl.ps1`）；**UUID/帧/key 只在这里**，本仓其余部分不出现 |
| `miio/` | t8 的协议层与取 token 工具（**原样保留只读诊断能力**：`miio.js hello/info/get/prop/probe/selftest`） |
| `logs/` `state.json` `run/` | 运行时产物（已在 `.gitignore`） |

---

## 2. 装依赖

控制器本身**不需要 `npm install`** —— 只用 Node 内置模块（`crypto` / `dgram` / `fs` / `path`），
`controller.js` / `humidifier.js` / `ac.js` / `lib/*` 里没有任何第三方 `require`。

```bat
node -v         :: 需要 >= 18（本机实测 v22.23.2）
cd /d G:\Downloads\ai\mi-humid
node controller.js --help
```

> **历史遗留（已由 ble 支线清理，留档免得下次误判）**
>
> 21:16 BLE 支线曾在本目录误装 `noble-winrt`（`package.json` 多了 `dependencies`，根目录多了 `node_modules/` + `package-lock.json`）。
> 现在状态：`package.json` 的 `dependencies` **已被对方移除**（恢复零依赖）；10 个包已搬到 `ble/node/node_modules`；
> `package-lock.json` 已删；根目录 `node_modules/` 只剩一个 `node_modules/.package-lock.json` 空壳（4 KB，无包）。
>
> - **控制器全程不 require 任何第三方包**，`--once` / `--diag` / `node --test` 与这个空壳无关。
> - 那个空壳可以随时删（`rmdir /s /q node_modules`），不影响本仓任何功能；留著也无害。

本机 node 绝对路径（写进计划任务时用它，避免 PATH 差异）：
`C:\Users\a3692\AppData\Local\DSH-Novel-Forge\runtime\node-v22.23.2-win-x64\node.exe`

---

## 3. token 从哪来

**token 永远不写进 `config.json`、不进日志、不进命令行。**

优先级：

| 设备 | 环境变量 | 回退 |
|---|---|---|
| 空调 | `MI_TOKEN_AC` | `miio/tokens.json` 里 `did=407152163` 那条 |
| 插座 | `MI_TOKEN_PLUG` → `MI_TOKEN_HUM` | `miio/tokens.json` 里 `did=697088065` 那条 |

`tokens.json` 由 t8 的云登录工具生成（走「二维码/浏览器授权」，全程不经手密码）：

```bat
cd /d G:\Downloads\ai\mi-humid\miio
node mihome_auth.js --qr        :: 浏览器授权，成功后落 tokens.json（8 台设备）
node mihome_auth.js --check     :: 确认还有效
```

临时覆盖（不改文件）：

```bat
set MI_TOKEN_AC=a2c4...9b93
set MI_TOKEN_PLUG=3f79...ee9c
node controller.js --once --dry-run
```

> 日志里的设备身份一律是 `did:407152163` 这种形式。`lib/log.js` 会把字段名含 `token` 的值和任何 32 位 hex 串替换成 `<redacted>`。
> 另外提醒：`miIO.info` 的应答里带明文 token（t8 §7.3），所以 `--diag` 打印前也做了脱敏。

---

## 4. 阈值 / 参数怎么调

```jsonc
"threshold": { "onBelow": 45, "offAbove": 55 },  // 回差带：<45 开，>55 关，45..55 不动（严格 < / >）
"pollIntervalSec": 300,       // 常驻模式每轮间隔（计划任务模式由 schtasks 决定）
"minToggleGapSec": 600,       // 最小切换间隔：10 分钟内不重复动作（防抖）
"dryRun": true,               // 默认只判定不下发
"failure": { "backoffAfter": 3, "backoffSec": 600 },  // 连续失败 3 次 → 退避 10 分钟
"udp": { "timeoutMs": 2000, "retries": 3, "minGapMs": 1100 },  // 单包 2s、1+3 次尝试、同设备两包 ≥1.1s
"verify": { "delayMs": 800, "retries": 2 }                     // 写完等 0.8s 再回读，最多确认 3 次
```

调参建议：

- **别把回差调窄**。空调的湿度是整数百分比，`onBelow=45 / offAbove=55` 已经留了 10 个点的抖动余量；带宽 < 4 个点会频繁开关。
- `onBelow` 想更舒适就往 50 走，`offAbove` 至少要比它大 6～8 个点（否则一定在阈值上来回跳）。
- `minToggleGapSec` 与 `pollIntervalSec` 的关系：常驻模式下 `minToggleGapSec >= 2 × pollIntervalSec` 才有意义。
- `--execute` 前建议连续观察 2～3 轮 dry-run 日志，确认湿度读数稳定。

---

## 5. 单轮验证（先 dry-run）

```bat
cd /d G:\Downloads\ai\mi-humid

:: ① 只读诊断：身份 + 湿度 + 温度 + 插座功率/温度（绝不发写命令）
node controller.js --diag

:: ② 单轮演练：判定但不动作（config.json 里 dryRun=true，等价默认）
node controller.js --once --dry-run

:: ③ 单轮真下发 —— ★ backend=plug 时会被硬闸拒绝（exit 1），这是预期行为，不是 bug
node controller.js --once --execute

:: ④ 常驻（按 pollIntervalSec 循环，Ctrl+C 干净退出）
node controller.js
```

退出码：`0` 成功 / `1` 启动错误（token/配置）**或闸门拒绝 `PLUG_EXECUTE_REFUSED`** / `2` 本轮失败（读不到或写没确认）/ `3` 已有实例在跑。

### `--diag` 的输出格式（固定契约，机器可读）

**一行一个 `key=value`，顺序固定，不做花活。** `backend=plug` 时用户拔插加湿器直接对照 `plug.power` 就行，不用翻 JSON：

| key | 含义 |
|---|---|
| `ac.did` / `ac.model` / `ac.fw` | 空调身份（防 IP 被换给别的设备） |
| `ac.humidity` | 湿度 `4.9`，百分数整数（60 就是 60%） |
| `ac.temperature` | 温度 `4.7`，℃（23.3 就是 23.3℃，没除 10） |
| `ac.on` / `ac.mode` | 开关 `2.1` / 模式 `2.2`（`6(off)` = 关机，**关机也照报湿度**） |
| `humidifier.backend` | `plug` 或 `ble` |
| `plug.did` | 插座 did `did:697088065` |
| `plug.on` | 插座 `2.1`，**这是「加湿器有没有供电」，不是加湿器自己的 workmode** |
| `plug.power` | 插座 `11.2` 实时功率（W）—— **拔插加湿器看这一行跳不跳** |
| `plug.temperature` | 插座 `12.2` 温度（℃） |
| `humidifier.did` | `backend=ble` 时出现 |
| `ble.available` / `ble.rssi` / `ble.reason` | `backend=ble` 时出现：20 s 主动扫描的结果（`ok` / `out_of_range` / `not_seen` / `no_transport`）。**只代表「扫到了且在 −70 内」，不代表能干** |
| `ble.capability` | `read:yes|no,write:yes|no|unknown,reason=…` —— **区分「扫得到」和「用得上」**：现在恒为 `read:no,write:no,reason=auth_handshake_unavailable` |
| `humidifier.power` / `humidifier.workmode` / `humidifier.batteryLevel` … | `backend=ble` 且认证通了才会出现；现在会是 `humidifier.power=ERR:BLE_NOT_READY` |
| `threshold.onBelow` / `threshold.offAbove` / `minToggleGapSec` / `dryRun` | 生效中的判定参数 |

失败不吞：读不到就写 `key=ERR:<code>`（例如 `plug.power=ERR:NO_REPLY`、`humidifier.power=ERR:BLE_NOT_READY`）。

本机实测（2026-12-11 21:19，`backend=plug`）：

```
> node controller.js --diag
=== 只读诊断（不发任何写命令）· 一行一个 key=value ===
# 拔插加湿器时对照 plug.power（该插座上的 ≈110W 负载已实测不是加湿器，见 README §9）
ac.did=did:407152163
ac.model=xiaomi.aircondition.c17
ac.fw=2.3.0
ac.humidity=61
ac.temperature=23.3
ac.on=false
ac.mode=6(off)
humidifier.backend=plug
plug.did=did:697088065
plug.on=true
plug.power=116
plug.temperature=41
threshold.onBelow=45
threshold.offAbove=55
minToggleGapSec=600
dryRun=true
```

`backend=ble` 实测（2026-12-11 21:43，设备在广播但认证未打通 —— **available=true 但 capability 全 no**，这正是要把两者分开输出的原因）：

```
humidifier.backend=ble
humidifier.did=did:blt.3.1r39hls54co03
ble.available=true
ble.rssi=-50.6
ble.reason=ok
humidifier.power=ERR:BLE_NOT_READY
ble.capability=read:no,write:no,reason=auth_handshake_unavailable
```

设备休眠停广播时则是 `ble.available=false / ble.reason=not_seen`，`ble.capability` 仍然 `read:no`。

### 本机实测一轮（2026-12-11 21:18）

```
> node controller.js --once --dry-run
[21:18:07] 湿度 61% | 加湿器 on(plug) | 决策 off(turn_off) | 未下发 dry-run(would off) | 2785ms | 重试 0
EXIT=0
```

对应的 `logs/20261211.jsonl`（原文，已脱敏）：

```json
{"ts":"2026-12-11T13:18:07.620Z","ac":"did:407152163","acIp":"192.168.3.3","acCredSource":"tokens.json:did:407152163","backend":"plug","type":"startup"}
{"ts":"2026-12-11T13:18:07.621Z","plug":"did:697088065","plugIp":"192.168.3.23","plugCredSource":"tokens.json:did:697088065","type":"startup"}
{"ts":"2026-12-11T13:18:07.828Z","device":"did:407152163","ip":"192.168.3.3","did":407152163,"stamp":8079665,"type":"hello"}
{"ts":"2026-12-11T13:18:08.988Z","device":"did:407152163","humidity":61,"temperature":23.3,"mode":6,"type":"ac_read"}
{"ts":"2026-12-11T13:18:09.060Z","device":"did:697088065","ip":"192.168.3.23","did":697088065,"stamp":1982479,"type":"hello"}
{"ts":"2026-12-11T13:18:10.398Z","device":"did:blt.3.1r39hls54co03","backend":"plug","would":"off","reason":"turn_off","type":"dry_run_skip_dispatch"}
{"ts":"2026-12-11T13:18:10.407Z","type":"cycle","run":8,"dryRun":true,"humidity":61,"temperature":23.3,"acOn":false,"acMode":6,
 "acModeName":"off","humidifierPower":true,"channel":"plug","decision":"off","reason":"turn_off",
 "executed":false,"wouldExecute":true,"verify":null,"action":null,"attempts":0,"errors":[],"skipped":false,
 "backoffUntil":null,"durationMs":2785,"ok":true,"detail":"湿度 61% > 55% → 关"}
```

`state.json` 同步落地：

```json
{
  "version": 1, "runs": 8, "lastHumidity": 61, "lastTemperature": 23.3,
  "humidifierPower": true, "lastDecision": "off", "lastReason": "turn_off",
  "lastToggleAt": null, "consecutiveFailures": 0, "backoffUntil": null
}
```

注意 `lastToggleAt` 仍是 `null` —— dry-run 没有真动作，不该记切换时间。
（`2785ms` 里约 1.1s 是「同一设备两包之间 ≥1.1s」的节流，不是慢。）

---

## 6. Windows 计划任务：每 5 分钟一轮

★ **`run-once.cmd` 现在是 `--dry-run`**（只判定不下发）：因为 `backend=plug` 的 `--execute` 会被硬闸拒绝（exit 1，见 §0）。
等 BLE 通道打通、`config.json` 切成 `backend: "ble"` 之后，再把脚本里那行改成 `--execute` —— **那才是真动作**。

```bat
:: 创建（路径无空格，不需要额外引号；/F 覆盖同名任务）
schtasks /Create /TN "mi-humid\once" /TR "G:\Downloads\ai\mi-humid\run-once.cmd" /SC MINUTE /MO 5 /F

:: 立刻手动跑一次，确认 Last Result
schtasks /Run /TN "mi-humid\once"
schtasks /Query /TN "mi-humid\once" /V /FO LIST

:: 看输出（计划任务没有控制台）
type G:\Downloads\ai\mi-humid\logs\scheduler.log

:: 停用 / 删除
schtasks /Change /TN "mi-humid\once" /DISABLE
schtasks /Delete /TN "mi-humid\once" /F
```

PowerShell 等价写法（需要「每 5 分钟、无限重复」时更直观）：

```powershell
$action  = New-ScheduledTaskAction -Execute 'G:\Downloads\ai\mi-humid\run-once.cmd' -WorkingDirectory 'G:\Downloads\ai\mi-humid'
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
             -RepetitionInterval (New-TimeSpan -Minutes 5)
Register-ScheduledTask -TaskName 'mi-humid-once' -Action $action -Trigger $trigger `
  -Description '读空调湿度 → 回差 → 开关加湿器（单轮）' -Force
```

> ★ `run-once.cmd` 现在默认是 **`--dry-run`**：因为 `backend=plug` 的 `--execute` 会被硬闸拒绝（exit 1）。
> 等 BLE 通道打通、`config.json` 切到 `backend: "ble"` 之后，再把脚本里那行改成 `--execute`。

任务结果码对照：`0` 成功、`1` 闸门拒绝或启动错误、`2` 本轮失败（读不到/写没确认，此时 `state.json` 的 `consecutiveFailures` 会 +1）、`3` 上一轮还没跑完（正常，别改并发）。

> 为什么不用常驻进程？计划任务更抗「睡眠/重启/XP 掉网」。devic 掉线时一轮最多花 `1+3` 次 × 2s + 握手 ≈ 10s，5 分钟周期完全够。
> 想常驻也行：`node controller.js`（自带 pid 锁，同时只能有一个）。

---

## 7. 排障

| 现象 | 怎么查 | 处理 |
|---|---|---|
| **token 失效**：报 `TOKEN_MISMATCH: checksum 不匹配` | `node miio/miio.js info 192.168.3.3` 同样报错即 token 变了 | 重新 `node miio/mihome_auth.js --qr`，或临时 `set MI_TOKEN_AC=...` |
| **拿不到 token**：`MISSING_TOKEN` | 检查 `miio/tokens.json` 是否有对应 did；环境变量是否拼错 | 同上 |
| **设备换 IP**：报 `DID_MISMATCH`（`192.168.3.3 上实际是 did=xxx，配置写的是 did=407152163`） | `node controller.js --diag`、或 `node miio/miio.js hello` 广播发现 | 改 `config.json` 里对应 `ip`；更稳的做法是在路由器上给 MAC 绑定静态 DHCP（空调 `58:B6:23:67:D5:B9`，插座 `D4:F0:EA:13:DC:CC`） |
| **丢包/无应答**：`NO_REPLY`，日志里 `attempts` 有 4 条 | ① 手机/电脑是否同一网段（3 网段）② `ping 192.168.3.3` ③ `node miio/miio.js prop 192.168.3.3 4.9` 手工复现 | t8 实测「间隔 ≥1s 从未丢包」；连续失败会触发 3 次退避 10 分钟，先看 `backoffUntil` |
| **假成功**：`VERIFY_FAILED ... 回读仍是 false` | 这是**刻意设计的拦截**：miio 设备会静默丢包，命令行「发出去了」不等于设备执行了 | 看是否插座的负载把插座打到过载保护（`2.3 fault`）；确认 `--diag` 里 `2.1` 能否跟着变；必要时把 `verify.delayMs` 调到 1500 |
| **闸门拒绝**：`exit 1` + `拒绝执行（exit 1）：plug 后端已被实测否定为执行器…`（91 ms 就返回，比正常一轮快 20 倍） | 正常行为，不是 bug：`backend=plug` 的 `--execute` 被硬闸挡住，**一个 miio 包都没发** | 先 `--dry-run`；真动作要等 BLE 通道（`backend: "ble"`）打通 |
| **BLE 不可用**：`BLE_NOT_READY: ble-ctl.ps1 read 报 NOT_READY` | `ble/ble-ctl.ps1 read` 单独跑也是 exit 3 → 认证未打通（见 `ble/ble-control.md`） | 控制器按「能力不可用」降级：当轮 `decision=none(reason=backend_unavailable)`、**不计失败、不触发退避、不重试**；等 t11 打通后无需改代码 |
| **BLE 扫描看不到设备**：`ble.reason=not_seen` | 广播极稀疏（上电后 20 s 才出现 1 次），15 s 窗口必漏 | 用 `ble.cli.scanSeconds: 20`（默认）；确认加湿器在附近（近场 −50 dBm，远场 −81 会被判 `out_of_range` 且**不发起连接**） |
| **配置文件改完就报 `CONFIG_UNREADABLE ... Unexpected token '\uFEFF'`** | 用 PowerShell 5.1 `Set-Content` / 记事本保存会写 UTF-8 **BOM** | 已在 `lib/config.js` / `lib/ble-cli.js` 里剥 BOM（这个坑真踩到过：scan CSV 的 BOM 曾让 probe 误报 `not_seen`）；仍建议用 `-Encoding utf8NoBOM` 或编辑器另存无 BOM |
| **进程锁**：`exit 3`，`另一个 controller 正在运行（pid=xxxx）` | `type run\controller.pid`；`Get-Process -Id xxxx` | 确认那个进程是不是卡住；确实死了就删 `run\controller.pid`（残锁本来也会自动接管，pid 不活就不会挡） |
| **日志里没有中文/乱码** | 用 `Get-Content -Encoding utf8 logs\20261211.jsonl` | 文件是 UTF-8；Windows 控制台默认代码页可能显示成乱码，不是数据坏了 |
| **加湿器开关「无效」** | `state.json` 的 `humidifierPower` 变了但机器没反应 | 这台是**带电池的便携机**：断电 ≠ 关机（`battery-level`/`charging-status` 存在）。真要在 BLE 层写 `workmode` 4.1，见第 0 节的 `backend: "ble"` |

---

## 8. 测试

```bat
cd /d G:\Downloads\ai\mi-humid
node --test "test/*.test.js"
```

90 个用例，全部用本地 mock（含一个跑真实 AES/checksum/stamp 往返的 mock miio 设备、假 BLE transport、假 `execFile`），不碰真机与真蓝牙：

| 文件 | 覆盖 |
|---|---|
| `test/hysteresis.test.js` | 回差六个规定点 **44/45/50/55/56/46**、0/100 极端值、湿度缺失/非数字、阈值反了要抛错、最小间隔（含 `gapRemainingSec`、坏日期不阻塞） |
| `test/controller.test.js` | dry-run **不调用 setPower**、真执行开关、带内不动、最小间隔不动作、读失败时 `humidity` 保持 `null`（不是 0）、写失败不刷新 `lastToggleAt`、连续 3 次失败进入退避且退避内不再读设备、成功清零、state/日志字段、CLI 解析；**闸门**（plug+execute 抛 `PLUG_EXECUTE_REFUSED`、dry-run/ble 放行）；**能力不可用降级**（`BLE_NOT_READY` 不计失败、不刷新 `lastToggleAt`）；BLE 返回值形状归一化 |
| `test/humidifier.test.js` | 读写坐标、`code != 0` 抛 `PLUG_PROP_ERROR`、**回读确认**（第一次未生效第二次对上仍算成功 / 一直不一致抛 `VERIFY_FAILED` / 回读丢包）、拒绝写、BLE 无 transport 时明确不可用、mock 静默丢包 |
| `test/ble.test.js` | `BleBackend` 语义映射（workmode 0/3/5 → power）、写 5/0 + 回读确认、延迟生效仍算成功、一直不一致 `ok:false`、`readbackInWrite` 兜底、无 transport / transport 缺方法；`lib/ble-cli.js` 的退出码映射（0/3/64/其它）、`probe` 的 `ok/out_of_range/not_seen/scan_failed`、**CSV BOM 回归**、`writeWorkmode` 只放 0|5 |
| `test/ac.test.js` | 60% 不 /100、23.4 不 /10、`code != 0`、越界 150 报错、缺 4.9、空结果、UDP 失败原样上抛 |
| `test/rpc.test.js` | 真实加密往返、静默丢包后重新握手重试、`1+retries` 次尝试、`TOKEN_MISMATCH` 不重试、`DID_MISMATCH`、`DEVICE_ERROR` |

本机实测结果：

```
# tests 90
# suites 0
# pass 90
# fail 0
# duration_ms 1851.7300
```

---

## 9. 已知限制（3 条，按影响排序）

1. **`backend=plug` 只是演示/兜底，已被实测否定为生产执行器（且有硬闸）。**
   两条独立理由：① **负载归属已实测排除** —— 加湿器拔离该插座后 `plug.power` 仍稳定 100–130 W（见下方「功率对照记录」），说明那 ≈110 W 负载根本不是加湿器，`--execute` 会去断一个 ≥100 W 的未知负载，**禁止打开**；② **语义也不成立** —— `humidifierPower` 读的是插座 `2.1`，不是加湿器自己的 `workmode`；JS03 是带电池的便携机（spec 有 `4.8 battery-level` / `4.9 charging-status`），拔掉供电它仍可能靠电池继续喷雾，「插座断电 = 加湿器关」在电池有电时不成立。
   代码层面已经**不是靠人记住**：`assertExecuteAllowed()` 对 `plug + --execute` 直接抛 `PLUG_EXECUTE_REFUSED`（exit 1，91 ms 返回、零 miio 包），`--diag` 不受限。
   语义正确的执行器是 BLE 直连写 `4.1 workmode`（0=Off / 5=On）：语义层已就位（§10），但 `ble/` 侧**认证还没打通**（`read`/`toggle` 均 exit 3）→ **当前本仓没有任何可用的生产执行器**，这是最硬的限制。
2. **湿度只有一个数据源，且来自空调自身传感器。**
   空调 `4.9` 是机内传感器读数（t8 实测稳定报 60，关机也报），但它是**设备自报**、没有校准、精度受安装位置影响；`miaomiaoce.sensor_ht.t2` 温湿度计虽然精度更高（0.1%），但同样是 BLE、云端只有手机同步缓存，不能当实时源。控制器也不会做多源融合/异常值剔除——读数跳变会直接进判定（只靠回差带宽和最小切换间隔兜住）。
3. **没有实现「真下发」的现场验证，也没有防过载/防冻等安全联锁。**
   `--execute` 路径在 mock 上全绿（写 → 回读 → 不一致就 `VERIFY_FAILED`），但**从未对真插座写过一次 `set_properties`**（t8 的 miio.js 有意只读，本仓第一次真写需要人工在场）。另外：插座上那 ≈100–130 W 负载已实测**不是加湿器**（见下），`--execute` 会断别人的电；也没有「湿度传感器卡死不变 → 停手」这类看门狗，连续失败只退避 10 分钟、不会告警。

### 实测记录：插座上那 ≈110 W 到底是什么（2026-12-11 21:05–21:23）

背景：`cuco.plug.v3`（`192.168.3.23` / did `697088065`）一直挂着 ≈110 W 负载，但没人能确认它是不是加湿器。
21:21 起用户把加湿器**从该插座拔下、搬到 PC 旁**（此刻加湿器不在这个插座上取电），于是做了一组天然对照。

| 时刻 | 加湿器在该插座上？ | `plug.on` (2.1) | `plug.power` (11.2) | `plug.temperature` (12.2) | 采样方式 |
|---|---|---|---|---|---|
| 21:05:15 | 未确认 | true | **106 W** | 41 ℃ | t8 `miio.js probe` |
| 21:14 | 未确认 | true | 113 W | 41 ℃ | t9 `--diag` 首跑 |
| 21:18:08 | 未确认 | true | 116 W | — | t9 `--diag` |
| **21:21:31–36** | **已拔离** | true | **125 W** | 41 ℃ | 样本 A（`node controller.js --diag`） |
| **21:22:16–21** | 已拔离 | true | **100 W** | 41 ℃ | 样本 B（与 A 隔 45 s） |
| **21:22:56–23:01** | 已拔离 | true | **100 W** | 41 ℃ | 样本 C（与 B 隔 40 s） |
| **21:23:10** | 已拔离 | true | **130 W** | 42 ℃ | 补读 `11.1=0 / 12.1=0` |
| **21:23:59** | 已拔离 | true | **100 W** | 41 ℃ | 样本 D（与 C 隔 58 s，稳定性复核） |
| **21:24:38** | 已拔离 | true | **93 W** | 41 ℃ | 样本 E（与 D 隔 39 s） |

**判读（属于队长给的「情况一」，证据链明确，不是「大概」）：**
加湿器拔离后，`plug.power` 在约 3 分钟内连续六次读数仍是 **125 → 100 → 100 → 130 → 100 → 93 W**，`plug.on` 恒为 `true`，
插座温度 41–42 ℃（持续负载特征）→ **这台插座上的 ≈100–130 W 负载与加湿器无关**，是别的东西长期插着。
另一种假设「那 110 W 是加湿器在充电」被本组数据**否决**：若如此，拔离后功率应掉到个位数或接近 0，实际没有。

**后果（已写进 §0 与限制 ①）**：`backend=plug` 的「断电控加湿器」在物理上不成立 —— 拔了加湿器功率都不掉；
`--execute` 唯一的效果是断掉一个 ≥100 W 的未知负载，**禁止打开**，plug 后端只保留「链路演示」用途。

**顺带记录（免得下次重复踩）**：该插座的 `11.1 power-consumption`（累计耗电）与 `12.1 on-off-count`（开关次数）
在 t8（21:05）与本次（21:23）都恒为 `0`，**没有累积**，不能用来做能耗/动作次数推理；
唯一可信的计量量是 `11.2 electric-power` 的瞬时值（本身也有 ±几十 W 的波动，单点读数不足以定性，必须多点 + 对照）。

---

## 10. BLE 通道怎么接（语义层契约，给 `ble/` 支线对照用）

### 10.1 分层：谁管什么

```
controller.js  ──►  humidifier.js（BleBackend：语义 + 回读确认）  ──►  transport  ──►  ble/（GATT / 认证 / UUID / 帧）
                       ↑ 只认 { readState(), setPower(bool) }          ↑ 只认 { read(), writeWorkmode(n), probe() }
```

- `humidifier.js` 的公共接口里**没有** UUID、帧格式、sessionKey；换协议版本（标准 `0x0001/0x0013` → 新版 `0x0010` 等）这里一行都不用改。
- 控制器只认两个方法：
  ```
  readState()  -> { power:boolean, workmode:0..5, level, targetHumidity, batteryLevel, charging, channel:'ble', device, raw }
  setPower(t)  -> { ok:boolean, readbackVerified:boolean, verifiedBy:'readState'|'transport', requested, targetWorkmode, observedWorkmode, tries, raw? }
  ```
  `setPower` 在「写成功但回读不一致」时**不抛错**，返回 `ok:false`，由控制器统一判成 `VERIFY_FAILED` 记一条错误。

### 10.2 transport 契约（`ble/` 支线实现这个的最小集）

| 成员 | 签名 | 说明 |
|---|---|---|
| `read()` | `async () => ({ workmode, level?, targetHumidity?, batteryLevel?, charging? })` | `workmode` 必须是数字（0=Off，1..4=L1..L4，5=On） |
| `writeWorkmode(n)` | `async (n) => void` | 只写 `4.1`；本层只用 `0` / `5` |
| `probe()` | `async () => ({ available, rssi, reason })` | 可选；不给则 `--diag` 里 `ble.available` 只能是 `probe_not_implemented` |
| `readbackInWrite` | `true` | 可选。声明「写命令自身已回读确认」（`ble-ctl toggle` 的 exit 0 就是这个语义）；只有在本层**一次都读不到**时才会采信，并标 `verifiedBy:'transport'` |

> `setPower` 里还有一个可选前置步骤：`preflightProbe=true` 时先 `probe()`，判 `not_seen`/`out_of_range` 就抛
> `BLE_DEVICE_OFFLINE`（降级、不写、不盲连）。代价是每次写 +≈20 s 扫描，默认关。

> **预留方法 `setWorkmode(n)`（不接控制器）**：绑定 `ble/` 支线将来新增的 `workmode <0..5>` 子命令
> （契约已定：`WORKMODE_REQUEST workmode=<n>` / `RESULT ok=1 target=<n> observed=<n> verified=readback` / 非法值 `STATUS BAD_ARGS` + exit 64）。
> 现在子命令没上线 → 调用会抛 `BLE_WORKMODE_UNAVAILABLE`，**没有做 L1..L4 的 UI**：
> spec 上 `4.1 workmode` 与 `4.2 level` 谁联动谁只读还没实测，凭 spec 做档位就是「假档位」。
> 等 `ble/` 支线 dump 完 `siid=4` 属性表、拿到可接受值域再用。

两种注入方式（任选其一）：

```js
// A) 直接注入（推荐，ble/ 支线有 Node 实现时）
createHumidifier(config, { bleTransport: t })

// B) 包装命令行（当前默认：config.humidifier.ble.cli 打开时自动接 ble/ble-ctl.ps1）
//    config.json -> humidifier.ble.cli = { enabled, script, mac, minRssi, scanSeconds, timeoutMs }
```

### 10.3 机器行契约与退出码映射（`lib/ble-cli.js`，**只认机器行 + 退出码，不解析中文 stderr**）

`ble-ctl.ps1`（t13 起）的 stdout 是纯 ASCII 机器行，中文全在 stderr：

```
read  :  PROP_REQUEST 4.1,4.2,4.3,4.8,4.9        toggle:  TOGGLE_REQUEST workmode=5
         PROP 4.1=5                                        RESULT ok=1 target=5 observed=5 verified=readback
         READ_DONE n=5
失败  :  STATUS NOT_READY reason=auth_handshake_unavailable   (exit 3)
         STATUS BAD_ARGS expected=0|5 got=3                    (exit 64)
         STATUS BAD_PROPERTY prop=4.99                         (exit 64)
```

解析规则（按 ble-probe 的要求，不做宽松正则）：

| 机器行 | 处理 |
|---|---|
| `PROP <siid.piid>=<int>` | 直接 `split('=')`；值是整数无单位 |
| `READ_DONE n=<k>` | **必须出现且条数对得上**；没有它 / 条数不符 → `BLE_READ_INCOMPLETE`（半截结果绝不当成功） |
| `RESULT ok=… target=… observed=… verified=…` | 退出码 0 时仍校验 `ok`；`ok=0` → `BLE_WRITE_NOT_APPLIED`（退出码不能当唯一判据） |
| `STATUS <CODE> k=v…` | 机器可读失败原因；`NOT_READY` → `BLE_NOT_READY`，`BAD_PROPERTY` → `BLE_BAD_PROPERTY`，`BAD_ARGS` → `BLE_BAD_ARGS`；字段进 `statusFields` |
| stderr | 只塞进 `stderrRaw` 备查，**不参与判断** |

退出码映射：

| CLI 退出码 | 本层结果 | 控制器行为 |
|---|---|---|
| `0`（`read`） | 解析 PROP + READ_DONE | 正常进回差判定 |
| `0`（`toggle`） | 成功（CLI 内部已回读）；本层再 poll `read()` 复核，读不到才采信并标 `verifiedBy:'transport'` | 记 `executed=true` |
| `3` | `BLE_NOT_READY`（现网状态：`mijia_ble_secure` 认证未打通） | **降级**：`decision=none(reason=backend_unavailable)`、不计失败、不退避、不重试 |
| `64` | `BLE_BAD_ARGS` / `BLE_BAD_PROPERTY` | 同上（配置/参数问题，重试无意义） |
| 其它 | `BLE_CLI_FAILED` | 同上，日志带 `exitCode` 与 `stdoutRaw/stderrRaw` |

降级判定集中在 `controller.js` 的 `CAPABILITY_UNAVAILABLE` 集合；这类错误**不进** `consecutiveFailures`，
所以 BLE 没通时不会把控制器推进 10 分钟退避黑洞，也不会刷告警。集合里还包含 `BLE_DEVICE_OFFLINE`
（device 是带电池便携机，休眠会停广播 —— `not_seen`/`out_of_range` 属**设备不在线**，不是故障，用户按一下开机就回来）。

### 10.4 probe 规则（省 30–60 s 的无效连接）

- 主动扫描 **≥20 s**（上电后 20 s 才出现 1 次广播，15 s 窗口必漏）。
- 用 `ble/raw/ble-summary-latest.csv` 判读（**不解析 scan 的 stdout**）；表头顺序固定，只在末尾追加列，所以按列名取值。
- RSSI 门限 `-70`：近场实测 ≈`-51`，远场 `-81` → `reason:'out_of_range'`，**不发起连接**。
- `reason:'not_seen'` 与 `out_of_range` 是**两个不同判据**，别合并：前者是设备没在广播（休眠/没开机），后者是太远。
- 写之前是否先 probe 由 `humidifier.ble.preflightProbe` 控制（**默认 false**）：打开后每次写前多花 ≈20 s 扫描，
  但能避免「盲连 30–60 s 才发现设备不在」；probe 不通时抛 `BLE_DEVICE_OFFLINE`（降级，不写、不重试）。
- 实测（2026-12-11 21:41）：`probe -> {"available":true,"rssi":-51.5,"reason":"ok","mac":"FF:FF:7B:02:1C:F2","name":"szxzh.humidifier.js03"}`（21.9 s）。
  同一参数也出现过 `not_seen` —— 设备休眠了。这是射频现实，不是解析 bug。

### 10.5 三个真踩过的坑（都在代码里修了，有回归测试）

1. **CSV 的 UTF-8 BOM**：PowerShell 5.1 写的 CSV 首字节是 `ef bb bf`，不剥掉 → `header[0]` 变成 `"\uFEFFMac"` → 找不到 MAC 列 →
   `probe` 误报 `not_seen`。ble-probe 已在 t13 把落盘改成无 BOM + 最小引号（不加多余双引号），**解析器仍保留剥 BOM / 剥引号做防御**。
   同一个坑也存在于**配置文件**：用 `Set-Content`/记事本保存的 `config.json` 带 BOM 会让 `JSON.parse` 直接炸 → `lib/config.js` 也剥了。
2. **PowerShell 的中文 stdout 在 Node 侧是乱码**（控制台代码页 GBK vs Node 按 UTF-8 解）。
   现在 std 全 ASCII 机器行，中文只走 stderr；本层判定完全不用文本。
3. **外层 `scan` 退出码不透传**：原先 `& powershell.exe -File $ScanPs1` 之后没有 `exit $LASTEXITCODE`，
   子脚本失败外层仍 0，导致 `scan_failed(code=…)` 永远不触发。t13 已修（非法 OutDir 实测 exit=1）。
   **一般教训**：凡是「包装一层进程」的地方，都要显式透传退出码，否则错误会静默变成成功。

### 10.6 现在到哪一步了 / 打通过后要改什么

现状（2026-12-11 21:33 实测）：`ble-ctl.ps1 read` 与 `toggle 0|5` **都是 exit 3**（认证未打通；设备没有标准 `0x0001` Token / `0x0014` Beacon Key，
走的是 2.x 增强型 MIoT BLE）。所以 `backend=ble` 时控制器稳定输出 `backend_unavailable`，这是**正确行为**，不是故障。

t11 打通后，本仓只需三步（都不改语义层）：

1. `ble/` 侧把 `read` 输出改成机器可读（`4.1=<v>` 一行，或 JSON），把 `toggle` 真正写下去（写前回读、写后回读、失败恢复原值）；
2. `config.json`：`humidifier.backend` 改 `"ble"`（`ble.cli.enabled` 保持 `true`）；
3. `run-once.cmd`：把 `--dry-run` 改回 `--execute`，先手工 `node controller.js --once --execute` 验证一次 `executed=true / verify=true`，
   再让计划任务接管（`state.lastToggleAt` 与 `minToggleGapSec` 会自然防抖）。

---

## 12. 两种运行入口（手工调试 vs 长期运行）

| 场景 | 入口 | 说明 |
|---|---|---|
| **手工调试** | `run-once.cmd` | 跑**一轮**就退出（读湿度 → 判定 → 必要时写 → 落 state/日志）。计划任务里也能用，但每次都要外部触发。 |
| **长期运行** | `run-loop.ps1` | 进程内循环：`node controller.js --once --execute` → 读本轮 `next=`（正常 300s / `DEGRADED` 900s）→ `Start-Sleep`。 |

### run-loop.ps1 行为

```powershell
# 前台
powershell -NoProfile -ExecutionPolicy Bypass -File run-loop.ps1
# 注册成开机自启计划任务（隐藏窗口）
powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File run-loop.ps1
```

- 每轮追加一行到 `run-logs\loop-YYYYMMDD.log`：
  `ts=… rh=… level_before=… target=… result=… latency=… next=… exit=…`
- **Ctrl-C 友好**：捕获 `PowerShell.Exiting` → 写 `LOOP_STOP reason=user`；
- **不重复启动**：文件锁 `run-logs\.lock`；已有实例在跑 → `LOOP_ALREADY_RUNNING pid=…` 并退出（exit 3）；陈旧锁（进程已死）自动覆盖；
- **降级**：连续 3 轮失败 → `next=900`（对应 `lib/degraded.js` 的 `DEGRADED`），成功一轮自动回 300。

### controller 的机器行（供 loop / 图表 / 归因）

```
RUN ts=2026-12-12T01:40:00.000Z rh=49 level_before=2 target=3 write=applied latency=47s status=ok next=300
```

| 字段 | 含义 |
|---|---|
| `rh` | 本轮空调湿度（`4.9`，整数百分比） |
| `level_before` | 写前加湿器 `4.1` |
| `target` | 策略算出的目标档位（0/1/2/3） |
| `write` | `applied` / `skip` / `error` |
| `latency` | 写后到观察到变化的时间（`null` 表示未写或没测到） |
| `status` | `ok` / `fail` / `skip` |
| `next` | 建议下一轮间隔（300 / 900） |

---

## 13. 排查清单（行为与预期不符时，按顺序做）

> **第一件事是 dump 生效配置与状态残留** —— 本轮踩过两次：
> ① `--backend=ble` 被 `config.json` 里残留的 `backend=plug` 拦住（白排查一轮）；
> ② `state.json` 里的 `backoffUntil` 让本轮直接 `skip`（看起来像"什么都没做"）。

```powershell
# 1) 生效配置（含 backend / 阈值 / 等待窗口）
node -e "console.log(JSON.stringify(require('./config.json').humidifier))"
node -e "console.log(JSON.stringify(require('./config.json').control))"

# 2) 状态残留（backoff / 连续失败数）
node -e "const s=require('./state.json');console.log('backoffUntil=',s.backoffUntil,'consecutiveFailures=',s.consecutiveFailures)"

# 3) 手动调试：先清 backoff（否则会被莫名跳过）
node controller.js --once --dry-run --backend=ble --reset-backoff
```

| 现象 | 先查 |
|---|---|
| 决策 `none(backend_unavailable)` | `config.humidifier.backend` 是否为 `ble`；transport 是否拿到 `read()` |
| 决策 `none(backoff)` / 秒退 | `state.json` 的 `backoffUntil`（`--reset-backoff`） |
| `ERR BLE_READY_TIMEOUT` | 15s 内没等到 READY（建链慢/被占用） |
| `ERR BLE_SERVICE_DISCOVERY_TIMEOUT` | 连上了但服务发现超时（链路质量） |
| `ERR BLE_DEVICE_BUSY` | 另一个 central（米家）正持有连接 |
| `RUN … humidifier_read=fail` | 加湿器状态未知（区别于"读到关闭"） |


---

## 14. BLE 温湿度计广播读取（MiBeacon v5 + bindkey）与湿度源切换

温湿度计（`miaomiaoce.sensor_ht.t2`，LYWSD03MMC 类，product_id `0x055B`，MAC `A4:C1:38:1A:C5:73`）的读数可直接从 BLE 广播解出，
不必连它、不写它，也不依赖米家 App。用网关 btproxy（192.168.3.34:6053）收广播即可。

```powershell
# 单独跑：订阅广播 90 秒，用 tokens.json 里该设备的 beaconkey 解 MiBeacon v5
node gateway/ble-env-read.js --seconds 90
# 输出示例（近实时实测）：
# BLE_ENV ts=... mac=A4:C1:38:1A:C5:73 rssi=-56 counter=0xad temp=21.5 humidity=null ...
# BLE_ENV ts=... mac=A4:C1:38:1A:C5:73 rssi=-57 counter=0xae temp=null humidity=52 ...
# BLE_ENV_DONE seconds=70 seen=26 distinct=2 decrypt_ok=26 fail=0
```

- 解析：`gateway/ble-env.js`（纯函数）：FE95 service data → frame_control/product_id/counter/MAC →
  **AES-128-CCM**（key=beaconkey 16B；nonce=MAC 倒序(6)+product_id LE(2)+counter(1)+尾部 3B；AAD=`0x11`；tag=4B）→ TLV；
  ★ Node `crypto` 的 CCM 必须 **先 `setAuthTag` 再 `setAAD(aad,{plaintextLength})}`**，反了会一直 "unsupported state / unable to authenticate"。
- Object：`0x1004` 温度 int16 LE **/10 ℃**；`0x1006` 湿度 uint16 LE **/10 %**；`0x100A` 电池 1%（电压估算 2.2+0.9*pct/100）；`0x4A01` 低电量；
- **每帧只带一个 object**（温度、湿度交替，实测湿度帧 4.8s 或 35s+ 才到；计数器约 30–45s 变一次）→ 要连续采样才能凑齐温+湿；
- 日志 `run-logs/ble-env-YYYYMMDD.log`（raw adv hex + 明文 hex + TLV）；最近一次读数写 `run-logs/ble-env-latest.json`；**不打印 bindkey**（只打 keyid=sha256 前 8 位：本设备 `f29a052c`）；
- 失败明确报 reason：`decrypt_failed` / `no_bindkey_or_bad_length` / `mac_mismatch` / `no_fe95_service_data` / `no_object`。

### 14.1 接进 controller（湿度源 `ble` | `ac`）

```powershell
# 用 BLE 温湿度计作湿度源（config.json control.humiditySource 已是 "ble"）
node controller.js --once --dry-run --backend=ble --humidity-source=ble
node controller.js --once --dry-run --humidity-source=ac      # 强制回空调 4.9
```

- `--humidity-source=ble` 或 `config.control.humiditySource: "ble"` → 每轮调用 `gateway/ble-env-live.js`：
  单飞锁 → hello → 订阅广播 → 等目标 MAC 的湿度帧（`sensors.bleEnv.readTimeoutMs` 默认 60000；湿度帧最长等 35s+）→ 优雅断开；
- **读不到 → 回退 AC 4.9**：日志打 `HUMIDITY_SRC fallback=ac reason=...`，本轮照常走（`rec.humidity` 用 AC 值，`rh_src=ac`），不挂死；
- `RUN` 行：`rh=<实际用值> rh_src=ble|ac rh_t=<AC 4.7 温度> sensor_t=<传感器温度|null>`（方便对比空调 vs 传感器差多少）；
- `decideLevel()` 用 `rec.humidity`（即选中的源）；阈值（2026-12-28）：`rh<55→3 / 55–60→2 / 60–63 保持 / ≥63→0`（downHyst=2、stepwise）。

### 14.2 btproxy 1.1.1 的坑（连接生命周期）

- **一条连接挂着没优雅断开 → 之后所有新连接的 HELLO 都被饿死**（TCP 能连、0 字节回包；网关 `netstat -tn | grep 6053` 可见 ESTABLISHED 残留）。
  实测两次（22:31–22:36、22:41）。务必：**读完后 `DisconnectRequest` → `socket.end()` → 等 ~1.2s 再退出**（`client.gracefulClose()`）；
  同一时刻**只允许一个 6053 客户端**（文件锁 `run-logs/gw3.lock`，`gateway/gw3-lifecycle.js`）；`ble-env-read.js` 与 `verify.js` 都已接入。
- 真的卡死：telnet 网关（`admin`/`admin`，从 env `GW3_TELNET_USER/PASS` 可改）→ `sh /data/gw3-btproxy.sh off` → sleep 3 → `on` → **等 ~30s** 再连（`ble-env-read.js` 有 `HEAL` 自愈一次，`GW3_AUTO_RESTART=0` 可关）。
- **帧格式**：网关 Go 实现的 `frame()` 是 `0x00 | varint(len(payload)) | varint(type) | payload` —— **length 只算 payload，不含 type**（`gateway/btproxy/proto.go`）。
  `ble/gw3-bridge/esphome-api.js` 已按此修正（此前按"含 type"写 → HELLO 永远不回包，TCP 却能连，极具误导性）。
- **address_type**：加湿器 MAC `FF:FF:7B:…` 看着像 random，其实 **public(0)**；不要按 MAC 高位猜，默认先 0，失败再换 1（`gw3-bridge` 已改）。
- 网关模式（`MI_BLE_BRIDGE=gw3`）下不要跑本机 `ble-ctl.ps1 scan` 预检（会误报 `BLE_NO_ADVERTISEMENT`），`lib/ble-secure-cli.js` 已跳过。

### 14.3 网关 btproxy 控加湿器 —— 全链路（2026-12-27/28 实测打通）

**链路**：`controller.js` →（湿度源 ble）`gateway/ble-env-live.js` 订阅广播 → MiBeacon v5 解密 → rh
→（加湿器读/写）`lib/ble-secure-cli.js` → `ble/secure/secure-ctl.js plan …` → `ble/gw3-bridge/gw3-bridge.js`
→ 网关 6053（ESPHome API）→ BLE 19 步握手 → `records` 读 `4.1` / `toggle` 写 `4.1`。

**启动 environment（必须）**：
```powershell
$env:MI_BLE_BRIDGE='gw3'            # 否则走本机 GattTool；gw3=bиз网关 btproxy
$env:GW3_WAIT_ADV_MS='0'            # 不等广播直接 connect（0）；默认 45000
$env:GW3_CONNECT_ATTEMPTS='10'      # 设备长睡时多试几次（默认 5）
$env:GW3_CONNECT_GAP_MS='7000'      # 失败 → DISCONNECT → 7s 后重试
$env:GW3_CONNECT_TIMEOUT_MS='26000' # 必须 > 20s（chip 的连接窗口）
$env:MI_BLE_READY_TIMEOUT_MS='400000' # secure-ctl 等 READY 的上限（要盖住多次 0x208 重试）
node controller.js --once --dry-run --backend=ble
node controller.js --once --execute  --backend=ble
```
`config.json` 已设：`control.humiditySource="ble"`、`sensors.bleEnv={host:192.168.3.34, port:6053, mac:A4:C1:38:1A:C5:73, readTimeoutMs:60000}`。
`--humidity-source=ac` 可临时切回空调 4.9。

**已实测（2026-12-27 23:52 → 12-28 00:08）**
| 时间 | 事件 |
|---|---|
| 23:52:46→23:53:03 | `secure-ctl plan records`：connect 第 1 次成（addr_type=0, mtu=247）→ 19 步握手 → 读 **4.1=3** |
| 23:53:17 | BLE 温湿度计 rh=**53.2%**（counter 0xee, rssi −63） |
| 23:53:53→23:59:38 | `plan "toggle 2 | watch 60 5"`：0x208 ×12 → 第 13 次连上 → 写帧发出 → 会话 `BLE_SESSION_TIMEOUT`（见下 ack 坑） |
| 00:01:1x | 重新 `plan records`：**4.1=02**（写已生效）|
| 00:07:36 | `controller --dry-run --backend=ble`：`rh=51.9 level_before=2 target=2 write=skip rh_src=ble`（no_change）|

**写成败的硬判据：写完 → 回读 `4.1`**。
`RESULT verified` 只是就地提示；设备执行有 42s 级延迟，会话还可能被 0x208 掐断。
**任何写操作后必须以 `records`/`read 4.1` 的真实回读为准**（`toggle 2` 的 RESULT 报 `ok=0 verified=none`，但回读 4.1=02，写是成功的）。

**已踩的坑（都写进代码了）**
1. **帧长度 `len` 不含 type**：网关 `gw3-btproxy 1.1.1` 的帧是 `0x00 | varint(len(payload)) | varint(type) | payload`（`gateway/btproxy/proto.go frame()`）。按「含 type」写 → TCP 通但 HELLO 永无回包。
2. **properties 位图**是标准 Bluetooth 位：`READ 0x02 / WRITE_WITHOUT_RESPONSE 0x04 / WRITE 0x08 / NOTIFY 0x10 / INDICATE 0x20 / EXT 0x80`。`0x0018` props `0x14` = WWR+NOTIFY（无 WRITE）→ 必须 `response:false`；带响应写会得 ATT `0x03 Write Not Permitted`。
3. **WWR 写不等 83**：btproxy 在 `response:false` 时不会回 `BluetoothGATTWriteResponse`。旧代码每次都等 1.4s 超时再「按已发出处理」→ 19 步握手白等 26s+ → 设备早已睡（0x208）→ 每轮卡 step 4。已改：`response:false` 发完即返回。
4. **设备连上后 3–32s 就可能被 0x208 掐掉**（HCI Connection Timeout）：握手要一口气发完、不要停；0x208 后 `DISCONNECT` + 等 7s 重试（最多 20 次/窗口）；`GW3_CONNECT_TIMEOUT_MS` 必须 >20s（9s 会把 chip 的连接提前 cancel → `0x-2`，看不到真实结果）。
5. **写后推送要回 ack**：0x0024 收到 `00000200…` 业务推送必须回 `00000300`（`session.js collectPostWrite` 已修）——否则设备停推 → 下一步 readAll 等帧 → `BLE_SESSION_TIMEOUT`（toggle 2 就是这样丢的 verified）。
6. **`workmode` 就是档位**：`4.1` 0=Off / 1..3=档位 / 5=On。`lib/ble-secure-cli.js read()` 的 `level` 由 workmode 推（1..4）；`controller` 的 `rec.humidifierLevel` 由此落值（此前恒 null → 决策里被 `?? 1` 当成 1 档 → 误判「需要升档」）。
7. **全局单飞锁 / 优雅断**：所有 6053 客户端共用 `run-logs/gw3.lock`（排队等）；退出走 `gracefulClose`（DisconnectRequest → socket.end → 等）；别自行 telnet 重启（交给 ble-probe，`GW3_AUTO_RESTART` 默认关）。

---

## License

Personal project, **no license** (UNLICENSED) —— 仅供个人使用与参考，不授予任何使用/分发/商用许可。

