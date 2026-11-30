// Stock, sales and cost for each SKU.
//
// Linnworks (read-only) gives the stock level, the units sold and which Walmart
// listings are mapped to the same Linnworks item; the shared Drive folder
// (DWS Stock's returns-sync) gives the cost; Walmart gives the WFS stock.
// The main process reads all three (main.js: lwSync, lwView); this file shows
// them in the Market tab's SKU panel and runs the Connections box.
//
// Loaded after renderer.js and before market.js; shares their globals at run time.

let lwV = { bySku: {}, costs: {}, warehouse: "", at: 0, status: {} };
const lwKey = (sku) => String(sku ?? "").trim().toUpperCase();
const lwRow = (sku) => lwV.bySku[lwKey(sku)] || null;
// the cost of a Walmart SKU: its Linnworks item's cost, else a cost saved under the SKU itself
const lwCost = (sku) => { const r = lwRow(sku); const c = r?.cost ?? lwV.costs[lwKey(r?.lwSku || sku)]; return c > 0 ? c : null; };
const lwConnected = () => !!lwV.status?.hasKeys;
const lwNum = (n) => (n == null ? "—" : Number(n).toLocaleString("en-US"));

async function lwRefresh() {
  try { lwV = (await window.api.lwView()) || lwV; } catch { return; }
  if (typeof inMarket === "function" && inMarket()) renderMarket();
  if (!$("lwModal").classList.contains("hidden")) lwFillModal();
}

// ---- the SKU panel -----------------------------------------------------------------------------
// "Stock & sales": warehouse stock, WFS stock, cost, and units sold in 7 / 14 / 30 days.
function lwStockCard(it) {
  const r = lwRow(it.sku), cost = lwCost(it.sku);
  const st = lwV.status || {};
  const head = (note) => `<div class="d-card-head"><h4>Stock &amp; sales</h4><span class="m-muted">${note}</span></div>`;
  if (!r && cost == null) {
    if (!st.hasKeys) return `${head("")}<div class="d-lw-empty">Connect Linnworks to see stock and sales.<button type="button" class="d-lk" data-conn="1">Connect</button></div>`;
    if (!lwV.at) return `${head("")}<div class="d-lw-empty">${st.busy ? esc(st.text || "Reading Linnworks…") : st.error ? esc(st.error) : "Not read yet."}${st.busy ? "" : `<button type="button" class="d-lk" data-lwsync="1">Read now</button>`}</div>`;
    return `${head(`Linnworks · ${esc(when(lwV.at))}`)}<div class="d-lw-empty">Linnworks has no listing mapped under this SKU.</div>`;
  }
  const cell = (label, value, title) => `<div title="${esc(title || "")}"><small>${label}</small><b>${value}</b></div>`;
  const wfsQty = r?.wfsQty ?? null;
  const note = st.busy ? esc(st.text || "Reading…") : lwV.at ? `Linnworks · ${esc(when(lwV.at))}` : st.hasKeys ? "not read yet" : "cost only";
  const sold = r?.sold || null, all = r?.soldAll || null;
  const others = r && all && (all[0] !== sold[0] || all[1] !== sold[1] || all[2] !== sold[2]);
  return `${head(note)}
    <div class="d-big">
      ${cell("Warehouse", r ? lwNum(r.stock) : "—", r && r.shelf != null ? `${r.shelf} on the shelf at ${lwV.warehouse}${r.inOrders ? `, ${r.inOrders} in open orders` : ""}` : "")}
      ${cell("WFS", wfsQty ? lwNum(wfsQty[1]) : "—", wfsQty ? `${wfsQty[0]} at Walmart's warehouses, ${wfsQty[1]} ready to sell` : !st.walmart ? "Add your Walmart API keys to see WFS stock" : "This listing isn't fulfilled by Walmart")}
      ${cell("Cost", cost != null ? fmt(cost) : "—", cost != null ? `From the shared folder${r?.lwSku ? ` · ${r.lwSku}` : ""}` : st.folder ? "No cost saved for this SKU" : "Pick the shared Drive folder in Connections")}
    </div>
    <div class="d-sold">
      ${cell("Sold 7 days", sold ? lwNum(sold[0]) : "—")}${cell("14 days", sold ? lwNum(sold[1]) : "—")}${cell("30 days", sold ? lwNum(sold[2]) : "—")}
    </div>
    ${others ? `<div class="d-lw-line"><span>All channels · ${esc(r.lwSku)}</span><b>${lwNum(all[0])} / ${lwNum(all[1])} / ${lwNum(all[2])}</b></div>` : ""}`;
}
// "Linnworks": the item this listing belongs to, and the other Walmart listings mapped to it.
function lwProductCard(it) {
  const r = lwRow(it.sku);
  if (!r) return "";
  const me = lwKey(it.sku);
  const bySku = new Map();
  items.forEach((x, j) => { const k = lwKey(x.sku); if (k && !bySku.has(k)) bySku.set(k, j); });
  const rows = r.listings.map((l) => {
    const k = lwKey(l.sku), j = bySku.get(k), other = lwRow(l.sku);
    const f = j != null && k !== me ? rowFacts(j) : null;
    const status = k === me ? `<span class="m-muted">this listing</span>`
      : j == null ? `<span class="m-muted">not on your price list</span>`
      : f.bb && f.mine ? `<span class="m-st w">Winning</span>` : f.bb && f.lost ? `<span class="m-st l">Losing</span>` : `<span class="m-muted">not scanned</span>`;
    return `<tr class="${k === me ? "me" : ""}${j != null && k !== me ? " go" : ""}" ${j != null && k !== me ? `data-sib="${j}" title="Open this listing"` : ""}>
      <td>${esc(l.sku)}${l.wfs ? `<span class="d-tag wfs" title="Fulfilled by Walmart">WFS</span>` : ""}</td>
      <td class="r">${l.wfsQty ? lwNum(l.wfsQty[1]) : "—"}</td><td class="r">${other ? lwNum(other.sold[2]) : "—"}</td><td class="r">${status}</td></tr>`;
  }).join("");
  return `<div class="m-card d-prod"><div class="d-card-head"><h4>Linnworks</h4><span class="m-muted" title="${esc(r.title || "")}"><b>${esc(r.lwSku)}</b> · ${r.listings.length} Walmart listing${r.listings.length === 1 ? "" : "s"}</span></div>
    <table class="d-sellers d-list"><thead><tr><th>Walmart listing</th><th class="r">WFS stock</th><th class="r">Sold 30 days</th><th class="r"></th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

// ---- Connections box ---------------------------------------------------------------------------
function lwFillModal() {
  const st = lwV.status || {};
  $("lwKeyState").innerHTML = st.busy ? `<span class="m-reading"><span class="m-spin"></span>${esc(st.text || "Reading Linnworks…")}</span>`
    : st.error ? `<span class="set-bad">${esc(st.error)}</span>`
    : st.hasKeys ? (lwV.at ? `<i class="set-dot"></i>Connected · ${lwNum(st.items)} items, ${lwNum(st.listings)} Walmart listings · read ${esc(when(lwV.at))}` : `<i class="set-dot"></i>Keys saved · not read yet`)
    : "Not connected";
  $("lwSyncBtn").disabled = !st.hasKeys || !!st.busy;
  $("lwRemove").classList.toggle("hidden", !st.hasKeys);
  $("lwFolderPath").textContent = st.folder || "No folder found";
  $("lwFolderState").innerHTML = st.folder ? `<i class="set-dot"></i>${lwNum(st.costs)} cost${st.costs === 1 ? "" : "s"} found${st.folderAuto ? " · found by itself" : ""}` : "Pick the folder DWS Stock uses (returns-sync).";
  $("lwFolderOpen").disabled = !st.folder;
  $("lwWmState").innerHTML = st.walmart ? `<i class="set-dot"></i>Connected · gives the WFS stock` : "Not connected · needed for WFS stock";
}
async function lwOpenModal() {
  $("lwKeysForm").classList.add("hidden");
  $("lwTestState").textContent = "";
  ["lwAppId", "lwSecret", "lwToken"].forEach((id) => { $(id).value = ""; });
  $("lwModal").classList.remove("hidden");
  lwFillModal();
  await lwRefresh();
  $("lwAppId").placeholder = lwV.status?.hasKeys ? "saved — leave blank to keep" : "";
  $("lwSecret").placeholder = $("lwToken").placeholder = $("lwAppId").placeholder;
}
const lwCloseModal = () => $("lwModal").classList.add("hidden");
const lwForm = () => ({ appId: $("lwAppId").value.trim(), secret: $("lwSecret").value.trim(), token: $("lwToken").value.trim() });

$("mConnBtn").addEventListener("click", lwOpenModal);
$("lwClose").addEventListener("click", lwCloseModal);
$("lwModal").addEventListener("click", (e) => { if (e.target.id === "lwModal") lwCloseModal(); });
$("lwModal").addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") lwCloseModal(); });
$("lwKeysBtn").addEventListener("click", () => { $("lwKeysForm").classList.toggle("hidden"); if (!$("lwKeysForm").classList.contains("hidden")) $("lwAppId").focus(); });
$("lwTest").addEventListener("click", async () => {
  $("lwTestState").textContent = "Connecting to Linnworks…"; $("lwTestState").className = "set-test";
  $("lwTest").disabled = true;
  const res = await window.api.lwTest(lwForm()).catch((e) => ({ error: String(e?.message || e) }));
  $("lwTest").disabled = false;
  $("lwTestState").textContent = res?.ok ? "Connected." : res?.error || "Couldn't connect.";
  $("lwTestState").className = "set-test " + (res?.ok ? "ok" : "bad");
});
$("lwKeysSave").addEventListener("click", async () => {
  const f = lwForm();
  if (!lwV.status?.hasKeys && !(f.appId && f.secret && f.token)) { $("lwTestState").textContent = "Fill in all three keys."; $("lwTestState").className = "set-test bad"; return; }
  await window.api.lwSave(f);
  $("lwKeysForm").classList.add("hidden");
  await lwRefresh();
  window.api.lwSync();
});
$("lwRemove").addEventListener("click", async () => { if (!confirm("Remove the Linnworks keys from this computer?")) return; await window.api.lwSave({ clearKeys: true }); $("lwKeysForm").classList.add("hidden"); await lwRefresh(); });
$("lwSyncBtn").addEventListener("click", () => { window.api.lwSync(); setTimeout(lwRefresh, 150); });
$("lwFolderPick").addEventListener("click", async () => { await window.api.lwPickFolder(); await lwRefresh(); });
$("lwFolderOpen").addEventListener("click", () => window.api.lwOpenFolder());
$("lwWmKeys").addEventListener("click", () => { lwCloseModal(); $("mApiBtn").click(); });
window.api.onLwProgress?.((text) => { lwV.status = { ...(lwV.status || {}), busy: true, text }; if (!$("lwModal").classList.contains("hidden")) lwFillModal(); });
window.api.onLwUpdated?.(() => lwRefresh());
// the SKU panel's own buttons
document.addEventListener("click", (e) => {
  if (e.target.closest("[data-conn]")) lwOpenModal();
  else if (e.target.closest("[data-lwsync]")) { window.api.lwSync(); setTimeout(lwRefresh, 150); }
});
lwRefresh();
