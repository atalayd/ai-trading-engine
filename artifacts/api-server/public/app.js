"use strict";
// Dashboard for the local engine. Plain browser JavaScript, no build step.

const TOKEN = document.querySelector('meta[name="cockpit-token"]').content;
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const REDUCED = window.matchMedia("(prefers-reduced-motion: reduce)");

let STATUS = null;
let STRATEGY_NAMES = {};

// ---------- helpers ----------

async function api(url, opts = {}) {
  const headers = { "x-cockpit-token": TOKEN };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(url, { method: opts.method || "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) throw new Error((data && data.error) || "Request failed (" + res.status + ")");
  return data;
}

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
function money(n, digits = 0) {
  if (n == null || !Number.isFinite(Number(n))) return "–";
  const v = Number(n);
  return (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
function pct(n, digits = 1) {
  if (n == null || !Number.isFinite(Number(n))) return "–";
  const r = Number(Number(n).toFixed(digits));
  return (r === 0 ? 0 : r).toFixed(digits) + "%";
}
function num(n, digits = 2) { return n == null || !Number.isFinite(Number(n)) ? "–" : Number(n).toFixed(digits); }
function signClass(n) { return n > 0 ? "good" : n < 0 ? "bad" : "mut"; }
const DATE_FMT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const MONTH_FMT = new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
function fmtDate(d) { return d ? DATE_FMT.format(new Date(String(d).slice(0, 10) + "T00:00:00Z")) : "–"; }
function fmtMonth(d) { return d ? MONTH_FMT.format(new Date(String(d).slice(0, 10) + "T00:00:00Z")) : "–"; }
function isoDay(d) { return d.toISOString().slice(0, 10); }
function shiftYears(day, years) { const d = new Date(day + "T00:00:00Z"); d.setUTCFullYear(d.getUTCFullYear() - years); return isoDay(d); }
const MARKET = { option: "Options", equity: "Stocks", crypto: "Crypto" };
const BARS = { "1day": "Daily", "15min": "15 min", "5min": "5 min" };
// Short runs read better with days, long ones with months.
function periodLabel(p) {
  const days = (Date.parse(p.to) - Date.parse(p.from)) / 86400000;
  return days < 120 ? fmtDate(p.from) + " to " + fmtDate(p.to) : fmtMonth(p.from) + " to " + fmtMonth(p.to);
}
const RISK = { conservative: "Conservative", aggressive: "Aggressive" };
// The engine calls it "stale"; on screen it says what it means.
const VERDICT = { strong: "strong", decaying: "decaying", stale: "recent only", weak: "weak" };

function strategyLabel(id) {
  if (!id) return "–";
  if (STRATEGY_NAMES[id]) return STRATEGY_NAMES[id];
  if (id.startsWith("ensemble_")) {
    const vote = /_2of(\d+)$/.exec(id);
    const parts = id.slice(9).replace(/_2of\d+$/, "").split("+").map((p) => STRATEGY_NAMES[p] || p);
    return vote ? "Any 2 of " + vote[1] + " agree" : parts.join(" + ");
  }
  return id;
}

function svgMark(pass) {
  return pass
    ? '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    : '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
}

function toast(message, kind = "") {
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.textContent = message;
  $("#toasts").append(el);
  setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 250); }, 4200);
}

// Help marks ("?") open on tap and on keyboard focus as well as on hover, since a
// phone has no hover and a title attribute never shows there.
const TIP = document.createElement("div");
TIP.className = "tip";
TIP.id = "tip";
TIP.setAttribute("role", "tooltip");
TIP.hidden = true;
document.body.append(TIP);
let tipFor = null;
function showTip(q) {
  if (tipFor && tipFor !== q) tipFor.removeAttribute("aria-describedby");
  tipFor = q;
  TIP.textContent = q.dataset.tip;
  TIP.hidden = false;
  q.setAttribute("aria-describedby", "tip");
  const r = q.getBoundingClientRect();
  const w = TIP.offsetWidth;
  const h = TIP.offsetHeight;
  TIP.style.left = Math.max(8, Math.min(document.documentElement.clientWidth - w - 8, r.left + r.width / 2 - w / 2)) + "px";
  // Below the mark, or above it when the screen has no room left underneath.
  const below = r.bottom + 8 + h <= window.innerHeight;
  TIP.style.top = (below ? r.bottom + 8 : r.top - 8 - h) + window.scrollY + "px";
}
function hideTip() {
  if (tipFor) tipFor.removeAttribute("aria-describedby");
  tipFor = null;
  TIP.hidden = true;
}
document.addEventListener("click", (e) => { const q = e.target.closest(".q"); if (q) showTip(q); else hideTip(); });
document.addEventListener("focusin", (e) => { if (e.target.matches(".q")) showTip(e.target); });
document.addEventListener("focusout", (e) => { if (e.target === tipFor) hideTip(); });
document.addEventListener("mouseover", (e) => { const q = e.target.closest(".q"); if (q) showTip(q); });
document.addEventListener("mouseout", (e) => { if (e.target === tipFor && document.activeElement !== tipFor) hideTip(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideTip(); });

// A small modal that replaces confirm(). Resolves with the form values, true, or null.
// `validate` returns a problem to show inside the dialog, which then stays open.
function dialog({ title, body, ok = "OK", danger = false, form = false, info = false, validate = null }) {
  const modal = $("#modal");
  const okBtn = $("#modal-ok");
  const cancelBtn = $("#modal-cancel");
  const before = document.activeElement;
  $("#modal-title").textContent = title;
  const bodyEl = $("#modal-body");
  bodyEl.innerHTML = "";
  if (typeof body === "string") { const p = document.createElement("p"); p.textContent = body; bodyEl.append(p); } else if (body) bodyEl.append(body);
  const problemEl = document.createElement("div");
  problemEl.className = "note bad";
  problemEl.setAttribute("role", "alert");
  bodyEl.append(problemEl);
  okBtn.textContent = ok;
  okBtn.className = danger ? "modal-ok-danger" : "";
  cancelBtn.hidden = info;
  modal.hidden = false;
  // A destructive button never starts focused, so Enter cannot delete by accident.
  (bodyEl.querySelector("input,select") || (danger ? cancelBtn : okBtn)).focus();
  return new Promise((resolve) => {
    const close = (value) => {
      modal.hidden = true;
      okBtn.onclick = cancelBtn.onclick = modal.onclick = null;
      document.removeEventListener("keydown", onKey);
      if (before && before.focus) before.focus();
      resolve(value);
    };
    const onKey = (e) => { if (e.key === "Escape") close(null); if (e.key === "Enter" && form && e.target.tagName !== "BUTTON") { e.preventDefault(); okBtn.click(); } };
    okBtn.onclick = () => {
      if (!form) return close(true);
      const values = {};
      $$("input,select", bodyEl).forEach((el) => { values[el.name] = el.value; });
      const problem = validate && validate(values);
      if (problem) { problemEl.textContent = problem; return; }
      close(values);
    };
    cancelBtn.onclick = () => close(null);
    modal.onclick = (e) => { if (e.target === modal) close(null); };
    document.addEventListener("keydown", onKey);
  });
}

function countTo(el, value, fmt) {
  const from = el.dataset.v === undefined ? value : Number(el.dataset.v);
  el.dataset.v = String(value);
  if (REDUCED.matches || from === value || !Number.isFinite(from)) { el.textContent = fmt(value); return; }
  const start = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - start) / 650);
    const eased = 1 - Math.pow(1 - p, 3);
    el.textContent = fmt(from + (value - from) * eased);
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// Draws a line from left to right over `ms`, then calls draw(1) once more for hover state.
function animateDraw(draw, ms = 750) {
  if (REDUCED.matches) { draw(1); return; }
  const start = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - start) / ms);
    draw(1 - Math.pow(1 - p, 3));
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function setupCanvas(cv) {
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth;
  const h = cv.clientHeight;
  cv.width = Math.round(w * dpr);
  cv.height = Math.round(h * dpr);
  const ctx = cv.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, W: w, H: h };
}

// ---------- tabs ----------

function showTab(name) {
  $$(".tab").forEach((t) => { const on = t.dataset.t === name; t.classList.toggle("on", on); t.setAttribute("aria-selected", String(on)); });
  $$(".panel").forEach((p) => p.classList.toggle("on", p.id === name));
  if (name === "overview") loadEquity();
  if (name === "lab") loadLab();
  if (name === "bots") loadBots();
  if (name === "journal") loadJournal();
  if (name === "settings") loadSettings();
  if (name === "chat") updateChatNote();
  history.replaceState(null, "", "#" + name);
}
$$(".tab").forEach((t) => t.addEventListener("click", () => showTab(t.dataset.t)));
document.addEventListener("click", (e) => {
  const go = e.target.closest("[data-goto]");
  if (go) showTab(go.dataset.goto);
});

// ---------- status and overview ----------

async function loadStatus() {
  STATUS = await api("/api/status");
  const demo = STATUS.mode === "demo";
  $("#modetxt").textContent = demo ? "Demo" : STATUS.connected ? "Paper" : "Paper, offline";
  $("#modedot").className = "dot" + (demo ? " demo" : STATUS.connected ? "" : " bad");
  $("#clock").textContent = demo ? "Simulated day: " + fmtDate(STATUS.simDate) : STATUS.marketOpen ? "US market open" : "US market closed";
  $("#demobanner").hidden = !demo;
  $("#equity-label").textContent = demo ? "Simulated account" : "Paper account";
  const eq = $("#equity");
  if (STATUS.equity == null) eq.textContent = "–"; else countTo(eq, STATUS.equity, (v) => money(v));
  $("#cash").textContent = STATUS.cash != null ? money(STATUS.cash) + " cash" : "No equity history yet";
  $("#botcount").textContent = STATUS.enabledBots + " of " + STATUS.botCount;
  const g = STATUS.governor;
  $("#govtxt").innerHTML = g.capUsd != null ? esc(money(g.openRiskUsd)) + ' <span class="mut">of ' + esc(money(g.capUsd)) + "</span>" : "–";
  $("#govbar").style.width = Math.min(100, g.utilizationPct || 0) + "%";
  const runall = $("#runall");
  runall.textContent = demo ? "Run one simulated day" : "Run all bots once";
  runall.disabled = !STATUS.connected;
  $("#lab_synth_note").hidden = STATUS.dataConfigured;
  $("#seed_picks").hidden = demo;
  const sym = $("#f_symbol");
  if (demo) { sym.value = STATUS.syntheticSymbols.stock; sym.disabled = true; sym.title = "Demo bots trade the synthetic symbol"; }
  return STATUS;
}

let EQUITY = [];
async function loadEquity(animate = true) {
  const next = await api("/api/equity");
  const grew = next.length !== EQUITY.length;
  EQUITY = next;
  drawEquity(animate && grew);
}

function drawEquity(animate) {
  const cv = $("#chart");
  if (!cv.clientWidth) return;
  const render = (progress, hover) => {
    const { ctx, W, H } = setupCanvas(cv);
    ctx.clearRect(0, 0, W, H);
    const data = EQUITY;
    if (!data || data.length < 2) {
      ctx.fillStyle = "#8aa0bd"; ctx.font = "13px system-ui";
      ctx.fillText("No equity history yet. Run the bots once to start the curve.", 12, H / 2);
      return;
    }
    const padL = 70, padR = 8, padT = 12, padB = 22;
    const ys = data.map((p) => p.equity);
    const lo = Math.min(...ys), hi = Math.max(...ys);
    let mn = lo, mx = hi;
    if (mx - mn < 1) { mn -= 1; mx += 1; }
    const span = mx - mn;
    mn -= span * 0.08; mx += span * 0.08;
    const px = (i) => padL + (i / (data.length - 1)) * (W - padL - padR);
    const py = (v) => H - padB - ((v - mn) / (mx - mn)) * (H - padT - padB);

    // High, middle and low as a scale, with faint guide lines.
    ctx.font = "11px system-ui"; ctx.textAlign = "right"; ctx.textBaseline = "middle";
    const ticks = hi - lo >= 2 ? [hi, (hi + lo) / 2, lo] : [hi];
    ticks.forEach((v) => {
      ctx.strokeStyle = "#1b2539"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(padL, py(v)); ctx.lineTo(W - padR, py(v)); ctx.stroke();
      ctx.fillStyle = "#8aa0bd"; ctx.fillText(money(v), padL - 8, py(v));
    });
    ctx.textAlign = "start"; ctx.textBaseline = "alphabetic";
    ctx.fillText(fmtDate(data[0].t), padL, H - 6);
    const lastLabel = fmtDate(data[data.length - 1].t);
    ctx.fillText(lastLabel, W - padR - ctx.measureText(lastLabel).width, H - 6);

    const lastIdx = Math.max(1, Math.round(progress * (data.length - 1)));
    const grad = ctx.createLinearGradient(0, padT, 0, H - padB);
    grad.addColorStop(0, "#3aa0ff44"); grad.addColorStop(1, "#3aa0ff00");
    ctx.beginPath();
    ctx.moveTo(px(0), py(ys[0]));
    for (let i = 1; i <= lastIdx; i++) ctx.lineTo(px(i), py(ys[i]));
    ctx.lineTo(px(lastIdx), H - padB); ctx.lineTo(px(0), H - padB); ctx.closePath();
    ctx.fillStyle = grad; ctx.fill();
    ctx.beginPath();
    ctx.strokeStyle = "#3aa0ff"; ctx.lineWidth = 2; ctx.lineJoin = "round";
    ctx.moveTo(px(0), py(ys[0]));
    for (let i = 1; i <= lastIdx; i++) ctx.lineTo(px(i), py(ys[i]));
    ctx.stroke();
    ctx.beginPath(); ctx.fillStyle = "#3aa0ff";
    ctx.arc(px(lastIdx), py(ys[lastIdx]), 3.5, 0, Math.PI * 2); ctx.fill();

    const tip = $("#chart-tip");
    if (hover != null && progress === 1) {
      const i = Math.max(0, Math.min(data.length - 1, Math.round(((hover - padL) / (W - padL - padR)) * (data.length - 1))));
      ctx.strokeStyle = "#8aa0bd66"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(px(i), padT); ctx.lineTo(px(i), H - padB); ctx.stroke();
      ctx.beginPath(); ctx.fillStyle = "#eaf1fb"; ctx.arc(px(i), py(ys[i]), 3.5, 0, Math.PI * 2); ctx.fill();
      tip.hidden = false;
      tip.textContent = fmtDate(data[i].t) + "  " + money(ys[i]);
      tip.style.left = Math.min(W - 70, Math.max(70, px(i))) + "px";
    } else tip.hidden = true;
  };
  cv.onmousemove = (e) => render(1, e.offsetX);
  cv.onmouseleave = () => render(1, null);
  if (animate) animateDraw((p) => render(p, null)); else render(1, null);
}

const CYCLE_KIND = [[/^opened/, "opened"], [/^closed/, "closed"], [/^error/, "error"]];
function describeCycle(status) {
  let m;
  if ((m = /^opened: (\d+)× ([\d.]+)\/([\d.]+) credit \$(-?\d+)/.exec(status))) return "Opened " + m[1] + " spread" + (m[1] === "1" ? "" : "s") + " at strikes " + m[2] + "/" + m[3] + ", $" + m[4] + " credit each";
  if ((m = /^closed: (\w+) pnl≈\$(-?\d+)/.exec(status))) return "Closed (" + m[1].replace(/_/g, " ") + "), P&L $" + m[2];
  if ((m = /^manage: hold \(value (-?\d+)\/credit (-?\d+), (-?\d+) DTE\)/.exec(status))) return "Holding. Worth $" + m[1] + " to close against $" + m[2] + " credit, " + m[3] + " days to expiry";
  if ((m = /^open: risk engine declined \((.*)\)/.exec(status))) return "No trade. " + sizingReason(m[1]);
  if (status === "open: no qualifying spread") return "No trade. No spread met the rules today";
  if ((m = /^open: cost \$(\d+) too high vs credit \$(\d+)/.exec(status))) return "No trade. Fees and slippage of about $" + m[1] + " would take too much of the $" + m[2] + " credit";
  if (status === "manage: missing quotes, holding") return "Holding. No prices for the spread right now";
  if (status === "hold: account risk cap reached or existing risk unknown") return "No trade. The account risk cap is full";
  if ((m = /^hold: (.*)/.exec(status))) return "No trade: " + m[1];
  if (status === "disabled") return "Paused, so it did not run";
  return status.replace(/^error: /, "Error: ");
}
function sizingReason(reason) {
  let m;
  if (reason === "Insufficient risk budget for one unit") return "Even one spread would risk more than this bot's limits allow right now";
  if (reason === "Max concurrent positions reached") return "The bot already holds as many spreads as it is allowed";
  if (/^No positive Kelly edge/.test(reason)) return "The credit is too small for the risk taken";
  if ((m = /^(Daily|Weekly) drawdown ([\d.]+)%/.exec(reason))) return "Trading pauses after a " + m[2] + "% loss " + (m[1] === "Daily" ? "in a day" : "in a week");
  if (reason === "Invalid equity or max-loss") return "The account value could not be read";
  return "The sizing rules said no (" + reason + ")";
}
function renderCycleLog(r) {
  const box = $("#runmsg");
  box.innerHTML = "";
  const head = document.createElement("div");
  head.className = "line";
  head.textContent = r.date ? "Simulated " + fmtDate(r.date) + ":" : "Cycle results:";
  box.append(head);
  if (!r.results.length) {
    const line = document.createElement("div"); line.className = "line";
    line.textContent = "No running bots. Start one in the Bots tab.";
    box.append(line);
  }
  r.results.forEach((x, i) => {
    const line = document.createElement("div");
    const kind = (CYCLE_KIND.find(([re]) => re.test(x.status)) || [null, ""])[1];
    line.className = "line " + kind;
    line.style.animationDelay = (i + 1) * 70 + "ms";
    line.textContent = x.name + ": " + describeCycle(x.status);
    box.append(line);
  });
}

$("#runall").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = STATUS.mode === "demo" ? "Running the day" : "Running";
  try {
    const r = await api("/api/bots/cycle-all", { method: "POST" });
    renderCycleLog(r);
    await Promise.all([loadStatus(), loadEquity(true)]);
  } catch (err) { toast(err.message, "bad"); }
  finally { btn.disabled = !STATUS.connected; btn.textContent = label; }
});

// ---------- included results ----------

let INCLUDED;
async function getIncluded() {
  if (INCLUDED === undefined) INCLUDED = await api("/api/included").catch(() => null);
  return INCLUDED;
}

// ---------- Backtest Lab: included results ----------

let INC_LIMIT = 10;
let INC_SEL = null;
// Set when a run is opened from the gate on the Overview tab: the table shows only that one.
let INC_ONLY = null;
// Same order as the gate checks in the detail card.
const INC_CHECKS = [["trades", "Trades"], ["profitFactor", "Profit factor"], ["expectancy", "Average result per trade"], ["maxDrawdown", "Max drawdown"], ["totalReturn", "Total return"]];
function checksPassed(r) { return INC_CHECKS.filter(([k]) => r.checks[k].pass).length; }
function incFiltered(inc) {
  const market = $("#inc_market").value;
  const verdict = $("#inc_verdict").value;
  return inc.runs
    .filter((r) => (INC_ONLY ? r.id === INC_ONLY : (!market || r.assetClass === market) && (!verdict || r.verdict === verdict)))
    .sort((a, b) => (a.verdict === b.verdict ? 0 : a.verdict === "pass" ? -1 : 1) || checksPassed(b) - checksPassed(a) || a.symbol.localeCompare(b.symbol));
}

const CHECKS_HELP = "Trades, profit factor, average result per trade, max drawdown and total return, in that order. A run passes the gate only when all five pass.";

function checkMarks(r) {
  const n = checksPassed(r);
  return '<span><span class="marks" role="img" aria-label="' + n + " of " + INC_CHECKS.length + ' checks passed">' +
    INC_CHECKS.map(([k, name]) => '<span class="m ' + (r.checks[k].pass ? "pass" : "fail") + '" title="' + esc(name) + (r.checks[k].pass ? ": pass" : ": fail") + '">' + svgMark(r.checks[k].pass) + "</span>").join("") +
    '</span> <span class="sub" aria-hidden="true">' + n + "/" + INC_CHECKS.length + '</span> <span class="q card-only" tabindex="0" role="button" aria-label="Help" data-tip="' + esc(CHECKS_HELP) + '">?</span></span>';
}

async function renderIncluded() {
  const inc = await getIncluded();
  if (!inc) { $("#inc-sub").textContent = "No included results found in data/sample."; return; }
  const from = inc.runs.map((r) => r.period.from).sort()[0];
  const to = inc.runs.map((r) => r.period.to).sort().slice(-1)[0];
  $("#inc-sub").textContent = inc.runs.length + " runs from the developer's research, covering " + fmtDate(from) + " to " + fmtDate(to) + ".";
  const rows = incFiltered(inc);
  // A run hidden by the filters takes its open detail card with it.
  if (INC_SEL && !rows.some((r) => r.id === INC_SEL)) { INC_SEL = null; $("#inc_detail").innerHTML = ""; }
  const tb = $("#inctbl tbody");
  tb.innerHTML = "";
  rows.slice(0, INC_LIMIT).forEach((r) => {
    const tr = document.createElement("tr");
    tr.className = "clickable" + (INC_SEL === r.id ? " sel" : "");
    tr.dataset.id = r.id;
    tr.tabIndex = 0;
    const m = r.metrics;
    tr.innerHTML =
      '<td class="first"><b>' + esc(r.symbol) + "</b> <span class=sub>" + esc(MARKET[r.assetClass]) + "</span></td>" +
      '<td data-label="Strategy" class="strat" title="' + esc(strategyLabel(r.strategy)) + '"><span>' + esc(strategyLabel(r.strategy)) + (r.riskProfile ? '<div class=sub>' + esc(RISK[r.riskProfile]) + "</div>" : "") + "</span></td>" +
      '<td data-label="Bars" class="nowrap">' + esc(BARS[r.interval] || r.interval) + "</td>" +
      '<td data-label="Period" class="nowrap">' + esc(periodLabel(r.period)) + "</td>" +
      '<td data-label="Trades" class="num">' + m.trades + "</td>" +
      '<td data-label="Max DD" class="num">' + pct(m.maxDrawdownPct) + "</td>" +
      '<td data-label="Checks" class="nowrap">' + checkMarks(r) + "</td>" +
      '<td data-label="Gate"><span class="pill ' + r.verdict + '">' + (r.verdict === "pass" ? "pass" : "fail") + "</span></td>";
    tb.append(tr);
  });
  $("#inctbl").hidden = !rows.length;
  $("#inc_empty").hidden = rows.length > 0;
  $("#inc-count").textContent = INC_ONLY ? "Showing the run you picked." : rows.length ? "Showing " + Math.min(INC_LIMIT, rows.length) + " of " + rows.length : "";
  $("#inc_all").hidden = !INC_ONLY;
  $("#inc_all").textContent = "Show all " + inc.runs.length;
  $("#inc_more").hidden = rows.length <= INC_LIMIT;
}

$("#inctbl tbody").addEventListener("click", (e) => { const tr = e.target.closest("tr[data-id]"); if (tr && !e.target.closest(".q")) selectIncluded(tr.dataset.id); });
$("#inctbl tbody").addEventListener("keydown", (e) => { const tr = e.target.closest("tr[data-id]"); if (tr && !e.target.closest(".q") && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); selectIncluded(tr.dataset.id); } });
$("#inc_more").addEventListener("click", () => { INC_LIMIT += 25; renderIncluded(); });
["#inc_market", "#inc_verdict"].forEach((s) => $(s).addEventListener("change", () => { INC_LIMIT = 10; INC_ONLY = null; renderIncluded(); }));
$("#inc_all").addEventListener("click", () => { INC_ONLY = null; INC_LIMIT = 10; renderIncluded(); });

async function openIncludedRun(id) {
  INC_ONLY = id;
  $("#inc_market").value = "";
  $("#inc_verdict").value = "";
  showTab("lab");
  await renderIncluded();
  await selectIncluded(id);
  $("#inctbl tbody tr").focus({ preventScroll: true });
  $("#inc-sub").closest(".card").scrollIntoView({ block: "start", behavior: REDUCED.matches ? "auto" : "smooth" });
}

// Included runs carry a measured value for trades and drawdown only; the other
// checks are pass or fail.
function gateRows(run, gate) {
  const c = run.checks;
  return [
    ["Trades", String(c.trades.value ?? "–"), "at least " + gate.minTrades, c.trades.pass],
    ["Profit factor", "", gate.minProfitFactor + " or more", c.profitFactor.pass],
    ["Average result per trade", "", "above " + money(gate.minExpectancyUsd), c.expectancy.pass],
    ["Max drawdown", pct(c.maxDrawdown.value), gate.maxDrawdownPct + "% or less", c.maxDrawdown.pass],
    ["Total return", "", gate.minTotalReturnPct + "% or more", c.totalReturn.pass],
  ];
}

async function selectIncluded(id) {
  const inc = await getIncluded();
  const run = inc.runs.find((r) => r.id === id);
  if (!run) return;
  INC_SEL = id;
  $$("#inctbl tbody tr").forEach((tr) => tr.classList.toggle("sel", tr.dataset.id === id));
  const m = run.metrics;
  const synthetic = !STATUS.dataConfigured;
  const target = run.assetClass === "crypto" ? STATUS.syntheticSymbols.coin : STATUS.syntheticSymbols.stock;
  const checks = gateRows(run, inc.gate).map(([name, value, need, pass], i) =>
    '<div class="check ' + (pass ? "pass" : "fail") + '" style="animation-delay:' + (i * 80) + 'ms"><span class="mark">' + svgMark(pass) + "</span>" +
    "<div><div>" + esc(name) + '</div><div class="need">Needs ' + esc(need) + '</div></div><div class="val">' + esc(value) + "</div></div>").join("");
  $("#inc_detail").innerHTML =
    '<div class="detail" aria-live="polite">' +
    '<div class="row between"><div class="hd">' + esc(run.symbol) + " · " + esc(strategyLabel(run.strategy)) + "</div>" +
    '<span class="pill">' + esc(MARKET[run.assetClass]) + (run.riskProfile ? " · " + esc(RISK[run.riskProfile]) : "") + "</span></div>" +
    '<div class="mut">' + esc(fmtDate(run.period.from)) + " to " + esc(fmtDate(run.period.to)) + " · " + esc((BARS[run.interval] || run.interval).toLowerCase()) + " bars · " + m.trades + " trades · " + checksPassed(run) + " of " + INC_CHECKS.length + " checks passed</div>" +
    '<div class="checks">' + checks + "</div>" +
    '<div class="verdict ' + run.verdict + '" style="animation-delay:' + (5 * 80 + 120) + 'ms">' + svgMark(run.verdict === "pass") + (run.verdict === "pass" ? "Passed the gate" : "Failed the gate") + "</div>" +
    '<div class="row between mt"><span class="mut small">' +
    (synthetic ? "No market data key, so this runs the same strategy on the synthetic symbol " + esc(target) + " and shows all of its numbers." : "Runs this strategy again on fresh market data for " + esc(run.symbol) + " and shows all of its numbers.") +
    '</span><button class="sm" id="inc_rerun">Run again</button></div></div>';
  $("#inc_rerun").addEventListener("click", () => rerunIncluded(run));
  $("#inc_detail .detail").scrollIntoView({ block: "nearest", behavior: REDUCED.matches ? "auto" : "smooth" });
}

function rerunIncluded(run) {
  const synthetic = !STATUS.dataConfigured;
  const end = synthetic ? STATUS.simDate || isoDay(new Date()) : run.period.to;
  const req = {
    assetClass: run.assetClass,
    symbols: [synthetic ? (run.assetClass === "crypto" ? STATUS.syntheticSymbols.coin : STATUS.syntheticSymbols.stock) : run.symbol],
    strategies: [run.strategy],
    startISO: (synthetic ? shiftYears(end, run.assetClass === "option" ? 2 : 1) : run.period.from) + "T00:00:00.000Z",
    endISO: end + "T23:59:59.000Z",
    interval: run.interval === "1day" || run.interval === "5min" ? run.interval : "15min",
    riskProfile: run.riskProfile || "conservative",
    judgeMode: "gate",
  };
  $("#lab_asset").value = req.assetClass;
  // A combination has no chip of its own, so the form shows the mode that tests it, with its parts lit.
  const combo = run.strategy.startsWith("ensemble_");
  $("#lab_strat_mode").value = combo ? "auto" : "select";
  $("#lab_strat_select").hidden = combo;
  renderStrategyChips(combo ? run.strategy.slice(9).replace(/_2of\d+$/, "").split("+") : [run.strategy]);
  $("#lab_interval").value = req.interval;
  $("#lab_risk").value = req.riskProfile;
  $("#lab_start").value = req.startISO.slice(0, 10);
  $("#lab_end").value = req.endISO.slice(0, 10);
  renderSymbolChips(req.symbols);
  $("#labform").scrollIntoView({ block: "start", behavior: REDUCED.matches ? "auto" : "smooth" });
  startLab(req);
}

// ---------- Backtest Lab: new runs ----------

let UNIVERSE = null;
let LAB_READY = false;
async function loadLab() {
  renderIncluded();
  if (LAB_READY) return;
  LAB_READY = true;
  const end = STATUS.simDate || isoDay(new Date());
  $("#lab_end").value = end;
  $("#lab_start").value = shiftYears(end, 1);
  UNIVERSE = await api("/api/universe");
  renderSymbolChips();
  STRATEGIES = await api("/api/strategies");
  renderStrategyChips();
}

// Only the strategies that can run on the chosen market, keeping any picks that still apply.
let STRATEGIES = [];
function renderStrategyChips(only) {
  const asset = $("#lab_asset").value;
  const picked = new Set(only || $$("#lab_strategies .chip.on").map((c) => c.dataset.id));
  $("#lab_strategies").innerHTML = STRATEGIES.filter((s) => s.assetClasses.includes(asset)).map((s) =>
    '<button class="chip' + (picked.has(s.id) ? " on" : "") + '" data-id="' + esc(s.id) + '" title="' + esc(s.description || "") + '">' + esc(s.name) + "</button>").join("");
}

function renderSymbolChips(selected) {
  const el = $("#lab_symbols");
  const asset = $("#lab_asset").value;
  const synth = STATUS.syntheticSymbols;
  const demoSym = asset === "crypto" ? synth.coin : synth.stock;
  const picks = [];
  picks.push({ symbol: demoSym, title: "Synthetic prices, made up for the demo" });
  if (STATUS.dataConfigured && UNIVERSE) {
    const list = UNIVERSE.universe.filter((u) => (asset === "crypto" ? u.assetClass === "crypto" : u.assetClass !== "crypto"));
    picks.push({ sep: true });
    list.forEach((u) => picks.push({ symbol: u.symbol, title: u.note || "" }));
  }
  const want = new Set(selected || [demoSym]);
  el.innerHTML = picks.map((p) => p.sep ? '<span class="sep"></span>' :
    '<button class="chip' + (want.has(p.symbol) ? " on" : "") + '" data-sym="' + esc(p.symbol) + '" title="' + esc(p.title) + '">' + esc(p.symbol) + (p.symbol === demoSym ? ' <span class="mut">synthetic</span>' : "") + "</button>").join("");
  $("#lab_custom_symbols").hidden = !STATUS.dataConfigured;
}

document.addEventListener("click", (e) => {
  const chip = e.target.closest(".multi-select .chip");
  if (chip) chip.classList.toggle("on");
});
$("#lab_asset").addEventListener("change", () => { renderSymbolChips(); renderStrategyChips(); });
$("#lab_strat_mode").addEventListener("change", () => { $("#lab_strat_select").hidden = $("#lab_strat_mode").value !== "select"; });

$("#lab_run").addEventListener("click", () => {
  const symbols = $$("#lab_symbols .chip.on").map((c) => c.dataset.sym);
  symbols.push(...$("#lab_custom_symbols").value.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean));
  const status = $("#lab_status");
  status.className = "note";
  if (!symbols.length) { status.className = "note warn"; status.textContent = "Pick at least one symbol."; return; }
  const pick = $("#lab_strat_mode").value === "select";
  const strategies = pick ? $$("#lab_strategies .chip.on").map((c) => c.dataset.id) : "auto";
  if (pick && !strategies.length) { status.className = "note warn"; status.textContent = "Pick at least one strategy."; return; }
  const start = $("#lab_start").value;
  const end = $("#lab_end").value;
  if (!start || !end) { status.className = "note warn"; status.textContent = "Pick a start date and an end date."; return; }
  if (start > end) { status.className = "note warn"; status.textContent = "The end date has to be on or after the start date."; return; }
  startLab({
    assetClass: $("#lab_asset").value, symbols, strategies,
    startISO: start + "T00:00:00.000Z", endISO: end + "T23:59:59.000Z",
    interval: $("#lab_interval").value, riskProfile: $("#lab_risk").value, judgeMode: $("#lab_judge").value,
  });
});

async function startLab(req) {
  const btn = $("#lab_run");
  const status = $("#lab_status");
  status.className = "note";
  btn.disabled = true; btn.textContent = "Running";
  $("#lab_progress").hidden = false; $("#lab_progress_bar").style.width = "0%";
  status.textContent = "Starting";
  $("#lab_results").innerHTML = "";
  const done = () => { btn.disabled = false; btn.textContent = "Run backtest"; $("#lab_progress").hidden = true; };
  try {
    const { jobId } = await api("/api/backtest", { method: "POST", body: req });
    const poll = async () => {
      let job;
      try { job = await api("/api/backtest/" + jobId); } catch (err) { done(); status.className = "note bad"; status.textContent = err.message; return; }
      if (job.progress && job.progress.total) {
        $("#lab_progress_bar").style.width = Math.round((job.progress.done / job.progress.total) * 100) + "%";
        status.textContent = job.progress.label;
      }
      if (job.state === "done") { done(); status.textContent = labDoneText(job.result); renderLabResults(job.result); revealLabResults(); return; }
      if (job.state === "error") { done(); status.className = "note bad"; status.textContent = job.error; return; }
      setTimeout(poll, 700);
    };
    poll();
  } catch (err) { done(); status.className = "note bad"; status.textContent = err.message; }
}

function labDoneText(result) {
  const runs = (result && result.results) || [];
  if (!runs.length) return "Done. Nothing could be tested.";
  const strategies = new Set(runs.map((r) => r.strategy)).size;
  const symbols = new Set(runs.map((r) => r.symbol)).size;
  return "Done: " + strategies + " strateg" + (strategies === 1 ? "y" : "ies") + " tested" + (symbols > 1 ? " on " + symbols + " symbols" : "") + ". Results are below.";
}

// The results land under the form, out of view on most screens, so bring the
// "Done" line and the results below it up to the top.
function revealLabResults() {
  const box = $("#lab_results");
  // Restart the fade on every run, including "Run again" on the same results.
  box.classList.remove("reveal");
  void box.offsetWidth;
  box.classList.add("reveal");
  $("#lab_status").scrollIntoView({ block: "start", behavior: REDUCED.matches ? "auto" : "smooth" });
}

const COLORS = ["#3aa0ff", "#22c98a", "#ffb13a", "#ff5c6c", "#7c5cff", "#36d1dc", "#ff9f43", "#b388ff", "#4dd0e1", "#f48fb1"];
let LAB = null, LAB_SORT = { k: "ret", d: -1 }, LAB_SEL = 0, LAB_TF = "ALL";
function allWindow(r) { return (r.report.windows || []).find((w) => w.timeframe === "ALL") || {}; }
// Full-run figures come from what the gate judged, so the table and the gate checks
// show the same numbers. The equity curve also marks a spread still open on the last
// day, which can move its return a little.
function fullRun(r) {
  const x = r.gateInput;
  const a = allWindow(r);
  return x
    ? { returnPct: x.totalReturnPct, profitFactor: x.profitFactor, maxDrawdownPct: x.maxDrawdownPct, tradeCount: x.tradeCount, sharpe: a.sharpe }
    : { returnPct: a.returnPct, profitFactor: a.profitFactor, maxDrawdownPct: a.maxDrawdownPct, tradeCount: a.tradeCount || 0, sharpe: a.sharpe };
}
// The engine skips Monte-Carlo below 5 trades and reports zeros.
function mcSkipped(r) { return (fullRun(r).tradeCount || 0) < 5; }

function renderLabResults(result) {
  LAB = result;
  if (!result || !result.results || !result.results.length) {
    $("#lab_results").innerHTML = '<div class="note warn">No results' + (result && result.warnings && result.warnings.length ? ": " + result.warnings.map(esc).join("; ") : ". Try a longer date range or another symbol.") + "</div>";
    return;
  }
  // Rank by full-run return, and put runs that never traded last: their flat lines say nothing.
  const score = (r) => { const f = fullRun(r); return f.tradeCount ? f.returnPct ?? -1e9 : -2e9; };
  const ranked = result.results.map((r, i) => i).sort((a, b) => score(result.results[b]) - score(result.results[a]));
  // Colours go out in rank order, so the lines shown first never share one.
  ranked.forEach((i, k) => { result.results[i]._color = COLORS[k % COLORS.length]; });
  LAB_SEL = ranked[0];
  if (result.winner) {
    const wi = result.results.findIndex((r) => r.symbol === result.winner.symbol && r.strategy === result.winner.strategy);
    if (wi >= 0) LAB_SEL = wi;
  }
  // Twenty lines on one chart is noise. Start with the best five that traded and
  // the selected run; the legend brings back any other line.
  const top = new Set(ranked.filter((i) => fullRun(result.results[i]).tradeCount > 0).slice(0, 5));
  result.results.forEach((r, i) => { r._vis = top.has(i) || i === LAB_SEL; });
  drawLab(true);
}

function drawLab(animate) {
  const result = LAB;
  let h = "";
  if (result.synthetic) h += '<div class="note warn result-in">Synthetic data: these prices were made up for the demo.</div>';
  const a = result.aiSuggestion;
  if (a && a.source === "fallback") {
    const best = a.useStrategies && a.useStrategies[0];
    h += '<div class="card full mt result-in"><div class="hd">Gate summary</div><div>' +
      (best ? "Best strategy that passed the gate: <b>" + esc(strategyLabel(best)) + "</b>, ranked by Sharpe times profit factor over the full run." : "Nothing passed the gate with healthy recent results, so no bot should trade this.") + "</div>" +
      (result.request.judgeMode !== "gate" ? '<div class="note">' + (STATUS.aiProviders.length ? "The AI did not answer, so there is no AI comment." : "No AI key, so there is no AI comment.") + "</div>" : "") + "</div>";
  } else if (a) {
    h += '<div class="card full mt result-in"><div class="hd">AI comment <span class="mut small">(' + esc(a.confidence) + " confidence)</span></div><div>" + esc(a.recommendation) + "</div>" + (a.rationale ? '<div class="note">' + esc(a.rationale) + "</div>" : "") + '<div class="note">The AI only comments. The gate decides.</div></div>';
  }
  if (result.warnings && result.warnings.length) h += '<div class="note warn result-in">' + result.warnings.slice(0, 6).map(esc).join(" · ") + "</div>";
  h += '<div class="card full mt result-in"><div class="row between"><div class="hd">Equity curves <span class="mut small">(% return)</span></div><div class="chips">' +
    ["1M", "3M", "1Y", "ALL"].map((t) => '<button class="chip' + (LAB_TF === t ? " on" : "") + '" data-tf="' + t + '">' + t + "</button>").join("") +
    '</div></div><div class="chart-box"><canvas id="lab_chart" role="img" aria-label="Equity curves for each strategy"></canvas></div><div class="legend" id="lab_legend"></div>' +
    (result.results.length > 1 ? '<div class="mut tiny">Click a name to show or hide its line. The thick line is the selected strategy.</div>' : "") + "</div>";
  h += '<div class="card full mt result-in" style="animation-delay:80ms"><div class="hd">Strategies on ' + esc(result.results[0].symbol) + ' <span class="mut small">(' + (result.results.length > 1 ? "pick a row for detail" : "detail below") + ')</span></div><div class="tbl-wrap">' + cmpTable() + "</div></div>";
  h += '<div id="lab_detail"></div>';
  $("#lab_results").innerHTML = h;
  drawOverlay(animate);
  renderLegend();
  renderDetail();
}

function cmpTable() {
  const cols = [["strat", "Strategy"], ["ret", "Return"], ["pf", "PF"], ["dd", "Max DD"], ["sharpe", "Sharpe"], ["tr", "Trades"], ["mc", "Redraws with a gain"], ["gate", "Gate"], ["verdict", "Verdict"]];
  const rows = LAB.results.map((r, i) => {
    const a = fullRun(r);
    return { r, i, strat: strategyLabel(r.strategy), ret: a.returnPct ?? -1e9, pf: a.profitFactor ?? -1, dd: a.maxDrawdownPct ?? 1e9, sharpe: a.sharpe ?? -1e9, tr: a.tradeCount || 0, mc: r.monteCarlo.pctAboveWater, gate: r.gateVerdict.pass ? 1 : 0, verdict: VERDICT[r.report.verdict] || r.report.verdict };
  });
  rows.sort((a, b) => (LAB_SORT.k === "strat" || LAB_SORT.k === "verdict" ? LAB_SORT.d * String(a[LAB_SORT.k]).localeCompare(String(b[LAB_SORT.k])) : LAB_SORT.d * ((a[LAB_SORT.k] || 0) - (b[LAB_SORT.k] || 0))));
  let h = '<table class="cmp"><thead><tr>' + cols.map(([k, label]) => '<th><button class="linkish th-sort" data-sort="' + k + '">' + label + (LAB_SORT.k === k ? (LAB_SORT.d < 0 ? " ↓" : " ↑") : "") + "</button></th>").join("") + "</tr></thead><tbody>";
  rows.forEach((row, n) => {
    const r = row.r;
    const a = fullRun(r);
    const win = LAB.winner && r.symbol === LAB.winner.symbol && r.strategy === LAB.winner.strategy;
    h += '<tr class="clickable' + (row.i === LAB_SEL ? " sel" : "") + '" data-i="' + row.i + '" tabindex="0" style="animation:rise .3s var(--ease-out) both;animation-delay:' + Math.min(n, 12) * 30 + 'ms">' +
      '<td><span class="swatch" style="background:' + r._color + '"></span>' + esc(strategyLabel(r.strategy)) + (win ? ' <span class="pill strong">best</span>' : "") + (r.error ? ' <span class="bad">(error)</span>' : "") + "</td>" +
      '<td class="' + signClass(a.returnPct) + '">' + pct(a.returnPct) + "</td><td>" + num(a.profitFactor) + "</td><td>" + pct(a.maxDrawdownPct) + "</td><td>" + num(a.sharpe) + "</td><td>" + (a.tradeCount || 0) + "</td>" +
      "<td>" + (mcSkipped(r) ? "–" : pct(r.monteCarlo.pctAboveWater, 0)) + "</td>" +
      '<td><span class="pill ' + (r.gateVerdict.pass ? "pass" : "fail") + '">' + (r.gateVerdict.pass ? "pass" : "fail") + "</span></td>" +
      '<td><span class="pill ' + esc(r.report.verdict) + '">' + esc(row.verdict) + "</span></td></tr>";
  });
  return h + "</tbody></table>";
}

// The full-run gate for a new Lab run, laid out like the included results.
function labChecks(r) {
  const g = LAB.gate;
  const x = r.gateInput;
  if (!g || !x) return r.gateVerdict.reasons.map((reason) => [plainReason(reason), "", "", false]);
  const failed = (re) => r.gateVerdict.reasons.some((reason) => re.test(reason) || reason === "invalid backtest measurements");
  const pfPass = !failed(/^profit factor/);
  return [
    ["Trades", String(x.tradeCount), "at least " + g.minTrades, !failed(/^too few trades/)],
    ["Profit factor", x.profitFactor == null && pfPass ? "no losing trades" : num(x.profitFactor), g.minProfitFactor + " or more", pfPass],
    ["Average result per trade", money(x.expectancyUsd, 2), "above " + money(g.minExpectancyUsd), !failed(/^expectancy/)],
    ["Max drawdown", pct(x.maxDrawdownPct), g.maxDrawdownPct + "% or less", !failed(/^max drawdown/)],
    ["Total return", pct(x.totalReturnPct), g.minTotalReturnPct + "% or more", !failed(/^total return/)],
  ];
}

// Gate and window reasons come from the engine in a compact form; say them in words.
function plainReason(reason) {
  let m;
  if ((m = /^too few trades: (\d+) < (\d+)/.exec(reason))) return m[1] + " trades, needs " + m[2];
  if ((m = /^profit factor (\S+) < (\S+)/.exec(reason))) return m[1] === "n/a" ? "no profit factor yet" : "profit factor " + m[1] + ", needs " + m[2];
  if ((m = /^expectancy (\S+) ≤ (\S+)/.exec(reason))) return m[1] === "n/a" ? "too few trades for an average" : "average trade " + money(Number(m[1]), 2) + ", needs more than " + money(Number(m[2]));
  // Same one-decimal rounding as the table cells next to these reasons.
  if ((m = /^max drawdown (\S+)% > (\S+)%/.exec(reason))) return "drawdown " + pct(Number(m[1])) + ", limit " + m[2] + "%";
  if ((m = /^total return (\S+)% < (\S+)%/.exec(reason))) return "return " + pct(Number(m[1])) + ", needs " + m[2] + "% or more";
  if ((m = /^return (\S+)% < 0/.exec(reason))) { const lost = Math.abs(Number(m[1])); return lost < 0.05 ? "lost less than 0.1%" : "lost " + pct(lost); }
  if (reason === "insufficient data") return "not enough data";
  return reason;
}

function renderDetail() {
  const r = LAB.results[LAB_SEL];
  const el = $("#lab_detail");
  if (!r || !el) return;
  let h = '<div class="card full mt result-in" style="border-color:' + r._color + '66"><div class="hd"><span class="swatch" style="background:' + r._color + '"></span>' + esc(strategyLabel(r.strategy)) + " on " + esc(r.symbol) + ' <span class="pill ' + esc(r.report.verdict) + ' verdict-pop">' + esc(VERDICT[r.report.verdict] || r.report.verdict) + "</span></div>";
  if (r.error) { el.innerHTML = h + '<div class="note bad">' + esc(r.error) + "</div></div>"; return; }
  h += '<div class="checks">' + labChecks(r).map(([name, value, need, pass], i) =>
    '<div class="check ' + (pass ? "pass" : "fail") + '" style="animation-delay:' + i * 80 + 'ms"><span class="mark">' + svgMark(pass) + "</span>" +
    "<div><div>" + esc(name) + '</div><div class="need">Needs ' + esc(need) + '</div></div><div class="val">' + esc(value) + "</div></div>").join("") + "</div>";
  // The full run is the gate check above. Windows as long as the run would only repeat it.
  const runStart = String(allWindow(r).fromDate || "").slice(0, 10);
  const recent = r.report.windows.filter((w) => w.timeframe !== "ALL" && String(w.fromDate).slice(0, 10) > runStart);
  if (recent.length) {
  h += '<div class="k mt">Recent windows <span class="q" tabindex="0" role="button" aria-label="Help" data-tip="The same backtest cut into windows that end on its last day. Shows whether the strategy still works lately.">?</span></div>';
  h += '<div class="tbl-wrap"><table class="tf-table"><thead><tr><th>Window</th><th>Return</th><th>Trades</th><th>Win rate</th><th>PF</th><th>Max DD</th><th>Sharpe</th><th>Check</th></tr></thead><tbody>';
  recent.forEach((w) => {
    const traded = w.tradeCount > 0;
    h += '<tr class="' + (w.pass ? "pass" : "fail") + '"><td>' + esc(w.timeframe) + '</td><td class="' + signClass(w.returnPct) + '">' + pct(w.returnPct) + "</td><td>" + w.tradeCount + "</td><td>" + (traded ? pct(w.winRatePct) : "–") + "</td><td>" + (traded ? num(w.profitFactor) : "–") + "</td><td>" + pct(w.maxDrawdownPct) + "</td><td>" + (traded ? num(w.sharpe) : "–") + "</td>" +
      '<td class="why">' + (w.pass ? '<span class="good">passes</span>' : esc(w.reasons.map(plainReason).join(", "))) + "</td></tr>";
  });
  h += "</tbody></table></div>";
  h += '<div class="note">Windows of a week or a month only need no loss and a drawdown within the limit. Three months also needs a profit factor of 1.0 once there are 5 trades. A year or more uses the full gate.</div>';
  }
  const mc = r.monteCarlo;
  h += '<div class="note">' + (mcSkipped(r)
    ? "Monte-Carlo needs at least 5 trades, so it was skipped for this run."
    : "Monte-Carlo: the trades were redrawn at random " + Number(mc.shuffleCount).toLocaleString("en-US") + " times. " + pct(mc.pctAboveWater, 0) + " of those runs ended with a gain, the middle one at " + pct(mc.p50ReturnPct) + " and the worst 5% at " + pct(mc.p5ReturnPct) + ".") + "</div>";
  if (r.strategy === "vol_premium" && LAB.request.assetClass === "option") {
    h += '<div class="mt"><button class="ghost sm" id="lab_make_bot">Create a bot from this</button></div>';
  }
  el.innerHTML = h + "</div>";
  const make = $("#lab_make_bot");
  if (make) make.addEventListener("click", () => {
    $("#f_name").value = (r.symbol + " put spreads").slice(0, 40);
    if (STATUS.mode !== "demo") $("#f_symbol").value = r.symbol;
    $("#f_risk").value = LAB.request.riskProfile;
    showTab("bots");
    $("#f_name").focus();
  });
}

$("#lab_results").addEventListener("click", (e) => {
  const sort = e.target.closest("[data-sort]");
  if (sort) { const k = sort.dataset.sort; if (LAB_SORT.k === k) LAB_SORT.d *= -1; else LAB_SORT = { k, d: k === "strat" || k === "verdict" ? 1 : -1 }; drawLab(false); return; }
  const tf = e.target.closest("[data-tf]");
  if (tf) { LAB_TF = tf.dataset.tf; $$("[data-tf]").forEach((b) => b.classList.toggle("on", b === tf)); drawOverlay(true); return; }
  const leg = e.target.closest("[data-leg]");
  if (leg) { const r = LAB.results[Number(leg.dataset.leg)]; r._vis = !r._vis; drawOverlay(false); renderLegend(); return; }
  const tr = e.target.closest("tr[data-i]");
  if (tr) selectLabRow(tr);
});
$("#lab_results").addEventListener("keydown", (e) => {
  const tr = e.target.closest("tr[data-i]");
  if (tr && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); selectLabRow(tr); }
});

function selectLabRow(tr) {
  LAB_SEL = Number(tr.dataset.i);
  LAB.results[LAB_SEL]._vis = true;
  $$("#lab_results tr[data-i]").forEach((x) => x.classList.toggle("sel", x === tr));
  drawOverlay(false);
  renderLegend();
  renderDetail();
  $("#lab_detail").scrollIntoView({ block: "nearest", behavior: REDUCED.matches ? "auto" : "smooth" });
}

function drawOverlay(animate) {
  const cv = $("#lab_chart");
  if (!cv || !cv.clientWidth) return;
  const lastT = LAB.results.reduce((m, r) => { const t = r.equityCurve && r.equityCurve.length ? r.equityCurve[r.equityCurve.length - 1].t : ""; return t > m ? t : m; }, "");
  const months = { "1M": 1, "3M": 3, "1Y": 12 }[LAB_TF];
  let cutoff = null;
  if (months && lastT) { const d = new Date(String(lastT).slice(0, 10) + "T00:00:00Z"); d.setUTCMonth(d.getUTCMonth() - months); cutoff = isoDay(d); }
  const series = LAB.results.filter((r) => r._vis && r.equityCurve && r.equityCurve.length > 1).map((r) => {
    let pts = r.equityCurve;
    if (cutoff) { const f = pts.filter((p) => String(p.t).slice(0, 10) >= cutoff); if (f.length > 1) pts = f; }
    const base = pts[0].equity || 1;
    return { color: r._color, sel: LAB.results.indexOf(r) === LAB_SEL, pts: pts.map((p) => (p.equity / base - 1) * 100) };
  }).sort((a, b) => a.sel - b.sel);
  const render = (progress) => {
    const { ctx, W, H } = setupCanvas(cv);
    const pad = 12, padL = 46;
    ctx.clearRect(0, 0, W, H);
    if (!series.length) { ctx.fillStyle = "#8aa0bd"; ctx.font = "13px system-ui"; ctx.fillText("No lines shown. Click a name below to show one.", 12, H / 2); return; }
    let mn = Infinity, mx = -Infinity;
    series.forEach((s) => s.pts.forEach((v) => { if (v < mn) mn = v; if (v > mx) mx = v; }));
    mn = Math.min(mn, 0); mx = Math.max(mx, 0);
    if (mx - mn < 0.2) { mn -= 0.1; mx += 0.1; }
    const py = (v) => H - pad - ((v - mn) / (mx - mn)) * (H - 2 * pad);
    // Labels live in a gutter left of the plot, and the zero line is labelled only
    // when it sits clear of the top and bottom labels.
    ctx.font = "10px system-ui"; ctx.textAlign = "right"; ctx.textBaseline = "middle";
    const ticks = [[mx, py(mx)], [mn, py(mn)]];
    if (py(0) - py(mx) > 16 && py(mn) - py(0) > 16) ticks.push([0, py(0)]);
    ticks.forEach(([v, y]) => {
      ctx.strokeStyle = v === 0 ? "#2e3d5c" : "#1b2539"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - pad, y); ctx.stroke();
      ctx.fillStyle = "#8aa0bd"; ctx.fillText((v > 0 ? "+" : "") + v.toFixed(Math.abs(mx - mn) < 5 ? 1 : 0) + "%", padL - 6, y);
    });
    ctx.textAlign = "start"; ctx.textBaseline = "alphabetic";
    series.forEach((s) => {
      const n = s.pts.length;
      const px = (i) => padL + (i / Math.max(1, n - 1)) * (W - padL - pad);
      const last = Math.max(1, Math.round(progress * (n - 1)));
      ctx.beginPath(); ctx.strokeStyle = s.color; ctx.lineWidth = s.sel ? 2.6 : 1.3; ctx.globalAlpha = s.sel ? 1 : 0.55;
      ctx.moveTo(px(0), py(s.pts[0]));
      for (let i = 1; i <= last; i++) ctx.lineTo(px(i), py(s.pts[i]));
      ctx.stroke(); ctx.globalAlpha = 1;
    });
  };
  if (animate) animateDraw(render, 900); else render(1);
}

function renderLegend() {
  const el = $("#lab_legend");
  if (!el) return;
  el.innerHTML = LAB.results.map((r, i) => '<button data-leg="' + i + '" style="opacity:' + (r._vis ? 1 : 0.35) + '"><span class="swatch" style="background:' + r._color + '"></span>' + esc(strategyLabel(r.strategy)) + "</button>").join("");
}

// ---------- bots ----------

const FLASH = new Set();
async function loadBots() {
  const bots = await api("/api/bots");
  const tb = $("#bottbl tbody");
  tb.innerHTML = "";
  $("#botnote").hidden = bots.length > 0;
  bots.forEach((b) => {
    const tr = document.createElement("tr");
    if (FLASH.has(b.id)) { tr.classList.add("flash"); setTimeout(() => tr.classList.remove("flash"), 60); }
    const arm = b.mode === "auto"
      ? (b.armState === "armed" ? '<span class="pill strong">armed</span>' : b.armState === "no_edge" ? '<span class="pill weak">no edge</span>' : '<span class="pill off">not armed</span>') + " "
      : "";
    const sub = b.mode === "auto"
      ? "Auto" + (b.armedStrategy ? ", armed with " + strategyLabel(b.armedStrategy) : ", needs arming")
      : strategyLabel(b.strategy);
    tr.innerHTML =
      '<td class="first"><div class="botname">' + esc(b.name) + '</div><div class="sub">' + esc(b.symbol) + " · " + esc(sub) + "</div>" + (b.lastError ? '<div class="sub bad">' + esc(b.lastError) + "</div>" : "") + "</td>" +
      '<td data-label="Budget"><span>' + money(b.stakeUsd) + '<div class="sub">' + esc(RISK[b.riskProfile] || b.riskProfile) + "</div></span></td>" +
      '<td data-label="Open" class="num">' + b.openPositions + "</td>" +
      '<td data-label="P&amp;L" class="num ' + signClass(b.realizedPnlUsd) + '">' + money(b.realizedPnlUsd) + "</td>" +
      '<td data-label="State"><span class="state">' + arm + '<span class="pill ' + (b.enabled ? "on" : "off") + '">' + (b.enabled ? "running" : "paused") + "</span></span></td>" +
      '<td><div class="actions">' +
      '<button class="ghost sm" data-act="run" data-id="' + esc(b.id) + '" title="Run this bot once now"' + (STATUS.connected ? "" : " disabled") + ">Run</button>" +
      (b.mode === "auto" ? '<button class="ghost sm" data-act="arm" data-id="' + esc(b.id) + '">Arm</button>' : "") +
      '<button class="ghost sm" data-act="toggle" data-id="' + esc(b.id) + '">' + (b.enabled ? "Pause" : "Start") + "</button>" +
      '<button class="ghost sm" data-act="edit" data-id="' + esc(b.id) + '">Edit</button>' +
      '<button class="danger sm" data-act="delete" data-id="' + esc(b.id) + '"' + (b.openPositions > 0 ? ' aria-disabled="true"' : "") + ">Delete</button></div></td>";
    tb.append(tr);
  });
  FLASH.clear();
  const g = STATUS.governor;
  $("#capline").innerHTML = g.capUsd != null
    ? 'Account risk cap <span class="meter"><div style="width:' + Math.min(100, g.utilizationPct || 0) + '%"></div></span>' + esc(money(g.openRiskUsd)) + " of " + esc(money(g.capUsd)) + " in use"
    : "";
  window.BOTS = bots;
}

$("#bottbl tbody").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const id = btn.dataset.id;
  const bot = (window.BOTS || []).find((b) => b.id === id);
  if (!bot) return;
  const act = btn.dataset.act;
  try {
    if (act === "run") {
      btn.disabled = true; btn.textContent = "Running";
      const r = await api("/api/bots/" + encodeURIComponent(id) + "/cycle", { method: "POST" });
      toast(bot.name + ": " + describeCycle(r.status) + ".");
    } else if (act === "arm") {
      btn.disabled = true; btn.textContent = "Arming";
      toast("Arming " + bot.name + ". The Lab is backtesting its symbol.");
      const r = await api("/api/bots/" + encodeURIComponent(id) + "/arm", { method: "POST" });
      toast(r.armState === "armed" ? "Armed with " + strategyLabel(r.armedStrategy) + "." : "Not armed. " + r.reason, r.armState === "armed" ? "good" : "");
    } else if (act === "toggle") {
      await api("/api/bots/" + encodeURIComponent(id) + "/toggle", { method: "POST" });
    } else if (act === "edit") {
      const form = document.createElement("div");
      form.innerHTML = '<label for="m_stake">Budget (USD)</label><input id="m_stake" name="stakeUsd" type="number" min="100" step="100" value="' + esc(bot.stakeUsd) + '">' +
        '<label for="m_risk">Risk profile</label><select id="m_risk" name="riskProfile"><option value="conservative">Conservative: 1% per trade, 10% total</option><option value="aggressive">Aggressive: 3% per trade, 25% total</option></select>';
      $("select", form).value = bot.riskProfile;
      const values = await dialog({ title: "Edit " + bot.name, body: form, ok: "Save", form: true, validate: (v) => botFormProblem({ name: bot.name, stakeUsd: Number(v.stakeUsd) }) });
      if (!values) return;
      await api("/api/bots/" + encodeURIComponent(id), { method: "PATCH", body: { stakeUsd: Number(values.stakeUsd), riskProfile: values.riskProfile } });
      toast("Saved " + bot.name + ".", "good");
    } else if (act === "delete" && bot.openPositions > 0) {
      await dialog({ title: bot.name + " still holds a spread", body: "A bot with an open spread cannot be deleted yet. Keep it running and it closes the spread by its own rules: once it has kept half the credit, once the loss reaches twice the credit, or 21 days before expiry. Then delete it.", info: true });
      return;
    } else if (act === "delete") {
      const ok = await dialog({ title: "Delete " + bot.name + "?", body: "The bot is removed. Its past trades stay in the journal.", ok: "Delete", danger: true });
      if (!ok) return;
      await api("/api/bots/" + encodeURIComponent(id), { method: "DELETE" });
      toast("Deleted " + bot.name + ".");
    }
    FLASH.add(id);
    await loadStatus();
    await loadBots();
    if (act === "run") loadEquity(true);
  } catch (err) {
    toast(err.message, "bad");
    loadBots();
  }
});

// Same rules as the server, checked first so a typo never becomes a failed request.
function botFormProblem(b) {
  const problems = [];
  if (!String(b.name).trim()) problems.push("Give the bot a name.");
  if (!(b.stakeUsd >= 100)) problems.push("The budget has to be at least $100.");
  else if (b.stakeUsd > 10000000) problems.push("The budget can be at most $10,000,000.");
  return problems.join(" ");
}

$("#create").addEventListener("click", async () => {
  const body = { name: $("#f_name").value, symbol: $("#f_symbol").value, stakeUsd: Number($("#f_stake").value), mode: $("#f_mode").value, riskProfile: $("#f_risk").value };
  const msg = $("#createmsg");
  const problem = botFormProblem(body);
  if (problem) { msg.className = "note bad"; msg.textContent = problem; return; }
  try {
    const bot = await api("/api/bots", { method: "POST", body });
    msg.className = "note";
    msg.textContent = "Created " + bot.name + ". It starts paused, so press Start when you are ready.";
    FLASH.add(bot.id);
    await loadStatus();
    await loadBots();
  } catch (err) { msg.className = "note bad"; msg.textContent = err.message; }
});

$("#seed_picks").addEventListener("click", async (e) => {
  const ok = await dialog({ title: "Load the core watchlist?", body: "Backtests conservative and aggressive put spread bots for the big ETFs from cached data, and adds the ones that pass as paused bots. Takes a few seconds.", ok: "Load" });
  if (!ok) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  try { const r = await api("/api/picks/seed", { method: "POST" }); toast("Added " + r.created + " bots."); await loadBots(); }
  catch (err) { toast(err.message, "bad"); }
  finally { btn.disabled = false; }
});

// ---------- journal ----------

async function loadJournal() {
  const rows = await api("/api/journal");
  const tb = $("#jtbl tbody");
  tb.innerHTML = "";
  $("#jnote").hidden = rows.length > 0;
  const closed = rows.filter((t) => t.closedAt);
  const wins = closed.filter((t) => t.pnlUsd > 0).length;
  const total = closed.reduce((s, t) => s + (t.pnlUsd || 0), 0);
  $("#jsummary").innerHTML = rows.length
    ? '<span class="chip static">' + closed.length + " closed</span>" + '<span class="chip static">' + wins + " kept a profit</span>" + '<span class="chip static ' + signClass(total) + '">' + money(total) + " realized</span>"
    : "";
  rows.forEach((t, i) => {
    const tr = document.createElement("tr");
    tr.style.animation = "rise .3s var(--ease-out) both";
    tr.style.animationDelay = Math.min(i, 15) * 25 + "ms";
    tr.innerHTML =
      '<td class="first">' + esc(fmtDate(t.openedAt)) + "</td>" +
      '<td data-label="Bot">' + esc(t.botName || "Removed bot") + "</td>" +
      '<td data-label="Symbol">' + esc(t.symbol) + "</td>" +
      '<td data-label="Spreads" class="num">' + esc(t.qty) + "</td>" +
      '<td data-label="Credit" class="num">' + money(t.entryPrice) + "</td>" +
      '<td data-label="Closed">' + (t.closedAt ? esc(fmtDate(t.closedAt)) : '<span class="pill on">open</span>') + "</td>" +
      '<td data-label="P&amp;L" class="num ' + signClass(t.pnlUsd) + '">' + (t.pnlUsd == null ? "–" : money(t.pnlUsd)) + "</td>";
    tb.append(tr);
  });
}

// ---------- chat ----------

// Start on a provider that has a key, and say so when the chosen one has none.
function pickChatProvider() {
  const ready = STATUS.aiProviders || [];
  const sel = $("#chat_provider");
  if (ready.length && !ready.includes(sel.value)) sel.value = ready[0];
  updateChatNote();
}
function updateChatNote() {
  const ready = (STATUS && STATUS.aiProviders) || [];
  const sel = $("#chat_provider");
  const note = $("#chat_demo_note");
  note.hidden = ready.includes(sel.value);
  note.textContent = ready.length
    ? sel.selectedOptions[0].textContent + " has no key yet, so answers are fixed demo replies. Pick a provider you have set up, or add a key in Settings."
    : "No AI key is set, so answers are fixed demo replies about how the engine works. Add a key in Settings to talk to a real model.";
}
$("#chat_provider").addEventListener("change", updateChatNote);

const chatHistory = [];
async function sendChat(text) {
  const msg = (text || $("#chatinput").value).trim();
  if (!msg) return;
  $("#chatinput").value = "";
  chatHistory.push({ role: "user", content: msg });
  const box = $("#chatbox");
  const mine = document.createElement("div");
  mine.className = "chat-msg user"; mine.textContent = msg;
  const reply = document.createElement("div");
  reply.className = "chat-msg ai"; reply.textContent = "Thinking";
  box.append(mine, reply);
  box.scrollTop = box.scrollHeight;
  $("#chatsend").disabled = true;
  try {
    const r = await api("/api/chat", { method: "POST", body: { messages: chatHistory.slice(-20), provider: $("#chat_provider").value } });
    chatHistory.push({ role: "assistant", content: r.content });
    reply.textContent = "";
    if (r.demo) { const tag = document.createElement("span"); tag.className = "tag"; tag.textContent = "Demo reply, no AI key"; reply.append(tag); }
    reply.append(document.createTextNode(r.content));
    $("#chatcost").textContent = r.demo ? "" : "Tokens: " + (r.tokensIn || 0) + " in, " + (r.tokensOut || 0) + " out. Cost about $" + (r.costUsd || 0).toFixed(4);
  } catch (err) {
    reply.textContent = err.message;
    reply.classList.add("bad");
  } finally {
    $("#chatsend").disabled = false;
    box.scrollTop = box.scrollHeight;
  }
}
$("#chatform").addEventListener("submit", (e) => { e.preventDefault(); sendChat(); });
$("#chat_suggest").addEventListener("click", (e) => { const c = e.target.closest("[data-q]"); if (c) sendChat(c.dataset.q); });

// ---------- settings ----------

const AI_FIELDS = [["anthropic", "Anthropic"], ["openai", "OpenAI"], ["gemini", "Gemini"], ["openrouter", "OpenRouter"], ["deepseek", "DeepSeek"], ["mimo", "MiMo"], ["custom", "Local model (optional key)"]];
let SETTINGS = null;
async function loadSettings() {
  const s = await api("/api/settings");
  SETTINGS = s;
  const conn = $("#conn");
  const demo = s.mode === "demo";
  conn.innerHTML = '<span class="dot' + (demo ? " demo" : s.connected ? "" : " bad") + '"></span>' + esc(demo ? "Simulated demo account" : s.connected ? "Alpaca paper account" : "Paper account not reachable");
  $("#conn_help").textContent = demo
    ? "No Alpaca keys in .env, so this is the simulated account. To use your own paper account, add APCA_API_KEY_ID and APCA_API_SECRET_KEY to .env and restart. Paper keys start with PK. Live keys are refused."
    : s.connected ? "Connected to your Alpaca paper account. The keys come from .env and never leave this computer except in requests to Alpaca." : s.connectionNote;
  $("#data_status").innerHTML = '<span class="dot' + (s.dataConfigured ? "" : " demo") + '"></span>' + (s.dataConfigured ? "Alpha Vantage key set" : "No market data key");
  $("#s_av_test").disabled = !s.dataConfigured;
  $("#s_risk_profile").value = s.defaultRiskProfile || "conservative";
  $("#f_risk").value = s.defaultRiskProfile || "conservative";
  $("#ai_fields").innerHTML = AI_FIELDS.map(([id, label]) =>
    '<label for="s_' + id + '_key">' + esc(label) + '</label><input id="s_' + id + '_key" type="password" autocomplete="off" placeholder="' + (s.aiKeys[id] ? "Saved" : "Not set") + '">').join("");
  $("#s_mimo_url").value = s.mimoBaseUrl || "";
  $("#s_mimo_model").value = s.mimoModel || "";
  $("#s_custom_url").value = s.customBaseUrl || "";
  $("#s_custom_model").value = s.customModel || "";
}

$("#s_ai_save").addEventListener("click", async () => {
  const body = { mimoBaseUrl: $("#s_mimo_url").value, mimoModel: $("#s_mimo_model").value, customBaseUrl: $("#s_custom_url").value, customModel: $("#s_custom_model").value };
  AI_FIELDS.forEach(([id]) => { const v = $("#s_" + id + "_key").value.trim(); if (v) body["aiKey_" + id] = v; });
  const typedKey = Object.keys(body).some((k) => k.startsWith("aiKey_"));
  const changed = ["mimoBaseUrl", "mimoModel", "customBaseUrl", "customModel"].some((k) => body[k].trim() !== (SETTINGS[k] || ""));
  if (!typedKey && !changed) { $("#s_ai_msg").textContent = "Nothing to save. Type a key or change a model setting first."; return; }
  try { await api("/api/settings", { method: "POST", body }); $("#s_ai_msg").textContent = "Saved."; await loadSettings(); await loadStatus(); pickChatProvider(); }
  catch (err) { $("#s_ai_msg").textContent = err.message; }
});
$("#s_ai_test").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true; btn.textContent = "Testing";
  try { const r = await api("/api/settings/test-key", { method: "POST", body: { kind: "ai_all" } }); $("#s_ai_msg").textContent = r.detail; }
  catch (err) { $("#s_ai_msg").textContent = err.message; }
  finally { btn.disabled = false; btn.textContent = "Test AI keys"; }
});
$("#s_av_test").addEventListener("click", async () => {
  try { const r = await api("/api/settings/test-key", { method: "POST", body: { kind: "alpha_vantage" } }); $("#s_av_msg").textContent = r.detail; }
  catch (err) { $("#s_av_msg").textContent = err.message; }
});
$("#s_risk_save").addEventListener("click", async () => {
  try { await api("/api/settings", { method: "POST", body: { defaultRiskProfile: $("#s_risk_profile").value } }); toast("New bots will default to " + RISK[$("#s_risk_profile").value] + ".", "good"); $("#f_risk").value = $("#s_risk_profile").value; }
  catch (err) { toast(err.message, "bad"); }
});
$("#cancel_orders").addEventListener("click", async () => {
  const demo = STATUS.mode === "demo";
  const ok = await dialog({
    title: "Cancel every open paper order?",
    body: demo ? "In demo mode orders fill at once, so there is nothing to cancel. You can still try the button." : "This asks Alpaca to cancel all open orders on your paper account, including ones placed outside this app. Positions stay open.",
    ok: "Cancel orders", danger: true,
  });
  if (!ok) return;
  try { const r = await api("/api/orders/cancel-all", { method: "POST" }); toast(r.detail, "good"); }
  catch (err) { toast(err.message, "bad"); }
});

// ---------- kill switch ----------

$("#kill").addEventListener("click", async () => {
  const ok = await dialog({ title: "Stop all bots?", body: "Every bot is paused right away. Open spreads stay open and nothing is sold. Start bots again from the Bots tab.", ok: "Stop all bots", danger: true });
  if (!ok) return;
  try {
    const r = await api("/api/bots/kill", { method: "POST" });
    (window.BOTS || []).forEach((b) => FLASH.add(b.id));
    toast(r.disabled ? "Paused " + r.disabled + " bot" + (r.disabled === 1 ? "" : "s") + "." : "No bots were running.", "good");
    await loadStatus();
    await loadBots();
  } catch (err) { toast(err.message, "bad"); }
});

// ---------- start ----------

let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { drawEquity(false); if (LAB && $("#lab_chart")) drawOverlay(false); }, 150);
});

(async function start() {
  try {
    const strategies = await api("/api/strategies");
    strategies.forEach((s) => { STRATEGY_NAMES[s.id] = s.name; });
    STRATEGY_NAMES.vol_premium = "Put credit spreads";
    await loadStatus();
    pickChatProvider();
    await Promise.all([loadEquity(true), loadSettings()]);
    const initial = location.hash.slice(1);
    if (initial && $("#" + initial) && $("#" + initial).classList.contains("panel")) showTab(initial);
    // After the first tab is chosen, so the gate only plays when its card is really on screen.
    Gate.load(await getIncluded());
  } catch (err) {
    toast("Could not load the dashboard: " + err.message, "bad");
  }
  setInterval(async () => {
    if (document.hidden) return;
    try { await loadStatus(); if ($("#overview").classList.contains("on")) await loadEquity(true); } catch { /* the next tick tries again */ }
  }, 30000);
})();
