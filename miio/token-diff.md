# 配网重置后：云端 device token 复核（t28）

生成时间：2026-12-12 00:19（Asia/Hong_Kong）
方法：重新走一次小米云授权（`--qr`），拉 `cn /app/home/device_list`，与本地 `tokens.json` 逐项比对。
全程只读云端；未重新配网、未动米家 App、未改设备。**token 本体不打印，只报「未变 / 变了（长度）」**。

---

## 0. 四问四答

| # | 问题 | 答案 |
|---|---|---|
| ① | 加湿器 token 是否变化 | **无从比较——它已经从账号的设备列表里消失了。** 旧快照 8 台 → 新快照 **7 台**，`blt.3.1r39hls54co03`（AIVI 智能加湿器JS03）**不在新列表里**。不是"变了"，是"**绑定没了**"。 |
| ② | 是否有新 did | **没有。** 新列表里 `szxzh` / `humidifier` / `aivi` 三个关键词 **0 命中**，不存在「同 model 新条目」。 |
| ③ | 空调 token 是否变化 | **未变**（32 位，前后一致）。而且**列表里其它 5 台 WiFi/BLE 设备 token 全部未变**。 |
| ④ | 结论一句话 | **凭据失效——但不是"轮换"，是设备被从账号解绑了。BLE 那条路在设备重新绑定之前不可能通；需重新配网/重新绑定后再取新 token。** |

---

## 1. 逐项比对表

| did | model | 名称 | token | did 变化 | 其它字段 | 备注 |
|---|---|---|---|---|---|---|
| 540900688 | `xiaomi.tv.eaffh1` | 客厅的小米电视 | 未变（32 位） | 无 | 无 | |
| 1058968818 | `xiaomi.vacuum.c103` | 米家扫拖机器人3C 增强版 | 未变（32 位） | 无 | 无 | |
| 1150142540 | `xiaomi.vacuum.c103` | 云禧 | 未变（32 位） | 无 | 无 | |
| **407152163** | **`xiaomi.aircondition.c17`** | **米家新风空调（1.5匹）** | **未变（32 位）** | **无** | 无 | 湿度数据源不受影响 |
| 697088065 | `cuco.plug.v3` | 米家智能插座3 | 未变（32 位） | 无 | 无 | |
| blt.3.1obj8cvf50000 | `miaomiaoce.sensor_ht.t2` | 温湿度计 | 未变（**24 位**） | 无 | 无 | BLE，token=12 字节 |
| ~~blt.3.1r39hls54co03~~ | ~~`szxzh.humidifier.js03`~~ | ~~AIVI 智能加湿器JS03~~ | **丢失（原 24 位）** | **整条消失** | — | **仅存在于旧列表** |
| huami.39874/AAAAC12XT88467 | `hmpace.watch.v7nfc` | 小米手环7 NFC版 | 两边都无 token | 无 | 无 | 本来就是 BLE 无 token |

快照元信息：region 均为 `cn`，userId 均为 `2280013517`，只有台数从 8 → 7。

原始机器比对输出：`raw/token-diff-raw.md`（由 `token-diff.js` 生成）。

---

## 2. 这个结果说明什么

### 2.1 排除「云端轮换」

如果整账号 token 被云端轮换，5 台仍在列表里的设备应该**同时**变。实测**全部未变** → **不是轮换**。

### 2.2 排除「重置后换了 did」

重置重新注册通常会以「同 model、新 did」的形式出现（旧的 `isOnline=false`、新的 `isOnline` 可能为 true）。实测新列表里**根本没有 `szxzh.humidifier.js03` 这个 model**，也没有任何新的 `blt.3.*` 条目 → **不是换 did，是整条绑定没了**。

### 2.3 真正发生的事：**设备被从账号解绑/删除**

- 云端 `device_list` 只返回**当前绑定在该账号下的设备**；设备一旦被删除绑定（或设备重置后被米家判定为离线未绑定并移除），就从列表里消失；
- 这与 `FINAL-REPORT.md` §2.3 的实测完全一致：设备重置后进入**「需要删除绑定」**状态，主动回 `E0 00 00 00` 拒绝一切新会话（连"读"都做不了，卡在登录第 19 步）；
- 也就意味着：**我们手里的 `0d6c…f519`（24 位 = 12 字节）是"旧绑定"的凭据**。设备侧 reset 后密钥槽被清空（`SCHD_EVT_KEY_NOT_FOUND`），云端也不再下发这台设备 —— **这个 token 确定失效**。

### 2.4 顺带确认：BLE token 长度 = 24 hex = **12 字节**

温湿度计 `blt.3.1obj8cvf50000` 的 token 在新旧快照里都是 **24 位十六进制 = 12 字节**。
这正好对上 `ble/secure-auth-plan.md` §b 里悬着的那个问题「设备 token（12 字节）如何变成 16 字节密钥」—— **云端下发的 BLE token 本来就是 12 字节，不是 16 字节**，所以「补零/派生到 16 字节」不是猜想，是这条链路的前提。

---

## 3. 对 BLE 控制的意义（结论）

> **旧 token 已失效（不是变更，是绑定被移除）。BLE 登录/控制在设备重新配对入网、重新绑定账号之前，任何实现都不可能成功。**

- 之前所有 `E0` 拒绝、写被 ack 后丢弃、读不到属性，**根因在这里**，不在协议实现；
- 恢复顺序必须是：**设备重新配网 → 米家里重新绑定 → 重新拉 device_list 拿新 did + 新 token → 再谈 BLE 登录**；
- 重新绑定后 **did 很可能变**（`blt.3.<新串>`），所以代码里**不要把 did 硬编码**，要从 `tokens.json` / 环境变量按 model 或 name 解析。

顺带：`FINAL-REPORT.md` 已把可用后端切到 `backend=ui`（ADB 点米家 UI，t19 实测开关各一次成功），那条路**不依赖本设备的 token**，所以当前控制链没有被这次解绑打断。

---

## 4. 对 `tokens.json` 的处理（本次**没有覆盖**）

新快照写在 `tokens-new.json`（7 台）。**`tokens.json` 保持原样未动**，理由：

1. 直接覆盖会**删掉加湿器那一条**，而 BLE 侧的诊断脚本（`ble/secure/test/*`）仍按 did 从 `tokens.json` 读 token；删了会让它们报 `MISSING_TOKEN`，把"绑定没了"这个真因**伪装成"配置丢了"**，反而误导排查；
2. 空调等仍是权威且在用的条目**完全没有变化**，没有任何覆盖的必要；
3. 保留旧条目 + 本报告标注 stale，信息量最大。

如果确实想用新快照替换：`copy tokens-new.json tokens.json`（会删掉加湿器条），但**不建议**在 BLE 结论落定前做。

> 环境变量侧：`MI_TOKEN_AC` / `MI_TOKEN_BLE` 等若曾设置过，无需改动（token 未变）。BLE 那条在重新绑定前设什么都不会生效。

---

## 5. 复现命令

```
cd G:\Downloads\ai\mi-humid\miio

# 1) 重新授权并拉取（写入新快照，不动旧文件）
node mihome_auth.js --qr --out tokens-new.json

# 2) 打码比对
node token-diff.js tokens.json tokens-new.json --md raw/token-diff-raw.md

# 3) 直接确认加湿器是否还在账号里
node -e "const j=JSON.parse(require('fs').readFileSync('tokens-new.json','utf8'));console.log(j.devices.map(d=>d.model).join('\n'))"
```

请求间隔 ≥1s（脚本内置）；`--qr` 全程不经手密码。

---

## 6. 一句话给决策者

**不是 token 变了，是设备从账号里没了。** 重新配网 + 重新绑定后必须重取 did/token，代码里不要硬编码 did。
