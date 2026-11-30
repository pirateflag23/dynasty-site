// Arcade record watcher: checks the site's Breakaway and Ball Knower University leaderboards every cron
// tick (2 min). When the #1 score goes up, it fires the "Arcade record post" GitHub Action, which renders
// the NEW LEAGUE RECORD graphic and posts it to #general. The first check only remembers the current
// records (no post), so turning this on doesn't announce old scores.

const SITE = "https://thedynastycfb.com";
const REPO = "pirateflag23/dynasty-site";
const GAMES = [
  { game: "breakaway", path: "/api/breakaway/scores", score: (r) => r.yards, sub: (r) => (r.tds ? `${r.tds} touchdown${r.tds === 1 ? "" : "s"}` : "") },
  { game: "bku", path: "/api/bku/scores", score: (r) => r.points, sub: (r) => (r.correct ? `${r.correct} straight correct` : "") },
];

export async function runArcade(env) {
  if (!env.GREETER || !env.GH_TOKEN) return { skipped: "needs GREETER KV and GH_TOKEN" };
  const out = [];
  for (const g of GAMES) {
    try {
      const r = await fetch(`${SITE}${g.path}?t=${Date.now()}`, { headers: { "cache-control": "no-cache" } });
      if (!r.ok) throw new Error(`${g.path} -> ${r.status}`);
      const top = (await r.json()).top || [];
      if (!top.length) continue;
      const lead = top[0], score = g.score(lead);
      const key = `arcade_record_${g.game}`;
      const prev = JSON.parse((await env.GREETER.get(key)) || "null");
      if (prev && score <= prev.score) continue;
      if (prev) {
        const payload = {
          game: g.game, name: lead.name, score, sub: g.sub(lead), prev: { name: prev.name, score: prev.score },
          top: top.slice(0, 5).map((x) => ({ name: x.name, score: g.score(x) })),
        };
        const d = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/arcade-record.yml/dispatches`, {
          method: "POST",
          headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "odl-dispatch", "X-GitHub-Api-Version": "2022-11-28" },
          body: JSON.stringify({ ref: "main", inputs: { payload: JSON.stringify(payload) } }),
        });
        if (d.status !== 204) throw new Error(`arcade dispatch -> ${d.status} ${await d.text()}`);
        out.push(`${g.game}: ${lead.name} ${score}`);
      }
      await env.GREETER.put(key, JSON.stringify({ name: lead.name, score, at: Date.now() }));
    } catch (e) { out.push(`${g.game} error: ${e.message}`); }
  }
  return { posted: out };
}
