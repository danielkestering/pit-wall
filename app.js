/* Pit Wall: a phone-first F1 data app.
   Data: OpenF1 (api.openf1.org) for sessions, results, laps, car telemetry, positions, tyres, weather and
   race control; Jolpica (Ergast successor, api.jolpi.ca) for championship standings.
   Both are free, need no sign-in and allow requests straight from the browser. */
"use strict";

const OPENF1 = "https://api.openf1.org/v1";
const JOLPICA = "https://api.jolpi.ca/ergast/f1";
const FIRST_YEAR = 2023; // OpenF1 history starts in 2023
const DATA_CACHE = "pitwall-data-v1";
const TABS = ["results", "pace", "telemetry", "strategy", "info", "standings"];

const COMPOUND = {
  SOFT: "#e8322f", MEDIUM: "#f5c400", HARD: "#d9d9d9",
  INTERMEDIATE: "#3aa845", WET: "#2a7de1", UNKNOWN: "#888888", TEST_UNKNOWN: "#888888",
};

const state = {
  year: null,
  sessionsByYear: new Map(), // year -> sessions[]
  meetingsByYear: new Map(), // year -> meetings[]
  session: null,             // OpenF1 session object
  meeting: null,
  drivers: new Map(),        // driver_number -> driver
  tab: "results",
  renderToken: 0,
  ui: {},                    // per-tab UI choices (selected drivers, toggles)
};

/* ------------------------------------------------------------------ utilities */

const $ = (sel, root = document) => root.querySelector(sel);
const view = $("#view");

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "style") node.style.cssText = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

function store(key, value) {
  try {
    if (value === undefined) return JSON.parse(localStorage.getItem("pitwall:" + key));
    localStorage.setItem("pitwall:" + key, JSON.stringify(value));
  } catch { return null; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();
const t = (iso) => (iso ? Date.parse(iso) : NaN);

function fmtLap(sec) {
  if (sec == null || !isFinite(sec)) return "–";
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return m ? `${m}:${s.toFixed(3).padStart(6, "0")}` : s.toFixed(3);
}
function fmtRace(sec) {
  if (sec == null || !isFinite(sec)) return "–";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec - h * 3600 - m * 60;
  return `${h}:${String(m).padStart(2, "0")}:${s.toFixed(3).padStart(6, "0")}`;
}
function fmtGap(g) {
  if (g == null) return "–";
  if (typeof g === "string") return g;
  return g === 0 ? "" : `+${g.toFixed(3)}`;
}
function fmtDate(iso, withTime = false) {
  const d = new Date(iso);
  return withTime
    ? d.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}
function median(arr) {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/* ------------------------------------------------------------------ data layer */

// OpenF1's free tier allows a few requests per second: send them one at a time with a gap.
let queue = Promise.resolve();
let lastCall = 0;
function throttled(fn) {
  const run = queue.then(async () => {
    const wait = 380 - (now() - lastCall);
    if (wait > 0) await sleep(wait);
    lastCall = now();
    return fn();
  });
  queue = run.catch(() => {});
  return run;
}

async function cacheOpen() {
  try { return "caches" in window ? await caches.open(DATA_CACHE) : null; } catch { return null; }
}

/** GET JSON. `immutable` = the data can't change any more (finished session), so keep it offline. */
async function getJSON(url, { immutable = false, throttle = true } = {}) {
  const cache = immutable ? await cacheOpen() : null;
  if (cache) {
    try {
      const hit = await cache.match(url);
      if (hit) return await hit.json();
    } catch { /* fall through to network */ }
  }
  const doFetch = async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      let res;
      try { res = await fetch(url); } catch (e) {
        if (attempt === 4) throw new Error("No connection. Check your network and try again.");
        await sleep(800 * (attempt + 1));
        continue;
      }
      if (res.status === 429 || res.status >= 500) { await sleep(1200 * (attempt + 1)); continue; }
      if (res.status === 404) return [];
      if (!res.ok) throw new Error(`The data service answered ${res.status}.`);
      const body = await res.json();
      if (cache && !(body && body.detail)) {
        try { await cache.put(url, new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } })); } catch {}
      }
      return body;
    }
    throw new Error("The data service is busy. Wait a few seconds and try again.");
  };
  const body = await (throttle ? throttled(doFetch) : doFetch());
  // OpenF1 returns {"detail": "No results found."} for empty queries
  return body && !Array.isArray(body) && body.detail ? [] : body;
}

const memo = new Map();
function f1(endpoint, params, opts) {
  const qs = Object.entries(params).map(([k, v]) => (k.match(/[<>]$/) ? `${k}${encodeURIComponent(v)}` : `${k}=${encodeURIComponent(v)}`)).join("&");
  const url = `${OPENF1}/${endpoint}?${qs}`;
  if (!memo.has(url)) {
    const p = getJSON(url, opts);
    memo.set(url, p);
    p.catch(() => memo.delete(url));
  }
  return memo.get(url);
}

function sessionDone(s) { return s && t(s.date_end) + 2 * 3600e3 < now(); }
function sf1(endpoint, extra = {}) {
  const s = state.session;
  return f1(endpoint, { session_key: s.session_key, ...extra }, { immutable: sessionDone(s) });
}

async function loadYear(year) {
  if (!state.sessionsByYear.has(year)) {
    const old = year < new Date().getFullYear();
    const [sessions, meetings] = await Promise.all([
      f1("sessions", { year }, { immutable: old }),
      f1("meetings", { year }, { immutable: old }),
    ]);
    sessions.sort((a, b) => t(a.date_start) - t(b.date_start));
    meetings.sort((a, b) => t(a.date_start) - t(b.date_start));
    state.sessionsByYear.set(year, sessions);
    state.meetingsByYear.set(year, meetings);
  }
  return { sessions: state.sessionsByYear.get(year), meetings: state.meetingsByYear.get(year) };
}

function isTesting(m) { return /test/i.test(m.meeting_name || ""); }
function roundOf(meeting) {
  const list = (state.meetingsByYear.get(meeting.year) || []).filter((m) => !isTesting(m) && !m.is_cancelled);
  const i = list.findIndex((m) => m.meeting_key === meeting.meeting_key);
  return i >= 0 ? i + 1 : null;
}

async function selectSession(session) {
  state.session = session;
  state.year = session.year;
  const { meetings } = await loadYear(session.year);
  state.meeting = meetings.find((m) => m.meeting_key === session.meeting_key) || null;
  state.drivers = new Map();
  state.ui = {};
  store("session", { year: session.year, key: session.session_key });
  updateHeader();
  try {
    const drivers = await sf1("drivers");
    for (const d of drivers) state.drivers.set(d.driver_number, d);
  } catch { /* each view shows its own error */ }
  render();
}

function drv(num) {
  const d = state.drivers.get(num);
  return {
    num,
    acr: d?.name_acronym || String(num),
    name: d ? `${d.first_name || ""} ${(d.last_name || "").replace(/^./, (c) => c.toUpperCase())}`.trim() || d.full_name : `#${num}`,
    last: d?.last_name ? d.last_name[0] + d.last_name.slice(1).toLowerCase() : `#${num}`,
    team: d?.team_name || "",
    color: d?.team_colour ? `#${d.team_colour}` : "#888888",
  };
}

const isRace = (s) => s?.session_type === "Race";
const isQuali = (s) => s?.session_type === "Qualifying";

/* ------------------------------------------------------------------ header + picker */

function updateHeader() {
  const s = state.session, m = state.meeting;
  if (!s) return;
  const rnd = m && roundOf(m);
  $("#session-eyebrow").textContent = `${s.year}${rnd ? ` · Round ${rnd}` : ""} · ${s.session_name}`;
  $("#session-title").textContent = m?.meeting_name || `${s.country_name} ${s.year}`;
  document.title = `${m?.meeting_name || s.country_name} ${s.session_name} · Pit Wall`;
}

const picker = $("#picker");
let pickYear = null, pickMeeting = null;

async function openPicker() {
  pickYear = state.year || new Date().getFullYear();
  pickMeeting = state.session?.meeting_key ?? null;
  const ys = $("#pick-year");
  ys.replaceChildren();
  for (let y = new Date().getFullYear(); y >= FIRST_YEAR; y--) ys.append(el("option", { value: y, selected: y === pickYear }, y));
  picker.showModal();
  await drawPicker();
}

async function drawPicker() {
  const list = $("#pick-meetings"), chips = $("#pick-sessions");
  list.replaceChildren(el("div", { class: "spinner" }));
  chips.replaceChildren();
  let data;
  try { data = await loadYear(pickYear); } catch (e) {
    list.replaceChildren(el("p", { class: "error" }, e.message));
    return;
  }
  const meetings = data.meetings.filter((m) => !m.is_cancelled);
  if (pickMeeting == null || !meetings.some((m) => m.meeting_key === pickMeeting)) {
    const past = meetings.filter((m) => t(m.date_start) < now());
    pickMeeting = (past.at(-1) || meetings[0])?.meeting_key ?? null;
  }
  list.replaceChildren(...meetings.map((m) => {
    const rnd = isTesting(m) ? "T" : roundOf(m);
    const b = el("button", {
      type: "button", class: `meeting${t(m.date_start) > now() ? " future" : ""}`, role: "option",
      "aria-selected": String(m.meeting_key === pickMeeting),
      onclick: () => { pickMeeting = m.meeting_key; drawPicker(); },
    },
    el("span", { class: "rnd" }, rnd ?? ""),
    el("span", { class: "nm" }, m.meeting_name, el("small", {}, `${m.location}, ${m.country_name}`)),
    el("span", { class: "when" }, fmtDate(m.date_start)));
    return b;
  }));
  const sel = list.querySelector('[aria-selected="true"]');
  if (sel) sel.scrollIntoView({ block: "nearest" });

  const sessions = data.sessions.filter((s) => s.meeting_key === pickMeeting);
  chips.replaceChildren(...sessions.map((s) => el("button", {
    type: "button", disabled: t(s.date_start) > now(),
    "aria-pressed": String(state.session?.session_key === s.session_key),
    title: t(s.date_start) > now() ? `Starts ${fmtDate(s.date_start, true)}` : null,
    onclick: () => { picker.close(); selectSession(s); },
  }, s.session_name)));
  if (!sessions.length) chips.append(el("p", { class: "note" }, "No sessions listed for this event yet."));
}

$("#session-btn").addEventListener("click", openPicker);
$("#pick-year").addEventListener("change", (e) => { pickYear = +e.target.value; pickMeeting = null; drawPicker(); });
picker.addEventListener("click", (e) => { if (e.target === picker) picker.close(); });

/* ------------------------------------------------------------------ charts */

function baseLayout(extra = {}) {
  const fg = css("--fg"), muted = css("--muted"), line = css("--line");
  const axis = { gridcolor: line, zerolinecolor: line, linecolor: line, tickfont: { color: muted, size: 11 }, title: { font: { color: muted, size: 12 } }, fixedrange: true, automargin: true };
  return {
    paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)",
    font: { family: css("--font"), color: fg, size: 12 },
    margin: { l: 44, r: 12, t: 10, b: 36 },
    showlegend: false, dragmode: false, hovermode: "x unified",
    hoverlabel: { bgcolor: css("--surface"), bordercolor: line, font: { color: fg, family: css("--mono"), size: 12 } },
    xaxis: { ...axis, ...(extra.xaxis || {}) },
    yaxis: { ...axis, ...(extra.yaxis || {}) },
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== "xaxis" && k !== "yaxis")),
    _axis: axis,
  };
}
function plot(node, traces, layout) {
  const { _axis, ...lay } = layout;
  Plotly.newPlot(node, traces, lay, { displayModeBar: false, responsive: true, scrollZoom: false });
}
function axisStyle() { return baseLayout()._axis; }

/* ------------------------------------------------------------------ shared UI pieces */

function loading(msg = "Loading…") { return el("div", {}, el("div", { class: "spinner" }), el("p", { class: "empty", style: "padding-top:0" }, msg)); }
function errorBox(e, retry) {
  return el("div", { class: "error" }, el("p", {}, e.message || String(e)), retry && el("button", { class: "btn", onclick: retry }, "Try again"));
}
function emptyBox(msg) { return el("p", { class: "empty" }, msg); }

function driverTag(num) {
  const d = drv(num);
  return el("div", { class: "drv", style: `--c:${d.color}` }, el("span", { class: "bar", style: "height:18px" }), el("b", { title: d.name }, d.acr));
}

function driverCell(num, sub) {
  const d = drv(num);
  return el("div", { class: "drv", style: `--c:${d.color}` }, el("span", { class: "bar" }),
    el("span", {}, el("b", {}, d.acr), " ", d.last, el("small", {}, sub ?? d.team)));
}

function seg(options, value, onChange) {
  return el("div", { class: "seg", role: "group" }, options.map(([v, label]) => el("button", {
    type: "button", "aria-pressed": String(v === value), onclick: () => onChange(v),
  }, label)));
}

function chipPicker(nums, selected, onToggle) {
  return el("div", { class: "chips" }, nums.map((n) => {
    const d = drv(n);
    return el("button", { type: "button", class: "chip", style: `--c:${d.color}`, "aria-pressed": String(selected.has(n)), onclick: () => onToggle(n) }, el("i"), d.acr);
  }));
}

async function classification() {
  const res = await sf1("session_result");
  return [...res].sort((a, b) => (a.position ?? 99) - (b.position ?? 99));
}
async function orderedDrivers() {
  try {
    const res = await classification();
    if (res.length) return res.map((r) => r.driver_number);
  } catch {}
  return [...state.drivers.keys()].sort((a, b) => a - b);
}

/* ------------------------------------------------------------------ tab: results */

async function renderResults(token) {
  const s = state.session;
  const [res, laps] = await Promise.all([classification(), sf1("laps").catch(() => [])]);
  if (token !== state.renderToken) return;
  if (!res.length) {
    view.replaceChildren(emptyBox(t(s.date_end) > now()
      ? "This session is still running. Results appear here shortly after it ends."
      : "No classification published for this session."));
    return;
  }

  const best = new Map();
  for (const l of laps) if (l.lap_duration && (!best.has(l.driver_number) || l.lap_duration < best.get(l.driver_number))) best.set(l.driver_number, l.lap_duration);
  let fastestNum = null;
  for (const [n, v] of best) if (fastestNum == null || v < best.get(fastestNum)) fastestNum = n;

  const tiles = el("div", { class: "tiles" });
  const winner = res[0];
  tiles.append(el("div", { class: "tile" }, el("div", { class: "k" }, isRace(s) ? "Winner" : "Fastest"),
    el("div", { class: "v" }, drv(winner.driver_number).acr), el("div", { class: "s" }, drv(winner.driver_number).team)));
  if (fastestNum != null) tiles.append(el("div", { class: "tile" }, el("div", { class: "k" }, "Fastest lap"),
    el("div", { class: "v fastest" }, fmtLap(best.get(fastestNum))), el("div", { class: "s" }, drv(fastestNum).name)));
  if (isRace(s)) tiles.append(el("div", { class: "tile" }, el("div", { class: "k" }, "Laps"),
    el("div", { class: "v" }, Math.max(...res.map((r) => r.number_of_laps || 0))), el("div", { class: "s" }, `${res.filter((r) => r.dnf).length} retirements`)));

  let head, rows;
  const status = (r) => (r.dsq ? "DSQ" : r.dns ? "DNS" : r.dnf ? "DNF" : null);
  if (isQuali(s)) {
    const qbest = [0, 1, 2].map((q) => Math.min(...res.map((r) => (Array.isArray(r.duration) ? r.duration[q] : null) ?? Infinity)));
    head = ["", "Driver", "Q1", "Q2", "Q3"];
    rows = res.map((r) => [
      el("td", { class: "pos" }, r.position ?? "–"), el("td", {}, driverCell(r.driver_number)),
      ...[0, 1, 2].map((q) => {
        const v = Array.isArray(r.duration) ? r.duration[q] : null;
        return el("td", { class: `num mono${v === qbest[q] ? " fastest" : ""}` }, v ? fmtLap(v) : "");
      }),
    ]);
  } else if (isRace(s)) {
    head = ["", "Driver", "Time / gap", "Laps", "Pts"];
    rows = res.map((r, i) => {
      const st = status(r);
      const time = st ? el("span", { class: "tag bad" }, st) : i === 0 ? fmtRace(r.duration) : fmtGap(r.gap_to_leader);
      return [el("td", { class: "pos" }, r.position ?? "–"),
        el("td", {}, driverCell(r.driver_number, r.driver_number === fastestNum ? "Fastest lap" : undefined)),
        el("td", { class: "num mono" }, time), el("td", { class: "num" }, r.number_of_laps ?? "–"),
        el("td", { class: "num" }, r.points ? r.points : "")];
    });
  } else {
    head = ["", "Driver", "Best lap", "Gap", "Laps"];
    rows = res.map((r, i) => [el("td", { class: "pos" }, r.position ?? "–"), el("td", {}, driverCell(r.driver_number)),
      el("td", { class: `num mono${i === 0 ? " fastest" : ""}` }, fmtLap(Array.isArray(r.duration) ? r.duration.at(-1) : r.duration)),
      el("td", { class: "num mono" }, i === 0 ? "" : fmtGap(Array.isArray(r.gap_to_leader) ? r.gap_to_leader.at(-1) : r.gap_to_leader)),
      el("td", { class: "num" }, r.number_of_laps ?? "–")]);
  }
  const table = el("table", {}, el("thead", {}, el("tr", {}, head.map((h, i) => el("th", { class: i > 1 ? "num" : null }, h)))),
    el("tbody", {}, rows.map((cells) => el("tr", {}, cells))));
  view.replaceChildren(tiles, el("div", { class: "card flush" }, el("div", { class: "table-wrap" }, table)));
}

/* ------------------------------------------------------------------ tab: pace (lap times) */

async function renderPace(token) {
  const s = state.session;
  const [laps, order, pits, stints] = await Promise.all([sf1("laps"), orderedDrivers(), isRace(s) ? sf1("pit").catch(() => []) : [], sf1("stints").catch(() => [])]);
  if (token !== state.renderToken) return;
  if (!laps.length) { view.replaceChildren(emptyBox("No lap times for this session yet.")); return; }

  const ui = state.ui.pace ||= { sel: new Set(order.slice(0, isRace(s) ? 4 : 5)), clean: true };
  const pitLaps = new Set(pits.map((p) => `${p.driver_number}:${p.lap_number}`));
  const valid = laps.filter((l) => l.lap_duration);
  const overallBest = Math.min(...valid.map((l) => l.lap_duration));
  const isClean = (l) => l.lap_duration && !l.is_pit_out_lap && l.lap_number > 1
    && !pitLaps.has(`${l.driver_number}:${l.lap_number}`) && l.lap_duration < overallBest * 1.07;

  const chart = el("div", { class: "chart" });
  const controls = el("div", { class: "card", style: "display:flex;flex-direction:column;gap:10px" },
    chipPicker(order, ui.sel, (n) => { ui.sel.has(n) ? ui.sel.delete(n) : ui.sel.add(n); render(); }),
    seg([[true, "Clean laps"], [false, "All laps"]], ui.clean, (v) => { ui.clean = v; render(); }),
    el("p", { class: "note", style: "margin:0" }, "Clean laps leave out lap 1, pit laps and anything over 107% of the session's best."));

  // team-mates share a colour: draw the second one dashed
  const seenTeam = new Set();
  const traces = [];
  for (const n of order.filter((x) => ui.sel.has(x))) {
    const d = drv(n);
    const ls = laps.filter((l) => l.driver_number === n && (ui.clean ? isClean(l) : l.lap_duration)).sort((a, b) => a.lap_number - b.lap_number);
    traces.push({
      x: ls.map((l) => l.lap_number), y: ls.map((l) => l.lap_duration), name: d.acr, type: "scatter", mode: "lines+markers",
      line: { color: d.color, width: 2, dash: seenTeam.has(d.team) ? "dot" : "solid" }, marker: { size: 4 },
      hovertemplate: `${d.acr} %{customdata}<extra></extra>`, customdata: ls.map((l) => fmtLap(l.lap_duration)),
    });
    seenTeam.add(d.team);
  }

  // per-driver statistics on clean laps
  const compoundOn = (n, lap) => {
    const st = stints.find((x) => x.driver_number === n && x.lap_start <= lap && (x.lap_end ?? Infinity) >= lap);
    return st?.compound ? st.compound.toUpperCase() : null;
  };
  const stats = order.map((n) => {
    const mine = laps.filter((l) => l.driver_number === n);
    const clean = mine.filter(isClean).map((l) => l.lap_duration);
    const timed = mine.filter((l) => l.lap_duration);
    const fl = timed.length ? timed.reduce((a, b) => (b.lap_duration < a.lap_duration ? b : a)) : null;
    const mean = clean.length ? clean.reduce((a, b) => a + b, 0) / clean.length : NaN;
    const sd = clean.length > 1 ? Math.sqrt(clean.reduce((a, b) => a + (b - mean) ** 2, 0) / (clean.length - 1)) : NaN;
    return { n, clean, med: median(clean), mean, sd, fl, tyre: fl ? compoundOn(n, fl.lap_number) : null };
  });
  const paced = stats.filter((r) => r.clean.length).sort((a, b) => a.med - b.med);
  const bestMed = paced[0]?.med;
  const minSd = Math.min(...paced.map((r) => r.sd).filter(isFinite));

  // 1) consistency box plot for the selected drivers, fastest median first
  const boxChart = el("div", { class: "chart" });
  const boxRows = paced.filter((r) => ui.sel.has(r.n));
  const boxTraces = boxRows.map((r) => {
    const d = drv(r.n);
    return {
      type: "box", y: r.clean, name: d.acr, boxmean: "sd", boxpoints: "outliers",
      marker: { color: d.color, size: 4 }, line: { color: d.color, width: 1.5 }, fillcolor: `${d.color}40`,
      hoverinfo: "y", whiskerwidth: 0.6,
    };
  });

  // 2) pace statistics table, every driver with clean laps
  const fmtS = (v, signed) => (isFinite(v) ? `${signed && v > 0 ? "+" : ""}${v.toFixed(3)}` : "–");
  const statTable = el("table", { class: "compact" },
    el("thead", {}, el("tr", {}, ["Driver", "Median", "Mean", "σ", "Gap", "Laps"].map((h, i) => el("th", { class: i ? "num" : null, style: h === "σ" ? "text-transform:none;font-size:13px" : null }, h)))),
    el("tbody", {}, paced.map((r, i) => el("tr", {},
      el("td", {}, driverTag(r.n)),
      el("td", { class: `num mono${i === 0 ? " fastest" : ""}` }, fmtLap(r.med)),
      el("td", { class: "num mono" }, fmtLap(r.mean)),
      el("td", { class: `num mono${r.sd === minSd ? " fastest" : ""}` }, fmtS(r.sd)),
      el("td", { class: "num mono" }, i === 0 ? "" : fmtS(r.med - bestMed, true)),
      el("td", { class: "num" }, r.clean.length)))));

  // 3) fastest lap per driver, with lap number, tyre and sectors
  const fast = stats.filter((r) => r.fl).sort((a, b) => a.fl.lap_duration - b.fl.lap_duration);
  const best = (k) => Math.min(...fast.map((r) => r.fl[k]).filter(Boolean));
  const bS = { s1: best("duration_sector_1"), s2: best("duration_sector_2"), s3: best("duration_sector_3") };
  const secCell = (v, b) => el("td", { class: `num mono${v && v === b ? " fastest" : ""}` }, v ? v.toFixed(3) : "–");
  const tyreCell = (c) => (c ? el("span", { class: "tyre", style: `--c:${COMPOUND[c] || "#888"}`, title: c[0] + c.slice(1).toLowerCase() }, c[0]) : "–");
  const fastTable = el("table", { class: "compact" },
    el("thead", {}, el("tr", {}, ["Driver", "Time", "Lap", "Tyre", "S1", "S2", "S3"].map((h, i) => el("th", { class: i && i !== 3 ? "num" : null }, h)))),
    el("tbody", {}, fast.map((r, i) => el("tr", {},
      el("td", {}, driverTag(r.n)),
      el("td", { class: `num mono${i === 0 ? " fastest" : ""}` }, fmtLap(r.fl.lap_duration)),
      el("td", { class: "num" }, r.fl.lap_number),
      el("td", {}, tyreCell(r.tyre)),
      secCell(r.fl.duration_sector_1, bS.s1), secCell(r.fl.duration_sector_2, bS.s2), secCell(r.fl.duration_sector_3, bS.s3)))));
  const allBestSec = (k) => Math.min(...laps.map((l) => l[k]).filter(Boolean));
  const theo = allBestSec("duration_sector_1") + allBestSec("duration_sector_2") + allBestSec("duration_sector_3");

  view.replaceChildren(
    controls,
    el("div", { class: "card" }, chart),
    el("h2", { class: "section" }, "Pace consistency"),
    el("p", { class: "sub" }, "Clean laps of the selected drivers, fastest median first. Box = middle half of laps, line = median, dashed = mean ± σ."),
    boxRows.length ? el("div", { class: "card" }, boxChart) : emptyBox("Select drivers with clean laps to compare their spread."),
    el("h2", { class: "section" }, "Pace statistics"),
    el("p", { class: "sub" }, "All drivers, clean laps only. σ = standard deviation (lower is more consistent). Gap = median behind the quickest median."),
    el("div", { class: "card flush" }, el("div", { class: "table-wrap" }, statTable)),
    el("h2", { class: "section" }, "Fastest lap per driver"),
    el("p", { class: "sub" }, `Purple = session best. Best sectors combined: ${fmtLap(theo)}.`),
    el("div", { class: "card flush" }, el("div", { class: "table-wrap" }, fastTable)),
  );
  plot(chart, traces, baseLayout({ xaxis: { title: { text: "Lap" } }, yaxis: { title: { text: "Lap time (s)" } }, hovermode: "closest" }));
  if (boxRows.length) {
    plot(boxChart, boxTraces, baseLayout({
      hovermode: "closest", xaxis: { tickfont: { family: css("--mono"), size: 11, color: css("--muted") } }, yaxis: { title: { text: "Lap time (s)" } },
    }));
  }
}

/* ------------------------------------------------------------------ tab: telemetry */

async function lapFor(num, choice) {
  const laps = (await sf1("laps", { driver_number: num })).filter((l) => l.lap_duration && l.date_start);
  if (!laps.length) return { laps, lap: null };
  const lap = choice === "fastest" ? laps.reduce((a, b) => (b.lap_duration < a.lap_duration ? b : a)) : laps.find((l) => l.lap_number === +choice) || null;
  return { laps, lap };
}

function windowParams(lap) {
  const start = new Date(t(lap.date_start) - 500).toISOString();
  const end = new Date(t(lap.date_start) + lap.lap_duration * 1000 + 500).toISOString();
  return { driver_number: lap.driver_number, "date>": start, "date<": end };
}

/** Turn raw car samples into a lap trace with time (s) and distance (m) from the lap's start. */
function buildTrace(samples, lap) {
  const t0 = t(lap.date_start);
  const pts = samples.map((p) => ({ ...p, tt: (t(p.date) - t0) / 1000 })).filter((p) => p.tt >= 0 && p.tt <= lap.lap_duration).sort((a, b) => a.tt - b.tt);
  let dist = 0;
  for (let i = 0; i < pts.length; i++) {
    if (i) dist += ((pts[i].speed + pts[i - 1].speed) / 2 / 3.6) * (pts[i].tt - pts[i - 1].tt);
    pts[i].d = dist;
  }
  return pts;
}

function interp(xs, ys, x) {
  if (x <= xs[0]) return ys[0];
  if (x >= xs.at(-1)) return ys.at(-1);
  let lo = 0, hi = xs.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; (xs[mid] <= x ? (lo = mid) : (hi = mid)); }
  const f = (x - xs[lo]) / (xs[hi] - xs[lo] || 1);
  return ys[lo] + f * (ys[hi] - ys[lo]);
}

async function renderTelemetry(token) {
  const order = await orderedDrivers();
  if (token !== state.renderToken) return;
  if (!order.length) { view.replaceChildren(emptyBox("No drivers listed for this session yet.")); return; }
  const ui = state.ui.tel ||= { a: order[0], b: order[1] ?? order[0], lapA: "fastest", lapB: "fastest", map: "speed" };

  const driverSelect = (key, lapKey, label) => el("label", { class: "field" }, label,
    el("select", { onchange: (e) => { ui[key] = +e.target.value; ui[lapKey] = "fastest"; render(); } },
      order.map((n) => el("option", { value: n, selected: n === ui[key] }, `${drv(n).acr} · ${drv(n).last}`))));
  const lapSelect = (lapKey, laps) => el("label", { class: "field" }, "Lap",
    el("select", { onchange: (e) => { ui[lapKey] = e.target.value; render(); } },
      el("option", { value: "fastest", selected: ui[lapKey] === "fastest" }, "Fastest"),
      laps.map((l) => el("option", { value: l.lap_number, selected: String(l.lap_number) === String(ui[lapKey]) }, `Lap ${l.lap_number} · ${fmtLap(l.lap_duration)}`))));

  view.replaceChildren(loading("Loading both laps…"));
  const [A, B] = await Promise.all([lapFor(ui.a, ui.lapA), lapFor(ui.b, ui.lapB)]);
  if (token !== state.renderToken) return;

  const controls = el("div", { class: "card", style: "display:flex;flex-direction:column;gap:10px" },
    el("div", { class: "row" }, driverSelect("a", "lapA", "Driver A"), lapSelect("lapA", A.laps)),
    el("div", { class: "row" }, driverSelect("b", "lapB", "Driver B"), lapSelect("lapB", B.laps)));
  if (!A.lap || !B.lap) {
    view.replaceChildren(controls, emptyBox("No timed lap for one of these drivers. Pick another driver or lap."));
    return;
  }

  view.replaceChildren(controls, loading("Downloading car telemetry…"));
  const [carA, carB, locA] = await Promise.all([
    sf1("car_data", windowParams(A.lap)), sf1("car_data", windowParams(B.lap)), sf1("location", windowParams(A.lap)),
  ]);
  if (token !== state.renderToken) return;
  const ta = buildTrace(carA, A.lap), tb = buildTrace(carB, B.lap);
  if (ta.length < 10 || tb.length < 10) {
    view.replaceChildren(controls, emptyBox("Telemetry for this lap isn't available."));
    return;
  }

  // scale B onto A's lap length so the delta doesn't drift with small distance errors
  const scale = ta.at(-1).d / tb.at(-1).d;
  tb.forEach((p) => (p.d *= scale));
  const da = drv(ui.a), db = drv(ui.b);
  const colB = da.color.toLowerCase() === db.color.toLowerCase() ? null : db.color;
  const lineB = { color: colB || da.color, width: 1.6, dash: colB ? "solid" : "dot" };
  const lineA = { color: da.color, width: 1.8 };
  const tbD = tb.map((p) => p.d), tbT = tb.map((p) => p.tt);
  const delta = ta.map((p) => interp(tbD, tbT, p.d) - p.tt);
  const lapDelta = B.lap.lap_duration - A.lap.lap_duration;

  const tiles = el("div", { class: "tiles" },
    el("div", { class: "tile", style: `border-left:4px solid ${da.color}` }, el("div", { class: "k" }, `${da.acr} · lap ${A.lap.lap_number}`), el("div", { class: "v" }, fmtLap(A.lap.lap_duration)), el("div", { class: "s" }, `Top speed ${Math.max(...ta.map((p) => p.speed))} km/h`)),
    el("div", { class: "tile", style: `border-left:4px ${colB ? "solid" : "dotted"} ${colB || da.color}` }, el("div", { class: "k" }, `${db.acr} · lap ${B.lap.lap_number}`), el("div", { class: "v" }, fmtLap(B.lap.lap_duration)), el("div", { class: "s" }, `Top speed ${Math.max(...tb.map((p) => p.speed))} km/h`)),
    el("div", { class: "tile" }, el("div", { class: "k" }, "Gap"), el("div", { class: "v" }, `${lapDelta >= 0 ? "+" : "−"}${Math.abs(lapDelta).toFixed(3)}s`), el("div", { class: "s" }, lapDelta >= 0 ? `${da.acr} quicker` : `${db.acr} quicker`)));

  // stacked panels sharing one distance axis
  const panels = [
    ["Δ (s)", 0.12, "delta"], ["Speed", 0.30, "speed"], ["Throttle %", 0.15, "throttle"], ["Brake", 0.09, "brake"], ["Gear", 0.15, "n_gear"], ["RPM", 0.19, "rpm"],
  ];
  const gap = 0.025;
  let top = 1;
  const layout = baseLayout({ margin: { l: 52, r: 12, t: 6, b: 34 }, hovermode: "x unified" });
  const ax = axisStyle();
  const traces = [];
  panels.forEach(([title, h, key], i) => {
    const bottom = top - h + (i === panels.length - 1 ? 0 : gap);
    const yname = i === 0 ? "yaxis" : `yaxis${i + 1}`;
    const yref = i === 0 ? "y" : `y${i + 1}`;
    layout[yname] = { ...ax, domain: [Math.max(0, bottom), top], title: { text: title, font: { size: 11, color: css("--muted") } }, nticks: 4 };
    if (key === "delta") {
      traces.push({ x: ta.map((p) => p.d), y: delta, yaxis: yref, type: "scatter", mode: "lines", line: { color: css("--accent"), width: 1.8 }, name: `${db.acr} vs ${da.acr}`, hovertemplate: "%{y:+.3f}s" });
    } else {
      const val = (p) => (key === "brake" ? (p.brake > 0 ? 1 : 0) : p[key]);
      traces.push({ x: ta.map((p) => p.d), y: ta.map(val), yaxis: yref, type: "scatter", mode: "lines", line: { ...lineA, shape: key === "n_gear" || key === "brake" ? "hv" : "linear" }, name: da.acr });
      traces.push({ x: tb.map((p) => p.d), y: tb.map(val), yaxis: yref, type: "scatter", mode: "lines", line: { ...lineB, shape: key === "n_gear" || key === "brake" ? "hv" : "linear" }, name: db.acr });
      if (key === "brake") layout[yname].tickvals = [0, 1], layout[yname].ticktext = ["off", "on"], layout[yname].range = [-0.15, 1.15];
    }
    top = bottom - gap;
  });
  layout.xaxis = { ...ax, anchor: `y${panels.length}`, title: { text: "Distance (m)" } };
  layout.shapes = [{ type: "line", xref: "paper", x0: 0, x1: 1, yref: "y", y0: 0, y1: 0, line: { color: css("--muted"), width: 1, dash: "dot" } }];

  const telChart = el("div", { class: "chart tall" });
  const mapChart = el("div", { class: "chart map" });
  const mapSeg = seg([["speed", "Speed"], ["n_gear", "Gear"], ["throttle", "Throttle"]], ui.map, (v) => { ui.map = v; drawMap(); });
  const mapCard = el("div", { class: "card", style: "display:flex;flex-direction:column;gap:10px" }, mapSeg, mapChart);

  view.replaceChildren(controls, tiles,
    el("p", { class: "sub" }, `Δ above zero means ${db.acr} is behind ${da.acr} at that point of the lap.`),
    el("div", { class: "card" }, telChart),
    el("h2", { class: "section" }, `Track map · ${da.acr} lap ${A.lap.lap_number}`),
    mapCard);
  plot(telChart, traces, layout);

  function drawMap() {
    mapSeg.querySelectorAll("button").forEach((b, i) => b.setAttribute("aria-pressed", String(["speed", "n_gear", "throttle"][i] === ui.map)));
    const loc = locA.filter((p) => p.x || p.y).sort((a, b) => t(a.date) - t(b.date));
    if (loc.length < 10) { mapChart.replaceChildren(emptyBox("No position data for this lap.")); return; }
    // colour each position sample with the nearest car sample in time
    const car = [...carA].sort((a, b) => t(a.date) - t(b.date));
    let j = 0;
    const vals = loc.map((p) => {
      const tp = t(p.date);
      while (j < car.length - 1 && Math.abs(t(car[j + 1].date) - tp) <= Math.abs(t(car[j].date) - tp)) j++;
      return car[j]?.[ui.map] ?? null;
    });
    const scales = {
      speed: [[0, "#2a3cc7"], [0.5, "#22b8a5"], [0.8, "#f5c400"], [1, "#e8322f"]],
      n_gear: [[0, "#5e3c99"], [0.5, "#22b8a5"], [1, "#f5c400"]],
      throttle: [[0, "#e8322f"], [0.5, "#f5c400"], [1, "#2bb24c"]],
    };
    const units = { speed: "km/h", n_gear: "gear", throttle: "%" };
    const hide = { visible: false, fixedrange: true };
    plot(mapChart, [
      { x: loc.map((p) => p.x), y: loc.map((p) => p.y), type: "scatter", mode: "lines", line: { color: css("--line"), width: 9 }, hoverinfo: "skip" },
      { x: loc.map((p) => p.x), y: loc.map((p) => p.y), type: "scatter", mode: "markers", hovertemplate: `%{marker.color} ${units[ui.map]}<extra></extra>`,
        marker: { size: 6, color: vals, colorscale: scales[ui.map], showscale: true, colorbar: { thickness: 8, len: 0.8, tickfont: { color: css("--muted"), size: 10 }, outlinewidth: 0 } } },
    ], baseLayout({ xaxis: hide, yaxis: { ...hide, scaleanchor: "x" }, margin: { l: 4, r: 4, t: 4, b: 4 }, hovermode: "closest" }));
  }
  drawMap();
}

/* ------------------------------------------------------------------ tab: strategy */

async function renderStrategy(token) {
  const s = state.session;
  const [stints, order, pits, laps, positions] = await Promise.all([
    sf1("stints"), orderedDrivers(), sf1("pit").catch(() => []),
    isRace(s) ? sf1("laps") : [], isRace(s) ? sf1("position") : [],
  ]);
  if (token !== state.renderToken) return;
  const parts = [];

  // --- tyre stints
  if (stints.length) {
    const rows = order.filter((n) => stints.some((x) => x.driver_number === n));
    const byCompound = {};
    for (const st of stints) {
      if (!rows.includes(st.driver_number) || st.lap_end == null) continue;
      const c = (st.compound || "UNKNOWN").toUpperCase();
      (byCompound[c] ||= { x: [], y: [], base: [], text: [] });
      const g = byCompound[c];
      g.y.push(drv(st.driver_number).acr);
      g.base.push(st.lap_start - 1);
      g.x.push(st.lap_end - st.lap_start + 1);
      g.text.push(`${c[0]}${st.tyre_age_at_start ? " (used)" : ""} · laps ${st.lap_start}–${st.lap_end}`);
    }
    const traces = Object.entries(byCompound).map(([c, g]) => ({
      type: "bar", orientation: "h", x: g.x, y: g.y, base: g.base, name: c, text: g.text, textposition: "none",
      marker: { color: COMPOUND[c] || "#888", line: { color: css("--bg"), width: 1.5 } }, hovertemplate: "%{y} %{text}<extra></extra>",
    }));
    const chart = el("div", { class: "chart", style: `min-height:${Math.max(260, rows.length * 22 + 60)}px` });
    const legend = el("div", { class: "chips" }, Object.keys(byCompound).map((c) => el("span", { class: "chip", style: `--c:${COMPOUND[c] || "#888"}` }, el("i"), c[0] + c.slice(1).toLowerCase())));
    parts.push(el("h2", { class: "section" }, "Tyre strategy"), legend, el("div", { class: "card" }, chart));
    parts.push(() => plot(chart, traces, baseLayout({
      barmode: "overlay", hovermode: "closest", margin: { l: 44, r: 12, t: 6, b: 34 },
      xaxis: { title: { text: "Lap" } }, yaxis: { autorange: "reversed", categoryorder: "array", categoryarray: rows.map((n) => drv(n).acr), tickfont: { family: css("--mono"), size: 11, color: css("--muted") } },
    })));
  }

  // --- position by lap (race only)
  if (isRace(s) && laps.length && positions.length) {
    const byDriver = new Map();
    for (const p of positions) (byDriver.get(p.driver_number) || byDriver.set(p.driver_number, []).get(p.driver_number)).push(p);
    for (const arr of byDriver.values()) arr.sort((a, b) => t(a.date) - t(b.date));
    const posAt = (n, ts) => {
      const arr = byDriver.get(n) || [];
      let pos = null;
      for (const p of arr) { if (t(p.date) <= ts) pos = p.position; else break; }
      return pos;
    };
    const seenTeam = new Set();
    const traces = [];
    const ends = [];
    for (const n of order) {
      const mine = laps.filter((l) => l.driver_number === n && l.date_start && l.lap_duration).sort((a, b) => a.lap_number - b.lap_number);
      if (!mine.length) continue;
      const d = drv(n);
      const x = [0], y = [posAt(n, t(mine[0].date_start))];
      for (const l of mine) { x.push(l.lap_number); y.push(posAt(n, t(l.date_start) + l.lap_duration * 1000)); }
      traces.push({ x, y, type: "scatter", mode: "lines", line: { color: d.color, width: 2, dash: seenTeam.has(d.team) ? "dot" : "solid", shape: "hv" }, name: d.acr, hovertemplate: `${d.acr} P%{y}<extra></extra>` });
      seenTeam.add(d.team);
      ends.push({ x: x.at(-1), y: y.at(-1), text: d.acr, color: d.color });
    }
    const chart = el("div", { class: "chart", style: "min-height:460px" });
    parts.push(el("h2", { class: "section" }, "Position by lap"), el("p", { class: "sub" }, "Lap 0 is the grid. Team-mates share a colour; the second one is dotted."), el("div", { class: "card" }, chart));
    parts.push(() => plot(chart, traces, baseLayout({
      hovermode: "closest", margin: { l: 30, r: 40, t: 6, b: 34 },
      xaxis: { title: { text: "Lap" } }, yaxis: { autorange: "reversed", dtick: 1, tickfont: { size: 10, color: css("--muted") } },
      annotations: ends.map((e) => ({ x: e.x, y: e.y, text: e.text, xanchor: "left", showarrow: false, xshift: 4, font: { size: 9, color: e.color, family: css("--mono") } })),
    })));
  }

  // --- pit stops
  if (pits.length) {
    const sorted = [...pits].sort((a, b) => t(a.date) - t(b.date));
    const fastest = Math.min(...sorted.map((p) => p.stop_duration).filter(Boolean));
    const table = el("table", {},
      el("thead", {}, el("tr", {}, ["Lap", "Driver", "Stop", "Pit lane"].map((h, i) => el("th", { class: i !== 1 ? "num" : null }, h)))),
      el("tbody", {}, sorted.map((p) => el("tr", {},
        el("td", { class: "num mono" }, p.lap_number), el("td", {}, driverCell(p.driver_number)),
        el("td", { class: `num mono${p.stop_duration === fastest ? " fastest" : ""}` }, p.stop_duration ? `${p.stop_duration.toFixed(1)}s` : "–"),
        el("td", { class: "num mono" }, (p.lane_duration ?? p.pit_duration) ? `${(p.lane_duration ?? p.pit_duration).toFixed(1)}s` : "–")))));
    parts.push(el("h2", { class: "section" }, `Pit stops · ${pits.length}`), el("div", { class: "card flush" }, el("div", { class: "table-wrap" }, table)));
  }

  if (!parts.length) { view.replaceChildren(emptyBox("No tyre or pit data for this session.")); return; }
  view.replaceChildren(...parts.filter((p) => p instanceof Node));
  parts.filter((p) => typeof p === "function").forEach((fn) => fn());
}

/* ------------------------------------------------------------------ tab: race info */

async function renderInfo(token) {
  const [weather, rc] = await Promise.all([sf1("weather"), sf1("race_control")]);
  if (token !== state.renderToken) return;
  const ui = state.ui.info ||= { filter: "all" };
  const parts = [];

  if (weather.length) {
    const w = [...weather].sort((a, b) => t(a.date) - t(b.date));
    const stat = (k) => { const v = w.map((x) => x[k]).filter((x) => x != null); return { min: Math.min(...v), max: Math.max(...v), last: v.at(-1) }; };
    const air = stat("air_temperature"), track = stat("track_temperature"), hum = stat("humidity"), wind = stat("wind_speed");
    const rained = w.some((x) => x.rainfall);
    parts.push(el("div", { class: "tiles" },
      el("div", { class: "tile" }, el("div", { class: "k" }, "Track"), el("div", { class: "v" }, `${track.last.toFixed(1)}°C`), el("div", { class: "s" }, `${track.min.toFixed(1)}–${track.max.toFixed(1)}°C`)),
      el("div", { class: "tile" }, el("div", { class: "k" }, "Air"), el("div", { class: "v" }, `${air.last.toFixed(1)}°C`), el("div", { class: "s" }, `${air.min.toFixed(1)}–${air.max.toFixed(1)}°C`)),
      el("div", { class: "tile" }, el("div", { class: "k" }, "Humidity"), el("div", { class: "v" }, `${Math.round(hum.last)}%`), el("div", { class: "s" }, `Wind ${wind.last.toFixed(1)} m/s`)),
      el("div", { class: "tile" }, el("div", { class: "k" }, "Rain"), el("div", { class: "v" }, rained ? "Yes" : "No"), el("div", { class: "s" }, rained ? "Rain during the session" : "Dry all session"))));
    const chart = el("div", { class: "chart" });
    const t0 = t(w[0].date);
    const mins = w.map((x) => (t(x.date) - t0) / 60000);
    parts.push(el("div", { class: "card" }, chart));
    parts.push(() => plot(chart, [
      { x: mins, y: w.map((x) => x.track_temperature), type: "scatter", mode: "lines", name: "Track", line: { color: css("--accent"), width: 2 }, hovertemplate: "Track %{y:.1f}°C" },
      { x: mins, y: w.map((x) => x.air_temperature), type: "scatter", mode: "lines", name: "Air", line: { color: "#3b8fd9", width: 2 }, hovertemplate: "Air %{y:.1f}°C" },
      ...(rained ? [{ x: mins.filter((_, i) => w[i].rainfall), y: w.filter((x) => x.rainfall).map((x) => x.air_temperature), type: "scatter", mode: "markers", name: "Rain", marker: { color: "#2a7de1", symbol: "triangle-down", size: 8 }, hovertemplate: "Rain" }] : []),
    ], baseLayout({ showlegend: true, legend: { orientation: "h", y: 1.12, x: 0, font: { color: css("--muted") } }, xaxis: { title: { text: "Minutes into session" } }, yaxis: { title: { text: "°C" } } })));
  }

  if (rc.length) {
    const filters = {
      all: () => true,
      flags: (m) => m.flag || /SafetyCar/i.test(m.category) || /SAFETY CAR|VSC/i.test(m.message),
      stewards: (m) => /INVESTIGAT|PENALT|STEWARD|NOTED|REPRIMAND|DELETED/i.test(m.message),
    };
    const list = el("ul", { class: "feed" });
    const draw = () => {
      const items = [...rc].sort((a, b) => t(b.date) - t(a.date)).filter(filters[ui.filter]);
      list.replaceChildren(...(items.length ? items.map((m) => el("li", {},
        el("span", { class: "lap" }, m.lap_number ? `L${m.lap_number}` : new Date(m.date).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })),
        el("span", {}, m.flag ? el("span", { class: `flag ${String(m.flag).replace(/\s+/g, "-")}`, title: m.flag }) : null, m.message))) : [el("li", {}, el("span"), el("span", { class: "note" }, "Nothing in this filter."))]));
    };
    const filterSeg = seg([["all", "All"], ["flags", "Flags & SC"], ["stewards", "Stewards"]], ui.filter, (v) => {
      ui.filter = v;
      filterSeg.querySelectorAll("button").forEach((b, i) => b.setAttribute("aria-pressed", String(["all", "flags", "stewards"][i] === v)));
      draw();
    });
    draw();
    parts.push(el("h2", { class: "section" }, "Race control"), filterSeg, el("div", { class: "card flush" }, list));
  }

  if (!parts.length) { view.replaceChildren(emptyBox("No weather or race control messages for this session yet.")); return; }
  view.replaceChildren(...parts.filter((p) => p instanceof Node));
  parts.filter((p) => typeof p === "function").forEach((fn) => fn());
}

/* ------------------------------------------------------------------ tab: standings */

const TEAM_COLOR_FALLBACK = "#888888";
async function teamColors(year) {
  // map Jolpica constructor names -> OpenF1 team colours from the season's latest finished race
  const { sessions } = await loadYear(year);
  const last = [...sessions].reverse().find((s) => s.session_type === "Race" && sessionDone(s));
  if (!last) return { byDriver: new Map(), byTeam: new Map() };
  const ds = await f1("drivers", { session_key: last.session_key }, { immutable: true });
  const byDriver = new Map(), byTeam = new Map();
  for (const d of ds) {
    if (!d.team_colour) continue;
    byDriver.set((d.last_name || "").toLowerCase(), `#${d.team_colour}`);
    byTeam.set((d.team_name || "").toLowerCase(), `#${d.team_colour}`);
  }
  return { byDriver, byTeam };
}
function teamColorFor(colors, name) {
  const n = (name || "").toLowerCase();
  for (const [k, v] of colors.byTeam) if (k && (k.includes(n) || n.includes(k) || k.split(" ")[0] === n.split(" ")[0])) return v;
  return TEAM_COLOR_FALLBACK;
}

async function renderStandings(token) {
  const year = state.year;
  const ui = state.ui.standings ||= { kind: "drivers" };
  const old = year < new Date().getFullYear();
  const [dRes, cRes, colors] = await Promise.all([
    getJSON(`${JOLPICA}/${year}/driverstandings.json?limit=100`, { immutable: old, throttle: false }),
    getJSON(`${JOLPICA}/${year}/constructorstandings.json?limit=100`, { immutable: old, throttle: false }),
    teamColors(year).catch(() => ({ byDriver: new Map(), byTeam: new Map() })),
  ]);
  if (token !== state.renderToken) return;
  const dList = dRes?.MRData?.StandingsTable?.StandingsLists?.[0];
  const cList = cRes?.MRData?.StandingsTable?.StandingsLists?.[0];
  if (!dList) { view.replaceChildren(emptyBox(`No ${year} standings yet.`)); return; }

  const kindSeg = seg([["drivers", "Drivers"], ["constructors", "Constructors"]], ui.kind, (v) => { ui.kind = v; render(); });
  const sub = el("p", { class: "sub" }, `${year} · after round ${dList.round}`);
  let rows, names, pts, cols;
  if (ui.kind === "drivers") {
    rows = dList.DriverStandings;
    names = rows.map((r) => r.Driver.code || r.Driver.familyName);
    pts = rows.map((r) => +r.points);
    cols = rows.map((r) => colors.byDriver.get(r.Driver.familyName.toLowerCase()) || teamColorFor(colors, r.Constructors?.at(-1)?.name));
  } else {
    rows = cList?.ConstructorStandings || [];
    names = rows.map((r) => r.Constructor.name);
    pts = rows.map((r) => +r.points);
    cols = rows.map((r) => teamColorFor(colors, r.Constructor.name));
  }
  const leader = pts[0] || 0;
  const table = el("table", {},
    el("thead", {}, el("tr", {}, ["", ui.kind === "drivers" ? "Driver" : "Team", "Pts", "Gap", "Wins"].map((h, i) => el("th", { class: i > 1 ? "num" : null }, h)))),
    el("tbody", {}, rows.map((r, i) => el("tr", {},
      el("td", { class: "pos" }, r.position ?? r.positionText),
      el("td", {}, ui.kind === "drivers"
        ? el("div", { class: "drv", style: `--c:${cols[i]}` }, el("span", { class: "bar" }), el("span", {}, el("b", {}, r.Driver.code || ""), " ", r.Driver.familyName, el("small", {}, r.Constructors?.at(-1)?.name || "")))
        : el("div", { class: "drv", style: `--c:${cols[i]}` }, el("span", { class: "bar" }), el("span", {}, r.Constructor.name))),
      el("td", { class: "num mono" }, r.points),
      el("td", { class: "num mono" }, i ? `−${leader - pts[i]}` : ""),
      el("td", { class: "num" }, r.wins)))));

  const chart = el("div", { class: "chart", style: `min-height:${Math.max(240, Math.min(rows.length, 12) * 24 + 50)}px` });
  view.replaceChildren(kindSeg, sub, el("div", { class: "card" }, chart), el("div", { class: "card flush" }, el("div", { class: "table-wrap" }, table)),
    el("p", { class: "note" }, "Standings from the Jolpica F1 database (the Ergast archive's successor)."));
  const top = Math.min(rows.length, 12);
  plot(chart, [{
    type: "bar", orientation: "h", x: pts.slice(0, top), y: names.slice(0, top), marker: { color: cols.slice(0, top) },
    text: pts.slice(0, top).map(String), textposition: "outside", cliponaxis: false, textfont: { color: css("--muted"), size: 11 }, hovertemplate: "%{y}: %{x} pts<extra></extra>",
  }], baseLayout({ hovermode: "closest", margin: { l: 8, r: 36, t: 6, b: 24 }, yaxis: { autorange: "reversed", tickfont: { size: 11, color: css("--fg") } }, xaxis: { showgrid: true } }));
}

/* ------------------------------------------------------------------ router */

const RENDERERS = { results: renderResults, pace: renderPace, telemetry: renderTelemetry, strategy: renderStrategy, info: renderInfo, standings: renderStandings };

async function render() {
  const token = ++state.renderToken;
  document.querySelectorAll(".tabbar a").forEach((a) => (a.dataset.tab === state.tab ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current")));
  if (!state.session) return;
  if (!view.querySelector(".chart, table")) view.replaceChildren(loading());
  try {
    await RENDERERS[state.tab](token);
  } catch (e) {
    if (token === state.renderToken) view.replaceChildren(errorBox(e, () => render()));
    console.error(e);
  }
}

function onHash() {
  const h = location.hash.slice(1);
  state.tab = TABS.includes(h) ? h : "results";
  store("tab", state.tab);
  view.replaceChildren(loading());
  render();
  window.scrollTo(0, 0);
}
window.addEventListener("hashchange", onHash);
window.matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => render());

async function boot() {
  if (!location.hash) {
    const savedTab = store("tab");
    if (TABS.includes(savedTab)) history.replaceState(null, "", `#${savedTab}`);
  }
  state.tab = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : "results";
  render();
  view.replaceChildren(loading("Loading the calendar…"));
  try {
    const saved = store("session");
    const year = new Date().getFullYear();
    let pick = null;
    if (saved) {
      const { sessions } = await loadYear(saved.year);
      pick = sessions.find((s) => s.session_key === saved.key);
    }
    if (!pick) {
      // the latest session that has finished (look back a season in January)
      for (const y of [year, year - 1]) {
        const { sessions } = await loadYear(y);
        pick = [...sessions].reverse().find((s) => t(s.date_end) + 30 * 60e3 < now());
        if (pick) break;
      }
    }
    if (!pick) throw new Error("Couldn't find a finished session.");
    await selectSession(pick);
  } catch (e) {
    view.replaceChildren(errorBox(e, boot));
  }
}

if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
boot();
