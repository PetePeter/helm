import type { InkPoint, InkStroke } from '../types/walkthrough.js';

export function strokeRect({ points }: InkStroke) {
  const xs = points.map(p => p.x);
  const ys = points.map(p => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

// Electron bitmaps on Windows and macOS are premultiplied BGRA. Ink is fully opaque.
// Sweep a round brush along each segment, clipping each scan line to the frame.
export function paintInk(bitmap: Buffer, width: number, height: number, strokes: InkStroke[], color: string) {
  const pixel = (0xff000000 | parseInt(color.slice(1), 16)) >>> 0;
  const radius = Math.max(1, width / 440);
  const segment = (a: InkPoint, b: InkPoint) => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const length = Math.hypot(dx, dy);
    const horizontal = Math.abs(dx) > Math.abs(dy);
    const major = horizontal ? dx : dy;
    const minor = horizontal ? dy : dx;
    const start = horizontal ? a.x : a.y;
    const base = horizontal ? a.y : a.x;
    const first = Math.max(0, Math.floor(Math.min(start, start + major) - radius));
    const last = Math.min(horizontal ? width : height, Math.ceil(Math.max(start, start + major) + radius));
    for (let i = first; i < last; i++) {
      const offset = i + 0.5 - start;
      const center = base + minor * (major ? Math.min(1, Math.max(0, offset / major)) : 0);
      const span = radius * Math.SQRT2;
      const from = Math.max(0, Math.floor(center - span));
      const to = Math.min(horizontal ? height : width, Math.ceil(center + span));
      for (let j = from; j < to; j++) {
        const delta = j + 0.5 - base;
        const t = length ? Math.min(1, Math.max(0, (offset * major + delta * minor) / (length * length))) : 0;
        if ((offset - t * major) ** 2 + (delta - t * minor) ** 2 <= radius ** 2) {
          bitmap.writeUInt32LE(pixel, 4 * (horizontal ? j * width + i : i * width + j));
        }
      }
    }
  };
  for (const { tool, points } of strokes) {
    const [a, b] = points;
    if (tool === 'box') {
      const c = { x: b.x, y: a.y };
      const d = { x: a.x, y: b.y };
      segment(a, c);
      segment(c, b);
      segment(b, d);
      segment(d, a);
    } else {
      for (let i = 0; i < points.length; i++) segment(points[Math.max(0, i - 1)], points[i]);
    }
  }
}

function checkDimensions(width: number, height: number) {
  if (!width || !height || width * height > 32_000_000) throw new Error('Invalid walkthrough image dimensions');
}

export async function flattenWalkthroughFrame(bytes: Buffer, strokes: InkStroke[], color: string) {
  // The frame store already checked the PNG signature and IHDR. Bound expansion before decode.
  if (bytes[0] === 0x89) checkDimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  const { nativeImage } = await import('electron');
  const image = nativeImage.createFromBuffer(bytes);
  const { width, height } = image.getSize();
  checkDimensions(width, height);
  const bitmap = image.toBitmap();
  paintInk(bitmap, width, height, strokes, color);
  return nativeImage.createFromBitmap(bitmap, { width, height }).toPNG();
}
