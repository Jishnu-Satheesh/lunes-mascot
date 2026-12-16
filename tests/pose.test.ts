/**
 * Unit parity tests: the TypeScript pose evaluator vs. the Blender reference samples.
 *
 * The reference file is produced by scripts/export_runtime_parity.py from the working copy of
 * the approved Animation 05 / Rig 04 scene. It contains, for 30 control poses, the evaluated
 * Blender world matrices, world-space bounds, sampled vertex positions and shape-key weights,
 * all converted to the runtime (Three.js) coordinate frame.
 *
 * This test rebuilds the exact runtime node hierarchy with Three.js math, applies evaluatePose
 * and the GLB morph targets, and compares matrices, weights, samples and bounds.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Group, Object3D } from 'three';
import {
  DEFAULT_REST, createRigPose, evaluatePose, type RigRest,
} from '../src/runtime/pose.ts';
import type { ComposedPose } from '../src/runtime/types.ts';

const here = new URL('.', import.meta.url);
const reference = JSON.parse(readFileSync(new URL('../evidence/parity-blender-reference.json', here), 'utf8'));
const rig = JSON.parse(readFileSync(new URL('../public/assets/lunes-rig-v1.json', here), 'utf8'));

interface AccessorData {
  values: Float32Array;
  count: number;
  itemSize: number;
}

interface GlbMesh {
  positions: Float32Array;
  targets: Float32Array[];
  targetNames: string[];
  indices: Uint16Array | Uint32Array;
  vertexCount: number;
}

function parseGlb(path: URL): Map<string, GlbMesh> {
  const buf = readFileSync(path);
  assert.equal(buf.readUInt32LE(0), 0x46546c67, 'GLB magic');
  assert.equal(buf.readUInt32LE(4), 2, 'GLB version');
  const jsonLength = buf.readUInt32LE(12);
  const json = JSON.parse(buf.subarray(20, 20 + jsonLength).toString('utf8'));
  const binOffset = 20 + jsonLength + 8;
  const bin = buf.subarray(binOffset, binOffset + buf.readUInt32LE(20 + jsonLength));

  const componentSize: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
  const typeSize: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

  const readAccessor = (index: number): AccessorData => {
    const acc = json.accessors[index];
    const view = json.bufferViews[acc.bufferView];
    const itemSize = typeSize[acc.type];
    const compSize = componentSize[acc.componentType];
    const stride = view.byteStride ?? itemSize * compSize;
    const start = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    const out = new Float32Array(acc.count * itemSize);
    for (let i = 0; i < acc.count; i++) {
      for (let c = 0; c < itemSize; c++) {
        const off = start + i * stride + c * compSize;
        let value: number;
        switch (acc.componentType) {
          case 5126: value = bin.readFloatLE(off); break;
          case 5122: value = bin.readInt16LE(off) / (acc.normalized ? 32767 : 1); break;
          case 5123: value = bin.readUInt16LE(off) / (acc.normalized ? 65535 : 1); break;
          case 5125: value = bin.readUInt32LE(off) / (acc.normalized ? 4294967295 : 1); break;
          case 5121: value = bin.readUInt8(off) / (acc.normalized ? 255 : 1); break;
          case 5120: value = bin.readInt8(off) / (acc.normalized ? 127 : 1); break;
          default: throw new Error(`Unsupported componentType ${acc.componentType}`);
        }
        out[i * itemSize + c] = value;
      }
    }
    return { values: out, count: acc.count, itemSize };
  };

  const meshes = new Map<string, GlbMesh>();
  for (const node of json.nodes) {
    if (node.mesh === undefined) continue;
    const meshDef = json.meshes[node.mesh];
    const primitive = meshDef.primitives[0];
    const pos = readAccessor(primitive.attributes.POSITION);
    const idxAcc = json.accessors[primitive.indices];
    const idx = idxAcc.componentType === 5123
      ? Uint16Array.from(readAccessor(primitive.indices).values)
      : Uint32Array.from(readAccessor(primitive.indices).values);
    const targets = (primitive.targets ?? []).map((t: { POSITION: number }) => readAccessor(t.POSITION).values);
    const targetNames: string[] = meshDef.extras?.targetNames ?? [];
    meshes.set(node.name, {
      positions: pos.values, targets, targetNames, indices: idx, vertexCount: pos.count,
    });
  }
  return meshes;
}

const glb = parseGlb(new URL('../public/assets/lunes-mascot-v1.glb', here));
const rest: RigRest = {
  ground: rig.rest.ground,
  bodyCenter: rig.rest.bodyCenter,
  eyeSocketL: rig.rest.eyeSocketL,
  eyeSocketR: rig.rest.eyeSocketR,
  ring: rig.rest.ring,
  cordOffset: rig.rest.cordOffset,
};

interface RigObjects {
  root: Group;
  pivot: Group;
  frame: Group;
  body: Object3D;
  socketL: Group;
  socketR: Group;
  ring: Group;
  cord: Object3D;
  eyes: Record<string, Object3D>;
}

function buildRig(): RigObjects {
  const root = new Group();
  const pivot = new Group();
  pivot.position.y = rest.ground;
  root.add(pivot);
  const frame = new Group();
  pivot.add(frame);
  const body = new Object3D();
  frame.add(body);
  const socketL = new Group();
  const socketR = new Group();
  frame.add(socketL, socketR);
  const ring = new Group();
  frame.add(ring);
  const cord = new Object3D();
  ring.add(cord);
  const eyes: Record<string, Object3D> = {};
  for (const name of ['Eye_L', 'Eye_R', 'UpperLidL', 'LowerLidL', 'UpperLidR', 'LowerLidR']) {
    const obj = new Object3D();
    if (name.endsWith('L')) socketL.add(obj); else socketR.add(obj);
    eyes[name] = obj;
  }
  eyes.Body = body;
  eyes.Monocle_Ring = ring;
  eyes.Monocle_Cord = cord;
  return { root, pivot, frame, body, socketL, socketR, ring, cord, eyes };
}

function applyPose(rigObjects: RigObjects, pose: ComposedPose): void {
  const p = evaluatePose(pose, createRigPose(), rest);
  rigObjects.root.position.y = p.rootY;
  rigObjects.pivot.quaternion.set(p.pivotQuat[0], p.pivotQuat[1], p.pivotQuat[2], p.pivotQuat[3]);
  rigObjects.frame.position.y = p.bodyAnchorsY;
  rigObjects.body.scale.set(p.bodySx, p.bodySy, p.bodySz);
  rigObjects.socketL.position.set(p.socketL.x, p.socketL.y, p.socketL.z);
  rigObjects.socketL.scale.set(p.socketL.sx, p.socketL.sy, p.socketL.sz);
  rigObjects.socketR.position.set(p.socketR.x, p.socketR.y, p.socketR.z);
  rigObjects.socketR.scale.set(p.socketR.sx, p.socketR.sy, p.socketR.sz);
  rigObjects.ring.position.set(p.ring.x, p.ring.y, p.ring.z);
  rigObjects.cord.position.set(p.cord.x, p.cord.y, p.cord.z);
  rigObjects.root.updateMatrixWorld(true);
  (rigObjects as RigObjects & { pose?: typeof p }).pose = p;
}

/** Runtime morph weight for a part/target name, mirroring pose.ts output. */
function weightFor(part: string, name: string, pose: ComposedPose, p: ReturnType<typeof evaluatePose>): number {
  if (part.startsWith('UpperLid') || part.startsWith('LowerLid')) {
    const isLeft = part.endsWith('L');
    const k = Number(name.replace('roll', ''));
    return (isLeft ? p.lidL : p.lidR)[k - 1] ?? 0;
  }
  if (part === 'Monocle_Cord') {
    const weights = p.cordMorphs;
    const mapping: Record<string, number> = {
      squashStretch_neg: 0, squashStretch_pos: 1, breath_neg: 2, breath_pos: 3,
      cordBendX_neg: 4, cordBendX_pos: 5, cordBendY_neg: 6, cordBendY_pos: 7,
    };
    const index = mapping[name];
    return index === undefined ? 0 : weights[index];
  }
  return 0;
}

function morphedVertices(part: string, mesh: GlbMesh, pose: ComposedPose, p: ReturnType<typeof evaluatePose>): Float32Array {
  const out = Float32Array.from(mesh.positions);
  const count = mesh.vertexCount;
  for (let t = 0; t < mesh.targets.length; t++) {
    const name = mesh.targetNames[t];
    const w = weightFor(part, name, pose, p);
    if (Math.abs(w) < 1e-9) continue;
    const target = mesh.targets[t];
    for (let i = 0; i < count * 3; i++) out[i] += target[i] * w;
  }
  return out;
}

function runtimeMatrixRowMajor(m: number[]): number[] {
  // Three Matrix4.elements is column-major; reference matrices are row-major.
  return [
    m[0], m[4], m[8], m[12],
    m[1], m[5], m[9], m[13],
    m[2], m[6], m[10], m[14],
    m[3], m[7], m[11], m[15],
  ];
}

const POSE_NAMES = Object.keys(reference.poses);
assert.ok(POSE_NAMES.length >= 30, 'reference must contain at least 30 poses');

test('reference covers 30 poses and 9 parts', () => {
  assert.equal(POSE_NAMES.length, 30);
  for (const name of POSE_NAMES) {
    assert.deepEqual(Object.keys(reference.poses[name].parts).sort(), [
      'Body', 'Eye_L', 'Eye_R', 'LowerLidL', 'LowerLidR', 'Monocle_Cord', 'Monocle_Ring', 'UpperLidL', 'UpperLidR',
    ]);
  }
});

test('pose evaluator matches Blender world matrices for every pose/part', () => {
  let maxError = 0;
  let worst = '';
  for (const poseName of POSE_NAMES) {
    const entry = reference.poses[poseName];
    const pose = { ...entry.controls, rootZ: entry.rootZ } as ComposedPose;
    const rigObjects = buildRig();
    applyPose(rigObjects, pose);
    const p = (rigObjects as RigObjects & { pose: ReturnType<typeof evaluatePose> }).pose;
    for (const [part, partRef] of Object.entries(entry.parts) as [string, any][]) {
      const obj = rigObjects.eyes[part];
      const expected = partRef.worldMatrix as number[];
      const actual = runtimeMatrixRowMajor(Array.from(obj.matrixWorld.elements));
      for (let i = 0; i < 16; i++) {
        const err = Math.abs(actual[i] - expected[i]);
        if (err > maxError) { maxError = err; worst = `${poseName}/${part}[${i}]`; }
      }
    }
  }
  assert.ok(maxError < 2e-5, `world matrix max abs error ${maxError} at ${worst}`);
});

test('morph target weights match Blender evaluated shape keys', () => {
  let maxError = 0;
  let worst = '';
  for (const poseName of POSE_NAMES) {
    const entry = reference.poses[poseName];
    const pose = { ...entry.controls, rootZ: entry.rootZ } as ComposedPose;
    const p = evaluatePose(pose, createRigPose(), rest);
    for (const [part, partRef] of Object.entries(entry.parts) as [string, any][]) {
      for (const [name, expected] of Object.entries(partRef.morphWeights as Record<string, number>)) {
        const actual = weightFor(part, name, pose, p);
        const err = Math.abs(actual - expected);
        if (err > maxError) { maxError = err; worst = `${poseName}/${part}/${name}`; }
      }
    }
  }
  assert.ok(maxError < 1e-6, `morph weight max abs error ${maxError} at ${worst}`);
});

test('sampled world-space vertices match Blender within GLB quantization tolerance', () => {
  let maxError = 0;
  let worst = '';
  const sampleIndices = reference.sampleIndices as Record<string, number[]>;
  for (const poseName of POSE_NAMES) {
    const entry = reference.poses[poseName];
    const pose = { ...entry.controls, rootZ: entry.rootZ } as ComposedPose;
    const rigObjects = buildRig();
    applyPose(rigObjects, pose);
    const p = (rigObjects as RigObjects & { pose: ReturnType<typeof evaluatePose> }).pose;
    for (const [part, partRef] of Object.entries(entry.parts) as [string, any][]) {
      const mesh = glb.get(part);
      if (!mesh) throw new Error(`GLB mesh ${part} missing`);
      const verts = morphedVertices(part, mesh, pose, p);
      const obj = rigObjects.eyes[part];
      const m = obj.matrixWorld;
      const idx = sampleIndices[part];
      partRef.samples.forEach((expected: number[], si: number) => {
        const vi = idx[si] ?? si;
        const x = verts[vi * 3], y = verts[vi * 3 + 1], z = verts[vi * 3 + 2];
        const actual = [0, 1, 2].map((row) =>
          m.elements[row] * x + m.elements[4 + row] * y + m.elements[8 + row] * z + m.elements[12 + row]);
        for (let c = 0; c < 3; c++) {
          const err = Math.abs(actual[c] - expected[c]);
          if (err > maxError) { maxError = err; worst = `${poseName}/${part}#${vi}[${c}]`; }
        }
      });
    }
  }
  assert.ok(maxError < 6e-4, `sampled vertex max abs error ${maxError} at ${worst}`);
});

test('world bounds match Blender within quantization tolerance', () => {
  let maxError = 0;
  let worst = '';
  for (const poseName of POSE_NAMES) {
    const entry = reference.poses[poseName];
    const pose = { ...entry.controls, rootZ: entry.rootZ } as ComposedPose;
    const rigObjects = buildRig();
    applyPose(rigObjects, pose);
    const p = (rigObjects as RigObjects & { pose: ReturnType<typeof evaluatePose> }).pose;
    for (const [part, partRef] of Object.entries(entry.parts) as [string, any][]) {
      const mesh = glb.get(part);
      if (!mesh) throw new Error(`GLB mesh ${part} missing`);
      const verts = morphedVertices(part, mesh, pose, p);
      const m = rigObjects.eyes[part].matrixWorld;
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (let vi = 0; vi < mesh.vertexCount; vi++) {
        const x = verts[vi * 3], y = verts[vi * 3 + 1], z = verts[vi * 3 + 2];
        for (let row = 0; row < 3; row++) {
          const v = m.elements[row] * x + m.elements[4 + row] * y + m.elements[8 + row] * z + m.elements[12 + row];
          if (v < min[row]) min[row] = v;
          if (v > max[row]) max[row] = v;
        }
      }
      for (let c = 0; c < 3; c++) {
        const errMin = Math.abs(min[c] - partRef.boundsMin[c]);
        const errMax = Math.abs(max[c] - partRef.boundsMax[c]);
        if (errMin > maxError) { maxError = errMin; worst = `${poseName}/${part}/min[${c}]`; }
        if (errMax > maxError) { maxError = errMax; worst = `${poseName}/${part}/max[${c}]`; }
      }
    }
  }
  assert.ok(maxError < 6e-4, `world bounds max abs error ${maxError} at ${worst}`);
});

test('GLB morph targets, indices and vertex counts match the rig manifest', () => {
  for (const [name, spec] of Object.entries(rig.geometry.meshes) as [string, any][]) {
    const mesh = glb.get(name);
    if (!mesh) throw new Error(`mesh ${name} missing`);
    assert.equal(mesh.vertexCount, spec.vertices, `${name} vertex count`);
    assert.equal(mesh.indices.length / 3, spec.triangles, `${name} triangle count`);
    assert.deepEqual(mesh.targetNames, spec.morphTargets, `${name} morph target names`);
  }
});

test('rest pose is identity in the runtime frame', () => {
  const pose: ComposedPose = {
    lookX: 0, lookY: 0, eyeOffsetLX: 0, eyeOffsetLY: 0, eyeOffsetRX: 0, eyeOffsetRY: 0,
    blinkL: 0, blinkR: 0, alertness: 0, breath: 0, squashStretch: 0, tilt: 0, turn: 0,
    monocleFollow: 0, cordBendX: 0, cordBendY: 0, rootZ: 0,
  };
  const rigObjects = buildRig();
  applyPose(rigObjects, pose);
  const body = rigObjects.body.matrixWorld.elements;
  assert.ok(Math.abs(body[0] - 1) < 1e-9 && Math.abs(body[5] - 1) < 1e-9 && Math.abs(body[10] - 1) < 1e-9);
  const eye = rigObjects.eyes.Eye_L.matrixWorld.elements;
  assert.ok(Math.abs(eye[12] - rest.eyeSocketL[0]) < 1e-9);
  assert.ok(Math.abs(eye[13] - rest.eyeSocketL[2]) < 1e-9);
  assert.ok(Math.abs(eye[14] + rest.eyeSocketL[1]) < 1e-9);
  assert.equal(DEFAULT_REST.ground, rest.ground);
});
