$StartupDir = [Environment]::GetFolderPath('Startup')
$ShortcutPath = Join-Path $StartupDir 'AntigravityTokenMonitorWatcher.lnk'

if (Test-Path $ShortcutPath) {
  Remove-Item $ShortcutPath -Force
  Write-Host "Removed startup shortcut: $ShortcutPath"
} else {
  Write-Host "No startup shortcut found."
}

# Stop running watcher if any (match exact script path)
$WatcherPath = Join-Path $PSScriptRoot 'watch-antigravity.ps1'
Get-CimInstance Win32_Process | Where-Object {
  $_.Name -eq 'powershell.exe' -and $_.CommandLine -and $_.CommandLine.IndexOf($WatcherPath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
} | ForEach-Object {
  Stop-Process -Id $_.ProcessId -Force
  Write-Host "Stopped watcher PID: $($_.ProcessId)"
}
