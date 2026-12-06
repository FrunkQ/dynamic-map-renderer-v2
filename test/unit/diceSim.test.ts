import { describe, it, expect } from 'vitest';
import { dieShape, labelsFor, seedFrom, simulateThrow, shapeKindFor, type ShapeKind } from '../../src/dice/diceSim.ts';

describe('diceSim — a physics throw that lands on the decided faces', () => {
  it('builds every shape as a closed solid with outward faces', () => {
    const want: Record<ShapeKind, number> = { d4: 4, d6: 6, d8: 8, d10: 10, d12: 12, d20: 20 };
    for (const k of Object.keys(want) as ShapeKind[]) {
      const s = dieShape(k);
      expect(s.faces.length).toBe(want[k]);
      for (const f of s.faces) expect(f.center.dot(f.normal)).toBeGreaterThan(0);
    }
  });

  it('the face on top always shows the decided value', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const dice = [
        { sides: 20, value: 1 + (seed % 20) }, { sides: 6, value: 1 + (seed % 6) },
        { sides: 4, value: 1 + (seed % 4) }, { sides: 10, value: 1 + (seed % 10) },
        { sides: 'F' as const, value: (seed % 3) - 1 }, { sides: 10, value: 17 },
      ];
      const r = simulateThrow({ dice, seed, width: 24, depth: 16 });
      r.dice.forEach((d, i) => {
        const v = dice[i]!.value, sides = dice[i]!.sides;
        const want = sides === 'F' ? (v > 0 ? '+' : v < 0 ? '−' : '0') : String(v);
        expect(d.labels[d.topIndex]).toBe(want);
      });
    }
  });

  it('settles inside the table, in a couple of seconds', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const W = seed % 2 ? 30 : 10, D = seed % 2 ? 16 : 24;
      const dice = Array.from({ length: 1 + (seed % 10) }, (_, i) => ({ sides: [4, 6, 8, 10, 12, 20][i % 6]!, value: 1 }));
      const r = simulateThrow({ dice, seed, width: W, depth: D });
      expect(r.frames.length * r.dt).toBeLessThan(6.1);
      const last = r.frames.at(-1)!.pose;
      for (let i = 0; i < dice.length; i++) {
        expect(last[i * 7]!).toBeGreaterThan(0); expect(last[i * 7]!).toBeLessThan(W);
        expect(last[i * 7 + 2]!).toBeGreaterThan(0); expect(last[i * 7 + 2]!).toBeLessThan(D);
        expect(last[i * 7 + 1]!).toBeGreaterThan(0);
      }
    }
  });

  it('is deterministic: the same roll throws the same way on every screen', () => {
    const spec = { dice: [{ sides: 20, value: 7 }, { sides: 8, value: 3 }], seed: seedFrom('roll-abc'), width: 20, depth: 14 };
    const a = simulateThrow(spec), b = simulateThrow(spec);
    expect(a.frames.length).toBe(b.frames.length);
    expect(Array.from(a.frames.at(-1)!.pose)).toEqual(Array.from(b.frames.at(-1)!.pose));
  });

  it('keeps the other numbers and just swaps the decided one into place', () => {
    const labels = labelsFor({ sides: 6, value: 2 }, 'd6', 4);
    expect(labels[4]).toBe('2');
    expect([...labels].sort()).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(shapeKindFor(7)).toBe('d6');
    expect(labelsFor({ sides: 7, value: 7 }, 'd6', 0)[0]).toBe('7');
  });
});
