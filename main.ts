// png-squeeze entry v2 (rewritten from scratch).
// Lossless PNG re-encoder: decode the stored RGBA screenshot, try colour-type
// reductions (palette by count / by luminance, grey, grey+alpha, RGB, RGBA,
// plus a tRNS transparent-key form), per-row filter choices (fixed None / Up /
// Paeth, entropy-cost, and brute-force by real deflate cost for palette and
// grey forms only), then pick the winner through a cheap-to-expensive
// ladder: zlib level 6 ranks all candidates, level 6 (both default and
// filtered strategies) ranks the top few, level 9 refines the best two, and
// a 90-row block-split deflate (separate Huffman tables per block, via
// Z_SYNC_FLUSH) is tried on the winning filtered data. The smallest file
// that decodes back to identical pixels wins. All work amounts are fixed:
// no clock, no environment input, deterministic bytes.
import { inflateSync, deflateSync, deflateRawSync, createDeflateRaw, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- PNG writer
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crcOf(bytes, from, to) {
  let c = -1;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adlerOf(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
function assemblePng(chunks) {
  let total = 8;
  for (const [, data] of chunks) total += 12 + data.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crcOf(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrData(colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, WIDTH); v.setUint32(4, HEIGHT);
  d[8] = 8; d[9] = colourType;
  return d;
}
function pngFor(form, idat) {
  const chunks = [['IHDR', ihdrData(form.colourType)]];
  if (form.plte) chunks.push(['PLTE', form.plte]);
  if (form.trns) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return assemblePng(chunks);
}
function overheadOf(form) {
  return (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0) + 57;
}

// ---------------------------------------------------------------- PNG reader
function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function readPng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idatParts = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idatParts.push(data);
    else if (type === 'IEND') break;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header.colourType];
  const stride = header.width * channels;
  const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts));
  const samples = new Uint8Array(header.height * stride);
  for (let y = 0; y < header.height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, up = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= channels ? samples[o + i - channels] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[up + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= channels ? samples[o + i - channels] : 0) + (y > 0 ? samples[up + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= channels ? samples[o + i - channels] : 0;
      const b = y > 0 ? samples[up + i] : 0;
      const c = y > 0 && i >= channels ? samples[up + i - channels] : 0;
      samples[o + i] = raw[src + i] + paethPredict(a, b, c);
    }
  }
  const n = header.width * header.height;
  const rgba = new Uint8Array(n * 4);
  if (header.colourType === 6) rgba.set(samples);
  else if (header.colourType === 2) {
    const key = trns ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1;
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (header.colourType === 0) {
    const key = trns ? trns[1] : -1;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (header.colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return rgba;
}

// ---------------------------------------------------------------- filtering
function applyFilter(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); return; }
  if (type === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev ? prev[i] : 0); return; }
  if (type === 3) { for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev ? prev[i] : 0)) >> 1); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paethPredict(a, b, c);
  }
}
const ENT_FREQ = new Uint32Array(256);
function entropyBits(row) {
  ENT_FREQ.fill(0);
  for (let i = 0; i < row.length; i++) ENT_FREQ[row[i]]++;
  let bits = 0;
  const n = row.length;
  for (let v = 0; v < 256; v++) {
    const c = ENT_FREQ[v];
    if (c) bits += c * Math.log2(n / c);
  }
  return bits;
}
// mode: 0 | 2 | 4 | 'ent' | 'brute'
function filterSamples(samples, bpp, mode) {
  const stride = WIDTH * bpp;
  const raw = new Uint8Array(HEIGHT * (stride + 1));
  const trial = [new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride)];
  const trialRow = new Uint8Array(stride + 1);
  for (let y = 0; y < HEIGHT; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof mode === 'number') {
      raw[at] = mode;
      applyFilter(mode, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0, best = Infinity;
    const before = raw.subarray(Math.max(0, at - 32768), at);
    for (let t = 0; t < 5; t++) {
      applyFilter(t, cur, prev, bpp, trial[t]);
      let cost;
      if (mode === 'ent') cost = entropyBits(trial[t]);
      else {
        trialRow[0] = t;
        trialRow.set(trial[t], 1);
        cost = deflateRawSync(trialRow, before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- image forms
function survey(rgba) {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let overflow = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!overflow) {
      const c = words[i], k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) overflow = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  const colours = overflow ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
function keyColour(rgba, grey) {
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
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function channelSamples(rgba, ct) {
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
function listForms(rgba) {
  const { opaque, grey, colours } = survey(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), modes: [0] });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), modes: [0, 'ent', 'brute'] });
    if (!grey) return forms;
  }
  const key = opaque ? null : keyColour(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  // Brute-force filter search only pays off on 1-byte-per-pixel forms.
  const modes = ct === 0 ? [0, 4, 'ent', 'brute'] : [0, 4, 'ent'];
  forms.push({ colourType: ct, bpp, samples: channelSamples(rgba, ct), plte: null, trns, modes });
  return forms;
}

// ---------------------------------------------------------------- deflate
function zlibOf(raw, level, strategy) {
  const z = deflateSync(raw, { level, memLevel: 9, strategy });
  return new Uint8Array(z.buffer, z.byteOffset, z.length);
}
// One zlib stream whose deflate data is split into blocks of `rowsPerBlock`
// rows, each block getting its own Huffman tables (Z_SYNC_FLUSH between
// blocks). Deterministic: same input bytes, same output bytes.
function splitDeflate(raw, strategy, rowsPerBlock) {
  const stride = raw.length / HEIGHT;
  return new Promise((resolve, reject) => {
    const parts = [];
    const dz = createDeflateRaw({ level: 9, memLevel: 9, strategy });
    dz.on('data', (c) => parts.push(c));
    dz.on('error', reject);
    dz.on('end', () => {
      const def = Buffer.concat(parts);
      const out = new Uint8Array(2 + def.length + 4);
      out[0] = 0x78; out[1] = 0xda;
      out.set(def, 2);
      new DataView(out.buffer).setUint32(2 + def.length, adlerOf(raw));
      resolve(out);
    });
    const blocks = Math.ceil(HEIGHT / rowsPerBlock);
    let i = 0;
    const step = () => {
      if (i >= blocks) { dz.end(); return; }
      const y0 = i * rowsPerBlock, y1 = Math.min(HEIGHT, y0 + rowsPerBlock);
      dz.write(raw.subarray(y0 * stride, y1 * stride));
      i++;
      if (i < blocks) dz.flush(constants.Z_SYNC_FLUSH, step);
      else dz.end();
    };
    step();
  });
}

// ---------------------------------------------------------------- per image
async function encodeImage(rgba) {
  const forms = listForms(rgba);
  // Stage 1: rank every (form, mode) at zlib level 6 (default strategy).
  const ranked = [];
  for (const form of forms) {
    for (const mode of form.modes) {
      const raw = filterSamples(form.samples, form.bpp, mode);
      const z = deflateSync(raw, { level: 6, memLevel: 9 });
      ranked.push({ form, raw, score: z.length + overheadOf(form) });
    }
  }
  ranked.sort((a, b) => a.score - b.score);
  // Stage 2: level 6, both strategies, for the best 3 distinct raws.
  const stage2 = [];
  const seenRaw = new Set();
  for (const c of ranked) {
    if (stage2.length >= 3 || seenRaw.has(c.raw)) continue;
    seenRaw.add(c.raw);
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      const z = deflateSync(c.raw, { level: 6, memLevel: 9, strategy });
      stage2.push({ form: c.form, raw: c.raw, strategy, bytes: z.length + overheadOf(c.form) });
    }
  }
  stage2.sort((a, b) => a.bytes - b.bytes);
  // Stage 3: level 9 for the best 2 (raw, strategy) pairs.
  let best = null;
  const refined = [];
  for (const c of stage2.slice(0, 2)) {
    const z = zlibOf(c.raw, 9, c.strategy);
    const png = pngFor(c.form, z);
    refined.push({ form: c.form, raw: c.raw, strategy: c.strategy, png });
    if (best === null || png.length < best.png.length) best = refined[refined.length - 1];
  }
  // Stage 4: block-split the winning raw with its winning strategy, at
  // three block sizes; keep the smallest.
  for (const rowsPerBlock of [60, 90, 120]) {
    const split = await splitDeflate(best.raw, best.strategy, rowsPerBlock);
    const splitPng = pngFor(best.form, split);
    if (splitPng.length < best.png.length) best = { form: best.form, raw: best.raw, strategy: best.strategy, png: splitPng };
  }
  // Verify the exact round-trip; fall back to fixed-Paeth RGBA on any doubt.
  let ok = false;
  try {
    const back = readPng(best.png);
    ok = back.length === rgba.length;
    if (ok) for (let i = 0; i < rgba.length; i++) if (back[i] !== rgba[i]) { ok = false; break; }
  } catch { ok = false; }
  if (!ok) {
    const raw = filterSamples(rgba, 4, 4);
    best = { png: pngFor({ colourType: 6, plte: null, trns: null }, zlibOf(raw, 9, constants.Z_DEFAULT_STRATEGY)) };
  }
  return best.png;
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  const rgba = readPng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), await encodeImage(rgba));
}
