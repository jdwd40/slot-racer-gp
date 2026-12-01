// Scenery dressing of each circuit (#188): read only by the 3D world builder (src/world.ts), so it ships in the 3D view
// chunk instead of the main bundle. Kept apart from TrackDef in src/track.ts, which the simulation and room server use.
import type { SegPos } from './track';

export interface TrackScenery {
  /** low blue barriers along straights: [segment, side] */
  barriers: [number, number][];
  /** grandstands: start/end along the track, lateral offset, side, rows, roof colour */
  stands: { s0: SegPos; s1: SegPos; d: number; sd: number; rows: number; roof: number }[];
  /** ad board runs on the outside of straights */
  ads: { s0: SegPos; s1: SegPos; d: number }[];
  /** tyre stacks on the outside of these corners */
  tyreSegs: number[];
  /** marshal posts */
  marshals: { at: SegPos; d: number }[];
  /** catch fencing runs: [segment, side] */
  fences?: [number, number][];
  /** distance boards (100/50 markers) before these corners */
  boards?: number[];
}

export const SCENERY: Readonly<Record<string, TrackScenery>> = {
  'circuit-1': {
    barriers: [[2, -1], [6, 1], [4, -1]],
    stands: [
      { s0: [0, 6], s1: [0, 31], d: 3.0, sd: 1, rows: 6, roof: 0xd42a22 },
      { s0: [2, 6], s1: [2, 22], d: -3.4, sd: -1, rows: 5, roof: 0x2a6df0 },
      { s0: [6, 22], s1: [6, 36], d: 3.4, sd: 1, rows: 5, roof: 0x22b04b },
    ],
    ads: [
      { s0: [6, 2], s1: [6, 20], d: -2.7 },
      { s0: [2, 25], s1: [2, 46], d: -2.7 },
      { s0: [0, 33], s1: [0, -2], d: -2.7 },
    ],
    tyreSegs: [3, 5, 10, 12, 13],
    marshals: [{ at: [1, -2], d: 3.2 }, { at: [2, 0.2], d: 3.2 }, { at: [3, 6], d: 6.6 }, { at: [12, 3], d: -3.6 }],
  },
  'circuit-2': {
    barriers: [[2, -1], [15, 1], [4, 1]],
    stands: [
      { s0: [0, 6], s1: [0, 31], d: 3.0, sd: 1, rows: 6, roof: 0xd42a22 },
      { s0: [15, 6], s1: [15, 26], d: -3.4, sd: -1, rows: 5, roof: 0x2a6df0 },
      { s0: [2, 4], s1: [2, 24], d: 3.4, sd: 1, rows: 4, roof: 0x22b04b },
    ],
    ads: [
      { s0: [15, 1], s1: [15, 29], d: 2.7 },
      { s0: [2, 1], s1: [2, -1], d: -2.7 },
      { s0: [0, 33], s1: [0, -2], d: -2.7 },
    ],
    tyreSegs: [3, 5, 10, 12, 14],
    marshals: [{ at: [1, -2], d: 3.2 }, { at: [3, 10], d: 6.4 }, { at: [10, 4], d: 3.6 }, { at: [16, 2], d: -3.4 }],
  },
  'circuit-3': {
    barriers: [[6, 1], [16, 1], [4, -1]],
    stands: [
      { s0: [0, 6], s1: [0, 31], d: 3.0, sd: 1, rows: 6, roof: 0xd42a22 },
      { s0: [6, 2], s1: [6, 20], d: -3.4, sd: -1, rows: 5, roof: 0x2a6df0 },
      { s0: [16, 8], s1: [16, 30], d: -3.4, sd: -1, rows: 5, roof: 0x22b04b },
    ],
    ads: [
      { s0: [6, 1], s1: [6, 21], d: 2.7 },
      { s0: [16, 1], s1: [16, -1], d: 2.7 },
      { s0: [0, 33], s1: [0, -2], d: -2.7 },
    ],
    tyreSegs: [3, 5, 8, 11, 13, 15],
    marshals: [{ at: [1, -2], d: 3.2 }, { at: [5, 9], d: 4.6 }, { at: [8, 4], d: -3.6 }, { at: [15, 3], d: -3.6 }],
  },
  'circuit-4': {
    barriers: [[12, 1], [8, -1], [4, -1]],
    stands: [
      { s0: [0, 6], s1: [0, 31], d: 3.0, sd: 1, rows: 6, roof: 0xd42a22 },
      { s0: [12, 5], s1: [12, 23], d: -3.4, sd: -1, rows: 5, roof: 0x2a6df0 },
    ],
    ads: [
      { s0: [12, 2], s1: [12, 26], d: 2.7 },
      { s0: [0, 33], s1: [0, -2], d: -2.7 },
      { s0: [8, 1], s1: [8, 9], d: -2.7 },
    ],
    tyreSegs: [3, 5, 7, 9, 11, 13],
    marshals: [{ at: [1, -2], d: 3.2 }, { at: [5, 4], d: -3.6 }, { at: [10, 3], d: 3.6 }, { at: [13, 5], d: -3.6 }],
    fences: [[0, 1], [12, -1]],
    boards: [3, 7, 9, 13],
  },
  'circuit-5': {
    barriers: [[2, -1], [0, 1]],
    stands: [
      { s0: [0, 6], s1: [0, 31], d: -8.8, sd: -1, rows: 7, roof: 0xd42a22 },
      { s0: [10, 14], s1: [10, 27], d: -3.4, sd: -1, rows: 6, roof: 0x2a6df0 },
      { s0: [2, 14], s1: [2, 21.5], d: -3.4, sd: -1, rows: 4, roof: 0x22b04b },
    ],
    ads: [
      { s0: [0, 33], s1: [0, -2], d: -2.7 },
      { s0: [8, 1], s1: [8, 8], d: -2.7 },
      { s0: [11, 4], s1: [11, 24], d: 2.9 },
    ],
    tyreSegs: [3, 5, 7, 9],
    marshals: [{ at: [1, 10], d: -3.6 }, { at: [3, -1], d: 3.2 }, { at: [7, 3], d: 3.6 }, { at: [11, 20], d: -3.6 }],
    fences: [[0, 1], [10, -1], [8, -1]],
    boards: [3, 7],
  },
};
