// Renderer: spreadsheet-style incentive price list. Clicking a row docks that
// item's live Walmart listing in the right pane. Cells are editable
// (double-click); $ Change and % Change recompute automatically.
const $ = (id) => document.getElementById(id);

// The initial sheet data (SKU, item ID, before price, during-incentive price).
// $ Change and % Change are computed: change = during − before, % = change / before.
const SEED_VERSION = "1";
const SEED = [
  ["T227U",                      "712535618",   127.80, 122.49],
  ["UTSMT220",                   "157381628",   125.80, 120.44],
  ["SM-X133-64GB-GREY",          "17977102065", 133.10, 127.49],
  ["X13364GBSILVER-INTL",        "17981657425", 145.60, 139.49],
  ["X133-128GB-GRAY",            "20183771747", 209.00, 199.99],
  ["X133-128GB-SILVER",          "20218702698", 209.00, 199.99],
  ["X135-64GB-GRAY-LTE",         "19238174747", 160.00, 152.99],
  ["X135-64GB-SILVER",           "19231616180", 187.00, 177.99],
  ["TABA9+64GB",                 "5166665540",  192.40, 183.99],
  ["Galaxy Tab A9+ 128GB",       "5166665538",  281.00, 266.99],
  ["X230-128GB-BLACK",           "18250561124", 260.00, 247.99],
  ["x230Silver",                 "18089905174", 276.00, 259.99],
  ["x230256gbGREY",              "18233967193", 312.00, 297.99],
  ["X230256GB sILVER",           "18287160379", 312.00, 297.99],
  ["X400-128GB-SILVER",          "16262509271", 363.00, 344.99],
  ["X400-128GB-GRAY",            "16913906387", 363.00, 344.99],
  ["X400-128GB-SILVER-INTL-VER", "17834906716", 379.20, 359.99],
  ["X400-128GB-BLACK-INTL-VER",  "17766259664", 364.00, 347.99],
  ["X400128GBRED-INTL",          "17834956635", 364.00, 347.99],
  ["X400-128-GRAY-CASE",         "18939553807", 432.20, 409.99],
  ["X400-CASE-GRAY-2",           "19292304408", 432.20, 409.99],
  ["X400-256GB-SILVER",          "17335308877", 405.60, 387.99],
  ["X400256GBSILV-INTL",         "17835006626", 405.60, 387.99],
  ["X400256GBRED-INTL",          "17795750902", 405.60, 387.99],
  ["X406-128GB-GRAY-INT",        "19623717396", 400.80, 382.99],
  ["X520-128GB-BLUE",            "15502755529", 416.00, 397.99],
  ["X520-128GB-GREY",            "15455000416", 401.10, 383.99],
  ["X520-128GB-SILVER",          "15481861948", 416.00, 397.99],
  ["X520-256GB-BLUE-US",         "15458124293", 540.00, 515.99],
  ["X520-256GB-SILVER-US",       "15460769282", 540.00, 515.99],
  ["X520-256GB-GRAY-US",         "15455050627", 540.00, 515.99],
  ["X520-128GB-BLUE-INTL-VER",   "16501650055", 442.00, 422.99],
].map(([sku, itemId, before, during]) => ({ sku, itemId, before, during }));

let items = [];        // [{ sku, itemId, before, during }]
let selected = -1;     // index into items
let dragFrom = -1;     // row index being dragged, -1 when idle
let activeCell = null; // { i, field } — the clicked cell (Sheets-style focus)

// find (Ctrl+F) state
let findTerm = "";
let findMatches = []; // [{ i, field }]
let findIdx = -1;

// undo/redo history — snapshots of `items` taken before each mutation
let undoStack = [];
let redoStack = [];

// run a mutation of `items`; if it actually changed anything, record the
// pre-mutation snapshot for Ctrl+Z
function applyMutation(fn) {
  const before = JSON.stringify(items);
  fn();
  if (JSON.stringify(items) !== before) {
    undoStack.push(JSON.parse(before));
    if (undoStack.length > 100) undoStack.shift();
    redoStack = [];
  }
}

function afterHistory() {
  if (selected >= items.length) selected = -1;
  if (activeCell && activeCell.i >= items.length) activeCell = null;
  persist();
  render();
}

// Buy-box reads (it.buyBox) aren't edits, so a history snapshot taken before
// a scan read must not wipe it on undo: keep the newest read per item ID.
function keepNewestBuyBoxes(from, to) {
  const newest = new Map();
  for (const r of from) {
    const id = String(r.itemId ?? "").trim();
    if (id && r.buyBox && (r.buyBox.at || 0) >= (newest.get(id)?.at || 0)) newest.set(id, r.buyBox);
  }
  for (const r of to) {
    const id = String(r.itemId ?? "").trim();
    const b = newest.get(id);
    if (b && (b.at || 0) > (r.buyBox?.at || 0)) r.buyBox = b;
  }
  return to;
}
function undo() {
  if (!undoStack.length) return;
  redoStack.push(JSON.parse(JSON.stringify(items)));
  items = keepNewestBuyBoxes(items, undoStack.pop());
  afterHistory();
}

function redo() {
  if (!redoStack.length) return;
  undoStack.push(JSON.parse(JSON.stringify(items)));
  items = keepNewestBuyBoxes(items, redoStack.pop());
  afterHistory();
}

// ---- custom columns --------------------------------------------------------
// User-added columns after F (G, H, …). Definitions live in localStorage;
// each row's values live on the item under item.custom[key].
let customCols = [];
try { customCols = JSON.parse(localStorage.getItem("customCols") || "[]") || []; } catch { customCols = []; }
const saveCols = () => localStorage.setItem("customCols", JSON.stringify(customCols));

const BASE_FIELDS = ["sku", "itemId", "before", "during", "change", "pct", "regCom", "incCom", "cost", "shipping", "profit"];

// Default column display order — reads like a P&L, left to right: identity,
// the prices customers see, the fees and costs that eat into them, and the
// profit they produce. (Canonical letter order is BASE_FIELDS, unchanged.)
const DEFAULT_DISPLAY = ["sku", "itemId", "before", "during", "pct", "regCom", "incCom", "cost", "shipping", "profit"];

// fields that exist in the data model (letters, formulas, exports) but are
// never shown in the sheet — "$ Change" was dropped from the UI as clutter
const UNLISTED = new Set(["change"]);

// per-row commission rates (%) — defaults for rows that don't specify them
const DEFAULT_REG_COM = 6;
const DEFAULT_INC_COM = 2;
function fillComs(it) {
  if (it.regCom == null || it.regCom === "") it.regCom = DEFAULT_REG_COM;
  if (it.incCom == null || it.incCom === "") it.incCom = DEFAULT_INC_COM;
  return it;
}
const newRow = () => ({ sku: "", itemId: "", before: 0, during: 0, regCom: DEFAULT_REG_COM, incCom: DEFAULT_INC_COM, cost: 0, shipping: 0 });
let FIELD_ORDER = [...BASE_FIELDS];
function rebuildFieldOrder() { FIELD_ORDER = [...BASE_FIELDS, ...customCols.map((c) => "c_" + c.key)]; }
rebuildFieldOrder();

// raw stored value of any cell (custom columns live under item.custom)
function getRaw(i, field) {
  return field.startsWith("c_") ? items[i]?.custom?.[field.slice(2)] : items[i]?.[field];
}

// ---- column widths (drag the edge of a header to resize) -------------------
let colWidths = {};
try { colWidths = JSON.parse(localStorage.getItem("colWidths") || "{}") || {}; } catch { colWidths = {}; }
const DEFAULT_W = { sku: 156, itemId: 110, before: 92, during: 86, change: 80, pct: 66, regCom: 62, incCom: 62, cost: 66, shipping: 60, profit: 74 };
// the Stock column is there only once an import has filled it
const stockShown = () => items.some((x) => Number.isFinite(x.stock));
if (colWidths.during === 115) delete colWidths.during; // old default → the new, roomier one
const colW = (f) => colWidths[f] || DEFAULT_W[f] || 110;

function addResizeHandle(th, field) {
  const h = document.createElement("span");
  h.className = "resize-h";
  h.title = "Drag to resize column";
  h.addEventListener("dblclick", (e) => e.stopPropagation());
  h.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = th.offsetWidth;
    document.body.classList.add("col-resizing");
    const move = (ev) => {
      // mouse moves in screen px; the sheet may be zoomed. The table is fixed
      // at 100% width, so widths act as weights — growing this column
      // automatically shrinks the others to keep everything in view.
      const w = Math.max(40, Math.round(startW + (ev.clientX - startX) / sheetZoom));
      colWidths[field] = w;
      th.style.width = w + "px";
    };
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      document.body.classList.remove("col-resizing");
      localStorage.setItem("colWidths", JSON.stringify(colWidths));
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  });
  th.appendChild(h);
}

// hidden columns (Sheets-style "Hide column"; unhide via the header menu)
let hiddenCols = new Set();
try { hiddenCols = new Set(JSON.parse(localStorage.getItem("hiddenCols") || "[]")); } catch { hiddenCols = new Set(); }
const saveHidden = () => localStorage.setItem("hiddenCols", JSON.stringify([...hiddenCols]));
// The Workbench price list starts with the columns of its design: Item ID and the two
// commission columns are put away, so the prices, cost, profit and the buy box fit on screen
// (the listing beside the list shows the item ID). Done once; right-click a column header →
// "Unhide all columns" brings them back, and after that they stay.
if (localStorage.getItem("wbCols") !== "1") {
  ["itemId", "regCom", "incCom"].forEach((f) => hiddenCols.add(f));
  saveHidden();
  localStorage.setItem("wbCols", "1");
}

// Column DISPLAY order — columns can be dragged and inserted anywhere, but
// this is presentation only: field letters (C=Before, …) and the exported
// layout stay canonical so stored formulas never break when columns move.
let colOrder = null;
try { colOrder = JSON.parse(localStorage.getItem("colOrder") || "null"); } catch { colOrder = null; }
const saveColOrder = () => localStorage.setItem("colOrder", JSON.stringify(colOrder));
function displayOrder() {
  const known = new Set(FIELD_ORDER);
  const out = (colOrder || DEFAULT_DISPLAY).filter((f) => known.has(f) && !UNLISTED.has(f));
  for (const f of FIELD_ORDER) if (!out.includes(f) && !UNLISTED.has(f)) out.push(f);
  return out;
}
const visibleOrder = () => displayOrder().filter((f) => !hiddenCols.has(f));
function moveColumn(src, target, before) {
  if (src === target) return;
  const order = displayOrder().filter((f) => f !== src);
  let idx = order.indexOf(target);
  if (idx < 0) return;
  if (!before) idx++;
  order.splice(idx, 0, src);
  colOrder = order;
  saveColOrder();
  render();
}

const BASE_LETTER = { sku: "A", itemId: "B", before: "C", during: "D", change: "E", pct: "F", regCom: "G", incCom: "H", cost: "I", shipping: "J", profit: "K" };
function letterToField(L) {
  const inv = { A: "sku", B: "itemId", C: "before", D: "during", E: "change", F: "pct", G: "regCom", H: "incCom", I: "cost", J: "shipping", K: "profit" };
  if (inv[L]) return inv[L];
  const idx = L.charCodeAt(0) - 76; // L is the first custom column
  return customCols[idx] ? "c_" + customCols[idx].key : null;
}

// ---- persistence -----------------------------------------------------------
async function load() {
  const saved = await window.api.listItems();
  // A saved sheet always wins. The sample sheet loads only into an EMPTY
  // file — a stale/missing seedVersion flag (fresh localStorage partition,
  // dev run beside the installed app) must never replace real rows.
  if (saved.length) {
    items = saved;
    localStorage.setItem("seedVersion", SEED_VERSION);
  } else {
    items = SEED.slice();
    persist();
    localStorage.setItem("seedVersion", SEED_VERSION);
  }
  items.forEach(fillComs); // rows saved before commission columns existed
  restoreBuyBoxes(items);  // rows that lost their read get it from the cache
  organizeItems();         // file every row into its catalog place
  // one-time migrations for the cost/shipping/profit columns:
  // a user-created custom column literally named "Cost" becomes the built-in
  const costIdx = customCols.findIndex((c) => c.name.trim().toLowerCase() === "cost");
  if (costIdx >= 0) {
    const key = customCols[costIdx].key;
    for (const it of items) {
      const v = it.custom?.[key];
      if (v != null && v !== "" && (it.cost == null || it.cost === "" || it.cost === 0)) it.cost = v;
      if (it.custom) delete it.custom[key];
    }
    customCols.splice(costIdx, 1);
    saveCols();
    rebuildFieldOrder();
    persist();
  }
  // one-time reset to the new default arrangement (P&L order); any custom
  // drag order from before this layout is discarded once
  if (localStorage.getItem("colOrderV") !== "2") {
    colOrder = null;
    localStorage.removeItem("colOrder");
    localStorage.setItem("colOrderV", "2");
  }
  render();
  // seller mode doesn't depend on a row being selected — show it right away
  if (paneMode === "seller") dockListing();
}
let saveFlashTimer = null;
function persist() {
  window.api.saveItems(items);
  // flash the "Saved ✓" indicator so every change is visibly saved
  const el = $("saveState");
  if (el) {
    el.classList.add("show");
    clearTimeout(saveFlashTimer);
    saveFlashTimer = setTimeout(() => el.classList.remove("show"), 1400);
  }
}

// Move a row to a new position (insertion index before removal), keeping the
// same listing selected.
function moveItem(from, to) {
  applyMutation(() => {
    const selectedItem = items[selected] || null;
    const [moved] = items.splice(from, 1);
    if (to > from) to--;
    items.splice(to, 0, moved);
    if (selectedItem) selected = items.indexOf(selectedItem);
  });
  persist();
  render();
}

function insertRow(at) {
  applyMutation(() => {
    items.splice(at, 0, newRow());
    if (selected >= at) selected++;
    if (activeCell && activeCell.i >= at) activeCell = { ...activeCell, i: activeCell.i + 1 };
  });
  persist();
  render();
}

function removeRow(i) {
  applyMutation(() => {
    items.splice(i, 1);
    if (selected === i) {
      selected = -1;
      dockListing();
    } else if (selected > i) {
      selected--;
    }
  });
  persist();
  render();
}

// ---- formatting ------------------------------------------------------------
const money = (n) => (Number.isFinite(n) ? n.toFixed(2) : "#ERR");
const chDollar = (n) => (!Number.isFinite(n) ? "#ERR" : n < 0 ? `($${Math.abs(n).toFixed(2)})` : `$${n.toFixed(2)}`);
const chPct = (n) => (!Number.isFinite(n) ? "#ERR" : n < 0 ? `(${Math.abs(n).toFixed(1)}%)` : `${n.toFixed(1)}%`);
const comPct = (n) => (Number.isFinite(n) ? `${Math.round(n * 100) / 100}%` : "#ERR");

// ---- catalog organization ---------------------------------------------------
// The sheet shows itself organized like the Walmart channel-SKU list: sections
// (Tablets → Phones → Open Box → Other) with a model line over each group,
// oldest model first, US listings before International. None of it is stored —
// a row's place comes from its SKU text alone, so imported and pasted rows file
// themselves, and renaming a SKU re-files its row. The items array is kept in
// this order (organizeItems), so row numbers, formulas and exports follow it.
const SECTIONS = ["Tablets", "Phones", "Open Box", "Other"];
// A model code that starts a word of the SKU: not preceded by a letter or digit.
const wordCache = new Map();
function word(code) {
  let re = wordCache.get(code);
  if (!re) { re = new RegExp("(?<![A-Z0-9])" + code); wordCache.set(code, re); }
  return re;
}
// Rules are tried top to bottom (specific before general — S26 FE before S26);
// ord is the model's place within its section (release order, oldest first).
const MODEL_RULES = [
  // tablets
  { sec: 0, ord: 0,  name: "Tab A7 Lite",      test: (c) => c.includes("T227") || c.includes("T220") || c.includes("UTSMT") },
  { sec: 0, ord: 1,  name: "Tab A11",          test: (c) => c.includes("X133") || c.includes("X135") },
  { sec: 0, ord: 2,  name: "Tab A9+",          test: (c) => c.includes("X210") || c.includes("A9+") || c.includes("TABA9") },
  { sec: 0, ord: 3,  name: "Tab A11+",         test: (c) => c.includes("X230") },
  { sec: 0, ord: 4,  name: "Tab A11+ 5G",      test: (c) => c.includes("X236") },
  { sec: 0, ord: 6,  name: "Active5 Pro",      test: (c) => c.includes("X356") || c.includes("ACTIVE5PRO") },
  { sec: 0, ord: 5,  name: "Tab Active5",      test: (c) => c.includes("X306") || c.includes("ACTIVE5") },
  { sec: 0, ord: 7,  name: "Tab S10 Lite",     test: (c) => c.includes("X400") },
  { sec: 0, ord: 8,  name: "Tab S10 Lite 5G",  test: (c) => c.includes("X406") },
  { sec: 0, ord: 9,  name: "Tab S10 FE",       test: (c) => c.includes("X520") },
  { sec: 0, ord: 10, name: "Tab S10 FE 5G",    test: (c) => c.includes("X528") },
  { sec: 0, ord: 11, name: "Tab S9 FE+",       test: (c) => c.includes("X610") || c.includes("S9+FE") || c.includes("S9FE") },
  { sec: 0, ord: 12, name: "Tab S10 FE+",      test: (c) => c.includes("X620") },
  { sec: 0, ord: 13, name: "Tab S11",          test: (c) => c.includes("X730") },
  { sec: 0, ord: 14, name: "Tab S10+",         test: (c) => c.includes("X820") },
  { sec: 0, ord: 15, name: "Tab S11 Ultra",    test: (c) => c.includes("X930") },
  { sec: 0, ord: 16, name: "iPad 11th gen",    test: (c) => c.includes("IPAD") },
  // phones — the model code has to start a word of the SKU (see `word`): as a
  // bare substring "S25" is also found inside "S26-PLUS-256GB" (…PLUS256…),
  // which is how every S26+ 256GB row once filed itself under Galaxy S25
  { sec: 1, ord: 0,  name: "Galaxy A23",       test: (c, s) => word("A23").test(s) },
  { sec: 1, ord: 1,  name: "Galaxy A54",       test: (c, s) => word("A54").test(s) },
  { sec: 1, ord: 2,  name: "Galaxy A15",       test: (c, s) => word("A15").test(s) },
  { sec: 1, ord: 4,  name: "Galaxy S24 FE",    test: (c, s) => word("S24[\\s-]*FE").test(s) },
  { sec: 1, ord: 3,  name: "Galaxy S24",       test: (c, s) => word("S24").test(s) },
  { sec: 1, ord: 6,  name: "Galaxy S25 Ultra", test: (c, s) => word("S25[\\s-]*ULTRA").test(s) },
  { sec: 1, ord: 7,  name: "Galaxy S25 FE",    test: (c, s) => word("S25[\\s-]*FE").test(s) },
  { sec: 1, ord: 5,  name: "Galaxy S25",       test: (c, s) => word("S25").test(s) },
  { sec: 1, ord: 8,  name: "Galaxy A56",       test: (c, s) => word("A56").test(s) },
  { sec: 1, ord: 9,  name: "Z Fold7",          test: (c) => c.includes("ZFOLD") },
  { sec: 1, ord: 11, name: "Galaxy S26+",      test: (c, s) => word("S26[\\s-]*(?:PLUS|\\+)").test(s) },
  { sec: 1, ord: 12, name: "Galaxy S26 Ultra", test: (c, s) => word("S26[\\s-]*ULTRA").test(s) },
  { sec: 1, ord: 13, name: "Galaxy S26 FE",    test: (c, s) => word("S26[\\s-]*FE").test(s) },
  { sec: 1, ord: 10, name: "Galaxy S26",       test: (c, s) => word("S26").test(s) },
];
// a model code with no rule yet still gets its own group (after the known
// models of its section), so a new release never falls into "Other"
function autoModel(c, s) {
  let m = /X(\d{3})/.exec(c);
  if (m) return { sec: 0, ord: 100 + Number(m[1]) / 1000, name: "X" + m[1] };
  m = /(?<![A-Z0-9])S(\d{2})[\s-]*(ULTRA|PLUS|FE)?/.exec(s);
  if (m) {
    const mod = m[2] === "ULTRA" ? " Ultra" : m[2] === "PLUS" ? "+" : m[2] === "FE" ? " FE" : "";
    return { sec: 1, ord: 100 + Number(m[1]) + (m[2] ? 0.1 : 0), name: "Galaxy S" + m[1] + mod };
  }
  m = /^A(\d{2})/.exec(c);
  if (m) return { sec: 1, ord: 100 + Number(m[1]), name: "Galaxy A" + m[1] };
  return null;
}

const classifyCache = new Map();
function classify(skuRaw) {
  const key = String(skuRaw ?? "");
  const hit = classifyCache.get(key);
  if (hit) return hit;
  const s = key.toUpperCase();
  const c = s.replace(/[^A-Z0-9+]/g, "");
  const openBox = c.includes("OPENBOX") || /\bOB\b/.test(s);
  const cm = c.replace(/^OPENBOX/, "");          // match the model under the prefix
  const sm = s.replace(/^\s*OPEN[\s-]*BOX[\s-]*/, "");  // the same, with word breaks kept
  const rule = MODEL_RULES.find((r) => r.test(cm, sm)) || autoModel(cm, sm);
  const secIdx = openBox ? 2 : rule ? rule.sec : 3;
  // US / INTL applies to phones (that's where both versions sell side by side);
  // \b keeps MINT from reading as INT
  const intl = /\b(INTL|INTRL|INTERNATIONAL|GLOBAL|INT)\b/.test(s);
  const badge = rule?.sec === 1 ? (intl ? "int" : "us") : null;
  const k = {
    secIdx,
    secName: SECTIONS[secIdx],
    modOrd: rule ? rule.sec * 1000 + rule.ord : 9999, // in Open Box, tablets still sort before phones
    model: rule ? rule.name : "Other",
    badge,
    badgeRank: badge === "int" ? 1 : 0,
    cond: openBox ? "Open Box" : "New",
    // inside a model group: the variant's code first (X133 Wi-Fi before X135
    // LTE), then the smaller storage first; a SKU that names neither goes last
    sub: Number(/X(\d{3})/.exec(cm)?.[1] ?? 0),
    // (real sizes only: in "X13364GB" the storage is 64, not 3364)
    gb: (() => { const m = /(1024|512|256|128|64|32|16)\s*GB/.exec(sm) || /([124])\s*TB/.exec(sm); return m ? Number(m[1]) * (/TB$/.test(m[0]) ? 1024 : 1) : 99999; })(),
  };
  if (classifyCache.size > 4000) classifyCache.clear();
  classifyCache.set(key, k);
  return k;
}

// Sort items into catalog order: section, model, US before International,
// then variant code and storage (64GB above 128GB). Stable — rows equal on
// all of that keep their relative order, so drag-reordering among them
// survives. Remaps the selection.
function organizeItems() {
  const selIt = items[selected] ?? null;
  const actIt = activeCell ? items[activeCell.i] ?? null : null;
  const keyed = items.map((it, idx) => ({ it, idx, k: classify(it.sku) }));
  keyed.sort((a, b) =>
    a.k.secIdx - b.k.secIdx || a.k.modOrd - b.k.modOrd ||
    a.k.badgeRank - b.k.badgeRank || a.k.sub - b.k.sub || a.k.gb - b.k.gb || a.idx - b.idx);
  items = keyed.map((x) => x.it);
  if (selIt) selected = items.indexOf(selIt);
  if (actIt) activeCell = { ...activeCell, i: items.indexOf(actIt) };
}

// folded sections / model groups (remembered between launches)
let foldedSecs = new Set(), foldedMods = new Set();
try { foldedSecs = new Set(JSON.parse(localStorage.getItem("foldSecs") || "[]")); } catch { foldedSecs = new Set(); }
try { foldedMods = new Set(JSON.parse(localStorage.getItem("foldMods") || "[]")); } catch { foldedMods = new Set(); }
function saveFolds() {
  localStorage.setItem("foldSecs", JSON.stringify([...foldedSecs]));
  localStorage.setItem("foldMods", JSON.stringify([...foldedMods]));
}
// rows drag-reorder only within their own model group (and US/INTL cluster) —
// the catalog organization owns the larger order
function sameGroup(a, b) {
  const ka = classify(items[a]?.sku), kb = classify(items[b]?.sku);
  return ka.secIdx === kb.secIdx && ka.model === kb.model && ka.badgeRank === kb.badgeRank;
}

// a row inside a folded group unfolds it before being selected or scrolled to
function ensureRowVisible(i) {
  const it = items[i];
  if (!it) return;
  const k = classify(it.sku);
  let changed = false;
  if (foldedSecs.delete(k.secName)) changed = true;
  if (foldedMods.delete(k.secName + "|" + k.model)) changed = true;
  if (changed) { saveFolds(); render(); }
}

// ---- formula engine --------------------------------------------------------
// Price cells accept "=" formulas with A1-style refs matching the sheet's
// columns: C=Before Price, D=During Incentive, E=$ Change, F=% Change.
// Sheet row 1 is the header, so C2 = the first data row's Before Price.
// Supported: + - * / ( ), ranges (C2:C10), SUM, AVERAGE, MIN, MAX, ROUND, ABS.
function fieldValue(i, field, stack = new Set()) {
  if (field === "profit") {
    // always derived: what's left of the During Incentive price after the
    // incentive commission, item cost, and shipping
    const inc = fieldValue(i, "incCom", stack);
    return fieldValue(i, "during", stack) * (1 - inc / 100)
      - fieldValue(i, "cost", stack) - fieldValue(i, "shipping", stack);
  }
  if (field === "change" || field === "pct") {
    const rawE = items[i][field];
    if (rawE == null || rawE === "") {
      // built-in equations: E = D − C, F = (D − C) ÷ C × 100
      if (field === "change") return fieldValue(i, "during", stack) - fieldValue(i, "before", stack);
      const b = fieldValue(i, "before", stack);
      if (!b) return 0;
      return ((fieldValue(i, "during", stack) - b) / b) * 100;
    }
    // a per-cell override exists — falls through and evaluates like any cell
  }
  const key = i + ":" + field;
  if (stack.has(key)) throw new Error("circular reference");
  stack.add(key);
  try {
    const raw = getRaw(i, field);
    if (typeof raw === "string" && raw.trim().startsWith("=")) {
      return evalFormula(raw.trim().slice(1), stack);
    }
    return Number(raw) || 0;
  } finally {
    stack.delete(key);
  }
}

function refValue(col, row, stack) {
  const field = letterToField(col);
  const idx = row - 2;                    // sheet row 2 = first data row
  if (!field || idx < 0 || idx >= items.length) throw new Error("bad reference");
  return fieldValue(idx, field, stack);
}

const FORMULA_FUNCS = {
  SUM: (...a) => a.reduce((x, y) => x + y, 0),
  AVERAGE: (...a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0),
  AVG: (...a) => FORMULA_FUNCS.AVERAGE(...a),
  MIN: (...a) => Math.min(...a),
  MAX: (...a) => Math.max(...a),
  ROUND: (x, n = 0) => Math.round(x * 10 ** n) / 10 ** n,
  ABS: (x) => Math.abs(x),
};

// Tiny arithmetic parser (recursive descent) — the page's CSP forbids
// eval/new Function, so formulas are evaluated by hand: numbers, + - * / ( ),
// unary minus, and whitelisted functions with comma-separated args.
function evalExpr(src) {
  let pos = 0;
  const skip = () => { while (src[pos] === " ") pos++; };
  function parseExpr() {
    let v = parseTerm();
    skip();
    while (src[pos] === "+" || src[pos] === "-") {
      const op = src[pos++];
      const r = parseTerm();
      v = op === "+" ? v + r : v - r;
      skip();
    }
    return v;
  }
  function parseTerm() {
    let v = parseFactor();
    skip();
    while (src[pos] === "*" || src[pos] === "/") {
      const op = src[pos++];
      const r = parseFactor();
      v = op === "*" ? v * r : v / r;
      skip();
    }
    return v;
  }
  function parseFactor() {
    skip();
    if (src[pos] === "-") { pos++; return -parseFactor(); }
    if (src[pos] === "+") { pos++; return parseFactor(); }
    if (src[pos] === "(") {
      pos++;
      const v = parseExpr();
      skip();
      if (src[pos] !== ")") throw new Error("missing )");
      pos++;
      return v;
    }
    const fm = /^[A-Z]+/.exec(src.slice(pos));
    if (fm && FORMULA_FUNCS[fm[0]]) {
      pos += fm[0].length;
      skip();
      if (src[pos] !== "(") throw new Error("expected ( after " + fm[0]);
      pos++;
      const args = [];
      skip();
      if (src[pos] === ")") pos++;
      else {
        for (;;) {
          args.push(parseExpr());
          skip();
          if (src[pos] === ",") { pos++; continue; }
          if (src[pos] === ")") { pos++; break; }
          throw new Error("bad arguments");
        }
      }
      return FORMULA_FUNCS[fm[0]](...args);
    }
    const nm = /^\d+(\.\d+)?/.exec(src.slice(pos));
    if (nm) { pos += nm[0].length; return Number(nm[0]); }
    throw new Error("unexpected '" + (src[pos] ?? "end") + "'");
  }
  const v = parseExpr();
  skip();
  if (pos < src.length) throw new Error("unexpected '" + src[pos] + "'");
  return v;
}

function evalFormula(expr, stack) {
  let s = expr.toUpperCase();
  // expand same-column ranges: C2:C10 → C2,C3,…,C10
  s = s.replace(/([A-Z])(\d+):\1(\d+)/g, (_, col, a, b) => {
    a = +a; b = +b;
    if (b < a) [a, b] = [b, a];
    const refs = [];
    for (let r = a; r <= b && refs.length <= items.length; r++) refs.push(col + r);
    return refs.join(",");
  });
  // replace cell refs with their evaluated values (plain decimal literals)
  s = s.replace(/([A-Z])(\d+)/g, (_, col, row) => {
    const v = refValue(col, +row, stack);
    const t = String(v);
    return "(" + (/E/i.test(t) ? v.toFixed(10) : t) + ")";
  });
  const v = evalExpr(s);
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("bad result");
  return v;
}

// evaluate a field, returning NaN (rendered as #ERR) on any formula problem
const safe = (i, f) => { try { return fieldValue(i, f); } catch { return NaN; } };

// ---- inline cell editing ---------------------------------------------------
// Double-click a cell to edit. Enter/blur commits, Escape cancels. Price cells
// parse "$1,234.56" style input; the change columns recompute on commit.
function startEdit(tr, i, td) {
  if (td.querySelector("input")) return;
  const field = td.dataset.field;
  const isPrice = field === "before" || field === "during";
  const raw0 = getRaw(i, field);
  const isFormula = typeof raw0 === "string" && raw0.trim().startsWith("=");
  const isComputed = field === "change" || field === "pct";
  const rr = i + 2;
  // editing a formula cell shows the formula, not the computed value; the
  // change columns open showing their equation so it can be tweaked per cell
  const cur = isFormula
    ? raw0.trim()
    : isComputed
      ? (raw0 == null || raw0 === "" ? (field === "change" ? `=D${rr}-C${rr}` : `=(D${rr}-C${rr})/C${rr}*100`) : String(raw0))
      : isPrice
        ? money(Number(raw0) || 0)
        : String(raw0 ?? "");
  tr.draggable = false;
  td.classList.add("editing");
  // lock the cell's current width so the column doesn't jump while editing
  td.style.width = td.offsetWidth + "px";
  td.innerHTML = "";
  const input = document.createElement("input");
  input.type = "text";
  input.value = cur;
  td.appendChild(input);
  input.focus();
  input.select();
  let done = false;
  let nav = null; // "down" (Enter) / "right" (Tab) — Sheets-style move after commit
  const commit = () => {
    if (done) return;
    done = true;
    const itm = items[i];
    // a SKU edit may re-file the row into another group, so re-find it after
    applyMutation(() => { setCell(i, field, input.value); if (field === "sku") organizeItems(); });
    const ci = field === "sku" ? items.indexOf(itm) : i;
    if (nav && activeCell && activeCell.i === ci && activeCell.field === field) {
      if (nav === "down" && ci + 1 < items.length) activeCell = { i: ci + 1, field };
      if (nav === "right") {
        const ord = visibleOrder();
        const idx = ord.indexOf(field);
        activeCell = { i: ci, field: ord[Math.min(ord.length - 1, idx + 1)] };
      }
    }
    persist();
    if (activeCell) ensureRowVisible(activeCell.i);
    render();
    if (nav) document.querySelectorAll(".sku-row")[activeCell?.i ?? ci]?.scrollIntoView({ block: "nearest" });
  };
  const cancel = () => { if (done) return; done = true; render(); };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { nav = "down"; input.blur(); }
    else if (e.key === "Tab") { e.preventDefault(); nav = "right"; input.blur(); }
    else if (e.key === "Escape") cancel();
    e.stopPropagation();
  });
  input.addEventListener("blur", commit);
}

// ---- rendering --------------------------------------------------------------
// a soft edge on the pinned SKU column once the sheet is scrolled sideways
document.querySelector(".sheet-wrap")?.addEventListener("scroll", (e) => {
  $("sheet").classList.toggle("scrolled-x", e.currentTarget.scrollLeft > 0);
}, { passive: true });

function renderHead() {
  const tr = $("headRow");
  tr.innerHTML = "";
  const rn = document.createElement("th");
  rn.className = "rn";
  rn.textContent = "1";
  // widen the gutter to fit the biggest row number (96 → 1046 → …)
  rn.style.width = Math.max(34, 14 + String(items.length + 1).length * 8) + "px";
  tr.appendChild(rn);
  // the gutter and the SKU column (while it is first) are pinned on the left
  $("sheet").style.setProperty("--rn-w", rn.style.width);
  $("sheet").classList.toggle("sticky-sku", visibleOrder()[0] === "sku");
  const BASE_TITLE = {
    sku: "SKU", itemId: "Item ID", before: "Before", during: "During",
    change: "$ change", pct: "% change", regCom: "Reg %", incCom: "Inc %",
    cost: "Cost", shipping: "Ship", profit: "Profit",
  };
  for (const f of visibleOrder()) {
    const th = document.createElement("th");
    th.dataset.field = f;
    if (f.startsWith("c_")) {
      const k = customCols.findIndex((c) => "c_" + c.key === f);
      th.className = "custom-h";
      th.textContent = customCols[k].name;
      th.title = "Double-click to rename · drag to move";
      const x = document.createElement("button");
      x.className = "col-del";
      x.textContent = "×";
      x.title = "Delete column";
      x.addEventListener("click", () => deleteColumn(k));
      th.appendChild(x);
      th.addEventListener("dblclick", () => renameColumn(k));
    } else {
      th.textContent = BASE_TITLE[f];
      th.title = f === "profit"
        ? "During Incentive × (1 − Incent Comm %) − Cost − Shipping. Type a target profit and the During Incentive price adjusts to hit it. Drag to move."
        : "Drag to move";
    }
    if (NUM_FIELDS.has(f)) th.classList.add("num-h");
    th.style.width = colW(f) + "px";
    attachColDrag(th, f);
    addResizeHandle(th, f);
    tr.appendChild(th);
  }
  // display-only catalog columns (not part of the data model: no letters,
  // no formulas, no export changes) — condition read from the SKU, stock
  // filled by imports that carry a Stock column
  const condTh = document.createElement("th");
  condTh.className = "aux-h";
  condTh.textContent = "Cond.";
  condTh.title = "Read from the SKU — OPEN-BOX rows show Open Box";
  condTh.style.width = "52px";
  tr.appendChild(condTh);
  if (stockShown()) {
    const stockTh = document.createElement("th");
    stockTh.className = "aux-h num-h";
    stockTh.textContent = "Stock";
    stockTh.title = "Filled by importing a file with a Stock column (matched by header name)";
    stockTh.style.width = "58px";
    tr.appendChild(stockTh);
  }
  // from the last market scan (display only, like the two above): the buy box price, and
  // the margin left if During is set to it — with "take" to do just that
  const bbTh = document.createElement("th");
  bbTh.className = "aux-h num-h";
  bbTh.textContent = "Buy box";
  bbTh.title = "The buy box price, from the last scan";
  bbTh.style.width = "68px";
  tr.appendChild(bbTh);
  const mtTh = document.createElement("th");
  mtTh.className = "aux-h";
  mtTh.textContent = "If matched";
  mtTh.title = "Your margin if During Incentive is set to the buy box price. “take” sets it.";
  mtTh.style.width = "110px";
  tr.appendChild(mtTh);
}
// the list can be narrowed from the side column: to one group, and to one of the three
// "if you match" piles (neither is remembered between launches)
let sheetSec = "", sheetPf = "";
// The three "if you match" piles (OK to match / Under 10% / No cost) are switched off for now
// (asked for on 2026-12-04: "remove these filters for now"): no pile buttons beside the price
// list or the Market list, no "OK to match" count in the status bar. The margin column and the
// Profit box on a listing stay: they are the sum itself, not a filter. Set to true to bring
// the piles back.
const MATCH_FILTERS_ON = false;
const escH = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const NUM_FIELDS = new Set(["before", "during", "change", "pct", "regCom", "incCom", "cost", "shipping", "profit"]);

// drag a header to reorder columns (display only — letters stay put)
let dragCol = null;
function attachColDrag(th, f) {
  th.draggable = true;
  th.addEventListener("dragstart", (e) => {
    if (e.target.closest(".resize-h, .col-del")) { e.preventDefault(); return; }
    dragCol = f;
    th.classList.add("col-dragging");
    e.dataTransfer.effectAllowed = "move";
  });
  th.addEventListener("dragend", () => {
    dragCol = null;
    document.querySelectorAll("#headRow th").forEach((h) =>
      h.classList.remove("col-dragging", "drop-left", "drop-right"));
  });
  th.addEventListener("dragover", (e) => {
    if (!dragCol || dragCol === f) return;
    e.preventDefault();
    const r = th.getBoundingClientRect();
    const before = e.clientX < r.left + r.width / 2;
    th.classList.toggle("drop-left", before);
    th.classList.toggle("drop-right", !before);
  });
  th.addEventListener("dragleave", () => th.classList.remove("drop-left", "drop-right"));
  th.addEventListener("drop", (e) => {
    if (!dragCol || dragCol === f) return;
    e.preventDefault();
    const r = th.getBoundingClientRect();
    moveColumn(dragCol, f, e.clientX < r.left + r.width / 2);
  });
}

function render() {
  $("count").textContent = items.length || "";
  $("undoBtn").disabled = !undoStack.length;
  $("redoBtn").disabled = !redoStack.length;
  renderHead();

  const tb = $("tbody");
  tb.innerHTML = "";
  // empty sheet: with the + Row button gone there'd be nothing to right-click
  if (!items.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = visibleOrder().length + 4 + (stockShown() ? 1 : 0);
    const btn = document.createElement("button");
    btn.className = "linkish";
    btn.textContent = "+ Add a row";
    btn.addEventListener("click", () => { insertRow(0); });
    td.style.padding = "14px";
    td.style.textAlign = "center";
    td.appendChild(btn);
    tr.appendChild(td);
    tb.appendChild(tr);
  }
  // section / model header rows — items are kept in catalog order
  // (organizeItems), so each group is one contiguous run of rows. A row whose
  // SKU is still blank (just inserted) displays in the group it sits in
  // instead of opening a stray "Other" band mid-table.
  const ks = [];
  items.forEach((it, i) => {
    ks.push(String(it.sku ?? "").trim() ? classify(it.sku) : (ks[i - 1] ?? classify(it.sku)));
  });
  const secCounts = {};
  for (const k of ks) secCounts[k.secName] = (secCounts[k.secName] || 0) + 1;
  const groupCols = visibleOrder().length + 3 + (stockShown() ? 1 : 0); // field columns + Cond. (+ Stock) + Buy box + If matched
  const folds = !findTerm && !sheetPf;         // searching, and an "if you match" pile, look through folds
  if (sheetSec && !secCounts[sheetSec]) sheetSec = ""; // that group is gone
  const market = typeof rowFacts === "function" && typeof pfOf === "function"; // (market.js loads after this file)
  const pfCount = { pfok: 0, pflow: 0, pfnone: 0 };
  let shownRows = 0;
  let lastSec = null, lastMod = null;
  const mkGroupRow = (cls, html, folded, onClick) => {
    const tr = document.createElement("tr");
    tr.className = cls + (folded ? " closed" : "");
    tr.dataset.grp = cls;
    tr.innerHTML = `<td class="rn"></td><td class="grp" colspan="${groupCols}"><span class="grp-l">${html}</span></td>`;
    tr.addEventListener("click", onClick);
    tb.appendChild(tr);
    return tr;
  };
  items.forEach((it, i) => {
    const k = ks[i];
    if (k.secName !== lastSec) {
      lastSec = k.secName;
      lastMod = null;
      const name = k.secName;
      mkGroupRow("secr", `<span class="tw">▾</span>${name}<span class="n">${secCounts[name]}</span>`,
        folds && foldedSecs.has(name), () => {
          if (foldedSecs.has(name)) foldedSecs.delete(name); else foldedSecs.add(name);
          saveFolds();
          render();
        });
    }
    const modKey = k.secName + "|" + k.model;
    const secFolded = folds && foldedSecs.has(k.secName);
    if (k.model !== lastMod) {
      lastMod = k.model;
      const row = mkGroupRow("modr", `<span class="tw">▾</span>${k.model}`,
        folds && foldedMods.has(modKey), () => {
          if (foldedMods.has(modKey)) foldedMods.delete(modKey); else foldedMods.add(modKey);
          saveFolds();
          render();
        });
      if (secFolded) row.classList.add("hidden");
    }
    const mk = market ? rowFacts(i) : null;
    const pile = market && MATCH_FILTERS_ON ? pfOf(i) : null;
    if (pile) pfCount[pile]++;
    const rowHidden = secFolded || (folds && foldedMods.has(modKey)) || (sheetSec && k.secName !== sheetSec) || (sheetPf && pile !== sheetPf);
    if (!rowHidden) shownRows++;
    const tr = document.createElement("tr");
    tr.className = "sku-row" + (i === selected ? " sel" : "") + (rowHidden ? " hidden" : "");
    tr.draggable = true;
    tr.innerHTML = `<td class="rn"><span class="n">${i + 2}</span></td>`;
    // cells follow the (draggable) display order
    for (const f of visibleOrder()) {
      const td = document.createElement("td");
      td.dataset.field = f;
      if (f === "sku") {
        td.className = "sku";
        td.textContent = it.sku;
        if (k.badge && it.sku) {
          const b = document.createElement("span");
          b.className = "b " + k.badge;
          b.textContent = k.badge === "us" ? "US" : "INTL";
          td.appendChild(b);
        }
      } else if (f === "itemId") {
        td.className = "mono id";
        td.textContent = it.itemId;
      } else if (f === "before" || f === "during" || f === "cost" || f === "shipping") {
        const v = safe(i, f);
        td.className = "num" + (Number.isFinite(v) ? "" : " err");
        td.textContent = money(v);
      } else if (f === "profit") {
        const v = safe(i, "profit");
        td.className = "num profit" + (v < 0 ? " neg" : "") + (Number.isFinite(v) ? "" : " err");
        td.textContent = chDollar(v);
      } else if (f === "change" || f === "pct") {
        const v = safe(i, f);
        td.className = "num" + (v < 0 ? " neg" : "") + (Number.isFinite(v) ? "" : " err");
        td.textContent = f === "change" ? chDollar(v) : chPct(v);
        if (f === "pct" && Number.isFinite(v) && safe(i, "before") > 0 && safe(i, "during") > 0 && v > -MIN_REDUCTION_PCT + 1e-9) {
          td.classList.add("floor-warn");
          td.title = (v < 0 ? `Only ${(-v).toFixed(1)}% off` : "No reduction") +
            ` — Walmart needs at least ${MIN_REDUCTION_PCT}% off for the commission break`;
        }
      } else if (f === "regCom" || f === "incCom") {
        const v = safe(i, f);
        td.className = "num" + (Number.isFinite(v) ? "" : " err");
        td.textContent = comPct(v);
      } else {
        td.className = "custom";
        const raw = it.custom?.[f.slice(2)];
        if (typeof raw === "string" && raw.trim().startsWith("=")) {
          const v = safe(i, f);
          td.textContent = Number.isFinite(v) ? String(Math.round(v * 100) / 100) : "#ERR";
          td.classList.add("num");
          if (!Number.isFinite(v)) td.classList.add("err");
        } else {
          td.textContent = raw ?? "";
          if (raw != null && raw !== "" && Number.isFinite(Number(raw))) td.classList.add("num");
        }
      }
      tr.appendChild(td);
    }
    // display-only catalog columns: condition (from the SKU) and stock
    // (filled by imports carrying a Stock column)
    const condTd = document.createElement("td");
    condTd.className = "cond";
    condTd.dataset.col = "cond";
    condTd.textContent = k.cond;
    tr.appendChild(condTd);
    const stockTd = document.createElement("td");
    stockTd.className = "num stk" + (it.stock === 0 ? " zero" : "");
    stockTd.dataset.col = "stock";
    stockTd.textContent = Number.isFinite(it.stock) ? it.stock.toLocaleString("en-US") : "";
    if (stockShown()) tr.appendChild(stockTd);
    // the buy box price from the last scan, and the margin left if During matched it
    const bbTd = document.createElement("td");
    bbTd.className = "num bbx";
    bbTd.dataset.col = "bb";
    bbTd.textContent = mk?.bb ? money(mk.bb.price) : "";
    tr.appendChild(bbTd);
    const mtTd = document.createElement("td");
    mtTd.className = "match";
    mtTd.dataset.col = "match";
    if (mk?.bb && mk.mine) mtTd.innerHTML = `<span class="dim">you hold it</span>`;
    else if (mk?.bb) {
      const p = profitFacts(i);
      const kind = p.margin == null ? "" : p.profit < 0 ? "bad" : p.margin < MIN_MARGIN_PCT ? "warn" : "ok";
      const same = Math.abs(safe(i, "during") - mk.bb.price) < 0.005;
      mtTd.innerHTML = (p.margin == null ? `<span class="dim">no cost</span>` : `<b class="${kind}">${p.margin < 0 ? "−" : ""}${Math.abs(p.margin).toFixed(1)}%</b>`)
        + (same ? `<span class="dim">matched</span>` : `<button type="button" class="take" title="Set During Incentive to the buy box price (${money(mk.bb.price)})">take</button>`);
      mtTd.querySelector(".take")?.addEventListener("click", (e) => {
        e.stopPropagation();
        selected = i;
        activeCell = { i, field: "during" };
        applyBuyBox(i);
      });
    }
    tr.appendChild(mtTd);
    // mark formula cells (dotted underline + the formula as a tooltip)
    FIELD_ORDER.filter((f) => f !== "sku" && f !== "itemId").forEach((f) => {
      const raw = getRaw(i, f);
      if (typeof raw === "string" && raw.trim().startsWith("=")) {
        const td = tr.querySelector(`td[data-field="${f}"]`);
        if (td) {
          td.classList.add("formula");
          td.title = raw;
        }
      }
    });
    // highlight the active cell
    if (activeCell && activeCell.i === i) {
      tr.querySelector(`td[data-field="${activeCell.field}"], td[data-col="${activeCell.field}"]`)
        ?.classList.add("active-cell");
    }
    tr.addEventListener("click", (e) => {
      if (e.target.closest("input")) return;
      // remember which cell was clicked (Sheets-style active cell)
      const td = e.target.closest("td");
      const f = td?.dataset.field || td?.dataset.col || null;
      const wasActive = !!(activeCell && activeCell.i === i && activeCell.field === f);
      activeCell = f ? { i, field: f } : null;
      select(i);
      if (wasActive) editActive(); // clicking the focused cell again edits it
    });
    // double-click a cell to edit it
    tr.querySelectorAll("td[data-field]").forEach((td) => {
      td.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        startEdit(tr, i, td);
      });
    });
    // drag to reorder
    tr.addEventListener("dragstart", (e) => {
      dragFrom = i;
      tr.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
    });
    tr.addEventListener("dragend", () => {
      dragFrom = -1;
      tr.classList.remove("dragging");
      document.querySelectorAll(".sku-row.drop-above, .sku-row.drop-below")
        .forEach((r) => r.classList.remove("drop-above", "drop-below"));
    });
    tr.addEventListener("dragover", (e) => {
      if (dragFrom < 0 || dragFrom === i || !sameGroup(dragFrom, i)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const above = e.offsetY < tr.offsetHeight / 2;
      tr.classList.toggle("drop-above", above);
      tr.classList.toggle("drop-below", !above);
    });
    tr.addEventListener("dragleave", () => tr.classList.remove("drop-above", "drop-below"));
    tr.addEventListener("drop", (e) => {
      if (dragFrom < 0 || dragFrom === i || !sameGroup(dragFrom, i)) return;
      e.preventDefault();
      const above = e.offsetY < tr.offsetHeight / 2;
      moveItem(dragFrom, above ? i : i + 1);
    });
    tb.appendChild(tr);
  });

  // find highlights (yellow = match, orange = current)
  if (findTerm) {
    computeMatches();
    if (findIdx >= findMatches.length) findIdx = findMatches.length ? 0 : -1;
    if (findIdx < 0 && findMatches.length) findIdx = 0;
    const rows = tb.querySelectorAll(".sku-row");
    findMatches.forEach((m, k) => {
      const td = rows[m.i]?.querySelector(`td[data-field="${m.field}"]`);
      if (td) td.classList.add(k === findIdx ? "hl-cur" : "hl");
    });
    $("findCount").textContent = findMatches.length ? `${findIdx + 1} of ${findMatches.length}` : "0 results";
  }

  decorateBeforeSuggestion(tb);
  renderDetailBar();
  // a group header with none of its rows on show is put away too (the list is narrowed)
  if (sheetSec || sheetPf) {
    let rowsInMod = 0, rowsInSec = 0;
    for (let r = tb.lastElementChild; r; r = r.previousElementSibling) {
      if (r.classList.contains("sku-row")) { if (!r.classList.contains("hidden")) { rowsInMod++; rowsInSec++; } }
      else if (r.dataset.grp === "modr") { r.classList.toggle("hidden", !rowsInMod); rowsInMod = 0; }
      else if (r.dataset.grp === "secr") { r.classList.toggle("hidden", !rowsInSec); rowsInSec = 0; rowsInMod = 0; }
    }
  }
  // the side column: the groups, and the three "if you match" piles, each with its count
  const secs = [...new Set(ks.map((k) => k.secName))];
  $("plGroups").innerHTML = [["", "All", items.length], ...secs.map((n) => [n, n, secCounts[n]])]
    .map(([key, name, n]) => `<button type="button" data-sec="${escH(key)}"${key === sheetSec ? ' class="active"' : ""}><span>${escH(name)}</span><span class="n">${n}</span></button>`).join("");
  if (!MATCH_FILTERS_ON) sheetPf = "";
  $("plPfH").classList.toggle("hidden", !MATCH_FILTERS_ON);
  $("plPf").classList.toggle("hidden", !MATCH_FILTERS_ON);
  $("plPf").querySelectorAll("button").forEach((b) => {
    b.classList.toggle("active", b.dataset.pf === sheetPf);
    b.querySelector(".n").textContent = market ? String(pfCount[b.dataset.pf]) : "";
  });
  $("plCount").textContent = items.length ? (sheetSec || sheetPf ? `${shownRows} of ${items.length} rows` : `${items.length} rows`) : "";
  // the status bar, while this tab is the one on screen
  if (typeof appTab === "undefined" || appTab === "sheet") {
    const cur = items[selected];
    $("wbStat").innerHTML = `${typeof myStore === "string" && myStore ? `<span class="who"><i></i>${escH(myStore)}</span>` : ""}<span>${items.length} rows</span>${cur ? `<span>row ${selected + 2} · ${escH(cur.sku || cur.itemId || "")}</span>` : ""}`;
  }
}
$("plGroups").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-sec]");
  if (!b) return;
  sheetSec = b.dataset.sec;
  if (!sheetSec) sheetPf = ""; // "All" shows everything again
  if (sheetSec && foldedSecs.delete(sheetSec)) saveFolds();
  render();
  document.querySelector(".sheet-wrap").scrollTop = 0;
});
$("plPf").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-pf]");
  if (!b || !MATCH_FILTERS_ON) return;
  sheetPf = sheetPf === b.dataset.pf ? "" : b.dataset.pf;
  render();
  document.querySelector(".sheet-wrap").scrollTop = 0;
});

function renderDetailBar() {
  const it = items[selected];
  $("curSku").textContent = it ? (it.sku || "(no SKU)") : "";
  $("curItem").textContent = it ? (it.itemId ? `item ${it.itemId}` : "no item ID yet") : "";
  $("prevBtn").disabled = !(selected > 0);
  $("nextBtn").disabled = !(selected >= 0 && selected < items.length - 1);
}

// ---- buy-box suggestion ----------------------------------------------------
// main.js reads a listing's current price after it loads (visible pane or
// off-screen). The result is remembered on the row (it.buyBox) so it survives
// re-renders, restarts and a full scan. Wherever a row's buy box differs from
// its During Incentive price, the During cell shows it as a ghost value (row
// still blank) or a small tag after the value. Enter on that cell, or a click
// on the tag, writes it in — after which it's an ordinary editable value.
function rowsWithItem(id) {
  return items.map((r, i) => (String(r.itemId ?? "").trim() === id ? i : -1)).filter((i) => i >= 0);
}
// Buy boxes belong to the item ID, not the row: a re-imported or pasted list
// gets its reads back (from the current rows first, then a cache of the last
// few thousand reads), so a scan afterwards only visits what's new or stale.
const BB_CACHE_KEY = "buyBoxCache";
let buyBoxCache = {};
try { buyBoxCache = JSON.parse(localStorage.getItem(BB_CACHE_KEY) || "{}") || {}; } catch { buyBoxCache = {}; }
function cacheBuyBoxes() {
  for (const it of items) {
    const id = String(it.itemId ?? "").trim();
    if (id && it.buyBox?.price && (it.buyBox.at || 0) >= (buyBoxCache[id]?.at || 0)) buyBoxCache[id] = it.buyBox;
  }
  const ids = Object.keys(buyBoxCache);
  if (ids.length > 3000) {
    ids.sort((a, b) => (buyBoxCache[a].at || 0) - (buyBoxCache[b].at || 0));
    for (const id of ids.slice(0, ids.length - 3000)) delete buyBoxCache[id];
  }
  try { localStorage.setItem(BB_CACHE_KEY, JSON.stringify(buyBoxCache)); } catch { /* quota */ }
}
function restoreBuyBoxes(rows) {
  let n = 0;
  for (const r of rows) {
    const id = String(r.itemId ?? "").trim();
    if (id && !r.buyBox?.price && buyBoxCache[id]?.price) { r.buyBox = buyBoxCache[id]; n++; }
  }
  return n;
}
function rememberPrice(p) {
  const id = String(p.itemId);
  for (const i of rowsWithItem(id)) {
    const prev = items[i].buyBox;
    // a scan that skipped the other sellers drops an old list rather than show it as current
    const skipped = p.offersWhy === "skipped";
    items[i].buyBox = { price: p.price, was: p.was ?? null, seller: p.seller ?? null, others: p.others ?? null,
      offers: Array.isArray(p.offers) && p.offers.length ? p.offers.slice(0, 40) : skipped ? [] : (prev?.offers || []),
      offersWhy: Array.isArray(p.offers) && p.offers.length ? null : (p.offersWhy ?? prev?.offersWhy ?? null),
      offersSnapshot: Array.isArray(p.offers) && p.offers.length ? null : (p.offersSnapshot ?? null), at: Date.now(),
      api: prev?.api ?? null, apiAt: prev?.apiAt ?? null, notInCatalog: prev?.notInCatalog || undefined,
      // a buy box check (market.js) read every seller and took a screenshot
      oos: p.oos ?? null, full: p.full ? true : undefined, shot: p.full ? (p.shot ?? null) : (prev?.shot ?? null) };
  }
  window.api.saveItems(items); // quiet save — not a user edit, so no undo step / flash
  cacheBuyBoxes();
}
function markNoPrice(id) {
  for (const i of rowsWithItem(id)) {
    if (!items[i].buyBox?.price) items[i].buyBox = { failed: true, at: Date.now() };
  }
  window.api.saveItems(items);
}
const liveFor = (it) => (it?.buyBox?.price > 0 ? it.buyBox : null);
function buyBoxSuggestion(i = activeCell?.i ?? selected) {
  const it = items[i];
  if (!it) return null;
  const have = liveFor(it);
  if (!have) return null;
  if (Math.abs(safe(i, "during") - have.price) < 0.005) return null;
  return have.price;
}
function applyBuyBox(i = activeCell?.i ?? selected) {
  const p = buyBoxSuggestion(i);
  if (p == null) return;
  applyMutation(() => setCell(i, "during", String(p)));
  // next stop: the Before cell, if it's blank and now has a suggestion
  if (activeCell?.i === i && beforeSuggestion(i) != null && visibleOrder().includes("before")) {
    activeCell = { i, field: "before" };
  }
  persist();
  render();
}
const ago = (t) => {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
// Your store's name on Walmart, so its offers can be marked as yours in the
// Market tab (buy box held / lost). Change it in the Market tab's panel.
let myStore = localStorage.getItem("myStoreName") || "Digital World Shop";
const isMyStore = (name) => !!myStore && !!name && name.trim().toLowerCase() === myStore.trim().toLowerCase();

// Scanning lives in the Market tab (market.js). The sheet only keeps each
// row's last buy-box read (it.buyBox) so the Market tab can show it.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- before-price suggestion -----------------------------------------------
// Walmart grants the commission break only when During is at least 4% under
// Before. When a row has a During price but no Before yet, suggest the
// smallest .99 price that clears the floor with a little headroom. Existing
// Before values are never touched (last month's are usually resubmitted).
const MIN_REDUCTION_PCT = 4;
const SUGGEST_REDUCTION_PCT = 4.1;
function beforeSuggestion(i = selected) {
  const it = items[i];
  if (!it) return null;
  const during = safe(i, "during"), before = safe(i, "before");
  if (!(during > 0) || before > 0) return null;
  const min = during / (1 - SUGGEST_REDUCTION_PCT / 100);
  let c = Math.floor(min) + 0.99;
  if (c < min - 1e-9) c += 1;
  return Math.round(c * 100) / 100;
}
function applyBeforeSuggestion(i = activeCell?.i ?? selected) {
  const p = beforeSuggestion(i);
  if (p == null) return;
  applyMutation(() => setCell(i, "before", String(p)));
  persist();
  render();
}
function decorateBeforeSuggestion(tb) {
  const rows = tb.querySelectorAll(".sku-row");
  items.forEach((_, i) => {
    const p = beforeSuggestion(i);
    if (p == null) return;
    const row = rows[i];
    const td = row?.querySelector('td[data-field="before"]');
    if (!td || td.classList.contains("editing")) return;
    const during = safe(i, "during");
    const pctV = (during - p) / p * 100;
    td.textContent = money(p);
    td.classList.add("sug-ghost");
    const tag = document.createElement("span");
    tag.className = "sug-tag";
    tag.textContent = "Enter ↵";
    tag.title = `Smallest .99 price at least ${SUGGEST_REDUCTION_PCT}% above ${money(during)} (${(-pctV).toFixed(1)}% off) — click or press Enter to use it`;
    tag.addEventListener("click", (e) => { e.stopPropagation(); applyBeforeSuggestion(i); });
    td.appendChild(tag);
    if (td.scrollWidth > td.clientWidth) tag.textContent = "↵";
    td.title = tag.title;
    const pct = row.querySelector('td[data-field="pct"]');
    if (pct && !pct.classList.contains("sug-ghost")) {
      pct.textContent = chPct(pctV);
      pct.classList.add("sug-ghost");
      pct.classList.remove("floor-warn");
      pct.title = "";
    }
  });
}

window.api.onListingPrice((p) => {
  if (!p) return;                      // a navigation started; keep what we know
  const id = String(p.itemId);
  rememberPrice(p);
  render();
});
window.api.listingPrice().then((p) => { if (p) { rememberPrice(p); render(); } });

// ---- selection + docked listing --------------------------------------------
function slotBounds() {
  const r = $("listingSlot").getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

// what the pane shows: "customer" (the selected row's public listing), "seller"
// (a free-browsing Seller Center session, independent of row selection — it
// loads once and row clicks never navigate it) or "market" (the selected row's
// Market scan: sellers, repricer, stock and sales — drawn by market.js)
let paneMode = ["seller", "market"].includes(localStorage.getItem("paneMode")) ? localStorage.getItem("paneMode") : "customer";

// The whole right pane can be closed (× in its header) so the sheet gets the
// full window; "Show listing pane" in the toolbar brings it back. Remembered.
let paneClosed = localStorage.getItem("paneClosed") === "1";
function setPaneClosed(closed) {
  paneClosed = closed;
  localStorage.setItem("paneClosed", closed ? "1" : "0");
  document.body.classList.toggle("pane-closed", closed);
  if (closed) window.api.hideListing();
  else setTimeout(dockListing, 0); // after layout, so the slot has its size
  render(); // cell notes differ between open and closed
}
document.body.classList.toggle("pane-closed", paneClosed);
$("paneCloseBtn").addEventListener("click", () => setPaneClosed(true));
$("paneOpenBtn").addEventListener("click", () => setPaneClosed(false));

function dockListing() {
  if (paneClosed) { window.api.hideListing(); return; }
  const it = items[selected];
  if (paneMode === "seller") {
    $("slotPlaceholder").style.display = "none";
    document.querySelector(".loading-text").textContent = "Loading Seller Center…";
    window.api.showListing(null, slotBounds(), { mode: "seller" });
    return;
  }
  if (!it?.itemId) {
    window.api.hideListing();
    $("slotPlaceholder").style.display = "";
    return;
  }
  $("slotPlaceholder").style.display = "none";
  document.querySelector(".loading-text").textContent = "Loading Walmart…";
  window.api.showListing(it.itemId, slotBounds(), { mode: "customer" });
}

function renderModeSeg() {
  document.querySelectorAll("#modeSeg .seg-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.mode === paneMode));
}
renderModeSeg();
document.querySelectorAll("#modeSeg .seg-btn").forEach((b) => {
  b.addEventListener("click", () => {
    if (paneMode === b.dataset.mode) return;
    paneMode = b.dataset.mode;
    localStorage.setItem("paneMode", paneMode);
    renderModeSeg();
    applyPaneWidth();
    dockListing();
  });
});

function select(i) {
  if (i < 0 || i >= items.length) return;
  selected = i;
  ensureRowVisible(i); // stepping into a folded group opens it
  dockListing();
  render();
  // keep the selected row in view
  document.querySelectorAll(".sku-row")[i]?.scrollIntoView({ block: "nearest" });
}

// keep the docked pane aligned with its slot as the window resizes
let resizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { applyPaneWidth(); dockListing(); }, 60);
});

// ---- resizable split -------------------------------------------------------
// The Walmart pane is a native view that swallows mouse events, so it is
// hidden while dragging and re-docked at the new size on release.
// The right side has a width of its own and the list takes the rest. Two widths are kept:
// one for the listing (it reads best narrow) and one for the Walmart and Seller Center
// pages (they want more room). Dragging the bar changes the one in use.
const side = $("side");
const PANE_W = { list: 428, web: 600 };
const paneKind = () => (paneMode === "market" ? "list" : "web");
const paneFits = (w) => Math.round(Math.min(Math.max(w, 320), Math.max(320, window.innerWidth - ($("rail")?.offsetWidth || 54) - 520)));
function applyPaneWidth() {
  const saved = Number(localStorage.getItem("paneW." + paneKind()));
  document.body.style.setProperty("--pane-w", paneFits(saved >= 320 ? saved : PANE_W[paneKind()]) + "px");
}
applyPaneWidth();
$("splitBar").addEventListener("mousedown", (e) => {
  e.preventDefault();
  window.api.hideListing();
  document.body.classList.add("resizing");
  let w = null;
  const move = (ev) => {
    w = paneFits(window.innerWidth - ev.clientX - 3);
    document.body.style.setProperty("--pane-w", w + "px");
    if (paneMode === "market") dockListing(); // the listing follows the bar as it moves
  };
  const up = () => {
    document.removeEventListener("mousemove", move);
    document.removeEventListener("mouseup", up);
    document.body.classList.remove("resizing");
    if (w != null) localStorage.setItem("paneW." + paneKind(), String(w));
    dockListing();
  };
  document.addEventListener("mousemove", move);
  document.addEventListener("mouseup", up);
});

// ---- sheet zoom (Ctrl+scroll over the left side) ---------------------------
let sheetZoom = Number(localStorage.getItem("sheetZoom")) || 1;
function applySheetZoom() { $("sheet").style.zoom = sheetZoom; }
side.addEventListener("wheel", (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  sheetZoom = Math.min(1.6, Math.max(0.5, Math.round((sheetZoom + (e.deltaY < 0 ? 0.05 : -0.05)) * 100) / 100));
  localStorage.setItem("sheetZoom", sheetZoom);
  applySheetZoom();
}, { passive: false });
applySheetZoom();

// ---- loading overlay -------------------------------------------------------
// shown while walmart.com loads (the main process hides the native pane and
// tells us when loading starts/stops)
window.api.onListingLoading((loading) => {
  const show = loading && paneMode !== "market" &&
    (paneMode === "seller" || (selected >= 0 && !!items[selected]?.itemId));
  $("loadingOverlay").classList.toggle("hidden", !show);
});

// The customer pane reports when the user browses to another listing or
// variant inside it; if that item is in the sheet, jump to its row.
window.api.onListingNavigated((itemId) => {
  if (paneMode !== "customer") return;
  const id = String(itemId).trim();
  const idx = items.findIndex((it) => String(it.itemId ?? "").trim() === id);
  if (idx < 0 || idx === selected) return;
  selected = idx;
  ensureRowVisible(idx);
  render();
  const row = document.querySelectorAll(".sku-row")[idx];
  row?.scrollIntoView({ block: "nearest" });
  row?.classList.add("nav-flash");
  setTimeout(() => row?.classList.remove("nav-flash"), 1300);
});

// ---- copy & paste ----------------------------------------------------------
// Click a cell, then Ctrl+C (Cmd+C) copies that cell (formulas copy as "=…"),
// Ctrl+V pastes into it — including multi-cell grids from Sheets, anchored at
// the cell. With no cell clicked, Ctrl+C copies the whole selected row and
// Ctrl+V inserts pasted lines as new rows. Inside a cell editor, native
// copy/paste applies as usual. Cells aren't text-selectable (like Sheets), so
// a copy is always the cell or the row, never a stray highlight.
const parseNum = (s) => {
  const str = String(s ?? "").trim();
  const negative = /^\(.*\)$/.test(str);      // "(5.31)" style negatives
  const n = Number(str.replace(/[$,()%\s]/g, ""));
  if (!Number.isFinite(n)) return 0;
  return negative ? -n : n;
};

// what Ctrl+C puts on the clipboard for one cell
function cellRaw(i, field) {
  const raw = getRaw(i, field);
  const isFormula = typeof raw === "string" && raw.trim().startsWith("=");
  if (isFormula && field !== "sku" && field !== "itemId") return raw.trim();
  if (field === "before" || field === "during" || field === "cost" || field === "shipping") return money(safe(i, field));
  if (field === "change" || field === "profit") return chDollar(safe(i, field));
  if (field === "pct") return chPct(safe(i, "pct"));
  return String(raw ?? "");
}

function setCell(i, field, text) {
  const t = String(text).trim();
  if (field === "sku" || field === "itemId") {
    if (field === "itemId" && t !== String(items[i].itemId ?? "")) delete items[i].buyBox;
    items[i][field] = t;
    return;
  }
  if (field.startsWith("c_")) {
    // custom column — stores text, numbers, or "=" formulas as typed
    const key = field.slice(2);
    if (!items[i].custom) items[i].custom = {};
    if (t === "") delete items[i].custom[key];
    else items[i].custom[key] = t;
    return;
  }
  if (field === "change" || field === "pct") {
    // clearing the cell restores the built-in equation
    items[i][field] = t === "" ? undefined : t.startsWith("=") ? t : parseNum(t);
    return;
  }
  if (field === "profit") {
    // profit is always derived — typing a target profit back-solves the
    // During Incentive price that produces it (commission accounted for)
    if (t === "" || t.startsWith("=")) return;
    const want = parseNum(t);
    const inc = safe(i, "incCom");
    const rate = 1 - (Number.isFinite(inc) ? inc : 0) / 100;
    if (rate <= 0) return; // a 100%+ commission has no solution
    const solvedDuring = (want + safe(i, "cost") + safe(i, "shipping")) / rate;
    items[i].during = Math.round(solvedDuring * 100) / 100;
    return;
  }
  items[i][field] = t.startsWith("=") ? t : parseNum(t);
}

function handlePaste(text) {
  const lines = String(text ?? "").replace(/\r/g, "").split("\n");
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (!lines.length) return;

  applyMutation(() => {
    if (activeCell) {
      // grid paste anchored at the active cell, Sheets-style; grows the sheet
      // downward if the grid runs past the last row
      const ord = visibleOrder(); // paste fills visually adjacent columns
      const startCol = ord.indexOf(activeCell.field);
      const multi = lines.length > 1 || lines[0].includes("\t");
      lines.forEach((line, r) => {
        const rowIdx = activeCell.i + r;
        while (rowIdx >= items.length) items.push(newRow());
        line.split("\t").forEach((val, c) => {
          const f = ord[startCol + c];
          // multi-cell pastes never overwrite the change columns' equations —
          // those recompute; paste a single value/formula into one to override it
          if (f && !(multi && (f === "change" || f === "pct"))) setCell(rowIdx, f, val);
        });
      });
    } else {
      // no cell chosen — treat lines as whole rows (SKU, Item ID, Before, During)
      const rows = [];
      for (const line0 of lines) {
        const line = line0.trim();
        if (!line) continue;
        let parts = line.split("\t");                 // Sheets copies as TSV
        if (parts.length < 2) parts = line.split(/[,;]+/);
        parts = parts.map((s) => s.trim());
        if (!parts[0]) continue;                      // SKU is the only required column
        if (/^sku$/i.test(parts[0])) continue;        // header row
        rows.push(fillComs({ sku: parts[0], itemId: parts[1] ?? "", before: parseNum(parts[2]), during: parseNum(parts[3]) }));
      }
      if (!rows.length) return;
      restoreBuyBoxes(rows); // pasted rows get their remembered buy boxes back
      const at = selected >= 0 ? selected + 1 : items.length;
      items.splice(at, 0, ...rows);
    }
    organizeItems(); // pasted rows (and edited SKUs) file into their groups
  });
  persist();
  render();
}

// The sheet's shortcuts only apply on the sheet tab; on the Market tab copy,
// paste, undo and find are left to the browser (and the Market tab's own
// handlers), so highlighted text there copies as it would anywhere else.
const onSheetTab = () => !document.body.classList.contains("market-mode");
window.addEventListener("keydown", async (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  if (!onSheetTab()) return;
  if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return; // native in editors
  const k = e.key.toLowerCase();
  if (k === "z") { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
  if (k === "y") { e.preventDefault(); redo(); return; }
  if (k === "f") { e.preventDefault(); openFind(); return; }
  if (k === "c") {
    const text = sheetCopyText();
    if (text == null) return;                       // let the browser copy highlighted text
    e.preventDefault();
    window.api.writeClipboard(text);
  } else if (k === "v") {
    e.preventDefault();
    handlePaste(await window.api.readClipboard());
  }
});

// What a copy should put on the clipboard: the active cell if there is one,
// else the selected row as tab-separated values, else null (native copy).
// The active cell always wins — a stray text highlight across the row must
// never turn a cell copy into a row copy.
function sheetCopyText() {
  if (!onSheetTab()) return null;
  // text highlighted anywhere outside the sheet (the listing header, the
  // Market panel) copies as highlighted, whatever cell is active
  const sel = window.getSelection();
  const selText = String(sel || "");
  const inSheet = !!selText && !!sel?.anchorNode && !!document.getElementById("sheet")?.contains(sel.anchorNode);
  if (selText && !inSheet) return null;
  if (activeCell && items[activeCell.i]) return cellRaw(activeCell.i, activeCell.field);
  if (selText) return null;
  if (selected >= 0) return visibleOrder().map((f) => cellRaw(selected, f)).join("\t");
  return null;
}
const inTextEditor = (el) => !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);

// Native copy/paste commands (the macOS Edit menu, right-click → Copy) don't
// go through the keydown handler above, so serve them from the sheet too.
document.addEventListener("copy", (e) => {
  if (inTextEditor(e.target)) return;
  const text = sheetCopyText();
  if (text == null) return;
  e.preventDefault();
  e.clipboardData.setData("text/plain", text);
});
document.addEventListener("paste", (e) => {
  if (!onSheetTab() || inTextEditor(e.target)) return;
  const text = e.clipboardData?.getData("text/plain");
  if (!text) return;
  e.preventDefault();
  handlePaste(text);
});

// ---- wiring -----------------------------------------------------------------
$("prevBtn").addEventListener("click", () => select(selected - 1));
$("nextBtn").addEventListener("click", () => select(selected + 1));
$("zoomIn").addEventListener("click", () => window.api.zoomListing(1));
$("zoomOut").addEventListener("click", () => window.api.zoomListing(-1));
// Open the selected row's listing in the user's real default browser, where
// they're already a signed-in, trusted human — so Walmart's robot-or-human
// check doesn't fire the way it can inside the docked pane.
$("openExternalBtn").addEventListener("click", () => {
  const it = items[selected];
  if (it?.itemId) window.api.openExternal(it.itemId);
});

// + Row / + Col toolbar buttons were removed — rows and columns are added
// from the right-click menu instead.

// ---- right-click menu on the sheet -----------------------------------------
// Everything the keyboard can do (copy/paste/clear, rows, columns), reachable
// with the mouse. Uses the theme's .menu-pop dropdown styling.
let ctxMenuEl = null;
function closeCtxMenu() { ctxMenuEl?.remove(); ctxMenuEl = null; }
function openCtxMenu(x, y, entries) {
  closeCtxMenu();
  const pop = document.createElement("div");
  pop.className = "menu-pop";
  for (const en of entries) {
    if (en === "-") {
      const s = document.createElement("div");
      s.className = "menu-sep";
      pop.appendChild(s);
      continue;
    }
    const b = document.createElement("button");
    b.className = "menu-item" + (en.danger ? " danger" : "");
    b.textContent = en.label;
    b.addEventListener("click", () => { closeCtxMenu(); en.run(); });
    pop.appendChild(b);
  }
  document.body.appendChild(pop);
  const r = pop.getBoundingClientRect();
  pop.style.left = Math.max(4, Math.min(x, window.innerWidth - r.width - 8)) + "px";
  pop.style.top = Math.max(4, Math.min(y, window.innerHeight - r.height - 8)) + "px";
  ctxMenuEl = pop;
}
window.addEventListener("mousedown", (e) => {
  if (ctxMenuEl && !e.target.closest(".menu-pop")) closeCtxMenu();
});
window.addEventListener("blur", closeCtxMenu);

const copyRowTsv = (i) => window.api.writeClipboard(visibleOrder().map((f) => cellRaw(i, f)).join("\t"));
const pasteFromClipboard = async () => {
  const t = await window.api.readClipboard();
  if (t) handlePaste(t);
};
// Sheets-style column menu. Custom columns support insert left/right (within
// the custom block), rename, clear, hide, and delete. Base columns are the
// app's data model — they can be cleared or hidden, but not moved or deleted.
// atDisplay is a DISPLAY position — the new column's data always appends to
// customCols (so existing custom-column letters never shift), then its field
// is spliced into the display order where the user asked for it.
async function addCustomCol(atDisplay) {
  const letter = String.fromCharCode(76 + customCols.length); // L, M, …
  const name = await askColName("New column", `Column ${letter}`, "Add");
  if (name == null || !name.trim()) return;
  const col = { key: Math.random().toString(36).slice(2, 8), name: name.trim() };
  const order = displayOrder(); // capture before FIELD_ORDER changes
  customCols.push(col);
  saveCols();
  rebuildFieldOrder();
  order.splice(Math.max(0, Math.min(atDisplay, order.length)), 0, "c_" + col.key);
  colOrder = order;
  saveColOrder();
  render();
}
function clearColumn(f) {
  // clearing change/pct removes overrides, restoring the built-in equations
  applyMutation(() => { items.forEach((_it, i) => setCell(i, f, "")); });
  persist();
  render();
}
function hideColumn(f) {
  hiddenCols.add(f);
  saveHidden();
  if (activeCell?.field === f) activeCell = null;
  render();
}
const columnEntries = (f) => {
  const entries = [];
  if (f) {
    const d = displayOrder().indexOf(f);
    entries.push(
      { label: "Insert 1 column left", run: () => addCustomCol(d) },
      { label: "Insert 1 column right", run: () => addCustomCol(d + 1) },
    );
    if (isEditableField(f)) entries.push({ label: "Clear column", run: () => clearColumn(f) });
    if (f !== "sku" && f !== "itemId") entries.push({ label: "Hide column", run: () => hideColumn(f) });
  } else {
    entries.push({ label: "Add column…", run: () => addCustomCol(displayOrder().length) });
  }
  const k = f?.startsWith("c_") ? customCols.findIndex((c) => "c_" + c.key === f) : -1;
  if (k >= 0) {
    entries.push("-",
      { label: "Rename column…", run: () => renameColumn(k) },
      { label: "Delete column", danger: true, run: () => deleteColumn(k) },
    );
  }
  if (hiddenCols.size) {
    entries.push("-", {
      label: `Unhide all columns (${hiddenCols.size})`,
      run: () => { hiddenCols.clear(); saveHidden(); render(); },
    });
  }
  return entries;
};

// Cells aren't text-selectable, and Chromium then leaves keyboard focus where
// it was (e.g. in the search box) when you click one — so Enter/arrows/typing
// would keep going to that box. Hand focus back to the sheet on every click.
$("sheet").addEventListener("mousedown", (e) => {
  if (e.target.closest("input, textarea, button")) return;
  const a = document.activeElement;
  if (a && a !== document.body && typeof a.blur === "function") a.blur();
});

$("sheet").addEventListener("contextmenu", (e) => {
  if (e.target.closest("input")) return;          // cell editor → native menu
  if (String(window.getSelection())) return;      // highlighted text → native copy
  const th = e.target.closest("th");
  if (th) {
    e.preventDefault();
    openCtxMenu(e.clientX, e.clientY, columnEntries(th.dataset.field || null));
    return;
  }
  const tr = e.target.closest(".sku-row");
  const td = e.target.closest("td");
  if (!tr || !td) return;
  e.preventDefault();
  const i = [...document.querySelectorAll(".sku-row")].indexOf(tr);
  const f = td.dataset.field || td.dataset.col || null;
  activeCell = f && isEditableField(f) ? { i, field: f } : null;
  render();
  const entries = [];
  if (activeCell) {
    entries.push(
      { label: "Copy cell", run: () => window.api.writeClipboard(cellRaw(i, f)) },
      { label: "Paste", run: pasteFromClipboard },
      { label: "Clear cell", run: () => { applyMutation(() => setCell(i, f, "")); persist(); render(); } },
      "-",
    );
  }
  entries.push(
    { label: "Copy row", run: () => copyRowTsv(i) },
    { label: "Insert row above", run: () => insertRow(i) },
    { label: "Insert row below", run: () => insertRow(i + 1) },
    { label: "Delete row", danger: true, run: () => removeRow(i) },
    "-",
    ...columnEntries(f),
  );
  openCtxMenu(e.clientX, e.clientY, entries);
});

// ---- cell editing helpers --------------------------------------------------
const EDITABLE_FIELDS = ["sku", "itemId", "before", "during", "change", "pct", "regCom", "incCom", "cost", "shipping", "profit"];
const isEditableField = (f) => EDITABLE_FIELDS.includes(f) || f.startsWith("c_");

// open the active cell's inline editor; `initial` replaces the content
// (type-to-replace, like Sheets)
function editActive(initial) {
  if (!activeCell) return;
  const { i, field } = activeCell;
  if (!isEditableField(field)) return;
  const tr = document.querySelectorAll(".sku-row")[i];
  const td = tr?.querySelector(`td[data-field="${field}"]`);
  if (!tr || !td) return;
  startEdit(tr, i, td);
  if (initial != null) {
    const input = td.querySelector("input");
    if (input) { input.value = initial; input.setSelectionRange(initial.length, initial.length); }
  }
}

// ---- updates ---------------------------------------------------------------
// main.js does the checking; the version tag (bottom right, in the status bar) opens a
// small popover with the result (it floats over the page, so nothing shifts). The tag itself
// says when there is an update: "Update to v1.2.3", then "Updating… 40%", "Restart to update".
// Windows downloads and installs in-app. macOS downloads the .zip build and
// swaps the app bundle itself on restart; if that isn't possible the .dmg
// link is offered instead.
const IS_MAC = navigator.platform.toLowerCase().includes("mac");
const versionTags = () => [...document.querySelectorAll("button.version")];
let popAnchor = null;
let lastUpdateState = null;

function placeUpdatePop() {
  const pop = $("updatePop");
  const anchor = popAnchor && popAnchor.offsetParent ? popAnchor : versionTags().find((b) => b.offsetParent);
  if (!anchor) return;
  const r = anchor.getBoundingClientRect();
  const h = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pop.offsetWidth - 8)) + "px";
  // under the tag where there is room, above it where the tag sits at the bottom of the window
  // (the status bar: v0.15.0–0.15.3 opened the box under it, off the window, where nobody saw it)
  pop.style.top = (r.bottom + 8 + h > window.innerHeight - 8 ? Math.max(8, r.top - h - 8) : r.bottom + 8) + "px";
}
// A Walmart page on show in the right pane is a native layer: it paints over anything this
// page draws, the update box included. It is taken down while the box is open.
const nativePaneUp = () => { try { return appTab === "sheet" && !paneClosed && paneMode !== "market"; } catch { return false; } };
let popHidPane = false;
function showUpdatePop() {
  if ($("updatePop").classList.contains("hidden") && nativePaneUp()) { window.api.hideListing(); popHidPane = true; }
  $("updatePop").classList.remove("hidden");
  placeUpdatePop();
}
function hideUpdate() {
  $("updatePop").classList.add("hidden");
  if (!popHidPane) return;
  popHidPane = false;
  if (!document.querySelector(".modal-overlay:not(.hidden)")) dockListing(); // a pop-up still open keeps the pane down itself
}
// What the version tag says: the version, or the step the update is at.
let appVer = "";
function labelVersion(st) {
  const text = st?.state === "available" ? `${st.canSelfUpdate === false ? "Get" : "Update to"} v${st.version}`
    : st?.state === "downloading" ? `Updating… ${st.percent ?? 0}%`
    : st?.state === "ready" ? "Restart to update"
    : `v${st?.current || appVer || "—"}`;
  versionTags().forEach((b) => { b.textContent = text; });
}

function showUpdate(st) {
  lastUpdateState = st;
  const msg = $("updateMsg"), act = $("updateAct"), later = $("updateLater");
  // Found in the background while a Walmart page is on show: the tag says it, and the page
  // is left alone. The box opens when the tag is clicked.
  const quiet = !st.manual && $("updatePop").classList.contains("hidden") && nativePaneUp();
  const show = (text, action = "", closable = true) => {
    msg.textContent = text; act.textContent = action; later.style.display = closable ? "" : "none";
    if (!quiet) showUpdatePop();
  };
  versionTags().forEach((b) => b.classList.toggle("has-update", ["available", "downloading", "ready"].includes(st.state)));
  labelVersion(st);
  switch (st.state) {
    case "checking": if (st.manual) show("Checking for updates…", "", false); return;
    case "available":
      show(`Version ${st.version} is available (you have ${st.current}).`, st.canSelfUpdate === false ? "Download" : "Update now");
      return;
    case "downloading": show(`Downloading version ${st.version ?? ""}… ${st.percent ?? 0}%`, "", false); return;
    case "ready": show(`Version ${st.version} is ready to install.`, "Restart to update"); return;
    case "none":
      if (st.manual) { show(st.dev ? "Update checks only run in the installed app." : `You're up to date (v${st.current}).`, ""); setTimeout(() => { if (lastUpdateState === st) hideUpdate(); }, 4000); }
      return;
    case "error":
      if (st.manual || st.fromDownload) show(`Couldn't update: ${st.message}`, "Open releases page");
      return;
    default: return;
  }
}

$("updateAct").addEventListener("click", async () => {
  const st = await window.api.updateState();
  if (st.state === "ready") { await window.api.installUpdate(); return; }
  if (st.state === "available") { await window.api.downloadUpdate(); return; }
  await window.api.installUpdate(); // error state → opens the releases page
});
$("updateLater").addEventListener("click", hideUpdate);
versionTags().forEach((b) => b.addEventListener("click", (e) => {
  e.stopPropagation();
  popAnchor = b;
  if (!$("updatePop").classList.contains("hidden")) { hideUpdate(); return; }
  // an update already found, downloading or ready: show that, rather than starting the check again
  if (lastUpdateState && ["available", "downloading", "ready"].includes(lastUpdateState.state)) { showUpdate({ ...lastUpdateState, manual: true }); return; }
  window.api.checkForUpdates(true);
}));
window.addEventListener("mousedown", (e) => { if (!$("updatePop").contains(e.target) && !e.target.closest("button.version")) hideUpdate(); });
window.addEventListener("resize", () => { if (!$("updatePop").classList.contains("hidden")) placeUpdatePop(); });
window.api.onUpdateState(showUpdate);
window.api.appVersion().then((v) => { appVer = v; if (!lastUpdateState || !["available", "downloading", "ready"].includes(lastUpdateState.state)) labelVersion(null); });

// ---- find (Ctrl+F) ---------------------------------------------------------
// what a cell "contains" for search: its displayed text plus any formula
function cellSearchText(i, f) {
  if (f === "sku" || f === "itemId") return String(items[i][f] ?? "");
  const raw = getRaw(i, f);
  const formula = typeof raw === "string" && raw.trim().startsWith("=") ? raw : "";
  if (f.startsWith("c_")) {
    let shown;
    if (formula) { const v = safe(i, f); shown = Number.isFinite(v) ? String(Math.round(v * 100) / 100) : "#ERR"; }
    else shown = String(raw ?? "");
    return shown + " " + formula;
  }
  const v = safe(i, f);
  const shown = f === "change" ? chDollar(v)
    : f === "pct" ? chPct(v)
    : f === "regCom" || f === "incCom" ? comPct(v)
    : money(v);
  return shown + " " + formula;
}

function computeMatches() {
  findMatches = [];
  const t = findTerm.toLowerCase();
  if (!t) return;
  items.forEach((_, i) => {
    for (const f of FIELD_ORDER) {
      if (cellSearchText(i, f).toLowerCase().includes(t)) findMatches.push({ i, field: f });
    }
  });
}

// The search box sits in the toolbar and is always visible; Ctrl+F just
// focuses it. "Closing" clears the term and its highlights.
function openFind() {
  $("findInput").focus();
  $("findInput").select();
}

function closeFind() {
  findTerm = "";
  findIdx = -1;
  findMatches = [];
  $("findInput").value = "";
  $("findBar").classList.add("empty");
  $("findInput").blur();
  render();
}

function scrollToMatch() {
  const m = findMatches[findIdx];
  if (!m) return;
  document.querySelectorAll(".sku-row")[m.i]?.scrollIntoView({ block: "nearest" });
}

function stepFind(d) {
  if (!findMatches.length) return;
  findIdx = (findIdx + d + findMatches.length) % findMatches.length;
  render();
  scrollToMatch();
}

$("findInput").addEventListener("input", () => {
  findTerm = $("findInput").value.trim();
  $("findBar").classList.toggle("empty", !findTerm);
  findIdx = 0;
  render();
  scrollToMatch();
});
$("findInput").addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Enter") { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1); }
  else if (e.key === "Escape") closeFind();
});
$("findNext").addEventListener("click", () => stepFind(1));
$("findPrev").addEventListener("click", () => stepFind(-1));
$("findClose").addEventListener("click", closeFind);

// ---- columns / save / export -----------------------------------------------
function deleteColumn(k) {
  const col = customCols[k];
  if (!col) return;
  if (!confirm(`Delete column "${col.name}" and its values?`)) return;
  applyMutation(() => {
    for (const it of items) { if (it.custom) delete it.custom[col.key]; }
  });
  customCols.splice(k, 1);
  saveCols();
  rebuildFieldOrder();
  if (activeCell && !FIELD_ORDER.includes(activeCell.field)) activeCell = null;
  persist();
  render();
}

// window.prompt doesn't exist in Electron, so column names go through a
// small modal instead. The native Walmart pane would cover it, hence
// hide/re-dock around it like the other dialogs.
let colNameResolve = null;
function askColName(title, initial, okLabel) {
  $("colNameTitle").textContent = title;
  $("colNameOk").textContent = okLabel;
  const input = $("colNameInput");
  input.value = initial;
  window.api.hideListing();
  $("colNameModal").classList.remove("hidden");
  input.focus();
  input.select();
  return new Promise((res) => { colNameResolve = res; });
}
function settleColName(v) {
  if (!colNameResolve) return;
  $("colNameModal").classList.add("hidden");
  const res = colNameResolve;
  colNameResolve = null;
  res(v);
  dockListing();
}
$("colNameOk").addEventListener("click", () => settleColName($("colNameInput").value));
$("colNameCancel").addEventListener("click", () => settleColName(null));
$("colNameModal").addEventListener("click", (e) => {
  if (e.target.id === "colNameModal") settleColName(null);
});
$("colNameInput").addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Enter") settleColName($("colNameInput").value);
  if (e.key === "Escape") settleColName(null);
});

async function renameColumn(k) {
  const col = customCols[k];
  if (!col) return;
  const name = await askColName("Rename column", col.name, "Rename");
  if (name == null || !name.trim()) return;
  col.name = name.trim();
  saveCols();
  render();
}

$("undoBtn").addEventListener("click", () => undo());
$("redoBtn").addEventListener("click", () => redo());

// (the File/Edit/Insert menu bar was removed — the icon toolbar, keyboard
// shortcuts, and right-click menus cover all of those actions)

$("saveBtn").addEventListener("click", () => persist());
$("plFind").addEventListener("click", () => openFind());
$("plIncentive").addEventListener("click", () => openIncentiveModal());

async function exportRegular() {
  const round2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : "");
  // The exported sheet has the same layout as the app (header row 1, data from
  // row 2, same column letters), so formulas export as live spreadsheet
  // formulas: {f: "D2-C2", v: computed} cells. AVG is renamed for Excel.
  const toExcelFormula = (raw) => raw.trim().replace(/^=/, "").replace(/\bAVG\s*\(/gi, "AVERAGE(");
  const fx = (i, field) => {
    const raw = getRaw(i, field);
    return typeof raw === "string" && raw.trim().startsWith("=") ? toExcelFormula(raw) : null;
  };
  const head = ["SKU", "Item ID", "Before Price", "During Incentive", "$ Change", "% Change",
                "Regular Commission", "During Incentive Commission",
                "Cost", "Shipping", "Profit",
                ...customCols.map((c) => c.name)];
  const rows = items.map((it, i) => {
    const r = i + 2;
    const priceCell = (field) => {
      const f = fx(i, field);
      const v = round2(safe(i, field));
      return f ? { f, v } : v;
    };
    // change/pct: custom formula → that formula; hard number override → the
    // number; otherwise the built-in equation, exported live
    const changeRaw = getRaw(i, "change");
    const changeV = round2(safe(i, "change"));
    const change = fx(i, "change") ? { f: fx(i, "change"), v: changeV }
      : changeRaw != null && changeRaw !== "" ? changeV
      : { f: `D${r}-C${r}`, v: changeV };
    const pctRaw = getRaw(i, "pct");
    const pctV = Number.isFinite(safe(i, "pct")) ? Math.round(safe(i, "pct") * 10) / 10 : "";
    const pct = fx(i, "pct") ? { f: fx(i, "pct"), v: pctV }
      : pctRaw != null && pctRaw !== "" ? pctV
      : { f: `IFERROR((D${r}-C${r})/C${r}*100,0)`, v: pctV };
    const extras = customCols.map((c) => {
      const field = "c_" + c.key;
      const f = fx(i, field);
      if (f) return { f, v: round2(safe(i, field)) };
      const raw = getRaw(i, field);
      if (raw != null && raw !== "" && Number.isFinite(Number(raw))) return Number(raw);
      return raw ?? "";
    });
    // profit exports as a live formula so the sheet stays self-computing
    const profit = { f: `D${r}*(1-H${r}/100)-I${r}-J${r}`, v: round2(safe(i, "profit")) };
    return [it.sku, it.itemId, priceCell("before"), priceCell("during"), change, pct,
            priceCell("regCom"), priceCell("incCom"),
            priceCell("cost"), priceCell("shipping"), profit, ...extras];
  });
  const res = await window.api.exportSheet({ head, rows, name: "incentive-list" });
  finishExport(res, rows.length);
}

function finishExport(res, count) {
  if (res?.error) alert("Export failed: " + res.error);
  else if (res?.saved) alert(res.note || `Exported ${count} rows to:\n${res.path}`);
}

// Walmart Repricer Bulk Upload: one row per SKU, all set to the same strategy,
// The Maximum Seller Allowed Price is the During Incentive price, and the
// Minimum is $10 below that. If a row has no valid During price, or the minimum
// would drop to/below $0, Min/Max are left blank for that row.
const REPRICER_STRATEGY = "IMRAN BUY BOX";
const REPRICER_MIN_BELOW = 10;

async function exportRepricer() {
  const round2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
  const seen = new Set();
  const rows = [];
  for (let i = 0; i < items.length; i++) {
    const sku = String(items[i].sku ?? "").trim();
    if (!sku || seen.has(sku)) continue;
    seen.add(sku);
    const during = safe(i, "during");
    let min = null, max = null;
    if (Number.isFinite(during) && during - REPRICER_MIN_BELOW > 0) {
      max = round2(during);
      min = round2(during - REPRICER_MIN_BELOW);
    }
    rows.push({ sku, min, max });
  }
  if (!rows.length) { alert("No rows with a SKU to export. Repricer files are keyed on SKU."); return; }
  const res = await window.api.exportRepricer({ rows, strategy: REPRICER_STRATEGY });
  finishExport(res, rows.length);
}

// Account Manager "Item & Partner Level Comm Break" template: one row per
// Item ID with partner ID, commission rates, prices and the incentive dates.
// The template fields the sheet doesn't hold are asked for once in a small
// modal and remembered for next time.
const INC_PARTNER_ID_DEFAULT = "10001467995";
const INC_FIELDS = [["incPartnerId", "incPartnerId", INC_PARTNER_ID_DEFAULT],
                    ["incCondition", "incCondition", "1"],
                    ["incStart", "incStart", ""], ["incEnd", "incEnd", ""]];

function openIncentiveModal() {
  for (const [id, key, dflt] of INC_FIELDS) $(id).value = localStorage.getItem(key) ?? dflt;
  window.api.hideListing();
  $("incentiveModal").classList.remove("hidden");
  $("incPartnerId").focus();
}
function closeIncentiveModal() {
  $("incentiveModal").classList.add("hidden");
  dockListing();
}
async function exportIncentive() {
  const round2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
  const partnerId = $("incPartnerId").value.trim();
  if (!/^\d{1,20}$/.test(partnerId)) { alert("Partner ID must be a number."); $("incPartnerId").focus(); return; }
  const startDate = $("incStart").value, endDate = $("incEnd").value;
  if (startDate && endDate && endDate < startDate) { alert("The incentive end date is before the start date."); $("incEnd").focus(); return; }
  for (const [id, key] of INC_FIELDS) localStorage.setItem(key, $(id).value);
  const seen = new Set();
  const rows = [];
  for (let i = 0; i < items.length; i++) {
    const itemId = String(items[i].itemId ?? "").trim();
    if (!itemId || seen.has(itemId)) continue;
    seen.add(itemId);
    rows.push({
      itemId,
      regCom: round2(safe(i, "regCom")) ?? DEFAULT_REG_COM,
      incCom: round2(safe(i, "incCom")) ?? DEFAULT_INC_COM,
      before: round2(safe(i, "before")),
      during: round2(safe(i, "during")),
    });
  }
  if (!rows.length) { alert("No rows with an Item ID to export."); return; }
  closeIncentiveModal();
  const res = await window.api.exportIncentive({
    rows,
    opts: { partnerId, conditionCode: Number($("incCondition").value), startDate, endDate },
  });
  finishExport(res, rows.length);
}
$("incentiveOk").addEventListener("click", exportIncentive);
$("incentiveCancel").addEventListener("click", closeIncentiveModal);
$("incentiveModal").addEventListener("click", (e) => {
  if (e.target.id === "incentiveModal") closeIncentiveModal();
});
$("incentiveModal").addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Enter" && e.target.tagName !== "SELECT") exportIncentive();
  if (e.key === "Escape") closeIncentiveModal();
});

// Export opens a format chooser first; the Walmart pane is a native layer
// that would cover the dialog, so it hides while the modal is open.
function closeExportModal() {
  $("exportModal").classList.add("hidden");
  dockListing();
}
$("exportBtn").addEventListener("click", () => {
  if (!items.length) { alert("Nothing to export."); return; }
  window.api.hideListing();
  $("exportModal").classList.remove("hidden");
  $("exportRegular").focus(); // arrow keys and Enter work straight away
});
$("exportCancel").addEventListener("click", closeExportModal);
$("exportModal").addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeExportModal(); return; }
  // up and down move between the choices
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const picks = [...$("exportModal").querySelectorAll("button.pick")];
  const at = picks.indexOf(document.activeElement);
  e.preventDefault();
  picks[(at + (e.key === "ArrowDown" ? 1 : picks.length - 1)) % picks.length].focus();
});
$("exportModal").addEventListener("click", (e) => {
  if (e.target.id === "exportModal") closeExportModal();
});
$("exportRegular").addEventListener("click", () => { closeExportModal(); exportRegular(); });
$("exportRepricer").addEventListener("click", () => { closeExportModal(); exportRepricer(); });
$("exportIncentive").addEventListener("click", () => { $("exportModal").classList.add("hidden"); openIncentiveModal(); });

// ---- import ----------------------------------------------------------------
// The Import button opens an instructions dialog first; "Choose file…" runs
// the actual import. The Walmart pane is a native layer that would cover the
// dialog, so it hides while the dialog is open and comes back after.
function openImportModal() {
  window.api.hideListing();
  $("importModal").classList.remove("hidden");
}
function closeImportModal() {
  $("importModal").classList.add("hidden");
  dockListing();
}
$("importBtn").addEventListener("click", openImportModal);
$("importTemplate").addEventListener("click", async (e) => {
  e.preventDefault();
  const res = await window.api.saveImportTemplate();
  if (res?.error) alert("Couldn't save the template: " + res.error);
});
$("importCancel").addEventListener("click", closeImportModal);
$("importModal").addEventListener("click", (e) => {
  if (e.target.id === "importModal") closeImportModal();
});
let pendingImportRows = null;

// mode: "append" | "replace" | null (cancel)
function finishImport(mode) {
  const rows = pendingImportRows || [];
  pendingImportRows = null;
  $("importChoiceModal").classList.add("hidden");
  if (!mode || !rows.length) { closeImportModal(); return; }
  let added = rows.length;
  let skipped = 0;
  let kept = 0;
  cacheBuyBoxes(); // the rows about to go still hold reads worth keeping
  applyMutation(() => {
    if (mode === "replace") {
      kept = restoreBuyBoxes(rows);
      items = rows;
      selected = -1;
      activeCell = null;
      $("slotPlaceholder").style.display = "";
    } else {
      // add to bottom, skipping rows already in the table: same SKU + item ID,
      // or same SKU when either side has no item ID yet
      const key = (r) => `${r.sku} ${r.itemId}`;
      const seen = new Set(items.map(key));
      const skus = new Set(items.map((r) => r.sku));
      const skusNoId = new Set(items.filter((r) => !r.itemId).map((r) => r.sku));
      const dup = (r) => seen.has(key(r)) || skusNoId.has(r.sku) || (!r.itemId && skus.has(r.sku));
      const fresh = rows.filter((r) => !dup(r));
      added = fresh.length;
      skipped = rows.length - fresh.length;
      kept = restoreBuyBoxes(fresh);
      items.push(...fresh);
      // a labeled Stock column updates matched rows even when the row itself
      // was skipped as a duplicate
      const byKey = new Map(items.map((r) => [key(r), r]));
      const bySku = new Map(items.map((r) => [r.sku, r]));
      for (const r of rows) {
        if (!Number.isFinite(r.stock)) continue;
        const t = byKey.get(key(r)) || bySku.get(r.sku);
        if (t) t.stock = r.stock;
      }
    }
    organizeItems(); // file the new rows into their catalog groups
  });
  persist();
  render();
  closeImportModal(); // restores the Walmart pane if a row is still selected
  const keptNote = kept ? ` ${kept} of them already have a scanned buy box; Scan will only visit the rest.` : "";
  if (mode === "append") {
    alert((skipped
      ? `Added ${added} new row${added === 1 ? "" : "s"}. Skipped ${skipped} already in the table.`
      : `Added ${added} row${added === 1 ? "" : "s"}.`) + keptNote);
  } else if (kept) {
    alert(`Replaced the table with ${rows.length} row${rows.length === 1 ? "" : "s"}.${keptNote}`);
  }
}

$("importChoiceCancel").addEventListener("click", () => finishImport(null));
$("importAppend").addEventListener("click", () => finishImport("append"));
$("importReplace").addEventListener("click", () => finishImport("replace"));
$("importChoiceModal").addEventListener("click", (e) => {
  if (e.target.id === "importChoiceModal") finishImport(null);
});

$("importChoose").addEventListener("click", async () => {
  $("importModal").classList.add("hidden");
  const res = await window.api.importSheet();
  if (!res || res.canceled) { closeImportModal(); return; }
  if (res.error) { alert("Import failed: " + res.error); closeImportModal(); return; }
  if (res.costs) { openCostModal(res.costs, res.file); return; } // a cost sheet: it fills in costs, never rows
  const rows = res.rows || [];
  if (!rows.length) {
    alert("No usable rows found. Only SKU (column A) is required.");
    closeImportModal();
    return;
  }
  pendingImportRows = rows;
  if (!items.length) { finishImport("replace"); return; } // empty table — just load it
  $("importChoiceMsg").textContent =
    `Found ${rows.length} row${rows.length === 1 ? "" : "s"} in the file. ` +
    `Add them under the current ${items.length} rows (duplicates are skipped), or replace the whole table?`;
  $("importChoiceModal").classList.remove("hidden");
});

// ---- costs from another app's sheet -------------------------------------------
// DWS Stock exports its Walmart channel SKUs with a Cost column. Each row here whose SKU is in
// that sheet (upper and lower case count as the same) takes the sheet's cost. A row the sheet
// has no cost for keeps the one it has. Nothing changes until Fill is pressed; Ctrl+Z undoes it.
let costPlan = null;
function costPlanFor(costs) {
  const bySku = new Map();
  for (const c of costs || []) {
    const k = String(c?.sku ?? "").trim().toUpperCase();
    if (!k) continue;
    const had = bySku.get(k);
    if (!had || (had.cost == null && c.cost != null)) bySku.set(k, c);
  }
  const plan = { fresh: [], changed: [], same: 0, blank: 0, absent: 0, inFile: bySku.size };
  items.forEach((it, i) => {
    const k = String(it.sku ?? "").trim().toUpperCase();
    if (!k) return;
    const c = bySku.get(k);
    if (!c) { plan.absent++; return; }
    if (c.cost == null) { plan.blank++; return; }
    const now = safe(i, "cost");
    if (!(now > 0)) plan.fresh.push([i, c.cost]);
    else if (Math.abs(now - c.cost) < 0.005) plan.same++;
    else plan.changed.push([i, c.cost]);
  });
  return plan;
}
function openCostModal(costs, file) {
  const p = (costPlan = costPlanFor(costs));
  const n = p.fresh.length + p.changed.length;
  const row = (label, count, cls = "") => `<div class="cost-row ${cls}${count ? "" : " zero"}"><span>${label}</span><b>${count}</b></div>`;
  $("costFile").textContent = `${String(file || "").split(/[\\/]/).pop()} · ${p.inFile} SKU${p.inFile === 1 ? "" : "s"}`;
  $("costRows").innerHTML = row("New costs", p.fresh.length, "go") + row("Changed costs", p.changed.length, "go")
    + row("Same as now", p.same) + row("No cost in the file", p.blank) + row("Not in the file", p.absent);
  $("costNote").textContent = n ? "Ctrl+Z undoes it." : p.same ? "Your costs already match this file." : "None of your SKUs with a cost are in this file.";
  $("costOk").textContent = n ? `Fill ${n} cost${n === 1 ? "" : "s"}` : "Nothing to fill";
  $("costOk").disabled = !n;
  window.api.hideListing();
  $("importModal").classList.add("hidden");
  $("costModal").classList.remove("hidden");
  (n ? $("costOk") : $("costCancel")).focus();
}
function closeCostModal() {
  costPlan = null;
  $("costModal").classList.add("hidden");
  dockListing();
}
function fillCosts() {
  const p = costPlan;
  if (!p) return;
  const all = [...p.fresh, ...p.changed];
  applyMutation(() => { for (const [i, cost] of all) if (items[i]) items[i].cost = cost; });
  persist();
  render();
  closeCostModal();
  if (typeof actAdd === "function") actAdd({ type: "import", sku: "costs", text: `${all.length} sku${all.length === 1 ? "" : "s"} filled${p.changed.length ? ` · ${p.changed.length} changed` : ""}`, result: "DONE" });
  if (typeof renderMarket === "function") renderMarket();
}
// Tools › Import costs: straight to the file
async function importCostsFile() {
  const res = await window.api.importCosts();
  if (!res || res.canceled) return;
  if (res.error) { alert("Import failed: " + res.error); return; }
  openCostModal(res.costs || [], res.file);
}
$("costOk").addEventListener("click", fillCosts);
$("costCancel").addEventListener("click", closeCostModal);
$("costModal").addEventListener("click", (e) => { if (e.target.id === "costModal") closeCostModal(); });
$("costModal").addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") closeCostModal(); });
$("mCostBtn").addEventListener("click", importCostsFile);
$("plCostBtn").addEventListener("click", importCostsFile);

// ---- keyboard: Sheets-style cell interaction --------------------------------
// With a cell focused: type to replace, Enter/F2 to edit, Delete to clear,
// arrows to move between cells. With no cell focused: ↑/↓ (or j/k) step
// through rows and load their listings.
window.addEventListener("keydown", (e) => {
  if (e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT") return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (activeCell) {
    const { i, field } = activeCell;
    if (e.key === "Escape") { activeCell = null; render(); return; }
    if (e.key === "Enter" && field === "before" && beforeSuggestion(i) != null) {
      e.preventDefault(); applyBeforeSuggestion(i); return; // accept the floor-price suggestion
    }
    if (e.key === "Enter" || e.key === "F2") { e.preventDefault(); editActive(); return; }
    if (e.key === "Delete" || e.key === "Backspace") {
      if (isEditableField(field)) {
        e.preventDefault();
        applyMutation(() => setCell(i, field, ""));
        persist();
        render();
      }
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const ni = Math.min(items.length - 1, Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1)));
      activeCell = { i: ni, field };
      ensureRowVisible(ni);
      render();
      document.querySelectorAll(".sku-row")[ni]?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      const ord = visibleOrder();
      const ni = ord.indexOf(field) + (e.key === "ArrowRight" ? 1 : -1);
      if (ni >= 0 && ni < ord.length) {
        activeCell = { i, field: ord[ni] };
        render();
      }
      return;
    }
    if (e.key.length === 1) { e.preventDefault(); editActive(e.key); return; }
    return;
  }
  if (e.key === "ArrowDown" || e.key === "j") { e.preventDefault(); select(selected < 0 ? 0 : selected + 1); }
  if (e.key === "ArrowUp" || e.key === "k") { e.preventDefault(); select(selected <= 0 ? 0 : selected - 1); }
});

load();
