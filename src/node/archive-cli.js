#!/usr/bin/env node
// Archivist CLI: process a bookmark ledger against one volume.
//
//   node src/node/archive-cli.js --tape data/tapes/deck-legacy.wbtp \
//        --ledger data/archive/legacy.wbab --out out/archive --store out/archive/store.jsonl
//
// For each bookmark it:
//   * restores to the bookmark moment from the volume's source bytes,
//   * previews the first screen (PNG),
//   * signs a photocopy, issues a supplement ticket, or holds.
//
// Outputs are grouped by state so a human can check them separately:
//   out/archive/<volume>/signed/     signed photocopies (PNG + event line)
//   out/archive/<volume>/pending/    supplement tickets (待补)
//   out/archive/<volume>/held/       held calls (压着别签发)
//   out/archive/<volume>/report.json summary + per-bookmark list
// The store JSONL is append-only; re-running is idempotent.
import fs from 'node:fs';
import path from 'node:path';
import { indexVolume, restoreToMoment } from '../core/volume.js';
import { driveLedger } from '../core/ledger.js';
import { executeBookmark } from '../core/archive.js';
import { ArchiveStore } from '../core/archive-store.js';
import { renderPhotocopy, photocopyPNG } from './photocopy.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}
const tapeArg = arg('tape', null);
const ledgerArg = arg('ledger', null);
const outDir = arg('out', 'out/archive');
const storeArg = arg('store', null);
const volumeArg = arg('volume', null);
const signer = arg('signer', 'archivist');
const json = process.argv.includes('--json');

if (!tapeArg || !ledgerArg) {
  console.error('usage: archive-cli.js --tape <wbtp> --ledger <wbab> [--out dir] [--store file] [--volume name] [--signer name] [--json]');
  process.exit(2);
}

const nb = fs.readFileSync(tapeArg);
const bytes = new Uint8Array(nb.buffer, nb.byteOffset, nb.byteLength);
const volume = volumeArg || path.basename(tapeArg, '.wbtp');
const ledgerBytes = new Uint8Array(fs.readFileSync(ledgerArg));

const ix = indexVolume(bytes);
const driven = driveLedger(ledgerBytes, { volume });
const store = new ArchiveStore(storeArg);

const base = path.join(outDir, volume);
for (const sub of ['signed', 'pending', 'held']) fs.mkdirSync(path.join(base, sub), { recursive: true });

const results = [];
for (const bm of driven.bookmarks) {
  const outcome = executeBookmark(ix, bm, store, { signer });
  const entry = {
    bookmark: bm, outcome: outcome.outcome,
    holdKind: outcome.holdKind || null,
    signed: outcome.signed, alreadySigned: outcome.alreadySigned || false,
    event: outcome.event || null,
    page: outcome.page || null,
    reason: outcome.reason || null,
    // Source-stream position the reviewer re-checks against: the exact byte
    // range of the page's laid strokes for this bookmark.
    sourceSpan: outcome.evidence
      ? { firstPos: outcome.evidence.firstPos, lastEnd: outcome.evidence.lastEnd }
      : (outcome.missingByteRange || null),
  };
  if (outcome.outcome === 'sign') {
    const frame = restoreToMoment(ix, { pageTab: outcome.page.tab, moment: bm.moment, pageName: bm.pageName });
    const raster = renderPhotocopy(ix, frame, { quality: 'screen' });
    const png = photocopyPNG(raster);
    const name = `${bm.pageName}-m${bm.moment}-${outcome.event.id}`;
    fs.writeFileSync(path.join(base, 'signed', name + '.png'), png);
    fs.writeFileSync(path.join(base, 'signed', name + '.event.json'), JSON.stringify(outcome.event, null, 2));
    entry.previewPng = path.relative(outDir, path.join(base, 'signed', name + '.png'));
    entry.review = '已签页';
    entry.reviewGroup = outcome.alreadySigned ? 'supplemented' : 'signed';
  } else if (outcome.outcome === 'supplement') {
    const name = `${bm.pageName}-m${bm.moment}-${outcome.event.id}`;
    fs.writeFileSync(path.join(base, 'pending', name + '.ticket.json'), JSON.stringify(outcome.event, null, 2));
    entry.review = '待核处';
    entry.reviewGroup = 'pending';
  } else {
    const name = `${bm.pageName}-m${bm.moment}-hold`;
    fs.writeFileSync(path.join(base, 'held', name + '.json'), JSON.stringify(entry, null, 2));
    entry.review = '待核处';
    entry.reviewGroup = 'held';
  }
  results.push(entry);
}

const review = {
  // The three groups a human checks separately. Every entry carries the
  // source-stream span so each page can be re-verified from its bytes.
  toVerify: results.filter((r) => r.reviewGroup === 'held' || r.reviewGroup === 'pending')
    .map((r) => ({ page: r.bookmark.pageName, moment: r.bookmark.moment,
      state: r.reviewGroup, holdKind: r.holdKind, reason: r.reason, sourceSpan: r.sourceSpan })),
  signed: results.filter((r) => r.reviewGroup === 'signed')
    .map((r) => ({ page: r.bookmark.pageName, moment: r.bookmark.moment, eventId: r.event.id,
      sourceSpan: r.sourceSpan, png: r.previewPng })),
  supplemented: results.filter((r) => r.reviewGroup === 'supplemented')
    .map((r) => ({ page: r.bookmark.pageName, moment: r.bookmark.moment, eventId: r.event.id,
      sourceSpan: r.sourceSpan, png: r.previewPng })),
};

const summary = {
  volume, tape: tapeArg, ledger: ledgerArg,
  bookmarks: driven.bookmarks.length,
  signed: results.filter((r) => r.outcome === 'sign').length,
  supplements: results.filter((r) => r.outcome === 'supplement').length,
  held: results.filter((r) => r.outcome === 'hold').length,
  halfMarkerRecords: driven.halfMarkers.length,
  invalidRecords: driven.invalid.length,
  review,
  results,
};
fs.writeFileSync(path.join(base, 'report.json'), JSON.stringify(summary, null, 2));
fs.writeFileSync(path.join(base, 'review.json'), JSON.stringify(review, null, 2));

if (json) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log(`${volume}: bookmarks=${summary.bookmarks} signed=${summary.signed} ` +
    `supplements=${summary.supplements} held=${summary.held} ` +
    `halfMarkers=${summary.halfMarkerRecords} invalid=${summary.invalidRecords}`);
  for (const r of results) {
    const tag = r.outcome === 'sign' ? `SIGN ${r.event.id}` :
      r.outcome === 'supplement' ? `待补 ${r.event.id}` : `压着 ${r.holdKind}`;
    console.log(`  ${r.bookmark.pageName} m${r.bookmark.moment} -> ${tag}` +
      (r.reason ? ` (${r.reason})` : ''));
  }
  console.log(`  report: ${path.join(base, 'report.json')}`);
}
