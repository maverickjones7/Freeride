import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { addOutline } from './npr';
import type { CustomBikeRig } from './bike-importer';
import type { MaterialFactory, RiderState, RiderVisual } from './types';

const X = new THREE.Vector3(1, 0, 0);
const Y = new THREE.Vector3(0, 1, 0);
const sphere = new THREE.SphereGeometry(1, 16, 12);
const boneGeo = new THREE.CylinderGeometry(1, 1, 1, 10);
function anatomyProfile(points: number[][]) {
  return new THREE.LatheGeometry(points.map(([r, y]) => new THREE.Vector2(r, y)), 12);
}
const armGeo = anatomyProfile([[.50, -.5], [.76, -.43], [.91, -.19], [1, .19], [.90, .40], [.53, .5]]);
const forearmGeo = anatomyProfile([[.62, -.5], [.66, -.32], [.96, .12], [1, .32], [.72, .5]]);
const legGeo = anatomyProfile([[.60, -.5], [.76, -.38], [.98, .04], [1, .28], [.71, .5]]);
const torsoGeo = anatomyProfile([[.74, -.5], [.80, -.32], [.94, .02], [1.12, .29], [.98, .47], [.64, .5]]);
const box = new THREE.BoxGeometry(1, 1, 1);
const v = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);

function tube(a: THREE.Vector3, b: THREE.Vector3, r: number, r2 = r, segments = 7) {
  const d = b.clone().sub(a);
  const g = new THREE.CylinderGeometry(r2, r, d.length(), segments);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(Y, d.normalize()));
  g.translate(...a.clone().add(b).multiplyScalar(.5).toArray());
  return g;
}
function transformed(g: THREE.BufferGeometry, p: THREE.Vector3, s: THREE.Vector3, q = new THREE.Quaternion()) {
  return g.clone().applyMatrix4(new THREE.Matrix4().compose(p, q, s));
}
function batch(parent: THREE.Object3D, geometries: THREE.BufferGeometry[], material: THREE.Material, outline = false) {
  const merged = mergeGeometries(geometries, false)!;
  const m = new THREE.Mesh(merged, material);
  parent.add(m);
  if (outline) addOutline(m, .95);
  return m;
}
function ball(parent: THREE.Object3D, mat: THREE.Material, p: THREE.Vector3, s: THREE.Vector3, ink = false) {
  const m = new THREE.Mesh(sphere, mat);
  m.position.copy(p); m.scale.copy(s);
  parent.add(m);
  if (ink) addOutline(m, 1.1);
  return m;
}
function block(parent: THREE.Object3D, mat: THREE.Material, p: THREE.Vector3, s: THREE.Vector3): THREE.Mesh {
  const m = new THREE.Mesh(box, mat);
  m.position.copy(p); m.scale.copy(s);
  parent.add(m);
  return m;
}
function bone(parent: THREE.Object3D, mat: THREE.Material, r: number): THREE.Mesh {
  const mesh = new THREE.Mesh(boneGeo, mat);
  mesh.userData.radius = r;
  parent.add(mesh);
  return mesh;
}
const bd = v(), ikAxis = v(), ikBend = v();
function placeBone(mesh: THREE.Mesh, a: THREE.Vector3, b: THREE.Vector3, r = mesh.userData.radius as number) {
  bd.copy(b).sub(a);
  mesh.position.copy(a).add(b).multiplyScalar(.5);
  const length = bd.length();
  mesh.quaternion.setFromUnitVectors(Y, bd.normalize());
  mesh.scale.set(r, length, r);
}
function solveJoint(root: THREE.Vector3, target: THREE.Vector3, pole: THREE.Vector3, a: number, b: number, out: THREE.Vector3) {
  const axis = ikAxis.copy(target).sub(root), distance = axis.length();
  axis.multiplyScalar(1 / Math.max(distance, .00001));
  const d = THREE.MathUtils.clamp(distance, .001, a + b - .0001);
  const along = (a * a - b * b + d * d) / (2 * d), height = Math.sqrt(Math.max(0, a * a - along * along));
  const bend = ikBend.copy(pole).sub(root);
  bend.addScaledVector(axis, -bend.dot(axis)).normalize();
  out.copy(root).addScaledVector(axis, along).addScaledVector(bend, height);
}

export function createRider(materialFactory: MaterialFactory, color: number): RiderVisual {
  const group = new THREE.Group();
  group.name = 'Athlete and MTB';
  const bike = new THREE.Group();
  group.add(bike);
  const proceduralBike = new THREE.Group();
  bike.add(proceduralBike);
  const customBikeMount = new THREE.Group();
  bike.add(customBikeMount);

  const frameMat = materialFactory(color, 'metal');
  const dark = materialFactory(0x172f37, 'rubber');
  const carbon = materialFactory(0x1e353d, 'metal');
  const silver = materialFactory(0xc4cdba, 'metal');
  const stanchionMat = materialFactory(0xe4a84c, 'metal');
  const kit = materialFactory(color, 'cloth');
  const cream = materialFactory(0xf4ebc9, 'cloth');
  const pants = materialFactory(0x233a47, 'cloth');
  const skin = materialFactory(0xc38f65, 'skin');
  const visorMat = materialFactory(0x12343e, 'metal');
  const accent = materialFactory(0xfbb64b, 'helmet');

  // Modern Long-Low-Slack Enduro/DH Geometry (63° head angle, low BB, mullet 29"/27.5" stance)
  const HEAD_TILT = 0.47; // ~27° from vertical -> 63° head tube angle
  const crankCenter = v(0, .38, .08);
  const bbShellTop = v(0, .46, .04);
  const seatCluster = v(0, .79, .24);
  const seatTop = v(0, .91, .28);
  const headTop = v(0, .93, -.45);
  const headBottom = v(0, .77, -.53);
  const rearAxle = v(0, .355, .70);

  // Main chassis frame (pivots/heaves with suspension)
  const frame = new THREE.Group();
  proceduralBike.add(frame);
  const frameParts: THREE.BufferGeometry[] = [
    // Slack head tube
    tube(headTop, headBottom, .044, .046, 10),
    // Low-slung sloping hydroformed top tube + gusset
    tube(headTop.clone().add(v(0, -.035, .02)), seatCluster, .034, .031, 8),
    tube(seatCluster.clone().add(v(0, -.04, -.04)), seatCluster.clone().add(v(0, .09, .02)), .026, .026, 7),
    // Modern kinked hydroformed downtube (headBottom -> mid-belly -> BB)
    tube(headBottom.clone().add(v(0, .02, .01)), bbShellTop.clone().add(v(0, .14, -.24)), .046, .052, 8),
    tube(bbShellTop.clone().add(v(0, .14, -.24)), crankCenter, .052, .048, 8),
    // Steep 77° seat tube
    tube(crankCenter, seatCluster.clone().add(v(0, .05, .015)), .033, .031, 8),
    // Bottom bracket shell
    tube(v(-.085, crankCenter.y, crankCenter.z), v(.085, crankCenter.y, crankCenter.z), .054, .054, 10),
  ];
  batch(frame, frameParts, frameMat, true);

  // Carbon downtube armor guard & bashplate
  const guardParts: THREE.BufferGeometry[] = [
    tube(bbShellTop.clone().add(v(0, .11, -.25)), crankCenter.clone().add(v(0, -.025, -.02)), .053, .051, 6),
  ];
  batch(frame, guardParts, carbon);

  // Dropper seatpost (anodized gold upper stanchion + black lower collar) & modern sculpted MTB saddle
  batch(frame, [
    tube(seatCluster, seatTop, .026, .026, 8),
    tube(seatTop, v(0, 1.03, .31), .019, .019, 8),
  ], stanchionMat);
  const saddleGroup = new THREE.Group();
  saddleGroup.position.set(0, 1.035, .315);
  saddleGroup.rotation.x = -.16;
  frame.add(saddleGroup);
  batch(saddleGroup, [
    transformed(box, v(0, 0, -.07), v(.065, .038, .14)),
    transformed(box, v(0, .005, .045), v(.145, .040, .12)),
    transformed(box, v(0, -.018, .01), v(.04, .018, .15)),
  ], dark);

  // Single-ring narrow-wide chainring, chainstay guide & chain
  const sprocket = new THREE.Mesh(new THREE.TorusGeometry(.088, .013, 5, 18), carbon);
  sprocket.rotation.y = Math.PI / 2;
  sprocket.position.set(.095, crankCenter.y, crankCenter.z);
  frame.add(sprocket);
  const chainParts: THREE.BufferGeometry[] = [];
  for (const y of [-1, 1]) {
    chainParts.push(tube(
      v(.10, crankCenter.y + y * .078, crankCenter.z),
      v(.10, rearAxle.y + y * .045, rearAxle.z),
      .008, .008, 4
    ));
  }
  batch(frame, chainParts, dark);

  // 4-Bar Rocker Link & Piggyback Coil Rear Shock
  const shockUpperMount = v(0, .63, -.08);
  const shockLowerMount = v(0, .50, .03);
  const rockerPivot = v(0, .75, .21);
  const rockerLink = new THREE.Group();
  rockerLink.position.copy(rockerPivot);
  frame.add(rockerLink);
  batch(rockerLink, [-1, 1].flatMap(side => [
    tube(v(side * .042, 0, 0), v(side * .042, shockUpperMount.y + .06 - rockerPivot.y, shockUpperMount.z + .14 - rockerPivot.z), .016, .014, 6),
    tube(v(side * .042, 0, 0), v(side * .048, .73 - rockerPivot.y, .31 - rockerPivot.z), .016, .014, 6),
  ]), carbon);

  const shock = bone(frame, carbon, .024);
  placeBone(shock, shockLowerMount, shockUpperMount);
  const piggyback = new THREE.Mesh(new THREE.CylinderGeometry(.017, .017, .11, 8), silver);
  piggyback.position.set(.032, .57, -.04);
  piggyback.rotation.x = .78;
  frame.add(piggyback);

  const coilPts: THREE.Vector3[] = [];
  for (let i = 0; i < 56; i++) {
    const t = i / 55;
    coilPts.push(v(Math.cos(t * Math.PI * 10) * .036, (t - .5) * .17, Math.sin(t * Math.PI * 10) * .036));
  }
  const coilSpring = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(coilPts), 44, .008, 4, false), accent);
  coilSpring.position.copy(shockLowerMount).lerp(shockUpperMount, .5);
  coilSpring.quaternion.setFromUnitVectors(Y, shockUpperMount.clone().sub(shockLowerMount).normalize());
  frame.add(coilSpring);

  // Sculpted Modern Rear Swingarm pivoted cleanly at the main frame pivot behind the BB
  const rearMainPivot = crankCenter.clone().add(v(0, .035, .02));
  const rearSwingarmArm = Math.max(.35, rearAxle.z - rearMainPivot.z);
  const rearTriangle = new THREE.Group();
  rearTriangle.position.copy(rearMainPivot);
  proceduralBike.add(rearTriangle);
  const rearParts: THREE.BufferGeometry[] = [];
  for (const side of [-1, 1]) {
    const axle = rearAxle.clone().setX(side * .092).sub(rearMainPivot);
    const mainPivotLocal = v(side * .062, 0, 0);
    const upperLink = v(side * .048, .73 - rearMainPivot.y, .31 - rearMainPivot.z);
    rearParts.push(
      tube(mainPivotLocal, axle, .025, .018, 7),
      tube(upperLink, axle, .022, .017, 7),
      tube(axle.clone().add(v(0, -.02, -.03)), axle.clone().add(v(0, .03, .02)), .020, .018, 6),
    );
  }
  // Rear brace bridge
  rearParts.push(tube(v(-.068, .55 - rearMainPivot.y, .48 - rearMainPivot.z), v(.068, .55 - rearMainPivot.y, .48 - rearMainPivot.z), .017, .017, 6));
  batch(rearTriangle, rearParts, frameMat, true);

  // Rear brake caliper & 12-speed derailleur cage
  batch(rearTriangle, [
    transformed(box, v(-.082, rearAxle.y + .065 - rearMainPivot.y, rearAxle.z - .055 - rearMainPivot.z), v(.032, .052, .065)),
    transformed(box, v(.098, rearAxle.y - .075 - rearMainPivot.y, rearAxle.z + .02 - rearMainPivot.z), v(.024, .11, .04)),
  ], carbon);

  // Helper to build detailed knobby MTB wheel (29" front, 27.5" rear)
  function buildWheel(tireRadius: number, tireTube: number): THREE.Group {
    const wheel = new THREE.Group();
    const torusR = tireRadius - tireTube;
    const tire = new THREE.TorusGeometry(torusR, tireTube, 8, 32);
    tire.rotateY(Math.PI / 2);
    const tread: THREE.BufferGeometry[] = [tire];
    const knobCount = 32;
    for (let k = 0; k < knobCount; k++) {
      const angle = (k / knobCount) * Math.PI * 2;
      const q = new THREE.Quaternion().setFromAxisAngle(v(1, 0, 0), angle);
      const outer = tireRadius - .004;
      // Alternating center & shoulder lugs (Maxxis Minion style)
      tread.push(transformed(box, v(0, Math.cos(angle) * outer, Math.sin(angle) * outer), v(.048, .018, .034), q));
      const side = (k % 2 ? 1 : -1) * .036;
      tread.push(transformed(box, v(side, Math.cos(angle + .08) * (outer - .008), Math.sin(angle + .08) * (outer - .008)), v(.024, .018, .032), q));
    }
    batch(wheel, tread, dark);

    const rimR = torusR - tireTube * .68;
    const rim = new THREE.TorusGeometry(rimR, .016, 6, 32);
    rim.rotateY(Math.PI / 2);
    const metalParts: THREE.BufferGeometry[] = [
      rim,
      tube(v(-.088, 0, 0), v(.088, 0, 0), .028, .028, 10), // Boost thru-axle hub
      tube(v(-.068, 0, 0), v(-.052, 0, 0), .042, .042, 10),
      tube(v(.052, 0, 0), v(.068, 0, 0), .042, .042, 10),
    ];
    for (let k = 0; k < 24; k++) {
      const a = (k / 24) * Math.PI * 2;
      const flangeX = k % 2 ? .054 : -.054;
      metalParts.push(tube(v(flangeX, 0, 0), v(0, Math.sin(a) * rimR, Math.cos(a) * rimR), .0038, .0038, 3));
    }
    batch(wheel, metalParts, silver);

    // 203mm slotted brake rotor
    const rotor = new THREE.TorusGeometry(.101, .011, 4, 16);
    rotor.rotateY(Math.PI / 2);
    rotor.translate(-.076, 0, 0);
    batch(wheel, [rotor], silver);
    return wheel;
  }

  // Rear 27.5" wheel mounted directly inside rearTriangle dropouts
  const rearWheel = buildWheel(.355, .054);
  rearWheel.position.copy(rearAxle).sub(rearMainPivot);
  rearTriangle.add(rearWheel);

  // Coaxial 63° Head-Tube Steering Pivot mounted inside main frame (moves with chassis heave/pitch)
  const headTubePivot = new THREE.Group();
  headTubePivot.position.copy(headTop);
  headTubePivot.rotation.x = HEAD_TILT;
  proceduralBike.add(headTubePivot);

  const steering = new THREE.Group();
  headTubePivot.add(steering);

  // Direct-Mount CNC Stem, 35mm Clamps, 800mm Modern Riser Bars & Dual-Crown Forged Bridges
  const forkOffset = -.046;
  const barY = .14;
  const barZ = -.02;
  batch(steering, [
    // Steerer & headset spacer stack
    tube(v(0, -.16, 0), v(0, .055, 0), .024, .024, 10),
    // Direct-mount stem bridge
    tube(v(-.032, .035, 0), v(-.032, barY, barZ), .017, .017, 6),
    tube(v(.032, .035, 0), v(.032, barY, barZ), .017, .017, 6),
    tube(v(-.045, barY, barZ), v(.045, barY, barZ), .024, .024, 10),
    // Upper & lower dual-crown fork bridges
    tube(v(-.102, .025, 0), v(-.102, .025, forkOffset), .024, .024, 6),
    tube(v(.102, .025, 0), v(.102, .025, forkOffset), .024, .024, 6),
    tube(v(-.102, .025, forkOffset), v(.102, .025, forkOffset), .022, .022, 6),
    tube(v(-.102, -.145, 0), v(-.102, -.145, forkOffset), .026, .026, 6),
    tube(v(.102, -.145, 0), v(.102, -.145, forkOffset), .026, .026, 6),
    tube(v(-.102, -.145, forkOffset), v(.102, -.145, forkOffset), .024, .024, 6),
  ], carbon);

  // 800mm Wide Riser Handlebars (modern 25mm rise, 8° backsweep)
  batch(steering, [
    tube(v(-.16, barY, barZ), v(.16, barY, barZ), .020, .020, 8),
    tube(v(-.16, barY, barZ), v(-.41, barY + .026, barZ + .048), .016, .014, 8),
    tube(v(.16, barY, barZ), v(.41, barY + .026, barZ + .048), .016, .014, 8),
  ], carbon);

  // Anodized gold/orange stem top cap, fork preload/rebound dials & lock-on grip collars (crisp 1st-person focal details!)
  const topCap = new THREE.Mesh(new THREE.CylinderGeometry(.021, .021, .010, 10), accent);
  topCap.position.set(0, .062, 0);
  steering.add(topCap);
  for (const side of [-1, 1]) {
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(.020, .020, .015, 10), accent);
    cap.position.set(side * .102, .042, forkOffset);
    steering.add(cap);
    const collar = new THREE.Mesh(new THREE.CylinderGeometry(.020, .020, .014, 10), accent);
    collar.rotation.z = Math.PI / 2;
    collar.position.set(side * .28, barY + .014, barZ + .025);
    steering.add(collar);
  }

  // Flanged Lock-On Grips & 1-Finger Hydraulic Brake Levers
  batch(steering, [-1, 1].flatMap(side => [
    tube(v(side * .285, barY + .014, barZ + .025), v(side * .415, barY + .027, barZ + .049), .022, .022, 8),
    // Lever clamp & body
    tube(v(side * .255, barY + .011, barZ + .02), v(side * .265, barY - .004, barZ - .03), .012, .012, 6),
    // 1-finger blade
    tube(v(side * .265, barY - .004, barZ - .03), v(side * .35, barY - .015, barZ - .065), .008, .006, 5),
  ]), dark);

  // Upper 40mm Kashima Stanchions + Lower Telescoping Fork Sliders + Front Brake Caliper
  const upperStanchions: THREE.Mesh[] = [];
  const lowerSliders: THREE.Mesh[] = [];
  for (let i = 0; i < 2; i++) {
    upperStanchions.push(bone(steering, stanchionMat, .021));
    lowerSliders.push(bone(steering, carbon, .030));
  }

  // Lower fork assembly group slides strictly along steering's local Y axis (zero wobble!)
  const forkLowersGroup = new THREE.Group();
  steering.add(forkLowersGroup);
  batch(forkLowersGroup, [
    tube(v(-.102, .24, 0), v(-.102, .25, .04), .030, .026, 6),
    tube(v(.102, .24, 0), v(.102, .25, .04), .030, .026, 6),
    // Sculpted horseshoe fork arch brace
    tube(v(-.102, .25, .04), v(-.055, .295, .055), .022, .019, 6),
    tube(v(.102, .25, .04), v(.055, .295, .055), .022, .019, 6),
    tube(v(-.055, .295, .055), v(.055, .295, .055), .022, .022, 6),
    // Front brake caliper
    transformed(box, v(-.082, .085, .048), v(.032, .056, .060)),
  ], carbon);
  // Sleek front mud fender mounted to arch
  const fender = new THREE.Group();
  fender.position.set(0, .335, .01);
  fender.rotation.x = .22;
  forkLowersGroup.add(fender);
  batch(fender, [
    transformed(box, v(0, 0, -.04), v(.115, .010, .14)),
    transformed(box, v(0, -.018, .05), v(.115, .010, .11)),
  ], frameMat);

  // Front 29" wheel mounted inside forkLowersGroup — spins ONLY on local X axis -> ZERO WOBBLE!
  const frontWheel = buildWheel(.375, .056);
  forkLowersGroup.add(frontWheel);
  const wheels = [frontWheel, rearWheel];

  const pedals: THREE.Mesh[] = [];
  const crankArms: THREE.Mesh[] = [];
  for (let i = 0; i < 2; i++) {
    crankArms.push(bone(proceduralBike, carbon, .018));
    pedals.push(block(proceduralBike, dark, v(), v(.165, .030, .12)));
  }

  // Athlete character rig
  const athlete = new THREE.Group();
  group.add(athlete);
  const pelvis = ball(athlete, pants, v(), v(.21, .15, .17));
  const torso = bone(athlete, kit, .225);
  torso.geometry = torsoGeo;
  const chest = ball(athlete, kit, v(), v(.225, .18, .14));
  const backPanel = block(athlete, cream, v(), v(.29, .28, .022));
  const badge = new THREE.Group();
  athlete.add(badge);
  batch(badge, [
    transformed(box, v(-.055, 0, 0), v(.012, .15, .01)),
    transformed(box, v(-.115, 0, 0), v(.012, .15, .01)),
    transformed(box, v(-.085, .071, 0), v(.072, .012, .01)),
    transformed(box, v(-.085, -.071, 0), v(.072, .012, .01)),
    transformed(box, v(.025, .071, 0), v(.10, .013, .01)),
    transformed(box, v(.065, 0, 0), v(.012, .15, .01)),
  ], pants);
  const neckMesh = bone(athlete, skin, .069);
  const head = new THREE.Group();
  athlete.add(head);

  // Unified Sculpted Full-Face MX/DH Helmet (matching sculpted Thor full-face reference silhouette & 3D vents)
  const helmetPaintMat = materialFactory(color, 'helmet');
  const helmetTrimMat = materialFactory(0x1b2126, 'rubber');
  const helmetVentMat = materialFactory(0x11161a, 'rubber');

  // Parametric continuous outer & inner helmet surface in (theta, s):
  // theta in [-PI, PI] (0 = front -Z, +-PI = rear +Z), s in [0, 1] (0 = crown apex, 1 = bottom neck/chin rim)
  const THETA_EYE = 0.90; // Eyeport half-angle (~51 deg each side)
  const CROWN_END = 0.475;
  function eyeportBounds(theta: number): { sBrow: number; sCheek: number } {
    const u = Math.min(1, Math.abs(theta) / THETA_EYE);
    const arch = Math.sqrt(Math.max(0, 1 - u * u));
    // Brow arches smoothly above eyes; lower rim rises at center into Thor V-nose deflector
    const sBrow = CROWN_END - 0.125 * arch;
    const sCheek = CROWN_END + 0.175 * arch - 0.075 * Math.exp(-((u / 0.24) ** 2));
    return { sBrow, sCheek };
  }

  function sampleThorHull(theta: number, s: number, inset = 0): [number, number, number] {
    const absT = Math.abs(theta);
    const sinT = Math.sin(theta), cosT = Math.cos(theta);
    const frontFactor = THREE.MathUtils.smoothstep(cosT, -0.25, 1.0);
    const rearFactor = THREE.MathUtils.smoothstep(-cosT, -0.15, 1.0);
    const sideFactor = Math.sin(absT);

    // Hybrid dome (s <= CROWN_END) + continuous crisp skirt (s > CROWN_END)
    let radProfile: number;
    let y: number;
    if (s <= CROWN_END) {
      const a = (THREE.MathUtils.clamp(s, 0, CROWN_END) / CROWN_END) * (Math.PI * 0.5);
      radProfile = Math.sin(a);
      y = 0.024 + Math.cos(a) * (0.126 - inset * 0.85);
    } else {
      const t = (THREE.MathUtils.clamp(s, CROWN_END, 1.0) - CROWN_END) / (1 - CROWN_END);
      radProfile = 1.0 + 0.026 * Math.sin(t * Math.PI) - 0.020 * Math.pow(t, 4.0);
      // Deep MX jaw/cheek skirt with slight curve up at front chin tip & rear neck cutout
      const rimY = -0.122 + 0.010 * Math.pow(frontFactor, 2.0) + 0.014 * Math.pow(rearFactor, 2.2) - 0.005 * sideFactor;
      y = THREE.MathUtils.lerp(0.024, rimY + inset * 0.7, t);
    }

    let rx = 0.142 - inset;
    let rzFront = 0.128 - inset;
    let rzRear = 0.144 - inset;

    // Subtle taper toward rear occipital neck and front chin jaw without pinching
    const lowerT = THREE.MathUtils.smoothstep(s, 0.45, 1.0);
    rx *= (1 - 0.21 * lowerT * Math.pow(frontFactor, 1.5)) * (1 - 0.10 * lowerT * rearFactor);

    // Steep chiseled front chin prow holding crisp forward line down to bottom jaw corner
    const chinProj = 0.048 * THREE.MathUtils.smoothstep(s, 0.44, 0.74) * (1 - 0.04 * THREE.MathUtils.smoothstep(s, 0.90, 1.0)) * Math.pow(frontFactor, 1.35);
    rzFront += chinProj;

    // Rear stepped aero spoiler shelf
    const spoiler = 0.024 * Math.exp(-(((s - 0.56) / 0.18) ** 2)) * Math.pow(rearFactor, 1.25);
    rzRear += spoiler;

    const rz = cosT >= 0 ? rzFront : rzRear;
    let x = radProfile * sinT * rx;
    let z = -radProfile * cosT * rz + 0.012;

    // Subtle center crown spine ridge
    if (s < CROWN_END) {
      const ridge = Math.exp(-((absT / 0.28) ** 2)) * THREE.MathUtils.smoothstep(s, 0.04, 0.22) * (1 - THREE.MathUtils.smoothstep(s, 0.36, CROWN_END));
      y += 0.004 * ridge;
    }
    // Crisp Thor cheekbone/jawline crease sweeping from nose back to rear lower step
    const creaseS = THREE.MathUtils.lerp(0.64, 0.78, sideFactor);
    const crease = Math.exp(-(((s - creaseS) / 0.085) ** 2)) * (1 - rearFactor * 0.75);
    x += Math.sign(sinT) * 0.005 * crease * sideFactor;
    z -= cosT * 0.004 * crease * frontFactor;

    // Chiseled front V-nose ridge rising into bottom center of eyeport
    const nose = Math.exp(-((absT / 0.24) ** 2)) * THREE.MathUtils.smoothstep(s, 0.50, 0.72) * (1 - THREE.MathUtils.smoothstep(s, 0.84, 0.99));
    z -= 0.009 * nose;

    return [x, y, z];
  }

  function surfaceFrame(theta: number, s: number, offset = 0) {
    const p = v(...sampleThorHull(theta, s, -offset));
    const pt = v(...sampleThorHull(theta + 0.02, s, 0)).sub(v(...sampleThorHull(theta - 0.02, s, 0)));
    const ps = v(...sampleThorHull(theta, Math.min(1, s + 0.01), 0)).sub(v(...sampleThorHull(theta, Math.max(0, s - 0.01), 0)));
    const n = new THREE.Vector3().crossVectors(pt, ps).normalize();
    const xAxis = pt.normalize();
    const yAxis = new THREE.Vector3().crossVectors(n, xAxis).normalize();
    const m = new THREE.Matrix4().makeBasis(xAxis, yAxis, n);
    return { pos: p, quat: new THREE.Quaternion().setFromRotationMatrix(m) };
  }

  function buildUnifiedThorHelmetGeo(): THREE.BufferGeometry {
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];

    const nFrontT = 24;
    const nSideT = 16;
    const nBrowS = 12;
    const nChinS = 10;
    const nSideS = nBrowS + nChinS;

    const addGrid = (
      cols: number,
      rows: number,
      sampleFn: (c: number, r: number) => [number, number, number],
      flip = false,
    ) => {
      const base = positions.length / 3;
      for (let r = 0; r <= rows; r++) {
        for (let c = 0; c <= cols; c++) {
          const [x, y, z] = sampleFn(c / cols, r / rows);
          positions.push(x, y, z);
          uvs.push(c / cols, r / rows);
        }
      }
      const stride = cols + 1;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const a = base + r * stride + c;
          const b = a + 1;
          const d = a + stride;
          const e = d + 1;
          if (flip) indices.push(a, d, b, b, d, e);
          else indices.push(a, b, d, b, e, d);
        }
      }
    };

    // 1) Upper forehead / crown above eyeport
    addGrid(nFrontT, nBrowS, (u, vFrac) => {
      const theta = THREE.MathUtils.lerp(-THETA_EYE, THETA_EYE, u);
      const { sBrow } = eyeportBounds(theta);
      return sampleThorHull(theta, vFrac * sBrow, 0);
    }, false);

    // 2) Lower chinbar / jaw below eyeport
    addGrid(nFrontT, nChinS, (u, vFrac) => {
      const theta = THREE.MathUtils.lerp(-THETA_EYE, THETA_EYE, u);
      const { sCheek } = eyeportBounds(theta);
      return sampleThorHull(theta, THREE.MathUtils.lerp(sCheek, 1.0, vFrac), 0);
    }, false);

    // 3) Right side + rear (+THETA_EYE -> +PI)
    addGrid(nSideT, nSideS, (u, vFrac) => {
      const theta = THREE.MathUtils.lerp(THETA_EYE, Math.PI, u);
      return sampleThorHull(theta, vFrac, 0);
    }, false);

    // 4) Left side + rear (-PI -> -THETA_EYE)
    addGrid(nSideT, nSideS, (u, vFrac) => {
      const theta = THREE.MathUtils.lerp(-Math.PI, -THETA_EYE, u);
      return sampleThorHull(theta, vFrac, 0);
    }, false);

    // Bridge eyeport & collar thickness walls with outward normals
    const wallThick = 0.013;
    // Brow ceiling wall faces DOWN (-Y) into eyeport -> flip = false
    addGrid(nFrontT, 2, (u, vFrac) => {
      const theta = THREE.MathUtils.lerp(-THETA_EYE, THETA_EYE, u);
      const { sBrow } = eyeportBounds(theta);
      return sampleThorHull(theta, sBrow, vFrac * wallThick);
    }, false);
    // Cheek/nose sill wall faces UP (+Y) into eyeport -> flip = true
    addGrid(nFrontT, 2, (u, vFrac) => {
      const theta = THREE.MathUtils.lerp(-THETA_EYE, THETA_EYE, u);
      const { sCheek } = eyeportBounds(theta);
      return sampleThorHull(theta, sCheek, vFrac * wallThick);
    }, true);
    // Bottom neck collar wall faces DOWN (-Y) -> flip = false
    addGrid(48, 2, (u, vFrac) => {
      const theta = (u * 2 - 1) * Math.PI;
      return sampleThorHull(theta, 1.0, vFrac * wallThick);
    }, false);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    return geo;
  }

  const outerShellMesh = new THREE.Mesh(buildUnifiedThorHelmetGeo(), helmetPaintMat);
  outerShellMesh.name = 'Thor fullface shell';
  head.add(outerShellMesh);
  addOutline(outerShellMesh, .78);

  // Inner dark EPS liner shell (inset 13mm) + inner head shadow
  function buildInnerLinerGeo(): THREE.BufferGeometry {
    const nT = 36, nS = 18;
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];
    const inset = 0.013;
    for (let r = 0; r <= nS; r++) {
      const vFrac = r / nS;
      for (let c = 0; c <= nT; c++) {
        const theta = (c / nT * 2 - 1) * Math.PI;
        const absT = Math.abs(theta);
        const sLim = absT < THETA_EYE ? eyeportBounds(theta).sBrow : 1.0;
        const [x, y, z] = sampleThorHull(theta, vFrac * sLim, inset);
        positions.push(x, y, z);
        uvs.push(c / nT, vFrac);
      }
    }
    const stride = nT + 1;
    for (let r = 0; r < nS; r++) {
      for (let c = 0; c < nT; c++) {
        const a = r * stride + c, b = a + 1, d = a + stride, e = d + 1;
        indices.push(a, d, b, b, d, e);
      }
    }
    const baseChin = positions.length / 3;
    const nF = 18, nCS = 6;
    for (let r = 0; r <= nCS; r++) {
      const vFrac = r / nCS;
      for (let c = 0; c <= nF; c++) {
        const theta = THREE.MathUtils.lerp(-THETA_EYE, THETA_EYE, c / nF);
        const { sCheek } = eyeportBounds(theta);
        const [x, y, z] = sampleThorHull(theta, THREE.MathUtils.lerp(sCheek, 1.0, vFrac), inset);
        positions.push(x, y, z);
        uvs.push(c / nF, vFrac);
      }
    }
    const fStride = nF + 1;
    for (let r = 0; r < nCS; r++) {
      for (let c = 0; c < nF; c++) {
        const a = baseChin + r * fStride + c, b = a + 1, d = a + fStride, e = d + 1;
        indices.push(a, d, b, b, d, e);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    return geo;
  }

  const innerShellMesh = new THREE.Mesh(buildInnerLinerGeo(), helmetTrimMat);
  innerShellMesh.name = 'Thor inner EPS liner';
  head.add(innerShellMesh);
  ball(head, helmetVentMat, v(0, .016, .014), v(.108, .112, .116));

  // Continuous 3D Matte Charcoal Bottom Collar Trim + Eyeport Bezel Gasket + 3D Recessed Vents
  function buildTrimParts(): THREE.BufferGeometry[] {
    const parts: THREE.BufferGeometry[] = [];
    // Bottom perimeter rubberized gasket skirt
    const nCol = 48;
    for (let i = 0; i < nCol; i++) {
      const t0 = ((i / nCol) * 2 - 1) * Math.PI;
      const t1 = (((i + 1) / nCol) * 2 - 1) * Math.PI;
      const p0 = v(...sampleThorHull(t0, 0.99, -0.002));
      const p1 = v(...sampleThorHull(t1, 0.99, -0.002));
      parts.push(tube(p0, p1, .008, .008, 6));
    }
    // Eyeport brow & nose rubber trim gasket
    const nEye = 22;
    for (let i = 0; i < nEye; i++) {
      const t0 = THREE.MathUtils.lerp(-THETA_EYE, THETA_EYE, i / nEye);
      const t1 = THREE.MathUtils.lerp(-THETA_EYE, THETA_EYE, (i + 1) / nEye);
      const b0 = eyeportBounds(t0), b1 = eyeportBounds(t1);
      parts.push(
        tube(v(...sampleThorHull(t0, b0.sBrow, .001)), v(...sampleThorHull(t1, b1.sBrow, .001)), .0045, .0045, 5),
        tube(v(...sampleThorHull(t0, b0.sCheek, .001)), v(...sampleThorHull(t1, b1.sCheek, .001)), .0045, .0045, 5),
      );
    }
    // Front mouthpiece dark grille seated flush on sloped chin prow
    const mouthF = surfaceFrame(0, 0.80, 0.001);
    parts.push(transformed(box, mouthF.pos, v(.048, .042, .007), mouthF.quat));

    // Side chin intake slits, rear exhaust spoiler vents, and under-visor brow vents aligned to surface normals
    for (const side of [-1, 1]) {
      const sideF = surfaceFrame(side * .54, .80, 0.001);
      parts.push(transformed(box, sideF.pos, v(.032, .016, .006), sideF.quat));

      const rearF = surfaceFrame(side * (Math.PI - .24), .60, 0.001);
      parts.push(transformed(box, rearF.pos, v(.042, .016, .006), rearF.quat));

      const browF = surfaceFrame(side * .28, .28, 0.001);
      parts.push(transformed(box, browF.pos, v(.024, .010, .006), browF.quat));
    }
    return parts;
  }
  const trimMesh = batch(head, buildTrimParts(), helmetVentMat);
  trimMesh.name = 'Thor trim and vents';

  // Painted vertical center nose rib across the mouthpiece grille (matches Thor front view)
  const ribF = surfaceFrame(0, 0.80, 0.003);
  const noseRib = block(head, helmetPaintMat, ribF.pos, v(.010, .044, .006));
  noseRib.quaternion.copy(ribF.quat);
  noseRib.name = 'Thor mouthpiece rib';

  // 2. Raised Sculpted MX Peak Visor (high crown root -> arched open brow air-gap -> side temple wings -> sleek tip)
  function buildThorVisorGeo(): THREE.BufferGeometry {
    const nU = 22, nW = 10;
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];

    function sampleVisor(u: number, w: number, thick: number): [number, number, number] {
      const absU = Math.abs(u);
      const halfW = THREE.MathUtils.lerp(.145, .104, Math.pow(w, 1.35));
      const x = u * halfW;

      // Rear root follows the crown-to-temple arc (center at top crown -> temples)
      const zRoot = -.012 - .006 * (u * u);
      const yRoot = .150 - .118 * Math.pow(absU, 1.85);

      // Front peak sweeps forward past brow with a sleek curved shield edge, high above eyeport
      const zTip = -.200 + .072 * Math.pow(absU, 1.75);
      const yTip = .114 - .042 * Math.pow(absU, 1.95);

      const z = THREE.MathUtils.lerp(zRoot, zTip, w);
      let y = THREE.MathUtils.lerp(yRoot, yTip, Math.pow(w, 0.88));

      // Signature Thor visor sculpture: subtle recessed center air channel & twin longitudinal side ribs
      const archLift = .010 * Math.sin(w * Math.PI) * (1 - absU * .6);
      const sideRibs = .0055 * Math.exp(-(((absU - 0.56) / 0.16) ** 2)) * Math.sin(w * Math.PI);
      const centerChannel = -.0035 * Math.exp(-((absU / 0.22) ** 2)) * Math.sin(w * Math.PI);
      y += archLift + sideRibs + centerChannel + thick;

      return [x, y, z];
    }

    const stride = nU + 1;
    for (let iw = 0; iw <= nW; iw++) {
      const w = iw / nW;
      for (let iu = 0; iu <= nU; iu++) {
        const u = (iu / nU) * 2 - 1;
        positions.push(...sampleVisor(u, w, 0));
        uvs.push(.5 + u * .5, w);
      }
    }
    const botOffset = (nW + 1) * stride;
    for (let iw = 0; iw <= nW; iw++) {
      const w = iw / nW;
      for (let iu = 0; iu <= nU; iu++) {
        const u = (iu / nU) * 2 - 1;
        const t = THREE.MathUtils.lerp(-.0075, -.005, w);
        positions.push(...sampleVisor(u, w, t));
        uvs.push(.5 + u * .5, w);
      }
    }
    for (let iw = 0; iw < nW; iw++) {
      for (let iu = 0; iu < nU; iu++) {
        const a = iw * stride + iu, b = a + 1, c = a + stride, d = c + 1;
        indices.push(a, b, c, b, d, c);
        const ba = botOffset + a, bb = botOffset + b, bc = botOffset + c, bd = botOffset + d;
        indices.push(ba, bc, bb, bb, bc, bd);
      }
    }
    for (let iu = 0; iu < nU; iu++) {
      const ta = nW * stride + iu, tb = ta + 1;
      const ba = botOffset + ta, bb = botOffset + tb;
      indices.push(ta, tb, ba, tb, bb, ba);
      const ra = iu, rb = iu + 1;
      const rba = botOffset + ra, rbb = botOffset + rb;
      indices.push(ra, rba, rb, rb, rba, rbb);
    }
    for (let iw = 0; iw < nW; iw++) {
      const la = iw * stride, lc = (iw + 1) * stride;
      const lba = botOffset + la, lbc = botOffset + lc;
      indices.push(la, lc, lba, lc, lbc, lba);
      const ra = iw * stride + nU, rc = (iw + 1) * stride + nU;
      const rba = botOffset + ra, rbc = botOffset + rc;
      indices.push(ra, rba, rc, rc, rba, rbc);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    return geo;
  }

  const visorMesh = new THREE.Mesh(buildThorVisorGeo(), helmetPaintMat);
  visorMesh.name = 'Thor peak visor';
  head.add(visorMesh);
  addOutline(visorMesh, .70);

  // Side temple visor bolts & top crown center screw (as seen in Thor 3D model)
  for (const side of [-1, 1]) {
    const bolt = new THREE.Mesh(new THREE.CylinderGeometry(.011, .011, .012, 10), silver);
    bolt.rotation.z = Math.PI / 2;
    bolt.position.set(side * .142, .032, -.016);
    head.add(bolt);
  }
  const crownBolt = new THREE.Mesh(new THREE.CylinderGeometry(.008, .008, .008, 10), silver);
  crownBolt.position.set(0, .151, -.012);
  head.add(crownBolt);

  // Recessed wraparound MTB goggles + strap seated neatly inside eyeport behind brow & V-nose
  const goggleFrame = new THREE.Mesh(
    new THREE.CylinderGeometry(.108, .105, .048, 20, 1, true, Math.PI * .68, Math.PI * .64),
    dark,
  );
  goggleFrame.position.set(0, .038, .004);
  head.add(goggleFrame);
  const goggleLens = new THREE.Mesh(
    new THREE.CylinderGeometry(.110, .107, .038, 20, 1, true, Math.PI * .70, Math.PI * .60),
    visorMat,
  );
  goggleLens.position.set(0, .038, .003);
  head.add(goggleLens);
  const goggleStrap = new THREE.Mesh(
    new THREE.CylinderGeometry(.144, .144, .022, 20, 1, true, -Math.PI * .58, Math.PI * 1.16),
    dark,
  );
  goggleStrap.position.set(0, .030, .014);
  goggleStrap.rotation.x = .05;
  goggleStrap.scale.set(1.0, 1.0, 1.04);
  head.add(goggleStrap);
  const strapStripe = new THREE.Mesh(
    new THREE.CylinderGeometry(.145, .145, .007, 20, 1, true, -Math.PI * .56, Math.PI * 1.12),
    accent,
  );
  strapStripe.position.copy(goggleStrap.position);
  strapStripe.rotation.copy(goggleStrap.rotation);
  strapStripe.scale.copy(goggleStrap.scale);
  head.add(strapStripe);

  const limbs = [-1, 1].map(side => ({
    side,
    shoulder: ball(athlete, kit, v(), v(.085, .092, .086)),
    upperArm: bone(athlete, kit, .080),
    forearm: bone(athlete, skin, .052),
    elbow: ball(athlete, skin, v(), v(.057, .057, .057)),
    glove: ball(athlete, dark, v(), v(.066, .056, .072)),
    thigh: bone(athlete, pants, .099),
    shin: bone(athlete, pants, .065),
    knee: ball(athlete, dark, v(), v(.078, .095, .087)),
    shoe: block(athlete, cream, v(), v(.135, .09, .245)),
  }));
  for (const l of limbs) {
    l.upperArm.geometry = armGeo; l.forearm.geometry = forearmGeo;
    l.thigh.geometry = legGeo; l.shin.geometry = forearmGeo;
    l.shoe.geometry = sphere; l.shoe.scale.set(.076, .054, .133);
    l.shoe.add(new THREE.Mesh(new THREE.BoxGeometry(1.65, .22, 1.7), dark));
    l.shoe.children[0].position.set(0, -.70, .05);
  }
  addOutline(torso, 1.2); addOutline(chest, 1.1); addOutline(pelvis, 1.05);
  for (const l of limbs) { addOutline(l.thigh, .85); addOutline(l.upperArm, .85); }

  const hip = v(), shoulderCenter = v(), headBase = v(), a = v(), end = v(), joint = v(), pole = v();
  let legCompression = .12, spineCompression = .12, headCompression = .12;
  let wheelAngle = 0;
  let lastSpeed = 0, lastCadence = 0, brakingWeight = 0, pedalEffort = 0, gaze = 0;
  const localFeet = [v(), v()];
  let firstPerson = false;

  const setFirstPerson = (enabled: boolean) => {
    if (firstPerson === enabled) return;
    firstPerson = enabled;
    head.visible = !enabled;
    neckMesh.visible = !enabled;
    torso.visible = !enabled;
    chest.visible = !enabled;
    backPanel.visible = !enabled;
    badge.visible = !enabled;
    for (const l of limbs) {
      l.shoulder.visible = !enabled;
      l.upperArm.visible = !enabled;
    }
  };

  let riderHidden = false;
  let customRig: CustomBikeRig | null = null;
  let lastFlexSteer = NaN;
  const flexP = v(), flexN = v();
  let curFrameHex = color;
  let curJerseyHex = color;
  let curAccentHex = 0xfbb64b;

  const setShaderColor = (mat: THREE.Material, hex: number) => {
    const sm = mat as THREE.ShaderMaterial;
    if (sm.uniforms?.uColor?.value instanceof THREE.Color) {
      sm.uniforms.uColor.value.setHex(hex);
    }
  };

  const applyColorwayToMaterials = () => {
    setShaderColor(frameMat, curFrameHex);
    setShaderColor(helmetPaintMat, curFrameHex);
    setShaderColor(kit, curJerseyHex);
    setShaderColor(accent, curAccentHex);
    if (customRig?.paintableMaterials) {
      for (const m of customRig.paintableMaterials) {
        setShaderColor(m, curFrameHex);
      }
    }
  };

  const setColorway = (frameHex: number, jerseyHex: number, accentHex: number) => {
    curFrameHex = frameHex;
    curJerseyHex = jerseyHex;
    curAccentHex = accentHex;
    applyColorwayToMaterials();
  };

  const setCustomBike = (model: THREE.Object3D | null, hideRider = false, rig: CustomBikeRig | null = null) => {
    customBikeMount.clear();
    lastFlexSteer = NaN;
    if (model) {
      customBikeMount.add(model);
      proceduralBike.visible = false;
      customBikeMount.visible = true;
      riderHidden = hideRider;
      customRig = rig;
      applyColorwayToMaterials();
    } else {
      proceduralBike.visible = true;
      customBikeMount.visible = false;
      riderHidden = false;
      customRig = null;
    }
    athlete.visible = !riderHidden;
  };

  return {
    group,
    setFirstPerson,
    setCustomBike,
    setColorway,
    update(state: RiderState, dt: number, time: number) {
      group.position.copy(state.position);
      group.position.y += .065;
      group.rotation.set(state.pitch, state.yaw, state.roll, 'YXZ');

      legCompression = THREE.MathUtils.damp(legCompression, state.compression, 13, dt);
      spineCompression = THREE.MathUtils.damp(spineCompression, legCompression, 8, dt);
      headCompression = THREE.MathUtils.damp(headCompression, spineCompression, 6, dt);

      const deceleration = dt > 0 ? THREE.MathUtils.clamp((lastSpeed - state.speed) / (dt * 15), 0, 1) : 0;
      brakingWeight = THREE.MathUtils.damp(brakingWeight, deceleration, 5, dt);
      const cadenceRate = dt > 0 ? Math.abs(state.cadence - lastCadence) / dt : 0;
      pedalEffort = THREE.MathUtils.damp(pedalEffort, !state.airborne ? Math.min(1, cadenceRate / 7) : 0, 7, dt);
      lastSpeed = state.speed; lastCadence = state.cadence;

      const c = legCompression, landing = spineCompression;
      const fc = state.frontCompression, rc = state.rearCompression;
      const pose = state.airborne ? Math.sin(state.trickRotation * .5) : 0;
      const superman = state.trick.includes('SUPERMAN') ? pose : 0;
      const flipping = state.airborne && (state.trick.includes('BACKFLIP') || state.trick.includes('FRONTFLIP'));
      const tuck = flipping ? Math.max(pose, .72) : 0;
      const tail = state.trick.includes('TAILWHIP') ? Math.sin(state.trickRotation) * .48 : 0;
      const barspin = state.trick.includes('BARSPIN') ? state.trickRotation : 0;
      const noHander = state.trick.includes('NO HANDER') ? pose : 0;
      const nacNac = state.trick.includes('NAC-NAC') ? pose : 0;

      const bikeYaw = tail + state.whip;
      bike.rotation.set(0, bikeYaw, -state.whip * .28, 'YXZ');
      bike.position.y = 0;

      // Steering rotation runs strictly around the 63° head tube steerer axis
      const steerYaw = -state.steerAngle + (state.trick.includes('X-UP') ? pose * 1.6 : 0) + barspin;
      steering.rotation.y = steerYaw;

      // Wheel rotation: wheels spin strictly on local X -> zero wobble
      const wheelRadius = customRig ? customRig.wheelRadius : .36;
      wheelAngle -= state.speed * dt / wheelRadius;
      wheels[0].rotation.set(wheelAngle, 0, 0);
      wheels[1].rotation.set(wheelAngle, 0, 0);

      const mountScale = customBikeMount.children[0]?.scale.x ?? 1;
      let activeChassisDropY = 0;
      let activeChassisPitch = 0;

      if (customRig) {
        if (customRig.steerPivot) customRig.steerPivot.rotation.y = steerYaw;
        if (customRig.frontWheelPivot) customRig.frontWheelPivot.rotation.x = wheelAngle;
        if (customRig.rearWheelPivot) customRig.rearWheelPivot.rotation.x = wheelAngle;

        // Real 200mm front fork & 175mm rear swingarm travel with tire-grounded chassis heave & pitch.
        // Only drop the chassis along wheels whose pivots actually articulate upward; otherwise tires sink underground.
        const forkStroke = customRig.frontLowersPivot ? fc * .20 : 0;
        const fLift = customRig.frontLowersPivot ? forkStroke * Math.cos(customRig.steerTilt) : 0;
        const rLift = customRig.rearSwingarmPivot ? rc * .175 : 0;
        const fz = customRig.frontWheelZ;
        const rz = customRig.rearWheelZ;
        const wb = Math.max(.6, rz - fz);
        const chassisPitch = -Math.atan2(fLift - rLift, wb);
        const chassisDropY = -(fLift * rz - rLift * fz) / wb;

        if (customRig.frontLowersPivot) {
          customRig.frontLowersPivot.position.y = forkStroke;
        }
        if (customRig.rearSwingarmPivot) {
          const swingAngle = Math.asin(THREE.MathUtils.clamp(rLift / customRig.rearSwingarmArm, 0, .92));
          customRig.rearSwingarmPivot.rotation.x = -swingAngle;
          if (customRig.chainPivot) customRig.chainPivot.rotation.x = -swingAngle * .52;
        }
        if (customRig.rockerPivot) {
          customRig.rockerPivot.rotation.x = rc * .36;
        }
        if (customRig.rearShockSlidePivot) {
          customRig.rearShockSlidePivot.position.copy(customRig.shockSlideDir).multiplyScalar(rc * .058);
        }

        customBikeMount.position.y = chassisDropY * mountScale;
        customBikeMount.rotation.x = chassisPitch;
        activeChassisDropY = customBikeMount.position.y;
        activeChassisPitch = chassisPitch;

        if (customRig.flexCables.length > 0 && Math.abs(steerYaw - lastFlexSteer) > 1e-4) {
          lastFlexSteer = steerYaw;
          const pivot = customRig.headPivotPos;
          const tilt = customRig.steerTilt;
          for (const cable of customRig.flexCables) {
            const posAttr = cable.geometry.getAttribute('position') as THREE.BufferAttribute;
            const normAttr = cable.geometry.getAttribute('normal') as THREE.BufferAttribute;
            const rp = cable.restPositions;
            const rn = cable.restNormals;
            const w = cable.weights;
            for (let i = 0; i < w.length; i++) {
              const ang = steerYaw * w[i];
              flexP.set(rp[i * 3], rp[i * 3 + 1], rp[i * 3 + 2])
                .sub(pivot)
                .applyAxisAngle(X, -tilt)
                .applyAxisAngle(Y, ang)
                .applyAxisAngle(X, tilt)
                .add(pivot);
              posAttr.setXYZ(i, flexP.x, flexP.y, flexP.z);

              flexN.set(rn[i * 3], rn[i * 3 + 1], rn[i * 3 + 2])
                .applyAxisAngle(X, -tilt)
                .applyAxisAngle(Y, ang)
                .applyAxisAngle(X, tilt);
              normAttr.setXYZ(i, flexN.x, flexN.y, flexN.z);
            }
            posAttr.needsUpdate = true;
            normAttr.needsUpdate = true;
          }
        }
      } else {
        // Procedural DH bike: coaxial 200mm fork stroke + 175mm rear swingarm + wheel-grounded chassis heave/pitch
        const forkTravel = fc * .195;
        const axleLocalY = -.65 + forkTravel;
        forkLowersGroup.position.set(0, axleLocalY, forkOffset);
        for (let i = 0; i < 2; i++) {
          const side = i === 0 ? -1 : 1;
          const topCrown = v(side * .102, .035, forkOffset);
          const stanchionEnd = v(side * .102, -.42, forkOffset);
          const sliderTop = v(side * .102, axleLocalY + .30, forkOffset);
          const sliderBottom = v(side * .102, axleLocalY, forkOffset);
          placeBone(upperStanchions[i], topCrown, stanchionEnd);
          placeBone(lowerSliders[i], sliderTop, sliderBottom);
        }

        const fLift = forkTravel * Math.cos(HEAD_TILT);
        const rLift = rc * .175;
        const swingAngle = Math.asin(THREE.MathUtils.clamp(rLift / rearSwingarmArm, 0, .92));
        rearTriangle.rotation.x = -swingAngle;
        rockerLink.rotation.x = rc * .34;

        const shockTop = shockUpperMount.clone().add(v(0, -rc * .048, rc * .032));
        placeBone(shock, shockLowerMount, shockTop);
        coilSpring.position.copy(shockLowerMount).lerp(shockTop, .5);
        coilSpring.quaternion.setFromUnitVectors(Y, shockTop.clone().sub(shockLowerMount).normalize());
        coilSpring.scale.y = Math.max(.46, 1 - rc * .40);

        const fz = -.69;
        const rz = rearAxle.z;
        const wb = rz - fz;
        const chassisPitch = -Math.atan2(fLift - rLift, wb);
        const chassisDropY = -(fLift * rz - rLift * fz) / wb;
        proceduralBike.position.y = chassisDropY;
        proceduralBike.rotation.x = chassisPitch;
        activeChassisDropY = chassisDropY;
        activeChassisPitch = chassisPitch;
      }

      const cCenter = customRig ? customRig.crankCenterLocal : crankCenter;
      const zShift = customRig ? customRig.riderZShift * mountScale : 0;
      const fixedPegs = Boolean(customRig?.fixedPegs);
      const crankRadius = fixedPegs ? 0 : customRig ? .115 : .145;

      for (let i = 0; i < 2; i++) {
        const side = i === 0 ? -1 : 1;
        const angle = state.cadence + i * Math.PI;
        end.set(
          side * (fixedPegs ? .162 : .15),
          cCenter.y + Math.sin(angle) * crankRadius,
          cCenter.z + Math.cos(angle) * crankRadius,
        );
        if (customRig) {
          end.multiplyScalar(mountScale);
        } else {
          pedals[i].position.copy(end);
          placeBone(crankArms[i], v(side * .105, cCenter.y, cCenter.z), end);
        }
        localFeet[i].copy(end)
          .add(v(0, fixedPegs ? .038 : .062, fixedPegs ? -.012 : -.035))
          .applyAxisAngle(X, activeChassisPitch);
        localFeet[i].y += activeChassisDropY;
        localFeet[i].applyEuler(bike.rotation);
        localFeet[i].y += bike.position.y;
      }

      const roadBuzz = !state.airborne ? Math.sin((state.position.x + state.position.z) * 2.1) * Math.min(.005, Math.abs(state.speed) * .0002) : 0;
      const effort = Math.min(1, Math.abs(state.speed) / 22), pedalSway = Math.sin(state.cadence) * .016 * pedalEffort;
      const breathing = Math.sin(time * 2.0 + state.id) * .004;
      hip.set(
        -state.lean * .085 + pedalSway,
        1.18 - c * .27 + activeChassisDropY * .18 + tuck * .05 + roadBuzz,
        .28 + zShift + brakingWeight * .085 + superman * .16 - tuck * .10,
      );
      shoulderCenter.set(
        -state.lean * .12 - pedalSway * .4,
        1.56 - effort * .105 - landing * .30 + activeChassisDropY * .22 - superman * .22 + tuck * .02 + breathing + brakingWeight * .045,
        -.24 + zShift - effort * .07 + brakingWeight * .065 + superman * .055,
      );
      const crash = state.crash > 0 ? Math.sin(time * 15) * Math.min(1, state.crash) : 0;
      hip.x += crash * .08; shoulderCenter.x -= crash * .10;
      pelvis.position.copy(hip); pelvis.rotation.z = state.lean * .2;
      placeBone(torso, hip, shoulderCenter, .204); torso.scale.z *= .77;
      chest.position.copy(shoulderCenter).lerp(hip, .23); chest.quaternion.copy(torso.quaternion);
      backPanel.position.copy(chest.position).add(v(0, .005, .166).applyQuaternion(torso.quaternion));
      backPanel.quaternion.copy(torso.quaternion);
      badge.position.copy(backPanel.position).add(v(0, 0, .014).applyQuaternion(torso.quaternion));
      badge.quaternion.copy(torso.quaternion);
      headBase.copy(shoulderCenter).add(v(0, .18 + (landing - headCompression) * .16, -.08));
      placeBone(neckMesh, shoulderCenter, headBase);
      head.position.copy(headBase).add(v(0, .105, -.035));
      gaze = THREE.MathUtils.damp(gaze, THREE.MathUtils.clamp(-state.steerAngle * .85 - state.lean * .17, -.42, .42), 6, dt);
      head.rotation.set(-.06 - state.pitch * .30 + (landing - headCompression) * .22, gaze, -state.roll * .30);

      for (let i = 0; i < 2; i++) {
        const l = limbs[i], side = l.side;
        if (customRig) {
          const gripBase = side < 0 ? customRig.leftGripLocal : customRig.rightGripLocal;
          end.copy(gripBase)
            .sub(customRig.headPivotPos)
            .applyAxisAngle(X, -customRig.steerTilt)
            .applyAxisAngle(Y, steerYaw)
            .applyAxisAngle(X, customRig.steerTilt)
            .add(customRig.headPivotPos)
            .multiplyScalar(mountScale)
            .applyAxisAngle(X, activeChassisPitch)
            .applyEuler(bike.rotation);
        } else {
          // Grips follow the exact rotated handlebar endpoints in 63° steerer space + chassis heave/pitch + whip
          end.set(side * .365, barY + .022, barZ + .039)
            .applyAxisAngle(Y, steering.rotation.y)
            .applyAxisAngle(X, HEAD_TILT)
            .add(headTubePivot.position)
            .applyAxisAngle(X, activeChassisPitch)
            .applyEuler(bike.rotation);
        }
        end.y += activeChassisDropY + bike.position.y;
        if (noHander > 0) {
          end.x += side * .18 * noHander;
          end.y += .26 * noHander;
          end.z += .18 * noHander;
        }
        a.copy(shoulderCenter).add(v(side * .195, -.025, .015));
        l.shoulder.position.copy(a);
        pole.set(side * .49, 1.30 - landing * .18 + activeChassisDropY * .20, .02 + zShift);
        solveJoint(a, end, pole, .365, .365, joint);
        placeBone(l.upperArm, a, joint);
        placeBone(l.forearm, joint, end);
        l.elbow.position.copy(joint);
        l.glove.position.copy(end);

        a.copy(hip).add(v(side * .13, -.02, 0));
        end.copy(localFeet[i]);
        if (nacNac > 0 && side > 0) {
          end.x -= .32 * nacNac;
          end.y += .20 * nacNac;
          end.z += .58 * nacNac;
        }
        pole.set(side * (.26 + pose * .065), .78 - c * .12 + activeChassisDropY * .25, -.34 + zShift * .6 - superman * .15);
        solveJoint(a, end, pole, .47, .46, joint);
        placeBone(l.thigh, a, joint);
        placeBone(l.shin, joint, end);
        l.knee.position.copy(joint);
        l.shoe.position.copy(end).add(v(0, .012, -.045));
        l.shoe.rotation.set(-.08, bikeYaw, -state.whip * .28, 'YXZ');
      }
    },
  };
}
