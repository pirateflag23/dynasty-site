// Coach's Office (trial): a private office per coach, in Discord (#office-<team>) and on the site (/office/?k=…).
//
//   Athletic Director   a fictional AD per school (name, voice, portrait in 3 moods) reacting ONLY to real game data:
//                       record vs. expectations for the program's prestige, ranked wins, bad losses, school grades
//                       (Coach Stability, Coach Prestige…), the fan Temperature, game-week stakes. Job security score.
//   Recruiting phone    recruits on your board text you when the game data says something happened: a big influence
//                       jump (great visit), a rival gaining, losing the lead, a dealbreaker you grade poorly in,
//                       a crowded depth chart for a playing-time guy, your playing-style rank sliding.
//   Analysts            a quality-control analyst (offense) and a graduate assistant (defense) send a scouting report
//                       on the next opponent from real team and player stats, and a review after each game.
//
// Content never goes into this public repo: state and messages are kept by the site Worker (/api/office, a Durable
// Object), authorized with a key derived from the bot token. Pictures go to the office-media branch.
// Replies: a coach answers by REPLYING to a message in Discord; dispatch/office.js answers in that persona.
//
// Trial: only discord.config.json office.trial_teams get offices, and only office viewers (the trial coaches) can see them.
// Needs DYNASTY_API_KEY, DISCORD_BOT_TOKEN, ANTHROPIC_API_KEY; OPENAI_API_KEY for pictures.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash, createHmac } from "node:crypto";
import { currentGames } from "./current-games.mjs";

const API = (process.env.DYNASTY_API_BASE || "https://dynasty.prestonchoate.dev/v1").replace(/\/$/, "");
const DC = "https://discord.com/api/v10", SITE_API = "https://thedynastycfb.com/api/office";
const { DYNASTY_API_KEY: DKEY, DISCORD_BOT_TOKEN: TOKEN, ANTHROPIC_API_KEY: AKEY, OPENAI_API_KEY: OKEY } = process.env;
const DRY = process.env.DRY_RUN === "1";
const MODEL = process.env.OFFICE_MODEL || "claude-haiku-5-5";
const MEDIA_DIR = "office-media", MEDIA_URL = "https://raw.githubusercontent.com/pirateflag23/dynasty-site/office-media";
const HOOK = "Coach's Office";
const VIEW = 1 << 10, SEND = 1 << 11, EMBED = 1 << 14, ATTACH = 1 << 15, HIST = 1 << 16, REACT = 1 << 6, HOOKS = 1 << 29;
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
let photoBudget = 24; // per run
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

/* ---------- people ---------- */
const FIRST = ["Ray", "Dale", "Marcus", "Grant", "Curtis", "Warren", "Leland", "Theo", "Vince", "Russell", "Andre", "Cliff", "Harold", "Darnell", "Pat", "Gordon", "Lionel", "Wade", "Monica", "Diane", "Sharon", "Celeste"];
const LAST = ["Whitlock", "Ashby", "Pruitt", "Holloway", "Vance", "Merriman", "Calloway", "Thornton", "Brandt", "Okafor", "Lindqvist", "Dupree", "Garrity", "Hale", "Kessler", "Whitfield", "Rourke", "Abernathy", "Pemberton", "Sutter"];
const AD_STYLES = [
  { id: "builder", label: "Patient builder", voice: "Calm, measured, long-view. Praises process, worries quietly, protects his coach in public but is honest in private." },
  { id: "winnow", label: "Win-now, booster-friendly", voice: "Impatient and image-conscious. Talks about donors, the board and ticket sales. Loves big wins loudly, takes losses personally." },
  { id: "explayer", label: "Former player, blunt", voice: "Ex-lineman turned AD. Short, blunt, a little profane, football-first. Respects toughness, hates soft losses." },
  { id: "corporate", label: "Corporate, numbers-driven", voice: "Polished, MBA-speak, data-driven. Cites metrics, grades and rankings. Polite but you can feel the evaluation." },
];
const LOOKS = ["a man in his late 50s with short gray hair and a navy suit", "a man in his 40s with a neat dark beard and a charcoal suit", "a Black man in his early 60s with a gray goatee and a dark suit",
  "a woman in her 50s with shoulder-length auburn hair and a tailored blazer", "a heavyset man in his 60s with a white crew cut and a sport coat", "a Latino man in his late 40s with slicked-back black hair and a gray suit",
  "a tall man in his 50s with thinning sandy hair and glasses, open-collar shirt and blazer", "a Black woman in her late 40s with short natural hair and a navy pantsuit"];
const QC_FIRST = ["Tyler", "Josh", "Brady", "Cam", "Nate", "Drew", "Kyle", "Logan", "Jalen", "Trey", "Zach", "Eli"], QC_LAST = ["Morrow", "Pickett", "Sloane", "Dunleavy", "Harmon", "Briggs", "Castellano", "Yates", "Fenwick", "Odom", "Riggs", "Tully"];

// season goal from the program's prestige (stars) the way the in-game expectations scale
function goalFor(stars) { const s = +stars || 3; return s >= 5 ? { wins: 11, line: "Win 11 games and make the Playoff" } : s >= 4.5 ? { wins: 10, line: "Win 10 games and make the Playoff" } : s >= 4 ? { wins: 9, line: "Win 9 games and a New Year's Six bowl" }
  : s >= 3.5 ? { wins: 8, line: "Win 8 games" } : s >= 3 ? { wins: 7, line: "Win 7 games and go bowling" } : { wins: 6, line: "Get to 6 wins and a bowl" }; }
const LETTER = { "A+": 13, A: 12, "A-": 11, "B+": 10, B: 9, "B-": 8, "C+": 7, C: 6, "C-": 5, "D+": 4, D: 3, "D-": 2, F: 1 };
const band = (s) => (s >= 75 ? "Secure" : s >= 55 ? "Stable" : s >= 35 ? "Uneasy" : s >= 20 ? "Hot seat" : "On the brink");
const mood = (s) => (s >= 70 ? "pleased" : s >= 45 ? "neutral" : "stern");

const SYS_AD = `You write private messages from a college football athletic director to his head coach in "The Dynasty", an online College Football 27 dynasty league of real friends. The coach is a league member. The AD is a fictional character; everything he reacts to is real game data in the fact sheet.
Write like a real AD texting/emailing his coach: 2-4 sentences, under 420 characters, in his voice. Use only facts from the sheet (records, scores, ranks, grades, temperature, goals); never invent a number or a result. Opinions, donor/board chatter and pressure are his. No emojis, no hashtags, don't start with the coach's name. Nothing about anyone's real life.
Reply ONLY with JSON: {"headline":"<the one line a 2K-style cutscene caption would show, under 90 chars, in quotes-style voice>","text":"..."}`;
const SYS_RECRUIT = `You write text messages from a high-school football recruit to a head coach recruiting him in "The Dynasty", an online College Football 27 dynasty league. The recruit is from the game; the trigger and facts are real game data.
Write like a 17-year-old texting a coach: 1-3 short texts joined with \\n, lowercase-ish, casual, maybe one emoji, under 280 characters total. React to the trigger the way a real recruit would (excited after a great visit, nervous about playing time, asking about something he cares about, mentioning another school that's been calling). Never quote influence points, ratings or rankings; say it the way a kid would. Use only schools and facts in the sheet. Ask the coach one thing he can answer.
Reply ONLY with JSON: {"text":"..."}`;
const SYS_ANALYST = `You are a football staff analyst (quality-control analyst or graduate assistant) writing to your head coach in "The Dynasty", an online College Football 27 dynasty league. You refer to the coordinators only by title ("Coach OC", "the DC"), never by name.
Write a game-week scouting memo or post-game review: a one-line headline, then 4-5 bullets. Every bullet is built on specific numbers from the sheet (player names with their real stat lines, team rates) and ends with what to do about it. Never invent a number, player or result; if the sheet is thin, write fewer bullets. Plain, direct staff-room voice; a little personality is fine.
Reply ONLY with JSON: {"headline":"...","bullets":["...","..."]}`;

async function main() {
  const cfg = await readJson("discord.config.json", {});
  const O = { enabled: false, category: "Coach's Office", trial_teams: [], send_hours_et: [9, 22], max_recruit_texts: 3, max_ad_per_advance: 2, ...(cfg.office || {}) };
  if (!O.enabled) { log("office.enabled is false, skipping"); return; }
  if (!DKEY || !TOKEN || !AKEY) { log("missing DYNASTY_API_KEY / DISCORD_BOT_TOKEN / ANTHROPIC_API_KEY, skipping"); return; }
  const guild = cfg.guild_id;
  const press = await readJson("data/press-row.json", { teams: {} });
  const coachNames = await readJson("data/coach-names.json", {});

  const league = (await api("/league")).data, LID = league.league_id, cur = league.current_period;
  const [schedule, standings, members, teamStats, grades] = await Promise.all([api("/schedule"), api("/standings"), api("/members"), api("/team-stats"), api("/school-grades").catch(() => ({ data: [] }))]);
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

  const trial = O.trial_teams.map((n) => byName.get(lc(n))).filter(Boolean);
  if (!trial.length) { log("no trial teams matched"); return; }
  const state = (await site("GET", "/state").catch((e) => { log("state read failed:", e.message); return null; }))?.state;
  if (!state) { log("site office store not reachable yet (deploy the site first)"); return; }
  state.teams ??= {}; state.sent ??= {};
  if ((state.v || 1) < 2) { for (const k of Object.keys(state.sent)) if (k.startsWith("review:")) delete state.sent[k]; // reviews the empty-reply bug swallowed
    for (const k of Object.keys(state.sent)) if (/^scout:\d+:\d+$/.test(k)) { state.sent[`${k}:def`] = state.sent[k]; if (!k.startsWith("scout:832438366:")) state.sent[`${k}:off`] = state.sent[k]; delete state.sent[k]; }
    state.v = 2; }
  const sent = (k) => !!state.sent[k], mark = (k) => (state.sent[k] = nowIso());
  const items = [], profiles = {};

  /* ---- Discord: hidden category, one channel per trial team, visible only to the trial viewers ---- */
  const me = await dc("GET", "/users/@me");
  const chans = await dc("GET", `/guilds/${guild}/channels`);
  const liveCh = new Set(chans.map((c) => c.id));
  const viewerIds = trial.map((t) => press.teams?.[t.team_key]?.coach_id).filter(Boolean);
  const hidden = [{ id: guild, type: 0, allow: "0", deny: String(VIEW) }, { id: me.id, type: 1, allow: String(VIEW | SEND | EMBED | ATTACH | HIST | HOOKS), deny: "0" },
    ...viewerIds.map((id) => ({ id, type: 1, allow: String(VIEW | SEND | EMBED | ATTACH | HIST | REACT), deny: "0" }))];
  let cat = chans.find((c) => c.type === 4 && lc(c.name) === lc(O.category));
  if (!cat) { cat = await dc("POST", `/guilds/${guild}/channels`, { name: O.category, type: 4, permission_overwrites: hidden }); log(`created category ${O.category}`); }
  const hooks = {};
  async function hook(chId) {
    if (hooks[chId]) return hooks[chId];
    if (DRY) return (hooks[chId] = { id: "dry", token: "dry" });
    let h = (await dc("GET", `/channels/${chId}/webhooks`)).find((w) => w.name === HOOK && w.token);
    if (!h) h = await dc("POST", `/channels/${chId}/webhooks`, { name: HOOK });
    return (hooks[chId] = h);
  }
  async function post(T, as, content, embeds, ping = true) {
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
  const [recruitsRes, influence, rosters, styleRes, proRes] = await Promise.all([
    api("/recruits?type=recruits&committed=false").catch(() => ({ data: [] })), readJson(`data/stories/${LID}/influence.json`, null), readJson("data/rosters-all.json", { fields: [], players: [] }),
    api("/school-grades/playing-style").catch(() => ({ data: [] })), api("/school-grades/pro-potential").catch(() => ({ data: [] }))]);
  const F = rosters.fields || [], at = (r, f) => r[F.indexOf(f)];

  for (const team of trial) {
    const tk = team.team_key, color = String(team.name);
    const T = (state.teams[tk] ??= {});
    const coachId = press.teams?.[tk]?.coach_id || null;
    /* channel */
    const name = `office-${slug(team.name)}`.slice(0, 95);
    if (!T.channel || (!DRY && !liveCh.has(T.channel))) {
      const ex = chans.find((c) => c.type === 0 && c.parent_id === cat.id && c.name === name);
      const ch = ex || await dc("POST", `/guilds/${guild}/channels`, { name, type: 0, parent_id: cat.id, permission_overwrites: hidden,
        topic: `${team.name}'s Coach's Office: your AD, your recruiting phone and your analysts. Reply to a message to answer that person. Private (trial: commissioners only).` });
      T.channel = ch.id; log(`${ex ? "adopted" : "created"} #${name}`);
    }
    // keep the viewer list exact on every channel (trial: only the trial coaches)
    if (!DRY && JSON.stringify(T.viewers || []) !== JSON.stringify(viewerIds)) {
      for (const id of viewerIds) await dc("PUT", `/channels/${T.channel}/permissions/${id}`, { type: 1, allow: String(VIEW | SEND | EMBED | ATTACH | HIST | REACT), deny: "0" }).catch((e) => log("perm", e.message));
      for (const id of (T.viewers || []).filter((x) => !viewerIds.includes(x))) await dc("DELETE", `/channels/${T.channel}/permissions/${id}`).catch(() => {});
      T.viewers = viewerIds;
    }
    Object.assign(T, { channel_name: name, coach_id: coachId, team: team.name, team_key: tk });
    T.since ??= nowIso();
    const patient = OKEY && Date.now() - Date.parse(T.since) < 3 * 3600e3; // wait up to 3h for pictures, then go without

    /* people (created once, kept) */
    if (!T.ad) {
      const st = pick(tk + "ads", AD_STYLES);
      T.ad = { name: `${pick(tk + "adf", FIRST)} ${pick(tk + "adl", LAST)}`, style: st.id, label: st.label, voice: st.voice, look: pick(tk + "look", LOOKS), imgs: {} };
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
    const pace = played.length ? wins - (played.length * goal.wins) / 12 : 0;
    const score = Math.max(3, Math.min(98, Math.round(62 + pace * 11 + rankedWins * 5 - badLosses * 7 + (tmp ? (50 - tmp.temp) * 0.25 : 0) + (stab ? (LETTER[stab.letter] - 7) * 1.5 : 0))));
    const sec = { score, band: band(score), inputs: [
      { k: "Record vs. goal", v: `${wins}-${losses} · goal ${goal.wins} wins`, tone: pace >= 0 ? "good" : "bad" },
      { k: "Wins over ranked teams", v: String(rankedWins), tone: rankedWins ? "good" : "" },
      { k: "Losses to unranked teams", v: String(badLosses), tone: badLosses ? "bad" : "" },
      ...(tmp ? [{ k: "Fan Temperature", v: `${tmp.temp}° · ${tmp.band}`, tone: tmp.temp < 45 ? "good" : tmp.temp >= 65 ? "bad" : "" }] : []),
      ...(stab ? [{ k: "Coach Stability grade", v: `${stab.letter} · ${stab.rank}th`, tone: LETTER[stab.letter] >= 10 ? "good" : LETTER[stab.letter] <= 7 ? "bad" : "" }] : []),
      ...(prest ? [{ k: "Coach Prestige grade", v: `${prest.letter} · ${prest.rank}th`, tone: "" }] : []),
      ...(contender ? [{ k: "Championship Contender", v: `${contender.letter} · ${contender.rank}th`, tone: "" }] : []),
      ...(trad ? [{ k: "Program Tradition", v: `${trad.letter} · ${trad.rank}th`, tone: LETTER[trad.letter] <= 5 ? "bad" : "" }] : [])] };
    const adFacts = { school: team.name, coach: coachOf(tk), stage: cur.season_text, record: team.record, rank: team.rank > 0 && team.rank <= 25 ? team.rank : null, prestige_stars: team.prestige_stars,
      season_goal: goal.line, wins_needed_for_goal: Math.max(0, goal.wins - wins), job_security: `${score}/100 (${sec.band})`, last_game: lastG ? gl(lastG) : null, next_game: nextG ? gl(nextG) : null,
      fan_temperature: tmp ? `${tmp.temp}° ${tmp.band}: ${tmp.mood}` : null, grades: { coach_stability: stab, coach_prestige: prest, championship_contender: contender, program_tradition: trad },
      team_stats: (() => { const s = ts.get(tk)?.stats || {}; return { points_per_game: s.OffPointsPerGame, points_allowed_per_game: s.DefPointsPerGame, pass_yards_allowed_per_game: s.DefPassYardsPerGame, turnover_margin: s.TurnoverDiff }; })() };

    const adSay = async (key, kind, ask, why, pingIt = true) => {
      if (sent(key)) return;
      const per = Object.keys(state.sent).filter((k) => k.startsWith(`ad:${tk}:`) && k.includes(`@${cur.id}`)).length;
      if (kind !== "intro" && per >= O.max_ad_per_advance) return;
      const m = mood(score), img = AD.imgs[m] && await isLive(AD.imgs[m]) ? AD.imgs[m] : AD.imgs.neutral && await isLive(AD.imgs.neutral) ? AD.imgs.neutral : null;
      if (!img && patient) return; // wait for his portrait
      const out = await claude(SYS_AD, `AD: ${AD.name}, Director of Athletics, ${team.name}. Voice: ${AD.voice}\nMood right now: ${m}.\n\nFACTS:\n${JSON.stringify(adFacts, null, 1)}\n\nWHAT THIS MESSAGE IS: ${ask}`);
      if (!out.text) return;
      const as = { name: `${AD.name} · Athletic Director`, img };
      const msg = await post(T, as, `**"${out.headline || ""}"**\n${out.text}`);
      items.push({ id: `${key}`, team: tk, kind: "ad", sub: kind, at: nowIso(), from: { name: AD.name, role: "Director of Athletics", img, mood: m }, headline: out.headline, text: out.text, why, msg: msg?.id });
      mark(`${key}@${cur.id}`); mark(key); log(`${team.name} AD ${kind}: ${out.headline}`);
    };

    if (awake) {
      /* ---- personal site link + AD intro (once) ---- */
      if (coachId && !sent(`link:${tk}:${coachId}`)) {
        await post(T, { name: "TD", img: null }, `🔑 **Your Coach's Office on the site:** ${viewerLink(coachId)}\nThis link is yours: it opens your office with photos, full scouting reports and every text. Don't share it.\nTo answer your AD, a recruit or an analyst here, **reply** to their message.`);
        mark(`link:${tk}:${coachId}`);
      }
      await adSay(`ad:${tk}:intro:${cur.season}`, "intro", `First meeting of the season. Introduce yourself in one line, set the season goal (${goal.line}) and say what you expect, referencing where the program is (record, grades, temperature). Tell him your door is open.`,
        [`Season goal from a ${team.prestige_stars}-star program: ${goal.line}`, stab ? `Coach Stability grade ${stab.letter} (${stab.rank}th)` : null].filter(Boolean));

      /* ---- AD: after a game ---- */
      if (lastG) { const g = gl(lastG), [a, b] = side(lastG), won = a.score > b.score, upset = !won && !(b.rank_at_game > 0 && b.rank_at_game <= 25);
        await adSay(`ad:${tk}:post:${lastG.key}`, "postgame", `React to the last game (${g.result} ${g.where === "home" ? "vs" : "at"} ${g.opponent}${g.rivalry ? `, the ${g.rivalry}` : ""}). ${won ? (b.rank_at_game > 0 && b.rank_at_game <= 25 ? "A win over a ranked team: proud, but push." : "A win: acknowledge it, then mention whatever still worries you in the facts.") : upset ? "A loss to an unranked team: this hurts and the boosters will hear about it." : "A loss to a ranked team: disappointed, but measured."} Tie it to the season goal and job security.`,
          [`${g.result} ${g.where === "home" ? "vs" : "at"} ${g.opponent}`, `Record ${wins}-${losses}, goal ${goal.wins} wins`, `Job security ${score}/100 (${sec.band})`]); }
      /* ---- AD: game week stakes ---- */
      if (nextG) { const g = gl(nextG), [, op] = side(nextG), ot = teams.get(op.team_key) || {};
        const big = g.rivalry || (ot.rank > 0 && ot.rank <= 25) || (ot.losses > ot.wins && ot.wins + ot.losses >= 2);
        if (big) await adSay(`ad:${tk}:week:${nextG.key}`, "gameweek", `Game week: ${g.where === "home" ? "vs" : "at"} ${g.opponent}${g.rivalry ? ` (${g.rivalry})` : ""}. Say what this game means to you and the program: ${g.rivalry ? "a rivalry game" : ot.rank > 0 && ot.rank <= 25 ? "a ranked opponent, a chance to make a statement" : `the opponent is ${ot.record}, so this is a must-win, not a nice win`}.`,
          [`Next: ${g.where === "home" ? "vs" : "at"} ${g.opponent}`, g.rivalry ? `Rivalry: ${g.rivalry}` : ot.rank > 0 && ot.rank <= 25 ? `Opponent ranked No. ${ot.rank}` : `Opponent ${ot.record}`]); }
      /* ---- AD: grade moved / security band crossed / in demand ---- */
      if (stab && T.last_stability && T.last_stability !== stab.letter) await adSay(`ad:${tk}:stab:${stab.letter}:${cur.id}`, "grade", `His Coach Stability grade moved from ${T.last_stability} to ${stab.letter}. Recruits see this grade when they compare schools. React accordingly.`, [`Coach Stability ${T.last_stability} → ${stab.letter}`]);
      if (T.last_band && T.last_band !== sec.band) await adSay(`ad:${tk}:band:${sec.band}:${cur.id}`, "security", `His standing with you just moved from "${T.last_band}" to "${sec.band}". ${score < 35 ? "This is the 'we need to talk' message: the board is asking questions; be direct." : score >= 75 ? "You're happy: tell him so, maybe hint at an extension." : "Keep it measured, but he should feel the shift."}`, sec.inputs.map((x) => `${x.k}: ${x.v}`));
      if (score >= 85 && pace >= 2 && rankedWins >= 1 && !sent(`ad:${tk}:demand:${cur.season}`)) await adSay(`ad:${tk}:demand:${cur.season}`, "demand", "Other programs have started asking about him (he's winning well above what this program's prestige says he should). You want to lock him up before December: talk extension.", [`${wins} wins vs. a ${goal.wins}-win goal`, `${rankedWins} ranked win(s)`, `Job security ${score}`]);
      if (stab) T.last_stability = stab.letter; T.last_band = sec.band;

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
          const msg = await post(T, { name: `${who.name} · ${who.role}`, img }, `**${out.headline}**\n${out.bullets.map((b) => `• ${b}`).join("\n")}`, undefined, who === DA);
          mark(`scout:${tk}:${nextG.key}:${who.id}`);
          items.push({ id: `scout:${tk}:${nextG.key}:${who.id}`, team: tk, kind: "scout", at: nowIso(), from: { name: who.name, role: who.role, img }, headline: out.headline, bullets: out.bullets, game: nextG.key, opponent: g.opponent, why, msg: msg?.id });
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
            const msg = await post(T, { name: `${OA.name} · ${OA.role}`, img }, `**${out.headline}**\n${out.bullets.map((x) => `• ${x}`).join("\n")}`, undefined, false);
            items.push({ id: `review:${tk}:${lastG.key}`, team: tk, kind: "review", at: nowIso(), from: { name: OA.name, role: OA.role, img }, headline: out.headline, bullets: out.bullets, game: lastG.key, opponent: g.opponent, why: [`Box score: ${g.result} ${g.where === "home" ? "vs" : "at"} ${g.opponent}`], msg: msg?.id });
            log(`${team.name}: post-game review`); mark(`review:${tk}:${lastG.key}`);
          }
        } else mark(`review:${tk}:${lastG.key}`);
      }

      /* ---- recruiting phone: texts triggered by this week's recruiting data ---- */
      const tid = idOf.get(tk), infCur = influence?.cur?.period === cur.id ? influence.cur.d : null, infPrev = influence?.prev?.d || {};
      if (infCur && tid && !sent(`recruits:${tk}:${cur.id}`)) {
        const board = (recruitsRes.data || []).filter((r) => (r.top_schools || []).some((s) => s.team_id === tid));
        const delta = (r, id) => (infCur[r.prospect_key]?.[id] ?? 0) - (infPrev[r.prospect_key]?.[id] ?? infCur[r.prospect_key]?.[id] ?? 0);
        const myPos = (pos) => (rosters.players || []).filter((p) => String(at(p, "team")) === String(tk) && at(p, "pos") === pos);
        const styleRank = (arch) => { for (const g of styleRes.data || []) if ((g.archetypes || []).some((x) => String(x).endsWith(` - ${arch}`))) { const row = (g.rows || []).find((x) => String(x.team_key) === String(tk)); if (row) return { rank: row.rank, stat: g.stat }; } return null; };
        const biggest = Math.max(0, ...board.map((r) => delta(r, tid)));
        const cands = [];
        for (const r of board) {
          const top = r.top_schools || [], mine_ = top.find((s) => s.team_id === tid), lead = top[0], d = delta(r, tid);
          const rivals = top.filter((s) => s.team_id !== tid).map((s) => ({ ...s, d: delta(r, s.team_id), coach: coachOf([...idOf].find(([, v]) => v === s.team_id)?.[0]) }));
          const hot = rivals.sort((a, b) => b.d - a.d)[0];
          const wasLead = Object.entries(infPrev[r.prospect_key] || {}).sort((a, b) => b[1] - a[1])[0]?.[0] == tid;
          const facts = { recruit: `${r.first_name} ${r.last_name}`, stars: r.stars, position: r.position, archetype: r.archetype, hometown: `${r.hometown}, ${r.state}`, national_rank: r.national_rank, dealbreaker: r.dealbreaker,
            schools_in_his_top_5: top.map((s) => s.name), your_school: team.name };
          const why = [`Dealbreaker: ${r.dealbreaker}`, `Your influence ${(mine_.influence - d)} → ${mine_.influence} (${d >= 0 ? "+" : ""}${d})`];
          const base = r.stars * 10 + Math.max(0, 300 - r.national_rank) / 20;
          if (d >= 40 && d === biggest) cands.push({ r, w: base + 40, kind: "great_visit", facts, why: [...why, "Biggest jump on your board this week"], ask: "His visit / your pitch this week clearly went great (you made the biggest move with him of anyone). He's hyped about it." + (hot && hot.d >= d * 0.5 ? ` But ${hot.name} has also been on him a lot.` : "") });
          if (hot && hot.d >= d + 25 && hot.influence >= mine_.influence * 0.75) cands.push({ r, w: base + 30, kind: "rival_calling", facts: { ...facts, school_coming_on_strong: hot.name, its_coach_is_a_league_member: hot.coach || null }, why: [...why, `${hot.name} ${hot.influence - hot.d} → ${hot.influence} (+${hot.d})`], ask: `${hot.name} has been recruiting him hard this week and gained ground on you. Let it slip that they've been calling / he visited, and ask you something that makes you sell him.` });
          if (wasLead && lead.team_id !== tid) cands.push({ r, w: base + 35, kind: "slipping", facts: { ...facts, new_leader: lead.name }, why: [...why, `${lead.name} passed you for the lead`], ask: `You were his leader, now ${lead.name} is. He's drifting: polite but distant, and hints at why ${lead.name} feels right.` });
          const g = r.dealbreaker && gradeOf(tk, r.dealbreaker === "Playing Style" || r.dealbreaker === "Playing Time" || r.dealbreaker === "Pro Potential" || r.dealbreaker === "Proximity To Home" ? "" : r.dealbreaker);
          if (g && LETTER[g.letter] <= 8) cands.push({ r, w: base + 20, kind: "dealbreaker", facts: { ...facts, your_grade_in_his_dealbreaker: `${g.letter} (${g.rank}th nationally)` }, why: [...why, `${team.name} grades ${g.letter} (${g.rank}th) in ${r.dealbreaker}`], ask: `His dealbreaker is ${r.dealbreaker} and your school grades poorly there (other schools have been pointing that out). Ask about it in his own words.` });
          if (r.dealbreaker === "Playing Time") { const room = myPos(r.position).filter((p) => at(p, "ovr") >= 78 && at(p, "class") !== "SR");
            if (room.length >= 2) cands.push({ r, w: base + 25, kind: "playing_time", facts: { ...facts, players_ahead_of_him_returning: room.length }, why: [...why, `${room.length} returning ${r.position}s rated 78+ on your roster`], ask: "Playing time is his dealbreaker and your depth chart at his position is crowded with returning players. He's worried about sitting." }); }
          if (r.dealbreaker === "Playing Style") { const s = styleRank(r.archetype), prev = T.style?.[r.archetype];
            if (s && prev && s.rank - prev >= 8) cands.push({ r, w: base + 30, kind: "style_shift", facts: { ...facts, scheme_stat: s.stat }, why: [...why, `Your ${s.stat} rank fell ${prev} → ${s.rank}`], ask: `Playing style is his dealbreaker and your offense/defense stopped featuring guys like him (${s.stat}). He noticed. He's asking whether he'd fit.` }); }
        }
        T.style = Object.fromEntries(board.filter((r) => r.dealbreaker === "Playing Style").map((r) => [r.archetype, styleRank(r.archetype)?.rank]).filter(([, v]) => v));
        const texted = new Set(); let n = Object.keys(state.sent).filter((k) => k.startsWith(`rec:${tk}:`) && k.endsWith(`:${cur.id}`)).length, waiting = 0;
        for (const c of cands.sort((a, b) => b.w - a.w)) {
          if (n + waiting >= O.max_recruit_texts || texted.has(c.r.prospect_key) || sent(`rec:${tk}:${c.r.prospect_key}:${cur.id}`)) continue;
          texted.add(c.r.prospect_key); // one trigger per recruit per week: his best one
          const rk_ = c.r.prospect_key, prof = (T.recruits[rk_] ??= { name: `${c.r.first_name} ${c.r.last_name}`, pos: c.r.position, stars: c.r.stars, rank: c.r.national_rank, home: `${c.r.hometown}, ${c.r.state}`, dealbreaker: c.r.dealbreaker, img: null });
          if (!prof.img && OKEY && !prof.tried) {
            prof.tried = true;
            const file = `rec-${rk_}.jpg`, build = /OL|LT|RT|LG|RG|C$|DT/.test(c.r.position) ? "big, heavyset lineman build" : /EDG|MIKE|SAM|WILL|TE/.test(c.r.position) ? "tall, athletic, muscular build" : "lean, athletic build";
            waiting++;
            if (await image(`Photorealistic phone photo of a fictional 17-year-old American high school football player, ${build}, ${c.r.height ? `${Math.floor(c.r.height / 12)}'${c.r.height % 12}" ` : ""}from ${c.r.hometown}, ${c.r.state}, wearing a plain high school practice t-shirt, standing on his high school field after practice in evening light, friendly confident look. Casual, natural, not posed. No logos, no numbers, no readable text, not a real person.`, file, "low")) { prof.img = file; prof.made = nowIso(); }
            continue; // text him once his picture is up
          }
          if (prof.img && !(await isLive(prof.img)) && Date.now() - Date.parse(prof.made || nowIso()) < 3 * 3600e3) { waiting++; continue; }
          const out = await claude(SYS_RECRUIT, `FACTS:\n${JSON.stringify(c.facts, null, 1)}\n\nTRIGGER: ${c.ask}`);
          if (!out.text) continue;
          const name = `${prof.name} · ${"★".repeat(prof.stars)} ${prof.pos}`;
          const msg = await post(T, { name, img: prof.img }, `📱 ${out.text}`);
          items.push({ id: `rec:${tk}:${rk_}:${cur.id}`, team: tk, kind: "recruit", sub: c.kind, thread: String(rk_), at: nowIso(), from: { name: prof.name, role: `${"★".repeat(prof.stars)} ${prof.pos} · No. ${prof.rank} · ${prof.home}`, img: prof.img }, text: out.text, why: c.why, msg: msg?.id });
          n++; mark(`rec:${tk}:${rk_}:${cur.id}`); log(`${team.name}: text from ${prof.name} (${c.kind})`);
        }
        if (n >= O.max_recruit_texts || !waiting) mark(`recruits:${tk}:${cur.id}`);
      }
    } else log(`${team.name}: quiet hours (${etHour}:00 ET), holding messages`);

    profiles[tk] = { team_key: String(tk), team: team.name, nickname: team.nickname, coach: coachOf(tk), coach_id: coachId, channel: T.channel, record: team.record, rank: team.rank, stage: cur.season_text,
      ad: { name: AD.name, label: AD.label, voice: AD.voice, imgs: Object.fromEntries(Object.entries(AD.imgs).map(([k, v]) => [k, imgUrl(v)])), mood: mood(score) },
      analysts: T.analysts.map((a) => ({ id: a.id, name: a.name, role: a.role, img: a.img ? imgUrl(a.img) : null })),
      recruits: Object.fromEntries(Object.entries(T.recruits || {}).map(([k, v]) => [k, { ...v, img: v.img ? imgUrl(v.img) : null }])),
      security: sec, goal: { line: goal.line, wins: goal.wins, have: wins, losses },
      next: nextG ? gl(nextG) : null, last: lastG ? gl(lastG) : null, logo: cfg.logo_base ? `${cfg.logo_base.replace(/\/$/, "")}/logo/${encodeURIComponent(team.name)}` : null, updated: nowIso() };
  }

  // keep sent markers from growing forever
  const keys = Object.keys(state.sent); if (keys.length > 3000) for (const k of keys.sort((a, b) => state.sent[a].localeCompare(state.sent[b])).slice(0, keys.length - 3000)) delete state.sent[k];
  const viewers = Object.fromEntries(viewerIds.map((id) => [id, trial.map((t) => String(t.team_key))]));
  if (!DRY) await site("POST", "/push", { state, profiles, viewers, items: items.map((i) => ({ ...i, thread: i.thread || (i.kind === "ad" ? "ad" : "staff"), from: { ...i.from, img: i.from?.img ? imgUrl(i.from.img) : null } })) });
  log(`done: ${items.length} new message(s); ${OKEY ? 24 - photoBudget : 0} picture(s) made`);
}
main().catch((e) => { console.error("[office] failed:", e.message); process.exit(0); });
