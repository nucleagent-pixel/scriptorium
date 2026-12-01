import type { Env } from "./env";
import { approved, currentMember } from "./auth";
import { cachedRoas, cachedTotals, validRange } from "./roas";
import { handleMcp } from "./mcp";
import { syncProducts } from "./sync";
import { runReminders, saveWaSettings, sendTest, waSettings } from "./whatsapp";

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/api/health") return json({ ok: true, app: "scriptorium", mcp: true });

    // Conector de Claude (MCP): /mcp/<MCP_KEY> o /mcp con Authorization: Bearer <MCP_KEY>
    const mcp = path.match(/^\/mcp(?:\/([^/]+))?\/?$/);
    if (mcp) return handleMcp(req, env, mcp[1] ? decodeURIComponent(mcp[1]) : null);

    // Datos públicos que necesita la página para iniciar sesión con Supabase.
    if (path === "/api/config") {
      return json({ supabaseUrl: env.SUPABASE_URL, supabaseAnonKey: env.SUPABASE_ANON_KEY });
    }

    if (path.startsWith("/api/")) {
      // Mi ficha (la crea la primera vez que alguien entra).
      if (path === "/api/me") {
        const me = await currentMember(req, env, true);
        return me ? json(me) : json({ error: "Inicia sesión" }, 401);
      }

      const me = await currentMember(req, env);
      if (!me) return json({ error: "Inicia sesión" }, 401);
      if (!approved(me)) return json({ error: "Tu acceso está pendiente de aprobación" }, 403);

      // ROAS de los últimos 3 días por producto y país, leído del NUCLEA Dashboard.
      if (path === "/api/roas" && req.method === "GET") {
        return json(await cachedRoas(env, ctx));
      }

      // Ventas y facturación neta del equipo entre dos fechas, para las metas.
      if (path === "/api/ventas" && req.method === "GET") {
        const from = url.searchParams.get("from");
        const to = url.searchParams.get("to");
        if (!validRange(from, to)) return json({ error: "Fechas inválidas" }, 400);
        return json(await cachedTotals(env, ctx, from as string, to as string));
      }

      // URL del conector MCP para que el equipo lo agregue en Claude.
      if (path === "/api/mcp") {
        const ok = env.MCP_KEY && env.MCP_KEY.length >= 16;
        return json({ url: ok ? `${url.origin}/mcp/${encodeURIComponent(env.MCP_KEY as string)}` : null });
      }

      // Avisos por WhatsApp: mi número, qué avisos quiero y (admin) los horarios del equipo.
      if (path === "/api/whatsapp" && req.method === "GET") return json(await waSettings(env, me));
      if (path === "/api/whatsapp" && req.method === "POST") {
        let body: Record<string, unknown> = {};
        try { body = (await req.json()) as Record<string, unknown>; } catch { return json({ error: "JSON inválido" }, 400); }
        const r = await saveWaSettings(env, me, body);
        return r.ok ? json(await waSettings(env, me)) : json({ error: r.error }, 400);
      }
      if (path === "/api/whatsapp/test" && req.method === "POST") {
        const r = await sendTest(env, me);
        return r.ok ? json({ ok: true }) : json({ error: r.error }, 400);
      }

      return json({ error: "Ruta no encontrada" }, 404);
    }
    return env.ASSETS.fetch(req);
  },

  // Cada 5 minutos: recordatorios por WhatsApp. Cada hora: las ofertas nuevas del Dashboard aparecen como productos.
  async scheduled(c: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (c.cron === "*/5 * * * *") {
      ctx.waitUntil(runReminders(env, new Date(c.scheduledTime)).then((r) => { if (r.sent || r.failed) console.log("WhatsApp", JSON.stringify(r)); }).catch((e) => console.error("WhatsApp", e instanceof Error ? e.message : e)));
      return;
    }
    ctx.waitUntil(syncProducts(env).then((r) => console.log("Sync productos", JSON.stringify(r))).catch((e) => console.error("Sync productos", e instanceof Error ? e.message : e)));
  },
} satisfies ExportedHandler<Env>;
