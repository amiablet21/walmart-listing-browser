// Screenshots of a listing's seller list, taken in the off-screen worker view.
//
//   kind "panel"  — the "Compare all sellers" panel, open on the listing
//   kind "page"   — Walmart's all-sellers page (/product/<id>/sellers)
//   kind "buybox" — the listing's buy box (one seller, or out of stock)
//
// A list longer than the view is captured in one piece by making the page's
// viewport as tall as the list (a device-metrics override: the off-screen
// view itself can't be resized, it always takes the window's size). When that
// isn't possible the list is scrolled and the slices are stitched together.
// Nothing here changes the page beyond scrolling it.
const { nativeImage } = require("electron");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_HEIGHT = 12000; // px of page height one screenshot may cover

// Finds what to capture and marks the scrolling element (data-wlb-scroll) so
// the scroll steps can find it again. Returns sizes in CSS pixels:
//   { rect: {x,y,w,h}, scroll: {x,y,w,h, scrollH, clientH} | null, vw, vh, win }
// `win` means the page itself scrolls (the all-sellers page).
const GEOM_SCRIPT = (kind) => `(() => {
  const kind = ${JSON.stringify(kind)};
  const vw = window.innerWidth, vh = window.innerHeight;
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  document.querySelectorAll("[data-wlb-scroll]").forEach((e) => e.removeAttribute("data-wlb-scroll"));
  if (kind === "page") {
    const docH = Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
    return { rect: { x: 0, y: 0, w: vw, h: Math.min(docH, vh) }, scroll: { x: 0, y: 0, w: vw, h: vh, scrollH: docH, clientH: vh }, vw, vh, win: true };
  }
  if (kind === "panel") {
    let root = document.querySelector("[data-wlb-panel]")
      || [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-testid*="seller" i][class*="panel" i], [data-testid*="allSellers" i], aside[class*="seller" i]')]
        .find((el) => el.getClientRects().length && /Sold (?:and|&) shipped by|Sold by/i.test(el.innerText || ""));
    if (!root) return null;
    // The dialog can be a wrapper as large as the window (its dimmed backdrop
    // included): step down to the panel itself, the part that holds every seller.
    const sold = /Sold (?:and|&) shipped by|Sold by/gi;
    const count = (el) => ((el.innerText || "").match(sold) || []).length;
    const total = count(root);
    for (let i = 0; i < 10 && root.getBoundingClientRect().width > vw * 0.7; i++) {
      const kid = [...root.children].find((c) => c.getClientRects().length && count(c) === total);
      if (!kid) break;
      root = kid;
    }
    let best = null;
    for (const el of [root, ...root.querySelectorAll("*")]) {
      if (el.scrollHeight - el.clientHeight < 4 || el.clientHeight < 60) continue;
      const oy = getComputedStyle(el).overflowY;
      if (oy !== "auto" && oy !== "scroll" && oy !== "overlay") continue;
      if (!best || el.scrollHeight > best.scrollHeight) best = el;
    }
    if (best) { best.setAttribute("data-wlb-scroll", "1"); best.scrollTo({ top: 0, behavior: "instant" }); }
    return { rect: box(root), scroll: best ? { ...box(best), scrollH: best.scrollHeight, clientH: best.clientHeight } : null, vw, vh, win: false };
  }
  // buy box: the listing's right-hand column — price, Add to cart, "Sold and
  // shipped by". Found by walking up from something that is always in it to
  // the widest ancestor that is still one column wide. (The element Walmart
  // labels as the add-to-cart section is only the button's strip, which is how
  // the first live pictures came out 80 px tall.) The page was put back at its
  // top, inner scrolling included, and left to settle before this runs.
  const band = Math.max(640, vw * 0.36);
  const vis = (e) => !!e && e.getClientRects().length > 0;
  const anchors = [
    document.querySelector('[data-testid="add-to-cart-section"]'),
    [...document.querySelectorAll("button")].find((b) => vis(b) && /^add to cart$/i.test((b.textContent || "").trim()) && b.getBoundingClientRect().left > vw * 0.4),
    document.querySelector('[itemprop="price"]'), document.querySelector('span[data-seo-id="hero-price"]'), document.querySelector('[data-testid="price-wrap"]'),
    [...document.querySelectorAll("span, div, p")].find((e) => vis(e) && e.children.length <= 2 && /^Sold (?:and|&) shipped by/i.test((e.textContent || "").trim())),
  ].filter(vis);
  let col = null;
  for (const a of anchors) {
    for (let e = a; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
      const w = e.getBoundingClientRect().width;
      if (w > band) break;
      if (w >= 260) col = e;
    }
    if (col) break;
  }
  const whole = { rect: { x: 0, y: 0, w: vw, h: vh }, scroll: null, vw, vh, win: false, whole: true }; // no column found: the top of the page
  if (!col) return whole;
  const r = box(col);
  if (r.h < 120 || r.y + r.h <= 0) return whole;
  // a column with its own scrolling is captured like the sellers panel
  let inner = null;
  for (const el of [col, ...col.querySelectorAll("*")]) {
    if (el.scrollHeight - el.clientHeight < 4 || el.clientHeight < 120) continue;
    const oy = getComputedStyle(el).overflowY;
    if (oy !== "auto" && oy !== "scroll" && oy !== "overlay") continue;
    if (!inner || el.scrollHeight > inner.scrollHeight) inner = el;
  }
  if (inner) { inner.setAttribute("data-wlb-scroll", "1"); return { rect: r, scroll: { ...box(inner), scrollH: Math.min(inner.scrollHeight, 2400), clientH: inner.clientHeight }, vw, vh, win: false }; }
  // The column's box can run far below what is in it, and sponsored cards
  // follow the buy box: end the picture a little below the seller line (or,
  // without one, at the last thing actually drawn in the column).
  let bottom = r.y;
  for (const e of col.querySelectorAll("button, a, span, p, img, svg, input, label, h1, h2, h3, li")) {
    const b = e.getBoundingClientRect();
    if (b.width > 0 && b.height > 0 && b.bottom > bottom) bottom = b.bottom;
  }
  const soldEl = [...col.querySelectorAll("span, div, p")].find((e) => vis(e) && e.children.length <= 3 && /^Sold (?:(?:and|&) shipped )?by/i.test((e.textContent || "").trim()));
  if (soldEl) bottom = Math.min(bottom, soldEl.getBoundingClientRect().bottom + 190);
  bottom = Math.min(bottom + 12, r.y + r.h + 8);
  const top = Math.max(0, r.y - 8);
  return { rect: { x: Math.max(0, r.x - 8), y: top, w: r.w + 16, h: Math.max(120, Math.min(bottom, top + 2400) - top) }, scroll: null, vw, vh, win: false };
})()`;
const SCROLL_SCRIPT = (y, win) => `(() => {
  if (${win ? "true" : "false"}) { window.scrollTo({ top: ${y}, left: 0, behavior: "instant" }); return window.scrollY; }
  const el = document.querySelector("[data-wlb-scroll]"); if (!el) return -1;
  el.scrollTo({ top: ${y}, behavior: "instant" }); return el.scrollTop;
})()`;

// Nothing here may wait for ever: a page that has stopped answering (it left for another
// address, or its own script spins) gives null after the time limit instead.
const within = (p, ms) => new Promise((resolve) => {
  const t = setTimeout(() => resolve(null), ms);
  Promise.resolve(p).then((x) => { clearTimeout(t); resolve(x); }, () => { clearTimeout(t); resolve(null); });
});
const run = (v, js) => { try { return within(v.webContents.executeJavaScript(js, true), 10000); } catch { return Promise.resolve(null); } };

// A view-space rectangle, whole pixels, kept inside the viewport.
function clip(r, vw, vh) {
  const x = Math.max(0, Math.floor(r.x)), y = Math.max(0, Math.floor(r.y));
  const w = Math.min(vw, Math.ceil(r.x + r.w)) - x, h = Math.min(vh, Math.ceil(r.y + r.h)) - y;
  return w > 0 && h > 0 ? { x, y, width: w, height: h } : null;
}
// The page can be zoomed: the hidden reader shares the zoom of the pane the user looks at
// (Chromium keeps one zoom per site, not per view). Everything above is measured in the
// page's own pixels; the view's are `zoom` times those. Without this a picture taken at 90%
// zoom was cut from the wrong place: its left edge missing, the page behind showing through.
const zoomOf = (v) => { try { return v.webContents.getZoomFactor() || 1; } catch { return 1; } };
function toView(r, z) {
  if (z === 1) return r;
  // whole view pixels, kept inside the rectangle: a pixel too many shows a sliver of what is beside it
  const x = Math.ceil(r.x * z - 0.01), y = Math.ceil(r.y * z - 0.01);
  return { x, y, width: Math.max(1, Math.floor((r.x + r.width) * z + 0.01) - x), height: Math.max(1, Math.floor((r.y + r.height) * z + 0.01) - y) };
}
// Three ways of taking the picture, tried in turn until one is not blank:
//   "paint"    the off-screen view's own frames (what it draws, handed over by Electron);
//   "debugger" the page's renderer, asked through the debugger;
//   "page"     capturePage.
// The hidden reader is an off-screen view: it is never on a screen. On macOS both
// "page" and "debugger" take their picture from the screen side of the view, so
// there they come back white (v0.9–v0.14: a white picture in the pop-up). The
// view's own frames need nothing from the screen, so macOS starts with "paint".
// Other systems keep "page", which is known to work there.
// WLB_SHOTS=paint|debugger|page forces a way (WLB_CDP_SHOTS=1 is the old name for debugger).
const WAYS = ["paint", "debugger", "page"];
const FIRST_WAY = WAYS.includes(process.env.WLB_SHOTS) ? process.env.WLB_SHOTS
  : process.env.WLB_CDP_SHOTS === "1" ? "debugger" : process.platform === "darwin" ? "paint" : "page";
// The next frame the off-screen view draws (a full repaint is asked for), or null.
function nextFrame(v, ms) {
  return new Promise((resolve) => {
    const wc = v.webContents;
    let done = false;
    const end = (img) => { if (done) return; done = true; clearTimeout(timer); try { wc.off("paint", onPaint); } catch { /* view gone */ } resolve(img); };
    const onPaint = (_e, _dirty, image) => end(image);
    const timer = setTimeout(() => end(null), ms);
    try {
      wc.on("paint", onPaint);
      if (!wc.isPainting()) wc.startPainting();
      wc.invalidate();
    } catch { end(null); }
  });
}
async function grabViaPaint(v, rect) {
  try {
    if (!v.webContents.isOffscreen()) return null; // only an off-screen view hands its frames over
    let frame = await nextFrame(v, 2000);
    // a frame asked for right after a scroll can still be the one from before it: take the one after
    const later = frame ? await nextFrame(v, 700) : null;
    if (later) frame = later;
    if (!frame || frame.isEmpty()) return null;
    const p = pixels(frame);
    const vw = (await run(v, "window.innerWidth")) || frame.getSize().width;
    const k = p.w / Math.max(1, vw); // frame pixels per page pixel (2 on a Retina screen)
    const x = Math.max(0, Math.round(rect.x * k)), y = Math.max(0, Math.round(rect.y * k));
    const w = Math.min(p.w - x, Math.round(rect.width * k)), h = Math.min(p.h - y, Math.round(rect.height * k));
    if (w <= 0 || h <= 0) return null;
    const out = Buffer.allocUnsafe(w * h * 4);
    for (let r = 0; r < h; r++) p.data.copy(out, r * w * 4, ((y + r) * p.w + x) * 4, ((y + r) * p.w + x + w) * 4);
    const img = nativeImage.createFromBitmap(out, { width: w, height: h }); // real pixels, no scale: sizes stay whole numbers
    return img && !img.isEmpty() ? img : null;
  } catch { return null; }
}
async function grabViaDebugger(v, rect) {
  const dbg = v.webContents.debugger;
  const mine = !dbg.isAttached();
  try {
    if (mine) dbg.attach("1.3");
    // the debugger's rectangle is measured from the top of the document, not of the view
    const at = (await run(v, "({ x: window.scrollX, y: window.scrollY })")) || { x: 0, y: 0 };
    const res = await Promise.race([
      // ...and in the view's pixels: the page's own, times the zoom
      dbg.sendCommand("Page.captureScreenshot", { format: "png", clip: { ...toView({ x: rect.x + at.x, y: rect.y + at.y, width: rect.width, height: rect.height }, zoomOf(v)), scale: 1 } }),
      wait(8000).then(() => null),
    ]);
    if (!res?.data) return null;
    const buf = Buffer.from(res.data, "base64");
    const px = nativeImage.createFromBuffer(buf).getSize().width; // real pixels: 2x on a Retina screen
    const img = nativeImage.createFromBuffer(buf, { scaleFactor: Math.max(1, Math.round((px / Math.max(1, rect.width)) * 100) / 100) });
    return img && !img.isEmpty() ? img : null;
  } catch { return null; }
  finally { if (mine) { try { dbg.detach(); } catch { /* already detached */ } } }
}
let way = FIRST_WAY; // changed for the retries when a picture comes out blank
async function grab(v, rect) {
  if (rect && way !== "page") {
    const img = way === "paint" ? await grabViaPaint(v, rect) : await grabViaDebugger(v, rect);
    if (img) return img;
  }
  const img = await within(v.webContents.capturePage(rect ? toView(rect, zoomOf(v)) : undefined), 15000);
  return img && !img.isEmpty() ? img : null;
}
// Raw pixels of an image plus its real pixel size (the capture can be at 2x).
function pixels(img) {
  const size = img.getSize();
  const data = img.toBitmap();
  const n = data.length / 4;
  const ratio = Math.sqrt(n / Math.max(1, size.width * size.height)) || 1;
  // The real width is the whole number nearest size × ratio that divides the pixel count: at a
  // fractional screen scale (125%) or page zoom the rounded sizes can be a pixel off, and a
  // width a pixel off shears the whole picture.
  const guess = Math.max(1, Math.round(size.width * ratio));
  let w = guess;
  for (let d = 0; d <= 3; d++) {
    const c = [guess + d, guess - d].find((x) => x > 0 && n % x === 0 && Math.abs(n / x - size.height * ratio) <= 3);
    if (c) { w = c; break; }
  }
  return { data, w, h: Math.round(n / w), ratio };
}
// Stack pixel slices of one width into a single PNG.
function stack(slices) {
  const live = slices.filter((s) => s.w > 0 && s.h > 0);
  if (!live.length) return null;
  // One width for the whole picture: the one most of its rows have. A slice a few pixels
  // wider or narrower (each capture rounds its own edges) is cut or padded to it; before,
  // it was left out, and a list could come out as its title strip alone.
  const rowsAt = new Map();
  for (const s of live) rowsAt.set(s.w, (rowsAt.get(s.w) || 0) + s.h);
  const w = [...rowsAt].sort((a, b) => b[1] - a[1])[0][0];
  const rows = live.filter((s) => Math.abs(s.w - w) <= 16);
  const fit = (s) => {
    if (s.w === w) return s.data.subarray(0, s.w * s.h * 4);
    const out = Buffer.alloc(w * s.h * 4, 255);
    const n = Math.min(w, s.w) * 4;
    for (let r = 0; r < s.h; r++) s.data.copy(out, r * w * 4, r * s.w * 4, r * s.w * 4 + n);
    return out;
  };
  const h = rows.reduce((n, s) => n + s.h, 0);
  return nativeImage.createFromBitmap(Buffer.concat(rows.map(fit)), { width: w, height: h }).toPNG();
}
const cropRows = (p, from, to) => ({ data: p.data.subarray(from * p.w * 4, to * p.w * 4), w: p.w, h: to - from });

// One capture with the viewport made tall enough for the whole list.
async function captureTall(v, kind, g) {
  const extra = g.scroll ? g.scroll.scrollH - g.scroll.clientH : 0;
  const height = Math.min(MAX_HEIGHT, Math.ceil(g.vh + extra + 40));
  if (g.vh + extra + 40 > MAX_HEIGHT) return null; // too long for one image: stitch what fits
  if (way === "paint" && v.webContents.isOffscreen()) return null; // a frame is as tall as the view, never taller: stitch
  const dbg = v.webContents.debugger;
  let attached = false;
  try {
    if (dbg.isAttached()) return null; // dev tools are open on the view: leave it alone
    dbg.attach("1.3");
    attached = true;
    await Promise.race([
      // the override is in the view's pixels: the page's own, times the zoom
      dbg.sendCommand("Emulation.setDeviceMetricsOverride", { width: Math.round(g.vw * zoomOf(v)), height: Math.round(height * zoomOf(v)), deviceScaleFactor: 0, mobile: false }),
      wait(4000).then(() => { throw new Error("no answer"); }),
    ]);
    let g2 = null;
    for (let i = 0; i < 6; i++) { // the page lays out again, and long lists can load more rows
      await wait(450);
      g2 = await run(v, GEOM_SCRIPT(kind));
      if (g2 && (!g2.scroll || g2.scroll.scrollH - g2.scroll.clientH <= 2)) break;
    }
    if (!g2 || (g2.scroll && g2.scroll.scrollH - g2.scroll.clientH > 2)) return null;
    await wait(250);
    const rect = clip(kind === "page" ? { x: 0, y: 0, w: g2.vw, h: g2.scroll.scrollH } : g2.rect, g2.vw, g2.vh);
    const img = rect && await grab(v, rect);
    return img ? img.toPNG() : null;
  } catch { return null; }
  finally {
    if (attached) {
      try { await Promise.race([dbg.sendCommand("Emulation.clearDeviceMetricsOverride"), wait(3000)]); } catch { /* view gone */ }
      try { dbg.detach(); } catch { /* already detached */ }
      await wait(300);
    }
  }
}

// Scroll the list a screenful at a time and stitch the slices.
async function captureStitched(v, kind, g) {
  const s = g.scroll;
  // slices span the panel's full width, so its title strip stacks on top of them
  const area = clip(g.win ? { x: s.x, y: s.y, w: s.w, h: s.h } : { x: g.rect.x, y: s.y, w: g.rect.w, h: s.h }, g.vw, g.vh);
  if (!area) return null;
  const slices = [];
  if (!g.win) { // what sits above the list (the panel's title), once
    const head = clip({ x: g.rect.x, y: g.rect.y, w: g.rect.w, h: s.y - g.rect.y }, g.vw, g.vh);
    const img = head && head.height > 4 && head.width === area.width ? await grab(v, head) : null;
    if (img) slices.push(pixels(img));
  }
  const step = area.height;
  const total = Math.min(s.scrollH, MAX_HEIGHT);
  for (let y = 0, n = 0; y < total && n < 60; y += step, n++) {
    const at = await run(v, SCROLL_SCRIPT(y, g.win));
    if (at == null || at < 0) break;
    await wait(380);
    const img = await grab(v, area);
    if (!img) break;
    const p = pixels(img);
    // the last screenful can't scroll a whole step: drop the rows already captured
    // (picture pixels per page pixel: the screen's scale and the page's zoom, both in p.w / area.width)
    const overlap = Math.max(0, Math.min(p.h - 1, Math.round((y - at) * p.w / area.width)));
    slices.push(overlap ? cropRows(p, overlap, p.h) : p);
    if (at + step >= s.scrollH - 1) break;
  }
  await run(v, SCROLL_SCRIPT(0, g.win));
  return slices.length ? stack(slices) : null;
}

// A picture that is almost all white: nothing was drawn where the list should be.
function mostlyBlank(png) {
  try {
    const p = pixels(nativeImage.createFromBuffer(png));
    const step = Math.max(1, Math.floor(Math.sqrt((p.w * p.h) / 40000)));
    let seen = 0, ink = 0;
    for (let y = 0; y < p.h; y += step) for (let x = 0; x < p.w; x += step) {
      const i = (y * p.w + x) * 4;
      seen++;
      if (p.data[i] < 235 || p.data[i + 1] < 235 || p.data[i + 2] < 235) ink++;
    }
    return seen > 0 && ink / seen < 0.015;
  } catch { return false; }
}
// What the page says about the thing being photographed (kept with a blank picture, for fixing the reader).
const DIAG_SCRIPT = `(() => {
  const el = document.querySelector("[data-wlb-panel]") || document.querySelector('[role="dialog"]');
  const chain = [];
  for (let e = el; e && e !== document.documentElement && chain.length < 8; e = e.parentElement) {
    const c = getComputedStyle(e), r = e.getBoundingClientRect();
    chain.push({ tag: e.tagName, role: e.getAttribute("role"), testid: e.getAttribute("data-testid"), opacity: c.opacity, visibility: c.visibility, display: c.display, transform: c.transform, position: c.position, bg: c.backgroundColor, rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] });
  }
  return { found: !!el, text: el ? (el.innerText || "").replace(/\\s+/g, " ").slice(0, 300) : null, chain,
    animations: document.getAnimations ? document.getAnimations().length : null, visibility: document.visibilityState, focus: document.hasFocus(),
    dpr: window.devicePixelRatio, vw: window.innerWidth, vh: window.innerHeight, scrollY: window.scrollY, url: location.href };
})()`;
// Bring every running animation to its end (a panel sliding or fading in that never got its frames).
const SETTLE_SCRIPT = `(() => {
  if (!document.getElementById("wlb-noanim")) { const s = document.createElement("style"); s.id = "wlb-noanim"; s.textContent = "*,*::before,*::after{transition:none!important;animation-duration:0s!important;animation-delay:0s!important}"; document.head.appendChild(s); }
  for (const a of document.getAnimations ? document.getAnimations() : []) { try { a.finish(); } catch (e) {} }
  return true;
})()`;

// → { png: Buffer, kind, how } or null. A blank picture is retried with the
// page's animations finished, then with the other way of taking it; if it is
// still blank it comes back marked { blank, debug, fullPng } so the caller can
// keep the evidence.
// A sellers panel is as tall as the window, so a short list leaves a long white
// tail under the last seller: cut the picture a little below the last thing drawn.
function trimTail(png) {
  try {
    const img = nativeImage.createFromBuffer(png);
    const p = pixels(img);
    const step = Math.max(1, Math.floor(p.w / 160));
    let last = -1;
    for (let y = p.h - 1; y >= 0 && last < 0; y--) {
      for (let x = 0; x < p.w; x += step) { const i = (y * p.w + x) * 4; if (p.data[i] < 235 || p.data[i + 1] < 235 || p.data[i + 2] < 235) { last = y; break; } }
    }
    const keep = Math.min(p.h, last + Math.round(28 * p.ratio));
    if (last < 0 || p.h - keep < 40 * p.ratio) return png; // nothing worth cutting
    return nativeImage.createFromBitmap(p.data.subarray(0, p.w * keep * 4), { width: p.w, height: keep }).toPNG();
  } catch { return png; }
}
async function captureShot(v, kind) {
  const got = await captureChecked(v, kind);
  return got && !got.blank && got.kind === "panel" ? { ...got, png: trimTail(got.png) } : got;
}
async function captureChecked(v, kind) {
  const first = await captureOnce(v, kind);
  if (!first || !mostlyBlank(first.png)) return first;
  const diag = await run(v, DIAG_SCRIPT);
  await run(v, SETTLE_SCRIPT);
  await wait(600);
  const second = await captureOnce(v, kind);
  if (second && !mostlyBlank(second.png)) return { ...second, how: second.how + "+settled" };
  const tried = [way];
  for (const other of WAYS.filter((w) => w !== FIRST_WAY)) {
    let next = null;
    way = other;
    try { next = await captureOnce(v, kind); } finally { way = FIRST_WAY; }
    tried.push(other);
    if (next && !mostlyBlank(next.png)) return { ...next, how: `${next.how}+${other}` };
  }
  let fullPng = null;
  try { const img = await within(v.webContents.capturePage(), 15000); if (img && !img.isEmpty()) fullPng = img.toPNG(); } catch { /* view gone */ }
  return { ...(second || first), blank: true, fullPng,
    debug: { platform: process.platform, way: FIRST_WAY, tried, offscreen: (() => { try { return v.webContents.isOffscreen(); } catch { return null; } })(), kind, how: (second || first).how, before: diag, after: await run(v, DIAG_SCRIPT), geometry: await run(v, GEOM_SCRIPT(kind)) } };
}
async function captureOnce(v, kind) {
  try {
    if (!v || v.webContents.isDestroyed()) return null;
    // The page must be still before it is measured. Walmart scrolls smoothly,
    // so a jump to the top is still moving a moment later, and a rectangle
    // measured mid-scroll lands on whatever is there once it stops (the site
    // header, in the first live screenshots). Jump instantly, then wait until
    // the scroll position stops changing.
    // Inner scrolling counts too: looking for the sellers link scrolls the
    // listing's right-hand column inside itself.
    if (kind !== "panel") await run(v, `(() => { for (const e of document.querySelectorAll("*")) if (e.scrollTop > 0) e.scrollTo({ top: 0, behavior: "instant" }); window.scrollTo({ top: 0, left: 0, behavior: "instant" }); })()`);
    for (let i = 0, last = -1; i < 12; i++) {
      await wait(200);
      const y = await run(v, "window.scrollY");
      if (y === last) break;
      last = y;
    }
    await wait(350); // sticky parts finish sliding back into place
    const g = await run(v, GEOM_SCRIPT(kind));
    if (!g) return null;
    // a "page" this long is a whole listing, not a seller list: not worth a picture
    if (kind === "page" && g.scroll.scrollH > g.vh * 5) return null;
    const extra = g.scroll ? g.scroll.scrollH - g.scroll.clientH : 0;
    if (extra <= 2 && (kind === "page" || g.rect.y + g.rect.h <= g.vh + 2)) {
      const img = await grab(v, clip(g.rect, g.vw, g.vh));
      return img ? { png: img.toPNG(), kind, how: "single" } : null;
    }
    if (!g.scroll) { // a tall buy box: make the viewport tall enough for it
      g.scroll = { x: 0, y: 0, w: g.vw, h: g.vh, scrollH: Math.ceil(g.rect.y + g.rect.h), clientH: g.vh };
      const tall = await captureTall(v, kind, g);
      if (tall) return { png: tall, kind, how: "tall" };
      const img = await grab(v, clip(g.rect, g.vw, g.vh));
      return img ? { png: img.toPNG(), kind, how: "single" } : null;
    }
    const tall = await captureTall(v, kind, g);
    if (tall) return { png: tall, kind, how: "tall" };
    const g3 = (await run(v, GEOM_SCRIPT(kind))) || g; // sizes are back to normal after the override
    const png = g3.scroll ? await captureStitched(v, kind, g3) : null;
    return png ? { png, kind, how: "stitched" } : null;
  } catch (e) {
    console.error("Screenshot failed:", e);
    return null;
  }
}

module.exports = { captureShot, captureStitched, GEOM_SCRIPT, trimTail };
