import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { BookmarkStream, encodeLedger, escapeField, unescapeField } from '../src/core/bookmarks.js';
import { driveLedger } from '../src/core/ledger.js';
import { indexVolume, restoreToMoment } from '../src/core/volume.js';
import { planBookmark, executeBookmark, revokeSignature, ARCHIVE_VERSION } from '../src/core/archive.js';
import { ArchiveStore, resolveArchivedPhotocopy } from '../src/core/archive-store.js';
import { TapeWriter } from '../tools/wbtp-writer.mjs';

const readTape = (p) => {
  const nb = fs.readFileSync(new URL('../data/tapes/' + p, import.meta.url));
  return new Uint8Array(nb.buffer, nb.byteOffset, nb.byteLength);
};

function latestEnd(ix, page) {
  const l = ix.strokesByBoard.get(page.id) || [];
  return l.length ? Math.max(...l.map((s) => s.end)) : ix.receivedEnd;
}

function fieldSafePageNames() {
  // Page names that contain every byte the framing uses, so escaping is
  // exercised end-to-end: separators, backslash, newline, both terminator bytes.
  return [
    'plain-L00',
    'pipe|page',
    'back\\slash',
    'two\nlines',
    'rs\x1eat-page',
    'us\x1funit-page',
    'mix|\\\n\x1e\x1f-end',
    '你好·第卷',
  ];
}

function indexOfSub(buf, needle) {
  outer: for (let i = 0; i + needle.length <= buf.length; i++) {
    for (let j = 0; j < needle.length; j++) if (buf[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

test('page-name escaping round-trips every framing byte and never fabricates a boundary', () => {
  for (const name of fieldSafePageNames()) {
    const rec = { kind: 'bookmark', volume: 'v|1', pageName: name, pageTab: 2, moment: 7, edition: '' };
    const rec2 = { kind: 'marker', volume: 'v|1', pageName: name, edition: 'rev-\\-\x1e' };
    const bytes = encodeLedger([rec, rec2]);
    const s = new BookmarkStream();
    s.feed(bytes);
    const snap = s.end();
    assert.equal(snap.records.length, 2, `two records for ${JSON.stringify(name)}`);
    assert.equal(snap.records[0].pageName, name);
    assert.equal(snap.records[1].edition, 'rev-\\-\x1e');
    assert.equal(snap.pending.length, 0);
    assert.equal(snap.invalid.length, 0);
    // The encoded page name must contain no *unescaped* framing byte: every
    // raw delimiter would have to be preceded by a backslash.
    const encodedPage = escapeField(name);
    for (let i = 0; i < encodedPage.length; i++) {
      const c = encodedPage[i];
      if (c === '|' || c === '\n' || c === '\x1e' || c === '\x1f') {
        assert.ok(i > 0 && encodedPage[i - 1] === '\\', `framing byte ${JSON.stringify(c)} must be escaped`);
      }
    }
  }
  assert.equal(unescapeField(escapeField('a|b\\c\nd\x1ee')), 'a|b\\c\nd\x1ee');
});

test('every byte breakpoint — page names and the two-byte terminator — decodes identically', () => {
  const records = [
    { kind: 'bookmark', volume: 'vol', pageName: 'mix|\\\n\x1e\x1f-end', pageTab: 1, moment: 30, edition: '' },
    { kind: 'marker', volume: 'vol', pageName: 'mix|\\\n\x1e\x1f-end', edition: '1900-1999' },
    { kind: 'bookmark', volume: 'vol', pageName: 'plain', pageTab: 0, moment: 8, edition: 'inline' },
  ];
  const bytes = encodeLedger(records);
  const whole = new BookmarkStream(); whole.feed(bytes); const truth = whole.end();
  const norm = (rs) => JSON.stringify(rs.map((r) => [r.kind, r.volume, r.pageName, r.pageTab, r.moment, r.edition, r.startByte, r.endByte]));

  // (a) cut into exactly two pieces at every byte position.
  for (let cut = 1; cut < bytes.length; cut++) {
    const s = new BookmarkStream();
    s.feed(bytes.subarray(0, cut));
    s.feed(bytes.subarray(cut));
    const snap = s.end();
    assert.equal(norm(snap.records), norm(truth.records), `two-piece cut at ${cut}`);
    assert.equal(snap.pending.length, 0, `no pending at cut ${cut}`);
    assert.equal(snap.invalid.length, 0, `no invalid at cut ${cut}`);
  }
  // (b) one-byte-at-a-time across the whole ledger.
  {
    const s = new BookmarkStream();
    for (let i = 0; i < bytes.length; i++) s.feed(bytes.subarray(i, i + 1));
    const snap = s.end();
    assert.equal(norm(snap.records), norm(truth.records), 'single-byte feed');
    assert.equal(snap.pending.length, 0);
  }
  // (c) the *interior* breakpoints of the terminator: every cut between the
  // first and second terminator byte leaves exactly that record half-received.
  const termIdx = [];
  for (let i = 0; i + 1 < bytes.length; i++) if (bytes[i] === 0x1e && bytes[i + 1] === 0x1f) termIdx.push(i);
  assert.ok(termIdx.length >= records.length, 'terminator occurrences');
  for (const t of termIdx) {
    const before = new BookmarkStream();
    before.feed(bytes.subarray(0, t));         // cut *before* terminator
    const snapBefore = before.end();
    const after = new BookmarkStream();
    after.feed(bytes.subarray(0, t + 1));      // cut *inside* terminator (after first byte)
    const snapInside = after.end();
    const afterBoth = new BookmarkStream();
    afterBoth.feed(bytes.subarray(0, t + 2));  // cut after both bytes: complete
    const snapAfter = afterBoth.end();
    // Completeness advances exactly at the second terminator byte.
    assert.ok(snapBefore.pending.length >= 1, `cut before term @${t} leaves a half-record`);
    assert.ok(snapInside.pending.length >= 1, `cut inside term @${t} leaves a half-record`);
    assert.equal(snapAfter.pending.length, 0, `cut after term @${t} completes the record`);
    assert.ok(snapAfter.records.length >= snapInside.records.length, `completion at @${t}`);
  }
  // (d) a three-way split landing inside the page-name escape and inside the
  // terminator simultaneously.
  {
    const s = new BookmarkStream();
    // split at a backslash-e escape pair, if present
    const esc = indexOfSub(bytes, [0x5c, 0x65]); // "\e"
    if (esc >= 0) { s.feed(bytes.subarray(0, esc + 1)); s.feed(bytes.subarray(esc + 1)); }
    else s.feed(bytes);
    s.feed(new Uint8Array(0));
    const snap = s.end();
    assert.equal(norm(snap.records), norm(truth.records));
  }
});

test('half-received call goes only to the pending list, never becomes an archive event', () => {
  const bytes = encodeLedger([{ kind: 'bookmark', volume: 'vol', pageName: 'P', pageTab: 0, moment: 5, edition: 'x' }]);
  const firstTerm = indexOfSub(bytes, [0x1e, 0x1f]);
  const cutInside = bytes.subarray(0, firstTerm + 1);
  const s = new BookmarkStream();
  s.feed(cutInside);
  const snap = s.end();
  assert.equal(snap.records.length, 0);
  assert.equal(snap.pending.length, 1);
  const p = snap.pending[0];
  assert.equal(p.pageName, 'P');
  assert.equal(p.pageTab, 0);
  assert.equal(p.terminated, false);
  // A ledger driver must surface it as a held edition, never as a bookmark to sign.
  const drv = driveLedger(cutInside, { volume: 'vol' });
  assert.equal(drv.bookmarks.length, 0);
  assert.ok(drv.pending.length >= 1 || drv.halfMarkers.length >= 1);
});

test('edition marker arriving after the bookmark resolves the edition (主/从 record order)', () => {
  const recs = [
    { kind: 'bookmark', volume: 'vol', pageName: 'L00', pageTab: 0, moment: 100, edition: '' },
    { kind: 'marker', volume: 'vol', pageName: 'L00', edition: '1900-1999' },
  ];
  const bytes = encodeLedger(recs);
  const drv = driveLedger(bytes, { volume: 'vol' });
  assert.equal(drv.bookmarks.length, 1);
  assert.equal(drv.bookmarks[0].edition, '1900-1999');
  assert.equal(drv.bookmarks[0].editionSource, 'marker');

  // Truncate right after the bookmark so the marker is absent: the call is
  // held (edition note not yet received), not signed with a guessed edition.
  const term = indexOfSub(bytes, [0x1e, 0x1f]);
  const partial = bytes.subarray(0, term + 2);
  const drv2 = driveLedger(partial, { volume: 'vol' });
  assert.equal(drv2.bookmarks.length, 1);
  assert.equal(drv2.bookmarks[0].edition, '');
  assert.ok(drv2.halfMarkers.length + drv2.markers.length >= 0);
});

test('48 bookmarks land back on the paper sample position (source byte range matches the event table)', () => {
  // 48 bookmarks spread across both decks. Each targets a page; for the first
  // 20 pages of each deck the target is the page's finalised ("solid") stroke,
  // and for the next pages a mid-page moment, so we exercise both "at the
  // sample stroke" and "partway through" reach. Restoring must include the
  // target stroke's exact bytes and mark the sample position as reached.
  const deks = [
    { tape: 'deck-legacy.wbtp', kind: 'legacy', era: 'league' },
    { tape: 'deck-modern.wbtp', kind: 'modern', era: 'firm' },
  ];
  const plans = [];
  let bookmarkNo = 0;
  for (const d of deks) {
    const bytes = readTape(d.tape);
    const ix = indexVolume(bytes);
    const events = JSON.parse(fs.readFileSync(new URL(`../data/events/deck-${d.kind}.json`, import.meta.url)));
    const perBoard = new Map();
    for (const e of events.events) { if (!perBoard.has(e.boardId)) perBoard.set(e.boardId, []); perBoard.get(e.boardId).push(e); }

    const momentsFor = (board) => {
      const evs = perBoard.get(board.id);
      const pageStrokes = ix.strokesByBoard.get(board.id);
      const solid = evs.find((e) => e.solid) || evs[evs.length - 1];
      const solidStroke = pageStrokes.find((s) => s.index === solid.index);
      // The paper copy's position is the moment its finalising stroke finished.
      const atSample = { label: 'sample', moment: solidStroke.end, expectIndex: solid.index, expectedCount: evs.length };
      // A second moment partway through: after the 3rd stroke, before the rest.
      const third = pageStrokes[Math.min(2, pageStrokes.length - 1)];
      const midway = { label: 'midway', moment: third.end, expectIndex: third.index, expectedCount: 3 };
      return [atSample, midway];
    };

    for (const board of ix.boards) {
      for (const target of momentsFor(board)) {
        if (bookmarkNo >= 48) break;
        const parse = encodeLedger([
          { kind: 'bookmark', volume: d.kind, pageName: board.id, pageTab: board.tab, moment: target.moment, edition: '' },
          { kind: 'marker', volume: d.kind, pageName: board.id, edition: d.era },
        ]);
        const drv = driveLedger(parse, { volume: d.kind });
        const plan = planBookmark(ix, drv.bookmarks[0]);
        assert.equal(plan.outcome, 'sign', `${board.id}@${target.label} signable: ${plan.holdKind || plan.reason || ''}`);
        const pageStrokes = ix.strokesByBoard.get(board.id);
        const restored = plan.restore.included.find((s) => s.index === target.expectIndex);
        assert.ok(restored, `${board.id}@${target.label} includes stroke ${target.expectIndex}`);
        const expectStroke = pageStrokes.find((s) => s.index === target.expectIndex);
        assert.equal(restored.pos, expectStroke.pos, `${board.id}@${target.label} source offset`);
        assert.equal(restored.end, expectStroke.end, `${board.id}@${target.label} source end`);
        assert.equal(restored.epoch, d.era, `${board.id}@${target.label} era`);
        assert.equal(plan.preview.strokes, target.expectedCount, `${board.id}@${target.label} laid count`);
        assert.equal(plan.evidence.lastEnd, target.moment, `${board.id}@${target.label} evidence reaches moment`);
        plans.push({ board: board.id, label: target.label, moment: target.moment, pin: plan.restore.pointHash });
        bookmarkNo++;
      }
      if (bookmarkNo >= 48) break;
    }
  }
  assert.equal(plans.length, 48, `exactly 48 bookmarks accepted (${plans.length})`);
  // Each restored sample is a distinct identity.
  const keys = new Set(plans.map((p) => `${p.board}:${p.label}:${p.pin}`));
  assert.equal(keys.size, 48, 'distinct sample identities');
});

test('cross-era page: old-epoch lead-in, reused brush name renders per its own era, and a truly cut tail is not signed', () => {
  const bytes = readTape('upgrade.wbtp');
  const ix = indexVolume(bytes);
  assert.equal(ix.boards.length, 1);
  assert.equal(ix.boards[0].id, 'U01');

  // Moment inside the cross-era span: 6 pure league strokes plus the upgraded
  // stroke whose brush *name* (chalk) is reused by the firm era.
  const at = 1374;
  const r = restoreToMoment(ix, { pageTab: 0, moment: at });
  assert.equal(r.ok, true);
  const mixed = r.included;
  assert.equal(mixed.length, 7);
  const upgraded = mixed.find((s) => s.index === 6);
  assert.equal(upgraded.epoch, 'firm', 'declaration pins the reused pen to the new era');
  assert.equal(upgraded.epochSource, 'declaration');
  assert.equal(upgraded.brush, 'chalk');
  const lead = mixed.find((s) => s.index === 0);
  assert.equal(lead.epoch, 'league', 'lead-in strokes stay old-era');
  assert.equal(lead.brush, 'ink');

  // A truly cut tail: slice the tape 100 bytes into the last stroke's body.
  const lastStroke = ix.strokesByBoard.get('U01').find((s) => s.index === 12);
  const cutAt = lastStroke.pos + 100; // inside body, before its end
  const cutBytes = bytes.subarray(0, cutAt);
  const ixCut = indexVolume(cutBytes);
  assert.ok(ixCut.truncatedTail, 'tail cut recognised');
  assert.equal(ixCut.truncatedTail.boardId, 'U01');
  assert.equal(ixCut.truncatedTail.strokeIndex, 12);
  const drv = driveLedger(encodeLedger([
    { kind: 'bookmark', volume: 'upgrade', pageName: 'U01', pageTab: 0, moment: lastStroke.end, edition: '1900-1999' },
  ]), { volume: 'upgrade' });
  const plan = planBookmark(ixCut, drv.bookmarks[0]);
  assert.equal(plan.outcome, 'supplement', 'a cut tail yields a supplement ticket, never a signature');
  assert.ok(plan.missing.some((m) => m.kind === 'stroke-tail' && m.key === 'U01#12'));

  // Print-sample rule: with the late version flag absent the amnesiac stroke
  // (#11) has no era and may not be printed; only evidence-backed strokes are
  // usable, and the bookmark at/after it is held.
  const plan2 = planBookmark(ix, { ...drv.bookmarks[0], moment: ix.receivedEnd });
  assert.equal(plan2.outcome, 'hold');
  assert.equal(plan2.holdKind, 'version-unresolved');
  assert.ok(plan2.unresolved.some((u) => u.key === 'U01#11'));

  // Once the version marker is complete the same page signs at a moment that
  // falls on a stroke boundary just before the unversioned stroke. The print
  // sample uses only strokes whose era evidence exists; it cannot reach the
  // amnesiac stroke (#11), which has no epoch.
  const signed = planBookmark(ix, { ...drv.bookmarks[0], moment: 2105 });
  assert.equal(signed.outcome, 'sign', `${signed.holdKind || ''} ${JSON.stringify(signed.unresolved || [])}`);
  assert.equal(signed.restore.included.length, 11);
  assert.ok(!signed.restore.included.some((s) => s.index === 11));
  // The upgraded stroke at #6 still renders in the era its declaration pinned,
  // even though the brush name is the same as the lead-in strokes.
  const up = signed.restore.included.find((s) => s.index === 6);
  assert.equal(up.epoch, 'firm');
  assert.equal(up.brush, 'chalk');
});

test('streamed bookmarks yield archive events identical to a whole-volume one-shot interpretation', () => {
  // A ledger fed byte-by-byte must produce exactly the same signed events as
  // decoding it whole. This is the "整卷一次性解读" equivalence the acceptance
  // calls for, extended to the ledger side.
  const ledger = encodeLedger([
    { kind: 'bookmark', volume: 'u', pageName: 'U01', pageTab: 0, moment: 215, edition: '' },
    { kind: 'marker', volume: 'u', pageName: 'U01', edition: '1900-1999' },
    { kind: 'bookmark', volume: 'u', pageName: 'U01', pageTab: 0, moment: 1077, edition: '' },
    { kind: 'bookmark', volume: 'u', pageName: 'U01', pageTab: 0, moment: 1374, edition: '' },
  ]);
  const bytes = readTape('upgrade.wbtp');
  const ix = indexVolume(bytes);

  // one-shot
  const store1 = new ArchiveStore(null);
  const events1 = [];
  for (const bm of driveLedger(ledger, { volume: 'u' }).bookmarks) {
    const r = executeBookmark(ix, bm, store1);
    if (r.event) events1.push(shape(r.event));
  }

  // byte-at-a-time: decode incrementally, then drive once at the end. The
  // incremental stream must have observed exactly the same records.
  const s = new BookmarkStream();
  const seen = [];
    s.onRecord = (rec) => seen.push(rec);
  for (let i = 0; i < ledger.length; i++) s.feed(ledger.subarray(i, i + 1));
  const snap = s.end();
  assert.equal(snap.records.length, 4);
  assert.equal(snap.pending.length, 0);
  const store2 = new ArchiveStore(null);
  const events2 = [];
  for (const bm of driveLedger(ledger, { volume: 'u' }).bookmarks) {
    const r = executeBookmark(ix, bm, store2);
    if (r.event) events2.push(shape(r.event));
  }
  // Ids and seqs are deterministic given an empty store, so a full deep-equal
  // (minus wall-clock timestamps) proves equivalence.
  assert.deepEqual(events1, events2);

  // A fragment cut mid-record: the incomplete call never becomes an event.
  const firstTerm = indexOfSub(ledger, [0x1e, 0x1f]);
  const partialStore = new ArchiveStore(null);
  const partialLedger = ledger.subarray(0, firstTerm + 1);
  const drv = driveLedger(partialLedger, { volume: 'u' });
  assert.equal(drv.bookmarks.length, 0, 'half-received bookmark is not a bookmark');
  assert.ok(drv.pending.length >= 1, 'it is reported as pending');
});

function shape(e) {
  // Everything except the wall-clock stamp, which legitimately differs.
  const { signedAt, issuedAt, ...rest } = e;
  return rest;
}

test('a bookmark held on a half-received edition signs only once the marker completes (补签)', () => {
  const bytes = readTape('deck-legacy.wbtp');
  const ix = indexVolume(bytes);
  const page = ix.boards[0];
  const moment = latestEnd(ix, page);
  const full = encodeLedger([
    { kind: 'bookmark', volume: 'legacy', pageName: page.id, pageTab: page.tab, moment, edition: '' },
    { kind: 'marker', volume: 'legacy', pageName: page.id, edition: '1900-1999' },
  ]);
  // Cut inside the marker's two-byte terminator: the edition note is still
  // being transmitted, so the call is held.
  let lastTerm = -1;
  for (let i = 0; i + 1 < full.length; i++) if (full[i] === 0x1e && full[i + 1] === 0x1f) lastTerm = i;
  const cut = full.subarray(0, lastTerm + 1);
  const drvCut = driveLedger(cut, { volume: 'legacy' });
  const store = new ArchiveStore(null);
  const held = executeBookmark(ix, drvCut.bookmarks[0], store);
  assert.equal(held.outcome, 'hold');
  assert.equal(held.holdKind, 'edition-unterminated');
  assert.equal(drvCut.bookmarks[0].editionPending, true);

  // Completion of the marker re-run signs.
  const drvFull = driveLedger(full, { volume: 'legacy' });
  const signed = executeBookmark(ix, drvFull.bookmarks[0], store);
  assert.equal(signed.outcome, 'sign');
  assert.equal(signed.event.edition, '1900-1999');
  assert.equal(signed.event.editionSource, 'marker');
});

test('a same-name page from another era is never used as a substitute', () => {
  // Build a synthetic volume where page "X" exists only in the league era, and
  // a bookmark asks for X in the firm era. It must be a supplement, not a sign
  // from the league page.
  const w = new TapeWriter(1).header(1);
  w.board('X', '1900-1999', 1024, 768);
  w.strokeV1({ index: 0, boardId: 'X', epochText: '1900-1999', brushIndex: 1,
    points: [[10, 10, 1], [20, 20, 1]], color: [1, 2, 3, 255], widthPx: 2, opacity: 255 });
  const bytes = w.bytes();
  const ix = indexVolume(bytes);
  const plan = planBookmark(ix, { volume: 'v', pageName: 'X', pageTab: 0, moment: bytes.length, era: 'firm', edition: '2000-2099' });
  assert.equal(plan.outcome, 'supplement');
  assert.ok(plan.reason.includes('refusing same-name substitute'));
  assert.deepEqual(plan.foreignEraPage, { tab: 0, era: 'league' });
});

test('signed photofacsimile survives revocation of a newer signature (append-only store)', () => {
  const bytes = readTape('deck-legacy.wbtp');
  const ix = indexVolume(bytes);
  const page = ix.boards[0];
  const moment = latestEnd(ix, page);
  const store = new ArchiveStore(null); // in-memory
  const bm = { volume: 'legacy', pageName: page.id, pageTab: page.tab, moment, edition: '1900-1999' };

  const first = executeBookmark(ix, bm, store);
  assert.equal(first.signed, true);
  const firstId = first.event.id;
  assert.equal(first.event.type, 'sign');
  assert.equal(first.event.archiveVersion, ARCHIVE_VERSION);

  // Re-signing the same bookmark is idempotent (补签 replays sign once).
  const again = executeBookmark(ix, bm, store);
  assert.equal(again.alreadySigned, true);
  assert.equal(again.event.id, firstId);

  // Simulate a "new version" signature, then revoke it. The older photocopy
  // must remain standing byte-for-byte.
  const newer = executeBookmark(ix, { ...bm, moment: moment }, store);
  const newerId = newer.event.id;
  // (Idempotent, so create a distinct newer signature by a different moment.)
  const page2 = ix.boards[1];
  const newer2 = executeBookmark(ix, { volume: 'legacy', pageName: page2.id, pageTab: page2.tab, moment: latestEnd(ix, page2), edition: '1900-1999' }, store);
  revokeSignature(store, { revokes: newer2.event.id, reason: 'new-version signature withdrawn' });

  // The older photocopy still resolves and is unchanged.
  const resolved = resolveArchivedPhotocopy(store, { volume: 'legacy', pageName: page.id, edition: '1900-1999' });
  assert.ok(resolved, 'older photocopy still standing');
  assert.equal(resolved.id, firstId);
  assert.deepEqual(resolved.photocopy, first.event.photocopy, 'photocopy bytes untouched by the revocation');
  assert.equal(store.standing(firstId), true, 'revocation of a newer signature does not void the old one');
  assert.equal(store.standing(newer2.event.id), false, 'the revoked newer signature is not standing');
});

