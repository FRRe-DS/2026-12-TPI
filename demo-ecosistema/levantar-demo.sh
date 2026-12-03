#!/usr/bin/env bash
# Levanta el Bloque 1 de la demo (M6 + M7 + M8) desde Git Bash o WSL.
# Uso:
#   bash demo-ecosistema/levantar-demo.sh
# Requiere Docker Desktop, Git Bash/WSL, M7 en ../2026-06-TPI y M8 en ../2026-10-TPI.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_M6="$(dirname "$SCRIPT_DIR")"
WORKSPACE="$(dirname "$REPO_M6")"
REPO_M7="${M7_REPO:-$WORKSPACE/2026-06-TPI}"
REPO_M8="${M8_REPO:-$WORKSPACE/2026-10-TPI}"

to_docker_path() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -m "$1"
  else
    printf '%s\n' "$1"
  fi
}

if [[ ! -f "$REPO_M7/docker-compose.yml" ]]; then
  echo "No encuentro 2026-06-TPI. Clonalo como hermano de 2026-12-TPI o definí M7_REPO." >&2
  exit 1
fi

if [[ ! -f "$REPO_M8/docker-compose.yml" ]]; then
  echo "No encuentro 2026-10-TPI. Clonalo como hermano de 2026-12-TPI o definí M8_REPO." >&2
  exit 1
fi

if [[ ! -f "$REPO_M7/.env" ]]; then
  echo "Falta $REPO_M7/.env. Copiá .env.example y completá POSTGRES_PASSWORD, RABBITMQ_PASSWORD, KEYCLOAK_ADMIN_PASSWORD, PASARELA_WEBHOOK_SECRET y M6_RABBITMQ_URL." >&2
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

if ! docker images --format '{{.Repository}}:{{.Tag}}' | tr -d '\r' | grep -qx 'g10-m8-backend:latest'; then
  echo "Falta la imagen g10-m8-backend:latest. Construila desde 2026-10-TPI." >&2
  exit 1
fi

echo "1/4 Deteniendo m6-backend y el RabbitMQ propio de M7 si quedó de una corrida anterior..."
for container in m6-backend 2026-06-tpi-m7-rabbitmq-1; do
  if [[ -n "$(docker ps -a --filter "name=^${container}$" --format '{{.Names}}')" ]]; then
    docker stop "$container" >/dev/null
  fi
done

echo "2/4 Levantando PostgreSQL (:5433) y RabbitMQ (:5672) de M6..."
docker compose -p 2026-12-tpi \
  --env-file "$(to_docker_path "$M6_ENV")" \
  -f "$(to_docker_path "$REPO_M6/docker-compose.yml")" \
  up -d db rabbitmq keycloak

echo "3/4 Levantando M7 Grupo 6 (API :8001, DB :5432, consumidor contra el RabbitMQ de M6)..."
(
  cd "$REPO_M7"
  docker compose \
    -f "$(to_docker_path "$REPO_M7/docker-compose.yml")" \
    -f "$(to_docker_path "$SCRIPT_DIR/m7-override.yml")" \
    up -d m7-db m7-redis m7-api m7-consumidor

  # En una base nueva, API y consumidor pueden competir creando tablas.
  # Un reinicio corto de la API garantiza las reglas iniciales de tarifa.
  sleep 5
  docker compose \
    -f "$(to_docker_path "$REPO_M7/docker-compose.yml")" \
    -f "$(to_docker_path "$SCRIPT_DIR/m7-override.yml")" \
    restart m7-api >/dev/null
)

echo "4/4 Levantando M8 Grupo 10 (API :3008, Dashboard :5173, Mailpit :8025, Redis :6380, DB :5434)..."
(
  cd "$REPO_M8"
  docker compose \
    -f "$(to_docker_path "$REPO_M8/docker-compose.yml")" \
    -f "$(to_docker_path "$SCRIPT_DIR/m8-override.yml")" \
    up -d backend frontend
)

echo "Generando token de desarrollo de M8..."
bash "$SCRIPT_DIR/preparar-m8-token.sh"

cat <<'EOF'

Infraestructura lista. Ahora, en dos terminales:

  Terminal 1 (M6):
    cd backend
    npm run dev

  Terminal 2 (Ecosistema):
    node demo-ecosistema/ecosistema-app.mjs

M6 publica en el RabbitMQ de M6 (:5672). M5 y M7 pueden consumir el mismo broker.
M5 puede seguir en :8000 y su Redis en :6379; M7 usa :8001 y M8 Redis :6380.

URLs:
  - M6 Panel + Mapa  : http://localhost:3006/
  - Ecosistema Vivo  : http://localhost:4000/
  - M8 Dashboard     : http://localhost:5173/
  - Mailpit          : http://localhost:8025/
  - M7 Pagos API     : http://localhost:8001/docs
  - RabbitMQ UI      : http://localhost:15672/
  - Keycloak M6      : http://localhost:8081/ (admin / ds2026)

Auth real:
  bash demo-ecosistema/demo-keycloak-m6.sh
EOF
