# Apex: 3D F1 Race Replay

Interactive 3D replays of Formula 1 races from 2020–2025, built with Three.js and real [FastF1](https://github.com/theOehrly/Fast-F1) telemetry.

**[Open the live demo](https://justinwu80.github.io/apex/)**

- 131 races, selectable by season
- Telemetry snapped to the circuit and smoothed with a Rauch-Tung-Striebel Kalman smoother
- Yellow, red and safety car periods light up on the track, mini-map and timeline, with race control messages
- Cars line up on the real starting grid, and leave the track when they crash or retire
- Free orbit, follow car, TV chase, and TV action cameras. Drag to spin any of them
- Playback from 0.5x to 64x

## Run locally

Serve the folder with any static server:

```bash
git clone https://github.com/justinwu80/apex.git
cd apex
python3 -m http.server 8000
```

Then open <http://localhost:8000>.

## Controls

| Input | Action |
| --- | --- |
| Drag, scroll, double-click | Spin, zoom, reset the camera |
| Space | Play or pause |
| Left / Right | Skip 10 seconds (60 with Shift) |
| Up / Down | Change speed |
| N | Jump to the next incident |
| C | Change camera |
| R | Reset the view |

## Export race data

```bash
python3 -m pip install fastf1 numpy
python3 tools/export_races.py --years 2025 --rounds 1 2 3
```

This writes race packs to `data/races/` and refreshes `data/races.json`. Races that are already exported are skipped unless you pass `--force`.

Then add flags, starting grid, results and weather for any new races:

```bash
python3 tools/export_race_control.py
```

This writes `data/race-control/`. Flags come from F1 live timing (2021–22) and [OpenF1](https://openf1.org) (2023 on). Neither has 2020, so those flags are estimated from the cars' telemetry and labelled as such in the viewer.

## Layout

| Path | Contents |
| --- | --- |
| `index.html`, `apex-chrome.css` | Page and interface |
| `assets/` | Compiled viewer (JavaScript and CSS) |
| `viewer-src/` | Viewer source, and how to rebuild it |
| `data/` | Race catalog, compressed race packs, flags and results |
| `models/`, `greenbull.glb` | Car models |
| `tools/` | Telemetry and race control export, track alignment |

Apex is an unofficial project and is not affiliated with Formula 1.
