"use strict";
/* Provider order (Gemini -> Groq -> OpenRouter -> OpenAI) and the 401/403 key cooldown. */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.GEMINI_API_KEY = "gemini-test-key";
process.env.GEMINI_MODEL = "gemini-test-flash";
process.env.GROQ_API_KEY = "groq-test-key";
process.env.OPENROUTER_API_KEY = "openrouter-test-key";
process.env.OPENAI_API_KEY = "openai-expired-test-key";
delete process.env.AI_API_KEY;
delete process.env.GEMINI_FALLBACK_MODEL;
delete process.env.FREE_AI;
delete process.env.GROQ_MODEL;
delete process.env.OPENROUTER_MODEL;

const buildai = require("../buildai");
const webgen = require("../webgen");

const SITE_HTML =
  '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Cedar Lawn Care</title><link rel="stylesheet" href="styles.css"></head><body>' +
  '<header><button type="button" data-theme-toggle>Light</button><button type="button" data-nav-toggle>Menu</button><nav data-nav-menu><a href="#quote">Quote</a></nav></header>' +
  '<main><h1>Lawn mowing and aeration in Cedar Rapids</h1>' +
  '<form id="leadForm"><label>Name<input name="name" required></label><label>Email<input name="email" type="email" required></label><button type="submit">Send</button></form><p id="leadMsg" role="status"></p>' +
  "</main></body></html>";
const SITE_CSS = ":root{--bg:#0b1210;--fg:#eaf5ef}" + "body{margin:0;font-family:system-ui;background:var(--bg);color:var(--fg)}".repeat(10);
const PATCH = {
  reply: "Retitled.",
  patches: [{ path: "public/index.html", find: "Lawn mowing and aeration in Cedar Rapids", replace: "Lawns done right" }],
  files: [],
};

function res(obj, status) {
  return { ok: !status || status < 400, status: status || 200, text: async () => JSON.stringify(obj) };
}
const geminiOk = (payload) => res({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(payload) }] } }] });
const chatOk = (payload) => res({ choices: [{ message: { content: JSON.stringify(payload) } }] });
const unauthorized = () => res({ error: { message: "Incorrect API key provided", type: "invalid_request_error", code: "invalid_api_key" } }, 401);
const unavailable = () => res({ error: { code: 503, status: "UNAVAILABLE", message: "overloaded" } }, 503);

function who(url) {
  url = String(url);
  if (url.includes("generativelanguage")) return "gemini";
  if (url.includes("api.groq.com")) return "groq";
  if (url.includes("openrouter.ai")) return "openrouter";
  if (url.includes("api.openai.com")) return "openai";
  return "other";
}

function scaffold() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-"));
  const root = webgen.createBuild({ name: "Cedar Lawn Care", template: "local-service", description: "lawn care" }, dir).path;
  fs.writeFileSync(path.join(root, "public", "index.html"), SITE_HTML);
  fs.writeFileSync(path.join(root, "public", "styles.css"), SITE_CSS);
  return root;
}

const realFetch = global.fetch;
test.afterEach(function () {
  global.fetch = realFetch;
  buildai._resetLimits();
});

test("provider order is Gemini -> Groq -> OpenRouter -> OpenAI, and missing keys are skipped", function () {
  assert.deepEqual(buildai.activeProviders().map((p) => p.id), ["gemini", "groq", "openrouter", "openai"]);
  const groq = process.env.GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  try {
    assert.deepEqual(buildai.activeProviders().map((p) => p.id), ["gemini", "openrouter", "openai"]);
  } finally {
    process.env.GROQ_API_KEY = groq;
  }
  const g = buildai.activeProviders().find((p) => p.id === "groq");
  assert.equal(g.model, "openai/gpt-oss-120b");
});

test("when Gemini is overloaded, the chat edit falls to Groq (not the expired OpenAI key)", async function () {
  const root = scaffold();
  const calls = [];
  let groqBody;
  global.fetch = async function (url, opts) {
    const w = who(url);
    calls.push(w);
    if (w === "gemini") return unavailable();
    if (w === "groq") {
      groqBody = JSON.parse(opts.body);
      return chatOk(PATCH);
    }
    return unauthorized();
  };
  const r = await buildai.applyAiEdit(root, "retitle the hero", "8.8.8.1", "f1");
  assert.equal(r.ok, true);
  assert.equal(r.provider, "groq");
  assert.ok(!calls.includes("openai"), "openai should not be tried: " + calls.join(","));
  assert.equal(groqBody.model, "openai/gpt-oss-120b");
  assert.equal(groqBody.reasoning_effort, "low");
  assert.ok(fs.readFileSync(path.join(root, "public", "index.html"), "utf8").includes("Lawns done right"));
});

test("a 401 from the OpenAI backup benches it, so later edits never call it again", async function () {
  const root = scaffold();
  const calls = [];
  global.fetch = async function (url) {
    const w = who(url);
    calls.push(w);
    if (w === "gemini" || w === "groq" || w === "openrouter") return unavailable();
    return unauthorized();
  };
  const r1 = await buildai.applyAiEdit(root, "retitle the hero", "8.8.8.2", "f2");
  assert.equal(r1.ok, false);
  assert.equal(calls.filter((c) => c === "openai").length, 1);
  assert.ok(!buildai.activeProviders().some((p) => p.id === "openai"));

  calls.length = 0;
  const r2 = await buildai.applyAiEdit(root, "retitle the hero", "8.8.8.2", "f2");
  assert.equal(r2.ok, false);
  assert.ok(!calls.includes("openai"), "benched openai was retried: " + calls.join(","));
  assert.ok(calls.includes("gemini"));
});

test("Create falls through to Groq when Gemini fails", async function () {
  const root = scaffold();
  const calls = [];
  let groqSystem = "";
  global.fetch = async function (url, opts) {
    const w = who(url);
    calls.push(w);
    if (w === "gemini") return unavailable();
    if (w === "groq") {
      groqSystem = JSON.parse(opts.body).messages[0].content;
      return chatOk({ reply: "Site", html: SITE_HTML, css: SITE_CSS });
    }
    return unauthorized();
  };
  const r = await buildai.generateSite(root, { name: "Cedar Lawn Care", description: "lawn mowing" }, "8.8.8.3", "f3");
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.provider, "groq");
  assert.ok(!calls.includes("openai"));
  assert.match(groqSystem, /complete, production-quality one-page website/);
});

test("click-to-edit falls through to Groq and benches a 401 OpenAI key", async function () {
  const calls = [];
  global.fetch = async function (url) {
    const w = who(url);
    calls.push(w);
    if (w === "gemini") return unavailable();
    if (w === "groq") return chatOk({ reply: "Bold.", html: '<h1 style="font-weight:900">Lawn mowing and aeration in Cedar Rapids</h1>' });
    return unauthorized();
  };
  const r = await buildai.editElement("<h1>Lawn mowing and aeration in Cedar Rapids</h1>", "", "make it bold", "8.8.8.4", "f4");
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.provider, "groq");
  assert.ok(!calls.includes("openai"));
});
