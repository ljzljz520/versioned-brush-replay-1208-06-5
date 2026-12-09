// Whiteboard brush epochs and the pen-name collision rule.
//
// Both eras name their pens "ink", "chalk", "marker", "pixel". The *name*
// repeats; the rendering does not. Resolution is by the epoch recorded on the
// stroke, never by name lookup across eras.
//
// legacy ("league") rendering: palette-indexed brush, dashed stroke.
// modern ("firm")  rendering: named brush, glow stroke.

export const EPOCHS = {
  league: {
    render: 'dashed',
    version: 1,
    brushes: {
      ink:    { index: 1, dash: [7, 5], alpha: 1, kind: 'line' },
      chalk:  { index: 2, dash: [2, 4], alpha: 0.85, kind: 'double' },
      marker: { index: 3, dash: [14, 3], alpha: 1, kind: 'line' },
      pixel:  { index: 4, dash: [3, 3], alpha: 1, kind: 'square' },
    },
    indexToName: { 1: 'ink', 2: 'chalk', 3: 'marker', 4: 'pixel' },
  },
  firm: {
    render: 'glow',
    version: 2,
    brushes: {
      ink:    { glow: { blur: 9, color: '#f2c14e' }, alpha: 1, kind: 'line' },
      chalk:  { glow: { blur: 15, color: '#7ef0c0' }, alpha: 0.9, kind: 'grains' },
      marker: { glow: { blur: 6, color: '#ff8ad8' }, alpha: 1, kind: 'line' },
      pixel:  { glow: { blur: 12, color: '#9fd0ff' }, alpha: 1, kind: 'square' },
    },
  },
};

export const ERA_ALIASES = {
  '1900-1999': 'league',
  '2000-2099': 'firm',
  legacy: 'league',
  modern: 'firm',
  league: 'league',
  firm: 'firm',
};

export function normaliseEra(era) {
  if (!era) return null;
  const lower = String(era).toLowerCase();
  if (EPOCHS[lower]) return lower;
  const byLabel = ERA_ALIASES[lower];
  if (byLabel) return byLabel;
  if (/18\d\d|19\d\d/.test(lower)) return 'league';
  if (/20\d\d|21\d\d/.test(lower)) return 'firm';
  return null;
}

export function brushFor(epoch, name) {
  const ep = EPOCHS[epoch];
  if (!ep || !name) return null;
  return ep.brushes[name] || null;
}

// The collision rule in one place: same name, different epoch => different
// rendering. Callers that need to *show* the distinction use this.
export function renderFor(epoch, name) {
  const ep = EPOCHS[epoch];
  const b = ep && ep.brushes[name];
  if (!b) return { render: 'plain', epoch, name };
  if (ep.render === 'dashed') {
    return { render: 'dashed', epoch, name, dash: b.dash, alpha: b.alpha, kind: b.kind };
  }
  return { render: 'glow', epoch, name, glow: b.glow, alpha: b.alpha, kind: b.kind };
}
