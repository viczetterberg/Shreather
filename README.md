# Shreather

Snow forecasts, a 3D slope map and avalanche ratings for 186 backcountry tours and ski resorts in the
Northeast, Colorado and Utah. A static site with no build step, hosted on GitHub Pages.

Built on [Wasatch BC Atlas](https://github.com/skitech007/wasatch-bc-atlas) by Matt Sanford (MIT licence,
see `LICENSE`): its forecast blend, 15-day snow bars, 3D map, slope and aspect shading, avalanche rose
and GPS tour recording, widened from five Utah resorts to every Shreather spot, in Shreather's look.

## Pages

- `index.html`: home. Stats, the avalanche rating for your first starred spot (else Mount Washington),
  the three sections, your starred spots with their next 5 days.
- `resorts.html`, `tours.html` (`list.js`): every resort or tour as a card with its next 15 days, grouped
  by state; filter by starred, state, pass (Ikon, Epic, Indy) or difficulty, or search. Forecasts load
  as cards scroll into view, a few at a time.
- `forecast.html?r=<id>` (`forecast.js`): one spot's full forecast: next 15 days, day and night, hourly,
  NWS discussion and alerts, the models side by side, snow depth (SNOTEL at the Wasatch four, NOAA's
  snow analysis elsewhere). Cams and trail maps where `data/spots.json` has them.
- `backcountry.html` (`app.js`, `risk.js`): the 3D map. Tours as pins and resorts as dots, Menu › Tours ›
  state › tour, slope / aspect / avalanche-rose shading (rose bands follow the region), every US
  avalanche center's zones in today's danger colour, the Avalanche sheet, Start tour (records your GPS
  track on the phone), Past tours, Save this tour's map for offline use.

## Data

- `data/spots.json`: every spot (from the old one-page Shreather): point and elevation, vertical, max
  pitch, difficulty, passes, guidebook. Alta, Snowbird, Brighton and Solitude carry Wasatch's setup and
  `data/*_calibration.json`.
- Forecasts: Open-Meteo (NBM, ECMWF, GFS, GEM and the ECMWF and GFS ensembles), api.weather.gov (grid,
  alerts, discussion), NOAA NOHRSC snow analysis, USDA SNOTEL.
- Avalanche: avalanche.org public map layer (MWAC, CAIC, UAC and every other US center).
- Map: USGS The National Map (topo, imagery), AWS Terrain Tiles (USGS 3DEP), MapLibre GL JS 5.24 in `lib/`.
- Trails: OpenStreetMap footpaths and tracks through OpenFreeMap's vector tiles; ski runs and touring
  routes from OpenSnowMap's piste overlay.
- Tour routes: `data/routes.json` holds each tour's way up (yellow) and way down (cyan), plus named ski
  lines near the top (dashed). Built by `tools/build-routes.js` from OpenFreeMap trails and the
  [OpenSkiMap](https://openskimap.org) runs download (© OpenStreetMap contributors, ODbL), with heights
  from AWS Terrain Tiles. Tours it can't route are worked out in the browser (`route.js`).
- Tour points were checked by `tools/resolve-pins.js` (named runs, trails, and peaks at the listed
  height); a moved point carries `moved` in `spots.json`.

To rebuild the routes: download `runs.geojson` from https://openskimap.org/data, cut it to the US
(`{p: properties, g: geometry}` per run, as `runs-us.json`), then
`node tools/resolve-pins.js runs-us.json audit.json` (optional) and `node tools/build-routes.js runs-us.json [tour ids…]`.

## Run locally

Any static file server from this folder, e.g. `npx http-server -p 8080`, then open http://localhost:8080.
