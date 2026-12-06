/**
 * Dice3DThrow (v2.21) — draws a physics throw (src/dice/diceSim.ts) as real 3D
 * dice in a WebGL canvas laid over the surface. Loaded LAZILY by DiceLayer, so
 * nobody downloads three.js's renderer or cannon-es until they see a roll.
 *
 * The faces are never decided here: the sim has already numbered each die so
 * the face it lands on top shows the roll. This file only paints and replays.
 *
 * Screen mapping: a perspective camera straight above the middle of the table,
 * framed so the FLOOR (y = 0) fills the canvas exactly. One world unit (a die's
 * radius) is `pxPerUnit` CSS pixels on the floor.
 */

import {
  AmbientLight, BufferGeometry, CanvasTexture, Color, DirectionalLight, Float32BufferAttribute,
  Group, HemisphereLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Quaternion,
  Scene, ShadowMaterial, SRGBColorSpace, Vector3, WebGLRenderer, PCFSoftShadowMap,
} from 'three';
import { dieShape, seedFrom, simulateThrow, type ShapeKind, type ThrowResult } from '../dice/diceSim.ts';
import type { DieResult } from '../dice/roll.ts';
import type { DieSkin } from './dieColors.ts';

export interface Throw3DOptions {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  /** Die size on screen, in CSS pixels (about its width). */
  dieSize: number;
  /** Keep dice clear of the chrome along the edges. */
  inset: { top: number; right: number; bottom: number; left: number };
  dice: DieResult[];
  rollId: string;
  skin: DieSkin;
  /** Table screens get soft shadows; phones skip them. */
  shadows: boolean;
}

export interface Throw3DHandle {
  /** Resolves when the dice have landed, with where each came to rest (CSS px). */
  landed: Promise<{ x: number; y: number }[]>;
  setCrit(index: number, crit: 'good' | 'bad' | null): void;
  /** Jump to the end (hidden tab, reduced motion asked mid-throw). */
  finish(): void;
  dispose(): void;
}

/** Can this device draw it at all? Checked once. */
let _webgl: boolean | null = null;
export function webglAvailable(): boolean {
  if (_webgl !== null) return _webgl;
  try {
    const c = document.createElement('canvas');
    _webgl = !!(c.getContext('webgl2') ?? c.getContext('webgl'));
  } catch { _webgl = false; }
  return _webgl;
}

export function throw3D(o: Throw3DOptions): Throw3DHandle {
  const pxPerUnit = o.dieSize / 1.9;
  const left = o.inset.left / pxPerUnit, top = o.inset.top / pxPerUnit;
  const W = Math.max(6, (o.width - o.inset.left - o.inset.right) / pxPerUnit);
  const D = Math.max(6, (o.height - o.inset.top - o.inset.bottom) / pxPerUnit);
  const sim: ThrowResult = simulateThrow({ dice: o.dice, seed: seedFrom(o.rollId), width: W, depth: D });

  const renderer = new WebGLRenderer({ canvas: o.canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(2, globalThis.devicePixelRatio || 1));
  renderer.setSize(o.width, o.height, false);
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.shadowMap.enabled = o.shadows;
  renderer.shadowMap.type = PCFSoftShadowMap;

  // World x/z of the whole canvas (the sim's table sits inside the insets).
  const fullW = o.width / pxPerUnit, fullD = o.height / pxPerUnit;
  const scene = new Scene();
  const camH = Math.max(fullW, fullD) * 2.2;
  const camera = new PerspectiveCamera(2 * Math.atan(fullD / 2 / camH) * 180 / Math.PI, o.width / o.height, 1, camH * 2);
  camera.position.set(fullW / 2, camH, fullD / 2);
  camera.up.set(0, 0, -1);
  camera.lookAt(fullW / 2, 0, fullD / 2);

  scene.add(new HemisphereLight(0xffffff, 0x444444, 1.2));
  scene.add(new AmbientLight(0xffffff, 0.35));
  const sun = new DirectionalLight(0xffffff, 1.9);
  sun.position.set(fullW * 0.2, camH * 0.6, fullD * 0.1);   // from the top left
  sun.target.position.set(fullW / 2, 0, fullD / 2);
  scene.add(sun, sun.target);
  if (o.shadows) {
    sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024);
    const cam = sun.shadow.camera;
    cam.left = -fullW; cam.right = fullW; cam.top = fullD; cam.bottom = -fullD; cam.far = camH * 2;
    const floor = new Mesh(new PlaneGeometry(fullW, fullD), new ShadowMaterial({ opacity: 0.28 }));
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(fullW / 2, 0, fullD / 2);
    floor.receiveShadow = true;
    scene.add(floor);
  }

  const table = new Group();
  table.position.set(left, 0, top);
  scene.add(table);

  const disposables: { dispose(): void }[] = [];
  const meshes: Mesh[] = [];
  const faceMats: MeshStandardMaterial[][] = [];
  o.dice.forEach((die, i) => {
    const t = sim.dice[i]!;
    const { geometry, materials } = _dieMesh(t.kind, t.labels, o.skin, die.dropped === true, t.topIndex, _uprightTurn(t.kind, t.topIndex, sim, i));
    const mesh = new Mesh(geometry, materials);
    mesh.castShadow = o.shadows;
    table.add(mesh);
    meshes.push(mesh);
    faceMats.push(materials);
    disposables.push(geometry, ...materials, ...materials.map((m) => m.map!).filter(Boolean));
  });

  const q = new Quaternion();
  const pose = (frame: number) => {
    const f = sim.frames[Math.min(frame, sim.frames.length - 1)]!.pose;
    meshes.forEach((m, i) => {
      m.position.set(f[i * 7]!, f[i * 7 + 1]!, f[i * 7 + 2]!);
      m.quaternion.copy(q.set(f[i * 7 + 3]!, f[i * 7 + 4]!, f[i * 7 + 5]!, f[i * 7 + 6]!));
    });
    renderer.render(scene, camera);
  };

  let raf = 0;
  let done = false;
  let resolveLanded!: (p: { x: number; y: number }[]) => void;
  const landed = new Promise<{ x: number; y: number }[]>((r) => { resolveLanded = r; });
  const rests = () => meshes.map((m) => {
    const v = new Vector3().copy(m.position).add(table.position).project(camera);
    return { x: (v.x + 1) / 2 * o.width, y: (1 - v.y) / 2 * o.height };
  });
  const end = () => {
    if (done) return;
    done = true;
    cancelAnimationFrame(raf);
    pose(sim.frames.length - 1);
    resolveLanded(rests());
  };
  // Timed by the clock: a hidden tab that throttles frames comes back to dice
  // that have landed, not to a throw still going.
  const startedAt = performance.now();
  const tick = () => {
    const frame = Math.floor((performance.now() - startedAt) / 1000 / sim.dt);
    if (frame >= sim.frames.length - 1) { end(); return; }
    pose(frame);
    raf = requestAnimationFrame(tick);
  };
  pose(0);
  raf = requestAnimationFrame(tick);

  return {
    landed,
    finish: end,
    setCrit(index, crit) {
      const mats = faceMats[index];
      const t = sim.dice[index];
      if (!mats || !t) return;
      // Light the face it landed on (a d4 reads at a corner: light them all).
      const targets = t.kind === 'd4' ? mats : [mats[t.topIndex]!];
      for (const m of targets) {
        m.emissive = new Color(crit === 'good' ? 0xf2c14e : crit === 'bad' ? 0x5a6476 : 0x000000);
        m.emissiveIntensity = crit === 'good' ? 0.45 : crit === 'bad' ? 0.35 : 0;
      }
      if (done) renderer.render(scene, camera);
    },
    dispose() {
      done = true;
      cancelAnimationFrame(raf);
      for (const d of disposables) d.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}

/** How far to turn the top face's numeral so it reads upright on screen. */
function _uprightTurn(kind: ShapeKind, topIndex: number, sim: ThrowResult, i: number): number {
  if (kind === 'd4') return 0;
  const shape = dieShape(kind);
  const face = shape.faces[topIndex]!;
  const u = new Vector3().subVectors(shape.verts[face.idx[0]!]!, face.center).normalize();
  const f = sim.frames[sim.frames.length - 1]!.pose;
  u.applyQuaternion(new Quaternion(f[i * 7 + 3]!, f[i * 7 + 4]!, f[i * 7 + 5]!, f[i * 7 + 6]!));
  // Screen: x right = +x, y down = +z. Canvas up currently points at angle phi
  // clockwise from screen up; turning the text by -phi stands it up.
  const phi = Math.atan2(u.x, -u.z);
  return -phi;
}

// ─── Meshes ──────────────────────────────────────────────────────────────

/** One die: a geometry with a material group per face, each face carrying its
 *  label on a small canvas texture, mapped flat across the face. */
function _dieMesh(kind: ShapeKind, labels: string[], skin: DieSkin, dropped: boolean, topIndex: number, topTurn: number) {
  const shape = dieShape(kind);
  const pos: number[] = [], uv: number[] = [], nrm: number[] = [];
  const geometry = new BufferGeometry();
  const materials: MeshStandardMaterial[] = [];
  let start = 0;
  shape.faces.forEach((face, fi) => {
    const corners = face.idx.map((i) => shape.verts[i]!);
    const radius = Math.max(...corners.map((c) => c.distanceTo(face.center)));
    // A d4 shows its corner numbers; the face's "up" is towards corner 0.
    const u = new Vector3().subVectors(corners[0]!, face.center).normalize();
    const w = new Vector3().crossVectors(u, face.normal);   // canvas x, seen from outside
    const toUv = (p: Vector3) => {
      const d = new Vector3().subVectors(p, face.center);
      return [0.5 + d.dot(w) / (2 * radius), 0.5 + d.dot(u) / (2 * radius)];
    };
    for (let k = 1; k < corners.length - 1; k++) {
      for (const p of [corners[0]!, corners[k]!, corners[k + 1]!]) {
        pos.push(p.x, p.y, p.z);
        nrm.push(face.normal.x, face.normal.y, face.normal.z);
        uv.push(...toUv(p));
      }
    }
    const count = (corners.length - 2) * 3;
    geometry.addGroup(start, count, fi);
    start += count;

    const texts = kind === 'd4'
      ? face.idx.map((vi, k) => ({ text: labels[vi]!, at: toUv(corners[k]!) as [number, number] }))
      : [{ text: labels[fi] ?? '', at: [0.5, 0.5] as [number, number] }];
    const map = _faceTexture(texts, skin, kind, fi === topIndex && kind !== 'd4' ? topTurn : 0);
    materials.push(new MeshStandardMaterial({
      map, roughness: 0.38, metalness: 0.05,
      transparent: dropped, opacity: dropped ? 0.4 : 1,
    }));
  });
  geometry.setAttribute('position', new Float32BufferAttribute(pos, 3));
  geometry.setAttribute('normal', new Float32BufferAttribute(nrm, 3));
  geometry.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  return { geometry, materials };
}

const TEX = 128;

function _faceTexture(texts: { text: string; at: [number, number] }[], skin: DieSkin, kind: ShapeKind, turn: number): CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = TEX;
  const g = c.getContext('2d')!;
  // Body: a soft gradient from the lit tone to the shaded one, like a resin die.
  const grad = g.createLinearGradient(0, 0, TEX, TEX);
  grad.addColorStop(0, skin.hi);
  grad.addColorStop(0.55, skin.base);
  grad.addColorStop(1, skin.lo);
  g.fillStyle = grad;
  g.fillRect(0, 0, TEX, TEX);
  g.fillStyle = skin.ink;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  // The face it lands on reads upright on screen, as you'd turn a die to read it.
  if (turn) { g.translate(TEX / 2, TEX / 2); g.rotate(turn); g.translate(-TEX / 2, -TEX / 2); }
  for (const { text, at } of texts) {
    const corner = kind === 'd4';
    const many = kind === 'd20' || kind === 'd12' || kind === 'd10';
    const size = corner ? 34 : text.length > 2 ? 34 : text.length > 1 ? (many ? 54 : 56) : (many ? 66 : 70);
    g.font = `700 ${size}px system-ui, -apple-system, "Segoe UI", sans-serif`;
    // d4 corner numbers sit a little in from the corner, towards the centre.
    const x = corner ? (at[0] * 0.62 + 0.5 * 0.38) * TEX : at[0] * TEX;
    const y = corner ? (1 - (at[1] * 0.62 + 0.5 * 0.38)) * TEX : (1 - at[1]) * TEX;
    if (corner) {
      // Each corner number stands with its head towards its corner, like a real
      // d4, so the number at the top point reads upright from any side.
      g.save();
      g.translate(x, y);
      g.rotate(Math.atan2(x - TEX / 2, TEX / 2 - y));
      g.fillText(text, 0, 0);
      g.restore();
      continue;
    }
    g.fillText(text, x, y);
    // A 6 and a 9 are told apart the way real dice do it.
    if (!corner && (text === '6' || text === '9')) g.fillRect(x - 12, y + size * 0.42, 24, 4);
  }
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}
