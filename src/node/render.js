// Software rasterizer for export. Every stroke is drawn with the rendering
// that was in effect when it was laid down: legacy strokes dashed, modern
// strokes glowing. The renderer takes an explicit style per stroke; it never
// looks up a brush by name across eras.
import { encodePNG } from './png.js';

export function newRaster(w, h, bg = [18, 18, 24]) {
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) { rgb[i * 3] = bg[0]; rgb[i * 3 + 1] = bg[1]; rgb[i * 3 + 2] = bg[2]; }
  return { w, h, rgb };
}

export function drawStroke(raster, stroke, style) {
  const pts = stroke.points;
  if (!pts || !pts.length) return;
  const col = stroke.color || [220, 220, 220, 255];
  const alpha = (stroke.opacity ?? 255) / 255;
  if (style.render === 'dashed') {
    const dash = style.dash || [7, 5];
    const period = dash[0] + dash[1];
    let run = 0;
    for (let i = 1; i < pts.length; i++) {
      const [x0, y0] = pts[i - 1];
      const [x1, y1] = pts[i];
      const dist = Math.hypot(x1 - x0, y1 - y0);
      const steps = Math.max(1, Math.round(dist));
      for (let t = 0; t < steps; t++) {
        const u = t / steps;
        const along = (run + u * dist) % period;
        if (along < dash[0]) {
          put(raster, x0 + (x1 - x0) * u, y0 + (y1 - y0) * u, col, alpha * 0.9);
        }
      }
      run += dist;
    }
  } else if (style.render === 'glow') {
    const glow = style.glow || { blur: 8, color: col };
    const gc = glow.color || col;
    for (let i = 1; i < pts.length; i++) {
      const [x0, y0] = pts[i - 1];
      const [x1, y1] = pts[i];
      const dist = Math.hypot(x1 - x0, y1 - y0);
      const steps = Math.max(1, Math.round(dist));
      for (let t = 0; t <= steps; t++) {
        const u = t / steps;
        const x = x0 + (x1 - x0) * u, y = y0 + (y1 - y0) * u;
        const r = glow.blur;
        for (let dy = -r; dy <= r; dy++) {
          for (let dx = -r; dx <= r; dx++) {
            const d = Math.hypot(dx, dy);
            if (d > r) continue;
            const k = Math.max(0, 1 - d / r) ** 2;
            blend(raster, x + dx, y + dy, gc, k * 0.55);
          }
        }
        put(raster, x, y, col, alpha);
      }
    }
  } else {
    for (const [x, y] of pts) put(raster, x, y, col, alpha);
  }
}

function put(raster, fx, fy, col, a = 1) {
  const x = Math.round(fx), y = Math.round(fy);
  if (x < 0 || y < 0 || x >= raster.w || y >= raster.h) return;
  blend(raster, x, y, col, a);
}
function blend(raster, x, y, col, k) {
  if (x < 0 || y < 0 || x >= raster.w || y >= raster.h || k <= 0) return;
  const i = (y * raster.w + x) * 3;
  const kk = Math.min(1, k);
  raster.rgb[i] = raster.rgb[i] * (1 - kk) + col[0] * kk;
  raster.rgb[i + 1] = raster.rgb[i + 1] * (1 - kk) + col[1] * kk;
  raster.rgb[i + 2] = raster.rgb[i + 2] * (1 - kk) + col[2] * kk;
}

export function rasterToPNG(raster) {
  return encodePNG(raster.w, raster.h, raster.rgb);
}
