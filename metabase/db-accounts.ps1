param([switch]$CheckLayout)
$ErrorActionPreference='Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1" -ErrorAction Stop
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
$vault=Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Codex\VHCMIS-local\private'
$accounts=@('mis_reader','mb_app','mis_owner')
$dbs=@('vhcmis','metabase_app','vhcmis')
$roles=@('业务分析 · 只读','看板应用库 · 可写','本地实例 · 超级用户')
function Read-VhDbPassword([int]$index) {
 if($index -lt 0 -or $index -ge 3){throw 'Invalid account'}
 $file=Join-Path $vault ($accounts[$index]+'.dpapi')
 $secure=ConvertTo-SecureString (Get-Content -Raw -LiteralPath $file).Trim()
 try{return [Net.NetworkCredential]::new('local',$secure).Password}finally{$secure.Dispose()}
}
$form=[Windows.Forms.Form]::new()
$form.Text='本机 MIS  ·  PostgreSQL 连接信息'
$form.ClientSize=[Drawing.Size]::new(680,340)
$form.StartPosition='CenterScreen'
$form.FormBorderStyle='FixedDialog'
$form.MaximizeBox=$false
$form.AutoScaleMode='Dpi'
$form.Font=[Drawing.Font]::new('Microsoft YaHei UI',10)
function Add-VhDbLabel($text,$x,$y,$w,$h) {
 $label=[Windows.Forms.Label]::new()
 $label.Text=$text
 $label.SetBounds($x,$y,$w,$h)
 $form.Controls.Add($label)
}
Add-VhDbLabel 'PostgreSQL      127.0.0.1      端口 55432' 22 18 630 30
Add-VhDbLabel '用户名' 22 62 140 25
Add-VhDbLabel '数据库' 173 62 150 25
Add-VhDbLabel '用途与权限' 335 62 200 25
for($i=0;$i -lt 3;$i++){
 $y=96+48*$i
 Add-VhDbLabel $accounts[$i] 22 $y 149 29
 Add-VhDbLabel $dbs[$i] 173 $y 156 29
 Add-VhDbLabel $roles[$i] 335 $y 203 29
 $b=[Windows.Forms.Button]::new()
 $b.Text='复制密码'
 $b.Tag=$i
 $b.SetBounds(548,($y-6),108,35)
 $b.Add_Click({
  param($sender,$eventArgs)
  $idx=[int]$sender.Tag
  try{
   $data=[Windows.Forms.DataObject]::new()
   $data.SetText((Read-VhDbPassword $idx),[Windows.Forms.TextDataFormat]::UnicodeText)
   $data.SetData('ExcludeClipboardContentFromMonitorProcessing',$false,[IO.MemoryStream]::new([byte[]]@(1,0,0,0)))
   [Windows.Forms.Clipboard]::SetDataObject($data,$true,5,100)
   $status.Text=$accounts[$idx]+' 的密码已复制。粘贴完成后请清空剪贴板。'
  }catch{$status.Text='未复制。请确认使用原 Windows 账户，并检查剪贴板是否可用。'}
  finally{$data=$null}
 })
 $form.Controls.Add($b)
}
$status=[Windows.Forms.Label]::new()
$status.SetBounds(22,238,636,38)
$status.ForeColor=[Drawing.Color]::FromArgb(16,97,91)
$status.Text='只在点击时解密所选密码。分析数据建议用 mis_reader。'
$form.Controls.Add($status)
Add-VhDbLabel '只用于数据库连接。查看或修改看板优先使用 Metabase 网页或已授权的 API。' 22 284 646 53
try{
 if($CheckLayout){
  if(@($form.Controls | Where-Object {$_ -is [Windows.Forms.Button]}).Count -ne 3){throw 'Check buttons'}
  $tmp=[Windows.Forms.DataObject]::new()
  $tmp.SetText('layout-test',[Windows.Forms.TextDataFormat]::UnicodeText)
  $tmp.SetData('ExcludeClipboardContentFromMonitorProcessing',$false,[IO.MemoryStream]::new([byte[]]@(1,0,0,0)))
  if($tmp.GetText() -ne 'layout-test'){throw 'Cannot prepare clipboard data'}
  Write-Host 'Layout and test data OK'
  return
 }
 $form.Add_Shown({$form.Activate()})
 [void]$form.ShowDialog()
}finally{$form.Dispose()}

