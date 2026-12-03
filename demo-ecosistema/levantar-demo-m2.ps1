# Levanta Bloque 2 de demo en vivo: M6 local (:3006) + M2 (G17 :8082) + Frontend M2 (:8083) + Keycloak (:8080).
# Asume que 2026-17-TPI esta clonado como repo hermano de 2026-12-TPI.
$ErrorActionPreference = "Stop"

$demoDir = $PSScriptRoot
$repoM6 = Split-Path -Parent $demoDir
$workspace = Split-Path -Parent $repoM6
$repoM2 = if ($env:M2_REPO) { $env:M2_REPO } else { Join-Path $workspace "2026-17-TPI" }

if (-not (Test-Path (Join-Path $repoM2 "docker-compose.yml"))) {
  throw "No encuentro 2026-17-TPI. Clonalo como hermano de 2026-12-TPI o definÃ­ `$env:M2_REPO."
}

Write-Host "==> 1) Pausando M7/M8 y liberando :8080 y :8082..." -ForegroundColor Cyan
docker stop 2026-06-tpi-m7-api-1 2026-06-tpi-m7-consumidor-1 2026-06-tpi-m7-db-1 2026-06-tpi-m7-rabbitmq-1 2026-06-tpi-m7-redis-1 g10_m8_backend g10_m8_frontend g10_m8_postgres g10_m8_rabbitmq g10_m8_redis g10_m8_mailpit keycloak-keycloak-1 keycloak-postgres-1 m2-integracion-m2-1 m2-integracion-m6-real-1 m2-integracion-rabbitmq-1 m2-integracion-keycloak-1 m2-integracion-keycloak-bd-1 m2-integracion-bd-1 m2-integracion-m6-real-bd-1 m2-integracion-redis-1 2>$null | Out-Null

Write-Host "==> 2) Asegurando PostgreSQL de M6 (:5433)..." -ForegroundColor Cyan
docker compose -f (Join-Path $repoM6 "docker-compose.yml") up -d db

Write-Host "==> 3) Levantando M2 (:8082), Frontend M2 (:8083) y Keycloak (:8080) apuntando a tu M6 (:3006)..." -ForegroundColor Cyan
Push-Location $repoM2
docker compose -p g17-m2-live `
  -f docker-compose.yml `
  -f docker-compose.front.yml `
  -f (Join-Path $demoDir "m2-override.yml") `
  --env-file ejemplo-front-keycloak.env `
  up -d --build --wait
Pop-Location

Write-Host "==> 4) Precargando clientes de prueba en M2 (cliente2, cliente3, cliente4)..." -ForegroundColor Cyan
node (Join-Path $repoM2 "scripts\precargar-clientes.mjs")

Write-Host ""
Write-Host "LISTO! Ahora en otra terminal levanta M6 (con mock local de QR) asi:" -ForegroundColor Green
Write-Host '  cd backend; $env:M8_API_URL=" "; npm run dev' -ForegroundColor Yellow
Write-Host ""
Write-Host "URLs en vivo:" -ForegroundColor Green
Write-Host "  - M6 Panel (G12)    : http://localhost:3006/"
Write-Host "  - M2 Frontend (G17) : http://localhost:8083/"
Write-Host "  - M2 API (G17)      : http://localhost:8082/health"
Write-Host "  - Keycloak (OIDC)   : http://localhost:8080/"
