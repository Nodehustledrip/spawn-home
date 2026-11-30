/* Spawn Paper Trader — pure trade math. No network. Works in the browser and in tests. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PaperTraderEngine = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var STORAGE_KEY = "spawn-paper-trader-v1";

  var DEFAULTS = {
    startBalance: 65,
    positionSize: 10,
    maxPositions: 4,
    takeProfit: 0.5,
    stopLoss: 0.25,
    maxHoldMs: 4 * 60 * 60 * 1000,
    feePct: 0.01,
    slippagePct: 0.01,
    pollMs: 15000,
    minLiquidity: 8000,
    minVolume: 2000,
    minAgeMin: 5,
    maxAgeMin: 1440,
    minBuySell: 1.1,
    minPriceChange: 0,
    maxLiquidity: 5000000,
    skipMajors: true,
  };

  function money(n) {
    if (!Number.isFinite(n)) return 0;
    return Math.round(n * 100) / 100;
  }

  function clamp(n, min, max) {
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }

  function fillBuy(mid, sizeUsd, feePct, slipPct) {
    var entryEffective = mid * (1 + slipPct);
    var tokens = (sizeUsd * (1 - feePct)) / entryEffective;
    return { entryMid: mid, entryEffective: entryEffective, tokens: tokens, cost: sizeUsd };
  }

  function fillSell(tokens, mid, feePct, slipPct) {
    var exitEffective = mid * (1 - slipPct);
    var proceeds = tokens * exitEffective * (1 - feePct);
    return { exitMid: mid, exitEffective: exitEffective, proceeds: proceeds };
  }

  function markToMarket(position, mid) {
    if (!position || !(mid > 0)) return position.lastMark || 0;
    return position.tokens * mid;
  }

  function checkExit(position, mid, now) {
    if (!position) return null;
    if (now >= position.maxHoldUntil) return "time";
    if (mid >= position.entryMid * (1 + position.takeProfit)) return "tp";
    if (mid <= position.entryMid * (1 - position.stopLoss)) return "sl";
    return null;
  }

  function equityOf(cash, positions, quotes) {
    var eq = cash;
    (positions || []).forEach(function (p) {
      var q = quotes && quotes[p.pairId];
      var mid = q && q.priceUsd > 0 ? q.priceUsd : p.lastMid;
      eq += markToMarket(p, mid);
    });
    return money(eq);
  }

  function canOpen(state, pair, now) {
    if (!state || !pair) return "no-pair";
    if (state.positions.length >= state.settings.maxPositions) return "max-positions";
    if (state.cash < state.settings.positionSize) return "no-cash";
    if (!(pair.priceUsd > 0)) return "no-price";
    if (state.positions.some(function (p) { return p.pairId === pair.id; })) return "already-open";
    if ((state.boughtIds || []).indexOf(pair.id) !== -1) return "already-traded";
    return null;
  }

  function openPosition(state, pair, now) {
    var reason = canOpen(state, pair, now);
    if (reason) return { ok: false, reason: reason, state: state };
    var s = state.settings;
    var fill = fillBuy(pair.priceUsd, s.positionSize, s.feePct, s.slippagePct);
    var pos = {
      id: "p" + now + "-" + Math.random().toString(36).slice(2, 8),
      pairId: pair.id,
      chain: pair.chain,
      chainLabel: pair.chainLabel,
      address: pair.address,
      symbol: pair.baseSymbol || pair.name,
      name: pair.name,
      openedAt: now,
      entryMid: fill.entryMid,
      entryEffective: fill.entryEffective,
      tokens: fill.tokens,
      cost: fill.cost,
      takeProfit: s.takeProfit,
      stopLoss: s.stopLoss,
      maxHoldUntil: now + s.maxHoldMs,
      lastMid: fill.entryMid,
      lastMark: fill.tokens * fill.entryMid,
      lastAt: now,
    };
    state.cash = money(state.cash - fill.cost);
    state.positions.push(pos);
    if (state.boughtIds.indexOf(pair.id) === -1) state.boughtIds.push(pair.id);
    return { ok: true, position: pos, state: state };
  }

  function closePosition(state, positionId, mid, reason, now) {
    var idx = -1;
    for (var i = 0; i < state.positions.length; i++) {
      if (state.positions[i].id === positionId) { idx = i; break; }
    }
    if (idx < 0) return { ok: false, reason: "missing", state: state };
    var pos = state.positions[idx];
    var px = mid > 0 ? mid : pos.lastMid;
    var fill = fillSell(pos.tokens, px, state.settings.feePct, state.settings.slippagePct);
    var proceeds = money(fill.proceeds);
    var pnl = money(proceeds - pos.cost);
    var trade = {
      id: pos.id,
      pairId: pos.pairId,
      chain: pos.chain,
      chainLabel: pos.chainLabel,
      symbol: pos.symbol,
      name: pos.name,
      openedAt: pos.openedAt,
      closedAt: now,
      entryMid: pos.entryMid,
      exitMid: fill.exitMid,
      cost: pos.cost,
      proceeds: proceeds,
      pnl: pnl,
      pnlPct: pos.cost ? (pnl / pos.cost) * 100 : 0,
      reason: reason || "manual",
      holdMs: now - pos.openedAt,
    };
    state.cash = money(state.cash + proceeds);
    state.positions.splice(idx, 1);
    state.trades.unshift(trade);
    return { ok: true, trade: trade, state: state };
  }

  function statsOf(state, quotes) {
    var equity = equityOf(state.cash, state.positions, quotes);
    var closed = state.trades || [];
    var wins = closed.filter(function (t) { return t.pnl > 0; }).length;
    var losses = closed.filter(function (t) { return t.pnl < 0; }).length;
    var realized = closed.reduce(function (a, t) { return a + t.pnl; }, 0);
    var openCost = state.positions.reduce(function (a, p) { return a + p.cost; }, 0);
    var openMark = state.positions.reduce(function (a, p) {
      var q = quotes && quotes[p.pairId];
      var mid = q && q.priceUsd > 0 ? q.priceUsd : p.lastMid;
      return a + markToMarket(p, mid);
    }, 0);
    var openPnl = money(openMark - openCost);
    var start = state.startBalance;
    return {
      equity: equity,
      cash: money(state.cash),
      openPnl: openPnl,
      realized: money(realized),
      pnl: money(equity - start),
      pnlPct: start ? ((equity - start) / start) * 100 : 0,
      trades: closed.length,
      wins: wins,
      losses: losses,
      winRate: closed.length ? (wins / closed.length) * 100 : 0,
      openCount: state.positions.length,
    };
  }

  function snapshotEquity(state, quotes, now) {
    var eq = equityOf(state.cash, state.positions, quotes);
    var hist = state.equityHistory || [];
    var last = hist[hist.length - 1];
    if (last && now - last.t < 4000 && last.equity === eq) return state;
    hist.push({ t: now, equity: eq });
    if (hist.length > 720) hist = hist.slice(hist.length - 720);
    state.equityHistory = hist;
    return state;
  }

  function freshState(settings) {
    var s = Object.assign({}, DEFAULTS, settings || {});
    var start = clamp(s.startBalance, 1, 100000);
    s.startBalance = start;
    s.positionSize = clamp(s.positionSize, 1, start);
    s.maxPositions = Math.round(clamp(s.maxPositions, 1, 12));
    s.takeProfit = clamp(s.takeProfit, 0.01, 20);
    s.stopLoss = clamp(s.stopLoss, 0.01, 0.95);
    s.maxHoldMs = clamp(s.maxHoldMs, 5000, 7 * 24 * 60 * 60 * 1000);
    s.feePct = clamp(s.feePct, 0, 0.1);
    s.slippagePct = clamp(s.slippagePct, 0, 0.2);
    s.pollMs = clamp(s.pollMs, 5000, 120000);
    return {
      version: 1,
      settings: s,
      startBalance: start,
      cash: start,
      positions: [],
      trades: [],
      boughtIds: [],
      equityHistory: [{ t: Date.now(), equity: start }],
      running: false,
      lastScan: null,
    };
  }

  function loadState(raw) {
    if (!raw) return freshState();
    try {
      var data = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (!data || data.version !== 1) return freshState();
      var state = freshState(data.settings);
      state.startBalance = clamp(data.startBalance, 1, 100000);
      state.cash = Number.isFinite(data.cash) ? data.cash : state.startBalance;
      state.positions = Array.isArray(data.positions) ? data.positions : [];
      state.trades = Array.isArray(data.trades) ? data.trades : [];
      state.boughtIds = Array.isArray(data.boughtIds) ? data.boughtIds : [];
      state.equityHistory = Array.isArray(data.equityHistory) && data.equityHistory.length
        ? data.equityHistory
        : [{ t: Date.now(), equity: state.startBalance }];
      state.running = !!data.running;
      state.lastScan = data.lastScan || null;
      return state;
    } catch (_) {
      return freshState();
    }
  }

  return {
    STORAGE_KEY: STORAGE_KEY,
    DEFAULTS: DEFAULTS,
    money: money,
    fillBuy: fillBuy,
    fillSell: fillSell,
    markToMarket: markToMarket,
    checkExit: checkExit,
    equityOf: equityOf,
    canOpen: canOpen,
    openPosition: openPosition,
    closePosition: closePosition,
    statsOf: statsOf,
    snapshotEquity: snapshotEquity,
    freshState: freshState,
    loadState: loadState,
  };
});
