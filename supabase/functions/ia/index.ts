// Asistente IA del sistema Havanna (función de Supabase).
// - La clave de la IA (ANTHROPIC_API_KEY) se guarda como secreto en Supabase: nunca viaja al navegador.
// - Controla el tope de gasto por área y por mes, y registra cada pregunta.
// - El sistema le manda solo los datos que esa área ya puede ver (el filtro se hace antes, en el sistema).

const P = "hv1:";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
// Precios por millón de tokens (USD). Se pueden ajustar desde la configuración (cfg:ia.precios).
const PRECIOS_DEF = { in: 1, out: 5, cacheW: 1.25, cacheR: 0.1 };
const MODELO_DEF = "claude-haiku-5-5";
const MAX_CHARS = 120000; // límite de lo que se manda por pregunta (manual + datos + charla)

const env = (k: string) => (globalThis as any).Deno?.env?.get(k) ?? (globalThis as any).process?.env?.[k];
// La base se usa con la misma clave pública que usa el sistema (la tabla kv es la del sistema).
const SB_URL = "https://nibdzgmeynkfuqoszorq.supabase.co";
const SB_PUB = "sb_publishable_U67S_zCeNpsRwxWZqpPpwQ_XPZQ4NUS";

function json(o: unknown, status = 200) {
  return new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

async function kvGet(k: string) {
  const url = env("TEST_SB_URL") || SB_URL, key = SB_PUB;
  const r = await fetch(`${url}/rest/v1/kv?key=eq.${encodeURIComponent(P + k)}&select=value`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  if (!r.ok) throw new Error("No se pudo leer la base de datos");
  const a = await r.json();
  return a.length ? JSON.parse(a[0].value) : null;
}
async function kvSet(k: string, v: unknown) {
  const url = env("TEST_SB_URL") || SB_URL, key = SB_PUB;
  const r = await fetch(`${url}/rest/v1/kv`, {
    method: "POST",
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates" },
    body: JSON.stringify({ key: P + k, value: JSON.stringify(v), updated_at: new Date().toISOString() }),
  });
  if (!r.ok) throw new Error("No se pudo guardar en la base de datos");
}

const mesAR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 7);

export async function atender(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Método no permitido" }, 405);
  let b: any;
  try { b = await req.json(); } catch { return json({ error: "Pedido inválido" }, 400); }
  const rol = String(b.rol || ""), nombre = String(b.nombre || ""), sistema = String(b.sistema || "");
  const mensajes = Array.isArray(b.mensajes) ? b.mensajes.slice(-12) : [];
  const herramientas = Array.isArray(b.herramientas) ? b.herramientas : [];
  if (!rol || !mensajes.length) return json({ error: "Falta la pregunta" }, 400);

  const cfg = (await kvGet("cfg:ia")) || {};
  const area = (cfg.areas || {})[rol];
  if (!area || !area.activo) return json({ error: "El asistente no está habilitado para tu área." }, 403);
  const largo = sistema.length + JSON.stringify(mensajes).length;
  if (largo > MAX_CHARS) return json({ error: "La consulta es demasiado larga. Probá con una pregunta más corta." }, 413);

  const mes = mesAR(), kUso = `iauso:${mes}`;
  const uso = (await kvGet(kUso)) || {};
  const u = uso[rol] || { usd: 0, n: 0 };
  const tope = Number(area.tope || 0);
  if (tope > 0 && u.usd >= tope) return json({ error: `Tu área llegó al límite del mes (USD ${tope}). Vuelve a funcionar el 1° del mes que viene.`, tope: true }, 429);
  const porDia = Number(area.porDia || 0);
  const hoy = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  if (porDia > 0 && u.dia === hoy && (u.nDia || 0) >= porDia) return json({ error: `Llegaste al máximo de ${porDia} consultas por día.`, tope: true }, 429);

  const apiKey = env("ANTHROPIC_API_KEY");
  if (!apiKey) return json({ error: "Falta configurar la clave de la IA." }, 500);
  const modelo = area.modelo || cfg.modelo || MODELO_DEF;
  const cuerpo: any = {
    model: modelo,
    max_tokens: 1500,
    system: [{ type: "text", text: sistema, cache_control: { type: "ephemeral" } }],
    messages: mensajes.map((m: any) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content || "") })),
  };
  if (herramientas.length) cuerpo.tools = herramientas;
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify(cuerpo),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = d?.error?.message || "error";
    return json({ error: /credit|balance|billing/i.test(msg) ? "Se terminó el crédito de la IA. Avisale a Juan." : "La IA no pudo responder: " + msg }, 502);
  }
  const texto = (d.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim();
  const tools = (d.content || []).filter((c: any) => c.type === "tool_use").slice(0, 6).map((c: any) => ({ name: c.name, input: c.input }));
  const tool = tools[0] || null;
  const pr = { ...PRECIOS_DEF, ...(cfg.precios || {}) };
  const us = d.usage || {};
  const usd = ((us.input_tokens || 0) * pr.in + (us.output_tokens || 0) * pr.out +
    (us.cache_creation_input_tokens || 0) * pr.cacheW + (us.cache_read_input_tokens || 0) * pr.cacheR) / 1e6;

  // uso del mes (se vuelve a leer justo antes de guardar para no pisar otras consultas)
  const uso2 = (await kvGet(kUso)) || {};
  const u2 = uso2[rol] || { usd: 0, n: 0 };
  u2.usd = Math.round((u2.usd + usd) * 1e6) / 1e6; u2.n = (u2.n || 0) + 1;
  if (u2.dia !== hoy) { u2.dia = hoy; u2.nDia = 0; } u2.nDia = (u2.nDia || 0) + 1;
  uso2[rol] = u2;
  await kvSet(kUso, uso2);
  const ts = new Date().toISOString();
  const ultima = String(mensajes[mensajes.length - 1]?.content || "");
  await kvSet(`ialog:${rol}:${ts}`, {
    rol, nombre, ts, pregunta: ultima.slice(0, 4000), respuesta: texto.slice(0, 8000),
    herramienta: tool, herramientas: tools, usd: Math.round(usd * 1e6) / 1e6, modelo,
  });
  return json({ texto, herramienta: tool, herramientas: tools, usd, usoMes: u2.usd, tope });
}

(globalThis as any).Deno?.serve?.(atender);
