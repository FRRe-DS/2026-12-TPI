import { describe, it, expect } from "vitest";
import {
  haversineKm,
  estimateTripDistanceKm,
  DETOUR_FACTOR,
  MIN_DISTANCE_KM,
} from "../src/domain/distance.js";

/**
 * RF-6.5: Estimacion de la distancia cuando el conductor no la informa (Unitario - dominio)
 *
 * - Linea recta (Haversine) entre dos puntos
 * - Estimacion = linea recta x 1.3, redondeada a 1 decimal y con minimo 0.1 km
 */
describe("RF-6.5: Estimacion de distancia (dominio)", () => {
  it("un grado de latitud sobre el mismo meridiano mide unos 111.19 km", () => {
    expect(haversineKm({ latitude: 0, longitude: 0 }, { latitude: 1, longitude: 0 })).toBeCloseTo(
      111.19,
      2
    );
  });

  it("la distancia es simetrica y vale 0 entre un punto y si mismo", () => {
    const a = { latitude: -27.4514, longitude: -58.9792 };
    const b = { latitude: -27.46, longitude: -58.98 };

    expect(haversineKm(a, b)).toBeCloseTo(haversineKm(b, a), 10);
    expect(haversineKm(a, a)).toBe(0);
  });

  it("aplica el factor de desvio 1.3 y redondea a un decimal", () => {
    expect(DETOUR_FACTOR).toBe(1.3);
    // 111.19 km x 1.3 = 144.55 -> 144.6
    expect(
      estimateTripDistanceKm({ latitude: 0, longitude: 0 }, { latitude: 1, longitude: 0 })
    ).toBe(144.6);
  });

  it("nunca devuelve menos del minimo del contrato (0.1 km)", () => {
    const punto = { latitude: -27.4514, longitude: -58.9792 };

    expect(estimateTripDistanceKm(punto, punto)).toBe(MIN_DISTANCE_KM);
    expect(
      estimateTripDistanceKm(punto, { latitude: -27.4514, longitude: -58.97925 })
    ).toBe(MIN_DISTANCE_KM);
  });
});
