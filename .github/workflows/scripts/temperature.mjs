// Temperature: how hot each league team's fan base is running, plus a mock social feed (parody platforms)
// reacting to the latest results, decisions and storylines. Writes data/stories/<league>/temperature.json.
//
// The temperature itself is computed from the data (record vs. what the program expects, streaks, the last
// result, poll movement, portal losses, recruiting class). The feed is written by Claude from those facts,
// in fan voice: emotional, fickle, profane when it's earned. A feed is only rewritten when its team's
// situation changes (new game, new stage), so most syncs cost nothing. Without ANTHROPIC_API_KEY, or on
// any error, a template feed is used instead.
//
// League teams only. Fans roast performance, decisions and the program. Guardrails in the prompt: no
// slurs or attacks on who someone is, no threats or wishing harm/injury, no sexual content, nothing about
// players' private lives, nothing negative about high-school recruits, no invented quotes from real people,
// parody platform names and invented newspapers only.
import { activeMembers } from "./current-games.mjs";
import { readFile, writeFile, mkdir } from "node:fs/promises";

const API = (process.env.DYNASTY_API_BASE || "https://dynasty.prestonchoate.dev/v1").replace(/\/$/, "");
const KEY = process.env.DYNASTY_API_KEY, AKEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.TEMP_MODEL || "claude-haiku-5-5"; // Haiku: fan posts don't need Sonnet, and this is the biggest Claude cost
const ABASE = (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/$/, "");
const log = (...a) => console.log("[temperature]", ...a);
const readJson = async (p, d = null) => { try { return JSON.parse(await readFile(p, "utf8")); } catch { return d; } };
const hash = (s) => { let h = 2166136261; for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };
const pick = (seed, arr) => arr[hash(seed) % arr.length];
const untok = (s) => String(s || "").replace(/\[\[\w:[^|\]]*\|([^\]]*)\]\]/g, "$1");
async function api(path, tries = 5) {
  for (let i = 1; ; i++) {
    let r;
    try { r = await fetch(API + path, { headers: { Authorization: `Bearer ${KEY}` } }); }
    catch (e) { if (i >= tries) throw e; await new Promise((s) => setTimeout(s, 5000 * i)); continue; }
    if (r.ok) return r.json();
    if ((r.status === 429 || r.status >= 500) && i < tries) { await new Promise((s) => setTimeout(s, (Number(r.headers.get("retry-after")) || 5 * i) * 1000)); continue; }
    throw new Error(`API ${path} → ${r.status}`);
  }
}
async function claude(system, user) {
  for (let i = 1; ; i++) {
    const r = await fetch(`${ABASE}/v1/messages`, { method: "POST", headers: { "x-api-key": AKEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 6000, system, messages: [{ role: "user", content: user }] }) });
    if (r.ok) return (await r.json()).content.filter((c) => c.type === "text").map((c) => c.text).join("");
    if ((r.status === 429 || r.status >= 500) && i < 4) { await new Promise((s) => setTimeout(s, 4000 * i)); continue; }
    throw new Error(`Claude ${r.status}: ${(await r.text()).slice(0, 200)}`);
  }
}

if (!KEY) { log("no DYNASTY_API_KEY, skipping"); process.exit(0); }
const cfg = await readJson("discord.config.json", {});
const [league, standings, sched, members] = await Promise.all([api("/league"), api("/standings"), api("/schedule?played=true"), api("/members").then(activeMembers)]);
const LID = league.data?.league_id ?? league.league_id;
const cur = league.data.current_period;
const DIR = `data/stories/${LID}`, FILE = `${DIR}/temperature.json`;
await mkdir(DIR, { recursive: true });
const prev = await readJson(FILE, { teams: {} });
const latest = await readJson(`${DIR}/latest.json`, {});
const classes = await api("/recruits/classes").catch(() => ({ data: [] }));
const upcomingSched = await api("/schedule?played=false").catch(() => ({ data: [] })); // preseason feeds talk about the early games
const rosters = await readJson("data/rosters-all.json", { fields: [], players: [] });
const car = await readJson(`${DIR}/carousel.json`, { moves: [], pending: [] });
const beat = await readJson(`${DIR}/beat-writers.json`, {}); // who covers each league team (beat-writers.mjs)
const beatArc = await readJson(`${DIR}/beat-${cur?.season ?? ""}.json`, { articles: [] });
const byKey = new Map(standings.data.map((t) => [t.team_key, t]));
const norm = (n) => String(n || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const rivalOf = new Map();
for (const [a, b, name] of (await readJson("rivalries.json", { rivalries: [] })).rivalries || []) { rivalOf.set(`${norm(a)}|${norm(b)}`, name); rivalOf.set(`${norm(b)}|${norm(a)}`, name); }
// gamertag (the site swaps in the server nickname); posts use the nickname the league knows him by
const coachOf = (name, tk) => members.data.find((m) => m.team_key === tk)?.user_name || "the coach";
const coachNames = Object.fromEntries(Object.entries(await readJson("data/coach-names.json", {})).map(([g, n]) => [g.toLowerCase(), n]));
const coachNick = (name, tk) => { const gt = coachOf(name, tk); return coachNames[gt.toLowerCase()] || gt; };
const userTeams = [...new Set(members.data.map((m) => m.team_key))].filter((k) => byKey.has(k));
const off = /OFF/i.test(cur.season_text || ""), pre = /PRE/i.test(cur.season_text || "");
const phase = off ? "offseason" : pre ? "preseason" : "season";

// ---------- the thermometer ----------
const BANDS = [[90, "Boiling over", "Torches and pitchforks"], [75, "Hot seat", "The patience is gone"], [60, "Warm", "Grumbling in the stands"],
  [40, "Lukewarm", "Cautious, could go either way"], [20, "Cool", "Fans like where this is going"], [0, "Ice cold", "In the coach we trust"]];
const band = (t) => BANDS.find(([min]) => t >= min);
const classRank = (tk) => { const rows = classes.data || []; const i = rows.findIndex((r) => (r.team_key ?? r.school?.team_key) === tk); return i >= 0 ? (rows[i].rank ?? i + 1) : null; };

function gameLog(tk) {
  return sched.data.filter((g) => g.played && (g.home.team_key === tk || g.away.team_key === tk)).sort((a, b) => a.week - b.week).map((g) => {
    const me = g.home.team_key === tk ? g.home : g.away, op = me === g.home ? g.away : g.home;
    return { key: g.key, week: g.week, wk: g.displayed_week, home: me === g.home, opp: op.team, oppKey: op.team_key, oppRank: me === g.home ? g.away.rank_at_game : g.home.rank_at_game,
      myRank: me.rank_at_game, us: me.score, them: op.score, win: me.score > op.score, oppUser: op.user_id > 0 };
  });
}
const lastWeek = Math.max(0, ...sched.data.filter((g) => g.played).map((g) => g.week));
const pollRank = (t) => (t?.rank && t.rank <= 25 ? t.rank : null); // the API ranks every team; only the Top 25 counts
function compute(tk) {
  const t = byKey.get(tk), gl = gameLog(tk), last = gl.at(-1), factors = [], rank = pollRank(t);
  const stars = t.prestige_stars ?? 2.5, E = 0.25 + 0.12 * stars, gp = t.wins + t.losses;
  // Calibration (Dec 2026): one loss should never pin a fan base at 99. The record gap is weighted by how
  // much season is in the books (25% after 1 game, full weight by game 8), single results move it a few
  // degrees, and the week-to-week swing is capped further down.
  let x = 50;
  const W = gp ? t.wins / gp : null;
  if (gp) {
    const weight = Math.max(0.25, Math.min(1, gp / 8));
    x += (E - W) * 60 * weight;
    factors.push(`${t.record} ${W >= E + 0.1 ? "beats" : W <= E - 0.1 ? "falls short of" : "is about"} what a ${stars}-star program expects`);
  } else { x = 45; factors.push(phase === "offseason" ? "Offseason: last season still sets the mood" : "No games yet"); }
  // streak
  let s = 0; for (let i = gl.length - 1; i >= 0 && gl[i].win === gl.at(-1).win; i--) s++;
  if (last && !off) {
    const m = Math.abs(last.us - last.them);
    const myR = last.myRank <= 25 ? last.myRank : null, opR = last.oppRank <= 25 ? last.oppRank : null;
    const rival = rivalOf.get(`${norm(byKey.get(tk)?.name)}|${norm(last.opp)}`);
    if (last.win) {
      x -= Math.min(12, 3 * s); if (s >= 3) factors.push(`Won ${s} straight`);
      if (opR) { x -= 6; factors.push(`Beat No. ${opR} ${last.opp}`); }
      if (rival) { x -= 4; factors.push(`Won the ${rival}`); }
      if (m >= 28) x -= 2;
    } else {
      x += s >= 2 ? Math.min(20, 5 * s) : opR ? 2 : 5;
      factors.push(s >= 2 ? `Lost ${s} straight` : `Lost to ${opR ? `No. ${opR} ` : ""}${last.opp}`);
      if (m >= 21) { x += 3; factors.push(`Blown out by ${m}`); }
      if (myR && !opR) { x += 6; factors.push("Upset by an unranked team"); }
      if (rival) { x += 5; factors.push(`Lost the ${rival}`); }
    }
  }
  // won the last game of the whole season (the title game): champions
  if (last?.win && last.week === lastWeek && (off || last.week >= 19)) { x -= 18; factors.unshift("National champions"); }
  if (rank && rank <= 10) { x -= 8; factors.push(`Ranked No. ${rank}`); } else if (rank) { x -= 3; factors.push(`Ranked No. ${rank}`); }
  const was = prev.teams?.[tk];
  if (was?.rank && !rank && !off) { x += 8; factors.push("Fell out of the Top 25"); }
  // storylines
  const mine = (latest.portal || []).filter((p) => p.team === tk);
  const ex = mine.find((p) => p.kind === "gone" && !p.player), exN = ex ? +(/(\d+)/.exec(untok(ex.h))?.[1] || 0) : 0;
  if (exN >= 8) { x += Math.min(12, exN); factors.push(`${exN} lost to the portal`); } else if (exN >= 4) { x += 3; factors.push(`${exN} lost to the portal`); }
  const strug = mine.filter((p) => p.kind === "struggling").length; if (strug) { x += 3 * strug; factors.push(`${strug} starter${strug > 1 ? "s" : ""} under fire`); }
  // coaching carousel: the coach is leaving (logged with /carousel, or a move the API already shows)
  const leaving = (car.pending || []).find((e) => String(e.from) === String(tk));
  const arrived = (car.moves || []).find((m) => m.kind === "move" || m.kind === "join" ? String(m.to) === String(tk) && Date.now() - Date.parse(m.at) < 45 * 86400e3 : false);
  if (leaving) { x += t.wins > t.losses ? 40 : 18; factors.unshift(`${leaving.coach} is leaving for ${leaving.to_name}`); }
  else if (arrived) { x -= 15; factors.unshift(`New coach: ${arrived.gt} (from ${arrived.from_name || "outside the league"})`); }
  const cr = classRank(tk);
  if (off || pre) { if (cr && cr <= 10) { x -= 8; factors.push(`No. ${cr} recruiting class`); } else if (cr && cr > 50) { x += 5; factors.push(`Recruiting class ranks No. ${cr}`); } }
  // 90+ ("Boiling over") has to be earned: a 3-game skid, or a record well below expectations a third of the way in
  const disaster = (last && !last.win && s >= 3) || (gp >= 4 && W <= E - 0.3) || leaving;
  x = Math.max(2, Math.min(disaster ? 99 : 89, Math.round(x)));
  // base = last period's reading (kept across reruns of the same period, so a rerun never skips the smoothing)
  const base = was ? (was.period !== cur.id ? was.temp : was.base ?? (was.history || []).filter((h) => h.p !== cur.id).at(-1)?.temp ?? null) : null;
  let temp = base != null ? Math.round(0.72 * x + 0.28 * base) : x;
  if (base != null && !leaving) temp = Math.max(base - 15, Math.min(base + 15, temp)); // one advance moves it 15° at most
  return { t, gl, last, temp, raw: x, base, factors: factors.slice(0, 5), streak: last ? `${last.win ? "W" : "L"}${s}` : null, cr };
}

// ---------- feed writer ----------
const SYSTEM = `You write a mock social media feed for a college football video-game league site (EA College Football dynasty; every head coach is a real person in the league, playing as that school). The page is called "Temperature": it shows how the fan base feels right now.

Write like real, fickle, emotional college football fans online. Profanity is fine when it's earned (shit, damn, hell, ass, fuck); real fan energy, exaggeration, dark humor, overreaction to one game, bandwagoning, rival fans trolling, recruiting-guru "sources", message-board conspiracy threads, the game-day experience (good and bad), empty seats, noon kickoffs, refs, play-calling, the punter, wanting the backup QB, "fire the OC", "promote the coordinator, he can't be worse", "hire [a beloved former player of this school] as head coach" jokes, "we're so back", "trust the process". Match the mood to the temperature: cold = mostly happy and hopeful with a few worriers; lukewarm = split; hot = angry with a few defenders; boiling = venomous.

Hard rules:
- Use ONLY the facts given (records, scores, opponents, rankings, names). Don't invent other results, stats or transactions. Vibes, opinions, prices, crowd sizes and rumors may be invented.
- Criticize performance, decisions, effort and the program. Never: slurs or insults about race, religion, sexuality, gender, disability or other identity; threats or wishing injury/harm/death on anyone; sexual content; anything about players' families, looks or private lives; negativity about high-school recruits.
- The league coach may be roasted hard as a football coach, never personally. Call him by "coach" (the name the league knows him by); his gamertag only rarely.
- Never invent quotes attributed to real people. Former players may be wished for or mentioned, not quoted.
- Platforms are parodies only: "chirp" (short posts, like X), "facespace" (longer, older fans, like Facebook), "snapgram" (photo posts with a caption), "board" (message-board thread). Newspaper clippings use an invented local paper name (never a real outlet). If the facts include beat_writer, use that paper for the clipping (fans can also react to or share his latest column).

Return JSON only:
{"clip": null or {"paper": "invented paper name", "headline": "...", "dek": "one sentence"},
 "posts": [ {"platform": "chirp|facespace|snapgram|board", "name": "display name", "handle": "@handle (chirp/snapgram) or board username", "thread": "thread title (board only)", "text": "...", "likes": number, "replies": number, "reposts": number,
   "image": null or {"type": "receipt", "place": "...", "items": [["item", 12.5], ...] (2-5 lines)} or {"type": "food", "caption": "short caption"} or {"type": "sign", "text": "handwritten sign text"} or {"type": "scoreboard", "home": "ABBR", "away": "ABBR", "hs": n, "as": n} or {"type": "scene", "caption": "short photo caption"},
   "photo": only on posts with an image: one or two sentences describing what a real fan's phone photo of that moment looks like (the scene, crowd size, light, weather, time of day, team colors). No text, signs, logos, mascots, jersey numbers or recognizable real people. For a receipt post describe a real crumpled thermal paper receipt held in a fan's hand (or lying on a tray next to the food) in the stands; the receipt's printed lines are added separately. For a food post describe the actual concession food or drink up close (a loaded hot dog in a paper boat, nachos with pump cheese, a giant pretzel, a souvenir cup, a melting cone, a BBQ sandwich in foil) the way a fan snaps it before eating; for a sign post describe the fans holding the sign up (the sign's words are added separately). } ] }
Never mention player or team ratings, overalls or any rating number (no "86 overall", no "93"), even if a storyline does: real fans just know a guy is a star, a bust everyone is mad at, or nobody worth talking about.
If preseason_mode is true, no games have been played yet: never react to a record, score or result (no "0-0" posts, no postgame threads). This is fans gearing up for the season, like real fans do in the weeks before kickoff: hype and nervous optimism, circling (or dreading) specific early games from early_schedule, season-ticket packages arriving in the mail, new uniforms and alternates, the new merch drop, tailgate plans and the first-game road trip, predictions threads, whether the head coach is the right fit for this program, whether the QB (from starting_qb_candidates) is the guy or the backup should start, takes on other key players from best_players, preseason rankings disrespect, recruiting momentum, "this is our year" vs "same old" fans arguing. Clippings are season previews. Pictures fit summer/preseason (season tickets on the kitchen table, new jerseys on a store rack, an empty stadium being prepped, a calendar with the opener circled, tailgate gear in a garage).
Game-day experience: the facts include fan_experience_topics. Write 1-2 posts built on those topics (in this fan base's own voice and situation); one of them may be a photo post (a "food" photo or a "receipt" fits most of them). Don't fall back on the stock "concessions are too expensive" complaint: at most ONE post in the whole feed may be about prices, and only if a topic calls for it. Never open with "season tickets since <year>" or any other stock longtime-fan line; vary how fans introduce themselves.
Write 8 posts: mix all four platforms, 1-2 board threads. EXACTLY 2 posts have an image (snapgram, chirp or facespace); every other post is text only ("image": null). Both images become real phone photos, so make them worth looking at.
The facts include photo_ideas: build the 2 photo posts on those ideas (one may be swapped for a game-day topic photo if it fits better). The 2 photos must be different kinds of picture (not two crowd shots, not two food shots). Use "scene" for anything that isn't a receipt, food, sign or scoreboard. Never a plain wide shot of the stadium seats or an empty upper deck: other teams already have those.
Vary the text posts too: different fans, different angles (a play call, a player, the coach, recruiting, a rival, the schedule, the experience), different lengths. No two posts making the same point.
Include a clipping about half the time. Engagement numbers should fit the post (angry hot takes get the most). Keep chirps under 280 characters. If a post's text mentions what the receipt cost, it must match the receipt items' total.`;

// Game-day experience topics: two per team per advance, dealt from the bank so teams (and advances) don't repeat the same bit
const FAN_EXP = [
  "2-for-1 hot dogs tonight (or some other concession deal people were thrilled about)", "a $15 beer and the fan can't believe it", "the soft-serve / ice cream machine is down again",
  "concession lines so long fans missed a whole quarter", "the halftime bathroom line was insane", "a new concession item everyone is talking about (good or terrible)",
  "the stand ran out of something (hot dogs, nachos cheese, ice, cold beer) by halftime", "cashless-only stands and the card reader went down", "mobile ordering didn't work, food came in the 4th quarter",
  "a souvenir cup / bucket collection or a new souvenir cup design", "the funnel cake / giant pretzel was worth every penny", "a local BBQ or food truck stand inside the stadium that's the best thing in the building",
  "the water fountains were broken in the heat", "parking cost a fortune or the lot was a mess", "the postgame traffic jam took two hours", "the shuttle / bus from campus was a disaster (or surprisingly smooth)",
  "clear-bag policy drama at the gate", "the security line at the gate", "the stadium Wi-Fi / cell service died", "the seats are too narrow / the bleachers are brutal",
  "the student section sold out or students left at halftime", "the tailgate spread (brisket, wings, a full smoker setup)", "a kid got a free t-shirt from the cannon or a souvenir ball",
  "the band's halftime show", "the jumbotron kiss cam / fan cam moment", "the weather (heat, rain ponchos, cold) and how the stands handled it",
  "the hot chocolate / coffee line in the cold", "somebody spilled a full beer on the fan", "beer sales in the stadium (new, sold out, or cut off early)", "a long walk from the parking lot",
];
// Photo ideas: shuffled once per advance and dealt two per team in team order, so no two teams start from the same picture
const PHOTO_IDEAS = [
  "tailgate grills and smoke at dawn", "a parking-lot traffic jam of fans leaving early", "a hand-painted cash parking sign on a front lawn near the stadium", "rain ponchos and puddles in the stands",
  "fans packed under the concourse during a lightning delay", "sweating fans in brutal noon heat with towels on their heads", "freezing fans wrapped in blankets, breath fogging", "the student section with painted chests going nuts",
  "the marching band on the field at halftime", "fireworks over the stadium at night", "the halftime bathroom line snaking down the concourse", "the beer line at a concourse stand",
  "trash and empty cups all over the bleachers after a loss", "fans storming the field after a big win", "a sunset over the stadium rim", "a kid in a team jersey asleep on dad's shoulder",
  "a dog in a team bandana at the tailgate", "an older fan in a vintage 1980s team jacket", "a cracked phone screen lying on the bleachers", "a smug rival fan in the visitors section",
  "a souvenir cup collection lined up on a kitchen counter", "a merch stand with a clearance rack", "a loaded hot dog in a paper boat", "nachos with pump cheese on a stadium tray",
  "a giant soft pretzel with mustard", "a melting soft-serve cone in a souvenir helmet", "a BBQ sandwich in foil from a stand inside the stadium", "a crumpled concession receipt in a fan's hand",
  "a hand-made fan sign held up in the stands", "the scoreboard at the final whistle", "a tailgate tent city seen from a parking deck", "fans walking a long road to the stadium at dusk",
  "a packed campus bar before kickoff", "a car with team flags stuck in traffic", "a cornhole game at the tailgate", "a fan asleep in a folding chair at the tailgate after the game",
  "cold hot chocolate cups stacked on a bleacher", "a wet seat cushion and an empty row in the rain", "the team buses arriving with fans lining the walk", "a family photo outside the stadium gates",
  "a hotel lobby full of fans on a road trip", "a gas-station stop on the drive to the away game", "students camping out in line for tickets", "a broken-down concession stand with a hand-written CLOSED sign",
];
const ideaDeck = PHOTO_IDEAS.map((x, i) => [hash(`${cur.id}:pi${i}`), x]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
const photoIdeas = (tk) => { const i = Math.max(0, userTeams.indexOf(tk)); return [ideaDeck[(2 * i) % ideaDeck.length], ideaDeck[(2 * i + 1) % ideaDeck.length]]; };
const fanTopics = (tk) => FAN_EXP.map((x, i) => [hash(`${tk}:${cur.id}:fx${i}`), x]).sort((a, b) => a[0] - b[0]).slice(0, 2).map((x) => x[1]);
function facts(tk, c) {
  const t = c.t, recent = c.gl.slice(-4).map((g) => `${g.wk}: ${g.win ? "W" : "L"} ${g.us}-${g.them} ${g.home ? "vs" : "at"} ${g.oppRank && g.oppRank <= 25 ? `No. ${g.oppRank} ` : ""}${g.opp}${g.oppUser ? " (league coach)" : ""}`);
  const stories = [...(latest.games || []), ...(latest.portal || []), ...(latest.recruiting || [])].filter((s) => s.team === tk || (s.teams || []).includes?.(tk)).slice(0, 8).map((s) => `${untok(s.h)}${s.d ? `: ${untok(s.d)}` : ""}`.slice(0, 260));
  const b = band(c.temp);
  return { school: t.name, nickname: t.nickname, conference: t.conference, coach: coachNick(t.name, tk), coach_gamertag: coachOf(t.name, tk), phase, stage: cur.season_text, record: t.record, conference_record: t.conference_record,
    rank: pollRank(t), prestige_stars: t.prestige_stars, team_reputation: t.overall >= 88 ? "loaded roster" : t.overall >= 82 ? "good roster" : t.overall >= 76 ? "average roster" : "thin roster", streak: c.streak, recent_games: recent, recruiting_class_rank: c.cr,
    coaching_news: (car.pending || []).filter((e) => String(e.from) === String(tk)).map((e) => `${e.coach} has accepted the ${e.to_name} job and is leaving ${t.name}. Fans feel betrayed or relieved depending on the season; this dominates the feed.`)
      .concat((car.moves || []).filter((m) => String(m.to) === String(tk) && Date.now() - Date.parse(m.at) < 45 * 86400e3).map((m) => `${m.gt} was just hired as head coach${m.from_name ? ` from ${m.from_name}` : ""}. New-coach honeymoon, but some skeptics.`)),
    beat_writer: beat.current?.[tk] ? { name: beat.current[tk].by, paper: beat.current[tk].outlet, latest_column: (beatArc.articles || []).find((x) => String(x.team) === String(tk))?.h || null } : null,
    storylines: stories, ...(off ? {} : { fan_experience_topics: fanTopics(tk) }), photo_ideas: photoIdeas(tk), temperature: `${c.temp}° (${b[1]}: ${b[2]})`, why: c.factors, ...preseasonFacts(tk, c) };
}
// Before a team's first game: its early schedule and the players fans will argue about
function preseasonFacts(tk, c) {
  if (c.gl.length || off) return {};
  const F = rosters.fields || [], at = (r, f) => r[F.indexOf(f)];
  const mine = (rosters.players || []).filter((r) => String(at(r, "team")) === String(tk)).sort((a, b) => at(b, "ovr") - at(a, "ovr"));
  // fans know who's good, they don't quote ratings: give the AI a reputation word, never the number
  const rep = (o) => o >= 88 ? "star, the guy everybody talks about" : o >= 80 ? "solid starter" : o >= 74 ? "unproven, fans are split" : "liability fans are already nervous about";
  const fmt = (r) => `${at(r, "first")} ${at(r, "last")} (${at(r, "pos")}, ${at(r, "class")}, ${rep(at(r, "ovr"))})`;
  const qb = mine.filter((r) => at(r, "pos") === "QB").slice(0, 2);
  const early = (upcomingSched.data || []).filter((g) => g.home?.team_key === tk || g.away?.team_key === tk).sort((a, b) => a.week - b.week).slice(0, 4).map((g) => {
    const home = g.home.team_key === tk, op = home ? g.away : g.home;
    return `${g.displayed_week || `Week ${g.week}`}: ${home ? "vs" : "at"} ${op.rank_at_game && op.rank_at_game <= 25 ? `No. ${op.rank_at_game} ` : ""}${op.team}${op.user_id > 0 ? " (league coach)" : ""}`;
  });
  return { preseason_mode: true, early_schedule: early, starting_qb_candidates: qb.map(fmt), best_players: mine.filter((r) => at(r, "pos") !== "QB").slice(0, 4).map(fmt) };
}

function templateFeed(tk, c) {
  const t = c.t, nm = t.nickname || t.name, coach = coachNick(t.name, tk), hot = c.temp >= 60, cold = c.temp < 40, seed = `${tk}:${cur.id}`, L = c.last;
  const res = L ? `${L.win ? "beat" : "lost to"} ${L.opp} ${L.us}-${L.them}` : "";
  const angry = [`${t.record}. at ${t.name}. somebody explain to me what the plan is`, `fire the OC. fire the DC. fire whoever picked the uniforms. ${t.record}`, `${coach} out here coaching like he's on rookie difficulty`,
    `promote the coordinator for the rest of the year, he cannot possibly be worse`, `I've had season tickets since 1994 and I have never been this embarrassed`, `the backup QB would have won that game and you all know it`];
  const happy = [`${t.record} and the vibes are immaculate. ${nm} football is BACK`, `${coach} has this program cooking. book the trip, we're going somewhere this year`, `remember when people wanted ${coach} gone? yeah me neither`,
    `this is the most fun I've had watching ${nm} football in a decade`, `recruits are watching this. ${t.name} is a destination again`];
  const mid = [`${t.record}. not great, not terrible. let's see what happens next week`, `can we run the ball more than twice a half please`, `defense showed up, offense took the day off. typical`,
    `I can't tell if this team is good or if we've just played nobody`, `the vibes are fine. not great. fine.`, `somebody tell the OC third and short does not require a deep shot`];
  // Week 0 / preseason: nobody has played, so no records or game takes
  const pre = [`${nm} football is almost back and I am not emotionally prepared`, `circling the schedule like it's going to change anything. it won't. I'm still doing it`,
    `${coach} better have something cooking this offseason. we've waited long enough`, `talked myself into a playoff run AND a 6-6 season in the same afternoon`,
    `if the O-line holds up this team is dangerous. big if`, `already bought the tailgate tent. no refunds on optimism`, `preseason rankings don't mean anything (unless we're ranked, then they mean everything)`];
  const preseason = !L;
  const bank = preseason ? pre : hot ? angry : cold ? happy : mid;
  // deal without repeats so one team never shows the same post (or the same fan) twice
  const deal = (sd, arr) => arr.map((x, i) => [hash(sd + i), x]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
  const lines = deal(seed + "t", bank);
  const fans = deal(seed + "f", [["Big Mike", "@bigmike"], ["Section 112", "@sec112"], ["Coach Armchair", "@armchairqb"], ["Tailgate Terry", "@tailgate_terry"], [`${nm}Fan84`, `@${String(nm).toLowerCase().replace(/[^a-z]/g, "")}fan84`], ["Old Guard", "@oldguard"], ["Gameday Gary", "@gameday_gary"]]);
  const posts = [0, 1, 2, 3, 4].map((i) => ({ platform: i % 2 ? "facespace" : "chirp", name: fans[i][0], handle: fans[i][1],
    text: (i === 0 && res ? `we ${res}. ` : "") + lines[i % lines.length], likes: 40 + (hash(seed + i) % 900), replies: 5 + (hash(seed + i + "r") % 120), reposts: hash(seed + i + "p") % 200 }));
  // (template feeds have no photos, so their posts carry no pictures: drawn images were retired Dec 2026)
  if (preseason) posts.push({ platform: "snapgram", name: "student_section", handle: "@studentsection", text: `countdown is ON. see you in the student section`, likes: 1840, replies: 64, reposts: 0, image: { type: "sign", text: `${String(nm).toUpperCase()} SZN` } });
  else if (hot) posts.push({ platform: "snapgram", name: "gameday_gary", handle: "@gameday_gary", text: `halftime. this is fine. everything is fine.`, likes: 812, replies: 140, reposts: 0, image: { type: "stadium", fill: 0.42, caption: "3rd quarter, home side" } },
    { platform: "snapgram", name: "dadof3", handle: "@dadof3_tailgates", text: pick(seed + "fx", [`halftime bathroom line wrapped around the concourse. missed the whole 3rd quarter. fitting`, `ice cream machine down AGAIN. this program can't even get that right`, `only thing that showed up today was the nachos`]), likes: 1204, replies: 230, reposts: 0, image: { type: "food", caption: "concourse, halftime" } });
  else posts.push({ platform: "snapgram", name: "student_section", handle: "@studentsection", text: `the student section was LOUD tonight`, likes: 2310, replies: 88, reposts: 0, image: { type: "sign", text: cold ? `IN ${coach.toUpperCase()} WE TRUST` : `JUST WIN, BABY` } });
  posts.push({ platform: "board", name: `${nm}Lifer`, handle: `${nm}Lifer`, thread: preseason ? `[Official] ${t.name} season predictions thread` : hot ? `[Official] ${coach} hot seat thread` : `Postgame thread: ${res || "this week"}`,
    text: preseason ? `Record prediction, breakout player, biggest worry. Go.` : hot ? `Not saying it's time. Just saying the AD should have a list.` : `Good not great. Thoughts?`, likes: 64, replies: 311, reposts: 0 });
  for (const p of posts) delete p.image;
  return { clip: hot && !preseason ? { paper: `The ${t.name} Courier`, headline: `AD backs ${coach} amid ${c.streak?.startsWith("L") ? "skid" : "rocky stretch"}`, dek: `The athletic director says the program is "headed in the right direction." Fans aren't so sure.` } : null, posts, template: true };
}

// ---------- photorealistic pictures (OpenAI Images), capped per team per advance and per month ----------
const PH = { per_team: 2, monthly_budget: 20, model: "gpt-image-2", quality: "low", hero_quality: "medium", size: "1024x1024", cost: { low: 0.01, medium: 0.04, high: 0.17 }, ...(cfg.temperature?.photos || {}) };
const OKEY = process.env.OPENAI_API_KEY, PHOTO_DIR = "photos-out";
const month = new Date().toISOString().slice(0, 7);
const spend = prev.spend?.month === month ? { ...prev.spend } : { month, usd: 0, count: 0 };
const STYLE = "Candid smartphone photo taken by a fan at an American college football game, photorealistic, natural light, slight grain and motion blur, ordinary framing. No logos, no mascots, no jersey numbers, no watermark, no recognizable real people.";
// the only words allowed in a picture: a fan sign's text or a scoreboard's score, spelled out exactly
const textFor = (im) => im?.type === "sign" && im.text ? `The handmade poster board sign they hold up reads exactly "${String(im.text).slice(0, 60)}" in thick black marker, clearly readable. No other text anywhere.`
  : im?.type === "receipt" && im.items?.length ? `The receipt is a real thermal-paper concession stand receipt, slightly crumpled, black monospace print, clearly readable. It reads exactly, line by line: "${String(im.place || "Concessions").slice(0, 32).toUpperCase()}", ${im.items.slice(0, 5).map(([n, pr]) => `"${String(n).slice(0, 22)} ${(+pr || 0).toFixed(2)}"`).join(", ")}, "TOTAL ${im.items.slice(0, 5).reduce((a, [, pr]) => a + (+pr || 0), 0).toFixed(2)}". No other text anywhere.`
  : im?.type === "scoreboard" ? `The scoreboard clearly shows only "${im.away} ${im.as}" and "${im.home} ${im.hs}" and "FINAL". No other text anywhere.` : "No text or writing anywhere in the picture.";
const PAUSED = !!cfg.temperature?.paused; // freeze: no AI feeds, no photos; temperatures still update, existing feeds stay up
async function photo(desc, quality, name, im) {
  const usd = PH.cost[quality] ?? 0.04;
  if (!OKEY || PAUSED || spend.usd + usd > PH.monthly_budget) return null;
  const r = await fetch("https://api.openai.com/v1/images/generations", { method: "POST", headers: { Authorization: `Bearer ${OKEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: PH.model, prompt: `${STYLE}\n\n${desc}\n\n${textFor(im)}`, size: PH.size, quality, n: 1, output_format: "jpeg", output_compression: 82 }) });
  if (!r.ok) { log(`photo failed (${r.status}): ${(await r.text()).slice(0, 200)}`); return null; }
  const b64 = (await r.json()).data?.[0]?.b64_json; if (!b64) return null;
  await mkdir(PHOTO_DIR, { recursive: true }); await writeFile(`${PHOTO_DIR}/${name}.jpg`, Buffer.from(b64, "base64"));
  spend.usd = +(spend.usd + usd).toFixed(3); spend.count++;
  return `${name}.jpg`;
}
async function addPhotos(tk, feed, sig) {
  if (!OKEY) return 0;
  const all = feed.posts.map((p, i) => ({ p, i })).filter(({ p }) => p.image && p.photo).sort((a, b) => (b.p.likes || 0) - (a.p.likes || 0));
  // one photo slot goes to a game-day food/receipt post when there is one, so real concession photos mix in with the drawn ones
  const cands = all.slice(0, PH.per_team);
  let n = 0;
  for (const [j, { p }] of cands.entries()) {
    try { const f = await photo(p.photo, j === 0 || p.image?.type === "sign" || p.image?.type === "receipt" ? PH.hero_quality : PH.quality, `${tk}-${sig}-${n}`, p.image); if (f) { p.photo_file = f; n++; } else break; }
    catch (e) { log(`photo error: ${e.message}`); break; }
  }
  return n;
}

const out = { season: cur.season, period: cur.id, stage: cur.season_text, updated: new Date().toISOString(), teams: {} };
let wrote = 0;
// The job has a 30-minute limit and a fresh feed with photos takes ~90 s, so teams run 4 at a time and new AI feeds
// stop after 18 minutes; teams left over keep a template feed this run and get their AI feed on the next sync.
const DEADLINE = Date.now() + (cfg.temperature?.minutes ?? 18) * 60e3;
for (const tk of userTeams) out.teams[tk] = null; // keep team order
async function doTeam(tk) {
  const c = compute(tk), was = prev.teams?.[tk];
  // Feeds are rewritten once per advance only (not after each game or sync), to keep Claude costs down.
  // The thermometer itself still updates every sync. A feed already written this period keeps its sig.
  const sig = was?.period === cur.id && was?.feed && !was.feed.template && was.sig ? was.sig : hash(JSON.stringify(["adv", cur.id])).toString(36);
  let feed = (was?.sig === sig || (PAUSED && was?.feed)) && !was.feed?.template ? was.feed : null; // template feeds are always rebuilt (cheap, no AI)
  if (!feed && AKEY && !PAUSED && Date.now() < DEADLINE) {
    try {
      const raw = await claude(SYSTEM, JSON.stringify(facts(tk, c), null, 1));
      const j = JSON.parse(raw.match(/\{[\s\S]*\}/)[0]);
      if (!Array.isArray(j.posts) || j.posts.length < 4) throw new Error("too few posts");
      feed = { clip: j.clip || null, posts: j.posts.slice(0, 16) }; wrote++;
      const np = await addPhotos(tk, feed, sig); if (np) log(`${c.t.name}: ${np} photo(s)`);
      // no drawn pictures: a post whose picture didn't come back as a real photo is dropped
      feed.posts = feed.posts.filter((p) => !p.image || p.photo_file);
    } catch (e) { log(`${c.t.name}: AI feed failed (${e.message}), using templates`); }
  }
  feed ||= was?.sig === sig && !was.feed?.template ? was.feed : templateFeed(tk, c);
  const b = band(c.temp);
  const history = [...(was?.history || []).filter((h) => h.p !== cur.id), { p: cur.id, label: cur.season_text, temp: c.temp }].slice(-40);
  const keepSig = PAUSED && was?.feed && was.sig !== sig ? was.sig : sig; // paused: remember the old sig so the feed is rewritten once unpaused
  out.teams[tk] = { name: c.t.name, nickname: c.t.nickname, coach: coachOf(c.t.name, tk), record: c.t.record, rank: pollRank(c.t), temp: c.temp, raw: c.raw, base: c.base, period: cur.id,
    band: b[1], mood: b[2], factors: c.factors, prevTemp: history.length > 1 ? history.at(-2).temp : null, history, sig: keepSig, feed, updated: was?.sig === sig || (PAUSED && was?.feed) ? was.updated : new Date().toISOString() };
}
{ const q = [...userTeams]; await Promise.all(Array.from({ length: 4 }, async () => { while (q.length) await doTeam(q.shift()); })); }
const left = Object.values(out.teams).filter((t) => t?.feed?.template).length;
if (left && AKEY && !PAUSED) log(`${left} team(s) kept a template feed this run (time limit); they get AI feeds next sync`);
out.spend = spend;
out.photos = Object.values(out.teams).flatMap((t) => (t.feed?.posts || []).map((p) => p.photo_file).filter(Boolean)); // files still in use (the photos branch keeps only these)
await writeFile(FILE, JSON.stringify(out));
log(`photos this month: ${spend.count} ($${spend.usd.toFixed(2)} of $${PH.monthly_budget})`);
if (PAUSED) log("PAUSED (discord.config.json temperature.paused): temperatures updated, feeds and photos frozen");
log(`${userTeams.length} teams, ${wrote} new AI feeds: ${Object.values(out.teams).map((t) => `${t.name} ${t.temp}°`).join(", ")}`);
