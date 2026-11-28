// png-squeeze: a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// What it does, in its own words:
//  - Reads each input PNG back into plain RGBA pixels (inflate, then undo
//    the per-row filters the file used).
//  - Looks at the picture: how many different colours it holds, whether
//    every pixel is fully opaque, whether every pixel is grey, and whether
//    the only see-through pixels all share one exact colour.
//  - Picks the cheapest exact shape for the pixels: a palette when there
//    are at most 256 colours, plain grey when the picture is grey, RGB
//    when nothing is see-through, grey-plus-alpha or RGBA when an alpha
//    channel is really needed, and a single transparent colour key (tRNS)
//    when that can stand in for the alpha channel.
//  - Filters every row on its own: for each of the five PNG filters it
//    measures how small the filtered row looks (sum of absolute signed
//    bytes, and how many different neighbouring byte pairs it holds), and
//    for the winning shape it also tries each filter through a real
//    deflate run against the 32 KiB written just before the row, keeping
//    whichever filter actually compresses smallest.
//  - Writes the winner with zlib at level 9, trying a couple of fixed
//    deflate settings and keeping the smallest stream.
//  - Everything is a fixed amount of work per picture: no clock, no
//    randomness, no environment-dependent choice, so two runs write
//    identical bytes.
//
// Only Node's built-in modules are used. No network, no files outside
// the input and output directories.
import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const W = 1280;
const H = 720;

// ---------------------------------------------------------------- CRC-32
// The table is built once from the reflected polynomial; the same table
// serves every chunk CRC in the run.
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(bytes, from, to) {
  let c = -1;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG out
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
function assemble(chunks) {
  let total = SIGNATURE.length;
  for (const c of chunks) total += 12 + c.data.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const c of chunks) {
    view.setUint32(at, c.data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = c.type.charCodeAt(i);
    out.set(c.data, at + 8);
    view.setUint32(at + 8 + c.data.length, crc32(out, at + 4, at + 8 + c.data.length));
    at += 12 + c.data.length;
  }
  return out;
}
function headerChunk(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG in
// Reads a PNG the way the task's inputs are written (bit depth 8, no
// interlace, colour type 6) and returns its pixels as RGBA bytes.
function readInputPng(file) {
  const bytes = new Uint8Array(readFileSync(file));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('bad PNG signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let ended = false;
  while (at + 12 <= bytes.length && !ended) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      ended = true;
    }
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (!channels) throw new Error('unsupported colour type ' + colourType);
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idatParts.map((p) => Buffer.from(p))));
  if (raw.length !== height * (stride + 1)) throw new Error('unexpected inflated size');
  const samples = new Uint8Array(height * stride);
  const bpp = channels;
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? samples[o + i - bpp] : 0;
        const up = y > 0 ? samples[p + i] : 0;
        samples[o + i] = raw[src + i] + ((left + up) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const cc = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + predictPaeth(a, b, cc);
      }
    } else {
      throw new Error('bad filter type ' + ft);
    }
  }
  // Expand whatever colour type the file used into RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1;
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns ? trns[1] : -1;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

function predictPaeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// ---------------------------------------------------------------- analysis
// One pass over the pixels: counts distinct colours (stopping once there
// are more than 256), notes whether anything is see-through and whether
// every pixel is grey. The colour key packs the four channels into one
// number so a Map can count them.
function analyse(rgba) {
  const n = rgba.length >> 2;
  const counts = new Map();
  let tooMany = false;
  let opaque = true;
  let grey = true;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!tooMany) {
      const key = r * 16777216 + g * 65536 + b * 256 + a;
      const seen = counts.get(key);
      if (seen === undefined) {
        if (counts.size === 256) tooMany = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, seen + 1);
      }
    }
  }
  const colours = tooMany
    ? null
    : [...counts.entries()].map(([key, count]) => ({
        r: Math.floor(key / 16777216),
        g: Math.floor(key / 65536) % 256,
        b: Math.floor(key / 256) % 256,
        a: key % 256,
        count,
      }));
  return { opaque, grey, colours };
}

// The single see-through colour, if the picture qualifies for a tRNS
// key: every non-opaque pixel is fully transparent and shares one RGB
// (or grey) value, and no opaque pixel uses that same value.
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

// ---------------------------------------------------------------- samples
// The pixel data in a given colour type's own channels.
function toSamples(rgba, colourType) {
  const n = rgba.length >> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) {
      out[s] = rgba[d];
    } else if (colourType === 4) {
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

// Build a palette form. See-through entries go first so the tRNS chunk
// stays short; the rest are ordered either by how often they appear or
// by brightness, whichever the caller asks for.
function paletteForm(rgba, colours, byBrightness) {
  const ordered = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (byBrightness) {
      const lx = 299 * x.r + 587 * x.g + 114 * x.b;
      const ly = 299 * y.r + 587 * y.g + 114 * y.b;
      if (lx !== ly) return lx - ly;
    } else if (x.count !== y.count) {
      return y.count - x.count;
    }
    return x.r - y.r || x.g - y.g || x.b - y.b || x.a - y.a;
  });
  const index = new Map();
  ordered.forEach((c, i) => index.set(c.r * 16777216 + c.g * 65536 + c.b * 256 + c.a, i));
  const plte = new Uint8Array(ordered.length * 3);
  let seeThrough = 0;
  ordered.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) seeThrough = i + 1;
  });
  const trns = seeThrough === 0 ? null : Uint8Array.from(ordered.slice(0, seeThrough), (c) => c.a);
  const n = rgba.length >> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(rgba[d] * 16777216 + rgba[d + 1] * 65536 + rgba[d + 2] * 256 + rgba[d + 3]);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// The candidate shapes for a picture, each with the filters worth
// trying for it. A palette picture is only tried as a palette (its
// channel form would be several times larger); a grey picture is tried
// both ways, palette and grey, since either can win.
function candidateForms(rgba, info) {
  const forms = [];
  if (info.colours !== null) {
    forms.push(paletteForm(rgba, info.colours, false));
    forms.push(paletteForm(rgba, info.colours, true));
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
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: toSamples(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filters
// Write one row through one of the five PNG filters.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((left + up) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - predictPaeth(a, b, c);
    }
  }
}

// How "busy" a filtered row looks, read as signed bytes.
function signedCost(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many different neighbouring byte pairs a filtered row holds.
function pairCost(row, seen, stamp) {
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

// Filter a whole image. `mode` is a fixed filter number, or one of the
// per-row strategies: 'minsum' (smallest signed cost), 'pairs'
// (fewest distinct byte pairs), or 'brute' (each row tried through a
// real deflate run against the 32 KiB written just before it, keeping
// whichever filter deflates smallest). The lower filter wins every tie,
// which keeps the choice deterministic.
function filterImage(samples, width, height, bpp, mode) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof mode === 'number') {
      raw[at] = mode;
      filterRow(mode, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    // The probe's dictionary is the 32 KiB written just before this row.
    const context = raw.subarray(Math.max(0, at - 32768), at);
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      let cost;
      if (mode === 'minsum') {
        cost = signedCost(trials[t]);
      } else if (mode === 'pairs') {
        cost = pairCost(trials[t], seen, ++stamp);
      } else {
        // Brute: wrap the row with its filter byte and weigh it by what
        // deflate really writes for it, seeded with the bytes before it.
        const probe = new Uint8Array(stride + 1);
        probe[0] = t;
        probe.set(trials[t], 1);
        cost = deflateSync(probe, {
          level: 4,
          memLevel: 9,
          dictionary: context.length === 0 ? undefined : context,
        }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

// The extra bytes a form's PLTE / tRNS chunks add to the file.
function chunkOverhead(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// Deflate `raw` at level 9 and keep the smallest of a few fixed
// settings (plain, filtered strategy, lower memory level). The choice
// is by size only, so it is deterministic.
function bestDeflate(raw) {
  const settings = [
    { level: 9, memLevel: 9 },
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED },
    { level: 9, memLevel: 8 },
  ];
  let best = null;
  for (const s of settings) {
    const out = deflateSync(raw, s);
    if (best === null || out.length < best.length) best = out;
  }
  return best;
}

// ---------------------------------------------------------------- one file
function compressOne(rgba, width, height) {
  const info = analyse(rgba);
  const forms = candidateForms(rgba, info);
  const screenOpts = { level: 6, memLevel: 8 };
  let best = null;
  for (const form of forms) {
    const isPalette = form.colourType === 3;
    const modes = isPalette ? [0, 'minsum', 'pairs'] : [0, 1, 2, 3, 4, 'minsum', 'pairs'];
    for (const mode of modes) {
      const data = filterImage(form.samples, width, height, form.bpp, mode);
      const stream = deflateSync(data, screenOpts);
      const bytes = stream.length + chunkOverhead(form);
      if (best === null || bytes < best.bytes) {
        best = { form, mode, data, bytes };
      }
    }
  }
  // Brute-force the winning shape row by row, and keep it only if it
  // really does beat the screened winner at the same screening level.
  const bruteData = filterImage(best.form.samples, width, height, best.form.bpp, 'brute');
  const bruteStream = deflateSync(bruteData, screenOpts);
  if (bruteStream.length + chunkOverhead(best.form) < best.bytes) {
    best = { form: best.form, mode: 'brute', data: bruteData, bytes: bruteStream.length + chunkOverhead(best.form) };
  }
  const idat = bestDeflate(best.data);
  const chunks = [{ type: 'IHDR', data: headerChunk(width, height, best.form.colourType) }];
  if (best.form.plte !== null) chunks.push({ type: 'PLTE', data: best.form.plte });
  if (best.form.trns !== null) chunks.push({ type: 'tRNS', data: best.form.trns });
  chunks.push({ type: 'IDAT', data: new Uint8Array(idat.buffer, idat.byteOffset, idat.length) });
  chunks.push({ type: 'IEND', data: new Uint8Array(0) });
  return { png: assemble(chunks), colourType: best.form.colourType, mode: best.mode, form: best.form };
}

// ---------------------------------------------------------------- driver
const ids = readdirSync(IN_DIR).sort();
for (const id of ids) {
  const { width, height, rgba } = readInputPng(join(IN_DIR, id, 'image.png'));
  if (width !== W || height !== H) throw new Error(id + ': unexpected size ' + width + 'x' + height);
  const { png } = compressOne(rgba, width, height);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), png);
}
