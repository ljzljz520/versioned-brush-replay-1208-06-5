// Workspace-local tape assembler ("tapeAssembler").
//
// Producers feed version-tagged bytes fragmented on ANY byte, in any order
// across feeds. Each feed is an independent contiguous byte stream; bytes are
// concatenated exactly as received, so a declaration completed across several
// feed() calls is byte-identical to the same declaration un-split.
//
// A feed may begin at any absolute tape offset:
//   * feed()             — the stream starts at the head of a tape (16-byte
//                          tape header is stripped) or after a known header.
//   * startSliceAt(id, version, offset, bytes)
//                        — the first byte sits at absolute offset `offset`.
//                          When a `source` tape is supplied, the bytes that
//                          precede the slice and belong to the segment
//                          containing `offset` are recovered from the source
//                          (headers only are walked; bodies are not copied),
//                          so a slice can start mid-segment and still complete
//                          that segment field-for-field.
//
// Only COMPLETE segments become declarations. A declaration cut short at
// end-of-feed is decoded as far as its fields go and held as preview-only;
// it is never staged and never export-eligible.
//
// Declarations key on (boardId, strokeIndex). A v2 declaration supersedes a
// v1 one, never the reverse — so a new-version pen name arriving before the
// old body it belongs to wins regardless of arrival order.
//
// Memory: at most one in-flight segment per feed is buffered, plus staged
// declarations (fields only, no raster). Transient memory stays under
// canvasBytes + 64 MiB. Snapshot bodies are handed off, never copied twice.
import { decodeFields } from './wire.js';
import { SEG, SEG_HDR_SIZE, EXT_SIZE, HDR_SIZE, isKnownSegmentType } from './format.js';
import { normaliseEra } from './brushes.js';
import { crcMatches } from './tape.js';

const MI = 1024 * 1024;
const TAPE_MAGIC = [0x57, 0x42, 0x54, 0x50];

export class TapeAssembler {
  constructor({ canvasBytes = 0, capBytes = 64 * MI, source = null } = {}) {
    this.canvasBytes = canvasBytes;
    this.capBytes = capBytes;
    this.source = source; // full tape; used only to re-read a cut segment head
    this.feeds = new Map();
    this.staged = new Map();
    this.previews = [];
    this.peak = 0;
    this.stats = { feeds: 0, fragments: 0, complete: 0, previews: 0, dropped: 0, resyncs: 0 };
  }

  feed(feedId, version, bytes) {
    const f = this._feed(feedId, version, { anchored: false });
    this._append(f, bytes);
    this._drive(f);
    this._account();
    return this;
  }

  startSliceAt(feedId, version, offset, bytes) {
    if (offset == null || offset <= 0) return this.feed(feedId, version, bytes);
    const f = this._feed(feedId, version, { anchored: true, offset });
    if (this.source && offset > 0 && offset < this.source.length) {
      this._recoverContainingSegment(f, offset);
    }
    this._append(f, bytes);
    this._drive(f);
    this._account();
    return this;
  }

  endFeed(feedId) {
    const f = this.feeds.get(feedId);
    if (!f) return;
    f.final = true;
    this._drive(f);
    const headLeft = f.headBuf ? f.headBuf : null;
    const tail = join(f.segment.concat(f.chunks), f.segLen + f.len);
    f.headBuf = null;
    if (tail.length) this._preview(f, tail);
    else if (headLeft && headLeft.length) this._preview(f, headLeft);
    f.chunks.length = 0; f.len = 0; f.segment.length = 0; f.segLen = 0;
    this._account();
  }

  _feed(feedId, version, { anchored, offset = 0 }) {
    let f = this.feeds.get(feedId);
    if (f) return f;
    f = {
      id: feedId, version,
      chunks: [], len: 0,          // raw feed bytes
      segment: [], segLen: 0,      // recovered prefix for the in-flight segment
      headerSeen: anchored,        // true once the tape header (if any) is known
      headerDone: anchored,        // true once positioned at a segment boundary
      anchor: offset,              // absolute source offset of chunks[0]'s start
      final: false,
    };
    this.feeds.set(feedId, f);
    this.stats.feeds++;
    return f;
  }

  _append(f, bytes) {
    let u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (!u8.length) return;
    this.stats.fragments++;
    if (f.skipHead) {
      const n = Math.min(f.skipHead, u8.length);
      f.skipHead -= n;
      u8 = u8.subarray(n);
      if (!u8.length) return;
    }

    if (!f.headerSeen) {
      f.headBuf = f.headBuf ? concat(f.headBuf, u8) : u8;
      if (f.headBuf.length < HDR_SIZE) return;      // split header, wait
      if (isTapeMagic(f.headBuf)) {
        const rest = f.headBuf.subarray(HDR_SIZE);
        f.headerSeen = true;
        f.headerDone = true;
        if (rest.length) { f.chunks.push(rest); f.len += rest.length; }
      } else {
        // no header on this feed: treat all bytes as segments
        f.headerSeen = true;
        f.headerDone = true;
        f.chunks.push(f.headBuf); f.len += f.headBuf.length;
      }
      f.headBuf = null;
      return;
    }
    f.chunks.push(u8); f.len += u8.length;
  }

  // Position a slice feed on the segment that contains absolute offset `off`.
  // Walks headers only, then prepends the missed bytes of that segment.
  _recoverContainingSegment(f, off) {
    const src = this.source;
    if (off < HDR_SIZE) {
      // Slice starts inside the tape header: discard the remaining header
      // bytes as they arrive, then begin at the first segment.
      f.skipHead = HDR_SIZE - off;
      f.headerDone = true;
      return;
    }
    if (!src || src.length < HDR_SIZE || !isTapeMagic(src)) {
      f.headerDone = false; // no source header info: scan in-feed
      return;
    }
    let p = HDR_SIZE;
    while (p + SEG_HDR_SIZE <= src.length) {
      const fl = src[p + 1];
      const bl = readU32(src, p + 2);
      const total = SEG_HDR_SIZE + bl + (fl & 0x80 ? EXT_SIZE : 0);
      if (p + total > src.length) { f.headerDone = false; return; }
      if (off >= p && off < p + total) {
        if (off > p) {
          f.segment = [src.subarray(p, off)];
          f.segLen = off - p;
          this.stats.resyncs++;
          f.headerDone = true;
        } else {
          f.headerDone = true; // slice starts exactly on a segment boundary
        }
        return;
      }
      p += total;
    }
    f.headerDone = false;
  }

  _drive(f) {
    while (f.len || f.segLen) {
      if (!f.headerDone) {
        const head = join(f.segment.concat(f.chunks), f.segLen + f.len);
        if (!isHeaderStart(head)) {
          if (f.len) { this._consumeSources(f, 1); continue; }
          break;
        }
        if (head.length < SEG_HDR_SIZE) break;
        f.headerDone = true;
        continue;
      }
      const buf = join(f.segment.concat(f.chunks), f.segLen + f.len);
      if (buf.length < SEG_HDR_SIZE) break;
      const type = buf[0];
      const flags = buf[1];
      const bodyLen = readU32(buf, 2);
      const extLen = flags & 0x80 ? EXT_SIZE : 0;
      const total = SEG_HDR_SIZE + bodyLen + extLen;

      if (isKnownSegmentType(type)) {
        if (total > buf.length) break; // body still arriving; wait
        const crcStored = readU32(buf, 6);
        if (!crcMatches(buf, 0, bodyLen, crcStored)) {
          this.stats.dropped++;
          this._consumeSources(f, 1);
          f.headerDone = false;
          continue;
        }
        const body = buf.subarray(SEG_HDR_SIZE, SEG_HDR_SIZE + bodyLen);
        const dv = decodeFields(body, type, { verify: true, skipPoints: false, absBase: SEG_HDR_SIZE });
        if (dv.error) {
          this._preview(f, body);
          this._consumeSources(f, total);
          continue;
        }
        const ext = extLen ? buf.subarray(SEG_HDR_SIZE + bodyLen, total) : null;
        if (type === SEG.STROKE || type === SEG.LEGACY) {
          this._stage(declFrom(type, dv.fields, f.version, flags, ext, f.anchor, total));
        }
        this._consumeSources(f, total);
        continue;
      }
      // Unknown/vendor frame with a trustworthy length: skip it whole.
      const skip = Math.min(total, buf.length);
      this._consumeSources(f, skip);
      if (total > buf.length) break;
    }
  }

  _consumeSources(f, n) {
    let left = n;
    while (left > 0 && f.segment.length) {
      const h = f.segment[0];
      if (h.length <= left) { left -= h.length; f.segment.shift(); f.segLen -= h.length; }
      else { f.segment[0] = h.subarray(left); f.segLen -= left; left = 0; }
    }
    while (left > 0 && f.chunks.length) {
      const h = f.chunks[0];
      if (h.length <= left) { left -= h.length; f.chunks.shift(); f.len -= h.length; }
      else { f.chunks[0] = h.subarray(left); f.len -= left; left = 0; }
    }
  }

  _stage(decl) {
    const prev = this.staged.get(decl.key);
    if (prev && prev.epochRank >= decl.epochRank) return;
    this.staged.set(decl.key, decl);
    this.stats.complete = this.staged.size;
    if (this._pending() + this.stagedBytes() > this.canvasBytes + this.capBytes) this._shed();
  }

  _shed() { this.previews = this.previews.slice(-4); }

  _preview(f, buf) {
    const dv = decodeFields(buf, SEG.STROKE, { verify: false });
    this.previews.push({
      feedId: f.id, version: f.version,
      fields: dv.fields.map((x) => ({ name: x.name, type: x.type, pointCount: x.pointCount || 0 })),
      truncatedAt: dv.truncatedAt ?? 0, bytes: buf.length,
      caveat: 'declaration cut mid-field: preview only, not export-eligible',
    });
    this.stats.previews++;
  }

  _pending() {
    let n = 0;
    for (const f of this.feeds.values()) n += f.len + f.segLen;
    return n;
  }
  stagedBytes() { let n = 0; for (const d of this.staged.values()) n += d.byteSize; return n; }
  _account() { this.peak = Math.max(this.peak, this._pending() + this.stagedBytes()); }

  declarations() { return [...this.staged.values()]; }

  metrics() {
    return {
      canvasBytes: this.canvasBytes, capBytes: this.capBytes,
      limitBytes: this.canvasBytes + this.capBytes,
      transientBytes: this._pending(), stagedBytes: this.stagedBytes(),
      peakBytes: this.peak, withinBudget: this.peak <= this.canvasBytes + this.capBytes,
    };
  }
}

function isTapeMagic(b) { return b[0] === 0x57 && b[1] === 0x42 && b[2] === 0x54 && b[3] === 0x50; }
function isHeaderStart(buf) {
  if (!buf.length) return false;
  const t = buf[0];
  return isKnownSegmentType(t) || t >= 0xf0;
}
function concat(a, b) { const o = new Uint8Array(a.length + b.length); o.set(a, 0); o.set(b, a.length); return o; }
function join(parts, total) {
  if (!parts.length) return new Uint8Array(0);
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function declFrom(type, fields, version, flags, ext, pos, total) {
  const map = Object.create(null);
  for (const f of fields) if (!f.unknown) map[f.name] = f.value;
  const key = `${map.boardId ?? '?'}#${map.strokeIndex ?? '?'}`;
  const epochText = map.epoch != null ? String(map.epoch) : null;
  return {
    key, strokeIndex: map.strokeIndex ?? (ext ? ext[0] | (ext[1] << 8) : null), boardId: map.boardId ?? null,
    epoch: epochText ? normaliseEra(epochText) : null, epochDeclared: epochText, epochRank: version,
    brush: map.brushName ?? map.brushIndex ?? null, brushName: map.brushName ?? null, brushIndex: map.brushIndex ?? null,
    points: map.points ?? null, pointCount: (fields.find((f) => f.name === 'points') || {}).pointCount || 0,
    version, flags, type,
    ext: ext ? { strokeIndex: ext[0] | (ext[1] << 8), caps: (ext[4] | (ext[5] << 8)) } : null,
    fields: fields.map((f) => ({ name: f.name, type: f.type, value: f.value, pointCount: f.pointCount || 0 })),
    pos, byteSize: total, complete: true,
  };
}
function readU32(buf, p) { return (buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24)) >>> 0; }
