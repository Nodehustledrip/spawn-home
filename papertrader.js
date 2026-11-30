"use strict";

/**
 * Paper Trader — server-side market-data proxy + scan helpers.
 * Public GeckoTerminal / DexScreener only. No keys. Cached. Rate-limited.
 */

const path = require("path");

const UA =
  "SpawnPaperTrader/1.0 (https://spawnapp.org/apps/paper-trader; paper-trading simulator, no commercial use)";
const FETCH_MS = 8000;
const SCAN_TTL_MS = 60 * 1000;
const STALE_TTL_MS = 15 * 60 * 1000;
const QUOTE_TTL_MS = 10 * 1000;
const RATE = { windowMs: 60 * 1000, max: 30 };

const CHAINS = [
  { gecko: "solana", dex: "solana", label: "Solana" },
  { gecko: "eth", dex: "ethereum", label: "Ethereum" },
  { gecko: "base", dex: "base", label: "Base" },
  { gecko: "bsc", dex: "bsc", label: "BNB Chain" },
  { gecko: "arbitrum", dex: "arbitrum", label: "Arbitrum" },
];

const CHAIN_BY_GECKO = new Map(CHAINS.map((c) => [c.gecko, c]));
const CHAIN_BY_DEX = new Map(CHAINS.map((c) => [c.dex, c]));
const CHAIN_BY_ANY = new Map(
  CHAINS.flatMap((c) => [
    [c.gecko, c],
    [c.dex, c],
    [c.label.toLowerCase(), c],
  ])
);

const MAJOR_BASE = new Set([
  "USDC", "USDT", "USD1", "DAI", "USDS", "USDBC", "USDE", "USDCE",
  "ETH", "WETH", "SOL", "WSOL", "BNB", "WBNB", "BTC", "WBTC", "CBBTC",
  "AVAX", "WAVAX", "MATIC", "WMATIC", "POL", "ARB", "OP", "TRX", "TON",
]);

const DEFAULT_FILTERS = {
  minLiquidity: 8000,
  minVolume: 2000,
  minAgeMin: 5,
  maxAgeMin: 1440,
  minBuySell: 1.1,
  minPriceChange: 0,
  maxLiquidity: 5000000,
  skipMajors: true,
};

const scanCache = { at: 0, key: "", raw: null };
const quoteCache = new Map(); // id -> { at, quote }
const rateBuckets = new Map();

function nowIso() {
  return new Date().toISOString();
}

function num(v) {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function clampNum(v, min, max, fallback) {
  const n = num(v);
  if (n == null) return fallback;
  return Math.min(max, Math.max(min, n));
}

function parseFilters(q) {
  const f = {
    minLiquidity: clampNum(q.minLiquidity, 0, 1e9, DEFAULT_FILTERS.minLiquidity),
    minVolume: clampNum(q.minVolume, 0, 1e9, DEFAULT_FILTERS.minVolume),
    minAgeMin: clampNum(q.minAgeMin, 0, 60 * 24 * 14, DEFAULT_FILTERS.minAgeMin),
    maxAgeMin: clampNum(q.maxAgeMin, 1, 60 * 24 * 30, DEFAULT_FILTERS.maxAgeMin),
    minBuySell: clampNum(q.minBuySell, 0, 100, DEFAULT_FILTERS.minBuySell),
    minPriceChange: clampNum(q.minPriceChange, -100, 1e6, DEFAULT_FILTERS.minPriceChange),
    maxLiquidity: clampNum(q.maxLiquidity, 0, 1e12, DEFAULT_FILTERS.maxLiquidity),
    skipMajors: !(String(q.skipMajors || "1") === "0" || String(q.skipMajors).toLowerCase() === "false"),
  };
  if (f.minAgeMin > f.maxAgeMin) {
    const t = f.minAgeMin;
    f.minAgeMin = f.maxAgeMin;
    f.maxAgeMin = t;
  }
  let chains = CHAINS;
  if (typeof q.chains === "string" && q.chains.trim()) {
    const wanted = q.chains
      .split(",")
      .map((s) => CHAIN_BY_ANY.get(s.trim().toLowerCase()))
      .filter(Boolean);
    if (wanted.length) {
      const seen = new Set();
      chains = wanted.filter((c) => (seen.has(c.gecko) ? false : (seen.add(c.gecko), true)));
    }
  }
  return { filters: f, chains };
}

function tokenMap(included) {
  const m = new Map();
  (included || []).forEach(function (row) {
    if (row && row.id) m.set(row.id, row);
  });
  return m;
}

function tokenSymbol(tokens, rel) {
  const id = rel && rel.data && rel.data.id;
  const row = id && tokens.get(id);
  const a = row && row.attributes;
  if (!a) return { symbol: "", name: "", address: "" };
  return {
    symbol: String(a.symbol || ""),
    name: String(a.name || ""),
    address: String(a.address || ""),
  };
}

function windowStat(obj, keys, pick) {
  if (!obj) return null;
  for (let i = 0; i < keys.length; i++) {
    const v = pick(obj[keys[i]], keys[i]);
    if (v != null) return v;
  }
  return null;
}

function normalizeGeckoPool(row, includedTokens, chain, nowMs) {
  if (!row || !row.attributes) return null;
  const a = row.attributes;
  const address = String(a.address || "");
  if (!address) return null;
  const tokens = includedTokens || new Map();
  const base = tokenSymbol(tokens, row.relationships && row.relationships.base_token);
  const quote = tokenSymbol(tokens, row.relationships && row.relationships.quote_token);
  const dexId =
    (row.relationships && row.relationships.dex && row.relationships.dex.data && row.relationships.dex.data.id) ||
    "";
  const createdAt = a.pool_created_at ? Date.parse(a.pool_created_at) : NaN;
  const ageMin = Number.isFinite(createdAt) ? (nowMs - createdAt) / 60000 : null;
  const vol = a.volume_usd || {};
  const volumeH1 = num(vol.h1);
  const volumeH24 = num(vol.h24);
  const volumeUsd = volumeH1 != null ? volumeH1 : volumeH24;
  const ch = a.price_change_percentage || {};
  const tx = a.transactions || {};
  const txWin = tx.h1 || tx.m30 || tx.m15 || tx.m5 || tx.h24 || {};
  const buys = num(txWin.buys) || 0;
  const sells = num(txWin.sells) || 0;
  const buySellRatio = sells > 0 ? buys / sells : buys > 0 ? 99 : 0;
  const priceUsd = num(a.base_token_price_usd);
  const name = String(a.name || (base.symbol && quote.symbol ? base.symbol + " / " + quote.symbol : base.symbol || ""));
  return {
    id: chain.dex + ":" + address,
    chain: chain.dex,
    geckoChain: chain.gecko,
    chainLabel: chain.label,
    address: address,
    dexId: String(dexId),
    name: name,
    baseSymbol: base.symbol || (name.split("/")[0] || "").trim(),
    baseName: base.name || "",
    baseAddress: base.address || "",
    quoteSymbol: quote.symbol || (name.split("/")[1] || "").trim(),
    priceUsd: priceUsd,
    liquidityUsd: num(a.reserve_in_usd),
    volumeUsd: volumeUsd,
    volumeH1: volumeH1,
    volumeH24: volumeH24,
    priceChangeM5: num(ch.m5),
    priceChangeH1: num(ch.h1),
    priceChangeH24: num(ch.h24),
    buys: buys,
    sells: sells,
    buySellRatio: buySellRatio,
    createdAt: Number.isFinite(createdAt) ? new Date(createdAt).toISOString() : null,
    ageMin: ageMin,
    fdvUsd: num(a.fdv_usd),
  };
}

function normalizeDexPair(pair, nowMs) {
  if (!pair || !pair.pairAddress) return null;
  const chain = CHAIN_BY_DEX.get(pair.chainId) || CHAIN_BY_ANY.get(String(pair.chainId || "").toLowerCase());
  if (!chain) return null;
  const address = String(pair.pairAddress);
  const base = pair.baseToken || {};
  const quote = pair.quoteToken || {};
  const createdAt = num(pair.pairCreatedAt);
  const ageMin = createdAt != null ? (nowMs - createdAt) / 60000 : null;
  const txWin = (pair.txns && (pair.txns.h1 || pair.txns.m5 || pair.txns.h24 || pair.txns.h6)) || {};
  const buys = num(txWin.buys) || 0;
  const sells = num(txWin.sells) || 0;
  const buySellRatio = sells > 0 ? buys / sells : buys > 0 ? 99 : 0;
  const volumeH1 = pair.volume ? num(pair.volume.h1) : null;
  const volumeH24 = pair.volume ? num(pair.volume.h24) : null;
  const ch = pair.priceChange || {};
  const name = (base.symbol && quote.symbol) ? (base.symbol + " / " + quote.symbol) : (base.symbol || "");
  return {
    id: chain.dex + ":" + address,
    chain: chain.dex,
    geckoChain: chain.gecko,
    chainLabel: chain.label,
    address: address,
    dexId: String(pair.dexId || ""),
    name: name,
    baseSymbol: String(base.symbol || ""),
    baseName: String(base.name || ""),
    baseAddress: String(base.address || ""),
    quoteSymbol: String(quote.symbol || ""),
    priceUsd: num(pair.priceUsd),
    liquidityUsd: pair.liquidity ? num(pair.liquidity.usd) : null,
    volumeUsd: volumeH1 != null ? volumeH1 : volumeH24,
    volumeH1: volumeH1,
    volumeH24: volumeH24,
    priceChangeM5: num(ch.m5),
    priceChangeH1: num(ch.h1),
    priceChangeH24: num(ch.h24),
    buys: buys,
    sells: sells,
    buySellRatio: buySellRatio,
    createdAt: createdAt != null ? new Date(createdAt).toISOString() : null,
    ageMin: ageMin,
    fdvUsd: num(pair.fdv),
  };
}

async function fetchDexFallback() {
  const profiles = await fetchJson("https://api.dexscreener.com/token-profiles/latest/v1");
  const list = Array.isArray(profiles) ? profiles : [];
  const byChain = new Map();
  list.forEach(function (p) {
    const chain = CHAIN_BY_DEX.get(p.chainId) || CHAIN_BY_ANY.get(String(p.chainId || "").toLowerCase());
    if (!chain || !p.tokenAddress) return;
    if (!byChain.has(chain.dex)) byChain.set(chain.dex, { chain: chain, addrs: [] });
    const bucket = byChain.get(chain.dex);
    if (bucket.addrs.indexOf(p.tokenAddress) === -1 && bucket.addrs.length < 30) bucket.addrs.push(p.tokenAddress);
  });
  const nowMs = Date.now();
  const pairs = [];
  const tasks = [];
  byChain.forEach(function (bucket) {
    const url =
      "https://api.dexscreener.com/tokens/v1/" +
      encodeURIComponent(bucket.chain.dex) +
      "/" +
      bucket.addrs.map(encodeURIComponent).join(",");
    tasks.push(
      fetchJson(url)
        .then(function (rows) {
          (Array.isArray(rows) ? rows : []).forEach(function (row) {
            const p = normalizeDexPair(row, nowMs);
            if (p) pairs.push(p);
          });
        })
        .catch(function () { /* fallback is best-effort */ })
    );
  });
  await Promise.all(tasks);
  return pairs;
}

function pairPasses(pair, filters) {

  if (!pair) return false;
  if (!(num(pair.priceUsd) > 0)) return false;
  if (num(pair.liquidityUsd) == null || pair.liquidityUsd < filters.minLiquidity) return false;
  if (num(pair.volumeUsd) == null || pair.volumeUsd < filters.minVolume) return false;
  if (num(pair.ageMin) == null) return false;
  if (pair.ageMin < filters.minAgeMin) return false;
  if (pair.ageMin > filters.maxAgeMin) return false;
  if (num(pair.buySellRatio) == null || pair.buySellRatio < filters.minBuySell) return false;
  if (num(filters.minPriceChange) != null && filters.minPriceChange !== 0) {
    const ch = pair.priceChangeH1 != null ? pair.priceChangeH1 : pair.priceChangeH24;
    if (ch == null || ch < filters.minPriceChange) return false;
  }
  if (num(filters.maxLiquidity) > 0 && pair.liquidityUsd > filters.maxLiquidity) return false;
  if (filters.skipMajors) {
    const sym = String(pair.baseSymbol || "").trim().toUpperCase();
    if (MAJOR_BASE.has(sym)) return false;
  }
  return true;
}

function applyFilters(pairs, filters) {
  const passed = [];
  const failed = [];
  (pairs || []).forEach(function (p) {
    if (pairPasses(p, filters)) passed.push(p);
    else failed.push(p);
  });
  return { scanned: (pairs || []).length, passed: passed, failedCount: failed.length };
}

async function fetchJson(url) {
  const ac = new AbortController();
  const t = setTimeout(function () {
    ac.abort();
  }, FETCH_MS);
  try {
    const r = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": UA },
      signal: ac.signal,
    });
    if (!r.ok) {
      const err = new Error("upstream " + r.status);
      err.status = r.status;
      throw err;
    }
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

async function fetchNewPools(chain) {
  const url =
    "https://api.geckoterminal.com/api/v2/networks/" +
    encodeURIComponent(chain.gecko) +
    "/new_pools?page=1&include=base_token,quote_token";
  const data = await fetchJson(url);
  const tokens = tokenMap(data.included);
  const nowMs = Date.now();
  const pairs = [];
  (data.data || []).forEach(function (row) {
    const p = normalizeGeckoPool(row, tokens, chain, nowMs);
    if (p) pairs.push(p);
  });
  return pairs;
}

function rememberScan(key, pairs) {
  scanCache.at = Date.now();
  scanCache.key = key;
  scanCache.raw = pairs;
}

async function loadScan(chains) {
  const key = chains
    .map(function (c) {
      return c.gecko;
    })
    .join(",");
  const now = Date.now();
  if (scanCache.raw && scanCache.key === key && now - scanCache.at < SCAN_TTL_MS) {
    return { pairs: scanCache.raw, cached: true, fetchedAt: new Date(scanCache.at).toISOString() };
  }
  const results = await Promise.allSettled(chains.map(fetchNewPools));
  const pairs = [];
  const errors = [];
  const seen = new Set();
  function addAll(list) {
    (list || []).forEach(function (p) {
      if (!p || seen.has(p.id)) return;
      seen.add(p.id);
      pairs.push(p);
    });
  }
  results.forEach(function (r, i) {
    if (r.status === "fulfilled") addAll(r.value);
    else errors.push({ chain: chains[i].dex, error: (r.reason && r.reason.message) || "failed" });
  });
  if (errors.length || !pairs.length) {
    try { addAll(await fetchDexFallback()); }
    catch (err) { errors.push({ chain: "dexscreener", error: (err && err.message) || "failed" }); }
  }
  if (pairs.length) {
    rememberScan(key, pairs);
    return { pairs: pairs, cached: false, fetchedAt: nowIso(), errors: errors };
  }
  if (scanCache.raw && scanCache.key === key && now - scanCache.at < STALE_TTL_MS) {
    return {
      pairs: scanCache.raw,
      cached: true,
      stale: true,
      fetchedAt: new Date(scanCache.at).toISOString(),
      errors: errors,
    };
  }
  return { pairs: pairs, cached: false, fetchedAt: nowIso(), errors: errors };
}

function parsePairIds(raw) {
  const out = [];
  const seen = new Set();
  String(raw || "")
    .split(",")
    .forEach(function (part) {
      const s = part.trim();
      if (!s) return;
      const i = s.indexOf(":");
      if (i < 1) return;
      const chainTok = s.slice(0, i).toLowerCase();
      const address = s.slice(i + 1).trim();
      const chain = CHAIN_BY_ANY.get(chainTok);
      if (!chain || !address || address.length > 128 || !/^[A-Za-z0-9]+$/.test(address)) return;
      const id = chain.dex + ":" + address;
      if (seen.has(id)) return;
      seen.add(id);
      out.push({ id: id, chain: chain, address: address });
    });
  return out.slice(0, 30);
}

async function fetchGeckoMulti(chain, addresses) {
  if (!addresses.length) return [];
  const url =
    "https://api.geckoterminal.com/api/v2/networks/" +
    encodeURIComponent(chain.gecko) +
    "/pools/multi/" +
    addresses.map(encodeURIComponent).join(",");
  const data = await fetchJson(url);
  return data.data || [];
}

async function fetchDexPair(chain, address) {
  const url =
    "https://api.dexscreener.com/latest/dex/pairs/" +
    encodeURIComponent(chain.dex) +
    "/" +
    encodeURIComponent(address);
  const data = await fetchJson(url);
  const pair = (data && (data.pair || (data.pairs && data.pairs[0]))) || null;
  return pair;
}

async function loadQuotes(ids) {
  const now = Date.now();
  const needed = [];
  const out = {};
  ids.forEach(function (item) {
    const hit = quoteCache.get(item.id);
    if (hit && now - hit.at < QUOTE_TTL_MS) out[item.id] = hit.quote;
    else needed.push(item);
  });
  const byChain = new Map();
  needed.forEach(function (item) {
    const k = item.chain.gecko;
    if (!byChain.has(k)) byChain.set(k, []);
    byChain.get(k).push(item);
  });
  const tasks = [];
  byChain.forEach(function (items, gecko) {
    const chain = CHAIN_BY_GECKO.get(gecko);
    tasks.push(
      fetchGeckoMulti(
        chain,
        items.map(function (i) {
          return i.address;
        })
      )
        .then(function (rows) {
          const found = new Set();
          rows.forEach(function (row) {
            const a = row && row.attributes;
            if (!a || !a.address) return;
            const id = chain.dex + ":" + a.address;
            const priceUsd = num(a.base_token_price_usd);
            const quote = {
              id: id,
              priceUsd: priceUsd,
              liquidityUsd: num(a.reserve_in_usd),
              volumeUsd: num(a.volume_usd && (a.volume_usd.h1 != null ? a.volume_usd.h1 : a.volume_usd.h24)),
              source: "geckoterminal",
              at: nowIso(),
            };
            found.add(id.toLowerCase());
            quoteCache.set(id, { at: Date.now(), quote: quote });
            out[id] = quote;
          });
          return { chain: chain, items: items, found: found };
        })
        .catch(function () {
          return { chain: chain, items: items, found: new Set() };
        })
    );
  });
  const groups = await Promise.all(tasks);
  const missing = [];
  groups.forEach(function (g) {
    g.items.forEach(function (item) {
      if (!out[item.id]) missing.push(item);
    });
  });
  // Fallback: DexScreener, one at a time but few (open positions only).
  for (let i = 0; i < missing.length; i++) {
    const item = missing[i];
    try {
      const pair = await fetchDexPair(item.chain, item.address);
      const priceUsd = pair && num(pair.priceUsd);
      const quote = {
        id: item.id,
        priceUsd: priceUsd,
        liquidityUsd: pair && pair.liquidity ? num(pair.liquidity.usd) : null,
        volumeUsd: pair && pair.volume ? num(pair.volume.h1 != null ? pair.volume.h1 : pair.volume.h24) : null,
        source: "dexscreener",
        at: nowIso(),
      };
      quoteCache.set(item.id, { at: Date.now(), quote: quote });
      out[item.id] = quote;
    } catch (_) {
      out[item.id] = { id: item.id, priceUsd: null, error: "unavailable", at: nowIso() };
    }
  }
  return out;
}

function clientIp(req) {
  const xf = req.headers["x-forwarded-for"];
  if (typeof xf === "string" && xf.trim()) return xf.split(",")[0].trim();
  return req.ip || "unknown";
}

function rateLimit(ip) {
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.start > RATE.windowMs) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  return bucket.count <= RATE.max;
}

function mount(app) {
  const page = path.join(__dirname, "public", "apps", "paper-trader", "index.html");

  app.use(function (req, res, next) {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    const pathOnly = (req.path || "").split("?")[0];
    if (pathOnly === "/apps/paper-trader/") return res.redirect(301, "/apps/paper-trader");
    next();
  });
  app.get("/apps/paper-trader", function (_req, res) {
    res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
    res.sendFile(page);
  });

  app.get("/api/paper-trader/scan", async function (req, res) {
    if (!rateLimit(clientIp(req))) {
      return res.status(429).json({ ok: false, error: "Too many scans — wait a moment and try again." });
    }
    try {
      const parsed = parseFilters(req.query || {});
      const loaded = await loadScan(parsed.chains);
      const result = applyFilters(loaded.pairs, parsed.filters);
      const passed = result.passed.slice().sort(function (a, b) {
        return (b.liquidityUsd || 0) - (a.liquidityUsd || 0);
      });
      res.setHeader("Cache-Control", "public, max-age=10");
      res.json({
        ok: true,
        paper: true,
        scanned: result.scanned,
        passed: passed.length,
        pairs: passed,
        filters: parsed.filters,
        fetchedAt: loaded.fetchedAt,
        cached: loaded.cached,
        errors: loaded.errors || [],
      });
    } catch (err) {
      console.error("[paper-trader] scan failed", err && err.message);
      res.status(502).json({ ok: false, error: "Market data is briefly unavailable. Try again in a few seconds." });
    }
  });

  app.get("/api/paper-trader/quotes", async function (req, res) {
    if (!rateLimit(clientIp(req))) {
      return res.status(429).json({ ok: false, error: "Too many quote requests — wait a moment and try again." });
    }
    const ids = parsePairIds(req.query && req.query.pairs);
    if (!ids.length) return res.status(400).json({ ok: false, error: "Pass pairs as chain:address,…" });
    try {
      const quotes = await loadQuotes(ids);
      res.setHeader("Cache-Control", "public, max-age=5");
      res.json({ ok: true, paper: true, quotes: quotes, at: nowIso() });
    } catch (err) {
      console.error("[paper-trader] quotes failed", err && err.message);
      res.status(502).json({ ok: false, error: "Quotes are briefly unavailable. Try again in a few seconds." });
    }
  });
}

module.exports = {
  mount,
  pairPasses,
  applyFilters,
  normalizeGeckoPool,
  normalizeDexPair,
  parseFilters,
  parsePairIds,
  DEFAULT_FILTERS,
  MAJOR_BASE,
  CHAINS,
};
