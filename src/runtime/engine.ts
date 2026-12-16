/**
 * Three.js rendering engine for the LUNES mascot.
 *
 * The engine is deliberately small: one orthographic camera matching the approved Blender
 * review camera, three studio lights, nine meshes (one shared material per look role) and
 * a node hierarchy mirroring Rig 04. It knows nothing about DOM lifecycle, pointer events,
 * clip timing or fallbacks; MascotRuntime owns those concerns.
 */

import {
  DirectionalLight, Group, HemisphereLight, Mesh, NoToneMapping, OrthographicCamera,
  PCFShadowMap, Scene, SRGBColorSpace, SpotLight, Vector3, WebGLRenderer,
} from 'three';
import type { Material, Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { ASSETS, VIEW } from './constants.ts';
import { createStudioMaterials, type StudioMaterials } from './materials.ts';
import type { RigPose } from './pose.ts';
import type { ClipPack, RigManifest } from './types.ts';

export interface EngineOptions {
  /** Shadow map resolution for the key light. Optimised default 1024, baseline 2048. */
  shadowMapSize?: number;
  antialias?: boolean;
  /** Optional studio light gain (used only by calibration tooling). */
  lightGain?: number;
}

export interface RendererInfoSnapshot {
  drawCalls: number;
  triangles: number;
  geometries: number;
  textures: number;
  programs: number;
  gpuRenderer: string;
  glVersion: string;
}

export interface LoadedAssets {
  rig: RigManifest;
  clips: ClipPack;
}

interface CharacterNodes {
  root: Group;
  pivot: Group;
  frame: Group;
  body: Mesh;
  socketL: Group;
  socketR: Group;
  ring: Group;
  cord: Mesh;
  upperLidL: Mesh;
  lowerLidL: Mesh;
  upperLidR: Mesh;
  lowerLidR: Mesh;
  meshes: Mesh[];
  morphNames: Record<string, string[]>;
}

export function isWebGL2Supported(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2');
    if (!gl) return false;
    const lose = gl.getExtension('WEBGL_lose_context');
    lose?.loseContext();
    return true;
  } catch {
    return false;
  }
}

export function joinUrl(base: string, file: string): string {
  return `${base.replace(/\/+$/, '')}/${file.replace(/^\/+/, '')}`;
}

export class MascotEngine {
  readonly canvas: HTMLCanvasElement;
  readonly renderer: WebGLRenderer;
  readonly scene = new Scene();
  readonly camera: OrthographicCamera;
  materials!: StudioMaterials;

  private keyLight!: SpotLight;
  private fillLight!: DirectionalLight;
  private rimLight!: DirectionalLight;
  private hemiLight!: HemisphereLight;
  private character: CharacterNodes | null = null;
  private assetBase = './assets';
  private gpuRenderer = '';
  private glVersion = 'WebGL2';
  private disposed = false;
  private shadowMapSize: number;
  private lightGain: number;

  constructor(canvas: HTMLCanvasElement, options: EngineOptions = {}) {
    this.canvas = canvas;
    this.shadowMapSize = options.shadowMapSize ?? 1024;
    this.lightGain = options.lightGain ?? 1;
    this.renderer = new WebGLRenderer({
      canvas,
      antialias: options.antialias ?? true,
      alpha: true,
      premultipliedAlpha: true,
      powerPreference: 'high-performance',
      failIfMajorPerformanceCaveat: false,
    });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.toneMapping = NoToneMapping;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFShadowMap;
    this.renderer.info.autoReset = true;

    this.camera = new OrthographicCamera(
      -VIEW.orthoScale / 2, VIEW.orthoScale / 2, VIEW.orthoScale / 2, -VIEW.orthoScale / 2,
      0.1, 20,
    );
    this.camera.position.set(0, 0, VIEW.cameraZ);
    this.camera.lookAt(0, 0, 0);

    this.createLights();
    this.readGpuInfo();
  }

  // -------------------------------------------------------------------------
  // Studio lighting (Blender key / fill / rim, converted to runtime coordinates)

  private createLights(): void {
    const g = this.lightGain;
    // Blender: Key (-3, -3.6, 3.6) -> runtime (-3, 3.6, 3.6); upper-left front.
    this.keyLight = new SpotLight(0xffffff, 76 * g, 30, 0.55, 0.9, 2);
    this.keyLight.position.set(-3, 3.6, 3.6);
    this.keyLight.target.position.set(0, 0.05, 0);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(this.shadowMapSize, this.shadowMapSize);
    this.keyLight.shadow.camera.near = 1.5;
    this.keyLight.shadow.camera.far = 14;
    this.keyLight.shadow.bias = -0.0006;
    this.keyLight.shadow.normalBias = 0.012;
    this.keyLight.shadow.radius = 3;
    this.scene.add(this.keyLight, this.keyLight.target);

    // Blender: Fill (2, -4, -1.4) -> runtime (2, -1.4, 4), nudged right/lower for the
    // runtime point-light studio so the broad Blender area fill matches calibrated colours.
    this.fillLight = new DirectionalLight(0xffffff, 1.7 * g);
    this.fillLight.position.set(2.6, -2.4, 3.4);
    this.fillLight.target.position.set(0, 0, 0);
    this.scene.add(this.fillLight, this.fillLight.target);

    // Blender: Rim (3, 2, 3) -> runtime (3, 3, -2); upper right behind.
    this.rimLight = new DirectionalLight(0xfff6ee, 0.45 * g);
    this.rimLight.position.set(3, 3, -2);
    this.rimLight.target.position.set(0, 0, 0);
    this.scene.add(this.rimLight, this.rimLight.target);

    // The Blender world is a dim neutral environment (0.05); a small hemisphere stands in.
    this.hemiLight = new HemisphereLight(0xffffff, 0xb9a89c, 0.8 * g);
    this.hemiLight.position.set(0, 3, 2);
    this.scene.add(this.hemiLight);
  }

  private readGpuInfo(): void {
    try {
      const gl = this.renderer.getContext();
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      this.gpuRenderer = ext
        ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL))
        : String(gl.getParameter(gl.RENDERER));
      this.glVersion = String(gl.getParameter(gl.VERSION));
    } catch {
      this.gpuRenderer = 'unknown';
    }
  }

  // -------------------------------------------------------------------------
  // Assets & character hierarchy

  async loadAssets(baseUrl: string): Promise<LoadedAssets> {
    this.assetBase = baseUrl;
    const rigUrl = joinUrl(baseUrl, ASSETS.rig);
    const rigResponse = await fetch(rigUrl);
    if (!rigResponse.ok) throw new Error(`Rig manifest request failed (${rigResponse.status})`);
    const rig = (await rigResponse.json()) as RigManifest;
    if (!rig || rig.version !== 1 || !rig.geometry || !rig.source) {
      throw new Error('Rig manifest has an unexpected shape');
    }
    const clipsUrl = joinUrl(baseUrl, ASSETS.clips);
    const clipsResponse = await fetch(clipsUrl);
    if (!clipsResponse.ok) throw new Error(`Clip pack request failed (${clipsResponse.status})`);
    const clips = (await clipsResponse.json()) as ClipPack;
    if (!clips || !Array.isArray(clips.clips) || clips.clips.length === 0) {
      throw new Error('Clip pack has an unexpected shape');
    }
    // Materials are data-driven from the rig manifest (loaded before geometry).
    this.materials = createStudioMaterials(rig);
    const glbUrl = joinUrl(baseUrl, rig.asset || ASSETS.glb);
    const loader = new GLTFLoader();
    const gltf = await loader.loadAsync(glbUrl);
    try {
      this.buildCharacter(gltf.scene, rig);
    } catch (err) {
      this.disposeObject(gltf.scene);
      throw err;
    }
    return { rig, clips };
  }

  private buildCharacter(gltfScene: Object3D, rig: RigManifest): void {
    const required = [
      'Body', 'Eye_L', 'Eye_R', 'Monocle_Ring', 'Monocle_Cord',
      'UpperLidL', 'LowerLidL', 'UpperLidR', 'LowerLidR',
    ];
    const meshes: Record<string, Mesh> = {};
    const morphNames: Record<string, string[]> = {};
    let triangles = 0;
    let vertices = 0;
    for (const name of required) {
      const found = gltfScene.getObjectByName(name);
      if (!found || !(found as Mesh).isMesh) throw new Error(`Missing runtime mesh: ${name}`);
      const mesh = found as Mesh;
      mesh.removeFromParent();
      mesh.position.set(0, 0, 0);
      mesh.quaternion.identity();
      mesh.scale.set(1, 1, 1);
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = true;
      const role = rig.geometry.meshes[name]?.role ?? 'clay';
      const material = this.materials[role as keyof StudioMaterials] ?? this.materials.clay;
      mesh.material = material;
      const pos = mesh.geometry.getAttribute('position');
      vertices += pos.count;
      triangles += mesh.geometry.index ? mesh.geometry.index.count / 3 : pos.count / 3;
      morphNames[name] = mesh.morphTargetDictionary
        ? Object.keys(mesh.morphTargetDictionary).sort((a, b) =>
          (mesh.morphTargetDictionary![a] ?? 0) - (mesh.morphTargetDictionary![b] ?? 0))
        : [];
      meshes[name] = mesh;
    }
    // Contract checks against the exported manifest.
    if (triangles !== rig.geometry.triangles) {
      throw new Error(`Triangle contract mismatch: ${triangles} vs ${rig.geometry.triangles}`);
    }
    if (vertices !== rig.geometry.vertices) {
      throw new Error(`Vertex contract mismatch: ${vertices} vs ${rig.geometry.vertices}`);
    }
    for (const lid of ['UpperLidL', 'LowerLidL', 'UpperLidR', 'LowerLidR']) {
      if ((meshes[lid].morphTargetInfluences?.length ?? 0) !== 8) {
        throw new Error(`${lid} does not expose 8 lid morph targets`);
      }
    }
    if ((meshes.Monocle_Cord.morphTargetInfluences?.length ?? 0) !== 8) {
      throw new Error('Monocle_Cord does not expose 8 morph targets');
    }

    // Hierarchy: ROOT -> GROUND_PIVOT (tilt*turn) -> Body and anchors -> parts.
    const root = new Group();
    root.name = 'LUNES_ROOT';
    const pivot = new Group();
    pivot.name = 'GROUND_PIVOT';
    pivot.position.y = rig.rest.ground;
    root.add(pivot);
    const frame = new Group();
    frame.name = 'BodyAndAnchors';
    pivot.add(frame);

    const body = meshes.Body;
    frame.add(body);

    const socketL = new Group();
    socketL.name = 'EyeSocketL';
    socketL.add(meshes.Eye_L, meshes.UpperLidL, meshes.LowerLidL);
    frame.add(socketL);

    const socketR = new Group();
    socketR.name = 'EyeSocketR';
    socketR.add(meshes.Eye_R, meshes.UpperLidR, meshes.LowerLidR);
    frame.add(socketR);

    const ring = new Group();
    ring.name = 'MonocleRing';
    ring.add(meshes.Monocle_Ring);
    const cord = meshes.Monocle_Cord;
    // Cord local offset in runtime frame (x, z, -y) from Blender rest offset.
    cord.position.set(rig.rest.cordOffset[0], rig.rest.cordOffset[2], -rig.rest.cordOffset[1]);
    ring.add(cord);
    frame.add(ring);

    this.scene.add(root);
    this.character = {
      root, pivot, frame, body, socketL, socketR, ring, cord,
      upperLidL: meshes.UpperLidL, lowerLidL: meshes.LowerLidL,
      upperLidR: meshes.UpperLidR, lowerLidR: meshes.LowerLidR,
      meshes: Object.values(meshes),
      morphNames,
    };
  }

  applyPose(pose: RigPose): void {
    const c = this.character;
    if (!c) return;
    c.root.position.y = pose.rootY;
    const q = pose.pivotQuat;
    c.pivot.quaternion.set(q[0], q[1], q[2], q[3]);
    c.frame.position.y = pose.bodyAnchorsY;
    c.body.scale.set(pose.bodySx, pose.bodySy, pose.bodySz);
    c.socketL.position.set(pose.socketL.x, pose.socketL.y, pose.socketL.z);
    c.socketL.scale.set(pose.socketL.sx, pose.socketL.sy, pose.socketL.sz);
    c.socketR.position.set(pose.socketR.x, pose.socketR.y, pose.socketR.z);
    c.socketR.scale.set(pose.socketR.sx, pose.socketR.sy, pose.socketR.sz);
    c.ring.position.set(pose.ring.x, pose.ring.y, pose.ring.z);
    c.cord.position.set(pose.cord.x, pose.cord.y, pose.cord.z);
    const l = pose.lidL, r = pose.lidR, cordMorphs = pose.cordMorphs;
    for (let k = 0; k < 8; k++) {
      c.upperLidL.morphTargetInfluences![k] = l[k];
      c.lowerLidL.morphTargetInfluences![k] = l[k];
      c.upperLidR.morphTargetInfluences![k] = r[k];
      c.lowerLidR.morphTargetInfluences![k] = r[k];
      c.cord.morphTargetInfluences![k] = cordMorphs[k];
    }
  }

  /** Direct node access for parity tests / evidence tooling. */
  getCharacterNodes(): Readonly<Record<string, Object3D>> | null {
    const c = this.character;
    if (!c) return null;
    return {
      ROOT: c.root, GROUND_PIVOT: c.pivot, BodyAndAnchors: c.frame, Body: c.body,
      EyeSocketL: c.socketL, EyeSocketR: c.socketR, MonocleRing: c.ring,
      Eye_L: c.socketL.children[0], Eye_R: c.socketR.children[0],
      UpperLidL: c.upperLidL, LowerLidL: c.lowerLidL,
      UpperLidR: c.upperLidR, LowerLidR: c.lowerLidR,
      Monocle_Cord: c.cord,
    };
  }

  getMesh(name: string): Mesh | null {
    const c = this.character;
    if (!c) return null;
    return c.meshes.find((m) => m.name === name) ?? null;
  }

  setShadowMapSize(size: number): void {
    this.shadowMapSize = size;
    if (this.keyLight) {
      this.keyLight.shadow.mapSize.set(size, size);
      this.keyLight.shadow.map?.dispose();
      this.keyLight.shadow.map = null as unknown as typeof this.keyLight.shadow.map;
      this.keyLight.shadow.needsUpdate = true;
    }
  }

  // -------------------------------------------------------------------------
  // Sizing & rendering

  resize(cssWidth: number, cssHeight: number, pixelRatio: number): void {
    const w = Math.max(1, cssWidth);
    const h = Math.max(1, cssHeight);
    this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setSize(w, h, false);
    const aspect = w / h;
    const half = VIEW.orthoScale / 2;
    if (aspect >= 1) {
      this.camera.left = -half * aspect;
      this.camera.right = half * aspect;
      this.camera.top = half;
      this.camera.bottom = -half;
    } else {
      this.camera.left = -half;
      this.camera.right = half;
      this.camera.top = half / aspect;
      this.camera.bottom = -half / aspect;
    }
    this.camera.updateProjectionMatrix();
  }

  render(): void {
    if (this.disposed) return;
    this.renderer.render(this.scene, this.camera);
  }

  getInfo(): RendererInfoSnapshot {
    const info = this.renderer.info;
    return {
      drawCalls: info.render.calls,
      triangles: info.render.triangles,
      geometries: info.memory.geometries,
      textures: info.memory.textures,
      programs: info.programs?.length ?? 0,
      gpuRenderer: this.gpuRenderer,
      glVersion: this.glVersion,
    };
  }

  getDebugInfo(): { gpuRenderer: string; glVersion: string } {
    return { gpuRenderer: this.gpuRenderer, glVersion: this.glVersion };
  }

  /** Update light intensities without recreating the scene (calibration tooling). */
  setLightGain(gain: number): void {
    this.lightGain = gain;
    if (this.keyLight) this.keyLight.intensity = 76 * gain;
    if (this.fillLight) this.fillLight.intensity = 1.7 * gain;
    if (this.rimLight) this.rimLight.intensity = 0.45 * gain;
    if (this.hemiLight) this.hemiLight.intensity = 0.8 * gain;
  }

  private disposeObject(root: Object3D): void {
    root.traverse((obj) => {
      const mesh = obj as Mesh;
      if (mesh.isMesh) {
        mesh.geometry?.dispose();
        const mats: Material[] = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m of mats) m?.dispose();
      }
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.character = null;
    if (this.materials) {
      for (const m of Object.values(this.materials)) m.dispose();
    }
    if (this.keyLight) {
      this.keyLight.shadow.map?.dispose();
      this.keyLight.dispose();
    }
    this.renderer.dispose();
    try {
      this.renderer.forceContextLoss();
    } catch {
      // Context may already be lost.
    }
  }
}
