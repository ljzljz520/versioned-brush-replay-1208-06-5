// Transient-memory tracker. The contract is: while a playback is paused
// mid-tape, transient allocations must stay under canvasBytes + 64 MiB.
// Every buffer the player allocates for a frame is registered here against a
// splitter/bake pool; the pool is released on pause and recreated on resume.
//
// This module is deliberately dependency-free so it can run identically in
// the browser and in Node.
export const MIB = 1024 * 1024;
export const SLACK = 64 * MIB;

export class MemoryBudget {
  constructor(canvasBytes, slack = SLACK) {
    this.canvasBytes = canvasBytes;
    this.slack = slack;
    this.limit = canvasBytes + slack;
    this.held = 0;
    this.peak = 0;
    this.pools = new Map();
  }

  // Allocate `bytes` named by `pool`; throws (never silently exceeds).
  reserve(pool, bytes) {
    if (this.held + bytes > this.limit) {
      throw new MemoryError(`reserving ${bytes} in pool "${pool}" would exceed transient cap (${this.limit} bytes)`);
    }
    this.held += bytes;
    this.pools.set(pool, (this.pools.get(pool) || 0) + bytes);
    if (this.held > this.peak) this.peak = this.held;
    return bytes;
  }

  release(pool) {
    const n = this.pools.get(pool) || 0;
    this.held -= n;
    this.pools.delete(pool);
    return n;
  }

  releaseAll() {
    for (const p of [...this.pools.keys()]) this.release(p);
  }

  snapshot() {
    return {
      canvasBytes: this.canvasBytes,
      limitBytes: this.limit,
      heldBytes: this.held,
      peakBytes: this.peak,
      overBudget: this.held > this.limit,
      headroomBytes: this.limit - this.held,
      pools: Object.fromEntries(this.pools),
    };
  }
}

export class MemoryError extends Error {
  constructor() { super(...arguments); this.code = 'MEMORY_BUDGET'; }
}

// TrackedView exposes a Uint8Array whose lifetime is tied to a MemoryBudget
// pool. Constructing it reserves; releasing frees. Never wraps the head tape
// buffer (that is the caller's, not transient state).
export class TrackedView {
  constructor(budget, pool, length) {
    this.budget = budget;
    this.pool = pool;
    this.bytes = budget.reserve(pool, length);
    this.data = new Uint8Array(length);
  }
  release() { this.data = null; return this.budget.release(this.pool); }
}

// Projected memory for one playback frame at a given zoom:
//   canvasBytes                      the live canvas bitmap
//   segments[].body slices           preview/other-version lookup
//   background buffer                other-version reconstruction (<= canvasBytes)
//   splitter scratch                 partial field resumption
export function frameMemory(canvasBytes, { otherVersion = 0, splitterScratch = 0, previews = 0 }) {
  return {
    canvasBytes,
    otherVersionBytes: otherVersion,
    splitterBytes: splitterScratch,
    previewBytes: previews,
    total: canvasBytes + otherVersion + splitterScratch + previews,
    limit: canvasBytes + SLACK,
    ok: canvasBytes + otherVersion + splitterScratch + previews <= canvasBytes + SLACK,
  };
}
