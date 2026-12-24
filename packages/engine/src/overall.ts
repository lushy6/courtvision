import type { Attributes } from './archetype.js';
import { estimateImpact } from './impact.js';

/**
 * Player overall (OVR) on a 0–99 scale, 2K-style (user preference; attributes stay 1–20).
 *
 * OVR is a monotone map of estimated Box Plus/Minus, so it ranks players by on-court impact rather
 * than by averaging all attributes (an average lets a big with elite rebounding and no skills tie a
 * star). Anchors were set on the 2026-27 import (525 players):
 *   BPM −6 → 50 (deep bench) · −3 → 62 (10th pct) · −1.25 → 69 (median) · +0.7 → 75 (75th pct)
 *   +2.4 → 80 (90th pct, solid starter) · +5 → 87 (All-Star) · +8.5 → 93 (All-League) · +11 → 97 (MVP)
 */
const ANCHORS: readonly (readonly [bpm: number, ovr: number])[] = [
  [-10, 35],
  [-6, 50],
  [-3, 62],
  [-1.25, 69],
  [0.7, 75],
  [2.4, 80],
  [5, 87],
  [8.5, 93],
  [11, 97],
  [13, 99],
];

export function overallFromBpm(bpm: number): number {
  const first = ANCHORS[0]!;
  const last = ANCHORS[ANCHORS.length - 1]!;
  if (bpm <= first[0]) return first[1];
  if (bpm >= last[0]) return last[1];
  for (let i = 1; i < ANCHORS.length; i++) {
    const [x1, y1] = ANCHORS[i]!;
    const [x0, y0] = ANCHORS[i - 1]!;
    if (bpm <= x1) return Math.round(y0 + ((bpm - x0) / (x1 - x0)) * (y1 - y0));
  }
  return last[1];
}

/**
 * Inverse of `overallFromBpm` on the same anchors (piecewise linear, clamped to the anchor range).
 * Used by the trade AI as its ratings-based production fallback when public BPM evidence is missing
 * (GAME convention, B9): a displayed OVR maps back to the BPM band that produces it.
 */
export function bpmFromOverall(overall: number): number {
  const first = ANCHORS[0]!;
  const last = ANCHORS[ANCHORS.length - 1]!;
  if (overall <= first[1]) return first[0];
  if (overall >= last[1]) return last[0];
  for (let i = 1; i < ANCHORS.length; i++) {
    const [x1, y1] = ANCHORS[i]!;
    const [x0, y0] = ANCHORS[i - 1]!;
    if (overall <= y1) return x0 + ((overall - y0) / (y1 - y0)) * (x1 - x0);
  }
  return last[0];
}

export function overallRating(attrs: Attributes): number {
  return overallFromBpm(estimateImpact(attrs).bpm);
}
