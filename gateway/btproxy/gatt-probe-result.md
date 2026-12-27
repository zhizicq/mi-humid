# 网关 btproxy 上的 GATT 探测结果（重启前 22:24–22:25，只读）
设备：FF:FF:7B:02:1C:F2（AIVI 智能加湿器 JS03）
路径：PC → ESPHome API (192.168.3.34:6053) → btproxy 1.1.1 → /dev/ttyS1 → 加湿器

## 连接
- `BluetoothDeviceRequest` addr=0xffff7b021cf2, request_type=5 (CONNECT_V3_WITHOUT_CACHE), addrType=0
- **CONNECTED** mtu=247 err=0  elapsed: 5807ms（第一次 10511ms）

## 服务/特征表（ESPHome 报的 handle 就是 value handle，与 GattTool 一致）
| svc handle | svc UUID | chr handle | chr UUID | props |
|---|---|---|---|---|
| 0x0001 | 0x1800 (GAP) | 0x0003 / 0x0005 | 0x2a00 / 0x2a01 | 0x2 / 0x2 |
| 0x0006 | 0x1801 (GATT) | 0x0008 (0x2a05, CCCD 0x0009) / 0x000b (0x2b29) / 0x000d (0x2b2a) | | 0x20 / 0xa / 0x2 |
| **0x000e** | **0xfe95** | 0x0010 (0x0004, read) | | 0x2 |
| | | 0x0012 (0x0005) CCCD 0x0013 | | 0x12 |
| | | **0x0015 (0x0010)** CCCD **0x0016** | | 0x14 |
| | | **0x0018 (0x0019)** CCCD **0x0019** | | 0x14 |
| | | 0x001b (0x0017) CCCD 0x001c | | 0x98 |
| | | 0x001e (0x0018) CCCD 0x001f | | 0x94 |
| | | **0x0021 (0x001a)** CCCD **0x0022** | | 0x14 |
| | | **0x0024 (0x001b)** CCCD **0x0025** | | 0x14 |
| | | 0x0027 (0x001c) CCCD 0x0028 | | 0x14 |

结论：**ESPHome 侧 handle == GattTool 的 value handle（decl+1）**，`0x0015/0x0018/0x0021/0x0024` 与 CCCD `0x0016/0x0019/0x0022/0x0025` 可直接照搬。

## 读
- `READ handle=0x0010`（char 0x0004）→ `322E312E315F30303036 00…` = **"2.1.1_0006"** ✔ 证明经网关能读 GATT
- `READ handle=0x0015`（char 0x0010，props 0x14 仅写+通知）→ `GATT_ERROR 0x1`（不可读，预期）

## ⚠️ 运维注意（实测踩坑）
- 探测脚本若**没有发 `BluetoothDeviceRequest type=1 (DISCONNECT)` 就退出**，后来 6053 变成「TCP 能连、**accept 后不回 hello**」（客户端 5–6s EOF）；syslog 只有 connected/EOF、无错误；`ps`/`netstat`/MemFree 都正常。
- 恢复：telnet → `sh /data/gw3-btproxy.sh off; sleep 3; sh /data/gw3-btproxy.sh on`（30s 内恢复，pid 变新）。
- `esphome-gatt.js` 已改为**超时也先发 DISCONNECT**，GATT_ERROR 后立即收尾。