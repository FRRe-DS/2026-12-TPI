// Prueba en vivo de integracion completa: M6 local (:3006) + Keycloak (:8080) + M2 (:8082) + M2 Front (:8083)
import { randomUUID } from "node:crypto";

const M6 = (process.env.M6_API_URL || "http://localhost:3006") + "/api/v1";
const M8 = (process.env.M8_API_URL || "http://localhost:3008") + "/api/v1";
const M2 = process.env.M2_API_URL || "http://localhost:8082";
const M2_FRONT = process.env.M2_FRONT_URL || "http://localhost:8083";
const KC_TOKEN =
  process.env.KEYCLOAK_TOKEN_URL ||
  "http://localhost:8080/realms/ds-2026-realm/protocol/openid-connect/token";

const CLIENTE2_ID = "c1e00000-0000-4000-8000-000000000002";
const CLIENTE2_USER = process.env.M2_DEMO_USER || "cliente2";
const CLIENTE2_PASS = process.env.M2_DEMO_PASS;
if (!CLIENTE2_PASS) {
  throw new Error("Falta M2_DEMO_PASS. Pasala por entorno; no se guarda en el repo (RNF-19).");
}
const DRIVER_ID = "d0000000-0000-4000-8000-000000000012";
const VEHICLE_ID = "b0000000-0000-4000-8000-000000000012";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function crearYCompletarViajeEnM6(origen, destino, distanceKm) {
  const crear = await fetch(`${M6}/trips`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer SYSTEM" },
    body: JSON.stringify({
      requestId: randomUUID(),
      clientId: CLIENTE2_ID,
      driverId: DRIVER_ID,
      vehicleId: VEHICLE_ID,
      vehicleType: "AUTO",
      originAddress: origen,
      destinationAddress: destino,
      originLatitude: -27.45091,
      originLongitude: -58.97932,
      destinationLatitude: -27.45193,
      destinationLongitude: -58.98741,
    }),
  });
  const viaje = await crear.json();
  if (crear.status !== 201) throw new Error(`M6 POST /trips fallo (${crear.status}): ${JSON.stringify(viaje)}`);

  const arrived = await fetch(`${M6}/trips/${viaje.id}/arrived`, {
    method: "POST",
    headers: { authorization: `Bearer DRIVER:${DRIVER_ID}` },
  });
  if (!arrived.ok) throw new Error(`M6 arrived fallo (${arrived.status}): ${await arrived.text()}`);

  let qrToken = `QR-VALID-${randomUUID().slice(0, 8)}`;
  try {
    const qrRes = await fetch(`${M8}/viajes/${viaje.id}/qr`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clienteId: CLIENTE2_ID, validezSegundos: 600 }),
      signal: AbortSignal.timeout(2000),
    });
    if (qrRes.ok) {
      const qrJson = await qrRes.json();
      qrToken = qrJson.token || qrJson.codigo || qrJson.qrToken || qrJson.codigo_qr || qrToken;
    }
  } catch {
    // M8 apagado: usa mock local de M6
  }

  const start = await fetch(`${M6}/trips/${viaje.id}/start`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer DRIVER:${DRIVER_ID}` },
    body: JSON.stringify({ verificationToken: qrToken }),
  });
  if (!start.ok) throw new Error(`M6 start fallo (${start.status}): ${await start.text()}`);

  await sleep(1200);

  const complete = await fetch(`${M6}/trips/${viaje.id}/complete`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer DRIVER:${DRIVER_ID}` },
    body: JSON.stringify({ distanceKm }),
  });
  const completado = await complete.json();
  if (!complete.ok) throw new Error(`M6 complete fallo (${complete.status}): ${JSON.stringify(completado)}`);
  return completado;
}

async function main() {
  console.log("1) Pidiendo token real de cliente2 a Keycloak (:8080)...");
  const kcRes = await fetch(KC_TOKEN, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "password",
      client_id: "m2-desarrollo",
      username: CLIENTE2_USER,
      password: CLIENTE2_PASS,
      scope: "clientes:read clientes:write",
    }),
  });
  const kcJson = await kcRes.json();
  if (!kcRes.ok || !kcJson.access_token) throw new Error(`Keycloak fallo (${kcRes.status}): ${JSON.stringify(kcJson)}`);
  const tokenCliente2 = kcJson.access_token;
  console.log("   OK Token RS256 obtenido");

  console.log("2) Creando y completando Viaje #1 en M6 (:3006)...");
  const viaje1 = await crearYCompletarViajeEnM6("UTN FRRe (French 414)", "Plaza 25 de Mayo", 2.8);
  console.log(`   OK Viaje #1 COMPLETED: ${viaje1.id}`);

  console.log("3) Creando y completando Viaje #2 (sin calificar, para probar en :8083)...");
  const viaje2 = await crearYCompletarViajeEnM6("Plaza 25 de Mayo", "Shopping Sarmiento", 3.5);
  console.log(`   OK Viaje #2 COMPLETED: ${viaje2.id}`);

  console.log("4) Consultando historial en M2 (:8082) -> M2 llama a M6 con JWT RS256 grupo-17...");
  const histRes = await fetch(`${M2}/api/v1/clientes/${CLIENTE2_ID}/viajes`, {
    headers: { authorization: `Bearer ${tokenCliente2}` },
  });
  const histJson = await histRes.json();
  if (!histRes.ok) throw new Error(`M2 GET /viajes fallo (${histRes.status}): ${JSON.stringify(histJson)}`);
  const encontrado1 = histJson.items?.find((v) => v.viajeId === viaje1.id);
  const encontrado2 = histJson.items?.find((v) => v.viajeId === viaje2.id);
  if (!encontrado1 || !encontrado2) throw new Error(`M2 no trajo los viajes de M6: ${JSON.stringify(histJson)}`);
  console.log(`   OK M2 devolvio ${histJson.totalElementos} viajes reales desde M6`);

  console.log("5) Calificando Viaje #1 desde M2 (:8082)...");
  const calRes = await fetch(`${M2}/api/v1/clientes/${CLIENTE2_ID}/calificaciones`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokenCliente2}`,
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
    },
    body: JSON.stringify({
      viajeId: viaje1.id,
      puntaje: 5,
      comentario: "Viaje integrado en vivo M6 (G12) + M2 (G17)",
    }),
  });
  const calJson = await calRes.json();
  if (calRes.status !== 201) throw new Error(`M2 POST /calificaciones fallo (${calRes.status}): ${JSON.stringify(calJson)}`);
  if (calJson.conductorId !== DRIVER_ID) throw new Error(`conductorId esperado ${DRIVER_ID}, recibido ${calJson.conductorId}`);
  console.log(`   OK Calificacion creada (201) con conductorId=${calJson.conductorId}`);

  const frontRes = await fetch(M2_FRONT);
  if (!frontRes.ok) throw new Error(`M2 Front fallo (${frontRes.status})`);
  console.log(`6) M2 Frontend (:8083) responde HTTP ${frontRes.status}`);
  console.log("\n=== INTEGRACION EN VIVO M6 + KEYCLOAK + M2 EXITOSA ===");
}

main().catch((err) => {
  console.error("ERROR:", err);
  process.exit(1);
});
