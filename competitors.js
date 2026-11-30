// Competitors tab — what another seller has in their Walmart store, split into
// the listings you also sell and the ones you don't carry.
//
// Runs after renderer.js, market.js and repricerTab.js and shares their
// globals (items, $, esc, fmt, when, money, idOf, rowFacts, appTab, mScan …).
// The tab lives inside the Market section (same header, same styles); the
// main process reads the store (main.js: compRead) and keeps the results.
//
//   comp.sellers[key] = { name, url, heading, at, pages, stopped, robot, note, items: [{ itemId, title, price }] }

const inComp = () => appTab === "comp";
let comp = { sellers: {} };
let cSel = localStorage.getItem("compSel") || "";   // the seller shown, by key (lower-case name)
let cFilter = "new";                                 // new (you don't carry) | have | all
let cSellerSearch = "", cFind = "";
let cSort = localStorage.getItem("compSort") || "reviews";   // "" (store order) | price | rating | reviews
let cSortUp = false;
const cStars = (r) => { const n = Math.round(r); return "★".repeat(n) + `<i>${"★".repeat(5 - n)}</i>`; };
let compBusy = null;                                 // a store being read: { key, name, text, items }
let cNote = "";                                      // why the last read came back empty, in words
const cKey = (name) => String(name ?? "").trim().toLowerCase();
// Shared listings: one list across every store read, by how many of them carry each listing
const SHARED = "*shared";
let shMin = Math.min(5, Math.max(2, Number(localStorage.getItem("compShMin")) || 2));  // carried by at least this many
let shOff = new Set((() => { try { return JSON.parse(localStorage.getItem("compShOff") || "[]"); } catch { return []; } })()); // stores left out
let shSort = "n", shSortUp = false, shPop = null;   // shPop: the open drop-down (min | stores)
let compQueue = null;                               // "Read all stores" in progress: { left, stop }

// Sellers met in your scans (with how often they are on your listings and how
// often they beat you there), plus any added by link.
function compSellers() {
  const map = new Map();
  items.forEach((it, i) => {
    if (!idOf(it)) return;
    const f = rowFacts(i);
    for (const s of f.sellers) {
      if (s.mine || !s.seller) continue;
      const k = cKey(s.seller);
      const e = map.get(k) || { key: k, name: s.seller, on: 0, beats: 0, url: null };
      e.on++;
      if (f.me ? s.total < f.me.total - 0.005 : s.isBB) e.beats++;
      if (s.sellerUrl && !e.url) e.url = s.sellerUrl;
      map.set(k, e);
    }
  });
  for (const [k, v] of Object.entries(comp.sellers)) {
    const e = map.get(k) || { key: k, name: v.name, on: 0, beats: 0, url: null };
    if (v.url) e.url = v.url; // the link a store was last read from wins
    e.read = v;
    map.set(k, e);
  }
  return [...map.values()].sort((a, b) => b.on - a.on || a.name.localeCompare(b.name));
}
// Your own listings by item ID, with your price there.
function myItemPrices() {
  const m = new Map();
  items.forEach((it, i) => { const id = idOf(it); if (id && !m.has(id)) { const f = rowFacts(i); m.set(id, { sku: it.sku, price: f.me ? f.me.price : f.during }); } });
  return m;
}

function renderCompetitors() {
  if (!inComp()) return;
  const sellers = compSellers();
  if (cSel !== SHARED && !sellers.some((s) => s.key === cSel)) cSel = sellers[0]?.key || "";
  const q = cSellerSearch.toLowerCase();
  const shown = sellers.filter((s) => !q || s.name.toLowerCase().includes(q));
  $("cCount").textContent = sellers.length ? `${shown.length} of ${sellers.length}` : "";
  const nStores = sharedStores().length;
  const sharedRow = q ? "" : `<div class="c-row c-shared${cSel === SHARED ? " sel" : ""}" data-key="${SHARED}"><div class="m-li"><div class="g"><div class="t"><b>Shared listings</b></div>
      <div class="s">${nStores ? `Across the ${nStores} store${nStores === 1 ? "" : "s"} you've read` : "Listings several sellers carry"}</div></div>
      <div class="e">${nStores > 1 ? `<b>${sharedRows().all.length}</b><span class="c-sub">items</span>` : ""}</div></div></div>`;
  $("cList").innerHTML = sharedRow + (shown.length ? shown.map((s) => {
    const n = s.read?.items?.length;
    return `<div class="c-row${s.key === cSel ? " sel" : ""}" data-key="${esc(s.key)}"><div class="m-li"><div class="g"><div class="t"><b>${esc(s.name)}</b></div>
      <div class="s">${s.on ? `On ${s.on} of your listings · beats you on ${s.beats}` : "Added by link"}</div></div>
      <div class="e">${compBusy?.key === s.key ? `<span class="m-reading"><span class="m-spin"></span></span>` : n ? `<b>${n}</b><span class="c-sub">items</span>` : `<span class="c-sub">not read</span>`}</div></div></div>`;
  }).join("") : `<div class="c-empty">${sellers.length ? "No seller matches." : "No sellers yet. Run a scan on the Market tab, or add a seller by link below."}</div>`);
  $("mLastScan").textContent = compBusy ? `Reading ${compBusy.name} · ${compBusy.text}${compBusy.items ? ` · ${compBusy.items} items` : ""}${compQueue?.left ? ` · ${compQueue.left} more store${compQueue.left === 1 ? "" : "s"} after this` : ""}` : "";
  $("mLastScan").classList.remove("warn");
  $("cStopBtn").classList.toggle("hidden", !compBusy);
  if (cSel === SHARED) renderSharedPanel(); else renderCompPanel(sellers.find((s) => s.key === cSel) || null);
}

// ---- Shared listings ------------------------------------------------------------------------
const sharedStores = () => Object.entries(comp.sellers).filter(([, v]) => v.items?.length).map(([k, v]) => ({ key: k, name: v.name, n: v.items.length })).sort((a, b) => a.name.localeCompare(b.name));
function sharedRows() {
  const mine = myItemPrices(), map = new Map();
  let total = 0;
  for (const st of sharedStores()) {
    if (shOff.has(st.key)) continue;
    for (const x of comp.sellers[st.key].items) {
      const id = String(x.itemId);
      const e = map.get(id) || { itemId: id, title: x.title, who: [], rating: null, reviews: null };
      if (e.who.some((w) => w.key === st.key)) continue;
      e.who.push({ key: st.key, name: st.name, price: x.price > 0 ? x.price : null });
      if (e.rating == null && x.rating != null) e.rating = x.rating;
      if (x.reviews != null) e.reviews = Math.max(e.reviews ?? 0, x.reviews);
      if (!map.has(id)) { map.set(id, e); total++; }
    }
  }
  const all = [...map.values()].filter((e) => e.who.length >= shMin).map((e) => {
    const ps = e.who.map((w) => w.price).filter((p) => p > 0);
    return { ...e, n: e.who.length, price: ps.length ? Math.min(...ps) : null, max: ps.length ? Math.max(...ps) : null, mine: mine.get(e.itemId) || null };
  });
  const f = cFind.toLowerCase();
  const shown = all.filter((x) => (cFilter === "all" || (cFilter === "new") === !x.mine) && (!f || x.title.toLowerCase().includes(f) || x.itemId.includes(f)));
  const v = (x) => { const n = x[shSort]; return n == null || !(n > 0) ? null : n; };
  shown.sort((a, b) => { const x = v(a), y = v(b); const d = x == null ? (y == null ? 0 : 1) : y == null ? -1 : shSortUp ? x - y : y - x; return d || (b.reviews || 0) - (a.reviews || 0); });
  return { all, shown, total };
}
function renderSharedPanel() {
  const p = $("cPanel");
  const stores = sharedStores();
  const { all, shown, total } = sharedRows();
  const nNew = all.filter((x) => !x.mine).length, nHave = all.length - nNew;
  const picked = stores.filter((x) => !shOff.has(x.key)).length;
  const idle = !compBusy && !mScan.running && !compQueue;
  const tags = all.length ? `<span class="m-fund">${nNew} you don't carry</span><span class="m-st w">${nHave} you also sell</span>` : "";
  const meta = stores.length ? `${stores.length} store${stores.length === 1 ? "" : "s"} read · ${total} listings · ${all.length} sold by ${shMin} or more` : "No store read yet";
  const links = `<span class="d-links"><button type="button" class="d-lk" id="shReadAll" ${idle ? "" : "disabled"}>Read all stores</button>${all.length ? `<button type="button" class="d-lk" id="shExport">Export this list</button>` : ""}</span>`;
  let body;
  if (stores.length < 2) {
    body = `<div class="m-card c-card"><div class="c-need"><b>Read at least two stores</b>
      <p>This list shows the listings that more than one seller carries. Read a few stores first, one by one or all in a row.</p>
      <button type="button" class="primary" id="shReadAllBig" ${idle ? "" : "disabled"}>Read all stores</button></div></div>`;
  } else {
    const f = (k, label, n) => `<button type="button" class="act-f${cFilter === k ? " on" : ""}" data-cf="${k}">${label}<i>${n}</i></button>`;
    const th = (k, label, cls) => `<th class="${cls} c-sort${shSort === k ? " on" : ""}" data-cs="${k}" title="Click to sort">${label}${shSort === k ? (shSortUp ? " ▲" : " ▼") : ""}</th>`;
    const box = (on) => `<span class="c-cb${on ? " on" : ""}">${on ? "✓" : ""}</span>`;
    const ddMin = `<span class="c-ddw"><button type="button" class="c-dd" id="shMinBtn"><span>Sold by</span> ${shMin} or more ▾</button>${shPop === "min" ? `<div class="c-ddpop"><h5>Sold by at least</h5>${[2, 3, 4, 5].map((n) => `<button type="button" class="c-ddi${shMin === n ? " on" : ""}" data-shmin="${n}">${n} sellers</button>`).join("")}</div>` : ""}</span>`;
    const ddSt = `<span class="c-ddw"><button type="button" class="c-dd" id="shStoresBtn"><span>Stores</span> ${picked} of ${stores.length} ▾</button>${shPop === "stores" ? `<div class="c-ddpop"><h5>Stores to compare</h5>${stores.map((x) => `<button type="button" class="c-ddi" data-shk="${esc(x.key)}">${box(!shOff.has(x.key))}${esc(x.name)}<i>${x.n}</i></button>`).join("")}<button type="button" class="c-ddi c-ddall" data-shall="1">Tick all</button></div>` : ""}</span>`;
    const MAX = 400;
    const range = (x) => x.price == null ? "—" : x.max > x.price + 0.005 ? `${fmt(x.price)} – ${fmt(x.max)}` : fmt(x.price);
    body = `<div class="m-card c-card">
      <div class="c-tabs">${f("new", "You don't carry", nNew)}${f("have", "You also sell", nHave)}${f("all", "All", all.length)}${ddMin}${ddSt}<input id="cFind" type="search" placeholder="Search title or item ID" value="${esc(cFind)}" aria-label="Search the shared listings" /></div>
      <table class="d-sellers c-items c-sh"><thead><tr><th>Listing</th><th class="c-id">Item ID</th>${th("n", "Sellers", "c-who")}${th("price", "Their prices", "r c-pr")}${th("rating", "Rating", "c-rt")}${th("reviews", "Reviews", "c-rv")}<th class="c-tag"></th><th class="c-open"></th></tr></thead><tbody>
      ${shown.slice(0, MAX).map((x) => `<tr><td class="c-title" title="${esc(x.title)}">${esc(x.title)}</td><td class="c-id">${esc(x.itemId)}</td>
        <td class="c-who" title="${esc(x.who.map((w) => w.name + (w.price ? " " + fmt(w.price) : "")).join(" · "))}"><span class="c-n${x.n < 4 ? " lo" : ""}">${x.n}</span>${esc(x.who.map((w) => w.name).join(", "))}</td>
        <td class="r c-pr"><b>${range(x)}</b></td>
        <td class="c-rt">${x.rating > 0 ? `<b>${x.rating.toFixed(1)}</b> <span class="c-stars">★</span>` : `<span class="m-muted">—</span>`}</td>
        <td class="c-rv">${x.reviews > 0 ? `<b>${x.reviews.toLocaleString("en-US")}</b>` : `<span class="m-muted">—</span>`}</td>
        <td class="c-tag">${x.mine ? `<span class="m-st w" title="${esc(x.mine.sku || "")}">You sell${x.mine.price > 0 ? ` · ${fmt(x.mine.price)}` : ""}</span>` : `<span class="m-fund">You don't carry</span>`}</td>
        <td class="c-open"><button type="button" class="d-lk" data-open="${esc(x.itemId)}">Open</button></td></tr>`).join("") || `<tr><td colspan="8" class="c-none">Nothing here. Try fewer sellers in “Sold by”, or tick more stores.</td></tr>`}
      </tbody></table>${shown.length > MAX ? `<div class="c-more">Showing the first ${MAX} of ${shown.length}. Search to narrow it down, or export the whole list.</div>` : ""}</div>`;
  }
  const had = document.activeElement?.id === "cFind" ? document.activeElement.selectionStart : null;
  p.innerHTML = `<div class="d-head"><div class="d-title"><h2>Shared listings</h2>${tags}</div><div class="d-sub"><span class="m-muted">${meta}</span>${links}</div></div>${body}`;
  if (had != null) { const el = $("cFind"); if (el) { el.focus(); el.setSelectionRange(had, had); } }
}
// Every store with a known link, one after another (Walmart.com's own store is far too big).
async function compReadAll() {
  if (compBusy || mScan.running || compQueue) return;
  const list = compSellers().filter((s) => s.url && s.key !== "walmart.com");
  if (!list.length) { alert("No seller has a store link yet. Run a scan on the Market tab first, or add a seller by link."); return; }
  if (!confirm(`Read ${list.length} store${list.length === 1 ? "" : "s"}, one after another? This can take a while. You can stop it any time.`)) return;
  compQueue = { left: list.length, stop: false };
  for (const s of list) {
    if (compQueue.stop) break;
    compQueue.left--;
    const res = await compStart(s, s.url);
    if (res?.robot || res?.stopped) break; // a robot check stops the rest too
  }
  compQueue = null;
  renderCompetitors();
}

function compRows(s) {
  const mine = myItemPrices();
  const all = (s.read?.items || []).map((x) => ({ ...x, mine: mine.get(String(x.itemId)) || null }));
  const f = cFind.toLowerCase();
  const shown = all.filter((x) => (cFilter === "all" || (cFilter === "new") === !x.mine) && (!f || x.title.toLowerCase().includes(f) || String(x.itemId).includes(f)));
  // listings with no number always sink to the bottom
  if (cSort) { const v = (x) => { const n = x[cSort]; return n == null || !(n > 0 || cSort === "reviews") ? null : n; };
    shown.sort((a, b) => { const x = v(a), y = v(b); return x == null ? (y == null ? 0 : 1) : y == null ? -1 : cSortUp ? x - y : y - x; }); }
  return { all, shown };
}
function renderCompPanel(s) {
  const p = $("cPanel");
  if (!s) { p.innerHTML = `<div class="m-panel-empty">Pick a seller on the left to see what they have that you don't.</div>`; return; }
  const busy = compBusy?.key === s.key;
  const { all, shown } = compRows(s);
  const nNew = all.filter((x) => !x.mine).length, nHave = all.length - nNew;
  const read = s.read;
  const tags = all.length ? `<span class="m-fund">${nNew} you don't carry</span><span class="m-st w">${nHave} you also sell</span>` : "";
  const meta = busy ? `<span class="m-reading"><span class="m-spin"></span>${esc(compBusy.text)}${compBusy.items ? ` · ${compBusy.items} items so far` : ""}</span>`
    : read?.at ? `${all.length} item${all.length === 1 ? "" : "s"} · read ${esc(when(read.at))}${read.stopped ? " · stopped early" : ""}${read.skipped ? ` · ${read.skipped} out of stock left out` : ""}` : "Not read yet";
  const links = `<span class="d-links">${s.url ? `<button type="button" class="d-lk" id="cOpen">Open their store</button><button type="button" class="d-lk" id="cRead" ${compBusy || mScan.running ? "disabled" : ""}>${read?.at ? "Read again" : "Read their store"}</button>` : ""}${all.length ? `<button type="button" class="d-lk" id="cExport">Export this list</button>` : ""}${read?.at ? `<button type="button" class="d-lk" id="cDiag" title="Copy what the store's pages held (to send when the list looks wrong)">Diagnostics</button>` : ""}</span>`;
  let body;
  if (!s.url) {
    body = `<div class="m-card c-card"><div class="c-need"><b>Paste ${esc(s.name)}'s Walmart store link</b>
      <p>Open any of their listings on walmart.com, click their name next to “Sold by”, and copy the address of the page that opens. (After your next scan the app picks these links up by itself.)</p>
      <div class="c-url"><input id="cUrl" type="text" placeholder="https://www.walmart.com/seller/…" aria-label="Seller's store link" /><button type="button" class="primary" id="cUrlGo" ${compBusy || mScan.running ? "disabled" : ""}>Read their store</button></div>
      <div class="c-err" id="cErr">${esc(cNote)}</div></div></div>`;
  } else if (!all.length) {
    const why = busy ? "" : read?.note === "robot" ? "Walmart asked for a robot check. Open any listing in the Incentive price list tab's pane, pass the check there, then read again."
      : read?.note === "empty" ? "The store opened, but no listings could be read from it. Click Diagnostics and send me what it copies, so the reader can be fixed." : "";
    body = `<div class="m-card c-card"><div class="c-need"><b>${busy ? "Reading their store…" : read?.at ? "Nothing read" : "Not read yet"}</b>
      <p>${busy ? "This walks the store page by page. It can take a few minutes for a big store." : why || "The app opens their Walmart store and lists everything in it, page by page."}</p>
      ${busy ? "" : `<button type="button" class="primary" id="cReadBig" ${compBusy || mScan.running ? "disabled" : ""}>${read?.at ? "Read again" : "Read their store"}</button>`}
      <div class="c-err" id="cErr">${esc(cNote)}</div></div></div>`;
  } else {
    const f = (k, label, n) => `<button type="button" class="act-f${cFilter === k ? " on" : ""}" data-cf="${k}">${label}<i>${n}</i></button>`;
    const MAX = 400;
    const top = Math.max(1, ...all.map((x) => x.reviews || 0));
    const th = (k, label, cls) => `<th class="${cls} c-sort${cSort === k ? " on" : ""}" data-cs="${k}" title="Click to sort">${label}${cSort === k ? (cSortUp ? " ▲" : " ▼") : ""}</th>`;
    body = `<div class="m-card c-card">
      <div class="c-tabs">${f("new", "You don't carry", nNew)}${f("have", "You also sell", nHave)}${f("all", "All", all.length)}<input id="cFind" type="search" placeholder="Search title or item ID" value="${esc(cFind)}" aria-label="Search this seller's listings" /></div>
      <table class="d-sellers c-items"><thead><tr><th>Listing</th><th class="c-id">Item ID</th>${th("price", "Their price", "r")}${th("rating", "Rating", "c-rate")}${th("reviews", "Reviews", "c-rev")}<th class="c-tag"></th><th class="c-open"></th></tr></thead><tbody>
      ${shown.slice(0, MAX).map((x) => `<tr><td class="c-title${x.variantOf ? " var" : ""}" title="${esc(x.title)}">${x.variantOf ? `<span class="c-var">variant</span>` : ""}${esc(x.title)}</td><td class="c-id">${esc(x.itemId)}</td><td class="r"><b>${x.price > 0 ? fmt(x.price) : "—"}</b></td>
        <td class="c-rate">${x.rating > 0 ? `<b>${x.rating.toFixed(1)}</b><span class="c-stars">${cStars(x.rating)}</span>` : `<span class="m-muted">${x.reviews === 0 ? "No ratings yet" : "—"}</span>`}</td>
        <td class="c-rev">${x.reviews > 0 ? `<span class="c-bar"><i style="width:${Math.max(1, Math.round((x.reviews / top) * 100))}%"></i></span><b>${x.reviews.toLocaleString("en-US")}</b>` : `<span class="m-muted">—</span>`}</td>
        <td class="c-tag">${x.mine ? `<span class="m-st w" title="${esc(x.mine.sku || "")}">You sell${x.mine.price > 0 ? ` · ${fmt(x.mine.price)}` : ""}</span>` : `<span class="m-fund">You don't carry</span>`}</td>
        <td class="c-open"><button type="button" class="d-lk" data-open="${esc(x.itemId)}">Open</button></td></tr>`).join("") || `<tr><td colspan="7" class="c-none">Nothing here.</td></tr>`}
      </tbody></table>${shown.length > MAX ? `<div class="c-more">Showing the first ${MAX} of ${shown.length}. Search to narrow it down, or export the whole list.</div>` : ""}</div>`;
  }
  // keep the search box's focus and caret while typing
  const had = document.activeElement?.id === "cFind" ? document.activeElement.selectionStart : null;
  p.innerHTML = `<div class="d-head"><div class="d-title"><h2>${esc(s.name)}</h2>${tags}</div><div class="d-sub"><span class="m-muted">${meta}</span>${links}</div></div>${body}`;
  if (had != null) { const el = $("cFind"); el.focus(); el.setSelectionRange(had, had); }
}

async function compStart(s, url) {
  if (compBusy || mScan.running) return null;
  cNote = "";
  compBusy = { key: s.key, name: s.name, text: "Opening the store", items: 0 };
  renderCompetitors();
  const res = await window.api.compRead({ name: s.name, url }).catch((e) => ({ ok: false, error: String(e?.message || e) }));
  compBusy = null;
  if (res?.sellers) comp = { sellers: res.sellers };
  if (!res?.ok) cNote = res?.error || "The store couldn't be read.";
  actAdd({ type: "store", sku: s.name, text: !res?.ok ? `not read: ${res?.error || "unknown error"}` : res.robot ? "Walmart asked for a robot check" : `${res.read} items on ${res.pages} page${res.pages === 1 ? "" : "s"}${res.stopped ? " · stopped early" : ""}`,
    result: !res?.ok || res.robot || !res.read ? "PROBLEM" : "DONE" });
  renderCompetitors();
  return res;
}
window.api.onCompProgress?.((p) => { if (compBusy) { compBusy.text = p.text; compBusy.items = p.items; if (inComp()) renderCompetitors(); } });

// ---- wiring ---------------------------------------------------------------------------------
$("cList").addEventListener("click", (e) => { const r = e.target.closest(".c-row"); if (!r) return; cSel = r.dataset.key; localStorage.setItem("compSel", cSel); cFind = ""; cNote = ""; renderCompetitors(); });
$("cSearch").addEventListener("input", () => { cSellerSearch = $("cSearch").value.trim(); renderCompetitors(); });
$("cStopBtn").addEventListener("click", () => { if (compQueue) compQueue.stop = true; window.api.compStop(); if (compBusy) { compBusy.text = "Stopping…"; renderCompetitors(); } });
$("cAddBtn").addEventListener("click", () => {
  const url = $("cAddUrl").value.trim(), name = $("cAddName").value.trim();
  if (!name) { $("cAddName").focus(); return; }
  if (!url) { $("cAddUrl").focus(); return; }
  const key = cKey(name);
  if (!comp.sellers[key]) comp.sellers[key] = { name, url, items: [], at: 0 };
  else comp.sellers[key].url = url;
  cSel = key; localStorage.setItem("compSel", cSel);
  $("cAddUrl").value = ""; $("cAddName").value = "";
  compStart({ key, name }, url);
});
$("cPanel").addEventListener("click", async (e) => {
  const s = compSellers().find((x) => x.key === cSel);
  if (!s) return;
  const id = e.target.id;
  const cf = e.target.closest("[data-cf]");
  if (cf) { cFilter = cf.dataset.cf; renderCompetitors(); return; }
  const cs = e.target.closest("[data-cs]");
  if (cs) { if (cSort === cs.dataset.cs) { if (cSortUp) { cSort = ""; cSortUp = false; } else cSortUp = true; } else { cSort = cs.dataset.cs; cSortUp = false; }
    localStorage.setItem("compSort", cSort); renderCompetitors(); return; }
  const open = e.target.closest("[data-open]");
  if (open) { window.api.openExternal(open.dataset.open); return; }
  if (id === "cRead" || id === "cReadBig") compStart(s, s.url);
  else if (id === "cUrlGo") { const url = $("cUrl").value.trim(); if (url) compStart(s, url); else $("cUrl").focus(); }
  else if (id === "cOpen") window.api.compOpen(s.url);
  else if (id === "cExport") {
    const { shown } = compRows(s);
    const res = await window.api.exportSheet({ head: ["Seller", "Listing", "Item ID", "Their Price", "Rating", "Reviews", "You Sell It", "Your SKU", "Your Price"], name: `competitor-${s.name.replace(/[^\w-]+/g, "-")}-${cFilter}`,
      rows: shown.map((x) => [s.name, x.title, x.itemId, x.price ?? "", x.rating ?? "", x.reviews ?? "", x.mine ? "Yes" : "No", x.mine?.sku || "", x.mine?.price > 0 ? x.mine.price : ""]), widths: [22, 70, 14, 12, 8, 9, 10, 26, 12] });
    finishExport(res, shown.length);
  } else if (id === "cDiag") {
    const text = "Walmart Listing Browser store diagnostics\n" + ((await window.api.compDiag().catch(() => "")) || "(nothing saved)");
    try { await navigator.clipboard.writeText(text); e.target.textContent = "Copied"; setTimeout(() => { if ($("cDiag")) $("cDiag").textContent = "Diagnostics"; }, 1600); } catch { alert(text.slice(0, 3000)); }
  }
});
// Shared listings: its own clicks
$("cPanel").addEventListener("click", async (e) => {
  if (cSel !== SHARED) return;
  const t = e.target, id = t.id || t.closest("button")?.id;
  const cf = t.closest("[data-cf]"), cs = t.closest("[data-cs]"), open = t.closest("[data-open]"), mn = t.closest("[data-shmin]"), sk = t.closest("[data-shk]");
  if (cf) cFilter = cf.dataset.cf;
  else if (cs) { if (shSort === cs.dataset.cs) shSortUp = !shSortUp; else { shSort = cs.dataset.cs; shSortUp = false; } }
  else if (open) { window.api.openExternal(open.dataset.open); return; }
  else if (id === "shMinBtn") shPop = shPop === "min" ? null : "min";
  else if (id === "shStoresBtn") shPop = shPop === "stores" ? null : "stores";
  else if (mn) { shMin = Number(mn.dataset.shmin); localStorage.setItem("compShMin", String(shMin)); shPop = null; }
  else if (sk) { const k = sk.dataset.shk; if (shOff.has(k)) shOff.delete(k); else shOff.add(k); localStorage.setItem("compShOff", JSON.stringify([...shOff])); }
  else if (t.closest("[data-shall]")) { shOff.clear(); localStorage.setItem("compShOff", "[]"); }
  else if (id === "shReadAll" || id === "shReadAllBig") { compReadAll(); return; }
  else if (id === "shExport") {
    const { shown } = sharedRows();
    const res = await window.api.exportSheet({ head: ["Listing", "Item ID", "Sellers", "Sold By", "Lowest Price", "Highest Price", "Rating", "Reviews", "You Sell It", "Your SKU", "Your Price"], name: `shared-listings-${cFilter}`,
      rows: shown.map((x) => [x.title, x.itemId, x.n, x.who.map((w) => w.name + (w.price ? " " + fmt(w.price) : "")).join("; "), x.price ?? "", x.max ?? "", x.rating ?? "", x.reviews ?? "", x.mine ? "Yes" : "No", x.mine?.sku || "", x.mine?.price > 0 ? x.mine.price : ""]),
      widths: [70, 14, 9, 60, 12, 12, 8, 9, 10, 26, 12] });
    finishExport(res, shown.length); return;
  } else return;
  renderCompetitors();
});
// a click anywhere else closes an open drop-down
document.addEventListener("click", (e) => { if (shPop && !e.target.closest(".c-ddw")) { shPop = null; if (inComp()) renderCompetitors(); } });
$("cPanel").addEventListener("input", (e) => { if (e.target.id === "cFind") { cFind = e.target.value; renderCompetitors(); } });
[$("cPanel"), $("cSearch"), $("cAddUrl"), $("cAddName")].forEach((el) => el.addEventListener("keydown", (e) => {
  if (e.target.tagName !== "INPUT") return;
  e.stopPropagation();
  if (e.key === "Enter" && e.target.id === "cUrl") $("cUrlGo")?.click();
  if (e.key === "Enter" && (e.target.id === "cAddUrl" || e.target.id === "cAddName")) $("cAddBtn").click();
}));
$("cViewBtn").addEventListener("click", toggleView);
// the sheet's shortcuts stay out of this tab; T switches the view
window.addEventListener("keydown", (e) => {
  if (!inComp()) return;
  if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT") return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key.toLowerCase() === "t" && !document.querySelector(".modal-overlay:not(.hidden)")) toggleView();
  e.stopImmediatePropagation();
}, true);

(async () => {
  try { const d = await window.api.compGet(); if (d?.sellers) comp = { sellers: d.sellers }; } catch { /* none saved */ }
  if (inComp()) renderCompetitors();
})();
