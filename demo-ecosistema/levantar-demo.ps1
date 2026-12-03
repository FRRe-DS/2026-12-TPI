# Levanta Bloque 1 de demo integrada: M6 (G12) + M7 (G6) + M8 (G10) sin choques de puertos.
# Asume que 2026-06-TPI y 2026-10-TPI estan clonados como repos hermanos de 2026-12-TPI.
$ErrorActionPreference = "Stop"

$demoDir = $PSScriptRoot
$repoM6 = Split-Path -Parent $demoDir
$workspace = Split-Path -Parent $repoM6
$repoM7 = if ($env:M7_REPO) { $env:M7_REPO } else { Join-Path $workspace "2026-06-TPI" }
$repoM8 = if ($env:M8_REPO) { $env:M8_REPO } else { Join-Path $workspace "2026-10-TPI" }

if (-not (Test-Path (Join-Path $repoM7 "docker-compose.yml"))) {
  throw "No encuentro 2026-06-TPI. Clonalo como hermano de 2026-12-TPI o definÃ­ `$env:M7_REPO."
}
if (-not (Test-Path (Join-Path $repoM8 "docker-compose.yml"))) {
  throw "No encuentro 2026-10-TPI. Clonalo como hermano de 2026-12-TPI o definÃ­ `$env:M8_REPO."
}

if (-not (Test-Path (Join-Path $repoM7 ".env"))) {
  throw "Falta 2026-06-TPI/.env. Copia .env.example y completa POSTGRES_PASSWORD, RABBITMQ_PASSWORD, KEYCLOAK_ADMIN_PASSWORD, PASARELA_WEBHOOK_SECRET y M6_RABBITMQ_URL (ver demo-ecosistema/README.md)."
}

# El worktree no tiene el .env de la raiz de M6 (esta ignorado por git).
# Si no existe, usar el del repo principal hermano.
$m6Env = Join-Path $repoM6 ".env"
if (-not (Test-Path $m6Env)) {
  $m6Env = Join-Path $workspace "2026-12-TPI\.env"
}
if (-not (Test-Path $m6Env)) {
  throw "Falta el .env de la raiz de M6. Copia .env.example y completa POSTGRES_USER, POSTGRES_PASSWORD y POSTGRES_DB."
}

$m8Image = docker images --format "{{.Repository}}:{{.Tag}}" | Where-Object { $_ -eq "g10-m8-backend:latest" }
if (-not $m8Image) {
  throw "Falta la imagen g10-m8-backend:latest. Construila desde 2026-10-TPI antes de correr este script."
}

Write-Host "1/4 Deteniendo m6-backend y el RabbitMQ propio de M7 si quedÃ³ de una corrida anterior..." -ForegroundColor Cyan
foreach ($container in @("m6-backend", "2026-06-tpi-m7-rabbitmq-1")) {
  $exists = docker ps -a --filter "name=^$container$" --format "{{.Names}}"
  if ($exists) {
    docker stop $container | Out-Null
  }
}

Write-Host "2/4 Levantando PostgreSQL (:5433) y RabbitMQ (:5672) de M6..." -ForegroundColor Cyan
docker compose -p 2026-12-tpi --env-file $m6Env -f (Join-Path $repoM6 "docker-compose.yml") up -d db rabbitmq keycloak

Write-Host "3/4 Levantando M7 Grupo 6 (API :8001, DB :5432, consumidor conectado al RabbitMQ de M6 :5672)..." -ForegroundColor Cyan
Push-Location $repoM7
try {
  docker compose -f (Join-Path $repoM7 "docker-compose.yml") -f (Join-Path $demoDir "m7-override.yml") up -d m7-db m7-redis m7-api m7-consumidor
  # En una base nueva, la API y el consumidor pueden competir creando tablas.
  # Un reinicio corto de la API garantiza que se creen las reglas iniciales.
  Start-Sleep -Seconds 5
  docker compose -f (Join-Path $repoM7 "docker-compose.yml") -f (Join-Path $demoDir "m7-override.yml") restart m7-api | Out-Null
} finally {
  Pop-Location
}

Write-Host "4/4 Levantando M8 Grupo 10 (API :3008, Dashboard :5173, Mailpit :8025, Redis :6380, DB :5434)..." -ForegroundColor Cyan
Push-Location $repoM8
try {
  docker compose -f (Join-Path $repoM8 "docker-compose.yml") -f (Join-Path $demoDir "m8-override.yml") up -d backend frontend
} finally {
  Pop-Location
}

Write-Host "Generando token de desarrollo de M8..." -ForegroundColor Cyan
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $demoDir "preparar-m8-token.ps1")

Write-Host ""
Write-Host "Infraestructura lista! Ahora levanta en 2 terminales:" -ForegroundColor Green
Write-Host "  Terminal 1 (M6):          cd backend; npm.cmd run dev" -ForegroundColor Yellow
Write-Host "  Terminal 2 (Ecosistema):  node demo-ecosistema/ecosistema-app.mjs" -ForegroundColor Yellow
Write-Host ""
Write-Host "M6 publica en el RabbitMQ de M6 (:5672). M5 y M7 pueden consumir el mismo broker." -ForegroundColor Green
Write-Host "M5 puede seguir en :8000 y su Redis en :6379; M7 usa :8001 y M8 Redis :6380." -ForegroundColor Green
Write-Host ""
Write-Host "URLs en vivo:" -ForegroundColor Green
Write-Host "  - M6 Panel + Mapa  : http://localhost:3006/"
Write-Host "  - Ecosistema Vivo  : http://localhost:4000/"
Write-Host "  - M8 Dashboard     : http://localhost:5173/"
Write-Host "  - Mailpit (emails) : http://localhost:8025/"
Write-Host "  - M7 Pagos API     : http://localhost:8001/docs"
Write-Host "  - RabbitMQ UI      : http://localhost:15672/"
Write-Host "  - Keycloak M6      : http://localhost:8081/ (admin / ds2026)"
