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
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db, getDeviceTag, handleFirestoreError, OperationType } from './firebase';
import type { WeatherMode } from './types';
import { normalizeWeatherMode } from './weather';

export interface RunMetricsInput {
  riderName: string;
  score: number;
  bestAirM: number;
  topSpeedKmh: number;
  distanceKm: number;
  landmarks: number;
  totalLandmarks: number;
  bike: string;
  weather: WeatherMode;
  dailyBadgeDay?: string;
}

export function isBetterRun(
  candidate: Pick<RunMetricsInput, 'score' | 'bestAirM' | 'topSpeedKmh' | 'distanceKm'>,
  currentBest: Pick<RunMetricsInput, 'score' | 'bestAirM' | 'topSpeedKmh' | 'distanceKm'> | null,
): boolean {
  if (!currentBest) return true;
  const cScore = Math.round(candidate.score);
  const bScore = Math.round(currentBest.score);
  if (cScore !== bScore) return cScore > bScore;
  const cAir = Number(candidate.bestAirM.toFixed(1));
  const bAir = Number(currentBest.bestAirM.toFixed(1));
  if (cAir !== bAir) return cAir > bAir;
  const cSpd = Math.round(candidate.topSpeedKmh);
  const bSpd = Math.round(currentBest.topSpeedKmh);
  if (cSpd !== bSpd) return cSpd > bSpd;
  const cDist = Number(candidate.distanceKm.toFixed(2));
  const bDist = Number(currentBest.distanceKm.toFixed(2));
  return cDist > bDist;
}

export function mergeBestRun(
  candidate: RunMetricsInput,
  currentBest: RunMetricsInput | null,
): RunMetricsInput {
  if (!currentBest) return { ...candidate, riderName: sanitizeRiderName(candidate.riderName) };
  const cScore = Math.round(candidate.score);
  const bScore = Math.round(currentBest.score);
  const cAir = Number(candidate.bestAirM.toFixed(1));
  const bAir = Number(currentBest.bestAirM.toFixed(1));
  const cSpd = Math.round(candidate.topSpeedKmh);
  const bSpd = Math.round(currentBest.topSpeedKmh);
  const cDist = Number(candidate.distanceKm.toFixed(2));
  const bDist = Number(currentBest.distanceKm.toFixed(2));
  const cLandmarks = Math.round(candidate.landmarks);
  const bLandmarks = Math.round(currentBest.landmarks);

  const improvedAnyMetric =
    cScore > bScore || cAir > bAir || cSpd > bSpd || cDist > bDist || cLandmarks > bLandmarks;

  const cBadge = sanitizeBadgeDay(candidate.dailyBadgeDay);
  const bBadge = sanitizeBadgeDay(currentBest.dailyBadgeDay);
  const mergedBadge = cBadge >= bBadge ? cBadge : bBadge;

  return {
    riderName: sanitizeRiderName(candidate.riderName),
    score: Math.max(cScore, bScore),
    bestAirM: Math.max(cAir, bAir),
    topSpeedKmh: Math.max(cSpd, bSpd),
    distanceKm: Math.max(cDist, bDist),
    landmarks: Math.max(cLandmarks, bLandmarks),
    totalLandmarks: Math.max(Math.round(candidate.totalLandmarks), Math.round(currentBest.totalLandmarks)),
    bike: improvedAnyMetric ? candidate.bike : currentBest.bike,
    weather: improvedAnyMetric ? candidate.weather : currentBest.weather,
    dailyBadgeDay: mergedBadge,
  };
}

export function shouldSyncRun(
  candidate: RunMetricsInput,
  published: RunMetricsInput | null,
): boolean {
  if (!published) return true;
  if (isBetterRun(candidate, published)) return true;
  const cLandmarks = Math.round(candidate.landmarks);
  const pLandmarks = Math.round(published.landmarks);
  const cName = sanitizeRiderName(candidate.riderName);
  const pName = sanitizeRiderName(published.riderName);
  const cBadge = sanitizeBadgeDay(candidate.dailyBadgeDay);
  const pBadge = sanitizeBadgeDay(published.dailyBadgeDay);
  return (
    Math.round(candidate.score) >= Math.round(published.score)
    && Number(candidate.bestAirM.toFixed(1)) >= Number(published.bestAirM.toFixed(1))
    && Math.round(candidate.topSpeedKmh) >= Math.round(published.topSpeedKmh)
    && Number(candidate.distanceKm.toFixed(2)) >= Number(published.distanceKm.toFixed(2))
    && cLandmarks >= pLandmarks
    && (cLandmarks > pLandmarks || cName !== pName || (cBadge !== '' && cBadge !== pBadge))
  );
}

export type LeaderboardSort = 'score' | 'bestAirM' | 'topSpeedKmh' | 'distanceKm';

export interface LeaderboardEntry {
  id: string;
  riderName: string;
  score: number;
  bestAirM: number;
  topSpeedKmh: number;
  distanceKm: number;
  landmarks: number;
  totalLandmarks: number;
  bike: string;
  weather: WeatherMode;
  dailyBadgeDay: string;
  deviceTag: 'DESKTOP' | 'MOBILE' | 'TABLET';
  createdAt: number;
  updatedAt: number;
}

const ENTRIES_KEY = 'sunbreak.leaderboard.v1';
const RIDER_NAME_KEY = 'sunbreak.riderName.v1';
const RIDER_NAME_COOKIE = 'sunbreak_rider_name';
const RIDER_NAME_CUSTOM_KEY = 'sunbreak.riderNameCustom.v1';
const DEFAULT_DEVICE_NAME_KEY = 'sunbreak.defaultDeviceName.v1';
const DEFAULT_DEVICE_NAME_COOKIE = 'sunbreak_default_device_name';
const DEVICE_RUN_ID_KEY = 'sunbreak.deviceRunId.v1';
const DEVICE_RUN_COOKIE = 'sunbreak_device_run_id';
const DEVICE_COUNTER_COLLECTION = 'meta';
const DEVICE_COUNTER_DOC = 'deviceCounter';
const MAX_LOCAL_CACHE = 40;
const LEADERBOARD_COLLECTION = 'leaderboard';
const LEGACY_DEFAULT_NAME = 'RIN';

let defaultDeviceNamePromise: Promise<string> | null = null;

function isValidDeviceRunId(value: string): boolean {
  return /^dev_[a-zA-Z0-9_\-]{6,56}$/.test(value);
}

function isValidDefaultNumberName(value: string): boolean {
  return /^[1-9][0-9]{0,5}$/.test(value.trim());
}

function readStorageValue(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeStorageValue(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage can be denied in private browsing.
  }
}

function removeStorageValue(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Storage can be denied in private browsing.
  }
}

function readCookieValue(name: string): string {
  if (typeof document === 'undefined') return '';
  const prefix = `${name}=`;
  const parts = document.cookie.split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      return decodeURIComponent(trimmed.slice(prefix.length));
    }
  }
  return '';
}

function writeCookieValue(name: string, value: string): void {
  if (typeof document === 'undefined') return;
  try {
    document.cookie = `${name}=${encodeURIComponent(value)}; max-age=31536000; path=/; SameSite=Lax`;
  } catch {
    // Ignore cookie errors in restricted contexts.
  }
}

function deleteCookieValue(name: string): void {
  if (typeof document === 'undefined') return;
  try {
    document.cookie = `${name}=; max-age=0; path=/; SameSite=Lax`;
  } catch {
    // Ignore cookie errors in restricted contexts.
  }
}

export function getOrCreateDeviceRunId(): string {
  const stored = readStorageValue(DEVICE_RUN_ID_KEY);
  if (isValidDeviceRunId(stored)) {
    writeCookieValue(DEVICE_RUN_COOKIE, stored);
    return stored;
  }

  const fromCookie = readCookieValue(DEVICE_RUN_COOKIE);
  if (isValidDeviceRunId(fromCookie)) {
    writeStorageValue(DEVICE_RUN_ID_KEY, fromCookie);
    return fromCookie;
  }

  let rand = '';
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    rand = Array.from(bytes, b => b.toString(36).padStart(2, '0')).join('').slice(0, 12);
  } else {
    rand = `${Math.random().toString(36).slice(2, 8)}${Math.random().toString(36).slice(2, 8)}`;
  }
  const freshId = `dev_${Date.now().toString(36)}_${rand}`;

  writeStorageValue(DEVICE_RUN_ID_KEY, freshId);
  writeCookieValue(DEVICE_RUN_COOKIE, freshId);
  return freshId;
}

function getStoredDefaultDeviceName(): string {
  const fromStorage = readStorageValue(DEFAULT_DEVICE_NAME_KEY).trim();
  if (isValidDefaultNumberName(fromStorage)) {
    writeCookieValue(DEFAULT_DEVICE_NAME_COOKIE, fromStorage);
    return fromStorage;
  }
  const fromCookie = readCookieValue(DEFAULT_DEVICE_NAME_COOKIE).trim();
  if (isValidDefaultNumberName(fromCookie)) {
    writeStorageValue(DEFAULT_DEVICE_NAME_KEY, fromCookie);
    return fromCookie;
  }
  return '';
}

function setStoredDefaultDeviceName(name: string): void {
  const clean = name.trim();
  if (!isValidDefaultNumberName(clean)) return;
  writeStorageValue(DEFAULT_DEVICE_NAME_KEY, clean);
  writeCookieValue(DEFAULT_DEVICE_NAME_COOKIE, clean);
}

export function resetLocalDefaultDeviceName(): void {
  defaultDeviceNamePromise = null;
  removeStorageValue(DEFAULT_DEVICE_NAME_KEY);
  deleteCookieValue(DEFAULT_DEVICE_NAME_COOKIE);
  if (!hasCustomRiderName()) {
    removeStorageValue(RIDER_NAME_KEY);
    deleteCookieValue(RIDER_NAME_COOKIE);
  }
}

export function getDefaultDeviceName(): string {
  return getStoredDefaultDeviceName() || '1';
}

export function hasCustomRiderName(): boolean {
  if (readStorageValue(RIDER_NAME_CUSTOM_KEY) === '1') {
    return true;
  }
  const stored = (readStorageValue(RIDER_NAME_KEY) || readCookieValue(RIDER_NAME_COOKIE)).trim().toUpperCase();
  if (!stored || stored === LEGACY_DEFAULT_NAME) return false;
  const assignedDefault = getStoredDefaultDeviceName();
  if (assignedDefault && stored === assignedDefault) return false;
  if (isValidDefaultNumberName(stored)) return false;
  return true;
}

export function adoptDefaultDeviceName(candidate: string): boolean {
  const clean = candidate.trim();
  if (!isValidDefaultNumberName(clean)) return false;
  if (!getStoredDefaultDeviceName()) {
    setStoredDefaultDeviceName(clean);
  }
  if (!hasCustomRiderName()) {
    const def = getDefaultDeviceName();
    writeStorageValue(RIDER_NAME_KEY, def);
    writeCookieValue(RIDER_NAME_COOKIE, def);
  }
  return true;
}

export function sanitizeRiderName(raw: string, fallback = getDefaultDeviceName()): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9 _\-.]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 18);
  if (cleaned) return cleaned.toUpperCase();
  return fallback || '1';
}

export function getSavedRiderName(): string {
  const defaultName = getDefaultDeviceName();
  const stored = (readStorageValue(RIDER_NAME_KEY) || readCookieValue(RIDER_NAME_COOKIE)).trim();
  if (!stored) return defaultName;
  const clean = sanitizeRiderName(stored, defaultName);
  if (!hasCustomRiderName()) {
    return defaultName;
  }
  return clean;
}

export function saveRiderName(name: string, markCustom = true): string {
  const defaultName = getDefaultDeviceName();
  const clean = name
    .replace(/[^A-Za-z0-9 _\-.]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 18)
    .toUpperCase();

  if (!clean) {
    removeStorageValue(RIDER_NAME_CUSTOM_KEY);
    writeStorageValue(RIDER_NAME_KEY, defaultName);
    writeCookieValue(RIDER_NAME_COOKIE, defaultName);
    return defaultName;
  }

  if (markCustom) {
    const storedDefault = getStoredDefaultDeviceName();
    if (clean === defaultName || (storedDefault && clean === storedDefault)) {
      removeStorageValue(RIDER_NAME_CUSTOM_KEY);
    } else {
      writeStorageValue(RIDER_NAME_CUSTOM_KEY, '1');
    }
  }

  writeStorageValue(RIDER_NAME_KEY, clean);
  writeCookieValue(RIDER_NAME_COOKIE, clean);
  return clean;
}

export async function ensureDefaultDeviceName(): Promise<string> {
  const existing = getStoredDefaultDeviceName();
  if (existing) {
    if (!hasCustomRiderName()) {
      saveRiderName(existing, false);
    }
    return existing;
  }
  if (defaultDeviceNamePromise) return defaultDeviceNamePromise;

  defaultDeviceNamePromise = (async () => {
    const counterRef = doc(db, DEVICE_COUNTER_COLLECTION, DEVICE_COUNTER_DOC);
    try {
      const assignedNum = await runTransaction(db, async tx => {
        const snap = await tx.get(counterRef);
        if (!snap.exists()) {
          tx.set(counterRef, {
            nextNumber: 1,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          return 1;
        }
        const prevRaw = snap.data()?.nextNumber;
        const prev = typeof prevRaw === 'number' && Number.isFinite(prevRaw) ? Math.floor(prevRaw) : 0;
        const next = Math.max(1, prev + 1);
        tx.update(counterRef, {
          nextNumber: next,
          updatedAt: serverTimestamp(),
        });
        return next;
      });

      const assigned = String(assignedNum);
      setStoredDefaultDeviceName(assigned);
      if (!hasCustomRiderName()) {
        saveRiderName(assigned, false);
      }
      return assigned;
    } catch (error) {
      try {
        handleFirestoreError(error, OperationType.WRITE, `${DEVICE_COUNTER_COLLECTION}/${DEVICE_COUNTER_DOC}`);
      } catch {
        // Keep game playable offline/if counter rules are blocked; fall back to local default without burning persistence.
      }
      return getDefaultDeviceName();
    } finally {
      defaultDeviceNamePromise = null;
    }
  })();

  return defaultDeviceNamePromise;
}

function sanitizeBadgeDay(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(raw) ? raw : '';
}

function clampRunPayload(input: Omit<LeaderboardEntry, 'id' | 'createdAt' | 'updatedAt' | 'deviceTag' | 'dailyBadgeDay'> & { dailyBadgeDay?: string }) {
  const riderName = sanitizeRiderName(input.riderName);
  const bike = input.bike.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 26).toUpperCase() || 'YT TUES DH';
  const weather = normalizeWeatherMode(input.weather);
  const dailyBadgeDay = sanitizeBadgeDay(input.dailyBadgeDay);
  return {
    riderName,
    score: Math.min(1000000000, Math.max(0, Math.round(input.score))),
    bestAirM: Math.min(500, Math.max(0, Number(input.bestAirM.toFixed(1)))),
    topSpeedKmh: Math.min(300, Math.max(0, Math.round(input.topSpeedKmh))),
    distanceKm: Math.min(500, Math.max(0, Number(input.distanceKm.toFixed(2)))),
    landmarks: Math.min(50, Math.max(0, Math.round(input.landmarks))),
    totalLandmarks: Math.min(50, Math.max(1, Math.round(input.totalLandmarks))),
    bike,
    weather,
    dailyBadgeDay,
    deviceTag: getDeviceTag(),
  };
}

function readLocalCache(): LeaderboardEntry[] {
  try {
    const raw = localStorage.getItem(ENTRIES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is LeaderboardEntry => (
        Boolean(item)
        && typeof item.id === 'string'
        && typeof item.riderName === 'string'
        && typeof item.score === 'number'
        && typeof item.bestAirM === 'number'
        && typeof item.topSpeedKmh === 'number'
        && typeof item.distanceKm === 'number'
        && typeof item.createdAt === 'number'
      ))
      .map(item => ({
        ...item,
        riderName: sanitizeRiderName(item.riderName),
        score: Math.max(0, Math.round(item.score)),
        bestAirM: Math.max(0, Number(item.bestAirM.toFixed(1))),
        topSpeedKmh: Math.max(0, Math.round(item.topSpeedKmh)),
        distanceKm: Math.max(0, Number(item.distanceKm.toFixed(2))),
        landmarks: typeof item.landmarks === 'number' ? Math.max(0, Math.round(item.landmarks)) : 1,
        totalLandmarks: typeof item.totalLandmarks === 'number' ? Math.max(1, Math.round(item.totalLandmarks)) : 5,
        bike: typeof item.bike === 'string' && item.bike.trim() ? item.bike.slice(0, 26).toUpperCase() : 'YT TUES DH',
        weather: normalizeWeatherMode(item.weather),
        dailyBadgeDay: sanitizeBadgeDay(item.dailyBadgeDay),
        deviceTag: item.deviceTag === 'MOBILE' || item.deviceTag === 'TABLET' ? item.deviceTag : 'DESKTOP',
        updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : item.createdAt,
      }));
  } catch {
    return [];
  }
}

function writeLocalCache(entries: LeaderboardEntry[]): void {
  try {
    localStorage.setItem(ENTRIES_KEY, JSON.stringify(entries.slice(0, MAX_LOCAL_CACHE)));
  } catch {
    // Storage can be denied in private browsing.
  }
}

export function sortLeaderboard(entries: LeaderboardEntry[], sortBy: LeaderboardSort): LeaderboardEntry[] {
  return [...entries].sort((a, b) => {
    const diff = b[sortBy] - a[sortBy];
    if (Math.abs(diff) > 0.0001) return diff;
    if (b.score !== a.score) return b.score - a.score;
    return (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt);
  });
}

export function getCachedLeaderboardEntries(sortBy: LeaderboardSort = 'score'): LeaderboardEntry[] {
  return sortLeaderboard(readLocalCache(), sortBy);
}

export function getCachedTopScore(): number {
  const entries = getCachedLeaderboardEntries('score');
  return entries[0]?.score ?? 0;
}

function toTimestampMs(value: unknown): number {
  if (value instanceof Timestamp) return value.toMillis();
  if (value && typeof (value as { toMillis?: () => number }).toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis();
  }
  return Date.now();
}

function parseLeaderboardDoc(id: string, d: Record<string, unknown>): LeaderboardEntry {
  const createdAt = toTimestampMs(d.createdAt);
  const updatedAt = d.updatedAt ? toTimestampMs(d.updatedAt) : createdAt;
  return {
    id,
    riderName: sanitizeRiderName(typeof d.riderName === 'string' ? d.riderName : '1', '1'),
    score: typeof d.score === 'number' ? Math.max(0, Math.round(d.score)) : 0,
    bestAirM: typeof d.bestAirM === 'number' ? Math.max(0, Number(d.bestAirM.toFixed(1))) : 0,
    topSpeedKmh: typeof d.topSpeedKmh === 'number' ? Math.max(0, Math.round(d.topSpeedKmh)) : 0,
    distanceKm: typeof d.distanceKm === 'number' ? Math.max(0, Number(d.distanceKm.toFixed(2))) : 0,
    landmarks: typeof d.landmarks === 'number' ? Math.max(0, Math.round(d.landmarks)) : 1,
    totalLandmarks: typeof d.totalLandmarks === 'number' ? Math.max(1, Math.round(d.totalLandmarks)) : 5,
    bike: typeof d.bike === 'string' && d.bike.trim() ? d.bike.slice(0, 26).toUpperCase() : 'YT TUES DH',
    weather: normalizeWeatherMode(d.weather),
    dailyBadgeDay: sanitizeBadgeDay(d.dailyBadgeDay),
    deviceTag: d.deviceTag === 'MOBILE' || d.deviceTag === 'TABLET' ? d.deviceTag : 'DESKTOP',
    createdAt,
    updatedAt,
  };
}

export async function fetchDeviceLeaderboardRun(runId: string): Promise<LeaderboardEntry | null> {
  try {
    const snap = await getDoc(doc(db, LEADERBOARD_COLLECTION, runId));
    if (!snap.exists()) {
      const cleaned = readLocalCache().filter(e => e.id !== runId);
      writeLocalCache(cleaned);
      return null;
    }
    const entry = parseLeaderboardDoc(snap.id, snap.data());
    const merged = sortLeaderboard([entry, ...readLocalCache().filter(e => e.id !== runId)], 'score').slice(0, MAX_LOCAL_CACHE);
    writeLocalCache(merged);
    return entry;
  } catch {
    return readLocalCache().find(e => e.id === runId) ?? null;
  }
}

export async function fetchGlobalLeaderboard(sortBy: LeaderboardSort = 'score'): Promise<LeaderboardEntry[]> {
  try {
    const q = query(
      collection(db, LEADERBOARD_COLLECTION),
      orderBy(sortBy, 'desc'),
      limit(40),
    );
    const snap = await getDocs(q);
    const entries: LeaderboardEntry[] = snap.docs.map(docSnap =>
      parseLeaderboardDoc(docSnap.id, docSnap.data()),
    );
    if (sortBy === 'score') {
      writeLocalCache(entries);
    }
    return sortLeaderboard(entries, sortBy);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, LEADERBOARD_COLLECTION);
  }
}

export function subscribeGlobalLeaderboard(
  sortBy: LeaderboardSort,
  onEntries: (entries: LeaderboardEntry[]) => void,
  onError?: (error: unknown) => void,
): () => void {
  const q = query(
    collection(db, LEADERBOARD_COLLECTION),
    orderBy(sortBy, 'desc'),
    limit(40),
  );
  return onSnapshot(
    q,
    snap => {
      const entries = snap.docs.map(docSnap =>
        parseLeaderboardDoc(docSnap.id, docSnap.data()),
      );
      if (sortBy === 'score') {
        writeLocalCache(entries);
      }
      onEntries(sortLeaderboard(entries, sortBy));
    },
    error => {
      if (onError) {
        onError(error);
        return;
      }
      try {
        handleFirestoreError(error, OperationType.LIST, LEADERBOARD_COLLECTION);
      } catch {
        // Handled cleanly if no callback provided.
      }
    },
  );
}

export function subscribeTopGlobalScore(
  onScore: (score: number) => void,
): () => void {
  const q = query(
    collection(db, LEADERBOARD_COLLECTION),
    orderBy('score', 'desc'),
    limit(1),
  );
  return onSnapshot(
    q,
    snap => {
      if (snap.empty) {
        onScore(0);
        return;
      }
      const top = snap.docs[0].data();
      onScore(typeof top.score === 'number' ? Math.max(0, Math.round(top.score)) : 0);
    },
    () => {
      // Keep cached score if offline or blocked.
    },
  );
}

export async function fetchTopGlobalScore(): Promise<number> {
  try {
    const q = query(
      collection(db, LEADERBOARD_COLLECTION),
      orderBy('score', 'desc'),
      limit(1),
    );
    const snap = await getDocs(q);
    if (snap.empty) return getCachedTopScore();
    const top = snap.docs[0].data();
    return typeof top.score === 'number' ? Math.max(0, Math.round(top.score)) : 0;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, LEADERBOARD_COLLECTION);
  }
}

export async function saveGlobalLeaderboardRun(
  input: RunMetricsInput,
  options?: { runId?: string; updateExisting?: boolean },
): Promise<{ entry: LeaderboardEntry; rank: number; isNewBest: boolean }> {
  const payload = clampRunPayload(input);
  const runId = options?.runId || `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const localCache = readLocalCache().filter(e => e.id !== runId);
  const prevBest = localCache.reduce((max, e) => Math.max(max, e.score), 0);

  const now = Date.now();
  const entry: LeaderboardEntry = {
    id: runId,
    ...payload,
    createdAt: now,
    updatedAt: now,
  };

  // Update local cache immediately without leaving duplicate session rows.
  const mergedLocal = sortLeaderboard([entry, ...localCache], 'score').slice(0, MAX_LOCAL_CACHE);
  writeLocalCache(mergedLocal);

  const ref = doc(db, LEADERBOARD_COLLECTION, runId);
  let savedEntry = entry;

  const reconcileWithExisting = async (): Promise<void> => {
    const existingSnap = await getDoc(ref);
    if (!existingSnap.exists()) {
      await setDoc(ref, {
        ...payload,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return;
    }
    const existingEntry = parseLeaderboardDoc(existingSnap.id, existingSnap.data());
    const mergedRun = mergeBestRun(payload, existingEntry);
    const mergedPayload = clampRunPayload(mergedRun);
    if (shouldSyncRun(mergedPayload, existingEntry)) {
      await updateDoc(ref, {
        ...mergedPayload,
        updatedAt: serverTimestamp(),
      });
      savedEntry = {
        id: runId,
        ...mergedPayload,
        createdAt: existingEntry.createdAt,
        updatedAt: Date.now(),
      };
    } else {
      savedEntry = existingEntry;
    }
    const kept = sortLeaderboard([savedEntry, ...localCache], 'score').slice(0, MAX_LOCAL_CACHE);
    writeLocalCache(kept);
  };

  try {
    if (options?.updateExisting) {
      try {
        await updateDoc(ref, {
          ...payload,
          updatedAt: serverTimestamp(),
        });
      } catch (updateErr) {
        const code = typeof updateErr === 'object' && updateErr !== null && 'code' in updateErr
          ? String((updateErr as { code?: unknown }).code ?? '')
          : '';
        if (code === 'not-found') {
          await setDoc(ref, {
            ...payload,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          await reconcileWithExisting();
        }
      }
    } else {
      try {
        await setDoc(ref, {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (createErr) {
        try {
          await reconcileWithExisting();
        } catch {
          throw createErr;
        }
      }
    }
  } catch (error) {
    handleFirestoreError(
      error,
      options?.updateExisting ? OperationType.UPDATE : OperationType.CREATE,
      `${LEADERBOARD_COLLECTION}/${runId}`,
    );
  }

  let rank = mergedLocal.findIndex(e => e.id === runId) + 1 || 1;
  let isNewBest = savedEntry.score > 0 && savedEntry.score > prevBest;
  try {
    const higherSnap = await getCountFromServer(
      query(collection(db, LEADERBOARD_COLLECTION), where('score', '>', savedEntry.score)),
    );
    const higherCount = higherSnap.data().count;
    rank = higherCount + 1;
    isNewBest = savedEntry.score > 0 && higherCount === 0;
  } catch {
    // Keep local cache rank estimate if count aggregation fails offline.
  }

  return {
    entry: savedEntry,
    rank,
    isNewBest,
  };
}

export async function deleteLeaderboardEntry(runId: string): Promise<void> {
  const nextCache = readLocalCache().filter(e => e.id !== runId);
  writeLocalCache(nextCache);
  try {
    await deleteDoc(doc(db, LEADERBOARD_COLLECTION, runId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `${LEADERBOARD_COLLECTION}/${runId}`);
  }
}

export async function clearGlobalLeaderboard(): Promise<void> {
  removeStorageValue(ENTRIES_KEY);

  try {
    for (;;) {
      const q = query(collection(db, LEADERBOARD_COLLECTION), limit(100));
      const snap = await getDocs(q);
      if (snap.empty) break;
      if (snap.docs.length === 1) {
        await deleteDoc(snap.docs[0].ref);
        break;
      }
      const batch = writeBatch(db);
      snap.docs.forEach(d => batch.delete(d.ref));
      await batch.commit();
      if (snap.docs.length < 100) break;
    }

    try {
      await deleteDoc(doc(db, DEVICE_COUNTER_COLLECTION, DEVICE_COUNTER_DOC));
    } catch (counterErr) {
      const code = typeof counterErr === 'object' && counterErr !== null && 'code' in counterErr
        ? String((counterErr as { code?: unknown }).code ?? '')
        : '';
      if (code !== 'not-found') {
        throw counterErr;
      }
    }
    resetLocalDefaultDeviceName();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, LEADERBOARD_COLLECTION);
  }
}

export function formatRunTimestamp(createdAt: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - createdAt) / 1000));
  if (diffSec < 60) return 'JUST NOW';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}M AGO`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}H AGO`;
  const d = new Date(createdAt);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }).toUpperCase();
}
