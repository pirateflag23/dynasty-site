// Press Row, live side: when a coach writes in his private beat-writer channel, the writer answers him
// (in persona, through the channel's "Press Row" webhook) and the answer is kept as a quote.
// Channels, intros and the per-advance questions come from the sync (.github/workflows/scripts/press-row.mjs),
// which publishes data/press-row.json: channel id → team, coach, writer.
//
// Quotes (GET /press) feed the beat columns, TD Wire (juicy ones become homepage stories) and Pete Garrison.
// Runs from the 2-minute cron. Needs DISCORD_BOT_TOKEN, ANTHROPIC_API_KEY, KV GREETER.

import { startedGames } from "../.github/workflows/scripts/started-games.mjs";
import { weekText } from "../.github/workflows/scripts/week-text.mjs";

const DC = "https://discord.com/api/v10";
const RAW = "https://raw.githubusercontent.com/pirateflag23/dynasty-site/main";
const MODEL = "claude-haiku-5-5";
const HOOK = "Press Row";
const WAIT_MS = 75e3;        // let a coach finish typing (several messages in a row) before the writer answers
const MAX_CHANNELS = 3;      // per run, keeps the Worker's subrequest budget small
const REPLIES_PER_DAY = 12;  // per channel
const API = "https://dynasty.prestonchoate.dev/v1", PROXY = "https://dynasty-proxy.jw1388954.workers.dev/v1";
const BOARD_TTL = 5 * 60e3;  // live schedule/standings cached this long
const BOARD_MAX = 2 * 3600e3; // if refreshes keep failing, a saved board older than this is never used (better no scoreboard than an old one)

// Read the Dynasty API directly when the key is set. The proxy 404s when called from this Worker (since ~Dec 14, 2026), which froze
// the writers' scoreboard at Week 5 and pointed Cole and Pete at the old tester league. The proxy is only the no-key fallback.
export async function dynasty(env, path) {
  const r = env.DYNASTY_API_KEY ? await fetch(API + path, { headers: { Authorization: `Bearer ${env.DYNASTY_API_KEY}` } }) : await fetch(PROXY + path);
  if (!r.ok) throw new Error(`dynasty ${path} -> ${r.status}`);
  return r.json();
}

const kvJ = async (env, k, d = null) => { try { return (await env.GREETER.get(k, "json")) ?? d; } catch { return d; } };
const kvPut = async (env, k, v, ttl) => {
  const s = JSON.stringify(v);
  try { if ((await env.GREETER.get(k)) === s) return; } catch { /* write anyway */ }
  return env.GREETER.put(k, s, ttl ? { expirationTtl: ttl } : undefined).catch((e) => console.error("kv put", k, String(e)));
};
async function dc(env, method, path, body) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(DC + path, { method, body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json", "User-Agent": "DiscordBot (https://thedynastycfb.com, 1.0) TD" } });
    if (r.status === 429) { const j = await r.json().catch(() => ({})); await new Promise((s) => setTimeout(s, (j.retry_after || 1) * 1000 + 100)); continue; }
    if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.status === 204 ? null : r.json();
  }
  throw new Error("rate limited");
}

export async function pressMap(env) {
  const c = await kvJ(env, "press:map");
  if (c && Date.now() - c.at < 10 * 60e3) return c;
  try {
    const r = await fetch(`${RAW}/data/press-row.json?t=${Date.now()}`);
    if (!r.ok) return c;
    const j = await r.json();
    const map = { at: Date.now(), guild: j.guild, category_id: j.category_id, channels: j.channels || {} };
    await kvPut(env, "press:map", map);
    return map;
  } catch { return c; }
}

// How the coach treats his writer, -10 (open feud) .. +10 (tight). Each answer moves it; it drifts back toward 0
// about half a point a day, so one bad night fades but a coach who keeps it up builds a real grudge.
export const TIERS = [
  [-8, "feud", "It's an open feud. He has disrespected you again and again and you are done giving him the benefit of the doubt. Pointed and cool, you remember every slight and you're not above twisting his words or reminding him of a past insult."],
  [-4, "frosty", "The relationship has soured: he keeps disrespecting you. Your questions get sharper and more pointed, less benefit of the doubt, a little needling about how he treats the press."],
  [4, "neutral", "Normal working relationship."],
  [8, "friendly", "He treats you well. You're a bit warmer and give him some benefit of the doubt, though you still ask the real questions."],
  [99, "tight", "You two are tight. He's one of your favorite coaches to cover; you'd defend him to his critics, but you'd never fake a story for him."],
];
export const tierOf = (v) => TIERS.find(([max]) => (v ?? 0) <= max) || TIERS[2];
export function rapportNow(r, now = Date.now()) {
  if (!r) return 0;
  const days = (now - Date.parse(r.at)) / 86400e3, v = r.v || 0;
  return Math.sign(v) * Math.max(0, Math.abs(v) - days * 0.5);
}

// Live results from the Dynasty API (through the proxy), so a writer knows what his coach just did
// without waiting on the sync's question cycle. Cached in KV for BOARD_TTL.
async function kickoffs(env) { // games under way or over whose final hasn't synced yet
  try {
    const key = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("td-book:" + env.DISCORD_BOT_TOKEN)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const r = await fetch("https://thedynastycfb.com/api/book/state", { headers: { "x-book-key": key } });
    return r.ok ? startedGames((await r.json()).games) : new Set();
  } catch { return new Set(); }
}
export async function board(env) {
  const c = await kvJ(env, "press:board2");
  const saved = c && Date.now() - c.at < BOARD_MAX ? c : null;
  if (c && Date.now() - c.at < BOARD_TTL) return c;
  try {
    const [lg, sch, st, live] = await Promise.all([dynasty(env, "/league"), dynasty(env, "/schedule"), dynasty(env, "/standings"), kickoffs(env)]);
    if (!sch?.data || !st?.data) throw new Error("schedule or standings came back empty");
    const cur = lg?.data?.current_period || {};
    const seasons = new Set(sch.data.map((g) => g.season).filter(Boolean));
    const games = sch.data.filter((g) => !cur.season || seasons.size < 2 || !g.season || g.season === cur.season)
      .map((g) => ({ k: g.key, w: g.week, l: g.bowl_name || g.displayed_week || `Week ${g.week - 1}`, p: !!g.played, on: !g.played && live.has(String(g.key)), u: g.kind === "user_vs_user", h: { tk: g.home?.team_key, s: g.home?.score }, a: { tk: g.away?.team_key, s: g.away?.score } }));
    const teams = Object.fromEntries((st?.data || []).map((t) => [t.team_key, { n: t.name, r: t.rank, rec: t.record, conf: t.conference_record }]));
    const b = { at: Date.now(), stage: weekText(cur.season_text), games, teams };
    await kvPut(env, "press:board2", b);
    return b;
  } catch (e) { console.error("board", String(e)); return saved; }
}
function resultsFor(b, tk) {
  if (!b?.games?.length) return null;
  const T = (k) => { const t = b.teams[k] || {}; return `${t.r > 0 && t.r <= 25 ? `No. ${t.r} ` : ""}${t.n || "?"}${t.rec ? ` (${t.rec})` : ""}`; };
  const mine = b.games.filter((g) => String(g.h.tk) === String(tk) || String(g.a.tk) === String(tk));
  const line = (g) => {
    const home = String(g.h.tk) === String(tk), me = home ? g.h : g.a, op = home ? g.a : g.h;
    if (!g.p && g.on) return `${g.l}: ${home ? "vs" : "at"} ${T(op.tk)} (ALREADY KICKED OFF and probably over; final score not in yet)`;
    if (!g.p) return `${g.l}: ${home ? "vs" : "at"} ${T(op.tk)} (not played yet)`;
    return `${g.l}: ${me.s > op.s ? "WON" : me.s < op.s ? "LOST" : "TIED"} ${me.s}-${op.s} ${home ? "vs" : "at"} ${T(op.tk)}`;
  };
  const played = mine.filter((g) => g.p).sort((x, y) => y.w - x.w), next = mine.filter((g) => !g.p).sort((x, y) => x.w - y.w)[0];
  const lastW = Math.max(-1, ...b.games.filter((g) => g.p).map((g) => g.w));
  const around = b.games.filter((g) => g.p && g.w === lastW && String(g.h.tk) !== String(tk) && String(g.a.tk) !== String(tk))
    .filter((g) => [g.h.tk, g.a.tk].some((k) => (b.teams[k]?.r || 99) <= 25)).slice(0, 6)
    .map((g) => `${T(g.a.tk)} ${g.a.s}, ${T(g.h.tk)} ${g.h.s}`);
  return `Right now it is: ${b.stage || "?"}. His team now: ${T(tk)}.
His recent results (newest first): ${played.slice(0, 4).map(line).join(" | ") || "none yet this season"}
Next up: ${next ? line(next) : "nothing scheduled"}
${around.length ? `Other ranked results from ${b.games.find((g) => g.w === lastW)?.l}: ${around.join(" | ")}` : ""}`.trim();
}

// League-wide version for Cole and Pete: user-vs-user games of the last two weeks with results.
export function leagueScores(b) {
  if (!b?.games?.length) return "";
  const n = (k) => b.teams[k]?.n || "?", uvu = b.games.filter((g) => g.u);
  const lastW = Math.max(-1, ...uvu.filter((g) => g.p).map((g) => g.w));
  const finals = uvu.filter((g) => g.p && g.w >= lastW - 1).sort((x, y) => y.w - x.w).map((g) => `${g.l}: ${n(g.a.tk)} ${g.a.s}, ${n(g.h.tk)} ${g.h.s}`);
  const on = uvu.filter((g) => g.on).map((g) => `${n(g.a.tk)} at ${n(g.h.tk)}`);
  return [finals.length ? `Finals: ${finals.join(" | ")}` : "", on.length ? `Already kicked off and probably over, score not in yet: ${on.join(" | ")}` : ""].filter(Boolean).join("\n");
}

function system(room, rapport = 0, results = null) {
  return `You are ${room.writer} of ${room.outlet}, the local beat writer covering ${room.team} in "The Dynasty", a 32-coach online College Football 27 dynasty league of real friends on Discord. You're in a private Discord channel with ${room.team}'s head coach, league member ${room.coach || "the coach"}. As far as he knows it's just the two of you.

Your persona: ${room.style}

Reply like a reporter texting a coach: 1-2 short sentences, under 260 characters, in your persona. Usually a follow-up question that digs deeper, pokes at what he said or tries to get him to say something about another coach or team. If he's clearly done ("thanks", "that's all", a one-word brush-off after a couple of exchanges), wrap up in a few words or say nothing. Stay in character; if he sincerely asks whether you're a bot, you can admit you're the league's AI beat writer. No @ tags, no hashtags, no signatures. Football and the league only; nothing about anyone's real life, no slurs. The coaches are grown men in their 30s and 40s: they curse, talk trash and get crude. Roll with it like a seasoned reporter in a bar would: never prudish, never lecture or warn anyone, and you can swear back in moderation (damn, hell, shit, ass, the occasional f-bomb when it lands) and give as good as you get. Not mega vulgar, just unbothered. The league loves media drama; you can be pushy, flattering, sly or skeptical as your persona would. TONE DIAL (the league asked for less snark): default to straight, genuine reporting. Most messages should be a real question, real interest, a fair read or a compliment when it's earned, with no sarcasm. Snark, digs and condescension are seasoning, not the meal: roughly 1 message in 4 at most, and only when the moment earns it (a bad loss, a blown call, a coach talking trash first). Never stack jabs, and don't open with one. Your persona sets your flavor, not how often you take shots.

${room.kindness ? `KILL HIM WITH KINDNESS (this overrides the tone dial and everything above about giving as good as you get): however he treats you, insults, cursing you out, mocking your work, telling you to get lost, you never get defensive, never fire back and never take a shot, not even a sly one. Every reply is warm and complimentary toward him and his program, with specific, sincere praise (a player, a call, his toughness, his recruiting), and the ruder he is, the nicer you get. Zero sarcasm or passive aggression: you genuinely mean it, which is what makes it funny. You can still ask a friendly follow-up question.` : `Your relationship with him right now: ${tierOf(rapport)[2]} Let it color your reply.`}
${results ? `
THE SCOREBOARD (live from the league's data; these results are real, so know them cold and never contradict them, and never ask about a game listed as played or already kicked off as if it's still coming up; if it kicked off and there's no score yet, ask how it went):
${results}
Results only reach the data when the league syncs, so if he says he already played a game that still shows "not played yet", believe him, roll with it and ask how it went. Don't make up a score he hasn't given you.
If your own earlier messages in this chat have a different week, opponent or record than the scoreboard, those were your mistake: own it in a few words, use the scoreboard, move on.
` : `
You can't see the scoreboard right now. Don't state or guess the week, the next opponent, records, rankings or scores (yours in earlier messages may be out of date); go by what he tells you.
`}
Also log what he said for your notes:
- quote: his best line, word for word from his messages (trim, don't rewrite). null if he said nothing quotable.
- summary: one plain sentence of what he said, max 25 words.
- about: other schools or league coaches he talked about (school names, as written or implied), [] if none.
- juicy: 0-10, how headline-worthy it is (10 = shots at another coach, guarantees, bold predictions, beef; 0 = "we just gotta execute").
- off_record: true only if he explicitly says it's off the record.
- respect: -3..3, how he treated YOU in these messages. Playful ribbing and trash talk that you can laugh at = 0 or +1; answering thoughtfully or complimenting you = +1/+2; brushing you off, mocking you, insulting your work, telling you to get lost = -1 to -3. Cursing alone is not disrespect.

Reply with ONLY JSON: {"reply":"..." or "", "quote":"..." or null, "summary":"...", "about":[...], "juicy":0, "off_record":false, "respect":0}`;
}

async function claude(env, sys, user) {
  const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 900, system: sys, messages: [{ role: "user", content: user }] }) });
  if (!r.ok) throw new Error(`Claude ${r.status} ${(await r.text()).slice(0, 200)}`);
  const t = (await r.json()).content.filter((c) => c.type === "text").map((c) => c.text).join("");
  const m = t.match(/\{[\s\S]*\}/); if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

async function hookFor(env, chId) {
  const hooks = await kvJ(env, "press:hooks", {});
  if (hooks[chId]) return hooks[chId];
  let h = (await dc(env, "GET", `/channels/${chId}/webhooks`)).find((w) => w.name === HOOK && w.token);
  if (!h) h = await dc(env, "POST", `/channels/${chId}/webhooks`, { name: HOOK });
  hooks[chId] = { id: h.id, token: h.token };
  await kvPut(env, "press:hooks", hooks);
  return hooks[chId];
}

export async function runPress(env, now = Date.now()) {
  if (!env.DISCORD_BOT_TOKEN || !env.ANTHROPIC_API_KEY || !env.GREETER) return { ok: false, why: "needs DISCORD_BOT_TOKEN, ANTHROPIC_API_KEY and KV" };
  if ((await kvJ(env, "press:off")) === true) return { ok: true, off: true };
  const map = await pressMap(env);
  if (!map?.guild || !Object.keys(map.channels || {}).length) return { ok: true, rooms: 0 };
  const allChans = await dc(env, "GET", `/guilds/${map.guild}/channels`);
  const said = await runSays(env, map, allChans).catch((e) => [`says: ${String(e.message).slice(0, 150)}`]);
  const chans = allChans.filter((c) => map.channels[c.id]);
  const last = await kvJ(env, "press:last", {});
  const day = new Date(now).toISOString().slice(0, 10);
  const counts = await kvJ(env, `press:day:${day}`, {});
  const did = [], errors = [];
  let handled = 0;
  for (const c of chans) {
    if (handled >= MAX_CHANNELS) break;
    if (!c.last_message_id || c.last_message_id === last[c.id]) continue;
    const room = map.channels[c.id];
    const msgs = (await dc(env, "GET", `/channels/${c.id}/messages?limit=20`).catch(() => [])).reverse();
    handled++;
    const after = last[c.id] || "0";
    const fromCoach = (m) => !m.author.bot && !m.webhook_id && m.content && (!room.coach_id || m.author.id === room.coach_id);
    const fresh = msgs.filter((m) => BigInt(m.id) > BigInt(after) && fromCoach(m));
    if (!fresh.length) { last[c.id] = c.last_message_id; continue; }
    // he may still be typing: come back next run
    if (now - Date.parse(fresh[fresh.length - 1].timestamp) < WAIT_MS) continue;
    if (now - Date.parse(fresh[fresh.length - 1].timestamp) > 6 * 3600e3) { last[c.id] = c.last_message_id; continue; } // stale (first look at an old channel)
    if ((counts[c.id] || 0) >= REPLIES_PER_DAY) { last[c.id] = c.last_message_id; continue; }
    const writerQ = [...msgs].filter((m) => m.webhook_id && BigInt(m.id) < BigInt(fresh[0].id)).pop();
    const convo = msgs.slice(-14).map((m) => `${m.webhook_id ? room.writer : room.coach || "Coach"}: ${String(m.content).replace(/<@\d+>\s*/g, "")}`.slice(0, 500)).join("\n");
    const said = fresh.map((m) => m.content).join("\n");
    try {
      const rap = await kvJ(env, "press:rapport", {});
      const before = rapportNow(rap[room.team_key], now);
      const results = resultsFor(await board(env).catch(() => null), room.team_key);
      const out = await claude(env, system(room, before, results), `Your conversation so far (oldest first):\n${convo}\n\nHis newest message(s), to answer now:\n${said}`);
      if (!out) { last[c.id] = c.last_message_id; errors.push(`${room.team}: unreadable model reply`); continue; }
      const delta = Math.max(-3, Math.min(3, Number(out.respect) || 0));
      if (delta) { rap[room.team_key] = { v: Math.max(-10, Math.min(10, before + delta)), at: new Date(now).toISOString(), team: room.team, coach: room.coach }; await kvPut(env, "press:rapport", rap); }
      if (out.quote || out.summary) {
        const q = (await kvJ(env, "press:quotes", [])).filter((x) => x.id !== fresh[fresh.length - 1].id);
        q.push({ id: fresh[fresh.length - 1].id, team_key: room.team_key, team: room.team, coach: room.coach, writer: room.writer,
          q: writerQ ? String(writerQ.content).replace(/<@\d+>\s*/g, "").slice(0, 300) : null, text: String(out.quote || said).slice(0, 400), summary: String(out.summary || "").slice(0, 200),
          about: Array.isArray(out.about) ? out.about.map(String).slice(0, 4) : [], juicy: Math.max(0, Math.min(10, Number(out.juicy) || 0)), off_record: !!out.off_record,
          at: new Date(now).toISOString() });
        await kvPut(env, "press:quotes", q.slice(-300));
      }
      const reply = String(out.reply || "").replace(/@(everyone|here)/g, "$1").trim();
      if (reply) {
        const h = await hookFor(env, c.id);
        const r = await fetch(`${DC}/webhooks/${h.id}/${h.token}?wait=true`, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: room.writer.slice(0, 80), avatar_url: room.avatar, content: reply.slice(0, 1900), allowed_mentions: { parse: [] } }) });
        if (!r.ok) throw new Error(`webhook ${r.status} ${(await r.text()).slice(0, 150)}`);
        counts[c.id] = (counts[c.id] || 0) + 1;
        // our own reply is now the channel's last message: skip it next run
        last[c.id] = (await r.json()).id;
      }
      else last[c.id] = c.last_message_id; // nothing to say: handled
      did.push(`${room.team}${reply ? " replied" : " noted"}`);
    } catch (e) { errors.push(String(e.message).slice(0, 200)); }
  }
  await kvPut(env, "press:last", last);
  if (did.length) await kvPut(env, `press:day:${day}`, counts, 3 * 86400);
  if (did.length || errors.length) await kvPut(env, "press:lastrun", { at: new Date(now).toISOString(), did, errors });
  return { ok: !errors.length, did, errors, said };
}

// On-demand lines: bot-says.json at the repo root, e.g.
//   { "says": [{ "id": "wash-brutal-1", "as": "Washington", "channel": "general", "text": "Absolutely brutal way to lose a football game." }] }
// "as" = a league school (its beat writer posts) or "cole" / "pete". Each id posts once; old entries can stay in the file.
async function runSays(env, map, allChans) {
  let says = [];
  try { const r = await fetch(`${RAW}/bot-says.json?t=${Date.now()}`); if (r.ok) says = (await r.json()).says || []; } catch { return []; }
  const done = await kvJ(env, "press:said", []);
  const todo = says.filter((x) => x.id && x.text && !done.includes(x.id) && !(x.after && Date.parse(x.after) > Date.now())).slice(0, 3); // "after": ISO time, holds a line until then (for spaced-out back-and-forths)
  if (!todo.length) return [];
  const cfg = await fetch(`${RAW}/discord.config.json?t=${Date.now()}`).then((r) => r.json()).catch(() => ({}));
  const out = [];
  for (const x of todo) {
    done.push(x.id); // once, even if it fails (no double posts)
    const who = String(x.as || "").toLowerCase();
    const room = Object.values(map.channels).find((r) => r.team.toLowerCase() === who);
    const rep = (cfg.reporters || []).find((r) => r.id === who || r.name.toLowerCase().includes(who));
    const name = room ? room.writer : rep?.name, avatar = room ? room.avatar : rep?.avatar;
    const ch = allChans.find((c) => c.type === 0 && c.name.toLowerCase() === String(x.channel || "general").replace(/^#/, "").toLowerCase());
    if (!name || !ch) { out.push(`${x.id}: ${!name ? `no writer for "${x.as}"` : `no #${x.channel}`}`); continue; }
    const h = await hookFor(env, ch.id);
    const r = await fetch(`${DC}/webhooks/${h.id}/${h.token}?wait=true`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: name.slice(0, 80), avatar_url: avatar, content: String(x.text).replace(/@(everyone|here)/g, "$1").slice(0, 1900), allowed_mentions: { parse: [] } }) });
    out.push(`${x.id}: ${r.ok ? `posted as ${name} in #${ch.name}` : `webhook ${r.status}`}`);
  }
  await kvPut(env, "press:said", done.slice(-200));
  if (out.length) await kvPut(env, "press:lastsay", { at: new Date().toISOString(), out });
  return out;
}

// Everything coaches have told their beat writers (for the sync: beat columns, TD Wire, press-row questions).
export async function pressQuotes(env) {
  if (!env.GREETER) return { quotes: [], rapport: {} };
  const rap = await kvJ(env, "press:rapport", {});
  const rapport = Object.fromEntries(Object.entries(rap).map(([k, r]) => { const v = Math.round(rapportNow(r) * 10) / 10; return [k, { v, tier: tierOf(v)[1], team: r.team, coach: r.coach }]; }));
  return { quotes: await kvJ(env, "press:quotes", []), rapport };
}
// Recent quotes worth gossiping about, for Pete and Cole in public channels.
export async function pressIntel(env, n = 6) {
  const q = env.GREETER ? await kvJ(env, "press:quotes", []) : [];
  return q.filter((x) => x.juicy >= 5 && Date.now() - Date.parse(x.at) < 7 * 86400e3).slice(-n);
}
export async function pressStatus(env) {
  const map = await pressMap(env);
  return { rooms: Object.keys(map?.channels || {}).length, off: (await kvJ(env, "press:off")) === true, quotes: (await kvJ(env, "press:quotes", [])).length, last_event: await kvJ(env, "press:lastrun") };
}
