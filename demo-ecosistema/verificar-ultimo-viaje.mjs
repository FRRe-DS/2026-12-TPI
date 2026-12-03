// Verifica el último viaje de M6 contra la app del ecosistema, M7 y M8.
// Uso:
//   node demo-ecosistema/verificar-ultimo-viaje.mjs
//   TRIP_ID=<uuid> node demo-ecosistema/verificar-ultimo-viaje.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(__dirname, "..");

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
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

loadEnv(path.join(repo, "backend/.env"));

const M6 = (process.env.M6_API_URL || "http://localhost:3006").replace(/\/$/, "");
const M7 = (process.env.M7_API_URL || "http://localhost:8001").replace(/\/$/, "");
const M8 = (process.env.M8_API_URL || "http://localhost:3008").replace(/\/$/, "");
const APP = (process.env.ECOSISTEMA_URL || "http://localhost:4000").replace(/\/$/, "");
const M8_TOKEN = process.env.M8_SERVICE_TOKEN?.trim() || "";
const TRIP_ID = process.env.TRIP_ID?.trim() || "";
const M6_AUTH = { authorization: "Bearer OPERATOR:op-verificador" };
const M8_AUTH = M8_TOKEN ? { authorization: `Bearer ${M8_TOKEN}` } : {};

async function request(url, opts = {}) {
  try {
    const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(7000) });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || String(err), data: null };
  }
}

const checks = [];
function check(name, ok, detail = "") {
  checks.push({ name, ok, detail });
}

async function main() {
  let tripId = TRIP_ID;

  if (!tripId) {
    const list = await request(`${M6}/api/v1/trips?page=1&pageSize=1`, { headers: M6_AUTH });
    if (!list.ok || !list.data?.items?.length) {
      throw new Error(`No pude obtener el último viaje de M6 (HTTP ${list.status}).`);
    }
    tripId = list.data.items[0].id;
  }

  const tripRes = await request(`${M6}/api/v1/trips/${tripId}`, { headers: M6_AUTH });
  if (!tripRes.ok || !tripRes.data) {
    throw new Error(`No pude leer el viaje ${tripId} en M6 (HTTP ${tripRes.status}).`);
  }
  const trip = tripRes.data;
  const state = trip.state;

  console.log(`Viaje: ${tripId}`);
  console.log(`Estado M6: ${state}`);
  console.log("");

  const snap = await request(`${APP}/api/snapshot`);
  if (!snap.ok || !snap.data) {
    throw new Error(`No pude leer la app del ecosistema en ${APP} (HTTP ${snap.status}).`);
  }

  const events = (snap.data.events || []).filter((e) => e.tripId === tripId);
  const keys = new Set(events.map((e) => e.routingKey));

  const expected = ["trip.created"];
  const previous = trip.cancellation?.previousState;

  if (state === "CANCELLED") {
    expected.push("trip.cancelled");
    if (["DRIVER_ARRIVED", "IN_PROGRESS"].includes(previous)) expected.push("trip.arrived");
    if (previous === "IN_PROGRESS") expected.push("trip.started");
  } else {
    if (["DRIVER_ARRIVED", "IN_PROGRESS", "COMPLETED"].includes(state)) {
      expected.push("trip.arrived");
    }
    if (["IN_PROGRESS", "COMPLETED"].includes(state)) expected.push("trip.started");
    if (state === "COMPLETED") expected.push("trip.completed");
  }

  for (const key of expected) {
    check(
      `App recibió ${key}`,
      keys.has(key),
      keys.has(key) ? "" : `vistos: ${[...keys].join(", ") || "ninguno"}`
    );
  }

  if (state === "COMPLETED") {
    const pagos = await request(
      `${M7}/api/v1/pagos?viaje_id=${encodeURIComponent(tripId)}&size=20`
    );
    const pago = pagos.ok
      ? (pagos.data?.items || []).find((p) => p.viaje_id === tripId)
      : null;
    check(
      "M7 registró el pago",
      Boolean(pago),
      pago ? `monto ${pago.monto} ${pago.moneda || "ARS"}` : `HTTP ${pagos.status}`
    );

    if (!M8_TOKEN) {
      check("M8_SERVICE_TOKEN configurado", false, "regenerá el token con preparar-m8-token");
    } else {
      const comps = await request(
        `${M8}/api/v1/comprobantes?viajeId=${encodeURIComponent(tripId)}&size=20`,
        { headers: M8_AUTH }
      );
      const comp = comps.ok
        ? (comps.data?.items || []).find((c) => c.viajeId === tripId)
        : null;
      check(
        "M8 generó el comprobante",
        Boolean(comp),
        comp ? `monto ${comp.importe?.monto ?? "—"}` : `HTTP ${comps.status}`
      );

      if (comp?.urlPdf) {
        const pdf = await request(
          `${APP}/api/m8/pdf?url=${encodeURIComponent(M8 + comp.urlPdf)}`
        );
        check("PDF disponible desde la app", pdf.ok, `HTTP ${pdf.status}`);
      }
    }
  }

  if (state === "CANCELLED") {
    check("M8 no debe emitir comprobante por cancelación", !snap.data.comprobantes?.some(
      (c) => c.viajeId === tripId
    ), "si aparece un comprobante, revisar la regla de M8");
  }

  let failed = 0;
  for (const c of checks) {
    const icon = c.ok ? "OK " : "FAIL";
    console.log(`${icon} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
    if (!c.ok) failed++;
  }

  console.log("");
  if (failed > 0) {
    console.log(`Resultado: ${failed} verificación(es) fallaron.`);
    process.exitCode = 1;
  } else {
    console.log("Resultado: todo OK.");
  }
}

main().catch((err) => {
  console.error("ERROR:", err?.message || err);
  process.exit(1);
});
