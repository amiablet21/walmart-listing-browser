// Builds term-dark.css: the terminal look in dark navy.
//
// The dark terminal is the terminal look with other colours and nothing else,
// so it is not written by hand: every rule in theme.css and app.css that sets a
// colour gets a twin under body.term.dark with that colour moved to the dark
// side (light surfaces become dark navy, dark text becomes light, lines dim;
// the blue bar, the tags and other strong fills stay as they are).
//
// Run again after changing colours in theme.css or app.css:
//     node tools/make-term-dark.js
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");

// ---- colours -----------------------------------------------------------------------------------
const NAMED = { white: [255, 255, 255, 1], black: [0, 0, 0, 1] };
function parseColor(c) {
  c = c.trim().toLowerCase();
  if (NAMED[c]) return NAMED[c].slice();
  let m = /^#([0-9a-f]{3,8})$/.exec(c);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((x) => x + x).join("");
    if (h.length !== 6 && h.length !== 8) return null;
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1];
  }
  m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(c);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] == null ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : Number(m[4])];
  return null;
}
function toHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  let h = 0, s = 0;
  if (d) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60;
  }
  return [h, s, l];
}
function fromHsl(h, s, l) {
  const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
  return [f(0), f(8), f(4)];
}
const NAVY = 225;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const bluish = (h) => h >= 195 && h <= 255;
// kind: "bg" (a surface), "line" (a border, an outline, a shadow) or "text"
function mapColor(src, kind) {
  const c = parseColor(src);
  if (!c || c[3] === 0) return src;
  const [h, s, l] = toHsl(c);
  let out = null;
  if (kind === "bg") {
    if (l >= 0.55) { // a light surface turns dark: the whiter it was, the darker it gets
      const tinted = s >= 0.45 && !bluish(h); // a red, yellow or green tint keeps its hue (warm paper greys do not)
      out = fromHsl(tinted ? h : NAVY, tinted ? Math.min(s, 0.5) * 0.9 : 0.42, clamp(0.075 + (1 - l) * 1.3, 0.075, 0.24));
    }
  } else if (kind === "line") {
    if (l >= 0.55) {
      const tinted = s >= 0.45 && !bluish(h);
      out = fromHsl(tinted ? h : NAVY, tinted ? 0.4 : 0.45, clamp(0.13 + (1 - l) * 1.6, 0.13, 0.36));
    }
  } else if (l < 0.55) { // dark text turns light
    if (s < 0.35 || (bluish(h) && l < 0.3)) { // ink and greys
      const nl = bluish(h) && l < 0.3 ? 0.92 : clamp(0.93 - l * 0.62, 0.6, 0.9);
      out = fromHsl(NAVY, nl > 0.8 ? (bluish(h) && s >= 0.35 ? 1 : 0.6) : 0.3, nl);
    } else { // a coloured word: the same colour, light enough to read
      out = fromHsl(h, bluish(h) ? Math.min(1, s + 0.15) : Math.min(s, 0.62), Math.max(l + 0.25, 0.68));
    }
  }
  if (!out) return src;
  return c[3] < 1 ? `rgba(${out[0]}, ${out[1]}, ${out[2]}, ${Math.round(c[3] * 100) / 100})` : "#" + out.map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
}
const COLOR_RE = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|\b(?:white|black)\b/g;
const KIND = [
  [/^(color|fill|stroke|caret-color|text-decoration(?:-color)?|-webkit-text-fill-color)$/, "text"],
  [/^background(?:-color|-image)?$/, "bg"],
  [/^(border(?:-(?:top|right|bottom|left))?(?:-color)?|outline(?:-color)?|box-shadow|column-rule(?:-color)?)$/, "line"],
];
// Every declaration of a colour property is carried over, changed or not ("none", "0" and
// a kept blue included): the twins then win and lose against each other exactly as the
// rules they come from do. Leaving the unchanged ones out let a plainer rule's twin beat
// a more exact rule that had nothing to change (the selected row lost its blue that way).
function mapDecl(prop, value) {
  const k = KIND.find(([re]) => re.test(prop));
  if (!k) return null;
  return value.replace(COLOR_RE, (m) => mapColor(m, k[1]));
}
// the kit's variables, by what they are used for
const VAR_KIND = { bg: "bg", "sidebar-bg": "bg", card: "bg", "card-2": "bg", elevated: "bg", "input-bg": "bg", "accent-tint": "bg",
  line: "line", "line-soft": "line", input: "line", "chart-grid": "line", "chart-zero": "line",
  ink: "text", "ink-soft": "text", muted: "text", faint: "text", "chart-axis": "text", green: "text", red: "text", amber: "text", blue: "text", purple: "text", orange: "text", pink: "text" };

// ---- a small reader for the two stylesheets ----------------------------------------------------
function blocks(css) { // → [{ head, body }] at one nesting level
  const out = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf("{", i);
    if (open < 0) break;
    let depth = 1, j = open + 1;
    while (j < css.length && depth) { if (css[j] === "{") depth++; else if (css[j] === "}") depth--; j++; }
    out.push({ head: css.slice(i, open).trim(), body: css.slice(open + 1, j - 1) });
    i = j;
  }
  return out;
}
function prefix(sel) {
  sel = sel.trim();
  if (!sel || /^(html|:root)\b/.test(sel)) return null;
  // a terminal rule keeps its edge over the plain rule it corrects
  if (/^body\.term\b/.test(sel)) return sel.replace(/^body\.term/, "body.term.dark.term");
  if (/^body(?![\w-])/.test(sel)) return sel.replace(/^body/, "body.term.dark");
  return "body.term.dark " + sel;
}
function splitSelectors(head) { // commas inside :not(...) / :is(...) stay
  const out = [];
  let depth = 0, cur = "";
  for (const ch of head) {
    if (ch === "(") depth++; else if (ch === ")") depth--;
    if (ch === "," && !depth) { out.push(cur); cur = ""; } else cur += ch;
  }
  out.push(cur);
  return out;
}
function convert(css, indent = "") {
  let out = "";
  for (const b of blocks(css)) {
    if (/^@media|^@supports/.test(b.head)) { const inner = convert(b.body, indent + "  "); if (inner) out += `${indent}${b.head} {\n${inner}${indent}}\n`; continue; }
    if (b.head.startsWith("@")) continue; // fonts, keyframes
    if (/^:root\b/.test(b.head)) {
      const vars = [];
      for (const d of b.body.split(";")) {
        const m = /^\s*--([\w-]+)\s*:\s*(.+?)\s*$/s.exec(d);
        if (!m || !VAR_KIND[m[1]]) continue;
        vars.push(`--${m[1]}: ${m[2].replace(COLOR_RE, (x) => mapColor(x, VAR_KIND[m[1]]))}`);
      }
      if (vars.length) out += `${indent}body.term.dark { ${vars.join("; ")}; }\n`;
      continue;
    }
    const decls = [];
    for (const d of b.body.split(";")) {
      const at = d.indexOf(":");
      if (at < 0) continue;
      const prop = d.slice(0, at).trim().toLowerCase(), value = d.slice(at + 1).trim();
      const v = mapDecl(prop, value);
      if (v != null) decls.push(`${prop}: ${v}`);
    }
    if (!decls.length) continue;
    const sels = splitSelectors(b.head).map(prefix).filter(Boolean);
    if (sels.length) out += `${indent}${sels.join(", ")} { ${decls.join("; ")}; }\n`;
  }
  return out;
}
const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const made = ["theme.css", "app.css"].map((f) => `/* ---- from ${f} ---- */\n` + convert(strip(fs.readFileSync(path.join(root, f), "utf8")))).join("\n");
const hand = fs.readFileSync(path.join(__dirname, "term-dark-extra.css"), "utf8");
fs.writeFileSync(path.join(root, "term-dark.css"),
  `/* The terminal look in dark navy. MADE BY tools/make-term-dark.js from theme.css and app.css:\n   do not edit by hand — change tools/term-dark-extra.css (the hand-written end of this file) or the maker, and run it again. */\n\n${made}\n/* ---- by hand (tools/term-dark-extra.css) ---- */\n${hand}`);
console.log("term-dark.css:", made.split("\n").length, "made rules,", Math.round(fs.statSync(path.join(root, "term-dark.css")).size / 1024), "KB");
