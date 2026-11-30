// Mi Tablón · servidor de avisos (Cloudflare Worker + D1)
// - Guarda los post-its de cada tablón.
// - Cada minuto mira qué avisos tocan y los manda al iPhone como notificación (Web Push).
// - Las claves de envío (VAPID) se crean solas la primera vez y se guardan en la base de datos.

const MIN = 60e3, HOUR = 60 * MIN;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS items (user TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, remind_at INTEGER, notified_at INTEGER, updated_at INTEGER, PRIMARY KEY (user, id))`,
  `CREATE INDEX IF NOT EXISTS items_due ON items (remind_at)`,
  `CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, user TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
];
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) schemaReady = env.DB.batch(SCHEMA.map((q) => env.DB.prepare(q))).catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

// ---------- utilidades ----------
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = (s) => { s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); };
const concat = (...arrs) => { const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0)); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };
async function sha256(s) { return b64u(await crypto.subtle.digest("SHA-256", enc.encode(s))); }

function cors(origin, env) {
  const allowed = (env.ALLOWED_ORIGINS || "*").split(",").map((x) => x.trim());
  const ok = allowed.includes("*") || allowed.includes(origin);
  return {
    "access-control-allow-origin": ok ? (allowed.includes("*") ? "*" : origin) : "null",
    "access-control-allow-methods": "GET,PUT,POST,DELETE,OPTIONS",
    "access-control-allow-headers": "authorization,content-type",
    "access-control-max-age": "86400",
  };
}
const json = (data, status, headers) => new Response(JSON.stringify(data), { status: status || 200, headers: { "content-type": "application/json", ...headers } });

// ---------- claves VAPID ----------
let vapidCache = null;
async function vapid(env) {
  if (vapidCache) return vapidCache;
  const row = await env.DB.prepare("SELECT v FROM config WHERE k = 'vapid'").first();
  let jwk;
  if (row) jwk = JSON.parse(row.v);
  else {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
    await env.DB.prepare("INSERT OR IGNORE INTO config (k, v) VALUES ('vapid', ?)").bind(JSON.stringify(jwk)).run();
    const again = await env.DB.prepare("SELECT v FROM config WHERE k = 'vapid'").first();
    jwk = JSON.parse(again.v);
  }
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const publicKey = b64u(concat(new Uint8Array([4]), fromB64u(jwk.x), fromB64u(jwk.y)));
  vapidCache = { key, publicKey };
  return vapidCache;
}
async function vapidAuth(env, endpoint) {
  const { key, publicKey } = await vapid(env);
  const aud = new URL(endpoint).origin;
  const header = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.CONTACT || "https://github.com" })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(header + "." + payload));
  return `vapid t=${header}.${payload}.${b64u(sig)}, k=${publicKey}`;
}

// ---------- cifrado del mensaje (RFC 8291, aes128gcm) ----------
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}
async function encryptPayload(sub, text) {
  const uaPublic = fromB64u(sub.p256dh);
  const authSecret = fromB64u(sub.auth);
  const local = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", local.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, local.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const plain = concat(enc.encode(text), new Uint8Array([2]));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, plain));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}
async function sendPush(env, sub, message) {
  const body = await encryptPayload(sub, JSON.stringify(message));
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      authorization: await vapidAuth(env, sub.endpoint),
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: "86400",
      urgency: "high",
      topic: (message.tag || "aviso").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "aviso",
    },
    body,
  });
  if (res.status === 404 || res.status === 410) {
    await env.DB.prepare("DELETE FROM subs WHERE endpoint = ?").bind(sub.endpoint).run();
  }
  return res.status;
}
async function pushToUser(env, user, message) {
  const { results } = await env.DB.prepare("SELECT endpoint, p256dh, auth FROM subs WHERE user = ?").bind(user).all();
  const out = [];
  for (const s of results) { try { out.push(await sendPush(env, s, message)); } catch (e) { out.push(String(e)); } }
  return out;
}

// ---------- fechas en la zona horaria del usuario (para repeticiones) ----------
function zoned(t, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { y: +p.year, mo: +p.month - 1, d: +p.day, h: +p.hour, mi: +p.minute };
}
function fromZoned(y, mo, d, h, mi, tz) {
  let guess = Date.UTC(y, mo, d, h, mi);
  for (let i = 0; i < 2; i++) {
    const z = zoned(guess, tz);
    const asUtc = Date.UTC(z.y, z.mo, z.d, z.h, z.mi);
    guess += Date.UTC(y, mo, d, h, mi) - asUtc;
  }
  return guess;
}
function nextRepeat(t, rep, tz) {
  tz = tz || "Europe/Madrid";
  let z = zoned(t, tz), next = t;
  let step = 0;
  do {
    step++;
    if (rep === "daily") next = fromZoned(z.y, z.mo, z.d + step, z.h, z.mi, tz);
    else if (rep === "weekly") next = fromZoned(z.y, z.mo, z.d + 7 * step, z.h, z.mi, tz);
    else if (rep === "monthly") next = fromZoned(z.y, z.mo + step, z.d, z.h, z.mi, tz);
    else return null;
  } while (next <= Date.now() && step < 1000);
  return next;
}

// ---------- texto de la notificación ----------
function messageFor(it, tz) {
  const when = it.at ?? it.remindAt;
  const fmt = new Intl.DateTimeFormat("es-ES", { timeZone: tz || "Europe/Madrid", hour: "2-digit", minute: "2-digit" });
  const dayFmt = new Intl.DateTimeFormat("es-ES", { timeZone: tz || "Europe/Madrid", weekday: "long", day: "numeric", month: "long" });
  let body = "";
  if (when && it.alertBefore) {
    const sameDay = dayFmt.format(new Date(when)) === dayFmt.format(new Date());
    body = (sameDay ? "Hoy a las " : dayFmt.format(new Date(when)) + " a las ") + fmt.format(new Date(when));
  } else if (when) body = "Ahora, " + fmt.format(new Date(when));
  if (it.place) body += (body ? " · " : "") + it.place;
  if (it.notes) body += (body ? "\n" : "") + it.notes.slice(0, 140);
  const prefix = it.kind === "cita" ? "📅 " : it.kind === "nota" ? "📝 " : "📌 ";
  return { title: prefix + it.title, body: body || "Recordatorio de Mi Tablón", tag: it.id, url: "./" };
}

// ---------- tarea programada: mandar los avisos que tocan ----------
async function sendDue(env) {
  await ensureSchema(env);
  const now = Date.now();
  const { results } = await env.DB.prepare(
    "SELECT user, id, data, remind_at FROM items WHERE remind_at IS NOT NULL AND remind_at <= ? AND (notified_at IS NULL OR notified_at <> remind_at) LIMIT 200"
  ).bind(now).all();
  for (const row of results) {
    const it = JSON.parse(row.data);
    if (!it.done && now - row.remind_at < 12 * HOUR) {
      await pushToUser(env, row.user, messageFor(it, it.tz));
    }
    // Marcar como avisado; si se repite, programar el siguiente.
    let next = { ...it, notifiedAt: row.remind_at };
    const when = it.at ?? it.remindAt;
    if (!it.done && it.repeat && when && when <= now) {
      const nextAt = nextRepeat(when, it.repeat, it.tz);
      next = { ...it, at: nextAt, remindAt: nextAt == null || it.alertBefore == null ? null : nextAt - it.alertBefore * MIN, notifiedAt: null, updatedAt: now };
    }
    await env.DB.prepare("UPDATE items SET data = ?, remind_at = ?, notified_at = ?, updated_at = ? WHERE user = ? AND id = ?")
      .bind(JSON.stringify(next), next.remindAt ?? null, next.notifiedAt ?? null, next.updatedAt || now, row.user, row.id).run();
  }
}

// ---------- API ----------
async function userFrom(req) {
  const m = (req.headers.get("authorization") || "").match(/^Bearer\s+([A-Za-z0-9_-]{24,128})$/);
  return m ? await sha256("tablon:" + m[1]) : null;
}

async function handle(req, env) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  if (path === "" || path === "/") return json({ ok: true, app: "Mi Tablón · avisos" });
  if (path === "/api/vapid") return json({ key: (await vapid(env)).publicKey });

  const user = await userFrom(req);
  if (!user) return json({ error: "Falta el código del tablón" }, 401);

  if (path === "/api/items" && req.method === "GET") {
    const { results } = await env.DB.prepare("SELECT data FROM items WHERE user = ?").bind(user).all();
    return json(results.map((r) => JSON.parse(r.data)));
  }
  let m = path.match(/^\/api\/items\/([A-Za-z0-9_-]{1,64})$/);
  if (m && req.method === "PUT") {
    const it = await req.json();
    if (!it || typeof it !== "object" || typeof it.title !== "string") return json({ error: "Post-it no válido" }, 400);
    it.id = m[1];
    const text = JSON.stringify(it);
    if (text.length > 20000) return json({ error: "Post-it demasiado grande" }, 413);
    const prev = await env.DB.prepare("SELECT updated_at FROM items WHERE user = ? AND id = ?").bind(user, it.id).first();
    if (prev && prev.updated_at && it.updatedAt && it.updatedAt < prev.updated_at) return json({ ok: true, stale: true });
    await env.DB.prepare("INSERT INTO items (user, id, data, remind_at, notified_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user, id) DO UPDATE SET data = excluded.data, remind_at = excluded.remind_at, notified_at = excluded.notified_at, updated_at = excluded.updated_at")
      .bind(user, it.id, text, typeof it.remindAt === "number" ? it.remindAt : null, typeof it.notifiedAt === "number" ? it.notifiedAt : null, it.updatedAt || Date.now()).run();
    return json({ ok: true });
  }
  if (m && req.method === "DELETE") {
    await env.DB.prepare("DELETE FROM items WHERE user = ? AND id = ?").bind(user, m[1]).run();
    return json({ ok: true });
  }
  if (path === "/api/subscribe" && req.method === "POST") {
    const sub = await req.json();
    const endpoint = sub?.endpoint, p256dh = sub?.keys?.p256dh, auth = sub?.keys?.auth;
    if (!endpoint || !/^https:\/\//.test(endpoint) || !p256dh || !auth) return json({ error: "Suscripción no válida" }, 400);
    await env.DB.prepare("INSERT INTO subs (endpoint, user, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (endpoint) DO UPDATE SET user = excluded.user, p256dh = excluded.p256dh, auth = excluded.auth")
      .bind(endpoint, user, p256dh, auth, Date.now()).run();
    return json({ ok: true });
  }
  if (path === "/api/test" && req.method === "POST") {
    const statuses = await pushToUser(env, user, { title: "📌 Mi Tablón", body: "¡Funciona! Así te llegarán tus avisos.", tag: "prueba", url: "./" });
    return json({ ok: statuses.some((s) => s === 201 || s === 200), statuses });
  }
  return json({ error: "No encontrado" }, 404);
}

export default {
  async fetch(req, env) {
    const h = cors(req.headers.get("origin") || "", env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
    try {
      await ensureSchema(env);
      const res = await handle(req, env);
      for (const [k, v] of Object.entries(h)) res.headers.set(k, v);
      return res;
    } catch (e) {
      return json({ error: "Error del servidor", detail: String(e && e.message || e) }, 500, h);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendDue(env));
  },
};
