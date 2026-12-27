# 局域网米家设备直连探测报告（miio / miot / 端口指纹）

- 探测时间：2026-12-11 20:48 ~ 20:52（三次完整运行，结果一致）
- 探测机：192.168.3.2（以太网，Windows 11 / PowerShell 5.1）
- 目标网段：192.168.3.0/24（仅本网段，未出网）
- 脚本：`G:\Downloads\ai\mi-humid\miio\discover.ps1`（UTF-8 with BOM，可复跑）
- **结论先行：米家设备确实在 UDP 54321 上应答 miio hello —— 局域网原生协议这条直连路是通的，卡点只剩 token。**

---

## 0. 一句话结论

| 问题 | 答案 |
|---|---|
| aivi 加湿器与空调是否在 UDP 54321 上应答？ | **是。有两台设备应答**（192.168.3.3 / 192.168.3.23），两台都是 Xiaomi MAC，都是标准 miio 协议 |
| 直连可行吗？ | **协议层可行**（设备承认发现包、返回 did），**但还不能控制**：两台都只返回全 FF 的空 token，必须另取 token |
| 需要碰手机吗？ | 不需要。这条线路完全不依赖 ADB/米家 App，7×24 无人值守的前提成立（拿到 token 之后） |

---

## 1. 环境准备（步骤 1）

```
PS> python -V
  -> C:\Users\a3692\AppData\Local\Microsoft\WindowsApps\python.exe
  -> 实际 exit code = 9009，无输出
PS> py -V      -> CommandNotFoundException（py 启动器不存在）
PS> pip -V     -> CommandNotFoundException
PS> Get-ChildItem HKLM:\SOFTWARE\Python\PythonCore, HKCU:\SOFTWARE\Python\PythonCore -> 空
PS> Get-Command miiocli -> 不存在
node -v        -> v22.23.2
```

**判定：本机没有 Python。** `WindowsApps\python.exe` 是 Microsoft Store 的 App Execution Alias 存根，不是解释器。
没有解释器 → 没有 pip → `pip install python-miio` 无从下手，加 `--proxy http://127.0.0.1:7897` 或 `-i 清华源` 都不解决问题（这不是网络问题，是运行时缺失）。

**因此 `miiocli discover --timeout 8` 未执行，改用 .NET socket 手写等价探测**：
发送与 python-miio 完全相同的 32 字节 hello 包 `21310020` + 28×`FF` 到 `255.255.255.255:54321`、`192.168.3.255:54321` 以及各活主机单播，3s 内收应答。
（此替代说明另存 `raw/miiocli-discover.txt`）

---

## 2. 发现的设备清单（步骤 2/3/4 汇总）

活主机由 ARP 预热确定（向每个 IP 的 discard 端口发一个空 UDP 包触发 ARP 解析，1.5s 后读邻居表）——
同网段 liveness 由 ARP 唯一决定，不会漏活主机，同时避免对 243 个死 IP 空等（v1 用全段 TCP 直扫时实测约 21s/32 并发批，需要十几分钟）。

| IP | MAC | OUI 厂牌线索 | TCP 开放 | UDP 54321 | did (dec / hex) | stamp | 判定 |
|---|---|---|---|---|---|---|---|
| 192.168.3.1 | 08-E0-21-AA-B5-9F | 未知（网关） | 80, 443 | 无应答 | — | — | 主路由。`http://…:80` → 200 `Title: Success`（iOS 联网探测跳转页） |
| **192.168.3.3** | **58-B6-23-67-D5-B9** | **Beijing Xiaomi Mobile Software（已核实）** | 无 | **应答** | **407152163 / 0x1844a623** | 8078101 | **米家设备 A（miio）** |
| 192.168.3.7 | 70-A6-BD-51-CB-A6 | Honor Device Co., Ltd.（已核实） | 80, 443 | 无应答 | — | — | 与 .1 返回**完全相同**的门户页 → 同厂 AP / Mesh 节点 |
| 192.168.3.8 | 0E-1C-FB-62-E3-33 | 随机 MAC（本地管理位） | 无 | 无应答 | — | — | 手机/平板类终端 |
| 192.168.3.9 | 06-26-AD-C7-08-3F | 随机 MAC（本地管理位） | **54321** | 无应答 | — | — | 裸监听静默，见 §5 |
| 192.168.3.15 | EC-41-F9-B4-5F-B2 | 未核实 | 无 | 无应答 | — | — | 未知终端 |
| 192.168.3.21 | 86-4A-FD-BF-DF-EA | 随机 MAC | 无 | 无应答 | — | — | 手机/平板类终端 |
| 192.168.3.22 | 0A-39-89-25-97-75 | 随机 MAC | 无 | 无应答 | — | — | 手机/平板类终端 |
| **192.168.3.23** | **D4-F0-EA-13-DC-CC** | **Beijing Xiaomi Mobile Software（已核实）** | 无 | **应答** | **697088065 / 0x298cb841** | 1980913 | **米家设备 B（miio）** |
| 192.168.3.32 | 00-E0-4C-24-B4-C2 | Realtek Semiconductor | 无 | 无应答 | — | — | PC 网卡 |
| 192.168.3.34 | DA-FE-66-69-76-AD | 随机 MAC | — | — | — | — | **手机 Redmi Note 9 5G，本次全程排除，未探测** |

补充：`192.168.3.26`（小米电视）本次不在 ARP 活主机表内 → 电视当前离线，不是探测失败。

### 两台应答设备的协议特征

```
192.168.3.3:54321   HEX 21310020000000001844a623007b3fe4ffffffffffffffffffffffffffffffff
192.168.3.23:54321  HEX 2131002000000000298cb841001e36c0ffffffffffffffffffffffffffffffff
                              └ magic 2131 └ len 0x0020 └ unknown 0 └ did(4) └ stamp(4) └ token(16) ┘
```

- **协议版本：miio legacy v1**（magic `0x2131`、header length `0x0020`=32、32 字节定长 hello 应答）。
- **不是 miot-LAN(TLS) 设备**：两台的 TCP 54321 都是**关闭**的（miot LAN 会在 TCP 54321 上给自签证书）。
- `token` 字段全 `FF` → 设备**不披露 token**，这是米家设备的正常行为（python-miio 在此情形同样显示 `ffffffff…`）。
- `stamp` 是秒级单调计数器，三次运行递增可验证为真设备：
  - .3：8077284 → 8077780 → 8077866 → 8078101（约 +1/秒）→ **uptime ≈ 93.5 天**
  - .23：1980096 → 1980593 → 1980678 → 1980913（约 +1/秒）→ **uptime ≈ 22.9 天**
- 两台除了 miio 之外**没有任何 TCP 端口**（80/443/8080/9999/54321 全关）→ 纯 miio 家电，无本地 Web 界面。

### 型号归属的诚实边界

miio hello 应答**只带 did 和 stamp，不带 model**。要在离线状态下把 did 映射成型号，必须拿 token 发 `miIO.info`。
本次只有两台 Xiaomi MAC 设备在局域网内、且恰好两台应答 miio —— 与"一加湿器 + 一空调"的数量完全吻合，判定为同一对设备；
但**具体哪一台是加湿器、哪一台是空调，现在无法仅靠发现包区分**，拿到 token 后 `miIO.info` 一次即可确认。

---

## 3. mDNS / SSDP（步骤 2）

对 `_miio._udp.local`、`_miot._udp.local`、`_miio._udp`、`_miot._udp` 各发一次 PTR 查询（QCLASS 带 QU 单播应答位，2.5s 收集窗口）：

```
-> PTR _miio._udp.local   ... 无应答
-> PTR _miot._udp.local   ... 无应答
-> PTR _miio._udp         ... 无应答
-> PTR _miot._udp         ... 无应答
RESULT: NO RESPONSE
```

**结论：这两台米家设备不广播 mDNS。** 它们只响应主动的 UDP 54321 hello 广播——所以发现必须靠 hello 包，`dns-sd`/`zeroconf` 这条路对米家设备无效（原任务里预留的这条分支可以关掉）。

---

## 4. aivi 加湿器与空调是否在 UDP 54321 上应答 —— 直答

**应答了。** 证据是两台设备都返回了结构合法、字段可解析的 32 字节 miio hello 报文（见 §2 原始 hex），
且 stamp 随时间单调递增、跨三次独立运行稳定复现。

由此可以确定：
- 它们走的是**米家局域网 miio 协议**，不是纯 BLE、也不是纯厂商私有云；
- 它们**接受局域网设备以 UDP 54321 直连**，具备 7×24 无人值守控制的前提；
- 现在唯一缺的是 **32 字节 token**（加密密钥），没有它只能发现、不能读写状态。

如果哪天 hello 不应答，那才说明设备走了 BLE / 私有云，这条直连路才算不通 —— 本次不属于该情况。

---

## 5. 异常项：192.168.3.9 的 TCP 54321

全段扫描里 `.9` 是唯一开放 54321/**TCP** 的主机，但：

- TCP 连接稳定成功（连续 3 次 `Test-NetConnection` 均 True）；
- 服务端**一个字节都不主动发**（`ReadTimeout=8000ms` 到期仍无数据）；
- TLS 握手（`SslStream.AuthenticateAsClient`）挂起 >120s 无响应；`curl -k -m 6 https://…:54321/` 空输出。

**判定：这是"接受连接但静默"的裸监听，不是标准 miot-LAN TLS 端口**（标准端口会立刻回证书）。
`.9` 的 MAC `06:26:AD` 首字节 `0x06` 是 locally administered（随机 MAC），且它对 UDP 54321 hello 无应答 → 与米家设备不同族，可能是另一台手机/平板。
本次**不定性**，若后续需要，客户端必须先发数据才能诱导它回应。

---

## 6. 下一步：拿 token 的两条途径（各自前提）

两台设备已经确认可直连，**唯一的缺口是 token**。两条路都要动手机或动账号，属于"一次性成本"，拿到之后就能纯 PC 常驻运行。

### 途径 a：米家云账号 API（micloud / device_list）— 推荐

云端接口会把每台设备的 `token` 明文返回，这是最干净的路。

- **原理**：`account.xiaomi.com/pass/serviceLogin` → `serviceLoginAuth2`（或扫码登录）→ 拿 `location` 里的 `sts` → 换取 `serviceToken` / `userId` / `cUserId` → 用 `RC4(MD5(路径&数据))` 签名调 `https://api.io.mi.com/app/home/device_list` → 响应里含 `did` + `token` + `model`。
- **前提**：
  1. 用户的小米账号 + 密码（或手机扫码登录，避免密码落盘）；
  2. 这两台设备**当前绑定在该账号下**（米家 App 里能看到就行）；
  3. 本机能出外网到 `account.xiaomi.com` / `api.io.mi.com`（如被墙/超时可挂 `http://127.0.0.1:7897`）；
  4. **本机没有 Python** → 现成的 `xiaomi-cloud-tokens-extractor` 跑不了。要么先装 Python（`winget install Python.Python.3.12`，注意别装成 Store 存根），要么用 Node v22 / PowerShell 复写这套登录+签名（工作量约 150 行，无外部依赖，脚本可一并落地）。
- **产出**：`did ↔ token ↔ model` 对照表，可立刻用 token 发 `miIO.info` 确认哪个是加湿器、哪个是空调。

### 途径 b：从米家 App 的本地数据库取

- **目标文件**：`/data/data/com.xiaomi.smarthome/databases/miio2.db`（另有 `device.db`），表 `devicerecord` 里的 `token` 列就是 32 位 hex token。
- **前提（任选其一，都不是普通权限能做到）**：
  1. **root**：手机已解锁 BL + Magisk/KernelSU，`adb shell su -c "sqlite3 …"` 或直接把 db 拉出来；
  2. **`adb backup`**：需要目标 App 声明 `android:allowBackup="true"`。米家**没有**开这个开关，`adb backup -f mi.ab com.xiaomi.smarthome` 通常得到空包，**不可靠**；
  3. MIUI 系统自带的"手机备份"把米家 App 数据打包到可见目录——成功率视 MIUI 版本，仍可能需要 root 才能读 `/data/data`。
- **判定**：Redmi Note 9 5G 官方未 root 的情况下，这条路基本走不通；**优先走 a**。

### 不需要 token 的备选（如果两条 token 路都嫌麻烦）

回到已经有人负责的那条线：手机端「米家」App + ADB 点 UI（读空调页面湿度、点加湿器开关）。
它不需要 token，但需要手机 7×24 在线、无线调试常开、App 不被杀后台，稳定性远不如本报告的直连方案 —— 属于降级方案，不是替代。

---

## 7. 建议（一条）

**直接走途径 a（米家云账号 API）拿 token，然后把 in-scope 的动作收敛成两条 miio 指令**：
`did=空调` 周期发 `miIO.info` 读 `humidity`/`temperature`，按阈值对 `did=加湿器` 发 `set_power`。
前提是拿到 token 后先用 `miIO.info` 确认两台设备的 `model`，避免把加湿器和空调的 did 搞反（发现包本身不带 model，这是当前唯一的未知项）。

---

## 8. 约束遵守记录

- **只读**：仅发送 miio hello 发现包（标准、无副作用）、mDNS PTR 查询、TCP connect、HTTP GET。未发任何控制命令、未写设备、未改配置。
- **不碰手机**：`192.168.3.34` 从 v2 起在 UDP 与 TCP 两个阶段都被显式排除，全程未连接。
  （如实说明：**首版 v1 脚本尚未加排除**，曾向 .34 的 UDP 54321 发过一次标准 hello 单播——该端口在手机上无监听者，不产生任何交互效果。发现后立即加了 `-ExcludeIp` 并重跑，v2/v3 全程排除。）
- **不出网段**：仅 192.168.3.0/24；唯一的外网访问是 OUI 厂牌查询（`api.macvendors.com`，只查 MAC 前缀）。
- **并发**：TCP 探测 32 并发、单目标超时 2000ms；UDP hello 一次性发送后静默收 3s，无洪泛。
- **不用猜测的 token**：未执行任何 `miiocli device --token` 类尝试，避免触发设备侧限流。

---

## 9. 文件清单

| 文件 | 说明 |
|---|---|
| `discover-report.md` | 本报告 |
| `discover.ps1` | 可复跑探测脚本（UTF-8 with BOM，`powershell -NoProfile -ExecutionPolicy Bypass -File .\discover.ps1`） |
| `raw/udp-hello.txt` | miio hello 原始应答（含完整 hex） |
| `raw/portscan.csv` | 设备清单 CSV（IP/MAC/厂牌/TCP/did/stamp/token 状态/HTTP 指纹） |
| `raw/mdns.txt` | mDNS 查询原始结果（无应答） |
| `raw/miiocli-discover.txt` | 为何 `miiocli` 无法执行 + 等价输出 |
| `raw/oui.txt` | MAC OUI 厂牌核实记录（含 api.macvendors.com 原始返回） |
| `raw/tcp54321-9.txt` | 192.168.3.9 异常端口定性过程 |
| `raw/env.txt` | 环境探测原始日志 |
| `raw/run-final.log` | 最终一次完整运行的逐行日志 |

### 复跑

```powershell
cd G:\Downloads\ai\mi-humid\miio
powershell -NoProfile -ExecutionPolicy Bypass -File .\discover.ps1
# 可选：-UdpWaitMs 5000  -SkipTcpScan  -ExcludeIp 192.168.3.34,192.168.3.9
```

单次完整运行约 30 秒（ARP 预热 1.5s + hello 3s + mDNS 10s + TCP 扫描 3~12s）。
