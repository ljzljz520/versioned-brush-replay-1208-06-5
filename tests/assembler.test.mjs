import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TapeAssembler } from '../src/core/assembler.js';
import { iterateTape } from '../src/core/tape.js';
import { SEG } from '../src/core/format.js';

const tape = new Uint8Array(fs.readFileSync(new URL('../data/tapes/upgrade.wbtp', import.meta.url)));

function canonical() {
  const seen = new Map();
  for (const seg of iterateTape(tape, { points: true })) {
    if (seg.type !== SEG.STROKE && seg.type !== SEG.LEGACY) continue;
    const m = {};
    for (const f of seg.fields) if (!f.unknown) m[f.name] = f.value;
    const key = `${m.boardId}#${m.strokeIndex}`;
    if (seen.has(key) && seg.type === SEG.LEGACY) continue;
    seen.set(key, {
      key,
      pointCount: seg.fields.find((f) => f.name === 'points')?.pointCount ?? 0,
      brush: m.brushName ?? m.brushIndex ?? null,
      epoch: m.epoch ? normalize(m.epoch) : null,
    });
  }
  return [...seen.values()];
}
function normalize(s) {
  const t = String(s).toLowerCase();
  if (t.startsWith('19') || t === 'league') return 'league';
  if (t.startsWith('20') || t === 'firm') return 'firm';
  return t;
}

test('assembler reconstructs every declaration from a stream cut on every byte', () => {
  const asm = new TapeAssembler({ canvasBytes: 3 * 1024 * 1024 });
  for (let p = 0; p < tape.length; p++) asm.feed('one', 1, tape.subarray(p, p + 1));
  asm.endFeed('one');
  const staged = new Map(asm.declarations().map((d) => [d.key, d]));
  const canon = canonical();
  for (const c of canon) {
    const d = staged.get(c.key);
    assert.ok(d, `missing declaration ${c.key}`);
    if (c.pointCount) assert.equal(d.pointCount, c.pointCount, `point count for ${c.key}`);
  }
  assert.equal(asm.stats.previews, 0);
  assert.ok(asm.metrics().withinBudget);
});

test('a slice may start mid-segment and still complete it from the source', () => {
  for (const off of [0, 1, 5, 15, 16, 23, 40, 140]) {
    const asm = new TapeAssembler({ canvasBytes: 3 * 1024 * 1024, source: tape });
    asm.startSliceAt('s', 1, off, tape.subarray(off, off + 1));
    for (let p = off + 1; p < tape.length; p += 3) {
      asm.feed('s', 1, tape.subarray(p, Math.min(p + 3, tape.length)));
    }
    asm.endFeed('s');
    const staged = new Map(asm.declarations().map((d) => [d.key, d]));
    const canon = canonical();
    let matched = 0;
    for (const c of canon) {
      const d = staged.get(c.key);
      if (d && (!c.pointCount || d.pointCount === c.pointCount)) matched++;
    }
    assert.ok(matched >= canon.length - 1, `offset ${off}: matched ${matched}/${canon.length}`);
  }
});

test('new-version pen name may arrive before the old body it upgrades', () => {
  const asm = new TapeAssembler({ canvasBytes: 3 * 1024 * 1024 });
  const decl = [], body = [];
  for (const seg of iterateTape(tape)) {
    if (seg.type === SEG.STROKE && (seg.flags & 1)) decl.push(seg);
    if (seg.type === SEG.LEGACY) body.push(seg);
  }
  const d = Buffer.concat(decl.map((s) => tape.subarray(s.pos, s.pos + s.byteLength)));
  const b = Buffer.concat(body.map((s) => tape.subarray(s.pos, s.pos + s.byteLength)));
  for (let p = 0; p < d.length; p += 5) asm.feed('decl', 2, d.subarray(p, Math.min(p + 5, d.length)));
  for (let p = 0; p < b.length; p += 7) asm.feed('body', 1, b.subarray(p, Math.min(p + 7, b.length)));
  asm.endFeed('decl'); asm.endFeed('body');
  const decls = asm.declarations().filter((x) => x.key === 'U01#6');
  assert.equal(decls.length, 1, 'one declaration per key, not duplicated');
  assert.equal(decls[0].epoch, 'firm', 'new-version declaration wins');
  assert.equal(decls[0].epochRank, 2, 'and is not downgraded by the v1 body');
});

test('a declaration cut mid-field stays preview-only and is never staged', () => {
  const first = [...iterateTape(tape)].find((s) => s.type === SEG.STROKE || s.type === SEG.LEGACY);
  const asm = new TapeAssembler({ canvasBytes: 3 * 1024 * 1024 });
  asm.feed('cut', 1, tape.subarray(0, first.pos + 6)); // header + 6 body bytes
  asm.endFeed('cut');
  assert.ok(asm.stats.previews >= 1);
  assert.equal(asm.declarations().length, 0);
});

test('transient memory stays within canvas + 64 MiB for fragmented input', () => {
  const canvas = 1024 * 768 * 4;
  const asm = new TapeAssembler({ canvasBytes: canvas });
  for (let p = 0; p < tape.length; p++) asm.feed('one', 1, tape.subarray(p, p + 1));
  asm.endFeed('one');
  const m = asm.metrics();
  assert.ok(m.peakBytes <= canvas + 64 * 1024 * 1024, `peak ${m.peakBytes} exceeds budget`);
});
