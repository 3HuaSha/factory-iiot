. (Join-Path $PSScriptRoot 'common.ps1')
if (-not (Test-Path -LiteralPath (Join-Path $root 'schema-installed.ok'))) { throw 'Run install-schema.ps1 before starting.' }
$running = Get-LocalThingsBoardProcess
if ($running) { Write-Output ('ThingsBoard is already running, PID ' + $running.Id + '. Open http://127.0.0.1:8086'); exit 0 }
foreach ($port in @(8086,1886)) {
    if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) { throw ('Port ' + $port + ' is occupied; no process was stopped.') }
}
Start-LocalPostgres
Set-LocalDatabaseCredential
$argsList = @(
    '-Xms256m', '-Xmx1024m', '-XX:ActiveProcessorCount=2', '-XX:MaxDirectMemorySize=128m',
    '-XX:+UseG1GC', '-XX:+UseStringDeduplication', '-Dplatform=windows',
    ('-Dinstall.data_dir="' + (Join-Path $appDir 'data') + '"'),
    ('-Dlogging.config="' + (Join-Path $appDir 'conf\logback.xml') + '"'),
    '-jar', ('"' + $tbJar + '"')
)
try {
    $process = Start-Process -FilePath $javaExe -ArgumentList $argsList -WorkingDirectory (Join-Path $appDir 'conf') -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir 'thingsboard.out.log') -RedirectStandardError (Join-Path $logDir 'thingsboard.err.log')
    [IO.File]::WriteAllText((Join-Path $root 'thingsboard.pid'), [string]$process.Id)
    Write-Output ('ThingsBoard starting, PID ' + $process.Id + '. Open http://127.0.0.1:8086 after startup. MQTT ' + $env:MQTT_BIND_ADDRESS + ':' + $env:MQTT_BIND_PORT + '.')
} finally {
    Remove-Item Env:SPRING_DATASOURCE_PASSWORD -ErrorAction SilentlyContinue
}
