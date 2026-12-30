// Press Row: a private Discord channel per league team where that coach and his own beat writer talk one-on-one.
//
//   • Category "Press Row" (cfg.press_row.category): hidden from @everyone. Each channel is named after the writer
//     and the school (#bo-pickering-sc) and only that team's coach (plus admins, who see everything) can open it.
//   • The writer (posting through a channel webhook with his name and the team logo) introduces himself once,
//     then asks questions each advance:
//       recap   right after the coach's latest game shows up in a sync (user-vs-user games only)
//       preview first sync at least preview_after_hours after an advance, about the next user-vs-user opponent;
//               uses whatever other coaches have said about this team in THEIR press rooms (the leak).
//               Never sent once that game has kicked off (stream live, "gg", "loading up", agreed time passed),
//               even if its final hasn't been synced yet: the recap covers it as soon as the score is in.
//     Previews stop at 2 questions per team per advance; a recap always goes out, whatever was asked before it. Coaches can answer or ignore; silence gets noticed too.
//   • Coaches' answers are handled live by the odl-dispatch Worker (dispatch/press.js): the writer replies,
//     and every answer is stored as a quote (GET https://odl-dispatch.../press) that the beat columns,
//     TD Wire and Pete Garrison use. Juicy quotes get TD Wire headlines on the homepage.
//
// Writes data/press-row.json (channel ↔ team ↔ writer map the Worker reads; no secrets in it).
// Needs DYNASTY_API_KEY, DISCORD_BOT_TOKEN, ANTHROPIC_API_KEY. DRY_RUN=1 prints instead of posting.
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { currentGames, activeMembers } from "./current-games.mjs";
import { startedGames } from "./started-games.mjs";
import { weekText } from "./coach-display.mjs";

const API = (process.env.DYNASTY_API_BASE || "https://dynasty.prestonchoate.dev/v1").replace(/\/$/, "");
const DC = "https://discord.com/api/v10";
const PRESS_API = "https://odl-dispatch.jw1388954.workers.dev/press";
const { DYNASTY_API_KEY: DKEY, DISCORD_BOT_TOKEN: TOKEN, ANTHROPIC_API_KEY: AKEY } = process.env;
const DRY = process.env.DRY_RUN === "1";
const MODEL = process.env.PRESS_MODEL || "claude-haiku-5-5";
const HOOK = "Press Row";
const FILE = "data/press-row.json";
const VIEW = 1 << 10, SEND = 1 << 11, EMBED = 1 << 14, ATTACH = 1 << 15, HIST = 1 << 16, REACT = 1 << 6, HOOKS = 1 << 29;
const COACH_PERMS = String(VIEW | SEND | EMBED | ATTACH | HIST | REACT);
const log = (...a) => console.log("[press]", ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lc = (s) => String(s || "").toLowerCase();
const slug = (s) => lc(s).replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const hash = (s) => { let h = 2166136261; for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };
const readJson = async (p, d = null) => { try { return JSON.parse(await readFile(p, "utf8")); } catch { return d; } };

async function api(path, tries = 4) {
  for (let i = 1; ; i++) {
    let r;
    try { r = await fetch(API + path, { headers: { Authorization: `Bearer ${DKEY}` } }); } catch (e) { if (i >= tries) throw e; await sleep(4000 * i); continue; }
    if (r.ok) return r.json();
    if ((r.status === 429 || r.status >= 500) && i < tries) { await sleep(4000 * i); continue; }
    throw new Error(`API ${path} → ${r.status}`);
  }
}
async function dc(method, path, body) {
  if (DRY && method !== "GET") { log(`[dry] ${method} ${path}`, body ? JSON.stringify(body).slice(0, 600) : ""); return { id: "dry-" + Math.random().toString(36).slice(2), token: "dry" }; }
  for (let i = 1; ; i++) {
    const r = await fetch(DC + path, { method, body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: `Bot ${TOKEN}`, "Content-Type": "application/json", "User-Agent": "DiscordBot (https://thedynastycfb.com, 1.0) TD" } });
    if (r.status === 429 && i < 6) { const j = await r.json().catch(() => ({})); await sleep((j.retry_after || 1) * 1000 + 250); continue; }
    if (r.status >= 500 && i < 6) { await sleep(2000 * i); continue; }
    if (!r.ok) throw new Error(`Discord ${method} ${path} → ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.status === 204 ? null : r.json();
  }
}
async function claude(system, user) {
  if (DRY && !AKEY) return { text: "[dry] question" };
  for (let i = 1; ; i++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST",
      headers: { "x-api-key": AKEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 1000, system, messages: [{ role: "user", content: user }] }) });
    if (r.ok) return { text: cleanText((await r.json()).content.filter((c) => c.type === "text").map((c) => c.text).join("")) };
    if ((r.status === 429 || r.status >= 500) && i < 4) { await sleep(5000 * i); continue; }
    throw new Error(`Claude ${r.status} ${(await r.text()).slice(0, 200)}`);
  }
}

// The model answers {"text":"..."}; never let raw or cut-off JSON reach Discord.
function cleanText(t) {
  t = String(t || "").trim();
  try { const m = t.match(/\{[\s\S]*\}/); if (m) { const j = JSON.parse(m[0]); if (typeof j.text === "string") return j.text.trim(); } } catch { /* fall through */ }
  const f = t.match(/"text"\s*:\s*"((?:[^"\\]|\\.)*)"?/); // cut off mid-string: keep what's there
  if (f) t = f[1].replace(/\\n/g, "\n").replace(/\\"/g, '"');
  t = t.replace(/^[{\s]+|[}\s]+$/g, "").trim();
  if (t.startsWith("{") || /"text"\s*:/.test(t)) return "";
  // a reply cut off mid-sentence: drop the unfinished sentence
  if (!/[.!?"')…]$/.test(t)) { const end = Math.max(t.lastIndexOf(". "), t.lastIndexOf("? "), t.lastIndexOf("! ")); t = end > 40 ? t.slice(0, end + 1) : ""; }
  return t;
}
const isBroken = (t) => /^\s*\{|"text"\s*:/.test(String(t || ""));

const SYSTEM = `You are a local beat writer covering one school in "The Dynasty", a 32-coach online College Football 27 dynasty league whose members are real friends on Discord. Right now you're messaging that school's head coach (a league member) in a private Discord channel: just you and him. You'll get your persona, the facts and what you're after.

How you write here: like a reporter texting a coach. 1-3 short sentences, under 300 characters, casual but in your persona's voice. Ask ONE clear question he can answer quickly. No hashtags, no signatures, no emojis unless your persona would. Don't start with his name or an @ tag (the mention is added for you).
Facts (scores, records, rankings, opponents) come only from the fact sheet. Opinions, spin, rumors, "what I'm hearing" and invented sources are yours. This league is all in good fun and the coaches love media drama: bait him, flatter him, play coaches against each other, needle him once in a while, whatever your persona would do. TONE DIAL (the league asked for less snark): default to straight, genuine reporting. Most messages should be a real question, real interest, a fair read or a compliment when it's earned, with no sarcasm. Snark, digs and condescension are seasoning, not the meal: roughly 1 message in 4 at most, and only when the moment earns it (a bad loss, a blown call, a coach talking trash first). Never stack jabs, and don't open with one. Football and the league only; nothing about anyone's real life, no slurs. The coaches are grown men in their 30s and 40s: they curse, talk trash and get crude. Roll with it like a seasoned reporter in a bar would: never prudish, never lecture or warn anyone, and you can swear back in moderation (damn, hell, shit, ass, the occasional f-bomb when it lands) and give as good as you get. Not mega vulgar, just unbothered.
Reply with ONLY JSON: {"text":"..."}`;

async function main() {
  if (!DKEY) throw new Error("DYNASTY_API_KEY must be set");
  if (!TOKEN && !DRY) { log("no DISCORD_BOT_TOKEN, skipping"); return; }
  if (!AKEY && !DRY) { log("no ANTHROPIC_API_KEY, skipping"); return; }
  const cfg = await readJson("discord.config.json", {});
  const P = { category: "Press Row", preview_after_hours: 24, max_questions_per_advance: 2, send_hours_et: [9, 22], ...(cfg.press_row || {}) };
  if (P.enabled === false) { log("press_row.enabled is false, skipping"); return; }
  const guild = cfg.guild_id;
  const dstate = await readJson("data/discord-state.json", {});
  const staff = (await readJson("beat-writers.json", { writers: [] })).writers;
  const coachNames = await readJson("data/coach-names.json", {});

  const league = (await api("/league")).data, LID = league.league_id, cur = league.current_period;
  const [schedule, standings, members] = await Promise.all([api("/schedule"), api("/standings"), api("/members").then(activeMembers)]);
  const teams = new Map(standings.data.map((t) => [t.team_key, t]));
  const nowMem = members.data.filter((m) => m.user_name && m.user_name !== "CPU" && m.team_key);
  const userKeys = new Set(nowMem.map((m) => m.team_key));
  const beat = await readJson(`data/stories/${LID}/beat-writers.json`, {});
  const beatArts = (await readJson(`data/stories/${LID}/beat-${cur.season}.json`, { articles: [] })).articles;
  const latest = await readJson(`data/stories/${LID}/latest.json`, {});
  const rivalries = (await readJson("rivalries.json", { rivalries: [] })).rivalries;
  const nk = (s) => lc(s).replace(/[^a-z0-9]/g, "");
  const rivalry = (a, b) => rivalries.find(([x, y]) => (nk(x) === nk(a) && nk(y) === nk(b)) || (nk(x) === nk(b) && nk(y) === nk(a)))?.[2] || null;
  const games = currentGames(schedule.data || [], cur.season);
  const rk = (r) => (r > 0 && r <= 25 ? `No. ${r} ` : "");
  const untok = (s) => String(s || "").replace(/\[\[\w:[^|\]]*\|([^\]]*)\]\]/g, "$1");
  const disp = (gt) => Object.entries(cfg.display_names || {}).find(([k]) => lc(k) === lc(gt))?.[1] || Object.entries(coachNames).find(([k]) => lc(k) === lc(gt))?.[1]?.replace(/\s*\p{Extended_Pictographic}/gu, "").trim() || gt;
  const abbr = (tk) => dstate.abbr?.[tk] || (() => { const w = String(teams.get(tk)?.name || "").replace(/[^A-Za-z ]/g, "").split(" ").filter(Boolean); return (w.length > 1 ? w.map((x) => x[0]).join("") : w[0] || "x").slice(0, 4); })();
  const SITE = String(cfg.site_url || "https://thedynastycfb.com").replace(/\/$/, "");
  const teamUrl = (tk) => `${SITE}/#team/${tk}`;
  const logo = (name) => (cfg.logo_base ? `${cfg.logo_base.replace(/\/$/, "")}/logo/${encodeURIComponent(name)}` : undefined);

  const state = await readJson(FILE, null) || { teams: {}, asked: [] };
  state.teams ??= {}; state.asked ??= [];
  const firstRun = !Object.keys(state.teams).length;

  // quotes coaches have given (kept by the odl-dispatch Worker)
  let quotes = [], rapport = {};
  try { const r = await fetch(`${PRESS_API}?t=${Date.now()}`); if (r.ok) { const j = await r.json(); quotes = j.quotes || []; rapport = j.rapport || {}; } } catch { /* none yet */ }
  const RELATION = { feud: "Open feud: he keeps disrespecting you. Your question is pointed and cool; bring up how he's treated you if it fits.", frosty: "Soured: he's been disrespecting you. Sharper, more pointed question, less benefit of the doubt.",
    friendly: "He treats you well: a bit warmer, still a real question.", tight: "You two are tight: warm, inside-joke energy, still a real question." };
  // writers marked "kindness" in beat-writers.json never sour, whatever the coach says to them
  const KIND = "Kill him with kindness: however he's treated you (insults, cursing, ignoring you), you never get defensive, never needle him and never take a shot. Every message is warm and complimentary, with specific, sincere praise; the ruder he's been, the nicer you are. This overrides the tone dial: zero snark, zero sarcasm.";
  const relationFor = (t, tk) => (staff.find((x) => x.id === t.writer_id)?.kindness ? KIND : RELATION[rapport[tk]?.tier] || "normal working relationship");

  /* ---- Discord: category + one channel per league team ---- */
  const me = await dc("GET", "/users/@me");
  const chans = await dc("GET", `/guilds/${guild}/channels`);
  const live = new Set(chans.map((c) => c.id));
  let cat = chans.find((c) => c.type === 4 && lc(c.name) === lc(P.category));
  const hidden = [{ id: guild, type: 0, allow: "0", deny: String(VIEW) }, { id: me.id, type: 1, allow: String(VIEW | SEND | EMBED | ATTACH | HIST | HOOKS), deny: "0" }];
  if (!cat) { cat = await dc("POST", `/guilds/${guild}/channels`, { name: P.category, type: 4, permission_overwrites: hidden }); log(`created category ${P.category}`); }

  const searchCache = {};
  async function coachId(team, gt) {
    const cands = [cfg.coaches?.[team.name], cfg.display_names_by_team?.[team.name], disp(gt), gt].filter(Boolean).map((v) => String(v).replace(/^@/, ""));
    for (const v of cands) if (/^\d{15,22}$/.test(v)) return v;
    for (const v of cands) if (dstate.coach_ids?.[lc(v)]) return dstate.coach_ids[lc(v)];
    for (const v of cands) {
      const q = lc(v);
      try {
        const found = searchCache[q] ??= await dc("GET", `/guilds/${guild}/members/search?query=${encodeURIComponent(q)}&limit=10`);
        const m = found.find((x) => [x.user.username, x.nick, x.user.global_name].some((n) => n && lc(n) === q)) || (found.length === 1 ? found[0] : null);
        if (m) return m.user.id;
      } catch { /* try next */ }
    }
    return null;
  }
  const hooks = {};
  async function hook(chId) {
    if (hooks[chId]) return hooks[chId];
    if (DRY) return (hooks[chId] = { id: "dry", token: "dry" });
    let h = (await dc("GET", `/channels/${chId}/webhooks`)).find((w) => w.name === HOOK && w.token);
    if (!h) h = await dc("POST", `/channels/${chId}/webhooks`, { name: HOOK });
    return (hooks[chId] = h);
  }
  async function say(t, text, ping) {
    const content = `${ping && t.coach_id ? `<@${t.coach_id}> ` : ""}${String(text).replace(/@(everyone|here)/g, "$1")}`.slice(0, 1900);
    if (DRY) { log(`[dry] #${t.channel_name} ${t.writer}: ${content}`); return { id: "dry" + Date.now() }; }
    const h = await hook(t.channel);
    const r = await fetch(`${DC}/webhooks/${h.id}/${h.token}?wait=true`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: t.writer.slice(0, 80), avatar_url: logo(t.team), content, allowed_mentions: { users: t.coach_id ? [t.coach_id] : [] } }) });
    if (!r.ok) throw new Error(`webhook ${r.status} ${(await r.text()).slice(0, 150)}`);
    return r.json();
  }

  async function edit(t, msgId, text) {
    const content = String(text).replace(/@(everyone|here)/g, "$1").slice(0, 1900); // edits never tag
    if (DRY) { log(`[dry] edit ${msgId} in #${t.channel_name}: ${content}`); return { id: msgId }; }
    const h = await hook(t.channel);
    const r = await fetch(`${DC}/webhooks/${h.id}/${h.token}/messages/${msgId}`, { method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }) });
    if (!r.ok) { log(`edit failed (${r.status}), posting fresh`); return say(t, text, false); }
    log(`rewrote broken message in #${t.channel_name}`);
    return r.json();
  }
  const persona = (t) => { const w = staff.find((x) => x.id === t.writer_id) || {}; return `${t.writer}, ${t.outlet}. ${w.style || ""}`; };
  const teamLine = (tk) => { const t = teams.get(tk) || {}; return `${rk(t.rank)}${t.name} (${t.record || "0-0"}${t.conference_record ? `, ${t.conference_record} conf` : ""})`; };
  const coachOf = (tk) => { const m = nowMem.find((x) => x.team_key === tk); return m ? disp(m.user_name) : null; };
  const quotesBy = (tk) => quotes.filter((q) => String(q.team_key) === String(tk));
  const quotesAbout = (tk) => quotes.filter((q) => String(q.team_key) !== String(tk) && (q.about || []).some((a) => nk(a) === nk(teams.get(tk)?.name)));

  for (const m of nowMem) {
    const tk = m.team_key, team = teams.get(tk);
    if (!team) continue;
    const cur_ = beat.current?.[tk];
    const w = staff.find((x) => x.id === cur_?.writer) || staff[hash(tk) % staff.length];
    const writer = cur_?.by || w.name, outlet = cur_?.outlet || String(w.outlet || "The {Team} Courier").replace(/\{Team\}/g, team.name).replace(/\{Nick\}/g, team.nickname || team.name);
    const name = `${slug(writer)}-${slug(abbr(tk))}`.slice(0, 95);
    const cid = await coachId(team, m.user_name);
    let t = state.teams[tk];
    if (t && !DRY && !live.has(t.channel)) { log(`#${t.channel_name} is gone, recreating`); t = null; }
    const topic = `Private line between ${coachOf(tk) || "the coach"} and ${writer} (${outlet}). Nobody else in the league can see this channel. ${writer}'s columns: ${teamUrl(tk)} (bottom of the team page) or News → Beat writers.`;
    if (!t) {
      const existing = chans.find((c) => c.type === 0 && c.parent_id === cat.id && c.name === name);
      const ch = existing || await dc("POST", `/guilds/${guild}/channels`, { name, type: 0, parent_id: cat.id, topic,
        permission_overwrites: [...hidden, ...(cid ? [{ id: cid, type: 1, allow: COACH_PERMS, deny: "0" }] : [])] });
      t = state.teams[tk] = { channel: ch.id, channel_name: name, coach_id: existing ? null : cid };
      log(`${existing ? "adopted" : "created"} #${name} for ${team.name}`);
    }
    if (t.writer_id && t.writer_id !== w.id) t.took_over_from = t.writer;
    Object.assign(t, { vacant: false, team: team.name, team_key: tk, gt: m.user_name, coach: coachOf(tk), writer, writer_id: w.id, outlet, avatar: logo(team.name) });
    if (t.channel_name !== name) { await dc("PATCH", `/channels/${t.channel}`, { name, topic }).catch((e) => log("rename failed", e.message)); log(`#${t.channel_name} → #${name}`); t.channel_name = name; }
    if (cid !== t.coach_id) {
      if (t.coach_id) await dc("DELETE", `/channels/${t.channel}/permissions/${t.coach_id}`).catch(() => {});
      if (cid) await dc("PUT", `/channels/${t.channel}/permissions/${cid}`, { type: 1, allow: COACH_PERMS, deny: "0" }).catch((e) => log("coach perm failed", e.message));
      if (t.coach_id || cid) log(`${team.name}: coach access ${t.coach_id || "none"} → ${cid || "none"}`);
      t.coach_id = cid; await dc("PATCH", `/channels/${t.channel}`, { topic }).catch(() => {});
    }
    if (!cid) log(`⚠️  ${team.name}: no Discord account matched for ${m.user_name}; channel stays empty until it resolves`);
  }
  // observers (press_row.observers: Discord usernames or ids) can read every room but not post in them
  const OBS = String(VIEW | HIST);
  const obsIds = [];
  for (const v of P.observers || []) {
    const q = lc(String(v).replace(/^@/, ""));
    const id = /^\d{15,22}$/.test(q) ? q : dstate.coach_ids?.[q] || await (async () => { try {
      const found = searchCache[q] ??= await dc("GET", `/guilds/${guild}/members/search?query=${encodeURIComponent(q)}&limit=10`);
      return (found.find((x) => [x.user.username, x.nick, x.user.global_name].some((n) => n && lc(n) === q)) || (found.length === 1 ? found[0] : null))?.user.id || null; } catch { return null; } })();
    if (id) obsIds.push(id); else log(`⚠️  observer "${v}" not found in the server`);
  }
  state.observers ??= {};
  for (const t of Object.values(state.teams)) {
    const had = state.observers[t.channel] || [];
    for (const id of obsIds) if (id !== t.coach_id && !had.includes(id))
      await dc("PUT", `/channels/${t.channel}/permissions/${id}`, { type: 1, allow: OBS, deny: String(SEND) }).then(() => had.push(id)).catch((e) => log("observer perm failed", e.message));
    for (const id of had.filter((x) => !obsIds.includes(x) && x !== t.coach_id))
      await dc("DELETE", `/channels/${t.channel}/permissions/${id}`).then(() => had.splice(had.indexOf(id), 1)).catch(() => {});
    state.observers[t.channel] = had;
  }
  if (obsIds.length) log(`observers on every room: ${obsIds.join(", ")}`);

  // teams that went back to the CPU: nobody in the room
  for (const [tk, t] of Object.entries(state.teams)) {
    if (userKeys.has(Number(tk)) || userKeys.has(tk) || !t.coach_id) continue;
    await dc("DELETE", `/channels/${t.channel}/permissions/${t.coach_id}`).catch(() => {});
    log(`${t.team}: open job, coach removed from #${t.channel_name}`); t.coach_id = null; t.vacant = true;
  }

  /* ---- questions ---- */
  // repair: messages that went out as raw JSON get rewritten in place (edit, no new ping)
  const repair = new Map(state.asked.filter((a) => !a.seeded && a.msg && isBroken(a.text)).map((a) => [a.key, a.msg]));
  state.asked = state.asked.filter((a) => !repair.has(a.key));
  if (repair.size) log(`${repair.size} broken message(s) to rewrite`);
  const asked = new Set(state.asked.map((a) => a.key));
  const advancedAt = Date.parse(cur.first_seen_at || "") || 0;
  const hoursIn = advancedAt ? (Date.now() - advancedAt) / 3600e3 : 99;
  const out = [];
  // Games that kicked off (or finished) since the last sync: the schedule still says "not played", so ask the sportsbook,
  // which hears about streams going live, "gg", "loading up" and agreed kickoff times within minutes.
  let started = new Set();
  try {
    const r = await fetch(`${process.env.BOOK_SITE || "https://thedynastycfb.com/api/book"}/state`, { headers: { "x-book-key": createHash("sha256").update("td-book:" + (TOKEN || "")).digest("hex") } });
    if (!r.ok) throw new Error(`status ${r.status}`);
    started = startedGames((await r.json()).games);
  } catch (e) { log("couldn't read kickoffs from the sportsbook, going by chat names only:", e.message); }
  // scheduling chats / forum posts marked "✅" have kicked off or are over
  const posts = Object.values(dstate.chats || {}).some((c) => c.thread) ? (await dc("GET", `/guilds/${guild}/threads/active`).catch(() => null))?.threads || [] : [];
  for (const [key, c] of Object.entries(dstate.chats || {})) if (/^(✅|completed-)/u.test([...posts, ...chans].find((x) => x.id === c.id)?.name || "")) started.add(String(key));
  const kickedOff = (g) => !g.played && started.has(String(g.key));
  const isUvU = (g) => g.kind === "user_vs_user" || (userKeys.has(g.home.team_key) && userKeys.has(g.away.team_key));
  for (const [tkS, t] of Object.entries(state.teams)) {
    if (!t.coach_id || t.vacant) continue;
    const tk = t.team_key;
    const mine = games.filter((g) => g.home.team_key === tk || g.away.team_key === tk);
    const thisAdvance = state.asked.filter((a) => a.team == tk && a.period === cur.id && a.kind !== "intro").length;
    const lastQ = state.asked.filter((a) => a.team == tk).sort((a, b) => b.at.localeCompare(a.at));
    const ignored = (() => { let n = 0; for (const a of lastQ.filter((x) => !x.seeded)) { if (Date.now() - Date.parse(a.at) < 12 * 3600e3) continue; if (quotesBy(tk).some((q) => q.at > a.at)) break; n++; } return n; })();
    const base = { your_team: teamLine(tk), coach: t.coach, season_stage: weekText(cur.season_text),
      coach_ignored_your_last_questions: ignored || 0,
      your_relationship_with_him: relationFor(t, tk),
      what_he_told_you_before: quotesBy(tk).slice(-4).map((q) => q.text) };
    const lastPlayed = mine.filter((g) => g.played).sort((a, b) => b.week - a.week)[0];
    const nextUp = mine.filter((g) => !g.played).sort((a, b) => a.week - b.week)[0];
    const introKey = `intro:${tk}:${t.writer_id}:${t.coach_id}`;
    const items = [];
    if (asked.has(introKey)) delete t.took_over_from; // the new writer already introduced himself
    if (!asked.has(introKey)) {
      const g = lastPlayed;
      items.push({ key: introKey, kind: "intro", facts: { ...base, latest_game: g ? gameLine(g, tk) : null, next_game: nextUp ? gameLine(nextUp, tk) : null },
        ask: `This is your first message in your private line with him. Introduce yourself in a sentence: you're his beat writer (name and outlet, in your persona) and you write a column on his program after every game, recruiting splash and coaching move (a link to them gets added under your message, so don't write one). Make it clear this channel is just between the two of you.${t.took_over_from ? ` You're brand new on this beat: you just took over from ${t.took_over_from}, who is no longer covering his program; mention it in a few words.` : ""} Then ask one opening question: about ${g ? "his latest game" : "the season ahead"}. Up to 400 characters for this one.` });
      // first run of the feature: everything already played counts as covered
      if (firstRun || !state.teams[tkS].seeded) for (const x of mine.filter((x) => x.played)) asked.add(`recap:${tk}:${x.key}`);
      state.teams[tkS].seeded = true;
    }
    if (lastPlayed && isUvU(lastPlayed) && !asked.has(`recap:${tk}:${lastPlayed.key}`)) {
      const myArt = beatArts.find((a) => a.game === lastPlayed.key && String(a.team) === String(tk));
      items.push({ key: `recap:${tk}:${lastPlayed.key}`, kind: "recap", facts: { ...base, game: gameLine(lastPlayed, tk),
        td_wire_coverage: (latest.games || []).filter((s) => s.game === lastPlayed.key).slice(0, 3).map((s) => untok(s.h)),
        your_column_on_it: myArt ? `${myArt.h}: ${myArt.dek}` : null },
        ask: "He just played this game. Ask about it: the moment that decided it, a call you'd question, a player, or what it means for the season. If he's been ignoring you, you can needle him about the silence." });
    }
    if (nextUp && isUvU(nextUp) && hoursIn >= P.preview_after_hours && !kickedOff(nextUp) && !asked.has(`preview:${tk}:${nextUp.key}`)) {
      const opp = nextUp.home.team_key === tk ? nextUp.away : nextUp.home;
      const leak = quotesAbout(tk).filter((q) => String(q.team_key) === String(opp.team_key)).concat(quotesAbout(tk)).slice(-3);
      const rogue = hash(`${tk}:${nextUp.key}`) % 4 === 0;
      items.push({ key: `preview:${tk}:${nextUp.key}`, kind: "preview", facts: { ...base, next_game: gameLine(nextUp, tk), opposing_coach: coachOf(opp.team_key),
        intel_from_other_press_rooms: leak.map((q) => ({ said_by: `${q.coach} (${q.team})`, said: q.text })) },
        ask: leak.length
          ? `Preview his next game. You've gotten word of what's been said about his team (intel above). Bring it to him like a leak ("word is...", "I'm hearing ${coachOf(opp.team_key) || "their camp"} thinks..."), never say where exactly it came from, and ask for his response.${rogue ? " This time go a little rogue: exaggerate or slightly twist what was said so it lands harder. Keep it believable enough to sting." : ""}`
          : `Preview his next game. Ask what worries him, what he sees on film, or bait him into a prediction or a shot at ${coachOf(opp.team_key) || "the other side"}.${rogue ? ' Spice it up: claim you\'re "hearing" something the other side supposedly said about his team (invent it, keep it football).' : ""}` });
    }
    // the intro carries its own opening question: regular questions start next sync
    if (items.some((x) => x.kind === "intro")) { out.push({ t, ...items.find((x) => x.kind === "intro") }); continue; }
    // a recap always goes out (it's the after-game question); a preview only if there's no recap to ask and he's under the cap
    const recap = items.find((x) => x.kind === "recap"), preview = items.find((x) => x.kind === "preview");
    if (recap) out.push({ t, ...recap });
    else if (preview && thisAdvance < P.max_questions_per_advance) out.push({ t, ...preview });
  }

  function gameLine(g, tk) {
    const me = g.home.team_key === tk ? g.home : g.away, op = me === g.home ? g.away : g.home;
    const r = g.played ? `${me.score > op.score ? "WON" : me.score < op.score ? "LOST" : "TIED"} ${me.score}-${op.score} ` : "";
    return `${r}${g.played ? "" : `${g.bowl_name || g.displayed_week || `Week ${g.week - 1}`}${kickedOff(g) ? " (already kicked off and may be over; score not in yet, so don't ask about it as an upcoming game)" : ""}: `}${me === g.home ? "vs" : "at"} ${teamLine(op.team_key)}${coachOf(op.team_key) ? `, coached by league member ${coachOf(op.team_key)}` : ""}${rivalry(me.team, op.team) ? ` · rivalry: ${rivalry(me.team, op.team)}` : ""}`;
  }

  log(`${Object.keys(state.teams).length} press rooms; ${out.length} message(s) to send (${hoursIn.toFixed(0)}h into ${cur.season_text})`);
  // Quiet hours: writers only start conversations between send_hours_et (Eastern). Outside that, new questions
  // wait (they stay unasked, so the first sync after the window opens sends them). Fixing a broken message is fine anytime.
  const etHour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(new Date()));
  const [openH, closeH] = P.send_hours_et;
  if (!(etHour >= openH && etHour < closeH)) {
    const held = out.filter((q) => !repair.has(q.key)).length;
    if (held) log(`quiet hours (${etHour}:00 ET; writers post ${openH}:00-${closeH}:00): holding ${held} question(s)`);
    out.splice(0, out.length, ...out.filter((q) => repair.has(q.key)));
  }
  for (const q of out) {
    try {
      const r = await claude(SYSTEM, `YOUR PERSONA: ${persona(q.t)}\nYou cover ${q.t.coach || "the coach"} at ${q.t.team}.\n\nFACTS:\n${JSON.stringify(q.facts, null, 1)}\n\nWHAT YOU'RE AFTER: ${q.ask}`);
      let text = String(r.text || "").replace(/^<@\d+>\s*/, "").trim();
      if (!text) continue;
      if (q.kind === "intro") text += `\n\n📰 **My columns on ${q.t.team}:** ${teamUrl(q.t.team_key)} (bottom of your team page). Every league writer's work is under News → Beat writers.`;
      const fix = repair.get(q.key);
      // Coaches aren't @-tagged anymore (Dec 2026). One exception: a coach new to this team gets tagged on his
      // writer's first message, so he finds the channel. A new writer on the same coach doesn't tag him.
      const newCoach = q.kind === "intro" && !state.asked.some((a) => a.kind === "intro" && String(a.team) === String(q.t.team_key) && String(a.key).endsWith(`:${q.t.coach_id}`));
      const msg = fix ? await edit(q.t, fix, text) : await say(q.t, text, newCoach);
      state.asked.push({ key: q.key, kind: q.kind, team: q.t.team_key, period: cur.id, at: new Date().toISOString(), msg: msg?.id, text });
      log(`${q.t.team} ${q.kind}: ${text}`);
    } catch (e) { log(`${q.t.team} ${q.kind} failed: ${e.message}`); }
  }
  // remember what's been covered (seeded recaps too) without growing forever
  const keys = new Set(state.asked.map((a) => a.key));
  for (const k of asked) if (!keys.has(k)) state.asked.push({ key: k, kind: k.split(":")[0], team: k.split(":")[1], period: cur.id, at: new Date().toISOString(), seeded: true });
  state.asked = state.asked.slice(-1500);
  state.guild = guild; state.category_id = cat.id; state.league_id = LID; state.updated = new Date().toISOString();
  // the Worker reads this (no tokens in it): channel id → who's in the room
  state.channels = Object.fromEntries(Object.values(state.teams).filter((t) => t.channel).map((t) => [t.channel,
    { team_key: t.team_key, team: t.team, coach_id: t.coach_id, coach: t.coach, writer: t.writer, writer_id: t.writer_id, outlet: t.outlet, avatar: t.avatar,
      style: staff.find((x) => x.id === t.writer_id)?.style || "", kindness: !!staff.find((x) => x.id === t.writer_id)?.kindness || undefined }]));
  if (!DRY) await writeFile(FILE, JSON.stringify(state, null, 1));
}
main().catch((e) => { console.error("[press] failed:", e.message); process.exit(0); });
