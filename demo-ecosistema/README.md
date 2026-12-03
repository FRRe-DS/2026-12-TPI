# Demo del Ecosistema Local (M6 + M7 + M8 + M2)

Scripts y overrides de Docker Compose **solo para desarrollo/demostracion local** (no modifican `backend/src/` ni el contrato `openapi.yaml`).

Asume que los repositorios de los otros modulos estan clonados en la misma carpeta padre que `2026-12-TPI`:

- `../2026-06-TPI` (M7 Pagos — Grupo 6)
- `../2026-10-TPI` (M8 Notificaciones, Comprobantes PDF y QR — Grupo 10)
- `../2026-17-TPI` (M2 Clientes — Grupo 17)

## Bloque 1: M6 + M7 + M8 + App Ecosistema en Vivo (`:4000`)

1. Configurar `backend/.env` (copiando de `backend/.env.example`) con:
   - `RABBITMQ_URL` apuntando al RabbitMQ de M7 (`localhost:5672`)
   - `ENABLE_DEMO_AUTH=true`
   - `M8_API_URL=http://localhost:3008` y `M8_SERVICE_TOKEN` (token de servicio dev para M8)
2. Levantar contenedores:
   ```powershell
   .\demo-ecosistema\levantar-demo.ps1
   ```
3. En una terminal levantar M6:
   ```powershell
   cd backend; npm run dev
   ```
4. En otra terminal levantar la app en vivo del ecosistema (consumidor real de RabbitMQ `m6.events` + puente a M8 + UI en tiempo real):
   ```powershell
   node demo-ecosistema/ecosistema-app.mjs
   ```
5. Abrir lado a lado:
   - **M6 Panel + Mapa:** `http://localhost:3006/`
   - **Ecosistema en Vivo (M7 Pagos + M8 PDF + Mailpit + Bus AMQP):** `http://localhost:4000/`

Prueba automatizada del bloque:
```powershell
node demo-ecosistema/test-m6-m7-m8.mjs
```

## Bloque 2: M6 + M2 (Grupo 17) + Keycloak

1. Levantar M2 (`:8082`), Frontend M2 (`:8083`) y Keycloak (`:8080`) conectados a M6 local (`:3006`):
   ```powershell
   .\demo-ecosistema\levantar-demo-m2.ps1
   ```
2. Levantar M6 (con mock local de QR si M8 esta apagado):
   ```powershell
   cd backend; $env:M8_API_URL=" "; npm run dev
   ```
3. Probar flujo en vivo:
   ```powershell
   node demo-ecosistema/test-m6-m2.mjs
   ```
