"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const websites = require("../websites");

let dir, server, base, file;
const fetches = [];
const realFetch = global.fetch;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "spawnweb-"));
  file = path.join(dir, "websites-leads.json");
  global.fetch = async function (url, init) {
    fetches.push({ url: String(url), body: init && init.body });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const app = express();
  app.use(express.json());
  websites.mount(app, {
    dataDir: dir,
    getPool: () => null,
    isAdmin: (req) => req.headers["x-waitlist-token"] === "secret",
    posthogKey: "phc_test",
    posthogHost: "https://posthog.test",
  });
  await new Promise((r) => { server = app.listen(0, "127.0.0.1", r); });
  base = "http://127.0.0.1:" + server.address().port;
});

after(() => {
  server && server.close();
  global.fetch = realFetch;
});

async function post(body) {
  const r = await realFetch(base + "/api/websites-leads", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await r.json();
  return { status: r.status, json };
}

test("saves a lead to disk, no email provider is called, PostHog is anonymous", async () => {
  fetches.length = 0;
  const r = await post({
    name: "Ada",
    email: "ada@example.com",
    business: "Ada's Shop",
    current_site: "https://facebook.com/adas",
    message: "Need a five-page site for the shop.",
    source: "websites",
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.ok, true);
  assert.equal(r.json.duplicate, false);
  const rows = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].email, "ada@example.com");
  assert.equal(rows[0].business, "Ada's Shop");
  const ph = fetches.filter((f) => String(f.url).includes("posthog.test"));
  assert.equal(ph.length, 1);
  const payload = JSON.parse(ph[0].body);
  assert.equal(payload.event, "websites_lead");
  assert.equal(payload.properties.$process_person_profile, false);
  assert.ok(!JSON.stringify(payload).includes("ada@example.com"));
  assert.ok(!fetches.some((f) => /resend|smtp|mailgun|sendgrid/i.test(f.url)));
});

test("rejects bad email and short messages; honeypot is dropped quietly", async () => {
  const beforeCount = JSON.parse(fs.readFileSync(file, "utf8")).length;
  let r = await post({ email: "nope", message: "This is a real-looking message." });
  assert.equal(r.status, 400);
  r = await post({ email: "ok@example.com", message: "hi" });
  assert.equal(r.status, 400);
  r = await post({ email: "bot@example.com", message: "Please build me a site today.", company: "Spam Co" });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(after.length, beforeCount);
});

test("admin export requires the token and never emails anyone", async () => {
  fetches.length = 0;
  let r = await realFetch(base + "/api/websites-leads");
  assert.equal(r.status, 401);
  r = await realFetch(base + "/api/websites-leads", { headers: { "x-waitlist-token": "secret" } });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ok, true);
  assert.ok(body.count >= 1);
  assert.ok(!fetches.some((f) => /resend|smtp|mailgun|sendgrid/i.test(f.url)));
});
