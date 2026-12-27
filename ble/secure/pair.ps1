# pair.ps1 -- BLE pairing / unpair / status via WinRT (no third-party deps)
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File pair.ps1 -Action status -Mac FF:FF:7B:02:1C:F2
#   powershell -NoProfile -ExecutionPolicy Bypass -File pair.ps1 -Action pair   -Mac FF:FF:7B:02:1C:F2 [-Kind ConfirmOnly|ProvidePin] [-Pin 000000]
#   powershell -NoProfile -ExecutionPolicy Bypass -File pair.ps1 -Action unpair -Mac FF:FF:7B:02:1C:F2
#
# Machine lines (stdout):
#   PAIR_DEVICE name=... id=... canPair=0|1 isPaired=0|1
#   PAIR_STATUS action=status isPaired=0|1 canPair=0|1
#   PAIR_ACTION action=pair|unpair status=Paired|... isPaired=0|1
#   PAIR_ERROR <reason>
# Exit: 0 ok / 2 device not found / 3 unsupported / 4 pair failed / 64 bad args

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][ValidateSet('status', 'pair', 'unpair')][string]$Action,
  [Parameter(Mandatory = $true)][string]$Mac,
  [ValidateSet('ConfirmOnly', 'ProvidePin')][string]$Kind = 'ConfirmOnly',
  [string]$Pin
)

$ErrorActionPreference = 'Stop'

function Convert-MacToUInt64([string]$m) {
  $hex = ($m -replace '[^0-9A-Fa-f]', '').ToUpperInvariant()
  if ($hex.Length -ne 12) { throw "bad mac: $m" }
  return [Convert]::ToUInt64($hex, 16)
}

Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]
$asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
  })[0]

function Await($winRtTask, $resultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($resultType)
  $netTask = $asTask.Invoke($null, @($winRtTask))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}

try {
  [void][Windows.Devices.Bluetooth.BluetoothLEDevice, Windows.Devices.Bluetooth, ContentType = WindowsRuntime]
  [void][Windows.Devices.Enumeration.DeviceInformation, Windows.Devices.Enumeration, ContentType = WindowsRuntime]
  [void][Windows.Devices.Enumeration.DevicePairingKinds, Windows.Devices.Enumeration, ContentType = WindowsRuntime]
  [void][Windows.Devices.Enumeration.DevicePairingResultStatus, Windows.Devices.Enumeration, ContentType = WindowsRuntime]
} catch {
  Write-Output "PAIR_ERROR winrt_unavailable: $($_.Exception.Message)"
  exit 3
}

$addr = Convert-MacToUInt64 $Mac
$selector = [Windows.Devices.Bluetooth.BluetoothLEDevice]::GetDeviceSelectorFromBluetoothAddress($addr)
$devices = Await ([Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($selector)) ([Windows.Devices.Enumeration.DeviceInformationCollection])
if ($devices.Count -eq 0) {
  Write-Output "PAIR_ERROR device_not_found mac=$Mac"
  exit 2
}

$dev = $devices[0]
$pairing = $dev.Pairing
Write-Output ("PAIR_DEVICE name='{0}' id={1} canPair={2} isPaired={3}" -f $dev.Name, $dev.Id, [int]$pairing.CanPair, [int]$pairing.IsPaired)

if ($Action -eq 'status') {
  Write-Output ("PAIR_STATUS action=status isPaired={0} canPair={1}" -f [int]$pairing.IsPaired, [int]$pairing.CanPair)
  exit 0
}

if ($Action -eq 'unpair') {
  if (-not $pairing.IsPaired) {
    Write-Output "PAIR_ACTION action=unpair status=NotPaired isPaired=0"
    exit 0
  }
  $r = Await ($pairing.UnpairAsync()) ([Windows.Devices.Enumeration.DeviceUnpairingResult])
  Write-Output ("PAIR_ACTION action=unpair status={0} isPaired={1}" -f $r.Status, [int]$pairing.IsPaired)
  exit 0
}

if ($pairing.IsPaired) {
  Write-Output "PAIR_ACTION action=pair status=AlreadyPaired isPaired=1"
  exit 0
}
if (-not $pairing.CanPair) {
  Write-Output "PAIR_ERROR cannot_pair (device not in pairable state / not advertising)"
  exit 3
}

$kinds = [Windows.Devices.Enumeration.DevicePairingKinds]::$Kind
$custom = $pairing.Custom

$script:accepted = $false
$handler = [Windows.Devices.Enumeration.TypedEventHandler[Windows.Devices.Enumeration.DeviceInformationCustomPairing, Windows.Devices.Enumeration.DevicePairingRequestedEventArgs]] {
  param($sender, $e)
  Write-Output ("PAIR_REQUEST kind={0} pin={1}" -f $e.PairingKind, $e.Pin)
  if ($e.PairingKind -eq [Windows.Devices.Enumeration.DevicePairingKinds]::ProvidePin) {
    if ($Pin) { $e.Accept($Pin); $script:accepted = $true }
    else { Write-Output "PAIR_ERROR need_pin (device requires PIN; rerun with -Pin)" }
  } elseif ($e.PairingKind -eq [Windows.Devices.Enumeration.DevicePairingKinds]::ConfirmOnly) {
    $e.Accept(); $script:accepted = $true
  } else {
    Write-Output ("PAIR_ERROR unsupported_kind {0}" -f $e.PairingKind)
  }
}
$null = $custom.add_PairingRequested($handler)

try {
  $result = Await ($custom.PairAsync($kinds)) ([Windows.Devices.Enumeration.DevicePairingResult])
  Write-Output ("PAIR_ACTION action=pair status={0} isPaired={1} accepted={2}" -f $result.Status, [int]$pairing.IsPaired, [int]$script:accepted)
  if ($result.Status -eq [Windows.Devices.Enumeration.DevicePairingResultStatus]::Paired) { exit 0 }
  exit 4
} catch {
  Write-Output "PAIR_ERROR pair_exception: $($_.Exception.Message)"
  exit 4
} finally {
  $null = $custom.remove_PairingRequested($handler)
}
