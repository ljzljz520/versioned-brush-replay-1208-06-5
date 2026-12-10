// Volume index + restore-to-moment, the reading side of the archive feature.
//
// A "volume" is one recording tape. Its pages are the tape's board
// declarations, in board order; `pageTab` is the board's ordinal within the
// volume, `pageName` is its board id. Restoring to a "moment" means: render
// the state of one page after the old-version call stream has been played up
// to byte `moment` — every stroke whose bytes lie fully before that point is
// laid; a stroke straddling the point has not finished being laid and is not
// part of the state at that moment.
//
// Fidelity rules enforced here (the archive engine turns these into decisions):
//   * Epoch is pinned per stroke from evidence (declaration > body > board
//     era), never from a brush *name*: the two eras reuse every brush name.
//   * A stroke whose bytes run past the received end of the volume is
//     `truncated` (断尾): its evidence is incomplete and it may not be printed
//     or signed as if whole.
//   * A stroke of another epoch is `excludedOtherEpoch`, never substituted.
//     Same page name, same brush name, different edition => different record.
//   * Strokes are returned in tape order, so each carries its exact source
//     byte range for later re-verification.
import { iterateTape } from './tape.js';
import { SEG, FLAG, CAPS_KNOWN } from './format.js';
import { normaliseEra, EPOCHS } from './brushes.js';
import { crc32 } from './crc32.js';

// Walk a volume's bytes once, headers and fields only. Point bodies are not
// copied; only their absolute byte range is remembered. This is the index all
// flips reuse, so a page flip never re-reads the tape.
export function indexVolume(bytes, { verifyCrc = false } = {}) {
  const boards = [];
  const boardById = new Map();
  const strokesByBoard = new Map();
  const snapshotsByBoard = new Map();
  const declarations = new Map();
  let header = null;

  const it = iterateTape(bytes, { preview: true, verifyCrc });
  let step;
  let truncatedTail = null;
  while (true) {
    step = it.next();
    if (step.done) break;
    const seg = step.value;
    if (seg.partial) {
      // A segment cut by the slice boundary (断尾). Remember what board it
      // was aimed at so a bookmark can say *which* page's bytes are missing.
      const f = seg.fields ? fieldsOf(seg) : {};
      truncatedTail = {
        at: seg.pos,
        available: bytes.length,
        type: seg.type,
        boardId: f.boardId ?? null,
        strokeIndex: f.strokeIndex ?? null,
        partial: seg.partial,
        declaredBytes: seg.bodyLen,
        availableBytes: seg.byteLength,
      };
      continue;
    }
    if (seg.unknownType || seg.vendor) continue;
    if (seg.type === SEG.BOARD) {
      const b = boardOf(seg);
      if (!b) continue;
      const page = { tab: boards.length, ...b, pos: seg.pos };
      boards.push(page);
      if (!boardById.has(b.id)) boardById.set(b.id, page);
    } else if (seg.type === SEG.STROKE || seg.type === SEG.LEGACY) {
      const entry = strokeEntryOf(seg);
      if (!entry) continue;
      if (seg.type === SEG.STROKE && (seg.flags & FLAG.DECL)) {
        const prev = declarations.get(entry.key);
        // A later declaration for the same key supersedes an earlier one.
        if (!prev || prev.pos < entry.pos) declarations.set(entry.key, entry);
        continue;
      }
      if (!strokesByBoard.has(entry.boardId)) strokesByBoard.set(entry.boardId, []);
      strokesByBoard.get(entry.boardId).push(entry);
    } else if (seg.type === SEG.SNAPSHOT) {
      const f = fieldsOf(seg);
      if (f.boardId) {
        if (!snapshotsByBoard.has(f.boardId)) snapshotsByBoard.set(f.boardId, []);
        snapshotsByBoard.get(f.boardId).push({
          pos: seg.pos, end: seg.pos + seg.byteLength,
          epoch: normaliseEra(f.epoch), epochDeclared: f.epoch ?? null,
          rasterBytes: (f.raster && f.raster.length) || 0,
        });
      }
    }
  }
  const drained = step.value || null;
  if (drained) header = drained.header || null;
  const stoppedAt = truncatedTail ? truncatedTail.at : (drained && drained.stoppedAt != null ? drained.stoppedAt : bytes.length);

  return {
    bytes,
    receivedEnd: bytes.length,
    header,
    boards,
    boardById,
    strokesByBoard,
    snapshotsByBoard,
    declarations,
    truncatedTail,
    stats: { boards: boards.length, strokes: totalStrokes(strokesByBoard), segments: drained && drained.stats ? drained.stats.segments : 0 },
  };
}

function totalStrokes(m) { let n = 0; for (const a of m.values()) n += a.length; return n; }

function fieldsOf(seg) {
  const map = Object.create(null);
  for (const f of seg.fields) if (!f.unknown) map[f.name] = f.value;
  return map;
}

function boardOf(seg) {
  const f = fieldsOf(seg);
  if (!f.boardId) return null;
  return {
    id: f.boardId,
    eraDeclared: f.era ?? null,
    era: normaliseEra(f.era) || 'unknown',
    width: f.width ?? null,
    height: f.height ?? null,
  };
}

function strokeEntryOf(seg) {
  const f = fieldsOf(seg);
  const boardId = f.boardId ?? null;
  const index = f.strokeIndex ?? (seg.ext ? seg.ext.strokeIndex : null);
  if (boardId == null || index == null) return null;
  const pointField = seg.fields.find((x) => x.name === 'points' && !x.unknown);
  return {
    key: `${boardId}#${index}`,
    boardId, index,
    pos: seg.pos,
    end: seg.pos + seg.byteLength,
    bodyLen: seg.bodyLen,
    type: seg.type,
    isDecl: seg.type === SEG.STROKE && (seg.flags & FLAG.DECL),
    isLegacy: seg.type === SEG.LEGACY,
    flags: seg.flags,
    extCaps: seg.ext ? seg.ext.caps : 0,
    epochDeclared: f.epoch ?? null,
    brushName: f.brushName ?? null,
    brushIndex: f.brushIndex ?? null,
    color: f.color ?? null,
    widthPx: f.widthPx ?? null,
    opacity: f.opacity ?? null,
    seed: f.seed ?? null,
    tool: f.tool ?? null,
    pointCount: pointField ? pointField.pointCount : 0,
    pointAbs: pointField && pointField.absOffset != null ? pointField.absOffset : null,
    pointLen: pointField && pointField.length != null ? pointField.length : 0,
  };
}

// Resolve one stroke against its declaration + board era, moment-scoped.
function resolveStroke(entry, page, { moment, receivedEnd, declaration }) {
  const board = page || null;
  let decl = declaration || null;
  let declIncomplete = false;
  if (decl) {
    if (decl.end > receivedEnd) { declIncomplete = true; decl = null; } // half-received version marker
    else if (decl.end > moment) { decl = null; }                       // not yet declared at this moment
  }

  let epoch = null, epochSource = null, brush = null, brushSource = null, unresolved = null;

  if (decl) {
    epoch = decl.epochDeclared ? normaliseEra(decl.epochDeclared) : null;
    epochSource = 'declaration';
    brush = decl.brushName ?? null;
    brushSource = brush ? 'declaration' : null;
  } else if (entry.isLegacy) {
    epoch = board && board.era !== 'unknown' ? board.era : null;
    epochSource = epoch ? 'board-era' : null;
  } else if (entry.epochDeclared) {
    epoch = normaliseEra(entry.epochDeclared);
    epochSource = 'body';
  }

  if (declIncomplete) unresolved = 'version-marker';
  else if (!epoch) unresolved = 'epoch';
  else if (entry.extCaps & ~CAPS_KNOWN) unresolved = 'unsupported-capability';
  else {
    if (!brush) {
      if (entry.isLegacy && !decl) {
        const palette = EPOCHS[epoch];
        if (palette && entry.brushIndex != null) { brush = palette.indexToName[entry.brushIndex] || null; brushSource = 'palette-index'; }
      } else if (!entry.isLegacy) {
        brush = entry.brushName ?? null; brushSource = brush ? 'body' : null;
      }
    }
    if (!brush) unresolved = 'brush';
    else if (!(EPOCHS[epoch] && EPOCHS[epoch].brushes[brush])) unresolved = 'unsupported-brush';
  }
  return { epoch, epochSource, brush, brushSource, unresolved };
}

// Restore a page to a moment. Every stroke laid on this page's board that is
// wholly before the moment is included, regardless of era: a page may have
// been written in both eras (a mid-volume upgrade). `era` (optional) narrows
// the frame to one era; the other-era strokes are reported, never dropped
// silently and never substituted for a missing same-name page.
export function restoreToMoment(index, { pageTab, pageName = null, moment, era = null }) {
  const page = findPage(index, pageTab, pageName);
  if (!page) return { ok: false, reason: 'page-missing', pageTab, pageName };

  const strokes = index.strokesByBoard.get(page.id) || [];
  const receivedEnd = index.receivedEnd;
  const bytes = index.bytes;
  const included = [];
  const inFlight = [];
  const truncated = [];
  const excludedOtherEpoch = [];
  const unresolved = [];
  const beyondReceived = [];

  for (const entry of strokes) {
    if (entry.pos >= moment) continue;                 // not yet called at this moment
    if (entry.pos >= receivedEnd) { beyondReceived.push(entryView(bytes, entry, null, {})); continue; }

    const fullyLaid = entry.end <= moment;               // stroke finished being laid at the moment
    const receivedWhole = entry.end <= receivedEnd;      // source has the whole stroke
    const declaration = index.declarations.get(entry.key) || null;

    if (!receivedWhole) {
      const t = describeStroke(bytes, entry, page, { moment, receivedEnd, declaration });
      truncated.push(t);
      if (!fullyLaid) inFlight.push({ ...t, reason: 'in-flight-at-moment' });
      continue;
    }
    if (!fullyLaid) {
      inFlight.push({ ...describeStroke(bytes, entry, page, { moment, receivedEnd, declaration }), reason: 'in-flight-at-moment' });
      continue;
    }

    const r = resolveStroke(entry, page, { moment, receivedEnd, declaration });
    const view = entryView(bytes, entry, r, { receivedEnd });
    if (r.unresolved) { unresolved.push(view); continue; }
    if (era && r.epoch !== era) { excludedOtherEpoch.push(view); continue; }
    included.push(view);
  }

  const first = included.length ? Math.min(...included.map((s) => s.pos)) : null;
  const last = included.length ? Math.max(...included.map((s) => s.end)) : null;

  return {
    ok: true,
    page: { tab: page.tab, id: page.id, era: page.era, eraDeclared: page.eraDeclared, width: page.width, height: page.height },
    pageTab, moment, era,
    receivedEnd,
    included,
    inFlight,
    truncated,
    excludedOtherEpoch,
    unresolved,
    beyondReceived,
    evidence: {
      strokeCount: included.length,
      firstPos: first,
      lastEnd: last,
      byteSpan: first != null ? last - first : 0,
      complete: truncated.length === 0 && unresolved.length === 0 && moment <= receivedEnd,
      missingTail: moment > receivedEnd,
    },
    provenance: included.map((s) => ({ key: s.key, pos: s.pos, end: s.end, epoch: s.epoch, brush: s.brush, pointHash: s.pointHash })),
    pointHash: hashOf(included),
  };
}

function findPage(index, pageTab, pageName) {
  let page = null;
  if (Number.isInteger(pageTab) && pageTab >= 0 && pageTab < index.boards.length) page = index.boards[pageTab];
  if (pageName != null) {
    const byName = index.boardById.get(pageName) || null;
    if (page && page.id !== pageName) return null;     // tab and name disagree
    page = byName;
  }
  return page;
}

function describeStroke(bytes, entry, page, { moment, receivedEnd, declaration }) {
  const r = resolveStroke(entry, page, { moment, receivedEnd, declaration });
  const available = Math.max(0, Math.min(entry.end, receivedEnd) - entry.pos);
  return entryView(bytes, entry, r, {
    receivedEnd,
    cutReason: entry.end > receivedEnd ? 'source-tail-cut' : 'in-flight-at-moment',
    availableBytes: available,
    declaredBytes: entry.end - entry.pos,
  });
}

function entryView(bytes, entry, r, extra) {
  const res = r || {};
  return {
    key: entry.key,
    boardId: entry.boardId,
    index: entry.index,
    pos: entry.pos,
    end: entry.end,
    type: entry.type,
    isLegacy: entry.isLegacy,
    epoch: res.epoch ?? null,
    epochSource: res.epochSource ?? null,
    brush: res.brush ?? null,
    brushSource: res.brushSource ?? null,
    unresolved: res.unresolved ?? null,
    epochDeclared: entry.epochDeclared,
    brushName: entry.brushName,
    brushIndex: entry.brushIndex,
    color: entry.color,
    widthPx: entry.widthPx,
    opacity: entry.opacity,
    seed: entry.seed,
    tool: entry.tool,
    pointCount: entry.pointCount,
    pointAbs: entry.pointAbs,
    pointLen: entry.pointLen,
    pointHash: pointHashOf(bytes, entry, extra.receivedEnd),
    ...extra,
  };
}

function pointHashOf(bytes, entry, receivedEnd = Infinity) {
  if (!bytes || entry.pointAbs == null) return null;
  const end = Math.min(entry.pointAbs + entry.pointLen, receivedEnd ?? Infinity, bytes.length);
  if (end <= entry.pointAbs) return null;
  // Hash the available point-byte prefix *and* the byte count, so a truncated
  // stroke can never collide with the whole one it was cut from.
  const slice = bytes.subarray(entry.pointAbs, end);
  const h = crc32(slice);
  return `${(h >>> 0).toString(16)}:${entry.pointLen}:${end - entry.pointAbs}`;
}

function hashOf(included) {
  const parts = [];
  for (const s of included) parts.push(`${s.key}@${s.pos}+${s.end - s.pos}#${s.pointHash}`);
  return crc32(new TextEncoder().encode(parts.join(';')));
}

export function pageOf(index, pageTab) { return index.boards[pageTab] || null; }

export function volumeSummary(index) {
  return {
    boards: index.boards.map((b) => ({ tab: b.tab, id: b.id, era: b.era })),
    strokes: index.stats.strokes,
    receivedEnd: index.receivedEnd,
    truncatedTail: index.truncatedTail,
    headerVersion: index.header ? index.header.formatVersion : null,
  };
}
