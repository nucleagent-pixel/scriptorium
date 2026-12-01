import type { Env } from "./env";
import type { Member } from "./auth";
import { db } from "./supabase";
import { cleanPhone, DEFAULT_TEAM, dueReminders, localNow, pruneSent, toMin, type Doc, type WaConfig, type WaPrefs } from "./reminders";

// Recordatorios por WhatsApp con la API de WhatsApp Cloud (Meta).
// Secretos en Cloudflare: WA_TOKEN (token permanente de un usuario del sistema) y WA_PHONE_ID
// (identificador del número que envía). WA_TEMPLATE es la plantilla aprobada; sin ella se
// manda texto libre, que solo llega si la persona le escribió a ese número en las últimas 24 horas.

const GRAPH = "https://graph.facebook.com/v21.0";
const CONFIG_ID = "whatsapp";
const LOG_ID = "whatsapp_log";

export function waReady(env: Env): boolean {
  return !!(env.WA_TOKEN && env.WA_PHONE_ID);
}

/** WhatsApp no acepta saltos de línea, tabulaciones ni más de 4 espacios seguidos en las variables. */
export function templateParam(s: string, max = 900): string {
  const t = s.replace(/[\r\n\t]+/g, " · ").replace(/ {2,}/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

export function waPayload(env: Env, to: string, name: string, text: string): Record<string, unknown> {
  if (env.WA_TEMPLATE) {
    return {
      messaging_product: "whatsapp", to, type: "template",
      template: {
        name: env.WA_TEMPLATE,
        language: { code: env.WA_LANG || "es" },
        components: [{ type: "body", parameters: [{ type: "text", text: templateParam(name, 60) }, { type: "text", text: templateParam(text) }] }],
      },
    };
  }
  return { messaging_product: "whatsapp", to, type: "text", text: { body: `Hola ${name}, recordatorio del Scriptorium: ${text}` } };
}

/** Explica en palabras simples los errores más comunes de Meta. */
export function explainWaError(code: number | undefined, msg: string): string {
  switch (code) {
    case 190: return "El token de WhatsApp venció o no es válido. Crea uno permanente (usuario del sistema) y cámbialo en Cloudflare.";
    case 131030: return "Ese número no está en la lista de números de prueba de Meta. Agrégalo en el panel de WhatsApp o usa un número de envío real.";
    case 131047: return "Pasaron más de 24 horas desde que esa persona escribió al número. Hace falta la plantilla aprobada (WA_TEMPLATE).";
    case 132000: return "La plantilla no tiene las 2 variables que espera el Scriptorium ({{1}} nombre y {{2}} recordatorio).";
    case 132001: return "La plantilla no existe o todavía no está aprobada en ese idioma. Revisa WA_TEMPLATE y WA_LANG.";
    case 131026: return "Ese número no tiene WhatsApp o no puede recibir el mensaje.";
    case 100: return `Meta rechazó la solicitud: ${msg}`;
    default: return msg || "WhatsApp no aceptó el mensaje.";
  }
}

export async function sendWhatsApp(env: Env, to: string, name: string, text: string): Promise<{ ok: boolean; error?: string }> {
  if (!waReady(env)) return { ok: false, error: "Falta configurar WhatsApp en Cloudflare (WA_TOKEN y WA_PHONE_ID)." };
  const res = await fetch(`${GRAPH}/${env.WA_PHONE_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.WA_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(waPayload(env, to, name, text)),
  });
  if (res.ok) return { ok: true };
  let code: number | undefined, msg = "";
  try {
    const j = (await res.json()) as { error?: { code?: number; message?: string; error_data?: { details?: string } } };
    code = j.error?.code; msg = j.error?.error_data?.details || j.error?.message || "";
  } catch { /* sin cuerpo */ }
  return { ok: false, error: explainWaError(code, msg) };
}

async function readRow<T>(env: Env, id: string): Promise<T> {
  const r = await db<{ data: T }[]>(env, `sc_config?id=eq.${id}&select=data`);
  return (r.data?.[0]?.data ?? {}) as T;
}

async function writeRow(env: Env, id: string, data: unknown): Promise<boolean> {
  const r = await db(env, "sc_config", { method: "POST", prefer: "resolution=merge-duplicates,return=minimal", body: JSON.stringify({ id, data }) });
  return r.ok;
}

export const readWaConfig = (env: Env) => readRow<WaConfig>(env, CONFIG_ID);

/** Lo que ve cada persona en "Avisos por WhatsApp". */
export async function waSettings(env: Env, me: Member) {
  const cfg = await readWaConfig(env);
  const mine = cfg.people?.[me.user_id] ?? {};
  const out: Record<string, unknown> = {
    ready: waReady(env),
    template: env.WA_TEMPLATE || null,
    admin: me.role === "admin",
    me: { phone: mine.phone ?? "", digest: mine.digest !== false, before: mine.before !== false, sunday: mine.sunday !== false },
    team: { ...DEFAULT_TEAM, ...(cfg.team ?? {}) },
  };
  if (me.role === "admin") {
    const m = await db<{ user_id: string; name: string }[]>(env, "sc_members?select=user_id,name&role=neq.pendiente&order=name");
    out.people = (m.data ?? []).map((x) => ({ name: x.name, phone: !!cleanPhone(cfg.people?.[x.user_id]?.phone) }));
  }
  return out;
}

export async function saveWaSettings(env: Env, me: Member, body: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
  const cfg = await readWaConfig(env);
  const people = { ...(cfg.people ?? {}) };
  const prev = people[me.user_id] ?? {};
  const next: WaPrefs = { ...prev };
  if ("phone" in body) {
    const raw = String(body.phone ?? "").trim();
    if (raw && !cleanPhone(raw)) return { ok: false, error: "Escribe el número con el indicativo del país, por ejemplo +57 300 123 4567." };
    next.phone = raw ? "+" + cleanPhone(raw) : "";
  }
  for (const k of ["digest", "before", "sunday"] as const) if (k in body) next[k] = !!body[k];
  people[me.user_id] = next;
  let team = cfg.team;
  if (body.team && typeof body.team === "object") {
    if (me.role !== "admin") return { ok: false, error: "Solo un admin cambia los horarios del equipo." };
    const t = body.team as Record<string, unknown>;
    const digestAt = String(t.digestAt ?? "");
    const sundayAt = String(t.sundayAt ?? "");
    const beforeMin = Number(t.beforeMin);
    if (toMin(digestAt) == null || toMin(sundayAt) == null) return { ok: false, error: "Hora inválida." };
    if (!Number.isFinite(beforeMin) || beforeMin < 5 || beforeMin > 1440) return { ok: false, error: "Los minutos de aviso van de 5 a 1440." };
    team = { digestAt, sundayAt, beforeMin: Math.round(beforeMin) };
  }
  return (await writeRow(env, CONFIG_ID, { ...cfg, people, team })) ? { ok: true } : { ok: false, error: "No se pudo guardar." };
}

export async function sendTest(env: Env, me: Member): Promise<{ ok: boolean; error?: string }> {
  const cfg = await readWaConfig(env);
  const phone = cleanPhone(cfg.people?.[me.user_id]?.phone);
  if (!phone) return { ok: false, error: "Primero guarda tu número." };
  return sendWhatsApp(env, phone, me.name, "esta es una prueba. Desde ahora tus recordatorios de tareas y del calendario llegan a este número.");
}

/** Cron cada 5 minutos: manda lo que toca y anota lo enviado para no repetir. */
export async function runReminders(env: Env, now = new Date()): Promise<{ sent: number; failed: number; skipped?: string }> {
  if (!waReady(env)) return { sent: 0, failed: 0, skipped: "WhatsApp sin configurar" };
  const cfg = await readWaConfig(env);
  if (!Object.values(cfg.people ?? {}).some((p) => cleanPhone(p.phone))) return { sent: 0, failed: 0, skipped: "Nadie ha puesto su número" };

  const open = encodeURIComponent('("Pendiente","En curso")');
  const [members, tasks, events, log] = await Promise.all([
    db<{ user_id: string; name: string }[]>(env, "sc_members?select=user_id,name&role=neq.pendiente"),
    db<{ id: string; data: Doc }[]>(env, `sc_items?col=eq.tasks&data->>status=in.${open}&select=id,data&limit=5000`),
    db<{ id: string; data: Doc }[]>(env, "sc_items?col=eq.events&select=id,data&limit=5000"),
    readRow<Record<string, unknown>>(env, LOG_ID),
  ]);
  if (!members.ok || !tasks.ok || !events.ok) throw new Error("No se pudieron leer los datos para los recordatorios");
  const toDocs = (rows: { id: string; data: Doc }[] | null) => (rows ?? []).map((r) => ({ ...r.data, id: r.id }));

  const due = dueReminders({
    now: localNow(now, env.WA_TZ || "America/Bogota"),
    config: cfg,
    people: members.data ?? [],
    tasks: toDocs(tasks.data),
    events: toDocs(events.data),
    sent: log,
    appUrl: env.APP_URL,
  });
  if (!due.length) return { sent: 0, failed: 0 };

  const stamp = now.toISOString();
  const next = pruneSent(log, stamp);
  let sent = 0, failed = 0;
  for (const m of due.slice(0, 40)) {
    const r = await sendWhatsApp(env, m.phone, m.name, m.text);
    // Se anota aunque falle, para no insistir cada 5 minutos con un número que no sirve.
    next[m.key] = stamp;
    if (r.ok) sent++; else { failed++; console.warn("WhatsApp", m.name, r.error); }
  }
  await writeRow(env, LOG_ID, next);
  return { sent, failed };
}
