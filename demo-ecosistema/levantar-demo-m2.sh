#!/usr/bin/env bash
# Levanta el Bloque 2 (M6 + M2 + Keycloak) desde Git Bash o WSL.
# Uso:
#   bash demo-ecosistema/levantar-demo-m2.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_M6="$(dirname "$SCRIPT_DIR")"
WORKSPACE="$(dirname "$REPO_M6")"
REPO_M2="${M2_REPO:-$WORKSPACE/2026-17-TPI}"

to_docker_path() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -m "$1"
  else
    printf '%s\n' "$1"
  fi
}

if [[ ! -f "$REPO_M2/docker-compose.yml" ]]; then
  echo "No encuentro 2026-17-TPI. Clonalo como hermano de 2026-12-TPI o definí M2_REPO." >&2
  exit 1
fi

M6_ENV="$REPO_M6/.env"
if [[ ! -f "$M6_ENV" ]]; then
  M6_ENV="$WORKSPACE/2026-12-TPI/.env"
fi
if [[ ! -f "$M6_ENV" ]]; then
  echo "Falta el .env de la raíz de M6 (POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_DB)." >&2
  exit 1
fi

echo "==> 1) Pausando M7/M8 y liberando :8080 y :8082..."
for container in \
  2026-06-tpi-m7-api-1 \
  2026-06-tpi-m7-consumidor-1 \
  2026-06-tpi-m7-db-1 \
  2026-06-tpi-m7-rabbitmq-1 \
  2026-06-tpi-m7-redis-1 \
  g10_m8_backend \
  g10_m8_frontend \
  g10_m8_postgres \
  g10_m8_rabbitmq \
  g10_m8_redis \
  g10_m8_mailpit \
  keycloak-keycloak-1 \
  keycloak-postgres-1 \
  m2-integracion-m2-1 \
  m2-integracion-m6-real-1 \
  m2-integracion-rabbitmq-1 \
  m2-integracion-keycloak-1 \
  m2-integracion-keycloak-bd-1 \
  m2-integracion-bd-1 \
  m2-integracion-m6-real-bd-1 \
  m2-integracion-redis-1; do
  if [[ -n "$(docker ps -a --filter "name=^${container}$" --format '{{.Names}}')" ]]; then
    docker stop "$container" >/dev/null
  fi
done

echo "==> 2) Asegurando PostgreSQL de M6 (:5433)..."
docker compose -p 2026-12-tpi \
  --env-file "$(to_docker_path "$M6_ENV")" \
  -f "$(to_docker_path "$REPO_M6/docker-compose.yml")" \
  up -d db

echo "==> 3) Levantando M2 (:8082), Frontend M2 (:8083) y Keycloak (:8080)..."
(
  cd "$REPO_M2"
  docker compose -p g17-m2-live \
    -f docker-compose.yml \
    -f docker-compose.front.yml \
    -f "$(to_docker_path "$SCRIPT_DIR/m2-override.yml")" \
    --env-file ejemplo-front-keycloak.env \
    up -d --build --wait
)

echo "==> 4) Precargando clientes de prueba en M2..."
node "$REPO_M2/scripts/precargar-clientes.mjs"

cat <<'EOF'

LISTO. Ahora, en otra terminal:

  cd backend
  M8_API_URL=" " npm run dev

Y para probar:

  M2_DEMO_PASS="<clave-de-cliente2>" node demo-ecosistema/test-m6-m2.mjs

URLs:
  - M6 Panel (G12)    : http://localhost:3006/
  - M2 Frontend (G17) : http://localhost:8083/
  - M2 API (G17)      : http://localhost:8082/health
  - Keycloak (OIDC)   : http://localhost:8080/
EOF
