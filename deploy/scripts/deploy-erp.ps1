$ErrorActionPreference = 'Continue'
Set-Location C:\carbon
$env:PATH = "C:\carbon-deploy\docker-config;$env:PATH"
$docker = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
& $docker --config C:\carbon-deploy\docker-config build -f Dockerfile.corp --build-arg APP=erp --target deps -t carbon/erp-deps:check . *> C:\carbon-deploy\build-erp-check.log
& $docker run --rm -w /repo/packages/jobs carbon/erp-deps:check sh -c "pnpm exec tsc --noEmit -p tsconfig.json" *> C:\carbon-deploy\tsc-jobs.log
$errs = (Select-String -Path C:\carbon-deploy\tsc-jobs.log -Pattern 'error TS').Count
"TSC_ERRORS=$errs"
if ($errs -gt 0) { Get-Content C:\carbon-deploy\tsc-jobs.log | Select-Object -First 20; exit 1 }
& $docker --config C:\carbon-deploy\docker-config build -f Dockerfile.corp --build-arg APP=erp -t carbon/erp:latest . *> C:\carbon-deploy\build-erp-production-sync.log
"BUILD_EXIT=$LASTEXITCODE"
if ($LASTEXITCODE -ne 0) { exit 1 }
Set-Location C:\carbon-deploy
& $docker compose up -d erp 2>&1
"DEPLOYED"
