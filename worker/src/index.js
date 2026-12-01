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
  `CREATE TABLE IF NOT EXISTS prefs (user TEXT PRIMARY KEY, data TEXT NOT NULL, last_summary TEXT)`,
  `CREATE TABLE IF NOT EXISTS cal_keys (key TEXT PRIMARY KEY, user TEXT NOT NULL UNIQUE, created_at INTEGER)`,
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
    },
    body,
  });
  // Guarda los últimos resultados (sin contenido del aviso) para poder ver qué responde Apple.
  try {
    const reason = res.ok ? "" : (await res.text()).slice(0, 200);
    const row = await env.DB.prepare("SELECT v FROM config WHERE k = 'envios'").first();
    const log = row ? JSON.parse(row.v) : [];
    log.unshift({ at: new Date().toISOString(), host: new URL(sub.endpoint).host, status: res.status, reason });
    await env.DB.prepare("INSERT INTO config (k, v) VALUES ('envios', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(log.slice(0, 15))).run();
  } catch {}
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
  if (when && when - Date.now() > MIN) {
    const sameDay = dayFmt.format(new Date(when)) === dayFmt.format(new Date());
    body = (sameDay ? "Hoy a las " : dayFmt.format(new Date(when)) + " a las ") + fmt.format(new Date(when));
  } else if (when) body = "Ahora, " + fmt.format(new Date(when));
  if (it.place) body += (body ? " · " : "") + it.place;
  if (it.notes) body += (body ? "\n" : "") + it.notes.slice(0, 140);
  const prefix = it.catEmoji ? it.catEmoji + " " : it.kind === "cita" ? "📅 " : it.kind === "nota" ? "📝 " : "📌 ";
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
    const R = row.remind_at, when = it.at ?? null;
    const alerts = when == null ? [R] : alertTimes(it, when);
    // Si en los datos remindAt no coincide con R, es la marca de «ya pasó, toca la siguiente vez»: no se avisa.
    if (!it.done && it.remindAt === R && now - R < 12 * HOUR) {
      await pushToUser(env, row.user, messageFor(it, it.tz));
    }
    // Después: el siguiente aviso de la misma cita, o (si se repite) la siguiente vez.
    let next = { ...it, notifiedAt: R }, col = R;
    const later = alerts.filter((t) => t > R);
    if (!it.done && later.length) {
      next = { ...it, remindAt: later[0], notifiedAt: R, updatedAt: now }; col = later[0];
    } else if (!it.done && it.repeat && when != null) {
      if (when > R) col = when; // espera a que pase la hora y entonces pasa a la siguiente vez (sin avisar)
      else {
        const nextAt = nextRepeat(when, it.repeat, it.tz);
        next = { ...it, at: nextAt, remindAt: firstAlert(it, nextAt), notifiedAt: null, updatedAt: now };
        if (Array.isArray(it.checklist)) next.checklist = it.checklist.map((c) => ({ ...c, done: false })); col = next.remindAt;
      }
    }
    await env.DB.prepare("UPDATE items SET data = ?, remind_at = ?, notified_at = ?, updated_at = ? WHERE user = ? AND id = ?")
      .bind(JSON.stringify(next), col ?? null, col == null || col === next.remindAt ? next.notifiedAt ?? null : R, next.updatedAt || now, row.user, row.id).run();
  }
}
// Horas de los avisos de un post-it (puede tener dos: p. ej. un día antes y una hora antes).
function alertTimes(it, when) {
  return [...new Set([it.alertBefore, it.alert2].filter((x) => typeof x === "number" && x >= 0).map((x) => when - x * MIN))].sort((a, b) => a - b);
}
function firstAlert(it, when) {
  if (when == null) return null;
  const ts = alertTimes(it, when);
  return ts.length ? ts.find((t) => t > Date.now()) ?? ts[ts.length - 1] : null;
}

// ---------- Resumen de cada mañana ----------
const DEFAULT_PREFS = { summary: true, summaryTime: "08:30", tz: "Europe/Madrid", name: "" };
function validTz(tz) { try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; } }
async function getPrefs(env, user) {
  const row = await env.DB.prepare("SELECT data FROM prefs WHERE user = ?").bind(user).first();
  return { ...DEFAULT_PREFS, ...(row ? JSON.parse(row.data) : {}) };
}
// Lo que toca hoy (en la zona del usuario), contando las repeticiones.
function todayItems(items, tz) {
  const z = zoned(Date.now(), tz);
  const start = fromZoned(z.y, z.mo, z.d, 0, 0, tz), end = fromZoned(z.y, z.mo, z.d + 1, 0, 0, tz);
  const out = [];
  for (const it of items) {
    const when = it.at ?? it.remindAt;
    if (!when || it.done || it.kind === "nota") continue;
    let t = null;
    if (when >= start && when < end) t = when;
    else if (it.repeat && when < start) {
      const w = zoned(when, tz);
      const dow = (y, mo, d) => new Date(Date.UTC(y, mo, d)).getUTCDay();
      const hit = it.repeat === "daily" || (it.repeat === "weekly" && dow(w.y, w.mo, w.d) === dow(z.y, z.mo, z.d)) || (it.repeat === "monthly" && w.d === z.d);
      if (hit) t = fromZoned(z.y, z.mo, z.d, w.h, w.mi, tz);
    }
    if (t != null) out.push({ t, it });
  }
  return out.sort((a, b) => a.t - b.t);
}
function summaryMessage(list, prefs) {
  const fmt = new Intl.DateTimeFormat("es-ES", { timeZone: prefs.tz, hour: "2-digit", minute: "2-digit" });
  const hello = "☀️ Buenos días" + (prefs.name ? ", " + prefs.name : "");
  if (!list.length) return { title: hello, body: "Hoy no tienes nada apuntado. ¡Día libre!", tag: "resumen", url: "./" };
  const lines = list.slice(0, 6).map(({ t, it }) => fmt.format(new Date(t)) + " " + (it.catEmoji ? it.catEmoji + " " : it.kind === "cita" ? "📅 " : "📌 ") + it.title);
  if (list.length > 6) lines.push("y " + (list.length - 6) + " más");
  const n = list.length === 1 ? "Hoy tienes 1 cosa:" : `Hoy tienes ${list.length} cosas:`;
  return { title: hello, body: n + "\n" + lines.join("\n"), tag: "resumen", url: "./" };
}
async function sendSummaries(env) {
  const { results: subsUsers } = await env.DB.prepare("SELECT DISTINCT user FROM subs").all();
  for (const { user } of subsUsers) {
    const row = await env.DB.prepare("SELECT data, last_summary FROM prefs WHERE user = ?").bind(user).first();
    const prefs = { ...DEFAULT_PREFS, ...(row ? JSON.parse(row.data) : {}) };
    if (!prefs.summary) continue;
    const z = zoned(Date.now(), prefs.tz);
    const today = `${z.y}-${z.mo + 1}-${z.d}`;
    if (row?.last_summary === today) continue;
    const [h, m] = prefs.summaryTime.split(":").map(Number);
    const mins = z.h * 60 + z.mi - (h * 60 + m);
    if (mins < 0 || mins > 30) continue; // si el servidor se lo salta más de media hora, ese día no se manda
    const { results } = await env.DB.prepare("SELECT data FROM items WHERE user = ?").bind(user).all();
    await env.DB.prepare("INSERT INTO prefs (user, data, last_summary) VALUES (?, ?, ?) ON CONFLICT (user) DO UPDATE SET last_summary = excluded.last_summary")
      .bind(user, JSON.stringify(prefs), today).run();
    await pushToUser(env, user, summaryMessage(todayItems(results.map((r) => JSON.parse(r.data)), prefs.tz), prefs));
  }
}

// ---------- Calendario (suscripción .ics para el Calendario del iPhone) ----------
function icsText(s) { return String(s || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n"); }
function icsDate(t) { return new Date(t).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""); }
function icsLocal(t, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return `${p.year}${p.month}${p.day}T${p.hour}${p.minute}${p.second}`;
}
function fold(line) {
  // Las líneas de un .ics no deben pasar de 75 bytes: se parten y se sigue con un espacio.
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const out = []; let cur = "", curLen = 0, limit = 75;
  for (const ch of line) {
    const l = new TextEncoder().encode(ch).length;
    if (curLen + l > limit) { out.push(cur); cur = " "; curLen = 1; limit = 75; }
    cur += ch; curLen += l;
  }
  out.push(cur);
  return out.join("\r\n");
}
function buildIcs(items) {
  const now = icsDate(Date.now());
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Mi Tablon//ES", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "X-WR-CALNAME:Mi Tablón", "X-WR-TIMEZONE:Europe/Madrid", "REFRESH-INTERVAL;VALUE=DURATION:PT15M", "X-PUBLISHED-TTL:PT15M",
  ];
  for (const it of items) {
    const when = it.at ?? it.remindAt;
    if (!when || it.kind === "nota" || it.done) continue;
    const dur = it.kind === "cita" ? 60 : 30;
    const prefix = it.catEmoji ? it.catEmoji + " " : it.kind === "cita" ? "📅 " : "📌 ";
    lines.push("BEGIN:VEVENT");
    lines.push("UID:" + it.id + "@mi-tablon");
    lines.push("DTSTAMP:" + now);
    lines.push("LAST-MODIFIED:" + icsDate(it.updatedAt || Date.now()));
    const rr = { daily: "DAILY", weekly: "WEEKLY", monthly: "MONTHLY" }[it.repeat];
    if (rr) {
      // Las repeticiones van en hora local para que no se muevan con el cambio de hora.
      let tz = it.tz || "Europe/Madrid";
      try { new Intl.DateTimeFormat("en", { timeZone: tz }); } catch { tz = "Europe/Madrid"; }
      lines.push(`DTSTART;TZID=${tz}:` + icsLocal(when, tz));
      lines.push(`DTEND;TZID=${tz}:` + icsLocal(when + dur * MIN, tz));
    } else {
      lines.push("DTSTART:" + icsDate(when));
      lines.push("DTEND:" + icsDate(when + dur * MIN));
    }
    lines.push("SUMMARY:" + icsText(prefix + it.title));
    if (it.place) lines.push("LOCATION:" + icsText(it.place));
    const desc = [it.notes || "", ...(Array.isArray(it.checklist) ? it.checklist.map((c) => (c.done ? "☑ " : "☐ ") + c.text) : [])].filter(Boolean).join("\n");
    if (desc) lines.push("DESCRIPTION:" + icsText(desc));
    if (rr) lines.push("RRULE:FREQ=" + rr);
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}
async function calendarKey(env, user, renew) {
  if (!renew) {
    const row = await env.DB.prepare("SELECT key FROM cal_keys WHERE user = ?").bind(user).first();
    if (row) return row.key;
  }
  const key = b64u(crypto.getRandomValues(new Uint8Array(24)));
  await env.DB.prepare("INSERT INTO cal_keys (key, user, created_at) VALUES (?, ?, ?) ON CONFLICT (user) DO UPDATE SET key = excluded.key, created_at = excluded.created_at")
    .bind(key, user, Date.now()).run();
  return key;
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

  // Calendario: va sin cabecera de acceso (el Calendario del iPhone no puede mandarla);
  // la protege una clave larga al azar que solo sirve para leer y que se puede cambiar.
  const cm = path.match(/^\/cal\/([A-Za-z0-9_-]{24,64})\.ics$/);
  if (cm) {
    const row = await env.DB.prepare("SELECT user FROM cal_keys WHERE key = ?").bind(cm[1]).first();
    if (!row) return new Response("No encontrado", { status: 404 });
    const { results } = await env.DB.prepare("SELECT data FROM items WHERE user = ?").bind(row.user).all();
    return new Response(buildIcs(results.map((r) => JSON.parse(r.data))), {
      headers: { "content-type": "text/calendar; charset=utf-8", "cache-control": "no-cache", "content-disposition": "inline; filename=mi-tablon.ics" },
    });
  }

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
  if (path === "/api/prefs" && req.method === "GET") return json(await getPrefs(env, user));
  if (path === "/api/prefs" && req.method === "PUT") {
    const b = await req.json().catch(() => ({}));
    const p = await getPrefs(env, user);
    if (typeof b.summary === "boolean") p.summary = b.summary;
    if (typeof b.summaryTime === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(b.summaryTime)) p.summaryTime = b.summaryTime;
    if (typeof b.tz === "string" && validTz(b.tz)) p.tz = b.tz;
    if (typeof b.name === "string") p.name = b.name.slice(0, 40);
    await env.DB.prepare("INSERT INTO prefs (user, data) VALUES (?, ?) ON CONFLICT (user) DO UPDATE SET data = excluded.data").bind(user, JSON.stringify(p)).run();
    return json(p);
  }
  if (path === "/api/calendar" && (req.method === "GET" || req.method === "POST")) {
    const key = await calendarKey(env, user, req.method === "POST");
    return json({ url: url.origin + "/cal/" + key + ".ics" });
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
    ctx.waitUntil(sendDue(env).then(() => sendSummaries(env)));
  },
};
