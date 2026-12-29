// #game-streams alerts: when a league coach goes live on Twitch or YouTube with the keyword ("TheDynasty")
// in the stream title, TD posts an embed card in #game-streams. When the stream ends, the same post is
// edited to "Ended" with a link to the VOD. No pings.
//
// Runs from its own odl-dispatch cron (odd minutes, so every 2 minutes) to keep its own subrequest budget.
// Roster + settings: streamers.json at the repo root (re-read every few minutes; no redeploy needed).
// Secrets on odl-dispatch: TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, YT_API_KEY, DISCORD_BOT_TOKEN. KV binding GREETER.
// Either platform is skipped if its keys are missing.
//
// KV (shared, capped writes): streams:live (posted streams) is written only when something changes;
// streams:twitch_token about every 60 days; streams:yt_ids only when a new @handle is resolved.

import { markStarted } from "./ready.js";

const RAW = "https://raw.githubusercontent.com/pirateflag23/dynasty-site/main/streamers.json";
const LOGO_BASE = "https://dynasty-proxy.jw1388954.workers.dev";
const DC = "https://discord.com/api/v10";
const GRACE_MS = 4 * 60e3;          // a Twitch stream must be gone this long before it's called ended (covers quick reconnects)
const MAX_AGE_MS = 18 * 3600e3;     // forget anything older than this, ended or not
const COLOR = { twitch: 0x9146ff, youtube: 0xff0000, ended: 0x4f545c, live: 0xcc0000 }; // live cards wear TheDynasty red
const SITE = "https://thedynastycfb.com";
const BRAND_ICON = `${SITE}/logo.png`;
const GOTW_URL = "https://pirateflag23.github.io/dynasty-site/data/gotw.json";
const NAME = { twitch: "Twitch", youtube: "YouTube" };

const kvGet = async (env, k, d) => { try { return (await env.GREETER.get(k, "json")) ?? d; } catch { return d; } };
const kvPut = (env, k, v, ttl) => env.GREETER.put(k, JSON.stringify(v), ttl ? { expirationTtl: ttl } : undefined);

async function dc(env, method, path, body) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(DC + path, { method, body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json", "User-Agent": "DiscordBot (https://thedynastycfb.com, 1.0) TD" } });
    if (r.status === 429) { const j = await r.json().catch(() => ({})); await new Promise((s) => setTimeout(s, (j.retry_after || 1) * 1000 + 100)); continue; }
    if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${await r.text()}`);
    return r.status === 204 ? null : r.json();
  }
  throw new Error(`${method} ${path} rate limited`);
}

// ---------- Twitch ----------
async function twitchToken(env, fresh = false) {
  const t = fresh ? null : await kvGet(env, "streams:twitch_token", null);
  if (t && t.exp > Date.now() + 3600e3) return t.token;
  const r = await fetch("https://id.twitch.tv/oauth2/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.TWITCH_CLIENT_ID, client_secret: env.TWITCH_CLIENT_SECRET, grant_type: "client_credentials" }) });
  if (!r.ok) throw new Error(`twitch token ${r.status} ${await r.text()}`);
  const j = await r.json();
  await kvPut(env, "streams:twitch_token", { token: j.access_token, exp: Date.now() + j.expires_in * 1000 });
  return j.access_token;
}

async function helix(env, path) {
  for (let fresh = false; ; fresh = true) {
    const r = await fetch("https://api.twitch.tv/helix" + path, { headers: { "Client-Id": env.TWITCH_CLIENT_ID, Authorization: `Bearer ${await twitchToken(env, fresh)}` } });
    if (r.status === 401 && !fresh) continue; // token revoked/expired early: get a new one once
    if (!r.ok) throw new Error(`helix ${path.split("?")[0]} ${r.status} ${await r.text()}`);
    return r.json();
  }
}

async function twitchLive(env, logins) {
  const out = [];
  for (let i = 0; i < logins.length; i += 100) {
    const q = logins.slice(i, i + 100).map((l) => `user_login=${encodeURIComponent(l)}`).join("&");
    const j = await helix(env, `/streams?first=100&type=live&${q}`);
    for (const s of j.data || []) out.push({
      key: `tw:${s.id}`, platform: "twitch", who: s.user_login.toLowerCase(), userId: s.user_id, title: s.title || "",
      started: s.started_at, url: `https://www.twitch.tv/${s.user_login}`,
      image: s.thumbnail_url ? s.thumbnail_url.replace("{width}", "1280").replace("{height}", "720") + `?t=${Math.floor(Date.now() / 60e3)}` : "",
    });
  }
  return out;
}

async function twitchVod(env, st) {
  try {
    const j = await helix(env, `/videos?user_id=${st.userId}&type=archive&first=1`);
    const v = j.data?.[0];
    if (v && Date.parse(v.created_at) >= Date.parse(st.started) - 10 * 60e3) return v.url;
  } catch (e) { console.error("streams vod", String(e)); }
  return null;
}

// ---------- YouTube ----------
const ytKey = (h) => h.trim().replace(/^https?:\/\/[^/]+\//, "").replace(/[?#].*$/, "").replace(/\/.*$/, "").toLowerCase();

async function ytChannelIds(env, handles) {
  const map = await kvGet(env, "streams:yt_ids", {});
  let added = false;
  for (const raw of handles) {
    const h = ytKey(raw);
    if (map[h]) continue;
    if (/^uc[\w-]{22}$/i.test(raw.trim())) { map[h] = raw.trim(); added = true; continue; }
    const r = await fetch(`https://www.googleapis.com/youtube/v3/channels?part=id&forHandle=${encodeURIComponent(h.startsWith("@") ? h : "@" + h)}&key=${env.YT_API_KEY}`);
    if (!r.ok) { console.error("streams yt handle", h, r.status, await r.text()); continue; }
    const id = (await r.json()).items?.[0]?.id;
    if (id) { map[h] = id; added = true; } else console.error("streams yt handle not found", h);
  }
  if (added) await kvPut(env, "streams:yt_ids", map);
  return map;
}

// Newest few uploads/streams from the channel's public feed (no API quota).
async function ytRecent(channelId) {
  try {
    const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`);
    if (!r.ok) return [];
    return [...(await r.text()).matchAll(/<yt:videoId>([\w-]{11})<\/yt:videoId>/g)].slice(0, 4).map((m) => m[1]);
  } catch { return []; }
}

// The channel's /live page points (canonical link) at the current live or scheduled stream; no API quota.
// Catches streams the feed hasn't listed yet. Works with an @handle or a UC… id.
async function ytLivePage(ref) {
  try {
    const path = /^uc[\w-]{22}$/i.test(ref) ? `channel/${ref}` : (ref.startsWith("@") ? ref : "@" + ref);
    const r = await fetch(`https://www.youtube.com/${path}/live`, { headers: { "Accept-Language": "en-US,en;q=0.9", "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36", Cookie: "CONSENT=YES+1" } });
    if (!r.ok) return [];
    const html = await r.text();
    const m = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/) || html.match(/"videoDetails":\{"videoId":"([\w-]{11})"[^}]*"isLive":true/);
    return m ? [m[1]] : [];
  } catch { return []; }
}

// videos.list costs 1 quota unit per call of up to 50 ids.
async function ytVideos(env, ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const r = await fetch(`https://www.googleapis.com/youtube/v3/videos?part=snippet,liveStreamingDetails&id=${ids.slice(i, i + 50).join(",")}&key=${env.YT_API_KEY}`);
    if (!r.ok) throw new Error(`yt videos ${r.status} ${await r.text()}`);
    out.push(...((await r.json()).items || []));
  }
  return out;
}

const ytStream = (v) => {
  const t = v.snippet.thumbnails || {};
  return { key: `yt:${v.id}`, platform: "youtube", who: v.snippet.channelId, title: v.snippet.title || "",
    started: v.liveStreamingDetails?.actualStartTime || new Date().toISOString(), url: `https://www.youtube.com/watch?v=${v.id}`,
    image: (t.maxres || t.standard || t.high || t.medium || {}).url || "" };
};

// ---------- league game for a stream ----------
// The streamer's next unplayed game (the one they're playing now): "Week 1 · #4 Georgia at #6 Miami", plus a GOTW flag.
async function gameFor(team) {
  try {
    const [sch, gotw] = await Promise.all([
      fetch(`${LOGO_BASE}/v1/schedule`).then((r) => (r.ok ? r.json() : null)),
      fetch(GOTW_URL, { cf: { cacheTtl: 300 } }).then((r) => (r.ok ? r.json() : {})).catch(() => ({})),
    ]);
    const t = team.toLowerCase(), mine = (g) => [g.home?.team, g.away?.team].some((n) => String(n).toLowerCase() === t);
    const g = (sch?.data || []).filter((x) => !x.played && mine(x)).sort((a, b) => a.week - b.week)[0];
    if (!g) return null;
    const matchup = String(g.matchup || `${g.away.team} at ${g.home.team}`).replace(/(^|\bat )(\d{1,2}) /g, "$1#$2 ");
    return { key: g.key, week: g.displayed_week || `Week ${g.week}`, matchup, gotw: !!gotw?.[g.key] };
  } catch { return null; }
}

// TD Sportsbook: a coach going live for his game locks betting on it right away (and counts as proof it was played)
async function bookLock(env, game) {
  if (!game || !env.DISCORD_BOT_TOKEN) return;
  const key = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("td-book:" + env.DISCORD_BOT_TOKEN)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  await fetch("https://thedynastycfb.com/api/book/lock", { method: "POST", headers: { "x-book-key": key, "content-type": "application/json" },
    body: JSON.stringify({ game: String(game), stream: true }) }).catch(() => {});
}

// ---------- Discord card ----------
let logoCache = null;
async function logoFor(team) {
  if (!logoCache) { try { const r = await fetch(`${LOGO_BASE}/logos`); logoCache = r.ok ? await r.json() : {}; } catch { logoCache = {}; } }
  const name = Object.keys(logoCache).find((n) => n.toLowerCase() === team.toLowerCase());
  return name ? `${LOGO_BASE}/logo/${encodeURIComponent(name)}?v=${logoCache[name]}` : "";
}

const dur = (a, b) => { const m = Math.max(0, Math.round((b - Date.parse(a)) / 60e3)); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`; };

async function card(st, ended, link, now) {
  const logo = await logoFor(st.team);
  return {
    embeds: [{
      author: { name: `${st.coach} · ${st.team}`, ...(logo ? { icon_url: logo } : {}) },
      title: st.title.slice(0, 256), url: link || st.url,
      description: [
        ended ? `Stream ended · ${dur(st.started, now)}` : `🔴 **LIVE** on ${NAME[st.platform]}`,
        st.game ? `**${st.game.week} · ${st.game.matchup}**` : "",
        st.game?.gotw ? "⭐ **GAME OF THE WEEK**" : "",
      ].filter(Boolean).join("\n"),
      color: ended ? COLOR.ended : COLOR.live,
      ...(logo ? { thumbnail: { url: logo } } : {}),
      ...(!ended && st.image ? { image: { url: st.image } } : {}),
      footer: { text: `TheDynasty · ${NAME[st.platform]}${ended ? " · Ended" : ""}`, icon_url: BRAND_ICON },
      timestamp: st.started,
    }],
    components: [{ type: 1, components: [{ type: 2, style: 5, label: ended ? (link ? "Watch VOD" : "Channel") : "Watch", url: link || st.url },
      ...(st.game ? [{ type: 2, style: 5, label: "Game page", url: `${SITE}/#game/${st.game.key}` }] : [])] }],
    allowed_mentions: { parse: [] },
  };
}

// ---------- main ----------
export async function runStreams(env, now = Date.now(), { dry = false } = {}) {
  if (!env.DISCORD_BOT_TOKEN || !env.GREETER) return { ok: false, why: "needs DISCORD_BOT_TOKEN and KV GREETER" };
  const cr = await fetch(`${RAW}?t=${Math.floor(now / 300e3)}`);
  if (!cr.ok) return { ok: false, why: `streamers.json ${cr.status}` };
  const cfg = await cr.json();
  if (cfg.paused || !cfg.channel_id) return { ok: true, paused: true };
  // spaces/punctuation don't matter: "The Dynasty", "the-dynasty" and "TheDynasty" all count
  const squash = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const kw = squash(cfg.keyword || "thedynasty");
  const hit = (t) => squash(t).includes(kw);
  const roster = cfg.streamers || [];

  const state = await kvGet(env, "streams:live", {});
  const live = new Map();
  const checked = { twitch: false, youtube: false };
  const ytDone = new Set(); // posted YouTube ids confirmed finished
  let ytGoneReset = false;
  const errors = [];

  // Twitch
  const byLogin = new Map(roster.filter((s) => s.twitch).map((s) => [s.twitch.trim().toLowerCase(), s]));
  if (byLogin.size && env.TWITCH_CLIENT_ID && env.TWITCH_CLIENT_SECRET) {
    try {
      for (const s of await twitchLive(env, [...byLogin.keys()])) { const p = byLogin.get(s.who); if (p) live.set(s.key, { ...s, team: p.team, coach: p.coach }); }
      checked.twitch = true;
    } catch (e) { errors.push(String(e)); }
  }

  // YouTube
  const ytRoster = roster.filter((s) => s.youtube);
  if (ytRoster.length && env.YT_API_KEY) {
    try {
      const ids = await ytChannelIds(env, ytRoster.map((s) => s.youtube));
      const byChan = new Map(ytRoster.map((s) => [ids[ytKey(s.youtube)], s]).filter(([id]) => id));
      const missing = ytRoster.filter((s) => !ids[ytKey(s.youtube)]).map((s) => s.youtube);
      if (missing.length) errors.push(`YouTube channel not found for: ${missing.join(", ")}`);
      const recent = (await Promise.all([
        ...[...byChan.keys()].map(ytRecent),
        ...ytRoster.map((s) => ytLivePage(ids[ytKey(s.youtube)] || ytKey(s.youtube))),
      ])).flat();
      const posted = Object.keys(state).filter((k) => k.startsWith("yt:") && !state[k].ended).map((k) => k.slice(3));
      const vids = await ytVideos(env, [...new Set([...recent, ...posted])]);
      for (const v of vids) {
        const p = byChan.get(v.snippet.channelId);
        if (v.snippet.liveBroadcastContent === "live" && p) live.set(`yt:${v.id}`, { ...ytStream(v), team: p.team, coach: p.coach });
        else if (state[`yt:${v.id}`] && (v.liveStreamingDetails?.actualEndTime || v.snippet.liveBroadcastContent === "none")) ytDone.add(`yt:${v.id}`);
      }
      // a posted video that vanished (deleted/private) counts as finished too
      // (videos.list sometimes drops a live video for one check, so it has to be missing twice in a row)
      for (const id of posted) {
        const st = state[`yt:${id}`];
        if (vids.some((v) => v.id === id)) { if (st?.gone) { delete st.gone; ytGoneReset = true; } }
        else if (st && !st.ended) { if (st.gone) ytDone.add(`yt:${id}`); else { st.gone = 1; ytGoneReset = true; } }
      }
      checked.youtube = true;
    } catch (e) { errors.push(String(e)); }
  }

  if (dry) return { ok: !errors.length, dry: true, checked, errors, keyword: kw, youtube_channels: ytRoster.length,
    live: [...live.values()].map((s) => ({ team: s.team, coach: s.coach, platform: s.platform, title: s.title, url: s.url, posts: hit(s.title) || !!state[s.key] })),
    posted: Object.values(state).filter((s) => !s.ended).map((s) => ({ team: s.team, platform: s.platform, title: s.title, missing: !!s.missing })) };

  let changed = ytGoneReset;
  const out = [];

  // New streams with the keyword → post. (A posted stream stays posted even if the keyword is later removed.)
  for (const [key, s] of live) {
    const st = state[key];
    if (st) { if (st.missing) { delete st.missing; changed = true; } continue; } // already posted (or ended): never post the same stream twice
    if (!hit(s.title)) continue;
    try {
      s.game = await gameFor(s.team);
      const msg = await dc(env, "POST", `/channels/${cfg.channel_id}/messages`, await card(s, false, null, now));
      state[key] = { msg: msg.id, team: s.team, coach: s.coach, platform: s.platform, title: s.title, url: s.url, started: s.started, ...(s.userId ? { userId: s.userId } : {}), ...(s.game ? { game: s.game } : {}) };
      changed = true; out.push(`live ${s.team}`);
      await bookLock(env, s.game?.key);
      await markStarted(env, s.game?.key).catch((e) => errors.push(`✅ ${e}`)); // ✅ on its scheduling post
    } catch (e) { errors.push(String(e)); }
  }

  // Posted streams no longer live → edit to Ended.
  for (const [key, st] of Object.entries(state)) {
    const tooOld = now - Date.parse(st.started) > MAX_AGE_MS;
    if (st.ended) { if (tooOld) { delete state[key]; changed = true; } continue; } // ended ids stay remembered until they age out
    if (live.has(key)) continue;
    let over = tooOld || ytDone.has(key);
    if (!over && st.platform === "twitch" && checked.twitch) {
      if (!st.missing) { st.missing = now; changed = true; continue; }
      over = now - st.missing >= GRACE_MS;
    }
    if (!over) continue;
    try {
      const link = st.platform === "twitch" ? await twitchVod(env, st) : st.url;
      await dc(env, "PATCH", `/channels/${cfg.channel_id}/messages/${st.msg}`, await card(st, true, link, st.missing || now));
      out.push(`ended ${st.team}`);
    } catch (e) { if (!/-> 404/.test(String(e))) { errors.push(String(e)); if (!tooOld) continue; } } // 404: post was deleted; drop it
    // Keep the id (marked ended) so a stream YouTube/Twitch briefly reports as live again isn't re-posted as new.
    if (tooOld) delete state[key]; else { state[key] = { ...st, ended: now }; delete state[key].missing; delete state[key].gone; }
    changed = true;
  }

  if (changed) await kvPut(env, "streams:live", state, 2 * 86400);
  return { ok: !errors.length, checked, posted: out, watching: Object.keys(state).length, errors };
}
