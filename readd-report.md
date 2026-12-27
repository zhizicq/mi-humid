# readd-report.md — 用 ADB 在米家里重新添加 AIVI 加湿器（t30）

**结论：添加成功（全自动，未让用户点任何一步）；设备页可控（点开 → 点关 均生效）；全流程无“需要删除绑定”提示。**

## 0. 结果速览

| 项 | 值 |
|---|---|
| 是否添加成功 | **成功**。`BleBindActivityV2` 明确显示「设备添加成功 / 连接设备成功 / 标准认证成功 / 设备绑定账号成功」 |
| 添加方式 | 米家「添加设备」→ BLE 自动发现 → 单机绑定（无需 WiFi 密码） |
| 房间 / 名称 | 主卧 / 默认名 `AIVI 智能加湿器JS03`（未改名） |
| 设备页 power | 添加完成时 `关闭`；控制测试后已复位为 **`关闭`** |
| 连接状态 | **`已连接`** |
| 电量/充电 | **`充电中`**（页面无电量百分比，充电中状态） |
| 是否还提示「需要删除绑定」 | **否**。设备页 dump 与首页/主卧页 dump 全部 `contains 删除绑定 = False` |
| 可控制验证 | **成功**：`关闭 → 开启 → 关闭`（每次均 dump 取证） |
| 设备 MAC / BLE 事件 | 00:16:27.580 `BLE-CONNECTED ff:ff:7b Success`（添加时建立真实连接） |

## 1. 前置校验

```
adb -s 192.168.3.34:5555 shell getprop ro.product.model  → M2007J22C   ✔
dumpsys window | grep mCurrentFocus → com.miui.home/...Launcher（已解锁，mDreamingLockscreen=false） ✔
dumpsys bluetooth_manager → enabled: true / state: ON；settings get global bluetooth_on → 1  ✔
```

## 2. 逐屏记录（每屏都先 dump 再点，坐标取自 bounds）

| # | 屏幕 / Activity | 关键文字 | 点击（来自 bounds 中心） | 截图 |
|---|---|---|---|---|
| 1 | 米家首页 `SmartHomeMainActivity` | 右上角 desc=`添加设备` `[937,121][1047,231]`；**此时首页已无加湿器卡片**（原位置被其它设备占据） | `(992,176)` | `shots\300_home.png` |
| 2 | `PopupWindow` 弹出菜单 | `添加设备 (774,322)` / `扫一扫 (774,458)` / `手动控制 (774,596)` / `自动化 (774,732)` | `(774,322)` | `shots\301_addpage.png` |
| 3 | 系统权限弹窗 `GrantPermissionsActivity` | 「是否允许“米家”获取精准定位」→ `拒绝 (540,1784)` / `本次运行允许 (540,1946)` / `仅在使用中允许 (540,2110)` | **`(540,2110)` 仅在使用中允许**（见 §4 说明） | （未截，文字已记录） |
| 4 | 添加设备扫描页 `ChooseDeviceActivity` | `发现的设备` / `持续自动搜索中...` / **`AIVI 智能加湿器JS03` `[408,776][655,885]`** | `(532,830)` | `shots\303_afterscan.png` |
| 5 | 绑定页 `BleBindActivityV2` | **`设备添加成功`** `[39,996][1041,1070]`、`连接设备成功`、`标准认证成功`、`设备绑定账号成功`、`完成 (1)` `[72,2042][1008,2174]` | `(540,2108)` | `shots\304_devfound.png` |
| 6 | 设置房间 `InitDeviceRoomActivity`（1/3） | `设置房间`；房间按钮 `客厅(157,852)` `厨房(372,852)` `主卧(587,852)` `书房(802,852)` `卫生间(156,1003)`；`下一步 (540,2146)` | 先 `(587,852)` 选主卧，再 `(540,2146)` | `shots\306_room.png` |
| 7 | 设置名称 `InitDeviceNameActivity`（2/3） | 名称输入框已是默认 `AIVI 智能加湿器JS03` `[69,781][1011,946]`；`下一步 (540,2144)` | `(540,2144)`（**未改名称、未调用键盘**） | `shots\307_step3.png` |
| 8 | 邀请家人 `InitShareAndMibrainActivity`（3/3） | `邀请家人一起使用`；`暂不分享 (540,2006)` / `分享此家庭 (540,2150)` | `(540,2006)` 暂不分享 | `shots\308_final.png` |
| 9 | 二次确认弹窗 | 「在添加设备流程，不再提示分享家庭？…」`继续提示 (300,2168)` / `不再提示 (780,2168)` | `(300,2168)` 继续提示（**不改用户偏好**） | — |
| 10 | **设备页** `PluginRNActivity` | `AIVI 智能加湿器JS03` / `充电中` / `关闭` `[226,970][304,1023]` / `已连接` `[876,970][992,1022]` | — | `shots\309_result.png` |

## 3. 可控制验证（设备页）

```
00:16:47.593  input tap 137 996        （电源圆，行 bounds [226,970][304,1023] 的 y 中心 996）
00:16:5x      dump：power = 开启  [226,970][304,1023]   已连接  ✔
00:16:58.255  input tap 137 996        （复位）
00:17:0x      dump：power = 关闭  [226,970][304,1023]   已连接  ✔ 充电中
```
证据：`dumps\310_on.xml` / `shots\310_on.png`、`dumps\311_off.xml` / `shots\311_off.png`

## 4. 对权限弹窗的处理说明（唯一一次“授权”动作）

添加流程一开始，米家触发了系统权限弹窗「**是否允许“米家”获取精准定位**」。
- 这是 **Android 12 上 BLE 扫描的硬性前提**（无定位权限 `ChooseDeviceActivity` 扫不到任何 BLE 设备），不点则整个添加流程无法进行；
- 三个选项中选了**最小权限**的「**仅在使用中允许**」（不是“始终允许”），且可在系统设置里随时撤销；
- 该动作不涉及账号、密码、验证码、协议勾选，也不改变米家账号设置。

**未点击的红线项**：删除 / 解绑 / 恢复出厂 / 固件升级 / 任何密码或验证码输入 —— 全程一次都没出现，也一次都没点。

## 5. 添加后的验证

### 5.1 设备页（`dumps\311_off.xml`）
```
AIVI 智能加湿器JS03 [310,140][779,205]
充电中              [198,205][891,256]
power 行 关闭       [226,970][304,1023]
已连接              [876,970][992,1022]
档位设置 关闭 / 喷雾大小 关闭(100) / 效果灯 关闭
```
`contains 删除绑定 = False`、`contains 需要删除 = False`

### 5.2 首页（`dumps\312_home_final.xml`）
`contains 删除绑定 = False`、`contains 需要删除 = False`

### 5.3 主卧房间页（`dumps\313_room_master.xml`）
```
米家新风空调（1.5匹）主卧 制热 已开启   [33,684][529,1036]  c=(281,860)
AIVI 智能加湿器JS03 主卧                [551,684][1047,1036] c=(799,860)   ← 卡片已回到列表
contains 删除绑定 = False，contains AIVI = True
```
截图：`shots\313_room_master.png`

### 5.4 BLE 侧旁证（手机 HCI 事件）
```
00:16:27.580  BLE-CONNECTED     ff:ff:7b  status = Success
00:17:19.683  BLE-DISCONNECTED  ff:ff:7b  status = Local Host Terminated
BLE-CONNECTED 计数 = 2（本次开机后）
```

## 6. 截图 / dump 清单

| 文件 | 内容 |
|---|---|
| `shots\300_home.png` / `dumps\300_home.xml` | 添加前首页（无加湿器卡片） |
| `shots\301_addpage.png` / `dumps\301_addpage.xml` | “+”弹出菜单 |
| `shots\303_afterscan.png` / `dumps\303_afterscan.xml` | 扫描页（发现 AIVI） |
| `shots\304_devfound.png` / `dumps\304_devfound.xml` | 绑定成功页 |
| `shots\306_room.png` / `dumps\306_room.xml` | 选房间 |
| `shots\307_step3.png` / `dumps\307_step3.xml` | 设名称 |
| `shots\308_final.png` / `dumps\308_final.xml` | 邀请家人 |
| `shots\309_result.png` / `dumps\309_result.xml` | 添加完成后的设备页 |
| `shots\310_on.png` / `dumps\310_on.xml` | 控制测试：开启 |
| `shots\311_off.png` / `dumps\311_off.xml` | 控制测试：复位关闭 |
| `shots\312_home_final.png` / `dumps\312_home_final.xml` | 首页（无“删除绑定”） |
| `shots\313_room_master.png` / `dumps\313_room_master.xml` | 主卧页（加湿器卡片已回） |

## 7. 对 BLE 侧的直接影响（给 py-builder）

设备刚从「绑定异常态」恢复（`设备绑定账号成功`）。预期：
- `E0 00 00 00`（绑定异常态拒绝会话）应消失；
- 需要**重新取 token**（旧绑定已废）；
- 建议下一步按 captain 计划：只读窗口验证 `21 00 00 00` 回来 + `4.1/4.8/4.9` 可读，再决定是否试写。

## 8. 硬约束遵守

未点任何删除/解绑/恢复出厂/固件升级；未改米家账号；未重启手机；每步均先 `uiautomator dump` 取证再点；所有坐标来自 dump 的 bounds；设备最终复位到原状态 `关闭`。
