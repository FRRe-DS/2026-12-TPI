#!/usr/bin/env bash
# Cambia la demo al Bloque 2: M6 + M2 + Keycloak.
# Uso: bash demo-ecosistema/modo-bloque2.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_M6="$(dirname "$SCRIPT_DIR")"

stop_local() {
  for port in 3006 4000; do
    local pids
    pids="$(netstat -ano 2>/dev/null | grep ":$port " | awk '{print $NF}' | sort -u || true)"
    for proc_id in $pids; do
      [[ "$proc_id" =~ ^[0-9]+$ ]] || continue
      taskkill //PID "$proc_id" //F >/dev/null 2>&1 || true
    done
  done
}

wait_url() {
  local url="$1"
  for _ in $(seq 1 60); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

echo "==> Bajando M6 local, app, M7/M8 y stacks que ocupan :8080/:8082..."
stop_local

echo "==> Levantando M2, frontend y Keycloak..."
bash "$SCRIPT_DIR/levantar-demo-m2.sh"

echo "==> Levantando M6 local con QR simulado (M8 apagado)..."
(
  cd "$REPO_M6/backend"
  M8_API_URL=" " nohup npm run dev > /tmp/m6-bloque2.log 2>&1 &
)

if ! wait_url "http://localhost:3006/health"; then
  echo "M6 no respondió. Últimas líneas del log:" >&2
  tail -n 30 /tmp/m6-bloque2.log >&2 || true
  exit 1
fi

if ! wait_url "http://localhost:8083/"; then
  echo "El panel de M2 no respondió." >&2
  exit 1
fi

cat <<'EOF'

Bloque 2 listo.

  M6 Panel      : http://localhost:3006/
  M2 Frontend   : http://localhost:8083/
  M2 API        : http://localhost:8082/health
  Keycloak      : http://localhost:8080/

Usuario demo:
  cliente2 / cliente2-contrasena-de-desarrollo

Prueba automática:
  M2_DEMO_PASS="cliente2-contrasena-de-desarrollo" node demo-ecosistema/test-m6-m2.mjs

Log:
  /tmp/m6-bloque2.log
EOF
