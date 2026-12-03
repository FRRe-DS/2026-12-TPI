# Pruebas de interfaz M6 -> Ecosistema

Estas pruebas se hacen desde el panel de M6 (`http://localhost:3006/`) y se miran en la app del ecosistema (`http://localhost:4000/`). No requieren usar Swagger ni curl.

## Antes de empezar

Tener levantado:

- M6 local en `3006`
- M7 en `8001`
- M8 en `3008`
- App del ecosistema en `4000`
- M5 en `8000` y su cola `m5.g13.trip.cancelled` con 1 consumer

En la app del ecosistema, el panel derecho **Eventos en Vivo** tiene que mostrar `RabbitMQ` en verde. Si muestra `M8: ERROR_401`, reiniciar la app para que tome el token nuevo de M8.

## Prueba 1: viaje AUTO completado

Objetivo: recorrer RF-6.1, RF-6.3, RF-6.4 y RF-6.5 y ver M7 + M8.

1. En M6, pestaña **Ciclo de vida**, botón **+ Crear Viaje (Rol SYSTEM)**. Elegir AUTO.
2. En la app, esperar el evento `trip.created`.
3. En M6, botón **Simular Arribo del Conductor (RF-6.3)**.
4. En la app, esperar `trip.arrived`.
5. En M6, botón **Pedir QR real a M8**.
6. En M6, botón **Validar QR e Iniciar Viaje**.
7. En la app, esperar `trip.started`.
8. En M6, botón **Llegar y Finalizar Viaje (RF-6.5)**.
9. En la app, esperar `trip.completed`.

Resultado esperado en la app:

- `trip.created`, `trip.arrived`, `trip.started`, `trip.completed`, en ese orden.
- En `trip.completed`: chip de M7 con un monto en ARS.
- En `trip.completed`: chip de M8 `ok` y un comprobante nuevo en el panel de M8.
- En Mailpit (`http://localhost:8025/`) aparece el correo del comprobante.
- En el panel M8, **Abrir PDF real** descarga el PDF.
- En M6, pestaña **Historial**, hay 4 transiciones.

## Prueba 2: cancelación por cliente

Objetivo: ver `trip.cancelled` y el aviso de cancelación.

1. En M6, crear otro viaje.
2. En la app, esperar `trip.created`.
3. En M6, botón **Cancelar como Cliente (RF-6.6)**.
4. En la app, esperar `trip.cancelled`.

Resultado esperado:

- Eventos `trip.created` y `trip.cancelled`.
- M7 puede mostrar un cargo de cancelación; si no corresponde, no muestra monto.
- M8 muestra el aviso de viaje cancelado, no un comprobante PDF.
- En M6, el viaje queda `CANCELLED`.

## Prueba 3: idempotencia

Objetivo: demostrar que reintentar la creación no duplica el viaje.

1. Crear un viaje.
2. En M6, botón **Idempotencia (200)**.
3. Mirar la app.

Resultado esperado:

- M6 responde `200 OK`, no `201`.
- En la app **no aparece un segundo** `trip.created` para el mismo viaje.
- El historial no suma una transición nueva.

## Prueba 4: transición inválida

Objetivo: demostrar que la máquina de estados rechaza un salto.

1. Crear un viaje y dejarlo en `PENDING_ARRIVAL`.
2. En M6, activar **Modo Pruebas Negativas**.
3. Tocar una acción que no corresponde, por ejemplo finalizar sin iniciar.
4. Mirar la app.

Resultado esperado:

- M6 responde `409 INVALID_STATE_TRANSITION`.
- No aparece ningún evento nuevo en la app.
- El estado del viaje no cambia.

## Prueba 5: QR inválido

Objetivo: demostrar que un QR inválido no inicia el viaje.

1. Crear un viaje.
2. Simular el arribo.
3. En M6, usar **QR inválido (422)**.
4. Mirar la app.

Resultado esperado:

- M6 responde `422 INVALID_VERIFICATION_CODE`.
- El viaje queda en `DRIVER_ARRIVED`.
- En la app quedan **solo dos eventos**: `trip.created` y `trip.arrived`; no aparece `trip.started`.
- Esos dos eventos son de los pasos válidos anteriores. El intento de QR inválido **no publica ningún evento** porque no cambia el estado del viaje.

## Prueba de autenticación real con Keycloak

En el Bloque 1, dentro de **M6 → Consulta y Permisos**, usar el botón **Validar con Keycloak**. El panel pide tokens reales a Keycloak (`:8081`) para `cliente1`, `conductor1` y `operador1`, y muestra en la misma matriz:

- sin token → `401`;
- CLIENTE titular → `200`;
- DRIVER asignado → `200`;
- OPERATOR → `200`;
- CLIENTE sobre viaje ajeno → `404`;
- DRIVER sobre viaje ajeno → `404`.

También se puede hacer desde bash:

```bash
bash demo-ecosistema/demo-keycloak-m6.sh
```

Resultado esperado:

- sin token → `401`;
- token real de `conductor1` → `200` sobre su viaje;
- token real de `cliente1` → `200` sobre el viaje de su cliente;
- token real de `operador1` → `200` sobre cualquier viaje;
- token de un usuario ajeno → `404`.

Esto demuestra que M6 valida JWT RS256 contra el Keycloak de `8081`, además del atajo de demo del panel.

## Bloque 2: M6 + M2 + Keycloak

Para cambiar a este bloque:

```bash
bash demo-ecosistema/modo-bloque2.sh
```

Después, sembrar dos viajes de `cliente2` en M6 y calificar uno:

```bash
M2_DEMO_PASS="cliente2-contrasena-de-desarrollo" node demo-ecosistema/test-m6-m2.mjs
```

Luego, en el navegador:

1. Abrir `http://localhost:8083/`.
2. Tocar **Iniciar sesión con Keycloak**.
3. Entrar con `cliente2` / `cliente2-contrasena-de-desarrollo`.
4. En **Inicio** se ven los viajes de M6 y el estado de cuenta.
5. En **Últimos viajes**, tocar **Calificar el viaje...** en uno de los que quedó sin calificar.
6. Poner 5 estrellas, un comentario y guardar.
7. Verificar que pasa a **Calificado: ver mis calificaciones**.
8. Abrir **Ver pedidos y respuestas** al pie para mostrar el `GET /api/v1/clientes/.../viajes` que M2 hizo contra M6.

La prueba crea dos viajes y califica uno: queda uno sin calificar para hacer la calificación en vivo.

Qué llamadas hace M2 a M6:

- `GET /api/v1/trips?clientId=...` para el historial de viajes del cliente.
- `GET /api/v1/trips/{tripId}` cuando el cliente califica un viaje: M2 verifica que el viaje sea del cliente y esté `COMPLETED`. Esa es la consulta de estado de RF-6.2 usada como consumidor real.

El panel de M2 no muestra ETag/304 ni la matriz de permisos; eso se demuestra en el panel de M6, pestaña **Consulta y permisos**. M2 muestra el uso real de `GET /trips/{id}` con el rol de servicio `clientes-be`.

## Verificación automática después de la interfaz

Después de hacer una prueba desde el panel, ejecutar en bash:

```bash
cd /c/Proyectos/DesarrolloSoftware/2026-12-TPI-fix-pr46
node demo-ecosistema/verificar-ultimo-viaje.mjs
```

El script toma el último viaje de M6 y verifica. Si reiniciaste la app, los eventos viejos no están en memoria: usalo con el viaje que acabás de hacer en la interfaz.

El script verifica:

- que el viaje exista;
- que la app haya recibido los eventos que corresponden al estado;
- que M7 tenga el pago si el viaje está `COMPLETED`;
- que M8 tenga el comprobante y el PDF si el viaje está `COMPLETED`.

Para verificar un viaje puntual:

```bash
TRIP_ID=<uuid-del-viaje> node demo-ecosistema/verificar-ultimo-viaje.mjs
```

Si falla M8 con `401`, reiniciar la app y regenerar el token:

```bash
bash demo-ecosistema/preparar-m8-token.sh
```
