// #187: the 3D view frees its image-based lighting. The PMREM generator (its own ping-pong render target, blur material and
// LOD planes) and the RoomEnvironment scene are disposed as soon as the environment map is baked; View3D.dispose() frees the
// baked map's render target and every geometry, material and texture in the scene, then the renderer. Runs without WebGL:
// three.js's WebGLRenderer is replaced by a stand-in and PMREMGenerator.fromScene by a plain render target, and every
// resource's 'dispose' event is counted, which is what three.js's renderer listens to when it frees GPU memory (an instanced
// mesh's own per-instance buffers included).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const rendererMade: FakeRenderer[] = [];
class FakeRenderer {
  domElement = { remove: vi.fn() };
  shadowMap = { enabled: false, type: 0 };
  outputColorSpace = ''; toneMapping = 0; toneMappingExposure = 1;
  info = { render: { calls: 0, triangles: 0, frame: 0 }, memory: { geometries: 0, textures: 0 } };
  dispose = vi.fn(); forceContextLoss = vi.fn(); compile = vi.fn(() => new Set()); properties = { get: () => ({}) };
  constructor() { rendererMade.push(this); }
  setPixelRatio(): void {} setSize(): void {} render(): void {}
  getContext(): { getContextAttributes: () => { antialias: boolean } } { return { getContextAttributes: () => ({ antialias: false }) }; }
}
vi.mock('three', async (orig) => ({ ...(await orig<typeof import('three')>()), WebGLRenderer: function (this: unknown) { return new FakeRenderer(); } }));

/** a 2D context that accepts any drawing call (the canvas textures of signs, boards and number roundels) */
function anyCtx(): unknown {
  const fn: () => unknown = () => proxy;
  const proxy: unknown = new Proxy(fn, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 10 }) : proxy), set: () => true, apply: () => proxy });
  return proxy;
}

/** every three.js resource created during `f`, and which of them have sent 'dispose' */
function track(): { live: () => string[]; all: Set<THREE.EventDispatcher> } {
  const all = new Set<THREE.EventDispatcher>(), freed = new Set<THREE.EventDispatcher>();
  const orig = THREE.EventDispatcher.prototype.dispatchEvent;
  vi.spyOn(THREE.EventDispatcher.prototype, 'dispatchEvent').mockImplementation(function (this: THREE.EventDispatcher, e) {
    if ((e as { type: string }).type === 'dispose') freed.add(this);
    return orig.call(this, e as never);
  });
  return { all, live: () => [...all].filter((r) => !freed.has(r)).map((r) => (r as { type?: string }).type ?? r.constructor.name) };
}

beforeEach(() => {
  rendererMade.length = 0;
  vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: anyCtx }) });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('View3D lighting and teardown (#187)', () => {
  it('disposes the PMREM generator and RoomEnvironment once the environment is baked, and the baked target with the view', async () => {
    const pmremDispose = vi.spyOn(THREE.PMREMGenerator.prototype, 'dispose');
    const target = new THREE.WebGLRenderTarget(16, 16);
    const targetDispose = vi.spyOn(target, 'dispose');
    let baked: THREE.Scene | null = null;
    vi.spyOn(THREE.PMREMGenerator.prototype, 'fromScene').mockImplementation((s) => { baked = s; return target; });
    const t = track();
    const { View3D } = await import('../src/view3d');
    const app = { prepend: vi.fn() } as unknown as HTMLElement;
    const v = new View3D(app, { w: 640, h: 360 }, 1, 'low');
    expect(v.scene.environment).toBe(target.texture);
    expect(pmremDispose).toHaveBeenCalledTimes(1);
    // the RoomEnvironment it was baked from: geometries, materials and its InstancedMesh of boxes (whose instance buffer
    // RoomEnvironment.dispose() would leave behind) all freed
    expect(baked).toBeInstanceOf(RoomEnvironment);
    baked!.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) t.all.add(m.geometry).add(m.material as THREE.Material); if ((o as THREE.InstancedMesh).isInstancedMesh) t.all.add(o); });
    expect([...t.all].some((r) => (r as THREE.InstancedMesh).isInstancedMesh)).toBe(true);
    expect(t.live()).toEqual([]);
    expect(targetDispose).not.toHaveBeenCalled();
    expect(v.dispose()).toEqual({ geometries: 0, textures: 0 });
    expect(targetDispose).toHaveBeenCalledTimes(1);
    expect(v.scene.environment).toBeNull();
    const r = rendererMade[0];
    expect(r.dispose).toHaveBeenCalledTimes(1);
    expect(r.forceContextLoss).toHaveBeenCalledTimes(1);
    expect(r.domElement.remove).toHaveBeenCalledTimes(1);
  });

  it('dispose() frees every geometry, material and texture in the scene (circuit, cars, ghost, marker, arrows)', async () => {
    vi.spyOn(THREE.PMREMGenerator.prototype, 'fromScene').mockReturnValue(new THREE.WebGLRenderTarget(16, 16));
    const t = track();
    const { View3D } = await import('../src/view3d');
    const { Race } = await import('../src/race');
    const v = new View3D({ prepend: vi.fn() } as unknown as HTMLElement, { w: 640, h: 360 }, 1, 'high');
    const race = new Race();
    v.rebuildCars(race, (c) => c === race.cars[0], []);
    v.scene.traverse((o) => {
      // instanced meshes (trees, crowds, tyres) hold per-instance buffers that only their own dispose() frees
      if ((o as THREE.InstancedMesh).isInstancedMesh) t.all.add(o);
      const m = o as THREE.Mesh;
      if (m.geometry) t.all.add(m.geometry);
      for (const mat of m.material ? (Array.isArray(m.material) ? m.material : [m.material]) : []) {
        t.all.add(mat);
        for (const x of Object.values(mat)) if ((x as THREE.Texture | null)?.isTexture) t.all.add(x as THREE.Texture);
      }
    });
    expect(t.all.size).toBeGreaterThan(50);
    expect([...t.all].some((r) => (r as THREE.InstancedMesh).isInstancedMesh)).toBe(true);
    expect(t.live().length).toBe(t.all.size);
    v.dispose();
    expect(t.live()).toEqual([]);
  });
});
