// "If the season ended today" CFP bracket, posted by Pete Garrison (TD Wire) with a graphic.
// Started by .github/workflows/cfp-bracket.yml. DRY_RUN saves the graphic + caption to graphics-preview/ instead of posting.
//
// Field: the game's own bracket whenever the synced schedule has its four CFP First Round games (same as the site's card).
// Before the game has a bracket, it's projected (league rule, Dec 2026): 12 teams, straight seeding by the current poll.
//   - The four league conference leaders (ACC, Big 12, Big Ten, SEC) get in as "champions".
//   - Seven more at-large spots go to the next highest league (user) teams: no CPU at-large teams.
//   - The 12th team is the best Group of Six conference leader (the only CPU team), always seeded No. 12.
// "Leader" = best conference record, then overall record, then poll rank. Unranked teams order by win %, then fewer losses.
import { activeMembers } from "./current-games.mjs";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { renderBracket } from "./graphics/bracket.mjs";
import { siteTeamColors } from "./graphics/common.mjs";
import { weekText } from "./coach-display.mjs";

const API = (process.env.DYNASTY_API_BASE || "https://dynasty.prestonchoate.dev/v1").replace(/\/$/, "");
const KEY = process.env.DYNASTY_API_KEY, TOKEN = process.env.DISCORD_BOT_TOKEN, AKEY = process.env.ANTHROPIC_API_KEY;
const DRY = !!process.env.DRY_RUN;
const DC = "https://discord.com/api/v10";
const log = (...a) => console.log("[cfp-bracket]", ...a);
const readJson = async (p, d = null) => { try { return JSON.parse(await readFile(p, "utf8")); } catch { return d; } };
async function api(path) {
  for (let i = 1; ; i++) {
    const r = await fetch(API + path, { headers: { Authorization: `Bearer ${KEY}` } }).catch(() => null);
    if (r?.ok) return r.json();
    if (i >= 4) throw new Error(`API ${path} → ${r?.status}`);
    await new Promise((s) => setTimeout(s, 4000 * i));
  }
}

const cfg = await readJson("discord.config.json", {});
const [league, standings, schedule, members] = await Promise.all([api("/league"), api("/standings"), api("/schedule"), api("/members").then(activeMembers)]);
const cur = league.data.current_period;
const P4 = new Set(Object.keys(cfg.conferences || { ACC: 1, "Big 12": 1, "Big Ten": 1, SEC: 1 }));
const confOf = (t) => String(t.conference || "").replace(/\s*\((East|West|North|South)\)\s*$/i, ""); // Sun Belt (East) → Sun Belt
const isIndep = (c) => /independent/i.test(c);
const userKeys = new Set(members.data.map((m) => m.team_key));
const teams = standings.data.map((t) => ({ ...t, user: userKeys.has(t.team_key) || !!t.user_controlled, conf: confOf(t) }));
const rec = (s) => { const [w = 0, l = 0] = String(s || "0-0").split("-").map(Number); return { w, l, p: w + l ? w / (w + l) : 0 }; };
const ranked = (t) => t.rank > 0 && t.rank <= 25;
// poll order: ranked teams by rank, then everyone else by win %, fewer losses, more wins
const pollCmp = (a, b) => (ranked(b) - ranked(a)) || (ranked(a) && ranked(b) ? a.rank - b.rank : 0)
  || (rec(b.record).p - rec(a.record).p) || (rec(a.record).l - rec(b.record).l) || (rec(b.record).w - rec(a.record).w);
const leaderCmp = (a, b) => (rec(b.conference_record).p - rec(a.conference_record).p) || (rec(a.conference_record).l - rec(b.conference_record).l) || pollCmp(a, b);
const leader = (conf) => teams.filter((t) => t.conf === conf).sort(leaderCmp)[0];

const champs = [...P4].map(leader).filter(Boolean);
const g6Confs = [...new Set(teams.map((t) => t.conf))].filter((c) => c && !P4.has(c) && !isIndep(c));
const g6 = g6Confs.map(leader).filter((t) => t && !t.user).sort(pollCmp)[0];
const atLarge = teams.filter((t) => t.user && !champs.includes(t)).sort(pollCmp).slice(0, 11 - champs.length);
const eleven = [...champs, ...atLarge].sort(pollCmp);
// the in-game bracket: eight teams in the First Round games + the four highest-ranked teams outside them (byes)
const byRank = (a, b) => (a.rank || 999) - (b.rank || 999);
function gameField() {
  const fr = (schedule.data || []).filter((g) => /^CFP First Round/i.test(g.bowl_name || ""));
  const inFr = new Set(fr.flatMap((g) => [g.home?.team_key, g.away?.team_key]));
  if (fr.length !== 4 || inFr.size !== 8 || fr.some((g) => g.played)) return null;
  const f = [...teams.filter((t) => t.rank > 0 && !inFr.has(t.team_key)).sort(byRank).slice(0, 4), ...teams.filter((t) => inFr.has(t.team_key)).sort(byRank)];
  const seedOf = (k) => f.findIndex((t) => t.team_key === k) + 1;
  return f.length === 12 && fr.every((g) => seedOf(g.home.team_key) + seedOf(g.away.team_key) === 17) ? f : null;
}
const inGame = gameField();
const field = inGame || [...eleven, g6].filter(Boolean);
const firstOut = teams.filter((t) => t.user && !field.includes(t)).sort(inGame ? byRank : pollCmp).slice(0, 4);
const note = await readJson("data/cfp-bracket.json", {});
const bowls = (inGame && note.league_id === league.data.league_id && note.period === cur.id && note.bowls) || {};

const coachNames = Object.fromEntries(Object.entries(await readJson("data/coach-names.json", {})).map(([g, n]) => [g.toLowerCase(), n]));
const coachOf = (k) => { const gt = members.data.find((m) => m.team_key === k)?.user_name; return gt ? coachNames[gt.toLowerCase()] || gt : ""; };
let logos = {};
if (cfg.logo_base) try { const r = await fetch(`${cfg.logo_base.replace(/\/$/, "")}/logos`); if (r.ok) logos = await r.json(); } catch { /* badges fall back to initials */ }
const logoFor = (n) => (logos[n] != null && cfg.logo_base ? `${cfg.logo_base.replace(/\/$/, "")}/logo/${encodeURIComponent(n)}?v=${logos[n]}` : "");

const seeds = field.map((t, i) => ({ seed: i + 1, name: t.name, record: t.record, rank: ranked(t) ? t.rank : null, conference: t.conference, user: t.user,
  coach: t.user ? coachOf(t.team_key) : "", logo: logoFor(t.name), champ: champs.includes(t) || (inGame ? !t.user : t === g6), key: t.team_key }));
const wk = weekText(cur.season_text).replace(/^\d{4}\s*/, "").replace(/\bWk\b/, "Week"); // in-game week, same as the site
log(`${cur.season_text} (${inGame ? "in-game bracket" : "projected"}): ${seeds.map((s) => `${s.seed}. ${s.name}${s.champ ? "*" : ""}`).join(", ")} | first out: ${firstOut.map((t) => t.name).join(", ")}`);

const png = await renderBracket({ label: wk, sub: `${cur.season} season`, seeds, bowls, champLabel: inGame ? "AQ" : "CHAMP",
  note: `${inGame ? "In-game bracket · top 4 get byes · AQ = automatic qualifier" : "Straight seeding by the poll · top 4 get byes · CHAMP = conference leader"}${firstOut.length ? ` · First ${inGame ? "league teams " : ""}out: ${firstOut.map((t) => t.name).join(", ")}` : ""}`,
  siteLogo: cfg.site_url ? `${cfg.site_url.replace(/\/$/, "")}/logo.png` : "", colors: await siteTeamColors("site/public/index.html") });

// Pete's caption
const rep = (cfg.reporters || []).find((r) => r.id === "pete") || { name: "Pete Garrison" };
const facts = { week: `${cur.season} ${wk}`, seeds: seeds.map((s) => ({ seed: s.seed, team: s.name, record: s.record, rank: s.rank, coach: s.coach || null, conference_leader: s.champ, bye: s.seed <= 4 })),
  first_round: [[5, 12], [6, 11], [7, 10], [8, 9]].map(([a, b]) => `No. ${a} ${seeds[a - 1]?.name} hosts No. ${b} ${seeds[b - 1]?.name}`), first_four_out: firstOut.map((t) => `${t.name} (${t.record})`) };
let caption = process.env.CAPTION?.trim() || null; // exact wording from the workflow input skips the AI caption
if (!caption && !AKEY) log("caption: no ANTHROPIC_API_KEY");
if (!caption && AKEY) try {
  const r = await fetch(`${process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com"}/v1/messages`, { method: "POST",
    headers: { "x-api-key": AKEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: process.env.WRITER_MODEL || "claude-sonnet-5-5", max_tokens: 4000,
      system: `You are ${rep.name}, a college football national insider posting in a video-game dynasty league's Discord. Voice: ${rep.discord || "warm, measured, plugged-in"}. You're dropping an "if the season ended today" College Football Playoff bracket (the graphic is attached). Write one short Discord message, under 550 characters: a one-line lead, then 2-3 quick notes (the byes, the best first-round matchup, who's sweating on the outside). Call coaches by the name given. Use only the facts given; never mention ratings. No hashtags, no @mentions.`,
      messages: [{ role: "user", content: JSON.stringify(facts) }] }) });
  if (r.ok) { const j = await r.json(); caption = (j.content?.map((c) => c.text || "").join("") || "").trim() || null; if (!caption) log(`caption: empty reply ${JSON.stringify(j).slice(0, 300)}`); }
  else log(`caption: Claude ${r.status} ${(await r.text()).slice(0, 200)}`);
} catch (e) { log(`caption fell back to template: ${e.message}`); }
caption ||= `🏈 If the season ended today, here's your 12-team field. Byes: ${seeds.slice(0, 4).map((s) => s.name).join(", ")}.${firstOut.length ? ` First out: ${firstOut.map((t) => t.name).join(", ")}.` : ""}`;
caption = caption.replace(/@(everyone|here)/g, "$1");

if (DRY || !TOKEN) {
  await mkdir("graphics-preview", { recursive: true });
  await writeFile("graphics-preview/cfp-bracket.png", png);
  await writeFile("graphics-preview/cfp-bracket.txt", `${rep.name}:\n${caption}\n`);
  log("[dry]", caption);
  process.exit(0);
}

const chName = process.env.CHANNEL || cfg.channels?.cfp || cfg.channels?.headlines || "general";
const dc = async (method, path, body) => {
  const r = await fetch(DC + path, { method, body: body ? JSON.stringify(body) : undefined, headers: { Authorization: `Bot ${TOKEN}`, "Content-Type": "application/json", "User-Agent": "DiscordBot (https://thedynastycfb.com, 1.0) TD" } });
  if (!r.ok) throw new Error(`Discord ${method} ${path} → ${r.status} ${await r.text()}`);
  return r.status === 204 ? null : r.json();
};
const ch = (await dc("GET", `/guilds/${cfg.guild_id}/channels`)).find((c) => c.type === 0 && c.name.toLowerCase() === chName.toLowerCase());
if (!ch) throw new Error(`#${chName} not found`);
const h = (await dc("GET", `/channels/${ch.id}/webhooks`)).find((w) => w.name === "TD Wire reporters" && w.token) || await dc("POST", `/channels/${ch.id}/webhooks`, { name: "TD Wire reporters" });
const form = new FormData();
form.append("payload_json", JSON.stringify({ username: rep.name, avatar_url: rep.avatar, content: caption.slice(0, 1900), allowed_mentions: { parse: [] },
  embeds: [{ color: 0xcc0000, url: `${cfg.site_url}/#standings`, image: { url: "attachment://cfp-bracket.png" } }], attachments: [{ id: 0, filename: "cfp-bracket.png" }] }));
form.append("files[0]", new Blob([png], { type: "image/png" }), "cfp-bracket.png");
const r = await fetch(`${DC}/webhooks/${h.id}/${h.token}?wait=true`, { method: "POST", body: form });
if (!r.ok) throw new Error(`webhook ${r.status} ${(await r.text()).slice(0, 200)}`);
log(`posted as ${rep.name} in #${chName}`);
