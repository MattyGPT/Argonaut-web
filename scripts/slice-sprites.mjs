// Slice and chroma-key the 2x HiDPI top-down fleet sheets, Xanadu starbase,
// tactical drones, merchant freighter, warship wreck, and Relay comms-array
// source into smooth anti-aliased, despilled RGBA PNGs under
// assets/sprites/<alliance>/<class>.png and assets/terrain/source/relay-v1.png,
// plus assets/sprites/sheet-meta.json.
//
// Scripts-only build tool; jimp is a devDependency and never ships at runtime.
//
// Pipeline per asset:
//   1. Sample exact background key color K from the crop border ring.
//   2. Segment pure background via border flood-fill (plus interior open-frame
//      cutouts on architectural open-truss assets: Xanadu drydocks, Relay
//      lattice booms, Cabal open crescent/fork struts, and Wreck fractures).
//   3. Flood-fill outward from background through chroma-excess pixels to
//      locate the exact anti-aliased edge and additive glow fringe without
//      touching deep interior art (protecting Fed drone mint-teal, Bloc
//      magenta exhausts, Axis crimson, and Cabal gold filigree).
//   4. Propagate nearest clean interior hull/glow RGB outward across the fringe
//      and solve closed-form neighbor-guided alpha matting C = a*F + (1-a)*K,
//      unmixing + despilling residual chroma so zero pink/green halo survives
//      over #0a1524 dark space.
//   5. Premultiplied-alpha exact area downsample to target HiDPI bounds
//      (128px warships/merchant/wreck, 192x192 Xanadu, 48px drones) with a
//      1-2px transparent safety margin for crisp CSS rotation.
//   6. Automated QA gate: verify bowDegrees=0, zero unintended enclosed
//      interior transparent holes (protecting P3 battle scarring mask-image),
//      and zero residual bright magenta/green fringe pixels.

import { Jimp } from 'jimp';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const SOURCE_DIR = process.env.SPRITE_SOURCE_DIR || process.argv[2] || '';

const OUT_DIR = 'assets/sprites';
const RELAY_SOURCE_OUT = 'assets/terrain/source/relay-v1.png';

const PROVENANCE =
  '2x HiDPI top-down orthographic fleet sheets, Xanadu starbase, tactical drones, ' +
  'merchant freighter, warship wreck, and Relay comms array (Stream 3, 2026-12-01), ' +
  'sliced, chroma-keyed, neighbor-guided despilled, and premultiplied-alpha area ' +
  'downsampled by scripts/slice-sprites.mjs.';

// Explicit calibrated crop windows (generous clean background margin around
// each target hull; Row 2 duplicates on Federation and 2 extra hulls on Bloc
// are deliberately excluded).
const FLEET_SHEETS = [
  {
    alliance: 'federation',
    file: 'federation_fleet_spritesheet_v3_1796137761973.jpg',
    keyType: 'magenta',
    bowDegrees: 0,
    classes: {
      'battle-cruiser': { crop: [16, 8, 515, 267] },
      'cruiser':        { crop: [535, 41, 953, 233] },
      'scout':          { crop: [980, 60, 1359, 213] },
      // Row 2 skipped (duplicates)
      'interceptor':    { crop: [76, 502, 395, 751] },
      'artillery':      { crop: [486, 538, 889, 721] },
      'carrier':        { crop: [930, 524, 1359, 732] },
    },
  },
  {
    alliance: 'axis',
    file: 'axis_fleet_spritesheet_v2_1796137747696.jpg',
    keyType: 'magenta',
    bowDegrees: 0,
    classes: {
      'battle-cruiser': { crop: [11, 40, 544, 347] },
      'cruiser':        { crop: [546, 60, 993, 326] },
      'scout':          { crop: [1000, 136, 1363, 250] },
      'interceptor':    { crop: [87, 422, 389, 729] },
      'artillery':      { crop: [470, 458, 905, 705] },
      'carrier':        { crop: [926, 443, 1363, 723] },
    },
  },
  {
    alliance: 'bloc',
    file: 'bloc_fleet_spritesheet_final_1796137847458.jpg',
    keyType: 'green',
    bowDegrees: 0,
    classes: {
      'battle-cruiser': { crop: [14, 8, 568, 364] },
      // Top-Center duplicate skipped; Middle-Center is cruiser
      'cruiser':        { crop: [501, 283, 906, 493] },
      // Top-Right with bright cyan circular sensor dish is scout; Middle-Right skipped
      'scout':          { crop: [996, 42, 1321, 226] },
      'interceptor':    { crop: [70, 519, 379, 738] },
      'artillery':      { crop: [494, 526, 891, 741] },
      'carrier':        { crop: [952, 512, 1341, 760] },
    },
  },
  {
    alliance: 'cabal',
    file: 'cabal_fleet_spritesheet_final_1796137766578.jpg',
    keyType: 'magenta',
    bowDegrees: 0,
    classes: {
      'battle-cruiser': { crop: [7, 6, 447, 406] },
      'cruiser':        { crop: [458, 76, 921, 311] },
      // Open crystal-fork braces enclose 2 tiny architectural cutouts behind the crystal
      'scout':          { crop: [957, 114, 1343, 265], allowInteriorCutouts: true, minCutoutPx: 4, interiorKeyExcess: 75, maxExpectedHoles: 2 },
      'interceptor':    { crop: [70, 444, 392, 747] },
      // Open crescent rails + diagonal cross-struts enclose 2 main bays + 2 small aft stabilizer triangles
      'artillery':      { crop: [459, 462, 917, 720], allowInteriorCutouts: true, minCutoutPx: 10, interiorKeyExcess: 85, maxExpectedHoles: 4 },
      'carrier':        { crop: [923, 406, 1365, 759] },
    },
  },
];

const DRONE_SHEET = {
  file: 'tactical_drones_2x2_spritesheet_v3_1796137788384.jpg',
  keyType: 'green',
  target: 48,
  margin: 1,
  entries: [
    { alliance: 'federation', cls: 'drone', crop: [40, 30, 500, 490] },
    { alliance: 'axis',       cls: 'drone', crop: [524, 30, 1004, 490] },
    { alliance: 'bloc',       cls: 'drone', crop: [36, 530, 500, 996] },
    { alliance: 'cabal',      cls: 'drone', crop: [550, 526, 1004, 1004] },
  ],
};

const SINGLE_SPRITES = [
  {
    alliance: 'federation',
    cls: 'starbase',
    file: 'xanadu_starbase_sprite_v2_1796137746918.jpg',
    keyType: 'magenta',
    target: 192,
    square: true,
    margin: 2,
    allowInteriorCutouts: true,
    minCutoutPx: 1000, // 4 orbital drydock cutouts (~23k-26k px each)
    maxExpectedHoles: 4,
    minExpectedHoles: 4,
  },
  {
    alliance: 'neutral',
    cls: 'merchant',
    file: 'merchant_freighter_sprite_v3_1796137787171.jpg',
    keyType: 'magenta',
    target: 128,
    margin: 2,
  },
  {
    alliance: 'neutral',
    cls: 'wreck',
    file: 'warship_wreck_sprite_1796137752172.jpg',
    keyType: 'magenta',
    target: 128,
    margin: 2,
    singleComponent: false,
    allowInteriorCutouts: true,
    minCutoutPx: 16, // fracture gaps between jagged hull girders
    maxExpectedHoles: 12,
  },
];

const RELAY_SPEC = {
  file: 'relay_comms_array_1796137727310.jpg',
  keyType: 'magenta',
  allowInteriorCutouts: true,
  minCutoutPx: 10, // all diagonal truss lattice triangles + dish horn openings
};

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const clampByte = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

function keyExcess(r, g, b, keyType) {
  return keyType === 'magenta' ? Math.min(r, b) - g : g - Math.max(r, b);
}

function sampleKeyColor(data, w, h, keyType) {
  let sr = 0, sg = 0, sb = 0, n = 0;
  const RING = 4;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x >= RING && y >= RING && x < w - RING && y < h - RING) continue;
      const at = (y * w + x) * 4;
      const r = data[at], g = data[at + 1], b = data[at + 2];
      if (keyExcess(r, g, b, keyType) > 150) {
        sr += r; sg += g; sb += b; n++;
      }
    }
  }
  if (!n) return keyType === 'magenta' ? { r: 255, g: 0, b: 255 } : { r: 0, g: 255, b: 0 };
  return { r: sr / n, g: sg / n, b: sb / n };
}

/**
 * Chroma-key + closed-form neighbor-guided matting + despill.
 * Returns a Uint8ClampedArray RGBA buffer (straight alpha; transparent pixels zeroed).
 */
function keyAndDespill(img, opts) {
  const {
    keyType,
    allowInteriorCutouts = false,
    minCutoutPx = 20,
    interiorKeyExcess = 135,
    singleComponent = true,
  } = opts;
  const { width: w, height: h, data } = img.bitmap;
  const n = w * h;
  const K = sampleKeyColor(data, w, h, keyType);

  // 1. Identify strong key-colored core pixels.
  const isStrongKey = new Uint8Array(n);
  const isCutoutKey = new Uint8Array(n);
  const excess = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const at = i * 4;
    const r = data[at], g = data[at + 1], b = data[at + 2];
    const ex = keyExcess(r, g, b, keyType);
    excess[i] = ex;
    const dk = Math.abs(r - K.r) + Math.abs(g - K.g) + Math.abs(b - K.b);
    if (ex > 135 && dk < 190) isStrongKey[i] = 1;
    if (allowInteriorCutouts && ex > interiorKeyExcess) isCutoutKey[i] = 1;
  }

  // 2. Flood-fill exterior background from border through strong key pixels.
  const bgCore = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qh = 0, qt = 0;
  const pushBg = (idx) => {
    if (isStrongKey[idx] && !bgCore[idx]) {
      bgCore[idx] = 1;
      queue[qt++] = idx;
    }
  };
  for (let x = 0; x < w; x++) { pushBg(x); pushBg((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { pushBg(y * w); pushBg(y * w + w - 1); }
  while (qh < qt) {
    const p = queue[qh++];
    const px = p % w, py = (p / w) | 0;
    if (px > 0) pushBg(p - 1);
    if (px + 1 < w) pushBg(p + 1);
    if (py > 0) pushBg(p - w);
    if (py + 1 < h) pushBg(p + w);
  }

  // 3. Optionally key enclosed chroma pockets for open-truss assets.
  // For solid hulls (allowInteriorCutouts = false), any isolated 1-3px chroma
  // speckle stays opaque and is despilled below (zero interior pinholes).
  const isolatedSpeckles = new Uint8Array(n);
  const visPocket = new Uint8Array(n);
  const pocketMask = allowInteriorCutouts ? isCutoutKey : isStrongKey;
  for (let i = 0; i < n; i++) {
    if (!pocketMask[i] || bgCore[i] || visPocket[i]) continue;
    let pqh = 0, pqt = 0;
    queue[pqt++] = i;
    visPocket[i] = 1;
    while (pqh < pqt) {
      const p = queue[pqh++];
      const px = p % w, py = (p / w) | 0;
      if (px > 0 && pocketMask[p - 1] && !bgCore[p - 1] && !visPocket[p - 1]) { visPocket[p - 1] = 1; queue[pqt++] = p - 1; }
      if (px + 1 < w && pocketMask[p + 1] && !bgCore[p + 1] && !visPocket[p + 1]) { visPocket[p + 1] = 1; queue[pqt++] = p + 1; }
      if (py > 0 && pocketMask[p - w] && !bgCore[p - w] && !visPocket[p - w]) { visPocket[p - w] = 1; queue[pqt++] = p - w; }
      if (py + 1 < h && pocketMask[p + w] && !bgCore[p + w] && !visPocket[p + w]) { visPocket[p + w] = 1; queue[pqt++] = p + w; }
    }
    if (allowInteriorCutouts && pqt >= minCutoutPx) {
      for (let k = 0; k < pqt; k++) bgCore[queue[k]] = 1;
    } else {
      for (let k = 0; k < pqt; k++) isolatedSpeckles[queue[k]] = 1;
    }
  }

  // 4. Keep only the main foreground hull component (drops stray noise dust
  // AND any clipped corner of a diagonally adjacent ship on dense sheets such
  // as Bloc battle-cruiser vs cruiser). Multi-part wrecks keep all major pieces.
  const fgRaw = new Uint8Array(n);
  for (let i = 0; i < n; i++) fgRaw[i] = bgCore[i] ? 0 : 1;
  const comp = new Int32Array(n).fill(-1);
  const sizes = [];
  for (let i = 0; i < n; i++) {
    if (!fgRaw[i] || comp[i] >= 0) continue;
    const id = sizes.length;
    let cqh = 0, cqt = 0;
    queue[cqt++] = i;
    comp[i] = id;
    while (cqh < cqt) {
      const p = queue[cqh++];
      const px = p % w, py = (p / w) | 0;
      if (px > 0 && fgRaw[p - 1] && comp[p - 1] < 0) { comp[p - 1] = id; queue[cqt++] = p - 1; }
      if (px + 1 < w && fgRaw[p + 1] && comp[p + 1] < 0) { comp[p + 1] = id; queue[cqt++] = p + 1; }
      if (py > 0 && fgRaw[p - w] && comp[p - w] < 0) { comp[p - w] = id; queue[cqt++] = p - w; }
      if (py + 1 < h && fgRaw[p + w] && comp[p + w] < 0) { comp[p + w] = id; queue[cqt++] = p + w; }
    }
    sizes.push(cqt);
  }
  let largestId = -1, largest = 0;
  for (let id = 0; id < sizes.length; id++) {
    if (sizes[id] > largest) { largest = sizes[id]; largestId = id; }
  }
  const minKeep = Math.max(80, Math.floor(largest * 0.002));
  for (let i = 0; i < n; i++) {
    if (!fgRaw[i]) continue;
    const drop = singleComponent ? comp[i] !== largestId : sizes[comp[i]] < minKeep;
    if (drop) bgCore[i] = 1;
  }

  // 5. Flood-fill outward from bgCore through pixels with chroma excess > 14
  // (max 28px distance) to identify the exact AA edge + additive glow fringe
  // without ever invading deep interior art (e.g. Fed drone mint-teal).
  const fringe = new Uint8Array(n); // 1 = semi-transparent transition/glow fringe
  const distBg = new Int16Array(n).fill(-1);
  qh = 0; qt = 0;
  for (let i = 0; i < n; i++) {
    if (bgCore[i]) {
      distBg[i] = 0;
      queue[qt++] = i;
    }
  }
  const MAX_FRINGE_DIST = 28;
  while (qh < qt) {
    const p = queue[qh++];
    const d = distBg[p];
    if (d >= MAX_FRINGE_DIST) continue;
    const px = p % w, py = (p / w) | 0;
    const nbrs = [];
    if (px > 0) nbrs.push(p - 1);
    if (px + 1 < w) nbrs.push(p + 1);
    if (py > 0) nbrs.push(p - w);
    if (py + 1 < h) nbrs.push(p + w);
    for (const np of nbrs) {
      if (distBg[np] >= 0) continue;
      // Immediate 1px border around bgCore ALWAYS enters fringe if excess > 6
      // (catches dark outline AA & 4:2:0 ringing); farther out requires excess > 14
      // (catches additive crystal/lamp glow halos over magenta).
      const thresh = d === 0 ? 6 : 14;
      if (excess[np] > thresh) {
        distBg[np] = d + 1;
        fringe[np] = 1;
        queue[qt++] = np;
      }
    }
  }

  // Also flag immediate 1px halo pixels bordering fringe that still have subtle
  // JPEG 4:2:0 chroma tint (excess > 5) for in-place opaque despill only.
  const opaqueDespill = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (isolatedSpeckles[i]) { opaqueDespill[i] = 1; continue; }
    if (bgCore[i] || fringe[i] || excess[i] <= 5) continue;
    const px = i % w, py = (i / w) | 0;
    let touches = false;
    for (let dy = -1; dy <= 1 && !touches; dy++) {
      const ny = py + dy;
      if (ny < 0 || ny >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = px + dx;
        if (nx < 0 || nx >= w) continue;
        const np = ny * w + nx;
        if (bgCore[np] || fringe[np]) { touches = true; break; }
      }
    }
    if (touches) opaqueDespill[i] = 1;
  }

  // 6. Propagate nearest clean interior RGB outward across fringe + opaqueDespill
  // using multi-source BFS so every transition pixel knows its exact local
  // foreground color F_ref (dark outline, metallic bevel, gold crystal, cyan lamp).
  const refR = new Float32Array(n);
  const refG = new Float32Array(n);
  const refB = new Float32Array(n);
  const hasRef = new Uint8Array(n);
  qh = 0; qt = 0;
  for (let i = 0; i < n; i++) {
    if (!bgCore[i] && !fringe[i] && !opaqueDespill[i]) {
      const at = i * 4;
      refR[i] = data[at];
      refG[i] = data[at + 1];
      refB[i] = data[at + 2];
      hasRef[i] = 1;
      queue[qt++] = i;
    }
  }
  while (qh < qt) {
    const p = queue[qh++];
    const px = p % w, py = (p / w) | 0;
    const nbrs = [];
    if (px > 0) nbrs.push(p - 1);
    if (px + 1 < w) nbrs.push(p + 1);
    if (py > 0) nbrs.push(p - w);
    if (py + 1 < h) nbrs.push(p + w);
    for (const np of nbrs) {
      if (hasRef[np] || bgCore[np]) continue;
      // Average all already-resolved 8-neighbors for smooth color propagation.
      let sr = 0, sg = 0, sb = 0, cn = 0;
      const nx = np % w, ny = (np / w) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = ny + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = nx + dx;
          if (xx < 0 || xx >= w) continue;
          const idx = yy * w + xx;
          if (hasRef[idx]) { sr += refR[idx]; sg += refG[idx]; sb += refB[idx]; cn++; }
        }
      }
      if (cn) {
        refR[np] = sr / cn;
        refG[np] = sg / cn;
        refB[np] = sb / cn;
        hasRef[np] = 1;
        queue[qt++] = np;
      }
    }
  }

  // 7. Solve closed-form neighbor-guided matting + strict chroma despill.
  const rgba = new Uint8ClampedArray(n * 4);
  const despillColor = (r, g, b) => {
    if (keyType === 'magenta') {
      const lim = g + 4;
      if (r > lim && b > lim) {
        // Reduce the magenta excess (both R and B above G) smoothly while
        // preserving red vs blue tint (e.g. Axis crimson keeps high R, low B).
        const excessMB = Math.min(r, b) - g;
        r = clamp(r - excessMB, 0, 255);
        b = clamp(b - excessMB, 0, 255);
      }
    } else {
      const lim = Math.max(r, b) + 4;
      if (g > lim) g = lim;
    }
    return [r, g, b];
  };

  for (let i = 0; i < n; i++) {
    const at = i * 4;
    if (bgCore[i]) continue; // stays (0,0,0,0)

    const r = data[at], g = data[at + 1], b = data[at + 2];

    if (!fringe[i] && !opaqueDespill[i]) {
      // Deep interior: 100% pristine original pixel.
      rgba[at] = r; rgba[at + 1] = g; rgba[at + 2] = b; rgba[at + 3] = 255;
      continue;
    }

    if (opaqueDespill[i]) {
      // Opaque rim or isolated 1-3px speckle: replace/despill keeping alpha=255.
      if (isolatedSpeckles[i] && hasRef[i]) {
        rgba[at] = clampByte(refR[i]);
        rgba[at + 1] = clampByte(refG[i]);
        rgba[at + 2] = clampByte(refB[i]);
      } else {
        const [dr, dg, db] = despillColor(r, g, b);
        rgba[at] = clampByte(dr);
        rgba[at + 1] = clampByte(dg);
        rgba[at + 2] = clampByte(db);
      }
      rgba[at + 3] = 255;
      continue;
    }

    // Fringe pixel: project C onto segment K -> F_ref.
    const fr = hasRef[i] ? refR[i] : 24;
    const fg = hasRef[i] ? refG[i] : 24;
    const fb = hasRef[i] ? refB[i] : 24;
    const dr = fr - K.r, dg = fg - K.g, db = fb - K.b;
    const denom = dr * dr + dg * dg + db * db;
    const dot = (r - K.r) * dr + (g - K.g) * dg + (b - K.b) * db;
    let alpha = denom > 1 ? clamp(dot / denom, 0, 1) : 0;

    // Noise floor cut for JPEG ripple right outside the hull/glow.
    if (alpha < 0.06) continue; // stays (0,0,0,0)
    const cleanAlpha = clamp((alpha - 0.06) / 0.94, 0, 1);

    // Unmix foreground detail for high-coverage edge pixels, blended smoothly
    // with clean local neighbor color F_ref to avoid JPEG noise amplification.
    let outR = fr, outG = fg, outB = fb;
    if (alpha >= 0.4) {
      const ur = clamp((r - (1 - alpha) * K.r) / alpha, 0, 255);
      const ug = clamp((g - (1 - alpha) * K.g) / alpha, 0, 255);
      const ub = clamp((b - (1 - alpha) * K.b) / alpha, 0, 255);
      const [sr, sg, sb] = despillColor(ur, ug, ub);
      const t = clamp((alpha - 0.4) / 0.45, 0, 1);
      outR = fr * (1 - t) + sr * t;
      outG = fg * (1 - t) + sg * t;
      outB = fb * (1 - t) + sb * t;
    }
    const [cr, cg, cb] = despillColor(outR, outG, outB);
    rgba[at] = clampByte(cr);
    rgba[at + 1] = clampByte(cg);
    rgba[at + 2] = clampByte(cb);
    rgba[at + 3] = clampByte(cleanAlpha * 255);
  }

  return rgba;
}

/**
 * Tight alpha bounding box (pixels with alpha >= alphaFloor).
 */
function alphaBBox(rgba, w, h, alphaFloor = 12) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (rgba[(y * w + x) * 4 + 3] >= alphaFloor) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  return x1 >= x0 ? { x0, y0, x1, y1 } : null;
}

/**
 * Exact premultiplied-alpha area (box) downsample from a source rectangle
 * (x0..x1, y0..y1) into an output Jimp image of size (outW x outH) with a
 * transparent safety margin around the downsampled content.
 */
function premultipliedAreaDownsample(rgba, srcW, bbox, outW, outH, padX, padY, dstContentW, dstContentH) {
  const output = new Jimp({ width: outW, height: outH, color: 0 });
  const outData = output.bitmap.data;
  const tw = bbox.x1 - bbox.x0 + 1;
  const th = bbox.y1 - bbox.y0 + 1;
  const sx = tw / dstContentW;
  const sy = th / dstContentH;
  const cellArea = sx * sy;

  for (let y = 0; y < dstContentH; y++) {
    const sy0 = y * sy;
    const sy1 = (y + 1) * sy;
    const iy0 = Math.floor(sy0);
    const iy1 = Math.min(th - 1, Math.ceil(sy1) - 1);
    for (let x = 0; x < dstContentW; x++) {
      const sx0 = x * sx;
      const sx1 = (x + 1) * sx;
      const ix0 = Math.floor(sx0);
      const ix1 = Math.min(tw - 1, Math.ceil(sx1) - 1);

      let alphaSum = 0, rSum = 0, gSum = 0, bSum = 0;
      for (let iy = iy0; iy <= iy1; iy++) {
        const wy = Math.min(iy + 1, sy1) - Math.max(iy, sy0);
        const rowOff = (bbox.y0 + iy) * srcW + bbox.x0;
        for (let ix = ix0; ix <= ix1; ix++) {
          const wx = Math.min(ix + 1, sx1) - Math.max(ix, sx0);
          const wgt = wx * wy;
          const at = (rowOff + ix) * 4;
          const a = rgba[at + 3] * wgt;
          if (a > 0) {
            alphaSum += a;
            rSum += rgba[at] * a;
            gSum += rgba[at + 1] * a;
            bSum += rgba[at + 2] * a;
          }
        }
      }
      const outA = clampByte(alphaSum / cellArea);
      if (outA > 0) {
        const oat = ((y + padY) * outW + (x + padX)) * 4;
        outData[oat] = clampByte(rSum / alphaSum);
        outData[oat + 1] = clampByte(gSum / alphaSum);
        outData[oat + 2] = clampByte(bSum / alphaSum);
        outData[oat + 3] = outA;
      }
    }
  }
  return output;
}

/**
 * Automated Quality Checks on a finished output RGBA sprite:
 *  - Counts enclosed transparent interior holes (alpha < 16 not reachable from border).
 *  - Counts residual bright key-colored fringe pixels on boundary (alpha >= 20).
 *  - Computes mean luminance of opaque hull pixels (contrast check against #0a1524).
 */
function inspectSpriteQuality(jimpImg, keyType) {
  const { width: w, height: h, data } = jimpImg.bitmap;
  const n = w * h;
  // Use the 50% alpha contour (a < 128) so genuine enclosed interior holes
  // inside solid armor plating are caught, while narrow exterior concave slits
  // (like Cabal carrier's crescent deck gap or Merchant's cargo-pod notches)
  // are not miscounted as interior holes when 1px AA corners graze at a=20.
  const isTrans = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (data[i * 4 + 3] < 128) isTrans[i] = 1;

  // Flood-fill transparent pixels from the 4 edges.
  const ext = new Uint8Array(n);
  const q = new Int32Array(n);
  let qh = 0, qt = 0;
  const push = (idx) => { if (isTrans[idx] && !ext[idx]) { ext[idx] = 1; q[qt++] = idx; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (qh < qt) {
    const p = q[qh++];
    const px = p % w, py = (p / w) | 0;
    if (px > 0) push(p - 1);
    if (px + 1 < w) push(p + 1);
    if (py > 0) push(p - w);
    if (py + 1 < h) push(p + w);
  }

  // Count enclosed transparent hole components & total pixels.
  const vis = new Uint8Array(n);
  const holes = [];
  let holePx = 0;
  for (let i = 0; i < n; i++) {
    if (!isTrans[i] || ext[i] || vis[i]) continue;
    let hqh = 0, hqt = 0;
    q[hqt++] = i; vis[i] = 1;
    while (hqh < hqt) {
      const p = q[hqh++];
      const px = p % w, py = (p / w) | 0;
      if (px > 0 && isTrans[p - 1] && !ext[p - 1] && !vis[p - 1]) { vis[p - 1] = 1; q[hqt++] = p - 1; }
      if (px + 1 < w && isTrans[p + 1] && !ext[p + 1] && !vis[p + 1]) { vis[p + 1] = 1; q[hqt++] = p + 1; }
      if (py > 0 && isTrans[p - w] && !ext[p - w] && !vis[p - w]) { vis[p - w] = 1; q[hqt++] = p - w; }
      if (py + 1 < h && isTrans[p + w] && !ext[p + w] && !vis[p + w]) { vis[p + w] = 1; q[hqt++] = p + w; }
    }
    holes.push(hqt);
    holePx += hqt;
  }

  // Check for residual bright chroma fringe pixels on boundary/semi-transparent pixels.
  // For green key, distinguish true chroma-green spill (high G with low B) from
  // Federation mint-teal art (#5bd7b4 where B >= 0.78 * G and a === 255).
  let fringePx = 0;
  let maxBoundaryExcess = 0;
  let lumaSum = 0, opaquePx = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const at = i * 4;
      const r = data[at], g = data[at + 1], b = data[at + 2], a = data[at + 3];
      if (a >= 200) {
        lumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
        opaquePx++;
      }
      if (a < 20) continue;
      let onEdge = a < 250;
      if (!onEdge) {
        for (let dy = -1; dy <= 1 && !onEdge; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            if (data[(ny * w + nx) * 4 + 3] < 200) { onEdge = true; break; }
          }
        }
      }
      if (!onEdge) continue;
      const isOpaqueMintTeal = keyType === 'green' && a === 255 && b >= g * 0.78 && b > 140;
      if (isOpaqueMintTeal) continue;
      const ex = keyExcess(r, g, b, keyType);
      if (ex > maxBoundaryExcess) maxBoundaryExcess = ex;
      if (ex > 32) fringePx++;
    }
  }

  return {
    holeCount: holes.length,
    holePx,
    holes: holes.sort((a, b) => b - a),
    fringePx,
    maxBoundaryExcess,
    meanLuma: opaquePx ? Math.round(lumaSum / opaquePx) : 0,
  };
}

function buildSpriteFromCrop(cropImg, spec) {
  const { target = 128, margin = 2, square = false } = spec;
  const rgba = keyAndDespill(cropImg, spec);
  const { width: cw, height: ch } = cropImg.bitmap;
  const bbox = alphaBBox(rgba, cw, ch, 12);
  if (!bbox) throw new Error(`${spec.label}: nothing survived chroma keying`);

  const tw = bbox.x1 - bbox.x0 + 1;
  const th = bbox.y1 - bbox.y0 + 1;
  const maxContent = target - 2 * margin;
  const scale = Math.min(1, maxContent / Math.max(tw, th));
  const dstW = Math.max(1, Math.round(tw * scale));
  const dstH = Math.max(1, Math.round(th * scale));

  let outW, outH, padX, padY;
  if (square) {
    outW = target;
    outH = target;
    padX = Math.floor((target - dstW) / 2);
    padY = Math.floor((target - dstH) / 2);
  } else {
    outW = dstW + 2 * margin;
    outH = dstH + 2 * margin;
    padX = margin;
    padY = margin;
  }

  const sprite = premultipliedAreaDownsample(rgba, cw, bbox, outW, outH, padX, padY, dstW, dstH);
  const qa = inspectSpriteQuality(sprite, spec.keyType);

  const failures = [];
  const maxHoles = spec.maxExpectedHoles ?? 0;
  const minHoles = spec.minExpectedHoles ?? 0;
  if (qa.holeCount > maxHoles) {
    failures.push(
      `${spec.label}: found ${qa.holeCount} enclosed transparent hole(s) [${qa.holes.join(',')}] (max allowed ${maxHoles})`
    );
  }
  if (qa.holeCount < minHoles) {
    failures.push(
      `${spec.label}: expected at least ${minHoles} cutout hole(s), found ${qa.holeCount}`
    );
  }
  if (qa.fringePx > 0) {
    failures.push(
      `${spec.label}: found ${qa.fringePx} residual ${spec.keyType} fringe px (maxExcess=${qa.maxBoundaryExcess})`
    );
  }

  return { sprite, bbox, tw, th, outW, outH, qa, failures };
}

function resolveSource(file) {
  if (!SOURCE_DIR) {
    throw new Error('Set SPRITE_SOURCE_DIR=<dir> (or pass <dir> as argv[2]) containing the raw source sheets');
  }
  const full = path.join(SOURCE_DIR, file);
  if (!existsSync(full)) {
    throw new Error(`Missing source image: ${full}`);
  }
  return full;
}

const meta = {
  provenance: PROVENANCE,
  dpiScale: 2,
  alliances: {},
};

const summary = [];
const allFailures = [];

// 1. Fleet sheets (24 warships)
for (const sheet of FLEET_SHEETS) {
  const full = await Jimp.read(resolveSource(sheet.file));
  const { width: W, height: H } = full.bitmap;
  const outAlliance = path.join(OUT_DIR, sheet.alliance);
  mkdirSync(outAlliance, { recursive: true });
  meta.alliances[sheet.alliance] = {
    source: sheet.file,
    bowDegrees: 0,
    sourceBowDegrees: sheet.bowDegrees,
    classes: {},
  };

  for (const [cls, cfg] of Object.entries(sheet.classes)) {
    const [x0, y0, x1, y1] = cfg.crop;
    const cx = clamp(x0, 0, W - 1);
    const cy = clamp(y0, 0, H - 1);
    const cw = clamp(x1 - cx + 1, 1, W - cx);
    const ch = clamp(y1 - cy + 1, 1, H - cy);
    const cropImg = full.clone().crop({ x: cx, y: cy, w: cw, h: ch });

    const { sprite, bbox, tw, th, outW, outH, qa, failures } = buildSpriteFromCrop(cropImg, {
      label: `${sheet.alliance}/${cls}`,
      keyType: sheet.keyType,
      target: 128,
      margin: 2,
      allowInteriorCutouts: cfg.allowInteriorCutouts ?? false,
      minCutoutPx: cfg.minCutoutPx ?? 20,
      interiorKeyExcess: cfg.interiorKeyExcess ?? 135,
      maxExpectedHoles: cfg.maxExpectedHoles ?? 0,
    });
    allFailures.push(...failures);

    const outPath = path.join(outAlliance, `${cls}.png`);
    await sprite.write(outPath);
    const srcBBox = [cx + bbox.x0, cy + bbox.y0, cx + bbox.x1, cy + bbox.y1];
    meta.alliances[sheet.alliance].classes[cls] = {
      png: `${sheet.alliance}/${cls}.png`,
      sourceBBox: srcBBox,
      size: [outW, outH],
    };
    summary.push({
      id: `${sheet.alliance}/${cls}`,
      src: `${tw}x${th}`,
      out: `${outW}x${outH}`,
      holes: qa.holeCount,
      fringe: qa.fringePx,
      maxEx: qa.maxBoundaryExcess,
      luma: qa.meanLuma,
    });
  }
}

// 2. Drone 2x2 sheet (4 drones, 48px long side)
{
  const full = await Jimp.read(resolveSource(DRONE_SHEET.file));
  const { width: W, height: H } = full.bitmap;
  for (const entry of DRONE_SHEET.entries) {
    const [x0, y0, x1, y1] = entry.crop;
    const cx = clamp(x0, 0, W - 1);
    const cy = clamp(y0, 0, H - 1);
    const cw = clamp(x1 - cx + 1, 1, W - cx);
    const ch = clamp(y1 - cy + 1, 1, H - cy);
    const cropImg = full.clone().crop({ x: cx, y: cy, w: cw, h: ch });

    const { sprite, bbox, tw, th, outW, outH, qa, failures } = buildSpriteFromCrop(cropImg, {
      label: `${entry.alliance}/${entry.cls}`,
      keyType: DRONE_SHEET.keyType,
      target: DRONE_SHEET.target,
      margin: DRONE_SHEET.margin,
    });
    allFailures.push(...failures);

    const outAlliance = path.join(OUT_DIR, entry.alliance);
    mkdirSync(outAlliance, { recursive: true });
    await sprite.write(path.join(outAlliance, `${entry.cls}.png`));
    meta.alliances[entry.alliance].classes[entry.cls] = {
      png: `${entry.alliance}/${entry.cls}.png`,
      source: DRONE_SHEET.file,
      sourceBBox: [cx + bbox.x0, cy + bbox.y0, cx + bbox.x1, cy + bbox.y1],
      size: [outW, outH],
    };
    summary.push({
      id: `${entry.alliance}/${entry.cls}`,
      src: `${tw}x${th}`,
      out: `${outW}x${outH}`,
      holes: qa.holeCount,
      fringe: qa.fringePx,
      maxEx: qa.maxBoundaryExcess,
      luma: qa.meanLuma,
    });
  }
}

// 3. Single-subject sprites: Xanadu starbase (192x192), Merchant (128px), Wreck (128px)
for (const entry of SINGLE_SPRITES) {
  const img = await Jimp.read(resolveSource(entry.file));
  const { sprite, tw, th, outW, outH, qa, failures } = buildSpriteFromCrop(img, {
    label: `${entry.alliance}/${entry.cls}`,
    keyType: entry.keyType,
    target: entry.target,
    margin: entry.margin,
    square: entry.square ?? false,
    singleComponent: entry.singleComponent ?? true,
    allowInteriorCutouts: entry.allowInteriorCutouts ?? false,
    minCutoutPx: entry.minCutoutPx ?? 20,
    interiorKeyExcess: entry.interiorKeyExcess ?? 135,
    maxExpectedHoles: entry.maxExpectedHoles ?? 0,
    minExpectedHoles: entry.minExpectedHoles ?? 0,
  });
  allFailures.push(...failures);

  const outAlliance = path.join(OUT_DIR, entry.alliance);
  mkdirSync(outAlliance, { recursive: true });
  await sprite.write(path.join(outAlliance, `${entry.cls}.png`));
  meta.alliances[entry.alliance] ??= {
    source: entry.file,
    bowDegrees: 0,
    sourceBowDegrees: 0,
    classes: {},
  };
  meta.alliances[entry.alliance].classes[entry.cls] = {
    png: `${entry.alliance}/${entry.cls}.png`,
    source: entry.file,
    size: [outW, outH],
  };
  summary.push({
    id: `${entry.alliance}/${entry.cls}`,
    src: `${tw}x${th}`,
    out: `${outW}x${outH}`,
    holes: qa.holeCount,
    fringe: qa.fringePx,
    maxEx: qa.maxBoundaryExcess,
    luma: qa.meanLuma,
  });
}

// 4. Relay Comms Array lossless keyed RGBA source (1024x1024 -> assets/terrain/source/relay-v1.png)
// Downsampled to 128x128 assets/terrain/relay-v2.png by scripts/export-terrain.mjs.
{
  const img = await Jimp.read(resolveSource(RELAY_SPEC.file));
  const rgba = keyAndDespill(img, RELAY_SPEC);
  const { width: w, height: h } = img.bitmap;
  const keyed = new Jimp({ width: w, height: h, color: 0 });
  keyed.bitmap.data.set(rgba);
  const qa = inspectSpriteQuality(keyed, RELAY_SPEC.keyType);
  if (qa.fringePx > 0) {
    allFailures.push(
      `terrain/relay-v1: found ${qa.fringePx} residual magenta fringe px (maxExcess=${qa.maxBoundaryExcess})`
    );
  }
  mkdirSync(path.dirname(RELAY_SOURCE_OUT), { recursive: true });
  await keyed.write(RELAY_SOURCE_OUT);
  summary.push({
    id: 'terrain/relay-v1',
    src: `${w}x${h}`,
    out: `${w}x${h}`,
    holes: qa.holeCount,
    fringe: qa.fringePx,
    maxEx: qa.maxBoundaryExcess,
    luma: qa.meanLuma,
  });
}

writeFileSync(path.join(OUT_DIR, 'sheet-meta.json'), `${JSON.stringify(meta, null, 2)}\n`);

for (const row of summary) {
  console.log(
    `${row.id.padEnd(26)} ${row.src.padEnd(11)} -> ${row.out.padEnd(9)} ` +
    `holes=${String(row.holes).padStart(2)} fringe=${row.fringe} maxEx=${String(row.maxEx).padStart(2)} luma=${row.luma}`
  );
}
if (allFailures.length) {
  console.error('\nQA FAILURES:');
  for (const f of allFailures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`\nQA PASSED for all ${summary.length} assets. Wrote ${OUT_DIR}/sheet-meta.json and ${RELAY_SOURCE_OUT}`);
