// Free first-party daily HTML document-load counter for *.spawnapp.org (and custom domains).
// Writes are fire-and-forget via ctx.waitUntil; one UPSERT per counted request (D1 free tier).
// Unique visitors: SHA-256(daily random salt + IP + UA). Salt is kept for the current
// America/Chicago day only; raw IPs and user-agents are never stored.

const BOT_UA =
  /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|headless|lighthouse|monitor|curl|wget|python|go-http|uptime|render|healthcheck|pingdom|statuscake|scrapy|httpclient|libwww|okhttp|axios|node-fetch|undici|spawn-home-keepalive|googleother|bytespider|semrush|ahrefs|yandex|baidu|duckduck|applebot|petalbot|gptbot|claudebot|anthropic|chatgpt|perplexity|bingpreview/i;

/** YYYY-MM-DD in America/Chicago. */
export function chicagoDay(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export function isBot(ua) {
  const s = String(ua || "");
  return !s || BOT_UA.test(s);
}

/**
 * True when this response should count as one HTML document load.
 * Sec-Fetch-Dest: document, or GET whose response is text/html.
 * Skip HEAD, assets, JSON, redirects/3xx, 4xx/5xx.
 */
export function shouldCount(request, response) {
  if (request.method !== "GET") return false;
  const status = response.status | 0;
  if (status < 200 || status >= 300) return false;
  if (isBot(request.headers.get("user-agent"))) return false;
  const dest = (request.headers.get("sec-fetch-dest") || "").toLowerCase();
  if (dest && dest !== "document") return false;
  const ct = (response.headers.get("content-type") || "").toLowerCase();
  if (
    ct.includes("application/json") ||
    ct.includes("javascript") ||
    ct.includes("text/css") ||
    ct.includes("image/") ||
    ct.includes("font/") ||
    ct.includes("audio/") ||
    ct.includes("video/") ||
    ct.includes("octet-stream")
  ) {
    return false;
  }
  if (dest === "document") return true;
  return ct.includes("text/html");
}

export function clientIp(request) {
  if (!request || !request.headers) return "";
  const cf = request.headers.get("cf-connecting-ip");
  if (cf) return cf.trim().slice(0, 45);
  const xff = request.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim().slice(0, 45);
  const real = request.headers.get("x-real-ip");
  if (real) return real.trim().slice(0, 45);
  return "";
}

export async function visitorHash(salt, ip, ua) {
  const data = new TextEncoder().encode(String(salt || "") + "\0" + String(ip || "") + "\0" + String(ua || ""));
  const buf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomSalt() {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

let schemaReady = false;
let saltMem = null;
let saltDay = null;

export function _resetPageloadState() {
  schemaReady = false;
  saltMem = null;
  saltDay = null;
}

async function ensureSchema(db) {
  if (schemaReady || !db) return;
  await db.batch([
    db.prepare(
      "CREATE TABLE IF NOT EXISTS page_loads (day TEXT NOT NULL, host TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, host))"
    ),
    db.prepare("CREATE TABLE IF NOT EXISTS page_load_salts (day TEXT PRIMARY KEY, salt TEXT NOT NULL)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS page_load_visitors (day TEXT NOT NULL, host TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (day, host, hash))"
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS page_load_visitors_day_idx ON page_load_visitors (day)"),
  ]);
  schemaReady = true;
}

async function getSalt(db) {
  const day = chicagoDay();
  if (saltMem && saltDay === day) return saltMem;
  const generated = randomSalt();
  await db.prepare("INSERT INTO page_load_salts (day, salt) VALUES (?1, ?2) ON CONFLICT(day) DO NOTHING").bind(day, generated).run();
  const row = await db.prepare("SELECT salt FROM page_load_salts WHERE day = ?1").bind(day).first();
  saltMem = (row && row.salt) || generated;
  saltDay = day;
  try {
    await db.prepare("DELETE FROM page_load_salts WHERE day != ?1").bind(day).run();
  } catch (_) { /* ignore */ }
  return saltMem;
}

export async function recordPageLoad(env, host, request) {
  if (!env || !env.DB || !host) return false;
  await ensureSchema(env.DB);
  const day = chicagoDay();
  const h = String(host).toLowerCase().slice(0, 253);
  await env.DB.prepare(
    "INSERT INTO page_loads (day, host, count) VALUES (?1, ?2, 1) ON CONFLICT(day, host) DO UPDATE SET count = count + 1"
  )
    .bind(day, h)
    .run();
  if (request) {
    const salt = await getSalt(env.DB);
    const hash = await visitorHash(salt, clientIp(request), request.headers.get("user-agent") || "");
    await env.DB.prepare(
      "INSERT INTO page_load_visitors (day, host, hash) VALUES (?1, ?2, ?3) ON CONFLICT(day, host, hash) DO NOTHING"
    )
      .bind(day, h, hash)
      .run();
  }
  return true;
}

/** Schedule a count if the response qualifies; never blocks the response. */
export function maybeCount(ctx, env, request, response, host) {
  try {
    if (!shouldCount(request, response)) return false;
    ctx.waitUntil(recordPageLoad(env, host, request).catch(() => {}));
    return true;
  } catch (_) {
    return false;
  }
}
