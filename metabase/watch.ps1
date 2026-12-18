param([switch]$Once)
$ErrorActionPreference='Stop'
$folder=Join-Path $env:USERPROFILE 'Downloads\表格'
$root=Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Codex\VHCMIS-local'
$mutex=New-Object Threading.Mutex($false,'Local\VHCMIS-Excel-Monitor')
if(!$mutex.WaitOne(0)){throw 'The local MIS folder monitor is already running.'}
$stopFlag=Join-Path $root 'monitor-stop.flag'
$status=Join-Path $root 'monitor-status.txt'
if(Test-Path -LiteralPath $stopFlag){Remove-Item -LiteralPath $stopFlag}
function Write-MonitorStatus([string]$state){
 "$(Get-Date -Format s) $state" | Set-Content -LiteralPath $status -Encoding UTF8
}
function Get-WorkbookState{
 $items=@(Get-ChildItem -LiteralPath $folder -File -Filter '*.xlsx')
 if(Test-Path "$root\inbox"){$items+=@(Get-ChildItem -LiteralPath "$root\inbox" -Filter '*.xlsx' -File -Recurse)}
 return (($items | Where-Object {!$_.Name.StartsWith('~$')} | Sort-Object FullName | ForEach-Object {"$($_.FullName)|$($_.Length)|$($_.LastWriteTimeUtc.Ticks)"}) -join "`n")
}
try{
 Write-Host "正在监控 $folder 。关闭此窗口即可停止，不会访问网站。"
 Write-MonitorStatus "运行中，等候文件稳定"
 $previous=$null
 do{
  if(Test-Path -LiteralPath $stopFlag){break}
  $before=Get-WorkbookState
  if($previous -ne $before){
   Start-Sleep -Seconds 8
   if(Test-Path -LiteralPath $stopFlag){break}
   if((Get-WorkbookState) -ne $before){continue}
   Write-Host "$(Get-Date -Format s)  文件已稳定，开始核对。"
   $runLog=Join-Path $root 'monitor-last.log'
   $ErrorActionPreference='Continue'
   & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "$PSScriptRoot\local.ps1" import *> $runLog
   $result=$LASTEXITCODE
   $ErrorActionPreference='Stop'
   Get-Content -LiteralPath $runLog | Write-Host
   if($result -ne 0){Write-Warning '导入存在异常，请核对上方提示。修复问题后重新投放文件或重新运行。'}
   if($result -eq 0){Write-MonitorStatus '运行中，最近一次导入成功'}else{Write-MonitorStatus '运行中，最近一次导入有异常，查看 monitor-last.log'}
   $previous=$before
   if($Once){exit $result}
  }
  Start-Sleep -Seconds 20
 }while(!$Once)
}finally{Write-MonitorStatus "已停止";$mutex.ReleaseMutex();$mutex.Dispose()}

