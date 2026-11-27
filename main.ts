// png-squeeze-01 — make.fun bounty entry (v4).
//
// Squeezes 1280x720 RGBA screenshots into the smallest lossless PNG it can
// find within a fixed work budget:
//   1. Screen colour forms (palette / grey / RGB / with alpha) and per-row
//      PNG filters, weighing every candidate with a real zlib level-6
//      deflate; the winner is re-compressed at level 9, level 6 and the
//      filtered strategy, keeping the smallest stream.
//   2. For larger streams, a second pass replaces the zlib stream with an
//      own optimal-parsing deflate (hash-chain LZ77 + dynamic-programming
//      parse + per-block dynamic Huffman), kept only when it inflates back
//      to exactly the same bytes and is strictly smaller.
// Everything is written from scratch in this file: PNG decode, analysis,
// filtering, CRC-32, the PNG writer, and the optimal deflate. Built-in node
// modules only, no network, no installs.
//
// Determinism: the work is fixed by the image contents only. No clock, no
// environment value and no randomness influences any byte of the output, so
// two runs on the same input are byte-identical.
//
// Usage (local test):
//   MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=work/out node main.ts
// In the grading container it reads /input/<id>/image.png and writes
// /output/<id>/image.png.

import { constants, deflateSync, inflateSync } from 'node:zlib';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- CRC-32 --
// PNG's CRC-32 (ISO 3309, polynomial 0xEDB88320), table built once at load.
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

// ------------------------------------------------------------- PNG decode --
// The Paeth predictor (PNG filter 4).
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Undo one image's row filtering: raw holds a filter byte + stride samples
// per row. Returns the plain samples (width*bpp per row).
function unfilter(raw, width, height, bpp) {
  const stride = width * bpp;
  const out = new Uint8Array(height * stride);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const type = raw[src++];
    const row = out.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : out.subarray((y - 1) * stride, y * stride);
    const cur = raw.subarray(src, src + stride);
    src += stride;
    if (type === 0) {
      row.set(cur);
    } else if (type === 1) {
      for (let i = 0; i < stride; i++) row[i] = (cur[i] + (i >= bpp ? row[i - bpp] : 0)) & 0xff;
    } else if (type === 2) {
      for (let i = 0; i < stride; i++) row[i] = (cur[i] + (prev === null ? 0 : prev[i])) & 0xff;
    } else if (type === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        const b = prev === null ? 0 : prev[i];
        row[i] = (cur[i] + ((a + b) >> 1)) & 0xff;
      }
    } else if (type === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        const b = prev === null ? 0 : prev[i];
        const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
        row[i] = (cur[i] + paeth(a, b, c)) & 0xff;
      }
    } else {
      throw new Error(`unknown PNG filter ${type} on row ${y}`);
    }
  }
  return out;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// Decode a PNG (bit depth 8, non-interlaced) to RGBA. Only the chunk types
// the contest accepts are read; anything else is an error.
function decodePng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let plte = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    if (at + 12 > bytes.length) throw new Error('truncated chunk header');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (at + 12 + len > bytes.length) throw new Error(`chunk ${type} overruns file`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      header = {
        width: view.getUint32(at + 8),
        height: view.getUint32(at + 12),
        depth: data[8],
        colourType: data[9],
      };
      if (header.depth !== 8) throw new Error(`bit depth ${header.depth}, not 8`);
      if (!(header.colourType in CHANNELS)) throw new Error(`colour type ${header.colourType}`);
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    } else {
      throw new Error(`unsupported chunk ${type}`);
    }
    at += 12 + len;
  }
  if (header === null) throw new Error('no IHDR');
  if (idat.length === 0) throw new Error('no IDAT');
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const samples = unfilter(raw, width, height, bpp);
  // Convert the samples to RGBA, honouring PLTE / tRNS exactly.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns !== null ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1;
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = key >= 0 && samples[s] === (key >> 16) && samples[s + 1] === ((key >> 8) & 0xff) && samples[s + 2] === (key & 0xff) ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns !== null ? trns[1] : -1;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = key >= 0 && g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    if (plte === null) throw new Error('palette image without PLTE');
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i] * 3;
      rgba[d] = plte[idx];
      rgba[d + 1] = plte[idx + 1];
      rgba[d + 2] = plte[idx + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// --------------------------------------------------------------- analysis --
// What an image holds: whether every pixel is opaque, whether every pixel
// is grey (R=G=B), and its distinct colours with counts when there are at
// most 256 of them (null otherwise). Fully-transparent pixels keep their RGB
// exactly: they are ordinary colours here, never normalised away.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const words = new DataView(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const w = words.getUint32(d, true);
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(w, { count: 1, r: rgba[d], g: rgba[d + 1], b: rgba[d + 2], a: rgba[d + 3] });
      } else {
        k.count++;
      }
    }
  }
  const colours = many ? null : [...counts.entries()].map(([word, c]) => ({ word, ...c }));
  return { opaque, grey, colours };
}

// The one fully-transparent value (a grey sample, or an RGB triple) the
// image may key by tRNS instead of carrying an alpha channel: every
// non-opaque pixel is exactly that value at alpha 0, and no opaque pixel
// uses the value. Null when there is no such key.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in a channel colour type (0 grey, 2 RGB, 4 grey+alpha).
// Colour type 6 (RGBA) already is the samples: return the RGBA as-is.
function samplesOf(rgba, ct) {
  if (ct === 6) return rgba;
  const n = rgba.length >>> 2;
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

// ------------------------------------------------------------------ forms --
// A palette form: { plte, trns, indices }. Transparent entries come first
// (lowest alpha first) so tRNS stays short; the rest are ordered by count
// (most used first) or by luminance. Two orders are screened because neither
// wins on every image.
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const words = new DataView(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words.getUint32(i * 4, true));
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// Every form an image can be written in, in screen order. A palette applies
// whenever there are at most 256 colours; a grey image also gets its channel
// form (type 0/4) to compete with the palette. Otherwise one channel form:
// grey (0/4) or RGB (2/6), with a tRNS key instead of an alpha channel when
// the image allows it.
function formsOf(rgba) {
  const info = analyse(rgba);
  const forms = [];
  if (info.colours !== null) {
    forms.push({ ...paletteForm(rgba, info.colours, 'count'), filters: [0, 'minsum', 'pairs', 'brute'] });
    forms.push({ ...paletteForm(rgba, info.colours, 'luminance'), filters: [0, 'minsum', 'pairs', 'brute'] });
    if (!info.grey) return forms;
  }
  const key = info.opaque ? null : transparentKey(rgba, info.grey);
  let ct;
  let trns = null;
  if (info.grey) {
    ct = info.opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = info.opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  forms.push({
    colourType: ct,
    bpp: { 0: 1, 2: 3, 4: 2, 6: 4 }[ct],
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------- filters --
// Filter one row (cur, stride samples, bpp bytes a pixel, prev the row
// above or null) by `type` into out.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// Sum of a filtered row's bytes read as signed values (-128..127), absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct pairs of neighbouring bytes a filtered row holds.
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

// The raw data of an image of `samples` (height rows of width*bpp samples),
// each row behind its filter byte, by `choice`: a fixed filter 0-4 for every
// row, or 'minsum' (per row, least signed sum), 'pairs' (per row, fewest
// distinct adjacent byte pairs) or 'brute' (per row, the filter whose row
// deflates smallest at level 4, with the previous 32 KiB of raw data as its
// dictionary). Ties go to the lower filter type. `raw` is a reusable buffer.
function buildFiltered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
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
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trial[t].subarray(1));
      } else if (choice === 'pairs') {
        cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      } else {
        // brute: deflate this row after the 32 KiB already written.
        const before = raw.subarray(Math.max(0, at - 32768), at);
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: 4, memLevel: 9 }
            : { level: 4, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ----------------------------------------------------------------- screen --
// Weigh every form and filter choice by its real zlib level-6 stream plus
// its PLTE/tRNS chunk bytes; keep the smallest, the first on a tie. Level 6
// ranks the choices the same as level 9 on this data (verified on the
// practice set: identical winners) and is much faster to screen with. A
// loser's buffer is reused for the next candidate of the same size, so the
// screen does not churn the allocator.
const Z6 = { level: 6, memLevel: 8 };
const Z9 = { level: 9, memLevel: 9 };

function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const extra = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of form.filters) {
      const data = buildFiltered(
        form.samples,
        width,
        height,
        form.bpp,
        choice,
        spare !== null && spare.length === size ? spare : new Uint8Array(size),
      );
      spare = null;
      const zlib = deflateSync(data, Z6);
      const bytes = zlib.length + extra;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, zlib, bytes, extra };
      } else {
        spare = data;
      }
    }
  }
  // Re-compress the winner's filtered data with the near-best zlib settings.
  // Level 9 wins almost always, but level 6 and the filtered strategy each
  // win on some images (measured on the practice set). Keep whichever stream
  // is smallest; the filtered data is unchanged.
  for (const opts of [Z9, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }]) {
    const z = deflateSync(best.data, opts);
    if (z.length < best.zlib.length) best = { ...best, zlib: z, bytes: z.length + best.extra };
  }
  return best;
}

// ------------------------------------------------------- optimal deflate --
// Own optimal-parsing DEFLATE (zopfli-style, simplified): hash-chain LZ77
// match finding, a dynamic-programming optimal parse whose cost model is
// refined once from the first parse's frequencies, and per-block dynamic
// Huffman tables. Used only as a second pass on the screen winner's
// filtered data, and only kept when it inflates back to exactly the same
// bytes and is strictly smaller than the zlib stream.
//
// DEFLATE length / distance code tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Length symbol / extra-bit count for every length 3..258. (Uint16: the
// symbols run 257..285 and do not fit in a byte.)
const LEN_SYM = new Uint16Array(259);
const LEN_EXT = new Uint8Array(259);
for (let s = 0; s < 29; s++) {
  const span = s === 28 ? 1 : LEN_BASE[s + 1] - LEN_BASE[s];
  for (let k = 0; k < span; k++) {
    LEN_SYM[LEN_BASE[s] + k] = 257 + s;
    LEN_EXT[LEN_BASE[s] + k] = LEN_EXTRA[s];
  }
}
// Distance symbol / extra-bit count for every distance 1..32768.
const DIST_SYM = new Uint16Array(32769);
const DIST_EXT = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  const span = s === 29 ? 32768 - DIST_BASE[s] + 1 : DIST_BASE[s + 1] - DIST_BASE[s];
  for (let k = 0; k < span; k++) {
    DIST_SYM[DIST_BASE[s] + k] = s;
    DIST_EXT[DIST_BASE[s] + k] = DIST_EXTRA[s];
  }
}
// Lengths where the length symbol changes (first length of each code), plus 258.
const LEN_STEPS = [];
for (let l = 3; l <= 258; l++) if (l === 3 || LEN_SYM[l] !== LEN_SYM[l - 1]) LEN_STEPS.push(l);

// Fixed-Huffman code lengths (RFC 1951), used as the first cost model.
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(32).fill(5);

// Bit writer: bits pack LSB-first into bytes; Huffman codes are written
// bit-reversed so they read MSB-first, as DEFLATE requires.
class BitWriter {
  constructor() {
    this.out = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(value, count) {
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.out.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) {
      this.out.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  bytes() {
    return Uint8Array.from(this.out);
  }
}

// Reverse the low `count` bits of value (Huffman codes emit MSB-first).
function reverseBits(value, count) {
  let r = 0;
  for (let i = 0; i < count; i++) {
    r = (r << 1) | (value & 1);
    value >>>= 1;
  }
  return r;
}

// Length-limited Huffman code lengths from symbol frequencies (maxBits).
// Returns a Uint8Array of lengths, 0 for unused symbols. Guarantees at
// least two codes when any frequency is nonzero (a lone code is padded
// with a dummy symbol, as a single-code table is fragile across decoders).
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let used = 0;
  let only = -1;
  for (let i = 0; i < n; i++) {
    if (freq[i] > 0) {
      used++;
      only = i;
    }
  }
  if (used === 0) return lengths;
  if (used === 1) {
    let dummy = only === 0 ? 1 : 0;
    while (dummy < n && freq[dummy] > 0) dummy++;
    if (dummy >= n) dummy = only === 0 ? 1 : 0;
    lengths[only] = 1;
    lengths[dummy] = 1;
    return lengths;
  }
  // Build a Huffman tree with a binary heap of node ids (leaves 0..n-1,
  // internal nodes n..). Ties break by the smaller id, so the result is
  // deterministic.
  const maxNodes = 2 * n;
  const weight = new Float64Array(maxNodes);
  const left = new Int32Array(maxNodes);
  const right = new Int32Array(maxNodes);
  const depth = new Int32Array(maxNodes);
  for (let i = 0; i < n; i++) weight[i] = freq[i];
  const heap = [];
  const less = (a, b) => weight[a] < weight[b] || (weight[a] === weight[b] && a < b);
  const push = (id) => {
    heap.push(id);
    let c = heap.length - 1;
    while (c > 0) {
      const p = (c - 1) >> 1;
      if (!less(heap[c], heap[p])) break;
      [heap[c], heap[p]] = [heap[p], heap[c]];
      c = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let p = 0;
      for (;;) {
        const l = p * 2 + 1;
        const r = l + 1;
        let m = p;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === p) break;
        [heap[p], heap[m]] = [heap[m], heap[p]];
        p = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freq[i] > 0) push(i);
  let nodes = n;
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    weight[nodes] = weight[a] + weight[b];
    left[nodes] = a;
    right[nodes] = b;
    push(nodes);
    nodes++;
  }
  const root = pop();
  const stack = [root];
  depth[root] = 0;
  while (stack.length > 0) {
    const id = stack.pop();
    if (id < n) {
      lengths[id] = depth[id];
    } else {
      depth[left[id]] = depth[id] + 1;
      depth[right[id]] = depth[id] + 1;
      stack.push(left[id], right[id]);
    }
  }
  // Limit lengths to maxBits (zlib's overflow redistribution): codes longer
  // than maxBits are counted AT maxBits (capped), and the excess is folded
  // back down by moving leaves, keeping the symbol count exact; then the
  // shortest lengths go to the most frequent symbols. (Bucketing the long
  // codes anywhere else loses symbols from the count and leaves the code
  // incomplete.)
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  if (maxLen > maxBits) {
    const blCount = new Int32Array(maxBits + 2);
    let overflow = 0;
    for (let i = 0; i < n; i++) {
      if (lengths[i] === 0) continue;
      if (lengths[i] > maxBits) overflow++;
      blCount[Math.min(lengths[i], maxBits)]++;
    }
    while (overflow > 0) {
      let bits = maxBits - 1;
      while (bits > 0 && blCount[bits] === 0) bits--;
      if (bits === 0) break; // cannot happen for a real Huffman tree
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    }
    const order = [];
    for (let i = 0; i < n; i++) if (freq[i] > 0) order.push(i);
    order.sort((a, b) => freq[b] - freq[a] || a - b);
    lengths.fill(0);
    let at = 0;
    for (let bits = 1; bits <= maxBits; bits++) {
      for (let k = 0; k < blCount[bits]; k++) lengths[order[at++]] = bits;
    }
  }
  return lengths;
}

// Canonical Huffman codes from code lengths: { codes, lengths }.
function codesFromLengths(lengths) {
  const maxBits = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return { codes, lengths };
}

// For every position, the longest match within the 32 KiB window, found by
// 3-byte hash chains. Returns { bestLen, bestDist } (Uint16Arrays).
function findMatches(data, maxChain) {
  const n = data.length;
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint16Array(n);
  if (n < 4) return { bestLen, bestDist };
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hashAt = (i) => ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0xffff;
  let prevBest = 0;
  for (let i = 0; i <= n - 3; i++) {
    const h = hashAt(i);
    let cand = head[h];
    prev[i] = cand;
    head[h] = i;
    const limit = i > 32768 ? i - 32768 : 0;
    // Chain budget shrinks once the previous position already matched well.
    const chain = prevBest >= 32 ? maxChain >> 2 : prevBest >= 8 ? maxChain >> 1 : maxChain;
    let best = 0;
    let bestD = 0;
    const maxLen = Math.min(258, n - i);
    let steps = 0;
    while (cand >= limit && steps < chain) {
      steps++;
      // Quick reject: if the byte at offset `best` differs, this candidate
      // cannot beat the current best length. (It only filters; a candidate
      // that passes still gets its true length measured from offset 0,
      // because matching at offset `best` alone does not prove the bytes
      // before it match.)
      if (best > 0 && data[cand + best] !== data[i + best]) {
        cand = prev[cand];
        continue;
      }
      let len = 0;
      while (len < maxLen && data[cand + len] === data[i + len]) len++;
      if (len > best) {
        best = len;
        bestD = i - cand;
        if (best >= 128) break; // nice enough; stop searching
      }
      cand = prev[cand];
    }
    bestLen[i] = best;
    bestDist[i] = bestD;
    prevBest = best;
  }
  return { bestLen, bestDist };
}

// Dynamic-programming parse: dp[i] is the cheapest bit cost of encoding
// data[0..i). At each position the options are one literal, or a match of
// any length that starts a new length code (plus the longest length).
// Returns tokens as flat arrays: isMatch (0/1), value (literal byte or
// match length), dist (match distance or 0), plus the token count.
function optimalParse(data, bestLen, bestDist, litLen, distLen) {
  const n = data.length;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litLen[LEN_SYM[l]] + LEN_EXT[l];
  const dp = new Float64Array(n + 1).fill(Infinity);
  const parent = new Int32Array(n + 1);
  const tokLen = new Uint16Array(n + 1); // token length ending at i (1 = literal)
  const tokDist = new Uint16Array(n + 1);
  dp[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base === Infinity) continue;
    const litCost = base + litLen[data[i]];
    if (litCost < dp[i + 1]) {
      dp[i + 1] = litCost;
      parent[i + 1] = i;
      tokLen[i + 1] = 1;
      tokDist[i + 1] = 0;
    }
    const ml = bestLen[i];
    if (ml >= 3) {
      const d = bestDist[i];
      const dcost = distLen[DIST_SYM[d]] + DIST_EXT[d];
      for (const step of LEN_STEPS) {
        if (step > ml) break;
        const c = base + lenCost[step] + dcost;
        if (c < dp[i + step]) {
          dp[i + step] = c;
          parent[i + step] = i;
          tokLen[i + step] = step;
          tokDist[i + step] = d;
        }
      }
      if (ml !== 258) {
        const c = base + lenCost[ml] + dcost;
        if (c < dp[i + ml]) {
          dp[i + ml] = c;
          parent[i + ml] = i;
          tokLen[i + ml] = ml;
          tokDist[i + ml] = d;
        }
      }
    }
  }
  let count = 0;
  for (let i = n; i > 0; i = parent[i]) count++;
  const isMatch = new Uint8Array(count);
  const value = new Uint16Array(count);
  const dist = new Uint16Array(count);
  let idx = count - 1;
  for (let i = n; i > 0; i = parent[i]) {
    const L = tokLen[i];
    if (L === 1) {
      isMatch[idx] = 0;
      value[idx] = data[i - 1];
      dist[idx] = 0;
    } else {
      isMatch[idx] = 1;
      value[idx] = L;
      dist[idx] = tokDist[i];
    }
    idx--;
  }
  return { isMatch, value, dist, count };
}

// Frequencies of the literal/length and distance symbols a token list uses.
function tokenFrequencies(tok) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  for (let i = 0; i < tok.count; i++) {
    if (tok.isMatch[i]) {
      litFreq[LEN_SYM[tok.value[i]]]++;
      distFreq[DIST_SYM[tok.dist[i]]]++;
    } else {
      litFreq[tok.value[i]]++;
    }
  }
  litFreq[256]++; // end of block, always present
  return { litFreq, distFreq };
}

// RLE-encode the concatenated literal/length + distance code lengths into
// code-length-code symbols: returns { symbols, extra } parallel arrays.
function rleCodeLengths(lengths) {
  const symbols = [];
  const extra = [];
  let i = 0;
  while (i < lengths.length) {
    const v = lengths[i];
    if (v === 0) {
      let run = 0;
      while (i + run < lengths.length && lengths[i + run] === 0 && run < 138) run++;
      while (run >= 11) {
        const take = Math.min(run, 138);
        symbols.push(18);
        extra.push([take - 11, 7]);
        i += take;
        run -= take;
      }
      if (run >= 3) {
        symbols.push(17);
        extra.push([run - 3, 3]);
        i += run;
        run = 0;
      }
      while (run > 0) {
        symbols.push(0);
        extra.push(null);
        i++;
        run--;
      }
    } else {
      symbols.push(v);
      extra.push(null);
      i++;
      let run = 0;
      while (i + run < lengths.length && lengths[i + run] === v && run < 6) run++;
      while (run >= 3) {
        const take = Math.min(run, 6);
        symbols.push(16);
        extra.push([take - 3, 2]);
        i += take;
        run -= take;
      }
    }
  }
  return { symbols, extra };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Emit one dynamic-Huffman block. Only the final block aligns to a byte
// boundary: blocks are bit-packed back to back, and padding a middle block
// would shift every block after it.
function emitDynamicBlock(bw, tok, litLengths, distLengths, isFinal) {
  const lit = codesFromLengths(litLengths);
  const dist = codesFromLengths(distLengths);
  let hlit = 288;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 32;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const allLengths = [...litLengths.slice(0, hlit), ...distLengths.slice(0, hdist)];
  const rle = rleCodeLengths(allLengths);
  const clFreq = new Uint32Array(19);
  for (const s of rle.symbols) clFreq[s]++;
  const clLengths = buildLengths(clFreq, 7);
  const cl = codesFromLengths(clLengths);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.write(isFinal ? 1 : 0, 1); // BFINAL
  bw.write(2, 2); // BTYPE = dynamic
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.write(clLengths[CL_ORDER[k]], 3);
  for (let k = 0; k < rle.symbols.length; k++) {
    const s = rle.symbols[k];
    bw.write(reverseBits(cl.codes[s], clLengths[s]), clLengths[s]);
    if (rle.extra[k] !== null) bw.write(rle.extra[k][0], rle.extra[k][1]);
  }
  for (let i = 0; i < tok.count; i++) {
    if (!tok.isMatch[i]) {
      const v = tok.value[i];
      bw.write(reverseBits(lit.codes[v], litLengths[v]), litLengths[v]);
    } else {
      const L = tok.value[i];
      const ls = LEN_SYM[L];
      bw.write(reverseBits(lit.codes[ls], litLengths[ls]), litLengths[ls]);
      if (LEN_EXT[L] > 0) bw.write(L - LEN_BASE[ls - 257], LEN_EXT[L]);
      const d = tok.dist[i];
      const ds = DIST_SYM[d];
      bw.write(reverseBits(dist.codes[ds], distLengths[ds]), distLengths[ds]);
      if (DIST_EXT[d] > 0) bw.write(d - DIST_BASE[ds], DIST_EXT[d]);
    }
  }
  bw.write(reverseBits(lit.codes[256], litLengths[256]), litLengths[256]);
  if (isFinal) bw.align();
}

// Adler-32 (zlib's checksum) of bytes.
function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// A zlib stream of `data` from the optimal-parsing deflate, or null when
// the input is too small to bother. Fixed work only: hash chains capped at
// 256 candidates, one cost-model refinement, blocks of 8192 tokens.
// The caller must inflate-check the result and keep its zlib stream when
// this one is not smaller.
function deflateOptimal(data) {
  const n = data.length;
  if (n < 1024) return null;
  const { bestLen, bestDist } = findMatches(data, 256);
  let tok = optimalParse(data, bestLen, bestDist, FIXED_LIT_LEN, FIXED_DIST_LEN);
  let freq = tokenFrequencies(tok);
  const litLengths = buildLengths(freq.litFreq, 15);
  const distLengths = buildLengths(freq.distFreq, 15);
  tok = optimalParse(data, bestLen, bestDist, litLengths, distLengths);
  freq = tokenFrequencies(tok);
  const finalLit = buildLengths(freq.litFreq, 15);
  const finalDist = buildLengths(freq.distFreq, 15);
  const bw = new BitWriter();
  // Split the token stream into blocks of 8192 tokens, each with its own
  // Huffman tables: image data changes character across the frame, and
  // per-block tables track that much better than one global table.
  const nBlocks = Math.max(1, Math.ceil(tok.count / 8192));
  for (let b = 0; b < nBlocks; b++) {
    const from = Math.floor((b * tok.count) / nBlocks);
    const to = Math.floor(((b + 1) * tok.count) / nBlocks);
    const slice = {
      isMatch: tok.isMatch.subarray(from, to),
      value: tok.value.subarray(from, to),
      dist: tok.dist.subarray(from, to),
      count: to - from,
    };
    if (nBlocks === 1) {
      emitDynamicBlock(bw, slice, finalLit, finalDist, true);
    } else {
      const bf = tokenFrequencies(slice);
      emitDynamicBlock(
        bw,
        slice,
        buildLengths(bf.litFreq, 15),
        buildLengths(bf.distFreq, 15),
        b === nBlocks - 1,
      );
    }
  }
  const raw = bw.bytes();
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// -------------------------------------------------------------- PNG write --
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

// ------------------------------------------------------------------- main --
// Squeeze one image: decode, screen, optionally re-compress the winner's
// filtered data with the optimal deflate, write the winner's PNG. On any
// failure the input file is copied through untouched, so the instance still
// answers (at 0 points) instead of taking the whole run down with it.
//
// The optimal deflate is only attempted on larger streams (zlib >= 40,000
// bytes): small, already very compressible streams never gain from it on
// the practice set, and skipping them keeps the run well inside the 60 s
// wall. A custom stream is used only when it inflates back to exactly the
// winner's filtered data and is strictly smaller than the zlib stream.
function squeezeOne(id) {
  const inPath = join(INPUT_DIR, id, 'image.png');
  const outDir = join(OUTPUT_DIR, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  try {
    const bytes = new Uint8Array(readFileSync(inPath));
    const { width, height, rgba } = decodePng(bytes);
    const best = screen(rgba, width, height);
    if (best.zlib.length >= 40000) {
      const custom = deflateOptimal(best.data);
      if (custom !== null && custom.length < best.zlib.length) {
        try {
          const back = inflateSync(custom);
          if (back.length === best.data.length && back.every((v, i) => v === best.data[i])) {
            best.zlib = custom;
          }
        } catch {
          // Invalid custom stream: keep the zlib stream.
        }
      }
    }
    const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
    if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
    if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
    chunks.push(['IDAT', best.zlib]);
    chunks.push(['IEND', new Uint8Array(0)]);
    writeFileSync(outPath, pngOf(chunks));
  } catch {
    copyFileSync(inPath, outPath);
  }
}

for (const id of readdirSync(INPUT_DIR).sort()) squeezeOne(id);
