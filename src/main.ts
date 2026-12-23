import * as THREE from 'three';
import './style.css';
import { createWorld } from './terrain';
import { createMaterial, NPRPipeline } from './npr';
import { createRider } from './rider';
import { FreerideSession } from './freeride';
import { Presentation, type CameraMode, type PhotoCameraState } from './presentation';
import { Controls } from './input';
import { HUD } from './hud';
import { GameAudio } from './audio';
import {
  applyCustomBikeTransform,
  BUILTIN_BIKES,
  clearSavedCustomBike,
  loadBikeFromFile,
  loadBuiltInBike,
  loadDefaultTuesBike,
  loadSavedCustomBike,
  readSelectedBikeStyle,
  saveDefaultBikeSettings,
  saveSelectedBikeStyle,
  updateStoredBikeSettings,
  type BuiltInBikeStyle,
  type LoadedCustomBike,
} from './bike-importer';
import type { InputState, WeatherMode } from './types';
import { nextWeatherMode, normalizeWeatherMode, WEATHER_PRESETS } from './weather';
import {
  COLORWAY_PRESETS,
  computePhysicsTuning,
  loadGarageTuning,
  saveGarageTuning,
  type BikeClassId,
  type ColorwayId,
  type GarageTuningState,
  type SuspensionPresetId,
} from './garage';
import { DailyChallengeTracker } from './challenges';
import { HighlightRecorder } from './replay';
import { AnalyticsEngine } from './analytics';
import { OwnerAuthError } from './firebase';
import {
  adoptDefaultDeviceName,
  clearGlobalLeaderboard,
  deleteLeaderboardEntry,
  ensureDefaultDeviceName,
  fetchDeviceLeaderboardRun,
  fetchGlobalLeaderboard,
  getOrCreateDeviceRunId,
  getSavedRiderName,
  hasCustomRiderName,
  mergeBestRun,
  saveGlobalLeaderboardRun,
  shouldSyncRun,
  subscribeGlobalLeaderboard,
  subscribeTopGlobalScore,
  type LeaderboardSort,
  type RunMetricsInput,
} from './leaderboard';
import { MultiplayerClient } from './multiplayer';
import { RemoteRidersManager } from './remote-riders';
import { escapeHtml } from './analytics';

const controls = new Controls(action);

let hud: HUD;
let photoState: PhotoCameraState = { yaw: 0.48, pitch: 0.22, distance: 4.6, fov: 68, rollDeg: 0 };

const analytics = new AnalyticsEngine(ownerUser => {
  if (!hud) return;
  hud.setOwnerSignedIn(Boolean(ownerUser));
  if (hud.overlay === 'analytics') {
    if (ownerUser) {
      startAnalyticsSubscription();
    } else {
      stopAnalyticsSubscription();
      hud.renderAnalytics(analytics);
    }
  } else {
    stopAnalyticsSubscription();
    hud.renderAnalytics(analytics, analytics.getCachedAggregate());
  }
});

hud = new HUD(
  action,
  file => { void handleBikeFile(file); },
  (key, active) => controls.setVirtualControl(key, active),
  trickId => controls.setVirtualTrick(trickId),
  () => controls.clearVirtual(),
  (param, val) => { photoState[param] = val; },
);
const multiplayer = new MultiplayerClient({
  onChange: snap => {
    hud?.renderLobby(snap);
  },
  onStart: ev => {
    if (!session || analytics.isMaintenanceMode()) return;
    if (photoMode) exitPhotoMode();
    if (replayMode) exitReplayMode(false);
    stopLeaderboardSubscription();
    stopAnalyticsSubscription();
    hud.setOverlay('none');
    void audio.activate();
    weatherMode = ev.weather;
    applyWeatherAtmosphere();
    lensWetness = 0;
    highlightRecorder.resetRing();
    if (ev.trailheadId === 'summit') {
      session.reset();
    } else {
      session.placeAtLandmark(ev.trailheadId);
      session.phase = 'riding';
    }
    presentation?.reset();
    lobbyCountdownMode = ev.mode;
    lobbyCountdownEndMs = performance.now() + ev.countdownMs;
    lobbyGoBannerEndMs = lobbyCountdownEndMs + 1300;
    lobbyRaceStartMs = ev.mode === 'RACE' && session.player.position.z > -1580 ? lobbyCountdownEndMs : 0;
    lobbyRaceFinished = false;
    audio.horn(true);
    hud.notify(`<small>MULTIPLAYER ${ev.mode}</small>${ev.mode === 'RACE' ? 'HOLD AT THE GATE!' : 'GROUP DROP IN'}`);
  },
  onChat: msg => {
    if (hud && hud.overlay !== 'lobby') {
      hud.notify(`<small>RADIO · ${escapeHtml(msg.name)}</small>${escapeHtml(msg.text)}`);
    }
  },
  onRaceFinish: fin => {
    if (hud && hud.overlay !== 'lobby') {
      const m = Math.floor(fin.finishSec / 60);
      const s = (fin.finishSec % 60).toFixed(1).padStart(4, '0');
      hud.notify(`<small>RACE FINISH · ${escapeHtml(fin.name)}</small>${m}:${s}`);
      audio.bank();
    }
  },
});

const deviceRunId = getOrCreateDeviceRunId();
hud.setCurrentRunId(deviceRunId);
hud.renderAnalytics(analytics);
hud.renderLobby(multiplayer.getSnapshot());
multiplayer.connect();

function enforceMaintenanceLock() {
  if (!analytics.isMaintenanceMode()) return;
  controls.keys.clear();
  controls.clearVirtual();
  if (photoMode) exitPhotoMode();
  if (replayMode) exitReplayMode(false);
  if (session?.phase === 'riding') session.togglePause();
  if (hud.overlay === 'leaderboard' || hud.overlay === 'lobby') {
    stopLeaderboardSubscription();
    hud.setOverlay('none');
  }
  if (multiplayer.getSnapshot().room) {
    void multiplayer.leaveLobby();
  }
}

const handleMaintenanceSync = () => {
  enforceMaintenanceLock();
  if (hud.overlay === 'analytics' && analytics.isSignedIn() && !analytics.getCachedAggregate()) {
    startAnalyticsSubscription();
  } else {
    hud.renderAnalytics(analytics, analytics.getCachedAggregate());
  }
};

analytics.subscribeMaintenanceStatus(handleMaintenanceSync);
void analytics.fetchMaintenanceStatus().then(handleMaintenanceSync);

subscribeTopGlobalScore(score => {
  hud.setTopGlobalScore(score);
});

const audio = new GameAudio();
let session: FreerideSession;
let presentation: Presentation;
let pipeline: NPRPipeline;
let activeCustomBike: LoadedCustomBike | null = null;
let bestSessionRun: RunMetricsInput | null = null;
let publishedSessionRun: RunMetricsInput | null = null;
let deviceRunHydrated = false;
let deviceHydrationPromise: Promise<void> | null = null;
let leaderboardSaveInFlight = false;
let queuedLeaderboardSave = false;
let leaderboardSyncPending = false;
let lastLeaderboardSaveMs = 0;
let leaderboardAutoClock = 0;
let unsubscribeLeaderboard: (() => void) | null = null;
let unsubscribeAnalytics: (() => void) | null = null;

const garageTuning: GarageTuningState = loadGarageTuning();
const dailyChallenges = new DailyChallengeTracker();
const highlightRecorder = new HighlightRecorder();

let weatherMode: WeatherMode = 'DAWN';
let enhancedEffects = true;
try {
  enhancedEffects = localStorage.getItem('sunbreak.effects') !== 'reduced';
  weatherMode = normalizeWeatherMode(localStorage.getItem('sunbreak.weather'));
} catch { /* Private browsing can deny storage. */ }

let photoMode = false;
let replayMode = false;
let replayPlaying = true;
let replayFloatIndex = 0;
let replaySpeed = 0.35;
let returnToPauseAfterSpecial = false;
let recordTickParity = 0;
let lobbyCountdownEndMs = 0;
let lobbyGoBannerEndMs = 0;
let lobbyCountdownMode: 'FREERIDE' | 'RACE' = 'FREERIDE';
let lobbyRaceStartMs = 0;
let lobbyRaceFinished = false;
let remoteRiders: RemoteRidersManager | null = null;

function hydrateDeviceBestRun(): Promise<void> {
  if (deviceRunHydrated) return Promise.resolve();
  if (deviceHydrationPromise) return deviceHydrationPromise;
  deviceHydrationPromise = fetchDeviceLeaderboardRun(deviceRunId)
    .then(existing => {
      if (existing) {
        if (!hasCustomRiderName()) {
          adoptDefaultDeviceName(existing.riderName);
        }
        const resolvedName = existing.riderName === 'RIN' && !hasCustomRiderName()
          ? getSavedRiderName()
          : existing.riderName;
        const existingRun: RunMetricsInput = {
          riderName: resolvedName,
          score: existing.score,
          bestAirM: existing.bestAirM,
          topSpeedKmh: existing.topSpeedKmh,
          distanceKm: existing.distanceKm,
          landmarks: existing.landmarks,
          totalLandmarks: existing.totalLandmarks,
          bike: existing.bike,
          weather: existing.weather,
          dailyBadgeDay: existing.dailyBadgeDay,
        };
        publishedSessionRun = mergeBestRun(existingRun, publishedSessionRun);
        bestSessionRun = mergeBestRun(existingRun, bestSessionRun);
      }
    })
    .catch(() => {
      // Offline fallback uses local cache.
    })
    .finally(() => {
      deviceRunHydrated = true;
      deviceHydrationPromise = null;
    });
  return deviceHydrationPromise;
}

void hydrateDeviceBestRun()
  .then(() => ensureDefaultDeviceName())
  .then(() => {
    const activeName = getSavedRiderName();
    hud.syncRiderNameDisplay();
    multiplayer.setProfile({ name: activeName, colorway: garageTuning.colorway, bike: activeBikeLabel() });
    if (session) {
      session.player.name = activeName;
    }
    if (bestSessionRun && !hasCustomRiderName() && bestSessionRun.riderName !== activeName) {
      bestSessionRun = { ...bestSessionRun, riderName: activeName };
      if (publishedSessionRun && shouldSyncRun(bestSessionRun, publishedSessionRun)) {
        void saveCurrentRun(true);
      }
    }
  });

let impact = 0;
let freeze = 0;
let simTime = 0;
let accumulator = 0;
let lastTime = 0;
let hudClock = 0;
let cameraMode: 'fpv' | 'chase' | 'wide' = 'fpv';
let lensWetness = 0;

let debugInput: Partial<InputState> = {};

const renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false, powerPreference: 'high-performance' });
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
renderer.info.autoReset = false;
document.querySelector('#app')!.appendChild(renderer.domElement);
renderer.domElement.addEventListener('webglcontextlost', e => {
  e.preventDefault();
  hud?.notify('<small>GRAPHICS PAUSED</small>RESTORING 3D VIEWPORT…');
});
renderer.domElement.addEventListener('webglcontextrestored', () => {
  resize();
  hud?.notify('<small>GRAPHICS RESTORED</small>BACK ON THE TRAIL');
});

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(78, innerWidth / innerHeight, .04, 10000);
let pixelRatio = Math.min(devicePixelRatio, 2), fps = 60, perfClock = 0, perfFrames = 0, slowFrames = 0;
const perf = { fps: 60, drawCalls: 0, triangles: 0, pixelRatio };

// Mouse / single-finger canvas drag free-look (1st person) & orbit (photo mode)
let activeLookPointerId: number | null = null;
let lastMouseX = 0;
let lastMouseY = 0;
renderer.domElement.addEventListener('pointerdown', e => {
  if (analytics.isMaintenanceMode()) return;
  if (hud.overlay !== 'none') return;
  if (!photoMode && session?.phase !== 'riding') return;
  if (activeLookPointerId !== null) return;
  activeLookPointerId = e.pointerId;
  lastMouseX = e.clientX;
  lastMouseY = e.clientY;
  if (presentation && !photoMode) presentation.isLooking = true;
});
window.addEventListener('pointermove', e => {
  if (e.pointerId !== activeLookPointerId) return;
  const dx = e.clientX - lastMouseX;
  const dy = e.clientY - lastMouseY;
  lastMouseX = e.clientX;
  lastMouseY = e.clientY;
  if (photoMode) {
    photoState.yaw -= dx * 0.008;
    photoState.pitch = THREE.MathUtils.clamp(photoState.pitch + dy * 0.006, -0.35, 1.15);
    return;
  }
  if (!presentation) return;
  presentation.lookYaw = THREE.MathUtils.clamp(presentation.lookYaw - dx * .0045, -1.4, 1.4);
  presentation.lookPitch = THREE.MathUtils.clamp(presentation.lookPitch - dy * .0035, -.75, .65);
});
const stopLook = (e: PointerEvent) => {
  if (e.pointerId !== activeLookPointerId) return;
  activeLookPointerId = null;
  if (presentation) presentation.isLooking = false;
};
window.addEventListener('pointerup', stopLook);
window.addEventListener('pointercancel', stopLook);

renderer.domElement.addEventListener('wheel', e => {
  if (!photoMode) return;
  e.preventDefault();
  photoState.distance = THREE.MathUtils.clamp(photoState.distance + e.deltaY * 0.008, 2.2, 13.5);
  hud.setPhotoSliders(photoState.fov, photoState.distance, photoState.rollDeg);
}, { passive: false });

function cycleCamera() {
  cameraMode = cameraMode === 'fpv' ? 'chase' : cameraMode === 'chase' ? 'wide' : 'fpv';
  hud.setCameraLabel(cameraMode);
  presentation?.reset();
}

function applyGarageColorway() {
  const c = COLORWAY_PRESETS[garageTuning.colorway];
  if (typeof playerVisual !== 'undefined') {
    playerVisual.setColorway(c.frameHex, c.jerseyHex, c.accentHex);
  }
  hud.setGarageTuning(garageTuning);
  multiplayer.setProfile({ colorway: garageTuning.colorway });
}

function applyBikeState(bike: LoadedCustomBike | null) {
  activeCustomBike = bike;
  if (typeof playerVisual !== 'undefined') {
    playerVisual.setCustomBike(bike ? bike.root : null, bike ? bike.settings.hideRider : false, bike?.rig ?? null);
    applyGarageColorway();
  }
  hud.setCustomBikeInfo(bike ? { fileName: bike.fileName, isDefault: bike.isDefault, builtInStyle: bike.builtInStyle, ...bike.settings } : null);
  multiplayer.setProfile({ bike: activeBikeLabel() });
}

function persistActiveBikeSettings(bike: LoadedCustomBike) {
  if (bike.isDefault) {
    saveDefaultBikeSettings(bike.settings, bike.builtInStyle ?? 'tues');
  } else {
    void updateStoredBikeSettings(bike.settings);
  }
}

function activeBikeLabel(): string {
  return activeCustomBike
    ? activeCustomBike.fileName.replace(/\.[^.]+$/, '').slice(0, 26).toUpperCase()
    : 'YT TUES DH';
}

function buildCurrentRunInput(): RunMetricsInput | null {
  if (!session) return null;
  const hasEffort = session.player.score > 0 || session.distance >= 40;
  if (!hasEffort) return null;
  return {
    riderName: hud.getRiderNameInput(),
    score: session.player.score,
    bestAirM: session.biggestAir.height,
    topSpeedKmh: session.topSpeedKmh,
    distanceKm: session.distance / 1000,
    landmarks: session.discovered.size,
    totalLandmarks: session.world.landmarks.length,
    bike: activeBikeLabel(),
    weather: weatherMode,
    dailyBadgeDay: dailyChallenges.getCompletedBadgeDay(),
  };
}

function captureBestSessionRun(): RunMetricsInput | null {
  const candidate = buildCurrentRunInput();
  if (candidate) {
    bestSessionRun = mergeBestRun(candidate, bestSessionRun);
  }
  return bestSessionRun;
}

function currentRunMetrics() {
  const best = captureBestSessionRun();
  if (best) {
    return {
      score: best.score,
      bestAirM: best.bestAirM,
      topSpeedKmh: best.topSpeedKmh,
      distanceKm: best.distanceKm,
    };
  }
  return {
    score: session ? session.player.score : 0,
    bestAirM: session ? session.biggestAir.height : 0,
    topSpeedKmh: session ? session.topSpeedKmh : 0,
    distanceKm: session ? session.distance / 1000 : 0,
  };
}

function stopLeaderboardSubscription() {
  if (unsubscribeLeaderboard) {
    unsubscribeLeaderboard();
    unsubscribeLeaderboard = null;
  }
}

function startLeaderboardSubscription() {
  stopLeaderboardSubscription();
  hud.setLeaderboardLoading(true);
  hud.setLeaderboardSyncStatus('SYNCING LIVE GLOBAL BOARD…');
  hud.renderLeaderboard(currentRunMetrics());
  unsubscribeLeaderboard = subscribeGlobalLeaderboard(
    hud.getLeaderboardSort(),
    entries => {
      hud.setLeaderboardLoading(false);
      hud.setLeaderboardEntries(entries);
      hud.setLeaderboardSyncStatus(
        leaderboardSyncPending
          ? 'LOCAL BEST QUEUED — RETRYING CLOUD SYNC…'
          : 'LIVE CROSS-DEVICE BOARD · 1 ENTRY PER DEVICE, AUTO-UPDATED WHEN YOU BEAT YOUR BEST.',
      );
      hud.renderLeaderboard(currentRunMetrics());
    },
    () => {
      hud.setLeaderboardLoading(false);
      hud.setLeaderboardSyncStatus('OFFLINE CACHE SHOWN — TAP REFRESH TO RETRY CLOUD SYNC.');
      hud.renderLeaderboard(currentRunMetrics());
    },
  );
}

async function refreshLeaderboard() {
  hud.setLeaderboardLoading(true);
  hud.renderLeaderboard(currentRunMetrics());
  try {
    const entries = await fetchGlobalLeaderboard(hud.getLeaderboardSort());
    hud.setLeaderboardEntries(entries);
    hud.setLeaderboardSyncStatus('LIVE CROSS-DEVICE BOARD · 1 ENTRY PER DEVICE, AUTO-UPDATED WHEN YOU BEAT YOUR BEST.');
  } catch {
    hud.setLeaderboardSyncStatus('OFFLINE CACHE SHOWN — TAP REFRESH TO RETRY CLOUD SYNC.');
  } finally {
    hud.setLeaderboardLoading(false);
    hud.renderLeaderboard(currentRunMetrics());
  }
}

function stopAnalyticsSubscription() {
  if (unsubscribeAnalytics) {
    unsubscribeAnalytics();
    unsubscribeAnalytics = null;
  }
  hud?.setAnalyticsLive(false);
}

function startAnalyticsSubscription() {
  stopAnalyticsSubscription();
  if (!analytics.isSignedIn()) {
    hud.renderAnalytics(analytics);
    return;
  }
  hud.setAnalyticsLoading(true);
  hud.setAnalyticsAuthError('');
  hud.renderAnalytics(analytics, analytics.getCachedAggregate());
  unsubscribeAnalytics = analytics.subscribeGlobalAnalytics(
    hud.getAnalyticsSampleLimit(),
    agg => {
      hud.setAnalyticsLoading(false);
      hud.setAnalyticsLive(true);
      hud.renderAnalytics(analytics, agg);
    },
    err => {
      hud.setAnalyticsLoading(false);
      hud.setAnalyticsLive(false);
      hud.setAnalyticsAuthError(err instanceof Error ? err.message : 'Unable to stream analytics.');
      hud.renderAnalytics(analytics, analytics.getCachedAggregate());
    },
  );
}

async function refreshGlobalAnalytics() {
  if (!analytics.isSignedIn()) {
    hud.renderAnalytics(analytics);
    return;
  }
  hud.setAnalyticsLoading(true);
  hud.setAnalyticsAuthError('');
  hud.renderAnalytics(analytics, analytics.getCachedAggregate());
  try {
    const agg = await analytics.fetchGlobalAnalytics(hud.getAnalyticsSampleLimit());
    hud.setAnalyticsLoading(false);
    hud.renderAnalytics(analytics, agg);
  } catch (err) {
    hud.setAnalyticsLoading(false);
    hud.setAnalyticsAuthError(err instanceof Error ? err.message : 'Unable to load analytics.');
    hud.renderAnalytics(analytics, analytics.getCachedAggregate());
  }
}

async function saveCurrentRun(silentIfEmpty = false) {
  if (!session) return;
  if (!deviceRunHydrated) {
    await hydrateDeviceBestRun();
  }
  const best = captureBestSessionRun();
  if (!best) {
    if (!silentIfEmpty) hud.notify('<small>LEADERBOARD</small>DROP IN & RIDE TO RECORD A RUN');
    return;
  }
  const latestBest: RunMetricsInput = {
    ...best,
    riderName: hud.getRiderNameInput(),
    dailyBadgeDay: dailyChallenges.getCompletedBadgeDay() || best.dailyBadgeDay || '',
  };
  bestSessionRun = latestBest;

  if (!leaderboardSyncPending && !shouldSyncRun(latestBest, publishedSessionRun)) {
    if (!silentIfEmpty) {
      hud.notify(`<small>LEADERBOARD</small>DEVICE BEST ALREADY SAVED (${latestBest.score} PTS)`);
    }
    return;
  }
  if (leaderboardSaveInFlight) {
    queuedLeaderboardSave = true;
    return;
  }

  const updateExisting = publishedSessionRun !== null;
  const prevPublished = publishedSessionRun;
  publishedSessionRun = latestBest;
  leaderboardSaveInFlight = true;
  lastLeaderboardSaveMs = performance.now();

  try {
    const res = await saveGlobalLeaderboardRun(latestBest, {
      runId: deviceRunId,
      updateExisting,
    });
    const syncedRun: RunMetricsInput = {
      riderName: res.entry.riderName,
      score: res.entry.score,
      bestAirM: res.entry.bestAirM,
      topSpeedKmh: res.entry.topSpeedKmh,
      distanceKm: res.entry.distanceKm,
      landmarks: res.entry.landmarks,
      totalLandmarks: res.entry.totalLandmarks,
      bike: res.entry.bike,
      weather: res.entry.weather,
      dailyBadgeDay: res.entry.dailyBadgeDay,
    };
    publishedSessionRun = syncedRun;
    bestSessionRun = mergeBestRun(syncedRun, bestSessionRun);
    leaderboardSyncPending = false;
    analytics.recordLeaderboardSave(res.entry.riderName, res.entry.score);
    if (hud.overlay === 'leaderboard') {
      hud.setLeaderboardSyncStatus('LIVE CROSS-DEVICE BOARD · 1 ENTRY PER DEVICE, AUTO-UPDATED WHEN YOU BEAT YOUR BEST.');
      hud.renderLeaderboard(currentRunMetrics());
    }
    if (!silentIfEmpty) {
      hud.notify(res.isNewBest
        ? `<small>NEW GLOBAL #1 · ${res.entry.riderName}</small>${res.entry.score} STYLE PTS`
        : `<small>DEVICE BEST SAVED · RANK #${res.rank}</small>${res.entry.score} STYLE PTS`);
    }
  } catch (err) {
    console.warn('Leaderboard sync deferred:', err);
    publishedSessionRun = prevPublished;
    leaderboardSyncPending = true;
    if (hud.overlay === 'leaderboard') {
      hud.setLeaderboardSyncStatus('SYNC PENDING — WILL RETRY AUTOMATICALLY WHEN ONLINE.');
    }
    if (!silentIfEmpty) hud.notify('<small>LEADERBOARD</small>SAVED LOCALLY (SYNC PENDING)');
  } finally {
    leaderboardSaveInFlight = false;
    if (queuedLeaderboardSave) {
      queuedLeaderboardSave = false;
      void saveCurrentRun(true);
    }
  }
}

window.addEventListener('online', () => {
  if (leaderboardSyncPending || (bestSessionRun && shouldSyncRun(bestSessionRun, publishedSessionRun))) {
    void saveCurrentRun(true);
  }
});

window.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    controls.clearVirtual();
    activeLookPointerId = null;
    if (presentation) presentation.isLooking = false;
    captureBestSessionRun();
    if (bestSessionRun && (leaderboardSyncPending || shouldSyncRun(bestSessionRun, publishedSessionRun))) {
      void saveCurrentRun(true);
    }
  } else if (document.visibilityState === 'visible') {
    if (hud.overlay === 'leaderboard') {
      void refreshLeaderboard();
    }
  }
});

window.addEventListener('pagehide', () => {
  captureBestSessionRun();
  if (bestSessionRun && (leaderboardSyncPending || shouldSyncRun(bestSessionRun, publishedSessionRun))) {
    void saveCurrentRun(true);
  }
  if (multiplayer.getSnapshot().room) {
    void multiplayer.leaveLobby();
  }
});

async function handleBikeFile(file: File) {
  try {
    hud.notify(`<small>LOADING 3D MODEL</small>${file.name.toUpperCase()}`);
    const loaded = await loadBikeFromFile(file);
    applyBikeState(loaded);
    analytics.recordBikeEquipped(loaded.fileName.replace(/\.[^.]+$/, ''));
    hud.notify(`<small>CUSTOM BIKE EQUIPPED · PRESS E FOR CHASE VIEW</small>${loaded.fileName.toUpperCase()}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to parse 3D model.';
    hud.notify(`<small>IMPORT FAILED</small>${msg.toUpperCase()}`);
  }
}

let dragDepth = 0;
window.addEventListener('dragenter', e => {
  if (analytics.isMaintenanceMode()) return;
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
  dragDepth++;
  hud.setDropActive(true);
});
window.addEventListener('dragover', e => {
  if (analytics.isMaintenanceMode()) return;
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
});
window.addEventListener('dragleave', e => {
  if (!e.dataTransfer?.types?.includes('Files')) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) hud.setDropActive(false);
});
window.addEventListener('drop', e => {
  e.preventDefault();
  dragDepth = 0;
  hud.setDropActive(false);
  if (analytics.isMaintenanceMode()) return;
  const file = e.dataTransfer?.files?.[0];
  if (file) void handleBikeFile(file);
});

function enterPhotoMode() {
  if (!session || session.phase === 'title') return;
  if (replayMode) exitReplayMode(false);
  returnToPauseAfterSpecial = session.phase === 'paused';
  photoMode = true;
  photoState = { yaw: 0.48, pitch: 0.2, distance: 4.6, fov: 68, rollDeg: 0 };
  hud.setPhotoUiHidden(false);
  hud.setPhotoSliders(photoState.fov, photoState.distance, photoState.rollDeg);
  hud.notify('<small>PHOTO MODE</small>DRAG TO ORBIT · SCROLL TO ZOOM');
}

function exitPhotoMode() {
  if (!photoMode) return;
  photoMode = false;
  activeLookPointerId = null;
  hud.setPhotoUiHidden(false);
  session.phase = returnToPauseAfterSpecial ? 'paused' : 'riding';
  presentation.reset();
}

function enterReplayMode() {
  if (!session || session.phase === 'title') return;
  if (!highlightRecorder.hasClip()) {
    hud.notify('<small>HIGHLIGHT REPLAY</small>LAND A BIG TRICK OR AIR FIRST');
    return;
  }
  if (photoMode) exitPhotoMode();
  returnToPauseAfterSpecial = session.phase === 'paused';
  replayMode = true;
  replayPlaying = true;
  replayFloatIndex = 0;
  replaySpeed = 0.35;
}

function exitReplayMode(restorePhase = true) {
  if (!replayMode) return;
  replayMode = false;
  if (restorePhase) {
    session.phase = returnToPauseAfterSpecial ? 'paused' : 'riding';
    presentation.reset();
  }
}

function applyWeatherAtmosphere() {
  const preset = WEATHER_PRESETS[weatherMode];
  if (pipeline) pipeline.effects.weather = weatherMode;
  if (presentation) presentation.setAtmosphere(preset.sunGlowColor, preset.sunShaftAlpha);
  hud.setEffects(enhancedEffects, weatherMode);
}

const MAINTENANCE_ALLOWED_ACTIONS = new Set([
  'mute',
  'blur',
  'open-analytics',
  'close-overlay',
  'escape-input',
  'copy-auth-domain',
  'analytics-google-signin',
  'analytics-toggle-maintenance',
  'analytics-save-maint-msg',
  'analytics-refresh',
  'analytics-load-more',
  'analytics-event-filter',
  'analytics-signout',
  'analytics-export',
  'analytics-reset',
]);

function action(a: string, payload?: string) {
  if (analytics.isMaintenanceMode() && !MAINTENANCE_ALLOWED_ACTIONS.has(a)) return;
  if (a === 'mute') { hud.setMuted(audio.mute()); return; }
  if (a === 'effects') {
    enhancedEffects = !enhancedEffects;
    try { localStorage.setItem('sunbreak.effects', enhancedEffects ? 'full' : 'reduced'); } catch {}
    hud.setEffects(enhancedEffects, weatherMode);
    return;
  }
  if (a === 'weather') {
    weatherMode = nextWeatherMode(weatherMode);
    try { localStorage.setItem('sunbreak.weather', weatherMode); } catch {}
    applyWeatherAtmosphere();
    hud.notify(`<small>MOUNTAIN WEATHER</small>${weatherMode}`);
    return;
  }
  if (a === 'camera') {
    if (!photoMode && !replayMode) cycleCamera();
    return;
  }
  if (a === 'photo-mode') {
    if (hud.overlay !== 'none') return;
    if (photoMode) exitPhotoMode();
    else enterPhotoMode();
    return;
  }
  if (a === 'photo-exit') {
    exitPhotoMode();
    return;
  }
  if (a === 'photo-toggle-ui') {
    hud.setPhotoUiHidden(!hud.isPhotoUiHidden());
    return;
  }
  if (a === 'photo-capture') {
    if (!photoMode) return;
    render(0, true);
    try {
      const dataUrl = renderer.domElement.toDataURL('image/png');
      const link = document.createElement('a');
      link.href = dataUrl;
      link.download = `freeride-${Date.now()}.png`;
      document.body.append(link);
      link.click();
      link.remove();
      hud.notify('<small>PHOTO CAPTURED</small>PNG DOWNLOADED');
    } catch {
      hud.notify('<small>PHOTO EXPORT</small>UNABLE TO SAVE PNG');
    }
    return;
  }
  if (a === 'watch-replay') {
    if (hud.overlay !== 'none') return;
    if (replayMode) exitReplayMode();
    else enterReplayMode();
    return;
  }
  if (a === 'replay-exit') {
    exitReplayMode();
    return;
  }
  if (a === 'replay-toggle-play') {
    replayPlaying = !replayPlaying;
    return;
  }
  if (a === 'replay-restart') {
    replayFloatIndex = 0;
    replayPlaying = true;
    return;
  }
  if (a === 'replay-speed' && payload) {
    const sp = Number(payload);
    if (Number.isFinite(sp) && sp > 0) replaySpeed = sp;
    return;
  }
  if (a === 'set-bike-class' && payload) {
    if (payload === 'DH' || payload === 'ENDURO' || payload === 'SLOPESTYLE') {
      garageTuning.bikeClass = payload as BikeClassId;
      saveGarageTuning(garageTuning);
      hud.setGarageTuning(garageTuning);
      hud.notify(`<small>BIKE CLASS</small>${payload}`);
    }
    return;
  }
  if (a === 'set-suspension' && payload) {
    if (payload === 'PLUSH' || payload === 'BALANCED' || payload === 'FIRM') {
      garageTuning.suspension = payload as SuspensionPresetId;
      saveGarageTuning(garageTuning);
      hud.setGarageTuning(garageTuning);
      hud.notify(`<small>SUSPENSION TUNE</small>${payload}`);
    }
    return;
  }
  if (a === 'set-colorway' && payload) {
    if (payload in COLORWAY_PRESETS) {
      garageTuning.colorway = payload as ColorwayId;
      saveGarageTuning(garageTuning);
      applyGarageColorway();
      hud.notify(`<small>GARAGE COLORWAY</small>${COLORWAY_PRESETS[garageTuning.colorway].label}`);
    }
    return;
  }
  if (a === 'set-marker') {
    if (hud.overlay !== 'none' || !session || session.phase === 'title') return;
    const m = session.setMarker();
    hud.notify(`<small>DROP MARKER SAVED · PRESS B TO WARP</small>${m.label}`);
    audio.bank();
    return;
  }
  if (a === 'warp-marker') {
    if (hud.overlay !== 'none' || !session || session.phase === 'title') return;
    if (photoMode) exitPhotoMode();
    if (replayMode) exitReplayMode(false);
    if (session.warpToMarker()) {
      lensWetness = 0;
      presentation.reset();
      hud.notify('<small>SESSION MARKER</small>DROPPING IN');
    } else {
      hud.notify('<small>NO MARKER SET</small>PRESS G TO DROP A FLAG');
    }
    return;
  }
  if (a === 'open-lobby') {
    stopLeaderboardSubscription();
    stopAnalyticsSubscription();
    if (photoMode) exitPhotoMode();
    if (replayMode) exitReplayMode(false);
    if (session?.phase === 'riding') session.togglePause();
    hud.setOverlay('lobby');
    hud.renderLobby(multiplayer.getSnapshot());
    void multiplayer.refreshLobbies();
    return;
  }
  if (a === 'lobby-refresh') {
    void multiplayer.refreshLobbies();
    return;
  }
  if (a === 'lobby-toggle-server') {
    hud.toggleLobbyServerPanel();
    return;
  }
  if (a === 'lobby-apply-server') {
    multiplayer.setServerUrl(hud.getLobbyServerUrlInput());
    return;
  }
  if (a === 'lobby-clear-server') {
    multiplayer.setServerUrl('');
    return;
  }
  if (a === 'lobby-create-mode' && (payload === 'FREERIDE' || payload === 'RACE')) {
    hud.setCreateLobbyMode(payload);
    return;
  }
  if (a === 'lobby-create-vis' && payload) {
    hud.setCreateLobbyPublic(payload === 'public');
    return;
  }
  if (a === 'lobby-create-max' && payload) {
    const n = Number(payload);
    if (Number.isFinite(n)) hud.setCreateLobbyMaxPlayers(n);
    return;
  }
  if (a === 'lobby-create') {
    void multiplayer.createLobby(hud.getCreateLobbyOptions(weatherMode));
    return;
  }
  if (a === 'lobby-join-code') {
    void multiplayer.joinLobby(hud.getJoinCodeInput());
    return;
  }
  if (a === 'lobby-join-id' && payload) {
    void multiplayer.joinLobby(payload);
    return;
  }
  if (a === 'lobby-leave') {
    lobbyCountdownEndMs = 0;
    lobbyGoBannerEndMs = 0;
    lobbyCountdownMode = 'FREERIDE';
    lobbyRaceStartMs = 0;
    lobbyRaceFinished = false;
    void multiplayer.leaveLobby();
    remoteRiders?.clear();
    return;
  }
  if (a === 'lobby-toggle-ready') {
    multiplayer.toggleReady();
    return;
  }
  if (a === 'lobby-room-config') {
    multiplayer.updateConfig(hud.getRoomConfigInputs());
    return;
  }
  if (a === 'lobby-start') {
    multiplayer.startSession();
    return;
  }
  if (a === 'lobby-copy-code' && payload) {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(payload).then(() => {
        hud.notify(`<small>ROOM CODE COPIED</small>${payload}`);
      }).catch(() => {
        hud.notify(`<small>SHARE CODE</small>${payload}`);
      });
    } else {
      hud.notify(`<small>SHARE CODE</small>${payload}`);
    }
    return;
  }
  if (a === 'lobby-quick-chat' && payload) {
    multiplayer.sendChat(payload);
    return;
  }
  if (a === 'lobby-send-chat') {
    const text = hud.consumeLobbyChatInput();
    if (text) multiplayer.sendChat(text);
    return;
  }
  if (a === 'open-leaderboard') {
    stopAnalyticsSubscription();
    if (photoMode) exitPhotoMode();
    if (replayMode) exitReplayMode(false);
    if (session?.phase === 'riding') session.togglePause();
    hud.setOverlay('leaderboard');
    startLeaderboardSubscription();
    void saveCurrentRun(true);
    return;
  }
  if (a === 'refresh-leaderboard') {
    void saveCurrentRun(true).then(() => refreshLeaderboard());
    return;
  }
  if (a === 'open-analytics') {
    stopLeaderboardSubscription();
    if (photoMode) exitPhotoMode();
    if (replayMode) exitReplayMode(false);
    if (session?.phase === 'riding') session.togglePause();
    hud.setOverlay('analytics');
    hud.renderAnalytics(analytics, analytics.getCachedAggregate());
    void analytics.fetchMaintenanceStatus().then(() => {
      enforceMaintenanceLock();
      if (hud.overlay !== 'analytics') return;
      if (analytics.isSignedIn()) {
        startAnalyticsSubscription();
      } else {
        hud.renderAnalytics(analytics, analytics.getCachedAggregate());
      }
    });
    return;
  }
  if (a === 'close-overlay' || a === 'escape-input') {
    stopLeaderboardSubscription();
    stopAnalyticsSubscription();
    hud.setOverlay('none');
    return;
  }
  if (a === 'lb-sort' && payload) {
    hud.setLeaderboardSort(payload as LeaderboardSort);
    if (hud.overlay === 'leaderboard') {
      startLeaderboardSubscription();
    } else {
      void refreshLeaderboard();
    }
    return;
  }
  if (a === 'lb-filter' && payload) {
    if (payload === 'ALL' || payload === 'TODAY' || payload === 'DESKTOP' || payload === 'MOBILE' || payload === 'TABLET') {
      hud.setLeaderboardFilter(payload);
      hud.renderLeaderboard(currentRunMetrics());
    }
    return;
  }
  if (a === 'analytics-event-filter' && payload) {
    hud.setAnalyticsEventFilter(payload as Parameters<typeof hud.setAnalyticsEventFilter>[0]);
    hud.renderAnalytics(analytics, analytics.getCachedAggregate());
    return;
  }
  if (a === 'rider-name-changed') {
    const updatedName = hud.commitRiderNameInput();
    if (session) session.player.name = updatedName;
    multiplayer.setProfile({ name: updatedName });
    if (bestSessionRun) {
      bestSessionRun = { ...bestSessionRun, riderName: updatedName };
      void saveCurrentRun(true);
    }
    return;
  }
  if (a === 'save-run') {
    const updatedName = hud.commitRiderNameInput();
    if (session) session.player.name = updatedName;
    void saveCurrentRun(false);
    return;
  }
  if (a === 'delete-leaderboard-entry' && payload) {
    void deleteLeaderboardEntry(payload)
      .then(() => {
        if (payload === deviceRunId) {
          bestSessionRun = null;
          publishedSessionRun = null;
          deviceRunHydrated = true;
        }
        hud.notify('<small>LEADERBOARD</small>ENTRY REMOVED');
        if (!unsubscribeLeaderboard && hud.overlay === 'leaderboard') {
          void refreshLeaderboard();
        }
      })
      .catch(() => {
        hud.notify('<small>LEADERBOARD</small>OWNER SIGN-IN REQUIRED TO DELETE');
      });
    return;
  }
  if (a === 'clear-leaderboard') {
    if (hud.armClearLeaderboard()) {
      void clearGlobalLeaderboard()
        .then(async () => {
          bestSessionRun = null;
          publishedSessionRun = null;
          deviceRunHydrated = true;
          await ensureDefaultDeviceName();
          hud.syncRiderNameDisplay();
          if (session) session.player.name = getSavedRiderName();
          hud.setLeaderboardEntries([]);
          hud.setTopGlobalScore(0);
          hud.renderLeaderboard(currentRunMetrics());
          hud.notify('<small>LEADERBOARD</small>GLOBAL SCORES CLEARED');
        })
        .catch(() => {
          hud.notify('<small>LEADERBOARD</small>OWNER SIGN-IN REQUIRED TO CLEAR');
        });
    }
    return;
  }
  if (a === 'copy-auth-domain') {
    const domain = payload || window.location.hostname;
    if (domain && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(domain).then(() => {
        hud.notify(`<small>COPIED DOMAIN</small>${domain.toUpperCase()}`);
      }).catch(() => {
        hud.notify(`<small>ADD THIS DOMAIN</small>${domain.toUpperCase()}`);
      });
    } else if (domain) {
      hud.notify(`<small>ADD THIS DOMAIN</small>${domain.toUpperCase()}`);
    }
    return;
  }
  if (a === 'analytics-google-signin') {
    if (hud.isAnalyticsSigningIn?.()) return;
    hud.setAnalyticsAuthError('');
    hud.setAnalyticsSigningIn(true);
    hud.renderAnalytics(analytics, analytics.getCachedAggregate());
    void analytics.signInOwner()
      .then(() => {
        hud.setAnalyticsSigningIn(false);
        hud.setOwnerSignedIn(true);
        hud.notify('<small>ANALYTICS ENGINE</small>OWNER VERIFIED');
        startAnalyticsSubscription();
      })
      .catch(err => {
        hud.setAnalyticsSigningIn(false);
        const msg = err instanceof Error ? err.message : 'Google Sign-In failed.';
        const code = err instanceof OwnerAuthError ? err.code : '';
        hud.setAnalyticsAuthError(msg, code);
        hud.renderAnalytics(analytics, analytics.getCachedAggregate());
      });
    return;
  }
  if (a === 'analytics-toggle-maintenance') {
    const nextEnabled = !analytics.isMaintenanceMode();
    const customMsg = hud.getMaintenanceMessageInput(analytics.getMaintenanceMessage());
    hud.setAnalyticsAuthError('');
    void analytics.setMaintenanceMode(nextEnabled, customMsg)
      .then(() => {
        enforceMaintenanceLock();
        hud.renderAnalytics(analytics, analytics.getCachedAggregate());
        hud.notify(nextEnabled
          ? '<small>MAINTENANCE MODE ON</small>GAMEPLAY PAUSED FOR ALL PLAYERS'
          : '<small>MAINTENANCE MODE OFF</small>TRAILS REOPENED');
        if (!nextEnabled && analytics.isSignedIn() && hud.overlay === 'analytics') {
          startAnalyticsSubscription();
        }
      })
      .catch(err => {
        const msg = err instanceof Error ? err.message : 'Unable to update maintenance mode.';
        hud.setAnalyticsAuthError(msg);
        hud.renderAnalytics(analytics, analytics.getCachedAggregate());
      });
    return;
  }
  if (a === 'analytics-save-maint-msg') {
    const customMsg = hud.getMaintenanceMessageInput(analytics.getMaintenanceMessage());
    hud.setAnalyticsAuthError('');
    void analytics.setMaintenanceMode(analytics.isMaintenanceMode(), customMsg)
      .then(() => {
        hud.renderAnalytics(analytics, analytics.getCachedAggregate());
        hud.notify('<small>MAINTENANCE MESSAGE</small>UPDATED GLOBALLY');
      })
      .catch(err => {
        const msg = err instanceof Error ? err.message : 'Unable to save maintenance message.';
        hud.setAnalyticsAuthError(msg);
        hud.renderAnalytics(analytics, analytics.getCachedAggregate());
      });
    return;
  }
  if (a === 'analytics-load-more') {
    hud.setAnalyticsSampleLimit(500);
    if (hud.overlay === 'analytics' && analytics.isSignedIn()) {
      startAnalyticsSubscription();
    } else {
      void refreshGlobalAnalytics();
    }
    return;
  }
  if (a === 'analytics-refresh') {
    void refreshGlobalAnalytics();
    return;
  }
  if (a === 'analytics-signout') {
    stopAnalyticsSubscription();
    void analytics.signOut().then(() => {
      hud.setOwnerSignedIn(false);
      hud.renderAnalytics(analytics);
      hud.notify('<small>ANALYTICS ENGINE</small>SIGNED OUT');
    });
    return;
  }
  if (a === 'analytics-export') {
    const blob = new Blob([analytics.exportJson()], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `freeride-analytics-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    hud.notify('<small>ANALYTICS ENGINE</small>JSON REPORT EXPORTED');
    return;
  }
  if (a === 'analytics-reset') {
    if (hud.armClearAnalytics()) {
      void analytics.resetGlobalTelemetry()
        .then(() => {
          hud.renderAnalytics(analytics, analytics.getCachedAggregate());
          hud.notify('<small>ANALYTICS ENGINE</small>CLOUD TELEMETRY RESET');
        })
        .catch(() => {
          hud.notify('<small>ANALYTICS ENGINE</small>UNABLE TO RESET TELEMETRY');
        });
    }
    return;
  }
  if (a === 'import-bike') {
    hud.openBikePicker();
    return;
  }
  if (a === 'set-bike-style' && (payload === 'tues' || payload === 'surron')) {
    const style = payload as BuiltInBikeStyle;
    saveSelectedBikeStyle(style);
    void clearSavedCustomBike();
    hud.notify(`<small>GARAGE</small>LOADING ${BUILTIN_BIKES[style].label}...`);
    void loadBuiltInBike(style)
      .then(bike => {
        applyBikeState(bike);
        hud.notify(`<small>GARAGE EQUIPPED</small>${BUILTIN_BIKES[style].label}`);
      })
      .catch(() => {
        hud.notify(`<small>GARAGE ERROR</small>COULD NOT LOAD ${BUILTIN_BIKES[style].label}`);
      });
    return;
  }
  if (a === 'flip-bike' && activeCustomBike) {
    activeCustomBike.settings.flipped = !activeCustomBike.settings.flipped;
    applyCustomBikeTransform(activeCustomBike.root, activeCustomBike.settings);
    persistActiveBikeSettings(activeCustomBike);
    hud.setCustomBikeInfo({ fileName: activeCustomBike.fileName, isDefault: activeCustomBike.isDefault, builtInStyle: activeCustomBike.builtInStyle, ...activeCustomBike.settings });
    hud.notify('<small>GARAGE UPDATED</small>BIKE FLIPPED 180°');
    return;
  }
  if ((a === 'scale-bike-down' || a === 'scale-bike-up') && activeCustomBike) {
    const delta = a === 'scale-bike-up' ? 0.1 : -0.1;
    activeCustomBike.settings.scale = THREE.MathUtils.clamp(
      Math.round((activeCustomBike.settings.scale + delta) * 10) / 10,
      0.5,
      1.8,
    );
    applyCustomBikeTransform(activeCustomBike.root, activeCustomBike.settings);
    persistActiveBikeSettings(activeCustomBike);
    hud.setCustomBikeInfo({ fileName: activeCustomBike.fileName, isDefault: activeCustomBike.isDefault, builtInStyle: activeCustomBike.builtInStyle, ...activeCustomBike.settings });
    return;
  }
  if (a === 'toggle-rider' && activeCustomBike) {
    activeCustomBike.settings.hideRider = !activeCustomBike.settings.hideRider;
    applyBikeState(activeCustomBike);
    persistActiveBikeSettings(activeCustomBike);
    return;
  }
  if (a === 'reset-bike') {
    const style = readSelectedBikeStyle();
    void clearSavedCustomBike();
    saveDefaultBikeSettings({ flipped: false, scale: 1, hideRider: false }, style);
    void loadBuiltInBike(style)
      .then(bike => {
        applyBikeState(bike);
        hud.notify(`<small>GARAGE RESET</small>${BUILTIN_BIKES[style].label} EQUIPPED`);
      })
      .catch(() => {
        applyBikeState(null);
        hud.notify('<small>GARAGE RESET</small>KOMOREBI DH EQUIPPED');
      });
    return;
  }
  if (!session) return;
  if (a === 'start') {
    if (hud.overlay !== 'none' || photoMode || replayMode) return;
    const wasTitle = session.phase === 'title';
    void audio.activate();
    lensWetness = 0;
    session.start();
    presentation.reset();
    if (wasTitle) analytics.recordDropIn(activeBikeLabel(), 'SUMMIT PEAK', weatherMode, cameraMode);
    audio.horn(true);
    hud.notify('<small>OPEN MOUNTAIN FREERIDE</small>THE PEAK IS YOURS');
  }
  if (a === 'restart') {
    if (hud.overlay !== 'none' || photoMode || replayMode) return;
    captureBestSessionRun();
    void saveCurrentRun(true);
    lobbyCountdownEndMs = 0;
    lobbyGoBannerEndMs = 0;
    lobbyRaceStartMs = 0;
    lobbyRaceFinished = false;
    void audio.activate();
    lensWetness = 0;
    highlightRecorder.resetRing();
    session.reset();
    presentation.reset();
    analytics.recordDropIn(activeBikeLabel(), 'SUMMIT PEAK', weatherMode, cameraMode);
    hud.notify('<small>SUMMIT PEAK</small>DROP IN');
  }
  if (a === 'teleport' && payload) {
    if (hud.overlay !== 'none' || photoMode || replayMode) return;
    captureBestSessionRun();
    void saveCurrentRun(true);
    lobbyCountdownEndMs = 0;
    lobbyGoBannerEndMs = 0;
    lobbyRaceStartMs = 0;
    lobbyRaceFinished = false;
    void audio.activate();
    lensWetness = 0;
    highlightRecorder.resetRing();
    session.placeAtLandmark(payload);
    session.phase = 'riding';
    presentation.reset();
    const lm = session.world.landmarks.find(l => l.id === payload);
    analytics.recordDropIn(activeBikeLabel(), lm?.name ?? payload.toUpperCase(), weatherMode, cameraMode);
    if (lm) hud.notify(`<small>${lm.subtitle}</small>${lm.name}`);
  }
  if (a === 'pause') {
    if (photoMode) {
      exitPhotoMode();
      return;
    }
    if (replayMode) {
      exitReplayMode();
      return;
    }
    if (hud.overlay !== 'none') {
      stopLeaderboardSubscription();
      hud.setOverlay('none');
      return;
    }
    analytics.flushRideSummary();
    if (session.phase === 'riding') {
      captureBestSessionRun();
      void saveCurrentRun(true);
    }
    session.togglePause();
  }
  if (a === 'blur' && session.phase === 'riding' && !photoMode && !replayMode) {
    analytics.flushRideSummary();
    captureBestSessionRun();
    void saveCurrentRun(true);
    session.togglePause();
  }
}

function resize() {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(pixelRatio);
  renderer.setSize(innerWidth, innerHeight);
  pipeline?.resize(innerWidth, innerHeight, pixelRatio);
  perf.pixelRatio = pixelRatio;
}
window.addEventListener('resize', resize);
resize();

await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

const world = createWorld(createMaterial);
scene.add(world.group);
session = new FreerideSession(world);
remoteRiders = new RemoteRidersManager(scene, world, createMaterial);
hud.initWorldMap(world);
hud.setCameraLabel(cameraMode);

const playerVisual = createRider(createMaterial, session.player.color);
scene.add(playerVisual.group);
applyGarageColorway();
hud.setDailyChallengeStatus(dailyChallenges.getStatus());

// 3D Session Marker Flag Mesh
const markerGroup = new THREE.Group();
markerGroup.name = 'Session drop marker';
const markerPoleMat = createMaterial(0xf5f0d8, 'metal');
const markerFlagMat = createMaterial(0x3be8b0, 'cloth');
const markerPole = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.05, 2.6, 8), markerPoleMat);
markerPole.position.y = 1.3;
const markerFlag = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.44, 0.04), markerFlagMat);
markerFlag.position.set(0.47, 2.34, 0);
const markerRingGeo = new THREE.RingGeometry(0.9, 1.18, 24);
markerRingGeo.rotateX(-Math.PI / 2);
const markerRing = new THREE.Mesh(markerRingGeo, markerFlagMat);
markerRing.position.y = 0.08;
markerGroup.add(markerPole, markerFlag, markerRing);
markerGroup.visible = false;
scene.add(markerGroup);

let initialBikeResolved = false;
async function loadInitialBike() {
  const preferredStyle = readSelectedBikeStyle();
  try {
    const saved = await loadSavedCustomBike();
    const bike = saved ?? await loadBuiltInBike(preferredStyle);
    applyBikeState(bike);
    initialBikeResolved = true;
  } catch {
    setTimeout(() => {
      if (activeCustomBike || initialBikeResolved) return;
      void loadBuiltInBike(preferredStyle)
        .catch(() => loadDefaultTuesBike())
        .then(bike => {
          if (!activeCustomBike) {
            applyBikeState(bike);
            initialBikeResolved = true;
          }
        })
        .catch(() => {
          // Procedural DH bike remains mounted if default model is unavailable.
        });
    }, 2500);
  }
}

const initialBikePromise = loadInitialBike();
await Promise.race([
  initialBikePromise,
  new Promise<void>(resolve => setTimeout(resolve, 3500)),
]);

const shadowGeo = new THREE.CircleGeometry(1, 20);
shadowGeo.rotateX(-Math.PI / 2);
const shadowMesh = new THREE.Mesh(shadowGeo, createMaterial(0x53654b, 'shadow'));
scene.add(shadowMesh);

presentation = new Presentation(scene, camera, world, createMaterial);
pipeline = new NPRPipeline(renderer, scene, camera);
resize();
applyWeatherAtmosphere();

function tick(dt: number) {
  const nowMs = performance.now();
  const raceLocked = lobbyCountdownMode === 'RACE' && nowMs < lobbyCountdownEndMs;
  const input: InputState = raceLocked
    ? { steer: 0, pedal: false, brake: true, crouch: false, hop: false, boost: false, manual: false, trick: 0 }
    : { ...controls.read(), ...debugInput };
  const prevDist = session.distance;
  const prevScore = session.player.score;
  const physicsTuning = computePhysicsTuning(garageTuning, weatherMode);
  const {
    events,
    discoveredLandmark,
    discoveredEasterEgg,
    parkCallouts,
    comboBroken,
    comboBanked,
    summitMilestone,
    newTrickMastered,
  } = session.update(input, dt, physicsTuning);
  world.interact?.(session.player.position.x, session.player.position.z, dt);
  simTime += dt;

  if (session.phase === 'riding') {
    recordTickParity = (recordTickParity + 1) & 1;
    if (recordTickParity === 0) {
      highlightRecorder.record(session.player);
    }

    const deltaMeters = Math.max(0, session.distance - prevDist);
    const speedKmh = Math.abs(session.player.speed) * 3.6;

    analytics.recordRideStep(
      dt,
      deltaMeters,
      speedKmh,
      session.biggestAir.height,
      cameraMode,
      weatherMode,
    );

    const goldenPts = weatherMode === 'GOLDEN' ? Math.max(0, session.player.score - prevScore) : 0;
    const challengeUpdate = dailyChallenges.update({
      weather: weatherMode,
      speedKmh,
      comboCount: session.bestCombo,
      deltaMeters,
      airHeightM: session.player.airborne ? session.player.y : session.biggestAir.height,
      parkClears: session.parkClearsCount,
      goldenPointsEarned: goldenPts,
      landmarksFound: Math.max(0, session.discovered.size - 1),
    });
    if (challengeUpdate?.justCompleted) {
      session.player.score += challengeUpdate.rewardPts;
      audio.bank();
      hud.notify(`<small>DAILY CHALLENGE COMPLETE · +${challengeUpdate.rewardPts} PTS</small>${challengeUpdate.def.title}`);
      const best = captureBestSessionRun();
      if (best && shouldSyncRun(best, publishedSessionRun)) {
        void saveCurrentRun(true);
      }
    }

    leaderboardAutoClock += dt;
    if (leaderboardAutoClock >= 12) {
      leaderboardAutoClock = 0;
      const best = captureBestSessionRun();
      if (best && (leaderboardSyncPending || shouldSyncRun(best, publishedSessionRun))) {
        void saveCurrentRun(true);
      }
    }
  }

  for (const e of events) {
    if (e.type === 'land' || e.type === 'crash' || e.type === 'collide') {
      presentation.impact(e.force);
      audio.impact(e.force);
      if (e.type === 'land' && (e.airTime ?? 0) > 1.25) {
        highlightRecorder.scheduleCapture('AIR', 'BIG AIR SEND', 34);
      }
      if (e.type === 'crash') {
        analytics.recordCrash(e.force);
        if (e.force > 12) {
          highlightRecorder.scheduleCapture('WIPEOUT', 'HEAVY WIPEOUT', 36);
        }
      }
      if (e.force > 14 && e.type === 'crash') {
        impact = Math.min(1, e.force / 26);
        freeze = 2;
      }
    }
    if (e.type === 'trick') {
      const score = e.score ?? 0;
      const quality = e.quality ?? 'GOOD';
      analytics.recordTrick(e.name ?? 'TRICK', score);
      if (score >= 280) {
        highlightRecorder.scheduleCapture('AIR', e.name ?? 'STYLE SEND', 34);
      }
      const multStr = session.comboCount > 1 ? ` · ${session.comboMultiplier.toFixed(1)}X` : '';
      hud.notify(`<small>${quality} LANDING${multStr} · +${score}</small>${e.name}`);
      audio.bank();
      if (performance.now() - lastLeaderboardSaveMs > 4000) {
        const best = captureBestSessionRun();
        if (best && shouldSyncRun(best, publishedSessionRun)) {
          void saveCurrentRun(true);
        }
      }
    }
  }

  for (const callout of parkCallouts) {
    const kindLabel = callout.kind === 'sharkfin' ? 'SHARK-FIN'
      : callout.kind === 'skybridge' ? 'SKY-BRIDGE'
        : callout.kind === 'whaletail' ? 'WHALE-TAIL'
          : callout.kind === 'stepup' ? 'STEP-UP'
            : callout.kind === 'stepdown' ? 'STEP-DOWN'
              : callout.kind === 'rockgarden' ? 'ROCK GARDEN'
                : callout.kind === 'rockslab' ? 'ROCK SLAB'
                  : callout.kind === 'chute' ? 'DIRT CHUTE'
                    : callout.kind === 'offcamber' ? 'OFF-CAMBER'
                      : callout.kind === 'aframe' ? 'A-FRAME'
                        : callout.kind.toUpperCase();
    hud.notify(`<small>${kindLabel} CLEAR · +${callout.points}</small>${callout.name}`);
    audio.bank();
    if (
      callout.kind === 'gap' || callout.kind === 'sharkfin' || callout.kind === 'drop'
      || callout.kind === 'whaletail' || callout.kind === 'stepup' || callout.kind === 'stepdown'
    ) {
      highlightRecorder.scheduleCapture('AIR', callout.name, 34);
    }
  }

  if (comboBroken) {
    hud.notify('<small>WIPEOUT</small>COMBO LOST');
  } else if (comboBanked) {
    hud.notify(`<small>${comboBanked.count}X COMBO BANKED</small>+${comboBanked.points} STYLE PTS`);
  }

  if (newTrickMastered) {
    const bag = session.getTrickBagStatus();
    audio.bank();
    hud.notify(`<small>TRICK BAG ${bag.landed.length}/${bag.total} · +150 PTS</small>${newTrickMastered} MASTERED`);
  }

  if (summitMilestone) {
    const clock = `${Math.floor(summitMilestone.elapsedSec / 60)}:${(summitMilestone.elapsedSec % 60).toFixed(1).padStart(4, '0')}`;
    const deltaStr = summitMilestone.deltaSec !== null
      ? ` (${summitMilestone.deltaSec <= 0 ? '-' : '+'}${Math.abs(summitMilestone.deltaSec).toFixed(1)}S)`
      : '';
    if (summitMilestone.kind === 'split') {
      hud.notify(`<small>${summitMilestone.label}</small>${clock}${deltaStr}`);
    } else {
      audio.bank();
      const pbTag = summitMilestone.newBest ? 'NEW SUMMIT PB · ' : '';
      hud.notify(`<small>${pbTag}VALLEY FINISH · +${summitMilestone.bonusPts} PTS</small>${clock}${deltaStr}`);
      analytics.recordLandmark(`SUMMIT RUN ${clock}`.slice(0, 72));
      if (!lobbyRaceFinished) {
        lobbyRaceFinished = true;
        if (lobbyRaceStartMs > 0) {
          const gateElapsedSec = Math.max(1, (performance.now() - lobbyRaceStartMs) / 1000);
          multiplayer.reportRaceFinish(gateElapsedSec);
        } else {
          multiplayer.reportRaceFinish(summitMilestone.elapsedSec);
        }
      }
      const best = captureBestSessionRun();
      if (best && shouldSyncRun(best, publishedSessionRun)) {
        void saveCurrentRun(true);
      }
    }
  }

  if (
    lobbyRaceStartMs > 0 &&
    !lobbyRaceFinished &&
    session.phase === 'riding' &&
    nowMs >= lobbyCountdownEndMs &&
    session.player.position.z <= -1690
  ) {
    lobbyRaceFinished = true;
    const gateElapsedSec = Math.max(1, (nowMs - lobbyRaceStartMs) / 1000);
    multiplayer.reportRaceFinish(gateElapsedSec);
    audio.bank();
    const clock = `${Math.floor(gateElapsedSec / 60)}:${(gateElapsedSec % 60).toFixed(1).padStart(4, '0')}`;
    hud.notify(`<small>LOBBY RACE FINISH</small>${clock}`);
  }

  if (discoveredLandmark) {
    analytics.recordLandmark(discoveredLandmark.name);
    hud.notify(`<small>LANDMARK DISCOVERED</small>${discoveredLandmark.name}`);
    audio.bank();
    if (performance.now() - lastLeaderboardSaveMs > 4000) {
      const best = captureBestSessionRun();
      if (best && shouldSyncRun(best, publishedSessionRun)) {
        void saveCurrentRun(true);
      }
    }
  }

  if (discoveredEasterEgg) {
    const secrets = session.getSecretsStatus();
    analytics.recordLandmark(`SECRET: ${discoveredEasterEgg.name}`.slice(0, 72));
    hud.notify(`<small>SECRET FOUND · ${secrets.foundIds.length}/${secrets.total} · +500 PTS</small>${discoveredEasterEgg.name}`);
    audio.bank();
  }
}

let pendingRenderTime = 0;
const labelPosition = new THREE.Vector3();

function render(dt: number, draw = true) {
  const player = session.player;
  const clipInfo = highlightRecorder.getClipInfo();
  const clipLen = Math.max(1, clipInfo.length - 1);
  const replayProgress = replayMode ? THREE.MathUtils.clamp(replayFloatIndex / clipLen, 0, 1) : 0;

  let displayRider = player;
  if (replayMode && clipInfo.available) {
    highlightRecorder.sampleIntoPlaybackRider(replayFloatIndex);
    displayRider = highlightRecorder.playbackRider;
  }

  const activeMode: CameraMode = session.phase === 'title' ? 'title' : cameraMode;
  const isFpv = !photoMode && !replayMode && activeMode === 'fpv';

  playerVisual.setFirstPerson(isFpv);
  const visualDt = replayMode
    ? (replayPlaying ? dt * replaySpeed : 0)
    : (session.phase === 'paused' || photoMode ? 0 : dt);
  playerVisual.update(displayRider, visualDt, simTime);
  remoteRiders?.sync(multiplayer.remoteRiders, dt, simTime, player.position);
  if (session.phase === 'riding' || session.phase === 'paused') {
    multiplayer.sendRiderState(player);
  }

  // Update 3D drop marker flag
  if (session.marker) {
    markerGroup.visible = true;
    markerGroup.position.set(session.marker.x, session.marker.y, session.marker.z);
    markerGroup.rotation.y = session.marker.yaw;
    markerFlag.rotation.y = Math.sin(simTime * 5.2) * 0.24;
  } else {
    markerGroup.visible = false;
  }

  // Ground contact shadow beneath active display bike
  const groundY = world.height(displayRider.position.x, displayRider.position.z);
  const fwdX = -Math.sin(displayRider.yaw), fwdZ = -Math.cos(displayRider.yaw);
  const hF = world.height(displayRider.position.x + fwdX * .69, displayRider.position.z + fwdZ * .69);
  const hR = world.height(displayRider.position.x - fwdX * .69, displayRider.position.z - fwdZ * .69);
  const slopePitch = Math.atan2(hF - hR, 1.38);
  shadowMesh.position.set(displayRider.position.x, groundY + .078, displayRider.position.z);
  shadowMesh.rotation.set(slopePitch, displayRider.yaw, 0, 'YXZ');
  const shadowScale = displayRider.y > 8 ? 0 : Math.max(.35, 1 - displayRider.y * .1);
  shadowMesh.scale.set(.45 * shadowScale, 1, 1.05 * shadowScale);

  const input = { ...controls.read(), ...debugInput };
  const active = session.phase === 'riding' && !photoMode && !replayMode;
  const effectDt = session.phase === 'paused' || photoMode ? 0 : dt;
  const riverSpray = active && Math.abs(player.position.z + 1740) < 12 && player.position.y < 10.6 && Math.abs(player.speed) > 6;
  const wetTarget = weatherMode === 'RAIN' ? .88 : riverSpray ? .72 : 0;
  lensWetness = THREE.MathUtils.damp(lensWetness, wetTarget, wetTarget > lensWetness ? 3 : .35, effectDt);

  const cockpitZShift = activeCustomBike?.rig ? activeCustomBike.rig.riderZShift * activeCustomBike.settings.scale : 0;
  if (photoMode) {
    presentation.updatePhoto(displayRider, photoState);
  } else if (replayMode) {
    presentation.updateReplay(displayRider, visualDt, simTime, replayProgress, lensWetness, enhancedEffects);
  } else {
    presentation.update(displayRider, effectDt, simTime, activeMode, input.boost && player.boost > 0, input.brake, lensWetness, enhancedEffects, cockpitZShift);
  }
  camera.updateMatrixWorld();

  // Position handlebar headlamp beam ahead of the rider
  pipeline.setHeadlamp(
    displayRider.position.x + fwdX * 0.45,
    displayRider.position.y + 1.32,
    displayRider.position.z + fwdZ * 0.45,
    fwdX,
    -0.18 + Math.sin(displayRider.pitch) * 0.45,
    fwdZ,
  );

  const fx = pipeline.effects;
  fx.enabled = enhancedEffects;
  fx.weather = weatherMode;
  fx.rain = THREE.MathUtils.damp(fx.rain, weatherMode === 'RAIN' ? 1 : 0, 2, effectDt);
  fx.wetness = lensWetness;
  if (isFpv) {
    fx.focusDistance = 24;
    fx.focusX = .5;
    fx.focusY = .45;
  } else {
    labelPosition.copy(displayRider.position);
    labelPosition.y += 1.1;
    fx.focusDistance = labelPosition.distanceTo(camera.position);
    labelPosition.project(camera);
    fx.focusX = labelPosition.x * .5 + .5;
    fx.focusY = labelPosition.y * .5 + .5;
  }
  fx.cinematic = photoMode || replayMode ? 1 : 0;

  world.update(camera, dt);
  pendingRenderTime += effectDt;
  if (draw) {
    renderer.info.reset();
    pipeline.render(
      pendingRenderTime,
      active || replayMode ? Math.abs(displayRider.speed) : 0,
      !photoMode && !replayMode && input.boost && player.boost > 0 ? 1 : 0,
      impact,
    );
    pendingRenderTime = 0;
  }
  perf.drawCalls = renderer.info.render.calls;
  perf.triangles = renderer.info.render.triangles;
  impact = Math.max(0, impact - dt * 6);
  audio.update(dt, active ? Math.abs(player.speed) : 0, player.surface, player.airborne, input.pedal);

  hudClock += dt;
  if (hudClock > .04 || draw) {
    const nowMs = performance.now();
    let countdownText = '';
    if (lobbyCountdownEndMs > 0) {
      if (nowMs < lobbyCountdownEndMs) {
        countdownText = String(Math.max(1, Math.ceil((lobbyCountdownEndMs - nowMs) / 1000)));
      } else if (nowMs < lobbyGoBannerEndMs) {
        countdownText = lobbyCountdownMode === 'RACE' ? 'DROP IN!' : 'LET’S RIDE!';
      } else {
        lobbyCountdownEndMs = 0;
      }
    }
    hud.update({
      phase: session.phase,
      player,
      distance: session.distance,
      topSpeedKmh: session.topSpeedKmh,
      discovered: session.discovered,
      biggestAir: session.biggestAir,
      world,
      cameraMode,
      fps,
      combo: session.getComboSummary(),
      marker: session.marker,
      dailyChallenge: dailyChallenges.getStatus(),
      summitRun: session.getSummitRunStatus(),
      trickBag: session.getTrickBagStatus(),
      secrets: session.getSecretsStatus(),
      photoMode,
      replayMode,
      replayInfo: clipInfo,
      replayPlayback: { playing: replayPlaying, progress: replayProgress, speed: replaySpeed },
      remoteRiders: multiplayer.remoteRiders,
      lobbyRoom: multiplayer.getSnapshot().room,
      lobbyCountdownText: countdownText,
    }, Math.max(hudClock, 0.016));
    hudClock = 0;
  }
}

function advance(dt: number, draw = true) {
  if (analytics.isMaintenanceMode()) {
    enforceMaintenanceLock();
    render(0, draw);
    return;
  }
  if (photoMode) {
    render(0, draw);
    return;
  }
  if (replayMode) {
    simTime += dt * (replayPlaying ? replaySpeed : 0);
    const clipInfo = highlightRecorder.getClipInfo();
    if (replayPlaying && clipInfo.available) {
      replayFloatIndex += dt * 60 * replaySpeed;
      if (replayFloatIndex >= clipInfo.length - 1) {
        replayFloatIndex = 0;
      }
    }
    render(dt, draw);
    return;
  }
  if (freeze > 0) {
    freeze--;
    render(0, draw);
    return;
  }
  const slow = session.player.airborne && session.player.y > 8 ? .78 : 1;
  accumulator += Math.min(dt, .05) * slow;
  let steps = 0;
  while (accumulator >= 1 / 120 && steps < 8) {
    tick(1 / 120);
    accumulator -= 1 / 120;
    steps++;
  }
  render(dt, draw);
}

const api = {
  ready: false,
  paused: false,
  start: () => action('start'),
  reset: () => action('restart'),
  teleport: (id: string) => action('teleport', id),
  camera: (angle: CameraMode) => { if (!analytics.isMaintenanceMode() && angle !== 'title') { cameraMode = angle; hud.setCameraLabel(cameraMode); presentation.reset(); } },
  input: (value: Partial<InputState>) => { if (!analytics.isMaintenanceMode()) debugInput = { ...debugInput, ...value }; },
  state: () => ({
    phase: session.phase,
    cameraMode,
    weatherMode,
    photoMode,
    replayMode,
    combo: session.getComboSummary(),
    marker: session.marker,
    summitRun: session.getSummitRunStatus(),
    trickBag: session.getTrickBagStatus(),
    garageTuning,
    dailyChallenge: dailyChallenges.getStatus(),
    player: {
      ...session.player,
      position: session.player.position.toArray(),
      velocity: session.player.velocity.toArray(),
    },
    distance: session.distance,
    discovered: [...session.discovered],
    performance: perf,
  }),
  pause: () => session.togglePause(),
};
Object.assign(window, { __SUNBREAK: api });

render(1 / 60);
hud.ready();
api.ready = true;

function frame(now: number) {
  requestAnimationFrame(frame);
  const actualDt = lastTime ? (now - lastTime) / 1000 : 1 / 60;
  const dt = Math.min(actualDt, .1);
  lastTime = now;
  if (!api.paused) advance(dt);
  perfClock += actualDt;
  perfFrames++;
  if (perfClock >= 2) {
    fps = perfFrames / perfClock;
    perf.fps = Math.round(fps);
    if (session?.phase === 'riding' && !photoMode && !replayMode) analytics.recordFpsSample(fps);
    slowFrames = fps < 46 ? slowFrames + 1 : Math.max(0, slowFrames - 1);
    if (slowFrames >= 3 && pixelRatio > 1 && !session.player.airborne && session.player.crash === 0) {
      pixelRatio = Math.max(1, pixelRatio - .2);
      resize();
      slowFrames = 0;
    } else if (fps > 59 && slowFrames === 0 && pixelRatio < Math.min(devicePixelRatio, 2) - 0.04) {
      pixelRatio = Math.min(devicePixelRatio, 2, pixelRatio + .1);
      resize();
    }
    perfClock = 0;
    perfFrames = 0;
  }
}
requestAnimationFrame(frame);
