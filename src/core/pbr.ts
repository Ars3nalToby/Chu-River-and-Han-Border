import * as THREE from 'three';

/**
 * Photo-scanned surfaces (Poly Haven, CC0). Each has colour, tangent-space normal (GL) and an
 * ARM map: R = occlusion, G = roughness, B = metalness — three.js reads the same channels.
 */
export type SurfaceName = 'wood' | 'block' | 'masonry' | 'paving' | 'earth';
interface Surface { map: THREE.Texture; normalMap: THREE.Texture; arm: THREE.Texture }

const NAMES: SurfaceName[] = ['wood', 'block', 'masonry', 'paving', 'earth'];
const surfaces = new Map<SurfaceName, Surface>();
let boulder: THREE.BufferGeometry | null = null;

const url = (f: string) => `${import.meta.env.BASE_URL}tex/${f}`;

/** Loads everything once. A file that fails is skipped: the scene then keeps its plain material. */
export async function loadSurfaces(): Promise<void> {
  const loader = new THREE.TextureLoader();
  const tex = async (f: string, srgb: boolean) => {
    const t = await loader.loadAsync(url(f));
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 4;
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    return t;
  };
  await Promise.all([
    ...NAMES.map(async (n) => {
      try {
        const [map, normalMap, arm] = await Promise.all([tex(`${n}_c.webp`, true), tex(`${n}_n.webp`, false), tex(`${n}_r.webp`, false)]);
        surfaces.set(n, { map, normalMap, arm });
      } catch { /* keep the fallback */ }
    }),
    (async () => {
      try {
        const s = atob((await (await fetch(url('boulder.txt'))).text()).trim());
        const u8 = Uint8Array.from(s, (ch) => ch.charCodeAt(0));
        const d = new DataView(u8.buffer);
        const n = d.getUint32(0, true), m = d.getUint32(4, true);
        const p = new Float32Array(n * 3), uv = new Float32Array(n * 2), ix = new Uint16Array(m);
        for (let i = 0; i < n * 3; i++) p[i] = d.getInt16(8 + i * 2, true) / 32000;
        for (let i = 0; i < n; i++) { // wrapped in the same block stone; three turns round the waist
          uv[i * 2] = (Math.atan2(p[i * 3 + 2], p[i * 3]) / Math.PI) * 1.5;
          uv[i * 2 + 1] = p[i * 3 + 1] * 1.3;
        }
        for (let i = 0; i < m; i++) ix[i] = d.getUint16(8 + n * 6 + i * 2, true);
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(p, 3));
        g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
        g.setIndex(new THREE.BufferAttribute(ix, 1));
        g.computeVertexNormals();
        boulder = g;
      } catch { /* no boulder: rough stones instead */ }
    })(),
  ]);
}

export const boulderGeometry = () => boulder;

/** Standard material from a scan. `tint` multiplies the photo; UVs are expected in world units / tile size. */
export function surfaceMaterial(name: SurfaceName, o: { tint?: THREE.ColorRepresentation; normal?: number; roughness?: number; fallback?: number; repeat?: [number, number]; ao?: number } = {}): THREE.MeshStandardMaterial {
  const s = surfaces.get(name);
  if (!s) return new THREE.MeshStandardMaterial({ color: o.fallback ?? 0x3a3a3a, roughness: 0.9 });
  const rep = (t: THREE.Texture) => {
    if (!o.repeat) return t;
    const c = t.clone();
    c.repeat.set(...o.repeat);
    return c;
  };
  const arm = rep(s.arm);
  const n = o.normal ?? 1;
  return new THREE.MeshStandardMaterial({
    map: rep(s.map), normalMap: rep(s.normalMap), normalScale: new THREE.Vector2(n, n), roughnessMap: arm, aoMap: arm, aoMapIntensity: o.ao ?? 1,
    color: o.tint ?? 0xffffff, roughness: o.roughness ?? 1, metalness: 0,
  });
}

/** Box whose UVs run in world units, so a scan keeps one size over every face and every box. */
export function worldBox(w: number, h: number, d: number, tile: number, ox = 0, oz = 0): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, d);
  const p = g.attributes.position, n = g.attributes.normal, uv = g.attributes.uv;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i) + ox, y = p.getY(i), z = p.getZ(i) + oz;
    if (Math.abs(n.getY(i)) > 0.5) uv.setXY(i, x / tile, -z / tile);
    else if (Math.abs(n.getX(i)) > 0.5) uv.setXY(i, (-z * Math.sign(n.getX(i))) / tile, y / tile);
    else uv.setXY(i, (x * Math.sign(n.getZ(i))) / tile, y / tile);
  }
  return g;
}

/** 3D value noise for object-space weathering, shared by the statue and ground shaders */
export const NOISE3 = /* glsl */ `
float wh(vec3 p){ p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float wn(vec3 x){ vec3 i = floor(x), f = fract(x); f = f*f*(3.0-2.0*f);
  return mix(mix(mix(wh(i),wh(i+vec3(1,0,0)),f.x), mix(wh(i+vec3(0,1,0)),wh(i+vec3(1,1,0)),f.x), f.y),
             mix(mix(wh(i+vec3(0,0,1)),wh(i+vec3(1,0,1)),f.x), mix(wh(i+vec3(0,1,1)),wh(i+vec3(1,1,1)),f.x), f.y), f.z); }
float wf(vec3 p){ return wn(p)*0.55 + wn(p*2.1+3.1)*0.29 + wn(p*4.3+7.7)*0.16; }`;

/**
 * Billboard mist that thins out where it meets the ground or the board, instead of ending in a hard line.
 * `floorY` is the height of the surface it drifts over.
 */
export function softenAtGround(m: THREE.SpriteMaterial, floorY: number, depth: number): void {
  m.onBeforeCompile = (s) => {
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nvarying float vWy;')
      .replace('#include <fog_vertex>', '#include <fog_vertex>\n vWy = (inverse(viewMatrix) * mvPosition).y;');
    s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nvarying float vWy;')
      .replace('#include <opaque_fragment>', `diffuseColor.a *= smoothstep(${floorY.toFixed(3)}, ${(floorY + depth).toFixed(3)}, vWy);\n#include <opaque_fragment>`);
  };
  m.customProgramCacheKey = () => `soft${floorY.toFixed(2)}:${depth.toFixed(2)}`;
}
