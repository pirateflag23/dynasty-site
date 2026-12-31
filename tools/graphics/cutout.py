"""Cut a player out of a CFB27 screenshot.
usage: python3 cutout.py shot.jpg x0,y0,x1,y1 out.png [scale] [--all]
  box = generous crop around the player(s); scale = enlarge (1.0-1.75); --all keeps every person in the box (default: biggest only)
needs: pip install onnxruntime opencv-python-headless numpy, and the model next to this file:
  curl -L -o isnet-general-use.onnx https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx"""
import sys, os, cv2, numpy as np, onnxruntime as ort
args = [a for a in sys.argv[1:] if a != "--all"]
shot, box, out = args[:3]; scale = float(args[3]) if len(args) > 3 else 1.0
x0, y0, x1, y1 = map(int, box.split(","))
c = cv2.imread(shot)[y0:y1, x0:x1]
s = ort.InferenceSession(os.path.join(os.path.dirname(os.path.abspath(__file__)), "isnet-general-use.onnx"))
r = cv2.resize(cv2.cvtColor(c, cv2.COLOR_BGR2RGB), (1024, 1024)).astype("f") / 255
p = s.run(None, {s.get_inputs()[0].name: (r / max(r.max(), 1e-6) - .5).transpose(2, 0, 1)[None]})[0][0, 0]
p = (p - p.min()) / (p.max() - p.min())
a = cv2.resize(p, (c.shape[1], c.shape[0]), interpolation=cv2.INTER_CUBIC).clip(0, 1)
if "--all" not in sys.argv:
    n, l, st, _ = cv2.connectedComponentsWithStats((a > .24).astype("u1"))
    a = a * cv2.dilate((l == 1 + np.argmax(st[1:, 4])).astype("u1"), np.ones((5, 5)))
c = c.astype("f"); a = np.clip((a - .25) / .6, 0, 1).astype("f")
core = (a > .95).astype("f"); w = cv2.GaussianBlur(core, (0, 0), 3)[..., None]  # pull player colors out to the edge (no green halo)
b = cv2.GaussianBlur(c * core[..., None], (0, 0), 3)
c = np.where(core[..., None] > 0, c, np.where(w > .01, b / np.maximum(w, .01), c)).astype("f")
sz = (int(c.shape[1] * scale), int(c.shape[0] * scale))
c = cv2.resize(c, sz, interpolation=cv2.INTER_LANCZOS4); a = cv2.resize(a, sz, interpolation=cv2.INTER_CUBIC).clip(0, 1)
c = np.clip(c + .7 * (c - cv2.GaussianBlur(c, (0, 0), 2.2)), 0, 255)
cv2.imwrite(out, np.dstack([c, a * 255]).astype("u1"))
