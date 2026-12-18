. (Join-Path $PSScriptRoot 'common.ps1')
$marker = Join-Path $root 'schema-installed.ok'
if (Test-Path -LiteralPath $marker) { Write-Output 'Schema is already installed.'; exit 0 }
Start-LocalPostgres
Set-LocalDatabaseCredential
$argsList = @(
    '-Xms256m', '-Xmx1024m', '-XX:ActiveProcessorCount=2', '-XX:MaxDirectMemorySize=128m',
    '-Dloader.main=org.thingsboard.server.ThingsboardInstallApplication',
    ('-Dinstall.data_dir="' + (Join-Path $appDir 'data') + '"'),
    '-Dinstall.load_demo=true', '-Dinstall.upgrade=false', '-Dspring.jpa.hibernate.ddl-auto=none',
    ('-Dlogging.config="' + (Join-Path $appDir 'install\logback.xml') + '"'),
    '-cp', ('"' + $tbJar + '"'), 'org.springframework.boot.loader.launch.PropertiesLauncher'
)
try {
    $process = Start-Process -FilePath $javaExe -ArgumentList $argsList -WorkingDirectory (Join-Path $appDir 'conf') -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir 'schema-install.out.log') -RedirectStandardError (Join-Path $logDir 'schema-install.err.log')
    Write-Output ('Initializing ThingsBoard database; installer PID ' + $process.Id)
    while (-not $process.WaitForExit(1000)) { }
    if ($process.ExitCode -ne 0) { throw 'ThingsBoard schema installation failed. See logs/schema-install.out.log.' }
    [IO.File]::WriteAllText($marker, 'ThingsBoard 4.3.1.8; local demo assets initialized.')
    Write-Output 'ThingsBoard database schema and demo account initialized.'
} finally {
    Remove-Item Env:SPRING_DATASOURCE_PASSWORD -ErrorAction SilentlyContinue
}
