// TD Wire Morning Edition: keeps the homepage "Around the league" feed fresh every day, not just after an advance.
//
// Runs every sync (after ai-writer + beat-writers, before the news archive). Two jobs:
//  1. Once a day, at the first sync after MORNING_HOUR (6am ET), the desk writes 3 new pieces on Haiku:
//     Cole's morning take, a game-to-circle preview (or a power check when nothing is scheduled), and Pete's rumor mill.
//     Saved in data/stories/<league>/morning.json (the news archive picks them up as Features).
//  2. Every sync, it ranks the homepage lineup into data/stories/<league>/front.json: newest first, always.
//     Morning pieces, TD Wire and beat-writer stories all compete on publish time, so whatever just went up leads the
//     page and pushes older stories down. Stories published together (same sync) are ordered by how big they are.
//     Only a commish desk story (data/desk.json) can be pinned above that.
// The site falls back to latest.json's games when front.json is missing or more than 2 days old.
import { readFile, writeFile, readdir } from "node:fs/promises";
import { currentGames, activeMembers } from "./current-games.mjs";
import { coachDisplay, weekText } from "./coach-display.mjs";

const API = (process.env.DYNASTY_API_BASE || "https://dynasty.prestonchoate.dev/v1").replace(/\/$/, "");
const DKEY = process.env.DYNASTY_API_KEY, AKEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.MORNING_MODEL || "claude-haiku-5-5";
const BASE = (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/$/, "");
const HOUR = +(process.env.MORNING_HOUR || 6), TZ = "America/New_York", SLOTS = 12;
const log = (...a) => console.log("[morning]", ...a);
const readJson = async (p, d = null) => { try { return JSON.parse(await readFile(p, "utf8")); } catch { return d; } };
const strip = (s) => String(s || "").replace(/\[\[\w:[^|\]]*\|([^\]]*)\]\]/g, "$1");

async function api(path) {
  for (let i = 1; ; i++) {
    const r = await fetch(API + path, { headers: { Authorization: `Bearer ${DKEY}` } }).catch(() => null);
    if (r?.ok) return r.json();
    if (i >= 4) throw new Error(`API ${path} → ${r?.status ?? "network"}`);
    await new Promise((s) => setTimeout(s, 4000 * i));
  }
}
async function claude(system, user) {
  for (let i = 1; ; i++) {
    const r = await fetch(`${BASE}/v1/messages`, { method: "POST",
      headers: { "x-api-key": AKEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 3000, system, messages: [{ role: "user", content: user }] }) });
    if (r.ok) return (await r.json()).content.filter((c) => c.type === "text").map((c) => c.text).join("");
    if ((r.status === 429 || r.status >= 500) && i < 4) { await new Promise((s) => setTimeout(s, 4000 * i)); continue; }
    throw new Error(`Claude API ${r.status}: ${(await r.text()).slice(0, 200)}`);
  }
}

// today's date and hour in Eastern time
const etParts = (d = new Date()) => Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
  .formatToParts(d).map((p) => [p.type, p.value]));
const { year, month, day, hour } = etParts();
const TODAY = `${year}-${month}-${day}`, ET_HOUR = +hour;

const SYSTEM = `You are the TD Wire morning desk for "The Dynasty", a 32-coach online College Football 27 dynasty league on Discord. Each league coach is a real member (shown by display name) running one school; every other team is CPU.
Every morning you publish 3 short pieces for the homepage so the site feels alive between game days. Write like ESPN / The Athletic / 247Sports: headlines with bite, a 2-3 sentence dek that says why it matters.

Rules:
- FACTS STAY TRUE: records, rankings, scores and matchups come only from the sheet. Never invent a number.
- Color can be invented: sources, what people around a program are saying, phone calls, booster mood, recruit chatter. Mark those pieces "rumor": true.
- On the page the writing stays clean and professional (no slang, no insults, no swearing), even when the take is sharp.
- League coaches are fair game for football drama (hot seat, job chatter, play-calling, feuds). Nothing about anyone's real life.
- Don't repeat an angle or headline from yesterday's morning pieces (listed in the sheet). Find a fresh storyline.
- Never mention anything behind the scenes about how the league or the site is run.

Pieces:
1. "take": Cole Rutledge's morning column. One hard opinion on the league's biggest storyline right now. Kicker like "Morning take".
2. "preview": Pete Garrison or Cole Rutledge on the biggest upcoming league game (from "upcoming"), why it matters and what to watch. If there are no upcoming games, a "Power check" on which league team is for real and which is a fraud.
3. "rumors": Pete Garrison's rumor mill: 2-3 quick items in the dek (hot seat, job chatter, recruiting buzz, locker-room noise), tied to real teams from the sheet. "rumor": true.
Give each a quote when it helps (league coaches by display name, "a source close to the program", a rival staffer, a recruit's parent). Never invent quotes from real-life CPU coaches or players.

Staff:
- Cole Rutledge: certain, loud, takes a hard side, no hedging.
- Pete Garrison: measured, warm, well-sourced national insider.

Reply with ONLY JSON: {"stories":[{"slot":"take|preview|rumors","team":"<school name only, no rank, record or coach, e.g. Ohio State; the main school in the headline>","kick":"<2-3 words>","h":"<headline>","d":"<dek>","quote":{"text":"...","by":"..."} or null,"by":"Cole Rutledge|Pete Garrison","rumor":true|false}]}`;

async function writeMorning(LID, DIR, latest, prev) {
  const [league, schedule, standings, members] = await Promise.all([api("/league"), api("/schedule"), api("/standings"), api("/members").then(activeMembers)]);
  const cur = league.data.current_period;
  const disp = await coachDisplay();
  const byKey = new Map(standings.data.map((t) => [t.team_key, t]));
  const coachOf = new Map(members.data.map((m) => [m.team_key, disp(m.user_name)]));
  const tline = (k) => { const t = byKey.get(k); return t ? `${t.rank > 0 && t.rank <= 25 ? `No. ${t.rank} ` : ""}${t.name} (${t.record})${coachOf.has(k) ? ` [coach ${coachOf.get(k)}]` : " [CPU]"}` : String(k); };
  const games = currentGames(schedule.data, cur.season).filter((g) => g.kind !== "cpu_vs_cpu");
  const played = games.filter((g) => g.played), lastWk = Math.max(-1, ...played.map((g) => g.week));
  const nextWk = Math.min(Infinity, ...games.filter((g) => !g.played).map((g) => g.week));
  // raw week numbers run one ahead of what the game and site show: use the displayed week
  const wkName = (w) => { const d = String(games.find((g) => g.week === w)?.displayed_week ?? "").trim(); return /^\d+$/.test(d) ? `Week ${d}` : d || "this week"; };
  const fmt = (g) => g.played ? `${tline(g.away.team_key)} ${g.away.score}, ${tline(g.home.team_key)} ${g.home.score}` : `${tline(g.away.team_key)} at ${tline(g.home.team_key)}${g.kind === "user_vs_user" ? " (league vs league)" : ""}`;
  const archive = await readJson(`${DIR}/news-${cur.season}.json`, { stories: [] });
  const recent = archive.stories.filter((s) => Date.now() - Date.parse(s.first_seen || s.at) < 4 * 86400e3).slice(0, 30).map((s) => `- [${s.kick}] ${strip(s.h)}`);
  const memory = await readJson(`${DIR}/storylines.json`, { weeks: [] });
  let press = [];
  try { const r = await fetch(`https://odl-dispatch.jw1388954.workers.dev/press?t=${Date.now()}`); if (r.ok) press = ((await r.json()).quotes || []).filter((q) => Date.now() - Date.parse(q.at) < 4 * 86400e3); } catch { /* none */ }
  const userStand = standings.data.filter((t) => coachOf.has(t.team_key)).sort((a, b) => (a.rank > 0 ? a.rank : 99) - (b.rank > 0 ? b.rank : 99));

  const sheet = `Today: ${TODAY}. Dynasty: ${weekText(cur.season_text)}.
League teams:
${userStand.map((t) => `- ${tline(t.team_key)}`).join("\n")}
Last week's league results (${Number.isFinite(lastWk) && lastWk >= 0 ? wkName(lastWk) : "none yet"}):
${played.filter((g) => g.week === lastWk).map((g) => `- ${fmt(g)}`).join("\n") || "- none"}
Upcoming (${Number.isFinite(nextWk) ? wkName(nextWk) : "none scheduled"}):
${games.filter((g) => g.week === nextWk).sort((a, b) => (b.kind === "user_vs_user") - (a.kind === "user_vs_user")).slice(0, 14).map((g) => `- ${fmt(g)}`).join("\n") || "- none"}
Running storylines:
${memory.weeks.slice(-2).flatMap((w) => w.lines.map((l) => `- ${l}`)).join("\n") || "- none"}
Headlines from the last few days:
${recent.join("\n") || "- none"}
${press.length ? `What coaches told their beat writers this week (fair game, a little garbled is fine):\n${press.slice(-10).map((q) => `- ${q.coach} (${q.team}): ${q.summary || q.text}`).join("\n")}` : ""}
Yesterday's morning pieces (don't repeat these):
${(prev.stories || []).map((s) => `- ${strip(s.h)}`).join("\n") || "- none"}`;

  const out = JSON.parse((await claude(SYSTEM, sheet)).match(/\{[\s\S]*\}/)?.[0] || "{}");
  // The writer sometimes copies the whole sheet line ("No. 1 Ohio State (7-0)") or leaves team out: find the school inside the
  // text, earliest mention wins. Longest names go first so "Ohio State" is never read as "Ohio".
  const byLen = [...standings.data].filter((t) => t.name).sort((a, b) => b.name.length - a.name.length);
  const teamKey = (txt) => {
    let t = strip(txt), best = null;
    for (const x of byLen) {
      const m = t.match(new RegExp(`(?<![A-Za-z])${x.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z])`));
      if (!m) continue;
      if (!best || m.index < best.i) best = { i: m.index, k: x.team_key };
      t = t.replaceAll(m[0], "#".repeat(x.name.length));
    }
    return best?.k ?? null;
  };
  const KIND = { take: "column", preview: "preview", rumors: "rumor" };
  const stories = (out.stories || []).filter((s) => s?.h).slice(0, 3).map((s, i) => {
    const tk = teamKey(s.team) ?? teamKey(s.h);
    return { id: `morning:${TODAY}:${s.slot || i}`, cat: "feature", kind: KIND[s.slot] || "column", team: tk, user: tk != null && coachOf.has(tk), score: 500 - i,
      kick: String(s.kick || "Morning take").slice(0, 24), h: String(s.h).slice(0, 160), d: String(s.d || "").slice(0, 600),
      quote: s.quote?.text ? { text: String(s.quote.text).slice(0, 220), by: String(s.quote.by || "").slice(0, 60) } : undefined,
      by: ["Cole Rutledge", "Pete Garrison"].includes(s.by) ? s.by : i % 2 ? "Pete Garrison" : "Cole Rutledge", rumor: !!s.rumor };
  });
  if (!stories.length) throw new Error("no stories in reply");
  return { date: TODAY, league_id: LID, period: { id: cur.id, season: cur.season, season_text: cur.season_text }, week: latest.week, generated_at: new Date().toISOString(), stories };
}

// Rank the homepage lineup: newest first. Inside one batch, bigger stories first (one that already led on an earlier morning drops).
async function compose(LID, DIR, latest, morning, state) {
  const season = latest.period?.season;
  const archive = await readJson(`${DIR}/news-${season}.json`, { stories: [] });
  const seen = new Map(archive.stories.map((s) => [s.id, s.first_seen || s.at]));
  const beat = (await readJson(`${DIR}/beat-${season}.json`, { articles: [] })).articles || [];
  const now = Date.now(), ageH = (t) => (t ? Math.max(0, (now - Date.parse(t)) / 36e5) : 0);
  const fresh = morning?.date === TODAY || (morning?.date && ageH(morning.generated_at) < 30) ? morning.stories : [];
  const cands = [
    ...fresh.map((s, i) => ({ ...s, _at: morning.generated_at, _base: 300 - i })),
    ...(latest.games || []).map((s) => ({ ...s, _at: seen.get(s.id) || latest.generated_at, _base: Math.min(+s.score || 60, 150) })),
    ...beat.filter((b) => ageH(b.at) < 96).map((b) => ({ id: `beat:${b.id}`, cat: "beat", kind: `beat:${b.kind || "column"}`, team: b.team, user: true,
      kick: b.kick || "Beat", h: b.h, d: b.dek || "", by: `${b.by} · ${b.outlet}`, link: `#beat/${b.id}`, game: b.game, _at: b.at, _base: b.kind === "game" ? 95 : 85 })),
  ];
  const led = state.led || {};
  const rank = (s) => s._base - 55 * (led[s.id]?.filter((d) => d !== TODAY).length || 0);
  // group into batches (everything within 5 min of the batch's newest story = one sync), newest batch first
  const time = (s) => Date.parse(s._at) || 0;
  cands.sort((a, b) => time(b) - time(a));
  let head = Infinity, batch = 0;
  for (const s of cands) { if (head - time(s) > 5 * 60e3) { head = time(s); batch++; } s._batch = batch; }
  // one beat column per team (its newest batch), at most 6 beat columns of the 12, so TD Wire still has room
  const perTeam = {}; let beats = 0;
  const pickd = cands.sort((a, b) => a._batch - b._batch || rank(b) - rank(a) || time(b) - time(a)).filter((s) => {
    if (s.cat !== "beat") return true;
    if (perTeam[s.team] || beats >= 6) return false;
    perTeam[s.team] = 1; beats++; return true;
  });
  // commish desk (data/desk.json): hand-planted stories pinned to the top inside their front_from/front_until window
  const desk = ((await readJson("data/desk.json", {})).stories || []).filter((x) => (!x.front_from || now >= Date.parse(x.front_from)) && x.front_until && now < Date.parse(x.front_until))
    .map(({ front_from, front_until, discord_after_period, discord_until, ...x }) => ({ cat: "feature", kind: "desk", user: true, score: 999, rumor: false, ...x }));
  const lineup = [...desk, ...pickd.filter((s) => !desk.some((x) => x.id === s.id))].slice(0, SLOTS).map(({ _at, _base, _batch, ...s }) => s);
  return { date: TODAY, league_id: LID, period: latest.period, week: latest.week, generated_at: new Date().toISOString(), stories: lineup };
}

async function runLeague(LID) {
  const DIR = `data/stories/${LID}`;
  const latest = await readJson(`${DIR}/latest.json`);
  if (!latest?.period) return;
  const state = await readJson(`${DIR}/front-state.json`, { led: {} });
  let morning = await readJson(`${DIR}/morning.json`, null);
  const due = process.env.MORNING_FORCE || (ET_HOUR >= HOUR && morning?.date !== TODAY);
  if (due) {
    if (!AKEY || !DKEY) log("no API keys: skipping the morning pieces, still rotating the lineup");
    else if (state.tried === TODAY && !process.env.MORNING_FORCE && (state.tries || 0) >= 3) log("morning pieces failed 3 times today, rotating without them");
    else {
      try { morning = await writeMorning(LID, DIR, latest, morning || {}); await writeFile(`${DIR}/morning.json`, JSON.stringify(morning)); log(`wrote ${morning.stories.length} morning pieces for ${TODAY}`); }
      catch (e) { log("morning pieces failed:", e.message); state.tries = state.tried === TODAY ? (state.tries || 0) + 1 : 1; state.tried = TODAY; }
    }
  }
  const front = await compose(LID, DIR, latest, morning, state);
  // the morning's top 4 count as "led" once per day; they drop down the page tomorrow
  if (ET_HOUR >= HOUR) for (const s of front.stories.slice(0, 4)) { if (String(s.id).startsWith("morning:")) continue; const d = (state.led[s.id] ||= []); if (!d.includes(TODAY)) d.push(TODAY); }
  for (const [k, d] of Object.entries(state.led)) { const keep = d.filter((x) => Date.parse(TODAY) - Date.parse(x) < 10 * 86400e3); if (keep.length) state.led[k] = keep; else delete state.led[k]; }
  await writeFile(`${DIR}/front.json`, JSON.stringify(front));
  await writeFile(`${DIR}/front-state.json`, JSON.stringify(state));
  log(`league ${LID}: front page ${front.stories.length} stories (${front.stories.filter((s) => String(s.id).startsWith("morning:")).length} morning)`);
}

const leagues = (await readdir("data/stories", { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory() && /^\d+$/.test(d.name)).map((d) => d.name);
// only the league the API is on gets morning pieces; old leagues keep their last front page
let live = null; try { if (DKEY) live = String((await api("/league")).data.league_id); } catch { /* offline */ }
for (const lid of leagues) if (!live || lid === live) await runLeague(lid).catch((e) => log(`league ${lid} failed:`, e.message));
