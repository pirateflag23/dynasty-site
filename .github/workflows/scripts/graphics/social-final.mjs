// Instagram / X final-score card (1080x1350, 4:5) for user-vs-user games → JPEG Buffer.
// Look: winner on top (team-color band, midfield logo painted on the turf, big marker score), torn paper edge,
// "FINAL" masking tape, loser strip below, notebook-paper player of the game with a jersey-number polaroid,
// and a red TD Sportsbook stamp when the game had a line.
//
// renderSocialFinal({ week, winner, loser, potg, spread, colors }) → JPEG Buffer
//   winner/loser: { name, nickname, abbrev, score, record, coach, rank, conf, logo }
//   potg:   { first, last, pos, year, jersey, lines: [string, string], circle: 0|1 } | null   (circle = which line gets the red pen ring)
//   spread: { text: "SC -2.5", result: "COVERED" | "PUSH" } | null
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { chromium } from "playwright-core";
import { esc, short, teamCols, lum } from "./common.mjs";

const require = createRequire(import.meta.url);
const b64 = async (p) => (await readFile(p)).toString("base64");
const fontFile = (pkg, f) => require.resolve(`@fontsource/${pkg}/files/${f}`);
const here = (f) => new URL(f, import.meta.url);

let assets;
async function load() {
  if (assets) return assets;
  const [anton, marker, b6, b7, cfb, disc, book, lockup, tdLogo] = await Promise.all([
    b64(fontFile("anton", "anton-latin-400-normal.woff2")),
    b64(fontFile("permanent-marker", "permanent-marker-latin-400-normal.woff2")),
    b64(fontFile("barlow-condensed", "barlow-condensed-latin-600-normal.woff2")),
    b64(fontFile("barlow-condensed", "barlow-condensed-latin-700-normal.woff2")),
    b64(here("./assets/cfb27.png")), b64(here("./assets/discord.png")),
    b64(here("../../../../site/public/book/mark.png")).catch(() => ""),
    b64(here("./assets/book-lockup.png")).catch(() => ""),
    b64(here("../../../../site/public/logo.png")).catch(() => ""),
  ]);
  assets = {
    css: `@font-face{font-family:A;src:url(data:font/woff2;base64,${anton})}
@font-face{font-family:M;src:url(data:font/woff2;base64,${marker})}
@font-face{font-family:B;font-weight:600;src:url(data:font/woff2;base64,${b6})}
@font-face{font-family:B;font-weight:700;src:url(data:font/woff2;base64,${b7})}`,
    cfb: `data:image/png;base64,${cfb}`, disc: `data:image/png;base64,${disc}`, book: book ? `data:image/png;base64,${book}` : "", lockup: lockup ? `data:image/png;base64,${lockup}` : "", td: tdLogo ? `data:image/png;base64,${tdLogo}` : "",
  };
  return assets;
}

// Darken a hex color (for score shadows / jersey stripes).
const shade = (hex, f) => { const v = parseInt(hex.slice(1), 16); return "#" + [v >> 16, (v >> 8) & 255, v & 255].map((c) => Math.round(c * f).toString(16).padStart(2, "0")).join(""); };
// Band colors: the team's primary, unless it's too light to carry white type (then its secondary, then near-black).
function bandColor(colors, name) {
  const { c1 } = teamCols(colors, name);
  if (lum(c1) < 0.3) return c1;
  return shade(c1, 0.55); // too light for white type (orange, gold, light blue): a deep shade of the same color
}
const tint = (colors, name) => { const { c1, c2 } = teamCols(colors, name); return lum(c1) > 0.25 ? c1 : lum(c2) > 0.25 ? c2 : "#ff8a8a"; };

const TOP_EDGE = [[1080, 748], [1010, 770], [940, 744], [860, 774], [790, 748], [700, 778], [620, 750], [540, 776], [460, 746], [380, 772], [300, 748], [220, 778], [140, 750], [60, 774], [0, 752]];
const edge = (dy) => `polygon(0 0,1080px 0,${TOP_EDGE.map(([x, y]) => `${x}px ${y + dy}px`).join(",")})`;
const PAPER = "polygon(0 14px,90px 4px,180px 18px,270px 2px,360px 16px,450px 6px,540px 20px,630px 4px,720px 16px,810px 2px,900px 18px,990px 6px,1080px 14px,1080px 100%,0 100%)";

const logoImg = (src, alt, style) => (src ? `<img src="${esc(src)}" alt="${esc(alt)}" style="${style}" onerror="this.style.visibility='hidden'">` : "");

export async function renderSocialFinal({ week = "", winner: W, loser: L, potg = null, spread = null, colors = {} }) {
  const a = await load();
  const wBand = bandColor(colors, W.name), lStripe = teamCols(colors, L.name).c1;
  const wName = short(W.name).toUpperCase(), lName = short(L.name).toUpperCase();
  const wSize = wName.length > 16 ? 56 : wName.length > 13 ? 66 : 76;
  const lSize = lName.length > 14 ? 42 : lName.length > 11 ? 48 : 54;
  const wScore = String(W.score), lScore = String(L.score);
  const wScoreSize = wScore.length > 2 ? 230 : 300, lScoreSize = lScore.length > 2 ? 160 : 210;
  const sub = (t) => [t.rank > 0 && t.rank <= 25 ? `#${t.rank}` : "", t.conf].filter(Boolean).join(" · ");
  const ring = (i) => potg && potg.circle === i ? `<svg width="100%" height="76" viewBox="0 0 200 76" preserveAspectRatio="none" style="position:absolute;left:-18px;top:-8px;width:calc(100% + 36px)" aria-hidden="true" fill="none" stroke="#D0021B" stroke-width="4" stroke-linecap="round"><path d="M160 8 C 90 -4, 6 12, 10 38 C 14 70, 170 72, 192 42 C 200 24, 170 6, 120 6"/></svg>` : "";

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
${a.css}
*{box-sizing:border-box;margin:0;padding:0}
body{width:1080px;height:1350px;overflow:hidden}
.card{width:1080px;height:1350px;position:relative;overflow:hidden;background:#1D2026;color:#fff;font-family:B,sans-serif}
.abs{position:absolute}
.mk{font-family:M,cursive}.an{font-family:A,sans-serif}
</style></head><body><div class="card">
  <div class="abs" style="left:0;right:0;top:0;height:800px;background:#EDE6DA;clip-path:${edge(12)}"></div>
  <div class="abs" style="left:0;right:0;top:0;height:800px;background:${wBand};clip-path:${edge(0)}">
    <div class="abs" style="left:-200px;right:-200px;top:40px;height:760px;perspective:900px">
      <div class="abs" style="inset:0;transform:rotateX(52deg);transform-origin:50% 100%;background-image:repeating-linear-gradient(90deg,rgba(255,255,255,.13) 0 5px,transparent 5px 150px)">
        <div class="abs" style="left:50%;top:50%;width:600px;height:600px;transform:translate(-50%,-50%);opacity:.2">${logoImg(W.logo, "", "width:100%;height:100%;object-fit:contain")}</div>
      </div>
    </div>
  </div>
  <div class="abs" style="left:36px;top:30px;display:flex;transform:rotate(-2deg);box-shadow:6px 6px 0 rgba(0,0,0,.35)">
    <div class="an" style="background:#EDE6DA;color:#111;padding:10px 18px;font-size:30px;letter-spacing:2px;border-right:3px dashed ${wBand}">THEDYNASTY</div>
    <div style="background:#EDE6DA;color:${wBand};padding:10px 18px;font-weight:700;font-size:24px;letter-spacing:3px;display:flex;align-items:center;text-transform:uppercase;white-space:nowrap">${esc(week)}</div>
  </div>
  <div class="abs" style="right:40px;top:22px;display:flex;flex-direction:column;align-items:flex-end;gap:6px">
    <div style="display:flex;align-items:center;gap:14px">
      <img src="${a.cfb}" alt="" style="width:240px;height:62px;object-fit:contain">
      <img src="${a.disc}" alt="" style="width:58px;height:58px;object-fit:contain">
    </div>
    <div style="font-weight:700;font-size:17px;letter-spacing:3px;color:rgba(255,255,255,.85)">ONLINE DYNASTY · THEDYNASTYCFB.COM</div>
  </div>
  <div class="abs mk" style="left:44px;top:${wScore.length > 2 ? 150 : 110}px;font-size:${wScoreSize}px;line-height:1;text-shadow:8px 8px 0 ${shade(wBand, 0.5)}">${esc(wScore)}</div>
  <div class="abs" style="right:50px;top:130px;width:400px;height:370px">${logoImg(W.logo, W.name, "width:100%;height:100%;object-fit:contain;filter:drop-shadow(8px 10px 0 rgba(0,0,0,.35))")}</div>
  <div class="abs" style="left:56px;top:450px;max-width:980px">
    <div class="an" style="font-size:${wSize}px;line-height:1;text-shadow:4px 4px 0 rgba(0,0,0,.35);white-space:nowrap">${esc(wName)}</div>
    <div class="mk" style="font-size:36px;color:${tint(colors, W.name) === wBand ? "#F4C9CE" : "#fff"};opacity:.9;margin-top:2px;min-height:40px">${esc(W.nickname || "")}</div>
  </div>
  <div class="abs" style="left:56px;top:622px">
    <div style="display:flex;align-items:baseline;gap:12px"><div class="mk" style="font-size:38px;line-height:1">${esc(W.coach || "")}</div><div class="an" style="font-size:28px;opacity:.85">${esc(W.record || "")}</div></div>
    <div style="font-size:20px;font-weight:600;letter-spacing:2px;color:rgba(255,255,255,.75)">${esc(sub(W))}</div>
  </div>
  <div class="abs an" style="left:-60px;top:742px;width:1200px;height:66px;transform:rotate(-3deg);background:#E9DFC7;box-shadow:0 6px 14px rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center;gap:36px;font-size:40px;letter-spacing:8px;color:#111;white-space:nowrap">
    ${Array.from({ length: 5 }, (_, i) => (i % 2 && a.td ? `<img src="${a.td}" alt="TheDynasty" style="height:84px;width:auto;display:block;margin:-10px 0;filter:drop-shadow(2px 3px 0 rgba(0,0,0,.3))">` : "<div>FINAL</div>")).join(`<div style="color:${wBand}">/</div>`)}
  </div>
  <div class="abs" style="left:0;width:14px;top:830px;height:250px;background:${lStripe}"></div>
  <div class="abs" style="left:50px;top:850px;width:200px;height:200px">${logoImg(L.logo, L.name, "width:100%;height:100%;object-fit:contain;filter:drop-shadow(5px 6px 0 rgba(0,0,0,.4))")}</div>
  <div class="abs" style="left:282px;top:860px">
    <div class="an" style="font-size:${lSize}px;line-height:1;white-space:nowrap">${esc(lName)}</div>
    <div class="mk" style="font-size:28px;color:#B9BDC6;min-height:34px">${esc(L.nickname || "")}</div>
    <div style="display:flex;align-items:baseline;gap:10px;margin-top:12px"><div class="mk" style="font-size:28px;line-height:1">${esc(L.coach || "")}</div><div class="an" style="font-size:22px;color:#B9BDC6">${esc(L.record || "")}</div></div>
    <div style="font-size:17px;font-weight:600;letter-spacing:2px;color:rgba(255,255,255,.65)">${esc(sub(L))}</div>
  </div>
  <div class="abs mk" style="right:56px;top:${lScore.length > 2 ? 870 : 830}px;font-size:${lScoreSize}px;line-height:1;color:#8B8F97">${esc(lScore)}</div>
  <div class="abs" style="left:0;right:0;top:1088px;bottom:0;background:#EFE9DD;background-image:linear-gradient(90deg,transparent 0 128px,rgba(208,2,27,.35) 128px 131px,transparent 131px),repeating-linear-gradient(180deg,transparent 0 40px,rgba(40,80,170,.18) 40px 42px);clip-path:${PAPER}"></div>
  ${potg ? `
  <div class="abs" style="left:44px;top:1072px;width:214px;height:256px;background:#FAFAF7;transform:rotate(-5deg);box-shadow:0 10px 22px rgba(0,0,0,.45);padding:14px 14px 0">
    <div style="width:186px;height:186px;background:${wBand};background-image:repeating-linear-gradient(135deg,rgba(255,255,255,.06) 0 10px,transparent 10px 20px);position:relative;display:flex;align-items:center;justify-content:center;overflow:hidden">
      <div class="an" style="font-size:${String(potg.jersey ?? "").length > 1 ? 130 : 150}px;line-height:1;color:#fff;-webkit-text-stroke:4px #111;text-shadow:6px 6px 0 #111">${esc(potg.jersey ?? "")}</div>
      <div class="abs" style="left:0;right:0;bottom:10px;text-align:center;font-weight:700;font-size:18px;letter-spacing:4px;color:rgba(255,255,255,.85)">${esc(potg.pos || "")}</div>
    </div>
    <div class="mk" style="font-size:26px;color:#1E2A5A;text-align:center;margin-top:8px;white-space:nowrap;overflow:hidden">${potg.jersey != null ? `#${esc(potg.jersey)} ` : ""}${esc(potg.last)}</div>
    <div class="abs" style="left:92px;top:-12px;width:26px;height:26px;border-radius:13px;background:#C8102E;box-shadow:2px 3px 0 rgba(0,0,0,.35)"></div>
  </div>
  <div class="abs" style="left:296px;top:1118px;color:#1E2A5A;max-width:${spread ? 400 : 700}px">
    <div style="font-weight:700;font-size:17px;letter-spacing:3px;color:${wBand}">PLAYER OF THE GAME</div>
    <div class="an" style="font-size:${(potg.first + potg.last).length > 16 ? 36 : 44}px;line-height:1.1;color:#111;white-space:nowrap">${esc(`${potg.first} ${potg.last}`.trim().toUpperCase())}</div>
    <div style="font-weight:700;font-size:17px;letter-spacing:2px;color:#555;text-transform:uppercase">${esc([potg.pos, potg.year, short(W.name)].filter(Boolean).join(" · "))}</div>
    ${potg.lines.map((l, i) => `<div class="mk" style="position:relative;display:inline-block;font-size:${l.length > 18 ? 32 : 40}px;line-height:1.15;margin-top:${i ? 0 : 8}px;white-space:nowrap">${esc(l)}${ring(i)}</div>`).join("<br>")}
  </div>` : ""}
  ${spread ? `
  <div class="abs" style="right:52px;top:1112px;transform:rotate(-10deg);border:6px double #C8102E;color:#C8102E;padding:8px 22px;text-align:center;opacity:.9">
    <div style="font-weight:700;font-size:22px;letter-spacing:4px;white-space:nowrap">${esc(spread.text)}</div><div class="an" style="font-size:52px;line-height:1;letter-spacing:4px">${esc(spread.result)}</div>
  </div>
  ${a.lockup ? `<div class="abs" style="right:40px;top:1252px;transform:rotate(-2deg);background:#14161B;border-radius:12px;padding:10px 16px;box-shadow:4px 5px 0 rgba(0,0,0,.25)"><img src="${a.lockup}" alt="TD Sportsbook" style="display:block;width:280px;height:auto"></div>` : ""}` : ""}
  <svg width="1080" height="1350" class="abs" style="inset:0;opacity:.28;mix-blend-mode:overlay;pointer-events:none" aria-hidden="true"><filter id="g"><feTurbulence type="fractalNoise" baseFrequency=".85" numOctaves="2" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/></filter><rect width="100%" height="100%" filter="url(#g)"/></svg>
</div></body></html>`;

  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || "chrome" });
  try {
    const page = await browser.newPage({ viewport: { width: 1080, height: 1350 }, deviceScaleFactor: 1 });
    await page.setContent(html, { waitUntil: "load", timeout: 30000 });
    await page.evaluate(() => document.fonts.ready);
    return await page.locator(".card").screenshot({ type: "jpeg", quality: 92 });
  } finally { await browser.close(); }
}

// Player of the game: the winning team's best stat line (yards and scores weighted by position group).
//   players: box score Players; meta: Map player_key → { first_name, last_name, position, jersey, year? }
export function playerOfGame(players, teamKey, meta = new Map()) {
  const n = (v) => Number(v) || 0;
  const ps = (players || []).filter((p) => p.Team === teamKey);
  const val = (s) => ({
    pass: n(s.passYards) / 20 + n(s.passTD) * 4 - n(s.passINT) * 3,
    rush: n(s.rushYards) / 10 + n(s.rushTD) * 6,
    rec: n(s.receivingYards) / 10 + n(s.receiveTouchdowns) * 6,
    def: n(s.defenseTotalTackles) * 0.8 + n(s.defenseSacks) * 4 + n(s.defenseInterceptions) * 6 + n(s.defenseForcedFumbles) * 3 + n(s.defenseTouchdowns) * 6,
  });
  let best = null;
  for (const p of ps) {
    const s = p.Stats || {}, v = val(s);
    const [kind, score] = Object.entries(v).sort((a, b) => b[1] - a[1])[0];
    const total = v.pass + v.rush + v.rec + v.def;
    if (!best || total > best.total) best = { p, s, kind, total, score };
  }
  if (!best || best.total <= 0) return null;
  const { p, s, kind } = best, m = meta.get(p.Key) || {};
  const [f0, ...rest] = String(p.Name || "").replace(".", ". ").split(" ").filter(Boolean);
  const first = m.first_name || f0 || "", last = m.last_name || rest.join(" ") || p.Name || "";
  const td = (k, label = "TD") => (n(s[k]) ? `${n(s[k])} ${label}` : "");
  let lines, circle = 1;
  if (kind === "pass") {
    lines = [`${n(s.passCompletion)}/${n(s.passAttempts)} · ${n(s.passYards)} yds`, [td("passTD"), n(s.rushTD) ? `${n(s.rushTD)} rush TD` : ""].filter(Boolean).join(" · ") || `${n(s.passINT)} INT`];
  } else if (kind === "rush") {
    lines = [`${n(s.rushAttempts)} car · ${n(s.rushYards)} yds`, td("rushTD") || `${(n(s.rushYards) / Math.max(1, n(s.rushAttempts))).toFixed(1)} per carry`];
  } else if (kind === "rec") {
    lines = [`${n(s.receiveReceptions)} rec · ${n(s.receivingYards)} yds`, td("receiveTouchdowns") || `long of ${n(s.receiveLongReception)}`];
  } else {
    const big = [n(s.defenseSacks) ? `${n(s.defenseSacks)} sack${n(s.defenseSacks) === 1 ? "" : "s"}` : "", n(s.defenseInterceptions) ? `${n(s.defenseInterceptions)} INT` : "", n(s.defenseForcedFumbles) ? `${n(s.defenseForcedFumbles)} FF` : ""].filter(Boolean).join(" · ");
    lines = [`${n(s.defenseTotalTackles)} tackles`, big || `${n(s.defenseTacklesForLoss)} TFL`];
    if (!big) circle = 0;
  }
  if (!lines[1]) { lines.length = 1; circle = 0; }
  return { first, last, pos: m.position || "", year: m.year || "", jersey: m.jersey ?? null, lines, circle, kind, key: p.Key,
    statText: lines.join(", ") };
}
