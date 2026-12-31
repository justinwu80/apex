// Where each car belongs on screen: grid slots, retirements and side-by-side spacing.
// Pure logic, no DOM or three.js, so it runs under node for tests.

import { pointAt, sampleAt } from './telemetry.js';

export const CAR_LENGTH = 8.7;
export const CAR_WIDTH = 3.2;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smooth = (x) => { const t = clamp(x, 0, 1); return t * t * t * (t * (6 * t - 15) + 10); };
const median = (v) => [...v].sort((a, b) => a - b)[v.length >> 1];

// ─── Lifecycle: when a car stops, retires or finishes ─────────────────────────

const STOPPED_KMH = 5;
const LONG_STOP_S = 40; // longer than any pit stop: red flags and cars back in the garage
const RETIRE_HOLD_S = 6; // leave a stopped car in view this long so the incident is readable
const FINISH_HOLD_S = 5;
const FADE_S = 2;
const ROLLED = 15; // units: less than this is a crashed car being nudged, not driving
const FINISHED = /^(finished|lapped|\+\d+ laps?|disqualified)$/i;

/**
 * Work out up front when each car should leave the track. The whole race is known, so a car
 * that never moves again is told apart from one waiting out a red flag.
 */
export function planLifecycles(race, results = null) {
  const lastT = Math.max(...race.drivers.map((d) => d.samples.at(-1).t));
  const winner = race.drivers.find((d) => results?.[d.code]?.[0] === 1);
  const flagT = winner ? winner.samples.at(-1).t : lastT - 150;
  for (const driver of race.drivers) {
    const { samples } = driver;
    const end = samples.at(-1);
    const hidden = [];
    // Last moment it was going anywhere: wheel-spin and recovery trucks also register speed.
    let lastMoving = samples.length - 1;
    if (end.s != null) {
      while (lastMoving >= 0 && end.s - samples[lastMoving].s < ROLLED) lastMoving -= 1;
      if (lastMoving >= 0) {
        while (lastMoving < samples.length - 1 && samples[lastMoving + 1].speed >= STOPPED_KMH) lastMoving += 1;
      }
    }
    const status = results?.[driver.code]?.[1];
    const classified = status ? FINISHED.test(status) : true;
    for (let i = 0; i < samples.length;) {
      if (samples[i].speed >= STOPPED_KMH) { i += 1; continue; }
      let j = i;
      while (j < samples.length && samples[j].speed < STOPPED_KMH) j += 1;
      const from = samples[i].t;
      // A retired car that stops with next to nothing left to cover is being recovered from here on.
      const recovered = !classified && i > 0 && j - i >= 15 && end.s - samples[i].s < 0.1 * (race.track.length ?? 0);
      if (recovered) { lastMoving = Math.min(lastMoving, i - 1); break; }
      // Cars held on the grid for a rolling start stay put, but not ones stuck there for minutes.
      const longStop = i === 0 ? LONG_STOP_S * 2 : LONG_STOP_S;
      if (j < samples.length && i <= lastMoving && samples[j].t - from >= longStop) {
        hidden.push([from + RETIRE_HOLD_S, samples[j].t - 1]);
      }
      i = j;
    }
    // "Classified" cars can still have crashed near the end, so the car itself has the last word.
    const parkedFor = lastMoving < 0 ? Infinity : end.t - samples[lastMoving].t;
    const finished = classified && end.t >= flagT - 5 && parkedFor < 15;
    let leavesAt;
    if (lastMoving < 0) leavesAt = samples[0].t; // never took the start
    else if (finished) leavesAt = end.t + FINISH_HOLD_S;
    else leavesAt = samples[lastMoving].t + RETIRE_HOLD_S;
    hidden.push([leavesAt, Infinity]);
    driver.life = {
      hidden,
      finished,
      endT: end.t,
      // Retired cars leave the running order when they stop, not when their data does.
      outAt: finished ? Infinity : lastMoving < 0 ? samples[0].t : samples[lastMoving].t + 1
    };
  }
}

/** When the field next gets going after a stoppage, or null if it never does. */
export function nextRestart(race, t) {
  const ends = race.drivers
    .map((d) => d.life.hidden.find(([, to]) => to > t && to < Infinity)?.[1])
    .filter((to) => to != null)
    .sort((a, b) => a - b);
  // A lone car leaving its garage is not a restart.
  return ends.length > race.drivers.length / 3 ? ends[1] : null;
}

/** 0 = gone, 1 = fully visible. */
export function visibilityAt(driver, t) {
  for (const [from, to] of driver.life.hidden) {
    if (t < from || t > to) continue;
    return Math.max(clamp(1 - (t - from) / FADE_S, 0, 1), clamp(1 - (to - t) / FADE_S, 0, 1));
  }
  return 1;
}

/** 'racing' | 'stopped' (will drive again) | 'out' | 'finished' */
export function phaseAt(driver, t) {
  const { life } = driver;
  if (t >= life.outAt) return 'out';
  if (life.finished && t >= life.endT) return 'finished';
  return life.hidden.some(([from, to]) => t >= from && t < to) ? 'stopped' : 'racing';
}

/** Like sampleAt, but a car whose data ends at speed rolls to a stop instead of freezing. */
export function lifeSampleAt(driver, t, metrics) {
  const end = driver.samples.at(-1);
  if (t <= end.t || end.s == null) return sampleAt(driver.samples, t, metrics);
  const prev = driver.samples.at(-3) ?? end;
  const speed = end.t > prev.t ? (end.s - prev.s) / (end.t - prev.t) : 0;
  const tau = driver.life.finished ? 5 : 1.5;
  const fade = Math.exp(-(t - end.t) / tau);
  const s = end.s + speed * tau * (1 - fade);
  return { ...end, ...pointAt(metrics, s, end.d), s, t, speed: end.speed * fade, throttle: 0, brake: 0 };
}

/**
 * Sort entries ({ driver, sample, phase }) into the running order and give each a `score`, its
 * distance covered. Finishers settle into the official result, and retirements drop to the bottom.
 */
export function rankCars(entries, lapLength, results = null) {
  const finishers = [];
  for (const entry of entries) {
    const { driver, sample, phase } = entry;
    entry.score = sample.s;
    if (phase === 'out') entry.score -= 1e9;
    else if (phase === 'finished') finishers.push(entry);
    // Pit-lane starters sit past the line, ahead of a field that has yet to pass them.
    else if (driver.start?.pitLane && sample.t < 20) entry.score -= 1e6;
  }
  const place = ({ driver }) => results?.[driver.code]?.[0] ?? driver.life.endT;
  finishers.sort((a, b) => place(a) - place(b));
  let ceiling = Infinity;
  finishers.forEach((entry, i) => {
    const laps = Math.round(entry.driver.samples.at(-1).s / lapLength);
    ceiling = Math.min(ceiling, laps * lapLength);
    entry.score = ceiling + (finishers.length - i) * 1e-3;
  });
  return entries.sort((a, b) => b.score - a.score);
}

// ─── Starting grid ────────────────────────────────────────────────────────────

export const GRID_SPACING = 5.6; // real slots are ~3.5 units apart, but the cars are drawn oversized
export const GRID_LATERAL = 2.9;
const PIT_LATERAL = 9.5; // just off the road
const RELEASE_DISTANCE = 900;

/**
 * Give every car a staggered slot from the official grid, anchored to where the field really
 * lined up. Cars ease from their slot onto their telemetry over the first few corners.
 */
export function planStartGrid(race, grid, metrics) {
  const cars = race.drivers
    .filter((d) => d.samples[0]?.s != null)
    .map((driver) => ({ driver, s0: driver.samples[0].s, d0: driver.samples[0].d, slot: grid?.[driver.code] ?? null }));
  if (!cars.length) return null;

  const known = cars.filter((c) => c.slot > 0).length >= cars.length / 2;
  if (!known) {
    // No official grid: line up in telemetry order, or by who moves first when everyone shares a spot.
    [...cars].sort((a, b) => b.s0 - a.s0 || a.driver.samples[0].t - b.driver.samples[0].t)
      .forEach((c, i) => { c.slot = i + 1; });
  }

  const slotted = cars.filter((c) => c.slot > 0).sort((a, b) => a.slot - b.slot);
  const gaps = [];
  for (let i = 1; i < slotted.length; i += 1) {
    const gap = (slotted[i - 1].s0 - slotted[i].s0) / (slotted[i].slot - slotted[i - 1].slot);
    if (gap > 0) gaps.push(gap);
  }
  const realGap = gaps.length ? median(gaps) : 0;
  const pole = median(slotted.map((c) => c.s0 + (c.slot - 1) * realGap));

  // Results give some pit-lane starters a slot at the back, but the car is out at the pit exit.
  for (const c of slotted) {
    const expected = pole - (c.slot - 1) * realGap;
    const atBack = c.slot > cars.length - 5;
    if (atBack && Math.abs(c.d0) > 3 && c.s0 - expected > 25) c.slot = 0;
  }

  let back = Math.max(...cars.map((c) => c.slot));
  let pitAhead = Infinity;
  const slots = [];
  for (const c of cars.filter((x) => !(x.slot > 0)).sort((a, b) => b.s0 - a.s0)) {
    // Grid 0 means a pit-lane start. Some of those cars still formed up behind the grid.
    const inPitLane = Math.abs(c.d0) > 3 || c.s0 > pole + 25;
    if (!inPitLane) { back += 1; c.slot = back; continue; }
    pitAhead = Math.min(c.s0, pitAhead - CAR_LENGTH - 1.5);
    stage(c, pitAhead, (c.d0 > 0 ? 1 : -1) * PIT_LATERAL, true);
  }
  for (const c of cars) {
    if (!(c.slot > 0)) continue;
    const s = pole - (c.slot - 1) * GRID_SPACING;
    const d = c.slot % 2 ? GRID_LATERAL : -GRID_LATERAL;
    stage(c, s, d, false);
    slots.push({ s, d, code: c.driver.code });
  }
  return { slots, frontS: pole + CAR_LENGTH / 2 + 2, length: metrics.totalLength };

  function stage(c, s, d, pitLane) {
    const offset = s - c.s0;
    c.driver.start = {
      s0: c.s0, offset, d, pitLane,
      // Stretch the blend for big corrections so no car visibly surges or crawls.
      release: Math.max(RELEASE_DISTANCE, Math.abs(offset) * 8)
    };
  }
}

/** Shift a sample toward its grid slot, fully at rest on the grid and not at all once released. */
export function stageSample(driver, sample, metrics) {
  const { start } = driver;
  if (!start || sample.s == null) return sample;
  const travelled = sample.s - start.s0;
  if (travelled >= start.release) return sample;
  const s = sample.s + start.offset * (1 - smooth(travelled / start.release));
  const d = sample.d + (start.d - sample.d) * (1 - smooth(travelled / 450));
  return { ...sample, ...pointAt(metrics, s, d), s, d };
}

// ─── Side-by-side spacing ─────────────────────────────────────────────────────

const LANE = CAR_WIDTH + 0.3;
const NOSE_TO_TAIL = CAR_LENGTH + 0.3;
const APPROACH = 10.4; // start easing apart here, fully apart by NOSE_TO_TAIL
const GLIDE = 0.5; // queue shifts happen at this fraction of the lane-change rate, so swaps do not surge
const ROW = APPROACH; // two cars per row, with rows just clear of the lane rule so a lane can be shared

/**
 * Distance along the track to draw each car at. In a tight pack the real gaps are shorter than
 * the drawn cars, so stretch the queue back until no more than two run side by side.
 */
function stretchQueue(cars, lapLength) {
  const out = cars.map((c) => c.s);
  const queue = cars
    .map((c, i) => ({ i, at: ((c.s % lapLength) + lapLength) % lapLength, fixed: c.fixed }))
    .filter((c) => !c.fixed)
    .sort((a, b) => b.at - a.at);
  if (queue.length < 3) return out;
  // The track is a loop: begin behind the longest empty stretch so the queue has a front.
  let first = 0;
  let longest = -1;
  queue.forEach((c, k) => {
    const ahead = k ? queue[k - 1].at : queue.at(-1).at + lapLength;
    if (ahead - c.at > longest) { longest = ahead - c.at; first = k; }
  });
  const at = [];
  for (let k = 0; k < queue.length; k += 1) {
    const c = queue[(first + k) % queue.length];
    const raw = c.at - (first + k >= queue.length ? lapLength : 0);
    at.push(Math.min(raw, at[k - 1] ?? Infinity, (at[k - 2] ?? Infinity) - ROW));
    out[c.i] = cars[c.i].s + at[k] - raw;
  }
  return out;
}

/**
 * Keeps cars from overlapping by easing them into lanes. Real gaps are often shorter than the
 * oversized cars. Which side a car takes is remembered, so pairs never swap back and forth.
 */
export function createLaneSolver() {
  const lateral = new Map();
  const setback = new Map();
  return {
    reset: () => { lateral.clear(); setback.clear(); },
    /**
     * cars: [{ code, s, d, fixed }]. Fixed cars (stopped, or waiting in the pit lane) are steered
     * around but never queued behind. dt in real seconds; snap jumps straight to the answer.
     * Returns Map(code -> { s, d }).
     */
    step(cars, { dt, rate, snap, lapLength, limit }) {
      const blend = snap ? 1 : 1 - Math.exp(-dt * rate);
      const glide = snap ? 1 : 1 - Math.exp(-dt * rate * GLIDE);
      const queued = stretchQueue(cars, lapLength);
      const along = cars.map((c, i) => {
        const before = setback.get(c.code) ?? 0;
        const after = before + (queued[i] - c.s - before) * glide;
        setback.set(c.code, after);
        return c.s + after;
      });
      const want = cars.map((c) => (c.fixed ? c.d : clamp(c.d, -limit, limit)));
      const held = cars.map((c, i) => (snap ? want[i] : lateral.get(c.code) ?? want[i]));
      const pairs = [];
      for (let i = 0; i < cars.length; i += 1) {
        for (let j = i + 1; j < cars.length; j += 1) {
          let ds = (along[i] - along[j]) % lapLength;
          if (ds > lapLength / 2) ds -= lapLength;
          else if (ds < -lapLength / 2) ds += lapLength;
          const near = smooth((APPROACH - Math.abs(ds)) / (APPROACH - NOSE_TO_TAIL));
          if (near <= 0) continue;
          let side = held[i] - held[j];
          if (Math.abs(side) < 0.2) side = want[i] - want[j];
          if (Math.abs(side) < 0.2) side = cars[i].code < cars[j].code ? 1 : -1;
          if (cars[i].fixed && cars[j].fixed) continue;
          pairs.push([i, j, Math.sign(side), near * LANE]);
        }
      }
      for (let pass = 0; pass < 12 && pairs.length; pass += 1) {
        for (const [i, j, side, gap] of pairs) {
          const short = gap - (want[i] - want[j]) * side;
          if (short <= 0) continue;
          // Whatever one car cannot give, at the edge of the road or parked, the other takes.
          const give = (k, amount) => {
            if (cars[k].fixed) return 0;
            const before = want[k];
            want[k] = clamp(before + amount, -limit, limit);
            return Math.abs(want[k] - before);
          };
          const left = short - give(i, (side * short) / 2) - give(j, (-side * short) / 2);
          if (left > 1e-6) give(i, side * (left - give(j, -side * left)));
        }
      }
      const out = new Map();
      cars.forEach((c, i) => {
        const x = held[i] + (want[i] - held[i]) * blend;
        lateral.set(c.code, x);
        out.set(c.code, { s: along[i], d: x });
      });
      return out;
    }
  };
}
