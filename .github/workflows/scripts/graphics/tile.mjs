// Square matchup tile → PNG: the thumbnail on each post's card in the #game-scheduling forum.
// Discord shows it at roughly 80-120px on a phone, so it's only big shapes: two team-color panels, two big logos,
// TheDynasty's red slash and the trophy. No small text.
// renderTile({ away, home, siteLogo, colors }) → PNG Buffer.   away/home: { name, logo }
import { fonts, badge, BADGE_CSS, shoot, teamCols, lum } from "./common.mjs";

const rgb = (h) => { const v = parseInt(h.slice(1), 16); return [v >> 16, (v >> 8) & 255, v & 255]; };
const near = (a, b) => { const [x, y] = [rgb(a), rgb(b)]; return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) < 55; };
const panel = (c, c2) => (lum(c) > 0.7 ? c2 : c); // white/near-white primaries make a washed-out panel

export async function renderTile({ away, home, siteLogo = "", colors = {}, chromeChannel = "chrome" }) {
  const a = teamCols(colors, away.name), h = teamCols(colors, home.name);
  const ca = panel(a.c1, a.c2);
  let ch = panel(h.c1, h.c2);
  if (near(ca, ch)) ch = !near(ca, h.c2) && lum(h.c2) < 0.7 ? h.c2 : "#3a3c40"; // two reds / two navies: keep the halves apart
  const html = `<!doctype html><html><head><style>${await fonts()}
${BADGE_CSS}
*{box-sizing:border-box;margin:0;padding:0}body{width:400px;background:#0b0c0d}
.card{position:relative;width:400px;height:400px;overflow:hidden;background:#0b0c0d}
.p{position:absolute;inset:0}
.p.a{clip-path:polygon(0 0,100% 0,0 100%);background:radial-gradient(circle at 26% 26%,color-mix(in srgb,${ca} 82%,#fff) 0,${ca} 38%,color-mix(in srgb,${ca} 45%,#000) 100%)}
.p.h{clip-path:polygon(100% 0,100% 100%,0 100%);background:radial-gradient(circle at 74% 74%,color-mix(in srgb,${ch} 82%,#fff) 0,${ch} 38%,color-mix(in srgb,${ch} 45%,#000) 100%)}
.tex{position:absolute;inset:0;background:repeating-linear-gradient(135deg,rgba(255,255,255,.07) 0 3px,transparent 3px 17px)}
.sl{position:absolute;left:-120px;top:178px;width:640px;height:44px;transform:rotate(-45deg);background:linear-gradient(180deg,#fff 0 5px,#0b0c0d 5px 10px,#ff2a2a 10px,#b30000 34px,#0b0c0d 34px 39px,#fff 39px);box-shadow:0 0 26px rgba(0,0,0,.75)}
.lo{position:absolute;width:206px;height:206px;display:grid;place-items:center}
.lo.a{left:8px;top:8px}.lo.h{right:8px;bottom:8px}
.lo .tb.img{filter:drop-shadow(3px 0 0 #fff) drop-shadow(-3px 0 0 #fff) drop-shadow(0 3px 0 #fff) drop-shadow(0 -3px 0 #fff) drop-shadow(0 7px 9px rgba(0,0,0,.6))}
.td{position:absolute;left:${siteLogo ? 270 : 0}px;top:16px;width:118px;filter:drop-shadow(0 3px 6px rgba(0,0,0,.9))}
.fr{position:absolute;inset:0;border:7px solid #0b0c0d;box-shadow:inset 0 0 0 3px #cc0000}
</style></head><body><div class="card">
<div class="p a"></div><div class="p h"></div><div class="tex"></div><div class="sl"></div>
<div class="lo a">${badge(away.name, away.logo, colors, 184)}</div><div class="lo h">${badge(home.name, home.logo, colors, 184)}</div>
<div class="fr"></div>${siteLogo ? `<img class="td" src="${siteLogo}" onerror="this.remove()">` : ""}
</div></body></html>`;
  return shoot(html, { width: 400, chromeChannel });
}
