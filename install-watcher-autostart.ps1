$ErrorActionPreference = 'Stop'

$AppDir = $PSScriptRoot
$VbsPath = Join-Path $AppDir 'start-watcher-hidden.vbs'
$StartupDir = [Environment]::GetFolderPath('Startup')
$ShortcutPath = Join-Path $StartupDir 'AntigravityTokenMonitorWatcher.lnk'

$WshShell = New-Object -ComObject WScript.Shell
$Shortcut = $WshShell.CreateShortcut($ShortcutPath)
$Shortcut.TargetPath = "$env:WINDIR\System32\wscript.exe"
$Shortcut.Arguments = "`"$VbsPath`""
$Shortcut.WorkingDirectory = $AppDir
$Shortcut.Description = 'Auto-launch Antigravity Token Monitor when Antigravity starts'
$Shortcut.IconLocation = (Join-Path $AppDir 'assets\icon.ico')
$Shortcut.Save()

Write-Host "Installed startup shortcut: $ShortcutPath"
