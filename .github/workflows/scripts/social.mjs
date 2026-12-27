// The Dynasty Media: posts every user-vs-user final to Instagram and X (called from discord-feed.mjs after #final).
//   graphic  graphics/social-final.mjs (winner on top, torn paper, player of the game, TD Sportsbook stamp)
//   caption  a 1-2 sentence AI recap of the game, then "Apply to join today at thedynastycfb.com" (+ hashtags on Instagram)
//
// Tokens live on the site (site/social.js), which keeps them fresh: X refresh tokens rotate on every use and
// Instagram tokens last 60 days, so neither can sit in a GitHub secret. The site also hosts the JPEG Instagram fetches.
//
// Rules: user vs user only; each game posts once per platform (state social:ig:<key> / social:x:<key>); a game is
// only posted within 36 hours of TD first seeing it final, so connecting an account later never dumps old games;
// at most 4 games per sync. discord.config.json "social": { "enabled": false } turns it all off,
// "instagram": false / "x": false turn off one platform.
// Env: DISCORD_BOT_TOKEN (for the site key), ANTHROPIC_API_KEY (recap; a plain sentence is used without it).
//      SOCIAL_PREVIEW=1 renders the latest final to social-out/ (card + captions) and posts nothing.
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";

const SITE = (process.env.SOCIAL_SITE || "https://thedynastycfb.com").replace(/\/$/, "");
const MODEL = process.env.SOCIAL_MODEL || "claude-haiku-5-5";
const APPLY = "Apply to join today at thedynastycfb.com";
const WINDOW_H = 36, PER_RUN = 4, MAX_TRIES = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const siteKey = () => createHash("sha256").update("td-social:" + (process.env.DISCORD_BOT_TOKEN || "")).digest("hex");
async function site(method, path, body, type = "application/json") {
  const r = await fetch(SITE + "/api/social" + path, { method, headers: { "x-social-key": siteKey(), ...(body ? { "content-type": type } : {}) }, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || `site ${path} ${r.status}`); e.status = r.status; throw e; }
  return j;
}

/* ---------------- caption ---------------- */
async function recap(facts) {
  const fallback = `${facts.winner.coach ? `${facts.winner.coach}'s ` : ""}${facts.winner.name} ${facts.margin <= 7 ? "hold off" : "beat"} ${facts.loser.coach ? `${facts.loser.coach}'s ` : ""}${facts.loser.name} ${facts.winner.score}-${facts.loser.score}${facts.potg ? `, led by ${facts.potg.name} (${facts.potg.stats})` : ""}.`;
  if (!process.env.ANTHROPIC_API_KEY) return fallback;
  const system = "You write the caption for a college football league's final-score post on Instagram and X. The league is an online CFB27 video game dynasty where friends coach teams; each coach goes by his handle. " +
    "Write 1-2 punchy sentences (max 200 characters total) on how THIS game went, like a sharp sports-desk social account: who won, the story of the game, the standout. " +
    "Use only the facts given (scores, records, stats, coaches' handles); don't invent plays, quotes or numbers. No hashtags, no emojis, no links, no quotation marks around the whole thing. Reply with the caption text only.";
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 3000, system, messages: [{ role: "user", content: JSON.stringify(facts) }] }),
    });
    if (!r.ok) throw new Error(`Claude API ${r.status}: ${(await r.text()).slice(0, 200)}`);
    let t = (await r.json()).content.filter((c) => c.type === "text").map((c) => c.text).join("").trim().replace(/^["“]|["”]$/g, "").replace(/#\w+/g, "").replace(/\s+/g, " ").trim();
    // Too long for X: keep whole sentences that fit.
    if (t.length > 230) { const cut = (t.match(/[^.!?]+[.!?]+/g) || []).reduce((a, x) => ((a + x).trim().length <= 230 ? a + x : a), "").trim(); t = cut || ""; }
    if (!t) throw new Error("recap came back empty or too long");
    return t;
  } catch (e) { console.log(`[social] AI recap failed, using the plain one: ${e.message}`); return fallback; }
}
const tag = (s) => "#" + String(s).replace(/[^A-Za-z0-9]/g, "");
export function captions(blurb, facts) {
  const ig = `${blurb}\n\n${APPLY}\n\n${["#CFB27", "#CollegeFootball27", "#OnlineDynasty", "#DynastyMode", tag(facts.winner.name), tag(facts.loser.name)].join(" ")}`;
  let x = `${blurb}\n\n${APPLY}`;
  // X counts any link as 23 characters; keep well under 280.
  if (x.replace("thedynastycfb.com", "x".repeat(23)).length > 278) x = `${blurb.slice(0, 278 - 25 - APPLY.length - 3).replace(/\s+\S*$/, "")}…\n\n${APPLY}`;
  return { ig, x };
}

/* ---------------- platforms ---------------- */
async function postInstagram(jpeg, id, caption, log) {
  const { token, user } = await site("POST", "/ig/token");
  // Instagram-login tokens ("IG…") use graph.instagram.com; business / system-user tokens ("EAA…", Unified login) use graph.facebook.com.
  const G = /^IG/.test(token) ? "https://graph.instagram.com/v25.0" : "https://graph.facebook.com/v25.0";
  const igUser = user || (await (await fetch(`${G}/me?fields=user_id&access_token=${encodeURIComponent(token)}`)).json()).user_id;
  if (!igUser) throw new Error("no Instagram user id (set the IG_USER_ID secret)");
  const { url } = await site("PUT", `/img/${id}.jpg`, jpeg, "image/jpeg");
  const call = async (path, params) => {
    const r = await fetch(`${G}/${path}`, { method: "POST", body: new URLSearchParams({ ...params, access_token: token }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(`Instagram ${path}: ${j.error?.message || r.status}`);
    return j;
  };
  const { id: container } = await call(`${igUser}/media`, { image_url: url, caption });
  for (let i = 0; i < 20; i++) {
    const s = await (await fetch(`${G}/${container}?fields=status_code&access_token=${encodeURIComponent(token)}`)).json();
    if (s.status_code === "FINISHED") break;
    if (s.status_code === "ERROR" || s.status_code === "EXPIRED") throw new Error(`Instagram container ${s.status_code}`);
    await sleep(3000);
  }
  const { id: media } = await call(`${igUser}/media_publish`, { creation_id: container });
  log(`[social] Instagram posted ${media}`);
  return media;
}

async function postX(jpeg, text, log) {
  const { token } = await site("POST", "/x/token");
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const up = await fetch("https://api.x.com/2/media/upload", { method: "POST", headers: auth, body: JSON.stringify({ media: Buffer.from(jpeg).toString("base64"), media_category: "tweet_image" }) });
  const uj = await up.json().catch(() => ({}));
  const mediaId = uj?.data?.id;
  if (!up.ok || !mediaId) throw new Error(`X media upload ${up.status}: ${JSON.stringify(uj).slice(0, 200)}`);
  const tw = await fetch("https://api.x.com/2/tweets", { method: "POST", headers: auth, body: JSON.stringify({ text, media: { media_ids: [mediaId] } }) });
  const tj = await tw.json().catch(() => ({}));
  if (!tw.ok || !tj?.data?.id) throw new Error(`X post ${tw.status}: ${JSON.stringify(tj).slice(0, 200)}`);
  log(`[social] X posted ${tj.data.id}`);
  return tj.data.id;
}

/* ---------------- main ---------------- */
// X: discord-feed's context (games, box, teams, cfg, state, logoMap/logoFor, weekLabel, coachName, allPlayers, colors, log, DRY)
export async function socialFinals(X) {
  const { cfg, state, log } = X;
  const conf = cfg.social || {};
  const preview = !!process.env.SOCIAL_PREVIEW;
  if (conf.enabled === false && !preview) return;
  state.social ??= { first: {}, tries: {} };
  const S = state.social, now = Date.now();
  const finals = X.games.filter((g) => g.kind === "user_vs_user" && g.played && g.has_box_score).sort((a, b) => b.week - a.week);

  // First run: everything already final counts as old news.
  if (!S.init) { S.init = new Date().toISOString(); for (const g of finals) S.first[g.key] = 0; if (!preview) { log(`[social] first run: ${finals.length} existing finals marked as already posted`); return; } }
  for (const g of finals) S.first[g.key] ??= now;

  const wantIG = conf.instagram !== false, wantX = conf.x !== false;
  // One-off: SOCIAL_FORCE="USC,Washington" posts that game now (outside the 36-hour window), once per platform as usual.
  const force = (process.env.SOCIAL_FORCE || "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
  const forced = force.length ? finals.filter((g) => force.every((t) => [g.home.team, g.away.team].some((n) => n.toLowerCase() === t))).slice(0, 1) : [];
  if (force.length && !forced.length) log(`[social] SOCIAL_FORCE: no user-vs-user final found for ${force.join(" vs ")}`);
  const due = force.length ? forced.filter((g) => preview || (wantIG && !X.seen(`social:ig:${g.key}`)) || (wantX && !X.seen(`social:x:${g.key}`))) : preview ? finals.slice(0, 1) : finals.filter((g) => S.first[g.key] && now - S.first[g.key] < WINDOW_H * 3600e3
    && ((wantIG && !X.seen(`social:ig:${g.key}`)) || (wantX && !X.seen(`social:x:${g.key}`))) && (S.tries[g.key] || 0) < MAX_TRIES).slice(0, PER_RUN);
  if (!due.length) return;

  let status = { x: {}, ig: {} };
  try { status = await (await fetch(`${SITE}/api/social/status`)).json(); } catch { /* site down: try the token calls anyway */ }
  const { renderSocialFinal, playerOfGame } = await import("./graphics/social-final.mjs");
  const { siteTeamColors } = await import("./graphics/common.mjs");
  const colors = await siteTeamColors("site/public/index.html").catch(() => ({}));
  const map = await X.logoMap();
  const meta = new Map((X.allPlayers || []).map((p) => [p.player_key, p]));

  for (const g of due) {
    const b = X.box.get(g.key) || (await X.api(`/games/${g.key}`).then((r) => r.data?.box_score).catch(() => null));
    if (!b) continue;
    const winSide = g.home.score >= g.away.score ? "home" : "away", loseSide = winSide === "home" ? "away" : "home";
    const B = { home: b.Home, away: b.Away };
    const team = (sd) => {
      const t = g[sd], info = X.teams.get(t.team_key) || {};
      return { name: t.team, nickname: info.nickname || "", abbrev: B[sd]?.Abbrev || "", score: t.score, record: X.recordAt(g, t.team_key), coach: X.coachName(t.team_key),
        rank: t.rank_at_game, conf: X.confShort(info.conference), logo: X.logoFor(t.team, map), key: t.team_key };
    };
    const W = team(winSide), L = team(loseSide);
    const potg = playerOfGame(b.Players, W.key, meta);
    let spread = null;
    try {
      const G = await X.bookGame(g.key);
      const m = (G?.markets || []).find((x) => x.grp === "main" && x.mkt === "Spread" && x.side === "home");
      if (m) {
        const hl = Number(m.line), margin = g.home.score - g.away.score; // home line: home covers if margin + hl > 0
        const favHome = hl < 0, fav = favHome ? B.home.Abbrev : B.away.Abbrev, dog = favHome ? B.away.Abbrev : B.home.Abbrev, L0 = Math.abs(hl);
        const favMargin = favHome ? margin : -margin;
        spread = favMargin > L0 ? { text: `${fav} -${L0}`, result: "COVERED" } : favMargin < L0 ? { text: `${dog} +${L0}`, result: "COVERED" } : { text: `${fav} -${L0}`, result: "PUSH" };
        if (L0 === 0) spread = { text: "PICK 'EM", result: "WINNER" };
      }
    } catch { /* no line: no stamp */ }

    const facts = {
      week: X.weekLabel(g), rivalry: X.rivalryName(g) || undefined,
      winner: { name: W.name, coach: W.coach, score: W.score, record: W.record, rank: W.rank > 0 && W.rank <= 25 ? W.rank : undefined },
      loser: { name: L.name, coach: L.coach, score: L.score, record: L.record, rank: L.rank > 0 && L.rank <= 25 ? L.rank : undefined },
      margin: W.score - L.score,
      potg: potg ? { name: `${potg.first} ${potg.last}`.trim(), pos: potg.pos, stats: potg.statText } : undefined,
      team_stats: { [W.name]: pick(B[winSide]?.Stats), [L.name]: pick(B[loseSide]?.Stats) },
      spread: spread ? `${spread.text} ${spread.result}` : undefined,
    };
    const blurb = await recap(facts);
    const cap = captions(blurb, facts);
    const jpeg = await renderSocialFinal({ week: X.weekLabel(g), winner: W, loser: L, potg, spread, colors });
    const id = `final-${g.key}`;

    if (preview || X.DRY) {
      await mkdir("social-out", { recursive: true });
      await writeFile(`social-out/${id}.jpg`, jpeg);
      await writeFile(`social-out/${id}.txt`, `INSTAGRAM\n${cap.ig}\n\nX\n${cap.x}\n`);
      log(`[social] preview written: social-out/${id}.jpg\n--- Instagram ---\n${cap.ig}\n--- X ---\n${cap.x}`);
      continue;
    }
    let failed = false;
    if (wantIG && !X.seen(`social:ig:${g.key}`) && status.ig?.connected !== false) {
      try { await postInstagram(jpeg, id, cap.ig, log); X.mark(`social:ig:${g.key}`); } catch (e) { failed = true; log(`[social] Instagram failed for ${g.key}: ${e.message}`); }
    }
    if (wantX && !X.seen(`social:x:${g.key}`) && status.x?.connected !== false) {
      try { await postX(jpeg, cap.x, log); X.mark(`social:x:${g.key}`); } catch (e) { failed = true; log(`[social] X failed for ${g.key}: ${e.message}`); }
    }
    if (failed) S.tries[g.key] = (S.tries[g.key] || 0) + 1;
  }
  // keep the state small
  for (const k of Object.keys(S.first)) if (S.first[k] && now - S.first[k] > 30 * 864e5) { delete S.first[k]; delete S.tries[k]; }
}

const pick = (s = {}) => ({ total_yards: s.totalYardsGained || s.offYardsGained, pass_yards: s.offPassYards, rush_yards: s.offRushYards, turnovers: s.turnovers,
  third_down: `${s.thirdDownConversions || 0}/${s.thirdDowns || 0}` });
