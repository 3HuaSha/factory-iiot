. (Join-Path $PSScriptRoot 'common.ps1')
$process = Get-LocalThingsBoardProcess
if ($process) { Write-Output ('ThingsBoard PID: ' + $process.Id) } else { Write-Output 'ThingsBoard is not running.' }
& (Join-Path $pgBin 'pg_isready.exe') -h 127.0.0.1 -p 5433
Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -in @(8086,1886,5433) } | Select-Object LocalAddress,LocalPort,OwningProcess
