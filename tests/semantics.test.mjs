import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadTapeFile, loadTape } from '../src/core/load.js';
import { buildModel, strokePoints, exportableStrokes } from '../src/core/model.js';
import { perStrokeTranscript, fullReplay, reconcile } from '../src/node/exporters.js';
import { renderFor } from '../src/core/brushes.js';

const read = (p) => {
  const nb = fs.readFileSync(new URL('../data/tapes/' + p, import.meta.url));
  return new Uint8Array(nb.buffer, nb.byteOffset, nb.byteLength);
};

test('same brush name renders dashed in the old era and glow in the new era', () => {
  for (const name of ['ink', 'chalk', 'marker', 'pixel']) {
    const oldR = renderFor('league', name);
    const newR = renderFor('firm', name);
    assert.equal(oldR.render, 'dashed');
    assert.equal(newR.render, 'glow');
    assert.notDeepEqual(oldR, newR);
  }
});

test('both era decks decode with correct epoch-pinned renders', async () => {
  const legacy = buildModel(read('deck-legacy.wbtp'));
  const modern = buildModel(read('deck-modern.wbtp'));
  for (const s of exportableStrokes(legacy)) {
    assert.equal(s.epoch, 'league');
    assert.equal(s.render.render, 'dashed');
  }
  for (const s of exportableStrokes(modern)) {
    assert.equal(s.epoch, 'firm');
    assert.equal(s.render.render, 'glow');
  }
  assert.ok(legacy.strokes.length > 500, 'legacy deck has many strokes');
  assert.ok(modern.strokes.length > 500, 'modern deck has many strokes');
});

test('a stroke with no version note hangs as pending, never borrowing a brush', () => {
  const m = buildModel(read('upgrade.wbtp'));
  assert.equal(m.pending.length, 1);
  const p = m.pending[0];
  assert.equal(p.status, 'pending-version');
  assert.equal(p.brush, null, 'no brush may be assigned without a version');
  assert.equal(p.epoch, null);
  assert.deepEqual(p.missingFields, ['epoch']);
  assert.ok(!exportableStrokes(m).some((s) => s.index === p.index));
});

test('mid-tape upgrade: new pen name arrives before the old body; epoch follows the declaration', () => {
  const m = buildModel(read('upgrade.wbtp'));
  const upgraded = m.strokes.find((s) => s.index === 6);
  assert.ok(upgraded, 'upgraded stroke resolved');
  assert.equal(upgraded.epoch, 'firm');
  assert.equal(upgraded.epochSource, 'declaration');
  assert.equal(upgraded.brush, 'chalk');
  assert.equal(upgraded.render.render, 'glow', 'version in force at lay-down wins');
  const oldBody = m.strokes.find((s) => s.index === 12);
  assert.equal(oldBody.epoch, 'league', 'old stroke upgraded by extension stays old-era');
  assert.equal(oldBody.render.render, 'dashed', 'and is still dashed');
});

test('reconcile separates deferred unknowns from unsupported fields', () => {
  const buf = read('reconcile.wbtp');
  const m = buildModel(buf);
  assert.equal(m.unsupported.length, 2, 'vendor type + extension dev-cap both unsupported');
  assert.equal(m.deferred.length, 1, 'field-framed unknown type is deferrable');
  assert.ok(m.deferred[0].reason.includes('newer reader'));
  assert.ok(m.unsupported.every((u) => u.kind === 'vendor-type' || u.kind === 'unknown-capability'));

  const transcript = perStrokeTranscript(m, buf);
  const replay = fullReplay(m, buf);
  const rec = reconcile(transcript, replay, m);
  assert.equal(rec.ok, true, JSON.stringify(rec));
  assert.equal(rec.deferred, 1);
  assert.equal(rec.unsupported, 2);
});

test('per-stroke transcript and full replay agree on every exportable stroke', async () => {
  const buf = read('reconcile.wbtp');
  const m = buildModel(buf);
  const transcript = perStrokeTranscript(m, buf);
  const replay = fullReplay(m, buf);
  const rec = reconcile(transcript, replay, m);
  assert.ok(rec.ok);
  assert.equal(rec.transcriptStrokes, rec.replayFrames);
  // Every stroke appears in both, with matching epoch and brush.
  for (const line of transcript.lines) {
    const f = replay.frames.find((x) => x.idx === line.idx && x.board === line.board);
    assert.ok(f);
    assert.equal(line.epoch, f.epoch);
    assert.equal(line.brush, f.brush);
    assert.equal(line.render, f.render);
  }
});

test('geometry is materialised lazily but matches the encoded points', () => {
  const buf = read('upgrade.wbtp');
  const m = buildModel(buf);
  const s = exportableStrokes(m)[0];
  const pts = strokePoints(buf, s);
  assert.ok(pts.length > 0);
  assert.equal(pts.length, s._pointCount);
});
