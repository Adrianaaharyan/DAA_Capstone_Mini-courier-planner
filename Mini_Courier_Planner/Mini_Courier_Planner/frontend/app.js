/* Mini-Courier Planner — browser UI.
   All algorithm work happens in Python (web_app.py → algorithms/*.py);
   this file only collects input, calls the API and draws the results. */

const SVG_NS = "http://www.w3.org/2000/svg";
const MAP_W = 800, MAP_H = 600;

const state = {
  parcels: [],
  capacity: 0,
  graph: {},
  depot: "Depot",
  positions: {},
  pickedTarget: null,
  lastPlan: null,
  perfRows: [],
};

/* ---------------------------------------------------------------- utilities */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "html") node.innerHTML = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) node.append(c);
  return node;
}

function svg(tag, attrs = {}, parent) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (parent) parent.append(node);
  return node;
}

const fmtMs = (ms) => (ms < 0.01 ? `${(ms * 1000).toFixed(1)} µs` : ms < 1 ? `${(ms * 1000).toFixed(0)} µs` : `${ms.toFixed(2)} ms`);
const fmtSec = (s) => fmtMs(s * 1000);

function showAlert(message, kind = "error") {
  const box = $("#alert");
  box.textContent = message;
  box.className = `alert ${kind}`;
  box.hidden = false;
  clearTimeout(showAlert.t);
  if (kind === "ok") showAlert.t = setTimeout(() => (box.hidden = true), 3500);
}
const clearAlert = () => ($("#alert").hidden = true);

async function api(path, body) {
  const options = body === undefined
    ? {}
    : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  let res;
  try {
    res = await fetch(path, options);
  } catch {
    throw new Error("Can't reach the planner server. Start it with `py web_app.py` and reload this page.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);
  return data;
}

async function withBusy(button, fn) {
  button.classList.add("busy");
  button.disabled = true;
  try {
    clearAlert();
    await fn();
  } catch (err) {
    showAlert(err.message);
  } finally {
    button.classList.remove("busy");
    button.disabled = false;
  }
}

const payload = () => ({ parcels: state.parcels, capacity: state.capacity, graph: state.graph, depot: state.depot });

function priorityBars(n) {
  const wrap = el("span", { class: "prio", "aria-label": `Priority ${n} of 5`, title: `Priority ${n}` });
  for (let i = 1; i <= 5; i++) wrap.append(el("i", { class: i <= n ? "on" : "" }));
  return wrap;
}

/* ---------------------------------------------------------------- navigation */

function showView(name) {
  $$(".pipeline button").forEach((b) => b.classList.toggle("active", b.dataset.view === name));
  $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${name}`));
  clearAlert();
  if (name === "network") runDijkstra();
  if (name === "route" && !state.lastPlan) drawMap($("#routeMap"), { parcelNodes: parcelNodes() });
  if (name === "perf" && !state.perfRows.length) loadPerformance();
  if (location.hash !== `#${name}`) history.replaceState(null, "", `#${name}`);
}

/* ---------------------------------------------------------------- graph layout */

/* Deterministic force-directed layout (the data has no coordinates).
   Springs pull edges toward a length proportional to their km, nodes repel. */
function layoutGraph(graph, depot) {
  const nodes = Object.keys(graph);
  const n = nodes.length;
  const pos = {};
  nodes.forEach((node, i) => {
    const a = (2 * Math.PI * i) / n;
    pos[node] = { x: Math.cos(a) * 200, y: Math.sin(a) * 150 };
  });
  const edges = [];
  for (const a of nodes) for (const [b, w] of Object.entries(graph[a])) if (a < b && graph[b]) edges.push([a, b, w]);
  const weights = edges.map((e) => e[2]);
  const minW = Math.min(...weights, 1), maxW = Math.max(...weights, 1);

  for (let iter = 0; iter < 600; iter++) {
    const cool = 1 - iter / 600;
    const force = Object.fromEntries(nodes.map((k) => [k, { x: 0, y: 0 }]));
    for (let i = 0; i < n; i++)
      for (let j = i + 1; j < n; j++) {
        const A = pos[nodes[i]], B = pos[nodes[j]];
        let dx = A.x - B.x, dy = A.y - B.y;
        const d2 = Math.max(dx * dx + dy * dy, 1);
        const f = 28000 / d2;
        const d = Math.sqrt(d2);
        dx /= d; dy /= d;
        force[nodes[i]].x += dx * f; force[nodes[i]].y += dy * f;
        force[nodes[j]].x -= dx * f; force[nodes[j]].y -= dy * f;
      }
    for (const [a, b, w] of edges) {
      const target = 90 + ((w - minW) / (maxW - minW || 1)) * 90;
      const A = pos[a], B = pos[b];
      const dx = B.x - A.x, dy = B.y - A.y;
      const d = Math.max(Math.hypot(dx, dy), 0.01);
      const f = (d - target) * 0.08;
      force[a].x += (dx / d) * f; force[a].y += (dy / d) * f;
      force[b].x -= (dx / d) * f; force[b].y -= (dy / d) * f;
    }
    for (const k of nodes) {
      pos[k].x += Math.max(-20, Math.min(20, force[k].x)) * cool;
      pos[k].y += Math.max(-20, Math.min(20, force[k].y)) * cool;
    }
  }
  // Put the depot on the left so the route reads left-to-right.
  if (pos[depot]) {
    const cx = nodes.reduce((s, k) => s + pos[k].x, 0) / n;
    const cy = nodes.reduce((s, k) => s + pos[k].y, 0) / n;
    const angle = Math.PI - Math.atan2(pos[depot].y - cy, pos[depot].x - cx);
    const cos = Math.cos(angle), sin = Math.sin(angle);
    for (const k of nodes) {
      const x = pos[k].x - cx, y = pos[k].y - cy;
      pos[k] = { x: x * cos - y * sin, y: x * sin + y * cos };
    }
  }
  // Fit into the map box with padding.
  const xs = nodes.map((k) => pos[k].x), ys = nodes.map((k) => pos[k].y);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  // Schematic map: stretch to fill the box, but keep the stretch modest.
  const pad = 64;
  let sx = (MAP_W - 2 * pad) / (maxX - minX || 1), sy = (MAP_H - 2 * pad) / (maxY - minY || 1);
  sx = Math.min(sx, sy * 1.5); sy = Math.min(sy, sx * 1.5);
  const offX = (MAP_W - (maxX - minX) * sx) / 2, offY = (MAP_H - (maxY - minY) * sy) / 2;
  for (const k of nodes) pos[k] = { x: (pos[k].x - minX) * sx + offX, y: (pos[k].y - minY) * sy + offY };
  return pos;
}

const parcelNodes = () => new Set(state.parcels.map((p) => p.destination));

/* ---------------------------------------------------------------- map drawing */

function drawMap(target, opts = {}) {
  const { tree = [], highlight = [], routePath = null, parcelNodes: pn = new Set(), distances = null, picked = null, onNodeClick = null, sequence = {} } = opts;
  target.innerHTML = "";
  target.setAttribute("viewBox", `0 0 ${MAP_W} ${MAP_H}`);
  const P = state.positions;
  const g = svg("g", {}, target);

  const edgeKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const drawn = new Set();
  const edgeLayer = svg("g", {}, g), overlay = svg("g", {}, g), labelLayer = svg("g", {}, g), nodeLayer = svg("g", {}, g);

  for (const [a, nbrs] of Object.entries(state.graph))
    for (const [b, w] of Object.entries(nbrs)) {
      const k = edgeKey(a, b);
      if (drawn.has(k) || !P[a] || !P[b]) continue;
      drawn.add(k);
      svg("line", { class: "edge", x1: P[a].x, y1: P[a].y, x2: P[b].x, y2: P[b].y }, edgeLayer);
      const mx = (P[a].x + P[b].x) / 2, my = (P[a].y + P[b].y) / 2;
      const lbl = svg("g", { class: "edge-label", transform: `translate(${mx},${my})` }, labelLayer);
      const text = `${w} km`;
      svg("rect", { x: -text.length * 4.4 - 7, y: -13, width: text.length * 8.8 + 14, height: 26, rx: 13 }, lbl);
      const t = svg("text", { "text-anchor": "middle", "dominant-baseline": "central" }, lbl);
      t.textContent = text;
    }

  for (const [a, b] of tree) if (P[a] && P[b]) svg("line", { class: "tree", x1: P[a].x, y1: P[a].y, x2: P[b].x, y2: P[b].y }, overlay);
  for (let i = 0; i < highlight.length - 1; i++) {
    const a = P[highlight[i]], b = P[highlight[i + 1]];
    svg("line", { class: "hl", x1: a.x, y1: a.y, x2: b.x, y2: b.y }, overlay);
  }

  let routeEl = null;
  if (routePath && routePath.length > 1) {
    const d = routePath.map((n, i) => `${i ? "L" : "M"}${P[n].x},${P[n].y}`).join(" ");
    svg("path", { class: "route-casing", d }, overlay);
    routeEl = svg("path", { class: "route", d }, overlay);
    // Direction arrows at the middle of each segment.
    for (let i = 0; i < routePath.length - 1; i++) {
      const a = P[routePath[i]], b = P[routePath[i + 1]];
      const mx = a.x + (b.x - a.x) * 0.38, my = a.y + (b.y - a.y) * 0.38;
      const ang = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
      svg("path", { class: "route-arrow", d: "M-6,-5 L6,0 L-6,5 Z", transform: `translate(${mx},${my}) rotate(${ang})` }, overlay);
    }
  }

  for (const [name, p] of Object.entries(P)) {
    const isDepot = name === state.depot;
    const cls = ["node", isDepot && "is-depot", pn.has(name) && !isDepot && "has-parcel", picked === name && "picked", onNodeClick && "clickable"].filter(Boolean).join(" ");
    const node = svg("g", { class: cls, transform: `translate(${p.x},${p.y})` }, nodeLayer);
    if (isDepot) svg("rect", { x: -40, y: -24, width: 80, height: 48, rx: 6 }, node);
    else svg("circle", { r: 27 }, node);
    const label = svg("text", { class: "name" }, node);
    label.textContent = name;
    if (distances && distances[name] != null) {
      const dt = svg("text", { class: "dist", y: isDepot ? 46 : 48 }, node);
      dt.textContent = `${distances[name]} km`;
    }
    if (sequence[name]) {
      svg("circle", { class: "seq-badge", r: 13, cx: 25, cy: -25 }, node);
      const s = svg("text", { class: "seq", x: 25, y: -25 }, node);
      s.textContent = sequence[name];
    }
    if (onNodeClick) {
      node.setAttribute("tabindex", "0");
      node.setAttribute("role", "button");
      node.setAttribute("aria-label", `Show path to ${name}`);
      node.addEventListener("click", () => onNodeClick(name));
      node.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onNodeClick(name)));
    }
  }
  return { routeEl, g };
}

/* ---------------------------------------------------------------- 1. parcels */

function renderTopbar() {
  const total = state.parcels.reduce((s, p) => s + (Number(p.weight) || 0), 0);
  $("#topbarStats").replaceChildren(
    el("div", {}, el("b", {}, String(state.parcels.length)), el("span", {}, "parcels")),
    el("div", {}, el("b", {}, `${total} kg`), el("span", {}, "total weight")),
    el("div", {}, el("b", {}, `${state.capacity} kg`), el("span", {}, "van capacity")),
    el("div", {}, el("b", {}, String(Object.keys(state.graph).length)), el("span", {}, "stops on the map")),
  );
}

function validateCell(field, value) {
  if (field === "id") return value.trim() !== "";
  if (field === "destination") return value in state.graph;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return false;
  if (field === "priority") return n >= 1 && n <= 5;
  return true;
}

function renderParcelTable() {
  const tbody = $("#parcelTable tbody");
  tbody.innerHTML = "";
  const stops = Object.keys(state.graph).filter((n) => n !== state.depot);
  state.parcels.forEach((p, idx) => {
    const input = (field, type = "number") => {
      const inp = el("input", { type, value: p[field], "aria-label": `${field} of ${p.id}` });
      if (type === "number") { inp.min = field === "priority" ? 1 : 0; if (field === "priority") inp.max = 5; inp.step = 1; }
      inp.addEventListener("input", () => {
        const ok = validateCell(field, inp.value);
        inp.classList.toggle("invalid", !ok);
        p[field] = type === "number" ? (inp.value === "" ? "" : Number(inp.value)) : inp.value;
        invalidate();
      });
      return inp;
    };
    const select = el("select", { "aria-label": `destination of ${p.id}` }, stops.map((s) => el("option", { value: s }, s)));
    select.value = p.destination;
    select.addEventListener("change", () => { p.destination = select.value; invalidate(); });
    tbody.append(
      el("tr", {},
        el("td", {}, input("id", "text")),
        el("td", {}, input("weight")),
        el("td", {}, input("priority")),
        el("td", {}, input("deadline")),
        el("td", {}, input("value")),
        el("td", {}, select),
        el("td", {}, el("button", { class: "icon-btn", title: `Remove ${p.id}`, "aria-label": `Remove ${p.id}`, onclick: () => { state.parcels.splice(idx, 1); renderParcelTable(); invalidate(); } }, "×")),
      ),
    );
  });
  renderTopbar();
}

function invalidate() {
  state.lastPlan = null;
  $("#playRoute").disabled = true;
  renderTopbar();
}

function nextParcelId() {
  const nums = state.parcels.map((p) => parseInt(String(p.id).replace(/\D/g, ""), 10)).filter(Number.isFinite);
  return `P${(nums.length ? Math.max(...nums) : 100) + 1}`;
}

function checkParcels() {
  const ids = new Set();
  for (const p of state.parcels) {
    for (const f of ["id", "weight", "priority", "deadline", "value", "destination"])
      if (!validateCell(f, String(p[f]))) throw new Error(`Parcel ${p.id || "(no ID)"}: "${f}" is not valid. Weights, deadlines and values must be whole numbers ≥ 0 and priority 1–5.`);
    if (ids.has(p.id)) throw new Error(`Two parcels share the ID ${p.id}. Give each parcel a unique ID.`);
    ids.add(p.id);
  }
  if (!Number.isInteger(state.capacity) || state.capacity < 0) throw new Error("Van capacity must be a whole number of kg (0 or more).");
}

async function loadData() {
  const data = await api("/api/data");
  Object.assign(state, data);
  state.positions = layoutGraph(state.graph, state.depot);
  $("#capacityInput").value = state.capacity;
  const src = $("#sourceSelect");
  src.replaceChildren(...Object.keys(state.graph).map((n) => el("option", { value: n }, n)));
  src.value = state.depot;
  renderParcelTable();
  invalidate();
}

/* ---------------------------------------------------------------- 2. sorting */

async function runSort() {
  checkParcels();
  const algorithm = $("input[name=sortAlg]:checked").value;
  const sort_by = $("input[name=sortBy]:checked").value;
  const res = await api("/api/sort", { ...payload(), algorithm, sort_by });
  const other = await api("/api/sort", { ...payload(), algorithm: algorithm === "insertion" ? "bubble" : "insertion", sort_by });
  const names = { insertion: "Insertion sort", bubble: "Bubble sort" };
  const box = $("#sortResult");
  box.replaceChildren(
    el("p", { class: "meta" },
      el("span", {}, el("b", {}, names[algorithm]), ` took ${fmtMs(res.elapsed_ms)}`),
      el("span", {}, `${names[other.algorithm]} took ${fmtMs(other.elapsed_ms)} on the same input`),
      el("span", {}, `Ordered by ${sort_by === "priority" ? "highest priority, then earliest deadline" : "earliest deadline, then highest priority"}`),
    ),
    el("ol", { class: "sorted-list" },
      res.sorted.map((p, i) =>
        el("li", { class: "parcel-slip slip-change", style: `animation-delay:${i * 40}ms` },
          el("span", { class: "rank" }, String(i + 1)),
          el("span", { class: "pid" }, p.id),
          el("span", {}, el("small", {}, "Priority"), priorityBars(p.priority)),
          el("span", {}, el("small", {}, "Deadline"), `${p.deadline}:00`),
          el("span", { class: "extra" }, el("small", {}, "Weight · value"), `${p.weight} kg · ${p.value}`),
          el("span", { class: "extra" }, el("small", {}, "To"), p.destination),
        ),
      ),
    ),
  );
}

/* ---------------------------------------------------------------- 3. knapsack */

async function runPack() {
  checkParcels();
  const res = await api("/api/knapsack", payload());
  const box = $("#packResult");
  const selectedIds = new Set(res.selected.map((p) => p.id));
  const cap = res.capacity || 1;

  const van = el("div", { class: "van", role: "img", "aria-label": `Van loaded with ${res.total_weight} of ${res.capacity} kg` },
    res.selected.map((p) => el("div", { class: "van-seg", style: `flex:0 0 ${(p.weight / cap) * 100}%`, title: `${p.id}: ${p.weight} kg, value ${p.value}` }, el("b", {}, p.id), el("span", {}, `${p.weight} kg`))));

  const left = state.parcels.filter((p) => !selectedIds.has(p.id));
  const listItem = (p, inVan) => el("li", {}, el("span", {}, el("span", { class: `tag ${inVan ? "tag-in" : "tag-out"}` }, p.id), ` → ${p.destination}`), el("span", {}, `${p.weight} kg · value ${p.value}`));

  // DP table with the traceback path highlighted.
  const traceMap = new Map(res.trace.map((t) => [`${t.row},${t.col}`, t.taken]));
  const dp = res.dp;
  const head = el("tr", {}, el("th", {}, "Parcel \\ capacity"), dp[0].map((_, c) => el("th", {}, String(c))));
  const rows = dp.map((row, i) =>
    el("tr", {},
      el("th", {}, i === 0 ? "none" : `${state.parcels[i - 1].id} (${state.parcels[i - 1].weight} kg, ${state.parcels[i - 1].value})`),
      row.map((v, c) => {
        const key = `${i},${c}`;
        const cls = [traceMap.has(key) && "trace", traceMap.get(key) && "take", v === 0 && !traceMap.has(key) && "zero"].filter(Boolean).join(" ");
        return el("td", { class: cls }, String(v));
      }),
    ),
  );

  box.replaceChildren(
    el("p", { class: "meta" },
      el("span", {}, el("b", {}, `${res.total_weight} / ${res.capacity} kg`), " loaded"),
      el("span", {}, el("b", {}, String(res.total_value)), " total value"),
      el("span", {}, el("b", {}, `${res.capacity - res.total_weight} kg`), " spare"),
      el("span", {}, `Solved in ${fmtMs(res.elapsed_ms)}`),
    ),
    van,
    el("div", { class: "van-scale" }, el("span", {}, "0 kg"), el("span", {}, `${res.capacity} kg`)),
    el("div", { class: "two-col" },
      el("div", { class: "panel" }, el("h4", {}, `In the van (${res.selected.length})`), res.selected.length ? el("ul", {}, res.selected.map((p) => listItem(p, true))) : el("p", {}, "Nothing fits. Raise the capacity or lighten a parcel.")),
      el("div", { class: "panel" }, el("h4", {}, `Left at the depot (${left.length})`), left.length ? el("ul", {}, left.map((p) => listItem(p, false))) : el("p", {}, "Every parcel fits."))),
    el("h3", { class: "sub" }, "Dynamic programming table"),
    el("p", { class: "meta" }, el("span", {}, "Cell [i][w] is the best value using the first i parcels with w kg of space. Reading back from the bottom-right cell shows which parcels were taken.")),
    el("div", { class: "dp-wrap" }, el("table", { class: "dp" }, el("thead", {}, head), el("tbody", {}, rows))),
    el("div", { class: "dp-key" },
      el("span", {}, el("i", { style: "background:var(--tape);box-shadow:inset 0 0 0 2px var(--ink)" }), "Parcel taken here"),
      el("span", {}, el("i", { style: "background:var(--path-soft);box-shadow:inset 0 0 0 2px var(--path)" }), "Parcel skipped (value came from the row above)")),
  );
}

/* ---------------------------------------------------------------- 4. dijkstra */

let dijkstraCache = null;

async function runDijkstra() {
  try {
    const source = $("#sourceSelect").value || state.depot;
    const res = await api("/api/dijkstra", { graph: state.graph, depot: state.depot, source });
    dijkstraCache = res;
    if (!state.pickedTarget || state.pickedTarget === source || !res.paths[state.pickedTarget]?.length) {
      state.pickedTarget = Object.keys(res.distances).filter((n) => n !== source).sort((a, b) => (res.distances[b] ?? -1) - (res.distances[a] ?? -1))[0] || null;
    }
    renderDijkstra();
  } catch (err) {
    showAlert(err.message);
  }
}

function renderDijkstra() {
  const res = dijkstraCache;
  if (!res) return;
  const tree = Object.entries(res.previous).filter(([, p]) => p).map(([n, p]) => [p, n]);
  const path = state.pickedTarget ? res.paths[state.pickedTarget] : [];
  const pick = (name) => { if (name !== res.source) { state.pickedTarget = name; renderDijkstra(); } };
  drawMap($("#networkMap"), { tree, highlight: path, distances: res.distances, picked: state.pickedTarget, onNodeClick: pick, parcelNodes: new Set() });

  const order = Object.keys(res.distances).sort((a, b) => (res.distances[a] ?? Infinity) - (res.distances[b] ?? Infinity));
  $("#dijkstraResult").replaceChildren(
    el("p", { class: "meta" }, el("span", {}, `From `, el("b", {}, res.source), ` · solved in ${fmtMs(res.elapsed_ms)}`)),
    el("div", { class: "table-wrap" },
      el("table", { class: "data-table plain" },
        el("thead", {}, el("tr", {}, el("th", {}, "To"), el("th", {}, "Shortest path"), el("th", { class: "num" }, "Distance"))),
        el("tbody", {}, order.map((n) => {
          const d = res.distances[n];
          const row = el("tr", { class: `${n !== res.source ? "clickable" : ""} ${n === state.pickedTarget ? "picked" : ""}`, onclick: () => pick(n) },
            el("td", {}, el("b", {}, n)),
            el("td", {}, d == null ? "Unreachable" : n === res.source ? "Start" : res.paths[n].join(" → ")),
            el("td", { class: "num" }, d == null ? "—" : `${d} km`));
          return row;
        })))),
  );
}

/* ---------------------------------------------------------------- 5. full plan */

async function runPlan() {
  checkParcels();
  const res = await api("/api/plan", payload());
  state.lastPlan = res;
  renderPlan(-1);
  $("#playRoute").disabled = res.legs.length === 0;
}

function fullRoutePath(plan) {
  const nodes = [];
  plan.legs.forEach((leg, i) => nodes.push(...(i ? leg.path.slice(1) : leg.path)));
  return nodes;
}

function renderPlan(activeLeg) {
  const plan = state.lastPlan;
  const selectedNodes = new Set(plan.selected.map((p) => p.destination));
  const sequence = {};
  plan.route.slice(1, -1).forEach((n, i) => (sequence[n] = i + 1));

  $("#planStats").replaceChildren(
    el("div", {}, el("b", {}, String(plan.selected.length)), el("span", {}, `of ${state.parcels.length} parcels loaded`)),
    el("div", {}, el("b", {}, `${plan.total_weight} kg`), el("span", {}, `of ${plan.capacity} kg capacity`)),
    el("div", {}, el("b", {}, String(plan.total_value)), el("span", {}, "total parcel value")),
    el("div", {}, el("b", {}, `${plan.total_distance} km`), el("span", {}, "round-trip distance")),
  );

  const result = drawMap($("#routeMap"), { routePath: fullRoutePath(plan), parcelNodes: selectedNodes, sequence });
  state.routeDrawing = result;

  if (!plan.legs.length) {
    $("#planResult").replaceChildren(el("p", {}, "No parcels were loaded, so there is nowhere to drive. Raise the van capacity on the Parcels step."));
    return;
  }
  const parcelsAt = (n) => plan.selected.filter((p) => p.destination === n).map((p) => p.id);
  $("#planResult").replaceChildren(
    el("p", { class: "meta" },
      el("span", {}, el("b", {}, plan.route.join(" → "))),
      el("span", {}, `Knapsack ${fmtMs(plan.knapsack_ms)} · Dijkstra ${fmtMs(plan.dijkstra_ms)} · TSP ${fmtMs(plan.tsp_ms)}`)),
    el("ol", { class: "legs", id: "legList" },
      plan.legs.map((leg, i) => {
        const drops = parcelsAt(leg.to);
        return el("li", { class: i < activeLeg ? "done" : i === activeLeg ? "now" : "" },
          el("span", { class: "dot" }, String(i + 1)),
          el("span", {},
            el("div", { class: "leg-title" }, leg.to === state.depot ? `Return to ${leg.to}` : `${leg.from} to ${leg.to}${drops.length ? `, drop ${drops.join(", ")}` : ""}`),
            el("div", { class: "leg-path" }, `Via ${leg.path.join(" → ")}`)),
          el("span", { class: "km" }, `${leg.distance} km`));
      })),
    el("p", { class: "note" }, "Nearest neighbour always drives to the closest unvisited stop. It is fast but approximate, so a shorter round trip can exist."),
  );
}

/* Animate a truck along the route, highlighting each leg as it is driven. */
function playRoute() {
  const plan = state.lastPlan;
  if (!plan || !plan.legs.length) return;
  const btn = $("#playRoute");
  btn.disabled = true;
  renderPlan(0);
  const pathEl = state.routeDrawing.routeEl;
  const total = pathEl.getTotalLength();
  const truck = svg("circle", { class: "truck", r: 13 }, state.routeDrawing.g);

  // Cumulative pixel length at the end of each leg, to know which leg is active.
  const P = state.positions;
  const legEnds = [];
  let acc = 0;
  plan.legs.forEach((leg) => {
    for (let i = 0; i < leg.path.length - 1; i++) acc += Math.hypot(P[leg.path[i + 1]].x - P[leg.path[i]].x, P[leg.path[i + 1]].y - P[leg.path[i]].y);
    legEnds.push(acc);
  });

  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const duration = reduce ? 1 : Math.min(9000, 1400 * plan.legs.length);
  const start = performance.now();
  let current = 0;
  function frame(now) {
    const t = Math.min(1, (now - start) / duration);
    const len = t * total;
    const pt = pathEl.getPointAtLength(len);
    truck.setAttribute("cx", pt.x);
    truck.setAttribute("cy", pt.y);
    const leg = Math.min(legEnds.findIndex((e) => len <= e + 0.5), plan.legs.length - 1);
    if (leg !== current && leg >= 0) {
      current = leg;
      $$("#legList li").forEach((li, i) => (li.className = i < current ? "done" : i === current ? "now" : ""));
    }
    if (t < 1) requestAnimationFrame(frame);
    else {
      $$("#legList li").forEach((li) => (li.className = "done"));
      btn.disabled = false;
    }
  }
  requestAnimationFrame(frame);
}

/* ---------------------------------------------------------------- performance */

const SERIES_COLORS = {
  "Insertion Sort": "var(--path)",
  "Bubble Sort": "#d0482f",
  "0/1 Knapsack DP": "#d29a00",
  "Dijkstra": "#6b55b0",
  "Nearest Neighbor TSP": "var(--ink)",
};

async function loadPerformance() {
  try {
    const res = await api("/api/performance");
    state.perfRows = res.rows;
    drawPerfChart();
  } catch (err) {
    showAlert(err.message);
  }
}

function drawPerfChart() {
  const rows = state.perfRows;
  const chart = $("#perfChart");
  chart.innerHTML = "";
  const W = 900, H = 450, m = { l: 78, r: 24, t: 20, b: 52 };
  chart.setAttribute("viewBox", `0 0 ${W} ${H}`);
  if (!rows.length) {
    const t = svg("text", { x: W / 2, y: H / 2, "text-anchor": "middle", class: "axis-title" }, chart);
    t.textContent = "No benchmark results yet. Select Run benchmarks to measure this machine.";
    $("#perfLegend").innerHTML = "";
    return;
  }
  const log = $("input[name=scale]:checked").value === "log";
  const xs = rows.map((r) => r.input_size), ys = rows.map((r) => r.time_seconds * 1000).filter((v) => v > 0);
  const xMax = Math.max(...xs);
  const yMinRaw = Math.min(...ys), yMaxRaw = Math.max(...ys);
  const yLo = log ? Math.pow(10, Math.floor(Math.log10(yMinRaw))) : 0;
  const yHi = log ? Math.pow(10, Math.ceil(Math.log10(yMaxRaw))) : yMaxRaw * 1.08;
  const X = (v) => m.l + (v / xMax) * (W - m.l - m.r);
  const Y = (v) => {
    const f = log ? (Math.log10(Math.max(v, yLo)) - Math.log10(yLo)) / (Math.log10(yHi) - Math.log10(yLo)) : v / yHi;
    return H - m.b - f * (H - m.t - m.b);
  };

  const grid = svg("g", { class: "grid" }, chart);
  const axis = svg("g", { class: "axis" }, chart);
  const yTicks = [];
  if (log) for (let e = Math.log10(yLo); e <= Math.log10(yHi) + 1e-9; e++) yTicks.push(Math.pow(10, e));
  else for (let i = 0; i <= 5; i++) yTicks.push((yHi / 5) * i);
  for (const v of yTicks) {
    svg("line", { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v) }, grid);
    const t = svg("text", { x: m.l - 10, y: Y(v), "text-anchor": "end", "dominant-baseline": "central" }, axis);
    t.textContent = v >= 1 ? `${+v.toFixed(1)} ms` : `${+(v * 1000).toFixed(1)} µs`;
  }
  const xTicks = [...new Set(xs)].sort((a, b) => a - b).filter((v, i, arr) => i === 0 || X(v) - X(arr[i - 1]) > 30);
  for (const v of xTicks) {
    const t = svg("text", { x: X(v), y: H - m.b + 20, "text-anchor": "middle" }, axis);
    t.textContent = v;
  }
  const xt = svg("text", { class: "axis-title", x: (m.l + W - m.r) / 2, y: H - 8, "text-anchor": "middle" }, chart);
  xt.textContent = "Input size (parcels or graph vertices)";

  const tip = svg("g", { class: "tip", visibility: "hidden" });
  const tipRect = svg("rect", { rx: 4, height: 24 }, tip);
  const tipText = svg("text", { x: 8, y: 16 }, tip);

  const legend = $("#perfLegend");
  legend.innerHTML = "";
  const groups = {};
  rows.forEach((r) => (groups[r.algorithm] ||= []).push(r));
  for (const [alg, pts] of Object.entries(groups)) {
    pts.sort((a, b) => a.input_size - b.input_size);
    const color = SERIES_COLORS[alg] || "var(--muted)";
    const s = svg("g", { class: "series" }, chart);
    svg("path", { d: pts.map((p, i) => `${i ? "L" : "M"}${X(p.input_size)},${Y(p.time_seconds * 1000)}`).join(" "), style: `stroke:${color}` }, s);
    for (const p of pts) {
      const c = svg("circle", { cx: X(p.input_size), cy: Y(p.time_seconds * 1000), r: 5, style: `fill:${color}` }, s);
      const label = `${alg}, n=${p.input_size}: ${fmtSec(p.time_seconds)}`;
      c.addEventListener("mouseenter", () => {
        tipText.textContent = label;
        const w = label.length * 6.6 + 16;
        tipRect.setAttribute("width", w);
        const x = Math.min(X(p.input_size) + 10, W - w - 4), y = Y(p.time_seconds * 1000) - 34;
        tip.setAttribute("transform", `translate(${x},${Math.max(y, 0)})`);
        tip.setAttribute("visibility", "visible");
      });
      c.addEventListener("mouseleave", () => tip.setAttribute("visibility", "hidden"));
    }
    legend.append(el("span", {}, el("i", { class: "lg", style: `background:${color}` }), alg));
  }
  chart.append(tip);
}

async function runBenchmarks() {
  const res = await api("/api/benchmark", {});
  state.perfRows = res.rows;
  drawPerfChart();
  showAlert("Benchmarks finished. Results saved to results/performance_results.csv.", "ok");
}

/* ---------------------------------------------------------------- wiring */

function init() {
  $$(".pipeline button").forEach((b) => b.addEventListener("click", () => showView(b.dataset.view)));
  $("#sortResult").dataset.empty = "Choose an algorithm and order, then select Sort parcels.";
  $("#packResult").dataset.empty = "Select Find best load to choose which parcels go in the van.";
  $("#planResult").dataset.empty = "Select Build plan to load the van and work out the delivery order.";

  $("#capacityInput").addEventListener("input", (e) => {
    state.capacity = e.target.value === "" ? NaN : Number(e.target.value);
    e.target.closest(".unit-input").style.borderColor = Number.isInteger(state.capacity) && state.capacity >= 0 ? "" : "var(--danger)";
    invalidate();
  });
  $("#addParcel").addEventListener("click", () => {
    const stops = Object.keys(state.graph).filter((n) => n !== state.depot);
    state.parcels.push({ id: nextParcelId(), weight: 1, priority: 3, deadline: 18, value: 10, destination: stops[0] });
    renderParcelTable();
    invalidate();
    $("#parcelTable tbody tr:last-child input").focus();
  });
  $("#resetData").addEventListener("click", (e) => withBusy(e.currentTarget, async () => { await loadData(); showAlert("Reloaded parcels from data/parcels.json.", "ok"); }));
  $("#saveData").addEventListener("click", (e) => withBusy(e.currentTarget, async () => {
    checkParcels();
    const r = await api("/api/save", { parcels: state.parcels, capacity: state.capacity });
    showAlert(`Saved ${r.count} parcels to data/parcels.json.`, "ok");
  }));
  $("#runSort").addEventListener("click", (e) => withBusy(e.currentTarget, runSort));
  $("#runPack").addEventListener("click", (e) => withBusy(e.currentTarget, runPack));
  $("#runPlan").addEventListener("click", (e) => withBusy(e.currentTarget, runPlan));
  $("#playRoute").addEventListener("click", playRoute);
  $("#runBench").addEventListener("click", (e) => withBusy(e.currentTarget, runBenchmarks));
  $("#sourceSelect").addEventListener("change", runDijkstra);
  $$("input[name=scale]").forEach((r) => r.addEventListener("change", drawPerfChart));

  loadData()
    .then(() => {
      const start = location.hash.slice(1);
      if (start && $(`#view-${start}`)) showView(start);
    })
    .catch((err) => showAlert(err.message));
}

init();
