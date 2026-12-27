# 重绑后加湿器凭据复核（t31）

生成时间：2026-12-12 00:20（Asia/Hong_Kong）
方法：`mihome_auth.js --qr` 重新授权 → `cn /app/home/device_list` → 与本地旧条目逐字段比对 → 更新凭据文件。
只读云端；未碰设备；token 本体不打印（本文件只写长度与前后 4 位）。

---

## 0. 四问四答

| # | 问题 | 答案 |
|---|---|---|
| ① | 找到没有 | **找到了。** 新列表 8 台，`szxzh.humidifier.js03` 在册。重绑确实落地了。 |
| ② | 新 did | **`blt.3.1r39hls54co03`——与旧值逐字符完全相同，没有变。** |
| ③ | token | **变了。** 长度不变（**24 hex = 12 字节**），但值不同（旧 `0d6c…f519` → 新 `3249…ee5e`）。 |
| ④ | 结论 | **BLE 侧可以开始只读验证**——凭据已换成重绑后的新 token，did 不用改。 |

---

## 1. 逐字段比对

| 字段 | 旧（重绑前） | 新（重绑后） | 同/不同 |
|---|---|---|---|
| `did` | `blt.3.1r39hls54co03` | `blt.3.1r39hls54co03` | **相同**（逐字符比对，无隐藏差异） |
| `token` | `0d6c****f519`（24 hex） | `3249****ee5e`（24 hex） | **不同（值变了，长度没变）** |
| `model` | `szxzh.humidifier.js03` | `szxzh.humidifier.js03` | 相同 |
| `name` | AIVI 智能加湿器JS03 | AIVI 智能加湿器JS03 | 相同 |
| `mac` | FF:FF:7B:02:1C:F2 | FF:FF:7B:02:1C:F2 | 相同（BLE 随机地址，仅供参考） |
| `pid` | `6`（BLE 类） | `6` | 相同 |
| `isOnline` | `false` | `false` | 相同（云端没有实时通道，符合 BLE-only） |
| `localip` | `null` | **`2408:8256:4e86:13bf:1cb1:291f:`** | **不同（见 §3，有信息量）** |

列表总台数：8 → 8（t28 时曾掉到 7，现在回来了）。

---

## 2. 两个与预期不同的点

### 2.1 did **没有**变（预期它会变，实际没变）

- 重绑后云端仍用同一个 `did`：`blt.3.1r39hls54co03`；
- 这是好消息：**代码里按 did 索引的那部分不用改**，`tokens.json` 里那条只需换 token；
- 但也说明：**"重绑一定换 did"这个假设是错的**（至少这台不换）。以后判断重绑是否发生，不能只看 did，**要看 token 值**。

### 2.2 token **确实**变了（这条与预期一致）

- 值变了、长度没变（24 hex / 12 字节）；
- 印证了「重新绑定会重新下发设备密钥」——设备侧 reset 后密钥槽清空，云端重新协商了一把新 key；
- 结论：**旧 token 已作废**。任何缓存了旧 token 的进程/环境变量都必须换新。

---

## 3. 附带发现：`localip` 从 null 变成了一个 IPv6 前缀

```
2408:8256:4e86:13bf:1cb1:291f:
```

- 这与空调的 IPv6（`2408:8256:4E86:13BF:5AB6:23FF:FE67:D5B9`）**同一个 /64 前缀** → 是本宅 LAN 的 IPv6 段；
- 末尾的 `:` 说明这个字段被云端**截断到 28 个字符**，拿不到完整 128 位地址；
- 含义不确定，可能是：① 绑定时米家用手机/代理的 IPv6 回填；② 这台设备实际有 IPv6 可达路径（若能走 miio，BLE 问题直接消失）；③ 云端字段语义本身如此。

**建议（未执行，超出本任务范围）**：单开一个任务，先想办法取到完整 IPv6（比如从米家 App 设备详情 / 路由器邻居表 / 手机 `ip -6 neigh` 看有没有这台），再对它发一次 `miIO.info` 只读探测。
如果能应答 → **加湿器可能根本不需要 BLE**，整个链路可以退化成 miio（和空调同一套代码）。
在此之前**不要**基于 IPv6 做任何控制假设。

---

## 4. 已更新的文件

| 文件 | 变更 |
|---|---|
| `miio/tokens.json` | 8 台不变，**只替换加湿器这一条的 token**（did/name/model 全部保留）；新增 `_updated` 与 `_rebind_note` 两个说明字段；`count=8` |
| `ble/secure/token-ble.txt` | **新建**，单行，内容 = 新 token（24 hex），文件 25 字节（含结尾换行）；已自检：trim 后 24 位、全小写 hex、与 `tokens.json` 里的值**完全一致** |
| `.gitignore` | 追加 `ble/secure/token-ble.txt` 与 `miio/tokens-*.json`（防止新凭据/快照进版本库） |
| `miio/tokens-reedd.json` | 本次快照，**已把 7 条 token 打码**（真实值只留在 `tokens.json` 与 `token-ble.txt`） |

**明文 token 分布复查结果：全仓库只有两处** —— `miio/tokens.json`、`ble/secure/token-ble.txt`；其余 md/txt/json/js 全部干净。

> 注：本机**没装 git**、`mi-humid/` 下也没有 `.git` 目录，所以 `.gitignore` 目前只是预防性卫生，不是"已经把 token 挡在提交外"的保证。真要进版本库前必须再确认一次。

---

## 5. 结论

> **BLE 侧可以开始只读验证。** 用 `ble/secure/token-ble.txt` 里的新 token（24 hex → 按既有方案派生到 16 字节），did 仍是 `blt.3.1r39hls54co03`，先做只读（读属性/读快照），**不要先写**。

注意三点：
1. **旧 token 作废**，任何环境变量/缓存里的旧值都要换；
2. **did 没变**，但别因此假设"重绑不变 did"——判断依据要看 token 值；
3. 设备页现显示 `已连接/充电中`，而云端 `isOnline=false` —— 说明"已连接"是**手机 BLE 直连**的状态，不是云端在线；所以只读验证必须在**手机不占用连接**或能共存的前提下做。

---

## 6. 复现命令

```
cd G:\Downloads\ai\mi-humid\miio
node mihome_auth.js --qr --out tokens-reedd.json      # 授权并拉列表
node token-diff.js tokens.json tokens-reedd.json       # 打码比对（注意先打码再比对更安全）
```

BLE 侧取 token（不进日志、不上命令行）：
```
# PowerShell
$env:BLE_TOKEN_HEX = (Get-Content ..\ble\secure\token-ble.txt -Raw).Trim()
```
