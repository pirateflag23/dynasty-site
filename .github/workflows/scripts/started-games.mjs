// Which games have kicked off (or finished), from the sportsbook's /state. Shared by the sync (press-row.mjs) and the
// dispatch Worker (dispatch/press.js), so writers don't treat a game as upcoming while its final waits for a sync.
//   gg         a coach went live on stream for it, or said "gg"
//   ready      "loading up" / "you ready" in the matchup chat
//   gametime   the kickoff time both coaches agreed on has passed
// The fallback lock ("default": nobody set a time) says nothing about whether it was played.
export function startedGames(games = {}, now = Date.now()) {
  return new Set(Object.entries(games || {}).filter(([, g]) => g.gg || g.status === "final"
    || (["ready", "stream", "gg", "gametime"].includes(g.lock_src) && g.lock_at && g.lock_at <= now)).map(([k]) => String(k)));
}
