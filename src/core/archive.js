// Archivist photocopy engine: turn bookmarks into signed archive events.
//
// A bookmark names (volume, pageName, pageTab, moment, edition). The engine
// resolves the page in the volume's index, replays the old-version call stream
// up to `moment`, and previews. Only evidence-backed previews may be signed:
//
//   sign               every included stroke is wholly received and wholly
//                      laid at the moment, epoch/brush pinned, page/edition
//                      unambiguous.
//   hold               (压着别签发) same-name page claimed by more than one
//                      page in the volume, or the edition note has not been
//                      fully transmitted (its marker is still half-received).
//                      No event. Retry once the evidence completes.
//   pending-supplement (待补条 / 待补清单) the page is missing in the
//                      requested era, or source bytes for the requested
//                      moment were cut short (断尾). A supplement ticket is
//                      issued naming the missing range. It is never a signed
//                      photocopy, and a same-name page from another edition is
//                      never used to fill the hole.
//
// Supplement signing (补签): when a held or pending bookmark's missing
// evidence later arrives, re-running the same ledger signs it then. Signing is
// idempotent per (volume, pageTab, moment, edition), so replaying is safe.
//
// Revocation never rewrites history: see archive-store.js.
import { restoreToMoment } from './volume.js';
import { crc32 } from './crc32.js';

const enc = new TextEncoder();

export const ARCHIVE_VERSION = 'wbab/archive-v1';

// Bookmark shape:
//   { volume, pageName, pageTab, moment, edition, editionSource }
// `edition` may be '' when the note is carried by a separate marker record;
// the ledger driver resolves it before planning.
export function planBookmark(index, bookmark) {
  const page = resolvePage(index, bookmark.pageName, bookmark.pageTab, bookmark.era);

  if (page && page.collides) {
    return hold(bookmark, 'duplicate-page-name', {
      candidates: page.candidateTabs,
      reason: 'page name is claimed by more than one page; refusing to sign blindly',
    });
  }
  if (!page) {
    // Missing page. If a page of this name exists in another era, say so —
    // but it must never be substituted into the photocopy.
    const foreign = foreignEraPage(index, bookmark.pageName, bookmark.era);
    return supplement(bookmark, null, {
      reason: foreign
        ? `page "${bookmark.pageName}" exists only in era ${foreign.era}; refusing same-name substitute`
        : `page "${bookmark.pageName}" is not in this volume`,
      foreignEraPage: foreign ? { tab: foreign.tab, era: foreign.era } : null,
      missing: [{ kind: 'page', pageName: bookmark.pageName, era: bookmark.era }],
    });
  }
  if (!bookmark.edition) {
    return hold(bookmark, 'edition-unterminated', {
      reason: 'edition note has not been fully transmitted yet',
    });
  }

  const restore = restoreToMoment(index, {
    pageTab: page.tab,
    pageName: page.id,
    moment: bookmark.moment,
    era: bookmark.era || null,
  });

  // Source evidence completeness for the requested moment.
  const missing = missingEvidence(index, page, restore, bookmark.moment);
  if (missing.length) {
    return supplement(bookmark, page, {
      reason: 'source evidence for the requested moment is incomplete',
      missing,
      missingByteRange: {
        from: missing.reduce((m, x) => Math.min(m, x.from ?? index.receivedEnd), Infinity),
        to: bookmark.moment,
      },
    });
  }

  // Any stroke whose version cannot be pinned (a half-received version marker,
  // or a missing epoch/brush) blocks signing: the print sample may use only
  // strokes whose era evidence already exists.
  const blocking = restore.unresolved.concat(restore.inFlight.map((s) => ({ ...s, unresolved: 'in-flight' })));
  if (blocking.length) {
    return hold(bookmark, 'version-unresolved', {
      page: pageInfo(page),
      unresolved: blocking.map((u) => ({ key: u.key, reason: u.unresolved })),
      reason: 'one or more strokes cannot be pinned to an era yet; re-sign once the version marker completes',
    });
  }

  return {
    outcome: 'sign',
    bookmark: normalizeBookmark(bookmark),
    page: pageInfo(page),
    edition: bookmark.edition,
    editionSource: bookmark.editionSource || null,
    restore,
    preview: previewOf(restore, page),
    evidence: restore.evidence,
    pointHash: restore.pointHash,
  };
}

// Execute a plan: sign (append an immutable photocopy event), or issue a
// supplement ticket. `store` may be null for a dry run. Signing is idempotent
// per (volume, pageTab, moment, edition).
export function executeBookmark(index, bookmark, store, { signer = 'archivist' } = {}) {
  const plan = planBookmark(index, bookmark);
  if (plan.outcome === 'sign') {
    const existing = store && existingSign(store, plan);
    if (existing) return { ...plan, event: existing, signed: true, alreadySigned: true };
    const event = signEvent(plan, store, signer);
    if (store) store.append(event);
    return { ...plan, event, signed: true, alreadySigned: false };
  }
  if (plan.outcome === 'supplement') {
    const existing = store && existingSupplement(store, plan.bookmark);
    if (existing) return { ...plan, event: existing, signed: false, alreadyIssued: true };
    const event = supplementEvent(plan, store, signer);
    if (store) store.append(event);
    return { ...plan, event, signed: false, alreadyIssued: false };
  }
  return { ...plan, signed: false };
}

function resolvePage(index, pageName, pageTab, era) {
  const named = pageName != null ? index.boards.filter((b) => b.id === pageName) : [];
  const eraNamed = era ? named.filter((b) => b.era === era) : named;

  // The name exists, but only in another era: never resolve to it.
  if (pageName != null && era && named.length > 0 && eraNamed.length === 0) return null;

  if (Number.isInteger(pageTab) && pageTab >= 0 && pageTab < index.boards.length) {
    const tabPage = index.boards[pageTab];
    // The named page must be on the requested tab; otherwise the tab and name
    // disagree about which page this is.
    if (pageName != null && eraNamed.length > 0 && !eraNamed.some((b) => b.tab === pageTab)) {
      return { ...tabPage, collides: true, candidateTabs: eraNamed.map((b) => b.tab).concat(pageTab) };
    }
    if (eraNamed.length > 1) {
      return { ...eraNamed.find((b) => b.tab === pageTab) || eraNamed[0],
        collides: true, candidateTabs: eraNamed.map((b) => b.tab) };
    }
    return tabPage;
  }
  if (eraNamed.length > 1) return { ...eraNamed[0], collides: true, candidateTabs: eraNamed.map((b) => b.tab) };
  return eraNamed[0] || null;
}

function foreignEraPage(index, pageName, era) {
  if (pageName == null) return null;
  const named = index.boards.filter((b) => b.id === pageName);
  const foreign = named.filter((b) => (era ? b.era !== era : false));
  return foreign.length ? { tab: foreign[0].tab, era: foreign[0].era } : null;
}

function missingEvidence(index, page, restore, moment) {
  const missing = [];
  // A tail cut inside the page's own byte range, at or before the moment,
  // means bytes for this page were never received. Name the exact stroke the
  // cut fell into so the supplement ticket says which call is unfinished.
  const tail = index.truncatedTail;
  if (tail && tail.boardId === page.id && moment >= tail.at) {
    if (tail.strokeIndex != null) {
      missing.push({ kind: 'stroke-tail', key: `${tail.boardId}#${tail.strokeIndex}`,
        from: tail.at, declaredBytes: tail.declaredBytes, availableBytes: tail.availableBytes,
        availableEnd: index.receivedEnd, requestedMoment: moment });
    }
    missing.push({ kind: 'tail-cut', from: tail.at,
      availableEnd: index.receivedEnd, requestedMoment: moment });
  }
  if (moment > index.receivedEnd) {
    missing.push({ kind: 'volume-tail', from: index.receivedEnd, requestedMoment: moment,
      missingBytes: moment - index.receivedEnd });
  }
  for (const t of restore.truncated) {
    missing.push({ kind: 'stroke-tail', key: t.key, from: t.pos, declaredEnd: t.end,
      availableEnd: t.pos + t.availableBytes });
  }
  return missing;
}

function pageInfo(page) {
  return { tab: page.tab, id: page.id, era: page.era, eraDeclared: page.eraDeclared,
    width: page.width, height: page.height };
}

function previewOf(restore, page) {
  return {
    width: page.width, height: page.height,
    strokes: restore.included.length,
    strokeKeys: restore.included.map((s) => s.key),
    epochs: unique(restore.included.map((s) => s.epoch)),
    brushes: unique(restore.included.map((s) => s.brush)),
    firstPos: restore.evidence.firstPos,
    lastEnd: restore.evidence.lastEnd,
  };
}

function signEvent(plan, store, signer) {
  const seq = store ? store.nextSeq() : 0;
  const event = {
    type: 'sign',
    archiveVersion: ARCHIVE_VERSION,
    id: `A-${String(seq).padStart(6, '0')}`,
    seq,
    volume: plan.bookmark.volume,
    pageName: plan.bookmark.pageName,
    pageTab: plan.page.tab,
    moment: plan.bookmark.moment,
    edition: plan.edition,
    editionSource: plan.editionSource,
    signer,
    signedAt: nowIso(),
    pageEra: plan.page.era,
    preview: plan.preview,
    evidence: { strokeCount: plan.evidence.strokeCount, firstPos: plan.evidence.firstPos,
      lastEnd: plan.evidence.lastEnd, byteSpan: plan.evidence.byteSpan },
    strokes: plan.restore.provenance,
    photocopy: {
      contentType: 'wbab/photocopy',
      strokeCount: plan.restore.included.length,
      pointHash: plan.restore.pointHash,
      sourceSpan: { firstPos: plan.evidence.firstPos, lastEnd: plan.evidence.lastEnd },
      digest: digestOfPhotocopy(plan),
    },
  };
  return event;
}

function supplementEvent(plan, store, signer) {
  const seq = store ? store.nextSeq() : 0;
  const b = plan.bookmark;
  return {
    type: 'supplement',
    archiveVersion: ARCHIVE_VERSION,
    id: `S-${String(seq).padStart(6, '0')}`,
    seq,
    volume: b.volume,
    pageName: b.pageName,
    pageTab: plan.page ? plan.page.tab : null,
    moment: b.moment,
    edition: b.edition || null,
    missing: plan.missing,
    missingByteRange: plan.missingByteRange || null,
    reason: plan.reason,
    foreignEraPage: plan.foreignEraPage || null,
    issuedBy: signer,
    issuedAt: nowIso(),
  };
}

// Revocation of a new-version signature. Appended, never rewrites history.
export function revokeSignature(store, { revokes, reason = '', revokedBy = 'archivist' }) {
  const target = store.byId(revokes);
  if (!target) throw new Error(`no event ${revokes}`);
  if (target.type !== 'sign') throw new Error(`${revokes} is not a signed photocopy`);
  return store.append({
    type: 'revoke', archiveVersion: ARCHIVE_VERSION,
    id: `R-${String(store.nextSeq()).padStart(6, '0')}`,
    seq: store.nextSeq(),
    revokes,
    volume: target.volume, pageName: target.pageName, edition: target.edition,
    reason, revokedBy, revokedAt: nowIso(),
  });
}

function existingSign(store, plan) {
  const b = plan.bookmark;
  return store.events.find((e) => e.type === 'sign' &&
    e.volume === b.volume && e.pageTab === plan.page.tab &&
    e.moment === b.moment && e.edition === plan.edition) || null;
}
function existingSupplement(store, b) {
  return store.events.find((e) => e.type === 'supplement' &&
    e.volume === b.volume && e.pageName === b.pageName && e.moment === b.moment) || null;
}

function digestOfPhotocopy(plan) {
  const payload = JSON.stringify({
    page: plan.page.id, tab: plan.page.tab, moment: plan.bookmark.moment,
    edition: plan.edition, strokes: plan.restore.provenance,
    pointHash: plan.restore.pointHash,
  });
  return `${(crc32(enc.encode(payload)) >>> 0).toString(16)}`;
}

function hold(bookmark, kind, extra) {
  return { outcome: 'hold', holdKind: kind, bookmark: normalizeBookmark(bookmark), ...extra };
}
function supplement(bookmark, page, extra) {
  return { outcome: 'supplement', kind: 'pending-supplement',
    bookmark: normalizeBookmark(bookmark), page: page ? pageInfo(page) : null, ...extra };
}

function normalizeBookmark(b) {
  return { volume: b.volume, pageName: b.pageName, pageTab: b.pageTab, moment: b.moment,
    era: b.era ?? null, edition: b.edition ?? '', editionSource: b.editionSource ?? null };
}

function unique(arr) { const s = new Set(); for (const x of arr) if (x != null) s.add(x); return [...s]; }
function nowIso() { return new Date().toISOString(); }
