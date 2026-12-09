#!/usr/bin/env node
// Deterministic fixture generator for the WBTP whiteboard player.
//
// Produces, under data/:
//   boards/legacy/*.png   20 old-era boards
//   boards/modern/*.png   20 new-era boards
//   events/legacy/*.json  version-tagged stroke event table per old board
//   events/modern/*.json  version-tagged stroke event table per new board
//   tapes/deck-legacy.wbtp  ~60 MiB legacy deck (whole-tape perf target)
//   tapes/deck-modern.wbtp  modern deck (parallel watch target)
//   tapes/reconcile.wbtp    legacy corpus + modern replay overlay + upgrades
//   tapes/upgrade.wbtp      the mid-tape format-upgrade tape
//   fixtures/fragments.json per-byte cut ledger for arbitrary-byte slicing
//
// All randomness is seeded; rerunning yields byte-identical output.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePNG } from './png.mjs';
import { TapeWriter } from './wbtp-writer.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const D = (p) => path.join(root, 'data', p);

const MI = 1024 * 1024;
const PALETTE_V1 = { ink: [244, 196, 70], chalk: [126, 240, 192], marker: [255, 138, 216], pixel: [159, 208, 255] };
const PALETTE_V2 = { ink: [250, 214, 90], chalk: [140, 255, 210], marker: [255, 150, 230], pixel: [170, 220, 255] };
const BRUSH_NAMES = ['ink', 'chalk', 'marker', 'pixel'];
const EP_LEGACY = '1900-1999';
const EP_MODERN = '2000-2099';

// xorshift128 seeded
function rng(seed) {
  let a = seed | 0, b = (seed ^ 0x9e3779b9) | 0, c = (seed ^ 0x85ebca6b) | 0, d = (seed ^ 0xc2b2ae35) | 0;
  return () => {
    const t = (a ^ (a << 11)) | 0;
    a = b; b = c; c = d;
    d = (d ^ (d >>> 19) ^ (t ^ (t >>> 8))) | 0;
    return (d >>> 0) / 4294967296;
  };
}
const pick = (r, arr) => arr[Math.floor(r() * arr.length) % arr.length];

function drawBoard(seed, w, h, epoch) {
  const r = rng(seed * 2654435761);
  const rgb = new Uint8Array(w * h * 3);
  const paper = epoch === 'league' ? [238, 233, 219] : [16, 18, 28];
  const grid = epoch === 'league' ? [206, 199, 180] : [34, 38, 54];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const onGrid = x % 24 === 0 || y % 24 === 0;
      const c = onGrid ? grid : paper;
      rgb[i] = c[0]; rgb[i + 1] = c[1]; rgb[i + 2] = c[2];
    }
  }
  // a few sketch arcs so the two eras look visibly different
  const pal = epoch === 'league' ? PALETTE_V1 : PALETTE_V2;
  for (let k = 0; k < 6; k++) {
    const cx = 30 + r() * (w - 60), cy = 30 + r() * (h - 60);
    const rr = 12 + r() * Math.min(w, h) * 0.28;
    const col = pal[pick(r, BRUSH_NAMES)];
    const thick = epoch === 'league' ? 2 : 3;
    for (let t = 0; t < Math.PI * 2; t += 0.02) {
      const x = Math.round(cx + Math.cos(t) * rr), y = Math.round(cy + Math.sin(t) * rr);
      for (let dy = -thick; dy <= thick; dy++) for (let dx = -thick; dx <= thick; dx++) {
        const px = x + dx, py = y + dy;
        if (px < 0 || py < 0 || px >= w || py >= h) continue;
        const i = (py * w + px) * 3;
        rgb[i] = col[0]; rgb[i + 1] = col[1]; rgb[i + 2] = col[2];
      }
    }
  }
  return rgb;
}

function makePoints(r, x0, y0, n, spread) {
  const pts = [];
  let x = x0, y = y0, ang = r() * Math.PI * 2;
  for (let i = 0; i < n; i++) {
    ang += (r() - 0.5) * 0.9;
    x += Math.cos(ang) * spread; y += Math.sin(ang) * spread;
    x = Math.max(2, Math.min(1022, x)); y = Math.max(2, Math.min(766, y));
    pts.push([Math.round(x), Math.round(y), 0.4 + r() * 0.6]);
  }
  return pts;
}

// Build one board's event table. Same brush NAMES exist in both eras; the
// events carry their own epoch so the renderer never guesses.
function eventTable(board, era, count, seed) {
  const r = rng(seed);
  const isLegacy = era === 'league';
  const events = [];
  for (let i = 0; i < count; i++) {
    const name = pick(r, BRUSH_NAMES);
    const pts = makePoints(r, 40 + r() * 940, 40 + r() * 680, 6 + Math.floor(r() * 14), 3 + r() * 6);
    events.push({
      index: i,
      boardId: board.id,
      version: isLegacy ? 1 : 2,
      eraLabel: isLegacy ? EP_LEGACY : EP_MODERN,
      epoch: era,
      brushName: name,
      // v1 encodes the same pen by palette slot; v2 by name.
      brushIndex: isLegacy ? BRUSH_NAMES.indexOf(name) + 1 : undefined,
      points: pts,
      color: [...(isLegacy ? PALETTE_V1 : PALETTE_V2)[name], 255],
      widthPx: isLegacy ? 2.5 : 3.5,
      opacity: isLegacy ? 235 : 255,
      seed: isLegacy ? null : (seed * 13 + i) >>> 0,
      render: isLegacy ? 'dashed' : 'glow',
      solid: i === count - 1, // last stroke is the finalised one
    });
  }
  return events;
}

function padPointsTo(ev, targetPts) {
  // Extend a generated stroke so a deck can hit a byte budget while keeping
  // the event semantically a single stroke.
  if (ev.points.length >= targetPts) return ev;
  const last = ev.points[ev.points.length - 1];
  const more = [];
  for (let k = ev.points.length; k < targetPts; k++) {
    more.push([last[0], last[1], 1]);
  }
  ev.points = ev.points.concat(more);
  return ev;
}

function writeBoardPair(i) {
  const legacy = { id: `L${String(i).padStart(2, '0')}` };
  const modern = { id: `M${String(i).padStart(2, '0')}` };
  const w = 1024, h = 768;
  fs.writeFileSync(D(`boards/legacy/${legacy.id}.png`), encodePNG(w, h, drawBoard(i + 1, w, h, 'league')));
  fs.writeFileSync(D(`boards/modern/${modern.id}.png`), encodePNG(w, h, drawBoard(i + 501, w, h, 'firm')));
  const evL = eventTable(legacy, 'league', 24 + (i % 7), 1000 + i);
  const evM = eventTable(modern, 'firm', 22 + (i % 9), 2000 + i);
  fs.writeFileSync(D(`events/legacy/${legacy.id}.json`), JSON.stringify({ board: legacy.id, era: 'league', label: EP_LEGACY, events: evL }, null, 0));
  fs.writeFileSync(D(`events/modern/${modern.id}.json`), JSON.stringify({ board: modern.id, era: 'firm', label: EP_MODERN, events: evM }, null, 0));
  return { legacy, modern, evL, evM, w, h };
}

function solidSnapshot(w, h, rgb, meta) {
  // A small "finalised" crop, not the whole canvas, to keep tapes realistic.
  const g = 64;
  const crop = new Uint8Array(g * g * 3);
  for (let y = 0; y < g; y++) for (let x = 0; x < g; x++) {
    const si = ((y + 20) * w + (x + 20)) * 3;
    crop[(y * g + x) * 3] = rgb[si]; crop[(y * g + x) * 3 + 1] = rgb[si + 1]; crop[(y * g + x) * 3 + 2] = rgb[si + 2];
  }
  return { raster: crop, meta };
}

function writeDeck(kind) {
  const isLegacy = kind === 'legacy';
  const tape = new TapeWriter(isLegacy ? 1 : 2).header(20);
  const events = [];
  let boardPngs = 0;
  for (let i = 0; i < 20; i++) {
    const id = (isLegacy ? 'L' : 'M') + String(i).padStart(2, '0');
    const et = JSON.parse(fs.readFileSync(D(`events/${kind}/${id}.json`), 'utf8'));
    tape.board(id, isLegacy ? EP_LEGACY : EP_MODERN, 1024, 768);
    // budget ~3 MiB per board for the legacy deck; stroke bodies dominate.
    const target = isLegacy ? 19600 : 9200;
    for (const ev of et.events) {
      padPointsTo(ev, target);
      const wv = { ...ev, epochText: ev.eraLabel, brush: ev.brushName };
      if (isLegacy) tape.strokeV1(wv); else tape.strokeV2(wv);
      events.push({ ...ev, points: undefined, pointCount: ev.points.length });
    }
    // one finalised snapshot per board, raster ~ 8 KB
    const w = 1024, h = 768;
    const rgb = drawBoard(i + (isLegacy ? 1 : 501), w, h, isLegacy ? 'league' : 'firm');
    const snap = solidSnapshot(w, h, rgb, `board=${id};finals=1;era=${isLegacy ? 'league' : 'firm'}`);
    tape.snapshot({ boardId: id, epochText: isLegacy ? EP_LEGACY : EP_MODERN, meta: snap.meta, raster: snap.raster });
  }
  const bytes = tape.bytes();
  fs.writeFileSync(D(`tapes/deck-${kind}.wbtp`), bytes);
  fs.writeFileSync(D(`events/deck-${kind}.json`), JSON.stringify({ kind, boardCount: 20, tapeBytes: bytes.length, events }));
  return bytes.length;
}

function writeUpgradeTape() {
  const w = new TapeWriter(2).header(1);
  const board = 'U01';
  w.board(board, '1900-1999', 1024, 768);
  const r = rng(77);
  let idx = 0;
  // 1) pure old strokes
  for (let k = 0; k < 6; k++, idx++) {
    w.strokeV1({ index: idx, boardId: board, epochText: EP_LEGACY, brushIndex: 1 + (k % 4),
      points: makePoints(r, 60 + r() * 900, 60 + r() * 640, 18, 6), color: [...PALETTE_V1.ink, 255], widthPx: 2.5, opacity: 235 });
  }
  // 2) the mid-tape upgrade: NEW-version pen name arrives as a declaration
  //    *before* the old body it belongs to. Declaration wins on version/brush;
  //    the legacy body (arriving a few bytes later) fills geometry.
  const upgraded = { index: idx, boardId: board, epochText: EP_MODERN, brush: 'chalk',
    points: makePoints(r, 500, 380, 40, 5), color: [...PALETTE_V2.chalk, 255], widthPx: 3.5, opacity: 255 };
  w.declaration(upgraded);
  w.strokeV1({ index: upgraded.index, boardId: board, epochText: EP_LEGACY, brushIndex: 4,
    points: upgraded.points, color: [...PALETTE_V1.pixel, 255], widthPx: 2.5, opacity: 235 });
  idx++;
  // 3) more pure new strokes after the upgrade
  for (let k = 0; k < 4; k++, idx++) {
    w.strokeV2({ index: idx, boardId: board, epochText: EP_MODERN, brush: BRUSH_NAMES[k % 4],
      points: makePoints(r, 80 + r() * 860, 80 + r() * 600, 20, 6), color: [...PALETTE_V2.ink, 255], widthPx: 3.5, opacity: 255, seed: (900 + k) >>> 0 });
  }
  // 4) one stroke with no version note at all: must hang as pending, not
  //    silently inherit either palette.
  const amnesiac = { index: idx++, boardId: board, points: makePoints(r, 300, 300, 16, 4), color: [200, 200, 200, 255], widthPx: 3 };
  w.strokeV2({ ...amnesiac, epochText: EP_MODERN, brush: 'ink' }, { noEpoch: true });
  // 5) one legacy stroke upgraded by extension (body already whole)
  w.legacyUpgraded({ index: idx++, boardId: board, epochText: EP_LEGACY, brushIndex: 2,
    points: makePoints(r, 700, 200, 24, 5), color: [...PALETTE_V1.chalk, 255], widthPx: 2.5, opacity: 235,
    caps: (1 << 6) | (1 << 5) });
  fs.writeFileSync(D('tapes/upgrade.wbtp'), w.bytes());
  return { upgradedIndex: upgraded.index, amnesiacIndex: amnesiac.index };
}

function writeReconcileTape() {
  // Old corpus + new-version replay overlaid, plus a vendor segment and an
  // unknown-but-field-framed segment so the report can distinguish deferred
  // unknowns from genuinely unsupported fields.
  const w = new TapeWriter(2).header(3);
  w.board('R-L', '1900-1999', 1024, 768);
  w.board('R-M', '2000-2099', 1024, 768);
  w.board('R-X', '1900-1999', 1024, 768);
  const r = rng(4242);
  for (let i = 0; i < 10; i++) {
    w.strokeV1({ index: i, boardId: 'R-L', epochText: EP_LEGACY, brushIndex: 1 + (i % 4),
      points: makePoints(r, 60 + r() * 900, 60 + r() * 640, 30, 5), color: [...PALETTE_V1.ink, 255], widthPx: 2.5, opacity: 235 });
  }
  for (let i = 0; i < 10; i++) {
    w.strokeV2({ index: i, boardId: 'R-M', epochText: EP_MODERN, brush: BRUSH_NAMES[i % 4],
      points: makePoints(r, 60 + r() * 900, 60 + r() * 640, 30, 5), color: [...PALETTE_V2.ink, 255], widthPx: 3.5, opacity: 255, seed: (i * 77) >>> 0 });
  }
  // unknown but field-framed (type 0x42): deferrable
  w.addSegment(0x42, 0, [[0x01, new Uint8Array([1, 2, 3, 4])]]);
  // vendor segment (type 0xF7): unsupported
  w.vendor(0xf7, new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]));
  // extension-stroke with a capability bit that has no v2 meaning: unsupported
  w.legacyUpgraded({ index: 10, boardId: 'R-X', epochText: EP_LEGACY, brushIndex: 3,
    points: makePoints(r, 300, 200, 20, 4), color: [...PALETTE_V1.marker, 255], widthPx: 2.5, opacity: 235,
    caps: (1 << 4) /* BUMP: dev-only, no meaning */ });
  fs.writeFileSync(D('tapes/reconcile.wbtp'), w.bytes());
}

function writeFragments(file) {
  // Cut ledger: for a small subject tape, record every byte offset where a
  // slice was taken and the byte-delayed body transmission. Used by tests and
  // by the browser harness which re-joins the slices.
  const bytes = fs.readFileSync(D('tapes/upgrade.wbtp'));
  const cuts = [];
  for (let i = 1; i < bytes.length; i++) cuts.push(i);
  fs.writeFileSync(D(file), JSON.stringify({ subject: 'tapes/upgrade.wbtp', size: bytes.length, cuts }));
}

function main() {
  fs.mkdirSync(D('boards/legacy'), { recursive: true });
  fs.mkdirSync(D('boards/modern'), { recursive: true });
  fs.mkdirSync(D('events/legacy'), { recursive: true });
  fs.mkdirSync(D('events/modern'), { recursive: true });
  fs.mkdirSync(D('tapes'), { recursive: true });
  fs.mkdirSync(D('fixtures'), { recursive: true });

  for (let i = 0; i < 20; i++) writeBoardPair(i);
  const legacyBytes = writeDeck('legacy');
  const modernBytes = writeDeck('modern');
  const up = writeUpgradeTape();
  writeReconcileTape();
  writeFragments('fixtures/fragments.json');

  fs.writeFileSync(D('manifest.json'), JSON.stringify({
    generatedAt: 'seed-stable', boards: 40,
    decks: { legacyBytes, modernBytes },
    upgrade: up,
    eras: { legacy: EP_LEGACY, modern: EP_MODERN },
    brushNames: BRUSH_NAMES,
  }, null, 2));

  console.log(`legacy deck ${(legacyBytes / MI).toFixed(2)} MiB, modern deck ${(modernBytes / MI).toFixed(2)} MiB`);
}
main();
