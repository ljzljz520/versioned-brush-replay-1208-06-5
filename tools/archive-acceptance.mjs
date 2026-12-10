#!/usr/bin/env node
// Archive acceptance runner: proves the seven requirements against fixtures.
//
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BookmarkStream, encodeLedger } from '../src/core/bookmarks.js';
import { driveLedger } from '../src/core/ledger.js';
import { indexVolume, restoreToMoment } from '../src/core/volume.js';
import { planBookmark, executeBookmark, revokeSignature } from '../src/core/archive.js';
import { ArchiveStore, resolveArchivedPhotocopy } from '../src/core/archive-store.js';
import { renderPhotocopy } from '../src/node/photocopy.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const L = (p) => new Uint8Array(fs.readFileSync(path.join(root, p)));

let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

// [1] byte-breakpoint sweep of page names + the two-byte terminator, and the
//     equvalence of streamed vs whole-volume archive events.
console.log('\n[1] page-name escaping + terminator byte breakpoints');
{
  const recs = [
    { kind: 'bookmark', volume: 'v', pageName: 'a|b\\c\nd\x1e\x1f', pageTab: 0, moment: 10, edition: '' },
    { kind: 'marker', volume: 'v', pageName: 'a|b\\c\nd\x1e\x1f', edition: 'x\x1ey' },
    { kind: 'bookmark', volume: 'v', pageName: 'plain', pageTab: 1, moment: 20, edition: 'inline' },
  ];
  const bytes = encodeLedger(recs);
  const whole = new BookmarkStream(); whole.feed(bytes); const truth = whole.end();
  const norm = (rs) => JSON.stringify(rs.map((r) => [r.kind, r.pageName, r.pageTab, r.moment, r.edition]));
  let ok = true;
  for (let cut = 1; cut < bytes.length && ok; cut++) {
    const s = new BookmarkStream(); s.feed(bytes.subarray(0, cut)); s.feed(bytes.subarray(cut));
    const snap = s.end();
    if (norm(snap.records) !== norm(truth.records) || snap.pending.length) ok = false;
  }
  // one-byte feed
  { const s = new BookmarkStream(); for (let i = 0; i < bytes.length; i++) s.feed(bytes.subarray(i, i + 1)); if (norm(s.end().records) !== norm(truth.records)) ok = false; }
  check('every byte breakpoint decodes losslessly', ok);

  // interior terminator breakpoints keep the record half-received
  let interior = true;
  for (let i = 0; i + 1 < bytes.length; i++) {
    if (bytes[i] === 0x1e && bytes[i + 1] === 0x1f) {
      const a = new BookmarkStream(); a.feed(bytes.subarray(0, i)); const pa = a.end();
      const b = new BookmarkStream(); b.feed(bytes.subarray(0, i + 1)); const pb = b.end();
      const c = new BookmarkStream(); c.feed(bytes.subarray(0, i + 2)); const pc = c.end();
      if (!(pa.pending.length >= 1 && pb.pending.length >= 1 && pc.pending.length === 0)) interior = false;
    }
  }
  check('terminator interior breakpoints hold the record, completion advances', interior);
}

// [2] 48 bookmarks land back on the paper sample position.
console.log('\n[2] 48 bookmarks return to the paper sample position');
{
  const deks = [
    { kind: 'legacy', era: 'league' },
    { kind: 'modern', era: 'firm' },
  ];
  let n = 0, ok = 0;
  for (const d of deks) {
    const ix = indexVolume(L(`data/tapes/deck-${d.kind}.wbtp`));
    const ev = JSON.parse(fs.readFileSync(path.join(root, `data/events/deck-${d.kind}.json`), 'utf8'));
    const perBoard = new Map(); for (const e of ev.events) { if (!perBoard.has(e.boardId)) perBoard.set(e.boardId, []); perBoard.get(e.boardId).push(e); }
    for (const page of ix.boards) {
      const evs = perBoard.get(page.id); const ps = ix.strokesByBoard.get(page.id);
      const solid = evs.find((e) => e.solid) || evs[evs.length - 1];
      const ss = ps.find((s) => s.index === solid.index);
      // Two moments per page: at the sample stroke, and partway through.
      const third = ps[Math.min(2, ps.length - 1)];
      const targets = [
        { moment: ss.end, idx: solid.index, count: evs.length },
        { moment: third.end, idx: third.index, count: 3 },
      ];
      for (const t of targets) {
        if (n >= 48) break;
        const fam = encodeLedger([
          { kind: 'bookmark', volume: d.kind, pageName: page.id, pageTab: page.tab, moment: t.moment, edition: '' },
          { kind: 'marker', volume: d.kind, pageName: page.id, edition: d.era },
        ]);
        const plan = planBookmark(ix, driveLedger(fam, { volume: d.kind }).bookmarks[0]);
        if (plan.outcome === 'sign') {
          const s = plan.restore.included.find((x) => x.index === t.idx);
          const expect = ps.find((x) => x.index === t.idx);
          if (s && s.pos === expect.pos && s.end === expect.end && s.epoch === d.era &&
            plan.preview.strokes === t.count && plan.restore.evidence.lastEnd === t.moment) ok++;
        }
        n++;
      }
      if (n >= 48) break;
    }
    if (n >= 48) break;
  }
  check(`48/48 sample positions land on exact source bytes`, n === 48 && ok === 48, `${ok}/${n}`);
}

// [3] cross-era page mid-format; reused brush name resolves per its own era;
//     a truly cut tail is not signed.
console.log('\n[3] cross-era page, reused brush name, cut tail');
{
  const ix = indexVolume(L('data/tapes/upgrade.wbtp'));
  const at = restoreToMoment(ix, { pageTab: 0, moment: 1374 });
  const up = at.included.find((s) => s.index === 6);
  check('reused chalk name pins to the declaration era (firm)', up && up.epoch === 'firm' && up.brush === 'chalk');
  const lead = at.included.find((s) => s.index === 0);
  check('old-era lead-in stays league', lead && lead.epoch === 'league');
  // cut tail
  const cut = L('data/tapes/upgrade-cut.wbtp');
  const ixCut = indexVolume(cut);
  const drv = driveLedger(L('data/archive/upgrade-cut.wbab'), { volume: 'upgrade-cut' });
  const plan = planBookmark(ixCut, drv.bookmarks[0]);
  check('cut tail yields a supplement, never a signature', plan.outcome === 'supplement' &&
    plan.missing.some((m) => m.kind === 'stroke-tail' && m.key === 'U01#12'));
  // amnesiac stroke blocks the sample
  const late = planBookmark(ix, { ...driveLedger(encodeLedger([
    { kind: 'bookmark', volume: 'u', pageName: 'U01', pageTab: 0, moment: 2446, edition: '1900-1999' },
  ]), { volume: 'u' }).bookmarks[0] });
  check('stroke without an era cannot be printed or signed', late.outcome === 'hold' &&
    late.unresolved.some((u) => u.key === 'U01#11'));
}

// [4] same-name page from another era is never a substitute.
console.log('\n[4] same-name page is never substituted across editions');
{
  // synthetic volume with only a league page named X
  const { TapeWriter } = await import('../tools/wbtp-writer.mjs');
  const w = new TapeWriter(1).header(1);
  w.board('X', '1900-1999', 1024, 768);
  w.strokeV1({ index: 0, boardId: 'X', epochText: '1900-1999', brushIndex: 1, points: [[1, 1, 1]], color: [1, 1, 1, 255], widthPx: 2, opacity: 255 });
  const ix = indexVolume(w.bytes());
  const plan = planBookmark(ix, { volume: 'v', pageName: 'X', pageTab: 0, moment: w.bytes().length, era: 'firm', edition: '2000-2099' });
  check('foreign-era page produces a supplement, not a sign', plan.outcome === 'supplement' &&
    plan.reason.includes('refusing same-name substitute'));
}

// [5] revocation of a newer signature leaves the older photocopy untouched.
console.log('\n[5] revocation leaves archived photocopies byte-for-byte intact');
{
  const ix = indexVolume(L('data/tapes/deck-legacy.wbtp'));
  const store = new ArchiveStore(null);
  const p0 = ix.boards[0]; const m0 = Math.max(...ix.strokesByBoard.get(p0.id).map((s) => s.end));
  const e0 = executeBookmark(ix, { volume: 'L', pageName: p0.id, pageTab: p0.tab, moment: m0, edition: '1900-1999' }, store).event;
  const p1 = ix.boards[1]; const m1 = Math.max(...ix.strokesByBoard.get(p1.id).map((s) => s.end));
  const e1 = executeBookmark(ix, { volume: 'L', pageName: p1.id, pageTab: p1.tab, moment: m1, edition: '1900-1999' }, store).event;
  revokeSignature(store, { revokes: e1.id, reason: 'newer signature withdrawn' });
  const res = resolveArchivedPhotocopy(store, { volume: 'L', pageName: p0.id, edition: '1900-1999' });
  check('older photocopy still resolves with identical digest', res && res.photocopy.digest === e0.photocopy.digest);
  check('revoked newer signature is not standing', store.standing(e1.id) === false);
}

// [6] hold on half-received edition, sign once it completes (补签).
console.log('\n[6] hold on a half-received edition, 补签 on completion');
{
  const ix = indexVolume(L('data/tapes/deck-legacy.wbtp'));
  const page = ix.boards[0]; const moment = Math.max(...ix.strokesByBoard.get(page.id).map((s) => s.end));
  const full = encodeLedger([
    { kind: 'bookmark', volume: 'L', pageName: page.id, pageTab: page.tab, moment, edition: '' },
    { kind: 'marker', volume: 'L', pageName: page.id, edition: '1900-1999' },
  ]);
  let lt = -1; for (let i = 0; i + 1 < full.length; i++) if (full[i] === 0x1e && full[i + 1] === 0x1f) lt = i;
  const store = new ArchiveStore(null);
  const cut = executeBookmark(ix, driveLedger(full.subarray(0, lt + 1), { volume: 'L' }).bookmarks[0], store);
  check('half-received edition holds the call', cut.outcome === 'hold' && cut.holdKind === 'edition-unterminated');
  const done = executeBookmark(ix, driveLedger(full, { volume: 'L' }).bookmarks[0], store);
  check('completed edition signs it', done.outcome === 'sign' && done.event.editionSource === 'marker');
}

// [7] performance envelope.
console.log('\n[7] performance: flip rate and preview P95');
{
  const ix = indexVolume(L('data/tapes/deck-legacy.wbtp'));
  const times = [];
  for (let r = 0; r < 3; r++) for (const page of ix.boards) {
    const s = ix.strokesByBoard.get(page.id); const moment = Math.max(...s.map((x) => x.end));
    const t = performance.now(); const f = restoreToMoment(ix, { pageTab: page.tab, moment }); renderPhotocopy(ix, f, { quality: 'screen' });
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * 0.95)];
  const rate = 1000 / times[Math.floor(times.length / 2)];
  check(`preview P95 ${p95.toFixed(1)} ms <= 210 ms`, p95 <= 210);
  check(`flip rate ${rate.toFixed(0)}/s (single core) >= 20/s`, rate >= 20);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
