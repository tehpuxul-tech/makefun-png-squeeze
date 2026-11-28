// png-squeeze-01 entry: squeeze 1280x720 RGBA screenshots into the smallest
// lossless PNG. Pure JavaScript, Node built-ins only (node:zlib for the
// deflate/inflate calls, nothing else installed).
//
// How it wins against the fixed-paeth house baseline:
//   - it picks the cheapest colour form for each image: a palette (type 3)
//     when the image holds at most 256 colours, grey (type 0) or grey+alpha
//     (type 4) when every pixel is grey, RGB (type 2) when every pixel is
//     opaque, RGBA (type 6) otherwise; a single fully-transparent value
//     shared by every non-opaque pixel becomes a tRNS key instead of an
//     alpha channel;
//   - it picks each row's filter from the five PNG filters (None, Sub, Up,
//     Average, Paeth) by fixed choice, by the minimum-sum heuristic, by
//     fewest distinct byte pairs, or by per-row brute force (each filter
//     trial compressed after the 32 KiB already written);
//   - every candidate is screened with zlib level 6 and the winner is
//     written with the smallest of several zlib level 9 settings.
// Deterministic: no clock, no randomness, no environment reads; the same
// input always produces the same bytes.

import { deflateSync, inflateSync, constants } from 'node:zlib';

/** The zlib setting every candidate is screened with. */
const SCREEN = { level: 6, memLevel: 8 };
/** The zlib settings the winning filtered data is tried with; smallest wins. */
const FINAL_SETTINGS = [
  { level: 9, memLevel: 9 },
  { level: 9, memLevel: 8 },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 6, memLevel: 8 },
];
/** How many filtered bytes brute force keeps as dictionary context. */
const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs a row's trials at. */
const BRUTE_LEVEL = 4;

/* ------------------------------------------------------------------ */
/* CRC-32 (PNG's, ISO 3309)                                            */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/* ------------------------------------------------------------------ */
/* PNG reading (the entry's own decoder)                                 */
/* ------------------------------------------------------------------ */

/** Channels per pixel, by colour type, at bit depth 8. */
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Undo one filtered row: `row` holds the filter byte's payload, `prev` the row above (or null). */
function unfilterRow(type, row, prev, bpp, out) {
  for (let x = 0; x < row.length; x++) {
    const a = x >= bpp ? out[x - bpp] : 0;
    const b = prev !== null ? prev[x] : 0;
    const c = prev !== null && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else if (type === 4) pred = paeth(a, b, c);
    out[x] = (row[x] + pred) & 0xff;
  }
}

/**
 * Decode a PNG (bit depth 8, non-interlaced, colour type 0/2/3/4/6) into
 * RGBA pixels. Throws on anything the contest's decoder would not read.
 */
export function decodePng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('not a PNG');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let plte = null;
  let trns = null;
  const idat = [];
  let sawIend = false;
  while (at + 8 <= bytes.length) {
    const len =
      ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns the file');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const crc = view.getUint32(at + 8 + len);
    if (crc32(bytes, at + 4, at + 8 + len) !== crc) throw new Error(`bad CRC in ${type}`);
    if (type === 'IHDR') {
      if (at !== 8) throw new Error('IHDR is not first');
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error(`colour type ${colourType} not accepted`);
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
        throw new Error('compression, filter or interlace not accepted');
      }
    } else if (type === 'PLTE') {
      if (colourType !== 3) throw new Error('PLTE without colour type 3');
      if (len === 0 || len % 3 !== 0 || len > 768) throw new Error('bad PLTE');
      plte = data;
    } else if (type === 'tRNS') {
      if (colourType === 4 || colourType === 6) throw new Error('tRNS with an alpha channel');
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('IEND is not empty');
      sawIend = true;
      at += 12 + len;
      break;
    } else {
      throw new Error(`chunk ${type} not accepted`);
    }
    at += 12 + len;
  }
  if (!sawIend || at !== bytes.length) throw new Error('trailing bytes after IEND');
  if (colourType === 3 && plte === null) throw new Error('palette image without PLTE');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const total = idat.reduce((n, d) => n + d.length, 0);
  const stream = new Uint8Array(total);
  let off = 0;
  for (const d of idat) {
    stream.set(d, off);
    off += d.length;
  }
  const raw = inflateSync(stream);
  if (raw.length !== height * (stride + 1)) throw new Error('inflated size is not height rows');
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const ftype = raw[y * (stride + 1)];
    if (ftype > 4) throw new Error(`filter type ${ftype} not accepted`);
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    unfilterRow(ftype, row, y === 0 ? null : prev, bpp, cur);
    prev.set(cur);
    const d0 = y * width * 4;
    if (colourType === 6) {
      rgba.set(cur, d0);
    } else if (colourType === 2) {
      for (let x = 0, s = 0; x < width; x++, s += 3) {
        let a = 255;
        if (trns !== null && trns.length === 6) {
          const r = (trns[0] << 8) | trns[1];
          const g = (trns[2] << 8) | trns[3];
          const b = (trns[4] << 8) | trns[5];
          if (cur[s] === r && cur[s + 1] === g && cur[s + 2] === b) a = 0;
        }
        rgba[d0 + x * 4] = cur[s];
        rgba[d0 + x * 4 + 1] = cur[s + 1];
        rgba[d0 + x * 4 + 2] = cur[s + 2];
        rgba[d0 + x * 4 + 3] = a;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        let a = 255;
        if (trns !== null && trns.length === 2) {
          const g = (trns[0] << 8) | trns[1];
          if (cur[x] === g) a = 0;
        }
        rgba[d0 + x * 4] = cur[x];
        rgba[d0 + x * 4 + 1] = cur[x];
        rgba[d0 + x * 4 + 2] = cur[x];
        rgba[d0 + x * 4 + 3] = a;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0; x < width; x++, s += 2) {
        rgba[d0 + x * 4] = cur[s];
        rgba[d0 + x * 4 + 1] = cur[s];
        rgba[d0 + x * 4 + 2] = cur[s];
        rgba[d0 + x * 4 + 3] = cur[s + 1];
      }
    } else {
      // Colour type 3: indices into PLTE, alpha from tRNS where present.
      for (let x = 0; x < width; x++) {
        const idx = cur[x];
        if (idx * 3 + 2 >= plte.length) throw new Error('palette index past the palette');
        rgba[d0 + x * 4] = plte[idx * 3];
        rgba[d0 + x * 4 + 1] = plte[idx * 3 + 1];
        rgba[d0 + x * 4 + 2] = plte[idx * 3 + 2];
        rgba[d0 + x * 4 + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
      }
    }
  }
  return { width, height, rgba };
}

/* ------------------------------------------------------------------ */
/* PNG writing                                                           */
/* ------------------------------------------------------------------ */

function writeChunk(type, data, out, at) {
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(at, data.length);
  out[at + 4] = type.charCodeAt(0);
  out[at + 5] = type.charCodeAt(1);
  out[at + 6] = type.charCodeAt(2);
  out[at + 7] = type.charCodeAt(3);
  out.set(data, at + 8);
  view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
  return at + 12 + data.length;
}

/** A PNG file of `chunks`, each [type, data]: signature, then each chunk. */
export function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) at = writeChunk(type, data, out, at);
  return out;
}

/** IHDR's data: width, height, bit depth 8, the colour type, no interlace. */
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/* ------------------------------------------------------------------ */
/* Analysis: what the image holds                                        */
/* ------------------------------------------------------------------ */

/**
 * What the image holds: whether every pixel is opaque, whether every pixel
 * is grey, and its colours (as {rgba:[r,g,b,a], word, count}) when there
 * are at most 256 of them, else null. `word` is the colour's 32-bit key
 * built from its bytes, so it never depends on platform byte order.
 */
export function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      rgba: [(word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff],
      word,
      count,
    }));
  }
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey sample or RGB triple) the image
 * may key by tRNS instead of an alpha channel: every pixel opaque or that
 * exact value at alpha 0, and no opaque pixel of the same value.
 * Null when there is none.
 */
export function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey
      ? rgba[d]
      : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey
      ? rgba[d]
      : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Palette forms                                                         */
/* ------------------------------------------------------------------ */

/** A palette's entries in the order a trial writes them: transparent ones first, then by `order`. */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const tx = x.rgba[3] === 255 ? 1 : 0;
    const ty = y.rgba[3] === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

/** The palette form: { plte, trns, indices }. */
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns =
    transparent === 0
      ? null
      : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word =
      ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(word);
  }
  return { plte, trns, indices };
}

/* ------------------------------------------------------------------ */
/* Filtering                                                             */
/* ------------------------------------------------------------------ */

/** Write one row filtered by `type` into `out` (both of length `stride`). */
function filterRow(type, cur, prev, bpp, out) {
  for (let x = 0; x < cur.length; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev !== null ? prev[x] : 0;
    const c = prev !== null && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else if (type === 4) pred = paeth(a, b, c);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

/** The minimum-sum heuristic's cost of a filtered row: the sum of |signed byte|. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** The fewest-distinct-pairs heuristic's cost of a filtered row. */
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * The filtered data of `samples` (height rows of width x bpp), each row
 * behind its filter byte, by `choice`: a filter type (0-4) for every row,
 * or 'minsum', 'pairs' or 'brute' (per-row choice; brute force weighs each
 * filter by compressing the row after the 32 KiB already written).
 * The lower filter type wins every tie.
 */
export function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type].subarray(1), at + 1);
  }
  return raw;
}

/* ------------------------------------------------------------------ */
/* Forms and screening                                                   */
/* ------------------------------------------------------------------ */

/** The filter choices each form is screened with. */
const FILTERS = {
  palette: [0],
  paletteByLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};

/** The forms an image can be written in: each {colourType, bpp, samples, plte, trns, filters}. */
export function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters,
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) {
      trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: FILTERS.channels,
  });
  return forms;
}

/** The bytes a form's PLTE and tRNS chunks take in its file. */
const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) +
  (form.trns === null ? 0 : 12 + form.trns.length);

/**
 * The screen's winner for an image: its form, filter choice and filtered
 * data, screened by zlib level 6; the first on a tie.
 */
export function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, SCREEN).length + chunks;
      if (best === null || bytes < best.bytes) best = { form, choice, data, bytes };
    }
  }
  return best;
}

/** The PNG of an image of `form` whose IDAT holds the zlib stream `idat`. */
export function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** The entry's PNG for one image: the screen's winner, written with the smallest zlib setting. */
export function encodePng(rgba, width, height) {
  const best = screen(rgba, width, height);
  let zlibBest = null;
  for (const settings of FINAL_SETTINGS) {
    const z = deflateSync(best.data, settings);
    if (zlibBest === null || z.length < zlibBest.length) zlibBest = z;
  }
  return pngOfForm(width, height, best.form, zlibBest);
}
