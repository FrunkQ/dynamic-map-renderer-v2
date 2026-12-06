/**
 * diceSim (v2.21) — a real physics throw that still lands on the faces the
 * roller decided. Pure: no DOM, no WebGL, so it is unit-tested in Node.
 *
 * "Simulate, then relabel":
 *   1. Throw the dice with a seeded physics world (cannon-es) until they rest.
 *   2. Read which face (or, for a d4, which corner) ended up on top.
 *   3. Number the die so that face shows the decided value.
 * The animation is then a replay of the recorded frames. Because the relabel
 * happens after each screen's own simulation, the faces always match the roll
 * even if two browsers' floating point drifts apart by a hair; with the same
 * seed they also throw the same way.
 *
 * Units: one world unit is a die's radius. x/z is the table, y is up.
 */

import * as CANNON from 'cannon-es';
import {
  BufferGeometry, DodecahedronGeometry, IcosahedronGeometry, OctahedronGeometry,
  TetrahedronGeometry, Float32BufferAttribute, Vector3,
} from 'three';
import type { DieResult } from './roll.ts';

// ─── Shapes ──────────────────────────────────────────────────────────────

export type ShapeKind = 'd4' | 'd6' | 'd8' | 'd10' | 'd12' | 'd20';

export interface DieFace {
  /** Indices into `verts`, counter-clockwise seen from outside. */
  idx: number[];
  normal: Vector3;
  center: Vector3;
}

export interface DieShape {
  kind: ShapeKind;
  verts: Vector3[];
  faces: DieFace[];
}

/** Which physical shape a die is thrown as. Anything unusual is a cube with
 *  its number on it, as the 2D dice already do. */
export function shapeKindFor(sides: number | 'F'): ShapeKind {
  switch (sides) {
    case 4: return 'd4';
    case 8: return 'd8';
    case 10: case 100: return 'd10';
    case 12: return 'd12';
    case 20: return 'd20';
    default: return 'd6';
  }
}

const _shapes = new Map<ShapeKind, DieShape>();

export function dieShape(kind: ShapeKind): DieShape {
  let s = _shapes.get(kind);
  if (!s) { s = _build(kind); _shapes.set(kind, s); }
  return s;
}

function _build(kind: ShapeKind): DieShape {
  let geom: BufferGeometry;
  switch (kind) {
    case 'd4':  geom = new TetrahedronGeometry(1.25); break;
    case 'd6':  geom = _cube(0.82); break;
    case 'd8':  geom = new OctahedronGeometry(1.1); break;
    case 'd10': geom = _trapezohedron(1); break;
    case 'd12': geom = new DodecahedronGeometry(1.05); break;
    case 'd20': geom = new IcosahedronGeometry(1.1); break;
  }
  return { kind, ..._facesOf(geom) };
}

/** Group a triangle soup into flat faces (by normal) with shared vertices. */
function _facesOf(geom: BufferGeometry): { verts: Vector3[]; faces: DieFace[] } {
  const g = geom.index ? geom.toNonIndexed() : geom;
  const pos = g.getAttribute('position');
  const verts: Vector3[] = [];
  const vIndex = (v: Vector3): number => {
    const i = verts.findIndex((w) => w.distanceToSquared(v) < 1e-8);
    if (i >= 0) return i;
    verts.push(v.clone());
    return verts.length - 1;
  };
  const groups: { normal: Vector3; idx: Set<number> }[] = [];
  for (let t = 0; t < pos.count; t += 3) {
    const a = new Vector3().fromBufferAttribute(pos, t);
    const b = new Vector3().fromBufferAttribute(pos, t + 1);
    const c = new Vector3().fromBufferAttribute(pos, t + 2);
    const n = new Vector3().subVectors(b, a).cross(new Vector3().subVectors(c, a)).normalize();
    let grp = groups.find((x) => x.normal.dot(n) > 0.999);
    if (!grp) { grp = { normal: n, idx: new Set() }; groups.push(grp); }
    grp.idx.add(vIndex(a)); grp.idx.add(vIndex(b)); grp.idx.add(vIndex(c));
  }
  const faces = groups.map(({ normal, idx }) => {
    const ids = [...idx];
    const center = ids.reduce((s, i) => s.add(verts[i]!), new Vector3()).divideScalar(ids.length);
    // Order the corners counter-clockwise around the outward normal.
    const u = new Vector3().subVectors(verts[ids[0]!]!, center).normalize();
    const w = new Vector3().crossVectors(normal, u);
    ids.sort((p, q) => {
      const dp = new Vector3().subVectors(verts[p]!, center), dq = new Vector3().subVectors(verts[q]!, center);
      return Math.atan2(dp.dot(w), dp.dot(u)) - Math.atan2(dq.dot(w), dq.dot(u));
    });
    return { idx: ids, normal, center };
  });
  return { verts, faces };
}

function _cube(h: number): BufferGeometry {
  const v = (x: number, y: number, z: number) => [x * h, y * h, z * h];
  const quads = [
    [v(1, -1, -1), v(1, 1, -1), v(1, 1, 1), v(1, -1, 1)],
    [v(-1, -1, 1), v(-1, 1, 1), v(-1, 1, -1), v(-1, -1, -1)],
    [v(-1, 1, -1), v(-1, 1, 1), v(1, 1, 1), v(1, 1, -1)],
    [v(-1, -1, 1), v(-1, -1, -1), v(1, -1, -1), v(1, -1, 1)],
    [v(-1, -1, 1), v(1, -1, 1), v(1, 1, 1), v(-1, 1, 1)],
    [v(1, -1, -1), v(-1, -1, -1), v(-1, 1, -1), v(1, 1, -1)],
  ];
  return _quadsToGeometry(quads);
}

/** A d10: a pentagonal trapezohedron, ten kites. The apex height is solved so
 *  each kite is flat. */
function _trapezohedron(r: number): BufferGeometry {
  const h = 0.105 * r;
  const ring = (i: number, up: boolean) => {
    const a = (i * 36) * Math.PI / 180;
    return new Vector3(Math.cos(a) * r, up ? h : -h, Math.sin(a) * r);
  };
  // Kite: apex T, ring(0,up), ring(1,down), ring(2,up). Solve T.y so it is planar.
  const p0 = ring(0, true), p1 = ring(1, false), p2 = ring(2, true);
  const n = new Vector3().subVectors(p1, p0).cross(new Vector3().subVectors(p2, p0));
  // Plane through p0 with normal n meets the axis (x=z=0) at y = (n·p0)/n.y.
  const H = n.dot(p0) / n.y;
  const top = new Vector3(0, H, 0), bot = new Vector3(0, -H, 0);
  const quads: number[][][] = [];
  for (let k = 0; k < 5; k++) {
    const i = k * 2;
    // Upper kite: top, ring(i,up) .. ring(i+1,down) .. ring(i+2,up). CCW from outside.
    quads.push([top, ring(i + 2, true), ring(i + 1, false), ring(i, true)].map((p) => p.toArray()));
    // Lower kite: bottom, ring(i+1,down), ring(i+2,up), ring(i+3,down).
    quads.push([bot, ring(i + 1, false), ring(i + 2, true), ring(i + 3, false)].map((p) => p.toArray()));
  }
  return _quadsToGeometry(quads);
}

function _quadsToGeometry(quads: number[][][]): BufferGeometry {
  const out: number[] = [];
  for (const q of quads) {
    const [a, b, c, d] = q as [number[], number[], number[], number[]];
    out.push(...a, ...b, ...c, ...a, ...c, ...d);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(out, 3));
  return g;
}

// ─── The throw ───────────────────────────────────────────────────────────

export interface ThrowSpec {
  dice: Pick<DieResult, 'sides' | 'value' | 'dropped'>[];
  seed: number;
  /** The table, in world units (x across, z down the screen). */
  width: number;
  depth: number;
}

export interface SimFrame {
  /** Per die: x, y, z, then quaternion x, y, z, w. */
  pose: Float32Array;
}

export interface ThrownDie {
  kind: ShapeKind;
  /** The label each face shows (d4: each CORNER, by vertex index). */
  labels: string[];
  /** The face (d4: the corner) that ended up on top. */
  topIndex: number;
}

export interface ThrowResult {
  frames: SimFrame[];
  dice: ThrownDie[];
  /** True when every die came to rest before the time cap. */
  settled: boolean;
  /** Seconds per frame. */
  dt: number;
}

const DT = 1 / 60;
const MAX_STEPS = 60 * 6;
const GRAVITY = -70;

/** Throw the dice and record every frame. Deterministic for a given spec. */
export function simulateThrow(spec: ThrowSpec): ThrowResult {
  const rnd = mulberry32(spec.seed);
  const world = new CANNON.World({ gravity: new CANNON.Vec3(0, GRAVITY, 0) });
  world.allowSleep = true;
  world.broadphase = new CANNON.NaiveBroadphase();
  (world.solver as CANNON.GSSolver).iterations = 14;
  const table = new CANNON.Material('table');
  const dieMat = new CANNON.Material('die');
  world.addContactMaterial(new CANNON.ContactMaterial(table, dieMat, { friction: 0.35, restitution: 0.32 }));
  world.addContactMaterial(new CANNON.ContactMaterial(dieMat, dieMat, { friction: 0.2, restitution: 0.5 }));

  // Floor and four walls (planes face inwards).
  const plane = (pos: CANNON.Vec3, axis: CANNON.Vec3, angle: number) => {
    const b = new CANNON.Body({ mass: 0, material: table, shape: new CANNON.Plane() });
    b.position.copy(pos);
    b.quaternion.setFromAxisAngle(axis, angle);
    world.addBody(b);
  };
  const W = spec.width, D = spec.depth;
  plane(new CANNON.Vec3(0, 0, 0), new CANNON.Vec3(1, 0, 0), -Math.PI / 2);
  plane(new CANNON.Vec3(0, 0, 0), new CANNON.Vec3(0, 1, 0), Math.PI / 2);   // x = 0, facing +x
  plane(new CANNON.Vec3(W, 0, 0), new CANNON.Vec3(0, 1, 0), -Math.PI / 2);  // x = W, facing -x
  plane(new CANNON.Vec3(0, 0, 0), new CANNON.Vec3(0, 1, 0), 0);             // z = 0, facing +z
  plane(new CANNON.Vec3(0, 0, D), new CANNON.Vec3(0, 1, 0), Math.PI);       // z = D, facing -z

  // In from the left or the right edge, towards the middle, with some spread.
  const fromLeft = rnd() < 0.5;
  const bodies: CANNON.Body[] = [];
  spec.dice.forEach((die, i) => {
    const shape = dieShape(shapeKindFor(die.sides));
    const poly = new CANNON.ConvexPolyhedron({
      vertices: shape.verts.map((v) => new CANNON.Vec3(v.x, v.y, v.z)),
      faces: shape.faces.map((f) => f.idx),
    });
    const body = new CANNON.Body({ mass: 1, material: dieMat, shape: poly, sleepSpeedLimit: 0.45, sleepTimeLimit: 0.2 });
    const row = Math.floor(i / 4), col = i % 4;
    body.position.set(
      fromLeft ? 2 + row * 2.4 : W - 2 - row * 2.4,
      3 + rnd() * 2,
      D * (0.3 + 0.4 * rnd()) + (col - 1.5) * 1.2,
    );
    body.position.z = Math.min(D - 1.5, Math.max(1.5, body.position.z));
    body.position.x = Math.min(W - 1.5, Math.max(1.5, body.position.x));
    body.quaternion.setFromEuler(rnd() * 6.283, rnd() * 6.283, rnd() * 6.283);
    const speed = Math.min(30, W * (0.9 + 0.5 * rnd()));
    body.velocity.set((fromLeft ? 1 : -1) * speed, -2 - rnd() * 4, (rnd() - 0.5) * speed * 0.6);
    body.angularVelocity.set((rnd() - 0.5) * 30, (rnd() - 0.5) * 30, (rnd() - 0.5) * 30);
    body.linearDamping = 0.2;
    body.angularDamping = 0.3;
    world.addBody(body);
    bodies.push(body);
  });

  const frames: SimFrame[] = [];
  const record = () => {
    const pose = new Float32Array(bodies.length * 7);
    bodies.forEach((b, i) => {
      pose.set([b.position.x, b.position.y, b.position.z, b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w], i * 7);
    });
    frames.push({ pose });
  };
  record();
  let settled = false;
  for (let step = 0; step < MAX_STEPS; step++) {
    world.step(DT);
    record();
    if (step > 20 && bodies.every((b) => b.sleepState === CANNON.Body.SLEEPING)) { settled = true; break; }
  }

  const dice = spec.dice.map((die, i) => {
    const b = bodies[i]!;
    const q = new CANNON.Quaternion(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w);
    const kind = shapeKindFor(die.sides);
    const topIndex = topOf(kind, q);
    return { kind, topIndex, labels: labelsFor(die, kind, topIndex) };
  });
  return { frames, dice, settled, dt: DT };
}

/** The face (d4: the corner) pointing most nearly up, for a die at `q`. */
export function topOf(kind: ShapeKind, q: { vmult: (v: CANNON.Vec3) => CANNON.Vec3 }): number {
  const shape = dieShape(kind);
  let best = -Infinity, bestI = 0;
  const list = kind === 'd4' ? shape.verts : shape.faces.map((f) => f.normal);
  list.forEach((v, i) => {
    const w = q.vmult(new CANNON.Vec3(v.x, v.y, v.z));
    const up = kind === 'd4' ? w.y : w.y / Math.hypot(w.x, w.y, w.z);
    if (up > best) { best = up; bestI = i; }
  });
  return bestI;
}

/** Number the die so the top shows the decided value; the rest keep their
 *  usual numbers (the value that was on top moves to where the decided one was). */
export function labelsFor(die: Pick<DieResult, 'sides' | 'value'>, kind: ShapeKind, topIndex: number): string[] {
  const n = kind === 'd4' ? 4 : dieShape(kind).faces.length;
  let labels: string[];
  if (die.sides === 'F') labels = ['+', '−', '0', '+', '−', '0'];
  else if (kind === 'd10' && die.sides === 100) labels = Array.from({ length: n }, (_, i) => `${i}0`.replace(/^00$/, '00'));
  else if (kind === 'd10') labels = Array.from({ length: n }, (_, i) => String(i + 1));
  else labels = Array.from({ length: n }, (_, i) => String(i + 1));
  const want = die.sides === 'F' ? (die.value > 0 ? '+' : die.value < 0 ? '−' : '0') : String(die.value);
  const at = labels.indexOf(want);
  if (at >= 0) { labels[at] = labels[topIndex]!; labels[topIndex] = want; }
  else labels[topIndex] = want;   // a burst total, or a d7 on a cube: just print it
  return labels;
}

/** Small, fast, seedable. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A seed from a roll id, so every screen throws a given roll the same way. */
export function seedFrom(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}
