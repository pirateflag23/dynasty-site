// Own file with no imports, so the Cloudflare Worker (dispatch/) can use it too.
// The API's period text runs one ahead of the in-game week ("2026 Wk 10" is Week 9): give writers the week everyone sees.
export const weekText = (t) => String(t || "").replace(/^(\d{4})\s+Wk\s*(\d+)$/i, (m, y, w) => (+w <= 15 ? `${y} Week ${Math.max(0, +w - 1)}` : m));
