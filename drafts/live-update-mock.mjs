// Mockups for the live game-update card (not wired up). Run from repo root:
//   node drafts/live-update-mock.mjs <outdir>
import { writeFile } from "node:fs/promises";
import { fonts, esc, badge, BADGE_CSS, shoot, teamCols, siteTeamColors } from "../.github/workflows/scripts/graphics/common.mjs";

const out = process.argv[2] || ".";
const colors = await siteTeamColors("site/public/index.html");
const TAGS = {
  close: { label: "Close Game", icon: "⏱️", c: "#f2b134" },
  upset: { label: "Upset Alert", icon: "🚨", c: "#ff3b3b" },
  ot: { label: "Overtime", icon: "🔥", c: "#b06bff" },
  blowout: { label: "Blowout Watch", icon: "💥", c: "#4aa3ff" },
};

async function card({ tag, away, home, q, clock, week, by, watch, line }) {
  const t = TAGS[tag];
  const side = (s, lead) => {
    const { c1 } = teamCols(colors, s.name);
    return `<div class="tm${lead ? " lead" : ""}" style="--tc:${c1}">
      ${badge(s.name, "", colors, 96)}
      <div class="nm"><small>${s.rank ? `#${s.rank} ` : ""}${esc(s.record || "")}</small>${esc(s.name)}<i>${esc(s.coach)}</i></div>
      <div class="sc">${s.score}</div></div>`;
  };
  const html = `<!doctype html><html><head><style>${await fonts()}
*{box-sizing:border-box;margin:0;padding:0}body{width:1200px;background:#0b0c0e;font-family:R,sans-serif;color:#eeeff1}
${BADGE_CSS}
.card{background:linear-gradient(180deg,#16171a,#0e0f11);border-top:8px solid ${t.c};overflow:hidden}
.top{display:flex;align-items:center;gap:16px;padding:22px 30px;background:#000}
.tag{display:flex;align-items:center;gap:12px;font:800 40px RC;letter-spacing:.06em;text-transform:uppercase;color:${t.c}}
.live{margin-left:auto;display:flex;align-items:center;gap:10px;font:800 24px RC;letter-spacing:.2em;color:#fff;background:#d4001a;padding:6px 16px;border-radius:4px}
.live b{width:12px;height:12px;border-radius:50%;background:#fff;box-shadow:0 0 10px #fff}
.wk{font:700 22px RC;color:#9a9b9e;letter-spacing:.1em;text-transform:uppercase;margin-left:18px}
.tm{position:relative;display:flex;align-items:center;gap:24px;padding:22px 34px;border-left:12px solid var(--tc);background:linear-gradient(90deg,color-mix(in srgb,var(--tc) 22%,transparent),transparent 60%)}
.tm+.tm{border-top:1px solid #26282b}
.nm{flex:1;font:800 54px/1 RC;text-transform:uppercase}.nm small{display:block;font:700 22px RC;color:#9a9b9e;letter-spacing:.06em;margin-bottom:6px}
.nm i{display:block;font:500 22px R;font-style:normal;color:#b9babd;text-transform:none;margin-top:8px}
.sc{font:800 110px/1 RC;color:#7d7f84;min-width:150px;text-align:right}.tm.lead .sc{color:#fff}
.tm.lead .sc::before{content:"◀";font-size:34px;color:${t.c};vertical-align:middle;margin-right:14px;position:relative;top:-14px;display:none}
.clock{display:flex;align-items:center;justify-content:space-between;padding:18px 34px;background:#1d1e21;font:800 40px RC;text-transform:uppercase}
.clock .q{color:${t.c}}.clock .ln{font:700 26px RC;color:#b9babd;letter-spacing:.04em}
.foot{display:flex;justify-content:space-between;padding:14px 34px 18px;font:500 20px R;color:#8b8c90}.foot b{color:#eeeff1}
</style></head><body><div class="card">
<div class="top"><div class="tag">${t.icon} ${t.label}</div><div class="wk">${esc(week)}</div><div class="live"><b></b>LIVE</div></div>
${side(away, away.score > home.score)}${side(home, home.score > away.score)}
<div class="clock"><span class="q">${esc(q)}${clock ? ` · ${esc(clock)}` : ""}</span><span class="ln">${esc(line || "")}</span></div>
<div class="foot"><span>Flagged by <b>${esc(by)}</b></span><span>${watch ? `<b>▶ Watch live</b> on ${esc(watch)}` : "thedynastycfb.com"}</span></div>
</div></body></html>`;
  return shoot(html);
}

const ex = [
  ["close", { tag: "close", week: "Week 1 · 2026", by: "PIRATE", watch: "Twitch", line: "Tie game",
    away: { name: "Oklahoma State", rank: null, record: "0-0", coach: "JUMPER", score: 24 },
    home: { name: "South Carolina", rank: 18, record: "0-0", coach: "PIRATE", score: 24 }, q: "Q4", clock: "1:12" }],
  ["upset", { tag: "upset", week: "Week 1 · 2026", by: "DCANE", watch: "YouTube", line: "Miami +17 pregame",
    away: { name: "Georgia", rank: 3, record: "0-0", coach: "DCANADY", score: 14 },
    home: { name: "Miami", rank: null, record: "0-0", coach: "DCANE", score: 27 }, q: "Q3", clock: "4:40" }],
  ["ot", { tag: "ot", week: "Week 1 · 2026", by: "TUDDY", watch: "Twitch", line: "2nd OT",
    away: { name: "Duke", rank: null, record: "0-0", coach: "SKETTIEDDIE", score: 38 },
    home: { name: "Ohio State", rank: 5, record: "0-0", coach: "TUDDY", score: 38 }, q: "2OT", clock: "" }],
];
for (const [n, d] of ex) await writeFile(`${out}/live-${n}.png`, await card(d));

// The hidden form page (phone width)
const form = `<!doctype html><html><head><style>${await fonts()}
*{box-sizing:border-box;margin:0;padding:0}body{width:420px;background:#0b0c0e;font-family:R,sans-serif;color:#eeeff1}
.card{padding:22px 20px 26px}
h1{font:800 30px RC;text-transform:uppercase}h1 span{color:#cc0000}.sub{font:500 14px R;color:#9a9b9e;margin:4px 0 18px}
label{display:block;font:700 13px RC;letter-spacing:.14em;text-transform:uppercase;color:#9a9b9e;margin:16px 0 6px}
.sel,.in{background:#1b1c1f;border:1px solid #33353a;border-radius:8px;padding:13px 14px;font:500 17px R;color:#eeeff1;display:flex;justify-content:space-between;align-items:center}
.row{display:grid;grid-template-columns:1fr 1fr;gap:12px}.row .in{font:800 30px RC;justify-content:center}
.row small{display:block;font:500 13px R;color:#9a9b9e;text-align:center;margin-top:5px}
.pills{display:flex;flex-wrap:wrap;gap:8px}.pill{padding:9px 13px;border-radius:999px;background:#1b1c1f;border:1px solid #33353a;font:700 15px RC;text-transform:uppercase}
.pill.on{background:#f2b134;color:#111;border-color:#f2b134}
.prev{margin-top:18px;border-radius:8px;overflow:hidden;border:1px solid #33353a}
.prev .t{background:#000;padding:8px 12px;font:800 15px RC;color:#f2b134;text-transform:uppercase;display:flex;justify-content:space-between}.prev .t b{color:#fff;background:#d4001a;padding:1px 7px;border-radius:3px}
.prev .r{display:flex;justify-content:space-between;padding:8px 12px;font:800 20px RC;text-transform:uppercase;border-top:1px solid #26282b}
.btn{margin-top:18px;background:#cc0000;border-radius:8px;padding:15px;text-align:center;font:800 20px RC;letter-spacing:.08em;text-transform:uppercase}
</style></head><body><div class="card">
<h1>Live <span>Update</span></h1><div class="sub">Posts a score card to #game-streams</div>
<label>Game (Week 1)</label><div class="sel">Oklahoma State at #18 South Carolina <span>▾</span></div>
<div class="row"><div><label>Okla. State</label><div class="in">24</div></div><div><label>S. Carolina</label><div class="in">24</div></div></div>
<label>Quarter</label><div class="pills"><span class="pill">Q1</span><span class="pill">Q2</span><span class="pill">Half</span><span class="pill">Q3</span><span class="pill on">Q4</span><span class="pill">OT</span></div>
<label>Time left (optional)</label><div class="in">1:12</div>
<label>Tag</label><div class="pills"><span class="pill on">⏱️ Close game</span><span class="pill">🚨 Upset alert</span><span class="pill">🔥 Overtime</span></div>
<label>Your name</label><div class="sel">PIRATE <span>▾</span></div>
<div class="prev"><div class="t">⏱️ Close Game <b>LIVE</b></div><div class="r"><span>Oklahoma State</span><span>24</span></div><div class="r"><span>#18 South Carolina</span><span>24</span></div><div class="r" style="color:#f2b134;font-size:16px"><span>Q4 · 1:12</span><span>Preview</span></div></div>
<div class="btn">Post to Discord</div>
</div></body></html>`;
await writeFile(`${out}/live-form.png`, await shoot(form, { width: 420 }));
console.log("ok");
