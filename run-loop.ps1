# run-loop.ps1 —— 长期运行的循环入口（不是一次性脚本）
#
# 用法（手工调试：run-once.cmd；长期运行：本脚本或注册成开机自启计划任务 -WindowStyle Hidden）
#   powershell -NoProfile -ExecutionPolicy Bypass -File run-loop.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File run-loop.ps1
#
# 行为：
#   node controller.js --once --execute → 解析结果里的 nextIntervalSec（正常 300 / DEGRADED 900）→ Start-Sleep
#   每轮追加一行到 run-logs\loop-YYYYMMDD.log：
#     ts=… rh=… level_before=… target=… result=… latency=… next=…
#   Ctrl-C 写 LOOP_STOP reason=user
#   文件锁 run-logs\.lock：已有实例在跑 → LOOP_ALREADY_RUNNING pid=… 直接退出
#
# 退出码：0 正常停止 / 1 启动错误 / 3 已有实例在跑

[CmdletBinding()]
param(
  [string]$Node = 'node',
  [string]$Controller = 'controller.js',
  [int]$DefaultIntervalSec = 300,
  [int]$DegradedIntervalSec = 900
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$logDir = Join-Path $root 'run-logs'
$lockFile = Join-Path $logDir '.lock'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }

# ---- 单实例锁 ----
if (Test-Path $lockFile) {
  $existing = (Get-Content $lockFile -Raw -ErrorAction SilentlyContinue)
  $existingPid = 0
  if ($existing -and $existing -match 'pid=(\d+)') { $existingPid = [int]$Matches[1] }
  $alive = $false
  if ($existingPid -gt 0) {
    $alive = $null -ne (Get-Process -Id $existingPid -ErrorAction SilentlyContinue)
  }
  if ($alive) {
    Write-Output "LOOP_ALREADY_RUNNING pid=$existingPid"
    exit 3
  }
  # 陈旧锁：进程已不在 → 覆盖
  Remove-Item $lockFile -Force -ErrorAction SilentlyContinue
}
Set-Content -Path $lockFile -Value "pid=$PID ts=$(Get-Date -Format o)" -Encoding utf8

$script:stopped = $false
$null = Register-EngineEvent -SourceIdentifier PowerShell.Exiting -Action {
  $day = Get-Date -Format 'yyyyMMdd'
  $line = "ts=$(Get-Date -Format o) LOOP_STOP reason=user"
  Add-Content -Path (Join-Path $logDir "loop-$day.log") -Value $line -Encoding utf8
}

function Write-LoopLine([string]$text) {
  $day = Get-Date -Format 'yyyyMMdd'
  Add-Content -Path (Join-Path $logDir "loop-$day.log") -Value $text -Encoding utf8
  Write-Output $text
}

$consecutiveFail = 0
try {
  while (-not $script:stopped) {
    $ts = Get-Date -Format o
    $out = & $Node (Join-Path $root $Controller) --once --execute 2>&1 | Out-String
    $exit = $LASTEXITCODE

    # 解析 controller 的机器行：RUN ts=… rh=… level_before=… target=… write=… latency=… status=… next=…
    $rh = 'null'; $lb = 'null'; $tg = 'null'; $wr = 'null'; $lat = 'null'; $st = 'null'; $next = $DefaultIntervalSec
    if ($out -match 'RUN\s+(.+)$') {
      $kv = $Matches[1]
      foreach ($pair in ($kv -split '\s+')) {
        if ($pair -match '^([a-z_]+)=(.+)$') {
          $k = $Matches[1]; $v = $Matches[2]
          switch ($k) {
            'rh' { $rh = $v }
            'level_before' { $lb = $v }
            'target' { $tg = $v }
            'write' { $wr = $v }
            'latency' { $lat = $v }
            'status' { $st = $v }
            'next' { $next = [int]$v }
          }
        }
      }
    }

    if ($exit -ne 0 -or $st -eq 'fail' -or $st -eq 'skip') {
      $consecutiveFail += 1
    } else {
      $consecutiveFail = 0
    }
    if ($consecutiveFail -ge 3) { $next = $DegradedIntervalSec }

    Write-LoopLine ("ts=$ts rh=$rh level_before=$lb target=$tg result=$wr latency=$lat next=$next exit=$exit")

    if ($next -lt 30) { $next = 30 }  # 防抖：至少 30s
    Start-Sleep -Seconds $next
  }
} finally {
  Remove-Item $lockFile -Force -ErrorAction SilentlyContinue
}
exit 0
