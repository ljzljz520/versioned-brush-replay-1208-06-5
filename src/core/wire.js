// Field wire codec. Tags and payload encodings are shared by the data
// generator (tools/) and the decoder so the two cannot drift apart.
//
// Field framing: tag u8, len u8, payload[len]. len==255 => u32 len follows.
// Payload encodings per tag are declared in schema() below.
import { TAG, SEG } from './format.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

export function u8(x) { return x & 0xff; }
export function u16le(v) { return new Uint8Array([v & 0xff, (v >> 8) & 0xff]); }
export function u32le(v) {
  return new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
}
export function ascii(s) { return enc.encode(s); }

export function fieldBytes(tag, payload) {
  const n = payload.length;
  if (n < 255) {
    const out = new Uint8Array(2 + n);
    out[0] = tag; out[1] = n; out.set(payload, 2);
    return out;
  }
  const out = new Uint8Array(6 + n);
  out[0] = tag; out[1] = 255;
  out.set(u32le(n), 2); out.set(payload, 6);
  return out;
}

export function encodePoints(points) {
  const out = new Uint8Array(points.length * 6);
  let p = 0;
  for (const pt of points) {
    const x = Math.round(pt[0]), y = Math.round(pt[1]), pr = Math.round((pt[2] ?? 0.5) * 1000);
    out[p] = x & 0xff; out[p + 1] = (x >> 8) & 0xff;
    out[p + 2] = y & 0xff; out[p + 3] = (y >> 8) & 0xff;
    out[p + 4] = pr & 0xff; out[p + 5] = (pr >> 8) & 0xff;
    p += 6;
  }
  return out;
}

export function encodeColor(rgba) {
  return new Uint8Array(rgba);
}

// Decode one field's payload. `dialect` is SEG.STROKE (v2 tags) or SEG.LEGACY
// (v1 dialect) or SEG.BOARD/SNAPSHOT. Returns { tag, value, type, name }.
// Unknown tags get { unknown: true, value: payload } and are always skippable.
export function decodeField(type, tag, payload, dialect, { skipPoints = false } = {}) {
  const t = dialect;
  const name = fieldName(t, tag);
  switch (t) {
    case SEG.BOARD:
      switch (tag) {
        case TAG.BOARD_ID: return { tag, name, type: 'ascii', value: dec.decode(payload) };
        case TAG.BOARD_ERA: return { tag, name, type: 'ascii', value: dec.decode(payload) };
        case TAG.BOARD_W: return { tag, name, type: 'u16', value: readU16(payload) };
        case TAG.BOARD_H: return { tag, name, type: 'u16', value: readU16(payload) };
      }
      break;
    case SEG.STROKE:
      switch (tag) {
        case TAG.STROKE_INDEX: return { tag, name, type: 'u16', value: readU16(payload) };
        case TAG.STROKE_BOARD: return { tag, name, type: 'ascii', value: dec.decode(payload) };
        case TAG.STROKE_EPOCH: return { tag, name, type: 'ascii', value: dec.decode(payload) };
        case TAG.STROKE_BRUSH: return { tag, name, type: 'ascii', value: dec.decode(payload) };
        case TAG.STROKE_POINTS:
          return { tag, name, type: 'points', pointCount: Math.floor(payload.length / 6),
            value: skipPoints ? null : readPoints(payload) };
        case TAG.STROKE_COLOR: return { tag, name, type: 'rgba', value: readColor(payload) };
        case TAG.STROKE_WIDTH: return { tag, name, type: 'width', value: readU16(payload) / 10 };
        case TAG.STROKE_OPACITY: return { tag, name, type: 'u8', value: payload[0] ?? 0 };
        case TAG.STROKE_SEED: return { tag, name, type: 'u32', value: readU32(payload) };
        case TAG.STROKE_TOOL: return { tag, name, type: 'ascii', value: dec.decode(payload) };
      }
      break;
    case SEG.LEGACY:
      switch (tag) {
        case TAG.STROKE_INDEX: return { tag, name, type: 'u16', value: readU16(payload) };
        case TAG.STROKE_BOARD: return { tag, name, type: 'ascii', value: dec.decode(payload) };
        case TAG.STROKE_BRUSH: return { tag, name, type: 'u16', value: readU16(payload) };
        case TAG.STROKE_POINTS:
          return { tag, name, type: 'points', pointCount: Math.floor(payload.length / 6),
            value: skipPoints ? null : readPoints(payload) };
        case TAG.STROKE_COLOR: return { tag, name, type: 'rgba', value: readColor(payload) };
        case TAG.STROKE_WIDTH: return { tag, name, type: 'width', value: readU16(payload) / 10 };
        case TAG.STROKE_OPACITY: return { tag, name, type: 'u8', value: payload[0] ?? 0 };
        case TAG.STROKE_SEED: return { tag, name, type: 'u32', value: readU32(payload) };
        case TAG.STROKE_TOOL: return { tag, name, type: 'ascii', value: dec.decode(payload) };
      }
      break;
    case SEG.SNAPSHOT:
      switch (tag) {
        case TAG.SNAP_BOARD: return { tag, name, type: 'ascii', value: dec.decode(payload) };
        case TAG.SNAP_EPOCH: return { tag, name, type: 'ascii', value: dec.decode(payload) };
        case TAG.SNAP_META: return { tag, name, type: 'ascii', value: dec.decode(payload) };
        case TAG.SNAP_RASTER: return { tag, name, type: 'raster', value: payload.slice() };
      }
      break;
  }
  return { tag, name, type: 'unknown', value: payload.slice(), unknown: true };
}

function fieldName(type, tag) {
  switch (type) {
    case SEG.BOARD: return { 1: 'boardId', 2: 'era', 3: 'width', 4: 'height' }[tag] || `board.t0x${tag.toString(16)}`;
    case SEG.STROKE: return { 1: 'strokeIndex', 2: 'boardId', 3: 'epoch', 4: 'brushName', 5: 'points', 6: 'color', 7: 'widthPx', 8: 'opacity', 9: 'seed', 10: 'tool' }[tag] || `stroke.t0x${tag.toString(16)}`;
    case SEG.LEGACY: return { 1: 'strokeIndex', 2: 'boardId', 3: 'epoch', 4: 'brushIndex', 5: 'points', 6: 'color', 7: 'widthPx', 8: 'opacity', 9: 'seed', 10: 'driver' }[tag] || `legacy.t0x${tag.toString(16)}`;
    case SEG.SNAPSHOT: return { 1: 'boardId', 3: 'epoch', 4: 'meta', 5: 'raster' }[tag] || `snapshot.t0x${tag.toString(16)}`;
    default: return `t0x${tag.toString(16)}`;
  }
}

function readU16(b) { return (b[0] ?? 0) | ((b[1] ?? 0) << 8); }
function readU32(b) { return ((b[0] ?? 0) | ((b[1] ?? 0) << 8) | ((b[2] ?? 0) << 16) | ((b[3] ?? 0) << 24)) >>> 0; }
function readColor(b) { return [b[0] ?? 0, b[1] ?? 0, b[2] ?? 0, b[3] ?? 0]; }
export function readPointsAt(buf, offset, length) {
  return readPoints(buf.subarray(offset, offset + length));
}

// Sample points at `stride`, reading each 6-byte record in place. Skips runs of
// identical consecutive coordinates too. Used by the preview path, where the
// 60 MiB decks pad a stroke by repeating its last point thousands of times.
export function readPointsSampled(buf, offset, length, stride = 1) {
  const end = Math.min(offset + length, buf.length);
  const out = [];
  let lx = -1, ly = -1;
  for (let p = offset, i = 0; p + 6 <= end; p += 6, i++) {
    if (stride > 1 && i % stride !== 0) continue;
    const x = buf[p] | (buf[p + 1] << 8);
    const y = buf[p + 2] | (buf[p + 3] << 8);
    if (x === lx && y === ly) continue; // padded repeat of the last point
    lx = x; ly = y;
    out.push([x, y, (buf[p + 4] | (buf[p + 5] << 8)) / 1000]);
  }
  return out;
}

// Read a stroke's *meaningful* geometry: every point that changes position,
// optionally capped to at most `maxPoints` evenly spread samples. Padding
// (repeated coordinates) is dropped before sampling, so a short genuine
// stroke keeps all its shape while a padded 19 600-point stroke is thinned
// without losing its path.
export function readPointsMeaningful(buf, offset, length, maxPoints = Infinity) {
  const end = Math.min(offset + length, buf.length);
  const total = Math.max(0, Math.floor((end - offset) / 6));
  // Gather distinct-in-position indices first.
  const idx = [];
  let lx = -1, ly = -1;
  for (let p = offset, i = 0; p + 6 <= end; p += 6, i++) {
    const x = buf[p] | (buf[p + 1] << 8);
    const y = buf[p + 2] | (buf[p + 3] << 8);
    if (x === lx && y === ly) continue;
    lx = x; ly = y;
    idx.push(i);
  }
  if (!idx.length) return [];
  const step = maxPoints === Infinity || idx.length <= maxPoints ? 1 : idx.length / maxPoints;
  const out = [];
  for (let k = 0; k < idx.length; k += step) {
    const i = idx[Math.floor(k)];
    const p = offset + i * 6;
    out.push([buf[p] | (buf[p + 1] << 8), buf[p + 2] | (buf[p + 3] << 8), (buf[p + 4] | (buf[p + 5] << 8)) / 1000]);
  }
  // Always keep the final point so the drawn path ends where it should.
  if (idx.length > 1) {
    const last = idx[idx.length - 1];
    const p = offset + last * 6;
    const lp = [buf[p] | (buf[p + 1] << 8), buf[p + 2] | (buf[p + 3] << 8), (buf[p + 4] | (buf[p + 5] << 8)) / 1000];
    const tail = out[out.length - 1];
    if (!tail || tail[0] !== lp[0] || tail[1] !== lp[1]) out.push(lp);
  }
  return out;
}

function readPoints(b) {
  const n = Math.floor(b.length / 6);
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * 6;
    out[i] = [readU16(b.subarray(p, p + 2)), readU16(b.subarray(p + 2, p + 4)), readU16(b.subarray(p + 4, p + 6)) / 1000];
  }
  return out;
}

// Sequential field decode of a body. With verify=false, stops cleanly at any
// truncated field (preview mode) and reports `truncatedAt`.
export function decodeFields(body, dialect, { verify = true, skipPoints = false, absBase = null } = {}) {
  const fields = [];
  let pos = 0;
  while (pos < body.length) {
    if (pos + 2 > body.length) {
      if (verify) return { fields, error: 'truncated-header', at: pos };
      return { fields, truncatedAt: pos };
    }
    const tag = body[pos];
    let len = body[pos + 1];
    let p = pos + 2;
    if (len === 255) {
      if (p + 4 > body.length) {
        if (verify) return { fields, error: 'truncated-length', at: pos };
        return { fields, truncatedAt: pos };
      }
      len = readU32(body.subarray(p, p + 4));
      p += 4;
    }
    if (p + len > body.length) {
      if (verify) return { fields, error: 'truncated-payload', at: pos, tag };
      return { fields, truncatedAt: pos, tag };
    }
    const payload = body.subarray(p, p + len);
    const f = decodeField(dialect, tag, payload, dialect, { skipPoints });
    f.offset = pos;
    if (absBase != null) { f.absOffset = absBase + p; f.length = len; }
    fields.push(f);
    pos = p + len;
  }
  return { fields };
}
