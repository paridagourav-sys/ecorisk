// EcoRisk's route rules, copied from main.py (_lane_scores and _verdict) so the page can answer "what if" at once.
// main.py stays the source. tests/check_rules.py fails if the two ever disagree.
export const WEIGHTS = { wet: 0.35, wind: 0.25, heat: 0.2, visibility: 0.2 };
export const LIMITS = [0.3, 0.55, 0.75];
export const CARGO = {
  bagged_cement: { wet: 1.5, wind: 0.9, heat: 0.9, visibility: 1 },
  bulk_ggbs: { wet: 0.8, wind: 1.4, heat: 1, visibility: 1.1 },
  rmc: { wet: 1.1, wind: 1, heat: 1.4, visibility: 1.2 },
  general: { wet: 1, wind: 1, heat: 1, visibility: 1 },
};
const KEYS = Object.keys(WEIGHTS);

// 0 to 1 at three decimals, rounding exact halves to the even digit as Python does
function clamp(v) {
  v = Math.min(Math.max(v, 0), 1);
  const n = Math.floor(v * 1000);
  return Number.isInteger(v * 16) && v * 1000 - n === 0.5 ? (n + (n % 2)) / 1000 : +v.toFixed(3);
}

const within = (code, from) => code >= from && code < from + 100;
const storm = p => within(p.code, 200), haze = p => within(p.code, 700);
const sky = p => (storm(p) ? 0.6 : within(p.code, 500) ? 0.4 : within(p.code, 300) ? 0.15 : 0);

// How bad each reading is before the cargo is considered. Rain in mm an hour, wind in m/s, visibility in metres.
export const RAW = {
  wet: p => sky(p) + Math.min(p.rain / 30, 0.4),
  wind: p => Math.min(Math.max(p.wind - 4, 0) / 22, 0.75) + (storm(p) ? 0.25 : 0),
  heat: p => { const f = p.feels_like; return f >= 44 ? 0.9 : f >= 40 ? 0.65 : f >= 35 ? 0.4 : Math.max(0, (f - 25) / 30); },
  visibility: p => { const v = p.visibility < 6000 ? clamp((6000 - p.visibility) / 6000) : 0; return haze(p) ? Math.max(v, 0.5) : v; },
};

// A route is scored on the worse of its two ends, factor by factor.
export const worst = points => Object.fromEntries(KEYS.map(k => [k, Math.max(0, ...points.map(RAW[k]))]));

export function score(cargo, raw) {
  const parts = {};
  let sum = 0;
  for (const k of KEYS) sum += parts[k] = clamp(raw[k] * CARGO[cargo][k]) * WEIGHTS[k];
  const total = clamp(sum);
  return { score: total, parts, level: LIMITS.filter(l => total >= l).length };
}

// "What if the worst reading were v instead?" A storm or haze reported now still counts while conditions are no better than now (start).
export const WHAT_IF = {
  wet: (v, start, points) => { const now = Math.max(...points.map(sky)); return v <= 0 ? 0 : (v <= start ? now : Math.max(now, 0.4)) + Math.min(v / 30, 0.4); },
  wind: (v, start, points) => RAW.wind({ code: 0, wind: v }) + (points.some(storm) ? 0.25 : 0),
  heat: v => RAW.heat({ feels_like: v }),
  visibility: (v, start, points) => RAW.visibility({ code: v < start && points.some(haze) ? 700 : 0, visibility: v }),
};
