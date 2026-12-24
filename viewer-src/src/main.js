import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { Play, Pause, RotateCcw, Volume2, VolumeX } from 'lucide';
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
const GLB_ROTATION_OFFSET = Math.PI / 4; // Configured to Math.PI / 4 (45° counter-clockwise) to point perfectly straight forward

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
  // Track when each driver last moved significantly
  driverLastMovedAt: new Map(),
  driverLastPos: new Map(),
  // DRS zones: array of {start, end} as fraction [0,1] of track progress
  drsZones: [],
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
  activeTowerIndex: 0
};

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

const camera = new THREE.PerspectiveCamera(44, 1, 1, 5000);
camera.position.set(0, 850, 1150);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.maxPolarAngle = Math.PI * 0.48;
controls.minDistance = 420;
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

playPauseButton.addEventListener('click', () => {
  state.playing = !state.playing;
  playPauseButton.innerHTML = iconToSvg(state.playing ? Pause : Play);
});

resetButton.addEventListener('click', () => {
  state.elapsed = 0;
  state.playing = true;
  playPauseButton.innerHTML = iconToSvg(Pause);

  // Trigger red lights countdown sequence
  state.lightsCountdownActive = true;
  state.lightsCountdownStartMs = performance.now();
  // Turn off all start lights initially
  state.startGridLightMeshes.forEach(mesh => {
    if (mesh.material) {
      mesh.material.emissiveIntensity = 0.0;
    }
  });
});

muteButton.addEventListener('click', () => {
  state.audioMuted = !state.audioMuted;
  muteButton.innerHTML = iconToSvg(state.audioMuted ? VolumeX : Volume2);
  if (!state.audioMuted) {
    startAudio();
  }
});

scrubber.addEventListener('input', () => {
  state.elapsed = (Number(scrubber.value) / 1000) * state.duration;
  state.lightsCountdownActive = false; // cancel countdown when scrubbing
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
  state.cameraMode = cameraModeSelect.value;
  controls.enabled = state.cameraMode === 'free';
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

  // Normalize scale to length of 11.5 units (the perfect size for the circuit track width)
  const maxDim = Math.max(size.x, size.y, size.z);
  const scaleFactor = 11.5 / maxDim;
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
  raceSelect.innerHTML = state.raceOptions.map((option) => {
    return `<option value="${option.id}">${option.label}</option>`;
  }).join('');

  const requestedData = new URLSearchParams(window.location.search).get('data');
  const initialRace = requestedData
    ? state.raceOptions.find((option) => option.url === requestedData) ?? state.raceOptions[0]
    : state.raceOptions[0];

  raceSelect.value = initialRace.id;
  await selectRace(initialRace);
}

async function selectRace(option) {
  document.documentElement.dataset.appPhase = 'loading-race';
  dataStatus.textContent = 'loading…';
  dataStatus.dataset.kind = 'loading';
  const race = await loadRace(option);

  document.documentElement.dataset.appPhase = 'race-loaded';
  state.race = race;
  state.elapsed = 0;
  state.previousRanks.clear();
  state.broadcastFocus = null;
  state.lastBroadcastSwitchMs = 0;
  state.duration = race.drivers.reduce((duration, driver) => {
    return driver.samples.reduce((driverDuration, sample) => Math.max(driverDuration, sample.t), duration);
  }, 0);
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
  buildDrsZones(race.track.centerline);
  buildTrack(race.track);
  buildFoliage(race.track.centerline);
  document.documentElement.dataset.appPhase = 'track-built';
  buildCars(race.drivers);
  document.documentElement.dataset.appPhase = 'cars-built';
  buildDriverCards(race.drivers);
  buildFollowDriverOptions(race.drivers);
  buildWeatherWidget(race);
  state.driverLastMovedAt.clear();
  state.driverLastPos.clear();
  const nowMs = performance.now();
  race.drivers.forEach((d) => {
    state.driverLastMovedAt.set(d.code, nowMs);
    state.driverLastPos.set(d.code, { x: 0, y: 0 });
  });

  // Setup cinematic TV camera towers
  setupTvTowers(race.track.centerline);

  // Trigger F1 red lights countdown sequence
  state.lightsCountdownActive = true;
  state.lightsCountdownStartMs = performance.now();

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
      return { ...json, source: 'fastf1-cache' };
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

  const drivers = Object.keys(TEAM_COLORS).map((code, driverIndex) => {
    const offset = (driverIndex - 3.5) * 4.8;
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
      const raceJitter = Math.sin(i * 0.035 + driverIndex) * 2.4;
      const cornering = Math.abs(Math.sin((index / points) * Math.PI * 8 + phase));
      const speed = 315 - cornering * 120 + Math.sin(i * 0.019 + driverIndex) * 8;

      samples.push({
        t: elapsed,
        lap: Math.floor(i / points) + 1,
        x: base[0] + normal.x * (offset + raceJitter),
        y: base[1] + normal.y * (offset + raceJitter),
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
    const startPt = track.centerline[0];
    const startNext = track.centerline[1];
    const startTangent = new THREE.Vector2(startNext[0] - startPt[0], startNext[1] - startPt[1]).normalize();
    const startNormal = new THREE.Vector2(-startTangent.y, startTangent.x);

    const gantryGroup = new THREE.Group();
    gantryGroup.position.set(startPt[0], 0, startPt[1]);
    
    // Rotate gantry to be perpendicular to the track direction
    const angle = Math.atan2(startTangent.x, startTangent.y);
    gantryGroup.rotation.y = angle;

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
  zoneMesh.position.y = 0.51;
  zoneMesh.receiveShadow = true;
  trackGroup.add(zoneMesh);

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
  leftBorder.position.y = 0.53;
  trackGroup.add(leftBorder);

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
  rightBorder.position.y = 0.53;
  trackGroup.add(rightBorder);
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

function isInDrsZone(trackProgress) {
  if (!state.trackMetrics) return false;
  const frac = (trackProgress % state.trackMetrics.totalLength) / state.trackMetrics.totalLength;
  return state.drsZones.some(z => {
    if (z.startFrac <= z.endFrac) return frac >= z.startFrac && frac <= z.endFrac;
    return frac >= z.startFrac || frac <= z.endFrac; // wraps around lap
  });
}

// ─── Weather Widget ────────────────────────────────────────────────────────────

const WEATHER_CONDITIONS = [
  { icon: '☀️', label: 'Clear', trackTemp: '38°C', airTemp: '22°C', humidity: '42%', wind: '8 km/h NW' },
  { icon: '⛅', label: 'Partly Cloudy', trackTemp: '32°C', airTemp: '19°C', humidity: '55%', wind: '12 km/h W' },
  { icon: '🌧️', label: 'Light Rain', trackTemp: '18°C', airTemp: '14°C', humidity: '88%', wind: '22 km/h SW' },
  { icon: '🌦️', label: 'Overcast', trackTemp: '25°C', airTemp: '17°C', humidity: '68%', wind: '15 km/h N' },
];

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

function buildWeatherWidget(race) {
  const weatherEl = document.getElementById('weatherWidget');
  if (!weatherEl) return;
  // Deterministic weather based on race name hash
  const hash = (race?.event?.name ?? '').split('').reduce((acc, c) => acc + c.charCodeAt(0), 0);
  const w = WEATHER_CONDITIONS[hash % WEATHER_CONDITIONS.length];
  state.weather = w; // Store weather in state

  weatherEl.innerHTML = `
    <div class="weather-main">
      <span class="weather-icon">${w.icon}</span>
      <span class="weather-label">${w.label}</span>
    </div>
    <div class="weather-details">
      <span title="Track temperature">🛣️ ${w.trackTemp}</span>
      <span title="Air temperature">🌡️ ${w.airTemp}</span>
      <span title="Humidity">💧 ${w.humidity}</span>
      <span title="Wind">🌬️ ${w.wind}</span>
    </div>
  `;

  // Apply visual rain effect, wet reflective ground, and gloomy lighting if it is raining
  if (w.label === 'Light Rain') {
    ground.material.roughness = 0.18; // wet gloss
    ground.material.metalness = 0.22;
    scene.fog.color.set('#070d0a');
    scene.background.set('#070d0a');
    sun.color.set('#b0c4de');
    sun.intensity = 1.2;
    fillLight.color.set('#466885');
    fillLight.intensity = 0.8;

    if (!state.rainSystem) {
      state.rainSystem = buildRainSystem();
    }
    scene.add(state.rainSystem);
  } else {
    // Reset to normal dry look
    ground.material.roughness = 0.95;
    ground.material.metalness = 0.0;
    scene.fog.color.set('#0a1510');
    scene.background.set('#0a1510');
    sun.color.set('#fff5e8');
    sun.intensity = 3.8;
    fillLight.color.set('#c8e8ff');
    fillLight.intensity = 0.6;

    if (state.rainSystem) {
      scene.remove(state.rainSystem);
    }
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

    carGroup.add(car);

    // Trail line
    const trailGeometry = new THREE.BufferGeometry();
    const trailPositions = new Float32Array(90 * 3);
    trailGeometry.setAttribute('position', new THREE.BufferAttribute(trailPositions, 3));
    const trail = new THREE.Line(
      trailGeometry,
      new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.5, linewidth: 1 })
    );
    carGroup.add(trail);

    state.cars.set(driver.code, car);
    state.trails.set(driver.code, { line: trail, positions: trailPositions });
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
      <span class="driver-speed">0 km/h <span class="driver-gap">Leader</span></span>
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
        state.cameraMode = 'follow';
        cameraModeSelect.value = 'follow';
        controls.enabled = false;
      });

      state.driverCardElements.set(driver.code, {
        card,
        rank: card.querySelector('.driver-rank'),
        speed: card.querySelector('.driver-speed'),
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

function frame(now = performance.now()) {
  const delta = Math.min(0.08, (now - state.lastFrame) / 1000);
  state.lastFrame = now;

  if (state.race) {
    // Starting lights countdown sequence freeze
    if (state.lightsCountdownActive) {
      if (state.playing) {
        const countdownDelta = (now - state.lightsCountdownStartMs) / 1000;
        const activeCount = Math.min(5, Math.floor(countdownDelta));
        
        if (countdownDelta < 6.2) {
          state.startGridLightMeshes.forEach((mesh, idx) => {
            if (mesh.material) {
              mesh.material.emissiveIntensity = idx < activeCount ? 6.0 : 0.0;
            }
          });
        } else {
          // Lights Out! Turn off all light meshes
          state.startGridLightMeshes.forEach((mesh) => {
            if (mesh.material) {
              mesh.material.emissiveIntensity = 0.0;
            }
          });
          state.lightsCountdownActive = false;
          state.elapsed = 0; // launch clean
        }
      } else {
        // Drifting start time when paused so countdown does not advance
        state.lightsCountdownStartMs += (now - state.lastFrame);
      }
    }

    if (state.playing && !state.lightsCountdownActive) {
      state.elapsed = (state.elapsed + delta * state.speed) % state.duration;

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

// How many simulation seconds before we hide a stalled car
const STALL_HIDE_SECONDS = 8;
// Minimum speed (km/h) below which we consider the car stopped
const STALL_SPEED_KMH = 5;
// Collision avoidance: cars within this world-unit radius push apart
const CAR_COLLISION_RADIUS = 8;

/**
 * Deterministically checks if a driver's car is currently stalled (DNF).
 * Returns true if the speed has been below STALL_SPEED_KMH for the last STALL_HIDE_SECONDS simulation seconds.
 */
function checkIsStalled(driver, elapsed) {
  if (!driver.samples || !driver.samples.length) return true;
  
  const lastSampleTime = driver.samples[driver.samples.length - 1].t;

  // If we are past this driver's last recorded telemetry sample by more than 3 seconds,
  // AND their telemetry ended early (more than 10 seconds before the total race duration),
  // they have DNF'd/retired.
  if (elapsed > lastSampleTime + 3.0 && lastSampleTime < state.duration - 10) {
    return true;
  }

  if (elapsed < STALL_HIDE_SECONDS) return false;

  const currentSample = sampleAt(driver.samples, elapsed);
  if (currentSample.speed >= STALL_SPEED_KMH) return false;

  // Check past speed at elapsed - 8s and elapsed - 4s (midpoint)
  const pastSample = sampleAt(driver.samples, elapsed - STALL_HIDE_SECONDS);
  if (pastSample.speed >= STALL_SPEED_KMH) return false;

  const midSample = sampleAt(driver.samples, elapsed - STALL_HIDE_SECONDS / 2);
  if (midSample.speed >= STALL_SPEED_KMH) return false;

  return true;
}

function updateRace() {
  const positions = state.race.drivers.map((driver) => {
    const sample = sampleAt(driver.samples, state.elapsed);
    const isStalled = checkIsStalled(driver, state.elapsed);
    return {
      driver,
      sample,
      isStalled
    };
  });

  const posByCode = new Map(positions.map((p) => [p.driver.code, p]));

  positions.sort((a, b) => progressScore(b.sample) - progressScore(a.sample));
  state.lastPositions = positions;
  leader.textContent = positions[0]?.driver.code ?? '--';
  const ranks = new Map(positions.map((item, index) => [item.driver.code, index + 1]));

  const nowMs = performance.now();

  // First pass: compute positions with collision separation (ignoring stalled/DNF cars)
  const carWorldPos = new Map(); // code -> THREE.Vector3
  state.race.drivers.forEach((driver) => {
    const sample = posByCode.get(driver.code).sample;
    carWorldPos.set(driver.code, new THREE.Vector3(sample.x, 0, sample.y));
  });

  // Iterative separation (3 passes) - active cars only
  const driverCodes = state.race.drivers.map(d => d.code);
  for (let pass = 0; pass < 3; pass++) {
    for (let i = 0; i < driverCodes.length; i++) {
      const piInfo = posByCode.get(driverCodes[i]);
      if (piInfo.isStalled) continue; // Ignore stalled cars

      for (let j = i + 1; j < driverCodes.length; j++) {
        const pjInfo = posByCode.get(driverCodes[j]);
        if (pjInfo.isStalled) continue; // Ignore stalled cars

        const pi = carWorldPos.get(driverCodes[i]);
        const pj = carWorldPos.get(driverCodes[j]);
        const dx = pi.x - pj.x;
        const dz = pi.z - pj.z;
        const dist = Math.sqrt(dx * dx + dz * dz);
        if (dist < CAR_COLLISION_RADIUS && dist > 0.01) {
          const overlap = (CAR_COLLISION_RADIUS - dist) / 2;
          const nx = dx / dist;
          const nz = dz / dist;
          pi.x += nx * overlap;
          pi.z += nz * overlap;
          pj.x -= nx * overlap;
          pj.z -= nz * overlap;
        }
      }
    }
  }

  // Calculate real-time intervals in seconds between drivers
  const leaderScore = progressScore(positions[0]?.sample);
  const gaps = new Map();
  positions.forEach((item, index) => {
    if (index === 0) {
      gaps.set(item.driver.code, 'Leader');
    } else if (item.isStalled) {
      gaps.set(item.driver.code, 'DNF');
    } else {
      const gapDist = leaderScore - progressScore(item.sample);
      if (state.trackMetrics && gapDist > state.trackMetrics.totalLength) {
        const lapsBehind = Math.floor(gapDist / state.trackMetrics.totalLength);
        gaps.set(item.driver.code, `+${lapsBehind} Lap${lapsBehind > 1 ? 's' : ''}`);
      } else {
        const gapSeconds = gapDist / Math.max(15, item.sample.speed / 3.6);
        gaps.set(item.driver.code, `+${gapSeconds.toFixed(1)}s`);
      }
    }
  });

  state.race.drivers.forEach((driver) => {
    const posInfo = posByCode.get(driver.code);
    const sample = posInfo.sample;
    const isStalled = posInfo.isStalled;
    const ahead = sampleAt(driver.samples, state.elapsed + 0.45);
    const car = state.cars.get(driver.code);
    const pos = carWorldPos.get(driver.code);

    car.visible = !isStalled;
    const trailData = state.trails.get(driver.code);
    if (trailData) trailData.line.visible = !isStalled;

    // --- DRS badge ---
    const trackProgress = progressAlongTrack(sample.x, sample.y);
    const drsActive = sample.speed > 200 && isInDrsZone(trackProgress);

    if (!isStalled) {
      car.position.set(pos.x, 0, pos.z);
      car.rotation.y = Math.atan2(ahead.x - sample.x, ahead.y - sample.y) + (state.carTemplate ? GLB_ROTATION_OFFSET : 0);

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
        } else if (state.weather && state.weather.label === 'Light Rain') {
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
        if (gapText === 'Leader') {
          cardEls.gap.classList.add('leader');
        }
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
      
      cardEls.card.classList.toggle('stalled', isStalled);
    }

    // --- Audio ---
    updateCarAudio(driver.code, sample, isStalled);

    updateTrail(driver, sample, drsActive);
  });

  // --- Update Cockpit HUD ---
  if (cockpitHud) {
    const showHud = state.cameraMode === 'follow';
    cockpitHud.classList.toggle('hidden', !showHud);

    if (showHud) {
      const focusedItem = positions.find(p => p.driver.code === state.followDriver) ?? positions[0];
      if (focusedItem) {
        const sample = focusedItem.sample;
        const driver = focusedItem.driver;

        // DRS Active check for followed car
        const followTrackProgress = progressAlongTrack(sample.x, sample.y);
        const followDrsActive = sample.speed > 200 && isInDrsZone(followTrackProgress);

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
  const active = sampleAt(state.race.drivers[0].samples, state.elapsed);
  clock.textContent = `Lap ${active.lap} · ${formatTime(state.elapsed)}`;
  updateBroadcastFocus(positions, ranks);
  state.previousRanks = ranks;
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

function updateCarAudio(code, sample, isStalled) {
  // Only create audio after first user interaction (browser policy) and if unmuted
  if (!state.audioStarted || state.audioMuted) {
    const eng = state.engineNodes.get(code);
    if (eng) eng.gain.gain.setTargetAtTime(0, state.audioCtx ? state.audioCtx.currentTime : 0, 0.12);
    const brk = state.brakeNodes.get(code);
    if (brk) brk.gain.gain.setTargetAtTime(0, state.audioCtx ? state.audioCtx.currentTime : 0, 0.12);
    return;
  }
  if (isStalled) {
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
      osc.frequency.value = 3200 + Math.random() * 800;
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

function updateCamera() {
  controls.enabled = state.cameraMode === 'free';
  if (state.cameraMode === 'free' || !state.race || !state.lastPositions.length) return;

  if (state.cameraMode === 'follow') {
    const focused = state.lastPositions.find((item) => item.driver.code === state.followDriver) ?? state.lastPositions[0];
    applyFollowCamera(focused);
    return;
  }

  if (state.cameraMode === 'tv-towers') {
    const focused = state.lastPositions.find((item) => item.driver.code === state.followDriver) ?? state.lastPositions[0];
    applyTvTowersCamera(focused);
    return;
  }

  // Filter lastPositions to only active (non-stalled) drivers
  const activePositions = state.lastPositions.filter(p => !p.isStalled);
  const defaultFocus = activePositions[0] ?? state.lastPositions[0];

  const focusedCode = state.broadcastFocus?.driverCode ?? defaultFocus.driver.code;
  const focused = state.lastPositions.find((item) => item.driver.code === focusedCode) ?? defaultFocus;
  const nearby = findClosestBattle(focused, activePositions);
  applyBroadcastCamera(focused.sample, nearby?.sample);
}

function applyTvTowersCamera(focused) {
  const car = state.cars.get(focused.driver.code);
  if (!car || !state.tvTowers || !state.tvTowers.length) return;

  const carPos = car.position;
  const now = performance.now();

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
  
  // Position camera on the tower
  camera.position.copy(activeTower);

  // Smoothly point the camera target at the followed car
  const target = new THREE.Vector3(carPos.x, 6, carPos.z);
  controls.target.lerp(target, 0.08);
  camera.lookAt(controls.target);

  // Apply a subtle panning handheld camera shake (real operator effect)
  const shakeTime = now * 0.0025;
  const shakeX = Math.sin(shakeTime * 0.7) * 0.0016 * state.zoomScale;
  const shakeY = Math.cos(shakeTime * 0.9) * 0.0016 * state.zoomScale;
  camera.rotateX(shakeY);
  camera.rotateY(shakeX);
}

function applyFollowCamera(focused) {
  const { driver, sample } = focused;
  const ahead = sampleAt(driver.samples, state.elapsed + 0.4);
  const heading = getSampleHeading(sample, ahead);
  const target = new THREE.Vector3(sample.x, 18, sample.y);
  const desired = new THREE.Vector3(
    sample.x - heading.x * 95 * state.zoomScale,
    52 * state.zoomScale,
    sample.y - heading.y * 95 * state.zoomScale
  );
  camera.position.lerp(desired, 0.11);
  controls.target.lerp(target, 0.16);
  camera.lookAt(controls.target);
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
  camera.position.lerp(desired, 0.055);
  controls.target.lerp(target, 0.095);
  camera.lookAt(controls.target);
}

function getSampleHeading(sample, ahead) {
  const direction = new THREE.Vector2(
    (ahead?.x ?? sample.x + 1) - sample.x,
    (ahead?.y ?? sample.y) - sample.y
  );
  if (direction.lengthSq() < 0.001) return new THREE.Vector2(0, 1);
  return direction.normalize();
}

// ─── Broadcast logic ──────────────────────────────────────────────────────────

function updateBroadcastFocus(positions, ranks) {
  const nowMs = performance.now();

  // Only focus on active (non-stalled) drivers
  const activePositions = positions.filter(p => !p.isStalled);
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

    // Ignore battles involving stalled cars
    if (leaderItem.isStalled || chaser.isStalled) continue;

    const gap = Math.abs(progressScore(leaderItem.sample) - progressScore(chaser.sample));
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
  const focusedScore = progressScore(focused.sample);
  positions.forEach((item) => {
    if (item.driver.code === focused.driver.code) return;
    if (item.isStalled) return; // Ignore stalled cars
    const gap = Math.abs(focusedScore - progressScore(item.sample));
    if (!closest || gap < closest.gap) {
      closest = { ...item, gap };
    }
  });
  return closest;
}

// ─── Telemetry interpolation ──────────────────────────────────────────────────

function sampleAt(samples, elapsed) {
  if (elapsed <= samples[0].t) return samples[0];
  if (elapsed >= samples[samples.length - 1].t) return samples[samples.length - 1];
  let low = 0;
  let high = samples.length - 1;
  while (low < high - 1) {
    const mid = Math.floor((low + high) / 2);
    if (samples[mid].t <= elapsed) low = mid;
    else high = mid;
  }

  const a = samples[low];
  const b = samples[Math.min(low + 1, samples.length - 1)];
  const span = Math.max(0.001, b.t - a.t);
  const mix = (elapsed - a.t) / span;
  return {
    t: elapsed,
    lap: a.lap,
    position: a.position,
    x: THREE.MathUtils.lerp(a.x, b.x, mix),
    y: THREE.MathUtils.lerp(a.y, b.y, mix),
    speed: THREE.MathUtils.lerp(a.speed, b.speed, mix),
    throttle: THREE.MathUtils.lerp(a.throttle, b.throttle, mix),
    brake: THREE.MathUtils.lerp(a.brake, b.brake, mix),
    distance: interpolateOptional(a.distance, b.distance, mix),
    relativeDistance: interpolateOptional(a.relativeDistance, b.relativeDistance, mix)
  };
}

function updateTrail(driver, sample, drsActive) {
  const trail = state.trails.get(driver.code);
  trail.positions.copyWithin(3, 0, trail.positions.length - 3);
  trail.positions[0] = sample.x;
  trail.positions[1] = 2.5; // consistent y-elevation for trail (above ground)
  trail.positions[2] = sample.y;
  trail.line.geometry.attributes.position.needsUpdate = true;
  trail.line.geometry.setDrawRange(0, 30); // limit to 30 points for perf

  if (trail.line.material) {
    if (sample.brake > 0.1) {
      trail.line.material.color.set('#ff1100'); // Hot glowing red
      trail.line.material.opacity = 0.85;
    } else if (drsActive) {
      trail.line.material.color.set('#00f2ff'); // Neon aerodynamic cyan
      trail.line.material.opacity = 0.85;
    } else {
      trail.line.material.color.set(driver.teamColor); // F1 Team color
      trail.line.material.opacity = 0.45;
    }
  }
}

function progressScore(sample) {
  if (sample.position !== undefined) {
    const position = Number.isFinite(sample.position) && sample.position > 0 ? sample.position : 99;
    return -position * 1_000_000_000 + (Number.isFinite(sample.distance) ? sample.distance : 0);
  }
  if (Number.isFinite(sample.distance)) {
    return sample.distance;
  }
  if (!state.trackMetrics) return sample.t;
  return (sample.lap - 1) * state.trackMetrics.totalLength + progressAlongTrack(sample.x, sample.y);
}

function interpolateOptional(a, b, mix) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return undefined;
  return THREE.MathUtils.lerp(a, b, mix);
}

// ─── Track metrics ────────────────────────────────────────────────────────────

function buildTrackMetrics(centerline) {
  const points = centerline.map(([x, y]) => ({ x, y }));
  const cumulative = [0];
  const segmentLengths = [];

  for (let i = 0; i < points.length; i += 1) {
    const current = points[i];
    const next = points[(i + 1) % points.length];
    const length = Math.hypot(next.x - current.x, next.y - current.y);
    segmentLengths.push(length);
    cumulative.push(cumulative[i] + length);
  }

  return {
    points,
    cumulative,
    segmentLengths,
    totalLength: cumulative[cumulative.length - 1]
  };
}

function progressAlongTrack(x, y) {
  const { points, cumulative, segmentLengths } = state.trackMetrics;
  let bestDistance = 0;
  let bestDistanceSq = Infinity;

  for (let i = 0; i < points.length; i += 1) {
    const start = points[i];
    const end = points[(i + 1) % points.length];
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const segmentLengthSq = dx * dx + dy * dy;
    const projection = segmentLengthSq === 0
      ? 0
      : THREE.MathUtils.clamp(((x - start.x) * dx + (y - start.y) * dy) / segmentLengthSq, 0, 1);
    const projectedX = start.x + dx * projection;
    const projectedY = start.y + dy * projection;
    const distanceSq = (x - projectedX) ** 2 + (y - projectedY) ** 2;

    if (distanceSq < bestDistanceSq) {
      bestDistanceSq = distanceSq;
      bestDistance = cumulative[i] + segmentLengths[i] * projection;
    }
  }

  return bestDistance;
}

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
      if (pos.isStalled) return; // DNF cars are hidden
      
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
