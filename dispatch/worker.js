// ODL dispatcher — a Cloudflare Worker cron that starts the "ODL sync (stats + Discord)" GitHub Action
// shortly after the Dynasty API has new data. GitHub's own cron is throttled and can lag for hours.
//
// Stateless check: the Action stamps data/stories/<league>/latest.json with sig = "<period>:<data_version>:<played>".
// If the API's current period/data_version no longer matches that stamp, the Action has work to do, so we dispatch it.
// The Action's own concurrency group serializes overlapping runs.

import { runNSD } from "./nsd.js";
import { runGreeter, inspectGreeter } from "./greeter.js";
import { runReporters, quotes, reporterStatus } from "./reporters.js";
import { handleApply } from "./apply.js";
import { runStreams } from "./streams.js";
import { runGameTimes } from "./gametimes.js";
import { runReady } from "./ready.js";
import { runArcade } from "./arcade.js";
import { runGraphics } from "./graphics.js";
import { runPress, pressQuotes, pressStatus } from "./press.js";
import { runOffice } from "./office.js";

const PROXY = "https://dynasty-proxy.jw1388954.workers.dev/v1";
const PAGES = "https://pirateflag23.github.io/dynasty-site/data/stories";
const REPO = "pirateflag23/dynasty-site";
const WORKFLOW = "player-stats.yml";
const ON_DECK_HOURS = 60; // keep in step with on_deck_delay_hours in discord.config.json
const STREAMS_CRON = "1-59/2 * * * *"; // keep in step with dispatch/wrangler.jsonc
const GAMETIMES_CRON = "15 */2 * * *"; // every 2 hours at :15: game times / "completed" in matchup chat names
const PR_HOURS = 30;
const OFFICE_HOUR = 10, OFFICE_GAP = 8; // Coach's Office: first 10am ET at least 8h after an advance (office.open_hour_et / open_min_gap_hours) // matches power_rankings.after_hours in discord.config.json

async function getJson(url, init) {
  const r = await fetch(url, init);
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}

// Read the league straight from the Dynasty API when the key is set (the proxy's /v1/league started 404ing ~Dec 14,
// which silently stopped every advance-triggered sync). Falls back to the proxy if no key.
async function getLeague(env) {
  if (env.DYNASTY_API_KEY) return getJson("https://dynasty.prestonchoate.dev/v1/league", { headers: { Authorization: `Bearer ${env.DYNASTY_API_KEY}` } });
  return getJson(`${PROXY}/league`);
}

async function check(env) {
  const lg = await getLeague(env);
  const id = lg.league_id ?? lg.data?.league_id;
  const dv = lg.data_version;
  const period = lg.data?.current_period?.id;
  const since = Date.parse(lg.data?.current_period?.first_seen_at || "") || null; // ≈ when the league advanced
  let stamp = null;
  try { stamp = (await getJson(`${PAGES}/${id}/latest.json?t=${Date.now()}`)).sig; } catch (e) { /* no stories yet: dispatch */ }
  const [sp, sdv] = String(stamp || "").split(":");
  const stale = !stamp || String(sdv) !== String(dv) || String(sp) !== String(period);
  return { stale, id, dv, period, stamp, since };
}

async function dispatch(env) {
  const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "odl-dispatch", "X-GitHub-Api-Version": "2022-11-28" },
    body: JSON.stringify({ ref: "main" }),
  });
  if (r.status !== 204) throw new Error(`dispatch -> ${r.status} ${await r.text()}`);
}

// first 12:00 Eastern at least PR_HOURS after the advance (same rule as discord-feed.mjs)
function prTarget(since) {
  const t0 = since + PR_HOURS * 3600e3;
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(new Date(t0)).map((x) => [x.type, x.value]));
  const h = Number(p.hour) + Number(p.minute) / 60;
  return t0 + ((12 - h + 24) % 24) * 3600e3;
}

function officeTarget(since) {
  const t0 = since + OFFICE_GAP * 3600e3;
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(new Date(t0)).map((x) => [x.type, x.value]));
  const h = Number(p.hour) + Number(p.minute) / 60;
  return t0 + (((OFFICE_HOUR - h) % 24 + 24) % 24) * 3600e3;
}

async function run(env, force = false) {
  if (!env.GH_TOKEN) return { ok: false, why: "GH_TOKEN secret not set" };
  const c = await check(env);
  // #on-deck goes out ON_DECK_HOURS after an advance: run the sync once when that time arrives (it posts on-deck then).
  let onDeckDue = false;
  if (c.since && Date.now() - c.since >= ON_DECK_HOURS * 3600e3 && env.GREETER) {
    onDeckDue = (await env.GREETER.get("ondeck_dispatched")) !== String(c.period);
    if (onDeckDue) await env.GREETER.put("ondeck_dispatched", String(c.period));
  }
  // Coach power rankings go out mid-window: the first noon (Eastern) at least PR_HOURS after the advance.
  let prDue = false;
  if (c.since && Date.now() >= prTarget(c.since) && env.GREETER) {
    prDue = (await env.GREETER.get("pr_dispatched")) !== String(c.period);
    if (prDue) await env.GREETER.put("pr_dispatched", String(c.period));
  }
  // Coach's Office opens/updates at 10am ET the morning after the advance: run the sync once when that time arrives.
  let officeDue = false;
  if (c.since && Date.now() >= officeTarget(c.since) && env.GREETER) {
    officeDue = (await env.GREETER.get("office_dispatched")) !== String(c.period);
    if (officeDue) await env.GREETER.put("office_dispatched", String(c.period));
  }
  if (!c.stale && !onDeckDue && !prDue && !officeDue && !force) return { ok: true, dispatched: false, ...c };
  // Checked every 2 min now: don't re-dispatch the same data while a run is still going (a run takes ~2-5 min
  // and only re-stamps latest.json when it finishes). Retry after 8 min in case a run failed.
  const want = `${c.period}:${c.dv}`;
  if (c.stale && !onDeckDue && !prDue && !officeDue && !force && env.GREETER) {
    const last = JSON.parse((await env.GREETER.get("sync_dispatched")) || "{}");
    if (last.want === want && Date.now() - last.at < 8 * 60e3) return { ok: true, dispatched: false, waiting: true, ...c };
  }
  await dispatch(env);
  if (env.GREETER) await env.GREETER.put("sync_dispatched", JSON.stringify({ want, at: Date.now() }));
  return { ok: true, dispatched: true, onDeckDue, prDue, officeDue, ...c };
}

export default {
  // Cron runs every 2 minutes: the Discord greeter and the sync check every time.
  // A second cron (odd minutes) runs only the #game-streams checker, so it gets its own subrequest budget.
  async scheduled(event, env, ctx) {
    if (event.cron === GAMETIMES_CRON) {
      ctx.waitUntil(runGameTimes(env, event.scheduledTime).then((x) => console.log("gametimes", JSON.stringify(x))).catch((e) => console.error("gametimes", String(e))));
      return;
    }
    if (event.cron === STREAMS_CRON) {
      ctx.waitUntil(runStreams(env, event.scheduledTime).then((x) => (x.posted?.length || x.errors?.length) && console.log("streams", JSON.stringify(x))).catch((e) => console.error("streams", String(e))));
      // TD Sportsbook: "loading up" / "you ready" in a matchup chat locks betting on that game
      ctx.waitUntil(runReady(env, event.scheduledTime).then((x) => x.locked?.length && console.log("ready", JSON.stringify(x))).catch((e) => console.error("ready", String(e))));
      return;
    }
    // KV free tier = 1,000 writes/day account-wide, so the less time-sensitive jobs run less often than every 2 min.
    const min = new Date(event.scheduledTime).getUTCMinutes();
    ctx.waitUntil(runGreeter(env, event.scheduledTime).then((x) => console.log("greeter", JSON.stringify(x))).catch((e) => console.error("greeter", String(e))));
    // Signing Day slideshow and arcade records: every 10 min is plenty
    if (min % 10 === 0) {
      ctx.waitUntil(runNSD(env, event.scheduledTime).then((x) => x.posted?.length && console.log("nsd", JSON.stringify(x))).catch((e) => console.error("nsd", String(e))));
      // new #1 on Breakaway / BKU -> NEW LEAGUE RECORD graphic in #general (via arcade-record.yml)
      ctx.waitUntil(runArcade(env).then((x) => x.posted?.length && console.log("arcade", JSON.stringify(x))).catch((e) => console.error("arcade", String(e))));
      // timed graphics for #graphics (graphics-queue/queue.json, via graphics-queue.yml)
      ctx.waitUntil(runGraphics(env, event.scheduledTime).then((x) => x.due && console.log("graphics", JSON.stringify(x))).catch((e) => console.error("graphics", String(e))));
    }
    // Press Row: beat writers answering coaches in their private channels (stays every 2 min: it's a live conversation)
    ctx.waitUntil(runPress(env, event.scheduledTime).then((x) => (x.did?.length || x.errors?.length) && console.log("press", JSON.stringify(x))).catch((e) => console.error("press", String(e))));
    // Coach's Office (trial): answer coaches who replied to their AD / recruits / analysts. Every 4 min, offset from Cole/Pete
    // so the two don't share one run's subrequest budget.
    // Coach's Office is one-way now (read-only site pages): no in-character replies
    if (false && min % 4 === 2) ctx.waitUntil(runOffice(env, event.scheduledTime).then((x) => (x.did?.length || x.errors?.length) && console.log("office", JSON.stringify(x))).catch((e) => console.error("office", String(e))));
    // Cole / Pete: every 4 min (half as often as before)
    if (min % 4 === 0) ctx.waitUntil(runReporters(env, event.scheduledTime).then((x) => console.log("reporters", JSON.stringify(x))).catch((e) => console.error("reporters", String(e))));
    // sync check every run (2 min); run() skips while a dispatched sync is still in progress
    ctx.waitUntil(run(env).then((x) => console.log(JSON.stringify(x))).catch((e) => console.error(String(e))));
  },
  // GET / shows what the next cron would do (never dispatches). Handy for checking from a browser.
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (path === "/apply") return handleApply(req, env);
    // GET /streams: who is live right now and whether TD would post them (never posts).
    if (path === "/streams") { try { return Response.json(await runStreams(env, Date.now(), { dry: true })); } catch (e) { return new Response(String(e), { status: 502 }); } }
    // GET /gametimes: what TD would rename right now (never renames or posts)
    if (path === "/gametimes") { try { return Response.json(await runGameTimes(env, Date.now(), { dry: true })); } catch (e) { return new Response(String(e), { status: 502 }); } }
    // GET /arcade: current arcade records TD has on file
    if (path === "/arcade") return Response.json({ breakaway: JSON.parse((await env.GREETER?.get("arcade_record_breakaway")) || "null"), bku: JSON.parse((await env.GREETER?.get("arcade_record_bku")) || "null") });
    if (path === "/quotes") return Response.json(await quotes(env), { headers: { "access-control-allow-origin": "*" } });
    // GET /press: what coaches told their beat writers (the sync reads this); /press/status: health check
    if (path === "/press") return Response.json(await pressQuotes(env));
    if (path === "/press/status") { try { return Response.json(await pressStatus(env)); } catch (e) { return new Response(String(e), { status: 502 }); } }
    if (path === "/reporters") { try { return Response.json(await reporterStatus(env)); } catch (e) { return new Response(String(e), { status: 502 }); } }
    if (path === "/greeter") {
      try { return Response.json(await inspectGreeter(env)); } catch (e) { return new Response(String(e), { status: 502 }); }
    }
    try { return Response.json({ hasToken: !!env.GH_TOKEN, ...(await check(env)) }); }
    catch (e) { return new Response(String(e), { status: 502 }); }
  },
};
