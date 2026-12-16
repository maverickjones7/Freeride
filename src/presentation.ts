import * as THREE from 'three';
import { TrailEffects } from './trail-effects';
import type { MaterialFactory, RiderState, World } from './types';

export type CameraMode = 'title' | 'fpv' | 'chase' | 'wide';

export interface PhotoCameraState {
  yaw: number;
  pitch: number;
  distance: number;
  fov: number;
  rollDeg: number;
}

/** Cinematography owns the 1st-person suspension helmet rig, chase cam, photo orbit, replay cam, and particle pools. */
export class Presentation {
  private camera: THREE.PerspectiveCamera;
  private world: World;
  private shaftMat: THREE.ShaderMaterial;
  private shaftGroup: THREE.Group;
  private eye = new THREE.Vector3();
  private aim = new THREE.Vector3();
  private desired = new THREE.Vector3();
  private target = new THREE.Vector3();
  private up = new THREE.Vector3(0, 1, 0);
  private fwd = new THREE.Vector3();
  private right = new THREE.Vector3();
  private chaseAhead = new THREE.Vector3();
  private localEye = new THREE.Vector3();
  private localLook = new THREE.Vector3();
  private localUp = new THREE.Vector3();
  private rollQuat = new THREE.Quaternion();
  private riderEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private riderQuat = new THREE.Quaternion();
  private ready = false;
  private lastMode: CameraMode = 'title';
  private shake = 0;
  private eyeSuspension = .12;
  private eyeSuspVel = 0;
  private smoothPitch = 0;
  private smoothRoll = 0;
  private trail: TrailEffects;
  lookYaw = 0;
  lookPitch = 0;
  isLooking = false;

  constructor(scene: THREE.Scene, camera: THREE.PerspectiveCamera, world: World, materialFactory: MaterialFactory) {
    this.camera = camera;
    this.world = world;
    this.trail = new TrailEffects(scene);
    void materialFactory;

    // Graphic sunbeams across the alpine ridges
    this.shaftGroup = new THREE.Group();
    this.shaftGroup.name = 'Graphic sun shafts';
    this.shaftMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, transparent: true, depthWrite: false, side: THREE.DoubleSide,
      uniforms: { uColor: { value: new THREE.Color(0xffe2a3) }, uAlpha: { value: 0.055 } },
      vertexShader: /* glsl */`void main(){gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}`,
      fragmentShader: /* glsl */`precision highp float;
        uniform vec3 uColor;
        uniform float uAlpha;
        layout(location=0) out vec4 outColor;
        layout(location=1) out vec4 outNormalDepth;
        void main(){
          outColor=vec4(uColor,uAlpha);
          outNormalDepth=vec4(0.0);
        }`,
    });
    for (let i = 0; i < 16; i++) {
      const sm = world.sample(world.length * (.18 + (i % 13) * .05), i > 12 ? (i % 2 ? 220 : -190) : (i % 2 ? 32 : -28));
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 35, 82, -30, 47, 82, -30, 0, 0, 0, 47, 82, -30, 9, 0, 0], 3));
      const mesh = new THREE.Mesh(geometry, this.shaftMat);
      mesh.position.copy(sm.position);
      mesh.position.y = world.height(mesh.position.x, mesh.position.z);
      this.shaftGroup.add(mesh);
    }
    scene.add(this.shaftGroup);
  }

  setAtmosphere(colorHex: number, alpha: number) {
    (this.shaftMat.uniforms.uColor.value as THREE.Color).setHex(colorHex);
    this.shaftMat.uniforms.uAlpha.value = alpha;
    this.shaftGroup.visible = alpha > 0.002;
  }

  reset() {
    this.ready = false;
    this.shake = 0;
    this.eyeSuspension = .12;
    this.eyeSuspVel = 0;
    this.lookYaw = 0;
    this.lookPitch = 0;
    this.trail.reset();
  }

  impact(force: number) {
    this.shake = Math.min(.75, this.shake + force * .023);
    this.eyeSuspVel += Math.min(8, force * .38);
    this.trail.impact(force);
  }

  updatePhoto(player: RiderState, photo: PhotoCameraState) {
    const pos = player.position;
    this.aim.set(pos.x, pos.y + 1.05, pos.z);
    const horiz = Math.cos(photo.pitch) * photo.distance;
    const vert = Math.sin(photo.pitch) * photo.distance;
    const orbitYaw = player.yaw + photo.yaw;
    this.eye.set(
      this.aim.x + Math.sin(orbitYaw) * horiz,
      this.aim.y + vert,
      this.aim.z + Math.cos(orbitYaw) * horiz,
    );
    this.eye.y = Math.max(this.eye.y, this.world.height(this.eye.x, this.eye.z) + 0.45);
    this.camera.position.copy(this.eye);

    this.fwd.copy(this.aim).sub(this.eye).normalize();
    this.rollQuat.setFromAxisAngle(this.fwd, THREE.MathUtils.degToRad(photo.rollDeg));
    this.localUp.set(0, 1, 0).applyQuaternion(this.rollQuat);
    this.camera.up.copy(this.localUp);
    this.camera.lookAt(this.aim);

    if (Math.abs(this.camera.fov - photo.fov) > 0.05) {
      this.camera.fov = photo.fov;
      this.camera.updateProjectionMatrix();
    }
  }

  updateReplay(player: RiderState, dt: number, time: number, progress: number, wetness: number, enhanced: boolean) {
    const pos = player.position;
    const sweepAngle = player.yaw - 0.65 + progress * 1.45;
    const dist = 4.6 + Math.sin(progress * Math.PI) * 1.4;
    this.aim.set(pos.x, pos.y + 1.15, pos.z);
    this.desired.set(
      pos.x + Math.sin(sweepAngle) * dist,
      pos.y + 1.75 + (player.airborne ? 0.55 : 0.15),
      pos.z + Math.cos(sweepAngle) * dist,
    );
    this.desired.y = Math.max(this.desired.y, this.world.height(this.desired.x, this.desired.z) + 0.85);

    this.camera.position.copy(this.desired);
    this.camera.up.copy(this.up);
    this.camera.lookAt(this.aim);
    this.camera.fov = THREE.MathUtils.lerp(this.camera.fov, 48, dt > 0 ? 1 - Math.exp(-dt * 6) : 1);
    this.camera.updateProjectionMatrix();
    this.trail.update(player, this.camera, dt, false, wetness, enhanced);
    void time;
  }

  update(player: RiderState, dt: number, time: number, mode: CameraMode, boost: boolean, brake = false, wetness = 0, enhanced = true, cockpitZShift = 0) {
    const pos = player.position;
    this.fwd.set(-Math.sin(player.yaw), 0, -Math.cos(player.yaw));
    this.right.set(Math.cos(player.yaw), 0, -Math.sin(player.yaw));
    const speedNorm = THREE.MathUtils.clamp(Math.abs(player.speed) / 30, 0, 1);

    // Smooth human neck/spine suspension isolation (lags behind bike fork/shock compression)
    const suspTarget = player.compression;
    this.eyeSuspVel += ((suspTarget - this.eyeSuspension) * 62 - this.eyeSuspVel * 13) * dt;
    this.eyeSuspension = THREE.MathUtils.clamp(this.eyeSuspension + this.eyeSuspVel * dt, 0, 1);

    if (!this.isLooking && dt > 0) {
      this.lookYaw = THREE.MathUtils.damp(this.lookYaw, 0, 7.5, dt);
      this.lookPitch = THREE.MathUtils.damp(this.lookPitch, 0, 7.5, dt);
    }

    this.shake *= Math.exp(-dt * 8.0);

    if (mode === 'fpv') {
      const effort = Math.min(1, Math.abs(player.speed) / 22);
      const roadBuzz = !player.airborne && Math.abs(player.speed) > 4 && enhanced
        ? Math.sin(time * 38) * (player.surface === 'rock' || player.surface === 'scree' ? .012 : .004) * speedNorm
        : 0;

      const tau = Math.PI * 2;
      const flipping = player.airborne && Math.abs(player.pitch) > .65;
      const targetPitch = flipping ? player.pitch : player.pitch * .72;
      this.smoothPitch += Math.round((targetPitch - this.smoothPitch) / tau) * tau;
      this.smoothPitch = THREE.MathUtils.damp(this.smoothPitch, targetPitch, flipping ? 18 : 10, dt);
      this.smoothRoll = THREE.MathUtils.damp(this.smoothRoll, player.roll * .52, 10, dt);

      this.riderEuler.set(this.smoothPitch, player.yaw, this.smoothRoll, 'YXZ');
      this.riderQuat.setFromEuler(this.riderEuler);

      const eyeX = -player.lean * .09;
      const eyeY = 1.66 - cockpitZShift * .65 - this.eyeSuspension * .26 - effort * .06 + roadBuzz;
      const eyeZ = -.17 + cockpitZShift * 1.65 - effort * .04;

      this.localEye.set(eyeX, eyeY, eyeZ).applyQuaternion(this.riderQuat);
      this.eye.copy(pos).add(this.localEye);
      this.eye.y += .03;

      if (this.shake > .003 && enhanced) {
        this.eye.y -= Math.sin(time * 75) * this.shake * .14;
        this.eye.addScaledVector(this.right, Math.sin(time * 63) * this.shake * .10);
      }

      this.eye.y = Math.max(this.eye.y, this.world.height(this.eye.x, this.eye.z) + .45);

      const gazeYaw = -player.steerAngle * .32 + this.lookYaw;
      const gazePitch = -.33 + this.lookPitch + (player.airborne ? .09 : 0);
      const lookDist = 14;
      this.localLook.set(
        Math.sin(gazeYaw) * lookDist,
        Math.sin(gazePitch) * lookDist,
        -Math.cos(gazeYaw) * Math.cos(gazePitch) * lookDist,
      ).applyQuaternion(this.riderQuat);

      this.aim.copy(this.eye).add(this.localLook);
      this.localUp.set(0, 1, 0).applyQuaternion(this.riderQuat);

      this.camera.position.copy(this.eye);
      this.camera.up.copy(this.localUp);
      this.camera.lookAt(this.aim);

      const fov = 82 + speedNorm * 7 + (boost ? 4.5 : 0);
      this.camera.fov = THREE.MathUtils.lerp(this.camera.fov, fov, 1 - Math.exp(-dt * 5));
      this.camera.updateProjectionMatrix();
      this.ready = true;
      this.lastMode = mode;
      this.trail.update(player, this.camera, dt, brake, wetness, enhanced);
      return;
    }

    // Third-person camera modes (Title orbit, Chase, Wide)
    const aheadX = pos.x + this.fwd.x * (12 + Math.abs(player.speed) * .35);
    const aheadZ = pos.z + this.fwd.z * (12 + Math.abs(player.speed) * .35);
    const aheadY = this.world.height(aheadX, aheadZ);
    const air = player.airborne ? Math.min(player.airTime, 1) : 0;

    this.target.copy(pos).addScaledVector(this.fwd, 3.4 + Math.abs(player.speed) * .08);
    this.target.y += 1.45;

    if (mode === 'title') {
      this.desired.copy(pos).addScaledVector(this.fwd, -11.5).addScaledVector(this.right, -6.5);
      this.desired.y += 5.8;
      this.target.copy(pos).addScaledVector(this.fwd, 28).addScaledVector(this.right, -7.5);
      this.target.y -= 1.0;
    } else if (mode === 'wide') {
      this.desired.copy(pos).addScaledVector(this.fwd, -22).addScaledVector(this.right, -20);
      this.desired.y += 19;
      this.target.set(aheadX, aheadY + 1.2, aheadZ);
    } else {
      this.desired.copy(pos).addScaledVector(this.fwd, -5.8 - speedNorm * .7).addScaledVector(this.right, -player.lean * .55);
      this.desired.y += 2.95 + speedNorm * .35;
      if (air > .45) {
        this.desired.addScaledVector(this.right, Math.sin(air * .8) * 2.2);
        this.desired.y += air * .45;
      }
      this.chaseAhead.set(aheadX, aheadY + 1.2, aheadZ);
      this.target.lerp(this.chaseAhead, .14);
    }

    this.desired.y = Math.max(this.desired.y, this.world.height(this.desired.x, this.desired.z) + 1.9);
    if (!this.ready || mode !== this.lastMode) {
      this.eye.copy(this.desired);
      this.aim.copy(this.target);
      this.ready = true;
    }
    const blend = 1 - Math.exp(-dt * (mode === 'title' ? 2.5 : 6.2));
    this.eye.lerp(this.desired, blend);
    this.aim.lerp(this.target, 1 - Math.exp(-dt * 8.5));
    this.camera.position.copy(this.eye);

    const roughness = mode === 'chase' && !player.airborne && Math.abs(player.speed) > 8 && enhanced
      ? (player.surface === 'rock' || player.surface === 'scree' ? .04 : .012) * speedNorm
      : 0;
    if (roughness > 0) {
      this.camera.position.y += (Math.sin(time * 43) + Math.sin(time * 67) * .35) * roughness;
      this.camera.position.x += Math.sin(time * 31) * roughness * .55;
    }
    if (this.shake > .003 && enhanced) {
      this.camera.position.x += Math.sin(time * 77) * this.shake;
      this.camera.position.y += Math.sin(time * 91) * this.shake * .6;
    }
    this.camera.up.copy(this.up);
    this.camera.lookAt(this.aim);

    const fov = mode === 'title' ? 56 : mode === 'wide' ? 56 : 60 + speedNorm * 8 + (boost ? 4 : 0);
    this.camera.fov = THREE.MathUtils.lerp(this.camera.fov, fov, 1 - Math.exp(-dt * 4));
    this.camera.updateProjectionMatrix();
    this.lastMode = mode;
    this.trail.update(player, this.camera, dt, brake, wetness, enhanced);
  }
}
