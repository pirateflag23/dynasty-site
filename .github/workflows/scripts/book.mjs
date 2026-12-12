// TD Sportsbook sync (runs with every ODL sync). Sets the lines, then grades and voids.
//
//  1. Lines: every user-vs-user game of the current week gets opening lines once, as soon as the week's games exist
//     (spread, moneyline, total, alt spreads/totals, team totals, 1st-half team totals, player props with alt yardages).
//     Lines don't move after they post. Betting on a game locks at the kickoff time the coaches agree on in the matchup
//     chat (dispatch/gametimes.js tells the book), when either coach goes live on stream (dispatch/streams.js), when a coach says "gg", or 24 hours after the advance if no time is set.
//  2. Grading: when a game goes final, every pick is graded from the box score.
//       - no box score (force win/loss)                         -> game void, all its bets refunded / legs dropped
//       - listed in discord.config.json book.void (simmed)      -> game void
//       - first seen final in a later week than it was posted and nobody said "gg" (looks simmed at the advance)
//                                                               -> held for the commish to Grade or Void on the book page;
//                                                                  graded automatically after 36 hours if untouched
//  3. Bad beats: once a game is final, lines that lost by a hair (see isBadBeat in book-odds.mjs) post to a commish-only
//     #bad-beats channel (Badmin role + TD only; created if missing) with who lost on them, for show content.
//     Every main line counts; alt lines and alt prop yardages only when someone actually bet them. Posted once per game.
// Bets, bankrolls and the leaderboard live on the site (site/book.js); nothing about bets is in this public repo.
// Needs DYNASTY_API_KEY, DISCORD_BOT_TOKEN.
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { currentGames } from "./current-games.mjs";
import { projectGame, gameMarkets, propMarkets, leagueAverages, grade, missBy, isBadBeat } from "./book-odds.mjs";

const API = (process.env.DYNASTY_API_BASE || "https://dynasty.prestonchoate.dev/v1").replace(/\/$/, "");
const SITE = process.env.BOOK_SITE || "https://thedynastycfb.com/api/book";
const LOGO = "https://dynasty-proxy.jw1388954.workers.dev/logo/";
const { DYNASTY_API_KEY: DKEY, DISCORD_BOT_TOKEN: TOKEN } = process.env;
const DRY = process.env.DRY_RUN === "1";
const REVIEW_HOURS = 36, MIN_OPEN_HOURS = 48; // no agreed time: lock at the first scheduled advance at least 2 days after the week opens
const log = (...a) => console.log("[book]", ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = async (p, d = null) => { try { return JSON.parse(await readFile(p, "utf8")); } catch { return d; } };
const KEY = TOKEN ? createHash("sha256").update("td-book:" + TOKEN).digest("hex") : "";

async function api(path, tries = 4) {
  for (let i = 1; ; i++) {
    let r; try { r = await fetch(API + path, { headers: { Authorization: `Bearer ${DKEY}` } }); } catch (e) { if (i >= tries) throw e; await sleep(3000 * i); continue; }
    if (r.ok) return r.json();
    if ((r.status === 429 || r.status >= 500) && i < tries) { await sleep(3000 * i); continue; }
    throw new Error(`API ${path} -> ${r.status}`);
  }
}
async function site(method, path, body) {
  if (DRY && method !== "GET") { log(`[dry] ${method} ${path}`, JSON.stringify(body).slice(0, 300)); return { ok: true }; }
  const r = await fetch(SITE + path, { method, headers: { "x-book-key": KEY, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`site ${path} -> ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

// Scheduled advances: Wednesday 12:00 PM and Saturday 10:00 PM Eastern. Next one strictly after `from`.
function nextAdvance(from) {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", year: "numeric", month: "numeric", day: "numeric" });
  for (let i = 0; i <= 7; i++) {
    const p = fmt.formatToParts(new Date(from + i * 864e5)), g = (k) => p.find((x) => x.type === k).value;
    const h = { Wed: 12, Sat: 22 }[g("weekday")]; if (h == null) continue;
    const t = etMs(+g("year"), +g("month"), +g("day"), h, 0); if (t > from) return t;
  }
  return from + 72 * 3600e3;
}

// Eastern wall-clock time -> epoch ms
function etMs(y, mo, d, h, mi) {
  const want = Date.UTC(y, mo - 1, d, h, mi), fmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
  let t = want;
  for (let i = 0; i < 2; i++) { const p = fmt.formatToParts(new Date(t)), g = (k) => +p.find((x) => x.type === k).value; t += want - Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute")); }
  return t;
}

async function main() {
  const cfg = (await readJson("discord.config.json", {})).book || {};
  if (!cfg.enabled) return log("book.enabled is off in discord.config.json");
  if (!DKEY || !TOKEN) return log("needs DYNASTY_API_KEY and DISCORD_BOT_TOKEN");

  const league = (await api("/league")).data, cur = league.current_period, season = cur.season;
  const [sched, stand, tstats] = await Promise.all([api(`/schedule?season=${season}`), api("/standings"), api("/team-stats")]);
  const games = currentGames(sched.data, season);
  const st = new Map(stand.data.map((t) => [String(t.team_key), t]));
  const ts = new Map(tstats.data.map((t) => [String(t.team_key), t.stats]));
  const lg = leagueAverages(tstats.data);
  const players = (await readJson("data/player-stats-all.json", {}))?.data || [];
  const press = await readJson("data/press-row.json", {});
  const dstate = await readJson("data/discord-state.json", {});

  // bettors: every coach TD knows (Press Row has each team's coach Discord id)
  const members = {};
  for (const T of Object.values(press.teams || {})) if (T.coach_id && !T.vacant) members[T.coach_id] = { name: T.coach || T.gt || "Coach", team: T.team, team_key: T.team_key };
  const admins = (cfg.admins || []).map(String), testers = (cfg.testers || []).map(String);

  // coach tiers (book.coaches: name -> tier, book.tiers: tier -> points of margin) and pace (book.pace: name -> points)
  const tiers = cfg.tiers || {}, lc = (x) => String(x || "").toLowerCase();
  const coachOf = (tk) => Object.values(members).find((m) => String(m.team_key) === String(tk))?.name || "";
  const lookup = (map, tk) => {
    const c = lc(coachOf(tk)); if (!c) return null;
    const keys = Object.keys(map || {});
    const k = keys.find((x) => lc(x) === c) || keys.find((x) => c.includes(lc(x)));
    return k ? map[k] : null;
  };
  const skillOf = (tk) => { const t = lookup(cfg.coaches, tk); return { pts: Number(tiers[t] ?? 0), bad: t === "bad", tier: t || "average" }; };
  const paceOf = (tk) => Number(lookup(cfg.pace, tk) || 0);
  const linesV = Number(cfg.lines_version || 1);

  const state = await site("GET", "/state");
  const known = state.games || {};

  // ---------- 1. post lines for this week's user-vs-user games ----------
  const open = games.filter((g) => g.kind === "user_vs_user" && !g.played);
  const wk = open.length ? Math.min(...open.map((g) => g.week)) : null;
  const stale = (K) => K && K.status === "open" && (!K.lock_at || K.lock_at > Date.now()) && (K.lines_v || 1) < linesV;
  const fresh = open.filter((g) => g.week === wk && (!known[g.key] || stale(known[g.key])));
  const lockDefault = nextAdvance(Date.parse(cur.first_seen_at) + MIN_OPEN_HOURS * 3600e3);
  const side = (g, s) => {
    const k = String(g[s].team_key), S = st.get(k) || {}, coach = Object.values(members).find((m) => String(m.team_key) === k)?.name;
    return { name: g[s].team, team_key: g[s].team_key, abbr: dstate.abbr?.[k] || null, rank: S.rank && S.rank <= 25 ? S.rank : null,
      record: S.record || "", coach: coach || g[s].user_name || "", logo: LOGO + encodeURIComponent(g[s].team) };
  };
  // project every game of the week (not just new ones) so the high-pace games can be kept on top of the totals board
  const proj = new Map();
  for (const g of open.filter((x) => x.week === wk)) {
    const H = String(g.home.team_key), A = String(g.away.team_key), sH = skillOf(H), sA = skillOf(A);
    proj.set(String(g.key), { sH, sA, pace: paceOf(H) + paceOf(A), P: projectGame({ home: H, away: A, stH: st.get(H), stA: st.get(A), tsH: ts.get(H), tsA: ts.get(A), lg,
      skillH: sH.pts, skillA: sA.pts, badH: sH.bad, badA: sA.bad, paceH: paceOf(H), paceA: paceOf(A) }) });
  }
  // a pace coach's game always carries the week's highest total (and his team the highest team total)
  const normal = [...proj.values()].filter((x) => !x.pace);
  const topTotal = Math.max(0, ...normal.map((x) => x.P.total)), topTeam = Math.max(0, ...normal.map((x) => Math.max(x.P.ptsH, x.P.ptsA)));
  for (const x of proj.values()) if (x.pace) {
    const P = x.P, homeFast = paceOf(P.home) >= paceOf(P.away);
    const addT = Math.max(0, topTotal + 6 - P.total);
    let h = P.ptsH + addT * (homeFast ? 0.7 : 0.3), a = P.ptsA + addT * (homeFast ? 0.3 : 0.7);
    const fast = homeFast ? h : a, need = Math.max(0, topTeam + 4 - fast);
    if (homeFast) h += need; else a += need;
    x.P = { ...P, ptsH: h, ptsA: a, total: h + a, mu: h - a };
  }
  const posts = [];
  for (const g of fresh) {
    const H = String(g.home.team_key), A = String(g.away.team_key);
    const { sH, sA, P } = proj.get(String(g.key));
    const markets = [
      ...gameMarkets(g.key, P, { home: g.home.team, away: g.away.team }),
      ...propMarkets(g.key, "away", players.filter((p) => String(p.team_key) === A), ts.get(H), lg),
      ...propMarkets(g.key, "home", players.filter((p) => String(p.team_key) === H), ts.get(A), lg),
    ];
    posts.push({ key: String(g.key), week: g.week, season, label: g.displayed_week || `Week ${g.week - 1}`, date: g.date || "",
      home: side(g, "home"), away: side(g, "away"), lock_at: Math.max(lockDefault, Date.now() + 3600e3), markets,
      lines_v: linesV, replace: !!known[g.key] });
    log(`lines: ${g.away.team} at ${g.home.team}  ${g.home.team} ${-(Math.round(P.mu - 0.5) + 0.5)}  o/u ${Math.round(P.total - 0.5) + 0.5}  (${markets.length} prices; ${sA.tier} @ ${sH.tier})${known[g.key] ? " [re-posted]" : ""}`);
  }
  // push in small batches (request size), members/admins every run
  for (let i = 0; i < Math.max(1, posts.length); i += 4)
    await site("POST", "/push", { season, period: cur.id, members, admins, testers, limits: cfg.limits || undefined, games: posts.slice(i, i + 4) });

  // ---------- 1a. games still on the backup lock follow the current default (e.g. after the default rule changes) ----------
  for (const g of open.filter((x) => x.week === wk)) {
    const K = known[String(g.key)];
    if (K && K.status === "open" && K.lock_src === "default" && K.lock_at && K.lock_at > Date.now() && K.lock_at !== lockDefault) {
      await site("POST", "/lock", { game: String(g.key), at: lockDefault, default: true }); log(`default lock moved ${g.away.team} at ${g.home.team}`);
    }
  }

  // ---------- 1b. kickoff locks from the matchup chat names (backup for the dispatch hook) ----------
  //   "12-12-8pm-oklahoma-state-at-south-carolina" -> locks Sat 12/12 8:00 PM ET;  "✅-..." -> a coach said gg, lock now
  try {
    const guild = (await readJson("discord.config.json", {})).guild_id;
    const chans = new Map((await (await fetch(`https://discord.com/api/v10/guilds/${guild}/channels`, { headers: { Authorization: `Bot ${TOKEN}` } })).json()).map((c) => [c.id, c.name]));
    for (const [game, c] of Object.entries(dstate.chats || {})) {
      const K = known[game], name = chans.get(c.id);
      if (!K || K.status !== "open" || !name || K.lock_src === "commish") continue;
      if (/^(✅|completed)/u.test(name)) { if (!K.gg) { await site("POST", "/lock", { game, gg: true }); log(`gg lock ${name}`); } continue; }
      const m = name.match(/^(\d{1,2})-(\d{1,2})-(\d{1,2})(\d{2})?(am|pm)-/);
      if (!m || K.lock_src === "gg" || K.lock_src === "stream" || K.lock_src === "ready") continue;
      const now = new Date(), mo = +m[1], yr = now.getUTCFullYear() + (mo < now.getUTCMonth() + 1 - 6 ? 1 : 0);
      let h = +m[3] % 12; if (m[5] === "pm") h += 12;
      const at = etMs(yr, mo, +m[2], h, +(m[4] || 0));
      if (K.lock_at !== at) { await site("POST", "/lock", { game, at }); log(`kickoff lock ${name}`); }
    }
  } catch (e) { log("chat-name locks skipped:", e.message); }

  // ---------- 2. grade / void ----------
  const voidList = new Set((cfg.void || []).map(String));
  const byKey = new Map(games.map((g) => [String(g.key), g]));
  for (const [key, K] of Object.entries(known)) {
    if (K.status === "final") continue;
    const g = byKey.get(key);
    if (K.status === "void") {
      // an auto "force win" void that turned out to be a real game (the box score landed a sync later): grade it after all
      if (!g?.played || g.has_box_score === false || voidList.has(key)) continue;
      const V = await site("GET", `/game?key=${key}`).catch(() => null);
      if (!V || V.result?.manual || !/^Force win/.test(V.result?.reason || "")) continue;
      log(`un-void ${key}: box score showed up, it was played`);
    }
    if (voidList.has(key)) { await site("POST", "/result", { game: key, void: "Commish: simmed game, all bets void" }); log(`void (config) ${key}`); continue; }
    if (!g || !g.played) continue;
    if (g.has_box_score === false) {
      // the API can mark a game played a sync or two before its box score lands, so only call it a force win/loss
      // once the week has advanced past it (force results are entered at the advance)
      if (K.posted_period && K.posted_period === cur.id) { log(`waiting on box score ${key}`); continue; }
      await site("POST", "/result", { game: key, void: "Force win/loss: no game played, all bets void" }); log(`void (force) ${key}`); continue;
    }
    if (K.status === "review" && Date.now() - (K.updated || 0) < REVIEW_HOURS * 3600e3) continue;
    const G = await site("GET", `/game?key=${key}`);
    const box = (await api(`/games/${key}`)).data?.box_score;
    if (!box?.Home) { log(`no box score yet for ${key}`); continue; }
    const grades = {};
    for (const s of G.markets || []) grades[s.id] = grade(s.rule, g, box);
    // first seen final after the week rolled over, and nobody said "gg": probably simmed at the advance
    const review = K.status !== "review" && !K.gg && K.posted_period && K.posted_period !== cur.id;
    await site("POST", "/result", { game: key, grades, review, score: { home: g.home.score, away: g.away.score } });
    log(`${review ? "held for review" : "graded"} ${g.away.team} ${g.away.score} at ${g.home.team} ${g.home.score}`);
  }
}

// ---------- 3. bad beats (commish-only channel) ----------
const DC = "https://discord.com/api/v10";
async function dc(method, path, body) {
  if (DRY && method !== "GET") { log(`[dry] ${method} ${path}`, body ? JSON.stringify(body).slice(0, 1500) : ""); return { id: "dry" }; }
  for (let i = 1; ; i++) {
    const r = await fetch(DC + path, { method, body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: `Bot ${TOKEN}`, "Content-Type": "application/json", "User-Agent": "DiscordBot (https://thedynastycfb.com, 1.0) TD" } });
    if (r.status === 429 && i < 6) { const j = await r.json().catch(() => ({})); await sleep((j.retry_after || 1) * 1000 + 250); continue; }
    if (r.status >= 500 && i < 6) { await sleep(2000 * i); continue; }
    if (!r.ok) throw new Error(`Discord ${method} ${path} -> ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.status === 204 ? null : r.json();
  }
}
const money = (c) => "$" + Math.round(c / 100).toLocaleString("en-US");
const num = (x) => (Number.isInteger(x) ? String(x) : x.toFixed(1));
async function beatsChannel(cfgAll) {
  const guild = cfgAll.guild_id, name = cfgAll.channels?.bad_beats || "bad-beats";
  const chans = await dc("GET", `/guilds/${guild}/channels`);
  const have = chans.find((c) => c.type === 0 && c.name === name);
  if (have) return have.id;
  const VIEW = 1024, SEND = 2048, EMBED = 16384, HIST = 65536;
  const me = await dc("GET", "/users/@me");
  const role = (await dc("GET", `/guilds/${guild}/roles`)).find((r) => r.name.toLowerCase() === String(cfgAll.commish_role || "Badmin").toLowerCase());
  if (!role) throw new Error(`no ${cfgAll.commish_role} role found`);
  const ch = await dc("POST", `/guilds/${guild}/channels`, { name, type: 0, topic: "Commish only: sportsbook bad beats (lines that missed by a hair) for show content. Posted by TD after each final.",
    permission_overwrites: [{ id: guild, type: 0, allow: "0", deny: String(VIEW) }, { id: role.id, type: 0, allow: String(VIEW | HIST), deny: "0" },
      { id: me.id, type: 1, allow: String(VIEW | SEND | EMBED | HIST), deny: "0" }] });
  log(`created #${name} (commish only)`);
  return ch.id;
}
async function badBeats() {
  const cfgAll = await readJson("discord.config.json", {});
  if (!cfgAll.book?.enabled || cfgAll.book?.bad_beats === false || !DKEY || !TOKEN) return;
  const known = (await site("GET", "/state")).games || {};
  let chan = null;
  for (const [key, K] of Object.entries(known)) {
    // final, not posted yet, graded in the last 4 days (so turning this on doesn't dump the whole season)
    if (K.status !== "final" || K.beats || !K.updated || Date.now() - K.updated > 4 * 864e5) continue;
    const G = await site("GET", `/game?key=${key}`), sc = G.result?.score;
    if (!sc || !G.result?.grades) continue;
    const box = (await api(`/games/${key}`)).data?.box_score;
    if (!box?.Home) continue;
    const g = { home: { score: sc.home }, away: { score: sc.away } };
    const near = [];
    for (const s of G.markets || []) { const m = missBy(s.rule, g, box); if (isBadBeat(s.rule, m)) near.push({ s, m }); }
    const bets = near.length ? (await site("POST", "/beats", { game: key, ids: near.map((x) => x.s.id) })).bets || {} : {};
    const main = (s) => s.grp === "main" || (s.rule.k === "prop" && !s.alt) || (s.grp === "teamtotal");
    const rows = near.filter(({ s }) => bets[s.id]?.length || main(s))
      .sort((a, b) => (bets[b.s.id]?.length || 0) - (bets[a.s.id]?.length || 0) || a.m - b.m).slice(0, 20);
    if (rows.length) {
      chan ||= await beatsChannel(cfgAll);
      const A = G.away.abbr || G.away.name, H = G.home.abbr || G.home.name;
      const fields = rows.map(({ s, m }) => {
        const who = bets[s.id] || [], lost = who.reduce((t, b) => t + b.stake, 0), big = [...who].sort((a, b) => b.stake - a.stake)[0];
        const dead = who.filter((b) => b.legs > 1 && b.only_leg).sort((a, b) => b.to_win - a.to_win);
        const what = s.rule.k === "ml" ? `lost by ${num(m)}` : `missed by ${num(m)}`;
        const line = who.length
          ? `${who.length} ticket${who.length > 1 ? "s" : ""} · ${money(lost)} lost · biggest: ${big.name} ${money(big.stake)}` +
            (dead.length ? `\n💀 ${dead.length} parlay${dead.length > 1 ? "s" : ""} died on this leg alone (best: ${dead[0].name}, ${dead[0].legs} legs, would've paid ${money(dead[0].to_win)})` : "")
          : "No action on this one";
        const title = s.player ? `${s.player.name} ${s.mkt} ${s.label}` : `${s.mkt}: ${s.label}`;
        return { name: `${title} · ${what}`.slice(0, 256), value: line.slice(0, 1024) };
      });
      await dc("POST", `/channels/${chan}/messages`, { allowed_mentions: { parse: [] }, embeds: [{
        title: `🥶 Bad beats: ${A} ${sc.away}, ${H} ${sc.home}`, color: 0xc8102e, fields,
        footer: { text: "TD Sportsbook · commish only" }, timestamp: new Date().toISOString() }] });
      log(`bad beats posted ${A} at ${H} (${rows.length})`);
    }
    await site("POST", "/beats", { game: key, done: true });
  }
}

async function run() { await main(); try { await badBeats(); } catch (e) { log("bad beats skipped:", e.message); } }
run().catch((e) => { console.error("[book] failed:", e.message); process.exitCode = 0; });
