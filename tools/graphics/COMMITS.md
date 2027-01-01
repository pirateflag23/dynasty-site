# #recruiting: 5 commit graphics every league week

Matt (Jan 1, 2027): 5 different ones each week, 3-5 star recruits only, posted live to #recruiting. Standing OK, no sign-off per graphic.

## Steps
1. `python3 tools/graphics/commits.py`. If it says `status: done`, stop. Otherwise pick 5: one per school, biggest names first but mix stars and
   positions, prefer schools never or least recently featured. Fewer than 5 new ones: fill from the backlog list.
2. Build five 1080x1350 pages in Canva. Style references: `DAHfZ1Rx6do` (https://www.canva.com/d/izhD5ZPHrMqp0mq) and the top 5 set `DAHfaMENYu8`.
   Work in a NEW design (`copy-design`, then replace art, text and logos); never edit the reference or an old week.
   - Look: layered college "COMMITTED" edit. School-color duotone collage (stadium, campus, skyline), torn paper, halftone, grunge, smoke, giant condensed type.
   - Mix per week: about 3 made-up players (5-stars and big 4-stars first), about 2 helmet or logo versions. All five layouts differ from each other.
   - Made-up players: any race, face and skin showing, realistic, body type matching height/weight/position, high school uniform in plain colors. An
     invented face only: never a real player's likeness. Made-up jersey numbers are fine.
   - `generate-image` makes art only: ask for no text, no logos, no brand marks. It still sneaks in Nike-style marks: zoom in and cover them, or better, run `generate-image`
     again with the picture as the reference and ask it to remove the marks and keep everything else. Check football, jersey chest, pants, gloves, shoes.
     Check landmarks and leaves too (it has drawn the Roman Colosseum for USC and maple leaves for Ohio State).
   - Logos: `https://dynasty-proxy.jw1388954.workers.dev/logo/<Team Name>` via `upload-asset-from-url` (256px: keep small or `upscale-image`).
   - Type: font `YAFdJg8Irxc,0`, bold, line_height 0.8. "COMMITTED" is about 2.93x font size wide. `text_align` takes start/center/end.
   - Edit with `read-design(open_transaction)` -> `edit-design-v2` -> `finalize: "commit"`, `commit_despite_warnings: true` (overlaps are intended).
   - On the graphic: name, stars, position, height/weight, hometown, school; optional rank, rival beaten, map trail. Use "SIGNED" only if the
     script says SIGNED, else "COMMITTED".
3. Never print overalls, influence points, NIL, or invented quotes. Check every fact against the script output.
4. `export-design` as jpg (quality 92, 1080x1350). Look at each page at full size (cloud browser on the export link, or a page thumbnail). Fix anything off.
5. Add 5 items to `graphics-queue/queue.json`, biggest name LAST so he sits at the bottom of the channel:

       { "id": "commit-<name>-<school>", "file": "commit-<name>-<school>.jpg", "channel": "recruiting", "caption": "1-2 sentences, name in **bold**", "src": "<Canva export link>" }

   `src` lets the posting job download the image, because Claude's shell can't reach Canva. Links expire within hours: no `post_at`, push right away.
6. `python3 tools/graphics/commits.py --log <5 prospect_keys>`, commit everything together, `git pull --rebase`, push to main.
7. Wait about a minute, pull, and check all five have `posted_at` and there is no `last_error`. If a link expired, export again and replace `src`.
