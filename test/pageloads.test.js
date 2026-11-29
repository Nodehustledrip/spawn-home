"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  create,
  chicagoDay,
  shouldCount,
  isBot,
  timingSafeEqualStr,
  clientIp,
  visitorHash,
} = require("../pageloads");

function mockReq(over) {
  return Object.assign(
    {
      method: "GET",
      headers: {
        host: "spawnapp.org",
        "user-agent": "Mozilla/5.0 (Macintosh) Chrome/120.0.0.0",
        "sec-fetch-dest": "document",
      },
    },
    over || {}
  );
}
function mockRes(status, contentType) {
  return {
    statusCode: status,
    getHeader: function (n) {
      return n.toLowerCase() === "content-type" ? contentType : undefined;
    },
  };
}

test("chicagoDay is YYYY-MM-DD", () => {
  assert.match(chicagoDay(), /^\d{4}-\d{2}-\d{2}$/);
});

test("counts browser HTML document", () => {
  assert.equal(shouldCount(mockReq(), mockRes(200, "text/html; charset=utf-8")), true);
});

test("skips bots", () => {
  assert.equal(isBot("Googlebot/2.1"), true);
  assert.equal(isBot("curl/8.0"), true);
  assert.equal(isBot("spawn-home-keepalive"), true);
  assert.equal(isBot("python-requests/2.31"), true);
  assert.equal(isBot("Render/1.0 healthcheck"), true);
  assert.equal(isBot(""), true);
  assert.equal(isBot("Mozilla/5.0 (Macintosh) Chrome/120.0.0.0"), false);
  assert.equal(
    shouldCount(
      mockReq({ headers: { host: "spawnapp.org", "user-agent": "Googlebot", "sec-fetch-dest": "document" } }),
      mockRes(200, "text/html")
    ),
    false
  );
});

test("skips assets and JSON even with GET", () => {
  assert.equal(
    shouldCount(
      mockReq({ headers: { host: "spawnapp.org", "user-agent": "Mozilla/5.0", "sec-fetch-dest": "style" } }),
      mockRes(200, "text/css")
    ),
    false
  );
  assert.equal(
    shouldCount(
      mockReq({ headers: { host: "spawnapp.org", "user-agent": "Mozilla/5.0", "sec-fetch-dest": "empty" } }),
      mockRes(200, "application/json")
    ),
    false
  );
});

test("skips redirects and errors", () => {
  assert.equal(shouldCount(mockReq(), mockRes(301, "text/html")), false);
  assert.equal(shouldCount(mockReq(), mockRes(404, "text/html")), false);
  assert.equal(shouldCount(mockReq(), mockRes(500, "text/html")), false);
});

test("skips HEAD", () => {
  assert.equal(shouldCount(mockReq({ method: "HEAD" }), mockRes(200, "text/html")), false);
});

test("counts HTML without Sec-Fetch-Dest (old clients)", () => {
  assert.equal(
    shouldCount(
      mockReq({ headers: { host: "spawnapp.org", "user-agent": "Mozilla/5.0" } }),
      mockRes(200, "text/html")
    ),
    true
  );
});

test("timingSafeEqualStr", () => {
  assert.equal(timingSafeEqualStr("abc", "abc"), true);
  assert.equal(timingSafeEqualStr("abc", "abd"), false);
  assert.equal(timingSafeEqualStr("abc", "ab"), false);
});

test("clientIp prefers cf-connecting-ip then first X-Forwarded-For hop", () => {
  assert.equal(
    clientIp({ headers: { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "198.51.100.2, 10.0.0.1" } }),
    "203.0.113.9"
  );
  assert.equal(clientIp({ headers: { "x-forwarded-for": "198.51.100.2, 10.0.0.1" } }), "198.51.100.2");
  assert.equal(clientIp({ headers: { "x-real-ip": "192.0.2.4" } }), "192.0.2.4");
  assert.equal(clientIp({ headers: {}, socket: { remoteAddress: "::ffff:192.0.2.8" } }), "192.0.2.8");
});

test("visitorHash is stable and changes with salt, IP, or UA", () => {
  const a = visitorHash("salt-a", "1.2.3.4", "Mozilla/5.0");
  const b = visitorHash("salt-a", "1.2.3.4", "Mozilla/5.0");
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, b);
  assert.notEqual(a, visitorHash("salt-b", "1.2.3.4", "Mozilla/5.0"));
  assert.notEqual(a, visitorHash("salt-a", "1.2.3.5", "Mozilla/5.0"));
  assert.notEqual(a, visitorHash("salt-a", "1.2.3.4", "Mozilla/5.0 Chrome"));
});

function mockPool() {
  const batches = [];
  const salts = Object.create(null);
  const pool = {
    batches: batches,
    salts: salts,
    query: async function (sql, params) {
      if (/INSERT INTO page_load_salts/.test(sql)) {
        if (!salts[params[0]]) salts[params[0]] = params[1];
        return { rows: [] };
      }
      if (/SELECT salt FROM page_load_salts/.test(sql)) {
        const s = salts[params[0]];
        return { rows: s ? [{ salt: s }] : [] };
      }
      if (/DELETE FROM page_load_salts/.test(sql)) {
        for (const d of Object.keys(salts)) {
          if (d !== params[0]) delete salts[d];
        }
        return { rows: [] };
      }
      return { rows: [] };
    },
    batch: async function (stmts) {
      batches.push(stmts);
      return stmts.map(function () { return []; });
    },
  };
  return pool;
}

test("flush UPSERTs batched counts", async () => {
  const pool = mockPool();
  const pl = create({ getPool: function () { return pool; } });
  pl.bump("spawnapp.org");
  pl.bump("spawnapp.org");
  pl.bump("www.spawnapp.org");
  await pl.flush();
  assert.equal(pool.batches.length, 1);
  const countStmts = pool.batches[0].filter(function (s) { return /page_loads /.test(s.sql); });
  assert.equal(countStmts.length, 2);
  const byHost = Object.fromEntries(
    countStmts.map(function (s) { return [s.params[1], s.params[2]]; })
  );
  assert.equal(byHost["spawnapp.org"], 2);
  assert.equal(byHost["www.spawnapp.org"], 1);
  assert.equal(pl._pending.size, 0);
});

test("flush records distinct visitor hashes and keeps counts", async () => {
  const pool = mockPool();
  const pl = create({ getPool: function () { return pool; } });
  const ua = "Mozilla/5.0 (Macintosh) Chrome/120.0.0.0";
  pl.bump("spawnapp.org");
  pl.bump("spawnapp.org");
  pl.bump("www.spawnapp.org");
  await pl.recordUnique("spawnapp.org", "203.0.113.1", ua);
  await pl.recordUnique("spawnapp.org", "203.0.113.1", ua);
  await pl.recordUnique("spawnapp.org", "203.0.113.2", ua);
  await pl.recordUnique("www.spawnapp.org", "203.0.113.1", ua);
  await pl.flush();
  const stmts = pool.batches[0];
  const counts = stmts.filter(function (s) { return /INSERT INTO page_loads /.test(s.sql); });
  const uniques = stmts.filter(function (s) { return /INSERT INTO page_load_visitors /.test(s.sql); });
  assert.equal(counts.length, 2);
  assert.equal(uniques.length, 3);
  const hosts = uniques.map(function (s) { return s.params[1]; }).sort();
  assert.deepEqual(hosts, ["spawnapp.org", "spawnapp.org", "www.spawnapp.org"]);
  for (const s of uniques) {
    assert.match(s.params[2], /^[0-9a-f]{64}$/);
  }
  assert.equal(pl._pendingVisitors.size, 0);
});

test("getSalt is stable for the same day and is not the raw IP", async () => {
  const pool = mockPool();
  const pl = create({ getPool: function () { return pool; } });
  const a = await pl.getSalt();
  const b = await pl.getSalt();
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(Object.keys(pool.salts).length, 1);
  assert.ok(!a.includes("203.0.113"));
});

test("mergeRows keeps count fields and adds uniques", () => {
  const pl = create({ getPool: function () { return null; } });
  const merged = pl.mergeRows(
    [
      { day: "2026-11-29", host: "spawnapp.org", count: 10, source: "spawn-app" },
      { day: "2026-11-29", host: "www.spawnapp.org", count: 2, source: "spawn-app" },
      { day: "2026-11-28", host: "spawnapp.org", count: 5, source: "spawn-app" },
    ],
    [
      { day: "2026-11-29", host: "spawnapp.org", uniques: 4, source: "spawn-app" },
      { day: "2026-11-29", host: "www.spawnapp.org", uniques: 2, source: "spawn-app" },
      { day: "2026-11-28", host: "spawnapp.org", uniques: 3, source: "spawn-app" },
    ],
    [
      { day: "2026-11-29", uniques: 5, source: "spawn-app" },
      { day: "2026-11-28", uniques: 3, source: "spawn-app" },
    ]
  );
  assert.equal(merged.grandTotal, 17);
  assert.equal(merged.uniques, 8);
  assert.equal(merged.days[0].day, "2026-11-29");
  assert.equal(merged.days[0].total, 12);
  assert.equal(merged.days[0].uniques, 5);
  assert.equal(merged.days[0].hosts[0].host, "spawnapp.org");
  assert.equal(merged.days[0].hosts[0].count, 10);
  assert.equal(merged.days[0].hosts[0].uniques, 4);
  assert.equal(merged.days[1].total, 5);
  assert.equal(merged.days[1].uniques, 3);
});

test("mergeRows defaults missing uniques to 0 and keeps counts", () => {
  const pl = create({ getPool: function () { return null; } });
  const merged = pl.mergeRows(
    [{ day: "2026-11-29", host: "spawnapp.org", count: 7, source: "spawn-app" }]
  );
  assert.equal(merged.grandTotal, 7);
  assert.equal(merged.uniques, 0);
  assert.equal(merged.days[0].total, 7);
  assert.equal(merged.days[0].uniques, 0);
  assert.equal(merged.days[0].hosts[0].count, 7);
  assert.equal(merged.days[0].hosts[0].uniques, 0);
});
