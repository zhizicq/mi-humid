# 8088 网页控制面板：米家授权检查 + 自动跳转登录 + 设备状态（只读研究报告）

> 任务：只读研究，**未改 8088、未启动登录、未拉新 token**。所有结论来自现有代码与既有实测记录。
> 对象：`G:\Downloads\ai\mi-humid\miio\mihome_auth.js`（614 行）+ `miio/tokens.json` + `FINAL-REPORT.md`/`README.md` 中的既有实测
> 参考：8088 现有服务是 `C:\Users\a3692\.dsh-qqbot\workspace\tools\lan_serve.mjs`（媒体库/下载页，非项目内文件），只读看过入口与路由，未改动。

---

## 0. 先说结论（给网页后端的 TL;DR）

| 主题 | 现状 | 结论 |
|---|---|---|
| 登录后存了什么 | **只在内存里**：`jar` CookieJar + 局部 `ctx={userId,ssecurity,serviceToken,...}`；**没有持久化 ssecurity/serviceToken** | `tokens.json` 只有设备 token/beaconkey，**不含会话凭据**。网页后端要复用授权，必须自己把 `ctx` 存在进程内存（或新增 session 文件） |
| 有没有过期时间字段 | **没有**。代码里没有任何 `expires/expiry/JWT exp`；`timeout` 是二维码/loginUrl 的轮询窗口（秒），不是账号会话有效期 | 只能**探活**（调一次云 API 看是否 401 / code≠0）来判断 |
| 轻量探活 API | 推荐**直接复用** `POST /app/home/device_list`（data 最小化 `{"getVirtualModel":false,"getHuamiDevices":1}`）——**只读**，且返回的面板本来就要显示设备列表 | 一次调用同时完成「授权检查 + 设备列表」；可加 30–60s 缓存 |
| 过期长什么样 | 未观测到“过期”响应的 body；已有实测：无凭据请求 `device_list` → **HTTP 401（33 字节）**；`callApi` 对非 200 直接抛 `HTTP xxx` | 判定：**HTTP 401/403 → 需要重新登录**；HTTP 200 但 `code && code !== 0` 也视为失败（如认证类 code） |
| 自动登录 | `loginViaQr()` 已有：`GET account.xiaomi.com/longPolling/loginUrl` → 打印 `loginUrl` → 轮询 `lp` → 拿 `ssecurity` → GET `location` 换 `serviceToken` | **可以改成一键**：拆成 `start`（返回 `loginUrl`/`qr`/`lp`/`timeout`）+ 后台轮询 + `status` 查询。关键前提：把内部函数导出或把轮询放进后台任务 |
| 二维码 | 小米的 `longPolling/loginUrl` 响应里带 `qr`（二维码图片 URL）与 `loginUrl`；**当前代码只用了 loginUrl/lp/timeout，没用 qr**；项目里**没有现成 QR 库**（package.json 零依赖，node_modules 里没 qrcode） | 页面直接展示小米返回的 `qr` 图片 URL 最简单；或者给 `loginUrl` 套一个纯 JS QR 库（如 qrcode-generator）/浏览器端生成 |
| 设备状态 | `device_list` 返回 10 台；**4 台 WiFi 可本地 miio 直查**（空调/插座3/插座4/网关），其余（2 扫地机、电视、温湿度计、加湿器、手环）靠云端缓存或网关 BLE | 面板应返回「云端字段 + 本地探活结果 + 最近读数」三层 |

---

## 1. 当前授权存哪 / 怎么判断过期

### 1.1 登录后拿到什么（都在内存）

`loginViaQr()`（mihome_auth.js:334-376）：

```js
// 返回
{ userId, ssecurity, cUserId, location }      // location 是换 serviceToken 的 URL
```

主流程 `main()`（mihome_auth.js:519-537）：

```js
const r = await loginViaQr();
const serviceToken = (await http(r.location, {}), jar.get('serviceToken')); // GET location 后从 CookieJar 取
ctx = { ...r, serviceToken };   // 内存对象，传给 callApi 用
```

所以 `ctx` 的四个关键字段是：

| 字段 | 来源 | 用途 |
|---|---|---|
| `userId` | 长轮询应答 | Cookie `userId=`、拼设备列表请求、文件顶层 `userId` |
| `ssecurity` | 长轮询应答 | 生成 nonce/signature 的核心密钥（`signedNonceOf` 等） |
| `serviceToken` | GET `location` 后的 `Set-Cookie: serviceToken` | 放进 Cookie 头给 api.io.mi.com |
| `region` | 默认 `cn`（`REGIONS = ['cn','de','sg','us']`，line 450） | 决定 api 域名 |

**Cookie**：模块级全局 `jar = new CookieJar()`（mihome_auth.js:137-149, 161）；`http()`（:166-201）在每次响应后 `jar.update(res.setCookies)`，并在请求时自动把 `jar.header()` 放 `Cookie`。**它是进程内存对象**（`Map`，没有写盘），进程退出即丢。

### 1.2 落盘了什么：`tokens.json`

`main()` 的写盘代码（mihome_auth.js:578-586）：

```js
const payload = {
  _warning: '包含设备 token，等同设备控制权，勿外传、勿入 git、勿贴聊天',
  _created: new Date().toISOString(),
  region, userId, count: devices.length, devices,   // devices 每个含 did/token/model/name/localip/mac/isOnline/pid/... + 云端原始字段（extra.fw_version、parent_id 等）
  // 历史版本另追加了 _updated / _rebind_note / _gatewayNote / _plug4Note 等说明字段
};
fs.writeFileSync(args.out, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
```

**明确结论：`tokens.json` 里没有 `ssecurity`、没有 `serviceToken`、没有 cookies。** 全仓搜索 `ssecurity|serviceToken` 只命中 `mihome_auth.js` / `auth-selftest.js` / `raw/token_extractor-py.txt`（参考源码），没有任何存盘文件。`userId` 只是账号 id，不是会话凭据。

> 推论：**现在没有任何东西能用来“检查授权是否过期”**——必须先在网页后端（或一个常驻进程）里把登录后的 `ctx` 保存下来。最小改动：内存保存（面板服务常驻期间有效，重启后需重新登录）；跨重启则新增 `miio/session.json`（0600、加 `.gitignore`）。

### 1.3 怎么判断“过期”

**没有本地有效期字段**：
- 代码里没有 `expires`/`expiry`/JWT `exp`；
- 长轮询应答里的 `timeout` 是 `longPolling/loginUrl` 的**登录窗口**（默认 300 秒，`loginViaQr` :361 用的 `(d.timeout||300)+30` 秒），不是会话有效期；
- `loginViaPassword` 返回的也是 `{userId, ssecurity, cUserId, location, serviceToken}`，没有时间字段。

**只能靠调云 API 探活。** 判定/推荐：

| 探活方式 | 请求 | 说明 |
|---|---|---|
| **推荐**：`POST /app/home/device_list` | `data={"getVirtualModel":false,"getHuamiDevices":1}` | 只读；返回面板本来就要的设备列表；`callApi()`（mihome_auth.js:297-330）完成 RC4 签名。缺点：比 gethome 稍大，建议 30–60s 缓存 |
| 备选：`POST /app/v2/homeroom/gethome` | `data={"fg":true,"fetch_share":true,"fetch_share_dev":true,"limit":300,"app_ver":7}` | 只读、更轻；参考 `raw/token_extractor-py.txt` :102-106 |
| 不建议：`miotspec/prop/get` | 需要具体设备 did/siid/piid | 依赖设备且更重；探活不必 |

**调用方式**（可直接 require）：

```js
const auth = require('./miio/mihome_auth.js');   // 导出见 §6
// ctx 需要 { userId, ssecurity, serviceToken }
const auth.p = auth.callApi(ctx, 'cn', '/home/device_list', { getVirtualModel: false, getHuamiDevices: 1 });
```

**`callApi` 的错误形态**（mihome_auth.js:323-326）：

```js
if (res.status !== 200) {
  const e = new Error(`HTTP ${res.status} ${redact(res.text).slice(0,200)}`);
  e.status = res.status;
  throw e;
}
```

- 非 200 时 `e.status` 是 HTTP 状态码；
- 实测（t8 `--check`，无凭据直接 POST）：`https://api.io.mi.com/app/home/device_list` → **HTTP 401（33 字节）**；
- 200 时 `callApi` 解密后返回 JSON；`fetchDevices`（:462-465）检查 `r.code && r.code !== 0` 视为失败并换 region。
- **推荐判定逻辑**：

```
authOk(ctx):
  try:
    r = callApi(ctx, region, '/home/device_list', {getVirtualModel:false, getHuamiDevices:1})
    if r.code && r.code !== 0: return {ok:false, reason:'cloud_code_'+r.code}   // 认证失败/风控
    return {ok:true, list:r.result.list}
  catch e:
    if e.status === 401 || e.status === 403: return {ok:false, reason:'unauthorized', needLogin:true}
    网络错误 → {ok:false, reason:'network', needLogin:false}   // 不要误判为未登录
```

> 注意：`callApi` 遇到非 200 抛异常前不会解密响应体，所以过期 body 的确切结构目前**没有实测样本**；上面只依赖 HTTP 状态（401）和 `code` 字段，这是现有代码已经在用的判据。**不要把网络故障误判成“未授权”**（否则会把用户赶去重登）。

**`--check`**（:508-517）只测网络连通性，不带凭据，不能用来判断登录状态。

---

## 2. 自动登录流程（QR / 浏览器授权）

### 2.1 现有 `loginViaQr` 做了什么（:334-376）

1. `GET https://account.xiaomi.com/longPolling/loginUrl`，查询参数（:336-345）：

| 参数 | 值 |
|---|---|
| `_qrsize` | `480` |
| `qs` | `?sid=xiaomiio&_json=true` |
| `callback` | `https://sts.api.io.mi.com/sts` |
| `_hasLogo` | `false` |
| `sid` | `xiaomiio` |
| `serviceParam` | （空） |
| `_locale` | `zh_CN` |
| `_dc` | `Date.now()` |

2. 响应（去掉 `&&&START&&&` 前缀后 JSON，`stripAndParse` :204-209）包含：
   - `qr`：二维码图片 URL（**现有代码没有用**；参考 `raw/token_extractor-py.txt` :655-660）
   - `loginUrl`：让用户在浏览器打开的登录页
   - `lp`：长轮询 URL
   - `timeout`：窗口秒数（默认 300）

   实测生成的 `loginUrl` 形态：`https://<ak|c3>.account.xiaomi.com/longPolling/login?ticket=lp_xxx&dc=<ak|c3>&sid=xiaomiio&ts=<ms>`

3. 打印 `loginUrl`，然后循环 `GET d.lp`（15s 超时）直到 HTTP 200，`sleep 1200ms` 重试；截止时间 `(timeout||300)+30` 秒（:361-370）。
4. 200 的响应 JSON 必须有 `ssecurity` + `location`，否则报错；返回 `{userId, ssecurity, cUserId, location}`（:371-375）。
5. `main()` 里再 `GET r.location`（自动跟 302，`http()` 负责）→ 从 `jar` 取 `serviceToken`。
6. 之后可正常 `callApi`。

**参数要点**：没有 `csid` 这种东西需要用；固定 `sid=xiaomiio`，登录本身是全局 `account.xiaomi.com`，**region 只影响之后 API 域名**：`cn` → `https://api.io.mi.com/app`，其他 → `https://<region>.api.io.mi.com/app`（`apiBase` :273-275）。`_locale` 可改 `zh_CN`/`en_GB`。

### 2.2 能不能从网页一键发起？

**能**，但要注意 `mihome_auth.js` 现状的限制：

- `loginViaQr()` / `loginViaPassword()` / `fetchDevices()` / `fetchBeaconKey()` **都没导出**（`module.exports` :604-607 只有底层函数，见 §6）；
- `loginViaQr()` 内部用 `console.log` 打印 URL 并**阻塞轮询 300 秒**——不能直接放进 HTTP 请求处理器里（请求会挂 5 分钟）；
- `jar` 是模块级全局，同一时刻只适合**一个**登录流程（单用户面板没问题；并发两个登录会互相污染 cookie）。

**推荐改法**（给实现者，不在本次改动范围）：

1. 在 `mihome_auth.js` 增加并导出两个小函数（或网页后端自己写）：
   - `startQrLogin()`：只做第 1 步的 `GET longPolling/loginUrl`，**返回** `{ loginUrl, qr, lp, timeout }`（不要打印）；后端把 `lp` 留在服务器内存，**不要把 lp 发给浏览器**（它相当于一次登录会话句柄）。
   - `pollLoginOnce(state)`：用保存的 `lp` 发一次 `GET`（可给短超时如 10s），200 且含 `ssecurity+location` 就继续 `GET location` 取 `serviceToken`，组装 `ctx` 存到后端内存并返回成功。
2. 网页后端 API（见 §4）：
   - `POST /api/panel/auth/login/start` → 调 startQrLogin → 返回 `{ loginId, loginUrl, qrUrl, expiresAt }`；
   - 服务端用 `setImmediate`/后台循环轮询 `lp`（或前端每 2–3 秒调 `/status` 时由后端顺手做一次轮询）；
   - `GET /api/panel/auth/login/status?id=loginId` → `{ state: 'pending'|'ok'|'expired'|'error' }`；
   - `state==='ok'` 后前端 `location.reload()` 或跳回面板。
3. **前端“自动跳转到米家登录页”**：当 `GET /api/panel/auth` 返回 `{ok:false, needLogin:true}` 时，页面可以直接 `window.location.href = loginUrl`（由 start 接口拿到）；小米登录完成后会自动回到 `callback`（sts.api.io.mi.com/sts）——但网页轮询状态在后台即可完成，用户点完不用管那个回调页面。

**二维码**：
- 小米返回的 `qr` 字段就是二维码图片的 URL（可直接 `<img src=qrUrl>` 显示，或后端代理拉取成 dataURL 防跨域/CSP）；
- 或对 `loginUrl` 生成二维码：项目**没有 QR 库**（`package.json` 零依赖，`node_modules` 里也没有 `qrcode*`）。可选：浏览器端加载一个纯 JS QR 生成器（如 `qrcode-generator`），或在服务端放一个单文件 QR 编码器（无依赖版本）。**不要**把 loginUrl 发到第三方在线 QR 服务（那是登录授权链接）。

**注意**：`loginUrl` 是「登录授权链接」，不是 token/密码；但它 300 秒内可被任何人拿去登录，所以不要写进访问日志（`lan_serve.mjs` 的日志会记录 `urlPath.split('?')[0]`，即只记路径不记 query，安全；新接口的 `loginUrl` 不要出现在日志里）。

---

## 3. 设备状态：用 device_list + 本地直查

### 3.1 现在 `device_list` 返回的 10 台（2026-12-28 快照，token 一律不显示）

| # | did | model | name | localip | isOnline(云) | pid | fw | 类型 / 可直查性 |
|---|---|---|---|---|---|---|---|---|
| 1 | 540900688 | `xiaomi.tv.eaffh1` | 客厅的小米电视 | 192.168.3.27 | true | 0 | 4.6.1_0285 | WiFi 设备，有线 IP 但本项目**未验证** miio 54321，按云端/待测 |
| 2 | 1058968818 | `xiaomi.vacuum.c103` | 米家扫拖机器人3C 增强版 | 192.168.1.11 | true | 0 | 4.3.5_0046 | 另一网段（192.168.1.x）→ 不能直连；云端 |
| 3 | 1150142540 | `xiaomi.vacuum.c103` | 云禧 | 192.168.0.100 | false | 0 | 4.3.5_0041 | 另一网段 + 离线 → 云端 |
| 4 | 407152163 | `xiaomi.aircondition.c17` | 米家新风空调（1.5匹） | 192.168.3.3 | true | 0 | 2.3.0 | **本地 miio（miot）直查**：`get_properties` 4.9 湿度 / 4.7 温度 / 2.1 开关 / 2.2 模式 |
| 5 | 697088065 | `cuco.plug.v3` | 米家智能插座3 | 192.168.3.23 | true | 0 | 1.1.3 | **本地 miio（miot）直查**：`set_properties` 2.1 开关；只读可查 11.2 功率 / 12.2 温度 |
| 6 | blt.3.1obj8cvf50000 | `miaomiaoce.sensor_ht.t2` | 温湿度计 | — | true | 6 | 2.1.1_0159 | BLE；数据走网关（192.168.3.34:6053 / MiBeacon），也可云缓存 |
| 7 | blt.3.1r39hls54co03 | `szxzh.humidifier.js03` | AIVI 智能加湿器JS03 | 2408:……（被截断前缀，不是可用 IP） | false | 6 | 2.1.1_0006 | BLE；当前控制走 **UI（ADB 点米家）** 或网关 BLE；云端 isOnline 恒 false 不代表没电/没连接 |
| 8 | huami.39874/AAAAC12XT88467 | `hmpace.watch.v7nfc` | 小米手环7 NFC版 | — | false | 6 | — | BLE 手环；只云端展示即可 |
| 9 | 332614408 | `lumi.gateway.mgl03` | 网关 | 192.168.3.34 | true | 0 | 1.5.7_0001 | **本地 miio 直查**（UDP 54321，token 在 `gateway-token.txt`）；同时是 BLE 网关（humidctl / BT proxy） |
| 10 | 2278517622 | `xiaomi.plug.04` | 小米智能插座4 | 192.168.3.35 | true | 0 | 1.0.5_0038 | **本地 miio 直查**（miot：`get_properties`+`set_properties`，坐标待 miio-probe 实测确认） |

**本地可直查（UDP 54321）**：**空调 192.168.3.3、插座3 192.168.3.23、插座4 192.168.3.35、网关 192.168.3.34**（4 台）。
- 它们都来自 `tokens.json` 的 token（`token` 为 32 hex），经 `lib/rpc.js`/`miio.js` 的 miio UDP 协议直连；
- 空调/插座3 实测 `get_prop` 不被支持（-5301/-9999），必须用 **miot `get_properties` + `{did,siid,piid}`**（详见 `device-identify.md`、`humidity-source.md`）。

**只能云端 / 非直连**：
- 扫地机 ×2（不同网段；且 `isOnline=false` 的云禧本身就离线）；
- 电视（本地有 IP 192.168.3.27，但本项目没有验证过它的 miio/54321，可标为「未探测」而非「不可达」）；
- 温湿度计、加湿器、手环（BLE，pid=6，`localip` 为空或截断前缀；最近的温湿度计 BLE 读数和加湿器状态来自网关 humidctl / controller state.json）；
- 插座4 刚加入，miio-probe 尚未确认其本地可达性/属性坐标 → 面板显示「待探测」直到验证。

**其它字段**（device_list 每条都带，面板可选用）：`mac`、`model`、`parent_id`/`parent_model`（目前全部为空 = 都是顶层设备）、`ssid`/`rssi`、`extra.fw_version`、`pd_id`、`desc`、`internet_ip`。
**禁止返回给前端**：`token`、`beaconkey`、`password`、`p2p_id`、`uid`（或任何密钥/凭据类字段）。`localip` 对 BLE 设备的截断 IPv6 前缀（`2408:...291f:`）不要当可连接地址。

### 3.2 面板「所有设备状态」建议的返回字段

每台设备一条记录（由后端组装，**不要直接把 device_list 原样吐给前端**）：

```json
{
  "did": "407152163",
  "model": "xiaomi.aircondition.c17",
  "name": "米家新风空调（1.5匹）",
  "type": "wifi",                 // wifi | ble | other
  "online_cloud": true,           // device_list 的 isOnline
  "local": { "reachable": true, "ip": "192.168.3.3", "proto": "miio-udp-54321", "checkedAt": "..." },
  "fw": "2.3.0",
  "parent_id": "",
  "mac": "58:B6:23:67:D5:B9",
  "reading": { "humidity": 60, "temperature": 23.4, "on": false, "mode": 6 },
  "source": "local",              // local | cloud | gateway | ui | state
  "updatedAt": "..."
}
```

组装来源：
1. **云端清单**：`callApi(ctx,'cn','/home/device_list',{getVirtualModel:false,getHuamiDevices:1})` 的 `result.list`（`isOnline/mac/localip/pid/extra.fw_version/...`）；
2. **本地探活**：4 台 WiFi 设备用 `lib/rpc.js` 或 `miio/miio.js` 读一两个属性（只读，间隔≥1s，不要每次页面刷新都打设备——带 10–30s 缓存）；本地探测的 `reachable` 与云 `isOnline` 可能不一致（云值可能滞后），两者都显示，不要互相覆盖；
3. **读数**：空调湿度/温度从本地 4.9/4.7 读，温湿度计/加湿器从网关 humidctl 或 `state.json`（`lastHumidity/lastTemperature/humidifierPower/lastDecision/lastRunAt`）拿；
4. **bt/ble 设备**：`online_cloud=false` 只代表云端无实时通道，不代表设备离线（加湿器/手环都这样）；面板应标注「BLE 设备，云端在线状态仅供参考」。

---

## 4. 推荐 API 设计（给 8088 网页后端参考）

> 现有 8088 是 `lan_serve.mjs`：单文件 `http.createServer`，`allowRequest()`（:666-707）做访问控制（局域网私有直连免 token；公网经隧道需 `dlk` cookie / `?k=` / `x-dl-token`），**目前非 GET 只允许 `POST /dl`**（:727-732 的 405 门），所有 `/api/...` 需要在那个门之前/之内加路由。本轮未改。

| 方法 | 路径 | 作用 | 返回 |
|---|---|---|---|
| GET | `/api/panel/auth` | 检查米家授权（带 30–60s 缓存） | `{ok:true, userId, region, checkedAt}` 或 `{ok:false, needLogin:true, reason:'none'|'unauthorized'|'cloud_code'} `或网络失败 `{ok:false, needLogin:false, reason:'network'}` |
| POST | `/api/panel/auth/login/start` | 生成登录链接（不阻塞） | `{loginId, loginUrl, qrUrl, expiresAt}`（不要把 `lp` 给前端） |
| GET | `/api/panel/auth/login/status?id=<loginId>` | 查登录进度 | `{state:'pending'|'ok'|'expired'|'error', reason?}` |
| GET | `/api/panel/devices` | 设备列表 + 状态 | `{checkedAt, devices:[...]}`（见 §3.2；不返回 token/beaconkey/password） |
| GET | `/api/panel/state` | 控制器/传感器最近读数（可选） | `state.json` 的脱敏子集（lastHumidity/lastTemperature/humidifierPower/lastRunAt...） |
| POST | `/api/panel/auth/logout` | 清掉后端内存中的 ctx（可选） | `{ok:true}` |

### 4.1 推荐的前端流程（满足用户原话）

```
每次打开/刷新面板：
  1) GET /api/panel/auth
  2) if ok === false && needLogin === true:
        跳转到登录页（或用 POST login/start 拿 loginUrl 后 window.location.href = loginUrl；
        或在页面显示 qrUrl 二维码让手机扫）
  3) else: GET /api/panel/devices → 渲染所有设备
```

- 登录完成后后端 `ctx` 已就绪，`login/status` 返回 `ok`，前端可自动跳回面板；
- 「自动跳转到米家登录页面」= 302/前端跳 `loginUrl`（`account.xiaomi.com/pass/serviceLogin` 或 `longPolling/login?ticket=...`）；注意这是小米账号登录页，不是米家 App 内页面。

### 4.2 后端需要补的三件事（现状没有）

1. **会话保存**：登录成功后把 `ctx={userId,ssecurity,serviceToken,region,createdAt}` 存在面板后端进程内存（若需跨重启：写 `miio/session.json`，0600，加入 `.gitignore`——目前 `.gitignore` 已忽略 `miio/tokens*.json`、`gateway-token.txt`、`plug4-token.txt` 等，但 `session` 需另加）；
2. **拆登录**：把 `loginViaQr` 的「申请 loginUrl」与「轮询 lp」拆开并导出（当前是内部函数，`module.exports` 只有底层签名/调用函数）；
3. **新路由**：`/api/panel/*` 加到 8088（或另起面板服务），处理 POST 的 405 门限制，加 JSON body 读取，给 `login/start` 加频率限制（避免刷小米账号接口）。

---

## 5. `mihome_auth.js` 现有导出（网页后端可直接 require 的）

`module.exports`（mihome_auth.js:604-607）：

```js
{
  rc4Stream, encryptRc4, decryptRc4,
  generateNonce, signedNonceOf, generateEncSignature, generateEncParams,
  callApi, http, stripAndParse, apiBase, signPath, CookieJar
}
```

可直接 `require('.../miio/mihome_auth.js')` 调用：
- `callApi(ctx, region, apiPath, data)` —— 带 RC4 签名的云 API 调用（ctx 需 `userId/ssecurity/serviceToken`），**这是网页后端最需要的入口**；
- `http(url, opts)` —— 带代理/重定向/CookieJar 的 fetch 封装（`opts.method/body/headers/timeoutMs/followRedirects`）；
- `stripAndParse(text)` —— 去掉 `&&&START&&&` 后 `JSON.parse`；
- `apiBase(region)`、`generateNonce()`、`signedNonceOf(ssecurity,nonce)`、`generateEncParams(...)`。

**不能直接 require 的**（未导出，需要改源码导出，或网页后端复刻）：
- `loginViaQr()`（:334-376）—— 生成登录链接 + 轮询，**内部 console.log 且有阻塞循环**；
- `loginViaPassword()`（:380-446）；
- `fetchDevices(ctx)`（:452-479）—— 已内置 region 回退 `cn→de→sg→us` 和两个端点回退；
- `fetchBeaconKey(ctx, region, did)`（:481-488）。

其他实现约束（供面板后端参考）：
- `callApi` 里对每个请求都新建 nonce（`generateNonce` :264，随机 8B + 当前分钟），签名 `generateEncParams` :286；不要复用同一 nonce；
- `http` 的 CookieJar 是模块全局，并发登录需隔离或串行；
- `redact()`（:76）用 `SECRETS` 数组做脱敏，但 `SECRETS` 只在 `getCredentials()`（密码）时填充（:250-258），不包含 `ssecurity/serviceToken` —— 面板日志不要直接打印 `ctx`，否则会漏 secret。

---

## 6. 给决策者的一句话

**现状缺口是“会话凭据没有持久化”**：`tokens.json` 只有设备 token，没有 `ssecurity/serviceToken`，因此无法做「每次连接网页检查授权」。方案：面板后端在内存（或新增 session 文件）保存登录后的 `ctx`；每次页面请求调只读 `POST /app/home/device_list` 探活（401 → 跳登录）；登录沿用现成的 `longPolling/loginUrl`（返回 `loginUrl`/`qr`/`lp`/`timeout`），拆成 start/status 两段即可实现「一键跳转/二维码」。设备状态 = `device_list`（10 台）+ 4 台 WiFi 本地只读探活 + 网关 BLE 传感器/加湿器读数 + `state.json`。
