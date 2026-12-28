# web/ —— 8088 网页服务（lan_serve.mjs）

`lan_serve.mjs` 是零依赖的 Node.js（≥18，ESM）HTTP 服务，一个进程同时提供：

| 路由 | 说明 |
|---|---|
| `GET /` | 家庭入口主页（卡片：家居控制面板 / 媒体库 / 下载面板 / 播放清单） |
| `GET /media` | 媒体库索引（`out/` 目录，支持 Range/206 拖动播放） |
| `GET /links` · `/links.txt` | 播放清单（HTML / 纯文本） |
| `GET /play/<name>` | 单文件 `<video>` 播放页 |
| `GET /dl` · `POST /dl` · `/dl/jobs.json` · `/dl/<id>` | 下载任务面板（http 直链 / magnet，单并发队列） |
| `GET /iot_control` | **家居控制面板**：网关温湿度/阈值/开关、加湿档位、合并设备表（米家+BLE，带筛选/搜索）、每设备详情入口 |
| `GET /iot_control/login` | 米家账号登录页（可选；登录能力来自 `miio/panel-auth.js`） |
| `GET /iot_control/device/<did>` | 设备详情页：控制矩阵 `recommended` 控件 + 只读读数（WiFi 走 miio，加湿器走命令文件） |
| `GET /api/panel/status` | JSON：网关 status/conf + 小米授权状态 + 合并设备列表 |
| `GET /api/panel/device?id=<did>` | JSON：单设备（含 matrix 可写/只读项）+ 当前读数 |
| `POST /api/panel/config` | 改湿度/温度阈值与 `auto_humidifier` / `auto_plug`（网关 `sed -i` + 回读校验） |
| `POST /api/panel/device/humidifier` | 写 `/var/run/humidctl.cmd`（`workmode=N` / `level=N`），daemon 执行 |
| `POST /api/panel/device/set` | 设备属性写入：WiFi 走 miIO `set_properties`，BLE 加湿器走命令文件 |
| `GET /api/panel/auth` · `POST /api/panel/auth/login/start` · `GET /api/panel/auth/login/status?id=` | 米家账号授权 / 登录（可选） |
| `GET /api/panel/devices` | 米家设备原始清单（云端或本地 `tokens.json`，已剥 token） |
| 其它 | `out/` 下静态文件（目录穿越已防） |

## 运行

```bash
node web/lan_serve.mjs 8088           # 端口默认 8088；静态根默认 ../out
node web/lan_serve.mjs 8088 /path/out # 可选：显式指定静态根
```

- 依赖：Node ≥ 18（ESM；`node:net` / `node:http` / `node:crypto` 等内置），**零 npm 依赖**。
- 日志：`../logs/lan_serve.log`（每请求一行：方法、路径、状态码、字节、耗时），启动时自动建目录。
- 端口被占用时直接 `exit 2`，**不会改端口**。
- 起服务的守护（可选）：Windows 计划任务每 5 分钟跑 `lan_serve_guard.ps1`（本仓库不包含该脚本，按自己环境自建即可）。

## 配置（`panel.conf.json`，**不进仓库**）

`web/panel.conf.json` 与脚本同目录，**含网关 telnet 凭据，务必不要提交**（`.gitignore` 已挡）。
模板见 `web/panel.conf.example.json`。字段：

| 字段 | 说明 |
|---|---|
| `gatewayHost` / `gatewayPort` | 小米多模网关 telnet 地址（默认 192.168.3.34 / 23） |
| `gatewayUser` / `gatewayPass` | 网关 telnet 帐号（出厂默认 `admin` / `admin`，自行改过请填实际值） |
| `panelAuth` | `miio/panel-auth.js` 的绝对路径（米家会话/登录；缺失时自动降级为占位） |
| `tokensFile` | `miio/tokens.json` 的绝对路径（设备清单 + 本地 token；**服务端用，不回传给浏览器**） |
| `matrixFile` | `miio/device-control-matrix.json` 的绝对路径（可选；默认同 `tokensFile` 同级目录） |
| `miioJs` | `miio/miio.js` 的绝对路径（可选；本地 miIO 控制用） |

也可以用环境变量覆盖：`PANEL_GW_HOST` / `PANEL_GW_PORT` / `PANEL_GW_USER` / `PANEL_GW_PASS`。

`tokens.json`（由 `miio/mihome_auth.js` 登录米家云生成）**同样不进仓库**（`.gitignore` 的 `tokens*.json` 已挡）。

## 鉴权（公网/隧道）

- **LAN / 回环直连免 token**（来源 IP 私网且无 `x-forwarded-for` / `cf-connecting-ip` / `x-real-ip`）。
- 经隧道或反代必须带 token：`?k=<token>`、请求头 `x-dl-token`，或已种下的 cookie `dlk`（成功一次种 30 天）。
- token 文件：`web/public_token.txt`（32 字符随机串，**不进仓库**）。
- 未配置 token 时公网请求返回 503；失败 10 次/5 分钟封该 IP 5 分钟；`POST /dl` 限 3 次/分钟。
- **面板授权策略**：**设备 token 存在 = 可控制本地设备**。`/iot_control` 不因「米家云端未登录」而跳转/拦截，
  只在页头提示并提供 `/iot_control/login` 链接；云端登录只用于「在线状态更准 / 非本地设备」。
  BLE 设备的在线判定 = 网关 5 分钟内收到过其广播（`humi_last_seen` / `sensor_last_seen`）。

## 网关侧依赖

面板的实时数据来自网关 telnet（`admin/admin`）：`cat /var/run/humidctl.status` 与 `/data/humidctl.conf`。
阈值/开关写入用 `sed -i` + `chmod 600` + 回读校验；加湿器手动控制写命令文件 `/var/run/humidctl.cmd`
（`workmode=N` / `level=N`，由 `humidctl` daemon 每秒检查并执行，详见 `gateway/humidctl/README.md`）。

## 已知限制

- **加湿器 4.3 目标湿度已隐藏**：设备不上报该值（status 的 `targethum43` 长期为 -1），写完也无法回读确认是否生效 → 详情页不显示该项的控件与只读读数；`POST /api/panel/device/set` 对 `4.3` 返回 400 `prop_hidden_4_3_not_reliable`。其余可写项：4.1 `workmode`(0–5)、4.2 `level`(1–100)、4.5 `timer`(1–65535)、4.6 `repeat`(0–255) 走命令文件；4.4 / 4.10 暂只读。
