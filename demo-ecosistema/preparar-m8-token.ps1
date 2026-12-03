# Genera un token de desarrollo de M8 (roles SERVICIO y OPERADOR) y lo deja
# en backend/.env para que M6 y la app puedan hablar con el M8 que exige JWT.
# Solo para la demo local. No usar en produccion.
$ErrorActionPreference = "Stop"

$demoDir = $PSScriptRoot
$repoM6 = Split-Path -Parent $demoDir
$backendEnv = Join-Path $repoM6 "backend\.env"

if (-not (Test-Path $backendEnv)) {
  throw "Falta backend/.env de M6. Copia backend/.env.example y completá DATABASE_URL y RABBITMQ_URL."
}

$token = $null
$expires = 0
for ($intento = 1; $intento -le 15; $intento++) {
  try {
    $body = @{
      sub = "m6-g12-ecosistema"
      roles = @("SERVICIO", "OPERADOR")
      expiresInSeconds = 3600
    } | ConvertTo-Json

    $respuesta = Invoke-RestMethod `
      -Method Post `
      -Uri "http://localhost:3008/api/v1/auth/dev/token" `
      -ContentType "application/json" `
      -Body $body `
      -TimeoutSec 5

    $token = $respuesta.access_token
    $expires = $respuesta.expires_in
    break
  } catch {
    Start-Sleep -Seconds 2
  }
}

if (-not $token) {
  Write-Warning "M8 no emitió token de desarrollo. Si tu M8 no exige JWT, podés continuar; si lo exige, revisá AUTH_DEV_TOKEN_PROVIDER_ENABLED=true."
  return
}

$lineas = Get-Content $backendEnv | Where-Object { $_ -notmatch '^M8_SERVICE_TOKEN=' }
$lineas += "M8_SERVICE_TOKEN=$token"
$lineas | Set-Content $backendEnv -Encoding UTF8

Write-Host "Token de M8 actualizado en backend/.env (vence en $expires segundos)." -ForegroundColor Green
Write-Host "Reiniciá M6 y la app para que tomen el token." -ForegroundColor Yellow
