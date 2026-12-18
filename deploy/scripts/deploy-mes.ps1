$ErrorActionPreference = 'Continue'
Set-Location C:\carbon
$env:PATH = "C:\carbon-deploy\docker-config;$env:PATH"
$docker = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
& $docker --config C:\carbon-deploy\docker-config build -f Dockerfile.corp --build-arg APP=mes --target build -t carbon/mes-build:check . *> C:\carbon-deploy\build-mes-check.log
"STAGE_EXIT=$LASTEXITCODE"
if ($LASTEXITCODE -ne 0) { Get-Content C:\carbon-deploy\build-mes-check.log -Tail 15; exit 1 }
& $docker run --rm -w /repo/apps/mes carbon/mes-build:check sh -c "pnpm exec react-router typegen >/dev/null 2>&1; pnpm exec tsc --noEmit -p tsconfig.json" *> C:\carbon-deploy\tsc-mes.log
$errs = (Select-String -Path C:\carbon-deploy\tsc-mes.log -Pattern 'error TS').Count
"TSC_ERRORS=$errs"
if ($errs -gt 0) { Get-Content C:\carbon-deploy\tsc-mes.log | Select-String 'error TS' | Select-Object -First 15 | ForEach-Object { $_.Line }; exit 1 }
& $docker --config C:\carbon-deploy\docker-config build -f Dockerfile.corp --build-arg APP=mes -t carbon/mes:latest . *> C:\carbon-deploy\build-mes-orderinfo.log
"BUILD_EXIT=$LASTEXITCODE"
if ($LASTEXITCODE -ne 0) { exit 1 }
Set-Location C:\carbon-deploy
& $docker compose up -d mes 2>&1
"DEPLOYED"
