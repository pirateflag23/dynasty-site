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
// The API's period text runs one ahead of the in-game week ("2026 Wk 10" is Week 9): give writers the week everyone sees.
export const weekText = (t) => String(t || "").replace(/^(\d{4})\s+Wk\s*(\d+)$/i, (m, y, w) => (+w <= 15 ? `${y} Week ${Math.max(0, +w - 1)}` : m));
