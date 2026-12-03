#!/usr/bin/env bash
# Demuestra autenticación real de M6 contra el Keycloak del módulo (:8081).
# Uso: bash demo-ecosistema/demo-keycloak-m6.sh
# Requiere M6 local con AUTH_ISSUER apuntando a :8081 (modo-bloque1.sh).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_M6="$(dirname "$SCRIPT_DIR")"
M6="${M6_API_URL:-http://localhost:3006}"
KC="${KEYCLOAK_URL:-http://localhost:8081}"
REALM="${KEYCLOAK_REALM:-ds-2026-realm}"
CLIENT="${KEYCLOAK_CLIENT_ID:-m6-desarrollo}"

PYTHON_BIN="$(command -v python || command -v python3 || true)"
if [[ -z "$PYTHON_BIN" ]]; then
  echo "No encontré python/python3." >&2
  exit 1
fi

get_token() {
  local user="$1"
  curl -fsS -X POST "$KC/realms/$REALM/protocol/openid-connect/token" \
    -H 'Content-Type: application/x-www-form-urlencoded' \
    -d 'grant_type=password' \
    -d "client_id=$CLIENT" \
    -d "username=$user" \
    -d "password=$user-contrasena-de-desarrollo" \
  | "$PYTHON_BIN" -c 'import json,sys; print(json.load(sys.stdin)["access_token"])'
}

create_trip() {
  local client_id="$1"
  local driver_id="$2"
  local request_id vehicle_id body
  request_id="$("$PYTHON_BIN" -c 'import uuid; print(uuid.uuid4())')"
  vehicle_id="$("$PYTHON_BIN" -c 'import uuid; print(uuid.uuid4())')"
  body="$("$PYTHON_BIN" -c '
import json,sys
print(json.dumps({
  "requestId": sys.argv[1],
  "clientId": sys.argv[2],
  "driverId": sys.argv[3],
  "vehicleId": sys.argv[4],
  "vehicleType": "AUTO",
  "originLatitude": -27.4514,
  "originLongitude": -58.9792,
  "destinationLatitude": -27.4512,
  "destinationLongitude": -58.9866
}))' "$request_id" "$client_id" "$driver_id" "$vehicle_id")"

  curl -fsS -X POST "$M6/api/trips" \
    -H 'Content-Type: application/json' \
    -d "$body" \
  | "$PYTHON_BIN" -c 'import json,sys; print(json.load(sys.stdin)["trip"]["id"])'
}

status_for() {
  local trip="$1"
  local token="${2:-}"
  if [[ -n "$token" ]]; then
    curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "$M6/api/v1/trips/$trip"
  else
    curl -s -o /dev/null -w '%{http_code}' "$M6/api/v1/trips/$trip"
  fi
}

echo "==> Verificando Keycloak en $KC..."
curl -fsS "$KC/realms/$REALM/.well-known/openid-configuration" >/dev/null || {
  echo "Keycloak no responde en $KC. Levantá el Bloque 1 con modo-bloque1.sh." >&2
  exit 1
}

echo "==> Pidiendo tokens reales..."
TOKEN_CLIENTE="$(get_token cliente1)"
TOKEN_CONDUCTOR="$(get_token conductor1)"
TOKEN_OPERADOR="$(get_token operador1)"
echo "    tokens OK"

echo "==> Creando un viaje de cliente1 con conductor1..."
TRIP="$(create_trip 'c1e00000-0000-4000-8000-000000000001' 'c0d00000-0000-4000-8000-000000000001')"
echo "    viaje: $TRIP"

echo "==> Creando un viaje ajeno para probar el 404..."
TRIP_AJENO="$(create_trip 'c1e00000-0000-4000-8000-000000000099' 'c0d00000-0000-4000-8000-000000000099')"

check() {
  local label="$1"
  local expected="$2"
  local actual="$3"
  if [[ "$actual" == "$expected" ]]; then
    echo "OK   $label -> HTTP $actual"
  else
    echo "FAIL $label -> esperaba $expected, obtuve $actual"
    FAILED=1
  fi
}

FAILED=0
check "sin token" "401" "$(status_for "$TRIP")"
check "cliente1 sobre su viaje" "200" "$(status_for "$TRIP" "$TOKEN_CLIENTE")"
check "conductor1 sobre su viaje" "200" "$(status_for "$TRIP" "$TOKEN_CONDUCTOR")"
check "operador1 sobre cualquier viaje" "200" "$(status_for "$TRIP" "$TOKEN_OPERADOR")"
check "conductor1 sobre viaje ajeno" "404" "$(status_for "$TRIP_AJENO" "$TOKEN_CONDUCTOR")"

if [[ "$FAILED" -ne 0 ]]; then
  echo ""
  echo "Si los 200 dieron 401, M6 no está usando Keycloak :8081." >&2
  echo "Reiniciá el Bloque 1 con: bash demo-ecosistema/modo-bloque1.sh" >&2
  exit 1
fi

echo ""
echo "Autenticación real con Keycloak: OK."
echo "Para ver el token, pedilo a:"
echo "  $KC/realms/$REALM/protocol/openid-connect/token"
