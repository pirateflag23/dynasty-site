// Posts player / matchup graphics to #graphics (or another channel) as TD, from graphics-queue/queue.json.
//   item: { id, file, caption, channel?, src?, post_at?, expires_at?, posted_at?, message_id? }
//   channel (optional): a key in discord.config.json "channels", e.g. "recruiting". Default "graphics".
//   src (optional): a Canva export link to fetch the image from when `file` isn't in graphics-queue/. Links die within hours, so post right away.
//   post_at (ISO, optional): don't post before this time. expires_at (ISO, optional): skip if it's later than this (e.g. kickoff).
// Runs from .github/workflows/graphics-queue.yml: on every push to graphics-queue/, and when odl-dispatch
// (dispatch/graphics.js, every 10 min) sees an item come due. Safe to re-run: an item already in the channel is never posted twice.
import { readFile, writeFile, rm } from "node:fs/promises";

const DC = "https://discord.com/api/v10";
const TOKEN = process.env.DISCORD_BOT_TOKEN;
const DRY = !!process.env.DRY_RUN;
const DIR = "graphics-queue";
const now = Date.now();
const cfg = JSON.parse(await readFile("discord.config.json", "utf8"));
const q = JSON.parse(await readFile(`${DIR}/queue.json`, "utf8"));
const namesOf = (i) => [].concat(cfg.channels?.[i.channel || "graphics"] || i.channel || "graphics").map((s) => s.toLowerCase());
const image = async (i) => {
  if (!i.src) return readFile(`${DIR}/${i.file}`);
  const u = new URL(i.src);
  if (u.protocol !== "https:" || u.hostname !== "export-download.canva.com") throw new Error(`${i.id}: src must be a Canva export link`);
  const r = await fetch(u);
  if (!r.ok) throw new Error(`${i.id}: Canva image -> ${r.status} (link expired? export it again)`);
  const b = Buffer.from(await r.arrayBuffer());
  if (b[0] !== 0xff || b[1] !== 0xd8) throw new Error(`${i.id}: Canva link is not a JPEG`);
  return b;
};

const open = q.items.filter((i) => !i.posted_at && !i.skipped);
for (const i of open) if (i.expires_at && Date.parse(i.expires_at) <= now) i.skipped = "expired";
const due = open.filter((i) => !i.skipped && (!i.post_at || Date.parse(i.post_at) <= now));
console.log(`${open.length} open, ${due.length} due`);

if (DRY) { for (const i of due) console.log("[dry]", `#${namesOf(i)[0]}`, i.file, "|", i.caption); process.exit(0); }

const dc = async (method, path, init = {}) => {
  for (let n = 0; ; n++) {
    const r = await fetch(DC + path, { method, ...init, headers: { Authorization: `Bot ${TOKEN}`, "User-Agent": "DiscordBot (https://github.com, 1.0) TD", ...(init.headers || {}) } });
    if (r.status === 429 && n < 4) { const wait = ((await r.json()).retry_after || 1) * 1000 + 250; await new Promise((s) => setTimeout(s, wait)); continue; }
    if (!r.ok) throw new Error(`Discord ${method} ${path} -> ${r.status} ${await r.text()}`);
    return r.json();
  }
};

let failed = false;
if (due.length) {
  try {
    if (!TOKEN) throw new Error("DISCORD_BOT_TOKEN missing");
    const chans = (await dc("GET", `/guilds/${cfg.guild_id}/channels`)).filter((c) => c.type === 0 || c.type === 5);
    const clean = (s) => s.toLowerCase().replace(/^[^a-z0-9]+/, "");
    const seen = {};
    for (const i of due) {
      const ch = chans.find((c) => namesOf(i).includes(clean(c.name)));
      if (!ch) throw new Error(`#${namesOf(i)[0]} not found`);
      const recent = (seen[ch.id] ||= await dc("GET", `/channels/${ch.id}/messages?limit=100`));
      const dupe = recent.find((m) => m.author?.bot && (m.attachments || []).some((a) => a.filename === i.file));
      if (dupe) { i.posted_at = dupe.timestamp; i.message_id = dupe.id; console.log("already posted:", i.file); continue; }
      const form = new FormData();
      form.append("payload_json", JSON.stringify({ content: i.caption || "", allowed_mentions: { parse: [] }, attachments: [{ id: 0, filename: i.file }] }));
      form.append("files[0]", new Blob([await image(i)], { type: "image/jpeg" }), i.file);
      const m = await dc("POST", `/channels/${ch.id}/messages`, { body: form });
      i.posted_at = new Date().toISOString(); i.message_id = m.id;
      console.log(`posted to #${ch.name}:`, i.file);
      await new Promise((s) => setTimeout(s, 1200));
    }
  } catch (e) { failed = true; q.last_error = `${new Date().toISOString()} ${e.message}`; console.error(e); }
}
if (!failed) delete q.last_error;
// images are only needed until they're posted; keep the last 60 entries as a history of what ran
for (const i of q.items) if (i.posted_at || i.skipped) { delete i.src; await rm(`${DIR}/${i.file}`, { force: true }); }
const done = q.items.filter((i) => i.posted_at || i.skipped).slice(-60);
q.items = [...done, ...q.items.filter((i) => !i.posted_at && !i.skipped)];
await writeFile(`${DIR}/queue.json`, JSON.stringify(q, null, 1) + "\n");
