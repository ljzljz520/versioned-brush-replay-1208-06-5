// WBAB v1 — the archivist's bookmark ledger.
//
// Ledger bytes:  "WBAB1" NEWLINE, then records.
//
//   Bookmark   B|<volume>|<page>|<pageTab>|<moment>|<edition>  \x1e [NEWLINE]
//   Marker     M|<volume>|<page>|<edition>                    \x1e [NEWLINE]
//
// Framing rules — these are what make arbitrary-byte slicing lossless:
//
//   * RS (0x1e) is the *record and edition terminator*. A record becomes
//     decodable the instant its RS byte arrives; bytes after it belong to the
//     next record. The NEWLINE between records is cosmetic and may be absent.
//   * A record without its RS is half-received: it is reported to `pending`
//     and can never produce an archive event. That is exactly the "版次说明
//    还没传齐" case.
//   * `page` and `edition` fields escape `\` `|` NEWLINE and RS so that a page
//     name containing those bytes can never fabricate a frame boundary:
//         \ -> \\      | -> \|      \n -> \n      \x1e -> \e
//     Escapes are only *interpreted* after a complete record, so a cut
//     inside `\e` (between backslash and `e`) cannot leak a raw RS.
//
// A marker (M) supplies the edition (版次) for a (volume, page) pair. Because
// it is a separate record it may arrive after the bookmark that needs it; a
// bookmark with an empty edition is held until the marker's RS has arrived.
//
// The stream is append-only and keyed on absolute byte ranges, so the same
// record keeps its identity across feeds and may later be promoted from
// pending to signed (补签).

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');

export const RS = 0x1e;
export const US = 0x1f;
// The edition/record terminator is *two* bytes on purpose: a cut between them
// leaves the record half-received (pending) rather than silently complete,
// and exhaustive cut tests exercise both interior byte positions.
export const TERM_0 = RS;
export const TERM_1 = US;
export const NL = 0x0a;
export const LEDGER_MAGIC = 'WBAB1';

export function escapeField(text) {
  let out = '';
  for (const ch of String(text)) {
    if (ch === '\\') out += '\\\\';
    else if (ch === '|') out += '\\|';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\x1e') out += '\\e';
    else if (ch === '\x1f') out += '\\f';
    else out += ch;
  }
  return out;
}

export function unescapeField(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '\\') { out += ch; continue; }
    const n = text[i + 1];
    if (n === undefined) { out += ch; continue; } // trailing backslash: keep it
    i++;
    if (n === '\\') out += '\\';
    else if (n === '|') out += '|';
    else if (n === 'n') out += '\n';
    else if (n === 'e') out += '\x1e';
    else if (n === 'f') out += '\x1f';
    else out += n;
  }
  return out;
}

// Split on unescaped separators; escape sequences are kept verbatim so that a
// separator that is itself escaped never splits. unescapeField consumes them.
function splitEscaped(s) {
  const parts = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') { cur += ch; if (i + 1 < s.length) cur += s[++i]; continue; }
    if (ch === '|') { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

function parseIntStrict(s) {
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

// Parse a complete record body (terminator already stripped).
export function parseRecord(body) {
  if (body.endsWith('\x1f')) body = body.slice(0, -1);
  const parts = splitEscaped(body);
  const kind = parts[0];
  if (kind === 'B') {
    if (parts.length !== 6) return { ok: false, reason: 'bad-field-count', fields: parts.length };
    const pageTab = parseIntStrict(parts[3]);
    const moment = parseIntStrict(parts[4]);
    if (pageTab === null) return { ok: false, reason: 'bad-page-tab' };
    if (moment === null) return { ok: false, reason: 'bad-moment' };
    return {
      ok: true, kind: 'bookmark',
      volume: unescapeField(parts[1]),
      pageName: unescapeField(parts[2]),
      pageTab, moment,
      editionRaw: parts[5],
      edition: unescapeField(parts[5]),
    };
  }
  if (kind === 'M') {
    if (parts.length !== 4) return { ok: false, reason: 'bad-field-count', fields: parts.length };
    return {
      ok: true, kind: 'marker',
      volume: unescapeField(parts[1]),
      pageName: unescapeField(parts[2]),
      editionRaw: parts[3],
      edition: unescapeField(parts[3]),
    };
  }
  return { ok: false, reason: 'unknown-record-kind' };
}

export function encodeBookmarkRecord({ volume, pageName, pageTab, moment, edition = '' }) {
  return `B|${escapeField(volume)}|${escapeField(pageName)}|${pageTab}|${moment}|${escapeField(edition)}`;
}
export function encodeMarkerRecord({ volume, pageName, edition }) {
  return `M|${escapeField(volume)}|${escapeField(pageName)}|${escapeField(edition)}`;
}
export function encodeLedger(records, { newlines = true } = {}) {
  let s = LEDGER_MAGIC + (newlines ? '\n' : '\x1e');
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const body = r.kind === 'marker' ? encodeMarkerRecord(r) : encodeBookmarkRecord(r);
    s += body + '\x1e\x1f' + (newlines ? '\n' : '');
  }
  return enc.encode(s);
}

// Best-effort decode of a half-received record so callers can report which
// page/edition it was aiming at. Never yields a complete record.
function describePartial(raw) {
  const parts = splitEscaped(raw);
  const kind = parts[0] === 'M' ? 'marker' : parts[0] === 'B' ? 'bookmark' : null;
  const out = {
    kind,
    volume: parts[1] !== undefined ? unescapeField(parts[1]) : null,
    pageName: parts[2] !== undefined ? unescapeField(parts[2]) : null,
    edition: parts.length >= 4 && kind === 'marker' ? unescapeField(parts[3])
      : parts.length >= 6 && kind === 'bookmark' ? unescapeField(parts[5]) : null,
  };
  if (kind === 'bookmark') {
    const tab = parts[3] !== undefined ? parseIntStrict(parts[3]) : null;
    const moment = parts[4] !== undefined ? parseIntStrict(parts[4]) : null;
    out.pageTab = tab;
    out.moment = moment;
  }
  return out;
}

export class BookmarkStream {
  constructor({ onRecord = null, onPending = null } = {}) {
    this.onRecord = onRecord;
    this.onPending = onPending;
    this.buf = new Uint8Array(256);
    this.len = 0;
    this.absBase = 0;        // absolute offset of buf[0]
    this.cursor = 0;         // parse cursor within buf (header already consumed)
    this.headerDone = false;
    this.headerBytes = 0;    // absolute bytes consumed by the header
    this.records = [];
    this.pending = [];
    this.invalid = [];
    this.closed = false;
  }

  feed(bytes) {
    if (this.closed) throw new Error('bookmark stream already ended');
    if (!bytes || !bytes.length) return this;
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this._reserve(u8.length);
    this.buf.set(u8, this.len);
    this.len += u8.length;
    this._drain();
    return this;
  }

  _reserve(n) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < this.len + n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
  }

  _drain() {
    if (!this.headerDone && !this._consumeHeader()) return;
    while (true) {
      // Skip inter-record newlines.
      while (this.cursor < this.len && this.buf[this.cursor] === NL) this.cursor++;
      let term = -1;
      for (let i = this.cursor; i + 1 < this.len; i++) {
        if (this.buf[i] === TERM_0 && this.buf[i + 1] === TERM_1) { term = i; break; }
      }
      if (term < 0) break; // remaining bytes are a half-received record
      const raw = dec.decode(this.buf.subarray(this.cursor, term));
      const startByte = this.absBase + this.cursor;
      const endByte = this.absBase + term + 2;
      this._handleRecord(raw, startByte, endByte);
      this.cursor = term + 2;
    }
    this._compact();
  }

  _consumeHeader() {
    // Look for the magic line. Header is "WBAB1" optionally followed by one
    // NEWLINE; a NEWLINE after a complete magic is consumed with it.
    const magic = LEDGER_MAGIC;
    if (this.len >= magic.length) {
      let ok = true;
      for (let i = 0; i < magic.length; i++) if (this.buf[i] !== magic.charCodeAt(i)) { ok = false; break; }
      if (!ok) { // headerless ledger: treat all bytes as records
        this.headerDone = true; this.cursor = 0; return true;
      }
      if (this.len === magic.length) {
        // Could still receive a newline; but records begin at RS, so safe to
        // treat a bare magic as complete header.
        this.headerDone = true; this.cursor = magic.length; return true;
      }
      this.headerDone = true;
      this.cursor = magic.length;
      if (this.buf[this.cursor] === NL) this.cursor++;
      return true;
    }
    // Incomplete prefix: if it diverges from the magic it is headerless.
    for (let i = 0; i < this.len; i++) {
      if (this.buf[i] !== magic.charCodeAt(i)) { this.headerDone = true; this.cursor = 0; return true; }
    }
    return false; // still a valid prefix of the magic; wait for more bytes
  }

  _handleRecord(raw, startByte, endByte) {
    const parsed = parseRecord(raw);
    if (!parsed.ok) {
      this.invalid.push({ at: startByte, end: endByte, reason: parsed.reason, raw: truncate(raw, 160) });
      return;
    }
    const rec = { ...parsed, startByte, endByte, complete: true, terminated: true };
    this.records.push(rec);
    if (this.onRecord) this.onRecord(rec);
  }

  _compact() {
    if (this.cursor <= 0) return;
    const rest = this.buf.subarray(this.cursor, this.len);
    this.buf.set(rest, 0);
    this.absBase += this.cursor;
    this.len -= this.cursor;
    this.cursor = 0;
  }

  end() {
    if (this.closed) return this.snapshot();
    this.closed = true;
    // Any bytes after the last parsed record are half-received.
    let rest = this.buf.subarray(this.cursor, this.len);
    // Ignore trailing newlines only.
    let i = 0;
    while (i < rest.length && rest[i] === NL) i++;
    rest = rest.subarray(i);
    if (rest.length) {
      const text = dec.decode(rest);
      const p = {
        ...describePartial(text),
        startByte: this.absBase + this.cursor + i,
        endByte: this.absBase + this.len,
        complete: false, halfReceived: true, terminated: false,
        raw: truncate(text, 160),
      };
      this.pending.push(p);
      if (this.onPending) this.onPending(p);
    }
    return this.snapshot();
  }

  snapshot() {
    return { records: this.records.slice(), pending: this.pending.slice(), invalid: this.invalid.slice() };
  }
}

function truncate(s, n) { return s.length > n ? s.slice(0, n) + '…' : s; }

export function decodeLedger(bytes) {
  const s = new BookmarkStream();
  s.feed(bytes);
  return s.end();
}
