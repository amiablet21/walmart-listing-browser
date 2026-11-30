// Scripts run inside a walmart.com page by the hidden worker, for the
// Competitors tab. They are written as plain functions and sent as text, so
// they must not use anything from outside their own body.

// One page of a seller's store: every product on it (item ID, title, price),
// the address of the next page, and — on a seller's profile page — the link to
// the page that lists all of their items.
async function readStorePage() {
  const num = (s) => { const m = String(s ?? "").replace(/,/g, "").match(/\d+(?:\.\d{1,2})?/); return m ? Number(m[0]) : null; };
  const out = { url: location.href, title: document.title, robot: /Robot or human/i.test(document.title), items: [], next: null, shopAll: null, heading: null };
  if (out.robot) return out;
  // rows load as they scroll into view: walk down the page once
  for (let y = 0; y < Math.min(document.documentElement.scrollHeight, 24000); y += 900) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 110)); }
  window.scrollTo(0, 0);
  const byId = new Map();
  const add = (id, title, price, seller, variantOf, rating, reviews, stock) => {
    id = String(id ?? "").trim();
    if (!/^\d{5,}$/.test(id)) return;
    const p = byId.get(id) || { itemId: id, title: "", price: null, seller: null };
    if (variantOf && !p.variantOf) p.variantOf = variantOf;
    if (!p.title && title) p.title = String(title).replace(/\s+/g, " ").trim().slice(0, 240);
    if (p.price == null && price > 0) p.price = price;
    if (!p.seller && seller) p.seller = String(seller).trim().slice(0, 80);
    if (p.stock == null && stock != null) p.stock = !!stock;
    rating = Number(rating); reviews = Number(reviews);
    if (p.rating == null && rating > 0 && rating <= 5) p.rating = Math.round(rating * 10) / 10;
    if (p.reviews == null && reviews >= 0 && Number.isFinite(reviews) && (reviews > 0 || p.rating != null || rating > 0)) p.reviews = Math.round(reviews);
    byId.set(id, p);
  };
  // 1) Walmart's data payload: anything shaped like a product
  try {
    const nd = JSON.parse(document.getElementById("__NEXT_DATA__")?.textContent || "null");
    const seen = new Set();
    // `parent`: the product this object sits inside, if any. A product nested in
    // another and named with a few words ("Black", "Sky Blue") is one of its
    // variants: it is listed under the parent's full name.
    const walk = (o, d, parent) => {
      if (!o || typeof o !== "object" || d > 16 || seen.has(o)) return;
      seen.add(o);
      let here = parent;
      if (!Array.isArray(o)) {
        const id = o.usItemId ?? o.itemId, name = o.name ?? o.productName ?? o.title;
        if (id != null && typeof name === "string" && /^\d{5,}$/.test(String(id))) {
          const price = num(o.priceInfo?.currentPrice?.price ?? o.priceInfo?.linePrice ?? o.currentPrice?.price ?? o.price?.price
            ?? (typeof o.price === "object" ? null : o.price) ?? o.priceInfo?.currentPrice?.priceString);
          const rt = typeof o.rating === "object" && o.rating ? o.rating : null;
          const rating = o.averageRating ?? rt?.averageRating ?? o.customerRating ?? (rt ? null : o.rating);
          const reviews = o.numberOfReviews ?? rt?.numberOfReviews ?? o.reviewCount ?? o.numReviews ?? o.totalReviewCount;
          // in stock or not, when the data says
          const av = String(o.availabilityStatusV2?.value ?? o.availabilityStatus ?? o.availabilityStatusDisplayValue ?? "");
          const stock = o.isOutOfStock === true || /out.?of.?stock|unavailable|not.?available/i.test(av) ? false : /in.?stock|available/i.test(av) ? true : null;
          const short = name.trim();
          const variant = !!parent && String(id) !== parent.id && short.length <= 45 && short.length < parent.name.length * 0.6;
          if (variant) add(id, parent.name + " — " + short, price, o.sellerName ?? o.sellerDisplayName ?? null, parent.id, rating, reviews, stock);
          else { add(id, name, price, o.sellerName ?? o.sellerDisplayName ?? null, null, rating, reviews, stock); here = { id: String(id), name: short }; }
        }
      }
      for (const k in o) walk(o[k], d + 1, here);
    };
    walk(nd, 0, null);
  } catch { /* the page's links still count */ }
  // 2) product links on the page, with the price printed in their card
  for (const a of document.querySelectorAll('a[href*="/ip/"]')) {
    const m = /\/ip\/(?:[^/?#]+\/)?(\d{5,})(?:[/?#]|$)/.exec(a.getAttribute("href") || "");
    if (!m) continue;
    // a customer's review of the seller ("Item bought: …") links to a product too: that is not a listing
    const own = (a.getAttribute("aria-label") || a.textContent || "").replace(/\s+/g, " ").trim();
    const around = (a.parentElement?.textContent || "").replace(/\s+/g, " ").trim();
    if (/^item bought\b/i.test(own) || (/^item bought\b/i.test(around) && around.length < own.length + 60)) continue;
    let card = a;
    for (let i = 0; i < 6 && card.parentElement; i++) { card = card.parentElement; if (/\$\s?\d/.test(card.innerText || "")) break; }
    // the rating can sit just outside the block with the price: widen to the whole
    // card, as long as it is still this one product's card
    const one = (el) => { for (const l of el.querySelectorAll('a[href*="/ip/"]')) { const k = /\/ip\/(?:[^/?#]+\/)?(\d{5,})(?:[/?#]|$)/.exec(l.getAttribute("href") || ""); if (k && k[1] !== m[1]) return false; } return true; };
    for (let i = 0; i < 4 && card.parentElement && !/out of 5 stars/i.test(card.innerText || "") && one(card.parentElement); i++) card = card.parentElement;
    const text = card.innerText || "";
    const pm = /current price\s*(?:Now\s*)?\$\s?([\d,]+(?:\.\d{2})?)/i.exec(text) || /\$\s?([\d,]+\.\d{2})/.exec(text);
    const title = a.getAttribute("aria-label") || a.querySelector("span")?.textContent || a.textContent || card.querySelector("img")?.alt || "";
    // "4.2 out of 5 Stars. 3986 reviews" is printed (often hidden) in each card
    const rm = /([\d.]+) out of 5 stars?\.?\s*([\d,]+)?\s*(?:reviews?|ratings?)?/i.exec(text);
    add(m[1], title, pm ? num(pm[1]) : null, null, null, rm ? num(rm[1]) : null, rm && rm[2] ? num(rm[2]) : null, /\bout of stock\b/i.test(text) ? false : null);
  }
  out.items = [...byId.values()].filter((x) => x.title && !/^item bought\b/i.test(x.title));
  // Variants that weren't nested inside their product in the data still follow it
  // in order: a few-word name right after a full product name belongs to it.
  let full = null;
  for (const x of out.items) {
    if (x.variantOf) continue;
    if (full && x.title.length <= 40 && x.title.length < full.title.length * 0.5) { x.variantOf = full.itemId; x.title = full.title + " — " + x.title; }
    else full = x;
  }
  const abs = (h) => { try { return new URL(h, location.href).href; } catch { return null; } };
  const nextEl = document.querySelector('a[aria-label*="next page" i], a[data-testid="NextPage"], a[rel="next"]');
  out.next = nextEl && nextEl.getAttribute("href") ? abs(nextEl.getAttribute("href")) : null;
  const all = [...document.querySelectorAll("a[href]")].find((a) => /^(shop all|see all|view all|all items|shop all items|see all items|view all items|shop all seller items)\b/i.test((a.textContent || "").trim())
    && /seller|search|shop|browse|cp\//i.test(a.getAttribute("href") || ""));
  out.shopAll = all ? abs(all.getAttribute("href")) : null;
  out.heading = (document.querySelector("h1")?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80) || null;
  // for working out a store page the reader got wrong: a little of what the page held
  out.sample = (document.body?.innerText || "").slice(0, 1500);
  out.links = [...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")).filter((h) => /seller|page=|shop|cp\//i.test(h || "")).slice(0, 40);
  return out;
}

// Every link to a seller's store on the page, by the seller's name (lower case).
function sellerLinks() {
  const out = {};
  for (const a of document.querySelectorAll('a[href*="/seller/"]')) {
    const n = (a.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
    if (!n || n.length > 70 || out[n]) continue;
    try { out[n] = new URL(a.getAttribute("href"), location.href).href; } catch { /* not a usable link */ }
  }
  return out;
}

module.exports = { STORE_SCRIPT: `(${readStorePage})()`, SELLER_LINKS_SCRIPT: `(${sellerLinks})()` };
