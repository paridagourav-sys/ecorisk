# EcoRisk — Climate & Logistics Weather Risk Intelligence

A FastAPI + static-frontend web app with two products on one risk engine:

1. **Buildings (climate risk)** — enter a location and property type (residential / commercial / industrial / agricultural); get a 0–100 weighted risk score across five factors (flood, fire, wind, temperature stress, drought) with recommended actions.
2. **Routes (lane risk)** — the logistics sub-product, and the page the app opens on. Enter a dispatch lane (origin plant → destination) and cargo type (bagged cement / bulk GGBS / RMC / general); get a lane risk score, a **dispatch verdict** (OK → precautions → reschedule → hold), and fleet-specific precautions. Cargo sensitivity is built in — e.g. rain weighs 1.5× for bagged cement, crosswind 1.4× for bulkers, heat 1.4× for RMC. The page shows the points each kind of weather adds, what would change the answer, and sliders to try other weather.

Weather comes live from OpenWeatherMap (free tier). With no API key set, the app runs in **demo mode** — deterministic synthetic weather, clearly flagged in the UI.

Built by **Gourav Parida** · original concept inspired by public climate-risk tools; all code written from scratch.

---

## Tech stack

- Backend: FastAPI (Python) — `main.py` holds the app, both risk engines, and routes
- Frontend: one static page with no build step: `static/index.html`, `static/style.css`, `static/app.js`
- `static/lane.js`: a copy of the lane scoring rules, so the sliders answer at once. **If the rules in `main.py` change, change this file too** and run the check below
- Font: Archivo (`static/archivo.woff2`, SIL Open Font License in `static/archivo.LICENSE`)
- Weather: OpenWeatherMap geocoding + current-weather APIs via `httpx`
- Hosting: Vercel Python serverless (`api/index.py` + `vercel.json`)

## API

| Endpoint | Body | Returns |
|---|---|---|
| `GET /health` | — | `{status, demo_mode}` |
| `POST /api/climate-risk` | `{location, property_type}` | score, level, 5 factors, weather, recommendations |
| `POST /api/lane-risk` | `{origin, destination, cargo_type}` | score, verdict, 4 factors, origin+destination weather, the exact readings scored, precautions |
| `GET /api/lanes` | — | the seven preset lanes |
| `GET /api/lane-board?cargo_type=` | — | all preset lanes scored, worst first |

An unknown place returns 404. A weather service that refuses or doesn't answer returns 502.

Interactive docs at `/docs`.

## Run locally

```bash
cd "EcoRisk"
uv venv --python 3.11
uv pip install -r requirements.txt --python .venv/bin/python
cp .env.example .env          # add OPENWEATHER_API_KEY for live data (optional)
.venv/bin/python -m uvicorn main:app --port 8010
# open http://localhost:8010
```

No key → demo mode (synthetic weather, banner shown).

## Check the rules

```bash
.venv/bin/python tests/check_rules.py    # needs Node
```

Compares `static/lane.js` with `main.py` on 16,000 generated cases, and both with 19 answers saved from the live app.

## Deploy to Vercel

1. Push this folder to a GitHub repo.
2. Import the repo in Vercel (framework: Other — `vercel.json` is already configured).
3. Project Settings → Environment Variables → add `OPENWEATHER_API_KEY`.
4. Deploy.

## How the scoring works

Each factor maps current weather readings (rain intensity, wind speed, feels-like temperature, humidity, visibility, weather condition codes) to a 0–1 score, multiplied by a property-type or cargo-type sensitivity, then combined with fixed weights into the overall score:

- Climate: flood 30% · fire 25% · wind 20% · heat 15% · drought 10%
- Lane: wet 35% · wind 25% · heat 20% · visibility 20% — scored on the **worst** conditions across the lane's points

Rule-based by design: every score is explainable, which is the point for a risk product. The rules are set by hand and haven't been tested against real delivery records. They use current weather at the two ends of the lane, not the road in between or a forecast.

## License

MIT
