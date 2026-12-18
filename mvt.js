/* A small Mapbox Vector Tile reader: just enough to pull named lines (with their tags) out of one
   layer of an OpenFreeMap tile, as lon/lat. Used to trace a picked tour's likely route (app.js), which
   needs the full-detail trail tiles around its pin, not only the ones the map has on screen.
   Format: https://github.com/mapbox/vector-tile-spec (protobuf; geometry is zig-zag command streams). */
(function (root) {
  function Reader(buf) { this.b = buf; this.p = 0; }
  Reader.prototype.varint = function () {
    let v = 0, s = 0, c;
    do { c = this.b[this.p++]; v += (c & 0x7f) * 2 ** s; s += 7; } while (c & 0x80);
    return v;
  };
  Reader.prototype.skip = function (wire) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.p += 8;
    else if (wire === 2) this.p += this.varint();
    else if (wire === 5) this.p += 4;
    else throw new Error('wire ' + wire);
  };
  const td = new TextDecoder();
  function value(r, end) {
    let v = null;
    while (r.p < end) {
      const k = r.varint(), f = k >> 3, w = k & 7;
      if (f === 1 && w === 2) { const n = r.varint(); v = td.decode(r.b.subarray(r.p, r.p + n)); r.p += n; }
      else if (f === 2 && w === 5) { v = new DataView(r.b.buffer, r.b.byteOffset + r.p, 4).getFloat32(0, true); r.p += 4; }
      else if (f === 3 && w === 1) { v = new DataView(r.b.buffer, r.b.byteOffset + r.p, 8).getFloat64(0, true); r.p += 8; }
      else if ((f === 4 || f === 5) && w === 0) v = r.varint();
      else if (f === 6 && w === 0) { const n = r.varint(); v = (n >> 1) ^ -(n & 1); }
      else if (f === 7 && w === 0) v = !!r.varint();
      else r.skip(w);
    }
    return v;
  }
  const packed = (r, end) => { const a = []; while (r.p < end) a.push(r.varint()); return a; };
  // geometry commands → lines in tile units
  function lines(g) {
    const out = []; let x = 0, y = 0, i = 0, cur = null;
    while (i < g.length) {
      const c = g[i++], id = c & 7, n = c >> 3;
      if (id === 7) { if (cur && cur.length) cur.push(cur[0]); continue; }
      for (let k = 0; k < n; k++) {
        const dx = g[i++], dy = g[i++];
        x += (dx >> 1) ^ -(dx & 1); y += (dy >> 1) ^ -(dy & 1);
        if (id === 1) { cur = [[x, y]]; out.push(cur); } else cur.push([x, y]);
      }
    }
    return out;
  }
  // readFeatures(bytes, 'transportation', z, x, y, 2) → [{ props, coords }]: type 2 = lines (coords is a
  // list of lines of [lon, lat]), type 1 = points (coords is a list of [lon, lat])
  function readLines(bytes, layerName, z, tx, ty) { return readFeatures(bytes, layerName, z, tx, ty, 2); }
  function readFeatures(bytes, layerName, z, tx, ty, want) {
    const r = new Reader(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
    const found = [];
    while (r.p < r.b.length) {
      const k = r.varint();
      if ((k >> 3) !== 3 || (k & 7) !== 2) { r.skip(k & 7); continue; }
      const end = r.varint() + r.p;
      let name = '', extent = 4096; const keys = [], vals = [], feats = [];
      while (r.p < end) {
        const t = r.varint(), f = t >> 3, w = t & 7;
        if (f === 1 && w === 2) { const n = r.varint(); name = td.decode(r.b.subarray(r.p, r.p + n)); r.p += n; }
        else if (f === 2 && w === 2) { const fe = r.varint() + r.p; feats.push([r.p, fe]); r.p = fe; }
        else if (f === 3 && w === 2) { const n = r.varint(); keys.push(td.decode(r.b.subarray(r.p, r.p + n))); r.p += n; }
        else if (f === 4 && w === 2) { const ve = r.varint() + r.p; vals.push(value(r, ve)); r.p = ve; }
        else if (f === 5 && w === 0) extent = r.varint();
        else r.skip(w);
      }
      if (name !== layerName) continue;
      const size = extent * 2 ** z, x0 = tx * extent, y0 = ty * extent;
      const toLL = ([x, y]) => [(x0 + x) / size * 360 - 180, Math.atan(Math.sinh(Math.PI * (1 - 2 * (y0 + y) / size))) * 180 / Math.PI];
      for (const [s, e] of feats) {
        const fr = new Reader(r.b); fr.p = s;
        let type = 0, tags = [], geom = [];
        while (fr.p < e) {
          const t = fr.varint(), f = t >> 3, w = t & 7;
          if (f === 2 && w === 2) { const pe = fr.varint() + fr.p; tags = packed(fr, pe); }
          else if (f === 3 && w === 0) type = fr.varint();
          else if (f === 4 && w === 2) { const pe = fr.varint() + fr.p; geom = packed(fr, pe); }
          else fr.skip(w);
        }
        if (type !== want) continue;
        const props = {};
        for (let i = 0; i < tags.length; i += 2) props[keys[tags[i]]] = vals[tags[i + 1]];
        const parts = lines(geom).map(l => l.map(toLL));
        found.push({ props, coords: want === 1 ? parts.flat() : parts });
      }
    }
    return found;
  }
  root.readLines = readLines;
  root.readFeatures = readFeatures;
  if (typeof module !== 'undefined') module.exports = { readLines, readFeatures };
})(typeof globalThis !== 'undefined' ? globalThis : this);
