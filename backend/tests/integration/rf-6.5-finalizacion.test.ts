import crypto from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { prisma } from "../../src/config/database.js";
import { eventPublisher } from "../../src/services/event-publisher.service.js";
import { estimateTripDistanceKm } from "../../src/domain/distance.js";
import {
  startServer,
  stopServer,
  resetDatabase,
  api,
  tokens,
  createTrip,
  advanceTrip,
} from "./helpers.js";

/**
 * RF-6.5: Finalizacion del viaje (Integracion)
 *
 * Prueba por HTTP real contra PostgreSQL el endpoint POST /trips/{id}/complete:
 * - IN_PROGRESS -> COMPLETED con closure (distanceKm, durationSeconds calculado por M6, punto final)
 * - Evento TripCompleted (lo usa M7 para cobrar)
 * - Validacion de distanceKm y del punto final (400)
 * - Sin distanceKm, M6 la estima (origen -> punto final o destino, x 1.3)
 * - Seguridad (403), viaje inexistente (404) y estado invalido (409)
 * - Doble finalizacion simultanea (RNF-08) e Idempotency-Key (RNF-09)
 */

/** Crea un viaje y lo deja en IN_PROGRESS. */
async function tripEnCurso() {
  const { trip } = await createTrip();
  await advanceTrip(trip, "IN_PROGRESS");
  return trip;
}

/** Eventos TripCompleted publicados para un viaje. */
function completedEvents(tripId: string) {
  return eventPublisher
    .getPublishedEvents()
    .filter((e) => e.tripId === tripId && e.eventType === "TripCompleted");
}

describe("RF-6.5: Finalizacion del viaje (POST /trips/{id}/complete)", () => {
  beforeAll(startServer);
  afterAll(stopServer);
  beforeEach(resetDatabase);

  // 1. Camino feliz
  it("el conductor asignado finaliza: COMPLETED, closure, ETag y evento TripCompleted", async () => {
    const trip = await tripEnCurso();

    const res = await api("POST", `/trips/${trip.id}/complete`, {
      token: tokens.driver(trip.driverId),
      body: { distanceKm: 6.4, finalLatitude: -27.46, finalLongitude: -58.98 },
    });

    expect(res.status).toBe(200);
    expect(res.body.state).toBe("COMPLETED");
    expect(res.body.version).toBe(4);
    expect(res.headers.get("etag")).toBe('"4"');
    expect(res.body.completedAt).not.toBeNull();

    // durationSeconds lo calcula M6 con las fechas que guardo
    const esperado = Math.round(
      (Date.parse(res.body.completedAt) - Date.parse(res.body.startedAt)) / 1000
    );
    expect(res.body.closure).toEqual({
      distanceKm: 6.4,
      durationSeconds: esperado,
      finalLatitude: -27.46,
      finalLongitude: -58.98,
    });
    // Campos de nivel superior: la distancia informada y los minutos solo para mostrar
    expect(res.body.distanceKm).toBe(6.4);
    expect(res.body.durationMinutes).toBe(Math.max(1, Math.round(esperado / 60)));

    // El cliente ve el mismo cierre al consultar el viaje
    const consulta = await api("GET", `/trips/${trip.id}`, { token: tokens.client(trip.clientId) });
    expect(consulta.body.closure).toEqual(res.body.closure);

    // Un solo evento, con el closure que usa M7 para cobrar
    const eventos = completedEvents(trip.id);
    expect(eventos).toHaveLength(1);
    expect(eventos[0]?.payload).toMatchObject({
      clientId: trip.clientId,
      driverId: trip.driverId,
      closure: res.body.closure,
    });
  });

  // 2. Validacion de distanceKm (400) sin cambiar el viaje
  it.each([
    ["distanceKm 0", { distanceKm: 0 }],
    ["distanceKm menor a 0.1", { distanceKm: 0.05 }],
    ["distanceKm negativo", { distanceKm: -3 }],
    ["distanceKm como texto", { distanceKm: "6.4" }],
  ])("responde 400 VALIDATION con %s y el viaje sigue IN_PROGRESS", async (_caso, body) => {
    const trip = await tripEnCurso();

    const res = await api("POST", `/trips/${trip.id}/complete`, {
      token: tokens.driver(trip.driverId),
      body,
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION");

    const consulta = await api("GET", `/trips/${trip.id}`, { token: tokens.driver(trip.driverId) });
    expect(consulta.body.state).toBe("IN_PROGRESS");
    expect(completedEvents(trip.id)).toHaveLength(0);
  });

  // 2b. Bordes validos: el minimo de distanceKm y las coordenadas limite se aceptan
  it.each([
    ["distanceKm minimo 0.1", { distanceKm: 0.1 }, { distanceKm: 0.1 }],
    [
      "latitud 90 y longitud 180",
      { distanceKm: 1, finalLatitude: 90, finalLongitude: 180 },
      { distanceKm: 1, finalLatitude: 90, finalLongitude: 180 },
    ],
    [
      "latitud -90 y longitud -180",
      { distanceKm: 1, finalLatitude: -90, finalLongitude: -180 },
      { distanceKm: 1, finalLatitude: -90, finalLongitude: -180 },
    ],
  ])("acepta %s y lo guarda en el closure", async (_caso, body, closureEsperado) => {
    const trip = await tripEnCurso();

    const res = await api("POST", `/trips/${trip.id}/complete`, {
      token: tokens.driver(trip.driverId),
      body,
    });

    expect(res.status).toBe(200);
    expect(res.body.state).toBe("COMPLETED");
    expect(res.body.closure).toMatchObject(closureEsperado);
  });

  // 2c. Sin distanceKm, M6 la estima (origen -> punto final o destino, x 1.3) y lo deja en el historial
  it.each([
    ["con punto final", { finalLatitude: -27.46, finalLongitude: -58.98 }, true],
    ["sin punto final (usa el destino)", {}, false],
  ])("sin distanceKm, M6 estima la distancia %s", async (_caso, body, conPuntoFinal) => {
    const trip = await tripEnCurso();
    const token = tokens.driver(trip.driverId);
    const fin = conPuntoFinal
      ? { latitude: -27.46, longitude: -58.98 }
      : { latitude: trip.destinationLatitude, longitude: trip.destinationLongitude };
    const esperado = estimateTripDistanceKm(
      { latitude: trip.originLatitude, longitude: trip.originLongitude },
      fin
    );

    const res = await api("POST", `/trips/${trip.id}/complete`, { token, body });

    expect(res.status).toBe(200);
    expect(res.body.state).toBe("COMPLETED");
    expect(res.body.closure.distanceKm).toBe(esperado);
    expect(res.body.distanceKm).toBe(esperado);
    expect(completedEvents(trip.id)[0]?.payload).toMatchObject({
      closure: { distanceKm: esperado },
    });

    // El historial interno (metadata de la fila COMPLETE) registra que la distancia fue estimada
    const fila = await prisma.tripEventHistory.findFirst({
      where: { tripId: trip.id, action: "COMPLETE" },
    });
    expect(fila?.metadata).toMatchObject({ distanceKm: esperado, distanceSource: "ESTIMATED" });
  });

  it("con distanceKm informada, el historial interno la registra como REPORTED", async () => {
    const trip = await tripEnCurso();

    const res = await api("POST", `/trips/${trip.id}/complete`, {
      token: tokens.driver(trip.driverId),
      body: { distanceKm: 6.4 },
    });
    expect(res.status).toBe(200);

    const fila = await prisma.tripEventHistory.findFirst({
      where: { tripId: trip.id, action: "COMPLETE" },
    });
    expect(fila?.metadata).toMatchObject({ distanceKm: 6.4, distanceSource: "REPORTED" });
  });

  // 3. Validacion del punto final (400)
  it.each([
    ["latitud mayor a 90", { finalLatitude: 91, finalLongitude: -58.98 }],
    ["longitud menor a -180", { finalLatitude: -27.46, finalLongitude: -181 }],
    ["latitud como texto", { finalLatitude: "-27.46", finalLongitude: -58.98 }],
  ])("responde 400 VALIDATION con %s", async (_caso, punto) => {
    const trip = await tripEnCurso();

    const res = await api("POST", `/trips/${trip.id}/complete`, {
      token: tokens.driver(trip.driverId),
      body: { distanceKm: 6.4, ...punto },
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION");
  });

  // 3b. El punto final va completo o no va: una sola coordenada -> 400 y el viaje sigue en curso
  it.each([
    ["solo finalLatitude", { finalLatitude: -27.46 }, "finalLongitude"],
    ["solo finalLongitude", { finalLongitude: -58.98 }, "finalLatitude"],
    ["solo finalLatitude sin distanceKm", { finalLatitude: -27.46 }, "finalLongitude"],
  ])("responde 400 VALIDATION con %s", async (caso, punto, faltante) => {
    const trip = await tripEnCurso();
    const token = tokens.driver(trip.driverId);
    const body = caso.includes("sin distanceKm") ? punto : { distanceKm: 6.4, ...punto };

    const res = await api("POST", `/trips/${trip.id}/complete`, { token, body });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION");
    expect(res.body.errors?.[0]?.field).toBe(faltante);

    const consulta = await api("GET", `/trips/${trip.id}`, { token });
    expect(consulta.body.state).toBe("IN_PROGRESS");
    expect(completedEvents(trip.id)).toHaveLength(0);
  });

  // 4. Cuerpo null (400, no 500)
  it("responde 400 VALIDATION si el cuerpo es null", async () => {
    const trip = await tripEnCurso();

    const res = await api("POST", `/trips/${trip.id}/complete`, {
      token: tokens.driver(trip.driverId),
      body: null,
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION");
  });

  // 5. Seguridad (403), id invalido (400) y viaje inexistente (404)
  it("rechaza con 403 si finaliza el cliente u otro conductor", async () => {
    const trip = await tripEnCurso();

    for (const token of [tokens.client(trip.clientId), tokens.driver(crypto.randomUUID())]) {
      const res = await api("POST", `/trips/${trip.id}/complete`, { token, body: { distanceKm: 6.4 } });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("FORBIDDEN");
    }
  });

  it("responde 400 si el id no es UUID y 404 si el viaje no existe", async () => {
    const token = tokens.driver(crypto.randomUUID());

    const idInvalido = await api("POST", `/trips/id-invalido/complete`, { token, body: { distanceKm: 6.4 } });
    expect(idInvalido.status).toBe(400);

    const noExiste = await api("POST", `/trips/${crypto.randomUUID()}/complete`, {
      token,
      body: { distanceKm: 6.4 },
    });
    expect(noExiste.status).toBe(404);
    expect(noExiste.body.code).toBe("TRIP_NOT_FOUND");
  });

  // 6. Estado invalido (409): no se puede finalizar un viaje que no empezo
  it("responde 409 INVALID_STATE_TRANSITION si el viaje no esta en curso", async () => {
    const { trip } = await createTrip();
    await advanceTrip(trip, "DRIVER_ARRIVED");

    const res = await api("POST", `/trips/${trip.id}/complete`, {
      token: tokens.driver(trip.driverId),
      body: { distanceKm: 6.4 },
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("INVALID_STATE_TRANSITION");
  });

  // 7. Doble finalizacion simultanea (RNF-08)
  it("ante dos finalizaciones simultaneas solo una gana, con un solo COMPLETE y un solo evento", async () => {
    const trip = await tripEnCurso();
    const token = tokens.driver(trip.driverId);

    const [a, b] = await Promise.all([
      api("POST", `/trips/${trip.id}/complete`, { token, body: { distanceKm: 6.4 } }),
      api("POST", `/trips/${trip.id}/complete`, { token, body: { distanceKm: 6.4 } }),
    ]);

    expect([a.status, b.status].sort()).toEqual([200, 409]);

    // El ganador dejo el viaje COMPLETED; el perdedor recibe un 409 con codigo conocido
    // (depende de si leyo el viaje antes o despues de que el otro lo finalizara).
    const ganador = a.status === 200 ? a : b;
    const perdedor = a.status === 200 ? b : a;
    expect(ganador.body.state).toBe("COMPLETED");
    expect(["CONCURRENCY_CONFLICT", "INVALID_STATE_TRANSITION"]).toContain(perdedor.body.code);

    const consulta = await api("GET", `/trips/${trip.id}`, { token });
    expect(consulta.body.state).toBe("COMPLETED");

    const historial = await api("GET", `/trips/${trip.id}/history`, { token });
    const completes = historial.body.transitions.filter((t: any) => t.action === "COMPLETE");
    expect(completes).toHaveLength(1);
    expect(completedEvents(trip.id)).toHaveLength(1);
  });

  // 7b. If-Match por HTTP (RNF-08): version vieja -> 412 con el ETag actual; version correcta -> 200
  it("con If-Match de una version vieja responde 412 y con la version actual finaliza", async () => {
    const trip = await tripEnCurso(); // creado (1) -> arrived (2) -> start (3)
    const token = tokens.driver(trip.driverId);

    const vieja = await api("POST", `/trips/${trip.id}/complete`, {
      token,
      headers: { "if-match": '"2"' },
      body: { distanceKm: 6.4 },
    });
    expect(vieja.status).toBe(412);
    expect(vieja.body.code).toBe("PRECONDITION_FAILED");
    expect(vieja.headers.get("etag")).toBe('"3"');

    const actual = await api("POST", `/trips/${trip.id}/complete`, {
      token,
      headers: { "if-match": '"3"' },
      body: { distanceKm: 6.4 },
    });
    expect(actual.status).toBe(200);
    expect(actual.body.state).toBe("COMPLETED");
    expect(actual.headers.get("etag")).toBe('"4"');
  });

  // 8. Idempotencia (RNF-09): el reintento con la misma clave no finaliza dos veces
  it("con Idempotency-Key el reintento devuelve el mismo 200 sin publicar otro evento", async () => {
    const trip = await tripEnCurso();
    const token = tokens.driver(trip.driverId);
    const headers = { "idempotency-key": `idemp-complete-${crypto.randomUUID()}` };

    const primero = await api("POST", `/trips/${trip.id}/complete`, { token, headers, body: { distanceKm: 6.4 } });
    const segundo = await api("POST", `/trips/${trip.id}/complete`, { token, headers, body: { distanceKm: 6.4 } });

    expect(primero.status).toBe(200);
    expect(segundo.status).toBe(200);
    expect(segundo.headers.get("idempotent-replayed")).toBe("true");
    expect(segundo.body.closure).toEqual(primero.body.closure);
    expect(completedEvents(trip.id)).toHaveLength(1);
  });

  // 9. Historial (RF-6.8): la finalizacion queda registrada
  it("el historial registra COMPLETE desde IN_PROGRESS hacia COMPLETED por el conductor", async () => {
    const trip = await tripEnCurso();
    const token = tokens.driver(trip.driverId);
    await api("POST", `/trips/${trip.id}/complete`, { token, body: { distanceKm: 6.4 } });

    const historial = await api("GET", `/trips/${trip.id}/history`, { token });
    const ultima = historial.body.transitions.at(-1);

    expect(ultima).toMatchObject({
      action: "COMPLETE",
      from: "IN_PROGRESS",
      to: "COMPLETED",
      actor: { role: "DRIVER", id: trip.driverId },
    });
  });
});
