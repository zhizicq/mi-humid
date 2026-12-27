# 米家 ADB 取证报告（t1）— 状态：**部分完成，UI 取证被阻断**

## 结论摘要（实测，未编造任何坐标）

1. **ADB 通道已打通过**：`adb pair 192.168.3.34:37283 195157` → `Successfully paired [guid=adb-tc4tc6fmtwxogu4h-AHfhSJ]`；随后 mDNS 自动发现连接端口 **41213**，`adb devices` 状态为 `device`。
2. **用户给的 37187 / 37349 都是过期连接端口**，实测 `cannot connect … (10061)`。正确做法：配对后靠 `adb mdns services` 取 `_adb-tls-connect._tcp` 的实时端口。
3. 设备：**M2007J22C**（Redmi Note 9 5G，代号 cannon），Android 12 / SDK 31，MIUI V140（code 14），1080×2340 @440dpi；adbd 身份 `uid=2000(shell)`，**非 root**。
4. 米家：`com.xiaomi.smarthome`，**versionName 11.10.703**（versionCode 111017031）。
5. **阻断点**：连通约 2 分钟后，执行 `input keyevent KEYCODE_WAKEUP` / `82` / 一次上滑后，设备变 `offline`；此后 `41213` 变 RST，`adb mdns services` 中 192.168.3.34 完全消失，扫 30000-50000 零监听，5555 也 RST。
6. 手机**网络正常**：`ping 192.168.3.34` Success / ttl=64 / 4ms；ARP 中 MAC 仍为 `da-fe-66-69-76-ad`（同一台机，未换 IP）；全量 ping 扫描里 .34 一直在。
7. 自建 mDNS 查询 `_adb-tls-connect._tcp.local` 与 `_adb._tcp.local`：**只有 192.168.3.32 应答**，.34 不再广播 → 手机端「无线调试」已停止/关闭。
8. 结论：**不是网络问题、不是配对失效**（配对 key 已写入手机端，重开无线调试无需新配对码，只会换随机端口）。
9. **未取得任何设备卡片、湿度数值、开关节点坐标** —— 米家 App 一次都没被启动起来（启动前通道就断了）。这部分**无数据，不填占位假值**。
10. 需要用户做**一个动作**：手机「设置 → 更多设置 → 开发者选项 → **无线调试**」重新打开（若显示已开启，关一次再开），保持页面在前台、屏幕别自动锁。打开后本机脚本会自动发现并重连。

## 交付文件

| 文件 | 说明 |
|---|---|
| `G:\Downloads\ai\mi-humid\probe-report.md` | 本报告 |
| `G:\Downloads\ai\mi-humid\probe_mihome.ps1` | 续跑探针：自动 mDNS 解析/兜底端口扫描 → 唤醒解锁 → 起米家 → 截图 + `uiautomator dump` → 解析 `text/content-desc/bounds`（含中心点）→ 命中「加湿 / Aivi / 空调」的行导出 `hits.csv`。**无线调试一开，直接跑它即可拿到 t1 缺的全部数据** |
| `G:\Downloads\ai\mi-humid\adb_connect.ps1` | 队友 adbdiag 提供的连机器（mdns 解析 + 兜底扫描，成功打印 `SERIAL=<ip:port>`） |
| `G:\Downloads\ai\mi-humid\reconnect.log` | 每 8s 一次的 mDNS 轮询日志（20:01–20:10，全为 `no .34 mdns`） |
| `G:\Downloads\ai\mi-humid\device-info.txt` | 由探针脚本生成（当前尚未生成，因通道中断） |
| `G:\Downloads\ai\mi-humid\shots\00_unlock.png` | **0 字节**（`error: device offline` 当刻写入，无有效画面） |
| `G:\Downloads\ai\mi-humid\dumps\` | 空（未能执行任何 `uiautomator dump`） |

## 一、ADB 连通性（原始输出）

```
C:\Users\a3692\Tools\platform-tools\adb.exe
Android Debug Bridge version 1.0.41
Version 37.0.1-15733141
Installed as C:\Users\a3692\Tools\platform-tools\adb.exe
Running on Windows 10.0.26300
```

配对与连接：

```
> adb pair 192.168.3.34:37283 195157
Successfully paired to 192.168.3.34:37283 [guid=adb-tc4tc6fmtwxogu4h-AHfhSJ]

> adb mdns services
List of discovered mdns services
adb-tc4tc6fmtwxogu4h-AHfhSJ      _adb-tls-connect._tcp   192.168.3.34:41213
adb-8705032dfada6d30             _adb._tcp               192.168.3.32:5555
adb-8705032dfada6d30-GUETpk      _adb-tls-connect._tcp   192.168.3.32:35793

> adb connect 192.168.3.34:41213
connected to 192.168.3.34:41213

> adb devices -l
192.168.3.34:41213                                    device product:cannon model:M2007J22C device:cannon transport_id:2
adb-tc4tc6fmtwxogu4h-AHfhSJ._adb-tls-connect._tcp     device product:cannon model:M2007J22C device:cannon transport_id:1
```

失败过的旧端口（记录以备复盘）：

```
> adb connect 192.168.3.34:37187
cannot connect to 192.168.3.34:37187: 由于目标计算机积极拒绝，无法连接。 (10061)
> adb connect 192.168.3.34:37349
cannot connect to 192.168.3.34:37349: 由于目标计算机积极拒绝，无法连接。 (10061)
> adb connect 192.168.3.34:5555
cannot connect to 192.168.3.34:5555: 由于目标计算机积极拒绝，无法连接。 (10061)
```

## 二、设备信息（`getprop` / `wm` / `id` 实测）

| 项 | 值 |
|---|---|
| ro.product.model | `M2007J22C` |
| ro.product.brand | `Redmi` |
| ro.product.device | `cannon` |
| ro.build.version.release | `12` |
| ro.build.version.sdk | `31` |
| ro.miui.ui.version.name | `V140` |
| ro.miui.ui.version.code | `14` |
| wm size | `Physical size: 1080x2340` |
| wm density | `Physical density: 440` |
| shell 身份 | `uid=2000(shell) gid=2000(shell) groups=…,3003(inet),… context=u:r:shell:s0` |

## 三、米家 App

| 项 | 值 |
|---|---|
| 包名 | `com.xiaomi.smarthome` |
| versionName | `11.10.703` |
| versionCode | `111017031`（minSdk=24, targetSdk=36） |

## 四、阻断事件（原始输出）

```
> adb shell input keyevent KEYCODE_WAKEUP     # 无输出
> adb shell input keyevent 82                 # 无输出
> adb shell input swipe 540 1900 540 700 220  # 无输出
> adb exec-out screencap -p > 01_unlock.png
error: device offline                          # 该 png 落盘 0 字节

> adb connect 192.168.3.34:41213
cannot connect to 192.168.3.34:41213: 由于目标计算机积极拒绝，无法连接。 (10061)

> adb mdns services        # 192.168.3.34 已消失
> ping 192.168.3.34        # Success, ttl=64, 4ms（手机在线）
> TCP 扫 192.168.3.34:30000-50000 → 无任何监听；5555 → RST
> TCP 扫 192.168.3.34:1-29999（tmo 700ms）→ 无任何监听
```

19:57 之后到 20:35 每 7–8s 采样 mDNS 一次，**192.168.3.34 一次都没回来**（`reconnect.log`、以及多次前台轮询 `STILL_MISSING`）。队友 adbdiag（t6）独立复现同一结论：adbd 无监听、mDNS 无广告、不会自愈。

## 五、为什么这不是"再试一次就能通"

- 配对是**一次性码**，但配对结果（授权 key）已持久化在手机上；判断依据是 `Successfully paired ... [guid=…]` 返回后立即连通成功。
- 端口每次开关无线调试都会重新随机：37187 → 41213 → ? 。**硬编码端口必然失败**，必须 mDNS 发现。
- mDNS 广告消失 = 无线调试服务不在跑，这是**手机侧开关状态**，本机侧任何重试都无效。

## 六、用户动作（一条）

> 手机 → 设置 → 更多设置 → 开发者选项 → **无线调试**：关一次再打开（或直接打开），保持该页面在前台，别让屏幕自动锁。无需再给端口/配对码。

## 七、恢复后如何一次跑完 t1 剩余取证

```powershell
powershell -ExecutionPolicy Bypass -File G:\Downloads\ai\mi-humid\probe_mihome.ps1
```

脚本行为：
1. `adb mdns services` 找 `192.168.3.34:<port>` → connect → 校验 `device`；mDNS 无广告时兜底扫 30000-62000 并逐个 connect。
2. 写 `device-info.txt`（model/brand/release/sdk/miui/id/wm size/wm density/米家版本）。
3. `KEYCODE_WAKEUP` → 检查 `mCurrentFocus`/`mDreamingLockscreen`；命中锁屏则 `82` + 上滑；仍有密码锁则退出码 3（**不猜密码**）。
4. `monkey -p com.xiaomi.smarthome -c android.intent.category.LAUNCHER 1` → 等 6s。
5. 连续抓 `Pages` 屏（默认 3）：每屏 `screencap` 存 `shots/pageNN.png` + `uiautomator dump` 拉回 `dumps/pageNN.xml`，屏间 `input swipe 540 1800 540 600 300` 翻页。
6. 解析 XML 的 `text`/`content-desc`/`bounds` 并算中心点，过滤 `加湿|Aivi|aivi|空调` → 打印表格 + 写 `hits.csv`；同时打印首页**全部**带文本节点，便于人工找设备卡片与房间 tab。

之后仍需人工（脚本不含）：点进空调页读「湿度」节点、点进 aivi 加湿器页读电源节点与目标湿度 —— 这几步要用上表里的中心点坐标，且**只读不点开关**。

## 八、附：本阶段遵守的硬约束

未 root、未刷机、未装任何 APK；未执行任何开/关设备的动作；未点购买/绑定/解绑/删除；除无线调试与屏幕唤醒外未改手机设置。
