"use strict";
// "The gate" on the Overview tab: every included run as a tile, stopped at the
// first check it fails. Tiles are buttons rather than a canvas, so each run has
// its own focus, label and tap target, and only transform and opacity animate.
// Uses the helpers in app.js, which loads after this file.

const Gate = (() => {
  // Below this stage width the gates stack from top to bottom.
  const WIDE_FROM = 820;
  const PILE_HEIGHT = 200;
  const PAGE = 8;

  let runs = [];
  let limits = null;
  let stage, card, tip;
  let tiles = [];
  let flights = [];
  let played = false;
  let onScreen = false;
  let width = 0;
  let narrow = false;
  let openGate = null;
  let listed = PAGE;
  let current = 0;

  const names = () => INC_CHECKS.map(([, name]) => name);
  // Shorter on the gates themselves, where neighbouring labels share a narrow column.
  const GATE_NAMES = ["Trades", "Profit factor", "Average result", "Drawdown", "Total return"];
  const needs = () => [
    limits.minTrades + " or more",
    limits.minProfitFactor + " or more",
    "above zero",
    limits.maxDrawdownPct + "% or less",
    "zero or better",
  ];

  function describe(run) {
    const failed = GateLogic.failedChecks(run).map((k) => names()[GateLogic.KEYS.indexOf(k)].toLowerCase());
    return {
      title: run.symbol + " · " + strategyLabel(run.strategy) + (run.riskProfile ? " · " + RISK[run.riskProfile] : ""),
      facts: periodLabel(run.period) + " · " + run.metrics.trades + (run.metrics.trades === 1 ? " trade" : " trades"),
      result: failed.length ? "Failed: " + failed.join(", ") : "Passed all five checks",
    };
  }

  function winnersLabel() {
    const passed = runs.filter((r) => r.verdict === "pass");
    const kinds = [...new Set(passed.map((r) => strategyLabel(r.strategy) + " on " + r.symbol))];
    if (!passed.length) return "No run got through";
    return kinds.length === 1
      ? kinds[0] + (passed.length > 1 ? ", " + passed.length + " runs" : "")
      : kinds.length + " strategies, " + passed.length + " runs";
  }

  // A fixed shuffle, so the stream looks loose and every visit looks the same.
  const noise = (i) => { const x = Math.sin((i + 1) * 12.9898) * 43758.5453; return x - Math.floor(x); };

  // ---------- layout ----------

  // The largest tile pitch at which every pile fits its own column.
  function pitchFor(counts, widths) {
    for (let p = 22; p > 8; p--) {
      const rows = Math.floor(PILE_HEIGHT / p);
      if (counts.every((n, i) => Math.ceil(n / rows) * p <= widths[i] - 20)) return p;
    }
    return 8;
  }

  function wideLayout(sum) {
    const finish = 190;
    const least = 116;
    const spare = width - finish - least * sum.stopped.length;
    const all = sum.stopped.reduce((a, b) => a + b, 0) || 1;
    const widths = sum.stopped.map((n) => least + (spare * n) / all);
    const pitch = pitchFor(sum.stopped, widths);
    const rows = Math.floor(PILE_HEIGHT / pitch);
    const head = 62;
    const floor = head + PILE_HEIGHT;
    let x = 0;
    const gates = widths.map((w) => { const g = { left: x, width: w, post: x + w - 4 }; x += w; return g; });
    const slot = (gate, n) => {
      if (gate === gates.length) {
        const size = 30;
        return { x: x + 24, y: head + 24 + n * (size + 12), size };
      }
      return {
        x: gates[gate].post - 8 - (Math.floor(n / rows) + 1) * pitch + 4,
        y: floor - ((n % rows) + 1) * pitch,
        size: pitch - 4,
      };
    };
    return { gates, slot, finish: { left: x, width: finish, top: head }, height: floor + 8, head, floor };
  }

  function narrowLayout(sum) {
    const pitch = 16;
    const cols = Math.floor(width / pitch);
    const head = 48;
    let y = 0;
    const gates = sum.stopped.map((n) => {
      const pile = n ? Math.ceil(n / cols) * pitch + 6 : 0;
      const g = { top: y, pileTop: y + head, height: head + pile + 8 };
      y += g.height;
      return g;
    });
    const finishTop = y;
    const slot = (gate, n) => {
      if (gate === gates.length) return { x: 4 + n * 46, y: finishTop + 46, size: 34 };
      return { x: (n % cols) * pitch, y: gates[gate].pileTop + Math.floor(n / cols) * pitch, size: pitch - 4 };
    };
    return { gates, slot, finish: { top: finishTop }, height: finishTop + 90 };
  }

  function gateHtml(sum, layout) {
    const label = (i) =>
      '<span class="g-name">' + esc(GATE_NAMES[i]) + '</span><span class="g-need">' + esc(needs()[i]) + "</span>" +
      '<span class="g-count"><b>' + sum.stopped[i] + "</b> stopped here</span>";
    let h = layout.gates.map((g, i) => narrow
      ? '<button class="g-gate" data-gate="' + i + '" aria-expanded="false" aria-controls="gate_list" style="top:' + g.top + "px;height:" + g.height + 'px">' + label(i) + "</button>"
      : '<div class="g-post" style="left:' + g.post + "px;top:" + (layout.head - 8) + "px;height:" + (PILE_HEIGHT + 16) + 'px"></div>' +
        '<div class="g-label" style="left:' + g.left + "px;width:" + g.width + 'px">' + label(i) + "</div>").join("");
    const inner = '<span class="g-name">Passed all five</span><span class="g-who">' + esc(winnersLabel()) + "</span>";
    h += narrow
      ? '<button class="g-finish" data-gate="' + layout.gates.length + '" aria-expanded="false" aria-controls="gate_list" style="top:' + layout.finish.top + 'px;height:90px">' + inner + "</button>"
      : '<div class="g-finish" style="left:' + (layout.finish.left + 14) + "px;width:" + (layout.finish.width - 14) + 'px">' + inner + "</div>";
    return h;
  }

  function build() {
    stopFlights();
    const sum = GateLogic.summarize(runs);
    narrow = width < WIDE_FROM;
    const layout = narrow ? narrowLayout(sum) : wideLayout(sum);
    stage.classList.toggle("narrow", narrow);
    stage.style.height = layout.height + "px";
    stage.innerHTML = gateHtml(sum, layout);

    // Launch order decides where a tile lands, so each pile fills from the bottom.
    const order = runs.map((run, i) => ({ run, key: noise(i), gate: GateLogic.stopAt(run) }))
      .sort((a, b) => (a.gate === GateLogic.KEYS.length) - (b.gate === GateLogic.KEYS.length) || a.key - b.key);
    const filled = {};
    tiles = order.map(({ run, key, gate }, launch) => {
      const n = filled[gate] || 0;
      filled[gate] = n + 1;
      const at = layout.slot(gate, n);
      const el = document.createElement("button");
      el.className = "g-tile " + (gate === GateLogic.KEYS.length ? "pass" : "fail");
      el.style.cssText = "left:" + at.x + "px;top:" + at.y + "px;width:" + at.size + "px;height:" + at.size + "px";
      const d = describe(run);
      el.setAttribute("aria-label", d.title + ". " + d.facts + ". " + d.result + ". Open in the Backtest Lab.");
      el.dataset.id = run.id;
      el.tabIndex = -1;
      stage.append(el);
      return { el, run, gate, launch, key, ...at };
    });
    // The single tab stop starts on a run that passed.
    current = Math.max(0, tiles.findIndex((t) => t.gate === GateLogic.KEYS.length));
    if (tiles[current]) tiles[current].el.tabIndex = 0;
    openGate = null;
    renderList();
  }

  // ---------- the run ----------

  function stopFlights() {
    flights.forEach((a) => a.cancel());
    flights = [];
  }

  function headline(done) {
    const sum = GateLogic.summarize(runs);
    $("#gate-title").textContent = done
      ? sum.passed + " of " + sum.total + " backtests passed all five checks"
      : sum.total + " backtests, five checks";
  }

  function settle() {
    card.classList.remove("waiting");
    card.classList.add("settled");
    tiles.forEach((t) => t.el.classList.add("landed"));
    headline(true);
  }

  function play() {
    stopFlights();
    played = true;
    hideTip();
    card.classList.remove("settled", "waiting");
    tiles.forEach((t) => t.el.classList.remove("landed"));
    if (REDUCED.matches) { settle(); return; }
    headline(false);

    const failing = tiles.filter((t) => t.gate < GateLogic.KEYS.length).length;
    flights = tiles.map((t) => {
      const passes = t.gate === GateLogic.KEYS.length;
      const lane = 0.15 + 0.7 * noise(t.launch + 500);
      let from, near;
      if (narrow) {
        const x = lane * (width - t.size) - t.x;
        from = "translate(" + x + "px," + (-t.y - 20) + "px)";
        near = "translate(" + x * 0.6 + "px,-28px)";
      } else {
        const y = 62 + lane * (PILE_HEIGHT - 20) - t.y;
        from = "translate(" + (-t.x - 30) + "px," + y + "px)";
        near = "translate(-34px," + y * 0.85 + "px)";
      }
      const travel = narrow ? t.y : t.x;
      const animation = t.el.animate(
        [
          { transform: from, opacity: 0, offset: 0 },
          { opacity: 1, offset: 0.08 },
          { transform: near, offset: 0.62, easing: "cubic-bezier(.2,.7,.3,1)" },
          { transform: "translate(0,0)", opacity: 1, offset: 1 },
        ],
        {
          duration: passes ? 1600 : 750 + Math.min(travel, 1100) * 0.6 + t.key * 150,
          delay: passes ? 2350 + (t.launch - failing) * 130 : (t.launch / failing) * 2300,
          fill: "backwards",
        },
      );
      animation.finished.then(() => t.el.classList.add("landed"), () => {});
      return animation;
    });
    const mine = flights;
    Promise.all(mine.map((a) => a.finished)).then(() => { if (mine === flights) settle(); }, () => {});
  }

  // ---------- tooltip, keyboard, opening a run ----------

  function showTileTip(t) {
    const d = describe(t.run);
    tip.innerHTML = "<b>" + esc(d.title) + "</b><span>" + esc(d.facts) + '</span><span class="' + (t.run.verdict === "pass" ? "good" : "bad") + '">' + esc(d.result) + "</span>";
    tip.hidden = false;
    const r = t.el.getBoundingClientRect();
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    tip.style.left = Math.max(8, Math.min(document.documentElement.clientWidth - w - 8, r.left + r.width / 2 - w / 2)) + window.scrollX + "px";
    tip.style.top = (r.top - h - 8 > 0 ? r.top - h - 8 : r.bottom + 8) + window.scrollY + "px";
  }
  function hideTip() { if (tip) tip.hidden = true; }

  const tileOf = (el) => tiles.find((t) => t.el === el);

  // Arrow keys go to the closest tile in that direction.
  function neighbour(from, key) {
    const [ax, sign] = { ArrowLeft: ["x", -1], ArrowRight: ["x", 1], ArrowUp: ["y", -1], ArrowDown: ["y", 1] }[key];
    const other = ax === "x" ? "y" : "x";
    let best = null;
    let score = Infinity;
    tiles.forEach((t) => {
      const along = (t[ax] - from[ax]) * sign;
      if (along <= 0) return;
      const s = along + Math.abs(t[other] - from[other]) * 3;
      if (s < score) { best = t; score = s; }
    });
    return best;
  }

  function focusTile(t) {
    if (tiles[current]) tiles[current].el.tabIndex = -1;
    current = tiles.indexOf(t);
    t.el.tabIndex = 0;
    t.el.focus();
  }

  // ---------- phone: tap a gate to list its runs ----------

  function renderList() {
    const box = $("#gate_list");
    box.hidden = openGate === null;
    $$("[data-gate]", stage).forEach((b) => b.setAttribute("aria-expanded", String(Number(b.dataset.gate) === openGate)));
    if (openGate === null) { box.innerHTML = ""; return; }
    const here = runs.filter((r) => GateLogic.stopAt(r) === openGate).sort((a, b) => a.symbol.localeCompare(b.symbol));
    const where = openGate === GateLogic.KEYS.length ? "passed all five checks" : "stopped at " + GATE_NAMES[openGate].toLowerCase();
    box.innerHTML = '<div class="hd">' + here.length + (here.length === 1 ? " run " : " runs ") + esc(where) + "</div>" +
      here.slice(0, listed).map((r) => {
        const d = describe(r);
        return '<button class="g-row" data-id="' + esc(r.id) + '"><b>' + esc(d.title) + "</b><span>" + esc(d.facts) + '</span><span class="' + (r.verdict === "pass" ? "good" : "bad") + '">' + esc(d.result) + "</span></button>";
      }).join("") +
      (here.length > listed ? '<button class="ghost sm" id="gate_more">Show more (' + (here.length - listed) + " left)</button>" : "");
  }

  function toggleGate(i) {
    openGate = openGate === i ? null : i;
    listed = PAGE;
    renderList();
    if (openGate !== null) $("#gate_list").scrollIntoView({ block: "nearest", behavior: REDUCED.matches ? "auto" : "smooth" });
  }

  // ---------- start ----------

  function listen() {
    stage.addEventListener("click", (e) => {
      const gate = e.target.closest("[data-gate]");
      if (gate) { toggleGate(Number(gate.dataset.gate)); return; }
      const el = e.target.closest(".g-tile");
      if (!el) return;
      const t = tileOf(el);
      // Stacked tiles are too small to aim at, so a tap opens the list for that gate.
      if (narrow && e.detail !== 0) { toggleGate(t.gate); return; }
      hideTip();
      openIncludedRun(t.run.id);
    });
    stage.addEventListener("pointerover", (e) => { if (e.pointerType === "mouse" && e.target.matches(".g-tile")) showTileTip(tileOf(e.target)); });
    stage.addEventListener("pointerout", (e) => { if (e.target.matches(".g-tile") && document.activeElement !== e.target) hideTip(); });
    stage.addEventListener("focusin", (e) => { if (e.target.matches(".g-tile:focus-visible")) showTileTip(tileOf(e.target)); });
    stage.addEventListener("focusout", hideTip);
    stage.addEventListener("keydown", (e) => {
      if (!e.target.matches(".g-tile")) return;
      if (e.key === "Escape") { hideTip(); return; }
      let next = null;
      if (e.key.startsWith("Arrow")) next = neighbour(tileOf(e.target), e.key);
      else if (e.key === "Home") next = tiles[0];
      else if (e.key === "End") next = tiles[tiles.length - 1];
      else return;
      e.preventDefault();
      if (next) focusTile(next);
    });
    $("#gate_list").addEventListener("click", (e) => {
      if (e.target.id === "gate_more") { listed += PAGE * 3; renderList(); return; }
      const row = e.target.closest(".g-row");
      if (row) openIncludedRun(row.dataset.id);
    });
    $("#gate_replay").addEventListener("click", play);
  }

  function relayout() {
    const next = stage.clientWidth;
    if (!next || next === width) return;
    const first = !width;
    width = next;
    build();
    if (played) settle();
    else if (first && onScreen) play();
  }

  function load(included) {
    card = $("#research");
    if (!included) { card.hidden = true; return; }
    runs = included.runs;
    limits = included.gate;
    stage = $("#gate_stage");
    tip = document.createElement("div");
    tip.className = "tip gate-tip";
    tip.hidden = true;
    document.body.append(tip);

    const from = runs.map((r) => r.period.from).sort()[0];
    const to = runs.map((r) => r.period.to).sort().slice(-1)[0];
    const sum = GateLogic.summarize(runs);
    $("#research-sub").textContent = "Backtests from the developer's own research, " + fmtMonth(from) + " to " + fmtMonth(to) + ". Each run stops at the first check it fails" +
      (sum.alsoFailLater ? ", and some would fail later ones too." : ".");
    card.classList.add("waiting");
    headline(false);
    listen();
    new ResizeObserver(relayout).observe(stage);
    relayout();
    new IntersectionObserver((entries) => {
      onScreen = entries[entries.length - 1].isIntersecting;
      if (onScreen && !played && width) play();
    }, { threshold: 0.3 }).observe(stage);
  }

  return { load };
})();
