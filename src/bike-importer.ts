import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { addOutline, createTexturedMaterial } from './npr';

export interface CustomBikeSettings {
  flipped: boolean;
  scale: number;
  hideRider: boolean;
}

export interface StoredCustomBike extends CustomBikeSettings {
  id: 'active';
  fileName: string;
  buffer: ArrayBuffer;
}

export interface FlexCable {
  geometry: THREE.BufferGeometry;
  restPositions: Float32Array;
  restNormals: Float32Array;
  weights: Float32Array;
}

export interface CustomBikeRig {
  frontWheelPivot: THREE.Object3D | null;
  rearWheelPivot: THREE.Object3D | null;
  steerPivot: THREE.Object3D | null;
  frontLowersPivot: THREE.Object3D | null;
  rearSwingarmPivot: THREE.Object3D | null;
  rockerPivot: THREE.Object3D | null;
  rearShockSlidePivot: THREE.Object3D | null;
  chainPivot: THREE.Object3D | null;
  rearSwingarmArm: number;
  shockSlideDir: THREE.Vector3;
  frontWheelZ: number;
  rearWheelZ: number;
  wheelRadius: number;
  steerTilt: number;
  headPivotPos: THREE.Vector3;
  leftGripLocal: THREE.Vector3;
  rightGripLocal: THREE.Vector3;
  crankCenterLocal: THREE.Vector3;
  riderZShift: number;
  flexCables: FlexCable[];
  paintableMaterials?: THREE.ShaderMaterial[];
  fixedPegs?: boolean;
}

export type BuiltInBikeStyle = 'tues' | 'surron';

export interface LoadedCustomBike {
  fileName: string;
  root: THREE.Group;
  settings: CustomBikeSettings;
  rig?: CustomBikeRig | null;
  isDefault?: boolean;
  builtInStyle?: BuiltInBikeStyle;
}

const DB_NAME = 'sunbreak-garage';
const STORE_NAME = 'bikes';
const RECORD_KEY = 'active';
function getAppBaseUrl(): string {
  if (typeof document === 'undefined') return '/';
  try {
    const u = new URL(document.baseURI);
    if (!u.pathname.endsWith('/') && !/\/[^/]+\.[a-z0-9]+$/i.test(u.pathname)) {
      u.pathname = `${u.pathname}/`;
    }
    return u.href;
  } catch {
    return document.baseURI;
  }
}
export const BUILTIN_BIKES: Record<BuiltInBikeStyle, { relPath: string; label: string; fileName: string; settingsKey: string }> = {
  tues: {
    relPath: 'models/yt_tues.glb',
    label: 'YT TUES DH',
    fileName: 'YT TUES DH.glb',
    settingsKey: 'sunbreak.defaultBikeSettings',
  },
  surron: {
    relPath: 'models/surron.glb',
    label: 'SUR-RON',
    fileName: 'SUR-RON.glb',
    settingsKey: 'sunbreak.surronBikeSettings',
  },
};
const BIKE_STYLE_KEY = 'sunbreak.bikeStyle.v1';
const TARGET_BIKE_LENGTH = 2.08;

let wasmDracoLoader: DRACOLoader | null = null;
let jsDracoLoader: DRACOLoader | null = null;
function getDracoLoader(mode: 'wasm' | 'js' = 'wasm'): DRACOLoader {
  const decoderPath = new URL(`${import.meta.env.BASE_URL}draco/`, getAppBaseUrl()).href;
  if (mode === 'js') {
    if (!jsDracoLoader) {
      jsDracoLoader = new DRACOLoader();
      jsDracoLoader.setDecoderPath(decoderPath);
      jsDracoLoader.setDecoderConfig({ type: 'js' });
    }
    return jsDracoLoader;
  }
  if (!wasmDracoLoader) {
    wasmDracoLoader = new DRACOLoader();
    wasmDracoLoader.setDecoderPath(decoderPath);
  }
  return wasmDracoLoader;
}

function guessKind(meshName: string, matName: string, mat: THREE.Material): string {
  const label = `${meshName} ${matName}`.toLowerCase();
  if (/(guard|chain_guide|tire|tyre|rubber|grip|saddle|seat|pedal|boot|hose|cable|\blines\b(?!_ends))/.test(label)) {
    return 'rubber';
  }
  if (/glass|visor|windshield|lens|light/.test(label)) return 'helmet';
  const std = mat as THREE.MeshStandardMaterial;
  if (typeof std.metalness === 'number' && std.metalness > 0.35) return 'metal';
  if (/frame|fork|rim|hub|rotor|disc|spoke|stem|bar|crank|chain|cassette|shock|damper|kashima|spring|brake|drivetrain|wheel|headset|exhaust|tank|fender|chassis/.test(label)) {
    return 'metal';
  }
  return 'helmet';
}

function convertToCelMaterial(mesh: THREE.Mesh, source: THREE.Material | undefined): THREE.ShaderMaterial {
  if (!source) return createTexturedMaterial(0xd9e0d2, null, 'metal');
  const m = source as THREE.MeshStandardMaterial & THREE.MeshPhongMaterial & THREE.MeshBasicMaterial;
  const colorHex = m.color ? m.color.getHex() : 0xffffff;
  const map = m.map ?? null;
  const hasVertexColors = Boolean(m.vertexColors && mesh.geometry.hasAttribute('color'));
  const doubleSided = m.side === THREE.DoubleSide;
  const kind = guessKind(mesh.name, m.name ?? '', source);
  return createTexturedMaterial(colorHex, map, kind, hasVertexColors, doubleSided);
}

function findTopNamedNode(root: THREE.Object3D, pattern: RegExp): THREE.Object3D | null {
  let match: THREE.Object3D | null = null;
  root.traverse(obj => {
    if (match || obj === root) return;
    if (pattern.test(obj.name)) {
      match = obj;
    }
  });
  return match;
}

function getFilteredCentroid(root: THREE.Object3D, filter: (p: THREE.Vector3, mesh: THREE.Mesh) => boolean): THREE.Vector3 | null {
  const min = new THREE.Vector3(Infinity, Infinity, Infinity);
  const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  const p = new THREE.Vector3();
  let count = 0;
  root.traverse(obj => {
    if (!(obj instanceof THREE.Mesh) || obj.name === 'ink hull') return;
    const pos = obj.geometry.getAttribute('position');
    if (!pos) return;
    for (let i = 0; i < pos.count; i++) {
      p.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld);
      if (filter(p, obj)) {
        min.min(p);
        max.max(p);
        count++;
      }
    }
  });
  return count > 0 ? min.add(max).multiplyScalar(0.5) : null;
}

function buildCompactMesh(
  srcMesh: THREE.Mesh,
  triIndices: number[],
  worldPts: Float32Array,
  worldNorms: Float32Array | null,
  uvAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined,
  srcIndex: THREE.BufferAttribute | null,
  weightsOut?: Float32Array,
  vertexWeights?: Float32Array,
): { mesh: THREE.Mesh; flexData?: FlexCable } | null {
  if (triIndices.length === 0) return null;
  const remap = new Int32Array(worldPts.length / 3).fill(-1);
  const posList: number[] = [];
  const normList: number[] = [];
  const uvList: number[] = [];
  const weightList: number[] = [];
  const newIndices: number[] = [];

  for (const t of triIndices) {
    for (let k = 0; k < 3; k++) {
      const oldIdx = srcIndex ? srcIndex.getX(t * 3 + k) : t * 3 + k;
      let newIdx = remap[oldIdx];
      if (newIdx === -1) {
        newIdx = posList.length / 3;
        remap[oldIdx] = newIdx;
        posList.push(worldPts[oldIdx * 3], worldPts[oldIdx * 3 + 1], worldPts[oldIdx * 3 + 2]);
        if (worldNorms) {
          normList.push(worldNorms[oldIdx * 3], worldNorms[oldIdx * 3 + 1], worldNorms[oldIdx * 3 + 2]);
        }
        if (uvAttr) {
          uvList.push(uvAttr.getX(oldIdx), uvAttr.getY(oldIdx));
        }
        if (vertexWeights) {
          weightList.push(vertexWeights[oldIdx]);
        }
      }
      newIndices.push(newIdx);
    }
  }

  const geo = new THREE.BufferGeometry();
  const posArr = new Float32Array(posList);
  geo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
  let normArr: Float32Array;
  if (normList.length > 0) {
    normArr = new Float32Array(normList);
    geo.setAttribute('normal', new THREE.BufferAttribute(normArr, 3));
  } else {
    geo.computeVertexNormals();
    normArr = new Float32Array((geo.getAttribute('normal') as THREE.BufferAttribute).array);
  }
  if (uvList.length > 0) {
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(uvList), 2));
  }
  geo.setIndex(newIndices);

  const mesh = new THREE.Mesh(geo, srcMesh.material);
  mesh.name = srcMesh.name;
  mesh.userData = { ...srcMesh.userData };

  if (weightsOut !== undefined || vertexWeights) {
    return {
      mesh,
      flexData: {
        geometry: geo,
        restPositions: new Float32Array(posArr),
        restNormals: new Float32Array(normArr),
        weights: new Float32Array(weightList),
      },
    };
  }
  return { mesh };
}

interface MeshTrianglesData {
  srcMesh: THREE.Mesh;
  worldPts: Float32Array;
  worldNorms: Float32Array | null;
  uvAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
  idxAttr: THREE.BufferAttribute | null;
  triCount: number;
  matName: string;
}

function extractWorldTriangles(srcMesh: THREE.Mesh): MeshTrianglesData | null {
  const geo = srcMesh.geometry;
  const posAttr = geo.getAttribute('position');
  if (!posAttr) return null;
  const normAttr = geo.getAttribute('normal');
  const uvAttr = geo.getAttribute('uv');
  const idxAttr = geo.getIndex();
  const triCount = idxAttr ? idxAttr.count / 3 : posAttr.count / 3;
  if (triCount <= 0) return null;

  const worldPts = new Float32Array(posAttr.count * 3);
  const worldNorms = normAttr ? new Float32Array(posAttr.count * 3) : null;
  const normalMat = new THREE.Matrix3().getNormalMatrix(srcMesh.matrixWorld);
  const v = new THREE.Vector3();
  const n = new THREE.Vector3();

  for (let i = 0; i < posAttr.count; i++) {
    v.fromBufferAttribute(posAttr, i).applyMatrix4(srcMesh.matrixWorld);
    worldPts[i * 3] = v.x;
    worldPts[i * 3 + 1] = v.y;
    worldPts[i * 3 + 2] = v.z;
    if (worldNorms && normAttr) {
      n.fromBufferAttribute(normAttr, i).applyMatrix3(normalMat).normalize();
      worldNorms[i * 3] = n.x;
      worldNorms[i * 3 + 1] = n.y;
      worldNorms[i * 3 + 2] = n.z;
    }
  }
  return {
    srcMesh,
    worldPts,
    worldNorms,
    uvAttr,
    idxAttr,
    triCount,
    matName: String(srcMesh.userData.sourceMatName ?? '').toLowerCase(),
  };
}

interface ComponentBox {
  minX: number; maxX: number;
  minY: number; maxY: number;
  minZ: number; maxZ: number;
  cx: number; cy: number; cz: number;
  vertCount: number;
}

function computeConnectedTriComponents(data: MeshTrianglesData): {
  triComp: Int32Array;
  compBoxes: Map<number, ComponentBox>;
} {
  const vertCount = data.worldPts.length / 3;
  const parent = new Int32Array(vertCount);
  for (let i = 0; i < vertCount; i++) parent[i] = i;
  const find = (x: number) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const unite = (a: number, b: number) => {
    a = find(a);
    b = find(b);
    if (a !== b) parent[b] = a;
  };

  const posHash = new Map<string, number>();
  for (let i = 0; i < vertCount; i++) {
    const key = `${Math.round(data.worldPts[i * 3] * 6000)},${Math.round(data.worldPts[i * 3 + 1] * 6000)},${Math.round(data.worldPts[i * 3 + 2] * 6000)}`;
    const prev = posHash.get(key);
    if (prev !== undefined) unite(prev, i);
    else posHash.set(key, i);
  }
  for (let t = 0; t < data.triCount; t++) {
    const a = data.idxAttr ? data.idxAttr.getX(t * 3) : t * 3;
    const b = data.idxAttr ? data.idxAttr.getX(t * 3 + 1) : t * 3 + 1;
    const c = data.idxAttr ? data.idxAttr.getX(t * 3 + 2) : t * 3 + 2;
    unite(a, b);
    unite(a, c);
  }

  const compBoxes = new Map<number, ComponentBox>();
  for (let i = 0; i < vertCount; i++) {
    const r = find(i);
    let box = compBoxes.get(r);
    if (!box) {
      box = {
        minX: Infinity, maxX: -Infinity,
        minY: Infinity, maxY: -Infinity,
        minZ: Infinity, maxZ: -Infinity,
        cx: 0, cy: 0, cz: 0,
        vertCount: 0,
      };
      compBoxes.set(r, box);
    }
    const x = data.worldPts[i * 3];
    const y = data.worldPts[i * 3 + 1];
    const z = data.worldPts[i * 3 + 2];
    if (x < box.minX) box.minX = x;
    if (x > box.maxX) box.maxX = x;
    if (y < box.minY) box.minY = y;
    if (y > box.maxY) box.maxY = y;
    if (z < box.minZ) box.minZ = z;
    if (z > box.maxZ) box.maxZ = z;
    box.vertCount++;
  }
  for (const box of compBoxes.values()) {
    box.cx = (box.minX + box.maxX) * 0.5;
    box.cy = (box.minY + box.maxY) * 0.5;
    box.cz = (box.minZ + box.maxZ) * 0.5;
  }

  const triComp = new Int32Array(data.triCount);
  for (let t = 0; t < data.triCount; t++) {
    const i0 = data.idxAttr ? data.idxAttr.getX(t * 3) : t * 3;
    triComp[t] = find(i0);
  }
  return { triComp, compBoxes };
}

function attachTriSubset(
  data: MeshTrianglesData,
  tris: number[],
  normalized: THREE.Group,
  targetParent: THREE.Object3D,
  nameSuffix: string,
): THREE.Mesh | null {
  const part = buildCompactMesh(data.srcMesh, tris, data.worldPts, data.worldNorms, data.uvAttr, data.idxAttr);
  if (!part) return null;
  part.mesh.name = `${data.srcMesh.name || 'part'}_${nameSuffix}`;
  normalized.add(part.mesh);
  normalized.updateMatrixWorld(true);
  targetParent.attach(part.mesh);
  return part.mesh;
}

function splitBrakeNode(
  brakesObj: THREE.Object3D,
  normalized: THREE.Group,
  steerTurn: THREE.Group,
  frontLowersPivot: THREE.Object3D | null,
  rearSwingarmPivot: THREE.Object3D | null,
  frontCalSplitY: number,
  rearSplitZ: number,
  flexCables: FlexCable[],
) {
  normalized.updateMatrixWorld(true);
  const subMeshes: THREE.Mesh[] = [];
  brakesObj.traverse(obj => {
    if (obj instanceof THREE.Mesh && obj.name !== 'ink hull') {
      subMeshes.push(obj);
    }
  });

  for (const srcMesh of subMeshes) {
    const data = extractWorldTriangles(srcMesh);
    if (!data) continue;
    const { worldPts, worldNorms, uvAttr, idxAttr, triCount, matName } = data;

    const steerTris: number[] = [];
    const lowersTris: number[] = [];
    const rearTris: number[] = [];
    const frameTris: number[] = [];
    const flexTris: number[] = [];
    let vertexWeights: Float32Array | undefined;

    if (/lines_ends/i.test(matName)) {
      for (let t = 0; t < triCount; t++) {
        const i0 = idxAttr ? idxAttr.getX(t * 3) : t * 3;
        const i1 = idxAttr ? idxAttr.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = idxAttr ? idxAttr.getX(t * 3 + 2) : t * 3 + 2;
        const cy = (worldPts[i0 * 3 + 1] + worldPts[i1 * 3 + 1] + worldPts[i2 * 3 + 1]) / 3;
        const cz = (worldPts[i0 * 3 + 2] + worldPts[i1 * 3 + 2] + worldPts[i2 * 3 + 2]) / 3;
        if (cy > 0.99 && cz < 0) steerTris.push(t);
        else if (rearSwingarmPivot && cz > rearSplitZ) rearTris.push(t);
        else frameTris.push(t);
      }
    } else if (/lines/i.test(matName)) {
      const { triComp, compBoxes } = computeConnectedTriComponents(data);
      const vertCount = worldPts.length / 3;
      const parent = new Int32Array(vertCount);
      for (let i = 0; i < vertCount; i++) parent[i] = i;
      const find = (x: number) => {
        while (parent[x] !== x) {
          parent[x] = parent[parent[x]];
          x = parent[x];
        }
        return x;
      };
      const unite = (a: number, b: number) => {
        a = find(a);
        b = find(b);
        if (a !== b) parent[b] = a;
      };
      const posHash = new Map<string, number>();
      for (let i = 0; i < vertCount; i++) {
        const key = `${Math.round(worldPts[i * 3] * 6000)},${Math.round(worldPts[i * 3 + 1] * 6000)},${Math.round(worldPts[i * 3 + 2] * 6000)}`;
        const prev = posHash.get(key);
        if (prev !== undefined) unite(prev, i);
        else posHash.set(key, i);
      }
      for (let t = 0; t < triCount; t++) {
        const a = idxAttr ? idxAttr.getX(t * 3) : t * 3;
        const b = idxAttr ? idxAttr.getX(t * 3 + 1) : t * 3 + 1;
        const c = idxAttr ? idxAttr.getX(t * 3 + 2) : t * 3 + 2;
        unite(a, b);
        unite(a, c);
      }

      vertexWeights = new Float32Array(vertCount);
      for (let i = 0; i < vertCount; i++) {
        const b = compBoxes.get(find(i));
        if (!b) continue;
        const span = Math.max(0.02, b.maxY - b.minY);
        const u = THREE.MathUtils.clamp((worldPts[i * 3 + 1] - b.minY) / span, 0, 1);
        vertexWeights[i] = u * u * (3 - 2 * u);
      }

      for (let t = 0; t < triCount; t++) {
        const b = compBoxes.get(triComp[t])!;
        if (b.minZ >= 0) frameTris.push(t);
        else if (b.minY < 0.72) steerTris.push(t);
        else flexTris.push(t);
      }
    } else {
      for (let t = 0; t < triCount; t++) {
        const i0 = idxAttr ? idxAttr.getX(t * 3) : t * 3;
        const i1 = idxAttr ? idxAttr.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = idxAttr ? idxAttr.getX(t * 3 + 2) : t * 3 + 2;
        const cy = (worldPts[i0 * 3 + 1] + worldPts[i1 * 3 + 1] + worldPts[i2 * 3 + 1]) / 3;
        const cz = (worldPts[i0 * 3 + 2] + worldPts[i1 * 3 + 2] + worldPts[i2 * 3 + 2]) / 3;
        if (cz < 0) {
          if (frontLowersPivot && cy < frontCalSplitY) lowersTris.push(t);
          else steerTris.push(t);
        } else if (rearSwingarmPivot && cz > rearSplitZ) {
          rearTris.push(t);
        } else {
          frameTris.push(t);
        }
      }
    }

    attachTriSubset(data, steerTris, normalized, steerTurn, 'steer');
    if (frontLowersPivot) attachTriSubset(data, lowersTris, normalized, frontLowersPivot, 'lowers');
    if (rearSwingarmPivot) attachTriSubset(data, rearTris, normalized, rearSwingarmPivot, 'rear');
    attachTriSubset(data, frameTris, normalized, normalized, 'frame');

    const flexPart = buildCompactMesh(srcMesh, flexTris, worldPts, worldNorms, uvAttr, idxAttr, vertexWeights, vertexWeights);
    if (flexPart) {
      normalized.add(flexPart.mesh);
      if (flexPart.flexData) flexCables.push(flexPart.flexData);
    }

    srcMesh.parent?.remove(srcMesh);
  }
}

function buildRigFromNormalized(normalized: THREE.Group): CustomBikeRig | null {
  normalized.updateMatrixWorld(true);
  const frontWheelObj = findTopNamedNode(normalized, /wheel_?f/i);
  const rearWheelObj = findTopNamedNode(normalized, /wheel_?r/i);
  const forksObj = findTopNamedNode(normalized, /forks?/i);
  const headsetObj = findTopNamedNode(normalized, /headset/i);
  const drivetrainObj = findTopNamedNode(normalized, /drivetrain/i);
  const frameObj = findTopNamedNode(normalized, /frame/i);
  const damperObj = findTopNamedNode(normalized, /damper|shock/i);
  const brakesObj = findTopNamedNode(normalized, /brakes?/i);

  if (!frontWheelObj && !rearWheelObj && !forksObj && !headsetObj) {
    return null;
  }

  let wheelRadius = 0.375;
  let frontCenter = new THREE.Vector3(0, 0.378, -0.663);
  let rearCenter = new THREE.Vector3(0, 0.375, 0.655);
  let frontWheelPivot: THREE.Object3D | null = null;
  let rearWheelPivot: THREE.Object3D | null = null;

  if (frontWheelObj) {
    const fBox = new THREE.Box3().setFromObject(frontWheelObj);
    const fSize = new THREE.Vector3();
    fBox.getCenter(frontCenter);
    fBox.getSize(fSize);
    wheelRadius = Math.max(fSize.y, fSize.z) * 0.5;
    frontWheelPivot = new THREE.Group();
    frontWheelPivot.name = 'Rig Front Wheel Pivot';
    frontWheelPivot.position.copy(frontCenter);
    normalized.add(frontWheelPivot);
    frontWheelPivot.updateMatrixWorld(true);
    frontWheelPivot.attach(frontWheelObj);
  }

  if (rearWheelObj) {
    const rBox = new THREE.Box3().setFromObject(rearWheelObj);
    const rSize = new THREE.Vector3();
    rBox.getCenter(rearCenter);
    rBox.getSize(rSize);
    if (!frontWheelObj) wheelRadius = Math.max(rSize.y, rSize.z) * 0.5;
    rearWheelPivot = new THREE.Group();
    rearWheelPivot.name = 'Rig Rear Wheel Pivot';
    rearWheelPivot.position.copy(rearCenter);
    normalized.add(rearWheelPivot);
    rearWheelPivot.updateMatrixWorld(true);
    rearWheelPivot.attach(rearWheelObj);
  }

  const crankCenterLocal = new THREE.Vector3(0, 0.34, 0.085);
  if (drivetrainObj) {
    const dBox = new THREE.Box3().setFromObject(drivetrainObj);
    crankCenterLocal.set(0, (dBox.min.y + dBox.max.y) * 0.5, dBox.min.z + 0.12);
  }

  // Rear swingarm main pivot, rocker pivot, and telescoping rear damper rig
  let rearSwingarmPivot: THREE.Group | null = null;
  let rockerPivot: THREE.Group | null = null;
  let rearShockSlidePivot: THREE.Group | null = null;
  let chainPivot: THREE.Group | null = null;
  const shockSlideDir = new THREE.Vector3(0, 0.90, -0.44).normalize();
  const mainPivotPos = new THREE.Vector3(0, rearCenter.y + 0.04, Math.max(crankCenterLocal.z + 0.12, rearCenter.z - 0.44));
  let rearSwingarmArm = Math.max(0.32, rearCenter.z - mainPivotPos.z);

  if (frameObj && rearWheelPivot) {
    normalized.updateMatrixWorld(true);
    const frameMeshes: THREE.Mesh[] = [];
    frameObj.traverse(obj => {
      if (obj instanceof THREE.Mesh && obj.name !== 'ink hull') frameMeshes.push(obj);
    });

    // Check if the frame mesh contains distinct front triangle + rear swingarm components
    let mainFrameBox: ComponentBox | null = null;
    for (const m of frameMeshes) {
      if (!/frame$/i.test(String(m.userData.sourceMatName ?? ''))) continue;
      const d = extractWorldTriangles(m);
      if (!d) continue;
      const { compBoxes } = computeConnectedTriComponents(d);
      for (const box of compBoxes.values()) {
        if (box.minZ < -0.15 && box.maxY > 0.75) {
          mainFrameBox = box;
          break;
        }
      }
    }

    if (mainFrameBox) {
      const swingGroup = new THREE.Group();
      swingGroup.name = 'Rig Rear Swingarm Pivot';
      swingGroup.position.copy(mainPivotPos);
      normalized.add(swingGroup);

      const rockerGroup = new THREE.Group();
      rockerGroup.name = 'Rig Rocker Link Pivot';
      rockerGroup.position.set(0, mainPivotPos.y + 0.115, mainPivotPos.z - 0.045);
      normalized.add(rockerGroup);

      let movedRearParts = 0;
      let movedRockerParts = 0;

      for (const srcMesh of frameMeshes) {
        const data = extractWorldTriangles(srcMesh);
        if (!data) continue;
        const { triComp, compBoxes } = computeConnectedTriComponents(data);
        const frontTris: number[] = [];
        const rearTris: number[] = [];
        const rockerTris: number[] = [];

        for (let t = 0; t < data.triCount; t++) {
          const b = compBoxes.get(triComp[t])!;
          // Main front triangle spans forward of BB & up to headtube/seatpost
          if (b.minZ < -0.15 && b.maxY > 0.75) {
            frontTris.push(t);
          } else if (
            /frame/i.test(data.matName) &&
            b.minZ > -0.04 &&
            b.maxZ < mainPivotPos.z + 0.01 &&
            b.minY > mainPivotPos.y + 0.06 &&
            b.maxY < mainPivotPos.y + 0.22
          ) {
            rockerTris.push(t);
          } else if (b.cz > mainPivotPos.z + 0.025 && b.maxY < rearCenter.y + 0.34) {
            rearTris.push(t);
          } else {
            frontTris.push(t);
          }
        }

        if (rearTris.length > 0 || rockerTris.length > 0) {
          attachTriSubset(data, frontTris, normalized, normalized, 'front');
          if (attachTriSubset(data, rearTris, normalized, swingGroup, 'swingarm')) movedRearParts++;
          if (attachTriSubset(data, rockerTris, normalized, rockerGroup, 'rocker')) movedRockerParts++;
          srcMesh.parent?.remove(srcMesh);
        }
      }

      if (movedRearParts > 0) {
        normalized.updateMatrixWorld(true);
        swingGroup.attach(rearWheelPivot);
        rearSwingarmPivot = swingGroup;
        rearSwingarmArm = Math.max(0.32, rearCenter.z - mainPivotPos.z);
        if (movedRockerParts > 0) {
          rockerPivot = rockerGroup;
        } else {
          normalized.remove(rockerGroup);
        }
      } else {
        normalized.remove(swingGroup);
        normalized.remove(rockerGroup);
      }
    }
  }

  // Separate rear cassette/derailleur & chain from drivetrain so rear cassette rides on the swingarm
  if (drivetrainObj && rearSwingarmPivot) {
    normalized.updateMatrixWorld(true);
    const dtMeshes: THREE.Mesh[] = [];
    drivetrainObj.traverse(obj => {
      if (obj instanceof THREE.Mesh && obj.name !== 'ink hull') dtMeshes.push(obj);
    });
    for (const srcMesh of dtMeshes) {
      const data = extractWorldTriangles(srcMesh);
      if (!data) continue;
      if (/chain$/i.test(data.matName)) {
        const cPivot = new THREE.Group();
        cPivot.name = 'Rig Chain Pivot';
        cPivot.position.copy(crankCenterLocal);
        normalized.add(cPivot);
        normalized.updateMatrixWorld(true);
        cPivot.attach(srcMesh);
        chainPivot = cPivot;
        continue;
      }
      const { triComp, compBoxes } = computeConnectedTriComponents(data);
      const frontDtTris: number[] = [];
      const rearDtTris: number[] = [];
      for (let t = 0; t < data.triCount; t++) {
        const b = compBoxes.get(triComp[t])!;
        if (b.cz > mainPivotPos.z + 0.14) rearDtTris.push(t);
        else frontDtTris.push(t);
      }
      if (rearDtTris.length > 0 && frontDtTris.length > 0) {
        attachTriSubset(data, frontDtTris, normalized, normalized, 'crankset');
        attachTriSubset(data, rearDtTris, normalized, rearSwingarmPivot, 'cassette');
        srcMesh.parent?.remove(srcMesh);
      }
    }
  }

  // Rig telescoping rear shock lower body/coil into upper shock stanchion
  if (damperObj) {
    normalized.updateMatrixWorld(true);
    const shockMeshes: THREE.Mesh[] = [];
    damperObj.traverse(obj => {
      if (obj instanceof THREE.Mesh && obj.name !== 'ink hull') shockMeshes.push(obj);
    });
    const dBox = new THREE.Box3().setFromObject(damperObj);
    const dMidY = (dBox.min.y + dBox.max.y) * 0.5;
    const lowerMin = new THREE.Vector3(Infinity, Infinity, Infinity);
    const lowerMax = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
    const upperMin = new THREE.Vector3(Infinity, Infinity, Infinity);
    const upperMax = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
    const slideGroup = new THREE.Group();
    slideGroup.name = 'Rig Rear Shock Lower';
    normalized.add(slideGroup);
    let movedLower = 0;

    for (const srcMesh of shockMeshes) {
      const data = extractWorldTriangles(srcMesh);
      if (!data) continue;
      if (/kashima|sticker/i.test(data.matName)) continue;
      const { triComp, compBoxes } = computeConnectedTriComponents(data);
      const upperTris: number[] = [];
      const lowerTris: number[] = [];
      for (let t = 0; t < data.triCount; t++) {
        const b = compBoxes.get(triComp[t])!;
        if (b.cy < dMidY + 0.015) {
          lowerTris.push(t);
          lowerMin.min(new THREE.Vector3(b.minX, b.minY, b.minZ));
          lowerMax.max(new THREE.Vector3(b.maxX, b.maxY, b.maxZ));
        } else {
          upperTris.push(t);
          upperMin.min(new THREE.Vector3(b.minX, b.minY, b.minZ));
          upperMax.max(new THREE.Vector3(b.maxX, b.maxY, b.maxZ));
        }
      }
      if (lowerTris.length > 0 && upperTris.length > 0) {
        attachTriSubset(data, upperTris, normalized, normalized, 'shock_upper');
        if (attachTriSubset(data, lowerTris, normalized, slideGroup, 'shock_lower')) movedLower++;
        srcMesh.parent?.remove(srcMesh);
      }
    }

    if (movedLower > 0) {
      const lc = lowerMin.add(lowerMax).multiplyScalar(0.5);
      const uc = upperMin.add(upperMax).multiplyScalar(0.5);
      const dir = uc.sub(lc);
      if (dir.lengthSq() > 1e-4) shockSlideDir.copy(dir.normalize());
      rearShockSlidePivot = slideGroup;
    } else {
      normalized.remove(slideGroup);
    }
  }

  let steerPivot: THREE.Object3D | null = null;
  let frontLowersPivot: THREE.Group | null = null;
  let steerTilt = 0.474;
  const headPivotPos = new THREE.Vector3(0, 1.024, -0.278);
  let leftGripLocal = new THREE.Vector3(-0.375, 1.105, -0.246);
  let rightGripLocal = new THREE.Vector3(0.375, 1.105, -0.246);
  const flexCables: FlexCable[] = [];

  if (headsetObj || forksObj) {
    const headBox = headsetObj ? new THREE.Box3().setFromObject(headsetObj) : null;
    const forkBox = forksObj ? new THREE.Box3().setFromObject(forksObj) : null;
    if (headBox) {
      const hSize = new THREE.Vector3();
      const hCenter = new THREE.Vector3();
      headBox.getSize(hSize);
      headBox.getCenter(hCenter);
      headPivotPos.set(hCenter.x, headBox.min.y + hSize.y * 0.15, hCenter.z);
      const gripX = Math.max(0.34, hSize.x * 0.42);
      const gripY = headBox.min.y + hSize.y * 0.52;
      const gripZ = headBox.min.z + hSize.z * 0.72;
      leftGripLocal = new THREE.Vector3(-gripX, gripY, gripZ);
      rightGripLocal = new THREE.Vector3(gripX, gripY, gripZ);
    } else if (forkBox) {
      const fCenter = new THREE.Vector3();
      forkBox.getCenter(fCenter);
      headPivotPos.set(fCenter.x, forkBox.max.y - 0.03, forkBox.max.z - 0.02);
    }

    // Refine steerer pivot & tilt directly from frame headset cup + fork lower crown if present
    const upperCupCenter = frameObj
      ? getFilteredCentroid(
          frameObj,
          (p, m) => /details_glossy/i.test(String(m.userData.sourceMatName ?? '')) && Math.abs(p.x) < 0.035 && p.y > 0.96 && p.z < -0.2,
        )
      : null;
    const lowerCrownCenter = forksObj && forkBox
      ? getFilteredCentroid(
          forksObj,
          p => Math.abs(p.x) < 0.035 && p.y > forkBox.max.y - 0.22 && p.y < forkBox.max.y - 0.12,
        )
      : null;

    if (upperCupCenter && lowerCrownCenter) {
      headPivotPos.copy(upperCupCenter);
      const dy = Math.max(0.05, upperCupCenter.y - lowerCrownCenter.y);
      const dz = upperCupCenter.z - lowerCrownCenter.z;
      steerTilt = Math.atan2(dz, dy);
    } else {
      const forkOffset = 0.045;
      const dy = Math.max(0.2, headPivotPos.y - frontCenter.y);
      const dz = Math.max(0.05, headPivotPos.z - (frontCenter.z + forkOffset));
      steerTilt = Math.atan2(dz, dy);
    }

    const steerAxis = new THREE.Group();
    steerAxis.name = 'Rig Steer Axis';
    steerAxis.position.copy(headPivotPos);
    steerAxis.rotation.x = steerTilt;
    normalized.add(steerAxis);

    const steerTurn = new THREE.Group();
    steerTurn.name = 'Rig Steer Turn';
    steerAxis.add(steerTurn);
    normalized.updateMatrixWorld(true);

    const lowersGroup = new THREE.Group();
    lowersGroup.name = 'Rig Fork Lowers Slide';
    steerTurn.add(lowersGroup);
    steerTurn.updateMatrixWorld(true);

    const forkSplitY = forkBox ? forkBox.min.y + (forkBox.max.y - forkBox.min.y) * 0.65 : 0.78;
    let lowersAttached = 0;

    if (forksObj) {
      const forkMeshes: THREE.Mesh[] = [];
      forksObj.traverse(obj => {
        if (obj instanceof THREE.Mesh && obj.name !== 'ink hull') forkMeshes.push(obj);
      });
      for (const srcMesh of forkMeshes) {
        const data = extractWorldTriangles(srcMesh);
        if (!data) continue;
        if (/kashima/i.test(data.matName)) {
          // Gold upper stanchions stay fixed to crowns/chassis while lowers slide up over them
          steerTurn.attach(srcMesh);
          continue;
        }
        if (/sticker/i.test(data.matName)) {
          lowersGroup.attach(srcMesh);
          lowersAttached++;
          continue;
        }
        const { triComp, compBoxes } = computeConnectedTriComponents(data);
        const upperTris: number[] = [];
        const lowerTris: number[] = [];
        for (let t = 0; t < data.triCount; t++) {
          const b = compBoxes.get(triComp[t])!;
          if (b.maxY < forkSplitY) lowerTris.push(t);
          else upperTris.push(t);
        }
        if (lowerTris.length > 0 && upperTris.length > 0) {
          attachTriSubset(data, upperTris, normalized, steerTurn, 'crowns');
          if (attachTriSubset(data, lowerTris, normalized, lowersGroup, 'lowers')) lowersAttached++;
          srcMesh.parent?.remove(srcMesh);
        } else {
          steerTurn.attach(srcMesh);
        }
      }
    }

    if (headsetObj) steerTurn.attach(headsetObj);
    if (frontWheelPivot) {
      if (lowersAttached > 0) {
        lowersGroup.attach(frontWheelPivot);
        frontLowersPivot = lowersGroup;
      } else {
        steerTurn.attach(frontWheelPivot);
        steerTurn.remove(lowersGroup);
      }
    }
    if (brakesObj) {
      splitBrakeNode(
        brakesObj,
        normalized,
        steerTurn,
        frontLowersPivot,
        rearSwingarmPivot,
        forkSplitY,
        mainPivotPos.z + 0.14,
        flexCables,
      );
    }
    steerPivot = steerTurn;
  }

  // Align rider torso/helmet comfortably over modern DH reach when bars sit near z = -0.25
  const riderZShift = THREE.MathUtils.clamp((leftGripLocal.z + 0.405) * 0.85, -0.1, 0.16);

  return {
    frontWheelPivot,
    rearWheelPivot,
    steerPivot,
    frontLowersPivot,
    rearSwingarmPivot,
    rockerPivot,
    rearShockSlidePivot,
    chainPivot,
    rearSwingarmArm,
    shockSlideDir,
    frontWheelZ: frontCenter.z,
    rearWheelZ: rearCenter.z,
    wheelRadius: Math.max(0.25, wheelRadius),
    steerTilt,
    headPivotPos,
    leftGripLocal,
    rightGripLocal,
    crankCenterLocal,
    riderZShift,
    flexCables,
  };
}

/**
 * Build a clean articulated rig for the pre-split QEM Sur-Ron GLB (Frame / Forks / Wheel_F / Wheel_R).
 * Uses exact measured axle centers, steering head rake, grip positions, and fixed footpegs
 * without re-slicing the solid manifold geometry.
 */
function buildSurronRig(normalized: THREE.Group): CustomBikeRig {
  normalized.updateMatrixWorld(true);
  const frontWheelObj = findTopNamedNode(normalized, /wheel_?f/i);
  const rearWheelObj = findTopNamedNode(normalized, /wheel_?r/i);
  const forksObj = findTopNamedNode(normalized, /forks?/i);
  const frameObj = findTopNamedNode(normalized, /frame/i);

  // Move any stray rear mud-flap / guard triangles (r > 0.362 in the front-top quadrant) off Wheel_R back onto Frame
  // so they never spin around the rear wheel or poke out past the tire tread.
  if (rearWheelObj && frameObj) {
    normalized.updateMatrixWorld(true);
    const rwMeshes: THREE.Mesh[] = [];
    rearWheelObj.traverse(obj => {
      if (obj instanceof THREE.Mesh && obj.name !== 'ink hull') rwMeshes.push(obj);
    });
    const rCenterApprox = new THREE.Vector3(0, 0.368, 0.686);
    for (const srcMesh of rwMeshes) {
      const data = extractWorldTriangles(srcMesh);
      if (!data) continue;
      const keepTris: number[] = [];
      const moveTris: number[] = [];
      for (let t = 0; t < data.triCount; t++) {
        let maxR = 0;
        let avgY = 0;
        let avgZ = 0;
        for (let k = 0; k < 3; k++) {
          const vi = data.idxAttr ? data.idxAttr.getX(t * 3 + k) : t * 3 + k;
          const wy = data.worldPts[vi * 3 + 1];
          const wz = data.worldPts[vi * 3 + 2];
          avgY += wy;
          avgZ += wz;
          const r = Math.hypot(wy - rCenterApprox.y, wz - rCenterApprox.z);
          if (r > maxR) maxR = r;
        }
        avgY /= 3;
        avgZ /= 3;
        if (maxR > 0.362 && avgY > 0.51 && avgY < 0.67 && avgZ < 0.47) {
          moveTris.push(t);
        } else {
          keepTris.push(t);
        }
      }
      if (moveTris.length > 0 && keepTris.length > 0) {
        attachTriSubset(data, keepTris, normalized, rearWheelObj, 'tire');
        attachTriSubset(data, moveTris, normalized, frameObj, 'mudflap');
        srcMesh.parent?.remove(srcMesh);
      }
    }
  }

  const frontCenter = new THREE.Vector3(0, 0.355, -0.701);
  const rearCenter = new THREE.Vector3(0, 0.360, 0.684);
  let wheelRadius = 0.358;
  let frontWheelPivot: THREE.Object3D | null = null;
  let rearWheelPivot: THREE.Object3D | null = null;

  if (frontWheelObj) {
    const fBox = new THREE.Box3().setFromObject(frontWheelObj);
    const fSize = new THREE.Vector3();
    fBox.getCenter(frontCenter);
    fBox.getSize(fSize);
    wheelRadius = Math.max(fSize.y, fSize.z) * 0.5;
    frontWheelPivot = new THREE.Group();
    frontWheelPivot.name = 'Rig Front Wheel Pivot';
    frontWheelPivot.position.copy(frontCenter);
    normalized.add(frontWheelPivot);
    frontWheelPivot.updateMatrixWorld(true);
    frontWheelPivot.attach(frontWheelObj);
  }

  if (rearWheelObj) {
    const rBox = new THREE.Box3().setFromObject(rearWheelObj);
    const rSize = new THREE.Vector3();
    rBox.getCenter(rearCenter);
    rBox.getSize(rSize);
    if (!frontWheelObj) wheelRadius = Math.max(rSize.y, rSize.z) * 0.5;
    rearWheelPivot = new THREE.Group();
    rearWheelPivot.name = 'Rig Rear Wheel Pivot';
    rearWheelPivot.position.copy(rearCenter);
    normalized.add(rearWheelPivot);
    rearWheelPivot.updateMatrixWorld(true);
    rearWheelPivot.attach(rearWheelObj);
  }

  // Exact Sur-Ron steering head centerline & ~23.3° rake
  const headPivotPos = new THREE.Vector3(0, 1.045, -0.355);
  const steerTilt = 0.406;
  let steerPivot: THREE.Object3D | null = null;
  if (forksObj || frontWheelPivot) {
    const steerAxis = new THREE.Group();
    steerAxis.name = 'Rig Steer Axis';
    steerAxis.position.copy(headPivotPos);
    steerAxis.rotation.x = steerTilt;
    normalized.add(steerAxis);

    const steerTurn = new THREE.Group();
    steerTurn.name = 'Rig Steer Turn';
    steerAxis.add(steerTurn);
    normalized.updateMatrixWorld(true);

    if (forksObj) steerTurn.attach(forksObj);
    if (frontWheelPivot) steerTurn.attach(frontWheelPivot);
    steerPivot = steerTurn;
  }

  // Measure actual outer rubber grip tubes (not inner brake master cylinders / levers)
  let leftGripLocal = new THREE.Vector3(-0.495, 1.264, -0.260);
  let rightGripLocal = new THREE.Vector3(0.495, 1.264, -0.260);
  if (forksObj) {
    normalized.updateMatrixWorld(true);
    const leftPt = new THREE.Vector3();
    const rightPt = new THREE.Vector3();
    let lCnt = 0;
    let rCnt = 0;
    const p = new THREE.Vector3();
    forksObj.traverse(obj => {
      if (!(obj instanceof THREE.Mesh) || obj.name === 'ink hull') return;
      const pos = obj.geometry.getAttribute('position');
      if (!pos) return;
      for (let i = 0; i < pos.count; i++) {
        p.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld);
        if (p.y > 1.22 && Math.abs(p.x) > 0.44 && p.z > -0.32) {
          if (p.x < 0) { leftPt.add(p); lCnt++; }
          else { rightPt.add(p); rCnt++; }
        }
      }
    });
    if (lCnt > 0 && rCnt > 0) {
      const lx = THREE.MathUtils.clamp((Math.abs(leftPt.x / lCnt) + Math.abs(rightPt.x / rCnt)) * 0.5, 0.46, 0.52);
      const gy = (leftPt.y / lCnt + rightPt.y / rCnt) * 0.5;
      const gz = (leftPt.z / lCnt + rightPt.z / rCnt) * 0.5;
      leftGripLocal.set(-lx, gy, gz);
      rightGripLocal.set(lx, gy, gz);
    }
  }

  const crankCenterLocal = new THREE.Vector3(0, 0.39, 0.14);
  const riderZShift = THREE.MathUtils.clamp((leftGripLocal.z + 0.405) * 0.85, -0.1, 0.16);

  return {
    frontWheelPivot,
    rearWheelPivot,
    steerPivot,
    frontLowersPivot: null,
    rearSwingarmPivot: null,
    rockerPivot: null,
    rearShockSlidePivot: null,
    chainPivot: null,
    rearSwingarmArm: 0.48,
    shockSlideDir: new THREE.Vector3(0, 0.9, -0.44).normalize(),
    frontWheelZ: frontCenter.z,
    rearWheelZ: rearCenter.z,
    wheelRadius: Math.max(0.28, wheelRadius),
    steerTilt,
    headPivotPos,
    leftGripLocal,
    rightGripLocal,
    crankCenterLocal,
    riderZShift,
    flexCables: [],
    paintableMaterials: [], // Keep Sur-Ron stealth jet-black regardless of rider colorway
    fixedPegs: true,
  };
}

function normalizeModel(raw: THREE.Object3D, fileName = ''): { mount: THREE.Group; rig: CustomBikeRig | null } {
  const isSurron = /sur-?ron/i.test(fileName);
  raw.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(raw);
  if (box.isEmpty()) {
    throw new Error('The 3D file has no visible geometry.');
  }

  const size = new THREE.Vector3();
  box.getSize(size);

  // Align longest horizontal dimension with the Z-axis (forward/back)
  if (size.x > size.z * 1.15) {
    raw.rotation.y += Math.PI / 2;
    raw.updateMatrixWorld(true);
    box.setFromObject(raw);
    box.getSize(size);
  }

  const horizLength = Math.max(size.z, size.x, 0.001);
  const normScale = TARGET_BIKE_LENGTH / horizLength;
  raw.scale.multiplyScalar(normScale);
  raw.updateMatrixWorld(true);

  const scaledBox = new THREE.Box3().setFromObject(raw);
  const center = new THREE.Vector3();
  scaledBox.getCenter(center);

  raw.position.x -= center.x;
  raw.position.z -= center.z;
  raw.position.y -= scaledBox.min.y;
  raw.updateMatrixWorld(true);

  const normalized = new THREE.Group();
  normalized.name = 'Normalized Custom Bike';
  normalized.add(raw);

  // Collect meshes first so adding outline hull children never mutates the active traverse loop
  const meshes: THREE.Mesh[] = [];
  normalized.traverse(obj => {
    if (obj instanceof THREE.Mesh && obj.geometry && obj.name !== 'ink hull') {
      meshes.push(obj);
    }
  });
  if (meshes.length === 0) {
    throw new Error('The 3D file contains no renderable meshes.');
  }

  // Convert all materials to Sunbreak's 2-target MRT cel shader
  const materialCache = new Map<string, THREE.ShaderMaterial>();
  const paintableSet = new Set<THREE.ShaderMaterial>();
  for (const obj of meshes) {
    if (!obj.geometry.hasAttribute('normal')) {
      obj.geometry.computeVertexNormals();
    }
    if (!obj.geometry.hasAttribute('uv')) {
      const count = obj.geometry.getAttribute('position')?.count ?? 0;
      if (count > 0) {
        obj.geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
      }
    }

    const isPaintablePart = !isSurron && /(frame|paint|body|tank|fender|chassis)/i.test(obj.name);
    if (Array.isArray(obj.material)) {
      obj.userData.sourceMatName = obj.material[0]?.name ?? '';
      obj.material = obj.material.map(subMat => {
        const key = `${subMat.uuid}:${obj.geometry.hasAttribute('color')}:${isSurron ? obj.name : ''}`;
        let cel = materialCache.get(key);
        if (!cel) {
          if (isSurron) {
            const isWheel = /wheel/i.test(obj.name);
            cel = createTexturedMaterial(isWheel ? 0x101318 : 0x16191e, null, 'rubber', false, true);
            if (cel.uniforms.uReflect) cel.uniforms.uReflect.value = 0.0;
            if (cel.uniforms.uRim) cel.uniforms.uRim.value = 0.03;
            if (cel.uniforms.uSpec) cel.uniforms.uSpec.value = 0.0;
            if (cel.uniforms.uHatch) cel.uniforms.uHatch.value = 0.0;
          } else {
            cel = convertToCelMaterial(obj, subMat);
          }
          materialCache.set(key, cel);
        }
        const matLabel = `${obj.name} ${subMat.name ?? ''}`;
        if (!isSurron && (isPaintablePart || /(paint|frame|primary|accent)/i.test(matLabel)) && !/(tire|rubber|rotor|disc|spoke|chain|line|saddle)/i.test(matLabel) && cel.uniforms.uHasMap.value < 0.5) {
          paintableSet.add(cel);
        }
        return cel;
      });
    } else {
      const src = obj.material;
      obj.userData.sourceMatName = src?.name ?? '';
      const key = `${src?.uuid ?? 'none'}:${obj.geometry.hasAttribute('color')}:${isSurron ? obj.name : ''}`;
      let cel = materialCache.get(key);
      if (!cel) {
        if (isSurron) {
          const isWheel = /wheel/i.test(obj.name);
          cel = createTexturedMaterial(isWheel ? 0x101318 : 0x16191e, null, 'rubber', false, true);
          if (cel.uniforms.uReflect) cel.uniforms.uReflect.value = 0.0;
          if (cel.uniforms.uRim) cel.uniforms.uRim.value = 0.03;
          if (cel.uniforms.uSpec) cel.uniforms.uSpec.value = 0.0;
          if (cel.uniforms.uHatch) cel.uniforms.uHatch.value = 0.0;
        } else {
          cel = convertToCelMaterial(obj, src);
        }
        materialCache.set(key, cel);
      }
      const matLabel = `${obj.name} ${src?.name ?? ''}`;
      if (!isSurron && (isPaintablePart || /(paint|frame|primary|accent)/i.test(matLabel)) && !/(tire|rubber|rotor|disc|spoke|chain|line|saddle)/i.test(matLabel) && cel.uniforms.uHasMap.value < 0.5) {
        paintableSet.add(cel);
      }
      obj.material = cel;
    }
    if (isSurron) {
      obj.frustumCulled = false;
    }
  }

  const rig = isSurron ? buildSurronRig(normalized) : buildRigFromNormalized(normalized);
  if (rig && !isSurron) {
    rig.paintableMaterials = Array.from(paintableSet);
  }

  // Add cel ink outlines after rigging so separated suspension parts keep attached hulls
  // Skip inverted-hull outlines on Sur-Ron's dense 68k manifold; Sobel creases keep lines crisp without spoke spikes
  if (!isSurron) {
    const riggedMeshes: THREE.Mesh[] = [];
    normalized.traverse(obj => {
      if (obj instanceof THREE.Mesh && obj.geometry && obj.name !== 'ink hull') {
        riggedMeshes.push(obj);
      }
    });
    for (const obj of riggedMeshes) {
      const posAttr = obj.geometry.getAttribute('position');
      const skipOutline = /wheel|tire|drivetrain|chain|brake|line/i.test(obj.name);
      if (!skipOutline && posAttr && posAttr.count > 0 && posAttr.count < 24000) {
        addOutline(obj, 0.75);
      }
    }
  }

  const mount = new THREE.Group();
  mount.name = 'Custom Bike Mount';
  mount.add(normalized);
  return { mount, rig };
}

export function applyCustomBikeTransform(mount: THREE.Group, settings: CustomBikeSettings) {
  mount.rotation.y = settings.flipped ? Math.PI : 0;
  mount.scale.setScalar(settings.scale);
}

export async function parseBikeModelBuffer(
  fileName: string,
  buffer: ArrayBuffer,
): Promise<{ mount: THREE.Group; rig: CustomBikeRig | null }> {
  if (!buffer || buffer.byteLength === 0) {
    throw new Error('The 3D file is empty.');
  }
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  let rawObject: THREE.Object3D;

  if (ext === 'glb' || ext === 'gltf') {
    const loader = new GLTFLoader();
    loader.setDRACOLoader(getDracoLoader('wasm'));
    try {
      const gltf = await loader.parseAsync(buffer, '');
      rawObject = gltf.scene;
    } catch {
      const fallbackLoader = new GLTFLoader();
      fallbackLoader.setDRACOLoader(getDracoLoader('js'));
      const gltf = await fallbackLoader.parseAsync(buffer, '');
      rawObject = gltf.scene;
    }
  } else if (ext === 'obj') {
    const text = new TextDecoder().decode(buffer);
    const loader = new OBJLoader();
    rawObject = loader.parse(text);
  } else if (ext === 'fbx') {
    const loader = new FBXLoader();
    rawObject = loader.parse(buffer, '');
  } else {
    throw new Error('Unsupported format. Please drop a .glb, .gltf, .obj, or .fbx file.');
  }

  return normalizeModel(rawObject, fileName);
}

function clampBikeScale(scale: unknown): number {
  return typeof scale === 'number' && Number.isFinite(scale)
    ? THREE.MathUtils.clamp(scale, 0.5, 1.8)
    : 1;
}

export function readSelectedBikeStyle(): BuiltInBikeStyle {
  try {
    const raw = localStorage.getItem(BIKE_STYLE_KEY);
    return raw === 'surron' ? 'surron' : 'tues';
  } catch {
    return 'tues';
  }
}

export function saveSelectedBikeStyle(style: BuiltInBikeStyle): void {
  try {
    localStorage.setItem(BIKE_STYLE_KEY, style);
  } catch {
    // Ignore storage failures safely.
  }
}

function readDefaultBikeSettings(style: BuiltInBikeStyle = 'tues'): CustomBikeSettings {
  const defaults: CustomBikeSettings = { flipped: false, scale: 1, hideRider: false };
  try {
    const raw = localStorage.getItem(BUILTIN_BIKES[style].settingsKey);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<CustomBikeSettings>;
    return {
      flipped: Boolean(parsed.flipped),
      scale: clampBikeScale(parsed.scale),
      hideRider: Boolean(parsed.hideRider),
    };
  } catch {
    return defaults;
  }
}

export function saveDefaultBikeSettings(settings: CustomBikeSettings, style: BuiltInBikeStyle = 'tues'): void {
  try {
    localStorage.setItem(BUILTIN_BIKES[style].settingsKey, JSON.stringify({
      flipped: Boolean(settings.flipped),
      scale: clampBikeScale(settings.scale),
      hideRider: Boolean(settings.hideRider),
    }));
  } catch {
    // Ignore storage failures safely.
  }
}

async function fetchBuiltInBikeBuffer(style: BuiltInBikeStyle): Promise<ArrayBuffer> {
  const rel = BUILTIN_BIKES[style].relPath;
  const fullUrl = new URL(`${import.meta.env.BASE_URL}${rel}`, getAppBaseUrl()).href;
  const candidates = Array.from(new Set([fullUrl, rel, `./${rel}`]));
  let lastError: unknown = null;
  for (const url of candidates) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, { cache: attempt === 0 ? 'no-cache' : 'reload' });
        if (!res.ok) throw new Error(`Unable to fetch ${url} (${res.status})`);
        const buffer = await res.arrayBuffer();
        if (buffer.byteLength > 0) return buffer;
        throw new Error(`Empty response from ${url}`);
      } catch (err) {
        lastError = err;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Unable to fetch ${BUILTIN_BIKES[style].label} model`);
}

export async function loadBuiltInBike(style: BuiltInBikeStyle): Promise<LoadedCustomBike> {
  const meta = BUILTIN_BIKES[style];
  const buffer = await fetchBuiltInBikeBuffer(style);
  const { mount, rig } = await parseBikeModelBuffer(meta.fileName, buffer);
  const settings = readDefaultBikeSettings(style);
  applyCustomBikeTransform(mount, settings);
  return {
    fileName: meta.fileName,
    root: mount,
    settings,
    rig,
    isDefault: true,
    builtInStyle: style,
  };
}

export async function loadDefaultTuesBike(): Promise<LoadedCustomBike> {
  return loadBuiltInBike('tues');
}

export async function loadBikeFromFile(file: File): Promise<LoadedCustomBike> {
  const buffer = await file.arrayBuffer();
  const { mount, rig } = await parseBikeModelBuffer(file.name, buffer);
  const settings: CustomBikeSettings = {
    flipped: false,
    scale: 1,
    hideRider: false,
  };
  applyCustomBikeTransform(mount, settings);
  await saveCustomBike({
    id: RECORD_KEY,
    fileName: file.name,
    buffer,
    ...settings,
  });
  return { fileName: file.name, root: mount, settings, rig, isDefault: false };
}

function openGarageDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('IndexedDB open timeout'));
      }
    }, 1500);
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve(req.result);
      }
    };
    req.onerror = () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(req.error ?? new Error('Failed to open garage storage'));
      }
    };
  });
}

export async function saveCustomBike(record: StoredCustomBike): Promise<void> {
  try {
    const db = await openGarageDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Private browsing or quota errors shouldn't block riding the loaded bike in the current session.
  }
}

export async function updateStoredBikeSettings(settings: CustomBikeSettings): Promise<void> {
  try {
    const db = await openGarageDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const getReq = store.get(RECORD_KEY);
      getReq.onsuccess = () => {
        const existing = getReq.result as StoredCustomBike | undefined;
        if (existing) {
          store.put({ ...existing, ...settings });
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore storage failures safely.
  }
}

export async function loadSavedCustomBike(): Promise<LoadedCustomBike | null> {
  try {
    const db = await openGarageDB();
    const record = await new Promise<StoredCustomBike | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(RECORD_KEY);
      req.onsuccess = () => resolve(req.result as StoredCustomBike | undefined);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (!record) return null;
    const { mount, rig } = await parseBikeModelBuffer(record.fileName, record.buffer);
    const settings: CustomBikeSettings = {
      flipped: Boolean(record.flipped),
      scale: clampBikeScale(record.scale),
      hideRider: Boolean(record.hideRider),
    };
    applyCustomBikeTransform(mount, settings);
    return { fileName: record.fileName, root: mount, settings, rig, isDefault: false };
  } catch {
    return null;
  }
}

export async function clearSavedCustomBike(): Promise<void> {
  try {
    const db = await openGarageDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(RECORD_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore storage failures safely.
  }
}
