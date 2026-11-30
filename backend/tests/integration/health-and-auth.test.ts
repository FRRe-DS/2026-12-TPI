import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { prisma } from "../../src/config/database.js";
import { jwtVerifier } from "../../src/middlewares/auth.middleware.js";
import { startServer, stopServer, resetDatabase, api, tokens, createTrip, newTripBody } from "./helpers.js";

describe("Health y autenticacion (integracion)", () => {
  beforeAll(startServer);
  afterAll(stopServer);
  beforeEach(resetDatabase);

  it("GET /health responde 200 UP sin token", async () => {
    const res = await api("GET", "/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("UP");
  });

  it("GET /health/details responde 200 con PostgreSQL OK contra la base real", async () => {
    const res = await api("GET", "/health/details");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("OK");
    expect(res.body.components.postgres.status).toBe("OK");
    expect(res.body.components.rabbitmq.status).toBe("NOT_CONFIGURED");
    expect(res.body.components.redis.status).toBe("NOT_CONFIGURED");
    expect(res.body.outbox).toEqual({ pending: 0, oldestPendingSeconds: 0 });
  });

  it("GET /health/details cuenta los pendientes y degrada si esperan mas de 60 s", async () => {
    await createTrip();
    const recent = await api("GET", "/health/details");
    expect(recent.body.status).toBe("OK");
    expect(recent.body.outbox.pending).toBe(1);

    // Se envejece el evento para no tener que esperar un minuto de verdad.
    await prisma.outboxEvent.updateMany({ data: { createdAt: new Date(Date.now() - 120_000) } });
    const delayed = await api("GET", "/health/details");

    expect(delayed.status).toBe(200);
    expect(delayed.body.status).toBe("DEGRADED");
    expect(delayed.body.outbox.oldestPendingSeconds).toBeGreaterThanOrEqual(120);
  });

  it("GET /health/details no cuenta como pendientes los eventos ya enviados", async () => {
    await createTrip();
    await prisma.outboxEvent.updateMany({ data: { publishedAt: new Date() } });

    const res = await api("GET", "/health/details");

    expect(res.body.outbox).toEqual({ pending: 0, oldestPendingSeconds: 0 });
  });

  it("GET /health/details no expone la cadena de conexion", async () => {
    const res = await api("GET", "/health/details");
    expect(JSON.stringify(res.body)).not.toContain("postgresql://");
  });

  it("GET /trips sin token responde 401 UNAUTHENTICATED en problem+json", async () => {
    const res = await api("GET", "/trips");
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(res.body.code).toBe("UNAUTHENTICATED");
  });

  it("el atajo Bearer SYSTEM funciona con ENABLE_DEMO_AUTH=true", async () => {
    const res = await api("GET", "/trips?clientId=00000000-0000-4000-8000-000000000001", {
      token: tokens.system,
    });
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([]);
  });

  it("con ENABLE_DEMO_AUTH=false el atajo Bearer SYSTEM da 401", async () => {
    const previous = process.env.ENABLE_DEMO_AUTH;
    process.env.ENABLE_DEMO_AUTH = "false";
    try {
      const res = await api("GET", "/trips?clientId=00000000-0000-4000-8000-000000000001", {
        token: tokens.system,
      });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("UNAUTHENTICATED");
    } finally {
      process.env.ENABLE_DEMO_AUTH = previous;
    }
  });

  describe("permisos por módulo con JWT real por HTTP (RF-1.4)", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("POST /trips acepta un JWT de M5 (solicitud-be) y rechaza con 403 un JWT de otro módulo o que solo traiga SERVICIO", async () => {
      const verifySpy = vi.spyOn(jwtVerifier, "verify");

      // 1) Token real que solo trae SERVICIO (sin rol *-be) -> 403 FORBIDDEN
      verifySpy.mockResolvedValueOnce({
        sub: "sa-1",
        azp: "grupo-99",
        roles: ["SERVICIO"],
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const resOnlyServicio = await api("POST", "/trips", {
        token: "jwt-real-solo-servicio",
        body: newTripBody(),
      });
      expect(resOnlyServicio.status).toBe(403);
      expect(resOnlyServicio.body.code).toBe("FORBIDDEN");

      // 2) Token real de M2 (clientes-be) intentando crear viaje -> 403 FORBIDDEN
      verifySpy.mockResolvedValueOnce({
        sub: "sa-2",
        azp: "grupo-01",
        roles: ["clientes-be", "SERVICIO"],
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const resM2 = await api("POST", "/trips", {
        token: "jwt-real-m2",
        body: newTripBody(),
      });
      expect(resM2.status).toBe(403);
      expect(resM2.body.code).toBe("FORBIDDEN");

      // 3) Token real de M5 (solicitud-be) creando viaje -> 201 Created
      verifySpy.mockResolvedValueOnce({
        sub: "sa-5",
        azp: "grupo-04",
        roles: ["solicitud-be", "SERVICIO"],
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const resM5 = await api("POST", "/trips", {
        token: "jwt-real-m5",
        body: newTripBody(),
      });
      expect(resM5.status).toBe(201);
    });

    it("GET /trips acepta clientes-be (M2) por clientId y ubicacion-be (M4) por driverId, y rechaza otros módulos o solo SERVICIO con 403", async () => {
      const verifySpy = vi.spyOn(jwtVerifier, "verify");
      const clientId = "00000000-0000-4000-8000-000000000001";
      const driverId = "00000000-0000-4000-8000-000000000002";

      // 1) M2 (clientes-be) por clientId -> 200 OK; por driverId -> 403 FORBIDDEN
      verifySpy.mockResolvedValueOnce({
        sub: "sa-2",
        azp: "grupo-01",
        roles: ["clientes-be", "SERVICIO"],
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const resM2Ok = await api("GET", `/trips?clientId=${clientId}`, { token: "jwt-real-m2" });
      expect(resM2Ok.status).toBe(200);

      verifySpy.mockResolvedValueOnce({
        sub: "sa-2",
        azp: "grupo-01",
        roles: ["clientes-be", "SERVICIO"],
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const resM2ByDriver = await api("GET", `/trips?driverId=${driverId}`, { token: "jwt-real-m2" });
      expect(resM2ByDriver.status).toBe(403);
      expect(resM2ByDriver.body.code).toBe("FORBIDDEN");

      // M2 no puede colar driverId junto con clientId (filtro cruzado).
      verifySpy.mockResolvedValueOnce({
        sub: "sa-2",
        azp: "grupo-01",
        roles: ["clientes-be", "SERVICIO"],
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const resM2ByBoth = await api("GET", `/trips?clientId=${clientId}&driverId=${driverId}`, {
        token: "jwt-real-m2",
      });
      expect(resM2ByBoth.status).toBe(403);
      expect(resM2ByBoth.body.code).toBe("FORBIDDEN");

      // 2) M4 (ubicacion-be) por driverId -> 200 OK
      verifySpy.mockResolvedValueOnce({
        sub: "sa-4",
        azp: "grupo-03",
        roles: ["ubicacion-be"],
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const resM4Ok = await api("GET", `/trips?driverId=${driverId}`, { token: "jwt-real-m4" });
      expect(resM4Ok.status).toBe(200);

      // M4 tampoco puede colar clientId junto con driverId (filtro cruzado).
      verifySpy.mockResolvedValueOnce({
        sub: "sa-4",
        azp: "grupo-03",
        roles: ["ubicacion-be"],
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const resM4ByBoth = await api("GET", `/trips?clientId=${clientId}&driverId=${driverId}`, {
        token: "jwt-real-m4",
      });
      expect(resM4ByBoth.status).toBe(403);
      expect(resM4ByBoth.body.code).toBe("FORBIDDEN");

      // 3) Token real solo con SERVICIO -> 403 FORBIDDEN
      verifySpy.mockResolvedValueOnce({
        sub: "sa-99",
        azp: "grupo-99",
        roles: ["SERVICIO"],
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const resOnlyServicio = await api("GET", `/trips?clientId=${clientId}`, {
        token: "jwt-real-solo-servicio",
      });
      expect(resOnlyServicio.status).toBe(403);
      expect(resOnlyServicio.body.code).toBe("FORBIDDEN");

      // 4) M5 (solicitud-be) intentando listar -> 403 FORBIDDEN
      verifySpy.mockResolvedValueOnce({
        sub: "sa-5",
        azp: "grupo-04",
        roles: ["solicitud-be", "SERVICIO"],
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const resM5Forbidden = await api("GET", `/trips?clientId=${clientId}`, {
        token: "jwt-real-m5",
      });
      expect(resM5Forbidden.status).toBe(403);
      expect(resM5Forbidden.body.code).toBe("FORBIDDEN");
    });

    it("GET /trips/{id} solo deja pasar a clientes-be (M2) entre los módulos; el resto recibe 403", async () => {
      const { trip } = await createTrip();
      const verifySpy = vi.spyOn(jwtVerifier, "verify");
      const exp = Math.floor(Date.now() / 1000) + 300;
      const mockToken = (azp: string, roles: string[]) =>
        verifySpy.mockResolvedValueOnce({ sub: "sa", azp, roles, exp });

      // M2 (clientes-be) puede consultar el viaje puntual.
      mockToken("grupo-01", ["clientes-be", "SERVICIO"]);
      const m2 = await api("GET", `/trips/${trip.id}`, { token: "jwt-real-m2" });
      expect(m2.status).toBe(200);
      expect(m2.body.id).toBe(trip.id);

      // Cualquier otro módulo o un token solo SERVICIO recibe 403.
      for (const [azp, roles] of [
        ["grupo-04", ["solicitud-be", "SERVICIO"]],
        ["grupo-03", ["ubicacion-be"]],
        ["grupo-12", ["viajes-be", "SERVICIO"]],
        ["grupo-99", ["SERVICIO"]],
      ] as const) {
        mockToken(azp, [...roles]);
        const res = await api("GET", `/trips/${trip.id}`, { token: `jwt-real-${azp}` });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe("FORBIDDEN");
      }
    });
  });
});