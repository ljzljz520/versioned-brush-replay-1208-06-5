// Streaming WBTP reader. Reads strictly in place over a Uint8Array and is
// cheap to build: no joins, no per-segment copies of raster data beyond refs.
//
// Contract this module upholds (these are what the tests pin):
//   * A slice may start at ANY byte. If the entry bytes are not a valid segment
//     header (and not an unmistakable encoded stroke index), the reader scans
//     forward byte-by-byte until it syncs onto a header whose CRC verifies.
//     Scanning is skipped when a valid header is present at the entry offset,
//     which keeps whole-tape reads O(segments).
//   * A segment cut short by the slice boundary is emitted only when
//     options.preview is set; its decodable fields are kept for preview and
//     its crcOk is false. Strict readers stop before it.
//   * Unknown/vendor types are yielded so the caller can report them, but
//     their body is never interpreted.
import {
  MAGIC, MAGIC_BYTES, HDR_SIZE, SEG_HDR_SIZE, EXT_SIZE,
  isKnownSegmentType, isVendorType,
} from './format.js';
import { crc32Update } from './crc32.js';
import { decodeFields } from './wire.js';

export function hasMagic(buf, idx = 0) {
  if (idx + 4 > buf.length) return false;
  return (buf[idx] | (buf[idx + 1] << 8) | (buf[idx + 2] << 16) | (buf[idx + 3] << 24)) >>> 0 === MAGIC;
}

export function readU32At(buf, p) {
  return (buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24)) >>> 0;
}
export function readU16At(buf, p) {
  return buf[p] | (buf[p + 1] << 8);
}

export function readHeader(buf, idx = 0) {
  if (idx >= 0 && idx + HDR_SIZE <= buf.length && hasMagic(buf, idx)) {
    return {
      found: true,
      truncatedAt: null,
      formatVersion: readU16At(buf, idx + 4),
      flags: readU16At(buf, idx + 6),
      boardCount: readU32At(buf, idx + 8),
      offset: idx,
      length: HDR_SIZE,
    };
  }
  if (idx < 0) {
    // Head-of-buffer read: a partial magic prefix is a truncated header,
    // not a headerless body.
    const n = Math.min(buf.length, MAGIC_BYTES.length);
    let prefix = n > 0;
    for (let k = 0; k < n; k++) {
      if (buf[k] !== MAGIC_BYTES[k]) { prefix = false; break; }
    }
    if (prefix) return { found: false, truncatedAt: n, offset: 0, available: buf.length };
  }
  return { found: false, truncatedAt: null, offset: idx, available: buf.length };
}

function looksLikeStrokeIndex(buf, p) {
  if (p + 4 > buf.length) return false;
  const v = readU16At(buf, p);
  const boardLen = buf[p + 2];
  return v < 4096 && boardLen >= 3 && boardLen <= 24;
}

export function crcMatches(buf, pos, bodyLen, crcStored) {
  let c = -1;
  c = crc32Update(c, buf.subarray(pos, pos + 6));
  c = crc32Update(c, buf.subarray(pos + SEG_HDR_SIZE, pos + SEG_HDR_SIZE + bodyLen));
  return (c ^ -1) >>> 0 === crcStored;
}

function isHeaderAt(buf, p, verifyCrc) {
  if (p + SEG_HDR_SIZE > buf.length) return false;
  const type = buf[p];
  if (isKnownSegmentType(type)) {
    const len = readU32At(buf, p + 2);
    if (len > 8 * 1024 * 1024) return false; // sanity cap
    if (p + SEG_HDR_SIZE + len > buf.length) return false;
    return verifyCrc ? crcMatches(buf, p, len, readU32At(buf, p + 6)) : true;
  }
  if (isVendorType(type)) return true; // vendor segments are skipped regardless
  return looksLikeStrokeIndex(buf, p); // non-segment bytes: bare stroke start
}

// Yields segment objects. `idx<0` means read from byte 0.
export function* iterateTape(buf, options = {}) {
  const { idx = -1, verifyCrc = true, preview = false, maxScan = Infinity } = options;
  let admittedPartial = false;

  if (idx >= 0) {
    const header = readHeader(buf, idx);
    if (!header.found) return { header, reason: 'header-not-present', stoppedAt: idx };
    return yield* bodyFrom(buf, idx + HDR_SIZE, options, () => header);
  }

  if (hasMagic(buf, 0) && buf.length >= HDR_SIZE) {
    const header = readHeader(buf, 0);
    return yield* bodyFrom(buf, HDR_SIZE, options, () => header);
  }

  // Headerless slice: re-sync onto the first plausible header.
  const header = { found: false, truncatedAt: null, offset: 0, available: buf.length };
  let p = 0;
  let scan = 0;
  while (p + SEG_HDR_SIZE <= buf.length && !isHeaderAt(buf, p, verifyCrc)) {
    p++; scan++;
    if (scan > maxScan) return { header, reason: 'scan-exhausted', stoppedAt: p };
  }
  if (p + SEG_HDR_SIZE > buf.length) return { header, reason: 'no-sync', stoppedAt: p };
  return yield* bodyFrom(buf, p, options, () => header);
}

function* bodyFrom(buf, startPos, options, getHeader) {
  const { verifyCrc = true, preview = false } = options;
  let pos = startPos;
  let segIndex = 0;
  const stats = { segments: 0, crcFailures: 0, partials: 0, unknownTypes: 0 };
  let admittedPartial = false;

  while (pos < buf.length) {
    if (pos + SEG_HDR_SIZE > buf.length) {
      if (preview && segIndex > 0) {
        // A header cut by the boundary: cannot even name the type.
        admittedPartial = true;
        stats.partials++;
        yield { index: segIndex++, pos, type: null, flags: 0, bodyLen: 0, crcStored: 0,
          crcOk: false, partial: 'header', fields: [], truncatedFields: 0,
          unknownType: false, vendor: false, byteLength: buf.length - pos };
      }
      break;
    }
    const type = buf[pos];
    const flags = buf[pos + 1];
    const bodyLen = readU32At(buf, pos + 2);
    const crcStored = readU32At(buf, pos + 6);
    const bodyStart = pos + SEG_HDR_SIZE;
    const extLen = flags & 0x80 ? EXT_SIZE : 0;
    const total = SEG_HDR_SIZE + bodyLen + extLen;

    if (total > buf.length - pos) {
      // Segment cut short by the slice boundary. Emit for preview only.
      if (preview) {
        const availBody = buf.subarray(bodyStart, buf.length);
        const known = isKnownSegmentType(type);
        const decoded = known ? decodeFields(availBody, type, { verify: false }) : { fields: [] };
        admittedPartial = true;
        stats.partials++;
        yield {
          index: segIndex++, pos, type, flags, bodyLen, crcStored,
          crcOk: false, partial: 'body', fields: decoded.fields,
          truncatedFields: decoded.truncatedAt ?? availBody.length,
          unknownType: !known, vendor: isVendorType(type), byteLength: buf.length - pos,
          ext: null, extRaw: null, body: availBody, bare: false,
        };
      }
      break;
    }

    const body = buf.subarray(bodyStart, bodyStart + bodyLen);
    if (verifyCrc && !crcMatches(buf, pos, bodyLen, crcStored)) {
      if (verifyCrc === 'strict') throw new Error(`bad crc at byte ${pos}`);
      stats.crcFailures++;
      pos++;
      continue;
    }

    let ext = null, extRaw = null;
    if (extLen) {
      extRaw = buf.subarray(bodyStart + bodyLen, bodyStart + bodyLen + EXT_SIZE);
      ext = { strokeIndex: readU16At(extRaw, 0), caps: readU16At(extRaw, 4) };
    }
    const known = isKnownSegmentType(type);
    const decoded = known ? decodeFields(body, type, { verify: true, skipPoints: options.points !== true,
      absBase: bodyStart }) : { fields: [] };
    const seg = {
      index: segIndex++, pos, type, flags, bodyLen, crcStored, crcOk: true, partial: null,
      ext, extRaw, body, fields: decoded.fields, truncatedFields: decoded.error ? decoded.at : null,
      unknownType: !known, vendor: isVendorType(type), bare: false, byteLength: total,
    };
    stats.segments++;
    if (!known) stats.unknownTypes++;
    yield seg;
    pos += total;
  }

  return { header: getHeader(), stats, stoppedAt: pos, admittedPartial };
}
