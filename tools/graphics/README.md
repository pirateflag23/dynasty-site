# #graphics: how the daily graphics work

Matt asks "what deserves a graphic today?" -> Claude pitches 3-5 ideas from the latest sync -> Matt sends in-game screenshots ->
Claude builds 1080x1350 graphics and queues them. Matt has given standing OK to post to #graphics without asking each time.

**Schedule (from Dec 31, 2026):** spread the day's graphics a few hours apart, roughly 10am-10pm ET. Matchup graphics go before kickoff.

**Picks:** Matt wants less-covered players and teams (defenders, linemen, losing records too). Go easy on teams with recent graphics and skip anyone
featured heavily on TD Tonight. Use a different layout for each graphic in a day.

## Build
1. Data: `data/player-stats-all.json` (season stats, all FBS) and `data/history/5182770/seasons/2026.json` (records, ranks, results). `git pull` first.
2. Check every claim against the data, ties included. If a team has more games than its players' `gamesPlayed`, a box score is missing: use the final score only.
3. Never print overall ratings. Real players: in-game stats only, no invented quotes or drama. Use "The Dynasty" on magazine covers, not a real outlet.
4. `cutout.py` cuts the player out, then copy an HTML layout from `examples/`, and `render.py page.html:out.png` renders it.
   Layouts expect `c.css`, `l/<Team>.png` logos (`https://dynasty-proxy.jw1388954.workers.dev/logo/<Team Name>`), `l/td.png` (`site/public/logo.png`),
   `l/cfb27.png` (`.github/workflows/scripts/graphics/assets/`), and `npm i @fontsource/anton @fontsource/barlow-condensed`.

## Post
Save the JPEG in `graphics-queue/` with a unique name and add an item to `graphics-queue/queue.json`, then push to main:

    { "id": "caleb-hawkins-27-tds", "file": "caleb-hawkins-27-tds.jpg", "caption": "...", "post_at": "2026-12-31T15:00:00Z", "expires_at": "optional, e.g. kickoff" }

No `post_at` = posts right away. Timed items post within about 10 minutes of their time (`dispatch/graphics.js` checks every 10 min).
After posting, TD writes `posted_at` into the queue and deletes the image. If something breaks, `last_error` shows why.

Other channels: add `"channel": "recruiting"` (any key in discord.config.json `channels`). `src` can be a Canva export link instead of a saved file.
Weekly commit graphics for #recruiting: see `COMMITS.md`.
