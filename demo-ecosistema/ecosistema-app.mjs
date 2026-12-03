// App en vivo del Ecosistema M6 (G12) <-> RabbitMQ <-> M7 (G6) <-> M8 (G10) + Mailpit
// - Se suscribe como consumidor real al exchange topic `m6.events` en RabbitMQ.
// - Reenvia cada hito real de M6 (trip.created / arrived / started / completed / cancelled) a M8 (/api/v1/eventos),
//   tomando el monto real calculado por M7 (/api/v1/pagos) cuando el viaje finaliza.
// - Sirve una app web visual en http://localhost:4000/ con SSE en tiempo real.
// - Configuracion por entorno o automaticamente desde `backend/.env` (RNF-06 / RNF-19: sin secretos hardcodeados).

import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";
import { createRequire } from "node:module";

function loadBackendEnv() {
  const envUrl = new URL("../backend/.env", import.meta.url);
  if (!fs.existsSync(envUrl)) return;
  const lines = fs.readFileSync(envUrl, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

loadBackendEnv();

const require = createRequire(new URL("../backend/package.json", import.meta.url));
const amqp = require("amqplib");

const PORT = Number(process.env.ECOSISTEMA_PORT || 4000);
const RABBITMQ_URL = process.env.RABBITMQ_URL?.trim();
const EXCHANGE = process.env.RABBITMQ_EXCHANGE?.trim() || "m6.events";
const QUEUE_NAME = "demo.ecosistema.m6_to_m8";

const M6_URL = (process.env.M6_API_URL || "http://localhost:3006").replace(/\/$/, "");
const M7_URL = (process.env.M7_API_URL || "http://localhost:8001").replace(/\/$/, "");
const M8_URL = (process.env.M8_API_URL || "http://localhost:3008").replace(/\/$/, "");
const MAILPIT_URL = (process.env.MAILPIT_URL || "http://localhost:8025").replace(/\/$/, "");
const RABBITMQ_UI_URL = (process.env.RABBITMQ_UI_URL || "http://localhost:15672").replace(/\/$/, "");
const M8_DASHBOARD_URL = (process.env.M8_DASHBOARD_URL || "http://localhost:5173").replace(/\/$/, "");
const M8_SERVICE_TOKEN = process.env.M8_SERVICE_TOKEN?.trim() || "";
const DEMO_FALLBACK_MONTO = Number(process.env.DEMO_FALLBACK_MONTO || 0);
const m8AuthHeaders = () =>
  M8_SERVICE_TOKEN ? { authorization: `Bearer ${M8_SERVICE_TOKEN}` } : {};

if (!RABBITMQ_URL) {
  console.error("[Ecosistema] Falta RABBITMQ_URL en el entorno o en backend/.env");
  process.exit(1);
}

const M6_TO_M8_TYPE = {
  "trip.created": { tipo: "VIAJE_ASIGNADO", titulo: "Conductor asignado a tu viaje", icono: "🚗" },
  "trip.arrived": { tipo: "VIAJE_ARRIBO_CONDUCTOR", titulo: "Tu conductor llegó al punto de encuentro", icono: "📍" },
  "trip.started": { tipo: "VIAJE_INICIADO", titulo: "Tu viaje ha comenzado", icono: "🏁" },
  "trip.completed": { tipo: "VIAJE_FINALIZADO", titulo: "¡Viaje finalizado! Comprobante PDF disponible", icono: "🧾" },
  "trip.cancelled": { tipo: "VIAJE_CANCELADO", titulo: "Viaje cancelado", icono: "🚫" },
};

const sseClients = new Set();
const liveEvents = [];
let amqpConnected = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function broadcast(eventName, data) {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

async function fetchJsonSafe(url, opts = {}) {
  const timeoutMs = opts.timeoutMs || 5000;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), ...opts });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { ok: res.ok, status: res.status, data: json };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || String(err), data: null };
  }
}

let m8Queue = Promise.resolve();
function enqueueM8(fn) {
  const next = m8Queue.then(fn, fn);
  m8Queue = next.catch(() => {});
  return next;
}

async function getTripFromM6(tripId) {
  const r = await fetchJsonSafe(`${M6_URL}/api/v1/trips/${tripId}`, {
    headers: { authorization: "Bearer OPERATOR:op-ecosistema" },
  });
  return r.ok ? r.data : null;
}

async function findM7PaymentForTrip(tripId) {
  for (let i = 0; i < 8; i++) {
    const r = await fetchJsonSafe(
      `${M7_URL}/api/v1/pagos?viaje_id=${encodeURIComponent(tripId)}&size=20`
    );
    // Sin token, M7 responde 401. No tiene sentido seguir reintentando.
    if (r.status === 401 || r.status === 403) return null;
    const found = r.data?.items?.find((p) => p.viaje_id === tripId);
    if (found) return found;
    await sleep(500);
  }
  return null;
}

async function forwardEventToM8(routingKey, envelope) {
  const map = M6_TO_M8_TYPE[routingKey];
  if (!map) return { ok: false, status: 0, skipped: true };

  const tripId = envelope.tripId || envelope.payload?.tripId;
  const clientId = envelope.payload?.clientId || "c1111111-1111-4111-8111-111111111111";

  const [tripData, m7Payment] = await Promise.all([
    tripId ? getTripFromM6(tripId) : null,
    routingKey === "trip.completed" || routingKey === "trip.cancelled"
      ? findM7PaymentForTrip(tripId)
      : null,
  ]);

  const montoM7 = Number(m7Payment?.monto);
  const tieneMontoM7 = Number.isFinite(montoM7) && montoM7 > 0;
  // No inventar un importe si M7 no respondió. El fallback es opcional y
  // explícito para no mostrar datos falsos en la demo.
  const monto = tieneMontoM7
    ? montoM7
    : routingKey === "trip.completed" && DEMO_FALLBACK_MONTO > 0
      ? DEMO_FALLBACK_MONTO
      : undefined;
  const montoDemo = monto !== undefined && !tieneMontoM7;

  const body = {
    eventoId: envelope.eventId || crypto.randomUUID(),
    tipo: map.tipo,
    origen: "M6",
    ocurridoEn: envelope.occurredAt || new Date().toISOString(),
    viajeId: tripId,
    destinatarios: [
      {
        usuarioId: clientId,
        rol: "CLIENTE",
        email: "pasajero.m6@movilidad.utn.edu.ar",
        canalesPreferidos: ["EMAIL"],
      },
    ],
    detalle: {
      origen: tripData?.origin?.address || envelope.payload?.originAddress || "UTN FRRe (French 414)",
      destino: tripData?.destination?.address || envelope.payload?.destinationAddress || "Plaza 25 de Mayo",
      tipoVehiculo: tripData?.vehicleType || envelope.payload?.vehicleType || "AUTO",
      motivo: envelope.payload?.reason || map.titulo,
      ...(monto !== undefined ? { importe: { monto, moneda: m7Payment?.moneda || "ARS" } } : {}),
    },
  };

  const headers = { "content-type": "application/json", ...m8AuthHeaders() };

  const m8Res = await enqueueM8(async () => {
    if (routingKey === "trip.arrived") await sleep(1800);
    return fetchJsonSafe(`${M8_URL}/api/v1/eventos`, {
      method: "POST",
      timeoutMs: 20000,
      headers,
      body: JSON.stringify(body),
    });
  });

  return { ...m8Res, m7Payment, tipoM8: map.tipo, monto, montoDemo };
}

async function startRabbitConsumer() {
  while (true) {
    try {
      const conn = await amqp.connect(RABBITMQ_URL);
      amqpConnected = true;
      broadcast("status", { rabbitmq: true });
      console.log(`[Bridge] Conectado a RabbitMQ (${EXCHANGE})`);

      conn.on("close", () => {
        amqpConnected = false;
        broadcast("status", { rabbitmq: false });
        console.warn("[Bridge] RabbitMQ desconectado, reintentando en 3s...");
      });
      conn.on("error", () => {});

      const ch = await conn.createChannel();
      await ch.assertExchange(EXCHANGE, "topic", { durable: true });
      await ch.assertQueue(QUEUE_NAME, { durable: true, autoDelete: false });
      for (const rk of Object.keys(M6_TO_M8_TYPE)) {
        await ch.bindQueue(QUEUE_NAME, EXCHANGE, rk);
      }

      await ch.consume(QUEUE_NAME, async (msg) => {
        if (!msg) return;
        const routingKey = msg.fields.routingKey;
        let envelope = {};
        try {
          envelope = JSON.parse(msg.content.toString("utf8"));
        } catch {
          envelope = { raw: msg.content.toString("utf8") };
        }

        const meta = M6_TO_M8_TYPE[routingKey] || { tipo: routingKey, titulo: routingKey, icono: "⚡" };
        const record = {
          id: envelope.eventId || crypto.randomUUID(),
          receivedAt: new Date().toISOString(),
          routingKey,
          eventType: envelope.eventType || routingKey,
          tripId: envelope.tripId || envelope.payload?.tripId || "—",
          icono: meta.icono,
          titulo: meta.titulo,
          tipoM8: meta.tipo,
          m7Status: routingKey === "trip.completed" || routingKey === "trip.cancelled" ? "procesando" : "n/a",
          m7Monto: null,
          montoDemo: false,
          m8Status: "enviando",
          payload: envelope,
        };

        liveEvents.unshift(record);
        if (liveEvents.length > 40) liveEvents.pop();
        broadcast("amqp_event", record);

        try {
          const fwd = await forwardEventToM8(routingKey, envelope);
          record.m8Status = fwd.ok ? "ok" : `error_${fwd.status}`;
          record.montoDemo = Boolean(fwd.montoDemo);
          if (fwd.m7Payment) {
            record.m7Status = fwd.m7Payment.estado || "aprobado";
            record.m7Monto = fwd.m7Payment.monto;
          } else if (routingKey === "trip.completed") {
            record.m7Status = "sin_respuesta";
          } else if (routingKey === "trip.cancelled") {
            record.m7Status = "sin_cargo";
          }
        } catch (err) {
          record.m8Status = "error";
          if (record.m7Status === "procesando") record.m7Status = "error";
          console.error("[Bridge] Error procesando evento:", err?.message || err);
        } finally {
          // Confirmar recién después de intentar el puente a M8.
          ch.ack(msg);
        }

        broadcast("amqp_updated", record);
        setTimeout(() => broadcast("refresh_all", { tripId: record.tripId, routingKey }), 400);
      });

      await new Promise((resolve) => conn.once("close", resolve));
    } catch (err) {
      amqpConnected = false;
      console.warn(`[Bridge] Esperando RabbitMQ: ${err?.message || err}`);
    }
    await sleep(3000);
  }
}

async function getSnapshot() {
  const [m6, m7Health, m7Pagos, m8Comp, m8Notif, mailpit] = await Promise.all([
    fetchJsonSafe(`${M6_URL}/health/details`),
    fetchJsonSafe(`${M7_URL}/health`),
    fetchJsonSafe(`${M7_URL}/api/v1/pagos?size=15`),
    fetchJsonSafe(`${M8_URL}/api/v1/comprobantes?size=15`, { headers: m8AuthHeaders() }),
    fetchJsonSafe(`${M8_URL}/api/v1/notificaciones?size=15`, { headers: m8AuthHeaders() }),
    fetchJsonSafe(`${MAILPIT_URL}/api/v1/messages?limit=10`),
  ]);

  return {
    now: new Date().toISOString(),
    health: {
      m6: m6.ok,
      m6OutboxPending: m6.data?.outbox?.pending ?? null,
      rabbitmq: amqpConnected && m6.data?.components?.rabbitmq?.status === "OK",
      m7: m7Health.ok,
      m8: m8Comp.ok || m8Notif.ok,
      mailpit: mailpit.ok,
    },
    pagos: m7Pagos.data?.items || [],
    comprobantes: m8Comp.data?.items || [],
    notificaciones: m8Notif.data?.items || [],
    emails: mailpit.data?.messages || [],
    events: liveEvents,
  };
}

const HTML = `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Ecosistema en Vivo — M6 ↔ M7 Pagos ↔ M8 Notificaciones y PDF</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;600&display=swap" rel="stylesheet" />
  <style>
    :root {
      --bg: #080a10;
      --surface: #111420;
      --elev: #171b2b;
      --border: rgba(255,255,255,0.08);
      --border-hi: rgba(129,140,248,0.35);
      --text: #f3f5fb;
      --muted: #939bb3;
      --indigo: #818cf8;
      --sky: #38bdf8;
      --emerald: #10b981;
      --amber: #f59e0b;
      --rose: #f43f5e;
      --violet: #a855f7;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Inter', system-ui, sans-serif;
      background: radial-gradient(circle at 12% 0%, rgba(99,102,241,0.14), transparent 42%),
                  radial-gradient(circle at 90% 10%, rgba(16,185,129,0.10), transparent 36%),
                  var(--bg);
      color: var(--text);
      min-height: 100vh;
    }
    .topbar {
      position: sticky; top: 0; z-index: 50;
      background: rgba(8,10,16,0.88); backdrop-filter: blur(14px);
      border-bottom: 1px solid var(--border);
      padding: 12px 20px;
      display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
    }
    .brand { display: flex; align-items: center; gap: 10px; }
    .brand-icon {
      width: 34px; height: 34px; border-radius: 10px;
      background: linear-gradient(135deg, #6366f1, #10b981);
      display: grid; place-items: center; font-size: 1.05rem;
      box-shadow: 0 0 22px rgba(99,102,241,0.35);
    }
    .brand h1 { font-size: 0.98rem; font-weight: 800; letter-spacing: -0.02em; }
    .brand p { font-size: 0.72rem; color: var(--muted); }
    .pills { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
    .pill {
      display: inline-flex; align-items: center; gap: 6px;
      font-size: 0.72rem; font-weight: 600;
      padding: 5px 10px; border-radius: 999px;
      background: var(--elev); border: 1px solid var(--border);
      color: var(--text); text-decoration: none;
      transition: transform 0.15s, border-color 0.2s;
    }
    .pill:hover { transform: translateY(-1px); border-color: var(--border-hi); }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); }
    .dot.ok { background: var(--emerald); box-shadow: 0 0 8px var(--emerald); }
    .dot.err { background: var(--rose); box-shadow: 0 0 8px var(--rose); }

    .toast-stack {
      position: fixed; top: 72px; right: 18px; z-index: 100;
      display: flex; flex-direction: column; gap: 10px; width: min(360px, calc(100vw - 36px));
      pointer-events: none;
    }
    .toast {
      pointer-events: auto;
      background: rgba(20, 24, 38, 0.96);
      backdrop-filter: blur(16px);
      border: 1px solid rgba(129,140,248,0.45);
      border-radius: 16px;
      padding: 13px 15px;
      box-shadow: 0 18px 40px rgba(0,0,0,0.55);
      display: flex; gap: 12px; align-items: flex-start;
      animation: slideIn 0.32s cubic-bezier(.22,1,.36,1);
    }
    .toast-ico {
      width: 36px; height: 36px; border-radius: 11px; flex-shrink: 0;
      background: rgba(99,102,241,0.18); display: grid; place-items: center; font-size: 1.15rem;
    }
    .toast-app { font-size: 0.67rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: var(--sky); }
    .toast-title { font-size: 0.84rem; font-weight: 700; margin-top: 2px; }
    .toast-sub { font-size: 0.74rem; color: var(--muted); margin-top: 3px; }
    @keyframes slideIn { from { opacity: 0; transform: translateX(30px) scale(0.96); } to { opacity: 1; transform: translateX(0) scale(1); } }

    .container { max-width: 1460px; margin: 0 auto; padding: 16px 20px 36px; display: flex; flex-direction: column; gap: 16px; }
    .flow-card {
      background: var(--surface); border: 1px solid var(--border); border-radius: 16px;
      padding: 14px 18px;
      display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap;
    }
    .flow-nodes { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .node {
      display: flex; align-items: center; gap: 8px;
      padding: 8px 13px; border-radius: 12px;
      background: var(--elev); border: 1px solid var(--border);
      font-size: 0.78rem; font-weight: 700;
      transition: all 0.3s;
    }
    .node small { display: block; font-size: 0.66rem; font-weight: 500; color: var(--muted); }
    .node.pulse {
      border-color: var(--emerald);
      box-shadow: 0 0 22px rgba(16,185,129,0.45);
      background: rgba(16,185,129,0.12);
      transform: scale(1.03);
    }
    .arrow { color: var(--muted); font-size: 0.9rem; font-weight: 700; transition: color 0.3s; }
    .arrow.pulse { color: var(--emerald); }
    .flow-tip { font-size: 0.75rem; color: var(--muted); max-width: 380px; }
    .flow-tip strong { color: var(--text); }

    .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
    @media (max-width: 1120px) { .grid { grid-template-columns: 1fr; } }

    .panel {
      background: var(--surface); border: 1px solid var(--border); border-radius: 16px;
      display: flex; flex-direction: column; overflow: hidden; min-height: 560px;
    }
    .panel-head {
      padding: 14px 16px; border-bottom: 1px solid var(--border);
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      background: rgba(255,255,255,0.015);
    }
    .panel-title { display: flex; align-items: center; gap: 9px; }
    .panel-badge {
      font-size: 0.68rem; font-weight: 700; padding: 3px 8px; border-radius: 999px;
      font-family: 'JetBrains Mono', monospace;
    }
    .b-m7 { background: rgba(16,185,129,0.16); color: #34d399; border: 1px solid rgba(16,185,129,0.35); }
    .b-m8 { background: rgba(168,85,247,0.16); color: #c084fc; border: 1px solid rgba(168,85,247,0.35); }
    .b-mq { background: rgba(56,189,248,0.16); color: #38bdf8; border: 1px solid rgba(56,189,248,0.35); }
    .panel-head h2 { font-size: 0.9rem; font-weight: 700; }
    .panel-head p { font-size: 0.71rem; color: var(--muted); }
    .panel-body { padding: 12px; display: flex; flex-direction: column; gap: 10px; overflow-y: auto; max-height: 70vh; }

    .card {
      background: var(--elev); border: 1px solid var(--border); border-radius: 13px;
      padding: 12px 14px; transition: border-color 0.25s, transform 0.25s;
    }
    .card.fresh {
      border-color: var(--emerald);
      box-shadow: 0 0 24px rgba(16,185,129,0.22);
      animation: cardPop 0.45s cubic-bezier(.22,1,.36,1);
    }
    @keyframes cardPop { from { opacity: 0; transform: translateY(-10px) scale(0.98); } to { opacity: 1; transform: translateY(0) scale(1); } }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .amount { font-size: 1.22rem; font-weight: 800; letter-spacing: -0.03em; color: #fff; }
    .chip {
      font-size: 0.67rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em;
      padding: 3px 8px; border-radius: 999px;
    }
    .chip-ok { background: rgba(16,185,129,0.16); color: #34d399; }
    .chip-warn { background: rgba(245,158,11,0.16); color: #fbbf24; }
    .chip-info { background: rgba(56,189,248,0.16); color: #38bdf8; }
    .chip-purple { background: rgba(168,85,247,0.18); color: #d8b4fe; }
    .mono { font-family: 'JetBrains Mono', monospace; font-size: 0.71rem; color: var(--muted); }
    .meta { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; font-size: 0.72rem; color: var(--muted); }
    .actions { display: flex; gap: 7px; margin-top: 10px; flex-wrap: wrap; }
    .btn {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 6px 11px; border-radius: 8px; font-size: 0.74rem; font-weight: 600;
      text-decoration: none; cursor: pointer; border: 1px solid var(--border);
      background: rgba(255,255,255,0.04); color: var(--text);
      transition: all 0.15s;
    }
    .btn:hover { background: rgba(255,255,255,0.09); border-color: var(--border-hi); }
    .btn-pdf { background: rgba(168,85,247,0.18); border-color: rgba(168,85,247,0.4); color: #e9d5ff; }
    .btn-pdf:hover { background: rgba(168,85,247,0.3); }
    .btn-mail { background: rgba(56,189,248,0.14); border-color: rgba(56,189,248,0.35); color: #bae6fd; }

    .subtabs { display: flex; gap: 6px; padding: 10px 12px 0; }
    .subtab {
      flex: 1; text-align: center; padding: 7px 8px; border-radius: 9px;
      font-size: 0.74rem; font-weight: 600; cursor: pointer;
      background: transparent; color: var(--muted); border: 1px solid transparent;
    }
    .subtab.active { background: var(--elev); color: var(--text); border-color: var(--border); }

    details { margin-top: 8px; }
    summary { font-size: 0.71rem; color: var(--sky); cursor: pointer; user-select: none; }
    pre {
      margin-top: 6px; padding: 8px 10px; border-radius: 8px;
      background: #090b12; border: 1px solid var(--border);
      font-family: 'JetBrains Mono', monospace; font-size: 0.67rem; color: #cbd5e1;
      overflow-x: auto; max-height: 180px;
    }
    .empty {
      padding: 36px 16px; text-align: center; color: var(--muted); font-size: 0.8rem;
      border: 1px dashed var(--border); border-radius: 12px;
    }
    .empty strong { display: block; color: var(--text); margin-bottom: 6px; font-size: 0.86rem; }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <div class="brand-icon">⚡</div>
      <div>
        <h1>Ecosistema en Vivo — Movilidad Urbana</h1>
        <p>M6 Viajes (G12) → RabbitMQ → M7 Pagos (G6) + M8 Comprobantes PDF &amp; Emails (G10)</p>
      </div>
    </div>
    <div class="pills">
      <a class="pill" href="${M6_URL}/" target="_blank"><span id="d-m6" class="dot"></span>M6 Viajes</a>
      <a class="pill" href="${RABBITMQ_UI_URL}/" target="_blank"><span id="d-mq" class="dot"></span>RabbitMQ</a>
      <a class="pill" href="${M7_URL}/docs" target="_blank"><span id="d-m7" class="dot"></span>M7 Pagos</a>
      <a class="pill" href="${M8_DASHBOARD_URL}/" target="_blank"><span id="d-m8" class="dot"></span>M8 Dashboard</a>
      <a class="pill" href="${MAILPIT_URL}/" target="_blank"><span id="d-mail" class="dot"></span>Mailpit :8025</a>
    </div>
  </header>

  <div id="toasts" class="toast-stack"></div>

  <main class="container">
    <section class="flow-card">
      <div class="flow-nodes">
        <div id="n-m6" class="node">🚗 M6 Viajes <small>Grupo 12 • :3006</small></div>
        <span id="a-1" class="arrow">━━▶</span>
        <div id="n-mq" class="node">📨 RabbitMQ <small>exchange: m6.events</small></div>
        <span id="a-2" class="arrow">━━▶</span>
        <div id="n-m7" class="node">💳 M7 Pagos <small>Grupo 6 • :8001</small></div>
        <span class="arrow">+</span>
        <div id="n-m8" class="node">📄 M8 PDF &amp; Mail <small>Grupo 10 • :3008</small></div>
      </div>
      <div class="flow-tip">
        <strong>Probá en vivo:</strong> avanzá un viaje en <strong>${M6_URL}/</strong> (Crear → Arribo → QR → Iniciar → Finalizar o Cancelar) y mirá cómo impacta acá al instante sin apretar F5.
      </div>
    </section>

    <section class="grid">
      <article class="panel">
        <div class="panel-head">
          <div class="panel-title">
            <span class="panel-badge b-m7">M7 • G6</span>
            <div>
              <h2>Pagos y Tarifas</h2>
              <p>Consumidor nativo de <code>trip.completed</code> / <code>trip.cancelled</code></p>
            </div>
          </div>
          <span id="cnt-m7" class="chip chip-ok">0</span>
        </div>
        <div id="list-m7" class="panel-body"></div>
      </article>

      <article class="panel">
        <div class="panel-head">
          <div class="panel-title">
            <span class="panel-badge b-m8">M8 • G10</span>
            <div>
              <h2>Comprobantes PDF y Avisos</h2>
              <p>Recibos en Postgres + PDF real + Emails en Mailpit</p>
            </div>
          </div>
          <span id="cnt-m8" class="chip chip-purple">0</span>
        </div>
        <div class="subtabs">
          <button id="st-comp" class="subtab active" onclick="setM8Tab('comp')">📄 Comprobantes PDF</button>
          <button id="st-notif" class="subtab" onclick="setM8Tab('notif')">🔔 Notificaciones</button>
          <button id="st-mail" class="subtab" onclick="setM8Tab('mail')">📧 Emails Mailpit</button>
        </div>
        <div id="list-m8" class="panel-body"></div>
      </article>

      <article class="panel">
        <div class="panel-head">
          <div class="panel-title">
            <span class="panel-badge b-mq">AMQP</span>
            <div>
              <h2>Eventos en Vivo (m6.events)</h2>
              <p>Mensajes reales capturados desde RabbitMQ en tiempo real</p>
            </div>
          </div>
          <span id="cnt-ev" class="chip chip-info">0</span>
        </div>
        <div id="list-ev" class="panel-body"></div>
      </article>
    </section>
  </main>

  <script>
    const M8_BASE = ${JSON.stringify(M8_URL)};
    const MAILPIT_BASE = ${JSON.stringify(MAILPIT_URL)};
    let state = { health: {}, pagos: [], comprobantes: [], notificaciones: [], emails: [], events: [] };
    let m8Tab = 'comp';
    let knownPagoIds = new Set();
    let knownCompIds = new Set();
    let firstLoad = true;

    const fmtArs = (n) => new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS' }).format(Number(n || 0));
    const fmtTime = (iso) => {
      if (!iso) return '—';
      try { return new Date(iso).toLocaleTimeString('es-AR', { hour12: false }); } catch { return iso; }
    };
    const shortId = (id) => (id && id.length > 14 ? id.slice(0, 8) + '…' + id.slice(-4) : (id || '—'));
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

    function setM8Tab(tab) {
      m8Tab = tab;
      ['comp', 'notif', 'mail'].forEach((t) => {
        document.getElementById('st-' + t).classList.toggle('active', t === tab);
      });
      renderM8();
    }

    function showToast(ico, app, title, sub) {
      const box = document.getElementById('toasts');
      const el = document.createElement('div');
      el.className = 'toast';
      el.innerHTML =
        '<div class="toast-ico">' + ico + '</div>' +
        '<div><div class="toast-app">' + esc(app) + '</div>' +
        '<div class="toast-title">' + esc(title) + '</div>' +
        '<div class="toast-sub">' + esc(sub) + '</div></div>';
      box.prepend(el);
      setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity 0.4s'; setTimeout(() => el.remove(), 420); }, 5500);
    }

    function pulseFlow(routingKey) {
      const ids = ['n-m6', 'a-1', 'n-mq', 'a-2', 'n-m8'];
      if (routingKey === 'trip.completed' || routingKey === 'trip.cancelled') ids.push('n-m7');
      ids.forEach((id) => document.getElementById(id)?.classList.add('pulse'));
      setTimeout(() => ids.forEach((id) => document.getElementById(id)?.classList.remove('pulse')), 1800);
    }

    function renderHealth() {
      const h = state.health || {};
      const setDot = (id, ok) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.className = 'dot ' + (ok ? 'ok' : 'err');
      };
      setDot('d-m6', h.m6);
      setDot('d-mq', h.rabbitmq);
      setDot('d-m7', h.m7);
      setDot('d-m8', h.m8);
      setDot('d-mail', h.mailpit);
    }

    function renderM7() {
      const list = document.getElementById('list-m7');
      const pagos = state.pagos || [];
      document.getElementById('cnt-m7').textContent = pagos.length + ' pagos';
      if (!pagos.length) {
        list.innerHTML = '<div class="empty"><strong>Sin pagos todavía</strong>Finalizá un viaje en M6 (:3006) para ver el cobro calculado por M7.</div>';
        return;
      }
      list.innerHTML = pagos.slice(0, 12).map((p) => {
        const isFresh = !firstLoad && !knownPagoIds.has(p.id);
        const isCancel = p.concepto === 'cargo_cancelacion';
        return '<div class="card ' + (isFresh ? 'fresh' : '') + '">' +
          '<div class="row">' +
            '<div class="amount">' + fmtArs(p.monto) + '</div>' +
            '<span class="chip ' + (isCancel ? 'chip-warn' : 'chip-ok') + '">' + esc(isCancel ? 'Cargo cancelación' : p.estado) + '</span>' +
          '</div>' +
          '<div class="meta">' +
            '<span>Viaje: <span class="mono">' + esc(shortId(p.viaje_id)) + '</span></span>' +
            '<span>•</span><span>' + esc(p.metodo || 'efectivo') + '</span>' +
            '<span>•</span><span>' + fmtTime(p.creado_en) + '</span>' +
          '</div>' +
        '</div>';
      }).join('');
      pagos.forEach((p) => knownPagoIds.add(p.id));
    }

    function renderM8() {
      const list = document.getElementById('list-m8');
      const comps = state.comprobantes || [];
      const notifs = state.notificaciones || [];
      const mails = state.emails || [];
      document.getElementById('cnt-m8').textContent = comps.length + ' PDF • ' + notifs.length + ' avisos';

      if (m8Tab === 'comp') {
        if (!comps.length) {
          list.innerHTML = '<div class="empty"><strong>Sin comprobantes todavía</strong>Al finalizar un viaje en M6 (:3006), M8 emite el comprobante PDF automáticamente.</div>';
          return;
        }
        list.innerHTML = comps.slice(0, 12).map((c) => {
          const cid = c.comprobanteId || c.id;
          const isFresh = !firstLoad && !knownCompIds.has(cid);
          const monto = c.importe?.monto ?? c.amount ?? 0;
          const pdfRel = c.urlPdf || ('/api/v1/comprobantes/' + cid + '/pdf');
          const pdfUrl = '/api/m8/pdf?url=' + encodeURIComponent(M8_BASE + pdfRel);
          return '<div class="card ' + (isFresh ? 'fresh' : '') + '">' +
            '<div class="row">' +
              '<strong>' + esc(c.codigoComprobante || c.receiptCode || 'REC') + '</strong>' +
              '<span class="chip chip-purple">' + fmtArs(monto) + '</span>' +
            '</div>' +
            '<div class="meta">' +
              '<span>Viaje: <span class="mono">' + esc(shortId(c.viajeId || c.tripId)) + '</span></span>' +
              '<span>•</span><span>' + fmtTime(c.emitidoEn || c.createdAt) + '</span>' +
            '</div>' +
            '<div class="actions">' +
              '<a class="btn btn-pdf" href="' + esc(pdfUrl) + '" target="_blank">📄 Abrir PDF real</a>' +
              '<a class="btn btn-mail" href="' + esc(MAILPIT_BASE) + '/" target="_blank">📧 Ver en Mailpit</a>' +
            '</div>' +
          '</div>';
        }).join('');
        comps.forEach((c) => knownCompIds.add(c.comprobanteId || c.id));
      } else if (m8Tab === 'notif') {
        if (!notifs.length) {
          list.innerHTML = '<div class="empty"><strong>Sin notificaciones</strong>Interactuá en M6 para ver los avisos disparados en M8.</div>';
          return;
        }
        list.innerHTML = notifs.slice(0, 15).map((n) =>
          '<div class="card">' +
            '<div class="row">' +
              '<strong style="font-size:0.82rem">' + esc(n.asunto || n.subject) + '</strong>' +
              '<span class="chip chip-ok">' + esc(n.estado || n.status) + '</span>' +
            '</div>' +
            '<div class="meta">' +
              '<span>Ref: <span class="mono">' + esc(shortId(n.referencia?.id || n.referenceId)) + '</span></span>' +
              '<span>•</span><span>' + esc(n.destinatarioId || n.recipient) + '</span>' +
              '<span>•</span><span>' + fmtTime(n.creadoEn || n.createdAt) + '</span>' +
            '</div>' +
          '</div>'
        ).join('');
      } else {
        if (!mails.length) {
          list.innerHTML = '<div class="empty"><strong>Mailpit vacío</strong>Los emails enviados por M8 aparecerán acá.</div>';
          return;
        }
        list.innerHTML = mails.slice(0, 12).map((m) =>
          '<div class="card">' +
            '<div class="row">' +
              '<strong style="font-size:0.82rem">' + esc(m.Subject || '(sin asunto)') + '</strong>' +
              '<span class="chip chip-info">' + (m.Attachments ? '📎 PDF' : 'Email') + '</span>' +
            '</div>' +
            '<div class="meta">' +
              '<span>Para: ' + esc(m.To?.[0]?.Address || '—') + '</span>' +
              '<span>•</span><span>' + fmtTime(m.Created) + '</span>' +
            '</div>' +
            '<div class="actions">' +
              '<a class="btn btn-mail" href="' + esc(MAILPIT_BASE) + '/view/' + esc(m.ID) + '" target="_blank">Abrir correo completo</a>' +
            '</div>' +
          '</div>'
        ).join('');
      }
    }

    function renderEvents() {
      const list = document.getElementById('list-ev');
      const evs = state.events || [];
      document.getElementById('cnt-ev').textContent = evs.length + ' en vivo';
      if (!evs.length) {
        list.innerHTML = '<div class="empty"><strong>Escuchando RabbitMQ (m6.events)...</strong>Apenas crees, inicies, finalices o canceles un viaje en ${M6_URL}/ va a aparecer el evento real acá en tiempo real.</div>';
        return;
      }
      list.innerHTML = evs.map((e) => {
        const m7Tag = e.m7Status === 'n/a'
          ? ''
          : '<span class="chip ' + (e.m7Monto != null ? 'chip-ok' : 'chip-warn') + '">M7: ' + (e.m7Monto != null ? fmtArs(e.m7Monto) + (e.montoDemo ? ' (demo)' : '') : esc(e.m7Status)) + '</span>';
        const m8Tag = '<span class="chip ' + (e.m8Status === 'ok' ? 'chip-purple' : 'chip-warn') + '">M8: ' + (e.m8Status === 'ok' ? esc(e.tipoM8) : esc(e.m8Status)) + '</span>';
        return '<div class="card fresh">' +
          '<div class="row">' +
            '<strong style="font-size:0.83rem">' + e.icono + ' ' + esc(e.routingKey) + '</strong>' +
            '<span class="mono">' + fmtTime(e.receivedAt) + '</span>' +
          '</div>' +
          '<div class="meta"><span>Viaje: <span class="mono">' + esc(shortId(e.tripId)) + '</span></span></div>' +
          '<div class="actions">' + m7Tag + m8Tag + '</div>' +
          '<details><summary>Ver JSON publicado por M6 en RabbitMQ</summary><pre>' + esc(JSON.stringify(e.payload, null, 2)) + '</pre></details>' +
        '</div>';
      }).join('');
    }

    async function refreshSnapshot() {
      try {
        const res = await fetch('/api/snapshot');
        if (!res.ok) return;
        state = await res.json();
        renderHealth();
        renderM7();
        renderM8();
        renderEvents();
        firstLoad = false;
      } catch {}
    }

    function connectSSE() {
      const es = new EventSource('/api/stream');
      es.addEventListener('amqp_event', (ev) => {
        const rec = JSON.parse(ev.data);
        state.events = [rec, ...(state.events || []).filter((x) => x.id !== rec.id)].slice(0, 40);
        pulseFlow(rec.routingKey);
        showToast(rec.icono, 'M6 → RabbitMQ (' + rec.routingKey + ')', rec.titulo, 'Viaje ' + shortId(rec.tripId));
        renderEvents();
      });
      es.addEventListener('amqp_updated', (ev) => {
        const rec = JSON.parse(ev.data);
        state.events = (state.events || []).map((x) => (x.id === rec.id ? rec : x));
        if (rec.m7Monto != null) {
          showToast('💳', 'M7 Pagos (Grupo 6)', 'Pago aprobado: ' + fmtArs(rec.m7Monto), 'Calculado automáticamente al recibir ' + rec.routingKey);
        }
        if (rec.m8Status === 'ok' && rec.routingKey === 'trip.completed') {
          showToast('📄', 'M8 Notificaciones (Grupo 10)', 'Comprobante PDF emitido y enviado por email', 'Ya podés abrir el PDF o verlo en Mailpit');
        }
        renderEvents();
      });
      es.addEventListener('refresh_all', () => refreshSnapshot());
      es.onerror = () => { setTimeout(() => { if (es.readyState === 2) connectSSE(); }, 3000); };
    }

    refreshSnapshot();
    connectSSE();
    setInterval(refreshSnapshot, 5000);
  </script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://localhost:${PORT}`);
  if (url.pathname === "/" || url.pathname === "/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(HTML);
    return;
  }
  if (url.pathname === "/api/m8/pdf") {
    const target = url.searchParams.get("url") || "";
    const prefix = `${M8_URL}/api/v1/comprobantes/`;
    if (!target.startsWith(prefix)) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("URL de comprobante invalida");
      return;
    }
    try {
      const upstream = await fetch(target, { headers: m8AuthHeaders() });
      const body = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") || "application/pdf",
        "content-length": body.length,
      });
      res.end(body);
    } catch (err) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      res.end(`No se pudo obtener el PDF: ${err?.message || err}`);
    }
    return;
  }
  if (url.pathname === "/api/snapshot") {
    const snap = await getSnapshot();
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(snap));
    return;
  }
  if (url.pathname === "/api/stream") {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(": connected\n\n");
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }
  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Ecosistema en Vivo corriendo en http://localhost:${PORT}/`);
  startRabbitConsumer();
});
