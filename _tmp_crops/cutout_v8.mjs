import { execFileSync } from 'node:child_process';
import path from 'node:path';

const WORK_DIR = '_tmp_crops';

function getImageSize(filePath) {
  const out = execFileSync('identify', ['-format', '%w %h', filePath], { encoding: 'utf8' }).trim();
  const [w, h] = out.split(/\s+/).map(Number);
  return { w, h };
}

function readRgba(filePath) {
  const { w, h } = getImageSize(filePath);
  const buf = execFileSync('convert', [filePath, '-alpha', 'on', '-depth', '8', 'rgba:-'], {
    maxBuffer: 50 * 1024 * 1024,
  });
  return { w, h, data: new Uint8Array(buf) };
}

function writeRgbaPng(filePath, w, h, data) {
  execFileSync('convert', ['-size', `${w}x${h}`, '-depth', '8', 'rgba:-', filePath], {
    input: Buffer.from(data),
    maxBuffer: 50 * 1024 * 1024,
  });
}

function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1];
    const xj = poly[j][0], yj = poly[j][1];
    const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function keepLargestComponents(isFg, w, h, minArea = 2400) {
  const label = new Int32Array(w * h);
  let curLabel = 0;
  const areas = [0];
  const queue = [];

  for (let i = 0; i < w * h; i++) {
    if (!isFg[i] || label[i] !== 0) continue;
    curLabel++;
    let head = 0;
    queue.length = 0;
    queue.push(i);
    label[i] = curLabel;
    while (head < queue.length) {
      const idx = queue[head++];
      const x = idx % w;
      const y = (idx / w) | 0;
      if (x > 0 && isFg[idx - 1] && label[idx - 1] === 0) {
        label[idx - 1] = curLabel;
        queue.push(idx - 1);
      }
      if (x + 1 < w && isFg[idx + 1] && label[idx + 1] === 0) {
        label[idx + 1] = curLabel;
        queue.push(idx + 1);
      }
      if (y > 0 && isFg[idx - w] && label[idx - w] === 0) {
        label[idx - w] = curLabel;
        queue.push(idx - w);
      }
      if (y + 1 < h && isFg[idx + w] && label[idx + w] === 0) {
        label[idx + w] = curLabel;
        queue.push(idx + w);
      }
    }
    areas.push(queue.length);
  }

  for (let i = 0; i < w * h; i++) {
    const lbl = label[i];
    if (lbl === 0 || areas[lbl] < minArea) isFg[i] = 0;
  }
}

function extractCamera(rawPath, outPng, opts = {}) {
  const { w, h, data } = readRgba(rawPath);
  const isBg = new Uint8Array(w * h);
  const visited = new Uint8Array(w * h);

  const {
    pinkCameraSafe = false,
    margin = 14,
    forceBgBoxes = [],
    safePolys = [],
    extraBgPred = null,
    despike = true,
  } = opts;

  function inSafe(x, y) {
    for (const poly of safePolys) {
      if (pointInPoly(x, y, poly)) return true;
    }
    return false;
  }

  function inBoxes(x, y, boxes) {
    for (const [x0, y0, x1, y1] of boxes) {
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1) return true;
    }
    return false;
  }

  function looksLikeBg(idx, x, y) {
    if (x < margin || x >= w - margin || y < margin || y >= h - margin) return true;
    if (inBoxes(x, y, forceBgBoxes)) return true;
    if (extraBgPred && extraBgPred(x, y, data[idx * 4], data[idx * 4 + 1], data[idx * 4 + 2])) return true;
    if (inSafe(x, y)) return false;

    const r = data[idx * 4];
    const g = data[idx * 4 + 1];
    const b = data[idx * 4 + 2];
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const lum = r * 0.299 + g * 0.587 + b * 0.114;
    const sat = maxC - minC;

    // White sticker background + pale poster shadow
    if (minC >= 216 && lum >= 222 && sat <= 28) return true;
    if (lum >= 232 && sat <= 22) return true;

    // Pink poster backdrop & pink heart/ribbon decorations
    const isPinkPoster = r >= 186 && b >= 136 && r >= g + 7 && b >= g - 14 && lum >= 168;
    if (isPinkPoster) {
      if (!pinkCameraSafe) return true;
      if (minC >= 220 || lum >= 228 || (r >= 222 && r - g >= 24 && lum >= 184)) return true;
    }

    return false;
  }

  const queue = [];
  let head = 0;
  const trySeed = (x, y) => {
    if (x < 0 || x >= w || y < 0 || y >= h) return;
    const idx = y * w + x;
    if (visited[idx]) return;
    if (looksLikeBg(idx, x, y)) {
      visited[idx] = 1;
      isBg[idx] = 1;
      queue.push(idx);
    }
  };

  for (let x = 0; x < w; x++) {
    trySeed(x, 0);
    trySeed(x, h - 1);
  }
  for (let y = 0; y < h; y++) {
    trySeed(0, y);
    trySeed(w - 1, y);
  }
  for (const [x0, y0, x1, y1] of forceBgBoxes) {
    for (let y = Math.max(0, y0); y <= Math.min(h - 1, y1); y++) {
      for (let x = Math.max(0, x0); x <= Math.min(w - 1, x1); x++) {
        trySeed(x, y);
      }
    }
  }
  // Seed inside white/pink poster pockets outside safePolys
  for (let y = margin; y < h - margin; y++) {
    for (let x = margin; x < w - margin; x++) {
      if (inSafe(x, y)) continue;
      const idx = y * w + x;
      const r = data[idx * 4];
      const g = data[idx * 4 + 1];
      const b = data[idx * 4 + 2];
      const minC = Math.min(r, g, b);
      const sat = Math.max(r, g, b) - minC;
      if ((minC >= 238 && sat <= 12) || (!pinkCameraSafe && r >= 230 && r - g >= 16 && b >= 195)) {
        trySeed(x, y);
      }
    }
  }

  while (head < queue.length) {
    const idx = queue[head++];
    const x = idx % w;
    const y = (idx / w) | 0;
    if (x > 0 && !visited[idx - 1] && looksLikeBg(idx - 1, x - 1, y)) {
      visited[idx - 1] = 1;
      isBg[idx - 1] = 1;
      queue.push(idx - 1);
    }
    if (x + 1 < w && !visited[idx + 1] && looksLikeBg(idx + 1, x + 1, y)) {
      visited[idx + 1] = 1;
      isBg[idx + 1] = 1;
      queue.push(idx + 1);
    }
    if (y > 0 && !visited[idx - w] && looksLikeBg(idx - w, x, y - 1)) {
      visited[idx - w] = 1;
      isBg[idx - w] = 1;
      queue.push(idx - w);
    }
    if (y + 1 < h && !visited[idx + w] && looksLikeBg(idx + w, x, y + 1)) {
      visited[idx + w] = 1;
      isBg[idx + w] = 1;
      queue.push(idx + w);
    }
  }

  // Dilate background 2px ONLY into pale outer sticker edge pixels outside safePolys
  const bgExpanded = new Uint8Array(isBg);
  for (let pass = 0; pass < 2; pass++) {
    const prev = new Uint8Array(bgExpanded);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const idx = y * w + x;
        if (prev[idx] || inSafe(x, y)) continue;
        if (prev[idx - 1] || prev[idx + 1] || prev[idx - w] || prev[idx + w]) {
          const r = data[idx * 4];
          const g = data[idx * 4 + 1];
          const b = data[idx * 4 + 2];
          const minC = Math.min(r, g, b);
          const lum = r * 0.299 + g * 0.587 + b * 0.114;
          const sat = Math.max(r, g, b) - minC;
          if ((lum >= 208 && sat <= 24) || (!pinkCameraSafe && r >= 190 && r - g >= 10 && lum >= 178)) {
            bgExpanded[idx] = 1;
          }
        }
      }
    }
  }

  let isFg = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) isFg[i] = bgExpanded[i] ? 0 : 1;

  for (let pass = 0; pass < 2; pass++) {
    const filledFg = new Uint8Array(isFg);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const idx = y * w + x;
        if (!isFg[idx]) {
          let fgN = 0;
          if (isFg[idx - 1]) fgN++;
          if (isFg[idx + 1]) fgN++;
          if (isFg[idx - w]) fgN++;
          if (isFg[idx + w]) fgN++;
          if (fgN >= 3) filledFg[idx] = 1;
        }
      }
    }
    isFg = filledFg;
  }

  if (despike) {
    for (let pass = 0; pass < 2; pass++) {
      const cleaned = new Uint8Array(isFg);
      for (let y = 2; y < h - 2; y++) {
        for (let x = 2; x < w - 2; x++) {
          const idx = y * w + x;
          if (!isFg[idx] || inSafe(x, y)) continue;
          let cnt = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (isFg[(y + dy) * w + (x + dx)]) cnt++;
            }
          }
          if (cnt <= 4) cleaned[idx] = 0;
        }
      }
      isFg = cleaned;
    }
  }

  keepLargestComponents(isFg, w, h, 2800);

  const alpha = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) alpha[i] = isFg[i] ? 255 : 0;

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      if (alpha[idx] === 0 || inSafe(x, y)) continue;
      let zeroN = 0;
      if (alpha[idx - 1] === 0) zeroN++;
      if (alpha[idx + 1] === 0) zeroN++;
      if (alpha[idx - w] === 0) zeroN++;
      if (alpha[idx + w] === 0) zeroN++;
      if (zeroN > 0) {
        const r = data[idx * 4];
        const g = data[idx * 4 + 1];
        const b = data[idx * 4 + 2];
        const lum = r * 0.299 + g * 0.587 + b * 0.114;
        if (lum >= 218 || (r > g + 16 && lum >= 190)) {
          alpha[idx] = zeroN >= 2 ? 40 : 140;
        }
      }
    }
  }

  for (let i = 0; i < w * h; i++) data[i * 4 + 3] = alpha[i];

  writeRgbaPng(outPng, w, h, data);
  execFileSync('convert', [outPng, '-trim', '+repage', outPng]);
}

function recolorShellToBlack115(bluePng, outBlackPng) {
  const { w, h, data } = readRgba(bluePng);
  for (let i = 0; i < w * h; i++) {
    if (data[i * 4 + 3] === 0) continue;
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    if (b - r > 22 && b > 52) {
      const lum = r * 0.25 + g * 0.45 + b * 0.30;
      const gray = Math.max(24, Math.min(136, Math.round(lum * 0.62 + 8)));
      data[i * 4] = gray;
      data[i * 4 + 1] = gray + 1;
      data[i * 4 + 2] = gray + 4;
    }
  }
  writeRgbaPng(outBlackPng, w, h, data);
}

function recolorShellToIceBlue80(pinkPng, outIceBluePng) {
  const { w, h, data } = readRgba(pinkPng);
  // Protect the circular silver lens barrel (centered around 64% X, 57% Y with radius ~29% height)
  const cx = w * 0.64;
  const cy = h * 0.56;
  const lensR2 = Math.pow(h * 0.34, 2);

  for (let i = 0; i < w * h; i++) {
    if (data[i * 4 + 3] === 0) continue;
    const x = i % w;
    const y = (i / w) | 0;
    const dx = x - cx;
    const dy = y - cy;
    // Keep lens barrel & flash strictly untouched natural silver/black!
    if (dx * dx + dy * dy < lensR2) continue;
    if (x > w * 0.72 && y < h * 0.26) continue;

    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    if (r >= g && r - b >= 2 && r < 240) {
      data[i * 4] = Math.max(45, Math.min(212, Math.round(r * 0.72)));
      data[i * 4 + 1] = Math.max(55, Math.min(222, Math.round(g * 0.96 + 10)));
      data[i * 4 + 2] = Math.max(70, Math.min(242, Math.round(b * 1.15 + 16)));
    }
  }
  writeRgbaPng(outIceBluePng, w, h, data);
}

function recolorShellToChampagne470(silverPng, out470Png) {
  const { w, h, data } = readRgba(silverPng);
  for (let i = 0; i < w * h; i++) {
    if (data[i * 4 + 3] === 0) continue;
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const lum = r * 0.299 + g * 0.587 + b * 0.114;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    if (sat < 30 && lum > 60 && lum < 225) {
      data[i * 4] = Math.min(245, Math.round(r * 1.03));
      data[i * 4 + 1] = Math.round(g * 0.96);
      data[i * 4 + 2] = Math.round(b * 0.97);
    }
  }
  writeRgbaPng(out470Png, w, h, data);
}

// Tilted safe quads inset ~5px inside each real camera's actual 4 corners!
// (Matches the exact tilt angle of each raw_*.png so zero white triangle corners ever fall inside!)
const singleSpecs = [
  {
    id: 'a2400_is',
    src: 'raw_a2400.png',
    pinkCameraSafe: false,
    margin: 14,
    forceBgBoxes: [[0, 0, 220, 18], [190, 0, 220, 120]],
    safePolys: [[[48, 30], [186, 36], [176, 232], [38, 224]]],
    rotate: -93.5,
  },
  {
    id: 'ixy_430f',
    src: 'raw_ixy430f.png',
    pinkCameraSafe: true,
    margin: 14,
    forceBgBoxes: [[0, 0, 205, 18]],
    // Exact tilted pink IXY 430F body quad (covers top-right bright glare corner cleanly!)
    safePolys: [[[42, 28], [156, 36], [142, 224], [28, 214]]],
    rotate: -94,
  },
  {
    id: 'ixy_25_is',
    src: 'raw_ixy25.png',
    pinkCameraSafe: false,
    margin: 14,
    forceBgBoxes: [[0, 0, 215, 22], [186, 0, 215, 265]],
    // Exact tilted silver IXY 25 IS quad
    safePolys: [[[46, 36], [166, 44], [152, 230], [32, 220]]],
    rotate: -94,
  },
  {
    id: 'ixus_900_ti',
    src: 'raw_ixus900.png',
    pinkCameraSafe: false,
    margin: 14,
    forceBgBoxes: [[0, 0, 220, 22], [190, 0, 220, 265]],
    // Exact IXUS 900 Ti quad
    safePolys: [[[44, 34], [168, 34], [166, 228], [42, 228]]],
    rotate: -90,
  },
  {
    id: 'ixus_750_is',
    src: 'raw_750.png',
    pinkCameraSafe: false,
    margin: 14,
    forceBgBoxes: [[0, 0, 225, 22], [0, 160, 22, 230]],
    // Exact tilted silver IXUS 750 quad
    safePolys: [[[48, 36], [174, 44], [160, 234], [36, 224]]],
    rotate: -93,
  },
  {
    id: 'ixus_970_is',
    src: 'raw_ixus970.png',
    pinkCameraSafe: false,
    margin: 14,
    forceBgBoxes: [[0, 0, 220, 22], [142, 212, 220, 268]],
    // Exact tilted silver IXUS 970 IS quad
    safePolys: [[[44, 32], [164, 42], [148, 228], [30, 218]]],
    rotate: -95,
  },
  {
    id: 'ixus_950_is',
    src: 'raw_950.png',
    pinkCameraSafe: false,
    margin: 14,
    forceBgBoxes: [[0, 0, 220, 22], [190, 0, 220, 268], [0, 140, 26, 220]],
    // Exact silver IXUS 950 IS quad
    safePolys: [[[44, 32], [168, 34], [164, 228], [42, 228]]],
    rotate: -90.5,
  },
  {
    id: 'a495',
    src: 'raw_a495.png',
    pinkCameraSafe: false,
    margin: 14,
    forceBgBoxes: [[0, 0, 225, 22]],
    safePolys: [[[48, 34], [186, 40], [174, 232], [36, 222]]],
    rotate: -94,
  },
];

const horizMap = {};

for (const s of singleSpecs) {
  const rawPath = path.join(WORK_DIR, s.src);
  const cutPath = path.join(WORK_DIR, `v8_cut_${s.id}.png`);
  extractCamera(rawPath, cutPath, s);

  const horizPath = path.join(WORK_DIR, `v8_horiz_${s.id}.png`);
  execFileSync('convert', [
    cutPath,
    '-background', 'none',
    '-rotate', String(s.rotate),
    '-trim', '+repage',
    horizPath,
  ]);
  horizMap[s.id] = horizPath;
}

// IXUS 115 HS separated: whole Blue + whole Black
{
  const blueCut = path.join(WORK_DIR, 'v8_cut_ixus_115_blue.png');
  extractCamera(path.join(WORK_DIR, 'raw_ixus115.png'), blueCut, {
    pinkCameraSafe: false,
    margin: 12,
    despike: true,
    forceBgBoxes: [[0, 0, 295, 16], [174, 0, 295, 270]],
    extraBgPred: (x, y, r, g, b) => {
      const cutX = 132 + (y / 270) * 44;
      if (x > cutX) return true;
      if (x > cutX - 18 && b - r < 18 && Math.max(r, g, b) < 175) return true;
      return false;
    },
  });
  const blueHoriz = path.join(WORK_DIR, 'v8_horiz_ixus_115_blue.png');
  execFileSync('convert', [blueCut, '-background', 'none', '-rotate', '-77', '-trim', '+repage', blueHoriz]);
  horizMap['ixus_115_blue'] = blueHoriz;

  const blackHoriz = path.join(WORK_DIR, 'v8_horiz_ixus_115_black.png');
  recolorShellToBlack115(blueHoriz, blackHoriz);
  horizMap['ixus_115_black'] = blackHoriz;
}

// IXUS 80 IS separated: whole Pink + whole Ice Blue
{
  const pinkCut = path.join(WORK_DIR, 'v8_cut_ixus_80_pink.png');
  extractCamera(path.join(WORK_DIR, 'raw_ixus80.png'), pinkCut, {
    pinkCameraSafe: true,
    margin: 12,
    despike: true,
    forceBgBoxes: [[0, 0, 285, 16], [154, 0, 285, 265], [0, 110, 20, 185]],
    // Exact tilted pink IXUS 80 quad
    safePolys: [[[24, 34], [124, 28], [136, 224], [36, 232]]],
    extraBgPred: (x, y, r, g, b) => {
      const cutX = 128 + (y / 265) * 18;
      if (x > cutX) return true;
      if (x > cutX - 10 && b > r + 8) return true;
      return false;
    },
  });
  const pinkHoriz = path.join(WORK_DIR, 'v8_horiz_ixus_80_pink.png');
  execFileSync('convert', [pinkCut, '-background', 'none', '-rotate', '-87', '-trim', '+repage', pinkHoriz]);
  horizMap['ixus_80_pink'] = pinkHoriz;

  const iceBlueHoriz = path.join(WORK_DIR, 'v8_horiz_ixus_80_blue.png');
  recolorShellToIceBlue80(pinkHoriz, iceBlueHoriz);
  horizMap['ixus_80_blue'] = iceBlueHoriz;
}

// IXUS 470 F clean real Canon IXUS champagne-silver
{
  const ixus470Horiz = path.join(WORK_DIR, 'v8_horiz_ixus_470_f.png');
  recolorShellToChampagne470(horizMap['ixus_950_is'], ixus470Horiz);
  horizMap['ixus_470_f'] = ixus470Horiz;
}

// Unified clean studio background for EVERY camera (#FFFDFE -> #F5E5EC)
const studioBg = path.join(WORK_DIR, 'v8_studio_bg_800x500.png');
execFileSync('convert', [
  '-size', '800x500',
  'radial-gradient:#FFFDFE-#F5E5EC',
  studioBg,
]);

const orderedKeys = [
  'ixy_430f',
  'a2400_is',
  'ixy_25_is',
  'ixus_115_blue',
  'ixus_115_black',
  'ixus_80_pink',
  'ixus_80_blue',
  'ixus_900_ti',
  'ixus_750_is',
  'ixus_970_is',
  'ixus_950_is',
  'a495',
];

const finalImgs = [];
for (const key of orderedKeys) {
  const outJpg = path.join(WORK_DIR, `v8_studio_${key}.jpg`);
  execFileSync('convert', [
    studioBg,
    '(', horizMap[key], '-filter', 'Lanczos', '-resize', '540x340', '-unsharp', '0x0.5+0.5+0.02',
      '(', '+clone', '-background', '#4A2B36', '-shadow', '28x14+0+16', ')',
      '+swap', '-background', 'none', '-layers', 'merge', '+repage',
    ')',
    '-gravity', 'center', '-geometry', '+0+4', '-composite',
    '-quality', '94',
    outJpg,
  ]);
  finalImgs.push(outJpg);
}

execFileSync('convert', [
  studioBg,
  '(', horizMap['ixus_470_f'], '-filter', 'Lanczos', '-resize', '540x340', '-unsharp', '0x0.5+0.5+0.02',
    '(', '+clone', '-background', '#4A2B36', '-shadow', '28x14+0+16', ')',
    '+swap', '-background', 'none', '-layers', 'merge', '+repage',
  ')',
  '-gravity', 'center', '-geometry', '+0+4', '-composite',
  '-quality', '94',
  path.join(WORK_DIR, 'v8_studio_ixus_470_f.jpg'),
]);

// Hero 12-camera showcase on the EXACT same clean studio background (1280x720)
const heroBg = path.join(WORK_DIR, 'v8_hero_bg_1280x720.png');
execFileSync('convert', [
  '-size', '1280x720',
  'radial-gradient:#FFFDFE-#F5E5EC',
  heroBg,
]);

const heroArgs = [heroBg];
for (let i = 0; i < 12; i++) {
  const row = Math.floor(i / 4);
  const col = i % 4;
  const x = 90 + col * 284;
  const y = 62 + row * 214;
  const p = horizMap[orderedKeys[i]];
  heroArgs.push(
    '(', p, '-filter', 'Lanczos', '-resize', '238x156', '-unsharp', '0x0.5+0.5+0.02',
      '(', '+clone', '-background', '#4A2B36', '-shadow', '24x10+0+12', ')',
      '+swap', '-background', 'none', '-layers', 'merge', '+repage',
    ')',
    '-geometry', `+${x}+${y}`, '-composite'
  );
}
heroArgs.push('-quality', '94', path.join(WORK_DIR, 'v8_hero_12cams.jpg'));
execFileSync('convert', heroArgs);

execFileSync('montage', [
  ...finalImgs,
  '-tile', '4x3',
  '-geometry', '320x200+8+8',
  path.join(WORK_DIR, 'v8_sheet_12cams.jpg'),
]);
console.log('V8_DONE');
