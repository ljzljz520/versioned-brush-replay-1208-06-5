// Archive store: append-only persistence for signed archive events.
//
// Every signed photocopy is written as one immutable JSONL line. A signature
// is never edited or deleted by the feature; revoking a *new-version* signature
// appends a NEW event (a revocation record) that points at the superseded id.
// The archived photocopy keeps its own bytes and hash, so it stands even after
// an upstream signature is revoked: the store only ever grows and the
// photocopy a reader resolves to is chosen by its own signed event, not by the
// later revocation.
import fs from 'node:fs';
import path from 'node:path';

export class ArchiveStore {
  constructor(file) {
    this.file = file;
    this.events = [];
    this._seq = 0;
    this._load();
  }

  _load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    const text = fs.readFileSync(this.file, 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { this.events.push(JSON.parse(line)); } catch { /* ignore torn tail */ }
    }
    this._seq = this.events.reduce((m, e) => Math.max(m, e.seq || 0), 0);
  }

  nextSeq() { return ++this._seq; }

  append(event) {
    if (!this.file) { this.events.push(event); return event; }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify(event) + '\n');
    this.events.push(event);
    return event;
  }

  // Signed photocopies only (not revocations/supplements), still standing.
  signedPhotocopies({ volume = null, pageName = null } = {}) {
    const list = this.events.filter((e) => e.type === 'sign');
    return list.filter((e) =>
      (volume == null || e.volume === volume) &&
      (pageName == null || e.pageName === pageName));
  }

  byId(id) { return this.events.find((e) => e.id === id) || null; }

  // Is the archived photocopy `id` still standing? A revocation of a *later*
  // new-version signature does not touch an older signed photocopy unless the
  // revocation names this exact id. Revocations name the superseded id.
  standing(id) {
    const target = this.byId(id);
    if (!target) return false;
    const revoked = this.events.some((e) => e.type === 'revoke' && e.revokes === id);
    return !revoked;
  }
}

// The baseline whose photocopy an archivist trusts for a page/edition: the
// oldest signed event that has not been directly revoked.
export function resolveArchivedPhotocopy(store, { volume, pageName, edition = null }) {
  const candidates = store.signedPhotocopies({ volume, pageName })
    .filter((e) => edition == null || e.edition === edition)
    .slice()
    .sort((a, b) => a.seq - b.seq);
  for (const c of candidates) {
    if (store.standing(c.id)) return c;
  }
  return null;
}
