$log = "C:\carbon-deploy\restart-docker.log"
"start $(Get-Date -Format s)" | Out-File $log
$env:PATH = "C:\carbon-deploy\docker-config;C:\Program Files\Docker\Docker\resources\bin;$env:PATH"
& docker --config C:\carbon-deploy\docker-config desktop stop 2>&1 | Out-File $log -Append
wsl --shutdown 2>&1 | Out-File $log -Append
Start-Sleep 10
& docker --config C:\carbon-deploy\docker-config desktop start 2>&1 | Out-File $log -Append
"done $(Get-Date -Format s)" | Out-File $log -Append
