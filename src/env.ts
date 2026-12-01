export interface Env {
  ASSETS: Fetcher;
  // Supabase de Scriptorium (login y datos del equipo).
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  // Supabase del NUCLEA Dashboard (para leer el ROAS). Si no se ponen, se usa el mismo de arriba.
  DASH_SUPABASE_URL?: string;
  DASH_SUPABASE_KEY?: string;
  // Fecha desde la que cuenta el ROAS (YYYY-MM-DD). La ventana es de 3 días pero no empieza antes.
  ROAS_START?: string;
  // Clave del conector MCP para Claude (larga y aleatoria).
  MCP_KEY?: string;
  // WhatsApp Cloud API (Meta) para los recordatorios.
  WA_TOKEN?: string;
  WA_PHONE_ID?: string;
  // Plantilla aprobada con 2 variables: {{1}} nombre y {{2}} recordatorio. Sin ella se manda texto libre.
  WA_TEMPLATE?: string;
  WA_LANG?: string;
  WA_TZ?: string;
  // Dirección de la app, para poner el enlace en los mensajes.
  APP_URL?: string;
}
