# 更正记录：`GattTool.exe bridge` 业务 handle **本来就是通的**（我误读了死代码）

> **结论更正（2026-12-11 22:33）**：本文最初写「bridge 写路径只认 0x0015/0x0018，业务层跑不了」——**错了**。
> 我当时只读了第一处命中 `ERR write unknown_handle` 的函数，那是**已废弃的 `CmdBridgeV1`**（没有任何 `case` 分派到它）。
> 真正被调用的是 `CmdBridge`，它**按 map 动态路由**（`slots.Find(x => x.Val == hnum)` / `x.Cccd == hnum`），
> 所以 `0x0021 / 0x0022 / 0x0024 / 0x0025` 全部可写、可订阅。保留此文件是为了留纠错痕迹。

## 事实（22:29:07 重建的 `GattTool.exe`，46,080 B）

| 位置 | 内容 |
|---|---|
| `case "bridge"` | 解析 `--idle` / `--loopback` / `--subscribe-all`，调用 **`CmdBridge`** |
| `CmdBridge:1018` | 遍历所有 notify-capable 特征 `AttachNotify(s.Char, s.Val)` —— 不是只挂认证两条 |
| `CmdBridge:1117-1118` | 写路径 `byVal = slots.Find(x => x.Val == hnum)` / `byCccd = slots.Find(x => x.Cccd == hnum)` —— 动态路由 |
| `CmdBridge:1165` | 只有 handle 真的不在 map 里才 `ERR write unknown_handle` |
| 旧版 `CmdBridgeV1` | **已被删除**（连同里面 `if (h == h10) target = c10;` 那段硬编码白名单） |

ble-probe 的复测（不带任何开关）：
```
READY
OK W 0021   → N 0021 01 00 00 00 68 …
OK W 0022   (订阅 0x001a)
OK W 0024   → N 0024 00 00 03 00
OK W 0025   (订阅 0x001b)
ERR write unknown_handle 00ff   ← 只有不在 map 里才报
```

结论：**CCCD 是「按需路由」的，不需要 `--subscribe-all`；Node 侧不用改。**

## 我犯的方法错误（记下来）

> **先确认符号被谁调用（`grep 'case "'` / 调用点），再判断代码路径。**
> 同名/近名函数共存（`CmdBridgeV1` vs `CmdBridge`）时，只读第一处命中必然误判。
> 这次代价：第 6 轮窗口被我的错误结论浪费（22:28:21–22:31:20）。

## 解锁后（=现在）怎么跑

Node 侧 `ble/secure` 已 75/75 全绿，直接四条命令：

```bat
cd /d G:\Downloads\ai\mi-humid\ble\secure
node secure-ctl.js read 4.1,4.8,4.9 --timeout 7000      :: 期望 4.8≈88、4.1=当前档位
node secure-ctl.js toggle 5 --timeout 10000             :: 期望 RESULT ok=1 … verified=readback、exit 0
node secure-ctl.js read 4.1 --timeout 7000              :: 期望 4.1=5
node secure-ctl.js toggle 0 --timeout 10000             :: 按第 1 步原值复位
node secure-ctl.js read 4.1 --timeout 7000              :: 期望 4.1=0
```

判据：`toggle` 成功 = 退出码 0 + `RESULT ok=1 target=<v> observed=<v> verified=readback`；
失败 = 退出码 5 / `BLE_WRITE_NOT_APPLIED` → **立刻按原值复位**，不重试第三次。

若真机仍报 `ERR write unknown_handle 0021`，把 stderr 里那行 `AVAILABLE value: … ; cccd: …` 原样交回——
那行会直接告出设备实际枚举到的 handle，用来判断是 map 漏了还是 handle 偏了。
