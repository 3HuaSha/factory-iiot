. (Join-Path $PSScriptRoot 'common.ps1')
Start-LocalPostgres
$backupDir = Join-Path $root 'backups'
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
$destination = Join-Path $backupDir ('thingsboard-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.dump')
$credential = Import-Clixml -LiteralPath (Join-Path $secretDir 'database.credential.xml')
try {
    $env:PGPASSWORD = $credential.GetNetworkCredential().Password
    & (Join-Path $pgBin 'pg_dump.exe') -h 127.0.0.1 -p 5433 -U $credential.UserName -d thingsboard -Fc -f $destination
    if ($LASTEXITCODE -ne 0) { throw 'Database backup failed.' }
} finally {
    Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}
Write-Output ('Database backup created: ' + $destination)
