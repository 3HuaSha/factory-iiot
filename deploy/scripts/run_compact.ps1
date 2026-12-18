$ProgressPreference='SilentlyContinue'
$e=$null;$t=[Management.Automation.Language.Parser]::ParseFile('C:\carbon-deploy\compact-docker.ps1',[ref]$null,[ref]$e); if($e.Count){ $e; exit 1 }
$r=Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{CommandLine='powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\carbon-deploy\compact-docker.ps1'}
"started pid $($r.ProcessId) rc $($r.ReturnValue)"
