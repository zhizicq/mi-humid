# gw3-bridge —— 用网关的 ESPHome btproxy 当 BLE 传输层

把小米多模网关（`192.168.3.34`，固件 1.5.7_0001 刷了 btproxy）上的
**ESPHome native API（明文 TCP 6053）** 包装成 GattTool `bridge` 的行协议，
这样 `ble/secure/` 的协议实现（19 步握手 / AES-128-CCM / 业务帧 / 写后等待）**一行不改**就能跑在网关的蓝牙上。

```
ble/secure/secure-ctl.js
   └─ transport-stdio.js   （行协议：W / R / QUIT  ↔  READY / OK W / OK R / N / ERR）
        └─ spawn: MI_BLE_BRIDGE=gw3  →  node ble/secure/gw3-bridge.js bridge <mac>
             └─ ble/gw3-bridge/gw3-bridge.js  +  esphome-api.js
                  └─ TCP 6053（ESPHome API：hello → connect → services → read/write/notify）
                       └─ 网关 btproxy → BLE → 加湿器 FF:FF:7B:02:1C:F2
```

## 文件

| 文件 | 说明 |
|---|---|
| `gw3-bridge.js` | 行协议前端（stdin/stdout）+ 握手/建链/映射/通知转发逻辑。`ble/secure/gw3-bridge.js` 是入口 shim |
| `esphome-api.js` | 最小 ESPHome native API 客户端：帧（`0x00`+varint len+varint type+protobuf）、varint/protobuf 编解码、hello/auth/ping、BLE 广播、device connect、GATT read/write/notify/error 分发 |
| `verify.js` | **最小端到端验证**：连 6053 → 扫到加湿器（RSSI/address_type）→ connect → 服务发现 → 读 uuid `0x0004` 固件版本（期望 `2.1.1_0006`） |
| `test/codec.test.js` | 帧/varint/protobuf/MAC/服务解析/handle 映射/行解析（14 条） |
| `test/e2e.test.js` | 真实子进程 + 假 ESPHome 服务器（7 条）：全链路、handle 重映射、address_type 重试、广播取 type、不可达退出、密码认证（含错误密码不泄漏） |
| `test/mock-esphome-server.js` | 测试用假 ESPHome 服务器（记录所有收到的请求） |
| `reference/api.proto` | 消息号/字段号来源（esphome `components/api/api.proto` 快照） |

## 行协议（与 `GattTool.exe bridge` 完全一致）

`transport-stdio.js` 只认以下几种行（见其头注释与 `test/transport.test.js`）：

| 方向 | 行 | 说明 |
|---|---|---|
| stdin → bridge | `W <handleHex> <hex>` | 写 value handle（WriteWithoutResponse） |
| stdin → bridge | `R <handleHex>` | 读 value handle |
| stdin → bridge | `QUIT`（或 stdin 关闭） | 断开设备 + 关 TCP + 退出 0 |
| bridge → stdout | `READY` | AUTH/建链/服务发现/订阅完成（失败在 stderr 打 `FATAL <scope>: ...` 并退出 1） |
| bridge → stdout | `N <handleHex> <hex>` | 设备通知（handle 用**我们侧**的值，映射回原号） |
| bridge → stdout | `OK W <handleHex>` | 写被受理（ESPHome 没回写完成响应时按 WWR 语义也回 OK，并在 stderr 记一行） |
| bridge → stdout | `OK R <handleHex> <hex>` | 读结果（空值就只有 `OK R <handle>`） |
| bridge → stdout | `ERR R <handleHex> reason att=0xNN` | 读失败（`att=0xNN` 供 `transport-stdio` 解析成 `BLE_READ_DENIED.attCode`） |
| bridge → stdout | `ERR W <handleHex> reason` | 写失败 |

stdout 只有协议行；诊断全在 stderr（`[gw3-bridge] ...`）。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `MI_BLE_BRIDGE` | 空 | **`gw3`**（或 `btproxy`/`esphome`）→ `transport-stdio` 用 `node ble/secure/gw3-bridge.js bridge <mac>` 代替 GattTool.exe |
| `MI_BLE_BRIDGE_CMD` | 空 | 任意同协议 bridge 的命令串（如 `node C:\\x\\my-bridge.js`），优先级低于 `MI_BLE_BRIDGE` |
| `GW3_HOST` | `192.168.3.34` | 网关 IP |
| `GW3_PORT` | `6053` | ESPHome native API 端口 |
| `GW3_API_PASSWORD` | 空 | ESPHome API 密码（没有就不要设；旧固件要，2026.1+ 已去掉密码认证）。**不打印** |
| `GW3_SCAN_SEC` | `2` | 建链前订阅广播的秒数（取 address_type / RSSI；0=不扫） |
| `GW3_ADDR_TYPE` | 自动 | 强制 BLE address_type（0 public / 1 random） |
| `GW3_CONNECT_TYPE` | `4` | `4`=CONNECT_V3_WITH_CACHE，`5`=WITHOUT_CACHE |
| `GW3_CONNECT_TIMEOUT_MS` | `9000` | 单次 connect 等待 |
| `GW3_SERVICES_TIMEOUT_MS` | `8000` | 服务发现等待 |
| `GW3_NOTIFY_ALL` | `1` | `0`=不主动订阅 notify 特征（默认全订） |
| `GW3_DEBUG` | 空 | `1`=把 ESPHome 协议流水打到 stderr |
| `MI_BLE_READY_TIMEOUT_MS` | `15000` | `transport-stdio` 等 `READY` 的超时（网关建链慢可调大） |
| `MI_BLE_BRIDGE` 时 `GW3_MAC` | `FF:FF:7B:02:1C:F2` | `transport-stdio` 会把 mac 作为 argv 传给 bridge（`bridge <mac>`） |

## 用法

```powershell
# 0) 最小端到端验证（不需要 MI_BLE_BRIDGE；直接驱动 esphome-api）
node G:\Downloads\ai\mi-humid\ble\gw3-bridge\verify.js 192.168.3.34 FF:FF:7B:02:1C:F2 6

# 1) 单独跑 bridge（交互式手工测行协议）
node G:\Downloads\ai\mi-humid\ble\gw3-bridge\gw3-bridge.js bridge FF:FF:7B:02:1C:F2
#   看到 READY 后输入：
#   R 0010            → OK R 0010 322e312e312e5f30303036   ("2.1.1_0006")
#   W 0021 0100       → OK W 0021
#   QUIT              → 退出

# 2) 用 ble/secure 走网关（先只读）
$env:MI_BLE_BRIDGE='gw3'; $env:GW3_HOST='192.168.3.34'
node G:\Downloads\ai\mi-humid\ble\secure\secure-ctl.js plan "records" --timeout 15000

# 3) 切档（开=42s / 关≤5s 的设备侧延迟，方向化等待）
$env:MI_WAIT_ON='90'; $env:MI_WAIT_OFF='30'
node G:\Downloads\ai\mi-humid\ble\secure\secure-ctl.js plan "toggle 2 | records" --timeout 90000
```

`secure-ctl.js` 的 `--gatt` 参数在 `MI_BLE_BRIDGE=gw3` 时不再需要（env 优先）。

## handle 映射（**不假设 0x0015 等**）

ESPHome / WinRT 的 GATT 句柄是运行时分配的，所以 bridge 的连接流程是：

1. `BluetoothDeviceRequest(CONNECT_V3_WITH_CACHE)` → **`address_type` 必须带**（`has_address_type=true`；ESPhome 缺了这个字段会直接 answer disconnected）；
2. `BluetoothGATTGetServices`（多批累积到 `BluetoothGATTGetServicesDone`）；
3. 用特征发现结果建映射（按 `short_uuid`，旧固件没有 `short_uuid` 时用 `uuid[high, low]` 反推）：

| 特征 `short_uuid` | 我们侧值 handle（auth/session 里的常量） | 备注 |
|---|---|---|
| `0x0004` | `0x0010` | 固件版本串（`readDeviceInfo` 读它） |
| `0x0010` | `0x0015` | 认证写（UPNP 通道） |
| `0x0019` | `0x0018` | 认证 notify |
| `0x0017` | `0x001b` |  |
| `0x0018` | `0x001e` |  |
| `0x001a` | `0x0021` | 业务写；CCCD = `0x0022` |
| `0x001b` | `0x0024` | 业务 notify；CCCD = `0x0025` |
| `0x001c` | `0x0027` |  |

- 每个特征的 CCCD（`0x2902`）按发现的描述符 handle 映射；找不到就用 `espValueHandle + 1`；
- 通知（`BluetoothGATTNotifyDataResponse.handle` 是 ESP 的 handle）**反查**回我们侧 handle 再打 `N`；
- 若服务里没有已知特征（映射为空）：打印警告并**直通**（identity），便于排查，但通知反查会退化为原 handle。
- 启动时对**所有** NOTIFY/INDICATE 特征发 `BluetoothGATTNotifyRequest(enable=true)`（session 自己也会写 CCCD `0x0022/0x0025`）。

## 启动时序（READY 之前）

1. TCP 6053 连接（6s）+ `HelloRequest` → `HelloResponse`（网关实测 `api=1.12`）
2. 若 `GW3_API_PASSWORD` 设置 → `AuthenticationRequest/Response`（旧固件有密码时必须；新版自动认证）
3. `DeviceInfoRequest`（1.5s, best-effort，仅日志）
4. `address_type`：`GW3_ADDR_TYPE` → 否则扫 `GW3_SCAN_SEC` 秒广播取 adv 的 `address_type` → 否则按 MAC 首字节高位推（`&0xC0 === 0xC0` → random 1，否则 public 0）
5. 建链：默认 `CONNECT_V3_WITH_CACHE(4)`；若第一次 `connected=false`，换另一种 `address_type` 重试一次（只有自动推断时才重试）
6. 服务发现 → 映射 → 订阅 notify → 打 `READY`
7. 之后每收到一行就处理：`W`→`gatt_write(response=false)`（1.4s 无响应视为已发出，回 `OK W`）；`R`→`gatt_read`（3.2s）；`QUIT`/EOF → disconnect + exit 0

**读不到/被拒时的线路**：`BluetoothGATTErrorResponse` → `ERR R <handle> esphome_gatt_error code=<n> att=0x<n>`。
`transport-stdio` 把它转成 `BLE_READ_DENIED`（带 `attCode` 与原始 reason）。

## 测试

```powershell
cd G:\Downloads\ai\mi-humid\ble\gw3-bridge
node --test "test/*.test.js"          # 21 条（codec 14 + e2e 7）
cd ..\secure
node --test "test/*.test.js"          # 107 条（含 test/gw3-transport.test.js 3 条真实子进程集成）
```

- e2e 里全是假 ESPHome 服务器（127.0.0.1 随机端口），**不碰真网关、不碰 BLE**；
- `gw3-transport.test.js` 走的是真实 spawn 链：`transport-stdio` → `MI_BLE_BRIDGE=gw3` → `gw3-bridge.js` shim → `esphome-api.js` → mock；
- **尚未在真网关上跑过完整 `plan "records"`**（等 ble-probe 确认 btproxy 上线 / handle 表后）：见下。

## 已知限制 / 未验证

| 项 | 状态 |
|---|---|
| 真网关 6053 连通 + 广播看到 `ffff7b021cf2` | ✅ ble-probe 已用 `gateway/btproxy/esphome-ble.js` 验证（`HELLO api=1.12`，RSSI -44 dBm） |
| 真网关 connect/services/read/write | ⬜ **待验**（需要 btproxy 空闲；本 bridge 已备好 `verify.js`） |
| 与 `ble-probe/esphome-ble.js` 的关系 | 那个脚本是**只订阅广播的探针**（126 行，无 connect/GATT 操作），不能直接当 transport；本目录按同一帧格式/消息号（66/67/93/7→8 等）重写了完整客户端。二者对 6053 的 HELLO/adv 解析结果已互相印证 |
| API 加密（Noise） | 不支持；服务端发 `0x01` 前缀时明确报 `ESPHOME_ENCRYPTED`（此时需在 btproxy 里关加密或换明文端口） |
| 单连接槽 | 网关的 bluetooth_proxy 连接槽有限；槽满/被别的主机占用时 connect 会被拒（打印 `connect 被拒 ... error=5`） |
| 固件差异 | 网关 btproxy 的 ESPHome 版本（api 1.12）**支持 `short_uuid`**（aioesphomeapi 注释：v1.12+）；更老固件走 `uuid[high,low]` 推导分支 |
| 写无响应 | 写 `W` 发的是 `response=false`（与 GattTool 的 WWR 一致）；ESPHome 通常仍回 `BluetoothGATTWriteResponse`，超时则以"已发出"回 `OK W` |
| 延时 | 设备侧执行延迟（开≈42s / 关≤5s）**与传输层无关**；`ble/secure` 的 `MI_WAIT_ON/OFF` 照旧生效 |

## 关键常量（来自 `api.proto`，`reference/api.proto` 可复核）

- 帧：`0x00` + varint(len) + varint(msgType) + payload；`0x01` = 加密。**len 只算 payload（不含 type）** —— 与网关 Go 实现 `gateway/btproxy/proto.go frame()` 一致；按「含 type」写会 **TCP 能连但 HELLO 永远不回包**（实测踩过）
- `HelloRequest=1` {client_info=1, major=2, minor=3} / `HelloResponse=2`
- `BluetoothDeviceRequest=68` {address=1, request_type=2, has_address_type=3, address_type=4}
- `BluetoothDeviceConnectionResponse=69` {address=1, connected=2, mtu=3, error=4}
- `BluetoothGATTGetServices=70/71/72`；`Read=73/74`；`Write=75/83`；`Notify=78/84`；`NotifyData=79`；`GattError=82`
- 广播：`Subscribe=66`、`Advertisement=67`、`RawAdvertisements=93`（`BluetoothLERawAdvertisement`: address=1, rssi=2 sint32, address_type=3, data=4）
- `CONNECT_V3_WITH_CACHE=4` / `WITHOUT_CACHE=5` / `DISCONNECT=1`

## 下一棒（给 ble-probe / 用户）

btproxy 空闲时按顺序跑：

```powershell
node G:\Downloads\ai\mi-humid\ble\gw3-bridge\verify.js
# 期望：OK 1/5 hello … / OK 2/5 广播 rssi=-44 … / OK 3/5 connect mtu=… / OK 4/5 services … / OK 5/5 read … "2.1.1_0006" → PASS

$env:MI_BLE_BRIDGE='gw3'; $env:GW3_HOST='192.168.3.34'; $env:GW3_SCAN_SEC='2'
node G:\Downloads\ai\mi-humid\ble\secure\secure-ctl.js plan "records" --timeout 20000
# 期望：REC siid=04 piid=01 val=01（或 00）等 8 条属性
```

## 连接生命周期（2026-12-27 增补）

- **退出必优雅**：`client.gracefulClose()` = 发 ESPHome `DisconnectRequest(5)` → `socket.end()` → 等 ~1.2s；`finish()` / `fail()` / SIGINT 都走它。
  否则 btproxy 1.1.1 会「一条连接挂住 → 之后所有新连接的 HELLO 都被饿死」（TCP 能连、0 字节回包；需 telnet 重启 30s）。
- **address_type 默认 0(public)**：加湿器 MAC 虽是 `FF:FF:7B:…`（看似 random static），实测是 public(0)；默认 0，失败再换 1 重试（`GW3_ADDR_TYPE` 可强制）。
- 网关模式（`MI_BLE_BRIDGE=gw3`）下 `lib/ble-secure-cli.js` 的 probe 直接返回 ok（本机 powershell scan 会误报 not_seen → `BLE_NO_ADVERTISEMENT`）。

## 2026-12-27 增补：连接槽查询 + 失败清残槽重试 + 全局单飞锁

- 启动时先发 `SubscribeBluetoothConnectionsFreeRequest(80)` → 读 `BluetoothConnectionsFreeResponse(81)`，stderr 打 `connections_free free=n/limit allocated=[...]`；若 allocated 含本设备 → 先发 `DISCONNECT(1)` 清残槽再连。
- connect 失败（含超时/`connected=false`，如 HCI `0x208` Connection Timeout）→ **先发 DISCONNECT(1) 再等 1.5s**，重试 `GW3_CONNECT_ATTEMPTS`（默认 2）次、间隔 `GW3_CONNECT_GAP_MS`（默认 5000ms）；地址类型按 `[0,1]` 轮换（`GW3_ADDR_TYPE` 可强制）。
- 全局单飞锁 `run-logs/gw3.lock` 现在 **所有 6053 使用者共用**（`gw3-bridge` / `verify.js` / `gateway/ble-env-read.js` / `gateway/ble-env-live.js`）：拿不到就**排队等**（`GW3_LOCK_WAIT_MS`，默认各自 8000/15000/20000/3000ms），等到后多等 2s（settle）再连；测试用 `GW3_NO_LOCK=1` 跳过。
- `gateway/ble-env-read.js` 的 telnet 自愈**默认关闭**（`GW3_AUTO_RESTART=1` 才开）：反复 `off/on` 会互相打断（ble-probe 实测），重启交给 ble-probe；自愈等待改为 30s（`GW3_RESTART_WAIT_MS`）。
- 观察：`verify.js` 22:58 曾 PASS（connect mtu=247，read 0x0010="2.1.1_0006"），但 23:01–23:02 `plan records` 的 connect 两次都超时（`connections_free 2/2`，无残槽）→ 非 6053 卡住，是加湿器 BLE 链路此刻没建起来（0x208 / 广播稀疏）。需要间隔后再试。


## 2026-12-27/28 实测增补（写路径 / 时序）

- **WWR 写不等 83**：`esphome-api.write(response:false)` 发完即返回（`{handle, noResponse:true}`）；只有 `response:true` 才等 `GATTWriteResponse`。否则每次写白等 timeout，19 步握手 26s+ → 设备 0x208 已掉线。
- **写方式按标准位图选**（`0x02 READ / 0x04 WWR / 0x08 WRITE / 0x10 NOTIFY / 0x20 INDICATE / 0x80 EXT`）：`response = (props & 0x08) !== 0 && (props & 0x04) === 0`。0x0015/0x0018/0x0021/0x0024/0x0027 都是 props 0x14 → WWR；只有 0x001b (0x98) 有 WRITE。
- **连接策略**：`GW3_WAIT_ADV_MS`（默认 45000，可 0 关）；adv 命中同毫秒 connect（`scanForAddress(..., {unsubscribeOnHit:false})`）；`connections_free` 查询挪到等广播之前；`GW3_CONNECT_TIMEOUT_MS` 默认 26000（必须 >20s）；失败 DISCONNECT + 等 `GW3_CONNECT_GAP_MS`（默认 7000）+ 最多 `GW3_CONNECT_ATTEMPTS`（默认 5）次，type 0/1 交替；窗到点用 `GW3_ATTEMPT_WINDOW_MS` 兜底。
- **实测**：`secured-ctl plan records` 23:52 连上第 1 次即成功（0x208 之前失败 12 次后第 13 次连上，也见过）；连上后设备 3–32s 就可能 0x208 断 → 握手要快。
