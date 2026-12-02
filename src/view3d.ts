// The 3D race view (#147): the WebGL renderer, the scene and everything drawn in it (circuit, cars, ghost car, arrows, player
// marker). This module and Three.js are a separate chunk, loaded with a dynamic import() from src/main.ts once the title is
// up, so the first download is the title and menus only. main.ts keeps all game, camera and UI state; this only draws it.
// Nothing here changes a race: it reads the race, the poses and the camera main.ts works out.
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import * as T from './track';
import type { Car, Race } from './race';
import type { Pose } from './timing';
import type { BayPaint } from './bays';
import { buildWorld, disposeWorld, arrowGeometry, type World } from './world';
import { Y0, disposeObject } from './gfx';
import { makeCar, makeGhostCar, makePlayerMarker, dimCar, type CarVisual } from './carModel';
import { warmShaders, type WarmStats } from './shaderWarm';
import { presetFor, type PresetId } from './graphics';

/** The renderer could not be created (no WebGL): main.ts shows the readable message it showed before the split. */
export class NoWebglError extends Error {}

const MARKER_PX = 20;      // ring radius in CSS pixels once zoomed out, whatever the viewport or preset
const MARKER_MIN = 1.25;   // world units: never tighter than the car in close views
const TILT = THREE.MathUtils.degToRad(13);

export class View3D {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  private readonly sun = new THREE.DirectionalLight(0xfff1dc, 2.1);
  world: World;
  private visuals: CarVisual[] = [];
  // flat ribbons: drawn in one pass, which looks the same as three.js's two-pass double-sided transparency and does not flag
  // the material for a program lookup twice every frame (#187)
  private readonly arrowMat = new THREE.MeshBasicMaterial({ color: 0xffd23f, transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true });
  private readonly pitArrowMat = new THREE.MeshBasicMaterial({ color: 0x22d3ee, transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true });
  readonly laneArrow = new THREE.Mesh(new THREE.BufferGeometry(), this.arrowMat);
  readonly pitArrow: THREE.Mesh;
  /** the switch start and lanes the lane arrow was built for (NaN: none yet); numbers, so no key string per frame (#187) */
  private laneS0 = NaN; private laneFrom = NaN; private laneTo = NaN;
  /**
   * The image-based lighting (#187): the PMREM render target behind scene.environment. The generator and the RoomEnvironment
   * scene it was baked from are freed as soon as it is made; this target lives as long as the view and dispose() frees it.
   */
  private readonly envTarget: THREE.WebGLRenderTarget;
  /**
   * The player marker: shown in overview views and, through the deck, beneath a bridge. It sits outside the car's group so
   * the tow and recovery blinks leave it steady, and it draws over everything so decks can't hide it.
   */
  readonly marker = makePlayerMarker();
  private markerFade = 0;
  private bridgeFade = 1;
  private shadowSpan = 0;
  /** the personal-best ghost's car, handed to GhostPlayer.attach */
  readonly ghostCar = makeGhostCar();
  /** MSAA, fixed for the life of this renderer: main.ts builds a new view when the preset wants otherwise (#196) */
  readonly antialias: boolean;
  /** the last shader warm-up (#197, diagnostics) and the extent of the world it covers, measured once per circuit */
  private readonly warm: WarmStats = { syncMs: 0, readyMs: null, runs: 0 };
  private warmBounds: THREE.Box3 | null = null;

  /**
   * Throws NoWebglError when WebGL cannot initialise. The canvas goes first in `app`, under the HUD and menus. `preset` picks
   * MSAA for the life of this renderer (it cannot change after creation) and the shadows, which fit() can change later.
   */
  constructor(app: HTMLElement, size: { w: number; h: number }, pixelRatio: number, preset: PresetId) {
    this.antialias = presetFor(preset).antialias;
    try {
      this.renderer = new THREE.WebGLRenderer({ antialias: this.antialias, powerPreference: 'high-performance' });
    } catch (err) {
      throw new NoWebglError(String(err));
    }
    const renderer = this.renderer;
    renderer.setPixelRatio(pixelRatio);
    renderer.setSize(size.w, size.h, false);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    app.prepend(renderer.domElement);

    const scene = this.scene;
    scene.background = new THREE.Color(0x2b2420);
    // the generator keeps its own ping-pong render target (same size as the result), blur material and LOD planes until it is
    // disposed, and RoomEnvironment its geometries, materials and instance buffer: neither is needed once the map is baked (#187)
    const pmrem = new THREE.PMREMGenerator(renderer);
    const room = new RoomEnvironment();
    this.envTarget = pmrem.fromScene(room, 0.04);
    pmrem.dispose();
    // not room.dispose(): that frees geometries and materials but not the instance buffer of its InstancedMesh of boxes
    disposeObject(room);
    scene.environment = this.envTarget.texture;
    scene.environmentIntensity = 0.3;

    this.camera = new THREE.PerspectiveCamera(38, size.w / size.h, 0.5, 600);
    scene.add(new THREE.HemisphereLight(0xe8f2ff, 0x4d6b3a, 0.7));
    const sun = this.sun;
    // a touch screen (phones, tablets) gets a quarter of the shadow map's texels to fill every frame (#198)
    const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    sun.shadow.mapSize.setScalar(coarse ? 1024 : 2048);
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.02;
    scene.add(sun, sun.target);
    this.setShadows(presetFor(preset).shadows);

    this.world = buildWorld();
    scene.add(this.world.root);

    // lane-change / pit arrows
    this.laneArrow.visible = false; this.laneArrow.renderOrder = 5; scene.add(this.laneArrow);
    this.pitArrow = new THREE.Mesh(this.pitArrowGeo(), this.pitArrowMat);
    this.pitArrow.visible = false; this.pitArrow.renderOrder = 5; scene.add(this.pitArrow);
    scene.add(this.marker);
    scene.add(this.ghostCar.group);
  }

  get canvas(): HTMLCanvasElement { return this.renderer.domElement; }

  private pitArrowGeo(): THREE.BufferGeometry {
    return arrowGeometry(T.PIT_IN0 - 3.5, T.PIT_IN1 + 1.5, (s) => (s < T.PIT_IN0 ? -T.LANE_HALF : T.pitD(s)), 0.2);
  }

  /** The circuit changed (T.setTrack): rebuild the world and the pit arrow, hide the lane arrow. */
  setTrack(): void {
    disposeWorld(this.world);
    this.warmBounds = null;
    this.world = buildWorld();
    this.scene.add(this.world.root);
    this.pitArrow.geometry.dispose();
    this.pitArrow.geometry = this.pitArrowGeo();
    this.resetArrows();
  }

  /** A new race: the lane arrow is drawn afresh for it. */
  resetArrows(): void { this.laneArrow.visible = false; this.laneS0 = NaN; }

  /**
   * One car model per car of `race`, the local driver's marked; the bays are painted from `bays`. Every race start (and a new
   * view, #196's MSAA rebuild included) comes through here, so the shaders are warmed up now, during the countdown (#197).
   */
  rebuildCars(race: Race, isMe: (c: Car) => boolean, bays: BayPaint[]): void {
    for (const v of this.visuals) { disposeObject(v.group); v.group.removeFromParent(); }
    this.visuals = race.cars.map((c) => { const v = makeCar(c.color, c.num, isMe(c)); this.scene.add(v.group); return v; });
    this.world.paintBays(bays);
    this.warmUp();
  }

  /**
   * Compile every program a race can use before it needs it (#197, src/shaderWarm.ts): the hidden arrows, glows and marker,
   * a held driver's see-through car, and the shadow depth variants of everything that casts a shadow.
   */
  warmUp(): Promise<void> {
    this.warmBounds ??= new THREE.Box3().setFromObject(this.world.root);
    const car = this.visuals.find((v) => !v.dimmed);
    return warmShaders({
      renderer: this.renderer, scene: this.scene, camera: this.camera, sun: this.sun, bounds: this.warmBounds,
      stand: [{ mesh: this.laneArrow, geometry: this.pitArrow.geometry }],
      variants: car ? [{ root: car.group, on: () => dimCar(car, true), off: () => dimCar(car, false) }] : [],
    }, this.warm);
  }

  /** Size the drawing buffer to the game's box and pixel ratio, and turn the shadows on or off, for `preset`. */
  fit(size: { w: number; h: number }, pixelRatio: number, preset: PresetId): void {
    this.camera.aspect = size.w / size.h;
    this.camera.updateProjectionMatrix();
    this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setSize(size.w, size.h, false);
    // a preset change that turns the shadows on or off changes the lit programs: warmed again at once (#197)
    if (this.setShadows(presetFor(preset).shadows)) void this.warmUp();
  }

  /**
   * The sun's shadow pass on or off (#167). castShadow changes the lights' state, so three.js recompiles the lit materials
   * without (or with) shadow sampling; shadowMap.enabled skips the shadow pass. Off frees the shadow map's GPU target (2048²,
   * 1024² on a touch screen), and three.js makes a fresh one at the next shadowed frame, so switching presets back and forth
   * leaks nothing.
   */
  private setShadows(on: boolean): boolean {
    const sun = this.sun;
    if (this.renderer.shadowMap.enabled === on && sun.castShadow === on) return false;
    this.renderer.shadowMap.enabled = on;
    sun.castShadow = on;
    if (!on && sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
    return true;
  }

  /** Place the camera over `target` (world x/z) showing `span` of world height; shadows follow the view. */
  placeCamera(target: { x: number; z: number }, span: number, aspect: number): void {
    const camera = this.camera;
    const dist = span / 2 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    camera.position.set(target.x, Math.cos(TILT) * dist, target.z + Math.sin(TILT) * dist);
    camera.lookAt(target.x, 0, target.z);
    const sh = span * Math.max(1, aspect) * 0.62 + 4;
    if (Math.abs(sh - this.shadowSpan) > this.shadowSpan * 0.08) {
      this.shadowSpan = sh;
      const c = this.sun.shadow.camera;
      c.left = -sh; c.right = sh; c.top = sh; c.bottom = -sh; c.near = 1; c.far = 160;
      c.updateProjectionMatrix();
    }
    this.sun.position.set(target.x - 22, 45, target.z + 14);
    this.sun.target.position.set(target.x, 0, target.z);
  }

  /**
   * The cars and the player marker, every frame. Plain arguments rather than one object, so nothing is allocated (#187):
   * `meIdx` the local driver's car in race.cars; `under` that car is on the lower level of a crossing; `markerWanted` the
   * player marker should show (overview views, beneath a bridge); `span` the view's world height (main.ts curSpan) and
   * `vpH` the box height in CSS pixels.
   */
  syncCars(race: Race, poses: Pose[], dt: number, time: number, meIdx: number, under: boolean, markerWanted: boolean, span: number, vpH: number): void {
    const cars = race.cars;
    // plain loops (#187): no closure or iterator per frame
    for (let i = 0; i < cars.length; i++) {
      const c = cars[i];
      const v = this.visuals[i];
      const pose = poses[i];
      v.group.position.set(pose.x, pose.z, -pose.y);
      v.group.rotation.set(pose.roll, pose.h, pose.pitch, 'YXZ');
      // body roll from wobble / crash tumble
      if (c.mode === 'off' && c.off) {
        v.body.rotation.x = Math.sin(c.off.t * 9) * 0.25 * Math.max(0, 1 - c.off.t);
        v.body.rotation.z = Math.sin(c.off.t * 7) * 0.15 * Math.max(0, 1 - c.off.t);
      } else {
        v.body.rotation.x = c.wobble * Math.sin(time * 31 + i) * 0.12;
        v.body.rotation.z = -Math.min(0.06, c.v * 0.004) * (c.throttle - c.brake * 0.6);
      }
      const blink = c.mode === 'tow' ? Math.floor(time * 8) % 2 === 0 && c.towT < 0.9 : c.recoverT > 0 ? Math.floor(time * 12) % 2 === 0 : true;
      v.group.visible = blink;
      // held for an away driver (#74, Car.away from the server's snapshot): out of traffic, so drawn see-through on every client
      dimCar(v, c.away);
    }
    // bridge decks turn translucent while the player drives beneath them
    const target = under ? 0.28 : 1;
    this.bridgeFade += (target - this.bridgeFade) * Math.min(1, dt * 8);
    const bridgeMats = this.world.bridgeMats;
    for (let k = 0; k < bridgeMats.length; k++) bridgeMats[k].opacity = this.bridgeFade;
    const marker = this.marker;
    this.markerFade += ((markerWanted ? 1 : 0) - this.markerFade) * Math.min(1, dt * 8);
    marker.visible = this.markerFade > 0.02;
    if (marker.visible) {
      const mp = poses[meIdx];
      marker.position.set(mp.x, mp.z + Y0 + 0.05, -mp.y);
      marker.quaternion.copy(this.camera.quaternion);
      // span is the world height of the view, so this holds a constant on-screen size
      marker.scale.setScalar(Math.max(MARKER_MIN, (MARKER_PX * span) / vpH) * (1 + Math.sin(time * 3) * 0.04));
      const parts = marker.children;
      for (let k = 0; k < parts.length; k++) ((parts[k] as THREE.Mesh).material as THREE.MeshBasicMaterial).opacity = this.markerFade;
    }
  }

  /** The local driver's lane-change and pit arrows, own bay glow, penalty box and start lights. */
  syncArrows(race: Race, p: Car, time: number): void {
    const { laneArrow, pitArrow, arrowMat, pitArrowMat, world } = this;
    // lane change arrow: a pit route draws its choice for the next switch, straight when that means staying in lane
    const route = race.nextRoute(p);
    if (p.laneReq || p.change || route) {
      // the change itself or the next switch: both carry s0/s1, so nothing is copied per frame (#187)
      const sw: { s0: number; s1: number } = p.change ?? race.nextSwitch(p);
      const from = p.change ? p.change.from : Math.sign(p.laneSide) || 1;
      const to = p.change ? p.change.to : route ? route.to : -from;
      if (sw.s0 !== this.laneS0 || from !== this.laneFrom || to !== this.laneTo) {
        this.laneS0 = sw.s0; this.laneFrom = from; this.laneTo = to;
        laneArrow.geometry.dispose();
        const s0 = sw.s0, s1 = sw.s1, len = s1 - s0;
        laneArrow.geometry = arrowGeometry(s0 - 2.5, s1 + 1.2, (s) => T.LANE_HALF * (from + (to - from) * T.smooth((s - s0) / len)), 0.16);
      }
      laneArrow.visible = true;
      arrowMat.opacity = p.change ? 0.35 : 0.55 + Math.sin(time * 8) * 0.3;
      arrowMat.color.setHex(route && !route.override ? 0x22d3ee : 0xffd23f);
    } else laneArrow.visible = false;
    pitArrow.visible = route !== null;
    pitArrowMat.opacity = 0.55 + Math.sin(time * 8) * 0.3;
    if (route) {
      // cyan when the car will reach the entrance in the outside lane: the next switch only counts if it comes first
      const s = race.s(p);
      const side = T.ahead(s, race.nextSwitch(p).s0) < T.ahead(s, T.PIT_IN0) ? route.to : p.change ? p.change.to : p.laneSide;
      pitArrowMat.color.setHex(side < 0 ? 0x22d3ee : 0xff6b6b);
    }
    // the player's own bay glows while the car is heading for it (cyan, pulsing) and while it stands in it (green); no other bay is offered
    const bound = (p.mode === 'pitlane' && p.pitFuel && !p.serviced) || ((p.mode === 'race') && p.sgCtl && p.sgOwed <= 0);
    const glow = world.bayGlow;
    for (let j = 0; j < glow.length; j++) {
      const m = glow[j];
      const own = j === p.bayHome;
      const inIt = (p.mode === 'service' || p.mode === 'bayIn') && p.bay === j;
      m.color.setHex(inIt ? 0x3cff8a : 0x7dd3fc);
      m.opacity = inIt ? 0.45 : own && bound && race.bayFree(j, p) ? 0.25 + Math.sin(time * 7) * 0.15 : 0;
      m.visible = m.opacity > 0;
    }
    // penalty box: pulses red while the player owes a stop-and-go, solid while serving
    const owes = p.sgOwed > 0 && !p.finished;
    world.penGlow.opacity = !owes ? 0 : p.sgServing ? 0.5 : 0.25 + Math.sin(time * 7) * 0.15;
    world.penGlow.visible = world.penGlow.opacity > 0;
    world.penGlow.color.setHex(p.sgServing ? 0x3cff8a : 0xff4444);
    const lights = world.startLights;
    for (let i = 0; i < lights.length; i++) {
      const m = lights[i];
      const on = race.phase === 'countdown' && i < race.lights;
      m.emissive.setHex(on ? 0xff1a1a : 0x000000);
      m.emissiveIntensity = on ? 3 : 0;
      m.color.setHex(on ? 0xff3333 : 0x330000);
    }
  }

  render(): void { this.renderer.render(this.scene, this.camera); }

  /**
   * Tear the view down (#187): every geometry, material and texture in the scene (circuit, cars, ghost, marker, arrows), the
   * baked environment map's render target and the shadow map, then the renderer and its WebGL context; the canvas leaves the
   * page. The view cannot be used afterwards: a new View3D is built in its place. Returns the geometries and textures the
   * renderer still counted once the scene, environment and shadow map were freed, just before it was disposed (diagnostics:
   * no geometry, and at most one texture, three.js's own PBR lookup texture, which it shares between renderers and leaves to
   * the lost context).
   */
  dispose(): { geometries: number; textures: number } {
    disposeObject(this.scene);
    this.scene.environment = null;
    this.envTarget.dispose();
    const map = this.sun.shadow.map;
    if (map) { map.dispose(); this.sun.shadow.map = null; }
    this.visuals = [];
    const { geometries, textures } = this.renderer.info.memory;
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
    return { geometries, textures };
  }

  /** diagnostics (__game.info) */
  info(): { calls: number; tris: number; objects: number; frames: number; geometries: number; textures: number; antialias: boolean; shadows: boolean; castShadow: boolean; shadowMap: [number, number] | null; programs: number; warm: WarmStats } {
    const i = this.renderer.info;
    // what the renderer reports (#167): the context's real MSAA and the size of the shadow map it actually holds, if any
    const map = this.sun.shadow.map;
    return {
      calls: i.render.calls, tris: i.render.triangles, objects: this.world.root.children.length, frames: i.render.frame, geometries: i.memory.geometries, textures: i.memory.textures,
      antialias: this.renderer.getContext().getContextAttributes()?.antialias ?? false, shadows: this.renderer.shadowMap.enabled, castShadow: this.sun.castShadow, shadowMap: map ? [map.width, map.height] : null,
      programs: i.programs?.length ?? 0, warm: { ...this.warm },
    };
  }
}
