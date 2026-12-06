// Compass codes shared by /shading (climate.mjs) and /forecast (via ui.mjs). Own file without imports: climate.mjs runs under node in tests
// and ui.mjs needs the browser's /app/ paths. Internal codes are the English letters; labels come from climate.shade.dir.*.
export const COMPASS = { N: 0, NE: 45, E: 90, SE: 135, S: 180, SW: 225, W: 270, NW: 315 };
export const compassOf = (deg) => Object.keys(COMPASS).find((k) => COMPASS[k] === Number(deg)) || '';
