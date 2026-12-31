#!/usr/bin/env python3
"""Export flags, starting grid, results and weather for every Apex race pack.

Race packs in ``data/races/`` only hold car telemetry. This writes a small
sidecar per race to ``data/race-control/<race id>.json`` with everything the
viewer needs to tell the story of the race:

    status    [[t, code]]               1 clear, 4 safety car, 5 red flag, 6 VSC, 7 VSC ending
    yellows   [[t0, t1, n, s0, s1, sector]]  n = 1 single / 2 double, s0..s1 along the centerline
    messages  [[t, kind, text]]         race control messages worth showing
    grid      {code: slot}              starting slot (0 = pit lane)
    results   {code: [pos, status]}     classification
    weather   [[t, air, track, humidity, wind m/s, wind deg, rain]]
    estimated true                      flags were inferred from telemetry, not from race control

Times are seconds on the race pack's own clock. The clocks are matched on lap
changes, which both sides record, so packs never need re-exporting.

Sources: F1 live timing through FastF1 where its archive has the race (2021-22),
OpenF1 (2023 on), and otherwise (2020) an estimate from the cars themselves.

Usage:
    python3 tools/export_race_control.py [--only 2021-10 2024] [--force] [--jobs 4]
"""
from __future__ import annotations

import argparse
import gzip
import json
import re
import sys
import time
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path

import numpy as np
import requests

sys.path.insert(0, str(Path(__file__).resolve().parent))
from track_align import Track  # noqa: E402

try:
    import fastf1
    from fastf1 import _api
    from fastf1.mvapi.api import get_circuit
except ImportError:
    print("fastf1 required", file=sys.stderr)
    raise

ROOT = Path(__file__).resolve().parent.parent
OPENF1 = "https://api.openf1.org/v1/"
JOLPICA = "https://api.jolpi.ca/ergast/f1/"
CLEAR, SC, RED, VSC, VSC_ENDING = 1, 4, 5, 6, 7
SKIP_MESSAGE = re.compile(r"BLUE FLAG|DELETED|PIT EXIT|RISK OF RAIN|TIMED AT|CORRECTION|WILL START AT")


# --- Sources. Each returns {"messages", "laps", "weather", "circuit"} on its own clock. ---

def clock_seconds(text: str) -> float:
    h, m, s = text.split(":")
    return int(h) * 3600 + int(m) * 60 + float(s)


def from_fastf1(year: int, rnd: int) -> dict | None:
    session = fastf1.get_session(year, rnd, "R")
    raw = _api.fetch_page(session.api_path, "race_control_messages")
    if not raw:
        return None
    messages = []
    for stamp, payload in raw:
        msgs = payload.get("Messages", [])
        for m in msgs.values() if isinstance(msgs, dict) else msgs:
            messages.append({"t": clock_seconds(stamp), "category": m.get("Category"), "flag": m.get("Flag"),
                             "scope": m.get("Scope"), "sector": m.get("Sector"), "text": m.get("Message", "")})
    session.load(laps=True, telemetry=False, weather=True, messages=False)
    starts = session.laps["LapStartTime"].dt.total_seconds()
    weather = [(w["Time"].total_seconds(), w["AirTemp"], w["TrackTemp"], w["Humidity"], w["WindSpeed"],
                w["WindDirection"], w["Rainfall"]) for _, w in session.weather_data.iterrows()]
    return {
        "messages": messages,
        "laps": [(d, int(n), t) for d, n, t in zip(session.laps["Driver"], session.laps["LapNumber"], starts)],
        "weather": weather,
        "circuit": session.session_info["Meeting"]["Circuit"]["Key"],
    }


def get_json(url: str) -> dict | list:
    for attempt in range(6):
        r = requests.get(url, timeout=90)
        if r.status_code != 429:
            break
        time.sleep(15 * (attempt + 1))
    r.raise_for_status()
    return r.json()


def fetch_openf1(cache: Path, name: str, query: str) -> list[dict]:
    path = cache / f"openf1-{name}.json"
    if path.exists():
        return json.loads(path.read_text())
    rows = get_json(OPENF1 + query)
    path.write_text(json.dumps(rows))
    time.sleep(0.5)  # the free tier allows 3 requests per second
    return rows


def load_openf1_year(cache: Path, year: int) -> dict[str, dict]:
    """Every race of a season, keyed by date. Season-wide queries keep this to a few requests."""
    span, lap_span = (f"{f}>={year}-01-01&{f}<{year + 1}-01-01" for f in ("date", "date_start"))
    sessions = fetch_openf1(cache, f"sessions-{year}", f"sessions?year={year}&session_name=Race")
    keys = {s["session_key"] for s in sessions}
    tables = {
        "messages": fetch_openf1(cache, f"race-control-{year}", f"race_control?{span}"),
        "weather": fetch_openf1(cache, f"weather-{year}", f"weather?{span}"),
        "laps": [row for lap in (5, 15, 30)
                 for row in fetch_openf1(cache, f"laps{lap}-{year}", f"laps?lap_number={lap}&{lap_span}")],
    }
    by_key = {k: {n: [] for n in tables} for k in keys}
    for name, rows in tables.items():
        for row in rows:
            if row["session_key"] in keys:
                by_key[row["session_key"]][name].append(row)
    return {s["date_start"][:10]: {**by_key[s["session_key"]], "circuit": s["circuit_key"]} for s in sessions}


def from_openf1(cache: Path, year: int, rnd: int, pack: dict) -> dict | None:
    day = fastf1.get_event(year, rnd)["EventDate"]
    races = load_openf1_year(cache, year)
    # Keys are UTC dates, which roll over during night races in the Americas.
    race = races.get(str(day)[:10]) or races.get(str(day + timedelta(days=1))[:10])
    if not race or not race["messages"]:
        return None

    def ts(text):
        return datetime.fromisoformat(text).timestamp()

    codes = {int(d["number"]): d["code"] for d in pack["drivers"]}
    return {
        "messages": sorted(({**m, "t": ts(m["date"]), "text": m["message"]} for m in race["messages"]),
                           key=lambda m: m["t"]),
        "laps": [(codes[r["driver_number"]], r["lap_number"], ts(r["date_start"])) for r in race["laps"]
                 if r["driver_number"] in codes and r["date_start"]],
        "weather": [(ts(w["date"]), w["air_temperature"], w["track_temperature"], w["humidity"], w["wind_speed"],
                     w["wind_direction"], w["rainfall"]) for w in sorted(race["weather"], key=lambda w: w["date"])],
        "circuit": race["circuit"],
    }


def load_results_year(cache: Path, year: int) -> dict[str, list[dict]]:
    """Round -> classification for a season, a page of 100 rows at a time to respect the hourly limit."""
    path = cache / f"results-{year}.json"
    if path.exists():
        return json.loads(path.read_text())
    rounds: dict[str, list[dict]] = {}
    offset, total = 0, 1
    while offset < total:
        data = get_json(f"{JOLPICA}{year}/results.json?limit=100&offset={offset}")["MRData"]
        total = int(data["total"])
        for race in data["RaceTable"]["Races"]:
            rounds.setdefault(race["round"], []).extend(race["Results"])
        offset += 100
        time.sleep(1)
    path.write_text(json.dumps(rounds))
    return rounds


def grid_and_results(cache: Path, year: int, rnd: int, codes: set[str]) -> tuple[dict, dict]:
    grid, results = {}, {}
    for r in load_results_year(cache, year).get(str(rnd), []):
        code = r["Driver"].get("code")
        if code in codes:
            grid[code] = int(r["grid"])
            results[code] = [int(r["position"]), r["status"]]
    return grid, results


# --- Matching the source's clock to the pack's ---

def lap_changes(pack: dict) -> dict[tuple[str, int], float]:
    """(driver, lap) -> pack time at which that lap starts."""
    out = {}
    for drv in pack["drivers"]:
        t = drv["t0"]
        for i in range(0, len(drv["lap"]), 2):
            if i:
                out[drv["code"], drv["lap"][i]] = t
            t += drv["lap"][i + 1] / pack["sampleHz"]
    return out


def race_clock_offset(pack: dict, laps) -> tuple[float, float]:
    """Source time of pack t=0, and the spread of the estimate."""
    changes = lap_changes(pack)
    # A pack sample lands up to one sample period after the true lap change.
    diffs = np.array([st - changes[d, n] for d, n, st in laps if np.isfinite(st) and (d, n) in changes])
    diffs += 0.5 / pack["sampleHz"]
    offset = float(np.median(diffs))
    return offset, float(np.percentile(np.abs(diffs - offset), 80))


# --- Flags ---

def track_status(messages, end: float) -> list[list]:
    out = [[0.0, CLEAR]]

    def put(t, code):
        if 0 < t <= end and out[-1][1] != code:
            out.append([t, code])

    for m in messages:
        text = m["text"].upper()
        if m["category"] == "SafetyCar" or "SAFETY CAR" in text:
            if "VIRTUAL" in text or "VSC" in text:
                if "DEPLOYED" in text:
                    put(m["t"], VSC)
                elif "ENDING" in text:
                    put(m["t"], VSC_ENDING)
            elif "SAFETY CAR DEPLOYED" in text:
                put(m["t"], SC)
        elif m["flag"] == "RED":
            put(m["t"], RED)
        elif m["scope"] == "Track" and m["flag"] in ("CLEAR", "GREEN") and "PIT EXIT" not in text:
            put(m["t"], CLEAR)
    return out


def yellow_spans(messages, end: float) -> list[list]:
    open_flags: dict[int, tuple[float, int]] = {}
    spans = []

    def close(sector, t):
        t0, level = open_flags.pop(sector)
        if t > t0:
            spans.append([t0, t, sector, level])

    for m in messages:
        if m["category"] != "Flag":
            continue
        t, flag, sector = m["t"], m["flag"], m["sector"]
        if m["scope"] == "Track" and flag in ("CLEAR", "GREEN", "RED", "CHEQUERED"):
            for s in list(open_flags):
                close(s, t)
        elif sector is None:
            continue
        elif flag in ("YELLOW", "DOUBLE YELLOW"):
            level = 2 if flag == "DOUBLE YELLOW" else 1
            sector = int(sector)
            if sector in open_flags and open_flags[sector][1] != level:
                close(sector, t)
            open_flags.setdefault(sector, (t, level))
        elif flag in ("CLEAR", "GREEN") and int(sector) in open_flags:
            close(int(sector), t)
    for s in list(open_flags):
        close(s, end)
    return sorted(spans)


def message_kind(m: dict) -> str | None:
    text, flag, cat = m["text"].upper(), m["flag"], m["category"]
    if SKIP_MESSAGE.search(text) or flag == "BLUE":
        return None
    if flag == "CHEQUERED":
        return "end"
    if flag == "RED" or re.search(r"\bRED FLAG", text):
        return "red"
    if cat == "SessionStatus":
        return None
    if cat == "SafetyCar" or "SAFETY CAR" in text:
        return "sc"
    if flag in ("YELLOW", "DOUBLE YELLOW"):
        return "yellow"
    if flag == "CLEAR" and m["scope"] == "Sector":
        return None  # the yellow disappearing already says this
    if flag in ("GREEN", "CLEAR"):
        return "green"
    if cat == "CarEvent" or "STOPPED" in text or "INCIDENT" in text:
        return "incident"
    if "PENALTY" in text or flag in ("BLACK AND WHITE", "BLACK", "BLACK AND ORANGE"):
        return "penalty"
    return "info"


def marshal_sectors(pack: dict, circuit_key: int, year: int) -> tuple[list, float]:
    """Marshal sector starts as arc length on the pack centerline, and the fit residual."""
    info = None
    for y in [year] + sorted((y for y in range(2019, 2027) if y != year), key=lambda y: abs(y - year)):
        info = get_circuit(year=y, circuit_key=circuit_key)
        if info and info.get("marshalSectors"):
            break
    if not info or not info.get("marshalSectors"):
        return [], float("inf")
    line = np.asarray(pack["track"]["centerline"], float)
    outline = np.stack([info["x"], info["y"]], axis=1).astype(float)
    # Packs are the raw F1 coordinates shifted and scaled, so recover that transform.
    scale = float((np.ptp(line, axis=0) / np.ptp(outline, axis=0)).mean())
    shift = (line.min(0) + line.max(0)) / 2 - scale * (outline.min(0) + outline.max(0)) / 2
    track = Track(line)
    for _ in range(15):
        placed = outline * scale + shift
        near = np.array([track.point(np.array([track.project_global(p)[0]]), np.zeros(1))[0] for p in placed[::4]])
        src = outline[::4]
        c_src, c_near = src.mean(0), near.mean(0)
        scale = float(((src - c_src) * (near - c_near)).sum() / ((src - c_src) ** 2).sum())
        shift = c_near - scale * c_src
    residual = float(np.percentile([track.project_global(p)[2] for p in outline * scale + shift], 90))
    out = []
    for m in info["marshalSectors"]:
        p = np.array([m["trackPosition"]["x"], m["trackPosition"]["y"]], float) * scale + shift
        out.append([int(m["number"]), round(track.project_global(p)[0], 1)])
    return sorted(out), residual


def sector_range(sectors: list, number: int, length: float) -> list[float] | None:
    starts = dict(sectors)
    if number not in starts:
        return None
    ordered = [n for n, _ in sorted(sectors, key=lambda s: s[1])]
    after = starts[ordered[(ordered.index(number) + 1) % len(ordered)]]
    return [starts[number], after if after > starts[number] else after + length]


# --- 2020 fallback: no feed kept these races, so read the flags off the cars ---

def driver_arrays(pack: dict, end: float):
    n = int(end * pack["sampleHz"]) + 1
    for drv in pack["drivers"]:
        s = np.r_[drv["s0"], drv["s0"] + np.cumsum(drv["ds"])] / 10
        v = np.asarray(drv["v"], float)
        k0 = int(round(drv["t0"] * pack["sampleHz"]))
        s_all, v_all = np.full(n, np.nan), np.full(n, np.nan)
        m = min(len(v), n - k0)
        s_all[k0:k0 + m], v_all[k0:k0 + m] = s[:m], v[:m]
        yield drv["code"], s_all, v_all


def infer_flags(pack: dict, end: float, results: dict) -> tuple[list, list]:
    """Red flags and safety cars show up as the whole field crawling; yellows as a car stopping for good."""
    length = pack["track"]["length"]
    cars = list(driver_arrays(pack, end))
    s = np.stack([c[1] for c in cars])
    v = np.stack([c[2] for c in cars])
    bins = np.floor(np.nan_to_num(np.mod(s, length)) / 25).astype(int)
    pace = np.array([np.nanpercentile(v[bins == b], 60) if np.any((bins == b) & (v > 60)) else np.nan
                     for b in range(bins.max() + 1)])
    with np.errstate(all="ignore"):
        ratio = np.nanmedian(np.where(np.isfinite(s), v / np.maximum(pace[bins], 60), np.nan), axis=0)
        parked = np.nanmean(np.where(np.isfinite(v), v < 5, np.nan), axis=0)
    ratio = np.convolve(np.nan_to_num(ratio, nan=1.0), np.ones(21) / 21, mode="same")

    def runs(mask, shortest):
        edges = np.flatnonzero(np.diff(np.r_[0, mask.astype(int), 0]))
        return [(a, b) for a, b in zip(edges[::2], edges[1::2]) if b - a >= shortest]

    last_lap = end - 150  # cool-down laps look exactly like a safety car
    status = [[0.0, CLEAR]]
    reds = runs(parked > 0.7, 120)
    slow = runs(ratio < 0.72, 60)
    merged: list[tuple[int, int]] = []
    for a, b in slow:  # one safety car often dips in and out of the threshold
        if merged and a - merged[-1][1] < 90:
            a, b = merged.pop()[0], b
        merged.append((a, b))
    for a, b in merged:
        if a < 45 or b > last_lap:
            continue
        status += [[float(a), SC], [float(b), CLEAR]]
    for a, b in reds:
        status = [x for x in status if not a - 60 <= x[0] <= b + 60] + [[float(a), RED], [float(b), CLEAR]]
    status = sorted(status)
    status = [x for i, x in enumerate(status) if i == 0 or x[1] != status[i - 1][1]]

    yellows = []
    for code, si, vi in cars:
        if results.get(code, [0, ""])[1] in ("Finished",) or "Lap" in results.get(code, [0, ""])[1]:
            continue
        seen = np.flatnonzero(np.isfinite(vi))
        moving = np.flatnonzero(vi > 20)
        if not len(moving) or moving[-1] >= last_lap or seen[-1] - moving[-1] < 5:
            continue
        t0, where = float(moving[-1]), float(si[moving[-1]] % length)
        if min(where, length - where) < 0.04 * length:
            continue  # retired in the pits
        yellows.append([t0, t0 + 45, 2, where - 110, where + 40, None])
    return status, sorted(yellows)


# --- Export ---

def export(job) -> str:
    pack_path, out_dir, cache = job
    race_id = pack_path.name.removesuffix(".json.gz")
    year, rnd = (int(x) for x in race_id.split("-")[:2])
    race_cache = cache / "race-control" / race_id  # one cache per race so workers never share a database
    race_cache.mkdir(parents=True, exist_ok=True)
    fastf1.set_log_level("CRITICAL")
    fastf1.Cache.enable_cache(str(race_cache))
    with gzip.open(pack_path, "rt") as f:
        pack = json.load(f)
    length = pack["track"]["length"]
    end = max(d["t0"] + (len(d["v"]) - 1) / pack["sampleHz"] for d in pack["drivers"])
    grid, results = grid_and_results(cache, year, rnd, {d["code"] for d in pack["drivers"]})
    source = from_openf1(cache, year, rnd, pack) if year >= 2023 else from_fastf1(year, rnd)

    if source is None:
        status, yellows = infer_flags(pack, end, results)
        out = {"estimated": True, "status": status, "yellows": yellows, "messages": [],
               "grid": grid, "results": results, "weather": []}
        note = "ESTIMATED"
    else:
        offset, spread = race_clock_offset(pack, source["laps"])
        messages = [{**m, "t": m["t"] - offset} for m in source["messages"]]
        messages = [m for m in messages if -5 <= m["t"] <= end + 30]
        sectors, residual = marshal_sectors(pack, source["circuit"], year)
        yellows = []
        for t0, t1, sector, level in yellow_spans(messages, end):
            where = sector_range(sectors, sector, length)
            yellows.append([t0, t1, level, *(where or [0.0, length]), sector])
        kinds = [(m, message_kind(m)) for m in messages]
        weather = [[round(max(0.0, w[0] - offset)), *(round(float(x)) for x in w[1:4]), round(float(w[4]), 1),
                    int(w[5]), int(bool(w[6]))] for w in source["weather"] if -90 <= w[0] - offset <= end]
        out = {
            "status": track_status(messages, end),
            "yellows": yellows,
            "messages": [[max(0.0, m["t"]), k, " ".join(m["text"].split())] for m, k in kinds if k],
            "grid": grid, "results": results, "weather": weather,
        }
        note = f"clock±{spread:.1f}s fit={residual:.1f}u sectors={len(sectors)}"

    def tidy(x):
        return [tidy(y) for y in x] if isinstance(x, (list, tuple)) else round(x, 1) if isinstance(x, float) else x

    for key in ("status", "yellows", "messages"):
        out[key] = tidy(out[key])
    (out_dir / f"{race_id}.json").write_text(json.dumps(out, separators=(",", ":"), ensure_ascii=False) + "\n")
    codes = "".join(str(c) for _, c in out["status"])
    return (f"{note} status={codes} yellows={len(out['yellows'])} msgs={len(out['messages'])} "
            f"grid={len(grid)}/{len(pack['drivers'])} weather={len(out['weather'])}")


def attempt(job):
    try:
        return export(job), True
    except Exception as e:
        return f"FAILED {type(e).__name__}: {e}", False


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--only", nargs="+", default=None, help="Race id prefixes, e.g. 2021-10")
    ap.add_argument("--force", action="store_true", help="Rewrite sidecars that already exist")
    ap.add_argument("--jobs", type=int, default=4)
    ap.add_argument("--cache", type=Path, default=ROOT / ".fastf1-cache")
    args = ap.parse_args()
    args.cache.mkdir(parents=True, exist_ok=True)
    out_dir = ROOT / "data/race-control"
    out_dir.mkdir(parents=True, exist_ok=True)
    jobs = []
    for path in sorted((ROOT / "data/races").glob("*.json.gz")):
        race_id = path.name.removesuffix(".json.gz")
        if args.only and not any(race_id.startswith(p) for p in args.only):
            continue
        if args.force or not (out_dir / f"{race_id}.json").exists():
            jobs.append((path, out_dir, args.cache))
    for year in sorted({int(j[0].name[:4]) for j in jobs}):
        # Fill the shared cache once, before the workers read it.
        load_results_year(args.cache, year)
        if year >= 2023:
            load_openf1_year(args.cache, year)
    failed = 0
    with ProcessPoolExecutor(args.jobs) as pool:
        for job, (text, ok) in zip(jobs, pool.map(attempt, jobs)):
            print(job[0].name.removesuffix(".json.gz"), text, flush=True)
            failed += not ok
    if failed:
        sys.exit(f"{failed} of {len(jobs)} failed")


if __name__ == "__main__":
    main()
