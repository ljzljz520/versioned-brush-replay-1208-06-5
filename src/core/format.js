// WBTP v1/v2 — WhiteBoard Tape Protocol.
//
// A tape is a byte stream:
//   header   16 bytes  magic "WBTP", u16 formatVersion, u16 flags,
//                      u32 boardCount, 4 reserved bytes
//   segments back-to-back. Each segment:
//      type u8, flags u8, bodyLen u32, crc32 u32, body[bodyLen]
//      extension[8] (u32 strokeIndex, u32 caps) — present iff flags & 0x80
//
// Segments carry tag/value *fields*. Tags are stable across format versions;
// v2 added interpretation of previously-ignored tags (see EXT_* flags) and
// per-stroke capability bits. Untagged tails are always skippable: that is
// what lets a slice start or end on *any* byte and still leave every complete
// declaration recoverable.
//
// Segment types:
//   0x01 BOARD     board description
//   0x02 STROKE    a stroke event
//   0x03 SNAPSHOT  finalised raster crop
//   0x04 LEGACY    a stroke event in the v1 dialect (palette-indexed brush)
//   0x84 LEGACY+ext (v2 brush name / epoch / seed carried in the extension)
//   0xF0..0xFF vendor types — skipped with CRC verification, always unknown
//
// Stroke/bod types: type|0x80 means "has extension".

export const MAGIC_BYTES = [0x57, 0x42, 0x54, 0x50]; // "WBTP"
export const MAGIC = 0x50544257; // MAGIC_BYTES as little-endian u32
export const HDR_SIZE = 16;
export const SEG_HDR_SIZE = 10;
export const EXT_SIZE = 8;

export const SEG = {
  BOARD: 0x01,
  STROKE: 0x02,
  SNAPSHOT: 0x03,
  LEGACY: 0x04,
  VENDOR_MIN: 0xf0,
};

// Previously-ignored capability bits an extension may set (v2 meaning).
export const CAP = {
  EPOCH: 1 << 6,
  BRUSH: 1 << 5,
  SEED: 1 << 7,
  BUMP: 1 << 4, // vendor/dev-only; no interpretable meaning -> KNOWN_IGNORED
};

export const TAG = {
  // BOARD
  BOARD_ID: 0x01,
  BOARD_ERA: 0x02,
  BOARD_W: 0x03,
  BOARD_H: 0x04,
  // STROKE / LEGACY
  STROKE_INDEX: 0x01,
  STROKE_BOARD: 0x02,
  STROKE_EPOCH: 0x03,
  STROKE_BRUSH: 0x04, // v2: name. v1 legacy: reused as brush index (u16)
  STROKE_POINTS: 0x05,
  STROKE_COLOR: 0x06,
  STROKE_WIDTH: 0x07,
  STROKE_OPACITY: 0x08,
  STROKE_SEED: 0x09,
  STROKE_TOOL: 0x0a,
  // SNAPSHOT
  SNAP_BOARD: 0x01,
  SNAP_EPOCH: 0x03,
  SNAP_META: 0x04,
  SNAP_RASTER: 0x05,
};

export const FLAG = {
  HAS_EXT: 0x80,
  EXT_BRUSH: 0x20, // ext declares brush name
  EXT_EPOCH: 0x40, // ext declares epoch
  EXT_SEED: 0x80, // ext declares seed
  DEV_BUMP: 0x10, // dev-only capability, no v2 semantics
  DECL: 0x01, // stroke segment is a mid-tape upgrade declaration
  KNOWN_FLAGS: 0xf1,
};

export const CAPS_KNOWN = CAP.EPOCH | CAP.BRUSH | CAP.SEED;

export class DecodeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function isVendorType(t) {
  return t >= SEG.VENDOR_MIN;
}

export function isKnownSegmentType(t) {
  return t === SEG.BOARD || t === SEG.STROKE || t === SEG.SNAPSHOT || t === SEG.LEGACY;
}

export function tagName(type, tag) {
  switch (type & 0x7f) {
    case SEG.BOARD:
      return { 1: 'boardId', 2: 'era', 3: 'width', 4: 'height' }[tag] || `board.t0x${tag.toString(16)}`;
    case SEG.STROKE:
      return (
        { 1: 'strokeIndex', 2: 'boardId', 3: 'epoch', 4: 'brushName', 5: 'points', 6: 'color',
          7: 'widthPx', 8: 'opacity', 9: 'seed', 10: 'tool' }[tag] || `stroke.t0x${tag.toString(16)}`
      );
    case SEG.LEGACY:
      return (
        { 1: 'strokeIndex', 2: 'boardId', 3: 'epoch', 4: 'brushIndex', 5: 'points', 6: 'color',
          7: 'widthPx', 8: 'opacity', 9: 'seed', 10: 'driver' }[tag] || `legacy.t0x${tag.toString(16)}`
      );
    case SEG.SNAPSHOT:
      return { 1: 'boardId', 3: 'epoch', 4: 'meta', 5: 'raster' }[tag] || `snapshot.t0x${tag.toString(16)}`;
    default:
      return `t0x${tag.toString(16)}`;
  }
}
