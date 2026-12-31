import sys,asyncio
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b=p.chromium.launch(executable_path='/usr/bin/google-chrome');pg=b.new_page(viewport={'width':1080,'height':1350})
    for a in sys.argv[1:]:
        h,o=a.split(':');pg.goto(f'file://{__import__("os").path.abspath(h)}');pg.evaluate('document.fonts.ready');pg.wait_for_timeout(300)
        pg.screenshot(path=o,omit_background=o.endswith(".png"))
