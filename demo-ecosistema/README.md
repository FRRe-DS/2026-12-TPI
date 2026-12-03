# Demo del Ecosistema Local (M6 + M7 + M8 + M2)

Scripts y overrides de Docker Compose **solo para desarrollo/demostracion local** (no modifican `backend/src/` ni el contrato `openapi.yaml`).

Asume que los repositorios de los otros modulos estan clonados en la misma carpeta padre que `2026-12-TPI`:

- `../2026-06-TPI` (M7 Pagos — Grupo 6)
- `../2026-10-TPI` (M8 Notificaciones, Comprobantes PDF y QR — Grupo 10)
- `../2026-17-TPI` (M2 Clientes — Grupo 17)

Si los tenés en otra carpeta, definí antes de correr el script:

```powershell
$env:M7_REPO="C:\ruta\a\2026-06-TPI"
$env:M8_REPO="C:\ruta\a\2026-10-TPI"
$env:M2_REPO="C:\ruta\a\2026-17-TPI"
```

## Puertos de esta demo

| Componente | Puerto local |
|---|---|
| M6 API / panel | `3006` |
| M6 PostgreSQL | `5433` |
| M6 RabbitMQ | `5672` / panel `15672` |
| M7 API | `8001` |
| M7 PostgreSQL | `5432` |
| M8 API | `3008` |
| M8 Dashboard | `5173` |
| M8 Mailpit | `8025` |
| M8 Redis | `6380` |
| M8 PostgreSQL | `5434` |
| App Ecosistema | `4000` |

**M5 puede seguir corriendo** en `8000` y con su Redis en `6379`: M7 se mueve a `8001`, M8 Redis a `6380` y M7 usa el RabbitMQ de M6 (`5672`), no uno propio.

## Si usás bash (Git Bash / WSL)

No uses los `.ps1`. Para el Bloque 1:

```bash
cd /c/Proyectos/DesarrolloSoftware/2026-12-TPI-fix-pr46
bash demo-ecosistema/levantar-demo.sh
```

Si el token de M8 vence:

```bash
bash demo-ecosistema/preparar-m8-token.sh
```

Pruebas:

```bash
node demo-ecosistema/test-m6-m7-m8.mjs
node demo-ecosistema/verificar-ultimo-viaje.mjs
```

El guion para hacer las pruebas desde el panel está en `demo-ecosistema/PRUEBAS-INTERFAZ.md`.

El resto de los comandos de esta sección (crear `.env`, `npm`, `node`) son iguales; en bash usá `npm` normal, no `npm.cmd`.

## Cambiar de bloque en vivo

Para no acordarte de los pasos, hay dos scripts que bajan el M6 local y la app, levantan el bloque que corresponde y vuelven a arrancar M6 con la configuración correcta:

```bash
# Bloque 1: M6 + M7 + M8 + app
bash demo-ecosistema/modo-bloque1.sh

# Bloque 2: M6 + M2 + Keycloak
bash demo-ecosistema/modo-bloque2.sh
```

Cada cambio tarda aproximadamente 1–2 minutos. Los logs quedan en `/tmp/m6-bloque1.log`, `/tmp/ecosistema.log` y `/tmp/m6-bloque2.log`.

## Bloque 1: M6 + M7 + M8 + App Ecosistema en Vivo (`:4000`)

### 1. Configurar M7 (`2026-06-TPI/.env`)

Crear el `.env` de M7 a partir de su `.env.example` y completar, como minimo:

```dotenv
POSTGRES_DB=m7
POSTGRES_USER=m7
POSTGRES_PASSWORD=m7_dev
KEYCLOAK_ADMIN_PASSWORD=admin

# Credenciales del RabbitMQ propio de M7. En esta demo NO se levanta:
# el consumidor de M7 usa el RabbitMQ de M6 (M6_RABBITMQ_URL).
RABBITMQ_USER=m7
RABBITMQ_PASSWORD=m7_dev

# Solo demo: evita depender de Keycloak para consultar pagos.
AUTH_DISABLED=true

# Crea las reglas de tarifa AUTO/MOTO al arrancar, para que M7 pueda cobrar.
CARGAR_REGLAS_INICIALES=true

PASARELA_WEBHOOK_SECRET=m7_dev_webhook

# RabbitMQ de M6 visto desde el contenedor de M7.
M6_RABBITMQ_URL=amqp://m6:m6_dev@host.docker.internal:5672/%2F
```

`AUTH_DISABLED=true` es **solo para la demo**. No debe usarse en un entorno publicado.

### 2. Configurar M6 (`backend/.env`)

El `backend/.env` de M6 tiene que publicar en el RabbitMQ de M6 y hablar con el M8 de la demo:

```dotenv
RABBITMQ_URL=amqp://m6:m6_dev@localhost:5672
ENABLE_DEMO_AUTH=true
M8_API_URL=http://localhost:3008
```

`M8_SERVICE_TOKEN` lo genera `levantar-demo.ps1` para el M8 nuevo, que exige JWT. Si usás una version anterior de M8 sin autenticacion, puede quedar vacio.

El script tambien usa el `.env` de la **raiz** de M6 para levantar PostgreSQL (`POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`). Si no existe, copialo de `.env.example`.

### 3. Levantar la infraestructura

Si Windows bloquea scripts por Execution Policy, ejecutalo con bypass:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\demo-ecosistema\levantar-demo.ps1
```

O, en la sesion actual:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\demo-ecosistema\levantar-demo.ps1
```

El script:

- detiene el contenedor `m6-backend` para liberar `:3006`;
- detiene el RabbitMQ propio de M7 si quedó de una corrida anterior;
- levanta PostgreSQL, RabbitMQ y Keycloak de M6;
- levanta M7 con `m7-override.yml` (API `:8001`, `AUTH_DISABLED=true`, consumidor contra el RabbitMQ de M6);
- levanta M8 con `m8-override.yml` (API `:3008`, Redis `:6380`, CORS abierto solo para la demo).

Si falta la imagen `g10-m8-backend:latest`, el script corta con un mensaje claro. En ese caso, construirla desde el repo de M8 antes de reintentar.

El script tambien genera un token de desarrollo de M8 (`SERVICIO` + `OPERADOR`) y lo deja en `backend/.env` como `M8_SERVICE_TOKEN`. Es necesario con el M8 nuevo, que exige JWT para QR, eventos y comprobantes. El token vence en 1 hora: si la demo se alarga, volve a generarlo y reinicia M6 y la app:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\demo-ecosistema\preparar-m8-token.ps1
```

### 4. Levantar M6 y la app

En dos terminales:

```bash
# Terminal 1 - M6 local
cd backend
AUTH_ISSUER=http://localhost:8081/realms/ds-2026-realm \
AUTH_JWKS_URI=http://localhost:8081/realms/ds-2026-realm/protocol/openid-connect/certs \
M8_API_URL=http://localhost:3008 \
npm run dev
```

`modo-bloque1.sh` hace exactamente esto por vos. Si arrancás M6 a mano sin esas variables, el panel sigue funcionando con demo auth, pero los tokens reales de Keycloak no van a validar.

```powershell
# Terminal 2 - app del ecosistema
node demo-ecosistema/ecosistema-app.mjs
```

### 5. Autenticación real con Keycloak (M6)

El panel usa `ENABLE_DEMO_AUTH=true` para la demo, pero el backend también valida JWT reales de Keycloak. En **M6 → Consulta y Permisos** hay un botón **Validar con Keycloak** que pide tokens reales a `:8081` y repite `401/200/404` en el mismo panel.

También se puede hacer desde bash:

```bash
bash demo-ecosistema/demo-keycloak-m6.sh
```

El script pide un token real a `http://localhost:8081` con `conductor1` y muestra:

- sin token → `401`;
- con token real de `conductor1` → `200` sobre su viaje;
- con token de `cliente1` → `200` sobre el viaje de su cliente;
- con token de `operador1` → `200` sobre cualquier viaje;
- con un token ajeno → `404`.

También podés abrir la consola de Keycloak en `http://localhost:8081/` (`admin` / `ds2026`) y mostrar el realm, los usuarios y los roles.

`modo-bloque1.sh` arranca M6 con `AUTH_ISSUER` apuntando a este Keycloak (`8081`). El panel sigue usando tokens de demo; la validación real se muestra por API/Swagger.

### 6. Abrir en el navegador

- **M6 Panel + Mapa:** `http://localhost:3006/`
- **Ecosistema en Vivo (M7 Pagos + M8 PDF + Mailpit + Bus AMQP):** `http://localhost:4000/`
- **M8 Dashboard:** `http://localhost:5173/`
- **Mailpit:** `http://localhost:8025/`
- **M7 Pagos API:** `http://localhost:8001/docs`
- **RabbitMQ UI:** `http://localhost:15672/`

### 7. Pruebas

Guion manual para hacer desde el panel de M6 y mirar en la app:

```text
demo-ecosistema/PRUEBAS-INTERFAZ.md
```

Prueba automatizada de punta a punta:

```powershell
node demo-ecosistema/test-m6-m7-m8.mjs
```

Después de hacer un viaje desde la interfaz, verificar ese viaje:

```powershell
node demo-ecosistema/verificar-ultimo-viaje.mjs
```

La prueba verifica que M6 cree/avance el viaje, que M8 emita el QR y que **M7 registre el pago**. Si M7 responde `401`, revisar `AUTH_DISABLED=true` en `2026-06-TPI/.env`.

Para que la app muestre el comprobante PDF de M8, la app del ecosistema tiene que estar corriendo en la otra terminal: es la que reenvia los eventos de M6 a M8.

Por defecto **no se inventa un monto** si M7 no responde. Si se quiere un importe de demo explicito:

```powershell
$env:DEMO_FALLBACK_MONTO=1850
node demo-ecosistema/ecosistema-app.mjs
```

## Bloque 2: M6 + M2 (Grupo 17) + Keycloak

1. Levantar M2 (`:8082`), Frontend M2 (`:8083`) y Keycloak (`:8080`) conectados a M6 local (`:3006`).

   El script baja M7/M8 para liberar RAM y también el Keycloak de M1 (`:8080`) y el stack `m2-integracion` (`:8082`) si están corriendo.

   En **bash**:

   ```bash
   bash demo-ecosistema/levantar-demo-m2.sh
   ```

   En **PowerShell**:

   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\demo-ecosistema\levantar-demo-m2.ps1
   ```

2. Levantar M6 (con mock local de QR si M8 esta apagado).

   En **bash**:

   ```bash
   cd backend
   M8_API_URL=" " npm run dev
   ```

   En **PowerShell**:

   ```powershell
   cd backend; $env:M8_API_URL=" "; npm.cmd run dev
   ```

3. Probar flujo en vivo. La prueba usa el usuario demo `cliente2`; hay que pasar su clave por entorno.

   En **bash**:

   ```bash
   M2_DEMO_PASS="<clave-de-cliente2>" node demo-ecosistema/test-m6-m2.mjs
   ```

   En **PowerShell**:

   ```powershell
   $env:M2_DEMO_PASS="<clave-de-cliente2>"
   node demo-ecosistema/test-m6-m2.mjs
   ```
