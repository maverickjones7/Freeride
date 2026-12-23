import type { CameraMode } from './presentation';
import { TRACKED_TRICKS, type ComboSummary, type FreeridePhase, type SecretsStatus, type SessionMarker, type SummitRunStatus, type TrickBagStatus } from './freeride';
import type { RiderState, WeatherMode, World } from './types';
import {
  formatRunTimestamp,
  getCachedLeaderboardEntries,
  getCachedTopScore,
  getDefaultDeviceName,
  getSavedRiderName,
  sanitizeRiderName,
  saveRiderName,
  type LeaderboardEntry,
  type LeaderboardSort,
} from './leaderboard';
import { escapeHtml, type AnalyticsAggregate, type AnalyticsEngine, type TelemetryEventType } from './analytics';
import { getFirebaseAuthSettingsUrl } from './firebase';
import type { VirtualControlKey } from './input';
import { getUtcDayKey, type DailyChallengeStatus } from './challenges';
import {
  BIKE_CLASS_PRESETS,
  COLORWAY_PRESETS,
  SUSPENSION_PRESETS,
  type BikeClassId,
  type ColorwayId,
  type GarageTuningState,
  type SuspensionPresetId,
} from './garage';
import type {
  CreateLobbyOptions,
  LobbyMode,
  MultiplayerSnapshot,
  RemoteRiderSnapshot,
} from './multiplayer';

export interface HudState {
  phase: FreeridePhase;
  player: RiderState;
  distance: number;
  topSpeedKmh: number;
  discovered: Set<string>;
  biggestAir: { height: number; duration: number };
  world: World;
  cameraMode: CameraMode;
  fps: number;
  combo: ComboSummary;
  marker: SessionMarker | null;
  dailyChallenge: DailyChallengeStatus;
  summitRun: SummitRunStatus;
  trickBag: TrickBagStatus;
  secrets?: SecretsStatus;
  photoMode: boolean;
  replayMode: boolean;
  replayInfo: { available: boolean; title: string; kind: string };
  replayPlayback: { playing: boolean; progress: number; speed: number };
  remoteRiders?: Map<string, RemoteRiderSnapshot>;
  lobbyRoom?: MultiplayerSnapshot['room'];
  lobbyCountdownText?: string;
}

export type OverlayKind = 'none' | 'leaderboard' | 'analytics' | 'lobby';

const COMPASS_DIRS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
function compassHeading(yaw: number): string {
  // yaw=0 faces -Z (North)
  const deg = ((-yaw * 180 / Math.PI) % 360 + 360) % 360;
  return COMPASS_DIRS[Math.round(deg / 45) % 8];
}

export interface CustomBikeHudInfo {
  fileName: string;
  flipped: boolean;
  scale: number;
  hideRider: boolean;
  isDefault?: boolean;
  builtInStyle?: 'tues' | 'surron';
}

const ICON_NE = `<svg class="ui-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M4.5 11.5L11.5 4.5M6 4.5h5.5V10"/></svg>`;
const ICON_SE = `<svg class="ui-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 6v5.5H6"/></svg>`;
const ICON_CLOSE = `<svg class="ui-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`;
const ICON_RESET = `<svg class="ui-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="square" aria-hidden="true"><path d="M12.5 8a4.5 4.5 0 1 1-1.3-3.2M12.5 2.8v2.7H9.8"/></svg>`;

const DISCLAIMER_HTML = `
  <div class="disclaimer-box">
    <span>ATTRIBUTION DISCLAIMER</span>
    <p>This project is based on the original <a href="https://github.com/Imirushik/sunbreak-downhill-3D-game" target="_blank" rel="noopener noreferrer">Sunbreak Downhill 3D game by Imirushik (github.com/Imirushik/sunbreak-downhill-3D-game) ${ICON_NE}</a>.</p>
  </div>
`;

function formatDuration(totalSec: number): string {
  const sec = Math.max(0, Math.round(totalSec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}H ${m}M`;
  if (m > 0) return `${m}M ${s}S`;
  return `${s}S`;
}

export function formatSplitClock(totalSec: number): string {
  const clamped = Math.max(0, totalSec);
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${secs.toFixed(1).padStart(4, '0')}`;
}

function renderChallengeHtml(status: DailyChallengeStatus): string {
  const doneClass = status.completed ? 'completed' : '';
  return `
    <div class="daily-card ${doneClass}">
      <div class="daily-head">
        <span>TODAY'S CHALLENGE · ${escapeHtml(status.def.title)}</span>
        <b>${status.completed ? 'COMPLETED ★' : `+${status.def.rewardPts} PTS`}</b>
      </div>
      <div class="daily-desc">${escapeHtml(status.def.description)}</div>
      <div class="daily-progress-row">
        <div class="daily-track"><i style="width:${status.pct}%"></i></div>
        <span>${escapeHtml(status.progressText)}</span>
      </div>
    </div>
  `;
}

export class HUD {
  root: HTMLDivElement;
  overlay: OverlayKind = 'none';
  private noticeTime = 0;
  private notice = '';
  private fileInput: HTMLInputElement;
  private lbSort: LeaderboardSort = 'score';
  private lbFilter: 'ALL' | 'TODAY' | 'DESKTOP' | 'MOBILE' | 'TABLET' = 'ALL';
  private lbSearch = '';
  private analyticsEventFilter: TelemetryEventType | 'ALL' = 'ALL';
  private clearLbArmed = false;
  private clearAnalyticsArmed = false;
  private analyticsAuthError = '';
  private analyticsAuthErrorCode = '';
  private analyticsSigningIn = false;
  private analyticsLoading = false;
  private analyticsMaintenanceMode = false;
  private analyticsSampleLimit = 250;
  private analyticsLive = false;
  private lbLoading = false;
  private currentRunId = '';
  private lbEntries: LeaderboardEntry[] = getCachedLeaderboardEntries('score');
  private topScoreCache = getCachedTopScore();
  private ownerSignedIn = false;
  private onClearTouch?: () => void;
  private touchTrickIndex = 0;
  private photoUiHidden = false;
  private lastChallengeStatus?: DailyChallengeStatus;
  private createLobbyMode: LobbyMode = 'FREERIDE';
  private createLobbyPublic = true;
  private createLobbyMaxPlayers = 8;
  private lobbyServerPanelOpen = false;
  private worldLandmarks: Array<{ id: string; name: string }> = [];

  constructor(
    action: (a: string, payload?: string) => void,
    onFileSelected?: (file: File) => void,
    onTouchControl?: (key: VirtualControlKey, active: boolean) => void,
    onTouchTrick?: (trickId: number) => void,
    onClearTouch?: () => void,
    onPhotoSlider?: (param: 'fov' | 'distance' | 'rollDeg', value: number) => void,
  ) {
    this.onClearTouch = onClearTouch;
    this.root = document.createElement('div');
    this.root.id = 'hud';
    document.body.append(this.root);

    if (typeof window !== 'undefined') {
      const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
      if (coarse) document.body.classList.add('touch-active');
      window.addEventListener('touchstart', () => {
        document.body.classList.add('touch-active');
      }, { once: true, passive: true });
    }

    const defaultRiderName = escapeHtml(getDefaultDeviceName());
    const savedRiderName = escapeHtml(getSavedRiderName());
    const classButtons = (Object.keys(BIKE_CLASS_PRESETS) as BikeClassId[]).map(id => {
      const p = BIKE_CLASS_PRESETS[id];
      return `<button type="button" class="garage-sub-btn" data-action="set-bike-class" data-payload="${p.id}" title="${escapeHtml(p.subtitle)}">${escapeHtml(p.label)}</button>`;
    }).join('');
    const suspButtons = (Object.keys(SUSPENSION_PRESETS) as SuspensionPresetId[]).map(id => {
      const p = SUSPENSION_PRESETS[id];
      return `<button type="button" class="garage-sub-btn" data-action="set-suspension" data-payload="${p.id}" title="${escapeHtml(p.subtitle)}">${escapeHtml(p.label)}</button>`;
    }).join('');
    const colorButtons = (Object.keys(COLORWAY_PRESETS) as ColorwayId[]).map(id => {
      const p = COLORWAY_PRESETS[id];
      return `<button type="button" class="swatch-btn" data-action="set-colorway" data-payload="${p.id}" title="${escapeHtml(p.label)}"><i style="background:${p.swatchCss}"></i><span>${p.id}</span></button>`;
    }).join('');

    this.root.innerHTML = `
      <div class="frame-top" id="frame-top">
        <a class="wordmark" href="#" aria-label="Freeride home">FREERIDE</a>
        <div class="edition" id="top-compass">MT. KOMOREBI <i>${ICON_NE}</i><span>35° 21′ N · 138° 43′ E</span></div>
        <div class="top-actions">
          <button class="sound-btn hidden" data-action="pause" id="top-map-btn" title="Open Mountain Map &amp; Garage (Esc)">MAP <b id="top-map-state">PAUSE</b><kbd>ESC</kbd></button>
          <button class="sound-btn hidden" data-action="photo-mode" id="top-photo-btn" title="Open Photo Mode (O)">PHOTO <b>CAM</b><kbd>O</kbd></button>
          <button class="sound-btn" data-action="open-lobby" id="top-lobby-btn" title="Create or Join Multiplayer Lobbies">LOBBIES <b id="top-lobby-state">ONLINE</b></button>
          <button class="sound-btn" data-action="open-leaderboard" id="top-lb-btn" title="Open Global Leaderboard">BOARD <b id="top-lb-best">${this.topScoreCache}</b></button>
          <button class="sound-btn" data-action="open-analytics" id="top-analytics-btn" title="Owner Analytics Engine">ANALYTICS <b id="top-analytics-state">OWNER</b></button>
          <button class="sound-btn" data-action="camera" id="camera-btn" title="Switch camera view (E)">VIEW <b id="camera-state">1ST PERSON</b><kbd>E</kbd></button>
          <button class="sound-btn" data-action="weather" id="weather-toggle" aria-pressed="false" title="Cycle weather &amp; time of day (V)">WEATHER <b>DAWN</b><kbd>V</kbd></button>
          <button class="sound-btn" data-action="effects" id="effects-toggle" aria-pressed="true" title="Toggle visual effects (F)">FX <b>FULL</b><kbd>F</kbd></button>
          <button class="sound-btn" data-action="mute" title="Toggle synthesized audio (M)">SOUND <b id="sound-state">ON</b><kbd>M</kbd></button>
        </div>
      </div>

      <div id="title-stage" class="title-stage">
        <div id="title-panel" class="title-panel">
          <div class="eyebrow"><span></span> OPEN MOUNTAIN FREERIDE</div>
          <h1>ROAM<br>THE <em>PEAK.</em></h1>
          <p>No clock. No pack. Just working dual suspension, first-person trail flow, and an entire alpine ridge to carve.</p>
          <div class="course-card">
            <div class="course-number">01</div>
            <div><b>MT. KOMOREBI BACKCOUNTRY</b><span>SUMMIT RIDGE · BOWLS · RIVER VALLEY</span></div>
            <span class="course-arrow">${ICON_SE}</span>
          </div>
          <div class="course-stats">
            <div><b>3.2</b><span>KM OPEN PEAK</span></div>
            <div><b>200</b><span>MM TRAVEL</span></div>
            <div><b>1ST</b><span>PERSON HELMET CAM</span></div>
          </div>
          <div class="title-daily-line" id="title-daily-line"></div>
          <div class="title-actions">
            <button class="ride-btn" data-action="start">DROP IN <span class="btn-ico">${ICON_NE}</span><small>ENTER</small></button>
            <div class="title-secondary-actions">
              <button class="garage-btn title-lobby-cta" data-action="open-lobby">MULTIPLAYER LOBBIES <span id="title-lobby-sub">CREATE OR JOIN ROOM</span></button>
              <button class="garage-btn" data-action="import-bike">IMPORT BIKE <span>.GLB / .FBX / .OBJ</span></button>
              <button class="garage-btn" data-action="open-leaderboard">LEADERBOARD <span id="title-lb-sub">${this.topScoreCache > 0 ? `GLOBAL TOP ${this.topScoreCache}` : 'GLOBAL BOARD'}</span></button>
            </div>
          </div>
          <div class="garage-tune-row" id="title-bike-style-row" style="margin-top:8px;justify-content:center;gap:8px;">
            <span style="opacity:.78;font-size:10px;letter-spacing:.12em;">BIKE</span>
            <div class="garage-tune-btns">
              <button type="button" class="garage-sub-btn active" data-action="set-bike-style" data-payload="tues">YT TUES DH</button>
              <button type="button" class="garage-sub-btn" data-action="set-bike-style" data-payload="surron">SUR-RON</button>
            </div>
          </div>
          <div class="title-bike-meta hidden" id="title-bike-meta">
            <span id="title-bike-tag">CUSTOM BIKE</span>
            <button class="text-btn" data-action="flip-bike">FLIP 180°</button>
            <button class="text-btn" data-action="reset-bike">RESET DEFAULT</button>
          </div>
          <div class="title-hint">HOLD SPACE TO PRELOAD · RELEASE TO LAUNCH · DRAG &amp; DROP A .GLB BIKE ANYWHERE</div>
          <div class="title-disclaimer">
            BASED ON <a href="https://github.com/Imirushik/sunbreak-downhill-3D-game" target="_blank" rel="noopener noreferrer">SUNBREAK DOWNHILL 3D BY IMIRUSHIK ${ICON_NE}</a>
          </div>
        </div>

        <div class="title-bottom" id="title-bottom">
          <div><span class="tiny-square"></span> ALPINE FREERIDE <b>1ST PERSON · SOLO OR LOBBY</b></div>
          <div>100% PROCEDURAL <span class="seal">山</span></div>
        </div>
      </div>

      <div id="ride-hud" class="hidden">
        <div class="ride-top">
          <span id="region">SUMMIT PEAK</span>
          <strong id="elevation">440 M</strong>
          <small id="compass-line">HEADING N · DIRT · 0 / 5 LANDMARKS</small>
        </div>
        <div id="ride-lobby-bar" class="ride-lobby-bar hidden" data-action="open-lobby" title="Open active lobby room"></div>
        <div id="lobby-countdown" class="lobby-countdown hidden"></div>

        <div class="map-panel">
          <div class="map-box">
            <svg id="mini-map" viewBox="-1160 -2120 2320 2380">
              <line x1="-1120" y1="-1740" x2="1120" y2="-1740" class="map-river"/>
              <g id="map-trails"></g>
              <g id="map-landmarks"></g>
              <g id="map-marker" class="hidden" transform="translate(0,0)">
                <polygon points="0,-54 36,0 0,54 -36,0" class="map-marker-pin"/>
              </g>
              <g id="map-peers"></g>
              <g id="map-rider" transform="translate(0,0)">
                <polygon points="0,-55 34,42 0,20 -34,42" class="map-arrow"/>
              </g>
            </svg>
            <div class="map-meta">
              <span id="distance-ridden">0.00 KM</span>
              <span id="best-air">BEST AIR 0.0 M</span>
            </div>
            <div class="map-run-timer hidden" id="map-run-timer">
              <span id="run-timer-label">RUN</span>
              <b id="run-timer-val">0:00.0</b>
              <em id="run-timer-pb"></em>
            </div>
            <div class="map-marker-actions">
              <button type="button" class="map-act-btn" data-action="set-marker" title="Set Drop Marker (G)">FLAG <span>G</span></button>
              <button type="button" class="map-act-btn" id="map-warp-btn" data-action="warp-marker" title="Warp to Drop Marker (B)" disabled>WARP <span>B</span></button>
            </div>
          </div>
        </div>

        <div class="speed-panel">
          <div class="speed-head-row">
            <span class="speed-label">FREERIDE</span>
            <span id="air-telemetry" class="air-telemetry hidden">AIR 0.0S · 0.0M</span>
          </div>
          <div class="speed-readout"><b id="speed">0</b><span>KM/H</span></div>
          <div class="boost-track"><i id="boost-fill"></i></div>
          <small>BOOST <span>HOLD SHIFT</span></small>
          <div class="susp-meters" title="Live 200mm Dual Suspension Travel">
            <div class="susp-meter"><span>F</span><div class="susp-bar"><i id="susp-front-fill"></i></div></div>
            <div class="susp-meter"><span>R</span><div class="susp-bar"><i id="susp-rear-fill"></i></div></div>
          </div>
          <div class="style-inline">STYLE <b id="score">0000</b></div>
        </div>

        <div class="ride-bottom-feed">
          <div id="trick-popup" class="trick-popup"></div>
          <div id="combo-hud" class="combo-hud hidden">
            <div class="combo-head">
              <b id="combo-mult">1.0x</b>
              <span id="combo-pts">+0 PTS</span>
              <em id="combo-quality" class="hidden">CLEAN</em>
            </div>
            <div class="combo-bar"><i id="combo-bar-fill"></i></div>
            <div class="combo-chain" id="combo-chain"></div>
          </div>
        </div>
        <div id="touch-controls" class="touch-controls" aria-label="Touch bike controls">
          <div class="touch-cluster touch-left">
            <div class="touch-row">
              <button type="button" class="touch-btn touch-sm" data-touch="crouch">HOP</button>
              <button type="button" class="touch-btn touch-sm" data-touch-trick="cycle">TRICK</button>
            </div>
            <div class="touch-row">
              <button type="button" class="touch-btn touch-dir" data-touch="left" aria-label="Steer Left">◀</button>
              <button type="button" class="touch-btn touch-dir" data-touch="right" aria-label="Steer Right">▶</button>
            </div>
          </div>
          <div class="touch-cluster touch-right">
            <div class="touch-row">
              <button type="button" class="touch-btn touch-sm" data-touch="manual">MANUAL</button>
              <button type="button" class="touch-btn touch-sm accent" data-touch="boost">BOOST</button>
            </div>
            <div class="touch-row">
              <button type="button" class="touch-btn touch-act" data-touch="brake">BRAKE</button>
              <button type="button" class="touch-btn touch-act accent" data-touch="pedal">PEDAL</button>
            </div>
          </div>
        </div>
        <div class="race-controls">
          WASD <span>RIDE/FLIP</span> SPACE <span>HOP</span> SHIFT <span>BOOST</span> G/B <span>FLAG/WARP</span> O <span>PHOTO</span> H <span>REPLAY</span> E <span>CAM</span> V <span>WEATHER</span> ESC <span>MAP</span>
        </div>
      </div>

      <div id="photo-overlay" class="photo-overlay hidden">
        <div class="photo-panel" id="photo-panel">
          <div class="photo-head">
            <span>ALPINE PHOTO MODE</span>
            <small>DRAG TO ORBIT · SCROLL TO ZOOM</small>
          </div>
          <div class="photo-sliders">
            <label><span>FOV <b id="photo-fov-val">68°</b></span><input id="photo-fov" type="range" min="32" max="96" step="1" value="68"/></label>
            <label><span>ZOOM <b id="photo-zoom-val">4.6M</b></span><input id="photo-zoom" type="range" min="2.2" max="13.5" step="0.2" value="4.6"/></label>
            <label><span>TILT <b id="photo-roll-val">0°</b></span><input id="photo-roll" type="range" min="-24" max="24" step="1" value="0"/></label>
          </div>
          <div class="photo-actions">
            <button type="button" class="garage-sub-btn accent" data-action="photo-capture">CAPTURE PNG</button>
            <button type="button" class="garage-sub-btn" data-action="photo-toggle-ui">HIDE UI</button>
            <button type="button" class="garage-sub-btn danger" data-action="photo-exit">EXIT [O]</button>
          </div>
        </div>
        <button type="button" class="garage-sub-btn photo-unhide hidden" id="photo-unhide-btn" data-action="photo-toggle-ui">SHOW UI</button>
      </div>

      <div id="replay-overlay" class="replay-overlay hidden">
        <div class="replay-panel">
          <div class="replay-head">
            <span id="replay-kind">HIGHLIGHT REPLAY</span>
            <b id="replay-title">BIG AIR</b>
          </div>
          <div class="replay-track"><i id="replay-progress-fill"></i></div>
          <div class="replay-controls">
            <button type="button" class="garage-sub-btn accent" id="replay-play-btn" data-action="replay-toggle-play">PAUSE</button>
            <button type="button" class="garage-sub-btn" data-action="replay-restart">RESTART</button>
            <button type="button" class="garage-sub-btn" data-action="replay-speed" data-payload="0.25">0.25X</button>
            <button type="button" class="garage-sub-btn active" data-action="replay-speed" data-payload="0.35">0.35X</button>
            <button type="button" class="garage-sub-btn" data-action="replay-speed" data-payload="0.6">0.6X</button>
            <button type="button" class="garage-sub-btn" data-action="replay-speed" data-payload="1">1.0X</button>
            <button type="button" class="garage-sub-btn danger" data-action="replay-exit">EXIT [H]</button>
          </div>
        </div>
      </div>

      <div id="pause-panel" class="modal hidden">
        <span class="eyebrow">MOUNTAIN MAP &amp; GARAGE</span>
        <h2>TAKE A<br>BREATH.</h2>
        <div class="run-strip">
          <div><span>STYLE</span><b id="pause-score">0</b></div>
          <div><span>BEST AIR</span><b id="pause-air">0.0 M</b></div>
          <div><span>TOP SPEED</span><b id="pause-speed">0 KM/H</b></div>
          <div><span>DISTANCE</span><b id="pause-dist">0.00 KM</b></div>
          <div><span>TRICK BAG</span><b id="pause-tricks">0/10</b></div>
          <div><span>SUMMIT PB</span><b id="pause-summit-pb">--</b></div>
        </div>
        <div class="trick-bag-card" id="pause-trick-bag"></div>
        <div class="trick-bag-card" id="pause-secrets-card"></div>
        <div id="pause-daily-card"></div>
        <div class="pause-board-actions">
          <button class="garage-sub-btn accent" data-action="open-lobby">MULTIPLAYER LOBBY</button>
          <button class="garage-sub-btn accent" data-action="save-run">SAVE DEVICE BEST</button>
          <button class="garage-sub-btn" data-action="open-leaderboard">VIEW LEADERBOARD</button>
          <button class="garage-sub-btn" data-action="photo-mode">PHOTO MODE [O]</button>
          <button class="garage-sub-btn" id="pause-replay-btn" data-action="watch-replay" disabled>WATCH REPLAY [H]</button>
          <button class="garage-sub-btn" data-action="set-marker">SET MARKER [G]</button>
          <button class="garage-sub-btn" id="pause-warp-btn" data-action="warp-marker" disabled>WARP MARKER [B]</button>
          <button class="garage-sub-btn" data-action="open-analytics">ANALYTICS ENGINE</button>
        </div>
        <div class="garage-panel">
          <div class="garage-head">
            <span>BIKE MODEL</span>
            <b id="garage-bike-name">YT TUES DH</b>
          </div>
          <div class="garage-tune-row" id="garage-style-row">
            <span>STYLE</span>
            <div class="garage-tune-btns">
              <button type="button" class="garage-sub-btn active" data-action="set-bike-style" data-payload="tues">YT TUES DH</button>
              <button type="button" class="garage-sub-btn" data-action="set-bike-style" data-payload="surron">SUR-RON</button>
            </div>
          </div>
          <div class="garage-actions">
            <button class="garage-btn" data-action="import-bike">UPLOAD .GLB / .FBX / .OBJ</button>
            <button class="garage-sub-btn hidden" id="bike-flip-btn" data-action="flip-bike">FLIP 180°</button>
            <button class="garage-sub-btn hidden" id="bike-scale-down" data-action="scale-bike-down">SCALE -</button>
            <button class="garage-sub-btn hidden" id="bike-scale-up" data-action="scale-bike-up">SCALE +</button>
            <button class="garage-sub-btn hidden" id="bike-rider-btn" data-action="toggle-rider">RIDER: ON</button>
            <button class="garage-sub-btn danger hidden" id="bike-reset-btn" data-action="reset-bike">RESET DEFAULT</button>
          </div>
          <div class="garage-divider"></div>
          <div class="garage-head">
            <span>TUNING &amp; COLORWAY</span>
            <b id="garage-tuning-sub">DH PRO · BALANCED</b>
          </div>
          <div class="garage-tune-row" id="garage-class-row">
            <span>CLASS</span>
            <div class="garage-tune-btns">${classButtons}</div>
          </div>
          <div class="garage-tune-row" id="garage-susp-row">
            <span>SUSPENSION</span>
            <div class="garage-tune-btns">${suspButtons}</div>
          </div>
          <div class="garage-tune-row" id="garage-color-row">
            <span>COLORWAY</span>
            <div class="garage-tune-btns">${colorButtons}</div>
          </div>
        </div>
        <div class="landmark-list" id="landmark-list"></div>
        <button class="ride-btn" data-action="pause">KEEP RIDING <span class="btn-ico">${ICON_NE}</span></button>
        <button class="text-btn" data-action="restart">RETURN TO SUMMIT ${ICON_RESET}</button>
        <p>Ground: W / ↑ pedal · A D / ← → steer · S / ↓ brake · Space preload/hop · C manual<br>
        Air: W / ↑ frontflip · S / ↓ backflip · A D / ← → turn &amp; whip · Space + A/D mega whip<br>
        G drop session marker · B warp to marker · O photo mode · H slow-mo highlight replay<br>
        E / Tab switch camera · V cycle weather (Dawn / Golden / Rain / Fog / Night) · 1–0 tricks</p>
        ${DISCLAIMER_HTML}
      </div>

      <div id="leaderboard-panel" class="modal modal-wide hidden">
        <div class="modal-head-row">
          <div>
            <span class="eyebrow">MT. KOMOREBI · GLOBAL CROSS-DEVICE BOARD</span>
            <h2>HALL OF<br>FLOW.</h2>
          </div>
          <div class="analytics-topbar-actions">
            <button class="garage-sub-btn" data-action="refresh-leaderboard">REFRESH</button>
            <button class="garage-sub-btn" data-action="close-overlay">CLOSE ${ICON_CLOSE}</button>
          </div>
        </div>
        <div id="lb-daily-card"></div>
        <div class="lb-save-bar">
          <label class="lb-name-field">
            <span id="lb-name-label">RIDER NAME (DEFAULT <b id="lb-default-name">${defaultRiderName}</b> · CHANGE ANYTIME)</span>
            <input id="lb-rider-name" type="text" maxlength="18" value="${savedRiderName}" placeholder="${defaultRiderName}" autocomplete="off" />
          </label>
          <div class="lb-current-stats">
            <div id="lb-cur-rank-wrap" class="hidden"><span>RANK</span><b id="lb-cur-rank">#1</b></div>
            <div><span>STYLE</span><b id="lb-cur-score">0</b></div>
            <div><span>AIR</span><b id="lb-cur-air">0.0 M</b></div>
            <div><span>SPEED</span><b id="lb-cur-speed">0 KM/H</b></div>
            <div><span>DIST</span><b id="lb-cur-dist">0.00 KM</b></div>
          </div>
          <button class="garage-sub-btn accent" data-action="save-run">SAVE DEVICE BEST</button>
        </div>
        <div class="lb-sort-row" id="lb-sort-row">
          <span>SORT BY</span>
          <button class="garage-sub-btn active" data-action="lb-sort" data-payload="score">STYLE</button>
          <button class="garage-sub-btn" data-action="lb-sort" data-payload="bestAirM">BEST AIR</button>
          <button class="garage-sub-btn" data-action="lb-sort" data-payload="topSpeedKmh">TOP SPEED</button>
          <button class="garage-sub-btn" data-action="lb-sort" data-payload="distanceKm">DISTANCE</button>
        </div>
        <div class="lb-filter-row" id="lb-filter-row">
          <div class="lb-filter-chips">
            <button class="garage-sub-btn active" data-action="lb-filter" data-payload="ALL">ALL</button>
            <button class="garage-sub-btn" data-action="lb-filter" data-payload="TODAY">DAILY ★</button>
            <button class="garage-sub-btn" data-action="lb-filter" data-payload="DESKTOP">DESKTOP</button>
            <button class="garage-sub-btn" data-action="lb-filter" data-payload="MOBILE">MOBILE</button>
            <button class="garage-sub-btn" data-action="lb-filter" data-payload="TABLET">TABLET</button>
          </div>
          <input id="lb-search-input" class="lb-search-input" type="search" maxlength="26" placeholder="SEARCH RIDER OR BIKE…" autocomplete="off" />
        </div>
        <div id="lb-summary-strip" class="lb-summary-strip hidden"></div>
        <div id="lb-list" class="lb-list"></div>
        <div class="modal-footer-row">
          <span class="modal-note" id="lb-sync-note">LIVE CROSS-DEVICE BOARD · 1 ENTRY PER DEVICE, AUTO-UPDATED WHEN YOU BEAT YOUR BEST.</span>
          <button class="garage-sub-btn danger hidden" id="lb-clear-btn" data-action="clear-leaderboard">CLEAR GLOBAL BOARD</button>
        </div>
        ${DISCLAIMER_HTML}
      </div>

      <div id="analytics-panel" class="modal modal-wide hidden">
        <div class="modal-head-row">
          <div>
            <span class="eyebrow">CROSS-DEVICE TELEMETRY · OWNER ONLY</span>
            <h2>ANALYTICS<br>ENGINE.</h2>
          </div>
          <button class="garage-sub-btn" data-action="close-overlay">CLOSE ${ICON_CLOSE}</button>
        </div>
        <div id="analytics-body"></div>
        ${DISCLAIMER_HTML}
      </div>

      <div id="lobby-panel" class="modal modal-wide hidden">
        <div class="modal-head-row">
          <div>
            <span class="eyebrow">MT. KOMOREBI · REAL-TIME MULTIPLAYER</span>
            <h2>MOUNTAIN<br>LOBBIES.</h2>
          </div>
          <div class="analytics-topbar-actions">
            <span id="lobby-transport-badge" class="lobby-transport-badge">CONNECTING…</span>
            <button type="button" class="garage-sub-btn" data-action="lobby-toggle-server" title="Configure custom WebSocket server URL">SERVER</button>
            <button type="button" class="garage-sub-btn" data-action="lobby-refresh">REFRESH</button>
            <button type="button" class="garage-sub-btn" data-action="close-overlay">CLOSE ${ICON_CLOSE}</button>
          </div>
        </div>

        <div id="lobby-server-config" class="lobby-server-config hidden">
          <label class="lb-name-field">
            <span>DEDICATED SERVER URL (OPTIONAL WSS://… · LEAVE BLANK FOR AUTO/P2P CLOUD)</span>
            <input id="lobby-server-url" type="url" placeholder="wss://your-server.example.com/ws" autocomplete="off" />
          </label>
          <button type="button" class="garage-sub-btn accent" data-action="lobby-apply-server">CONNECT</button>
          <button type="button" class="garage-sub-btn" data-action="lobby-clear-server">AUTO / P2P</button>
        </div>

        <div id="lobby-error-banner" class="auth-error hidden" style="margin-bottom:10px"></div>

        <div id="lobby-browser-view">
          <div class="lobby-join-bar">
            <label class="lb-name-field">
              <span>JOIN PRIVATE OR FRIEND LOBBY BY CODE</span>
              <input id="lobby-join-code" type="text" maxlength="6" placeholder="E.G. K7M4P2" autocomplete="off" />
            </label>
            <button type="button" class="garage-sub-btn accent" data-action="lobby-join-code">JOIN CODE</button>
          </div>

          <div class="lobby-create-card">
            <div class="garage-head">
              <span>HOST NEW SESSION</span>
              <b>UP TO 12 RIDERS</b>
            </div>
            <div class="lobby-form-grid">
              <label class="lb-name-field">
                <span>LOBBY NAME</span>
                <input id="lobby-create-name" type="text" maxlength="28" placeholder="${defaultRiderName} SESSION" autocomplete="off" />
              </label>
              <label class="lb-name-field">
                <span>TRAILHEAD</span>
                <select id="lobby-create-trailhead"></select>
              </label>
              <label class="lb-name-field">
                <span>WEATHER</span>
                <select id="lobby-create-weather">
                  <option value="DAWN">DAWN</option>
                  <option value="GOLDEN">GOLDEN HOUR</option>
                  <option value="RAIN">ALPINE RAIN</option>
                  <option value="FOG">MISTY FOG</option>
                  <option value="NIGHT">NIGHT RIDE</option>
                </select>
              </label>
            </div>
            <div class="lobby-create-options">
              <div class="lobby-opt-group" id="lobby-create-mode-row">
                <span>MODE</span>
                <button type="button" class="garage-sub-btn active" data-action="lobby-create-mode" data-payload="FREERIDE">FREERIDE</button>
                <button type="button" class="garage-sub-btn" data-action="lobby-create-mode" data-payload="RACE">DOWNHILL RACE</button>
              </div>
              <div class="lobby-opt-group" id="lobby-create-vis-row">
                <span>VISIBILITY</span>
                <button type="button" class="garage-sub-btn active" data-action="lobby-create-vis" data-payload="public">PUBLIC</button>
                <button type="button" class="garage-sub-btn" data-action="lobby-create-vis" data-payload="private">PRIVATE CODE</button>
              </div>
              <div class="lobby-opt-group" id="lobby-create-max-row">
                <span>SLOTS</span>
                <button type="button" class="garage-sub-btn" data-action="lobby-create-max" data-payload="4">4</button>
                <button type="button" class="garage-sub-btn active" data-action="lobby-create-max" data-payload="8">8</button>
                <button type="button" class="garage-sub-btn" data-action="lobby-create-max" data-payload="12">12</button>
              </div>
              <button type="button" class="ride-btn lobby-create-btn" data-action="lobby-create">CREATE LOBBY <span class="btn-ico">${ICON_NE}</span></button>
            </div>
          </div>

          <div class="lobby-list-head">
            <span>OPEN PUBLIC LOBBIES</span>
            <b id="lobby-open-count">0 ACTIVE</b>
          </div>
          <div id="lobby-list" class="lb-list"></div>
        </div>

        <div id="lobby-room-view" class="hidden">
          <div id="lobby-room-summary"></div>
          <div id="lobby-room-controls" class="lobby-room-controls hidden">
            <label class="lb-name-field">
              <span>MODE</span>
              <select id="lobby-room-mode">
                <option value="FREERIDE">FREERIDE</option>
                <option value="RACE">DOWNHILL RACE</option>
              </select>
            </label>
            <label class="lb-name-field">
              <span>TRAILHEAD</span>
              <select id="lobby-room-trailhead"></select>
            </label>
            <label class="lb-name-field">
              <span>WEATHER</span>
              <select id="lobby-room-weather">
                <option value="DAWN">DAWN</option>
                <option value="GOLDEN">GOLDEN HOUR</option>
                <option value="RAIN">ALPINE RAIN</option>
                <option value="FOG">MISTY FOG</option>
                <option value="NIGHT">NIGHT RIDE</option>
              </select>
            </label>
          </div>
          <div id="lobby-roster" class="lobby-roster"></div>
          <div id="lobby-race-standings" class="lobby-race-standings hidden"></div>
          <div id="lobby-room-actions" class="lobby-room-actions"></div>
          <div class="lobby-chat-card">
            <div class="garage-head">
              <span>LOBBY RADIO</span>
              <b>QUICK CHAT</b>
            </div>
            <div id="lobby-chat-feed" class="lobby-chat-feed"></div>
            <div class="lobby-quick-chats">
              <button type="button" class="garage-sub-btn" data-action="lobby-quick-chat" data-payload="DROP IN!">DROP IN!</button>
              <button type="button" class="garage-sub-btn" data-action="lobby-quick-chat" data-payload="NICE LINE!">NICE LINE!</button>
              <button type="button" class="garage-sub-btn" data-action="lobby-quick-chat" data-payload="WAIT UP!">WAIT UP!</button>
              <button type="button" class="garage-sub-btn" data-action="lobby-quick-chat" data-payload="RACE FROM SUMMIT?">RACE SUMMIT?</button>
            </div>
            <div class="lobby-chat-input-row">
              <input id="lobby-chat-input" type="text" maxlength="80" placeholder="MESSAGE RIDERS…" autocomplete="off" />
              <button type="button" class="garage-sub-btn accent" data-action="lobby-send-chat">SEND</button>
            </div>
          </div>
        </div>
        ${DISCLAIMER_HTML}
      </div>

      <div id="maintenance-lock" class="maintenance-lock hidden" role="dialog" aria-modal="true" aria-labelledby="maint-lock-title"></div>

      <div id="garage-toast" class="garage-toast hidden"></div>

      <div id="drop-overlay" class="drop-overlay hidden">
        <div class="drop-box">
          <span>CUSTOM 3D GARAGE</span>
          <b>DROP BIKE MODEL TO EQUIP</b>
          <small>SUPPORTS .GLB · .GLTF · .OBJ · .FBX</small>
        </div>
      </div>

      <input type="file" id="bike-file-input" accept=".glb,.gltf,.obj,.fbx" class="hidden" />

      <div id="loading" class="loading">
        <span class="wordmark">FREERIDE</span>
        <p>CARVING MT. KOMOREBI…</p>
        <div></div>
      </div>
    `;

    this.fileInput = this.el('bike-file-input') as HTMLInputElement;
    this.fileInput.addEventListener('change', () => {
      const file = this.fileInput.files?.[0];
      if (file && onFileSelected) onFileSelected(file);
      this.fileInput.value = '';
    });

    const riderInput = document.getElementById('lb-rider-name') as HTMLInputElement | null;
    riderInput?.addEventListener('change', () => {
      this.commitRiderNameInput();
      action('rider-name-changed');
    });

    const lbSearchInput = document.getElementById('lb-search-input') as HTMLInputElement | null;
    lbSearchInput?.addEventListener('input', () => {
      this.lbSearch = lbSearchInput.value.trim().toUpperCase();
      this.renderLeaderboard();
    });

    const joinCodeInput = document.getElementById('lobby-join-code') as HTMLInputElement | null;
    joinCodeInput?.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        action('lobby-join-code');
      }
    });

    const chatInput = document.getElementById('lobby-chat-input') as HTMLInputElement | null;
    chatInput?.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        action('lobby-send-chat');
      }
    });

    const roomModeSel = document.getElementById('lobby-room-mode') as HTMLSelectElement | null;
    const roomTrailSel = document.getElementById('lobby-room-trailhead') as HTMLSelectElement | null;
    const roomWeatherSel = document.getElementById('lobby-room-weather') as HTMLSelectElement | null;
    roomModeSel?.addEventListener('change', () => action('lobby-room-config'));
    roomTrailSel?.addEventListener('change', () => action('lobby-room-config'));
    roomWeatherSel?.addEventListener('change', () => action('lobby-room-config'));

    const bindSlider = (id: string, param: 'fov' | 'distance' | 'rollDeg') => {
      const slider = document.getElementById(id) as HTMLInputElement | null;
      slider?.addEventListener('input', () => {
        const val = Number(slider.value);
        this.syncPhotoSliderLabels(param, val);
        onPhotoSlider?.(param, val);
      });
    };
    bindSlider('photo-fov', 'fov');
    bindSlider('photo-zoom', 'distance');
    bindSlider('photo-roll', 'rollDeg');

    this.root.addEventListener('click', e => {
      const button = (e.target as HTMLElement).closest<HTMLElement>('[data-action]');
      if (button) action(button.dataset.action!, button.dataset.payload);
    });

    const touchContainer = this.el('touch-controls');
    const bindHoldButton = (
      btn: HTMLElement,
      onChange: (pressed: boolean) => void,
    ) => {
      const activePointers = new Set<number>();
      const setPressed = (pressed: boolean) => {
        btn.classList.toggle('pressed', pressed);
        onChange(pressed);
      };
      btn.addEventListener('pointerdown', e => {
        e.preventDefault();
        e.stopPropagation();
        activePointers.add(e.pointerId);
        try { btn.setPointerCapture(e.pointerId); } catch {}
        if (activePointers.size === 1) setPressed(true);
      });
      const release = (e: PointerEvent) => {
        e.stopPropagation();
        if (!activePointers.delete(e.pointerId)) return;
        if (activePointers.size === 0) setPressed(false);
      };
      btn.addEventListener('pointerup', release);
      btn.addEventListener('pointercancel', release);
      btn.addEventListener('lostpointercapture', release);
      btn.addEventListener('contextmenu', e => e.preventDefault());
    };

    touchContainer.querySelectorAll<HTMLElement>('[data-touch]').forEach(btn => {
      const key = btn.dataset.touch as VirtualControlKey;
      bindHoldButton(btn, pressed => {
        onTouchControl?.(key, pressed);
      });
    });

    touchContainer.querySelectorAll<HTMLElement>('[data-touch-trick]').forEach(btn => {
      bindHoldButton(btn, pressed => {
        if (pressed) {
          this.touchTrickIndex = (this.touchTrickIndex % 10) + 1;
          onTouchTrick?.(this.touchTrickIndex);
        } else {
          onTouchTrick?.(0);
        }
      });
    });

    this.refreshLeaderboardBadges();
  }

  private syncPhotoSliderLabels(param: 'fov' | 'distance' | 'rollDeg', val: number) {
    if (param === 'fov') this.el('photo-fov-val').textContent = `${Math.round(val)}°`;
    if (param === 'distance') this.el('photo-zoom-val').textContent = `${val.toFixed(1)}M`;
    if (param === 'rollDeg') this.el('photo-roll-val').textContent = `${Math.round(val)}°`;
  }

  setPhotoSliders(fov: number, distance: number, rollDeg: number) {
    (this.el('photo-fov') as HTMLInputElement).value = String(Math.round(fov));
    (this.el('photo-zoom') as HTMLInputElement).value = distance.toFixed(1);
    (this.el('photo-roll') as HTMLInputElement).value = String(Math.round(rollDeg));
    this.syncPhotoSliderLabels('fov', fov);
    this.syncPhotoSliderLabels('distance', distance);
    this.syncPhotoSliderLabels('rollDeg', rollDeg);
  }

  setPhotoUiHidden(hidden: boolean) {
    this.photoUiHidden = hidden;
    this.el('photo-panel').classList.toggle('hidden', hidden);
    this.el('photo-unhide-btn').classList.toggle('hidden', !hidden);
  }

  isPhotoUiHidden(): boolean {
    return this.photoUiHidden;
  }

  setGarageTuning(tuning: GarageTuningState) {
    this.el('garage-class-row').querySelectorAll<HTMLElement>('[data-action="set-bike-class"]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.payload === tuning.bikeClass);
    });
    this.el('garage-susp-row').querySelectorAll<HTMLElement>('[data-action="set-suspension"]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.payload === tuning.suspension);
    });
    this.el('garage-color-row').querySelectorAll<HTMLElement>('[data-action="set-colorway"]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.payload === tuning.colorway);
    });
    const cls = BIKE_CLASS_PRESETS[tuning.bikeClass].label;
    const susp = SUSPENSION_PRESETS[tuning.suspension].label;
    this.el('garage-tuning-sub').textContent = `${cls} · ${susp}`;
  }

  setDailyChallengeStatus(status: DailyChallengeStatus) {
    this.lastChallengeStatus = status;
    const line = document.getElementById('title-daily-line');
    if (line) {
      line.innerHTML = `<span>DAILY CHALLENGE:</span> <b>${escapeHtml(status.def.title)}</b> · ${escapeHtml(status.def.description)} <em>${status.completed ? 'DONE ★' : status.progressText}</em>`;
    }
    const html = renderChallengeHtml(status);
    const pauseCard = document.getElementById('pause-daily-card');
    if (pauseCard) pauseCard.innerHTML = html;
    const lbCard = document.getElementById('lb-daily-card');
    if (lbCard) lbCard.innerHTML = html;
  }

  getRiderNameInput(): string {
    const input = document.getElementById('lb-rider-name') as HTMLInputElement | null;
    if (input && document.activeElement === input) {
      return sanitizeRiderName(input.value);
    }
    return getSavedRiderName();
  }

  commitRiderNameInput(): string {
    const input = document.getElementById('lb-rider-name') as HTMLInputElement | null;
    const saved = input ? saveRiderName(input.value) : getSavedRiderName();
    this.syncRiderNameDisplay(saved);
    return saved;
  }

  syncRiderNameDisplay(overrideValue?: string) {
    const def = getDefaultDeviceName();
    const saved = overrideValue ?? getSavedRiderName();
    const defEl = document.getElementById('lb-default-name');
    if (defEl) defEl.textContent = def;
    const input = document.getElementById('lb-rider-name') as HTMLInputElement | null;
    if (input) {
      input.placeholder = def;
      if (document.activeElement !== input || overrideValue !== undefined) {
        input.value = saved;
      }
    }
  }

  setOverlay(kind: OverlayKind) {
    this.overlay = kind;
    this.clearLbArmed = false;
    this.clearAnalyticsArmed = false;
    this.el('leaderboard-panel').classList.toggle('hidden', kind !== 'leaderboard');
    this.el('analytics-panel').classList.toggle('hidden', kind !== 'analytics');
    this.el('lobby-panel').classList.toggle('hidden', kind !== 'lobby');
    if (kind === 'leaderboard' && this.lastChallengeStatus) {
      this.setDailyChallengeStatus(this.lastChallengeStatus);
    }
  }

  setCreateLobbyMode(mode: LobbyMode) {
    this.createLobbyMode = mode;
    this.el('lobby-create-mode-row').querySelectorAll<HTMLElement>('[data-action="lobby-create-mode"]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.payload === mode);
    });
  }

  setCreateLobbyPublic(isPublic: boolean) {
    this.createLobbyPublic = isPublic;
    this.el('lobby-create-vis-row').querySelectorAll<HTMLElement>('[data-action="lobby-create-vis"]').forEach(btn => {
      btn.classList.toggle('active', (btn.dataset.payload === 'public') === isPublic);
    });
  }

  setCreateLobbyMaxPlayers(maxPlayers: number) {
    this.createLobbyMaxPlayers = maxPlayers;
    this.el('lobby-create-max-row').querySelectorAll<HTMLElement>('[data-action="lobby-create-max"]').forEach(btn => {
      btn.classList.toggle('active', Number(btn.dataset.payload) === maxPlayers);
    });
  }

  toggleLobbyServerPanel() {
    this.lobbyServerPanelOpen = !this.lobbyServerPanelOpen;
    this.el('lobby-server-config').classList.toggle('hidden', !this.lobbyServerPanelOpen);
  }

  getLobbyServerUrlInput(): string {
    return (document.getElementById('lobby-server-url') as HTMLInputElement | null)?.value.trim() ?? '';
  }

  getJoinCodeInput(): string {
    return (document.getElementById('lobby-join-code') as HTMLInputElement | null)?.value.trim().toUpperCase() ?? '';
  }

  getCreateLobbyOptions(defaultWeather: WeatherMode): CreateLobbyOptions {
    const nameEl = document.getElementById('lobby-create-name') as HTMLInputElement | null;
    const trailEl = document.getElementById('lobby-create-trailhead') as HTMLSelectElement | null;
    const weatherEl = document.getElementById('lobby-create-weather') as HTMLSelectElement | null;
    return {
      name: nameEl?.value.trim() ?? '',
      mode: this.createLobbyMode,
      trailheadId: trailEl?.value || 'summit',
      weather: (weatherEl?.value as WeatherMode) || defaultWeather,
      isPublic: this.createLobbyPublic,
      maxPlayers: this.createLobbyMaxPlayers,
    };
  }

  getRoomConfigInputs(): { mode: LobbyMode; trailheadId: string; weather: WeatherMode } {
    const mode = (document.getElementById('lobby-room-mode') as HTMLSelectElement | null)?.value === 'RACE' ? 'RACE' : 'FREERIDE';
    const trailheadId = (document.getElementById('lobby-room-trailhead') as HTMLSelectElement | null)?.value || 'summit';
    const weather = ((document.getElementById('lobby-room-weather') as HTMLSelectElement | null)?.value as WeatherMode) || 'DAWN';
    return { mode, trailheadId, weather };
  }

  consumeLobbyChatInput(): string {
    const el = document.getElementById('lobby-chat-input') as HTMLInputElement | null;
    if (!el) return '';
    const val = el.value.trim();
    el.value = '';
    return val;
  }

  renderLobby(snap: MultiplayerSnapshot) {
    const badgeText = snap.room
      ? `${snap.room.code} · ${snap.room.members.length}/${snap.room.maxPlayers}`
      : snap.transport === 'ws'
        ? 'WS SERVER'
        : snap.transport === 'p2p'
          ? 'P2P CLOUD'
          : 'SYNC…';
    this.el('top-lobby-state').textContent = badgeText;

    const titleSub = document.getElementById('title-lobby-sub');
    if (titleSub) {
      titleSub.textContent = snap.room
        ? `IN ROOM ${snap.room.code} (${snap.room.members.length}/${snap.room.maxPlayers})`
        : snap.transport === 'ws'
          ? `SERVER LIVE · ${snap.lobbies.length} OPEN`
          : `P2P CLOUD · ${snap.lobbies.length} OPEN`;
    }

    const transportEl = this.el('lobby-transport-badge');
    transportEl.textContent = snap.transport === 'ws'
      ? 'DEDICATED SERVER · WS'
      : snap.transport === 'p2p'
        ? 'CLOUD P2P · WEBRTC'
        : snap.transport === 'connecting'
          ? 'CONNECTING…'
          : 'OFFLINE';

    const serverInput = document.getElementById('lobby-server-url') as HTMLInputElement | null;
    if (serverInput && document.activeElement !== serverInput && serverInput.value !== snap.customServerUrl) {
      serverInput.value = snap.customServerUrl;
    }

    const errEl = this.el('lobby-error-banner');
    if (snap.error) {
      errEl.textContent = snap.error;
      errEl.classList.remove('hidden');
    } else {
      errEl.classList.add('hidden');
    }

    const inRoom = Boolean(snap.room);
    this.el('lobby-browser-view').classList.toggle('hidden', inRoom);
    this.el('lobby-room-view').classList.toggle('hidden', !inRoom);

    if (!snap.room) {
      this.el('lobby-open-count').textContent = snap.loadingLobbies
        ? 'SCANNING…'
        : `${snap.lobbies.length} OPEN`;
      const listEl = this.el('lobby-list');
      if (snap.loadingLobbies && snap.lobbies.length === 0) {
        listEl.innerHTML = `<div class="lb-empty"><b>SCANNING MT. KOMOREBI…</b><span>Checking open lobbies.</span></div>`;
        return;
      }
      if (snap.lobbies.length === 0) {
        listEl.innerHTML = `<div class="lb-empty"><b>NO PUBLIC LOBBIES OPEN</b><span>Create a room above and share your 6-character code, or open a public session for riders to join.</span></div>`;
        return;
      }
      listEl.innerHTML = snap.lobbies.map(room => {
        const lmName = this.worldLandmarks.find(l => l.id === room.trailheadId)?.name ?? room.trailheadId.toUpperCase();
        const full = room.playerCount >= room.maxPlayers;
        return `
          <div class="lobby-list-row">
            <div class="lobby-list-main">
              <b>${escapeHtml(room.name)} <em>${escapeHtml(room.code)}</em></b>
              <span>HOST ${escapeHtml(room.hostName)} · ${room.mode} · ${escapeHtml(lmName)} · ${room.weather}${room.started ? ' · IN PROGRESS' : ''}</span>
            </div>
            <div class="lobby-list-right">
              <span class="lobby-slots">${room.playerCount}/${room.maxPlayers}</span>
              <button type="button" class="garage-sub-btn accent" data-action="lobby-join-id" data-payload="${escapeHtml(room.code)}" ${full ? 'disabled' : ''}>${full ? 'FULL' : 'JOIN'}</button>
            </div>
          </div>
        `;
      }).join('');
      return;
    }

    const room = snap.room;
    const isHost = room.hostPeerId === snap.myPeerId;
    const me = room.members.find(m => m.peerId === snap.myPeerId);
    const lmName = this.worldLandmarks.find(l => l.id === room.trailheadId)?.name ?? room.trailheadId.toUpperCase();

    this.el('lobby-room-summary').innerHTML = `
      <div class="lobby-room-banner">
        <div>
          <span class="auth-badge">${room.isPublic ? 'PUBLIC ROOM' : 'PRIVATE ROOM'} · ${room.mode} · ${room.weather}</span>
          <h3>${escapeHtml(room.name)}</h3>
          <small>TRAILHEAD: ${escapeHtml(lmName)} · ${room.members.length}/${room.maxPlayers} RIDERS${snap.transport === 'p2p' ? ` · ${snap.connectedPeers} P2P LINKS` : ''}</small>
        </div>
        <div class="lobby-code-box">
          <span>ROOM CODE</span>
          <b>${escapeHtml(room.code)}</b>
          <button type="button" class="garage-sub-btn" data-action="lobby-copy-code" data-payload="${escapeHtml(room.code)}">COPY CODE</button>
        </div>
      </div>
    `;

    const controlsEl = this.el('lobby-room-controls');
    controlsEl.classList.toggle('hidden', !isHost);
    if (isHost) {
      const modeSel = document.getElementById('lobby-room-mode') as HTMLSelectElement | null;
      const trailSel = document.getElementById('lobby-room-trailhead') as HTMLSelectElement | null;
      const weatherSel = document.getElementById('lobby-room-weather') as HTMLSelectElement | null;
      if (modeSel && document.activeElement !== modeSel) modeSel.value = room.mode;
      if (trailSel && document.activeElement !== trailSel) trailSel.value = room.trailheadId;
      if (weatherSel && document.activeElement !== weatherSel) weatherSel.value = room.weather;
    }

    this.el('lobby-roster').innerHTML = room.members.map(m => {
      const swatch = COLORWAY_PRESETS[m.colorway]?.swatchCss ?? '#e97b45';
      const isSelf = m.peerId === snap.myPeerId;
      const memberIsHost = m.peerId === room.hostPeerId || m.isHost;
      return `
        <div class="lobby-member-row ${isSelf ? 'is-self' : ''}">
          <i class="lobby-swatch" style="background:${swatch}"></i>
          <div class="lobby-member-info">
            <b>${escapeHtml(m.name)}${isSelf ? '<em class="lb-self-badge">YOU</em>' : ''}${memberIsHost ? '<em class="lb-daily-badge">HOST</em>' : ''}</b>
            <span>${escapeHtml(m.bike)} · ${m.colorway}</span>
          </div>
          <span class="lobby-ready-tag ${m.ready ? 'ready' : ''}">${memberIsHost ? 'HOST' : m.ready ? 'READY' : 'WAITING'}</span>
        </div>
      `;
    }).join('');

    const raceEl = this.el('lobby-race-standings');
    if (room.mode === 'RACE' && snap.raceFinishes.length > 0) {
      raceEl.classList.remove('hidden');
      raceEl.innerHTML = `
        <div class="garage-head"><span>VALLEY RACE FINISHES</span><b>${snap.raceFinishes.length} FINISHED</b></div>
        ${snap.raceFinishes.map((f, idx) => `
          <div class="lobby-finish-row">
            <b>#${idx + 1} ${escapeHtml(f.name)}</b>
            <span>${formatSplitClock(f.finishSec)}</span>
          </div>
        `).join('')}
      `;
    } else {
      raceEl.classList.add('hidden');
      raceEl.innerHTML = '';
    }

    const startLabel = room.mode === 'RACE'
      ? (room.started ? 'RESTART RACE' : 'START RACE')
      : (room.started ? 'RE-DROP SESSION' : 'START DROP-IN');
    this.el('lobby-room-actions').innerHTML = `
      ${!isHost ? `<button type="button" class="garage-sub-btn ${me?.ready ? 'active' : ''}" data-action="lobby-toggle-ready">${me?.ready ? 'READY ★' : 'READY UP'}</button>` : ''}
      ${isHost ? `<button type="button" class="ride-btn lobby-start-btn" data-action="lobby-start">${startLabel} <span class="btn-ico">${ICON_NE}</span></button>` : `<span class="lobby-wait-note">WAITING FOR HOST TO LAUNCH…</span>`}
      <button type="button" class="garage-sub-btn danger" data-action="lobby-leave">LEAVE LOBBY</button>
    `;

    const feedEl = this.el('lobby-chat-feed');
    if (snap.chat.length === 0) {
      feedEl.innerHTML = `<div class="lobby-chat-empty">Use radio buttons or type below to coordinate your line.</div>`;
    } else {
      feedEl.innerHTML = snap.chat.map(c =>
        `<div class="lobby-chat-line"><b>${escapeHtml(c.name)}</b><span>${escapeHtml(c.text)}</span></div>`
      ).join('');
      feedEl.scrollTop = feedEl.scrollHeight;
    }
  }

  setOwnerSignedIn(signedIn: boolean) {
    this.ownerSignedIn = signedIn;
    this.el('lb-clear-btn').classList.toggle('hidden', !signedIn);
    this.el('top-analytics-state').textContent = this.analyticsMaintenanceMode
      ? 'MAINT'
      : (signedIn ? 'OPEN' : 'OWNER');
  }

  setLeaderboardSort(sort: LeaderboardSort) {
    this.lbSort = sort;
    this.clearLbArmed = false;
    const buttons = this.el('lb-sort-row').querySelectorAll<HTMLElement>('[data-action="lb-sort"]');
    buttons.forEach(btn => btn.classList.toggle('active', btn.dataset.payload === sort));
  }

  setLeaderboardFilter(filter: 'ALL' | 'TODAY' | 'DESKTOP' | 'MOBILE' | 'TABLET') {
    this.lbFilter = filter;
    const buttons = this.el('lb-filter-row').querySelectorAll<HTMLElement>('[data-action="lb-filter"]');
    buttons.forEach(btn => btn.classList.toggle('active', btn.dataset.payload === filter));
  }

  getLeaderboardSort(): LeaderboardSort {
    return this.lbSort;
  }

  setCurrentRunId(runId: string) {
    this.currentRunId = runId;
  }

  setLeaderboardLoading(loading: boolean) {
    this.lbLoading = loading;
  }

  setLeaderboardEntries(entries: LeaderboardEntry[]) {
    this.lbEntries = entries;
    if (this.lbSort === 'score') {
      const maxScore = entries.reduce((m, e) => Math.max(m, e.score), 0);
      this.setTopGlobalScore(maxScore);
    } else if (entries.length > 0) {
      const maxScore = entries.reduce((m, e) => Math.max(m, e.score), this.topScoreCache);
      this.setTopGlobalScore(maxScore);
    }
  }

  setLeaderboardSyncStatus(note: string) {
    const el = document.getElementById('lb-sync-note');
    if (el) el.textContent = note;
  }

  setTopGlobalScore(score: number) {
    this.topScoreCache = Math.max(0, Math.round(score));
    this.refreshLeaderboardBadges();
  }

  armClearLeaderboard(): boolean {
    if (!this.clearLbArmed) {
      this.clearLbArmed = true;
      this.el('lb-clear-btn').textContent = 'CONFIRM CLEAR?';
      return false;
    }
    this.clearLbArmed = false;
    this.el('lb-clear-btn').textContent = 'CLEAR GLOBAL BOARD';
    return true;
  }

  armClearAnalytics(): boolean {
    if (!this.clearAnalyticsArmed) {
      this.clearAnalyticsArmed = true;
      const btn = document.getElementById('analytics-reset-btn');
      if (btn) btn.textContent = 'CONFIRM RESET?';
      return false;
    }
    this.clearAnalyticsArmed = false;
    return true;
  }

  setAnalyticsLoading(loading: boolean) {
    this.analyticsLoading = loading;
  }

  setAnalyticsSampleLimit(limitCount: number) {
    this.analyticsSampleLimit = Math.min(500, Math.max(250, limitCount));
  }

  getAnalyticsSampleLimit(): number {
    return this.analyticsSampleLimit;
  }

  setAnalyticsLive(live: boolean) {
    this.analyticsLive = live;
  }

  setAnalyticsEventFilter(filter: TelemetryEventType | 'ALL') {
    this.analyticsEventFilter = filter;
  }

  getMaintenanceMessageInput(fallback: string): string {
    const input = document.getElementById('analytics-maint-msg') as HTMLInputElement | null;
    if (!input) return fallback;
    const clean = input.value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 140);
    return clean || fallback;
  }

  setAnalyticsAuthError(message: string, code = '') {
    this.analyticsAuthError = message;
    this.analyticsAuthErrorCode = code;
  }

  setAnalyticsSigningIn(signingIn: boolean) {
    this.analyticsSigningIn = signingIn;
  }

  isAnalyticsSigningIn(): boolean {
    return this.analyticsSigningIn;
  }

  refreshLeaderboardBadges() {
    this.el('top-lb-best').textContent = String(this.topScoreCache);
    this.el('title-lb-sub').textContent = this.topScoreCache > 0
      ? `GLOBAL TOP ${this.topScoreCache}`
      : 'GLOBAL BOARD';
  }

  renderLeaderboard(state?: { score: number; bestAirM: number; topSpeedKmh: number; distanceKm: number }) {
    this.refreshLeaderboardBadges();
    this.el('lb-clear-btn').classList.toggle('hidden', !this.ownerSignedIn);
    if (state) {
      this.el('lb-cur-score').textContent = String(Math.round(state.score));
      this.el('lb-cur-air').textContent = `${state.bestAirM.toFixed(1)} M`;
      this.el('lb-cur-speed').textContent = `${Math.round(state.topSpeedKmh)} KM/H`;
      this.el('lb-cur-dist').textContent = `${state.distanceKm.toFixed(2)} KM`;
    }

    const selfIndex = this.currentRunId
      ? this.lbEntries.findIndex(entry => entry.id === this.currentRunId)
      : -1;
    const rankWrap = document.getElementById('lb-cur-rank-wrap');
    const rankEl = document.getElementById('lb-cur-rank');
    if (rankWrap && rankEl) {
      rankWrap.classList.toggle('hidden', selfIndex < 0);
      if (selfIndex >= 0) rankEl.textContent = `#${selfIndex + 1}`;
    }

    const listEl = this.el('lb-list');
    this.el('lb-clear-btn').textContent = this.clearLbArmed ? 'CONFIRM CLEAR?' : 'CLEAR GLOBAL BOARD';

    if (this.lbLoading && this.lbEntries.length === 0) {
      listEl.innerHTML = `
        <div class="lb-empty">
          <b>SYNCING GLOBAL LEADERBOARD…</b>
          <span>Loading freeride runs across all devices.</span>
        </div>
      `;
      return;
    }

    const summaryEl = document.getElementById('lb-summary-strip');
    if (this.lbEntries.length === 0) {
      if (summaryEl) {
        summaryEl.classList.add('hidden');
        summaryEl.innerHTML = '';
      }
      listEl.innerHTML = `
        <div class="lb-empty">
          <b>NO RUNS RECORDED YET</b>
          <span>Drop into Mt. Komorebi on any device and ride—runs automatically save to the global board.</span>
        </div>
      `;
      return;
    }

    const todayKey = getUtcDayKey();
    const filteredRows = this.lbEntries
      .map((entry, idx) => ({ entry, globalRank: idx + 1 }))
      .filter(({ entry }) => {
        if (this.lbFilter === 'TODAY' && entry.dailyBadgeDay !== todayKey) return false;
        if (this.lbFilter !== 'ALL' && this.lbFilter !== 'TODAY' && entry.deviceTag !== this.lbFilter) return false;
        if (this.lbSearch) {
          const hay = `${entry.riderName} ${entry.bike} ${entry.weather}`.toUpperCase();
          if (!hay.includes(this.lbSearch)) return false;
        }
        return true;
      });

    if (summaryEl) {
      const topScore = this.lbEntries.reduce((m, e) => Math.max(m, e.score), 0);
      const topAir = this.lbEntries.reduce((m, e) => Math.max(m, e.bestAirM), 0);
      const topSpeed = this.lbEntries.reduce((m, e) => Math.max(m, e.topSpeedKmh), 0);
      const countText = filteredRows.length === this.lbEntries.length
        ? `<b>${this.lbEntries.length}</b> RIDERS`
        : `<b>${filteredRows.length}</b> / ${this.lbEntries.length} RIDERS`;
      summaryEl.classList.remove('hidden');
      summaryEl.innerHTML = `
        <span>${countText}</span>
        <span>TOP STYLE <b>${topScore}</b></span>
        <span>BEST AIR <b>${topAir.toFixed(1)}M</b></span>
        <span>PEAK SPEED <b>${topSpeed} KM/H</b></span>
      `;
    }

    if (filteredRows.length === 0) {
      listEl.innerHTML = `
        <div class="lb-empty">
          <b>NO MATCHING RUNS</b>
          <span>Clear your filter or search query to view all ${this.lbEntries.length} recorded riders.</span>
        </div>
      `;
      return;
    }

    listEl.innerHTML = filteredRows.map(({ entry, globalRank }) => {
      const isSelf = Boolean(this.currentRunId && entry.id === this.currentRunId);
      const rowClasses = [
        'lb-row',
        globalRank <= 3 ? `top-${globalRank}` : '',
        isSelf ? 'is-self' : '',
        this.ownerSignedIn ? 'has-owner-del' : '',
      ].filter(Boolean).join(' ');
      return `
        <div class="${rowClasses}">
          <div class="lb-rank">#${globalRank}</div>
          <div class="lb-rider">
            <b>${escapeHtml(entry.riderName)}${isSelf ? '<em class="lb-self-badge">YOU</em>' : ''}${entry.dailyBadgeDay === todayKey ? '<em class="lb-daily-badge">DAILY ★</em>' : ''}</b>
            <span>${escapeHtml(entry.bike)} · ${entry.weather} · ${entry.deviceTag} · ${formatRunTimestamp(entry.updatedAt || entry.createdAt)}</span>
          </div>
          <div class="lb-metric"><span>STYLE</span><b>${entry.score}</b></div>
          <div class="lb-metric"><span>AIR</span><b>${entry.bestAirM.toFixed(1)}M</b></div>
          <div class="lb-metric"><span>SPEED</span><b>${entry.topSpeedKmh}</b></div>
          <div class="lb-metric"><span>DIST</span><b>${entry.distanceKm.toFixed(2)}KM</b></div>
          <div class="lb-metric"><span>SPOTS</span><b>${entry.landmarks}/${entry.totalLandmarks}</b></div>
          ${this.ownerSignedIn ? `<button type="button" class="garage-sub-btn danger lb-del-btn" data-action="delete-leaderboard-entry" data-payload="${escapeHtml(entry.id)}" title="Remove leaderboard entry">DEL</button>` : ''}
        </div>
      `;
    }).join('');
  }

  private renderMaintenanceGearsSvg(): string {
    const renderGearTeeth = (count: number, innerR: number, outerR: number, halfSpanDeg: number) => {
      let paths = '';
      for (let i = 0; i < count; i++) {
        const deg = (i * 360) / count;
        const a0 = ((deg - halfSpanDeg) * Math.PI) / 180;
        const a1 = ((deg + halfSpanDeg) * Math.PI) / 180;
        const a2 = ((deg + halfSpanDeg * 0.65) * Math.PI) / 180;
        const a3 = ((deg - halfSpanDeg * 0.65) * Math.PI) / 180;
        const x0 = (Math.cos(a0) * innerR).toFixed(2);
        const y0 = (Math.sin(a0) * innerR).toFixed(2);
        const x1 = (Math.cos(a3) * outerR).toFixed(2);
        const y1 = (Math.sin(a3) * outerR).toFixed(2);
        const x2 = (Math.cos(a2) * outerR).toFixed(2);
        const y2 = (Math.sin(a2) * outerR).toFixed(2);
        const x3 = (Math.cos(a1) * innerR).toFixed(2);
        const y3 = (Math.sin(a1) * innerR).toFixed(2);
        paths += `<polygon points="${x0},${y0} ${x1},${y1} ${x2},${y2} ${x3},${y3}"/>`;
      }
      return paths;
    };

    return `
      <div class="maint-gears" aria-hidden="true">
        <svg viewBox="0 0 156 120" width="156" height="120">
          <g transform="translate(58,60)">
            <g class="gear-spin gear-cw">
              <g fill="#f5b755">${renderGearTeeth(12, 26, 34, 9)}</g>
              <circle r="27" fill="#f5b755"/>
              <circle r="17" fill="#102d28"/>
              <circle r="10" fill="#f5b755"/>
              <circle r="5" fill="#0c211d"/>
              <rect x="-20" y="-2.5" width="40" height="5" fill="#f5b755"/>
              <rect x="-2.5" y="-20" width="5" height="40" fill="#f5b755"/>
            </g>
          </g>
          <g transform="translate(107,36)">
            <g class="gear-spin gear-ccw">
              <g fill="#e97843">${renderGearTeeth(9, 19, 26, 11)}</g>
              <circle r="20" fill="#e97843"/>
              <circle r="12" fill="#102d28"/>
              <circle r="7" fill="#e97843"/>
              <circle r="3.5" fill="#0c211d"/>
              <rect x="-14" y="-2" width="28" height="4" fill="#e97843"/>
              <rect x="-2" y="-14" width="4" height="28" fill="#e97843"/>
            </g>
          </g>
          <g transform="translate(101,86)">
            <g class="gear-spin gear-fast-cw">
              <g fill="#fff3d4">${renderGearTeeth(8, 15, 22, 12)}</g>
              <circle r="16" fill="#fff3d4"/>
              <circle r="9" fill="#102d28"/>
              <circle r="4" fill="#fff3d4"/>
            </g>
          </g>
        </svg>
      </div>
    `;
  }

  private renderMaintenanceLock(analytics: AnalyticsEngine) {
    const lockEl = this.el('maintenance-lock');
    const active = analytics.isMaintenanceMode();
    lockEl.classList.toggle('hidden', !active);
    if (!active) {
      lockEl.innerHTML = '';
      return;
    }

    const signedInEmail = analytics.getSignedInEmail();
    lockEl.innerHTML = `
      <div class="maintenance-lock-card">
        <div class="maint-brand">FREERIDE</div>
        ${this.renderMaintenanceGearsSvg()}
        <div class="auth-badge">MAINTENANCE MODE ACTIVE</div>
        <h2 id="maint-lock-title" class="maint-title">${escapeHtml(analytics.getMaintenanceMessage())}</h2>
        <p class="auth-copy maint-copy">
          Play is paused across all devices, users, and sessions until maintenance is turned off.
        </p>
        ${signedInEmail ? `
          <div class="maint-owner-bar">
            <span class="maint-owner-tag">OWNER VERIFIED · ${escapeHtml(signedInEmail)}</span>
            <div class="analytics-topbar-actions">
              <button type="button" class="ride-btn" data-action="analytics-toggle-maintenance">TURN OFF MAINTENANCE <span class="btn-ico">${ICON_NE}</span></button>
              <button type="button" class="garage-sub-btn" data-action="open-analytics">ANALYTICS</button>
            </div>
          </div>
        ` : `
          <div class="maint-owner-footer">
            <small class="auth-footnote">Service will resume automatically once maintenance ends.</small>
            <button type="button" class="garage-sub-btn" data-action="open-analytics">OWNER ACCESS</button>
          </div>
        `}
      </div>
    `;
  }

  renderAnalytics(analytics: AnalyticsEngine, aggregate?: AnalyticsAggregate | null) {
    const signedInEmail = analytics.getSignedInEmail();
    this.analyticsMaintenanceMode = analytics.isMaintenanceMode();
    this.setOwnerSignedIn(Boolean(signedInEmail));
    this.renderMaintenanceLock(analytics);

    const body = this.el('analytics-body');
    const host = typeof window !== 'undefined' ? window.location.hostname : '';
    const isUnauthorizedDomain = this.analyticsAuthErrorCode === 'auth/unauthorized-domain';
    const isPopupClosed = this.analyticsAuthErrorCode === 'auth/popup-closed-by-user' || this.analyticsAuthErrorCode === 'auth/popup-blocked';
    const appHref = typeof window !== 'undefined' ? window.location.href : '';
    const settingsUrl = getFirebaseAuthSettingsUrl();
    const authErrorHtml = this.analyticsAuthError ? `
      <div class="auth-error">
        <div>${escapeHtml(this.analyticsAuthError)}</div>
        ${isUnauthorizedDomain ? `
          <div class="auth-error-actions">
            ${host ? `<button type="button" class="garage-sub-btn accent" data-action="copy-auth-domain" data-payload="${escapeHtml(host)}">COPY ${escapeHtml(host.toUpperCase())}</button>` : ''}
            <a class="garage-sub-btn" href="${escapeHtml(settingsUrl)}" target="_blank" rel="noopener noreferrer">OPEN FIREBASE AUTH DOMAINS ${ICON_NE}</a>
          </div>
        ` : ''}
        ${isPopupClosed && appHref ? `
          <div class="auth-error-actions">
            <a class="garage-sub-btn accent" href="${escapeHtml(appHref)}" target="_blank" rel="noopener noreferrer">OPEN APP IN NEW TAB ${ICON_NE}</a>
          </div>
        ` : ''}
      </div>
    ` : '';

    if (!signedInEmail) {
      body.innerHTML = `
        <div class="analytics-auth">
          <div class="auth-badge">OWNER GOOGLE SIGN-IN ONLY</div>
          <p class="auth-copy">
            Access to the global ride analytics engine and maintenance mode switch is strictly locked to the project owner Google account.
          </p>
          ${authErrorHtml}
          <button type="button" class="ride-btn" data-action="analytics-google-signin" ${this.analyticsSigningIn ? 'disabled' : ''}>${this.analyticsSigningIn ? 'WAITING FOR GOOGLE SIGN-IN…' : `SIGN IN WITH GOOGLE (OWNER) <span class="btn-ico">${ICON_NE}</span>`}</button>
          <small class="auth-footnote">All visitor sessions and runs automatically log write-only telemetry across every device; only your verified Google account can read telemetry or toggle maintenance mode.</small>
        </div>
      `;
      return;
    }

    const maintBannerHtml = this.analyticsMaintenanceMode ? `
      <div class="analytics-maintenance analytics-maint-inline">
        ${this.renderMaintenanceGearsSvg()}
        <div class="auth-badge">MAINTENANCE MODE · ON</div>
        <h3 class="maint-title">${escapeHtml(analytics.getMaintenanceMessage())}</h3>
        <p class="auth-copy maint-copy">
          All devices, users, and sessions are currently stopped from playing until you turn Maintenance Mode off.
        </p>
        <div class="analytics-topbar-actions">
          <button type="button" class="ride-btn" data-action="analytics-toggle-maintenance">TURN OFF MAINTENANCE MODE <span class="btn-ico">${ICON_NE}</span></button>
        </div>
      </div>
    ` : '';

    if (this.analyticsLoading && !aggregate) {
      body.innerHTML = `
        ${maintBannerHtml}
        <div class="analytics-auth">
          <div class="auth-badge">SIGNED IN · ${escapeHtml(signedInEmail)}</div>
          <p class="auth-copy">Loading cross-device telemetry from Firestore…</p>
        </div>
      `;
      return;
    }

    const snap = aggregate ?? analytics.getCachedAggregate();
    if (!snap) {
      body.innerHTML = `
        ${maintBannerHtml}
        <div class="analytics-auth">
          <div class="auth-badge">SIGNED IN · ${escapeHtml(signedInEmail)}</div>
          ${this.analyticsAuthError ? `<div class="auth-error">${escapeHtml(this.analyticsAuthError)}</div>` : ''}
          <div class="analytics-topbar-actions">
            <button type="button" class="ride-btn" data-action="analytics-refresh">LOAD GLOBAL TELEMETRY <span class="btn-ico">${ICON_NE}</span></button>
            <button type="button" class="garage-sub-btn ${this.analyticsMaintenanceMode ? 'active' : ''}" data-action="analytics-toggle-maintenance">${this.analyticsMaintenanceMode ? 'TURN OFF MAINTENANCE' : 'ENABLE MAINTENANCE MODE'}</button>
          </div>
        </div>
      `;
      return;
    }

    const totalCam = Math.max(1, snap.cameraCounts.fpv + snap.cameraCounts.chase + snap.cameraCounts.wide);
    const totalWeather = Math.max(
      1,
      snap.weatherCounts.DAWN +
        snap.weatherCounts.GOLDEN +
        snap.weatherCounts.RAIN +
        snap.weatherCounts.FOG +
        snap.weatherCounts.NIGHT,
    );
    const totalDevices = Math.max(1, snap.deviceBreakdown.DESKTOP + snap.deviceBreakdown.MOBILE + snap.deviceBreakdown.TABLET);

    const topTricks = Object.entries(snap.tricksByName).sort((a, b) => b[1] - a[1]).slice(0, 5);
    const maxTrickCount = Math.max(1, topTricks[0]?.[1] ?? 1);

    const topBikes = Object.entries(snap.bikeUsage).sort((a, b) => b[1] - a[1]).slice(0, 4);
    const maxBikeCount = Math.max(1, topBikes[0]?.[1] ?? 1);

    const topLandmarks = Object.entries(snap.landmarksDiscovered).sort((a, b) => b[1] - a[1]).slice(0, 5);
    const maxLandmarkCount = Math.max(1, topLandmarks[0]?.[1] ?? 1);

    const dayEntries = Object.entries(snap.dailyActivity).sort((a, b) => a[0].localeCompare(b[0])).slice(-7);
    const maxDayDropIns = Math.max(1, ...dayEntries.map(([, v]) => v.dropIns + v.sessions));

    const maintMsg = escapeHtml(analytics.getMaintenanceMessage());
    const countLabel = snap.totalCloudEvents > snap.loadedEvents
      ? `${snap.loadedEvents} / ${snap.totalCloudEvents} EVENTS`
      : `${snap.loadedEvents} EVENTS`;
    const canExpandSample = this.analyticsSampleLimit < 500 && snap.totalCloudEvents > snap.loadedEvents;

    body.innerHTML = `
      ${maintBannerHtml}
      ${this.analyticsAuthError ? `<div class="auth-error" style="margin-bottom:10px">${escapeHtml(this.analyticsAuthError)}</div>` : ''}
      <div class="analytics-topbar">
        <div>
          <span class="auth-badge">OWNER VERIFIED · ${escapeHtml(signedInEmail)}${this.analyticsLive ? ' · LIVE' : ''}</span>
          <small>${snap.source} TELEMETRY · ${countLabel} · ${snap.uniqueSessions} UNIQUE SESSIONS · SINCE ${new Date(snap.firstSeenAt).toLocaleDateString().toUpperCase()}</small>
        </div>
        <div class="analytics-topbar-actions">
          <button class="garage-sub-btn" data-action="analytics-refresh">REFRESH</button>
          ${canExpandSample ? '<button class="garage-sub-btn" data-action="analytics-load-more">LOAD 500</button>' : ''}
          <button class="garage-sub-btn ${this.analyticsMaintenanceMode ? 'active' : ''}" data-action="analytics-toggle-maintenance">MAINTENANCE: ${this.analyticsMaintenanceMode ? 'ON' : 'OFF'}</button>
          <button class="garage-sub-btn accent" data-action="analytics-export">EXPORT JSON</button>
          <button class="garage-sub-btn danger" id="analytics-reset-btn" data-action="analytics-reset">${this.clearAnalyticsArmed ? 'CONFIRM RESET?' : 'RESET DATA'}</button>
          <button class="garage-sub-btn" data-action="analytics-signout">SIGN OUT</button>
        </div>
      </div>
      <div class="analytics-maint-row">
        <label class="lb-name-field">
          <span>MAINTENANCE BANNER MESSAGE (SYNCED GLOBALLY)</span>
          <input id="analytics-maint-msg" type="text" maxlength="140" value="${maintMsg}" placeholder="Gears are turning, we are currently doing maintenance" autocomplete="off" />
        </label>
        <button class="garage-sub-btn" data-action="analytics-save-maint-msg">SAVE MSG</button>
      </div>

      <div class="kpi-grid">
        <div class="kpi-card"><span>SESSIONS</span><b>${snap.totalSessions}</b></div>
        <div class="kpi-card"><span>DROP-INS</span><b>${snap.totalDropIns}</b></div>
        <div class="kpi-card"><span>RIDE TIME</span><b>${formatDuration(snap.totalRideSeconds)}</b></div>
        <div class="kpi-card"><span>DISTANCE</span><b>${snap.totalDistanceKm.toFixed(2)} KM</b></div>
        <div class="kpi-card"><span>PEAK SPEED</span><b>${snap.peakSpeedKmh} KM/H</b></div>
        <div class="kpi-card"><span>BIGGEST AIR</span><b>${snap.biggestAirM.toFixed(1)} M</b></div>
        <div class="kpi-card"><span>TRICKS / DROP</span><b>${(snap.totalTricks / Math.max(1, snap.totalDropIns)).toFixed(1)}</b></div>
        <div class="kpi-card"><span>AVG FPS</span><b>${snap.avgFps} FPS</b></div>
      </div>

      <div class="analytics-split">
        <div class="analytics-card">
          <div class="analytics-card-head">DEVICES, CAMERA &amp; WEATHER</div>
          <div class="mix-row"><span>DESKTOP</span><div class="mix-track"><i style="width:${Math.round((snap.deviceBreakdown.DESKTOP / totalDevices) * 100)}%"></i></div><b>${snap.deviceBreakdown.DESKTOP}</b></div>
          <div class="mix-row"><span>MOBILE</span><div class="mix-track"><i style="width:${Math.round((snap.deviceBreakdown.MOBILE / totalDevices) * 100)}%"></i></div><b>${snap.deviceBreakdown.MOBILE}</b></div>
          <div class="mix-row"><span>TABLET</span><div class="mix-track"><i style="width:${Math.round((snap.deviceBreakdown.TABLET / totalDevices) * 100)}%"></i></div><b>${snap.deviceBreakdown.TABLET}</b></div>
          <div class="mix-divider"></div>
          <div class="mix-row"><span>1ST PERSON</span><div class="mix-track"><i style="width:${Math.round((snap.cameraCounts.fpv / totalCam) * 100)}%"></i></div><b>${Math.round((snap.cameraCounts.fpv / totalCam) * 100)}%</b></div>
          <div class="mix-row"><span>CHASE CAM</span><div class="mix-track"><i style="width:${Math.round((snap.cameraCounts.chase / totalCam) * 100)}%"></i></div><b>${Math.round((snap.cameraCounts.chase / totalCam) * 100)}%</b></div>
          <div class="mix-row"><span>WIDE CAM</span><div class="mix-track"><i style="width:${Math.round((snap.cameraCounts.wide / totalCam) * 100)}%"></i></div><b>${Math.round((snap.cameraCounts.wide / totalCam) * 100)}%</b></div>
          <div class="mix-divider"></div>
          <div class="mix-row"><span>DAWN</span><div class="mix-track"><i style="width:${Math.round((snap.weatherCounts.DAWN / totalWeather) * 100)}%"></i></div><b>${Math.round((snap.weatherCounts.DAWN / totalWeather) * 100)}%</b></div>
          <div class="mix-row"><span>GOLDEN</span><div class="mix-track"><i style="width:${Math.round((snap.weatherCounts.GOLDEN / totalWeather) * 100)}%"></i></div><b>${Math.round((snap.weatherCounts.GOLDEN / totalWeather) * 100)}%</b></div>
          <div class="mix-row"><span>RAIN</span><div class="mix-track"><i style="width:${Math.round((snap.weatherCounts.RAIN / totalWeather) * 100)}%"></i></div><b>${Math.round((snap.weatherCounts.RAIN / totalWeather) * 100)}%</b></div>
          <div class="mix-row"><span>FOG</span><div class="mix-track"><i style="width:${Math.round((snap.weatherCounts.FOG / totalWeather) * 100)}%"></i></div><b>${Math.round((snap.weatherCounts.FOG / totalWeather) * 100)}%</b></div>
          <div class="mix-row"><span>NIGHT</span><div class="mix-track"><i style="width:${Math.round((snap.weatherCounts.NIGHT / totalWeather) * 100)}%"></i></div><b>${Math.round((snap.weatherCounts.NIGHT / totalWeather) * 100)}%</b></div>
          <div class="mix-meta">TOTAL STYLE ${snap.totalStylePoints} PTS · CRASHES ${snap.totalCrashes} (${(snap.totalCrashes / Math.max(1, snap.totalDropIns)).toFixed(2)}/DROP) · AVG RIDE ${formatDuration(snap.totalRideSeconds / Math.max(1, snap.uniqueSessions))}</div>
        </div>

        <div class="analytics-card">
          <div class="analytics-card-head">DAILY ACTIVITY (LAST 7 DAYS)</div>
          ${dayEntries.length === 0
            ? '<div class="analytics-empty">No daily buckets yet.</div>'
            : `<div class="day-bars">
                ${dayEntries.map(([day, val]) => {
                  const total = val.dropIns + val.sessions;
                  const pct = Math.max(12, Math.round((total / maxDayDropIns) * 100));
                  return `
                    <div class="day-col" title="${day}: ${val.sessions} sessions, ${val.dropIns} drop-ins, ${val.distanceKm.toFixed(2)} km">
                      <div class="day-bar-wrap"><i style="height:${pct}%"></i></div>
                      <b>${val.dropIns}</b>
                      <span>${day.slice(5)}</span>
                    </div>
                  `;
                }).join('')}
              </div>`
          }
        </div>
      </div>

      <div class="analytics-split">
        <div class="analytics-card">
          <div class="analytics-card-head">TOP TRICKS LANDED (${snap.totalTricks} TOTAL)</div>
          ${topTricks.length === 0
            ? '<div class="analytics-empty">Land aerial tricks to populate trick telemetry.</div>'
            : topTricks.map(([name, count]) => `
                <div class="mix-row"><span>${escapeHtml(name)}</span><div class="mix-track"><i style="width:${Math.round((count / maxTrickCount) * 100)}%"></i></div><b>${count}</b></div>
              `).join('')
          }
        </div>

        <div class="analytics-card">
          <div class="analytics-card-head">BIKE FLEET &amp; LANDMARKS</div>
          ${topBikes.map(([bike, count]) => `
            <div class="mix-row"><span>${escapeHtml(bike)}</span><div class="mix-track"><i style="width:${Math.round((count / maxBikeCount) * 100)}%"></i></div><b>${count}</b></div>
          `).join('')}
          ${topLandmarks.length > 0 ? '<div class="mix-divider"></div>' : ''}
          ${topLandmarks.map(([lm, count]) => `
            <div class="mix-row"><span>${escapeHtml(lm)}</span><div class="mix-track"><i style="width:${Math.round((count / maxLandmarkCount) * 100)}%"></i></div><b>${count}</b></div>
          `).join('')}
        </div>
      </div>

      <div class="analytics-card">
        <div class="analytics-stream-head">
          <div class="analytics-card-head">RECENT CROSS-DEVICE TELEMETRY STREAM</div>
          <div class="analytics-filter-pills">
            ${(['ALL', 'SESSION', 'DROP_IN', 'TRICK', 'LANDMARK', 'CRASH', 'BIKE', 'LEADERBOARD'] as const).map(kind =>
              `<button type="button" class="garage-sub-btn ${this.analyticsEventFilter === kind ? 'active' : ''}" data-action="analytics-event-filter" data-payload="${kind}">${kind}</button>`
            ).join('')}
          </div>
        </div>
        <div class="event-log">
          ${(() => {
            const visibleEvents = snap.recentEvents.filter(ev => this.analyticsEventFilter === 'ALL' || ev.type === this.analyticsEventFilter);
            if (visibleEvents.length === 0) {
              return `<div class="analytics-empty">No ${this.analyticsEventFilter === 'ALL' ? '' : `${this.analyticsEventFilter} `}events in recent sample.</div>`;
            }
            return visibleEvents.slice(0, 18).map(ev => `
              <div class="event-row">
                <span class="event-type">${escapeHtml(ev.type)}</span>
                <b>${escapeHtml(ev.detail)} <small>(${ev.deviceTag})</small></b>
                <small>${formatRunTimestamp(ev.timestamp)}</small>
              </div>
            `).join('');
          })()}
        </div>
      </div>
    `;
  }

  openBikePicker() {
    this.fileInput.click();
  }

  setDropActive(active: boolean) {
    this.el('drop-overlay').classList.toggle('hidden', !active);
  }

  setCustomBikeInfo(info: CustomBikeHudInfo | null) {
    const active = info !== null;
    const isCustomOverride = Boolean(info && !info.isDefault);
    const hasCustomTweaks = Boolean(info && (info.flipped || info.scale !== 1 || info.hideRider));
    this.el('title-bike-meta').classList.toggle('hidden', !isCustomOverride);
    this.el('bike-flip-btn').classList.toggle('hidden', !active);
    this.el('bike-scale-down').classList.toggle('hidden', !active);
    this.el('bike-scale-up').classList.toggle('hidden', !active);
    this.el('bike-rider-btn').classList.toggle('hidden', !active);
    this.el('bike-reset-btn').classList.toggle('hidden', !(isCustomOverride || hasCustomTweaks));

    const activeStyle = info?.isDefault ? (info.builtInStyle ?? 'tues') : null;
    this.root.querySelectorAll<HTMLElement>('[data-action="set-bike-style"]').forEach(btn => {
      btn.classList.toggle('active', activeStyle !== null && btn.dataset.payload === activeStyle);
    });
    if (info) {
      const shortName = info.fileName.replace(/\.[^.]+$/, '').slice(0, 26).toUpperCase();
      this.el('title-bike-tag').textContent = `ACTIVE: ${shortName}`;
      this.el('garage-bike-name').textContent = `${shortName} (${Math.round(info.scale * 100)}%)`;
      this.el('bike-flip-btn').textContent = info.flipped ? 'FLIPPED 180°' : 'FLIP 180°';
      this.el('bike-rider-btn').textContent = info.hideRider ? 'RIDER: OFF' : 'RIDER: ON';
    } else {
      this.el('garage-bike-name').textContent = 'YT TUES DH';
    }
  }

  initWorldMap(world: World) {
    this.el('map-trails').innerHTML = world.trailPaths.map((path, idx) => {
      const d = path.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(0)} ${p.z.toFixed(0)}`).join(' ');
      const diff = world.trailDifficulties?.[idx] ?? 'blue';
      return `<path class="map-trail diff-${diff} ${idx === 0 ? 'main' : ''}" d="${d}"/>`;
    }).join('');

    const lmGroup = this.el('map-landmarks');
    lmGroup.innerHTML = world.landmarks.map(lm =>
      `<circle cx="${lm.x}" cy="${lm.z}" r="36" class="map-lm" data-lm="${lm.id}"/>`
    ).join('');

    this.el('landmark-list').innerHTML = world.landmarks.map(lm =>
      `<button class="lm-btn" data-action="teleport" data-payload="${lm.id}">
        <b>${lm.name}</b>
        <span>${lm.subtitle}</span>
        <i>${ICON_NE}</i>
      </button>`
    ).join('');

    this.worldLandmarks = world.landmarks.map(lm => ({ id: lm.id, name: lm.name }));
    const optionsHtml = world.landmarks
      .map(lm => `<option value="${escapeHtml(lm.id)}">${escapeHtml(lm.name)}</option>`)
      .join('');
    const createSel = document.getElementById('lobby-create-trailhead');
    const roomSel = document.getElementById('lobby-room-trailhead');
    if (createSel) createSel.innerHTML = optionsHtml;
    if (roomSel) roomSel.innerHTML = optionsHtml;
  }

  setEffects(enabled: boolean, weather: WeatherMode) {
    const fx = this.el('effects-toggle'), weatherBtn = this.el('weather-toggle');
    fx.querySelector('b')!.textContent = enabled ? 'FULL' : 'REDUCED';
    fx.setAttribute('aria-pressed', String(enabled));
    weatherBtn.querySelector('b')!.textContent = weather;
    weatherBtn.setAttribute('aria-pressed', String(weather !== 'DAWN'));
  }

  setCameraLabel(mode: CameraMode) {
    const label = mode === 'fpv' ? '1ST PERSON' : mode === 'chase' ? 'CHASE' : 'WIDE';
    this.el('camera-state').textContent = label;
  }

  ready() { this.el('loading').classList.add('hidden'); }
  el(id: string) { return document.getElementById(id)!; }
  notify(message: string) { this.notice = message; this.noticeTime = 3.5; }
  setMuted(muted: boolean) { this.el('sound-state').textContent = muted ? 'OFF' : 'ON'; }

  update(s: HudState, dt: number) {
    const hasOverlay = this.overlay !== 'none';
    const title = s.phase === 'title';
    const specialMode = s.photoMode || s.replayMode;
    const riding = s.phase === 'riding' && !hasOverlay && !specialMode;
    if (!riding) {
      this.onClearTouch?.();
      this.el('touch-controls').querySelectorAll('.pressed').forEach(el => el.classList.remove('pressed'));
    }

    const hideTopBar = (s.photoMode && this.photoUiHidden) || s.replayMode;
    this.el('frame-top').classList.toggle('hidden', hideTopBar);
    this.el('top-map-btn').classList.toggle('hidden', title || specialMode);
    this.el('top-photo-btn').classList.toggle('hidden', title || specialMode);
    this.el('top-map-state').textContent = s.phase === 'paused' ? 'RESUME' : 'PAUSE';
    this.el('title-stage').classList.toggle('hidden', !title || hasOverlay || specialMode);
    this.el('top-compass').classList.toggle('hidden', !title || hasOverlay || specialMode);
    this.el('ride-hud').classList.toggle('hidden', !riding);
    this.el('pause-panel').classList.toggle('hidden', s.phase !== 'paused' || hasOverlay || specialMode);
    this.el('photo-overlay').classList.toggle('hidden', !s.photoMode);
    this.el('replay-overlay').classList.toggle('hidden', !s.replayMode);

    this.noticeTime -= dt;
    const toast = this.el('garage-toast');
    if ((!riding || specialMode) && this.noticeTime > 0 && this.notice && !(s.photoMode && this.photoUiHidden)) {
      toast.innerHTML = this.notice;
      toast.classList.remove('hidden');
    } else {
      toast.classList.add('hidden');
    }

    if (s.replayMode) {
      this.el('replay-kind').textContent = s.replayInfo.kind === 'WIPEOUT' ? 'WIPEOUT HIGHLIGHT' : 'BIG AIR HIGHLIGHT';
      this.el('replay-title').textContent = s.replayInfo.title || 'HIGHLIGHT';
      this.el('replay-progress-fill').style.width = `${Math.round(s.replayPlayback.progress * 100)}%`;
      this.el('replay-play-btn').textContent = s.replayPlayback.playing ? 'PAUSE' : 'PLAY';
      this.el('replay-overlay').querySelectorAll<HTMLElement>('[data-action="replay-speed"]').forEach(btn => {
        btn.classList.toggle('active', Number(btn.dataset.payload) === s.replayPlayback.speed);
      });
    }

    if (s.phase === 'paused') {
      this.el('pause-score').textContent = String(s.player.score);
      this.el('pause-air').textContent = `${s.biggestAir.height.toFixed(1)} M`;
      this.el('pause-speed').textContent = `${s.topSpeedKmh} KM/H`;
      this.el('pause-dist').textContent = `${(s.distance / 1000).toFixed(2)} KM`;
      this.el('pause-tricks').textContent = `${s.trickBag.landed.length}/${s.trickBag.total}`;
      this.el('pause-summit-pb').textContent = s.summitRun.bestSec !== null ? formatSplitClock(s.summitRun.bestSec) : '--';
      const landedSet = new Set(s.trickBag.landed);
      const bagEl = document.getElementById('pause-trick-bag');
      if (bagEl) {
        bagEl.innerHTML = `
          <div class="trick-bag-head">
            <span>TRICK BAG MASTERY · +150 BONUS EACH</span>
            <b>${s.trickBag.landed.length} / ${s.trickBag.total}</b>
          </div>
          <div class="trick-bag-grid">
            ${TRACKED_TRICKS.map(name => {
              const done = landedSet.has(name);
              return `<div class="trick-bag-item ${done ? 'done' : ''}"><span>${done ? '★' : '·'}</span><b>${name}</b></div>`;
            }).join('')}
          </div>
        `;
      }
      const secrets = s.secrets;
      if (secrets) {
        const secEl = document.getElementById('pause-secrets-card');
        if (secEl) {
          const slots: string[] = [];
          for (let i = 0; i < secrets.total; i++) {
            const name = secrets.foundNames[i];
            slots.push(
              name
                ? `<div class="trick-bag-item done"><span>★</span><b>${escapeHtml(name)}</b></div>`
                : `<div class="trick-bag-item"><span>?</span><b>HIDDEN SECRET</b></div>`
            );
          }
          secEl.innerHTML = `
            <div class="trick-bag-head">
              <span>HIDDEN HARD-TRAIL SECRETS · +500 PTS</span>
              <b>${secrets.foundIds.length} / ${secrets.total}</b>
            </div>
            <div class="trick-bag-grid">${slots.join('')}</div>
          `;
        }
      }
      (this.el('pause-warp-btn') as HTMLButtonElement).disabled = !s.marker;
      (this.el('pause-replay-btn') as HTMLButtonElement).disabled = !s.replayInfo.available;
    }

    this.setDailyChallengeStatus(s.dailyChallenge);

    if (title || specialMode) return;

    const timerEl = this.el('map-run-timer');
    if (s.summitRun.active || s.summitRun.finished) {
      timerEl.classList.remove('hidden');
      this.el('run-timer-label').textContent = s.summitRun.finished ? 'FINISH' : `S${s.summitRun.checkpointIndex + 1}/3`;
      this.el('run-timer-val').textContent = formatSplitClock(s.summitRun.elapsedSec);
      const pbEl = this.el('run-timer-pb');
      if (s.summitRun.lastSplitDeltaSec !== null) {
        const sign = s.summitRun.lastSplitDeltaSec <= 0 ? '-' : '+';
        pbEl.textContent = `${sign}${Math.abs(s.summitRun.lastSplitDeltaSec).toFixed(1)}S`;
        pbEl.className = s.summitRun.lastSplitDeltaSec <= 0 ? 'ahead' : 'behind';
      } else if (s.summitRun.bestSec !== null) {
        pbEl.textContent = `PB ${formatSplitClock(s.summitRun.bestSec)}`;
        pbEl.className = '';
      } else {
        pbEl.textContent = '';
        pbEl.className = '';
      }
    } else {
      timerEl.classList.add('hidden');
    }

    const p = s.player;
    const kmh = Math.round(Math.abs(p.speed) * 3.6);
    const elev = Math.max(0, Math.round(p.position.y));
    const heading = compassHeading(p.yaw);

    this.el('region').textContent = p.region;
    this.el('elevation').textContent = `${elev} M`;
    this.el('compass-line').textContent = `HEADING ${heading} · ${p.surface.toUpperCase()} · ${s.discovered.size} / ${s.world.landmarks.length} LANDMARKS`;

    // Combo Banner
    const comboEl = this.el('combo-hud');
    const c = s.combo;
    if (c.count > 0) {
      comboEl.classList.remove('hidden');
      this.el('combo-mult').textContent = `${c.multiplier.toFixed(1)}X COMBO`;
      this.el('combo-pts').textContent = `+${c.points} PTS`;
      const qEl = this.el('combo-quality');
      if (c.lastQuality) {
        qEl.classList.remove('hidden', 'q-clean', 'q-good', 'q-sketchy');
        qEl.classList.add(`q-${c.lastQuality.toLowerCase()}`);
        qEl.textContent = c.lastQuality;
      } else {
        qEl.classList.add('hidden');
      }
      this.el('combo-bar-fill').style.width = `${Math.max(0, Math.min(100, (c.timer / c.maxTimer) * 100))}%`;
      this.el('combo-chain').textContent = c.history.join(' · ');
    } else {
      comboEl.classList.add('hidden');
    }

    this.el('speed').textContent = String(kmh);
    this.el('boost-fill').style.width = `${Math.max(0, Math.min(100, p.boost * 100))}%`;
    const frontTravelPct = Math.max(4, Math.min(100, Math.round(p.frontCompression * 100)));
    const rearTravelPct = Math.max(4, Math.min(100, Math.round(p.rearCompression * 100)));
    const frontEl = document.getElementById('susp-front-fill');
    const rearEl = document.getElementById('susp-rear-fill');
    if (frontEl) frontEl.style.width = `${frontTravelPct}%`;
    if (rearEl) rearEl.style.width = `${rearTravelPct}%`;
    const airEl = document.getElementById('air-telemetry');
    if (airEl) {
      if (p.airborne && p.airTime > 0.14) {
        airEl.classList.remove('hidden');
        airEl.textContent = `AIR ${p.airTime.toFixed(1)}S · ${Math.max(0, p.y).toFixed(1)}M`;
      } else {
        airEl.classList.add('hidden');
      }
    }
    this.el('score').textContent = String(p.score).padStart(4, '0');
    this.el('distance-ridden').textContent = `${(s.distance / 1000).toFixed(2)} KM`;
    this.el('best-air').textContent = `BEST AIR ${s.biggestAir.height.toFixed(1)} M`;

    // Update marker pin on mini-map
    const markerGroup = this.el('map-marker');
    (this.el('map-warp-btn') as HTMLButtonElement).disabled = !s.marker;
    if (s.marker) {
      markerGroup.classList.remove('hidden');
      markerGroup.setAttribute('transform', `translate(${s.marker.x.toFixed(1)},${s.marker.z.toFixed(1)})`);
    } else {
      markerGroup.classList.add('hidden');
    }

    // Update rider position & yaw on mini-map (SVG +Y is world +Z, so facing -Z is up -> rotate(-yaw))
    const deg = (-p.yaw * 180) / Math.PI;
    this.el('map-rider').setAttribute('transform', `translate(${p.position.x.toFixed(1)},${p.position.z.toFixed(1)}) rotate(${deg.toFixed(1)})`);

    // Update multiplayer peer dots on mini-map
    const peersGroup = this.el('map-peers');
    if (s.remoteRiders && s.remoteRiders.size > 0) {
      const now = performance.now();
      let dots = '';
      for (const r of s.remoteRiders.values()) {
        if (now - r.lastSeenMs > 7500) continue;
        const fill = COLORWAY_PRESETS[r.colorway]?.swatchCss ?? '#3be8b0';
        dots += `<circle cx="${r.x.toFixed(1)}" cy="${r.z.toFixed(1)}" r="34" class="map-peer" style="fill:${fill}"/>`;
      }
      peersGroup.innerHTML = dots;
    } else if (peersGroup.childElementCount > 0) {
      peersGroup.innerHTML = '';
    }

    // In-ride lobby status bar & synchronized race countdown
    const lobbyBar = this.el('ride-lobby-bar');
    if (s.lobbyRoom) {
      lobbyBar.classList.remove('hidden');
      lobbyBar.textContent = `LOBBY ${s.lobbyRoom.code} · ${s.lobbyRoom.members.length}/${s.lobbyRoom.maxPlayers} · ${s.lobbyRoom.mode}`;
    } else {
      lobbyBar.classList.add('hidden');
    }

    const countdownEl = this.el('lobby-countdown');
    if (s.lobbyCountdownText) {
      countdownEl.classList.remove('hidden');
      countdownEl.textContent = s.lobbyCountdownText;
    } else {
      countdownEl.classList.add('hidden');
    }

    // Highlight discovered landmarks on map
    for (const lm of s.world.landmarks) {
      const dot = this.root.querySelector(`[data-lm="${lm.id}"]`);
      if (dot) dot.classList.toggle('found', s.discovered.has(lm.id));
    }

    const trickHtml = p.crash > 0
      ? '<small>SHAKE IT OFF</small>BACK ON THE BIKE'
      : p.airborne && p.trick
        ? `<small>HOLD YOUR LINE</small>${p.trick.toUpperCase()}`
        : this.noticeTime > 0
          ? this.notice
          : '';
    this.el('trick-popup').innerHTML = trickHtml;
    this.el('ride-hud').classList.toggle('feed-active', c.count > 0 || trickHtml.length > 0);
  }
}
