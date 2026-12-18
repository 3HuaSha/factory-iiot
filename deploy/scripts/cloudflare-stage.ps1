$ProgressPreference='SilentlyContinue'
$ErrorActionPreference='Stop'
$taskStage='C:\carbon-deploy\cloudflare-staging'
if(Test-Path $taskStage){throw 'Staging exists'}
New-Item -ItemType Directory $taskStage|Out-Null
& icacls $taskStage /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' 'N-PD-NUDAM\User1:(OI)(CI)F'
foreach($taskFile in @('.env','docker-compose.override.yml','Caddyfile')){Copy-Item -LiteralPath "C:\carbon-deploy\$taskFile" -Destination "$taskStage\$taskFile.before"}
$taskLines=[Collections.Generic.List[string]]::new()
$taskService=''
$taskErp='https://erp.viva1healthcare.dpdns.org'
$taskMes='https://mes.viva1healthcare.dpdns.org'
foreach($taskLine in (Get-Content C:\carbon-deploy\docker-compose.override.yml)){
 if($taskLine -match '^  ([a-z][a-z0-9-]*):\s*$'){$taskService=$Matches[1]}
 if($taskService -in @('erp','mes')){
  if($taskLine -match '^      SUPABASE_URL:'){$taskHost=if($taskService -eq 'erp'){$taskErp}else{$taskMes};$taskLine='      SUPABASE_URL: "'+$taskHost+'/supabase"'}
  if($taskLine -match '^      ERP_URL:'){$taskLines.Add('      DOMAIN: "viva1healthcare.dpdns.org"');$taskLine='      ERP_URL: "'+$taskErp+'"'}
  if($taskLine -match '^      MES_URL:'){$taskLine='      MES_URL: "'+$taskMes+'"'}
 }
 if($taskService -eq 'gotrue'){
  if($taskLine -match '^      API_EXTERNAL_URL:'){$taskLine='      API_EXTERNAL_URL: "'+$taskErp+'/supabase"'}
  if($taskLine -match '^      GOTRUE_SITE_URL:'){$taskLine='      GOTRUE_SITE_URL: "'+$taskErp+'"'}
  if($taskLine -match '^      GOTRUE_URI_ALLOW_LIST:\s*"(.+)"\s*$'){$taskLine='      GOTRUE_URI_ALLOW_LIST: "'+$Matches[1]+','+$taskErp+','+$taskErp+'/callback,'+$taskMes+','+$taskMes+'/callback"'}
 }
 $taskLines.Add($taskLine)
}
[IO.File]::WriteAllLines("$taskStage\docker-compose.override.yml",$taskLines,[Text.UTF8Encoding]::new($false))
$taskCaddy=Get-Content C:\carbon-deploy\Caddyfile -Raw
$taskRoute="`thandle_path /supabase/* {`n`t`treverse_proxy kong:8000`n`t}`n"
foreach($taskPort in @('3000','3001')){$taskPattern='(?s)(:'+ $taskPort +'\s*\{\s*import common\s*import certificate_downloads\s*)';$taskCaddy=[regex]::Replace($taskCaddy,$taskPattern,('$1'+$taskRoute),1)}
[IO.File]::WriteAllText("$taskStage\Caddyfile",$taskCaddy,[Text.UTF8Encoding]::new($false))
Set-Location C:\carbon-deploy
& docker compose -f docker-compose.yml -f "$taskStage\docker-compose.override.yml" config --quiet
if($LASTEXITCODE -ne 0){throw 'Compose validation failed'}
& docker cp "$taskStage\Caddyfile" carbon-caddy-1:/tmp/Caddyfile.cloudflare-staged
if($LASTEXITCODE -ne 0){throw 'Caddy copy failed'}
& docker exec carbon-caddy-1 caddy validate --config /tmp/Caddyfile.cloudflare-staged --adapter caddyfile
if($LASTEXITCODE -ne 0){throw 'Caddy validation failed'}
'Staged configuration validated; live configuration unchanged'