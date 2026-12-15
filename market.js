// Market tab — Walmart buy box and Amazon buy box side by side, per SKU.
//
// The scan is a full buy box check of the price list's rows: every listing's
// whole seller list with shipping, a screenshot of it, and after the scan a
// results file for other apps. It repeats every few hours. Min / max price
// and inventory come from the Walmart API when keys are saved.
//
//   it.amz = [{ asin, title, price, prime, seller, offers, at, manual, failed, robot }]
//   manual: the price was typed by hand and is never overwritten by a scan.

// ---- tab switching -----------------------------------------------------------
let appTab = { market: "market", repricer: "market", comp: "comp" }[localStorage.getItem("appTab")] || "sheet"; // the Repricer tab is gone: its settings live in the Market tab
const inMarket = () => appTab === "market";

// The sheet's own docking must stay quiet while the Market tab is up: the
// native Walmart pane would otherwise paint over the market table.
const baseDockListing = dockListing;
dockListing = function () {
  if (appTab !== "sheet") { paneMarketOff(); window.api.hideListing(); return; }
  if (mktPane()) {
    window.api.hideListing();
    $("slotPlaceholder").style.display = "none";
    // a Walmart page still loading never reports "done" once its pane is hidden: take its spinner down here
    $("loadingOverlay").classList.add("hidden");
    paneMarketShow();
    return;
  }
  paneMarketOff();
  baseDockListing();
};
const baseRender = render;
render = function () {
  factsMemo = new Map();
  try { baseRender(); } finally { factsMemo = null; }
  if (inMarket()) renderMarket();
  else if (mktPane()) { if (!rpTyping()) paneMarketDraw(); }
  else paneMarketOff(); // the pane was closed, or switched back to the Walmart page
};

// The sheet's right-hand pane can show the selected row's Market scan instead
// of the Walmart page (the third button on the pane's switch). The Market
// section is laid over the pane's slot, with only its SKU panel showing.
const mktPane = () => appTab === "sheet" && paneMode === "market" && !paneClosed;
function paneMarketOff() {
  if (!document.body.classList.contains("pane-mkt")) return;
  document.body.classList.remove("pane-mkt", "pane-mkt-narrow");
  const st = $("market").style;
  st.left = st.top = st.width = st.height = "";
}
function paneMarketShow() {
  const b = slotBounds();
  Object.assign($("market").style, { left: b.x + "px", top: b.y + "px", width: b.width + "px", height: b.height + "px" });
  document.body.classList.add("pane-mkt");
  document.body.classList.toggle("pane-mkt-narrow", b.width < 880);
  paneMarketDraw();
}
function paneMarketDraw() {
  if (mSelected !== selected) { mSelected = selected; mEditing = null; }
  factsMemo = new Map();
  try { renderPanel(); } finally { factsMemo = null; }
}

let tabSwap = 0;
function setTab(t) {
  const next = ["market", "repricer", "comp"].includes(t) ? t : "sheet";
  if (next !== "sheet" && appTab === "sheet" && document.body.classList.contains("pane-shown-once")) {
    // hide the native Walmart page first, draw the new tab a frame later
    const my = ++tabSwap;
    window.api.hideListing();
    requestAnimationFrame(() => requestAnimationFrame(() => { if (my === tabSwap) setTabNow(next); }));
    return;
  }
  tabSwap++;
  setTabNow(next);
}
function setTabNow(t) {
  paneMarketOff();
  toolsHide(); // the Tools menu does not follow you to another tab
  appTab = ["market", "repricer", "comp"].includes(t) ? t : "sheet";
  localStorage.setItem("appTab", appTab);
  // the Competitors tab lives inside the Market section: same header, its own body
  document.body.classList.toggle("market-mode", inMarket() || appTab === "comp");
  document.body.classList.toggle("comp-mode", appTab === "comp");
  document.body.classList.toggle("repricer-mode", appTab === "repricer");
  if (typeof applyView === "function") applyView();
  document.querySelectorAll(".app-tabs .app-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === appTab));
  if (inMarket()) {
    window.api.hideListing();
    renderMarket();
  } else if (appTab === "comp") {
    window.api.hideListing();
    hideAmazonPage();
    if (typeof renderCompetitors === "function") renderCompetitors(); // (its script loads after this one)
  } else if (appTab === "repricer") {
    window.api.hideListing();
    hideAmazonPage();
    if (typeof renderRepricerTab === "function") renderRepricerTab(); // (its script loads after this one)
  } else {
    hideAmazonPage();
    document.body.classList.add("pane-shown-once");
    render();
    // the sheet is drawn first; the Walmart page comes back over its own pane a frame later
    requestAnimationFrame(() => { if (appTab === "sheet") dockListing(); });
  }
}
document.querySelectorAll(".app-tabs .app-tab").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));

// ---- state -------------------------------------------------------------------
let mSelected = -1;      // index into items
let mFilter = "all";      // all | lost | won | oos | missed (the chips beside the search box)
let mSearch = "";
let mEditing = null;      // { i, k } — Amazon listing whose price is being typed
let mStoreEditing = false; // the store-name line is a field
let mScan = { running: false, done: 0, total: 0, current: "", stop: false, startedAt: 0, feed: [] };
// a paused full scan: { ids: [still to read], total, scanId, usedApi, startedAt, partial }. Kept in
// localStorage, so Resume is still there after the app is closed and opened again.
let mResume = (() => {
  try {
    const r = JSON.parse(localStorage.getItem("marketResume") || "null");
    return r && Array.isArray(r.ids) && r.ids.length && r.ids.every((x) => typeof x === "string") && r.total >= r.ids.length ? r : null;
  } catch { return null; }
})();
function setResume(r) {
  mResume = r || null;
  try { if (mResume) localStorage.setItem("marketResume", JSON.stringify(mResume)); else localStorage.removeItem("marketResume"); } catch { /* storage full: the pause lasts while the app is open */ }
}
// The order a full scan reads the listings in: every row with an Item ID, in price-list order,
// each item once. A listing's number in a scan ("41 of 197") is its place in this list.
const scanOrder = () => [...new Set(items.map((_, i) => i).filter(inScope).map((i) => idOf(items[i])))];
let mNotice = "";         // why the last scan paused (robot check), shown where the last-scan line is
let mLastScan = Number(localStorage.getItem("marketLastScan")) || 0;
let mLastScanMs = Number(localStorage.getItem("marketLastScanMs")) || 0;
const AMZ_PAUSE_MS = [2000, 3500]; // breathing room between Amazon pages (random in this range)
const WM_PAUSE_MS = 400;
// Agents: how many listings a scan reads at the same time, each in a hidden view of its own
// (the slider in the Scan box, kept between launches). They start a moment apart, so their
// pages don't all load in the same instant.
const SCAN_AGENTS_MAX = 6;
const READ_BACKSTOP_MS = 200000; // the reader's own limit is 150 s
const AGENT_STAGGER_MS = 2500;
let scanAgents = Math.min(SCAN_AGENTS_MAX, Math.max(1, Math.round(Number(localStorage.getItem("marketScanAgents")) || 1)));
// what the agents are reading right now (one entry per busy agent)
const scanNow = () => (mScan.running && mScan.reading ? [...mScan.reading.values()] : []);
const scanIsReading = (id) => scanNow().some((n) => n.id === id);

// Walmart Marketplace API (Pricing Insights). When keys are saved, the scan
// first pulls every SKU's buy box, win rate and suggested price in one batched
// call. Every listing's page is still read, since only the page names who
// holds the buy box.
let apiSettings = { clientId: "", env: "production", hasSecret: false, lastScan: null };
// The Walmart API is switched off: the buy box check reads everything it needs
// from the listings, and the keys dialog is no longer reachable. Keys saved
// earlier stay on disk, unused; API numbers kept from older scans are not shown.
const apiReady = () => false;
// Keys are saved (they are used for one thing: which listings have a Walmart-funded incentive).
const keysReady = () => !!(apiSettings.clientId && apiSettings.hasSecret);

// ---- Walmart-funded incentives -----------------------------------------------------
// From Walmart's price-incentives API (main process). A row is matched by its
// SKU; an incentive that names no SKU is matched by item ID. "enrolled" is an
// incentive in effect (the Funded label); "eligible" is one the item could get.
let wf = { at: 0, bySku: new Map(), byId: new Map(), error: null, errorAt: null, running: false, note: "" };
function setIncentives(d) {
  const bySku = new Map(), byId = new Map();
  for (const x of Array.isArray(d?.items) ? d.items : []) {
    const k = String(x.sku ?? "").trim().toLowerCase();
    const map = k ? bySku : byId, key = k || String(x.itemId ?? "").trim();
    if (!key) continue;
    const have = map.get(key);
    if (!have || (have.status !== "enrolled" && x.status === "enrolled")) map.set(key, x); // an incentive in effect wins
  }
  wf = { ...wf, at: d?.at || 0, bySku, byId, error: d?.error || null, errorAt: d?.errorAt || null };
}
const wfOf = (it) => wf.bySku.get(String(it?.sku ?? "").trim().toLowerCase()) || wf.byId.get(String(it?.itemId ?? "").trim()) || null;
const wfLoaded = () => wf.at > 0;
// The price after the incentive, when Walmart gives one below the offer price.
const wfAfter = (x) => (x && x.incentivePrice > 0 && (!(x.price > 0) || x.incentivePrice < x.price - 0.005) ? x.incentivePrice : null);
const shortDate = (t) => new Date(t).toLocaleDateString([], { month: "short", day: "numeric" });
function wfCell(x) {
  if (!x) return `<span class="m-muted">—</span>`;
  if (x.status !== "enrolled") return `<span class="m-pill wf dim" title="Eligible for a Walmart-funded incentive, not in effect">Eligible</span>`;
  const after = wfAfter(x);
  const tip = `Walmart-funded incentive${x.start ? ` · since ${shortDate(x.start)}` : ""}${x.end ? ` · until ${shortDate(x.end)}` : ""}`;
  return `<span class="m-pill wf" title="${esc(tip)}">Funded</span>${after ? `<b>${fmt(after)}</b>${x.price > 0 ? `<s>${fmt(x.price)}</s>` : ""}` : x.end ? `<span class="m-muted">until ${shortDate(x.end)}</span>` : ""}`;
}
let wfRefreshing = null;
function refreshIncentives() {
  if (wfRefreshing) return wfRefreshing;
  if (!keysReady()) return Promise.resolve({ ok: false, error: "Add your Walmart API keys first." });
  wf.running = true; wf.note = "Reading Walmart-funded items…";
  renderIncState();
  wfRefreshing = window.api.incentivesRefresh().catch((e) => ({ ok: false, error: String(e?.message || e) })).then((d) => {
    wfRefreshing = null;
    wf.running = false; wf.note = "";
    if (d && Array.isArray(d.items)) setIncentives(d); else wf.error = d?.error || "The list couldn't be read.";
    renderIncState();
    renderMarket();
    return d;
  });
  return wfRefreshing;
}
window.api.onIncentivesProgress?.((text) => { wf.note = text; renderIncState(); });
function renderIncState() {
  const el = $("incState");
  if (!el) return;
  const funded = [...wf.bySku.values(), ...wf.byId.values()].filter((x) => x.status === "enrolled").length;
  const onList = items.filter((it) => idOf(it) && wfOf(it)?.status === "enrolled").length;
  el.textContent = wf.running ? (wf.note || "Reading…")
    : !keysReady() ? "Marks the listings that have a Walmart-funded incentive. Needs your Walmart API keys."
    : wf.error ? `Couldn't read the list${wfLoaded() ? ` (showing the one from ${when(wf.at)})` : ""}: ${wf.error}`
    : wfLoaded() ? `${funded} item${funded === 1 ? "" : "s"} with an incentive in effect, ${onList} on your price list · read ${when(wf.at)}`
    : "Not read yet.";
  el.classList.toggle("m-warn", !wf.running && !!wf.error);
  $("incRefresh").disabled = wf.running || !keysReady();
}

// ---- buy box check: settings ------------------------------------------------------
// Settings live in the main process (userData); this is the renderer's copy.
let bbx = { settings: { scheduleOn: false, everyHours: 3, shots: true, keepScans: 24 } };
let bbxLoaded = false;
// The repricer's numbers for a row, from the Walmart API's answer for the SKU
// (the scan asks for it when keys are saved): price, min, max, inventory, status.
function rpOf(it) {
  const a = apiOf(it);
  if (!a || (a.repricerMin == null && a.repricerMax == null && a.inventory == null && a.currentPrice == null)) return null;
  return { price: a.currentPrice, min: a.repricerMin, max: a.repricerMax, inventory: a.inventory, status: a.repricerStatus || null, strategy: a.repricerStrategy || null };
}
// The rows a scan visits: every row with an Item ID.
const inScope = (i) => !!String(items[i]?.itemId ?? "").trim();
const round2m = (n) => Math.round(n * 100) / 100;
const fileUrl = (f) => { let u = String(f).replace(/\\/g, "/"); if (!u.startsWith("/")) u = "/" + u; return "file://" + encodeURI(u).replace(/#/g, "%23").replace(/\?/g, "%3F"); };

const esc = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const idOf = (it) => String(it?.itemId ?? "").trim();
const fmt = (n) => (Number.isFinite(n) && n > 0 ? "$" + money(n) : "—");
const when = (t) => {
  if (!t) return "";
  const d = new Date(t), now = new Date();
  const hm = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === now.toDateString() ? hm : d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + hm;
};

// ---- Linnworks mapping -----------------------------------------------------------
// Several Walmart SKUs can be one product in Linnworks (one inventory SKU,
// many channel SKUs). With the mapping imported, those rows form a group:
// one set of Amazon links shared by every row in it (mirrored onto each row
// so nothing is lost if a row is deleted), and one parent line in the table.
let lwMap = {};   // walmart channel SKU (lower-case) → Linnworks inventory SKU
let lwMeta = null; // { file, at, pairs, inv }
try { lwMap = JSON.parse(localStorage.getItem("lwMap") || "{}") || {}; } catch { lwMap = {}; }
try { lwMeta = JSON.parse(localStorage.getItem("lwMeta") || "null"); } catch { lwMeta = null; }
const lwOf = (it) => lwMap[String(it?.sku ?? "").trim().toLowerCase()] || null;
const groupKey = (i) => lwOf(items[i]) || String(items[i].sku ?? "").trim() || idOf(items[i]);
const groupMembers = (i) => { const k = groupKey(i); return items.map((_, j) => j).filter((j) => idOf(items[j]) && groupKey(j) === k); };
// copy row i's Amazon links onto every other row of its group
function syncAmz(i) {
  const src = Array.isArray(items[i]?.amz) ? items[i].amz : [];
  for (const j of groupMembers(i)) if (j !== i) items[j].amz = src.map((a) => ({ ...a }));
}
// after a mapping import: every group shares the union of its rows' links
function mergeGroupAmz() {
  const seen = new Set();
  for (let i = 0; i < items.length; i++) {
    if (!idOf(items[i])) continue;
    const k = groupKey(i);
    if (seen.has(k)) continue;
    seen.add(k);
    const members = groupMembers(i);
    if (members.length < 2) continue;
    const union = [];
    for (const j of members) for (const a of amzList(items[j])) {
      const dup = union.find((u) => (a.asin && u.asin === a.asin) || (!a.asin && !u.asin && a.manual && u.manual && u.price === a.price));
      if (!dup) union.push({ ...a });
      else if ((a.at || 0) > (dup.at || 0)) Object.assign(dup, a); // keep the freshest read
    }
    for (const j of members) items[j].amz = union.map((a) => ({ ...a }));
  }
}

// ---- stock from Linnworks ---------------------------------------------------------
// How many units Linnworks holds for a row, read through the Linnworks API (main
// process, read-only). Stock lives on the Linnworks SKU: a row is looked up by the
// Linnworks SKU its Walmart SKU is mapped to (the mapping above), or by its own SKU
// where there is no mapping; a SKU that isn't a Linnworks inventory SKU is found among the
// items' channel SKUs (Linnworks' own Channel SKU tab, read by linnworks.js), so Walmart SKUs that are one Linnworks item show one
// shared number. "Available" is Linnworks' figure: the stock level less open orders.
let stk = { settings: { appId: "", hasSecret: false, hasToken: false, auto: true, everyMin: 15, lowAt: 0 },
  at: 0, bySku: new Map(), missing: new Set(), error: null, errorAt: null, running: false, askedAt: 0 };
const stkReady = () => !!(stk.settings.appId && stk.settings.hasSecret && stk.settings.hasToken);
const stkSkuOf = (it) => String(lwOf(it) || it?.sku || "").trim(); // the Linnworks SKU a row's stock is read by
function setStock(d) {
  stk = { ...stk, at: d?.at || 0, bySku: new Map(Object.entries(d?.bySku || {})), missing: new Set(Array.isArray(d?.missing) ? d.missing : []), error: d?.error || null, errorAt: d?.errorAt || null };
}
// What is known of a row's stock: null (Linnworks isn't connected), { state: "none" } (not read
// yet), { state: "missing" } (no Linnworks item has that SKU), or { state: "ok" } with the numbers.
// Low is at or under the item's Minimum level in Linnworks, or the number set in the Linnworks box.
function stkOf(it) {
  if (!stkReady()) return null;
  const sku = stkSkuOf(it), k = sku.toLowerCase();
  const s = k ? stk.bySku.get(k) : null;
  if (s) return { state: "ok", sku: s.invSku || sku, ...s, low: s.available > 0 && s.available <= Math.max(stk.settings.lowAt || 0, s.minimum || 0) };
  return { state: !k || stk.missing.has(k) ? "missing" : "none", sku };
}
// The list's Stock cell: available stock, amber when low, red at nothing, a dash when Linnworks has no such SKU.
function stkCell(it) {
  const sk = stkOf(it);
  if (!sk) return `<span class="n st x"></span>`;
  if (sk.state !== "ok") return `<span class="n st x" title="${sk.state === "missing" ? "No Linnworks item has this SKU" : "Not read from Linnworks yet"}">${sk.state === "missing" ? "—" : "·"}</span>`;
  const via = sk.sku.toLowerCase() !== String(it.sku ?? "").trim().toLowerCase() ? ` (${esc(sk.sku)})` : "";
  return `<span class="n st ${sk.available <= 0 ? "bad" : sk.low ? "warn" : ""}" title="Available in Linnworks${via} · stock level ${sk.level} · in open orders ${sk.inOrders} · due ${sk.due}">${sk.available}</span>`;
}
// Fresh numbers into the list as it stands, for when the listing's boxes must be left alone (a value is being typed).
function renderStkCells() {
  document.querySelectorAll("#mTbody .wb-row[data-i]").forEach((tr) => {
    const it = items[Number(tr.dataset.i)], old = tr.querySelector(".st");
    if (it && old) old.outerHTML = stkCell(it);
  });
}
// the stock failed to read since the last good numbers
const stkStale = () => !!stk.error && (stk.errorAt || 0) >= stk.at;
const stkAgo = (t) => { const m = Math.floor((Date.now() - t) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : when(t); };
const stkSkus = () => { const seen = new Set(), out = []; for (const it of items) { const s = idOf(it) ? stkSkuOf(it) : ""; if (s && !seen.has(s.toLowerCase())) { seen.add(s.toLowerCase()); out.push(s); } } return out; };
let stkRefreshing = null;
function refreshStock() {
  if (stkRefreshing) return stkRefreshing;
  if (!stkReady()) return Promise.resolve({ ok: false, error: "Add your Linnworks keys first." });
  const skus = stkSkus();
  if (!skus.length) return Promise.resolve({ ok: false, error: "There are no SKUs to look up yet." });
  stk.running = true; stk.askedAt = Date.now();
  renderStkState(); renderStkCard();
  stkRefreshing = window.api.stockRefresh(skus).catch((e) => ({ ok: false, error: String(e?.message || e) })).then((d) => {
    stkRefreshing = null;
    stk.running = false;
    if (d && d.bySku) setStock(d); else { stk.error = d?.error || "Linnworks couldn't be read."; stk.errorAt = Date.now(); }
    renderStkState();
    // a read that ends while a value is being typed on the listing leaves its boxes (and the caret) alone
    if (inMarket() && rpTyping()) renderStkCells(); else renderMarket();
    renderStkCard();
    return d;
  });
  return stkRefreshing;
}
// Read again on the schedule set in the Linnworks box, and soon after a row turns up that the
// last read didn't ask about (a new SKU, a new mapping). After a failed read the wait is longer.
setInterval(() => {
  if ($("mStkCard") && !stk.running) renderStkCard(); // keeps "5 min ago" true
  if (!stkReady() || stk.running || document.hidden) return;
  const age = Date.now() - Math.max(stk.at, stk.errorAt || 0, stk.askedAt);
  const unknown = items.some((it) => idOf(it) && stkOf(it)?.state === "none");
  if ((stk.settings.auto && age > stk.settings.everyMin * 60000) || (unknown && age > (stkStale() ? 5 : 1) * 60000)) refreshStock();
}, 30000);
// the line in Scan settings
function renderStkState() {
  const el = $("stkRowState");
  if (!el) return;
  const rows = items.filter(idOf), found = rows.filter((it) => stkOf(it)?.state === "ok").length;
  el.textContent = stk.running ? "Reading Linnworks…"
    : !stkReady() ? "Shows how much stock you have for each SKU. Needs your Linnworks API keys."
    : stkStale() ? `Couldn't read Linnworks${stk.at ? ` (showing the numbers from ${when(stk.at)})` : ""}: ${stk.error}`
    : stk.at ? `${found} of ${rows.length} listings found in Linnworks · read ${when(stk.at)}${stk.settings.auto ? ` · again every ${stk.settings.everyMin} min` : ""}`
    : "Not read yet.";
  el.classList.toggle("m-warn", !stk.running && stkReady() && stkStale());
  $("stkRefresh").disabled = stk.running || !stkReady();
}
// A Linnworks SKU typed for a Walmart SKU that no Linnworks item answered to. It is kept with
// the imported mapping (and apart from it, so a later import that doesn't cover the SKU keeps it).
let lwPick = {};
try { lwPick = JSON.parse(localStorage.getItem("lwPick") || "{}") || {}; } catch { lwPick = {}; }
function pickLwSku(it, typed) {
  const k = String(it?.sku ?? "").trim().toLowerCase(), v = String(typed ?? "").trim();
  if (!k) return;
  if (v && v.toLowerCase() !== k) { lwPick[k] = v; lwMap[k] = v; } else { delete lwPick[k]; delete lwMap[k]; }
  localStorage.setItem("lwPick", JSON.stringify(lwPick));
  localStorage.setItem("lwMap", JSON.stringify(lwMap));
  mergeGroupAmz();
  saveQuiet();
}
// The Stock box on a listing (under Sellers).
let stkPickRow = -1, stkPickDraft = ""; // the row whose "which Linnworks SKU is this" line is open, and what is typed there
function renderStkCard() {
  const box = $("mStkCard");
  if (!box) return;
  const it = items[mSelected];
  if (!it) { box.innerHTML = ""; return; }
  const stkPicking = stkPickRow === mSelected;
  if (stkPicking && box.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return; // a SKU is being typed
  const s = stkOf(it);
  const src = !stkReady() ? `<i class="dot off"></i>Linnworks not connected`
    : stk.running ? `<i class="dot busy"></i>Reading Linnworks…`
    : stkStale() ? `<i class="dot bad"></i>${stk.at ? `Couldn't refresh · from ${when(stk.at)}` : "Couldn't read Linnworks"}`
    : stk.at ? `<i class="dot"></i>Linnworks · ${stkAgo(stk.at)}` : `<i class="dot off"></i>Linnworks · not read yet`;
  const srcTip = !stkReady() ? "Add your Linnworks keys" : stkStale() ? `${stk.error} Click to try again.` : "Read Linnworks again now";
  const pickRow = (label) => stkPicking
    ? `<span class="d-stk-pick"><input id="mStkPickIn" type="text" value="${esc(stkPickDraft)}" placeholder="Linnworks SKU" aria-label="Linnworks SKU for this listing" spellcheck="false" /><button type="button" id="mStkPickSave">Save</button><button type="button" id="mStkPickCancel">Cancel</button></span>`
    : `<a href="#" id="mStkPick">${label}</a>`;
  let body;
  if (!s) body = `<div class="d-stk-none">Add your Linnworks keys under <a href="#" id="mStkKeys">Settings</a> to see stock here.</div>`;
  else if (s.state === "none") body = `<div class="d-stk-none">${stk.running ? "Reading…" : stkStale() ? esc(stk.error) : "Not read yet."}</div>`;
  else if (s.state === "missing") body = `<div class="d-stk-none">${s.sku ? `No Linnworks item has the SKU <b>${esc(s.sku)}</b>.` : "This row has no SKU."} ${it.sku ? pickRow("Pick the item…") : ""}</div>`;
  else {
    const kind = s.available <= 0 ? "bad" : s.low ? "warn" : "ok";
    // one line: what can be sold. Open orders and due only when there are any;
    // the Linnworks SKU and stock level are in the line's tooltip, the pencil picks another.
    const extra = [s.inOrders ? `${s.inOrders} in open orders` : "", s.due ? `${s.due} due` : ""].filter(Boolean).join(" · ");
    const tag = kind === "ok" ? "" : `<span class="d-pf-tag ${kind}">${kind === "bad" ? "Out of stock" : "Low"}</span>`;
    const chg = stkPicking ? "" : `<a href="#" id="mStkPick" class="d-stk-chg" title="Change Linnworks SKU (now ${esc(s.sku)})" aria-label="Change Linnworks SKU"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L18.5 9.5a2.1 2.1 0 0 0-4-4L4 16v4zM13.5 6.5l4 4"/></svg></a>`;
    body = `<div class="d-stk-top" title="Linnworks SKU ${esc(s.sku)} · stock level ${s.level}"><b class="v ${kind === "ok" ? "" : kind}">${s.available}</b><small>available${extra ? ` · ${extra}` : ""}</small><span class="d-stk-end">${tag}${chg}</span></div>
      ${s.locations.length > 1 ? `<div class="d-stk-loc">${s.locations.map((l) => `<span title="Stock level ${l.level} · in open orders ${l.inOrders} · due ${l.due}">${esc(l.name)}<b>${l.available}</b></span>`).join("")}</div>` : ""}
      ${stkPicking ? `<div class="d-stk-loc"><span>Linnworks SKU</span>${pickRow("")}</div>` : ""}`;
  }
  box.innerHTML = `<div class="d-card-head"><h4>Stock</h4><button type="button" class="d-stk-src" id="mStkSrc" title="${esc(srcTip)}">${src}</button></div>${body}`;
  $("mStkSrc").addEventListener("click", () => { if (stkReady()) refreshStock(); else openStkModal(); });
  $("mStkKeys")?.addEventListener("click", (e) => { e.preventDefault(); openStkModal(); });
  $("mStkPick")?.addEventListener("click", (e) => { e.preventDefault(); stkPickRow = mSelected; stkPickDraft = lwOf(it) || (s?.state === "missing" ? "" : s?.sku) || ""; renderStkCard(); setTimeout(() => { $("mStkPickIn")?.focus(); $("mStkPickIn")?.select(); }, 20); });
  $("mStkPickIn")?.addEventListener("input", (e) => { stkPickDraft = e.target.value; });
  const done = (save) => {
    const typed = $("mStkPickIn")?.value ?? stkPickDraft;
    stkPickRow = -1;
    if (save) { pickLwSku(it, typed); renderMarket(); renderStkCard(); refreshStock(); } else renderStkCard();
  };
  $("mStkPickSave")?.addEventListener("click", () => done(true));
  $("mStkPickCancel")?.addEventListener("click", () => done(false));
  $("mStkPickIn")?.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") done(true); else if (e.key === "Escape") done(false); });
}

// ---- per-row facts -------------------------------------------------------------
// Amazon is switched off (asked for on 2026-11-30: "remove amazon from all the views"): no
// Amazon box on a listing, no Amazon step in a scan, no Amazon part in the end-of-scan
// summary, and a cheaper Amazon price no longer colours a row. The links people saved stay
// in their data; set this to true to bring all of it back.
const AMAZON_ON = false;
function amzList(it) { return Array.isArray(it.amz) ? it.amz : []; }
function amzLow(it) {
  const ps = amzList(it).map((a) => a.price).filter((p) => Number.isFinite(p) && p > 0);
  return ps.length ? Math.min(...ps) : null;
}
// Every seller on the listing, cheapest total (price + shipping) first, with
// its rank. Shipping is null when the listing didn't state it (counted as 0).
function wmSellers(it) {
  const bb = it.buyBox;
  if (!bb?.price) return [];
  const list = Array.isArray(bb.offers) ? bb.offers.map((o) => ({ seller: o.seller, price: o.price, shipping: o.shipping ?? null, shipNote: o.shipNote ?? null, wfs: !!o.wfs, sellerUrl: o.sellerUrl || null, condition: o.condition || null })) : [];
  if (bb.seller && !list.some((o) => Math.abs(o.price - bb.price) < 0.005 && String(o.seller).toLowerCase() === String(bb.seller).toLowerCase())) {
    list.unshift({ seller: bb.seller, price: bb.price, shipping: null, shipNote: null });
  }
  for (const o of list) {
    o.total = round2m(o.price + (o.shipping || 0));
    o.isBB = bb.seller ? String(o.seller).toLowerCase() === String(bb.seller).toLowerCase() && Math.abs(o.price - bb.price) < 0.005 : false;
    o.mine = isMyStore(o.seller);
  }
  list.sort((a, b) => a.total - b.total || (b.isBB - a.isBB) || a.price - b.price);
  return list.map((o, k) => ({ ...o, rank: k + 1 }));
}
// Rows sharing one SKU (the API is keyed by SKU, the page by item ID).
function rowsWithSku(sku) {
  const k = String(sku ?? "").trim().toLowerCase();
  return k ? items.map((_, i) => i).filter((i) => String(items[i].sku ?? "").trim().toLowerCase() === k) : [];
}
// Keep an API result on every row with that SKU. Seller names from an older
// page read are dropped (they'd be stale next to a fresh price); the other
// sellers' list is kept but dated so the panel can say where it came from.
function rememberApi(sku, ins, at) {
  for (const i of rowsWithSku(sku)) {
    const prev = items[i].buyBox;
    const offers = Array.isArray(prev?.offers) && prev.offers.length ? prev.offers : [];
    const offersAt = offers.length ? (prev.offersAt ?? prev.at ?? null) : null;
    items[i].buyBox = ins.buyBoxPrice > 0
      ? { price: ins.buyBoxPrice, seller: null, others: prev?.others ?? null, offers, offersAt, offersWhy: null, at, api: ins, apiAt: at, source: "api" }
      : { noBuyBox: true, offers, offersAt, at, api: ins, apiAt: at, source: "api" };
  }
}
function markNotInCatalog(sku, at) {
  for (const i of rowsWithSku(sku)) {
    if (!(items[i].buyBox?.price > 0)) items[i].buyBox = { failed: true, notInCatalog: true, at };
    else items[i].buyBox.notInCatalog = true;
  }
}
const apiOf = (it) => (apiReady() ? it?.buyBox?.api || null : null);

// Within one render of the Market tab a row's facts are worked out once.
let factsMemo = null;
function rowFacts(i) {
  if (!factsMemo) return rowFactsNow(i);
  let f = factsMemo.get(i);
  if (!f) { f = rowFactsNow(i); factsMemo.set(i, f); }
  return f;
}
function rowFactsNow(i) {
  const it = items[i];
  // our price: the sheet's During Incentive, or the repricer list's price for a row that has none
  const rpRow = rpOf(it);
  const during = safe(i, "during") > 0 ? safe(i, "during") : (rpRow?.price > 0 ? rpRow.price : safe(i, "during"));
  const bb = it.buyBox?.price > 0 ? it.buyBox : null;
  const api = bb ? apiOf(it) : null;
  // who holds the buy box: the page names the seller; the API only tells us
  // our own listed price, so "you" means our price is at (or under) the buy box
  const mine = !!(bb && (bb.seller ? isMyStore(bb.seller) : api && api.currentPrice != null && api.currentPrice <= bb.price + 0.005));
  const known = !!(bb && (bb.seller || (api && api.currentPrice != null)));
  const lost = known && !mine;
  const low = AMAZON_ON ? amzLow(it) : null;
  const cheaper = low != null && during > 0 && low < during - 0.005;
  const sellers = wmSellers(it);
  const wmLow = sellers.length ? Math.min(...sellers.map((s) => s.price)) : (bb ? bb.price : null);
  const me = sellers.find((s) => s.mine) || null;
  const edge = cheaper ? "red" : lost ? "amber" : bb && mine ? "green" : "none";
  const wmMissed = !!(it.buyBox?.failed && !bb);
  const amzMissed = AMAZON_ON && amzList(it).some((a) => !a.manual && a.asin && (a.failed || a.robot));
  return { it, during, bb, api, mine, lost, known, low, cheaper, sellers, wmLow, edge, linked: amzList(it).length, missed: wmMissed || amzMissed,
    rp: rpRow, me, rank: me ? me.rank : null, oos: !!it.buyBox?.oos, wf: wfOf(it) };
}
// ---- room to raise ---------------------------------------------------------------
// Walmart's repricer lowers a price to win the buy box but never raises it
// back: when the seller you were matching sells out, you keep your low price
// with the next seller far above. A row has room to raise when you hold the
// buy box and the cheapest other seller is at least minGap ($) and minGapPct
// (%) above you (a blank rule is skipped). The suggestion sits `under` ($ or %)
// below that seller, optionally rounded down to .99 and capped at maxRaise.
// All of it is set in the Raise rules dialog.
// Room to raise is switched off (asked for on 2026-12-02: "I don't want the raise rules in
// here anymore"): no "room" tag on a row, no Room to raise filter, no raise box on a listing,
// no Raise rules tool, no raise part in the end-of-scan note. How far the next seller is above
// you still shows in the Gap column: that is a plain fact, not a rule. Set to true to bring it back.
const RAISE_ON = false;
const RAISE_DEFAULTS = { minGap: 2, minGapPct: 2, under: 0.01, underUnit: "$", round99: false, maxRaise: null };
let raiseRules = { ...RAISE_DEFAULTS };
try { raiseRules = { ...RAISE_DEFAULTS, ...(JSON.parse(localStorage.getItem("raiseRules") || "{}") || {}) }; } catch { /* defaults */ }
const cents = (n) => Math.round(n * 100);
// Suggested price for `current` with the next seller at `next`, under `rules`.
function raiseTarget(current, next, rules = raiseRules) {
  let t = rules.underUnit === "%" ? cents(next * (1 - (Number(rules.under) || 0) / 100)) : cents(next) - cents(Number(rules.under) || 0);
  if (rules.maxRaise > 0) t = Math.min(t, cents(current) + cents(rules.maxRaise));
  if (rules.round99) t = Math.floor((t + 1) / 100) * 100 - 1; // the highest x.99 at or below
  t = Math.min(t, cents(next) - 1); // always stay under the next seller
  return t / 100;
}
// { current, next, nextSeller, gap, gapPct, target, ok } when you hold the buy
// box and another seller is known; { only: true } when Walmart says no one
// else sells it; null otherwise.
function raiseFor(f, rules = raiseRules) {
  if (!f.bb || !f.mine) return null;
  const current = f.bb.price;
  const others = f.sellers.filter((s) => !s.mine);
  if (!others.length) return f.bb.others === 0 ? { only: true, current } : null;
  const nextOne = others.reduce((a, b) => (b.price < a.price ? b : a));
  const gap = (cents(nextOne.price) - cents(current)) / 100;
  const gapPct = current > 0 ? (gap / current) * 100 : 0;
  const target = raiseTarget(current, nextOne.price, rules);
  const ok = gap > 0
    && (!(rules.minGap > 0) || gap >= rules.minGap - 0.0001)
    && (!(rules.minGapPct > 0) || gapPct >= rules.minGapPct - 0.0001)
    && target >= current + 0.01;
  return { current, next: nextOne.price, nextSeller: nextOne.seller, gap, gapPct, target, ok };
}
const raiseRows = () => items.map((_, i) => i).filter((i) => idOf(items[i]))
  .map((i) => ({ i, f: rowFacts(i) })).map((x) => ({ ...x, r: raiseFor(x.f) })).filter((x) => x.r?.ok)
  .sort((a, b) => b.r.gap - a.r.gap);

// A losing listing by what matching the buy box would leave: "pfok" (the least margin or
// more), "pflow" (less, or a loss), "pfnone" (no cost typed yet). null for every other listing.
function pfOf(i) {
  if (!rowFacts(i).lost) return null;
  const p = profitFacts(i);
  return p.price == null ? null : p.margin == null ? "pfnone" : p.margin >= MIN_MARGIN_PCT ? "pfok" : "pflow";
}
function rowMatches(i) {
  const f = rowFacts(i);
  if (MATCH_FILTERS_ON && mFilter.startsWith("pf") && pfOf(i) !== mFilter) return false;
  if (mFilter === "lost" && !f.lost) return false;
  if (mFilter === "won" && !f.mine) return false;
  if (mFilter === "wf" && f.wf?.status !== "enrolled") return false;
  if (mFilter === "oos" && !f.it.buyBox?.oos) return false;
  if (mFilter === "raise" && !(RAISE_ON && raiseFor(f)?.ok)) return false;
  if (mFilter === "amz" && !f.cheaper) return false;
  if (mFilter === "noamz" && f.linked) return false;
  if (mFilter === "missed" && !f.missed) return false;
  if (mSearch) {
    const q = mSearch.toLowerCase();
    const hay = [f.it.sku, f.it.itemId, lwOf(f.it), f.bb?.seller, ...f.sellers.map((s) => s.seller), ...amzList(f.it).map((a) => a.asin + " " + (a.title || ""))].join(" ").toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

// A row's gap. Losing: how far above the buy box seller you are. Winning: how far the next
// seller is above you.
function gapOf(i) {
  const f = rowFacts(i);
  const holder = f.sellers.find((x) => x.isBB) || null;
  const yours = f.me ? f.me.price : f.during > 0 ? f.during : null;
  if (f.lost) return { yours, kind: "r", gap: f.me && holder ? round2m(f.me.total - holder.total) : yours != null ? round2m(yours - f.bb.price) : null };
  if (f.bb && f.mine) { const r = raiseFor(f); return { yours, kind: "g", gap: r && !r.only && r.gap > 0 ? -r.gap : null, r }; }
  return { yours, kind: "x", gap: null };
}

// ---- rendering: the table ---------------------------------------------------------
function renderMarket() {
  if (!inMarket()) { if (mktPane() && !rpTyping()) paneMarketDraw(); return; }
  factsMemo = new Map();
  try { renderMarketNow(); } finally { factsMemo = null; }
}
let mOrder = []; // the listings as the list shows them, top to bottom
function renderMarketNow() {
  const tb = $("mTbody");
  tb.innerHTML = "";
  $("mTableWrap").classList.toggle("has-stk", stkReady());
  const rows = items.map((_, i) => i).filter((i) => idOf(items[i]) && rowMatches(i));
  mOrder = rows;
  if (mSelected < 0 || !items[mSelected]) mSelected = rows[0] ?? -1;
  if (!rows.length) {
    const d = document.createElement("div");
    d.className = "wb-empty";
    d.textContent = items.some(idOf) ? "No rows match this filter." : "Add rows with an Item ID on the Incentive price list tab first.";
    tb.appendChild(d);
  }
  // rows in first-appearance order, grouped under their Linnworks SKU
  const groups = new Map();
  for (const i of rows) { const k = groupKey(i); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); }
  const ordered = [];
  for (const [, members] of groups) {
    const lw = lwOf(items[members[0]]);
    const all = groupMembers(members[0]);
    if (lw && all.length > 1) ordered.push({ parent: true, lw, members, all });
    for (const i of members) ordered.push({ i, grouped: !!(lw && all.length > 1) });
  }
  // each row's gap first: the bars are drawn against the widest gap on screen
  const gaps = new Map(ordered.filter((g) => !g.parent).map((g) => [g.i, gapOf(g.i)]));
  const widest = Math.max(0.01, ...[...gaps.values()].map((x) => Math.abs(x.gap || 0)));
  for (const g of ordered) {
    if (g.parent) {
      const facts = g.all.map(rowFacts);
      const you = facts.filter((x) => x.mine).length, lost = facts.filter((x) => x.lost).length;
      const tr = document.createElement("div");
      tr.className = "wb-grp" + (g.all.includes(mSelected) ? " in-sel" : "");
      tr.innerHTML = `<b>${esc(g.lw)}</b><span>${g.all.length} Walmart SKUs${you ? ` · ${you} winning` : ""}${lost ? ` · ${lost} losing` : ""}</span>`;
      tr.addEventListener("click", () => {
        if (!g.all.includes(mSelected)) mSelected = g.members[0];
        mEditing = null;
        renderMarket();
      });
      tb.appendChild(tr);
      continue;
    }
    const i = g.i;
    const f = rowFacts(i), box = f.it.buyBox, x = gaps.get(i);
    const tr = document.createElement("div");
    tr.dataset.i = i;
    tr.className = "wb-row" + (i === mSelected ? " sel" : "") + (g.grouped ? " child" : "");
    // the dot: red losing, green winning, amber a read that failed, grey nothing known
    const dot = f.lost ? "r" : f.bb && f.mine ? "g" : box?.robot || box?.failed ? "a" : "x";
    const reading = scanIsReading(idOf(f.it));
    const held = reading ? `<span class="m-reading"><span class="m-spin"></span>Reading…</span>`
      : f.bb ? (f.mine ? esc(myStore || "You") : esc(f.bb.seller || "not read")) + (f.oos ? ` <i>out of stock</i>` : "")
      : box?.oos ? "Out of stock" : box?.robot ? "Robot check" : box?.noBuyBox ? "No buy box" : box?.failed ? "Couldn't read" : "Not scanned";
    const tags = (f.wf?.status === "enrolled" ? `<span class="wb-tag" title="A Walmart-funded incentive is in effect">funded</span>` : "")
      + (RAISE_ON && x.r?.ok ? `<span class="wb-tag up" title="Next seller ${esc(x.r.nextSeller)} is at ${fmt(x.r.next)} — suggested ${fmt(x.r.target)}">↑ room</span>` : "");
    const gapHtml = x.gap == null ? `<span class="gp x"><i class="t"></i>—</span>`
      : `<span class="gp ${x.kind}" title="${x.kind === "r" ? "Your price with shipping, above the buy box seller's" : "The next seller is this far above you"}"><i class="t"><i style="width:${Math.max(6, Math.round((Math.abs(x.gap) / widest) * 100))}%"></i></i>${Math.abs(x.gap) < 0.005 ? "" : x.gap > 0 ? "+" : "−"}${money(Math.abs(x.gap))}</span>`;
    const pf = profitFacts(i);
    const mk = pf.margin == null ? "x" : pf.profit < 0 ? "bad" : pf.margin < MIN_MARGIN_PCT ? "warn" : "ok";
    const mt = pf.margin == null ? "—" : `${pf.margin < 0 ? "−" : ""}${Math.abs(pf.margin).toFixed(1)}%`;
    const mTitle = pf.price == null ? "" : pf.margin == null ? "Type a cost in the Profit box to see your margin" : pf.at === "match" ? `Your margin if you match the buy box (${fmt(pf.price)})` : `Your margin at ${fmt(pf.price)}`;
    const stCell = stkCell(f.it);
    tr.innerHTML = `<span class="d ${dot}"></span><span class="sku"><b>${esc(f.it.sku || f.it.itemId)}</b>${tags}</span><span class="n">${x.yours != null ? money(x.yours) : "—"}</span><span class="n">${f.bb ? money(f.bb.price) : "—"}</span>${gapHtml}<span class="hd">${held}</span><span class="n mg ${mk}" title="${esc(mTitle)}">${mt}</span>${stCell}`;
    tr.addEventListener("click", () => {
      mSelected = i;
      mEditing = null;
      renderMarket();
    });
    tb.appendChild(tr);
  }
  // the filter chips, each with how many listings it holds
  const allFacts = items.map((_, i) => i).filter((i) => idOf(items[i])).map(rowFacts);
  const pfAll = MATCH_FILTERS_ON ? items.map((_, i) => i).filter((i) => idOf(items[i])).map(pfOf) : [];
  const filterCount = { all: allFacts.length, lost: allFacts.filter((f) => f.lost).length, won: allFacts.filter((f) => f.mine).length,
    oos: allFacts.filter((f) => f.it.buyBox?.oos).length, missed: allFacts.filter((f) => f.missed).length,
    wf: allFacts.filter((f) => f.wf?.status === "enrolled").length,
    pfok: pfAll.filter((k) => k === "pfok").length, pflow: pfAll.filter((k) => k === "pflow").length, pfnone: pfAll.filter((k) => k === "pfnone").length };
  // the Walmart-funded chip appears once the list has been read
  document.querySelector("#mFilters .m-wf-chip").classList.toggle("hidden", !wfLoaded());
  if (mFilter === "wf" && !wfLoaded()) mFilter = "all";
  // the "if you match" piles, while they are switched off
  document.querySelectorAll("#mPfH, #mFilters .pf").forEach((el) => el.classList.toggle("hidden", !MATCH_FILTERS_ON));
  if (!MATCH_FILTERS_ON && mFilter.startsWith("pf")) mFilter = "all";
  document.querySelectorAll("#mFilters .m-chip").forEach((b) => {
    b.classList.toggle("active", mFilter === b.dataset.f);
    b.querySelector(".n").textContent = String(filterCount[b.dataset.f]);
  });
  $("mListCount").textContent = `${rows.length} of ${allFacts.length}`;
  $("mExportLabel").textContent = `Export ${mFilter === "all" && !mSearch ? "all" : FILTER_NAME[mFilter] || "shown"}`;
  $("mExportN").textContent = String(rows.length);
  const missedRows = items.map((_, i) => i).filter((i) => idOf(items[i]) && rowFacts(i).missed);
  $("mMissedBtn").classList.toggle("active", mFilter === "missed");
  $("mMissedBtn").classList.toggle("has-missed", missedRows.length > 0);
  $("mMissedBtn").querySelector(".n").textContent = missedRows.length ? ` · ${missedRows.length}` : "";
  $("mRetryBtn").classList.toggle("hidden", !(mFilter === "missed" && missedRows.length && !mScan.running));
  const raiseN = RAISE_ON ? raiseRows().length : 0;
  $("mRaiseBtn").classList.toggle("hidden", !RAISE_ON);
  $("mRaiseRulesBtn").classList.toggle("hidden", !RAISE_ON);
  if (!RAISE_ON && mFilter === "raise") mFilter = "all";
  $("mRaiseBtn").classList.toggle("active", mFilter === "raise");
  $("mRaiseBtn").classList.toggle("has-raise", raiseN > 0);
  $("mRaiseBtn").querySelector(".n").textContent = String(raiseN);
  // the status bar: who you are and the score
  $("wbStat").innerHTML = `<span class="who"><i></i>${esc(myStore)}</span><span>${filterCount.lost} losing</span><span>${filterCount.won} winning</span>${MATCH_FILTERS_ON && filterCount.pfok ? `<span>${filterCount.pfok} OK to match</span>` : ""}`;
  if (!mScan.running) {
    const next = nextScanAt();
    const nextText = next ? ` · next scan ${next <= Date.now() ? "due now" : when(next)}` : "";
    $("mLastScan").textContent = mNotice || (mResume ? `Scan paused at ${mResume.total - mResume.ids.length} of ${mResume.total}${nextText}`
      : mLastScan ? `Last scan ${when(mLastScan)} · ${mLastScanN || items.filter(idOf).length} listings${mLastScanMs ? ` · ${mLastScanMs >= 90000 ? Math.round(mLastScanMs / 60000) + " min" : Math.round(mLastScanMs / 1000) + " s"}` : ""}${apiScanText()}${nextText}` : `No scan yet${nextText}`);
    $("mLastScan").classList.toggle("warn", !!mNotice);
    $("mLastScan").title = mNotice || "";
  }
  renderApiBtn();
  renderScanBar();
  renderPanel();
  renderActivity();
}

function renderScanBar() {
  const btn = $("mScanBtn");
  btn.classList.toggle("scanning", mScan.running);
  const sa = $("wbStartAt"), n = scanOrder().length;
  if (sa) {
    sa.classList.toggle("hidden", mScan.running || !!mResume || n < 2);
    $("mStartAt").max = String(n);
    $("mStartAtOf").textContent = `of ${n}`;
  }
  const first = !mScan.running && !mResume && sa ? startAt() : 1;
  btn.querySelector("span").textContent = mScan.running ? (mScan.full ? (mScan.stop ? "Pausing…" : "Pause scan") : (mScan.stop ? "Stopping…" : "Stop")) : mResume ? `Resume scan · ${mResume.ids.length} left` : first > 1 ? `Scan ${first} to ${n}` : "Scan now";
  $("mScanOverBtn").classList.toggle("hidden", !(mResume && !mScan.running));
  $("mProgress").classList.toggle("hidden", !mScan.running);
  renderScanBox();
  if (!mScan.running) return;
  $("mLastScan").classList.remove("warn");
  const el = Date.now() - mScan.startedAt;
  const read = mScan.done - (mScan.base || 0);
  const left = read > 0 ? Math.round((el / read) * (mScan.total - mScan.done) / 1000) : null;
  const leftText = left != null ? ` · about ${left >= 90 ? Math.round(left / 60) + " min" : left + " s"} left` : "";
  const now = scanNow();
  $("mLastScan").textContent = mScan.step === "api"
    ? mScan.current
    : now.length > 1
      ? `Reading ${Math.min(mScan.done + 1, mScan.total)}–${Math.min(mScan.done + now.length, mScan.total)} of ${mScan.total} · ${now.length} at once${leftText}`
      : `Reading ${Math.min(mScan.done + 1, mScan.total)} of ${mScan.total} · ${now[0]?.current || ""}${leftText}`;
  $("mProgBar").style.width = `${Math.max(3, Math.round((mScan.done / Math.max(1, mScan.total)) * 100))}%`;
}

// The Scan box in the side column. Idle: when the last scan was, when the next one is due.
// Running: how far, the score so far (green winning, red losing, grey the rest), each result
// scrolling past as it is read, and the time left.
function renderScanBox() {
  const el = $("wbScan");
  if (!el) return;
  $("wbScanH").textContent = mScan.running ? "Scanning" : "Scan";
  $("wbScanH").classList.toggle("live", mScan.running);
  $("wbScanBox").classList.toggle("live", mScan.running);
  if (mScan.running) { renderScanLive(el); return; }
  const wasLive = !!el._scan, h0 = wasLive ? el.offsetHeight : 0; // a scan has just ended: the box slides back down
  el._scan = null;
  const next = nextScanAt();
  const took = mLastScanMs ? (mLastScanMs >= 90000 ? Math.round(mLastScanMs / 60000) + " min" : Math.round(mLastScanMs / 1000) + " s") : "";
  const html = `<div class="wb-kv" title="${mLastScan ? esc(`${mLastScanN || items.filter(idOf).length} listings${took ? " · " + took : ""}`) : ""}"><span>Last</span><b>${mLastScan ? esc(when(mLastScan)) : "never"}</b></div>
      <div class="wb-kv"><span>Next</span><b>${next == null ? "—" : next <= Date.now() ? "due now" : esc(when(next))}</b></div>
      <div class="wb-kv"><span>Auto</span><b>${bbx.settings.scheduleOn ? `every ${Math.min(48, Math.max(0.5, Number(bbx.settings.everyHours) || 3))}h` : "off"}</b></div>
      ${mResume ? `<div class="wb-note">Paused at ${mResume.total - mResume.ids.length} of ${mResume.total}</div>` : ""}${mNotice ? `<div class="wb-note warn">${esc(mNotice)}</div>` : ""}`;
  if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
  if (wasLive && h0 > el.offsetHeight && el.animate && !feedStill()) {
    el.animate([{ height: `${h0}px`, overflow: "hidden" }, { height: `${el.offsetHeight}px`, overflow: "hidden" }], { duration: 420, easing: "cubic-bezier(.2,.8,.2,1)" });
  }
}

// ---- the scan's live feed ------------------------------------------------------------
// One line per listing the scan has read (mScan.feed, oldest first): a mark, the SKU, and how it
// went. kind: g winning, r losing, a a read that failed, x nothing to compare, n a note.
// While a scan runs the box pulls up the side column to show more of them: its top comes to
// rest right under the Tools line, so the filters stay in view (never fewer than FEED_MIN
// lines, the box's old size). Dragging the box's top edge picks another number, kept in
// localStorage; a double-click there goes back to "up to Tools". This is display only: the
// lines are a log of what the scan has already stored.
const FEED_MIN = 4, FEED_MAX = 60;
const FEED_GAP = 12;   // px between the Tools line and the box
const FEED_TOP = 96;   // px of the side column a dragged box always leaves clear at the top
const FEED_ROW_H = 23; // px, the same as .row in workbench.css
const feedStill = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const feedClamp = (n) => Math.max(FEED_MIN, Math.min(FEED_MAX, Math.round(n)));
// How many lines fit with `above` px of the column left clear over the box, whatever the box holds now.
function feedRoom(above) {
  const side = $("wbSide"), box = $("wbScanBox"), feed = box?.querySelector(".feed");
  if (!side || !box || !feed) return FEED_MIN;
  return feedClamp(Math.floor((side.clientHeight - (box.offsetHeight - feed.offsetHeight) - above) / FEED_ROW_H));
}
// Up to the Tools line: where that line ends, measured down the column's own content.
function feedFit() {
  const side = $("wbSide"), tools = $("mToolsBtn");
  if (!side || !tools) return FEED_MIN;
  return feedRoom(tools.getBoundingClientRect().bottom - side.getBoundingClientRect().top + side.scrollTop + FEED_GAP);
}
const feedMost = () => Math.max(feedFit(), feedRoom(FEED_TOP)); // as far as a drag goes
function feedPicked() {
  const n = Number(localStorage.getItem("scanFeedRows"));
  return Number.isFinite(n) && n >= FEED_MIN ? Math.min(feedClamp(n), feedMost()) : 0;
}
const feedRows = () => feedPicked() || feedFit();
const FEED_MARK = {
  g: `<svg viewBox="0 0 10 10"><path d="M1.5 5.4 4 7.8 8.5 2.6"/></svg>`,
  r: `<svg viewBox="0 0 10 10"><path d="M2.2 2.2l5.6 5.6M7.8 2.2 2.2 7.8"/></svg>`,
  a: `<svg viewBox="0 0 10 10"><path d="M5 1.8v4M5 8.1v.1"/></svg>`,
  x: `<svg viewBox="0 0 10 10"><path d="M2.5 5h5"/></svg>`,
};
FEED_MARK.n = FEED_MARK.g;
// The line for a listing that has just been read. The number on a losing line is the same one
// the list's Gap column shows.
function feedLine(i, id) {
  const it = items[i], box = it?.buyBox;
  const sku = String(it?.sku || id);
  const x = it ? gapOf(i) : { kind: "x" };
  if (mScan.stuck?.has(id)) return { id, sku, kind: "a", text: "too slow", tip: `Skipped: the listing took too long to read${mScan.stuck.get(id) ? ` (${mScan.stuck.get(id)})` : ""}. Re-check it after the scan.` };
  if (x.kind === "r") return x.gap > 0.005
    ? { id, sku, kind: "r", text: `+${money(x.gap)}`, tip: `Losing: you are ${fmt(x.gap)} above the buy box` }
    : { id, sku, kind: "r", text: "lost", tip: "Losing the buy box" };
  if (x.kind === "g") return { id, sku, kind: "g", text: "won", tip: "You hold the buy box" };
  if (box?.robot) return { id, sku, kind: "a", text: "robot check", tip: "Walmart asked for a robot check" };
  if (box?.oos) return { id, sku, kind: "x", text: "no stock", tip: "Out of stock" };
  if (box?.noBuyBox) return { id, sku, kind: "x", text: "no buy box", tip: "Nobody holds the buy box" };
  if (!(box?.price > 0)) return { id, sku, kind: "a", text: "missed", tip: "Couldn't read this listing" };
  return { id, sku, kind: "x", text: "not read", tip: "The buy box seller wasn't read" };
}
// The box is built once per scan; after that only its parts change, so the bar can grow and
// the lines can slide instead of jumping.
function renderScanLive(el) {
  if (el._scan !== mScan) {
    el._scan = mScan; el._seen = 0; el.dataset.html = "";
    el.innerHTML = `<div class="wb-prog"><div class="big"><b></b><span></span></div>
      <div class="tr"><i class="g"></i><i class="r"></i><i class="x"></i></div>
      <div class="feed"><div class="rows"></div></div>
      <div class="score"><span class="g"></span><span class="r"></span><span class="o"></span></div>
      <small class="left"></small></div>`;
    el._rows = FEED_MIN; // the box starts at its old size and pulls up from there
  }
  const q = (sel) => el.querySelector(sel);
  const set = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  const total = Math.max(1, mScan.total), pct = Math.round((mScan.done / total) * 100);
  let won = 0, lost = 0, other = 0;
  for (let i = 0; i < items.length; i++) {
    const bb = items[i].buyBox;
    if (!bb || !idOf(items[i]) || (bb.at || bb.missedAt || 0) < mScan.startedAt) continue;
    const f = rowFacts(i);
    if (f.bb && f.mine) won++; else if (f.lost) lost++; else other++;
  }
  const read = mScan.done - (mScan.base || 0);
  const left = read > 0 ? Math.round(((Date.now() - mScan.startedAt) / read) * (mScan.total - mScan.done) / 1000) : null;
  set(q(".big b"), `${pct}%`);
  set(q(".big span"), `${mScan.done} of ${mScan.total}`);
  [won, lost, other].forEach((n, k) => { const w = `${Math.round((n / total) * 1000) / 10}%`, bar = q(".tr").children[k]; if (bar.style.width !== w) bar.style.width = w; });
  set(q(".score .g"), `${won} winning`);
  set(q(".score .r"), `${lost} losing`);
  set(q(".score .o"), other ? `${other} other` : "");
  set(q(".left"), mScan.stop ? (mScan.full ? "Pausing: finishing the listings being read…" : "Stopping…") : left != null ? `about ${left >= 90 ? Math.round(left / 60) + " min" : left + " s"} left` : "starting…");

  // the feed: lines that came in since the last draw, then the ones being read (a turning ring
  // each: one per agent)
  const rows = q(".rows"), feed = mScan.feed;
  const wants = mScan.step === "api" ? [{ id: "api", s: "Walmart API", v: mScan.stepN }]
    : scanNow().map((n) => (n.step === "amazon" ? { id: n.id, s: n.current, v: n.stepN } : { id: n.id, s: n.sku || n.id, v: "reading" }));
  // how tall: the height moves there by itself (a transition in workbench.css), except while it
  // is dragged. Never too short for the agents' lines with two results above them.
  const want_rows = el._drag || Math.max(feedRows(), Math.min(feedMost(), wants.length + 2));
  if (want_rows !== el._rows || !q(".feed").style.height) {
    if (want_rows > el._rows && el._seen > rows.querySelectorAll(".row:not(.now)").length) { // room for older lines: put them back
      el._seen = 0; rows.querySelectorAll(".row:not(.now)").forEach((r) => r.remove());
    }
    el._rows = want_rows;
    q(".feed").style.height = `${want_rows * FEED_ROW_H}px`;
  }
  const keep = el._rows + 2; // lines kept: the top one fades out
  const behind = feed.length - el._seen;
  const quiet = behind > 2; // a pile of lines at once (back from another tab, a taller box): no sliding, no flash
  if (behind > keep) el._seen = feed.length - keep; // only the newest
  const nows = new Map([...rows.querySelectorAll(".row.now")].map((r) => [r.dataset.id, r]));
  let added = 0;
  for (; el._seen < feed.length; el._seen++) {
    const e = feed[el._seen];
    let row = nows.get(e.id) || null; // the line being read becomes its result
    if (row) nows.delete(e.id); else { row = document.createElement("div"); added++; }
    row.className = `row ${e.kind}${e.kind === "n" ? "" : " go"}${quiet ? "" : " flash"}`;
    row.dataset.id = e.id;
    row.title = `${e.sku} · ${e.tip}`;
    row.innerHTML = `<span class="k">${FEED_MARK[e.kind]}</span><span class="s">${esc(e.sku)}</span><span class="v">${esc(e.text)}</span>`;
    rows.insertBefore(row, rows.querySelector(".row.now")); // results stay above the lines still being read
  }
  const wanted = new Set(wants.map((w) => w.id));
  for (const [id, r] of nows) if (!wanted.has(id)) { r.remove(); nows.delete(id); }
  for (const want of wants) {
    let now = nows.get(want.id);
    if (!now) {
      now = document.createElement("div");
      now.innerHTML = `<span class="k"><span class="m-spin"></span></span><span class="s"></span><span class="v"></span>`;
      rows.appendChild(now); added++;
    }
    now.className = `row now${want.id === "api" ? "" : " go"}`;
    now.dataset.id = want.id;
    set(now.children[1], want.s); set(now.children[2], want.v || "");
    now.title = want.id === "api" ? "Asking Walmart's API about every SKU" : `${want.s} · being read now`;
  }
  // the oldest results go first; a line still being read is never dropped
  while (rows.children.length > keep && !rows.firstElementChild.classList.contains("now")) rows.firstElementChild.remove();
  // a new line pushes the others up
  if (added && !quiet && rows.animate && !feedStill()) {
    rows.animate([{ transform: `translateY(${Math.min(added, 2) * FEED_ROW_H}px)` }, { transform: "none" }], { duration: 380, easing: "cubic-bezier(.2,.8,.2,1)" });
  }
}
// The Agents slider under the scan. Moving it while a scan runs takes effect at once: up starts
// more agents, down lets the ones above the new number finish their listing and stop. The
// slider always shows what runs: a robot check met with several agents sets it back to 1.
function setScanAgents(n, chosen) {
  scanAgents = Math.min(SCAN_AGENTS_MAX, Math.max(1, Math.round(Number(n)) || 1));
  const inp = $("mAgents");
  if (!inp) return;
  inp.max = String(SCAN_AGENTS_MAX);
  if (Number(inp.value) !== scanAgents) inp.value = String(scanAgents);
  inp.style.setProperty("--fill", `${((scanAgents - 1) / (SCAN_AGENTS_MAX - 1)) * 100}%`);
  $("mAgentsN").textContent = String(scanAgents);
  if (!chosen) return;
  localStorage.setItem("marketScanAgents", String(scanAgents));
  if (mScan.running) { mScan.grow?.(); renderScanBar(); }
}
setScanAgents(scanAgents);
$("mAgents")?.addEventListener("input", (e) => setScanAgents(e.target.value, true));
// the wheel over the slider moves it a step
// (a trackpad sends a stream of small wheel events: they add up to a step, so a swipe isn't six)
let agentsWheel = 0, agentsWheelAt = 0;
$("mAgents")?.closest("label").addEventListener("wheel", (e) => {
  e.preventDefault();
  if (Date.now() - agentsWheelAt > 400) agentsWheel = 0;
  agentsWheelAt = Date.now();
  agentsWheel += e.deltaY || e.deltaX;
  if (Math.abs(agentsWheel) < 40) return;
  const step = agentsWheel < 0 ? 1 : -1;
  agentsWheel = 0;
  if (scanAgents + step >= 1 && scanAgents + step <= SCAN_AGENTS_MAX) setScanAgents(scanAgents + step, true);
}, { passive: false });
// The box's top edge is a handle while a scan runs: drag it for more or fewer lines, double-click
// for "as many as fit". A wider or shorter window fits the box again.
(() => {
  const grip = $("wbScanGrip"), el = $("wbScan");
  if (!grip || !el) return;
  let from = null;
  grip.addEventListener("pointerdown", (e) => {
    if (!mScan.running || e.button !== 0) return;
    from = { y: e.clientY, rows: el._rows || FEED_MIN };
    grip.setPointerCapture(e.pointerId);
    $("wbScanBox").classList.add("dragging");
    e.preventDefault();
  });
  grip.addEventListener("pointermove", (e) => {
    if (!from) return;
    el._drag = Math.min(feedMost(), feedClamp(from.rows + (from.y - e.clientY) / FEED_ROW_H));
    if (mScan.running) renderScanLive(el);
  });
  const end = () => {
    if (!from) return;
    from = null;
    $("wbScanBox").classList.remove("dragging");
    if (el._drag) localStorage.setItem("scanFeedRows", String(el._drag));
    el._drag = 0;
    if (mScan.running) renderScanLive(el);
  };
  grip.addEventListener("pointerup", end);
  grip.addEventListener("pointercancel", end);
  grip.addEventListener("dblclick", () => { localStorage.removeItem("scanFeedRows"); if (mScan.running) renderScanLive(el); });
  window.addEventListener("resize", () => { if (mScan.running && el._scan === mScan) renderScanLive(el); });
})();
// a line in the feed opens its listing
$("wbScan")?.addEventListener("click", (e) => {
  const row = e.target.closest(".row.go");
  if (!row) return;
  const i = rowsWithItem(row.dataset.id)[0];
  if (i == null) return;
  if (!mOrder.includes(i)) { mFilter = "all"; mSearch = ""; $("mSearch").value = ""; }
  mSelected = i; mEditing = null;
  renderMarket();
  document.querySelector(`#mTbody [data-i="${i}"]`)?.scrollIntoView({ block: "nearest" });
});

// ---- rendering: the right panel (design B: identity card + Walmart card + Amazon card) ----
// The listing's links, as icons in the top right corner of its head: the screenshot, the
// listing on Walmart, the diagnostics (and the tick shown for a moment after they are copied).
const D_ICON = {
  shot: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 8.5H7l1.6-2.5h6.8L17 8.5h2.5A1.5 1.5 0 0 1 21 10v7.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5V10a1.5 1.5 0 0 1 1.5-1.5z"/><circle cx="12" cy="13.5" r="3.2"/></svg>`,
  open: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 13.5v5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6h5"/></svg>`,
  diag: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12.5h4l2.5-7 4.5 13 2.5-6H21"/></svg>`,
  done: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`,
};
const D_DIAG_TIP = "Diagnostics: copy this listing's details (to send when something looks wrong)";
function renderPanel() {
  const p = $("mPanel");
  const i = mSelected;
  if (i < 0 || !items[i]) { p.innerHTML = `<div class="m-panel-empty">Click a row to see its Walmart sellers.</div>`; return; }
  const f = rowFacts(i);
  const it = f.it;
  const list = amzList(it);
  const viaApi = it.buyBox?.source === "api";
  const sellersHtml = f.sellers.length
    ? f.sellers.map((s) => `<div class="m-seller${s.isBB ? " bb" : ""}"><span class="rk">${s.rank}</span><span class="s${s.mine ? " me" : ""}" title="${esc(s.shipNote || "")}">${esc(s.seller)}</span>${s.isBB ? `<span class="m-pill bb">Buy box</span>` : ""}${s.mine ? `<span class="m-pill you">You</span>` : ""}<span class="sh">${s.shipping === 0 ? "free shipping" : s.shipping > 0 ? `+${fmt(s.shipping)} shipping` : ""}</span><span class="p" title="${s.shipping > 0 ? `${fmt(s.price)} + ${fmt(s.shipping)} shipping` : "Item price"}">${fmt(s.shipping > 0 ? s.total : s.price)}</span></div>`).join("")
      + (viaApi && it.buyBox.offersAt ? `<div class="m-seller m-muted m-note">Seller names come from the page read ${when(it.buyBox.offersAt)}; the buy box price above is from Walmart's API.</div>` : "")
    : viaApi
      ? `<div class="m-seller m-muted m-note">Walmart's API gives the buy box price, not seller names. <button class="mini" id="mReadPage" ${mScan.running ? "disabled" : ""}>Read the page for sellers</button></div>`
      : `<div class="m-seller m-muted">${f.bb ? "Only the buy box could be read" : it.buyBox?.oos ? "Out of stock — no price on the listing" : it.buyBox?.robot ? "Walmart showed a robot check — open the listing in the pane once to pass it" : it.buyBox?.notFound ? "Walmart says this listing page doesn't exist — check the Item ID" : it.buyBox?.notInCatalog ? "Walmart's API has no listing under this SKU — check the SKU, or read the page" : it.buyBox?.stuck ? "This listing took too long to read, so the scan skipped it — press Re-check" : it.buyBox?.failed ? "The page couldn't be read — open it to check" : "Not scanned yet"}</div>`;
  // Walmart's own numbers for this SKU (Pricing Insights), when scanned via the API
  const api = apiOf(it);
  const DRIVER = { BUYBOX_PRICE: "from the buy box", COMPETITOR_PRICE: "from a competitor", WALMART_SUGGESTED_PRICE: "Walmart's pick", REFERENCE_PRICE: "from reference price", COMPARISON_PRICE: "from comparison price" };
  const apiStats = api ? `<div class="m-stats api">
        <div><span>Win rate</span><b>${api.winRate == null ? "—" : `${Math.round(api.winRate * 10) / 10}%`}</b></div>
        <div><span>Competitor</span><b>${fmt(api.competitorPrice)}</b></div>
        <div title="${api.suggestedDriver ? esc(DRIVER[api.suggestedDriver] || api.suggestedDriver) : ""}"><span>Suggested</span><b>${fmt(api.suggestedPrice)}</b>${api.suggestedDriver ? `<i>${esc(DRIVER[api.suggestedDriver] || "")}</i>` : ""}</div>
      </div>` : "";
  // one seller listed although Walmart says there are more: the scan skipped
  // them (it reads only the buy box), or say why they couldn't be read
  const sellersNote = f.bb && f.sellers.length <= 1 && f.bb.offersWhy === "skipped"
    ? `<div class="m-seller m-muted m-note">${f.bb.others > 0 ? `Walmart lists ${f.bb.others} more seller${f.bb.others === 1 ? "" : "s"}.` : ""} <button class="mini" id="mReadPage" ${mScan.running ? "disabled" : ""}>Read the page for sellers</button></div>`
    : f.bb && f.sellers.length <= 1 && (f.bb.others > 0 || f.bb.offersWhy)
    ? `<div class="m-seller m-muted m-note">${f.bb.others > 0 ? `Walmart lists ${f.bb.others} more seller${f.bb.others === 1 ? "" : "s"}, but ` : ""}${{
        "no-link": "the page showed no sellers link to open",
        "sellers-page": "neither the listing nor Walmart's all-sellers page could be read",
        "robot": "Walmart showed a robot check — open the listing in the pane once to pass it",
        "no-panel": "the sellers panel didn't open in time",
        "no-match": "the sellers panel couldn't be read",
        "error": "the sellers panel couldn't be read",
      }[f.bb.offersWhy] || "the other sellers couldn't be read"}. Re-check, or open the listing to compare.${f.bb.offersSnapshot ? ` <button class="mini" id="mSnapshot" title="Shows the saved copy of what Walmart's pages held — send it over so the reader can be fixed">Show page snapshot</button>` : ""}</div>`
    : "";
  // you hold the buy box: is there room to raise toward the next seller?
  const rz = raiseFor(f);
  const pct = (n) => `${Math.round(n * 10) / 10}%`;
  const raiseHtml = !rz || !RAISE_ON ? ""
    : rz.only ? `<div class="m-raise quiet">You're the only seller on this listing, so there's no one to price against.</div>`
    : rz.ok ? `<div class="m-raise">
        <div class="m-raise-head"><b>Room to raise</b><button class="linkish" id="mRaiseRules" type="button">Raise rules</button></div>
        <div class="m-raise-line">The next seller, <b>${esc(rz.nextSeller)}</b>, is at ${fmt(rz.next)} — ${fmt(rz.gap)} (${pct(rz.gapPct)}) above your ${fmt(rz.current)}.</div>
        <div class="m-raise-go"><span>Suggested price</span><b>${fmt(rz.target)}</b><span class="m-muted">+${fmt((cents(rz.target) - cents(rz.current)) / 100)}</span><button class="mini" id="mRaiseCopy" data-price="${money(rz.target)}">Copy</button></div>
      </div>`
    : `<div class="m-raise quiet">You hold the buy box. The next seller is ${fmt(rz.gap)} (${pct(rz.gapPct)}) above you — inside your <button class="linkish" id="mRaiseRules" type="button">raise rules</button>, so nothing to raise.</div>`;
  const amzHtml = list.map((a, k) => {
    const editing = mEditing && mEditing.i === i && mEditing.k === k;
    if (editing) {
      return `<div class="m-amz editing">
        <div class="m-edit-grid">
          <label for="mLinkEdit">Link</label>
          <input id="mLinkEdit" type="text" value="${esc(a.asin || "")}" placeholder="Amazon URL or ASIN" />
          <label for="mPriceInput">Price</label>
          <div class="m-edit-price">
            <input id="mPriceInput" type="text" inputmode="decimal" value="${a.manual && a.price ? money(a.price) : ""}" placeholder="from Amazon" title="Leave blank to read the price from Amazon" />
            <span class="m-edit-actions"><button class="primary mini" data-save="${k}">Save</button><button class="mini" data-cancel="${k}">Cancel</button></span>
          </div>
        </div>
      </div>`;
    }
    const sub = a.manual ? `<span class="mono">${esc(a.asin || "typed")}</span> · typed by you${a.at ? " · " + when(a.at) : ""}`
      : a.robot ? `<span class="mono">${esc(a.asin)}</span> · <span class="m-warn">robot check — pass it below, then re-check</span>`
      : a.failed ? `<span class="mono">${esc(a.asin)}</span> · <span class="m-warn">couldn't read a price${a.at ? " · " + when(a.at) : ""}</span>`
      : `<span class="mono">${esc(a.asin)}</span>`;
    const lowest = f.low != null && a.price > 0 && Math.abs(a.price - f.low) < 0.005;
    return `<div class="m-amz${a.robot ? " robot" : ""}">
      <div class="m-amz-main">
        <div class="m-amz-text">
          <div class="t">${a.asin ? `<a href="#amz" data-open="${k}" title="Open on Amazon">${esc(a.title || a.asin)}</a>` : esc(a.title || "Typed price")}</div>
          <div class="m-muted sub">${sub}${a.sold ? ` <span class="m-pill sold">${esc(a.sold)} sold</span>` : ""}</div>
        </div>
        <b class="m-price${lowest ? " low" : ""}">${fmt(a.price)}</b>
        <span class="m-icons">
          <button class="m-icon" data-edit="${k}" title="Edit the link or type a price" aria-label="Edit the link or type a price"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button>
          <button class="m-icon" data-unlink="${k}" title="Unlink this listing" aria-label="Unlink this listing"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
        </span>
      </div>
      ${a.robot && a.asin ? `<div class="m-amz-robot"><button class="mini" data-show="${k}">Show the Amazon page here</button><span class="m-muted">Pass the check once; later reads go through.</span></div>` : ""}
    </div>`;
  }).join("");
  // the repricer strategy's numbers for this SKU
  const rp = f.rp;
  const rpStats = rp ? `<div class="m-stats api rp" title="From the Walmart API${rp.strategy ? ` · strategy ${esc(rp.strategy)}` : ""}">
        <div><span>Repricer price</span><b>${fmt(rp.price)}</b></div>
        <div><span>Min – max</span><b>${rp.min > 0 ? "$" + money(rp.min) : "—"} – ${rp.max > 0 ? "$" + money(rp.max) : "—"}</b></div>
        <div><span>Inventory</span><b>${rp.inventory == null ? "—" : rp.inventory}</b>${rp.status ? `<i>${esc(rp.status)}</i>` : ""}</div>
      </div>` : "";
  // the scan's screenshot of the seller list (or of the buy box)
  const shot = it.buyBox?.shot?.file ? it.buyBox.shot : null;
  // The verdict, in words: winning or losing, by how much, to whom.
  const bbx0 = it.buyBox;
  const holder = f.sellers.find((s) => s.isBB) || null;
  const others = f.sellers.filter((s) => !s.mine);
  let verdict;
  if (f.bb && f.mine) {
    const next = others[0];
    verdict = { kind: "win", head: "You hold the buy box", sub: `At ${fmt(f.bb.price)}.${next ? ` Next is ${esc(next.seller)} at ${fmt(next.total)}.` : f.sellers.length <= 1 ? " No other seller on this listing." : ""}` };
  } else if (f.bb && f.lost) {
    const gap = f.me && holder ? round2m(f.me.total - holder.total) : null;
    verdict = { kind: "lose", head: gap > 0 ? `Losing the buy box by ${fmt(gap)}` : "Losing the buy box",
      sub: `${esc(f.bb.seller || "Another seller")} holds it at ${fmt(f.bb.price)}.${f.me ? ` You are #${f.me.rank} of ${f.sellers.length} at ${fmt(f.me.total)}.` : " Your offer isn't on this listing."}` };
  } else if (f.bb) verdict = { kind: "none", head: `Buy box ${fmt(f.bb.price)}`, sub: "Couldn't tell who holds it." };
  else if (bbx0?.oos) verdict = { kind: "none", head: "Out of stock", sub: "The listing shows no price." };
  else if (bbx0?.robot) verdict = { kind: "none", head: "Robot check", sub: "Open the listing in the pane once to pass it, then re-check." };
  else if (bbx0?.failed) verdict = { kind: "none", head: "Couldn't read this listing", sub: bbx0.notFound ? "Walmart says the page doesn't exist — check the Item ID." : "Re-check it, or open the listing to look." };
  else verdict = { kind: "none", head: "Not scanned yet", sub: "Run the buy box check, or re-check this listing." };
  const wfx = f.wf;
  const wfLine = !wfx ? "" : wfx.status === "enrolled"
    ? `<div class="m-wf-line"><span class="m-pill wf">Walmart-funded</span>${wfAfter(wfx) ? `Customer pays <b>${fmt(wfAfter(wfx))}</b>${wfx.price > 0 ? ` instead of ${fmt(wfx.price)}` : ""}.` : "An incentive is in effect on this item."}${wfx.start ? ` Since ${shortDate(wfx.start)}.` : ""}${wfx.end ? ` Until ${shortDate(wfx.end)}.` : ""}</div>`
    : `<div class="m-wf-line"><span class="m-pill wf dim">Eligible</span>This item can get a Walmart-funded incentive; none is in effect.</div>`;
  // (the big "Losing the buy box" card is gone: the badge beside the SKU and the seller grid say the same)
  const verdictHtml = wfLine;
  const lw = lwOf(it);
  const sibs = lw ? groupMembers(i).filter((j) => j !== i) : [];
  // the strip of numbers across the top
  const skuKey = String(it.sku ?? "").trim();
  const rpOk = rpOn();
  const rs = rpOk && skuKey ? rState(skuKey) : null;
  const rb = rpOk && skuKey ? rBase(skuKey) : null;
  const myPrice = f.me ? f.me.price : rs && !rs.missing && rs.price > 0 ? rs.price : null;
  const near = (a, b) => a != null && b != null && Math.abs(a - b) < 0.005;
  const myNote = myPrice == null ? (f.bb ? "your offer isn't on this listing" : "")
    : rb?.strategy && near(myPrice, rb.min) ? "at your minimum" : rb?.strategy && near(myPrice, rb.max) ? "at your maximum"
    : f.rank && f.sellers.length > 1 ? `#${f.rank} of ${f.sellers.length} sellers` : "";
  const gapL = f.me && holder ? round2m(f.me.total - holder.total) : null;
  const stat = f.bb && f.mine ? { k: "win", h: "Winning", s: "You hold the buy box" }
    : f.bb && f.lost ? { k: "lose", h: gapL > 0 ? `Losing by ${fmt(gapL)}` : "Losing",
      s: !f.me ? "Your offer isn't on this listing" : gapL < 0 ? `You are ${fmt(-gapL)} cheaper, and still not in the buy box` : `You are #${f.me.rank} of ${f.sellers.length} sellers` }
    : { k: "none", h: verdict.head, s: verdict.sub };
  const amzNote = !f.linked ? "no listing linked" : f.low == null ? "not read yet"
    : f.cheaper ? `${fmt(round2m(f.during - f.low))} under your price` : f.linked > 1 ? `lowest of ${f.linked} linked` : "not cheaper than you";
  const fundBadge = wfx?.status === "enrolled" ? `<span class="m-fund">Walmart Funded</span>` : "";
  const sellBody = f.sellers.length
    ? `<table class="d-sellers"><thead><tr><th class="k">#</th><th>Seller</th><th class="r">Price</th></tr></thead><tbody>${f.sellers.map((s) =>
      `<tr class="${[s.mine ? "me" : "", s.isBB ? "bb" : ""].filter(Boolean).join(" ")}" data-price="${s.price}" data-seller="${esc(s.seller)}" title="Click to use this price as your min or max"><td class="k">${s.rank}</td><td title="${esc(s.shipNote || "")}">${esc(s.seller)}${s.isBB ? `<span class="d-tag bb">Buy box</span>` : ""}${s.mine ? `<span class="d-tag you">You</span>` : ""}${s.wfs ? `<span class="d-tag wfs" title="Fulfilled by Walmart">WFS</span>` : ""}${s.condition ? `<span class="d-tag cond" title="Sold in another condition">${esc(s.condition)}</span>` : ""}</td><td class="r">${fmt(s.price)}</td></tr>`).join("")}</tbody></table>`
    : sellersHtml;
  // the incentive, on one line: badge, your price crossed out, what the customer pays, days left
  const daysLeft = wfx?.end ? Math.ceil((new Date(wfx.end).getTime() - Date.now()) / 86400000) : null;
  const leftText = daysLeft == null || Number.isNaN(daysLeft) ? "" : daysLeft > 1 ? `${daysLeft} days left` : daysLeft === 1 ? "1 day left" : daysLeft === 0 ? "ends today" : "ended";
  const incHtml = wfx?.status === "enrolled"
    ? `<span class="m-fund">Walmart Funded</span>${wfAfter(wfx) ? `${wfx.price > 0 ? `<s>${fmt(wfx.price)}</s>` : ""}<b>${fmt(wfAfter(wfx))}</b>` : ""}<span class="r" title="${wfx.end ? `Ends ${shortDate(wfx.end)}` : ""}">${leftText || "active"}</span>`
    : wfx ? `<span class="m-fund dim">Walmart Funded</span><span class="r">eligible, not active</span>`
    : `<span class="m-fund dim">Walmart Funded</span><span class="r">${wfLoaded() ? "none" : keysReady() ? "not checked yet" : "needs API keys"}</span>`;
  p.innerHTML = `
    <div class="d-head ico">
      <div class="d-title"><h2>${esc(it.sku || "(no SKU)")}</h2>${fundBadge}<span class="m-st ${stat.k === "win" ? "w" : stat.k === "lose" ? "l" : "n"}">${stat.h}</span></div>
      <div class="d-sub"><span class="m-muted">item ${esc(it.itemId)}${it.buyBox?.at ? ` · read ${when(it.buyBox.at)}` : ""}</span></div>
      <span class="d-links d-ico">
        <button type="button" class="d-lk" id="mShotEye" ${shot ? "" : "disabled"} aria-label="Screenshot" title="${shot ? `Screenshot of the ${shot.kind === "buybox" ? "buy box" : "seller list"} · ${when(shot.at)}` : "No screenshot yet"}">${D_ICON.shot}</button>
        <button type="button" class="d-lk" id="mOpenWm" aria-label="Open on Walmart" title="Open on Walmart">${D_ICON.open}</button>
        <button type="button" class="d-lk" id="mRecheck" ${mScan.running ? "disabled" : ""} title="Read this listing again now">Re-check</button>
        <button type="button" class="d-lk" id="mDiag" aria-label="Diagnostics" title="${D_DIAG_TIP}">${D_ICON.diag}</button></span>
    </div>
    ${verdictHtml}
    <div class="d-two">
      <div class="d-col">
        <div class="m-card d-sell">
          <div class="d-card-head"><h4>Sellers</h4>${f.oos ? `<span class="m-st n">Out of stock</span>` : ""}<span class="m-muted">${f.sellers.length ? `${f.sellers.length} seller${f.sellers.length === 1 ? "" : "s"}` : ""}</span></div>
          ${sellBody}${sellersNote}${raiseHtml}
        </div>
        <div class="m-card d-stk" id="mStkCard"></div>
        ${AMAZON_ON ? `<div class="m-card d-amz">
          <div class="d-card-head"><h4>Amazon</h4><span class="m-muted">${list.length ? `${list.length} listing${list.length === 1 ? "" : "s"} linked` : "no listings linked"}${sibs.length ? ` · shared by ${sibs.length + 1} Walmart SKUs` : ""}</span></div>
          ${amzHtml}
          <div class="m-add">
            <input id="mLinkInput" type="text" placeholder="Paste an Amazon URL or ASIN to add a listing" aria-label="Add Amazon listing" />
            <button id="mLinkBtn">Add listing</button>
          </div>
        </div>` : ""}
        <div class="m-card m-notes">
          <div class="d-card-head"><h4>Notes</h4><span class="m-muted" id="mNoteState"></span></div>
          <textarea id="mNote" rows="3" placeholder="Anything you want to remember about this SKU…" aria-label="Notes for this SKU">${esc(it.note || "")}</textarea>
        </div>
      </div>
      <div class="d-col">
        <div class="m-card d-rp" id="mRpCard"></div>
        <div class="m-card d-incbox"><div class="d-card-head"><h4>Incentive</h4></div><div class="d-inc">${incHtml}</div></div>
        <div class="m-card d-pf" id="mPfCard"></div>
        ${mStoreEditing
          ? `<div class="m-store editing"><span class="m-muted">Your store on Walmart:</span><input id="mStoreInput" type="text" value="${esc(myStore)}" placeholder="Exactly as Walmart shows it" aria-label="Your store name on Walmart" /><span class="m-edit-actions"><button id="mStoreSave" class="primary">Save</button><button id="mStoreCancel">Cancel</button></span></div>`
          : `<div class="m-store"><span class="m-muted">Your store on Walmart:</span> <b>${esc(myStore)}</b> <a href="#" id="mStoreEdit">change</a></div>`}
      </div>
    </div>
    <div class="d-actions">
      <button type="button" id="mFtMatch" title="Make your min the buy box price (M)" disabled>Match buy box</button>
      <button type="button" id="mFtRecheck" ${mScan.running ? "disabled" : ""} title="Read this listing again now (R)">Re-check</button>
      <button type="button" class="primary" id="mFtPush" title="Send the waiting changes to Walmart (P)" disabled>Push</button>
    </div>`;
  renderRpCard();
  renderPfCard();
  renderStkCard();
  // wiring
  const note = p.querySelector("#mNote");
  let noteTimer = null;
  note?.addEventListener("keydown", (e) => e.stopPropagation());
  note?.addEventListener("input", () => {
    it.note = note.value;
    $("mNoteState").textContent = "Saving…";
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => { saveQuiet(); $("mNoteState").textContent = "Saved"; setTimeout(() => { if ($("mNoteState")) $("mNoteState").textContent = ""; }, 1500); }, 400);
  });
  note?.addEventListener("blur", () => { if (it.note !== undefined) saveQuiet(); });
  p.querySelector("#mRecheck")?.addEventListener("click", () => runMarketScan([i]));
  // the buttons at the foot of the panel do what the links and the Repricer box do
  p.querySelector("#mFtRecheck")?.addEventListener("click", () => runMarketScan([i]));
  p.querySelector("#mFtPush")?.addEventListener("click", () => $("mRpPush")?.click());
  p.querySelector("#mFtMatch")?.addEventListener("click", () => { const g = rowFacts(mSelected); if (g.bb && $("mRpMin")) { $("mRpMin").value = money(g.bb.price); rpEdit(); } });
  p.querySelector("#mReadPage")?.addEventListener("click", () => readPageFor(i));
  p.querySelector("#mSnapshot")?.addEventListener("click", async () => {
    if (!(await window.api.showPageSnapshot(it.itemId))) alert("No page snapshot is saved for this item. Re-check it to take one.");
  });
  p.querySelector("#mShotEye")?.addEventListener("click", () => { if (shot) openShotModal(it, shot); });
  p.querySelectorAll(".d-sellers tbody tr").forEach((tr) => tr.addEventListener("click", (e) => openSellPop(e, Number(tr.dataset.price), tr.dataset.seller)));
  p.querySelector("#mDiag")?.addEventListener("click", async (e) => {
    const b = e.currentTarget;
    const bb = it.buyBox || null;
    const sys = await window.api.bbxDiag(shot?.file || "").catch(() => null);
    const report = { sku: it.sku, itemId: it.itemId, myStore, system: sys,
      scan: bb && { at: bb.at ? new Date(bb.at).toISOString() : null, price: bb.price ?? null, seller: bb.seller ?? null, others: bb.others ?? null, offersWhy: bb.offersWhy ?? null,
        oos: !!bb.oos, failed: !!bb.failed, robot: !!bb.robot, notFound: !!bb.notFound, source: bb.source ?? null, shot: bb.shot ? { kind: bb.shot.kind, how: bb.shot.how, at: bb.shot.at } : null },
      sellers: f.sellers.map((s) => ({ rank: s.rank, seller: s.seller, price: s.price, shipping: s.shipping, wfs: !!s.wfs, condition: s.condition || null, buyBox: s.isBB, me: s.mine, note: s.shipNote })),
      status: f.mine ? "winning" : f.lost ? "losing" : "unknown", incentive: f.wf || null,
      repricer: rpOn() && it.sku ? { state: rState(String(it.sku).trim()), edit: rEdits[rKey(it.sku)] || null, sent: rSent[rKey(it.sku)] || null, importedAt: rpr.fileAt || null } : null };
    const text = "Walmart Listing Browser diagnostics\n" + JSON.stringify(report, null, 1);
    try { await navigator.clipboard.writeText(text); b.classList.add("done"); b.innerHTML = D_ICON.done; b.title = "Copied"; setTimeout(() => { b.classList.remove("done"); b.innerHTML = D_ICON.diag; b.title = D_DIAG_TIP; }, 1600); }
    catch { alert(text.slice(0, 3000)); }
  });
  p.querySelector("#mOpenWm")?.addEventListener("click", () => window.api.openExternal(it.itemId));
  p.querySelector("#mRaiseRules")?.addEventListener("click", openRaiseModal);
  p.querySelector("#mRaiseCopy")?.addEventListener("click", (e) => {
    const b = e.currentTarget;
    navigator.clipboard?.writeText(b.dataset.price).then(() => { b.textContent = "Copied"; setTimeout(() => { b.textContent = "Copy"; }, 1200); }).catch(() => {});
  });
  // window.prompt() does nothing in Electron, so the store name is edited in
  // place: the link turns the line into a field with Save / Cancel.
  p.querySelector("#mStoreEdit")?.addEventListener("click", (e) => { e.preventDefault(); mStoreEditing = true; renderPanel(); const f = $("mStoreInput"); f?.focus(); f?.select(); });
  const storeSave = () => {
    const name = ($("mStoreInput")?.value || "").trim();
    if (name) { myStore = name; localStorage.setItem("myStoreName", myStore); }
    mStoreEditing = false; renderMarket();
  };
  const storeCancel = () => { mStoreEditing = false; renderPanel(); };
  p.querySelector("#mStoreSave")?.addEventListener("click", storeSave);
  p.querySelector("#mStoreCancel")?.addEventListener("click", storeCancel);
  p.querySelector("#mStoreInput")?.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") storeSave(); if (e.key === "Escape") storeCancel(); });
  const linkIn = p.querySelector("#mLinkInput");
  const doLink = () => { if (linkAmazon(i, linkIn.value)) linkIn.value = ""; };
  p.querySelector("#mLinkBtn")?.addEventListener("click", doLink);
  linkIn?.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") doLink(); });
  p.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", () => { mEditing = { i, k: Number(b.dataset.edit) }; renderPanel(); $("mPriceInput")?.focus(); }));
  p.querySelectorAll("[data-cancel]").forEach((b) => b.addEventListener("click", () => { mEditing = null; renderPanel(); }));
  p.querySelectorAll("[data-save]").forEach((b) => b.addEventListener("click", () => saveEdit(i, Number(b.dataset.save))));
  p.querySelectorAll("#mPriceInput, #mLinkEdit").forEach((inp) => inp.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") saveEdit(i, mEditing.k);
    if (e.key === "Escape") { mEditing = null; renderPanel(); }
  }));
  p.querySelectorAll("[data-open]").forEach((b) => b.addEventListener("click", (e) => { e.preventDefault(); window.api.openAmazon(it.amz[Number(b.dataset.open)].asin); }));
  p.querySelectorAll("[data-unlink]").forEach((b) => b.addEventListener("click", () => {
    const k = Number(b.dataset.unlink);
    const a = it.amz[k];
    if (!confirm(`Unlink ${a.asin || "this typed price"} from ${it.sku || it.itemId}?`)) return;
    it.amz.splice(k, 1); syncAmz(i); mEditing = null; saveQuiet(); renderMarket();
  }));
  p.querySelectorAll("[data-show]").forEach((b) => b.addEventListener("click", () => showAmazonPage(it.amz[Number(b.dataset.show)].asin)));
}

function saveQuiet() { window.api.saveItems(items); }

// ---- profit at the buy box price (the box under Incentive) ----------------------------
// Cost, shipping and commission are the row's own numbers from the Incentive price list,
// so a number typed here is the one the price list shows, and the other way round.
const MIN_MARGIN_PCT = 10; // the least profit margin worth matching the buy box for
function profitFacts(i) {
  const f = rowFacts(i);
  // the price the sum is done at: the buy box price, or ours while no buy box has been read
  const price = f.bb ? f.bb.price : f.during > 0 ? f.during : null;
  const at = !f.bb ? "yours" : f.mine ? "holding" : "match";
  // Walmart's low incentive commission counts only for a price at least 4% under the Before
  // price (MIN_REDUCTION_PCT, as on the price list); above that it charges the regular one
  const before = safe(i, "before");
  const comField = before > 0 && price != null && price > before * (1 - MIN_REDUCTION_PCT / 100) + 0.005 ? "regCom" : "incCom";
  const num = (v) => (Number.isFinite(v) ? v : 0);
  const cost = num(safe(i, "cost")), shipping = num(safe(i, "shipping")), com = num(safe(i, comField));
  const ready = price != null && cost > 0;
  const profit = ready ? price * (1 - com / 100) - cost - shipping : null;
  return { price, at, comField, cost, shipping, com, profit, margin: ready ? (profit / price) * 100 : null };
}
function renderPfCard() {
  const box = $("mPfCard");
  if (!box) return;
  if (!items[mSelected]) { box.innerHTML = ""; return; }
  const p = profitFacts(mSelected);
  const shown = (n) => (n > 0 ? String(Math.round(n * 100) / 100) : "");
  const inc = p.comField === "incCom";
  box.innerHTML = `<div class="d-card-head"><h4>Profit</h4><span class="m-muted" id="mPfAt"></span></div>
    <div class="d-pf-body"><div class="d-form">
      <label class="d-f"><span>Cost</span><span class="d-box"><em>$</em><input class="d-in num" id="mPfCost" inputmode="decimal" value="${shown(p.cost)}" placeholder="0.00" /></span></label>
      <label class="d-f"><span>Shipping</span><span class="d-box"><em>$</em><input class="d-in num" id="mPfShip" inputmode="decimal" value="${shown(p.shipping)}" placeholder="0.00" /></span></label>
      <label class="d-f"><span>Commission</span><span class="d-box"><input class="d-in num" id="mPfCom" inputmode="decimal" value="${String(Math.round(p.com * 100) / 100)}" /><u title="${inc ? "The During Incentive commission from your price list." : "This price is less than 4% under your Before price, so Walmart charges the regular commission."}">% ${inc ? "incentive" : "regular"}</u></span></label>
    </div></div><div class="d-pf-res" id="mPfRes"></div>`;
  renderPfRes();
}
// the answer under the three boxes (drawn again on every key, the boxes are left alone)
function renderPfRes() {
  const el = $("mPfRes"), at = $("mPfAt");
  if (!el || !items[mSelected]) return;
  const p = profitFacts(mSelected);
  if (at) at.textContent = p.price == null ? "" : `${p.at === "match" ? "if you match the buy box" : p.at === "holding" ? "at your buy box price" : "at your price"} · ${fmt(p.price)}`;
  if (p.price == null) { el.innerHTML = `<span class="m-muted">Not scanned yet.</span>`; return; }
  if (!(p.cost > 0)) { el.innerHTML = `<span class="m-muted">Type a cost to see your profit.</span>`; return; }
  const kind = p.profit < 0 ? "bad" : p.margin < MIN_MARGIN_PCT ? "warn" : "ok";
  const tag = kind === "bad" ? "Loss" : kind === "warn" ? `Under ${MIN_MARGIN_PCT}%` : p.at === "match" ? "OK to match" : "";
  el.innerHTML = `<b class="v">${p.profit < 0 ? "−" : ""}$${money(Math.abs(p.profit))}</b><small>profit</small><b class="pc ${kind}">${p.margin < 0 ? "−" : ""}${Math.abs(p.margin).toFixed(1)}%</b><small>margin</small>${tag ? `<span class="d-pf-tag ${kind}">${tag}</span>` : ""}`;
}
// typing in one of the three boxes: the row's number changes at once, the answer follows,
// the file is saved a moment later; leaving the box makes it one step for Ctrl+Z
let pfBefore = null, pfTimer = null;
const pfBox = (t) => (t && /^mPf(Cost|Ship|Com)$/.test(t.id || "") ? t : null);
$("mPanel").addEventListener("focusin", (e) => { if (pfBox(e.target)) pfBefore = JSON.stringify(items); });
$("mPanel").addEventListener("keydown", (e) => {
  if (!pfBox(e.target)) return;
  e.stopPropagation(); // the sheet's and the tab's shortcuts stay out of these boxes
  if (e.key === "Enter") e.target.blur();
});
$("mPanel").addEventListener("input", (e) => {
  const box = pfBox(e.target), it = items[mSelected];
  if (!box || !it) return;
  const t = box.value.trim();
  const field = box.id === "mPfCost" ? "cost" : box.id === "mPfShip" ? "shipping" : profitFacts(mSelected).comField;
  const n = Number(t.replace(/[$,%\s]/g, ""));
  const ok = t === "" ? box.id !== "mPfCom" : Number.isFinite(n) && n >= 0 && (box.id !== "mPfCom" || n < 100);
  box.classList.toggle("bad", !ok);
  if (!ok) return; // a half-typed or impossible number changes nothing
  it[field] = t === "" ? 0 : n;
  renderPfRes();
  clearTimeout(pfTimer);
  pfTimer = setTimeout(saveQuiet, 400);
});
$("mPanel").addEventListener("change", (e) => {
  if (!pfBox(e.target)) return;
  clearTimeout(pfTimer);
  if (pfBefore && JSON.stringify(items) !== pfBefore) {
    undoStack.push(JSON.parse(pfBefore));
    if (undoStack.length > 100) undoStack.shift();
    redoStack = [];
    saveQuiet();
    if (mktPane()) baseRender(); // the price list beside this panel shows the new number
  }
  pfBefore = JSON.stringify(items);
});

// ---- a seller's price as your min or max ---------------------------------------------
// Click a seller in the table: a small pop-up offers to make that price the
// minimum or the maximum. It only fills the Repricer box; nothing is sent
// until Push to Walmart.
function closeSellPop() { $("mSellPop")?.classList.add("hidden"); }
function openSellPop(e, price, seller) {
  let pop = $("mSellPop");
  if (!pop) { pop = document.createElement("div"); pop.id = "mSellPop"; pop.className = "m-pop hidden"; $("market").appendChild(pop); }
  const can = !!$("mRpMin") && price > 0;
  pop.innerHTML = `<div class="m-pop-h">${esc(seller)} · ${fmt(price)}</div>` + (can
    ? `<button type="button" data-k="min">Make min ${fmt(price)}</button><button type="button" data-k="max">Make max ${fmt(price)}</button>`
    : `<div class="m-pop-n">Import your strategy first to set a min and max here.</div>`);
  pop.classList.remove("hidden");
  pop.style.left = Math.max(8, Math.min(e.clientX, window.innerWidth - pop.offsetWidth - 8)) + "px";
  pop.style.top = Math.max(8, Math.min(e.clientY + 10, window.innerHeight - pop.offsetHeight - 8)) + "px";
  pop.onclick = (ev) => {
    const k = ev.target.dataset?.k;
    if (!k) return;
    $(k === "min" ? "mRpMin" : "mRpMax").value = money(price);
    rpEdit();
    closeSellPop();
  };
}
document.addEventListener("click", (e) => { if (!e.target.closest("#mSellPop") && !e.target.closest(".d-sellers tbody tr")) closeSellPop(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSellPop(); }, true);

// ---- the terminal look, light or dark ---------------------------------------------------
// The terminal layout is the only one (asked for on 2026-12-01: "I only want the terminal
// view from now on"). The switch in the header (or T) goes between its light and its dark
// colours; the choice is kept between launches. The dark one is the same layout in dark
// colours (term-dark.css, made by tools/make-term-dark.js). The older "regular" look is no
// longer offered: its styles are still the base the terminal look is written on top of.
const VIEW_SAVED = { term: "terminal", termdark: "terminal-dark" };
let viewName = { "terminal-dark": "termdark", dark: "termdark" }[localStorage.getItem("viewMode")] || "term";
let termView = true; // (kept for the code that asks; it is always the terminal layout now)
const VIEW_LABEL = { term: "Light view", termdark: "Dark view" };
const viewOrder = () => ["term", "termdark"];
const viewNext = () => { const o = viewOrder(); return o[(o.indexOf(viewName) + 1) % o.length]; };
const TAB_NAME = { sheet: "Price list", market: "Market", comp: "Competitors" };
function applyView() {
  document.body.classList.add("term", "wb");
  // the window's frame: the top strip where the app draws it, and its colours follow the view
  document.body.classList.toggle("own-frame", !!window.api.ownFrame);
  document.body.classList.toggle("mac", window.api.platform === "darwin");
  $("wbTopTitle").textContent = `Walmart Listing Browser — ${TAB_NAME[appTab] || "Price list"}`;
  window.api.setFrame?.(viewName === "termdark");
  $("wbViewBtn").textContent = VIEW_LABEL[viewNext()];
  document.body.classList.toggle("dark", viewName === "termdark");
  $("mViewBtn").textContent = $("sViewBtn").textContent = $("cViewBtn").textContent = VIEW_LABEL[viewNext()];
}
function toggleView() {
  viewName = viewNext();
  localStorage.setItem("viewMode", VIEW_SAVED[viewName]);
  applyView();
  if (amazonPageShown) window.api.showAmazon(null, amazonBounds());
  if (appTab === "sheet") dockListing(); // the pane's bar changes height between the looks
}
$("mViewBtn").addEventListener("click", toggleView);
$("wbViewBtn").addEventListener("click", toggleView);
// a change of zoom changes the strip's height: the window's buttons are told to follow
{ let t = null; window.addEventListener("resize", () => { clearTimeout(t); t = setTimeout(() => window.api.setFrame?.(viewName === "termdark"), 150); }); }
$("railSet").addEventListener("click", () => $("mBbxBtn").click());
$("sViewBtn").addEventListener("click", toggleView);
// The header's Menu: export, import, scan settings and the view switch.
const menuShow = (on) => { $("mMenu").classList.toggle("hidden", !on); $("mMenuBtn").setAttribute("aria-expanded", on ? "true" : "false"); };
$("mMenuBtn").addEventListener("click", (e) => { e.stopPropagation(); menuShow($("mMenu").classList.contains("hidden")); });
document.addEventListener("click", (e) => { if (!e.target.closest("#mMenu") || e.target.closest("#mMenu button")) menuShow(false); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") menuShow(false); }, true);
applyView();

// ---- activity log ---------------------------------------------------------------------
// Every push, scan and import, newest first, kept across restarts (localStorage).
//   { id?, at, type: "push" | "scan" | "import" | "info" | "problem", sku?, text, result }
// An entry with an id is updated in place (a push goes WAITING → ACCEPTED / REJECTED).
const ACT_MAX = 300;
let act = (() => { try { const a = JSON.parse(localStorage.getItem("activity") || "[]"); return Array.isArray(a) ? a : []; } catch { return []; } })();
let actFilter = "all";
let actOpen = localStorage.getItem("actOpen") !== "0";
let actSeen = Number(localStorage.getItem("actSeen")) || 0;
const actPlain = (html) => String(html ?? "").replace(/<button[\s\S]*?<\/button>/gi, "").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
const actKind = (r) => (/ACCEPTED|DONE/.test(r) ? "w" : /WAITING/.test(r) ? "a" : /REJECTED|PROBLEM|FAILED/.test(r) ? "l" : "n");
function actAdd(e) {
  const now = Date.now();
  const i = e.id ? act.findIndex((x) => x.id === e.id) : -1;
  if (i >= 0) act[i] = { ...act[i], ...e, changedAt: now };
  else act.unshift({ at: now, ...e });
  act = act.slice(0, ACT_MAX);
  localStorage.setItem("activity", JSON.stringify(act));
  renderActivity();
}
function actChange(c, b) {
  if (!c.strategy) return `Taken off ${b.strategy || "its strategy"}`;
  const arrow = (name, was, now) => (was != null && Math.abs(was - now) >= 0.005 ? `${name} ${fmt(was)} → ${fmt(now)}` : was == null ? `${name} ${fmt(now)}` : "");
  const moved = b.strategy.toLowerCase() !== c.strategy.toLowerCase() ? `${b.strategy ? "Moved to" : "Added to"} ${c.strategy}` : "";
  return [moved, arrow("Min", b.min, c.min), arrow("Max", b.max, c.max)].filter(Boolean).join(" · ") || "No change";
}
function actToggle() {
  actOpen = !actOpen;
  localStorage.setItem("actOpen", actOpen ? "1" : "0");
  renderActivity();
}
function renderActivity() {
  const el = $("mActivity");
  if (!el) return;
  const fresh = act.filter((x) => (x.changedAt || x.at) > actSeen).length;
  const live = rpOn() && rFlow ? `<span class="m-spin"></span><span class="act-live">${esc(rFlow.text)}</span>` : "";
  const ICON = { w: "✓", a: "…", l: "!", n: "i" };
  const line = (x) => `<div class="act-ln${x.sku && x.type === "push" ? " go" : ""}" data-sku="${esc(x.type === "push" ? x.sku || "" : "")}"><span class="act-ic ${actKind(x.result || "")}">${ICON[actKind(x.result || "")]}</span><span class="t">${esc(when(x.at))}</span><span class="ty">${esc(String(x.type || ""))}</span><b>${esc(x.sku || "")}</b><span class="tx" title="${esc(x.text || "")}">${esc(x.text || "")}${x.note ? " · " + esc(x.note) : ""}</span><span class="rs"><span class="m-st ${actKind(x.result || "")}">${esc(String(x.result || "").toLowerCase())}</span></span></div>`;
  if (!actOpen) {
    const top = act[0];
    el.className = "m-act closed";
    el.innerHTML = `<div class="act-card"><div class="m-ph act-h" id="actHead" title="Open the activity log (A)"><span class="act-t"><i class="act-chev">▸</i>Activity</span>${live || (top ? `<span class="m-st ${actKind(top.result || "")}">${esc(String(top.result || "").toLowerCase())}</span><span class="act-last">${esc(when(top.at))} · ${esc(top.type)}${top.sku ? " · " + esc(top.sku) : ""} · ${esc(top.text || "")}</span>` : `<span class="act-last">nothing yet</span>`)}<span class="r">${fresh ? `<b class="act-new">${fresh} new</b>` : ""}<span class="act-hint">Show</span></span></div></div>`;
    return;
  }
  // open: everything shown counts as seen
  if (fresh) { actSeen = Date.now(); localStorage.setItem("actSeen", String(actSeen)); }
  const shown = act.filter((x) => actFilter === "all" || (actFilter === "push" && x.type === "push") || (actFilter === "scan" && x.type === "scan") || (actFilter === "problem" && actKind(x.result || "") === "l"));
  const f = (k, label) => `<button type="button" class="act-f${actFilter === k ? " on" : ""}" data-af="${k}">${label}</button>`;
  // the changes typed but not pushed yet, as a second list in the dock
  const waiting = rpOn() ? rPending().out : [];
  const waitLines = waiting.map((c) => `<div class="act-ln go" data-sku="${esc(c.sku)}"><span class="act-ic a">…</span><span class="t"></span><span class="ty">change</span><b>${esc(c.sku)}</b><span class="tx">${esc(actChange(c, rBase(c.sku)))}</span><span class="rs"><button type="button" class="linkish" data-rpundo="${esc(c.sku)}">Undo</button></span></div>`).join("");
  el.className = "m-act";
  el.innerHTML = `<div class="act-card"><div class="m-ph act-h" id="actHead" title="Collapse the activity log (A)"><span class="act-t"><i class="act-chev">▾</i>Activity</span>${f("all", "All")}${f("push", "Pushes")}${f("scan", "Scans")}${f("problem", "Problems")}<button type="button" class="act-f wait${actFilter === "waiting" ? " on" : ""}" data-af="waiting">Changes waiting · <span id="actWaitN">${waiting.length}</span></button>${live}<span class="r"><span class="act-hint">Hide</span></span></div>
    <div class="act-cols"><span></span><span>When</span><span>Type</span><span>SKU</span><span>What changed</span><span class="rs">Result</span></div>
    <div class="act-lines">${actFilter === "waiting" ? (waitLines || `<div class="act-none">No changes waiting.</div>`) : shown.length ? shown.map(line).join("") : `<div class="act-none">${act.length ? "Nothing of this kind yet." : "Nothing yet. Pushes, scans and imports will show up here."}</div>`}</div></div>`;
}
$("mActivity").addEventListener("click", (e) => {
  const f = e.target.closest("[data-af]");
  if (f) { actFilter = f.dataset.af; renderActivity(); return; }
  const un = e.target.closest("[data-rpundo]");
  if (un) { delete rEdits[rKey(un.dataset.rpundo)]; rSave(); renderMarket(); return; }
  const ln = e.target.closest(".act-ln.go");
  if (ln) { // a push line jumps to its listing
    const k = ln.dataset.sku.toLowerCase();
    const i = items.findIndex((it) => String(it.sku ?? "").trim().toLowerCase() === k && idOf(it));
    if (i >= 0) { mFilter = "all"; mSearch = ""; $("mSearch").value = ""; mSelected = i; mEditing = null; renderMarket(); }
    return;
  }
  if (e.target.closest("#actHead")) actToggle();
});

// ---- the Repricer box in a listing's panel -----------------------------------------------
// The strategy, minimum and maximum of the selected SKU, editable in place. It
// works on the Repricer tab's own state (repricerTab.js: rEdits, rSent, rpr) and
// sends through that tab's dialog, so the one-item test, the backup and the
// 10-minute gap between uploads all apply here too.
const rpOn = () => typeof rState === "function"; // repricerTab.js loads after this file
const rpSku = () => String(items[mSelected]?.sku ?? "").trim();
function rpTyping() { const a = document.activeElement; return !!a && $("mPanel").contains(a) && (a.tagName === "INPUT" || a.tagName === "TEXTAREA"); }
// The Repricer tab's state changed (an import, a send, an upload being followed).
function rpSync() {
  if (!inMarket() && !mktPane()) return;
  // what the Repricer code has to say goes into the activity log (a push logs its own lines, per SKU)
  if (rpOn() && rResult) {
    if (!rResult.logged) actAdd({ type: rResult.kind === "bad" ? "problem" : "info", text: actPlain(rResult.html), result: rResult.kind === "bad" ? "PROBLEM" : rResult.kind === "ok" ? "DONE" : "INFO" });
    rResult = null;
  }
  renderActivity();
  if (rpTyping()) renderRpFoot(); else renderPanel();
}
function rpNoteHtml() {
  const unfinished = !rFlow && rpr.test && (rpr.test.result === "sent" || rpr.test.result === "unclear");
  const h = rFlow ? `<span class="m-spin"></span><span>${esc(rFlow.text)}</span>`
    : rResult ? `<span>${rResult.html}</span><button class="mini" id="rResultX" type="button">Dismiss</button>`
    : rMoved.length ? `<span>Test failed: ${rMoved.length} other item${rMoved.length === 1 ? "" : "s"} changed.</span><button class="mini" id="rRestore" type="button">Put back</button>`
    : unfinished ? `<span>Test sent. Download the strategy again and import it.</span><button class="mini" id="rImportGo" type="button">Import</button>`
    : "";
  return h ? `<div class="d-note ${rFlow ? "busy" : rResult ? rResult.kind : rMoved.length ? "bad" : "info"}">${h}</div>` : "";
}
function renderRpCard() {
  const box = $("mRpCard");
  if (!box) return;
  if (!rpOn()) { box.innerHTML = `<div class="d-card-head"><h4>Repricer</h4></div><div class="d-rp-body"><p class="m-muted">Loading…</p></div>`; return; }
  const sku = rpSku(), s = sku ? rState(sku) : null;
  let body;
  if (!sku) body = `<p class="m-muted">No SKU on this row.</p>`;
  else if (!rpr.fileAt) body = `<p class="m-muted">Import your strategy to see min and max.</p><button type="button" class="primary wide" id="mRpImportGo">Import</button>`;
  else if (s?.missing) body = `<p class="m-muted">Walmart doesn't know this SKU.</p>`;
  else if (!rEditable(sku)) body = `<p class="m-muted">${rBusy ? "Reading from Walmart…" : "Not on a strategy."}</p><button type="button" class="wide" id="mRpAdd" ${rBusy || !keysReady() ? "disabled" : ""}>Add to a strategy</button>`;
  else {
    const v = rVal(sku);
    const names = [...new Set(Object.values(rpr.state).map((x) => x?.strategy).filter(Boolean))].sort();
    body = `<div class="d-form">
      <label class="d-f w3"><span>Strategy</span><span class="d-box"><input class="d-in" id="mRpS" list="mRpStrategies" value="${esc(v.strategy)}" placeholder="No strategy" /></span></label>
      <label class="d-f"><span>Min</span><span class="d-box"><em>$</em><input class="d-in num" id="mRpMin" inputmode="decimal" value="${esc(v.min)}" /></span></label>
      <label class="d-f"><span>Max</span><span class="d-box"><em>$</em><input class="d-in num" id="mRpMax" inputmode="decimal" value="${esc(v.max)}" /></span></label></div>
      <datalist id="mRpStrategies">${names.map((n) => `<option value="${esc(n)}"></option>`).join("")}</datalist>`;
  }
  box.innerHTML = `<div class="d-card-head"><h4>Repricer</h4></div><div class="d-rp-body">${body}<div id="mRpFoot"></div></div>`;
  box.querySelectorAll(".d-in").forEach((el) => {
    el.addEventListener("input", rpEdit);
    el.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") el.blur(); });
  });
  renderRpFoot();
}
function rpEdit() {
  const sku = rpSku(), k = rKey(sku), b = rBase(sku);
  const v = { strategy: $("mRpS").value, min: $("mRpMin").value, max: $("mRpMax").value };
  const untouched = v.strategy.trim().toLowerCase() === b.strategy.toLowerCase() && rNum(v.min) === b.min && rNum(v.max) === b.max;
  if (untouched) delete rEdits[k]; else rEdits[k] = v;
  delete rSent[k]; // typing over a sent change makes it a new one
  if (!rList.some((x) => rKey(x) === k)) rList.push(sku);
  rSave();
  renderRpFoot();
}
function renderRpFoot() {
  const el = $("mRpFoot");
  if (!el || !rpOn()) return;
  const sku = rpSku();
  let html;
  if (!sku || !rpr.fileAt || !rEditable(sku)) html = "";
  else {
    const k = rKey(sku), b = rBase(sku), c = rChange(sku), sent = rSent[k], v = rVal(sku);
    const f = rowFacts(mSelected);
    const minNow = rNum(v.min), maxNow = rNum(v.max);
    $("mRpS")?.classList.toggle("c", String(v.strategy || "").trim().toLowerCase() !== b.strategy.toLowerCase());
    $("mRpMin")?.classList.toggle("c", !!rEdits[k] && minNow !== b.min);
    $("mRpMax")?.classList.toggle("c", !!rEdits[k] && maxNow !== b.max);
    let tip = "";
    if (f.bb && f.lost && String(v.strategy || "").trim() && minNow > 0) {
      if (f.bb.price < minNow - 0.005) tip = `Your min is above the buy box (${fmt(f.bb.price)}). <button type="button" class="linkish" id="mRpMatch">Match it</button>`;
    }
    const arrow = (name, was, now) => (was != null && now != null && Math.abs(was - now) >= 0.005 ? `${name} ${fmt(was)} → ${fmt(now)}` : "");
    const short = !c || c.invalid ? "" : !c.strategy ? "Take off strategy"
      : [b.strategy.toLowerCase() !== c.strategy.toLowerCase() ? `Strategy → ${esc(c.strategy)}` : "", arrow("Min", b.min, c.min) || (b.min == null ? `Min ${fmt(c.min)}` : ""), arrow("Max", b.max, c.max) || (b.max == null ? `Max ${fmt(c.max)}` : "")].filter(Boolean).join(" · ");
    const { out } = rPending();
    const wait = (rpr.lastSendAt || 0) + (rpr.gateMs || 600000) - Date.now();
    const why = !out.length ? "" : rpr.sendsOff ? "Import your strategy first."
      : !keysReady() ? "Add your API keys first."
      : rFlow ? "Checking the last push…"
      : wait > 0 ? `Next push in ${Math.floor(wait / 60000)}:${String(Math.floor((wait % 60000) / 1000)).padStart(2, "0")}`
      : !rTested() ? "First push is a 1-item test." : "";
    const off = !out.length || rpr.sendsOff || !keysReady() || !!rFlow || wait > 0;
    const label = rTested() && (out.length > 1 || (out.length && !c)) ? `Push ${out.length} change${out.length === 1 ? "" : "s"}` : "Push to Walmart";
    const line = c?.invalid ? `<span class="bad">${esc(c.invalid)}</span>`
      : sent ? "Sent · waiting for Walmart"
      : c ? `${short} · <button type="button" class="linkish" id="mRpUndo">Undo</button>`
      : "";
    const under = [line, why ? esc(why) : ""].filter(Boolean).join(" · ");
    // changes typed on other listings ride along with the next push: say which, so the button's count is no surprise
    const others = out.filter((x) => rKey(x.sku) !== k);
    const known = new Set(items.map((x) => String(x.sku ?? "").trim().toLowerCase()));
    const waiting = !others.length ? "" : `<div class="d-wait"><div class="d-wait-h">${others.length === 1 ? "1 change is waiting on another SKU" : `${others.length} changes are waiting on other SKUs`}</div>${others.slice(0, 4).map((x) =>
      `<div class="d-wait-row">${known.has(x.sku.toLowerCase()) ? `<button type="button" class="linkish" data-rpgo="${esc(x.sku)}" title="Open this listing">${esc(x.sku)}</button>` : `<b>${esc(x.sku)}</b>`}<span>${esc(actChange(x, rBase(x.sku)))}</span><button type="button" class="linkish" data-rpundo="${esc(x.sku)}">Undo</button></div>`).join("")}${others.length > 4 ? `<div class="d-wait-row"><span>and ${others.length - 4} more</span></div>` : ""}</div>`;
    html = `${tip ? `<div class="d-tip">${tip}</div>` : ""}<button type="button" class="primary wide" id="mRpPush" ${off ? "disabled" : ""}>${label}</button>${under ? `<div class="d-foot">${under}</div>` : ""}${waiting}`;
  }
  if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
  // the panel's foot: Push says and does what the box's own button does; Match is on for a
  // losing listing whose min can be typed and is not at the buy box yet
  const ftPush = $("mFtPush"), boxPush = $("mRpPush"), ftMatch = $("mFtMatch");
  if (ftPush) { ftPush.textContent = boxPush ? boxPush.textContent.replace(/ to Walmart$/i, "") : "Push"; ftPush.disabled = !boxPush || boxPush.disabled; }
  if (ftMatch) { const g = rowFacts(mSelected); ftMatch.disabled = !($("mRpMin") && g.bb && g.lost && Math.abs(rNum($("mRpMin").value) - g.bb.price) >= 0.005); }
  const waitN = $("actWaitN");
  if (waitN) { const n = String(rPending().out.length); if (waitN.textContent !== n) { waitN.textContent = n; if (actFilter === "waiting") renderActivity(); } }
  const note = $("mRpNote"), nh = rpNoteHtml();
  if (note && note.dataset.html !== nh) { note.innerHTML = nh; note.dataset.html = nh; }
}
// a change waiting on another listing: open that listing, or drop the change
$("mPanel").addEventListener("click", (e) => {
  if (!rpOn()) return;
  const go = e.target.closest("[data-rpgo]"), un = e.target.closest("[data-rpundo]");
  if (go) {
    const j = items.findIndex((x) => String(x.sku ?? "").trim().toLowerCase() === go.dataset.rpgo.toLowerCase());
    if (j < 0) return;
    if (mktPane()) select(j); else { mSelected = j; mEditing = null; renderMarket(); }
  } else if (un) { delete rEdits[rKey(un.dataset.rpundo)]; rSave(); renderRpCard(); }
});
$("mPanel").addEventListener("click", (e) => {
  const id = e.target.id;
  if (!rpOn() || !id) return;
  const sku = rpSku();
  if (id === "mRpImportGo" || id === "rImportGo") openRImport();
  else if (id === "mRpAdd") rAddSkus([sku]);
  else if (id === "mRpMatch") { const f = rowFacts(mSelected); if (f.bb) { $("mRpMin").value = money(f.bb.price); rpEdit(); } }
  else if (id === "mRpUndo") { delete rEdits[rKey(sku)]; rSave(); renderRpCard(); }
  else if (id === "mRpPush") {
    openRSend();
    const pick = $("rSendPick"); // the one-item test sends one change: make it this listing's
    const opt = [...pick.options].find((o) => o.textContent.toLowerCase() === sku.toLowerCase());
    if (opt && pick.value !== opt.value) { pick.value = opt.value; pick.onchange?.(); }
  }
  else if (id === "rResultX") { rResult = null; rpSync(); }
  else if (id === "rRestore") rRestore();
});
$("mRpImport").addEventListener("click", () => { if (rpOn()) openRImport(); });
setInterval(() => { if ((inMarket() || mktPane()) && $("mRpFoot")) renderRpFoot(); }, 1000);

// ---- the screenshot pop-up (the eye in a row's panel) --------------------------------
let shotShown = null;
function openShotModal(it, shot) {
  shotShown = shot;
  $("shotTitle").textContent = it.sku || it.itemId;
  $("shotSub").textContent = `${shot.kind === "buybox" ? "Buy box" : "Seller list"} as Walmart showed it · ${when(shot.at)}`;
  $("shotImg").src = `${fileUrl(shot.file)}?t=${shot.at || 0}`;
  window.api.hideListing();
  hideAmazonPage();
  $("shotModal").classList.remove("hidden");
  $("shotClose").focus();
}
function closeShotModal() { $("shotModal").classList.add("hidden"); $("shotImg").removeAttribute("src"); shotShown = null; }
$("shotClose").addEventListener("click", closeShotModal);
$("shotModal").addEventListener("click", (e) => { if (e.target.id === "shotModal") closeShotModal(); });
$("shotModal").addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") closeShotModal(); });
$("shotFile").addEventListener("click", () => { if (shotShown) window.api.bbxShowShot(shotShown.file); });
$("shotFull").addEventListener("click", () => { if (shotShown) window.api.bbxOpenShot(shotShown.file); });

// The pencil's Save: a new link replaces the ASIN (and its read data); a typed
// price is kept as yours; an empty price means "read it from Amazon again".
function saveEdit(i, k) {
  const it = items[i];
  const a = it?.amz?.[k];
  if (!a) return;
  const linkText = String($("mLinkEdit")?.value ?? "").trim();
  const priceText = String($("mPriceInput")?.value ?? "").trim();
  let asin = a.asin;
  if (linkText) {
    const parsed = parseAsin(linkText);
    if (!parsed) { alert("That doesn't look like an Amazon listing. Paste the product page's URL or its 10-character ASIN (starts with B0…)."); $("mLinkEdit")?.focus(); return; }
    if (it.amz.some((o, j) => j !== k && o.asin === parsed)) { alert(`${parsed} is already linked to this SKU.`); return; }
    asin = parsed;
  }
  const changedAsin = asin !== a.asin;
  if (changedAsin) { a.asin = asin; a.title = ""; a.price = null; a.sold = null; a.prime = false; a.seller = null; a.offers = null; a.failed = false; a.robot = false; a.at = null; }
  if (priceText) {
    const v = Number(priceText.replace(/[^0-9.]/g, ""));
    if (!(v > 0)) { alert("Enter a price, like 149.99, or leave it blank to read it from Amazon."); $("mPriceInput")?.focus(); return; }
    a.price = Math.round(v * 100) / 100; a.manual = true; a.failed = false; a.robot = false; a.at = Date.now();
  } else if (a.manual) {
    a.manual = false; a.price = null; a.at = null; // back to reading it from Amazon
  }
  if (!a.asin && !a.manual) { it.amz.splice(k, 1); } // nothing to read and nothing typed
  syncAmz(i);
  mEditing = null;
  saveQuiet();
  renderMarket();
  if (a.asin && !a.manual && !mScan.running) readAmazonInto(a).then(() => { syncAmz(i); saveQuiet(); renderMarket(); });
}

// "https://www.amazon.com/Samsung-…/dp/B0CT4KQ9NM?…", "amazon.com/gp/product/B0…", or a bare ASIN
function parseAsin(text) {
  const t = String(text ?? "").trim();
  const m = /\/(?:dp|gp\/product|gp\/aw\/d|product)\/([A-Z0-9]{10})(?:[/?#]|$)/i.exec(t) || /^([A-Z0-9]{10})$/i.exec(t) || /\b(B0[A-Z0-9]{8})\b/i.exec(t);
  return m ? m[1].toUpperCase() : null;
}
function linkAmazon(i, text) {
  const it = items[i];
  const asin = parseAsin(text);
  if (!asin) { alert("That doesn't look like an Amazon listing. Paste the product page's URL or its 10-character ASIN (starts with B0…)."); return false; }
  if (!Array.isArray(it.amz)) it.amz = [];
  if (it.amz.some((a) => a.asin === asin)) { alert(`${asin} is already linked to this SKU.`); return false; }
  const entry = { asin, title: "", price: null, at: null };
  it.amz.push(entry);
  syncAmz(i);
  saveQuiet();
  renderMarket();
  // read it right away so the price shows without waiting for the next scan
  if (!mScan.running) readAmazonInto(entry).then(() => { syncAmz(i); saveQuiet(); renderMarket(); });
  return true;
}

async function readAmazonInto(entry) {
  if (entry.manual || !entry.asin) return;
  const r = await window.api.marketReadAmazon(entry.asin).catch(() => null);
  if (!r) { entry.failed = true; entry.at = Date.now(); return; }
  if (r.robot) { entry.robot = true; entry.at = Date.now(); return; }
  entry.robot = false;
  if (r.price > 0) {
    entry.price = r.price; entry.failed = false;
  } else {
    entry.failed = true; // keep the last known price
  }
  if (r.title) entry.title = r.title;
  entry.prime = !!r.prime;
  entry.seller = r.seller || null;
  entry.offers = Number.isInteger(r.offers) ? r.offers : null;
  entry.unavailable = !!r.unavailable;
  entry.sold = r.sold || null;
  entry.at = Date.now();
}

// ---- the scan ----------------------------------------------------------------------
// With API keys saved, one batched Pricing Insights call adds every SKU's win
// rate and suggested price up front. Then each listing's page is read for the
// buy box price and who holds it (the other sellers only where you hold it,
// for Room to raise), and each linked Amazon listing.
const rnd = (a, b) => a + Math.random() * (b - a);
// "matched/asked" SKU counts, "off" (no keys saved), "err" (the call failed),
// or from older builds "1" (API used) / "0" / "" (not used)
let mLastScanApi = localStorage.getItem("marketLastScanApi") || "";
let mLastScanN = Number(localStorage.getItem("marketLastScanN")) || 0; // listings the last full scan read
function apiScanText() {
  if (!apiReady() || mLastScanApi === "off") return "";
  if (mLastScanApi === "err") return " · Walmart API failed (see API)";
  const [got, asked] = mLastScanApi.split("/").map(Number);
  if (!mLastScanApi || mLastScanApi === "0") return "";
  if (!(asked > 0)) return " · with Walmart API";
  return got === asked ? " · Walmart API knew every SKU" : ` · Walmart API knew ${got} of ${asked} SKUs`;
}
window.api.onApiProgress?.(({ done, total }) => {
  if (mScan.running && mScan.step === "api") { mScan.current = `Walmart API: ${done} of ${total} SKUs`; mScan.stepN = `${done} of ${total}`; renderScanBar(); }
});
// One row's full read (every seller, a fresh screenshot), outside a full scan.
function readPageFor(i) { return runMarketScan([i]); }

// A listing with no price to read: out of stock, a robot check, a dead page.
// A row that had a price keeps it (dated), marked with what happened this time.
function noteNoPrice(id, r) {
  for (const i of rowsWithItem(id)) {
    const bb = items[i].buyBox;
    const what = { oos: r?.oos ?? null, robot: !!r?.robot || undefined, notFound: !!r?.notFound || undefined, stuck: !!r?.stuck || undefined };
    if (bb?.price > 0) items[i].buyBox = { ...bb, oos: what.oos, missedAt: Date.now(), shot: r?.shot ?? bb.shot ?? null };
    else items[i].buyBox = { failed: true, at: Date.now(), ...what, shot: r?.shot ?? null };
  }
  saveQuiet();
}

// opts.resume: carry on a stopped full scan. opts.auto: started by the
// schedule, so nothing pops up when it ends.
async function runMarketScan(onlyRows = null, opts = {}) {
  if (typeof compBusy !== "undefined" && compBusy) { if (!opts.auto) alert("A competitor's store is being read. Wait for it to finish, or stop it on the Competitors tab."); return; }
  if (mScan.running) return;
  const full = !onlyRows;
  const resume = full && opts.resume && mResume ? mResume : null;
  // opts.from: start a full scan at that listing's number (1 = the first); the ones before it are left as they are
  const from = full && !resume ? Math.max(1, Math.floor(Number(opts.from)) || 1) : 1;
  hideAmazonPage();
  mNotice = "";
  mScan = { running: true, done: 0, total: 0, base: 0, current: "", currentId: "", sku: "", step: "", stepN: "", stop: false, startedAt: Date.now(), auto: !!opts.auto, full, feed: [] };
  if (full && !resume) { setResume(null); localStorage.setItem("marketLastScanStart", String(Date.now())); }
  if (full && !resume && keysReady()) refreshIncentives(); // alongside the scan, not held up by it
  renderMarket();
  const rows = (onlyRows || items.map((_, i) => i).filter(inScope)).filter((i) => idOf(items[i]));
  let ids = [...new Set(rows.map((i) => idOf(items[i])))];
  const allN = ids.length;
  if (resume) ids = resume.ids.filter((id) => rowsWithItem(id).length);
  else if (from > 1) ids = ids.slice(Math.min(from, allN) - 1);
  const partial = from > 1 || !!resume?.partial; // not every listing is read by this scan
  if (!ids.length || mScan.stop) {
    mScan.running = false;
    renderMarket();
    if (!ids.length && !opts.auto) alert("No rows have an Item ID to look up. Add them on the Incentive price list tab.");
    return;
  }
  // where this scan's screenshots go: a new folder per full scan; a single
  // re-check replaces the row's picture in the scan it came from
  let scanId = resume ? resume.scanId : null;
  if (!scanId && !full) scanId = items[rows[0]]?.buyBox?.shot?.scanId || localStorage.getItem("marketLastScanId") || null;
  // started part-way: the pictures go in the last scan's folder, beside those of the listings
  // before it (a new folder would delete them: only the latest scan's pictures are kept)
  if (!scanId && from > 1) scanId = localStorage.getItem("marketLastScanId") || null;
  if (!scanId) { try { scanId = (await window.api.bbxNewScan()).scanId; } catch { scanId = null; } }
  if (full && scanId) localStorage.setItem("marketLastScanId", scanId);
  mScan.total = resume ? resume.total : allN;
  mScan.done = mScan.base = mScan.total - ids.length;
  mScan.startedAt = Date.now();
  renderMarket();
  // 1) Walmart API — every SKU in one go
  let usedApi = resume ? resume.usedApi : apiReady() ? "" : "off";
  if (apiReady() && !resume) {
    const skus = [...new Set(rows.map((i) => String(items[i].sku ?? "").trim()).filter(Boolean))];
    if (skus.length) {
      mScan.step = "api"; mScan.current = `Walmart API: 0 of ${skus.length} SKUs`; mScan.stepN = `0 of ${skus.length}`;
      renderMarket();
      const res = await window.api.marketInsights(skus).catch(() => null);
      if (!mScan.stop) {
        if (res?.ok) {
          usedApi = `${Object.keys(res.bySku).length}/${skus.length}`;
          mScan.feed.push({ id: "api", sku: "Walmart API", kind: "n", text: `${Object.keys(res.bySku).length} of ${skus.length}`, tip: "SKUs Walmart's API knew" });
          if (!Object.keys(res.bySku).length) mScan.apiNone = skus.length;
          for (const [sku, ins] of Object.entries(res.bySku)) {
            rememberApi(sku, ins, res.at);
          }
          for (const sku of res.missing || []) markNotInCatalog(sku, res.at);
          apiSettings.lastScan = res.at;
          saveQuiet();
          cacheBuyBoxes();
        } else {
          mScan.apiError = res?.error || "The Walmart API didn't answer.";
          usedApi = "err";
          mScan.feed.push({ id: "api", sku: "Walmart API", kind: "a", text: "failed", tip: mScan.apiError });
          localStorage.setItem("marketLastApiError", mScan.apiError);
        }
      }
      mScan.step = ""; mScan.current = ""; mScan.stepN = "";
      renderMarket();
    }
  }
  const amzSeen = new Map(); // asin → read result, so a SKU listed twice reads each ASIN once per scan
  // 2) the pages, read by one agent or by several at once. Every agent takes the next listing
  // off the same queue and reads it in a hidden view of its own (slot), so a listing gets the
  // same full read whatever the number of agents; only how many are under way differs.
  const queue = ids.slice();   // not handed out yet
  const unread = new Set(ids); // not read yet: what Resume picks up
  const again = new Set();     // listings handed out a second time (an answer that was for another listing)
  const stuck = mScan.stuck = new Map(); // item ID → what the reader was doing: listings given up after the time limit
  mScan.reading = new Map();   // agent → { id, sku, step, current, stepN }
  const want = () => (ids.length > 1 ? scanAgents : 1);
  let amzTurn = Promise.resolve(); // Amazon has one view: one page at a time, whatever the agents
  let live = 0, drained;
  const allDone = new Promise((res) => { drained = res; });
  const busy = new Set();
  const agent = async (k, delay) => {
    if (delay) await sleep(delay);
    while (!mScan.stop && k < want()) {
      const id = queue.shift();
      if (id == null) break;
      const rowsFor = items.map((_, i) => i).filter((i) => idOf(items[i]) === id);
      const sku = String(items[rowsFor[0]]?.sku || id);
      // the buy box, every seller with shipping, and the screenshot
      const now = { id, sku, step: "walmart", current: `Walmart: ${sku}`, stepN: "" };
      mScan.reading.set(k, now);
      renderMarket();
      // The reader gives a listing up by itself after its time limit ({ stuck }); the wait here
      // is a longer one behind it, so that nothing can hold a scan at one listing.
      let r = await Promise.race([
        window.api.marketReadWalmart(id, { full: true, scanId, store: myStore, slot: k }).catch(() => null),
        sleep(READ_BACKSTOP_MS).then(() => ({ itemId: id, price: null, noPrice: true, stuck: true, step: "waiting for an answer" })),
      ]);
      if (r?.stuck) { stuck.set(id, r.step || ""); console.error(`Scan: ${sku} (${id}) took too long (${r.step}); skipped`); }
      if (r?.robot) { // every read after this would fail too: stop here, Resume picks this one up again
        noteNoPrice(id, r);
        mScan.robotAt = Math.max(mScan.robotAt || 0, busy.size);
        mScan.stop = true; mScan.robot = true;
        mScan.reading.delete(k);
        break;
      }
      // Another agent met the robot check while this page was loading. A page that gave no
      // price may be that check as well: it stays unread, and Resume reads it again.
      if (mScan.robot && !(r && r.price)) { mScan.reading.delete(k); break; }
      // The answer has to be for the listing that was asked. One that isn't is dropped and the
      // listing is read once more; a second time, it counts as missed.
      if (r && r.itemId != null && String(r.itemId) !== String(id)) {
        console.error(`Scan: asked for ${id}, the answer was for ${r.itemId}`);
        r = null;
        if (!again.has(id)) { again.add(id); queue.push(id); mScan.reading.delete(k); continue; }
      }
      if (r && r.price) rememberPrice(r); else { markNoPrice(id); noteNoPrice(id, r); }
      unread.delete(id);
      // every Amazon listing linked to any row with this item ID
      const entries = [];
      if (AMAZON_ON && !mScan.stop) for (const i of rowsFor) for (const a of amzList(items[i])) if (!a.manual && a.asin) entries.push(a);
      if (entries.length) {
        const turn = amzTurn.then(async () => {
          for (let n = 0; n < entries.length; n++) {
            if (mScan.stop) break;
            const a = entries[n];
            now.current = `Amazon: ${a.asin}`; now.step = "amazon"; now.stepN = `${n + 1} of ${entries.length}`;
            renderMarket();
            if (amzSeen.has(a.asin)) { Object.assign(a, amzSeen.get(a.asin)); continue; }
            await readAmazonInto(a);
            amzSeen.set(a.asin, { price: a.price, title: a.title, prime: a.prime, seller: a.seller, offers: a.offers, at: a.at, failed: a.failed, robot: a.robot, unavailable: a.unavailable, sold: a.sold });
            rowsFor.forEach(syncAmz);
            saveQuiet();
            if (n < entries.length - 1) await sleep(rnd(AMZ_PAUSE_MS[0], AMZ_PAUSE_MS[1]));
          }
        });
        amzTurn = turn.catch(() => {});
        await turn.catch((e) => console.error("Amazon read failed:", e));
      }
      mScan.done++;
      mScan.feed.push(feedLine(rowsFor[0], id));
      mScan.reading.delete(k);
      saveQuiet();
      renderMarket();
      if (!mScan.stop && ids.length > 1) await sleep(WM_PAUSE_MS);
    }
  };
  // Starts the agents that are wanted and not running: at the start of the scan, and again
  // when the slider is moved up while it runs. (Moved down, the ones above the new number stop
  // after the listing they are on.)
  mScan.grow = () => {
    let started = 0;
    for (let k = 0; k < want() && !mScan.stop && queue.length - started > 0; k++) {
      if (busy.has(k)) continue;
      busy.add(k); live++;
      agent(k, started++ * AGENT_STAGGER_MS).catch((e) => console.error("Scan agent failed:", e))
        .finally(() => { busy.delete(k); mScan.reading.delete(k); if (!--live) drained(); });
    }
    if (!live) drained();
  };
  mScan.grow();
  await allDone;
  mScan.grow = null;
  mScan.reading.clear();
  window.api.marketTrimAgents?.(1)?.catch(() => {}); // the extra hidden views are closed: each holds a whole page
  const left = ids.filter((id) => unread.has(id));
  const stopped = left.length > 0;
  const robot = mScan.robot;
  const robotMany = robot && mScan.robotAt > 1;
  mScan.running = false;
  // Several agents brought the robot check on: the slider itself goes back to 1, so it shows
  // what Resume will run. Moving it up again is the user's call.
  if (robotMany) setScanAgents(1, true);
  if (full) {
    setResume(stopped ? { ids: left, total: mScan.total, scanId, usedApi, startedAt: resume?.startedAt || mScan.startedAt, partial } : null);
    if (robot) mNotice = `Scan paused: Walmart asked for a robot check. Open any listing in the Incentive price list tab's pane, pass the check there, then press Resume scan.${robotMany ? " Agents is set back to 1: move the slider up to read more at once." : ""}`;
  }
  if (full && !stopped) {
    mLastScan = Date.now();
    mLastScanMs = mLastScan - mScan.startedAt;
    mLastScanApi = usedApi;
    mLastScanN = mScan.total;
    localStorage.setItem("marketLastScan", String(mLastScan));
    localStorage.setItem("marketLastScanMs", String(mLastScanMs));
    localStorage.setItem("marketLastScanN", String(mLastScanN));
    localStorage.setItem("marketLastScanApi", usedApi);
  }
  const apiError = mScan.apiError, apiNone = mScan.apiNone;
  // a robot check needs the user: a desktop notification, whichever window is in front
  if (robot && full) window.api.notify?.({ title: "Scan paused: Walmart robot check", body: `Paused at ${mScan.total - left.length} of ${mScan.total}. Open a listing in the Price list tab, pass the check, then press Resume scan.` })?.catch(() => {});
  actScan(full, stopped, robot, mScan.total);
  if (full && stuck.size) {
    const names = [...stuck].map(([id, step]) => `${String(items[rowsWithItem(id)[0]]?.sku || id)}${step ? ` (${step})` : ""}`);
    actAdd({ type: "scan", sku: `${stuck.size} listing${stuck.size === 1 ? "" : "s"}`, text: `took too long and ${stuck.size === 1 ? "was" : "were"} skipped: ${names.slice(0, 6).join(", ")}${names.length > 6 ? ` and ${names.length - 6} more` : ""}`, result: "PROBLEM" });
  }
  renderMarket();
  // 3) the results file for other apps — after every scan, finished or not
  await writeBbxExport({ scanId, startedAt: resume?.startedAt || mScan.startedAt, complete: full && !stopped && !partial });
  if (opts.auto) return;
  if (apiError) openApiModal(`The Walmart API part of the scan failed, so win rates and suggested prices are missing (buy boxes were read from the pages as usual). ${apiError}`, true);
  else if (apiNone) openApiModal(`Walmart's API connected, but returned nothing for any of your ${apiNone} SKU${apiNone === 1 ? "" : "s"}, so there are no win rates or suggested prices (buy boxes were read from the pages as usual). Pricing Insights only covers published items in this seller account, looked up by the exact SKU in Seller Center — check the SKUs match, and that these keys belong to the same account.`, true);
  else if (full && !stopped) showSummary();
}
// a full scan, in the activity log
function actScan(full, stopped, robot, total) {
  if (!full) return;
  const fs = items.map((_, i) => i).filter((i) => idOf(items[i])).map(rowFacts);
  const mins = mLastScanMs >= 90000 ? Math.round(mLastScanMs / 60000) + " min" : Math.round(mLastScanMs / 1000) + " s";
  if (stopped) actAdd({ type: "scan", sku: `${total} listings`, text: robot ? "paused: Walmart asked for a robot check" : "stopped before the end", result: robot ? "PROBLEM" : "STOPPED" });
  else actAdd({ type: "scan", sku: `${total} listings`, text: `${fs.filter((f) => f.lost).length} losing · ${fs.filter((f) => f.mine).length} winning · ${mins}`, result: "DONE" });
}

// ---- buy box check: the results file, the settings dialog -----------------------------------
// One row per SKU for other apps (the format is documented in the README).
function bbxExportRows() {
  const iso = (t) => (t ? new Date(t).toISOString() : null);
  const numOr = (n) => (Number.isFinite(n) ? n : null);
  const base = items.map((_, i) => i).filter((i) => idOf(items[i])).map((i) => ({ i, rp: rpOf(items[i]) }));
  const seen = new Set();
  const out = [];
  for (const { i, rp } of base) {
    const it = i >= 0 ? items[i] : null;
    const sku = String(rp?.sku ?? it?.sku ?? "").trim();
    const itemId = String(it ? idOf(it) : rp?.itemId ?? "").trim();
    const key = (sku || itemId).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const f = i >= 0 ? rowFacts(i) : null;
    const bb = it?.buyBox || null;
    const sellers = f ? f.sellers : [];
    const me = f?.me || null;
    const rival = sellers.find((s) => !s.mine) || null; // sellers are sorted by total, so this is the cheapest other seller
    const myPrice = numOr(rp?.price) ?? numOr(me?.price) ?? numOr(f?.api?.currentPrice) ?? (f && f.during > 0 ? f.during : null);
    const myTotal = me ? me.total : myPrice;
    const missed = !!(bb?.missedAt && bb.missedAt > (bb.at || 0));
    const readStatus = !itemId ? "no-item-id" : !bb ? "not-scanned" : bb.robot ? "robot-check" : bb.notFound ? "not-found"
      : bb.oos && (missed || !(bb.price > 0)) ? "out-of-stock" : bb.failed || missed ? "failed" : bb.price > 0 ? "ok" : "not-scanned";
    out.push({
      sku, itemId,
      strategy: rp?.strategy ?? null,
      myPrice, minPrice: numOr(rp?.min), maxPrice: numOr(rp?.max), inventory: numOr(rp?.inventory), status: rp?.status ?? null,
      buyBoxPrice: f?.bb ? f.bb.price : null,
      buyBoxSeller: f?.bb?.seller ?? null,
      buyBoxIsMine: f?.known ? f.mine : null,
      myRank: me ? me.rank : null,
      sellerCount: sellers.length,
      lowestCompetitorPrice: rival ? rival.price : null,
      lowestCompetitorShipping: rival ? rival.shipping : null,
      lowestCompetitorTotal: rival ? rival.total : null,
      lowestCompetitorSeller: rival ? rival.seller : null,
      gap: rival && myTotal != null ? round2m(myTotal - rival.total) : null,
      outOfStock: bb?.oos ?? null,
      sellers: sellers.map((s) => ({ rank: s.rank, seller: s.seller, price: s.price, shipping: s.shipping, shippingNote: s.shipNote, total: s.total, isMe: s.mine, hasBuyBox: s.isBB, wfs: !!s.wfs })),
      screenshot: bb?.shot?.file ?? null,
      screenshotKind: bb?.shot?.kind ?? null,
      walmartFunded: f?.wf ? { status: f.wf.status, priceAfterIncentive: wfAfter(f.wf), offerPrice: f.wf.price ?? null, start: iso(f.wf.start), end: iso(f.wf.end) } : null,
      scannedAt: iso(missed ? bb.missedAt : bb?.at),
      readStatus,
      listingUrl: itemId ? `https://www.walmart.com/ip/${itemId}` : null,
    });
  }
  return out;
}
let bbxLastExport = null; // { ok, path, rows } | { error }
async function writeBbxExport(scan = {}) {
  const payload = {
    scanId: scan.scanId || null,
    scanStartedAt: scan.startedAt ? new Date(scan.startedAt).toISOString() : null,
    scanFinishedAt: new Date().toISOString(),
    scanComplete: !!scan.complete,
    store: myStore,
    rows: bbxExportRows(),
  };
  bbxLastExport = await window.api.bbxWriteExport(payload).catch((e) => ({ error: String(e?.message || e) }));
  if (bbxLastExport?.error) console.error(bbxLastExport.error);
  return bbxLastExport;
}

function bbxStatus(text, kind) {
  const el = $("bbxStatus");
  if (!el || $("bbxModal").classList.contains("hidden")) return;
  el.textContent = text || "";
  el.className = "status" + (kind ? " " + kind : "");
}
function renderBbxModal() {
  // the path's last three parts fit the row; the whole path is the tooltip
  const full = bbx.settings.exportPath || "";
  const parts = full.split(/[\\/]/);
  $("bbxExportPath").textContent = parts.length > 4 ? "…" + (full.includes("\\") ? "\\" : "/") + parts.slice(-3).join(full.includes("\\") ? "\\" : "/") : full;
  $("bbxExportPath").title = full;
  renderIncState();
  renderStkState();
}
function fillBbxForm() {
  const st = bbx.settings;
  $("bbxSchedOn").checked = !!st.scheduleOn;
  $("bbxHours").value = String(st.everyHours ?? 3);
  $("bbxShots").checked = !!st.shots;
}
async function saveBbxForm() {
  const v = { scheduleOn: $("bbxSchedOn").checked, everyHours: Number($("bbxHours").value), shots: $("bbxShots").checked };
  if (!(v.everyHours >= 0.5 && v.everyHours <= 48)) { bbxStatus("Scan every 0.5 to 48 hours.", "error"); $("bbxHours").focus(); return false; }
  bbx.settings = await window.api.bbxSave(v);
  return true;
}
function openBbxModal() {
  fillBbxForm();
  window.api.hideListing();
  hideAmazonPage();
  $("bbxModal").classList.remove("hidden");
  renderBbxModal();
  bbxStatus(bbxLastExport?.error || "", bbxLastExport?.error ? "error" : "");
}
function closeBbxModal() { $("bbxModal").classList.add("hidden"); }
$("mBbxBtn").addEventListener("click", openBbxModal);
$("bbxCancel").addEventListener("click", closeBbxModal);
$("bbxModal").addEventListener("click", (e) => { if (e.target.id === "bbxModal") closeBbxModal(); });
$("bbxModal").addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") closeBbxModal(); });
$("bbxSave").addEventListener("click", async () => { if (await saveBbxForm()) { closeBbxModal(); renderMarket(); } });
$("bbxFolder").addEventListener("click", async () => {
  const dir = await window.api.bbxPickFolder();
  if (!dir) return;
  bbx.settings = await window.api.bbxSave({ exportDir: dir });
  renderBbxModal();
});
$("bbxFolderOpen").addEventListener("click", () => window.api.bbxOpenExportFolder());
$("incKeys").addEventListener("click", () => { closeBbxModal(); openApiModal("", false); });
$("incRefresh").addEventListener("click", () => refreshIncentives());
$("bbxFolderReset").addEventListener("click", async () => { bbx.settings = await window.api.bbxSave({ exportDir: "" }); renderBbxModal(); });
(async () => {
  try {
    const got = await window.api.bbxGet();
    bbx = { settings: { ...bbx.settings, ...(got?.settings || {}) } };
    // the old once-a-day switch carries over as the new schedule's switch
    if (!localStorage.getItem("bbxSchedMigrated")) {
      localStorage.setItem("bbxSchedMigrated", "1");
      let old = null;
      try { old = JSON.parse(localStorage.getItem("marketSchedule") || "null"); } catch { /* none */ }
      if (old?.on && !bbx.settings.scheduleOn) bbx.settings = await window.api.bbxSave({ scheduleOn: true });
    }
  } catch { /* defaults */ }
  try { setIncentives(await window.api.incentivesGet()); } catch { /* none stored */ }
  try { const g = await window.api.stockGet(); if (g?.settings) stk.settings = { ...stk.settings, ...g.settings }; setStock(g?.stock); } catch { /* none stored */ }
  bbxLoaded = true;
  renderMarket();
  // stock is read again shortly after launch (the numbers kept from last time show meanwhile)
  setTimeout(() => { if (stkReady() && Date.now() - stk.at > 2 * 60000) refreshStock(); }, 4000);
  // a list older than half an hour is read again shortly after launch
  setTimeout(async () => { await refreshApiSettings(); if (keysReady() && Date.now() - wf.at > 30 * 60000) refreshIncentives(); }, 6000);
})();

// ---- Walmart API keys (settings dialog) ---------------------------------------------------
function renderApiBtn() {
  const b = $("mApiBtn");
  if (!b) return;
  b.classList.toggle("attention", !apiReady());
  b.title = apiReady()
    ? `Walmart API connected (${apiSettings.env === "sandbox" ? "sandbox" : "production"}) — the scan adds win rates and suggested prices from Pricing Insights`
    : "Connect your Walmart seller API keys — the scan then adds win rates and suggested prices";
  const scan = $("mScanBtn");
  if (scan) scan.title = apiReady()
    ? `Pull win rates from the Walmart API, then read each listing's buy box price and holder${AMAZON_ON ? ", then each linked Amazon listing" : ""}`
    : `Read each listing's Walmart buy box price and who holds it${AMAZON_ON ? ", then each linked Amazon listing" : ""}`;
}
async function refreshApiSettings() {
  try { apiSettings = await window.api.getApiSettings(); } catch { /* keep defaults */ }
  renderApiBtn();
}
const setApiEnv = (env) => { $("apiSandbox").checked = env === "sandbox"; };
const apiEnvValue = () => ($("apiSandbox").checked ? "sandbox" : "production");
function openApiModal(message, isError) {
  const msg = $("apiMsg");
  msg.textContent = message || "";
  msg.className = "api-msg" + (isError ? " error" : "") + (message ? "" : " hidden");
  const state = $("apiState");
  state.textContent = keysReady() ? (apiSettings.env === "sandbox" ? "Keys saved · sandbox" : "Keys saved") : "Not connected";
  state.className = "api-state " + (keysReady() ? "on" : "off");
  $("apiClientId").value = apiSettings.clientId || "";
  $("apiSecret").value = "";
  $("apiSecret").type = "password";
  $("apiReveal").classList.remove("on");
  $("apiSecret").placeholder = apiSettings.hasSecret ? "Saved — leave blank to keep it" : "Client Secret";
  setApiEnv(apiSettings.env || "production");
  $("apiTestState").textContent = "";
  $("apiTestState").className = "api-test-state";
  $("apiRemove").classList.toggle("hidden", !(apiSettings.clientId || apiSettings.hasSecret));
  window.api.hideListing();
  hideAmazonPage();
  $("apiModal").classList.remove("hidden");
  setTimeout(() => $(apiSettings.clientId ? "apiSecret" : "apiClientId").focus(), 30);
}
function closeApiModal() { $("apiModal").classList.add("hidden"); }
const apiFormValues = () => ({ clientId: $("apiClientId").value.trim(), clientSecret: $("apiSecret").value.trim(), env: apiEnvValue() });

$("apiReveal").addEventListener("click", () => {
  const f = $("apiSecret");
  const show = f.type === "password";
  f.type = show ? "text" : "password";
  $("apiReveal").classList.toggle("on", show);
  $("apiReveal").title = show ? "Hide the secret" : "Show the secret";
  f.focus();
});
$("mApiBtn").addEventListener("click", () => {
  const err = mLastScanApi === "err" ? localStorage.getItem("marketLastApiError") : "";
  openApiModal(err ? `The last scan's Walmart API call failed: ${err}` : "", !!err);
});
$("apiCancel").addEventListener("click", closeApiModal);
$("apiModal").addEventListener("click", (e) => { if (e.target.id === "apiModal") closeApiModal(); });
$("apiModal").addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") closeApiModal(); });
$("apiKeysLink").addEventListener("click", () => window.api.openApiKeys());
$("apiTest").addEventListener("click", async () => {
  const v = apiFormValues();
  if (!v.clientId || (!v.clientSecret && !apiSettings.hasSecret)) {
    $("apiTestState").textContent = "Enter the Client ID and Client Secret first.";
    $("apiTestState").className = "api-test-state error";
    return;
  }
  $("apiTestState").textContent = "Connecting to Walmart…";
  $("apiTestState").className = "api-test-state";
  $("apiTest").disabled = true;
  const res = await window.api.testApi(v);
  $("apiTest").disabled = false;
  $("apiTestState").textContent = res?.ok
    ? (res.items != null ? `Connected ✓ — Pricing Insights sees ${res.items} item${res.items === 1 ? "" : "s"} in this account.` : "Connected ✓ — Walmart accepted these keys.")
    : (res?.error || "Connection failed.");
  $("apiTestState").className = "api-test-state " + (res?.ok ? "ok" : "error");
});
$("apiSave").addEventListener("click", async () => {
  const v = apiFormValues();
  if (!v.clientId) { $("apiClientId").focus(); return; }
  if (!v.clientSecret && !apiSettings.hasSecret) { $("apiSecret").focus(); return; }
  apiSettings = await window.api.saveApiSettings(v);
  closeApiModal();
  renderMarket();
  refreshIncentives(); // new keys: read the Walmart-funded list right away
});
$("apiRemove").addEventListener("click", async () => {
  apiSettings = await window.api.saveApiSettings({ clear: true });
  closeApiModal();
  renderMarket();
});
[$("apiClientId"), $("apiSecret")].forEach((el) => el.addEventListener("keydown", (e) => { if (e.key === "Enter") $("apiSave").click(); }));
refreshApiSettings();

// ---- Linnworks API keys (settings dialog) ---------------------------------------------------
// Reached from Scan settings and from the Stock box on a listing. The secret and the token are
// never shown again once saved: a blank box means "keep the one already stored".
function openStkModal(message, isError) {
  const st = stk.settings;
  const msg = $("stkMsg");
  msg.textContent = message || "";
  msg.className = "api-msg" + (isError ? " error" : "") + (message ? "" : " hidden");
  $("stkState").textContent = stkReady() ? "Keys saved" : "Not connected";
  $("stkState").className = "api-state " + (stkReady() ? "on" : "off");
  $("stkAppId").value = st.appId || "";
  for (const [id, has, name] of [["stkSecret", st.hasSecret, "Application Secret"], ["stkToken", st.hasToken, "Token"]]) {
    $(id).value = "";
    $(id).type = "password";
    $(id).placeholder = has ? "Saved — leave blank to keep it" : name;
  }
  document.querySelectorAll("#stkModal .api-eye").forEach((b) => b.classList.remove("on"));
  $("stkAuto").checked = st.auto !== false;
  $("stkEvery").value = String(st.everyMin ?? 15);
  $("stkLowAt").value = String(st.lowAt ?? 0);
  $("stkTestState").textContent = "";
  $("stkTestState").className = "api-test-state";
  $("stkRemove").classList.toggle("hidden", !(st.appId || st.hasSecret || st.hasToken));
  window.api.hideListing();
  hideAmazonPage();
  $("stkModal").classList.remove("hidden");
  setTimeout(() => $(!st.appId ? "stkAppId" : !st.hasSecret ? "stkSecret" : !st.hasToken ? "stkToken" : "stkAppId").focus(), 30);
}
function closeStkModal() { $("stkModal").classList.add("hidden"); }
const stkFormValues = () => ({ appId: $("stkAppId").value.trim(), appSecret: $("stkSecret").value.trim(), token: $("stkToken").value.trim(),
  auto: $("stkAuto").checked, everyMin: Number($("stkEvery").value), lowAt: Number($("stkLowAt").value) });
// which of the three keys is still missing, in words ("" when none is)
function stkFormMissing(v) {
  const need = [!v.appId && "the Application ID", !v.appSecret && !stk.settings.hasSecret && "the Application Secret", !v.token && !stk.settings.hasToken && "the Token"].filter(Boolean);
  return need.length ? `Enter ${need.join(need.length > 2 ? ", " : " and ").replace(/, ([^,]*)$/, " and $1")} first.` : "";
}
const stkSay = (text, kind) => { $("stkTestState").textContent = text; $("stkTestState").className = "api-test-state" + (kind ? " " + kind : ""); };
document.querySelectorAll("#stkModal .api-eye").forEach((b) => b.addEventListener("click", () => {
  const f = $(b.dataset.eye);
  const show = f.type === "password";
  f.type = show ? "text" : "password";
  b.classList.toggle("on", show);
  f.focus();
}));
$("stkKeys").addEventListener("click", () => { closeBbxModal(); openStkModal(stkReady() && stkStale() ? `The last read of Linnworks failed: ${stk.error}` : "", stkReady() && stkStale()); });
$("stkRefresh").addEventListener("click", () => refreshStock());
$("stkCancel").addEventListener("click", closeStkModal);
$("stkModal").addEventListener("click", (e) => { if (e.target.id === "stkModal") closeStkModal(); });
$("stkModal").addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") closeStkModal(); });
$("stkGuide").addEventListener("click", () => window.api.stockOpenGuide());
$("stkTest").addEventListener("click", async () => {
  const v = stkFormValues(), need = stkFormMissing(v);
  if (need) { stkSay(need, "error"); return; }
  stkSay("Connecting to Linnworks…");
  $("stkTest").disabled = true;
  const res = await window.api.stockTest(v, stkSkus()).catch((e) => ({ error: String(e?.message || e) }));
  $("stkTest").disabled = false;
  stkSay(res?.ok ? (res.asked ? `Connected ✓ — ${res.found} of ${res.asked} SKUs found.` : "Connected ✓") : (res?.error || "Connection failed."), res?.ok ? "ok" : "error");
});
$("stkSave").addEventListener("click", async () => {
  const v = stkFormValues(), need = stkFormMissing(v);
  if (need) { stkSay(need, "error"); $(!v.appId ? "stkAppId" : !v.appSecret && !stk.settings.hasSecret ? "stkSecret" : "stkToken").focus(); return; }
  if (v.auto && !(v.everyMin >= 5 && v.everyMin <= 240)) { stkSay("Read every 5 to 240 minutes.", "error"); $("stkEvery").focus(); return; }
  if (!(v.lowAt >= 0 && v.lowAt <= 9999)) { stkSay("Low at 0 to 9999.", "error"); $("stkLowAt").focus(); return; }
  if (!(v.everyMin >= 5 && v.everyMin <= 240)) delete v.everyMin; // switched off with the box left odd: the last good number stays
  stk.settings = await window.api.stockSave(v);
  closeStkModal();
  renderMarket();
  refreshStock(); // new keys: read the stock right away
});
$("stkRemove").addEventListener("click", async () => {
  stk.settings = await window.api.stockSave({ clear: true });
  setStock(null);
  closeStkModal();
  renderMarket();
});
[$("stkAppId"), $("stkSecret"), $("stkToken")].forEach((el) => el.addEventListener("keydown", (e) => { if (e.key === "Enter") $("stkSave").click(); }));
// Run → Stop → Resume: a stopped scan keeps its place (and its screenshot
// folder); Start over drops what's left and begins a new scan.
$("mScanBtn").addEventListener("click", () => {
  if (mScan.running) { mScan.stop = true; renderScanBar(); }
  else if (mResume) runMarketScan(null, { resume: true });
  else scanFrom(startAt());
});
$("mScanOverBtn").addEventListener("click", () => { if (!mScan.running) { setResume(null); runMarketScan(); } });

// ---- starting a scan part-way -------------------------------------------------------------
// The "Start at" box under the scan: a listing's number in the scan (see scanOrder). Empty or 1
// is a scan of everything. It shows only when a scan could start: not while one runs, and not
// while one is paused (then the button resumes it).
function startAt() {
  const n = Math.floor(Number($("mStartAt")?.value));
  return n > 1 ? Math.min(n, Math.max(1, scanOrder().length)) : 1;
}
function scanFrom(n) {
  if (mScan.running) return;
  if ($("mStartAt")) $("mStartAt").value = ""; // one scan: the next press of Scan now reads everything
  if (n > 1) runMarketScan(null, { from: n }); else runMarketScan();
}
$("mStartAt")?.addEventListener("input", () => renderScanBar());
$("mStartAt")?.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter" && !mScan.running && !mResume) scanFrom(startAt()); });
// Right-click a listing in the table: scan from that listing, or re-check just it.
(() => {
  const menu = $("mRowMenu"), tb = $("mTbody");
  if (!menu || !tb) return;
  let row = -1;
  const hide = () => menu.classList.add("hidden");
  tb.addEventListener("contextmenu", (e) => {
    const tr = e.target.closest(".wb-row[data-i]");
    if (!tr) return;
    e.preventDefault();
    row = Number(tr.dataset.i);
    const id = idOf(items[row]), order = scanOrder(), at = order.indexOf(id) + 1;
    if (!id || !at) { hide(); return; }
    const busy = mScan.running;
    $("mRowScanFrom").textContent = `Scan from here · ${at} of ${order.length}`;
    $("mRowScanFrom").dataset.at = String(at);
    $("mRowScanFrom").disabled = $("mRowRecheck").disabled = busy;
    menu.title = busy ? "A scan is running" : "";
    menu.classList.remove("hidden");
    menu.style.left = `${Math.max(4, Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 6))}px`;
    menu.style.top = `${Math.max(4, Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 6))}px`;
  });
  $("mRowScanFrom").addEventListener("click", (e) => { hide(); scanFrom(Number(e.currentTarget.dataset.at) || 1); });
  $("mRowRecheck").addEventListener("click", () => { hide(); if (!mScan.running && items[row]) readPageFor(row); });
  document.addEventListener("pointerdown", (e) => { if (!menu.classList.contains("hidden") && !e.target.closest("#mRowMenu")) hide(); }, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hide(); }, true);
  window.addEventListener("blur", hide);
})();

// ---- schedule: every N hours ------------------------------------------------------------
// While the app is open, a full scan starts by itself N hours after the last
// one started (Buy box check → "Scan every N hours"). If the app was closed
// when one was due, it runs shortly after launch. A scheduled scan stays in
// the background: no tab switch, no pop-up at the end.
function nextScanAt() {
  if (!bbx.settings.scheduleOn) return null;
  const last = Number(localStorage.getItem("marketLastScanStart")) || 0;
  const hours = Math.min(48, Math.max(0.5, Number(bbx.settings.everyHours) || 3));
  return last ? last + hours * 3600000 : Date.now();
}
function scheduleTick() {
  if (!bbxLoaded || mScan.running) return;
  const next = nextScanAt();
  if (next == null || Date.now() < next) return;
  if (!items.some(idOf)) return;
  runMarketScan(null, { auto: true });
}
setInterval(scheduleTick, 30000);
setTimeout(scheduleTick, 20000);

// ---- the Amazon page, shown for a robot check -------------------------------------------
let amazonPageShown = false;
function amazonBounds() {
  const r = $("mPanel").getBoundingClientRect(); // over the listing's panel; the bar to close it is above the list
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}
function showAmazonPage(asin) {
  $("mAmzBar").classList.remove("hidden");
  amazonPageShown = true;
  window.api.showAmazon(asin, amazonBounds());
}
function hideAmazonPage() {
  if (!amazonPageShown) return;
  amazonPageShown = false;
  $("mAmzBar").classList.add("hidden");
  window.api.hideAmazon();
}
$("mAmzHide").addEventListener("click", () => { hideAmazonPage(); if (mSelected >= 0) runMarketScan([mSelected]); });
window.addEventListener("resize", () => { if (amazonPageShown) window.api.showAmazon(null, amazonBounds()); });

// ---- Raise rules (settings dialog) -----------------------------------------------------------
let raiseUnit = "$";
const numIn = (id) => { const v = String($(id).value).replace(/[$,%\s]/g, ""); return v === "" ? null : (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : NaN); };
function raiseFormValues() {
  return { minGap: numIn("raiseMinGap"), minGapPct: numIn("raiseMinGapPct"), under: numIn("raiseUnder"), underUnit: raiseUnit, round99: $("raiseRound").checked, maxRaise: numIn("raiseMax") };
}
function fillRaiseForm(r) {
  const show = (v) => (v == null || v === "" ? "" : String(v));
  $("raiseMinGap").value = show(r.minGap);
  $("raiseMinGapPct").value = show(r.minGapPct);
  $("raiseUnder").value = show(r.under);
  $("raiseMax").value = show(r.maxRaise);
  $("raiseRound").checked = !!r.round99;
  raiseUnit = r.underUnit === "%" ? "%" : "$";
  renderRaiseForm();
}
// The unit toggle and a worked example that follows the form as you type.
function renderRaiseForm() {
  document.querySelectorAll("#raiseModal .raise-unit button").forEach((b) => b.classList.toggle("on", b.dataset.unit === raiseUnit));
  const v = raiseFormValues();
  const ex = $("raiseExample");
  if ([v.minGap, v.minGapPct, v.under, v.maxRaise].some(Number.isNaN)) { ex.textContent = "Use plain numbers, like 2 or 2.50."; ex.className = "raise-example error"; return; }
  const rules = { ...v, under: v.under ?? 0 };
  const cur = 134.27, next = 164.5;
  const r = raiseFor({ bb: { price: cur, others: 1 }, mine: true, sellers: [{ seller: "Next seller", price: next, mine: false }] }, rules);
  ex.className = "raise-example";
  ex.innerHTML = `Example: you hold the buy box at ${fmt(cur)}, the next seller is at ${fmt(next)} — ${r.ok
    ? `flagged, suggested <b>${fmt(r.target)}</b>.`
    : "not flagged with these rules."}`;
}
function openRaiseModal() {
  fillRaiseForm(raiseRules);
  window.api.hideListing();
  hideAmazonPage();
  $("raiseModal").classList.remove("hidden");
  setTimeout(() => $("raiseMinGap").focus(), 30);
}
function closeRaiseModal() { $("raiseModal").classList.add("hidden"); }
$("mRaiseRulesBtn").addEventListener("click", openRaiseModal);
$("mRaiseBtn").addEventListener("click", () => { mFilter = mFilter === "raise" ? "all" : "raise"; renderMarket(); });
document.querySelectorAll("#raiseModal .raise-unit button").forEach((b) => b.addEventListener("click", () => { raiseUnit = b.dataset.unit; renderRaiseForm(); }));
["raiseMinGap", "raiseMinGapPct", "raiseUnder", "raiseMax"].forEach((id) => $(id).addEventListener("input", renderRaiseForm));
$("raiseRound").addEventListener("change", renderRaiseForm);
$("raiseReset").addEventListener("click", () => fillRaiseForm(RAISE_DEFAULTS));
$("raiseCancel").addEventListener("click", closeRaiseModal);
$("raiseModal").addEventListener("click", (e) => { if (e.target.id === "raiseModal") closeRaiseModal(); });
$("raiseModal").addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") closeRaiseModal(); if (e.key === "Enter" && e.target.tagName === "INPUT" && e.target.type === "text") $("raiseSave").click(); });
$("raiseSave").addEventListener("click", () => {
  const v = raiseFormValues();
  const bad = ["raiseMinGap", "raiseMinGapPct", "raiseUnder", "raiseMax"].find((id) => Number.isNaN(numIn(id)));
  if (bad) { $(bad).focus(); return; }
  raiseRules = { ...v, under: v.under ?? 0 };
  localStorage.setItem("raiseRules", JSON.stringify(raiseRules));
  closeRaiseModal();
  renderMarket();
});

// ---- Linnworks mapping import ---------------------------------------------------------------
function renderLwModal(status, kind) {
  const el = $("lwStatus");
  if (status != null) { el.textContent = status; el.className = "status" + (kind ? " " + kind : ""); }
  const matched = items.filter((it) => idOf(it) && lwOf(it)).length;
  const groups = new Set(items.filter((it) => idOf(it) && lwOf(it)).map(lwOf)).size;
  $("lwCurrent").textContent = lwMeta
    ? `${lwMeta.file} · imported ${when(lwMeta.at)} · ${lwMeta.pairs} Walmart SKUs under ${lwMeta.inv} Linnworks SKUs · ${matched} rows here matched into ${groups} groups`
    : "No mapping imported yet — every row stands on its own.";
  $("lwClear").classList.toggle("hidden", !lwMeta);
}
function openLwModal() { renderLwModal("", ""); window.api.hideListing(); hideAmazonPage(); $("lwModal").classList.remove("hidden"); }
function closeLwModal() { $("lwModal").classList.add("hidden"); }
$("mLwBtn").addEventListener("click", openLwModal);
$("lwClose").addEventListener("click", closeLwModal);
$("lwModal").addEventListener("click", (e) => { if (e.target.id === "lwModal") closeLwModal(); });
$("lwModal").addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") closeLwModal(); });
$("lwChoose").addEventListener("click", async () => {
  renderLwModal("Reading the file…");
  const res = await window.api.importLinnworks();
  if (res?.canceled) { renderLwModal("", ""); return; }
  if (!res || res.error) { renderLwModal(res?.error || "Couldn't read that file.", "error"); return; }
  const map = {};
  const inv = new Set();
  for (const { inv: lw, channel } of res.pairs) { map[String(channel).trim().toLowerCase()] = String(lw).trim(); inv.add(String(lw).trim()); }
  for (const k of Object.keys(lwPick)) { if (map[k]) delete lwPick[k]; else map[k] = lwPick[k]; } // a SKU picked by hand stays unless the file now covers it
  localStorage.setItem("lwPick", JSON.stringify(lwPick));
  lwMap = map;
  lwMeta = { file: res.file, at: Date.now(), pairs: res.pairs.length, inv: inv.size };
  localStorage.setItem("lwMap", JSON.stringify(lwMap));
  localStorage.setItem("lwMeta", JSON.stringify(lwMeta));
  mergeGroupAmz();
  saveQuiet();
  renderMarket();
  refreshStock(); // the rows' Linnworks SKUs may have changed
  const matched = items.filter((it) => idOf(it) && lwOf(it)).length;
  renderLwModal(`Imported. ${matched} of ${items.filter(idOf).length} rows matched a Linnworks SKU; their Amazon links are now shared within each group.`, "ok");
});
$("lwClear").addEventListener("click", () => {
  if (!confirm("Remove the Linnworks mapping? Rows keep their Amazon links; they just stop being shared.")) return;
  lwMap = {}; lwMeta = null; lwPick = {};
  localStorage.removeItem("lwMap"); localStorage.removeItem("lwMeta"); localStorage.removeItem("lwPick");
  renderMarket();
  refreshStock();
  renderLwModal("Mapping removed.", "");
});

// The filter chips beside the search box: All / Losing / Winning / Out of stock / Not read.
function setMarketFilter(f) {
  mFilter = !MATCH_FILTERS_ON && f.startsWith("pf") ? "all" : f;
  const shown = items.map((_, i) => i).filter((i) => idOf(items[i]) && rowMatches(i));
  if (!shown.includes(mSelected)) mSelected = shown[0] ?? -1; // the panel follows the filter
  mEditing = null;
  renderMarket();
}
document.querySelectorAll("#mFilters .m-chip").forEach((b) => b.addEventListener("click", () => setMarketFilter(b.dataset.f)));

// ---- the Tools line -----------------------------------------------------------------------
// One line under the filters that opens the tools as a menu (picked from
// docs/preview/tools-options.png: option 3). The tools are the same buttons as before, so
// their keys (E, comma) and the rail's Settings button work with the menu shut.
function toolsOpen() { return !$("mToolsMenu").classList.contains("hidden"); }
function toolsItems() { return [...$("mToolsMenu").querySelectorAll("button:not(.hidden)")]; }
// under the line and as wide as it; above the line when the window is too short for that
function toolsPlace() {
  const menu = $("mToolsMenu");
  const r = $("mToolsBtn").getBoundingClientRect(), h = menu.offsetHeight;
  const below = r.bottom + 6 + h <= window.innerHeight - 8;
  menu.style.left = `${r.left}px`;
  menu.style.width = `${r.width}px`;
  menu.style.top = `${below ? r.bottom + 6 : Math.max(8, r.top - 6 - h)}px`;
}
function toolsShow(focusFirst) {
  const btn = $("mToolsBtn");
  $("mToolsMenu").classList.remove("hidden");
  btn.classList.add("open");
  btn.setAttribute("aria-expanded", "true");
  toolsPlace();
  if (focusFirst) toolsItems()[0]?.focus();
}
function toolsHide(backToLine) {
  if (!toolsOpen()) return;
  $("mToolsMenu").classList.add("hidden");
  const btn = $("mToolsBtn");
  btn.classList.remove("open");
  btn.setAttribute("aria-expanded", "false");
  if (backToLine) btn.focus();
}
// a click made from the keyboard (Enter, Space) carries detail 0: the first tool takes the focus
$("mToolsBtn").addEventListener("click", (e) => { if (toolsOpen()) toolsHide(); else toolsShow(e.detail === 0); });
// picking a tool shuts the menu (the tool's own click has already run)
$("mToolsMenu").addEventListener("click", (e) => { if (e.target.closest("button")) toolsHide(); });
// so does a click anywhere else, the window changing size or losing focus
document.addEventListener("pointerdown", (e) => { if (toolsOpen() && !e.target.closest("#mToolsMenu, #mToolsBtn")) toolsHide(); }, true);
// while the column scrolls the menu stays with its line (a scroll that is still settling when
// the line is clicked must not shut it), and shuts once the line has left the column
$("wbSide").addEventListener("scroll", () => {
  if (!toolsOpen()) return;
  const r = $("mToolsBtn").getBoundingClientRect(), s = $("wbSide").getBoundingClientRect();
  if (r.bottom <= s.top || r.top >= s.bottom) toolsHide(); else toolsPlace();
});
window.addEventListener("resize", () => toolsHide());
window.addEventListener("blur", () => toolsHide());
// The keys while the menu is open: Esc shuts it, the arrows walk its lines, Enter and Space
// press the line in focus (the browser does that), and the Market's own keys wait.
function toolsKey(e) {
  if (!toolsOpen()) return false;
  if (e.key === "Escape") toolsHide(true);
  else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const its = toolsItems(), at = its.indexOf(document.activeElement);
    its[e.key === "ArrowDown" ? (at + 1) % its.length : at <= 0 ? its.length - 1 : at - 1]?.focus();
  }
  return true;
}

// ---- filters, search, export ---------------------------------------------------------------
$("mSearch").addEventListener("input", () => { mSearch = $("mSearch").value.trim(); renderMarket(); });
$("mMissedBtn").addEventListener("click", () => { mFilter = mFilter === "missed" ? "all" : "missed"; renderMarket(); });
$("mRetryBtn").addEventListener("click", () => {
  const rows = items.map((_, i) => i).filter((i) => idOf(items[i]) && rowFacts(i).missed);
  if (rows.length) runMarketScan(rows);
});
$("mSearch").addEventListener("keydown", (e) => e.stopPropagation());

// The rows shown (the filter chip and the search in effect), as a sheet.
const FILTER_NAME = { all: "all", lost: "losing", won: "winning", wf: "walmart-funded", oos: "out-of-stock", missed: "not-read", pfok: "ok-to-match", pflow: "under-10", pfnone: "no-cost" };
function marketRows(indices) {
  return indices.map((i) => {
    const f = rowFacts(i);
    const rival = f.sellers.find((s) => !s.mine) || null;
    const gap = f.me && f.bb && !f.mine ? Math.round((f.me.total - (f.sellers.find((s) => s.isBB)?.total ?? f.bb.price)) * 100) / 100 : "";
    return [f.it.sku, f.it.itemId, f.during > 0 ? f.during : "",
      f.bb ? (f.mine ? "Winning" : f.lost ? "Losing" : "") : f.it.buyBox?.oos ? "Out of stock" : "",
      f.bb ? f.bb.price : "", f.bb ? (f.mine ? myStore : f.bb.seller || "") : "",
      f.me ? f.me.total : "", f.rank ?? "", f.sellers.length || "", gap,
      rival ? rival.seller : "", rival ? rival.total : "",
      f.wf?.status === "enrolled" ? "Funded" : f.wf ? "Eligible" : "",
      f.low ?? "", stkOf(f.it)?.state === "ok" ? stkOf(f.it).available : "", f.bb?.at ? new Date(f.bb.at).toLocaleString() : "", f.it.note || ""];
  });
}
$("mExportBtn").addEventListener("click", async () => {
  const shown = items.map((_, i) => i).filter((i) => idOf(items[i]) && rowMatches(i));
  if (!shown.length) { alert("No rows are shown to export."); return; }
  const cols = ["SKU", "Item ID", "Our Price", "Buy Box", "Buy Box Price", "Buy Box Seller", "My Listed Price", "My Rank", "Sellers", "Above Buy Box By",
    "Lowest Other Seller", "Lowest Other Price", "Walmart-funded", "Amazon Buy Box", "Stock", "Checked", "Notes"];
  // while Amazon is switched off its column is left out of the file: heading, cells and width together;
  // the same for Stock (available in Linnworks) while Linnworks isn't connected
  const amzCol = cols.indexOf("Amazon Buy Box"), stkCol = cols.indexOf("Stock");
  const cut = (row) => row.filter((_, k) => (AMAZON_ON || k !== amzCol) && (stkReady() || k !== stkCol));
  const name = `market-${mFilter === "all" && !mSearch ? "all" : FILTER_NAME[mFilter] || "shown"}`;
  const res = await window.api.exportSheet({ head: cut(cols), rows: marketRows(shown).map(cut), name, widths: cut([30, 14, 12, 12, 14, 24, 14, 9, 9, 16, 24, 16, 15, 14, 9, 20, 30]) });
  finishExport(res, shown.length);
});

// ---- end-of-scan pop-up ------------------------------------------------------------------------
function summaryRows() {
  return items.map((_, i) => i).filter((i) => idOf(items[i])).map((i) => rowFacts(i)).filter((f) => f.cheaper)
    .sort((a, b) => (b.during - b.low) - (a.during - a.low));
}
// Ticked rows of one pop-up section, exported as CSV or Excel.
function wireSumExport(box, rows, head, toRow, name, widths, csvBtn, xlsxBtn) {
  const go = async (ext) => {
    const picked = [...box.querySelectorAll("input[type=checkbox]")].filter((c) => c.checked).map((c) => rows[Number(c.dataset.k)]);
    if (!picked.length) { alert("Tick at least one row."); return; }
    const out = picked.map(toRow);
    const res = await window.api.exportSheet({ head, rows: out, name, ext, widths });
    finishExport(res, out.length);
  };
  csvBtn.disabled = xlsxBtn.disabled = !rows.length;
  csvBtn.onclick = () => go("csv");
  xlsxBtn.onclick = () => go("xlsx");
}
function showSummary() {
  const all = items.map((_, i) => i).filter(inScope).map(rowFacts); // the listings the scan covers
  const won = all.filter((f) => f.mine).length, lost = all.filter((f) => f.lost).length;
  const unread = all.filter((f) => !f.known).length;
  $("mSumBox").textContent = `You hold the buy box on ${won} of ${all.length} listing${all.length === 1 ? "" : "s"}${lost ? `, and lost it on ${lost}` : ""}${unread ? ` · ${unread} couldn't be told` : ""}.`;

  // Walmart: you hold the buy box with the next seller far above (left out while room to raise is switched off)
  $("mSumRaise").classList.toggle("hidden", !RAISE_ON);
  $("mRaiseRulesSum").classList.toggle("hidden", !RAISE_ON);
  const raise = RAISE_ON ? raiseRows() : [];
  const rbox = $("mRaiseRows");
  $("mRaiseText").textContent = raise.length
    ? `On ${raise.length} listing${raise.length === 1 ? "" : "s"} you hold the buy box and the next seller is well above you. Tick the ones to export.`
    : "No listing has room to raise under your raise rules.";
  $("mRaiseTable").classList.toggle("hidden", !raise.length);
  rbox.innerHTML = raise.map(({ f, r }, k) =>
    `<label class="m-sum-row"><input type="checkbox" checked data-k="${k}" /><span class="sku">${esc(f.it.sku || f.it.itemId)}</span><span class="num">${fmt(r.current)}</span><span class="num nx">${fmt(r.next)}<small>${esc(r.nextSeller)}</small></span><span class="num match">${fmt(r.target)}</span></label>`).join("");
  wireSumExport(rbox, raise, ["SKU", "Item ID", "Your Price", "Next Seller", "Next Seller Price", "Gap", "Gap %", "Suggested Price"],
    ({ f, r }) => [f.it.sku, f.it.itemId, r.current, r.nextSeller, r.next, r.gap, Math.round(r.gapPct * 10) / 10, r.target],
    "raise-prices", [26, 14, 12, 24, 16, 10, 10, 16], $("mRaiseCsv"), $("mRaiseXlsx"));

  // Amazon: cheaper than you (the whole part is left out while Amazon is switched off)
  $("mSumAmz").classList.toggle("hidden", !AMAZON_ON);
  const rows = summaryRows();
  const box = $("mSumRows");
  $("mSumText").textContent = rows.length
    ? `Amazon is cheaper than you on ${rows.length} listing${rows.length === 1 ? "" : "s"}. Tick the ones to export.`
    : "Amazon isn't undercutting any of your listings. Nothing to match today.";
  $("mSumTable").classList.toggle("hidden", !rows.length);
  box.innerHTML = rows.map((f, k) =>
    `<label class="m-sum-row"><input type="checkbox" checked data-k="${k}" /><span class="sku">${esc(f.it.sku || f.it.itemId)}</span><span class="num">${fmt(f.during)}</span><span class="num amz">${fmt(f.low)}</span><span class="num match">${fmt(f.low)}</span></label>`).join("");
  wireSumExport(box, rows, ["SKU", "Item ID", "Our Price", "Amazon Buy Box", "Match Price", "Walmart Buy Box", "Buy Box Seller"],
    (f) => [f.it.sku, f.it.itemId, f.during, f.low, f.low, f.bb ? f.bb.price : "", f.bb ? (f.mine ? myStore : f.bb.seller || "") : ""],
    "amazon-match", [26, 14, 12, 16, 14, 16, 22], $("mSumCsv"), $("mSumXlsx"));

  window.api.hideListing();
  $("mSummary").classList.remove("hidden");
}
function closeSummary() { $("mSummary").classList.add("hidden"); }
$("mSumClose").addEventListener("click", closeSummary);
$("mSumLost").addEventListener("click", () => { closeSummary(); setMarketFilter("lost"); });
$("mRaiseRulesSum").addEventListener("click", () => { closeSummary(); openRaiseModal(); });
$("mSummary").addEventListener("click", (e) => { if (e.target.id === "mSummary") closeSummary(); });
$("mSummary").addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") closeSummary(); });

// ---- keyboard: the sheet's shortcuts stay out of the Market tab ---------------------------------
window.addEventListener("keydown", (e) => {
  if (!inMarket()) return;
  if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (toolsKey(e)) { e.stopImmediatePropagation(); return; }
  // Esc belongs to the pop-up that is open: it goes on to that pop-up's own handler
  if (e.key === "Escape" && document.querySelector(".modal-overlay:not(.hidden)")) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const rows = mOrder;
    const at = rows.indexOf(mSelected);
    const ni = Math.min(rows.length - 1, Math.max(0, at + (e.key === "ArrowDown" ? 1 : -1)));
    if (rows[ni] != null) { mSelected = rows[ni]; mEditing = null; renderMarket(); document.querySelector(`#mTbody [data-i="${rows[ni]}"]`)?.scrollIntoView({ block: "nearest" }); }
  }
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (!document.querySelector(".modal-overlay:not(.hidden)") && !e.repeat) {
    if (k === "/") { e.preventDefault(); $("mSearch").focus(); }
    else if (k === "a") actToggle();
    else if (k === "t") toggleView();
    else if (k === "s" && e.shiftKey && !mScan.running) $("mScanBtn").click();
    else if (k === "r") $("mRecheck")?.click();
    else if (k === "m") $("mRpMatch")?.click();
    else if (k === "p") { const b = $("mRpPush"); if (b && !b.disabled) b.click(); }
    else if (k === "e") $("mExportBtn").click();
    else if (k === ",") $("mBbxBtn").click();
  }
  e.stopImmediatePropagation();
}, true);

// ---- start ---------------------------------------------------------------------------------------
setTab(appTab);
