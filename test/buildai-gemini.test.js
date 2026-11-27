"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const FAKE_KEY = "test-key-not-real-123";
process.env.GEMINI_API_KEY = FAKE_KEY;
process.env.GEMINI_MODEL = "gemini-test-flash";
delete process.env.GEMINI_FALLBACK_MODEL;
delete process.env.OPENAI_API_KEY;
delete process.env.AI_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEY;

const buildai = require("../buildai");
const webgen = require("../webgen");

const SITE_HTML =
  '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Cedar Lawn Care</title><link rel="stylesheet" href="styles.css"></head><body>' +
  '<header><button type="button" data-theme-toggle>Light</button><button type="button" data-nav-toggle>Menu</button><nav data-nav-menu><a href="#quote">Quote</a></nav></header>' +
  "<main><h1>Lawn mowing and aeration in Cedar Rapids</h1>" +
  '<form id="leadForm"><label>Name<input name="name" required></label><label>Email<input name="email" type="email" required></label><button type="submit">Send</button></form><p id="leadMsg" role="status"></p>' +
  "</main></body></html>";
const SITE_CSS = ":root{--bg:#0b1210;--fg:#eaf5ef}" + "body{margin:0;font-family:system-ui;background:var(--bg);color:var(--fg)}".repeat(10);

function reply(obj, status) {
  return {
    ok: !status || status < 400,
    status: status || 200,
    text: async function () {
      return JSON.stringify(obj);
    },
  };
}
function geminiOk(payload) {
  return reply({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(payload) }] } }] });
}

function scaffold() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gem-"));
  return webgen.createBuild({ name: "Cedar Lawn Care", template: "local-service", description: "lawn care" }, dir).path;
}

const realFetch = global.fetch;
test.afterEach(function () {
  global.fetch = realFetch;
  buildai._resetLimits();
  delete process.env.AI_DAILY_CAP;
  delete process.env.AI_OWNER_DAILY;
});

test("gemini is selected and status hides the key and vendor label", async function () {
  const s = await buildai.status();
  assert.equal(s.provider, "gemini");
  assert.equal(s.mode, "free-cloud");
  assert.equal(s.online, true);
  const txt = JSON.stringify(s);
  assert.ok(!txt.includes(FAKE_KEY));
  assert.ok(!/gemini|google/i.test(s.label + s.message));
});

test("generateSite writes model site, adds runtime script, sends key only in header", async function () {
  const root = scaffold();
  let seen;
  global.fetch = async function (url, opts) {
    seen = { url: String(url), opts: opts };
    return geminiOk({ reply: "Done", html: SITE_HTML, css: SITE_CSS });
  };
  const r = await buildai.generateSite(root, { name: "Cedar Lawn Care", description: "lawn mowing in Cedar Rapids" }, "1.2.3.4", "o1");
  assert.equal(r.ok, true);
  assert.ok(!seen.url.includes(FAKE_KEY));
  assert.equal(seen.opts.headers["x-goog-api-key"], FAKE_KEY);
  assert.ok(seen.url.includes("gemini-test-flash:generateContent"));
  const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
  assert.ok(html.includes("Cedar Rapids"));
  assert.ok(html.includes("data-ui-runtime"));
  assert.ok(html.includes("/api/lead"));
  assert.ok(fs.readFileSync(path.join(root, "public/styles.css"), "utf8").includes("--bg"));
});

test("generateSite rejects scripts / missing hooks and leaves the scaffold", async function () {
  const root = scaffold();
  const before = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
  global.fetch = async function () {
    return geminiOk({ reply: "x", html: SITE_HTML.replace("</main>", "<script>alert(1)</script></main>"), css: SITE_CSS });
  };
  const r = await buildai.generateSite(root, { name: "X" }, "1.2.3.5", "o2");
  assert.equal(r.ok, false);
  global.fetch = async function () {
    return geminiOk({ reply: "x", html: SITE_HTML.replace('id="leadForm"', ""), css: SITE_CSS });
  };
  const r2 = await buildai.generateSite(root, { name: "X" }, "1.2.3.5", "o2");
  assert.equal(r2.ok, false);
  assert.equal(fs.readFileSync(path.join(root, "public/index.html"), "utf8"), before);
});

test("429 from the free tier falls back and pauses cloud AI honestly", async function () {
  const root = scaffold();
  global.fetch = async function () {
    return reply({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota" } }, 429);
  };
  const r = await buildai.generateSite(root, { name: "X" }, "1.2.3.6", "o3");
  assert.deepEqual(r, { ok: false, reason: "quota" });
  const s = await buildai.status();
  assert.equal(s.mode, "offline");
  assert.equal(s.configured, false);
  assert.match(s.label, /paused/);
  const e = await buildai.applyAiEdit(root, "make it green", "1.2.3.6", "o3");
  assert.equal(e.reason, "quota");
});

test("daily and per-owner caps stop model calls", async function () {
  process.env.AI_DAILY_CAP = "2";
  process.env.AI_OWNER_DAILY = "1";
  assert.equal(buildai._rateCheck("9.9.9.1", "a"), null);
  assert.equal(buildai._rateCheck("9.9.9.2", "a"), "owner_daily_cap");
  assert.equal(buildai._rateCheck("9.9.9.3", "b"), null);
  assert.equal(buildai._rateCheck("9.9.9.4", "c"), "daily_cap");
  const s = await buildai.status();
  assert.equal(s.capped, true);
  assert.equal(s.mode, "offline");
});

test("edit applies model patches and keeps the runtime on full rewrites", async function () {
  const root = scaffold();
  global.fetch = async function () {
    return geminiOk({ reply: "Site", html: SITE_HTML, css: SITE_CSS });
  };
  await buildai.generateSite(root, { name: "Cedar Lawn Care" }, "1.2.3.7", "o4");
  global.fetch = async function () {
    return geminiOk({
      reply: "Changed headline",
      patches: [{ path: "public/index.html", find: "Lawn mowing and aeration in Cedar Rapids", replace: "Fall cleanup in Cedar Rapids" }],
      files: [],
    });
  };
  const e = await buildai.applyAiEdit(root, "headline about fall cleanup", "1.2.3.7", "o4");
  assert.equal(e.ok, true);
  let html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
  assert.ok(html.includes("Fall cleanup in Cedar Rapids"));
  global.fetch = async function () {
    return geminiOk({ reply: "Rewrote", patches: [], files: [{ path: "public/index.html", content: SITE_HTML.replace("Lawn mowing", "Aeration") }] });
  };
  const e2 = await buildai.applyAiEdit(root, "rewrite", "1.2.3.7", "o4");
  assert.equal(e2.ok, true);
  html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
  assert.ok(html.includes("data-ui-runtime"));
});

test("a stalled edit call is hedged by a second attempt instead of waiting it out", async function () {
  process.env.AI_EDIT_HEDGE_MS = "50";
  const root = scaffold();
  fs.writeFileSync(path.join(root, "public", "index.html"), SITE_HTML);
  fs.writeFileSync(path.join(root, "public", "styles.css"), SITE_CSS);
  let calls = 0;
  const models = [];
  global.fetch = function (url, opts) {
    calls += 1;
    models.push(String(url).split("/models/")[1].split(":")[0]);
    if (calls === 1) {
      return new Promise(function (_res, rej) {
        opts.signal.addEventListener("abort", function () { rej(Object.assign(new Error("aborted"), { name: "AbortError" })); });
      });
    }
    return Promise.resolve(geminiOk({
      reply: "Retitled.",
      patches: [{ path: "public/index.html", find: "Lawn mowing and aeration in Cedar Rapids", replace: "Lawns done right" }],
      files: [],
    }));
  };
  const t = Date.now();
  const r = await buildai.applyAiEdit(root, "retitle the hero", "9.9.9.9", "o1");
  delete process.env.AI_EDIT_HEDGE_MS;
  assert.equal(r.ok, true);
  assert.ok(Date.now() - t < 2000);
  assert.equal(calls, 2);
  assert.ok(fs.readFileSync(path.join(root, "public", "index.html"), "utf8").includes("Lawns done right"));
  assert.equal(models[0], "gemini-test-flash");
});

function hang(opts) {
  return new Promise(function (_res, rej) {
    opts.signal.addEventListener("abort", function () { rej(Object.assign(new Error("aborted"), { name: "AbortError" })); });
  });
}
function sseStream(payload, gapMs) {
  const text = JSON.stringify(payload);
  const pieces = [];
  for (let i = 0; i < text.length; i += Math.ceil(text.length / 6)) pieces.push(text.slice(i, i + Math.ceil(text.length / 6)));
  return {
    ok: true,
    status: 200,
    body: (async function* () {
      for (const t of pieces) {
        await new Promise(function (r) { setTimeout(r, gapMs); });
        yield Buffer.from("data: " + JSON.stringify({ candidates: [{ content: { parts: [{ text: t }] } }] }) + "\n\n");
      }
    })(),
  };
}

test("a silent create stream is hedged by a parallel attempt instead of a 110s wait", async function () {
  process.env.AI_GENERATE_FIRST_TEXT_MS = "60";
  const root = scaffold();
  const urls = [];
  global.fetch = function (url, opts) {
    urls.push(String(url));
    if (urls.length === 1) return hang(opts);
    return Promise.resolve(geminiOk({ reply: "Site", html: SITE_HTML, css: SITE_CSS }));
  };
  const events = [];
  const t = Date.now();
  const r = await buildai.generateSite(root, { name: "Cedar Lawn Care" }, "1.2.4.1", "g1", function (x, info) { events.push(x === null ? "reset" : "text"); });
  delete process.env.AI_GENERATE_FIRST_TEXT_MS;
  assert.equal(r.ok, true);
  assert.ok(Date.now() - t < 2000);
  assert.equal(urls.length, 2);
  assert.ok(urls[0].includes(":streamGenerateContent"));
  assert.ok(urls[1].includes(":generateContent"));
  assert.deepEqual(events, []);
  assert.ok(fs.readFileSync(path.join(root, "public/index.html"), "utf8").includes("Cedar Rapids"));
});

test("a create stream that keeps writing is not hedged", async function () {
  process.env.AI_GENERATE_FIRST_TEXT_MS = "60";
  process.env.AI_GENERATE_IDLE_MS = "60";
  const root = scaffold();
  let calls = 0;
  global.fetch = function () {
    calls += 1;
    return Promise.resolve(sseStream({ reply: "Site", html: SITE_HTML, css: SITE_CSS }, 30));
  };
  let texts = 0;
  const r = await buildai.generateSite(root, { name: "Cedar Lawn Care" }, "1.2.4.2", "g2", function (x) { if (x) texts += 1; });
  delete process.env.AI_GENERATE_FIRST_TEXT_MS;
  delete process.env.AI_GENERATE_IDLE_MS;
  assert.equal(r.ok, true);
  assert.equal(calls, 1);
  assert.ok(texts >= 5);
});

test("a hung provider falls back to the template within the create budget", async function () {
  process.env.AI_GENERATE_FIRST_TEXT_MS = "40";
  process.env.AI_GENERATE_BUDGET_MS = "300";
  const root = scaffold();
  const before = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
  let calls = 0;
  global.fetch = function (_url, opts) { calls += 1; return hang(opts); };
  const t = Date.now();
  const r = await buildai.generateSite(root, { name: "X" }, "1.2.4.3", "g3", function () {});
  delete process.env.AI_GENERATE_FIRST_TEXT_MS;
  delete process.env.AI_GENERATE_BUDGET_MS;
  assert.deepEqual(r, { ok: false, reason: "timeout" });
  assert.ok(Date.now() - t < 1500);
  assert.equal(calls, 3);
  assert.equal(fs.readFileSync(path.join(root, "public/index.html"), "utf8"), before);
});
