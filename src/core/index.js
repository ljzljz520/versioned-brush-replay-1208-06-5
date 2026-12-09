// Segment index: O(number of segments) walk using the length prefix in each
// header, so it never touches a body byte. Produces the boundary list that
// lets workers verify disjoint slices of the tape in parallel.
import { HDR_SIZE, SEG_HDR_SIZE, EXT_SIZE, MAGIC } from './format.js';

export function indexSegments(buf) {
  let p = 0;
  let header = null;
  if (buf.length >= HDR_SIZE && readMagic(buf, 0)) {
    header = {
      formatVersion: buf[4] | (buf[5] << 8),
      flags: buf[6] | (buf[7] << 8),
      boardCount: (buf[8] | (buf[9] << 8) | (buf[10] << 16) | (buf[11] << 24)) >>> 0,
      pos: 0,
    };
    p = HDR_SIZE;
  }
  const segs = [];
  while (p + SEG_HDR_SIZE <= buf.length) {
    const type = buf[p];
    const flags = buf[p + 1];
    const bodyLen = readU32(buf, p + 2);
    const extLen = flags & 0x80 ? EXT_SIZE : 0;
    const total = SEG_HDR_SIZE + bodyLen + extLen;
    if (p + total > buf.length) break; // slice cut: stop cleanly
    segs.push({ pos: p, type, flags, bodyLen, extLen, crcStored: readU32(buf, p + 6), total });
    p += total;
  }
  return { header, segs, stoppedAt: p };
}

export function readU32(buf, p) {
  return (buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24)) >>> 0;
}
function readMagic(buf, p) {
  return (buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24)) >>> 0 === MAGIC;
}
