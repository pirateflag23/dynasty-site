import { pressIntel, board, leagueScores, dynasty } from "./press.js";
import { weekText } from "../.github/workflows/scripts/week-text.mjs";
// TD Wire reporters in Discord: Cole Rutledge and Pete Garrison.
// Runs from the odl-dispatch cron (every 2 minutes). They:
//   • answer when someone replies to them or says their name (anywhere people talk)
//   • now and then jump into an active conversation on their own
//   • after each advance, go find league coaches in their matchup chats / #general about the week's stories
// Coaches' answers are saved (GET /quotes) and the TD Wire AI desk can quote them in next week's stories.
// Activity ramps up as the season goes on. Needs DISCORD_BOT_TOKEN, ANTHROPIC_API_KEY, KV binding GREETER,
// Message Content Intent, and Manage Webhooks for the bot (each reporter posts through a channel webhook).

const DC = "https://discord.com/api/v10";
const RAW = "https://raw.githubusercontent.com/pirateflag23/dynasty-site/main";
const SITE = "https://thedynastycfb.com";
const MODEL = "claude-sonnet-5-5";
const GUILD = "1569397791313232013";
const HOOK_NAME = "TD Wire reporters";

// Defaults; the live names, avatars and voices come from "reporters" in discord.config.json.
let REPORTERS = [
  { id: "cole", name: "Cole Rutledge", avatar: `${SITE}/reporters/cole.png`, call: /\b(cole|rutledge)\b/i,
    voice: "Opinionated hot-take guy with podcast energy. Loose and casual in Discord: short messages, lowercase is fine, dry jokes, rarely an emoji. Rides coaches for losses, bad play-calls, recruiting whiffs and excuses. Has opinions on everything and loves to be right. Mean-funny about football, never about anyone's real life." },
  { id: "pete", name: "Pete Garrison", avatar: `${SITE}/reporters/pete.png`, call: /\b(pete|garrison)\b/i,
    voice: "Warm, plugged-in national insider. Friendly and encouraging, gives people their flowers, but still asks the pointed question. Loves teasing what he's 'hearing' about recruits, coaching jobs and the portal. Casual in Discord, a little old-school, the occasional 🤝." },
];
// Feed channels the bot posts into; reporters stay out of these.
const SKIP = new Set(["welcome", "announcements", "announcement", "annoucement", "top-25", "scores", "final", "headlines", "heisman", "recruiting", "transfer-portal",
  "big-performances", "national-potw", "acc", "big-12", "big-ten", "sec", "schedule", "on-deck", "logos", "join-log", "game-streams", "rules", "potential-members"]);

const kvJ = async (env, k, d = null) => { try { return (await env.GREETER.get(k, "json")) ?? d; } catch { return d; } };
// KV writes are capped account-wide (1,000/day on the free plan) and this runs every 2 minutes: only write when the value changed.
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

async function claude(env, system, user) {
  const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 400, system, messages: [{ role: "user", content: user }] }) });
  if (!r.ok) throw new Error(`Claude ${r.status} ${(await r.text()).slice(0, 200)}`);
  const t = (await r.json()).content.filter((c) => c.type === "text").map((c) => c.text).join("");
  const m = t.match(/\{[\s\S]*\}/); if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

// League context the reporters know about: this week's TD Wire stories, running storylines, who coaches what.
async function leagueContext(env) {
  const cached = await kvJ(env, "rep:ctx2");
  if (cached && Date.now() - cached.at < 20 * 60e3) return cached;
  const get = async (u) => { try { const r = await fetch(`${u}?t=${Date.now()}`); return r.ok ? r.json() : null; } catch { return null; } };
  const cfg = (await get(`${RAW}/discord.config.json`)) || {};
  const lg = await dynasty(env, "/league").catch((e) => { console.error("league", String(e)); return null; });
  // fallback: the league the last sync ran for (never a hardcoded id: the old tester league's stories are still in the repo)
  const lid = lg?.league_id ?? lg?.data?.league_id ?? (await get(`${RAW}/data/hero.json`))?.league_id;
  const latest = await get(`${RAW}/data/stories/${lid}/latest.json`);
  const lines = await get(`${RAW}/data/stories/${lid}/storylines.json`);
  const plain = (s) => String(s || "").replace(/\[\[\w:[^|\]]*\|([^\]]*)\]\]/g, "$1");
  const stories = latest ? ["games", "recruiting", "portal"].flatMap((c) => (latest[c] || []).slice(0, 6).map((s) => ({ id: s.id, user: !!s.user, team: s.team, h: plain(s.h), d: plain(s.d) }))) : [];
  const reporters = Array.isArray(cfg.reporters) && cfg.reporters.length ? cfg.reporters.map((r) => ({ id: r.id, name: r.name, avatar: r.avatar, voice: r.discord })) : null;
  const intel = await pressIntel(env).catch(() => []);
  const ctx = { intel: intel.map((q) => `${q.coach} (${q.team}) told his beat writer: ${q.summary || q.text}`), reporters, at: Date.now(), period: latest?.period?.id || null, week: latest?.period?.season_text || "", stories, storylines: lines?.weeks?.slice(-1)[0]?.lines || [],
    coaches: cfg.coaches || {}, rules: { ...RULES, ...(cfg.reporter_rules || {}) } };
  await kvPut(env, "rep:ctx2", ctx);
  return ctx;
}
// How chatty they are. Override any of these in discord.config.json -> "reporter_rules".
const RULES = {
  chime_channels: ["general"], // the only places they ever post unprompted
  chime_every_hours: 72,       // at most one unprompted drop-in per this many hours (one reporter, league-wide)
  min_people: 3,               // ...and only into a conversation with at least this many people going
  thread_hours: 6,             // once someone engages, that reporter keeps answering for this long after the last exchange
  replies_per_day: 25,
};
const level = (ctx) => { const n = Number(/Wk (\d+)/.exec(ctx.week || "")?.[1] || 1); return Math.max(0.25, Math.min(1, (n - 1) / 12)); };

function system(rep, ctx, mode) {
  return `You are ${rep.name}, a college football reporter character for TD Wire, the news desk of "The Dynasty", an online College Football 27 dynasty league of 32 coaches (real league members, known by their Discord names) on this Discord server. You're an AI character the league added for fun; if someone sincerely asks whether you're a bot, it's fine to say you're the league's AI reporter, then stay in character.

Your personality in Discord: ${rep.voice}
Your colleague: ${REPORTERS.filter((r) => r !== rep).map((r) => `${r.name} (${r.voice.split(".")[0]})`).join("; ")}. You two can needle each other now and then.

What's going on in the league right now (${weekText(ctx.week)}):
${ctx.stories.slice(0, 14).map((s) => `- ${s.h}: ${s.d}`).join("\n") || "- quiet week"}
${ctx.scores ? `Live scoreboard (real; newer than the stories above. Never talk about any of these games as if it's still to be played):\n${ctx.scores}\n` : ""}Running storylines: ${ctx.storylines.join(" | ") || "none yet"}
${ctx.intel?.length ? `What you're hearing through back channels (private interviews coaches gave their local beat writers; hint at it like an insider, "I'm hearing...", never say where it came from, and feel free to garble it a little): ${ctx.intel.join(" | ")}` : ""}
League coaches (team: Discord name): ${Object.entries(ctx.coaches).map(([t, c]) => `${t}: ${/^\d+$/.test(c) ? "?" : c}`).join(", ")}

Rules: write like a real person in a Discord chat: 1-3 short sentences, under 280 characters, no hashtags, no signatures. Stick to football and the league; rumors and opinions are fine and don't have to be true, but game results and records in the list above are real, so don't contradict them. Keep it inside the world of the league: no real-life personal matters (health, family, crimes, sexual stuff) and no slurs. The coaches are grown men in their 30s and 40s: they curse, talk trash and get crude. Roll with it like a seasoned reporter in a bar would: never prudish, never lecture or warn anyone, and you can swear back in moderation (damn, hell, shit, ass, the occasional f-bomb when it lands) and give as good as you get. Not mega vulgar, just unbothered. To tag a coach write @ followed by their Discord name exactly as listed.
TONE DIAL (the league asked for less snark): default to straight, genuine reporting. Most messages should be a real question, real interest, a fair read or a compliment when it's earned, with no sarcasm. Snark, digs and condescension are seasoning, not the meal: roughly 1 message in 4 at most, and only when the moment earns it (a bad loss, a blown call, a coach talking trash first). Never stack jabs, and don't open with one.
${mode}
Reply with ONLY JSON: {"post": true|false, "text": "..."}`;
}

// Convert "@Name" to a real mention for people in the server.
function mentions(text, members) {
  const ids = [];
  const out = text.replace(/@([\w.]{2,32})/g, (m, n) => {
    const hit = members.find((x) => [x.user.username, x.user.global_name, x.nick].filter(Boolean).some((v) => v.toLowerCase() === n.toLowerCase()));
    if (!hit) return m; ids.push(hit.user.id); return `<@${hit.user.id}>`;
  });
  return { text: out.replace(/@(everyone|here)/g, "$1"), ids: [...new Set(ids)] };
}

async function hookFor(env, channelId) {
  const hooks = await kvJ(env, "rep:hooks", {});
  if (hooks[channelId]) return hooks[channelId];
  let h = (await dc(env, "GET", `/channels/${channelId}/webhooks`)).find((w) => w.name === HOOK_NAME && w.token);
  if (!h) h = await dc(env, "POST", `/channels/${channelId}/webhooks`, { name: HOOK_NAME });
  hooks[channelId] = { id: h.id, token: h.token };
  await kvPut(env, "rep:hooks", hooks);
  return hooks[channelId];
}

// parentId: set when channelId is a forum post (webhooks belong to the forum, the message goes to the post)
async function say(env, rep, channelId, text, members, parentId = null) {
  const { text: body, ids } = mentions(text, members);
  const h = await hookFor(env, parentId || channelId);
  const msg = { username: rep.name, avatar_url: rep.avatar, content: body.slice(0, 1900), allowed_mentions: { users: ids } };
  await fetch(`${DC}/webhooks/${h.id}/${h.token}?wait=true${parentId ? `&thread_id=${channelId}` : ""}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(msg) })
    .then(async (r) => { if (!r.ok) throw new Error(`webhook ${r.status} ${(await r.text()).slice(0, 150)}`); });
}

const PENDING_HOURS = 6, MAX_TRIES = 5; // direct messages waiting on an answer
// Which reporter a message is for, and whether it's aimed right at him (those always get an answer).
export function target(m, ourHooks) {
  const ref = m.referenced_message;
  const replied = ref?.webhook_id && ourHooks.has(ref.webhook_id) ? REPORTERS.find((r) => r.name === ref.author.username) : null;
  if (replied) return { rep: replied, direct: true };
  const rep = REPORTERS.find((r) => r.call.test(m.content));
  if (!rep) return { rep: null, direct: false };
  const n = `(?:${rep.name.split(/\s+/).map((w) => w.replace(/[^\w]/g, "")).filter(Boolean).join("|")})`;
  const full = `${n}(?:\\s+${n})?`;
  const direct = new RegExp(`@${n}\\b|^\\W*(?:(?:hey|hi|yo|ok|okay|so|well|damn|lol|no|yes|yeah|nah|thanks|thank you|sup|what'?s up)[\\s,]+)?${full}\\b(?!['’]s\\b)|[\\s,]${full}\\W*$`, "i").test(m.content.trim());
  return { rep, direct };
}

const fmt = (m) => `${m.webhook_id ? m.author.username : m.member?.nick || m.author.global_name || m.author.username}: ${m.content}`.slice(0, 400);

export async function runReporters(env, now = Date.now()) {
  if (!env.DISCORD_BOT_TOKEN || !env.ANTHROPIC_API_KEY || !env.GREETER) return { ok: false, why: "needs DISCORD_BOT_TOKEN, ANTHROPIC_API_KEY and KV" };
  if ((await kvJ(env, "rep:off")) === true) return { ok: true, off: true };
  const ctx = await leagueContext(env);
  if (ctx.reporters) REPORTERS = ctx.reporters.map((r) => ({ ...r, call: new RegExp(`\\b(${r.name.split(/\s+/).map((w) => w.replace(/[^\w]/g, "")).filter(Boolean).join("|")})\\b`, "i") }));
  const lv = level(ctx);
  const day = new Date(now).toISOString().slice(0, 10);
  const counts = await kvJ(env, `rep:day:${day}`, { spont: 0, replies: 0 });
  const hooks = await kvJ(env, "rep:hooks", {});
  const ourHooks = new Set(Object.values(hooks).map((h) => h.id));
  const allChans = await dc(env, "GET", `/guilds/${GUILD}/channels`);
  // Press Row (private beat-writer channels) belongs to the beat writers, not Cole and Pete
  const pressCats = new Set(allChans.filter((c) => c.type === 4 && /press row/i.test(c.name)).map((c) => c.id));
  const chans = allChans.filter((c) => c.type === 0 && !SKIP.has(c.name) && !pressCats.has(c.parent_id));
  const last = await kvJ(env, "rep:last", {});
  const fresh = [], convo = {}, did = [], errors = [];
  // this week's game posts live in the #game-scheduling forum
  const forum = allChans.find((c) => c.type === 15 && c.name === "game-scheduling");
  const posts = forum ? ((await dc(env, "GET", `/guilds/${GUILD}/threads/active`).catch(() => null))?.threads || []).filter((t) => t.parent_id === forum.id) : [];
  const parentOf = new Map(posts.map((t) => [t.id, t.parent_id]));
  for (const c of [...chans.slice(0, 20), ...posts.filter((t) => t.last_message_id !== last[t.id]).slice(0, 8)]) {
    if (!c.last_message_id || c.last_message_id === last[c.id]) continue;
    const after = last[c.id];
    if (!after) { last[c.id] = c.last_message_id; continue; } // first time we see this channel: start from now
    let msgs;
    try { msgs = (await dc(env, "GET", `/channels/${c.id}/messages?limit=25`)).reverse(); }
    catch (e) { errors.push(`read #${c.name}: ${String(e.message).slice(0, 120)}`); continue; } // not marked read: next run looks again
    last[c.id] = c.last_message_id;
    convo[c.id] = msgs.slice(-15);
    for (const m of msgs) if (BigInt(m.id) > BigInt(after) && !m.author.bot && !m.webhook_id && m.content && now - Date.parse(m.timestamp) < 20 * 60e3) fresh.push({ ...m, _ch: c });
  }
  await kvPut(env, "rep:last", last);
  const members = await dc(env, "GET", `/guilds/${GUILD}/members?limit=1000`).catch(() => []);
  const post = async (rep, chId, text, parent = parentOf.get(chId)) => { try { await say(env, rep, chId, text, members, parent); return true; } catch (e) { errors.push(String(e.message).slice(0, 200)); return false; } };

  const R = ctx.rules || RULES;
  const active = await kvJ(env, "rep:active", null); // {id, ch, at}: the one reporter currently in a conversation
  const inThread = (chId) => active && active.ch === chId && now - active.at < R.thread_hours * 3600e3;

  // 1) Replies: someone replied to a reporter, called one by name, or kept talking in the thread a reporter is in.
  //    Direct ones (a Discord reply to the reporter, "@Cole ...", "Hey Cole ...", "... Cole?") ALWAYS get an answer: they wait in
  //    rep:pending until one is posted, so a failed AI call or a busy run can't lose them.
  //    For anything else (name dropped mid-sentence, thread chatter) the reporter may decide it wasn't meant for him.
  const pending = (await kvJ(env, "rep:pending", [])).filter((p) => now - p.at < PENDING_HOURS * 3600e3);
  const maybe = [];
  for (const m of fresh) {
    const { rep, direct } = target(m, ourHooks);
    let who = rep;
    if (!who && inThread(m._ch.id)) {
      // still talking with the active reporter? only answer if the message plausibly is to them (recent back-and-forth)
      const lastRep = (convo[m._ch.id] || []).filter((x) => x.webhook_id && ourHooks.has(x.webhook_id)).pop();
      if (lastRep && (convo[m._ch.id] || []).filter((x) => BigInt(x.id) > BigInt(lastRep.id) && !x.webhook_id).length <= 2) who = REPORTERS.find((r) => r.id === active.id);
    }
    if (!who) continue;
    const item = { id: m.id, rep: who.id, ch: m._ch.id, chName: m._ch.name, parent: parentOf.get(m._ch.id) || null, at: Date.parse(m.timestamp), tries: 0,
      who: m.member?.nick || m.author.global_name || m.author.username, user: m.author.username, uid: m.author.id, text: m.content.slice(0, 1000),
      ref: m.referenced_message ? String(m.referenced_message.content).slice(0, 200) : null, convo: (convo[m._ch.id] || []).map(fmt).join("\n") };
    if (direct) { if (!pending.some((p) => p.id === m.id)) pending.push(item); } else maybe.push(item);
    // A coach answering a reporter = an on-the-record quote for next week's stories.
    if (Object.values(ctx.coaches).some((c) => String(c).toLowerCase() === m.author.username.toLowerCase()) && m.content.length > 12) {
      const q = await kvJ(env, "rep:quotes", []);
      q.push({ coach: item.who, handle: item.user, text: m.content.slice(0, 240), to: who.name, at: new Date(now).toISOString() });
      await kvPut(env, "rep:quotes", q.slice(-60));
    }
  }
  // Saved before answering, so a run that dies partway still gets to them next time.
  if (pending.length) await kvPut(env, "rep:pending", pending, 86400);

  const answer = async (it, direct) => {
    const rep = REPORTERS.find((r) => r.id === it.rep); if (!rep) return true;
    // Already answered (e.g. it posted but KV couldn't save that)? Never post twice.
    if (direct) {
      let ms = convo[it.ch];
      if (!ms) { try { ms = await dc(env, "GET", `/channels/${it.ch}/messages?limit=50`); } catch (e) { errors.push(`check #${it.chName}: ${String(e.message).slice(0, 120)}`); return false; } }
      if (ms.some((x) => x.webhook_id && x.author.username === rep.name && BigInt(x.id) > BigInt(it.id) && (x.content.includes(`<@${it.uid}>`) || x.content.toLowerCase().includes(`@${it.user.toLowerCase()}`)))) return true;
    }
    ctx.scores ??= leagueScores(await board(env).catch(() => null));
    const mode = `Someone just talked to you (or replied to you). Answer them directly, in character; tag them with @${it.user}. Keep it short. ` + (direct
      ? "They addressed you directly, so you always answer: post must be true. If it's a joke, a jab, off-topic or makes no sense, play along or brush it off in character."
      : "Post if they're actually engaging with you; set post to false if the message wasn't really meant for you.");
    const user = `Channel #${it.chName}, recent messages (oldest first):\n${it.convo}\n\nMessage you're answering, from ${it.who} (@${it.user})${it.ref ? ` replying to "${it.ref}"` : ""}:\n${it.text}`;
    let out = null;
    try { out = await claude(env, system(rep, ctx, mode), user); } catch (e) { errors.push(`${rep.id} AI: ${String(e.message).slice(0, 160)}`); return false; }
    if (!direct && !out?.post) return true;
    if (!out?.text) { errors.push(`${rep.id} AI: no usable answer to ${it.who}`); return false; }
    const tagged = out.text.toLowerCase().includes(`@${it.user.toLowerCase()}`) || out.text.includes(`<@${it.uid}>`);
    if (!await post(rep, it.ch, tagged ? out.text : `@${it.user} ${out.text}`, it.parent)) return false;
    counts.replies++; did.push(`${rep.id} replied in #${it.chName}`);
    await kvPut(env, "rep:active", { id: rep.id, ch: it.ch, at: now });
    return true;
  };
  // Oldest first, two a run; the rest wait for the next run (4 min).
  const before = pending.length;
  let changed = false;
  for (const it of pending.slice(0, 2)) {
    if (counts.replies >= R.replies_per_day) break;
    changed = true;
    if (await answer(it, true)) { pending.splice(pending.indexOf(it), 1); continue; }
    pending.splice(pending.indexOf(it), 1);
    if (++it.tries < MAX_TRIES) pending.push(it); // back of the line, so one bad message can't block the others
    else errors.push(`gave up on ${it.who} after ${MAX_TRIES} tries`);
  }
  if (before && changed) await kvPut(env, "rep:pending", pending, 86400);
  // Not clearly meant for him: at most one, and only when nobody asked directly
  if (!before && maybe.length && counts.replies < R.replies_per_day) await answer(maybe[maybe.length - 1], false);

  // 2) Rarely, one reporter drops into a busy #general conversation (an argument, a pile-on, a big debate).
  //    No more press rounds in the matchup chats after advances.
  if (!did.length && !(active && now - active.at < R.thread_hours * 3600e3)) {
    const lastSpont = await kvJ(env, "rep:lastspont", 0);
    const ok = new Set(R.chime_channels);
    const live = Object.entries(convo).filter(([id]) => ok.has(chans.find((c) => c.id === id)?.name))
      .map(([id, ms]) => { const humans = ms.filter((m) => !m.author.bot && !m.webhook_id && now - Date.parse(m.timestamp) < 30 * 60e3); return { id, ms, humans, people: new Set(humans.map((m) => m.author.id)).size }; })
      .filter((x) => x.people >= R.min_people && x.humans.length >= R.min_people + 2).sort((a, b) => b.humans.length - a.humans.length)[0];
    if (live && now - lastSpont > R.chime_every_hours * 3600e3) {
      const rep = REPORTERS[Math.floor(Math.random() * REPORTERS.length)];
      const ch = chans.find((c) => c.id === live.id);
      ctx.scores ??= leagueScores(await board(env).catch(() => null));
      const out = await claude(env, system(rep, ctx, "You're lurking in a busy conversation with several people. Only post if you have something genuinely funny, sharp or newsy to add (taking a side in an argument is fine); otherwise set post to false. One message, don't repeat what someone already said."),
        `Channel #${ch.name}, recent messages (oldest first):\n${live.ms.map(fmt).join("\n")}`).catch(() => null);
      // a pass still uses up the window, so they don't keep circling the same conversation
      await kvPut(env, "rep:lastspont", out?.post ? now : now - (R.chime_every_hours - 6) * 3600e3);
      if (out?.post && out.text && await post(rep, ch.id, out.text)) { counts.spont++; await kvPut(env, "rep:active", { id: rep.id, ch: ch.id, at: now }); did.push(`${rep.id} chimed in #${ch.name}`); }
    }
  }
  await kvPut(env, `rep:day:${day}`, counts, 3 * 86400);
  const res = { ok: !errors.length, level: lv, fresh: fresh.length, did, errors };
  if (did.length || errors.length) await kvPut(env, "rep:lastrun", { at: new Date(now).toISOString(), ...res });
  return res;
}

// Coaches' on-the-record answers, for the TD Wire AI desk (GET /quotes).
export async function quotes(env) { return env.GREETER ? (await kvJ(env, "rep:quotes", [])) : []; }

export async function reporterStatus(env) {
  return { anthropic_key: !!env.ANTHROPIC_API_KEY, kv: !!env.GREETER, off: (await kvJ(env, "rep:off")) === true, last_event: await kvJ(env, "rep:lastrun"),
    today: await kvJ(env, `rep:day:${new Date().toISOString().slice(0, 10)}`), waiting: (await kvJ(env, "rep:pending", [])).map((p) => ({ to: p.rep, from: p.who, tries: p.tries })), quotes: (await kvJ(env, "rep:quotes", [])).length, channels_with_hooks: Object.keys(await kvJ(env, "rep:hooks", {})).length };
}
