@echo off
rem ============================================================================
rem  mi_humid 计划任务入口（单轮）
rem  - 计划任务只跑这一轮，不常驻；每轮自己握手、读湿度、判定、必要时开关、落 state.json
rem  - ★ 默认用 --dry-run：因为 backend=plug 已被实测否定为执行器，--execute 会被硬闸拒绝（exit 1）
rem    等 BLE 通道（workmode 4.1）打通、并把 config.json 的 humidifier.backend 改成 "ble" 之后，
rem    再把这行改成 --execute
rem  - 输出追加到 logs\scheduler.log（任务计划看不到控制台，只能靠这个文件）
rem  - 退出码：0 成功 / 1 启动错误或闸门拒绝 / 2 本轮失败 / 3 已有实例在跑（都写进日志）
rem ============================================================================
setlocal

set "NODE=C:\Users\a3692\AppData\Local\DSH-Novel-Forge\runtime\node-v22.23.2-win-x64\node.exe"
if not exist "%NODE%" set "NODE=node"

cd /d "%~dp0"
if not exist logs mkdir logs

"%NODE%" controller.js --once --dry-run >> "logs\scheduler.log" 2>&1
exit /b %ERRORLEVEL%
