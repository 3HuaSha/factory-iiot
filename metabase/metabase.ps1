param([ValidateSet('setup','start','status','open','password','backup','stop','mcp-login')][string]$Action='start')
$ErrorActionPreference='Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1" -ErrorAction Stop
$docs=[Environment]::GetFolderPath('MyDocuments')
$root=Join-Path $docs 'Codex\VHCMIS-local'
$bin=Join-Path $docs 'Codex\thingsboard-local\runtime\postgresql\bin'
$data=Join-Path $root 'pgdata'
$vault=Join-Path $root 'private'
$py=Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe'
$env:PGHOST='127.0.0.1'
$env:PGPORT="55432"
$env:PGUSER='mis_owner'
$env:PGDATABASE='vhcmis'
$env:PGCLIENTENCODING='UTF8'
$env:PGCONNECT_TIMEOUT='6'
$env:PGSSLMODE='disable'
$env:PYTHONUTF8='1'
$env:VHCMIS_HOME=$root
$env:VHCMIS_BIN=$bin
$env:VHCMIS_SOURCE=Join-Path $env:USERPROFILE 'Downloads\表格'
function Check-Result([string]$Step){if($LASTEXITCODE -ne 0){throw "Failed $Step ($LASTEXITCODE)"}}
function Get-LocalKey([string]$Role,[bool]$Create){
 $file=Join-Path $vault "$Role.dpapi"
 if(!(Test-Path -LiteralPath $file)){
  if(!$Create){throw 'Local key unavailable. Use the original Windows account.'}
  $a=New-Object byte[] 30
  $rng=[Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($a)
  $rng.Dispose()
  $text=[Convert]::ToBase64String($a)
  ConvertFrom-SecureString (ConvertTo-SecureString $text -AsPlainText -Force) | Set-Content -LiteralPath $file -Encoding ASCII
 }
 $sec=ConvertTo-SecureString (Get-Content -LiteralPath $file -Raw).Trim()
 return [Net.NetworkCredential]::new('local',$sec).Password
}
function Invoke-LocalSql([string]$Sql,[string]$Db='vhcmis'){
 $Sql | & "$bin\psql.exe" -X -q -A -t -w -v ON_ERROR_STOP=1 -d $Db -f -
 Check-Result 'psql'
}

$mb=Join-Path $root 'metabase'
$java=(Get-ChildItem -Path "$mb\runtime\*\bin\java.exe" | Select-Object -First 1).FullName
$jar=Join-Path $mb 'metabase.jar'
$pidFile=Join-Path $mb 'java.pid'
$url='http://127.0.0.1:3000'
$ProgressPreference='SilentlyContinue'
function Get-MisJava {
 if(Test-Path -LiteralPath $pidFile){
  $idText=(Get-Content -LiteralPath $pidFile -Raw).Trim()
  if($idText -match '^\d+$'){
   $proc=Get-Process -Id ([int]$idText) -ErrorAction SilentlyContinue
   if($proc -and $proc.Path -eq $java -and (Get-Item $pidFile).LastWriteTime -ge $proc.StartTime.AddSeconds(-2)){return $proc}
  }
 }
}
function Test-MisMetabase {
 try{return 'ok' -eq (Invoke-RestMethod -Uri "$url/api/health" -UseBasicParsing -TimeoutSec 4).status}catch{return $false}
}
function Copy-Admin {
 Add-Type -AssemblyName System.Windows.Forms
 [System.Windows.Forms.Clipboard]::SetText((Get-LocalKey 'metabase_admin' $false))
 Write-Host 'Metabase administrator: 123456@gmail.com'
 Write-Host 'Password copied to clipboard. Paste it into the local sign-in page and clear the clipboard afterwards.'
}
if($Action -eq 'password'){Copy-Admin;return}
$proc=Get-MisJava
if($Action -eq 'status'){
 if($proc -and (Test-MisMetabase)){Write-Host "Metabase is ready at $url"}elseif($proc){Write-Host 'Starting or waiting for PostgreSQL'}else{Write-Host 'Metabase is stopped'}
 return
}
if($Action -eq 'stop'){
 if($proc){Stop-Process -InputObject $proc -ErrorAction Stop;Write-Host 'Local MIS Metabase stopped.'}
 return
}
if(!(Test-Path -LiteralPath $jar) -or !$java){throw 'Local Metabase or Java 25 not found'}
& "$PSScriptRoot\local.ps1" start
if($Action -eq 'setup'){
 $env:PGPASSWORD=Get-LocalKey 'mis_owner' $false
 try{
  $apppw=Get-LocalKey 'mb_app' $true
  if(!(Invoke-LocalSql "SELECT 1 FROM pg_roles WHERE rolname='mb_app'")){Invoke-LocalSql "CREATE ROLE mb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '$apppw';"}
  if(!(Invoke-LocalSql "SELECT 1 FROM pg_database WHERE datname='metabase_app'")){Invoke-LocalSql "CREATE DATABASE metabase_app OWNER mb_app TEMPLATE template0 ENCODING 'UTF8';" 'postgres'}
  if((Invoke-LocalSql "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='metabase_app'") -ne 'mb_app'){throw 'Unexpected database owner'}
  Invoke-LocalSql "REVOKE ALL ON DATABASE metabase_app FROM PUBLIC; GRANT CONNECT,TEMP ON DATABASE metabase_app TO mb_app;" 'metabase_app'
  Invoke-LocalSql "REVOKE ALL ON SCHEMA public FROM PUBLIC; GRANT USAGE,CREATE ON SCHEMA public TO mb_app;" 'metabase_app'
  if((Invoke-LocalSql "SELECT has_database_privilege('mb_app','vhcmis','connect');") -ne 'f'){throw 'Metadata user should not have MIS access'}
  $null=Get-LocalKey 'mb_encryption' $true
 }finally{Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue}
}
if($Action -eq 'backup'){
 $env:PGPASSWORD=Get-LocalKey 'mb_app' $false
 try{
  & "$bin\pg_dump.exe" -U mb_app -h 127.0.0.1 -p 55432 -w -Fc -f "$mb\metabase_app-$(Get-Date -Format yyyyMMdd-HHmmss).dump" metabase_app
  Check-Result 'Metabase backup'
 }finally{Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue}
 return
}
if(!$proc){
 if(Test-MisMetabase){throw 'Another server is using port 3000'}
 $env:MB_DB_TYPE='postgres'
 $env:MB_DB_HOST='127.0.0.1'
 $env:MB_DB_PORT='55432'
 $env:MB_DB_DBNAME='metabase_app'
 $env:MB_DB_USER='mb_app'
 $env:MB_DB_PASS=Get-LocalKey 'mb_app' $false
 $env:MB_ENCRYPTION_SECRET_KEY=Get-LocalKey 'mb_encryption' $false
 $env:MB_SESSION_SECRET_KEY=Get-LocalKey 'mb_session' $true
 $env:MB_JETTY_HOST='127.0.0.1'
 $env:MB_JETTY_PORT='3000'
 $env:MB_SITE_URL=$url
 $env:MB_ANON_TRACKING_ENABLED='false'
 $env:MB_CHECK_FOR_UPDATES='false'
 $env:MB_LOAD_SAMPLE_CONTENT='false'
 $env:MB_LOAD_SAMPLE_DATA='false'
 $env:MB_PLUGINS_DIR=Join-Path $mb 'plugins'
 $env:MB_SITE_LOCALE='zh-CN'
 $env:MB_REPORT_TIMEZONE='America/Toronto'
 $env:MB_ENABLE_PUBLIC_SHARING='false'
 $env:MB_JETTY_MAXTHREADS='32'
 try{
  $proc=Start-Process -FilePath $java -ArgumentList @('-Xms192m','-Xmx1408m','-XX:ActiveProcessorCount=4','-Dfile.encoding=UTF-8','-Duser.timezone=America/Toronto','--add-opens=java.base/java.nio=ALL-UNNAMED','-jar','metabase.jar') -WorkingDirectory $mb -WindowStyle Hidden -PassThru -RedirectStandardOutput "$mb\log\metabase.log" -RedirectStandardError "$mb\log\stderr.log"
  Set-Content $pidFile -Value $proc.Id -Encoding ASCII
 }finally{Remove-Item Env:MB_DB_PASS,Env:MB_ENCRYPTION_SECRET_KEY,Env:MB_SESSION_SECRET_KEY -ErrorAction SilentlyContinue}
 Write-Host "Metabase starting, PID $($proc.Id)"
}
if($Action -in @('open','mcp-login')){
 for($i=0;$i -lt 100;$i++){
  if(!(Get-MisJava)){throw 'Java process stopped. Check the Metabase log.'}
  if(Test-MisMetabase){
   if($Action -eq 'open'){Start-Process "$url/dashboard/1";return}
   $cli=(Get-Command codex.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
   if(!$cli){
    $package=Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
    if($package){$cli=Join-Path $package.InstallLocation 'app\resources\codex.exe'}
   }
   if(!$cli -or !(Test-Path -LiteralPath $cli)){throw 'Cannot locate Codex. Please open the Codex app.'}
   $target=(& $cli mcp get metabase --json | Out-String | ConvertFrom-Json)
   if(!$target.enabled -or $target.transport.url -ne "$url/api/metabase-mcp"){throw 'Check Codex Metabase connection address first.'}
   Write-Host 'Sign in to local Metabase and approve the Codex connection in your browser.'
   & $cli mcp login metabase --oauth-client-registration dcr --scopes 'agent:content:read,agent:query:run,agent:sql:run,agent:content:write'
   Check-Result 'Codex Metabase sign in'
   return
  }
  Start-Sleep 3
 }
 throw 'Still starting. See the local log.'
}
