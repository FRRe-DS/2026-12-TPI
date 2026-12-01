import crypto from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { prisma } from "../../src/config/database.js";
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
 * RF-6.8 (Historial de transiciones): integracion por HTTP contra la base real.
 *
 * Alcance: permisos de acceso a GET /trips/{id}/history (200 para CLIENT titular,
 * DRIVER asignado y OPERATOR; 403 para SYSTEM; 404 para ajenos e inexistentes;
 * 401 sin credencial; 400 para id invalido), formato del contrato TripHistory y
 * verificacion de inmutabilidad append-only en la tabla trip_event_history.
 */
describe("RF-6.8: historial de transiciones del viaje (integracion)", () => {
  beforeAll(startServer);
  afterAll(stopServer);
  beforeEach(resetDatabase);

  const getHistory = (tripId: string, options: Parameters<typeof api>[2] = {}) =>
    api("GET", `/trips/${tripId}/history`, options);

  describe("roles autorizados (200 OK)", () => {
    it("el CLIENT titular obtiene 200 con tripId y transitions segun contrato", async () => {
      const { trip } = await createTrip();
      await advanceTrip(trip, "DRIVER_ARRIVED");

      const res = await getHistory(trip.id, { token: tokens.client(trip.clientId) });

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.body.tripId).toBe(trip.id);
      expect(res.body.transitions).toHaveLength(2);
      expect(res.body.transitions[0]).toMatchObject({
        sequence: 1,
        from: null,
        to: "PENDING_ARRIVAL",
        action: "CREATE",
        actor: { role: "SYSTEM" },
      });
      expect(res.body.transitions[1]).toMatchObject({
        sequence: 2,
        from: "PENDING_ARRIVAL",
        to: "DRIVER_ARRIVED",
        action: "REGISTER_ARRIVAL",
        actor: { role: "DRIVER", id: trip.driverId },
      });
      expect(Number.isNaN(Date.parse(res.body.transitions[0].occurredAt))).toBe(false);
      expect(Number.isNaN(Date.parse(res.body.transitions[1].occurredAt))).toBe(false);
    });

    it("el DRIVER asignado obtiene 200", async () => {
      const { trip } = await createTrip();

      const res = await getHistory(trip.id, { token: tokens.driver(trip.driverId) });

      expect(res.status).toBe(200);
      expect(res.body.tripId).toBe(trip.id);
      expect(res.body.transitions).toHaveLength(1);
    });

    it("un OPERATOR obtiene 200 de un viaje que no es suyo", async () => {
      const { trip } = await createTrip();

      const res = await getHistory(trip.id, { token: tokens.operator() });

      expect(res.status).toBe(200);
      expect(res.body.tripId).toBe(trip.id);
      expect(res.body.transitions).toHaveLength(1);
    });
  });

  describe("permisos rechazados (403 FORBIDDEN y 404 TRIP_NOT_FOUND)", () => {
    it("el rol SYSTEM recibe 403 FORBIDDEN en problem+json al consultar el historial", async () => {
      const { trip } = await createTrip();

      const res = await getHistory(trip.id, { token: tokens.system });

      expect(res.status).toBe(403);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      expect(res.body.code).toBe("FORBIDDEN");
    });

    it("un CLIENT ajeno recibe 404 TRIP_NOT_FOUND en problem+json (privacidad RNF-19)", async () => {
      const { trip } = await createTrip();

      const res = await getHistory(trip.id, { token: tokens.client(crypto.randomUUID()) });

      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      expect(res.body.code).toBe("TRIP_NOT_FOUND");
    });

    it("un DRIVER no asignado recibe 404 TRIP_NOT_FOUND en problem+json (privacidad RNF-19)", async () => {
      const { trip } = await createTrip();

      const res = await getHistory(trip.id, { token: tokens.driver(crypto.randomUUID()) });

      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      expect(res.body.code).toBe("TRIP_NOT_FOUND");
    });

    it("un viaje inexistente responde 404 TRIP_NOT_FOUND aunque consulte un OPERATOR", async () => {
      const res = await getHistory(crypto.randomUUID(), { token: tokens.operator() });

      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      expect(res.body.code).toBe("TRIP_NOT_FOUND");
    });
  });

  describe("autenticacion y validacion de entrada (401 y 400)", () => {
    it("sin credencial responde 401 UNAUTHENTICATED en problem+json", async () => {
      const { trip } = await createTrip();

      const res = await getHistory(trip.id);

      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      expect(res.body.code).toBe("UNAUTHENTICATED");
    });

    it("con token invalido responde 401 UNAUTHENTICATED en problem+json", async () => {
      const { trip } = await createTrip();

      const res = await getHistory(trip.id, {
        headers: { Authorization: "Bearer token-invalido" },
      });

      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      expect(res.body.code).toBe("UNAUTHENTICATED");
    });

    it("un tripId que no es UUID responde 400 VALIDATION en problem+json", async () => {
      const res = await getHistory("no-es-un-uuid", { token: tokens.operator() });

      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      expect(res.body.code).toBe("VALIDATION");
    });
  });

  describe("inmutabilidad append-only en PostgreSQL", () => {
    it("las filas anteriores de trip_event_history conservan id y createdAt sin alterarse al sumar nuevas transiciones", async () => {
      const { trip } = await createTrip();

      const [filaInicial] = await prisma.tripEventHistory.findMany({
        where: { tripId: trip.id },
        orderBy: { sequence: "asc" },
      });
      expect(filaInicial).toBeDefined();

      await advanceTrip(trip, "DRIVER_ARRIVED");

      const cancelRes = await api("POST", `/trips/${trip.id}/cancel`, {
        token: tokens.client(trip.clientId),
        body: { reason: "CHANGE_OF_PLANS", detail: "Imprevisto personal" },
      });
      expect(cancelRes.status).toBe(200);

      const filasFinales = await prisma.tripEventHistory.findMany({
        where: { tripId: trip.id },
        orderBy: { sequence: "asc" },
      });
      expect(filasFinales).toHaveLength(3);
      expect(filasFinales[0]!.id).toBe(filaInicial!.id);
      expect(filasFinales[0]!.createdAt.toISOString()).toBe(filaInicial!.createdAt.toISOString());

      const res = await getHistory(trip.id, { token: tokens.client(trip.clientId) });
      expect(res.status).toBe(200);
      expect(res.body.transitions.map((t: any) => t.sequence)).toEqual([1, 2, 3]);
      expect(res.body.transitions[0].reason).toBeUndefined();
      expect(res.body.transitions[2]).toMatchObject({
        sequence: 3,
        from: "DRIVER_ARRIVED",
        to: "CANCELLED",
        action: "CANCEL",
        actor: { role: "CLIENT", id: trip.clientId },
        reason: "CHANGE_OF_PLANS",
        detail: "Imprevisto personal",
      });
    });
  });
});
