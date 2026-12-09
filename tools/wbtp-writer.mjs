// WBTP tape writer used by the generator. Imports the same field codec the
// decoder uses so encoded and decoded field layouts cannot drift.
import { SEG, FLAG, TAG, HDR_SIZE, SEG_HDR_SIZE, EXT_SIZE, MAGIC_BYTES } from '../src/core/format.js';
import { fieldBytes, ascii, u16le, u32le, encodePoints, encodeColor } from '../src/core/wire.js';
import { crc32Update } from '../src/core/crc32.js';

export class TapeWriter {
  constructor(formatVersion) {
    this.formatVersion = formatVersion;
    this.segs = [];
    this.hdr = null;
  }

  header(boardCount, flags = 0) {
    const h = new Uint8Array(HDR_SIZE);
    h[0] = MAGIC_BYTES[0]; h[1] = MAGIC_BYTES[1]; h[2] = MAGIC_BYTES[2]; h[3] = MAGIC_BYTES[3];
    h[4] = this.formatVersion & 0xff; h[5] = (this.formatVersion >> 8) & 0xff;
    h[6] = flags & 0xff; h[7] = (flags >> 8) & 0xff;
    h[8] = boardCount & 0xff; h[9] = (boardCount >> 8) & 0xff;
    h[10] = (boardCount >> 16) & 0xff; h[11] = (boardCount >> 24) & 0xff;
    this.hdr = h;
    return this;
  }

  // fields: array of [tag, Uint8Array]
  addSegment(type, flags, fields, ext = null) {
    const bodyParts = fields.map(([tag, payload]) => fieldBytes(tag, payload));
    let bodyLen = 0;
    for (const p of bodyParts) bodyLen += p.length;
    const body = new Uint8Array(bodyLen);
    let o = 0;
    for (const p of bodyParts) { body.set(p, o); o += p.length; }

    const headLen = SEG_HDR_SIZE;
    const extLen = ext ? EXT_SIZE : 0;
    const seg = new Uint8Array(headLen + bodyLen + extLen);
    seg[0] = type; seg[1] = flags;
    const dl = bodyLen; seg[2] = dl & 0xff; seg[3] = (dl >>> 8) & 0xff; seg[4] = (dl >>> 16) & 0xff; seg[5] = (dl >>> 24) & 0xff;
    // crc over bytes [0..6) + body
    let c = -1;
    c = crc32Update(c, seg.subarray(0, 6));
    c = crc32Update(c, body);
    const crc = (c ^ -1) >>> 0;
    seg[6] = crc & 0xff; seg[7] = (crc >>> 8) & 0xff; seg[8] = (crc >>> 16) & 0xff; seg[9] = (crc >>> 24) & 0xff;
    seg.set(body, headLen);
    if (ext) {
      const eo = headLen + bodyLen;
      seg[eo] = ext.strokeIndex & 0xff; seg[eo + 1] = (ext.strokeIndex >>> 8) & 0xff;
      seg[eo + 2] = 0; seg[eo + 3] = 0;
      seg[eo + 4] = ext.caps & 0xff; seg[eo + 5] = (ext.caps >>> 8) & 0xff;
      seg[eo + 6] = 0; seg[eo + 7] = 0;
    }
    this.segs.push(seg);
    return this;
  }

  board(id, eraText, w, h) {
    return this.addSegment(SEG.BOARD, 0, [
      [TAG.BOARD_ID, ascii(id)],
      [TAG.BOARD_ERA, ascii(eraText)],
      [TAG.BOARD_W, u16le(w)],
      [TAG.BOARD_H, u16le(h)],
    ]);
  }

  // v2 stroke with explicit epoch + named brush.
  strokeV2(s, { noEpoch = false, noBrush = false, extra = [] } = {}) {
    const fields = [
      [TAG.STROKE_INDEX, u16le(s.index)],
      [TAG.STROKE_BOARD, ascii(s.boardId)],
    ];
    if (!noEpoch) fields.push([TAG.STROKE_EPOCH, ascii(s.epochText)]);
    if (!noBrush) fields.push([TAG.STROKE_BRUSH, ascii(s.brush)]);
    fields.push([TAG.STROKE_POINTS, encodePoints(s.points)]);
    fields.push([TAG.STROKE_COLOR, encodeColor(s.color)]);
    fields.push([TAG.STROKE_WIDTH, u16le(Math.round(s.widthPx * 10))]);
    fields.push([TAG.STROKE_OPACITY, new Uint8Array([s.opacity ?? 255])]);
    if (s.seed != null) fields.push([TAG.STROKE_SEED, u32le(s.seed)]);
    fields.push([TAG.STROKE_TOOL, ascii(s.tool ?? 'pen')]);
    for (const e of extra) fields.push(e);
    return this.addSegment(SEG.STROKE, 0, fields);
  }

  // v1 legacy stroke: palette brush index.
  strokeV1(s) {
    const fields = [
      [TAG.STROKE_INDEX, u16le(s.index)],
      [TAG.STROKE_BOARD, ascii(s.boardId)],
      [TAG.STROKE_EPOCH, ascii(s.epochText)],
      [TAG.STROKE_BRUSH, u16le(s.brushIndex)],
      [TAG.STROKE_POINTS, encodePoints(s.points)],
      [TAG.STROKE_COLOR, encodeColor(s.color)],
      [TAG.STROKE_WIDTH, u16le(Math.round(s.widthPx * 10))],
      [TAG.STROKE_OPACITY, new Uint8Array([s.opacity ?? 255])],
      [TAG.STROKE_TOOL, ascii(s.tool ?? 'driver')],
    ];
    return this.addSegment(SEG.LEGACY, 0, fields);
  }

  // Mid-tape upgrade declaration: STROKE-typed, DECL flag, epoch+brush only.
  declaration(s) {
    return this.addSegment(SEG.STROKE, FLAG.DECL, [
      [TAG.STROKE_INDEX, u16le(s.index)],
      [TAG.STROKE_BOARD, ascii(s.boardId)],
      [TAG.STROKE_EPOCH, ascii(s.epochText)],
      [TAG.STROKE_BRUSH, ascii(s.brush)],
    ]);
  }

  // Legacy body already present, upgraded by extension carrying v2 epoch/brush.
  legacyUpgraded(s) {
    const fields = [
      [TAG.STROKE_INDEX, u16le(s.index)],
      [TAG.STROKE_BOARD, ascii(s.boardId)],
      [TAG.STROKE_EPOCH, ascii(s.epochText)],
      [TAG.STROKE_BRUSH, u16le(s.brushIndex)],
      [TAG.STROKE_POINTS, encodePoints(s.points)],
      [TAG.STROKE_COLOR, encodeColor(s.color)],
      [TAG.STROKE_WIDTH, u16le(Math.round(s.widthPx * 10))],
      [TAG.STROKE_OPACITY, new Uint8Array([s.opacity ?? 255])],
    ];
    return this.addSegment(SEG.LEGACY, 0x80, fields, { strokeIndex: s.index, caps: s.caps });
  }

  snapshot(s) {
    return this.addSegment(SEG.SNAPSHOT, 0, [
      [TAG.SNAP_BOARD, ascii(s.boardId)],
      [TAG.SNAP_EPOCH, ascii(s.epochText)],
      [TAG.SNAP_META, ascii(s.meta)],
      [TAG.SNAP_RASTER, s.raster],
    ]);
  }

  vendor(type, payload) {
    return this.addSegment(type, 0, [[0x01, payload]]);
  }

  bytes() {
    const parts = [this.hdr];
    for (const s of this.segs) parts.push(s);
    let n = 0;
    for (const p of parts) n += p.length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
}
