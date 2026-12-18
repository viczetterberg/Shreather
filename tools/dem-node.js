// Ground height for the route build (tools/build-routes.js), from the same AWS Terrain Tiles (USGS 3DEP,
// "terrarium" PNGs) the map uses: height = R × 256 + G + B / 256 − 32768 metres. Node has no PNG reader,
// so this is a small one for these tiles (8-bit RGB/RGBA, not interlaced), with a tile cache.
const zlib = require('zlib');

function decodePng(buf) {
  let p = 8, w = 0, h = 0, ch = 3;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('latin1', p + 4, p + 8), data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      const ct = data[9];
      if (data[8] !== 8 || data[12] !== 0 || (ct !== 2 && ct !== 6)) throw new Error('unsupported png');
      ch = ct === 6 ? 4 : 3;
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * ch, out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), row = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? out[row + x - ch] : 0, b = y ? out[row - stride + x] : 0, c = x >= ch && y ? out[row - stride + x - ch] : 0;
      let v = src[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[row + x] = v & 255;
    }
  }
  return { w, h, ch, px: out };
}

const Z = 12, tiles = new Map();
async function tile(x, y) {
  const k = `${x}/${y}`;
  if (!tiles.has(k)) tiles.set(k, (async () => {
    for (let a = 0; a < 3; a++) {
      try {
        const r = await fetch(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${Z}/${x}/${y}.png`);
        if (r.ok) return decodePng(Buffer.from(await r.arrayBuffer()));
      } catch { }
    }
    return null;
  })());
  return tiles.get(k);
}
// metres at [lon, lat], bilinear between the tile's pixels; null where there is no tile
async function elevAt([lon, lat]) {
  const n = 2 ** Z, r = lat * Math.PI / 180;
  const fx = (lon + 180) / 360 * n, fy = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n;
  const tx = Math.floor(fx), ty = Math.floor(fy), t = await tile(tx, ty);
  if (!t) return null;
  const px = Math.min(t.w - 1.001, Math.max(0, (fx - tx) * t.w - 0.5)), py = Math.min(t.h - 1.001, Math.max(0, (fy - ty) * t.h - 0.5));
  const x0 = Math.floor(px), y0 = Math.floor(py), dx = px - x0, dy = py - y0;
  const e = (x, y) => { const i = (y * t.w + x) * t.ch; return t.px[i] * 256 + t.px[i + 1] + t.px[i + 2] / 256 - 32768; };
  return e(x0, y0) * (1 - dx) * (1 - dy) + e(x0 + 1, y0) * dx * (1 - dy) + e(x0, y0 + 1) * (1 - dx) * dy + e(x0 + 1, y0 + 1) * dx * dy;
}
module.exports = { elevAt, decodePng };
