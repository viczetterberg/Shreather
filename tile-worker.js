/* Renders slope / aspect / rose-match tiles off the main thread. */
importScripts('dem.js');

self.onmessage = async ({ data: { id, mode, z, x, y, mask, minSlope, size, bands } }) => {
  try {
    if (bands) BAND_FT = bands;
    const png = await renderTile(z, x, y, mode, mask, minSlope, size || 256);
    self.postMessage({ id, png }, [png]);
  } catch (e) {
    self.postMessage({ id, error: String(e) });
  }
};
