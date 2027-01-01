// Read-only: effective permissions of every Waitlist member in #waitlist-games. Prints no names (public log).
import { readFile } from "node:fs/promises";
const cfg = JSON.parse(await readFile("discord.config.json", "utf8"));
const T = process.env.DISCORD_BOT_TOKEN, G = cfg.guild_id;
const dc = async (p) => { const r = await fetch(`https://discord.com/api/v10${p}`, { headers: { Authorization: `Bot ${T}` } }); if (!r.ok) throw new Error(`${p} ${r.status}`); return r.json(); };
const [roles, chans, guild] = await Promise.all([dc(`/guilds/${G}/roles`), dc(`/guilds/${G}/channels`), dc(`/guilds/${G}`)]);
const wl = roles.find((r) => r.name === "Waitlist"), c = chans.find((x) => x.name === "waitlist-games"), O = c.permission_overwrites;
let mem = [], after = "0"; for (;;) { const pg = await dc(`/guilds/${G}/members?limit=1000&after=${after}`); mem.push(...pg); if (pg.length < 1000) break; after = pg.at(-1).user.id; }
const P = { view: 10, send: 11, links_preview: 14, files: 15, history: 16, react: 6, everyone_here: 17 };
const A = (1n << 60n) - 1n;
let i = 0;
for (const m of mem.filter((m) => m.roles.includes(wl.id))) {
  const mine = roles.filter((r) => r.id === G || m.roles.includes(r.id));
  let p = mine.reduce((a, r) => a | BigInt(r.permissions), 0n);
  const admin = m.user.id === guild.owner_id || !!(p & 8n);
  if (admin) p = A; else {
    const e = O.find((o) => o.id === G); if (e) p = (p & ~BigInt(e.deny)) | BigInt(e.allow);
    let al = 0n, de = 0n; for (const o of O) if (o.type === 0 && o.id !== G && m.roles.includes(o.id)) { al |= BigInt(o.allow); de |= BigInt(o.deny); } p = (p & ~de) | al;
    const u = O.find((o) => o.type === 1 && o.id === m.user.id); if (u) p = (p & ~BigInt(u.deny)) | BigInt(u.allow);
  }
  console.log("RESULT member", ++i, Object.entries(P).map(([k, b]) => `${k}=${(p >> BigInt(b)) & 1n ? "yes" : "NO"}`).join(" "), "pending", !!m.pending, "timeout", !!(m.communication_disabled_until && Date.parse(m.communication_disabled_until) > Date.now()), "roles", mine.filter((r) => r.id !== G).map((r) => r.name).join("+"));
}
console.log("RESULT waitlist taggable", wl.mentionable, "slowmode", c.rate_limit_per_user || 0);
try { const am = await dc(`/guilds/${G}/auto-moderation/rules`); for (const r of am) console.log("RESULT automod", r.name, "enabled", r.enabled, "trigger", r.trigger_type, "filters", JSON.stringify(r.trigger_metadata?.keyword_filter?.length || 0), "blocks links", /https?|twitch|youtu|\.com/i.test(JSON.stringify(r.trigger_metadata || {})), "exempt here", r.exempt_channels?.includes(c.id)); if (!am.length) console.log("RESULT automod none"); } catch (e) { console.log("RESULT automod unreadable", e.message); }
