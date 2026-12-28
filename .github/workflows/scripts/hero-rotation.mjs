// Homepage "Final" card rotation → data/hero.json { league_id, key, since, next:[keys], known:[keys], seen, shown }.
// Matt's rule: a different league game at least every 24 hours, sooner when a new one goes final.
//  - A league game that just went final takes over right away.
//  - Otherwise the card moves to the next game in the queue every 24 hours: latest week first, newest finals first,
//    games that haven't been featured yet before any repeat.
// The site applies the same rules itself (heroGame in index.html), so it stays on time even when no sync runs.
// User-vs-user games with a box score only (force wins have none).
import { readFile, writeFile } from "node:fs/promises";
import { currentGames } from "./current-games.mjs";

const DAY = 864e5, FILE = "data/hero.json";
const API = (process.env.DYNASTY_API_BASE || "https://dynasty.prestonchoate.dev/v1").replace(/\/$/, "");

export function rotate(prev, games, league, now = Date.now()) {
  const st = prev?.league_id === league ? prev : { shown: {}, seen: {} };
  const first = !prev || prev.league_id !== league;
  const finals = games.filter((g) => g.played && g.has_box_score && g.kind === "user_vs_user");
  if (!finals.length) return { league_id: league, key: null, since: null, next: [], known: [], seen: {}, shown: {} };
  const by = new Map(finals.map((g) => [g.key, g]));
  const seen = {}, shown = Object.fromEntries(Object.entries(st.shown).filter(([k]) => by.has(+k)));
  for (const g of finals) seen[g.key] = st.seen[g.key] ?? (first ? 0 : now);
  const rank = (g) => (g.home.rank_at_game || 40) + (g.away.rank_at_game || 40);
  const order = (a, b) => b.week - a.week || seen[b.key] - seen[a.key] || rank(a) - rank(b) || a.key - b.key;
  const weeks = [...new Set(finals.map((g) => g.week))].sort((a, b) => b - a).slice(0, 2);
  const queue = (cur) => { const pool = finals.filter((g) => g.key !== cur && weeks.includes(g.week));
    return [...pool.filter((g) => !shown[g.key]).sort(order), ...pool.filter((g) => shown[g.key]).sort((a, b) => shown[a.key] - shown[b.key] || order(a, b))].map((g) => g.key); };
  let key = by.has(st.key) ? st.key : null, since = key ? st.since : now;
  const fresh = finals.filter((g) => (first ? !shown[g.key] : st.seen[g.key] == null)).sort(order);
  if (fresh.length) { key = fresh[0].key; since = now; }
  else if (!key) key = queue(null)[0];
  else {
    const steps = Math.floor((now - since) / DAY); // same arithmetic as the site, using the queue it was given
    if (steps > 0) {
      const q = (st.next || []).filter((k) => by.has(k)), list = q.length ? q : queue(key);
      for (let i = 1; i <= steps && list.length; i++) { key = list[(i - 1) % list.length]; shown[key] = since + i * DAY; }
      since += steps * DAY;
    }
  }
  shown[key] ||= since;
  shown[key] = Math.max(shown[key], since);
  return { league_id: league, key, since, next: queue(key), known: finals.map((g) => g.key), seen, shown };
}

if (process.argv[1]?.endsWith("hero-rotation.mjs")) {
  const get = async (p) => { for (let i = 1; ; i++) { const r = await fetch(API + p, { headers: { Authorization: `Bearer ${process.env.DYNASTY_API_KEY}` } }).catch(() => null);
    if (r?.ok) return r.json(); if (i >= 4) throw new Error(`API ${p} → ${r?.status ?? "network"}`); await new Promise((s) => setTimeout(s, 5000 * i)); } };
  const prev = await readFile(FILE, "utf8").then(JSON.parse).catch(() => null);
  const [lg, sc] = await Promise.all([get("/league"), get("/schedule")]);
  const out = rotate(prev, currentGames(sc.data, lg.data.current_period?.season), lg.data.league_id);
  const txt = JSON.stringify(out);
  if (txt !== JSON.stringify(prev)) await writeFile(FILE, txt);
  const g = sc.data.find((x) => x.key === out.key);
  console.log(`[hero] ${g ? `${g.away.team} at ${g.home.team}` : "no league finals yet"}${prev?.key === out.key ? "" : " (new)"}, ${out.next.length} queued`);
}
