// Coach's Office (trial): a private, read-only office per coach on the site (/office/?k=…). One-way: nobody to talk back to.
// Discord only gets ONE short alert per advance in the coach's private #office channel: "your Coach's Office has updates" + his link.
//
//   Athletic Director   a fictional AD per school (name, voice, portrait in 3 moods) reacting ONLY to real game data:
//                       record vs. expectations for the program's prestige, ranked wins, bad losses, school grades
//                       (Coach Stability, Coach Prestige…), the fan Temperature, game-week stakes. Job security score.
//   Recruiting phone    read-only texts from 3-star+ recruits on your board, triggered by what actually moved in the game: a big
//                       influence jump, a rival gaining, losing the lead, a dealbreaker you grade poorly in, a crowded
//                       depth chart for a playing-time guy, your playing-style rank sliding. Plus the full board as a table.
//   Analysts            a quality-control analyst (offense) and a graduate assistant (defense) send a scouting report
//                       on the next opponent from real team and player stats, and a review after each game.
//
// Content never goes into this public repo: state and messages are kept by the site Worker (/api/office, a Durable
// Object), authorized with a key derived from the bot token. Pictures go to the office-media branch.
//
// Teams: office.teams "all" = every user team with a known coach (else office.trial_teams). Each coach sees only his own
// channel and office. Offices open/update at 10am ET the morning after each advance (office.open_hour_et).
// Needs DYNASTY_API_KEY, DISCORD_BOT_TOKEN, ANTHROPIC_API_KEY; OPENAI_API_KEY for pictures.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash, createHmac } from "node:crypto";
import { currentGames, activeMembers } from "./current-games.mjs";

const API = (process.env.DYNASTY_API_BASE || "https://dynasty.prestonchoate.dev/v1").replace(/\/$/, "");
const DC = "https://discord.com/api/v10", SITE_API = "https://thedynastycfb.com/api/office";
const { DYNASTY_API_KEY: DKEY, DISCORD_BOT_TOKEN: TOKEN, ANTHROPIC_API_KEY: AKEY, OPENAI_API_KEY: OKEY } = process.env;
const DRY = process.env.DRY_RUN === "1";
const MODEL = process.env.OFFICE_MODEL || "claude-haiku-5-5";
const MEDIA_DIR = "office-media", MEDIA_URL = "https://raw.githubusercontent.com/pirateflag23/dynasty-site/office-media";
const HOOK = "Coach's Office";
const MANAGE = 1 << 13, VIEW = 1 << 10, SEND = 1 << 11, EMBED = 1 << 14, ATTACH = 1 << 15, HIST = 1 << 16, REACT = 1 << 6, HOOKS = 1 << 29;
const log = (...a) => console.log("[office]", ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lc = (s) => String(s || "").toLowerCase();
const slug = (s) => lc(s).replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const hash = (s) => { let h = 2166136261; for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };
const pick = (seed, arr) => arr[hash(seed) % arr.length];
const readJson = async (p, d = null) => { try { return JSON.parse(await readFile(p, "utf8")); } catch { return d; } };
const OKEY_HDR = TOKEN ? createHash("sha256").update("td-office:" + TOKEN).digest("hex") : "";
const viewerLink = (uid) => `https://thedynastycfb.com/office/?k=${uid}.${createHmac("sha256", TOKEN).update("office:" + uid).digest("base64url").slice(0, 24)}`;
const nowIso = () => new Date().toISOString();

async function api(path, tries = 4) {
  for (let i = 1; ; i++) {
    let r; try { r = await fetch(API + path, { headers: { Authorization: `Bearer ${DKEY}` } }); } catch (e) { if (i >= tries) throw e; await sleep(4000 * i); continue; }
    if (r.ok) return r.json();
    if ((r.status === 429 || r.status >= 500) && i < tries) { await sleep(4000 * i); continue; }
    throw new Error(`API ${path} → ${r.status}`);
  }
}
async function dc(method, path, body) {
  if (DRY && method !== "GET") { log(`[dry] ${method} ${path}`); return { id: "dry" + Math.random().toString(36).slice(2), token: "dry" }; }
  for (let i = 1; ; i++) {
    const r = await fetch(DC + path, { method, body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: `Bot ${TOKEN}`, "Content-Type": "application/json", "User-Agent": "DiscordBot (https://thedynastycfb.com, 1.0) TD" } });
    if (r.status === 429 && i < 6) { const j = await r.json().catch(() => ({})); await sleep((j.retry_after || 1) * 1000 + 250); continue; }
    if (r.status >= 500 && i < 6) { await sleep(2000 * i); continue; }
    if (!r.ok) throw new Error(`Discord ${method} ${path} → ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.status === 204 ? null : r.json();
  }
}
async function site(method, path, body) {
  const r = await fetch(SITE_API + path, { method, headers: { "x-office-key": OKEY_HDR, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`site ${path} → ${r.status} ${(await r.text()).slice(0, 160)}`);
  return r.json();
}
async function claude(system, user, max = 4000) {
  for (let i = 1; ; i++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST",
      headers: { "x-api-key": AKEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: max, system, messages: [{ role: "user", content: user }] }) });
    if (r.ok) { const j = await r.json(), t = (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join(""); const m = t.match(/\{[\s\S]*\}/);
      if (!m) { log(`model gave no JSON (stop: ${j.stop_reason}, ${t.length} chars): ${t.slice(0, 300)}`); return {}; }
      try { return JSON.parse(m[0]); } catch (e) { log(`bad JSON from model (stop: ${j.stop_reason}): ${e.message}`); return {}; } }
    if ((r.status === 429 || r.status >= 500) && i < 4) { await sleep(5000 * i); continue; }
    throw new Error(`Claude ${r.status} ${(await r.text()).slice(0, 200)}`);
  }
}

/* ---------- pictures (OpenAI Images → office-media branch) ---------- */
let photoBudget = 30; // per run (recruit photos have their own cap below); with every team live, the rest fill in on later runs
let recPhotos = 15;
const T0 = Date.now(), RUN_MIN = 14; // stay well inside the workflow's 30-min limit: unfinished teams carry to the next run
async function image(prompt, file, quality = "low", base = null) {
  if (!OKEY || DRY || photoBudget <= 0) return false;
  photoBudget--;
  let r;
  if (base) { // same face, new expression: edit the neutral portrait
    const fd = new FormData();
    fd.append("model", "gpt-image-2"); fd.append("prompt", prompt); fd.append("size", "1024x1024"); fd.append("quality", quality);
    const buf = await readFile(`${MEDIA_DIR}/${base}`).catch(async () => Buffer.from(await (await fetch(`${MEDIA_URL}/${base}`)).arrayBuffer()));
    fd.append("image", new Blob([buf], { type: "image/jpeg" }), "base.jpg");
    r = await fetch("https://api.openai.com/v1/images/edits", { method: "POST", headers: { Authorization: `Bearer ${OKEY}` }, body: fd });
  } else {
    r = await fetch("https://api.openai.com/v1/images/generations", { method: "POST", headers: { Authorization: `Bearer ${OKEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-image-2", prompt, size: "1024x1024", quality, n: 1, output_format: "jpeg", output_compression: 80 }) });
  }
  if (!r.ok) { log(`image failed (${r.status}): ${(await r.text()).slice(0, 200)}`); return false; }
  const b64 = (await r.json()).data?.[0]?.b64_json; if (!b64) return false;
  await mkdir(MEDIA_DIR, { recursive: true }); await writeFile(`${MEDIA_DIR}/${file}`, Buffer.from(b64, "base64"));
  return true;
}
const live = new Map();
async function isLive(file) { // Discord fetches avatars by URL, so a picture is only used once the branch has it
  if (!file) return false;
  if (!live.has(file)) live.set(file, await fetch(`${MEDIA_URL}/${file}`, { method: "HEAD" }).then((r) => r.ok).catch(() => false));
  return live.get(file);
}
const imgUrl = (file) => `${MEDIA_URL}/${file}`;

/* ---------- recruit photo: in his high-school uniform, from behind, helmet on, last name on the nameplate ---------- */
// Seen from behind with the helmet on, so his build is what you see (from his real height/weight), not a face that may not match him.
function recruitPhoto(r) {
  const ht = r.height ? `${Math.floor(r.height / 12)}'${r.height % 12}"` : "", wt = r.weight ? `${r.weight} lb` : "";
  const w = +r.weight || 200, h = +r.height || 73;
  const build = w >= 280 ? "a huge, wide offensive/defensive lineman's body, thick legs and a broad back" : w >= 245 ? "a big, thick, powerful frame with broad shoulders" : w >= 215 ? "a solid, muscular, athletic frame" : w >= 190 ? "an athletic, well-built frame" : "a lean, quick, wiry athletic frame";
  const tall = h >= 76 ? "tall" : h <= 70 ? "compact, shorter" : "average-height";
  const cols = [["navy", "gold"], ["maroon", "white"], ["black", "orange"], ["royal blue", "white"], ["forest green", "gold"], ["red", "black"], ["purple", "gold"], ["kelly green", "white"], ["burnt orange", "white"], ["black", "silver"]][hash(r.prospect_key + "kit") % 10];
  const num = /OL|LT|RT|LG|RG|^C$/.test(r.position) ? 50 + (hash(r.prospect_key) % 30) : /DT|DE|EDG|LEDG|REDG/.test(r.position) ? 90 + (hash(r.prospect_key) % 10) : 1 + (hash(r.prospect_key) % 39);
  const last = String(r.last_name || "").toUpperCase().replace(/[^A-Z' -]/g, "");
  const scene = ["walking off the field after a Friday night high-school game under stadium lights", "standing on the sideline during a Friday night high-school game, stadium lights and a crowd blurred behind", "jogging out of the tunnel at a high-school stadium on a fall evening"][hash(r.prospect_key + "sc") % 3];
  return `Photorealistic photo taken from directly BEHIND a fictional American high-school football player (${r.position}, ${ht} ${wt}), ${tall}, with ${build}. He wears his helmet on and a ${cols[0]} high-school game jersey with ${cols[1]} trim, number ${num}, and the name "${last}" in block letters on the jersey's back nameplate above the number. Full game uniform: pants, socks, cleats, pads under the jersey. ${scene}. Sports-photography look, shallow depth of field, natural light. His face is not visible. Only the text "${last}" and the number ${num} appear; no logos, no other text, not a real person.`;
}

/* ---------- people ---------- */
// ADs are at least 90% men: gender is decided first (1 in 10 women), and the name, look and style all follow it
const FIRST_M = ["Ray", "Dale", "Marcus", "Grant", "Curtis", "Warren", "Leland", "Theo", "Vince", "Russell", "Andre", "Cliff", "Harold", "Darnell", "Pat", "Gordon", "Lionel", "Wade"];
const FIRST_W = ["Monica", "Diane", "Sharon", "Celeste"];
const LAST = ["Whitlock", "Ashby", "Pruitt", "Holloway", "Vance", "Merriman", "Calloway", "Thornton", "Brandt", "Okafor", "Lindqvist", "Dupree", "Garrity", "Hale", "Kessler", "Whitfield", "Rourke", "Abernathy", "Pemberton", "Sutter"];
const AD_STYLES = [
  { id: "builder", label: "Patient builder", voice: "Calm, measured, long-view. Praises process, worries quietly, protects his coach in public but is honest in private." },
  { id: "winnow", label: "Win-now, booster-friendly", voice: "Impatient and image-conscious. Talks about donors, the board and ticket sales. Loves big wins loudly, takes losses personally." },
  { id: "explayer", label: "Former player, blunt", voice: "Ex-lineman turned AD. Short, blunt, a little profane, football-first. Respects toughness, hates soft losses." },
  { id: "corporate", label: "Corporate, numbers-driven", voice: "Polished, MBA-speak, data-driven. Cites metrics, grades and rankings. Polite but you can feel the evaluation." },
];
const LOOKS_M = ["a man in his late 50s with short gray hair and a navy suit", "a man in his 40s with a neat dark beard and a charcoal suit", "a Black man in his early 60s with a gray goatee and a dark suit",
  "a heavyset man in his 60s with a white crew cut and a sport coat", "a Latino man in his late 40s with slicked-back black hair and a gray suit",
  "a tall man in his 50s with thinning sandy hair and glasses, open-collar shirt and blazer", "a broad-shouldered Black man in his 50s with a shaved head and a dark suit"];
const LOOKS_W = ["a woman in her 50s with shoulder-length auburn hair and a tailored blazer", "a Black woman in her late 40s with short natural hair and a navy pantsuit"];
function makeAD(tk) {
  const woman = hash(tk + "gender") % 10 === 0;
  const styles = woman ? AD_STYLES.filter((x) => x.id !== "explayer") : AD_STYLES; // "former player" is a men's-football background
  const st = pick(tk + "ads", styles);
  return { name: `${pick(tk + "adf", woman ? FIRST_W : FIRST_M)} ${pick(tk + "adl", LAST)}`, woman, style: st.id, label: st.label,
    voice: woman ? st.voice.replace(/\bhis coach\b/g, "her coach").replace(/\bHe\b/g, "She") : st.voice, look: pick(tk + "look", woman ? LOOKS_W : LOOKS_M), imgs: {} };
}
const QC_FIRST = ["Tyler", "Josh", "Brady", "Cam", "Nate", "Drew", "Kyle", "Logan", "Jalen", "Trey", "Zach", "Eli"], QC_LAST = ["Morrow", "Pickett", "Sloane", "Dunleavy", "Harmon", "Briggs", "Castellano", "Yates", "Fenwick", "Odom", "Riggs", "Tully"];

// season goal from the program's prestige (stars) the way the in-game expectations scale
function goalFor(stars) { const s = +stars || 3; return s >= 5 ? { wins: 11, line: "Win 11 games and make the Playoff" } : s >= 4.5 ? { wins: 10, line: "Win 10 games and make the Playoff" } : s >= 4 ? { wins: 9, line: "Win 9 games and a New Year's Six bowl" }
  : s >= 3.5 ? { wins: 8, line: "Win 8 games" } : s >= 3 ? { wins: 7, line: "Win 7 games and go bowling" } : { wins: 6, line: "Get to 6 wins and a bowl" }; }
const LETTER = { "A+": 13, A: 12, "A-": 11, "B+": 10, B: 9, "B-": 8, "C+": 7, C: 6, "C-": 5, "D+": 4, D: 3, "D-": 2, F: 1 };
const band = (s) => (s >= 75 ? "Secure" : s >= 55 ? "Stable" : s >= 35 ? "Uneasy" : s >= 20 ? "Hot seat" : "On the brink");
const mood = (s) => (s >= 70 ? "pleased" : s >= 45 ? "neutral" : "stern");

const SYS_AD = `You write the weekly check-in from a college football athletic director to the head coach in "The Dynasty", an online College Football 27 dynasty league of real friends. The coach is a league member. The AD is a fictional character; everything he reacts to is real game data in the fact sheet.
Write it like a real AD talking to his coach after the advance, the way a person actually talks, not a stat report: tell him plainly how he's viewed right now (in words: "you're in good shape", "people are starting to ask questions"), then make it personal (the boosters, the board, the building, what people around town are saying, how he felt watching the game). 4-6 sentences, under 750 characters, in the AD's voice. Football first, then recruiting: an AD cares as much about the class coming in as Saturday's score.
Numbers: almost none. Never say the job-security score, a grade letter, a temperature, yards, points per game or a final score. At most one simple number in the whole note, and only if a person would naturally say it (like "2-0" or "a top-10 team"). Turn stats into feelings and plain judgments ("we won going away in South Bend", "the secondary is getting carved up", "the fans are happy for now").
It is a one-way note: don't ask him to reply or call. Base everything on the facts in the sheet; never invent a result, injury or quote. Opinions, donor/board chatter and pressure are his. No emojis, no hashtags, don't start with the coach's name. Nothing about anyone's real life.
Reply ONLY with JSON: {"headline":"<the one line a 2K-style cutscene caption would show, under 90 chars, plain words, no numbers>","text":"..."}`;
const SYS_RECRUIT = `You write the text messages that high-school football recruits send a head coach's personal phone in "The Dynasty", an online College Football 27 dynasty league. This is the inner circle of a coaching staff: the most personal line a coach has to the kids he's chasing. It should read like a respectful, well-spoken high-school senior texting a coach he wants to impress, not a recruiting website. The coaches reading these are in their 30s and 40s and asked for plain, readable English.
Each item is one recruit and one real thing that happened in the game data this week (what_happened). Write ONE text (or 2-3 rapid-fire texts joined with \n) from that kid to the coach:
- Plain, correct, everyday English: normal capitalization, punctuation, apostrophes and spelling, in complete sentences. Contractions and a relaxed tone are good ("Coach, I really enjoyed the visit. My mom hasn't stopped talking about it."). Keep it short and warm like a text, not stiff like an email or an essay: no greeting-and-signature format, no big words.
- No slang or text-speak at all: no "fr", "ngl", "lowkey", "on god", "bet", "bruh", "no cap", "finna", "tryna", "gonna", "wanna", "u", "ur", "im", "PT", no dropped words ("they been calling"), no typos, no all-lowercase. Emojis are rare: at most one, and most texts have none. "Yes, sir" and "Coach" are fine.
- Each kid has his own personality (confident, shy, polite, business-like, funny). Show it in what he says and cares about, not in spelling or slang. Keep his personality and facts consistent with his_last_texts_to_you, but NOT the writing style: older texts there used slang and lowercase, so never copy that.
- Recruiting is cutthroat: other schools are in his ear every day. When the item involves other schools, mention them naturally ("Alabama has been calling me every day", "I have to be honest, Clemson's staff really impressed me on my visit"). If that school's head coach is a league member, the kid can mention him by that name ("Coach PIRATE has been messaging me a lot"). Leverage is real: NIL asks ("Is that the best we can do? I'm hearing higher numbers from other schools."), playing-time worries, his mom/dad/trainer's opinions.
- Variety matters: the coach reads 8 of these at once. Only bring up other schools when what_happened is about them. Most weeks a kid texts about himself: his film, a nagging bump from Friday night, his visit, his family, school, nerves, excitement, wanting to be noticed. Capture the real emotional range of recruiting: joy, worry, stress, gratitude, pride, doubt.
- Use only schools, facts and changes in the item; never quote influence points, ratings, rankings or "dealbreaker" (say it in his own words: "Playing time matters a lot to me", "My family would like me to stay close to home"). For quiet-week texts (highlights, checking in) you may invent his high-school Friday night details, nothing about colleges.
- It's a one-way read for the coach: the kid doesn't need an answer, though he can ask something rhetorical.
Reply ONLY with JSON: {"texts":[{"key":"<item key>","text":"..."}]}`;
const SYS_ANALYST = `You are a football staff analyst (quality-control analyst or graduate assistant) writing to your head coach in "The Dynasty", an online College Football 27 dynasty league. You refer to the coordinators only by title ("Coach OC", "the DC"), never by name.
Write a game-week scouting memo or post-game review: a one-line headline, then 4-5 bullets. Every bullet is built on specific numbers from the sheet (player names with their real stat lines, team rates) and ends with what to do about it. Never invent a number, player or result; if the sheet is thin, write fewer bullets. Plain, direct staff-room voice; a little personality is fine.
Also give "keys": exactly 3 snapshot lines for a coach who only has 10 seconds: each under 12 words, plain and punchy, the single most important thing (e.g. "Spy their QB: 9 of their 14 runs over 10 yards are his").
Reply ONLY with JSON: {"headline":"...","keys":["...","...","..."],"bullets":["...","..."]}`;

// first open_hour (Eastern) at least gapH hours after the advance: Saturday 10pm → Sunday 10am, Wednesday noon → Thursday 10am
function openTime(since, hour = 10, gapH = 8) {
  const t0 = since + gapH * 3600e3;
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(new Date(t0)).map((x) => [x.type, x.value]));
  const h = Number(p.hour) + Number(p.minute) / 60;
  return t0 + (((hour - h) % 24 + 24) % 24) * 3600e3;
}

async function main() {
  const cfg = await readJson("discord.config.json", {});
  const O = { enabled: false, category: "Coach's Office", teams: null, trial_teams: [], send_hours_et: [9, 22], max_recruit_texts: 8, open_hour_et: 10, open_min_gap_hours: 8, ...(cfg.office || {}) };
  if (!O.enabled) { log("office.enabled is false, skipping"); return; }
  if (!DKEY || !TOKEN || !AKEY) { log("missing DYNASTY_API_KEY / DISCORD_BOT_TOKEN / ANTHROPIC_API_KEY, skipping"); return; }
  const guild = cfg.guild_id;
  const press = await readJson("data/press-row.json", { teams: {} });
  const coachNames = await readJson("data/coach-names.json", {});

  const league = (await api("/league")).data, LID = league.league_id, cur = league.current_period;
  // Offices open (or update) once per advance, at open_hour_et (10am ET) the morning after: the first open hour
  // at least open_min_gap_hours after the advance. Nothing is written or posted before then.
  const advancedAt = Date.parse(cur.first_seen_at || "") || null;
  const releaseAt = advancedAt ? openTime(advancedAt, O.open_hour_et, O.open_min_gap_hours) : 0;
  if (Date.now() < releaseAt && process.env.OFFICE_NOW !== "1") {
    log(`${cur.season_text}: offices open at ${new Date(releaseAt).toLocaleString("en-US", { timeZone: "America/New_York" })} ET, holding`); return; }
  const [schedule, standings, members, teamStats, grades] = await Promise.all([api("/schedule"), api("/standings"), api("/members").then(activeMembers), api("/team-stats"), api("/school-grades").catch(() => ({ data: [] }))]);
  const teams = new Map(standings.data.map((t) => [t.team_key, t]));
  const byName = new Map(standings.data.map((t) => [lc(t.name), t]));
  const ts = new Map(teamStats.data.map((t) => [t.team_key, t]));
  const idOf = new Map(teamStats.data.map((t) => [t.team_key, t.team_id]));
  const games = currentGames(schedule.data || [], cur.season);
  const userKeys = new Set(members.data.filter((m) => m.user_name && m.user_name !== "CPU").map((m) => m.team_key));
  const memberOf = new Map(members.data.map((m) => [m.team_key, m]));
  const disp = (gt) => Object.entries(cfg.display_names || {}).find(([k]) => lc(k) === lc(gt))?.[1] || coachNames[gt] || gt;
  const temp = await readJson(`data/stories/${LID}/temperature.json`, { teams: {} });
  const rivalries = (await readJson("rivalries.json", { rivalries: [] })).rivalries;
  const nk = (s) => lc(s).replace(/[^a-z0-9]/g, "");
  const rivalry = (a, b) => rivalries.find(([x, y]) => (nk(x) === nk(a) && nk(y) === nk(b)) || (nk(x) === nk(b) && nk(y) === nk(a)))?.[2] || null;
  const gradeOf = (tk, name) => { const g = (grades.data || []).find((x) => x.grade === name); const r = g?.rows?.find((x) => String(x.team_key) === String(tk)); return r ? { letter: r.letter, rank: r.rank } : null; };
  const rk = (r) => (r > 0 && r <= 25 ? `No. ${r} ` : "");
  const tLine = (tk) => { const t = teams.get(tk) || {}; return `${rk(t.rank)}${t.name} (${t.record || "0-0"})`; };
  const coachOf = (tk) => { const m = memberOf.get(tk); return m && m.user_name !== "CPU" ? disp(m.user_name) : null; };

  const coachIdOf = (tk) => press.teams?.[tk]?.coach_id || null;
  const trial = O.teams === "all"
    ? standings.data.filter((t) => userKeys.has(t.team_key) && coachIdOf(t.team_key))
    : O.trial_teams.map((n) => byName.get(lc(n))).filter(Boolean);
  if (!trial.length) { log("no office teams matched"); return; }
  const state = (await site("GET", "/state").catch((e) => { log("state read failed:", e.message); return null; }))?.state;
  if (!state) { log("site office store not reachable yet (deploy the site first)"); return; }
  state.teams ??= {}; state.sent ??= {};
  if ((state.v || 1) < 2) { for (const k of Object.keys(state.sent)) if (k.startsWith("review:")) delete state.sent[k]; // reviews the empty-reply bug swallowed
    for (const k of Object.keys(state.sent)) if (/^scout:\d+:\d+$/.test(k)) { state.sent[`${k}:def`] = state.sent[k]; if (!k.startsWith("scout:832438366:")) state.sent[`${k}:off`] = state.sent[k]; delete state.sent[k]; }
    state.v = 2; }
  const redo7 = (state.v || 1) < 7; // v7: AD talks recruiting too: rewrite this advance's check-in
  const redo6 = (state.v || 1) < 6; // v6: AD talks like a person (no stat dump): rewrite this advance's check-in
  const redo5 = (state.v || 1) < 5; // v5: memos gain a 3-line snapshot: rewrite this advance's scouting + review
  const redo4 = (state.v || 1) < 4; // v4: AD goals paused + recruits text again: rewrite this advance's check-in and recruiting
  const cleanup = (state.v || 1) < 3; // v3: one-way office; clear the old Discord wall of text and re-cast ADs (90/10 men, looks match)
  const sent = (k) => !!state.sent[k], mark = (k) => (state.sent[k] = nowIso());
  // The game's period text ("2026 Wk 4") counts from Week 0's slot; the schedule's displayed_week is what the game shows
  // and what the main site uses, so the office header goes by the week being played now.
  const weekLabelNow = (() => { const open = (schedule.data || []).filter((g) => !g.played); if (!open.length) return cur.season_text;
    const w = Math.min(...open.map((g) => g.week)), g = open.find((x) => x.week === w); if (g.bowl_name) return g.bowl_name;
    const d = String(g.displayed_week ?? "").trim(); return /^\d+$/.test(d) ? `Week ${d}` : d || cur.season_text; })();
  const periodLabel = `${cur.season} ${weekLabelNow}`.trim(); // what the coach sees on each note ("2026 Week 4")
  const items = [], profiles = {};

  /* ---- Discord: hidden category, one channel per trial team, visible only to the trial viewers ---- */
  const me = await dc("GET", "/users/@me");
  const chans = await dc("GET", `/guilds/${guild}/channels`);
  const liveCh = new Set(chans.map((c) => c.id));
  const viewerIds = trial.map((t) => coachIdOf(t.team_key)).filter(Boolean);
  const BOT = VIEW | SEND | EMBED | ATTACH | HIST | HOOKS | MANAGE, RO = VIEW | HIST | REACT; // coaches read the alert; nothing to answer
  // Private: the category is TD-only, and each office channel adds exactly one person, that team's coach.
  const hidden = [{ id: guild, type: 0, allow: "0", deny: String(VIEW) }, { id: me.id, type: 1, allow: String(BOT), deny: "0" }];
  const ownOnly = (coachId) => [...hidden, ...(coachId ? [{ id: coachId, type: 1, allow: String(RO), deny: String(SEND) }] : [])];
  const TOPIC = (name) => `${name}'s Coach's Office alerts. Everything lives on the site: your AD, recruiting report and game plan. Private: only you can see this channel and your link.`;
  let cat = chans.find((c) => c.type === 4 && lc(c.name) === lc(O.category));
  if (!cat) { cat = await dc("POST", `/guilds/${guild}/channels`, { name: O.category, type: 4, permission_overwrites: hidden }); log(`created category ${O.category}`); }
  else if (!DRY) for (const ow of cat.permission_overwrites || []) // trial-era coach access on the category itself comes off
    if (ow.type === 1 && ow.id !== me.id) await dc("DELETE", `/channels/${cat.id}/permissions/${ow.id}`).catch((e) => log("perm", e.message));
  const hooks = {};
  async function hook(chId) {
    if (hooks[chId]) return hooks[chId];
    if (DRY) return (hooks[chId] = { id: "dry", token: "dry" });
    let h = (await dc("GET", `/channels/${chId}/webhooks`)).find((w) => w.name === HOOK && w.token);
    if (!h) h = await dc("POST", `/channels/${chId}/webhooks`, { name: HOOK });
    return (hooks[chId] = h);
  }
  async function post(T, as, content, embeds, ping = false) {
    const c = `${ping && T.coach_id ? `<@${T.coach_id}> ` : ""}${String(content || "").replace(/@(everyone|here)/g, "$1")}`.slice(0, 1900);
    if (DRY) { log(`[dry] #${T.channel_name} ${as.name}: ${c}`); return { id: "dry" }; }
    const h = await hook(T.channel);
    const r = await fetch(`${DC}/webhooks/${h.id}/${h.token}?wait=true`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: as.name.slice(0, 80), avatar_url: as.img ? imgUrl(as.img) : undefined, content: c, embeds, allowed_mentions: { users: ping && T.coach_id ? [T.coach_id] : [] } }) });
    if (!r.ok) throw new Error(`webhook ${r.status} ${(await r.text()).slice(0, 150)}`);
    return r.json();
  }

  const etHour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(new Date()));
  const awake = etHour >= O.send_hours_et[0] && etHour < O.send_hours_et[1];
  const classesRes = await api("/recruits/classes").catch(() => ({ data: [] }));
  const nilRankOf = new Map([...(teamStats.data || [])].sort((a, b) => (b.nil_spend?.total || 0) - (a.nil_spend?.total || 0)).map((t, i) => [t.team_key, i + 1]));
  const [recruitsRes, influence, rosters, styleRes, proRes] = await Promise.all([
    api("/recruits?type=recruits").catch(() => ({ data: [] })), readJson(`data/stories/${LID}/influence.json`, null), readJson("data/rosters-all.json", { fields: [], players: [] }),
    api("/school-grades/playing-style").catch(() => ({ data: [] })), api("/school-grades/pro-potential").catch(() => ({ data: [] }))]);
  const F = rosters.fields || [], at = (r, f) => r[F.indexOf(f)];

  for (const team of trial) {
    if (Date.now() - T0 > RUN_MIN * 60e3) { log(`time's up for this run; ${team.name} and the teams after it go on the next one`); break; }
    if (Date.now() - T0 > (RUN_MIN - 5) * 60e3) photoBudget = recPhotos = 0; // no new pictures late in a run
    const tk = team.team_key, color = String(team.name);
    const T = (state.teams[tk] ??= {});
    const coachId = press.teams?.[tk]?.coach_id || null;
    /* channel */
    const name = `office-${slug(team.name)}`.slice(0, 95);
    if (!T.channel || (!DRY && !liveCh.has(T.channel))) {
      const ex = chans.find((c) => c.type === 0 && c.parent_id === cat.id && c.name === name);
      const ch = ex || await dc("POST", `/guilds/${guild}/channels`, { name, type: 0, parent_id: cat.id, permission_overwrites: ownOnly(coachId), topic: TOPIC(team.name) });
      T.channel = ch.id; log(`${ex ? "adopted" : "created"} #${name}`);
    }
    // keep the viewer list exact: this team's coach and nobody else (a new coach takes over, the old one loses it)
    const onlyCoach = coachId ? [coachId] : [];
    if (!DRY && (cleanup || JSON.stringify(T.viewers || []) !== JSON.stringify(onlyCoach) || T.locked !== 1)) {
      await dc("PUT", `/channels/${T.channel}/permissions/${me.id}`, { type: 1, allow: String(BOT), deny: "0" }).catch((e) => log("perm", e.message));
      for (const id of onlyCoach) await dc("PUT", `/channels/${T.channel}/permissions/${id}`, { type: 1, allow: String(RO), deny: String(SEND) }).catch((e) => log("perm", e.message));
      const ch = await dc("GET", `/channels/${T.channel}`).catch(() => null); // strip every other member overwrite, not just ones we remember
      for (const ow of ch?.permission_overwrites || []) if (ow.type === 1 && ow.id !== me.id && !onlyCoach.includes(ow.id)) await dc("DELETE", `/channels/${T.channel}/permissions/${ow.id}`).catch(() => {});
      await dc("PATCH", `/channels/${T.channel}`, { topic: TOPIC(team.name) }).catch(() => {});
      T.viewers = onlyCoach; T.locked = 1;
    }
    // Coaches aren't @-tagged on office alerts anymore (Dec 2026), except a coach new to this team: his first alert tags him
    if (coachId && T.coach_id !== coachId) T.ping_coach = coachId;
    Object.assign(T, { channel_name: name, coach_id: coachId, team: team.name, team_key: tk });
    if (redo7 && !redo4) delete state.sent[`ad:${tk}:checkin:${cur.id}`];
    if (redo5 && !redo4) for (const k of Object.keys(state.sent)) if (/^(scout|review):/.test(k) && k.split(":")[1] === String(tk)) delete state.sent[k];
    if (redo4 && !cleanup) { for (const k of Object.keys(state.sent)) if (/^(ad|rec|recruits|scout|review):/.test(k) && k.split(":")[1] === String(tk)) delete state.sent[k]; T.board = []; }
    if (cleanup && !DRY) { // wipe the old per-message posts (AD notes, texts, memos, replies); the alert is all that lives here now
      try {
        await dc("PATCH", `/channels/${T.channel}`, { topic: TOPIC(team.name) }).catch(() => {});
        for (let round = 0; round < 5; round++) {
          const old = await dc("GET", `/channels/${T.channel}/messages?limit=100`); if (!old?.length) break;
          const fresh = old.filter((m) => Date.now() - Date.parse(m.timestamp) < 13 * 864e5).map((m) => m.id), stale = old.filter((m) => !fresh.includes(m.id));
          if (fresh.length > 1) await dc("POST", `/channels/${T.channel}/messages/bulk-delete`, { messages: fresh }); else if (fresh.length) await dc("DELETE", `/channels/${T.channel}/messages/${fresh[0]}`);
          for (const m of stale) await dc("DELETE", `/channels/${T.channel}/messages/${m.id}`).catch(() => {});
          if (old.length < 100) break;
        }
        // start the site fresh too (the store is cleared below): rewrite this advance's report, game plan and film review
        for (const k of Object.keys(state.sent)) if (/^(link|alert|ad|rec|recruits|scout|review):/.test(k) && k.split(":")[1] === String(tk)) delete state.sent[k];
        delete T.pending;
        log(`${team.name}: cleared the old office messages`);
      } catch (e) { log(`${team.name}: cleanup failed: ${e.message}`); }
    }
    T.since ??= nowIso();
    const patient = OKEY && Date.now() - Date.parse(T.since) < 3 * 3600e3; // wait up to 3h for pictures, then go without

    /* people (created once, kept) */
    if (T.ad && cleanup) { // re-cast an AD whose look, name or background doesn't match the 90/10 rule (keeps him if he already fits)
      const want = makeAD(tk), isW = /\bwoman\b/.test(T.ad.look || ""), wrong = isW !== want.woman || (isW && T.ad.style === "explayer") || (!want.woman && FIRST_W.includes(T.ad.name.split(" ")[0]));
      if (wrong) { log(`${team.name}: re-cast AD ${T.ad.name} → ${want.name} (${want.woman ? "woman" : "man"}, ${want.label})`); T.ad = want; }
    }
    if (!T.ad) {
      T.ad = makeAD(tk);
      T.analysts = [
        { id: "off", name: `${pick(tk + "o1", QC_FIRST)} ${pick(tk + "o2", QC_LAST)}`, role: "Offensive Quality Control Analyst", img: null },
        { id: "def", name: `${pick(tk + "d1", QC_FIRST.slice().reverse())} ${pick(tk + "d2", QC_LAST.slice().reverse())}`, role: "Defensive Graduate Assistant", img: null }];
      T.recruits = {};
    }
    const AD = T.ad, [OA, DA] = T.analysts;
    const sc = `${team.name} school colors`;
    // portraits: neutral first, then the same face pleased and stern
    for (const m of ["neutral", "pleased", "stern"]) {
      const file = `ad-${tk}-${m}.jpg`;
      if (AD.imgs[m] === file && await isLive(file)) continue;
      if (AD.imgs[m] === file) continue; // made, waiting for the branch push
      const basePrompt = `Photorealistic portrait photo of a fictional American university athletic director: ${AD.look}. Seated behind a large wooden desk in an executive office with ${sc} accents, framed stadium photos and a trophy shelf softly blurred behind. Shot at eye level, 50mm, warm office light, sharp focus on the face, like a cutscene in a sports video game rendered photoreal. No logos, no readable text, not a real person.`;
      const ok = m === "neutral" ? await image(`${basePrompt} Neutral, attentive expression, hands folded on the desk.`, file, "medium")
        : AD.imgs.neutral && await isLive(AD.imgs.neutral) ? await image(m === "pleased" ? "Same person, same office and framing: now smiling warmly and leaning back, clearly pleased, relaxed shoulders." : "Same person, same office and framing: now stern and displeased, leaning forward, jaw set, arms on the desk.", file, "medium", AD.imgs.neutral).catch(() => false) : false;
      if (ok) { AD.imgs[m] = file; log(`${team.name}: AD portrait (${m})`); }
      if (m === "neutral" && !ok) break;
    }
    for (const a of T.analysts) if (!a.img) {
      const file = `an-${tk}-${a.id}.jpg`;
      if (await image(`Photorealistic candid headshot of a fictional young football staffer in his mid-20s (${a.role.toLowerCase()}), wearing a ${sc} quarter-zip, in a dim film room with a projector screen glowing behind him, laptop light on his face. Phone-camera quality, natural. No logos, no readable text, not a real person.`, file, "low")) a.img = file;
    }

    /* the facts */
    const mine = games.filter((g) => g.home.team_key === tk || g.away.team_key === tk);
    const played = mine.filter((g) => g.played).sort((a, b) => a.week - b.week), upcoming = mine.filter((g) => !g.played).sort((a, b) => a.week - b.week);
    const lastG = played.at(-1), nextG = upcoming[0];
    const side = (g) => (g.home.team_key === tk ? [g.home, g.away] : [g.away, g.home]);
    const gl = (g) => { const [me_, op] = side(g); return { week: g.week, where: me_ === g.home ? "home" : "away", opponent: tLine(op.team_key), opponent_coach: coachOf(op.team_key), rivalry: rivalry(team.name, op.team),
      result: g.played ? `${me_.score > op.score ? "W" : "L"} ${me_.score}-${op.score}` : null, opp_rank_at_game: op.rank_at_game || null }; };
    const wins = played.filter((g) => { const [a, b] = side(g); return a.score > b.score; }).length, losses = played.length - wins;
    const rankedWins = played.filter((g) => { const [a, b] = side(g); return a.score > b.score && b.rank_at_game > 0 && b.rank_at_game <= 25; }).length;
    const badLosses = played.filter((g) => { const [a, b] = side(g); return a.score < b.score && !(b.rank_at_game > 0 && b.rank_at_game <= 25); }).length;
    const goal = (T.goal ??= { ...goalFor(team.prestige_stars), season: cur.season, stars: team.prestige_stars });
    if (goal.season !== cur.season) Object.assign(goal, goalFor(team.prestige_stars), { season: cur.season, stars: team.prestige_stars });
    const stab = gradeOf(tk, "Coach Stability"), prest = gradeOf(tk, "Coach Prestige"), contender = gradeOf(tk, "Championship Contender"), trad = gradeOf(tk, "Program Tradition");
    const tmp = temp.teams?.[tk];
    // season goals are paused until real in-game goals are available (asked Preston): record is judged against .500 for now
    const pace = played.length ? (wins - losses) / 2 : 0;
    const score = Math.max(3, Math.min(98, Math.round(62 + pace * 11 + rankedWins * 5 - badLosses * 7 + (tmp ? (50 - tmp.temp) * 0.25 : 0) + (stab ? (LETTER[stab.letter] - 7) * 1.5 : 0))));
    const sec = { score, band: band(score), inputs: [
      { k: "Record", v: `${wins}-${losses}`, tone: wins > losses ? "good" : wins < losses ? "bad" : "" },
      { k: "Wins over ranked teams", v: String(rankedWins), tone: rankedWins ? "good" : "" },
      { k: "Losses to unranked teams", v: String(badLosses), tone: badLosses ? "bad" : "" },
      ...(tmp ? [{ k: "Fan Temperature", v: `${tmp.temp}° · ${tmp.band}`, tone: tmp.temp < 45 ? "good" : tmp.temp >= 65 ? "bad" : "" }] : []),
      ...(stab ? [{ k: "Coach Stability grade", v: `${stab.letter} · ${stab.rank}th`, tone: LETTER[stab.letter] >= 10 ? "good" : LETTER[stab.letter] <= 7 ? "bad" : "" }] : []),
      ...(prest ? [{ k: "Coach Prestige grade", v: `${prest.letter} · ${prest.rank}th`, tone: "" }] : []),
      ...(contender ? [{ k: "Championship Contender", v: `${contender.letter} · ${contender.rank}th`, tone: "" }] : []),
      ...(trad ? [{ k: "Program Tradition", v: `${trad.letter} · ${trad.rank}th`, tone: LETTER[trad.letter] <= 5 ? "bad" : "" }] : [])] };
    // recruiting picture for the AD (plain-word material: class standing, who we lead, who we're losing, NIL)
    const recruitingPicture = (() => {
      const tid_ = idOf.get(tk), cls = (classesRes.data || []).find((c) => String(c.team_key) === String(tk));
      const mine = (recruitsRes.data || []).filter((r) => r.stars >= 3 && !r.transfer && (r.top_schools || []).some((x) => x.team_id === tid_));
      const committed = (recruitsRes.data || []).filter((r) => r.committed && r.school?.team_id === tid_ && !r.transfer);
      const open_ = mine.filter((r) => !r.committed), leading = open_.filter((r) => r.top_schools?.[0]?.team_id === tid_);
      const top = [...open_].sort((a, b) => a.national_rank - b.national_rank).slice(0, 4).map((r) => ({ recruit: `${r.first_name} ${r.last_name}`, stars: r.stars, position: r.position,
        we_lead: r.top_schools?.[0]?.team_id === tid_, leader: r.top_schools?.[0]?.name, schools_chasing: (r.top_schools || []).length }));
      return { class_national_rank: cls?.rank ?? null, class_conference_rank: cls?.conference_rank ?? null, commits: cls?.commits || { total: committed.length },
        best_commits: committed.sort((a, b) => b.stars - a.stars || a.national_rank - b.national_rank).slice(0, 3).map((r) => `${r.stars}-star ${r.position} ${r.first_name} ${r.last_name}`),
        uncommitted_3star_plus_targets: open_.length, targets_we_lead: leading.length, biggest_targets: top,
        nil_spending_rank_nationally: nilRankOf.get(tk) || null, program_prestige_stars: team.prestige_stars,
        prestige_change_since_last_season: T.prestige?.season !== undefined && T.prestige.season !== cur.season ? (team.prestige_stars - T.prestige.stars) : null };
    })();
    if (!T.prestige || T.prestige.season !== cur.season) T.prestige = { season: cur.season, stars: team.prestige_stars };
    const adFacts = { school: team.name, recruiting: recruitingPicture, coach: coachOf(tk), stage: cur.season_text, record: team.record, rank: team.rank > 0 && team.rank <= 25 ? team.rank : null, prestige_stars: team.prestige_stars,
      job_security: `${score}/100 (${sec.band})`, last_game: lastG ? gl(lastG) : null, next_game: nextG ? gl(nextG) : null,
      fan_temperature: tmp ? `${tmp.temp}° ${tmp.band}: ${tmp.mood}` : null, grades: { coach_stability: stab, coach_prestige: prest, championship_contender: contender, program_tradition: trad },
      team_stats: (() => { const s = ts.get(tk)?.stats || {}; return { points_per_game: s.OffPointsPerGame, points_allowed_per_game: s.DefPointsPerGame, pass_yards_allowed_per_game: s.DefPassYardsPerGame, turnover_margin: s.TurnoverDiff }; })() };

    /* ---- AD: one check-in per advance (where you stand + a personal blurb) ---- */
    const adKey = `ad:${tk}:checkin:${cur.id}`;
    if (!sent(adKey)) {
      const m = mood(score), img = AD.imgs[m] && await isLive(AD.imgs[m]) ? AD.imgs[m] : AD.imgs.neutral && await isLive(AD.imgs.neutral) ? AD.imgs.neutral : null;
      if (img || !patient) {
        const notes = [];
        if (T.ad_season !== cur.season) notes.push(`This is his first check-in of the ${cur.season} season: introduce yourself in a line. Don't set or mention a season win target or goal.`);
        if (lastG) { const g = gl(lastG), [a, b] = side(lastG), won = a.score > b.score, ranked = b.rank_at_game > 0 && b.rank_at_game <= 25;
          notes.push(`Last game: ${g.result} ${g.where === "home" ? "vs" : "at"} ${g.opponent}${g.rivalry ? ` (${g.rivalry})` : ""}. ${won ? (ranked ? "A ranked win: proud, but push." : "A win: acknowledge it.") : ranked ? "A loss to a ranked team: disappointed but measured." : "A loss to an unranked team: it hurts and the boosters heard about it."}`); }
        if (nextG) { const g = gl(nextG), [, op] = side(nextG), ot = teams.get(op.team_key) || {};
          if (g.rivalry || (ot.rank > 0 && ot.rank <= 25)) notes.push(`Next: ${g.where === "home" ? "vs" : "at"} ${g.opponent}${g.rivalry ? `, the ${g.rivalry}` : ""}. Say what it means.`); }
        if (T.last_band && T.last_band !== sec.band) notes.push(`His standing just moved from "${T.last_band}" to "${sec.band}". ${score < 35 ? "The board is asking questions; be direct." : score >= 75 ? "You're happy; hint at an extension." : "He should feel the shift."}`);
        if (stab && T.last_stability && T.last_stability !== stab.letter) notes.push(`His Coach Stability grade moved ${T.last_stability} → ${stab.letter} (recruits see it).`);
        notes.push("Recruiting, always (a sentence or two, in his words): how the class is shaping up for a program like this, the big targets we're winning or losing and to whom, and whether we're spending like we mean it. Name a recruit or a rival school if it helps; no numbers beyond a natural \"top-10 class\" or \"a five-star\".");
        if (score >= 85 && wins - losses >= 4 && rankedWins >= 1) notes.push("Other programs have started asking about him; you want to lock him up.");
        const out = await claude(SYS_AD, `AD: ${AD.name}, Director of Athletics, ${team.name}. Voice: ${AD.voice}\nMood right now: ${m}.\n\nFACTS:\n${JSON.stringify(adFacts, null, 1)}\n\nTHIS WEEK'S CHECK-IN: start by telling him, in plain words, where he stands (internally he's "${sec.band}"; don't say the label or any score). Never name a win total, playoff or bowl target as his goal (season goals are on hold). Then cover what matters most of:\n- ${notes.join("\n- ") || "Nothing dramatic: a steady-state note on the season so far."}`);
        if (out.text) {
          items.push({ id: adKey, team: tk, kind: "ad", sub: "checkin", at: nowIso(), period: cur.season_text, label: periodLabel, from: { name: AD.name, role: "Director of Athletics", img, mood: m }, headline: out.headline, text: out.text,
            why: [`${sec.band} · ${score}/100`, `${wins}-${losses}`, ...(lastG ? [`Last: ${gl(lastG).result} ${gl(lastG).where === "home" ? "vs" : "at"} ${gl(lastG).opponent}`] : [])] });
          mark(adKey); T.ad_season = cur.season; log(`${team.name} AD check-in: ${out.headline}`);
          if (stab) T.last_stability = stab.letter; T.last_band = sec.band;
        }
      }
    }
    {
      /* ---- analysts: scouting report for the next game, review of the last one ---- */
      const statPick = (s, keys) => Object.fromEntries(keys.filter((k) => s?.[k] != null).map((k) => [k, s[k]]));
      const TEAM_KEYS = ["OffPointsPerGame", "OffYardsPerGame", "OffYardsPerPlay", "OffPassYardsPerGame", "OffRushYardsPerGame", "ThirdDownPercentage", "RedZoneOffAttend", "RedZoneOffTD", "RedZoneOffFG", "OffSacksAllowed", "TurnoverGiveaways", "TurnoverOffInt", "TurnoverFumblesLost",
        "DefPointsPerGame", "DefYardsPerGame", "DefPassYardsPerGame", "DefRushYardsPerGame", "DefSacks", "DefInterceptions", "RedZoneDefAttend", "RedZoneDefTD", "TurnoverTakeaways", "PensPerGame", "PenYardsPerGame", "FourthDownAttempts", "FourthDownConversions", "GamesPlayed"];
      const players = async (k) => { const r = await api(`/player-stats?team=${k}`).catch(() => ({ data: [] }));
        return (r.data || []).filter((p) => p.stats?.gamesPlayed > 0 && p.stats?.genDownsPlayed >= 6).map((p) => ({ name: p.name, pos: p.position, ovr: p.overall,
          stats: Object.fromEntries(Object.entries(p.stats).filter(([k, v]) => v && !/Percentage|PerGame|Rate|Avg|Average|Adj|Net|kickFGA|kickFGM|TouchbackRate/.test(k))) })); };
      if (nextG && !(sent(`scout:${tk}:${nextG.key}:def`) && sent(`scout:${tk}:${nextG.key}:off`)) && (OA.img && await isLive(OA.img) || !patient)) {
        const [, op] = side(nextG), oppK = op.team_key, g = gl(nextG);
        const oppRes = (await api(`/teams/${oppK}/schedule`).catch(() => ({ data: [] }))).data?.filter((x) => x.status === "completed").map((x) => `${x.outcome} ${x.team_score}-${x.opponent_score} ${x.location === "home" ? "vs" : "at"} ${x.opponent}`) || [];
        const sheet = { game: g, opponent_results: oppRes, opponent_team_stats: statPick(ts.get(oppK)?.stats, TEAM_KEYS), opponent_players: await players(oppK), our_team_stats: statPick(ts.get(tk)?.stats, TEAM_KEYS) };
        const why = [`${team.name} ${g.where === "home" ? "vs" : "at"} ${g.opponent}`, `Opponent: ${oppRes.join(" · ") || "no games yet"}`, `${sheet.opponent_players.length} opponent players with stats`];
        const outs = [];
        for (const [who, job] of [[DA, "DEFENSIVE scouting memo: how to stop their offense and special teams (their QB, run game split, targets, line protection, red zone, returners, kicker), using opponent_players and opponent_team_stats."],
          [OA, "OFFENSIVE scouting memo: how our offense attacks their defense (run D, pass D, who makes their tackles, pass rush by player, ball-hawks, red-zone D, penalties), plus one line on our own numbers that matters for this game (our_team_stats)."]]) {
          if (sent(`scout:${tk}:${nextG.key}:${who.id}`)) continue;
          const out = await claude(SYS_ANALYST, `You are ${who.name}, ${who.role}, ${team.name}.\nTASK: ${job}\n\nSHEET:\n${JSON.stringify(sheet)}`, 8000);
          if (!out.bullets?.length) { log(`${team.name}: ${who.role} memo came back empty: ${JSON.stringify(out).slice(0, 200)}`); continue; }
          outs.push(out);
          const img = who.img && await isLive(who.img) ? who.img : null;
          mark(`scout:${tk}:${nextG.key}:${who.id}`);
          items.push({ id: `scout:${tk}:${nextG.key}:${who.id}`, team: tk, kind: "scout", at: nowIso(), from: { name: who.name, role: who.role, img }, headline: out.headline, keys: (out.keys || []).slice(0, 3), bullets: out.bullets, game: nextG.key, opponent: g.opponent, why });
        }
        if (outs.length) { log(`${team.name}: scouting report on ${g.opponent}`); }
      }
      if (lastG && !sent(`review:${tk}:${lastG.key}`) && played.length && (OA.img && await isLive(OA.img) || !patient)) {
        const full = await api(`/games/${lastG.key}`).catch(() => null), b = full?.data?.box_score || full?.box_score;
        if (b) {
          const homeIsUs = lastG.home.team_key === tk, us = homeIsUs ? b.Home : b.Away, them = homeIsUs ? b.Away : b.Home;
          const ours = (b.Players || []).filter((p) => String(p.Team) === String(tk)).map((p) => ({ name: p.Name, stats: Object.fromEntries(Object.entries(p.Stats || {}).filter(([, v]) => v)) })).slice(0, 40);
          const g = gl(lastG), sheet = { game: g, our_team: us?.Stats, their_team: them?.Stats, our_players: ours };
          const out = await claude(SYS_ANALYST, `You are ${OA.name}, ${OA.role}, ${team.name}.\nTASK: POST-GAME REVIEW for the head coach: what worked, what didn't, on both sides of the ball, from the box score. If we lost, a little blame-shifting toward "execution" is in character; if we won, still flag what will get us beat.\n\nSHEET:\n${JSON.stringify(sheet)}`, 8000);
          if (out.bullets?.length) {
            const img = OA.img && await isLive(OA.img) ? OA.img : null;
            items.push({ id: `review:${tk}:${lastG.key}`, team: tk, kind: "review", at: nowIso(), from: { name: OA.name, role: OA.role, img }, headline: out.headline, keys: (out.keys || []).slice(0, 3), bullets: out.bullets, game: lastG.key, opponent: g.opponent, why: [`Box score: ${g.result} ${g.where === "home" ? "vs" : "at"} ${g.opponent}`] });
            log(`${team.name}: post-game review`); mark(`review:${tk}:${lastG.key}`);
          }
        } else mark(`review:${tk}:${lastG.key}`);
      }

      /* ---- recruiting phone: texts from 3-star-and-up recruits, triggered by what moved on this week's board ---- */
      const tid = idOf.get(tk), infCur = influence?.cur?.period === cur.id ? influence.cur.d : null, infPrev = influence?.prev?.d || {};
      if (tid && !sent(`recruits:${tk}:${cur.id}`) && (recruitsRes.data || []).length) {
        const board = (recruitsRes.data || []).filter((r) => r.stars >= 3 && !r.transfer && (r.top_schools || []).some((s) => s.team_id === tid));
        const delta = (r, id) => { const e = (r.top_schools || []).find((s) => s.team_id === id); if (typeof e?.influence_this_week === "number") return e.influence_this_week;
          return infCur ? (infCur[r.prospect_key]?.[id] ?? 0) - (infPrev[r.prospect_key]?.[id] ?? infCur[r.prospect_key]?.[id] ?? 0) : 0; };
        const myPos = (pos) => (rosters.players || []).filter((p) => String(at(p, "team")) === String(tk) && at(p, "pos") === pos);
        const styleRank = (arch) => { for (const g of styleRes.data || []) if ((g.archetypes || []).some((x) => String(x).endsWith(` - ${arch}`))) { const row = (g.rows || []).find((x) => String(x.team_key) === String(tk)); if (row) return { rank: row.rank, stat: g.stat }; } return null; };
        const keyOfId = (id) => [...idOf].find(([, v]) => v === id)?.[0];
        const nilRank = [...board].filter((r) => r.desired_nil > 0).sort((a, b) => b.desired_nil - a.desired_nil);
        const bigNil = new Set(nilRank.slice(0, Math.max(1, Math.ceil(nilRank.length / 4))).map((r) => r.prospect_key));
        const biggest = Math.max(0, ...board.map((r) => delta(r, tid)));
        const prevStage = T.stages || {};
        const cands = [];
        for (const r of board) {
          const top = r.top_schools || [], mine_ = top.find((s) => s.team_id === tid), lead = top[0], d = delta(r, tid), pk = r.prospect_key;
          const rivals = top.filter((s) => s.team_id !== tid).map((s) => ({ name: s.name, influence: s.influence, d: delta(r, s.team_id), coach: coachOf(keyOfId(s.team_id)) }));
          const hot = [...rivals].sort((a, b) => b.d - a.d)[0];
          const wasLead = infPrev[pk] ? Object.entries(infPrev[pk]).sort((a, b) => b[1] - a[1])[0]?.[0] == tid : null;
          const facts = { recruit: `${r.first_name} ${r.last_name}`, stars: r.stars, position: r.position, archetype: r.archetype, hometown: `${r.hometown}, ${r.state}`, class: r.class, national_rank: r.national_rank, position_rank: r.position_rank,
            dealbreaker: r.dealbreaker || null, stage: r.stage, committed_to: r.school?.name || null, your_school: team.name, your_place_on_his_list: top.findIndex((s) => s.team_id === tid) + 1,
            other_schools_on_his_list: rivals.map((s) => ({ school: s.name, recruiting_hard_this_week: s.d >= 30, head_coach_is_a_league_member: s.coach || null })) };
          const why = [`${r.stage || "Open"}${r.dealbreaker ? ` · dealbreaker: ${r.dealbreaker}` : ""}`, `You're ${facts.your_place_on_his_list} of ${top.length}${lead && lead.team_id !== tid ? ` · ${lead.name} leads` : " · you lead"}`, `Your influence this week ${d >= 0 ? "+" : ""}${d}`];
          const base = r.stars * 10 + Math.max(0, 300 - r.national_rank) / 20;
          const add = (kind, w, ask, extra = {}, whyX = []) => cands.push({ r, kind, w: base + w, ask, facts: { ...facts, ...extra }, why: [...why, ...whyX] });
          const ps = prevStage[pk], st = r.stage, known = ps != null; // stage news only once we've seen his previous stage
          // stage changes are the biggest news a kid can text
          if (known && r.committed && r.school?.team_id === tid && ps !== "Committed" && ps !== "Signed") add("committed_us", 90, "He just COMMITTED to this school. He's texting the head coach first: fired up, grateful, maybe tells him what sealed it.");
          else if (known && r.committed && r.school && r.school.team_id !== tid && ps !== "Committed" && ps !== "Signed") add("committed_elsewhere", 80, `He just committed to ${r.school.name}, not this school. He's letting the coach know himself: respectful, a little awkward, maybe leaves the door cracked.`, { committed_to: r.school.name });
          else if (known && st === "Verbal" && ps !== "Verbal" && (r.school?.team_id ?? lead?.team_id) === tid) add("verbal_us", 88, "He just gave this school his VERBAL. He's texting the head coach: he's coming (\"I'm coming, Coach\"), excited, maybe what sealed it, maybe asks the staff to keep the spot locked.");
          else if (known && st === "Verbal" && ps !== "Verbal" && (r.school?.team_id ?? lead?.team_id) !== tid) add("verbal_elsewhere", 75, `He just gave his verbal to ${r.school?.name || lead?.name}. He lets this coach know himself: respectful, a little awkward; it's only a verbal, so maybe he leaves the door cracked.`, { verbal_to: r.school?.name || lead?.name });
          else if (known && st === "Battle" && ps !== "Battle") add("battle", 65, `He's down to a final battle and this school is in it${top.length > 1 ? ` against ${rivals.map((s) => s.name).slice(0, 2).join(" and ")}` : ""}. He says so, and he's feeling the pressure from both sides.`);
          else if (known && st === "Top 3" && ps !== "Top 3") add("top3", 55, "He just cut his list to a top 3 and this school made it. He's telling the coach first.");
          else if (st === "Top 5" && ps === "Open") add("top5", 40, "He just put out a top 5 and this school is on it.");
          if (!r.committed) {
            if (d >= 40) add("great_visit", d === biggest ? 45 : 28, "This school made the biggest move with him of anyone this week: whatever the staff did (the visit, the calls) clearly landed. He's buzzing." + (hot && hot.d >= d * 0.5 ? ` But ${hot.name} has been on him hard too and he can't help mentioning it.` : ""));
            if (hot && hot.d >= 20 && hot.d >= Math.max(d * 1.6, d + 12) && hot.influence >= (mine_?.influence || 0) * 0.6) add(bigNil.has(pk) ? "nil" : "rival_calling", 40,
              bigNil.has(pk) ? `${hot.name} is coming on strong and he wants real NIL money. He's leveraging it: asking if this is the best this school can do, because he's hearing bigger numbers elsewhere.` : `This school gained some ground with him this week, but ${hot.name} gained a lot more (${hot.d >= d * 2 ? "about double or more" : "clearly more"}). He lets it slip, half-honest, half-leverage: they've been all over him.`,
              { school_coming_on_strong: hot.name, its_coach_is_a_league_member: hot.coach || null }, [`${hot.name} +${hot.d} this week`]);
            if (wasLead === true && lead && lead.team_id !== tid) add("slipping", 45, `This school WAS his leader; now ${lead.name} is. He's drifting: polite but shorter, hints at why ${lead.name} feels right.`, { new_leader: lead.name }, [`${lead.name} passed you`]);
            if (wasLead === false && lead?.team_id === tid && d > 0) add("took_lead", 40, "This school just moved to the top of his list. He tells the coach, quietly excited.");
            const g = r.dealbreaker && !["Playing Style", "Playing Time", "Pro Potential", "Proximity To Home"].includes(r.dealbreaker) ? gradeOf(tk, r.dealbreaker) : null;
            if (g && LETTER[g.letter] <= 8) add("dealbreaker", 25, `${r.dealbreaker} is his dealbreaker and this school grades poorly there; other staffs keep bringing it up to him and his family. He asks about it his way.`, { your_grade_in_his_dealbreaker: `${g.letter} (${g.rank}th)` }, [`${r.dealbreaker}: ${g.letter} (${g.rank}th)`]);
            if (r.dealbreaker === "Playing Time") { const room = myPos(r.position).filter((p) => at(p, "ovr") >= 78 && at(p, "class") !== "SR");
              if (room.length >= 2) add("playing_time", 30, "Playing time is his dealbreaker and this school's depth chart at his spot is stacked with returning guys. Other coaches are telling him he'll sit there.", { returning_players_ahead_of_him: room.length }, [`${room.length} returning ${r.position}s rated 78+`]); }
            if (r.dealbreaker === "Playing Style") { const s = styleRank(r.archetype), prev = T.style?.[r.archetype];
              if (s && prev && s.rank - prev >= 8) add("style_shift", 30, `Playing style is his dealbreaker and this school's scheme stopped featuring guys like him (${s.stat}). He noticed.`, { scheme_stat: s.stat }, [`${s.stat} rank ${prev} → ${s.rank}`]); }
            // Everyday texts: every recruit always has something to say, read off where he really stands with this school.
            // Weights sit under the real triggers; a per-recruit jitter keeps the mix changing week to week.
            const others = rivals.length, leader = lead?.team_id === tid ? null : lead?.name, roll = hash(pk + cur.id) % 4, jit = (k) => hash(pk + cur.id + k) % 8;
            const place = facts.your_place_on_his_list, gap = lead && mine_ ? (lead.influence || 0) - (mine_.influence || 0) : 0;
            const homeNext = nextG && nextG.home.team_key === tk ? gl(nextG) : null;
            const late = /bowl|champ|week 1[0-9]|post/i.test(cur.season_text || "");
            const QUIET = "Nothing about other colleges in this one unless he slips in a passing mention.";
            // low on the totem pole: he wants this staff to notice him
            if (place >= 3 && d < 20) add("film_check", 18 + jit("f"), `He's ${place === top.length ? "at the bottom" : "toward the bottom"} of the list for this school and the staff hasn't put much time into him lately. He's trying to get on the coach's radar: asks if the coach has seen his film this season, mentions a big game or a stat he's proud of, says he'd fit what they do. Humble-hungry, a little nervous. ${QUIET}`,
              {}, ["You're " + place + " of " + top.length + " on his list", `Your influence this week +${Math.max(0, d)}`]);
            if (place >= 3 && d >= 20) add("noticed", 20 + jit("n"), `This school is low on his list but just started putting real time into him. He's surprised and grateful: "I didn't think you were that interested in me", asks what the staff sees in him. ${QUIET}`);
            // quiet on our end while others keep working: a little worried he's been forgotten
            if (d <= 0 && place <= 3 && rivals.some((s) => s.d >= 15)) add("ghosted", 22 + jit("g"), `This school put no time into him this week while others kept calling. He's a little worried: "I haven't heard from you in a little while. Are we still good?" Honest, not angry. Can mention that others have been reaching out, briefly.`,
              {}, ["No influence gained this week"]);
            // a visit coming up: near the top and the staff is investing (CFB27's API has no visit calendar, so this reads off steady gains)
            if (place <= 2 && d >= 12 && d < 40) add("visit_soon", 20 + jit("v"), `This school is near the top for him and the staff keeps investing. He's excited about his official visit: ${["getting it locked in / scheduled", "it's finally the week of his visit", "asking what he and his family should expect, what to bring"][hash(pk + cur.id + "vv") % 3]}. ${QUIET}`);
            // out front and comfortable: joy, family
            if (lead?.team_id === tid && gap === 0 && d > 0 && (top[1] ? (mine_.influence || 0) - (top[1].influence || 0) : 99) >= 60) add("family_vibes", 18 + jit("fam"), `This school is clearly out front for him and it's going well. A warm, happy text: his mom/dad/grandma loved talking with the staff, little brother wants the gear, his family keeps bringing the program up at dinner. ${QUIET}`);
            // high-school life, invented (the game has none of this): bumps, school, nerves
            if (hash(pk + cur.id + "hurt") % 7 === 0) add("banged_up", 16 + jit("h"), `He got a little banged up in his high-school game Friday night (ankle, shoulder, hand, something believable) and wants the coach to hear it from him first: he's fine, won't be a problem, already back at practice. ${QUIET}`);
            if (hash(pk + cur.id + "life") % 6 === 0) add("life", 14 + jit("l"), `A text about his life off the field: ${["grades/report card or finally getting his test score", "homecoming or senior night", "his high-school team's playoff push", "his coach putting him at a new spot", "working out early with his trainer", "his little cousin who looks up to him"][hash(pk + cur.id + "lt") % 6]}. Can tie it back to the program loosely. ${QUIET}`);
            if (others >= 4) add("stress", 10 + jit("s"), `He has ${others} other schools on him and it's getting to him: the process is a lot, his phone won't stop, he wants to make the right choice for his family. Real nerves, not leverage. He can name one or two schools in passing.`,
              {}, [`${others + 1} schools on his list`]);
            if (others >= 3) add("crowded", 8 + jit("c"), `He has ${others} other schools on him right now (${rivals.map((s) => s.name).join(", ")})${leader ? `, and ${leader} is out front` : " and this school is out front"}. He lets the coach know how crazy his phone's been and where his head is, honest about the competition.`,
              {}, [`${others + 1} schools on his list`]);
            if (homeNext && roll === 0) add("game_visit", 12 + jit("gv"), `This school's next game is at home ${homeNext.where === "home" ? "vs" : "at"} ${homeNext.opponent}${homeNext.rivalry ? ` (${homeNext.rivalry})` : ""}. He's hinting he wants to get on campus for a game, or asking if that's the one.`, { next_home_game: homeNext.opponent }, [`Your next home game: ${homeNext.opponent}`]);
            if (late) add("decision_nerves", 12 + jit("dn"), `It's getting late in the cycle and he hasn't decided. He's thinking out loud about the decision: pressure from home, wanting to get it right, maybe a timeline. ${QUIET}`);
            add(roll === 1 ? "checking_in" : "highlights", 6 + (hash(pk + cur.id + "q") % 6),
              roll === 1 ? `Nothing big changed. A quick check-in: what he's up to, school, practice, his family asking about the program, where things stand with this school in his own words. ${QUIET}`
                : "Nothing big changed this week. He sends the coach his highlights from his Friday night high-school game (describe a play or two and a believable stat line in his words; it's his HS game, nothing from college).");
          }
        }
        // dropped: he was on our board last advance, now we're off his list (or he went elsewhere)
        const onBoard = new Set(board.map((r) => String(r.prospect_key))), all = new Map((recruitsRes.data || []).map((r) => [String(r.prospect_key), r]));
        for (const pk of Object.keys(prevStage)) {
          if (onBoard.has(pk)) continue;
          const r = all.get(pk); if (!r || r.stars < 3 || r.transfer) continue;
          const top = r.top_schools || [], facts = { recruit: `${r.first_name} ${r.last_name}`, stars: r.stars, position: r.position, hometown: `${r.hometown}, ${r.state}`, your_school: team.name, schools_now_on_his_list: top.map((x) => x.name), committed_to: r.school?.name || null };
          const base = r.stars * 10 + Math.max(0, 300 - r.national_rank) / 20, why = [`You fell off his list`, top[0] ? `${top[0].name} leads` : ""].filter(Boolean);
          if (r.committed || r.stage === "Verbal") { if (r.school?.team_id !== tid && !["Committed", "Signed", "Verbal"].includes(prevStage[pk])) cands.push({ r, kind: "committed_elsewhere", w: base + 70, why, facts,
            ask: `He just ${r.stage === "Verbal" ? "gave his verbal" : "committed"} to ${r.school?.name || top[0]?.name}, and this school is no longer on his list. He lets the coach know himself: respectful, a little awkward.` }); }
          else cands.push({ r, kind: "dropped", w: base + 50, why, facts,
            ask: `This school just fell out of his top schools (${top.map((x) => x.name).join(", ") || "others"} are ahead now). He tells the coach straight but kindly: the other offers are stronger right now, but he's not shutting the door / not blocking this school out.` });
        }
        T.style = Object.fromEntries(board.filter((r) => r.dealbreaker === "Playing Style").map((r) => [r.archetype, styleRank(r.archetype)?.rank]).filter(([, v]) => v));
        T.stages = Object.fromEntries(board.map((r) => [r.prospect_key, r.committed ? (r.signed ? "Signed" : "Committed") : r.stage]));
        T.board = board.filter((r) => !(r.committed && r.school?.team_id !== tid)).map((r) => { const top = r.top_schools || [], i = top.findIndex((s) => s.team_id === tid);
          return { key: String(r.prospect_key), name: `${r.first_name} ${r.last_name}`, stars: r.stars, pos: r.position, rank: r.national_rank, home: `${r.hometown}, ${r.state}`, dealbreaker: r.dealbreaker, stage: r.committed ? (r.school?.team_id === tid ? "Committed to you" : `Committed: ${r.school?.name}`) : r.stage,
            place: i + 1, of: top.length, leader: top[0]?.name || null, leading: top[0]?.team_id === tid, change: delta(r, tid), img: null }; })
          .sort((a, b) => b.stars - a.stars || a.rank - b.rank);
        // the week's texts: best trigger per recruit, real triggers before quiet-week ones
        // variety: an everyday topic shows up at most twice a week, texts about other schools pressuring him at most 3 of the 8
        // (big news like commits, verbals, list cuts and slipping always gets through), and a kid doesn't repeat last week's topic.
        const NEWS = new Set(["committed_us", "committed_elsewhere", "verbal_us", "verbal_elsewhere", "battle", "top3", "top5", "slipping", "took_lead", "dropped"]);
        const RIVAL = new Set(["rival_calling", "nil", "crowded", "dealbreaker", "playing_time", "style_shift"]);
        T.kinds ??= {};
        for (const c of cands) if (!NEWS.has(c.kind) && T.kinds[c.r.prospect_key] === c.kind) c.w -= 25;
        const seen = new Set(), picks = [], nKind = (k) => picks.filter((x) => x.kind === k).length;
        for (const c of cands.sort((a, b) => b.w - a.w)) { if (picks.length >= O.max_recruit_texts || seen.has(c.r.prospect_key)) continue;
          if (!NEWS.has(c.kind) && nKind(c.kind) >= 2) continue;
          if (RIVAL.has(c.kind) && picks.filter((x) => RIVAL.has(x.kind)).length >= 3) continue;
          seen.add(c.r.prospect_key); picks.push(c); }
        for (const c of picks) T.kinds[c.r.prospect_key] = c.kind;
        if (picks.length) {
          for (const c of picks) {
            const rk_ = c.r.prospect_key, prof = (T.recruits[rk_] ??= { name: `${c.r.first_name} ${c.r.last_name}`, pos: c.r.position, stars: c.r.stars, rank: c.r.national_rank, home: `${c.r.hometown}, ${c.r.state}`, dealbreaker: c.r.dealbreaker, img: null });
            Object.assign(prof, { rank: c.r.national_rank, stars: c.r.stars });
            if (prof.photo !== 2) { prof.img = null; prof.tried = false; prof.photo = 2; } // v2: uniform, from behind (old t-shirt faces retired)
            if (!prof.img && OKEY && !prof.tried && recPhotos > 0) {
              prof.tried = true; recPhotos--;
              const file = `rec-${rk_}-u.jpg`;
              if (await image(recruitPhoto(c.r), file, "medium")) prof.img = file;
            }
          }
          const earlier = (k) => (T.texts?.[k] || []).slice(-3);
          const sheet = picks.map((c) => ({ key: String(c.r.prospect_key), what_happened: c.ask, his_last_texts_to_you: earlier(c.r.prospect_key), ...c.facts }));
          const out = await claude(SYS_RECRUIT, `HEAD COACH'S SCHOOL: ${team.name}\n\nTHIS WEEK:\n${JSON.stringify(sheet, null, 1)}`, 6000);
          T.texts ??= {};
          let n = 0;
          for (const m of out.texts || []) {
            const c = picks.find((x) => String(x.r.prospect_key) === String(m.key)); if (!c || !m.text || c.done) continue; c.done = true;
            const prof = T.recruits[c.r.prospect_key];
            (T.texts[c.r.prospect_key] ??= []).push(m.text); T.texts[c.r.prospect_key] = T.texts[c.r.prospect_key].slice(-6);
            items.push({ id: `rec:${tk}:${c.r.prospect_key}:${cur.id}`, team: tk, kind: "recruit", sub: c.kind, thread: String(c.r.prospect_key), at: nowIso(), period: cur.season_text, label: periodLabel,
              from: { name: prof.name, role: `${"★".repeat(prof.stars)} ${prof.pos} · No. ${prof.rank} · ${prof.home}`, img: prof.img }, text: m.text, why: c.why });
            n++;
          }
          log(`${team.name}: ${n} recruit texts`);
        }
        for (const b of T.board) b.img = T.recruits?.[b.key]?.img || null;
        mark(`recruits:${tk}:${cur.id}`);
      }
    }

    /* ---- re-shoot any recruit photo still in the old style (uniform, from behind), even between advances ---- */
    if (OKEY && T.recruits) {
      const allR = new Map((recruitsRes.data || []).map((r) => [String(r.prospect_key), r]));
      for (const [k, prof] of Object.entries(T.recruits)) {
        if (prof.photo === 2 || recPhotos <= 0) continue;
        const r = allR.get(String(k)); if (!r) continue;
        recPhotos--; prof.photo = 2; prof.tried = true;
        if (await image(recruitPhoto(r), `rec-${k}-u.jpg`, "medium")) { prof.img = `rec-${k}-u.jpg`; for (const b of T.board || []) if (b.key === String(k)) b.img = prof.img; log(`${team.name}: new uniform photo for ${prof.name}`); }
        else prof.img = null;
      }
    }

    /* ---- the only Discord post: one alert per advance once there's something new on the site ---- */
    const alertKey = `alert:${tk}:${cur.id}`;
    T.pending = T.pending || (!redo7 && items.some((i) => String(i.team) === String(tk)));
    if (T.pending && !sent(alertKey) && coachId) {
      if (!awake) log(`${team.name}: quiet hours (${etHour}:00 ET), holding the alert`);
      else { const ping = T.ping_coach === coachId; await post(T, { name: "TD", img: null }, `📋 **Your Coach's Office has updates.**\n${viewerLink(coachId)}`, undefined, ping); mark(alertKey); T.pending = false; delete T.ping_coach; log(`${team.name}: office alert posted${ping ? " (new coach, tagged)" : ""}`); }
    }

    profiles[tk] = { team_key: String(tk), team: team.name, nickname: team.nickname, coach: coachOf(tk), coach_id: coachId, channel: T.channel, record: team.record, rank: team.rank, stage: cur.season_text, week_label: weekLabelNow,
      ad: { name: AD.name, label: AD.label, voice: AD.voice, woman: !!AD.woman, imgs: Object.fromEntries(Object.entries(AD.imgs).map(([k, v]) => [k, imgUrl(v)])), mood: mood(score) },
      analysts: T.analysts.map((a) => ({ id: a.id, name: a.name, role: a.role, img: a.img ? imgUrl(a.img) : null })),
      recruits: Object.fromEntries(Object.entries(T.recruits || {}).map(([k, v]) => [k, { ...v, img: v.img ? imgUrl(v.img) : null }])),
      board: (T.board || []).map((b) => ({ ...b, img: T.recruits?.[b.key]?.img ? imgUrl(T.recruits[b.key].img) : null })),
      security: sec, goal: null, // paused
      next: nextG ? gl(nextG) : null, last: lastG ? gl(lastG) : null, logo: cfg.logo_base ? `${cfg.logo_base.replace(/\/$/, "")}/logo/${encodeURIComponent(team.name)}` : null, updated: nowIso() };
  }

  // keep sent markers from growing forever
  state.v = 7;
  const keys = Object.keys(state.sent); if (keys.length > 3000) for (const k of keys.sort((a, b) => state.sent[a].localeCompare(state.sent[b])).slice(0, keys.length - 3000)) delete state.sent[k];
  const viewers = {}; // each coach's link opens his own office only
  for (const t of trial) { const id = coachIdOf(t.team_key); if (id && state.teams[t.team_key]?.channel) (viewers[id] ??= []).push(String(t.team_key)); }
  if (!DRY) await site("POST", "/push", { clear: cleanup || redo4, state, profiles, viewers, items: items.map((i) => ({ ...i, thread: i.thread || (i.kind === "ad" ? "ad" : "staff"), from: { ...i.from, img: i.from?.img ? imgUrl(i.from.img) : null } })) });
  log(`done: ${items.length} new message(s); ${OKEY ? 24 - photoBudget : 0} picture(s) made`);
}
main().catch((e) => { console.error("[office] failed:", e.message); process.exit(0); });
