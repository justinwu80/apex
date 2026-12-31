// Track geometry and telemetry playback. No DOM or three.js, so it runs under node for tests.
//
// Positions are track coordinates: `s` is unwrapped distance along the centerline and `d` the
// signed offset to its left, both in scene units.

const lerp = (a, b, t) => a + (b - a) * t;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function buildTrackMetrics(centerline) {
  const points = centerline.map(([x, y]) => ({ x, y }));
  const n = points.length;
  const cumulative = [0];
  const segmentLengths = [];
  for (let i = 0; i < n; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % n];
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    segmentLengths.push(length);
    cumulative.push(cumulative[i] + length);
  }
  const tangents = points.map((p, i) => {
    const prev = points[(i - 1 + n) % n];
    const next = points[(i + 1) % n];
    const before = segmentLengths[(i - 1 + n) % n] || 1;
    const after = segmentLengths[i] || 1;
    const dx = (next.x - p.x) / after + (p.x - prev.x) / before;
    const dy = (next.y - p.y) / after + (p.y - prev.y) / before;
    const size = Math.hypot(dx, dy) || 1;
    return { x: dx / size, y: dy / size };
  });
  return { points, cumulative, segmentLengths, tangents, totalLength: cumulative[n] };
}

/** Scene position and unit heading at (s, d), on a C1 Hermite curve through the centerline. */
export function pointAt(metrics, s, d) {
  const { points, cumulative, segmentLengths, tangents, totalLength } = metrics;
  const n = points.length;
  const u = ((s % totalLength) + totalLength) % totalLength;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cumulative[mid] <= u) lo = mid;
    else hi = mid - 1;
  }
  const a = points[lo];
  const b = points[(lo + 1) % n];
  const ta = tangents[lo];
  const tb = tangents[(lo + 1) % n];
  const len = segmentLengths[lo] || 1e-6;
  const f = (u - cumulative[lo]) / len;
  const f2 = f * f;
  const f3 = f2 * f;
  const h00 = 2 * f3 - 3 * f2 + 1;
  const h10 = (f3 - 2 * f2 + f) * len;
  const h01 = -2 * f3 + 3 * f2;
  const h11 = (f3 - f2) * len;
  const x = h00 * a.x + h10 * ta.x + h01 * b.x + h11 * tb.x;
  const y = h00 * a.y + h10 * ta.y + h01 * b.y + h11 * tb.y;
  const g00 = 6 * f2 - 6 * f;
  const g10 = (3 * f2 - 4 * f + 1) * len;
  const g11 = (3 * f2 - 2 * f) * len;
  const dx = g00 * a.x + g10 * ta.x - g00 * b.x + g11 * tb.x;
  const dy = g00 * a.y + g10 * ta.y - g00 * b.y + g11 * tb.y;
  const size = Math.hypot(dx, dy) || 1;
  const tx = dx / size;
  const ty = dy / size;
  return { x: x - ty * d, y: y + tx * d, tx, ty };
}

function expandRuns(runs, n) {
  const out = new Array(n);
  let k = 0;
  for (let i = 0; i + 1 < runs.length; i += 2) {
    for (let j = 0; j < runs[i + 1] && k < n; j += 1) out[k++] = runs[i];
  }
  while (k < n) out[k++] = runs[runs.length - 2] ?? 0;
  return out;
}

const JUMP = 25; // units/s beyond what the speed trace allows: far outside GPS noise
const JUMP_BLEND_S = 12;

/**
 * When a car's GPS drops out it stalls, then leaps to catch up. The speed trace keeps going,
 * so follow that instead and feed the correction in gradually on either side of the leap.
 */
function calmJumps(s, speed, step, metersPerUnit) {
  const n = s.length;
  const travelled = [0]; // distance according to the speed trace alone
  for (let k = 1; k < n; k += 1) {
    travelled.push(travelled[k - 1] + ((speed[k] + speed[k - 1]) / 2 / 3.6 / metersPerUnit) * step);
  }
  const jumps = [];
  for (let k = 1; k < n; k += 1) {
    if ((s[k] - s[k - 1] - travelled[k] + travelled[k - 1]) / step > JUMP) jumps.push(k);
  }
  if (!jumps.length || jumps.length > 12) return; // constant leaping means the speed trace is wrong too
  const reach = Math.round(JUMP_BLEND_S / step);
  for (let j = 0; j < jumps.length;) {
    let end = j;
    while (end + 1 < jumps.length && jumps[end + 1] - jumps[end] < 2 * reach) end += 1;
    const from = Math.max(0, jumps[j] - reach);
    const to = Math.min(n - 1, jumps[end] + reach);
    const drift0 = s[from] - travelled[from];
    const drift1 = s[to] - travelled[to];
    for (let k = from + 1; k < to; k += 1) {
      const f = (k - from) / (to - from);
      s[k] = clamp(travelled[k] + drift0 + (drift1 - drift0) * f * f * (3 - 2 * f), s[k - 1], s[to]);
    }
    j = end + 1;
  }
}

/** Turn an apex-columnar-1 pack into per-driver sample arrays. Other formats pass through. */
export function expandRace(race) {
  if (race?.format !== 'apex-columnar-1') return race;
  const metrics = buildTrackMetrics(race.track.centerline);
  const step = 1 / (race.sampleHz || 1);
  for (const driver of race.drivers) {
    const n = driver.d.length;
    const laps = expandRuns(driver.lap, n);
    const positions = expandRuns(driver.pos, n);
    let s10 = driver.s0;
    // Grid slots behind the line belong to lap 0, not to the end of lap 1.
    if (s10 > metrics.totalLength * 5) s10 -= Math.round(metrics.totalLength * 10);
    const progress = [s10 / 10];
    for (const ds of driver.ds) progress.push((s10 += ds) / 10);
    if (race.track.metersPerUnit) calmJumps(progress, driver.v, step, race.track.metersPerUnit);
    driver.samples = laps.map((lap, k) => {
      const s = progress[k];
      const d = driver.d[k] / 100;
      const { x, y } = pointAt(metrics, s, d);
      return {
        t: driver.t0 + k * step, lap, position: positions[k], x, y, s, d,
        speed: driver.v[k], throttle: driver.thr[k] / 100, brake: driver.brk[k] / 100
      };
    });
    for (const key of ['ds', 'd', 'v', 'thr', 'brk', 'lap', 'pos']) delete driver[key];
  }
  return race;
}

/** Sample at time t. Progress uses a monotone cubic, so cars never run backwards between samples. */
export function sampleAt(samples, t, metrics) {
  if (!samples?.length) return { t, lap: 1, position: 1, x: 0, y: 0, speed: 0, throttle: 0, brake: 0 };
  const last = samples.length - 1;
  if (t <= samples[0].t) return samples[0];
  if (t >= samples[last].t) return samples[last];
  let lo = 0;
  let hi = last;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = samples[lo];
  const b = samples[lo + 1];
  const before = samples[Math.max(0, lo - 1)];
  const after = samples[Math.min(last, lo + 2)];
  const span = Math.max(0.001, b.t - a.t);
  const f = clamp((t - a.t) / span, 0, 1);
  const channels = {
    t,
    lap: a.lap,
    position: a.position,
    speed: lerp(a.speed, b.speed, f),
    throttle: lerp(a.throttle, b.throttle, f),
    brake: lerp(a.brake, b.brake, f)
  };
  if (!metrics || a.s == null) {
    return { ...channels, x: lerp(a.x, b.x, f), y: lerp(a.y, b.y, f) };
  }
  const slope0 = (a.s - before.s) / Math.max(0.001, a.t - before.t);
  const slope1 = (b.s - a.s) / span;
  const slope2 = (after.s - b.s) / Math.max(0.001, after.t - b.t);
  const harmonic = (p, q) => (p * q <= 0 ? 0 : 2 / (1 / p + 1 / q));
  const startSlope = lo === 0 ? (a.speed < 1 ? 0 : slope1) : harmonic(slope0, slope1);
  const endSlope = harmonic(slope1, slope2);
  const f2 = f * f;
  const f3 = f2 * f;
  const s = (2 * f3 - 3 * f2 + 1) * a.s + (f3 - 2 * f2 + f) * startSlope * span
    + (-2 * f3 + 3 * f2) * b.s + (f3 - f2) * endSlope * span;
  const d = lerp(a.d || 0, b.d || 0, f);
  return { ...channels, ...pointAt(metrics, s, d), s, d };
}
