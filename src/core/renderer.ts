import * as THREE from 'three';
import {
  EffectComposer, RenderPass, EffectPass, BloomEffect, SMAAEffect, SMAAPreset, VignetteEffect,
  Effect, BlendFunction,
} from 'postprocessing';
import { N8AOPostPass } from 'n8ao';

export type Quality = 'low' | 'high' | 'ultra';

export interface QualitySettings {
  name: Quality;
  pixelRatioCap: number;
  shadowMap: number;
  /** contact shadows and crevice shading */
  ao: boolean;
  bloom: boolean;
  smaa: boolean;
  grain: boolean;
  /** river shader: full fresnel + moon reflection vs cheap scrolling */
  riverFancy: boolean;
  embers: number;
  mist: number;
  motes: number;
}

export const QUALITY: Record<Quality, QualitySettings> = {
  low:   { name: 'low',   pixelRatioCap: 1.5, shadowMap: 1024, ao: false, bloom: false, smaa: false, grain: false, riverFancy: false, embers: 120, mist: 6,  motes: 60 },
  high:  { name: 'high',  pixelRatioCap: 2, shadowMap: 2048, ao: true,  bloom: true,  smaa: true,  grain: false, riverFancy: true,  embers: 320, mist: 14, motes: 180 },
  ultra: { name: 'ultra', pixelRatioCap: 2.5, shadowMap: 4096, ao: true,  bloom: true,  smaa: true,  grain: true,  riverFancy: true,  embers: 800, mist: 28, motes: 420 },
};

/**
 * The one place where HDR becomes picture: AgX (bright fire keeps its colour instead of clipping to
 * yellow-white), then a light grade with cool shadows and warm lights. Low quality runs the same code
 * inside each material, so every tier looks alike.
 */
const GRADE = /* glsl */ `
vec3 chuhanGrade(vec3 v) {
  const mat3 A = mat3(.842479062253094,.0423282422610123,.0423756549057051,.0784335999999992,.878468636469772,.0784336,.0792237451477643,.0791661274605434,.879142973793104);
  const mat3 B = mat3(1.19687900512017,-.0528968517574562,-.0529716355144438,-.0980208811401368,1.15190312990417,-.0980434501171241,-.0990297440797205,-.0989611768448433,1.15107367264116);
  v = A * max(v, vec3(1e-10));
  v = clamp((log2(v) + 12.47393) / (4.026069 + 12.47393), 0.0, 1.0);
  vec3 x2 = v*v, x4 = x2*x2;
  v = 15.5*x4*x2 - 40.14*x4*v + 31.96*x4 - 6.868*x2*v + .4298*x2 + .1191*v - .00232;
  v = pow(max(B * v, 0.0), vec3(2.2));
  float l = dot(v, vec3(.2126, .7152, .0722));
  v = max(mix(vec3(l), v, 1.20), 0.0);
  v = pow(v, vec3(1.16)) * 1.16;
  l = dot(v, vec3(.2126, .7152, .0722));
  return clamp(v * mix(vec3(.94, .99, 1.06), vec3(1.03, 1.0, .96), smoothstep(0.0, .42, l)), 0.0, 1.0);
}`;
THREE.ShaderChunk.tonemapping_pars_fragment = THREE.ShaderChunk.tonemapping_pars_fragment.replace(
  'vec3 CustomToneMapping( vec3 color ) { return color; }',
  `${GRADE}\nvec3 CustomToneMapping( vec3 color ) { return chuhanGrade( color * toneMappingExposure ); }`,
);
const EXPOSURE = 1.6;

class GradeEffect extends Effect {
  constructor(exposure: number) {
    super('GradeEffect', `uniform float exposure;\n${GRADE}
      void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
        outputColor = vec4(chuhanGrade(inputColor.rgb * exposure), inputColor.a);
      }`, { blendFunction: BlendFunction.SET, uniforms: new Map<string, THREE.Uniform>([['exposure', new THREE.Uniform(exposure)]]) });
  }
}

/** Subtle animated film grain, applied after tone mapping (Ultra only). */
class GrainEffect extends Effect {
  constructor() {
    super('GrainEffect', /* glsl */ `
      uniform float time;
      uniform float amount;
      float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233)) + time) * 43758.5453); }
      void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
        float g = hash(uv * vec2(1920.0, 1080.0)) - 0.5;
        float lum = dot(inputColor.rgb, vec3(0.299, 0.587, 0.114));
        outputColor = vec4(inputColor.rgb + g * amount * (1.0 - lum * 0.6), inputColor.a);
      }`, { blendFunction: BlendFunction.SET, uniforms: new Map<string, THREE.Uniform>([['time', new THREE.Uniform(0)], ['amount', new THREE.Uniform(0.014)]]) });
  }
  update(_r: THREE.WebGLRenderer, _i: THREE.WebGLRenderTarget, dt: number) {
    (this.uniforms.get('time') as THREE.Uniform).value = (((this.uniforms.get('time') as THREE.Uniform).value as number) + dt * 7.3) % 100;
  }
}

export class Gfx {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly canvas: HTMLCanvasElement;
  quality: QualitySettings = QUALITY.high;
  private composer: EffectComposer | null = null;
  private aoPass!: N8AOPostPass;
  private bloom!: BloomEffect;
  private bloomPass!: EffectPass;
  private smaaPass!: EffectPass;
  private gradePass!: EffectPass;
  private grain!: GrainEffect;
  private grainOn = false;
  /** High without contact shadows and at a lower pixel ratio: the step before Low on a struggling phone */
  lite = false;
  private listeners: ((q: QualitySettings) => void)[] = [];
  private shadowDirty = true;
  private container: HTMLElement;

  constructor(container: HTMLElement) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance', stencil: false });
    this.canvas = this.renderer.domElement;
    this.canvas.style.display = 'block';
    container.appendChild(this.canvas);

    const r = this.renderer;
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.CustomToneMapping;
    r.toneMappingExposure = EXPOSURE;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFSoftShadowMap;
    r.shadowMap.autoUpdate = false; // we flag needsUpdate only when something moved

    this.scene.background = new THREE.Color(0x05070c);
    this.scene.fog = new THREE.FogExp2(0x0c111b, 0.017);

    this.camera = new THREE.PerspectiveCamera(42, 1, 0.1, 500);
    this.camera.position.set(0, 6, 11);

    this.buildComposer();
    this.resize();
    window.addEventListener('resize', () => this.resize());
  }

  private buildComposer() {
    const c = new EffectComposer(this.renderer, { frameBufferType: THREE.HalfFloatType, multisampling: 0 });
    c.addPass(new RenderPass(this.scene, this.camera));

    // contact shadows, worked out at half size and rebuilt along depth edges
    this.aoPass = new N8AOPostPass(this.scene, this.camera, 2, 2);
    this.aoPass.setQualityMode('Performance');
    Object.assign(this.aoPass.configuration, { halfRes: true, depthAwareUpsampling: true, gammaCorrection: false, aoRadius: 0.55, distanceFalloff: 0.6, intensity: 3.2 });
    c.addPass(this.aoPass);

    this.bloom = new BloomEffect({
      intensity: 0.55, luminanceThreshold: 1.4, luminanceSmoothing: 0.6, mipmapBlur: true, radius: 0.72,
    });
    this.bloomPass = new EffectPass(this.camera, this.bloom);
    c.addPass(this.bloomPass);

    this.grain = new GrainEffect();
    this.gradePass = this.makeGradePass(false);
    c.addPass(this.gradePass);

    this.smaaPass = new EffectPass(this.camera, new SMAAEffect({ preset: SMAAPreset.HIGH }));
    c.addPass(this.smaaPass);
    this.composer = c;
  }

  private makeGradePass(withGrain: boolean): EffectPass {
    const effects: Effect[] = [
      new GradeEffect(EXPOSURE),
    ];
    if (withGrain) effects.push(this.grain);
    effects.push(new VignetteEffect({ offset: 0.3, darkness: 0.42 }));
    return new EffectPass(this.camera, ...effects);
  }

  onQuality(l: (q: QualitySettings) => void) {
    this.listeners.push(l);
  }

  setQuality(q: Quality, lite = false): void {
    const s = QUALITY[q];
    this.lite = lite;
    this.quality = s;
    this.applyPipeline();
    this.resize();
    this.shadowDirty = true;
    for (const l of this.listeners) l(s);
  }

  /** enable/disable passes to match the quality tier */
  private applyPipeline() {
    const s = this.quality;
    this.aoPass.enabled = s.ao && !this.lite;
    this.bloomPass.enabled = s.bloom;
    this.smaaPass.enabled = s.smaa;
    // grain: swap pass membership instead of branching in the shader
    if (s.grain !== this.grainOn && this.composer) {
      this.grainOn = s.grain;
      this.composer.removePass(this.gradePass);
      this.composer.removePass(this.smaaPass);
      this.gradePass = this.makeGradePass(s.grain);
      this.composer.addPass(this.gradePass);
      this.composer.addPass(this.smaaPass);
    }
  }

  /** Low tier skips the composer entirely and uses renderer tone mapping. */
  private get useComposer() {
    return this.quality.name !== 'low';
  }

  resize(): void {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    const pr = Math.min(window.devicePixelRatio || 1, this.lite ? 1.5 : this.quality.pixelRatioCap);
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(w, h, true);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.composer?.setSize(w, h, false);
  }

  invalidateShadows(): void {
    this.shadowDirty = true;
  }

  render(): void {
    if (this.shadowDirty) {
      this.renderer.shadowMap.needsUpdate = true;
      this.shadowDirty = false;
    }
    if (this.useComposer && this.composer) {
      this.renderer.toneMapping = THREE.NoToneMapping;
      this.composer.render();
    } else {
      this.renderer.toneMapping = THREE.CustomToneMapping;
      this.renderer.toneMappingExposure = EXPOSURE;
      this.renderer.render(this.scene, this.camera);
    }
  }
}
