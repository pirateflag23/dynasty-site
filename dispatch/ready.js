// TD Sportsbook pregame lock: when a coach says he's getting on ("loading up", "you about ready", "ready when you are",
// "sending the invite"...) in this week's matchup chat, betting on that game locks right away.
// Runs every 2 minutes with the #game-streams checker. No storage needed: it only reads chats whose newest message is
// from the last few minutes (the message id carries its own timestamp), and locking twice does nothing.
// Needs DISCORD_BOT_TOKEN.

const DC = "https://discord.com/api/v10";
const RAW = "https://raw.githubusercontent.com/pirateflag23/dynasty-site/main";
const GUILD = "1569397791313232013";
const WINDOW = 5 * 60e3; // a little more than the 2-minute cron, so nothing slips between runs

// "about to play" talk. Deliberately loose: a false alarm only closes betting early, it never grades anything.
export const READY = new RegExp([
  "\\bload(ing|in'?|ed)? (it )?(up|in)\\b", "\\bload(ing)? the game\\b",
  "\\b(you|u|ya|yall|y'?all)('?re| are| r)? (about |almost |bout |just about |)ready\\b", "\\bready when (you|u|ya)\\b",
  "\\bready\\s*\\?", "\\b(i'?m|im|i am) (ready|on|in|online)\\b", "\\bready to (go(?! to)|roll|play|rock|run it)\\b",
  "\\b(send|sending|sent|shoot|shooting)( (you|u|me))?( (the|an|my|that))? invite\\b", "\\binvit(e|ing|ed) (you|u|ya)\\b",
  "\\bhop(ping|pin'?)? on\\b", "\\bgetting on\\b", "\\bgetting online\\b", "\\bon (my|the) way\\b", "\\bin the lobby\\b",
  "\\bjoin(ing)? (now|you|u|up)\\b", "\\brun it\\b", "\\bkick(ing)? (it )?off\\b", "\\bstarting (it|the game|now|up)\\b", "\\bpull(ing)? up\\b",
].join("|"), "i");

// ...but not when the same message is about something else or a later time ("ready to go to bed", "loading up friday",
// "can't hop on till 9", "hop on at 8pm?"). Those aren't "we're starting now".
export const NOT_NOW = new RegExp([
  "\\b(bed|sleep|nap|work|shift|church|dinner|errands?|costco|store|gym)\\b",
  "\\b(tomorrow|tmrw|tmr|tonight|later|this (morning|afternoon|evening|weekend)|next week)\\b",
  "\\b(mon|tues?|wed(nes)?|thu(rs?)?|fri|sat(ur)?|sun)(day)?\\b",
  "\\b(at|around|by|after|till|until|til|before) \\d", "\\b\\d{1,2}(:\\d\\d)?\\s*(am|pm|ish)\\b", "\\b(in|give me|gimme) (an?|\\d+|a few|few|like \\d+) (hours?|hrs?)\\b",
  "\\b(can'?t|cant|won'?t|wont|not|don'?t|dont|aren'?t|isn'?t|never)\\b",
].join("|"), "i");
export const isReady = (txt) => READY.test(txt || "") && !NOT_NOW.test(txt || "");

const tsOf = (id) => Number((BigInt(id) >> 22n) + 1420070400000n);

async function dc(env, path) {
  const r = await fetch(DC + path, { headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "User-Agent": "DiscordBot (https://thedynastycfb.com, 1.0) TD" } });
  if (!r.ok) throw new Error(`${path} -> ${r.status}`);
  return r.json();
}

export async function runReady(env, now = Date.now()) {
  if (!env.DISCORD_BOT_TOKEN) return { ok: false };
  const state = await fetch(`${RAW}/data/discord-state.json`, { cf: { cacheTtl: 120 } }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const chats = Object.entries(state?.chats || {}).filter(([, c]) => !c.gone);
  if (!chats.length) return { ok: true, chats: 0 };
  const wk = Math.max(...chats.map(([, c]) => c.week || 0));
  const live = new Map((await dc(env, `/guilds/${GUILD}/channels`)).map((c) => [c.id, c]));
  // this week's chats with a message in the last few minutes, not already done ("✅" = gg)
  const hot = chats.filter(([, c]) => c.week === wk).map(([game, c]) => ({ game, c, ch: live.get(c.id) }))
    .filter((x) => x.ch?.last_message_id && now - tsOf(x.ch.last_message_id) < WINDOW && !/^(✅|completed)/u.test(x.ch.name)).slice(0, 12);
  const locked = [];
  if (!hot.length) return { ok: true, locked };
  const key = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("td-book:" + env.DISCORD_BOT_TOKEN)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  for (const { game, c, ch } of hot) {
    const msgs = await dc(env, `/channels/${c.id}/messages?limit=15`).catch(() => []);
    const coaches = new Set(c.coaches || []);
    const hit = msgs.find((m) => !m.author?.bot && now - tsOf(m.id) < WINDOW && (!coaches.size || coaches.has(m.author.id)) && isReady(m.content));
    if (!hit) continue;
    await fetch("https://thedynastycfb.com/api/book/lock", { method: "POST", headers: { "x-book-key": key, "content-type": "application/json" },
      body: JSON.stringify({ game: String(game), ready: true }) }).catch(() => {});
    locked.push(`${ch.name}: "${String(hit.content).slice(0, 60)}"`);
  }
  return { ok: true, locked };
}
