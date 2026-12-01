// Builds term-dark.css: the terminal look in dark colours (the "charcoal" look below).
//
// The dark terminal is the terminal look with other colours and nothing else,
// so it is not written by hand: every rule in theme.css and app.css that sets a
// colour gets a twin under body.term.dark with that colour moved to the dark
// side (light surfaces become dark, dark text becomes light, lines dim; the app's
// blue becomes the look's accent; the red, green and amber tags stay as they are).
//
// Run again after changing colours in theme.css or app.css:
//     node tools/make-term-dark.js
// To try another look without touching the app's file:
//     node tools/make-term-dark.js slate /tmp/slate.css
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
// ---- the dark looks ----------------------------------------------------------------------------
// hue + bgS: the tone of every surface.  bg / line: lightness as [darkest, slope, lightest]:
// the whiter a surface was, the darker it gets.  ink: [dimmest, brightest] text.
// fill: what the app's blue becomes where it fills (buttons, tags, the selected row).
// link: blue words.  bar: the header bars.  sel: the selected row (left out = fill).
// The app ships "workbench": the dark colours of the Workbench layout (workbench.css), so the
// screens still drawn the older way (the price list, Competitors, the pop-up boxes) match it.
// Before it: navy (v0.14.0, not liked), then charcoal (v0.14.2). The others are kept so a swap is one word.
const PALETTES = {
  navy: { hue: 225, bgS: 0.42, bg: [0.075, 1.3, 0.24], lineS: 0.45, line: [0.13, 1.6, 0.36], ink: [0.6, 0.92], inkS: 0.6, inkS2: 1, mutS: 0.3, keepBlue: true },
  charcoal: { hue: 220, bgS: 0.05, bg: [0.105, 1.15, 0.24], lineS: 0.05, line: [0.19, 1.4, 0.36], ink: [0.58, 0.9], inkS: 0.05, inkS2: 0.08, mutS: 0.05,
    fill: [214, 0.62, 0.44], link: [213, 0.85, 0.72], bar: [220, 0.05, 0.17], sel: [214, 0.5, 0.3] },
  slate: { hue: 213, bgS: 0.14, bg: [0.155, 1.0, 0.29], lineS: 0.12, line: [0.25, 1.2, 0.4], ink: [0.56, 0.8], inkS: 0.16, inkS2: 0.2, mutS: 0.12,
    fill: [215, 0.52, 0.45], link: [213, 0.8, 0.7], bar: [213, 0.14, 0.21], sel: [215, 0.42, 0.33] },
  warm: { hue: 42, bgS: 0.1, bg: [0.095, 1.15, 0.23], lineS: 0.1, line: [0.19, 1.4, 0.36], ink: [0.56, 0.88], inkS: 0.28, inkS2: 0.3, mutS: 0.12,
    fill: [28, 0.7, 0.4], link: [36, 0.85, 0.66], bar: [42, 0.1, 0.16], sel: [30, 0.55, 0.27] },
  // the Workbench layout's dark colours (workbench.css): near-black with a periwinkle accent
  workbench: { hue: 225, bgS: 0.13, bg: [0.096, 1.0, 0.2], lineS: 0.12, line: [0.165, 1.3, 0.32], ink: [0.58, 0.88], inkS: 0.12, inkS2: 0.16, mutS: 0.1,
    fill: [235, 0.56, 0.6], link: [234, 0.8, 0.82], bar: [225, 0.13, 0.12], sel: [229, 0.3, 0.2] },
  black: { hue: 220, bgS: 0, bg: [0, 1.1, 0.15], lineS: 0, line: [0.15, 1.4, 0.32], ink: [0.6, 0.94], inkS: 0, inkS2: 0, mutS: 0,
    fill: [188, 0.75, 0.3], link: [188, 0.7, 0.6], bar: [0, 0, 0], barLine: [188, 0.7, 0.3], sel: [190, 0.6, 0.19] },
};
const LOOK = process.argv[2] || "workbench";
const P = PALETTES[LOOK];
if (!P) { console.error("no such look:", LOOK, "— pick one of", Object.keys(PALETTES).join(", ")); process.exit(1); }
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const bluish = (h) => h >= 195 && h <= 255;
const hex = (c) => "#" + c.map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
const hslHex = ([h, s, l]) => hex(fromHsl(h, s, clamp(l, 0, 1)));
// kind: "bg" (a surface), "line" (a border, an outline, a shadow) or "text"
function mapColor(src, kind) {
  const c = parseColor(src);
  if (!c || c[3] === 0) return src;
  const [h, s, l] = toHsl(c);
  const blue = bluish(h) && s >= 0.45; // the app's own blue
  let out = null;
  if (kind === "bg" || kind === "line") {
    const [from, slope, to] = kind === "bg" ? P.bg : P.line;
    if (l >= 0.55) { // a light surface turns dark: the whiter it was, the darker it gets
      const tinted = s >= 0.45 && !bluish(h); // a red, yellow or green tint keeps its hue (warm paper greys do not)
      out = fromHsl(tinted ? h : P.hue, tinted ? (kind === "bg" ? Math.min(s, 0.5) * 0.9 : 0.4) : kind === "bg" ? P.bgS : P.lineS, clamp(from + (1 - l) * slope, from, to));
    } else if (blue && !P.keepBlue) {
      // a deep navy block goes to the look's own dark; the strong blue becomes the look's accent
      out = l < 0.25 ? fromHsl(P.hue, P.bgS, clamp(P.bg[0] + 0.03, 0, 1)) : fromHsl(P.fill[0], P.fill[1], clamp(P.fill[2] + (l - 0.45), 0.05, 0.9));
    } else if (bluish(h) && s >= 0.2 && !P.keepBlue) { // a soft blue-grey chip or edge follows the look
      out = fromHsl(P.hue, Math.min(P.bgS + 0.03, 0.2), clamp(l * 0.75, 0.22, 0.4));
    }
  } else if (l < 0.55) { // dark text turns light
    if (s < 0.35 || (bluish(h) && l < 0.3)) { // ink and greys
      const was = bluish(h) && l < 0.3 ? 0.92 : clamp(0.93 - l * 0.62, 0.6, 0.9); // the navy look's scale…
      const nl = P.ink[0] + ((was - 0.6) / 0.32) * (P.ink[1] - P.ink[0]); // …stretched to this look's
      out = fromHsl(P.hue, was > 0.8 ? (bluish(h) && s >= 0.35 ? P.inkS2 : P.inkS) : P.mutS, nl);
    } else if (blue && !P.keepBlue) { // a blue word
      out = fromHsl(P.link[0], P.link[1], Math.max(l + 0.25, P.link[2]));
    } else if (bluish(h) && !P.keepBlue) { // a soft blue-grey second line
      out = fromHsl(P.hue, P.mutS, clamp(l + 0.24, P.ink[0] + 0.04, P.ink[0] + 0.14));
    } else { // a coloured word: the same colour, light enough to read
      out = fromHsl(h, bluish(h) ? Math.min(1, s + 0.15) : Math.min(s, 0.62), Math.max(l + 0.25, 0.68));
    }
  } else if (bluish(h) && s >= 0.3 && !P.keepBlue) { // pale blue words (they sat on the blue bars)
    out = fromHsl(P.hue, P.inkS, clamp(l, 0.6, P.ink[1]));
  }
  if (!out) return src;
  return c[3] < 1 ? `rgba(${out[0]}, ${out[1]}, ${out[2]}, ${Math.round(c[3] * 100) / 100})` : hex(out);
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
// the hand-written end: its marks in double curly brackets are filled from the look
const tone = (l, sat = P.bgS) => hslHex([P.hue, sat, l]);
const fill = P.keepBlue ? [226, 0.73, 0.45] : P.fill;
const MARKS = {
  base: tone(P.bg[0]), text: tone(P.ink[1], P.inkS), thumb: tone(P.line[0] + 0.07, P.lineS), holder: tone(P.ink[0] - 0.12, P.mutS), off: tone(P.ink[0] - 0.2, P.mutS),
  pick: hslHex([fill[0], fill[1], fill[2] + 0.1]),
  bar: P.bar ? hslHex(P.bar) : "", barLine: hslHex(P.barLine || [P.hue, P.lineS, P.line[0] + 0.05]), sel: P.sel ? hslHex(P.sel) : "",
};
const hand = fs.readFileSync(path.join(__dirname, "term-dark-extra.css"), "utf8")
  .replace(/\/\* if (\w+) \*\/([\s\S]*?)\/\* end \*\//g, (_, k, body) => (MARKS[k] ? body : "")) // a part only some looks have
  .replace(/\{\{(\w+)\}\}/g, (_, k) => { if (MARKS[k] == null) throw new Error("no such mark: " + k); return MARKS[k]; });
fs.writeFileSync(process.argv[3] || path.join(root, "term-dark.css"),
  `/* The terminal look in dark colours (${LOOK}). MADE BY tools/make-term-dark.js from theme.css and app.css:\n   do not edit by hand — change tools/term-dark-extra.css (the hand-written end of this file) or the maker, and run it again. */\n\n${made}\n/* ---- by hand (tools/term-dark-extra.css) ---- */\n${hand}`);
console.log(`term-dark.css (${LOOK}):`, made.split("\n").length, "made rules");
