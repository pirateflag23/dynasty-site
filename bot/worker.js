// ODL slash-command bot — a Cloudflare Worker that answers Discord slash commands.
//   /player /team /box /schedule /standings /top25 /leaders /rta
//
// Worker settings → Variables and secrets:
//   DISCORD_PUBLIC_KEY  (secret)  Discord Developer Portal → General Information → Public Key
//   DISCORD_APP_ID      (text)    Application ID
//   DYNASTY_API_KEY     (secret)  a Dynasty API key
//   SITE_URL            (text)    https://thedynastycfb.com
//   DATA_URL            (text)    https://pirateflag23.github.io/dynasty-site/data/bot
// Then paste this Worker's URL into Discord → General Information → Interactions Endpoint URL.

const API = "https://dynasty.prestonchoate.dev/v1";
const RED = 0xc8102e, GOLD = 0xf2b134, BLUE = 0x2b6cb0, GREEN = 0x2f9e44;

export default {
  async fetch(req, env, ctx) {
    if (req.method === "GET" && new URL(req.url).pathname === "/pickem") return pickemDump(env, new URL(req.url).searchParams.get("round"));
    if (req.method === "GET" && new URL(req.url).pathname === "/carousel") return carouselDump(env);
    if (req.method !== "POST") return new Response("The Dynasty bot is running.");
    const body = await req.text();
    if (!(await verify(req, body, env.DISCORD_PUBLIC_KEY))) return new Response("bad signature", { status: 401 });
    const i = JSON.parse(body);
    if (i.type === 1) return json({ type: 1 }); // PING
    if (i.type === 2 && i.data?.name === "clip") {
      // Highlight clips go privately to the video desk: answer only the sender.
      ctx.waitUntil(clip(i, env).catch((e) => ({ content: `⚠️ ${e.message}` })).then((msg) => edit(env, i.token, msg)));
      return json({ type: 5, data: { flags: 64 } });
    }
    if (i.type === 2 && i.data?.name === "sportsbook") {
      // Personal betting link: answer only the coach who asked (ephemeral).
      ctx.waitUntil(sportsbook(i, env).catch((e) => ({ content: `⚠️ ${e.message}` })).then((msg) => edit(env, i.token, msg)));
      return json({ type: 5, data: { flags: 64 } });
    }
    if (i.type === 2) {
      // Defer (Discord needs an answer within 3 s), then edit the reply when the data is ready.
      ctx.waitUntil(handle(i, env).catch((e) => ({ content: `⚠️ ${e.message}` })).then((msg) => edit(env, i.token, msg)));
      return json({ type: 5 });
    }
    if (i.type === 4) return json({ type: 8, data: { choices: await autocomplete(i, env).catch(() => []) } }); // autocomplete: suggestions while typing
    if (i.type === 3 && String(i.data?.custom_id || "").startsWith("pk|")) {
      // Pick'em button: answer privately once the pick is saved.
      ctx.waitUntil(pick(i, env).catch((e) => ({ content: `⚠️ ${e.message}` })).then((msg) => edit(env, i.token, msg)));
      return json({ type: 5, data: { flags: 64 } });
    }
    return json({ type: 4, data: { content: "Unsupported interaction." } });
  },
};

const json = (o) => new Response(JSON.stringify(o), { headers: { "Content-Type": "application/json" } });

async function verify(req, body, pub) {
  const sig = req.headers.get("X-Signature-Ed25519"), ts = req.headers.get("X-Signature-Timestamp");
  if (!sig || !ts || !pub) return false;
  const hex = (h) => new Uint8Array(h.match(/.{2}/g).map((b) => parseInt(b, 16)));
  try {
    const msg = new TextEncoder().encode(ts + body);
    try {
      const key = await crypto.subtle.importKey("raw", hex(pub), { name: "Ed25519" }, false, ["verify"]);
      return await crypto.subtle.verify("Ed25519", key, hex(sig), msg);
    } catch { // older Workers runtimes
      const key = await crypto.subtle.importKey("raw", hex(pub), { name: "NODE-ED25519", namedCurve: "NODE-ED25519" }, false, ["verify"]);
      return await crypto.subtle.verify("NODE-ED25519", key, hex(sig), msg);
    }
  } catch { return false; }
}

/* ---------------- Pick'em ----------------
   custom_id "pk|<round>|<gameKey>|<teamKey>|<teamName>". One KV entry per player per round: pk:<round>:<userId>. */
async function pick(i, env) {
  if (!env.PICKS) return { content: "Pick'em storage isn't set up yet." };
  const [, round, game, team, tname] = i.data.custom_id.split("|");
  const u = i.member?.user || i.user, uid = u.id, name = i.member?.nick || u.global_name || u.username;
  try { // locked once the game has been played (ignore lookups that land on another league's game)
    const r = await fetch(`${API}/games/${game}`, { headers: { Authorization: `Bearer ${env.DYNASTY_API_KEY}` } });
    if (r.ok) { const g = (await r.json()).data || {}; const same = [g.home?.team_key, g.away?.team_key].map(String).includes(String(team)); if (same && g.played === true) return { content: `🔒 That game's already been played. Picks are locked.` }; }
  } catch { /* if the API is down, take the pick */ }
  try { // locked at kickoff: same lock as the sportsbook (agreed game time, a coach's stream going live, "loading up" in the chat, gg)
    if (env.DISCORD_BOT_TOKEN) {
      const bk = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("td-book:" + env.DISCORD_BOT_TOKEN)))].map((b) => b.toString(16).padStart(2, "0")).join("");
      const r = await fetch("https://thedynastycfb.com/api/book/state", { headers: { "x-book-key": bk }, cache: "no-store" });
      const G = r.ok ? (await r.json()).games?.[String(game)] : null;
      if (G && (G.gg || G.status === "locked" || (G.lock_at && Date.now() >= G.lock_at))) return { content: `🔒 That game has kicked off. Picks are locked.` };
    }
  } catch { /* if the book is unreachable, fall back to the played check above */ }
  const k = `pk:${round}:${uid}`;
  const cur = (await env.PICKS.get(k, "json")) || { name, picks: {} };
  const was = cur.picks[game];
  cur.name = name; cur.picks[game] = team; cur.at = new Date().toISOString();
  await env.PICKS.put(k, JSON.stringify(cur), { expirationTtl: 200 * 86400 });
  const n = Object.keys(cur.picks).length;
  return { content: `${was && was !== team ? "🔁 Switched to" : "✅ Locked in:"} **${tname || "your pick"}**. You have ${n} pick${n === 1 ? "" : "s"} in this week. You can change any pick until that game kicks off.` };
}
async function pickemDump(env, round) {
  if (!env.PICKS || !/^[\w-]+$/.test(round || "")) return json({ round, picks: {} });
  const out = {}; let cursor;
  do {
    const l = await env.PICKS.list({ prefix: `pk:${round}:`, cursor });
    for (const k of l.keys) { const v = await env.PICKS.get(k.name, "json"); if (v) out[k.name.split(":")[2]] = v; }
    cursor = l.list_complete ? null : l.cursor;
  } while (cursor);
  return new Response(JSON.stringify({ round, picks: out }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

async function edit(env, token, msg) {
  await fetch(`https://discord.com/api/v10/webhooks/${env.DISCORD_APP_ID}/${token}/messages/@original`, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ allowed_mentions: { parse: [] }, ...msg }),
  });
}

/* ---------------- /sportsbook: a coach's own TD Sportsbook link (same signed link as his Coach's Office) ---------------- */
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function viewerSig(env, uid) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.DISCORD_BOT_TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("office:" + uid))).slice(0, 24);
}
async function sportsbook(i, env) {
  const site = (env.SITE_URL || "https://thedynastycfb.com").replace(/\/$/, "");
  const uid = String(i.member?.user?.id || i.user?.id || "");
  const view = { components: [{ type: 1, components: [{ type: 2, style: 5, label: "View the book", url: `${site}/book/` }] }] };
  if (!env.DISCORD_BOT_TOKEN) return { content: "The sportsbook link isn't set up on the bot yet. Ping Pirate.", ...view };
  const m = await fetch(`${site}/api/book/member?u=${encodeURIComponent(uid)}`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!m) return { content: "Couldn't reach the sportsbook right now. Try again in a minute.", ...view };
  if (!i.member) return { content: "Run /sportsbook inside TheDynasty Discord server to get your link.", ...view };
  const k = `${uid}.${await viewerSig(env, uid)}`, url = `${site}/book/?k=${encodeURIComponent(k)}`;
  if (!m.coach) { // wait-list / non-team members: bet under their Discord server name
    const name = i.member.nick || i.member.user?.global_name || i.member.user?.username || "";
    await fetch(`${site}/api/book/hello`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ k, name }) }).catch(() => {});
    m.name = m.name || name;
  }
  return {
    embeds: [{ title: "🎲 TD Sportsbook · your betting link", color: GREEN, url,
      description: `${m.name ? `**${m.name}**${m.team ? ` · ${m.team}` : ""}\n` : ""}This link is tied to you: every bet on it hits your bankroll. **Don't share it.**\n\nOpen it once and that browser remembers you, so after that the **Sportsbook** tab on the site takes you straight to your slip.${m.open ? "" : "\n\n_The book isn't open to everyone yet._"}` }],
    components: [{ type: 1, components: [{ type: 2, style: 5, label: "Open my sportsbook", url }] }],
  };
}

/* ---------------- /clip: private highlight submissions → R2 bucket td-clips (inbox at /clips/inbox on the site) ---------------- */
async function clip(i, env) {
  if (!env.CLIPS) return { content: "Clip uploads aren't set up yet. Use https://thedynastycfb.com/clips for now." };
  const atts = (i.data.options || []).filter((o) => o.type === 11).map((o) => i.data.resolved?.attachments?.[o.value]).filter(Boolean);
  const note = String(opt(i, "note") || "").replace(/[\u0000-\u001f<>]/g, "").slice(0, 200);
  const u = i.member?.user || i.user || {};
  const names = [i.member?.nick, u.global_name, u.username].filter(Boolean).map((n) => n.toLowerCase());
  let team = "";
  try {
    const cfg = await (await fetch("https://raw.githubusercontent.com/pirateflag23/dynasty-site/main/discord.config.json", { cf: { cacheTtl: 300 } })).json();
    const disp = cfg.display_names || {};
    team = Object.entries(cfg.coaches || {}).find(([, c]) => names.includes(String(c).toLowerCase()) || names.includes(String(disp[c] || "").toLowerCase()))?.[0] || "";
    // fallback: server nicknames like "Lockdownd05 - Indiana" or "Andy Penn St"
    if (!team) {
      const nick = ` ${(i.member?.nick || u.global_name || "").toLowerCase().replace(/\bst\b\.?/g, "state")} `;
      team = Object.keys(cfg.coaches || {}).filter((t) => nick.includes(` ${t.toLowerCase()} `) || nick.includes(` ${t.toLowerCase()}`)).sort((a, b) => b.length - a.length)[0] || "";
    }
  } catch { /* team stays blank */ }
  const ok = [], bad = [];
  for (const a of atts) {
    if (!/^video\//.test(a.content_type || "") && !/\.(mp4|mov|m4v|webm|mkv)$/i.test(a.filename)) { bad.push(`${a.filename} (not a video)`); continue; }
    try {
      const r = await fetch(a.url);
      if (!r.ok) throw new Error(`download ${r.status}`);
      const now = Date.now();
      const key = `${new Date(now).toISOString().slice(0, 10)}/${now}-${Math.random().toString(36).slice(2, 7)}-${a.filename.replace(/[^\w.-]+/g, "_")}`;
      const { readable, writable } = new FixedLengthStream(a.size);
      const pipe = r.body.pipeTo(writable);
      await env.CLIPS.put(key, readable, { httpMetadata: { contentType: a.content_type || "video/mp4" },
        customMetadata: { team, note, from: "discord", by: i.member?.nick || u.global_name || u.username || "", file: a.filename } });
      await pipe;
      ok.push(a.filename);
    } catch (e) { bad.push(`${a.filename} (${e.message})`); }
  }
  if (!ok.length) return { content: `⚠️ Nothing sent. ${bad.join(" · ")}`.slice(0, 1900) };
  return { content: `🎬 Got it: ${ok.length} clip${ok.length > 1 ? "s" : ""} sent${team ? ` for ${team}` : ""}. These go direct to Pirate.${bad.length ? `\n⚠️ Skipped: ${bad.join(" · ")}` : ""}\nBigger than Discord allows? Use https://thedynastycfb.com/clips`.slice(0, 1900) };
}

/* ---------------- data ---------------- */
function mk(env) {
  const cache = {};
  const api = (p) => (cache[p] ??= fetch(API + p, { headers: { Authorization: `Bearer ${env.DYNASTY_API_KEY}` } }).then((r) => { if (!r.ok) throw new Error(`Dynasty API ${p} → ${r.status}`); return r.json(); }));
  const file = (n) => (cache["f:" + n] ??= fetch(`${env.DATA_URL.replace(/\/$/, "")}/${n}`, { cf: { cacheTtl: 300 } }).then((r) => { if (!r.ok) throw new Error(`Stats file ${n} → ${r.status}`); return r.json(); }));
  const site = (h) => `${(env.SITE_URL || "").replace(/\/$/, "")}/#${h}`;
  return { api, file, site };
}
const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
const rk = (r) => (r > 0 && r <= 25 ? `#${r} ` : "");
const f1 = (v) => (v == null || !isFinite(v) ? "—" : (Math.round(v * 10) / 10).toFixed(1));
const n0 = (v) => (v == null ? "—" : Number(v).toLocaleString("en-US"));
const pad = (s, n) => String(s).slice(0, n).padEnd(n);
const lpad = (s, n) => String(s).slice(0, n).padStart(n);
const POS_RATINGS = {
  QB: ["throwPower", "throwAccuracyShort", "throwAccuracyMid", "throwAccuracyDeep", "throwOnTheRun", "throwUnderPressure"],
  RB: ["speed", "acceleration", "ballCarrierVision", "breakTackle", "jukeMove", "carrying"],
  WR: ["speed", "catching", "catchInTraffic", "routeRunningShort", "routeRunningMed", "routeRunningDeep"],
  TE: ["catching", "routeRunningShort", "runBlock", "passBlock", "speed", "catchInTraffic"],
  OL: ["passBlock", "runBlock", "strength", "impactBlocking", "passBlockPower", "runBlockPower"],
  DL: ["blockShedding", "powerMoves", "finesseMoves", "pursuit", "tackle", "strength"],
  LB: ["tackle", "pursuit", "playRecognition", "hitPower", "zoneCoverage", "blockShedding"],
  DB: ["manCoverage", "zoneCoverage", "speed", "press", "playRecognition", "tackle"],
  K: ["kickPower", "kickAccuracy"],
};
const posGroup = (pos) => ({ QB: "QB", HB: "RB", FB: "RB", WR: "WR", TE: "TE", LT: "OL", LG: "OL", C: "OL", RG: "OL", RT: "OL",
  DT: "DL", LEDG: "DL", REDG: "DL", LE: "DL", RE: "DL", MIKE: "LB", WILL: "LB", SAM: "LB", CB: "DB", FS: "DB", SS: "DB", K: "K", P: "K" }[pos]);
const opt = (i, name) => i.data.options?.find((o) => o.name === name)?.value;

function findTeam(standings, q) {
  const n = norm(q), all = standings.data;
  return all.find((t) => norm(t.name) === n) || all.find((t) => norm(`${t.name} ${t.nickname}`) === n || norm(t.nickname) === n)
    || all.find((t) => norm(t.name).startsWith(n)) || all.find((t) => norm(`${t.name} ${t.nickname}`).includes(n));
}

/* ---------------- commands ---------------- */
async function handle(i, env) {
  const d = mk(env);
  switch (i.data.name) {
    case "player": return player(d, opt(i, "name"), opt(i, "team"));
    case "team": return team(d, opt(i, "name"));
    case "box": return boxScore(d, opt(i, "team"));
    case "schedule": return schedule(d, opt(i, "team"));
    case "standings": return standings(d, opt(i, "conference"));
    case "top25": return top25(d);
    case "leaders": return leaders(d, opt(i, "category") || "passing", opt(i, "scope") || "all");
    case "rta": return rta(d);
    case "rules": return rulesSheet(env);
    case "carousel": return carousel(i, d, env);
    default: return { content: "Unknown command." };
  }
}

async function player(d, q, teamQ) {
  const [{ data: idx }, st] = await Promise.all([d.file("players.json"), d.api("/standings")]);
  const n = norm(q);
  let list = idx;
  if (teamQ) { const t = findTeam(st, teamQ); if (t) list = list.filter((p) => p.t === t.team_key); }
  const full = (p) => norm(`${p.f || ""} ${p.l || ""}`);
  let hits = list.filter((p) => full(p) === n || norm(p.n) === n);
  if (!hits.length) hits = list.filter((p) => norm(p.l) === n);
  if (!hits.length) hits = list.filter((p) => full(p).includes(n) || norm(p.n).includes(n));
  if (!hits.length) return { content: `No player found for **${q}**${teamQ ? ` on ${teamQ}` : ""}. Players appear once they've played a game.` };
  hits.sort((a, b) => (b.u - a.u) || (b.s.gamesPlayed || 0) - (a.s.gamesPlayed || 0) || (b.o || 0) - (a.o || 0));
  const exact = hits.filter((p) => full(p) === n || norm(p.n) === n);
  const pick = exact.length === 1 ? exact : hits.length === 1 ? hits : null;
  if (!pick) {
    const opts = (exact.length ? exact : hits).slice(0, 8).map((p) => `• ${p.f || ""} ${p.l || p.n} · ${p.p} · ${p.tn}`).join("\n");
    return { content: `Several players match **${q}**. Add \`team:\` to pick one:\n${opts}` };
  }
  const p = pick[0];
  const roster = await d.api(`/rosters?team=${p.t}`).catch(() => null);
  const r = roster?.data?.find((x) => x.player_key === p.k) || {};
  const s = p.s, lines = [];
  if (s.passAttempts) lines.push(`🎯 ${s.passCompletion}/${s.passAttempts}, ${n0(s.passYards)} yds, ${s.passTD || 0} TD, ${s.passINT || 0} INT · ${f1(s.passerRating)} rtg`);
  if (s.rushAttempts) lines.push(`🏃 ${s.rushAttempts} car, ${n0(s.rushYards)} yds, ${s.rushTD || 0} TD · ${f1((s.rushYards || 0) / s.rushAttempts)} avg`);
  if (s.receiveReceptions) lines.push(`🙌 ${s.receiveReceptions} rec, ${n0(s.receivingYards)} yds, ${s.receiveTouchdowns || 0} TD`);
  if (s.defenseTotalTackles || s.defenseSacks || s.defenseInterceptions) lines.push(`🛡️ ${s.defenseTotalTackles || 0} tkl, ${s.defenseTacklesForLoss || 0} TFL, ${s.defenseSacks || 0} sk, ${s.defenseInterceptions || 0} INT`);
  if (s.kickFieldGoalAttempts) lines.push(`🦶 FG ${s.kickFieldGoalsMade}/${s.kickFieldGoalAttempts}`);
  if (s.punts) lines.push(`🦵 ${s.punts} punts · ${f1(s.puntsAverage)} avg`);
  const keys = POS_RATINGS[posGroup(p.p)] || [];
  const R = r.ratings || {};
  const picked = keys.filter((k) => R[k] != null).map((k) => [k, R[k]]);
  const rt = (picked.length ? picked : Object.entries(R).filter(([k]) => !["stamina", "injury", "toughness"].includes(k)).sort((a, b) => b[1] - a[1])).slice(0, 6).map(([k, v]) => `${k.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase())} **${v}**`);
  const cls = `${r.class_year || ""}${r.redshirted ? " (RS)" : ""}`;
  return { embeds: [{
    title: `${r.jersey ?? p.j ?? ""} ${r.first_name || p.f || ""} ${r.last_name || p.l || p.n}`.trim(), url: d.site(`player/${p.k}`), color: p.u ? RED : BLUE,
    description: `**${p.p}** · ${p.tn}${p.u ? " 🎮" : ""} · ${r.overall ?? p.o ?? "—"} OVR${r.archetype ? ` · ${r.archetype}` : ""}${cls ? ` · ${cls}` : ""}${r.dev_trait && r.dev_trait !== "Normal" ? ` · ⭐ ${r.dev_trait}` : ""}`,
    fields: [
      { name: `Season · ${s.gamesPlayed || 0} G`, value: lines.join("\n") || "—" },
      ...(rt.length ? [{ name: "Top ratings", value: rt.join(" · ") }] : []),
    ],
    footer: { text: "Full card, game log and ratings on the league site" },
  }] };
}

async function team(d, q) {
  const [st, ts, { data: idx }] = await Promise.all([d.api("/standings"), d.api("/team-stats"), d.file("players.json")]);
  const t = findTeam(st, q); if (!t) return { content: `No team found for **${q}**.` };
  const s = ts.data.find((x) => x.team_key === t.team_key)?.stats || {};
  const ps = idx.filter((p) => p.t === t.team_key);
  const top = (k) => ps.filter((p) => p.s[k]).sort((a, b) => b.s[k] - a.s[k])[0];
  const L = [];
  const qb = top("passYards"); if (qb) L.push(`🎯 ${qb.n} ${n0(qb.s.passYards)} yds, ${qb.s.passTD || 0} TD`);
  const rb = top("rushYards"); if (rb) L.push(`🏃 ${rb.n} ${n0(rb.s.rushYards)} yds, ${rb.s.rushTD || 0} TD`);
  const wr = top("receivingYards"); if (wr) L.push(`🙌 ${wr.n} ${wr.s.receiveReceptions}-${n0(wr.s.receivingYards)}`);
  const dt = top("defenseTotalTackles"); if (dt) L.push(`🛡️ ${dt.n} ${dt.s.defenseTotalTackles} tkl`);
  return { embeds: [{
    title: `${rk(t.rank)}${t.name} ${t.nickname || ""} (${t.record})`, url: d.site(`team/${t.team_key}`), color: t.user_controlled ? RED : BLUE,
    description: `${t.conference} · conf ${t.conference_record} · ${t.overall} OVR (${t.offense} OFF / ${t.defense} DEF) · ${"★".repeat(Math.round(t.prestige_stars || 0))} prestige`,
    fields: [
      { name: "Offense", value: `${f1(s.OffPointsPerGame)} pts/g · ${f1(s.OffYardsPerGame)} yds/g\n${f1(s.OffPassYardsPerGame)} pass · ${f1(s.OffRushYardsPerGame)} rush`, inline: true },
      { name: "Defense", value: `${f1(s.DefPointsPerGame)} pts/g · ${f1(s.DefYardsPerGame)} yds/g\n${s.DefSacks ?? 0} sacks · ${s.TurnoverTakeaways ?? 0} takeaways`, inline: true },
      { name: "Leaders", value: L.join("\n") || "—" },
    ],
  }] };
}

async function teamGames(d, q) {
  const st = await d.api("/standings"); const t = findTeam(st, q);
  if (!t) return {}; const sch = await d.api(`/teams/${t.team_key}/schedule`); return { t, sch: sch.data };
}

async function schedule(d, q) {
  const { t, sch } = await teamGames(d, q); if (!t) return { content: `No team found for **${q}**.` };
  const lines = sch.map((g) => {
    const at = g.location === "away" ? "@" : g.location === "neutral" ? "vs*" : "vs";
    const res = g.status === "completed" ? `**${g.outcome} ${g.team_score}-${g.opponent_score}**` : g.date || "TBD";
    return `\`${pad((g.displayed_week || "").replace("Week ", "Wk "), 6)}\` ${at} ${g.opponent}${g.matchup_type === "user_vs_user" ? " 🎮" : ""} · ${res}`;
  });
  return { embeds: [{ title: `${t.name} schedule · ${t.record}`, url: d.site(`team/${t.team_key}`), color: RED, description: lines.join("\n").slice(0, 4000) || "No games" }] };
}

async function boxScore(d, q) {
  const { t, sch } = await teamGames(d, q); if (!t) return { content: `No team found for **${q}**.` };
  const last = sch.filter((g) => g.status === "completed").sort((a, b) => b.week - a.week)[0];
  if (!last) return { content: `${t.name} hasn't played yet.` };
  const g = (await d.api(`/games/${last.game_key}`)).data, b = g.box_score;
  if (!b) return { content: `No box score for ${g.matchup} yet.` };
  const H = b.Home, A = b.Away, q4 = (x) => (x.Quarters || []).slice(0, 4);
  const line = [`${pad("", 6)}${["1", "2", "3", "4"].map((x) => lpad(x, 4)).join("")}${lpad("T", 5)}`, ...[A, H].map((x) => `${pad(x.Abbrev, 6)}${q4(x).map((v) => lpad(v, 4)).join("")}${lpad(x.Score, 5)}`)].join("\n");
  const s = (x, k) => x.Stats?.[k] ?? 0;
  const tbl = [`${pad("", 10)}${lpad(A.Abbrev, 7)}${lpad(H.Abbrev, 7)}`, ...[["Yards", "totalYardsGained"], ["Pass", "offPassYards"], ["Rush", "offRushYards"], ["Turnovers", "turnovers"]].map(([l, k]) => `${pad(l, 10)}${lpad(s(A, k), 7)}${lpad(s(H, k), 7)}`)].join("\n");
  const lead = (tk) => {
    const ps = b.Players.filter((p) => p.Team === tk), top = (k) => ps.filter((p) => p.Stats[k] > 0).sort((a, c) => c.Stats[k] - a.Stats[k])[0], o = [];
    const qb = top("passAttempts"); if (qb) o.push(`🎯 ${qb.Name} ${qb.Stats.passCompletion}/${qb.Stats.passAttempts}, ${qb.Stats.passYards}, ${qb.Stats.passTD} TD`);
    const rb = top("rushYards"); if (rb) o.push(`🏃 ${rb.Name} ${rb.Stats.rushAttempts}-${rb.Stats.rushYards}`);
    const wr = top("receivingYards"); if (wr) o.push(`🙌 ${wr.Name} ${wr.Stats.receiveReceptions}-${wr.Stats.receivingYards}`);
    return o.join("\n") || "—";
  };
  return { embeds: [{ title: `${g.result} · ${g.displayed_week}`, url: d.site(`game/${g.key}`), color: RED, description: "```\n" + line + "\n```",
    fields: [{ name: "Team stats", value: "```\n" + tbl + "\n```" }, { name: A.Abbrev, value: lead(g.away.team_key), inline: true }, { name: H.Abbrev, value: lead(g.home.team_key), inline: true }] }] };
}

async function standings(d, conf) {
  const st = await d.api("/standings");
  const confs = conf ? [conf] : ["ACC", "Big 12", "Big Ten", "SEC"];
  const wl = (r) => r.split("-").map(Number);
  const embeds = confs.map((c) => {
    const rows = st.data.filter((t) => t.conference === c).sort((a, b) => { const [aw, al] = wl(a.conference_record), [bw, bl] = wl(b.conference_record); return (bw - bl) - (aw - al) || b.wins - a.wins || a.losses - b.losses; });
    const lines = rows.map((t, i) => `\`${lpad(i + 1, 2)}\` ${t.user_controlled ? "**" : ""}${rk(t.rank)}${t.name}${t.user_controlled ? "** 🎮" : ""} · ${t.conference_record} conf · ${t.record}`);
    return { title: `${c} standings`, color: BLUE, description: lines.join("\n").slice(0, 4000) || "—" };
  });
  return { embeds };
}

async function top25(d) {
  const st = await d.api("/standings");
  const lines = st.data.filter((t) => t.rank > 0 && t.rank <= 25).sort((a, b) => a.rank - b.rank).map((t) => `\`${lpad(t.rank, 2)}\` ${t.user_controlled ? `**${t.name}** 🎮` : t.name} (${t.record})`);
  return { embeds: [{ title: `🏆 Top 25 · ${st.period?.season_text || ""}`, url: d.site("standings"), color: RED, description: lines.join("\n") }] };
}

async function leaders(d, cat, scope) {
  const { leaders: L, period } = await d.file("leaders.json");
  const rows = L[`${cat}:${scope}`] || [];
  const fmt = {
    passing: (p) => `${n0(p.v)} yds · ${p.s.passTD || 0} TD · ${p.s.passINT || 0} INT`, rushing: (p) => `${n0(p.v)} yds · ${p.s.rushTD || 0} TD`,
    receiving: (p) => `${p.s.receiveReceptions || 0}-${n0(p.v)} · ${p.s.receiveTouchdowns || 0} TD`, tackles: (p) => `${p.v} tkl`, sacks: (p) => `${p.v} sacks`, interceptions: (p) => `${p.v} INT`,
  }[cat] || ((p) => p.v);
  const lines = rows.map((p, i) => `\`${lpad(i + 1, 2)}\` [${p.n}](${d.site(`player/${p.k}`)}) · ${p.p} · ${p.tn} — ${fmt(p)}`);
  return { embeds: [{ title: `${cat[0].toUpperCase() + cat.slice(1)} leaders · ${scope === "league" ? "League teams" : "All FBS"} · ${period}`, url: d.site("stats/players"), color: GOLD, description: lines.join("\n") || "No data yet" }] };
}

// /rules: the one-page rules sheet (rendered from site/public/rules.md by tools/rules-card/render.mjs)
async function rulesSheet(env) {
  const site = (env.SITE_URL || "https://thedynastycfb.com").replace(/\/$/, "");
  const meta = await fetch(`${site}/rules/meta.json`, { cf: { cacheTtl: 300 } }).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  const q = meta.v ? `?v=${meta.v}` : "";
  return {
    embeds: [{ title: "TheDynasty · Rules & Guidelines", url: `${site}/#rules`, color: 0xc8102e, image: { url: `${site}/rules/rules.png${q}` } }],
    components: [{ type: 1, components: [
      { type: 2, style: 5, label: "PDF", url: `${site}/rules/rules.pdf${q}` },
      { type: 2, style: 5, label: "Rules page", url: `${site}/#rules` }] }],
  };
}

async function rta(d) {
  const m = await d.api("/members");
  const ready = m.data.filter((x) => x.ready_to_advance).length;
  const lines = [...m.data].sort((a, b) => a.ready_to_advance - b.ready_to_advance || a.team_name.localeCompare(b.team_name))
    .map((x) => `${x.ready_to_advance ? "🟢" : "🔴"} **${x.team_name}** · ${x.user_name} · ${x.game_result === "---" ? `⏳ vs ${x.opponent}` : `✅ ${x.game_result}`}${x.auto_pilot !== "Off" ? " · 🤖" : ""}`);
  return { embeds: [{ title: `Ready to advance: ${ready}/${m.data.length} · ${m.period?.season_text || ""}`, color: ready === m.data.length ? GREEN : RED, description: lines.join("\n").slice(0, 4000) }] };
}


/* ---------------- Coaching carousel (commish only: the command needs Manage Server) ----------------
   The game assigns coaching jobs without the API showing it until the move is final, so Badmin logs it here:
   /carousel action:hired coach:<gamertag> school:<school>. The sync turns it into a "leaving" story and Temperature
   reacts; once the API shows the coach at the new school, the official move story takes over. KV: car:<coach>. */
async function carousel(i, d, env) {
  if (!env.PICKS) return { content: "Carousel storage isn't set up yet." };
  const action = opt(i, "action") || "hired", coachQ = String(opt(i, "coach") || "").trim(), schoolQ = String(opt(i, "school") || "").trim();
  const k = `car:${norm(coachQ).replace(/ /g, "")}`;
  if (action === "clear") { await env.PICKS.delete(k); return { content: `🧹 Cleared the carousel entry for **${coachQ}**.` }; }
  const [st, mem] = await Promise.all([d.api("/standings"), d.api("/members")]);
  const to = findTeam(st, schoolQ); if (!to) return { content: `Couldn't find a school called "${schoolQ}".` };
  const cfg = await fetch("https://raw.githubusercontent.com/pirateflag23/dynasty-site/main/discord.config.json", { cf: { cacheTtl: 300 } }).then((r) => r.json()).catch(() => ({}));
  const dn = Object.entries(cfg.coaches || {}).find(([, g]) => norm(g) === norm(coachQ)); // Discord name -> school
  const m = mem.data.find((x) => norm(x.user_name) === norm(coachQ)) || (dn ? mem.data.find((x) => x.team_name === dn[0]) : null);
  const from = m ? st.data.find((t) => t.team_key === m.team_key) : null;
  if (from && from.team_key === to.team_key) return { content: `${coachQ} already coaches ${to.name}.` };
  const by = i.member?.nick || i.member?.user?.global_name || i.member?.user?.username || "commish";
  const entry = { coach: coachQ, gamertag: m?.user_name || coachQ, action, to: to.team_key, to_name: to.name, from: from?.team_key || null, from_name: from?.name || null, at: new Date().toISOString(), by };
  await env.PICKS.put(k, JSON.stringify(entry), { expirationTtl: 120 * 86400 });
  const rec = (t) => (t ? `${rk(t.rank)}${t.name} (${t.record})` : "");
  return { content: `🚨 **BREAKING:** **${coachQ}** is leaving ${from ? rec(from) : "his program"} to take the head coaching job at **${rec(to)}**.\nIt becomes official on the site once the dynasty finalizes the move.`, allowed_mentions: { parse: [] } };
}
async function carouselDump(env) {
  const out = [];
  if (env.PICKS) { let cursor; do { const l = await env.PICKS.list({ prefix: "car:", cursor }); for (const k of l.keys) { const v = await env.PICKS.get(k.name, "json"); if (v) out.push(v); } cursor = l.list_complete ? null : l.cursor; } while (cursor); }
  return new Response(JSON.stringify({ entries: out }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}


/* ---------------- autocomplete (school / coach / team options) ----------------
   Discord asks while the user types and needs an answer within 3 s, so the lists come from Cloudflare's edge cache (1 h). */
async function cachedJson(url, init, ttl = 3600) {
  const cache = caches.default, key = new Request("https://cache.td/" + encodeURIComponent(url));
  const hit = await cache.match(key); if (hit) return hit.json();
  const r = await fetch(url, init); if (!r.ok) throw new Error(String(r.status));
  const j = await r.json();
  await cache.put(key, new Response(JSON.stringify(j), { headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${ttl}` } }));
  return j;
}
async function autocomplete(i, env) {
  const focused = (i.data.options || []).find((o) => o.focused); if (!focused) return [];
  const q = norm(focused.value || ""), auth = { headers: { Authorization: `Bearer ${env.DYNASTY_API_KEY}` } };
  const rank = (list) => list.filter((n) => !q || norm(n).includes(q)).sort((a, b) => (norm(b).startsWith(q) - norm(a).startsWith(q)) || a.localeCompare(b)).slice(0, 25).map((n) => ({ name: n, value: n }));
  if (focused.name === "coach") {
    const [mem, cfg] = await Promise.all([cachedJson(`${API}/members`, auth, 600), cachedJson("https://raw.githubusercontent.com/pirateflag23/dynasty-site/main/discord.config.json", {}, 600).catch(() => ({}))]);
    return rank([...new Set([...Object.values(cfg.coaches || {}), ...mem.data.map((m) => m.user_name).filter((n) => n && n !== "CPU")])]);
  }
  const st = await cachedJson(`${API}/standings`, auth);
  return rank(st.data.map((t) => t.name));
}
