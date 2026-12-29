// TD Sportsbook pregame lock: when a coach says he's getting on ("loading up", "you about ready", "ready when you are",
// "sending the invite"...) in this week's matchup chat, betting on that game locks right away.
// Runs every 2 minutes with the #game-streams checker. No storage needed: it only reads chats whose newest message is
// from the last few minutes (the message id carries its own timestamp), and locking twice does nothing.
// Needs DISCORD_BOT_TOKEN.

import { weekChats, isDone, doneName } from "./posts.js";
import { GG, bookLock } from "./gametimes.js";

const DC = "https://discord.com/api/v10";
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

async function dc(env, path, method = "GET", body) {
  const r = await fetch(DC + path, { method, body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json", "User-Agent": "DiscordBot (https://thedynastycfb.com, 1.0) TD" } });
  if (!r.ok) throw new Error(`${path} -> ${r.status}`);
  return r.json();
}

export async function runReady(env, now = Date.now()) {
  if (!env.DISCORD_BOT_TOKEN) return { ok: false };
  const { chats } = await weekChats((path) => dc(env, path), 120);
  // this week's chats with a message in the last few minutes, not already marked ✅
  const hot = chats.filter((x) => x.ch.last_message_id && now - tsOf(x.ch.last_message_id) < WINDOW && !isDone(x.ch.name)).slice(0, 12);
  const locked = [];
  for (const { game, id, coaches: ids, thread, ch } of hot) {
    const msgs = await dc(env, `/channels/${id}/messages?limit=15`).catch(() => []);
    const coaches = new Set(ids || []);
    const said = msgs.filter((m) => !m.author?.bot && now - tsOf(m.id) < WINDOW && (!coaches.size || coaches.has(m.author.id)));
    // "gg": mark it ✅ now instead of waiting for the 2-hour game time check
    const gg = said.find((m) => GG.test(m.content || ""));
    if (gg) {
      await bookLock(env, game, { gg: true });
      await dc(env, `/channels/${id}`, "PATCH", { name: doneName(ch.name, thread) }).catch((e) => console.error("ready ✅", String(e)));
      locked.push(`${ch.name}: gg`); continue;
    }
    const hit = said.find((m) => isReady(m.content));
    if (!hit) continue;
    await bookLock(env, game, { ready: true });
    locked.push(`${ch.name}: "${String(hit.content).slice(0, 60)}"`);
  }
  return { ok: true, locked };
}

// A coach went live for this game: mark its chat ✅ so everyone can see it has kicked off.
export async function markStarted(env, game) {
  if (!game) return;
  const c = (await weekChats((path) => dc(env, path), 60)).chats.find((x) => x.game === String(game));
  if (c && !isDone(c.ch.name)) await dc(env, `/channels/${c.id}`, "PATCH", { name: doneName(c.ch.name, c.thread) });
}
