// Loop → GIF (gifenc). One palette for the whole loop (quantised from a few frames), a fixed ordered dither so the
// smooth glow doesn't band, and frame differencing: pixels that didn't change since the previous frame are written
// as transparent, so the static background costs almost nothing after the first frame.
import { GIFEncoder, quantize, applyPalette } from 'gifenc';

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

export async function encodeLoopGif(
  drawFrame: (g: CanvasRenderingContext2D, size: number, f: number, N: number) => void,
  { size, frames, fps, onProgress }: { size: number; frames: number; fps: number; onProgress?: (done: number, total: number) => void },
): Promise<Uint8Array> {
  const cv = document.createElement('canvas'); cv.width = cv.height = size;
  const g = cv.getContext('2d', { willReadFrequently: true })!;
  const grab = (f: number) => { drawFrame(g, size, f, frames); return g.getImageData(0, 0, size, size).data; };
  const dither = (d: Uint8ClampedArray) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const o = (BAYER[(y & 3) * 4 + (x & 3)] / 16 - 0.5) * 7, k = (y * size + x) * 4;
      d[k] += o; d[k + 1] += o; d[k + 2] += o;          // Uint8ClampedArray clamps
    }
    return d;
  };

  // palette: from 4 frames across the loop, every other pixel
  const samples = [0, 0.25, 0.5, 0.75].map(p => grab(Math.floor(p * frames)));
  const pool = new Uint8ClampedArray((samples[0].length / 2) * samples.length);
  let o = 0;
  for (const s of samples) for (let i = 0; i < s.length; i += 8) { pool[o++] = s[i]; pool[o++] = s[i + 1]; pool[o++] = s[i + 2]; pool[o++] = 255; }
  const palette = quantize(pool.subarray(0, o), 255);
  const T = palette.length; palette.push([0, 0, 0]);  // the transparent slot

  const gif = GIFEncoder();
  const delay = Math.round(1000 / fps);
  let prev: Uint8Array | null = null;
  for (let f = 0; f < frames; f++) {
    const idx = applyPalette(dither(grab(f)), palette.slice(0, T)) as Uint8Array;
    const out = idx.slice();
    if (prev) for (let i = 0; i < out.length; i++) if (idx[i] === prev[i]) out[i] = T;
    gif.writeFrame(out, size, size, { palette, delay, transparent: !!prev, transparentIndex: T, dispose: 1, repeat: 0 });
    prev = idx;
    onProgress?.(f + 1, frames);
    await new Promise(r => setTimeout(r, 0));          // let the page breathe (progress text)
  }
  gif.finish();
  return gif.bytes();
}
