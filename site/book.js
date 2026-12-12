// TD Sportsbook: bets, bankrolls and grading, kept in one SQLite-backed Durable Object (BookStore).
//
// Who's who: every request from the page carries the bettor's personal key k=<discord id>.<sig> (the same signed key
// TD hands out for Coach's Office, so every bet traces back to one Discord account). Nothing else identifies a bettor.
// Until the book is launched (admin toggle), only admins (discord.config.json book.admins) can open it at all.
//
// Server side (the sync job and the dispatch Worker), header x-book-key = sha256("td-book:" + bot token):
//   GET  /api/book/state                -> { season, games: { key: { status, lock_at, lock_src, gg, posted_period } } }
//   GET  /api/book/game?key=            -> the game with its markets (for grading)
//   POST /api/book/push   { season, period, members, admins, games: [...] }   new games' lines (existing games are kept as posted)
//   POST /api/book/lock   { game, at?, gg?, stream? }  kickoff agreed in the matchup chat (at, ms) / "gg" said / a coach went live (lock now)
//   POST /api/book/result { game, grades?, void?, review? }  final grades per selection, or a void reason (force win / sim)
//   POST /api/book/beats  { game, ids?: [...] }  -> who lost on these near-miss lines (commish bad-beat alerts)
//   POST /api/book/beats  { game, done: true }   marks the game's bad beats as posted (/state shows beats: true)
// Page side:
//   GET  /api/book?k=                   -> everything the page shows
//   POST /api/book/bet    { k, bets: [{ legs: [{ id, odds }], stake }] }
//   POST /api/book/admin  { k, action: open|close|void|unvoid|lock|grade, game?, reason? }

import { DurableObject } from "cloudflare:workers";
import { gameMarkets } from "../.github/workflows/scripts/book-odds.mjs";
import { playCasino } from "./casino.js";

// Scheduled advances: Wednesday 12:00 PM and Saturday 10:00 PM Eastern. Next one strictly after `from`.
export function nextAdvance(from = Date.now()) {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" });
  const et = (y, mo, d, h) => { const want = Date.UTC(y, mo - 1, d, h, 0); let t = want;
    for (let i = 0; i < 2; i++) { const p = fmt.formatToParts(new Date(t)), g = (k) => +p.find((x) => x.type === k).value; t += want - Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute")); }
    return t; };
  for (let i = 0; i <= 7; i++) {
    const p = fmt.formatToParts(new Date(from + i * 864e5)), g = (k) => p.find((x) => x.type === k).value;
    const h = { Wed: 12, Sat: 22 }[g("weekday")]; if (h == null) continue;
    const t = et(+g("year"), +g("month"), +g("day"), h); if (t > from) return t;
  }
  return from + 72 * 3600e3;
}


export const BOOK_PATH = "/api/book";
const START = 10_000_00; // $10,000 a season, in cents
const MAX_LEGS = 10, MAX_DEC = 1001;
// bet limits in dollars (discord.config.json book.limits overrides): per straight bet, per parlay, and the most one bet can pay
const LIMITS = { max_bet: 1000, max_parlay_bet: 500, max_payout: 25000, casino_max: 100 }; // parlays top out at +100000
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const dec = (a) => (a > 0 ? 1 + a / 100 : 1 + 100 / -a);
const toAm = (d) => (d >= 2 ? Math.round((d - 1) * 100) : Math.round(-100 / (d - 1)));
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function bookKey(env) { return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("td-book:" + env.DISCORD_BOT_TOKEN))); }
async function viewerSig(env, uid) { // same signature as Coach's Office links
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.DISCORD_BOT_TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("office:" + uid))).slice(0, 24);
}

export class BookStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS games (key TEXT PRIMARY KEY, season INTEGER, week INTEGER, v TEXT NOT NULL, status TEXT NOT NULL,
      lock_at INTEGER, lock_src TEXT, gg INTEGER DEFAULT 0, posted_period INTEGER, result TEXT, updated INTEGER)`);
    this.sql.exec("CREATE TABLE IF NOT EXISTS bank (uid TEXT, season INTEGER, cash INTEGER NOT NULL, PRIMARY KEY (uid, season))");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS bets (id TEXT PRIMARY KEY, uid TEXT NOT NULL, season INTEGER, at INTEGER, stake INTEGER, legs TEXT,
      dec REAL, status TEXT, payout INTEGER DEFAULT 0, settled INTEGER)`);
    try { this.sql.exec("ALTER TABLE games ADD COLUMN lines_v INTEGER DEFAULT 1"); } catch { /* already there */ }
    // commish reversals: a voided bet (refunded, with a note the bettor sees)
    try { this.sql.exec("ALTER TABLE bets ADD COLUMN voided INTEGER DEFAULT 0"); } catch { /* already there */ }
    try { this.sql.exec("ALTER TABLE bets ADD COLUMN note TEXT"); } catch { /* already there */ }
    this.sql.exec("CREATE INDEX IF NOT EXISTS bets_uid ON bets (uid, season)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS casino (id TEXT PRIMARY KEY, uid TEXT NOT NULL, season INTEGER, at INTEGER, game TEXT, bet INTEGER, payout INTEGER, detail TEXT)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS casino_uid ON casino (uid, season)");
    // commish bankroll adjustments (grants / take-backs), shown to the bettor and kept out of his profit
    this.sql.exec("CREATE TABLE IF NOT EXISTS adjust (id TEXT PRIMARY KEY, uid TEXT NOT NULL, season INTEGER, at INTEGER, amount INTEGER, note TEXT, by TEXT)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS bets_status ON bets (status)");
  }
  get(k, d = null) { const r = this.sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray()[0]; return r ? JSON.parse(r.v) : d; }
  put(k, v) { this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", k, JSON.stringify(v)); }
  season() { return this.get("season", new Date().getFullYear()); }
  admins() { return new Set((this.get("admins", []) || []).map(String)); }
  // testers can see and bet before launch (no commish tools)
  limits() { return { ...LIMITS, ...(this.get("limits", {}) || {}) }; }
  testers() { return new Set((this.get("testers", []) || []).map(String)); }
  // league coaches (synced) plus guests: anyone in the Discord who got a link via /sportsbook (name only, no team)
  people() { return { ...(this.get("guests", {}) || {}), ...this.get("members", {}) }; }
  member(uid) { return this.people()[uid] || null; }

  game(key) { const r = this.sql.exec("SELECT * FROM games WHERE key = ?", String(key)).toArray()[0]; return r ? this.row(r) : null; }
  row(r) {
    const v = JSON.parse(r.v), now = Date.now();
    let status = r.status;
    if (status === "open" && r.lock_at && now >= r.lock_at) status = "locked";
    return { ...v, key: r.key, week: r.week, season: r.season, status, lock_at: r.lock_at, lock_src: r.lock_src, gg: !!r.gg, result: r.result ? JSON.parse(r.result) : null };
  }
  cash(uid, season = this.season()) {
    let r = this.sql.exec("SELECT cash FROM bank WHERE uid = ? AND season = ?", uid, season).toArray()[0];
    if (!r) { this.sql.exec("INSERT INTO bank (uid, season, cash) VALUES (?, ?, ?)", uid, season, START); return START; }
    return r.cash;
  }
  addCash(uid, season, delta) { this.cash(uid, season); this.sql.exec("UPDATE bank SET cash = cash + ? WHERE uid = ? AND season = ?", delta, uid, season); }

  // ---- settle every bet that has a leg in this game (safe to run any number of times: it applies only the change) ----
  regrade(gameKey) {
    return this.regradeRows(this.sql.exec("SELECT * FROM bets WHERE legs LIKE ?", `%"game":"${String(gameKey)}"%`).toArray());
  }
  regradeIds(ids) { return this.regradeRows(ids.map((id) => this.sql.exec("SELECT * FROM bets WHERE id = ?", id).toArray()[0]).filter(Boolean)); }
  // settle bets from their games' grades (safe to run any number of times: it applies only the change in payout)
  regradeRows(bets) {
    const cache = new Map(), g = (k) => { if (!cache.has(k)) cache.set(k, this.game(k)); return cache.get(k); };
    for (const b of bets) {
      if (b.status === "cashed" || b.status === "cancelled") continue; // settled early by the bettor: final
      const legs = JSON.parse(b.legs);
      for (const l of legs) {
        const G = g(l.game);
        if (l.manual) { l.res = "void"; l.why = l.manual; continue; } // commish voided this leg (pulled line)
        l.res = !G ? "void" : G.status === "void" ? "void" : G.status === "final" ? (G.result?.grades?.[l.id] || "void") : null;
        l.why = G?.status === "void" ? G.result?.reason || "Voided" : undefined;
      }
      let status, payout = 0;
      if (b.voided) { status = "void"; payout = b.stake; } // commish voided the whole bet: stake back
      else if (legs.some((l) => l.res === "loss")) status = "lost";
      else if (legs.some((l) => l.res == null)) status = "open";
      else {
        const live = legs.filter((l) => l.res === "win");
        const d = live.reduce((x, l) => x * dec(l.odds), 1);
        payout = Math.round(b.stake * d);
        status = live.length ? "won" : legs.some((l) => l.res === "push") ? "push" : "void";
      }
      const delta = payout - (b.payout || 0);
      if (delta) this.addCash(b.uid, b.season, delta);
      this.sql.exec("UPDATE bets SET legs = ?, status = ?, payout = ?, settled = ? WHERE id = ?",
        JSON.stringify(legs), status, payout, status === "open" ? null : Date.now(), b.id);
    }
    return bets.length;
  }
  // Cash out an open bet:
  //   every leg's game still before kickoff            -> cancel, full stake back
  //   some legs already won/pushed/voided, none lost,
  //   and every other leg's game still before kickoff  -> cash out = stake x odds of the legs already won
  //                                                       x ~0.955 per leg still to play (the fair chance it hits) x 0.95
  //   anything in progress (locked, not final) or lost -> no cash out
  quote(b) {
    if (b.status !== "open" || b.voided) return null;
    const legs = JSON.parse(b.legs);
    let won = 1, left = 0, done = 0;
    for (const l of legs) {
      if (l.manual) { done++; continue; }
      const G = this.game(l.game); if (!G) return null;
      const res = G.status === "void" ? "void" : G.status === "final" ? (G.result?.grades?.[l.id] || "void") : null;
      if (res === "loss") return null;
      if (res === "win") { won *= dec(l.odds); done++; continue; }
      if (res) { done++; continue; } // push / void: counts as 1.0
      if (G.status !== "open") return null; // game locked or being played: no cash out until it's final
      left++;
    }
    if (!done) return { type: "cancel", amount: b.stake };
    if (!left) return null; // everything's graded: regrade will settle it
    return { type: "cashout", amount: Math.max(1, Math.floor(b.stake * won * 0.955 ** left * 0.95)) };
  }
  cashOut(uid, betId, expect) {
    const b = this.sql.exec("SELECT * FROM bets WHERE id = ? AND uid = ?", String(betId || ""), uid).toArray()[0];
    if (!b) return { error: "No such bet." };
    const q = this.quote(b);
    if (!q) return { error: "This bet can't be cashed out right now (a game is underway, or a leg already lost)." };
    if (expect != null && Math.abs(Number(expect) - q.amount) > 1) return { error: "The cash-out amount changed. Check it and try again.", amount: q.amount };
    const note = q.type === "cancel" ? "Cancelled before kickoff: stake returned" : `Cashed out early for ${(q.amount / 100).toLocaleString("en-US", { style: "currency", currency: "USD" })}`;
    this.sql.exec("UPDATE bets SET status = ?, payout = ?, settled = ?, note = ? WHERE id = ?", q.type === "cancel" ? "cancelled" : "cashed", q.amount, Date.now(), note, b.id);
    this.addCash(uid, b.season, q.amount);
    return { ok: true, ...q };
  }

  setMarkets(key, markets) { this.sql.exec("UPDATE games SET v = ?, updated = ? WHERE key = ?", JSON.stringify({ ...JSON.parse(this.sql.exec("SELECT v FROM games WHERE key = ?", String(key)).one().v), markets }), Date.now(), String(key)); }
  betsOnSel(ids) {
    const set = new Set(ids), out = [];
    for (const b of this.sql.exec("SELECT id, legs FROM bets WHERE season = ?", this.season()).toArray())
      if (JSON.parse(b.legs).some((l) => set.has(l.id))) out.push(b.id);
    return out;
  }

  board(season) {
    const members = this.people();
    const rows = this.sql.exec("SELECT uid, cash FROM bank WHERE season = ?", season).toArray();
    const stats = new Map(this.sql.exec(`SELECT uid, SUM(CASE WHEN status='open' THEN stake ELSE 0 END) AS pending,
      SUM(CASE WHEN status='won' THEN 1 ELSE 0 END) AS w, SUM(CASE WHEN status='lost' THEN 1 ELSE 0 END) AS l,
      SUM(CASE WHEN status IN ('push','void') THEN 1 ELSE 0 END) AS p, SUM(CASE WHEN status IN ('won','lost') THEN stake ELSE 0 END) AS risked,
      SUM(CASE WHEN status IN ('won','lost') THEN payout - stake ELSE 0 END) AS net, MAX(CASE WHEN status='won' THEN payout - stake ELSE 0 END) AS best,
      COUNT(*) AS n FROM bets WHERE season = ? GROUP BY uid`, season).toArray().map((r) => [r.uid, r]));
    const adj = new Map(this.sql.exec("SELECT uid, SUM(amount) AS a FROM adjust WHERE season = ? GROUP BY uid", season).toArray().map((r) => [r.uid, r.a]));
    const cas = new Map(this.sql.exec("SELECT uid, SUM(payout - bet) AS net, COUNT(*) AS n FROM casino WHERE season = ? GROUP BY uid", season).toArray().map((r) => [r.uid, r]));
    return rows.map((r) => {
      const s = stats.get(r.uid) || {}, m = members[r.uid] || {}, c = cas.get(r.uid);
      const total = r.cash + (s.pending || 0);
      return { uid: r.uid, name: m.name || "Bettor", team: m.team || "", team_key: m.team_key ?? null, cash: r.cash, pending: s.pending || 0, total,
        profit: total - START - (adj.get(r.uid) || 0), adj: adj.get(r.uid) || 0, casino: c?.net || 0, casino_n: c?.n || 0, w: s.w || 0, l: s.l || 0, p: s.p || 0, n: s.n || 0, roi: s.risked ? (s.net || 0) / s.risked : 0, best: s.best || 0 };
    }).filter((x) => x.n > 0 || x.casino_n > 0 || x.cash !== START).sort((a, b) => b.profit - a.profit || b.w - a.w);
  }

  board3(season) {
    const all = this.sql.exec("SELECT * FROM games WHERE season = ? ORDER BY week DESC, key", season).toArray().map((r) => this.row(r));
    const wk = Math.max(-1, ...all.filter((g) => g.status === "open" || g.status === "locked").map((g) => g.week));
    const lastWk = Math.max(-1, ...all.map((g) => g.week));
    return { all, games: all.filter((g) => g.week === (wk >= 0 ? wk : lastWk) || g.status === "review") };
  }
  // house vs players: what the book and the casino have won (+) or lost (-) against the league this season
  house(season) {
    const sb = this.sql.exec("SELECT COALESCE(SUM(stake - payout), 0) AS net, COALESCE(SUM(stake), 0) AS handle, COUNT(*) AS n FROM bets WHERE season = ? AND status != 'open'", season).one();
    const cz = this.sql.exec("SELECT game, SUM(bet - payout) AS net, SUM(bet) AS handle, COUNT(*) AS n FROM casino WHERE season = ? GROUP BY game", season).toArray();
    const members = this.people(), per = new Map();
    for (const r of this.sql.exec("SELECT uid, SUM(stake - payout) AS net FROM bets WHERE season = ? AND status != 'open' GROUP BY uid", season).toArray()) per.set(r.uid, (per.get(r.uid) || 0) + r.net);
    for (const r of this.sql.exec("SELECT uid, SUM(bet - payout) AS net FROM casino WHERE season = ? GROUP BY uid", season).toArray()) per.set(r.uid, (per.get(r.uid) || 0) + r.net);
    const who = [...per].map(([uid, net]) => ({ name: members[uid]?.name || "Bettor", team: members[uid]?.team || "", net }));
    const casino = cz.reduce((a, r) => a + r.net, 0);
    return { net: sb.net + casino, book: { net: sb.net, handle: sb.handle, n: sb.n }, casino: { net: casino, games: cz },
      donors: who.filter((x) => x.net > 0).sort((a, b) => b.net - a.net).slice(0, 5), beaters: who.filter((x) => x.net < 0).sort((a, b) => a.net - b.net).slice(0, 5) };
  }

  // read-only book for anyone (no account): lines, results, leaderboard and recent hits
  publicView() {
    const season = this.season(), { games } = this.board3(season);
    const feed = this.sql.exec("SELECT * FROM bets WHERE season = ? AND status = 'won' ORDER BY settled DESC LIMIT 12", season).toArray()
      .map((b) => ({ ...betOut(b), name: this.member(b.uid)?.name || "Bettor", note: undefined }));
    return { public: true, now: Date.now(), open: true, season, me: { public: true }, bank: { cash: 0, pending: 0, start: START }, bets: [],
      games: games.filter((g) => g.status !== "review").map((g) => ({ ...g, markets: g.markets.filter((m) => !m.hidden && !m.pulled) })),
      board: this.board(season).map(({ uid, ...r }) => r), feed, house: this.house(season) };
  }

  view(uid) {
    const season = this.season(), admin = this.admins().has(uid), now = Date.now();
    const cash = this.cash(uid, season);
    const { all, games } = this.board3(season);
    const mine = this.sql.exec("SELECT * FROM bets WHERE uid = ? AND season = ? ORDER BY at DESC LIMIT 200", uid, season).toArray()
      .map((b) => ({ ...betOut(b), cashout: this.quote(b) }));
    const pending = mine.filter((b) => b.status === "open").reduce((a, b) => a + b.stake, 0);
    const recent = this.sql.exec("SELECT * FROM bets WHERE season = ? AND status = 'won' ORDER BY settled DESC LIMIT 12", season).toArray()
      .map((b) => ({ ...betOut(b), name: this.member(b.uid)?.name || "Bettor" }));
    // six team logos on the slot reels: your team first, then five league teams (reshuffled daily)
    const teams = [...new Set(Object.values(this.get("members", {})).map((m) => m.team).filter(Boolean))].sort();
    const day = Math.floor(now / 864e5), mineT = this.member(uid)?.team;
    const others = teams.filter((t) => t !== mineT).map((t, i) => [t, (i * 2654435761 + day * 40503) % 997]).sort((a, b) => a[1] - b[1]).map((x) => x[0]);
    const slotTeams = [...(mineT ? [mineT] : []), ...others].slice(0, 6);
    const casino = this.sql.exec("SELECT game, bet, payout, at FROM casino WHERE uid = ? AND season = ? ORDER BY at DESC LIMIT 25", uid, season).toArray();
    const adjustments = this.sql.exec("SELECT amount, note, at FROM adjust WHERE uid = ? AND season = ? ORDER BY at DESC LIMIT 20", uid, season).toArray();
    const out = { house: this.house(season), adjustments, now, me: { uid, ...(this.member(uid) || { name: "You" }), admin }, open: !!this.get("open", false), season, slotTeams, casino,
      bank: { cash, pending, start: START }, limits: this.limits(), games, bets: mine, board: this.board(season), feed: recent };
    if (admin) {
      out.ledger = this.sql.exec("SELECT * FROM bets WHERE season = ? ORDER BY at DESC LIMIT 400", season).toArray()
        .map((b) => ({ ...betOut(b), uid: b.uid, name: this.member(b.uid)?.name || b.uid }));
      out.review = all.filter((g) => g.status === "review").map((g) => g.key);
      out.members = Object.entries(this.people()).map(([id, m]) => ({ uid: id, name: m.name, team: m.team })).sort((a, b) => String(a.name).localeCompare(String(b.name)));
      out.casinoLog = this.sql.exec("SELECT uid, game, bet, payout, at FROM casino WHERE season = ? ORDER BY at DESC LIMIT 150", season).toArray()
        .map((r) => ({ ...r, name: this.member(r.uid)?.name || r.uid }));
      // where the money is: open action per pick, most bettors first (spot people loading up on a bad number)
      const act = new Map(), members = this.get("members", {});
      for (const b of this.sql.exec("SELECT uid, stake, legs, dec FROM bets WHERE season = ? AND status = 'open' AND voided = 0", season).toArray())
        for (const l of JSON.parse(b.legs)) {
          if (l.manual) continue;
          const a = act.get(l.id) || { id: l.id, game: l.game, label: l.player ? `${l.player} ${l.label}` : l.label, mkt: l.mkt, matchup: l.matchup, odds: l.odds, who: new Set(), handle: 0, liability: 0 };
          a.who.add(members[b.uid]?.name || b.uid); a.handle += b.stake; a.liability += Math.round(b.stake * b.dec); act.set(l.id, a);
        }
      out.action = [...act.values()].map((a) => {
        const G = all.find((g) => String(g.key) === String(a.game)), m = G?.markets.find((x) => x.id === a.id);
        return { ...a, who: [...a.who], bettors: a.who.size, fam: m?.fam, now: m ? m.odds : null, pulled: !!m?.pulled, status: G?.status };
      }).sort((x, y) => y.bettors - x.bettors || y.handle - x.handle).slice(0, 40);
    }
    return out;
  }

  placeBets(uid, req) {
    const season = this.season(), now = Date.now(), me = this.member(uid);
    const list = Array.isArray(req?.bets) ? req.bets.slice(0, 25) : [];
    if (!list.length) return { error: "Your bet slip is empty." };
    let cash = this.cash(uid, season);
    const total = list.reduce((a, b) => a + Math.round(Number(b.stake) * 100), 0);
    if (!(total > 0)) return { error: "Enter a stake." };
    if (total > cash) return { error: `Not enough in your bankroll ($${(cash / 100).toFixed(2)} available).` };
    const games = new Map(), changed = [], placed = [];
    const findSel = (id) => {
      const gk = String(id).split(":")[0];
      if (!games.has(gk)) games.set(gk, this.game(gk));
      const G = games.get(gk); if (!G) return {};
      return { G, s: G.markets.find((m) => m.id === id) };
    };
    // validate everything first, so a slip is all-or-nothing
    const plans = [];
    for (const b of list) {
      const stake = Math.round(Number(b.stake) * 100);
      if (!Number.isFinite(stake) || stake < 100) return { error: "Minimum bet is $1." };
      const legs = Array.isArray(b.legs) ? b.legs : [];
      if (!legs.length) return { error: "Empty bet." };
      if (legs.length > MAX_LEGS) return { error: `Parlays max out at ${MAX_LEGS} legs.` };
      const fams = new Map(), out = [];
      for (const l of legs) {
        const { G, s } = findSel(l.id);
        if (!G || !s || s.hidden || s.pulled) return { error: "Lines were updated. Refresh the board and re-add your picks." };
        if (G.status !== "open") return { error: `${G.away.name} at ${G.home.name} is locked: betting closed at kickoff.` };
        if (me?.team_key != null && (String(G.home.team_key) === String(me.team_key) || String(G.away.team_key) === String(me.team_key)))
          return { error: "You can't bet on your own game." };
        const prev = fams.get(s.fam);
        if (prev) {
          const kinds = new Set([prev.rule.k, s.rule.k]);
          if (kinds.has("ml") && kinds.has("spread")) return { error: `Spread and moneyline from the same game can't be on one slip (${G.away.name} at ${G.home.name}).` };
          return { error: `Only one line per market per slip: ${s.mkt}${s.player ? ` (${s.player.name})` : ""} is on there twice.` };
        }
        fams.set(s.fam, s);
        if (Number(l.odds) !== s.odds) changed.push({ id: s.id, odds: s.odds });
        out.push({ id: s.id, game: String(G.key), matchup: `${G.away.abbr || G.away.name} @ ${G.home.abbr || G.home.name}`, mkt: s.mkt,
          label: s.label, player: s.player?.name, odds: s.odds });
      }
      const d = out.reduce((x, l) => x * dec(l.odds), 1);
      if (d > MAX_DEC) return { error: "That parlay pays more than +100000. Trim a leg." };
      const Lm = this.limits(), cap = (out.length > 1 ? Lm.max_parlay_bet : Lm.max_bet) * 100;
      if (stake > cap) return { error: `Max ${out.length > 1 ? "parlay" : "straight"} bet is $${(cap / 100).toLocaleString("en-US")}.` };
      if (stake * (d - 1) > Lm.max_payout * 100) return { error: `Max win on one bet is $${Lm.max_payout.toLocaleString("en-US")}. Lower your wager to $${Math.floor(Lm.max_payout / (d - 1)).toLocaleString("en-US")} or less.` };
      plans.push({ stake, legs: out, d });
    }
    if (changed.length) return { error: "Odds changed on your slip. Review and place again.", changed };
    for (const p of plans) {
      const id = `${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
      this.sql.exec("INSERT INTO bets (id, uid, season, at, stake, legs, dec, status, payout) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 0)",
        id, uid, season, now, p.stake, JSON.stringify(p.legs), p.d);
      this.addCash(uid, season, -p.stake);
      cash -= p.stake;
      placed.push({ id, stake: p.stake, odds: toAm(p.d), legs: p.legs.length, toWin: Math.round(p.stake * (p.d - 1)) });
    }
    return { ok: true, placed, cash };
  }

  admin(uid, b) {
    if (!this.admins().has(uid)) return { error: "Commish only." };
    const now = Date.now(), G = b.game ? this.game(b.game) : null;
    switch (b.action) {
      case "open": this.put("open", true); return { ok: true };
      case "close": this.put("open", false); return { ok: true };
      case "grant": { // add (or take away, if negative) fake money; the bettor sees it with the note
        const to = String(b.to || ""), amt = Math.round(Number(b.amount) * 100);
        if (!to || !Number.isFinite(amt) || !amt || Math.abs(amt) > 1_000_000_00) return { error: "Pick a bettor and an amount." };
        const season = this.season();
        this.addCash(to, season, amt);
        this.sql.exec("INSERT INTO adjust (id, uid, season, at, amount, note, by) VALUES (?, ?, ?, ?, ?, ?, ?)",
          `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, to, season, now, amt, String(b.note || (amt > 0 ? "Bankroll top-up from the commish" : "Bankroll adjustment from the commish")).slice(0, 140), uid);
        return { ok: true, cash: this.cash(to, season) };
      }
      case "reset": { // wipe this season's bets, casino plays, bankrolls and adjustments (e.g. clearing test play before launch)
        const season = this.season();
        for (const t of ["bets", "casino", "bank", "adjust"]) this.sql.exec(`DELETE FROM ${t} WHERE season = ?`, season);
        this.sql.exec("DELETE FROM kv WHERE k LIKE 'bj:%'");
        return { ok: true };
      }
      case "voidbet": case "restorebet": {
        const B = this.sql.exec("SELECT * FROM bets WHERE id = ?", String(b.bet || "")).toArray()[0]; if (!B) break;
        const note = b.action === "voidbet" ? String(b.note || "Voided by the commish").slice(0, 160) : `Restored by the commish (was: ${B.note || "voided"})`.slice(0, 160);
        this.sql.exec("UPDATE bets SET voided = ?, note = ? WHERE id = ?", b.action === "voidbet" ? 1 : 0, note, B.id);
        return { ok: true, regraded: this.regradeIds([B.id]) };
      }
      case "kickoff": { // the game actually started at `at`: every bet on it placed after that is void (stake back, with a note)
        if (!G) break;
        const at = Number(b.at); if (!Number.isFinite(at)) return { error: "Bad time." };
        const when = new Date(at).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "2-digit" });
        const late = this.sql.exec("SELECT id FROM bets WHERE legs LIKE ? AND at > ? AND voided = 0", `%"game":"${G.key}"%`, at).toArray().map((r) => r.id);
        for (const id of late) this.sql.exec("UPDATE bets SET voided = 1, note = ? WHERE id = ?", `Placed after kickoff (game started ${when} ET): voided, stake returned`, id);
        if (!G.lock_at || G.lock_at > at) this.sql.exec("UPDATE games SET lock_at = ?, lock_src = 'commish' WHERE key = ?", at, G.key);
        return { ok: true, voided: late.length, regraded: this.regradeIds(late) };
      }
      case "pull": case "unpull": { // take a line off the board (one market family); optionally void the bets already on it
        if (!G) break;
        const raw = JSON.parse(this.sql.exec("SELECT v FROM games WHERE key = ?", G.key).one().v).markets;
        const hit = raw.filter((m) => m.fam === b.fam).map((m) => m.id);
        if (!hit.length) return { error: "No such line." };
        this.setMarkets(G.key, raw.map((m) => (m.fam === b.fam ? { ...m, pulled: b.action === "pull" || undefined } : m)));
        let voided = 0;
        if (b.action === "pull" && b.voidBets) {
          const note = String(b.note || "Line pulled: bad number. This pick is void").slice(0, 160), ids = new Set(hit), touched = [];
          for (const B of this.sql.exec("SELECT id, legs FROM bets WHERE legs LIKE ?", `%"game":"${G.key}"%`).toArray()) {
            const legs = JSON.parse(B.legs); let ch = false;
            for (const l of legs) if (ids.has(l.id) && !l.manual) { l.manual = note; ch = true; }
            if (ch) { this.sql.exec("UPDATE bets SET legs = ? WHERE id = ?", JSON.stringify(legs), B.id); touched.push(B.id); }
          }
          voided = touched.length; this.regradeIds(touched);
        }
        return { ok: true, voided };
      }
      case "odds": { // re-price one pick
        if (!G) break;
        const o = Math.round(Number(b.odds));
        if (!Number.isFinite(o) || Math.abs(o) < 100 || Math.abs(o) > 100000) return { error: "Odds look like -110 or +250." };
        const raw = JSON.parse(this.sql.exec("SELECT v FROM games WHERE key = ?", G.key).one().v).markets;
        if (!raw.some((m) => m.id === b.sel)) return { error: "No such pick." };
        this.setMarkets(G.key, raw.map((m) => (m.id === b.sel ? { ...m, odds: o, pulled: undefined } : m)));
        return { ok: true };
      }
      case "reline": { // new spread / total for a game: rebuild spread, moneyline, totals, alts and team totals around them
        if (!G) break;
        const raw = JSON.parse(this.sql.exec("SELECT v FROM games WHERE key = ?", G.key).one().v).markets;
        const curH = raw.find((m) => m.mkt === "Spread" && m.side === "home" && !m.hidden), curT = raw.find((m) => m.mkt === "Total" && m.side === "over" && !m.hidden);
        const sp = b.spread === "" || b.spread == null ? curH?.line : Number(b.spread), tot = b.total === "" || b.total == null ? curT?.line : Number(b.total);
        if (!Number.isFinite(sp) || !Number.isFinite(tot) || tot < 10 || tot > 200 || Math.abs(sp) > 60) return { error: "Spread like -13.5 (home team), total like 58.5." };
        const half = (x) => Math.round(x - 0.5) + 0.5, mu = half(-sp), T = half(tot);
        const fresh = gameMarkets(G.key, { mu, total: T, ptsH: (T + mu) / 2, ptsA: (T - mu) / 2 }, { home: G.home.name, away: G.away.name });
        const ids = new Set(fresh.map((m) => m.id)), GAME = new Set(["main", "altspread", "alttotal", "teamtotal"]);
        const used = new Set(this.sql.exec("SELECT legs FROM bets WHERE legs LIKE ?", `%"game":"${G.key}"%`).toArray().flatMap((r) => JSON.parse(r.legs).map((l) => l.id)));
        // props stay; old game lines that have bets stay hidden so they still grade
        const keep = raw.filter((m) => !GAME.has(m.grp) || (used.has(m.id) && !ids.has(m.id))).map((m) => (GAME.has(m.grp) ? { ...m, hidden: true } : m));
        this.setMarkets(G.key, [...fresh, ...keep]);
        return { ok: true, spread: -mu, total: T };
      }
      case "lock": if (!G) break; this.sql.exec("UPDATE games SET lock_at = ?, lock_src = 'commish' WHERE key = ?", now, G.key); return { ok: true };
      case "reopen": { // undo a lock that fired too early (e.g. a false "loading up"): open until `at`, or the next advance
        if (!G) break;
        if (G.status !== "locked") return { error: G.status === "open" ? "That game is already open." : "Only a locked game that hasn't been graded can reopen." };
        if (G.gg) return { error: "A coach went live or said gg for this game, so it was played. It stays locked." };
        const at = Number.isFinite(Number(b.at)) && Number(b.at) > now ? Number(b.at) : nextAdvance(now);
        this.sql.exec("UPDATE games SET lock_at = ?, lock_src = 'default', updated = ? WHERE key = ?", at, now, G.key);
        return { ok: true, until: at };
      }
      case "void": {
        if (!G) break;
        const reason = String(b.reason || "Simmed game: all bets void").slice(0, 120);
        const res = { ...(G.result || {}), reason, manual: true, prev: G.status === "void" ? G.result?.prev : G.status };
        this.sql.exec("UPDATE games SET status = 'void', result = ?, updated = ? WHERE key = ?", JSON.stringify(res), now, G.key);
        return { ok: true, regraded: this.regrade(G.key) };
      }
      case "unvoid": case "grade": {
        // back to graded if the sync already has the box score, otherwise back to waiting on the result
        if (!G) break;
        if (b.action === "grade" && !G.result?.grades) return { error: "No box score for this game yet." };
        const status = G.result?.grades ? "final" : "open";
        const res = { ...(G.result || {}), manual: false, reason: undefined, approved: true };
        this.sql.exec("UPDATE games SET status = ?, result = ?, updated = ? WHERE key = ?", status, JSON.stringify(res), now, G.key);
        return { ok: true, regraded: this.regrade(G.key) };
      }
    }
    return { error: "bad action" };
  }

  async fetch(request) {
    const url = new URL(request.url), sub = url.pathname.slice(BOOK_PATH.length);
    if (!this.env.DISCORD_BOT_TOKEN) return json({ error: "not set up" }, 503);
    const server = request.headers.get("x-book-key") === (await bookKey(this.env));
    let body = null;
    if (request.method === "POST") { try { body = await request.json(); } catch { return json({ error: "bad json" }, 400); } }

    // ---------- server ----------
    if (sub === "/state" || sub === "/push" || sub === "/lock" || sub === "/result" || sub === "/game" || sub === "/beats") {
      if (!server) return json({ error: "forbidden" }, 403);
      if (sub === "/state") {
        const games = {};
        for (const r of this.sql.exec("SELECT key, status, lock_at, lock_src, gg, posted_period, season, updated, lines_v, result FROM games").toArray())
          games[r.key] = { status: r.status, lock_at: r.lock_at, lock_src: r.lock_src, gg: !!r.gg, posted_period: r.posted_period, season: r.season, updated: r.updated, lines_v: r.lines_v || 1,
            beats: !!(r.result && JSON.parse(r.result).beats) };
        return json({ season: this.season(), open: !!this.get("open", false), games });
      }
      if (sub === "/game") { const G = this.game(url.searchParams.get("key")); return G ? json(G) : json({ error: "no such game" }, 404); }
      if (sub === "/push") {
        if (body.season) this.put("season", Number(body.season));
        if (body.members) this.put("members", body.members);
        if (body.admins) this.put("admins", body.admins.map(String));
        if (body.testers) this.put("testers", body.testers.map(String));
        if (body.limits) this.put("limits", { ...LIMITS, ...body.limits });
        let added = 0;
        for (const g of body.games || []) {
          if (!g?.key) continue;
          const { key, week, season, lock_at, markets, lines_v, replace, ...head } = g;
          const cur = this.sql.exec("SELECT v, status, lines_v FROM games WHERE key = ?", String(key)).toArray()[0];
          if (cur) {
            // re-posted lines (new line model): only while the game is still open and the new version is newer.
            // Picks already bet keep their old line (hidden from the board) so they still grade.
            if (!replace || cur.status !== "open" || (cur.lines_v || 1) >= (Number(lines_v) || 1)) continue;
            const G = this.game(key); if (!G || G.status !== "open") continue;
            const ids = new Set(markets.map((m) => m.id)), used = new Set();
            for (const b of this.sql.exec("SELECT legs FROM bets WHERE legs LIKE ?", `%"game":"${String(key)}"%`).toArray())
              for (const l of JSON.parse(b.legs)) if (l.game === String(key)) used.add(l.id);
            const keep = (JSON.parse(cur.v).markets || []).filter((m) => used.has(m.id) && !ids.has(m.id)).map((m) => ({ ...m, hidden: true }));
            this.sql.exec("UPDATE games SET v = ?, lines_v = ?, updated = ? WHERE key = ?", JSON.stringify({ ...head, markets: [...markets, ...keep] }), Number(lines_v) || 1, Date.now(), String(key));
            added++; continue;
          }
          this.sql.exec("INSERT INTO games (key, season, week, v, status, lock_at, lock_src, posted_period, updated, lines_v) VALUES (?, ?, ?, ?, 'open', ?, 'default', ?, ?, ?)",
            String(key), Number(season), Number(week), JSON.stringify({ ...head, markets }), Number(lock_at) || null, Number(body.period) || null, Date.now(), Number(lines_v) || 1);
          added++;
        }
        return json({ ok: true, added });
      }
      if (sub === "/lock") {
        const G = this.game(body.game); if (!G) return json({ ok: true, skipped: "no lines for this game" });
        if (body.ready) { // a coach said he's loading up / ready in the matchup chat: lock now
          this.sql.exec("UPDATE games SET lock_at = MIN(COALESCE(lock_at, ?), ?), lock_src = CASE WHEN lock_at IS NULL OR lock_at > ? THEN 'ready' ELSE lock_src END WHERE key = ?", Date.now(), Date.now(), Date.now(), G.key);
          return json({ ok: true });
        }
        if (body.stream) { // a coach went live for this game: lock now, and it's proof the game was played (not simmed)
          this.sql.exec("UPDATE games SET gg = 1, lock_at = MIN(COALESCE(lock_at, ?), ?), lock_src = CASE WHEN lock_at IS NULL OR lock_at > ? THEN 'stream' ELSE lock_src END WHERE key = ?", Date.now(), Date.now(), Date.now(), G.key);
          return json({ ok: true });
        }
        if (body.gg) { this.sql.exec("UPDATE games SET gg = 1, lock_at = MIN(COALESCE(lock_at, ?), ?), lock_src = CASE WHEN lock_at IS NULL OR lock_at > ? THEN 'gg' ELSE lock_src END WHERE key = ?", Date.now(), Date.now(), Date.now(), G.key); return json({ ok: true }); }
        const at = Number(body.at);
        if (!Number.isFinite(at)) return json({ error: "bad time" }, 400);
        if (body.default) { // the sync's backup lock moved: only touches games still on the default lock
          if (G.status !== "open" || G.lock_src !== "default") return json({ ok: true, skipped: G.lock_src });
          this.sql.exec("UPDATE games SET lock_at = ? WHERE key = ?", Math.max(at, Date.now() + 3600e3), G.key);
          return json({ ok: true });
        }
        // a game time can only be set while the game is still open (never reopens a game that already locked)
        if (G.status !== "open" || G.lock_src === "commish" || G.lock_src === "gg" || G.lock_src === "stream" || G.lock_src === "ready") return json({ ok: true, skipped: G.status });
        this.sql.exec("UPDATE games SET lock_at = ?, lock_src = 'gametime' WHERE key = ?", at, G.key);
        return json({ ok: true });
      }
      if (sub === "/beats") {
        const G = this.game(body.game); if (!G) return json({ error: "no such game" }, 404);
        if (body.done) { this.sql.exec("UPDATE games SET result = ? WHERE key = ?", JSON.stringify({ ...(G.result || {}), beats: Date.now() }), G.key); return json({ ok: true }); }
        const want = new Set((body.ids || []).map(String)), out = {};
        for (const b of this.sql.exec("SELECT * FROM bets WHERE status = 'lost' AND COALESCE(voided, 0) = 0 AND legs LIKE ?", `%"game":"${String(G.key)}"%`).toArray()) {
          const legs = JSON.parse(b.legs);
          for (const l of legs) {
            if (l.game !== String(G.key) || !want.has(l.id) || l.res !== "loss") continue;
            const others = legs.filter((x) => x !== l);
            (out[l.id] ||= []).push({ name: this.member(b.uid)?.name || "Bettor", stake: b.stake, to_win: Math.round(b.stake * b.dec), legs: legs.length,
              // a parlay that lost ONLY on this leg (every other leg won, pushed, voided or is still to play)
              only_leg: !others.some((x) => x.res === "loss") });
          }
        }
        return json({ ok: true, bets: out });
      }
      if (sub === "/result") {
        const G = this.game(body.game); if (!G) return json({ error: "no such game" }, 404);
        if (G.result?.manual) return json({ ok: true, skipped: "commish voided this game" });
        if (G.result?.approved && G.status === "final") return json({ ok: true, skipped: "already graded" });
        const res = { ...(G.result || {}), grades: body.grades || G.result?.grades, reason: body.void || undefined, at: Date.now(), score: body.score || G.result?.score };
        const status = body.void ? "void" : body.review ? "review" : "final";
        this.sql.exec("UPDATE games SET status = ?, result = ?, updated = ? WHERE key = ?", status, JSON.stringify(res), Date.now(), G.key);
        return json({ ok: true, regraded: this.regrade(G.key) });
      }
    }

    // ---------- page ----------
    if (sub === "/public" && request.method === "GET") {
      if (!this.get("open", false)) return json({ error: "closed", message: "The TD Sportsbook opens soon." }, 403);
      return json(this.publicView());
    }
    // /sportsbook in Discord: is this Discord user a league coach (or admin/tester)? yes/no only, no link
    if (sub === "/member" && request.method === "GET") {
      const u = String(url.searchParams.get("u") || "");
      const m = this.member(u);
      return json({ ok: !!u, coach: !!this.get("members", {})[u], open: !!this.get("open", false), name: m?.name || null, team: m?.team || null });
    }
    const k = String(url.searchParams.get("k") || body?.k || "");
    const [uid, sig] = k.split(".");
    if (!uid || !sig || sig !== (await viewerSig(this.env, uid))) return json({ error: "This link isn't valid. Use the Sportsbook link TD gave you." }, 403);
    const admin = this.admins().has(uid);
    if (!admin && !this.testers().has(uid) && !this.get("open", false)) return json({ error: "closed", message: "The TD Sportsbook isn't open yet. Stay tuned." }, 403);
    // /sportsbook (bot): remember a non-coach Discord member's name so he shows up right on the leaderboard
    if (sub === "/hello" && request.method === "POST") {
      const name = String(body?.name || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 32);
      if (name && !this.get("members", {})[uid]) { const g = this.get("guests", {}) || {}; g[uid] = { name, guest: true }; this.put("guests", g); }
      return json({ ok: true });
    }
    if (sub === "" && request.method === "GET") return json(this.view(uid));
    if (sub === "/cashout" && request.method === "POST") {
      const r = this.cashOut(uid, body.bet, body.amount);
      return r.error ? json(r, 400) : json({ ...r, view: this.view(uid) });
    }
    if (sub === "/bet" && request.method === "POST") {
      const r = this.placeBets(uid, body);
      return r.error ? json(r, 400) : json({ ...r, view: this.view(uid) });
    }
    if (sub === "/admin" && request.method === "POST") {
      const r = this.admin(uid, body);
      return r.error ? json(r, 400) : json({ ...r, view: this.view(uid) });
    }
    if (sub === "/can") return json({ ok: true });
    if (sub === "/casino" && request.method === "POST") {
      const r = playCasino(this, uid, body, this.limits().casino_max);
      return r.error ? json(r, 400) : json(r);
    }
    return json({ error: "not found" }, 404);
  }
}

function betOut(b) {
  return { id: b.id, at: b.at, stake: b.stake, odds: toAm(b.dec), dec: b.dec, legs: JSON.parse(b.legs), status: b.status, payout: b.payout, settled: b.settled, note: b.note || undefined, voided: !!b.voided };
}
