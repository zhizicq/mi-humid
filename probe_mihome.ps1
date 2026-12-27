# probe_mihome.ps1 — 米家 UI 取证探针（t1 续跑用）
# 用法： powershell -ExecutionPolicy Bypass -File G:\Downloads\ai\mi-humid\probe_mihome.ps1
# 前置：手机上「开发者选项 → 无线调试」已打开（配对 key 已钉住，无需再配对码）
# 说明：只做取证（读 UI），不做任何开/关设备动作；不点购买/绑定/删除。

param(
  [string]$Ip = "192.168.3.34",
  [string]$OutDir = "G:\Downloads\ai\mi-humid",
  [string]$Adb = "C:\Users\a3692\Tools\platform-tools\adb.exe",
  [int]$Pages = 3
)

$ErrorActionPreference = "Continue"
$shots = Join-Path $OutDir "shots"
$dumps = Join-Path $OutDir "dumps"
New-Item -ItemType Directory -Force -Path $shots, $dumps | Out-Null

function Log($m) { Write-Output ("[" + (Get-Date -Format "HH:mm:ss") + "] " + $m) }

# ---------- 1. 解析连接端点（mDNS 优先，兜底扫 30000-62000） ----------
function Resolve-Serial {
  for ($i = 0; $i -lt 3; $i++) {
    $out = (& $Adb mdns services 2>&1 | Out-String)
    $line = ($out -split "`n" | Where-Object { $_ -match "$([regex]::Escape($Ip)):\d+" } | Select-Object -First 1)
    if ($line -and ($line -match "$([regex]::Escape($Ip)):(\d+)")) {
      $port = $matches[1]
      Log "mDNS 发现 $Ip`:$port"
      & $Adb connect "$Ip`:$port" | Out-Null
      Start-Sleep -Seconds 2
      $dev = (& $Adb devices 2>&1 | Out-String)
      if ($dev -match "$([regex]::Escape($Ip)):$port\s+device") { return "$Ip`:$port" }
    }
    Start-Sleep -Seconds 2
  }
  # 兜底：TCP 扫端口（只认能握手的）
  Log "mDNS 无广告，开始扫 30000-62000 ..."
  $src = @'
using System; using System.Collections.Concurrent; using System.Collections.Generic; using System.Net.Sockets;
public class PS { public static string Run(string h,int s,int e,int t,int th){
  var o=new ConcurrentBag<int>(); int c=64; int n=(e-s+1+c-1)/c;
  System.Threading.Tasks.Parallel.For(0,n,new System.Threading.Tasks.ParallelOptions{MaxDegreeOfParallelism=th},k=>{
    for(int p=s+k*c;p<s+(k+1)*c&&p<=e;p++){ try{ using(var sk=new Socket(AddressFamily.InterNetwork,SocketType.Stream,ProtocolType.Tcp)){ var ar=sk.BeginConnect(h,p,null,null); if(ar.AsyncWaitHandle.WaitOne(t,false)){ try{sk.EndConnect(ar);o.Add(p);}catch{} } } }catch{} }
  });
  var l=new List<int>(o); l.Sort(); return l.Count==0?"-":string.Join(",",l); } }
'@
  Add-Type -TypeDefinition $src -Language CSharp
  $ports = [PS]::Run($Ip, 30000, 62000, 700, 512)
  Log "扫描结果: $ports"
  foreach ($p in ($ports -split ",")) {
    if ($p -eq "-") { continue }
    & $Adb connect "$Ip`:$p" | Out-Null
    Start-Sleep -Seconds 1
    $dev = (& $Adb devices 2>&1 | Out-String)
    if ($dev -match "$([regex]::Escape($Ip)):$p\s+device") { return "$Ip`:$p" }
  }
  return $null
}

$serial = Resolve-Serial
if (-not $serial) {
  Log "失败：拿不到 adb 连接。请在手机上重新打开「开发者选项 → 无线调试」（已配对，无需新配对码）。"
  exit 2
}
Log "SERIAL=$serial"

function Sh([string]$cmd) { (& $Adb -s $serial shell $cmd 2>&1 | Out-String).Trim() }

# ---------- 2. 设备信息 ----------
$info = [ordered]@{}
foreach ($k in "ro.product.model","ro.product.brand","ro.build.version.release","ro.build.version.sdk","ro.miui.ui.version.name","ro.product.device") {
  $info[$k] = Sh "getprop $k"
}
$info["wm_size"] = Sh "wm size"
$info["wm_density"] = Sh "wm density"
$info["id"] = Sh "id"
$info["smarthome_pkg"] = (Sh "pm list packages com.xiaomi.smarthome")
$info["smarthome_version"] = ((Sh "dumpsys package com.xiaomi.smarthome") -split "`n" | Where-Object { $_ -match "versionName" } | Select-Object -First 1)
$info.GetEnumerator() | ForEach-Object { Log ("INFO " + $_.Key + " = " + $_.Value) }
$info.GetEnumerator() | ForEach-Object { "$($_.Key) = $($_.Value)" } | Set-Content (Join-Path $OutDir "device-info.txt")

# ---------- 3. 唤醒解锁 ----------
Sh "input keyevent KEYCODE_WAKEUP" | Out-Null
Start-Sleep -Milliseconds 700
$focus = Sh "dumpsys window | grep -E 'mCurrentFocus|mDreamingLockscreen'"
Log "focus(after wake): $focus"
if ($focus -match "NotificationShade|Keyguard|StatusBar") {
  Sh "input keyevent 82" | Out-Null
  Start-Sleep -Milliseconds 500
  Sh "input swipe 540 1900 540 700 220" | Out-Null
  Start-Sleep -Seconds 2
  $focus = Sh "dumpsys window | grep mCurrentFocus"
  Log "focus(after unlock): $focus"
  if ($focus -match "NotificationShade|Keyguard") {
    Log "疑似锁屏有密码，停止（需要用户手动解锁后重跑本脚本）。"
    exit 3
  }
}

# ---------- 4. 启动米家 ----------
Sh "monkey -p com.xiaomi.smarthome -c android.intent.category.LAUNCHER 1" | Out-Null
Start-Sleep -Seconds 6
Log ("focus(mihome): " + (Sh "dumpsys window | grep mCurrentFocus"))

function Grab([string]$tag) {
  $png = Join-Path $shots "$tag.png"
  & $Adb -s $serial exec-out screencap -p > $png 2>$null
  $size = (Get-Item $png).Length
  Sh "uiautomator dump /sdcard/ui_probe.xml" | Out-Null
  $xml = Join-Path $dumps "$tag.xml"
  & $Adb -s $serial pull /sdcard/ui_probe.xml $xml 2>&1 | Out-Null
  Log "grab $tag : png=$size bytes xml=$((Get-Item $xml).Length) bytes"
  return $xml
}

function Nodes([string]$xmlPath) {
  [xml]$x = Get-Content $xmlPath -Encoding UTF8
  $out = @()
  foreach ($n in $x.SelectNodes("//node")) {
    $t = $n.GetAttribute("text"); $d = $n.GetAttribute("content-desc"); $b = $n.GetAttribute("bounds")
    if ($t -or $d) {
      $cx = $null; $cy = $null
      if ($b -match "\[(\d+),(\d+)\]\[(\d+),(\d+)\]") {
        $cx = [int](([int]$matches[1] + [int]$matches[3]) / 2)
        $cy = [int](([int]$matches[2] + [int]$matches[4]) / 2)
      }
      $out += [pscustomobject]@{ text = $t; desc = $d; bounds = $b; cx = $cx; cy = $cy; cls = $n.GetAttribute("class"); clickable = $n.GetAttribute("clickable") }
    }
  }
  return $out
}

# ---------- 5. 首页 + 翻页取证 ----------
$rows = @()
for ($p = 0; $p -lt $Pages; $p++) {
  $xml = Grab ("page{0:d2}" -f $p)
  $nodes = Nodes $xml
  $hit = $nodes | Where-Object { $_.text -match "加湿|Aivi|aivi|空调" -or $_.desc -match "加湿|Aivi|aivi|空调" }
  $rows += $hit | ForEach-Object { [pscustomobject]@{ page = $p; text = $_.text; desc = $_.desc; bounds = $_.bounds; cx = $_.cx; cy = $_.cy; clickable = $_.clickable } }
  Log ("page{0} 节点数={1} 命中={2}" -f $p, $nodes.Count, $hit.Count)
  if ($p -lt $Pages - 1) { Sh "input swipe 540 1800 540 600 300" | Out-Null; Start-Sleep -Seconds 2 }
}

Write-Output ""
Write-Output "===== 命中节点（加湿 / Aivi / 空调） ====="
$rows | Format-Table -AutoSize | Out-String -Width 300 | Write-Output
$rows | Export-Csv (Join-Path $OutDir "hits.csv") -NoTypeInformation -Encoding UTF8

Write-Output ""
Write-Output "全部带文本节点（首页）："
(Nodes (Join-Path $dumps "page00.xml")) | Format-Table -AutoSize | Out-String -Width 300 | Write-Output
