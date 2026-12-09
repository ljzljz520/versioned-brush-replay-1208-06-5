// Node public API: read a tape into a semantic model with parallel verification.
//
// Speed architecture
//   1. indexSegments walks headers only — O(segments), no body bytes touched.
//   2. verifyParallel spreads segment runs across `threads` workers. Each
//      worker re-reads the file and verifies only its slice, so the 60 MiB
//      tape is never duplicated in memory; wall-clock is ~tapeBytes/4.
//   3. Point arrays materialise only when geometry is requested, keeping
//      the indexing pass independent of stroke size.
//
// Memory architecture: the tape buffer is the only large allocation. The
// transient cap (canvasBytes + 64 MiB) is enforced by memory.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { indexSegments } from './index.js';
import { buildModel } from './model.js';
import { crc32Update } from './crc32.js';
import { TrackedView } from './memory.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const workerPath = path.join(here, '..', 'workers', 'verify-worker.js');

export async function loadTapeFile(file, { threads = os.cpus().length, parallel = true } = {}) {
  const nodeBuf = fs.readFileSync(file);
  const buf = new Uint8Array(nodeBuf.buffer, nodeBuf.byteOffset, nodeBuf.byteLength);
  return loadTape(buf, { threads, parallel, file });
}

export async function loadTape(buf, { threads = os.cpus().length, parallel = true, file = null } = {}) {
  const t0 = performance.now();
  const index = indexSegments(buf);
  const tIndex = performance.now() - t0;

  let verification = { bad: [], verified: 0, threads: 0 };
  if (index.segs.length) {
    verification = await verifyAll(buf, index.segs, { threads, parallel, file });
  }
  const tVerify = performance.now();

  const model = buildModel(buf, { verifyCrc: false });
  if (index.header) model.header = { ...index.header, found: true };
  const badPositions = new Set(verification.bad);
  model.stats.crcFailures = badPositions.size;
  model.verification = {
    crcFailures: [...badPositions],
    verified: verification.verified,
    ok: badPositions.size === 0,
  };
  model.perf = {
    indexMs: +tIndex.toFixed(1),
    verifyMs: +(tVerify - tIndex).toFixed(1),
    totalMs: +(performance.now() - t0).toFixed(1),
    threads: verification.threads,
    bytes: buf.length,
    segments: index.segs.length,
  };
  return model;
}

function verifyAll(buf, segs, { threads, parallel, file }) {
  const n = Math.min(threads, segs.length) || 1;
  if (!parallel || n === 1 || !file) {
    return Promise.resolve(verifyInline(buf, segs));
  }
  const per = Math.ceil(segs.length / n);
  const jobs = [];
  for (let i = 0; i < n; i++) {
    const a = i * per, b = Math.min(segs.length, a + per);
    if (a < b) jobs.push(segs.slice(a, b));
  }
  return Promise.all(jobs.map((slice, i) => new Promise((resolve, reject) => {
    const worker = new Worker(workerPath);
    const payload = slice.map((s) => ({ pos: s.pos, bodyLen: s.bodyLen, crcStored: s.crcStored }));
    worker.once('message', (msg) => { worker.terminate(); resolve(msg); });
    worker.once('error', reject);
    worker.postMessage({ id: i, file, segs: payload });
  }))).then((msgs) => ({
    bad: msgs.flatMap((m) => m.bad),
    verified: msgs.reduce((a, m) => a + m.verified, 0),
    threads: msgs.length,
  }));
}

function verifyInline(buf, segs) {
  const bad = [];
  for (const s of segs) {
    let c = -1;
    c = crc32Update(c, buf.subarray(s.pos, s.pos + 6));
    c = crc32Update(c, buf.subarray(s.pos + 10, s.pos + 10 + s.bodyLen));
    if (((c ^ -1) >>> 0) !== s.crcStored) bad.push(s.pos);
  }
  return { bad, verified: segs.length, threads: 1 };
}

export { indexSegments };
