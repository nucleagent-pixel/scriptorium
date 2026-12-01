// Qué recordatorios de WhatsApp tocan en este momento.
// Lógica pura (sin red) para poder probarla: recibe la hora local, el equipo, sus números,
// las tareas y los eventos, y devuelve los mensajes que faltan por enviar.

export interface WaPrefs {
  phone?: string;
  /** Resumen del día por la mañana. */
  digest?: boolean;
  /** Aviso antes de reuniones y tareas con hora. */
  before?: boolean;
  /** Recordatorio del domingo para planear la semana. */
  sunday?: boolean;
}

export interface WaTeam {
  /** Hora del resumen diario, "HH:MM". */
  digestAt?: string;
  /** Minutos antes por defecto para reuniones y tareas con hora. */
  beforeMin?: number;
  /** Hora del recordatorio del domingo, "HH:MM". */
  sundayAt?: string;
}

export interface WaConfig {
  people?: Record<string, WaPrefs>;
  team?: WaTeam;
}

export interface Person { user_id: string; name: string }
export interface Doc { id: string; [k: string]: unknown }

export interface Local {
  /** Fecha local YYYY-MM-DD. */
  date: string;
  /** Minutos desde la medianoche local. */
  min: number;
  /** 0 = domingo … 6 = sábado. */
  dow: number;
}

export interface Outgoing { key: string; user_id: string; name: string; phone: string; text: string }

export const DEFAULT_TEAM: Required<WaTeam> = { digestAt: "07:00", beforeMin: 30, sundayAt: "17:00" };
/** Si el cron se atrasa, el resumen y el domingo se mandan igual dentro de esta ventana. */
const LATE_WINDOW = 180;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^(\d{1,2}):(\d{2})$/;

export function toMin(t: unknown): number | null {
  const m = TIME.exec(String(t ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]), mm = Number(m[2]);
  return h < 24 && mm < 60 ? h * 60 + mm : null;
}

/** Hora local de una zona horaria (por defecto Bogotá). */
export function localNow(now: Date, tz = "America/Bogota"): Local {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const date = `${get("year")}-${get("month")}-${get("day")}`;
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { date, min: Number(get("hour")) * 60 + Number(get("minute")), dow };
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Número en formato internacional sin "+" ni espacios (lo que pide WhatsApp). Vacío si no sirve. */
export function cleanPhone(p: unknown): string {
  const s = String(p ?? "").replace(/[^\d+]/g, "");
  const digits = s.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return "";
  return digits;
}

/** ¿El evento ocurre en esa fecha? Mismas reglas que el calendario de la página. */
export function occursOn(ev: Doc, date: string): boolean {
  const start = String(ev.date ?? "");
  if (!DATE.test(start) || date < start) return false;
  const repeat = String(ev.repeat ?? "no");
  if (repeat === "semanal") {
    const diff = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000);
    return diff % 7 === 0;
  }
  if (repeat === "mensual") return date.slice(8) === start.slice(8);
  return date === start;
}

const fmt12 = (min: number) => {
  const h = Math.floor(min / 60), m = min % 60;
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "a. m." : "p. m."}`;
};

const isOpen = (t: Doc) => t.status === "Pendiente" || t.status === "En curso";

/** Minutos de aviso de un elemento: los suyos o los del equipo. null = sin aviso. */
function noticeOf(item: Doc, team: Required<WaTeam>): number | null {
  const a = String(item.aviso ?? "");
  if (a === "no") return null;
  const n = Number(a);
  return a && Number.isFinite(n) && n > 0 ? n : team.beforeMin;
}

function guestsOf(ev: Doc, people: Person[]): Person[] {
  const g = Array.isArray(ev.guests) ? (ev.guests as unknown[]).map(String) : [];
  // Las fechas importantes y bloques sin invitados son para todo el equipo.
  if (!g.length) return people;
  return people.filter((p) => g.includes(p.name));
}

export interface Input {
  now: Local;
  config: WaConfig;
  people: Person[];
  tasks: Doc[];
  events: Doc[];
  sent: Record<string, unknown>;
  appUrl?: string;
}

export function dueReminders(inp: Input): Outgoing[] {
  const team = { ...DEFAULT_TEAM, ...(inp.config.team ?? {}) };
  const out: Outgoing[] = [];
  const { now } = inp;
  const tomorrow = addDays(now.date, 1);
  const link = inp.appUrl ? ` ${inp.appUrl.replace(/\/+$/, "")}/#calendario` : "";

  for (const p of inp.people) {
    const prefs = inp.config.people?.[p.user_id] ?? {};
    const phone = cleanPhone(prefs.phone);
    if (!phone) continue;
    const push = (key: string, text: string) => { if (!inp.sent[key]) out.push({ key, user_id: p.user_id, name: p.name, phone, text }); };

    // 1. Resumen del día.
    const dAt = toMin(team.digestAt);
    if (prefs.digest !== false && dAt != null && now.min >= dAt && now.min < dAt + LATE_WINDOW) {
      const mine = inp.tasks.filter((t) => isOpen(t) && t.who === p.name);
      const today = mine.filter((t) => t.due === now.date).sort((a, b) => (toMin(a.time) ?? 9999) - (toMin(b.time) ?? 9999));
      const late = mine.filter((t) => typeof t.due === "string" && DATE.test(t.due) && t.due < now.date);
      const evs = inp.events
        .filter((e) => occursOn(e, now.date) && guestsOf(e, inp.people).some((g) => g.user_id === p.user_id))
        .sort((a, b) => (toMin(a.time) ?? -1) - (toMin(b.time) ?? -1));
      const bits: string[] = [];
      for (const e of evs) {
        const m = toMin(e.time);
        bits.push(`${m != null ? fmt12(m) + " " : ""}${e.kind === "reunion" ? "Reunión: " : e.kind === "fecha" ? "Fecha: " : ""}${String(e.title ?? "")}`);
      }
      for (const t of today) {
        const m = toMin(t.time);
        bits.push(`${m != null ? fmt12(m) + " " : ""}${String(t.title ?? "")}`);
      }
      if (bits.length || late.length) {
        let text = `Tu día: ${bits.length ? bits.join(" · ") : "nada agendado para hoy"}`;
        if (late.length) text += `. Atrasadas: ${late.length}`;
        push(`d:${now.date}:${p.user_id}`, text + "." + link);
      }
    }

    // 2. Aviso antes de reuniones, bloques y tareas con hora (hoy o mañana, por si el aviso es de un día).
    if (prefs.before !== false) {
      for (const [date, offset] of [[now.date, 0], [tomorrow, 1440]] as const) {
        for (const e of inp.events) {
          const start = toMin(e.time);
          if (start == null || !occursOn(e, date)) continue;
          const notice = noticeOf(e, team);
          if (notice == null) continue;
          const left = offset + start - now.min;
          if (left <= 0 || left > notice) continue;
          if (!guestsOf(e, inp.people).some((g) => g.user_id === p.user_id)) continue;
          const what = e.kind === "reunion" ? "Reunión" : "En tu calendario";
          const meet = typeof e.meet === "string" && e.meet ? ` Entra aquí: ${e.meet}` : "";
          push(`e:${e.id}:${date}:${p.user_id}`, `${what} ${left >= 1440 ? "mañana" : "en " + leftText(left)} (${fmt12(start)}): ${String(e.title ?? "")}.${meet}`);
        }
        for (const t of inp.tasks) {
          if (!isOpen(t) || t.who !== p.name || t.due !== date) continue;
          const start = toMin(t.time);
          if (start == null) continue;
          const notice = noticeOf(t, team);
          if (notice == null) continue;
          const left = offset + start - now.min;
          if (left <= 0 || left > notice) continue;
          push(`t:${t.id}:${date}:${t.time}:${p.user_id}`, `Tarea ${left >= 1440 ? "mañana" : "en " + leftText(left)} (${fmt12(start)}): ${String(t.title ?? "")}.`);
        }
      }
    }

    // 3. Domingo: planear la semana.
    const sAt = toMin(team.sundayAt);
    if (prefs.sunday !== false && now.dow === 0 && sAt != null && now.min >= sAt && now.min < sAt + LATE_WINDOW) {
      push(`s:${now.date}:${p.user_id}`, `Es domingo de planear la semana. Abre el Calendario y toca Planear la semana.${link}`);
    }
  }
  return out;
}

function leftText(min: number): string {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60), m = min % 60;
  return m ? `${h} h ${m} min` : `${h} ${h === 1 ? "hora" : "horas"}`;
}

/** Quita del registro lo enviado hace más de `days` días. */
export function pruneSent(sent: Record<string, unknown>, nowIso: string, days = 3): Record<string, string> {
  const limit = Date.parse(nowIso) - days * 86400000;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(sent)) if (typeof v === "string" && Date.parse(v) >= limit) out[k] = v;
  return out;
}
