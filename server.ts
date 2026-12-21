import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { WebSocket, WebSocketServer } from 'ws';

type LobbyMode = 'FREERIDE' | 'RACE';
type WeatherMode = 'DAWN' | 'GOLDEN' | 'RAIN' | 'FOG' | 'NIGHT';

interface LobbyMember {
  peerId: string;
  name: string;
  colorway: string;
  bike: string;
  ready: boolean;
  isHost: boolean;
  joinedAt: number;
}

interface ServerLobby {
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
  createdAt: number;
  members: Map<string, LobbyMember>;
}

interface ClientSession {
  ws: WebSocket;
  peerId: string;
  name: string;
  colorway: string;
  bike: string;
  lobbyCode: string | null;
  alive: boolean;
}

const PORT = Number(process.env.PORT) || 3000;
const VALID_WEATHERS = new Set<WeatherMode>(['DAWN', 'GOLDEN', 'RAIN', 'FOG', 'NIGHT']);
const VALID_COLORWAYS = new Set(['SUNBREAK', 'GLACIER', 'SUMMIT', 'CARBON', 'CRIMSON']);

function sanitizeText(raw: unknown, fallback: string, maxLen: number): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[^A-Za-z0-9 _\-.!?:]/g, '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
  return cleaned || fallback;
}

function sanitizeCode(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

function generateCode(existing: Map<string, ServerLobby>): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 40; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    if (!existing.has(code)) return code;
  }
  return `K${Date.now().toString(36).toUpperCase().slice(-5)}`;
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '64kb' }));

  const lobbies = new Map<string, ServerLobby>();
  const clients = new Map<WebSocket, ClientSession>();

  function publicLobbySummary(lobby: ServerLobby) {
    const host = lobby.members.get(lobby.hostPeerId);
    return {
      code: lobby.code,
      name: lobby.name,
      hostName: host?.name ?? 'HOST',
      mode: lobby.mode,
      trailheadId: lobby.trailheadId,
      weather: lobby.weather,
      playerCount: lobby.members.size,
      maxPlayers: lobby.maxPlayers,
      started: lobby.started,
      isPublic: lobby.isPublic,
    };
  }

  function fullLobbyPayload(lobby: ServerLobby) {
    return {
      code: lobby.code,
      name: lobby.name,
      isPublic: lobby.isPublic,
      mode: lobby.mode,
      trailheadId: lobby.trailheadId,
      weather: lobby.weather,
      maxPlayers: lobby.maxPlayers,
      hostPeerId: lobby.hostPeerId,
      started: lobby.started,
      countdownEndsAt: lobby.countdownEndsAt,
      members: Array.from(lobby.members.values()).sort((a, b) => a.joinedAt - b.joinedAt),
    };
  }

  function listPublicLobbies() {
    return Array.from(lobbies.values())
      .filter(l => l.isPublic && l.members.size > 0)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 24)
      .map(publicLobbySummary);
  }

  function sendJson(ws: WebSocket, payload: unknown) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function broadcastToLobby(code: string, payload: unknown, excludeWs?: WebSocket) {
    const data = JSON.stringify(payload);
    for (const [sock, client] of clients) {
      if (client.lobbyCode === code && sock !== excludeWs && sock.readyState === WebSocket.OPEN) {
        sock.send(data);
      }
    }
  }

  function broadcastLobbyList() {
    const data = JSON.stringify({ type: 'lobby:list', lobbies: listPublicLobbies() });
    for (const [sock, client] of clients) {
      if (!client.lobbyCode && sock.readyState === WebSocket.OPEN) {
        sock.send(data);
      }
    }
  }

  function removeClientFromLobby(client: ClientSession) {
    const code = client.lobbyCode;
    if (!code) return;
    client.lobbyCode = null;
    const lobby = lobbies.get(code);
    if (!lobby) return;
    lobby.members.delete(client.peerId);
    if (lobby.members.size === 0) {
      lobbies.delete(code);
      broadcastLobbyList();
      return;
    }
    if (lobby.hostPeerId === client.peerId) {
      const nextHost = Array.from(lobby.members.values()).sort((a, b) => a.joinedAt - b.joinedAt)[0];
      if (nextHost) {
        lobby.hostPeerId = nextHost.peerId;
        nextHost.isHost = true;
      }
    }
    broadcastToLobby(code, { type: 'lobby:update', lobby: fullLobbyPayload(lobby) });
    broadcastToLobby(code, { type: 'rider:leave', peerId: client.peerId });
    broadcastLobbyList();
  }

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, rooms: lobbies.size, riders: clients.size });
  });

  app.get('/api/lobbies', (_req, res) => {
    res.json({ lobbies: listPublicLobbies() });
  });

  const isProd = process.env.NODE_ENV === 'production' || process.env.npm_lifecycle_event === 'start';
  const distDir = path.resolve(import.meta.dirname, 'dist');

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      plugins: [{
        name: 'disable-unused-hmr-client-ws',
        enforce: 'post',
        transform(code, id) {
          if (id.includes('/vite/dist/client/client.mjs') || id.endsWith('/@vite/client')) {
            return {
              code: code.replace(
                'transport.connect(createHMRHandler(handleMessage));',
                '/* HMR WebSocket disabled */',
              ),
              map: null,
            };
          }
          return null;
        },
      }],
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

  wss.on('connection', ws => {
    const peerId = `p_${Math.random().toString(36).slice(2, 10)}`;
    const client: ClientSession = {
      ws,
      peerId,
      name: 'RIDER',
      colorway: 'SUNBREAK',
      bike: 'YT TUES DH',
      lobbyCode: null,
      alive: true,
    };
    clients.set(ws, client);
    sendJson(ws, { type: 'hello', peerId, lobbies: listPublicLobbies() });

    ws.on('pong', () => {
      client.alive = true;
    });

    ws.on('message', raw => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.profile && typeof msg.profile === 'object') {
        const p = msg.profile as Record<string, unknown>;
        client.name = sanitizeText(p.name, client.name, 18).toUpperCase();
        if (typeof p.colorway === 'string' && VALID_COLORWAYS.has(p.colorway)) {
          client.colorway = p.colorway;
        }
        client.bike = sanitizeText(p.bike, client.bike, 26).toUpperCase();
        if (client.lobbyCode) {
          const lobby = lobbies.get(client.lobbyCode);
          const member = lobby?.members.get(client.peerId);
          if (lobby && member) {
            member.name = client.name;
            member.colorway = client.colorway;
            member.bike = client.bike;
            broadcastToLobby(lobby.code, { type: 'lobby:update', lobby: fullLobbyPayload(lobby) });
          }
        }
      }

      switch (msg.type) {
        case 'lobby:list': {
          sendJson(ws, { type: 'lobby:list', lobbies: listPublicLobbies() });
          break;
        }
        case 'lobby:create': {
          removeClientFromLobby(client);
          const code = generateCode(lobbies);
          const mode: LobbyMode = msg.mode === 'RACE' ? 'RACE' : 'FREERIDE';
          const weather: WeatherMode = typeof msg.weather === 'string' && VALID_WEATHERS.has(msg.weather as WeatherMode)
            ? (msg.weather as WeatherMode)
            : 'DAWN';
          const maxPlayers = Math.max(2, Math.min(12, Number(msg.maxPlayers) || 8));
          const isPublic = msg.isPublic !== false;
          const trailheadId = sanitizeText(msg.trailheadId, 'summit', 32).toLowerCase();
          const name = sanitizeText(msg.name, `${client.name} SESSION`, 28).toUpperCase();

          const lobby: ServerLobby = {
            code,
            name,
            isPublic,
            mode,
            trailheadId,
            weather,
            maxPlayers,
            hostPeerId: client.peerId,
            started: false,
            countdownEndsAt: 0,
            createdAt: Date.now(),
            members: new Map([[
              client.peerId,
              {
                peerId: client.peerId,
                name: client.name,
                colorway: client.colorway,
                bike: client.bike,
                ready: true,
                isHost: true,
                joinedAt: Date.now(),
              },
            ]]),
          };
          lobbies.set(code, lobby);
          client.lobbyCode = code;
          sendJson(ws, { type: 'lobby:joined', lobby: fullLobbyPayload(lobby) });
          broadcastLobbyList();
          break;
        }
        case 'lobby:join': {
          const code = sanitizeCode(msg.code);
          const lobby = lobbies.get(code);
          if (!lobby) {
            sendJson(ws, { type: 'lobby:error', message: `LOBBY ${code || 'CODE'} NOT FOUND` });
            return;
          }
          if (client.lobbyCode === code && lobby.members.has(client.peerId)) {
            sendJson(ws, { type: 'lobby:joined', lobby: fullLobbyPayload(lobby) });
            return;
          }
          if (lobby.members.size >= lobby.maxPlayers) {
            sendJson(ws, { type: 'lobby:error', message: `LOBBY ${code} IS FULL (${lobby.maxPlayers}/${lobby.maxPlayers})` });
            return;
          }
          removeClientFromLobby(client);
          lobby.members.set(client.peerId, {
            peerId: client.peerId,
            name: client.name,
            colorway: client.colorway,
            bike: client.bike,
            ready: false,
            isHost: false,
            joinedAt: Date.now(),
          });
          client.lobbyCode = code;
          const payload = fullLobbyPayload(lobby);
          sendJson(ws, { type: 'lobby:joined', lobby: payload });
          broadcastToLobby(code, { type: 'lobby:update', lobby: payload }, ws);
          broadcastLobbyList();
          break;
        }
        case 'lobby:leave': {
          removeClientFromLobby(client);
          sendJson(ws, { type: 'lobby:left', lobbies: listPublicLobbies() });
          break;
        }
        case 'lobby:ready': {
          if (!client.lobbyCode) return;
          const lobby = lobbies.get(client.lobbyCode);
          const member = lobby?.members.get(client.peerId);
          if (!lobby || !member) return;
          member.ready = typeof msg.ready === 'boolean' ? msg.ready : !member.ready;
          broadcastToLobby(lobby.code, { type: 'lobby:update', lobby: fullLobbyPayload(lobby) });
          break;
        }
        case 'lobby:config': {
          if (!client.lobbyCode) return;
          const lobby = lobbies.get(client.lobbyCode);
          if (!lobby || lobby.hostPeerId !== client.peerId) return;
          if (msg.mode === 'RACE' || msg.mode === 'FREERIDE') lobby.mode = msg.mode;
          if (typeof msg.trailheadId === 'string') lobby.trailheadId = sanitizeText(msg.trailheadId, lobby.trailheadId, 32).toLowerCase();
          if (typeof msg.weather === 'string' && VALID_WEATHERS.has(msg.weather as WeatherMode)) {
            lobby.weather = msg.weather as WeatherMode;
          }
          broadcastToLobby(lobby.code, { type: 'lobby:update', lobby: fullLobbyPayload(lobby) });
          broadcastLobbyList();
          break;
        }
        case 'lobby:start': {
          if (!client.lobbyCode) return;
          const lobby = lobbies.get(client.lobbyCode);
          if (!lobby || lobby.hostPeerId !== client.peerId) return;
          const countdownMs = lobby.mode === 'RACE' ? 3200 : 1200;
          lobby.started = true;
          lobby.countdownEndsAt = Date.now() + countdownMs;
          broadcastToLobby(lobby.code, {
            type: 'lobby:start',
            trailheadId: lobby.trailheadId,
            mode: lobby.mode,
            weather: lobby.weather,
            countdownMs,
            lobby: fullLobbyPayload(lobby),
          });
          broadcastLobbyList();
          break;
        }
        case 'lobby:chat': {
          if (!client.lobbyCode) return;
          const text = sanitizeText(msg.text, '', 80);
          if (!text) return;
          broadcastToLobby(client.lobbyCode, {
            type: 'lobby:chat',
            peerId: client.peerId,
            name: client.name,
            text,
            ts: Date.now(),
          });
          break;
        }
        case 'lobby:finish': {
          if (!client.lobbyCode) return;
          const finishSec = typeof msg.finishSec === 'number' && Number.isFinite(msg.finishSec)
            ? Math.max(0, Math.min(3600, msg.finishSec))
            : 0;
          broadcastToLobby(client.lobbyCode, {
            type: 'lobby:finish',
            peerId: client.peerId,
            name: client.name,
            finishSec,
          });
          break;
        }
        case 'rider:state': {
          if (!client.lobbyCode || typeof msg.state !== 'object' || !msg.state) return;
          const s = msg.state as Record<string, unknown>;
          const clampNum = (val: unknown, fallback = 0) =>
            typeof val === 'number' && Number.isFinite(val) ? val : fallback;
          broadcastToLobby(client.lobbyCode, {
            type: 'rider:state',
            peerId: client.peerId,
            name: client.name,
            colorway: client.colorway,
            bike: client.bike,
            state: {
              x: clampNum(s.x),
              y: clampNum(s.y),
              z: clampNum(s.z),
              yaw: clampNum(s.yaw),
              pitch: clampNum(s.pitch),
              roll: clampNum(s.roll),
              lean: clampNum(s.lean),
              whip: clampNum(s.whip),
              steerAngle: clampNum(s.steerAngle),
              speed: clampNum(s.speed),
              cadence: clampNum(s.cadence),
              compression: clampNum(s.compression),
              frontCompression: clampNum(s.frontCompression),
              rearCompression: clampNum(s.rearCompression),
              airborne: Boolean(s.airborne),
              crash: clampNum(s.crash),
              trick: typeof s.trick === 'string' ? s.trick.slice(0, 32) : '',
              region: typeof s.region === 'string' ? s.region.slice(0, 32) : '',
              score: Math.round(clampNum(s.score)),
            },
          }, ws);
          break;
        }
        default:
          break;
      }
    });

    ws.on('close', () => {
      removeClientFromLobby(client);
      clients.delete(ws);
    });
  });

  const heartbeat = setInterval(() => {
    for (const [ws, client] of clients) {
      if (!client.alive) {
        removeClientFromLobby(client);
        clients.delete(ws);
        ws.terminate();
        continue;
      }
      client.alive = false;
      ws.ping();
    }
  }, 25000);

  wss.on('close', () => clearInterval(heartbeat));

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Sunbreak server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
