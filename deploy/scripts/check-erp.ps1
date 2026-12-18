$ErrorActionPreference = 'Continue'
Set-Location C:\carbon
$env:PATH = "C:\carbon-deploy\docker-config;$env:PATH"
$docker = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
& $docker --config C:\carbon-deploy\docker-config build -f Dockerfile.corp --build-arg APP=erp --target deps -t carbon/erp-deps:check . *> C:\carbon-deploy\build-erp-check.log
"DEPS_EXIT=$LASTEXITCODE"
& $docker run --rm -w /repo/packages/jobs carbon/erp-deps:check sh -c "pnpm exec tsc --noEmit -p tsconfig.json" *> C:\carbon-deploy\tsc-jobs.log
"TSC_EXIT=$LASTEXITCODE"
"TOTAL_ERRORS=" + (Select-String -Path C:\carbon-deploy\tsc-jobs.log -Pattern 'error TS').Count
Select-String -Path C:\carbon-deploy\tsc-jobs.log -Pattern 'production-sync|inngest/index|scheduled/index' | ForEach-Object { $_.Line }
