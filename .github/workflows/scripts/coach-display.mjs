// The name a league coach goes by in written stories, never the raw gamertag. Gamertag case doesn't matter.
// data/coach-names.json (kept by discord-feed.mjs, overrides already applied) first, then discord.config.json "display_names".
// Server names like "Eddie - DUKE" or "Hawkeyes - jhubbard83" keep only the part that belongs to the gamertag.
import { readFile } from "node:fs/promises";
const readJson = async (p) => { try { return JSON.parse(await readFile(p, "utf8")); } catch { return {}; } };
const nk = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
export const storyName = (gt, name) => {
  const parts = String(name || gt || "").split(/\s+-\s+/);
  return parts.length > 1 ? parts.find((p) => nk(p) && nk(gt).includes(nk(p))) || name : parts[0];
};
export async function coachDisplay() {
  const cfg = await readJson("discord.config.json"), names = await readJson("data/coach-names.json");
  const map = new Map([...Object.entries(cfg.display_names || {}), ...Object.entries(names)].map(([g, n]) => [g.toLowerCase(), n]));
  return (gt) => (gt ? storyName(gt, map.get(String(gt).toLowerCase())) : gt);
}
export { weekText } from "./week-text.mjs";
