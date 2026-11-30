import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { prisma } from "../../src/config/database.js";
import { startServer, stopServer, resetDatabase, api } from "./helpers.js";

/**
 * Panel de demo (/api/*): solo existe con ENABLE_DEMO_AUTH=true (RF-1.4 / RNF-12).
 * Sin el modo demo, nadie puede crear o cambiar viajes sin token ni leer los datos de todos.
 */
describe("Panel de demo (/api/*) solo con ENABLE_DEMO_AUTH=true (integracion)", () => {
  beforeAll(startServer);
  afterAll(stopServer);
  beforeEach(resetDatabase);

  /** Ejecuta fn con ENABLE_DEMO_AUTH=false y lo restaura al terminar. */
  async function sinModoDemo(fn: () => Promise<void>) {
    const previous = process.env.ENABLE_DEMO_AUTH;
    process.env.ENABLE_DEMO_AUTH = "false";
    try {
      await fn();
    } finally {
      process.env.ENABLE_DEMO_AUTH = previous;
    }
  }

  it.each([
    ["GET", "/api/demo-tokens"],
    ["GET", "/api/data"],
    ["POST", "/api/seed"],
    ["POST", "/api/trips"],
    ["POST", "/api/transition"],
  ])("sin ENABLE_DEMO_AUTH, %s %s responde 404 y no toca la base", async (method, path) => {
    await sinModoDemo(async () => {
      const res = await api(method, path, method === "POST" ? { body: {} } : {});
      expect(res.status).toBe(404);
    });
    expect(await prisma.trip.count()).toBe(0);
  });

  it("con ENABLE_DEMO_AUTH=true el panel sigue creando viajes", async () => {
    const res = await api("POST", "/api/trips", { body: {} });
    expect(res.status).toBe(201);
    expect(await prisma.trip.count()).toBe(1);
  });
});
