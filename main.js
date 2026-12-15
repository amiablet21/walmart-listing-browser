// Walmart Listing Browser — Electron main process.
// Keeps a local list of { sku, itemId } rows and loads the live walmart.com
// listing for the selected row into a docked browser pane on the right.
const { nativeImage, app, BrowserWindow, WebContentsView, ipcMain, shell, dialog, Menu, clipboard, session, safeStorage, nativeTheme, Notification } = require("electron");
const path = require("path");
const fs = require("fs");
const { buildRepricerBuffer, DEFAULT_STRATEGY } = require("./repricer");
const { buildIncentiveBuffer } = require("./incentive");
const { WalmartClient } = require("./walmartApi");
const { LinnworksClient } = require("./linnworks");
const { captureShot } = require("./shots");
const { STORE_SCRIPT, SELLER_LINKS_SCRIPT } = require("./storeScript");
const { autoUpdater } = require("electron-updater");

// ---- tiny JSON store (userData/items.json) --------------------------------
let dataFile = null;
let uiFile = null; // userData/ui.json — small UI prefs (pane zoom)
function loadUi() {
  try { return JSON.parse(fs.readFileSync(uiFile, "utf8")) || {}; } catch { return {}; }
}
function saveUi(patch) {
  try { fs.writeFileSync(uiFile, JSON.stringify({ ...loadUi(), ...patch })); } catch { /* best effort */ }
}
function loadItems() {
  try {
    return JSON.parse(fs.readFileSync(dataFile, "utf8")).items || [];
  } catch {
    return [];
  }
}
function saveItems(items) {
  try {
    fs.writeFileSync(dataFile, JSON.stringify({ items }, null, 2));
  } catch (e) {
    console.error("Failed to save items:", e);
  }
  return items;
}

// ---- spreadsheet import (.xlsx / .csv / .tsv) ------------------------------
// Reads SKU, Item ID, Before Price, During Incentive from columns A-D, plus
// per-row commission rates from any header-labeled "…Commission…" columns.
// Only SKU is required; everything else may be blank.
const parseNumMain = (s) => Number(String(s ?? "").replace(/[$,()%\s]/g, "")) || 0;

function splitCsvLine(line) {
  const out = [];
  let cur = "", q = false;
  for (let k = 0; k < line.length; k++) {
    const c = line[k];
    if (q) {
      if (c === '"') { if (line[k + 1] === '"') { cur += '"'; k++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

function normalizeRows(rows) {
  // Per-row commission columns are located by header label (any column whose
  // header mentions "commission") rather than by position, so older sheets
  // with $ Change / % Change in columns E-F can't be misread. Without labeled
  // columns every row gets the defaults.
  const REG_DEFAULT = 6, INC_DEFAULT = 2;
  let regIdx = -1, incIdx = -1, stockIdx = -1;
  const header = rows.find((p) => /^sku$/i.test(String(p?.[0] ?? "").trim()));
  if (header) {
    const labels = header.map((s) => String(s ?? "").toLowerCase());
    regIdx = labels.findIndex((l) => l.includes("commission") && l.includes("regular"));
    incIdx = labels.findIndex((l) =>
      l.includes("commission") && (l.includes("incentive") || l.includes("during")));
    if (incIdx === -1) incIdx = labels.findIndex((l, k) => l.includes("commission") && k !== regIdx);
    // a stock/quantity column (any position) fills the sheet's Stock column
    stockIdx = labels.findIndex((l) => /\bstock\b|\bqty\b|\bquantity\b|\bavailable\b/.test(l));
  }
  const commission = (parts, idx, dflt) => {
    const s = String(idx >= 0 ? parts[idx] ?? "" : "").trim();
    if (!s) return dflt;
    const n = parseNumMain(s);
    return n >= 0 && n <= 100 ? n : dflt;
  };
  const out = [];
  for (const parts of rows) {
    if (!parts?.length) continue;
    if (/^sku$/i.test(String(parts[0] ?? "").trim())) continue;    // header row
    const [sku, itemId, before, during] = parts;
    if (!String(sku ?? "").trim()) continue;                        // SKU is the only required column
    const row = {
      sku: String(sku ?? "").trim(),
      itemId: String(itemId ?? "").trim(),
      before: parseNumMain(before),
      during: parseNumMain(during),
      regCom: commission(parts, regIdx, REG_DEFAULT),
      incCom: commission(parts, incIdx, INC_DEFAULT),
    };
    if (stockIdx >= 0 && String(parts[stockIdx] ?? "").trim() !== "") {
      row.stock = parseNumMain(parts[stockIdx]);
    }
    out.push(row);
  }
  return out;
}

function delimitedRows(text) {
  const rows = [];
  for (const line of String(text).replace(/^\uFEFF/, "").replace(/\r/g, "").split("\n")) {
    if (!line.trim()) continue;
    rows.push((line.includes("\t") ? line.split("\t") : splitCsvLine(line)).map((s) => s.trim()));
  }
  return rows;
}

// A cost sheet (DWS Stock's "channel SKUs" export): found by its header names, in any column.
// "Channel SKU" is the SKU as Walmart has it. With anySku, a plain "SKU" column will do as well
// (only when costs were asked for: the app's own price sheet has SKU and Cost columns too).
// → [{ sku, cost }] (cost null where the sheet has none), or null when it is not a cost sheet.
function costRows(rows, anySku = false) {
  const labelsOf = (r) => (r || []).map((c) => String(c ?? "").trim().toLowerCase());
  const at = rows.findIndex((r) => { const l = labelsOf(r); return l.includes("cost") && (l.includes("channel sku") || (anySku && l.includes("sku"))); });
  if (at < 0) return null;
  const labels = labelsOf(rows[at]);
  const si = labels.includes("channel sku") ? labels.indexOf("channel sku") : labels.indexOf("sku");
  const ci = labels.indexOf("cost");
  const out = [];
  for (const r of rows.slice(at + 1)) {
    const sku = String(r?.[si] ?? "").trim();
    if (!sku) continue;
    const n = parseNumMain(r?.[ci]);
    out.push({ sku, cost: n > 0 ? Math.round(n * 100) / 100 : null });
  }
  return out;
}

function cellText(cell) {
  const v = cell?.value;
  if (v == null) return "";
  if (typeof v === "object") {
    if (v.result != null) return String(v.result);              // formula cell → its value
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join("");
    if (v.text != null) return String(v.text);
    return "";
  }
  return String(v);
}

async function xlsxRows(file, cols = 12) {
  const ExcelJS = require("exceljs");
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets[0];
  if (!ws) throw new Error("No worksheet found in the file.");
  const rows = [];
  ws.eachRow((row) => rows.push(Array.from({ length: cols }, (_, c) => cellText(row.getCell(c + 1)))));
  return rows;
}
const fileRows = async (file, cols) => (file.toLowerCase().endsWith(".xlsx") ? xlsxRows(file, cols) : delimitedRows(fs.readFileSync(file, "utf8")));

async function importSheet() {
  const res = await dialog.showOpenDialog(win, {
    title: "Import spreadsheet",
    filters: [
      { name: "All spreadsheets", extensions: ["xlsx", "csv", "tsv", "txt"] },
      { name: "CSV (.csv)", extensions: ["csv"] },
      { name: "Excel (.xlsx)", extensions: ["xlsx"] },
      { name: "All files", extensions: ["*"] },
    ],
    properties: ["openFile"],
  });
  if (res.canceled || !res.filePaths[0]) return { canceled: true };
  const file = res.filePaths[0];
  try {
    const raw = await fileRows(file);
    // a cost sheet picked here fills in costs; it is never read as a price list
    const costs = costRows(raw);
    if (costs) return { costs, file };
    return { rows: normalizeRows(raw), file };
  } catch (e) {
    return { error: e.message || String(e) };
  }
}

// ---- cost import (.xlsx / .csv) -----------------------------------------------
// Tools › Import costs: the same kind of file, asked for on its own.
async function importCosts() {
  const res = await dialog.showOpenDialog(win, {
    title: "Import costs",
    filters: [
      { name: "Spreadsheets", extensions: ["xlsx", "csv", "tsv", "txt"] },
      { name: "All files", extensions: ["*"] },
    ],
    properties: ["openFile"],
  });
  if (res.canceled || !res.filePaths[0]) return { canceled: true };
  const file = res.filePaths[0];
  try {
    const costs = costRows(await fileRows(file, 40), true);
    if (!costs) return { error: "This file has no Channel SKU column and Cost column. In DWS Stock, export the Walmart channel SKUs with Cost on." };
    return { costs, file };
  } catch (e) {
    return { error: e.message || String(e) };
  }
}

// ---- import template (.xlsx) ------------------------------------------------
// A blank sheet laid out exactly the way importSheet() expects it, with one
// example row so the columns are self-explanatory. Saved wherever the user
// picks; they fill it in (Excel / Google Sheets) and import it back.
const TEMPLATE_HEAD = [
  "SKU", "Item ID", "Before Price", "During Incentive", "Regular Commission", "During Incentive Commission",
];
async function saveImportTemplate() {
  const res = await dialog.showSaveDialog(win, {
    title: "Save import template",
    defaultPath: "import-template.xlsx",
    filters: [{ name: "Excel", extensions: ["xlsx"] }],
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  try {
    const ExcelJS = require("exceljs");
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Import");
    ws.addRow(TEMPLATE_HEAD);
    ws.getRow(1).font = { bold: true };
    ws.addRow(["EXAMPLE-SKU-001", "123456789", 19.99, 17.99, 6, 2]);
    ws.addRow(["EXAMPLE-SKU-002", "", "", "", "", ""]); // only SKU is required
    ws.getRow(2).font = ws.getRow(3).font = { italic: true, color: { argb: "FF888888" } };
    ws.getCell("A2").note = "Example rows — delete them before importing.";
    [26, 15, 14, 16, 18, 26].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    ws.views = [{ state: "frozen", ySplit: 1 }];
    await wb.xlsx.writeFile(res.filePath);
    return { saved: true, path: res.filePath };
  } catch (e) {
    return { error: e.message || String(e) };
  }
}

// ---- Linnworks mapping import (Market tab) ---------------------------------
// Reads a Linnworks SKU export and returns { inv, channel } pairs for Walmart:
// the "Mappings" sheet (Inventory SKU / Channel / Channel SKU), or, failing
// that, a sheet with a "Walmart SKU" column holding " | "-separated channel
// SKUs. Headers are matched by name, so the sheet order and extra columns
// don't matter. CSV works the same way (one sheet).
function linnworksPairsFromRows(rows) {
  const header = rows.find((r) => r.some((c) => /sku/i.test(String(c ?? ""))));
  if (!header) return [];
  const labels = header.map((h) => String(h ?? "").trim().toLowerCase());
  const find = (...tests) => labels.findIndex((l) => tests.some((t) => t.test(l)));
  const iChan = find(/^channel sku$/, /channel\s*sku/);
  const iInv = find(/^inventory sku$/, /inventory\s*sku/, /^sku$/);
  const iChannel = find(/^channel$/);
  const out = [];
  const start = rows.indexOf(header) + 1;
  if (iChan >= 0 && iInv >= 0) {
    for (const r of rows.slice(start)) {
      if (iChannel >= 0 && !/walmart/i.test(String(r[iChannel] ?? ""))) continue;
      const inv = String(r[iInv] ?? "").trim(), channel = String(r[iChan] ?? "").trim();
      if (inv && channel) out.push({ inv, channel });
    }
    return out;
  }
  const iWal = find(/^walmart sku$/, /walmart\s*sku/);
  if (iWal >= 0 && iInv >= 0) {
    for (const r of rows.slice(start)) {
      const inv = String(r[iInv] ?? "").trim();
      for (const channel of String(r[iWal] ?? "").split("|").map((x) => x.trim()).filter(Boolean)) {
        if (inv) out.push({ inv, channel });
      }
    }
  }
  return out;
}
async function importLinnworks() {
  const res = await dialog.showOpenDialog(win, {
    title: "Import the Linnworks SKU export",
    filters: [
      { name: "Spreadsheets", extensions: ["xlsx", "csv", "tsv", "txt"] },
      { name: "All files", extensions: ["*"] },
    ],
    properties: ["openFile"],
  });
  if (res.canceled || !res.filePaths[0]) return { canceled: true };
  const file = res.filePaths[0];
  try {
    let pairs = [];
    if (file.toLowerCase().endsWith(".xlsx")) {
      const ExcelJS = require("exceljs");
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.readFile(file);
      // prefer a sheet named like "Mappings"; otherwise the first sheet that yields pairs
      const sheets = [...wb.worksheets].sort((a, b) => /mapping/i.test(b.name) - /mapping/i.test(a.name));
      for (const ws of sheets) {
        const rows = [];
        ws.eachRow((row) => {
          const vals = [];
          for (let c = 1; c <= Math.min(ws.columnCount || 30, 40); c++) vals.push(cellText(row.getCell(c)));
          rows.push(vals);
        });
        pairs = linnworksPairsFromRows(rows);
        if (pairs.length) break;
      }
    } else {
      const text = fs.readFileSync(file, "utf8").replace(/\r/g, "");
      const rows = text.split("\n").filter((l) => l.trim()).map((line) => line.includes("\t") ? line.split("\t") : splitCsvLine(line));
      pairs = linnworksPairsFromRows(rows);
    }
    if (!pairs.length) return { error: "No Walmart mappings found. The file needs an Inventory SKU column and a Channel SKU column (the Linnworks export's Mappings sheet), or a Walmart SKU column." };
    return { pairs, file: path.basename(file) };
  } catch (e) {
    return { error: e.message || String(e) };
  }
}

// ---- spreadsheet export (.xlsx / .csv) -------------------------------------
async function exportSheet(payload) {
  const head = Array.isArray(payload?.head) ? payload.head : [];
  const rows = Array.isArray(payload?.rows) ? payload.rows : [];
  const widths = Array.isArray(payload?.widths) ? payload.widths : null;
  const name = typeof payload?.name === "string" && payload.name ? payload.name : "incentive-list";
  const csvFirst = payload?.ext === "csv";
  const stamp = new Date().toISOString().slice(0, 10);
  const filters = [{ name: "Excel", extensions: ["xlsx"] }, { name: "CSV", extensions: ["csv"] }];
  const res = await dialog.showSaveDialog(win, {
    title: "Export spreadsheet",
    defaultPath: `${name}-${stamp}.${csvFirst ? "csv" : "xlsx"}`,
    filters: csvFirst ? filters.reverse() : filters,
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  const file = res.filePath;
  // cells are plain values or {f: "D2-C2", v: computed} formula cells
  const isFx = (c) => c && typeof c === "object" && typeof c.f === "string";
  const LOCKED = ["EBUSY", "EPERM", "EACCES"];
  try {
    let write;
    if (file.toLowerCase().endsWith(".csv")) {
      const esc = (v) => {
        const s = String(v ?? "");
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      };
      // "=formula" strings — Excel and Google Sheets evaluate them on open
      const cellStr = (c) => (isFx(c) ? "=" + c.f : c);
      const lines = [head.map(esc).join(",")];
      for (const r of rows) lines.push(r.map((c) => esc(cellStr(c))).join(","));
      const content = lines.join("\r\n");
      write = async (target) => fs.writeFileSync(target, content, "utf8");
    } else {
      const ExcelJS = require("exceljs");
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet("Incentive");
      ws.addRow(head);
      ws.getRow(1).font = { bold: true };
      for (const r of rows) {
        ws.addRow(r.map((c) => (isFx(c)
          ? { formula: c.f, result: typeof c.v === "number" ? c.v : undefined }
          : c)));
      }
      head.forEach((_, i) => { ws.getColumn(i + 1).width = widths?.[i] ?? (i === 0 ? 26 : 15); });
      write = (target) => wb.xlsx.writeFile(target);
    }
    try {
      await write(file);
      return { saved: true, path: file };
    } catch (e) {
      // target open in Excel? save under "name (2).ext" instead of failing
      if (!LOCKED.includes(e.code)) throw e;
      const ext = path.extname(file);
      const base = file.slice(0, file.length - ext.length);
      let alt = null;
      for (let n = 2; n <= 50; n++) {
        const cand = `${base} (${n})${ext}`;
        if (!fs.existsSync(cand)) { alt = cand; break; }
      }
      if (!alt) throw e;
      await write(alt);
      return {
        saved: true,
        path: alt,
        note: `"${path.basename(file)}" is open in another program (likely Excel), so the export was saved as "${path.basename(alt)}". Close the old file to overwrite it next time.`,
      };
    }
  } catch (e) {
    if (LOCKED.includes(e.code)) {
      return { error: "The file is open in another program (probably Excel). Close it there and export again." };
    }
    return { error: e.message || String(e) };
  }
}

// ---- repricer bulk-upload export -------------------------------------------
// Builds Walmart's Repricer Bulk Upload file for every SKU, each assigned the
// chosen strategy (defaults to IMRAN BUY BOX), and saves it via a dialog.
async function exportRepricer(payload) {
  const rows = Array.isArray(payload?.rows) ? payload.rows : [];
  const strategy = payload?.strategy || DEFAULT_STRATEGY;
  const stamp = new Date().toISOString().slice(0, 10);
  const res = await dialog.showSaveDialog(win, {
    title: "Export repricer bulk upload",
    defaultPath: `repricer-bulk-upload-${stamp}.xlsx`,
    filters: [{ name: "Excel", extensions: ["xlsx"] }],
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  const file = res.filePath;
  const LOCKED = ["EBUSY", "EPERM", "EACCES"];
  try {
    const buf = await buildRepricerBuffer(rows, strategy);
    const write = (target) => fs.writeFileSync(target, Buffer.from(buf));
    try {
      write(file);
      return { saved: true, path: file };
    } catch (e) {
      // target open in Excel? save under "name (2).xlsx" instead of failing
      if (!LOCKED.includes(e.code)) throw e;
      const ext = path.extname(file);
      const base = file.slice(0, file.length - ext.length);
      let alt = null;
      for (let n = 2; n <= 50; n++) {
        const cand = `${base} (${n})${ext}`;
        if (!fs.existsSync(cand)) { alt = cand; break; }
      }
      if (!alt) throw e;
      write(alt);
      return {
        saved: true,
        path: alt,
        note: `"${path.basename(file)}" is open in another program (likely Excel), so the export was saved as "${path.basename(alt)}". Close the old file to overwrite it next time.`,
      };
    }
  } catch (e) {
    if (LOCKED.includes(e.code)) {
      return { error: "The file is open in another program (probably Excel). Close it there and export again." };
    }
    return { error: e.message || String(e) };
  }
}

// ---- Account Manager incentive export ---------------------------------------
// Fills the Account Manager's "Item & Partner Level Comm Break" template with
// one row per Item ID, saves it via a dialog, then reveals the file in
// Finder / Explorer so it can be dragged straight into an email.
async function exportIncentive(payload) {
  const rows = Array.isArray(payload?.rows) ? payload.rows : [];
  const opts = payload?.opts && typeof payload.opts === "object" ? payload.opts : {};
  const stamp = new Date().toISOString().slice(0, 10);
  const res = await dialog.showSaveDialog(win, {
    title: "Export for Account Manager",
    defaultPath: `Item & Partner Level Comm Break ${stamp}.xlsx`,
    filters: [{ name: "Excel", extensions: ["xlsx"] }],
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  const file = res.filePath;
  const LOCKED = ["EBUSY", "EPERM", "EACCES"];
  try {
    const buf = await buildIncentiveBuffer(rows, opts);
    const write = (target) => fs.writeFileSync(target, buf);
    let saved = file, note;
    try {
      write(file);
    } catch (e) {
      // target open in Excel? save under "name (2).xlsx" instead of failing
      if (!LOCKED.includes(e.code)) throw e;
      const ext = path.extname(file);
      const base = file.slice(0, file.length - ext.length);
      let alt = null;
      for (let n = 2; n <= 50; n++) {
        const cand = `${base} (${n})${ext}`;
        if (!fs.existsSync(cand)) { alt = cand; break; }
      }
      if (!alt) throw e;
      write(alt);
      saved = alt;
      note = `"${path.basename(file)}" is open in another program (likely Excel), so the export was saved as "${path.basename(alt)}". Close the old file to overwrite it next time.`;
    }
    shell.showItemInFolder(saved);
    return { saved: true, path: saved, note };
  } catch (e) {
    if (LOCKED.includes(e.code)) {
      return { error: "The file is open in another program (probably Excel). Close it there and export again." };
    }
    return { error: e.message || String(e) };
  }
}

// ---- right-click menu (copy/paste in fields, copy links) ------------------
function attachContextMenu(contents) {
  contents.on("context-menu", (_e, params) => {
    const template = [];
    if (params.isEditable) {
      template.push(
        { role: "cut", enabled: params.editFlags.canCut },
        { role: "copy", enabled: params.editFlags.canCopy },
        { role: "paste", enabled: params.editFlags.canPaste },
        { type: "separator" },
        { role: "selectAll" },
      );
    } else if (params.selectionText.trim()) {
      template.push({ role: "copy" });
    }
    if (params.linkURL) {
      template.push(
        ...(template.length ? [{ type: "separator" }] : []),
        { label: "Copy link address", click: () => clipboard.writeText(params.linkURL) },
      );
    }
    if (template.length) Menu.buildFromTemplate(template).popup();
  });
}

let win = null;

// ---- the window's frame ----------------------------------------------------------------------
// On Windows and macOS the window has no title bar of its own: the white bar the system draws
// clashed with the app (most of all in the dark view). The page draws a slim strip in its
// place (#wbTop: it is what the window is dragged by) and the system's window buttons sit over
// it — on Windows in the strip's own colours, on macOS as the three lights at its left.
// WLB_NATIVE_FRAME=1 brings the system's bar back; WLB_OWN_FRAME=1 tries this on Linux too.
const OWN_FRAME = process.env.WLB_NATIVE_FRAME !== "1" && (process.platform === "win32" || process.platform === "darwin" || process.env.WLB_OWN_FRAME === "1");
const FRAME_H = 32; // the strip's height at 100% zoom, as in workbench.css (--wb-top)
const FRAME_COLORS = { light: { color: "#E4E7EE", symbolColor: "#1A1E2A" }, dark: { color: "#111317", symbolColor: "#A3A9B8" } };
let frameDark = false;
// Called when the view turns light or dark, and when the window's zoom may have changed: the
// strip is drawn by the page, so it grows and shrinks with the zoom, and the buttons follow.
function applyFrame() {
  if (!win || win.isDestroyed()) return;
  try { nativeTheme.themeSource = frameDark ? "dark" : "light"; } catch { /* keep the system's */ }
  if (!OWN_FRAME) return;
  let z = 1;
  try { z = win.webContents.getZoomFactor() || 1; } catch { /* window gone */ }
  const h = Math.max(20, Math.round(FRAME_H * z));
  try {
    if (process.platform === "darwin") win.setWindowButtonPosition({ x: 12, y: Math.max(3, Math.round((h - 14) / 2)) });
    else win.setTitleBarOverlay({ ...FRAME_COLORS[frameDark ? "dark" : "light"], height: h });
  } catch { /* not on this system */ }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1520,
    height: 880,
    minWidth: 1100,
    minHeight: 560,
    backgroundColor: "#FAF9F5",
    icon: path.join(__dirname, "build", "icon.ico"),
    autoHideMenuBar: true,
    ...(OWN_FRAME ? { titleBarStyle: "hidden", titleBarOverlay: { ...FRAME_COLORS.light, height: FRAME_H } } : {}),
    ...(OWN_FRAME && process.platform === "darwin" ? { trafficLightPosition: { x: 12, y: 9 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: OWN_FRAME ? ["--wlb-own-frame"] : [],
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  attachContextMenu(win.webContents);
  win.loadFile(path.join(__dirname, "index.html"));
}

// ---- docked live-listing panes --------------------------------------------
// Two WebContentsViews (window-grade browsers, unlike <webview> which
// walmart.com refuses to render into) positioned over the right side of the
// window; the renderer sends the region's bounds. "customer" follows the
// selected row's public listing; "seller" is a free-browsing Seller Center
// session that loads once and is never navigated by row clicks — switching
// modes only shows/hides the panes, so neither side ever reloads.
// Present as plain Chrome (no "Electron/…" token, which trips bot detection),
// but truthfully: the real platform and the real Chromium version Electron
// ships. A mismatched UA (e.g. "Windows" while running on a Mac, or a stale
// Chrome version) makes walmart.com's robot-or-human checks fire and fail.
const CHROME_UA = (() => {
  const chromeVer = `${(process.versions.chrome || "130").split(".")[0]}.0.0.0`;
  const platform =
    process.platform === "darwin" ? "Macintosh; Intel Mac OS X 10_15_7"
    : process.platform === "win32" ? "Windows NT 10.0; Win64; x64"
    : "X11; Linux x86_64";
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;
})();
const panes = { customer: null, seller: null };
let activePane = null;   // which pane the renderer currently wants shown
let customerItem = null; // itemId loaded in the customer pane
let paneZoom = 1; // 100% by default; the user's adjustment persists (ui.json)
let paneWanted = false;  // whether the renderer currently wants a pane visible
let paneLoading = false; // true only while WE are loading (not walmart's own background loads)

// The worker view only ever has to yield numbers, so its images and media
// are refused (fonts load: without them the icons in a screenshot are boxes) — most of a listing's download. The visible panes are
// untouched (the filter checks which view is asking).
const workerContentsIds = new Set();
// the hidden views that load pictures right now: one that reads a listing for a buy box check
// that saves screenshots (pictures belong in the picture). Per view: several read at once.
const workerImageIds = new Set();
const workerImages = (v, on) => { try { if (on) workerImageIds.add(v.webContents.id); else workerImageIds.delete(v.webContents.id); } catch { /* view gone */ } };
let leanHooked = false;
function hookLeanLoading() {
  if (leanHooked) return;
  leanHooked = true;
  const ses = session.fromPartition("persist:listing");
  ses.webRequest.onBeforeRequest({ urls: ["*://*/*"] }, (details, cb) => {
    const t = details.resourceType;
    cb({ cancel: workerContentsIds.has(details.webContentsId) && (t === "media" || (t === "image" && !workerImageIds.has(details.webContentsId))) });
  });
}

// A view that is never shown is given a size all the same, so the page in it lays out
// normally. It shares the zoom of the pane the user looks at (Chromium keeps one zoom per
// site, not per view), so the size follows the zoom: the page then always has 1024 × 768 of
// its own pixels, and Walmart lays a listing out the same way whatever the user's zoom.
function sizeHidden(v) {
  try { v.setBounds({ x: 0, y: 0, width: Math.round(1024 * paneZoom), height: Math.round(768 * paneZoom) }); } catch { /* view gone */ }
}

function makePane(mode) {
  hookLeanLoading();
  // The hidden worker renders offscreen: a plain hidden view counts as a
  // hidden page, so Chromium stops animation frames and lazy loading there and
  // Walmart's sellers link never appears. Offscreen, the page is "visible"
  // (and painted at a low frame rate) while nothing is ever shown.
  const background = mode === "worker";
  const v = new WebContentsView({
    webPreferences: {
      partition: "persist:listing", // one session for both panes: log in once
      contextIsolation: true,
      nodeIntegration: false,
      ...(background ? { offscreen: true, backgroundThrottling: false } : {}),
    },
  });
  if (background) v.webContents.setFrameRate(10);
  v.webContents.setUserAgent(CHROME_UA);
  v.webContents.on("dom-ready", () => {
    try { v.webContents.setZoomFactor(paneZoom); } catch { /* view gone */ }
    if (background) sizeHidden(v);
  });
  // Ctrl+scroll (or trackpad pinch) over the pane zooms it, like a browser.
  v.webContents.on("zoom-changed", (_e, dir) => {
    paneZoomBy(dir === "in" ? 1 : -1);
  });
  // Loading screen: an HTML overlay can't cover the native view, so while a
  // load WE started is in flight the view hides and the renderer shows a
  // spinner. Only our loads count — walmart.com fires loading events
  // constantly (ads, iframes) and reacting to those made the pane flicker.
  v.webContents.on("did-start-loading", () => {
    if (!paneLoading || panes[activePane] !== v) return;
    try { win?.webContents.send("listing:loading", true); } catch { /* window gone */ }
    if (paneWanted) v.setVisible(false);
  });
  v.webContents.on("did-stop-loading", () => {
    if (!paneLoading || panes[activePane] !== v) return;
    paneLoading = false;
    try { win?.webContents.send("listing:loading", false); } catch { /* window gone */ }
    if (paneWanted) v.setVisible(true);
  });
  attachContextMenu(v.webContents);
  v.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) v.webContents.loadURL(url);
    return { action: "deny" };
  });
  // When the user browses to another listing or variant inside the customer
  // pane, tell the renderer so it can jump to that row. Variant clicks are
  // SPA history pushes, hence also did-navigate-in-page.
  // Listing views (the visible customer pane and the hidden worker) read the
  // price after every navigation. Only the visible pane reports where the
  // user browsed, so the sheet can jump to that row.
  if (mode === "customer" || mode === "worker") {
    const report = (url) => {
      const m = /\/ip\/(?:[^/]+\/)?(\d{5,})(?:[/?#]|$)/.exec(url);
      if (!m || m[1] === v.__item) return;
      v.__item = m[1];
      v.__lastPrice = null;
      if (mode === "customer") {
        customerItem = m[1]; // a later row click on this item won't reload
        try { win?.webContents.send("listing:navigated", m[1]); } catch { /* window gone */ }
      }
    };
    v.webContents.on("did-navigate", (_e, url) => { report(url); scheduleReadPrice(v); });
    v.webContents.on("did-navigate-in-page", (_e, url, isMainFrame) => {
      if (isMainFrame) { report(url); scheduleReadPrice(v); }
    });
    v.webContents.on("dom-ready", () => scheduleReadPrice(v));       // data payload is already in the HTML
    v.webContents.on("did-finish-load", () => scheduleReadPrice(v));  // fallback for late-hydrating prices
  }
  win.contentView.addChildView(v);
  if (mode === "worker" || mode === "amazon") {
    workerContentsIds.add(v.webContents.id);
    sizeHidden(v); // real size: the page lays out and hydrates normally
    v.setVisible(false);
  }
  return v;
}

// ---- buy-box price from the docked listing ----------------------------------
// Runs inside walmart.com after a listing loads and pulls the current ("Now")
// price and the crossed-out "was" price: structured data first (stable across
// redesigns), then the page's Next.js payload, then the visible price element.
// The renderer offers the result as a one-click During Incentive value.
const PRICE_SCRIPT = `(() => {
  const num = (s) => { const m = String(s ?? "").replace(/,/g, "").match(/\\d+(?:\\.\\d{1,2})?/); return m ? Number(m[0]) : null; };
  const ok = (n) => typeof n === "number" && Number.isFinite(n) && n > 0;
  try {
    for (const el of document.querySelectorAll('script[type="application/ld+json"]')) {
      const j = JSON.parse(el.textContent); const arr = Array.isArray(j) ? j : [j];
      for (const o of arr) {
        if (!o || !/product/i.test(String(o["@type"]))) continue;
        const offs = Array.isArray(o.offers) ? o.offers : o.offers ? [o.offers] : [];
        for (const of_ of offs) { const p = num(of_?.price ?? of_?.lowPrice); if (ok(p)) return { price: p, was: null, src: "ld" }; }
      }
    }
  } catch {}
  try {
    const nd = JSON.parse(document.getElementById("__NEXT_DATA__")?.textContent || "null");
    const pi = nd?.props?.pageProps?.initialData?.data?.product?.priceInfo;
    const p = pi?.currentPrice?.price, w = pi?.wasPrice?.price ?? pi?.listPrice?.price;
    if (ok(p)) return { price: p, was: ok(w) ? w : null, src: "next" };
  } catch {}
  const el = document.querySelector('[itemprop="price"]') || document.querySelector('[data-testid="price-wrap"] [itemprop="price"]') || document.querySelector('span[data-seo-id="hero-price"]');
  const p = num(el?.getAttribute?.("content") || el?.textContent);
  if (ok(p)) { const w = num(document.querySelector('[data-testid="price-wrap"] .strike, [data-seo-id="strike-through-price"]')?.textContent); return { price: p, was: ok(w) ? w : null, src: "dom" }; }
  return null;
})()`;
// Who holds the buy box and how many other sellers there are. Best effort:
// the Next.js payload first, then the page text ("Sold and shipped by X",
// "Compare all N sellers" / "More seller options (N)").
const SELLERS_SCRIPT = `(() => {
  const out = { seller: null, others: null, oos: null, colSeller: null, ndSeller: null, colPrice: null };
  const soldRe = /Sold (?:and shipped |& shipped )?by\\s+([^\\n|]{2,60}?)(?:\\s*\\||\\n|$)/i;
  // What the customer sees comes first: the listing's right-hand column (price,
  // Add to cart, "Sold and shipped by"), found by walking up from the button
  // to the widest ancestor that is still one column wide. Walmart's data
  // payload can name a different seller than the page ends up showing, and the
  // page's text has "Sold by" lines outside the buy box too.
  try {
    const vw = window.innerWidth, band = Math.max(640, vw * 0.36);
    const vis = (e) => !!e && e.getClientRects().length > 0;
    const anchors = [
      document.querySelector('[data-testid="add-to-cart-section"]'),
      [...document.querySelectorAll("button")].find((b) => vis(b) && /^add to cart$/i.test((b.textContent || "").trim()) && b.getBoundingClientRect().left > vw * 0.4),
      document.querySelector('[itemprop="price"]'),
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
    if (col) {
      const t = col.innerText || "";
      const m = soldRe.exec(t); if (m) out.colSeller = m[1].trim();
      const pm = /\\$\\s?(\\d[\\d,]*\\.\\d{2})/.exec(t); if (pm) out.colPrice = Number(pm[1].replace(/,/g, ""));
    }
  } catch {}
  try {
    const nd = JSON.parse(document.getElementById("__NEXT_DATA__")?.textContent || "null");
    const pr = nd?.props?.pageProps?.initialData?.data?.product;
    if (pr?.sellerName) out.ndSeller = String(pr.sellerName).trim();
    if (pr?.availabilityStatus) out.oos = !/^IN_STOCK$/i.test(String(pr.availabilityStatus));
    if (Number.isInteger(pr?.additionalOfferCount)) out.others = pr.additionalOfferCount;
  } catch {}
  out.seller = out.colSeller || out.ndSeller;
  try {
    const text = document.body?.innerText || "";
    if (!out.seller) { const m = soldRe.exec(text); if (m) out.seller = m[1].trim(); }
    if (out.others == null) {
      const m = /Compare all (\\d+) sellers/i.exec(text) || /More seller options \\((\\d+)\\)/i.exec(text) || /(\\d+) more sellers?/i.exec(text);
      if (m) out.others = Math.max(0, Number(m[1]) - (/Compare all/i.test(m[0]) ? 1 : 0));
    }
  } catch {}
  return out;
})()`;
// The other sellers' names and prices. Walmart's data payload sometimes has
// them; otherwise open the "Compare all sellers" panel once and read it. On
// Walmart's all-sellers page (/product/<id>/sellers) the whole page is the
// list, so it is read as is.
// Returns { list: [{ seller, price }], why } — `why` says what stopped the
// read when the list is empty (no sellers link on the page, the link leads to
// another page, the panel never opened, or its text had no price/seller pairs)
// so the caller can try the all-sellers page and the Market tab can say why.
const OFFERS_SCRIPT = `(async () => {
  const num = (s) => { const m = String(s ?? "").replace(/,/g, "").match(/\\d+(?:\\.\\d{1,2})?/); return m ? Number(m[0]) : null; };
  const ok = (n) => typeof n === "number" && Number.isFinite(n) && n > 0;
  const found = [];
  // one entry per seller and price (a read that knows the shipping wins), cheapest total first
  const dedupe = (arr) => { const by = new Map(); for (const o of arr) { const k = o.seller.toLowerCase() + "|" + o.price; const p = by.get(k); if (!p) by.set(k, { ...o }); else { if (o.wfs) p.wfs = true; if (!p.condition && o.condition) p.condition = o.condition; if (p.shipping == null && o.shipping != null) p.shipping = o.shipping; if (!p.shipNote && o.shipNote) p.shipNote = o.shipNote; } } return [...by.values()].sort((a, b) => (a.price + (a.shipping || 0)) - (b.price + (b.shipping || 0))).slice(0, 40); };
  // shipping cost inside one offer of Walmart's data payload (0 = free, null = not stated)
  const shipOf = (e) => { let hit = null; const look = (o, d) => { if (hit != null || !o || typeof o !== "object" || d > 3) return; for (const k in o) { const v = o[k]; if (/^(ship(ping)?(Price|Cost|Charge|Fee)|deliveryPrice)$/i.test(k)) { const n = v && typeof v === "object" ? num(v.price ?? v.amount ?? v.priceString) : num(v); if (n != null) { hit = n; return; } } else if (/^(freeShipping|isFreeShipping)$/i.test(k) && v === true) { hit = 0; return; } else if (v && typeof v === "object" && !Array.isArray(v)) look(v, d + 1); } }; look(e, 0); return hit; };
  try {
    const nd = JSON.parse(document.getElementById("__NEXT_DATA__")?.textContent || "null");
    const seen = new Set();
    const nameOf = (e) => (e && typeof e === "object" && !Array.isArray(e)
      ? e.sellerName || e.sellerDisplayName || e.sellerInfo?.sellerDisplayName || e.sellerInfo?.sellerName || e.seller?.displayName || e.seller?.name || null : null);
    const priceOf = (e) => num(e.priceInfo?.currentPrice?.price ?? e.currentPrice?.price ?? e.offerPrice?.price ?? e.price?.price
      ?? (typeof e.price === "object" ? null : e.price) ?? e.priceInfo?.currentPrice?.priceString);
    const walk = (o, d) => {
      if (!o || typeof o !== "object" || d > 14 || seen.has(o)) return; seen.add(o);
      if (Array.isArray(o)) {
        // an offers list: two or more entries that each name a seller
        // …of this one item: a list whose entries are different products (the
        // "similar items" row on an out-of-stock listing, each naming its seller) is not one
        const product = (e) => e.usItemId ?? e.itemId ?? e.productId ?? e.canonicalUrl ?? e.name ?? e.productName ?? null;
        const products = new Set(o.map(product).filter((x) => x != null).map(String));
        if (o.length > 1 && o.every(nameOf) && products.size <= 1) {
          for (const e of o) { const n = nameOf(e), p = priceOf(e); if (n && ok(p)) found.push({ seller: String(n).trim(), price: p, shipping: shipOf(e), shipNote: null }); }
        }
        for (const e of o) walk(e, d + 1); return;
      }
      for (const k in o) walk(o[k], d + 1);
    };
    walk(nd, 0);
  } catch {}
  // (a buy box check always opens the panel: it is what gets screenshotted, and
  // its cards state the shipping)
  if (found.length > 1 && !window.__wlbForcePanel) return { list: dedupe(found), why: null };
  // Pair each "Sold by …" line with the nearest price line before it (or,
  // failing that, just after it) — the panel's cards put the price first but
  // the order has changed before.
  // the seller's name can sit on the same line or, as its own link, the next
  const sellerRe = /^(?:Sold (?:and|&) shipped by|Sold by|Seller:?)\\s*(.*?)(?:\\s*\\|.*)?$/i;
  const priceRe = /^(?:current price\\s*)?(?:Now\\s*)?\\$\\s?(\\d[\\d,]*(?:\\.\\d{2})?)(?:\\s*(?:each|\\/ea))?$/i;
  // Shipping, from the lines of one seller's card: "Free shipping, arrives…",
  // "+$5.99 shipping", "Shipping: $5.99". Not stated → null, with the delivery
  // line kept as a note.
  const freeShipRe = /free\\s+(?:[\\w-]+\\s+){0,3}(?:shipping|delivery)/i;
  const paidShipRe = /\\+?\\s*\\$\\s?(\\d[\\d,]*(?:\\.\\d{2})?)\\s*(?:for\\s+)?(?:shipping|delivery)/i;
  const paidShipRe2 = /(?:shipping|delivery)(?:\\s+fee)?[:\\s]+\\+?\\s*\\$\\s?(\\d[\\d,]*(?:\\.\\d{2})?)/i;
  const shipIn = (ls) => {
    let note = null;
    for (const l of ls) {
      if (l.length > 140) continue;
      if (freeShipRe.test(l)) return { shipping: 0, shipNote: l.slice(0, 90) };
      const m = paidShipRe.exec(l) || paidShipRe2.exec(l);
      if (m) return { shipping: num(m[1]), shipNote: l.slice(0, 90) };
      if (!note && /shipping|delivery|arrives|pickup/i.test(l)) note = l.slice(0, 90);
    }
    return { shipping: null, shipNote: note };
  };
  const parse = (text) => {
    const lines = text.split(/\\n+/).map((l) => l.trim()).filter(Boolean);
    const sellerAt = lines.map((l) => sellerRe.test(l));
    const out = [];
    lines.forEach((l, i) => {
      const m = sellerRe.exec(l); if (!m) return;
      const nextLine = !m[1].trim();
      const seller = (nextLine ? lines[i + 1] || "" : m[1]).replace(/\\s*\\(.*$/, "").trim();
      if (seller.length < 2 || seller.length > 60 || priceRe.test(seller) || sellerRe.test(seller)) return;
      const after = nextLine ? i + 2 : i + 1;
      let price = null, at = -1;
      for (let j = i - 1; j >= Math.max(0, i - 14) && price == null; j--) { const pm = priceRe.exec(lines[j]); if (pm) { price = num(pm[1]); at = j; } }
      for (let j = after; j <= Math.min(lines.length - 1, after + 5) && price == null; j++) { const pm = priceRe.exec(lines[j]); if (pm) { price = num(pm[1]); at = j; } }
      if (!ok(price)) return;
      // this seller's card: from its price line to just before the next card
      const from = Math.min(at, i);
      let to = Math.min(lines.length - 1, Math.max(at, i) + 12);
      for (let j = Math.max(at, i) + 1; j <= to; j++) { if (sellerAt[j] || (at < i && priceRe.test(lines[j]))) { to = j - 1; break; } }
      // "Fulfilled by Walmart" on the card: the offer ships from Walmart's warehouse (WFS)
      const card = lines.slice(from, to + 1);
      const cm = card.map((x) => /^((?:Restored|Pre-?Owned|Used|Refurbished)(?::\\s*[A-Za-z][A-Za-z ]{1,24}?)?|Open Box)(?:\\s+More details)?$/i.exec(x)).find(Boolean);
      out.push({ seller, price, ...shipIn(card), wfs: card.some((x) => /fulfilled by walmart/i.test(x)), ...(cm ? { condition: cm[1].trim() } : {}) });
    });
    return out;
  };
  // The sellers panel: the visible dialog (or side panel) whose text names
  // sellers. A page can hold other dialogs (menus, location pickers), so the
  // first one in the page is not necessarily it. The one found is marked
  // (data-wlb-panel) so the screenshot step captures the same element.
  const panelRoot = () => {
    const all = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-testid*="seller" i][class*="panel" i], [data-testid*="allSellers" i], aside[class*="seller" i]')];
    // of the candidates, the one naming the most sellers (a candidate can be one seller's card)
    const soldRe = /Sold (?:and|&) shipped by|Sold by/gi;
    const count = (el) => ((el.innerText || "").match(soldRe) || []).length;
    let hit = null, most = 0;
    for (const el of all) { if (!el.getClientRects().length) continue; const n = count(el); if (n > most) { most = n; hit = el; } }
    // Not marked up as a dialog? Then find it by its title ("More seller
    // options") and walk up to the tall, narrow box that holds the sellers.
    if (!hit) {
      const vw = window.innerWidth, vh = window.innerHeight;
      const title = [...document.querySelectorAll('h1, h2, h3, h4, [role="heading"], span, div, p')].find((e) => e.getClientRects().length && e.children.length === 0
        && /^(More seller options|Compare all sellers|All sellers|Seller options|More conditions from other sellers|More conditions)$/i.test((e.textContent || "").trim()) && !e.closest("a, button"));
      for (let e = title; e && e !== document.body; e = e.parentElement) {
        const r = e.getBoundingClientRect();
        if (r.width > vw * 0.6) break;
        if (r.height >= vh * 0.5 && /Sold (?:and|&) shipped by|Sold by/i.test(e.innerText || "")) { hit = e; break; }
      }
    }
    // A match that is one seller's card, or the list without its title: climb to
    // the box that holds every seller, for as long as it is still a side panel's width.
    if (hit && hit.getBoundingClientRect().width <= window.innerWidth * 0.6) {
      for (let p = hit.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
        if (p.getBoundingClientRect().width > window.innerWidth * 0.6) break;
        if (count(p) >= count(hit)) hit = p;
      }
    }
    document.querySelectorAll("[data-wlb-panel]").forEach((e) => { if (e !== hit) e.removeAttribute("data-wlb-panel"); });
    if (hit) hit.setAttribute("data-wlb-panel", "1");
    return hit;
  };
  const panelText = () => { const r = panelRoot(); return r ? (r.innerText || "") : ""; };
  let why = null, panelOpen = false;
  if (/Robot or human/i.test(document.title)) return { list: [], why: "robot" };
  if (/^\\/product\\/\\d+\\/sellers/.test(location.pathname) || /[?&]sellers=true/.test(location.search)) {
    // this address can show the listing with the sellers panel open over it:
    // read the panel then (the page behind it has "Sold by" lines of its own)
    // (the panel fills in after the page: give it a few seconds to appear and settle)
    let text = "", last = null;
    for (let i = 0; i < 7; i++) {
      text = panelText();
      if (text && text === last) break;
      last = text;
      await new Promise((r) => setTimeout(r, 500));
    }
    if (text || !window.__wlbClickLink) {
      const list = dedupe(parse(text || document.body?.innerText || ""));
      return { list, why: list.length ? null : "no-match", panel: !!(text && window.__wlbKeepOpen) };
    }
  }
  try {
    // a panel already open (a retry) is read as is
    let text = panelText();
    if (!text) {
      // the link's text can carry a "from $X" line too, so allow some length
      const links = () => [...document.querySelectorAll('button, a, [role="button"]')].filter((b) => (b.textContent || "").trim().length < 120);
      const sellersBtn = () => links().find((b) => /Compare all (?:\\d+ )?sellers|More seller options|(?:See|View) all sellers|All sellers|\\d+ (?:more|other) sellers?|\\d+ sellers/i.test((b.textContent || "").trim()));
      // "More conditions from other sellers": the same item sold open box or restored
      const condBtn = () => links().find((b) => /More conditions/i.test((b.textContent || "").trim()));
      const settle = async () => { let t = "", last = ""; for (let i = 0; i < 14; i++) { await new Promise((r) => setTimeout(r, 500)); t = panelText(); if (t && t === last) break; last = t; } return t; };
      // When the listing has both links, the conditions panel is read first and
      // closed; the sellers panel is read after it and stays open for the picture.
      if (window.__wlbForcePanel && condBtn() && sellersBtn()) {
        try {
          const cb = condBtn();
          const href = cb.tagName === "A" ? cb.getAttribute("href") || "" : "";
          if (!href || href.startsWith("#") || window.__wlbClickLink) {
            cb.click();
            const ct = await settle();
            for (const o of parse(ct)) found.push({ ...o, condition: o.condition || "Other condition" });
            try { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); } catch {}
            try { (panelRoot()?.querySelector('button[aria-label*="Close" i]') || document.querySelector('[role="dialog"] button[aria-label*="Close" i]'))?.click(); } catch {}
            for (let i = 0; i < 8 && panelText(); i++) await new Promise((r) => setTimeout(r, 250));
          }
        } catch (e) { /* the sellers panel is still read */ }
      }
      const findBtn = () => sellersBtn() || condBtn();
      let btn = findBtn();
      // Walmart renders the sellers module lazily, once it scrolls into view:
      // walk down the page until the link shows up (hidden worker only — the
      // caller sets __wlbDeep there; the visible pane must never jump)
      if (!btn && window.__wlbDeep) {
        for (let y = 0; !btn && y < Math.min(document.documentElement.scrollHeight, 30000); y += 700) {
          window.scrollTo(0, y);
          await new Promise((r) => setTimeout(r, 180));
          btn = findBtn();
        }
        for (let i = 0; !btn && i < 6; i++) { await new Promise((r) => setTimeout(r, 500)); btn = findBtn(); }
        if (btn) btn.scrollIntoView({ block: "center" }); else window.scrollTo(0, 0);
      }
      if (!btn) return found.length > 1 ? { list: dedupe(found), why: null } : { list: [], why: "no-link" };
      // a real link would navigate away mid-read: let the caller load that page
      const href = btn.tagName === "A" ? btn.getAttribute("href") || "" : "";
      if (href && !href.startsWith("#") && !/^javascript:/i.test(href) && !window.__wlbClickLink) return { list: [], why: "link-page" };
      btn.click();
      // the panel fills in from a separate request: wait until its text has
      // settled, up to ~7 s
      let last = "";
      for (let i = 0; i < 14; i++) {
        await new Promise((r) => setTimeout(r, 500));
        text = panelText();
        if (text && text === last) break;
        last = text;
      }
      if (!text) { why = "no-panel"; text = document.body?.innerText || ""; }
    }
    for (const o of parse(text)) found.push(o);
    // a buy box check leaves the panel open for its screenshot (closeSellersPanel shuts it)
    if (window.__wlbKeepOpen && panelText()) panelOpen = true;
    else {
      try { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); } catch {}
      const close = document.querySelector('[role="dialog"] button[aria-label*="Close" i], [role="dialog"] button[aria-label*="close" i]');
      try { close?.click(); } catch {}
    }
  } catch (e) { why = why || "error"; }
  const list = dedupe(found);
  if (!list.length && !why) why = "no-match";
  return { list, why: list.length ? null : why, panel: panelOpen };
})()`;
// What the page holds where the sellers panel should be: every dialog, and
// every element titled like the panel or its link, with the boxes around it.
const PANEL_PROBE_SCRIPT = `(() => {
  const vis = (e) => e.getClientRects().length > 0;
  const info = (e) => { const r = e.getBoundingClientRect(); return { tag: e.tagName.toLowerCase(), role: e.getAttribute("role"), testid: e.getAttribute("data-testid"), cls: String(e.className && e.className.baseVal != null ? e.className.baseVal : e.className || "").slice(0, 90),
    href: e.getAttribute("href"), pos: getComputedStyle(e).position, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; };
  const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].slice(0, 12).map((e) => ({ ...info(e), visible: vis(e), text: (e.innerText || "").slice(0, 400) }));
  const titled = [...document.querySelectorAll("a, button, h1, h2, h3, h4, span, div, p")].filter((e) => vis(e) && e.children.length <= 1 && /^(More seller options|Compare all (\\d+ )?sellers|All sellers|Seller options)/i.test((e.textContent || "").trim()) && (e.textContent || "").trim().length < 60)
    .slice(0, 10).map((e) => { const up = []; for (let p = e.parentElement, i = 0; p && i < 9; p = p.parentElement, i++) up.push(info(p)); return { ...info(e), text: (e.textContent || "").trim(), up }; });
  return { url: location.href, title: document.title, viewport: [window.innerWidth, window.innerHeight], scrollY: Math.round(window.scrollY), dialogs, titled, text: (document.body?.innerText || "").slice(0, 5000) };
})()`;
const CLOSE_PANEL_SCRIPT = `(() => {
  try { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); } catch {}
  try { (document.querySelector('[data-wlb-panel] button[aria-label*="Close" i]') || document.querySelector('[role="dialog"] button[aria-label*="Close" i]'))?.click(); } catch {}
  window.scrollTo({ top: 0, left: 0, behavior: "instant" });
})()`;
// Is the listing out of stock (or showing a robot check)? Walmart's data
// payload first, then the page text. Only asked when no price could be read.
const STOCK_SCRIPT = `(() => {
  const out = { oos: null, robot: /Robot or human/i.test(document.title), notFound: false };
  try {
    const nd = JSON.parse(document.getElementById("__NEXT_DATA__")?.textContent || "null");
    const st = nd?.props?.pageProps?.initialData?.data?.product?.availabilityStatus;
    if (st) out.oos = !/^IN_STOCK$/i.test(String(st));
  } catch {}
  const text = (document.body?.innerText || "").slice(0, 8000);
  if (out.oos == null && /\\bout of stock\\b|currently unavailable/i.test(text)) out.oos = true;
  if (/this page could not be found|page not found|we couldn.t find this page/i.test(text)) out.notFound = true;
  return out;
})()`;
// Runs OFFERS_SCRIPT in a view; always resolves to { list, why }. `deep`
// lets it scroll the page to make a lazily rendered sellers link appear —
// only ever for the hidden worker.
// `check` (a buy box check) always opens the panel and leaves it open, so it
// can be screenshotted; `panel` in the result says it is open.
async function readOffers(v, deep = false, check = false, click = false, again = true) {
  try {
    const flags = `window.__wlbDeep = ${deep ? "true" : "false"}; window.__wlbForcePanel = window.__wlbKeepOpen = ${check ? "true" : "false"}; window.__wlbClickLink = ${click ? "true" : "false"};\n`;
    const r = await execJs(v, flags + OFFERS_SCRIPT, 75000);
    if (Array.isArray(r)) return { list: r, why: null };
    return { list: Array.isArray(r?.list) ? r.list : [], why: r?.why ?? null, panel: !!r?.panel };
  } catch (e) {
    // The page left for another address while it was being read: on some listings the
    // sellers link is a real link, not a panel. Read the page it went to, once.
    if (e?.navigated && again) {
      await loadSettled(v);
      await wait(1200);
      try { if (v.__item && /\/sellers(?:[/?#]|$)/.test(v.webContents.getURL())) v.__onSellers = v.__item; } catch { /* view gone */ }
      const r = await readOffers(v, true, check, false, false);
      return r.list.length ? r : { ...r, why: "link-page" };
    }
    return { list: [], why: e?.timedOut ? "timeout" : "error" };
  }
}
// Walmart's all-sellers page for an item: every offer on one page, no panel
// to open. Used when the listing says it has more sellers but its panel
// couldn't be read. Loads in the hidden worker, which is then left on that
// page (__onSellers) so the next read of the item reloads the listing.
const sellersUrl = (itemId) => `https://www.walmart.com/product/${encodeURIComponent(itemId)}/sellers`;
// `keep`: a buy box check, which photographs the sellers panel afterwards, so it must stay open.
async function readSellersPage(w, itemId, keep = false) {
  w.__onSellers = itemId;
  await loadAndWait(w, sellersUrl(itemId));
  let r = { list: [], why: "sellers-page" };
  for (let i = 0; i < 6 && w.__item === itemId; i++) { // offers can render after the load event
    const got = await readOffers(w, true, keep);
    if (got.list.length) { r = got; break; }
    await wait(1000);
  }
  return r;
}
// What a page held, for working out why its sellers couldn't be read: the
// visible text and every part of Walmart's data payload whose key mentions
// offers or sellers. Saved only when a read fails.
const SNAPSHOT_SCRIPT = `(() => {
  const hits = [];
  try {
    const nd = JSON.parse(document.getElementById("__NEXT_DATA__")?.textContent || "null");
    const seen = new Set();
    const walk = (o, at, d) => {
      if (!o || typeof o !== "object" || d > 12 || seen.has(o) || hits.length >= 60) return; seen.add(o);
      for (const k in o) {
        const v = o[k];
        if (/offer|seller/i.test(k) && v != null) hits.push({ path: at + "." + k, value: JSON.stringify(v).slice(0, 6000) });
        else walk(v, at + "." + k, d + 1);
      }
    };
    walk(nd, "", 0);
  } catch {}
  return { url: location.href, title: document.title, text: (document.body?.innerText || "").slice(0, 40000), data: hits };
})()`;
async function pageSnapshot(v) {
  try { return await execJs(v, SNAPSHOT_SCRIPT); } catch (e) { return { error: String(e?.message || e) }; }
}
const snapshotFile = (itemId) => path.join(app.getPath("userData"), "page-snapshots", `${String(itemId).replace(/\D/g, "")}.json`);
function saveSnapshot(itemId, snap) {
  try {
    const f = snapshotFile(itemId);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ itemId, at: new Date().toISOString(), version: app.getVersion(), ...snap }, null, 2));
    return f;
  } catch (e) { console.error("Failed to save page snapshot:", e); return null; }
}
// Given the sellers-panel read `r`: when it came back empty on a listing that
// says it has more sellers (or whose sellers link goes to another page), read
// Walmart's all-sellers page instead. When that fails too, both pages are
// saved as a snapshot (`snapshot` is its path).
async function sellersPageFallback(w, itemId, r, keep = false) {
  if (r.list.length || w.__item !== itemId) return r;
  if (r.why !== "link-page" && !(w.__lastPrice?.others > 0)) return r;
  const listing = await pageSnapshot(w);
  const page = await readSellersPage(w, itemId, keep);
  if (page.list.length) return page;
  const snapshot = saveSnapshot(itemId, { listingRead: r.why, sellersPageRead: page.why, listing, sellersPage: await pageSnapshot(w) });
  const why = page.why === "robot" ? "robot" : r.why === "no-link" || r.why === "link-page" ? "sellers-page" : r.why;
  return { list: [], why, snapshot };
}
function showSnapshot(itemId) {
  const f = snapshotFile(itemId);
  if (!fs.existsSync(f)) return false;
  shell.showItemInFolder(f);
  return true;
}
// Each listing view tracks its own item, last read and retry timers.
let lastPrice = null; // most recent read from any view (the renderer asks for it on startup)
function sendPrice(v, p) {
  if (v) v.__lastPrice = p;
  lastPrice = p;
  try { win?.webContents.send("listing:price", p); } catch { /* window gone */ }
}
// Never opens the sellers panel on its own: that visibly jumps the page the
// user is reading. Seller prices come only from paneOffers (hidden worker).
function scheduleReadPrice(v, withOffers = false) {
  const item = v.__item;
  if (!item) return;
  if (v.__lastPrice && v.__lastPrice.itemId === item) return; // already read since this navigation
  for (const t of v.__timers || []) clearTimeout(t);
  v.__timers = [];
  const attempt = async () => {
    if (v.__item !== item || v.webContents.isDestroyed()) return false;
    try {
      const r = await v.webContents.executeJavaScript(PRICE_SCRIPT, true);
      if (r && r.price) {
        let sellers = {}, offers = [];
        try { sellers = (await v.webContents.executeJavaScript(SELLERS_SCRIPT, true)) || {}; } catch { /* optional */ }
        if (sellers.others > 0 && withOffers) { // only on explicit request
          offers = (await readOffers(v)).list;
        }
        if (v.__item !== item) return false; // moved on while the panel was loading
        sendPrice(v, { itemId: item, price: r.price, was: r.was ?? null, seller: sellers.seller ?? null, others: sellers.others ?? null, oos: sellers.oos ?? null, offers });
        return true;
      }
    } catch { /* page navigated mid-read */ }
    return false;
  };
  // walmart.com hydrates late; retry a few times, stop at the first hit
  let done = false;
  for (const ms of [0, 400, 1500, 3500, 7000]) {
    v.__timers.push(setTimeout(async () => { if (!done && await attempt()) done = true; }, ms));
  }
}

const customerUrl = (itemId) => `https://www.walmart.com/ip/${encodeURIComponent(itemId)}`;
const SELLER_HOME = "https://seller.walmart.com/items-and-inventory/manage-items";

// The page measures in its own pixels; in a zoomed window (Ctrl/Cmd and + or −) those are
// bigger or smaller than the window's. A view is placed in the window's pixels, so a rectangle
// measured by the page is scaled first — or the Walmart page sits shifted and cut off.
function viewRect(b) {
  let z = 1;
  try { z = win?.webContents.getZoomFactor() || 1; } catch { /* window gone */ }
  return { x: Math.round(b.x * z), y: Math.round(b.y * z), width: Math.max(0, Math.round(b.width * z)), height: Math.max(0, Math.round(b.height * z)) };
}
function paneShow(itemId, b, mode) {
  mode = mode === "seller" ? "seller" : "customer";
  const created = !panes[mode];
  if (created) panes[mode] = makePane(mode);
  const v = panes[mode];
  activePane = mode;
  paneWanted = true;
  const other = panes[mode === "seller" ? "customer" : "seller"];
  if (other) other.setVisible(false);
  v.setBounds(viewRect(b));
  v.setVisible(true);
  if (mode === "seller") {
    // load Seller Center once, ever; after that the user browses it freely
    if (created) {
      paneLoading = true;
      v.webContents.loadURL(SELLER_HOME);
    }
  } else if (itemId && customerItem !== itemId) {
    customerItem = itemId;
    v.__item = itemId;
    v.__lastPrice = null;
    paneLoading = true;
    v.webContents.loadURL(customerUrl(itemId));
  }
  // a load we started is still in flight → stay hidden behind the spinner
  if (paneLoading && v.webContents.isLoading()) v.setVisible(false);
  return true;
}

// ---- hidden worker view ------------------------------------------------------
// All background reads (pane closed, scans, seller lookups for the hover
// card) go through a view that is never shown, so what the user is looking
// at in the pane is never disturbed.
function ensureWorker() {
  if (!panes.worker) panes.worker = makePane("worker");
  return panes.worker;
}
// A scan can read several listings at once ("agents"): each agent is a hidden view of its own,
// with its own page, its own last read (__item, __lastPrice, __onSellers) and its own pictures
// switch, so one never answers for another. Agent 0 is the worker above; the others exist only
// while a scan uses them (trimScanAgents closes them when it ends: each holds a whole page).
const MAX_SCAN_AGENTS = 6;
const agentKey = (k) => `worker${k + 1}`; // worker2, worker3, … beside "worker" in panes
function scanAgent(slot) {
  const k = Math.min(MAX_SCAN_AGENTS - 1, Math.max(0, Math.floor(Number(slot)) || 0));
  if (!k) return ensureWorker();
  if (!panes[agentKey(k)]) panes[agentKey(k)] = makePane("worker");
  return panes[agentKey(k)];
}
const hiddenWorkers = () => [panes.worker, ...Array.from({ length: MAX_SCAN_AGENTS - 1 }, (_, i) => panes[agentKey(i + 1)])].filter(Boolean);
// Closes the agents above `keep` (1 = only the worker stays).
function trimScanAgents(keep = 1) {
  let closed = 0;
  for (let k = Math.max(1, Math.floor(Number(keep)) || 1); k < MAX_SCAN_AGENTS; k++) {
    const v = panes[agentKey(k)];
    if (!v) continue;
    delete panes[agentKey(k)];
    v.__item = null; // a read still waiting on this view gives up
    for (const t of v.__timers || []) clearTimeout(t);
    try { workerContentsIds.delete(v.webContents.id); workerImageIds.delete(v.webContents.id); } catch { /* view gone */ }
    try { win?.contentView.removeChildView(v); } catch { /* window gone */ }
    try { v.webContents.close(); } catch { /* already closed */ }
    closed++;
  }
  return closed;
}
function workerLoad(itemId, w = ensureWorker()) { // w: the scan agent that reads it (the worker everywhere else)
  if (w.__item !== itemId || w.__onSellers) {
    w.__onSellers = null;
    w.__item = itemId;
    w.__lastPrice = null;
    w.webContents.loadURL(customerUrl(itemId));
    return true;
  }
  return false;
}
function panePrefetch(itemId) {
  if (!itemId) return false;
  const w = ensureWorker();
  if (!workerLoad(itemId)) {
    if (w.__lastPrice && w.__lastPrice.itemId === itemId) sendPrice(w, w.__lastPrice); // answer from memory
    else scheduleReadPrice(w);                                                           // page is there, price wasn't caught yet
  }
  return true;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// A script run in a page, with a time limit. Electron's executeJavaScript never answers when
// the page goes to another address while the script is still waiting, when the page's load
// never finishes, or when the page's own script spins. A read that waited on one of those held
// a whole scan at one listing (up to v0.18.0). This one always answers: it rejects with
// { navigated } the moment the page leaves, and with { timedOut } after `ms`.
function execJs(v, js, ms = 12000) {
  return new Promise((resolve, reject) => {
    let wc, done = false, t = null;
    const end = (fn, x) => { if (done) return; done = true; clearTimeout(t); try { wc.off("did-start-navigation", onNav); } catch { /* view gone */ } fn(x); };
    const onNav = (e, _url, inPlace, mainFrame) => {
      if ((e?.isMainFrame ?? mainFrame) && !(e?.isSameDocument ?? inPlace)) end(reject, Object.assign(new Error("the page went to another address"), { navigated: true }));
    };
    try {
      wc = v.webContents;
      t = setTimeout(() => end(reject, Object.assign(new Error("the page did not answer in time"), { timedOut: true })), ms);
      wc.on("did-start-navigation", onNav);
      wc.executeJavaScript(js, true).then((x) => end(resolve, x), (e) => end(reject, e));
    } catch (e) { end(reject, e); }
  });
}
// Waits until the page in `v` has stopped loading (or `ms` has passed).
async function loadSettled(v, ms = 20000) {
  await wait(250); // the navigation that was just reported has to begin
  for (const until = Date.now() + ms; Date.now() < until;) {
    try { if (!v.webContents.isLoadingMainFrame()) return true; } catch { return false; }
    await wait(250);
  }
  return false;
}
// The other sellers' prices for one item, on demand (the hover card). Loads
// the item in the worker if needed, waits for its price, then opens the panel.
async function paneOffers(itemId) {
  if (!itemId) return null;
  const w = ensureWorker();
  workerLoad(itemId);
  for (let i = 0; i < 50 && !(w.__lastPrice && w.__lastPrice.itemId === itemId); i++) await wait(300); // ≤15 s
  if (w.__item !== itemId || !w.__lastPrice || w.__lastPrice.itemId !== itemId) return null;
  try {
    const offers = (await sellersPageFallback(w, itemId, await readOffers(w, true))).list;
    if (w.__item !== itemId) return null;
    sendPrice(w, { ...w.__lastPrice, offers });
    return offers;
  } catch { return null; }
}
// The Market tab's scan: the buy box price and who holds it, read fresh in the
// hidden worker (a day-old page is reloaded). The other sellers' prices take
// far longer (open the sellers panel, wait, retry, the all-sellers page), so
// they are read only when asked for one row (opts.allSellers) or when the
// holder is you (opts.store names your store) — then the next seller's price
// shows whether there is room to raise yours.
// One listing may take this long and no longer. A read that is still going then is given up:
// the listing comes back as { stuck } (the scan counts it as missed and moves on) and the view
// that was reading it is closed, whatever state its page is in; the next read opens a new one.
const READ_LIMIT_MS = 150000;
async function marketReadWalmart(itemId, opts = {}) {
  if (!itemId) return null;
  const w = scanAgent(opts.slot); // which agent reads it (a scan runs several; 0 everywhere else)
  const STUCK = {};
  let timer = null;
  const r = await Promise.race([
    readListing(itemId, opts, w).catch((e) => { console.error(`Reading listing ${itemId} failed:`, e); return null; }),
    new Promise((res) => { timer = setTimeout(() => res(STUCK), Number(process.env.WLB_READ_LIMIT_MS) || READ_LIMIT_MS); }),
  ]);
  clearTimeout(timer);
  if (r !== STUCK) return r;
  const step = w.__step || null;
  let url = null;
  try { url = w.webContents.getURL(); } catch { /* view gone */ }
  console.error(`Listing ${itemId} was still being read after the time limit (${step}); skipped. Page: ${url}`);
  try { fs.appendFileSync(path.join(app.getPath("userData"), "scan-stuck.log"), `${new Date().toISOString()} v${app.getVersion()} item ${itemId} step "${step}" page ${url}\n`); } catch { /* best effort */ }
  dropHidden(w);
  return { itemId, price: null, noPrice: true, stuck: true, step, at: Date.now() };
}
// Closes a hidden view (the worker or a scan agent) for good; the next read makes a new one.
function dropHidden(w) {
  for (const key of ["worker", ...Array.from({ length: MAX_SCAN_AGENTS - 1 }, (_, i) => agentKey(i + 1))]) if (panes[key] === w) delete panes[key];
  w.__item = null; // a read still waiting on this view gives up
  for (const t of w.__timers || []) clearTimeout(t);
  try { workerContentsIds.delete(w.webContents.id); workerImageIds.delete(w.webContents.id); } catch { /* view gone */ }
  try { win?.contentView.removeChildView(w); } catch { /* window gone */ }
  try { w.webContents.forcefullyCrashRenderer(); } catch { /* already gone */ } // a page whose script spins doesn't close when asked
  try { w.webContents.close(); } catch { /* already closed */ }
}
async function readListing(itemId, opts, w) {
  // A buy box check (opts.full): every seller on every listing, with shipping,
  // and a screenshot of the seller list saved under the scan (opts.scanId).
  const check = !!opts.full;
  w.__step = "loading the listing";
  workerImages(w, check && !!opts.scanId && !!loadBbx().shots);
  w.__item = null; // force a reload even if this item was the last one read
  workerLoad(itemId, w);
  const read = () => !!(w.__lastPrice && w.__lastPrice.itemId === itemId);
  let stock = null;
  for (let i = 0; i < 80 && !read(); i++) { // ≤24 s
    await wait(300);
    // a check doesn't sit out the full wait on a listing that has no price to read
    // (a page that is still loading answers no script until it stops, so it isn't asked)
    if (check && i >= 30 && i % 10 === 0 && !read() && w.__item === itemId && !w.webContents.isLoadingMainFrame()) {
      stock = await execJs(w, STOCK_SCRIPT).catch(() => null);
      if (stock && (stock.oos || stock.robot || stock.notFound)) break;
    }
  }
  if (w.__item !== itemId) return null;
  if (!read()) {
    if (!check) return null;
    // a page that is still loading answers no script until it stops: read what has arrived
    try { if (w.webContents.isLoadingMainFrame()) { w.webContents.stop(); await wait(300); } } catch { /* view gone */ }
    stock = stock || await execJs(w, STOCK_SCRIPT).catch(() => null);
    const out = { itemId, price: null, noPrice: true, oos: stock?.oos ?? null, robot: !!stock?.robot, notFound: !!stock?.notFound, at: Date.now() };
    w.__step = "taking the screenshot";
    if (opts.scanId && !out.robot) out.shot = await saveShot(w, itemId, opts.scanId, "buybox");
    return w.__item === itemId ? out : null;
  }
  w.__step = "reading the buy box";
  // the holder's name can render a moment after the price: look once more
  if (!w.__lastPrice.seller) {
    await wait(1500);
    if (w.__item !== itemId) return null;
    try {
      const s = (await execJs(w, SELLERS_SCRIPT)) || {};
      w.__lastPrice = { ...w.__lastPrice, seller: s.seller ?? null, others: w.__lastPrice.others ?? s.others ?? null, oos: w.__lastPrice.oos ?? s.oos ?? null };
    } catch { /* keep what we have */ }
  }
  // A buy box check reports what the page shows once it has settled: the
  // seller named in the buy box column (Walmart's data payload can name
  // another), and that column's price when the two disagree.
  if (check) {
    await wait(1200);
    if (w.__item !== itemId) return null;
    try {
      const s = (await execJs(w, SELLERS_SCRIPT)) || {};
      const next = { ...w.__lastPrice, seller: s.seller ?? w.__lastPrice.seller ?? null, others: s.others ?? w.__lastPrice.others ?? null, oos: s.oos ?? w.__lastPrice.oos ?? null };
      if (s.colSeller && s.ndSeller && s.colSeller.toLowerCase() !== s.ndSeller.toLowerCase() && s.colPrice > 0) next.price = s.colPrice;
      w.__lastPrice = next;
    } catch { /* keep what we have */ }
  }
  const holder = String(w.__lastPrice.seller ?? "").trim().toLowerCase();
  const isYou = !!(opts.store && holder && holder === String(opts.store).trim().toLowerCase());
  if (!check && !opts.allSellers && !isYou) {
    const p = { ...w.__lastPrice, offers: [], offersWhy: w.__lastPrice.others > 0 ? "skipped" : null, at: Date.now() };
    sendPrice(w, p);
    return p;
  }
  // Always try the sellers panel (a single-seller page has no link, so this
  // costs one script run); when it comes back empty on a page that says it
  // has more sellers, wait a moment and try once more, then fall back to
  // Walmart's all-sellers page.
  // a single-seller listing has no link to look for, so only scroll for one
  // when the listing says (or doesn't say) there are other sellers
  const deep = w.__lastPrice.others !== 0;
  w.__step = "opening the seller list";
  let r = await readOffers(w, deep, check);
  if (w.__item !== itemId) return null;
  if (!r.list.length && r.why !== "no-link" && r.why !== "link-page") { await wait(2500); if (w.__item !== itemId) return null; r = await readOffers(w, deep, check); }
  if (w.__item !== itemId) return null;
  w.__step = "reading the all-sellers page";
  r = await sellersPageFallback(w, itemId, r, check);
  if (w.__item !== itemId) return null;
  // A check doesn't take the listing's word that there is one seller: its
  // count of other offers can be zero while Walmart's all-sellers address
  // lists more (your own offer among them). Look there before settling.
  if (check && r.list.length <= 1 && w.__onSellers !== itemId) {
    const page = await readSellersPage(w, itemId, true);
    if (w.__item !== itemId) return null;
    if (page.list.length > r.list.length) r = page;
  }
  // Still no sellers panel on a listing that has other sellers: click the
  // "Compare all sellers" link itself, as a person would. (Loading the
  // all-sellers address doesn't open the panel on every listing — one whose
  // main offer is out of stock, for a start.)
  if (check && w.__lastPrice.others !== 0) {
    const open = await execJs(w, '!!document.querySelector("[data-wlb-panel]")').catch(() => false);
    if (!open) {
      w.__step = "clicking the sellers link";
      const clicked = await readOffers(w, true, true, true);
      if (w.__item !== itemId) return null;
      if (clicked.panel && clicked.list.length >= r.list.length) r = clicked;
    }
  }
  // the screenshot: the all-sellers page when that is where the list was read,
  // the open panel otherwise, and the buy box when there is no list to show
  let shot = null;
  if (check && opts.scanId) {
    w.__step = "taking the screenshot";
    shot = await saveShot(w, itemId, opts.scanId, r.panel ? "panel" : w.__onSellers === itemId ? "page" : "buybox");
    if (w.__item !== itemId) return null;
    // The page says there are more sellers, yet the picture is the buy box:
    // the sellers panel wasn't found. Keep a note of what the page held, next
    // to the picture (<item>.debug.json), so the reader can be fixed from it.
    if (shot?.kind === "buybox" && (w.__lastPrice.others > 0 || r.list.length > 1)) {
      try {
        const probe = await execJs(w, PANEL_PROBE_SCRIPT);
        fs.writeFileSync(shot.file.replace(/\.png$/i, ".debug.json"), JSON.stringify({ itemId, at: new Date().toISOString(), version: app.getVersion(),
          read: { why: r.why ?? null, sellers: r.list.length, others: w.__lastPrice.others ?? null, panel: !!r.panel, onSellersPage: w.__onSellers === itemId }, ...probe }, null, 2));
      } catch { /* best effort */ }
    }
  }
  w.__step = "finishing";
  if (check && r.list.length) {
    try {
      const links = (await execJs(w, SELLER_LINKS_SCRIPT)) || {};
      for (const o of r.list) { const u = links[String(o.seller ?? "").trim().toLowerCase()]; if (u) o.sellerUrl = u; }
    } catch { /* the list is still good without links */ }
  }
  if (check) { try { await execJs(w, CLOSE_PANEL_SCRIPT); } catch { /* page moved on */ } }
  const others = w.__lastPrice.others;
  const p = { ...w.__lastPrice, offers: r.list, offersWhy: r.list.length ? null : (r.why === "no-link" && (others == null || others === 0) ? null : r.why || "no-match"), offersSnapshot: r.snapshot ? true : null, at: Date.now() };
  if (check) { p.full = true; p.shot = shot; }
  sendPrice(w, p);
  return p;
}

// ---- Competitors: read a seller's Walmart store -------------------------------------
// The hidden worker opens the seller's store and walks its pages, collecting
// every listing (item ID, title, price). Results are kept in
// userData/competitors.json; what each page held is kept in
// competitor-debug.json, for fixing the reader when Walmart's pages change.
const compFile = () => path.join(app.getPath("userData"), "competitors.json");
function compLoad() {
  try { const d = JSON.parse(fs.readFileSync(compFile(), "utf8")); if (d && typeof d.sellers === "object" && d.sellers) return d; } catch { /* none yet */ }
  return { sellers: {} };
}
function compSave(d) { try { fs.writeFileSync(compFile(), JSON.stringify(d)); } catch (e) { console.error("Failed to save competitors:", e); } }
let compRunning = false, compStopFlag = false;
const compNorm = (x) => String(x ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
async function compRead({ name, url, exact } = {}) {
  name = String(name ?? "").trim();
  let start;
  try { start = new URL(String(url ?? "").trim()); } catch { return { ok: false, error: "That isn't a web address. Paste the link of the seller's store on walmart.com." }; }
  if (!/(^|\.)walmart\.com$/i.test(start.hostname) || start.protocol !== "https:") return { ok: false, error: "Paste a walmart.com link (it starts with https://www.walmart.com/)." };
  if (!name) return { ok: false, error: "No seller was named." };
  if (compRunning) return { ok: false, error: "Another store is being read. Wait for it to finish, or stop it." };
  compRunning = true; compStopFlag = false;
  const w = ensureWorker();
  workerImages(w, false);
  w.__item = null; w.__onSellers = null; w.__lastPrice = null; // the next listing read reloads its page
  const byId = new Map(), pages = [];
  let next = start.href, n = 0, robot = false, stopped = false, heading = null, first = null;
  const exec = async () => { await wait(1300); return w.webContents.executeJavaScript(STORE_SCRIPT, true).catch(() => null); };
  const say = (text) => { try { win?.webContents.send("comp:progress", { name, text, items: byId.size, page: n }); } catch { /* window gone */ } };
  try {
    while (next && n < 60) {
      if (compStopFlag) { stopped = true; break; }
      say(n ? `Reading page ${n + 1}` : "Opening the store");
      await loadAndWait(w, next);
      let r = await exec();
      if (!r) { pages.push({ url: next, error: "the page couldn't be read" }); break; }
      if (r.robot) { robot = true; break; }
      // A seller's profile page shows a few featured items and its customer reviews; everything
      // it sells is on its "shop all" page. Go there, by the page's own link or by the usual
      // address — unless this address was typed in to be read exactly as it is.
      if (n === 0 && !exact && !/\/cp\/shopall/i.test(r.url)) {
        let id = null;
        try { id = /\/seller\/(\d+)\/?$/.exec(new URL(r.url).pathname)?.[1] || null; } catch { /* not an address */ }
        const target = r.shopAll || (id ? `https://www.walmart.com/seller/${id}/cp/shopall` : null);
        if (target) {
          pages.push({ step: "profile", url: r.url, title: r.title, items: r.items.length, shopAll: target, guessed: !r.shopAll });
          heading = r.heading;
          await loadAndWait(w, target);
          const all = await exec();
          if (all?.robot) { robot = true; break; }
          if (all && all.items.length) r = all;   // (an address that shows nothing: the profile's items stand)
          else pages.push({ step: "shop all", url: target, items: 0 });
        }
      }
      if (!first) first = { url: r.url, title: r.title, heading: r.heading, sample: r.sample, links: r.links };
      heading = heading || r.heading;
      n++;
      let fresh = 0;
      for (const it of r.items) if (!byId.has(it.itemId)) { byId.set(it.itemId, it); fresh++; }
      pages.push({ page: n, url: r.url, title: r.title, items: r.items.length, fresh, next: r.next });
      say(`Read page ${n}`);
      if (!fresh) { if (n > 1) n--; break; } // a page with nothing new is past the end
      if (r.next && r.next !== r.url) next = r.next;
      else if (r.items.length >= 12) { const u = new URL(r.url); u.searchParams.set("page", String((Number(u.searchParams.get("page")) || 1) + 1)); next = u.href; }
      else next = null;
      await wait(900);
    }
  } catch (e) { pages.push({ error: String(e?.message || e) }); }
  finally { compRunning = false; }
  // a page can carry other sellers' products too: when some items name this seller, keep only those
  let list = [...byId.values()];
  const mine = list.filter((x) => x.seller && compNorm(x.seller) === compNorm(name));
  if (mine.length >= 3) list = list.filter((x) => !x.seller || compNorm(x.seller) === compNorm(name));
  // listings the store has none of are left out
  const skipped = list.filter((x) => x.stock === false).length;
  list = list.filter((x) => x.stock !== false);
  const items = list.map((x) => ({ itemId: x.itemId, title: x.title, price: x.price ?? null, ...(x.variantOf ? { variantOf: x.variantOf } : {}), ...(x.rating != null ? { rating: x.rating } : {}), ...(x.reviews != null ? { reviews: x.reviews } : {}) }));
  try { fs.writeFileSync(path.join(app.getPath("userData"), "competitor-debug.json"), JSON.stringify({ app: app.getVersion(), at: new Date().toISOString(), platform: process.platform, name, url: start.href, exact: !!exact, robot, stopped, read: items.length, outOfStock: skipped, pages, first }, null, 1)); } catch { /* best effort */ }
  const d = compLoad();
  const key = name.toLowerCase();
  const had = d.sellers[key];
  // a read that found nothing (a robot check, a page the reader didn't understand) keeps the earlier list
  d.sellers[key] = { name, url: start.href, exact: !!exact, heading, at: Date.now(), pages: n, stopped, robot, skipped,
    items: items.length || !had ? items : had.items, note: items.length ? "" : robot ? "robot" : "empty" };
  compSave(d);
  return { ok: true, key, read: items.length, skipped, robot, stopped, pages: n, ...d };
}

// ---- buy box check: settings, screenshots, export ----------------------------
// Settings live in userData/buybox.json, screenshots in
// userData/buybox-shots/<scan>/ (one PNG per item), and after every scan the
// results are written as JSON for other apps to read (see the README for the
// format).
let bbxFile = null;
const BBX_DEFAULTS = { scheduleOn: false, everyHours: 3, shots: true, keepScans: 24, exportDir: "" };
const shotsRoot = () => path.join(app.getPath("userData"), "buybox-shots");
const defaultExportDir = () => path.join(app.getPath("userData"), "buybox-export");
function loadBbx() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(bbxFile, "utf8")) || {}; } catch { /* defaults */ }
  return { ...BBX_DEFAULTS, ...saved };
}
function publicBbx() {
  const cfg = loadBbx();
  const api = loadApiSettings();
  return { ...cfg, exportPath: path.join(cfg.exportDir || defaultExportDir(), EXPORT_NAME), exportFolder: cfg.exportDir || defaultExportDir(),
    shotsFolder: shotsRoot(), hasApi: !!(api.clientId && decryptSecret(api.secret)) };
}
function saveBbx(patch) {
  const next = loadBbx();
  const p = patch && typeof patch === "object" ? patch : {};
  for (const k of ["scheduleOn", "shots"]) if (typeof p[k] === "boolean") next[k] = p[k];
  if (Number.isFinite(Number(p.everyHours)) && p.everyHours !== "" && p.everyHours != null) next.everyHours = Math.min(48, Math.max(0.5, Math.round(Number(p.everyHours) * 100) / 100));
  if (Number.isFinite(Number(p.keepScans)) && p.keepScans != null && p.keepScans !== "") next.keepScans = Math.min(500, Math.max(1, Math.round(Number(p.keepScans))));
  if (typeof p.exportDir === "string") next.exportDir = p.exportDir.trim();
  try { fs.writeFileSync(bbxFile, JSON.stringify(next, null, 2)); } catch (e) { console.error("Failed to save buy box settings:", e); }
  return publicBbx();
}
// ---- Walmart-funded incentives (Market tab label) ----------------------------
// Which SKUs have a Walmart-funded incentive, from the price-incentives API
// (walmartApi.js). The answer is kept in userData/incentives.json so the label
// shows right away at the next launch; a failed refresh keeps the last good
// list and records why. The first rows of Walmart's raw answer are kept in
// userData/incentives-debug.json, for checking the reader against the real
// thing (Walmart's two pages on this endpoint show two different shapes).
let incFile = null;
let incRunning = null;
function loadIncentives() {
  try { const d = JSON.parse(fs.readFileSync(incFile, "utf8")); return d && Array.isArray(d.items) ? d : { at: 0, items: [] }; }
  catch { return { at: 0, items: [] }; }
}
function refreshIncentives() {
  if (incRunning) return incRunning;
  const say = (text) => { try { win?.webContents.send("inc:progress", text); } catch { /* window gone */ } };
  incRunning = (async () => {
    const prev = loadIncentives();
    try {
      const { items, raw } = await makeClient().priceIncentives(say);
      const data = { at: Date.now(), items, error: null, errorAt: null };
      try { fs.writeFileSync(incFile, JSON.stringify(data)); } catch (e) { console.error("Failed to save incentives:", e); }
      try { fs.writeFileSync(path.join(app.getPath("userData"), "incentives-debug.json"), JSON.stringify({ at: new Date().toISOString(), version: app.getVersion(), counts: { items: items.length }, raw }, null, 2)); } catch { /* best effort */ }
      return { ok: true, ...data };
    } catch (e) {
      const data = { ...prev, error: e.message || String(e), errorAt: Date.now() };
      try { fs.writeFileSync(incFile, JSON.stringify(data)); } catch { /* keep going */ }
      return { ...data, ok: false };
    } finally {
      incRunning = null;
    }
  })();
  return incRunning;
}

// ---- Repricer tab: read and change repricer settings through the API ---------
// The only part of the app that changes anything at Walmart, so the rules are
// enforced here, where a slip in the window's code can't get past them:
//   - an upload goes out only from an explicit send, never by itself
//   - every item is checked (SKU, a strategy with min ≥ $0.01 and min ≤ max, or no strategy)
//   - at most one upload every 10 minutes (Walmart's own limit)
//   - until a one-item test has passed, an upload may carry one item only
//   - what Walmart held before is saved first (repricer-backups/), and every
//     upload is written to repricer-log.json with Walmart's answer
// State lives in userData/repricer.json: { state: { SKU: settings }, readAt,
// lastSendAt, test: { … }, sends: [ … ] }.
let rprFile = null;
const RPR_GATE_MS = 10 * 60 * 1000;
const rprTiming = () => ({ gateMs: RPR_GATE_MS, ...(globalThis.__wlbTestTiming || {}) }); // shortened only by the automated tests
// Where the settings come from. On a real account Walmart's Pricing Insights
// answers with a price but no strategy, min or max, even for items Seller
// Center shows on a strategy. So the real settings come from Seller Center's
// own download of a strategy's items (rprImportFile), and sending stays off
// until one has been imported: without it the tab can't see what it would be
// changing. (The automated tests can turn sending on without a file.)
const rprSendsOn = (d = loadRpr()) => !!d.fileAt || !!globalThis.__wlbTestTiming?.allowSend;
function loadRpr() {
  try { const d = JSON.parse(fs.readFileSync(rprFile, "utf8")); return d && typeof d === "object" ? { state: {}, sends: [], ...d } : { state: {}, sends: [] }; }
  catch { return { state: {}, sends: [] }; }
}
function saveRpr(d) { try { fs.writeFileSync(rprFile, JSON.stringify(d)); } catch (e) { console.error("Failed to save repricer state:", e); } return d; }
const rprPublic = (d = loadRpr()) => ({ state: d.state || {}, readAt: d.readAt || 0, lastSendAt: d.lastSendAt || 0, gateMs: rprTiming().gateMs, sendsOff: !rprSendsOn(d), fileAt: d.fileAt || 0, fileRows: d.fileRows || 0, fileStrategy: d.fileStrategy || "",
  test: { ...(d.test || {}), result: "passed" }, // the one-item test is no longer asked for: every upload is treated as past it
   sends: (d.sends || []).slice(-10) });
// One line per thing done with Walmart on this tab (reads, uploads, feed checks), in repricer-log.jsonl.
function rprLog(entry) {
  try { fs.appendFileSync(path.join(app.getPath("userData"), "repricer-log.jsonl"), JSON.stringify({ at: new Date().toISOString(), version: app.getVersion(), ...entry }) + "\n"); } catch { /* best effort */ }
}
let rprReading = null;
// Read the SKUs' settings from Walmart and merge them into what is stored.
function rprRead(skus) {
  if (rprReading) return rprReading;
  rprReading = (async () => {
    try {
      const list = [...new Set((Array.isArray(skus) ? skus : []).map((x) => String(x ?? "").trim()).filter(Boolean))].slice(0, 5000);
      if (!list.length) return { ok: false, error: "No SKUs to read." };
      const { bySku, missing, raw, requests } = await makeClient().repricerState(list, (done, total, slowed) => {
        try { win?.webContents.send("rpr:progress", { done, total, slowed }); } catch { /* window gone */ }
      });
      // what was asked and the first thing Walmart answered, for checking the reader against the real thing
      try { fs.writeFileSync(path.join(app.getPath("userData"), "repricer-debug.json"), JSON.stringify({ at: new Date().toISOString(), version: app.getVersion(), asked: list.length, found: Object.keys(bySku).length, missing: missing.length, requests, first: raw }, null, 2)); } catch { /* best effort */ }
      rprLog({ read: true, asked: list.length, found: Object.keys(bySku).length, missing: missing.length, requests });
      const d = loadRpr();
      const at = Date.now();
      for (const [sku, v] of Object.entries(bySku)) {
        // settings that came from a Seller Center download stay: the API only adds the price
        const had = d.state[sku];
        d.state[sku] = had?.fromFile ? { ...had, price: v.price ?? had.price, buyBoxPrice: v.buyBoxPrice, inventory: v.inventory ?? had.inventory, name: v.name ?? had.name, at } : { ...v, at };
      }
      for (const sku of missing) if (!d.state[sku]?.fromFile) d.state[sku] = { sku, missing: true, at };
      d.readAt = at;
      saveRpr(d);
      return { ok: true, read: Object.keys(bySku).length, missing, ...rprPublic(d) };
    } catch (e) {
      rprLog({ read: true, error: e.message || String(e), status: e.status || 0 });
      return { ok: false, error: e.message || String(e), ...rprPublic() };
    } finally { rprReading = null; }
  })();
  return rprReading;
}
function rprCheckItems(items) {
  const out = [], seen = new Set();
  for (const it of Array.isArray(items) ? items : []) {
    const sku = String(it?.sku ?? "").trim();
    if (!sku) return { error: "A change has no SKU." };
    if (seen.has(sku.toLowerCase())) return { error: `${sku} is in the upload twice.` };
    seen.add(sku.toLowerCase());
    const strategy = String(it?.strategy ?? "").trim();
    if (!strategy) { out.push({ sku, strategy: "" }); continue; }
    const min = Math.round(Number(it.min) * 100) / 100, max = Math.round(Number(it.max) * 100) / 100;
    if (!(min >= 0.01)) return { error: `${sku}: the minimum price must be at least $0.01.` };
    if (!(max >= min)) return { error: `${sku}: the maximum price must not be below the minimum.` };
    if (strategy.length > 200) return { error: `${sku}: the strategy name is too long.` };
    out.push({ sku, strategy, min, max });
  }
  if (!out.length) return { error: "There is nothing to send." };
  if (out.length > 1000) return { error: "Send at most 1,000 items at a time (Walmart's recommendation)." };
  return { items: out };
}
let rprSending = false;
// opts.test: this upload is the one-item test. opts.restore: resend a backup
// after a failed test (the one case where several items may go before a test passed).
async function rprSend(items, opts = {}) {
  if (!rprSendsOn()) return { ok: false, error: "Import the strategy's download from Seller Center first, so the app knows the current settings." };
  if (rprSending) return { ok: false, error: "An upload is already on its way." };
  const checked = rprCheckItems(items);
  if (checked.error) return { ok: false, error: checked.error };
  const d = loadRpr();
  const wait = (d.lastSendAt || 0) + rprTiming().gateMs - Date.now();
  if (wait > 0) return { ok: false, error: `Walmart takes one upload every 10 minutes. Next one in ${Math.ceil(wait / 60000)} min.`, waitMs: wait };
  const tested = true; // the one-item test was dropped at the owner's request; the backup and the 10-minute gap stay
  if (!tested && !opts.restore && checked.items.length !== 1) return { ok: false, error: "The first upload is a one-item test. Send one change, let the check finish, then send the rest." };
  rprSending = true;
  try {
    // what Walmart held before, on disk before anything is sent
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const before = Object.fromEntries(checked.items.map((it) => [it.sku, d.state[it.sku] || null]));
    let backup = null;
    try {
      const dir = path.join(app.getPath("userData"), "repricer-backups");
      fs.mkdirSync(dir, { recursive: true });
      backup = path.join(dir, `${stamp}.json`);
      fs.writeFileSync(backup, JSON.stringify({ at: new Date().toISOString(), version: app.getVersion(), sending: checked.items, everythingKnownBefore: d.state }, null, 2));
    } catch (e) { return { ok: false, error: `The backup couldn't be written, so nothing was sent: ${e.message || e}` }; }
    let res;
    try { res = await makeClient().sendRepricerFeed(checked.items); }
    catch (e) {
      const entry = { at: Date.now(), items: checked.items, error: e.message || String(e), status: e.status || 0 };
      rprLog({ sent: false, items: checked.items, error: entry.error, status: entry.status });
      d.sends = [...(d.sends || []), entry].slice(-50);
      if (e.status === 429) d.lastSendAt = Date.now(); // Walmart counted it: wait the full interval
      saveRpr(d);
      return { ok: false, error: entry.error, ...rprPublic(d) };
    }
    const entry = { at: Date.now(), feedId: res.feedId, items: checked.items, before, backup, test: !!opts.test, restore: !!opts.restore, feed: null };
    d.lastSendAt = entry.at;
    d.sends = [...(d.sends || []), entry].slice(-50);
    if (opts.test) d.test = { result: "sent", at: entry.at, feedId: res.feedId, sku: checked.items[0].sku, sent: checked.items[0], before: d.state, backup };
    saveRpr(d);
    rprLog({ sent: true, ...entry, at: undefined, before: undefined });
    return { ok: true, feedId: res.feedId, ...rprPublic(d) };
  } finally { rprSending = false; }
}
async function rprFeed(feedId) {
  try {
    const st = await makeClient().feedStatus(String(feedId ?? ""));
    const d = loadRpr();
    const entry = (d.sends || []).find((x) => x.feedId === feedId);
    if (entry) { entry.feed = { ...st, at: Date.now() }; saveRpr(d); }
    rprLog({ feed: feedId, ...st });
    return { ok: true, ...st };
  } catch (e) { rprLog({ feed: feedId, error: e.message || String(e), status: e.status || 0 }); return { ok: false, error: e.message || String(e), status: e.status || 0 }; }
}
// Seller Center's download of one strategy's items ("Manage_Strategy_Items":
// Item name, SKU, Current price, Repricer status, Current min price, Current
// max price, Inventory, Item ID …). The file doesn't name the strategy, so
// the name is given with it. Every row becomes that SKU's settings; an item
// that was on this strategy at the last import and isn't in the file any more
// is taken to be off it. Columns are found by their headers.
let rprPickedFile = null;
const moneyIn = (v) => { const m = String(v ?? "").replace(/,/g, "").match(/-?\d+(?:\.\d+)?/); return m ? Number(m[0]) : null; };
async function rprImportFile(opts = {}) {
  const strategy = String(opts.strategy ?? "").trim();
  if (!strategy) return { ok: false, error: "Type the strategy's name first." };
  let file = globalThis.__wlbTestTiming?.importFile || null; // the tests name a file instead of opening the picker
  if (opts.again && rprPickedFile) file = rprPickedFile;     // confirming a file already picked
  if (!file) {
    const pick = await dialog.showOpenDialog(win, {
      title: `The download of "${strategy}" from Seller Center`,
      filters: [{ name: "Spreadsheets", extensions: ["xlsx", "csv"] }, { name: "All files", extensions: ["*"] }],
      properties: ["openFile"],
    });
    if (pick.canceled || !pick.filePaths[0]) return { canceled: true };
    file = pick.filePaths[0];
  }
  let rows;
  try {
    if (file.toLowerCase().endsWith(".csv")) rows = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(/\r/g, "").split("\n").filter((l) => l.trim()).map(splitCsvLine);
    else {
      const ExcelJS = require("exceljs");
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.readFile(file);
      const ws = wb.worksheets.find((w) => /data/i.test(w.name)) || wb.worksheets[0];
      rows = [];
      ws.eachRow((row) => { const vals = []; for (let c = 1; c <= Math.min(ws.columnCount || 30, 60); c++) vals.push(cellText(row.getCell(c))); rows.push(vals); });
    }
  } catch (e) { return { ok: false, error: `That file couldn't be read: ${e.message || e}` }; }
  const hi = rows.findIndex((r) => r.some((c) => /^\s*sku\s*$/i.test(String(c ?? ""))));
  if (hi < 0) return { ok: false, error: "That file has no SKU column. Use the Download button on the strategy's page in Seller Center." };
  const head = rows[hi].map((h) => String(h ?? "").trim().toLowerCase());
  const col = (...res) => head.findIndex((h) => res.some((re) => re.test(h)));
  const cSku = col(/^sku$/), cMin = col(/^current min/, /^min(imum)? price/), cMax = col(/^current max/, /^max(imum)? price/);
  const cPrice = col(/^current price$/), cStatus = col(/^repricer status$/), cId = col(/^item id$/), cInv = col(/^inventory$/), cName = col(/^item name$/), cPromo = col(/^promotion status$/);
  if (cMin < 0 || cMax < 0) return { ok: false, error: "That file has no “Current min price” / “Current max price” columns. Use the Download button on the strategy's page in Seller Center." };
  const at = Date.now();
  const found = [];
  for (const r of rows.slice(hi + 1)) {
    const sku = String(r[cSku] ?? "").trim();
    if (!sku) continue;
    found.push({ sku, strategy, min: moneyIn(r[cMin]), max: moneyIn(r[cMax]), price: cPrice >= 0 ? moneyIn(r[cPrice]) : null,
      status: cStatus >= 0 ? String(r[cStatus] ?? "").trim() || null : null, itemId: cId >= 0 ? String(r[cId] ?? "").trim() : "",
      inventory: cInv >= 0 ? moneyIn(r[cInv]) : null, name: cName >= 0 ? String(r[cName] ?? "").trim() || null : null,
      promo: cPromo >= 0 ? String(r[cPromo] ?? "").trim() || null : null, fromFile: true, at });
  }
  if (!found.length) return { ok: false, error: "That file has the right columns but no items in it." };
  const d = loadRpr();
  const prevRows = d.fileStrategy && d.fileStrategy.toLowerCase() === strategy.toLowerCase() ? d.fileRows || 0 : 0;
  // A file much shorter than the last one for this strategy is usually a
  // download taken with the search box still filled in. Importing it would
  // read every missing item as "taken off the strategy", so it needs a yes.
  rprPickedFile = file;
  if (!opts.force && prevRows >= 4 && found.length < prevRows * 0.5) return { ok: false, short: true, rows: found.length, prevRows, file: path.basename(file) };
  const inFile = new Set(found.map((x) => x.sku.toLowerCase()));
  // an item this strategy held at the last import and no longer does
  for (const [sku, v] of Object.entries(d.state)) {
    if (v?.fromFile && String(v.strategy || "").toLowerCase() === strategy.toLowerCase() && !inFile.has(sku.toLowerCase())) d.state[sku] = { ...v, strategy: "", min: null, max: null, status: null, at };
  }
  const keyOf = new Map(Object.keys(d.state).map((k) => [k.toLowerCase(), k]));
  for (const x of found) {
    const k = keyOf.get(x.sku.toLowerCase()) || x.sku;
    d.state[k] = { ...(d.state[k] || {}), ...x, sku: k, missing: undefined };
  }
  d.fileAt = at; d.fileRows = found.length; d.fileStrategy = strategy; d.readAt = d.readAt || at;
  saveRpr(d);
  rprLog({ imported: true, strategy, rows: found.length, file: path.basename(file) });
  return { ok: true, rows: found.length, prevRows, skus: found.map((x) => x.sku), file: path.basename(file), ...rprPublic(d) };
}

// Once the one-item test has passed, Walmart's own answer to an upload is
// taken at its word: an item it reports as accepted gets the sent settings
// as its current ones, so no new download is needed to see them. (Before the
// test has passed nothing is assumed; the test itself is judged from a fresh
// download.) An item Walmart rejected, or doesn't mention, is left as it was.
function rprApplyFeed(feedId) {
  const d = loadRpr();
  const entry = (d.sends || []).find((x) => x.feedId === feedId);
  if (!entry || !entry.feed) return { applied: [], ...rprPublic(d) };
  const feed = entry.feed;
  const byItem = new Map((feed.items || []).map((x) => [x.sku.toLowerCase(), x]));
  const allGood = !byItem.size && feed.status === "PROCESSED" && !(feed.failed > 0) && feed.succeeded != null && feed.succeeded >= entry.items.length;
  const keyOf = new Map(Object.keys(d.state).map((k) => [k.toLowerCase(), k]));
  const applied = [], at = Date.now();
  for (const it of entry.items) {
    const st = byItem.get(it.sku.toLowerCase());
    if (!(st ? st.ok : allGood)) continue;
    const k = keyOf.get(it.sku.toLowerCase()) || it.sku;
    const prev = d.state[k] || { sku: k };
    d.state[k] = it.strategy
      ? { ...prev, strategy: it.strategy, min: it.min, max: it.max, fromFile: true, confirmedBy: "feed", missing: undefined, at }
      : { ...prev, strategy: "", min: null, max: null, status: null, fromFile: true, confirmedBy: "feed", at };
    applied.push(it.sku);
  }
  if (applied.length) { saveRpr(d); rprLog({ appliedFromFeed: feedId, skus: applied.length }); }
  return { applied, ...rprPublic(d) };
}

// The window reports how the one-item test came out (it does the comparing).
function rprSetTest(patch) {
  const d = loadRpr();
  if (!d.test) return rprPublic(d);
  const p = patch && typeof patch === "object" ? patch : {};
  if (["passed", "failed", "unclear", "sent"].includes(p.result)) d.test.result = p.result;
  if (typeof p.note === "string") d.test.note = p.note.slice(0, 2000);
  d.test.checkedAt = Date.now();
  saveRpr(d);
  return rprPublic(d);
}

// Screenshots: one folder per scan, named for when it started. Only the latest scan is kept.
const safeScanId = (id) => (/^[0-9A-Za-z_-]{6,40}$/.test(String(id ?? "")) ? String(id) : null);
function newScan() {
  const d = new Date();
  const two = (n) => String(n).padStart(2, "0");
  const id = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`;
  try {
    fs.mkdirSync(path.join(shotsRoot(), id), { recursive: true });
    const keep = 1; // only the latest scan's pictures stay on disk; starting a scan deletes the ones before it
    const dirs = fs.readdirSync(shotsRoot(), { withFileTypes: true }).filter((e) => e.isDirectory() && safeScanId(e.name)).map((e) => e.name).sort();
    for (const old of dirs.slice(0, Math.max(0, dirs.length - keep))) fs.rmSync(path.join(shotsRoot(), old), { recursive: true, force: true });
  } catch (e) { console.error("Failed to prepare the screenshot folder:", e); }
  return { scanId: id, dir: path.join(shotsRoot(), id) };
}
async function saveShot(w, itemId, scanId, kind) {
  const id = safeScanId(scanId);
  if (!id || !loadBbx().shots) return null;
  try {
    // The sellers panel wherever it is open — Walmart's all-sellers address
    // shows the listing with that panel over it, so the panel comes first even
    // there. Then the page (a real all-sellers page), then the buy box.
    let got = null;
    for (const k of kind === "buybox" ? ["buybox"] : ["panel", "buybox"]) { // never the whole page: that address is a listing too
      got = await captureShot(w, k);
      if (got) break;
    }
    if (!got) return null;
    const dir = path.join(shotsRoot(), id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${String(itemId).replace(/\D/g, "")}.png`);
    fs.writeFileSync(file, got.png);
    if (got.blank) { // nothing was drawn: keep what the page reported, and the whole view, beside the picture
      try {
        fs.writeFileSync(file.replace(/\.png$/, ".blank-debug.json"), JSON.stringify({ app: app.getVersion(), at: new Date().toISOString(), ...got.debug }, null, 1));
        if (got.fullPng) fs.writeFileSync(file.replace(/\.png$/, ".whole-view.png"), got.fullPng);
      } catch { /* the picture itself is saved */ }
    }
    return { file, kind: got.kind === "buybox" ? "buybox" : "sellers", how: got.how, scanId: id, at: Date.now() };
  } catch (e) { console.error("Failed to save a screenshot:", e); return null; }
}
// Only files inside the screenshot folder may be opened from the renderer.
function shotPath(file) {
  const f = path.resolve(String(file ?? ""));
  return f.startsWith(shotsRoot() + path.sep) && f.toLowerCase().endsWith(".png") && fs.existsSync(f) ? f : null;
}

// The results file for other apps. Written to a temp name first and renamed,
// so a reader never sees half a file.
const EXPORT_NAME = "walmart-buybox-latest.json";
const EXPORT_SCHEMA = "walmart-buybox/1";
function writeBuyBoxExport(payload) {
  const cfg = loadBbx();
  const dir = cfg.exportDir || defaultExportDir();
  const doc = {
    schema: EXPORT_SCHEMA,
    app: { name: "Walmart Listing Browser", version: app.getVersion() },
    generatedAt: new Date().toISOString(),
    ...(payload && typeof payload === "object" ? payload : {}),
    screenshotsFolder: shotsRoot(),
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, EXPORT_NAME);
    const tmp = file + ".tmp";
    const text = JSON.stringify(doc, null, 2);
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
    const id = safeScanId(doc.scanId); // a copy next to that scan's screenshots
    if (id && fs.existsSync(path.join(shotsRoot(), id))) { try { fs.writeFileSync(path.join(shotsRoot(), id, "scan.json"), text); } catch { /* best effort */ } }
    return { ok: true, path: file, rows: Array.isArray(doc.rows) ? doc.rows.length : 0 };
  } catch (e) {
    return { error: `Couldn't write the results file to ${dir}: ${e.message || e}` };
  }
}
async function pickExportFolder() {
  const res = await dialog.showOpenDialog(win, { title: "Folder for the buy box results file", properties: ["openDirectory", "createDirectory"] });
  return res.canceled || !res.filePaths[0] ? null : res.filePaths[0];
}

// ---- Walmart Marketplace API (Market tab scan) ------------------------------
// Credentials live in userData/api.json. The Client Secret is encrypted with
// the OS keychain (Electron safeStorage) when available; it never leaves the
// main process — the renderer only learns whether one is stored.
let apiFile = null;
function loadApiSettings() {
  try { return JSON.parse(fs.readFileSync(apiFile, "utf8")) || {}; } catch { return {}; }
}
function encryptSecret(secret) {
  const s = String(secret ?? "");
  if (!s) return "";
  if (safeStorage.isEncryptionAvailable()) return "enc:" + safeStorage.encryptString(s).toString("base64");
  return "raw:" + Buffer.from(s, "utf8").toString("base64");
}
function decryptSecret(stored) {
  const s = String(stored ?? "");
  if (!s) return "";
  try {
    if (s.startsWith("enc:")) return safeStorage.decryptString(Buffer.from(s.slice(4), "base64"));
    if (s.startsWith("raw:")) return Buffer.from(s.slice(4), "base64").toString("utf8");
  } catch { /* keychain changed → treat as missing */ }
  return "";
}
// What the renderer may see: never the secret itself.
function publicApiSettings() {
  const cfg = loadApiSettings();
  return {
    clientId: cfg.clientId || "",
    env: cfg.env === "sandbox" ? "sandbox" : "production",
    hasSecret: !!decryptSecret(cfg.secret),
    lastScan: cfg.lastScan || null,
  };
}
function saveApiSettings(patch) {
  const next = { ...loadApiSettings() };
  if (typeof patch?.clientId === "string") next.clientId = patch.clientId.trim();
  if (patch?.env) next.env = patch.env === "sandbox" ? "sandbox" : "production";
  // an empty secret in the form means "keep the one already stored"
  if (typeof patch?.clientSecret === "string" && patch.clientSecret.trim()) next.secret = encryptSecret(patch.clientSecret.trim());
  if (patch?.clear) { next.clientId = ""; next.secret = ""; }
  if (patch?.lastScan !== undefined) next.lastScan = patch.lastScan;
  try { fs.writeFileSync(apiFile, JSON.stringify(next, null, 2)); } catch (e) { console.error("Failed to save API settings:", e); }
  return publicApiSettings();
}
function makeClient(override) {
  const cfg = loadApiSettings();
  return new WalmartClient({
    clientId: override?.clientId?.trim() || cfg.clientId,
    clientSecret: override?.clientSecret?.trim() || decryptSecret(cfg.secret),
    env: override?.env || cfg.env,
  });
}
async function testApi(override) {
  try {
    const r = await makeClient(override).testConnection();
    return { ok: true, host: r.host, items: r.items };
  } catch (e) {
    return { error: e.message || String(e) };
  }
}
// Pricing Insights for the Market scan: one batched pull for every SKU.
let insightsRunning = false;
async function marketInsights(skus) {
  if (insightsRunning) return { error: "A Walmart API scan is already running." };
  insightsRunning = true;
  try {
    const client = makeClient();
    const { bySku, missing } = await client.pricingInsights(Array.isArray(skus) ? skus : [], (done, total) => {
      try { win?.webContents.send("api:progress", { done, total }); } catch { /* window gone */ }
    });
    const at = Date.now();
    saveApiSettings({ lastScan: at });
    return { ok: true, bySku, missing, at, host: client.host };
  } catch (e) {
    return { error: e.message || String(e), status: e.status || 0 };
  } finally {
    insightsRunning = false;
  }
}

// ---- Linnworks stock (Market tab) ----------------------------------------------
// How much stock Linnworks holds for each SKU, read through the Linnworks API
// (linnworks.js). Read-only: nothing in Linnworks is changed. The three keys live in
// userData/linnworks.json, the Application Secret and the Token encrypted like the
// Walmart secret; the renderer only learns whether they are stored. The last answer
// is kept in userData/linnworks-stock.json so the numbers show right away at the next
// launch, and the start of Linnworks' own answer in linnworks-debug.json, for checking
// the reader against the real thing.
let lwFile = null;
let lwStockFile = null;
let lwRunning = null;
const lwEvery = (v) => (Number(v) >= 5 && Number(v) <= 240 ? Math.round(Number(v)) : 15);
const lwLowAt = (v) => (Number(v) >= 0 && Number(v) <= 9999 ? Math.round(Number(v)) : 0);
function loadLw() {
  try { return JSON.parse(fs.readFileSync(lwFile, "utf8")) || {}; } catch { return {}; }
}
// What the renderer may see: never the secret or the token themselves.
function publicLw() {
  const cfg = loadLw();
  return { appId: cfg.appId || "", hasSecret: !!decryptSecret(cfg.secret), hasToken: !!decryptSecret(cfg.token),
    auto: cfg.auto !== false, everyMin: lwEvery(cfg.everyMin), lowAt: lwLowAt(cfg.lowAt) };
}
function saveLw(patch) {
  const next = { ...loadLw() };
  if (typeof patch?.appId === "string") next.appId = patch.appId.trim();
  // an empty secret or token in the form means "keep the one already stored"
  if (typeof patch?.appSecret === "string" && patch.appSecret.trim()) next.secret = encryptSecret(patch.appSecret.trim());
  if (typeof patch?.token === "string" && patch.token.trim()) next.token = encryptSecret(patch.token.trim());
  if (typeof patch?.auto === "boolean") next.auto = patch.auto;
  if (patch?.everyMin !== undefined) next.everyMin = lwEvery(patch.everyMin);
  if (patch?.lowAt !== undefined) next.lowAt = lwLowAt(patch.lowAt);
  if (patch?.clear) {
    next.appId = ""; next.secret = ""; next.token = "";
    try { fs.rmSync(lwStockFile, { force: true }); } catch { /* nothing kept */ } // another account's numbers must not stay on screen
    try { fs.rmSync(path.join(app.getPath("userData"), "linnworks-channel-skus.json"), { force: true }); } catch { /* nothing kept */ }
  }
  try { fs.writeFileSync(lwFile, JSON.stringify(next, null, 2)); } catch (e) { console.error("Failed to save Linnworks settings:", e); }
  return publicLw();
}
function lwClient(override) {
  const cfg = loadLw();
  return new LinnworksClient({
    appId: override?.appId?.trim() || cfg.appId,
    appSecret: override?.appSecret?.trim() || decryptSecret(cfg.secret),
    token: override?.token?.trim() || decryptSecret(cfg.token),
  });
}
async function testLw(override, skus) {
  try {
    const r = await lwClient(override).testConnection(Array.isArray(skus) ? skus : []);
    return { ok: true, asked: r.asked, found: r.found };
  } catch (e) {
    return { error: e.message || String(e) };
  }
}
function loadLwStock() {
  try { const d = JSON.parse(fs.readFileSync(lwStockFile, "utf8")); if (d && d.bySku && typeof d.bySku === "object") return d; } catch { /* none kept */ }
  return { at: 0, bySku: {}, missing: [], error: null, errorAt: null };
}
// Stock for the given Linnworks SKUs. A failed read keeps the last good numbers and records why.
function refreshLwStock(skus) {
  if (lwRunning) return lwRunning;
  lwRunning = (async () => {
    const prev = loadLwStock();
    try {
      const chanFile = path.join(app.getPath("userData"), "linnworks-channel-skus.json");
      let channelIndex = null;
      try { channelIndex = JSON.parse(fs.readFileSync(chanFile, "utf8")); } catch { /* not built yet */ }
      const r = await lwClient().stock(skus, { channelIndex });
      if (r.channelIndex && r.channelIndex !== channelIndex) {
        try { fs.writeFileSync(chanFile, JSON.stringify(r.channelIndex)); } catch (e) { console.error("Failed to save Linnworks channel SKUs:", e); }
      }
      const data = { at: Date.now(), bySku: r.bySku, missing: r.missing, error: null, errorAt: null };
      try { fs.writeFileSync(lwStockFile, JSON.stringify(data)); } catch (e) { console.error("Failed to save Linnworks stock:", e); }
      const ci = r.channelIndex;
      try { fs.writeFileSync(path.join(app.getPath("userData"), "linnworks-debug.json"), JSON.stringify({ at: new Date().toISOString(), version: app.getVersion(), counts: { asked: skus.length, found: Object.keys(r.bySku).length, viaChannelSku: r.viaChannel, missing: r.missing.length }, channelIndex: ci ? { builtAt: new Date(ci.at).toISOString(), items: ci.items, channelSkus: ci.rows, sample: ci.sample } : null, raw: r.raw }, null, 2)); } catch { /* best effort */ }
      return { ok: true, ...data };
    } catch (e) {
      const data = { ...prev, error: e.message || String(e), errorAt: Date.now() };
      try { fs.writeFileSync(lwStockFile, JSON.stringify(data)); } catch { /* keep going */ }
      return { ...data, ok: false };
    } finally {
      lwRunning = null;
    }
  })();
  return lwRunning;
}

// ---- Amazon (Market tab) ---------------------------------------------------
// A second hidden view reads amazon.com product pages for the Amazon listings
// linked to a SKU: buy box price, Prime, seller, other-offer count. A robot
// check is reported as { robot: true }; the view can then be shown docked so
// the user passes it once (amazonShow) — the session is shared, so later
// reads go through.
const AMZ_SCRIPT = `(() => {
  const num = (s) => { const m = String(s ?? "").replace(/,/g, "").match(/\\d+(?:\\.\\d{1,2})?/); return m ? Number(m[0]) : null; };
  const ok = (n) => typeof n === "number" && Number.isFinite(n) && n > 0;
  const text = document.body?.innerText || "";
  if (/Robot Check/i.test(document.title) || document.querySelector('form[action*="validateCaptcha"]') || /Enter the characters you see below|Type the characters you see/i.test(text)) return { robot: true };
  const title = (document.getElementById("productTitle")?.textContent || document.title.replace(/\\s*[:|-]\\s*Amazon\\.com.*$/i, "")).replace(/\\s+/g, " ").trim().slice(0, 120);
  let price = null;
  const sels = ['#corePriceDisplay_desktop_feature_div .priceToPay .a-offscreen', '#corePriceDisplay_desktop_feature_div .a-price .a-offscreen',
    '#corePrice_feature_div .a-price .a-offscreen', '#apex_desktop .priceToPay .a-offscreen', '#apex_desktop .a-price .a-offscreen',
    '#price_inside_buybox', '#newBuyBoxPrice', '#priceblock_ourprice', '#priceblock_dealprice', '#sns-base-price',
    '#buybox .a-price .a-offscreen', '#desktop_buybox .a-price .a-offscreen', '#tp_price_block_total_price_ww .a-offscreen'];
  for (const sel of sels) { const el = document.querySelector(sel); const p = num(el?.textContent); if (ok(p)) { price = p; break; } }
  const unavailable = /Currently unavailable/i.test(document.querySelector('#availability')?.textContent || "") || !!document.querySelector('#outOfStock');
  const prime = !!document.querySelector('#buybox i.a-icon-prime, #desktop_buybox i.a-icon-prime, #apex_desktop i.a-icon-prime, #primeExclusiveBuyBox, #deliveryBlockMessage i.a-icon-prime, [aria-label="Prime"]');
  let seller = null;
  const sEl = document.querySelector('#sellerProfileTriggerId') || document.querySelector('#merchantInfoFeature_feature_div .offer-display-feature-text-message') || document.querySelector('#merchant-info a') || document.querySelector('#merchant-info');
  if (sEl) seller = sEl.textContent.replace(/^\\s*Sold by\\s*/i, "").replace(/\\s+/g, " ").trim().slice(0, 60);
  if (!seller) { const m = /Sold by\\s+([^\\n]{2,60}?)(?:\\n|$)/i.exec(text); if (m) seller = m[1].trim(); }
  let offers = null;
  const oEl = document.querySelector('#olpLinkWidget_feature_div, #olp-upd-new, #dynamic-aod-ingress-box, #moreBuyingChoices_feature_div, #olp_feature_div');
  const om = /New\\s*\\((\\d+)\\)|\\((\\d+)\\)\\s*from|(\\d+)\\s+(?:new\\s+)?(?:offers?|sellers?)/i.exec(oEl?.textContent || "");
  if (om) offers = Number(om[1] || om[2] || om[3]);
  let sold = null;
  const sEl2 = document.querySelector('#social-proofing-faceout-title-text, #socialProofingAsinFaceout_feature_div, [id^="social-proofing"]');
  const sm = /(\\d[\\d,.]*\\s*[Kk]?\\+?)\\s+bought in (?:the )?past month/i.exec(sEl2?.textContent || "") || /(\\d[\\d,.]*\\s*[Kk]?\\+?)\\s+bought in (?:the )?past month/i.exec(text);
  if (sm) sold = sm[1].replace(/\\s+/g, "").toUpperCase();
  return { price: ok(price) ? price : null, title, prime, seller, offers, unavailable, sold };
})()`;
const amazonUrl = (asin) => `https://www.amazon.com/dp/${encodeURIComponent(asin)}?th=1&psc=1`;
function ensureAmazon() {
  if (!panes.amazon) panes.amazon = makePane("amazon");
  return panes.amazon;
}
// Load a URL in a view and resolve once it finishes (or fails, or 20 s pass).
function loadAndWait(v, url) {
  return new Promise((resolve) => {
    let done = false;
    const fin = () => { if (done) return; done = true; clearTimeout(t); v.webContents.removeListener("did-finish-load", fin); v.webContents.removeListener("did-fail-load", fin); resolve(); };
    const t = setTimeout(fin, 20000);
    v.webContents.once("did-finish-load", fin);
    v.webContents.once("did-fail-load", fin);
    v.webContents.loadURL(url).catch(() => fin());
  });
}
async function amazonRead(asin) {
  asin = String(asin ?? "").trim();
  if (!/^[A-Z0-9]{10}$/i.test(asin)) return { asin, error: "not an ASIN" };
  const v = ensureAmazon();
  v.__asin = asin;
  await loadAndWait(v, amazonUrl(asin));
  let last = null;
  for (const ms of [400, 1200, 2500, 4500]) {
    await wait(ms);
    if (v.__asin !== asin || v.webContents.isDestroyed()) return null;
    try { last = await v.webContents.executeJavaScript(AMZ_SCRIPT, true); } catch { last = null; }
    if (last && (last.robot || last.price)) break;
  }
  return { asin, ...(last || {}), readAt: Date.now() };
}
let amazonShown = false;
function amazonShow(asin, b) {
  const v = ensureAmazon();
  if (asin && v.__asin !== asin) { v.__asin = asin; v.webContents.loadURL(amazonUrl(asin)).catch(() => {}); }
  else if (!v.webContents.getURL()) v.webContents.loadURL("https://www.amazon.com/").catch(() => {});
  v.setBounds(viewRect(b));
  v.setVisible(true);
  amazonShown = true;
  return true;
}
function amazonHide() {
  amazonShown = false;
  panes.amazon?.setVisible(false);
  return true;
}

function paneHide() {
  paneWanted = false;
  activePane = null;
  for (const [k, v] of Object.entries(panes)) { if (k !== "amazon" || !amazonShown) v?.setVisible(false); }
  return true;
}
function paneZoomBy(dir) {
  paneZoom = dir === 0 ? 1 : Math.min(1.5, Math.max(0.4, Math.round((paneZoom + dir * 0.05) * 100) / 100));
  for (const v of Object.values(panes)) {
    try { v?.webContents.setZoomFactor(paneZoom); } catch { /* view gone */ }
  }
  hiddenWorkers().forEach(sizeHidden);
  saveUi({ paneZoom });
  return paneZoom;
}

// Something needs the user while they may be looking elsewhere (a scan paused by a robot
// check): a desktop notification that brings the window forward when clicked, and, while the
// window isn't in front, a flashing taskbar button (a bouncing Dock icon on macOS).
const liveNotes = new Set(); // a notification that is collected before it is clicked never reports the click
function notifyUser({ title, body } = {}) {
  title = String(title ?? "").slice(0, 120);
  body = String(body ?? "").slice(0, 400);
  if (!title) return false;
  let shown = false;
  try {
    if (Notification.isSupported()) {
      const n = new Notification({ title, body });
      liveNotes.add(n);
      n.on("click", () => { try { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } catch { /* window gone */ } });
      n.on("close", () => liveNotes.delete(n));
      n.on("failed", () => liveNotes.delete(n));
      n.show();
      shown = true;
    }
  } catch (e) { console.error("Failed to show a notification:", e); }
  try {
    if (win && !win.isFocused()) {
      if (process.platform === "darwin") app.dock?.bounce("critical");
      else { win.flashFrame(true); win.once("focus", () => { try { win.flashFrame(false); } catch { /* window gone */ } }); }
    }
  } catch { /* window gone */ }
  return shown;
}

// ---- updates ---------------------------------------------------------------
// New versions are published as GitHub Releases by the release workflow.
// Windows: electron-updater fetches latest.yml from the release, downloads the
// installer in the background and swaps the app on restart.
// macOS: the build is unsigned, so Squirrel/electron-updater can't be used and
// a .dmg downloaded in the browser gets Gatekeeper's "unidentified developer"
// stop every time. Instead the app downloads the release's .zip itself (files
// an app fetches directly carry no quarantine flag), unpacks it with ditto,
// and on "Restart to update" a small shell script swaps the bundle in place
// once the app has quit, then reopens it. If any of that isn't possible
// (running from the .dmg, download blocked), the .dmg link is offered.
const RELEASES_API = "https://api.github.com/repos/amiablet21/walmart-listing-browser/releases/latest";
const RELEASES_PAGE = "https://github.com/amiablet21/walmart-listing-browser/releases/latest";
const { execFile, spawn } = require("child_process");
let updateState = { state: "idle", current: app.getVersion() };
function pushUpdate(patch) {
  updateState = { ...updateState, ...patch, current: app.getVersion() };
  try { win?.webContents.send("update:state", updateState); } catch { /* window gone */ }
  return updateState;
}
const semver = (v) => String(v ?? "").replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
function isNewer(a, b) { // a > b ?
  const [x, y] = [semver(a), semver(b)];
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;
autoUpdater.logger = null;
autoUpdater.on("update-available", (info) => pushUpdate({ state: "available", version: info.version }));
autoUpdater.on("update-not-available", () => pushUpdate({ state: "none" }));
autoUpdater.on("download-progress", (p) => pushUpdate({ state: "downloading", percent: Math.round(p.percent) }));
autoUpdater.on("update-downloaded", (info) => pushUpdate({ state: "ready", version: info.version }));
autoUpdater.on("error", (e) => pushUpdate({ state: "error", message: e?.message || String(e) }));

async function checkGithubRelease() {
  const res = await fetch(RELEASES_API, { headers: { "User-Agent": "walmart-listing-browser", Accept: "application/vnd.github+json" } });
  if (!res.ok) throw new Error(`GitHub responded ${res.status}`);
  const rel = await res.json();
  const version = String(rel.tag_name || "").replace(/^v/, "");
  const assets = rel.assets || [];
  const dmg = assets.find((a) => /\.dmg$/i.test(a.name));
  const zip = assets.find((a) => /-mac\.zip$|-universal\.zip$|\.zip$/i.test(a.name) && !/win/i.test(a.name));
  return { version, url: dmg?.browser_download_url || rel.html_url || RELEASES_PAGE, zipUrl: zip?.browser_download_url || null };
}

// The running .app bundle (…/Walmart Listing Browser.app), or null outside one.
function macAppBundle() {
  const m = /^(.*?\.app)\/Contents\//.exec(process.execPath);
  return m ? m[1] : null;
}
// Can this install swap itself? Not from the mounted .dmg (read-only) and not
// without a bundle at all (dev run).
function macCanSelfUpdate() {
  const bundle = macAppBundle();
  if (!bundle || bundle.startsWith("/Volumes/")) return false;
  try { fs.accessSync(path.dirname(bundle), fs.constants.W_OK); return true; } catch { return false; }
}

async function checkForUpdates(manual = false) {
  if (!app.isPackaged) return pushUpdate({ state: "none", manual, dev: true });
  pushUpdate({ state: "checking", manual });
  try {
    if (process.platform === "win32") {
      const r = await autoUpdater.checkForUpdates();
      // the event handlers above push the resulting state; echo it back
      const version = r?.updateInfo?.version;
      return pushUpdate(version && isNewer(version, app.getVersion())
        ? { state: "available", version, manual } : { state: "none", manual });
    }
    const { version, url, zipUrl } = await checkGithubRelease();
    const canSelfUpdate = process.platform === "darwin" && !!zipUrl && macCanSelfUpdate();
    return pushUpdate(isNewer(version, app.getVersion())
      ? { state: "available", version, url, zipUrl, canSelfUpdate, manual } : { state: "none", manual });
  } catch (e) {
    return pushUpdate({ state: "error", message: e?.message || String(e), manual });
  }
}

// Stream a URL to a file, following redirects, reporting percent.
async function downloadFile(url, dest, onPercent) {
  const res = await fetch(url, { headers: { "User-Agent": "walmart-listing-browser" }, redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`download failed (${res.status})`);
  const total = Number(res.headers.get("content-length")) || 0;
  let got = 0, lastPct = -1;
  const out = fs.createWriteStream(dest);
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.write(Buffer.from(value));
    got += value.length;
    if (total) { const pct = Math.floor((got / total) * 100); if (pct !== lastPct) { lastPct = pct; onPercent(pct); } }
  }
  await new Promise((resolve, reject) => { out.on("error", reject); out.end(resolve); });
}
const run = (cmd, args) => new Promise((resolve, reject) =>
  execFile(cmd, args, { maxBuffer: 1 << 24 }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout))));

let macUpdate = null; // { version, newApp } once unpacked
async function downloadMacUpdate() {
  const { version, zipUrl } = updateState;
  const dir = path.join(app.getPath("temp"), "walmart-listing-browser-update", version);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const zipPath = path.join(dir, "update.zip");
  pushUpdate({ state: "downloading", percent: 0, version });
  await downloadFile(zipUrl, zipPath, (percent) => pushUpdate({ state: "downloading", percent, version }));
  await run("/usr/bin/ditto", ["-x", "-k", zipPath, dir]); // keeps the bundle structure and permissions
  const appName = fs.readdirSync(dir).find((n) => n.endsWith(".app"));
  if (!appName) throw new Error("the downloaded build has no .app inside");
  const newApp = path.join(dir, appName);
  try { await run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", newApp]); } catch { /* none set */ }
  if (!fs.existsSync(path.join(newApp, "Contents", "MacOS"))) throw new Error("the downloaded build looks incomplete");
  macUpdate = { version, newApp };
  pushUpdate({ state: "ready", version });
}
async function downloadUpdate() {
  if (process.platform === "darwin" && updateState.state === "available" && updateState.canSelfUpdate) {
    try { await downloadMacUpdate(); }
    catch (e) { pushUpdate({ state: "error", message: `${e?.message || e}. Use the .dmg instead.`, fromDownload: true }); }
    return updateState;
  }
  if (process.platform !== "win32") {
    shell.openExternal(updateState.url || RELEASES_PAGE);
    return updateState;
  }
  pushUpdate({ state: "downloading", percent: 0 });
  try { await autoUpdater.downloadUpdate(); } catch (e) { pushUpdate({ state: "error", message: e?.message || String(e), fromDownload: true }); }
  return updateState;
}
// Swap the bundle after this process exits: a detached shell script waits for
// our PID to go away, replaces the old app with the new one and reopens it.
function installMacUpdate() {
  const dest = macAppBundle();
  if (!macUpdate || !dest) return false;
  const script = path.join(path.dirname(macUpdate.newApp), "swap.sh");
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(script, `#!/bin/sh
PID=${process.pid}
i=0
while kill -0 "$PID" 2>/dev/null && [ $i -lt 100 ]; do sleep 0.3; i=$((i+1)); done
DEST=${q(dest)}
NEW=${q(macUpdate.newApp)}
BAK="$DEST.previous"
rm -rf "$BAK"
mv "$DEST" "$BAK" 2>/dev/null
if mv "$NEW" "$DEST" 2>/dev/null || /usr/bin/ditto "$NEW" "$DEST"; then
  rm -rf "$BAK"
else
  mv "$BAK" "$DEST" 2>/dev/null
fi
/usr/bin/xattr -dr com.apple.quarantine "$DEST" 2>/dev/null
sleep 0.5
/usr/bin/open "$DEST"
`, { mode: 0o755 });
  const child = spawn("/bin/sh", [script], { detached: true, stdio: "ignore" });
  child.unref();
  setTimeout(() => app.quit(), 150);
  return true;
}
function installUpdate() {
  if (process.platform === "win32" && updateState.state === "ready") {
    setImmediate(() => autoUpdater.quitAndInstall(false, true));
    return true;
  }
  if (process.platform === "darwin" && updateState.state === "ready" && installMacUpdate()) return true;
  shell.openExternal(updateState.url || RELEASES_PAGE);
  return false;
}
const UPDATE_EVERY = 4 * 60 * 60 * 1000;

// ---- app lifecycle ---------------------------------------------------------
// Own taskbar identity (icon grouping, notifications) instead of Electron's.
app.setAppUserModelId("com.imrantursun.walmart-listing-browser");

app.whenReady().then(() => {
  dataFile = path.join(app.getPath("userData"), "items.json");
  uiFile = path.join(app.getPath("userData"), "ui.json");
  apiFile = path.join(app.getPath("userData"), "api.json");
  bbxFile = path.join(app.getPath("userData"), "buybox.json");
  incFile = path.join(app.getPath("userData"), "incentives.json");
  rprFile = path.join(app.getPath("userData"), "repricer.json");
  lwFile = path.join(app.getPath("userData"), "linnworks.json");
  lwStockFile = path.join(app.getPath("userData"), "linnworks-stock.json");
  const savedZoom = loadUi().paneZoom;
  if (Number.isFinite(savedZoom)) paneZoom = Math.min(1.5, Math.max(0.4, savedZoom));

  ipcMain.handle("items:list", () => loadItems());
  ipcMain.handle("items:save", (_e, items) => saveItems(Array.isArray(items) ? items : []));
  ipcMain.handle("listing:show", (_e, { itemId, bounds, mode }) => paneShow(itemId, bounds, mode));
  ipcMain.handle("listing:hide", () => paneHide());
  ipcMain.handle("listing:prefetch", (_e, itemId) => panePrefetch(itemId));
  ipcMain.handle("listing:offers", (_e, itemId) => paneOffers(itemId));
  ipcMain.handle("market:readWalmart", (_e, itemId, opts) => marketReadWalmart(itemId, opts || {}));
  ipcMain.handle("market:trimAgents", (_e, keep) => trimScanAgents(keep));
  ipcMain.handle("app:notify", (_e, o) => notifyUser(o));
  ipcMain.handle("market:showSnapshot", (_e, itemId) => showSnapshot(itemId));
  ipcMain.handle("market:readAmazon", (_e, asin) => amazonRead(asin));
  ipcMain.handle("market:showAmazon", (_e, { asin, bounds }) => amazonShow(asin, bounds));
  ipcMain.handle("market:hideAmazon", () => amazonHide());
  ipcMain.handle("market:openAmazon", (_e, asin) => shell.openExternal(amazonUrl(asin)));
  ipcMain.handle("market:insights", (_e, skus) => marketInsights(skus));
  ipcMain.handle("market:importLinnworks", () => importLinnworks());
  ipcMain.handle("rpr:get", () => rprPublic());
  ipcMain.handle("rpr:read", (_e, skus) => rprRead(skus));
  ipcMain.handle("rpr:send", (_e, items, opts) => rprSend(items, { test: !!opts?.test, restore: !!opts?.restore }));
  ipcMain.handle("rpr:importFile", (_e, opts) => rprImportFile(opts || {}));
  ipcMain.handle("rpr:applyFeed", (_e, feedId) => rprApplyFeed(String(feedId ?? "")));
  ipcMain.handle("rpr:feed", (_e, feedId) => rprFeed(feedId));
  ipcMain.handle("rpr:setTest", (_e, patch) => rprSetTest(patch));
  ipcMain.handle("rpr:showFiles", () => { const f = path.join(app.getPath("userData"), "repricer-debug.json"); if (fs.existsSync(f)) shell.showItemInFolder(f); else shell.openPath(app.getPath("userData")); return true; });
  ipcMain.handle("inc:get", () => ({ ...loadIncentives(), running: !!incRunning }));
  ipcMain.handle("inc:refresh", () => refreshIncentives());
  ipcMain.handle("bbx:get", () => ({ settings: publicBbx() }));
  ipcMain.handle("bbx:save", (_e, patch) => saveBbx(patch));
  ipcMain.handle("bbx:newScan", () => newScan());
  ipcMain.handle("bbx:writeExport", (_e, payload) => writeBuyBoxExport(payload));
  ipcMain.handle("bbx:pickFolder", () => pickExportFolder());
  ipcMain.handle("bbx:openShot", (_e, file) => { const f = shotPath(file); if (f) shell.openPath(f); return !!f; });
  ipcMain.handle("comp:get", () => compLoad());
  ipcMain.handle("comp:open", (_e, url) => { try { const u = new URL(String(url)); if (u.protocol === "https:" && /(^|\.)walmart\.com$/i.test(u.hostname)) { shell.openExternal(u.href); return true; } } catch { /* not a link */ } return false; });
  ipcMain.handle("comp:read", (_e, p) => compRead(p || {}));
  ipcMain.handle("comp:stop", () => { compStopFlag = true; return true; });
  ipcMain.handle("comp:forget", (_e, key) => { const d = compLoad(); delete d.sellers[String(key ?? "").toLowerCase()]; compSave(d); return d; });
  ipcMain.handle("comp:diag", () => { try { return fs.readFileSync(path.join(app.getPath("userData"), "competitor-debug.json"), "utf8"); } catch { return ""; } });
  // Diagnostics for one listing: the app and system, and whatever the scan kept beside its picture.
  ipcMain.handle("bbx:diag", (_e, file) => {
    const out = { app: app.getVersion(), platform: process.platform, arch: process.arch, system: require("os").release(), electron: process.versions.electron };
    const f = shotPath(file);
    if (f) {
      const read = (ext) => { try { return JSON.parse(fs.readFileSync(f.replace(/\.png$/i, ext), "utf8")); } catch { return null; } };
      try { out.picture = { file: path.basename(f), bytes: fs.statSync(f).size, size: nativeImage.createFromPath(f).getSize() }; } catch { /* unreadable */ }
      out.blankDebug = read(".blank-debug.json");
      out.panelDebug = read(".debug.json");
    }
    return out;
  });
  ipcMain.handle("bbx:showShot", (_e, file) => { const f = shotPath(file); if (f) shell.showItemInFolder(f); return !!f; });
  ipcMain.handle("bbx:openExportFolder", () => { const d = publicBbx().exportFolder; try { fs.mkdirSync(d, { recursive: true }); } catch { /* shown as is */ } return shell.openPath(d); });
  ipcMain.handle("api:getSettings", () => publicApiSettings());
  ipcMain.handle("api:saveSettings", (_e, patch) => saveApiSettings(patch));
  ipcMain.handle("api:test", (_e, override) => testApi(override));
  ipcMain.handle("api:openKeys", () => shell.openExternal("https://developer.walmart.com/account/generate-key"));
  ipcMain.handle("api:openDocs", () => shell.openExternal("https://developer.walmart.com/us-marketplace/reference/pricinginsights"));
  ipcMain.handle("stk:get", () => ({ settings: publicLw(), stock: loadLwStock(), running: !!lwRunning }));
  ipcMain.handle("stk:save", (_e, patch) => saveLw(patch));
  ipcMain.handle("stk:test", (_e, override, skus) => testLw(override, skus));
  ipcMain.handle("stk:refresh", (_e, skus) => refreshLwStock(Array.isArray(skus) ? skus.map((x) => String(x ?? "")).slice(0, 5000) : []));
  ipcMain.handle("stk:openGuide", () => shell.openExternal("https://apidocs.linnworks.net/docs/system-integration-setup"));
  ipcMain.handle("listing:zoom", (_e, dir) => paneZoomBy(dir));
  ipcMain.on("ui:frame", (_e, dark) => { frameDark = !!dark; applyFrame(); });
  ipcMain.handle("listing:openExternal", (_e, itemId) =>
    shell.openExternal(`https://www.walmart.com/ip/${encodeURIComponent(itemId)}`));
  ipcMain.handle("clip:read", () => clipboard.readText());
  ipcMain.handle("clip:write", (_e, t) => { clipboard.writeText(String(t ?? "")); return true; });
  ipcMain.handle("sheet:import", () => importSheet());
  ipcMain.handle("sheet:importCosts", () => importCosts());
  ipcMain.handle("sheet:template", () => saveImportTemplate());
  ipcMain.handle("sheet:export", (_e, payload) => exportSheet(payload));
  ipcMain.handle("sheet:exportRepricer", (_e, payload) => exportRepricer(payload));
  ipcMain.handle("sheet:exportIncentive", (_e, payload) => exportIncentive(payload));
  ipcMain.handle("listing:price", () => lastPrice);
  ipcMain.handle("update:check", (_e, manual) => checkForUpdates(!!manual));
  ipcMain.handle("update:download", () => downloadUpdate());
  ipcMain.handle("update:install", () => installUpdate());
  ipcMain.handle("update:state", () => updateState);
  ipcMain.handle("app:version", () => app.getVersion());

  createWindow();
  // quiet check shortly after launch, then every few hours while running
  setTimeout(() => checkForUpdates(false), 8000);
  setInterval(() => { if (updateState.state !== "downloading" && updateState.state !== "ready") checkForUpdates(false); }, UPDATE_EVERY);
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
