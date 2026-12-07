// Coach's Office, live side (trial). In #office-<team>, a coach REPLIES to a message from his AD, a recruit or an
// analyst; that person answers in character (posted through the channel's "Coach's Office" webhook with their name
// and photo), and both lines are saved to the coach's private office on the site.
// Who exists and what they've said comes from the site's office store (GET /api/office/map), written by the sync
// (.github/workflows/scripts/office.mjs). Runs from the 2-minute cron. Needs DISCORD_BOT_TOKEN, ANTHROPIC_API_KEY, KV GREETER.

const DC = "https://discord.com/api/v10";
const SITE = "https://thedynastycfb.com/api/office";
const MODEL = "claude-haiku-5-5";
const HOOK = "Coach's Office";
const WAIT_MS = 45e3;     // let a coach finish typing before answering
const MAX_REPLIES = 2;    // per run (subrequest budget)

const kvJ = async (env, k, d = null) => { try { return (await env.GREETER.get(k, "json")) ?? d; } catch { return d; } };
async function officeKey(env) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("td-office:" + env.DISCORD_BOT_TOKEN));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function dc(env, method, path, body) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(DC + path, { method, body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json", "User-Agent": "DiscordBot (https://thedynastycfb.com, 1.0) TD" } });
    if (r.status === 429) { const j = await r.json().catch(() => ({})); await new Promise((s) => setTimeout(s, (j.retry_after || 1) * 1000 + 100)); continue; }
    if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.status === 204 ? null : r.json();
  }
  throw new Error("rate limited");
}
const older = (a, b) => (a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0);

const RULES = `Reply ONLY with JSON: {"text":"..."}. Stay in character, answer what he actually said (he may joke, curse or trash-talk; roll with it like a real person in your position would, never prudish). Football and the league only; nothing about anyone's real life. Don't invent game results or numbers beyond what's in the conversation.`;
const PERSONA = {
  ad: (p) => `You are ${p.ad.name}, Director of Athletics at ${p.team} in "The Dynasty", an online College Football 27 dynasty league of real friends. Your voice: ${p.ad.voice} The head coach (a league member, ${p.coach || "the coach"}) just answered one of your messages. Reply like an AD texting back: 1-3 sentences, under 350 characters. The team is ${p.record}${p.rank > 0 && p.rank <= 25 ? `, ranked No. ${p.rank}` : ""}; your season goal for him: ${p.goal?.line}; his job security with you: ${p.security?.score}/100 (${p.security?.band}). ${RULES}`,
  recruit: (p, r) => `You are ${r.name}, a ${r.stars}-star high-school ${r.pos} from ${r.home} being recruited by ${p.team} in "The Dynasty", an online College Football 27 dynasty league. His dealbreaker is ${r.dealbreaker}. The head coach just texted you back. Answer like a 17-year-old texting: 1-2 short texts (join with \\n), casual, under 240 characters. A good answer to what you care about makes you warmer; a weak or dodgy one makes you cooler. Never mention ratings or points. ${RULES}`,
  analyst: (p, a) => `You are ${a.name}, ${a.role} at ${p.team} in "The Dynasty", an online College Football 27 dynasty league. The head coach just replied to your memo. Answer like a young staffer texting his head coach: direct, eager, 1-3 sentences, under 350 characters. Refer to coordinators only by title. ${RULES}`,
};

export async function runOffice(env, now = Date.now()) {
  if (!env.DISCORD_BOT_TOKEN || !env.ANTHROPIC_API_KEY || !env.GREETER) return { skip: "not configured" };
  const key = await officeKey(env);
  const r = await fetch(`${SITE}/map`, { headers: { "x-office-key": key } });
  if (!r.ok) return { skip: `map ${r.status}` };
  const map = await r.json();
  const last = await kvJ(env, "office:last", {});
  let changed = false, replies = 0;
  const did = [], errors = [];
  for (const p of Object.values(map.profiles || {})) {
    if (!p.channel || replies >= MAX_REPLIES) continue;
    let msgs;
    try { msgs = await dc(env, "GET", `/channels/${p.channel}/messages?limit=25${last[p.channel] ? `&after=${last[p.channel]}` : ""}`); } catch (e) { errors.push(String(e)); continue; }
    if (!msgs?.length) continue;
    msgs.sort((a, b) => older(a.id, b.id));
    if (!last[p.channel]) { last[p.channel] = msgs.at(-1).id; changed = true; continue; } // first look: start from now
    for (const m of msgs) {
      if (replies >= MAX_REPLIES) break;
      if (!m.webhook_id && !m.author?.bot && now - Date.parse(m.timestamp) < WAIT_MS) break; // still typing: next run
      last[p.channel] = m.id; changed = true;
      if (m.webhook_id || m.author?.bot) continue;
      const ref = m.referenced_message;
      if (!ref?.webhook_id || !m.content?.trim()) continue;
      const who = String(ref.author?.username || "");
      let kind, sys, as, thread;
      const rec = Object.entries(p.recruits || {}).find(([, v]) => who.startsWith(v.name));
      const an = (p.analysts || []).find((a) => who.startsWith(a.name));
      if (who.startsWith(p.ad?.name || "\u0000")) { kind = "ad"; thread = "ad"; sys = PERSONA.ad(p); as = { name: who, img: p.ad.imgs?.[p.ad.mood] || p.ad.imgs?.neutral, role: "Director of Athletics", short: p.ad.name }; }
      else if (rec) { kind = "recruit"; thread = rec[0]; sys = PERSONA.recruit(p, rec[1]); as = { name: who, img: rec[1].img, role: `${"★".repeat(rec[1].stars)} ${rec[1].pos} · ${rec[1].home}`, short: rec[1].name }; }
      else if (an) { kind = "staff"; thread = "staff"; sys = PERSONA.analyst(p, an); as = { name: who, img: an.img, role: an.role, short: an.name }; }
      else continue;
      const history = (map.recent || []).filter((i) => String(i.team) === String(p.team_key) && (i.thread === thread || i.from?.name === as.short || (kind === "staff" && (i.kind === "scout" || i.kind === "review")) || (kind === "ad" && i.kind === "ad")))
        .slice(0, 6).reverse().map((i) => `${i.kind === "coach" ? "COACH" : i.from?.name}: ${i.headline ? i.headline + " " : ""}${i.text || (i.bullets || []).join(" / ")}`).join("\n");
      try {
        const ai = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({ model: MODEL, max_tokens: 500, system: sys, messages: [{ role: "user", content: `EARLIER:\n${history || "(nothing yet)"}\n\nYOUR MESSAGE HE ANSWERED:\n${ref.content}\n\nCOACH JUST SAID:\n${m.content}` }] }) });
        if (!ai.ok) throw new Error(`claude ${ai.status}`);
        const t = (await ai.json()).content.map((c) => c.text || "").join("");
        let text = ""; try { text = JSON.parse(t.match(/\{[\s\S]*\}/)[0]).text; } catch { text = ""; }
        if (!text) continue;
        const hooks = await dc(env, "GET", `/channels/${p.channel}/webhooks`);
        const h = hooks.find((w) => w.name === HOOK && w.token);
        if (!h) throw new Error("no webhook");
        const post = await fetch(`${DC}/webhooks/${h.id}/${h.token}?wait=true`, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: who.slice(0, 80), avatar_url: as.img || undefined, content: `${kind === "recruit" ? "📱 " : ""}${text}`.slice(0, 1900), allowed_mentions: { parse: [] } }) });
        if (!post.ok) throw new Error(`webhook ${post.status}`);
        last[p.channel] = (await post.json()).id;
        const at = new Date().toISOString(), tk = String(p.team_key);
        for (const item of [
          { id: `coach:${m.id}`, team: tk, kind: "coach", thread, at: m.timestamp, to: as.short, from: { name: m.member?.nick || m.author?.global_name || m.author?.username, role: "You" }, text: m.content },
          { id: `reply:${m.id}`, team: tk, kind: kind === "staff" ? "staffreply" : kind === "ad" ? "ad" : "recruit", sub: "reply", thread, at, from: { name: as.short, role: as.role, img: as.img }, text }])
          await fetch(`${SITE}/item`, { method: "POST", headers: { "x-office-key": key, "content-type": "application/json" }, body: JSON.stringify({ item }) });
        replies++; did.push(`${p.team}: ${as.short}`);
      } catch (e) { errors.push(String(e)); }
    }
  }
  if (changed) await env.GREETER.put("office:last", JSON.stringify(last)).catch(() => {});
  return { did, errors };
}
