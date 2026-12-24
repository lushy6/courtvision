/**
 * Level-shift, preserve shape (spec §6.5).
 *
 * When two attributes reduce to one surviving signal, the CSV reports their combined level and says
 * nothing about the split. So move the pair's mean to the derived value and keep each member's prior
 * deviation from that mean. This updates exactly what is observed and leaves untouched what is not.
 *
 * Returned values are unclamped z-space or rating-space numbers; the caller clamps.
 *
 * Clamping AFTER a level-shift can silently compress the very difference this function exists to
 * preserve. A pair at 95 and 85 shifted to a derived mean of 97 becomes 102 and 92; clamped to a 1-99
 * range that is 99 and 92, a difference of 7 where the prior was 10. Clamping the derived mean to the
 * output range does not fix this: 97 is already in range, the shift is still +7, and the members still
 * compress.
 *
 * The bound that works depends on the pair's half-spread, d = |priorA - priorB| / 2. The members come
 * out at derivedMean + d and derivedMean - d, so both stay inside [lo, hi] exactly when the derived mean
 * is clamped to [lo + d, hi - d]. In the example d = 5 and the range is 1-99, so the mean is capped at 94,
 * the shift becomes +4, and the result is 99 and 89: the difference of 10 is preserved, at the cost of
 * moving the mean less than the derived value asked for. A caller that needs both is choosing between
 * the two; it should clamp the mean to [lo + d, hi - d] before calling this function.
 *
 * Degenerate case: if d exceeds half the output range, [lo + d, hi - d] is empty. The pair's spread is
 * then wider than the scale can represent, and compression is unavoidable rather than a bug. A caller in
 * that position has to accept the compression and record that it did.
 */
export function levelShift(args: { priorA: number; priorB: number; derivedMean: number }): { a: number; b: number } {
  const { priorA, priorB, derivedMean } = args;
  const priorMean = (priorA + priorB) / 2;
  const shift = derivedMean - priorMean;
  return { a: priorA + shift, b: priorB + shift };
}
