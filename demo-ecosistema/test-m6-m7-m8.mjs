// Prueba integrada en vivo: M6 (G12 :3006) + M8 QR (G10 :3008) + RabbitMQ + M7 Pagos (G6 :8001)
import crypto from "node:crypto";

const M6_URL = (process.env.M6_API_URL || "http://localhost:3006") + "/api/v1";
const M8_URL = (process.env.M8_API_URL || "http://localhost:3008") + "/api/v1";
const M7_URL = process.env.M7_API_URL || "http://localhost:8001";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 15000, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(intervalMs);
  }
  return null;
}

async function getM8DevToken(role, sub) {
  const res = await fetch(`${M8_URL}/auth/dev/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role, sub, expiresInSeconds: 900 }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(
      `M8 no emitio token de desarrollo (${res.status}). ` +
        "Verifica AUTH_DEV_TOKEN_PROVIDER_ENABLED=true en M8."
    );
  }
  return body.access_token;
}

async function run() {
  const clientId = crypto.randomUUID();
  const driverId = crypto.randomUUID();
  const vehicleId = crypto.randomUUID();
  const requestId = crypto.randomUUID();

  console.log("=== PRUEBA INTEGRADA EN VIVO: M6 (G12) + M8 (G10) + M7 (G6) ===\n");

  console.log("1. [M5 -> M6] POST /api/v1/trips (AUTO)...");
  const createRes = await fetch(`${M6_URL}/trips`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer SYSTEM" },
    body: JSON.stringify({
      requestId,
      clientId,
      driverId,
      vehicleId,
      vehicleType: "AUTO",
      originAddress: "UTN FRRe (French 414)",
      destinationAddress: "Plaza 25 de Mayo",
      originLatitude: -27.45091,
      originLongitude: -58.97932,
      destinationLatitude: -27.45193,
      destinationLongitude: -58.98741,
    }),
  });
  const trip = await createRes.json();
  console.log(`   OK HTTP ${createRes.status} | tripId=${trip.id} | state=${trip.state}`);
  if (createRes.status !== 201) throw new Error(`Fallo al crear viaje: ${JSON.stringify(trip)}`);

  console.log("\n2. [DRIVER -> M6] POST /api/v1/trips/{id}/arrived...");
  const arrRes = await fetch(`${M6_URL}/trips/${trip.id}/arrived`, {
    method: "POST",
    headers: { Authorization: `Bearer DRIVER:${driverId}` },
  });
  const arrBody = await arrRes.json();
  console.log(`   OK HTTP ${arrRes.status} | state=${arrBody.state}`);
  if (arrRes.status !== 200) throw new Error(`M6 arrived fallo: ${JSON.stringify(arrBody)}`);

  console.log("\n3. [App -> M8 :3008] POST /api/v1/viajes/{id}/qr...");
  const m8ClienteToken = await getM8DevToken("CLIENTE", clientId).catch(() => null);
  const qrHeaders = { "Content-Type": "application/json" };
  if (m8ClienteToken) qrHeaders.Authorization = `Bearer ${m8ClienteToken}`;
  const qrRes = await fetch(`${M8_URL}/viajes/${trip.id}/qr`, {
    method: "POST",
    headers: qrHeaders,
    body: JSON.stringify({ clienteId: clientId, validezSegundos: 600 }),
  });
  const qrBody = await qrRes.json();
  const realQrToken = qrBody.token || qrBody.codigo || qrBody.qrToken || qrBody.codigo_qr;
  console.log(`   OK HTTP ${qrRes.status} | QR real emitido por M8=${realQrToken}`);
  if (!realQrToken) throw new Error(`M8 no devolvio token QR: ${JSON.stringify(qrBody)}`);

  console.log("\n4. [DRIVER -> M6 -> M8] POST /api/v1/trips/{id}/start (con QR real de M8)...");
  const startRes = await fetch(`${M6_URL}/trips/${trip.id}/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer DRIVER:${driverId}` },
    body: JSON.stringify({ verificationToken: realQrToken }),
  });
  const startBody = await startRes.json();
  console.log(`   OK HTTP ${startRes.status} | state=${startBody.state}`);
  if (startRes.status !== 200) throw new Error(`Fallo validacion QR con M8: ${JSON.stringify(startBody)}`);

  await sleep(2000);

  console.log("\n5. [DRIVER -> M6 -> RabbitMQ -> M7] POST /api/v1/trips/{id}/complete...");
  const compRes = await fetch(`${M6_URL}/trips/${trip.id}/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer DRIVER:${driverId}` },
    body: JSON.stringify({ distanceKm: 3.2 }),
  });
  const compBody = await compRes.json();
  console.log(
    `   OK HTTP ${compRes.status} | state=${compBody.state} | distanceKm=${compBody.closure?.distanceKm} | durationSeconds=${compBody.closure?.durationSeconds}`
  );
  if (compRes.status !== 200) throw new Error(`M6 complete fallo: ${JSON.stringify(compBody)}`);

  console.log("\n6. Esperando a que Outbox de M6 y consumidor de M7 procesen trip.completed...");
  await sleep(3000);

  const healthRes = await fetch((process.env.M6_API_URL || "http://localhost:3006") + "/health/details");
  const health = await healthRes.json();
  console.log(
    `   M6 Health -> status=${health.status} | postgres=${health.components?.postgres?.status} | rabbitmq=${health.components?.rabbitmq?.status} | outbox.pending=${health.outbox?.pending}`
  );

  const m7Health = await fetch(`${M7_URL}/health`).catch(() => null);
  console.log(`   M7 API -> HTTP ${m7Health?.status ?? "ERROR"}`);

  console.log("\n7. Verificando que M7 haya registrado el pago del viaje...");
  const pago = await waitFor(async () => {
    const res = await fetch(
      `${M7_URL}/api/v1/pagos?viaje_id=${encodeURIComponent(trip.id)}&size=20`
    );
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `M7 respondio ${res.status}. Revisa AUTH_DISABLED=true en 2026-06-TPI/.env (demo) o configura un token de servicio.`
      );
    }
    if (!res.ok) return null;
    const body = await res.json();
    return (body.items || []).find((p) => p.viaje_id === trip.id) || null;
  }, 15000);

  if (!pago) throw new Error(`M7 no registro el pago del viaje ${trip.id}`);
  console.log(`   OK M7 pago=${pago.id} | monto=${pago.monto} | estado=${pago.estado}`);

  const histRes = await fetch(`${M6_URL}/trips/${trip.id}/history`, {
    headers: { Authorization: `Bearer CLIENT:${clientId}` },
  });
  const hist = await histRes.json();
  const transiciones = hist.transitions || [];
  if (!transiciones.length) throw new Error("M6 no devolvio transiciones del historial");
  console.log(`\n8. [RF-6.8] Historial inmutable: ${transiciones.length} transiciones registradas.`);
  console.log(`\n=== LISTO! tripId=${trip.id} ===`);
}

run().catch((err) => {
  console.error("ERROR:", err);
  process.exit(1);
});
