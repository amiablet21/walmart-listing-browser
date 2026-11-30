// The dark look (Market tab): a rail of tabs, a sidebar of filters, one table of
// listings, a bottom strip (activity, changes waiting, screenshots), the SKU
// panel with its buttons pinned, and a status bar.
//
// It is a look, not a second app: everything here reads what market.js and
// repricerTab.js already hold and presses their buttons. market.js calls
// dkRender() after it has worked the list out, and dkSyncActions() whenever
// the Repricer box changes. Loaded last; shares the other scripts' globals.

let dkTab = localStorage.getItem("dkTab") || "act";   // the bottom strip: act | wait | shots
const dkEl = (id) => document.getElementById(id);
const dkTime = (at) => { const d = new Date(at); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
const dkMoney = (n) => (n == null || !(n > 0) ? "—" : Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

// The fixed parts, made once.
function dkEnsure() {
  if (dkEl("dkRail")) return;
  const host = dkEl("market");
  const add = (id, cls, html) => { const d = document.createElement("div"); d.id = id; d.className = cls; d.innerHTML = html; host.appendChild(d); return d; };
  add("dkRail", "dk-rail", `<button type="button" data-dktab="sheet" title="Incentive price list">PL</button><button type="button" data-dktab="market" class="on" title="Market">MK</button><button type="button" data-dktab="comp" title="Competitors">CP</button><span class="dk-grow"></span><button type="button" id="dkGear" class="dk-gear" title="Scan settings (,)">⚙</button>`);
  add("dkSide", "dk-side", "");
  add("dkBottom", "dk-bottom", "");
  add("dkActions", "dk-actions", "");
  add("dkStatus", "dk-status", "");
  const count = document.createElement("span");
  count.id = "dkCount"; count.className = "dk-count";
  dkEl("mTableWrap").appendChild(count); // (not inside the toolbar: an older rule hides whatever is added there)

  dkEl("dkRail").addEventListener("click", (e) => {
    const b = e.target.closest("[data-dktab]");
    if (b && b.dataset.dktab !== "market") setTab(b.dataset.dktab);
    else if (e.target.closest("#dkGear")) $("mBbxBtn").click();
  });
  dkEl("dkSide").addEventListener("click", (e) => {
    const f = e.target.closest("[data-dkf]"), t = e.target.closest("[data-dkdo]");
    if (f) { mFilter = f.dataset.dkf; renderMarket(); }
    else if (t) ({ scan: () => $("mScanBtn").click(), over: () => $("mScanOverBtn").click(), export: () => $("mExportBtn").click(), import: () => $("mRpImport").click(),
      raise: () => $("mRaiseRulesBtn").click(), settings: () => $("mBbxBtn").click(), keys: () => $("mApiBtn").click(), view: () => toggleView() })[t.dataset.dkdo]?.();
  });
  dkEl("dkBottom").addEventListener("click", (e) => {
    const tab = e.target.closest("[data-dkb]"), go = e.target.closest("[data-dkgo]"), undo = e.target.closest("[data-dkundo]"), shot = e.target.closest("[data-dkshot]");
    if (tab) { dkTab = tab.dataset.dkb; localStorage.setItem("dkTab", dkTab); dkBottomDraw(); }
    else if (undo) { delete rEdits[rKey(undo.dataset.dkundo)]; rSave(); renderMarket(); }
    else if (go || shot) {
      const want = (go || shot).dataset.dkgo || (go || shot).dataset.dkshot;
      const j = items.findIndex((x) => String(x.sku ?? "").trim().toLowerCase() === want.toLowerCase());
      if (j < 0) return;
      mFilter = "all"; mSearch = ""; $("mSearch").value = ""; mSelected = j; mEditing = null; renderMarket();
      if (shot) $("mShotEye")?.click();
    }
  });
  dkEl("dkActions").addEventListener("click", (e) => {
    const id = e.target.id;
    if (id === "dkMatch") { const f = rowFacts(mSelected); if (f.bb && $("mRpMin")) { $("mRpMin").value = money(f.bb.price); rpEdit(); } }
    else if (id === "dkRecheck") $("mRecheck")?.click();
    else if (id === "dkPush") $("mRpPush")?.click();
  });
}

// market.js calls this at the end of every draw of the list.
function dkRender(rows, count) {
  dkEnsure();
  const facts = rows.map((i) => ({ i, f: rowFacts(i) }));
  // the gap: how far above the buy box you are (losing), or how far below the next seller (winning)
  for (const r of facts) {
    const f = r.f;
    const holder = f.sellers.find((s) => s.isBB) || null;
    r.rz = f.bb && f.mine ? raiseFor(f) : null;
    r.kind = f.bb && f.lost ? 0 : f.bb && f.mine ? 1 : f.bb ? 2 : f.it.buyBox?.oos ? 3 : 4;
    r.gap = r.kind === 0 ? (f.me && holder ? round2m(f.me.total - holder.total) : null) : r.kind === 1 && r.rz && !r.rz.only && r.rz.gap > 0 ? -round2m(r.rz.gap) : null;
  }
  facts.sort((a, b) => a.kind - b.kind || Math.abs(b.gap || 0) - Math.abs(a.gap || 0));
  mOrder = facts.map((r) => r.i);
  const top = Math.max(1, ...facts.map((r) => Math.abs(r.gap || 0)));

  const tb = $("mTbody");
  tb.innerHTML = `<tr class="dk-head"><td></td><td>SKU</td><td class="n">Yours</td><td class="n">Buy box</td><td>Gap</td><td>Held by</td></tr>`;
  if (!facts.length) tb.insertAdjacentHTML("beforeend", `<tr><td class="m-empty">${items.some(idOf) ? "No rows match this filter." : "Add rows with an Item ID on the Incentive price list first."}</td></tr>`);
  for (const r of facts) {
    const f = r.f, i = r.i;
    const reading = mScan.running && mScan.current && mScan.currentId === idOf(f.it);
    const dot = r.kind === 0 ? "bad" : r.kind === 1 ? "ok" : f.it.buyBox?.robot ? "warn" : "off";
    const held = reading ? `<span class="dk-mut">reading…</span>` : r.kind === 1 ? "You" : f.bb ? esc(f.bb.seller || "—") : f.it.buyBox?.oos ? "Out of stock" : f.it.buyBox?.robot ? "Robot check" : f.it.buyBox?.failed ? "Not read" : "Not scanned";
    const badges = (f.wf?.status === "enrolled" ? `<span class="dk-b" title="A Walmart-funded incentive is in effect">funded</span>` : "")
      + (r.rz?.ok ? `<span class="dk-b up" title="Next seller ${esc(r.rz.nextSeller)} is at ${fmt(r.rz.next)}">↑ room</span>` : "")
      + (rChangeSafe(f.it.sku) ? `<span class="dk-b wait" title="A change is waiting to be pushed">waiting</span>` : "");
    const yours = f.me ? f.me.price : f.during;
    const gapCell = r.gap == null ? `<span class="dk-bar"></span><span class="dk-gap dk-mut">—</span>`
      : `<span class="dk-bar ${r.gap > 0 ? "bad" : "ok"}"><i style="width:${Math.max(4, Math.round((Math.abs(r.gap) / top) * 100))}%"></i></span><span class="dk-gap ${r.gap > 0 ? "bad" : "ok"}">${r.gap > 0 ? "+" : "−"}${dkMoney(Math.abs(r.gap))}</span>`;
    const tr = document.createElement("tr");
    tr.dataset.i = i;
    tr.className = "m-row dk-row" + (i === mSelected ? " sel" : "");
    tr.innerHTML = `<td><span class="dk-dot ${dot}"></span></td><td class="dk-sku"><b>${esc(f.it.sku || f.it.itemId)}</b>${badges}</td><td class="n">${dkMoney(yours)}</td><td class="n">${f.bb ? dkMoney(f.bb.price) : "—"}</td><td class="dk-gapc">${gapCell}</td><td class="dk-held${r.kind > 1 ? " dk-mut" : ""}">${held}</td>`;
    tr.addEventListener("click", () => { mSelected = i; mEditing = null; renderMarket(); });
    tb.appendChild(tr);
  }
  dkEl("dkCount").textContent = `${facts.length} listing${facts.length === 1 ? "" : "s"} · sorted by gap`;

  // ---- sidebar: what to show, the scan, tools
  const raiseN = raiseRows().length;
  const row = (key, label, n) => `<button type="button" class="dk-f${mFilter === key ? " on" : ""}" data-dkf="${key}"><span>${label}</span><i>${n}</i></button>`;
  const next = nextScanAt();
  const scanning = mScan.running;
  dkEl("dkSide").innerHTML = `<h6>Show</h6>
    ${row("all", "All", count.all)}${row("lost", "Losing", count.lost)}${row("won", "Winning", count.won)}${row("raise", "Room to raise", raiseN)}${row("oos", "Out of stock", count.oos)}${row("missed", "Not read", count.missed)}${wfLoaded() ? row("wf", "Walmart Funded", count.wf) : ""}
    <h6>Scan</h6>
    <div class="dk-kv"><span>Last</span><b>${mLastScan ? dkTime(mLastScan) : "—"}</b></div>
    <div class="dk-kv"><span>Next</span><b>${next ? (next <= Date.now() ? "due now" : dkTime(next)) : "—"}</b></div>
    <div class="dk-kv"><span>Auto</span><b>${bbx.settings.scheduleOn ? `every ${bbx.settings.everyHours}h` : "off"}</b></div>
    <button type="button" class="dk-scan${scanning ? " busy" : ""}" data-dkdo="scan">${esc(($("mScanBtn").innerText || "Scan now").trim())}</button>
    ${scanning || $("mLastScan").classList.contains("warn") ? `<p class="dk-note">${esc($("mLastScan").textContent || "")}</p>` : ""}
    ${!$("mScanOverBtn").classList.contains("hidden") ? `<button type="button" class="dk-link" data-dkdo="over">Start over</button>` : ""}
    <span class="dk-grow"></span>
    <h6>Tools</h6>
    <button type="button" class="dk-link" data-dkdo="export">Export rows shown</button>
    <button type="button" class="dk-link" data-dkdo="import">Import settings</button>
    <button type="button" class="dk-link" data-dkdo="raise">Raise rules</button>
    <button type="button" class="dk-link" data-dkdo="settings">Scan settings</button>
    <button type="button" class="dk-link" data-dkdo="keys">API keys</button>
    <button type="button" class="dk-link" data-dkdo="view">${VIEW_LABEL[viewNext()]}</button>`;

  // ---- status bar
  const v = document.querySelector("#market .version")?.textContent || "";
  dkEl("dkStatus").innerHTML = `<span class="dk-store"><i></i>${esc(myStore || "Your store")}</span><span>${count.lost} losing</span><span>${count.won} winning</span><span>${raiseN} room to raise</span><span class="dk-grow"></span>
    <span><b>↑↓</b> move</span><span><b>/</b> search</span><span><b>⇧S</b> scan</span><span><b>M</b> match</span><span><b>P</b> push</span><span><b>T</b> switch view</span><span class="dk-ver">${esc(v)}</span>`;

  dkBottomDraw();
  dkSyncActions();
}
// a change typed on this SKU and not pushed yet (the Repricer's script loads before this one, but its data may not be read yet)
function rChangeSafe(sku) { try { const c = rChange(String(sku ?? "").trim()); return !!c && !c.invalid; } catch { return false; } }

// ---- bottom strip: activity, changes waiting, screenshots ---------------------------------------
function dkBottomDraw() {
  const el = dkEl("dkBottom");
  if (!el) return;
  let out = [];
  try { out = rPending().out; } catch { /* the Repricer's data isn't read yet */ }
  const shots = items.map((it, i) => ({ it, i })).filter((x) => x.it.buyBox?.shot?.file);
  const tab = (k, label) => `<button type="button" class="dk-t${dkTab === k ? " on" : ""}" data-dkb="${k}">${label}</button>`;
  const TYPE = { push: "push", scan: "scan", import: "import", store: "store", problem: "warn", info: "info" };
  let body;
  if (dkTab === "wait") {
    body = out.length ? out.map((c) => `<div class="dk-ln"><button type="button" class="dk-a" data-dkgo="${esc(c.sku)}">${esc(c.sku)}</button><span>${esc(actChange(c, rBase(c.sku)))}</span><button type="button" class="dk-a" data-dkundo="${esc(c.sku)}">undo</button></div>`).join("")
      : `<div class="dk-empty">Nothing waiting. A min or max you type shows up here until you push it.</div>`;
  } else if (dkTab === "shots") {
    body = shots.length ? shots.map(({ it }) => `<div class="dk-ln"><span class="dk-tm">${dkTime(it.buyBox.shot.at || it.buyBox.at || Date.now())}</span><button type="button" class="dk-a" data-dkshot="${esc(it.sku || "")}">${esc(it.sku || it.itemId)}</button><span>${it.buyBox.shot.kind === "buybox" ? "buy box" : "seller list"}</span></div>`).join("")
      : `<div class="dk-empty">No screenshots yet. A scan saves one for each listing.</div>`;
  } else {
    body = act.length ? act.slice(0, 80).map((a) => {
      const bad = a.result === "PROBLEM" || a.result === "REJECTED";
      const type = bad ? "warn" : TYPE[a.type] || "info";
      const res = a.result && !["DONE", "INFO"].includes(a.result) ? ` · ${String(a.result).toLowerCase()}${a.note ? ": " + a.note : ""}` : "";
      return `<div class="dk-ln"><span class="dk-tm">${dkTime(a.at)}</span><span class="dk-ty ${type}">${type}</span><span>${a.sku ? `<b>${esc(a.sku)}</b> ` : ""}${esc(a.text || "")}${esc(res)}</span></div>`;
    }).join("") : `<div class="dk-empty">Nothing yet. Pushes, scans and imports show up here.</div>`;
  }
  el.innerHTML = `<div class="dk-tabs">${tab("act", "Activity")}${tab("wait", `Changes waiting · ${out.length}`)}${tab("shots", `Screenshots${shots.length ? " · " + shots.length : ""}`)}</div><div class="dk-log">${body}</div>`;
}

// ---- the pinned buttons under the SKU panel ----------------------------------------------------
function dkSyncActions() {
  const el = dkEl("dkActions");
  if (!el) return;
  const f = items[mSelected] ? rowFacts(mSelected) : null;
  const push = $("mRpPush");
  const canMatch = !!f && !!f.bb && f.lost && !!$("mRpMin");
  const html = !f ? "" : `<button type="button" id="dkMatch" ${canMatch ? "" : "disabled"} title="Set your min to the buy box price (M)">Match buy box</button><button type="button" id="dkRecheck" ${mScan.running ? "disabled" : ""} title="Read this listing again (R)">Re-check</button><button type="button" id="dkPush" class="go" ${push && !push.disabled ? "" : "disabled"} title="Send the waiting changes to Walmart (P)">${esc((push?.textContent || "Push").replace(/ to Walmart$/i, ""))}</button>`;
  if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
  // the count on the Changes waiting tab follows what was just typed
  const t = document.querySelector('#dkBottom [data-dkb="wait"]');
  if (t) { let n = 0; try { n = rPending().out.length; } catch { /* not read yet */ } const label = `Changes waiting · ${n}`; if (t.textContent !== label) dkBottomDraw(); }
  for (const tr of document.querySelectorAll("#mTbody tr.dk-row")) {
    const it = items[Number(tr.dataset.i)], has = !!tr.querySelector(".dk-b.wait"), want = !!it && rChangeSafe(it.sku);
    if (want && !has) tr.querySelector(".dk-sku").insertAdjacentHTML("beforeend", `<span class="dk-b wait" title="A change is waiting to be pushed">waiting</span>`);
    else if (!want && has) tr.querySelector(".dk-b.wait").remove();
  }
}
