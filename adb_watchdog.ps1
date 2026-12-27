<#
  adb_watchdog.ps1  —  无线调试断连自愈守护
  每 10 秒检查一次目标手机的 adb transport；断了就调 adb_connect.ps1 重新按 mDNS/扫描找实时端口连上。
  日志追加到 diag\watchdog.log。Ctrl-C 可停。全程禁止 kill-server / start-server。
  用法：
    .\adb_watchdog.ps1
    .\adb_watchdog.ps1 -IntervalSec 5 -DurationMin 30
    .\adb_watchdog.ps1 -PhoneIp 192.168.3.34 -ExpectedModel M2007J22C
#>
[CmdletBinding()]
param(
    [string]$PhoneIp       = '192.168.3.34',
    [string]$ExpectedModel = 'M2007J22C',
    [int]$IntervalSec      = 10,
    [int]$DurationMin      = 0,          # 0 = 一直跑
    [string]$LogFile       = '',         # 默认 diag\watchdog.log
    [string]$ConnectScript = ''          # 默认与本脚本同目录的 adb_connect.ps1
)

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $LogFile)       { $LogFile       = Join-Path $here 'diag\watchdog.log' }
if (-not $ConnectScript) { $ConnectScript = Join-Path $here 'adb_connect.ps1' }
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $LogFile) | Out-Null

function Log([string]$msg, [string]$lvl = 'INFO') {
    $line = "[{0}] {1,-5} {2}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $lvl, $msg
    Write-Host $line
    try { Add-Content -Path $LogFile -Value $line -Encoding utf8 } catch { }
}

$adb = $null
try { $adb = (Get-Command adb -ErrorAction Stop).Source } catch {
    foreach ($c in @((Join-Path $env:LOCALAPPDATA 'Android\Sdk\platform-tools\adb.exe'), 'C:\Users\a3692\Tools\platform-tools\adb.exe')) {
        if (Test-Path $c) { $adb = $c; break }
    }
}
if (-not $adb) { Log 'adb 未找到，退出' 'ERROR'; exit 1 }

Log ("watchdog 启动 adb=$adb phone=$PhoneIp interval=${IntervalSec}s duration=$DurationMin`min")
if (-not (Test-Path $ConnectScript)) { Log "缺少连接脚本 $ConnectScript" 'ERROR'; exit 1 }

# 找当前该手机的 serial（ip:port 或 mdns 名）
function Get-LiveSerial {
    $out = (& $adb devices 2>&1) | Out-String
    foreach ($line in ($out -split "`r?`n")) {
        if ($line -match ('^(' + [regex]::Escape($PhoneIp) + ':\d+|adb-[^\s]+_adb-tls-connect\._tcp)\s+device\b')) {
            return $Matches[1]
        }
    }
    return $null
}

$stopwatch = [Diagnostics.Stopwatch]::StartNew()
$checks = 0; $drops = 0; $recovers = 0
try {
    while ($true) {
        if ($DurationMin -gt 0 -and $stopwatch.Elapsed.TotalMinutes -ge $DurationMin) {
            Log '达到运行时长，正常退出'; break
        }
        $checks++
        $serial = Get-LiveSerial
        if ($serial) {
            # 心跳：每 30 次打一行，避免日志刷爆
            if ($checks % 30 -eq 0) { Log "OK serial=$serial (checks=$checks drops=$drops recovers=$recovers)" }
        } else {
            $drops++
            Log "DOWN 无 $PhoneIp 的 device transport，开始自愈（第 $drops 次）" 'WARN'
            $res = & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $ConnectScript -PhoneIp $PhoneIp -ExpectedModel $ExpectedModel -Quiet 2>&1 | Out-String
            $m = [regex]::Match($res, 'SERIAL=(\S*)')
            $newSerial = if ($m.Success) { $m.Groups[1].Value } else { '' }
            ($res.Trim() -split "`r?`n") | Where-Object { $_ } | ForEach-Object { try { Add-Content -Path $LogFile -Value ("    | " + $_) -Encoding utf8 } catch { } }
            if ($newSerial) {
                $recovers++
                Log "RECOVERED serial=$newSerial" 'OK'
            } else {
                Log '仍未恢复：手机侧「无线调试」多半已关闭 / adbd 未监听（需人工在手机上重新开启）' 'ERROR'
            }
        }
        Start-Sleep -Seconds $IntervalSec
    }
} finally {
    Log "watchdog 停止 checks=$checks drops=$drops recovers=$recovers"
}