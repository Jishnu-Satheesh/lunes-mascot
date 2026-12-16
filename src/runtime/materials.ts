/**
 * Studio materials for the LUNES runtime.
 *
 * Values are ported directly from the approved Blender materials (Rig 04 / Animation 05).
 * Blender colour inputs are linear; Three.js Color instances are created in linear-sRGB.
 * Blender "Specular IOR Level" is converted to Three.js specularIntensity with the factor 2
 * (IOR 1.5, neutral 0.5 -> specularIntensity 1.0).
 *
 * Clay ("B | Mandarin clay") is rebuilt procedurally: object-space 3D FBM noise drives a
 * linear colour mix, a roughness map range and a height bump. No textures are downloaded.
 */

import {
  Color, FrontSide, LinearSRGBColorSpace, MeshPhysicalMaterial, Vector3,
} from 'three';
import type { RigManifest } from './types.ts';

export interface StudioMaterials {
  clay: MeshPhysicalMaterial;
  eye: MeshPhysicalMaterial;
  frame: MeshPhysicalMaterial;
  cord: MeshPhysicalMaterial;
}

export const CLAY_SHADER_KEY = 'lunes-clay-procedural-v1';

/** Linear RGB from Blender Principled defaults (documented in lunes-rig-v1.json). */
function linearColor(r: number, g: number, b: number): Color {
  return new Color().setRGB(r, g, b, LinearSRGBColorSpace);
}

export function createStudioMaterials(rig?: RigManifest): StudioMaterials {
  const claySpec = (rig?.materials?.clay ?? {}) as Record<string, any>;
  const eyeSpec = (rig?.materials?.eye ?? {}) as Record<string, any>;
  const frameSpec = (rig?.materials?.frame ?? {}) as Record<string, any>;
  const cordSpec = (rig?.materials?.cord ?? {}) as Record<string, any>;

  // --- Clay: procedural equivalent of "B | Mandarin clay" -----------------
  const colorA = new Vector3(...((claySpec.baseColorA_linear as number[]) ?? [0.68, 0.086, 0.023]));
  const colorB = new Vector3(...((claySpec.baseColorB_linear as number[]) ?? [0.85, 0.124, 0.041]));
  const roughRange = (claySpec.roughnessRange as number[]) ?? [0.58, 0.74];
  const noise = (claySpec.noise as Record<string, number>) ?? {};
  const noiseScale = noise.scale ?? 112.0;
  const noiseDetailRoughness = noise.roughness ?? 0.53;
  const specularLevel = (claySpec.specularIorLevel as number) ?? 0.13;

  const clay = new MeshPhysicalMaterial({
    color: 0xffffff,
    roughness: 0.66,
    metalness: 0.0,
    ior: 1.5,
    specularIntensity: specularLevel * 2,
    dithering: true,
  });
  // The runtime bump coefficient is calibrated from the Blender Bump node values
  // (strength 0.16, distance 0.0013) and kept subtle to avoid shimmer at small sizes.
  const clayUniforms = {
    uClayColorA: { value: colorA },
    uClayColorB: { value: colorB },
    uClayRoughMin: { value: roughRange[0] },
    uClayRoughMax: { value: roughRange[1] },
    uClayNoiseScale: { value: noiseScale },
    uClayDetailRough: { value: noiseDetailRoughness },
    uClayBumpScale: { value: 0.0018 },
  };
  clay.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, clayUniforms);
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vClayPos;`,
      )
      .replace(
        '#include <morphtarget_vertex>',
        `#include <morphtarget_vertex>
	vClayPos = transformed;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vClayPos;
uniform vec3 uClayColorA;
uniform vec3 uClayColorB;
uniform float uClayRoughMin;
uniform float uClayRoughMax;
uniform float uClayNoiseScale;
uniform float uClayDetailRough;
uniform float uClayBumpScale;

float lunesHash31(vec3 p) {
	p = fract(p * vec3(0.1031, 0.1030, 0.0973));
	p += dot(p, p.yxz + 33.33);
	return fract((p.x + p.y) * p.z);
}

float lunesValueNoise(vec3 p) {
	vec3 i = floor(p);
	vec3 f = fract(p);
	vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
	float n000 = lunesHash31(i + vec3(0.0, 0.0, 0.0));
	float n100 = lunesHash31(i + vec3(1.0, 0.0, 0.0));
	float n010 = lunesHash31(i + vec3(0.0, 1.0, 0.0));
	float n110 = lunesHash31(i + vec3(1.0, 1.0, 0.0));
	float n001 = lunesHash31(i + vec3(0.0, 0.0, 1.0));
	float n101 = lunesHash31(i + vec3(1.0, 0.0, 1.0));
	float n011 = lunesHash31(i + vec3(0.0, 1.0, 1.0));
	float n111 = lunesHash31(i + vec3(1.0, 1.0, 1.0));
	float nx00 = mix(n000, n100, u.x);
	float nx10 = mix(n010, n110, u.x);
	float nx01 = mix(n001, n101, u.x);
	float nx11 = mix(n011, n111, u.x);
	float nxy0 = mix(nx00, nx10, u.y);
	float nxy1 = mix(nx01, nx11, u.y);
	return mix(nxy0, nxy1, u.z) * 2.0 - 1.0;
}

float lunesFbm(vec3 p) {
	float n = lunesValueNoise(p);
	n += uClayDetailRough * lunesValueNoise(p * 2.0 + vec3(11.7, 5.3, 7.1));
	return clamp(0.5 + 0.5 * n / (1.0 + uClayDetailRough), 0.0, 1.0);
}

vec3 lunesPerturbNormal(vec3 surf_pos, vec3 surf_norm, vec2 dHdxy, float faceDir) {
	vec3 vSigmaX = normalize(dFdx(surf_pos.xyz));
	vec3 vSigmaY = normalize(dFdy(surf_pos.xyz));
	vec3 vN = surf_norm;
	vec3 R1 = cross(vSigmaY, vN);
	vec3 R2 = cross(vN, vSigmaX);
	float fDet = dot(vSigmaX, R1) * faceDir;
	vec3 vGrad = sign(fDet) * (dHdxy.x * R1 + dHdxy.y * R2);
	return normalize(abs(fDet) * surf_norm - vGrad);
}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
	float lunesClayN = lunesFbm(vClayPos * uClayNoiseScale);
	diffuseColor.rgb = mix(uClayColorA, uClayColorB, 0.5 + (lunesClayN - 0.5) * 0.62);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
	roughnessFactor = mix(uClayRoughMin, uClayRoughMax, lunesClayN);`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
	vec2 lunesClayBump = vec2(dFdx(lunesClayN), dFdy(lunesClayN)) * uClayBumpScale;
	normal = lunesPerturbNormal(-vViewPosition, normal, lunesClayBump, faceDirection);`,
      );
  };
  clay.customProgramCacheKey = () => CLAY_SHADER_KEY;

  // --- Simple Principled materials ----------------------------------------
  const eyeColor = (eyeSpec.baseColor_linear as number[]) ?? [0.0027, 0.0034, 0.003];
  const eye = new MeshPhysicalMaterial({
    color: linearColor(eyeColor[0], eyeColor[1], eyeColor[2]),
    // Slightly broader than the Blender 0.258 so the point/spot highlights approximate
    // the large Blender area-light catchlight at review sizes.
    roughness: eyeSpec.runtimeRoughness ?? 0.34,
    metalness: 0.0,
    ior: eyeSpec.ior ?? 1.5,
    specularIntensity: (eyeSpec.specularIorLevel ?? 0.82) * 2,
    dithering: true,
  });

  const frameColor = (frameSpec.baseColor_linear as number[]) ?? [0.031, 0.019, 0.014];
  const frame = new MeshPhysicalMaterial({
    color: linearColor(frameColor[0], frameColor[1], frameColor[2]),
    roughness: frameSpec.roughness ?? 0.36,
    metalness: frameSpec.metallic ?? 0.52,
    ior: 1.5,
    specularIntensity: (frameSpec.specularIorLevel ?? 0.29) * 2,
    dithering: true,
  });

  const cordColor = (cordSpec.baseColor_linear as number[]) ?? [0.021, 0.015, 0.013];
  const cord = new MeshPhysicalMaterial({
    color: linearColor(cordColor[0], cordColor[1], cordColor[2]),
    roughness: cordSpec.roughness ?? 0.46,
    metalness: cordSpec.metallic ?? 0.08,
    ior: 1.5,
    specularIntensity: (cordSpec.specularIorLevel ?? 0.29) * 2,
    dithering: true,
  });

  // All exported parts are validated closed shells with outward normals.
  for (const m of [clay, eye, frame, cord]) m.side = FrontSide;

  return { clay, eye, frame, cord };
}
