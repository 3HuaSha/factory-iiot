$ErrorActionPreference = 'Stop'
Set-Location C:\carbon
$env:PATH = "C:\carbon-deploy\docker-config;$env:PATH"
Write-Host "Starting build for carbon/mes:latest using custom docker-config..."
& 'C:\Program Files\Docker\Docker\resources\bin\docker.exe' --config C:\carbon-deploy\docker-config build -f Dockerfile.corp --build-arg APP=mes -t carbon/mes:latest .
Write-Host "Build finished. Restarting mes container..."
Set-Location C:\carbon-deploy
& 'C:\Program Files\Docker\Docker\resources\bin\docker.exe' compose up -d mes
Write-Host "Deployment completed successfully!"