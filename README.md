# Apex: 3D F1 Race Replay

Interactive 3D replays of Formula 1 races from 2020–2025, built with Three.js and real [FastF1](https://github.com/theOehrly/Fast-F1) telemetry.

**[Open the live demo](https://justinwu80.github.io/apex/)**

- 131 races, selectable by season
- Telemetry snapped to the circuit and smoothed with a Rauch-Tung-Striebel Kalman smoother
- Free orbit, follow car, TV chase, and TV action cameras
- Playback from 0.5x to 64x

## Run locally

There is no build step. Serve the folder with any static server:

```bash
git clone https://github.com/justinwu80/apex.git
cd apex
python3 -m http.server 8000
```

Then open <http://localhost:8000>.

## Export race data

```bash
python3 -m pip install fastf1 numpy
python3 tools/export_races.py --years 2025 --rounds 1 2 3
```

This writes race packs to `data/races/` and refreshes `data/races.json`. Races that are already exported are skipped unless you pass `--force`.

## Layout

| Path | Contents |
| --- | --- |
| `index.html`, `apex-chrome.css` | Page and interface |
| `assets/` | Compiled viewer (JavaScript and CSS) |
| `data/` | Race catalog and compressed race packs |
| `models/`, `greenbull.glb` | Car models |
| `tools/` | Telemetry export and track alignment |

Apex is an unofficial project and is not affiliated with Formula 1.
