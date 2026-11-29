"use strict";

/**
 * Free first-party daily HTML document-load counter.
 * Batches in memory and UPSERTs into D1 every ~45s so writes stay cheap.
 * Never awaited on the request path; flush errors are swallowed.
 *
 * Unique visitors: SHA-256(daily random salt + IP + user-agent). The salt
 * lives in D1 for the current America/Chicago day only, then is deleted, so
 * raw IPs and user-agents are never stored. Hashes are kept so daily uniques
 * survive redeploys the same way page-load counts do.
 */

const crypto = require("crypto");

const FLUSH_MS = 45 * 1000;
const BOT_UA =
  /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|headless|lighthouse|monitor|curl|wget|python|go-http|uptime|render|healthcheck|pingdom|statuscake|scrapy|httpclient|libwww|okhttp|axios|node-fetch|undici|spawn-home-keepalive|googleother|bytespider|semrush|ahrefs|yandex|baidu|duckduck|applebot|petalbot|gptbot|claudebot|anthropic|chatgpt|perplexity|bingpreview/i;

/** YYYY-MM-DD in America/Chicago. */
function chicagoDay(date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date || new Date());
}

function chicagoDayOffset(daysAgo) {
  /* Walk back ~N days from now, then format in Chicago so DST boundaries stay correct. */
  const base = Date.now() - (daysAgo || 0) * 86400000;
  return chicagoDay(new Date(base));
}

function daysList(n) {
  const out = [];
  const nDays = Math.max(1, Math.min(90, Number(n) || 2));
  for (let i = 0; i < nDays; i++) out.push(chicagoDayOffset(i));
  return out;
}

function hostOf(req) {
  return String(req.headers.host || "")
    .toLowerCase()
    .split(":")[0]
    .slice(0, 253);
}

function isBot(ua) {
  const s = String(ua || "");
  return !s || BOT_UA.test(s);
}

/**
 * Client IP as seen by Render or Cloudflare. First X-Forwarded-For hop
 * when no platform header is present. Never stored; only hashed.
 */
function clientIp(req) {
  const headers = (req && req.headers) || {};
  const cf = headers["cf-connecting-ip"];
  if (cf) return String(cf).trim().slice(0, 45);
  const xff = headers["x-forwarded-for"];
  if (xff) return String(xff).split(",")[0].trim().slice(0, 45);
  const real = headers["x-real-ip"];
  if (real) return String(real).trim().slice(0, 45);
  const addr = req && req.socket && req.socket.remoteAddress;
  return String(addr || "").replace(/^::ffff:/, "").slice(0, 45);
}

function visitorHash(salt, ip, ua) {
  return crypto
    .createHash("sha256")
    .update(String(salt || ""))
    .update("\0")
    .update(String(ip || ""))
    .update("\0")
    .update(String(ua || ""))
    .digest("hex");
}

function randomSalt() {
  return crypto.randomBytes(32).toString("hex");
}

/**
 * Count only successful HTML document loads.
 * Prefer Sec-Fetch-Dest: document; else a GET whose response Content-Type is text/html.
 * Skip HEAD, assets, API/JSON, redirects/3xx, and 4xx/5xx.
 */
function shouldCount(req, res) {
  if (req.method !== "GET") return false;
  const status = res.statusCode | 0;
  if (status < 200 || status >= 300) return false;
  if (isBot(req.headers["user-agent"])) return false;
  const dest = String(req.headers["sec-fetch-dest"] || "").toLowerCase();
  if (dest && dest !== "document") return false;
  const ct = String(res.getHeader("content-type") || "").toLowerCase();
  if (ct.includes("application/json") || ct.includes("javascript") || ct.includes("text/css") || ct.includes("image/") || ct.includes("font/") || ct.includes("audio/") || ct.includes("video/") || ct.includes("octet-stream")) {
    return false;
  }
  if (dest === "document") return true;
  return ct.includes("text/html");
}

function timingSafeEqualStr(a, b) {
  const aa = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (aa.length !== bb.length) {
    /* Still burn a compare so length mismatch isn't free. */
    const pad = Buffer.alloc(aa.length || 1);
    try { crypto.timingSafeEqual(aa.length ? aa : pad, pad); } catch (_) { /* ignore */ }
    return false;
  }
  return crypto.timingSafeEqual(aa, bb);
}

function create(opts) {
  const getPool = opts.getPool; /* () => d1 pool | null */
  const pending = new Map(); /* `${day}\0${host}` -> n */
  const pendingVisitors = new Set(); /* `${day}\0${host}\0${hash}` */
  const seenUniques = new Set(); /* `${day}\0${host}\0${hash}` already flushed or queued today */
  let timer = null;
  let flushing = false;
  let saltMem = null;
  let saltDay = null;
  let saltPromise = null;

  function bump(host) {
    if (!host) return;
    const key = chicagoDay() + "\0" + host;
    pending.set(key, (pending.get(key) || 0) + 1);
  }

  async function getSalt() {
    const day = chicagoDay();
    if (saltMem && saltDay === day) return saltMem;
    if (saltPromise && saltDay === day) return saltPromise;
    saltDay = day;
    saltPromise = (async function () {
      const generated = randomSalt();
      const pool = typeof getPool === "function" ? getPool() : null;
      if (pool && typeof pool.query === "function") {
        try {
          await pool.query(
            "INSERT INTO page_load_salts (day, salt) VALUES ($1, $2) ON CONFLICT(day) DO NOTHING",
            [day, generated]
          );
          const r = await pool.query("SELECT salt FROM page_load_salts WHERE day = $1", [day]);
          const found = r && r.rows && r.rows[0] && r.rows[0].salt;
          if (found) {
            saltMem = String(found);
            saltDay = day;
            if (typeof pool.query === "function") {
              pool.query("DELETE FROM page_load_salts WHERE day <> $1", [day]).catch(function () { /* ignore */ });
            }
            return saltMem;
          }
        } catch (err) {
          console.warn("[pageloads] salt query failed", err && err.message);
        }
      }
      if (!(saltMem && saltDay === day)) {
        saltMem = generated;
        saltDay = day;
      }
      return saltMem;
    })();
    try {
      return await saltPromise;
    } finally {
      if (saltDay === day) saltPromise = null;
    }
  }

  async function recordUnique(host, ip, ua) {
    if (!host) return false;
    try {
      const day = chicagoDay();
      const salt = await getSalt();
      const hash = visitorHash(salt, ip, ua);
      const key = day + "\0" + host + "\0" + hash;
      if (seenUniques.has(key)) return false;
      seenUniques.add(key);
      pendingVisitors.add(key);
      /* Drop yesterday's in-memory seen set so it cannot grow without bound. */
      if (seenUniques.size > 4000) {
        for (const k of seenUniques) {
          if (!k.startsWith(day + "\0")) seenUniques.delete(k);
        }
      }
      return true;
    } catch (err) {
      console.warn("[pageloads] unique hash failed", err && err.message);
      return false;
    }
  }

  async function flush() {
    if (flushing || (pending.size === 0 && pendingVisitors.size === 0)) return;
    const pool = typeof getPool === "function" ? getPool() : null;
    if (!pool || typeof pool.batch !== "function") return;
    flushing = true;
    const entries = Array.from(pending.entries());
    const visitors = Array.from(pendingVisitors);
    pending.clear();
    pendingVisitors.clear();
    try {
      const stmts = entries.map(function (pair) {
        const parts = pair[0].split("\0");
        const day = parts[0];
        const host = parts[1];
        const n = pair[1];
        return {
          raw: true,
          sql:
            "INSERT INTO page_loads (day, host, count) VALUES (?1, ?2, ?3) " +
            "ON CONFLICT(day, host) DO UPDATE SET count = count + ?3",
          params: [day, host, n],
        };
      });
      for (const key of visitors) {
        const parts = key.split("\0");
        stmts.push({
          raw: true,
          sql:
            "INSERT INTO page_load_visitors (day, host, hash) VALUES (?1, ?2, ?3) " +
            "ON CONFLICT(day, host, hash) DO NOTHING",
          params: [parts[0], parts[1], parts[2]],
        });
      }
      if (stmts.length) await pool.batch(stmts);
    } catch (err) {
      /* Re-queue so a transient D1 blip doesn't drop the batch forever. */
      for (const [k, n] of entries) pending.set(k, (pending.get(k) || 0) + n);
      for (const k of visitors) pendingVisitors.add(k);
      console.warn("[pageloads] flush failed", err && err.message);
    } finally {
      flushing = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(function () {
      flush().catch(function () { /* ignore */ });
    }, FLUSH_MS);
    if (timer.unref) timer.unref();
    /* Best-effort flush on shutdown. */
    const stop = function () {
      flush().catch(function () { /* ignore */ });
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  }

  function middleware(req, res, next) {
    res.on("finish", function () {
      try {
        if (!shouldCount(req, res)) return;
        const host = hostOf(req);
        bump(host);
        recordUnique(host, clientIp(req), req.headers["user-agent"]).catch(function () { /* ignore */ });
      } catch (_) { /* never break responses */ }
    });
    next();
  }

  function checkAdmin(req) {
    const expected = process.env.PAGELOADS_ADMIN_KEY || "";
    if (!expected) return false;
    const header = req.headers["x-spawn-admin-key"];
    const provided = typeof header === "string" ? header : "";
    return timingSafeEqualStr(provided, expected);
  }

  async function queryLocal(days) {
    const empty = { loads: [], uniqueHosts: [], uniqueDays: [] };
    const pool = typeof getPool === "function" ? getPool() : null;
    if (!pool) return empty;
    const ph = days.map(function (_, i) { return "$" + (i + 1); }).join(",");
    try {
      const loadsR = await pool.query(
        "SELECT day, host, count FROM page_loads WHERE day IN (" + ph + ") ORDER BY day DESC, host ASC",
        days
      );
      let uniqueHosts = [];
      let uniqueDays = [];
      try {
        const hostsR = await pool.query(
          "SELECT day, host, COUNT(*) AS uniques FROM page_load_visitors WHERE day IN (" + ph + ") GROUP BY day, host",
          days
        );
        const daysR = await pool.query(
          "SELECT day, COUNT(DISTINCT hash) AS uniques FROM page_load_visitors WHERE day IN (" + ph + ") GROUP BY day",
          days
        );
        uniqueHosts = (hostsR.rows || []).map(function (row) {
          return { day: row.day, host: row.host, uniques: Number(row.uniques) || 0, source: "spawn-app" };
        });
        uniqueDays = (daysR.rows || []).map(function (row) {
          return { day: row.day, uniques: Number(row.uniques) || 0, source: "spawn-app" };
        });
      } catch (err) {
        console.warn("[pageloads] local unique query failed", err && err.message);
      }
      return {
        loads: (loadsR.rows || []).map(function (row) {
          return { day: row.day, host: row.host, count: Number(row.count) || 0, source: "spawn-app" };
        }),
        uniqueHosts: uniqueHosts,
        uniqueDays: uniqueDays,
      };
    } catch (err) {
      console.warn("[pageloads] local query failed", err && err.message);
      return empty;
    }
  }

  /** Pull matching rows from spawn-cloud D1 via the Cloudflare REST API (already on Render). */
  async function cfQuery(sql, params) {
    const acct = process.env.CF_ACCOUNT_ID;
    const token = process.env.CF_API_TOKEN;
    const dbId = process.env.CF_D1_DATABASE_ID;
    if (!acct || !token || !dbId) return [];
    try {
      const r = await fetch(
        "https://api.cloudflare.com/client/v4/accounts/" + acct + "/d1/database/" + dbId + "/query",
        {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({ sql: sql, params: params }),
          signal: AbortSignal.timeout(10000),
        }
      );
      const j = await r.json().catch(function () { return {}; });
      if (!r.ok || !j.success) return [];
      return (j.result && j.result[0] && j.result[0].results) || [];
    } catch (err) {
      console.warn("[pageloads] cloud query failed", err && err.message);
      return [];
    }
  }

  async function queryCloud(days) {
    const empty = { loads: [], uniqueHosts: [], uniqueDays: [] };
    const acct = process.env.CF_ACCOUNT_ID;
    const token = process.env.CF_API_TOKEN;
    const dbId = process.env.CF_D1_DATABASE_ID;
    if (!acct || !token || !dbId) return empty;
    const placeholders = days.map(function (_, i) { return "?" + (i + 1); }).join(",");
    try {
      const loadSql =
        "SELECT day, host, count FROM page_loads WHERE day IN (" + placeholders + ") ORDER BY day DESC, host ASC";
      const hostSql =
        "SELECT day, host, COUNT(*) AS uniques FROM page_load_visitors WHERE day IN (" + placeholders + ") GROUP BY day, host";
      const daySql =
        "SELECT day, COUNT(DISTINCT hash) AS uniques FROM page_load_visitors WHERE day IN (" + placeholders + ") GROUP BY day";
      const [loadRows, hostRows, dayRows] = await Promise.all([
        cfQuery(loadSql, days),
        cfQuery(hostSql, days),
        cfQuery(daySql, days),
      ]);
      return {
        loads: loadRows.map(function (row) {
          return { day: row.day, host: row.host, count: Number(row.count) || 0, source: "spawn-cloud" };
        }),
        uniqueHosts: hostRows.map(function (row) {
          return { day: row.day, host: row.host, uniques: Number(row.uniques) || 0, source: "spawn-cloud" };
        }),
        uniqueDays: dayRows.map(function (row) {
          return { day: row.day, uniques: Number(row.uniques) || 0, source: "spawn-cloud" };
        }),
      };
    } catch (err) {
      console.warn("[pageloads] cloud query failed", err && err.message);
      return empty;
    }
  }

  function mergeRows(loadRows, uniqueHostRows, uniqueDayRows) {
    const byDay = Object.create(null);
    let grand = 0;
    let grandUniques = 0;
    for (const row of loadRows || []) {
      const day = row.day;
      if (!byDay[day]) byDay[day] = { day: day, hosts: Object.create(null), hostUniques: Object.create(null), total: 0, uniques: 0 };
      const slot = byDay[day];
      slot.hosts[row.host] = (slot.hosts[row.host] || 0) + row.count;
      slot.total += row.count;
      grand += row.count;
    }
    for (const row of uniqueHostRows || []) {
      const day = row.day;
      if (!byDay[day]) byDay[day] = { day: day, hosts: Object.create(null), hostUniques: Object.create(null), total: 0, uniques: 0 };
      const slot = byDay[day];
      slot.hostUniques[row.host] = (slot.hostUniques[row.host] || 0) + row.uniques;
    }
    const daysWithDayUniques = Object.create(null);
    for (const row of uniqueDayRows || []) {
      const day = row.day;
      if (!byDay[day]) byDay[day] = { day: day, hosts: Object.create(null), hostUniques: Object.create(null), total: 0, uniques: 0 };
      byDay[day].uniques += row.uniques;
      daysWithDayUniques[day] = true;
    }
    const days = Object.keys(byDay).sort().reverse().map(function (d) {
      const slot = byDay[d];
      const hostNames = Object.keys(slot.hosts);
      for (const h of Object.keys(slot.hostUniques)) {
        if (hostNames.indexOf(h) === -1) hostNames.push(h);
      }
      hostNames.sort();
      const hosts = hostNames.map(function (h) {
        return { host: h, count: slot.hosts[h] || 0, uniques: slot.hostUniques[h] || 0 };
      });
      let uniques = slot.uniques;
      if (!daysWithDayUniques[d]) {
        uniques = 0;
        for (const h of hostNames) uniques += slot.hostUniques[h] || 0;
      }
      grandUniques += uniques;
      return { day: slot.day, total: slot.total, uniques: uniques, hosts: hosts };
    });
    return { days: days, grandTotal: grand, uniques: grandUniques };
  }

  function mount(app) {
    start();
    /* Early so finish fires for every route, including static + clean pages. */
    app.use(middleware);

    app.get("/api/admin/pageloads", async function (req, res) {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Pragma", "no-cache");
      if (!checkAdmin(req)) return res.status(401).json({ ok: false, error: "Unauthorized" });
      const n = Math.max(1, Math.min(90, parseInt(String(req.query.days || "2"), 10) || 2));
      const dayKeys = daysList(n);
      const [local, cloud] = await Promise.all([queryLocal(dayKeys), queryCloud(dayKeys)]);
      const merged = mergeRows(
        local.loads.concat(cloud.loads),
        local.uniqueHosts.concat(cloud.uniqueHosts),
        local.uniqueDays.concat(cloud.uniqueDays)
      );
      return res.json({
        ok: true,
        timezone: "America/Chicago",
        daysRequested: n,
        today: dayKeys[0],
        yesterday: dayKeys[1] || null,
        grandTotal: merged.grandTotal,
        uniques: merged.uniques,
        days: merged.days,
        sources: { "spawn-app": local.loads.length, "spawn-cloud": cloud.loads.length },
      });
    });
  }

  return {
    mount: mount,
    middleware: middleware,
    flush: flush,
    bump: bump,
    recordUnique: recordUnique,
    getSalt: getSalt,
    shouldCount: shouldCount,
    isBot: isBot,
    chicagoDay: chicagoDay,
    daysList: daysList,
    timingSafeEqualStr: timingSafeEqualStr,
    checkAdmin: checkAdmin,
    mergeRows: mergeRows,
    clientIp: clientIp,
    visitorHash: visitorHash,
    _pending: pending,
    _pendingVisitors: pendingVisitors,
    BOT_UA: BOT_UA,
  };
}

module.exports = {
  create: create,
  chicagoDay: chicagoDay,
  daysList: daysList,
  shouldCount: shouldCount,
  isBot: isBot,
  timingSafeEqualStr: timingSafeEqualStr,
  clientIp: clientIp,
  visitorHash: visitorHash,
  BOT_UA: BOT_UA,
};
