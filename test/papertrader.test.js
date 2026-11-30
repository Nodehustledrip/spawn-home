"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  pairPasses,
  applyFilters,
  normalizeGeckoPool,
  normalizeDexPair,
  parseFilters,
  parsePairIds,
  DEFAULT_FILTERS,
} = require("../papertrader");
const engine = require("../public/apps/paper-trader/engine.js");

const chain = { gecko: "solana", dex: "solana", label: "Solana" };

function pool(over) {
  const a = Object.assign(
    {
      address: "SoMePair11111111111111111111111111111111111",
      name: "TEST / SOL",
      base_token_price_usd: "0.01",
      reserve_in_usd: "20000",
      pool_created_at: new Date(Date.now() - 30 * 60000).toISOString(),
      volume_usd: { h1: "5000", h24: "8000" },
      price_change_percentage: { m5: "2", h1: "8", h24: "8" },
      fdv_usd: "50000",
      transactions: { h1: { buys: 20, sells: 10 } },
    },
    over || {}
  );
  return {
    attributes: a,
    relationships: {
      base_token: { data: { id: "solana_base" } },
      quote_token: { data: { id: "solana_quote" } },
      dex: { data: { id: "raydium" } },
    },
  };
}

const included = new Map([
  ["solana_base", { id: "solana_base", attributes: { symbol: "TEST", name: "Test Token", address: "Base111" } }],
  ["solana_quote", { id: "solana_quote", attributes: { symbol: "SOL", name: "Wrapped SOL", address: "So111" } }],
]);

test("normalizeGeckoPool maps liquidity, volume, buy/sell, age", () => {
  const p = normalizeGeckoPool(pool(), included, chain, Date.now());
  assert.equal(p.id, "solana:SoMePair11111111111111111111111111111111111");
  assert.equal(p.baseSymbol, "TEST");
  assert.equal(p.quoteSymbol, "SOL");
  assert.equal(p.liquidityUsd, 20000);
  assert.equal(p.volumeUsd, 5000);
  assert.equal(p.buySellRatio, 2);
  assert.ok(p.ageMin > 29 && p.ageMin < 31);
  assert.equal(p.priceUsd, 0.01);
});

test("pairPasses accepts a healthy fresh pool and rejects thin or old ones", () => {
  const ok = normalizeGeckoPool(pool(), included, chain, Date.now());
  assert.equal(pairPasses(ok, DEFAULT_FILTERS), true);

  const thin = normalizeGeckoPool(pool({ reserve_in_usd: "100" }), included, chain, Date.now());
  assert.equal(pairPasses(thin, DEFAULT_FILTERS), false);

  const quiet = normalizeGeckoPool(pool({ volume_usd: { h1: "10", h24: "10" } }), included, chain, Date.now());
  assert.equal(pairPasses(quiet, DEFAULT_FILTERS), false);

  const tooNew = normalizeGeckoPool(
    pool({ pool_created_at: new Date(Date.now() - 60 * 1000).toISOString() }),
    included,
    chain,
    Date.now()
  );
  assert.equal(pairPasses(tooNew, DEFAULT_FILTERS), false);

  const tooOld = normalizeGeckoPool(
    pool({ pool_created_at: new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString() }),
    included,
    chain,
    Date.now()
  );
  assert.equal(pairPasses(tooOld, DEFAULT_FILTERS), false);

  const moreSells = normalizeGeckoPool(
    pool({ transactions: { h1: { buys: 5, sells: 20 } } }),
    included,
    chain,
    Date.now()
  );
  assert.equal(pairPasses(moreSells, DEFAULT_FILTERS), false);
});

test("applyFilters reports scanned vs passed", () => {
  const a = normalizeGeckoPool(pool(), included, chain, Date.now());
  const b = normalizeGeckoPool(pool({ address: "OtherPair111111111111111111111111111111111", reserve_in_usd: "50" }), included, chain, Date.now());
  const r = applyFilters([a, b], DEFAULT_FILTERS);
  assert.equal(r.scanned, 2);
  assert.equal(r.passed.length, 1);
  assert.equal(r.passed[0].id, a.id);
});

test("parseFilters clamps and swaps inverted ages", () => {
  const p = parseFilters({ minAgeMin: "100", maxAgeMin: "10", minLiquidity: "-5" });
  assert.equal(p.filters.minAgeMin, 10);
  assert.equal(p.filters.maxAgeMin, 100);
  assert.equal(p.filters.minLiquidity, 0);
});

test("parsePairIds accepts chain:address and drops junk", () => {
  const ids = parsePairIds("solana:Abcdef123,ethereum:0x123,nope,eth:zzz!,solana:Abcdef123");
  assert.equal(ids.length, 2);
  assert.equal(ids[0].id, "solana:Abcdef123");
  const hex = parsePairIds("eth:0xabcDEF1234567890");
  assert.equal(hex[0].chain.dex, "ethereum");
  assert.equal(hex[0].address, "0xabcDEF1234567890");
});

test("fillBuy and fillSell apply 1% fee and 1% slippage each way", () => {
  const buy = engine.fillBuy(100, 10, 0.01, 0.01);
  assert.equal(buy.entryEffective, 101);
  assert.ok(Math.abs(buy.tokens - (10 * 0.99) / 101) < 1e-12);
  const sell = engine.fillSell(buy.tokens, 100, 0.01, 0.01);
  // Round trip at the same mid is a loss of ~4%
  assert.ok(sell.proceeds < 10);
  assert.ok(sell.proceeds > 9.5);
  const pnlPct = (sell.proceeds - 10) / 10;
  assert.ok(pnlPct < -0.03 && pnlPct > -0.05);
});

test("checkExit hits take-profit, stop-loss, and time", () => {
  const pos = { entryMid: 10, takeProfit: 0.5, stopLoss: 0.25, maxHoldUntil: 1000 };
  assert.equal(engine.checkExit(pos, 15, 0), "tp");
  assert.equal(engine.checkExit(pos, 7.5, 0), "sl");
  assert.equal(engine.checkExit(pos, 11, 1000), "time");
  assert.equal(engine.checkExit(pos, 11, 999), null);
});

test("open and close a simulated position updates cash and the trade log", () => {
  const state = engine.freshState({ startBalance: 65, positionSize: 10, feePct: 0.01, slippagePct: 0.01 });
  const pair = { id: "solana:abc", chain: "solana", chainLabel: "Solana", address: "abc", baseSymbol: "TEST", name: "TEST / SOL", priceUsd: 1 };
  const opened = engine.openPosition(state, pair, 1);
  assert.equal(opened.ok, true);
  assert.equal(state.cash, 55);
  assert.equal(state.positions.length, 1);
  const mid = 1.6; // +60% mid, should exceed 50% TP before close
  assert.equal(engine.checkExit(state.positions[0], mid, 2), "tp");
  const closed = engine.closePosition(state, state.positions[0].id, mid, "tp", 2);
  assert.equal(closed.ok, true);
  assert.equal(state.positions.length, 0);
  assert.equal(state.trades.length, 1);
  assert.ok(state.trades[0].pnl > 0);
  const st = engine.statsOf(state, {});
  assert.equal(st.wins, 1);
  assert.ok(st.equity > 65);
});

test("does not re-enter a pair already traded this book", () => {
  const state = engine.freshState({ startBalance: 65, positionSize: 10 });
  const pair = { id: "solana:abc", chain: "solana", address: "abc", baseSymbol: "TEST", name: "TEST", priceUsd: 1 };
  assert.equal(engine.openPosition(state, pair, 1).ok, true);
  engine.closePosition(state, state.positions[0].id, 1, "manual", 2);
  const again = engine.openPosition(state, pair, 3);
  assert.equal(again.ok, false);
  assert.equal(again.reason, "already-traded");
});

test("loadState round-trips through JSON", () => {
  const s = engine.freshState({ startBalance: 80 });
  s.cash = 70;
  const loaded = engine.loadState(JSON.stringify(s));
  assert.equal(loaded.startBalance, 80);
  assert.equal(loaded.cash, 70);
  assert.equal(loaded.version, 1);
});

test("rejects major bases and oversized liquidity when those filters are on", () => {
  const weth = normalizeGeckoPool(pool({ name: "WETH / USDC" }), included, chain, Date.now());
  weth.baseSymbol = "WETH";
  assert.equal(pairPasses(weth, DEFAULT_FILTERS), false);
  const huge = normalizeGeckoPool(pool({ reserve_in_usd: "8000000" }), included, chain, Date.now());
  assert.equal(pairPasses(huge, DEFAULT_FILTERS), false);
  const ok = normalizeGeckoPool(pool(), included, chain, Date.now());
  assert.equal(pairPasses(ok, DEFAULT_FILTERS), true);
  const allow = Object.assign({}, DEFAULT_FILTERS, { skipMajors: false, maxLiquidity: 0 });
  assert.equal(pairPasses(weth, allow), true);
});

test("normalizeDexPair maps a DexScreener pair", () => {
  const now = Date.now();
  const p = normalizeDexPair({
    chainId: "solana",
    dexId: "pumpfun",
    pairAddress: "Pair111111111111111111111111111111111111",
    baseToken: { address: "Base111", name: "Test Token", symbol: "TEST" },
    quoteToken: { address: "So111", name: "Wrapped SOL", symbol: "SOL" },
    priceUsd: "0.02",
    txns: { h1: { buys: 12, sells: 4 } },
    volume: { h1: 3000, h24: 9000 },
    priceChange: { h1: 15, h24: 15 },
    liquidity: { usd: 12000 },
    pairCreatedAt: now - 20 * 60000,
    fdv: 40000,
  }, now);
  assert.equal(p.chain, "solana");
  assert.equal(p.baseSymbol, "TEST");
  assert.equal(p.liquidityUsd, 12000);
  assert.equal(p.volumeUsd, 3000);
  assert.equal(p.buySellRatio, 3);
  assert.ok(p.ageMin > 19 && p.ageMin < 21);
});
