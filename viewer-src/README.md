# Viewer source

The source for the viewer in `../assets/`. The changes that used to live only in the compiled file (track alignment, smoothing, lane spacing) have been ported back here, so edit this and rebuild rather than patching `../assets/`.

```bash
cd viewer-src
npm ci
npx vite build
```

That overwrites the script and stylesheet in `../assets/`. The page itself is `../index.html`, with extra styles in `../apex-chrome.css`. After a build, bump the `?v=` on the links in `../index.html` so browsers pick up the new files.

| File | Contents |
| --- | --- |
| `src/main.js` | Scene, cameras, interface, playback |
| `src/telemetry.js` | Track geometry, unpacking race data, interpolation |
| `src/field.js` | Starting grid, retirements, running order, side-by-side spacing |
| `src/raceControl.js` | Flags, safety cars, messages, weather |

`index.html` and `scripts/` here are from the original May 2026 version and are not used by the build.
