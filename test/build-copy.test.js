"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const buildHtml = fs.readFileSync(path.join(root, "public/build.html"), "utf8");
const buildApp = fs.readFileSync(path.join(root, "public/build-app.js"), "utf8");
const changelog = fs.readFileSync(path.join(root, "public/changelog.html"), "utf8");

test("build: one signed-out notice, honest about disk-only drafts", () => {
  assert.equal((buildHtml.match(/data-signed-out-note/g) || []).length, 1);
  assert.equal(buildHtml.includes("data-account-teaser"), false, "teaser merged away");
  assert.equal(buildHtml.includes("data-temp-note"), false, "under-form temp note merged away");
  assert.match(buildHtml, /drafts live only on this server and are cleared when Spawn updates/);
  assert.match(buildHtml, /data-account-open/);
  assert.match(buildHtml, /yourname\.spawnapp\.org/);
  // The preview chip remains as status for an open draft, not a second banner above the form.
  assert.match(buildHtml, /data-store-text/);
  assert.match(buildHtml, /Temporary draft/);
});

test("build app: signed-out notice hides when signed in; Sign in opens the form", () => {
  assert.match(buildApp, /data-signed-out-note/);
  assert.match(buildApp, /bindSigninOpeners/);
  assert.equal(buildApp.includes("data-account-teaser"), false);
  assert.equal(buildApp.includes("data-temp-note"), false);
  assert.match(buildApp, /promptSignin\(\{ signin: true \}\)/);
});

test("changelog: dated entries since November 1, no commit hashes", () => {
  const days = [
    "2026-11-26",
    "2026-11-19",
    "2026-11-11",
    "2026-11-10",
    "2026-11-09",
    "2026-11-05",
    "2026-11-03",
    "2026-11-02",
    "2026-11-01",
  ];
  for (const day of days) {
    assert.ok(changelog.includes(`datetime="${day}"`), "missing " + day);
  }
  const main = changelog.slice(changelog.indexOf('id="main"'));
  assert.doesNotMatch(main, /\b[0-9a-f]{7,40}\b/, "public changelog should not include commit hashes");
  assert.match(changelog, /Spawn Elite/);
  assert.match(changelog, /sign in without leaving the draft/i);
  assert.match(changelog, /one honest note when you/i);
  assert.match(changelog, /Gallery of published apps/);
  assert.match(changelog, /Free Build AI/);
});

test("build chat: an edit that changed nothing says so (no model 'I've added…' over an unchanged preview)", () => {
  const builds = fs.readFileSync(path.join(root, "builds.js"), "utf8");
  assert.match(builds, /ai\.reason === "no_changes"/);
  assert.match(builds, /No change made — /);
  assert.doesNotMatch(builds, /ai && !real\.length && ai\.reply\) out\.reply = ai\.reply/);
  // "Updated" flash and edit count only for changes that actually applied (not skips).
  assert.match(buildApp, /c\.action !== "skip"/);
  assert.match(buildApp, /if \(applied\) flashSaved\("Updated"\)/);
});
