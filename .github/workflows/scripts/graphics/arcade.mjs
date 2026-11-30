// The Dynasty: arcade "NEW LEAGUE RECORD" card → PNG (posted to #general by arcade-record.mjs).
//   renderArcadeRecord({ game, title, name, score, unit, sub, prev:{ name, score }|null, top:[{ name, score }], siteLogo })
import { fonts, esc, shoot } from "./common.mjs";

const THEME = {
  breakaway: { accent: "#ffcc00", glow: "rgba(255,204,0,.45)", unit: "YDS" },
  bku: { accent: "#7fd1ff", glow: "rgba(127,209,255,.45)", unit: "PTS" },
};
const num = (n) => Number(n || 0).toLocaleString("en-US");

export async function renderArcadeRecord({ game = "breakaway", title = "", name = "", score = 0, sub = "", prev = null, top = [], siteLogo = "", chromeChannel = "chrome" }) {
  const t = THEME[game] || THEME.breakaway;
  const own = prev && prev.name && prev.name.toLowerCase() === String(name).toLowerCase();
  const prevLine = !prev || !prev.name ? "First record on the board"
    : own ? `Breaks own record of ${num(prev.score)} ${t.unit.toLowerCase()}`
    : `Previous record: ${esc(prev.name)} · ${num(prev.score)} ${t.unit.toLowerCase()}`;
  const rows = top.slice(0, 5).map((r, i) => `<div class="row${i === 0 ? " me" : ""}"><span class="rk">${i + 1}</span><span class="nm">${esc(r.name)}</span><span class="sc">${num(r.score)}</span></div>`).join("");
  const html = `<!doctype html><html><head><style>${await fonts()}
*{box-sizing:border-box;margin:0;padding:0}
body{width:1200px;background:#05060a;font-family:R,sans-serif;color:#f1f1f3}
.card{position:relative;overflow:hidden;background:
  radial-gradient(ellipse at 50% -10%,${t.glow},transparent 55%),
  repeating-linear-gradient(0deg,rgba(255,255,255,.035) 0 2px,transparent 2px 5px),
  linear-gradient(180deg,#0c0d16,#05060a);border:6px solid ${t.accent}}
.top{display:flex;align-items:center;justify-content:space-between;padding:22px 34px;border-bottom:2px dashed rgba(255,255,255,.18)}
.top img{height:64px;filter:drop-shadow(0 2px 6px rgba(0,0,0,.7))}
.top .g{font:800 34px RC;letter-spacing:.14em;text-transform:uppercase;color:${t.accent};text-shadow:0 0 18px ${t.glow}}
.hero{text-align:center;padding:40px 30px 30px}
.kick{display:inline-block;font:800 30px RC;letter-spacing:.3em;text-transform:uppercase;background:${t.accent};color:#0b0b10;padding:8px 26px;border-radius:4px;box-shadow:0 0 30px ${t.glow}}
.who{font:800 92px/1 RC;text-transform:uppercase;margin-top:26px;text-shadow:0 4px 18px rgba(0,0,0,.7)}
.score{font:800 170px/0.9 RC;color:${t.accent};margin-top:14px;text-shadow:0 0 34px ${t.glow},0 6px 0 rgba(0,0,0,.55)}
.score small{font:800 54px RC;margin-left:14px;color:#f1f1f3;text-shadow:none}
.sub{font:700 28px RC;letter-spacing:.06em;text-transform:uppercase;color:#c9cad2;margin-top:12px}
.prev{font:500 24px R;color:#9a9bab;margin-top:14px}
.board{margin:8px 120px 0;padding:18px 26px 20px;background:rgba(255,255,255,.04);border:2px solid rgba(255,255,255,.12);border-radius:8px}
.board h3{font:800 22px RC;letter-spacing:.3em;text-transform:uppercase;color:#9a9bab;margin-bottom:10px;text-align:center}
.row{display:flex;align-items:center;gap:18px;padding:9px 12px;font:700 30px RC;border-radius:5px}
.row .rk{width:40px;color:#9a9bab}.row .nm{flex:1;text-transform:uppercase}.row .sc{color:#f1f1f3}
.row.me{background:${t.accent};color:#0b0b10}.row.me .rk,.row.me .sc{color:#0b0b10}
.foot{display:flex;justify-content:space-between;padding:18px 34px 22px;font:500 20px R;color:#8b8c99}.foot b{color:#f1f1f3}
</style></head><body><div class="card">
<div class="top"><div class="g">${esc(title)}</div>${siteLogo ? `<img src="${esc(siteLogo)}" onerror="this.remove()">` : ""}</div>
<div class="hero">
  <div class="kick">New League Record</div>
  <div class="who">${esc(name)}</div>
  <div class="score">${num(score)}<small>${t.unit}</small></div>
  ${sub ? `<div class="sub">${esc(sub)}</div>` : ""}
  <div class="prev">${prevLine}</div>
</div>
${rows ? `<div class="board"><h3>Leaderboard</h3>${rows}</div>` : ""}
<div class="foot"><span>Think you can top it?</span><b>thedynastycfb.com/arcade</b></div>
</div></body></html>`;
  return shoot(html, { chromeChannel });
}
