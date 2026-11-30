(function () {
  "use strict";

  var E = window.PaperTraderEngine;
  if (!E) return;

  var state = E.loadState(safeGet(E.STORAGE_KEY));
  var quotes = {};
  var timer = null;
  var scanning = false;
  var resetArmed = false;
  var resetTimer = 0;
  var qa = /(?:\?|&)qa=1(?:&|$)/.test(location.search);

  if (qa) {
    state.settings.pollMs = 5000;
    state.settings.maxHoldMs = 20000;
    state.settings.takeProfit = 0.02;
    state.settings.stopLoss = 0.8;
    state.settings.minLiquidity = 0;
    state.settings.minVolume = 0;
    state.settings.minAgeMin = 0;
    state.settings.maxAgeMin = 10080;
    state.settings.minBuySell = 0;
    state.settings.minPriceChange = 0;
    state.settings.maxLiquidity = 0;
    state.settings.skipMajors = false;
    state.settings.positionSize = Math.min(state.settings.positionSize, 10);
  }

  var els = {
    error: document.querySelector("[data-error]"),
    pill: document.querySelector("[data-run-pill]"),
    pollLabel: document.querySelector("[data-poll-label]"),
    toggle: document.querySelector("[data-act='toggle']"),
    reset: document.querySelector("[data-reset]"),
    scanTime: document.querySelector("[data-scan-time]"),
    scanned: document.querySelector("[data-scanned]"),
    passed: document.querySelector("[data-passed]"),
    table: document.querySelector("[data-scan-table]"),
    positions: document.querySelector("[data-positions]"),
    log: document.querySelector("[data-log]"),
    chart: document.querySelector("[data-chart]"),
    form: document.querySelector("[data-filters]"),
    start: document.querySelector("#f-start"),
  };

  function safeGet(key) {
    try { return localStorage.getItem(key); } catch (_) { return null; }
  }
  function persist() {
    try { localStorage.setItem(E.STORAGE_KEY, JSON.stringify(state)); } catch (_) { /* private mode */ }
  }
  function showError(msg) {
    if (!els.error) return;
    if (!msg) { els.error.hidden = true; els.error.textContent = ""; return; }
    els.error.hidden = false;
    els.error.textContent = msg;
  }
  function usd(n) {
    var v = Number.isFinite(n) ? n : 0;
    var sign = v < 0 ? "-" : "";
    return sign + "$" + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function usdCompact(n) {
    if (!Number.isFinite(n)) return "—";
    var sign = n < 0 ? "-" : "";
    var abs = Math.abs(n);
    if (abs >= 1e9) return sign + "$" + (abs / 1e9).toFixed(2) + "B";
    if (abs >= 1e6) return sign + "$" + (abs / 1e6).toFixed(2) + "M";
    if (abs >= 10000) return sign + "$" + (abs / 1e3).toFixed(1) + "K";
    return usd(n);
  }
  function pct(n, digits) {
    if (!Number.isFinite(n)) return "—";
    var d = digits == null ? 1 : digits;
    var sign = n > 0 ? "+" : "";
    var abs = Math.abs(n);
    if (abs >= 1e6) return sign + (abs / 1e6).toFixed(1) + "M%";
    if (abs >= 10000) return sign + Math.round(abs).toLocaleString("en-US") + "%";
    return sign + n.toFixed(d) + "%";
  }
  function ageLabel(min) {
    if (!Number.isFinite(min)) return "—";
    if (min < 60) return Math.max(0, Math.round(min)) + "m";
    if (min < 1440) return (min / 60).toFixed(1) + "h";
    return (min / 1440).toFixed(1) + "d";
  }
  function when(ts) {
    if (!ts) return "";
    try {
      return new Date(ts).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " CT";
    } catch (_) {
      return new Date(ts).toLocaleString();
    }
  }
  function clsPnl(n) {
    if (n > 0.004) return "is-up";
    if (n < -0.004) return "is-down";
    return "";
  }
  function numClass(n) {
    if (n > 0) return "num-up";
    if (n < 0) return "num-down";
    return "";
  }
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function readFormIntoSettings() {
    if (!els.form) return;
    var f = els.form.elements;
    var s = state.settings;
    s.minLiquidity = numOr(f.minLiquidity.value, s.minLiquidity);
    s.minVolume = numOr(f.minVolume.value, s.minVolume);
    s.minAgeMin = numOr(f.minAgeMin.value, s.minAgeMin);
    s.maxAgeMin = numOr(f.maxAgeMin.value, s.maxAgeMin);
    s.minBuySell = numOr(f.minBuySell.value, s.minBuySell);
    s.minPriceChange = numOr(f.minPriceChange.value, s.minPriceChange);
    s.maxLiquidity = Math.max(0, numOr(f.maxLiquidity && f.maxLiquidity.value, s.maxLiquidity || 0));
    s.skipMajors = !!(f.skipMajors && f.skipMajors.checked);
    s.positionSize = Math.max(1, numOr(f.positionSize.value, s.positionSize));
    s.takeProfit = Math.max(0.01, numOr(f.takeProfitPct.value, s.takeProfit * 100) / 100);
    s.stopLoss = Math.min(0.95, Math.max(0.01, numOr(f.stopLossPct.value, s.stopLoss * 100) / 100));
    s.maxHoldMs = Math.max(5000, numOr(f.maxHoldMin.value, s.maxHoldMs / 60000) * 60000);
    s.feePct = Math.max(0, numOr(f.feePct.value, s.feePct * 100) / 100);
    s.slippagePct = Math.max(0, numOr(f.slippagePct.value, s.slippagePct * 100) / 100);
  }

  function numOr(v, fallback) {
    var n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  function writeForm() {
    if (!els.form) return;
    var s = state.settings;
    var f = els.form.elements;
    f.minLiquidity.value = s.minLiquidity;
    f.minVolume.value = s.minVolume;
    f.minAgeMin.value = s.minAgeMin;
    f.maxAgeMin.value = s.maxAgeMin;
    f.minBuySell.value = s.minBuySell;
    f.minPriceChange.value = s.minPriceChange;
    if (f.maxLiquidity) f.maxLiquidity.value = s.maxLiquidity || 0;
    if (f.skipMajors) f.skipMajors.checked = s.skipMajors !== false;
    f.positionSize.value = s.positionSize;
    f.takeProfitPct.value = Math.round(s.takeProfit * 1000) / 10;
    f.stopLossPct.value = Math.round(s.stopLoss * 1000) / 10;
    f.maxHoldMin.value = Math.round((s.maxHoldMs / 60000) * 10) / 10;
    f.feePct.value = Math.round(s.feePct * 1000) / 10;
    f.slippagePct.value = Math.round(s.slippagePct * 1000) / 10;
    if (els.start) els.start.value = state.startBalance;
  }

  function filterQuery() {
    var s = state.settings;
    var q = new URLSearchParams({
      minLiquidity: String(s.minLiquidity),
      minVolume: String(s.minVolume),
      minAgeMin: String(s.minAgeMin),
      maxAgeMin: String(s.maxAgeMin),
      minBuySell: String(s.minBuySell),
      minPriceChange: String(s.minPriceChange),
      maxLiquidity: String(s.maxLiquidity || 0),
      skipMajors: s.skipMajors === false ? "0" : "1",
    });
    return q.toString();
  }

  async function scan() {
    if (scanning) return;
    scanning = true;
    readFormIntoSettings();
    try {
      var r = await fetch("/api/paper-trader/scan?" + filterQuery(), { headers: { Accept: "application/json" } });
      var data = await r.json();
      if (!r.ok || !data.ok) throw new Error(data.error || "Scan failed");
      state.lastScan = data;
      showError(data.errors && data.errors.length && !data.scanned ? "Market data is briefly unavailable." : "");
      if (state.running) maybeBuy(data.pairs || []);
      persist();
      render();
    } catch (err) {
      showError((err && err.message) || "Scan failed. Try again in a few seconds.");
    } finally {
      scanning = false;
    }
  }

  async function refreshQuotes() {
    if (!state.positions.length) return;
    var pairs = state.positions.map(function (p) { return p.pairId; }).join(",");
    var r = await fetch("/api/paper-trader/quotes?pairs=" + encodeURIComponent(pairs), { headers: { Accept: "application/json" } });
    var data = await r.json();
    if (!r.ok || !data.ok) throw new Error(data.error || "Quotes failed");
    quotes = data.quotes || {};
    var now = Date.now();
    state.positions.forEach(function (p) {
      var q = quotes[p.pairId];
      if (q && q.priceUsd > 0) {
        p.lastMid = q.priceUsd;
        p.lastMark = E.markToMarket(p, q.priceUsd);
        p.lastAt = now;
      }
    });
  }

  function maybeBuy(pairs) {
    var now = Date.now();
    (pairs || []).forEach(function (pair) {
      if (!state.running) return;
      if (E.canOpen(state, pair, now)) return;
      E.openPosition(state, pair, now);
    });
  }

  function maybeExit() {
    var now = Date.now();
    var open = state.positions.slice();
    open.forEach(function (p) {
      var q = quotes[p.pairId];
      var mid = q && q.priceUsd > 0 ? q.priceUsd : p.lastMid;
      var reason = E.checkExit(p, mid, now);
      if (reason) E.closePosition(state, p.id, mid, reason, now);
    });
  }

  async function tick() {
    if (!state.running) return;
    readFormIntoSettings();
    try {
      await refreshQuotes();
      maybeExit();
      await scan();
      E.snapshotEquity(state, quotes, Date.now());
      persist();
      render();
    } catch (err) {
      showError((err && err.message) || "Update failed.");
      render();
    }
  }

  function startTimer() {
    stopTimer();
    var ms = Math.max(5000, state.settings.pollMs || 15000);
    timer = setInterval(function () { tick(); }, ms);
  }
  function stopTimer() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  function setRunning(on) {
    state.running = !!on;
    persist();
    if (state.running) {
      startTimer();
      tick();
    } else {
      stopTimer();
    }
    render();
  }

  function resetBook() {
    var start = numOr(els.start && els.start.value, state.startBalance);
    var keep = Object.assign({}, state.settings, { startBalance: start });
    var was = state.running;
    stopTimer();
    state = E.freshState(keep);
    quotes = {};
    state.running = false;
    persist();
    resetArmed = false;
    if (els.reset) els.reset.textContent = "Reset book";
    els.reset && els.reset.classList.remove("is-danger");
    render();
    if (was) { /* stay paused after reset — user starts again */ }
    scan();
  }

  function renderStats() {
    var st = E.statsOf(state, quotes);
    setText("[data-stat='equity']", usd(st.equity), clsPnl(st.pnl));
    setText("[data-stat='pnl']", usd(st.pnl) + " (" + pct(st.pnlPct) + ")", clsPnl(st.pnl));
    setText("[data-stat='cash']", usd(st.cash), "");
    setText("[data-stat='openPnl']", usd(st.openPnl), clsPnl(st.openPnl));
    setText("[data-stat='openCount']", st.openCount + (st.openCount === 1 ? " position" : " positions"), "");
    setText("[data-stat='realized']", usd(st.realized), clsPnl(st.realized));
    setText("[data-stat='trades']", st.trades + (st.trades === 1 ? " closed trade" : " closed trades"), "");
    setText("[data-stat='winRate']", st.trades ? st.winRate.toFixed(0) + "%" : "—", "");
    setText("[data-stat='wl']", st.wins + " wins · " + st.losses + " losses", "");
  }

  function setText(sel, text, cls) {
    var el = document.querySelector(sel);
    if (!el) return;
    el.textContent = text;
    el.classList.remove("is-up", "is-down");
    if (cls) el.classList.add(cls);
  }

  function renderScan() {
    var scan = state.lastScan;
    if (els.scanned) els.scanned.textContent = scan ? String(scan.scanned || 0) : "0";
    if (els.passed) els.passed.textContent = scan ? String(scan.passed || 0) : "0";
    if (els.scanTime) {
      els.scanTime.textContent = scan && scan.fetchedAt
        ? "Last scan " + when(Date.parse(scan.fetchedAt)) + (scan.cached ? " (cached)" : "")
        : "Waiting for the first scan.";
    }
    if (!els.table) return;
    var pairs = (scan && scan.pairs) || [];
    if (!pairs.length) {
      els.table.innerHTML = '<p class="empty">No pairs passed the current filters. Loosen them, or wait for the next batch of new pools.</p>';
      return;
    }
    var rows = pairs.slice(0, 40).map(function (p) {
      var chg = p.priceChangeH1 != null ? p.priceChangeH1 : p.priceChangeH24;
      return "<tr>" +
        "<td data-label='Pair'><span class='pair-name'>" + esc(p.baseSymbol || p.name) + "</span><span class='pair-meta'>" + esc(p.name) + "</span></td>" +
        "<td data-label='Chain'><span class='badge'>" + esc(p.chainLabel || p.chain) + "</span></td>" +
        "<td data-label='Liquidity'>" + usdCompact(p.liquidityUsd) + "</td>" +
        "<td data-label='Volume'>" + usdCompact(p.volumeUsd) + "</td>" +
        "<td data-label='Buy/sell'>" + (Number.isFinite(p.buySellRatio) ? p.buySellRatio.toFixed(2) + "×" : "—") + "</td>" +
        "<td data-label='1h change' class='" + numClass(chg) + "'>" + pct(chg) + "</td>" +
        "<td data-label='Age'>" + ageLabel(p.ageMin) + "</td>" +
        "</tr>";
    }).join("");
    els.table.innerHTML = "<table class='data'><thead><tr>" +
      "<th>Pair</th><th>Chain</th><th>Liquidity</th><th>Volume</th><th>Buy/sell</th><th>1h change</th><th>Age</th>" +
      "</tr></thead><tbody>" + rows + "</tbody></table>";
  }

  function renderPositions() {
    if (!els.positions) return;
    if (!state.positions.length) {
      els.positions.innerHTML = '<p class="empty">No open simulated positions. Start the bot to buy pairs that pass the filters.</p>';
      return;
    }
    els.positions.innerHTML = '<div class="pos-list">' + state.positions.map(function (p) {
      var mid = p.lastMid;
      var mark = E.markToMarket(p, mid);
      var pnl = mark - p.cost;
      var move = p.entryMid ? ((mid - p.entryMid) / p.entryMid) * 100 : 0;
      var left = Math.max(0, p.maxHoldUntil - Date.now());
      return '<article class="pos-card">' +
        '<div class="pos-top"><div><span class="pair-name">' + esc(p.symbol) + '</span><span class="pair-meta">' + esc(p.chainLabel || p.chain) + " · opened " + when(p.openedAt) + "</span></div>" +
        '<div class="stat-value ' + clsPnl(pnl) + '">' + usd(pnl) + "</div></div>" +
        '<div class="pos-grid">' +
        "<div>Entry mid <b>" + fmtPx(p.entryMid) + "</b></div>" +
        "<div>Last mid <b>" + fmtPx(mid) + "</b> <span class='" + numClass(move) + "'>" + pct(move) + "</span></div>" +
        "<div>Mark <b>" + usd(mark) + "</b></div>" +
        "<div>Hold left <b>" + holdLabel(left) + "</b></div>" +
        "</div>" +
        '<div class="pos-actions"><button type="button" class="ghost-btn" data-close="' + esc(p.id) + '">Close</button></div>' +
        "</article>";
    }).join("") + "</div>";
  }

  function fmtPx(n) {
    if (!(n > 0)) return "—";
    if (n >= 1) return usd(n);
    return "$" + n.toPrecision(4);
  }
  function holdLabel(ms) {
    var s = Math.round(ms / 1000);
    if (s < 60) return s + "s";
    if (s < 3600) return Math.round(s / 60) + "m";
    return (s / 3600).toFixed(1) + "h";
  }

  function renderLog() {
    if (!els.log) return;
    if (!state.trades.length) {
      els.log.innerHTML = '<p class="empty">Closed trades will land here, with the reason (take-profit, stop-loss, time, or manual).</p>';
      return;
    }
    var reasonLabel = { tp: "Take-profit", sl: "Stop-loss", time: "Max hold", manual: "Manual close" };
    els.log.innerHTML = '<div class="log-list">' + state.trades.slice(0, 40).map(function (t) {
      return '<article class="log-card"><div class="log-top"><div><span class="pair-name">' + esc(t.symbol) + '</span>' +
        '<span class="pair-meta">' + esc(reasonLabel[t.reason] || t.reason) + " · " + when(t.closedAt) + "</span></div>" +
        '<div class="stat-value ' + clsPnl(t.pnl) + '">' + usd(t.pnl) + " <span class='stat-sub'>" + pct(t.pnlPct) + "</span></div></div>" +
        '<div class="pos-grid"><div>Entry <b>' + fmtPx(t.entryMid) + "</b></div><div>Exit <b>" + fmtPx(t.exitMid) + "</b></div>" +
        "<div>Cost <b>" + usd(t.cost) + "</b></div><div>Proceeds <b>" + usd(t.proceeds) + "</b></div></div></article>";
    }).join("") + "</div>";
  }

  function renderRun() {
    if (els.pill) {
      els.pill.textContent = state.running ? "Running" : "Paused";
      els.pill.classList.toggle("is-on", state.running);
      els.pill.classList.toggle("is-off", !state.running);
    }
    if (els.toggle) els.toggle.textContent = state.running ? "Pause bot" : "Start bot";
    if (els.pollLabel) {
      var sec = Math.round((state.settings.pollMs || 15000) / 1000);
      els.pollLabel.textContent = state.running
        ? "Polling every " + sec + "s while this page is open."
        : "Paused. Polls every " + sec + "s once you start the bot.";
    }
  }

  function renderChart() {
    var canvas = els.chart;
    if (!canvas || !canvas.getContext) return;
    var ctx = canvas.getContext("2d");
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var cssW = canvas.clientWidth || 800;
    var cssH = canvas.clientHeight || 180;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    var hist = state.equityHistory || [];
    if (hist.length < 1) return;
    var pad = { l: 8, r: 56, t: 12, b: 16 };
    var w = cssW - pad.l - pad.r;
    var h = cssH - pad.t - pad.b;
    var vals = hist.map(function (p) { return p.equity; });
    var lo = Math.min.apply(null, vals.concat([state.startBalance]));
    var hi = Math.max.apply(null, vals.concat([state.startBalance]));
    if (hi - lo < 1) { hi += 1; lo -= 1; }
    var t0 = hist[0].t;
    var t1 = hist[hist.length - 1].t;
    if (t1 === t0) t1 = t0 + 1;
    function x(t) { return pad.l + ((t - t0) / (t1 - t0)) * w; }
    function y(v) { return pad.t + (1 - (v - lo) / (hi - lo)) * h; }
    ctx.strokeStyle = "rgba(255,255,255,0.07)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.l, y(state.startBalance));
    ctx.lineTo(cssW - pad.r, y(state.startBalance));
    ctx.stroke();
    ctx.beginPath();
    hist.forEach(function (p, i) {
      if (i === 0) ctx.moveTo(x(p.t), y(p.equity));
      else ctx.lineTo(x(p.t), y(p.equity));
    });
    var last = hist[hist.length - 1].equity;
    var stroke = last >= state.startBalance ? "#6dce8b" : "#e07a6a";
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 2;
    ctx.stroke();
    var grad = ctx.createLinearGradient(0, pad.t, 0, cssH - pad.b);
    grad.addColorStop(0, last >= state.startBalance ? "rgba(109,206,139,0.18)" : "rgba(224,122,106,0.16)");
    grad.addColorStop(1, "rgba(10,10,11,0)");
    ctx.lineTo(x(hist[hist.length - 1].t), cssH - pad.b);
    ctx.lineTo(x(hist[0].t), cssH - pad.b);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.fillStyle = "#5e5a52";
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textAlign = "right";
    ctx.fillText(usd(hi), cssW - 6, pad.t + 10);
    ctx.fillText(usd(lo), cssW - 6, cssH - 6);
  }

  function render() {
    renderRun();
    renderStats();
    renderScan();
    renderPositions();
    renderLog();
    renderChart();
  }

  document.addEventListener("click", function (ev) {
    var btn = ev.target.closest("[data-act], [data-close]");
    if (!btn) return;
    var act = btn.getAttribute("data-act");
    if (act === "toggle") {
      readFormIntoSettings();
      setRunning(!state.running);
      return;
    }
    if (act === "scan") {
      readFormIntoSettings();
      persist();
      scan();
      return;
    }
    if (act === "apply-start") {
      if (els.start) state.startBalance = Math.max(1, numOr(els.start.value, 65));
      persist();
      return;
    }
    if (act === "reset") {
      if (!resetArmed) {
        resetArmed = true;
        btn.classList.add("is-danger");
        btn.textContent = "Confirm reset";
        clearTimeout(resetTimer);
        resetTimer = setTimeout(function () {
          resetArmed = false;
          btn.classList.remove("is-danger");
          btn.textContent = "Reset book";
        }, 4000);
        return;
      }
      clearTimeout(resetTimer);
      resetBook();
      return;
    }
    var closeId = btn.getAttribute("data-close");
    if (closeId) {
      var pos = state.positions.filter(function (p) { return p.id === closeId; })[0];
      var mid = pos && pos.lastMid;
      E.closePosition(state, closeId, mid, "manual", Date.now());
      E.snapshotEquity(state, quotes, Date.now());
      persist();
      render();
    }
  });

  els.form && els.form.addEventListener("change", function () {
    readFormIntoSettings();
    persist();
    if (els.pollLabel) renderRun();
  });

  window.addEventListener("resize", function () { renderChart(); });

  var wrap = document.querySelector("[data-filters-wrap]");
  if (wrap && window.matchMedia("(max-width: 1099px)").matches) wrap.removeAttribute("open");

  writeForm();
  render();
  scan();
  if (state.running) startTimer();
})();
