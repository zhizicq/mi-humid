<#
  adb_connect.ps1  —  小米手机无线调试「永不硬编码端口」自愈连接器
  原理：Android 11+ 的无线调试每次（重）启动都会换一个随机端口，且 mDNS 广告可能不出现/滞后。
        因此按三级取证顺序找实时端口：已连 transport -> mDNS 广告 -> 端口扫描。
  禁止：kill-server / start-server（adb server 是共享资源，重启会拖死其它客户端）。
  用法：
    .\adb_connect.ps1                     # 默认手机 192.168.3.34 / 机型 M2007J22C
    .\adb_connect.ps1 -Scan               # mDNS 无广告时，兜底扫 adbd 端口段
    .\adb_connect.ps1 -PhoneIp 192.168.3.34 -Quiet
  输出：最后一行 `SERIAL=<serial>`，退出码 0=已连上 / 1=未连上。
#>
[CmdletBinding()]
param(
    [string]$PhoneIp       = '192.168.3.34',
    [string]$ExpectedModel = 'M2007J22C',
    [switch]$Scan,                              # 强制在 mDNS 之后追加端口扫描
    [int]$ScanStart         = 30000,
    [int]$ScanEnd           = 62000,
    [int]$ScanThreads       = 128,
    [int]$ScanTimeoutMs     = 400,
    [switch]$Quiet
)

$ErrorActionPreference = 'Continue'
$ProgressPreference    = 'SilentlyContinue'

function Write-Log([string]$msg, [string]$lvl = 'INFO') {
    if ($Quiet -and $lvl -eq 'INFO') { return }
    Write-Host ("[{0}] {1,-5} {2}" -f (Get-Date -Format 'HH:mm:ss'), $lvl, $msg)
}

# ---------- 定位 adb ----------
$adb = $null
foreach ($cand in @('adb',
                    (Join-Path $env:LOCALAPPDATA 'Android\Sdk\platform-tools\adb.exe'),
                    'C:\Users\a3692\Tools\platform-tools\adb.exe',
                    'C:\platform-tools\adb.exe')) {
    try {
        if ($cand -eq 'adb') {
            $c = Get-Command adb -ErrorAction Stop
            $adb = $c.Source; break
        } elseif (Test-Path $cand) { $adb = $cand; break }
    } catch { }
}
if (-not $adb) { Write-Log 'adb 未找到（PATH / 常见目录均无）' 'ERROR'; Write-Output 'SERIAL='; exit 1 }
Write-Log "adb = $adb"

function Invoke-Adb { param([string[]]$AdbArgs)
    # 只调用 adb 客户端，绝不重启 server
    return (& $adb @AdbArgs 2>&1)
}

function Get-DeviceModel([string]$serial) {
    $r = Invoke-Adb @('-s', $serial, 'shell', 'getprop', 'ro.product.model')
    return ($r | Out-String).Trim()
}

# 校验某个 serial 是否真的是目标机型且状态为 device（排除 stale mDNS 广告与别人的设备）
function Test-TargetSerial([string]$serial) {
    if ([string]::IsNullOrWhiteSpace($serial)) { return $false }
    $list = Invoke-Adb @('devices') | Out-String
    $state = $null
    foreach ($line in ($list -split "`r?`n")) {
        if ($line -match ('^' + [regex]::Escape($serial) + '\s+(\S+)')) { $state = $Matches[1]; break }
    }
    if ($state -ne 'device') { Write-Log "serial=$serial 状态=$state（非 device）" 'WARN'; return $false }
    $model = Get-DeviceModel $serial
    if ($ExpectedModel -and $model -notmatch [regex]::Escape($ExpectedModel)) {
        Write-Log "serial=$serial 机型=$model（期望 $ExpectedModel，跳过）" 'WARN'
        return $false
    }
    Write-Log "serial=$serial 机型=$model 已就绪" 'OK'
    return $true
}

# ---------- 1) 已经连上就用它（serial 可能是 ip:port 或 mdns 名） ----------
Write-Log '步骤1：检查现有 transport'
$devOut = Invoke-Adb @('devices') | Out-String
$cands = @()
foreach ($line in ($devOut -split "`r?`n")) {
    if ($line -match ('^(' + [regex]::Escape($PhoneIp) + ':\d+|adb-[^\s]+_adb-tls-connect\._tcp)\s+(device|offline|unauthorized)')) {
        $cands += $Matches[1]
    }
}
foreach ($c in $cands) {
    if (Test-TargetSerial $c) { Write-Output "SERIAL=$c"; exit 0 }
}

# ---------- 2) 从 mDNS 拿实时端口（永不硬编码） ----------
Write-Log '步骤2：adb mdns services 解析 _adb-tls-connect._tcp'
$mdns = Invoke-Adb @('mdns', 'services') | Out-String
$ports = @()
foreach ($line in ($mdns -split "`r?`n")) {
    if ($line -match '_adb-tls-connect\._tcp' -and $line -match ([regex]::Escape($PhoneIp) + ':(\d+)')) {
        $ports += [int]$Matches[1]
    }
}
$ports = $ports | Select-Object -Unique
if ($ports.Count -gt 0) {
    Write-Log ("mDNS 广告端口：" + ($ports -join ', '))
    foreach ($p in $ports) {
        $serial = "$PhoneIp`:$p"
        Write-Log "尝试 adb connect $serial"
        $r = (Invoke-Adb @('connect', $serial) | Out-String).Trim()
        Write-Log "  -> $r"
        if (Test-TargetSerial $serial) { Write-Output "SERIAL=$serial"; exit 0 }
    }
} else {
    Write-Log "mDNS 未看到 $PhoneIp 的 _adb-tls-connect 广告（adbd 未启动或 mDNS 被抑制）" 'WARN'
}

# ---------- 3) 兜底：扫 adbd 端口段（mDNS 缺失时唯一手段） ----------
if ($Scan -or $ports.Count -eq 0) {
    Write-Log "步骤3：扫描 $PhoneIp`:$ScanStart-$ScanEnd（threads=$ScanThreads tmo=$ScanTimeoutMs）"
    $src = @"
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Net.Sockets;
public class AdbPortScan {
  public static int[] Run(string host, int start, int end, int tmo, int threads) {
    var open = new ConcurrentBag<int>();
    var opts = new System.Threading.Tasks.ParallelOptions { MaxDegreeOfParallelism = threads };
    int chunk = 128;
    int chunks = (end - start + chunk) / chunk;
    System.Threading.Tasks.Parallel.For(0, chunks, opts, c => {
      for (int p = start + c * chunk; p < start + (c + 1) * chunk && p <= end; p++) {
        try {
          using (var s = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp)) {
            var ar = s.BeginConnect(host, p, null, null);
            if (ar.AsyncWaitHandle.WaitOne(tmo, false)) { try { s.EndConnect(ar); open.Add(p); } catch { } }
          }
        } catch { }
      }
    });
    var l = new List<int>(open); l.Sort();
    return l.ToArray();
  }
}
"@
    try {
        if (-not ('AdbPortScan' -as [type])) { Add-Type -TypeDefinition $src -Language CSharp -ErrorAction Stop }
        $open = [AdbPortScan]::Run($PhoneIp, $ScanStart, $ScanEnd, $ScanTimeoutMs, $ScanThreads)
        Write-Log ("扫描完成，开放端口 " + $(if ($open.Count) { $open -join ',' } else { '(无)' }))
        foreach ($p in $open) {
            $serial = "$PhoneIp`:$p"
            $r = (Invoke-Adb @('connect', $serial) | Out-String).Trim()
            Write-Log "尝试 $serial -> $r"
            if (Test-TargetSerial $serial) { Write-Output "SERIAL=$serial"; exit 0 }
        }
    } catch {
        Write-Log "端口扫描不可用：$($_.Exception.Message)" 'ERROR'
    }
}

Write-Log "未能连上 $PhoneIp —— 若该机 ping 通且端口 RST，说明手机端『无线调试』已关闭或 adbd 未运行，需在手机上重新开启（或用 USB 线连一次执行 adb tcpip）" 'ERROR'
Write-Output 'SERIAL='
exit 1