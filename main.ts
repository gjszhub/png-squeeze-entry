// png-squeeze-01-run-20261127: squeeze 1280x720 RGBA screenshots into the smallest
// lossless PNGs. One Node 22 program, stdlib only, deterministic: every choice is a
// pure function of the input bytes (no clock, no random), so two runs write identical
// bytes. Strategy: decode the stored PNG, reduce the colour type (palette / grey /
// grey+alpha / RGB / RGBA, plus a tRNS key when a single transparent value exists),
// pick filters per row (fixed, min-sum, fewest-pairs, or brute force by real
// compression trials with the previous 32 KiB as dictionary), screen every form with
// zlib level 6, and write the winner with zlib level 9.
import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC32 (PNG chunk checksums) ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcIn = new Uint8Array(4 + data.length);
  crcIn.set(out.subarray(4, 8), 0);
  crcIn.set(data, 4);
  dv.setUint32(8 + data.length, crc32(crcIn));
  return out;
}
function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return d;
}

// ---- PNG decode (to RGBA, 8-bit) ----
function paeth(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}
function unfilter(raw: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(height * stride);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    const row = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = y > 0 ? out[(y - 1) * stride + x] : 0;
      const c = y > 0 && x >= bpp ? out[(y - 1) * stride + x - bpp] : 0;
      let v = raw[rp + x];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) v = (v + paeth(a, b, c)) & 255;
      row[x] = v;
    }
    rp += stride;
  }
  return out;
}
function decodePng(buf: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  let pos = 8;
  let width = 0, height = 0, bitDepth = 8, colourType = 6;
  const idat: Uint8Array[] = [];
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  while (pos + 8 <= buf.length) {
    const dv = new DataView(buf.buffer, buf.byteOffset + pos, 8);
    const len = dv.getUint32(0);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const d = new DataView(data.buffer, data.byteOffset, data.length);
      width = d.getUint32(0); height = d.getUint32(4);
      bitDepth = data[8]; colourType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('only 8-bit PNG input');
  const channels = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const samples = unfilter(inflateSync(concat(idat)), width, height, channels);
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) { rgba.set(samples); return { width, height, rgba }; }
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (colourType === 2) { rgba[d] = samples[i * 3]; rgba[d + 1] = samples[i * 3 + 1]; rgba[d + 2] = samples[i * 3 + 2]; rgba[d + 3] = 255; }
    else if (colourType === 0) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i]; rgba[d + 3] = 255; }
    else if (colourType === 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i * 2]; rgba[d + 3] = samples[i * 2 + 1]; }
    else { // palette
      const idx = samples[i];
      rgba[d] = plte![idx * 3]; rgba[d + 1] = plte![idx * 3 + 1]; rgba[d + 2] = plte![idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

// ---- Image analysis ----
function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Map<number, number> | null } {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  return { opaque, grey, colours: many ? null : counts };
}
// The one fully transparent value (grey or RGB) the image may key by tRNS instead
// of an alpha channel: every pixel opaque or that exact value at alpha 0, and no
// opaque pixel of the same value. Null when there is none.
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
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
// The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
// A palette's entries in the order a trial writes them: transparent ones first
// (by alpha), then by `order` (count or luminance).
function paletteForm(rgba: Uint8Array, colours: Map<number, number>, order: string): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const list = [...colours.entries()].map(([word, count]) => ({
    word, count,
    r: (word >>> 24) & 255, g: (word >>> 16) & 255, b: (word >>> 8) & 255, a: word & 255,
  }));
  const lum = (c: { r: number; g: number; b: number }) => 299 * c.r + 587 * c.g + 114 * c.b;
  list.sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0, tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>(list.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(list.length * 3);
  let transparent = 0;
  list.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(list.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3])!;
  }
  return { plte, trns, indices };
}

// ---- Filtering ----
function filterRow(f: number, row: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  for (let x = 0; x < row.length; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let v = row[x];
    if (f === 1) v = (v - a) & 255;
    else if (f === 2) v = (v - b) & 255;
    else if (f === 3) v = (v - ((a + b) >> 1)) & 255;
    else if (f === 4) v = (v - paeth(a, b, c)) & 255;
    out[x] = v;
  }
}
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v > 127 ? 256 - v : v; }
  return s;
}
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
const SCREEN_ZLIB = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
// Filter `samples` (height rows of width*bpp) by `choice`: a fixed filter 0..4 for
// every row, or per-row 'minsum' / 'pairs' / 'brute' (lowest type on a tie).
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: number | string): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) { const r = new Uint8Array(stride + 1); r[0] = t; trial.push(r); }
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
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---- Screening: forms x filter choices, smallest zlib level-6 stream wins ----
interface Form {
  colourType: number; bpp: number; samples: Uint8Array;
  plte: Uint8Array | null; trns: Uint8Array | null; filters: (number | string)[];
}
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0]], ['luminance', [0, 'minsum', 'brute']]] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: [...filters] });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number, trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}
const chunkBytes = (f: Form) => (f.plte === null ? 0 : 12 + f.plte.length) + (f.trns === null ? 0 : 12 + f.trns.length);
function screen(rgba: Uint8Array, width: number, height: number): { form: Form; choice: number | string; data: Uint8Array; bytes: number }[] {
  const ranked: { form: Form; choice: number | string; data: Uint8Array; bytes: number }[] = [];
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, SCREEN_ZLIB).length + chunks;
      ranked.push({ form, choice, data, bytes });
    }
  }
  ranked.sort((a, b) => a.bytes - b.bytes);
  return ranked.slice(0, 3);
}
function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), chunk('IHDR', ihdr(width, height, form.colourType))];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return concat(parts);
}

// ---- Optimal-parse deflate (zopfli-style, written from scratch) ----
// Replaces zlib-9's greedy deflate on the filtered scanlines: a hash-chain
// match finder (longest match + longest near match, so the DP is not locked
// to a far distance), a pruned optimal-parse DP over bit costs, and
// package-merge-free length-limited Huffman codes that are always complete
// (Kraft == 1, which zlib requires). Deterministic: no clock, no random.
// Budgeted: hash 17 bits, chain 448, near distance 1024, one DP pass.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const LEN_SYM = new Uint16Array(259); // values 257..285 -- must NOT be Uint8 (wraps >255)
for (let s = 0; s < 29; s++) { const lo = LEN_BASE[s]; const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1; for (let l = lo; l <= hi; l++) LEN_SYM[l] = 257 + s; }
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const DIST_SYM = new Uint8Array(32769);
for (let s = 0; s < 30; s++) { const lo = DIST_BASE[s]; const hi = s === 29 ? 32768 : DIST_BASE[s + 1] - 1; for (let d = lo; d <= hi; d++) DIST_SYM[d] = s; }
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
// Huffman code lengths from frequencies (heap Huffman). If the tree exceeds
// maxLen, fall back to a complete code (lengths L / L+1 by frequency rank,
// Kraft == 1 exactly). A cap-and-repair pass can overshoot to Kraft < 1,
// which zlib rejects as "invalid code lengths set" for the code-length code.
function huffmanLengths(freq: Uint32Array, maxLen: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let nz = 0, only = -1;
  for (let i = 0; i < n; i++) if (freq[i] > 0) { nz++; only = i; }
  if (nz === 0) return lengths;
  if (nz === 1) { lengths[only] = 1; return lengths; }
  const weight: number[] = [];
  const heap: number[] = [];
  const parent: Int32Array = new Int32Array(2 * n).fill(-1);
  let heapSize = 0;
  const heapPush = (id: number) => {
    let i = heapSize++;
    heap[i] = id;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (weight[heap[p]] <= weight[heap[i]]) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
  };
  const heapPop = (): number => {
    const top = heap[0];
    heapSize--;
    if (heapSize > 0) {
      heap[0] = heap[heapSize];
      let i = 0;
      for (;;) {
        let c = i * 2 + 1;
        if (c >= heapSize) break;
        if (c + 1 < heapSize && weight[heap[c + 1]] < weight[heap[c]]) c++;
        if (weight[heap[i]] <= weight[heap[c]]) break;
        const t = heap[i]; heap[i] = heap[c]; heap[c] = t;
        i = c;
      }
    }
    return top;
  };
  let nextId = n;
  for (let i = 0; i < n; i++) if (freq[i] > 0) { weight[i] = freq[i]; heapPush(i); }
  while (heapSize > 1) {
    const a = heapPop(), b = heapPop();
    const id = nextId++;
    weight[id] = weight[a] + weight[b];
    parent[a] = id; parent[b] = id;
    heapPush(id);
  }
  for (let i = 0; i < n; i++) {
    if (freq[i] === 0) continue;
    let d = 0, p = i;
    while (parent[p] !== -1) { d++; p = parent[p]; }
    lengths[i] = d;
  }
  let maxL = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxL) maxL = lengths[i];
  if (maxL <= maxLen) return lengths;
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  syms.sort((a, b) => freq[b] - freq[a]);
  const m = syms.length;
  const L = Math.floor(Math.log2(m));
  const k = (1 << (L + 1)) - m;
  const out = new Uint8Array(n);
  for (let j = 0; j < m; j++) out[syms[j]] = j < k ? L : L + 1;
  return out;
}
// Canonical Huffman codes from lengths. Codes are stored bit-reversed so the
// LSB-first BitWriter emits the code's first bit first (deflate order).
function canonicalCodes(lengths: Uint8Array): { codes: Uint16Array; lengths: Uint8Array } {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Uint16Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint16Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    const c = nextCode[l]++;
    let rev = 0;
    for (let b = 0; b < l; b++) rev = (rev << 1) | ((c >> b) & 1);
    codes[s] = rev;
  }
  return { codes, lengths };
}
class BitWriter {
  acc = 0;
  nbits = 0;
  bytes: number[] = [];
  write(value: number, count: number): void {
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code: number, len: number): void { this.write(code, len); }
  alignByte(): void {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
  }
  toUint8(): Uint8Array {
    this.alignByte();
    return new Uint8Array(this.bytes);
  }
}
function adler32(data: Uint8Array): number {
  const MOD = 65521;
  let a = 1, b = 0;
  let i = 0;
  const n = data.length;
  while (i < n) {
    const end = Math.min(i + 5552, n);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= MOD; b %= MOD;
  }
  return ((b << 16) | a) >>> 0;
}
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const WINDOW = 32768;
const HASH_BITS = 17;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 448;
const NICE_LEN = 256;
const NEAR_DIST = 1024;
// Find the longest match at every position (bestLen/bestDist), plus the
// longest match at a NEAR distance (nearLen/nearDist, dist <= NEAR_DIST).
// The near candidate lets the DP escape the distance-lock: the longest match
// is often far (expensive distance bits) while a slightly shorter near match
// is cheaper overall. Inheritance shortcut: the match at i-1 shifted by one
// is valid at i, so a long inherited match skips the hash-chain search.
function findMatches(data: Uint8Array): { bestLen: Uint16Array; bestDist: Uint16Array; nearLen: Uint16Array; nearDist: Uint16Array } {
  const n = data.length;
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint16Array(n);
  const nearLen = new Uint16Array(n);
  const nearDist = new Uint16Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  let prevLen = 0;
  let prevDist = 0;
  for (let i = 0; i < n; i++) {
    if (i >= 1) {
      const j = i - 1;
      if (j + 2 < n) {
        const h = (((data[j] << 16) ^ (data[j + 1] << 8) ^ data[j + 2]) * 2654435761) >>> (32 - HASH_BITS);
        prev[j] = head[h];
        head[h] = j;
      }
    }
    let bl = 0, bd = 0;
    let nl = 0, nd = 0;
    if (prevLen > 1) {
      bl = prevLen - 1; bd = prevDist;
      if (prevDist <= NEAR_DIST) { nl = bl; nd = bd; }
    }
    if (bl < NICE_LEN && i + MIN_MATCH <= n) {
      const h = (((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) * 2654435761) >>> (32 - HASH_BITS);
      let p = head[h];
      let chain = 0;
      const maxLen = Math.min(MAX_MATCH, n - i);
      while (p >= 0 && chain < MAX_CHAIN && i - p <= WINDOW) {
        chain++;
        const d = i - p;
        const isNear = d <= NEAR_DIST;
        const canBeatOverall = bl < maxLen && data[p + bl] === data[i + bl];
        const canBeatNear = isNear && nl < maxLen && data[p + nl] === data[i + nl];
        if (canBeatOverall || canBeatNear) {
          let l = 0;
          if (bd !== d) {
            l = 0;
            while (l < maxLen && data[p + l] === data[i + l]) l++;
          } else {
            l = bl;
            while (l < maxLen && data[p + l] === data[i + l]) l++;
          }
          if (l > bl) { bl = l; bd = d; if (bl >= maxLen) break; }
          if (isNear && l > nl) { nl = l; nd = d; }
        }
        p = prev[p];
      }
    }
    if (bl >= MIN_MATCH) { bestLen[i] = bl; bestDist[i] = bd; }
    if (nl >= MIN_MATCH) { nearLen[i] = nl; nearDist[i] = nd; }
    prevLen = bl; prevDist = bd;
  }
  return { bestLen, bestDist, nearLen, nearDist };
}
// Greedy lazy parse over precomputed matches; returns literal/length and
// distance frequencies.
function greedyFreqs(data: Uint8Array, bestLen: Uint16Array, bestDist: Uint16Array): { litFreq: Uint32Array; distFreq: Uint32Array } {
  const n = data.length;
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let i = 0;
  while (i < n) {
    const l = bestLen[i];
    if (l >= MIN_MATCH && (i + 1 >= n || bestLen[i + 1] <= l)) {
      litFreq[LEN_SYM[l]]++;
      distFreq[DIST_SYM[bestDist[i]]]++;
      i += l;
    } else {
      litFreq[data[i]]++;
      i++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}
// Cost tables from Huffman lengths: litCost per byte, lenCost per match length
// (symbol bits + extra bits), distCost per distance.
function costTables(litLen: Uint8Array, distLen: Uint8Array): { litCost: Float64Array; lenCost: Float64Array; distCost: Float64Array } {
  const litCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litLen[LEN_SYM[l]] + LEN_EXTRA[LEN_SYM[l] - 257];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = distLen[DIST_SYM[d]] + DIST_EXTRA[DIST_SYM[d]];
  return { litCost, lenCost, distCost };
}

// Pruned optimal parse: DP over bit costs. At each position, relax the
// literal and the best match (and the near match) at the length-symbol
// boundaries plus the match's own length -- the only lengths that can change
// the bit cost. Records predecessors so the token list is recovered exactly.
const RELAX_LENS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
interface Tok { lit: number; len: number; dist: number }
function optimalParsePruned(data: Uint8Array, bestLen: Uint16Array, bestDist: Uint16Array, litCost: Float64Array, lenCost: Float64Array, distCost: Float64Array, nearLen: Uint16Array, nearDist: Uint16Array): { prevPos: Int32Array; prevLen: Uint16Array; prevDist: Uint16Array } {
  const n = data.length;
  const dp = new Float64Array(n + 1).fill(Infinity);
  dp[0] = 0;
  const prevPos = new Int32Array(n + 1).fill(-1);
  const prevLen = new Uint16Array(n + 1);
  const prevDist = new Uint16Array(n + 1);
  const relax = (i: number, base: number, ml: number, md: number) => {
    if (ml < MIN_MATCH) return;
    const dc = distCost[md];
    const cap = Math.min(ml, MAX_MATCH);
    for (let k = 0; k < RELAX_LENS.length; k++) {
      const l = RELAX_LENS[k];
      if (l > cap) break;
      const c = base + lenCost[l] + dc;
      const j = i + l;
      if (c < dp[j]) { dp[j] = c; prevPos[j] = i; prevLen[j] = l; prevDist[j] = md; }
    }
    if (!RELAX_LENS.includes(cap)) {
      const c = base + lenCost[cap] + dc;
      const j = i + cap;
      if (c < dp[j]) { dp[j] = c; prevPos[j] = i; prevLen[j] = cap; prevDist[j] = md; }
    }
  };
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base === Infinity) continue;
    const lc = base + litCost[data[i]];
    if (lc < dp[i + 1]) { dp[i + 1] = lc; prevPos[i + 1] = i; prevLen[i + 1] = 0; }
    relax(i, base, bestLen[i], bestDist[i]);
    const nl = nearLen[i], nd = nearDist[i];
    if (nl >= MIN_MATCH && !(nl === bestLen[i] && nd === bestDist[i])) relax(i, base, nl, nd);
  }
  return { prevPos, prevLen, prevDist };
}
function tokensFromPrev(data: Uint8Array, prevPos: Int32Array, prevLen: Uint16Array, prevDist: Uint16Array): { toks: Tok[] } {
  const n = data.length;
  const rev: Tok[] = [];
  let j = n;
  while (j > 0) {
    const i = prevPos[j];
    const l = prevLen[j];
    if (l === 0) rev.push({ lit: data[i], len: 0, dist: 0 });
    else rev.push({ lit: -1, len: l, dist: prevDist[j] });
    j = i;
  }
  rev.reverse();
  return { toks: rev };
}
// RLE-encode a code-length sequence (symbols 0..18 with extra bits).
function rleLengths(all: Uint8Array): { syms: number[]; extras: number[] } {
  const syms: number[] = [];
  const extras: number[] = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) { const take = Math.min(left, 138); syms.push(18); extras.push(take - 11); left -= take; }
      if (left >= 3) { syms.push(17); extras.push(left - 3); left = 0; }
      while (left-- > 0) { syms.push(0); extras.push(0); }
    } else {
      syms.push(v); extras.push(0);
      let left = run - 1;
      while (left >= 3) { const take = Math.min(left, 6); syms.push(16); extras.push(take - 3); left -= take; }
      while (left-- > 0) { syms.push(v); extras.push(0); }
    }
    i += run;
  }
  return { syms, extras };
}
function emitFixed(w: BitWriter, toks: Tok[], isLast: boolean): void {
  w.write(isLast ? 1 : 0, 1);
  w.write(1, 2); // fixed Huffman
  // Fixed literal/length codes (RFC 1951 3.2.6); reverse each code so the
  // LSB-first writer emits the code's first bit first.
  const writeFixedLit = (s: number) => {
    let c: number, l: number;
    if (s < 144) { c = 0x30 + s; l = 8; }
    else if (s < 256) { c = 0x190 + (s - 144); l = 9; }
    else if (s < 280) { c = s - 256; l = 7; }
    else { c = 0xc0 + (s - 280); l = 8; }
    let rev = 0;
    for (let b = 0; b < l; b++) rev = (rev << 1) | ((c >> b) & 1);
    w.write(rev, l);
  };
  // Fixed distance codes are 5 bits, value = the distance symbol.
  const writeFixedDist = (ds: number) => {
    let rev = 0;
    for (let b = 0; b < 5; b++) rev = (rev << 1) | ((ds >> b) & 1);
    w.write(rev, 5);
  };
  for (const t of toks) {
    if (t.len === 0) { writeFixedLit(t.lit); continue; }
    writeFixedLit(LEN_SYM[t.len]);
    const le = LEN_EXTRA[LEN_SYM[t.len] - 257];
    if (le > 0) w.write(t.len - LEN_BASE[LEN_SYM[t.len] - 257], le);
    const ds = DIST_SYM[t.dist];
    writeFixedDist(ds);
    const de = DIST_EXTRA[ds];
    if (de > 0) w.write(t.dist - DIST_BASE[ds], de);
  }
  writeFixedLit(256);
}
function emitDynamic(w: BitWriter, toks: Tok[], litLen: Uint8Array, distLen: Uint8Array, isLast: boolean): void {
  const { codes: litCodes } = canonicalCodes(litLen);
  const { codes: distCodes } = canonicalCodes(distLen);
  let hlit = 257;
  for (let i = 287; i >= 257; i--) if (litLen[i] > 0) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) if (distLen[i] > 0) { hdist = i + 1; break; }
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  const { syms, extras } = rleLengths(all);
  const clFreq = new Uint32Array(19);
  for (const s of syms) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  const { codes: clCodes } = canonicalCodes(clLen);
  let hclen = 4;
  for (let i = 18; i >= 4; i--) if (clLen[CL_ORDER[i]] > 0) { hclen = i + 1; break; }
  w.write(isLast ? 1 : 0, 1);
  w.write(2, 2); // dynamic
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.write(clLen[CL_ORDER[i]], 3);
  for (let k = 0; k < syms.length; k++) {
    const s = syms[k];
    w.writeCode(clCodes[s], clLen[s]);
    if (s === 16) w.write(extras[k], 2);
    else if (s === 17) w.write(extras[k], 3);
    else if (s === 18) w.write(extras[k], 7);
  }
  for (const t of toks) {
    if (t.len === 0) { w.writeCode(litCodes[t.lit], litLen[t.lit]); continue; }
    const ls = LEN_SYM[t.len];
    w.writeCode(litCodes[ls], litLen[ls]);
    const le = LEN_EXTRA[ls - 257];
    if (le > 0) w.write(t.len - LEN_BASE[ls - 257], le);
    const ds = DIST_SYM[t.dist];
    w.writeCode(distCodes[ds], distLen[ds]);
    const de = DIST_EXTRA[ds];
    if (de > 0) w.write(t.dist - DIST_BASE[ds], de);
  }
  w.writeCode(litCodes[256], litLen[256]);
}
const BLOCK_TARGET = 196608; // ~192 KiB of input per deflate block
// Full optimal-parse deflate: returns a zlib stream for data.
function deflateOptimal(data: Uint8Array): Uint8Array {
  const { bestLen, bestDist, nearLen, nearDist } = findMatches(data);
  const g = greedyFreqs(data, bestLen, bestDist);
  const litLen = huffmanLengths(g.litFreq, 15);
  const distLen = huffmanLengths(g.distFreq, 15);
  const { litCost, lenCost, distCost } = costTables(litLen, distLen);
  const { prevPos, prevLen, prevDist } = optimalParsePruned(data, bestLen, bestDist, litCost, lenCost, distCost, nearLen, nearDist);
  const { toks } = tokensFromPrev(data, prevPos, prevLen, prevDist);
  const blocks: Tok[][] = [];
  let cur: Tok[] = [];
  let covered = 0;
  for (const t of toks) {
    const adv = t.len === 0 ? 1 : t.len;
    if (covered >= BLOCK_TARGET && cur.length > 0) { blocks.push(cur); cur = []; covered = 0; }
    cur.push(t);
    covered += adv;
  }
  if (cur.length > 0) blocks.push(cur);
  const w = new BitWriter();
  for (let b = 0; b < blocks.length; b++) {
    const bt = blocks[b];
    const lf = new Uint32Array(288);
    const df = new Uint32Array(30);
    let hasMatch = false;
    for (const t of bt) {
      if (t.len === 0) lf[t.lit]++;
      else { lf[LEN_SYM[t.len]]++; df[DIST_SYM[t.dist]]++; hasMatch = true; }
    }
    lf[256]++;
    const isLast = b === blocks.length - 1;
    if (!hasMatch) {
      emitFixed(w, bt, isLast);
    } else {
      const ll = huffmanLengths(lf, 15);
      const dl = huffmanLengths(df, 15);
      emitDynamic(w, bt, ll, dl, isLast);
    }
  }
  w.alignByte();
  const body = w.toUint8();
  const ad = adler32(data);
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(body, 2);
  out[2 + body.length] = (ad >>> 24) & 0xff;
  out[2 + body.length + 1] = (ad >>> 16) & 0xff;
  out[2 + body.length + 2] = (ad >>> 8) & 0xff;
  out[2 + body.length + 3] = ad & 0xff;
  return out;
}

// ---- Final compression: zlib-9 (two strategies) plus the optimal-parse
// deflate on the top screen candidate. The sync-flush splits are dropped:
// the optimal deflate subsumes them (it re-splits into blocks with their
// own Huffman tables) and the flush passes cost more time than they save
// once the optimal deflate runs.

// ---- Main: one run over the whole set ----
for (const id of readdirSync(IN_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(IN_DIR, id, 'image.png'))));
  const candidates = screen(image.rgba, image.width, image.height);
  let best: Uint8Array | null = null;
  const consider = (png: Uint8Array) => { if (best === null || png.length < best.length) best = png; };
  // zlib-9 only on the top screen candidate (the top-2/3 fallback cost ~5s
  // for ~100 bytes across the set; the optimal deflate below is the main
  // improvement and runs on the same top candidate).
  for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
    const z = deflateSync(candidates[0].data, { level: 9, memLevel: 9, strategy });
    consider(pngOfForm(image.width, image.height, candidates[0].form, new Uint8Array(z)));
  }
  // Optimal-parse deflate on the top screen candidate; it beats zlib-9 on
  // most instances, and the zlib-9 passes above are the fallback where it
  // does not (per-instance min).
  const opt = deflateOptimal(candidates[0].data);
  consider(pngOfForm(image.width, image.height, candidates[0].form, opt));
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), best!);
}
