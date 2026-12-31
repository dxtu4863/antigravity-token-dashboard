Set-Location $PSScriptRoot
if ($env:HTTP_PROXY -or $env:HTTPS_PROXY -or $env:http_proxy -or $env:https_proxy) {
  $env:NODE_USE_ENV_PROXY = '1'
}
$ElectronExe = Join-Path $PSScriptRoot 'node_modules\electron\dist\electron.exe'
if (Test-Path $ElectronExe) {
  Start-Process -FilePath $ElectronExe -ArgumentList '.' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden
} else {
  npm start
}
