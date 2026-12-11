/**
 * Cryptographically unbiased dice helpers for client-side rolls.
 *
 * Rolls must not be predictable (a seeded/`Math.random` sequence can be
 * guessed) and must be evenly distributed. `Math.random()` combined with a
 * modulo introduces bias, so we draw a 32-bit value from `crypto.getRandomValues`
 * and reject any value in the incomplete final bucket (rejection sampling)
 * before taking the remainder.
 */

/**
 * Roll a single die with `sides` faces, returning an integer in [1, sides].
 * Unbiased for any `sides` via rejection sampling.
 */
export function rollDie(sides: number): number {
  const faces = Math.max(1, Math.floor(sides));
  const cryptoObj = typeof crypto !== "undefined" ? crypto : undefined;
  if (!cryptoObj?.getRandomValues) {
    // Non-secure context fallback: keep behavior uniform so gameplay still works.
    return Math.floor(Math.random() * faces) + 1;
  }

  const range = 0x1_0000_0000; // 2^32
  const limit = Math.floor(range / faces) * faces; // largest unbiased multiple
  const buf = new Uint32Array(1);
  let value = 0;
  do {
    cryptoObj.getRandomValues(buf);
    value = buf[0];
  } while (value >= limit);
  return (value % faces) + 1;
}

/** Roll a twenty-sided die (1d20). */
export function rollD20(): number {
  return rollDie(20);
}
