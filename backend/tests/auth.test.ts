import { describe, it, expect, afterEach } from "vitest";
import {
  authenticateMiddleware,
  createDemoJwt,
  mapClaimsToActor,
} from "../src/middlewares/auth.middleware.js";
import { JwtVerifier } from "../src/services/jwt-verifier.service.js";
import type { AuthConfig } from "../src/config/auth.js";
import { createTestKeyPair, jwksFetch, signJwt } from "./helpers/jwt-fixture.js";

const req = (headers: Record<string, string>) => ({ headers }) as any;
const nowSec = () => Math.floor(Date.now() / 1000);
const DRIVER_ID = "d1111111-1111-4111-8111-111111111111";
const CLIENT_ID = "c1111111-1111-4111-8111-111111111111";
const ISSUER = "http://localhost:8080/realms/ds-2026-realm";

const keyPair = createTestKeyPair();

const config: AuthConfig = {
  issuer: ISSUER,
  jwksUri: "http://m1.test/protocol/openid-connect/certs",
  timeoutMs: 1000,
  cacheTtlMs: 60_000,
  clockToleranceSec: 0,
  refreshCooldownMs: 5000,
};

function buildVerifier(jwks: unknown = keyPair.jwks, status = 200): JwtVerifier {
  return new JwtVerifier(config, jwksFetch(jwks, status).fetchImpl);
}

function serviceToken(overrides: Record<string, unknown> = {}): string {
  return signJwt(
    {
      iss: ISSUER,
      sub: "ac7d8284-f9dc-4cc6-8bb0-b680c9451733",
      azp: "grupo-05",
      roles: ["solicitud-be"],
      exp: nowSec() + 300,
      ...overrides,
    },
    keyPair.privateKey,
    keyPair.kid
  );
}

afterEach(() => {
  delete process.env.ENABLE_DEMO_AUTH;
});

describe("Autenticación: atajos de demo", () => {
  it("sin ENABLE_DEMO_AUTH el token 'SYSTEM' es 401", async () => {
    await expect(
      authenticateMiddleware(req({ authorization: "Bearer SYSTEM" }), buildVerifier())
    ).rejects.toMatchObject({ statusCode: 401, code: "UNAUTHENTICATED" });
  });

  it("sin ENABLE_DEMO_AUTH el header x-actor-role es 401", async () => {
    await expect(
      authenticateMiddleware(req({ "x-actor-role": "SYSTEM" }), buildVerifier())
    ).rejects.toMatchObject({ statusCode: 401, code: "UNAUTHENTICATED" });
  });

  it("con ENABLE_DEMO_AUTH=true funcionan los atajos", async () => {
    process.env.ENABLE_DEMO_AUTH = "true";

    await expect(
      authenticateMiddleware(req({ authorization: "Bearer SYSTEM" }), buildVerifier())
    ).resolves.toMatchObject({ role: "SYSTEM" });

    await expect(
      authenticateMiddleware(req({ authorization: `Bearer DRIVER:${DRIVER_ID}` }), buildVerifier())
    ).resolves.toEqual({ sub: DRIVER_ID, role: "DRIVER" });

    await expect(
      authenticateMiddleware(req({ "x-actor-role": "CLIENT", "x-actor-id": "c-1" }), buildVerifier())
    ).resolves.toEqual({ sub: "c-1", role: "CLIENT" });
  });

  it("el JWT del panel se acepta solo con ENABLE_DEMO_AUTH=true", async () => {
    const demoJwt = createDemoJwt(DRIVER_ID, "DRIVER");

    await expect(
      authenticateMiddleware(req({ authorization: `Bearer ${demoJwt}` }), buildVerifier())
    ).rejects.toMatchObject({ statusCode: 401 });

    process.env.ENABLE_DEMO_AUTH = "true";
    await expect(
      authenticateMiddleware(req({ authorization: `Bearer ${demoJwt}` }), buildVerifier())
    ).resolves.toEqual({ sub: DRIVER_ID, role: "DRIVER" });
  });

  it("con la demo activada, un JWT del panel vencido sigue siendo 401", async () => {
    process.env.ENABLE_DEMO_AUTH = "true";
    const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const demoSignature = Buffer.from("m6-demo-signature").toString("base64url");
    const expired = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({
      sub: DRIVER_ID,
      roles: ["DRIVER"],
      exp: nowSec() - 10,
    })}.${demoSignature}`;

    await expect(
      authenticateMiddleware(req({ authorization: `Bearer ${expired}` }), buildVerifier())
    ).rejects.toMatchObject({ statusCode: 401, code: "UNAUTHENTICATED" });
  });
});

describe("Autenticación: token real de Keycloak", () => {
  it("acepta un token de servicio y usa azp como identidad y conserva serviceRole", async () => {
    await expect(
      authenticateMiddleware(req({ authorization: `Bearer ${serviceToken()}` }), buildVerifier())
    ).resolves.toEqual({ sub: "grupo-05", role: "SYSTEM", serviceRole: "solicitud-be" });
  });

  it("acepta un token de cliente y usa sub como identidad", async () => {
    const token = signJwt(
      { iss: ISSUER, sub: CLIENT_ID, roles: ["CLIENTE"], exp: nowSec() + 300 },
      keyPair.privateKey,
      keyPair.kid
    );

    await expect(
      authenticateMiddleware(req({ authorization: `Bearer ${token}` }), buildVerifier())
    ).resolves.toEqual({ sub: CLIENT_ID, role: "CLIENT" });
  });

  it("si el token trae un rol de usuario y uno de módulo, gana el de usuario", async () => {
    const token = signJwt(
      { iss: ISSUER, sub: CLIENT_ID, roles: ["CLIENTE", "viajes-be"], exp: nowSec() + 300 },
      keyPair.privateKey,
      keyPair.kid
    );

    await expect(
      authenticateMiddleware(req({ authorization: `Bearer ${token}` }), buildVerifier())
    ).resolves.toEqual({ sub: CLIENT_ID, role: "CLIENT" });
  });

  it("rechaza un token vencido con 401", async () => {
    await expect(
      authenticateMiddleware(
        req({ authorization: `Bearer ${serviceToken({ exp: nowSec() - 10 })}` }),
        buildVerifier()
      )
    ).rejects.toMatchObject({ statusCode: 401, code: "UNAUTHENTICATED" });
  });

  it("rechaza un token firmado con otra clave con 401", async () => {
    const otherKey = createTestKeyPair(keyPair.kid);
    const forged = signJwt(
      { iss: ISSUER, sub: CLIENT_ID, roles: ["CLIENTE"], exp: nowSec() + 300 },
      otherKey.privateKey,
      otherKey.kid
    );

    await expect(
      authenticateMiddleware(req({ authorization: `Bearer ${forged}` }), buildVerifier())
    ).rejects.toMatchObject({ statusCode: 401, code: "UNAUTHENTICATED" });
  });

  it("rechaza un token de otro emisor con 401", async () => {
    await expect(
      authenticateMiddleware(
        req({ authorization: `Bearer ${serviceToken({ iss: "http://otro.example/realms/x" })}` }),
        buildVerifier()
      )
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rechaza un token sin rol reconocido con 401", async () => {
    await expect(
      authenticateMiddleware(
        req({ authorization: `Bearer ${serviceToken({ roles: ["default-roles-ds-2026-realm"] })}` }),
        buildVerifier()
      )
    ).rejects.toMatchObject({ statusCode: 401, code: "UNAUTHENTICATED" });
  });

  it("si M1 no responde devuelve 503 con Retry-After, no 401", async () => {
    const error = await authenticateMiddleware(
      req({ authorization: `Bearer ${serviceToken()}` }),
      buildVerifier({}, 500)
    ).catch((e) => e);

    expect(error).toMatchObject({ statusCode: 503, code: "DEPENDENCY_UNAVAILABLE" });
    expect(error.options.headers).toMatchObject({ "Retry-After": "5" });
  });
});

describe("Traducción de roles de Keycloak", () => {
  it.each([
    ["solicitud-be", "SYSTEM"],
    ["clientes-be", "SYSTEM"],
    ["viajes-be", "SYSTEM"],
    ["CLIENTE", "CLIENT"],
    ["CONDUCTOR", "DRIVER"],
    ["OPERADOR", "OPERATOR"],
    ["SERVICIO", "SYSTEM"],
  ])("mapea %s a %s", (rawRole, expected) => {
    expect(
      mapClaimsToActor({ sub: "x", roles: [rawRole], exp: nowSec() + 60 })
    ).toMatchObject({ role: expected });
  });

  it("prioriza el rol de usuario sobre el de servicio, sin importar el orden", () => {
    expect(
      mapClaimsToActor({ sub: "x", roles: ["SERVICIO", "CONDUCTOR"], exp: nowSec() + 60 })
    ).toMatchObject({ role: "DRIVER" });

    expect(
      mapClaimsToActor({ sub: "x", roles: ["CONDUCTOR", "SERVICIO"], exp: nowSec() + 60 })
    ).toMatchObject({ role: "DRIVER" });
  });

  it("conserva serviceRole (*-be) incluso si el token también incluye el rol genérico SERVICIO", () => {
    expect(
      mapClaimsToActor({ sub: "x", azp: "grupo-01", roles: ["SERVICIO", "clientes-be"], exp: nowSec() + 60 })
    ).toEqual({ sub: "grupo-01", role: "SYSTEM", serviceRole: "clientes-be" });
  });

  it("conserva todos los roles *-be en serviceRoles sin depender del orden si el token trae más de uno", () => {
    expect(
      mapClaimsToActor({
        sub: "x",
        azp: "grupo-04",
        roles: ["viajes-be", "solicitud-be"],
        exp: nowSec() + 60,
      })
    ).toEqual({
      sub: "grupo-04",
      role: "SYSTEM",
      serviceRole: "viajes-be",
      serviceRoles: ["viajes-be", "solicitud-be"],
    });
  });
});

describe("Autorización por módulo (RF-1.4: restricciones por rol *-be con default-deny)", () => {
  const sampleCreateInput = {
    requestId: "11111111-1111-4111-8111-111111111111",
    clientId: CLIENT_ID,
    driverId: DRIVER_ID,
    vehicleId: "22222222-2222-4222-8222-222222222222",
    vehicleType: "AUTO" as const,
    originLatitude: -27.45,
    originLongitude: -58.98,
    destinationLatitude: -27.46,
    destinationLongitude: -58.99,
  };

  it("POST /trips (createTrip) permite a solicitud-be (M5) o demo explícito, y rechaza con 403 a otros módulos o SYSTEM sin serviceRole (default-deny)", async () => {
    const { TripService } = await import("../src/services/trip.service.js");
    const repoMock = {
      findByRequestId: async () => null,
      createTripWithInitialEvent: async (input: any) => ({ ...input, state: "PENDING_ARRIVAL", version: 1 }),
    } as any;
    const publisherMock = { publish: () => {} } as any;
    const service = new TripService(repoMock, publisherMock);

    // M5 (solicitud-be) puede crear viajes
    const resM5 = await service.createTrip(
      sampleCreateInput,
      { sub: "grupo-04", role: "SYSTEM", serviceRole: "solicitud-be" },
      "corr-1"
    );
    expect(resM5.statusCode).toBe(201);

    // Si trae múltiples roles *-be y solicitud-be no es el primero, igual lo autoriza
    const resMulti = await service.createTrip(
      sampleCreateInput,
      mapClaimsToActor({
        sub: "x",
        azp: "grupo-04",
        roles: ["viajes-be", "solicitud-be"],
        exp: nowSec() + 60,
      }),
      "corr-1"
    );
    expect(resMulti.statusCode).toBe(201);

    // Atajo de demo explícito (isDemo: true) puede crear viajes en desarrollo
    const resDemo = await service.createTrip(
      sampleCreateInput,
      { sub: "demo-system", role: "SYSTEM", isDemo: true },
      "corr-1"
    );
    expect(resDemo.statusCode).toBe(201);

    // Otros módulos (M2, M3, M4, M6 viajes-be, M7, M8, M9) reciben 403 FORBIDDEN
    for (const forbiddenRole of [
      "clientes-be",
      "conductores-be",
      "ubicacion-be",
      "viajes-be",
      "tarifas-be",
      "notificaciones-be",
      "reservas-be",
    ]) {
      await expect(
        service.createTrip(
          sampleCreateInput,
          { sub: "grupo-xx", role: "SYSTEM", serviceRole: forbiddenRole },
          "corr-1"
        )
      ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
    }

    // Default-deny: un token real con solo SERVICIO (serviceRole undefined y sin isDemo) recibe 403 FORBIDDEN
    const realGenericServiceActor = mapClaimsToActor({
      sub: "service-account-1",
      azp: "grupo-99",
      roles: ["SERVICIO"],
      exp: nowSec() + 60,
    });
    expect(realGenericServiceActor).toEqual({ sub: "grupo-99", role: "SYSTEM" });
    await expect(
      service.createTrip(sampleCreateInput, realGenericServiceActor, "corr-1")
    ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
  });

  it("GET /trips (listTrips) permite a clientes-be (M2) por clientId y a ubicacion-be (M4) por driverId, rechazando el resto (incluido viajes-be y SYSTEM sin serviceRole) con 403", async () => {
    const { TripService } = await import("../src/services/trip.service.js");
    const repoMock = {
      findSummariesPaginated: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }),
    } as any;
    const publisherMock = { publish: () => {} } as any;
    const service = new TripService(repoMock, publisherMock);

    // M2 (clientes-be) listando por clientId -> OK
    await expect(
      service.listTrips(
        { clientId: CLIENT_ID, page: 1, pageSize: 20 },
        { sub: "grupo-01", role: "SYSTEM", serviceRole: "clientes-be" }
      )
    ).resolves.toMatchObject({ items: [] });

    // M2 (clientes-be) intentando listar por driverId -> 403 FORBIDDEN
    await expect(
      service.listTrips(
        { driverId: DRIVER_ID, page: 1, pageSize: 20 },
        { sub: "grupo-01", role: "SYSTEM", serviceRole: "clientes-be" }
      )
    ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });

    // M4 (ubicacion-be) listando por driverId -> OK
    await expect(
      service.listTrips(
        { driverId: DRIVER_ID, page: 1, pageSize: 20 },
        { sub: "grupo-03", role: "SYSTEM", serviceRole: "ubicacion-be" }
      )
    ).resolves.toMatchObject({ items: [] });

    // M4 (ubicacion-be) intentando listar por clientId -> 403 FORBIDDEN
    await expect(
      service.listTrips(
        { clientId: CLIENT_ID, page: 1, pageSize: 20 },
        { sub: "grupo-03", role: "SYSTEM", serviceRole: "ubicacion-be" }
      )
    ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });

    // Otros módulos (M3 conductores-be, M5 solicitud-be, M6 viajes-be, M7 tarifas-be, M8 notificaciones-be, M9 reservas-be) -> 403 FORBIDDEN
    for (const otherModule of [
      "conductores-be",
      "viajes-be",
      "tarifas-be",
      "notificaciones-be",
      "solicitud-be",
      "reservas-be",
    ]) {
      await expect(
        service.listTrips(
          { clientId: CLIENT_ID, page: 1, pageSize: 20 },
          { sub: "grupo-06", role: "SYSTEM", serviceRole: otherModule }
        )
      ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
    }

    // Default-deny: SYSTEM sin serviceRole y sin isDemo -> 403 FORBIDDEN
    await expect(
      service.listTrips(
        { clientId: CLIENT_ID, page: 1, pageSize: 20 },
        { sub: "grupo-99", role: "SYSTEM" }
      )
    ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
  });
});
