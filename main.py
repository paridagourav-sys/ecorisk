"""EcoRisk — Climate & Logistics Weather Risk Intelligence.

FastAPI backend with two products:
  1. Climate Risk  — POST /api/climate-risk  (location + property type)
  2. Lane Risk     — POST /api/lane-risk     (origin -> destination + cargo type)

Weather comes from OpenWeatherMap. If OPENWEATHER_API_KEY is not set, the app
runs in DEMO MODE: deterministic synthetic weather derived from the location
name, clearly flagged in every response so it is never mistaken for live data.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import time
from pathlib import Path
from typing import Any

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

load_dotenv()

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"

OWM_KEY = os.getenv("OPENWEATHER_API_KEY", "")
DEMO_MODE = not OWM_KEY
GEO_URL = "https://api.openweathermap.org/geo/1.0/direct"
WEATHER_URL = "https://api.openweathermap.org/data/2.5/weather"

app = FastAPI(
    title="EcoRisk — Climate & Logistics Weather Risk API",
    version="1.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


# ── Models ────────────────────────────────────────────────────────────────────

class ClimateRequest(BaseModel):
    location: str
    property_type: str  # residential | commercial | industrial | agricultural


class LaneRequest(BaseModel):
    origin: str
    destination: str
    cargo_type: str  # bagged_cement | bulk_ggbs | rmc | general


class Factor(BaseModel):
    key: str
    label: str
    icon: str
    score: float  # 0–1
    level: str    # low | medium | high | critical
    detail: str


class Weather(BaseModel):
    place: str
    temperature: float
    feels_like: float
    humidity: int
    wind_speed: float       # m/s
    rain_1h: float          # mm/h
    visibility: int         # metres
    cloud_cover: int        # %
    description: str
    lat: float
    lon: float


# ── Weather sourcing ──────────────────────────────────────────────────────────

def _demo_weather(place: str) -> dict[str, Any]:
    """Deterministic synthetic weather so demo mode is stable per location."""
    h = int(hashlib.sha256(place.strip().lower().encode()).hexdigest(), 16)
    temp = 18 + (h % 200) / 10.0            # 18.0–37.9 °C
    humidity = 35 + (h >> 8) % 60           # 35–94 %
    wind = ((h >> 16) % 140) / 10.0         # 0–13.9 m/s
    rain = ((h >> 24) % 100) / 12.0 if (h >> 32) % 3 == 0 else 0.0
    codes = [800, 801, 802, 500, 501, 741, 211]
    wid = codes[(h >> 40) % len(codes)]
    desc = {800: "clear sky", 801: "few clouds", 802: "scattered clouds",
            500: "light rain", 501: "moderate rain", 741: "fog",
            211: "thunderstorm"}[wid]
    return {
        "name": place.strip().title(),
        "weather": [{"id": wid, "description": desc}],
        "main": {"temp": round(temp, 1), "feels_like": round(temp + humidity / 40, 1),
                 "humidity": humidity},
        "wind": {"speed": round(wind, 1), "deg": (h >> 48) % 360},
        "rain": {"1h": round(rain, 1)} if rain else {},
        "visibility": 2000 if wid == 741 else 10000,
        "clouds": {"all": (h >> 12) % 101},
        "coord": {"lat": round(10 + (h % 2000) / 100, 4),
                  "lon": round(70 + ((h >> 20) % 2000) / 100, 4)},
        "_display": place.strip().title(),
    }


async def _geocode(client: httpx.AsyncClient, location: str) -> tuple[float, float, str]:
    r = await client.get(GEO_URL, params={"q": location, "limit": 1, "appid": OWM_KEY})
    if r.status_code not in (200, 400, 404):  # bad key, rate limit or outage, so not the visitor's spelling
        raise HTTPException(502, "Weather service unavailable.")
    if r.status_code != 200 or not r.json():
        raise HTTPException(404, f"Location '{location}' not found. Try 'City, IN'.")
    d = r.json()[0]
    name = d.get("local_names", {}).get("en") or d.get("name", location)
    state = d.get("state", "")
    country = d.get("country", "")
    display = ", ".join(p for p in (name, state, country) if p)
    return d["lat"], d["lon"], display


# 10-minute in-memory weather cache — keeps the lane board within API limits
_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_CACHE_TTL = 600


async def _get_weather(location: str) -> dict[str, Any]:
    if DEMO_MODE:
        return _demo_weather(location)
    key = location.strip().lower()
    hit = _CACHE.get(key)
    if hit and time.time() - hit[0] < _CACHE_TTL:
        return hit[1]
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            lat, lon, display = await _geocode(client, location)
            r = await client.get(WEATHER_URL, params={
                "lat": lat, "lon": lon, "appid": OWM_KEY, "units": "metric"})
    except httpx.HTTPError:  # timeout or no connection
        raise HTTPException(502, "Weather service unavailable.") from None
    if r.status_code != 200:
        raise HTTPException(502, "Weather service unavailable.")
    w = r.json()
    w["_display"] = display
    _CACHE[key] = (time.time(), w)
    return w


def _snapshot(w: dict[str, Any]) -> Weather:
    return Weather(
        place=w.get("_display", w.get("name", "")),
        temperature=round(w["main"]["temp"], 1),
        feels_like=round(w["main"]["feels_like"], 1),
        humidity=w["main"]["humidity"],
        wind_speed=round(w["wind"]["speed"], 1),
        rain_1h=float(w.get("rain", {}).get("1h", 0.0)),
        visibility=int(w.get("visibility", 10000)),
        cloud_cover=w["clouds"]["all"],
        description=w["weather"][0]["description"].capitalize(),
        lat=w["coord"]["lat"],
        lon=w["coord"]["lon"],
    )


def _reading(w: dict[str, Any]) -> dict[str, Any]:
    """The exact, unrounded values _lane_scores uses, so the page can work out what-ifs."""
    return {
        "code": w["weather"][0]["id"],
        "rain": float(w.get("rain", {}).get("1h", 0.0)),
        "wind": w["wind"]["speed"],
        "feels_like": w["main"]["feels_like"],
        "visibility": int(w.get("visibility", 10000)),
    }


# ── Scoring helpers ───────────────────────────────────────────────────────────

def _level(score: float) -> str:
    if score < 0.25:
        return "low"
    if score < 0.50:
        return "medium"
    if score < 0.75:
        return "high"
    return "critical"


def _clamp(x: float) -> float:
    return round(min(max(x, 0.0), 1.0), 3)


# ── Product 1: climate risk engine ────────────────────────────────────────────

PROPERTY_TYPES = ("residential", "commercial", "industrial", "agricultural")

# factor -> property-type sensitivity multiplier
_PROP_MULT = {
    "flood":   {"residential": 1.0, "commercial": 1.1, "industrial": 0.95, "agricultural": 1.3},
    "fire":    {"residential": 1.0, "commercial": 0.85, "industrial": 1.2, "agricultural": 1.4},
    "wind":    {"residential": 1.0, "commercial": 1.1, "industrial": 0.9, "agricultural": 1.2},
    "heat":    {"residential": 1.0, "commercial": 0.9, "industrial": 1.15, "agricultural": 1.25},
    "drought": {"residential": 0.8, "commercial": 0.7, "industrial": 0.9, "agricultural": 1.6},
}

_CLIMATE_WEIGHTS = {"flood": 0.30, "fire": 0.25, "wind": 0.20, "heat": 0.15, "drought": 0.10}


def _climate_scores(w: dict[str, Any], prop: str) -> dict[str, float]:
    wid = w["weather"][0]["id"]
    temp = w["main"]["temp"]
    feels = w["main"]["feels_like"]
    hum = w["main"]["humidity"]
    wind = w["wind"]["speed"]
    rain = float(w.get("rain", {}).get("1h", 0.0))

    # Flood: driven by active precipitation intensity + saturation
    flood = 0.0
    if 200 <= wid < 300:
        flood += 0.5   # thunderstorm
    elif 500 <= wid < 600:
        flood += 0.35  # rain
    elif 300 <= wid < 400:
        flood += 0.15  # drizzle
    flood += min(rain / 40.0, 0.35) + (hum / 100) * 0.15

    # Fire: hot + dry + windy; active rain suppresses it
    if 200 <= wid < 700:
        fire = 0.03
    else:
        fire = max(0.0, (temp - 22) / 38) * 0.45 + (1 - hum / 100) * 0.30 + min(wind / 25, 0.25)

    # Wind: sustained speed, thunderstorm adds gust risk
    wind_r = min(max(wind - 3, 0) / 28.0, 0.6)
    if 200 <= wid < 300:
        wind_r += 0.3

    # Heat/cold stress on the feels-like scale
    if feels >= 42:
        heat = 0.92
    elif feels >= 36:
        heat = 0.70
    elif feels >= 31:
        heat = 0.45
    elif feels <= -5:
        heat = 0.55
    else:
        heat = max(0.0, (feels - 22) / 30)
    if temp > 30:
        heat += (hum / 100) * 0.12  # humid heat is worse

    # Drought: prolonged-dryness proxy — dry air + heat, zeroed by rain
    if rain > 1 or 200 <= wid < 600:
        drought = 0.05
    else:
        drought = (1 - hum / 100) * 0.55 + max(0.0, (temp - 26) / 35) * 0.45

    raw = {"flood": flood, "fire": fire, "wind": wind_r, "heat": heat, "drought": drought}
    return {k: _clamp(v * _PROP_MULT[k][prop]) for k, v in raw.items()}


_CLIMATE_META = {
    "flood":   ("Flood & Rain", "🌊"),
    "fire":    ("Fire Risk", "🔥"),
    "wind":    ("Wind & Storm", "💨"),
    "heat":    ("Temperature Stress", "🌡️"),
    "drought": ("Drought & Dryness", "☀️"),
}

_CLIMATE_RECS = {
    "flood": {
        "critical": ["Move stock and valuables above ground level now", "Do not drive through waterlogged roads"],
        "high": ["Check drainage and flood barriers today", "Track local flood alerts"],
        "medium": ["Clear gutters and drains", "Verify flood insurance cover"],
    },
    "fire": {
        "critical": ["No open flames or hot work — extreme fire weather", "Keep an evacuation route ready"],
        "high": ["Suspend outdoor burning", "Clear dry vegetation near the structure"],
        "medium": ["Check extinguishers and smoke detectors"],
    },
    "wind": {
        "critical": ["Secure or remove all loose outdoor items", "Avoid non-essential travel"],
        "high": ["Secure signage, sheds and temporary structures", "Park vehicles away from trees"],
        "medium": ["Inspect roof sheets and fastenings"],
    },
    "heat": {
        "critical": ["No outdoor work 11am–4pm", "Set up shaded rest and hydration points"],
        "high": ["Rotate outdoor staff frequently", "Check cooling and ventilation systems"],
        "medium": ["Keep drinking water accessible on site"],
    },
    "drought": {
        "critical": ["Start water rationing", "Audit irrigation and storage immediately"],
        "high": ["Restrict non-essential water use"],
        "medium": ["Review water conservation plan"],
    },
}


# ── Product 2: lane risk engine (logistics) ───────────────────────────────────

CARGO_TYPES = ("bagged_cement", "bulk_ggbs", "rmc", "general")

# factor -> cargo sensitivity. Bagged cement is ruined by rain; bulkers are
# top-heavy in wind; RMC is time-critical so anything that slows the lane hurts.
_CARGO_MULT = {
    "wet":        {"bagged_cement": 1.5, "bulk_ggbs": 0.8, "rmc": 1.1, "general": 1.0},
    "wind":       {"bagged_cement": 0.9, "bulk_ggbs": 1.4, "rmc": 1.0, "general": 1.0},
    "heat":       {"bagged_cement": 0.9, "bulk_ggbs": 1.0, "rmc": 1.4, "general": 1.0},
    "visibility": {"bagged_cement": 1.0, "bulk_ggbs": 1.1, "rmc": 1.2, "general": 1.0},
}

_LANE_WEIGHTS = {"wet": 0.35, "wind": 0.25, "heat": 0.20, "visibility": 0.20}

_LANE_META = {
    "wet":        ("Rain & Waterlogging", "🌧️"),
    "wind":       ("Crosswind & Storm", "💨"),
    "heat":       ("Heat & Driver Fatigue", "🥵"),
    "visibility": ("Visibility & Fog", "🌫️"),
}


def _lane_scores(points: list[dict[str, Any]], cargo: str) -> dict[str, float]:
    """Score the lane on the WORST conditions observed across its points."""
    wet = wind = heat = vis = 0.0
    for w in points:
        wid = w["weather"][0]["id"]
        rain = float(w.get("rain", {}).get("1h", 0.0))
        p_wet = 0.0
        if 200 <= wid < 300:
            p_wet = 0.6
        elif 500 <= wid < 600:
            p_wet = 0.4
        elif 300 <= wid < 400:
            p_wet = 0.15
        p_wet += min(rain / 30.0, 0.4)

        p_wind = min(max(w["wind"]["speed"] - 4, 0) / 22.0, 0.75)
        if 200 <= wid < 300:
            p_wind += 0.25

        feels = w["main"]["feels_like"]
        p_heat = 0.9 if feels >= 44 else 0.65 if feels >= 40 else 0.4 if feels >= 35 else max(0.0, (feels - 25) / 30)

        visibility = int(w.get("visibility", 10000))
        p_vis = _clamp((6000 - visibility) / 6000) if visibility < 6000 else 0.0
        if 700 <= wid < 800:  # mist/fog/haze codes
            p_vis = max(p_vis, 0.5)

        wet, wind, heat, vis = max(wet, p_wet), max(wind, p_wind), max(heat, p_heat), max(vis, p_vis)

    raw = {"wet": wet, "wind": wind, "heat": heat, "visibility": vis}
    return {k: _clamp(v * _CARGO_MULT[k][cargo]) for k, v in raw.items()}


_LANE_RECS = {
    "wet": {
        "critical": ["Hold bagged dispatches until rain clears — soaked bags are write-offs", "Use fully tarpaulin-covered vehicles only"],
        "high": ["Double-tarp bagged cement and check sheet condition before gate-out", "Avoid known waterlogging stretches; brief drivers on diversions"],
        "medium": ["Tarp all bagged loads; verify sheeting at loading point"],
    },
    "wind": {
        "critical": ["Hold empty bulkers and high-sided vehicles — overturn risk", "Reduce speed limits for the lane"],
        "high": ["Cap bulker speed; avoid overtaking on exposed stretches"],
        "medium": ["Brief drivers on gust-prone sections (bridges, open highway)"],
    },
    "heat": {
        "critical": ["Shift departures to early morning / night slots", "Mandatory rest halts every 2 hours; check tyre pressures cold"],
        "high": ["Schedule RMC deliveries outside peak heat — reduced workability window", "Ensure drinking water in every cab"],
        "medium": ["Plan shaded rest halts on long hauls"],
    },
    "visibility": {
        "critical": ["Hold night dispatches — dense fog on route", "Convoy with fog lamps only if delivery is unavoidable"],
        "high": ["Delay pre-dawn departures until visibility improves"],
        "medium": ["Fog lamps on; increase following distance"],
    },
}


# Common IGS dispatch corridors (Odisha cement/GGBS logistics)
PRESET_LANES = [
    {"name": "Kalinganagar → Bhubaneswar", "origin": "Jajpur, IN", "destination": "Bhubaneswar, IN"},
    {"name": "Kalinganagar → Meramandali", "origin": "Jajpur, IN", "destination": "Dhenkanal, IN"},
    {"name": "Kalinganagar → Koira", "origin": "Jajpur, IN", "destination": "Koira, Odisha, IN"},
    {"name": "Rajgangpur → Bhubaneswar", "origin": "Rajgangpur, IN", "destination": "Bhubaneswar, IN"},
    {"name": "Jharsuguda → Bhubaneswar (NH53)", "origin": "Jharsuguda, IN", "destination": "Bhubaneswar, IN"},
    {"name": "Banharpali → Baloda Bazar", "origin": "Belpahar, IN", "destination": "Balodabazar, IN"},
    {"name": "Paradeep → Bhubaneswar", "origin": "Paradip, IN", "destination": "Bhubaneswar, IN"},
]


def _verdict(score: float) -> tuple[str, str]:
    if score < 0.30:
        return "DISPATCH OK", "Conditions are fine for normal dispatch on this lane."
    if score < 0.55:
        return "DISPATCH WITH PRECAUTIONS", "Dispatch can proceed — apply the precautions below."
    if score < 0.75:
        return "HIGH RISK — RESCHEDULE IF POSSIBLE", "Only time-critical loads should move; apply all precautions."
    return "HOLD DISPATCH", "Conditions are severe — hold non-critical dispatches and reassess."


# ── Shared assembly ───────────────────────────────────────────────────────────

def _build_factors(scores: dict[str, float], meta: dict, details: dict[str, str]) -> list[Factor]:
    return [
        Factor(key=k, label=meta[k][0], icon=meta[k][1], score=s,
               level=_level(s), detail=details[k])
        for k, s in scores.items()
    ]


def _pick_recs(scores: dict[str, float], recs: dict) -> list[str]:
    out: list[str] = []
    for k, s in sorted(scores.items(), key=lambda x: -x[1]):
        out.extend(recs[k].get(_level(s), []))
    return list(dict.fromkeys(out))[:8]


# ── Routes ────────────────────────────────────────────────────────────────────

@app.get("/health")
def health() -> dict:
    return {"status": "ok", "demo_mode": DEMO_MODE}


@app.post("/api/climate-risk")
async def climate_risk(req: ClimateRequest) -> dict:
    prop = req.property_type.strip().lower()
    if prop not in PROPERTY_TYPES:
        raise HTTPException(400, f"property_type must be one of {PROPERTY_TYPES}")
    if not req.location.strip():
        raise HTTPException(400, "location is required")

    w = await _get_weather(req.location)
    snap = _snapshot(w)
    scores = _climate_scores(w, prop)
    details = {
        "flood": f"Rain {snap.rain_1h:.1f} mm/h · Humidity {snap.humidity}%",
        "fire": f"{snap.temperature:.0f}°C · Humidity {snap.humidity}% · Wind {snap.wind_speed:.1f} m/s",
        "wind": f"Wind {snap.wind_speed:.1f} m/s",
        "heat": f"Feels like {snap.feels_like:.0f}°C",
        "drought": f"Humidity {snap.humidity}% · {snap.temperature:.0f}°C",
    }
    overall = _clamp(sum(scores[k] * _CLIMATE_WEIGHTS[k] for k in scores))
    return {
        "demo_mode": DEMO_MODE,
        "location": snap.place,
        "property_type": prop,
        "weather": snap.model_dump(),
        "overall_score": overall,
        "overall_level": _level(overall),
        "factors": [f.model_dump() for f in _build_factors(scores, _CLIMATE_META, details)],
        "recommendations": _pick_recs(scores, _CLIMATE_RECS),
    }


async def _assess_lane(origin: str, destination: str, cargo: str) -> dict:
    w_o = await _get_weather(origin)
    w_d = await _get_weather(destination)
    snap_o, snap_d = _snapshot(w_o), _snapshot(w_d)

    scores = _lane_scores([w_o, w_d], cargo)
    worst = max((snap_o, snap_d), key=lambda s: s.rain_1h)
    details = {
        "wet": f"Worst on lane: {worst.rain_1h:.1f} mm/h rain",
        "wind": f"Max wind {max(snap_o.wind_speed, snap_d.wind_speed):.1f} m/s",
        "heat": f"Max feels-like {max(snap_o.feels_like, snap_d.feels_like):.0f}°C",
        "visibility": f"Min visibility {min(snap_o.visibility, snap_d.visibility) / 1000:.1f} km",
    }
    overall = _clamp(sum(scores[k] * _LANE_WEIGHTS[k] for k in scores))
    verdict, verdict_note = _verdict(overall)
    return {
        "demo_mode": DEMO_MODE,
        "origin": snap_o.model_dump(),
        "destination": snap_d.model_dump(),
        "readings": [_reading(w_o), _reading(w_d)],
        "cargo_type": cargo,
        "overall_score": overall,
        "overall_level": _level(overall),
        "verdict": verdict,
        "verdict_note": verdict_note,
        "factors": [f.model_dump() for f in _build_factors(scores, _LANE_META, details)],
        "recommendations": _pick_recs(scores, _LANE_RECS),
    }


@app.post("/api/lane-risk")
async def lane_risk(req: LaneRequest) -> dict:
    cargo = req.cargo_type.strip().lower()
    if cargo not in CARGO_TYPES:
        raise HTTPException(400, f"cargo_type must be one of {CARGO_TYPES}")
    if not req.origin.strip() or not req.destination.strip():
        raise HTTPException(400, "origin and destination are required")
    return await _assess_lane(req.origin, req.destination, cargo)


@app.get("/api/lanes")
def lanes() -> dict:
    return {"lanes": PRESET_LANES}


@app.get("/api/lane-board")
async def lane_board(cargo_type: str = "bagged_cement") -> dict:
    cargo = cargo_type.strip().lower()
    if cargo not in CARGO_TYPES:
        raise HTTPException(400, f"cargo_type must be one of {CARGO_TYPES}")

    async def one(lane: dict) -> dict:
        try:
            r = await _assess_lane(lane["origin"], lane["destination"], cargo)
            top = max(r["factors"], key=lambda f: f["score"])
            return {
                "name": lane["name"],
                "origin": r["origin"]["place"],
                "destination": r["destination"]["place"],
                "score": r["overall_score"],
                "level": r["overall_level"],
                "verdict": r["verdict"],
                "top_factor": f"{top['icon']} {top['label']}",
                "top_factor_score": top["score"],
                "error": None,
            }
        except HTTPException as e:
            return {"name": lane["name"], "origin": lane["origin"],
                    "destination": lane["destination"], "score": None, "level": None,
                    "verdict": None, "top_factor": None, "top_factor_score": None,
                    "error": str(e.detail)}

    rows = await asyncio.gather(*(one(lane) for lane in PRESET_LANES))
    rows = sorted(rows, key=lambda r: -(r["score"] or 0))
    return {"demo_mode": DEMO_MODE, "cargo_type": cargo, "rows": rows}


@app.get("/")
def home() -> FileResponse:
    index = STATIC_DIR / "index.html"
    if not index.exists():
        raise HTTPException(404, "static/index.html not found")
    return FileResponse(index)


if STATIC_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")
