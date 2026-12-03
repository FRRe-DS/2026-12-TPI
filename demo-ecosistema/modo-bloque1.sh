#!/usr/bin/env bash
# Cambia la demo al Bloque 1: M6 + M7 + M8 + app del ecosistema.
# Uso: bash demo-ecosistema/modo-bloque1.sh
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
  for _ in $(seq 1 40); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

echo "==> Bajando M6 local, app y el Bloque 2 (M2/Keycloak) si estaban corriendo..."
stop_local

m2_ids="$(docker ps -q --filter 'name=g17-m2-live' || true)"
if [[ -n "$m2_ids" ]]; then
  docker stop $m2_ids >/dev/null
fi

echo "==> Levantando M7, M8 e infraestructura de M6..."
bash "$SCRIPT_DIR/levantar-demo.sh"

echo "==> Levantando M6 local apuntando a M8..."
(
  cd "$REPO_M6/backend"
  M8_API_URL="http://localhost:3008" \
  AUTH_ISSUER="http://localhost:8081/realms/ds-2026-realm" \
  AUTH_JWKS_URI="http://localhost:8081/realms/ds-2026-realm/protocol/openid-connect/certs" \
  nohup npm run dev > /tmp/m6-bloque1.log 2>&1 &
)

if ! wait_url "http://localhost:3006/health"; then
  echo "M6 no respondió. Últimas líneas del log:" >&2
  tail -n 30 /tmp/m6-bloque1.log >&2 || true
  exit 1
fi

echo "==> Levantando app del ecosistema..."
(
  cd "$REPO_M6"
  nohup node demo-ecosistema/ecosistema-app.mjs > /tmp/ecosistema.log 2>&1 &
)

if ! wait_url "http://localhost:4000/"; then
  echo "La app no respondió. Últimas líneas del log:" >&2
  tail -n 30 /tmp/ecosistema.log >&2 || true
  exit 1
fi

cat <<'EOF'

Bloque 1 listo.

  M6 Panel + Mapa : http://localhost:3006/
  Ecosistema      : http://localhost:4000/
  M7 API          : http://localhost:8001/docs
  M8 Dashboard    : http://localhost:5173/
  Mailpit         : http://localhost:8025/
  RabbitMQ UI     : http://localhost:15672/
  Keycloak M6     : http://localhost:8081/ (admin / ds2026)

Auth real con Keycloak:
  bash demo-ecosistema/demo-keycloak-m6.sh

Logs:
  /tmp/m6-bloque1.log
  /tmp/ecosistema.log
EOF
