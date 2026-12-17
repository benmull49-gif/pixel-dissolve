'use client';
// /tree-loop: the PF 2027 tree (Pixel Dissolve export) as a looping GIF — snow falling behind it, lights blinking.
// Live preview of the exact loop, then "Render GIF" encodes it frame by frame and downloads it.
import { useEffect, useRef, useState } from 'react';
import { createTreeLoop, loadTreeLoopAssets } from './composer';
import { encodeLoopGif } from './gif';

const SIZES = [600, 800, 1080];
const LENGTHS = [3, 4, 6];               // seconds
const FPS = 15;

type Loop = ReturnType<typeof createTreeLoop>;

export default function TreeLoop() {
  const cvRef = useRef<HTMLCanvasElement>(null);
  const loopRef = useRef<Loop | null>(null);
  const [size, setSize] = useState(800);
  const [secs, setSecs] = useState(4);
  const [status, setStatus] = useState('loading…');
  const [busy, setBusy] = useState(false);
  const frames = secs * FPS;

  useEffect(() => {
    let raf = 0, alive = true;
    loadTreeLoopAssets().then(A => {
      if (!alive) return;
      loopRef.current = createTreeLoop(A);
      setStatus('ready');
      const g = cvRef.current!.getContext('2d')!;
      const t0 = performance.now();
      let last = -1;
      const tick = (now: number) => {
        const f = Math.floor(((now - t0) / 1000) * FPS) % frames;
        if (f !== last && loopRef.current) { last = f; loopRef.current.draw(g, cvRef.current!.width, f, frames); }
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    }).catch(e => setStatus('error: ' + e.message));
    return () => { alive = false; cancelAnimationFrame(raf); };
  }, [frames]);

  async function render(): Promise<Uint8Array | null> {
    const L = loopRef.current; if (!L || busy) return null;
    setBusy(true);
    try {
      const bytes = await encodeLoopGif(L.draw, { size, frames, fps: FPS, onProgress: (d, n) => setStatus(`rendering ${d}/${n}…`) });
      setStatus(`done · ${(bytes.length / 1e6).toFixed(1)} MB`);
      return bytes;
    } finally { setBusy(false); }
  }
  async function download() {
    const bytes = await render(); if (!bytes) return;
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/gif' }));
    const a = document.createElement('a'); a.href = url; a.download = `initmax-pf2027-tree-${size}-${secs}s.gif`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  // for automated renders: window.__treeLoop.gifBase64({ size, secs })
  useEffect(() => {
    (window as unknown as { __treeLoop: unknown }).__treeLoop = {
      async gifBase64(o: { size: number; secs: number }) {
        const L = loopRef.current!; const bytes = await encodeLoopGif(L.draw, { size: o.size, frames: o.secs * FPS, fps: FPS });
        let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(s);
      },
      lights() { return loopRef.current?.lights; },
      lightPos() { return loopRef.current?.lightPos; },
      drawAt(f: number, n: number) { const c = cvRef.current!; loopRef.current!.draw(c.getContext('2d')!, c.width, f, n); },
    };
  }, []);

  const chip = (on: boolean) => `rounded-md px-3 py-1.5 text-xs font-medium ${on ? 'bg-white text-black' : 'bg-white/10 text-white/80 hover:bg-white/15'}`;
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-5 bg-[#08070c] p-6 text-white">
      <canvas ref={cvRef} width={720} height={720} className="aspect-square w-full max-w-[720px] rounded-lg" />
      <div className="flex flex-wrap items-center justify-center gap-2 font-mono text-xs">
        <span className="text-white/50">size</span>
        {SIZES.map(s => <button key={s} className={chip(s === size)} onClick={() => setSize(s)}>{s}px</button>)}
        <span className="ml-3 text-white/50">loop</span>
        {LENGTHS.map(s => <button key={s} className={chip(s === secs)} onClick={() => setSecs(s)}>{s}s</button>)}
        <button className="ml-3 rounded-md bg-[#8a6ef0] px-4 py-1.5 text-xs font-semibold disabled:opacity-50" disabled={busy || status === 'loading…'} onClick={download}>
          Render GIF
        </button>
        <span className="ml-2 text-white/60">{status}</span>
      </div>
    </main>
  );
}
