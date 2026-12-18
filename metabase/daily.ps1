param([string]$FromDate='', [string]$ThroughDate='')
$ErrorActionPreference='Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1" -ErrorAction Stop
$root=Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Codex\VHCMIS-local'
$key=Join-Path $root 'private\vhcmis-site.dpapi'
$node=Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
function Invoke-ChromeDownload {
 $program=Join-Path $PSScriptRoot 'mis-daily.cjs'
 $arguments=$day
 if($history){$arguments+=" $last"}
 $si=New-Object Diagnostics.ProcessStartInfo
 $si.FileName=$node
 $si.Arguments='"'+$program+'" '+$arguments
 $si.UseShellExecute=$false
 $si.CreateNoWindow=$true
 $si.RedirectStandardInput=$true
 $si.RedirectStandardOutput=$true
 $si.RedirectStandardError=$true
 $si.WorkingDirectory=Split-Path $program -Parent
 $si.StandardOutputEncoding=[Text.Encoding]::UTF8
 $proc=[Diagnostics.Process]::Start($si)
 try {
  if(Test-Path -LiteralPath $key){
   $protected=ConvertTo-SecureString (Get-Content -Raw -LiteralPath $key).Trim()
   $buf=[Text.Encoding]::UTF8.GetBytes([Net.NetworkCredential]::new('local',$protected).Password)
   try{$proc.StandardInput.BaseStream.Write($buf,0,$buf.Length)}finally{[Array]::Clear($buf,0,$buf.Length)}
  }
  $proc.StandardInput.Close()
  $err=$proc.StandardError.ReadToEndAsync()
  while($null -ne ($line=$proc.StandardOutput.ReadLine())){Write-DailyLog $line}
  $proc.WaitForExit()
  if($proc.ExitCode -ne 0){throw "Chrome export did not finish. Exit $($proc.ExitCode)"}
 }finally{$proc.StandardInput.Close();$proc.Dispose()}
}
function Write-DailyLog([string]$message){
 $line=(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')+' '+$message
 Add-Content -LiteralPath $logFile -Encoding utf8 -Value $line
 Write-Host $line
}
$zone=[TimeZoneInfo]::FindSystemTimeZoneById('Eastern Standard Time')
$day=[TimeZoneInfo]::ConvertTimeFromUtc([datetime]::UtcNow,$zone).AddDays(-1).ToString('yyyy-MM-dd')
$dir=Join-Path $root "daily\$day"
$last=$day
$history=($FromDate -ne '' -or $ThroughDate -ne '')
if($history){
 foreach($v in @($FromDate,$ThroughDate)){
  if($v -notmatch '^\d{4}-\d{2}-\d{2}$'){throw 'Invalid date format'}
  [void][datetime]::ParseExact($v,'yyyy-MM-dd',[cultureinfo]::InvariantCulture)
 }
 if($ThroughDate -gt $day -or $FromDate -gt $ThroughDate -or (([datetime]$ThroughDate)-([datetime]$FromDate)).Days -gt 7){throw 'Invalid report range'}
 $day=$FromDate
 $last=$ThroughDate
 $dir=Join-Path $root "daily\$day"
 if($day -ne $last){$dir=Join-Path $root "history\${day}_$last"}
}
[void][IO.Directory]::CreateDirectory($dir)
$logFile=Join-Path $dir 'daily.log'
try{$lock=[IO.File]::Open((Join-Path $root 'daily\run.lock'),'OpenOrCreate','ReadWrite','None')}catch{Write-Host 'BUSY_OR_LOCK_UNAVAILABLE';exit 3}
$status=0
try{
 Write-DailyLog "BEGIN $day $last"
 try {
  if(!(Test-Path -LiteralPath $key)){Write-DailyLog 'LOGIN_SETUP_NEEDED';throw 'Login setup required'}
  Invoke-ChromeDownload
 }catch{
  $status=1
  Write-DailyLog ('DOWNLOAD_INCOMPLETE '+$_.Exception.GetType().Name)
 }
 try{
  $files=@(Get-ChildItem -Path "$dir\*\*.xlsx" -File)
  if(!$files.Count){throw 'No files'}
  Write-DailyLog "IMPORT $($files.Count)"
  & "$PSScriptRoot\local.ps1" dailyimport -From $day -To $last | Out-Null
  $summary=Get-Content -Raw -LiteralPath "$dir\import.json" -Encoding utf8 | ConvertFrom-Json
  Write-DailyLog "IMPORTED $($summary.read) ALREADY_LOADED $($summary.already_loaded)"
  $count=$summary.files
  $needed=14
  if($history){
   $needed=11
   $count=@($files|Where-Object {$_.Directory.Name -notin @('jobs','schedule','fg')}).Count
  }
  if($count -ne $needed -or $summary.errors.Count -ne 0){$status=1}
 }catch{
  $status=2
  Write-DailyLog ('IMPORT_INCOMPLETE '+$_.Exception.GetType().Name)
 }
 Write-DailyLog "END $status"
}finally{$lock.Dispose()}
exit $status
