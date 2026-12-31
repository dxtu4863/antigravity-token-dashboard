param(
  [int]$PollSeconds = 3,
  [switch]$NoInitialLaunch
)

$ErrorActionPreference = 'SilentlyContinue'

# Single-instance mutex so duplicate watchers never stack up
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\AntigravityTokenMonitorWatcher', [ref]$createdNew)
if (-not $createdNew) {
  exit 0
}

$AppDir = $PSScriptRoot
$ElectronExe = Join-Path $AppDir 'node_modules\electron\dist\electron.exe'

function Test-MonitorRunning {
  $client = $null
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $iar = $client.BeginConnect('127.0.0.1', 3456, $null, $null)
    $connected = $iar.AsyncWaitHandle.WaitOne(200, $false)
    if ($connected -and $client.Connected) {
      $client.EndConnect($iar)
      return $true
    }
  } catch {}
  finally {
    if ($client) {
      try { $client.Dispose() } catch {}
    }
  }
  return $false
}

function Start-Monitor {
  if (-not (Test-Path $ElectronExe)) {
    return
  }
  if (Test-MonitorRunning) {
    return
  }

  if ($env:HTTP_PROXY -or $env:HTTPS_PROXY -or $env:http_proxy -or $env:https_proxy) {
    $env:NODE_USE_ENV_PROXY = '1'
  }

  Start-Process -FilePath $ElectronExe -ArgumentList '.' -WorkingDirectory $AppDir -WindowStyle Hidden
}

try {
  $wasRunning = $false
  if ($NoInitialLaunch) {
    $wasRunning = [bool](Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue)
  }

  while ($true) {
    $isRunning = [bool](Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue)

    if ($isRunning -and -not $wasRunning) {
      Start-Monitor
    }

    $wasRunning = $isRunning
    Start-Sleep -Seconds $PollSeconds
  }
} finally {
  if ($mutex) {
    if ($createdNew) {
      try { $mutex.ReleaseMutex() | Out-Null } catch {}
    }
    $mutex.Dispose()
  }
}
