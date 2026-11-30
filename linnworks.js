// Linnworks, read-only: stock levels, which Walmart listings are mapped to
// which Linnworks item, and what sold. Nothing here writes to Linnworks.
// Pure Node (no Electron), so it can be run and tested on its own.
//
// The quick way is three read-only queries (stock, listing map, units sold),
// about a second in all. If Linnworks refuses queries for a key, the same
// facts are read the long way: the listing catalog, the inventory pages and
// the last month's orders, kept between reads so only new orders are asked for.

const AUTH_URL = "https://api.linnworks.net/api/Auth/AuthorizeByApplication";
const SPACING_MS = 450;          // Linnworks allows ~150 heavy calls a minute
const ZERO = "00000000-0000-0000-0000-000000000000";
const DAY = 86400000;
const up = (s) => String(s ?? "").trim().toUpperCase();
const low = (s) => String(s ?? "").trim().toLowerCase();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const val = (v) => (v && typeof v === "object" && "PropertyValue" in v ? v.PropertyValue : v);

class LinnworksError extends Error {
  constructor(message, status) { super(message); this.name = "LinnworksError"; this.status = status || 0; }
}

class LinnworksReader {
  constructor({ appId, secret, token } = {}) {
    this.creds = { appId: String(appId ?? "").trim(), secret: String(secret ?? "").trim(), token: String(token ?? "").trim() };
    if (!this.creds.appId || !this.creds.secret || !this.creds.token) throw new LinnworksError("Add your three Linnworks keys first.");
    this.session = null;
    this.last = 0;
    this.calls = 0;
  }
  async pace() {
    const wait = this.last + SPACING_MS - Date.now();
    if (wait > 0) await sleep(wait);
    this.last = Date.now();
    this.calls++;
  }
  async auth() {
    await this.pace();
    let res, text;
    try {
      res = await fetch(AUTH_URL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ ApplicationId: this.creds.appId, ApplicationSecret: this.creds.secret, Token: this.creds.token }), signal: AbortSignal.timeout(45000) });
      text = await res.text();
    } catch (e) { throw new LinnworksError(`Couldn't reach Linnworks (${e.message || e}). Check your internet connection.`); }
    let j = null;
    try { j = JSON.parse(text); } catch { /* not JSON */ }
    if (!res.ok || !j?.Token || !j?.Server) throw new LinnworksError(res.status === 400 || res.status === 401 ? "Linnworks didn't accept these keys. Check the Application ID, the secret and the token." : `Linnworks sign-in failed (${res.status}).`, res.status);
    this.session = { token: j.Token, server: String(j.Server).replace(/\/+$/, "") };
    return this.session;
  }
  async call(endpoint, payload, { method = "POST", attempt = 0 } = {}) {
    if (!this.session) await this.auth();
    await this.pace();
    let res, text;
    try {
      res = await fetch(`${this.session.server}/api/${endpoint}`, { method, signal: AbortSignal.timeout(45000),
        headers: { Authorization: this.session.token, "Content-Type": "application/json", Accept: "application/json" },
        body: method === "GET" ? undefined : JSON.stringify(payload ?? {}) });
      text = await res.text();
    } catch (e) { throw new LinnworksError(`Couldn't reach Linnworks (${e.message || e}).`); }
    if (res.status === 401 && attempt < 1) { await this.auth(); return this.call(endpoint, payload, { method, attempt: attempt + 1 }); }
    if (res.status === 429 && attempt < 4) {
      const ra = Number(res.headers.get("retry-after"));
      await sleep(Math.min(30000, Math.max(2000, ra > 0 ? ra * 1000 : 5000)));
      return this.call(endpoint, payload, { method, attempt: attempt + 1 });
    }
    if (!res.ok) throw new LinnworksError(`Linnworks ${endpoint.split("?")[0]} failed (${res.status}): ${String(text).slice(0, 160)}`, res.status);
    if (!text) return null;
    try { return JSON.parse(text); } catch { return text; }
  }

  // One read-only query against Linnworks' own tables. → the rows, as objects of strings
  async query(sql, attempt = 0) {
    if (!this.session) await this.auth();
    await this.pace();
    let res, text;
    try {
      res = await fetch(`${this.session.server}/api/Dashboards/ExecuteCustomScriptQuery`, { method: "POST", signal: AbortSignal.timeout(60000),
        headers: { Authorization: this.session.token, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: "script=" + encodeURIComponent(sql) });
      text = await res.text();
    } catch (e) { throw new LinnworksError(`Couldn't reach Linnworks (${e.message || e}).`); }
    if (res.status === 401 && attempt < 1) { await this.auth(); return this.query(sql, attempt + 1); }
    if (res.status === 429 && attempt < 3) { await sleep(5000); return this.query(sql, attempt + 1); }
    let j = null;
    try { j = JSON.parse(text); } catch { /* not JSON */ }
    if (!res.ok || !j || j.IsError) throw new LinnworksError(`Linnworks query failed (${res.status}): ${String(j?.ErrorMessage || text).slice(0, 160)}`, res.status);
    return Array.isArray(j.Results) ? j.Results : [];
  }

  // The Walmart channel(s) set up in Linnworks.
  async walmartChannels() {
    const raw = await this.call("Inventory/GetChannels", undefined, { method: "GET" });
    return (raw || []).map((c) => ({ id: Number(val(c.PkChannelId)) || 0, source: String(val(c.Source) || ""), subSource: String(val(c.SubSource) || "") }))
      .filter((c) => c.id && /walmart/i.test(c.source));
  }
  // Every Walmart listing Linnworks knows, with the item it is mapped to.
  async channelListings(ch, tell) {
    const out = [], seen = new Set();
    for (let page = 1; page <= 400; page++) {
      const rows = await this.call("ChannelMapping/GetChannelItems", { channelOptions: { ChannelId: ch.id, Source: ch.source, SubSource: ch.subSource, Page: page, EntriesPerPage: 200 } });
      if (!rows || !rows.length) break;
      let fresh = 0;
      for (const r of rows) {
        const key = `${r.ChannelSKURowId || ""}|${r.SKU || ""}`;
        if (seen.has(key)) continue;
        seen.add(key); fresh++;
        if (!r.SKU) continue;
        out.push({ sku: String(r.SKU), item: r.IsLinked && r.LinkedItemId && r.LinkedItemId !== ZERO ? low(r.LinkedItemId) : "", wfs: !!r.WFS, ref: String(r.ChannelReferenceId || "") });
      }
      if (tell) tell(out.length, Number(rows[0]?.TotalRows) || 0);
      if (!fresh) break;
      const total = Number(rows[0]?.TotalRows) || 0;
      if (total && seen.size >= total) break;
    }
    return out;
  }
  // Every stock item with its level in each location.
  async inventory(tell) {
    const out = {};
    for (let page = 1; page <= 200; page++) {
      let items;
      try {
        items = await this.call("Stock/GetStockItemsFull", { keyword: "", loadCompositeParents: true, loadVariationParents: false, entriesPerPage: 200, pageNumber: page, dataRequirements: ["StockLevels"], searchTypes: ["SKU", "Title", "Barcode"] });
      } catch (e) { if (/no items found/i.test(e.message || "")) break; throw e; }
      if (!items || !items.length) break;
      for (const it of items) {
        if (!it.StockItemId) continue;
        out[low(it.StockItemId)] = { sku: String(it.ItemNumber || ""), title: String(it.ItemTitle || ""),
          levels: (it.StockLevels || []).map((l) => ({ id: l.Location?.StockLocationId || "", n: String(l.Location?.LocationName || ""), l: Number(l.StockLevel) || 0, a: Number(l.Available) || 0, o: Number(l.InOrders) || 0 })) };
      }
      if (tell) tell(Object.keys(out).length);
      if (items.length < 200) break;
    }
    return out;
  }
  // Orders shipped in a window: the headers only (id, source, when it was received).
  async processedHeaders(fromIso, toIso, tell) {
    const out = [];
    for (let page = 1; page <= 500; page++) {
      const data = await this.call("ProcessedOrders/SearchProcessedOrders", { request: { SearchTerm: "", DateField: "processed", FromDate: fromIso, ToDate: toIso, PageNumber: page, ResultsPerPage: 200 } });
      const po = data?.ProcessedOrders || {};
      const hits = po.Data || [];
      for (const o of hits) if (o.pkOrderID) out.push({ id: low(o.pkOrderID), s: String(o.Source || ""), t: Date.parse(o.dReceivedDate || o.dProcessedOn || "") || 0, cancelled: !!o.dCancelledOn && !/^0001/.test(String(o.dCancelledOn)) });
      if (tell) tell(out.length, Number(po.TotalEntries) || 0);
      if (!hits.length || page >= (Number(po.TotalPages) || 1)) break;
    }
    return out;
  }
  // The item lines of known orders, 50 orders a call. → { id: [[channelSku, stockSku, qty], …] }
  async orderLines(ids, tell) {
    const out = {};
    for (let i = 0; i < ids.length; i += 50) {
      const full = await this.call("Orders/GetOrdersById", { pkOrderIds: ids.slice(i, i + 50) });
      for (const o of full || []) out[low(o.OrderId)] = linesOf(o);
      if (tell) tell(Math.min(ids.length, i + 50), ids.length);
    }
    return out;
  }
  // Orders not shipped yet, in one location. They count as sold too.
  async openOrders(locationId) {
    const out = [];
    for (let page = 1; page <= 100; page++) {
      const data = await this.call("Orders/GetOpenOrders", { entriesPerPage: 200, pageNumber: page, fulfilmentCenter: locationId || ZERO });
      const hits = data?.Data || [];
      for (const o of hits) out.push({ id: low(o.OrderId), s: String(o.GeneralInfo?.Source || ""), t: Date.parse(o.GeneralInfo?.ReceivedDate || "") || 0, l: linesOf(o) });
      if (hits.length < 200) break;
    }
    return out;
  }
}
const linesOf = (o) => (o?.Items || []).filter((it) => !it.IsService).map((it) => [String(it.ChannelSKU || ""), String(it.SKU || it.ItemNumber || ""), Number(it.Quantity) || 1]);

// The quick read: three queries. → { at, via, items, listings, sales, calls }
const SQL_STOCK = `SELECT si.pkStockItemID AS id, si.ItemNumber AS sku, si.ItemTitle AS title, loc.Location AS loc, lv.Quantity AS qty, lv.InOrderBook AS held
  FROM StockItem si LEFT JOIN StockLevel lv ON lv.fkStockItemId = si.pkStockItemID LEFT JOIN StockLocation loc ON loc.pkStockLocationId = lv.fkStockLocationId
  WHERE ISNULL(si.bLogicalDelete, 0) = 0`;
const SQL_MAP = `SELECT fkStockItemId AS id, ChannelSKU AS sku FROM Stock_ChannelSKU WHERE Source LIKE '%WALMART%'`;
// units by channel SKU: orders received in the last 30 days, shipped or still open, cancelled ones left out
const SQL_SALES = `SELECT o.Source AS src, oi.ChannelSKU AS csku, si.ItemNumber AS sku,
  SUM(CASE WHEN o.dReceievedDate >= DATEADD(day, -7, GETUTCDATE()) THEN oi.nQty ELSE 0 END) AS d7,
  SUM(CASE WHEN o.dReceievedDate >= DATEADD(day, -14, GETUTCDATE()) THEN oi.nQty ELSE 0 END) AS d14,
  SUM(oi.nQty) AS d30
  FROM [Order] o INNER JOIN OrderItem oi ON oi.fkOrderID = o.pkOrderID LEFT JOIN StockItem si ON si.pkStockItemId = oi.fkStockItemId
  WHERE o.dReceievedDate >= DATEADD(day, -30, GETUTCDATE()) AND ISNULL(oi.IsService, 0) = 0 AND NOT (o.bProcessed = 1 AND ISNULL(o.HoldOrCancel, 0) = 1)
  GROUP BY o.Source, oi.ChannelSKU, si.ItemNumber`;
async function syncByQuery(reader, now = Date.now()) {
  const out = { at: now, via: "query", items: {}, listings: [], sales: [], calls: 0 };
  for (const r of await reader.query(SQL_STOCK)) {
    const id = low(r.id);
    if (!id) continue;
    const it = out.items[id] || (out.items[id] = { sku: String(r.sku || ""), title: String(r.title || ""), levels: [] });
    if (r.loc == null || r.loc === "") continue;
    const l = Number(r.qty) || 0, o = Number(r.held) || 0;
    it.levels.push({ id: "", n: String(r.loc), l, a: l - o, o });
  }
  for (const r of await reader.query(SQL_MAP)) if (r.sku && r.id) out.listings.push({ sku: String(r.sku), item: low(r.id), wfs: false, ref: "" });
  for (const r of await reader.query(SQL_SALES)) out.sales.push({ s: String(r.src || ""), c: String(r.csku || ""), k: String(r.sku || ""), d: [Number(r.d7) || 0, Number(r.d14) || 0, Number(r.d30) || 0] });
  if (!Object.keys(out.items).length) throw new LinnworksError("Linnworks sent back no stock items.");
  out.calls = reader.calls;
  return out;
}

// One read, the quick way when Linnworks allows it and the long way otherwise.
async function syncLinnworks(reader, prev, opts = {}) {
  const say = (t) => { if (typeof opts.onProgress === "function") { try { opts.onProgress(t); } catch { /* cosmetic */ } } };
  if (!opts.longWay) {
    try { say("Reading stock and sales from Linnworks…"); return await syncByQuery(reader, opts.now); }
    catch (e) { if (e.status === 400 || e.status === 401 || /keys|reach/i.test(e.message || "")) throw e; /* queries refused: read the long way */ }
  }
  return syncByOrders(reader, prev, opts);
}

// The long read. `prev` is the last saved read: orders already known are not
// asked for again, and the listing map is only re-read every few hours.
// → { at, mapAt, items, listings, orders, open, covered, calls }
async function syncByOrders(reader, prev, { now = Date.now(), days = 31, mapEveryMs = 6 * 3600000, onProgress } = {}) {
  const say = (t) => { if (typeof onProgress === "function") { try { onProgress(t); } catch { /* cosmetic */ } } };
  prev = prev && typeof prev === "object" ? prev : {};
  const out = { at: now, via: "orders", mapAt: prev.mapAt || 0, items: {}, listings: prev.listings || [], orders: {}, open: [], covered: 0, calls: 0 };
  // 1) listings ↔ items (changes rarely)
  if (!prev.mapAt || !out.listings.length || now - prev.mapAt > mapEveryMs) {
    say("Reading your Walmart listings from Linnworks…");
    const chans = await reader.walmartChannels();
    const all = [];
    for (const ch of chans) all.push(...await reader.channelListings(ch, (n, total) => say(`Reading your Walmart listings… ${n}${total ? ` of ${total}` : ""}`)));
    if (all.length) { out.listings = all; out.mapAt = now; }
  }
  // 2) stock
  say("Reading stock levels…");
  out.items = await reader.inventory((n) => say(`Reading stock levels… ${n} items`));
  // 3) what sold: shipped orders (kept between reads) and open orders
  const cutoff = now - days * DAY;
  const known = {};
  for (const [id, o] of Object.entries(prev.orders || {})) if (o && o.t >= cutoff) known[id] = o;
  const from = prev.covered && prev.covered <= cutoff + DAY && Object.keys(known).length ? Math.max(cutoff, (prev.at || now) - 2 * DAY) : cutoff;
  say("Reading sales…");
  const heads = await reader.processedHeaders(new Date(from).toISOString(), new Date(now + 3600000).toISOString(), (n, total) => say(`Reading sales… ${n}${total ? ` of ${total}` : ""} orders`));
  const need = heads.filter((h) => !known[h.id] && !h.cancelled);
  const lines = need.length ? await reader.orderLines(need.map((h) => h.id), (n, total) => say(`Reading sales… ${n} of ${total} new orders`)) : {};
  for (const h of need) if (lines[h.id]) known[h.id] = { t: h.t, s: h.s, l: lines[h.id] };
  for (const h of heads) if (h.cancelled) delete known[h.id];
  out.orders = known;
  out.covered = prev.covered && from > cutoff ? Math.min(prev.covered, cutoff + DAY) : cutoff;
  // open orders, in every location that holds anything
  const locs = new Map();
  for (const it of Object.values(out.items)) for (const l of it.levels) if (l.id) locs.set(l.id, l.n);
  say("Reading open orders…");
  const seenOpen = new Set();
  for (const id of [...locs.keys()].slice(0, 8)) {
    try { for (const o of await reader.openOrders(id)) if (!seenOpen.has(o.id)) { seenOpen.add(o.id); out.open.push(o); } }
    catch { /* a location without open orders can answer with an error */ }
  }
  out.calls = reader.calls;
  return out;
}

// The location that is the real warehouse: the named one, else the one with the most stock that isn't WFS.
function warehouseOf(data, wanted) {
  const tot = new Map();
  for (const it of Object.values(data?.items || {})) for (const l of it.levels || []) tot.set(l.n, (tot.get(l.n) || 0) + (l.l || 0));
  const names = [...tot.keys()];
  const hit = wanted && names.find((n) => low(n) === low(wanted));
  if (hit) return hit;
  return names.filter((n) => !/wfs|fulfil/i.test(n)).sort((a, b) => tot.get(b) - tot.get(a))[0] || names[0] || "";
}

// What the app shows, by Walmart channel SKU (upper case):
//   { lwSku, title, stock, shelf, inOrders, wfsLw, sold:[7,14,30], soldAll:[7,14,30], listings:[{ sku, wfs }] }
function buildView(data, { now = Date.now(), location = "" } = {}) {
  const view = {};
  if (!data || !data.items) return { bySku: view, warehouse: "", at: 0 };
  const wh = warehouseOf(data, location);
  const byItem = new Map();
  for (const l of data.listings || []) { if (!l.item) continue; if (!byItem.has(l.item)) byItem.set(l.item, []); byItem.get(l.item).push(l); }
  // units sold in the last 7 / 14 / 30 days
  const soldCh = new Map(), soldSku = new Map();
  const add = (m, k, i, q) => { if (!k) return; const a = m.get(k) || [0, 0, 0]; a[i] += q; m.set(k, a); };
  const seen = new Set();
  const take = (id, o) => {
    if (!o || seen.has(id)) return;
    seen.add(id);
    const age = now - (o.t || 0);
    if (!(age < 30 * DAY)) return;
    const wm = /walmart/i.test(o.s || "");
    for (const [c, s, q] of o.l || []) for (const [i, d] of [[0, 7], [1, 14], [2, 30]]) if (age < d * DAY) { if (wm) add(soldCh, up(c), i, q); add(soldSku, up(s), i, q); }
  };
  if (Array.isArray(data.sales)) {
    for (const r of data.sales) for (const i of [0, 1, 2]) { if (/walmart/i.test(r.s || "")) add(soldCh, up(r.c), i, r.d[i] || 0); add(soldSku, up(r.k), i, r.d[i] || 0); }
  } else {
    for (const [id, o] of Object.entries(data.orders || {})) take(id, o);
    for (const o of data.open || []) take(o.id, o);
  }
  for (const [item, list] of byItem) {
    const it = data.items[item];
    if (!it) continue;
    const lv = (it.levels || []).find((l) => l.n === wh) || null;
    const wfsLv = (it.levels || []).find((l) => /wfs/i.test(l.n)) || null;
    const listings = list.map((l) => ({ sku: l.sku, wfs: !!l.wfs })).sort((a, b) => a.sku.localeCompare(b.sku));
    for (const l of list) {
      view[up(l.sku)] = { lwSku: it.sku, title: it.title, stock: lv ? lv.a : null, shelf: lv ? lv.l : null, inOrders: lv ? lv.o : null, wfsLw: wfsLv ? wfsLv.l : null, wfs: !!l.wfs,
        sold: soldCh.get(up(l.sku)) || [0, 0, 0], soldAll: soldSku.get(up(it.sku)) || [0, 0, 0], listings };
    }
  }
  return { bySku: view, warehouse: wh, at: data.at || 0 };
}

module.exports = { LinnworksReader, LinnworksError, syncLinnworks, syncByQuery, syncByOrders, buildView, warehouseOf };
