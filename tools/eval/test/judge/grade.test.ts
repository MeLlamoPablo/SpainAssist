import { describe, expect, it } from 'vitest';
import { creditFor, isYes } from '../../src/judge';

describe('creditFor', () => {
  it.each([
    [1, 1],
    [0.95, 1],
    [0.9, 0.834],
    [0.8, 0.6],
    [0.7, 0.444],
    [0.5, 0.2],
    [1 / 3, 0],
    [0.1, 0],
    [0, 0],
  ])('P(yes) %s earns %s of the weight', (p, credit) => {
    expect(creditFor(p)).toBeCloseTo(credit, 3);
  });
});

describe('isYes', () => {
  it('needs more than even odds', () => {
    expect(isYes(0.51)).toBe(true);
    expect(isYes(0.5)).toBe(false);
  });
});
