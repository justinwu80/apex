#!/usr/bin/env python3
"""Export historical F1 races into JSON files consumed by the 3D replay web app.

Single race:
  python scripts/export_fastf1_event.py --year 2025 --round 1

Batch export (all races in a season):
  python scripts/export_fastf1_event.py --year 2025 --all

The script automatically:
  - Saves to public/data/races/<slug>.json
  - Updates public/data/races.json with the new entry
"""

from __future__ import annotations

import argparse
import gzip
import json
import re
import sys
import unicodedata
from pathlib import Path


RACES_MANIFEST = Path("public/data/races.json")
RACES_DIR = Path("public/data/races")

ROUND_SLUG = {
    "Australian Grand Prix": "australia",
    "Chinese Grand Prix": "china",
    "Japanese Grand Prix": "japan",
    "Bahrain Grand Prix": "bahrain",
    "Saudi Arabian Grand Prix": "saudi",
    "Miami Grand Prix": "miami",
    "Emilia Romagna Grand Prix": "emilia-romagna",
    "Monaco Grand Prix": "monaco",
    "Spanish Grand Prix": "spain",
    "Canadian Grand Prix": "canada",
    "Austrian Grand Prix": "austria",
    "British Grand Prix": "britain",
    "Belgian Grand Prix": "belgium",
    "Hungarian Grand Prix": "hungary",
    "Dutch Grand Prix": "netherlands",
    "Italian Grand Prix": "italy",
    "Azerbaijan Grand Prix": "azerbaijan",
    "Singapore Grand Prix": "singapore",
    "United States Grand Prix": "usa",
    "Mexico City Grand Prix": "mexico",
    "São Paulo Grand Prix": "brazil",
    "Las Vegas Grand Prix": "las-vegas",
    "Qatar Grand Prix": "qatar",
    "Abu Dhabi Grand Prix": "abu-dhabi",
}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--year", type=int, required=True, help="Season year, e.g. 2025")
    parser.add_argument("--round", type=int, dest="round_number", help="Round number (1-based). Omit with --all to export every round.")
    parser.add_argument("--gp", help="Grand Prix name or substring accepted by FastF1 (alternative to --round)")
    parser.add_argument("--all", action="store_true", dest="export_all", help="Export every race in the season")
    parser.add_argument("--session", default="R", help="FastF1 session code (default: R for Race)")
    parser.add_argument("--cache", default=".fastf1-cache")
    parser.add_argument("--drivers", nargs="*", help="Optional subset of driver codes to export")
    parser.add_argument("--sample-step", type=int, default=4, help="Keep every Nth telemetry row (default: 4)")
    parser.add_argument("--scene-height", type=float, default=725.0)
    parser.add_argument("--skip-existing", action="store_true", help="Skip races whose output file already exists")
    return parser.parse_args()


def finite(value: object, fallback: float = 0.0) -> float:
    try:
        result = float(value)
    except (TypeError, ValueError):
        return fallback
    if result != result:
        return fallback
    return result


def slugify(text: str) -> str:
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    text = re.sub(r"[^\w\s-]", "", text).strip().lower()
    return re.sub(r"[\s_]+", "-", text)


def load_manifest() -> list[dict]:
    if RACES_MANIFEST.exists():
        data = json.loads(RACES_MANIFEST.read_text(encoding="utf-8"))
        return data.get("races", [])
    return []


def save_manifest(races: list[dict]) -> None:
    RACES_MANIFEST.parent.mkdir(parents=True, exist_ok=True)
    RACES_MANIFEST.write_text(
        json.dumps({"races": races}, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )


def upsert_manifest(entry: dict) -> None:
    """Add or update a race entry in races.json, keeping existing order."""
    races = load_manifest()
    # Remove demo/sample entries temporarily so real races appear first
    samples = [r for r in races if r.get("sample")]
    real = [r for r in races if not r.get("sample")]

    existing_idx = next((i for i, r in enumerate(real) if r["id"] == entry["id"]), None)
    if existing_idx is not None:
        real[existing_idx] = entry
    else:
        # Insert in round order (id is "YEAR-RR-slug")
        real.append(entry)
        real.sort(key=lambda r: r["id"])

    save_manifest(real + samples)


def export_session(fastf1, args, event_name: str, round_number: int, location: str) -> bool:
    """Export one race session. Returns True on success."""
    slug = ROUND_SLUG.get(event_name, slugify(event_name))
    race_id = f"{args.year}-{round_number:02d}-{slug}"
    output_path = RACES_DIR / f"{race_id}.json.gz"

    if args.skip_existing and output_path.exists():
        print(f"  [skip] {race_id} already exported")
        return True

    print(f"  Exporting {args.year} Rd {round_number}: {event_name} …", flush=True)

    try:
        session = fastf1.get_session(args.year, round_number, args.session)
        session.load(laps=True, telemetry=True, weather=False, messages=False)
    except Exception as exc:
        print(f"  [warn] Could not load session: {exc}")
        return False

    drivers = args.drivers or list(session.drivers)
    driver_payloads = []
    centerline: list[list[float]] = []
    race_start_candidates: list[float] = []

    for driver_id in drivers:
        driver_laps = session.laps.pick_drivers(driver_id)
        if driver_laps.empty:
            continue

        driver_info = session.get_driver(driver_id)
        code = driver_info.get("Abbreviation") or str(driver_id)
        team_color = f"#{driver_info.get('TeamColor', '999999')}"
        telemetry = driver_laps.get_telemetry().iloc[:: max(args.sample_step, 1)].copy()
        telemetry = telemetry.dropna(subset=["X", "Y"])
        time_column = "SessionTime" if "SessionTime" in telemetry.columns else "Time"
        telemetry = telemetry.dropna(subset=[time_column])

        if telemetry.empty:
            continue

        lap_windows = []
        for lap in driver_laps.itertuples():
            start = getattr(lap, "LapStartTime", None)
            lap_time = getattr(lap, "LapTime", None)
            lap_number = int(getattr(lap, "LapNumber", 1) or 1)
            if start is None or lap_time is None:
                continue
            if lap_number == 1:
                race_start_candidates.append(start.total_seconds())
            position = finite(getattr(lap, "Position", 0), fallback=0)
            lap_windows.append((start.total_seconds(), (start + lap_time).total_seconds(), lap_number, position))

        samples = []
        for row in telemetry.itertuples():
            session_seconds = getattr(row, time_column).total_seconds()
            lap_number, position = lap_info_for_time(lap_windows, session_seconds)
            samples.append({
                "t": finite(session_seconds),
                "lap": lap_number,
                "position": position,
                "x": finite(row.X),
                "y": finite(row.Y),
                "speed": finite(getattr(row, "Speed", 0)),
                "throttle": finite(getattr(row, "Throttle", 0)) / 100,
                "brake": 1.0 if bool(getattr(row, "Brake", False)) else 0.0,
                "distance": finite(getattr(row, "Distance", 0)),
                "relativeDistance": finite(getattr(row, "RelativeDistance", 0)),
            })

        if not centerline:
            fastest = driver_laps.pick_fastest()
            if fastest is not None:
                lap_tel = fastest.get_telemetry().dropna(subset=["X", "Y"]).iloc[:: max(args.sample_step, 1)]
                centerline = [[finite(row.X), finite(row.Y)] for row in lap_tel.itertuples()]

        driver_payloads.append({"code": code, "number": str(driver_info.get("DriverNumber", driver_id)), "teamColor": team_color, "samples": samples})

    if not driver_payloads:
        print(f"  [warn] No telemetry samples for {event_name}")
        return False

    race_zero = min(race_start_candidates) if race_start_candidates else min(
        d["samples"][0]["t"] for d in driver_payloads if d["samples"]
    )
    for driver in driver_payloads:
        filtered = []
        for s in driver["samples"]:
            s["t"] -= race_zero
            if s["t"] >= 0:
                filtered.append(s)
        driver["samples"] = filtered

    exported_drivers = [d for d in driver_payloads if d["samples"]]
    centerline, exported_drivers = normalize_scene(centerline, exported_drivers, args.scene_height)

    event = session.event
    output = {
        "event": {
            "year": args.year,
            "name": str(event.get("EventName", event_name)),
            "circuit": str(event.get("Location", location)),
        },
        "track": {"centerline": centerline, "width": 5.5},
        "drivers": exported_drivers,
    }

    RACES_DIR.mkdir(parents=True, exist_ok=True)
    with gzip.open(output_path, "wt", encoding="utf-8") as f:
        json.dump(output, f, separators=(",", ":"))
    size_mb = output_path.stat().st_size / 1_048_576
    print(f"  [ok] {output_path} — {len(exported_drivers)} drivers, {size_mb:.1f} MB")

    # Register in races.json
    short_name = event_name.replace(" Grand Prix", " GP")
    upsert_manifest({
        "id": race_id,
        "label": f"{args.year} {short_name}",
        "url": f"data/races/{race_id}.json.gz",
    })
    return True


def main() -> None:
    args = parse_args()

    try:
        import fastf1
    except ImportError as exc:
        raise SystemExit("Install FastF1: python -m pip install fastf1") from exc

    cache_path = Path(args.cache)
    cache_path.mkdir(parents=True, exist_ok=True)
    fastf1.Cache.enable_cache(str(cache_path))

    if args.export_all:
        schedule = fastf1.get_event_schedule(args.year, include_testing=False)
        ok = 0
        fail = 0
        for _, row in schedule.iterrows():
            rn = int(row["RoundNumber"])
            if rn < 1:
                continue
            success = export_session(fastf1, args, str(row["EventName"]), rn, str(row["Location"]))
            if success:
                ok += 1
            else:
                fail += 1
        print(f"\nDone: {ok} exported, {fail} failed/skipped")
        return

    # Single race
    if args.round_number:
        schedule = fastf1.get_event_schedule(args.year, include_testing=False)
        row = schedule[schedule["RoundNumber"] == args.round_number].iloc[0]
        export_session(fastf1, args, str(row["EventName"]), args.round_number, str(row["Location"]))
    elif args.gp:
        session = fastf1.get_session(args.year, args.gp, args.session)
        session.load(laps=False, telemetry=False, weather=False, messages=False)
        event = session.event
        rn = int(event["RoundNumber"])
        export_session(fastf1, args, str(event["EventName"]), rn, str(event["Location"]))
    else:
        print("Specify --round N, --gp NAME, or --all", file=sys.stderr)
        sys.exit(1)


def lap_info_for_time(lap_windows, session_seconds):
    for start, end, lap_number, position in lap_windows:
        if start <= session_seconds <= end:
            return lap_number, position
    if not lap_windows:
        return 1, 0
    nearest = min(lap_windows, key=lambda w: abs(w[0] - session_seconds))
    return nearest[2], nearest[3]


def normalize_scene(centerline, drivers, scene_height):
    xs = [p[0] for p in centerline]
    ys = [p[1] for p in centerline]
    for driver in drivers:
        xs.extend(s["x"] for s in driver["samples"])
        ys.extend(s["y"] for s in driver["samples"])

    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    center_x = (min_x + max_x) / 2
    center_y = (min_y + max_y) / 2
    scale = scene_height / max(max_y - min_y, 1)

    normalized_centerline = [[(p[0] - center_x) * scale, (p[1] - center_y) * scale] for p in centerline]
    for driver in drivers:
        for s in driver["samples"]:
            s["x"] = (s["x"] - center_x) * scale
            s["y"] = (s["y"] - center_y) * scale

    return normalized_centerline, drivers


if __name__ == "__main__":
    main()
