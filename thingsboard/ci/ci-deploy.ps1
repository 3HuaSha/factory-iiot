<#
.SYNOPSIS
  GitLab CI/CD for the VIVA ThingsBoard on the server 172.21.83.28 (shell runner, tag viva-server).

.DESCRIPTION
  -Step check   Checks the repository: every config JSON parses, docker-compose.yml is valid.
                Changes nothing.
  -Step deploy  Copies the deployment files from this checkout into
                C:\Users\User1\thingsboard (production) and applies them. The folder's own
                .env and data stay as they are.

  Dashboards, widgets, rule chains and other files in config/ live in the ThingsBoard
  database and are still imported by hand (README, "导入 VIVA 配置").
#>
param(
  [Parameter(Mandatory)][ValidateSet('check', 'deploy')][string]$Step
)
# Continue: docker writes progress to stderr, which Windows PowerShell would turn into
# errors under Stop. Failures are caught through $LASTEXITCODE and throw instead.
$ErrorActionPreference = 'Continue'

$repo = if ($env:CI_PROJECT_DIR) { $env:CI_PROJECT_DIR } else { (Resolve-Path "$PSScriptRoot\..").Path }
$docker = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
if (-not (Test-Path $docker)) { throw "Docker not found at $docker" }
$deployDir = 'C:\Users\User1\thingsboard'

function Invoke-Docker {
  & $docker @args
  if ($LASTEXITCODE -ne 0) { throw "docker $($args -join ' ') failed ($LASTEXITCODE)" }
}

if ($Step -eq 'check') {
  $bad = 0
  foreach ($file in Get-ChildItem (Join-Path $repo 'config') -Recurse -Filter *.json) {
    try { Get-Content $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json | Out-Null }
    catch { Write-Host "Invalid JSON: $($file.FullName): $($_.Exception.Message)"; $bad++ }
  }
  if ($bad -gt 0) { throw "$bad config file(s) do not parse" }
  # Compose needs the variables .env would give; a dummy password is enough to validate.
  $env:POSTGRES_PASSWORD = 'ci-check-only'
  Push-Location $repo
  try { Invoke-Docker compose -f docker-compose.yml config -q } finally { Pop-Location }
  Write-Host 'Check passed'
  return
}

# --- deploy ---
if (-not (Test-Path (Join-Path $deployDir '.env'))) {
  throw "$deployDir is not set up (no .env)"
}
$sha = if ($env:CI_COMMIT_SHORT_SHA) { $env:CI_COMMIT_SHORT_SHA } else { 'manual' }

# Deployment files only; .env and restore dumps in the folder are left alone.
robocopy $repo $deployDir docker-compose.yml .env.example /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "copying docker-compose.yml failed (robocopy $LASTEXITCODE)" }
foreach ($dir in @('docker', 'summary', 'shop', 'viva-api')) {
  robocopy (Join-Path $repo $dir) (Join-Path $deployDir $dir) /MIR /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "copying $dir failed (robocopy $LASTEXITCODE)" }
}

Push-Location $deployDir
try {
  Invoke-Docker compose up -d --build --remove-orphans
  # summary/schema.sql runs when the summary service starts: restart it for SQL changes.
  Invoke-Docker compose up -d --force-recreate --no-deps summary
} finally { Pop-Location }
Write-Host "Deployed ($sha)"
