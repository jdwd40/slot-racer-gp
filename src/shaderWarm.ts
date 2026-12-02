// Shader warm-up (#197): three.js compiles a program the first time something is drawn with it, which on a phone is a
// synchronous hitch of tens of milliseconds. A race used to meet some of its programs only mid-race: the lane, pit, bay and
// penalty-box highlights (hidden until needed), a held driver's see-through car, and shadow depth variants of objects that
// first came into the sun's shadow frustum laps later. warmShaders() makes every one of them during the countdown (or the
// load), compiled in parallel where the browser has KHR_parallel_shader_compile, so no program is made after the green light.
// It is drawing only, and it leaves the scene exactly as it found it.
import * as THREE from 'three';

/** What to warm: the view's renderer, scene, camera and sun, plus the state a race can reach later. */
export interface WarmTargets {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  sun: THREE.DirectionalLight;
  /** extent of everything that can cast a shadow (the circuit and its scenery): the shadow warm-up covers all of it */
  bounds: THREE.Box3;
  /** meshes with no geometry yet (the lane arrow before its first switch) and a geometry of the same layout to compile with */
  stand?: { mesh: THREE.Mesh; geometry: THREE.BufferGeometry }[];
  /** variants made by changing materials at run time (a held car drawn see-through): set, then undone after compiling */
  variants?: { root: THREE.Object3D; on: () => void; off: () => void }[];
}

/** The last warm-up (diagnostics, __game.info): its synchronous part and the time until every program was ready, in ms. */
export interface WarmStats { syncMs: number; readyMs: number | null; runs: number }

/**
 * Compile every program the scene can use, with the sun's lighting and shadow state as they are now. Normally hidden objects
 * are included (renderer.compile walks the whole scene, visible or not); the shadow pass is drawn once with the shadow
 * camera stretched over `bounds` and every hidden shadow caster shown, while the main camera looks away so the main pass draws
 * nothing new. Visibility, cameras and the sun are restored exactly. `stats` is updated when the programs report ready.
 */
export function warmShaders(t: WarmTargets, stats: WarmStats): Promise<void> {
  const t0 = performance.now();
  const { renderer, scene, camera } = t;
  const swapped = (t.stand ?? []).filter((s) => !s.mesh.geometry.attributes.position).map((s) => { const g = s.mesh.geometry; s.mesh.geometry = s.geometry; return { mesh: s.mesh, g }; });
  // renderer.compile starts each program's compile and link without waiting for them (in parallel where the browser has
  // KHR_parallel_shader_compile); the first draw with a program that is not ready yet would wait for it
  const mats = new Set(renderer.compile(scene, camera));
  for (const v of t.variants ?? []) { v.on(); for (const m of renderer.compile(v.root, camera, scene)) mats.add(m); v.off(); }
  for (const s of swapped) s.mesh.geometry = s.g;
  warmShadowPass(t);
  stats.syncMs = +(performance.now() - t0).toFixed(1);
  stats.readyMs = null;
  const run = ++stats.runs;
  return new Promise((resolve) => {
    // not renderer.compileAsync: its poll throws once a material is freed before its program is ready (a view torn down, #196)
    const poll = (): void => {
      if (stats.runs !== run) { resolve(); return; }
      for (const m of mats) {
        const p = (renderer.properties.get(m) as { currentProgram?: { isReady(): boolean } }).currentProgram;
        if (!p || p.isReady()) mats.delete(m);
      }
      if (mats.size === 0) { stats.readyMs = +(performance.now() - t0).toFixed(1); resolve(); } else setTimeout(poll, 10);
    };
    poll();
  });
}

/** One shadow pass over everything that casts a shadow (the depth programs: per side, instancing and map), nothing new drawn on screen. */
function warmShadowPass({ renderer, scene, camera, sun, bounds }: WarmTargets): void {
  if (!renderer.shadowMap.enabled || !sun.castShadow || bounds.isEmpty()) return;
  const sc = sun.shadow.camera;
  const box = [sc.left, sc.right, sc.top, sc.bottom, sc.near, sc.far] as const;
  const sunAt = sun.position.clone(), aim = sun.target.position.clone();
  const camAt = camera.position.clone(), camQ = camera.quaternion.clone();
  // hidden shadow casters, and the hidden groups that hold them, shown for this pass only
  const shown: THREE.Object3D[] = [];
  // three.js shares one depth material between the casters and only looks its program up again when something it tracks
  // changes (instancing, say), not the side: which depth variant a double-sided caster gets depends on what was drawn before
  // it. Each caster is made to look it up here, so every variant exists before the race whatever the draw order later.
  const hooked: THREE.Object3D[] = [];
  const lookUp: THREE.Object3D['onBeforeShadow'] = (_r, _o, _c, _s, _g, depth) => { depth.needsUpdate = true; };
  scene.traverse((o) => {
    if (!o.visible && (o.castShadow || !(o as THREE.Mesh).isMesh)) { o.visible = true; shown.push(o); }
    if (o.castShadow && !Object.prototype.hasOwnProperty.call(o, 'onBeforeShadow')) { o.onBeforeShadow = lookUp; hooked.push(o); }
  });
  const c = bounds.getCenter(new THREE.Vector3()), r = bounds.getBoundingSphere(new THREE.Sphere()).radius + 1;
  sun.target.position.copy(c);
  sun.position.copy(c).add(sunAt.clone().sub(aim));
  sc.left = -r; sc.right = r; sc.top = r; sc.bottom = -r; sc.near = -2 * r; sc.far = 2 * r;
  sc.updateProjectionMatrix();
  // the main camera looks straight down from far below the ground: the main pass culls everything (and the next frame redraws)
  camera.position.set(c.x, c.y - 1e4, c.z);
  camera.lookAt(c.x, c.y - 2e4, c.z);
  try {
    renderer.render(scene, camera);
  } finally {
    for (const o of shown) o.visible = false;
    for (const o of hooked) delete (o as Partial<THREE.Object3D>).onBeforeShadow;
    [sc.left, sc.right, sc.top, sc.bottom, sc.near, sc.far] = box;
    sc.updateProjectionMatrix();
    sun.position.copy(sunAt); sun.target.position.copy(aim);
    camera.position.copy(camAt); camera.quaternion.copy(camQ);
    camera.updateMatrixWorld();
  }
}
