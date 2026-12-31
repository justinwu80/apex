// Flags, safety cars and weather for the current race, from data/race-control/<id>.json.

const RED = 5;
const STATUS_FLAG = { 4: 'sc', 5: 'red', 6: 'vsc', 7: 'vsc' };
const FLAG_LABEL = {
  red: 'Red flag', sc: 'Safety car', vsc: 'Virtual safety car', double: 'Double yellow', yellow: 'Yellow flag'
};

export async function loadRaceControl(raceId) {
  try {
    const response = await fetch(`data/race-control/${raceId}.json`);
    if (response.ok) return createRaceControl(await response.json());
  } catch (error) {
    console.warn('No race control data:', error);
  }
  return null;
}

function lastAtOrBefore(rows, t) {
  let lo = -1;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (rows[mid][0] <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function createRaceControl(data) {
  const status = data.status ?? [];
  const yellows = (data.yellows ?? []).map(([t0, t1, level, s0, s1, sector]) => ({ t0, t1, level, s0, s1, sector }));
  const phases = status
    .map(([t, code], i) => ({ flag: STATUS_FLAG[code], code, t0: t, t1: status[i + 1]?.[0] ?? Infinity }))
    .filter((p) => p.flag);

  // Jump targets: the first sign of each incident. Flags within a minute belong to the same one.
  const incidents = [];
  for (const t of [...yellows.map((y) => y.t0), ...phases.filter((p) => p.code !== 7).map((p) => p.t0)].sort((a, b) => a - b)) {
    if (!incidents.length || t - incidents.at(-1).last > 60) incidents.push({ t, last: t });
    else incidents.at(-1).last = t;
  }

  return {
    estimated: Boolean(data.estimated),
    grid: data.grid ?? null,
    results: data.results ?? null,
    messages: data.messages ?? [],
    yellows,
    phases,
    incidents: incidents.map((i) => i.t),

    /** What the whole-track flag is at t, and which sector yellows are out. */
    at(t) {
      const phase = phases.find((p) => t >= p.t0 && t < p.t1) ?? null;
      const active = phase?.code === RED ? [] : yellows.filter((y) => t >= y.t0 && t < y.t1);
      const worst = active.some((y) => y.level === 2) ? 'double' : active.length ? 'yellow' : null;
      const flag = phase?.flag ?? worst;
      const sectors = [...new Set(active.map((y) => y.sector).filter((s) => s != null))].sort((a, b) => a - b);
      return {
        flag,
        label: flag ? (phase?.code === 7 ? 'VSC ending' : FLAG_LABEL[flag]) : '',
        sectors,
        active
      };
    },
    messageIndex: (t) => lastAtOrBefore(data.messages ?? [], t),
    weatherAt(t) {
      const rows = data.weather ?? [];
      if (!rows.length) return null;
      const [, air, track, humidity, wind, windDeg, rain] = rows[Math.max(0, lastAtOrBefore(rows, t))];
      return { air, track, humidity, wind, windDeg, rain: Boolean(rain) };
    }
  };
}
