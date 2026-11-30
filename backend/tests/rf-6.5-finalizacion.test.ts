import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { TripService } from "../src/services/trip.service.js";
import type { TripRepository } from "../src/repositories/trip.repository.js";
import type { EventPublisherService } from "../src/services/event-publisher.service.js";
import type { AuthContext } from "../src/middlewares/auth.middleware.js";

/**
 * RF-6.5: Finalizacion del viaje (Unitario - TripService.completeTrip)
 *
 * - IN_PROGRESS -> COMPLETED solo por el conductor asignado
 * - durationSeconds calculado por M6 (completedAt - startedAt) y durationMinutes solo para mostrar
 * - closure (distanceKm, durationSeconds, punto final) en el evento TripCompleted que usa M7
 * - 403 por rol, 404, 409 por estado, 412 por If-Match y 409 por concurrencia
 */
describe("RF-6.5: Finalizacion del viaje (Unitario - TripService.completeTrip)", () => {
  const tripId = "11111111-1111-4111-8111-111111111111";
  const driverId = "22222222-2222-4222-8222-222222222222";
  const otherDriverId = "33333333-3333-4333-8333-333333333333";
  const clientId = "44444444-4444-4444-8444-444444444444";
  const vehicleId = "55555555-5555-4555-8555-555555555555";
  const correlationId = "corr-rf-6-5";

  const authDriver: AuthContext = { sub: driverId, role: "DRIVER" };

  const startedAt = new Date("2026-11-30T12:00:00.000Z");

  let service: TripService;
  let mockTripRepo: any;
  let mockPublisher: any;
  let baseTrip: any;

  /** Fija el "ahora" del servicio para calcular la duracion. */
  function setNow(iso: string) {
    vi.setSystemTime(new Date(iso));
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setNow("2026-11-30T12:15:00.000Z");

    baseTrip = {
      id: tripId,
      clientId,
      driverId,
      vehicleId,
      vehicleType: "AUTO",
      state: "IN_PROGRESS",
      version: 3,
      arrivedAt: new Date("2026-11-30T11:55:00.000Z"),
      startedAt,
      completedAt: null,
      cancelledAt: null,
      createdAt: new Date("2026-11-30T11:50:00.000Z"),
      updatedAt: new Date(),
    };

    mockTripRepo = {
      findById: vi.fn(async (id: string) => (id === tripId ? baseTrip : null)),
      // Devuelve el viaje como quedaria guardado con los datos que le pasa el servicio
      transitionStateAtomic: vi.fn(async (input: any) => ({
        ...baseTrip,
        state: "COMPLETED",
        version: 4,
        completedAt: input.completedAt,
        distanceKm: input.distanceKm,
        durationSeconds: input.durationSeconds,
        durationMinutes: input.durationMinutes,
        finalLatitude: input.finalLatitude ?? null,
        finalLongitude: input.finalLongitude ?? null,
      })),
    };

    mockPublisher = { publish: vi.fn() };

    service = new TripService(
      mockTripRepo as unknown as TripRepository,
      mockPublisher as unknown as EventPublisherService
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 1. Camino feliz
  it("el conductor asignado finaliza: COMPLETED, duracion calculada por M6 y evento TripCompleted con closure", async () => {
    const resultado = await service.completeTrip(
      tripId,
      { distanceKm: 6.4, finalLatitude: -27.46, finalLongitude: -58.98 },
      authDriver,
      correlationId,
      3
    );

    expect(resultado.state).toBe("COMPLETED");
    expect(resultado.durationSeconds).toBe(900);
    expect(resultado.durationMinutes).toBe(15);

    expect(mockTripRepo.transitionStateAtomic).toHaveBeenCalledWith(
      expect.objectContaining({
        tripId,
        expectedFromState: "IN_PROGRESS",
        targetState: "COMPLETED",
        action: "COMPLETE",
        actorId: driverId,
        actorRole: "DRIVER",
        distanceKm: 6.4,
        durationSeconds: 900,
        durationMinutes: 15,
      })
    );

    expect(mockPublisher.publish).toHaveBeenCalledTimes(1);
    expect(mockPublisher.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "TripCompleted",
        tripId,
        correlationId,
        payload: {
          clientId,
          driverId,
          vehicleId,
          vehicleType: "AUTO",
          closure: { distanceKm: 6.4, durationSeconds: 900, finalLatitude: -27.46, finalLongitude: -58.98 },
          startedAt: "2026-11-30T12:00:00.000Z",
          completedAt: "2026-11-30T12:15:00.000Z",
          durationMinutes: 15,
        },
      })
    );
  });

  // 2. Duracion: segundos exactos y minutos redondeados con minimo 1
  it.each([
    ["2026-11-30T12:00:20.000Z", 20, 1], // menos de un minuto: se muestra 1
    ["2026-11-30T12:01:29.000Z", 89, 1], // 1,48 min -> 1
    ["2026-11-30T12:01:30.000Z", 90, 2], // 1,5 min -> 2
  ])("con fin a las %s: durationSeconds=%i y durationMinutes=%i", async (fin, segundos, minutos) => {
    setNow(fin);

    const resultado = await service.completeTrip(tripId, { distanceKm: 1 }, authDriver, correlationId);

    expect(resultado.durationSeconds).toBe(segundos);
    expect(resultado.durationMinutes).toBe(minutos);
  });

  // 3. El punto final es opcional: si no viene, no aparece en el closure
  it("sin punto final, el closure solo lleva distanceKm y durationSeconds", async () => {
    await service.completeTrip(tripId, { distanceKm: 3.2 }, authDriver, correlationId);

    const evento = mockPublisher.publish.mock.calls[0][0];
    expect(evento.payload.closure).toEqual({ distanceKm: 3.2, durationSeconds: 900 });
  });

  // 4. Seguridad de roles (403)
  it.each<[string, AuthContext]>([
    ["el cliente del viaje", { sub: clientId, role: "CLIENT" }],
    ["un operador", { sub: "op-1", role: "OPERATOR" }],
    ["un servicio (SYSTEM)", { sub: "sys-1", role: "SYSTEM" }],
    ["otro conductor", { sub: otherDriverId, role: "DRIVER" }],
  ])("rechaza con 403 FORBIDDEN si finaliza %s", async (_quien, auth) => {
    await expect(
      service.completeTrip(tripId, { distanceKm: 6.4 }, auth, correlationId)
    ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
    expect(mockTripRepo.transitionStateAtomic).not.toHaveBeenCalled();
    expect(mockPublisher.publish).not.toHaveBeenCalled();
  });

  // 5. Viaje inexistente (404)
  it("rechaza con 404 TRIP_NOT_FOUND si el viaje no existe", async () => {
    mockTripRepo.findById.mockResolvedValue(null);

    await expect(
      service.completeTrip(tripId, { distanceKm: 6.4 }, authDriver, correlationId)
    ).rejects.toMatchObject({ statusCode: 404, code: "TRIP_NOT_FOUND" });
  });

  // 6. Solo desde IN_PROGRESS (409)
  it.each(["PENDING_ARRIVAL", "DRIVER_ARRIVED", "COMPLETED", "CANCELLED"])(
    "rechaza con 409 INVALID_STATE_TRANSITION si el viaje esta en %s",
    async (estado) => {
      baseTrip.state = estado;

      await expect(
        service.completeTrip(tripId, { distanceKm: 6.4 }, authDriver, correlationId)
      ).rejects.toMatchObject({ statusCode: 409, code: "INVALID_STATE_TRANSITION" });
      expect(mockTripRepo.transitionStateAtomic).not.toHaveBeenCalled();
      expect(mockPublisher.publish).not.toHaveBeenCalled();
    }
  );

  // 7. Sin hora de inicio no se puede calcular la duracion (409)
  it("rechaza con 409 si el viaje en curso no tiene startedAt registrado", async () => {
    baseTrip.startedAt = null;

    await expect(
      service.completeTrip(tripId, { distanceKm: 6.4 }, authDriver, correlationId)
    ).rejects.toMatchObject({ statusCode: 409, code: "INVALID_STATE_TRANSITION" });
  });

  // 8. Concurrencia optimista: If-Match (412)
  it("rechaza con 412 PRECONDITION_FAILED si el If-Match no coincide con la version", async () => {
    await expect(
      service.completeTrip(tripId, { distanceKm: 6.4 }, authDriver, correlationId, 99)
    ).rejects.toMatchObject({ statusCode: 412, code: "PRECONDITION_FAILED" });
  });

  // 9. Doble finalizacion: otro pedido gano (409) y no se publica otro evento
  it("rechaza con 409 CONCURRENCY_CONFLICT si otro pedido ya finalizo el viaje, sin publicar evento", async () => {
    mockTripRepo.transitionStateAtomic.mockResolvedValue(null);

    await expect(
      service.completeTrip(tripId, { distanceKm: 6.4 }, authDriver, correlationId, 3)
    ).rejects.toMatchObject({ statusCode: 409, code: "CONCURRENCY_CONFLICT" });
    expect(mockPublisher.publish).not.toHaveBeenCalled();
  });
});
