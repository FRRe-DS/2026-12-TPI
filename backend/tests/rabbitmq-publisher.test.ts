import { EventEmitter } from "node:events";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import amqp from "amqplib";
import { RabbitMqPublisher } from "../src/services/rabbitmq-publisher.service.js";
import { createDomainEvent } from "../src/services/event-publisher.service.js";

// Se reemplaza la librería para simular fallas que con un broker real no se pueden provocar a pedido.
vi.mock("amqplib", () => ({ default: { connect: vi.fn() } }));

const config = { url: "amqp://localhost", exchange: "m6.events.test" };
const event = createDomainEvent("DriverArrived", "11111111-1111-4111-8111-111111111111", {
  clientId: "22222222-2222-4222-8222-222222222222",
  driverId: "33333333-3333-4333-8333-333333333333",
});

/** Conexión y canal falsos, con lo mínimo que usa el publicador. */
function fakeBroker(publish: () => void = () => {}) {
  const channel = Object.assign(new EventEmitter(), {
    assertExchange: vi.fn().mockResolvedValue({}),
    checkExchange: vi.fn().mockResolvedValue({}),
    publish: vi.fn(publish),
  });
  const connection = Object.assign(new EventEmitter(), {
    createConfirmChannel: vi.fn().mockResolvedValue(channel),
    close: vi.fn().mockResolvedValue(undefined),
  });
  return { channel, connection };
}

describe("Publicador de RabbitMQ (unitario)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(amqp.connect).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("si publish() falla en el momento, no queda un temporizador que cierre la conexion despues", async () => {
    const broker = fakeBroker(() => {
      throw new Error("Channel closed");
    });
    vi.mocked(amqp.connect).mockResolvedValue(broker.connection as any);
    const publisher = new RabbitMqPublisher(config, 5000);

    await expect(publisher.publish("trip.arrived", event)).rejects.toThrow("Channel closed");

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(broker.connection.close).not.toHaveBeenCalled();
  });

  it("el cierre demorado de un canal viejo no cierra la conexion nueva", async () => {
    const old = fakeBroker();
    const current = fakeBroker();
    vi.mocked(amqp.connect)
      .mockResolvedValueOnce(old.connection as any)
      .mockResolvedValueOnce(current.connection as any);
    const publisher = new RabbitMqPublisher(config);
    await publisher.checkConnection();
    await publisher.close();
    await publisher.checkConnection();

    old.channel.emit("close");

    expect(current.connection.close).not.toHaveBeenCalled();
  });

  it("si se cierra el canal en uso, tambien cierra su conexion", async () => {
    const broker = fakeBroker();
    vi.mocked(amqp.connect).mockResolvedValue(broker.connection as any);
    const publisher = new RabbitMqPublisher(config);
    await publisher.checkConnection();

    broker.channel.emit("close");

    expect(broker.connection.close).toHaveBeenCalledTimes(1);
  });
});