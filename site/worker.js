// thedynastycfb.com — serves the static site (./public) and a small API for the
// Breakaway arcade game's league-wide leaderboard.
//
//   GET  /api/breakaway/scores  -> { top: [{ name, yards, tds, t }], runs }
//   POST /api/breakaway/scores  { name, yards, tds, ms } -> { ok, rank, best, prevBest, newBest, top, runs }
//
// ...and Ball Knower University (trivia) at /api/bku/scores:
//   GET  -> { top: [{ name, points, correct, t }], runs }
//   POST { name, points, correct, ms } -> { ok, rank, best, prevBest, newBest, top, runs }
//
// ...and the hidden /alert page (live score cards posted to #general by TD):
//   POST /api/alert  multipart { data: {"game","text","by"}, card: PNG }  -> { ok, replaced }
//   GET  /api/alert/logo?n=<team>&v=<ver>  -> the team logo, same-origin so the page can draw it on a canvas
// Needs the DISCORD_BOT_TOKEN secret (set by deploy-site.yml).
//
// Scores live in one SQLite-backed Durable Object (no KV/D1 setup needed).
// The board keeps each name's best run (names are matched case-insensitively).

import { DurableObject } from "cloudflare:workers";
import { BookStore, BOOK_PATH } from "./book.js";
import { SocialStore, SOCIAL_PATH } from "./social.js";
export { BookStore, SocialStore };

const API_PATH = "/api/breakaway/scores";
const TOP_N = 25;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

export class Leaderboard extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS best (name_key TEXT PRIMARY KEY, name TEXT NOT NULL, yards INTEGER NOT NULL, tds INTEGER NOT NULL, t INTEGER NOT NULL)"
    );
    this.sql.exec("CREATE TABLE IF NOT EXISTS stats (k TEXT PRIMARY KEY, v INTEGER NOT NULL)");
    this.lastByIp = new Map();
  }

  top() {
    return this.sql
      .exec("SELECT name, yards, tds, t FROM best ORDER BY yards DESC, t ASC LIMIT ?", TOP_N)
      .toArray();
  }

  runs() {
    const r = this.sql.exec("SELECT v FROM stats WHERE k = 'runs'").toArray();
    return r.length ? r[0].v : 0;
  }

  async fetch(request) {
    if (request.method === "GET") return json({ top: this.top(), runs: this.runs() });
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);

    // light flood protection: one submission per IP every 3 seconds
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const now = Date.now();
    if ((this.lastByIp.get(ip) || 0) > now - 3000) return json({ error: "slow down" }, 429);
    this.lastByIp.set(ip, now);
    if (this.lastByIp.size > 5000) this.lastByIp.clear();

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "bad json" }, 400);
    }

    const name = String(body.name || "")
      .replace(/[\u0000-\u001f\u007f<>]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 14);
    const yards = Math.floor(Number(body.yards));
    const tds = Math.floor(Number(body.tds));
    const ms = Number(body.ms);

    if (!name) return json({ error: "name required" }, 400);
    if (!Number.isFinite(yards) || yards < 0 || yards > 100000) return json({ error: "bad yards" }, 400);
    if (!Number.isFinite(ms) || ms <= 0) return json({ error: "bad time" }, 400);
    // top speed in the game is 40 yds/sec, so a run can't gain more than that per second played
    if (yards > (ms / 1000) * 41 + 5) return json({ error: "run rejected" }, 400);
    const maxTds = yards + 20 >= 100 ? Math.floor((yards + 20 - 100) / 110) + 1 : 0;
    if (!Number.isFinite(tds) || tds < 0 || tds > maxTds) return json({ error: "bad touchdowns" }, 400);

    const key = name.toLowerCase();
    const prev = this.sql.exec("SELECT yards FROM best WHERE name_key = ?", key).toArray();
    const prevBest = prev.length ? prev[0].yards : 0;

    this.sql.exec(
      `INSERT INTO best (name_key, name, yards, tds, t) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(name_key) DO UPDATE SET name = excluded.name, yards = excluded.yards, tds = excluded.tds, t = excluded.t
       WHERE excluded.yards > best.yards`,
      key, name, yards, tds, now
    );
    this.sql.exec(
      "INSERT INTO stats (k, v) VALUES ('runs', 1) ON CONFLICT(k) DO UPDATE SET v = v + 1"
    );

    const best = Math.max(prevBest, yards);
    const rank = this.sql.exec("SELECT COUNT(*) AS c FROM best WHERE yards > ?", best).one().c + 1;
    return json({ ok: true, rank, best, prevBest, newBest: yards > prevBest, top: this.top(), runs: this.runs() });
  }
}

// Ball Knower University: best exam per name, ranked by points.
const BKU_PATH = "/api/bku/scores";
export class TriviaBoard extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS best (name_key TEXT PRIMARY KEY, name TEXT NOT NULL, points INTEGER NOT NULL, correct INTEGER NOT NULL, t INTEGER NOT NULL)"
    );
    this.sql.exec("CREATE TABLE IF NOT EXISTS stats (k TEXT PRIMARY KEY, v INTEGER NOT NULL)");
    this.lastByIp = new Map();
  }

  top() {
    return this.sql
      .exec("SELECT name, points, correct, t FROM best ORDER BY points DESC, t ASC LIMIT ?", TOP_N)
      .toArray();
  }

  runs() {
    const r = this.sql.exec("SELECT v FROM stats WHERE k = 'runs'").toArray();
    return r.length ? r[0].v : 0;
  }

  async fetch(request) {
    if (request.method === "GET") return json({ top: this.top(), runs: this.runs() });
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const now = Date.now();
    if ((this.lastByIp.get(ip) || 0) > now - 3000) return json({ error: "slow down" }, 429);
    this.lastByIp.set(ip, now);
    if (this.lastByIp.size > 5000) this.lastByIp.clear();

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "bad json" }, 400);
    }

    const name = String(body.name || "")
      .replace(/[\u0000-\u001f\u007f<>]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 14);
    const points = Math.floor(Number(body.points));
    const correct = Math.floor(Number(body.correct));
    const ms = Number(body.ms);

    if (!name) return json({ error: "name required" }, 400);
    if (!Number.isFinite(correct) || correct < 0 || correct > 2000) return json({ error: "bad correct" }, 400);
    // each right answer is worth 100-1000 points
    if (!Number.isFinite(points) || points < correct * 100 || points > correct * 1000) return json({ error: "bad points" }, 400);
    // every question shows a ~0.75s result before the next one, so a run can't go faster than that
    if (!Number.isFinite(ms) || ms <= 0 || ms < correct * 700) return json({ error: "run rejected" }, 400);

    const key = name.toLowerCase();
    const prev = this.sql.exec("SELECT points FROM best WHERE name_key = ?", key).toArray();
    const prevBest = prev.length ? prev[0].points : 0;

    this.sql.exec(
      `INSERT INTO best (name_key, name, points, correct, t) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(name_key) DO UPDATE SET name = excluded.name, points = excluded.points, correct = excluded.correct, t = excluded.t
       WHERE excluded.points > best.points`,
      key, name, points, correct, now
    );
    this.sql.exec("INSERT INTO stats (k, v) VALUES ('runs', 1) ON CONFLICT(k) DO UPDATE SET v = v + 1");

    const best = Math.max(prevBest, points);
    const rank = this.sql.exec("SELECT COUNT(*) AS c FROM best WHERE points > ?", best).one().c + 1;
    return json({ ok: true, rank, best, prevBest, newBest: points > prevBest, top: this.top(), runs: this.runs() });
  }
}

// Live score alerts: one card per game in #general. A new update for the same game deletes the
// previous card and posts the new one at the bottom, so the channel stays clean and people still see it.
const ALERT_PATH = "/api/alert";
const ALERT_CHANNEL = "general";
const GUILD = "1569397791313232013";
const LOGO_BASE = "https://dynasty-proxy.jw1388954.workers.dev/logo/";
const DC = "https://discord.com/api/v10";
export class AlertBoard extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS cards (game TEXT PRIMARY KEY, msg TEXT NOT NULL, t INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    this.lastByIp = new Map();
  }
  async dc(method, path, body, form) {
    const r = await fetch(DC + path, { method, body: form || (body ? JSON.stringify(body) : undefined),
      headers: { Authorization: `Bot ${this.env.DISCORD_BOT_TOKEN}`, "User-Agent": "DiscordBot (https://thedynastycfb.com, 1.0) TD", ...(form ? {} : { "Content-Type": "application/json" }) } });
    if (!r.ok) throw new Error(`Discord ${r.status} ${(await r.text()).slice(0, 160)}`);
    return r.status === 204 ? null : r.json();
  }
  async channel() {
    const c = this.sql.exec("SELECT v FROM kv WHERE k = ?", "channel:" + ALERT_CHANNEL).toArray()[0]?.v;
    if (c) return c;
    const ch = (await this.dc("GET", `/guilds/${GUILD}/channels`)).find((x) => x.type === 0 && x.name.toLowerCase() === ALERT_CHANNEL);
    if (!ch) throw new Error(`#${ALERT_CHANNEL} not found`);
    this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", "channel:" + ALERT_CHANNEL, ch.id);
    return ch.id;
  }
  async fetch(request) {
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
    if (!this.env.DISCORD_BOT_TOKEN) return json({ error: "TD isn't connected yet" }, 503);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const now = Date.now();
    if ((this.lastByIp.get(ip) || 0) > now - 15000) return json({ error: "wait a few seconds between posts" }, 429);
    let form;
    try { form = await request.formData(); } catch { return json({ error: "bad form" }, 400); }
    let d; try { d = JSON.parse(form.get("data") || "{}"); } catch { return json({ error: "bad data" }, 400); }
    const card = form.get("card");
    const game = String(d.game || "").replace(/\D/g, "").slice(0, 20);
    const text = String(d.text || "").replace(/[\u0000-\u001f<>@]/g, "").slice(0, 300);
    if (!game || !text) return json({ error: "pick a game and score" }, 400);
    if (!card || typeof card === "string" || card.size > 3_000_000) return json({ error: "card image missing" }, 400);
    const prev = this.sql.exec("SELECT msg, t FROM cards WHERE game = ?", game).toArray()[0];
    if (prev && prev.t > now - 30000) return json({ error: "this game was just updated, try again in a moment" }, 429);
    this.lastByIp.set(ip, now);
    if (this.lastByIp.size > 5000) this.lastByIp.clear();
    try {
      const ch = await this.channel();
      const out = new FormData();
      out.append("payload_json", JSON.stringify({ content: text, allowed_mentions: { parse: [] },
        embeds: [{ color: 0xcc0000, image: { url: "attachment://live.png" } }], attachments: [{ id: 0, filename: "live.png" }] }));
      out.append("files[0]", new Blob([await card.arrayBuffer()], { type: "image/png" }), "live.png");
      const m = await this.dc("POST", `/channels/${ch}/messages`, null, out);
      this.sql.exec("INSERT OR REPLACE INTO cards (game, msg, t) VALUES (?, ?, ?)", game, m.id, now);
      let replaced = false;
      if (prev) await this.dc("DELETE", `/channels/${ch}/messages/${prev.msg}`).then(() => (replaced = true)).catch(() => {});
      this.sql.exec("DELETE FROM cards WHERE t < ?", now - 7 * 864e5);
      return json({ ok: true, replaced });
    } catch (e) {
      if (/Unknown Channel|10003/.test(String(e))) this.sql.exec("DELETE FROM kv WHERE k LIKE 'channel%'");
      return json({ error: String(e.message || e).slice(0, 200) }, 502);
    }
  }
}

// Highlight clips: coaches send clips privately (/clips page here, or /clip in Discord via odl-bot);
// they land in the R2 bucket td-clips, and only Matt sees them at /clips/inbox (passcode).
const CLIPS_PATH = "/api/clips";
const CLIPS_PASS_SHA256 = "612753126afd068c129b325f71e0d108f6d6d40852b1b6d7237bf0f123390db3"; // sha256 of the inbox passcode (the passcode itself is not in the repo)
const CLIP_MAX = 100 * 1024 * 1024; // Workers request body limit
const clipHits = new Map();
const sha256 = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const clipClean = (s, n) => String(s || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, n);
async function clips(request, env, url) {
  if (!env.CLIPS) return json({ error: "Clip storage isn't set up yet (R2 bucket td-clips)." }, 503);
  const authed = async () => (await sha256(request.headers.get("x-clips-key") || url.searchParams.get("k") || "")) === CLIPS_PASS_SHA256;
  const sub = url.pathname.slice(CLIPS_PATH.length);
  // upload: POST /api/clips?team=&note=&name=  body = the video file
  if (sub === "" && request.method === "POST") {
    const len = Number(request.headers.get("content-length") || 0);
    const type = request.headers.get("content-type") || "";
    if (!/^video\//.test(type)) return json({ error: "Videos only" }, 415);
    if (!len) return json({ error: "Empty file" }, 400);
    if (len > CLIP_MAX) return json({ error: "That clip is over 100 MB. Trim it or lower the quality and try again." }, 413);
    const ip = request.headers.get("CF-Connecting-IP") || "?", now = Date.now();
    const hits = (clipHits.get(ip) || []).filter((t) => t > now - 3600e3);
    if (hits.length >= 40) return json({ error: "Too many uploads this hour, try again later" }, 429);
    hits.push(now); clipHits.set(ip, hits); if (clipHits.size > 5000) clipHits.clear();
    const name = clipClean(url.searchParams.get("name"), 120) || "clip.mp4";
    const key = `${new Date(now).toISOString().slice(0, 10)}/${now}-${Math.random().toString(36).slice(2, 7)}-${name.replace(/[^\w.-]+/g, "_")}`;
    const { readable, writable } = new FixedLengthStream(len);
    const pipe = request.body.pipeTo(writable);
    await env.CLIPS.put(key, readable, { httpMetadata: { contentType: type },
      customMetadata: { team: clipClean(url.searchParams.get("team"), 40), note: clipClean(url.searchParams.get("note"), 200), from: "site", file: name } });
    await pipe;
    return json({ ok: true });
  }
  if (!(await authed())) return json({ error: "Wrong passcode" }, 401);
  if (sub === "" && request.method === "GET") {
    const out = []; let cursor;
    do {
      const l = await env.CLIPS.list({ cursor, limit: 1000, include: ["customMetadata", "httpMetadata"] });
      for (const o of l.objects) out.push({ key: o.key, size: o.size, at: o.uploaded, type: o.httpMetadata?.contentType, ...o.customMetadata });
      cursor = l.truncated ? l.cursor : null;
    } while (cursor);
    return json({ clips: out.sort((a, b) => (a.at < b.at ? 1 : -1)) });
  }
  if (sub.startsWith("/f/")) {
    const key = decodeURIComponent(sub.slice(3));
    if (request.method === "DELETE") { await env.CLIPS.delete(key); return json({ ok: true }); }
    const range = request.headers.get("range");
    const obj = await env.CLIPS.get(key, range ? { range: request.headers } : {});
    if (!obj) return json({ error: "not found" }, 404);
    const h = new Headers({ "content-type": obj.httpMetadata?.contentType || "video/mp4", "accept-ranges": "bytes", "cache-control": "private, no-store" });
    if (url.searchParams.get("dl")) h.set("content-disposition", `attachment; filename="${(obj.customMetadata?.file || key.split("/").pop()).replace(/"/g, "")}"`);
    if (range && obj.range) {
      const off = obj.range.offset ?? 0, end = obj.range.length != null ? off + obj.range.length - 1 : obj.size - 1;
      h.set("content-range", `bytes ${off}-${end}/${obj.size}`); h.set("content-length", String(end - off + 1));
      return new Response(obj.body, { status: 206, headers: h });
    }
    h.set("content-length", String(obj.size));
    return new Response(obj.body, { headers: h });
  }
  return json({ error: "not found" }, 404);
}


// ---------- Coach's Office (private per-coach pages; trial) ----------
// Content lives only here (never in the public repo). The sync pushes it with a key derived from the bot token;
// a coach opens /office/?k=<his personal key>, which only TD hands out (in his private #office channel).
//   POST /api/office/push   x-office-key  { clear?, state?, profiles?: {team_key: {...}}, items?: [...], viewers?: {discord_id: [team_key]} }
//   GET  /api/office/state  x-office-key  -> { state }
//   GET  /api/office/map    x-office-key  -> { profiles, viewers }
//   POST /api/office/item   x-office-key  { item }  (live replies from the dispatch Worker)
//   GET  /api/office?k=<uid.sig>          -> { viewer, teams: [{ profile, items }] }
const OFFICE_PATH = "/api/office";
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function officeKey(env) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("td-office:" + env.DISCORD_BOT_TOKEN));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function viewerSig(env, uid) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.DISCORD_BOT_TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("office:" + uid))).slice(0, 24);
}
export class OfficeStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, team TEXT NOT NULL, at TEXT NOT NULL, v TEXT NOT NULL)");
  }
  get(k, d = null) { const r = this.sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray()[0]; return r ? JSON.parse(r.v) : d; }
  put(k, v) { this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", k, JSON.stringify(v)); }
  async fetch(request) {
    const url = new URL(request.url), sub = url.pathname.slice(OFFICE_PATH.length);
    if (!this.env.DISCORD_BOT_TOKEN) return json({ error: "not set up" }, 503);
    const authed = request.headers.get("x-office-key") === (await officeKey(this.env));
    if (sub === "/push" && request.method === "POST") {
      if (!authed) return json({ error: "forbidden" }, 403);
      const b = await request.json();
      if (b.clear) this.sql.exec("DELETE FROM items"); // one-way office reset: drop the old texts, replies and memos
      if (b.state) this.put("state", b.state);
      if (b.viewers) this.put("viewers", b.viewers);
      if (b.profiles) this.put("profiles", { ...this.get("profiles", {}), ...b.profiles });
      for (const it of b.items || []) if (it?.id && it.team != null) this.sql.exec("INSERT OR REPLACE INTO items (id, team, at, v) VALUES (?, ?, ?, ?)", String(it.id), String(it.team), String(it.at || new Date().toISOString()), JSON.stringify(it));
      return json({ ok: true });
    }
    if (sub === "/item" && request.method === "POST") {
      if (!authed) return json({ error: "forbidden" }, 403);
      const { item: it } = await request.json();
      if (!it?.id || it.team == null) return json({ error: "bad item" }, 400);
      this.sql.exec("INSERT OR REPLACE INTO items (id, team, at, v) VALUES (?, ?, ?, ?)", String(it.id), String(it.team), String(it.at || new Date().toISOString()), JSON.stringify(it));
      return json({ ok: true });
    }
    if (sub === "/state") return authed ? json({ state: this.get("state", {}) }) : json({ error: "forbidden" }, 403);
    if (sub === "/map") {
      if (!authed) return json({ error: "forbidden" }, 403);
      const recent = this.sql.exec("SELECT v FROM items ORDER BY at DESC LIMIT 200").toArray().map((r) => JSON.parse(r.v));
      return json({ profiles: this.get("profiles", {}), viewers: this.get("viewers", {}), recent });
    }
    if (sub === "" && request.method === "GET") {
      const [uid, sig] = String(url.searchParams.get("k") || "").split(".");
      if (!uid || !sig || sig !== (await viewerSig(this.env, uid))) return json({ error: "This link isn't valid. Ask TD for a fresh one in your office channel." }, 403);
      const teams = (this.get("viewers", {})[uid] || []).map(String);
      if (!teams.length) return json({ error: "No office is open for you yet." }, 403);
      const profiles = this.get("profiles", {});
      const out = teams.map((tk) => ({ profile: profiles[tk] || { team_key: tk },
        items: this.sql.exec("SELECT v FROM items WHERE team = ? ORDER BY at DESC LIMIT 150", tk).toArray().map((r) => JSON.parse(r.v)) }));
      const mine = Object.values(profiles).find((p) => String(p.coach_id) === uid)?.team_key;
      let book = false;
      try { book = !!this.env.BOOK && (await this.env.BOOK.get(this.env.BOOK.idFromName("book")).fetch(`https://x/api/book/can?k=${encodeURIComponent(url.searchParams.get("k"))}`)).ok; } catch { /* no sportsbook button */ }
      return json({ viewer: uid, home: mine != null ? String(mine) : teams[0], teams: out, book });
    }
    return json({ error: "not found" }, 404);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === API_PATH) {
      const stub = env.LEADERBOARD.get(env.LEADERBOARD.idFromName("breakaway"));
      return stub.fetch(request);
    }
    if (url.pathname === BKU_PATH) {
      const stub = env.TRIVIA.get(env.TRIVIA.idFromName("bku-2"));
      return stub.fetch(request);
    }
    if (url.pathname === CLIPS_PATH || url.pathname.startsWith(CLIPS_PATH + "/")) {
      try { return await clips(request, env, url); } catch (e) { return json({ error: String(e.message || e).slice(0, 200) }, 500); }
    }
    if (url.pathname === OFFICE_PATH || url.pathname.startsWith(OFFICE_PATH + "/")) {
      return env.OFFICE.get(env.OFFICE.idFromName("office")).fetch(request);
    }
    if (url.pathname === BOOK_PATH || url.pathname.startsWith(BOOK_PATH + "/")) {
      if (!env.BOOK) return json({ error: "The sportsbook isn't deployed yet." }, 503);
      return env.BOOK.get(env.BOOK.idFromName("book")).fetch(request);
    }
    if (url.pathname.startsWith(SOCIAL_PATH + "/")) {
      if (!env.SOCIAL) return json({ error: "Social posting isn't deployed yet." }, 503);
      return env.SOCIAL.get(env.SOCIAL.idFromName("social")).fetch(request);
    }
    if (url.pathname === ALERT_PATH) {
      return env.ALERTS.get(env.ALERTS.idFromName("alerts")).fetch(request);
    }
    if (url.pathname === ALERT_PATH + "/logo") {
      const n = url.searchParams.get("n") || "", v = url.searchParams.get("v") || "";
      if (!n || n.length > 60) return new Response("bad", { status: 400 });
      const r = await fetch(`${LOGO_BASE}${encodeURIComponent(n)}?v=${encodeURIComponent(v)}`, { cf: { cacheTtl: 86400, cacheEverything: true } });
      if (!r.ok) return new Response("no logo", { status: 404 });
      return new Response(r.body, { headers: { "content-type": r.headers.get("content-type") || "image/png", "cache-control": "public, max-age=86400" } });
    }
    return env.ASSETS.fetch(request);
  },
};
