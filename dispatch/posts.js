// This week's scheduling chats, wherever they live: posts in the #game-scheduling forum (c.thread in discord-state.json)
// or the old one-channel-per-game chats. Shared by gametimes.js, ready.js and streams.js.
//   forum post titles:  "LSU vs South Carolina" -> "12/30 9pm · LSU vs South Carolina" -> "✅ LSU vs South Carolina"
//   old channel names:  "lsu-at-south-carolina" -> "12-30-9pm-lsu-at-..."             -> "✅-lsu-at-..."
const RAW = "https://raw.githubusercontent.com/pirateflag23/dynasty-site/main";
const GUILD = "1569397791313232013";

export const isDone = (n) => /^(✅|completed)/u.test(n || "");
// strip ✅ / an earlier game time / a legacy week tag to get the plain matchup
export const baseName = (n, thread) => thread
  ? n.replace(/^✅\s*/u, "").replace(/^\d{1,2}\/\d{1,2} \d{1,2}(:\d{2})?(am|pm) · /, "")
  : n.replace(/^(completed|✅)-?/u, "").replace(/^wk[a-z0-9]*?-(?=.*-at-)/, "").replace(/^\d{1,2}-\d{1,2}-\d{1,4}(am|pm)-/, "");
export const doneName = (n, thread) => `${thread ? "✅ " : "✅-"}${baseName(n, thread)}`.slice(0, 95);
export function timedName(n, thread, date, time) { // "2026-12-01", "13:00"
  const [, mo, d] = date.split("-").map(Number); let [h, m] = time.split(":").map(Number);
  const ap = h >= 12 ? "pm" : "am"; h = h % 12 || 12;
  const mm = m ? String(m).padStart(2, "0") : "";
  return (thread ? `${mo}/${d} ${h}${mm ? `:${mm}` : ""}${ap} · ` : `${mo}-${d}-${h}${mm}${ap}-`).concat(baseName(n, thread)).slice(0, 95);
}

// dc(path) = GET. Returns { chats: [{ game, id, week, coaches, thread, ch }], live, week }: this week's chats that still exist.
// One Discord call when they're all of one kind (always, except the week the league switches over).
export async function weekChats(dc, cacheTtl = 60) {
  const state = await fetch(`${RAW}/data/discord-state.json`, { cf: { cacheTtl } }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const all = Object.entries(state?.chats || {}).map(([game, c]) => ({ ...c, game })).filter((c) => !c.gone);
  if (!all.length) return { chats: [], live: new Map(), week: null };
  const live = new Map();
  if (all.some((c) => !c.thread)) for (const c of await dc(`/guilds/${GUILD}/channels`)) live.set(c.id, c);
  if (all.some((c) => c.thread)) for (const c of (await dc(`/guilds/${GUILD}/threads/active`)).threads || []) live.set(c.id, c);
  // Only chats that still exist count: stale entries (e.g. left over from an old dynasty) must not decide the week.
  const here = all.filter((c) => live.has(c.id)).map((c) => ({ ...c, ch: live.get(c.id) }));
  const week = here.length ? Math.max(...here.map((c) => c.week || 0)) : null;
  return { chats: here.filter((c) => (c.week || 0) === week), live, week };
}
