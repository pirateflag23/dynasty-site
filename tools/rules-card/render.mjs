// Renders the league rules (site/public/rules.md) into a one-page rules sheet:
//   site/public/rules/rules.pdf   (letter, printable)
//   site/public/rules/rules.png   (same page as an image; what /rules posts in Discord)
// Run: node tools/rules-card/render.mjs   (needs Google Chrome; GitHub's ubuntu runners have it)
// The "Render rules sheet" workflow runs this whenever rules.md changes, so the sheet never goes stale.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PUB = `${ROOT}/site/public`, OUT = `${PUB}/rules`;
const CHROME = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].find((c) => { try { execFileSync("which", [c]); return true; } catch { return false; } });
if (!CHROME) throw new Error("Chrome not found");

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/\*(.+?)\*/g, "<i>$1</i>").replace(/"(.+?)"/g, "“$1”");

// Small markdown → HTML: headings, nested bullets, numbered lists, images, paragraphs.
function md(src) {
  const out = []; let list = []; // stack of open list tags
  const closeLists = (depth = 0) => { while (list.length > depth) out.push(`</${list.pop()}>`); };
  for (const raw of src.replace(/\r/g, "").split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) { closeLists(); continue; }
    let m;
    if ((m = /^(#{1,3})\s+(.*)$/.exec(line))) { closeLists(); const n = m[1].length; if (n > 1) out.push(`<h${n}>${inline(m[2])}</h${n}>`); continue; }
    if ((m = /^!\[(.*?)\]\((.*?)\)/.exec(line.trim()))) { closeLists(); out.push(`<img class="chart" alt="${esc(m[1])}" src="${pathToFileURL(`${PUB}/${m[2]}`).href}">`); continue; }
    if ((m = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line))) {
      const depth = Math.floor(m[1].length / 2) + 1, tag = /\d/.test(m[2]) ? "ol" : "ul";
      if (list.length > depth) closeLists(depth);
      while (list.length < depth) { list.push(tag); out.push(`<${tag}>`); }
      out.push(`<li>${inline(m[3])}</li>`); continue;
    }
    if (list.length && /^\s+\S/.test(raw)) { out.push(`<div class="cont">${inline(line.trim())}</div>`); continue; } // wrapped continuation
    closeLists();
    out.push(/^[A-Z0-9 :“"'’\-–]+:?$/.test(line.trim()) && line.trim().length < 40 ? `<p class="label">${inline(line.trim())}</p>` : `<p>${inline(line.trim())}</p>`);
  }
  closeLists();
  return out.join("\n");
}

const rules = await readFile(`${PUB}/rules.md`, "utf8");
const logo = pathToFileURL(`${PUB}/logo.png`).href;
const html = `<!doctype html><html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Roboto+Condensed:wght@500;700;800&family=Roboto:wght@400;500;700&display=swap" rel="stylesheet">
<style>
@page { size: 8.5in 11in; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; }
body { width: 8.5in; height: 11in; background: #fff; color: #16181b; font: 400 8.6pt/1.32 Roboto, Arial, sans-serif; -webkit-print-color-adjust: exact; print-color-adjust: exact; overflow: hidden; }
header { background: #0d0e10; color: #fff; display: flex; align-items: center; gap: 14px; padding: 12px 0.42in 11px; border-bottom: 5px solid #c8102e; }
header img { height: 46px; }
header .t { font: 800 25pt/1 "Roboto Condensed", Arial Narrow, sans-serif; letter-spacing: .5px; text-transform: uppercase; }
header .s { font: 500 8.5pt/1.2 "Roboto Condensed", sans-serif; color: #b9bcc2; letter-spacing: 1.2px; text-transform: uppercase; margin-top: 3px; }
header .r { margin-left: auto; text-align: right; font: 700 9pt/1.3 "Roboto Condensed", sans-serif; color: #d9b44a; text-transform: uppercase; letter-spacing: 1px; }
main { columns: 2; column-gap: 0.3in; padding: 0.16in 0.42in 0; column-fill: auto; height: calc(11in - 80px - 0.42in); }
h2 { font: 800 11.5pt/1.1 "Roboto Condensed", sans-serif; text-transform: uppercase; color: #fff; background: #c8102e; padding: 3px 7px; margin: 7px 0 4px; break-after: avoid; letter-spacing: .4px; }
main > h2:first-child { margin-top: 0; }
h3 { font: 700 9.6pt/1.15 "Roboto Condensed", sans-serif; text-transform: uppercase; color: #c8102e; margin: 6px 0 2px; border-bottom: 1px solid #e3e5e8; padding-bottom: 1px; break-after: avoid; }
p { margin: 2px 0 3px; }
p.label { font: 700 8.8pt/1.2 "Roboto Condensed", sans-serif; text-transform: uppercase; margin: 4px 0 1px; letter-spacing: .3px; }
ul, ol { margin: 1px 0 3px; padding-left: 14px; }
ul ul { padding-left: 13px; }
li { margin: 1px 0; break-inside: avoid; }
li::marker { color: #c8102e; }
.cont { padding-left: 14px; color: #4a4e55; }
img.chart { width: 100%; display: block; margin: 3px 0 4px; border: 1px solid #d5d8dc; break-inside: avoid; }
b { font-weight: 700; }
footer { position: absolute; bottom: 0; left: 0; right: 0; height: 0.32in; display: flex; align-items: center; justify-content: space-between; padding: 0 0.42in; font: 500 7.5pt "Roboto Condensed", sans-serif; color: #7a7e85; text-transform: uppercase; letter-spacing: 1px; border-top: 1px solid #e3e5e8; }
</style></head><body>
<header><img src="${logo}"><div><div class="t">Rules &amp; Guidelines</div><div class="s">TheDynasty · CFB 27 Online Dynasty</div></div>
<div class="r">Heisman · 7 min qtrs<br>Stream every game</div></header>
<main>${md(rules)}</main>
<script>
// auto-fit: if the rules overflow the two columns, shrink the text a hair at a time until it all fits on one page
document.fonts.ready.then(() => {
  const m = document.querySelector("main"), H = m.clientHeight; let z = 1;
  while (m.scrollWidth > m.clientWidth + 1 && z > 0.75) { z = +(z - 0.01).toFixed(2); m.style.zoom = z; m.style.height = H / z + "px"; }
});
</script>
<footer><span>thedynastycfb.com/#rules</span><span>Updated ${new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/New_York" })}</span><span>/rules in Discord</span></footer>
</body></html>`;

await mkdir(OUT, { recursive: true });
const tmp = `${OUT}/.sheet.html`;
await writeFile(tmp, html);
const url = pathToFileURL(tmp).href;
const flags = ["--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--virtual-time-budget=8000", "--allow-file-access-from-files"];
execFileSync(CHROME, [...flags, `--print-to-pdf=${OUT}/rules.pdf`, "--no-pdf-header-footer", url], { stdio: "ignore" });
// 8.5x11in at 96px/in = 816x1056; device scale 2 gives a sharp 1632x2112 image for phones
execFileSync(CHROME, [...flags, "--force-device-scale-factor=2", "--window-size=816,1056", `--screenshot=${OUT}/rules.png`, url], { stdio: "ignore" });
(await import("node:fs/promises")).unlink(tmp);
if (!existsSync(`${OUT}/rules.pdf`) || !existsSync(`${OUT}/rules.png`)) throw new Error("render failed");
// version stamp so Discord fetches the new image after an edit instead of its cached copy
const v = (await import("node:crypto")).createHash("sha1").update(rules).digest("hex").slice(0, 10);
await writeFile(`${OUT}/meta.json`, JSON.stringify({ v, updated: new Date().toISOString() }) + "\n");
console.log("wrote site/public/rules/rules.pdf and rules.png");
