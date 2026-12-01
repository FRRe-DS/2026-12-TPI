import crypto from "node:crypto";
import type { TripState as PrismaTripState } from "../../generated/prisma/client.js";
import type { AuthContext } from "../middlewares/auth.middleware.js";
import { ApiError } from "../middlewares/error.middleware.js";
import type { TripRepository, CreateTripRepoInput } from "../repositories/trip.repository.js";
import { toTripSummary } from "../mappers/trip.mapper.js";
import { assertIfMatch } from "../middlewares/preconditions.js";
import {
  buildTripCompletedPayload,
  buildTripCreatedPayload,
  createDomainEvent,
  type EventPublisherService,
} from "./event-publisher.service.js";
import {
  TripStateMachine,
  TripState,
  ActorRole,
  InvalidStateTransitionError,
  UnauthorizedRoleTransitionError,
} from "../domain/trip-state-machine.js";
import { m8QrValidator, type M8QrValidatorService } from "./m8-qr-validator.service.js";
import { measureOperation, withSpan } from "../telemetria/metricas.js";
import {
  checkCancellationReason,
  requiresRedispatch,
  type CancellationReasonValue,
} from "../domain/cancellation-rules.js";
import { estimateTripDistanceKm } from "../domain/distance.js";

/** Minutos desde el arribo para aceptar CLIENT_NO_SHOW (configurable por entorno, RNF-06). */
const parsedNoShowMinutes = Number(process.env.CLIENT_NO_SHOW_MINUTES ?? 5);
const CLIENT_NO_SHOW_MINUTES =
  Number.isFinite(parsedNoShowMinutes) && parsedNoShowMinutes >= 0 ? parsedNoShowMinutes : 5;

/** Rol de Keycloak de M5 (Despacho), único módulo autorizado a crear viajes (POST /trips, RF-1.4). */
const CREATE_TRIP_SERVICE_ROLES = new Set(["solicitud-be"]);

/** Roles de Keycloak autorizados a consultar el listado paginado de viajes (GET /trips, RF-2.4 / RF-4.7). */
const LIST_TRIPS_CLIENT_SERVICE_ROLES = new Set(["clientes-be"]);
const LIST_TRIPS_DRIVER_SERVICE_ROLES = new Set(["ubicacion-be"]);

/** Rol de Keycloak autorizado a consultar un viaje puntual por ID (GET /trips/{id}, RF-6.2). */
const VIEW_TRIP_SERVICE_ROLES = new Set(["clientes-be"]);

/**
 * Evalúa si un actor de servicio (`SYSTEM`) posee alguno de los roles `*-be` permitidos.
 * Regla default-deny: un token real sin `serviceRole` autorizado se rechaza; solo se permite
 * sin `serviceRole` cuando `auth.isDemo === true` (atajos de desarrollo con `ENABLE_DEMO_AUTH=true`).
 */
function hasAllowedServiceRole(auth: AuthContext, allowedRoles: Set<string>): boolean {
  if (auth.role !== "SYSTEM") return false;
  if (auth.isDemo === true) return true;
  const roles = auth.serviceRoles ?? (auth.serviceRole ? [auth.serviceRole] : []);
  return roles.some((r) => allowedRoles.has(r));
}

/**
 * CAPA DE LÓGICA DE NEGOCIO (Service Layer)
 * Implementa las reglas de dominio de M6:
 * - Máquina de estados (RF-6.1 delegada a TripStateMachine)
 * - Control de acceso basado en roles y propiedad del viaje (RF-6.2 a RF-6.8)
 * - Idempotencia por `requestId` (RNF-08 / RNF-09)
 * - Validación de QR de un solo uso contra M8 (RF-6.4 / RNF-13)
 * - Emisión de eventos asíncronos (RNF-03 / RNF-10)
 */
export class TripService {
  constructor(
    private readonly tripRepository: TripRepository,
    private readonly publisher: EventPublisherService,
    private readonly qrValidator: M8QrValidatorService = m8QrValidator
  ) {}

  /**
   * Valida una transición de estado y rol utilizando la máquina de estados de dominio (RF-6.1).
   * Mapea las excepciones de dominio a errores HTTP estándar (ApiError).
   */
  private validateStateTransition(
    currentState: TripState | PrismaTripState | string,
    targetState: TripState,
    role: ActorRole | string
  ): void {
    try {
      TripStateMachine.validate({
        currentState: currentState as TripState,
        targetState,
        role: role as ActorRole,
      });
    } catch (err) {
      if (err instanceof UnauthorizedRoleTransitionError) {
        throw new ApiError(403, "FORBIDDEN", err.message);
      }
      if (err instanceof InvalidStateTransitionError) {
        throw new ApiError(409, "INVALID_STATE_TRANSITION", err.message, {
        currentState: String(currentState),
        });
      }
      throw err;
    }
  }

  /** CLIENT y DRIVER solo ven su propio viaje; OPERATOR ve todos; SYSTEM solo con `clientes-be`. */
  private canViewTrip(trip: { clientId: string; driverId: string }, auth: AuthContext): boolean {
    if (auth.role === "OPERATOR") return true;
    if (auth.role === "SYSTEM") return this.canSystemViewTrip(auth);
    return (
      (auth.role === "CLIENT" && auth.sub === trip.clientId) ||
      (auth.role === "DRIVER" && auth.sub === trip.driverId)
    );
  }

  /**
   * Un módulo solo puede consultar un viaje puntual si tiene el rol `clientes-be` (M2).
   * El atajo de demo (`isDemo`) se conserva para el panel y las pruebas de desarrollo.
   */
  private canSystemViewTrip(auth: AuthContext): boolean {
    if (auth.isDemo === true) return true;
    const roles = auth.serviceRoles ?? (auth.serviceRole ? [auth.serviceRole] : []);
    return roles.some((role) => VIEW_TRIP_SERVICE_ROLES.has(role));
  }

  /**
   * RF-6.1 / RNF-08 / RNF-09: Crear nuevo viaje desde M5 con garantía de idempotencia.
   */
  async createTrip(input: CreateTripRepoInput, auth: AuthContext, correlationId: string) {
    return measureOperation("CREATE", async () => {
    if (!hasAllowedServiceRole(auth, CREATE_TRIP_SERVICE_ROLES)) {
      throw new ApiError(
        403,
        "FORBIDDEN",
        "Solo el rol SYSTEM del módulo de despacho M5 (solicitud-be) está autorizado para crear viajes."
      );
    }

    const existing = await this.tripRepository.findByRequestId(input.requestId);
    if (existing) {
      const isSamePayload =
        existing.clientId === input.clientId &&
        existing.driverId === input.driverId &&
        existing.vehicleId === input.vehicleId &&
        existing.vehicleType === input.vehicleType &&
        existing.reservationId === (input.reservationId ?? null) &&
        existing.originAddress === (input.originAddress ?? null) &&
        existing.destinationAddress === (input.destinationAddress ?? null) &&
        existing.originLatitude === input.originLatitude &&
        existing.originLongitude === input.originLongitude &&
        existing.destinationLatitude === input.destinationLatitude &&
        existing.destinationLongitude === input.destinationLongitude;

      if (isSamePayload) {
        return { statusCode: 200 as const, trip: existing };
      }

      throw new ApiError(
        409,
        "REQUEST_ID_CONFLICT",
        "El requestId ya existe pero con datos distintos a los del pedido original."
      );
    }

    // El id se elige antes de guardar: el evento ya lo lleva y se guarda en la misma transacción.
    const tripId = crypto.randomUUID();
    const event = createDomainEvent(
      "TripCreated",
      tripId,
      buildTripCreatedPayload({
        ...input,
        reservationId: input.reservationId ?? null,
        originAddress: input.originAddress ?? null,
        destinationAddress: input.destinationAddress ?? null,
      }),
      correlationId
    );

    const created = await this.tripRepository.createTripWithInitialEvent(
      { ...input, id: tripId },
      auth.sub,
      event
    );

    this.publisher.publish(event);

    return { statusCode: 201 as const, trip: created };
    });
  }

  /**
   * RF-2.4 / RF-4.7: Listar viajes resumidos y paginados (`TripSummaryPage`).
   * CLIENT y DRIVER solo ven lo suyo: su propio filtro se ignora y se usa el id del token.
   */
  async listTrips(
    query: {
      clientId?: string;
      driverId?: string;
      states?: PrismaTripState[];
      from?: Date;
      to?: Date;
      page: number;
      pageSize: number;
    },
    auth: AuthContext
  ) {
    // Un servicio no puede listar los viajes de todos los clientes.
    if (auth.role === "SYSTEM" && !query.clientId && !query.driverId) {
      throw new ApiError(
        400,
        "VALIDATION",
        "Un servicio debe indicar clientId o driverId para listar viajes.",
        { errors: [{ field: "clientId", message: "se requiere clientId o driverId" }] }
      );
    }

    // Restricción de permisos por módulo con regla default-deny (RF-1.4):
    // - M2 (clientes-be): solo puede listar historial por clientId (RF-2.4).
    // - M4 (ubicacion-be): solo puede listar historial por driverId (RF-4.7).
    // - Un token real de SYSTEM sin rol *-be autorizado (ej. solo SERVICIO o viajes-be) recibe 403.
    if (auth.role === "SYSTEM" && !auth.isDemo) {
      const canListByClient = hasAllowedServiceRole(auth, LIST_TRIPS_CLIENT_SERVICE_ROLES);
      const canListByDriver = hasAllowedServiceRole(auth, LIST_TRIPS_DRIVER_SERVICE_ROLES);

      if (!canListByClient && !canListByDriver) {
        throw new ApiError(
          403,
          "FORBIDDEN",
          `El módulo ${auth.serviceRole ?? "sin rol -be"} no está autorizado para listar el historial de viajes.`
        );
      }
      if (canListByClient && !canListByDriver && query.driverId) {
        throw new ApiError(
          403,
          "FORBIDDEN",
          "El módulo M2 (clientes-be) solo está autorizado a listar viajes filtrando por clientId."
        );
      }
      if (canListByDriver && !canListByClient && query.clientId) {
        throw new ApiError(
          403,
          "FORBIDDEN",
          "El módulo M4 (ubicacion-be) solo está autorizado a listar viajes filtrando por driverId."
        );
      }
    }

    const clientId = auth.role === "CLIENT" ? auth.sub : query.clientId;
    const driverId = auth.role === "DRIVER" ? auth.sub : query.driverId;

    const result = await this.tripRepository.findSummariesPaginated({
      clientId,
      driverId,
      states: query.states,
      from: query.from,
      to: query.to,
      page: query.page,
      pageSize: query.pageSize,
    });

    return { ...result, items: result.items.map(toTripSummary) };
  }

  /**
   * RF-6.2: Consultar estado actual y resumen de un viaje.
   * A un cliente o conductor ajeno se le responde 404, para no revelar que el viaje existe.
   */
  async getTripById(tripId: string, auth: AuthContext) {
    const trip = await this.tripRepository.findById(tripId);
    if (!trip) {
      throw new ApiError(404, "TRIP_NOT_FOUND", `No se encontró el viaje con ID ${tripId}.`);
    }
    if (!this.canViewTrip(trip, auth)) {
      if (auth.role === "SYSTEM") {
        throw new ApiError(
          403,
          "FORBIDDEN",
          `El módulo ${auth.serviceRole ?? "sin rol -be"} no está autorizado a consultar un viaje por ID.`
        );
      }
      throw new ApiError(404, "TRIP_NOT_FOUND", `No se encontró el viaje con ID ${tripId}.`);
    }
    return trip;
  }

  /**
   * RF-6.3: Indicar arribo del conductor al punto de retiro (`PENDING_ARRIVAL` -> `DRIVER_ARRIVED`).
   * Delega la validación de transición de estado en TripStateMachine.validate(...) (RF-6.1).
   */
  async markDriverArrived(tripId: string, auth: AuthContext, correlationId: string, ifMatch?: number) {
    return measureOperation("REGISTER_ARRIVAL", async () => {
    const trip = await this.tripRepository.findById(tripId);
    if (!trip) {
      throw new ApiError(404, "TRIP_NOT_FOUND", `No se encontró el viaje con ID ${tripId}.`);
    }

    if (auth.role !== "DRIVER" || auth.sub !== trip.driverId) {
      throw new ApiError(
        403,
        "FORBIDDEN",
        "Solo el conductor asignado al viaje (DRIVER) puede registrar el arribo."
      );
    }

    assertIfMatch(trip.version, ifMatch);

    // Validación formal mediante la máquina de estados de dominio (RF-6.1)
    this.validateStateTransition(trip.state, TripState.DRIVER_ARRIVED, auth.role);

    const event = createDomainEvent(
      "DriverArrived",
      tripId,
      { clientId: trip.clientId, driverId: trip.driverId },
      correlationId
    );

    const updated = await this.tripRepository.transitionStateAtomic({
      tripId,
      expectedFromState: trip.state,
      targetState: "DRIVER_ARRIVED",
      action: "REGISTER_ARRIVAL",
      actorId: auth.sub,
      actorRole: "DRIVER",
      domainEvent: event,
    });

    if (!updated) {
      throw new ApiError(409, "CONCURRENCY_CONFLICT", "El estado del viaje cambió concurrentemente.");
    }

    this.publisher.publish(event);

    return updated;
    });
  }

  /**
   * RF-6.4: Iniciar viaje validando código QR / token de un solo uso con M8 (`DRIVER_ARRIVED` -> `IN_PROGRESS`).
   * Delega la validación de transición de estado en TripStateMachine.validate(...) (RF-6.1).
   */
  async startTrip(
    tripId: string,
    verificationToken: string,
    auth: AuthContext,
    correlationId: string,
    ifMatch?: number
  ) {
    return measureOperation("START", async () => {
    const trip = await this.tripRepository.findById(tripId);
    if (!trip) {
      throw new ApiError(404, "TRIP_NOT_FOUND", `No se encontró el viaje con ID ${tripId}.`);
    }

    if (auth.role !== "DRIVER" || auth.sub !== trip.driverId) {
      throw new ApiError(
        403,
        "FORBIDDEN",
        "Solo el conductor asignado al viaje (DRIVER) puede iniciar el viaje."
      );
    }

    assertIfMatch(trip.version, ifMatch);

    // Validación formal mediante la máquina de estados de dominio (RF-6.1)
    this.validateStateTransition(trip.state, TripState.IN_PROGRESS, auth.role);

    // Validación contra M8 (RF-6.4 / RNF-13 / RNF-09)
    const validation = await withSpan("m8.qr.verify", () =>
      this.qrValidator.validate(verificationToken, tripId, correlationId)
    );
    if (!validation.valid) {
      if (validation.code === "DEPENDENCY_UNAVAILABLE") {
        throw new ApiError(
          503,
          "DEPENDENCY_UNAVAILABLE",
          validation.message || "Servicio de validación (M8) no disponible o timeout excedido (RNF-13).",
          { headers: { "Retry-After": String(validation.retryAfterSeconds || 5) } }
        );
      }
      throw new ApiError(
        422,
        "INVALID_VERIFICATION_CODE",
        validation.message || "El código QR / token de verificación es inválido, ya fue usado o expiró."
      );
    }

    const event = createDomainEvent(
      "TripStarted",
      tripId,
      { clientId: trip.clientId, driverId: trip.driverId },
      correlationId
    );

    const updated = await this.tripRepository.transitionStateAtomic({
      tripId,
      expectedFromState: trip.state,
      targetState: "IN_PROGRESS",
      action: "START",
      actorId: auth.sub,
      actorRole: "DRIVER",
      metadata: { qrVerifiedWithM8: true, tokenPrefix: verificationToken.slice(0, 10) },
      domainEvent: event,
    });

    if (!updated) {
      throw new ApiError(409, "CONCURRENCY_CONFLICT", "El estado del viaje cambió concurrentemente.");
    }

    this.publisher.publish(event);

    return updated;
    });
  }

  /**
   * RF-6.5 / RNF-08: Finalizar el viaje registrando métricas de distancia y duración (`IN_PROGRESS` -> `COMPLETED`).
   * Delega la validación de transición de estado en TripStateMachine.validate(...) (RF-6.1).
   */
    async completeTrip(
    tripId: string,
    metrics: { distanceKm?: number; finalLatitude?: number; finalLongitude?: number },
    auth: AuthContext,
    correlationId: string,
    ifMatch?: number
  ) {
    return measureOperation("COMPLETE", async () => {
    const trip = await this.tripRepository.findById(tripId);
    if (!trip) {
      throw new ApiError(404, "TRIP_NOT_FOUND", `No se encontró el viaje con ID ${tripId}.`);
    }

    if (auth.role !== "DRIVER" || auth.sub !== trip.driverId) {
      throw new ApiError(
        403,
        "FORBIDDEN",
        "Solo el conductor asignado al viaje (DRIVER) puede finalizar el viaje."
      );
    }

    assertIfMatch(trip.version, ifMatch);

    this.validateStateTransition(trip.state, TripState.COMPLETED, auth.role);

    if (!trip.startedAt) {
      throw new ApiError(
        409,
        "INVALID_STATE_TRANSITION",
        "El viaje no tiene hora de inicio registrada; no se puede calcular la duración."
      );
    }

    const completedAt = new Date();
    const durationSeconds = Math.max(
      0,
      Math.round((completedAt.getTime() - trip.startedAt.getTime()) / 1000)
    );
    const durationMinutes = Math.max(1, Math.round(durationSeconds / 60));

    // Si el conductor no informa la distancia, M6 la estima: linea recta desde el origen hasta
    // el punto final (o el destino si no vino el punto final completo) x factor de desvio.
    const distanceSource = metrics.distanceKm !== undefined ? "REPORTED" : "ESTIMATED";
    const distanceKm =
      metrics.distanceKm ??
      estimateTripDistanceKm(
        { latitude: trip.originLatitude, longitude: trip.originLongitude },
        metrics.finalLatitude !== undefined && metrics.finalLongitude !== undefined
          ? { latitude: metrics.finalLatitude, longitude: metrics.finalLongitude }
          : { latitude: trip.destinationLatitude, longitude: trip.destinationLongitude }
      );

    const event = createDomainEvent(
      "TripCompleted",
      tripId,
      buildTripCompletedPayload({
        trip,
        startedAt: trip.startedAt,
        completedAt,
        distanceKm,
        durationSeconds,
        durationMinutes,
        finalLatitude: metrics.finalLatitude,
        finalLongitude: metrics.finalLongitude,
      }),
      correlationId
    );

    const updated = await this.tripRepository.transitionStateAtomic({
      tripId,
      expectedFromState: trip.state,
      targetState: "COMPLETED",
      action: "COMPLETE",
      actorId: auth.sub,
      actorRole: "DRIVER",
      distanceKm,
      durationSeconds,
      durationMinutes,
      completedAt,
      ...(metrics.finalLatitude !== undefined ? { finalLatitude: metrics.finalLatitude } : {}),
      ...(metrics.finalLongitude !== undefined ? { finalLongitude: metrics.finalLongitude } : {}),
      metadata: { distanceKm, distanceSource, durationSeconds, durationMinutes },
      domainEvent: event,
    });

    if (!updated) {
      throw new ApiError(
        409,
        "CONCURRENCY_CONFLICT",
        "El viaje ya fue finalizado concurrentemente (RNF-08)."
      );
    }

    this.publisher.publish(event);

    return updated;
    });
  }

  /**
  * RF-6.6 y RF-6.7: cancelar un viaje. Cliente y conductor, antes de iniciar; el operador, en cualquier
  * estado no terminal. El estado destino es siempre CANCELLED; quién canceló, el motivo y si hay que
  * re-despachar quedan guardados en el viaje y en el historial (RF-6.8).
  */
  async cancelTrip(
    tripId: string,
    input: { reason: CancellationReasonValue; detail?: string },
    auth: AuthContext,
    correlationId: string,
    ifMatch?: number
  ) {
    return measureOperation("CANCEL", async () => {
    const trip = await this.tripRepository.findById(tripId);
    if (!trip) {
      throw new ApiError(404, "TRIP_NOT_FOUND", `No se encontró el viaje con ID ${tripId}.`);
    }

    const isClientOwner = auth.role === "CLIENT" && auth.sub === trip.clientId;
    const isDriverOwner = auth.role === "DRIVER" && auth.sub === trip.driverId;
    const isOperator = auth.role === "OPERATOR";

    if (!isClientOwner && !isDriverOwner && !isOperator) {
      throw new ApiError(
        403,
        "FORBIDDEN",
        "Solo el cliente titular del viaje, el conductor asignado o un operador pueden cancelarlo."
      );
    }

    assertIfMatch(trip.version, ifMatch);

    const cancelledBy = isOperator ? "OPERATOR" : isClientOwner ? "CLIENT" : "DRIVER";

    // 1) ¿El rol puede cancelar desde este estado? (máquina de estados, RF-6.1)
    this.validateStateTransition(trip.state, TripState.CANCELLED, auth.role);

    // 2) ¿El motivo corresponde al rol y a este momento?
    const problem = checkCancellationReason(
      cancelledBy,
      input.reason,
      trip.arrivedAt,
      new Date(),
      CLIENT_NO_SHOW_MINUTES
    );
    if (problem) {
      throw new ApiError(422, "REASON_NOT_ALLOWED", problem);
    }

    const redispatch = requiresRedispatch(cancelledBy, input.reason);
    const previousState = trip.state;
    const secondsSinceCreation = Math.max(
      0,
      Math.floor((Date.now() - new Date(trip.createdAt).getTime()) / 1000)
    );

    const event = createDomainEvent(
      "TripCancelled",
      tripId,
      {
        requestId: trip.requestId,
        clientId: trip.clientId,
        driverId: trip.driverId,
        cancelledBy,
        reason: input.reason,
        ...(input.detail ? { detail: input.detail } : {}),
        previousState,
        requiresRedispatch: redispatch,
        secondsSinceCreation,
      },
      correlationId
    );

    const updated = await this.tripRepository.transitionStateAtomic({
      tripId,
      expectedFromState: previousState,
      targetState: "CANCELLED",
      action: "CANCEL",
      actorId: auth.sub,
      actorRole: cancelledBy,
      cancelledBy,
      reason: input.reason,
      cancellationReason: input.reason,
      cancellationDetail: input.detail,
      cancelledFromState: previousState,
      requiresRedispatch: redispatch,
      metadata: {
        previousState,
        secondsSinceCreation,
        cancelledBy,
        requiresRedispatch: redispatch,
        ...(input.detail ? { detail: input.detail } : {}),
      },
      domainEvent: event,
    });

    if (!updated) {
      throw new ApiError(409, "CONCURRENCY_CONFLICT", "El estado del viaje cambió concurrentemente.");
    }

    this.publisher.publish(event);

    return updated;
    });
  }

  /**
  * RF-6.8: Consultar el historial inmutable de transiciones del viaje.
  * SYSTEM no tiene acceso (403); un cliente o conductor ajeno recibe 404.
  */
  async getTripHistory(tripId: string, auth: AuthContext) {
    if (auth.role === "SYSTEM") {
      throw new ApiError(403, "FORBIDDEN", "SYSTEM no puede consultar el historial de un viaje.");
    }

    const trip = await this.tripRepository.findById(tripId);
    if (!trip || !this.canViewTrip(trip, auth)) {
      throw new ApiError(404, "TRIP_NOT_FOUND", `No se encontró el viaje con ID ${tripId}.`);
    }

    return this.tripRepository.findEventHistoryByTripId(tripId);
  }
}
