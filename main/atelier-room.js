"use strict";
const fs = require("node:fs");
const path = require("node:path");
const base = path.join(__dirname, "..", "renderer", "atelier");
const types = { html: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8", wasm: "application/wasm", onnx: "application/octet-stream" };
const files = new Set(["index.html", "room.css", "room.js", "controls.js", "messages.js", "styles.css", "art.js", "photo.js",
  "filtr.js", "filtr-engine.js", "filtr-sheet.js", "ort.wasm.min.js", "ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm", "facepaint.onnx"]);
const scheme = { scheme: "atroom", privileges: { secure: true, standard: true, supportFetchAPI: true, corsEnabled: true } };
// Opaque frame origins require an explicit source for browser fetch/module requests.
const origin = "atroom://studio";
const CSP = "default-src 'none'; script-src " + origin + " 'wasm-unsafe-eval'; style-src " + origin +
  " 'unsafe-inline'; img-src data: blob:; connect-src " + origin + "; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
async function serve(request) {
  const url = new URL(request.url);
  const file = url.pathname.slice(1);
  const headers = { "content-security-policy": CSP, "access-control-allow-origin": "*", "x-content-type-options": "nosniff" };
  if (request.method !== "GET" || url.protocol !== "atroom:" || url.host !== "studio" || url.username || url.password || !files.has(file)) {
    return new Response("Not found", { status: 404, headers });
  }
  headers["content-type"] = types[path.extname(file).slice(1)];
  return new Response(await fs.promises.readFile(path.join(base, file)), { headers });
}
function register(electron) { electron.app.whenReady().then(() => electron.protocol.handle("atroom", serve)); }
module.exports = { register, scheme, serve, CSP };
