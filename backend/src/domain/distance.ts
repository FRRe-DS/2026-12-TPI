/**
 * Estimacion de la distancia del viaje (RF-6.5).
 * Logica pura, sin base de datos ni HTTP, para poder probarla con tests unitarios.
 *
 * Se usa solo cuando el conductor no informa `distanceKm` al finalizar: como el TPI no tiene
 * GPS que registre el recorrido, M6 aproxima la distancia con la linea recta entre el origen
 * del viaje y el punto final, multiplicada por un factor de desvio.
 */

export interface GeoPoint {
  latitude: number;
  longitude: number;
}

/** Radio medio de la Tierra en km. */
const EARTH_RADIUS_KM = 6371;

/** En ciudad, el recorrido por calles suele ser entre 1.2 y 1.4 veces la linea recta. */
export const DETOUR_FACTOR = 1.3;

/** Minimo que acepta el contrato para `distanceKm`. */
export const MIN_DISTANCE_KM = 0.1;

const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

/** Distancia en linea recta (formula de Haversine) entre dos puntos, en km. */
export function haversineKm(a: GeoPoint, b: GeoPoint): number {
  const dLat = toRadians(b.latitude - a.latitude);
  const dLon = toRadians(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(a.latitude)) * Math.cos(toRadians(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Distancia estimada del viaje: linea recta x DETOUR_FACTOR, redondeada a 1 decimal
 * y con un minimo de MIN_DISTANCE_KM.
 */
export function estimateTripDistanceKm(origin: GeoPoint, end: GeoPoint): number {
  const estimated = Math.round(haversineKm(origin, end) * DETOUR_FACTOR * 10) / 10;
  return Math.max(MIN_DISTANCE_KM, estimated);
}
