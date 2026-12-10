// Exports. Two independent serialisations of the same model, deliberately
// different so they can be cross-checked against each other:
//
//   perStrokeTranscript  V1 "old player" format: one line per stroke laid
//                        down, in tape order, epoch pinned per line, bytes of
//                        geometry included. Legacy dashed strokes appear with
//                        render:"dashed"; modern ones render:"glow". An
//                        upgraded stroke carries epoch from the declaration.
//   fullReplay           V2 "new player" format: header + full ordered frames
//                        with resolved brush/epoch per stroke and a checksum
//                        chain. Point geometry is materialised lazily.
//
// Both must agree exactly on stroke count, order and epoch/brush pairing.
// Pending and unsupported entries are excluded from BOTH and reported.
import crypto from 'node:crypto';
import { strokePoints } from '../core/model.js';
import { exportableStrokes } from '../core/model.js';

export function perStrokeTranscript(model, buf) {
  const lines = [];
  const strokes = exportableStrokes(model).sort((a, b) => a.index - b.index);
  let byteCursor = 0;
  for (const s of strokes) {
    const pts = strokePoints(buf, s) || [];
    const line = {
      at: byteCursor,
      idx: s.index,
      board: s.boardId,
      epoch: s.epoch,
      version: s.epoch === 'league' ? 1 : 2,
      brush: s.brush,
      brushSource: s.brushSource,
      render: s.render.render,
      geometry: pts.map((p) => [p[0], p[1], Math.round((p[2] ?? 0.5) * 1000)]),
      color: s.color,
      widthPx: s.widthPx,
      opacity: s.opacity,
      seed: s.seed ?? null,
      solid: s.solid ?? false,
    };
    byteCursor += JSON.stringify(line).length;
    lines.push(line);
  }
  return {
    format: 'wbtp/transcript-v1',
    generator: 'old-player',
    tapeBytes: buf.length,
    strokes: lines.length,
    pending: model.pending.length,
    unsupported: model.unsupported.length,
    deferred: model.deferred.length,
    lines,
  };
}

export function fullReplay(model, buf) {
  const frames = [];
  const strokes = exportableStrokes(model).sort((a, b) => a.index - b.index);
  let chain = crypto.createHash('sha256').update('WBTP-REPLAY').digest('hex');
  for (const s of strokes) {
    const pts = strokePoints(buf, s) || [];
    const frame = {
      idx: s.index,
      board: s.boardId,
      epoch: s.epoch,
      formatVersion: s.epoch === 'league' ? 1 : 2,
      brush: s.brush,
      render: s.render.render,
      points: pts.length,
      pointHash: hashPoints(pts),
      style: s.render,
      seed: s.seed ?? null,
      pos: s.pos,
      status: s.status,
    };
    chain = crypto.createHash('sha256').update(chain).update(JSON.stringify({ ...frame, style: undefined })).digest('hex');
    frames.push(frame);
  }
  return {
    format: 'wbtp/replay-v2',
    generator: 'new-player',
    tapeBytes: buf.length,
    frameCount: frames.length,
    chain,
    snapshots: model.snapshots.map((s) => ({ board: s.boardId, epoch: s.epoch, pos: s.pos, strokeIndex: s.strokeIndex, rasterBytes: s.raster ? s.raster.length : 0 })),
    pending: model.pending.map((s) => ({ idx: s.index, board: s.boardId, status: s.status, missing: s.missingFields || null })),
    unsupported: model.unsupported,
    deferred: model.deferred,
    frames: frames,
  };
}

function hashPoints(pts) {
  let h = 2166136261;
  for (let i = 0; i < pts.length; i++) {
    const [x, y, p] = pts[i];
    h = Math.imul(h ^ x, 16777619); h = Math.imul(h ^ y, 16777619); h = Math.imul(h ^ Math.round((p ?? 0.5) * 1000), 16777619);
  }
  return (h >>> 0).toString(16);
}

// Reconcile the two exports. Distinguishes:
//   * deferred-unknown : present in neither, but explicitly deferred (not lost)
//   * unsupported      : genuinely unsupported fields, must be reported, never dropped silently
//   * mismatch         : a stroke one export has and the other does not -> hard error
export function reconcile(transcript, replay, model) {
  const key = (x) => `${x.board ?? '?'}#${x.idx ?? '?'}`;
  const t = new Map(transcript.lines.map((l) => [key(l), l]));
  const r = new Map(replay.frames.map((f) => [key(f), f]));
  const mismatches = [];
  const missingInReplay = [];
  const missingInTranscript = [];
  for (const [k, line] of t) {
    if (!r.has(k)) { missingInReplay.push(k); continue; }
    const f = r.get(k);
    if (line.epoch !== f.epoch || line.brush !== f.brush || line.render !== f.render ||
        line.geometry.length !== f.points) {
      mismatches.push({ stroke: k, transcript: { epoch: line.epoch, brush: line.brush, render: line.render }, replay: { epoch: f.epoch, brush: f.brush, render: f.render } });
    }
  }
  for (const k of r.keys()) if (!t.has(k)) missingInTranscript.push(k);

  // Legacy-era strokes must be dashed and modern-era strokes glow: the collision
  // rule, checked on BOTH exports.
  const renderViolations = [];
  for (const line of transcript.lines) {
    if (line.epoch === 'league' && line.render !== 'dashed') renderViolations.push({ idx: line.idx, from: 'transcript', got: line.render });
    if (line.epoch === 'firm' && line.render !== 'glow') renderViolations.push({ idx: line.idx, from: 'transcript', got: line.render });
  }
  for (const f of replay.frames) {
    if (f.epoch === 'league' && f.render !== 'dashed') renderViolations.push({ idx: f.idx, from: 'replay', got: f.render });
    if (f.epoch === 'firm' && f.render !== 'glow') renderViolations.push({ idx: f.idx, from: 'replay', got: f.render });
  }

  return {
    ok: mismatches.length === 0 && missingInReplay.length === 0 && missingInTranscript.length === 0 && renderViolations.length === 0,
    transcriptStrokes: transcript.strokes,
    replayFrames: replay.frameCount,
    mismatches, missingInReplay, missingInTranscript, renderViolations,
    deferred: model.deferred.length,
    unsupported: model.unsupported.length,
    pending: model.pending.length,
  };
}
