// Drops leftover games from the previous season that the Dynasty API's /schedule still returns
// after the year rolls over (e.g. last season's National Championship, week 21, marked played,
// sitting next to the new season's Week 0-3 games). Without this, "latest played week" jumps to 21.
//
// A played game is a leftover when its week is past the first week that is still mostly unplayed.
// (A single orphaned unplayed game can't trigger this: the week must be at least half unplayed.)
import { readFileSync } from "node:fs";

// Coaches who left the league but are still in the in-game dynasty: discord.config.json "vacated" { team: gamertag }.
// Their team counts as an open job (CPU) everywhere until they're removed in-game. It's tied to the gamertag, so a new
// coach at that school counts as a coach right away.
const gt = (s) => String(s ?? "").toLowerCase();
let gone = null;
const left = () => (gone ??= new Set((() => { try { return Object.values(JSON.parse(readFileSync("discord.config.json", "utf8")).vacated || {}); } catch { return []; } })().map(gt)));
export const activeMembers = (res) => (left().size && res?.data ? { ...res, data: res.data.filter((m) => !left().has(gt(m.user_name))) } : res);
function openJobs(g) {
  if (g.played || !left().size) return g; // finished games keep the coach who played them
  const side = (t) => (t && left().has(gt(t.user_name)) ? { ...t, user_id: -1, user_name: "CPU" } : t);
  const home = side(g.home), away = side(g.away);
  if (home === g.home && away === g.away) return g;
  const n = [home, away].filter((t) => t.user_name !== "CPU").length;
  return { ...g, home, away, kind: n === 2 ? "user_vs_user" : n ? "user_vs_cpu" : "cpu_vs_cpu" };
}

export function currentGames(games = [], curSeason = null) {
  let gs = left().size ? games.map(openJobs) : games;
  const seasons = new Set(gs.map((g) => g.season).filter(Boolean));
  if (curSeason && seasons.size > 1 && seasons.has(curSeason)) gs = gs.filter((g) => !g.season || g.season === curSeason);
  const byWeek = new Map();
  for (const g of gs) { const b = byWeek.get(g.week) || { n: 0, open: 0 }; b.n++; if (!g.played) b.open++; byWeek.set(g.week, b); }
  const openWeeks = [...byWeek].filter(([, b]) => b.open * 2 >= b.n).map(([w]) => w);
  if (!openWeeks.length) return gs;
  const firstOpen = Math.min(...openWeeks);
  return gs.filter((g) => !g.played || g.week <= firstOpen);
}
