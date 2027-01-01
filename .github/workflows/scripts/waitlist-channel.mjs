// One-off: private #waitlist-games (Waitlist + Badmin) and make the Waitlist role taggable. Posts nothing. Safe to re-run.
import { readFile } from "node:fs/promises";
const cfg = JSON.parse(await readFile("discord.config.json", "utf8"));
const T = process.env.DISCORD_BOT_TOKEN, G = cfg.guild_id;
const dc = async (m, p, b) => { const r = await fetch(`https://discord.com/api/v10${p}`, { method: m, headers: { Authorization: `Bot ${T}`, "Content-Type": "application/json" }, body: b ? JSON.stringify(b) : undefined }); const t = await r.text(); if (!r.ok) throw new Error(`${m} ${p} ${r.status} ${t.slice(0, 300)}`); return t ? JSON.parse(t) : null; };
const [roles, chans, me] = await Promise.all([dc("GET", `/guilds/${G}/roles`), dc("GET", `/guilds/${G}/channels`), dc("GET", `/users/@me`)]);
const wl = roles.find((r) => r.name === "Waitlist"), bad = roles.find((r) => r.name === "Badmin"), cat = chans.find((c) => c.type === 4 && c.name === "Open Jobs");
if (!wl || !bad || !cat) throw new Error("missing role or category");
const b = (...n) => String(n.reduce((a, x) => a | (1n << BigInt(x)), 0n));
const talk = [10, 11, 14, 15, 16, 6]; // view, send, embed links, attach, history, react
const overwrites = [
  { id: G, type: 0, allow: "0", deny: b(10) },
  { id: wl.id, type: 0, allow: b(...talk), deny: b(17) }, // no @everyone/@here
  { id: bad.id, type: 0, allow: b(...talk), deny: "0" },
  { id: me.id, type: 1, allow: b(10, 11, 14, 15, 16), deny: "0" },
];
let c = chans.find((x) => x.type === 0 && x.name === "waitlist-games");
if (c) console.log("RESULT channel already exists"); else {
  c = await dc("POST", `/guilds/${G}/channels`, { name: "waitlist-games", type: 0, parent_id: cat.id, permission_overwrites: overwrites,
    topic: "Tag @Waitlist to find a game. League rules, play to halftime. Both coaches post stream links BEFORE kickoff. Twitch: VODs must be on. At least 1 game before Sunday night's advance." });
  console.log("RESULT created");
}
try { await dc("PATCH", `/guilds/${G}/roles/${wl.id}`, { mentionable: true }); } catch (e) { console.log("RESULT role error", e.message); }
const c2 = await dc("GET", `/channels/${c.id}`), r2 = (await dc("GET", `/guilds/${G}/roles`)).find((r) => r.id === wl.id);
console.log("RESULT", c2.name, c2.id, "category", cat.name, "mentionable", r2.mentionable, JSON.stringify(c2.permission_overwrites.map((o) => [[...roles].find((r) => r.id === o.id)?.name || "TD bot", o.allow, o.deny])));
