// Game times in matchup chat names. Every 2 hours (its own cron, so it gets its own subrequest budget)
// TD reads this week's matchup chats; when both coaches have agreed on a time, the chat is renamed
//   oklahoma-state-at-south-carolina  ->  12-1-1pm-oklahoma-state-at-south-carolina
// and TD posts a one-line confirmation. If they later agree on a new time, it renames again.
// When a coach says "gg" or "good game" the game is over: the chat becomes ✅-oklahoma-state-at-south-carolina (no more renames)
// and TD posts a one-time highlight-clips prompt in the chat.
// Times are Eastern unless a coach names another zone (converted to ET).
// Needs DISCORD_BOT_TOKEN, ANTHROPIC_API_KEY, KV binding GREETER (bot already has Manage Channels: it made the chats).

const DC = "https://discord.com/api/v10";
const RAW = "https://raw.githubusercontent.com/pirateflag23/dynasty-site/main";
const GUILD = "1569397791313232013";
const MODEL = "claude-sonnet-5-5";
const TZ = "America/New_York";
const BUDGET = 46; // Workers allow 50 subrequests per invocation; leftovers wait for the next run

let used = 0;
async function dc(env, method, path, body) {
  for (let i = 0; i < 3; i++) {
    used++;
    const r = await fetch(DC + path, { method, body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json", "User-Agent": "DiscordBot (https://thedynastycfb.com, 1.0) TD" } });
    if (r.status === 429) { const j = await r.json().catch(() => ({})); if ((j.retry_after || 0) > 20) throw new Error(`rate limited ${j.retry_after}s`); await new Promise((s) => setTimeout(s, (j.retry_after || 1) * 1000 + 100)); continue; }
    if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.status === 204 ? null : r.json();
  }
  throw new Error("rate limited");
}
const kvJ = async (env, k, d = null) => { try { return (await env.GREETER.get(k, "json")) ?? d; } catch { return d; } };
// skip the write when nothing changed (KV free tier: 1,000 writes/day account-wide)
const kvPut = async (env, k, v) => {
  const s = JSON.stringify(v);
  try { if ((await env.GREETER.get(k)) === s) return; } catch { /* write anyway */ }
  return env.GREETER.put(k, s).catch(() => {});
};

const et = (iso) => new Date(iso).toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "numeric", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
const slug = (s) => String(s).toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
// strip a legacy week tag (old "wk1-" chats) or an earlier game-time tag to get "oklahoma-state-at-south-carolina"
const baseName = (n) => n.replace(/^(completed|✅)-?/u, "").replace(/^wk[a-z0-9]*?-(?=.*-at-)/, "").replace(/^\d{1,2}-\d{1,2}-\d{1,4}(am|pm)-/, "");
const CLIPS_MSG = "🎬 Have a cool highlight from this game? Post it here (embed the link if possible): https://thedynastycfb.com/clips/";
const GG = /(^|[^a-z])(ggs?|good\s+games?)([^a-z]|$)/i;
function timeTag(date, time) { // "2026-12-01", "13:00" -> "12-1-1pm"
  const [, mo, d] = date.split("-").map(Number); let [h, m] = time.split(":").map(Number);
  const ap = h >= 12 ? "pm" : "am"; h = h % 12 || 12;
  return `${mo}-${d}-${h}${m ? String(m).padStart(2, "0") : ""}${ap}`;
}
// "2026-12-01", "13:00" (Eastern) -> epoch ms
function etToMs(date, time) {
  const [y, mo, d] = date.split("-").map(Number), [h, m] = time.split(":").map(Number), want = Date.UTC(y, mo - 1, d, h, m);
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
  let t = want;
  for (let i = 0; i < 2; i++) {
    const p = fmt.formatToParts(new Date(t)), g = (k) => +p.find((x) => x.type === k).value;
    t += want - Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"));
  }
  return t;
}
// TD Sportsbook: betting on a game locks at its agreed kickoff, or right away once a coach says "gg"
async function bookLock(env, game, body) {
  if (!game) return;
  used++;
  const key = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("td-book:" + env.DISCORD_BOT_TOKEN)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  await fetch("https://thedynastycfb.com/api/book/lock", { method: "POST", headers: { "x-book-key": key, "content-type": "application/json" },
    body: JSON.stringify({ game: String(game), ...body }) }).catch(() => {});
}
function pretty(date, time) {
  const d = new Date(`${date}T12:00:00Z`);
  const wd = d.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
  let [h, m] = time.split(":").map(Number); const ap = h >= 12 ? "PM" : "AM"; h = h % 12 || 12;
  return `${wd} ${+date.slice(5, 7)}/${+date.slice(8, 10)} · ${h}:${String(m).padStart(2, "0")} ${ap} ET`;
}

const SYSTEM = `You read Discord scheduling chats for an online college football video game league. In each chat two league coaches arrange when to play their game.
For each chat decide whether BOTH coaches have agreed on a specific start date and time. One coach proposing a time is not agreement; the other must accept it ("bet", "works", "see you then", a thumbs-up reply, proposing the same time, etc.). If they later moved the game, use the latest time both agreed to. "Tonight", "tomorrow", weekdays etc. are relative to when the message was sent (timestamps are US Eastern). Times are Eastern unless a coach names another zone; convert those to Eastern. If no zone is given, assume Eastern. If the agreed time is vague ("tomorrow night", "after work") it is not agreed.
Reply with ONLY JSON: {"chats":[{"id":"<chat id>","agreed":true|false,"date":"YYYY-MM-DD","time":"HH:MM" (24h Eastern),"why":"<short reason>"}]}`;

async function claude(env, user) {
  used++;
  const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 1500, system: SYSTEM, messages: [{ role: "user", content: user }] }) });
  if (!r.ok) throw new Error(`Claude ${r.status} ${(await r.text()).slice(0, 200)}`);
  const t = (await r.json()).content.filter((c) => c.type === "text").map((c) => c.text).join("");
  const m = t.match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : { chats: [] };
}

export async function runGameTimes(env, now = Date.now(), { dry = false } = {}) {
  used = 0;
  if (!env.DISCORD_BOT_TOKEN || !env.ANTHROPIC_API_KEY || !env.GREETER) return { ok: false, why: "needs DISCORD_BOT_TOKEN, ANTHROPIC_API_KEY and KV" };
  used++;
  const state = await fetch(`${RAW}/data/discord-state.json`, { cf: { cacheTtl: 60 } }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const live = new Map((await dc(env, "GET", `/guilds/${GUILD}/channels`)).map((c) => [c.id, c]));
  // Only chats that still exist count: stale entries (e.g. left over from an old dynasty) must not decide the week.
  const tracked = Object.entries(state?.chats || {}).map(([game, c]) => ({ ...c, game })).filter((c) => !c.gone && live.has(c.id));
  if (!tracked.length) return { ok: true, chats: 0 };
  const wk = Math.max(...tracked.map((c) => c.week));
  const mine = tracked.filter((c) => c.week === wk);
  const seen = await kvJ(env, "gt:seen", {}); // channel id -> last message id already read
  const set = await kvJ(env, "gt:set", {}); // channel id -> {date, time}
  // only chats with new messages since the last read
  const todo = mine.map((c) => ({ ...c, ch: live.get(c.id) })).filter((c) => c.ch && c.ch.last_message_id && c.ch.last_message_id !== seen[c.id]);
  const sheets = [], did = [], errors = [];
  for (const c of todo) {
    if (used > BUDGET - 8) break;
    const msgs = (await dc(env, "GET", `/channels/${c.id}/messages?limit=100`).catch(() => [])).reverse()
      .filter((m) => m.content && (!m.author.bot || m.webhook_id));
    const coaches = new Set(c.coaches || []);
    c.seenTo = c.ch.last_message_id;
    const human = msgs.filter((m) => !m.author.bot && !m.webhook_id);
    // nothing new from a person since the last read (e.g. only TD's own confirmation): skip
    const fresh = human.filter((m) => !seen[c.id] || BigInt(m.id) > BigInt(seen[c.id]));
    if (!fresh.length) { seen[c.id] = c.seenTo; continue; }
    // "gg" / "good game" from one of the two coaches (anyone, if the chat has no coach on file) = game over
    if (set[c.id]?.done || /^(completed-|✅)/u.test(c.ch.name)) { seen[c.id] = c.seenTo; continue; }
    if (human.some((m) => GG.test(m.content) && (!coaches.size || coaches.has(m.author.id)))) {
      const name = `✅-${baseName(c.ch.name)}`.slice(0, 95);
      if (dry) { did.push({ from: c.ch.name, to: name, why: "gg" }); continue; }
      try { await dc(env, "PATCH", `/channels/${c.id}`, { name }); set[c.id] = { ...(set[c.id] || {}), done: true }; seen[c.id] = c.seenTo; did.push(`#${c.ch.name} -> #${name}`); await bookLock(env, c.game, { gg: true }); }
      catch (e) { errors.push(String(e.message).slice(0, 200)); }
      // game's over: ask for highlights (once per chat)
      if (set[c.id]?.done && !set[c.id].clips) {
        try { await dc(env, "POST", `/channels/${c.id}/messages`, { content: CLIPS_MSG, allowed_mentions: { parse: [] } }); set[c.id].clips = true; }
        catch (e) { errors.push(String(e.message).slice(0, 200)); }
      }
      continue;
    }
    const lines = human.map((m) => `[${et(m.timestamp)}] ${m.member?.nick || m.author.global_name || m.author.username}${coaches.has(m.author.id) ? " (coach)" : ""}: ${m.content.replace(/\s+/g, " ").slice(0, 300)}`);
    sheets.push({ c, text: `Chat ${c.id} (#${c.ch.name}; ${c.ch.topic || ""})\n${lines.slice(-60).join("\n")}` });
  }
  let answers = [];
  if (sheets.length) {
    try { answers = (await claude(env, `Now: ${et(new Date(now).toISOString())} ET.\n\n${sheets.map((s) => s.text).join("\n\n---\n\n")}`)).chats || []; }
    catch (e) { return { ok: false, errors: [String(e.message)] }; } // leave "seen" alone so it retries next run
  }
  for (const s of sheets) {
    const c = s.c, a = answers.find((x) => String(x.id) === c.id);
    if (used > BUDGET - 2) break; // finish next run
    seen[c.id] = c.seenTo;
    if (!a?.agreed || !/^\d{4}-\d{2}-\d{2}$/.test(a.date || "") || !/^\d{1,2}:\d{2}$/.test(a.time || "")) continue;
    const prev = set[c.id];
    if (prev && prev.date === a.date && prev.time === a.time) continue;
    const name = `${timeTag(a.date, a.time)}-${baseName(c.ch.name)}`.slice(0, 95);
    if (dry) { did.push({ from: c.ch.name, to: name, why: a.why }); continue; }
    try {
      if (name !== c.ch.name) await dc(env, "PATCH", `/channels/${c.id}`, { name });
      await dc(env, "POST", `/channels/${c.id}/messages`, { content: `📅 Game time ${prev ? "updated" : "set"}: **${pretty(a.date, a.time)}**. Wrong time? Just say the right one here and TD will fix it on its next check.`, allowed_mentions: { parse: [] } });
      set[c.id] = { date: a.date, time: a.time };
      did.push(`#${c.ch.name} -> #${name}`);
      await bookLock(env, c.game, { at: etToMs(a.date, a.time) });
    } catch (e) { errors.push(String(e.message).slice(0, 200)); }
  }
  if (!dry) {
    // forget chats that no longer exist
    for (const k of Object.keys(seen)) if (!live.has(k)) delete seen[k];
    for (const k of Object.keys(set)) if (!live.has(k)) delete set[k];
    await kvPut(env, "gt:seen", seen); await kvPut(env, "gt:set", set);
    if (did.length || errors.length) await kvPut(env, "gt:last", { at: new Date(now).toISOString(), checked: sheets.length, did, errors });
  }
  return { ok: !errors.length, week: wk, chats: mine.length, checked: sheets.length, did, errors, subrequests: used };
}
