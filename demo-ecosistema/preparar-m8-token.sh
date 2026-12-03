#!/usr/bin/env bash
# Genera un token de desarrollo de M8 (SERVICIO + OPERADOR) y lo deja en
# backend/.env. Solo para la demo local.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_M6="$(dirname "$SCRIPT_DIR")"
BACKEND_ENV="$REPO_M6/backend/.env"

if [[ ! -f "$BACKEND_ENV" ]]; then
  echo "Falta $BACKEND_ENV. Copiá backend/.env.example y completá DATABASE_URL y RABBITMQ_URL." >&2
  exit 1
fi

PYTHON_BIN="$(command -v python || command -v python3 || true)"
if [[ -z "$PYTHON_BIN" ]]; then
  echo "No encontré python/python3 para parsear el JSON de M8." >&2
  exit 1
fi

TOKEN=""
EXPIRES=0

for _ in $(seq 1 15); do
  RESPONSE="$(curl -fsS -X POST 'http://localhost:3008/api/v1/auth/dev/token' \
    -H 'Content-Type: application/json' \
    -d '{"sub":"m6-g12-ecosistema","roles":["SERVICIO","OPERADOR"],"expiresInSeconds":3600}' \
    2>/dev/null || true)"

  if [[ -n "$RESPONSE" ]]; then
    TOKEN="$(printf '%s' "$RESPONSE" | "$PYTHON_BIN" -c 'import json,sys; print(json.load(sys.stdin)["access_token"])' 2>/dev/null | tr -d '\r' || true)"
    EXPIRES="$(printf '%s' "$RESPONSE" | "$PYTHON_BIN" -c 'import json,sys; print(json.load(sys.stdin).get("expires_in",0))' 2>/dev/null | tr -d '\r' || echo 0)"
    [[ -n "$TOKEN" ]] && break
  fi

  sleep 2
done

if [[ -z "$TOKEN" ]]; then
  echo "Aviso: M8 no emitió token de desarrollo. Si tu M8 no exige JWT, podés continuar." >&2
  exit 0
fi

TMP="$(mktemp)"
grep -v '^M8_SERVICE_TOKEN=' "$BACKEND_ENV" > "$TMP" || true
printf 'M8_SERVICE_TOKEN=%s\n' "$TOKEN" >> "$TMP"
mv "$TMP" "$BACKEND_ENV"

echo "Token de M8 actualizado en backend/.env (vence en ${EXPIRES}s)."
echo "Reiniciá M6 y la app para que tomen el token."
