// Photocopy rasteriser for the archive preview.
//
// The preview draws the strokes that restoreToMoment selected, each with the
// rendering in force in *its own* era: a league stroke is dashed, a firm
// stroke glows — even when the brush name is identical. The renderer never
// looks a brush up across eras; it is handed `renderFor(epoch, brush)`.
//
// Two qualities:
//   screen  whole page at reduced scale with point decimation and a small
//           glow radius. This is the "首屏出图": fast enough to stay under
//           the preview SLO while still showing the page as a whole.
//   full    native resolution, no decimation. Used when signing/exporting.
//
// Points are re-read from the tape at each stroke's recorded byte range, so a
// preview is always reconstructed from source bytes, never from stale copies.
import { readPointsAt, readPointsMeaningful } from '../core/wire.js';
import { renderFor } from '../core/brushes.js';
import { encodePNG } from './png.js';

export const QUALITY = {
  // screen thin's each stroke to at most `maxPoints` meaningful positions,
  // dropping the repeated padding points the generator adds. A short stroke
  // keeps all its shape; a 19 600-point padded stroke keeps its path.
  screen: { scale: 0.5, maxPoints: 320, glowRadius: 2, maxSegSteps: 3 },
  full: { scale: 1, maxPoints: Infinity, glowRadius: 0, maxSegSteps: 0 },
};

export function newRaster(w, h, bg = [18, 18, 24]) {
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) { rgb[i * 3] = bg[0]; rgb[i * 3 + 1] = bg[1]; rgb[i * 3 + 2] = bg[2]; }
  return { w, h, rgb };
}

// Render selected strokes from a restored frame. `frame.included` items carry
// pos/pointAbs/pointLen; points are materialised here, transiently.
export function renderPhotocopy(index, frame, { quality = 'screen', background = null } = {}) {
  const q = QUALITY[quality] || QUALITY.screen;
  const pw = index.boards.find((b) => b.id === frame.page.id) || {};
  const width = pw.width || 1024, height = pw.height || 768;
  const w = Math.max(1, Math.round(width * q.scale));
  const h = Math.max(1, Math.round(height * q.scale));
  const screen = quality === 'screen';
  const bg = background || (frame.page.era === 'league' ? [238, 233, 219] : [16, 18, 28]);
  const raster = newRaster(w, h, bg);

  for (const s of frame.included) {
    if (s.pointAbs == null || !s.pointLen) continue;
    const pts = screen
      ? readPointsMeaningful(index.bytes, s.pointAbs, s.pointLen, q.maxPoints)
      : readPointsAt(index.bytes, s.pointAbs, s.pointLen);
    if (!pts.length) continue;
    const style = renderFor(s.epoch, s.brush);
    drawPts(raster, pts, style, s, q, screen);
  }
  return { ...raster, pageId: frame.page.id, epochs: frame.included.map((s) => s.epoch) };
}

function drawPts(raster, pts, style, stroke, q, screen) {
  const col = stroke.color && stroke.color.length >= 3 ? stroke.color : [220, 220, 220, 255];
  const alpha = (stroke.opacity ?? 255) / 255;
  const scale = q.scale;

  if (style.render === 'dashed') {
    const dash = style.dash || [7, 5];
    const period = dash[0] + dash[1];
    let run = 0;
    for (let i = 1; i < pts.length; i++) {
      const x0 = pts[i - 1][0] * scale, y0 = pts[i - 1][1] * scale;
      const x1 = pts[i][0] * scale, y1 = pts[i][1] * scale;
      const dist = Math.hypot(x1 - x0, y1 - y0);
      const steps = Math.max(1, Math.min(8, Math.round(dist)));
      for (let t = 0; t < steps; t++) {
        const u = t / steps;
        const along = (run + u * dist) % period;
        if (along < dash[0]) put(raster, x0 + (x1 - x0) * u, y0 + (y1 - y0) * u, col, alpha * 0.9);
      }
      run += dist;
    }
    return;
  }
  if (style.render === 'glow') {
    const glow = style.glow || { blur: 8, color: col };
    const gc = glow.color || col;
    const r = screen ? q.glowRadius : Math.max(2, Math.round((glow.blur || 8) / 3));
    // Precompute the glow kernel once; the screen path uses a tiny fixed
    // radius so this stays O(1) per emitted point.
    const kern = kernel(r);
    for (let i = 1; i < pts.length; i++) {
      const x0 = pts[i - 1][0] * scale, y0 = pts[i - 1][1] * scale;
      const x1 = pts[i][0] * scale, y1 = pts[i][1] * scale;
      const dist = Math.hypot(x1 - x0, y1 - y0);
      const steps = Math.max(1, Math.min(q.maxSegSteps || 8, Math.round(dist)));
      for (let t = 0; t <= steps; t++) {
        const u = t / steps;
        const x = x0 + (x1 - x0) * u, y = y0 + (y1 - y0) * u;
        splat(raster, x, y, gc, kern, 0.5);
        put(raster, x, y, col, alpha);
      }
    }
    return;
  }
  for (let i = 0; i < pts.length; i++) {
    put(raster, pts[i][0] * scale, pts[i][1] * scale, col, alpha);
  }
}

function put(raster, fx, fy, col, a) {
  const x = Math.round(fx), y = Math.round(fy);
  if (x < 0 || y < 0 || x >= raster.w || y >= raster.h) return;
  const k = Math.min(1, a);
  const i = (y * raster.w + x) * 3;
  raster.rgb[i] = raster.rgb[i] * (1 - k) + col[0] * k;
  raster.rgb[i + 1] = raster.rgb[i + 1] * (1 - k) + col[1] * k;
  raster.rgb[i + 2] = raster.rgb[i + 2] * (1 - k) + col[2] * k;
}

// Precompute integer-offset glow weights for radius r.
function kernel(r) {
  const offs = [];
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const d2 = dx * dx + dy * dy;
      if (d2 > r * r) continue;
      const k = Math.max(0, 1 - Math.sqrt(d2) / r) ** 2;
      offs.push([dx, dy, k]);
    }
  }
  return offs;
}

function splat(raster, fx, fy, col, kern, gain) {
  const x = Math.round(fx), y = Math.round(fy);
  for (let n = 0; n < kern.length; n++) {
    const [dx, dy, k] = kern[n];
    const px = x + dx, py = y + dy;
    if (px < 0 || py < 0 || px >= raster.w || py >= raster.h) continue;
    const a = k * gain;
    const i = (py * raster.w + px) * 3;
    raster.rgb[i] = raster.rgb[i] * (1 - a) + col[0] * a;
    raster.rgb[i + 1] = raster.rgb[i + 1] * (1 - a) + col[1] * a;
    raster.rgb[i + 2] = raster.rgb[i + 2] * (1 - a) + col[2] * a;
  }
}

export function photocopyPNG(raster) { return encodePNG(raster.w, raster.h, raster.rgb); }
