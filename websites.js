"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const RATE = { windowMs: 60 * 1000, max: 8 };
const buckets = new Map();

function rateLimit(ip) {
  const now = Date.now();
  let bucket = buckets.get(ip);
  if (!bucket || now - bucket.start > RATE.windowMs) {
    bucket = { start: now, count: 0 };
    buckets.set(ip, bucket);
  }
  bucket.count += 1;
  return bucket.count <= RATE.max;
}

function clientIp(req) {
  return (
    (req.headers["x-forwarded-for"] && String(req.headers["x-forwarded-for"]).split(",")[0].trim()) ||
    req.ip ||
    "unknown"
  );
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

function clip(value, max) {
  return String(value || "").trim().slice(0, max);
}

function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* ignore */ }
}

function readLeads(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function writeLeads(file, entries) {
  ensureDir(path.dirname(file));
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

function trackLead(opts, entry) {
  const key = opts.posthogKey;
  if (!key || !entry) return;
  const host = String(opts.posthogHost || "https://us.i.posthog.com").replace(/\/$/, "");
  const body = JSON.stringify({
    api_key: key,
    event: "websites_lead",
    distinct_id: "wl_" + crypto.randomBytes(12).toString("hex"),
    properties: {
      source: entry.source || "websites",
      $process_person_profile: false,
      $lib: "spawn-home-server",
    },
  });
  fetch(host + "/capture/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body,
  }).then(function (r) {
    if (!r.ok) console.error("[websites] posthog capture status", r.status);
  }).catch(function (err) {
    console.error("[websites] posthog capture failed", err && err.message);
  });
}

async function saveDurable(getPool, entry) {
  if (!getPool) return false;
  const pool = getPool();
  if (!pool) return false;
  await pool.query(
    "INSERT INTO websites_leads (id, email, name, business, current_site, message, source, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
    [entry.id, entry.email, entry.name || "", entry.business || "", entry.currentSite || "", entry.message || "", entry.source || "websites", entry.createdAt]
  );
  return true;
}

function publicLead(entry) {
  return {
    id: entry.id,
    email: entry.email,
    name: entry.name || "",
    business: entry.business || "",
    currentSite: entry.currentSite || "",
    message: entry.message || "",
    source: entry.source || "websites",
    createdAt: entry.createdAt,
  };
}

function mount(app, opts) {
  opts = opts || {};
  const dataDir = opts.dataDir || path.join(__dirname, "data");
  const file = path.join(dataDir, "websites-leads.json");

  app.post("/api/websites-leads", function (req, res) {
    const ip = clientIp(req);
    if (!rateLimit(ip)) {
      return res.status(429).json({ ok: false, error: "Too many requests. Try again shortly." });
    }

    const body = req.body || {};
    /* Honeypot: bots fill hidden company / url fields. Do not use "website" as the real current-site field. */
    if (body.company || body.url) {
      return res.json({ ok: true, duplicate: false });
    }

    const email = normalizeEmail(body.email);
    if (!isValidEmail(email)) {
      return res.status(400).json({ ok: false, error: "Enter a valid email so Brian can reply." });
    }
    const message = clip(body.message, 4000);
    if (message.length < 5) {
      return res.status(400).json({ ok: false, error: "Add a short message about your business." });
    }

    const entry = {
      id: crypto.randomBytes(16).toString("hex"),
      email: email,
      name: clip(body.name, 120),
      business: clip(body.business, 160),
      currentSite: clip(body.current_site || body.currentSite, 240),
      message: message,
      createdAt: new Date().toISOString(),
      ip: ip,
      source: typeof body.source === "string" ? clip(body.source, 64) : "websites",
    };

    let entries;
    try {
      entries = readLeads(file);
    } catch (err) {
      console.error("[websites] read failed", err && err.message);
      return res.status(500).json({ ok: false, error: "Could not save. Try again." });
    }

    const recent = entries.some(function (e) {
      if (!e || normalizeEmail(e.email) !== email) return false;
      const t = Date.parse(e.createdAt || "") || 0;
      return Date.now() - t < 10 * 60 * 1000 && (e.message || "") === message;
    });
    if (recent) {
      return res.json({ ok: true, duplicate: true });
    }

    entries.push(entry);
    try {
      writeLeads(file, entries);
    } catch (err) {
      console.error("[websites] write failed", err && err.message);
      return res.status(500).json({ ok: false, error: "Could not save. Try again." });
    }

    saveDurable(opts.getPool, entry).catch(function (err) {
      console.error("[websites] durable write failed", err && err.message);
    });
    trackLead(opts, entry);
    console.log("[websites] new lead total=", entries.length);
    return res.status(201).json({ ok: true, duplicate: false });
  });

  app.get("/api/websites-leads", function (req, res) {
    if (!opts.isAdmin || !opts.isAdmin(req)) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }
    const entries = readLeads(file).map(publicLead);
    res.json({ ok: true, count: entries.length, leads: entries });
  });
}

module.exports = { mount, normalizeEmail, isValidEmail };
