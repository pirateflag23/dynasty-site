// Posts a "NEW LEAGUE RECORD" graphic to #general when someone takes #1 on an arcade leaderboard.
// Started by .github/workflows/arcade-record.yml, which odl-dispatch (dispatch/arcade.js) fires when it
// sees a new top score on Breakaway or Ball Knower University.
//   PAYLOAD = {"game":"breakaway"|"bku","name","score","sub","prev":{name,score}|null,"top":[{name,score}]}
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { renderArcadeRecord } from "./graphics/arcade.mjs";

const DC = "https://discord.com/api/v10";
const TOKEN = process.env.DISCORD_BOT_TOKEN;
const DRY = !!process.env.DRY_RUN;
const p = JSON.parse(process.env.PAYLOAD || "{}");
const cfg = JSON.parse(await readFile("discord.config.json", "utf8"));
const TITLES = { breakaway: "Breakaway", bku: "Ball Knower University" };
const chName = cfg.channels?.arcade || "general";

if (!TITLES[p.game] || !p.name) { console.log("nothing to post", p); process.exit(0); }

const png = await renderArcadeRecord({ ...p, title: TITLES[p.game], siteLogo: `${cfg.site_url}/logo.png` });
const verb = p.game === "bku" ? "aced the exam" : "broke loose";
const unit = p.game === "bku" ? "points" : "yards";
const content = `🕹️ **${p.name}** ${verb} for a new **${TITLES[p.game]}** league record: **${Number(p.score).toLocaleString("en-US")} ${unit}**. <${cfg.site_url}/arcade/>`;

if (DRY || !TOKEN) {
  await mkdir("graphics-preview", { recursive: true });
  await writeFile("graphics-preview/arcade-record.png", png);
  console.log("[dry]", content);
  process.exit(0);
}

const dc = async (method, path, init = {}) => {
  const r = await fetch(DC + path, { method, ...init, headers: { Authorization: `Bot ${TOKEN}`, "User-Agent": "DiscordBot (https://github.com, 1.0) TD", ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`Discord ${method} ${path} → ${r.status} ${await r.text()}`);
  return r.json();
};
const ch = (await dc("GET", `/guilds/${cfg.guild_id}/channels`)).find((c) => c.type === 0 && c.name.toLowerCase() === chName.toLowerCase());
if (!ch) throw new Error(`#${chName} not found`);
const form = new FormData();
form.append("payload_json", JSON.stringify({ content, allowed_mentions: { parse: [] }, embeds: [{ color: 0xcc0000, image: { url: "attachment://arcade-record.png" } }], attachments: [{ id: 0, filename: "arcade-record.png" }] }));
form.append("files[0]", new Blob([png], { type: "image/png" }), "arcade-record.png");
await dc("POST", `/channels/${ch.id}/messages`, { body: form });
console.log(`posted to #${chName}:`, content);
