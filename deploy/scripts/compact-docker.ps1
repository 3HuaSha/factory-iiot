$log = 'C:\carbon-deploy\compact-docker.log'
$vhd = 'C:\Users\User1\AppData\Local\Docker\wsl\disk\docker_data.vhdx'
$docker = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
$cfg = 'C:\carbon-deploy\docker-config'
$env:PATH = "$cfg;C:\Program Files\Docker\Docker\resources\bin;$env:PATH"
function Log($t) { "$(Get-Date -Format s) $t" | Out-File $log -Append -Encoding utf8 }
"" | Out-File $log -Encoding utf8
Log ("start size {0:n1} GB" -f ((Get-Item $vhd).Length/1GB))
try {
  & $docker --config $cfg desktop stop *>&1 | ForEach-Object { Log "$_" }
  wsl --shutdown
  $free = $false
  foreach ($i in 1..24) {
    Start-Sleep 5
    if (-not (Get-Process vmmemWSL -ErrorAction SilentlyContinue)) { $free = $true; break }
  }
  if (-not $free) { throw 'WSL VM still running; not compacting' }
  Log 'docker stopped, compacting'
  $dp = 'C:\carbon-deploy\compact.diskpart'
  "select vdisk file=`"$vhd`"`r`nattach vdisk readonly`r`ncompact vdisk`r`ndetach vdisk`r`nexit" | Out-File $dp -Encoding ascii
  diskpart /s $dp 2>&1 | Where-Object { $_ -match '\S' } | Select-Object -Last 8 | ForEach-Object { Log "$_" }
  Log ("after size {0:n1} GB" -f ((Get-Item $vhd).Length/1GB))
} catch { Log "ERROR $($_.Exception.Message)" }
finally {
  Log 'starting docker'
  & $docker --config $cfg desktop start *>&1 | ForEach-Object { Log "$_" }
  Log "done, exit $LASTEXITCODE"
}
