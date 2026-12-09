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
// Page side:
//   GET  /api/book?k=                   -> everything the page shows
//   POST /api/book/bet    { k, bets: [{ legs: [{ id, odds }], stake }] }
//   POST /api/book/admin  { k, action: open|close|void|unvoid|lock|grade, game?, reason? }

import { DurableObject } from "cloudflare:workers";

export const BOOK_PATH = "/api/book";
const START = 10_000_00; // $10,000 a season, in cents
const MAX_LEGS = 10, MAX_DEC = 1001; // parlays top out at +100000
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
    this.sql.exec("CREATE INDEX IF NOT EXISTS bets_uid ON bets (uid, season)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS bets_status ON bets (status)");
  }
  get(k, d = null) { const r = this.sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray()[0]; return r ? JSON.parse(r.v) : d; }
  put(k, v) { this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", k, JSON.stringify(v)); }
  season() { return this.get("season", new Date().getFullYear()); }
  admins() { return new Set((this.get("admins", []) || []).map(String)); }
  member(uid) { return this.get("members", {})[uid] || null; }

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
    const bets = this.sql.exec("SELECT * FROM bets WHERE legs LIKE ?", `%"game":"${String(gameKey)}"%`).toArray();
    const cache = new Map(), g = (k) => { if (!cache.has(k)) cache.set(k, this.game(k)); return cache.get(k); };
    for (const b of bets) {
      const legs = JSON.parse(b.legs);
      for (const l of legs) {
        const G = g(l.game);
        l.res = !G ? "void" : G.status === "void" ? "void" : G.status === "final" ? (G.result?.grades?.[l.id] || "void") : null;
        l.why = G?.status === "void" ? G.result?.reason || "Voided" : undefined;
      }
      let status, payout = 0;
      if (legs.some((l) => l.res === "loss")) status = "lost";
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

  board(season) {
    const members = this.get("members", {});
    const rows = this.sql.exec("SELECT uid, cash FROM bank WHERE season = ?", season).toArray();
    const stats = new Map(this.sql.exec(`SELECT uid, SUM(CASE WHEN status='open' THEN stake ELSE 0 END) AS pending,
      SUM(CASE WHEN status='won' THEN 1 ELSE 0 END) AS w, SUM(CASE WHEN status='lost' THEN 1 ELSE 0 END) AS l,
      SUM(CASE WHEN status IN ('push','void') THEN 1 ELSE 0 END) AS p, SUM(CASE WHEN status IN ('won','lost') THEN stake ELSE 0 END) AS risked,
      SUM(CASE WHEN status IN ('won','lost') THEN payout - stake ELSE 0 END) AS net, MAX(CASE WHEN status='won' THEN payout - stake ELSE 0 END) AS best,
      COUNT(*) AS n FROM bets WHERE season = ? GROUP BY uid`, season).toArray().map((r) => [r.uid, r]));
    return rows.map((r) => {
      const s = stats.get(r.uid) || {}, m = members[r.uid] || {};
      const total = r.cash + (s.pending || 0);
      return { uid: r.uid, name: m.name || "Bettor", team: m.team || "", team_key: m.team_key ?? null, cash: r.cash, pending: s.pending || 0, total,
        profit: total - START, w: s.w || 0, l: s.l || 0, p: s.p || 0, n: s.n || 0, roi: s.risked ? (s.net || 0) / s.risked : 0, best: s.best || 0 };
    }).filter((x) => x.n > 0 || x.cash !== START).sort((a, b) => b.total - a.total || b.w - a.w);
  }

  view(uid) {
    const season = this.season(), admin = this.admins().has(uid), now = Date.now();
    const cash = this.cash(uid, season);
    const all = this.sql.exec("SELECT * FROM games WHERE season = ? ORDER BY week DESC, key", season).toArray().map((r) => this.row(r));
    const wk = Math.max(-1, ...all.filter((g) => g.status === "open" || g.status === "locked").map((g) => g.week));
    const lastWk = Math.max(-1, ...all.map((g) => g.week));
    const games = all.filter((g) => g.week === (wk >= 0 ? wk : lastWk) || g.status === "review");
    const mine = this.sql.exec("SELECT * FROM bets WHERE uid = ? AND season = ? ORDER BY at DESC LIMIT 200", uid, season).toArray().map(betOut);
    const pending = mine.filter((b) => b.status === "open").reduce((a, b) => a + b.stake, 0);
    const recent = this.sql.exec("SELECT * FROM bets WHERE season = ? AND status = 'won' ORDER BY settled DESC LIMIT 12", season).toArray()
      .map((b) => ({ ...betOut(b), name: this.member(b.uid)?.name || "Bettor" }));
    const out = { now, me: { uid, ...(this.member(uid) || { name: "You" }), admin }, open: !!this.get("open", false), season,
      bank: { cash, pending, start: START }, games, bets: mine, board: this.board(season), feed: recent };
    if (admin) {
      out.ledger = this.sql.exec("SELECT * FROM bets WHERE season = ? ORDER BY at DESC LIMIT 400", season).toArray()
        .map((b) => ({ ...betOut(b), uid: b.uid, name: this.member(b.uid)?.name || b.uid }));
      out.review = all.filter((g) => g.status === "review").map((g) => g.key);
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
        if (!G || !s || s.hidden) return { error: "Lines were updated. Refresh the board and re-add your picks." };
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
      case "lock": if (!G) break; this.sql.exec("UPDATE games SET lock_at = ?, lock_src = 'commish' WHERE key = ?", now, G.key); return { ok: true };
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
    if (sub === "/state" || sub === "/push" || sub === "/lock" || sub === "/result" || sub === "/game") {
      if (!server) return json({ error: "forbidden" }, 403);
      if (sub === "/state") {
        const games = {};
        for (const r of this.sql.exec("SELECT key, status, lock_at, lock_src, gg, posted_period, season, updated, lines_v FROM games").toArray())
          games[r.key] = { status: r.status, lock_at: r.lock_at, lock_src: r.lock_src, gg: !!r.gg, posted_period: r.posted_period, season: r.season, updated: r.updated, lines_v: r.lines_v || 1 };
        return json({ season: this.season(), open: !!this.get("open", false), games });
      }
      if (sub === "/game") { const G = this.game(url.searchParams.get("key")); return G ? json(G) : json({ error: "no such game" }, 404); }
      if (sub === "/push") {
        if (body.season) this.put("season", Number(body.season));
        if (body.members) this.put("members", body.members);
        if (body.admins) this.put("admins", body.admins.map(String));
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
        if (body.stream) { // a coach went live for this game: lock now, and it's proof the game was played (not simmed)
          this.sql.exec("UPDATE games SET gg = 1, lock_at = MIN(COALESCE(lock_at, ?), ?), lock_src = CASE WHEN lock_at IS NULL OR lock_at > ? THEN 'stream' ELSE lock_src END WHERE key = ?", Date.now(), Date.now(), Date.now(), G.key);
          return json({ ok: true });
        }
        if (body.gg) { this.sql.exec("UPDATE games SET gg = 1, lock_at = MIN(COALESCE(lock_at, ?), ?), lock_src = CASE WHEN lock_at IS NULL OR lock_at > ? THEN 'gg' ELSE lock_src END WHERE key = ?", Date.now(), Date.now(), Date.now(), G.key); return json({ ok: true }); }
        const at = Number(body.at);
        if (!Number.isFinite(at)) return json({ error: "bad time" }, 400);
        // a game time can only be set while the game is still open (never reopens a game that already locked)
        if (G.status !== "open" || G.lock_src === "commish" || G.lock_src === "gg" || G.lock_src === "stream") return json({ ok: true, skipped: G.status });
        this.sql.exec("UPDATE games SET lock_at = ?, lock_src = 'gametime' WHERE key = ?", at, G.key);
        return json({ ok: true });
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
    const k = String(url.searchParams.get("k") || body?.k || "");
    const [uid, sig] = k.split(".");
    if (!uid || !sig || sig !== (await viewerSig(this.env, uid))) return json({ error: "This link isn't valid. Use the Sportsbook link TD gave you." }, 403);
    const admin = this.admins().has(uid);
    if (!admin && !this.get("open", false)) return json({ error: "closed", message: "The TD Sportsbook isn't open yet. Stay tuned." }, 403);
    if (sub === "" && request.method === "GET") return json(this.view(uid));
    if (sub === "/bet" && request.method === "POST") {
      const r = this.placeBets(uid, body);
      return r.error ? json(r, 400) : json({ ...r, view: this.view(uid) });
    }
    if (sub === "/admin" && request.method === "POST") {
      const r = this.admin(uid, body);
      return r.error ? json(r, 400) : json({ ...r, view: this.view(uid) });
    }
    if (sub === "/can") return json({ ok: true });
    return json({ error: "not found" }, 404);
  }
}

function betOut(b) {
  return { id: b.id, at: b.at, stake: b.stake, odds: toAm(b.dec), dec: b.dec, legs: JSON.parse(b.legs), status: b.status, payout: b.payout, settled: b.settled };
}
