$ErrorActionPreference='Stop'
$name='VHCMIS-Daily-0930'
$account=[Security.Principal.WindowsIdentity]::GetCurrent().Name
if((Get-TimeZone).Id -ne 'Eastern Standard Time'){throw 'Check Toronto time zone before registration'}
if(Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue){throw 'This task already exists'}
$script=Join-Path $PSScriptRoot 'run-daily.vbs'
foreach($f in @('run-daily.vbs','daily.ps1','local.ps1','mis-daily.cjs','import_mis.py')){
 if(!(Test-Path -LiteralPath (Join-Path $PSScriptRoot $f))){throw 'Missing program'}
}
$action=New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\wscript.exe" -Argument ('//B //NoLogo "'+$script+'"') -WorkingDirectory $PSScriptRoot
$trigger=New-ScheduledTaskTrigger -Daily -At '09:30'
$principal=New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
$settings=New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 50) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -Description 'VHCMIS 昨日报表和当前快照，逐份下载并导入本机 MIS 库。' -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Select-Object TaskName,State
Get-ScheduledTaskInfo -TaskName $name | Select-Object NextRunTime

