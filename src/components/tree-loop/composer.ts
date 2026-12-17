// Tree loop: the initMAX PF 2027 "Stromek" composition (Figma · inithelp · section Stromek, first frame, 1435 × 1435)
// as a seamless animated loop. All drawing happens in the Figma frame's own coordinates (0…1435) and is scaled to the
// output size, so the layout matches the design exactly:
//   1. background #020107 + the violet glow (the frame's "Group 624767" ellipses, exported with their blur margin)
//   2. SNOW behind the tree: a Matrix-style rain of X K * + in Geist Mono columns, the leading end of each chain
//      brightest, stepping a cell at a time
//   3. the tree: the Pixel Dissolve export (2100 × 2100, cell size 133) placed exactly as in Figma, twice —
//      blend Overlay at 100 % and Normal at 39 %
//   4. BLINKING: lights on the tree's own dot grid flash on and off, a soft band of light runs up the tree once per
//      loop; the star has no glow of its own
//   5. the initMAX logo
// Everything is periodic in the loop length (whole cycles per loop), so the last frame flows into the first.

export type TreeLoopAssets = { glow: HTMLImageElement; logo: HTMLImageElement; tree: HTMLImageElement };

const FRAME = 1435;
const BG = '#020107';
// the tree layer in Figma: rectangle (-96, 253, 1628 × 1755), image fill CROP with this transform (fractions of the image)
const TREE_RECT = { x: -96, y: 253, w: 1628, h: 1755 };
const TREE_CROP = { u: 0.10798121988773346, v: 0.0003912363026756793, uw: 0.7840375304222107, vh: 0.8450704216957092 };
const IMG = 2100, CELLS = 133;                     // the Pixel Dissolve export: 2100 px, grid of 133 columns
const FOOT = IMG / CELLS;                          // one grid cell in image pixels
// the glow: Figma group at (-1212, -1067) 3670 × 3959, exported unclipped with its 400 px blur margin
const GLOW = { x: -1612, y: -1467, w: 4471, h: 4760 };
const LOGO = { x: 603, y: 109, w: 230, h: 61.41 };
// the small PF 2027 at the bottom, as on the client page (Geist Mono, wide letter-spacing, soft lilac)
const PF = { text: 'PF 2027', cy: 1360, fs: 38, track: 0.34, w: 300, h: 50 };
const RAIN = 'XKXK*+xX*K+';
const LIGHT_COLORS = ['#ffffff', '#ffffff', '#f2ecff', '#d9ccff', '#b9a6ff', '#ffc8ef'];

export const MONO = 'TreeMono';

export async function loadTreeLoopAssets(base = '/tree-loop/'): Promise<TreeLoopAssets> {
  const load = (src: string) => new Promise<HTMLImageElement>((res, rej) => {
    const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('image ' + src)); i.src = base + src;
  });
  const face = new FontFace(MONO, `url(${base}geist-mono-latin.woff2)`, { weight: '100 900' });
  document.fonts.add(await face.load());
  const [glow, logo, tree] = await Promise.all([load('glow.webp'), load('initmax-logo.svg'), load('tree.png')]);
  return { glow, logo, tree };
}

// deterministic randomness, so every render of the loop is identical
function mulberry(seed: number) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const hash = (a: number, b: number, c: number) => { const s = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453; return s - Math.floor(s); };

/** image px → frame px */
const sx = TREE_RECT.w / (TREE_CROP.uw * IMG), sy = TREE_RECT.h / (TREE_CROP.vh * IMG);
const toFrame = (ix: number, iy: number) => [TREE_RECT.x + (ix - TREE_CROP.u * IMG) * sx, TREE_RECT.y + (iy - TREE_CROP.v * IMG) * sy];

export type TreeLoopOptions = { lights?: number; snow?: number; seed?: number };

export function createTreeLoop(A: TreeLoopAssets, opt: TreeLoopOptions = {}) {
  const nLights = opt.lights ?? 900, snowDensity = opt.snow ?? 0.34, rnd = mulberry(opt.seed ?? 2027);

  // ── the tree's alpha, to find where its dots are ──
  const probe = document.createElement('canvas'); probe.width = probe.height = IMG;
  const pg = probe.getContext('2d', { willReadFrequently: true })!; pg.drawImage(A.tree, 0, 0);
  const alpha = pg.getImageData(0, 0, IMG, IMG).data;
  const aAt = (x: number, y: number) => alpha[(Math.round(y) * IMG + Math.round(x)) * 4 + 3];
  let top = -1, topX = IMG / 2, bottom = 0;
  for (let y = 0; y < IMG && top < 0; y++) for (let x = 0; x < IMG; x += 2) if (alpha[(y * IMG + x) * 4 + 3] > 200) { top = y; topX = x; break; }
  for (let y = IMG - 1; y > 0 && !bottom; y--) for (let x = 0; x < IMG; x += 2) if (alpha[(y * IMG + x) * 4 + 3] > 200) { bottom = y; break; }
  // the star: the alpha-weighted centre of the top of the tree
  let starX = 0, starY = 0, wsum = 0;
  for (let y = top; y < top + 200; y += 2) for (let x = topX - 220; x < topX + 220; x += 2) {
    const w = aAt(x, y) ** 2; starX += x * w; starY += y * w; wsum += w;
  }
  starX /= Math.max(1, wsum); starY /= Math.max(1, wsum);

  // ── the lights: dots of the tree below the star that show in the frame, spread evenly over the whole tree
  // (a light keeps a minimum distance from the others, so they never bunch up) ──
  const cand: [number, number][] = [];
  for (let y0 = top + 230; y0 < bottom - 10; y0 += 4) for (let x0 = 4; x0 < IMG - 4; x0 += 4) {
    if (aAt(x0, y0) < 160) continue;
    // snap to the centre of the dot it lies on
    const h = FOOT / 2; let x = 0, y = 0, w = 0;
    for (let yy = y0 - h; yy <= y0 + h; yy += 2) for (let xx = x0 - h; xx <= x0 + h; xx += 2) { const a = aAt(xx, yy) ** 2; x += xx * a; y += yy * a; w += a; }
    x /= w; y /= w;
    const [fx, fy] = toFrame(x, y);
    const nearPF = Math.abs(fx - FRAME / 2) < PF.w / 2 + 40 && Math.abs(fy - PF.cy) < PF.h / 2 + 34;
    if (fx > 8 && fx < FRAME - 8 && fy < FRAME - 8 && !nearPF) cand.push([fx, fy]);
  }
  for (let i = cand.length - 1; i > 0; i--) { const k = Math.floor(rnd() * (i + 1)); [cand[i], cand[k]] = [cand[k], cand[i]]; }
  const MIN_D = FOOT * sx * 2.2, picked: [number, number][] = [];
  for (const p of cand) {
    if (picked.length >= nLights) break;
    if (picked.every(q => (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 >= MIN_D * MIN_D)) picked.push(p);
  }
  const lights = picked.map(([x, y]) =>
    ({ x, y, k: 1 + Math.floor(rnd() * 4), ph: rnd(), size: 0.8 + rnd() * 0.4, col: LIGHT_COLORS[Math.floor(rnd() * LIGHT_COLORS.length)] }));
  const starFY = toFrame(starX, starY)[1];
  const cellF = FOOT * sx;                            // one grid cell in frame px (≈ 12.3)

  // glow sprites, one per colour
  const sprites = new Map<string, HTMLCanvasElement>();
  for (const col of new Set([...LIGHT_COLORS, '#ffffff'])) {
    const c = document.createElement('canvas'); c.width = c.height = 128; const g = c.getContext('2d')!;
    const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    gr.addColorStop(0, '#ffffff'); gr.addColorStop(0.16, col); gr.addColorStop(0.36, col + '99'); gr.addColorStop(0.68, col + '22'); gr.addColorStop(1, col + '00');
    g.fillStyle = gr; g.fillRect(0, 0, 128, 128); sprites.set(col, c);
  }

  // ── the snow: slow trains of drops in a fixed column grid. In each train the drops repeat every P rows and the
  // train moves exactly P rows per loop, so the loop is seamless however slowly it falls (≈ 4–8 rows a second) ──
  const FS = 19, LH = FS * 1.3;
  const meas = document.createElement('canvas').getContext('2d')!; meas.font = `300 ${FS}px ${MONO}`;
  const CW = meas.measureText('M').width;
  const COLS = Math.ceil(FRAME / CW), ROWS = Math.ceil(FRAME / LH);
  const drops = Array.from({ length: Math.round(COLS * snowDensity * 1.15) }, () => {
    const P = 16 + Math.floor(rnd() * 17);
    return { c: Math.floor(rnd() * COLS), P, len: 4 + Math.floor(rnd() * Math.min(10, P - 6)), ph: rnd(), seed: Math.floor(rnd() * 997) };
  });

  // where the snow may show: behind the tree it only glimmers through, and it keeps clear of the logo
  const MQ = 4, MS = Math.ceil(FRAME / MQ), mcv = document.createElement('canvas'); mcv.width = mcv.height = MS;
  const mg = mcv.getContext('2d', { willReadFrequently: true })!; mg.scale(1 / MQ, 1 / MQ);
  mg.drawImage(A.tree, TREE_CROP.u * IMG, TREE_CROP.v * IMG, TREE_CROP.uw * IMG, TREE_CROP.vh * IMG, TREE_RECT.x, TREE_RECT.y, TREE_RECT.w, TREE_RECT.h);
  const mask = mg.getImageData(0, 0, MS, MS).data;
  const snowVis = (x: number, y: number) => {
    const a = mask[(Math.min(MS - 1, Math.floor(y / MQ)) * MS + Math.min(MS - 1, Math.floor(x / MQ))) * 4 + 3] / 255;
    const lx = Math.max(LOGO.x - 40 - x, 0, x - LOGO.x - LOGO.w - 40), ly = Math.max(LOGO.y - 34 - y, 0, y - LOGO.y - LOGO.h - 34);
    const px = Math.max(Math.abs(x - FRAME / 2) - PF.w / 2 - 30, 0), py = Math.max(Math.abs(y - PF.cy) - PF.h / 2 - 24, 0);
    return (1 - 0.85 * a) * Math.min(1, Math.hypot(lx, ly) / 60) * Math.min(1, Math.hypot(px, py) / 50);
  };

  // the band of light running up the tree
  const band = document.createElement('canvas'); band.width = band.height = FRAME; const bg = band.getContext('2d')!;
  const treeTop = toFrame(0, top)[1], treeBot = toFrame(0, bottom)[1];

  function drawTree(g: CanvasRenderingContext2D) {
    g.drawImage(A.tree, TREE_CROP.u * IMG, TREE_CROP.v * IMG, TREE_CROP.uw * IMG, TREE_CROP.vh * IMG, TREE_RECT.x, TREE_RECT.y, TREE_RECT.w, TREE_RECT.h);
  }

  /** draw frame f of a loop of N frames into g, at size × size px */
  function draw(g: CanvasRenderingContext2D, size: number, f: number, N: number) {
    const t = f / N, TAU = Math.PI * 2;
    g.save(); g.setTransform(size / FRAME, 0, 0, size / FRAME, 0, 0);
    g.globalCompositeOperation = 'source-over'; g.globalAlpha = 1; g.shadowBlur = 0;
    g.fillStyle = BG; g.fillRect(0, 0, FRAME, FRAME);
    g.drawImage(A.glow, GLOW.x, GLOW.y, GLOW.w, GLOW.h);

    // 2. snow
    g.textBaseline = 'middle';
    const step = Math.floor(f / 6);                 // trail glyphs change every 6 frames
    for (const d of drops) for (let m = -1; m * d.P < ROWS + d.len + d.P; m++) {
      const head = Math.floor((d.ph + t) * d.P) + m * d.P;
      for (let s = d.len - 1; s >= 0; s--) {
        const r = head - s; if (r < 0 || r >= ROWS) continue;
        const a = s === 0 ? 1 : Math.pow(1 - s / d.len, 1.5) * 0.75;
        const ch = RAIN[Math.floor(hash(d.c, r, s === 0 ? d.seed + m : step + d.seed) * RAIN.length)];
        const x = d.c * CW, y = (r + 0.5) * LH, vis = snowVis(x + CW / 2, y); if (vis < 0.03) continue;
        if (s === 0) { g.font = `700 ${FS}px ${MONO}`; g.fillStyle = '#ffffff'; g.globalAlpha = vis; g.shadowColor = '#c9b8ff'; g.shadowBlur = 14; }
        else { g.font = `400 ${FS}px ${MONO}`; g.fillStyle = a > 0.5 ? '#e8dcff' : '#a48bff'; g.globalAlpha = a * vis; g.shadowBlur = 0; }
        g.fillText(ch, x, y);
      }
    }
    g.shadowBlur = 0; g.globalAlpha = 1;

    // 3. the tree, as in Figma
    g.globalCompositeOperation = 'overlay'; drawTree(g);
    g.globalCompositeOperation = 'source-over'; g.globalAlpha = 0.39; drawTree(g); g.globalAlpha = 1;

    // 4a. a band of light runs up the tree, once per loop (fully off the tree at t = 0 and 1)
    const bh = 260, by = treeBot + bh - t * (treeBot - treeTop + 2 * bh);
    bg.globalCompositeOperation = 'source-over'; bg.clearRect(0, 0, FRAME, FRAME); drawTree(bg);
    const lg = bg.createLinearGradient(0, by - bh, 0, by + bh);
    lg.addColorStop(0, 'rgba(0,0,0,0)'); lg.addColorStop(0.5, 'rgba(0,0,0,1)'); lg.addColorStop(1, 'rgba(0,0,0,0)');
    bg.globalCompositeOperation = 'destination-in'; bg.fillStyle = lg; bg.fillRect(0, 0, FRAME, FRAME);
    // keep the band off the star, so the star never brightens
    const sg = bg.createLinearGradient(0, starFY + 40, 0, starFY + 160);
    sg.addColorStop(0, 'rgba(0,0,0,1)'); sg.addColorStop(1, 'rgba(0,0,0,0)');
    bg.globalCompositeOperation = 'destination-out'; bg.fillStyle = sg; bg.fillRect(0, 0, FRAME, starFY + 160);
    g.globalCompositeOperation = 'lighter'; g.globalAlpha = 0.32; g.drawImage(band, 0, 0); g.globalAlpha = 1;

    // 4b. blinking lights on the dot grid
    for (const L of lights) {
      const b = Math.pow(Math.max(0, Math.sin(TAU * (L.k * t + L.ph))), 2);
      if (b < 0.02) continue;
      const r = cellF * (0.5 + 0.7 * b) * L.size;               // a small glow and a crisp core: a sparkle on one dot
      g.globalAlpha = Math.min(0.9, b); g.drawImage(sprites.get(L.col)!, L.x - r, L.y - r, 2 * r, 2 * r);
      g.fillStyle = '#ffffff'; g.beginPath(); g.arc(L.x, L.y, cellF * 0.3 * L.size * (0.4 + 0.6 * b), 0, Math.PI * 2); g.fill();
    }
    g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';

    // 5. logo
    g.drawImage(A.logo, LOGO.x, LOGO.y, LOGO.w, LOGO.h);

    // 6. PF 2027 at the bottom (a dark halo keeps it readable over the tree)
    g.font = `500 ${PF.fs}px ${MONO}`; g.letterSpacing = `${PF.track}em`; g.textAlign = 'center'; g.textBaseline = 'middle';
    const pfX = FRAME / 2 + (PF.track * PF.fs) / 2;           // letter-spacing trails the last glyph: shift to centre the ink
    const pad = g.createRadialGradient(FRAME / 2, PF.cy, 0, FRAME / 2, PF.cy, PF.w * 0.75);   // a soft dark pad behind the words
    pad.addColorStop(0, 'rgba(10,5,30,0.72)'); pad.addColorStop(0.55, 'rgba(10,5,30,0.45)'); pad.addColorStop(1, 'rgba(10,5,30,0)');
    g.save(); g.translate(FRAME / 2, PF.cy); g.scale(1, 0.32); g.translate(-FRAME / 2, -PF.cy);
    g.fillStyle = pad; g.fillRect(FRAME / 2 - PF.w, PF.cy - PF.w, PF.w * 2, PF.w * 2); g.restore();
    g.shadowColor = 'rgba(201,184,255,0.55)'; g.shadowBlur = 12; g.fillStyle = '#efe6ff';
    g.fillText(PF.text, pfX, PF.cy);
    g.shadowBlur = 0; g.letterSpacing = '0px'; g.textAlign = 'start'; g.textBaseline = 'alphabetic';
    g.restore();
  }

  return { draw, lights: lights.length, lightPos: lights.map(l => [Math.round(l.x), Math.round(l.y)]) };
}
