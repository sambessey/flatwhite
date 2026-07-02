/**
 * Seeded PRNG (mulberry32). Every probabilistic decision in flatwhite draws
 * from one of these, so a run with the same seed and the same request
 * sequence makes the same decisions — a chaotic CI failure is replayable
 * instead of a shrug.
 */

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random seed for when the user doesn't supply one (still printed at boot). */
export function randomSeed() {
  return Math.floor(Math.random() * 0xffffffff);
}
