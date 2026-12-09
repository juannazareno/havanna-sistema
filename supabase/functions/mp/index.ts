// Mercado Pago · SOLO LECTURA (función de Supabase).
// - La clave (MP_ACCESS_TOKEN) se guarda como secreto en Supabase: nunca viaja al navegador.
// - Esta función SOLO hace consultas GET a una lista fija de direcciones de Mercado Pago.
//   No tiene ninguna orden para cobrar, devolver, transferir ni mover plata.
// - Además puede PEDIR el "reporte de movimientos" de la cuenta (lo mismo que se baja a mano desde
//   Mercado Pago): pedirlo y configurar sus columnas no mueve plata.
// - Solo responde a Administración o a los dueños, con su clave del sistema.

const P = "hv1:";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const env = (k: string) => (globalThis as any).Deno?.env?.get(k) ?? (globalThis as any).process?.env?.[k];
const SB_URL = "https://nibdzgmeynkfuqoszorq.supabase.co";
const SB_PUB = "sb_publishable_U67S_zCeNpsRwxWZqpPpwQ_XPZQ4NUS";
const MP = "https://api.mercadopago.com";

/* Las ÚNICAS direcciones de Mercado Pago que esta función puede consultar (todas de lectura). */
const PERMITIDAS = [
  /^\/users\/me$/,                                   // de quién es la cuenta
  /^\/users\/\d+$/,                                  // datos públicos (apodo) de quien recibió una transferencia
  /^\/users\/\d+\/mercadopago_account\/balance$/,    // saldo disponible y a acreditar
  /^\/v1\/payments\/search\?[\w=&.:%+\-]*$/,         // lista de cobros y pagos
  /^\/users\/\d+\/stores\/search\?[\w=&]*$/,          // locales de la cuenta (para saber qué sucursal es)
  /^\/pos\?[\w=&]*$/,                                  // cajas / terminales de cada local
  /^\/v1\/account\/release_report\/config$/,          // ver la configuración del reporte de movimientos
  /^\/v1\/account\/release_report\/list$/,            // lista de reportes ya generados
  /^\/v1\/account\/release_report\/[\w.\-]+\.csv$/,   // descargar un reporte
];
/* Las ÚNICAS órdenes que no son de lectura: pedir el reporte y dejar configuradas sus columnas. Ninguna mueve plata. */
const REPORTE_POST = ["/v1/account/release_report", "/v1/account/release_report/config"];
const COLUMNAS = ["DATE", "SOURCE_ID", "EXTERNAL_REFERENCE", "RECORD_TYPE", "DESCRIPTION", "NET_CREDIT_AMOUNT", "NET_DEBIT_AMOUNT",
  "GROSS_AMOUNT", "MP_FEE_AMOUNT", "TAXES_AMOUNT", "BALANCE_AMOUNT", "PAYMENT_METHOD", "PAYMENT_METHOD_TYPE", "POS_ID", "STORE_ID", "STORE_NAME"];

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

/* única forma de hablar con Mercado Pago: GET y solo a las direcciones permitidas */
async function mpGet(path: string) {
  if (!PERMITIDAS.some((rx) => rx.test(path))) throw new Error("Consulta no permitida");
  const tok = env("MP_ACCESS_TOKEN");
  if (!tok) throw new Error("Falta la clave de Mercado Pago en Supabase");
  const base = env("TEST_MP_URL") || MP;
  const r = await fetch(base + path, { method: "GET", headers: { Authorization: `Bearer ${tok}` } });
  if (!r.ok) throw new Error(`Mercado Pago respondió ${r.status}`);
  return r.json();
}

/* pedir el reporte o configurarlo: solo esas dos direcciones y con un contenido armado acá (no viene de afuera) */
async function mpReporte(path: string, metodo: "POST" | "PUT", cuerpo: unknown) {
  if (!REPORTE_POST.includes(path)) throw new Error("Orden no permitida");
  const tok = env("MP_ACCESS_TOKEN");
  if (!tok) throw new Error("Falta la clave de Mercado Pago en Supabase");
  const base = env("TEST_MP_URL") || MP;
  const r = await fetch(base + path, { method: metodo, headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" }, body: JSON.stringify(cuerpo) });
  if (!r.ok) { const t = (await r.text()).replace(/APP_USR-[\w-]+/g, "").slice(0, 300); throw new Error(`Mercado Pago respondió ${r.status} (${metodo} ${path}): ${t}`); }
  return r.text();
}
const CONFIG = { columns: COLUMNAS.map((key) => ({ key })), file_name_prefix: "havanna-movimientos", display_timezone: "GMT-03",
  report_translation: "es", include_withdrawal_at_end: true, execute_after_withdrawal: false, check_available_balance: false, compensate_detail: false,
  notification_email_list: [], frequency: { hour: 0, type: "monthly", value: 1 } };

/* el reporte viene en CSV: lo pasamos a una lista */
function csv(txt: string) {
  const lineas = txt.replace(/\r/g, "").split("\n").filter((l) => l.trim());
  if (!lineas.length) return [];
  const sep = lineas[0].includes(";") ? ";" : ",";
  const partir = (l: string) => { const o: string[] = []; let c = "", q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === sep && !q) { o.push(c); c = ""; } else c += ch; } o.push(c); return o; };
  const cab = partir(lineas[0]).map((h) => h.trim().toUpperCase());
  return lineas.slice(1).map((l) => { const v = partir(l), o: any = {}; cab.forEach((h, i) => (o[h] = (v[i] ?? "").trim())); return o; });
}

const fecha = (s: unknown) => (typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);
const num = (v: unknown) => (typeof v === "number" && isFinite(v) ? v : Number(v) || 0);

/* de cada movimiento devolvemos solo lo necesario (sin mails ni datos personales de los clientes) */
function limpiar(p: any, sentido: "entra" | "sale") {
  const td = p.transaction_details || {};
  const fees = (p.fee_details || []).reduce((t: number, f: any) => t + num(f.amount), 0);
  const imp = (p.charges_details || []).filter((c: any) => c.type === "tax").reduce((t: number, c: any) => t + num(c.amounts?.original), 0);
  return {
    id: p.id, sentido,
    fecha: p.date_approved || p.date_created, creado: p.date_created, libera: p.money_release_date || null,
    estado: p.status, detalle: p.status_detail,
    monto: num(p.transaction_amount), neto: num(td.net_received_amount), comision: fees, impuestos: imp,
    medio: p.payment_method_id || "", tipo: p.payment_type_id || "", operacion: p.operation_type || "",
    descripcion: (p.description || "").slice(0, 120), referencia: (p.external_reference || "").slice(0, 60),
    caja: p.pos_id || null, local: p.store_id || null,
    terminal: p.point_of_interaction?.type || null,
    destino: sentido === "sale" ? (p.collector_id || p.collector?.id || null) : null,
  };
}

export async function atender(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Método no permitido" }, 405);
  let b: any;
  try { b = await req.json(); } catch { return json({ error: "Pedido inválido" }, 400); }

  // solo Administración o los dueños, con su clave del sistema
  const rol = String(b.rol || ""), pin = String(b.pin ?? "");
  if (rol !== "admin" && rol !== "dueno") return json({ error: "Solo Administración o los dueños" }, 403);
  const cfg = (await kvGet("cfg")) || {};
  const ok = String((cfg.pins || {})[rol] ?? "") === pin && pin !== "";
  if (!ok) return json({ error: "Clave incorrecta" }, 403);

  try {
    const accion = String(b.accion || "");
    if (accion === "resumen") {
      const me = await mpGet("/users/me");
      let saldo: any = null;
      try {
        const s = await mpGet(`/users/${Number(me.id)}/mercadopago_account/balance`);
        saldo = { disponible: num(s.available_balance), aAcreditar: num(s.unavailable_balance), total: num(s.total_amount) };
      } catch (e) { saldo = { error: String((e as Error).message) }; }
      return json({ cuenta: { id: me.id, nombre: me.nickname || me.first_name || "" }, saldo, ts: new Date().toISOString() });
    }
    if (accion === "movimientos") {
      const desde = fecha(b.desde), hasta = fecha(b.hasta);
      if (!desde || !hasta) return json({ error: "Fechas inválidas" }, 400);
      const me = await mpGet("/users/me");
      const ini = encodeURIComponent(`${desde}T00:00:00.000-03:00`), fin = encodeURIComponent(`${hasta}T23:59:59.999-03:00`);
      const todos: any[] = [];
      for (const [sentido, extra] of [["entra", ""], ["sale", `&payer.id=${Number(me.id)}`]] as const) {
        for (let off = 0; off < 2000; off += 100) {
          const q = `/v1/payments/search?sort=date_created&criteria=desc&range=date_created&begin_date=${ini}&end_date=${fin}&limit=100&offset=${off}${extra}`;
          const r = await mpGet(q);
          const res = r.results || [];
          res.forEach((p: any) => todos.push(limpiar(p, sentido)));
          if (res.length < 100) break;
        }
      }
      return json({ movimientos: todos, ts: new Date().toISOString() });
    }
    if (accion === "usuarios") {
      // a quién se le transfirió (otra cuenta de Mercado Pago): solo el apodo y el nombre públicos
      const ids = (Array.isArray(b.ids) ? b.ids : []).map((x: unknown) => Number(x)).filter((x: number) => Number.isInteger(x) && x > 0).slice(0, 40);
      const out: Record<string, string> = {};
      for (const id of [...new Set(ids)]) {
        try {
          const u = await mpGet(`/users/${id}`);
          const nom = [u.first_name, u.last_name].filter(Boolean).join(" ").trim();
          out[String(id)] = String(nom || u.nickname || "").slice(0, 80);
        } catch { out[String(id)] = ""; }
      }
      return json({ usuarios: out, ts: new Date().toISOString() });
    }
    if (accion === "locales") {
      const me = await mpGet("/users/me");
      const st = await mpGet(`/users/${Number(me.id)}/stores/search?limit=100`);
      const ps = await mpGet(`/pos?limit=100`);
      const locales = (st.results || []).map((x: any) => ({ id: String(x.id), nombre: String(x.name || "").slice(0, 80) }));
      const cajas = (ps.results || []).map((x: any) => ({ id: String(x.id), nombre: String(x.name || "").slice(0, 80), local: x.store_id ? String(x.store_id) : null }));
      return json({ locales, cajas, ts: new Date().toISOString() });
    }
    if (accion === "reporte_pedir") {
      const desde = fecha(b.desde), hasta = fecha(b.hasta);
      if (!desde || !hasta) return json({ error: "Fechas inválidas" }, 400);
      // si todavía no tiene la configuración con nuestras columnas, se la ponemos (no mueve plata)
      let cfgMp: any = null;
      try { cfgMp = await mpGet("/v1/account/release_report/config"); } catch { cfgMp = null; }
      const tiene = cfgMp && Array.isArray(cfgMp.columns) && COLUMNAS.every((k) => cfgMp.columns.some((c: any) => c.key === k));
      if (!tiene) await mpReporte("/v1/account/release_report/config", cfgMp ? "PUT" : "POST", CONFIG);
      await mpReporte("/v1/account/release_report", "POST", { begin_date: `${desde}T03:00:00Z`, end_date: `${hasta}T23:59:59Z` });
      return json({ ok: true, ts: new Date().toISOString() });
    }
    if (accion === "reporte_lista") {
      const l = await mpGet("/v1/account/release_report/list");
      const lista = (Array.isArray(l) ? l : []).filter((x: any) => /\.csv$/.test(String(x.file_name || ""))).map((x: any) => ({
        archivo: String(x.file_name), desde: x.begin_date, hasta: x.end_date, creado: x.date_created, estado: x.status || null }));
      const arr = Array.isArray(l) ? l : [];
      const control = { cantidad: arr.length, campos: arr[0] ? Object.keys(arr[0]) : [], nombres: arr.map((x: any) => String(x.file_name || "")).slice(0, 20) };
      return json({ lista, control, ts: new Date().toISOString() });
    }
    if (accion === "reporte_leer") {
      const f = String(b.archivo || "");
      if (!/^[\w.\-]+\.csv$/.test(f)) return json({ error: "Archivo inválido" }, 400);
      const tok = env("MP_ACCESS_TOKEN"), base = env("TEST_MP_URL") || MP, path = `/v1/account/release_report/${f}`;
      if (!PERMITIDAS.some((rx) => rx.test(path))) throw new Error("Consulta no permitida");
      const r = await fetch(base + path, { method: "GET", headers: { Authorization: `Bearer ${tok}` } });
      if (!r.ok) throw new Error(`Mercado Pago respondió ${r.status}`);
      const filas = csv(await r.text()).map((o: any) => ({
        fecha: o.DATE || "", id: o.SOURCE_ID || "", tipo: o.RECORD_TYPE || "", localNombre: String(o.STORE_NAME || "").slice(0, 60),
        descripcion: String(o.DESCRIPTION || "").slice(0, 120), referencia: String(o.EXTERNAL_REFERENCE || "").slice(0, 60),
        entra: num(o.NET_CREDIT_AMOUNT), sale: num(o.NET_DEBIT_AMOUNT), bruto: num(o.GROSS_AMOUNT),
        comision: num(o.MP_FEE_AMOUNT), impuestos: num(o.TAXES_AMOUNT), saldo: o.BALANCE_AMOUNT === "" || o.BALANCE_AMOUNT == null ? null : num(o.BALANCE_AMOUNT),
        medio: o.PAYMENT_METHOD || "", medioTipo: o.PAYMENT_METHOD_TYPE || "", caja: o.POS_ID || null, local: o.STORE_ID || null,
      }));
      return json({ filas, ts: new Date().toISOString() });
    }
    return json({ error: "Acción desconocida" }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message) }, 502);
  }
}

(globalThis as any).Deno?.serve?.(atender);
