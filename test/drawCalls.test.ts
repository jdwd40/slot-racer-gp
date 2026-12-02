// Fewer draw calls (#198): a car is two meshes on one material of its own, identical scenery materials are shared within a
// world build (so more of it merges) while everything changed at run time keeps its own, small scenery casts no shadow, and
// static groups merge with the rest. Runs without WebGL.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as THREE from 'three';
import * as T from '../src/track';
import { makeCar, makeGhostCar, dimCar, HELD_OPACITY } from '../src/carModel';
import { std, ownStd, shareMaterials, trimShadowCasters, mergeStatic } from '../src/gfx';

/** a 2D context that accepts any drawing call (the canvas textures of signs, boards and the car atlas) */
function anyCtx(): unknown {
  const fn: () => unknown = () => proxy;
  const proxy: unknown = new Proxy(fn, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 10 }) : k === 'getImageData' || k === 'createImageData' ? () => ({ data: new Uint8ClampedArray(4 * 512 * 512) }) : proxy), set: () => true, apply: () => proxy });
  return proxy;
}
beforeEach(() => { T.setTrack('circuit-1'); vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => anyCtx() }) }); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetModules(); vi.doUnmock('../src/gfx'); });

const meshes = (root: THREE.Object3D): THREE.Mesh[] => { const out: THREE.Mesh[] = []; root.traverse((o) => { if ((o as THREE.Mesh).isMesh) out.push(o as THREE.Mesh); }); return out; };

describe('car model', () => {
  it('is two shadow-casting meshes on one material: the body (in the group that rolls) and the wheels', () => {
    const v = makeCar(0xff0000, 7, true);
    const ms = meshes(v.group);
    expect(ms).toHaveLength(2);
    expect(ms.every((m) => m.castShadow && m.material === ms[0].material)).toBe(true);
    expect(meshes(v.body)).toHaveLength(1);
    const mat = ms[0].material as THREE.MeshStandardMaterial;
    expect(mat.map).toBeTruthy();
    expect(mat.roughnessMap).toBe(mat.metalnessMap);
    expect(mat.emissiveMap).toBeTruthy();
  });

  it('a held car turns see-through with no shadow and comes back exactly; another car is untouched', () => {
    const a = makeCar(0xff0000, 1, true), b = makeCar(0x0000ff, 2, false);
    const ma = meshes(a.group)[0].material as THREE.Material, mb = meshes(b.group)[0].material as THREE.Material;
    expect(ma).not.toBe(mb);
    dimCar(a, true);
    expect(ma.transparent && !ma.depthWrite).toBe(true);
    expect(ma.opacity).toBeCloseTo(HELD_OPACITY);
    expect(meshes(a.group).every((m) => !m.castShadow)).toBe(true);
    expect(mb.transparent || mb.opacity !== 1 || meshes(b.group).some((m) => !m.castShadow)).toBe(false);
    dimCar(a, false);
    expect(ma.transparent || !ma.depthWrite || ma.opacity !== 1).toBe(false);
    expect(meshes(a.group).every((m) => m.castShadow)).toBe(true);
  });

  it('the ghost car is see-through and casts no shadow', () => {
    const g = makeGhostCar();
    const ms = meshes(g.group);
    expect(ms.every((m) => !m.castShadow && (m.material as THREE.Material).transparent && (m.material as THREE.Material).opacity === 0.42)).toBe(true);
  });
});

describe('shared materials', () => {
  it('std() shares identical parameters only while shareMaterials() builds; ownStd() never shares', () => {
    const tex = new THREE.Texture(), tex2 = new THREE.Texture();
    shareMaterials(() => {
      expect(std(0xff0000, 0.5)).toBe(std(0xff0000, 0.5));
      expect(std(0xff0000, 0.5, 0, { map: tex })).toBe(std(0xff0000, 0.5, 0, { map: tex }));
      expect(std(0xff0000, 0.5, 0, { map: tex })).not.toBe(std(0xff0000, 0.5, 0, { map: tex2 }));
      expect(std(0xff0000, 0.5)).not.toBe(std(0xff0000, 0.6));
      expect(std(0xff0000, 0.5, 0, { side: THREE.DoubleSide })).not.toBe(std(0xff0000, 0.5));
      expect(ownStd(0xff0000, 0.5)).not.toBe(ownStd(0xff0000, 0.5));
    });
    const inside = shareMaterials(() => std(0x00ff00));
    expect(shareMaterials(() => std(0x00ff00))).not.toBe(inside);
    expect(std(0x00ff00)).not.toBe(std(0x00ff00));
  });

  /** triangles whose colour changes when the bays are repainted and the first start light comes on */
  const recoloured = async (share: boolean): Promise<number> => {
    vi.resetModules();
    if (share) vi.doUnmock('../src/gfx');
    else vi.doMock('../src/gfx', async (orig) => ({ ...(await orig<typeof import('../src/gfx')>()), shareMaterials: <R>(f: () => R): R => f() }));
    const { buildWorld } = await import('../src/world');
    const w = buildWorld();
    const all = meshes(w.root);
    const look = (m: THREE.Mesh): string => { const x = m.material as THREE.MeshStandardMaterial; return `${x.color?.getHex()}|${x.emissive?.getHex()}`; };
    const before = new Map(all.map((m) => [m, look(m)]));
    w.paintBays(T.BAYS.map(() => ({ color: 0x123456, num: 9, tag: 'X', sign: 'X', mine: false })));
    // the first light only: each of the five is lit on its own
    w.startLights[0].color.setHex(0xff3333); w.startLights[0].emissive.setHex(0xff1a1a);
    let tris = 0;
    for (const m of all) if (look(m) !== before.get(m)) tris += (m.geometry.index?.count ?? m.geometry.getAttribute('position').count) / 3;
    return tris;
  };
  it('materials changed at run time (bay paint, monitors, start lights) are not shared: repainting changes exactly what it did unshared', async () => {
    const unshared = await recoloured(false);
    expect(unshared).toBeGreaterThan(0);
    expect(await recoloured(true)).toBe(unshared);
  });
});

describe('static scenery', () => {
  it('small meshes stop casting shadows; large and instanced ones keep them; all still receive', () => {
    const root = new THREE.Group();
    const small = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.3)), big = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    const scaled = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.3)); scaled.scale.setScalar(10);
    const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), new THREE.MeshBasicMaterial(), 3);
    const g = new THREE.Group(); g.add(scaled);
    for (const m of [small, big, scaled, inst]) { m.castShadow = true; m.receiveShadow = true; }
    root.add(small, big, g, inst);
    trimShadowCasters(root, 0.5);
    expect([small, big, scaled, inst].map((m) => m.castShadow)).toEqual([false, true, true, true]);
    expect([small, big, scaled, inst].every((m) => m.receiveShadow)).toBe(true);
  });

  it('meshes inside unscaled groups merge with the rest, in place; a scaled group is left alone', () => {
    const root = new THREE.Group(), mat = new THREE.MeshStandardMaterial();
    const a = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat); a.position.set(5, 0, 0); root.add(a);
    const g = new THREE.Group(); g.position.set(0, 0, 10); g.rotation.y = Math.PI / 2;
    const b = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat); b.position.set(2, 0, 0); g.add(b); root.add(g);
    const s = new THREE.Group(); s.scale.set(2, 1, 1); s.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat)); root.add(s);
    mergeStatic(root);
    const ms = meshes(root);
    expect(ms).toHaveLength(2);
    expect(root.children.includes(g)).toBe(false);
    const merged = ms.find((m) => m.parent === root)!;
    merged.geometry.computeBoundingBox();
    const box = merged.geometry.boundingBox!;
    // a at x 4.5..5.5; b turned with its group: x -0.5..0.5, z 7.5..8.5 (the group's +x is world -z)
    expect([box.min.x, box.max.x, box.min.z, box.max.z].map((v) => +v.toFixed(3))).toEqual([-0.5, 5.5, -0.5, 8.5]);
  });
});
