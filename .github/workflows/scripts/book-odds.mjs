// TD Sportsbook: pricing and grading (pure functions, no I/O). Used by book.mjs.
//
// Model, calibrated on this dynasty's user-vs-user games (Weeks 1-5, 2026):
//   home margin ~ Normal(mu, 14)   total ~ Normal(T, 17)   team total sd 10.5, 1st-half team total sd 7
//   mu = 1.6 (home) + rating gap (off vs def, ~0.8 pt per overall point) + scoring form (shrunk by games played)
// Every line is a half point (x.5), so nothing pushes. Prices carry a small vig like a real book.
//
// Selection = one clickable price. Shape:
//   { id, fam, grp, mkt, label, sub?, line?, odds, rule: {...} }
//   fam   parlay family: one pick per family per slip (spread + alt spreads + moneyline share one family per game,
//         so a spread and the moneyline of the same game can never be parlayed; same for a total and its alt lines,
//         a team total and its alts, a player's stat and its alt yardages)
//   rule  how it's graded from the box score (see grade())

const HOME_EDGE = 1.6, SD_MARGIN = 14, SD_TOTAL = 17, SD_TT = 10.5, SD_1H = 7, FIRST_HALF = 0.48;
const UVU_TEAM_PTS = 29.5; // user-vs-user games average ~59 total

// ---------- math ----------
function erf(x) { // Abramowitz-Stegun 7.1.26
  const s = Math.sign(x); x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return s * y;
}
export const Phi = (z) => 0.5 * (1 + erf(z / Math.SQRT2));
const pOver = (line, m, sd) => 1 - Phi((line - m) / sd); // P(X > line)
function poissonCdf(k, lam) { let s = 0, t = Math.exp(-lam); for (let i = 0; i <= k; i++) { s += t; t *= lam / (i + 1); } return s; }
const half = (x) => Math.floor(x) + 0.5; // nearest x.5 at or below x+0.5
const nearHalf = (x) => Math.round(x - 0.5) + 0.5;
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

// ---------- odds ----------
export function toAmerican(q) {
  q = clamp(q, 0.015, 0.985);
  let a = q >= 0.5 ? -100 * q / (1 - q) : 100 * (1 - q) / q;
  const step = Math.abs(a) >= 1000 ? 50 : Math.abs(a) >= 300 ? 10 : 5;
  a = Math.round(a / step) * step;
  if (a > -100 && a < 100) a = a < 0 ? -100 : 100;
  return a === -100 ? 100 : a;
}
export const decimal = (a) => (a > 0 ? 1 + a / 100 : 1 + 100 / -a);
export const fmtOdds = (a) => (a > 0 ? `+${a}` : `${a}`);
// fair probability -> price with vig (main lines ~-110/-110)
const price = (p, vig = 0.0227) => toAmerican(clamp(p, 0.01, 0.99) + vig);
// two-sided main line: if it's close to a coin flip, show the classic -110 / -110
function pair(p, vig = 0.0227) { return Math.abs(p - 0.5) < 0.035 ? [-110, -110] : [price(p, vig), price(1 - p, vig)]; }
// drop prices nobody would take or that would be silly long shots
const sane = (a) => a >= -2000 && a <= 5000;

// ---------- team projection ----------
// st: standings row {overall, offense, defense}; ts: team-stats row .stats; lg: league per-team averages
function form(ts, lg) {
  const g = ts?.GamesPlayed || 0; if (!g) return { off: 0, def: 0 };
  const w = g / (g + 3);
  return { off: w * ((ts.OffPointsPerGame || lg.ppg) - lg.ppg), def: w * ((ts.DefPointsPerGame || lg.ppg) - lg.ppg) };
}
// skill: coach tier in points of margin vs an average league coach (discord.config.json book.tiers);
// pace: extra points a coach's games put up (e.g. Jumper: his team +pace, his opponent +pace/3)
export function projectGame({ home, away, stH, stA, tsH, tsA, lg, skillH = 0, skillA = 0, paceH = 0, paceA = 0, badH = false, badA = false }) {
  const fH = form(tsH, lg), fA = form(tsA, lg);
  const rate = (st, k) => Number(st?.[k] ?? st?.overall ?? 80);
  // in user-vs-user games the coach matters more than the roster: ratings count for ~0.5 pt of margin per point
  let ptsH = UVU_TEAM_PTS + HOME_EDGE / 2 + 0.25 * (rate(stH, "offense") - rate(stA, "defense")) + 0.3 * (fH.off + fA.def) + skillH / 2 - skillA / 2;
  let ptsA = UVU_TEAM_PTS - HOME_EDGE / 2 + 0.25 * (rate(stA, "offense") - rate(stH, "defense")) + 0.3 * (fA.off + fH.def) + skillA / 2 - skillH / 2;
  ptsH += paceH + paceA / 3; ptsA += paceA + paceH / 3;
  // spread caps: a bad coach rarely loses by more than ~3 TDs; nobody's a 4-TD favorite
  const raw = ptsH - ptsA, cap = (raw > 0 ? badA : badH) ? 20 : 27, mid = (ptsH + ptsA) / 2, mu = clamp(raw, -cap, cap);
  const h = clamp(mid + mu / 2, 7, 80), a = clamp(mid - mu / 2, 7, 80);
  return { home, away, ptsH: h, ptsA: a, mu: h - a, total: h + a };
}

// ---------- game markets ----------
export function gameMarkets(gk, P, names) {
  const out = [], H = names.home, A = names.away;
  const add = (s) => { if (sane(s.odds)) out.push({ ...s, id: `${gk}:${s.id}` }); };
  const famSide = `${gk}:side`, famTot = `${gk}:total`;

  // spread (home line = -L)
  const L = nearHalf(P.mu), pHomeCovers = pOver(L, P.mu, SD_MARGIN);
  const [sh, sa] = pair(pHomeCovers);
  add({ id: `sp:h:${-L}`, fam: famSide, grp: "main", mkt: "Spread", label: `${H} ${sgn(-L)}`, side: "home", line: -L, odds: sh, rule: { k: "spread", side: "home", line: -L } });
  add({ id: `sp:a:${L}`, fam: famSide, grp: "main", mkt: "Spread", label: `${A} ${sgn(L)}`, side: "away", line: L, odds: sa, rule: { k: "spread", side: "away", line: L } });
  // moneyline
  const pH = Phi(P.mu / SD_MARGIN);
  add({ id: "ml:h", fam: famSide, grp: "main", mkt: "Moneyline", label: H, side: "home", odds: price(pH, 0.025), rule: { k: "ml", side: "home" } });
  add({ id: "ml:a", fam: famSide, grp: "main", mkt: "Moneyline", label: A, side: "away", odds: price(1 - pH, 0.025), rule: { k: "ml", side: "away" } });
  // total
  const T = nearHalf(P.total), pO = pOver(T, P.total, SD_TOTAL);
  const [to, tu] = pair(pO);
  add({ id: `to:o:${T}`, fam: famTot, grp: "main", mkt: "Total", label: `Over ${T}`, side: "over", line: T, odds: to, rule: { k: "total", ou: "o", line: T } });
  add({ id: `to:u:${T}`, fam: famTot, grp: "main", mkt: "Total", label: `Under ${T}`, side: "under", line: T, odds: tu, rule: { k: "total", ou: "u", line: T } });

  // alternate spreads: every 3 points, 18 each way (home line shown; away is the mirror)
  for (let d = -18; d <= 18; d += 3) {
    if (!d) continue;
    const l = L + d, p = pOver(l, P.mu, SD_MARGIN);
    add({ id: `asp:h:${-l}`, fam: famSide, grp: "altspread", mkt: "Alternate Spread", label: `${H} ${sgn(-l)}`, side: "home", line: -l, odds: price(p, 0.03), rule: { k: "spread", side: "home", line: -l } });
    add({ id: `asp:a:${l}`, fam: famSide, grp: "altspread", mkt: "Alternate Spread", label: `${A} ${sgn(l)}`, side: "away", line: l, odds: price(1 - p, 0.03), rule: { k: "spread", side: "away", line: l } });
  }
  // alternate totals: every 3 points, 15 each way
  for (let d = -15; d <= 15; d += 3) {
    if (!d) continue;
    const l = T + d, p = pOver(l, P.total, SD_TOTAL);
    add({ id: `ato:o:${l}`, fam: famTot, grp: "alttotal", mkt: "Alternate Total", label: `Over ${l}`, side: "over", line: l, odds: price(p, 0.03), rule: { k: "total", ou: "o", line: l } });
    add({ id: `ato:u:${l}`, fam: famTot, grp: "alttotal", mkt: "Alternate Total", label: `Under ${l}`, side: "under", line: l, odds: price(1 - p, 0.03), rule: { k: "total", ou: "u", line: l } });
  }
  // team totals (full game + 1st half), each team its own family
  for (const [side, name, pts] of [["home", H, P.ptsH], ["away", A, P.ptsA]]) {
    const t = nearHalf(pts), p = pOver(t, pts, SD_TT), [o, u] = pair(p);
    add({ id: `tt:${side}:o:${t}`, fam: `${gk}:tt:${side}`, grp: "teamtotal", mkt: `${name} Team Total`, label: `Over ${t}`, side: "over", line: t, odds: o, rule: { k: "tt", side, ou: "o", line: t } });
    add({ id: `tt:${side}:u:${t}`, fam: `${gk}:tt:${side}`, grp: "teamtotal", mkt: `${name} Team Total`, label: `Under ${t}`, side: "under", line: t, odds: u, rule: { k: "tt", side, ou: "u", line: t } });
    const hm = pts * FIRST_HALF, ht = nearHalf(hm), hp = pOver(ht, hm, SD_1H), [ho, hu] = pair(hp);
    add({ id: `h1:${side}:o:${ht}`, fam: `${gk}:h1:${side}`, grp: "teamtotal", mkt: `${name} 1st Half Team Total`, label: `Over ${ht}`, side: "over", line: ht, odds: ho, rule: { k: "tt", side, ou: "o", line: ht, half: 1 } });
    add({ id: `h1:${side}:u:${ht}`, fam: `${gk}:h1:${side}`, grp: "teamtotal", mkt: `${name} 1st Half Team Total`, label: `Under ${ht}`, side: "under", line: ht, odds: hu, rule: { k: "tt", side, ou: "u", line: ht, half: 1 } });
  }
  return out;
}
const sgn = (x) => (x > 0 ? `+${x}` : `${x}`);

// ---------- player props ----------
const PROPS = {
  passYards: { mkt: "Passing Yards", sd: (m) => 0.28 * m + 15, steps: [150, 200, 250, 300, 350, 400, 450], grp: "qb" },
  passTD: { mkt: "Passing TDs", pois: true, grp: "qb" },
  rushYards: { mkt: "Rushing Yards", sd: (m) => 0.45 * m + 12, steps: [25, 50, 75, 100, 125, 150, 200], grp: "rush" },
  receivingYards: { mkt: "Receiving Yards", sd: (m) => 0.5 * m + 10, steps: [40, 60, 80, 100, 125, 150, 200], grp: "rec" },
  receiveReceptions: { mkt: "Receptions", sd: (m) => 1.15 * Math.sqrt(Math.max(m, 1)) + 0.5, steps: [3, 5, 7, 9], grp: "rec" },
  tds: { mkt: "Anytime Touchdown", grp: "td" },
  defenseTotalTackles: { mkt: "Tackles", pois: true, grp: "def" },
  defenseSacks: { mkt: "Sacks", pois: true, grp: "def" },
};
const RB = new Set(["HB", "RB", "FB"]), REC = new Set(["WR", "TE", "HB"]), DEF = new Set(["MIKE", "WILL", "SAM", "SS", "FS", "CB", "LEDG", "REDG", "DT"]);
const per = (p, k) => (p.stats?.[k] || 0) / Math.max(1, p.stats?.gamesPlayed || 1);
const by = (arr, f) => [...arr].sort((a, b) => f(b) - f(a));

// players: this team's season rows (player-stats-all); opp: opponent's team-stats .stats; lg: league per-team averages
export function propMarkets(gk, side, players, opp, lg) {
  const out = [], ps = players.filter((p) => (p.stats?.gamesPlayed || 0) >= 1);
  const passF = clamp(((opp?.DefPassYardsPerGame || lg.passYpg) / lg.passYpg) ** 0.6, 0.8, 1.2);
  const rushF = clamp(((opp?.DefRushYardsPerGame || lg.rushYpg) / lg.rushYpg) ** 0.6, 0.8, 1.2);
  const ptsF = clamp(((opp?.DefPointsPerGame || lg.ppg) / lg.ppg) ** 0.7, 0.75, 1.3);
  const who = (p) => ({ pk: p.player_key, name: p.name, full: `${p.first_name || ""} ${p.last_name || p.name}`.trim(), pos: p.position, jersey: p.jersey });

  const yards = (p, stat, f, min = 8) => {
    const C = PROPS[stat], m = per(p, stat) * f; if (m < min) return;
    const sd = C.sd(m), line = nearHalf(m), [o, u] = pair(pOver(line, m, sd));
    const P = who(p), fam = `${gk}:p:${p.player_key}:${stat}`, base = { fam, grp: C.grp, mkt: C.mkt, player: P, side };
    out.push({ ...base, id: `${gk}:p:${p.player_key}:${stat}:o:${line}`, label: `Over ${line}`, line, ou: "o", odds: o, rule: { k: "prop", pk: p.player_key, stat, ou: "o", line } });
    out.push({ ...base, id: `${gk}:p:${p.player_key}:${stat}:u:${line}`, label: `Under ${line}`, line, ou: "u", odds: u, rule: { k: "prop", pk: p.player_key, stat, ou: "u", line } });
    // alt yardages: "N+" milestones, priced off the same curve
    for (const n of C.steps) {
      if (n <= m - 1.6 * sd || n > m + 2.3 * sd || n - 0.5 === line) continue; // (n+ at the main line is just the over)
      const a = price(pOver(n - 0.5, m, sd), 0.035); if (!sane(a)) continue;
      out.push({ ...base, id: `${gk}:p:${p.player_key}:${stat}:m:${n}`, grp: C.grp, alt: true, label: `${n}+`, line: n - 0.5, ou: "o", odds: a, rule: { k: "prop", pk: p.player_key, stat, ou: "o", line: n - 0.5 } });
    }
  };
  const count = (p, stat, f, minLam) => {
    const C = PROPS[stat], lam = per(p, stat) * f; if (lam < minLam) return;
    // the x.5 line whose over is closest to a coin flip
    let k = 0; for (let j = 1; j < 40; j++) if (Math.abs(0.5 - (1 - poissonCdf(j, lam))) < Math.abs(0.5 - (1 - poissonCdf(k, lam)))) k = j;
    const line = k + 0.5, pO = 1 - poissonCdf(k, lam), [o, u] = pair(pO, 0.03);
    const P = who(p), fam = `${gk}:p:${p.player_key}:${stat}`, base = { fam, grp: C.grp, mkt: C.mkt, player: P, side };
    if (sane(o)) out.push({ ...base, id: `${gk}:p:${p.player_key}:${stat}:o:${line}`, label: `Over ${line}`, line, ou: "o", odds: o, rule: { k: "prop", pk: p.player_key, stat, ou: "o", line } });
    if (sane(u)) out.push({ ...base, id: `${gk}:p:${p.player_key}:${stat}:u:${line}`, label: `Under ${line}`, line, ou: "u", odds: u, rule: { k: "prop", pk: p.player_key, stat, ou: "u", line } });
  };
  const anyTd = (p) => {
    const g = p.stats?.gamesPlayed || 0, tds = (p.stats?.rushTD || 0) + (p.stats?.receiveTouchdowns || 0);
    // shrink toward ~0.45 TDs a game, and cap it: nobody's a lock to score (max ~-230)
    const lam = Math.min(1.1, ((tds + 0.9) / (g + 2)) * ptsF); if (lam < 0.12) return;
    const a = price(1 - Math.exp(-lam), 0.04); if (!sane(a)) return;
    out.push({ fam: `${gk}:p:${p.player_key}:tds`, grp: "td", mkt: "Anytime Touchdown", player: who(p), side, id: `${gk}:p:${p.player_key}:tds:o:0.5`, label: "Scores a TD", line: 0.5, ou: "o", odds: a, rule: { k: "prop", pk: p.player_key, stat: "tds", ou: "o", line: 0.5 } });
  };

  const qb = by(ps.filter((p) => p.position === "QB"), (p) => p.stats.passAttempts || 0)[0];
  if (qb && (qb.stats.passAttempts || 0) >= 10) {
    yards(qb, "passYards", passF);
    count(qb, "passTD", passF * ptsF ** 0.5, 0.6);
    if (per(qb, "rushYards") >= 25) yards(qb, "rushYards", rushF);
  }
  const rbs = by(ps.filter((p) => RB.has(p.position)), (p) => p.stats.rushAttempts || 0).slice(0, 2);
  for (const [i, rb] of rbs.entries()) { if (i && per(rb, "rushAttempts") < 8) continue; yards(rb, "rushYards", rushF); anyTd(rb); }
  const recs = by(ps.filter((p) => REC.has(p.position)), (p) => p.stats.receivingYards || 0).slice(0, 3);
  for (const r of recs) { yards(r, "receivingYards", passF); yards(r, "receiveReceptions", passF ** 0.5, 1.5); if (!rbs.includes(r)) anyTd(r); }
  if (qb && per(qb, "rushTD") >= 0.4) anyTd(qb);
  const tk = by(ps.filter((p) => DEF.has(p.position)), (p) => per(p, "defenseTotalTackles"))[0];
  if (tk) count(tk, "defenseTotalTackles", 1, 3);
  const sk = by(ps.filter((p) => DEF.has(p.position)), (p) => per(p, "defenseSacks"))[0];
  if (sk && per(sk, "defenseSacks") >= 0.35) {
    const lam = per(sk, "defenseSacks"), a = price(1 - Math.exp(-lam), 0.04);
    if (sane(a)) out.push({ fam: `${gk}:p:${sk.player_key}:defenseSacks`, grp: "def", mkt: "Sacks", player: who(sk), side, id: `${gk}:p:${sk.player_key}:defenseSacks:o:0.5`, label: "1+ Sack", line: 0.5, ou: "o", odds: a, rule: { k: "prop", pk: sk.player_key, stat: "defenseSacks", ou: "o", line: 0.5 } });
  }
  return out;
}

// league per-team averages from /team-stats
export function leagueAverages(teamStats) {
  const rows = teamStats.map((t) => t.stats).filter((s) => s?.GamesPlayed);
  const avg = (k) => rows.reduce((a, s) => a + (s[k] || 0), 0) / Math.max(1, rows.length);
  return { ppg: avg("OffPointsPerGame") || 26, passYpg: avg("DefPassYardsPerGame") || 230, rushYpg: avg("DefRushYardsPerGame") || 160 };
}

// ---------- grading ----------
// box: /games/{key} .box_score ; g: schedule game (home/away team_key). Returns 'win' | 'loss' | 'push' | 'void'
export function grade(rule, g, box) {
  const hs = g.home.score, as = g.away.score;
  const my = (side) => (side === "home" ? hs : as), their = (side) => (side === "home" ? as : hs);
  const cmp = (x, line, ou) => (x === line ? "push" : (ou === "o" ? x > line : x < line) ? "win" : "loss");
  switch (rule.k) {
    case "ml": return my(rule.side) > their(rule.side) ? "win" : my(rule.side) < their(rule.side) ? "loss" : "push";
    case "spread": { const v = my(rule.side) + rule.line - their(rule.side); return v > 0 ? "win" : v < 0 ? "loss" : "push"; }
    case "total": return cmp(hs + as, rule.line, rule.ou);
    case "tt": {
      if (!rule.half) return cmp(my(rule.side), rule.line, rule.ou);
      const q = (rule.side === "home" ? box?.Home : box?.Away)?.Quarters;
      if (!Array.isArray(q) || q.length < 2) return "void";
      return cmp((q[0] || 0) + (q[1] || 0), rule.line, rule.ou);
    }
    case "prop": {
      const p = (box?.Players || []).find((x) => String(x.Key) === String(rule.pk));
      // didn't play = void (no action), like a real book
      if (!p || !((p.Stats?.genDownsPlayed || 0) > 0 || Object.values(p.Stats || {}).some((v) => v))) return "void";
      const s = p.Stats || {};
      const v = rule.stat === "tds" ? (s.rushTD || 0) + (s.receiveTouchdowns || 0) + (s.puntReturnTouchdown || 0) + (s.kickReturnTouchdowns || 0) : s[rule.stat] || 0;
      return cmp(v, rule.line, rule.ou);
    }
  }
  return "void";
}

// How far a selection that LOST fell short (always > 0), or null if it won, pushed or voided.
// Used for the commish-only bad-beat alerts (book.mjs).
export function missBy(rule, g, box) {
  if (grade(rule, g, box) !== "loss") return null;
  const hs = g.home.score, as = g.away.score;
  const my = (side) => (side === "home" ? hs : as), their = (side) => (side === "home" ? as : hs);
  switch (rule.k) {
    case "ml": return their(rule.side) - my(rule.side);
    case "spread": return their(rule.side) - my(rule.side) - rule.line;
    case "total": return Math.abs(hs + as - rule.line);
    case "tt": {
      if (!rule.half) return Math.abs(my(rule.side) - rule.line);
      const q = (rule.side === "home" ? box?.Home : box?.Away)?.Quarters || [];
      return Math.abs((q[0] || 0) + (q[1] || 0) - rule.line);
    }
    case "prop": {
      const s = (box?.Players || []).find((x) => String(x.Key) === String(rule.pk))?.Stats || {};
      const v = rule.stat === "tds" ? (s.rushTD || 0) + (s.receiveTouchdowns || 0) + (s.puntReturnTouchdown || 0) + (s.kickReturnTouchdowns || 0) : s[rule.stat] || 0;
      return Math.abs(v - rule.line);
    }
  }
  return null;
}

// Bad-beat cutoffs: spreads/totals/team totals within 1.5, moneylines lost by 3 or less, yardage props within 2,
// count props (receptions, pass TDs, tackles) by half a stat. 0.5-line props (anytime TD, 1+ sack) never count.
export const BEAT_YARDS = new Set(["passYards", "rushYards", "receivingYards"]);
export function isBadBeat(rule, miss) {
  if (miss == null || miss <= 0) return false;
  if (rule.k === "ml") return miss <= 3;
  if (rule.k === "prop") { if (rule.line <= 0.5) return false; return miss <= (BEAT_YARDS.has(rule.stat) ? 2 : 0.5); }
  return miss <= 1.5;
}
