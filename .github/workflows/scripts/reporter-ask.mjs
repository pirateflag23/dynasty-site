// On-demand TD Wire reporter question: a reporter (Cole or Pete) finds a recent message in a channel
// and asks its author a follow-up, in character, through the same "TD Wire reporters" webhook the
// odl-dispatch cron uses. If the coach replies to it, the cron picks it up like any other reporter
// thread (answers back and saves the on-the-record quote for TD Wire stories).
//
// Env: DISCORD_BOT_TOKEN, ANTHROPIC_API_KEY, REPORTER (cole|pete), CHANNEL (name), MATCH (text in the
// message to answer), ASK (what the reporter should go after), DRY (optional: print, don't post).

import { readFile } from "node:fs/promises";

const DC = "https://discord.com/api/v10";
const HOOK_NAME = "TD Wire reporters";
const MODEL = "claude-sonnet-5-5";
const { DISCORD_BOT_TOKEN: TOKEN, ANTHROPIC_API_KEY: AKEY } = process.env;
const REPORTER = (process.env.REPORTER || "pete").toLowerCase();
const CHANNEL = (process.env.CHANNEL || "general").replace(/^#/, "").toLowerCase();
const MATCH = (process.env.MATCH || "").toLowerCase().trim();
const ASK = process.env.ASK || "Ask a pointed follow-up and try to get them on the record.";
if (!TOKEN || !AKEY) { console.error("needs DISCORD_BOT_TOKEN and ANTHROPIC_API_KEY"); process.exit(1); }

async function dc(method, path, body) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(DC + path, { method, body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: `Bot ${TOKEN}`, "Content-Type": "application/json", "User-Agent": "DiscordBot (https://thedynastycfb.com, 1.0) TD" } });
    if (r.status === 429) { const j = await r.json().catch(() => ({})); await new Promise((s) => setTimeout(s, (j.retry_after || 1) * 1000 + 100)); continue; }
    if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.status === 204 ? null : r.json();
  }
  throw new Error("rate limited");
}

const cfg = JSON.parse(await readFile("discord.config.json", "utf8"));
const rep = (cfg.reporters || []).find((r) => r.id === REPORTER || r.name.toLowerCase().includes(REPORTER));
if (!rep) { console.error(`no reporter "${REPORTER}" in discord.config.json`); process.exit(1); }
const other = (cfg.reporters || []).filter((r) => r !== rep);

const ch = (await dc("GET", `/guilds/${cfg.guild_id}/channels`)).find((c) => c.type === 0 && c.name.toLowerCase() === CHANNEL);
if (!ch) { console.error(`no #${CHANNEL}`); process.exit(1); }
const msgs = (await dc("GET", `/channels/${ch.id}/messages?limit=50`)).reverse(); // oldest first
const human = (m) => !m.author.bot && !m.webhook_id && m.content;
const target = [...msgs].reverse().find((m) => human(m) && (!MATCH || m.content.toLowerCase().includes(MATCH)));
if (!target) { console.error(`no recent message in #${CHANNEL}${MATCH ? ` containing "${MATCH}"` : ""}`); process.exit(1); }
const name = (m) => (m.webhook_id ? m.author.username : m.member?.nick || m.author.global_name || m.author.username);
const who = name(target);
const recent = msgs.slice(-15).map((m) => `${name(m)}: ${m.content}`.slice(0, 400)).join("\n");
const coaches = Object.entries(cfg.display_names_by_team || {}).map(([t, c]) => `${t}: ${c}`).join(", ");

const system = `You are ${rep.name}, a college football reporter character for TD Wire, the news desk of "The Dynasty", an online College Football 27 dynasty league of 32 coaches (real league members, known by their Discord names) on this Discord server. You're an AI character the league added for fun.

Your personality in Discord: ${rep.discord}
Your colleague: ${other.map((r) => `${r.name} (${String(r.discord).split(".")[0]})`).join("; ")}.
League coaches (team: Discord name): ${coaches}

Rules: write like a real person in a Discord chat: 1-3 short sentences, under 280 characters, no hashtags, no signatures. Stick to football and the league. Don't invent game results or stats beyond what's in the chat. No real-life personal matters and no slurs. The coaches are grown men in their 30s and 40s: they curse, talk trash and get crude. Roll with it like a seasoned reporter in a bar would: never prudish, never lecture or warn anyone, and you can swear back in moderation (damn, hell, shit, ass, the occasional f-bomb when it lands) and give as good as you get. Not mega vulgar, just unbothered. Don't include any @ tag; the mention is added for you.
Reply with ONLY JSON: {"text": "..."}`;
const user = `Channel #${ch.name}, recent messages (oldest first):\n${recent}\n\nYou're going straight at this message from ${who}:\n"${target.content}"\n\nYour assignment: ${ASK}`;

const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST",
  headers: { "x-api-key": AKEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
  body: JSON.stringify({ model: MODEL, max_tokens: 300, system, messages: [{ role: "user", content: user }] }) });
if (!r.ok) { console.error(`Claude ${r.status} ${(await r.text()).slice(0, 300)}`); process.exit(1); }
const raw = (await r.json()).content.filter((c) => c.type === "text").map((c) => c.text).join("");
let text; try { text = JSON.parse(raw.match(/\{[\s\S]*\}/)[0]).text; } catch { text = raw; }
text = String(text || "").replace(/@(everyone|here)/g, "$1").trim();
if (!text) { console.error("empty reply"); process.exit(1); }

const content = `<@${target.author.id}> ${text}`;
console.log(`Answering ${who}: "${target.content.slice(0, 120)}"\n${rep.name}: ${content}`);
if (process.env.DRY) process.exit(0);

let h = (await dc("GET", `/channels/${ch.id}/webhooks`)).find((w) => w.name === HOOK_NAME && w.token);
if (!h) h = await dc("POST", `/channels/${ch.id}/webhooks`, { name: HOOK_NAME });
const p = await fetch(`${DC}/webhooks/${h.id}/${h.token}?wait=true`, { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: rep.name, avatar_url: rep.avatar, content: content.slice(0, 1900), allowed_mentions: { users: [target.author.id] } }) });
if (!p.ok) { console.error(`webhook ${p.status} ${(await p.text()).slice(0, 200)}`); process.exit(1); }
console.log("Posted.");
