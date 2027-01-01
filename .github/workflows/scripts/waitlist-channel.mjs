// Read-only look: waitlist role, Badmin role, bot rights, existing waitlist channels.
import { readFile } from "node:fs/promises";
const cfg = JSON.parse(await readFile("discord.config.json", "utf8"));
const T = process.env.DISCORD_BOT_TOKEN, G = cfg.guild_id;
const dc = async (p) => { const r = await fetch(`https://discord.com/api/v10${p}`, { headers: { Authorization: `Bot ${T}` } }); if (!r.ok) throw new Error(`${p} ${r.status}`); return r.json(); };
const [roles, chans, me] = await Promise.all([dc(`/guilds/${G}/roles`), dc(`/guilds/${G}/channels`), dc(`/users/@me`)]);
const m = await dc(`/guilds/${G}/members/${me.id}`);
const mine = roles.filter((r) => r.id === G || m.roles.includes(r.id));
const p = mine.reduce((a, r) => a | BigInt(r.permissions), 0n);
console.log("bot admin", !!(p & 8n), "manage channels", !!(p & 16n), "manage roles", !!(p & (1n << 28n)), "top", Math.max(...mine.map((r) => r.position)));
let mem = [], after = "0"; for (;;) { const pg = await dc(`/guilds/${G}/members?limit=1000&after=${after}`); mem.push(...pg); if (pg.length < 1000) break; after = pg.at(-1).user.id; }
for (const r of roles.sort((a, b) => b.position - a.position)) console.log("role", r.position, r.name, r.id, "mentionable", r.mentionable, "admin", !!(BigInt(r.permissions) & 8n), "members", mem.filter((x) => x.roles.includes(r.id)).length);
const cat = new Map(chans.filter((c) => c.type === 4).map((c) => [c.id, c.name]));
for (const c of chans.sort((a, b) => a.position - b.position)) { const wl = /wait/i.test(c.name); console.log(c.type === 4 ? "CAT" : "chan", c.name, "|", cat.get(c.parent_id) || "-", wl ? JSON.stringify(c.permission_overwrites) : ""); }
