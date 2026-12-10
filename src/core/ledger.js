// Ledger driver: decode a bookmark ledger into resolved bookmarks, carrying
// the edition (版次) notes that arrive as separate marker records.
//
// Three input states for the same (volume, page):
//
//   1. Bookmark carries its edition inline (field 6 non-empty)  -> signed if
//      the volume evidence is whole.
//   2. Bookmark edition is empty; a *complete* marker record supplies it    ->
//      the edition is resolved from the marker (provenance 'marker').
//   3. Bookmark edition is empty and no complete marker exists yet. If only a
//      half-received marker is on the wire, the call is held and later
//      re-signed (补签) when the marker's terminator arrives.
//
// A marker arriving *before* the bookmark is fine; a marker arriving *after*
// is picked up on the re-run. The driver is pure over a decoded snapshot, so a
// caller may re-drive it against a longer ledger.
import { BookmarkStream } from './bookmarks.js';

export function driveLedger(bytes, { volume = null } = {}) {
  const stream = new BookmarkStream();
  stream.feed(bytes);
  const snap = stream.end();

  const markers = new Map();  // `${volume}\x1e${page}` -> marker record
  const halfMarkers = [];
  for (const rec of snap.records) {
    if (rec.kind === 'marker') {
      markers.set(markerKey(rec.volume, rec.pageName), rec);
    }
  }
  for (const p of snap.pending) {
    if (p.kind === 'marker' && p.pageName != null) halfMarkers.push(p);
  }

  const bookmarks = [];
  for (const rec of snap.records) {
    if (rec.kind !== 'bookmark') continue;
    if (volume != null && rec.volume !== volume) continue;
    let edition = rec.edition || '';
    let editionSource = edition ? 'bookmark' : null;
    let editionHeld = false;
    let holdingMarker = null;

    if (!edition) {
      const marker = markers.get(markerKey(rec.volume, rec.pageName));
      if (marker) { edition = marker.edition; editionSource = 'marker'; }
      else {
        const half = halfMarkers.find((h) => h.pageName === rec.pageName &&
          (h.volume == null || h.volume === rec.volume));
        if (half) { editionHeld = true; holdingMarker = { startByte: half.startByte, endByte: half.endByte, raw: half.raw }; }
      }
    }

    bookmarks.push({
      volume: rec.volume,
      pageName: rec.pageName,
      pageTab: rec.pageTab,
      moment: rec.moment,
      edition,
      editionSource,
      editionPending: editionHeld,
      holdingMarker,
      record: { startByte: rec.startByte, endByte: rec.endByte },
    });
  }

  return {
    bookmarks,
    markers: [...markers.values()].map((m) => ({ volume: m.volume, pageName: m.pageName,
      edition: m.edition, startByte: m.startByte, endByte: m.endByte })),
    halfMarkers: halfMarkers.map((h) => ({ kind: h.kind, pageName: h.pageName,
      startByte: h.startByte, endByte: h.endByte })),
    invalid: snap.invalid,
    pending: snap.pending,
  };
}

function markerKey(volume, pageName) { return `${volume}\x1e${pageName}`; }
