import {
  collection,
  deleteDoc,
  doc,
  getCountFromServer,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  writeBatch,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import {
  db,
  getDeviceTag,
  handleFirestoreError,
  OperationType,
  signInOwnerWithGoogle,
  signOutOwner,
  watchOwnerAuth,
} from './firebase';
import type { WeatherMode } from './types';
import { normalizeWeatherMode } from './weather';

export type TelemetryEventType =
  | 'SESSION'
  | 'DROP_IN'
  | 'TRICK'
  | 'LANDMARK'
  | 'CRASH'
  | 'BIKE'
  | 'RUN_SUMMARY'
  | 'LEADERBOARD';

export interface AnalyticsEventItem {
  id: string;
  sessionId: string;
  type: TelemetryEventType;
  detail: string;
  bike: string;
  weather: WeatherMode;
  cameraMode: 'fpv' | 'chase' | 'wide';
  deviceTag: 'DESKTOP' | 'MOBILE' | 'TABLET';
  rideSeconds: number;
  distanceKm: number;
  stylePoints: number;
  speedKmh: number;
  airHeightM: number;
  fps: number;
  dayKey: string;
  timestamp: number;
}

export interface DailyAnalyticsBucket {
  sessions: number;
  dropIns: number;
  rideSeconds: number;
  distanceKm: number;
  tricks: number;
}

export interface AnalyticsAggregate {
  firstSeenAt: number;
  lastSeenAt: number;
  totalSessions: number;
  uniqueSessions: number;
  totalDropIns: number;
  totalRideSeconds: number;
  totalDistanceKm: number;
  totalStylePoints: number;
  peakSpeedKmh: number;
  biggestAirM: number;
  totalCrashes: number;
  totalTricks: number;
  avgFps: number;
  deviceBreakdown: { DESKTOP: number; MOBILE: number; TABLET: number };
  tricksByName: Record<string, number>;
  landmarksDiscovered: Record<string, number>;
  cameraCounts: { fpv: number; chase: number; wide: number };
  weatherCounts: Record<WeatherMode, number>;
  bikeUsage: Record<string, number>;
  dailyActivity: Record<string, DailyAnalyticsBucket>;
  recentEvents: AnalyticsEventItem[];
  loadedEvents: number;
  totalCloudEvents: number;
  source: 'CLOUD' | 'LOCAL';
}

const TELEMETRY_COLLECTION = 'telemetry';
const META_COLLECTION = 'meta';
const ANALYTICS_STATUS_DOC = 'analyticsStatus';
const LOCAL_CACHE_KEY = 'sunbreak.analytics.cache.v2';
const MAINTENANCE_CACHE_KEY = 'sunbreak.analytics.maintenance.v2';
export const DEFAULT_MAINTENANCE_MESSAGE = 'Gears are turning, we are currently doing maintenance';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function utcDayKey(ts = Date.now()): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function createSessionId(): string {
  return `ses_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function sanitizeBike(bike: string): string {
  return bike.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 26).toUpperCase() || 'YT TUES DH';
}

function sanitizeDetail(detail: string): string {
  return detail.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 72) || 'EVENT';
}

function toTimestampMs(value: unknown): number {
  if (value instanceof Timestamp) return value.toMillis();
  if (value && typeof (value as { toMillis?: () => number }).toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis();
  }
  return Date.now();
}

export class AnalyticsEngine {
  readonly sessionId = createSessionId();
  ownerUser: User | null = null;
  authReady = false;

  private pendingRideSeconds = 0;
  private pendingDistanceKm = 0;
  private pendingPeakSpeedKmh = 0;
  private pendingBiggestAirM = 0;
  private pendingFpsSum = 0;
  private pendingFpsCount = 0;
  private lastBike = 'YT TUES DH';
  private lastWeather: WeatherMode = 'DAWN';
  private lastCamera: 'fpv' | 'chase' | 'wide' = 'fpv';
  private flushClock = 0;
  private localEvents: AnalyticsEventItem[] = [];
  private cachedGlobalAggregate: AnalyticsAggregate | null = null;
  private maintenanceMode = false;
  private maintenanceMessage = DEFAULT_MAINTENANCE_MESSAGE;

  constructor(onAuthChange?: (user: User | null) => void) {
    this.localEvents = this.loadLocalEvents();
    this.loadLocalMaintenanceState();
    watchOwnerAuth(({ ready, ownerUser }) => {
      this.authReady = ready;
      this.ownerUser = ownerUser;
      onAuthChange?.(ownerUser);
    });

    this.recordSessionStart();

    window.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.flushRideSummary();
    });
    window.addEventListener('pagehide', () => this.flushRideSummary());
  }

  private loadLocalMaintenanceState(): void {
    try {
      const raw = localStorage.getItem(MAINTENANCE_CACHE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { maintenanceMode?: unknown; message?: unknown };
      if (typeof parsed.maintenanceMode === 'boolean') {
        this.maintenanceMode = parsed.maintenanceMode;
      }
      if (typeof parsed.message === 'string' && parsed.message.trim().length > 0) {
        this.maintenanceMessage = parsed.message.trim().slice(0, 140);
      }
    } catch {
      // Ignore storage access restrictions.
    }
  }

  private saveLocalMaintenanceState(): void {
    try {
      localStorage.setItem(
        MAINTENANCE_CACHE_KEY,
        JSON.stringify({
          maintenanceMode: this.maintenanceMode,
          message: this.maintenanceMessage,
        }),
      );
    } catch {
      // Ignore storage access restrictions.
    }
  }

  isMaintenanceMode(): boolean {
    return this.maintenanceMode;
  }

  getMaintenanceMessage(): string {
    return this.maintenanceMessage;
  }

  private applyMaintenanceSnapshot(exists: boolean, data: Record<string, unknown> | undefined): void {
    if (!exists || !data) {
      this.maintenanceMode = false;
      this.maintenanceMessage = DEFAULT_MAINTENANCE_MESSAGE;
      this.saveLocalMaintenanceState();
      return;
    }
    this.maintenanceMode = data.maintenanceMode === true;
    this.maintenanceMessage = typeof data.message === 'string' && data.message.trim().length > 0
      ? data.message.trim().slice(0, 140)
      : DEFAULT_MAINTENANCE_MESSAGE;
    this.saveLocalMaintenanceState();
  }

  subscribeMaintenanceStatus(
    onChange: (status: { maintenanceMode: boolean; message: string }) => void,
  ): () => void {
    const path = `${META_COLLECTION}/${ANALYTICS_STATUS_DOC}`;
    return onSnapshot(
      doc(db, META_COLLECTION, ANALYTICS_STATUS_DOC),
      snap => {
        this.applyMaintenanceSnapshot(snap.exists(), snap.data() as Record<string, unknown> | undefined);
        onChange({
          maintenanceMode: this.maintenanceMode,
          message: this.maintenanceMessage,
        });
      },
      error => {
        try {
          handleFirestoreError(error, OperationType.GET, path);
        } catch {
          // Keep cached/default maintenance state if offline or temporarily unreachable.
        }
      },
    );
  }

  async fetchMaintenanceStatus(): Promise<{ maintenanceMode: boolean; message: string }> {
    const path = `${META_COLLECTION}/${ANALYTICS_STATUS_DOC}`;
    try {
      const snap = await getDoc(doc(db, META_COLLECTION, ANALYTICS_STATUS_DOC));
      this.applyMaintenanceSnapshot(snap.exists(), snap.data() as Record<string, unknown> | undefined);
    } catch (error) {
      try {
        handleFirestoreError(error, OperationType.GET, path);
      } catch {
        // Keep cached/default maintenance state if offline or temporarily unreachable.
      }
    }
    return {
      maintenanceMode: this.maintenanceMode,
      message: this.maintenanceMessage,
    };
  }

  async setMaintenanceMode(enabled: boolean, message = DEFAULT_MAINTENANCE_MESSAGE): Promise<void> {
    if (!this.ownerUser) {
      throw new Error('Owner Google Sign-In required.');
    }
    const cleanMessage = message.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 140) || DEFAULT_MAINTENANCE_MESSAGE;
    const path = `${META_COLLECTION}/${ANALYTICS_STATUS_DOC}`;
    try {
      await setDoc(doc(db, META_COLLECTION, ANALYTICS_STATUS_DOC), {
        maintenanceMode: enabled,
        message: cleanMessage,
        updatedAt: serverTimestamp(),
      });
      this.maintenanceMode = enabled;
      this.maintenanceMessage = cleanMessage;
      this.saveLocalMaintenanceState();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  private loadLocalEvents(): AnalyticsEventItem[] {
    try {
      const raw = localStorage.getItem(LOCAL_CACHE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.slice(0, 100) : [];
    } catch {
      return [];
    }
  }

  private saveLocalEvent(item: AnalyticsEventItem): void {
    this.localEvents = [item, ...this.localEvents].slice(0, 100);
    try {
      localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(this.localEvents));
    } catch {
      // Storage may be blocked in private browsing.
    }
  }

  private async emitEvent(
    type: TelemetryEventType,
    detail: string,
    opts?: {
      bike?: string;
      weather?: WeatherMode;
      cameraMode?: 'fpv' | 'chase' | 'wide';
      rideSeconds?: number;
      distanceKm?: number;
      stylePoints?: number;
      speedKmh?: number;
      airHeightM?: number;
      fps?: number;
    },
  ): Promise<void> {
    const eventId = `ev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const bike = sanitizeBike(opts?.bike ?? this.lastBike);
    const weather: WeatherMode = normalizeWeatherMode(opts?.weather ?? this.lastWeather);
    const cameraMode: 'fpv' | 'chase' | 'wide' = opts?.cameraMode ?? this.lastCamera;
    const deviceTag = getDeviceTag();
    const dayKey = utcDayKey();

    const payload = {
      sessionId: this.sessionId.slice(0, 32),
      type,
      detail: sanitizeDetail(detail),
      bike,
      weather,
      cameraMode,
      deviceTag,
      rideSeconds: Math.min(86400, Math.max(0, Number((opts?.rideSeconds ?? 0).toFixed(1)))),
      distanceKm: Math.min(500, Math.max(0, Number((opts?.distanceKm ?? 0).toFixed(3)))),
      stylePoints: Math.min(1000000000, Math.max(0, Math.round(opts?.stylePoints ?? 0))),
      speedKmh: Math.min(300, Math.max(0, Math.round(opts?.speedKmh ?? 0))),
      airHeightM: Math.min(500, Math.max(0, Number((opts?.airHeightM ?? 0).toFixed(1)))),
      fps: Math.min(240, Math.max(0, Math.round(opts?.fps ?? 0))),
      dayKey,
    };

    this.saveLocalEvent({
      id: eventId,
      ...payload,
      timestamp: Date.now(),
    });

    try {
      await setDoc(doc(db, TELEMETRY_COLLECTION, eventId), {
        ...payload,
        createdAt: serverTimestamp(),
      });
    } catch (error) {
      try {
        handleFirestoreError(error, OperationType.CREATE, `${TELEMETRY_COLLECTION}/${eventId}`);
      } catch {
        // Keep background gameplay uninterrupted if offline or rate-limited.
      }
    }
  }

  recordSessionStart(): void {
    void this.emitEvent('SESSION', `${window.innerWidth}x${window.innerHeight} VIEWPORT`);
  }

  recordDropIn(bikeName: string, landmarkName = 'SUMMIT PEAK', weather: WeatherMode | boolean = 'DAWN', camera: 'fpv' | 'chase' | 'wide' = 'fpv'): void {
    this.lastBike = sanitizeBike(bikeName);
    this.lastWeather = typeof weather === 'boolean' ? (weather ? 'RAIN' : 'DAWN') : normalizeWeatherMode(weather);
    this.lastCamera = camera;
    void this.emitEvent('DROP_IN', `${landmarkName} · ${this.lastBike}`, {
      bike: this.lastBike,
      weather: this.lastWeather,
      cameraMode: this.lastCamera,
    });
  }

  recordRideStep(
    dt: number,
    deltaMeters: number,
    speedKmh: number,
    airHeightM: number,
    cameraMode: 'fpv' | 'chase' | 'wide',
    weather: WeatherMode | boolean,
  ): void {
    this.lastCamera = cameraMode;
    this.lastWeather = typeof weather === 'boolean' ? (weather ? 'RAIN' : 'DAWN') : normalizeWeatherMode(weather);
    this.pendingRideSeconds += dt;
    this.pendingDistanceKm += Math.max(0, deltaMeters) / 1000;
    if (speedKmh > this.pendingPeakSpeedKmh) this.pendingPeakSpeedKmh = Math.round(speedKmh);
    if (airHeightM > this.pendingBiggestAirM) this.pendingBiggestAirM = Number(airHeightM.toFixed(1));

    this.flushClock += dt;
    if (this.flushClock >= 30) {
      this.flushRideSummary();
    }
  }

  recordFpsSample(fps: number): void {
    if (!Number.isFinite(fps) || fps <= 0) return;
    this.pendingFpsSum += fps;
    this.pendingFpsCount += 1;
  }

  flushRideSummary(): void {
    if (this.pendingRideSeconds < 1 && this.pendingDistanceKm < 0.01) {
      this.flushClock = 0;
      return;
    }
    const rideSeconds = this.pendingRideSeconds;
    const distanceKm = this.pendingDistanceKm;
    const speedKmh = this.pendingPeakSpeedKmh;
    const airHeightM = this.pendingBiggestAirM;
    const avgFps = this.pendingFpsCount > 0 ? Math.round(this.pendingFpsSum / this.pendingFpsCount) : 0;

    this.pendingRideSeconds = 0;
    this.pendingDistanceKm = 0;
    this.pendingPeakSpeedKmh = 0;
    this.pendingBiggestAirM = 0;
    this.pendingFpsSum = 0;
    this.pendingFpsCount = 0;
    this.flushClock = 0;

    void this.emitEvent('RUN_SUMMARY', `${distanceKm.toFixed(2)} KM · ${Math.round(rideSeconds)}S`, {
      rideSeconds,
      distanceKm,
      speedKmh,
      airHeightM,
      fps: avgFps,
    });
  }

  recordTrick(name: string, score: number): void {
    const clean = (name.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 52).toUpperCase()) || 'TRICK';
    void this.emitEvent('TRICK', `${clean} (+${Math.round(score)})`, {
      stylePoints: Math.max(0, Math.round(score)),
    });
  }

  recordLandmark(name: string): void {
    void this.emitEvent('LANDMARK', name.toUpperCase());
  }

  recordCrash(force: number): void {
    void this.emitEvent('CRASH', `IMPACT ${force.toFixed(1)} G`);
  }

  recordBikeEquipped(bikeName: string): void {
    this.lastBike = sanitizeBike(bikeName);
    void this.emitEvent('BIKE', this.lastBike, { bike: this.lastBike });
  }

  recordLeaderboardSave(riderName: string, score: number): void {
    void this.emitEvent('LEADERBOARD', `${riderName} · ${score} PTS`, { stylePoints: score });
  }

  async signInOwner(): Promise<User> {
    const user = await signInOwnerWithGoogle();
    this.ownerUser = user;
    return user;
  }

  async signOut(): Promise<void> {
    this.cachedGlobalAggregate = null;
    this.ownerUser = null;
    await signOutOwner();
  }

  isSignedIn(): boolean {
    return this.ownerUser !== null;
  }

  getSignedInEmail(): string | null {
    return this.ownerUser?.email ?? null;
  }

  getCachedAggregate(): AnalyticsAggregate | null {
    return this.cachedGlobalAggregate;
  }

  private parseTelemetryDoc(id: string, d: Record<string, unknown>): AnalyticsEventItem {
    const type = typeof d.type === 'string' ? (d.type as TelemetryEventType) : 'SESSION';
    return {
      id,
      sessionId: typeof d.sessionId === 'string' ? d.sessionId : 'unknown',
      type,
      detail: typeof d.detail === 'string' ? d.detail : 'EVENT',
      bike: typeof d.bike === 'string' ? d.bike : 'YT TUES DH',
      weather: normalizeWeatherMode(d.weather),
      cameraMode: d.cameraMode === 'chase' || d.cameraMode === 'wide' ? d.cameraMode : 'fpv',
      deviceTag: d.deviceTag === 'MOBILE' || d.deviceTag === 'TABLET' ? d.deviceTag : 'DESKTOP',
      rideSeconds: typeof d.rideSeconds === 'number' ? d.rideSeconds : 0,
      distanceKm: typeof d.distanceKm === 'number' ? d.distanceKm : 0,
      stylePoints: typeof d.stylePoints === 'number' ? d.stylePoints : 0,
      speedKmh: typeof d.speedKmh === 'number' ? d.speedKmh : 0,
      airHeightM: typeof d.airHeightM === 'number' ? d.airHeightM : 0,
      fps: typeof d.fps === 'number' ? d.fps : 0,
      dayKey: typeof d.dayKey === 'string' ? d.dayKey : utcDayKey(),
      timestamp: toTimestampMs(d.createdAt),
    };
  }

  private async fetchCloudEventCount(fallback: number): Promise<number> {
    try {
      const countSnap = await getCountFromServer(collection(db, TELEMETRY_COLLECTION));
      return Math.max(fallback, countSnap.data().count);
    } catch {
      return fallback;
    }
  }

  subscribeGlobalAnalytics(
    sampleLimit: number,
    onUpdate: (aggregate: AnalyticsAggregate) => void,
    onError?: (error: unknown) => void,
  ): () => void {
    if (!this.ownerUser) return () => {};
    const safeLimit = Math.min(500, Math.max(50, Math.round(sampleLimit)));
    const q = query(
      collection(db, TELEMETRY_COLLECTION),
      orderBy('createdAt', 'desc'),
      limit(safeLimit),
    );
    return onSnapshot(
      q,
      snap => {
        let events = snap.docs.map(docSnap =>
          this.parseTelemetryDoc(docSnap.id, docSnap.data() as Record<string, unknown>),
        );
        let source: 'CLOUD' | 'LOCAL' = 'CLOUD';
        if (events.length === 0 && this.localEvents.length > 0) {
          events = [...this.localEvents];
          source = 'LOCAL';
        }
        const approxCount = source === 'CLOUD' ? events.length : this.localEvents.length;
        const agg = this.aggregateEvents(events, source, approxCount);
        this.cachedGlobalAggregate = agg;
        onUpdate(agg);
        if (source === 'CLOUD' && events.length >= safeLimit) {
          void this.fetchCloudEventCount(events.length).then(total => {
            if (this.cachedGlobalAggregate === agg && total !== agg.totalCloudEvents) {
              const updated = { ...agg, totalCloudEvents: total };
              this.cachedGlobalAggregate = updated;
              onUpdate(updated);
            }
          });
        }
      },
      error => {
        if (onError) {
          onError(error);
          return;
        }
        try {
          handleFirestoreError(error, OperationType.LIST, TELEMETRY_COLLECTION);
        } catch {
          // Handled via caller error callback.
        }
      },
    );
  }

  async fetchGlobalAnalytics(sampleLimit = 250): Promise<AnalyticsAggregate> {
    if (!this.ownerUser) {
      throw new Error('Owner Google Sign-In required to read global analytics.');
    }
    this.flushRideSummary();

    const safeLimit = Math.min(500, Math.max(50, Math.round(sampleLimit)));
    let events: AnalyticsEventItem[] = [];
    let source: 'CLOUD' | 'LOCAL' = 'CLOUD';
    let totalCloudEvents = 0;

    try {
      const q = query(
        collection(db, TELEMETRY_COLLECTION),
        orderBy('createdAt', 'desc'),
        limit(safeLimit),
      );
      const snap = await getDocs(q);
      events = snap.docs.map(docSnap =>
        this.parseTelemetryDoc(docSnap.id, docSnap.data() as Record<string, unknown>),
      );
      totalCloudEvents = events.length >= safeLimit
        ? await this.fetchCloudEventCount(events.length)
        : events.length;
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, TELEMETRY_COLLECTION);
    }

    if (events.length === 0 && this.localEvents.length > 0) {
      events = [...this.localEvents];
      source = 'LOCAL';
      totalCloudEvents = events.length;
    }

    const agg = this.aggregateEvents(events, source, totalCloudEvents);
    this.cachedGlobalAggregate = agg;
    return agg;
  }

  private aggregateEvents(
    events: AnalyticsEventItem[],
    source: 'CLOUD' | 'LOCAL',
    totalCloudEvents = events.length,
  ): AnalyticsAggregate {
    const uniqueSessions = new Set<string>();
    const tricksByName: Record<string, number> = {};
    const landmarksDiscovered: Record<string, number> = {};
    const bikeUsage: Record<string, number> = {};
    const dailyActivity: Record<string, DailyAnalyticsBucket> = {};
    const deviceBreakdown = { DESKTOP: 0, MOBILE: 0, TABLET: 0 };
    const cameraCounts = { fpv: 0, chase: 0, wide: 0 };
    const weatherCounts: Record<WeatherMode, number> = { DAWN: 0, GOLDEN: 0, RAIN: 0, FOG: 0, NIGHT: 0 };

    let totalSessions = 0;
    let totalDropIns = 0;
    let totalRideSeconds = 0;
    let totalDistanceKm = 0;
    let totalStylePoints = 0;
    let peakSpeedKmh = 0;
    let biggestAirM = 0;
    let totalCrashes = 0;
    let totalTricks = 0;
    let fpsSum = 0;
    let fpsCount = 0;
    let firstSeenAt = Date.now();
    let lastSeenAt = 0;

    for (const ev of events) {
      if (ev.sessionId) uniqueSessions.add(ev.sessionId);
      firstSeenAt = Math.min(firstSeenAt, ev.timestamp);
      lastSeenAt = Math.max(lastSeenAt, ev.timestamp);

      if (!dailyActivity[ev.dayKey]) {
        dailyActivity[ev.dayKey] = { sessions: 0, dropIns: 0, rideSeconds: 0, distanceKm: 0, tricks: 0 };
      }
      const bucket = dailyActivity[ev.dayKey];

      cameraCounts[ev.cameraMode] += 1;
      const wKey = normalizeWeatherMode(ev.weather);
      weatherCounts[wKey] = (weatherCounts[wKey] ?? 0) + 1;

      if (ev.type === 'SESSION') {
        totalSessions += 1;
        bucket.sessions += 1;
        deviceBreakdown[ev.deviceTag] += 1;
      } else if (ev.type === 'DROP_IN') {
        totalDropIns += 1;
        bucket.dropIns += 1;
        bikeUsage[ev.bike] = (bikeUsage[ev.bike] ?? 0) + 1;
      } else if (ev.type === 'RUN_SUMMARY') {
        totalRideSeconds += ev.rideSeconds;
        totalDistanceKm += ev.distanceKm;
        bucket.rideSeconds += ev.rideSeconds;
        bucket.distanceKm += ev.distanceKm;
        if (ev.speedKmh > peakSpeedKmh) peakSpeedKmh = ev.speedKmh;
        if (ev.airHeightM > biggestAirM) biggestAirM = ev.airHeightM;
        if (ev.fps > 0) {
          fpsSum += ev.fps;
          fpsCount += 1;
        }
      } else if (ev.type === 'TRICK') {
        totalTricks += 1;
        totalStylePoints += ev.stylePoints;
        bucket.tricks += 1;
        const trickLabel = ev.detail.split(' (')[0] || 'TRICK';
        tricksByName[trickLabel] = (tricksByName[trickLabel] ?? 0) + 1;
      } else if (ev.type === 'LANDMARK') {
        landmarksDiscovered[ev.detail] = (landmarksDiscovered[ev.detail] ?? 0) + 1;
      } else if (ev.type === 'CRASH') {
        totalCrashes += 1;
      } else if (ev.type === 'BIKE') {
        bikeUsage[ev.bike] = (bikeUsage[ev.bike] ?? 0) + 1;
      }
    }

    return {
      firstSeenAt: events.length ? firstSeenAt : Date.now(),
      lastSeenAt: events.length ? lastSeenAt : Date.now(),
      totalSessions,
      uniqueSessions: uniqueSessions.size,
      totalDropIns,
      totalRideSeconds,
      totalDistanceKm,
      totalStylePoints,
      peakSpeedKmh,
      biggestAirM,
      totalCrashes,
      totalTricks,
      avgFps: fpsCount > 0 ? Math.round(fpsSum / fpsCount) : 60,
      deviceBreakdown,
      tricksByName,
      landmarksDiscovered,
      cameraCounts,
      weatherCounts,
      bikeUsage,
      dailyActivity,
      recentEvents: events.slice(0, 30),
      loadedEvents: events.length,
      totalCloudEvents,
      source,
    };
  }

  async resetGlobalTelemetry(): Promise<void> {
    if (!this.ownerUser) {
      throw new Error('Owner Google Sign-In required.');
    }
    this.localEvents = [];
    try {
      localStorage.removeItem(LOCAL_CACHE_KEY);
    } catch {
      // Ignore storage denial.
    }

    try {
      for (;;) {
        const q = query(collection(db, TELEMETRY_COLLECTION), limit(200));
        const snap = await getDocs(q);
        if (snap.empty) break;
        if (snap.docs.length === 1) {
          await deleteDoc(snap.docs[0].ref);
          break;
        }
        const batch = writeBatch(db);
        snap.docs.forEach(d => batch.delete(d.ref));
        await batch.commit();
        if (snap.docs.length < 200) break;
      }
      this.cachedGlobalAggregate = this.aggregateEvents([], 'CLOUD', 0);
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, TELEMETRY_COLLECTION);
    }
  }

  exportJson(): string {
    return JSON.stringify(this.cachedGlobalAggregate ?? this.aggregateEvents(this.localEvents, 'LOCAL', this.localEvents.length), null, 2);
  }
}
