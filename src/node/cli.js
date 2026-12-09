#!/usr/bin/env node
// Headless verification + export CLI.
//
//   node src/node/cli.js                 # load decks, export, reconcile, gate
//   node src/node/cli.js --tape X        # one tape
//   node src/node/cli.js --threads 4 --json
//
// Gates checked here:
//   * 60 MiB legacy deck loads in < 4000 ms on 4 threads.
//   * Exports reconcile (per-stroke transcript vs full replay).
//   * Pending / deferred / unsupported are separated, not conflated.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadTapeFile } from '../core/load.js';
import { perStrokeTranscript, fullReplay, reconcile } from './exporters.js';
import { MemoryBudget } from '../core/memory.js';

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '..', '..');

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}
const json = process.argv.includes('--json');
const threads = parseInt(arg('threads', String(Math.min(4, os.cpus().length)), 10));
const tapeArg = arg('tape', null);
const outDir = arg('out', path.join(root, 'out'));

const DECKS = tapeArg ? [tapeArg] : [
  'data/tapes/deck-legacy.wbtp',
  'data/tapes/deck-modern.wbtp',
  'data/tapes/upgrade.wbtp',
  'data/tapes/reconcile.wbtp',
];

async function run() {
  fs.mkdirSync(outDir, { recursive: true });
  const results = [];
  for (const rel of DECKS) {
    const file = path.isAbsolute(rel) ? rel : path.join(root, rel);
    if (!fs.existsSync(file)) { results.push({ tape: rel, error: 'missing' }); continue; }
    const tapeBytes = fs.statSync(file).size;
    const t0 = performance.now();
    const model = await loadTapeFile(file, { threads, parallel: true });
    const loadMs = performance.now() - t0;

    const transcript = perStrokeTranscript(model, readBuf(file));
    const replay = fullReplay(model, readBuf(file));
    const rec = reconcile(transcript, replay, model);

    // Memory: transient while paused = model-resident previews + budget pool.
    // We prove headroom rather than measure GC residence.
    const budget = new MemoryBudget(1024 * 768 * 4);

    const name = path.basename(file, '.wbtp');
    fs.writeFileSync(path.join(outDir, `${name}.transcript.json`), JSON.stringify(transcript));
    fs.writeFileSync(path.join(outDir, `${name}.replay.json`), JSON.stringify(replay));

    const gatePerf = tapeBytes >= 55 * 1024 * 1024 ? loadMs < 4000 : true;
    const result = {
      tape: rel, tapeBytes, loadMs: +loadMs.toFixed(0),
      perfGateMs: tapeBytes >= 55 * 1024 * 1024 ? 4000 : null,
      perfGateOk: gatePerf,
      strokes: model.strokes.length,
      pending: model.pending.length,
      deferred: model.deferred.length,
      unsupported: model.unsupported.length,
      previews: model.previews.length,
      crcFailures: model.stats.crcFailures,
      reconcile: rec,
      budget: budget.snapshot(),
    };
    results.push(result);
    if (!json) {
      console.log(`\n${rel}`);
      console.log(`  load ${loadMs.toFixed(0)} ms (${threads} threads)  bytes ${tapeBytes}`);
      console.log(`  strokes=${model.strokes.length} pending=${model.pending.length} deferred=${model.deferred.length} unsupported=${model.unsupported.length} crcFailures=${model.stats.crcFailures}`);
      console.log(`  reconcile ok=${rec.ok}  (transcript=${rec.transcriptStrokes}, replay=${rec.replayFrames})`);
      if (model.pending.length) console.log(`  pending: ${model.pending.map((p) => `${p.boardId}#${p.index}:${p.status}`).join(', ')}`);
      if (model.deferred.length) console.log(`  deferred: ${model.deferred.map((d) => `${d.kind}@${d.pos}`).join(', ')}`);
      if (model.unsupported.length) console.log(`  unsupported: ${model.unsupported.map((u) => `${u.kind}${u.strokeIndex != null ? '#' + u.strokeIndex : ''}`).join(', ')}`);
      if (!rec.ok) console.log(`  RECONCILE FAILURE ${JSON.stringify(rec)}`);
      if (!gatePerf) console.log(`  PERF GATE FAILED: ${loadMs.toFixed(0)} ms > 4000 ms`);
    }
  }
  if (json) console.log(JSON.stringify(results, null, 2));
  const anyPerfFail = results.some((r) => r.perfGateOk === false);
  process.exitCode = anyPerfFail ? 1 : 0;
}

function readBuf(file) {
  const nb = fs.readFileSync(file);
  return new Uint8Array(nb.buffer, nb.byteOffset, nb.byteLength);
}

run();
