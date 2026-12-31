import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { Play, Pause, RotateCcw, SkipForward, Volume2, VolumeX } from 'lucide';
import { buildTrackMetrics, expandRace, pointAt } from './telemetry.js';
import {
  createLaneSolver, lifeSampleAt, nextRestart, phaseAt, planLifecycles, planStartGrid, rankCars, stageSample, visibilityAt,
  CAR_LENGTH, CAR_WIDTH
} from './field.js';
import { loadRaceControl } from './raceControl.js';
import './styles.css';

const TEAM_COLORS = {
  HAM: '#00d2be',
  VER: '#3671c6',
  LEC: '#dc0000',
  NOR: '#ff8700',
  ALO: '#2293d1',
  VET: '#006f62',
  RUS: '#005aff',
  PER: '#fcd700'
};

// 3D GLB Model rotation offset around the vertical Y-axis (in radians).
// If your F1 car model points sideways or backwards, adjust this value:
//   0            = Faces negative Z (standard GLTF forward)
//   Math.PI / 2  = 90 degrees (facing X)
//   Math.PI      = 180 degrees (facing positive Z)
//   -Math.PI / 2 = -90 degrees
const GLB_ROTATION_OFFSET = (-3 * Math.PI) / 4; // The model is authored at 45° to its axes, facing backwards

const state = {
  playing: true,
  elapsed: 0,
  speed: 16,
  duration: 0,
  lastFrame: performance.now(),
  race: null,
  raceOptions: [],
  trackMetrics: null,
  cars: new Map(),
  trails: new Map(),
  cameraMode: 'free',
  followDriver: '',
  lastPositions: [],
  previousRanks: new Map(),
  broadcastFocus: null,
  lastBroadcastSwitchMs: 0,
  // DRS zones: array of {start, end} as fraction [0,1] of track progress
  drsZones: [],
  drsMeshes: [],
  // Audio
  audioCtx: null,
  engineNodes: new Map(), // driverCode -> { osc, gain }
  brakeNodes: new Map(),  // driverCode -> { osc, gain }
  audioStarted: false,
  audioMuted: true, // Default to muted as requested
  carTemplate: null, // Template for loaded 3D GLB model
  zoomScale: 1.0, // Dynamic camera zoom factor (1.0 = standard)
  driverCardElements: new Map(), // Cache for DOM elements to prevent layout thrashing
  // New premium properties
  lightsCountdownActive: false,
  lightsCountdownStartMs: 0,
  startGridLightMeshes: [],
  tvTowers: [],
  lastTowerSwitchTime: 0,
  activeTowerIndex: 0,
  loadingRace: false,
  cardTops: null, // Last layout of the timing cards, for animating position changes
  lanes: createLaneSolver(),
  lastLayoutMs: 0,
  snapLayout: true, // Place cars directly on the next frame instead of easing (after a seek)
  raceControl: null,
  flag: null, // Current entry from raceControl.at()
  flagOverlays: null,
  startGrid: null,
  raining: false,
  lapCount: 0,
  // Drag-to-spin offset applied on top of whichever chase camera is active
  orbit: { yaw: 0, pitch: 0 },
  rig: { position: new THREE.Vector3(), target: new THREE.Vector3() }
};

/** Height of the road surface that cars and flag overlays sit on. */
const ROAD_Y = 0.5;
const CAMERA_MODES = ['free', 'follow', 'broadcast', 'tv-towers'];
const FREE_CAMERA_HOME = new THREE.Vector3(0, 850, 1150);

const canvas = document.querySelector('#scene');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.1;

const scene = new THREE.Scene();
scene.background = new THREE.Color('#0a1510');
scene.fog = new THREE.FogExp2('#0a1510', 0.00055);

const camera = new THREE.PerspectiveCamera(44, 1, 2, 5000);
camera.position.copy(FREE_CAMERA_HOME);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.maxPolarAngle = Math.PI * 0.48;
controls.minDistance = 25;
controls.maxDistance = 1900;
controls.target.set(0, 0, 0);

// Lighting
const sun = new THREE.DirectionalLight('#fff5e8', 3.8);
sun.position.set(-500, 900, 400);
sun.castShadow = true;
sun.shadow.mapSize.width = 2048;
sun.shadow.mapSize.height = 2048;
sun.shadow.camera.near = 10;
sun.shadow.camera.far = 3000;
sun.shadow.camera.left = -1200;
sun.shadow.camera.right = 1200;
sun.shadow.camera.top = 1200;
sun.shadow.camera.bottom = -1200;
sun.shadow.bias = -0.0003;
scene.add(sun);

const fillLight = new THREE.DirectionalLight('#c8e8ff', 0.6);
fillLight.position.set(400, 300, -300);
scene.add(fillLight);

scene.add(new THREE.HemisphereLight('#d7fff4', '#1a3a2a', 1.2));

// Ground
const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(6000, 6000),
  new THREE.MeshStandardMaterial({
    color: '#0e1f14',
    roughness: 0.95,
    metalness: 0.0
  })
);
ground.rotation.x = -Math.PI / 2;
ground.position.y = -1;
ground.receiveShadow = true;
scene.add(ground);

const trackGroup = new THREE.Group();
const carGroup = new THREE.Group();
const foliageGroup = new THREE.Group();
scene.add(trackGroup, carGroup, foliageGroup);

// DOM refs
const playPauseButton = document.querySelector('#playPause');
const resetButton = document.querySelector('#reset');
const scrubber = document.querySelector('#scrubber');
const speedSelect = document.querySelector('#speed');
const raceSelect = document.querySelector('#raceSelect');
const cameraModeSelect = document.querySelector('#cameraMode');
const followDriverSelect = document.querySelector('#followDriver');
const clock = document.querySelector('#clock');
const leader = document.querySelector('#leader');
const dataStatus = document.querySelector('#dataStatus');
const driverCards = document.querySelector('#driverCards');
const zoomSlider = document.querySelector('#zoomSlider');
const muteButton = document.querySelector('#muteButton');
const nextIncidentButton = document.querySelector('#nextIncident');
const flagBand = document.querySelector('#flagBand');
const flagBanner = document.querySelector('#flagBanner');
const flagLabel = document.querySelector('#flagLabel');
const flagDetail = document.querySelector('#flagDetail');
const flagSkip = document.querySelector('#flagSkip');
const raceLog = document.querySelector('#raceLog');
const weatherWidget = document.querySelector('#weatherWidget');

// New Premium DOM refs
const miniMapCanvas = document.querySelector('#miniMapCanvas');
const cockpitHud = document.querySelector('#cockpitHud');
const hudThrottleFill = document.querySelector('#hudThrottleFill');
const hudBrakeFill = document.querySelector('#hudBrakeFill');
const hudSpeed = document.querySelector('#hudSpeed');
const hudGear = document.querySelector('#hudGear');
const hudDriverName = document.querySelector('#hudDriverName');
const hudDrsBadge = document.querySelector('#hudDrsBadge');
const rpmLights = document.querySelectorAll('.rpm-light');

dataStatus.textContent = 'booting';

playPauseButton.innerHTML = iconToSvg(Pause);
resetButton.innerHTML = iconToSvg(RotateCcw);
muteButton.innerHTML = iconToSvg(VolumeX);
nextIncidentButton.innerHTML = iconToSvg(SkipForward);

function setPlaying(playing) {
  // Pressing play at the end starts the race again.
  if (playing && state.race && state.elapsed >= state.duration) return restart();
  state.playing = playing;
  playPauseButton.innerHTML = iconToSvg(playing ? Pause : Play);
}

function restart() {
  state.elapsed = 0;
  state.snapLayout = true;
  state.playing = true;
  playPauseButton.innerHTML = iconToSvg(Pause);
  startCountdown();
}

function startCountdown() {
  state.lightsCountdownActive = true;
  state.lightsCountdownStartMs = performance.now();
  setStartLights(0);
}

function seek(t) {
  state.elapsed = THREE.MathUtils.clamp(t, 0, state.duration);
  state.lightsCountdownActive = false;
  state.snapLayout = true;
  setStartLights(0);
}

function nextIncident() {
  const next = state.raceControl?.incidents.find((t) => t - INCIDENT_LEAD_S > state.elapsed + 1);
  if (next != null) seek(next - INCIDENT_LEAD_S);
}

function setCameraMode(mode) {
  if (mode !== 'free' && state.cameraMode === 'free') {
    // Pick the chase camera up from wherever the free camera was, so the view glides over.
    state.rig.position.copy(camera.position);
    state.rig.target.copy(controls.target);
  }
  state.cameraMode = mode;
  cameraModeSelect.value = mode;
  state.orbit.yaw = 0;
  state.orbit.pitch = 0;
  controls.enabled = mode === 'free';
}

function resetView() {
  state.orbit.yaw = 0;
  state.orbit.pitch = 0;
  setZoom(1);
  if (state.cameraMode === 'free') {
    controls.target.set(0, 0, 0);
    camera.position.copy(FREE_CAMERA_HOME);
    controls.update();
  }
}

function setZoom(scale) {
  state.zoomScale = THREE.MathUtils.clamp(scale, Number(zoomSlider.min), Number(zoomSlider.max));
  zoomSlider.value = state.zoomScale.toFixed(2);
}

playPauseButton.addEventListener('click', () => setPlaying(!state.playing));
resetButton.addEventListener('click', restart);
nextIncidentButton.addEventListener('click', nextIncident);
flagSkip.addEventListener('click', () => {
  const restart = nextRestart(state.race, state.elapsed);
  if (restart != null) seek(restart - 3);
});
raceLog.addEventListener('click', (event) => {
  const entry = event.target.closest('[data-t]');
  if (entry) seek(Number(entry.dataset.t) - 3);
});

muteButton.addEventListener('click', () => {
  state.audioMuted = !state.audioMuted;
  muteButton.innerHTML = iconToSvg(state.audioMuted ? VolumeX : Volume2);
  if (!state.audioMuted) {
    startAudio();
  }
});

scrubber.addEventListener('input', () => {
  seek((Number(scrubber.value) / 1000) * state.duration);
});

speedSelect.addEventListener('change', () => {
  state.speed = Number(speedSelect.value);
});

raceSelect.addEventListener('change', async () => {
  const option = state.raceOptions.find((item) => item.id === raceSelect.value);
  if (!option) return;
  await selectRace(option);
});

cameraModeSelect.addEventListener('change', () => {
  setCameraMode(cameraModeSelect.value);
});

followDriverSelect.addEventListener('change', () => {
  state.followDriver = followDriverSelect.value;
});
zoomSlider.addEventListener('input', () => {
  state.zoomScale = Number(zoomSlider.value);
  if (state.cameraMode === 'free') {
    const target = controls.target;
    const direction = new THREE.Vector3().subVectors(camera.position, target);
    if (direction.lengthSq() < 0.001) {
      direction.set(0, 1, 0);
    }
    direction.normalize();
    const baseDistance = 850;
    const desiredDistance = baseDistance * state.zoomScale;
    camera.position.copy(target).addScaledVector(direction, desiredDistance);
    controls.update();
  }
});

// Sync zoom slider when zooming using mouse scroll in free orbit mode
controls.addEventListener('change', () => {
  if (state.cameraMode === 'free') {
    const dist = controls.getDistance();
    const baseDistance = 850;
    const currentScale = THREE.MathUtils.clamp(dist / baseDistance, 0.3, 2.2);
    
    // Only update the DOM if the difference is meaningful (prevents layout thrashing on pure rotations)
    const currentSliderVal = Number(zoomSlider.value);
    if (Math.abs(currentScale - currentSliderVal) > 0.01) {
      state.zoomScale = currentScale;
      zoomSlider.value = currentScale.toFixed(2);
    }
  }
});

// Chase cameras: drag to spin around the car, scroll to zoom, double-click to reset.
// The free camera gets the same gestures from OrbitControls.
const drag = { id: null, x: 0, y: 0 };
canvas.addEventListener('pointerdown', (event) => {
  if (state.cameraMode === 'free' || drag.id !== null) return;
  Object.assign(drag, { id: event.pointerId, x: event.clientX, y: event.clientY });
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener('pointermove', (event) => {
  if (event.pointerId !== drag.id) return;
  state.orbit.yaw -= (event.clientX - drag.x) * 0.006;
  state.orbit.pitch = THREE.MathUtils.clamp(state.orbit.pitch + (event.clientY - drag.y) * 0.004, -1.4, 1.4);
  Object.assign(drag, { x: event.clientX, y: event.clientY });
});
for (const type of ['pointerup', 'pointercancel']) {
  canvas.addEventListener(type, (event) => { if (event.pointerId === drag.id) drag.id = null; });
}
canvas.addEventListener('wheel', (event) => {
  if (state.cameraMode === 'free') return;
  event.preventDefault();
  setZoom(state.zoomScale * Math.exp(event.deltaY * 0.001));
}, { passive: false });
canvas.addEventListener('dblclick', resetView);

document.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey || !state.race) return;
  const tag = event.target.tagName;
  // Leave arrows and typing to whichever menu or slider has focus.
  if (tag === 'SELECT' || (tag === 'INPUT' && event.key.startsWith('Arrow'))) return;
  const speeds = [...speedSelect.options].map((o) => o.value);
  const shiftSpeed = (step) => {
    const i = THREE.MathUtils.clamp(speeds.indexOf(speedSelect.value) + step, 0, speeds.length - 1);
    speedSelect.value = speeds[i];
    state.speed = Number(speeds[i]);
  };
  const actions = {
    ' ': () => setPlaying(!state.playing),
    ArrowLeft: () => seek(state.elapsed - (event.shiftKey ? 60 : 10)),
    ArrowRight: () => seek(state.elapsed + (event.shiftKey ? 60 : 10)),
    ArrowUp: () => shiftSpeed(1),
    ArrowDown: () => shiftSpeed(-1),
    n: nextIncident,
    c: () => setCameraMode(CAMERA_MODES[(CAMERA_MODES.indexOf(state.cameraMode) + 1) % CAMERA_MODES.length]),
    r: resetView
  };
  const action = actions[event.key.length === 1 ? event.key.toLowerCase() : event.key];
  if (!action) return;
  event.preventDefault(); // also stops Space from pressing a focused button twice
  action();
});

window.addEventListener('resize', resize);

initializeRaces().then(() => {
  resize(); // ensure canvas is properly sized before first frame
  frame();
}).catch((error) => {
  document.documentElement.dataset.appPhase = 'failed';
  dataStatus.textContent = error?.message ?? 'load failed';
  console.error(error);
});

async function loadCarTemplate() {
  const loader = new GLTFLoader();
  return new Promise((resolve, reject) => {
    loader.load(
      'greenbull.glb',
      (gltf) => {
        const model = gltf.scene;

        // Pre-tag wheel meshes for realistic brake glows in the loaded model
        model.traverse((child) => {
          if (child.isMesh) {
            child.castShadow = true;
            child.receiveShadow = true;

            const name = (child.name || '').toLowerCase();
            const matName = (child.material?.name || '').toLowerCase();
            if (
              name.includes('wheel') || name.includes('tire') || name.includes('tyre') || name.includes('rim') ||
              matName.includes('wheel') || matName.includes('tire') || matName.includes('tyre') || matName.includes('rim')
            ) {
              child.userData.isWheelMesh = true;
            }
          }
        });

        resolve(model);
      },
      undefined,
      (error) => {
        reject(error);
      }
    );
  });
}

function buildCarWrapper(glbModel) {
  const wrapper = new THREE.Group();

  // Clone the glbModel
  const car = glbModel.clone();

  // Compute the exact physical dimensions of the car in its native state (rotation = 0)
  const box = new THREE.Box3().setFromObject(car);
  const size = new THREE.Vector3();
  box.getSize(size);

  // The model sits at 45°, so an 8.5 unit bounding box makes a car CAR_LENGTH long
  const maxDim = Math.max(size.x, size.y, size.z);
  const scaleFactor = 8.5 / maxDim;
  car.scale.setScalar(scaleFactor);

  // Re-compute centered box after scaling
  const scaledBox = new THREE.Box3().setFromObject(car);
  const center = new THREE.Vector3();
  scaledBox.getCenter(center);

  // Align bottom center of the car model perfectly with the wrapper's local origin (0, 0, 0)
  car.position.x = -center.x;
  car.position.z = -center.z;
  car.position.y = -scaledBox.min.y; // Sit the wheels perfectly on the track floor

  wrapper.add(car);
  return wrapper;
}

async function initializeRaces() {
  try {
    dataStatus.textContent = 'loading 3D F1 car…';
    state.carTemplate = await loadCarTemplate();
  } catch (err) {
    console.warn("Failed to load greenbull.glb, falling back to procedural model:", err);
  }

  state.raceOptions = await loadRaceOptions();
  const seasons = new Map();
  state.raceOptions.forEach((option) => {
    const season = option.sample ? 'Demo' : String(option.year ?? option.id.match(/^\d{4}/)?.[0] ?? 'Other');
    if (!seasons.has(season)) seasons.set(season, []);
    seasons.get(season).push(option);
  });
  raceSelect.innerHTML = [...seasons]
    .sort(([a], [b]) => (a === 'Demo' ? -1 : b === 'Demo' ? 1 : b.localeCompare(a)))
    .map(([season, options]) => `<optgroup label="${season}">${options.map((option) => (
      `<option value="${option.id}">${option.label.replace(/^\d{4} /, '')}</option>`
    )).join('')}</optgroup>`)
    .join('');

  const requestedData = new URLSearchParams(window.location.search).get('data');
  const initialRace = state.raceOptions.find((option) => (
    requestedData ? option.url === requestedData : option.id === '2024-12-british'
  )) ?? state.raceOptions.find((option) => !option.sample) ?? state.raceOptions[0];

  raceSelect.value = initialRace.id;
  await selectRace(initialRace);
}

async function selectRace(option) {
  if (state.loadingRace) return;
  state.loadingRace = true;
  document.documentElement.dataset.appPhase = 'loading-race';
  dataStatus.textContent = 'loading…';
  dataStatus.dataset.kind = 'loading';
  raceSelect.disabled = true;
  try {
    state.race = null; // free the old race before loading the next
    const [race, raceControl] = await Promise.all([
      loadRace(option),
      option.sample ? null : loadRaceControl(option.id)
    ]);
    startRace(race, race.source === 'fastf1-cache' ? raceControl : null);
  } catch (error) {
    console.error('Race load failed:', error);
    startRace(await loadRace({ sample: 'silverstone' }), null);
    dataStatus.textContent = 'load failed — demo';
    dataStatus.dataset.kind = 'warn';
  } finally {
    state.loadingRace = false;
    raceSelect.disabled = false;
  }
}

function startRace(race, raceControl) {
  document.documentElement.dataset.appPhase = 'race-loaded';
  state.elapsed = 0;
  state.snapLayout = true;
  state.lanes.reset();
  state.previousRanks.clear();
  state.lastPositions = [];
  state.cardTops = null;
  state.broadcastFocus = null;
  state.lastBroadcastSwitchMs = 0;
  document.querySelector('h1').textContent = `${race.event.year} ${race.event.name}`;
  if (race.source === 'fastf1-cache') {
    dataStatus.textContent = 'FastF1 data';
    dataStatus.dataset.kind = 'real';
  } else if (race.source === 'not-exported') {
    dataStatus.textContent = 'not exported — showing demo';
    dataStatus.dataset.kind = 'warn';
  } else {
    dataStatus.textContent = 'demo data';
    dataStatus.dataset.kind = 'demo';
  }

  state.trackMetrics = buildTrackMetrics(race.track.centerline);
  state.raceControl = raceControl;
  planLifecycles(race, raceControl?.results);
  state.startGrid = planStartGrid(race, raceControl?.grid, state.trackMetrics);
  // Run on a little past the last finisher so they roll out of view rather than freeze on the line.
  state.duration = Math.max(...race.drivers.map((driver) => driver.samples.at(-1).t)) + 8;
  state.lapCount = Math.max(...race.drivers.map((driver) => driver.samples.at(-1).lap));

  buildDrsZones(race.track.centerline);
  buildTrack(race.track);
  buildFlagOverlays(race.track);
  buildFoliage(race.track.centerline);
  document.documentElement.dataset.appPhase = 'track-built';
  buildCars(race.drivers);
  document.documentElement.dataset.appPhase = 'cars-built';
  buildDriverCards(race.drivers);
  buildFollowDriverOptions(race.drivers);
  buildFlagTimeline();
  setupTvTowers(race.track.centerline);

  state.race = race;
  setPlaying(true);
  startCountdown();
  document.documentElement.dataset.appPhase = 'ready';
}

function setupTvTowers(centerline) {
  state.tvTowers = [];
  const points = centerline;
  const towerFractions = [0.03, 0.15, 0.28, 0.42, 0.55, 0.68, 0.82, 0.93];
  
  towerFractions.forEach((frac) => {
    const idx = Math.floor(frac * points.length);
    const pt = points[idx];
    const prev = points[(idx - 1 + points.length) % points.length];
    const next = points[(idx + 1) % points.length];
    const tangent = new THREE.Vector2(next[0] - prev[0], next[1] - prev[1]).normalize();
    const normal = new THREE.Vector2(-tangent.y, tangent.x);
    // Offset tower by 95 units in the normal direction to stand clear of the track
    const tx = pt[0] + normal.x * 95;
    const ty = 38; // elevated action camera tower
    const tz = pt[1] + normal.y * 95;
    state.tvTowers.push(new THREE.Vector3(tx, ty, tz));
  });
  state.activeTowerIndex = 0;
  state.lastTowerSwitchTime = 0;
}

async function loadRaceOptions() {
  const urlRace = new URLSearchParams(window.location.search).get('data');
  const fallback = [
    { id: 'fastf1-silverstone-2021', label: '2021 British GP', url: 'data/race.json.gz' },
    { id: 'sample-silverstone', label: 'Silverstone (sample)', sample: 'silverstone' }
  ];

  try {
    const response = await fetch('data/races.json');
    if (response.ok) {
      const manifest = await response.json();
      if (Array.isArray(manifest.races) && manifest.races.length) {
        fallback.splice(0, fallback.length, ...manifest.races);
      }
    }
  } catch {
    // manifest is optional
  }

  if (urlRace && !fallback.some((option) => option.url === urlRace)) {
    fallback.unshift({ id: 'url-race', label: 'URL race data', url: urlRace });
  }

  return fallback;
}

async function loadRace(option) {
  if (option.sample) {
    dataStatus.textContent = 'generating demo…';
    return generateSampleRace(await loadTrackCsv('data/silverstone.csv'), option.sample);
  }

  const dataUrl = option.url ?? 'data/race.json.gz';
  try {
    const response = await fetch(dataUrl);
    if (response.ok) {
      let json;
      if (dataUrl.endsWith('.gz')) {
        const ds = new DecompressionStream('gzip');
        const decompressedStream = response.body.pipeThrough(ds);
        const text = await new Response(decompressedStream).text();
        json = JSON.parse(text);
      } else {
        json = await response.json();
      }
      return expandRace({ ...json, source: 'fastf1-cache' });
    }
    // File exists on server but returned an error
    if (response.status !== 404) {
      console.warn(`Race data fetch failed: ${response.status}`);
    }
  } catch (err) {
    console.error("Failed to load race:", err);
  }

  // Race data hasn't been exported yet — load demo with a flag
  const sample = await generateSampleRace(await loadTrackCsv('data/silverstone.csv'), 'silverstone');
  return { ...sample, source: 'not-exported' };
}

async function loadTrackCsv(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Track CSV ${response.status}`);
  const rows = (await response.text())
    .trim()
    .split('\n')
    .filter((line) => line.trim() && !line.startsWith('#'))
    .map((line) => line.split(',').map(Number))
    .filter((row) => row.length >= 4 && row.every(Number.isFinite));

  const minX = Math.min(...rows.map((row) => row[0]));
  const maxX = Math.max(...rows.map((row) => row[0]));
  const minY = Math.min(...rows.map((row) => row[1]));
  const maxY = Math.max(...rows.map((row) => row[1]));
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const sceneScale = 0.42;
  const width = average(rows.map((row) => row[2] + row[3])) * sceneScale;

  return {
    centerline: rows.map(([x, y]) => [(x - centerX) * sceneScale, (y - centerY) * sceneScale]),
    width
  };
}

function generateSampleRace(track, sampleId = 'silverstone') {
  const centerline = track.centerline;
  const points = centerline.length;
  const sampleConfig = {
    silverstone: { year: 2021, name: 'British Grand Prix', circuit: 'Silverstone', laps: 5, spread: 1.15 },
    sprint: { year: 2022, name: 'Silverstone Sprint Simulation', circuit: 'Silverstone', laps: 3, spread: 0.72 },
    endurance: { year: 2020, name: 'Silverstone Long Run Simulation', circuit: 'Silverstone', laps: 7, spread: 1.42 }
  }[sampleId] ?? { year: 2021, name: 'British Grand Prix', circuit: 'Silverstone', laps: 5, spread: 1.15 };

  const { cumulative, totalLength } = buildTrackMetrics(centerline);
  const drivers = Object.keys(TEAM_COLORS).map((code, driverIndex) => {
    const offset = (driverIndex - 3.5) * 0.7;
    const phase = driverIndex * 0.037;
    const samples = [];
    const laps = sampleConfig.laps;
    const sampleCount = points * laps;
    let elapsed = driverIndex * sampleConfig.spread;

    for (let i = 0; i <= sampleCount; i += 1) {
      const index = i % centerline.length;
      const prev = centerline[(index - 1 + centerline.length) % centerline.length];
      const next = centerline[(index + 1) % centerline.length];
      const base = centerline[index];
      const tangent = new THREE.Vector2(next[0] - prev[0], next[1] - prev[1]).normalize();
      const normal = new THREE.Vector2(-tangent.y, tangent.x);
      const raceJitter = Math.sin(i * 0.035 + driverIndex) * 0.9;
      const cornering = Math.abs(Math.sin((index / points) * Math.PI * 8 + phase));
      const speed = 315 - cornering * 120 + Math.sin(i * 0.019 + driverIndex) * 8;

      samples.push({
        t: elapsed,
        lap: Math.floor(i / points) + 1,
        x: base[0] + normal.x * (offset + raceJitter),
        y: base[1] + normal.y * (offset + raceJitter),
        s: Math.floor(i / points) * totalLength + cumulative[index],
        d: offset + raceJitter,
        speed: Math.max(72, speed),
        throttle: Math.max(0, Math.min(1, 1 - cornering * 0.75)),
        brake: Math.max(0, Math.min(1, cornering * 1.2 - 0.25))
      });

      elapsed += 0.34 + cornering * 0.12 + driverIndex * 0.0007;
    }

    return {
      code,
      number: String([44, 33, 16, 4, 14, 5, 63, 11][driverIndex]),
      teamColor: TEAM_COLORS[code],
      samples
    };
  });

  return {
    source: 'tumftm-sample',
    event: { year: sampleConfig.year, name: sampleConfig.name, circuit: sampleConfig.circuit },
    track,
    drivers
  };
}

function average(values) {
  return values.reduce((total, value) => total + value, 0) / values.length;
}

// ─── Track building ────────────────────────────────────────────────────────────

function buildTrack(track) {
  trackGroup.clear();
  state.drsMeshes = [];
  const dense = densify(track.centerline, 4);
  const trackWidth = track.width * 2.4;
  const kerbWidth = trackWidth + 6;

  // Render DRS zones on the track surface
  if (state.drsZones && state.drsZones.length) {
    state.drsZones.forEach((zone) => {
      const zonePoints = [];
      const n = dense.length;
      for (let i = 0; i <= n; i++) {
        const idx = i % n;
        const frac = idx / n;
        let inZone = false;
        if (zone.startFrac <= zone.endFrac) {
          inZone = frac >= zone.startFrac && frac <= zone.endFrac;
        } else {
          inZone = frac >= zone.startFrac || frac <= zone.endFrac;
        }
        if (inZone) {
          zonePoints.push(dense[idx]);
        } else {
          if (zonePoints.length > 1) {
            renderDrsZoneSegment(zonePoints, trackWidth);
            zonePoints.length = 0;
          }
        }
      }
      if (zonePoints.length > 1) {
        renderDrsZoneSegment(zonePoints, trackWidth);
      }
    });
  }

  // Kerb (red/white striped look via wider slightly-elevated strip)
  const kerbGeom = buildRibbonGeometry(dense, kerbWidth);
  const kerb = new THREE.Mesh(
    kerbGeom,
    new THREE.MeshStandardMaterial({ color: '#c82030', roughness: 0.75, metalness: 0.0 })
  );
  kerb.receiveShadow = true;
  trackGroup.add(kerb);

  // White inner kerb accent
  const innerKerbGeom = buildRibbonGeometry(dense, kerbWidth - 2);
  const innerKerb = new THREE.Mesh(
    innerKerbGeom,
    new THREE.MeshStandardMaterial({ color: '#e8e8e0', roughness: 0.8, metalness: 0.0 })
  );
  innerKerb.position.y = 0.3;
  innerKerb.receiveShadow = true;
  trackGroup.add(innerKerb);

  // Track surface
  const roadRibbon = new THREE.Mesh(
    buildRibbonGeometry(dense, trackWidth),
    new THREE.MeshStandardMaterial({ color: '#1e2824', roughness: 0.82, metalness: 0.06 })
  );
  roadRibbon.position.y = 0.5;
  roadRibbon.receiveShadow = true;
  trackGroup.add(roadRibbon);

  // Center white dashed line hint (slightly elevated)
  const centerGeom = buildRibbonGeometry(dense, 1.2);
  const centerLine = new THREE.Mesh(
    centerGeom,
    new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.7, metalness: 0.0, opacity: 0.35, transparent: true })
  );
  centerLine.position.y = 0.8;
  trackGroup.add(centerLine);

  // ─── 3D Start/Finish Gantry Arch & F1 Lights ───
  if (track.centerline && track.centerline.length > 1) {
    // The start lights hang over the front of the grid, which at some circuits (Silverstone,
    // Spielberg) is well past the timing line where the centerline begins.
    const front = pointAt(state.trackMetrics, state.startGrid?.frontS ?? 0, 0);
    const gantryGroup = new THREE.Group();
    gantryGroup.position.set(front.x, 0, front.y);
    // Face the lights back down the grid
    gantryGroup.rotation.y = Math.atan2(-front.tx, -front.ty);

    const gantryHeight = 35;
    const gantrySpan = trackWidth * 1.8;
    const pillarGeo = new THREE.CylinderGeometry(0.9, 1.2, gantryHeight, 8);
    const pillarMat = new THREE.MeshStandardMaterial({ color: '#1f2926', roughness: 0.6, metalness: 0.8 });

    // Left Pillar
    const pillarL = new THREE.Mesh(pillarGeo, pillarMat);
    pillarL.position.set(-gantrySpan / 2, gantryHeight / 2, 0);
    pillarL.castShadow = true;
    pillarL.receiveShadow = true;
    gantryGroup.add(pillarL);

    // Right Pillar
    const pillarR = new THREE.Mesh(pillarGeo, pillarMat);
    pillarR.position.set(gantrySpan / 2, gantryHeight / 2, 0);
    pillarR.castShadow = true;
    pillarR.receiveShadow = true;
    gantryGroup.add(pillarR);

    // Crossbeam
    const beamGeo = new THREE.BoxGeometry(gantrySpan + 3, 3.2, 3.2);
    const beam = new THREE.Mesh(beamGeo, pillarMat);
    beam.position.set(0, gantryHeight, 0);
    beam.castShadow = true;
    beam.receiveShadow = true;
    gantryGroup.add(beam);

    // F1 Starting Light housing (black rectangular box mounted below crossbeam)
    const housingGeo = new THREE.BoxGeometry(16, 2.5, 1.4);
    const housingMat = new THREE.MeshStandardMaterial({ color: '#090a0a', roughness: 0.9, metalness: 0.1 });
    const housing = new THREE.Mesh(housingGeo, housingMat);
    housing.position.set(0, gantryHeight - 3.2, 0);
    housing.castShadow = true;
    gantryGroup.add(housing);

    // Add 5 Red starting light spheres inside the housing
    state.startGridLightMeshes = [];
    const lightGeo = new THREE.SphereGeometry(0.72, 12, 12);
    for (let i = 0; i < 5; i++) {
      const lightMat = new THREE.MeshStandardMaterial({
        color: '#1a0505', // off color (dark red)
        emissive: '#ef1010', // on color (bright red)
        emissiveIntensity: 0.0,
        roughness: 0.2
      });
      const lightMesh = new THREE.Mesh(lightGeo, lightMat);
      // Position the lights horizontally along the housing box
      lightMesh.position.set((i - 2) * 2.5, gantryHeight - 3.2, 0.72);
      gantryGroup.add(lightMesh);
      state.startGridLightMeshes.push(lightMesh);
    }

    trackGroup.add(gantryGroup);
  }

  buildGridMarkings();
}

/** A flat strip of road between two distances along the track, from lateral offset d0 to d1. */
function buildStripGeometry(s0, s1, d0, d1) {
  const steps = Math.max(1, Math.ceil((s1 - s0) / 3));
  const vertices = [];
  const indices = [];
  for (let i = 0; i <= steps; i += 1) {
    const s = s0 + ((s1 - s0) * i) / steps;
    const left = pointAt(state.trackMetrics, s, Math.max(d0, d1));
    const right = pointAt(state.trackMetrics, s, Math.min(d0, d1));
    vertices.push(left.x, 0, left.y, right.x, 0, right.y);
    if (i) indices.push(i * 2 - 2, i * 2, i * 2 - 1, i * 2, i * 2 + 1, i * 2 - 1);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setIndex(indices);
  return geometry;
}

/** Paint a bracket on the road for every grid slot. */
function buildGridMarkings() {
  if (!state.startGrid) return;
  const paint = new THREE.MeshBasicMaterial({
    color: '#dfe6e0', transparent: true, opacity: 0.8, depthWrite: false, side: THREE.DoubleSide
  });
  const half = CAR_WIDTH / 2 + 0.35;
  state.startGrid.slots.forEach(({ s, d }) => {
    const nose = s + CAR_LENGTH / 2 + 0.4;
    [
      [nose, nose + 0.35, d - half, d + half],
      [nose - 2.2, nose, d - half, d - half + 0.3],
      [nose - 2.2, nose, d + half - 0.3, d + half]
    ].forEach((edges) => {
      const mark = new THREE.Mesh(buildStripGeometry(...edges), paint);
      mark.position.y = ROAD_Y + 0.12;
      mark.renderOrder = 1;
      trackGroup.add(mark);
    });
  });
}

// ─── Flags ────────────────────────────────────────────────────────────────────

const INCIDENT_LEAD_S = 6; // land this far before an incident when jumping to it
const FLAG_MIN_MS = 1400; // keep brief flags readable at high playback speeds
const FLAG_COLORS = { red: '#ff2525', sc: '#ffb000', vsc: '#ffb000', double: '#ffd500', yellow: '#ffd500' };

function buildFlagOverlays(track) {
  const half = track.width * 1.2;
  const make = (s0, s1, color, opacity) => {
    const group = new THREE.Group();
    const add = (d0, d1, alpha) => {
      const mesh = new THREE.Mesh(
        buildStripGeometry(s0, s1, d0, d1),
        new THREE.MeshBasicMaterial({
          color, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide, toneMapped: false, fog: false
        })
      );
      mesh.position.y = ROAD_Y + 0.35;
      mesh.renderOrder = 2;
      mesh.userData.alpha = alpha;
      group.add(mesh);
    };
    add(-half, half, opacity);
    add(half, half + 3, 0.95); // kerbs light up solid so the flag reads from across the circuit
    add(-half - 3, -half, 0.95);
    group.visible = false;
    group.userData = { level: 0, sinceMs: -Infinity };
    trackGroup.add(group);
    return group;
  };
  const length = state.trackMetrics.totalLength;
  state.flagOverlays = {
    red: make(0, length, FLAG_COLORS.red, 0.6),
    caution: make(0, length, FLAG_COLORS.sc, 0.28),
    // One overlay per stretch of road, shared by every yellow shown there.
    yellows: new Map()
  };
  state.raceControl?.yellows.forEach((yellow) => {
    const key = `${yellow.s0}:${yellow.s1}`;
    if (!state.flagOverlays.yellows.has(key)) {
      state.flagOverlays.yellows.set(key, make(yellow.s0, yellow.s1, FLAG_COLORS.yellow, 0.65));
    }
    yellow.key = key;
  });
}

function fadeOverlay(overlay, on, nowMs, pulse) {
  const info = overlay.userData;
  if (on && info.level === 0) info.sinceMs = nowMs;
  const show = on || nowMs - info.sinceMs < FLAG_MIN_MS;
  info.level = THREE.MathUtils.lerp(info.level, show ? 1 : 0, 0.18);
  if (!show && info.level < 0.02) info.level = 0;
  overlay.visible = info.level > 0;
  if (overlay.visible) {
    overlay.children.forEach((mesh) => { mesh.material.opacity = mesh.userData.alpha * info.level * pulse; });
  }
}

const flagBannerState = { key: '', sinceMs: 0 };

function updateFlags(nowMs) {
  const control = state.raceControl;
  state.flag = control?.at(state.elapsed) ?? null;
  const { flag = null, active = [], sectors = [], label = '' } = state.flag ?? {};

  const overlays = state.flagOverlays;
  const wave = 0.8 + 0.2 * Math.sin(nowMs * 0.006);
  fadeOverlay(overlays.red, flag === 'red', nowMs, wave);
  fadeOverlay(overlays.caution, flag === 'sc' || flag === 'vsc', nowMs, 1);
  const lit = new Set(active.map((yellow) => yellow.key));
  overlays.yellows.forEach((overlay, key) => fadeOverlay(overlay, lit.has(key), nowMs, wave));
  // DRS is never available under a full-course flag
  const drsOff = flag === 'red' || flag === 'sc' || flag === 'vsc';
  state.drsMeshes.forEach((mesh) => { mesh.visible = !drsOff; });

  // The red flag clears long before the cars leave the pits again. Keep saying so until they do.
  const running = state.lastPositions.filter((p) => p.phase === 'racing' || p.phase === 'stopped');
  const waiting = !flag && running.length > 0
    && running.filter((p) => p.phase === 'stopped').length > running.length * 0.6;
  const shown = waiting ? 'red' : flag;
  const canSkip = shown === 'red' && nextRestart(state.race, state.elapsed) != null;
  const key = shown ? `${shown}|${label}|${sectors.join()}|${canSkip}` : '';
  if (key !== flagBannerState.key && (key || nowMs - flagBannerState.sinceMs > FLAG_MIN_MS)) {
    flagBannerState.key = key;
    flagBannerState.sinceMs = nowMs;
    flagBanner.classList.toggle('hidden', !shown);
    if (shown) {
      flagBanner.dataset.flag = shown;
      flagLabel.textContent = waiting ? 'Waiting for restart' : label;
      const where = sectors.length ? `Sector${sectors.length > 1 ? 's' : ''} ${sectors.join(', ')}` : '';
      flagDetail.textContent = control?.estimated ? 'Estimated from car telemetry' : where;
      flagDetail.hidden = !flagDetail.textContent;
      flagSkip.hidden = !canSkip;
    }
  }

  const index = control?.messageIndex(state.elapsed) ?? -1;
  if (raceLog.dataset.index !== String(index)) {
    raceLog.dataset.index = String(index);
    renderRaceLog(index);
  }
  updateWeather();
}

function renderRaceLog(index) {
  const recent = state.raceControl?.messages.slice(Math.max(0, index - 2), index + 1).reverse() ?? [];
  raceLog.replaceChildren(...recent.map(([t, kind, text]) => {
    const entry = document.createElement('button');
    entry.type = 'button';
    entry.dataset.t = t;
    entry.dataset.kind = kind;
    entry.title = 'Jump to this moment';
    const time = document.createElement('time');
    time.textContent = formatTime(t).replace(/\.\d$/, '');
    entry.append(time, sentenceCase(text));
    return entry;
  }));
  raceLog.classList.toggle('hidden', !recent.length);
}

/** Race control shouts. Keep driver codes, acronyms and numbers, and lower the rest. */
function sentenceCase(text) {
  const keep = /^(\([A-Z]{3}\),?|DRS|FIA|VSC|SC|F1|[A-Z]*\d\S*)$/;
  const words = text.split(' ').map((word) => (keep.test(word) ? word : word.toLowerCase()));
  const line = words.join(' ');
  return line.charAt(0).toUpperCase() + line.slice(1);
}

/** Colour strip under the scrubber showing where the flags are in the race. */
function buildFlagTimeline() {
  const control = state.raceControl;
  const bands = control ? [
    ...control.yellows.map((y) => ({ t0: y.t0, t1: y.t1, flag: 'yellow' })),
    ...control.phases.map((p) => ({ t0: p.t0, t1: Math.min(p.t1, state.duration), flag: p.flag }))
  ] : [];
  flagBand.replaceChildren(...bands.map(({ t0, t1, flag }) => {
    const band = document.createElement('i');
    band.dataset.flag = flag;
    band.style.left = `${(t0 / state.duration) * 100}%`;
    band.style.width = `${((t1 - t0) / state.duration) * 100}%`;
    return band;
  }));
  nextIncidentButton.disabled = !control?.incidents.length;
  raceLog.dataset.index = '';
  flagBannerState.key = '';
  flagBanner.classList.add('hidden');
}

function densify(points, subdivisions) {
  const output = [];
  for (let i = 0; i < points.length; i += 1) {
    const current = points[i];
    const next = points[(i + 1) % points.length];
    for (let step = 0; step < subdivisions; step += 1) {
      const mix = step / subdivisions;
      output.push([
        THREE.MathUtils.lerp(current[0], next[0], mix),
        THREE.MathUtils.lerp(current[1], next[1], mix)
      ]);
    }
  }
  return output;
}

function buildRibbonGeometry(points, width) {
  const halfWidth = width / 2;
  const vertices = [];
  const indices = [];

  points.forEach((point, index) => {
    const prev = points[(index - 1 + points.length) % points.length];
    const next = points[(index + 1) % points.length];
    const tangent = new THREE.Vector2(next[0] - prev[0], next[1] - prev[1]).normalize();
    const normal = new THREE.Vector2(-tangent.y, tangent.x);

    vertices.push(point[0] + normal.x * halfWidth, 0, point[1] + normal.y * halfWidth);
    vertices.push(point[0] - normal.x * halfWidth, 0, point[1] - normal.y * halfWidth);
  });

  for (let i = 0; i < points.length; i += 1) {
    const next = (i + 1) % points.length;
    indices.push(i * 2, next * 2, i * 2 + 1);
    indices.push(next * 2, next * 2 + 1, i * 2 + 1);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function renderDrsZoneSegment(points, trackWidth) {
  // A semi-transparent green lane covering the track segment
  const zoneGeom = buildRibbonGeometry(points, trackWidth);
  const zoneMesh = new THREE.Mesh(
    zoneGeom,
    new THREE.MeshStandardMaterial({
      color: '#00ff66',
      emissive: '#00ff66',
      emissiveIntensity: 0.4,
      transparent: true,
      opacity: 0.18,
      roughness: 0.8
    })
  );
  zoneMesh.position.y = ROAD_Y + 0.2;
  zoneMesh.material.depthWrite = false;
  zoneMesh.receiveShadow = true;
  trackGroup.add(zoneMesh);
  state.drsMeshes.push(zoneMesh);

  // Two glowing neon borders
  // Left border line
  const leftBorderGeom = buildBorderRibbonGeometry(points, trackWidth / 2, 0.6);
  const leftBorder = new THREE.Mesh(
    leftBorderGeom,
    new THREE.MeshStandardMaterial({
      color: '#00ffaa',
      emissive: '#00ffaa',
      emissiveIntensity: 1.8,
      transparent: true,
      opacity: 0.85
    })
  );
  leftBorder.position.y = ROAD_Y + 0.25;
  leftBorder.material.depthWrite = false;
  trackGroup.add(leftBorder);
  state.drsMeshes.push(leftBorder);

  // Right border line
  const rightBorderGeom = buildBorderRibbonGeometry(points, -trackWidth / 2, 0.6);
  const rightBorder = new THREE.Mesh(
    rightBorderGeom,
    new THREE.MeshStandardMaterial({
      color: '#00ffaa',
      emissive: '#00ffaa',
      emissiveIntensity: 1.8,
      transparent: true,
      opacity: 0.85
    })
  );
  rightBorder.position.y = ROAD_Y + 0.25;
  rightBorder.material.depthWrite = false;
  trackGroup.add(rightBorder);
  state.drsMeshes.push(rightBorder);
}

function buildBorderRibbonGeometry(points, offset, stripeWidth) {
  const halfStripe = stripeWidth / 2;
  const vertices = [];
  const indices = [];

  points.forEach((point, index) => {
    const prev = points[(index - 1 + points.length) % points.length];
    const next = points[(index + 1) % points.length];
    const tangent = new THREE.Vector2(next[0] - prev[0], next[1] - prev[1]).normalize();
    const normal = new THREE.Vector2(-tangent.y, tangent.x);

    // Position of the line center
    const cx = point[0] + normal.x * offset;
    const cz = point[1] + normal.y * offset;

    vertices.push(cx + normal.x * halfStripe, 0, cz + normal.y * halfStripe);
    vertices.push(cx - normal.x * halfStripe, 0, cz - normal.y * halfStripe);
  });

  for (let i = 0; i < points.length - 1; i += 1) {
    indices.push(i * 2, (i + 1) * 2, i * 2 + 1);
    indices.push((i + 1) * 2, (i + 1) * 2 + 1, i * 2 + 1);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

// ─── Foliage ──────────────────────────────────────────────────────────────────

function buildFoliage(centerline) {
  foliageGroup.clear();
  const rng = seededRandom(42);

  const treeMaterials = [
    new THREE.MeshStandardMaterial({ color: '#1a5c28', roughness: 0.9, metalness: 0.0 }),
    new THREE.MeshStandardMaterial({ color: '#1e6b2a', roughness: 0.9, metalness: 0.0 }),
    new THREE.MeshStandardMaterial({ color: '#145220', roughness: 0.9, metalness: 0.0 }),
    new THREE.MeshStandardMaterial({ color: '#224e1a', roughness: 0.9, metalness: 0.0 }),
  ];
  const trunkMat = new THREE.MeshStandardMaterial({ color: '#4a3520', roughness: 0.95, metalness: 0.0 });
  const trunkGeo = new THREE.CylinderGeometry(0.7, 1.0, 8, 5);

  // Distinct clearances for trees and bushes to enable lush framing and forest background
  const treeTrackClearance = 24;
  const bushTrackClearance = 12;

  const treeCount = 420; // Increased count for premium density
  const spread = 750;

  for (let i = 0; i < treeCount; i++) {
    const angle = rng() * Math.PI * 2;
    const radius = rng() * spread; // Populates both infield and outfield
    const tx = Math.cos(angle) * radius;
    const tz = Math.sin(angle) * radius;

    const height = 18 + rng() * 28;
    const canopyRadius = 6 + rng() * 10;
    const matIndex = Math.floor(rng() * treeMaterials.length);

    // Dynamic track clearance: safety distance based on tree canopy radius to prevent clipping
    const dynamicClearance = 16 + canopyRadius;
    if (progressAlongTrackPoint(tx, tz, centerline) < dynamicClearance) continue;

    const treeGroup = new THREE.Group();
    treeGroup.position.set(tx, 0, tz);

    // Trunk
    const trunk = new THREE.Mesh(trunkGeo, trunkMat);
    trunk.position.y = 4;
    trunk.castShadow = true;
    treeGroup.add(trunk);

    // Canopy – two stacked cones for a simple pine shape
    const canopyGeo1 = new THREE.ConeGeometry(canopyRadius, height * 0.6, 6);
    const canopy1 = new THREE.Mesh(canopyGeo1, treeMaterials[matIndex]);
    canopy1.position.y = 8 + height * 0.3;
    canopy1.castShadow = true;
    treeGroup.add(canopy1);

    const canopyGeo2 = new THREE.ConeGeometry(canopyRadius * 0.65, height * 0.45, 6);
    const canopy2 = new THREE.Mesh(canopyGeo2, treeMaterials[matIndex]);
    canopy2.position.y = 8 + height * 0.55;
    canopy2.castShadow = true;
    treeGroup.add(canopy2);

    treeGroup.rotation.y = rng() * Math.PI * 2;
    foliageGroup.add(treeGroup);
  }

  // Bushes placed along track edges to line both sides beautifully
  const bushGeo = new THREE.SphereGeometry(1, 5, 4);
  const bushMats = [
    new THREE.MeshStandardMaterial({ color: '#2a6e20', roughness: 0.9 }),
    new THREE.MeshStandardMaterial({ color: '#1e5518', roughness: 0.9 }),
  ];

  // Staggered bushes lining both sides of the track
  for (let i = 0; i < centerline.length; i += Math.floor(centerline.length / 140)) {
    const pt = centerline[i];
    const prev = centerline[(i - 1 + centerline.length) % centerline.length];
    const next = centerline[(i + 1) % centerline.length];
    const tangent = new THREE.Vector2(next[0] - prev[0], next[1] - prev[1]).normalize();
    const normal = new THREE.Vector2(-tangent.y, tangent.x);

    for (const side of [-1, 1]) {
      // Place stochastically just outside the kerb/run-off
      const dist = 13.5 + rng() * 10;
      const bx = pt[0] + normal.x * dist * side;
      const bz = pt[1] + normal.y * dist * side;

      // Double-check distance to prevent clipping on the track surface
      if (progressAlongTrackPoint(bx, bz, centerline) < bushTrackClearance) continue;

      const bscale = 2.0 + rng() * 3.0;
      const bush = new THREE.Mesh(bushGeo, bushMats[Math.floor(rng() * bushMats.length)]);
      bush.position.set(bx, bscale * 0.5, bz);
      bush.scale.set(bscale, bscale * 0.7, bscale);
      bush.castShadow = true;
      foliageGroup.add(bush);
    }
  }
}

// ─── DRS Zones ─────────────────────────────────────────────────────────────────

/**
 * Compute DRS detection zones as {startFrac, endFrac} of total track distance.
 * We place 2 zones at the longest straights by finding low-curvature sections.
 */
function buildDrsZones(centerline) {
  const n = centerline.length;
  // Compute curvature at each point
  const curvatures = centerline.map((pt, i) => {
    const prev = centerline[(i - 1 + n) % n];
    const next = centerline[(i + 1) % n];
    const dx1 = pt[0] - prev[0], dy1 = pt[1] - prev[1];
    const dx2 = next[0] - pt[0], dy2 = next[1] - pt[1];
    // Cross product magnitude as curvature proxy
    return Math.abs(dx1 * dy2 - dy1 * dx2);
  });

  // Smooth curvatures
  const smoothed = curvatures.map((c, i) => {
    let sum = 0;
    for (let k = -5; k <= 5; k++) sum += curvatures[(i + k + n) % n];
    return sum / 11;
  });

  // Find two longest low-curvature runs (threshold = 10% of max)
  const threshold = Math.max(...smoothed) * 0.08;
  const zones = [];
  let runStart = -1;
  for (let i = 0; i <= n; i++) {
    const inRun = i < n && smoothed[i] < threshold;
    if (inRun && runStart === -1) runStart = i;
    if (!inRun && runStart !== -1) {
      const len = i - runStart;
      zones.push({ start: runStart / n, end: (i - 1) / n, len });
      runStart = -1;
    }
  }
  zones.sort((a, b) => b.len - a.len);
  state.drsZones = zones.slice(0, 2).map(z => ({ startFrac: z.start, endFrac: z.end }));
}

function isDrsActive(sample) {
  if (['red', 'sc', 'vsc'].includes(state.flag?.flag)) return false;
  return sample.speed > 200 && isInDrsZone(sample.s);
}

function isInDrsZone(trackProgress) {
  if (!state.trackMetrics) return false;
  const { totalLength } = state.trackMetrics;
  const frac = (((trackProgress % totalLength) + totalLength) % totalLength) / totalLength;
  return state.drsZones.some(z => {
    if (z.startFrac <= z.endFrac) return frac >= z.startFrac && frac <= z.endFrac;
    return frac >= z.startFrac || frac <= z.endFrac; // wraps around lap
  });
}

// ─── Weather Widget ────────────────────────────────────────────────────────────

function buildRainSystem() {
  const rainGeo = new THREE.BufferGeometry();
  const rainCount = 4500; // dense rain particles
  const positions = new Float32Array(rainCount * 3);
  const velocities = new Float32Array(rainCount);

  for (let i = 0; i < rainCount; i++) {
    positions[i * 3] = (Math.random() - 0.5) * 1600;     // X
    positions[i * 3 + 1] = Math.random() * 400;          // Y (height)
    positions[i * 3 + 2] = (Math.random() - 0.5) * 1600; // Z
    velocities[i] = 130 + Math.random() * 90;            // fall speed
  }

  rainGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));

  const rainMat = new THREE.PointsMaterial({
    color: '#8cbce8',
    size: 1.8,
    transparent: true,
    opacity: 0.65,
    depthWrite: false
  });

  const system = new THREE.Points(rainGeo, rainMat);
  system.userData = { velocities };
  return system;
}

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
let weatherKey = null;

function updateWeather() {
  const w = state.raceControl?.weatherAt(state.elapsed) ?? null;
  const key = w ? Object.values(w).join() : '';
  if (key === weatherKey) return;
  weatherKey = key;
  weatherWidget.hidden = !w;
  if (w) {
    weatherWidget.innerHTML = `
      <div class="weather-main">
        <span class="weather-icon">${w.rain ? '🌧️' : '🌤️'}</span>
        <span class="weather-label">${w.rain ? 'Rain' : 'Dry'}</span>
      </div>
      <div class="weather-details">
        <span title="Track temperature">🛣️ ${w.track}°C</span>
        <span title="Air temperature">🌡️ ${w.air}°C</span>
        <span title="Humidity">💧 ${w.humidity}%</span>
        <span title="Wind">🌬️ ${Math.round(w.wind * 3.6)} km/h ${COMPASS[Math.round(w.windDeg / 45) % 8]}</span>
      </div>
    `;
  }
  if (Boolean(w?.rain) !== state.raining) setRain(Boolean(w?.rain));
}

/** Rain particles, wet reflective ground and gloomy lighting. */
function setRain(raining) {
  state.raining = raining;
  ground.material.roughness = raining ? 0.18 : 0.95;
  ground.material.metalness = raining ? 0.22 : 0.0;
  scene.fog.color.set(raining ? '#070d0a' : '#0a1510');
  scene.background.set(raining ? '#070d0a' : '#0a1510');
  sun.color.set(raining ? '#b0c4de' : '#fff5e8');
  sun.intensity = raining ? 1.2 : 3.8;
  fillLight.color.set(raining ? '#466885' : '#c8e8ff');
  fillLight.intensity = raining ? 0.8 : 0.6;
  if (raining) {
    state.rainSystem ??= buildRainSystem();
    scene.add(state.rainSystem);
  } else if (state.rainSystem) {
    scene.remove(state.rainSystem);
  }
}

// ─── Utilities (kept) ──────────────────────────────────────────────────────────

/** Returns the perpendicular distance from (x,z) to the nearest track centerline segment */
function progressAlongTrackPoint(x, z, centerline) {
  let minDist = Infinity;
  for (let i = 0; i < centerline.length; i += 1) {
    const pt = centerline[i];
    const dx = x - pt[0];
    const dz = z - pt[1];
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d < minDist) minDist = d;
  }
  return minDist;
}

function seededRandom(seed) {
  let s = seed;
  return function () {
    s = (s * 16807 + 0) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

// ─── Car model ─────────────────────────────────────────────────────────────────

/**
 * Builds a procedural F1-style car directly in THREE.js.
 * Much more visually interesting than the box-based GLTF, with:
 *  - tapered chassis body
 *  - cockpit / halo arch
 *  - front/rear wings with endplates
 *  - cylindrical wheels with brake-disc detail
 *  - sidepods
 */
function createCarModel(teamColor) {
  const group = new THREE.Group();
  const paintMat = new THREE.MeshStandardMaterial({ color: teamColor, roughness: 0.28, metalness: 0.55 });
  const carbonMat = new THREE.MeshStandardMaterial({ color: '#0a0a0a', roughness: 0.65, metalness: 0.08 });
  const titaniumMat = new THREE.MeshStandardMaterial({ color: '#888080', roughness: 0.4, metalness: 0.85 });
  const tireMat = new THREE.MeshStandardMaterial({ color: '#0d0d0d', roughness: 0.88, metalness: 0.0 });
  const rimMat = new THREE.MeshStandardMaterial({ color: '#c0c0c0', roughness: 0.3, metalness: 0.9 });
  const brakeMat = new THREE.MeshStandardMaterial({ color: '#4a2010', roughness: 0.5, metalness: 0.4 });
  const wingMat = new THREE.MeshStandardMaterial({ color: '#f0f0e8', roughness: 0.4, metalness: 0.1 });

  function add(mesh) {
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
    return mesh;
  }

  // ── Chassis body (tapered box) ────────────────────────────────────────────
  // Main monocoque using scaled BoxGeometry with custom shape via groups
  const chassisGeo = new THREE.BoxGeometry(1, 1, 1, 2, 1, 4);
  // Taper the front vertices in X
  const pos = chassisGeo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const zv = pos.getZ(i);
    // zv goes from -0.5 (front) to +0.5 (rear)
    const taper = zv < 0 ? 1.0 + zv * 0.55 : 1.0; // front tapers narrower
    pos.setX(i, pos.getX(i) * taper);
  }
  chassisGeo.computeVertexNormals();

  const chassis = new THREE.Mesh(chassisGeo, paintMat);
  chassis.scale.set(2.9, 0.58, 7.2);
  chassis.position.set(0, 1.35, 0.2);
  add(chassis);

  // ── Floor / underfloor ──────────────────────────────────────────────────
  const floor = new THREE.Mesh(new THREE.BoxGeometry(3.8, 0.12, 7.0), carbonMat);
  floor.position.set(0, 0.55, 0.1);
  add(floor);

  // ── Sidepods ─────────────────────────────────────────────────────────────
  for (const side of [-1, 1]) {
    const sidepod = new THREE.Mesh(new THREE.BoxGeometry(1, 0.7, 3.5), paintMat);
    sidepod.position.set(side * 1.68, 0.95, 0.55);
    add(sidepod);

    // Sidepod inlet (darker opening)
    const inlet = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.45, 0.7), carbonMat);
    inlet.position.set(side * 2.23, 1.0, -0.45);
    add(inlet);

    // Bargeboards
    const bargeboard = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.6, 1.0), carbonMat);
    bargeboard.position.set(side * 1.7, 0.8, -1.2);
    add(bargeboard);
  }

  // ── Engine cover / air intake ─────────────────────────────────────────────
  const engineCover = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.9, 2.5), paintMat);
  engineCover.position.set(0, 1.72, 1.6);
  add(engineCover);

  const airbox = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.48, 1.4, 8), paintMat);
  airbox.position.set(0, 2.2, -0.2);
  add(airbox);

  // ── Cockpit ───────────────────────────────────────────────────────────────
  const cockpitGeo = new THREE.BoxGeometry(1, 0.55, 1.15);
  const cockpit = new THREE.Mesh(cockpitGeo, carbonMat);
  cockpit.position.set(0, 1.72, -0.55);
  add(cockpit);

  // Cockpit opening (lighter visor area)
  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.22, 0.08), new THREE.MeshStandardMaterial({ color: '#1a2a4a', roughness: 0.1, metalness: 0.8, opacity: 0.8, transparent: true }));
  visor.position.set(0, 1.96, -1.0);
  visor.castShadow = false;
  group.add(visor);

  // ── Halo ─────────────────────────────────────────────────────────────────
  // Left leg
  const haloLegL = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.09, 1.0, 6), titaniumMat);
  haloLegL.position.set(-0.48, 1.85, -0.65);
  haloLegL.rotation.z = 0.18;
  add(haloLegL);

  // Right leg
  const haloLegR = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.09, 1.0, 6), titaniumMat);
  haloLegR.position.set(0.48, 1.85, -0.65);
  haloLegR.rotation.z = -0.18;
  add(haloLegR);

  // Halo arch (top bar)
  const haloTop = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 1.02, 6), titaniumMat);
  haloTop.position.set(0, 2.32, -0.55);
  haloTop.rotation.z = Math.PI / 2;
  add(haloTop);

  // Central strut
  const haloStrut = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.075, 0.85, 6), titaniumMat);
  haloStrut.position.set(0, 2.0, -0.95);
  add(haloStrut);

  // ── Nose ─────────────────────────────────────────────────────────────────
  // Tapered nose cone
  const noseCone = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.62, 3.2, 8), paintMat);
  noseCone.rotation.x = Math.PI / 2;
  noseCone.position.set(0, 0.82, -5.0);
  add(noseCone);

  // Nose tip
  const noseTip = new THREE.Mesh(new THREE.SphereGeometry(0.16, 6, 4), carbonMat);
  noseTip.position.set(0, 0.82, -6.55);
  add(noseTip);

  // ── Front wing ───────────────────────────────────────────────────────────
  const frontWingMain = new THREE.Mesh(new THREE.BoxGeometry(4.6, 0.1, 0.58), wingMat);
  frontWingMain.position.set(0, 0.36, -6.85);
  add(frontWingMain);

  const frontWingFlap1 = new THREE.Mesh(new THREE.BoxGeometry(3.9, 0.07, 0.38), wingMat);
  frontWingFlap1.position.set(0, 0.6, -6.65);
  frontWingFlap1.rotation.x = 0.08;
  add(frontWingFlap1);

  const frontWingFlap2 = new THREE.Mesh(new THREE.BoxGeometry(3.3, 0.06, 0.3), paintMat);
  frontWingFlap2.position.set(0, 0.82, -6.5);
  frontWingFlap2.rotation.x = 0.1;
  add(frontWingFlap2);

  // Front wing endplates
  for (const side of [-1, 1]) {
    const ep = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.45, 0.7), carbonMat);
    ep.position.set(side * 2.28, 0.55, -6.78);
    add(ep);
  }

  // ── Rear wing ────────────────────────────────────────────────────────────
  const rearWingMain = new THREE.Mesh(new THREE.BoxGeometry(4.4, 0.1, 0.6), paintMat);
  rearWingMain.position.set(0, 1.45, 4.2);
  rearWingMain.rotation.x = -0.12;
  add(rearWingMain);

  const rearWingFlap = new THREE.Mesh(new THREE.BoxGeometry(4.1, 0.08, 0.42), wingMat);
  rearWingFlap.position.set(0, 1.72, 4.08);
  rearWingFlap.rotation.x = -0.18;
  rearWingFlap.name = 'rearWingFlap';
  add(rearWingFlap);

  // Rear wing endplates
  for (const side of [-1, 1]) {
    const ep = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.85, 0.75), carbonMat);
    ep.position.set(side * 2.19, 1.35, 4.15);
    add(ep);
  }

  // DRS actuator
  const drs = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.75, 5), titaniumMat);
  drs.position.set(0, 1.55, 4.18);
  drs.rotation.z = Math.PI / 2;
  add(drs);

  // Rear wing pillar
  const rwPillar = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.72, 0.18), carbonMat);
  rwPillar.position.set(0, 0.95, 3.9);
  add(rwPillar);

  // Diffuser
  const diffuser = new THREE.Mesh(new THREE.BoxGeometry(2.8, 0.22, 0.9), carbonMat);
  diffuser.position.set(0, 0.32, 3.8);
  diffuser.rotation.x = 0.35;
  add(diffuser);

  // ── Wheels ────────────────────────────────────────────────────────────────
  const wheelPositions = [
    { x: -2.1, z: -3.1, radius: 0.88, width: 0.55, isFront: true },  // FL
    { x: +2.1, z: -3.1, radius: 0.88, width: 0.55, isFront: true },  // FR
    { x: -2.18, z: 2.65, radius: 0.98, width: 0.68, isFront: false }, // RL
    { x: +2.18, z: 2.65, radius: 0.98, width: 0.68, isFront: false }, // RR
  ];

  for (const { x, z, radius, width, isFront } of wheelPositions) {
    const wheelGroup = new THREE.Group();
    wheelGroup.position.set(x, radius, z);

    // Tyre
    const tyre = new THREE.Mesh(
      new THREE.CylinderGeometry(radius, radius, width, 18),
      tireMat
    );
    tyre.rotation.z = Math.PI / 2;
    tyre.castShadow = true;
    tyre.receiveShadow = true;
    wheelGroup.add(tyre);

    // Rim
    const rim = new THREE.Mesh(
      new THREE.CylinderGeometry(radius * 0.58, radius * 0.58, width * 0.95, 12),
      rimMat
    );
    rim.rotation.z = Math.PI / 2;
    rim.castShadow = true;
    wheelGroup.add(rim);

    // Brake disc glow (inner smaller disc)
    const brakeDisc = new THREE.Mesh(
      new THREE.CylinderGeometry(radius * 0.4, radius * 0.4, width * 0.3, 8),
      brakeMat
    );
    brakeDisc.rotation.z = Math.PI / 2;
    wheelGroup.add(brakeDisc);

    // Spoke detail
    for (let s = 0; s < 5; s++) {
      const spoke = new THREE.Mesh(
        new THREE.BoxGeometry(width * 0.88, radius * 0.06, radius * 0.06),
        rimMat
      );
      spoke.rotation.x = (s / 5) * Math.PI * 2;
      spoke.position.set(0, 0, 0);
      rim.add(spoke);
    }

    // Suspension arm (simplified)
    if (isFront) {
      const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.06, Math.abs(x) - 1.15, 5), titaniumMat);
      arm.rotation.z = Math.PI / 2;
      arm.position.set(x < 0 ? (Math.abs(x) - 1.15) / 2 : -(Math.abs(x) - 1.15) / 2, -0.1, 0);
      wheelGroup.add(arm);
    }

    group.add(wheelGroup);
  }

  // Position the whole car slightly above ground
  group.position.y = 1.2;
  // Scale so the car is about 12 units long (matching original normalizeCarModel)
  group.scale.setScalar(12 / 14.2);

  return group;
}

// ─── Car management ───────────────────────────────────────────────────────────

function buildCars(drivers) {
  carGroup.clear();
  state.cars.clear();
  state.trails.clear();
  // Stop old audio if any
  state.engineNodes.forEach((n) => { try { n.osc.stop(); } catch(e) {} });
  state.engineNodes.clear();
  state.brakeNodes.forEach((n) => { try { n.osc.stop(); } catch(e) {} });
  state.brakeNodes.clear();

  drivers.forEach((driver) => {
    const color = new THREE.Color(driver.teamColor);
    let car;

    if (state.carTemplate) {
      // Build a properly aligned & scaled wrapper around the GLB car template
      car = buildCarWrapper(state.carTemplate);

      // Traverse meshes to clone materials and dynamically tint main painted surfaces to the F1 team color
      car.traverse((child) => {
        if (child.isMesh) {
          child.castShadow = true;
          child.receiveShadow = true;

          if (child.material) {
            // Clone material so each F1 car gets its own independent team color modifications
            child.material = child.material.clone();

            const name = (child.name || '').toLowerCase();
            const matName = (child.material.name || '').toLowerCase();
            const skipKeywords = ['tire', 'rubber', 'carbon', 'glass', 'metal', 'rim', 'spoke', 'disc', 'brake', 'dark', 'black', 'interior', 'driver', 'wheel'];
            const shouldSkip = skipKeywords.some(key => matName.includes(key) || name.includes(key));

            if (!shouldSkip) {
              child.material.color.copy(color);
            }

            // Tag DRS flap meshes in the GLB model
            const isWingOrFlap = (name.includes('wing') || name.includes('flap') || name.includes('drs') || name.includes('spoiler')) &&
                                 !name.includes('front') && !name.includes('nose') && !name.includes('wheel') && !name.includes('tire');
            if (isWingOrFlap) {
              car.userData.drsFlaps = car.userData.drsFlaps || [];
              car.userData.drsFlaps.push(child);
              child.userData.originalRotationX = child.rotation.x;
              child.userData.originalPositionY = child.position.y;
              child.userData.originalPositionZ = child.position.z;
            }
          }
        }
      });
    } else {
      car = createCarModel(color);
      tagWheelMeshes(car);

      // Tag procedural flap
      car.traverse((child) => {
        if (child.name === 'rearWingFlap') {
          car.userData.drsFlaps = [child];
          child.userData.originalRotationX = child.rotation.x;
          child.userData.originalPositionY = child.position.y;
          child.userData.originalPositionZ = child.position.z;
        }
      });
    }

    // Create physical brake/rain light at the center rear of each car wrapper
    const brakeLightGeo = new THREE.BoxGeometry(0.35, 0.35, 0.15);
    const brakeLightMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#220000'), // off state is dark red
      emissive: new THREE.Color('#ff0000'),
      emissiveIntensity: 0.0,
      roughness: 0.1,
      metalness: 0.9
    });
    const brakeLightMesh = new THREE.Mesh(brakeLightGeo, brakeLightMat);
    if (state.carTemplate) {
      brakeLightMesh.position.set(0, 0.7, 5.25);
    } else {
      brakeLightMesh.position.set(0, 0.55, 3.85);
    }
    car.add(brakeLightMesh);
    car.userData.brakeLight = brakeLightMesh;

    car.userData.materials = [];
    car.traverse((child) => {
      if (child.isMesh) car.userData.materials.push(...[child.material].flat());
    });
    car.userData.baseOpacity = car.userData.materials.map((m) => [m.transparent, m.opacity]);
    car.userData.opacity = 1;

    carGroup.add(car);

    // Trail line
    const trailGeometry = new THREE.BufferGeometry();
    const trailPositions = new Float32Array(90 * 3);
    trailGeometry.setAttribute('position', new THREE.BufferAttribute(trailPositions, 3));
    const trail = new THREE.Line(
      trailGeometry,
      new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.5, linewidth: 1 })
    );
    trail.frustumCulled = false; // its points move but its bounding sphere does not
    carGroup.add(trail);

    state.cars.set(driver.code, car);
    state.trails.set(driver.code, { line: trail, positions: trailPositions });
  });
}

function setCarOpacity(car, opacity) {
  if (car.userData.opacity === opacity) return;
  car.userData.opacity = opacity;
  car.visible = opacity > 0;
  car.userData.materials.forEach((material, i) => {
    const [transparent, base] = car.userData.baseOpacity[i];
    const needs = transparent || opacity < 1;
    if (material.transparent !== needs) material.needsUpdate = true;
    material.transparent = needs;
    material.opacity = base * opacity;
  });
}

/**
 * Walk the car group and mark which meshes are wheels/tyres so we can
 * colour-tint only them during braking.
 */
function tagWheelMeshes(carGroup) {
  // The wheel groups are added last; we identify tyre meshes by their dark material color
  carGroup.traverse((child) => {
    if (!child.isMesh) return;
    const color = child.material?.color;
    if (!color) return;
    const hex = color.getHexString();
    // Tyre material is very dark (#0d0d0d), rim is light (#c0c0c0)
    if (hex === '0d0d0d' || hex === '4a2010') {
      child.userData.isWheelMesh = true;
    }
  });
}

// ─── Driver cards UI ──────────────────────────────────────────────────────────

function buildDriverCards(drivers) {
  driverCards.innerHTML = drivers.map((driver, index) => `
    <article class="driver-card" data-driver="${driver.code}">
      <span class="driver-rank">${index + 1}</span>
      <span class="driver-swatch" style="background:${driver.teamColor}"></span>
      <strong>${driver.code}</strong>
      <div class="driver-badges">
        <span class="drs-badge" title="DRS Active">DRS</span>
        <span class="brake-badge" title="Braking Active">BRK</span>
      </div>
      <span class="driver-speed"><span class="driver-kmh">0 km/h</span><span class="driver-gap"></span></span>
      <div class="telemetry-meters">
        <div class="telemetry-meter throttle" title="Throttle">
          <div class="telemetry-fill throttle-fill" style="width: 0%;"></div>
        </div>
        <div class="telemetry-meter brake" title="Brake">
          <div class="telemetry-fill brake-fill" style="width: 0%;"></div>
        </div>
      </div>
    </article>
  `).join('');

  // Cache DOM references for maximum performance (avoids layout-thrashing querySelector calls in update loop)
  state.driverCardElements.clear();
  drivers.forEach((driver) => {
    const card = driverCards.querySelector(`[data-driver="${driver.code}"]`);
    if (card) {
      // Leaderboard card click zooms/follows the driver immediately
      card.addEventListener('click', () => {
        state.followDriver = driver.code;
        followDriverSelect.value = driver.code;
        setCameraMode('follow');
      });

      state.driverCardElements.set(driver.code, {
        card,
        rank: card.querySelector('.driver-rank'),
        speed: card.querySelector('.driver-kmh'),
        gap: card.querySelector('.driver-gap'),
        throttleFill: card.querySelector('.throttle-fill'),
        brakeFill: card.querySelector('.brake-fill'),
        drsEl: card.querySelector('.drs-badge'),
        brakeEl: card.querySelector('.brake-badge')
      });
    }
  });
}

function buildFollowDriverOptions(drivers) {
  followDriverSelect.innerHTML = drivers.map((driver) => {
    return `<option value="${driver.code}">${driver.code} #${driver.number ?? ''}</option>`;
  }).join('');
  state.followDriver = drivers[0]?.code ?? '';
  followDriverSelect.value = state.followDriver;
}

// ─── Animation loop ───────────────────────────────────────────────────────────

const LIGHT_INTERVAL_S = 0.5;

function setStartLights(count) {
  state.startGridLightMeshes.forEach((mesh, i) => { mesh.material.emissiveIntensity = i < count ? 6 : 0; });
}

function frame(now = performance.now()) {
  const delta = Math.min(0.08, (now - state.lastFrame) / 1000);
  state.lastFrame = now;

  if (state.race) {
    if (state.lightsCountdownActive) {
      // Hold the countdown while paused
      if (!state.playing) state.lightsCountdownStartMs += delta * 1000;
      const seconds = (now - state.lightsCountdownStartMs) / 1000;
      if (seconds < 3) {
        setStartLights(Math.min(5, Math.floor(seconds / LIGHT_INTERVAL_S)));
      } else {
        setStartLights(0); // lights out
        state.lightsCountdownActive = false;
      }
    }

    if (state.playing && !state.lightsCountdownActive) {
      state.elapsed = Math.min(state.duration, state.elapsed + delta * state.speed);
      if (state.elapsed >= state.duration) setPlaying(false);

      // Animate rain particles (active only when playing and rain system exists)
      if (state.rainSystem && state.rainSystem.parent) {
        const posAttr = state.rainSystem.geometry.attributes.position;
        const posArray = posAttr.array;
        const velocities = state.rainSystem.userData.velocities;
        const speedFactor = delta * 15;

        for (let i = 0; i < posArray.length; i += 3) {
          const idx = i / 3;
          posArray[i + 1] -= velocities[idx] * speedFactor;

          if (posArray[i + 1] < -2) {
            posArray[i + 1] = 300 + Math.random() * 100;
            posArray[i] = (Math.random() - 0.5) * 1600;
            posArray[i + 2] = (Math.random() - 0.5) * 1600;
          }
        }
        posAttr.needsUpdate = true;
      }
    }
    updateFlags(now);
    updateRace();
    updateMiniMap();
  }

  updateCamera();
  if (state.cameraMode === 'free') {
    controls.update();
  }
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

/** Where a driver is at time t, including the grid slot before the start and roll-out at the end. */
function driverSampleAt(driver, t) {
  return stageSample(driver, lifeSampleAt(driver, t, state.trackMetrics), state.trackMetrics);
}

/** Usable half-width of the road for a car's centre. */
function laneLimit() {
  return state.race.track.width * 1.2 - CAR_WIDTH / 2;
}

/** Final on-screen position and heading for every visible car. */
function layoutCars(positions, nowMs) {
  const cars = positions.filter((p) => p.visibility > 0);
  const dt = Math.min(0.05, Math.max(0, (nowMs - state.lastLayoutMs) / 1000));
  const lanes = state.lanes.step(cars.map((p) => ({
    code: p.driver.code,
    s: p.sample.s,
    d: p.sample.d,
    fixed: p.phase === 'out' || (p.driver.start?.pitLane && p.sample.speed < 30)
  })), {
    dt,
    rate: 3 + Math.min(8, state.speed), // ease faster when the race is played faster
    snap: state.snapLayout,
    lapLength: state.trackMetrics.totalLength,
    limit: laneLimit()
  });
  state.lastLayoutMs = nowMs;
  state.snapLayout = false;
  return new Map([...lanes].map(([code, { s, d }]) => [code, pointAt(state.trackMetrics, s, d)]));
}

function updateRace() {
  const nowMs = performance.now();
  const lapLength = state.trackMetrics.totalLength;
  const positions = state.race.drivers.map((driver) => {
    const sample = driverSampleAt(driver, state.elapsed);
    const phase = phaseAt(driver, state.elapsed);
    const visibility = visibilityAt(driver, state.elapsed);
    return {
      driver,
      sample,
      phase,
      visibility,
      isGone: visibility === 0
    };
  });
  const posByCode = new Map(positions.map((p) => [p.driver.code, p]));

  rankCars(positions, lapLength, state.raceControl?.results);
  state.lastPositions = positions;
  leader.textContent = positions[0]?.driver.code ?? '--';
  const ranks = new Map(positions.map((item, index) => [item.driver.code, index + 1]));
  const layout = layoutCars(positions, nowMs);

  // Calculate real-time intervals in seconds between drivers
  const metersPerUnit = state.race.track.metersPerUnit || 1;
  const gaps = new Map();
  positions.forEach((item, index) => {
    const { sample, phase } = item;
    let text;
    if (phase === 'out') text = 'OUT';
    else if (phase === 'finished') text = 'FIN';
    else if (phase === 'stopped') text = 'STOPPED';
    else if (index === 0) text = 'Leader';
    else {
      const gap = Math.max(0, positions[0].sample.s - sample.s);
      const laps = Math.floor(gap / lapLength);
      text = laps
        ? `+${laps} Lap${laps > 1 ? 's' : ''}`
        : `+${((gap * metersPerUnit) / Math.max(15, sample.speed / 3.6)).toFixed(1)}s`;
    }
    gaps.set(item.driver.code, text);
  });

  state.race.drivers.forEach((driver) => {
    const posInfo = posByCode.get(driver.code);
    const { sample, phase, isGone } = posInfo;
    const car = state.cars.get(driver.code);
    const place = layout.get(driver.code);

    setCarOpacity(car, posInfo.visibility);
    const trailData = state.trails.get(driver.code);
    if (trailData) trailData.line.visible = !isGone && phase === 'racing';

    // --- DRS badge ---
    const drsActive = isDrsActive(sample);

    if (!isGone) {
      car.position.set(place.x, ROAD_Y, place.y);
      car.userData.heading = Math.atan2(place.tx, place.ty) + Math.PI;
      car.rotation.y = car.userData.heading + (state.carTemplate ? GLB_ROTATION_OFFSET : 0);

      // --- DRS wing flap animation ---
      const targetDrs = drsActive ? 1.0 : 0.0;
      car.userData.drsProgress = THREE.MathUtils.lerp(car.userData.drsProgress || 0.0, targetDrs, 0.15);

      if (car.userData.drsFlaps) {
        car.userData.drsFlaps.forEach((flap) => {
          flap.rotation.x = flap.userData.originalRotationX + (car.userData.drsProgress * 0.28);
          flap.position.y = flap.userData.originalPositionY + (car.userData.drsProgress * 0.18);
          if (state.carTemplate) {
            flap.position.z = flap.userData.originalPositionZ - (car.userData.drsProgress * 0.08);
          } else {
            flap.position.z = flap.userData.originalPositionZ - (car.userData.drsProgress * 0.06);
          }
        });
      }

      // --- Brake & Rain Light animation ---
      const brakeLight = car.userData.brakeLight;
      if (brakeLight && brakeLight.material) {
        const lightMat = brakeLight.material;
        if (sample.brake > 0.1) {
          const flash = Math.sin(performance.now() * 0.04) > 0.0 ? 18.0 : 2.0;
          lightMat.emissiveIntensity = sample.brake * flash;
          lightMat.color.set('#ff0000');
        } else if (state.raining) {
          const rainPulse = Math.sin(performance.now() * 0.01) > 0.0 ? 6.0 : 0.0;
          lightMat.emissiveIntensity = rainPulse;
          lightMat.color.set('#ff0000');
        } else {
          lightMat.emissiveIntensity = 0.05;
          lightMat.color.set('#220000');
        }
      }

      // Brake light glow: tint wheel meshes red
      if (sample.brake > 0.1) {
        car.traverse((child) => {
          if (child.isMesh && child.userData.isWheelMesh && child.material?.emissive) {
            child.material.emissiveIntensity = sample.brake * 0.85;
            child.material.emissive = new THREE.Color('#ff1a00');
          }
        });
      } else {
        car.traverse((child) => {
          if (child.isMesh && child.userData.isWheelMesh && child.material?.emissive) {
            child.material.emissiveIntensity = 0;
          }
        });
      }
    }

    const cardEls = state.driverCardElements.get(driver.code);
    if (cardEls) {
      const rank = ranks.get(driver.code) ?? 99;
      cardEls.card.style.order = String(rank);
      cardEls.rank.textContent = String(rank);
      cardEls.speed.textContent = `${Math.round(sample.speed)} km/h`;

      // Update timing gap text
      const gapText = gaps.get(driver.code) ?? '';
      if (cardEls.gap) {
        cardEls.gap.textContent = gapText;
        cardEls.gap.className = 'driver-gap'; // reset
        cardEls.gap.classList.toggle('leader', gapText === 'Leader');
        cardEls.gap.classList.toggle('out', phase === 'out');
      }
      
      // Update custom dual telemetry meters
      if (cardEls.throttleFill) {
        cardEls.throttleFill.style.width = `${Math.max(0, Math.min(100, sample.throttle * 100))}%`;
      }
      if (cardEls.brakeFill) {
        cardEls.brakeFill.style.width = `${Math.max(0, Math.min(100, sample.brake * 100))}%`;
      }
      
      // Update badges
      if (cardEls.drsEl) {
        cardEls.drsEl.classList.toggle('active', drsActive);
      }
      if (cardEls.brakeEl) {
        cardEls.brakeEl.classList.toggle('active', sample.brake > 0.1);
      }
      
      cardEls.card.classList.toggle('stalled', phase === 'out');
      cardEls.card.classList.toggle('followed', state.cameraMode !== 'free' && driver.code === state.followDriver);
    }

    // --- Audio ---
    updateCarAudio(driver.code, sample, isGone);

    if (!isGone) updateTrail(driver, car.position, sample, drsActive);
  });

  // --- Update Cockpit HUD ---
  if (cockpitHud) {
    const showHud = state.cameraMode === 'follow';
    cockpitHud.classList.toggle('hidden', !showHud);

    if (showHud) {
      const focusedItem = focusedPosition();
      if (focusedItem) {
        const sample = focusedItem.sample;
        const driver = focusedItem.driver;

        // DRS Active check for followed car
        const followDrsActive = isDrsActive(sample);

        hudSpeed.textContent = Math.round(sample.speed);
        
        const gear = getGearForSpeed(sample.speed, sample.throttle);
        hudGear.textContent = gear;
        
        hudThrottleFill.style.height = `${sample.throttle * 100}%`;
        hudBrakeFill.style.height = `${sample.brake * 100}%`;
        
        hudDriverName.textContent = driver.code;
        hudDriverName.style.color = driver.teamColor;
        hudDrsBadge.classList.toggle('active', followDrsActive);

        // RPM Shift lights calculations
        let rpmFrac = 0.0;
        if (gear === 'N') {
          rpmFrac = sample.throttle * 0.45 + 0.1;
        } else {
          const gearIdx = Number(gear);
          const gearBands = [
            { min: 5, max: 80 },    // 1
            { min: 80, max: 125 },   // 2
            { min: 125, max: 165 },  // 3
            { min: 165, max: 205 },  // 4
            { min: 205, max: 240 },  // 5
            { min: 240, max: 275 },  // 6
            { min: 275, max: 305 },  // 7
            { min: 305, max: 360 }   // 8
          ];
          const band = gearBands[gearIdx - 1];
          if (band) {
            const bandPos = (sample.speed - band.min) / (band.max - band.min);
            rpmFrac = THREE.MathUtils.clamp(bandPos, 0.0, 1.0);
            // Scale RPM up with throttle and introduce a small idle speed factor
            rpmFrac = rpmFrac * 0.65 + 0.25 * sample.throttle + 0.1;
          } else {
            rpmFrac = 0.5;
          }
        }
        rpmFrac = THREE.MathUtils.clamp(rpmFrac, 0.0, 1.0);
        
        const activeLightsCount = Math.floor(rpmFrac * 15);
        const isLimiter = rpmFrac > 0.94;
        
        rpmLights.forEach((light, idx) => {
          light.className = 'rpm-light'; // reset classes
          if (isLimiter) {
            light.classList.add('flash');
            if (idx < 5) light.classList.add('active-green');
            else if (idx < 10) light.classList.add('active-red');
            else light.classList.add('active-blue');
          } else if (idx < activeLightsCount) {
            if (idx < 5) light.classList.add('active-green');
            else if (idx < 10) light.classList.add('active-red');
            else light.classList.add('active-blue');
          }
        });
      }
    }
  }

  scrubber.value = String((state.elapsed / state.duration) * 1000);
  const lap = positions[0]?.sample.lap ?? 1;
  clock.textContent = `Lap ${lap}/${state.lapCount} · ${formatTime(state.elapsed)}`;
  updateBroadcastFocus(positions, ranks);
  animateCardMoves(ranks);
  state.previousRanks = ranks;
}

/** Slide timing cards to their new place when the order changes. */
function animateCardMoves(ranks) {
  const changed = !state.cardTops || [...ranks].some(([code, rank]) => state.previousRanks.get(code) !== rank);
  if (!changed) return;
  const tops = new Map([...state.driverCardElements].map(([code, els]) => [code, els.card.offsetTop]));
  if (state.cardTops) {
    state.driverCardElements.forEach(({ card }, code) => {
      const delta = (state.cardTops.get(code) ?? tops.get(code)) - tops.get(code);
      if (Math.abs(delta) < 1) return;
      card.style.transition = 'none';
      card.style.transform = `translateY(${delta}px)`;
      requestAnimationFrame(() => {
        card.style.transition = 'transform .45s cubic-bezier(.2,.8,.2,1)';
        card.style.transform = '';
      });
    });
  }
  state.cardTops = tops;
}

function getGearForSpeed(speed, throttle) {
  if (speed < 5) return 'N';
  if (speed < 80) return '1';
  if (speed < 125) return '2';
  if (speed < 165) return '3';
  if (speed < 205) return '4';
  if (speed < 240) return '5';
  if (speed < 275) return '6';
  if (speed < 305) return '7';
  return '8';
}

// ─── Audio Engine ──────────────────────────────────────────────────────────────

function ensureAudioCtx() {
  if (state.audioCtx) return state.audioCtx;
  state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  return state.audioCtx;
}

function updateCarAudio(code, sample, isGone) {
  // Only create audio after first user interaction (browser policy) and if unmuted
  if (!state.audioStarted || state.audioMuted) {
    const eng = state.engineNodes.get(code);
    if (eng) eng.gain.gain.setTargetAtTime(0, state.audioCtx ? state.audioCtx.currentTime : 0, 0.12);
    const brk = state.brakeNodes.get(code);
    if (brk) brk.gain.gain.setTargetAtTime(0, state.audioCtx ? state.audioCtx.currentTime : 0, 0.12);
    return;
  }
  if (isGone) {
    // Fade out
    const eng = state.engineNodes.get(code);
    if (eng) eng.gain.gain.setTargetAtTime(0, state.audioCtx.currentTime, 0.3);
    return;
  }

  const ctx = ensureAudioCtx();

  // Engine oscillator (sawtooth) — pitch based on speed
  if (!state.engineNodes.has(code)) {
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.value = 80;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    // Distortion for more engine character
    const wave = ctx.createWaveShaper();
    wave.curve = makeDistortionCurve(120);
    osc.connect(wave);
    wave.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    state.engineNodes.set(code, { osc, gain });
  }
  const eng = state.engineNodes.get(code);
  // Map speed 0-350 km/h to frequency 60-300 Hz
  const targetFreq = 60 + (sample.speed / 350) * 240;
  eng.osc.frequency.setTargetAtTime(targetFreq, ctx.currentTime, 0.12);
  // Volume: very quiet by default (many cars running)
  const targetGain = state.cameraMode === 'follow' &&
    state.lastPositions.find(p => p.driver.code === code) &&
    state.followDriver === code ? 0.04 : 0.008;
  eng.gain.gain.setTargetAtTime(targetGain, ctx.currentTime, 0.1);

  // Brake squeal (sine wave high-frequency burst)
  if (sample.brake > 0.5) {
    if (!state.brakeNodes.has(code)) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = 420 + Math.random() * 80;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      state.brakeNodes.set(code, { osc, gain });
    }
    const brk = state.brakeNodes.get(code);
    const brakeGain = state.followDriver === code && state.cameraMode === 'follow' ? 0.012 : 0.002;
    brk.gain.gain.setTargetAtTime(brakeGain * sample.brake, ctx.currentTime, 0.05);
    brk.osc.frequency.setTargetAtTime(3200 + (1 - sample.brake) * 1000, ctx.currentTime, 0.1);
  } else {
    const brk = state.brakeNodes.get(code);
    if (brk) brk.gain.gain.setTargetAtTime(0, ctx.currentTime, 0.08);
  }
}

function makeDistortionCurve(amount) {
  const samples = 256;
  const curve = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / samples - 1;
    curve[i] = ((Math.PI + amount) * x) / (Math.PI + amount * Math.abs(x));
  }
  return curve;
}

// Start audio on first user interaction
function startAudio() {
  if (state.audioStarted) return;
  state.audioStarted = true;
  ensureAudioCtx();
  if (state.audioCtx.state === 'suspended') state.audioCtx.resume();
}

document.addEventListener('click', startAudio, { once: false });
document.addEventListener('keydown', startAudio, { once: false });

// ─── Camera ───────────────────────────────────────────────────────────────────

/** The followed car, or the leader once it has left the track. */
function focusedPosition() {
  const followed = state.lastPositions.find((item) => item.driver.code === state.followDriver);
  if (followed && !followed.isGone) return followed;
  return state.lastPositions.find((item) => !item.isGone) ?? followed ?? state.lastPositions[0];
}

function updateCamera() {
  controls.enabled = state.cameraMode === 'free';
  if (state.cameraMode === 'free' || !state.race || !state.lastPositions.length) return;

  if (state.cameraMode === 'follow') applyFollowCamera(focusedPosition());
  else if (state.cameraMode === 'tv-towers') applyTvTowersCamera(focusedPosition());
  else {
    const activePositions = state.lastPositions.filter((p) => !p.isGone);
    const focused = activePositions.find((p) => p.driver.code === state.broadcastFocus?.driverCode)
      ?? activePositions[0] ?? state.lastPositions[0];
    applyBroadcastCamera(focused.sample, findClosestBattle(focused, activePositions)?.sample);
  }
  applyRig();
}

const rigOffset = new THREE.Vector3();
const rigSpherical = new THREE.Spherical();

/** Put the camera on its rig, spun around the target by however far the user has dragged. */
function applyRig() {
  const { position, target } = state.rig;
  rigSpherical.setFromVector3(rigOffset.subVectors(position, target));
  rigSpherical.theta += state.orbit.yaw;
  const phi = THREE.MathUtils.clamp(rigSpherical.phi - state.orbit.pitch, 0.06, Math.PI * 0.495);
  // Do not bank up drag past the limits, or dragging back would feel stuck.
  if (state.orbit.pitch) state.orbit.pitch = rigSpherical.phi - phi;
  rigSpherical.phi = phi;
  camera.position.setFromSpherical(rigSpherical).add(target);
  camera.position.y = Math.max(camera.position.y, 2.5);
  controls.target.copy(target); // so switching to the free camera keeps this view
  camera.lookAt(target);
}

function applyTvTowersCamera(focused) {
  const car = state.cars.get(focused.driver.code);
  if (!car || !state.tvTowers || !state.tvTowers.length) return;

  const carPos = car.position;
  const now = performance.now();
  const { rig } = state;

  // Find the closest TV tower
  let closestIdx = state.activeTowerIndex;
  let minDist = Infinity;
  state.tvTowers.forEach((tower, idx) => {
    const dist = tower.distanceTo(carPos);
    if (dist < minDist) {
      minDist = dist;
      closestIdx = idx;
    }
  });

  // Switch camera towers with hysteresis (dwell time minimum 1.5s, or distance threshold)
  const currentTowerDist = state.tvTowers[state.activeTowerIndex].distanceTo(carPos);
  const timeSinceSwitch = now - state.lastTowerSwitchTime;

  if (closestIdx !== state.activeTowerIndex) {
    if (timeSinceSwitch > 1500 || currentTowerDist > 380) {
      state.activeTowerIndex = closestIdx;
      state.lastTowerSwitchTime = now;
    }
  }

  const activeTower = state.tvTowers[state.activeTowerIndex];
  
  // Zoom moves the camera along its line to the car, then smoothly track the car
  rig.target.lerp(new THREE.Vector3(carPos.x, 6, carPos.z), 0.08);
  rig.position.copy(rig.target).addScaledVector(
    new THREE.Vector3().subVectors(activeTower, rig.target), Math.min(1.4, state.zoomScale)
  );
}

function applyFollowCamera(focused) {
  const car = state.cars.get(focused.driver.code);
  const zoom = Math.max(0.2, state.zoomScale);
  const heading = car.userData.heading ?? 0;
  const { x, z } = car.position;
  const target = new THREE.Vector3(x, Math.min(14 * zoom, 14), z);
  const desired = new THREE.Vector3(
    x + Math.sin(heading) * 95 * zoom,
    52 * zoom,
    z + Math.cos(heading) * 95 * zoom
  );
  const follow = Math.min(1, 0.07 * THREE.MathUtils.clamp(state.speed, 1, 5));
  state.rig.position.lerp(desired, follow);
  state.rig.target.lerp(target, follow * 1.4);
}

function applyBroadcastCamera(sample, secondSample) {
  const focusX = secondSample ? (sample.x + secondSample.x) / 2 : sample.x;
  const focusY = secondSample ? (sample.y + secondSample.y) / 2 : sample.y;
  const ahead = new THREE.Vector2(sample.x - focusX, sample.y - focusY);
  if (ahead.lengthSq() < 1) ahead.set(1, 0);
  ahead.normalize();

  const target = new THREE.Vector3(focusX, 14, focusY);
  const desired = new THREE.Vector3(
    focusX - ahead.x * 155 * state.zoomScale,
    (secondSample ? 118 : 88) * state.zoomScale,
    focusY - ahead.y * 155 * state.zoomScale
  );
  state.rig.position.lerp(desired, 0.055);
  state.rig.target.lerp(target, 0.095);
}


// ─── Broadcast logic ──────────────────────────────────────────────────────────

function updateBroadcastFocus(positions, ranks) {
  const nowMs = performance.now();

  // Only focus on active (non-stalled) drivers
  const activePositions = positions.filter(p => p.phase === 'racing');
  if (activePositions.length === 0) return;

  const rankChange = activePositions.find((item) => {
    const previousRank = state.previousRanks.get(item.driver.code);
    const rank = ranks.get(item.driver.code);
    return previousRank && rank && rank < previousRank;
  });

  if (rankChange) {
    state.broadcastFocus = { driverCode: rankChange.driver.code, untilMs: nowMs + 7000 };
    state.lastBroadcastSwitchMs = nowMs;
    return;
  }

  if (state.broadcastFocus && nowMs < state.broadcastFocus.untilMs) return;
  if (nowMs - state.lastBroadcastSwitchMs < 4000) return;

  const battle = findBestBattle(positions);
  state.broadcastFocus = {
    driverCode: battle?.chaser.driver.code ?? activePositions[0]?.driver.code ?? positions[0]?.driver.code,
    untilMs: nowMs + (battle ? 6000 : 4000)
  };
  state.lastBroadcastSwitchMs = nowMs;
}

function findBestBattle(positions) {
  let best = null;
  for (let i = 0; i < positions.length - 1; i += 1) {
    const leaderItem = positions[i];
    const chaser = positions[i + 1];

    if (leaderItem.phase !== 'racing' || chaser.phase !== 'racing') continue;

    const gap = Math.abs(leaderItem.score - chaser.score);
    const speedDelta = Math.max(0, chaser.sample.speed - leaderItem.sample.speed);
    const score = gap - speedDelta * 2.4;
    if (!best || score < best.score) {
      best = { leader: leaderItem, chaser, gap, score };
    }
  }
  return best;
}

function findClosestBattle(focused, positions) {
  let closest = null;
  positions.forEach((item) => {
    if (item.driver.code === focused.driver.code) return;
    const gap = Math.abs(focused.score - item.score);
    if (!closest || gap < closest.gap) {
      closest = { ...item, gap };
    }
  });
  return closest;
}

// ─── Telemetry interpolation ──────────────────────────────────────────────────


function updateTrail(driver, position, sample, drsActive) {
  const trail = state.trails.get(driver.code);
  const { positions, line } = trail;
  const jumped = (position.x - positions[0]) ** 2 + (position.z - positions[2]) ** 2 > 900;
  if (!trail.seeded || jumped) {
    // Collapse the trail onto the car so a seek does not draw a line across the map
    for (let i = 0; i < positions.length; i += 3) {
      positions[i] = position.x;
      positions[i + 1] = 2.5;
      positions[i + 2] = position.z;
    }
    trail.seeded = true;
  }
  positions.copyWithin(3, 0, positions.length - 3);
  positions[0] = position.x;
  positions[1] = 2.5; // consistent y-elevation for trail (above ground)
  positions[2] = position.z;
  line.geometry.attributes.position.needsUpdate = true;
  line.geometry.setDrawRange(0, 30); // limit to 30 points for perf

  if (sample.brake > 0.1) {
    line.material.color.set('#ff1100'); // Hot glowing red
    line.material.opacity = 0.85;
  } else if (drsActive) {
    line.material.color.set('#00f2ff'); // Neon aerodynamic cyan
    line.material.opacity = 0.85;
  } else {
    line.material.color.set(driver.teamColor); // F1 Team color
    line.material.opacity = 0.45;
  }
}



// ─── Track metrics ────────────────────────────────────────────────────────────



// ─── Utilities ────────────────────────────────────────────────────────────────

function formatTime(totalSeconds) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds - minutes * 60;
  return `${String(minutes).padStart(2, '0')}:${seconds.toFixed(1).padStart(4, '0')}`;
}

function resize() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}

function iconToSvg(iconNode) {
  const [, attrs, children] = iconNode;
  const attrText = Object.entries({ ...attrs, width: 18, height: 18, 'stroke-width': 2.4 })
    .map(([key, value]) => `${key}="${value}"`)
    .join(' ');
  const childText = children
    .map(([tag, childAttrs]) => {
      const childAttrText = Object.entries(childAttrs)
        .map(([key, value]) => `${key}="${value}"`)
        .join(' ');
      return `<${tag} ${childAttrText}></${tag}>`;
    })
    .join('');
  return `<svg ${attrText}>${childText}</svg>`;
}

// Initial resize
resize();

function updateMiniMap() {
  if (!miniMapCanvas || !state.race || !state.trackMetrics) return;
  const ctx = miniMapCanvas.getContext('2d');
  if (!ctx) return;

  // Set canvas internal dimensions matching its display size
  const dpr = window.devicePixelRatio || 1;
  const width = miniMapCanvas.clientWidth;
  const height = miniMapCanvas.clientHeight;
  if (miniMapCanvas.width !== width * dpr || miniMapCanvas.height !== height * dpr) {
    miniMapCanvas.width = width * dpr;
    miniMapCanvas.height = height * dpr;
    ctx.scale(dpr, dpr);
  } else {
    ctx.clearRect(0, 0, width, height);
  }

  const pts = state.trackMetrics.points;
  if (!pts.length) return;

  // Center and scale track centerline inside the canvas bounding box
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  pts.forEach(p => {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  });

  const trackW = maxX - minX;
  const trackH = maxY - minY;
  const pad = 12;
  const scaleX = (width - pad * 2) / trackW;
  const scaleY = (height - pad * 2) / trackH;
  const scale = Math.min(scaleX, scaleY);
  
  const offsetX = (width - trackW * scale) / 2 - minX * scale;
  const offsetY = (height - trackH * scale) / 2 - minY * scale;

  function mapCoords(x, y) {
    return {
      cx: x * scale + offsetX,
      cy: y * scale + offsetY
    };
  }

  // Draw Track circuit centerline
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
  ctx.lineWidth = 4;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  pts.forEach((p, idx) => {
    const { cx, cy } = mapCoords(p.x, p.y);
    if (idx === 0) ctx.moveTo(cx, cy);
    else ctx.lineTo(cx, cy);
  });
  ctx.closePath();
  ctx.stroke();

  // Highlight DRS zones on mini-map in neon green
  if (state.drsZones && state.drsZones.length) {
    ctx.strokeStyle = '#00ff66';
    ctx.lineWidth = 5;
    const n = pts.length;
    state.drsZones.forEach(zone => {
      ctx.beginPath();
      let drawing = false;
      for (let i = 0; i <= n; i++) {
        const idx = i % n;
        const frac = idx / n;
        let inZone = false;
        if (zone.startFrac <= zone.endFrac) {
          inZone = frac >= zone.startFrac && frac <= zone.endFrac;
        } else {
          inZone = frac >= zone.startFrac || frac <= zone.endFrac;
        }
        
        if (inZone) {
          const { cx, cy } = mapCoords(pts[idx].x, pts[idx].y);
          if (!drawing) {
            ctx.moveTo(cx, cy);
            drawing = true;
          } else {
            ctx.lineTo(cx, cy);
          }
        } else {
          if (drawing) {
            ctx.stroke();
            drawing = false;
          }
        }
      }
      if (drawing) ctx.stroke();
    });
  }

  drawMiniMapFlags(ctx, mapCoords);

  // Draw start grid marker
  const { cx: scx, cy: scy } = mapCoords(pts[0].x, pts[0].y);
  ctx.fillStyle = '#ef3f3f';
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(scx, scy, 4, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Draw driver dots
  if (state.lastPositions && state.lastPositions.length) {
    state.lastPositions.forEach(pos => {
      if (pos.isGone) return;
      
      const { cx, cy } = mapCoords(pos.sample.x, pos.sample.y);
      const isFollowed = pos.driver.code === state.followDriver;
      const isLeader = pos.driver.code === leader.textContent;

      // Pulsing ring for followed driver
      if (isFollowed) {
        const pulseRad = 6 + Math.sin(performance.now() * 0.01) * 3;
        ctx.strokeStyle = 'rgba(0, 242, 255, 0.6)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(cx, cy, pulseRad, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Gold border for leader
      ctx.fillStyle = pos.driver.teamColor;
      ctx.strokeStyle = isLeader ? '#fcd700' : (isFollowed ? '#00f2ff' : 'rgba(0, 0, 0, 0.5)');
      ctx.lineWidth = isLeader || isFollowed ? 2 : 1;
      
      ctx.beginPath();
      ctx.arc(cx, cy, isLeader || isFollowed ? 4.5 : 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Draw tiny driver text label (bold high contrast)
      ctx.fillStyle = isLeader ? '#fcd700' : '#ffffff';
      ctx.font = 'bold 8px Inter, system-ui';
      ctx.shadowColor = 'black';
      ctx.shadowBlur = 3;
      ctx.fillText(pos.driver.code, cx + 6, cy + 3);
      ctx.shadowBlur = 0; // reset shadow
    });
  }
}

function drawMiniMapFlags(ctx, mapCoords) {
  const { flag = null, active = [] } = state.flag ?? {};
  const { totalLength } = state.trackMetrics;
  const draw = (s0, s1, color) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 5;
    ctx.beginPath();
    for (let s = s0; s <= s1; s += 6) {
      const p = pointAt(state.trackMetrics, s, 0);
      const { cx, cy } = mapCoords(p.x, p.y);
      if (s === s0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    }
    ctx.stroke();
  };
  if (flag === 'red') draw(0, totalLength + 6, FLAG_COLORS.red);
  else if (flag === 'sc' || flag === 'vsc') draw(0, totalLength + 6, 'rgba(255, 176, 0, 0.55)');
  active.forEach((yellow) => draw(yellow.s0, yellow.s1, FLAG_COLORS.yellow));
}
