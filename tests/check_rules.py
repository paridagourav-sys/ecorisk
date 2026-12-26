"""Checks that the page's copy of the route rules (static/lane.js) gives the same answers as main.py.

Run from the project folder:  .venv/bin/python tests/check_rules.py   (needs Node.js)
"""
import itertools
import json
import random
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import main  # noqa: E402

# Answers taken from the live app before the redesign: cargo, rain mm/h, wind m/s, feels like, visibility km, score, verdict
LIVE = [("bagged_cement",0,3,43,10,0.117,"OK"),("bulk_ggbs",0,12,37,10,0.207,"OK"),("rmc",17,11,28,10,0.416,"PRECAUTIONS"),("bulk_ggbs",0,20,45,10,0.43,"PRECAUTIONS"),("bagged_cement",0,9,40,10,0.168,"OK"),("bulk_ggbs",28,10,41,10,0.45,"PRECAUTIONS"),("rmc",0,8,22,9.5,0.045,"OK"),("bulk_ggbs",0,18,42,8.8,0.353,"PRECAUTIONS"),("bulk_ggbs",0,19,29,10,0.265,"OK"),("rmc",0,25,21,10,0.188,"OK"),("bulk_ggbs",17,20,35,10,0.554,"POSSIBLE"),("bulk_ggbs",0,6,40,10,0.162,"OK"),("bulk_ggbs",0,23,38,3.3,0.429,"PRECAUTIONS"),("rmc",0,3,46,10,0.2,"OK"),("bagged_cement",30,25,46,0.2,0.874,"DISPATCH"),("rmc",30,25,48,0.2,0.895,"DISPATCH"),("bagged_cement",12,8,31,5,0.46,"PRECAUTIONS"),("general",0,0,20,10,0.0,"OK"),("bulk_ggbs",30,25,44,1,0.837,"DISPATCH")]

NODE = """
import { worst, score, RAW, WHAT_IF, LIMITS, WEIGHTS, CARGO } from './static/lane.js';
let text = ''; for await (const c of process.stdin) text += c;
const cases = JSON.parse(text), get = { wet: p => p.rain, wind: p => p.wind, heat: p => p.feels_like, visibility: p => p.visibility };
const out = cases.map(([cargo, points]) => score(cargo, worst(points)));
// Sliders: making one thing worse must never lower the risk.
const grid = { wet: [0, .5, 1, 5, 12, 30], wind: [0, 4, 10, 20, 25], heat: [10, 25, 34, 35, 40, 44, 50], visibility: [10000, 7000, 5900, 3000, 200] };
for (const [, points] of cases) for (const k in grid) {
  const start = (k === 'visibility' ? Math.min : Math.max)(...points.map(get[k])); let last = -1;
  for (const v of grid[k]) { const r = WHAT_IF[k](v, start, points); if (r < last - 1e-9) throw new Error(`${k} ${v} lowers the risk: ${JSON.stringify(points)}`); last = r; }
}
console.log(JSON.stringify({ out, LIMITS, WEIGHTS, CARGO }));
"""


def owm(p):
    return {"weather": [{"id": p["code"]}], "rain": {"1h": p["rain"]}, "wind": {"speed": p["wind"]},
            "main": {"feels_like": p["feels_like"]}, "visibility": p["visibility"]}


def server(cargo, points):
    scores = main._lane_scores([owm(p) for p in points], cargo)
    total = main._clamp(sum(scores[k] * main._LANE_WEIGHTS[k] for k in scores))
    return total, main._verdict(total)[0]


def point(code, rain, wind, feels, vis):
    return {"code": code, "rain": rain, "wind": wind, "feels_like": feels, "visibility": vis}


rnd = random.Random(7)
CODES = [200, 211, 300, 321, 500, 502, 531, 600, 616, 701, 721, 741, 781, 800, 804]
grid = [point(*v) for v in itertools.product(CODES, [0, 0.25, 7.5, 30, 80], [0, 4, 15.5, 40], [-5, 34.99, 35, 40, 44], [10000, 6000, 5999, 2250, 0])]
some = [point(rnd.choice(CODES), round(rnd.uniform(0, 40), 2), round(rnd.uniform(0, 30), 2), round(rnd.uniform(-5, 50), 2), rnd.randrange(0, 10001)) for _ in range(12000)]
cases = [(c, [p]) for p in rnd.sample(grid, 2500) for c in main.CARGO_TYPES]
cases += [(rnd.choice(main.CARGO_TYPES), [a, b]) for a, b in zip(some[::2], some[1::2])]
live = [(c, [point(500 if r else 800, r, w, f, int(v * 1000))]) for c, r, w, f, v, *_ in LIVE]

run = subprocess.run(["node", "--input-type=module", "-e", NODE], input=json.dumps(live + cases), text=True, capture_output=True, cwd=ROOT)
if run.returncode:
    sys.exit(run.stderr)
page = json.loads(run.stdout)

assert page["WEIGHTS"] == main._LANE_WEIGHTS, "weights differ"
assert all(page["CARGO"][c][k] == main._CARGO_MULT[k][c] for k in main._CARGO_MULT for c in main.CARGO_TYPES), "cargo sensitivities differ"
VERDICTS = [main._verdict(x)[0] for x in [0, *page["LIMITS"]]]
for (cargo, points), mine in zip(live + cases, page["out"]):
    total, verdict = server(cargo, points)
    assert abs(mine["score"] - total) < 1e-9 and VERDICTS[mine["level"]] == verdict, (cargo, points, mine, total, verdict)
for (c, r, w, f, v, total, word), mine in zip(LIVE, page["out"]):
    assert abs(mine["score"] - total) < 0.0015 and VERDICTS[mine["level"]].split()[-1] == word, (c, r, w, f, v, mine, total)
print(f"Page and server agree on {len(cases)} cases, and on {len(LIVE)} answers from the live app.")
