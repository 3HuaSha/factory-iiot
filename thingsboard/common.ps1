$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$pgBin = Join-Path $root 'runtime\postgresql\bin'
$pgData = Join-Path $root 'data\postgresql'
$logDir = Join-Path $root 'logs'
$secretDir = Join-Path $root 'private'
$env:PATH = (Join-Path $root 'runtime\java\bin') + ';' + $pgBin + ';' + $env:PATH
$env:JAVA_HOME = Join-Path $root 'runtime\java'
$env:HTTP_BIND_ADDRESS = '127.0.0.1'
$env:HTTP_BIND_PORT = '8086'
$env:MQTT_BIND_ADDRESS = '172.21.81.134'
$env:MQTT_BIND_PORT = '1886'
$env:COAP_ENABLED = 'false'
$env:LWM2M_ENABLED = 'false'
$env:LWM2M_ENABLED_BS = 'false'
$env:SNMP_ENABLED = 'false'
$env:EDGES_ENABLED = 'false'
$env:TB_QUEUE_TYPE = 'in-memory'
$env:SPRING_DATASOURCE_URL = 'jdbc:postgresql://127.0.0.1:5433/thingsboard'
$env:SPRING_DATASOURCE_USERNAME = 'thingsboard'
$env:SPRING_DATASOURCE_MAXIMUM_POOL_SIZE = '5'
$env:UPDATES_ENABLED = 'false'
$env:USAGE_STATS_REPORT_ENABLED = 'false'
$env:TB_SERVICE_ID = 'tb-local-windows'
$env:LOCAL_JS_THREAD_POOL_SIZE = '4'
$env:LOCAL_JS_SANDBOX_MONITOR_THREAD_POOL_SIZE = '1'
$appDir = Join-Path $root 'application\thingsboard'
$env:BASE = $appDir
$tbJar = Join-Path $appDir 'lib\thingsboard.jar'
$env:LOADER_PATH = (Join-Path $appDir 'conf') + ',' + (Join-Path $appDir 'extensions')
$env:SQL_DATA_FOLDER = Join-Path $appDir 'data\sql'
$javaExe = Join-Path $env:JAVA_HOME 'bin\java.exe'

function Get-LocalThingsBoardProcess {
    $pidFile = Join-Path $root 'thingsboard.pid'
    if (-not (Test-Path -LiteralPath $pidFile)) { return $null }
    $savedId = [int]([IO.File]::ReadAllText($pidFile).Trim())
    $savedProcess = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $savedId) -ErrorAction SilentlyContinue
    if ($savedProcess -and $savedProcess.ExecutablePath -eq $javaExe -and $savedProcess.CommandLine.Contains($tbJar)) {
        return Get-Process -Id $savedId -ErrorAction SilentlyContinue
    }
    return $null
}

function Start-LocalPostgres {
    & (Join-Path $pgBin 'pg_ctl.exe') -D $pgData status *> $null
    if ($LASTEXITCODE -eq 0) { return }
    $argsList = @('-D', ('"' + $pgData + '"'), '-l', ('"' + (Join-Path $logDir 'postgresql.log') + '"'), '-w', '-t', '60', 'start')
    $process = Start-Process -FilePath (Join-Path $pgBin 'pg_ctl.exe') -ArgumentList $argsList -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir 'postgresql-start.out.log') -RedirectStandardError (Join-Path $logDir 'postgresql-start.err.log')
    if (-not $process.WaitForExit(65000)) { throw 'PostgreSQL startup timed out; inspect logs.' }
    if ($process.ExitCode -ne 0) { throw 'PostgreSQL did not start; inspect logs.' }
}

function Set-LocalDatabaseCredential {
    $credential = Import-Clixml -LiteralPath (Join-Path $secretDir 'database.credential.xml')
    $env:SPRING_DATASOURCE_PASSWORD = $credential.GetNetworkCredential().Password
}
