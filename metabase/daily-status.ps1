$ErrorActionPreference='Stop'
$name='VHCMIS-Daily-0930'
$base=Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Codex\VHCMIS-local\daily'
$names=[ordered]@{
 tube='软管生产';cap_meter='盖子计数器';cap_pack='盖子包装';jobs='在产工单';schedule='排产总表';fg='软管成品库存'
 finished='完工';shipped='已发货';available='期间可用库存';cancel='取消托盘';customer_pallet='客户托盘';shipping_plan='发货排程';scan='全班次转仓';qc='质量检验'
}
try{
 $t=Get-ScheduledTask -TaskName $name
 $i=Get-ScheduledTaskInfo -TaskName $name
 Write-Host "Windows 任务  $name   $($t.State)"
 Write-Host "下次执行  $($i.NextRunTime.ToString('yyyy-MM-dd HH:mm'))"
}catch{Write-Host '无法读取 Windows 任务状态，以下为本地文件记录。'}
$dir=Get-ChildItem -LiteralPath $base -Directory | Where-Object {$_.Name -match '^\d{4}-\d\d-\d\d$'} | Sort-Object Name -Descending | Select-Object -First 1
if(!$dir){Write-Host '尚未执行';return}
Write-Host "最近报表日期  $($dir.Name)    在产、排产和成品库存按导出日记录"
$missing=@()
foreach($k in $names.Keys){
 if(!(Get-ChildItem -Path (Join-Path $dir.FullName "$k\*.xlsx") -File -ErrorAction SilentlyContinue)){$missing+=$names[$k]}
}
Write-Host "已下载  $(14-$missing.Count) / 14"
if($missing.Count){Write-Host ('尚未取得  '+($missing -join '、')) -ForegroundColor Yellow}
$log=Join-Path $dir.FullName 'daily.log'
$last=Get-Content $log -Encoding utf8 -Tail 1
if($last -match ' END 0$'){Write-Host '本次导入成功。打开或刷新 Metabase 即可。' -ForegroundColor Green}
elseif($last -match ' END [1-9]'){Write-Host '有报表未完成，请检查公司网络、登录信息或下方错误。' -ForegroundColor Yellow}
else{Write-Host '最近一次任务正在运行或已中断。请核对上方任务状态。'}
$summary=Join-Path $dir.FullName 'import.json'
if(Test-Path $summary){
 $s=Get-Content -Raw -Encoding utf8 $summary|ConvertFrom-Json
 Write-Host "上一次导入核对  新读取 $($s.read) 份，之前已入库 $($s.already_loaded) 份，异常 $($s.errors.Count) 份。"
 foreach($e in $s.errors){Write-Host $e -ForegroundColor Yellow}
}
Write-Host "明细记录  $log"
Get-Content -LiteralPath $log -Tail 5 -Encoding utf8

