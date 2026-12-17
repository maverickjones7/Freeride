import * as THREE from 'three';
import { COLORWAY_PRESETS, type ColorwayId } from './garage';
import type { RemoteRiderSnapshot } from './multiplayer';
import { createRiderState } from './physics';
import { createRider } from './rider';
import type { MaterialFactory, RiderState, RiderVisual, World } from './types';

function lerpAngle(a: number, b: number, t: number): number {
  let diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

interface RemotePeerEntry {
  peerId: string;
  visual: RiderVisual;
  state: RiderState;
  shadow: THREE.Mesh;
  badge: THREE.Sprite;
  badgeCanvas: HTMLCanvasElement;
  badgeTexture: THREE.CanvasTexture;
  colorway: ColorwayId;
  lastBadgeKey: string;
  target: RemoteRiderSnapshot;
}

export class RemoteRidersManager {
  private peers = new Map<string, RemotePeerEntry>();
  private readonly shadowGeo: THREE.BufferGeometry;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly world: World,
    private readonly materialFactory: MaterialFactory,
  ) {
    this.shadowGeo = new THREE.CircleGeometry(1, 16);
    this.shadowGeo.rotateX(-Math.PI / 2);
  }

  private drawBadge(
    canvas: HTMLCanvasElement,
    name: string,
    trick: string,
    accentCss: string,
  ) {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Upper name tag box
    ctx.fillStyle = 'rgba(16, 45, 40, 0.90)';
    ctx.strokeStyle = accentCss;
    ctx.lineWidth = 4;
    ctx.fillRect(16, 18, w - 32, 48);
    ctx.strokeRect(16, 18, w - 32, 48);

    ctx.fillStyle = '#fff3d4';
    ctx.font = '800 24px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(name.slice(0, 16), w / 2, 43);

    if (trick) {
      ctx.fillStyle = 'rgba(233, 120, 67, 0.96)';
      ctx.fillRect(42, 72, w - 84, 34);
      ctx.fillStyle = '#102d28';
      ctx.font = '900 18px "Barlow Condensed", Arial, sans-serif';
      ctx.fillText(trick.slice(0, 20).toUpperCase(), w / 2, 90);
    }
  }

  private spawnPeer(snap: RemoteRiderSnapshot): RemotePeerEntry {
    const preset = COLORWAY_PRESETS[snap.colorway] ?? COLORWAY_PRESETS.SUNBREAK;
    const visual = createRider(this.materialFactory, preset.frameHex);
    visual.setColorway(preset.frameHex, preset.jerseyHex, preset.accentHex);
    this.scene.add(visual.group);

    const state = createRiderState(900 + this.peers.size, snap.name, preset.frameHex);
    state.position.set(snap.x, snap.y, snap.z);
    state.yaw = snap.yaw;

    const shadow = new THREE.Mesh(this.shadowGeo, this.materialFactory(0x53654b, 'shadow'));
    this.scene.add(shadow);

    const badgeCanvas = document.createElement('canvas');
    badgeCanvas.width = 320;
    badgeCanvas.height = 118;
    const badgeTexture = new THREE.CanvasTexture(badgeCanvas);
    badgeTexture.colorSpace = THREE.SRGBColorSpace;
    const badgeMat = new THREE.SpriteMaterial({
      map: badgeTexture,
      transparent: true,
      depthTest: true,
      depthWrite: false,
    });
    const badge = new THREE.Sprite(badgeMat);
    badge.position.set(snap.x, snap.y + 2.35, snap.z);
    badge.scale.set(2.8, 1.04, 1);
    this.scene.add(badge);

    const badgeKey = `${snap.name}|${snap.colorway}|${snap.trick}`;
    this.drawBadge(badgeCanvas, snap.name, snap.airborne ? snap.trick : '', preset.swatchCss);
    badgeTexture.needsUpdate = true;

    const entry: RemotePeerEntry = {
      peerId: snap.peerId,
      visual,
      state,
      shadow,
      badge,
      badgeCanvas,
      badgeTexture,
      colorway: snap.colorway,
      lastBadgeKey: badgeKey,
      target: snap,
    };
    this.peers.set(snap.peerId, entry);
    return entry;
  }

  private removePeer(peerId: string) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    this.scene.remove(entry.visual.group);
    this.scene.remove(entry.shadow);
    this.scene.remove(entry.badge);
    entry.badgeTexture.dispose();
    (entry.badge.material as THREE.SpriteMaterial).dispose();
    this.peers.delete(peerId);
  }

  clear() {
    for (const peerId of Array.from(this.peers.keys())) {
      this.removePeer(peerId);
    }
  }

  sync(
    snapshots: Map<string, RemoteRiderSnapshot>,
    dt: number,
    simTime: number,
    localRiderPos: THREE.Vector3,
  ) {
    const now = performance.now();

    for (const peerId of Array.from(this.peers.keys())) {
      const snap = snapshots.get(peerId);
      if (!snap || now - snap.lastSeenMs > 7500) {
        this.removePeer(peerId);
      }
    }

    const posAlpha = 1 - Math.exp(-16 * Math.max(dt, 0.008));
    const rotAlpha = 1 - Math.exp(-18 * Math.max(dt, 0.008));

    for (const snap of snapshots.values()) {
      if (now - snap.lastSeenMs > 7500) continue;
      let entry = this.peers.get(snap.peerId);
      if (!entry) {
        entry = this.spawnPeer(snap);
      }
      entry.target = snap;

      if (entry.colorway !== snap.colorway) {
        entry.colorway = snap.colorway;
        const preset = COLORWAY_PRESETS[snap.colorway] ?? COLORWAY_PRESETS.SUNBREAK;
        entry.visual.setColorway(preset.frameHex, preset.jerseyHex, preset.accentHex);
      }

      const activeTrick = snap.airborne ? snap.trick : '';
      const badgeKey = `${snap.name}|${snap.colorway}|${activeTrick}`;
      if (badgeKey !== entry.lastBadgeKey) {
        entry.lastBadgeKey = badgeKey;
        const preset = COLORWAY_PRESETS[snap.colorway] ?? COLORWAY_PRESETS.SUNBREAK;
        this.drawBadge(entry.badgeCanvas, snap.name, activeTrick, preset.swatchCss);
        entry.badgeTexture.needsUpdate = true;
      }

      const st = entry.state;
      const distJump = Math.hypot(
        snap.x - st.position.x,
        snap.y - st.position.y,
        snap.z - st.position.z,
      );
      if (distJump > 32) {
        st.position.set(snap.x, snap.y, snap.z);
        st.yaw = snap.yaw;
      } else {
        st.position.x += (snap.x - st.position.x) * posAlpha;
        st.position.y += (snap.y - st.position.y) * posAlpha;
        st.position.z += (snap.z - st.position.z) * posAlpha;
        st.yaw = lerpAngle(st.yaw, snap.yaw, rotAlpha);
      }

      st.pitch = lerpAngle(st.pitch, snap.pitch, rotAlpha);
      st.roll = lerpAngle(st.roll, snap.roll, rotAlpha);
      st.lean += (snap.lean - st.lean) * rotAlpha;
      st.whip += (snap.whip - st.whip) * rotAlpha;
      st.steerAngle += (snap.steerAngle - st.steerAngle) * rotAlpha;
      st.speed = snap.speed;
      st.cadence = snap.cadence;
      st.compression += (snap.compression - st.compression) * posAlpha;
      st.frontCompression += (snap.frontCompression - st.frontCompression) * posAlpha;
      st.rearCompression += (snap.rearCompression - st.rearCompression) * posAlpha;
      st.airborne = snap.airborne;
      st.crash = snap.crash;
      st.trick = snap.trick;
      st.trickRotation = snap.airborne && snap.trick ? (st.trickRotation + dt * 5.2) % (Math.PI * 2) : 0;

      entry.visual.update(st, dt, simTime);

      const groundY = this.world.height(st.position.x, st.position.z);
      const agl = Math.max(0, st.position.y - groundY);
      entry.shadow.position.set(st.position.x, groundY + 0.125, st.position.z);
      entry.shadow.rotation.set(0, st.yaw, 0, 'YXZ');
      const shadowScale = agl > 8 ? 0 : Math.max(0.35, 1 - agl * 0.1);
      entry.shadow.scale.set(0.45 * shadowScale, 1, 1.05 * shadowScale);

      entry.badge.position.set(st.position.x, st.position.y + 2.35, st.position.z);
      const distToLocal = st.position.distanceTo(localRiderPos);
      entry.badge.visible = distToLocal < 180;
      const badgeScale = THREE.MathUtils.clamp(distToLocal * 0.085, 2.2, 5.2);
      entry.badge.scale.set(badgeScale, badgeScale * 0.37, 1);
    }
  }
}
