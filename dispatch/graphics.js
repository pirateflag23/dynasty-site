// #graphics queue: every 10 min, start the "Graphics queue" GitHub Action when a timed graphic in
// graphics-queue/queue.json has come due. Reads the public repo file, no KV. The Action does the posting
// and won't post anything twice, so an extra start is harmless.
const REPO = "pirateflag23/dynasty-site";

export async function runGraphics(env, now = Date.now()) {
  if (!env.GH_TOKEN) return { skipped: "needs GH_TOKEN" };
  const r = await fetch(`https://raw.githubusercontent.com/${REPO}/main/graphics-queue/queue.json?t=${now}`, { headers: { "cache-control": "no-cache" } });
  if (!r.ok) throw new Error(`queue.json -> ${r.status}`);
  const due = ((await r.json()).items || []).filter((i) => !i.posted_at && !i.skipped && (!i.post_at || Date.parse(i.post_at) <= now));
  if (!due.length) return { due: 0 };
  const d = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/graphics-queue.yml/dispatches`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "odl-dispatch", "X-GitHub-Api-Version": "2022-11-28" },
    body: JSON.stringify({ ref: "main" }),
  });
  if (d.status !== 204) throw new Error(`graphics dispatch -> ${d.status} ${await d.text()}`);
  return { due: due.length, started: due.map((i) => i.id) };
}
