param([ValidateSet("init","start","stop","status","import","review","check","reader","sync","download","backup","dailyimport")][string]$Action="import",[string]$From="",[string]$To="",[string]$Reports="tube,cap,meter,ink,jobs")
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
function Invoke-Download{
 if(!$From){$From=(Get-Date).AddDays(-1).ToString("yyyy-MM-dd")}
 if(!$To){$To=$From}
 if($Reports -notmatch '^(tube|cap|meter|ink|jobs|tubecheck)(,(tube|cap|meter|ink|jobs|tubecheck))*$'){throw 'Unknown report'}
 if(@($Reports.Split(',') | Sort-Object -Unique).Count -ne $Reports.Split(',').Count){throw 'Repeated selection'}
 $request=Join-Path $root 'request.txt'
 if(Test-Path $request){throw 'One request is pending'}
 if(!(Get-Process -Name VHCMIS -ErrorAction SilentlyContinue)){Start-Process -FilePath "$PSScriptRoot\VHCMIS.exe" -WindowStyle Normal}
 $started=Get-Date
 $tmp=Join-Path $root "request-$PID.tmp"
 [System.IO.File]::WriteAllText($tmp,"$Reports|$From|$To")
 [System.IO.File]::Move($tmp,$request)
 try{
 Write-Host 'Waiting for site login and sequential downloads.'
 while((Get-Date)-lt $started.AddMinutes(30)){
  Start-Sleep -Seconds 4
  $status=Get-Item "$root\window-status.txt" -ErrorAction SilentlyContinue
  if($status -and $status.LastWriteTime -gt $started){
   $msg=Get-Content $status.FullName -Encoding UTF8 -Raw
   if($msg -match '完成下载'){Write-Host $msg;return}
   if($msg -match '已暂停|窗口已关闭|启动失败'){throw $msg}
  }
 }
 throw 'Download timeout. Check the window before resubmitting.'
 }finally{
  if((Test-Path -LiteralPath $request) -and ([IO.File]::ReadAllText($request) -eq "$Reports|$From|$To")){Remove-Item -LiteralPath $request}
 }
}
New-Item -Path $root -ItemType Directory -Force | Out-Null
if($Action -eq 'download'){Invoke-Download;return}
if($Action -eq 'review'){& $py -X utf8 "$PSScriptRoot\import_mis.py" --review;Check-Result 'review';return}
if($Action -eq 'status'){& "$bin\pg_ctl.exe" status -D $data;return}
if($Action -eq 'stop'){& "$bin\pg_ctl.exe" stop -D $data -m fast -w;Check-Result 'stop';return}
if($Action -eq 'init'){
 New-Item -Path $vault -ItemType Directory -Force | Out-Null
 $id=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
 & icacls.exe $vault /inheritance:r /grant:r ("*"+$id+":(OI)(CI)F") "*S-1-5-18:(OI)(CI)F" | Out-Null
 Check-Result 'local private directory'
}
$env:PGPASSWORD=Get-LocalKey 'mis_owner' ($Action -eq 'init')
try{
 if(!(Test-Path "$data\PG_VERSION")){
  if($Action -ne 'init'){throw 'Run init first'}
  $pw=Join-Path $vault 'init.pw'
  try{
   [IO.File]::WriteAllText($pw,$env:PGPASSWORD,[Text.Encoding]::ASCII)
   & "$bin\initdb.exe" -D $data -U mis_owner -E UTF8 --locale=C --auth=scram-sha-256 "--pwfile=$pw"
   Check-Result 'initdb'
  }finally{if(Test-Path -LiteralPath $pw){Remove-Item -LiteralPath $pw -Force}}
  @("listen_addresses = '127.0.0.1'","port = 55432","shared_buffers = '64MB'","max_connections = 30","timezone = 'America/Toronto'","password_encryption = 'scram-sha-256'","log_statement = 'none'") | Add-Content -LiteralPath "$data\postgresql.conf" -Encoding ASCII
 }
 & "$bin\pg_ctl.exe" status -D $data | Out-Null
 if($LASTEXITCODE -ne 0){
  & "$bin\pg_ctl.exe" start -D $data -w -t 45 -l "$root\postgres.log"
  Check-Result 'start'
 }
 $actual=Invoke-LocalSql 'show data_directory;' 'postgres'
 if([IO.Path]::GetFullPath($actual.Trim()) -ne [IO.Path]::GetFullPath($data)){throw 'Unexpected PostgreSQL instance'}
 if($Action -eq 'init'){
  if(!(Invoke-LocalSql "SELECT 1 FROM pg_database WHERE datname='vhcmis';" 'postgres')){Invoke-LocalSql 'CREATE DATABASE vhcmis;' 'postgres'}
  $reader=Get-LocalKey 'mis_reader' $true
  if(!(Invoke-LocalSql "SELECT 1 FROM pg_roles WHERE rolname='mis_reader';")){Invoke-LocalSql "CREATE ROLE mis_reader LOGIN PASSWORD '$reader';"}
 }
 if($Action -eq 'check'){
  $env:PGUSER='mis_reader'
  $env:PGPASSWORD=Get-LocalKey 'mis_reader' $false
  & "$bin\psql.exe" -X -w -q -v ON_ERROR_STOP=1 -f "$PSScriptRoot\check_reader.sql"
  Check-Result 'read only user'
  return
 }
 if($Action -eq 'reader'){
  Add-Type -AssemblyName System.Windows.Forms
  [Windows.Forms.Clipboard]::SetText((Get-LocalKey 'mis_reader' $false))
  Write-Host 'Local read-only password copied to clipboard.';return
 }
 if($Action -eq 'backup'){
  & "$bin\pg_dump.exe" -w -Fc -f "$root\vhcmis-$(Get-Date -Format yyyyMMdd-HHmmss).dump" vhcmis
  Check-Result 'backup';return
 }
 if($Action -eq 'dailyimport'){
  if($From -notmatch '^\d{4}-\d{2}-\d{2}$'){throw 'Date required'}
  if(!$To){$To=$From}
  if($To -notmatch '^\d{4}-\d{2}-\d{2}$'){throw 'Invalid end date'}
  & $py -X utf8 "$PSScriptRoot\import_mis.py" --daily-date $From --through $To
  Check-Result 'daily MIS import'
  return
 }
 if($Action -eq 'sync'){
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
  Invoke-Download
  $env:PGPASSWORD=Get-LocalKey 'mis_owner' $false
 }
 if($Action -in @('import','sync','init')){
  if(Test-Path "$PSScriptRoot\schema.sql"){
   & "$bin\psql.exe" -X -w -q -v ON_ERROR_STOP=1 -f "$PSScriptRoot\schema.sql"
   Check-Result 'schema'
  }
  if($Action -ne 'init'){& $py -X utf8 "$PSScriptRoot\import_mis.py";Check-Result 'import'}
 }
 Invoke-LocalSql 'SELECT current_database(), current_setting(''port''), version();'
}finally{Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue}


