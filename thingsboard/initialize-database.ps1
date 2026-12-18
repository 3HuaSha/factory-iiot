. (Join-Path $PSScriptRoot 'common.ps1')
New-Item -ItemType Directory -Force -Path $secretDir, $logDir, (Join-Path $root 'data') | Out-Null
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
& icacls.exe $secretDir /inheritance:r /grant:r ($identity + ':(OI)(CI)F') 'SYSTEM:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not restrict the credential directory.' }

function New-LocalCredential([string]$name, [string]$fileName) {
    $file = Join-Path $secretDir $fileName
    if (Test-Path -LiteralPath $file) { return Import-Clixml -LiteralPath $file }
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    $password = ([BitConverter]::ToString($bytes)).Replace('-', '').ToLowerInvariant()
    $credential = New-Object Management.Automation.PSCredential($name, (ConvertTo-SecureString $password -AsPlainText -Force))
    $credential | Export-Clixml -LiteralPath $file
    return $credential
}

$admin = New-LocalCredential 'tb_local_admin' 'postgres-admin.credential.xml'
$app = New-LocalCredential 'thingsboard' 'database.credential.xml'
if (-not (Test-Path -LiteralPath (Join-Path $pgData 'PG_VERSION'))) {
    $pwFile = Join-Path $secretDir 'initdb-password.tmp'
    try {
        [IO.File]::WriteAllText($pwFile, $admin.GetNetworkCredential().Password, [Text.Encoding]::ASCII)
        & (Join-Path $pgBin 'initdb.exe') -D $pgData -U $admin.UserName --encoding=UTF8 --locale=C --auth-host=scram-sha-256 --auth-local=scram-sha-256 ('--pwfile=' + $pwFile)
        if ($LASTEXITCODE -ne 0) { throw 'Database initialization failed.' }
    } finally {
        if (Test-Path -LiteralPath $pwFile) { Remove-Item -LiteralPath $pwFile }
    }
    @"

# Dedicated local ThingsBoard database; not exposed to the LAN.
listen_addresses = '127.0.0.1'
port = 5433
max_connections = 30
shared_buffers = '64MB'
work_mem = '4MB'
maintenance_work_mem = '64MB'
timezone = 'UTC'
log_timezone = 'UTC'
"@ | Add-Content -LiteralPath (Join-Path $pgData 'postgresql.conf') -Encoding UTF8
}
Start-LocalPostgres
try {
    $env:PGPASSWORD = $admin.GetNetworkCredential().Password
    $psqlArgs = @('-h','127.0.0.1','-p','5433','-U',$admin.UserName,'-d','postgres','-v','ON_ERROR_STOP=1','-tAc')
    $exists = & (Join-Path $pgBin 'psql.exe') @psqlArgs "SELECT 1 FROM pg_roles WHERE rolname='thingsboard'"
    if ($LASTEXITCODE -ne 0) { throw 'Database connection failed.' }
    if ($exists -ne '1') {
        $sql = "CREATE ROLE thingsboard LOGIN PASSWORD '" + $app.GetNetworkCredential().Password + "';"
        $sql | & (Join-Path $pgBin 'psql.exe') -h 127.0.0.1 -p 5433 -U $admin.UserName -d postgres -v ON_ERROR_STOP=1
        if ($LASTEXITCODE -ne 0) { throw 'Application role creation failed.' }
    }
    $exists = & (Join-Path $pgBin 'psql.exe') @psqlArgs "SELECT 1 FROM pg_database WHERE datname='thingsboard'"
    if ($exists -ne '1') {
        & (Join-Path $pgBin 'createdb.exe') -h 127.0.0.1 -p 5433 -U $admin.UserName -O thingsboard -E UTF8 thingsboard
        if ($LASTEXITCODE -ne 0) { throw 'Application database creation failed.' }
    }
} finally {
    Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}
Write-Output 'Dedicated local database ready on 127.0.0.1:5433. Credentials are protected for the current Windows user.'
