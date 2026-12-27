#Requires -Version 5.1
<#
  discover.ps1 - 局域网米家(miio/miot)设备只读发现脚本  [v2]
  ---------------------------------------------------------------
  只做发现：miio hello 包(UDP 54321 标准发现包) + mDNS(_miio/_miot) + TCP 端口指纹。
  不发任何控制命令、不写设备、不改配置。

  为什么不用 python-miio / miiocli：
    本机无 Python。`python -V` 解析到 C:\Users\<u>\AppData\Local\Microsoft\WindowsApps\python.exe，
    那是 Windows Store 的 App Execution Alias 存根，实际执行返回 exit code 9009（未安装）。
    注册表 HKLM/HKCU\SOFTWARE\Python\PythonCore 为空，`py` 启动器不存在 → pip / python-miio 无从安装。
    因此本脚本用 .NET socket 手写与 python-miio 等价的探测逻辑。

  为什么先做 ARP 预热：
    对同网段不存在的 IP 发起 TCP connect 会阻塞到 ARP 解析失败（实测约 21s/批），
    全段 254×5 端口扫描要十几分钟。改为先向每个 IP 的 discard 端口发一个空 UDP 包
    （不产生任何应用层交互，只触发 ARP 解析），1.5s 后读邻居表得到活主机集合，
    再只对活主机做 TCP 扫描。同网段 liveness 由 ARP 唯一决定，不会漏活主机。

  用法:
    powershell -NoProfile -ExecutionPolicy Bypass -File .\discover.ps1
    常用参数: -LocalIp 192.168.3.2 -Subnet 192.168.3. -UdpWaitMs 3000 -ScanTcp
#>
[CmdletBinding()]
param(
    [string]$LocalIp         = '192.168.3.2',
    [string]$Subnet          = '192.168.3.',
    [int]$RangeStart         = 1,
    [int]$RangeEnd           = 254,
    [int]$UdpPort            = 54321,
    [int]$UdpWaitMs          = 3000,
    [int]$TcpTimeoutMs       = 2000,
    [int]$MaxConcurrency     = 32,
    [int[]]$TcpPorts         = @(80, 443, 8080, 9999, 54321),
    # 硬约束：手机不碰。默认排除 192.168.3.34（Redmi Note 9 5G）
    [string[]]$ExcludeIp     = @('192.168.3.34'),
    [switch]$SkipTcpScan,
    [string]$OutDir          = 'G:\Downloads\ai\mi-humid\miio'
)

$ErrorActionPreference = 'Continue'
$ProgressPreference    = 'SilentlyContinue'
$RawDir = Join-Path $OutDir 'raw'
New-Item -ItemType Directory -Force -Path $RawDir | Out-Null

$script:Log = New-Object System.Collections.Generic.List[string]
function Say {
    param([string]$Msg)
    $line = ('[{0}] {1}' -f (Get-Date -Format 'HH:mm:ss'), $Msg)
    Write-Host $line
    $script:Log.Add($line)
}
function Save-Text {
    param([string]$Path, [string[]]$Lines)
    [System.IO.File]::WriteAllLines($Path, [string[]]$Lines, (New-Object System.Text.UTF8Encoding($true)))
}
function BE32 {
    param([byte[]]$B, [int]$Off)
    return ([uint32]$B[$Off] -shl 24) -bor ([uint32]$B[$Off + 1] -shl 16) -bor ([uint32]$B[$Off + 2] -shl 8) -bor [uint32]$B[$Off + 3]
}

# ================================================================ 0. 环境
Say '=== 步骤 1：环境 ==='
Say ('PSVersion            : ' + $PSVersionTable.PSVersion.ToString())
Say ('LocalIp              : ' + $LocalIp + '   Subnet: ' + $Subnet + '0/24   Range: ' + $RangeStart + '-' + $RangeEnd)
Say ('排除目标(不碰)        : ' + ($ExcludeIp -join ', '))
$py = Get-Command python -ErrorAction SilentlyContinue
if ($py) {
    $pyOut = (& $py.Source -V 2>&1 | Out-String).Trim()
    $pyExit = $LASTEXITCODE
    Say ('python               : ' + $py.Source + '  -> 执行结果 "' + $pyOut + '" exit=' + $pyExit + '  (WindowsApps 存根，未安装)')
} else { Say 'python               : 未找到' }
Say ('py launcher          : ' + $(if (Get-Command py -ErrorAction SilentlyContinue) { '存在' } else { '不存在' }))
Say ('pip                  : ' + $(if (Get-Command pip -ErrorAction SilentlyContinue) { '存在' } else { '不存在' }))
Say ('miiocli              : ' + $(if (Get-Command miiocli -ErrorAction SilentlyContinue) { '存在' } else { '不存在 -> python-miio 无法安装，改用 .NET socket 手写探测' }))
$node = Get-Command node -ErrorAction SilentlyContinue
if ($node) { Say ('node                 : ' + (& node -v)) }

# ================================================================ 1. ARP 预热
Say ''
Say '=== 步骤 1b：ARP 预热（确定同网段活主机，避免对死 IP 空等）==='
$live = @{}
$ucWarm = New-Object System.Net.Sockets.UdpClient
try {
    $ucWarm.Client.Bind((New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Parse($LocalIp), 0)))
    [byte[]]$one = @(0)
    for ($i = $RangeStart; $i -le $RangeEnd; $i++) {
        $ip = $Subnet + $i
        if ($ExcludeIp -contains $ip) { continue }
        try {
            [void]$ucWarm.Send($one, 1, (New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Parse($ip), 9)))
        } catch { }
    }
} finally { $ucWarm.Close() }
Start-Sleep -Milliseconds 1500

$arp = @{}
try {
    Get-NetNeighbor -AddressFamily IPv4 -ErrorAction Stop |
        Where-Object { $_.IPAddress -like ($Subnet + '*') } |
        ForEach-Object {
            if ($_.LinkLayerAddress -and $_.LinkLayerAddress -ne '00-00-00-00-00-00' -and $_.State -ne 'Unreachable') {
                $arp[$_.IPAddress] = $_.LinkLayerAddress.ToUpper()
            }
        }
} catch {
    (& arp -a) -split "`r?`n" | ForEach-Object {
        if ($_ -match '(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\s+([0-9a-fA-F]{2}(-[0-9a-fA-F]{2}){5})') {
            $arp[$Matches[1]] = $Matches[2].ToUpper()
        }
    }
}
foreach ($k in $arp.Keys) { if ($ExcludeIp -notcontains $k) { $live[$k] = $true } }
Say ('活主机数(ARP): ' + $live.Count + '  -> ' + (($live.Keys | Sort-Object { [int]($_ -split '\.')[-1] }) -join ', '))

# ================================================================ 2. miio hello
function Invoke-MiioHello {
    param([string]$BindIp, [string[]]$Targets, [int]$Port = 54321, [int]$WaitMs = 3000)
    # miio hello 包（标准发现包，32 字节）: 21310020 + 28 x FF
    $hello = New-Object byte[] 32
    $hello[0] = 0x21; $hello[1] = 0x31; $hello[2] = 0x00; $hello[3] = 0x20
    for ($i = 4; $i -lt 32; $i++) { $hello[$i] = 0xFF }

    $results = New-Object System.Collections.Generic.List[object]
    $uc = New-Object System.Net.Sockets.UdpClient
    try {
        $uc.Client.ExclusiveAddressUse = $false
        $uc.Client.SetSocketOption([System.Net.Sockets.SocketOptionLevel]::Socket, [System.Net.Sockets.SocketOptionName]::ReuseAddress, $true)
        $uc.Client.Bind((New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Parse($BindIp), 0)))
        $uc.EnableBroadcast = $true
        $uc.Client.ReceiveTimeout = 400

        $sent = 0
        foreach ($t in $Targets) {
            try {
                [void]$uc.Send($hello, $hello.Length, (New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Parse($t), $Port)))
                $sent++
            } catch { Say ('  !! 发送 ' + $t + ' 失败: ' + $_.Exception.Message) }
        }
        Say ('  已发送 hello 包: ' + $sent + '/' + $Targets.Count + ' (广播 + 活主机单播)')

        $deadline = (Get-Date).AddMilliseconds($WaitMs)
        $remote = New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Any, 0)
        while ((Get-Date) -lt $deadline) {
            try { $buf = $uc.Receive([ref]$remote) } catch { continue }
            if ($buf.Length -lt 32) { continue }
            $hexAll = (($buf | ForEach-Object { $_.ToString('x2') }) -join '')
            $token  = (($buf[16..31] | ForEach-Object { $_.ToString('x2') }) -join '')
            $allF   = ($token -match '^f+$')
            $all0   = ($token -match '^0+$')
            $results.Add([pscustomobject]@{
                IP         = $remote.Address.ToString()
                Port       = $remote.Port
                Magic      = $hexAll.Substring(0, 4)
                Length     = $buf.Length
                HeaderLen  = (([int]$buf[2] -shl 8) -bor [int]$buf[3])
                Unknown    = $hexAll.Substring(8, 8)
                Did        = (BE32 $buf 8)
                Stamp      = (BE32 $buf 12)
                Token      = $token
                TokenState = $(if ($allF) { 'all-FF(设备不披露 token，正常)' } elseif ($all0) { 'all-00' } else { 'REAL-TOKEN!!' })
                Hex        = $hexAll
            })
        }
    } finally { $uc.Close() }
    return $results
}

Say ''
Say ('=== 步骤 2/3：miio hello (UDP ' + $UdpPort + '，只读发现包) ===')
$targets = @('255.255.255.255', ($Subnet + '255'))
foreach ($k in ($live.Keys | Sort-Object { [int]($_ -split '\.')[-1] })) { $targets += $k }

$udpLines = New-Object System.Collections.Generic.List[string]
$udpLines.Add('# miio hello probe   bind=' + $LocalIp + ' port=' + $UdpPort + ' wait=' + $UdpWaitMs + 'ms')
$udpLines.Add('# hello hex = 21310020' + ('ff' * 28))
$udpLines.Add('# 时间 = ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
$udpLines.Add('# targets = ' + ($targets -join ' '))

$helloRes = Invoke-MiioHello -BindIp $LocalIp -Targets $targets -Port $UdpPort -WaitMs $UdpWaitMs

if (-not $helloRes -or $helloRes.Count -eq 0) {
    Say ('!! 无任何应答：网段内没有设备在 UDP ' + $UdpPort + ' 上响应 miio hello')
    $udpLines.Add('RESULT: NO RESPONSE (0 个应答)')
} else {
    $seen = @{}
    foreach ($r in $helloRes) {
        $k = $r.IP + ':' + $r.Port
        if ($seen.ContainsKey($k)) { continue }
        $seen[$k] = $true
        Say ('  应答 <- ' + $r.IP + ':' + $r.Port + '  did=' + $r.Did + ' (0x' + $r.Did.ToString('x8') + ')  stamp=' + $r.Stamp + '  token=' + $r.TokenState)
        $udpLines.Add('RESPONSE ip=' + $r.IP + ' port=' + $r.Port + ' magic=' + $r.Magic + ' len=' + $r.Length +
            ' header_len=' + $r.HeaderLen + ' unknown=' + $r.Unknown +
            ' did_dec=' + $r.Did + ' did_hex=0x' + $r.Did.ToString('x8') +
            ' stamp_dec=' + $r.Stamp + ' stamp_hex=0x' + $r.Stamp.ToString('x8') +
            ' token=' + $r.Token + ' token_state=' + $r.TokenState)
        $udpLines.Add('  HEX ' + $r.Hex)
    }
    $udpLines.Add('RESULT: ' + $seen.Count + ' 个唯一应答')
}
Save-Text (Join-Path $RawDir 'udp-hello.txt') $udpLines

# ================================================================ 3. mDNS
function New-MdnsPtrQuery {
    param([string[]]$Labels)
    $ms = New-Object System.IO.MemoryStream
    $ms.Write([byte[]](0, 0), 0, 2)      # ID
    $ms.Write([byte[]](0, 0), 0, 2)      # flags
    $ms.Write([byte[]](0, 1), 0, 2)      # QDCOUNT
    $ms.Write([byte[]](0, 0), 0, 2)
    $ms.Write([byte[]](0, 0), 0, 2)
    $ms.Write([byte[]](0, 0), 0, 2)
    foreach ($l in $Labels) {
        $b = [System.Text.Encoding]::ASCII.GetBytes($l)
        $ms.WriteByte([byte]$b.Length); $ms.Write($b, 0, $b.Length)
    }
    $ms.WriteByte(0)
    $ms.Write([byte[]](0, 0x0c), 0, 2)   # QTYPE PTR
    $ms.Write([byte[]](0x80, 0x01), 0, 2) # QCLASS IN + QU(要求单播应答)
    return $ms.ToArray()
}
function Get-PrintableStrings {
    param([byte[]]$Bytes, [int]$MinLen = 4)
    $sb = New-Object System.Text.StringBuilder
    $out = New-Object System.Collections.Generic.List[string]
    foreach ($b in $Bytes) {
        if ($b -ge 0x20 -and $b -le 0x7e) { [void]$sb.Append([char]$b) }
        else { if ($sb.Length -ge $MinLen) { $out.Add($sb.ToString()) }; [void]$sb.Clear() }
    }
    if ($sb.Length -ge $MinLen) { $out.Add($sb.ToString()) }
    return $out
}

Say ''
Say '=== 步骤 2：mDNS (_miio._udp.local / _miot._udp.local) ==='
$mdnsLines = New-Object System.Collections.Generic.List[string]
$mdnsLines.Add('# mDNS PTR query  时间=' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
$queries = @(
    @{ Name = '_miio._udp.local'; Labels = @('_miio', '_udp', 'local') },
    @{ Name = '_miot._udp.local'; Labels = @('_miot', '_udp', 'local') },
    @{ Name = '_miio._udp';       Labels = @('_miio', '_udp') },
    @{ Name = '_miot._udp';       Labels = @('_miot', '_udp') }
)
$mdnsHits = New-Object System.Collections.Generic.List[object]
$ucM = New-Object System.Net.Sockets.UdpClient
try {
    $ucM.Client.ExclusiveAddressUse = $false
    $ucM.Client.SetSocketOption([System.Net.Sockets.SocketOptionLevel]::Socket, [System.Net.Sockets.SocketOptionName]::ReuseAddress, $true)
    $ucM.Client.Bind((New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Parse($LocalIp), 0)))
    $ucM.Client.ReceiveTimeout = 400
    $mcast = New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Parse('224.0.0.251'), 5353)

    foreach ($q in $queries) {
        $pkt = New-MdnsPtrQuery -Labels $q.Labels
        try { [void]$ucM.Send($pkt, $pkt.Length, $mcast) } catch { Say ('  !! mDNS 发送失败: ' + $_.Exception.Message) }
        Say ('  -> PTR ' + $q.Name)
        $deadline = (Get-Date).AddMilliseconds(2500)
        $remote = New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Any, 0)
        while ((Get-Date) -lt $deadline) {
            try { $buf = $ucM.Receive([ref]$remote) } catch { continue }
            if ($buf.Length -lt 12) { continue }
            $strs = (Get-PrintableStrings -Bytes $buf -MinLen 4) -join ' | '
            $mdnsHits.Add([pscustomobject]@{ Query = $q.Name; From = $remote.Address.ToString(); Len = $buf.Length; Strings = $strs })
            Say ('  应答 <- ' + $remote.Address.ToString() + ' (' + $buf.Length + 'B) : ' + $strs)
            $mdnsLines.Add('ANSWER query=' + $q.Name + ' from=' + $remote.Address.ToString() + ' len=' + $buf.Length + ' strings=' + $strs)
        }
    }
} finally { $ucM.Close() }
if ($mdnsHits.Count -eq 0) {
    Say '!! mDNS 无应答（_miio/_miot 未广播或设备不支持 mDNS）'
    $mdnsLines.Add('RESULT: NO RESPONSE')
}
Save-Text (Join-Path $RawDir 'mdns.txt') $mdnsLines

# ================================================================ 4. TCP 扫描
function Test-TcpBatch {
    param([object[]]$Jobs, [int]$TimeoutMs = 2000)
    $pending = New-Object System.Collections.Generic.List[object]
    foreach ($j in $Jobs) {
        $c = New-Object System.Net.Sockets.TcpClient
        try {
            $c.NoDelay = $true
            $ar = $c.BeginConnect($j.IP, $j.Port, $null, $null)
            $pending.Add([pscustomobject]@{ IP = $j.IP; Port = $j.Port; Client = $c; Async = $ar })
        } catch { try { $c.Close() } catch { } }
    }
    $open = New-Object System.Collections.Generic.List[object]
    foreach ($p in $pending) {
        $ok = $false
        try {
            if ($p.Async.AsyncWaitHandle.WaitOne($TimeoutMs)) { $p.Client.EndConnect($p.Async); $ok = $true }
        } catch { $ok = $false }
        if ($ok) { $open.Add([pscustomobject]@{ IP = $p.IP; Port = $p.Port }) }
        try { $p.Client.Close() } catch { }
    }
    return $open
}

$openPorts = New-Object System.Collections.Generic.List[object]
Say ''
if ($SkipTcpScan) {
    Say '=== 步骤 4：TCP 端口扫描 已跳过 (-SkipTcpScan) ==='
} else {
    Say ('=== 步骤 4：TCP 端口扫描  目标=' + $live.Count + ' 台活主机  ports=' + ($TcpPorts -join ',') + '  并发<=' + $MaxConcurrency + '  超时=' + $TcpTimeoutMs + 'ms ===')
    $jobs = New-Object System.Collections.Generic.List[object]
    foreach ($ip in ($live.Keys | Sort-Object { [int]($_ -split '\.')[-1] })) {
        foreach ($p in $TcpPorts) { $jobs.Add([pscustomobject]@{ IP = $ip; Port = $p }) }
    }
    Say ('总探测 ' + $jobs.Count + ' 个 ip:port 组合')
    $idx = 0
    while ($idx -lt $jobs.Count) {
        $n = [Math]::Min($MaxConcurrency, $jobs.Count - $idx)
        $batch = @()
        for ($k = 0; $k -lt $n; $k++) { $batch += $jobs[$idx + $k] }
        $idx += $n
        foreach ($o in (Test-TcpBatch -Jobs $batch -TimeoutMs $TcpTimeoutMs)) {
            $openPorts.Add($o)
            Say ('  OPEN ' + $o.IP + ':' + $o.Port)
        }
    }
    Say ('开放端口数: ' + $openPorts.Count)
}

# ================================================================ 5. HTTP 指纹
$fingerprints = @{}
if ($openPorts.Count -gt 0) {
    Say ''
    Say '=== 步骤 4b：HTTP 指纹 ==='
    # 注意: 必须按 IP+Port 去重; 只按 IP 去重会把同主机的 80 条目挤掉（v1 的 bug）
    $webTargets = $openPorts | Where-Object { $_.Port -eq 80 -or $_.Port -eq 8080 -or $_.Port -eq 443 } |
        Sort-Object IP, Port -Unique
    foreach ($w in $webTargets) {
        $scheme = 'http'; if ($w.Port -eq 443) { $scheme = 'https' }
        $url = $scheme + '://' + $w.IP + ':' + $w.Port + '/'
        $title = ''; $server = ''; $code = ''
        try {
            $resp = Invoke-WebRequest -Uri $url -TimeoutSec 3 -UseBasicParsing -ErrorAction Stop
            $code = [int]$resp.StatusCode
            $server = [string]$resp.Headers['Server']
            $m = [regex]::Match($resp.Content, '(?is)<title[^>]*>(.*?)</title>')
            if ($m.Success) { $title = ($m.Groups[1].Value -replace '\s+', ' ').Trim() }
        } catch {
            $r = $_.Exception.Response
            if ($r) { $code = [int]$r.StatusCode; $server = [string]$r.Headers['Server'] }
            else { $code = 'ERR:' + $_.Exception.Message.Split("`n")[0] }
        }
        $fingerprints[$w.IP + ':' + $w.Port] = [pscustomobject]@{ Url = $url; Code = $code; Server = $server; Title = $title }
        Say ('  ' + $url + ' -> code=' + $code + ' server=' + $server + ' title=' + $title)
    }
}

# ================================================================ 6. 汇总
Say ''
Say '=== 步骤 4c：ARP 邻居表 + OUI 厂牌线索 ==='
$miOui = @{
    # 本次实测经 api.macvendors.com 核实过的条目
    '58-B6-23' = 'Beijing Xiaomi Mobile Software Co., Ltd (已核实)'
    'D4-F0-EA' = 'Beijing Xiaomi Mobile Software Co., Ltd (已核实)'
    '70-A6-BD' = 'Honor Device Co., Ltd. (已核实)'
    # 小米/米家常见 OUI（社区汇总，未逐一核实）
    '78-11-DC' = 'Xiaomi'; '64-09-80' = 'Xiaomi'; 'F0-B4-29' = 'Xiaomi'; '50-8F-4C' = 'Xiaomi'
    '04-CF-8C' = 'Xiaomi'; '64-B4-73' = 'Xiaomi'; '7C-49-EB' = 'Xiaomi'; '78-02-F8' = 'Xiaomi'
    '28-6C-07' = 'Xiaomi'; '04-E6-76' = 'Xiaomi'; 'FC-64-BA' = 'Xiaomi'; '8C-53-C3' = 'Xiaomi'
    'C4-0B-CB' = 'Xiaomi'; '9C-99-A0' = 'Xiaomi'; 'D4-97-0B' = 'Xiaomi'; '38-A2-8B' = 'Xiaomi'
    '24-18-C8' = 'Xiaomi'; 'B0-E2-35' = 'Xiaomi'; 'A4-C1-38' = 'Xiaomi'; '5C-02-14' = 'Xiaomi'
    'AC-C1-EE' = 'Xiaomi'; '0C-1D-AF' = 'Xiaomi'; 'E4-AA-EC' = 'Xiaomi'; 'F8-A4-5F' = 'Xiaomi'
}
function Get-VendorHint {
    param([string]$Mac)
    if (-not $Mac) { return '(no MAC)' }
    if ($Mac -eq 'FF-FF-FF-FF-FF-FF') { return 'broadcast (非真实主机)' }
    $oui = $Mac.Substring(0, 8)
    if ($miOui.ContainsKey($oui)) { return $miOui[$oui] + ' (OUI ' + $oui + ')' }
    $b0 = [Convert]::ToByte($Mac.Substring(0, 2), 16)
    if (($b0 -band 2) -eq 2) { return 'randomized/private MAC (手机常见) OUI ' + $oui }
    return 'unknown OUI ' + $oui
}

$allIps = @{}
foreach ($k in $arp.Keys) { $allIps[$k] = $true }
foreach ($o in $openPorts) { $allIps[$o.IP] = $true }
foreach ($r in $helloRes) { $allIps[$r.IP] = $true }

$csv = New-Object System.Collections.Generic.List[object]
foreach ($ip in ($allIps.Keys | Sort-Object { [int]($_ -split '\.')[-1] })) {
    $mac = $arp[$ip]
    $ports = (($openPorts | Where-Object { $_.IP -eq $ip } | ForEach-Object { $_.Port } | Sort-Object) -join ' ')
    $h = $helloRes | Where-Object { $_.IP -eq $ip } | Select-Object -First 1
    $fp80 = $fingerprints[$ip + ':80']
    if (-not $fp80) { $fp80 = $fingerprints[$ip + ':8080'] }
    $fp443 = $fingerprints[$ip + ':443']
    $csv.Add([pscustomobject]@{
        IP         = $ip
        MAC        = $mac
        Vendor     = (Get-VendorHint -Mac $mac)
        OpenTCP    = $ports
        MiioDid    = $(if ($h) { $h.Did } else { '' })
        MiioStamp  = $(if ($h) { $h.Stamp } else { '' })
        MiioToken  = $(if ($h) { $h.TokenState } else { '' })
        HttpCode   = $(if ($fp80) { $fp80.Code } else { '' })
        HttpServer = $(if ($fp80) { $fp80.Server } else { '' })
        HttpTitle  = $(if ($fp80) { $fp80.Title } else { '' })
        Https443   = $(if ($fp443) { $fp443.Code } else { '' })
        Note       = $(if ($h) { 'miio UDP54321 应答' } else { '' })
    })
    Say ('  ' + $ip.PadRight(14) + ' ' + ([string]$mac).PadRight(18) + ' tcp[' + $ports + ']' + $(if ($h) { '  MIio-DID=' + $h.Did } else { '' }))
}
$csvPath = Join-Path $RawDir 'portscan.csv'
if ($csv.Count -gt 0) { $csv | Export-Csv -Path $csvPath -NoTypeInformation -Encoding UTF8 }
else { Save-Text $csvPath @('IP,MAC,Vendor,OpenTCP,MiioDid,MiioStamp,MiioToken,HttpCode,HttpServer,HttpTitle,Note') }
Say ''
Say ('CSV -> ' + $csvPath + '  (' + $csv.Count + ' 行)')
Save-Text (Join-Path $RawDir 'env.txt') $script:Log
Say ''
Say '=== 完成 ==='
