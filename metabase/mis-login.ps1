$ErrorActionPreference='Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1" -ErrorAction Stop
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$dir=Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Codex\VHCMIS-local\private'
if(!(Test-Path -LiteralPath $dir)){throw '找不到本机 MIS 配置目录。'}
$dest=Join-Path $dir 'vhcmis-site.dpapi'
$f=[Windows.Forms.Form]::new()
$f.Text='VHCMIS 公司内网登录设置'
$f.StartPosition='CenterScreen'
$f.TopMost=$true
$f.FormBorderStyle='FixedDialog'
$f.AutoScaleMode='Dpi'
$f.ClientSize=[Drawing.Size]::new(525,310)
$f.MaximizeBox=$false
$f.Font=[Drawing.Font]::new('Microsoft YaHei UI',10)
function Add-MisLabel($value,$x,$y,$w,$h){
 $l=[Windows.Forms.Label]::new();$l.Text=$value;$l.SetBounds($x,$y,$w,$h);$f.Controls.Add($l)
}
Add-MisLabel '请输入公司 MIS 账号。请勿输入 Metabase 密码。' 23 18 492 27
Add-MisLabel '网址  http://vhcmis.viva.local/Login.aspx' 23 47 490 25
Add-MisLabel 'MIS 用户名' 23 88 108 28
Add-MisLabel 'MIS 密码' 23 134 108 28
$u=[Windows.Forms.TextBox]::new();$u.SetBounds(138,85,356,30);$f.Controls.Add($u)
$p=[Windows.Forms.TextBox]::new();$p.UseSystemPasswordChar=$true;$p.SetBounds(138,131,356,30);$f.Controls.Add($p)
Add-MisLabel "仅使用本机 Windows 账户加密保存。登录时会通过公司内网 HTTP 提交给 MIS。保存后将验证下载，每天上午 9:30 运行。" 23 181 475 62
$save=[Windows.Forms.Button]::new();$save.Text='加密保存';$save.SetBounds(260,252,125,37);$f.Controls.Add($save)
$no=[Windows.Forms.Button]::new();$no.Text='取消';$no.SetBounds(395,252,100,37);$no.DialogResult='Cancel';$f.Controls.Add($no)
$f.AcceptButton=$save;$f.CancelButton=$no
$save.DialogResult='OK'
$f.Add_Shown({$f.Activate();[void]$u.Focus()})
try {
 while($true){
  $outcome=$f.ShowDialog()
  if($outcome -ne 'OK'){exit 2}
  if([string]::IsNullOrWhiteSpace($u.Text) -or !$p.Text){continue}
  $step='组合输入'
  try{
   $record=@{username=$u.Text.Trim();password=$p.Text} | ConvertTo-Json -Compress
   $step='Windows 加密'
   $cipher=ConvertFrom-SecureString (ConvertTo-SecureString -String $record -AsPlainText -Force)
   $step='检查加密'
   $verify=ConvertTo-SecureString $cipher
   if([Net.NetworkCredential]::new('local',$verify).Password -cne $record){throw 'verify'}
   $step='保存加密文件'
   [IO.File]::WriteAllText($dest,$cipher,[Text.Encoding]::ASCII)
   $p.Clear();$u.Clear()
   Write-Host 'SAVED'
   break
  }catch{
   $why=$_.Exception.GetType().Name
   [void][Windows.Forms.MessageBox]::Show("$step 失败 ($why)。可以重试或取消。")
  }
 }
}finally{$f.Dispose()}

