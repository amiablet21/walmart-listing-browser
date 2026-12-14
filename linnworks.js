// Linnworks API client (main process). Read-only: it authorizes, then reads stock levels.
//
//   POST https://api.linnworks.net/api/Auth/AuthorizeByApplication  → a session token and the account's server
//   POST {Server}/api/Inventory/GetStockItemIdsBySKU                → the Linnworks item behind each SKU
//   POST {Server}/api/Stock/GetStockLevel_Batch                     → each item's levels, one entry per location
//   POST {Server}/api/Stock/GetStockItemsFull                       → every item (paged), to list their channel SKUs
//   POST {Server}/api/Inventory/BatchGetInventoryItemChannelSKUs    → each item's channel SKUs (its "Channel SKU" tab)
//
// A SKU that isn't an inventory SKU is looked for among the channel SKUs: a Walmart listing's SKU
// is usually a channel SKU linked to an inventory item, so its stock is that item's stock. Listing
// every item's channel SKUs takes a few calls per thousand items, so the list is kept a while.
//
// The three keys come from a Linnworks application of the type "System Integration": its
// Application ID and Application Secret, and the Token Linnworks shows once the application is
// installed on the account. Every later call carries the session token in the Authorization
// header and goes to the server the authorization named (apidocs.linnworks.net).

const AUTH_URL = "https://api.linnworks.net/api/Auth/AuthorizeByApplication";
const SKUS_PER_REQUEST = 200;
const IDS_PER_REQUEST = 200;
const MAX_RETRIES_429 = 3;
// Linnworks doesn't say how long a session lasts (the TTL it returns has no unit), so one is
// kept for a short while only, and a 401 gets a fresh one at any time.
const SESSION_MS = 10 * 60_000;
const NO_ID = "00000000-0000-0000-0000-000000000000";
const ITEMS_PER_PAGE = 200;
const MAX_PAGES = 500; // 100,000 items
const CHANNEL_IDS_PER_REQUEST = 100;
const CHANNEL_INDEX_MS = 6 * 60 * 60_000;      // rebuilt after this long
const CHANNEL_INDEX_RETRY_MS = 30 * 60_000;    // or sooner when a SKU isn't in it

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lower = (s) => String(s ?? "").trim().toLowerCase();
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

class LinnworksError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = "LinnworksError";
    this.status = status;
    this.body = body;
  }
}

// Linnworks answers a refused call with { Code, Message } (or plain text).
function describeError(status, body, signingIn) {
  const detail = String(body?.Message || body?.message || body?.error || "").trim().slice(0, 200);
  const tail = detail ? ` ${detail}` : "";
  if (signingIn && (status === 400 || status === 401 || status === 403)) return `Linnworks didn't accept these keys (${status}). Check the Application ID, the Application Secret and the Token.${tail}`;
  if (status === 401) return `Linnworks refused the session (401).${tail}`;
  if (status === 403) return `This Linnworks application isn't allowed to read stock (403). Give it the inventory permission in the developer portal.${tail}`;
  if (status === 429) return "Linnworks rate limit hit (429). Wait a minute and try again.";
  return `Linnworks error ${status}${detail ? `: ${detail}` : ""}`;
}

// One item's levels (an entry per location) → the totals the app shows, and each location's share.
// Available is Linnworks' own figure: the stock level less what is in open orders.
function normalizeLevels(levels) {
  const locs = (Array.isArray(levels) ? levels : []).map((l) => {
    const level = num(l?.StockLevel), inOrders = num(l?.InOrders ?? l?.InOrderBook);
    return { name: String(l?.Location?.LocationName ?? "").trim() || "Location", level, inOrders, due: num(l?.Due), minimum: Math.max(0, num(l?.MinimumLevel)),
      available: l?.Available != null && Number.isFinite(Number(l.Available)) ? Number(l.Available) : level - inOrders };
  });
  const sum = (k) => locs.reduce((n, l) => n + l[k], 0);
  return { available: sum("available"), level: sum("level"), inOrders: sum("inOrders"), due: sum("due"), minimum: sum("minimum"),
    // only the locations that hold, owe or expect something; one location needs no line of its own
    locations: locs.filter((l) => l.level || l.available || l.inOrders || l.due).map(({ name, available, level, inOrders, due }) => ({ name, available, level, inOrders, due })) };
}

class LinnworksClient {
  // authUrl and anyServer are for the tests only (a stand-in server on this machine)
  constructor({ appId, appSecret, token, authUrl, anyServer } = {}) {
    this.appId = String(appId ?? "").trim();
    this.appSecret = String(appSecret ?? "").trim();
    this.token = String(token ?? "").trim();
    this.authUrl = authUrl || AUTH_URL;
    this.anyServer = !!anyServer;
    this.session = null;
    this.sessionUntil = 0;
    this.server = null;
    if (!this.appId || !this.appSecret || !this.token) {
      throw new LinnworksError("Add your Linnworks Application ID, Application Secret and Token first.", 0);
    }
  }

  async fetchJson(url, init) {
    let res;
    try {
      res = await fetch(url, init);
    } catch (e) {
      throw new LinnworksError(`Couldn't reach Linnworks (${e.message || e}). Check your internet connection.`, 0);
    }
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = { Message: text.slice(0, 300) }; }
    return { res, body };
  }

  // A session for this account: its token, and the server every later call goes to.
  async authorize(force = false) {
    if (!force && this.session && Date.now() < this.sessionUntil) return this.session;
    const { res, body } = await this.fetchJson(this.authUrl, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ ApplicationId: this.appId, ApplicationSecret: this.appSecret, Token: this.token }),
    });
    if (!res.ok) throw new LinnworksError(describeError(res.status, body, true), res.status, body);
    const server = String(body?.Server ?? "").trim().replace(/\/+$/, "");
    if (!body?.Token || !server) throw new LinnworksError("Linnworks accepted the keys but sent no session back. Try again in a minute.", res.status, body);
    // the session token is only ever sent to a Linnworks address
    let host = "";
    try { const u = new URL(server); host = u.protocol === "https:" ? u.hostname.toLowerCase() : ""; } catch { /* not an address */ }
    if (!this.anyServer && !(host === "linnworks.net" || host.endsWith(".linnworks.net"))) throw new LinnworksError("Linnworks named a server this app doesn't know, so nothing was read.", res.status);
    this.session = String(body.Token);
    this.server = server;
    this.sessionUntil = Date.now() + SESSION_MS;
    return this.session;
  }

  // Authorized call. Gets a fresh session once on a 401 and backs off on a 429.
  async call(path, payload) {
    let renewed = false;
    for (let attempt = 0; ; attempt++) {
      const session = await this.authorize();
      const { res, body } = await this.fetchJson(`${this.server}${path}`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: session },
        body: JSON.stringify(payload ?? {}),
      });
      if (res.ok) return body;
      if (res.status === 401 && !renewed) {
        renewed = true;
        await this.authorize(true);
        continue;
      }
      if (res.status === 429 && attempt < MAX_RETRIES_429) {
        const retryAfter = Number(res.headers.get("retry-after"));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 60) * 1000 : 2000 * 2 ** attempt);
        continue;
      }
      throw new LinnworksError(describeError(res.status, body, false), res.status, body);
    }
  }

  // The Linnworks item behind each SKU → Map(lower-case SKU → item ID). A SKU Linnworks doesn't know is left out.
  async idsBySku(skus) {
    const out = new Map();
    for (let k = 0; k < skus.length; k += SKUS_PER_REQUEST) {
      const body = await this.call("/api/Inventory/GetStockItemIdsBySKU", { request: { SKUS: skus.slice(k, k + SKUS_PER_REQUEST) } });
      for (const x of Array.isArray(body?.Items) ? body.Items : Array.isArray(body) ? body : []) {
        const id = lower(x?.StockItemId), sku = lower(x?.SKU);
        if (id && id !== NO_ID && sku) out.set(sku, id);
      }
    }
    return out;
  }

  // Confirms the keys work and that the application may read stock; with SKUs, says how many of them Linnworks knows.
  async testConnection(skus) {
    await this.authorize(true);
    const asked = uniqueSkus(skus).slice(0, SKUS_PER_REQUEST);
    const ids = await this.idsBySku(asked.length ? asked : ["-"]);
    return { ok: true, server: this.server, asked: asked.length, found: asked.filter((s) => ids.has(lower(s))).length };
  }

  // Every inventory item → Map(item ID → inventory SKU), a page of 200 at a time.
  async allItems() {
    const out = new Map();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const body = await this.call("/api/Stock/GetStockItemsFull", { keyword: "", loadCompositeParents: true, loadVariationParents: true, entriesPerPage: ITEMS_PER_PAGE, pageNumber: page, dataRequirements: [], searchTypes: ["SKU"] });
      const rows = Array.isArray(body) ? body : Array.isArray(body?.Data) ? body.Data : Array.isArray(body?.Items) ? body.Items : [];
      let fresh = 0;
      for (const r of rows) {
        const id = lower(r?.StockItemId ?? r?.pkStockItemId);
        if (id && id !== NO_ID && !out.has(id)) { out.set(id, String(r?.ItemNumber ?? r?.SKU ?? "").trim()); fresh++; }
      }
      if (rows.length < ITEMS_PER_PAGE || !fresh) break;
    }
    return out;
  }

  // Every channel SKU in the account → { at, items, rows, bySku: { "lower-case channel sku": [{ id, sku, source, subSource }] }, sample }.
  async channelIndex() {
    const items = await this.allItems();
    const ids = [...items.keys()], bySku = {};
    let rows = 0, sample = null;
    for (let k = 0; k < ids.length; k += CHANNEL_IDS_PER_REQUEST) {
      const body = await this.call("/api/Inventory/BatchGetInventoryItemChannelSKUs", { inventoryItemIds: ids.slice(k, k + CHANNEL_IDS_PER_REQUEST) });
      const list = Array.isArray(body) ? body : Array.isArray(body?.Items) ? body.Items : [];
      if (!sample && list.length) sample = list.slice(0, 2);
      for (const x of list) {
        const itemId = lower(x?.StockItemId);
        for (const c of Array.isArray(x?.ChannelSkus) ? x.ChannelSkus : Array.isArray(x?.ChannelSKUs) ? x.ChannelSKUs : []) {
          const id = lower(c?.StockItemId) || itemId, key = lower(c?.SKU);
          if (!key || !id || id === NO_ID) continue;
          rows++;
          (bySku[key] ||= []).push({ id, sku: items.get(id) || "", source: String(c?.Source ?? ""), subSource: String(c?.SubSource ?? "") });
        }
      }
    }
    return { at: Date.now(), items: items.size, rows, bySku, sample };
  }

  // Stock for the given SKUs → { bySku: { "lower-case sku": levels }, missing: ["lower-case sku"], raw, channelIndex }.
  // A SKU that isn't an inventory SKU is looked for among the channel SKUs (a Walmart one first);
  // its levels then carry `invSku`, the inventory SKU it is linked to. `opts.channelIndex` is a
  // list built earlier; it is reused while it is fresh enough, and the one used is returned.
  // `raw` is the start of Linnworks' own answers, kept for checking this reader against the real thing.
  async stock(skus, opts = {}) {
    const asked = uniqueSkus(skus);
    const ids = await this.idsBySku(asked);
    const invSkuOf = new Map(); // lower-case asked SKU → the inventory SKU it was found under, when that is a channel SKU
    let index = opts.channelIndex && opts.channelIndex.bySku ? opts.channelIndex : null;
    const notFound = asked.filter((s) => !ids.has(lower(s)));
    if (notFound.length) {
      const age = index ? Date.now() - (index.at || 0) : Infinity;
      if (age > CHANNEL_INDEX_MS || (age > CHANNEL_INDEX_RETRY_MS && notFound.some((s) => !index.bySku[lower(s)]))) index = await this.channelIndex();
      for (const s of notFound) {
        const hits = index.bySku[lower(s)] || [];
        const hit = hits.find((h) => /walmart/i.test(h.source)) || hits[0];
        if (hit) { ids.set(lower(s), hit.id); if (hit.sku) invSkuOf.set(lower(s), hit.sku); }
      }
    }
    const wanted = [...new Set(ids.values())];
    const levels = new Map();
    let raw = null;
    for (let k = 0; k < wanted.length; k += IDS_PER_REQUEST) {
      const body = await this.call("/api/Stock/GetStockLevel_Batch", { request: { StockItemIds: wanted.slice(k, k + IDS_PER_REQUEST) } });
      const rows = Array.isArray(body) ? body : Array.isArray(body?.Items) ? body.Items : [];
      if (!raw) raw = rows.slice(0, 3);
      for (const r of rows) levels.set(lower(r?.pkStockItemId ?? r?.StockItemId), Array.isArray(r?.StockItemLevels) ? r.StockItemLevels : []);
    }
    const bySku = {}, missing = [];
    for (const s of asked) {
      const id = ids.get(lower(s));
      if (id) bySku[lower(s)] = { ...normalizeLevels(levels.get(id)), ...(invSkuOf.has(lower(s)) ? { invSku: invSkuOf.get(lower(s)) } : {}) };
      else missing.push(lower(s));
    }
    return { bySku, missing, server: this.server, raw, channelIndex: index, viaChannel: invSkuOf.size };
  }
}

// The SKUs as typed, blanks dropped, one of each whatever its capitals.
function uniqueSkus(skus) {
  const seen = new Set(), out = [];
  for (const s of Array.isArray(skus) ? skus : []) {
    const t = String(s ?? "").trim(), k = t.toLowerCase();
    if (t && !seen.has(k)) { seen.add(k); out.push(t); }
  }
  return out;
}

module.exports = { LinnworksClient, LinnworksError, normalizeLevels, uniqueSkus, AUTH_URL };
