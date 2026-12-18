. (Join-Path $PSScriptRoot 'common.ps1')
$process = Get-LocalThingsBoardProcess
if ($process) {
    Stop-Process -Id $process.Id
    $null = $process.WaitForExit(15000)
    Write-Output 'Local ThingsBoard stopped.'
}
$pidFile = Join-Path $root 'thingsboard.pid'
if (Test-Path -LiteralPath $pidFile) { Remove-Item -LiteralPath $pidFile }
& (Join-Path $pgBin 'pg_ctl.exe') -D $pgData status *> $null
if ($LASTEXITCODE -eq 0) {
    $process = Start-Process -FilePath (Join-Path $pgBin 'pg_ctl.exe') -ArgumentList @('-D',('"'+$pgData+'"'),'-m','fast','-w','-t','30','stop') -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir 'postgresql-stop.out.log') -RedirectStandardError (Join-Path $logDir 'postgresql-stop.err.log')
    if (-not $process.WaitForExit(35000) -or $process.ExitCode -ne 0) { throw 'Database shutdown did not finish; inspect PostgreSQL logs.' }
}
Write-Output 'Local PostgreSQL stopped. All data files retained.'
