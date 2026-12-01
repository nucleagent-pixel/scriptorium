import { describe, expect, it } from "vitest";
import { cleanPhone, dueReminders, localNow, occursOn, pruneSent, type Input } from "../src/reminders";
import { templateParam, waPayload } from "../src/whatsapp";
import type { Env } from "../src/env";

const people = [{ user_id: "u1", name: "Anyelita" }, { user_id: "u2", name: "NUCLEA" }];
const config = { people: { u1: { phone: "+57 300 123 4567" }, u2: { phone: "+57 311 000 0000", digest: false } } };

function base(over: Partial<Input> = {}): Input {
  return { now: { date: "2026-12-02", min: 7 * 60 + 5, dow: 3 }, config, people, tasks: [], events: [], sent: {}, appUrl: "https://app.test", ...over };
}

describe("hora local", () => {
  it("Bogotá es UTC-5", () => {
    expect(localNow(new Date("2026-12-06T22:30:00Z"))).toEqual({ date: "2026-12-06", min: 17 * 60 + 30, dow: 0 });
    expect(localNow(new Date("2026-12-07T03:00:00Z")).date).toBe("2026-12-06");
  });
});

describe("números", () => {
  it("limpia y valida", () => {
    expect(cleanPhone("+57 300 123 4567")).toBe("573001234567");
    expect(cleanPhone("123")).toBe("");
  });
});

describe("eventos que se repiten", () => {
  it("semanal y mensual", () => {
    expect(occursOn({ id: "e", date: "2026-11-04", repeat: "semanal" }, "2026-12-02")).toBe(true);
    expect(occursOn({ id: "e", date: "2026-11-04", repeat: "semanal" }, "2026-12-03")).toBe(false);
    expect(occursOn({ id: "e", date: "2026-11-02", repeat: "mensual" }, "2026-12-02")).toBe(true);
    expect(occursOn({ id: "e", date: "2026-12-05" }, "2026-12-02")).toBe(false);
  });
});

describe("resumen del día", () => {
  it("junta reuniones y tareas de hoy de cada persona", () => {
    const out = dueReminders(base({
      tasks: [
        { id: "t1", title: "Grabar videos", who: "Anyelita", due: "2026-12-02", time: "10:00", status: "Pendiente" },
        { id: "t2", title: "Vieja", who: "Anyelita", due: "2026-11-20", status: "En curso" },
        { id: "t3", title: "Hecha", who: "Anyelita", due: "2026-12-02", status: "Hecha" },
      ],
      events: [{ id: "e1", title: "Reunión semanal", kind: "reunion", date: "2026-11-25", repeat: "semanal", time: "09:00", guests: ["Anyelita", "NUCLEA"] }],
    }));
    const d = out.filter((o) => o.key.startsWith("d:"));
    expect(d).toHaveLength(1); // NUCLEA apagó el resumen
    expect(d[0].phone).toBe("573001234567");
    expect(d[0].text).toBe("Tu día: 9:00 a. m. Reunión: Reunión semanal · 10:00 a. m. Grabar videos. Atrasadas: 1. https://app.test/#calendario");
  });
  it("no se repite y no sale fuera de la ventana", () => {
    const tasks = [{ id: "t1", title: "X", who: "Anyelita", due: "2026-12-02", status: "Pendiente" }];
    expect(dueReminders(base({ tasks, sent: { "d:2026-12-02:u1": "x" } })).length).toBe(0);
    expect(dueReminders(base({ tasks, now: { date: "2026-12-02", min: 6 * 60, dow: 3 } })).length).toBe(0);
    expect(dueReminders(base({ tasks, now: { date: "2026-12-02", min: 11 * 60, dow: 3 } })).length).toBe(0);
  });
});

describe("avisos antes", () => {
  it("reunión 30 minutos antes, solo a invitados, con Meet", () => {
    const events = [{ id: "e1", title: "Revisión de campañas", kind: "reunion", date: "2026-12-02", time: "15:00", guests: ["NUCLEA"], meet: "https://meet.google.com/x" }];
    const now = { date: "2026-12-02", min: 14 * 60 + 35, dow: 3 };
    const out = dueReminders(base({ now, events }));
    expect(out).toHaveLength(1);
    expect(out[0].name).toBe("NUCLEA");
    expect(out[0].text).toBe("Reunión en 25 min (3:00 p. m.): Revisión de campañas. Entra aquí: https://meet.google.com/x");
    expect(dueReminders(base({ now: { ...now, min: 14 * 60 }, events })).length).toBe(0);
  });
  it("tarea con hora y aviso propio de un día", () => {
    const tasks = [{ id: "t1", title: "Subir campañas", who: "Anyelita", due: "2026-12-03", time: "09:00", aviso: "1440", status: "Pendiente" }];
    const out = dueReminders(base({ now: { date: "2026-12-02", min: 12 * 60, dow: 3 }, tasks }));
    expect(out.map((o) => o.text)).toEqual(["Tarea en 21 horas (9:00 a. m.): Subir campañas."]);
  });
  it("sin aviso", () => {
    const tasks = [{ id: "t1", title: "X", who: "Anyelita", due: "2026-12-02", time: "12:20", aviso: "no", status: "Pendiente" }];
    expect(dueReminders(base({ now: { date: "2026-12-02", min: 12 * 60, dow: 3 }, tasks })).length).toBe(0);
  });
});

describe("domingo", () => {
  it("recuerda planear la semana a todos los que tienen número", () => {
    const out = dueReminders(base({ now: { date: "2026-12-06", min: 17 * 60 + 2, dow: 0 } }));
    expect(out.map((o) => o.key)).toEqual(["s:2026-12-06:u1", "s:2026-12-06:u2"]);
  });
});

describe("mensaje de WhatsApp", () => {
  it("plantilla con 2 variables sin saltos de línea", () => {
    const p = waPayload({ WA_TEMPLATE: "recordatorio_scriptorium" } as Env, "57300", "Anyelita", "uno\ndos    tres") as { template: { components: { parameters: { text: string }[] }[] } };
    expect(p.template.components[0].parameters.map((x) => x.text)).toEqual(["Anyelita", "uno · dos tres"]);
    expect(templateParam("a".repeat(1000)).length).toBe(900);
  });
  it("limpia el registro viejo", () => {
    expect(pruneSent({ a: "2026-11-01T00:00:00Z", b: "2026-12-01T00:00:00Z" }, "2026-12-02T00:00:00Z")).toEqual({ b: "2026-12-01T00:00:00Z" });
  });
});
