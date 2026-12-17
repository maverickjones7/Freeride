import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from './firebase';
import type { ColorwayId } from './garage';
import type { RiderState, WeatherMode } from './types';

export type LobbyMode = 'FREERIDE' | 'RACE';
export type TransportMode = 'connecting' | 'ws' | 'p2p' | 'offline';

export interface LobbySummary {
  code: string;
  name: string;
  hostName: string;
  mode: LobbyMode;
  trailheadId: string;
  weather: WeatherMode;
  playerCount: number;
  maxPlayers: number;
  started: boolean;
  isPublic: boolean;
}

export interface LobbyMember {
  peerId: string;
  name: string;
  colorway: ColorwayId;
  bike: string;
  ready: boolean;
  isHost: boolean;
  joinedAt: number;
}

export interface LobbyRoomState {
  code: string;
  name: string;
  isPublic: boolean;
  mode: LobbyMode;
  trailheadId: string;
  weather: WeatherMode;
  maxPlayers: number;
  hostPeerId: string;
  started: boolean;
  countdownEndsAt: number;
  members: LobbyMember[];
}

export interface LobbyChatMessage {
  peerId: string;
  name: string;
  text: string;
  ts: number;
}

export interface LobbyRaceFinish {
  peerId: string;
  name: string;
  finishSec: number;
}

export interface RemoteRiderSnapshot {
  peerId: string;
  name: string;
  colorway: ColorwayId;
  bike: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
  lean: number;
  whip: number;
  steerAngle: number;
  speed: number;
  cadence: number;
  compression: number;
  frontCompression: number;
  rearCompression: number;
  airborne: boolean;
  crash: number;
  trick: string;
  region: string;
  score: number;
  lastSeenMs: number;
}

export interface CreateLobbyOptions {
  name: string;
  mode: LobbyMode;
  trailheadId: string;
  weather: WeatherMode;
  isPublic: boolean;
  maxPlayers: number;
}

export interface LobbyStartEvent {
  trailheadId: string;
  mode: LobbyMode;
  weather: WeatherMode;
  countdownMs: number;
}

export interface RiderProfile {
  name: string;
  colorway: ColorwayId;
  bike: string;
}

export interface MultiplayerSnapshot {
  transport: TransportMode;
  customServerUrl: string;
  myPeerId: string;
  lobbies: LobbySummary[];
  loadingLobbies: boolean;
  room: LobbyRoomState | null;
  chat: LobbyChatMessage[];
  raceFinishes: LobbyRaceFinish[];
  error: string;
  connectedPeers: number;
}

const CUSTOM_WS_URL_KEY = 'sunbreak.mpServerUrl';
const VALID_COLORWAYS = new Set<ColorwayId>(['SUNBREAK', 'GLACIER', 'SUMMIT', 'CARBON', 'CRIMSON']);
const VALID_WEATHERS = new Set<WeatherMode>(['DAWN', 'GOLDEN', 'RAIN', 'FOG', 'NIGHT']);
const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

function sanitizeLobbyName(raw: string, fallback: string): string {
  const clean = (val: string) =>
    val.replace(/[^A-Za-z0-9 _\-.!?:]/g, '').replace(/\s+/g, ' ').trim().slice(0, 28);
  return (clean(raw) || clean(fallback) || 'KOMOREBI SESSION').toUpperCase();
}

function sanitizeMemberName(raw: string, fallback = 'RIDER'): string {
  const cleaned = raw.replace(/[^A-Za-z0-9 _\-.]/g, '').replace(/\s+/g, ' ').trim().slice(0, 18);
  return (cleaned || fallback).slice(0, 18).toUpperCase();
}

function sanitizeTrailhead(raw: string, fallback = 'summit'): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_\-]/g, '').slice(0, 32);
  return cleaned || fallback;
}

function sanitizeBikeLabel(raw: string): string {
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 26);
  return (cleaned || 'YT TUES DH').toUpperCase();
}

function sanitizeColorway(raw: unknown): ColorwayId {
  if (typeof raw === 'string' && VALID_COLORWAYS.has(raw as ColorwayId)) {
    return raw as ColorwayId;
  }
  return 'SUNBREAK';
}

function sanitizeWeather(raw: unknown): WeatherMode {
  if (typeof raw === 'string' && VALID_WEATHERS.has(raw as WeatherMode)) {
    return raw as WeatherMode;
  }
  return 'DAWN';
}

function sanitizeCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function generateId(prefix: string, len = 10): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = `${prefix}_`;
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function isStaticHosting(): boolean {
  if (typeof window === 'undefined') return false;
  return window.location.hostname.endsWith('.github.io');
}

function defaultWsUrl(): string {
  if (typeof window === 'undefined') return '';
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

export function loadSavedMpServerUrl(): string {
  try {
    return localStorage.getItem(CUSTOM_WS_URL_KEY) ?? '';
  } catch {
    return '';
  }
}

export function normalizeMpServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let candidate = trimmed;
  if (/^https:\/\//i.test(candidate)) {
    candidate = `wss://${candidate.slice(8)}`;
  } else if (/^http:\/\//i.test(candidate)) {
    candidate = `ws://${candidate.slice(7)}`;
  } else if (!/^wss?:\/\//i.test(candidate)) {
    candidate = `wss://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return '';
    if (!parsed.pathname || parsed.pathname === '/') {
      parsed.pathname = '/ws';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

export function saveMpServerUrl(url: string): string {
  const clean = url.trim() ? normalizeMpServerUrl(url) : '';
  try {
    if (clean) localStorage.setItem(CUSTOM_WS_URL_KEY, clean);
    else localStorage.removeItem(CUSTOM_WS_URL_KEY);
  } catch {
    // Ignore storage error
  }
  return clean;
}

interface PeerConnectionEntry {
  peerId: string;
  pc: RTCPeerConnection;
  telemetryCh: RTCDataChannel | null;
  eventsCh: RTCDataChannel | null;
  makingOffer: boolean;
  iceQueue: RTCIceCandidateInit[];
}

export class MultiplayerClient {
  private transport: TransportMode = 'connecting';
  private customServerUrl = loadSavedMpServerUrl();
  private myPeerId = generateId('p', 9);
  private profile: RiderProfile = { name: 'RIDER', colorway: 'SUNBREAK', bike: 'YT TUES DH' };

  private lobbies: LobbySummary[] = [];
  private loadingLobbies = false;
  private room: LobbyRoomState | null = null;
  private chat: LobbyChatMessage[] = [];
  private raceFinishes: LobbyRaceFinish[] = [];
  private error = '';

  readonly remoteRiders = new Map<string, RemoteRiderSnapshot>();

  private ws: WebSocket | null = null;
  private wsConnectTimer: number | null = null;
  private wsRetryTimer: number | null = null;
  private lastStateSentMs = 0;

  // P2P Cloud (Firestore signaling + WebRTC DataChannels)
  private p2pUnsubRoom: Unsubscribe | null = null;
  private p2pUnsubMembers: Unsubscribe | null = null;
  private p2pUnsubSignals: Unsubscribe | null = null;
  private p2pHeartbeatTimer: number | null = null;
  private p2pHostStartedSeen = false;
  private p2pMemberExists = false;
  private p2pLastStartMs = 0;
  private p2pPendingStart: { ev: LobbyStartEvent; at: number } | null = null;
  private peers = new Map<string, PeerConnectionEntry>();

  private onChangeCb?: (snap: MultiplayerSnapshot) => void;
  private onStartCb?: (ev: LobbyStartEvent) => void;
  private onChatCb?: (msg: LobbyChatMessage) => void;
  private onRaceFinishCb?: (fin: LobbyRaceFinish) => void;

  constructor(callbacks?: {
    onChange?: (snap: MultiplayerSnapshot) => void;
    onStart?: (ev: LobbyStartEvent) => void;
    onChat?: (msg: LobbyChatMessage) => void;
    onRaceFinish?: (fin: LobbyRaceFinish) => void;
  }) {
    this.onChangeCb = callbacks?.onChange;
    this.onStartCb = callbacks?.onStart;
    this.onChatCb = callbacks?.onChat;
    this.onRaceFinishCb = callbacks?.onRaceFinish;
  }

  getSnapshot(): MultiplayerSnapshot {
    let connectedPeers = 0;
    if (this.transport === 'ws') {
      connectedPeers = Math.max(0, (this.room?.members.length ?? 1) - 1);
    } else if (this.transport === 'p2p') {
      for (const entry of this.peers.values()) {
        if (entry.telemetryCh?.readyState === 'open' || entry.eventsCh?.readyState === 'open') {
          connectedPeers++;
        }
      }
    }
    return {
      transport: this.transport,
      customServerUrl: this.customServerUrl,
      myPeerId: this.myPeerId,
      lobbies: this.lobbies,
      loadingLobbies: this.loadingLobbies,
      room: this.room,
      chat: this.chat,
      raceFinishes: this.raceFinishes,
      error: this.error,
      connectedPeers,
    };
  }

  private emit() {
    this.onChangeCb?.(this.getSnapshot());
  }

  private setError(message: string) {
    this.error = message;
    this.emit();
  }

  connect() {
    this.clearTimers();
    this.closeWs();
    this.cleanupP2pRoomSync();
    this.error = '';

    const targetUrl = this.customServerUrl || (isStaticHosting() ? '' : defaultWsUrl());
    if (!targetUrl) {
      this.activateP2pTransport();
      return;
    }

    this.transport = 'connecting';
    this.loadingLobbies = true;
    this.emit();

    let settled = false;
    try {
      const ws = new WebSocket(targetUrl);
      this.ws = ws;

      this.wsConnectTimer = window.setTimeout(() => {
        if (!settled && this.ws === ws) {
          settled = true;
          try { ws.close(); } catch {}
          this.ws = null;
          this.activateP2pTransport();
        }
      }, 2200);

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        settled = true;
        if (this.wsConnectTimer !== null) {
          clearTimeout(this.wsConnectTimer);
          this.wsConnectTimer = null;
        }
        this.transport = 'ws';
        this.error = '';
        this.sendWs({ type: 'lobby:list', profile: this.profile });
        this.emit();
      });

      ws.addEventListener('message', ev => {
        if (this.ws !== ws) return;
        this.handleWsMessage(String(ev.data));
      });

      ws.addEventListener('error', () => {
        if (!settled && this.ws === ws) {
          settled = true;
          if (this.wsConnectTimer !== null) {
            clearTimeout(this.wsConnectTimer);
            this.wsConnectTimer = null;
          }
          try { ws.close(); } catch {}
          this.ws = null;
          this.activateP2pTransport();
        }
      });

      ws.addEventListener('close', () => {
        if (this.ws !== ws) return;
        this.ws = null;
        if (!settled) {
          settled = true;
          this.activateP2pTransport();
          return;
        }
        // Unexpected drop after being connected: recover smoothly to P2P or retry WS
        if (this.transport === 'ws') {
          this.room = null;
          this.remoteRiders.clear();
          this.activateP2pTransport();
        }
      });
    } catch {
      this.activateP2pTransport();
    }
  }

  private activateP2pTransport() {
    this.transport = 'p2p';
    this.emit();
    void this.refreshLobbies();
  }

  setServerUrl(url: string) {
    const trimmed = url.trim();
    const normalized = trimmed ? normalizeMpServerUrl(trimmed) : '';
    if (trimmed && !normalized) {
      this.setError('INVALID SERVER URL (USE WSS://HOST/WS)');
      return;
    }
    const prevRoom = this.room;
    if (prevRoom) {
      void this.leaveLobby();
    }
    this.customServerUrl = saveMpServerUrl(normalized);
    this.connect();
  }

  setProfile(next: Partial<RiderProfile>) {
    this.profile = {
      name: next.name !== undefined ? sanitizeMemberName(next.name, this.profile.name) : this.profile.name,
      colorway: next.colorway !== undefined ? sanitizeColorway(next.colorway) : this.profile.colorway,
      bike: next.bike !== undefined ? sanitizeBikeLabel(next.bike) : this.profile.bike,
    };
    if (this.transport === 'ws') {
      this.sendWs({ type: 'profile:update', profile: this.profile });
    } else if (this.transport === 'p2p' && this.room && this.p2pMemberExists) {
      const memberRef = doc(db, 'lobbies', this.room.code, 'members', this.myPeerId);
      void updateDoc(memberRef, {
        name: this.profile.name,
        colorway: this.profile.colorway,
        bike: this.profile.bike,
        updatedAt: serverTimestamp(),
      }).catch(() => {});
      if (this.room.hostPeerId === this.myPeerId) {
        const roomRef = doc(db, 'lobbies', this.room.code);
        void updateDoc(roomRef, {
          hostName: this.profile.name,
          updatedAt: serverTimestamp(),
        }).catch(() => {});
      }
    }
  }

  async refreshLobbies() {
    this.error = '';
    if (this.transport === 'ws') {
      this.sendWs({ type: 'lobby:list' });
      return;
    }
    if (this.transport === 'connecting') {
      this.loadingLobbies = true;
      this.emit();
      return;
    }
    if (this.transport !== 'p2p') return;
    this.loadingLobbies = true;
    this.emit();
    try {
      const q = query(collection(db, 'lobbies'), where('isPublic', '==', true), limit(20));
      const snap = await getDocs(q);
      const now = Date.now();
      const items: LobbySummary[] = [];
      for (const d of snap.docs) {
        const data = d.data();
        const updatedMs = data.updatedAt && typeof data.updatedAt.toMillis === 'function'
          ? data.updatedAt.toMillis()
          : now;
        const playerCount = Number(data.playerCount) || 0;
        // Skip dead/stale rooms older than 4 minutes without heartbeat
        if (playerCount <= 0 || now - updatedMs > 4 * 60 * 1000) continue;
        items.push({
          code: String(data.code || d.id),
          name: String(data.name || 'KOMOREBI LOBBY'),
          hostName: String(data.hostName || 'RIDER'),
          mode: data.mode === 'RACE' ? 'RACE' : 'FREERIDE',
          trailheadId: String(data.trailheadId || 'summit'),
          weather: sanitizeWeather(data.weather),
          playerCount,
          maxPlayers: Number(data.maxPlayers) || 8,
          started: Boolean(data.started),
          isPublic: Boolean(data.isPublic),
        });
      }
      items.sort((a, b) => {
        if (a.started !== b.started) return a.started ? 1 : -1;
        if (b.playerCount !== a.playerCount) return b.playerCount - a.playerCount;
        return a.name.localeCompare(b.name);
      });
      this.lobbies = items;
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.LIST, 'lobbies');
      } catch {
        this.error = 'UNABLE TO REFRESH CLOUD LOBBIES';
      }
    } finally {
      this.loadingLobbies = false;
      this.emit();
    }
  }

  async createLobby(opts: CreateLobbyOptions) {
    this.error = '';
    const cleanName = sanitizeLobbyName(opts.name, `${this.profile.name} SESSION`);
    const cleanTrailhead = sanitizeTrailhead(opts.trailheadId, 'summit');
    const cleanWeather = sanitizeWeather(opts.weather);
    const maxPlayers = Math.max(2, Math.min(12, Math.round(opts.maxPlayers || 8)));
    const mode: LobbyMode = opts.mode === 'RACE' ? 'RACE' : 'FREERIDE';

    if (this.transport === 'ws') {
      this.sendWs({
        type: 'lobby:create',
        profile: this.profile,
        name: cleanName,
        mode,
        trailheadId: cleanTrailhead,
        weather: cleanWeather,
        isPublic: opts.isPublic,
        maxPlayers,
      });
      return;
    }

    if (this.transport !== 'p2p') {
      this.setError('MULTIPLAYER OFFLINE');
      return;
    }

    await this.leaveLobby();
    const code = generateRoomCode();
    const roomRef = doc(db, 'lobbies', code);
    const memberRef = doc(db, 'lobbies', code, 'members', this.myPeerId);

    try {
      await setDoc(roomRef, {
        code,
        name: cleanName,
        hostPeerId: this.myPeerId,
        hostName: this.profile.name,
        mode,
        trailheadId: cleanTrailhead,
        weather: cleanWeather,
        isPublic: opts.isPublic,
        maxPlayers,
        playerCount: 1,
        started: false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await setDoc(memberRef, {
        peerId: this.myPeerId,
        name: this.profile.name,
        colorway: this.profile.colorway,
        bike: this.profile.bike,
        ready: true,
        isHost: true,
        joinedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      this.p2pMemberExists = true;
      this.p2pHostStartedSeen = false;
      this.chat = [];
      this.raceFinishes = [];
      this.room = {
        code,
        name: cleanName,
        isPublic: opts.isPublic,
        mode,
        trailheadId: cleanTrailhead,
        weather: cleanWeather,
        maxPlayers,
        hostPeerId: this.myPeerId,
        started: false,
        countdownEndsAt: 0,
        members: [{
          peerId: this.myPeerId,
          name: this.profile.name,
          colorway: this.profile.colorway,
          bike: this.profile.bike,
          ready: true,
          isHost: true,
          joinedAt: Date.now(),
        }],
      };
      this.subscribeP2pRoom(code);
      this.emit();
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.CREATE, `lobbies/${code}`);
      } catch {
        this.setError('COULD NOT CREATE CLOUD LOBBY');
      }
    }
  }

  async joinLobby(rawCode: string) {
    this.error = '';
    const code = sanitizeCode(rawCode);
    if (code.length !== 6) {
      this.setError('ENTER A 6-CHARACTER LOBBY CODE');
      return;
    }

    if (this.transport === 'ws') {
      this.sendWs({ type: 'lobby:join', code, profile: this.profile });
      return;
    }

    if (this.transport !== 'p2p') {
      this.setError('MULTIPLAYER OFFLINE');
      return;
    }

    if (this.room?.code === code) return;
    await this.leaveLobby();

    const roomRef = doc(db, 'lobbies', code);
    try {
      const snap = await getDoc(roomRef);
      if (!snap.exists()) {
        this.setError(`LOBBY ${code} NOT FOUND`);
        return;
      }
      const data = snap.data();
      const maxPlayers = Number(data.maxPlayers) || 8;
      const currentCount = Number(data.playerCount) || 0;
      if (currentCount >= maxPlayers) {
        this.setError(`LOBBY ${code} IS FULL (${maxPlayers}/${maxPlayers})`);
        return;
      }

      const memberRef = doc(db, 'lobbies', code, 'members', this.myPeerId);
      await setDoc(memberRef, {
        peerId: this.myPeerId,
        name: this.profile.name,
        colorway: this.profile.colorway,
        bike: this.profile.bike,
        ready: false,
        isHost: false,
        joinedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await updateDoc(roomRef, {
        playerCount: Math.min(maxPlayers, currentCount + 1),
        updatedAt: serverTimestamp(),
      });

      this.p2pMemberExists = true;
      this.p2pHostStartedSeen = Boolean(data.started);
      this.chat = [];
      this.raceFinishes = [];
      this.room = {
        code,
        name: String(data.name || 'KOMOREBI LOBBY'),
        isPublic: Boolean(data.isPublic),
        mode: data.mode === 'RACE' ? 'RACE' : 'FREERIDE',
        trailheadId: String(data.trailheadId || 'summit'),
        weather: sanitizeWeather(data.weather),
        maxPlayers,
        hostPeerId: String(data.hostPeerId || ''),
        started: Boolean(data.started),
        countdownEndsAt: 0,
        members: [],
      };
      this.subscribeP2pRoom(code);
      this.emit();
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.WRITE, `lobbies/${code}`);
      } catch {
        this.setError(`COULD NOT JOIN LOBBY ${code}`);
      }
    }
  }

  async leaveLobby() {
    this.error = '';
    this.remoteRiders.clear();
    this.chat = [];
    this.raceFinishes = [];

    if (this.transport === 'ws') {
      if (this.room) {
        this.room = null;
        this.sendWs({ type: 'lobby:leave' });
        this.emit();
      }
      return;
    }

    const active = this.room;
    this.room = null;
    this.cleanupP2pRoomSync();
    this.emit();

    if (this.transport === 'p2p' && active) {
      const code = active.code;
      const remaining = active.members.filter(m => m.peerId !== this.myPeerId);
      const roomRef = doc(db, 'lobbies', code);
      const memberRef = doc(db, 'lobbies', code, 'members', this.myPeerId);
      try {
        await deleteDoc(memberRef).catch(() => {});
        if (remaining.length === 0) {
          await deleteDoc(roomRef).catch(() => {});
        } else {
          const nextHost = remaining[0];
          const updatePayload: Record<string, unknown> = {
            playerCount: remaining.length,
            updatedAt: serverTimestamp(),
          };
          if (active.hostPeerId === this.myPeerId && nextHost) {
            updatePayload.hostPeerId = nextHost.peerId;
            updatePayload.hostName = nextHost.name;
          }
          await updateDoc(roomRef, updatePayload).catch(() => {});
        }
      } catch {
        // Ignore teardown races
      }
      void this.refreshLobbies();
    }
  }

  toggleReady() {
    if (!this.room) return;
    const me = this.room.members.find(m => m.peerId === this.myPeerId);
    const nextReady = !(me?.ready ?? false);
    if (this.transport === 'ws') {
      this.sendWs({ type: 'lobby:ready', ready: nextReady });
      return;
    }
    if (this.transport === 'p2p' && this.p2pMemberExists) {
      const memberRef = doc(db, 'lobbies', this.room.code, 'members', this.myPeerId);
      void updateDoc(memberRef, {
        ready: nextReady,
        updatedAt: serverTimestamp(),
      }).catch(() => {});
    }
  }

  updateConfig(cfg: Partial<{ mode: LobbyMode; trailheadId: string; weather: WeatherMode }>) {
    if (!this.room || this.room.hostPeerId !== this.myPeerId) return;
    if (this.transport === 'ws') {
      this.sendWs({ type: 'lobby:config', ...cfg });
      return;
    }
    if (this.transport === 'p2p') {
      const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
      if (cfg.mode === 'FREERIDE' || cfg.mode === 'RACE') payload.mode = cfg.mode;
      if (cfg.trailheadId) payload.trailheadId = sanitizeTrailhead(cfg.trailheadId, this.room.trailheadId);
      if (cfg.weather) payload.weather = sanitizeWeather(cfg.weather);
      void updateDoc(doc(db, 'lobbies', this.room.code), payload).catch(() => {});
    }
  }

  startSession() {
    if (!this.room || this.room.hostPeerId !== this.myPeerId) return;
    if (this.transport === 'ws') {
      this.sendWs({ type: 'lobby:start' });
      return;
    }
    if (this.transport === 'p2p') {
      const countdownMs = this.room.mode === 'RACE' ? 3200 : 1200;
      const startEvent: LobbyStartEvent = {
        trailheadId: this.room.trailheadId,
        mode: this.room.mode,
        weather: this.room.weather,
        countdownMs,
      };
      this.raceFinishes = [];
      this.p2pPendingStart = { ev: startEvent, at: Date.now() };
      this.broadcastP2pEvent({ type: 'lobby:start', ...startEvent });
      this.p2pHostStartedSeen = true;
      this.p2pLastStartMs = Date.now();
      void updateDoc(doc(db, 'lobbies', this.room.code), {
        started: true,
        updatedAt: serverTimestamp(),
      }).catch(() => {});
      this.onStartCb?.(startEvent);
      this.emit();
    }
  }

  sendChat(rawText: string) {
    if (!this.room) return;
    const text = rawText.replace(/[^A-Za-z0-9 _\-.!?:]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80).toUpperCase();
    if (!text) return;
    if (this.transport === 'ws') {
      this.sendWs({ type: 'lobby:chat', text });
      return;
    }
    if (this.transport === 'p2p') {
      const msg: LobbyChatMessage = {
        peerId: this.myPeerId,
        name: this.profile.name,
        text,
        ts: Date.now(),
      };
      this.pushChatMessage(msg);
      this.broadcastP2pEvent({ type: 'lobby:chat', ...msg });
    }
  }

  reportRaceFinish(finishSec: number) {
    if (!this.room || this.room.mode !== 'RACE') return;
    const clamped = Math.max(0, Math.min(3600, Math.round(finishSec * 10) / 10));
    if (this.transport === 'ws') {
      this.sendWs({ type: 'lobby:finish', finishSec: clamped });
      return;
    }
    if (this.transport === 'p2p') {
      const fin: LobbyRaceFinish = { peerId: this.myPeerId, name: this.profile.name, finishSec: clamped };
      this.recordRaceFinish(fin);
      this.broadcastP2pEvent({ type: 'lobby:finish', ...fin });
    }
  }

  sendRiderState(state: RiderState) {
    if (!this.room) return;
    const now = performance.now();
    if (now - this.lastStateSentMs < 48) return; // ~20Hz cap
    this.lastStateSentMs = now;

    const compact = {
      x: Math.round(state.position.x * 100) / 100,
      y: Math.round(state.position.y * 100) / 100,
      z: Math.round(state.position.z * 100) / 100,
      yaw: Math.round(state.yaw * 1000) / 1000,
      pitch: Math.round(state.pitch * 1000) / 1000,
      roll: Math.round(state.roll * 1000) / 1000,
      lean: Math.round(state.lean * 100) / 100,
      whip: Math.round(state.whip * 100) / 100,
      steerAngle: Math.round(state.steerAngle * 100) / 100,
      speed: Math.round(state.speed * 10) / 10,
      cadence: Math.round(state.cadence * 100) / 100,
      compression: Math.round(state.compression * 100) / 100,
      frontCompression: Math.round(state.frontCompression * 100) / 100,
      rearCompression: Math.round(state.rearCompression * 100) / 100,
      airborne: state.airborne,
      crash: Math.round(state.crash * 10) / 10,
      trick: state.trick.slice(0, 24),
      region: state.region.slice(0, 24),
      score: Math.round(state.score),
    };

    if (this.transport === 'ws') {
      this.sendWs({ type: 'rider:state', state: compact });
      return;
    }

    if (this.transport === 'p2p') {
      const packet = JSON.stringify({
        type: 'rider:state',
        peerId: this.myPeerId,
        name: this.profile.name,
        colorway: this.profile.colorway,
        bike: this.profile.bike,
        state: compact,
      });
      for (const entry of this.peers.values()) {
        if (entry.telemetryCh?.readyState === 'open') {
          try { entry.telemetryCh.send(packet); } catch {}
        }
      }
    }
  }

  private pushChatMessage(msg: LobbyChatMessage) {
    this.chat = [...this.chat.slice(-24), msg];
    this.onChatCb?.(msg);
    this.emit();
  }

  private recordRaceFinish(fin: LobbyRaceFinish) {
    const existingIdx = this.raceFinishes.findIndex(f => f.peerId === fin.peerId);
    if (existingIdx >= 0) {
      if (fin.finishSec >= this.raceFinishes[existingIdx].finishSec) return;
      this.raceFinishes = this.raceFinishes.map((f, i) => (i === existingIdx ? fin : f));
    } else {
      this.raceFinishes = [...this.raceFinishes, fin].sort((a, b) => a.finishSec - b.finishSec);
    }
    this.onRaceFinishCb?.(fin);
    this.emit();
  }

  // --- WebSocket Handlers ---

  private sendWs(payload: unknown) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private closeWs() {
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
  }

  private clearTimers() {
    if (this.wsConnectTimer !== null) {
      clearTimeout(this.wsConnectTimer);
      this.wsConnectTimer = null;
    }
    if (this.wsRetryTimer !== null) {
      clearTimeout(this.wsRetryTimer);
      this.wsRetryTimer = null;
    }
  }

  private handleWsMessage(raw: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    switch (msg.type) {
      case 'hello': {
        if (typeof msg.peerId === 'string') this.myPeerId = msg.peerId;
        if (Array.isArray(msg.lobbies)) this.lobbies = msg.lobbies as LobbySummary[];
        this.loadingLobbies = false;
        this.sendWs({ type: 'profile:update', profile: this.profile });
        this.emit();
        break;
      }
      case 'lobby:list': {
        if (Array.isArray(msg.lobbies)) this.lobbies = msg.lobbies as LobbySummary[];
        this.loadingLobbies = false;
        this.emit();
        break;
      }
      case 'lobby:joined':
      case 'lobby:update': {
        const lobby = msg.lobby as LobbyRoomState | undefined;
        if (lobby) {
          const isNewJoin = msg.type === 'lobby:joined';
          if (isNewJoin) {
            this.chat = [];
            this.raceFinishes = [];
            this.remoteRiders.clear();
          } else {
            const activeIds = new Set(lobby.members.map(m => m.peerId));
            for (const peerId of this.remoteRiders.keys()) {
              if (!activeIds.has(peerId)) this.remoteRiders.delete(peerId);
            }
          }
          this.room = lobby;
          this.error = '';
          this.emit();
        }
        break;
      }
      case 'lobby:left': {
        this.room = null;
        this.remoteRiders.clear();
        if (Array.isArray(msg.lobbies)) this.lobbies = msg.lobbies as LobbySummary[];
        this.emit();
        break;
      }
      case 'lobby:error': {
        this.setError(typeof msg.message === 'string' ? msg.message : 'LOBBY ERROR');
        break;
      }
      case 'lobby:start': {
        if (msg.lobby) this.room = msg.lobby as LobbyRoomState;
        this.raceFinishes = [];
        const ev: LobbyStartEvent = {
          trailheadId: typeof msg.trailheadId === 'string' ? msg.trailheadId : 'summit',
          mode: msg.mode === 'RACE' ? 'RACE' : 'FREERIDE',
          weather: sanitizeWeather(msg.weather),
          countdownMs: typeof msg.countdownMs === 'number' ? msg.countdownMs : 1200,
        };
        this.onStartCb?.(ev);
        this.emit();
        break;
      }
      case 'lobby:chat': {
        if (typeof msg.peerId === 'string' && typeof msg.text === 'string') {
          this.pushChatMessage({
            peerId: msg.peerId,
            name: typeof msg.name === 'string' ? msg.name : 'RIDER',
            text: msg.text,
            ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
          });
        }
        break;
      }
      case 'lobby:finish': {
        if (typeof msg.peerId === 'string' && typeof msg.finishSec === 'number') {
          this.recordRaceFinish({
            peerId: msg.peerId,
            name: typeof msg.name === 'string' ? msg.name : 'RIDER',
            finishSec: msg.finishSec,
          });
        }
        break;
      }
      case 'rider:leave': {
        if (typeof msg.peerId === 'string') {
          this.remoteRiders.delete(msg.peerId);
        }
        break;
      }
      case 'rider:state': {
        this.ingestRemoteState(msg);
        break;
      }
      default:
        break;
    }
  }

  private ingestRemoteState(msg: Record<string, unknown>) {
    const peerId = typeof msg.peerId === 'string' ? msg.peerId : '';
    if (!peerId || peerId === this.myPeerId) return;
    const s = msg.state as Record<string, unknown> | undefined;
    if (!s || typeof s !== 'object') return;
    const num = (v: unknown, fb = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fb);
    this.remoteRiders.set(peerId, {
      peerId,
      name: typeof msg.name === 'string' ? msg.name : 'RIDER',
      colorway: sanitizeColorway(msg.colorway),
      bike: typeof msg.bike === 'string' ? msg.bike : 'YT TUES DH',
      x: num(s.x),
      y: num(s.y),
      z: num(s.z),
      yaw: num(s.yaw),
      pitch: num(s.pitch),
      roll: num(s.roll),
      lean: num(s.lean),
      whip: num(s.whip),
      steerAngle: num(s.steerAngle),
      speed: num(s.speed),
      cadence: num(s.cadence),
      compression: num(s.compression),
      frontCompression: num(s.frontCompression),
      rearCompression: num(s.rearCompression),
      airborne: Boolean(s.airborne),
      crash: num(s.crash),
      trick: typeof s.trick === 'string' ? s.trick : '',
      region: typeof s.region === 'string' ? s.region : '',
      score: Math.round(num(s.score)),
      lastSeenMs: performance.now(),
    });
  }

  // --- P2P Cloud (Firestore Signaling + WebRTC DataChannels) ---

  private subscribeP2pRoom(code: string) {
    this.cleanupP2pRoomSync();

    const roomRef = doc(db, 'lobbies', code);
    this.p2pUnsubRoom = onSnapshot(roomRef, snap => {
      if (!snap.exists()) {
        if (this.room?.code === code) {
          this.room = null;
          this.cleanupP2pRoomSync();
          this.setError('HOST CLOSED THE LOBBY');
        }
        return;
      }
      const data = snap.data();
      const prevStarted = this.p2pHostStartedSeen;
      const nextStarted = Boolean(data.started);
      this.p2pHostStartedSeen = nextStarted;

      const updatedRoom: LobbyRoomState = {
        code,
        name: String(data.name || 'KOMOREBI LOBBY'),
        isPublic: Boolean(data.isPublic),
        mode: data.mode === 'RACE' ? 'RACE' : 'FREERIDE',
        trailheadId: String(data.trailheadId || 'summit'),
        weather: sanitizeWeather(data.weather),
        maxPlayers: Number(data.maxPlayers) || 8,
        hostPeerId: String(data.hostPeerId || ''),
        started: nextStarted,
        countdownEndsAt: 0,
        members: this.room?.members ?? [],
      };
      this.room = updatedRoom;

      if (updatedRoom.hostPeerId === this.myPeerId && this.p2pMemberExists) {
        const me = updatedRoom.members.find(m => m.peerId === this.myPeerId);
        if (me && !me.isHost) {
          void updateDoc(doc(db, 'lobbies', code, 'members', this.myPeerId), {
            isHost: true,
            updatedAt: serverTimestamp(),
          }).catch(() => {});
        }
      }

      // Fallback start trigger if Firestore started flips true before DataChannel connects
      if (!prevStarted && nextStarted && updatedRoom.hostPeerId !== this.myPeerId && Date.now() - this.p2pLastStartMs > 6000) {
        this.p2pLastStartMs = Date.now();
        const countdownMs = updatedRoom.mode === 'RACE' ? 3200 : 1200;
        this.raceFinishes = [];
        this.onStartCb?.({
          trailheadId: updatedRoom.trailheadId,
          mode: updatedRoom.mode,
          weather: updatedRoom.weather,
          countdownMs,
        });
      }
      this.emit();
    }, () => {});

    const membersCol = collection(db, 'lobbies', code, 'members');
    this.p2pUnsubMembers = onSnapshot(membersCol, snap => {
      if (!this.room || this.room.code !== code) return;
      const now = Date.now();
      const staleIds: string[] = [];
      const rawMembers: LobbyMember[] = [];
      for (const d of snap.docs) {
        const m = d.data();
        const peerId = String(m.peerId || d.id);
        const joinedMs = m.joinedAt && typeof m.joinedAt.toMillis === 'function' ? m.joinedAt.toMillis() : now;
        const updatedMs = m.updatedAt && typeof m.updatedAt.toMillis === 'function' ? m.updatedAt.toMillis() : now;
        if (peerId !== this.myPeerId && now - updatedMs > 150_000) {
          staleIds.push(peerId);
          continue;
        }
        rawMembers.push({
          peerId,
          name: String(m.name || 'RIDER'),
          colorway: sanitizeColorway(m.colorway),
          bike: String(m.bike || 'YT TUES DH'),
          ready: Boolean(m.ready),
          isHost: Boolean(m.isHost),
          joinedAt: joinedMs,
        });
      }
      const members = rawMembers.sort((a, b) => a.joinedAt - b.joinedAt);

      this.room = { ...this.room, members };
      this.syncP2pConnections(code, members);

      // Clean up stale members & perform automatic host failover by eldest remaining peer
      if (members.length > 0) {
        const eldest = members[0];
        const hostMissing = !members.some(m => m.peerId === this.room!.hostPeerId);
        if (eldest.peerId === this.myPeerId && (hostMissing || staleIds.length > 0)) {
          for (const deadId of staleIds) {
            void deleteDoc(doc(db, 'lobbies', code, 'members', deadId)).catch(() => {});
          }
          const roomUpdate: Record<string, unknown> = {
            playerCount: members.length,
            updatedAt: serverTimestamp(),
          };
          if (hostMissing) {
            roomUpdate.hostPeerId = this.myPeerId;
            roomUpdate.hostName = this.profile.name;
            void updateDoc(doc(db, 'lobbies', code, 'members', this.myPeerId), {
              isHost: true,
              updatedAt: serverTimestamp(),
            }).catch(() => {});
          }
          void updateDoc(roomRef, roomUpdate).catch(() => {});
        }
      }
      this.emit();
    }, () => {});

    const signalsQuery = query(
      collection(db, 'lobbies', code, 'signals'),
      where('toPeerId', '==', this.myPeerId),
      limit(30),
    );
    this.p2pUnsubSignals = onSnapshot(signalsQuery, snap => {
      for (const change of snap.docChanges()) {
        if (change.type !== 'added') continue;
        const data = change.doc.data();
        void this.handleIncomingSignal(code, data).finally(() => {
          void deleteDoc(change.doc.ref).catch(() => {});
        });
      }
    }, () => {});

    // Gentle 35s keepalive on own member doc & room timestamp (host)
    this.p2pHeartbeatTimer = window.setInterval(() => {
      if (!this.room || this.room.code !== code || !this.p2pMemberExists) return;
      void updateDoc(doc(db, 'lobbies', code, 'members', this.myPeerId), {
        updatedAt: serverTimestamp(),
      }).catch(() => {});
      if (this.room.hostPeerId === this.myPeerId) {
        void updateDoc(roomRef, {
          playerCount: Math.max(1, this.room.members.length),
          updatedAt: serverTimestamp(),
        }).catch(() => {});
      }
    }, 35000);
  }

  private cleanupP2pRoomSync() {
    if (this.p2pUnsubRoom) { this.p2pUnsubRoom(); this.p2pUnsubRoom = null; }
    if (this.p2pUnsubMembers) { this.p2pUnsubMembers(); this.p2pUnsubMembers = null; }
    if (this.p2pUnsubSignals) { this.p2pUnsubSignals(); this.p2pUnsubSignals = null; }
    if (this.p2pHeartbeatTimer !== null) {
      clearInterval(this.p2pHeartbeatTimer);
      this.p2pHeartbeatTimer = null;
    }
    this.p2pMemberExists = false;
    this.p2pPendingStart = null;
    for (const entry of this.peers.values()) {
      try { entry.pc.close(); } catch {}
    }
    this.peers.clear();
  }

  private syncP2pConnections(code: string, members: LobbyMember[]) {
    const activeIds = new Set(members.map(m => m.peerId));
    for (const [peerId, entry] of this.peers) {
      if (!activeIds.has(peerId)) {
        try { entry.pc.close(); } catch {}
        this.peers.delete(peerId);
        this.remoteRiders.delete(peerId);
      }
    }

    for (const m of members) {
      if (m.peerId === this.myPeerId) continue;
      if (!this.peers.has(m.peerId)) {
        const initiator = this.myPeerId < m.peerId;
        this.createPeerConnection(code, m.peerId, initiator);
      }
    }
  }

  private createPeerConnection(code: string, remotePeerId: string, initiator: boolean): PeerConnectionEntry {
    const pc = new RTCPeerConnection(RTC_CONFIG);
    const entry: PeerConnectionEntry = {
      peerId: remotePeerId,
      pc,
      telemetryCh: null,
      eventsCh: null,
      makingOffer: false,
      iceQueue: [],
    };
    this.peers.set(remotePeerId, entry);

    const bindChannel = (ch: RTCDataChannel) => {
      if (ch.label === 'telemetry') {
        entry.telemetryCh = ch;
        ch.onmessage = ev => this.handleP2pDataMessage(String(ev.data));
      } else if (ch.label === 'events') {
        entry.eventsCh = ch;
        ch.onmessage = ev => this.handleP2pDataMessage(String(ev.data));
      }
      ch.onopen = () => {
        if (
          ch.label === 'events' &&
          this.room?.hostPeerId === this.myPeerId &&
          this.p2pPendingStart &&
          Date.now() - this.p2pPendingStart.at < 6000
        ) {
          const remaining = Math.max(0, this.p2pPendingStart.ev.countdownMs - (Date.now() - this.p2pPendingStart.at));
          try {
            ch.send(JSON.stringify({
              type: 'lobby:start',
              ...this.p2pPendingStart.ev,
              countdownMs: remaining,
            }));
          } catch {}
        }
        this.emit();
      };
      ch.onclose = () => this.emit();
    };

    if (initiator) {
      bindChannel(pc.createDataChannel('telemetry', { ordered: false, maxRetransmits: 0 }));
      bindChannel(pc.createDataChannel('events', { ordered: true }));
    } else {
      pc.ondatachannel = ev => bindChannel(ev.channel);
    }

    pc.onicecandidate = ev => {
      if (!ev.candidate) return;
      void this.postSignal(code, remotePeerId, 'ice', '', ev.candidate.candidate, ev.candidate.sdpMid ?? '', ev.candidate.sdpMLineIndex ?? -1);
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.remoteRiders.delete(remotePeerId);
        this.emit();
      } else if (pc.connectionState === 'connected') {
        this.emit();
      }
    };

    if (initiator) {
      entry.makingOffer = true;
      void pc.createOffer()
        .then(offer => pc.setLocalDescription(offer))
        .then(() => {
          const sdp = pc.localDescription?.sdp ?? '';
          if (sdp) {
            return this.postSignal(code, remotePeerId, 'offer', sdp, '', '', -1);
          }
          return undefined;
        })
        .catch(() => {})
        .finally(() => {
          entry.makingOffer = false;
        });
    }

    return entry;
  }

  private async handleIncomingSignal(code: string, data: Record<string, unknown>) {
    if (!this.room || this.room.code !== code) return;
    const fromPeerId = typeof data.fromPeerId === 'string' ? data.fromPeerId : '';
    if (!fromPeerId || fromPeerId === this.myPeerId) return;

    const kind = data.kind;
    let entry = this.peers.get(fromPeerId);
    if (!entry) {
      entry = this.createPeerConnection(code, fromPeerId, false);
    }
    const { pc } = entry;

    if (kind === 'offer' && typeof data.sdp === 'string' && data.sdp) {
      const polite = this.myPeerId > fromPeerId;
      if (entry.makingOffer || pc.signalingState !== 'stable') {
        if (!polite) return;
        await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
      }
      await pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
      await this.flushIceQueue(entry);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      const answerSdp = pc.localDescription?.sdp ?? '';
      if (answerSdp) {
        await this.postSignal(code, fromPeerId, 'answer', answerSdp, '', '', -1);
      }
    } else if (kind === 'answer' && typeof data.sdp === 'string' && data.sdp) {
      if (pc.signalingState === 'have-local-offer') {
        await pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
        await this.flushIceQueue(entry);
      }
    } else if (kind === 'ice' && typeof data.candidate === 'string' && data.candidate) {
      const cand: RTCIceCandidateInit = {
        candidate: data.candidate,
        sdpMid: typeof data.sdpMid === 'string' && data.sdpMid ? data.sdpMid : null,
        sdpMLineIndex: typeof data.sdpMLineIndex === 'number' && data.sdpMLineIndex >= 0 ? data.sdpMLineIndex : null,
      };
      if (pc.remoteDescription) {
        await pc.addIceCandidate(cand).catch(() => {});
      } else {
        entry.iceQueue.push(cand);
      }
    }
  }

  private async flushIceQueue(entry: PeerConnectionEntry) {
    while (entry.iceQueue.length > 0) {
      const cand = entry.iceQueue.shift()!;
      await entry.pc.addIceCandidate(cand).catch(() => {});
    }
  }

  private async postSignal(
    code: string,
    toPeerId: string,
    kind: 'offer' | 'answer' | 'ice',
    sdp: string,
    candidate: string,
    sdpMid: string,
    sdpMLineIndex: number,
  ) {
    if (sdp.length > 6000 || candidate.length > 1024) return;
    const signalId = generateId('sig', 12);
    try {
      await setDoc(doc(db, 'lobbies', code, 'signals', signalId), {
        fromPeerId: this.myPeerId,
        toPeerId,
        kind,
        sdp: sdp.slice(0, 6000),
        candidate: candidate.slice(0, 1024),
        sdpMid: sdpMid.slice(0, 32),
        sdpMLineIndex: Math.max(-1, Math.min(16, Math.round(sdpMLineIndex))),
        createdAt: serverTimestamp(),
      });
    } catch {
      // Ignore signaling errors if room closed concurrently
    }
  }

  private broadcastP2pEvent(payload: unknown) {
    const data = JSON.stringify(payload);
    for (const entry of this.peers.values()) {
      if (entry.eventsCh?.readyState === 'open') {
        try { entry.eventsCh.send(data); } catch {}
      }
    }
  }

  private handleP2pDataMessage(raw: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.type === 'rider:state') {
      this.ingestRemoteState(msg);
      return;
    }
    if (msg.type === 'lobby:start') {
      this.raceFinishes = [];
      this.p2pHostStartedSeen = true;
      this.p2pLastStartMs = Date.now();
      this.onStartCb?.({
        trailheadId: typeof msg.trailheadId === 'string' ? msg.trailheadId : 'summit',
        mode: msg.mode === 'RACE' ? 'RACE' : 'FREERIDE',
        weather: sanitizeWeather(msg.weather),
        countdownMs: typeof msg.countdownMs === 'number' ? msg.countdownMs : 1200,
      });
      this.emit();
      return;
    }
    if (msg.type === 'lobby:chat' && typeof msg.peerId === 'string' && typeof msg.text === 'string') {
      this.pushChatMessage({
        peerId: msg.peerId,
        name: typeof msg.name === 'string' ? msg.name : 'RIDER',
        text: msg.text,
        ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
      });
      return;
    }
    if (msg.type === 'lobby:finish' && typeof msg.peerId === 'string' && typeof msg.finishSec === 'number') {
      this.recordRaceFinish({
        peerId: msg.peerId,
        name: typeof msg.name === 'string' ? msg.name : 'RIDER',
        finishSec: msg.finishSec,
      });
    }
  }
}
