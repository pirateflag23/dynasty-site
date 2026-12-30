// "If the season ended today" CFP bracket graphic → PNG.
// renderBracket({ label, sub, seeds:[{seed,name,record,rank,conference,user,coach,logo,champ}], note, siteLogo, colors })
//   12 seeds, straight seeding: 1-4 get byes; first round 5v12, 6v11, 7v10, 8v9 at the higher seed;
//   quarterfinals 1 vs 8/9, 4 vs 5/12, 2 vs 7/10, 3 vs 6/11; semis 1-side vs 4-side, 2-side vs 3-side.
import { fonts, esc, CONF, short, badge, BADGE_CSS, shoot } from "./common.mjs";

function team(t, colors, champLabel = "CHAMP") {
  if (!t) return `<div class="tm tbd"><b class="sd"></b><div class="nm"><b>TBD</b></div></div>`;
  const c1 = (colors[t.name] || [])[0] || "#555555";
  return `<div class="tm${t.user ? " user" : ""}" style="--tc:${c1}"><b class="sd">${t.seed}</b>${badge(t.name, t.logo, colors, 38)}
    <div class="nm"><b>${esc(short(t.name))}</b>
      <small>${t.rank ? `No. ${t.rank} · ` : ""}${esc(t.record)} · ${esc(CONF[t.conference] || t.conference || "")}${t.champ ? `<em class="ch">${esc(champLabel)}</em>` : ""}${t.user && t.coach ? `<em>🎮 ${esc(t.coach)}</em>` : ""}</small></div></div>`;
}

export async function renderBracket({ label = "", sub = "", seeds = [], note = "", siteLogo = "", colors = {}, bowls = {}, champLabel = "CHAMP", chromeChannel = "chrome" }) {
  const fontCss = await fonts();
  const S = (n) => seeds.find((t) => t.seed === n);
  // pod = first-round game feeding a bye seed; order so the semifinal pairs sit next to each other
  const pods = [[1, 8, 9], [4, 5, 12], [2, 7, 10], [3, 6, 11]];
  const pod = ([bye, a, b], i) => `<div class="pod">
      <div class="game fr"><div class="gl">First round · at No. ${a}</div>${team(S(a), colors, champLabel)}${team(S(b), colors, champLabel)}</div>
      <div class="arrow"></div>
      <div class="game qf"><div class="gl">Quarterfinal${bowls[bye] ? ` · ${esc(bowls[bye])}` : ""}</div>${team(S(bye), colors, champLabel)}<div class="tm win"><b class="sd"></b><div class="nm"><b>Winner ${a}/${b}</b></div></div></div>
    </div>`;
  const html = `<!doctype html><html><head><style>
${fontCss}
${BADGE_CSS}
*{box-sizing:border-box;margin:0;padding:0}
body{width:1200px;background:#0d0e0f;font-family:R,sans-serif;color:#ededee}
.card{background:linear-gradient(180deg,#17181a,#0f1011);overflow:hidden}
header{position:relative;display:flex;align-items:center;gap:22px;padding:24px 36px 22px;background:#000;border-bottom:5px solid #cc0000}
header::after{content:"";position:absolute;right:0;top:0;bottom:0;width:420px;background:repeating-linear-gradient(115deg,transparent 0 18px,rgba(204,0,0,.10) 18px 36px)}
header img{height:80px;position:relative;z-index:1;filter:drop-shadow(0 2px 4px rgba(0,0,0,.6))}
.ttl{position:relative;z-index:1}
.ttl small{display:block;font:700 15px RC;letter-spacing:.22em;color:#cc0000;text-transform:uppercase}
.ttl h1{font:800 54px/0.95 RC;text-transform:uppercase}.ttl h1 span{color:#cc0000}
.meta{margin-left:auto;text-align:right;position:relative;z-index:1;font:700 22px RC;text-transform:uppercase;line-height:1.15}
.meta small{display:block;font:500 15px R;color:#9a9b9e;text-transform:none}
.body{display:grid;grid-template-columns:1fr 250px;gap:22px;padding:22px 28px 8px}
.pods{display:grid;gap:14px}
.pair{display:grid;gap:10px;padding:10px;border-radius:10px;background:rgba(255,255,255,.025);border:1px solid #232527}
.pod{display:grid;grid-template-columns:1fr 34px 1fr;align-items:center}
.game{background:#1b1c1e;border-radius:8px;padding:6px 8px 8px;border:1px solid #2a2c2e}
.gl{font:700 11px RC;letter-spacing:.16em;text-transform:uppercase;color:#6c6d6f;margin:0 0 5px 4px}
.qf .gl{color:#cc0000}
.tm{position:relative;display:grid;grid-template-columns:30px 40px 1fr;gap:9px;align-items:center;height:52px;padding:0 10px;margin-top:4px;border-radius:6px;overflow:hidden;
  background:linear-gradient(90deg,color-mix(in srgb,var(--tc,#333) 30%,#232426) 0,#232426 45%)}
.tm::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--tc,#444)}
.tm.tbd,.tm.win{background:#202123;grid-template-columns:30px 1fr}.tm.win .nm b,.tm.tbd .nm b{color:#7d7e81;font:700 17px RC}
.sd{font:800 24px RC;text-align:center;color:#fff}
.nm{min-width:0}.nm b{display:block;font:700 20px/1.05 RC;text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.nm b i{font-style:normal;font:700 13px RC;color:#9a9b9e;margin-right:5px;vertical-align:2px}
.nm small{display:block;font:500 12px R;color:#9a9b9e;letter-spacing:.04em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.nm em{font-style:normal;margin-left:6px;padding:0 6px;border-radius:3px;background:#cc0000;color:#fff;font:700 10.5px R;letter-spacing:.04em}
.nm em.ch{background:#f2b134;color:#121213}
.arrow{height:2px;background:#3a3c3e;margin:0 4px;position:relative}.arrow::after{content:"";position:absolute;right:-2px;top:-5px;border-left:9px solid #3a3c3e;border-top:6px solid transparent;border-bottom:6px solid transparent}
.side{display:grid;grid-template-rows:1fr auto 1fr;gap:14px}
.box{background:#1b1c1e;border:1px solid #2a2c2e;border-radius:10px;padding:14px;display:flex;flex-direction:column;justify-content:center;text-align:center}
.box small{font:700 12px RC;letter-spacing:.18em;text-transform:uppercase;color:#cc0000}
.box b{display:block;font:700 19px/1.2 RC;text-transform:uppercase;margin-top:6px}
.box span{display:block;font:500 13px R;color:#9a9b9e;margin-top:4px}
.title{background:linear-gradient(160deg,#2a0d10,#1b1c1e);border-color:#cc0000}
.title b{font-size:24px}
footer{display:flex;justify-content:space-between;gap:20px;padding:12px 36px 18px;font:500 13.5px R;color:#9a9b9e;border-top:1px solid #26282a;margin-top:12px}
footer b{color:#ededee;font-weight:700}
</style></head><body><div class="card">
<header>${siteLogo ? `<img src="${siteLogo}" onerror="this.remove()">` : ""}<div class="ttl"><small>If the season ended today</small><h1>CFP <span>Bracket</span></h1></div>
  <div class="meta">${esc(label)}<small>${esc(sub)}</small></div></header>
<div class="body">
  <div class="pods"><div class="pair">${pod(pods[0], 0)}${pod(pods[1], 1)}</div><div class="pair">${pod(pods[2], 2)}${pod(pods[3], 3)}</div></div>
  <div class="side">
    <div class="box"><small>Semifinal</small><b>No. 1 / 8 / 9</b><span>vs</span><b>No. 4 / 5 / 12</b></div>
    <div class="box title"><small>National Championship</small><b>🏆</b><span>Semifinal winners</span></div>
    <div class="box"><small>Semifinal</small><b>No. 2 / 7 / 10</b><span>vs</span><b>No. 3 / 6 / 11</b></div>
  </div>
</div>
<footer><span>${esc(note)}</span><span><b>thedynastycfb.com</b></span></footer>
</div></body></html>`;
  return shoot(html, { chromeChannel });
}
