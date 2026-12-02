// #197: the shader warm-up compiles the whole scene (hidden objects included), a see-through variant, and draws one shadow pass
// over every shadow caster (each looking its depth program up afresh), then leaves visibility, the cameras and the sun exactly as they were. Runs without WebGL: the
// renderer is a stand-in that records what it was asked to compile and what was visible when it drew.
import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { warmShaders, type WarmStats } from '../src/shaderWarm';

function scene(): { scene: THREE.Scene; camera: THREE.PerspectiveCamera; sun: THREE.DirectionalLight; caster: THREE.Mesh; hiddenGroup: THREE.Group; hiddenCaster: THREE.Mesh; arrow: THREE.Mesh; donor: THREE.BufferGeometry } {
  const sc = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 2, 0.5, 600);
  camera.position.set(3, 40, 9); camera.lookAt(3, 0, 0); camera.updateMatrixWorld();
  const sun = new THREE.DirectionalLight(0xffffff, 2); sun.castShadow = true;
  sun.position.set(-19, 45, 14); sun.target.position.set(3, 0, 0);
  const s = sun.shadow.camera; s.left = -20; s.right = 20; s.top = 20; s.bottom = -20; s.near = 1; s.far = 160; s.updateProjectionMatrix();
  sc.add(sun, sun.target);
  const mat = new THREE.MeshStandardMaterial();
  const caster = new THREE.Mesh(new THREE.BoxGeometry(), mat); caster.castShadow = true; caster.position.set(80, 0, -60); sc.add(caster);
  const hiddenGroup = new THREE.Group(); hiddenGroup.visible = false; sc.add(hiddenGroup);
  const hiddenCaster = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ side: THREE.DoubleSide })); hiddenCaster.castShadow = true; hiddenCaster.visible = false; hiddenGroup.add(hiddenCaster);
  const arrow = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide, forceSinglePass: true })); arrow.visible = false; sc.add(arrow);
  return { scene: sc, camera, sun, caster, hiddenGroup, hiddenCaster, arrow, donor: new THREE.BoxGeometry() };
}

function fakeRenderer(shadows: boolean, onRender: () => void): { r: THREE.WebGLRenderer; compiled: { root: THREE.Object3D; geometry: THREE.BufferGeometry | null; transparent: boolean }[] } {
  const compiled: { root: THREE.Object3D; geometry: THREE.BufferGeometry | null; transparent: boolean }[] = [];
  const r = {
    shadowMap: { enabled: shadows },
    properties: { get: () => ({ currentProgram: { isReady: () => true } }) },
    compile: vi.fn((root: THREE.Object3D) => {
      let geometry: THREE.BufferGeometry | null = null, transparent = false;
      root.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh && (m.material as THREE.Material).type === 'MeshBasicMaterial') geometry = m.geometry; if (m.isMesh && (m.material as THREE.Material).transparent) transparent = true; });
      const mats = new Set<THREE.Material>();
      root.traverse((o) => { if ((o as THREE.Mesh).isMesh) mats.add((o as THREE.Mesh).material as THREE.Material); });
      compiled.push({ root, geometry, transparent });
      return mats;
    }),
    render: vi.fn(onRender),
  };
  return { r: r as unknown as THREE.WebGLRenderer, compiled };
}

const snapshot = (x: ReturnType<typeof scene>): unknown => ({
  vis: (() => { const v: boolean[] = []; x.scene.traverse((o) => v.push(o.visible)); return v; })(),
  cam: [...x.camera.position.toArray(), ...x.camera.quaternion.toArray(), ...x.camera.matrixWorld.elements],
  sun: [...x.sun.position.toArray(), ...x.sun.target.position.toArray()],
  shadowCam: (({ left, right, top, bottom, near, far }) => [left, right, top, bottom, near, far, ...x.sun.shadow.camera.projectionMatrix.elements])(x.sun.shadow.camera),
  arrowGeometry: x.arrow.geometry.uuid,
});

describe('shader warm-up (#197)', () => {
  it('compiles the scene and the variants, draws one shadow pass over every caster, and restores everything exactly', async () => {
    const x = scene();
    const before = snapshot(x);
    let atRender: { hooked: boolean; hiddenShown: boolean; arrowShown: boolean; casterInShadowBox: boolean; mainCulls: boolean } | null = null;
    const { r, compiled } = fakeRenderer(true, () => {
      x.sun.updateMatrixWorld(); x.sun.target.updateMatrixWorld();
      x.sun.shadow.updateMatrices(x.sun);
      x.camera.updateMatrixWorld();
      const main = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(x.camera.projectionMatrix, x.camera.matrixWorldInverse));
      atRender = { hooked: Object.prototype.hasOwnProperty.call(x.caster, 'onBeforeShadow') && Object.prototype.hasOwnProperty.call(x.hiddenCaster, 'onBeforeShadow'), hiddenShown: x.hiddenGroup.visible && x.hiddenCaster.visible, arrowShown: x.arrow.visible, casterInShadowBox: x.sun.shadow.getFrustum().intersectsObject(x.caster), mainCulls: !main.intersectsObject(x.caster) };
    });
    let dimmed = false;
    const variant = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    const stats: WarmStats = { syncMs: 0, readyMs: null, runs: 0 };
    const p = warmShaders({
      renderer: r, scene: x.scene, camera: x.camera, sun: x.sun, bounds: new THREE.Box3().setFromObject(x.scene),
      stand: [{ mesh: x.arrow, geometry: x.donor }],
      variants: [{ root: variant, on: () => { dimmed = true; (variant.material as THREE.Material).transparent = true; }, off: () => { dimmed = false; (variant.material as THREE.Material).transparent = false; } }],
    }, stats);
    // the whole scene with the empty arrow compiled on a real geometry, then the see-through variant
    expect(compiled.map((k) => k.root)).toEqual([x.scene, variant]);
    expect(compiled[0].geometry).toBe(x.donor);
    expect(compiled[1].transparent).toBe(true);
    expect(dimmed).toBe(false);
    // one shadow pass: the hidden caster shown, the arrow (no shadow) left hidden, the far caster inside the stretched shadow
    // camera (outside the race view's), the main camera looking away
    expect(r.render).toHaveBeenCalledTimes(1);
    expect(atRender).toEqual({ hooked: true, hiddenShown: true, arrowShown: false, casterInShadowBox: true, mainCulls: true });
    expect(snapshot(x)).toEqual(before);
    // the per-caster depth look-up is taken off again
    expect(Object.prototype.hasOwnProperty.call(x.caster, 'onBeforeShadow')).toBe(false);
    expect(stats.runs).toBe(1);
    await p;
    expect(stats.readyMs).not.toBeNull();
  });

  it('skips the shadow pass when the shadows are off, and a later warm-up supersedes an earlier one', async () => {
    const x = scene();
    x.sun.castShadow = false;
    const { r } = fakeRenderer(false, () => {});
    const stats: WarmStats = { syncMs: 0, readyMs: null, runs: 0 };
    const t = { renderer: r, scene: x.scene, camera: x.camera, sun: x.sun, bounds: new THREE.Box3().setFromObject(x.scene) };
    const a = warmShaders(t, stats), b = warmShaders(t, stats);
    expect(r.render).not.toHaveBeenCalled();
    expect(stats.runs).toBe(2);
    await Promise.all([a, b]);
    expect(stats.readyMs).not.toBeNull();
  });

  it('waits for programs still compiling, and stops waiting for one whose material was freed (no throw)', async () => {
    vi.useFakeTimers();
    try {
      const x = scene();
      x.sun.castShadow = false;
      const { r } = fakeRenderer(false, () => {});
      let polls = 0;
      // the first material compiles for three polls; the others are freed (no program any more) after the first
      (r as unknown as { properties: unknown }).properties = { get: (m: THREE.Material) => ({ currentProgram: m.type === 'MeshBasicMaterial' ? { isReady: () => ++polls > 3 } : polls > 0 ? undefined : { isReady: () => false } }) };
      const stats: WarmStats = { syncMs: 0, readyMs: null, runs: 0 };
      const p = warmShaders({ renderer: r, scene: x.scene, camera: x.camera, sun: x.sun, bounds: new THREE.Box3() }, stats);
      expect(stats.readyMs).toBeNull();
      await vi.advanceTimersByTimeAsync(100);
      await p;
      expect(polls).toBe(4);
      expect(stats.readyMs).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });
});
