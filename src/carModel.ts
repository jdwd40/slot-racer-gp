import * as THREE from 'three';
import { mergeSimple, simpleGeometry } from './gfx';

/**
 * A car is two meshes sharing one material (#198): the body, which rolls and tumbles on its own, and the four wheels. Every
 * part is merged into them and picks its paint, roughness, metalness and glow from a small per-car atlas, so a car costs two
 * draws (and two shadow draws) instead of twenty-one. The wheels are plain cylinders, so spinning them never showed: they no
 * longer turn.
 */
export interface CarVisual { group: THREE.Group; body: THREE.Group; dimmed?: boolean; }

/** Opacity of a car drawn as held (#74): clearly there, clearly not racing, like the personal-best ghost (0.42) but firmer. */
export const HELD_OPACITY = 0.45;

/**
 * Draw a car dimmed (translucent) or normally. Used for a car the server holds for an away driver (#74): it is out of traffic
 * and the others drive through its spot, so it must read as not solid. Each car has its own material (makeCar), so this never
 * touches another car; the original transparency is kept on the material and restored exactly. Only a change does any work.
 */
export function dimCar(v: CarVisual, on: boolean): void {
  if (!!v.dimmed === on) return;
  v.dimmed = on;
  v.group.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
      const ud = mat.userData as { solid?: { transparent: boolean; opacity: number; depthWrite: boolean } };
      if (on) {
        ud.solid ??= { transparent: mat.transparent, opacity: mat.opacity, depthWrite: mat.depthWrite };
        mat.transparent = true; mat.opacity = ud.solid.opacity * HELD_OPACITY; mat.depthWrite = false;
      } else if (ud.solid) {
        mat.transparent = ud.solid.transparent; mat.opacity = ud.solid.opacity; mat.depthWrite = ud.solid.depthWrite;
      }
      mat.needsUpdate = true;
    }
    // a see-through car casting a solid shadow would still look solid: its own shadow goes while it is held
    const mu = m.userData as { cast?: boolean };
    if (on) { mu.cast ??= m.castShadow; m.castShadow = false; } else if (mu.cast !== undefined) m.castShadow = mu.cast;
  });
}

/** One surface of the car: colour, roughness, metalness and optional glow (colour and intensity), as the separate materials had. */
interface Surface { color: number; rough: number; metal: number; glow?: [number, number]; }

// the atlas: the number roundel on the left 64x64, one 16 px cell per surface on the right (4x4)
const AW = 128, AH = 64, CELL = 16;
const cellUv = (i: number): [number, number] => [(64 + (i % 4) * CELL + CELL / 2) / AW, 1 - (Math.floor(i / 4) * CELL + CELL / 2) / AH];

/** Slot car facing +X, ~1.4 long, 0.6 wide. */
export function makeCar(color: number, num: number, isPlayer: boolean): CarVisual {
  const group = new THREE.Group();
  const body = new THREE.Group();
  group.add(body);
  const surfaces: Surface[] = [
    { color, rough: 0.28, metal: 0.35 }, // 0 paint
    { color: 0x16181c, rough: 0.5, metal: 0.3 }, // 1 dark
    { color: 0x0e1626, rough: 0.08, metal: 0.6 }, // 2 canopy glass
    { color: isPlayer ? 0xffffff : 0xf2f2f2, rough: 0.3, metal: 0 }, // 3 helmet
    { color: 0xffffff, rough: 0.35, metal: 0 }, // 4 stripes
    { color: 0xfff6c8, rough: 0.2, metal: 0, glow: [0xfff2b0, 0.6] }, // 5 headlights
    { color: 0xff2020, rough: 0.3, metal: 0, glow: [0xff0000, 0.5] }, // 6 tail lights
    { color: 0x101010, rough: 0.85, metal: 0 }, // 7 tyre rubber
    { color: 0xd0d4da, rough: 0.25, metal: 0.9 }, // 8 hubs
  ];
  const PAINT = 0, DARK = 1, GLASS = 2, HELMET = 3, STRIPE = 4, HEAD = 5, TAIL = 6, RUBBER = 7, HUB = 8, ROUNDEL = -1;
  const hex = (c: number): string => `#${c.toString(16).padStart(6, '0')}`;
  // colour (sRGB), roughness in G and metalness in B (linear data), glow (sRGB, intensity folded in)
  const atlas = (paint: (g: CanvasRenderingContext2D) => void, colorSpace: THREE.ColorSpace): THREE.CanvasTexture => {
    const c = document.createElement('canvas'); c.width = AW; c.height = AH;
    paint(c.getContext('2d')!);
    const t = new THREE.CanvasTexture(c); t.colorSpace = colorSpace;
    return t;
  };
  const cells = (g: CanvasRenderingContext2D, style: (s: Surface) => string): void => {
    surfaces.forEach((s, i) => { g.fillStyle = style(s); g.fillRect(64 + (i % 4) * CELL, Math.floor(i / 4) * CELL, CELL, CELL); });
  };
  const rm = (rough: number, metal: number): string => `rgb(0,${Math.round(rough * 255)},${Math.round(metal * 255)})`;
  const map = atlas((g) => {
    // the roundel: white disc and number, on the paint it sits on (it was a transparent decal on the car's paint before)
    g.fillStyle = hex(color); g.fillRect(0, 0, 64, 64);
    g.fillStyle = '#fff'; g.beginPath(); g.arc(32, 32, 30, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#111'; g.font = 'bold 40px Arial, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(String(num), 32, 34);
    cells(g, (s) => hex(s.color));
  }, THREE.SRGBColorSpace);
  const rough = atlas((g) => { g.fillStyle = rm(0.4, 0); g.fillRect(0, 0, AW, AH); cells(g, (s) => rm(s.rough, s.metal)); }, THREE.NoColorSpace);
  const glow = atlas((g) => {
    g.fillStyle = '#000'; g.fillRect(0, 0, AW, AH);
    cells(g, (s) => (s.glow ? `#${new THREE.Color(s.glow[0]).multiplyScalar(s.glow[1]).getHexString()}` : '#000'));
  }, THREE.SRGBColorSpace);
  const mat = new THREE.MeshStandardMaterial({
    map, roughnessMap: rough, metalnessMap: rough, emissiveMap: glow, emissive: 0xffffff, roughness: 1, metalness: 1, envMapIntensity: 1.2,
  });

  /** a part placed (scale, then position) in its mesh's space, its surface's cell (or the roundel) as its texture coordinates */
  const part = (out: THREE.BufferGeometry[], geo: THREE.BufferGeometry, surface: number, at: [number, number, number], scale?: [number, number, number]): void => {
    const g = simpleGeometry(geo);
    if (scale) g.scale(...scale);
    g.translate(...at);
    const uv = g.getAttribute('uv') as THREE.BufferAttribute;
    for (let i = 0; i < uv.count; i++) {
      if (surface === ROUNDEL) uv.setXY(i, uv.getX(i) * 0.5, uv.getY(i));
      else uv.setXY(i, ...cellUv(surface));
    }
    out.push(g);
  };
  const bodyParts: THREE.BufferGeometry[] = [], wheelParts: THREE.BufferGeometry[] = [];

  // chassis outline (x forward, y lateral)
  const half: [number, number][] = [[0.7, 0.1], [0.62, 0.2], [0.5, 0.25], [0.3, 0.26], [0.16, 0.21], [-0.2, 0.22], [-0.32, 0.28], [-0.62, 0.28], [-0.7, 0.22]];
  const shp = new THREE.Shape();
  shp.moveTo(half[0][0], -half[0][1]);
  for (const [x, y] of half) shp.lineTo(x, -y);
  for (let i = half.length - 1; i >= 0; i--) shp.lineTo(half[i][0], half[i][1]);
  shp.closePath();
  const cg = new THREE.ExtrudeGeometry(shp, { depth: 0.08, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.03, bevelSegments: 3 });
  cg.rotateX(-Math.PI / 2);
  part(bodyParts, cg, PAINT, [0, 0.06, 0]);
  // engine cover / sidepods hump
  part(bodyParts, new THREE.SphereGeometry(1, 20, 12), PAINT, [-0.18, 0.19, 0], [0.42, 0.1, 0.19]);
  // canopy
  part(bodyParts, new THREE.SphereGeometry(1, 18, 10, 0, Math.PI * 2, 0, Math.PI / 2), GLASS, [0.08, 0.2, 0], [0.24, 0.11, 0.14]);
  // helmet
  part(bodyParts, new THREE.SphereGeometry(0.055, 12, 8), HELMET, [-0.02, 0.27, 0]);
  // stripes
  part(bodyParts, new THREE.BoxGeometry(0.42, 0.006, 0.05), STRIPE, [0.47, 0.185, 0]);
  part(bodyParts, new THREE.BoxGeometry(0.3, 0.006, 0.05), STRIPE, [-0.52, 0.185, 0]);
  // number roundels
  for (const side of [-1, 1]) {
    const rg = new THREE.CircleGeometry(0.085, 20); rg.rotateX(-Math.PI / 2); rg.rotateY(-Math.PI / 2);
    part(bodyParts, rg, ROUNDEL, [-0.38, 0.188, side * 0.15]);
  }
  // rear wing
  part(bodyParts, new THREE.BoxGeometry(0.14, 0.025, 0.62), PAINT, [-0.62, 0.32, 0]);
  for (const z of [-0.31, 0.31]) part(bodyParts, new THREE.BoxGeometry(0.18, 0.12, 0.02), DARK, [-0.62, 0.28, z]);
  for (const z of [-0.12, 0.12]) part(bodyParts, new THREE.BoxGeometry(0.04, 0.12, 0.02), DARK, [-0.6, 0.24, z]);
  // front splitter
  part(bodyParts, new THREE.BoxGeometry(0.12, 0.02, 0.56), DARK, [0.66, 0.05, 0]);
  // head and tail lights
  for (const z of [-0.13, 0.13]) part(bodyParts, new THREE.BoxGeometry(0.04, 0.03, 0.08), HEAD, [0.66, 0.13, z]);
  for (const z of [-0.2, 0.2]) part(bodyParts, new THREE.BoxGeometry(0.02, 0.03, 0.08), TAIL, [-0.71, 0.12, z]);

  // wheels: tyre and hub
  for (const [x, r, w] of [[0.42, 0.11, 0.1], [-0.42, 0.125, 0.13]] as [number, number, number][]) {
    for (const z of [-1, 1]) {
      const at: [number, number, number] = [x, r, z * (0.28 + w / 2 - 0.04)];
      const wg = new THREE.CylinderGeometry(r, r, w, 16); wg.rotateX(Math.PI / 2);
      part(wheelParts, wg, RUBBER, at);
      const hg = new THREE.CylinderGeometry(r * 0.55, r * 0.55, w + 0.005, 10); hg.rotateX(Math.PI / 2);
      part(wheelParts, hg, HUB, at);
    }
  }
  const merged = (parts: THREE.BufferGeometry[]): THREE.Mesh => {
    const m = new THREE.Mesh(mergeSimple(parts), mat); m.castShadow = true;
    for (const p of parts) p.dispose();
    return m;
  };
  body.add(merged(bodyParts));
  group.add(merged(wheelParts));
  return { group, body };
}

/**
 * The one player marker: a hollow ring with a pointer on top, unit ring radius, facing +Z.
 * The dark outline keeps the shape readable on any surface or livery, and the open centre leaves the car and its neighbours visible.
 */
export function makePlayerMarker(): THREE.Group {
  const marker = new THREE.Group();
  const layer = (color: number, inner: number, outer: number, halfBase: number, tipY: number, topY: number, order: number): void => {
    const pointer = new THREE.Shape([new THREE.Vector2(0, tipY), new THREE.Vector2(halfBase, topY), new THREE.Vector2(-halfBase, topY)]);
    const m = new THREE.Mesh(
      mergeSimple([new THREE.RingGeometry(inner, outer, 40), new THREE.ShapeGeometry(pointer)]),
      new THREE.MeshBasicMaterial({ color, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }),
    );
    m.renderOrder = order;
    marker.add(m);
  };
  layer(0x14110c, 0.7, 1.1, 0.6, 0.82, 1.85, 20);
  layer(0xffe066, 0.8, 1, 0.4, 1, 1.72, 21);
  marker.visible = false;
  return marker;
}

/** The personal-best ghost's car (src/ghost.ts GhostPlayer.attach): see-through, no shadows, drawn over the cars it overlaps. */
export function makeGhostCar(): CarVisual {
  const v = makeCar(0x7dd3fc, 0, false);
  v.group.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    m.castShadow = false; m.receiveShadow = false;
    const mats = Array.isArray(m.material) ? m.material : [m.material];
    for (const mat of mats) { mat.transparent = true; mat.opacity = 0.42; mat.depthWrite = false; }
    m.renderOrder = 6;
  });
  v.group.visible = false;
  return v;
}
