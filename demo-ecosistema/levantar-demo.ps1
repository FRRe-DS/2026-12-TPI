# Levanta Bloque 1 de demo integrada: M6 (G12) + M7 (G6) + M8 (G10) sin choques de puertos.
# Asume que 2026-06-TPI y 2026-10-TPI estan clonados como repos hermanos de 2026-12-TPI.
$ErrorActionPreference = "Stop"

$demoDir = $PSScriptRoot
$repoM6 = Split-Path -Parent $demoDir
$workspace = Split-Path -Parent $repoM6
$repoM7 = Join-Path $workspace "2026-06-TPI"
$repoM8 = Join-Path $workspace "2026-10-TPI"

Write-Host "1/3 Levantando PostgreSQL de M6 (:5433)..." -ForegroundColor Cyan
docker compose -f (Join-Path $repoM6 "docker-compose.yml") up -d db

Write-Host "2/3 Levantando M7 Grupo 6 (API :8000, DB :5432, RabbitMQ :5672/:15672, Consumidor)..." -ForegroundColor Cyan
docker compose -f (Join-Path $repoM7 "docker-compose.yml") up -d m7-db m7-redis m7-rabbitmq m7-api m7-consumidor

Write-Host "3/3 Levantando M8 Grupo 10 (API :3008, Dashboard :5173, Mailpit :8025, DB :5434)..." -ForegroundColor Cyan
docker compose -f (Join-Path $repoM8 "docker-compose.yml") -f (Join-Path $demoDir "m8-override.yml") up -d backend frontend

Write-Host ""
Write-Host "Infraestructura lista! Ahora levanta en 2 terminales:" -ForegroundColor Green
Write-Host "  Terminal 1 (M6):          cd backend; npm run dev" -ForegroundColor Yellow
Write-Host "  Terminal 2 (Ecosistema):  node demo-ecosistema/ecosistema-app.mjs" -ForegroundColor Yellow
Write-Host ""
Write-Host "URLs en vivo:" -ForegroundColor Green
Write-Host "  - M6 Panel + Mapa  : http://localhost:3006/"
Write-Host "  - Ecosistema Vivo  : http://localhost:4000/"
Write-Host "  - M8 Dashboard     : http://localhost:5173/"
Write-Host "  - Mailpit (emails) : http://localhost:8025/"
Write-Host "  - M7 Pagos API     : http://localhost:8000/docs"
Write-Host "  - RabbitMQ UI      : http://localhost:15672/"
