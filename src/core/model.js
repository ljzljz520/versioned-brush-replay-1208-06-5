// Tape -> semantic model. Turns segments into boards, strokes and snapshots,
// keeping exactly enough provenance for epoch-correct export and for the
// reconciliation report to say *why* anything is pending or unsupported.
//
// Stroke resolution rules
//   * LEGACY stroke, no v2 declaration: pure v1 dialect. Epoch comes from the
//     board era, brush from the v1 palette index. Renders dashed.
//   * STROKE stroke, full fields: pure v2. Epoch must be explicit; a missing
//     epoch is 'pending-version' and NO brush is resolved (never inherit).
//     Renders glow.
//   * Mid-tape upgrade: a DECLARATION segment (STROKE-typed, FLAG.DECL) carries
//     only the new-version epoch+brush, keyed by strokeIndex. The old stroke's
//     LEGACY body arrives (in byte order) after the declaration and completes
//     it. The declaration wins for version/brush; the legacy fields supply
//     geometry. The effective version is the one in force when the stroke was
//     laid down, i.e. the declaration's epoch (v2 => glow).
//   * Unknown/vendor types: 'deferred' when merely unrecognised but field-
//     framed; 'unsupported' when vendor-typed or carrying capability bits with
//     no v2 meaning.
//
// Nothing in the byte-order-dependent pass decides anything that a later slice
// could contradict: declarations and bodies are keyed and merged at finalise.
import { SEG, CAP, CAPS_KNOWN, FLAG } from './format.js';
import { normaliseEra, renderFor, EPOCHS } from './brushes.js';
import { iterateTape } from './tape.js';

const REQUIRED_V2 = ['strokeIndex', 'boardId', 'points'];

export function buildModel(buf, options = {}) {
  const { preview = false, verifyCrc = true } = options;
  const model = emptyModel();
  const declarations = new Map(); // key -> decl
  const rawStrokes = [];
  const it = iterateTape(buf, { preview, verifyCrc });
  let drained;
  while (true) {
    const step = it.next();
    if (step.done) { drained = step.value; break; }
    const seg = step.value;
    model.stats.segments++;
    if (seg.partial) { handlePartial(model, seg, declarations); continue; }
    if (seg.unknownType || seg.vendor) { classifyUnknown(model, seg); continue; }
    switch (seg.type) {
      case SEG.BOARD: absorbBoard(model, seg); break;
      case SEG.SNAPSHOT: absorbSnapshot(model, seg); break;
      case SEG.STROKE:
        if (seg.flags & FLAG.DECL) absorbDeclaration(model, seg, declarations);
        else rawStrokes.push(seg);
        break;
      case SEG.LEGACY: rawStrokes.push(seg); break;
      default: break;
    }
  }
  if (drained) {
    model.header = drained.header;
    model.stats.crcFailures = drained.stats?.crcFailures || 0;
  }
  for (const seg of rawStrokes) resolveStroke(model, seg, declarations);
  model.orphanDeclarations = [...declarations.values()].filter((d) => !d.consumed && d.complete);
  return model;
}

function emptyModel() {
  return {
    header: null,
    boards: new Map(),
    strokes: [],
    declarations: [],
    snapshots: [],
    deferred: [],
    unsupported: [],
    pending: [],
    previews: [],
    issues: [],
    orphanDeclarations: [],
    stats: { segments: 0, strokes: 0, snapshots: 0, deferred: 0, unsupported: 0, pending: 0, crcFailures: 0 },
  };
}

function fieldsOf(seg) {
  const map = Object.create(null);
  for (const f of seg.fields) if (!f.unknown) map[f.name] = f.value;
  return map;
}

// --- boards / snapshots -----------------------------------------------------
function absorbBoard(model, seg) {
  const f = fieldsOf(seg);
  if (!f.boardId) return;
  model.boards.set(f.boardId, {
    id: f.boardId,
    eraDeclared: f.era ?? null,
    era: normaliseEra(f.era) || 'unknown',
    width: f.width ?? null,
    height: f.height ?? null,
    strokeCount: 0,
    snapshotCount: 0,
  });
}

function absorbSnapshot(model, seg) {
  const f = fieldsOf(seg);
  if (seg.truncatedFields != null) {
    model.previews.push({ kind: 'snapshot-preview', pos: seg.pos, fields: seg.fields.length, truncatedFields: seg.truncatedFields });
    return;
  }
  const epoch = normaliseEra(f.epoch);
  const snap = {
    boardId: f.boardId ?? null, epoch, epochDeclared: f.epoch ?? null,
    meta: f.meta ? parseMeta(f.meta) : null, raster: f.raster || null,
    pos: seg.pos, strokeIndex: seg.ext ? seg.ext.strokeIndex : null,
  };
  model.snapshots.push(snap);
  model.stats.snapshots++;
  const b = model.boards.get(snap.boardId);
  if (b) b.snapshotCount++;
}

function parseMeta(s) {
  const meta = {};
  for (const part of s.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) { if (part) meta[part] = true; continue; }
    meta[part.slice(0, i)] = part.slice(i + 1);
  }
  return meta;
}

// --- declarations (mid-tape upgrade) ---------------------------------------
function absorbDeclaration(model, seg, declarations) {
  const f = fieldsOf(seg);
  const key = strokeKey(f.boardId, f.strokeIndex ?? (seg.ext ? seg.ext.strokeIndex : undefined));
  const decl = {
    key,
    strokeIndex: f.strokeIndex ?? (seg.ext ? seg.ext.strokeIndex : undefined),
    boardId: f.boardId,
    epoch: f.epoch ? normaliseEra(f.epoch) : null,
    epochDeclared: f.epoch ?? null,
    brush: f.brushName ?? null,
    pos: seg.pos,
    complete: seg.truncatedFields == null,
    consumed: false,
  };
  if (!decl.complete) {
    model.previews.push({ kind: 'declaration-preview', strokeIndex: decl.strokeIndex, boardId: decl.boardId, pos: seg.pos,
      truncatedFields: seg.truncatedFields, caveat: 'brush name declaration not fully received — preview only' });
    return;
  }
  declarations.set(key, decl);
  model.declarations.push(decl);
}

// --- strokes ---------------------------------------------------------------
function resolveStroke(model, seg, declarations) {
  const f = fieldsOf(seg);
  const isLegacy = seg.type === SEG.LEGACY;
  const ext = seg.ext || null;
  const key = strokeKey(f.boardId, f.strokeIndex);

  const pointField = seg.fields.find((x) => x.name === 'points');
  const stroke = {
    index: f.strokeIndex ?? null,
    boardId: f.boardId ?? null,
    points: f.points ?? null,
    _pointCount: pointField ? pointField.pointCount : 0,
    _pointField: pointField || null,    color: f.color ?? [40, 40, 48, 255],
    widthPx: f.widthPx ?? 1,
    opacity: f.opacity ?? 255,
    seed: f.seed ?? null,
    tool: f.tool ?? null,
    segmentType: seg.type,
    pos: seg.pos,
    dialect: isLegacy ? 'v1' : 'v2',
    extCaps: ext ? ext.caps : 0,
    epoch: null,
    epochSource: null,
    brush: null,
    brushSource: null,
    render: null,
    status: 'ok',
  };

  if (seg.truncatedFields != null) {
    stroke.status = 'preview';
    stroke.detail = 'declaration cut mid-field: preview only, not export-eligible';
    model.previews.push({ kind: 'stroke-preview', strokeIndex: stroke.index, boardId: stroke.boardId, pos: seg.pos,
      truncatedFields: seg.truncatedFields, caveat: 'declaration not fully received — preview only' });
    model.pending.push(stroke);
    model.stats.pending++;
    return;
  }

  const decl = declarations.get(key);
  if (seg.ext && (seg.ext.caps & ~CAPS_KNOWN)) {
    // An upgraded stroke declaring capability bits v2 cannot interpret is
    // genuinely unsupported — it cannot be watched or exported faithfully.
    stroke.status = 'unsupported-fields';
    stroke.epoch = f.epoch ? normaliseEra(f.epoch) : null;
    stroke.detail = `extension capability bits 0x${(seg.ext.caps & ~CAPS_KNOWN).toString(16)} have no v2 meaning`;
    model.unsupported.push({ kind: 'unknown-capability', strokeIndex: stroke.index, boardId: stroke.boardId,
      pos: seg.pos, caps: seg.ext.caps, reason: stroke.detail });
    model.stats.unsupported++;
    return;
  }

  if (decl) {
    // Mid-tape upgrade merge: declaration governs version + brush.
    decl.consumed = true;
    stroke.epoch = decl.epoch;
    stroke.epochSource = 'declaration';
    stroke.declaredBrush = decl.brush;
    if (isLegacy) stroke.status = 'upgraded';
  } else if (isLegacy) {
    const board = model.boards.get(stroke.boardId);
    stroke.epoch = board && board.era !== 'unknown' ? board.era : null;
    stroke.epochSource = stroke.epoch ? 'board-era' : null;
  } else if (f.epoch) {
    stroke.epoch = normaliseEra(f.epoch);
    stroke.epochSource = 'declare';
  } else {
    stroke.epoch = null;
  }

  // Required geometry. Declarations cannot supply points.
  const missing = REQUIRED_V2.filter((k) => k === 'points' ? stroke._pointCount === 0 : stroke[k] === null);
  if (missing.length) {
    stroke.status = 'pending-fields';
    stroke.missingFields = missing;
    model.pending.push(stroke);
    model.stats.pending++;
    return;
  }

  if (!stroke.epoch) {
    stroke.status = 'pending-version';
    stroke.missingFields = ['epoch'];
    // Deliberately no brush: never guess old vs new.
    model.pending.push(stroke);
    model.stats.pending++;
    return;
  }

  // Brush resolution, strictly within the stroke's epoch.
  let name = stroke.declaredBrush || null;
  let source = stroke.declaredBrush ? 'declaration' : null;
  if (!name && !isLegacy) { name = f.brushName ?? null; source = name ? 'body' : null; }
  if (!name && isLegacy && !decl) {
    const palette = EPOCHS[stroke.epoch];
    const idx = f.brushIndex ?? null;
    if (palette && idx != null) { name = palette.indexToName[idx] || null; source = 'palette-index'; }
  }
  if (!name) {
    stroke.status = 'pending-brush';
    stroke.missingFields = ['brush'];
    model.pending.push(stroke);
    model.stats.pending++;
    return;
  }
  const paletteOk = !!(EPOCHS[stroke.epoch] && EPOCHS[stroke.epoch].brushes[name]);
  if (!paletteOk) {
    stroke.status = 'unsupported-brush';
    stroke.brush = name;
    stroke.error = `brush "${name}" is not defined for epoch ${stroke.epoch}`;
    model.unsupported.push({ kind: 'unknown-brush', strokeIndex: stroke.index, boardId: stroke.boardId, pos: seg.pos, brush: name, epoch: stroke.epoch, reason: stroke.error });
    model.stats.unsupported++;
    model.strokes.push(stroke);
    return;
  }
  stroke.brush = name;
  stroke.brushSource = source;
  stroke.render = renderFor(stroke.epoch, name);
  if (stroke.status === 'ok' || stroke.status === 'upgraded') {
    model.strokes.push(stroke);
    model.stats.strokes++;
    const b = model.boards.get(stroke.boardId);
    if (b) b.strokeCount++;
  }
}

function strokeKey(boardId, strokeIndex) {
  return `${boardId ?? '?'}#${strokeIndex ?? '?'}`;
}

// --- unknowns --------------------------------------------------------------
function classifyUnknown(model, seg) {
  const isVendor = seg.vendor || (seg.type != null && seg.type >= 0xf0);
  if (isVendor) {
    model.unsupported.push({ kind: 'vendor-type', type: seg.type, pos: seg.pos,
      reason: `vendor segment type 0x${(seg.type ?? 0).toString(16)} has no v2 interpretation` });
    model.stats.unsupported++;
    return;
  }
  const caps = seg.ext ? seg.ext.caps : 0;
  const unknownCaps = caps & ~CAPS_KNOWN;
  if (unknownCaps) {
    model.unsupported.push({ kind: 'unknown-capability', type: seg.type, pos: seg.pos, caps,
      reason: `extension capability bits 0x${unknownCaps.toString(16)} have no v2 meaning` });
    model.stats.unsupported++;
    return;
  }
  model.deferred.push({ kind: 'unknown-type', type: seg.type, pos: seg.pos, approxBytes: seg.bodyLen, caps,
    reason: 'unrecognised but field-framed segment: may resolve in a newer reader' });
  model.stats.deferred++;
}

function handlePartial(model, seg, declarations) {
  model.previews.push({
    kind: seg.partial === 'header' ? 'partial-header' : 'partial-segment',
    pos: seg.pos, type: seg.type, fields: seg.fields.length,
    truncatedFields: seg.truncatedFields, byteLength: seg.byteLength,
    caveat: 'slice boundary cut this declaration: preview only, not export-eligible',
  });
}

export function exportableStrokes(model) {
  return model.strokes.filter((s) => s.status === 'ok' || s.status === 'upgraded');
}

// Geometry is materialised on demand from the field's absolute byte offset,
// so indexing a 60 MiB deck never allocates a point array per stroke.
import { readPointsAt } from './wire.js';

export function strokePoints(buf, stroke) {
  if (stroke._points) return stroke._points;
  if (!stroke._pointField) return null;
  const pts = readPointsAt(buf, stroke._pointField.absOffset, stroke._pointField.length);
  stroke._points = pts;
  return pts;
}
