// The Dynasty Media social accounts (Instagram + X): keeps their tokens fresh and hosts the card images
// Instagram fetches when it publishes. The posting itself runs in the sync job (social.mjs).
//
//   GET  /api/social/x/connect            -> sends you to X to approve posting (one time; must be the league account)
//   GET  /api/social/x/callback           -> X sends you back here; stores the tokens
//   GET  /api/social/status               -> { x: { connected, user }, ig: { connected, expires } }  (no secrets)
// Server side only (sync job), header x-social-key = sha256("td-social:" + DISCORD_BOT_TOKEN):
//   POST /api/social/x/token              -> { token }   fresh X user access token (refreshes and rotates as needed)
//   POST /api/social/ig/token             -> { token, user }  Instagram token, refreshed about weekly (60-day tokens)
//   PUT  /api/social/img/<id>.jpg         body = JPEG  -> { url }   hosted for Instagram to fetch
//   GET  /api/social/img/<id>.jpg         -> the JPEG (public)
//
// Needs worker secrets X_CLIENT_ID, X_CLIENT_SECRET, IG_ACCESS_TOKEN, IG_USER_ID, DISCORD_BOT_TOKEN (set by deploy-site.yml),
// and X_HANDLE (the league's X username, without @) so nobody else's account can be connected.
import { DurableObject } from "cloudflare:workers";

export const SOCIAL_PATH = "/api/social";
const SCOPES = "tweet.read tweet.write users.read media.write offline.access";
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const html = (msg, ok = true) => new Response(`<!doctype html><meta name="viewport" content="width=device-width"><title>The Dynasty Media</title>
<body style="font:18px system-ui;background:#111;color:#eee;display:grid;place-items:center;min-height:90vh;text-align:center"><div><h1 style="color:${ok ? "#4ade80" : "#f87171"}">${ok ? "Connected" : "Not connected"}</h1><p>${msg}</p></div>`, { status: ok ? 200 : 400, headers: { "content-type": "text/html; charset=utf-8" } });
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export async function socialKey(env) { return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("td-social:" + env.DISCORD_BOT_TOKEN))); }

export class SocialStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS img (id TEXT PRIMARY KEY, t INTEGER NOT NULL, data BLOB NOT NULL)");
  }
  get(k) { const r = this.sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray()[0]; return r ? JSON.parse(r.v) : null; }
  set(k, v) { this.sql.exec("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, JSON.stringify(v)); }

  async xTokenCall(params) {
    const r = await fetch("https://api.x.com/2/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic " + btoa(`${this.env.X_CLIENT_ID}:${this.env.X_CLIENT_SECRET}`) },
      body: new URLSearchParams(params),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error(`X token ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
    return { access: j.access_token, refresh: j.refresh_token, expires: Date.now() + (j.expires_in || 7200) * 1000 };
  }

  async fetch(request) {
    const url = new URL(request.url), sub = url.pathname.slice(SOCIAL_PATH.length);
    const server = request.headers.get("x-social-key") === (await socialKey(this.env));

    if (sub === "/status") {
      const x = this.get("x"), ig = this.get("ig");
      return json({ x: { connected: !!x?.refresh, user: x?.user || null }, ig: { connected: !!(ig?.token || this.env.IG_ACCESS_TOKEN), expires: ig?.expires || null } });
    }

    if (sub === "/x/connect") {
      if (!this.env.X_CLIENT_ID || !this.env.X_CLIENT_SECRET) return html("The X_CLIENT_ID / X_CLIENT_SECRET secrets aren't set yet.", false);
      const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
      const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
      const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
      this.set("x_pending", { state, verifier, t: Date.now() });
      const q = new URLSearchParams({ response_type: "code", client_id: this.env.X_CLIENT_ID, redirect_uri: `${url.origin}${SOCIAL_PATH}/x/callback`, scope: SCOPES, state, code_challenge: challenge, code_challenge_method: "S256" });
      return Response.redirect(`https://x.com/i/oauth2/authorize?${q}`, 302);
    }

    if (sub === "/x/callback") {
      const p = this.get("x_pending");
      if (url.searchParams.get("error")) return html(`X said: ${url.searchParams.get("error")}. Nothing was changed.`, false);
      if (!p || p.state !== url.searchParams.get("state") || Date.now() - p.t > 15 * 60e3) return html("That link expired. Open /api/social/x/connect again.", false);
      this.set("x_pending", null);
      try {
        const tok = await this.xTokenCall({ grant_type: "authorization_code", code: url.searchParams.get("code") || "", redirect_uri: `${url.origin}${SOCIAL_PATH}/x/callback`, code_verifier: p.verifier, client_id: this.env.X_CLIENT_ID });
        const me = await (await fetch("https://api.x.com/2/users/me", { headers: { authorization: `Bearer ${tok.access}` } })).json();
        const user = me?.data?.username || "";
        const want = String(this.env.X_HANDLE || "").replace(/^@/, "").toLowerCase();
        if (want && user.toLowerCase() !== want) return html(`You approved as @${user}, but only @${want} can be connected. Switch accounts on x.com and try again.`, false);
        this.set("x", { ...tok, user });
        return html(`@${user} is connected. TheDynasty finals will post here automatically.`);
      } catch (e) { return html(`X didn't accept it (${String(e.message).slice(0, 150)}). Try again.`, false); }
    }

    if (sub.startsWith("/img/") && request.method === "GET") {
      const r = this.sql.exec("SELECT data FROM img WHERE id = ?", sub.slice(5)).toArray()[0];
      if (!r) return new Response("not found", { status: 404 });
      return new Response(r.data, { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=86400" } });
    }

    if (!server) return json({ error: "not found" }, 404);

    if (sub === "/x/token" && request.method === "POST") {
      const x = this.get("x");
      if (!x?.refresh) return json({ error: "X isn't connected. Open thedynastycfb.com/api/social/x/connect" }, 409);
      if (x.expires - Date.now() > 10 * 60e3) return json({ token: x.access, user: x.user });
      try {
        const tok = await this.xTokenCall({ grant_type: "refresh_token", refresh_token: x.refresh, client_id: this.env.X_CLIENT_ID });
        this.set("x", { ...x, ...tok, refresh: tok.refresh || x.refresh });
        return json({ token: tok.access, user: x.user });
      } catch (e) { return json({ error: String(e.message).slice(0, 300) }, 502); }
    }

    if (sub === "/ig/token" && request.method === "POST") {
      let ig = this.get("ig");
      // A new IG_ACCESS_TOKEN secret (re-generated in the Meta dashboard) replaces the stored one.
      if (this.env.IG_ACCESS_TOKEN && ig?.seed !== this.env.IG_ACCESS_TOKEN) ig = { token: this.env.IG_ACCESS_TOKEN, seed: this.env.IG_ACCESS_TOKEN, refreshed: Date.now() };
      if (!ig?.token) return json({ error: "IG_ACCESS_TOKEN isn't set" }, 409);
      // Only Instagram-login tokens ("IG…", 60 days) need refreshing; system-user tokens from Unified login never expire.
      if (/^IG/.test(ig.token) && Date.now() - (ig.refreshed || 0) > 6 * 864e5) {
        const r = await fetch(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(ig.token)}`);
        const j = await r.json().catch(() => ({}));
        if (r.ok && j.access_token) ig = { ...ig, token: j.access_token, refreshed: Date.now(), expires: Date.now() + (j.expires_in || 5184000) * 1000 };
        else ig = { ...ig, refreshed: Date.now() - 5 * 864e5, refresh_error: JSON.stringify(j).slice(0, 200) }; // try again in a day
      }
      this.set("ig", ig);
      return json({ token: ig.token, user: this.env.IG_USER_ID || null, expires: ig.expires || null });
    }

    if (sub.startsWith("/img/") && request.method === "PUT") {
      const id = sub.slice(5);
      if (!/^[\w-]{1,80}\.jpg$/.test(id)) return json({ error: "bad id" }, 400);
      const data = await request.arrayBuffer();
      if (data.byteLength > 1900000) return json({ error: "image too large" }, 413);
      this.sql.exec("INSERT INTO img (id, t, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET t = excluded.t, data = excluded.data", id, Date.now(), data);
      this.sql.exec("DELETE FROM img WHERE id NOT IN (SELECT id FROM img ORDER BY t DESC LIMIT 40)");
      return json({ url: `${url.origin}${SOCIAL_PATH}/img/${id}` });
    }
    return json({ error: "not found" }, 404);
  }
}
