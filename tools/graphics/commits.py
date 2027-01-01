"""Weekly commit graphics: who is new since the last advance?
  python3 tools/graphics/commits.py            list candidates (3-5 stars, league teams, not featured before)
  python3 tools/graphics/commits.py --log KEY [KEY ...]   record prospect_keys as featured this week
Prints status: done  when this week already has its 5."""
import json, sys, urllib.request
from pathlib import Path
API = "https://dynasty-proxy.jw1388954.workers.dev/v1"
ROOT = Path(__file__).resolve().parents[2]
LOG = ROOT / "tools/graphics/commit-log.json"

def get(p):
    return json.load(urllib.request.urlopen(urllib.request.Request(API + p, headers={"User-Agent": "curl/8"}), timeout=60))

log = json.loads(LOG.read_text())
now = get("/recruits")
rows, cur = now["data"], now["period"]
done = [f for f in log["featured"] if f["period"] == cur["id"]]
by_key = {r["prospect_key"]: r for r in rows}

if sys.argv[1:2] == ["--log"]:
    for k in map(int, sys.argv[2:]):
        if any(f["key"] == k for f in log["featured"]): continue
        r = by_key[k]
        log["featured"].append({"key": k, "name": f"{r['first_name']} {r['last_name']}", "team": r["school"]["name"], "stars": r["stars"], "period": cur["id"], "week": cur["season_text"]})
    LOG.write_text(json.dumps(log, indent=1) + "\n"); sys.exit()

print("sync week:", cur["season_text"], "| period", cur["id"], "| featured this week:", len(done), "| status:", "done" if len(done) >= 5 else "needs graphics")
if len(done) >= 5: sys.exit()
periods = [p["id"] for p in get("/periods")["data"] if p["id"] < cur["id"]]
prev = get(f"/recruits?period={max(periods)}")["data"] if periods else []
before = {r["prospect_key"]: (r.get("school") or {}).get("name") for r in prev if r["committed"] or r["signed"]}
teams = set(json.loads((ROOT / "discord.config.json").read_text())["coaches"]) | {m["team_name"] for m in get("/members")["data"]}
used = {f["key"] for f in log["featured"]}
last = {}
for f in log["featured"]: last[f["team"]] = f["week"]
c = [r for r in rows if (r["committed"] or r["signed"]) and r["school"] and r["school"]["name"] in teams and r["stars"] >= 3 and r["prospect_key"] not in used and not r["transfer"]]
def show(title, l):
    print(f"\n{title} ({len(l)})")
    for r in sorted(l, key=lambda r: r["national_rank"])[:40]:
        riv = [f"{s['name']} {s['influence']}" for s in r["top_schools"] if s["name"] != r["school"]["name"] and s["influence"] > 0][:2]
        print(r["prospect_key"], f"{r['first_name']} {r['last_name']}", f"{r['stars']}* {r['position']}", r["school"]["name"], f"nat {r['national_rank']} pos {r['position_rank']} state {r['state_rank']}",
              f"{r['height']//12}'{r['height']%12}\" {r['weight']}", f"{r['hometown']}, {r['state']}", r["class"], r["stage"], "SIGNED" if r["signed"] else "",
              "FLIP from " + before[r["prospect_key"]] if before.get(r["prospect_key"]) not in (None, r["school"]["name"]) else "", "| beat:", ", ".join(riv) or "nobody close", "| team last featured:", last.get(r["school"]["name"], "never"))
new = [r for r in c if before.get(r["prospect_key"]) != r["school"]["name"]]
show("NEW SINCE LAST ADVANCE", new)
show("BACKLOG (older commits never featured, only if fewer than 5 new)", [r for r in c if r not in new])
